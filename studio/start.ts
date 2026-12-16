#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

if (process.argv[2] && !process.argv[2].startsWith('--') || process.argv.includes('--help')) {
  const { runCli } = await import('./src/server/cli.ts');
  await runCli(process.argv.slice(2));
} else await startStudio();

async function startStudio() {
  const { ensureSiteEngine, latestMtime } = await import('@cairn/site/engine');
  await ensureSiteEngine();
  const repoRoot = fileURLToPath(new URL('..', import.meta.url));
  const entry = new URL('./dist/server/server/index.js', import.meta.url);
  const clientHtml = new URL('./dist/client/index.html', import.meta.url);
  const builtAt = existsSync(entry) && existsSync(clientHtml)
    ? Math.min(statSync(entry).mtimeMs, statSync(clientHtml).mtimeMs)
    : 0;
  const sourceAt = Math.max(latestMtime(join(repoRoot, 'studio', 'src')), latestMtime(join(repoRoot, 'packages', 'shared', 'src')));
  if (!builtAt || sourceAt > builtAt) {
    const studioDir = join(repoRoot, 'studio');
    const viteBin = join(repoRoot, 'node_modules', 'vite', 'bin', 'vite.js');
    const tscBin = join(repoRoot, 'node_modules', 'typescript', 'bin', 'tsc');
    const client = spawnSync(process.execPath, [viteBin, 'build'], { cwd: studioDir, stdio: 'inherit' });
    if (client.status !== 0) process.exit(client.status ?? 1);
    const server = spawnSync(process.execPath, [tscBin, '-p', 'tsconfig.server.json'], { cwd: studioDir, stdio: 'inherit' });
    if (server.status !== 0) process.exit(server.status ?? 1);
  }
  await import(entry.href);
}
