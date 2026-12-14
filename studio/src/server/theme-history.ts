import { existsSync } from 'node:fs';
import { safeThemeCss, themeCss, themeSchema } from '@cairn/shared';
import type { Theme } from '@cairn/shared';
import { privateDirectory } from './local-settings.ts';
import { readJson, readText, StudioError, writeJson } from './fs-utils.ts';
import type { ContentStore } from './store.ts';

const file = '.cairn/theme-history.json';
type Appearance = { theme: Theme; css: string };
type History = Appearance & { at: string };
export function appearance(store: ContentStore): Appearance {
  return { theme: existsSync(store.path('theme.json')) ? themeSchema.parse(readJson(store.path('theme.json'))) : { version: 1 },
    css: readText(store.path('theme.css')) ?? '' };
}
export function themeHistory(store: ContentStore) {
  return existsSync(store.path(file)) ? readJson(store.path(file)) as History[] : [];
}
export function saveAppearance(store: ContentStore, next: Appearance, before = appearance(store)) {
  const theme = themeSchema.parse(next.theme);
  try { themeCss(theme); if (theme.customCss !== false) safeThemeCss(next.css); }
  catch (error) { throw new StudioError(400, (error as Error).message); }
  if (JSON.stringify(before) === JSON.stringify({ theme, css: next.css })) return { theme, css: next.css };
  privateDirectory(store.root);
  writeJson(store.path(file), [{ ...before, at: new Date().toISOString() }, ...themeHistory(store)].slice(0, 10));
  store.writeJson('theme.json', theme);
  if (next.css.trim()) store.writeText('theme.css', next.css);
  else store.removeFile('theme.css');
  return { theme, css: next.css };
}
export function restoreAppearance(store: ContentStore, index: number | undefined, group: 'all' | 'colors' | 'typography' | 'density' | 'css') {
  const before = appearance(store);
  const source = index === undefined ? { theme: { version: 1 } as Theme, css: '' } : themeHistory(store)[index];
  if (!source) throw new StudioError(404, '找不到这条主题记录');
  if (group === 'all') return saveAppearance(store, source, before);
  if (group === 'css') return saveAppearance(store, { theme: { ...before.theme, customCss: source.theme.customCss }, css: source.css }, before);
  return saveAppearance(store, { ...before, theme: { ...before.theme, [group]: source.theme[group] } }, before);
}
