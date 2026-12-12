import { existsSync, mkdirSync, opendirSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import type { LocalSettings } from '../contracts.ts';
import { readJson, readText, StudioError, writeJson, writeText } from './fs-utils.ts';

const url = z.url({ protocol: /^https?$/ });
const text = z.string().trim().min(1);
export const settingsSchema = z.object({
  obsidianDirectory: text.optional(),
  sharedWriting: z.discriminatedUnion('kind', [z.object({ kind: z.literal('site') }),
    z.object({ kind: z.literal('vault'), subdirectory: text, attachments: text.optional() })]).optional(),
  r2: z.object({ accountId: text, bucket: text, accessKeyId: text, secretAccessKey: text, publicBaseUrl: url }).optional(),
  moerise: z.object({ enabled: z.boolean(), baseUrl: z.union([url, z.literal('')]), token: z.string(), tag: z.string().trim().default('公开') })
    .refine(value => !value.enabled || (value.baseUrl && value.token), '启用 Moerise 时须填写服务地址和令牌').optional(),
  translation: z.object({ baseUrl: url, apiKey: z.string(), model: text }).optional(),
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
  writeJson(join(privateDirectory(root), 'local-settings.json'), settings);
  return settings;
}
