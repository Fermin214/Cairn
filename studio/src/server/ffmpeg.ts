import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

export const runFile = promisify(execFile);

export async function hasFfmpeg(run = runFile) {
  try { await run('ffmpeg', ['-version']); return true; }
  catch { return false; }
}

export type FfmpegState = 'unknown' | 'available' | 'unavailable';
let detection: Promise<boolean> | undefined;

export function detectFfmpeg(run = runFile) {
  return detection ??= Promise.race([
    hasFfmpeg(run),
    new Promise<boolean>(resolve => setTimeout(() => resolve(false), 5000)),
  ]).finally(() => { detection = undefined; });
}
