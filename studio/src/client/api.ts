import type { Entry, Kind, MediaImportResult, PublicationPlan, SaveEntry, WorkspaceEvent, WorkspaceSwitchInput } from '../contracts.ts';
import { workspaceHeader } from '../contracts.ts';

let workspaceId: string | undefined;
export const windowId = Math.random().toString(36).slice(2) + Date.now().toString(36);
const workspaceListeners = new Set<(event: WorkspaceEvent) => void>();
let events: EventSource | undefined;

function connectEvents() {
  events?.close();
  events = undefined;
  if (!workspaceId || !workspaceListeners.size) return;
  events = new EventSource(`/api/events?workspace=${encodeURIComponent(workspaceId)}&window=${windowId}`);
  events.onmessage = message => {
    const event = JSON.parse(message.data) as WorkspaceEvent;
    if (event.workspaceId === workspaceId) for (const listener of workspaceListeners) listener(event);
  };
}

export function subscribeWorkspace(listener: (event: WorkspaceEvent) => void) {
  workspaceListeners.add(listener);
  if (!events) connectEvents();
  return () => {
    workspaceListeners.delete(listener);
    if (!workspaceListeners.size) connectEvents();
  };
}

export function bindWorkspace(id: string, switching = false) {
  if (!switching && workspaceId && workspaceId !== id) return false;
  if (workspaceId !== id) { workspaceId = id; connectEvents(); }
  return true;
}

export class ApiError extends Error {
  readonly status: number;
  readonly code?: string;
  readonly plan?: PublicationPlan;
  readonly unlinkable?: string[];
  readonly blocking?: string[];
  constructor(status: number, message: string, code?: string, plan?: PublicationPlan, unlinkable?: string[], blocking?: string[]) {
    super(message); this.status = status; this.code = code; this.plan = plan; this.unlinkable = unlinkable; this.blocking = blocking;
  }
}

export async function api<T>(path: string, method = 'GET', body?: unknown, keepalive = false, requestWorkspaceId = workspaceId): Promise<T> {
  const multipart = body instanceof FormData;
  const headers = new Headers();
  if (requestWorkspaceId) headers.set(workspaceHeader, requestWorkspaceId);
  if (body !== undefined && !multipart) headers.set('Content-Type', 'application/json');
  const response = await fetch(`/api${path}`, { method, keepalive, headers,
    body: body === undefined ? undefined : multipart ? body : JSON.stringify(body) });
  const data = await response.json();
  if (!response.ok) throw new ApiError(response.status, data.message ?? '操作失败', data.code, data.plan, data.unlinkable, data.blocking);
  return data as T;
}

export const entryPath = (kind: Kind, key = 'index', localUpdate = false) =>
  `/entities/${kind}/${encodeURIComponent(key)}${localUpdate ? `?window=${windowId}` : ''}`;
export const switchWorkspace = (input: WorkspaceSwitchInput) => api<{ directory: string; workspaceId: string }>('/workspace/switch', 'POST', input);
export const getEntry = <K extends Kind>(kind: K, key?: string) => api<Entry<K>>(entryPath(kind, key));
export function saveEntry<K extends Kind>(entry: SaveEntry<K>) {
  const { kind, key, data, body, baseRevision, revision } = entry as SaveEntry<Kind> & { revision?: string };
  return api<Entry<K>>(entryPath(kind, key, true), 'PUT', { data, body, baseRevision: 'baseRevision' in entry ? baseRevision : revision });
}
export const mediaUrl = (id: string) => `/api/media/${encodeURIComponent(id)}/file`;
export const assetUrl = (file: string) => `/api/assets/${encodeURIComponent(file)}?poster=1`;

export function upload<T>(path: string, files: File[]) {
  const form = new FormData();
  for (const file of files) form.append('files', file, encodeURIComponent(file.webkitRelativePath || file.name));
  return api<T>(path, 'POST', form);
}

export const importMedia = (files: File[]) => upload<MediaImportResult>('/media/import', files);
export const mediaImportMessage = (failed: MediaImportResult['failed']) => failed.map(({ name, message }) => `「${name}」：${message}`).join('\n');

export async function importSingleMedia(file: File) {
  const { imported, failed } = await importMedia([file]);
  if (failed.length) throw new Error(failed[0].message);
  return imported[0].entry.data;
}
