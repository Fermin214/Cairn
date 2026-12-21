import type { Site } from '@cairn/shared';
import { existsSync, mkdirSync, opendirSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { settingsSchema } from '../contracts.ts';
import type { LocalSettings, ClientSettings } from '../contracts.ts';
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

export function clientSettings(value: LocalSettings): ClientSettings {
  const { comments, commentsSiteId: _siteId, ...settings } = value;
  if (!comments) return settings;
  const { sessionSecret: _session, commentsConfigVersion: _version, googleSecret, githubSecret, steamApiKey, turnstileSecret, resendApiKey, ...publicFields } = comments;
  return { ...settings, comments: { ...publicFields, configured: {
    googleSecret: !!googleSecret, githubSecret: !!githubSecret, steamApiKey: !!steamApiKey,
    turnstileSecret: !!turnstileSecret, resendApiKey: !!resendApiKey,
  } } };
}

export function validateComments(site: Site, local: LocalSettings) {
  const c = local.comments;
  if (!site.comments?.enabled) return;
  if (!!c?.googleClientId !== !!c?.googleSecret) throw new StudioError(400, 'Google Client ID 和 Client Secret 须同时填写');
  if (!!c?.githubClientId !== !!c?.githubSecret) throw new StudioError(400, 'GitHub Client ID 和 Client Secret 须同时填写');
  if (!!c?.turnstileSiteKey !== !!c?.turnstileSecret) throw new StudioError(400, 'Turnstile Site Key 和 Secret Key 须同时填写');
  if (!site.comments.allowGuest && !c?.googleSecret && !c?.githubSecret && !c?.steamApiKey) throw new StudioError(400, '关闭游客留言前请配置至少一个社交登录平台');
}
