import { z } from 'zod';
import { HOME_COPY_FIELDS, homeContentBlocks, SECTIONS, SLUG_PATTERN } from './sections.ts';
import type { Section } from './sections.ts';

export const operationId = z.uuid();
import { socialIcons } from './icons.ts';

export const locales = ['zh', 'en'] as const;
export type Locale = typeof locales[number];

const text = z.string().trim().min(1);
const translations = z.object({ zh: text.optional(), en: text.optional() });
const localized = translations.refine(value => value.zh || value.en, 'At least one translation is required');
const id = z.string().regex(SLUG_PATTERN);
const date = z.iso.date();
const url = z.url({ protocol: /^https?$/ });
const serviceUrl = z.string().trim().pipe(url);
const asset = z.string().regex(/^[^./\\:?#][^/\\:?#]*$/, 'Use a filename in assets/');
const publication = z.enum(['draft', 'published']).default('published');
const categoryId = id.refine(value => value !== 'all', 'all is reserved for the category filter');
const albumCategory = z.object({ id: categoryId, label: localized });
const uniqueCategories = (values: { id: string }[]) => new Set(values.map(category => category.id)).size === values.length;
const navPositions = ['header', 'footer'] as const;
export type NavPosition = typeof navPositions[number];
const sectionOptions = z.object({ enabled: z.boolean().default(true), label: localized.optional(), title: localized.optional(), order: z.number().int().optional() });
const movableSectionOptions = sectionOptions.extend({ navPosition: z.enum(navPositions).optional() });
const sectionShape = Object.fromEntries(Object.values(SECTIONS).map(({ key, movable }) => [
  key, (movable ? movableSectionOptions : sectionOptions).optional(),
])) as { [Key in Section]: z.ZodOptional<typeof SECTIONS[Key]['movable'] extends true ? typeof movableSectionOptions : typeof sectionOptions> };
const homeBlock = z.object({ key: z.enum(homeContentBlocks), limit: z.number().int().min(1).max(20).optional() });
export const heroImage = z.strictObject({ mediaId: id, x: z.number().min(0).max(100).default(50), y: z.number().min(0).max(100).default(50) });

export function resolveHomeConfig(site: Pick<Site, 'home' | 'sections'>) {
  const defaults = homeContentBlocks.map(key => ({ key, limit: SECTIONS[key].defaultHomeLimit }));
  const blocks = site.home?.blocks
    ? site.home.blocks.map(block => ({ key: block.key, limit: block.limit ?? SECTIONS[block.key].defaultHomeLimit }))
    : defaults.filter(block => sectionVisibility(site, block.key).enabled);
  return { blocks };
}

export function sectionVisibility(site: Pick<Site, 'sections'>, key: Section) {
  const section = site.sections?.[key];
  const movable = SECTIONS[key].movable;
  const navPosition: NavPosition = movable
    ? ((section && 'navPosition' in section && section.navPosition) || 'footer')
    : 'header';
  return {
    enabled: section?.enabled ?? true,
    navPosition,
  };
}

export function localize(value: z.infer<typeof localized>, locale: Locale): string {
  return value[locale] ?? value.zh ?? value.en ?? '';
}

export const siteSchema = z.object({
  name: text,
  url: z.union([url, z.literal('')]).default(''),
  bilingual: z.boolean().default(true),
  showReadTime: z.boolean().default(true),
  showPhotoExif: z.boolean().default(true).describe('在照片灯箱中显示拍摄参数。'),
  author: translations.default({}),
  greeting: translations.default({}),
  description: translations.default({}).describe('首页介绍，按换行分段，支持 **加粗**、~~删除线~~ 和 [文字](链接)。'),
  email: z.email().optional(),
  avatarMediaId: id.optional(),
  hero: z.preprocess(value => {
    if (!value || typeof value !== 'object' || Array.isArray(value) || 'mediaId' in value) return value;
    if ('light' in value || 'dark' in value) return ('light' in value ? value.light : undefined) ?? ('dark' in value ? value.dark : undefined);
    if (Object.keys(value).every(key => key === 'size')) return undefined;
    return value;
  }, heroImage.optional()),
  copyright: z.object({ hidden: z.boolean().optional(), startYear: z.number().int().min(1970).max(9999).optional() }).optional(),
  home: z.object({
    blocks: z.array(homeBlock)
      .refine(blocks => new Set(blocks.map(block => block.key)).size === blocks.length, '首页区块不能重复').optional(),
  }).optional(),
  articleCategories: z.array(albumCategory).min(1).refine(uniqueCategories, 'Category identifiers must be unique').prefault([
    { id: 'essay', label: { zh: '随笔', en: 'Essay' } },
    { id: 'game', label: { zh: '玩后感', en: 'Game Notes' } },
    { id: 'building', label: { zh: '折腾', en: 'Building' } },
  ]),
  albumCategories: z.array(albumCategory).min(1).refine(uniqueCategories, 'Category identifiers must be unique').prefault([
    { id: 'game', label: { zh: '游戏截图', en: 'Screenshots' } },
    { id: 'photo', label: { zh: '摄影', en: 'Photography' } },
  ]),
  sections: z.object(sectionShape).optional(),
  copy: z.object({
    ...Object.fromEntries(HOME_COPY_FIELDS.map(key => [key, localized.optional()])) as Record<typeof HOME_COPY_FIELDS[number], z.ZodOptional<typeof localized>>,
  }).optional(),
  social: z.array(z.object({
    icon: z.enum(socialIcons.map(([icon]) => icon)),
    label: localized,
    url,
  })).default([]),
  footer: z.array(z.object({ label: text, url })).default([]),
  comments: z.object({ enabled: z.boolean().default(false), allowGuest: z.boolean().default(true), moderateGuest: z.boolean().default(false),
    ownerLabel: z.string().trim().max(20).optional() }).strict().optional(),
  umami: z.object({ enabled: z.boolean(), mode: z.enum(['cloud', 'self-hosted']),
    websiteId: z.string().trim().optional(), scriptUrl: z.string().trim().optional() })
    .superRefine((value, ctx) => {
      if (!value.enabled) return;
      if (!value.websiteId) ctx.addIssue({ code: 'custom', path: ['websiteId'], message: '请填写 Umami 网站标识' });
      if (value.mode === 'self-hosted' && !serviceUrl.safeParse(value.scriptUrl).success) {
        ctx.addIssue({ code: 'custom', path: ['scriptUrl'], message: '请填写有效的 Umami 统计脚本地址' });
      }
    }).default({ enabled: false, mode: 'cloud' }),
});

const nowItem = z.object({
  id,
  text: localized,
  gameId: id.optional(),
  postId: id.optional(),
  status: publication,
});

export const nowSchema = z.array(nowItem);

export const articleSchema = z.object({
  id,
  slug: id,
  commentThread: id.optional(),
  category: categoryId,
  date,
  status: publication,
  title: translations,
  description: translations.default({}),
  subtitle: localized.optional(),
  cover: text.optional(),
});

export const gameSchema = z.object({
  id,
  title: translations,
  year: z.number().int().min(1970).max(9999),
  playedAt: date.optional().describe('游玩日期（YYYY-MM-DD），只知道年份时留空。'),
  status: publication,
  goty: z.boolean().default(false),
  gotyQuote: localized.optional(),
  note: translations.describe('按语言填写的游戏感想，可分段。'),
  coverMediaId: id.optional(),
  postId: id.optional(),
  typoChar: text.optional(),
  featured: z.boolean().default(false),
  order: z.number().int().default(0),
}).refine(game => !game.playedAt || Number(game.playedAt.slice(0, 4)) === game.year, {
  path: ['year'],
  message: '年份应与游玩日期一致。只保留年份时，请清空游玩日期。',
});

const frame = z.object({
  mediaId: id,
  title: translations,
  note: localized.optional(),
  meta: localized.optional(),
});

export const albumSchema = z.object({
  id,
  slug: id.refine(value => value !== 'all', 'all is reserved for the photostream'),
  status: publication,
  category: categoryId,
  title: translations,
  subtitle: localized.optional(),
  description: translations.default({}),
  date: date.optional(),
  cover: text.optional(),
  featured: z.boolean().default(false),
  order: z.number().int().default(0),
});

export const noteSchema = z.object({
  id,
  date,
  status: publication,
  text: translations.describe('动态 Markdown 正文，单回车换行；纯媒体动态可留空。'),
  images: z.array(frame).max(9, '动态仅支持 1–9 张图片，或 1 段视频').default([]),
  createdAt: z.iso.datetime().optional(),
  sourceId: text.optional(),
});

export const mediaSchema = z.object({
  id,
  file: asset,
  url: url.optional(),
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  hash: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  objectKey: text.optional(),
  exif: text.optional(),
  kind: z.enum(['image', 'gif', 'video']),
  posterMediaId: id.optional(),
  duration: z.number().positive().optional(),
}).refine(item => item.kind !== 'video' || !!item.posterMediaId && !!item.duration, '视频需要封面与时长');

export type Site = z.infer<typeof siteSchema>;

export function umamiEnabled(site: Pick<Site, 'umami'>): boolean {
  return site.umami.enabled;
}
export type AlbumCategory = z.infer<typeof albumCategory>;
export type Article = z.infer<typeof articleSchema>;
export type Album = z.infer<typeof albumSchema>;
export type Game = z.infer<typeof gameSchema>;
export type Media = z.infer<typeof mediaSchema>;
export type Frame = z.infer<typeof frame>;
export type NowItem = z.infer<typeof nowSchema>[number];
export type Note = z.infer<typeof noteSchema>;

export function siteAuthor(site: Site, locale: Locale): string {
  return localize(site.author ?? {}, locale) || site.name;
}
