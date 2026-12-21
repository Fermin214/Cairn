import { spawnSync } from 'node:child_process';
import { statSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { commentsWorker } from './comments-deploy.ts';
import { ensureSiteEngine, latestMtime } from '@cairn/site/engine';

export async function startStudio(repositoryRoot: string) {
  await ensureSiteEngine();
  commentsWorker();
  ensureStudioClient(repositoryRoot);
  const studio = join(repositoryRoot, 'studio');
  const entry = join(studio, 'dist', 'server', 'server', 'index.js');
  const builtAt = statSync(entry, { throwIfNoEntry: false })?.mtimeMs ?? 0;
  const sourceAt = Math.max(latestMtime(join(studio, 'src', 'server')), latestMtime(join(repositoryRoot, 'packages', 'shared', 'src')),
    statSync(join(studio, 'src', 'contracts.ts')).mtimeMs, statSync(join(studio, 'tsconfig.server.json')).mtimeMs);
  if (!builtAt || sourceAt > builtAt) {
    const tsc = join(repositoryRoot, 'node_modules', 'typescript', 'bin', 'tsc');
    const result = spawnSync(process.execPath, [tsc, '-p', 'tsconfig.server.json'], { cwd: studio, stdio: 'inherit' });
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error('工作台服务端编译失败');
  }
  await import(pathToFileURL(entry).href);
}

export function ensureStudioClient(repositoryRoot: string) {
  const studio = join(repositoryRoot, 'studio');
  const html = statSync(join(studio, 'dist', 'client', 'index.html'), { throwIfNoEntry: false });
  const sourceAt = Math.max(latestMtime(join(studio, 'src', 'client')),
    latestMtime(join(repositoryRoot, 'packages', 'shared', 'src')));
  if (html?.isFile() && html.mtimeMs >= sourceAt) return;
  const vite = join(repositoryRoot, 'node_modules', 'vite', 'bin', 'vite.js');
  const result = spawnSync(process.execPath, [vite, 'build'], { cwd: studio, stdio: 'pipe' });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    process.stderr.write(result.stderr);
    throw new Error('工作台前端编译失败');
  }
}
