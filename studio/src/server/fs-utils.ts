import { SLUG_PATTERN } from '@cairn/shared';
import { createHash } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { z } from 'zod';

export class StudioError extends Error {
  readonly statusCode: number;
  readonly code?: string;
  constructor(statusCode: number, message: string, code?: string) {
    super(message);
    this.statusCode = statusCode;
    this.code = code;
  }
}

export const identifier = z.string().regex(SLUG_PATTERN, '使用小写字母、数字及连字符');

type RequestOptions = { fetcher: typeof fetch; service: string; timeout: number; init?: RequestInit; timeoutMessage?: string };

export async function fetchResponse(url: string, { fetcher, service, timeout, init, timeoutMessage }: RequestOptions) {
  const response = await fetcher(url, { signal: AbortSignal.timeout(timeout), ...init }).catch(error => {
    throw new StudioError(502, error.name === 'TimeoutError' && timeoutMessage ? timeoutMessage : `无法连接 ${service}`);
  });
  if (!response.ok) throw new StudioError(502, `${service} 返回 HTTP ${response.status}`);
  return response;
}

export async function fetchJson<T = unknown>(url: string, { invalidJson, ...options }: RequestOptions & { invalidJson?: string }): Promise<T> {
  const response = await fetchResponse(url, options);
  return response.json().catch((error: unknown) => {
    if (invalidJson) throw new StudioError(502, invalidJson);
    throw error;
  });
}

export function assertInsideRoot(root: string, path: string) {
  const target = resolve(root, path);
  const child = relative(root, target);
  if (child === '..' || child.startsWith(`..${sep}`) || isAbsolute(child)) throw new StudioError(400, '路径超出内容目录');
  return target;
}

export const lf = (text: string) => text.replace(/\r\n?/g, '\n');
export const hash = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex');
export const readText = (path: string) => existsSync(path) ? readFileSync(path, 'utf8') : undefined;
export const readJson = (path: string) => JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, '')) as unknown;

export function writeText(path: string, text: string) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, lf(text), 'utf8');
}

export function writeJson(path: string, value: unknown) {
  writeText(path, `${JSON.stringify(value, null, 2)}\n`);
}

export const publishLockFile = '.cairn/publish.lock';

export async function withPublishLock<T>(root: string, run: () => Promise<T>) {
  const lock = join(root, publishLockFile);
  mkdirSync(dirname(lock), { recursive: true });
  let descriptor: number;
  try { descriptor = openSync(lock, 'wx'); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new StudioError(409, '此站点正在发布或清理 R2，请等操作结束后再试');
    throw error;
  }
  try { return await run(); }
  finally { closeSync(descriptor); rmSync(lock, { force: true }); }
}

const editQueues = new Map<string, Promise<void>>();

export async function withEditLock<T>(root: string, write: () => T): Promise<Awaited<T>> {
  const directory = resolve(root);
  const key = process.platform === 'win32' ? directory.toLowerCase() : directory;
  const run = (editQueues.get(key) ?? Promise.resolve()).then(async () => {
    const lock = join(directory, '.cairn', 'edit.lock');
    mkdirSync(dirname(lock), { recursive: true });
    let descriptor: number;
    for (let attempt = 0; ; attempt++) {
      try { descriptor = openSync(lock, 'wx'); break; }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        if (attempt === 25) throw new StudioError(409, '此站点正在写入，请稍后继续', 'edit_locked');
        await new Promise(resolve => setTimeout(resolve, 40));
      }
    }
    try { return await write(); }
    finally { closeSync(descriptor); rmSync(lock, { force: true }); }
  });
  const tail = run.then(() => {}, () => {});
  editQueues.set(key, tail);
  try { return await run; }
  finally { if (editQueues.get(key) === tail) editQueues.delete(key); }
}
