import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { Locale } from '@cairn/shared';
import type { Entry, Kind } from '../../contracts.ts';
import { api, ApiError, entryPath, getEntry, saveEntry, subscribeWorkspace, windowId } from '../api.ts';
import { upsertEntityCache, useStudio } from '../context.ts';

export type SaveStatus = 'pending' | 'saved' | 'saving' | 'error';

export function useAutosaveTask(value: unknown, changed: boolean, flush: () => Promise<boolean>, delay = 600) {
  const task = useRef<Promise<boolean>>(undefined);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const composing = useRef(false);
  const compositionEnd = useRef<() => void>(undefined);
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
  async function run(write: () => Promise<boolean>) {
    clearTimeout(timer.current);
    if (composing.current) await new Promise<void>(resolve => {
      const previous = compositionEnd.current;
      const finish = () => { clearTimeout(timeout); previous?.(); resolve(); };
      const timeout = setTimeout(() => { composing.current = false; compositionEnd.current = undefined; finish(); }, 5000);
      compositionEnd.current = finish;
    });
    while (task.current) await task.current;
    return track(write());
  }

  return { run, track, pending: () => task.current, isComposing: () => composing.current, composition: {
    onCompositionStart: () => { composing.current = true; },
    onCompositionEnd: () => { composing.current = false; compositionEnd.current?.(); compositionEnd.current = undefined; schedule(); },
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
  locale?: Locale;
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
  locale = 'zh',
}: AutosaveOptions<K>) {
  const { overview, notify, refresh, confirm } = useStudio();
  const workspaceId = overview!.workspaceId;
  const [entry, render] = useState(initial);
  const [status, setStatus] = useState<SaveStatus>('saved');
  const [conflict, setConflict] = useState(false);
  const draft = useRef(initial);
  const diskEntry = useRef(initial);
  const lastSent = useRef(initial);
  const blocked = useRef(false);
  const storagePrefix = `cairn:recovery:${workspaceId}:${initial.kind}:`;
  const recoveryChecked = useRef(false);
  const [recoveryId] = useState(() => crypto.randomUUID());
  const storageKey = useRef(`${storagePrefix}${initial.key}:${locale}:${recoveryId}`);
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
  function persistRecovery(snapshot?: Entry<K>, key = diskEntry.current.key) {
    if (!enabled) return;
    try {
      const next = `${storagePrefix}${key}:${locale}:${recoveryId}`;
      if (snapshot) localStorage.setItem(next, JSON.stringify({ snapshot, revision: diskEntry.current.revision, windowId }));
      if (!snapshot || next !== storageKey.current) localStorage.removeItem(storageKey.current);
      storageKey.current = next;
      return true;
    } catch (error) { notify(`无法保存本机待恢复草稿：${(error as Error).message}`, true); return false; }
  }
  useEffect(() => {
    if (!enabled || recoveryChecked.current) return;
    recoveryChecked.current = true;
    let active = true;
    async function recover() {
      const keys = Object.keys(localStorage);
      const candidates = keys.filter(key => key.startsWith(storagePrefix)).flatMap(key => {
        const raw = localStorage.getItem(key);
        return raw ? [{ key, raw, recovery: JSON.parse(raw) as { snapshot: Entry<K>; revision?: string; windowId?: string } }] : [];
      }).filter(({ recovery }) => initial.saved ? recovery.snapshot.key === initial.key : !recovery.snapshot.saved);
      if (!candidates.length) return;
      const windows = await api<string[]>('/studio/windows');
      if (!active || changed()) return;
      const candidate = candidates.find(({ recovery }) => !recovery.windowId || !windows.includes(recovery.windowId));
      if (!candidate) return;
      const { key, raw, recovery } = candidate;
      const restore = await confirm('发现尚未落盘的本机草稿', '恢复草稿', '放弃草稿');
      if (!active || localStorage.getItem(key) !== raw) return;
      if (restore) {
        if (recovery.revision !== initial.revision) markConflict();
        if (!setEntry(() => recovery.snapshot)) return;
      }
      localStorage.removeItem(key);
    }
    void recover().catch(() => { if (active) notify('无法读取本机待恢复草稿', true); });
    return () => { active = false; };
  }, []);
  function setEntry(update: (previous: Entry<K>) => Entry<K>) {
    draft.current = update(draft.current);
    const persisted = persistRecovery(changed() ? draft.current : undefined);
    render(draft.current);
    if (!blocked.current) {
      if (changed()) setStatus('pending');
      else if (!autosave.pending()) setStatus('saved');
    }
    return persisted;
  }
  function replace(next: Entry<K>, stored = next) {
    persistRecovery();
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
  function discard() { replace(diskEntry.current); }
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
      if (blocked.current && !overwrite) return leaving && await confirm('有未保存的修改', '放弃并离开') && (discard(), true);
      if (changed() || overwrite) {
        const snapshot = draft.current;
        const previous = diskEntry.current;
        const input = prepare({ ...snapshot, saved: previous.saved }, previous);
        if (!input) return !leaving || await confirm('有未填完的内容', '放弃并离开') && (discard(), true);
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
            if (edited || incomplete?.(draft.current) || hasPending?.(draft.current, stored)) {
              persistRecovery({ ...draft.current, key: stored.key, saved: true }, stored.key);
            }
            if (!edited && !incomplete?.(draft.current) && !hasPending?.(draft.current, stored)) {
              replace(savedDraft(draft.current, stored), stored);
            } else {
              setStatus(edited ? 'pending' : 'saved');
            }
            upsertEntityCache(workspaceId, stored.kind, stored, notify);
            refresh(stored.kind === 'site' || stored.kind === 'now' || stored.kind === 'about' || stored.kind === 'projects' ? stored.kind : 'overview');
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
      return !leaving || !incomplete?.(draft.current) || await confirm('有未填完的内容', '放弃并离开') && (discard(), true);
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
      if (event.originWindow === windowId && event.key && !event.revision) return;
      if (event.revision && event.revision === diskEntry.current.revision) return;
      if (!diskEntry.current.saved && !diskEntry.current.revision) return;
      await autosave.pending();
      if (!active || event.revision && event.revision === diskEntry.current.revision) return;
      const disk = await getEntry<K>(initial.kind as K, diskEntry.current.key).catch(() => undefined);
      if (!active || !disk || disk.revision === diskEntry.current.revision) return;
      if (latestDirty.current() || autosave.isComposing()) markConflict();
      else loadDisk(disk);
    });
    const beforeUnload = (event: BeforeUnloadEvent) => { if (latestDirty.current()) event.preventDefault(); };
    const pagehide = () => {
      if (save || blocked.current || !latestDirty.current() || autosave.pending() || autosave.isComposing()) return;
      const previous = diskEntry.current;
      const snapshot = draft.current;
      const key = storageKey.current;
      const input = prepare({ ...snapshot, saved: previous.saved }, previous);
      if (input) void api(entryPath(input.kind, previous.saved ? previous.key : input.key), 'PUT', {
        data: input.data, body: input.body, baseRevision: previous.revision,
      }, true, workspaceId).then(() => { if (draft.current === snapshot && storageKey.current === key) persistRecovery(); }, () => {});
    };
    addEventListener('pagehide', pagehide);
    addEventListener('beforeunload', beforeUnload);
    return () => { active = false; unsubscribe(); removeEventListener('beforeunload', beforeUnload); removeEventListener('pagehide', pagehide); };
  }, [initial.kind, initial.key, enabled]);
  return { entry, setEntry, replaceAfter, flush, reload, discard, status, conflict, overwrite: () => flush(false, true),
    saved: diskEntry.current.saved, lastSaved: () => diskEntry.current.saved ? diskEntry.current : undefined,
    composition: autosave.composition,
  };
}

export function useSaveShortcut(save: () => void, onTrigger?: () => void, enabled = true) {
  const current = useRef(save);
  useLayoutEffect(() => { current.current = save; });
  const saveNow = () => { onTrigger?.(); current.current(); };
  useEffect(() => {
    const shortcut = (event: KeyboardEvent) => {
      if (enabled && (event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
        event.preventDefault();
        saveNow();
      }
    };
    addEventListener('keydown', shortcut);
    return () => removeEventListener('keydown', shortcut);
  }, [enabled]);
  return saveNow;
}

export function useSaveQueue() {
  const previous = useRef(Promise.resolve(true));
  return (write: () => Promise<boolean>) => (previous.current = previous.current.then(write));
}
