#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

if (process.argv[2] && !process.argv[2].startsWith('--') || process.argv.includes('--help')) {
  const { runCli } = await import('./src/server/cli.ts');
  await runCli(process.argv.slice(2));
} else await startStudio();

async function startStudio() {
  const { ensureSiteEngine, latestMtime } = await import('@cairn/site/engine');
  const { ensureStudioClient } = await import('./src/server/build-studio.ts');
  await ensureSiteEngine();
  const repoRoot = fileURLToPath(new URL('..', import.meta.url));
  ensureStudioClient(repoRoot);
  const entry = new URL('./dist/server/server/index.js', import.meta.url);
  const builtAt = statSync(entry, { throwIfNoEntry: false })?.mtimeMs ?? 0;
  const sourceAt = Math.max(latestMtime(join(repoRoot, 'studio', 'src')), latestMtime(join(repoRoot, 'packages', 'shared', 'src')));
  if (!builtAt || sourceAt > builtAt) {
    const studioDir = join(repoRoot, 'studio');
    const tscBin = join(repoRoot, 'node_modules', 'typescript', 'bin', 'tsc');
    const server = spawnSync(process.execPath, [tscBin, '-p', 'tsconfig.server.json'], { cwd: studioDir, stdio: 'inherit' });
    if (server.status !== 0) process.exit(server.status ?? 1);
  }
  await import(entry.href);
}
