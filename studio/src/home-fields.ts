import type { Site } from '@cairn/shared';

const homeFields = {
  name: '站点名称',
  'author.zh': '中文作者署名',
  'author.en': '英文作者署名',
  'greeting.zh': '中文首屏问候',
  'greeting.en': '英文首屏问候',
  'description.zh': '中文站点简介',
  'description.en': '英文站点简介',
  'copy.homeRecentWriting.zh': '中文最近文章标题',
  'copy.homeRecentWriting.en': '英文最近文章标题',
  'copy.homeRecentGames.zh': '中文近期游戏标题',
  'copy.homeRecentGames.en': '英文近期游戏标题',
  'copy.homeFeaturedAlbums.zh': '中文精选影集标题',
  'copy.homeFeaturedAlbums.en': '英文精选影集标题',
  'sections.writing.nav': '文章导航',
  'sections.games.nav': '游戏导航',
  'sections.gallery.nav': '相册导航',
  'sections.notes.nav': '动态导航',
  'sections.projects.nav': '项目导航',
  'sections.about.nav': '关于导航',
  'sections.projects.navPosition': '项目导航位置',
  'sections.about.navPosition': '关于导航位置',
  'sections.writing.label.zh': '文章中文栏目名',
  'sections.writing.label.en': '文章英文栏目名',
  'sections.games.label.zh': '游戏中文栏目名',
  'sections.games.label.en': '游戏英文栏目名',
  'sections.gallery.label.zh': '相册中文栏目名',
  'sections.gallery.label.en': '相册英文栏目名',
  'sections.notes.label.zh': '动态中文栏目名',
  'sections.notes.label.en': '动态英文栏目名',
  'sections.projects.label.zh': '项目中文栏目名',
  'sections.projects.label.en': '项目英文栏目名',
  'sections.about.label.zh': '关于中文栏目名',
  'sections.about.label.en': '关于英文栏目名',
  avatarMediaId: '头像',
  heroMediaId: '主视觉',
  'heroAlt.zh': '中文主图替代文字',
  'heroAlt.en': '英文主图替代文字',
  hero: '昼夜主图',
  'hero.size': '主图尺寸',
  copyright: '页脚年份',
  home: '首页组合',
  whispers: '耳语',
  email: '联系邮箱',
  social: '社交外链',
  footer: '页脚链接',
};
export type HomeField = keyof typeof homeFields;
export const homeFieldNames = Object.keys(homeFields) as HomeField[];
export const homeFieldLabel = (field: HomeField) => homeFields[field];

const pruneWhenEmpty = new Set([
  'copy',
  'copy.homeRecentWriting',
  'copy.homeRecentGames',
  'copy.homeFeaturedAlbums',
  'copy.gamesTitle',
  'heroAlt',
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
