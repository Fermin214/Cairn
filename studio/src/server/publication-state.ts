import { existsSync, readdirSync, rmSync, statSync } from 'node:fs';
import { z } from 'zod';
import { articleImageIssue, ContentValidationError, safeThemeCss, sectionVisibility, sectionKeys, siteSchema, splitMarkdown, themeSchema } from '@cairn/shared';
import type { Site } from '@cairn/shared';
import type { PublishChange } from '../contracts.ts';
import { hash, identifier, readJson, readText, StudioError, writeJson, writeText } from './fs-utils.ts';
import { privateDirectory } from './local-settings.ts';
import { ContentStore } from './store.ts';
import { validationMessage } from './validation.ts';
import { validateThemeFile } from './theme-colors.ts';

const siteGroups = {
  identity: ['name', 'greeting', 'description', 'email', 'avatarMediaId', 'social', 'footer', 'copyright'],
  address: ['url'], author: ['author'], home: ['hero', 'heroMediaId', 'heroAlt', 'home', 'whispers'], navigation: [], visibility: [],
  categories: ['articleCategories', 'albumCategories'], services: ['artalk', 'umami'], display: ['bilingual', 'showReadTime', 'copy'],
} as const satisfies Record<string, readonly (keyof Site)[]>;
const groupLabels = { identity: '站点名片（含邮箱、社交及页脚链接）', address: '公开网址', author: '作者署名', home: '首页组合和主图', navigation: '导航入口', visibility: '栏目公开范围',
  categories: '分类', services: '公开服务', display: '语言和页面文案' };
const kinds = ['articles', 'gallery', 'games', 'notes', 'now', 'now-order', 'about', 'projects', 'site', 'theme'] as const;
export const publicationSelection = z.object({ kind: z.enum(kinds), id: identifier, part: z.enum(['zh', 'en', 'shared']).optional() });
export type Selection = z.infer<typeof publicationSelection>;
export type Change = PublishChange;
export const commitIdSchema = z.string().regex(/^[a-f0-9]{40}$/i);
export const receiptSchema = z.object({ id: z.uuid(), accountId: z.string(), worker: identifier, url: z.url(), versionId: z.string().min(1),
  program: z.string(), time: z.string(), routes: z.array(z.string()), media: z.array(z.string()),
  snapshotDir: z.string().regex(/^(?:input|snapshots\/[a-z0-9-]+\/input)$/i).optional(),
  actions: z.object({ contentCommit: commitIdSchema, run: z.url() }).optional() });
export type Receipt = z.infer<typeof receiptSchema>;
const targetKey = (accountId: string | undefined, worker: string) => `${accountId ?? 'local'}-${worker}`;
export const snapshotPath = (accountId: string | undefined, worker: string) => `.cairn/public/${targetKey(accountId, worker)}`;
function readReceipt(store: ContentStore, path: string) {
  const file = store.path(path);
  return existsSync(file) ? receiptSchema.parse(readJson(file)) : undefined;
}
function snapshotReceipt(store: ContentStore, root: string) {
  const active = readReceipt(store, '.cairn/public/active.json');
  return active && snapshotPath(active.accountId, active.worker) === root ? active : readReceipt(store, `${root}/receipt.json`);
}
export function snapshotInputPath(store: ContentStore, root: string, manifest: string) {
  if (manifest === 'receipt.json') {
    try {
      const receipt = snapshotReceipt(store, root);
      return `${root}/${receipt?.snapshotDir ?? 'input'}`;
    } catch { return `${root}/input`; }
  }
  return `${root}/input`;
}
function snapshotFromReceipt(store: ContentStore, receipt: Receipt) {
  const inputDir = store.path(`${snapshotPath(receipt.accountId, receipt.worker)}/${receipt.snapshotDir ?? 'input'}`);
  if (!existsSync(`${inputDir}/site.json`)) return undefined;
  return { receipt, store: new ContentStore(inputDir) };
}
export function snapshot(store: ContentStore, accountId: string | undefined, worker: string, pendingId?: string) {
  const path = snapshotPath(accountId, worker);
  const receipt = pendingId ? readReceipt(store, `${path}/receipt.json`) : snapshotReceipt(store, path);
  if (receipt && (!pendingId || receipt.id === pendingId)) return snapshotFromReceipt(store, receipt);
}
export function publicationStatus(store: ContentStore) {
  const active = readReceipt(store, '.cairn/public/active.json');
  const last = active && snapshotFromReceipt(store, active);
  const pending = existsSync(store.path('.cairn/public/verify.json'));
  return { state: (pending ? 'unverified' : last ? 'live' : existsSync(store.path('.cairn/new-site.json')) ? 'new' : 'unverified') as 'live' | 'new' | 'unverified', last };
}

