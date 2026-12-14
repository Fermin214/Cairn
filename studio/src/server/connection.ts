import { existsSync } from 'node:fs';
import { z } from 'zod';
import { readJson, StudioError } from './fs-utils.ts';
import type { ContentStore } from './store.ts';

export const connectionSchema = z.object({ port: z.number().int().min(1).max(65535), token: z.string().regex(/^[a-f\d]{64}$/),
  pid: z.number().int().positive(), owner: z.enum(['studio', 'cli', 'plugin']) });
export type Connection = z.infer<typeof connectionSchema>;
export function connectionFile(store: ContentStore) { return store.path('.cairn/studio-session.json'); }
export function connectionFor(store: ContentStore) {
  const path = connectionFile(store);
  if (existsSync(path)) return connectionSchema.parse(readJson(path));
}

export async function callApi(connection: Connection, method: string, path: string, body?: unknown) {
  const multipart = body instanceof FormData;
  const response = await fetch(`http://127.0.0.1:${connection.port}${path}`, {
    method,
    headers: { Authorization: `Bearer ${connection.token}`, ...(body !== undefined && !multipart ? { 'Content-Type': 'application/json' } : {}) },
    body: multipart ? body : body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await response.json();
  if (!response.ok) throw new StudioError(response.status, data.message);
  return data;
}
