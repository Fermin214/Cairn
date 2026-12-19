import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { Entry, Kind } from '../../contracts.ts';
import { ApiError, getEntry, saveEntry, subscribeWorkspace } from '../api.ts';
import { useStudio } from '../context.ts';

export type SaveStatus = 'pending' | 'saved' | 'saving' | 'error';
export const manualSaveEvent = 'cairn:manual-save';

export function useAutosaveTask(value: unknown, changed: boolean, flush: () => Promise<boolean>, delay = 600) {
  const task = useRef<Promise<boolean>>(undefined);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const composing = useRef(false);
  const latestFlush = useRef(flush);
  latestFlush.current = flush;

  function schedule() {
    clearTimeout(timer.current);
    timer.current = setTimeout(() => void latestFlush.current(), delay);
  }
  useEffect(() => {
    if (changed) schedule();
    return () => clearTimeout(timer.current);
  }, [value]);

  function track(request: Promise<boolean>) {
    return task.current = request.finally(() => { task.current = undefined; });
  }
  async function run(write: () => Promise<boolean>, composingResult = false) {
    clearTimeout(timer.current);
    while (task.current) await task.current;
    return composing.current ? composingResult : track(write());
  }

  return { run, track, pending: () => task.current, isComposing: () => composing.current, composition: {
    onCompositionStart: () => { composing.current = true; },
    onCompositionEnd: () => { composing.current = false; schedule(); },
    onBlur: () => { if (!composing.current) void latestFlush.current(); },
  } };
}

type AutosaveOptions<K extends Kind> = {
  initial: Entry<K>;
  prepare?: (entry: Entry<K>, previous: Entry<K>) => Entry<K> | undefined;
  enqueue?: (write: () => Promise<boolean>) => Promise<boolean>;
  save?: (entry: Entry<K>, previous: Entry<K>, baseRevision?: string) => Promise<Entry<K>>;
  incomplete?: (entry: Entry<K>) => boolean;
  onReload?: (entry: Entry<K>) => void;
  hasPending?: (entry: Entry<K>, stored: Entry<K>) => boolean;
  enabled?: boolean;
};

function retainTrimmedText(draft: unknown, stored: unknown): unknown {
  if (typeof draft === 'string' && (typeof stored === 'string' || stored === undefined)
    && draft.trim() === (stored ?? '').trim()) return draft;
  if (!draft || typeof draft !== 'object' || Array.isArray(draft)) return stored;
  if (stored !== undefined && (!stored || typeof stored !== 'object' || Array.isArray(stored))) return stored;
  const fields = { ...stored } as Record<string, unknown>;
  for (const [key, value] of Object.entries(draft)) {
    const retained = retainTrimmedText(value, fields[key]);
    if (retained !== undefined) fields[key] = retained;
  }
  return stored !== undefined || Object.keys(fields).length ? fields : undefined;
}

export function savedDraft<K extends Kind>(draft: Entry<K>, stored: Entry<K>): Entry<K> {
  const body = draft.body;
  const sameBody = (['zh', 'en'] as const).every(locale =>
    (body?.[locale] ?? '').replace(/\r\n?/g, '\n') === (stored.body?.[locale] ?? '').replace(/\r\n?/g, '\n'));
  return { ...stored, data: retainTrimmedText(draft.data, stored.data), body: sameBody ? body : stored.body } as Entry<K>;
}

