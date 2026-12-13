import { themeSchema, themeCss, safeThemeCss } from './theme.ts';
import { sectionVisibility } from './schemas.ts';
import type { Section } from './schemas.ts';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { z } from 'zod';
import {
  aboutSchema, albumSchema, articleSchema, gameSchema, locales, mediaSchema,
  noteSchema, nowSchema, siteSchema,
} from './schemas.ts';
import type { Locale, Media } from './schemas.ts';
import { albumFramesFromMarkdown, articleDescriptions, articleImageIssue, missingMarkdownImages, splitMarkdown } from './markdown.ts';

export const repositoryRoot = resolve(import.meta.dirname, '..', '..', '..');
export const exampleContentDirectory = join(repositoryRoot, 'examples', 'content');
export function contentDirectory(value = process.env.CAIRN_CONTENT_DIR): string {
  return resolve(repositoryRoot, value?.trim() || exampleContentDirectory);
}

export function contentAssetPath(directory: string, file: string, staged = false) {
  const draft = join(directory, '.cairn', 'media-staging', file);
  return staged && existsSync(draft) ? draft : join(directory, 'assets', file);
}

type Translations = Partial<Record<Locale, string>>;
const referenceKeys = {
  mediaId: 'media', coverMediaId: 'media', avatarMediaId: 'media', heroMediaId: 'media',
  posterMediaId: 'media', gameId: 'games', postId: 'articles',
} as const;

export class ContentValidationError extends Error {
  readonly source: string;
  constructor(source: string, cause: z.ZodError) {
    super(`${source}\n${cause.issues.map(issue => `  ${issue.path.join('.') || '(root)'}: ${issue.message}`).join('\n')}`, { cause });
    this.source = source;
  }
}

export function parseContent<T>(schema: z.ZodType<T>, value: unknown, source: string): T {
  const result = schema.safeParse(value);
  if (result.success) return result.data;
  throw new ContentValidationError(source, result.error);
}

function readJson<T>(schema: z.ZodType<T>, path: string): T {
  let input: unknown;
  try {
    input = JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, ''));
  } catch (error) {
    throw new Error(`${path}: ${error instanceof Error ? error.message : error}`);
  }
  return parseContent(schema, input, path);
}

function list(directory: string) {
  return existsSync(directory) ? readdirSync(directory, { withFileTypes: true }) : [];
}

function readMarkdown(directory: string): Translations {
  const translations: Translations = {};
  for (const locale of locales) {
    const path = join(directory, `${locale}.md`);
    if (!existsSync(path)) continue;
    const { markdownText: body } = splitMarkdown(readFileSync(path, 'utf8'));
    if (body.trim()) translations[locale] = body;
  }
  return translations;
}

export function resolveTranslation(body: Translations, requested: Locale) {
  const other = requested === 'zh' ? 'en' : 'zh';
  const locale = body[requested] || !body[other] ? requested : other;
  return { body: body[locale] ?? '', locale, fallback: locale !== requested };
}

export function resolveMedia(id: string, media: ReadonlyMap<string, Media>, draftIds?: ReadonlySet<string>): { item: Media; poster?: Media } | 'draft' | undefined {
  if (draftIds?.has(id)) return 'draft';
  const item = media.get(id);
  if (item?.kind !== 'video') return item && { item };
  if (draftIds?.has(item.posterMediaId)) return 'draft';
  const poster = media.get(item.posterMediaId);
  return poster && poster.kind !== 'video' ? { item, poster } : undefined;
}

function unique<T>(entries: T[], key: (entry: T) => string, source: string) {
  const ids = new Set<string>();
  for (const entry of entries) {
    const value = key(entry);
    if (ids.has(value)) throw new Error(`${source}: duplicate identifier "${value}"`);
    ids.add(value);
  }
  return ids;
}

export function loadAllContent(directory = contentDirectory()) {
  const rows = <T extends { id: string }>(collection: string, schema: z.ZodType<T>) => {
    const collectionDir = join(directory, collection);
    return list(collectionDir).filter(entry => entry.isFile() && entry.name.endsWith('.json'))
      .map(entry => readJson(schema, join(collectionDir, entry.name)));
  };
  const site = readJson(siteSchema, join(directory, 'site.json'));
  const nowPath = join(directory, 'now.json');
  const now = existsSync(nowPath) ? readJson(nowSchema, nowPath) : [];
  const writing = <T extends { status: string }>(collection: string, schema: z.ZodType<T>) =>
    list(join(directory, collection)).filter(entry => entry.isDirectory())
    .map(entry => {
      const folder = join(directory, collection, entry.name);
      const data = readJson(schema, join(folder, 'meta.json'));
      const body = readMarkdown(folder);
      if (data.status === 'published') parseContent(aboutSchema, body, folder);
      return { ...data, body };
    });
  const articles = writing('articles', articleSchema);
  const games = rows('games', gameSchema);
  const gallery = writing('gallery', albumSchema);
  const notes = rows('notes', noteSchema);
  const projects = readMarkdown(join(directory, 'pages', 'projects'));
  const media = rows('media', mediaSchema);
  const about = readMarkdown(join(directory, 'pages', 'about'));
  for (const [collection, entries, categories] of [
    ['articles', articles, site.articleCategories], ['gallery', gallery, site.albumCategories],
  ] as const) {
    const categoryIds = new Set(categories.map(category => category.id));
    for (const entry of entries) {
      if (!categoryIds.has(entry.category)) throw new Error(`${collection}/${entry.id}: unknown category "${entry.category}"`);
    }
  }
  return { directory, site, now, articles, games, gallery, notes, projects, media, about };
}

