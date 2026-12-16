import { spawnSync } from 'node:child_process';
import { statSync } from 'node:fs';
import { join } from 'node:path';
import { latestMtime } from '@cairn/site/engine';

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
