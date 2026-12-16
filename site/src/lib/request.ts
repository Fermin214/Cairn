import { AsyncLocalStorage } from 'node:async_hooks';
import type { SiteContent } from '@cairn/shared';
import type { Page } from './routes.ts';

export interface RenderOptions {
  content: SiteContent;
  siteUrl: string;
  previewMode: boolean;
  studioCanvas: boolean;
  editSelection?: boolean;
  allowDraftRoute?: string;
}

export const siteRequest = new AsyncLocalStorage<RenderOptions & { page?: Page }>();
export const currentRequest = () => siteRequest.getStore()!;
