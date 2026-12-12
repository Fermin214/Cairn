import { createHash } from 'node:crypto';
import { z } from 'zod';
import { locales } from './schemas.ts';

export const homeCopyFields = ['homeRecentWriting', 'homeRecentGames', 'homeFeaturedAlbums'] as const;
export const targetSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('site'), field: z.enum(['author', 'greeting', 'description', ...homeCopyFields]), locale: z.enum(locales) }),
  z.strictObject({ kind: z.literal('articles'), id: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/), field: z.enum(['title', 'subtitle', 'description']), locale: z.enum(locales) }),
  z.strictObject({ kind: z.literal('theme'), field: z.literal('appearance') }),
]);
export type EditTarget = z.infer<typeof targetSchema>;
export const changeSchema = z.strictObject({ target: targetSchema, baseRevision: z.string().regex(/^[0-9a-f]{64}$/), value: z.string().max(120_000) });
export const operationId = z.uuid();
export const sessionSchema = z.string().regex(/^[a-z0-9-]{1,100}$/);

export function fieldRevision(target: EditTarget, value: string) {
  return createHash('sha256').update(JSON.stringify([target.kind, 'id' in target ? target.id : '', target.field, 'locale' in target ? target.locale : '', value])).digest('hex');
}

const siteLabels: Record<Extract<EditTarget, { kind: 'site' }>['field'], { zh: string; en: string }> = {
  author: { zh: '署名', en: 'Author' },
  greeting: { zh: '首页问候语', en: 'Home greeting' },
  description: { zh: '站点签名', en: 'Site tagline' },
  homeRecentWriting: { zh: '最近文章标题', en: 'Recent writing heading' },
  homeRecentGames: { zh: '常玩游戏标题', en: 'Recent games heading' },
  homeFeaturedAlbums: { zh: '精选影集标题', en: 'Featured albums heading' },
};

const articleLabels: Record<Extract<EditTarget, { kind: 'articles' }>['field'], { zh: string; en: string }> = {
  title: { zh: '文章标题', en: 'Article title' },
  subtitle: { zh: '文章副标题', en: 'Article subtitle' },
  description: { zh: '文章摘要', en: 'Article summary' },
};

export function targetLabel(target: EditTarget, locale: 'zh' | 'en' = 'zh') {
  if (target.kind === 'theme') return locale === 'en' ? 'Appearance theme' : '站点外观';
  const lang = 'locale' in target ? ` (${target.locale.toUpperCase()})` : '';
  if (target.kind === 'site') return `${siteLabels[target.field][locale]}${lang}`;
  return `${articleLabels[target.field][locale]} · ${target.id}${lang}`;
}
