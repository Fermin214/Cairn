export type DshSidebarRight = {
  openTab(kind: string, options?: { params?: { url?: string } }): unknown;
  openTabFromTarget?(kind: string, target: unknown, options?: { params?: Record<string, unknown> }): unknown;
  commandTarget?(element: unknown): unknown;
};

export type CairnViewState = { route?: string; locale?: 'zh' | 'en'; scrollY?: number; proposal?: string } | null;

export function openCairn(sidebarRight: Pick<DshSidebarRight, 'openTab'>, rawUrl: string) {
  let url: URL;
  try { url = new URL(rawUrl); } catch { throw new Error('请填写 Cairn 本机预览地址'); }
  if (url.protocol !== 'http:' || !['127.0.0.1', 'localhost'].includes(url.hostname)) {
    throw new Error('请填写 Cairn 本机预览地址');
  }
  sidebarRight.openTab('browser', { params: { url: url.href } });
}

export function mapPreviewToStudioHash(route = '') {
  const clean = route.replace(/^\/+|\/+$/g, '').replace(/^en(?:\/|$)/, '');
  if (!clean) return 'home';
  if (clean === 'writing') return 'articles';
  if (clean.startsWith('writing/')) return `articles/${clean.slice('writing/'.length)}`;
  if (clean.startsWith('gallery/')) return 'gallery';
  const section = clean.split('/')[0];
  return ['overview', 'articles', 'games', 'gallery', 'notes', 'home', 'projects', 'about', 'settings'].includes(section)
    ? section : 'overview';
}

export function buildStudioSwitchUrl(studioUrl: string, viewState?: CairnViewState) {
  const url = new URL(studioUrl);
  if (viewState?.route) url.searchParams.set('siteRoute', viewState.route);
  if (viewState?.locale) url.searchParams.set('locale', viewState.locale);
  if (viewState?.scrollY) url.searchParams.set('scrollY', String(Math.round(viewState.scrollY)));
  url.hash = viewState?.route ? `#${mapPreviewToStudioHash(viewState.route)}` : '';
  return url.href;
}
