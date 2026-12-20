#!/usr/bin/env node
import { repositoryRoot } from '@cairn/shared/node';

if (process.argv[2] && !process.argv[2].startsWith('--') || process.argv.includes('--help')) {
  const { runCli } = await import('./src/server/cli.ts');
  await runCli(process.argv.slice(2));
} else {
  const { startStudio } = await import('./src/server/build-studio.ts');
  await startStudio(repositoryRoot);
}
