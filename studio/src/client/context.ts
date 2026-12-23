import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import type { SetStateAction } from 'react';
import type { EditTarget } from '@cairn/shared/operations';
import type { Locale } from '@cairn/shared';
import type { Collection } from '@cairn/shared';
import type { Entry, Overview, WorkspaceEvent } from '../contracts.ts';
import type { CommentsCache } from './comments-cache.ts';
import { api } from './api.ts';

export type SwitchHint = { locale?: Locale; route?: string; scrollY?: number; selection?: EditTarget };

export interface StudioContext {
  overview?: Overview;
  commentCache: CommentsCache;
  bilingual: boolean;
  entryKey?: string;
  revision: number;
  switchHint?: SwitchHint;
  clearSwitchHint(): void;
  refresh(kind?: WorkspaceEvent['kind'] | 'overview'): void;
  confirm(title: string, accept: string, cancel?: string): Promise<boolean>;
  reloadWorkspace(id: string): Promise<void>;
  navigate(view: string): void;
  setSavedBilingual(value: boolean): void;
  setSectionDraft(sections: Overview['sections']): void;
  flushEdits(leaving?: boolean): Promise<boolean>;
  guardNavigation(guard: (leaving: boolean) => Promise<boolean>): () => void;
  notify(message: string, error?: boolean): void;
  notifyUndo(message: string, undo: () => void, commit?: () => void): void;
}

export const Studio = createContext<StudioContext | null>(null);
export const useStudio = () => useContext(Studio)!;

type Resource = {
  data?: unknown;
  request?: Promise<void>;
  listeners: Set<() => void>;
};
const resources = new Map<string, Map<string, Resource>>();

function revalidate(workspaceId: string, resource: Resource, path: string, notify: StudioContext['notify']) {
  if (resource.request) return;
  const request = api(path, 'GET', undefined, false, workspaceId).then(data => {
    if (resource.request !== request) return;
    resource.data = data;
    for (const listener of resource.listeners) listener();
  }).catch(error => {
    if (resource.request === request && resource.listeners.size) notify(error.message, true);
  }).finally(() => { if (resource.request === request) resource.request = undefined; });
  resource.request = request;
}

export function invalidateData(workspaceId: string, kind: WorkspaceEvent['kind'] | 'overview', notify: StudioContext['notify'], skipList = false) {
  for (const [path, resource] of resources.get(workspaceId) ?? []) {
    const [, group, entity] = path.split('/');
    if (skipList && path === `/entities/${kind}`) continue;
    const affected = kind === 'workspace' || group === 'entities' && (entity === kind || kind === 'site' && (entity === 'articles' || entity === 'gallery')) ||
      (group === 'media' || group === 'trash') && ['media', 'articles', 'gallery', 'games', 'notes', 'site', 'now', 'projects', 'about'].includes(kind) ||
      kind === 'preferences' && group === 'preferences' || kind === 'theme' && group === 'appearance';
    if (!affected) continue;
    resource.request = undefined;
    if (resource.listeners.size) revalidate(workspaceId, resource, path, notify);
    else resource.data = undefined;
  }
}

function updateEntityCache(workspaceId: string, kind: Entry['kind'], notify: StudioContext['notify'], update: (entries: Entry[]) => Entry[]) {
  const path = `/entities/${kind}`;
  const resource = resources.get(workspaceId)?.get(path);
  if (!resource) return;
  const interrupted = !!resource.request;
  resource.request = undefined;
  if (Array.isArray(resource.data)) {
    resource.data = update(resource.data);
    for (const listener of resource.listeners) listener();
  }
  if (resource.listeners.size && (interrupted || !Array.isArray(resource.data))) revalidate(workspaceId, resource, path, notify);
}

export function upsertEntityCache(workspaceId: string, kind: Entry['kind'], entry: Entry, notify: StudioContext['notify']) {
  updateEntityCache(workspaceId, kind, notify, entries => entries.some(item => item.key === entry.key)
    ? entries.map(item => item.key === entry.key ? entry : item) : [...entries, entry]);
}

