import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { DraftEntry, Locale, SiteContent } from '@cairn/shared';
import { SECTIONS, SLUG_PATTERN } from '@cairn/shared';
import { parsePublicRoute } from '@cairn/shared/routes';
import { href } from './i18n.ts';

export type Page = { route: string; view: string; locale: Locale; path: string;
  post?: SiteContent['articles'][number]; album?: SiteContent['gallery'][number]; notesPage?: number };

export const notesPageSize = 30;
export const notesRoute = (page: number) => page === 1 ? 'notes' : `notes/page/${page}`;

function* pageRoutes(content: SiteContent): Generator<Omit<Page, 'locale' | 'path'>> {
  yield { route: '', view: 'home' };
  for (const { key: id } of Object.values(SECTIONS)) {
    if (content.sections[id]) yield { route: id, view: id };
  }
  if (content.sections.notes) for (let page = 2; page <= Math.ceil(content.notes.length / notesPageSize); page++) {
    yield { route: notesRoute(page), view: 'notes', notesPage: page };
  }
  if (content.sections.gallery) yield { route: 'gallery/all', view: 'stream' };
  for (const post of content.articles) yield { route: `writing/${post.slug}`, view: 'reading', post };
  for (const album of content.gallery) yield { route: `gallery/${album.slug}`, view: 'album', album };
}

const languagesFor = (content: SiteContent): Locale[] => content.site.bilingual ? ['zh', 'en'] : ['zh'];
const feedPath = (locale: Locale) => `${href(locale)}rss.xml`;

export function publicRoutes(content: SiteContent) {
  const pages = [...pageRoutes(content)];
  const languages = languagesFor(content);
  return {
    pages: languages.flatMap(locale => pages.map(page => ({ ...page, locale, path: href(locale, page.route) }))),
    feeds: languages.map(locale => ({ locale, path: feedPath(locale) })),
    assets: content.assetPaths,
  };
}

export function publicRedirects(content: SiteContent, pages?: Page[]): [string, string][] {
  const file = join(content.directory, 'redirects.json');
  if (!existsSync(file)) return [];
  const paths = new Set((pages ?? publicRoutes(content).pages).map(page => page.path));
  const records = JSON.parse(readFileSync(file, 'utf8')) as Record<string, string>;
  return Object.entries(records).flatMap(([from, to]) => {
    if (!/^\/(?:[\p{L}\p{N}_%.-]+\/)+$/u.test(from)) return [];
    const encoded = encodeURI(from).replace(/%25(?=[0-9a-f]{2})/gi, '%');
    let source: string;
    try { source = decodeURI(encoded); } catch { return []; }
    if (source.split('/').some(part => part === '.' || part === '..') || paths.has(source) || !paths.has(to)) return [];
    if (source.startsWith('/assets/') || (!content.site.bilingual && source.startsWith('/en/'))) return [];
    return [[encoded, to]];
  });
}

export function draftEntryFor(path: string): DraftEntry | undefined {
  const { entry } = parsePublicRoute(path);
  if (path.startsWith('/') && entry && SLUG_PATTERN.test(entry.slug)) return entry;
}

export function matchRoute(path: string, content: SiteContent, allowDraftRoute?: string) {
  const feedLocale = languagesFor(content).find(locale => feedPath(locale) === path);
  if (feedLocale) return { kind: 'feed', locale: feedLocale } as const;
  const file = /^\/assets\/([^/]+)$/.exec(path)?.[1];
  if (file) {
    const source = content.assetPaths.get(file) ?? (allowDraftRoute ? content.draftAssetPaths.get(file) : undefined);
    return source ? { kind: 'asset', file, source } as const : { kind: 'missing' } as const;
  }
  const normalized = path.endsWith('/') ? path : `${path}/`;
  const locale = normalized.startsWith('/en/') ? 'en' : 'zh';
  if (locale === 'en' && !content.site.bilingual) return { kind: 'missing' } as const;
  const route = normalized.slice(locale === 'en' ? 4 : 1, -1);
  for (const page of pageRoutes(content)) {
    if (page.route === route) return { kind: 'page', page: { ...page, locale, path: normalized } } as const;
  }
  if (normalized === allowDraftRoute) {
    const post = content.draftArticle;
    const album = content.draftAlbum;
    if (post && route === `writing/${post.slug}`) return { kind: 'page', page: { route, view: 'reading', locale, path: normalized, post } } as const;
    if (album && route === `gallery/${album.slug}`) return { kind: 'page', page: { route, view: 'album', locale, path: normalized, album } } as const;
  }
  return { kind: 'missing' } as const;
}