const backupMediaPath = '.cairn/backup-media.json';
export function backupMediaKeys(store: ContentStore) {
  return new Set((json(store, backupMediaPath) ?? []) as string[]);
}
export function recordBackupMedia(store: ContentStore, keys: Iterable<string>) {
  const saved = backupMediaKeys(store);
  for (const key of keys) saved.add(key);
  privateDirectory(store.root);
  writeJson(store.path(backupMediaPath), [...saved].sort());
}
export function publishedMediaUsage(store: ContentStore, objectKey: string) {
  for (const [directory, manifest, usage] of [
    ['.cairn/public', 'receipt.json', '已上线版本'],
    ['.cairn/candidates', 'candidate.json', '待发布的访客版'],
  ]) {
    if (!existsSync(store.path(directory))) continue;
    for (const entry of readdirSync(store.path(directory), { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const root = `${directory}/${entry.name}`;
      if (!existsSync(store.path(`${root}/${manifest}`))) continue;
      const inputPath = snapshotInputPath(store, root, manifest);
      if (!existsSync(store.path(inputPath))) continue;
      const input = new ContentStore(store.path(inputPath));
      if (input.list('media').some(({ data }) => data.objectKey === objectKey)) return usage;
    }
  }
  if (backupMediaKeys(store).has(objectKey)) return '私人备份';
}

type Work = { meta?: Record<string, unknown>; zh?: string; en?: string };
const writing = (kind: Selection['kind']) => ['articles', 'gallery', 'about', 'projects'].includes(kind);
const pages = (kind: Selection['kind']) => kind === 'about' || kind === 'projects';
const json = (store: ContentStore, file: string) => existsSync(store.path(file)) ? readJson(store.path(file)) : undefined;
const plain = (body?: string) => body && splitMarkdown(body).markdownText.trimEnd() || undefined;
const now = (store: ContentStore) => store.get('now', 'index')!.data;
function work(store: ContentStore, kind: Selection['kind'], id: string): Work {
  if (kind === 'now') return { meta: now(store).find(item => item.id === id) };
  if (kind === 'games' || kind === 'notes') return { meta: store.get(kind, id)?.data };
  if (!writing(kind)) return {};
  const folder = pages(kind) ? `pages/${kind}` : `${kind}/${id}`;
  const meta = kind === 'articles' || kind === 'gallery' ? store.get(kind, id)?.data : undefined;
  const value = { meta, zh: plain(readText(store.path(`${folder}/zh.md`))), en: plain(readText(store.path(`${folder}/en.md`))) };
  if (meta?.status === 'published' && !value.zh && !value.en) throw new StudioError(400, '至少填写一种语言的正文');
  return value;
}
function workKeys(store: ContentStore, kind: Selection['kind']) {
  if (pages(kind)) return ['index'];
  if (kind === 'now') return now(store).map(item => item.id);
  if (!existsSync(store.path(kind))) return [];
  return readdirSync(store.path(kind), { withFileTypes: true }).flatMap(entry =>
    entry.isDirectory() && writing(kind) ? [entry.name] : entry.isFile() && !writing(kind) && entry.name.endsWith('.json') ? [entry.name.slice(0, -5)] : []);
}
const languageFields = ['title', 'description', 'subtitle'];
function localizedMeta(meta: Work['meta'], field: string, locale: 'zh' | 'en') {
  return (meta?.[field] as Record<string, string> | undefined)?.[locale];
}
function language(value: Work, locale: 'zh' | 'en') {
  return [value[locale], ...languageFields.map(field => localizedMeta(value.meta, field, locale))];
}
function shared(value: Work) {
  return Object.fromEntries(Object.entries(value.meta ?? {}).filter(([key]) => key !== 'status' && !languageFields.includes(key)));
}
function siteGroup(site: Site, id: string) {
  if (id === 'navigation') return Object.fromEntries(sectionKeys.map(key => [key, { nav: sectionVisibility(site, key).nav, label: site.sections?.[key]?.label,
    ...(key === 'projects' || key === 'about' ? { navPosition: sectionVisibility(site, key).navPosition } : {}) }]));
  if (id === 'visibility') return Object.fromEntries(sectionKeys.map(key => [key, sectionVisibility(site, key).public]));
  const fields = siteGroups[id as keyof typeof siteGroups];
  if (!fields) throw new StudioError(400, '找不到所选站点设置');
  return Object.fromEntries(fields.map(field => [field, site[field]]));
}
function mergeSite(site: Site, source: Site, id: string): Site {
  if (id !== 'navigation' && id !== 'visibility') return { ...site, ...siteGroup(source, id) };
  return { ...site, sections: Object.fromEntries(sectionKeys.map(key => [key, { ...site.sections?.[key], ...(id === 'navigation'
    ? { nav: sectionVisibility(source, key).nav, label: source.sections?.[key]?.label,
      ...(key === 'projects' || key === 'about' ? { navPosition: source.sections?.[key]?.navPosition } : {}) }
    : { public: sectionVisibility(source, key).public }) }])) };
}
const themeValue = (store: ContentStore) => [json(store, 'theme.json') ?? { version: 1 }, readText(store.path('theme.css'))?.trim() ?? ''];
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.entries(value).filter(([, item]) => item !== undefined).sort(([a], [b]) => a.localeCompare(b))
    .map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`).join(',')}}`;
  return JSON.stringify(value ?? null);
}
const equal = (a: unknown, b: unknown) => canonical(a) === canonical(b);
const exists = (value: Work) => !!(value.meta || value.zh || value.en);
function selectionValue(store: ContentStore, item: Selection) {
  if (item.kind === 'now-order') return now(store).map(item => item.id);
  if (item.kind === 'site' && item.id === 'bilingual') return store.site().bilingual;
  if (item.kind === 'site') return siteGroup(store.site(), item.id);
  if (item.kind === 'theme') {
    const [theme, css] = themeValue(store);
    const { customCss, ...appearance } = themeSchema.parse(theme);
    return item.id === 'css' ? [customCss, css] : appearance;
  }
  const value = work(store, item.kind, item.id);
  if (item.part === 'shared') return shared(value);
  if (item.part) return language(value, item.part);
  return value;
}
export function selectionRevision(store: ContentStore, items: Selection[], dependencies: string[]) {
  return hash(canonical([items.map(item => selectionValue(store, item)), dependencies.map(file => {
    const stat = statSync(store.path(file), { throwIfNoEntry: false });
    return !stat ? null : file.endsWith('.json') ? json(store, file) : [stat.size, stat.mtimeMs];
  })]));
}

export function publicationChanges(store: ContentStore, base?: ContentStore,
  sourceErrors: { id: string; locale: 'zh' | 'en'; message: string }[] = []): Change[] {
  const changes: Change[] = [];
  const invalid = (item: Selection, label: string, cause: unknown, draft = false) => {
    const message = validationMessage(cause, store.root) ?? (cause instanceof StudioError ? cause.message : '请检查文件格式');
    const error = cause instanceof ContentValidationError ? message : `${label}：${message}`;
    changes.push({ ...item, label, action: 'update', error, impact: error, draft });
  };
  for (const id of Object.keys(siteGroups) as (keyof typeof siteGroups)[]) {
    const site = store.site();
    const earlier = base?.site() ?? siteSchema.parse({ name: site.name });
    if (base && id === 'address' && !site.url && earlier.url.endsWith('.workers.dev')) continue;
    if ((!base && id === 'identity') || !equal(siteGroup(site, id), siteGroup(earlier, id))) changes.push({ kind: 'site', id, label: groupLabels[id], action: 'update',
      impact: id === 'author' ? '页脚、网页作者信息和订阅' : id === 'display' || id === 'address' ? '影响全站' : undefined });
  }
  let themeError: unknown;
  try { validateThemeFile(store.root); } catch (error) { themeError = error; }
  for (const [id, label, fallback] of [['appearance', '主题配色与排版', { version: 1 }], ['css', '自定义样式', [undefined, '']]] as const) {
    const item = { kind: 'theme', id } as const;
    if (themeError) { invalid(item, label, themeError); continue; }
    const value = selectionValue(store, item);
    if (id === 'css' && Array.isArray(value) && value[0] !== false && typeof value[1] === 'string') {
      try { safeThemeCss(value[1]); } catch (error) {
        invalid(item, label, new StudioError(400, (error as Error).message));
        continue;
      }
    }
    if (!equal(value, base ? selectionValue(base, item) : fallback)) changes.push({ ...item, label, action: 'update' });
  }
  const site = store.site();
  for (const kind of ['articles', 'gallery', 'games', 'notes', 'now', 'about', 'projects'] as const) {
    let keys: string[];
    try { keys = workKeys(store, kind); } catch (error) {
      invalid({ kind, id: 'index' }, '首页近况', error);
      continue;
    }
    const previousKeys = base ? workKeys(base, kind) : [];
    if (kind === 'now' && base && !equal(keys.filter(id => previousKeys.includes(id)), previousKeys.filter(id => keys.includes(id)))) {
      changes.push({ kind: 'now-order', id: 'index', label: '首页近况顺序', action: 'update' });
    }
    for (const id of new Set([...keys, ...previousKeys])) {
      let local: Work;
      try { local = work(store, kind, id); } catch (error) {
        let draft = false;
        try { draft = (readJson(store.path(store.files(kind, id)[0])) as Work['meta'])?.status === 'draft'; } catch {}
        invalid({ kind, id }, `${kind}/${id}`, error, draft);
        continue;
      }
      const before = base ? work(base, kind, id) : {};
      if (!exists(local) && !exists(before)) continue;
      const meta = local.meta ?? before.meta;
      const title = (meta?.title ?? meta?.text) as { zh?: string; en?: string } | undefined;
      const label = title?.zh || title?.en || (pages(kind) ? kind === 'about' ? '关于页' : '项目页' : id);
      const item: Change = { kind, id, label, action: !exists(local) ? 'remove' : exists(before) ? 'update' : 'add', draft: local.meta?.status === 'draft' };
      if (base && exists(local) && exists(before) && (kind === 'articles' || kind === 'gallery')) {
        if (!equal(shared(local), shared(before))) changes.push({ ...item, part: 'shared', impact: '网址、封面、分类等中英文共用信息' });
        for (const locale of site.bilingual ? ['zh', 'en'] as const : ['zh'] as const) {
          if (!equal(language(local, locale), language(before, locale))) changes.push({ ...item, part: locale, before: language(before, locale).filter(Boolean).join('\n\n'), after: language(local, locale).filter(Boolean).join('\n\n') });
        }
      } else if (!equal(local, before)) changes.push(item);
    }
  }
  for (const change of changes) {
    if (change.kind !== 'articles' || change.action === 'remove' || change.part === 'shared' || change.error) continue;
    const body = work(store, 'articles', change.id);
    for (const locale of change.part ? [change.part] : ['zh', 'en'] as const) {
      const issue = articleImageIssue(body[locale] ?? '', locale);
      if (issue) (change.imageIssues ??= {})[locale] = { message: issue, chineseFallback: locale === 'en' && !body.zh };
    }
  }
  for (const { id, locale, message } of sourceErrors) {
    if (locale === 'en' && !site.bilingual) continue;
    const article = store.getValid('articles', id);
    if (!article) continue;
    const change = changes.find(item => item.kind === 'articles' && item.id === id && (!item.part || item.part === locale));
    if (change) change.error = change.impact = [change.error, message].filter(Boolean).join('；');
    else changes.push({ kind: 'articles', id, part: base?.get('articles', id) ? locale : undefined, action: 'update',
      label: article.data.title[locale] || article.data.title.zh || article.data.title.en || id,
      draft: article.data.status === 'draft', error: message, impact: message });
  }
  return changes;
}
const firstSiteGroups = new Set(['identity', 'author', 'home', 'navigation', 'display', 'visibility']);
export function firstPublicationSelection(store: ContentStore, changes: Change[]) {
  const [theme, css] = themeValue(store);
  const customCss = themeSchema.safeParse(theme);
  return changes.filter(change => !change.error && (change.kind === 'site' && firstSiteGroups.has(change.id) ||
    change.kind === 'theme' && (change.id === 'appearance' || change.id === 'css' && !!css && customCss.success && customCss.data.customCss !== false)))
    .map(({ kind, id, part }) => ({ kind, id, part }));
}

function mergeWork(current: Work, source: Work, part?: Selection['part']): Work {
  if (!part) return source;
  if (!current.meta || !source.meta) throw new StudioError(400, '新作品请先选整篇发布');
  if (part === 'shared') return { ...current, meta: { ...shared(source), ...Object.fromEntries(languageFields.map(key => [key, current.meta?.[key]])) } };
  const meta = { ...current.meta };
  for (const field of languageFields) {
    const other = part === 'zh' ? 'en' : 'zh';
    const translations = { [part]: localizedMeta(source.meta, field, part), [other]: localizedMeta(current.meta, field, other) };
    meta[field] = Object.values(translations).some(Boolean) || field === 'title' ? translations : undefined;
  }
  return { ...current, [part]: source[part], meta };
}
function writeWork(destination: ContentStore, kind: Selection['kind'], id: string, value: Work) {
  if (kind === 'now') {
    const items = now(destination);
    const next = value.meta ? { ...value.meta, status: 'published' } : undefined;
    const existing = items.some(item => item.id === id);
    writeJson(destination.path('now.json'), existing ? items.flatMap(item => item.id === id ? next ? [next] : [] : [item]) : next ? [...items, next] : items);
    return;
  }
  if (kind === 'games' || kind === 'notes') {
    const file = destination.path(`${kind}/${id}.json`);
    if (value.meta) writeJson(file, { ...value.meta, status: 'published' });
    else rmSync(file, { force: true });
    return;
  }
  const folder = pages(kind) ? `pages/${kind}` : `${kind}/${id}`;
  if (!pages(kind)) {
    if (!value.meta) { rmSync(destination.path(folder), { recursive: true, force: true }); return; }
    if (!value.zh && !value.en) throw new StudioError(400, `${id}：至少填写一种语言的正文`);
    writeJson(destination.path(`${folder}/meta.json`), { ...value.meta, status: 'published' });
  }
  for (const locale of ['zh', 'en'] as const) {
    const file = destination.path(`${folder}/${locale}.md`);
    if (value[locale]) writeText(file, value[locale]);
    else rmSync(file, { force: true });
  }
}
export function freezeContent(store: ContentStore, destination: ContentStore, base: ContentStore | undefined, items: Selection[], full: boolean, url: string, reviewCategories = false) {
  const source = store.site();
  let site = full ? source : base?.site() ?? siteSchema.parse({ name: source.name });
  writeJson(destination.path('now.json'), []);
  for (const kind of ['articles', 'gallery', 'games', 'notes', 'now', 'about', 'projects'] as const) {
    const copy = full ? store : base;
    if (!copy) continue;
    for (const id of workKeys(copy, kind)) {
      if (full && kind !== 'now' && !pages(kind) && (json(copy, copy.files(kind, id)[0]) as Work['meta'])?.status === 'draft') continue;
      const value = work(copy, kind, id);
      if (value.meta?.status !== 'draft' && exists(value)) writeWork(destination, kind, id, value);
    }
  }
  const themeSource = full ? store : base;
  let paletteSource = themeSource;
  let cssSource = themeSource;
  for (const item of items) {
    if (item.kind === 'now-order') continue;
    if (item.kind === 'site') { site = mergeSite(site, source, item.id); continue; }
    if (item.kind === 'theme') {
      if (item.id === 'css') cssSource = store;
      else paletteSource = store;
      continue;
    }
    writeWork(destination, item.kind, item.id, mergeWork(work(destination, item.kind, item.id), work(store, item.kind, item.id), item.part));
  }
  if (items.some(item => item.kind === 'now-order')) {
    const entries = now(destination);
    const order = new Map(now(store).map((item, index) => [item.id, index]));
    const sorted = entries.filter(item => order.has(item.id)).sort((a, b) => order.get(a.id)! - order.get(b.id)!);
    writeJson(destination.path('now.json'), entries.map(item => order.has(item.id) ? sorted.shift()! : item));
  }
  const [rawTheme] = paletteSource ? themeValue(paletteSource) : [];
  const [rawCssTheme, css] = cssSource ? themeValue(cssSource) : [];
  const theme = themeSchema.parse(rawTheme ?? { version: 1 });
  const customCss = rawCssTheme ? themeSchema.parse(rawCssTheme).customCss : undefined;
  writeJson(destination.path('theme.json'), { ...theme, customCss });
  if (typeof css === 'string' && css) writeText(destination.path('theme.css'), css);
  for (const kind of ['articles', 'gallery'] as const) {
    const field = kind === 'articles' ? 'articleCategories' : 'albumCategories';
    for (const id of workKeys(destination, kind)) {
      const category = work(destination, kind, id).meta?.category;
      if (site[field].some(item => item.id === category)) continue;
      const dependency = source[field].find(item => item.id === category) ?? base?.site()[field].find(item => item.id === category);
      if (!dependency || !reviewCategories && items.some(item => item.kind === 'site' && item.id === 'categories')) {
        throw new StudioError(400, `${id} 仍使用分类「${category}」。请保留该分类，或把改用其他分类的作品一起选上。`);
      }
      site = { ...site, [field]: [...site[field], dependency] };
    }
  }
  writeJson(destination.path('site.json'), { ...site, url });
}
export function recordReceipt(store: ContentStore, receipt: Receipt, verify = false) {
  privateDirectory(store.root);
  writeJson(store.path(`${snapshotPath(receipt.accountId, receipt.worker)}/receipt.json`), receipt);
  writeJson(store.path('.cairn/public/active.json'), receipt);
  if (verify) writeJson(store.path('.cairn/public/verify.json'), { version: receipt.versionId });
  else rmSync(store.path('.cairn/public/verify.json'), { force: true });
}