export function removeEntityCache(workspaceId: string, kind: Entry['kind'], key: string, notify: StudioContext['notify']) {
  updateEntityCache(workspaceId, kind, notify, entries => entries.filter(item => item.key !== key));
}

export function hasEntityRevision(event: WorkspaceEvent) {
  const entries = resources.get(event.workspaceId)?.get(`/entities/${event.kind}`)?.data;
  return !!event.revision && Array.isArray(entries) && entries.some((entry: Entry) => entry.key === event.key && entry.revision === event.revision);
}

export function useDataState<T>(path: string) {
  const { overview, notify } = useStudio();
  const workspaceId = overview!.workspaceId;
  const resource = useMemo(() => {
    let cache = resources.get(workspaceId);
    if (!cache) resources.set(workspaceId, cache = new Map());
    let resource = cache.get(path);
    if (!resource) cache.set(path, resource = { listeners: new Set() });
    return resource;
  }, [workspaceId, path]);
  const subscribe = useCallback((listener: () => void) => {
    resource.listeners.add(listener);
    return () => { resource.listeners.delete(listener); };
  }, [resource]);
  const data = useSyncExternalStore(subscribe, () => resource.data) as T | undefined;
  useEffect(() => { if (resource.data === undefined) revalidate(workspaceId, resource, path, notify); }, [workspaceId, resource, path]);
  function setData(next: SetStateAction<T | undefined>) {
    resource.request = undefined;
    resource.data = typeof next === 'function' ? (next as (current?: T) => T | undefined)(resource.data as T | undefined) : next;
    for (const listener of resource.listeners) listener();
  }
  return [data, setData] as const;
}

export function seedOverviewData(workspaceId: string, overview: Overview) {
  const cache = resources.get(workspaceId) ?? new Map<string, Resource>();
  resources.set(workspaceId, cache);
  for (const [kind, entry] of Object.entries(overview.initialPages ?? {})) {
    if (!entry) continue;
    const path = `/entities/${kind}/index`;
    const resource = cache.get(path) ?? { listeners: new Set<() => void>() };
    resource.data = entry;
    resource.request = undefined;
    cache.set(path, resource);
    for (const listener of resource.listeners) listener();
  }
}

export function clearWorkspaceData(workspaceId: string) { resources.delete(workspaceId); }

export function preloadData(workspaceId: string, path: string, notify: StudioContext['notify']) {
  const cache = resources.get(workspaceId) ?? new Map<string, Resource>();
  resources.set(workspaceId, cache);
  const resource = cache.get(path) ?? { listeners: new Set<() => void>() };
  cache.set(path, resource);
  if (resource.data === undefined) revalidate(workspaceId, resource, path, notify);
}

export function useData<T>(path: string) {
  return useDataState<T>(path)[0];
}

export function useEntries<K extends Collection>(kind: K) {
  return useData<Entry<K>[]>(`/entities/${kind}`);
}

export function useEntrySelection<K extends Collection>(entries?: Entry<K>[]) {
  const { entryKey, switchHint } = useStudio();
  const [selection, setSelection] = useState<Entry<K> | null>();
  const routed = entries?.find(entry => encodeURIComponent(entry.key) === entryKey);
  const target = switchHint?.selection;
  const picked = routed && target?.kind === routed.kind && 'id' in target && target.id === routed.key ? routed : undefined;
  useEffect(() => { if (picked) setSelection(picked); }, [picked]);
  const selected = picked ?? (selection === undefined ? routed : selection);
  return [selected, (entry?: Entry<K>) => setSelection(entry ?? null)] as const;
}

export function useNavigationGuard(guard: (leaving: boolean) => Promise<boolean>, enabled = true) {
  const { guardNavigation } = useStudio();
  const latest = useRef(guard);
  useLayoutEffect(() => { latest.current = guard; });
  useLayoutEffect(() => enabled ? guardNavigation(leaving => latest.current(leaving)) : undefined, [guardNavigation, enabled]);
}

export async function runNavigationGuards(guards: Set<(leaving: boolean) => Promise<boolean>>, leaving: boolean) {
  for (const guard of [...guards].reverse()) if (!await guard(leaving)) return false;
  return true;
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
