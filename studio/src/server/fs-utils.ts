import { createHash } from 'node:crypto';
import { copyFileSync, cpSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { z } from 'zod';

export class StudioError extends Error {
  readonly statusCode: number;
  constructor(statusCode: number, message: string) {
    super(message);
    this.statusCode = statusCode;
  }
}

export const identifier = z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, '使用小写字母、数字及连字符');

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

export function linkOrCopy(source: string, destination: string) {
  try { linkSync(source, destination); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw error;
    copyFileSync(source, destination);
  }
}

export function movePath(source: string, destination: string) {
  try { renameSync(source, destination); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw error;
    const staging = mkdtempSync(join(dirname(destination), '.cairn-move-'));
    const copy = join(staging, 'content');
    try {
      cpSync(source, copy, { recursive: true });
      renameSync(copy, destination);
    } finally { rmSync(staging, { recursive: true, force: true }); }
    rmSync(source, { recursive: true });
  }
}
