import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { Entry, Kind } from '../../contracts.ts';
import { ApiError, getEntry, saveEntry } from '../api.ts';
import { useStudio } from '../context.ts';

export type SaveStatus = 'pending' | 'saved' | 'saving' | 'error';
const draftPrefix = (directory: string, kind: Kind) => `cairn-studio-draft:${encodeURIComponent(directory)}:${kind}/`;

function readDraft<K extends Kind>(key: string): { entry: Entry<K>; base?: Entry<K> } | undefined {
  try {
    const draft = JSON.parse(localStorage.getItem(key) ?? 'null') as (Entry<K> & { base?: Entry<K> }) | null;
    if (!draft) return;
    const { kind, key: entryKey, data, body, saved = false, base } = draft;
    return { entry: { kind, key: entryKey, data, body, saved } as Entry<K>, base };
  }
  catch { return undefined; }
}

export function recoverNewEntries<K extends 'articles' | 'gallery'>(directory: string, kind: K, entries: Entry<K>[]) {
  const prefix = draftPrefix(directory, kind);
  const existing = new Set(entries.map(entry => entry.key));
  return Object.keys(localStorage).filter(key => key.startsWith(prefix)).flatMap(key => {
    const draft = readDraft<K>(key)?.entry;
    return draft && !draft.saved && !existing.has(draft.key) ? [draft] : [];
  });
}

export function useAutosave<K extends Kind>(initial: Entry<K>, prepare: (entry: Entry<K>, previous: Entry<K>) => Entry<K> | undefined = entry => entry,
  enqueue: (write: () => Promise<boolean>) => Promise<boolean> = write => write(),
  save?: (entry: Entry<K>, previous: Entry<K>) => Promise<Entry<K>>,
  incomplete?: (entry: Entry<K>) => boolean) {
  const { notify, refresh, overview } = useStudio();
  const key = draftPrefix(overview!.contentDirectory, initial.kind) + encodeURIComponent(initial.key);
  const [draft] = useState(() => readDraft<K>(key));
  const olderDraft = useRef(!!save && !!draft && !draft.base);
  const [entry, setRenderEntry] = useState(draft?.entry ?? initial);
  const [conflict, setConflict] = useState(olderDraft.current ? '找到一份旧草稿。你的输入已保留，请先和已保存版本核对。' : '');
  const [writeError, setWriteError] = useState('');
  const [status, setStatus] = useState<SaveStatus>(conflict ? 'error' : entry === initial ? 'saved' : 'pending');
  const current = useRef(entry);
  const written = useRef(initial);
  const committed = useRef(save ? draft?.base ?? initial : initial);
  const task = useRef<Promise<boolean>>(undefined);
  const composing = useRef(false);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const inputFor = (snapshot: Entry<K>) => prepare({ ...snapshot, saved: committed.current.saved }, committed.current);
  const hasIncomplete = (snapshot: Entry<K>) => !!incomplete?.(snapshot);

  function persistDraft() {
    try {
      if (current.current !== written.current || hasIncomplete(current.current)) {
        localStorage.setItem(key, JSON.stringify({ ...current.current, saved: committed.current.saved,
          base: save && !olderDraft.current ? committed.current : undefined }));
      } else localStorage.removeItem(key);
      return true;
    } catch { return false; }
  }

  function setEntry(update: (previous: Entry<K>) => Entry<K>) {
    const next = update(current.current);
    current.current = next;
    setRenderEntry(next);
    if (!task.current) setStatus('pending');
    if (!persistDraft()) void flush(false);
  }

  async function reload() {
    try {
      const next = await getEntry<K>(initial.kind as K, initial.key);
      current.current = written.current = committed.current = next;
      olderDraft.current = false;
      persistDraft();
      setConflict('');
      setWriteError('');
      setRenderEntry(next);
      setStatus('saved');
      refresh();
    } catch (error) { notify((error as Error).message, true); }
  }

  function flush(leaving = false): Promise<boolean> {
    clearTimeout(timer.current);
    if (task.current) return task.current;
    if (olderDraft.current) return Promise.resolve(leaving && persistDraft());
    if (composing.current) return Promise.resolve(leaving && persistDraft());
    if (written.current === current.current || !inputFor(current.current)) {
      const preserved = persistDraft();
      return Promise.resolve(leaving ? preserved : !writeError);
    }
    const write = async () => {
      setStatus('saving');
      try {
        while (written.current !== current.current) {
          const snapshot = current.current;
          const input = inputFor(snapshot);
          if (!input) break;
          committed.current = await (save ? save(input, committed.current) : saveEntry<K>(input));
          written.current = snapshot;
          const preserved = persistDraft();
          if (current.current === snapshot && hasIncomplete(snapshot)) {
            setConflict('');
            setWriteError('');
            setStatus('saved');
            refresh();
            return leaving ? preserved : true;
          }
        }
        setConflict('');
        setWriteError('');
        setStatus('saved');
        refresh();
        return true;
      } catch (error) {
        const message = (error as Error).message;
        setStatus('error');
        persistDraft();
        if (save && error instanceof ApiError && error.status === 409) {
          setConflict(message);
          setWriteError('');
        } else {
          setConflict('');
          setWriteError(message);
          notify(message, true);
        }
        return false;
      }
    };
    task.current = enqueue(write).finally(() => { task.current = undefined; });
    return task.current;
  }

  useEffect(() => {
    if (entry === written.current || !inputFor(entry)) return;
    timer.current = setTimeout(() => void flush(false), 600);
    return () => clearTimeout(timer.current);
  }, [entry]);

  return {
    composition: {
      onCompositionStart: () => { composing.current = true; },
      onCompositionEnd: () => { composing.current = false; timer.current = setTimeout(() => void flush(false), 600); },
      onBlur: () => { if (!composing.current) void flush(false); },
    },
    entry, setEntry, flush, reload, status, conflict, writeError,
    incomplete: hasIncomplete(entry),
    saved: committed.current.saved,
    lastSaved: () => committed.current.saved ? committed.current : undefined,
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
