import type { Album, Article, Frame, Game, Locale, Media, Note, NowItem, Site } from './schemas.ts';
import type { Section } from './sections.ts';
import type { z } from 'zod';

type Translations = Partial<Record<Locale, string>>;
export function compareGames(first: Game, second: Game) {
  return second.year - first.year || (second.playedAt ?? '').localeCompare(first.playedAt ?? '')
    || first.order - second.order || first.id.localeCompare(second.id);
}

type PublicArticle = Article & { body: Translations; coverMediaId?: string; readMinutes: Partial<Record<Locale, number>> };
type PublicAlbum = Album & { body: Translations; items: Frame[]; coverMediaId?: string };
export type DraftEntry = { kind: 'articles' | 'gallery'; slug: string };

export interface SiteContent {
  appearance: string;
  density: 'comfortable' | 'compact';
  directory: string;
  site: Site;
  about: Translations;
  now: NowItem[];
  articles: PublicArticle[];
  games: Game[];
  gallery: PublicAlbum[];
  draftArticle?: PublicArticle;
  draftAlbum?: PublicAlbum;
  notes: Note[];
  projects: Translations;
  media: Media[];
  assetPaths: Map<string, string>;
  draftAssetPaths: Map<string, string>;
  sections: Record<Section, boolean>;
}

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

export function publicMediaUrl(item: { file: string; url?: string }, preferLocal = false) {
  return (!preferLocal && item.url) || `/assets/${encodeURIComponent(item.file)}`;
}

export function resolveTranslation(body: Translations, requested: Locale) {
  const other = requested === 'zh' ? 'en' : 'zh';
  const locale = body[requested]?.trim() || !body[other]?.trim() ? requested : other;
  return { body: body[locale] ?? '', locale, fallback: locale !== requested };
}

export function resolveMedia(id: string, media: ReadonlyMap<string, Media>): { item: Media; poster?: Media } | undefined {
  const item = media.get(id);
  if (item?.kind !== 'video') return item && { item };
  const poster = item.posterMediaId && media.get(item.posterMediaId);
  return poster && poster.kind !== 'video' ? { item, poster } : undefined;
}
