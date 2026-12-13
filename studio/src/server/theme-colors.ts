import { join } from 'node:path';
import sharp from 'sharp';
import { paletteFromImage, validateTheme } from '@cairn/shared';
import type { ColorMode } from '@cairn/shared';
import { readText, StudioError } from './fs-utils.ts';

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
