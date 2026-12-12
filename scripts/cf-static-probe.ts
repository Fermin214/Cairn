import { cpSync, existsSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { repositoryRoot } from '@cairn/shared';

const { values } = parseArgs({ options: { assets: { type: 'string' }, worker: { type: 'string' }, directory: { type: 'string' } } });
const assets = realpathSync(values.assets ?? join(repositoryRoot, 'site', 'dist'));
const name = values.worker ?? 'cairn-cf-probe';
if (!/^[a-z][a-z0-9-]{0,62}$/.test(name)) throw new Error('请使用独立测试 Worker 名称');
for (const file of ['index.html', '404.html', 'rss.xml']) if (!existsSync(join(assets, file))) throw new Error(`静态目录缺少 ${file}`);
const base = resolve(values.directory ?? join(repositoryRoot, '.local', 'tmp'));
mkdirSync(base, { recursive: true });
const directory = mkdtempSync(join(base, 'cf-static-'));
cpSync(assets, join(directory, 'static'), { recursive: true });
writeFileSync(join(directory, 'package.json'), JSON.stringify({ name, type: 'module', private: true,
  devDependencies: { cf: '1.1.0', wrangler: '4.173.1' } }, null, 2));
writeFileSync(join(directory, 'cloudflare.config.ts'), `import { defineConfig } from 'cf/config';

export default defineConfig({ worker: {
  name: '${name}',
  compatibilityDate: '2026-12-10',
  assets: { htmlHandling: 'force-trailing-slash', notFoundHandling: '404-page' },
} });
`);
writeFileSync(join(directory, 'wrangler.config.ts'), `import { defineWranglerConfig } from 'wrangler/experimental-config';

export default defineWranglerConfig({ assetsDirectory: './static', types: { generate: false } });
`);
console.log(directory);
