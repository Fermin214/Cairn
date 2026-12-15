import type { HeroSize, HomeContentBlock, Locale, Section, Site } from './schemas.ts';
import type { ColorMode } from './theme.ts';
import type { EditTarget } from './operations.ts';

export type DesignPanel = 'card' | 'structure' | 'appearance';
export type HomeCopyKey = 'homeRecentWriting' | 'homeRecentGames' | 'homeFeaturedAlbums';
export type CanvasCopyField = 'author' | 'greeting' | 'description' | HomeCopyKey;

export type CanvasToStudioMessage = { locale: Locale } & (
  | { type: 'cairn:ready'; route: string; theme?: string }
  | { type: 'cairn:panel' | 'cairn:focus-panel'; panel: DesignPanel; anchor: string }
  | { type: 'cairn:copy'; field: CanvasCopyField; value: string }
);

export type StudioToCanvasMessage =
  | { type: 'cairn:appearance'; css: string }
  | { type: 'cairn:show-empty'; showEmpty: boolean }
  | { type: 'cairn:set-theme'; theme: ColorMode }
  | { type: 'cairn:focus-field'; field: string }
  | { type: 'cairn:sync-copy'; values: Partial<Record<CanvasCopyField, string>> }
  | { type: 'cairn:hero-position'; x: number; y: number }
  | { type: 'cairn:hero-size'; size: HeroSize }
  | { type: 'cairn:copyright'; copyright: NonNullable<Site['copyright']> }
  | { type: 'cairn:home-layout'; order: HomeContentBlock[]; cardOnly: boolean; showNow: boolean }
  | { type: 'cairn:nav'; items: { section: Section; visibleInHeader: boolean; label: string }[] };

export type SelectionFrameMessage = { type: 'cairn:selection-cleared'; session?: string };

export type DshToStudioMessage =
  | { type: 'cairn:studio-connect' | 'cairn:studio-refresh' }
  | { type: 'cairn:studio-navigate'; hash: string; selection?: EditTarget; locale?: Locale; route?: string; scrollY?: number };

export function studioHashForTarget(target: EditTarget) {
  switch (target.kind) {
    case 'theme': case 'site': case 'now': return 'home';
    case 'about': case 'projects': return target.kind;
    default: return `${target.kind}/${encodeURIComponent(target.id)}`;
  }
}

export type StudioToDshMessage = { type: 'cairn:studio-location'; url: string };
