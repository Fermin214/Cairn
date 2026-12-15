import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { contentDirectory, repositoryRoot } from '@cairn/shared/node';
import { ensureSiteEngine, exportSite } from '@cairn/site/engine';

const { values } = parseArgs({ options: { 'engine-only': { type: 'boolean' }, outDir: { type: 'string' } } });
const envFile = join(repositoryRoot, '.env');
if (existsSync(envFile)) process.loadEnvFile(envFile);
if (values['engine-only']) await ensureSiteEngine();
else await exportSite(contentDirectory(), resolve(repositoryRoot, 'site', values.outDir ?? 'dist'), process.env.CAIRN_SITE_URL);
