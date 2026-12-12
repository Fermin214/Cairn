import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const result = spawnSync(process.execPath, [join(dirname(require.resolve('astro/package.json')), 'bin/astro.mjs'), 'build', ...process.argv.slice(2)], {
  cwd: new URL('../site/', import.meta.url), stdio: 'inherit',
  env: { ...process.env, ASTRO_TELEMETRY_DISABLED: '1' },
});
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
