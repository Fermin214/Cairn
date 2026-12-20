import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

export const runFile = promisify(execFile);

export async function hasFfmpeg(run = runFile) {
  try { await run('ffmpeg', ['-version'], { timeout: 5000, windowsHide: true }); return true; }
  catch { return false; }
}

export type FfmpegState = 'unknown' | 'available' | 'unavailable';
let detection: Promise<boolean> | undefined;
let detected: FfmpegState = 'unknown';

export function ffmpegStatus() { return detected; }

export function detectFfmpeg() {
  return detection ??= hasFfmpeg().then(available => {
    detected = available ? 'available' : 'unavailable';
    return available;
  });
}
