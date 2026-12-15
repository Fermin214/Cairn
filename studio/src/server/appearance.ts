import { existsSync } from 'node:fs';
import { join } from 'node:path';
import sharp from 'sharp';
import { paletteFromImage, safeThemeCss, themeCss, themeSchema, validateTheme } from '@cairn/shared';
import type { ColorMode, Theme } from '@cairn/shared';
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

export async function colorsFromHero(file: string | Buffer, mode: ColorMode) {
  const stats = await sharp(await sharp(file).resize(48, 48, { fit: 'inside' }).flatten().toBuffer()).stats();
  const { r, g, b } = stats.dominant;
  return paletteFromImage([r, g, b], mode);
}

export function validateThemeFile(directory: string, options?: { strict?: boolean }) {
  const text = readText(join(directory, 'theme.json'));
  const result = validateTheme(text ? JSON.parse(text) : { version: 1 });
  if (options?.strict && result.issues.length) throw new StudioError(400, result.issues.map(issue =>
    `theme.json ${issue.mode} ${issue.use}：${issue.ratio.toFixed(3)}∶1，最低 ${issue.minimum}∶1，建议 ${issue.suggestion}`).join('\n'));
  return result;
}
