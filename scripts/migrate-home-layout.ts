import { resolve } from 'node:path';
import { siteSchema } from '@cairn/shared/schemas';
import { readJson, writeJson } from '../studio/src/server/fs-utils.ts';

const directory = process.argv[2];
if (!directory) throw new Error('用法：node scripts/migrate-home-layout.ts <内容目录>');

const path = resolve(directory, 'site.json');
const site = readJson(path) as { home?: { mode: string; blocks?: { key: string }[]; showNow?: boolean } };
const { home } = site;
if (home) {
  const blocks = home.blocks ?? [];
  const kept = blocks.filter(({ key }) => key !== 'intro' && key !== 'now');
  const showNow = home.showNow ?? (home.mode === 'manual' ? blocks.some(({ key }) => key === 'now') : undefined);
  if (kept.length !== blocks.length || showNow !== home.showNow) {
    site.home = { ...home, blocks: kept, showNow };
    siteSchema.parse(site);
    writeJson(path, site);
  }
}
