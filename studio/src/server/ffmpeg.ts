import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

export const runFile = promisify(execFile);

export async function hasFfmpeg(run = runFile) {
  try { await run('ffmpeg', ['-version']); return true; }
  catch { return false; }
}
