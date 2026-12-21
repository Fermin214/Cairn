import { locales } from '@cairn/shared/schemas';
import { HOME_COPY_FIELDS, SECTIONS } from '@cairn/shared/sections';
import type { Site } from '@cairn/shared';

const sections = Object.values(SECTIONS);
const sectionPaths = sections.map(({ key }) => `sections.${key}` as const);
const sectionLabels = sectionPaths.map(path => `${path}.label` as const);
const sectionTitles = sectionPaths.map(path => `${path}.title` as const);
const copyPaths = HOME_COPY_FIELDS.map(key => `copy.${key}` as const);

export const homeFields = [
  'name',
  'author.zh',
  'author.en',
  'greeting.zh',
  'greeting.en',
  'description.zh',
  'description.en',
  ...copyPaths.flatMap(path => locales.map(locale => `${path}.${locale}` as const)),
  ...sectionPaths.map(path => `${path}.enabled` as const),
  ...sections.filter(({ movable }) => movable).map(({ key }) => `sections.${key}.navPosition` as const),
  ...sectionLabels.flatMap(path => locales.map(locale => `${path}.${locale}` as const)),
  ...sectionTitles.flatMap(path => locales.map(locale => `${path}.${locale}` as const)),
  'avatarMediaId',
  'hero',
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
  ...copyPaths,
  'hero',
  'copyright',
  'sections',
  ...sectionPaths,
  ...sectionLabels,
  ...sectionTitles,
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
    if (!hero.light && !hero.dark) delete node[leaf];
  }
  if (field === 'copyright' && value && typeof value === 'object' && !Array.isArray(value)) {
    const copyright = value as Record<string, unknown>;
    if (copyright.hidden !== true && !copyright.startYear) delete node[leaf];
  }
}
