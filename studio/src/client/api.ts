import type { Entry, Kind, MediaImportResult, SaveEntry } from '../contracts.ts';
import { workspaceHeader } from '../contracts.ts';

let workspaceId: string | undefined;

export function bindWorkspace(id: string, switching = false) {
  if (!switching && workspaceId && workspaceId !== id) return false;
  workspaceId = id;
  return true;
}

export class ApiError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

export async function api<T>(path: string, method = 'GET', body?: unknown, keepalive = false): Promise<T> {
  const multipart = body instanceof FormData;
  const headers = new Headers();
  if (workspaceId) headers.set(workspaceHeader, workspaceId);
  if (body !== undefined && !multipart) headers.set('Content-Type', 'application/json');
  const response = await fetch(`/api${path}`, { method, keepalive, headers,
    body: body === undefined ? undefined : multipart ? body : JSON.stringify(body) });
  const data = await response.json();
  if (!response.ok) throw new ApiError(response.status, data.message ?? '操作失败');
  return data as T;
}

export const entryPath = (kind: Kind, key = 'index') => `/entities/${kind}/${encodeURIComponent(key)}`;
export const getEntry = <K extends Kind>(kind: K, key?: string) => api<Entry<K>>(entryPath(kind, key));
export const saveEntry = <K extends Kind>({ kind, key, data, body }: SaveEntry<K>) => api<Entry<K>>(entryPath(kind, key), 'PUT', { data, body });
export const mediaUrl = (id: string) => `/api/media/${encodeURIComponent(id)}/file`;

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
