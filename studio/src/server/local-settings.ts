import { existsSync, mkdirSync, opendirSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { settingsSchema } from '../contracts.ts';
import type { LocalSettings } from '../contracts.ts';
import { readJson, readText, StudioError, writeJson, writeText } from './fs-utils.ts';

export const r2Configured = (config?: LocalSettings['r2']): config is NonNullable<LocalSettings['r2']> => !!config?.enabled;
export const moeriseConfigured = (config?: LocalSettings['moerise']): config is NonNullable<LocalSettings['moerise']> => !!config?.enabled;
export const translationConfigured = (config?: LocalSettings['translation']): config is NonNullable<LocalSettings['translation']> => !!config?.enabled;

export function privateDirectory(root: string) {
  const ignorePath = join(root, '.gitignore');
  const ignore = readText(ignorePath) ?? '';
  if (!ignore.split(/\r?\n/).some(line => ['/.cairn/', '.cairn/', '.cairn', '/.cairn'].includes(line.trim()))) {
    writeText(ignorePath, `${ignore.trimEnd()}${ignore.trimEnd() ? '\n' : ''}.cairn/\n`);
  }
  const directory = join(root, '.cairn');
  mkdirSync(directory, { recursive: true });
  return directory;
}

export function readSettings(root: string): LocalSettings {
  const file = join(root, '.cairn', 'local-settings.json');
  return existsSync(file) ? settingsSchema.parse(readJson(file)) : {};
}

export function obsidianVaultRoot(directory: string) {
  try {
    const root = realpathSync(directory);
    opendirSync(root).closeSync();
    return root;
  } catch { throw new StudioError(400, 'Obsidian 仓库目录不存在或无法读取，请重新选择'); }
}

export function saveSettings(root: string, value: unknown, { verifyObsidian = false } = {}): LocalSettings {
  const settings = settingsSchema.parse(value);
  const directory = settings.obsidianDirectory;
  if (directory && (verifyObsidian || directory !== readSettings(root).obsidianDirectory)) obsidianVaultRoot(directory);
  writeJson(join(privateDirectory(root), 'local-settings.json'), settings, 0o600);
  return settings;
}