export function loadContent(directory = contentDirectory(), { includeDrafts = process.env.CAIRN_PREVIEW_DRAFTS === '1' } = {}) {
  const { site, now, articles, games, gallery, notes, projects, media, about } = loadAllContent(directory);
  const ids = {
    articles: unique(articles, entry => entry.id, 'articles'),
    games: unique(games, entry => entry.id, 'games'),
    media: unique(media, entry => entry.id, 'media'),
  };
  unique(articles, entry => entry.slug, 'articles');
  unique(gallery, entry => entry.slug, 'gallery');
  for (const [name, entries] of Object.entries({ now, gallery, notes })) {
    unique<{ id: string }>(entries, entry => entry.id, name);
  }

  const checkReferences = (source: string, record: unknown): void => {
    if (Array.isArray(record)) {
      record.forEach(item => checkReferences(source, item));
    } else if (record && typeof record === 'object') {
      for (const [key, value] of Object.entries(record)) {
        const target = referenceKeys[key as keyof typeof referenceKeys];
        if (target && typeof value === 'string' && !ids[target].has(value)) {
          throw new Error(`${source}: ${key} "${value}" was not found in ${target}`);
        }
        checkReferences(source, value);
      }
    }
  };
  checkReferences('site.json', site);
  for (const [name, entries] of Object.entries({ now, articles, games, gallery, notes, media })) {
    for (const entry of entries) {
      if (includeDrafts || entry.status === 'published') checkReferences(`${name}/${entry.id}`, entry);
    }
  }
  const visible = <T extends { status: string }>(entries: T[]) =>
    entries.filter(entry => includeDrafts || entry.status === 'published');
  const publicMedia = visible(media).filter(entry => {
    if (!('file' in entry)) return true;
    if (existsSync(contentAssetPath(directory, entry.file, entry.status === 'draft'))) return true;
    if (includeDrafts) return false;
    throw new Error(`media/${entry.id}: missing asset "${entry.file}"`);
  });
  const byDate = (a: { date: string }, b: { date: string }) => b.date.localeCompare(a.date);
  const byOrder = (a: { order: number; id: string }, b: { order: number; id: string }) => a.order - b.order || a.id.localeCompare(b.id);
  const publicNotes = visible(notes).sort(byDate);
  const mediaById = new Map(publicMedia.map(item => [item.id, item]));
  const draftMediaIds = new Set(includeDrafts ? [] : media.filter(item => item.status === 'draft').map(item => item.id));
  const publicGallery = (sectionVisibility(site, 'gallery').public ? visible(gallery) : []).map(album => {
    const items = albumFramesFromMarkdown(album.body, site.bilingual, mediaById).filter(({ mediaId }) => {
      const media = resolveMedia(mediaId, mediaById, draftMediaIds);
      if (!media && !includeDrafts) throw new Error(`gallery/${album.id}: 正文找不到已发布的媒体「${mediaId}」`);
      return media && media !== 'draft';
    });
    const cover = album.coverMediaId && resolveMedia(album.coverMediaId, mediaById, draftMediaIds);
    return { ...album, items, coverMediaId: cover && cover !== 'draft' ? album.coverMediaId : items[0]?.mediaId,
      title: album.title.zh || album.title.en ? album.title : { zh: '未命名影集', en: 'Untitled Album' } };
  }).sort(byOrder);
  const visibleSection = (section: Section) => sectionVisibility(site, section).public;
  const themePath = join(directory, 'theme.json');
  const theme = existsSync(themePath) ? readJson(themeSchema, themePath) : { version: 1 as const };
  const cssPath = join(directory, 'theme.css');
  const appearance = themeCss(theme) + (theme.customCss !== false && existsSync(cssPath) ? safeThemeCss(readFileSync(cssPath, 'utf8')) : '');
  return {
    appearance, directory, site, about, now: visible(now), articles: (visibleSection('writing') ? visible(articles) : []).sort(byDate).map(article => {
      const body = { ...article.body };
      for (const locale of site.bilingual ? locales : [resolveTranslation(body, 'zh').locale]) {
        const text = body[locale];
        if (!text) continue;
        if (includeDrafts) {
          body[locale] = missingMarkdownImages(text).reverse().reduce((result, { name, start, end }) =>
            `${result.slice(0, start)}${locale === 'en' ? 'Missing image' : '缺少图片'} · ${name.replace(/[\\`*_[\]<>]/g, '\\$&')}${result.slice(end)}`, text);
        } else {
          const issue = articleImageIssue(text, locale);
          if (issue) throw new Error(`articles/${article.id}/${locale}.md: ${issue}`);
        }
      }
      return { ...article, body, title: article.title.zh || article.title.en ? article.title : { zh: '未命名草稿', en: 'Untitled Draft' },
      description: articleDescriptions(article.description, body) };
    }),
    games: (visibleSection('games') ? visible(games) : []).sort((a, b) => b.year - a.year || byOrder(a, b)),
    gallery: visibleSection('gallery') ? publicGallery : [],
    notes: visibleSection('notes') ? publicNotes : [], projects, media: publicMedia, draftMediaIds,
    sections: {
      writing: visibleSection('writing'), games: visibleSection('games'), gallery: visibleSection('gallery'),
      notes: visibleSection('notes') && publicNotes.length > 0, projects: visibleSection('projects') && Object.keys(projects).length > 0,
      about: visibleSection('about') && Object.keys(about).length > 0,
    },
  };
}

export type SiteContent = ReturnType<typeof loadContent>;
