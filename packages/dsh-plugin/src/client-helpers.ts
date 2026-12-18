import { mapPreviewToStudioHash, studioHashForTarget } from '../../shared/src/routes.ts';
import type { EditTarget } from '../../shared/src/operations.ts';

export type DshSidebarRight = {
  openTab(kind: string, options?: { params?: { url?: string } }): unknown;
  openTabFromTarget?(kind: string, target: unknown, options?: { params?: Record<string, unknown> }): unknown;
  commandTarget?(element: unknown): unknown;
};

export type CairnViewState = { route?: string; locale?: 'zh' | 'en'; scrollY?: number } | null;
export type CairnSelectionRef = { target: EditTarget; route: string } | null;

export type CairnToolEvent = { sessionId: string; action: string; seq: number; previewSeq: number };

type DiscoveredSite = { directory: string; name: string; active: boolean };
export type CairnSelection = {
  target: EditTarget;
  session: string;
  shareId: number;
  route: string;
  excerpt: string;
  consumed?: boolean;
};

export type CairnStatusReply = {
  generation: number;
  sources: Record<'programDirectory' | 'contentDirectory' | 'node', 'host' | 'saved' | 'discovery'>;
  ready: boolean;
  programDirectory: string;
  contentDirectory: string;
  node: string;
  running?: boolean;
  studioUrl?: string;
  site?: { id: string; name: string };
  selection?: CairnSelection | null;
  consumed?: boolean;
  viewState?: CairnViewState;
  studioKey?: string;
  discovered: { programDirectory?: string; contentDirectory?: string; sites: DiscoveredSite[] };
  message?: string;
};

export type GetStatus = (discover?: boolean) => Promise<CairnStatusReply>;

export const apiRoute = () => new URL('api/cairn', typeof document !== 'undefined' ? document.baseURI : 'http://127.0.0.1/').href;

export async function callCairnApi<T = Record<string, unknown>>(action: string, payload: Record<string, unknown> = {}, signal?: AbortSignal): Promise<T> {
  const response = await fetch(apiRoute(), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action, ...payload }),
    signal,
  });
  const data = await response.json().catch(() => ({})) as T & { message?: string };
  if (!response.ok) throw new Error(data.message || `HTTP ${response.status}`);
  return data;
}

export function buildStudioSwitchUrl(studioUrl: string, viewState?: CairnViewState, selection?: CairnSelectionRef, studioKey?: string) {
  const url = new URL(studioUrl);
  const route = viewState?.route ?? '';
  const target = selection?.route === route ? selection?.target : undefined;
  const destination = target ? studioHashForTarget(target)
    : viewState ? mapPreviewToStudioHash(route, studioKey) : '';
  if (viewState) {
    url.searchParams.set('siteRoute', route);
    if (viewState.locale) url.searchParams.set('locale', viewState.locale);
    if (viewState.scrollY) url.searchParams.set('scrollY', String(Math.round(viewState.scrollY)));
  }
  if (target) url.searchParams.set('selection', JSON.stringify(target));
  url.hash = destination;
  return url.href;
}
