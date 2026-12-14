import type { DraftEntry, Locale, SiteContent } from '@cairn/shared';
import { href } from './i18n.ts';

export type Page = { route: string; view: string; locale: Locale; path: string;
  post?: SiteContent['articles'][number]; album?: SiteContent['gallery'][number] };

export function publicRoutes(content: SiteContent) {
  const pages: Omit<Page, 'locale' | 'path'>[] = [
    { route: '', view: 'home' },
    ...(['writing', 'games', 'gallery', 'notes', 'projects', 'about'] as const)
      .filter(id => content.sections[id]).map(id => ({ route: id, view: id })),
    ...(content.sections.gallery ? [{ route: 'gallery/all', view: 'stream' }] : []),
    ...content.articles.map(post => ({ route: `writing/${post.slug}`, view: 'reading', post })),
    ...content.gallery.map(album => ({ route: `gallery/${album.slug}`, view: 'album', album })),
  ];
  const languages: Locale[] = content.site.bilingual ? ['zh', 'en'] : ['zh'];
  return {
    pages: languages.flatMap(locale => pages.map(page => ({ ...page, locale, path: href(locale, page.route) }))),
    feeds: languages.map(locale => ({ locale, path: `${href(locale)}rss.xml` })),
    assets: content.assetPaths,
  };
}

export function draftEntryFor(path: string): DraftEntry | undefined {
  const match = /^\/(?:en\/)?(writing|gallery)\/([a-z0-9]+(?:-[a-z0-9]+)*)\/?$/.exec(path);
  if (match) return { kind: match[1] === 'writing' ? 'articles' : 'gallery', slug: match[2] };
}

export function matchRoute(path: string, content: SiteContent, allowDraftRoute?: string) {
  const { pages, feeds, assets } = publicRoutes(content);
  const feed = feeds.find(feed => feed.path === path);
  if (feed) return { kind: 'feed', locale: feed.locale } as const;
  const file = /^\/assets\/([^/]+)$/.exec(path)?.[1];
  if (file) {
    const source = assets.get(file) ?? (allowDraftRoute ? content.draftAssetPaths.get(file) : undefined);
    if (source) return { kind: 'asset', file, source } as const;
  }
  const normalized = path.endsWith('/') ? path : `${path}/`;
  const page = pages.find(page => page.path === normalized);
  if (page) return { kind: 'page', page } as const;
  const locale = normalized.startsWith('/en/') ? 'en' : 'zh';
  if (normalized === allowDraftRoute && (locale === 'zh' || content.site.bilingual)) {
    const route = normalized.slice(locale === 'en' ? 4 : 1, -1);
    const post = content.draftArticle;
    const album = content.draftAlbum;
    if (post && route === `writing/${post.slug}`) return { kind: 'page', page: { route, view: 'reading', locale, path: normalized, post } } as const;
    if (album && route === `gallery/${album.slug}`) return { kind: 'page', page: { route, view: 'album', locale, path: normalized, album } } as const;
  }
  return { kind: 'missing' } as const;
}
