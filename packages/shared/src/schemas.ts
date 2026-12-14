import { z } from 'zod';

export const operationId = z.uuid();
import { socialIcons } from './icons.ts';

export const locales = ['zh', 'en'] as const;
export type Locale = typeof locales[number];

const text = z.string().trim().min(1);
const translations = z.object({ zh: text.optional(), en: text.optional() });
const localized = translations.refine(value => value.zh || value.en, 'At least one translation is required');
const id = z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
const date = z.iso.date();
const url = z.url({ protocol: /^https?$/ });
const asset = z.string().regex(/^[^./\\:?#][^/\\:?#]*$/, 'Use a filename in assets/');
const publication = z.enum(['draft', 'published']).default('published');
const categoryId = id.refine(value => value !== 'all', 'all is reserved for the category filter');
const albumCategory = z.object({ id: categoryId, label: localized });
const uniqueCategories = (values: { id: string }[]) => new Set(values.map(category => category.id)).size === values.length;
export const sectionKeys = ['writing', 'games', 'gallery', 'notes', 'projects', 'about'] as const;
export type Section = typeof sectionKeys[number];
export const navPositions = ['header', 'footer'] as const;
export type NavPosition = typeof navPositions[number];
export const movableNavSections = ['projects', 'about'] as const;
export type MovableNavSection = typeof movableNavSections[number];
const sectionOptions = z.object({ public: z.boolean().optional(), nav: z.boolean().optional(), label: localized.optional() });
const movableSectionOptions = sectionOptions.extend({ navPosition: z.enum(navPositions).optional() });
export const homeBlocks = ['intro', 'now', 'writing', 'gallery', 'games'] as const;
export const homeContentBlocks = ['writing', 'games', 'gallery'] as const;
export type HomeContentBlock = typeof homeContentBlocks[number];
const homeBlock = z.object({ key: z.enum(homeBlocks), limit: z.number().int().min(1).max(20).optional() });
export const heroSizes = ['compact', 'standard', 'large'] as const;
export type HeroSize = typeof heroSizes[number];
const heroImage = z.object({ mediaId: id, alt: localized.optional(), x: z.number().min(0).max(100).default(50), y: z.number().min(0).max(100).default(50) });

export function resolveHomeConfig(site: Pick<Site, 'home' | 'sections'>) {
  const defaults: { key: HomeContentBlock; limit: number }[] = [
    { key: 'writing', limit: 5 },
    { key: 'games', limit: 4 },
    { key: 'gallery', limit: 2 },
  ];
  const home = site.home;
  const cardOnly = home?.mode === 'card';
  const showNow = home?.showNow ?? (home?.mode === 'manual' ? home.blocks.some(block => block.key === 'now') : true);
  const blocks = home?.mode === 'manual'
    ? home.blocks
      .filter((block): block is { key: HomeContentBlock; limit?: number } =>
        block.key === 'writing' || block.key === 'games' || block.key === 'gallery')
      .map(block => ({ key: block.key, limit: block.limit ?? defaults.find(item => item.key === block.key)!.limit }))
    : defaults.filter(block => sectionVisibility(site, block.key).public);
  return { cardOnly, showNow, blocks };
}

export function sectionVisibility(site: Pick<Site, 'sections'>, key: Section) {
  const section = site.sections?.[key];
  const movable = key === 'projects' || key === 'about';
  const navPosition: NavPosition = movable
    ? ((section && 'navPosition' in section && section.navPosition) || 'footer')
    : 'header';
  return {
    public: section?.public ?? true,
    nav: section?.nav ?? true,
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
  description: translations.default({}),
  email: z.email().optional(),
  avatarMediaId: id.optional(),
  hero: z.object({ light: heroImage.optional(), dark: heroImage.optional(), size: z.enum(heroSizes).optional() }).optional(),
  copyright: z.object({ hidden: z.boolean().optional(), startYear: z.number().int().min(1970).max(9999).optional() }).optional(),
  home: z.object({
    mode: z.enum(['auto', 'card', 'manual']),
    blocks: z.array(homeBlock).default([])
      .refine(blocks => new Set(blocks.map(block => block.key)).size === blocks.length, '首页区块不能重复'),
    showNow: z.boolean().optional(),
  }).optional(),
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
  sections: z.object({
    writing: sectionOptions.optional(),
    games: sectionOptions.optional(),
    gallery: sectionOptions.optional(),
    notes: sectionOptions.optional(),
    projects: movableSectionOptions.optional(),
    about: movableSectionOptions.optional(),
  }).optional(),
  copy: z.object({
    homeRecentWriting: localized.optional(), homeRecentGames: localized.optional(), homeFeaturedAlbums: localized.optional(),
    gamesTitle: localized.optional(),
  }).optional(),
  social: z.array(z.object({
    icon: z.enum(socialIcons.map(([icon]) => icon)),
    label: localized,
    url,
  })).default([]),
  footer: z.array(z.object({ label: text, url })).default([]),
  artalk: z.object({ server: url.optional(), site: text.optional() }).optional(),
  umami: z.discriminatedUnion('mode', [
    z.object({ mode: z.literal('disabled') }),
    z.object({ mode: z.literal('cloud'), websiteId: z.uuid() }),
    z.object({ mode: z.literal('self-hosted'), websiteId: z.uuid(), scriptUrl: url }),
  ]).default({ mode: 'disabled' }),
});

const nowItem = z.object({
  id,
  active: z.boolean().default(false),
  text: localized,
  gameId: id.optional(),
  postId: id.optional(),
  status: publication,
});

export const nowSchema = z.array(nowItem);

export const publishedArticleSchema = z.object({
  id,
  slug: id,
  category: categoryId,
  date,
  status: z.literal('published').default('published'),
  title: localized,
  description: translations.default({}),
  subtitle: localized.optional(),
  cover: text.optional(),
});

export const articleSchema = z.union([
  publishedArticleSchema,
  publishedArticleSchema.extend({ status: z.literal('draft'), title: translations }),
]);

const publishedGameSchema = z.object({
  id,
  title: localized,
  year: z.number().int().min(1970).max(9999),
  status: z.literal('published').default('published'),
  goty: z.boolean().default(false),
  gotyQuote: localized.optional(),
  note: localized,
  coverMediaId: id.optional(),
  postId: id.optional(),
  typoChar: text.optional(),
  featured: z.boolean().default(false),
  order: z.number().int().default(0),
});
export const gameSchema = z.union([publishedGameSchema, publishedGameSchema.extend({ status: z.literal('draft'), title: translations, note: translations })]);

const frame = z.object({
  mediaId: id,
  title: translations,
  note: localized.optional(),
  meta: localized.optional(),
});

export const publishedAlbumSchema = z.object({
  id,
  slug: id.refine(value => value !== 'all', 'all is reserved for the photostream'),
  status: z.literal('published').default('published'),
  category: categoryId,
  title: localized,
  subtitle: localized.optional(),
  description: translations.default({}),
  date: date.optional(),
  cover: text.optional(),
  featured: z.boolean().default(false),
  order: z.number().int().default(0),
});

export const albumSchema = z.union([
  publishedAlbumSchema,
  publishedAlbumSchema.extend({ status: z.literal('draft'), title: translations }),
]);

const publishedNoteSchema = z.object({
  id,
  date,
  status: z.literal('published').default('published'),
  text: localized,
  image: frame.optional(),
  sourceId: text.optional(),
});
export const noteSchema = z.union([publishedNoteSchema, publishedNoteSchema.extend({ status: z.literal('draft'), text: translations })]);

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

export const aboutSchema = localized;
export type Site = z.infer<typeof siteSchema>;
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
