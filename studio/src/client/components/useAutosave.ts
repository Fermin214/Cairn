import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { Entry, Kind } from '../../contracts.ts';
import { ApiError, getEntry, saveEntry, subscribeWorkspace } from '../api.ts';
import { useStudio } from '../context.ts';

export type SaveStatus = 'pending' | 'saved' | 'saving' | 'error';

export function useAutosave<K extends Kind>(initial: Entry<K>, prepare: (entry: Entry<K>, previous: Entry<K>) => Entry<K> | undefined = entry => entry,
  enqueue: (write: () => Promise<boolean>) => Promise<boolean> = write => write(),
  save?: (entry: Entry<K>, previous: Entry<K>, baseRevision?: string) => Promise<Entry<K>>,
  incomplete?: (entry: Entry<K>) => boolean,
  onReload?: (entry: Entry<K>) => void,
  hasPendingRow?: (entry: Entry<K>, stored: Entry<K>) => boolean) {
  const { notify, refresh } = useStudio();
  const [entry, render] = useState(initial);
  const [status, setStatus] = useState<SaveStatus>('saved');
  const [conflict, setConflict] = useState(false);
  const current = useRef(initial), committed = useRef(initial), written = useRef(initial);
  const task = useRef<Promise<boolean>>(undefined);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const composing = useRef(false);
  const blocked = useRef(false);
  const changed = () => {
    const next = current.current, previous = written.current;
    if (next === previous) return false;
    const bodyChanged = (['zh', 'en'] as const).some(locale => {
      const text = next.body?.[locale] ?? '', saved = previous.body?.[locale] ?? '';
      return text !== saved && Boolean(text.trim() || saved.trim());
    });
    return bodyChanged || (next.data !== previous.data && JSON.stringify(next.data) !== JSON.stringify(previous.data));
  };
  const dirty = () => changed() || !!incomplete?.(current.current);
  function setEntry(update: (previous: Entry<K>) => Entry<K>) {
    render(current.current = update(current.current));
    if (!blocked.current) {
      if (changed()) setStatus('pending');
      else if (!task.current) setStatus('saved');
    }
  }
  function replace(next: Entry<K>) {
    render(current.current = written.current = committed.current = next);
    blocked.current = false;
    setConflict(false);
    setStatus('saved');
  }
  function replaceAfter(request: Promise<Entry<K>>) {
    const result = request.then(next => { replace(next); return next; });
    task.current = result.then(() => true, () => false).finally(() => { task.current = undefined; });
    return result;
  }
  function loadDisk(next: Entry<K>) {
    onReload?.(next);
    replace(next);
  }
  async function reload() {
    try { loadDisk(await getEntry<K>(initial.kind as K, committed.current.key)); }
    catch (error) { notify((error as Error).message, true); }
  }
  function markConflict() {
    blocked.current = true;
    setConflict(true);
    setStatus('error');
  }
  async function flush(leaving = false, overwrite = false): Promise<boolean> {
    clearTimeout(timer.current);
    if (task.current) await task.current;
    if (composing.current) return false;
    if (blocked.current && !overwrite) return leaving && window.confirm('有未保存的修改。放弃并离开？');
    if (changed() || overwrite) {
      const snapshot = current.current, previous = committed.current;
      const input = prepare({ ...snapshot, saved: previous.saved }, previous);
      if (!input) return !leaving || window.confirm('有未填完的内容。放弃并离开？');
      const baseRevision = overwrite ? undefined : previous.revision;
      task.current = enqueue(async () => {
        setStatus('saving');
        try {
          const stored = await (save ? save(input, previous, baseRevision) : saveEntry<K>({ ...input, key: previous.saved ? previous.key : input.key, baseRevision }));
          committed.current = stored;
          written.current = snapshot;
          blocked.current = false;
          setConflict(false);
          const edited = changed();
          if (!edited && !incomplete?.(current.current) && !hasPendingRow?.(current.current, stored)) replace(stored);
          else setStatus(edited ? 'pending' : 'saved');
          refresh();
          return true;
        } catch (error) {
          if (error instanceof ApiError && error.code === 'revision_conflict') markConflict();
          else { setStatus('error'); notify((error as Error).message, true); }
          return false;
        }
      }).finally(() => { task.current = undefined; });
      if (!await task.current) return false;
      if (changed()) return flush(leaving);
    }
    return !leaving || !incomplete?.(current.current) || window.confirm('有未填完的内容。放弃并离开？');
  }
  const latest = useRef({ flush, dirty });
  latest.current = { flush, dirty };
  useEffect(() => {
    let active = true;
    const unsubscribe = subscribeWorkspace(async event => {
      if (event.kind !== 'workspace' && (event.kind !== initial.kind || event.key && event.key !== committed.current.key)) return;
      if (event.revision && event.revision === committed.current.revision) return;
      if (!committed.current.saved && !committed.current.revision) return;
      await task.current;
      const disk = await getEntry<K>(initial.kind as K, committed.current.key).catch(() => undefined);
      if (!active || !disk || disk.revision === committed.current.revision) return;
      if (latest.current.dirty() || composing.current) markConflict();
      else loadDisk(disk);
    });
    const beforeUnload = (event: BeforeUnloadEvent) => { if (latest.current.dirty()) event.preventDefault(); };
    addEventListener('beforeunload', beforeUnload);
    return () => { active = false; unsubscribe(); removeEventListener('beforeunload', beforeUnload); };
  }, [initial.kind, initial.key]);
  function schedule() {
    clearTimeout(timer.current);
    timer.current = setTimeout(() => void latest.current.flush(), 600);
  }
  useEffect(() => {
    if (changed() && !blocked.current) schedule();
    return () => clearTimeout(timer.current);
  }, [entry]);
  return { entry, setEntry, replaceAfter, flush, reload, status, conflict, overwrite: () => flush(false, true),
    saved: committed.current.saved, lastSaved: () => committed.current.saved ? committed.current : undefined,
    composition: {
      onCompositionStart: () => { composing.current = true; },
      onCompositionEnd: () => { composing.current = false; schedule(); },
      onBlur: () => { if (!composing.current) void latest.current.flush(); },
    },
  };
}

export function useSaveShortcut(save: () => void) {
  const current = useRef(save);
  useLayoutEffect(() => { current.current = save; });
  useEffect(() => {
    const shortcut = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
        event.preventDefault();
        current.current();
      }
    };
    addEventListener('keydown', shortcut);
    return () => removeEventListener('keydown', shortcut);
  }, []);
}

export function useSaveQueue() {
  const previous = useRef(Promise.resolve(true));
  return (write: () => Promise<boolean>) => (previous.current = previous.current.then(write));
}
