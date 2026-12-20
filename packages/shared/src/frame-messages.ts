import type { Locale, Site } from './schemas.ts';
import { HOME_COPY_FIELDS, SECTIONS } from './sections.ts';
import type { ColorMode } from './theme.ts';
import type { EditTarget } from './operations.ts';

export type DesignPanel = 'card' | 'structure' | 'appearance';
export type HomeCopyKey = typeof HOME_COPY_FIELDS[number];
export type SectionTitleField = `sectionTitle:${keyof typeof SECTIONS}`;
export type CanvasCopyField = 'author' | 'greeting' | 'description' | HomeCopyKey | SectionTitleField;
export type CanvasCopy = { value: string; fallback?: string };

export type CanvasToStudioMessage = { locale: Locale; navId: number } & (
  | { type: 'cairn:ready'; route: string; theme?: string }
  | { type: 'cairn:panel' | 'cairn:focus-panel'; panel: DesignPanel; anchor: string }
  | { type: 'cairn:copy'; field: CanvasCopyField; value: string }
  | { type: 'cairn:save' }
);

export type StudioToCanvasMessage =
  | { type: 'cairn:navigate'; url: string }
  | { type: 'cairn:pause' }
  | { type: 'cairn:appearance'; css: string; density: 'comfortable' | 'compact' }
  | { type: 'cairn:show-empty'; showEmpty: boolean }
  | { type: 'cairn:set-theme'; theme: ColorMode }
  | { type: 'cairn:focus-field'; field: string }
  | { type: 'cairn:sync-copy'; locale: Locale; navId: number; values: Partial<Record<CanvasCopyField, CanvasCopy>> }
  | { type: 'cairn:hero-position'; x: number; y: number }
  | { type: 'cairn:copyright'; copyright: NonNullable<Site['copyright']> };

export type SelectionFrameMessage = { type: 'cairn:selection-cleared'; session?: string };

export type DshToStudioMessage =
  | { type: 'cairn:studio-connect' | 'cairn:studio-refresh' }
  | { type: 'cairn:studio-navigate'; hash: string; selection?: EditTarget; locale?: Locale; route?: string; scrollY?: number };

export type StudioToDshMessage = { type: 'cairn:studio-location'; url: string };
