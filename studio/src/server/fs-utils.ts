import { SLUG_PATTERN } from '@cairn/shared';
import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, rmdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { z } from 'zod';

export class StudioError extends Error {
  readonly statusCode: number;
  readonly code?: string;
  readonly unlinkable?: string[];
  readonly blocking?: string[];
  constructor(statusCode: number, message: string, code?: string, details?: { unlinkable?: string[]; blocking?: string[] }) {
    super(message);
    this.statusCode = statusCode;
    this.code = code;
    this.unlinkable = details?.unlinkable;
    this.blocking = details?.blocking;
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

export function writeText(path: string, text: string, initialMode = 0o666) {
  const directory = dirname(path);
  mkdirSync(directory, { recursive: true });
  const previous = statSync(path, { throwIfNoEntry: false });
  const mode = previous ? previous.mode & 0o777 : initialMode;
  const temporary = join(directory, `.${basename(path)}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`);
  try {
    writeFileSync(temporary, lf(text), { encoding: 'utf8', mode });
    if (previous && process.platform !== 'win32') chmodSync(temporary, mode);
    let firstError: unknown;
    for (const delay of [20, 50, 100, undefined]) {
      try { renameSync(temporary, path); return; }
      catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (process.platform !== 'win32' || !code || !['EPERM', 'EACCES', 'EBUSY'].includes(code)) throw error;
        firstError ??= error;
        if (delay === undefined) throw firstError;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delay);
      }
    }
  } catch (error) {
    try { rmSync(temporary, { force: true }); }
    finally { throw error; }
  }
}

export function writeJson(path: string, value: unknown, initialMode?: number) {
  writeText(path, `${JSON.stringify(value, null, 2)}\n`, initialMode);
}

export const publishLockFile = '.cairn/publish.lock';
const lockMetadata = z.object({ pid: z.int32().positive(), createdAt: z.int().nonnegative(), token: z.string().optional() });

function readLock(lock: string) {
  try { return lockMetadata.safeParse(readJson(lock)).data; }
  catch (error) {
    if (!(error instanceof SyntaxError) && (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

function isProcessAlive(pid: number) {
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code !== 'ESRCH'; }
}

function lockState(lock: string) {
  try {
    const metadata = readLock(lock);
    const active = metadata ? isProcessAlive(metadata.pid) : Date.now() - statSync(lock).mtimeMs <= 2000;
    return active ? 'active' : 'stale';
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'missing';
    throw error;
  }
}

function hasActiveLock(lock: string) {
  const state = lockState(lock);
  if (state !== 'stale') return state === 'active';
  const recovery = join(dirname(lock), '.lock-recovery');
  try { mkdirSync(recovery); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return true;
    throw error;
  }
  try {
    const current = lockState(lock);
    if (current === 'stale') rmSync(lock, { force: true });
    return current === 'active';
  } finally { rmdirSync(recovery); }
}

function acquireLock(lock: string) {
  const token = randomBytes(8).toString('hex');
  for (let recoveries = 0; ; recoveries++) {
    let descriptor: number;
    try { descriptor = openSync(lock, 'wx', 0o600); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      if (recoveries === 2 || hasActiveLock(lock)) return;
      continue;
    }
    try {
      try { writeFileSync(descriptor, JSON.stringify({ pid: process.pid, createdAt: Date.now(), token })); }
      finally { closeSync(descriptor); }
    } catch (error) {
      rmSync(lock, { force: true });
      throw error;
    }
    return () => {
      if (readLock(lock)?.token === token) rmSync(lock, { force: true });
    };
  }
}

export function hasActivePublishLock(root: string) {
  return hasActiveLock(join(root, publishLockFile));
}

export async function withPublishLock<T>(root: string, run: () => Promise<T>) {
  const lock = join(root, publishLockFile);
  mkdirSync(dirname(lock), { recursive: true });
  const release = acquireLock(lock);
  if (!release) throw new StudioError(409, '此站点正在发布或清理 R2，请等操作结束后再试');
  try { return await run(); }
  finally { release(); }
}

const editQueues = new Map<string, Promise<void>>();

export async function withEditLock<T>(root: string, write: () => T): Promise<Awaited<T>> {
  const directory = resolve(root);
  const key = process.platform === 'win32' ? directory.toLowerCase() : directory;
  const run = (editQueues.get(key) ?? Promise.resolve()).then(async () => {
    const lock = join(directory, '.cairn', 'edit.lock');
    mkdirSync(dirname(lock), { recursive: true });
    for (let attempt = 0; ; attempt++) {
      const release = acquireLock(lock);
      if (release) {
        try { return await write(); }
        finally { release(); }
      }
      if (attempt === 25) throw new StudioError(409, '此站点正在写入，请稍后继续', 'edit_locked');
      await new Promise(resolve => setTimeout(resolve, 40));
    }
  });
  const tail = run.then(() => {}, () => {});
  editQueues.set(key, tail);
  try { return await run; }
  finally { if (editQueues.get(key) === tail) editQueues.delete(key); }
}
