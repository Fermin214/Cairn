import { existsSync, mkdirSync, opendirSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import type { LocalSettings } from '../contracts.ts';
import { readJson, readText, StudioError, writeJson, writeText } from './fs-utils.ts';

const url = z.string().trim().pipe(z.url({ protocol: /^https?$/ }));
const text = z.string().trim().min(1);
const field = z.string().trim().default('');
const r2Fields = z.object({ accountId: field, bucket: field, accessKeyId: field, secretAccessKey: field, publicBaseUrl: field });
const translationFields = z.object({ baseUrl: field, apiKey: field, model: field });
export const r2Connection = r2Fields.extend({ accountId: text, bucket: text, accessKeyId: text, secretAccessKey: text, publicBaseUrl: url });
export const translationConnection = translationFields.extend({ baseUrl: url, model: text });

export const r2Configured = (config?: LocalSettings['r2']): config is NonNullable<LocalSettings['r2']> => !!config?.enabled;
export const moeriseConfigured = (config?: LocalSettings['moerise']): config is NonNullable<LocalSettings['moerise']> => !!config?.enabled;
export const translationConfigured = (config?: LocalSettings['translation']): config is NonNullable<LocalSettings['translation']> => !!config?.enabled;

export const settingsSchema = z.object({
  obsidianDirectory: text.optional(),
  r2: r2Fields.extend({ enabled: z.boolean().default(true) })
    .refine(value => !value.enabled || r2Connection.safeParse(value).success, '启用 R2 时须填写账户、存储桶、密钥和公开媒体域名').optional(),
  moerise: z.object({ enabled: z.boolean(), baseUrl: z.union([url, z.literal('')]), token: z.string().trim(), tag: z.string().trim().default('公开') })
    .refine(value => !value.enabled || (value.baseUrl && value.token), '启用 Moerise 时须填写服务地址和令牌').optional(),
  translation: translationFields.extend({ enabled: z.boolean().default(true) })
    .refine(value => !value.enabled || translationConnection.safeParse(value).success, '启用翻译服务时须填写接口地址和模型').optional(),
  umamiToken: text.optional(),
  dashboards: z.object({ artalk: url.optional(), umami: url.optional(), r2: url.optional() }).optional(),
});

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
