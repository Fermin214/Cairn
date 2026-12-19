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
const websiteId = z.string().trim().pipe(z.uuid());
const asset = z.string().regex(/^[^./\\:?#][^/\\:?#]*$/, 'Use a filename in assets/');
const publication = z.enum(['draft', 'published']).default('published');
const categoryId = id.refine(value => value !== 'all', 'all is reserved for the category filter');
const albumCategory = z.object({ id: categoryId, label: localized });
const uniqueCategories = (values: { id: string }[]) => new Set(values.map(category => category.id)).size === values.length;
const navPositions = ['header', 'footer'] as const;
export type NavPosition = typeof navPositions[number];
const sectionOptions = z.object({ public: z.boolean().optional(), nav: z.boolean().optional(), label: localized.optional() });
const movableSectionOptions = sectionOptions.extend({ navPosition: z.enum(navPositions).optional() });
const sectionShape = Object.fromEntries(Object.values(SECTIONS).map(({ key, movable }) => [
  key, (movable ? movableSectionOptions : sectionOptions).optional(),
])) as { [Key in Section]: z.ZodOptional<typeof SECTIONS[Key]['movable'] extends true ? typeof movableSectionOptions : typeof sectionOptions> };
const homeBlock = z.object({ key: z.enum(homeContentBlocks), limit: z.number().int().min(1).max(20).optional() });
const heroImage = z.object({ mediaId: id, x: z.number().min(0).max(100).default(50), y: z.number().min(0).max(100).default(50) });

export function resolveHomeConfig(site: Pick<Site, 'home' | 'sections'>) {
  const defaults = homeContentBlocks.map(key => ({ key, limit: SECTIONS[key].defaultHomeLimit }));
  const blocks = site.home?.blocks
    ? site.home.blocks.map(block => ({ key: block.key, limit: block.limit ?? SECTIONS[block.key].defaultHomeLimit }))
    : defaults.filter(block => sectionVisibility(site, block.key).public);
  return { blocks };
}

export function sectionVisibility(site: Pick<Site, 'sections'>, key: Section) {
  const section = site.sections?.[key];
  const movable = SECTIONS[key].movable;
  const navPosition: NavPosition = movable
    ? ((section && 'navPosition' in section && section.navPosition) || 'footer')
    : 'header';
  const enabled = section?.public !== false && section?.nav !== false;
  return {
    public: enabled,
    nav: enabled,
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
  author: translations.default({}),
  greeting: translations.default({}),
  signature: translations.optional(),
  description: translations.default({}).describe('首页介绍，按换行分段，支持 **加粗**、~~删除线~~ 和 [文字](链接)。'),
  email: z.email().optional(),
  avatarMediaId: id.optional(),
  hero: z.object({ light: heroImage.optional(), dark: heroImage.optional() }).optional(),
  copyright: z.object({ hidden: z.boolean().optional(), startYear: z.number().int().min(1970).max(9999).optional() }).optional(),
  home: z.object({
    mode: z.enum(['card', 'manual']).optional(),
    blocks: z.array(homeBlock)
      .refine(blocks => new Set(blocks.map(block => block.key)).size === blocks.length, '首页区块不能重复').optional(),
    showNow: z.boolean().optional(),
  }).transform(({ mode, blocks }) => ({ blocks: mode === 'manual' ? blocks ?? [] : blocks })).optional(),
  whispers: z.array(localized).default([]),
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
    gamesTitle: localized.optional(),
  }).optional(),
  social: z.array(z.object({
    icon: z.enum(socialIcons.map(([icon]) => icon)),
    label: localized,
    url,
  })).default([]),
  footer: z.array(z.object({ label: text, url })).default([]),
  artalk: z.object({ enabled: z.boolean().optional(), server: serviceUrl.optional(), site: text.optional() })
    .refine(value => value.enabled !== true || !!value.server, { path: ['server'], message: '请填写 Artalk 服务地址' }).optional(),
  umami: z.discriminatedUnion('mode', [
    z.object({ mode: z.literal('disabled'), lastMode: z.enum(['cloud', 'self-hosted']).optional(),
      websiteId: z.string().trim().optional(), scriptUrl: z.string().trim().optional() }),
    z.object({ mode: z.literal('cloud'), websiteId, scriptUrl: z.string().trim().optional() }),
    z.object({ mode: z.literal('self-hosted'), websiteId, scriptUrl: serviceUrl }),
  ]).default({ mode: 'disabled' }),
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
  image: frame.optional(),
  images: z.array(frame).max(9, '动态仅支持 1–9 张图片，或 1 段视频').optional(),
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

export function artalkEnabled(site: Pick<Site, 'artalk'>): site is { artalk: NonNullable<Site['artalk']> & { server: string } } {
  return site.artalk?.enabled !== false && !!site.artalk?.server;
}

export function umamiEnabled(site: Pick<Site, 'umami'>): site is { umami: Exclude<Site['umami'], { mode: 'disabled' }> } {
  return site.umami.mode !== 'disabled';
}
export type AlbumCategory = z.infer<typeof albumCategory>;
export type Article = z.infer<typeof articleSchema>;
export type Album = z.infer<typeof albumSchema>;
export type Game = z.infer<typeof gameSchema>;
export type Media = z.infer<typeof mediaSchema>;
export type Frame = z.infer<typeof frame>;
export type NowItem = z.infer<typeof nowSchema>[number];
export type Note = z.infer<typeof noteSchema>;

export function noteMedia(note: Pick<Note, 'image' | 'images'>): Frame[] {
  return note.images?.length ? note.images : note.image ? [note.image] : [];
}

export function siteAuthor(site: Site, locale: Locale): string {
  return localize(site.author ?? {}, locale) || site.name;
}
