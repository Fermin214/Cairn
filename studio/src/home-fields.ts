import type { Site } from '@cairn/shared';

export const homeFields = [
  'name',
  'author.zh',
  'author.en',
  'greeting.zh',
  'greeting.en',
  'description.zh',
  'description.en',
  'copy.homeRecentWriting.zh',
  'copy.homeRecentWriting.en',
  'copy.homeRecentGames.zh',
  'copy.homeRecentGames.en',
  'copy.homeFeaturedAlbums.zh',
  'copy.homeFeaturedAlbums.en',
  'sections.writing.nav',
  'sections.games.nav',
  'sections.gallery.nav',
  'sections.notes.nav',
  'sections.projects.nav',
  'sections.about.nav',
  'sections.projects.navPosition',
  'sections.about.navPosition',
  'sections.writing.label.zh',
  'sections.writing.label.en',
  'sections.games.label.zh',
  'sections.games.label.en',
  'sections.gallery.label.zh',
  'sections.gallery.label.en',
  'sections.notes.label.zh',
  'sections.notes.label.en',
  'sections.projects.label.zh',
  'sections.projects.label.en',
  'sections.about.label.zh',
  'sections.about.label.en',
  'avatarMediaId',
  'hero',
  'hero.size',
  'copyright',
  'home',
  'whispers',
  'email',
  'social',
  'footer',
] as const;
type HomeField = typeof homeFields[number];

const pruneWhenEmpty = new Set([
  'copy',
  'copy.homeRecentWriting',
  'copy.homeRecentGames',
  'copy.homeFeaturedAlbums',
  'hero',
  'copyright',
  'sections',
  'sections.writing',
  'sections.games',
  'sections.gallery',
  'sections.notes',
  'sections.projects',
  'sections.about',
  'sections.writing.label',
  'sections.games.label',
  'sections.gallery.label',
  'sections.notes.label',
  'sections.projects.label',
  'sections.about.label',
]);

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
}

export function homeFieldValue(site: Site, field: HomeField) {
  let node: unknown = site;
  for (const key of field.split('.')) node = (node as Record<string, unknown> | undefined)?.[key];
  return node ?? null;
}

export function setHomeField(site: Site, field: HomeField, value: unknown) {
  const keys = field.split('.');
  const leaf = keys.pop()!;
  const isEmpty = value === null || value === undefined
    || (typeof value === 'string' && field !== 'name' && !value.trim());

  if (isEmpty) {
    const chain: Array<{ parent: Record<string, unknown>; key: string; path: string }> = [];
    let node: Record<string, unknown> = site as Record<string, unknown>;
    let prefix = '';
    for (const key of keys) {
      const next = node[key];
      if (!next || typeof next !== 'object' || Array.isArray(next)) return;
      prefix = prefix ? `${prefix}.${key}` : key;
      chain.push({ parent: node, key, path: prefix });
      node = next as Record<string, unknown>;
    }
    delete node[leaf];
    for (let i = chain.length - 1; i >= 0; i--) {
      const { parent, key, path } = chain[i];
      const child = parent[key];
      if (pruneWhenEmpty.has(path) && child && typeof child === 'object' && !Array.isArray(child) && Object.keys(child).length === 0) {
        delete parent[key];
      }
    }
    return;
  }

  let node = site as Record<string, unknown>;
  for (const key of keys) {
    const existing = node[key];
    if (!existing || typeof existing !== 'object' || Array.isArray(existing)) node[key] = {};
    node = node[key] as Record<string, unknown>;
  }
  node[leaf] = value;
  if (field === 'hero' && value && typeof value === 'object' && !Array.isArray(value)) {
    const hero = value as Record<string, unknown>;
    if (!hero.light && !hero.dark && (!hero.size || hero.size === 'standard')) delete node[leaf];
  }
  if (field === 'copyright' && value && typeof value === 'object' && !Array.isArray(value)) {
    const copyright = value as Record<string, unknown>;
    if (copyright.hidden !== true && !copyright.startYear) delete node[leaf];
  }
}
