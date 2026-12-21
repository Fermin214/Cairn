import { isWritingCollection, SECTIONS } from './sections.ts';
import type { EditTarget } from './operations.ts';

export const notesPageSize = 30;
export const notesRoute = (page: number) => page === 1 ? 'notes' : `notes/page/${page}`;

export function parsePublicRoute(path: string) {
  const route = path.replace(/^\/+|\/+$/g, '').replace(/^en(?:\/|$)/, '');
  const [key, slug, ...rest] = route.split('/');
  const section = Object.values(SECTIONS).find(section => section.key === key);
  const kind = section?.studio;
  const entry = kind && isWritingCollection(kind) && slug && !rest.length && !(kind === 'gallery' && slug === 'all')
    ? { kind, slug } : undefined;
  return { route, section, entry };
}

export function mapPreviewToStudioHash(path = '', studioKey?: string) {
  const { route, section, entry } = parsePublicRoute(path);
  if (!route) return 'home';
  if (entry) return `${entry.kind}/${studioKey ? encodeURIComponent(studioKey) : entry.slug}`;
  const [key] = route.split('/');
  return section?.studio ?? (['overview', 'articles', 'home', 'settings'].includes(key) ? key : 'overview');
}

export function mapStudioHashToPreviewRoute(hash: string): { route: string; entry?: { kind: 'articles' | 'gallery'; id: string } } | undefined {
  const [kind, key] = hash.replace(/^#/, '').split('/');
  const section = Object.values(SECTIONS).find(section => section.studio === kind);
  if (!section) return;
  const route = section.key;
  if (key && isWritingCollection(kind)) {
    try { return { route, entry: { kind, id: decodeURIComponent(key) } }; }
    catch { return { route }; }
  }
  return { route };
}

export function studioHashForTarget(target: EditTarget) {
  switch (target.kind) {
    case 'theme': case 'site': case 'now': return 'home';
    case 'about': case 'projects': return target.kind;
    default: return `${target.kind}/${encodeURIComponent(target.id)}`;
  }
}
