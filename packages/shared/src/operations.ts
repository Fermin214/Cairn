import { z } from 'zod';
import { locales } from './schemas.ts';
import { HOME_COPY_FIELDS, SLUG_PATTERN } from './sections.ts';
import { SECTIONS } from './sections.ts';

const targetId = z.string().regex(SLUG_PATTERN);
const localeField = z.enum(locales).optional();
const sectionTitleFields = Object.keys(SECTIONS).map(key => `sectionTitle:${key}`);
const siteField = z.enum(['author', 'greeting', 'description', 'copyright', 'hero', 'social', 'footer', 'sections', ...HOME_COPY_FIELDS, ...sectionTitleFields] as [string, ...string[]]);
export const targetSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('site'), field: siteField, locale: localeField }),
  z.strictObject({ kind: z.literal('now'), id: targetId.optional(), locale: localeField }),
  z.strictObject({ kind: z.literal('articles'), id: targetId, field: z.enum(['title', 'subtitle', 'description', 'body']).optional(), locale: localeField }),
  z.strictObject({ kind: z.literal('games'), id: targetId }),
  z.strictObject({ kind: z.literal('gallery'), id: targetId }),
  z.strictObject({ kind: z.literal('notes'), id: targetId }),
  z.strictObject({ kind: z.literal('about'), locale: localeField }),
  z.strictObject({ kind: z.literal('projects'), locale: localeField }),
  z.strictObject({ kind: z.literal('theme'), field: z.literal('appearance') }),
]);
export type EditTarget = z.infer<typeof targetSchema>;
export const sessionSchema = z.string().regex(/^[a-z0-9-]{1,100}$/);

const siteLabels: Record<string, { zh: string; en: string }> = {
  author: { zh: '署名', en: 'Author' },
  greeting: { zh: '首页问候语', en: 'Home greeting' },
  description: { zh: '首页介绍', en: 'Home introduction' },
  copyright: { zh: '页脚年份', en: 'Footer year' },
  hero: { zh: '首页主图', en: 'Home portrait' },
  social: { zh: '社交外链与邮箱', en: 'Social links and email' },
  footer: { zh: '页脚链接', en: 'Footer links' },
  sections: { zh: '栏目导航', en: 'Section navigation' },
  homeRecentWriting: { zh: '最近文章标题', en: 'Recent writing heading' },
  homeRecentGames: { zh: '常玩游戏标题', en: 'Recent games heading' },
  homeFeaturedAlbums: { zh: '精选影集标题', en: 'Featured albums heading' },
};

const articleLabels = {
  article: { zh: '文章', en: 'Article' },
  title: { zh: '文章标题', en: 'Article title' },
  subtitle: { zh: '文章副标题', en: 'Article subtitle' },
  description: { zh: '文章摘要', en: 'Article summary' },
  body: { zh: '文章正文', en: 'Article body' },
};

const entryLabels = {
  now: { zh: '首页近况', en: 'Now' },
  games: { zh: '游戏', en: 'Game' },
  gallery: { zh: '影集', en: 'Album' },
  notes: { zh: '动态', en: 'Note' },
  about: { zh: '关于正文', en: 'About page body' },
  projects: { zh: '项目正文', en: 'Projects page body' },
};

export function targetLabel(target: EditTarget, locale: 'zh' | 'en' = 'zh') {
  if (target.kind === 'theme') return locale === 'en' ? 'Appearance theme' : '站点外观';
  const lang = 'locale' in target && target.locale ? ` (${target.locale.toUpperCase()})` : '';
  const label = target.kind === 'site' ? siteLabels[target.field] ?? { zh: '页面标题', en: 'Page title' }
    : target.kind === 'articles' ? articleLabels[target.field ?? 'article'] : entryLabels[target.kind];
  return `${label[locale]}${'id' in target && target.id ? ` · ${target.id}` : ''}${lang}`;
}
