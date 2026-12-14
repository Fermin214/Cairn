import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { Entry, Kind } from '../../contracts.ts';
import { canonicalJson } from '../../home-fields.ts';
import { ApiError, getEntry, saveEntry, subscribeWorkspace } from '../api.ts';
import { useStudio } from '../context.ts';

export type SaveStatus = 'pending' | 'saved' | 'saving' | 'error';
const draftPrefix = (directory: string, kind: Kind) => `cairn-studio-draft:${encodeURIComponent(directory)}:${kind}/`;

function readDraft<K extends Kind>(key: string): { entry: Entry<K>; base?: Entry<K> } | undefined {
  try {
    const draft = JSON.parse(localStorage.getItem(key) ?? 'null') as (Entry<K> & { base?: Entry<K> }) | null;
    if (!draft) return;
    const { kind, key: entryKey, data, body, saved = false, revision, base } = draft;
    return { entry: { kind, key: entryKey, data, body, saved, revision } as Entry<K>, base };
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

const same = (first: unknown, second: unknown) => canonicalJson(first) === canonicalJson(second);
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);

export function rebaseDraft(base: unknown, disk: unknown, draft: unknown): [unknown, unknown] {
  if (same(base, draft)) return [disk, disk];
  if (object(disk) && object(draft) && (object(base) || base === undefined)) {
    const fields = [...new Set([...Object.keys(disk), ...Object.keys(draft), ...Object.keys(base ?? {})])];
    const merged = fields.map(field => rebaseDraft(base?.[field], disk[field], draft[field]));
    const collect = (index: 0 | 1) => Object.fromEntries(fields.map((field, i) => [field, merged[i][index]]).filter(([, value]) => value !== undefined));
    return [collect(0), collect(1)];
  }
  return [base, draft];
}

export function useAutosave<K extends Kind>(initial: Entry<K>, prepare: (entry: Entry<K>, previous: Entry<K>) => Entry<K> | undefined = entry => entry,
  enqueue: (write: () => Promise<boolean>) => Promise<boolean> = write => write(),
  save?: (entry: Entry<K>, previous: Entry<K>) => Promise<Entry<K>>,
  incomplete?: (entry: Entry<K>) => boolean) {
  const { notify, refresh, overview } = useStudio();
  const key = draftPrefix(overview!.contentDirectory, initial.kind) + encodeURIComponent(initial.key);
  const [draft] = useState(() => readDraft<K>(key));
  const olderDraft = useRef(!!draft?.entry.saved && !draft.base);
  const [entry, setRenderEntry] = useState(draft?.entry ?? initial);
  const [conflict, setConflict] = useState(olderDraft.current ? '找到一份旧草稿。你的输入已保留，请先和已保存版本核对。' : '');
  const [writeError, setWriteError] = useState('');
  const [status, setStatus] = useState<SaveStatus>(conflict ? 'error' : entry === initial ? 'saved' : 'pending');
  const current = useRef(entry);
  const written = useRef(initial);
  const committed = useRef(draft?.base ?? initial);
  const task = useRef<Promise<boolean>>(undefined);
  const composing = useRef(false);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const remotePending = useRef(false);
  const active = useRef(true);
  const reading = useRef(false);
  const refreshRef = useRef(refresh);
  refreshRef.current = refresh;
  const inputFor = (snapshot: Entry<K>) => prepare({ ...snapshot, saved: committed.current.saved }, committed.current);
  const hasIncomplete = (snapshot: Entry<K>) => !!incomplete?.(snapshot);

  function persistDraft() {
    try {
      if (current.current !== written.current || hasIncomplete(current.current)) {
        localStorage.setItem(key, JSON.stringify({ ...current.current, saved: committed.current.saved,
          base: !olderDraft.current ? committed.current : undefined }));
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

  async function refreshEntry() {
    if (composing.current || task.current || reading.current || !remotePending.current || !active.current) return;
    remotePending.current = false;
    if (!committed.current.saved && !committed.current.revision) return;
    reading.current = true;
    try {
      const latest = await getEntry<K>(initial.kind as K, initial.key);
      if (!active.current || olderDraft.current || latest.revision === committed.current.revision) return;
      if (composing.current || task.current) { remotePending.current = true; return; }
      if (current.current === written.current && !hasIncomplete(current.current)) {
        current.current = written.current = committed.current = latest;
        setRenderEntry(latest);
        setStatus('saved');
      } else {
        const base = committed.current;
        const draft = current.current;
        const [baseData, data] = rebaseDraft(base.data, latest.data, draft.data);
        const [baseBody, body] = rebaseDraft(base.body, latest.body, draft.body);
        committed.current = { ...latest, data: baseData, body: baseBody, revision: undefined } as Entry<K>;
        const next = { ...draft, data, body, revision: undefined } as Entry<K>;
        if (written.current === current.current) written.current = next;
        current.current = next;
        setRenderEntry(next);
        persistDraft();
      }
      refreshRef.current();
    } catch (error) {
      if (active.current && error instanceof ApiError && error.status === 404) {
        setConflict('这条内容已在另一窗口删除。你的输入已保留。');
        setStatus('error');
      }
    } finally { reading.current = false; }
    if (remotePending.current) void refreshEntry();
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
          const base = committed.current;
          const stored = await (save ? save(input, base) : saveEntry<K>({ ...input,
            baseRevision: base.revision, before: base.saved || base.revision ? { data: base.data, body: base.body } : undefined }));
          const draft = current.current;
          const [baseData, data] = rebaseDraft(input.data, stored.data, draft.data);
          const [baseBody, body] = rebaseDraft(input.body ? { ...base.body, ...input.body } : base.body, stored.body, draft.body);
          const revision = same(baseData, stored.data) && same(baseBody, stored.body) ? stored.revision : undefined;
          committed.current = { ...stored, data: baseData, body: baseBody, revision } as Entry<K>;
          const merged = { ...draft, data, body, saved: stored.saved, revision } as Entry<K>;
          current.current = merged;
          if (draft === snapshot) written.current = merged;
          setRenderEntry(merged);
          const preserved = persistDraft();
          if (draft === snapshot && hasIncomplete(merged)) {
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
        if (error instanceof ApiError && error.status === 409) {
          setConflict(message);
          setWriteError('');
          if (!save) notify(message, true);
        } else {
          setConflict('');
          setWriteError(message);
          notify(message, true);
        }
        return false;
      }
    };
    task.current = enqueue(write).finally(() => { task.current = undefined; void refreshEntry(); });
    return task.current;
  }

  const handleRemote = useRef(refreshEntry);
  handleRemote.current = refreshEntry;
  useEffect(() => {
    active.current = true;
    const unsubscribe = subscribeWorkspace(event => {
      if (event.kind !== 'workspace' && (event.kind !== initial.kind || event.key && event.key !== initial.key)) return;
      if (event.revision && event.revision === committed.current.revision) return;
      remotePending.current = true;
      void handleRemote.current();
    });
    return () => { active.current = false; unsubscribe(); };
  }, [key]);

  useEffect(() => {
    if (entry === written.current || !inputFor(entry)) return;
    timer.current = setTimeout(() => void flush(false), 600);
    return () => clearTimeout(timer.current);
  }, [entry]);

  return {
    composition: {
      onCompositionStart: () => { composing.current = true; },
      onCompositionEnd: () => {
        composing.current = false;
        clearTimeout(timer.current);
        timer.current = setTimeout(() => void flush(false), 600);
        queueMicrotask(() => void handleRemote.current());
      },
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
