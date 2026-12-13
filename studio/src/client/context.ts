import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { Locale } from '@cairn/shared';
import type { Collection, Entry, Overview } from '../contracts.ts';
import { api } from './api.ts';

export type SwitchHint = { locale?: Locale; route?: string; scrollY?: number; selection?: Record<string, unknown> };

export interface StudioContext {
  overview?: Overview;
  bilingual: boolean;
  entryKey?: string;
  mediaTab: boolean;
  revision: number;
  switchHint?: SwitchHint;
  clearSwitchHint(): void;
  refresh(): void;
  reloadWorkspace(id: string): Promise<void>;
  navigate(view: string): void;
  setSavedBilingual(value: boolean): void;
  setSectionDraft(sections: Overview['sections']): void;
  flushEdits(): Promise<boolean>;
  guardNavigation(guard: (leaving: boolean) => Promise<boolean>): () => void;
  notify(message: string, error?: boolean): void;
  notifyUndo(message: string, undo: () => void, commit?: () => void): void;
}

export const Studio = createContext<StudioContext | null>(null);
export const useStudio = () => useContext(Studio)!;

export function useDataState<T>(load: () => Promise<T>) {
  const { revision, notify } = useStudio();
  const [data, setData] = useState<T>();
  useEffect(() => {
    let active = true;
    load().then(result => { if (active) setData(result); }).catch(error => { if (active) notify(error.message, true); });
    return () => { active = false; };
  }, [revision]);
  return [data, setData] as const;
}

export function useData<T>(load: () => Promise<T>) {
  return useDataState(load)[0];
}

const entriesCache = new Map<string, { revision: number; items: Entry<Collection>[] }>();

export function useEntries<K extends Collection>(kind: K): Entry<K>[] | undefined {
  const { overview, revision, entryKey, notify } = useStudio();
  const cacheKey = overview?.workspaceId ? `${overview.workspaceId}:${kind}` : undefined;
  const [data, setData] = useState<Entry<K>[] | undefined>(() => {
    const cached = cacheKey ? entriesCache.get(cacheKey) : undefined;
    if (!cached) return undefined;
    if (entryKey && cached.revision !== revision) return undefined;
    return cached.items as Entry<K>[];
  });
  useEffect(() => {
    let active = true;
    const cached = cacheKey ? entriesCache.get(cacheKey) : undefined;
    if (cached && (!entryKey || cached.revision === revision)) {
      setData(cached.items as Entry<K>[]);
    }
    api<Entry<K>[]>(`/entities/${kind}`).then(result => {
      if (cacheKey) entriesCache.set(cacheKey, { revision, items: result });
      if (active) setData(result);
    }).catch(error => { if (active) notify(error.message, true); });
    return () => { active = false; };
  }, [cacheKey, kind, revision]);
  return data;
}

export function useEntrySelection<K extends Collection>(entries?: Entry<K>[]) {
  const { entryKey } = useStudio();
  const [selection, setSelection] = useState<Entry<K> | null>();
  const selected = selection === undefined ? entries?.find(entry => encodeURIComponent(entry.key) === entryKey) : selection;
  return [selected, (entry?: Entry<K>) => setSelection(entry ?? null)] as const;
}

export function useNavigationGuard(guard: (leaving: boolean) => Promise<boolean>) {
  const { guardNavigation } = useStudio();
  const latest = useRef(guard);
  useLayoutEffect(() => { latest.current = guard; });
  useLayoutEffect(() => guardNavigation(leaving => latest.current(leaving)), [guardNavigation]);
}

export function useEntryOrder<K extends 'games' | 'gallery'>(kind: K, entries?: Entry<K>[]) {
  const { refresh, notify } = useStudio();
  const [change, setChange] = useState<{ source: Entry<K>[]; result: Entry<K>[] }>();
  const [moving, setMoving] = useState(false);
  async function reorder(items: Entry<K>[]) {
    if (moving || !entries) return;
    setMoving(true);
    try {
      const result = await api<Entry<K>[]>(`/order/${kind}`, 'PUT', items.map(item => item.key));
      setChange({ source: entries, result });
      refresh();
    } catch (error) { notify((error as Error).message, true); }
    finally { setMoving(false); }
  }
  return { ordered: change && change.source === entries ? change.result : entries, reorder };
}
