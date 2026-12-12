import type { Site } from '@cairn/shared';

const homeFields = {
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
  avatarMediaId: '头像',
  heroMediaId: '主视觉',
  hero: '昼夜主图',
  home: '首页组合',
  whispers: '耳语',
  email: '联系邮箱',
  social: '社交外链',
  footer: '页脚链接',
};
type HomeField = keyof typeof homeFields;
export const homeFieldNames = Object.keys(homeFields) as HomeField[];
export const homeFieldLabel = (field: HomeField) => homeFields[field];

export function homeFieldValue(site: Site, field: HomeField) {
  let node: unknown = site;
  for (const key of field.split('.')) node = (node as Record<string, unknown> | undefined)?.[key];
  return node ?? null;
}

export function setHomeField(site: Site, field: HomeField, value: unknown) {
  const keys = field.split('.');
  const leaf = keys.pop()!;
  let node = site as Record<string, unknown>;
  for (const key of keys) node = (node[key] ??= {}) as Record<string, unknown>;
  if (value === null) delete node[leaf];
  else node[leaf] = value;
}
