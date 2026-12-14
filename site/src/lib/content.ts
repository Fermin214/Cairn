import { localize, publicMediaUrl, readingMinutes, resolveTranslation } from '@cairn/shared';
import type { Frame, Locale, Media, Section, SiteContent } from '@cairn/shared';
import { copy, translated } from './i18n.ts';
import { currentRequest } from './request.ts';

export type PublicAlbum = SiteContent['gallery'][number];
export const articleCategory = (id: string) => currentRequest().content.site.articleCategories.find(category => category.id === id)!;

export function readTime(translations: Partial<Record<Locale, string>>, locale: Locale) {
  const { body, locale: actual } = resolveTranslation(translations, locale);
  const minutes = readingMinutes(body, actual);
  return translated(locale, `约 ${minutes} 分钟`, `${minutes} min read`);
}

const sectionLabels = {
  writing: 'navWriting', games: 'navGames', gallery: 'navGallery',
  notes: 'navNotes', projects: 'navProjects', about: 'navAbout',
} as const;

export function sectionLabel(section: Section, locale: Locale) {
  return currentRequest().content.site.sections?.[section]?.label?.[locale] ?? copy(locale)[sectionLabels[section]];
}

export function gamePageTitle(locale: Locale) {
  const { site } = currentRequest().content;
  return site.copy?.gamesTitle?.[locale] ?? site.sections?.games?.label?.[locale] ?? copy(locale).gamesTitle;
}

export function mediaUrl(item: Pick<Media, 'file' | 'url'>) {
  const { content, allowDraftRoute } = currentRequest();
  const draft = allowDraftRoute && content.draftAssetPaths.has(item.file);
  return publicMediaUrl(item, !!draft) + (draft ? `?${new URLSearchParams({ 'cairn-draft': allowDraftRoute })}` : '');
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
