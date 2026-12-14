import { loadContent, locales, localize, publicMediaUrl, readingMinutes, resolveTranslation } from '@cairn/shared';
import type { Frame, Locale, Media, Section } from '@cairn/shared';
import { copy, translated } from './i18n.ts';

declare const __CAIRN_CONTENT_DIR__: string;
declare const __CAIRN_INCLUDE_DRAFTS__: boolean;

export const includeDrafts = __CAIRN_INCLUDE_DRAFTS__;
export const content = loadContent(__CAIRN_CONTENT_DIR__, { includeDrafts });
export type PublicAlbum = typeof content.gallery[number];
export const enabledLocales: readonly Locale[] = content.site.bilingual ? locales : ['zh'];
const media = new Map(content.media.map(item => [item.id, item]));
const posts = new Map(content.articles.map(post => [post.id, post]));
const articleCategories = new Map(content.site.articleCategories.map(category => [category.id, category]));

export const articleCategory = (id: string) => articleCategories.get(id)!;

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
  return content.site.sections?.[section]?.label?.[locale] ?? copy(locale)[sectionLabels[section]];
}

export function gamePageTitle(locale: Locale) {
  const { site } = content;
  return site.copy?.gamesTitle?.[locale] ?? site.sections?.games?.label?.[locale] ?? copy(locale).gamesTitle;
}

export const mediaUrl = (item: Pick<Media, 'file' | 'url'>) => publicMediaUrl(item, includeDrafts && content.assetPaths.has(item.file));

export function imageFor(id?: string) {
  const item = id ? media.get(id) : undefined;
  return item?.posterMediaId ? media.get(item.posterMediaId) : item;
}

export function coverFor(id?: string) {
  const item = imageFor(id);
  return item ?? (id && content.assetPaths.has(id) ? { file: id } : undefined);
}

export function articleFor(id?: string) {
  return id ? posts.get(id) : undefined;
}

export function frameFor(frame: Frame, locale: Locale, albumTitle?: string) {
  const item = media.get(frame.mediaId);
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
