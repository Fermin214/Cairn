import { AsyncLocalStorage } from 'node:async_hooks';
import type { Locale, SiteContent } from '@cairn/shared';
import type { Page } from './routes.ts';

export interface RenderOptions {
  content: SiteContent;
  siteUrl: string;
  previewMode: boolean;
  studioCanvas: boolean;
  editSelection?: boolean;
  allowDraftRoute?: string;
}

export const siteRequest = new AsyncLocalStorage<RenderOptions & { page?: Page; gameNotes?: Map<string, { id: string; locale: Locale }> }>();
export const currentRequest = () => siteRequest.getStore()!;

export function collectGameNote(id: string, locale: Locale) {
  const request = currentRequest();
  (request.gameNotes ??= new Map()).set(`${id}:${locale}`, { id, locale });
}