export function useAutosave<K extends Kind>({
  initial,
  prepare = entry => entry,
  enqueue = write => write(),
  save,
  incomplete,
  onReload,
  hasPending,
  enabled = true,
}: AutosaveOptions<K>) {
  const { notify, refresh } = useStudio();
  const [entry, render] = useState(initial);
  const [status, setStatus] = useState<SaveStatus>('saved');
  const [conflict, setConflict] = useState(false);
  const draft = useRef(initial);
  const diskEntry = useRef(initial);
  const lastSent = useRef(initial);
  const blocked = useRef(false);
  const changed = () => {
    const next = draft.current;
    const previous = lastSent.current;
    if (next === previous) return false;
    const bodyChanged = (['zh', 'en'] as const).some(locale => {
      const text = next.body?.[locale] ?? '';
      const saved = previous.body?.[locale] ?? '';
      return text !== saved && Boolean(text.trim() || saved.trim());
    });
    return bodyChanged || (next.data !== previous.data && JSON.stringify(next.data) !== JSON.stringify(previous.data));
  };
  const dirty = () => changed() || !!incomplete?.(draft.current);
  const autosave = useAutosaveTask(entry, enabled && changed() && !blocked.current, flush);
  function setEntry(update: (previous: Entry<K>) => Entry<K>) {
    draft.current = update(draft.current);
    render(draft.current);
    if (!blocked.current) {
      if (changed()) setStatus('pending');
      else if (!autosave.pending()) setStatus('saved');
    }
  }
  function replace(next: Entry<K>, stored = next) {
    draft.current = next;
    lastSent.current = next;
    diskEntry.current = stored;
    render(next);
    blocked.current = false;
    setConflict(false);
    setStatus('saved');
  }
  function replaceAfter(request: Promise<Entry<K>>) {
    const result = request.then(next => { replace(next); return next; });
    autosave.track(result.then(() => true, () => false));
    return result;
  }
  function loadDisk(next: Entry<K>) {
    onReload?.(next);
    replace(next);
  }
  async function reload() {
    try { loadDisk(await getEntry<K>(initial.kind as K, diskEntry.current.key)); }
    catch (error) { notify((error as Error).message, true); }
  }
  function markConflict() {
    blocked.current = true;
    setConflict(true);
    setStatus('error');
  }
  async function flush(leaving = false, overwrite = false): Promise<boolean> {
    let saved = false;
    const ok = await autosave.run(async () => {
      if (blocked.current && !overwrite) return leaving && window.confirm('有未保存的修改。放弃并离开？');
      if (changed() || overwrite) {
        const snapshot = draft.current;
        const previous = diskEntry.current;
        const input = prepare({ ...snapshot, saved: previous.saved }, previous);
        if (!input) return !leaving || window.confirm('有未填完的内容。放弃并离开？');
        const baseRevision = overwrite ? undefined : previous.revision;
        saved = await enqueue(async () => {
          setStatus('saving');
          try {
            const stored = save
              ? await save(input, previous, baseRevision)
              : await saveEntry<K>({ ...input, key: previous.saved ? previous.key : input.key, baseRevision });
            diskEntry.current = stored;
            lastSent.current = snapshot;
            blocked.current = false;
            setConflict(false);
            const edited = changed();
            if (!edited && !incomplete?.(draft.current) && !hasPending?.(draft.current, stored)) {
              replace(savedDraft(draft.current, stored), stored);
            } else {
              setStatus(edited ? 'pending' : 'saved');
            }
            refresh();
            return true;
          } catch (error) {
            if (error instanceof ApiError && error.code === 'revision_conflict') {
              markConflict();
            } else {
              setStatus('error');
              notify((error as Error).message, true);
            }
            return false;
          }
        });
        if (!saved) return false;
        if (changed()) return true;
      }
      return !leaving || !incomplete?.(draft.current) || window.confirm('有未填完的内容。放弃并离开？');
    });
    return ok && saved && changed() ? flush(leaving) : ok;
  }
  const latestDirty = useRef(dirty);
  latestDirty.current = dirty;
  useEffect(() => {
    if (!enabled) return;
    let active = true;
    const unsubscribe = subscribeWorkspace(async event => {
      if (event.kind !== 'workspace' && (event.kind !== initial.kind || event.key && event.key !== diskEntry.current.key)) return;
      if (event.revision && event.revision === diskEntry.current.revision) return;
      if (!diskEntry.current.saved && !diskEntry.current.revision) return;
      await autosave.pending();
      const disk = await getEntry<K>(initial.kind as K, diskEntry.current.key).catch(() => undefined);
      if (!active || !disk || disk.revision === diskEntry.current.revision) return;
      if (latestDirty.current() || autosave.isComposing()) markConflict();
      else loadDisk(disk);
    });
    const beforeUnload = (event: BeforeUnloadEvent) => { if (latestDirty.current()) event.preventDefault(); };
    addEventListener('beforeunload', beforeUnload);
    return () => { active = false; unsubscribe(); removeEventListener('beforeunload', beforeUnload); };
  }, [initial.kind, initial.key, enabled]);
  return { entry, setEntry, replaceAfter, flush, reload, status, conflict, overwrite: () => flush(false, true),
    saved: diskEntry.current.saved, lastSaved: () => diskEntry.current.saved ? diskEntry.current : undefined,
    composition: autosave.composition,
  };
}

export function useSaveShortcut(save: () => void) {
  const current = useRef(save);
  useLayoutEffect(() => { current.current = save; });
  function saveNow() {
    window.dispatchEvent(new CustomEvent(manualSaveEvent));
    current.current();
  }
  useEffect(() => {
    const shortcut = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
        event.preventDefault();
        saveNow();
      }
    };
    addEventListener('keydown', shortcut);
    return () => removeEventListener('keydown', shortcut);
  }, []);
  return saveNow;
}

export function useSaveQueue() {
  const previous = useRef(Promise.resolve(true));
  return (write: () => Promise<boolean>) => (previous.current = previous.current.then(write));
}
