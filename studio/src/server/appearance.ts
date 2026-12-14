import { existsSync } from 'node:fs';
import { safeThemeCss, themeCss, themeSchema } from '@cairn/shared';
import type { Theme } from '@cairn/shared';
import { readJson, readText, StudioError } from './fs-utils.ts';
import type { ContentStore } from './store.ts';

type Appearance = { theme: Theme; css: string };
export function appearance(store: ContentStore): Appearance {
  return { theme: existsSync(store.path('theme.json')) ? themeSchema.parse(readJson(store.path('theme.json'))) : { version: 1 },
    css: readText(store.path('theme.css')) ?? '' };
}
export function saveAppearance(store: ContentStore, next: Appearance) {
  const theme = themeSchema.parse(next.theme);
  try { themeCss(theme); if (theme.customCss !== false) safeThemeCss(next.css); }
  catch (error) { throw new StudioError(400, (error as Error).message); }
  store.writeJson('theme.json', theme);
  if (next.css.trim()) store.writeText('theme.css', next.css);
  else store.removeFile('theme.css');
  return { theme, css: next.css };
}
