import { localize, publicMediaUrl, resolveTranslation, SECTIONS } from '@cairn/shared';
import type { Frame, Locale, Media, Section, SiteContent } from '@cairn/shared';
import { copy, href, translated } from './i18n.ts';
import { currentRequest } from './request.ts';

export type PublicAlbum = SiteContent['gallery'][number];
export const articleCategory = (id: string) => currentRequest().content.site.articleCategories.find(category => category.id === id)!;

export function readTime(post: SiteContent['articles'][number], locale: Locale) {
  const { locale: actual } = resolveTranslation(post.body, locale);
  const minutes = post.readMinutes[actual] ?? 1;
  return translated(locale, `约 ${minutes} 分钟`, `${minutes} min read`);
}

export function sectionLabel(section: Section, locale: Locale) {
  return currentRequest().content.site.sections?.[section]?.label?.[locale] ?? SECTIONS[section].defaultLabels[locale];
}

export function gamePageTitle(locale: Locale) {
  const { site } = currentRequest().content;
  return site.copy?.gamesTitle?.[locale] ?? site.sections?.games?.label?.[locale] ?? copy(locale).gamesTitle;
}

export function mediaUrl(item: Pick<Media, 'file' | 'url'>) {
  const { content, allowDraftRoute, previewMode } = currentRequest();
  const draft = allowDraftRoute && content.draftAssetPaths.has(item.file);
  return publicMediaUrl(item, !!draft || previewMode && content.assetPaths.has(item.file)) + (draft ? `?${new URLSearchParams({ 'cairn-draft': allowDraftRoute })}` : '');
}

export function imageFor(id?: string) {
  const { media } = currentRequest().content;
  const item = id ? media.find(item => item.id === id) : undefined;
  return item?.posterMediaId ? media.find(poster => poster.id === item.posterMediaId) : item;
}

export function coverFor(id?: string) {
  const item = imageFor(id);
  const { assetPaths, draftAssetPaths } = currentRequest().content;
  return item ?? (id && (assetPaths.has(id) || draftAssetPaths.has(id)) ? { file: id } : undefined);
}

export function articleFor(id?: string) {
  return id ? currentRequest().content.articles.find(post => post.id === id) : undefined;
}

export function gameArticleUrl(id: string | undefined, locale: Locale, route: string) {
  const article = articleFor(id);
  if (article?.status !== 'published' || route === `writing/${article.slug}`) return;
  return `${href(currentRequest().content.site.bilingual ? locale : 'zh', `writing/${article.slug}`)}${route === 'games' ? '?from=games' : ''}`;
}

export function frameFor(frame: Frame, locale: Locale, albumTitle?: string) {
  const item = currentRequest().content.media.find(item => item.id === frame.mediaId);
  const image = coverFor(frame.mediaId);
  if (!item && image) {
    const title = localize(frame.title, locale);
    return { src: mediaUrl(image), preview: mediaUrl(image), title, captionTitle: title, width: undefined, height: undefined,
      note: frame.note && localize(frame.note, locale), meta: undefined, duration: undefined };
  }
  if (!item || !image) return;
  const title = localize(frame.title, locale);
  return {
    src: mediaUrl(item), preview: mediaUrl(image), width: item.width, height: item.height,
    title, captionTitle: albumTitle && title ? `${albumTitle} · ${title}` : title,
    note: frame.note && localize(frame.note, locale),
    meta: frame.meta ? localize(frame.meta, locale) : item.exif,
    duration: item.kind === 'video' ? item.duration : undefined,
  };
}

export type DisplayFrame = NonNullable<ReturnType<typeof frameFor>>;

export function albumFrames(album: PublicAlbum, locale: Locale) {
  const title = localize(album.title, locale);
  return album.items.flatMap(item => frameFor(item, locale, title) ?? []);
}
