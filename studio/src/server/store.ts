import { existsSync, readdirSync, rmSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { z } from 'zod';
import {
  aboutSchema, albumSchema, articleImageIssue, articleSchema, ContentValidationError, extractMarkdownMediaIds, gameSchema, locales, localize,
  mediaSchema, noteSchema, nowSchema, parseContent, siteSchema, splitMarkdown,
} from '@cairn/shared';
import type { Site } from '@cairn/shared';
import { collections, isWritingCollection, isWritingPage, writingPages } from '../contracts.ts';
import type { Bilingual, Collection, Entry, Kind, MediaReference, WorkspaceEvent } from '../contracts.ts';
import { canonicalJson } from '../home-fields.ts';
import { assertInsideRoot, hash, identifier, readJson, readText, StudioError, writeJson, writeText } from './fs-utils.ts';

const schemas = {
  articles: articleSchema, gallery: albumSchema, games: gameSchema, notes: noteSchema,
  projects: z.null(), media: mediaSchema, now: nowSchema, site: siteSchema, about: z.null(),
};
const bodySchema = z.object({ zh: z.string().optional(), en: z.string().optional() });
const list = (directory: string) => existsSync(directory) ? readdirSync(directory, { withFileTypes: true }) : [];
export const kinds = z.enum([...collections, 'now', 'site', ...writingPages]);
export const revisionSchema = z.string().regex(/^[a-f0-9]{64}$/);
export const saveSchema = z.object({ data: z.unknown(), body: bodySchema.optional(), baseRevision: revisionSchema.optional() });
const categoryMoves = z.partialRecord(z.enum(['articleCategories', 'albumCategories']), z.record(identifier, identifier));
export const markdownBody = (text: string) => splitMarkdown(text).markdownText;

export function contentPath(kind: Kind, key: string) {
  if (isWritingPage(kind)) {
    if (key !== 'index') throw new StudioError(404, '页面不存在');
    return `pages/${kind}`;
  }
  if (kind === 'now' || kind === 'site') return `${kind}.json`;
  if (!key || key === '.' || key === '..' || /[/\\:]/.test(key)) throw new StudioError(400, '无效的内容文件名');
  return isWritingCollection(kind) ? `${kind}/${key}` : `${kind}/${key}.json`;
}

export class ContentStore {
  readonly root: string;
  cached: boolean;
  version = 0;
  private entries = new Map<string, Entry | undefined>();
  private keys = new Map<Collection, string[]>();
  private derived = new Map<string, { value: unknown } | { error: unknown }>();
  private snapshots = new Map<string, ContentStore>();

  constructor(root: string, cached = false) { this.root = root; this.cached = cached; }

  path(path: string) { return assertInsideRoot(this.root, path); }

  remember<T>(key: string, read: () => T): T {
    if (!this.cached) return read();
    let result = this.derived.get(key);
    if (!result) {
      try { result = { value: read() }; }
      catch (error) { result = { error }; }
      this.derived.set(key, result);
    }
    if ('error' in result) throw result.error;
    return structuredClone(result.value) as T;
  }

  publishedSnapshot(target: string, input: string) {
    if (!this.cached) return new ContentStore(input);
    const previous = this.snapshots.get(target);
    if (previous?.root === input) return previous;
    const snapshot = new ContentStore(input, true);
    this.snapshots.set(target, snapshot);
    return snapshot;
  }

  invalidateDerived() {
    this.derived.clear();
    this.version++;
  }

  invalidate(file?: string): WorkspaceEvent['kind'] | undefined {
    if (!this.cached) return;
    const [top, name] = file?.split('/') ?? [];
    if (file === '.cairn/preferences.md') return 'preferences';
    if (top?.startsWith('.') || top === 'writing' || top === 'node_modules') return;
    let kind: WorkspaceEvent['kind'] = 'workspace';
    if (!top) {
      this.entries.clear();
      this.keys.clear();
    } else if (collections.some(collection => collection === top)) {
      const collection = top as Collection;
      if (name) this.entries.delete(`${collection}/${isWritingCollection(collection) ? name : name.replace(/\.json$/, '')}`);
      else for (const key of this.entries.keys()) if (key.startsWith(`${collection}/`)) this.entries.delete(key);
      this.keys.delete(collection);
      kind = collection;
    } else if (top === 'site.json' || top === 'now.json') {
      kind = top === 'site.json' ? 'site' : 'now';
      this.entries.delete(`${kind}/index`);
    } else if (top === 'pages') {
      if (name !== 'projects') this.entries.delete('about/index');
      if (name !== 'about') this.entries.delete('projects/index');
      if (name === 'about' || name === 'projects') kind = name;
    } else if (top === 'theme.json' || top === 'theme.css') kind = 'theme';
    else if (top === 'assets') kind = 'media';
    this.invalidateDerived();
    return kind;
  }

  writeJson(file: string, value: unknown) {
    this.invalidate(file);
    writeJson(this.path(file), value);
  }

  writeText(file: string, value: string) {
    this.invalidate(file);
    writeText(this.path(file), value);
  }

  removeFile(file: string) {
    this.invalidate(file);
    rmSync(this.path(file), { force: true });
  }

  files(kind: Kind, key: string) {
    const path = contentPath(kind, key);
    if (!isWritingPage(kind) && !isWritingCollection(kind)) return [path];
    const bodies = locales.map(locale => `${path}/${locale}.md`);
    return isWritingCollection(kind) ? [`${path}/meta.json`, ...bodies] : bodies;
  }

  get<K extends Kind>(kind: K, key: string): Entry<K> | undefined {
    const id = `${kind}/${kind === 'site' || kind === 'now' ? 'index' : key}`;
    if (!this.cached) return this.read(kind, key);
    if (!this.entries.has(id)) this.entries.set(id, this.read(kind, key));
    return structuredClone(this.entries.get(id)) as Entry<K> | undefined;
  }

  private read<K extends Kind>(kind: K, key: string): Entry<K> | undefined {
    const [first] = this.files(kind, key);
    const hasData = !isWritingPage(kind) && existsSync(this.path(first));
    if (!hasData && kind !== 'now' && !isWritingPage(kind)) return;
    const data = isWritingPage(kind) ? null : parseContent<unknown>(schemas[kind], hasData ? readJson(this.path(first)) : [], this.path(first));
    let body: Bilingual | undefined;
    let saved = hasData;
    if (isWritingCollection(kind) || isWritingPage(kind)) {
      const folder = contentPath(kind, key);
      body = Object.fromEntries(locales.map(locale => {
        const text = readText(this.path(`${folder}/${locale}.md`));
        if (text !== undefined) saved = true;
        return [locale, text ?? ''];
      }));
    }
    return { kind, key, data, body, saved, revision: hash(canonicalJson({ kind, key, data, body, saved })) } as Entry<K>;
  }

  getValid<K extends Collection>(kind: K, key: string) {
    try { return this.get(kind, key); }
    catch (error) {
      if (!(error instanceof SyntaxError || error instanceof ContentValidationError)) throw error;
    }
  }

  listKeys(kind: Collection) {
    const cached = this.keys.get(kind);
    if (cached) return [...cached];
    const entries = list(this.path(kind));
    const keys = isWritingCollection(kind) ? entries.filter(entry => entry.isDirectory()).map(entry => entry.name)
      : entries.filter(entry => entry.isFile() && entry.name.endsWith('.json')).map(entry => entry.name.slice(0, -5));
    if (this.cached) this.keys.set(kind, keys);
    return [...keys];
  }

  list<K extends Collection>(kind: K, validOnly = false): Entry<K>[] {
    return this.listKeys(kind).map(key => validOnly ? this.getValid(kind, key) : this.get(kind, key)).filter((entry): entry is Entry<K> => !!entry);
  }

  site() {
    const entry = this.get('site', 'index');
    if (!entry) throw new StudioError(400, '内容目录缺少 site.json');
    return entry.data;
  }

  checkRevision(kind: Kind, key: string, baseRevision?: string) {
    if (baseRevision === undefined) return;
    const disk = new ContentStore(this.root).get(kind, key);
    if (disk?.revision !== baseRevision) throw new StudioError(409, '文件已在外部修改', 'revision_conflict');
  }

  save<K extends Kind>(kind: K, key: string, input: z.infer<typeof saveSchema>, moves?: z.infer<typeof categoryMoves>) {
    const [file] = this.files(kind, key);
    this.checkRevision(kind, key, input.baseRevision);
    if (collections.some(collection => collection === kind) && !existsSync(this.path(file))) identifier.parse(key);
    const data = schemas[kind].parse(input.data);
    if (data && 'id' in data && data.id !== key && data.id !== (this.get(kind, key)?.data as { id?: string } | undefined)?.id) {
      throw new StudioError(400, '新条目的标识须与文件名一致');
    }
    if (kind === 'site') {
      const site = data as Site;
      const migration = categoryMoves.optional().parse(moves);
      const changes: { path: string; before: string; after: object }[] = [];
      for (const [collection, field] of [['articles', 'articleCategories'], ['gallery', 'albumCategories']] as const) {
        const ids = new Set(site[field].map(category => category.id));
        for (const entry of this.list(collection)) {
          const { category } = entry.data;
          if (ids.has(category)) continue;
          const target = migration?.[field]?.[category];
          if (!target || !ids.has(target)) throw new StudioError(400, '这个分类仍有内容，请选择迁入分类');
          const path = this.files(collection, entry.key)[0];
          changes.push({ path, before: readText(this.path(path))!, after: { ...entry.data, category: target } });
        }
      }
      const sitePath = this.path('site.json');
      const before = readText(sitePath);
      try {
        for (const change of changes) this.writeJson(change.path, change.after);
        this.writeJson('site.json', site);
      } catch (error) {
        for (const { path, before } of changes) writeText(this.path(path), before);
        if (before !== undefined) writeText(sitePath, before);
        throw error;
      }
      return this.get(kind, key)!;
    }
    if (isWritingCollection(kind) && data && 'slug' in data) {
      const site = this.site();
      const categories = kind === 'articles' ? site.articleCategories : site.albumCategories;
      if (!categories.some(category => category.id === data.category)) throw new StudioError(400, '所选分类已不存在，请重新选择');
      if (this.list(kind, true).some(entry => entry.key !== key && entry.data.slug === data.slug)) {
        throw new StudioError(400, `自定义链接已被其他${kind === 'articles' ? '文章' : '影集'}使用，请换一个`);
      }
    }
    if (isWritingCollection(kind) && data && 'status' in data && data.status === 'published' && (input.body || kind === 'articles')) {
      const existing = this.get(kind, key)?.body;
      const body = aboutSchema.parse(Object.fromEntries(locales.map(locale => [locale, markdownBody(input.body?.[locale] ?? existing?.[locale] ?? '').trim() || undefined])));
      if (kind === 'articles') for (const locale of this.site().bilingual ? locales : [body.zh ? 'zh' : 'en'] as const) {
        const issue = articleImageIssue(body[locale] ?? '', locale);
        if (issue) throw new StudioError(400, `${key}：${issue}`);
      }
    }
    if (!isWritingPage(kind)) this.writeJson(file, data);
    if (input.body && (isWritingCollection(kind) || isWritingPage(kind))) {
      const folder = contentPath(kind, key);
      for (const locale of locales) {
        const text = input.body[locale];
        if (text === undefined) continue;
        const path = `${folder}/${locale}.md`;
        if (text) this.writeText(path, text);
        else this.removeFile(path);
      }
    }
    return this.get(kind, key)!;
  }

  remove(kind: Collection, key: string) {
    for (const path of this.files(kind, key)) this.removeFile(path);
    if (isWritingCollection(kind)) {
      const folder = this.path(contentPath(kind, key));
      if (existsSync(folder) && !readdirSync(folder).length) rmSync(folder, { recursive: true });
    }
  }

  reorder(kind: 'games' | 'gallery', keys: string[]) {
    const entries = this.list(kind).sort((a, b) => a.data.order - b.data.order || a.key.localeCompare(b.key));
    const byKey = new Map(entries.map(entry => [entry.key, entry]));
    const selected = new Set(keys);
    if (selected.size !== keys.length || keys.some(key => !byKey.has(key))) throw new StudioError(400, '排序条目已变化，请刷新');
    let index = 0;
    return entries.map((entry, order) => {
      const item = selected.has(entry.key) ? byKey.get(keys[index++])! : entry;
      if (item.data.order === order) return item;
      return this.save(kind, item.key, { data: { ...item.data, order } });
    });
  }

  mediaReferences(id: string) { return this.mediaReferenceLocations(id).map(item => item.label); }

  mediaReferenceLocations(id: string, references = this.references()) {
    const locations = new Map<string, MediaReference>();
    for (const [path, ids] of references) {
      if (!ids.has(id)) continue;
      const [kind, file] = path.split('/');
      let label: string;
      let route: string | undefined;
      if (kind === 'site.json' || kind === 'now.json') { label = '首页'; route = 'home'; }
      else if (kind === 'pages') { label = file === 'about' ? '关于页' : file === 'projects' ? '项目页' : '页面'; route = file; }
      else if (kind === 'articles' || kind === 'gallery' || kind === 'games' || kind === 'notes') {
        const entry = this.get(kind, isWritingCollection(kind) ? file : file.replace(/\.json$/, ''));
        if (!entry) continue;
        const title = 'title' in entry.data ? localize(entry.data.title, 'zh') : localize(entry.data.text, 'zh');
        const type = { articles: '文章', gallery: '影集', games: '游戏', notes: '动态' }[kind];
        label = `${type} · 《${title.trim().slice(0, 48) || '未命名'}》`;
        route = `${kind}/${encodeURIComponent(entry.key)}`;
      } else if (kind === 'media') label = '视频封面';
      else label = '其他内容';
      locations.set(route ?? label, { route, label });
    }
    return [...locations.values()];
  }

  referencedMedia(kind: Kind, key: string, references: ReturnType<ContentStore['references']>, media: ReadonlyMap<string, Entry<'media'>>) {
    const items = new Set<Entry<'media'>>();
    for (const path of this.files(kind, key)) {
      for (const id of references.get(path) ?? []) {
        const entry = media.get(id);
        if (!entry) continue;
        items.add(entry);
        if (entry.data.kind === 'video') {
          const poster = media.get(entry.data.posterMediaId);
          if (poster) items.add(poster);
        }
      }
    }
    return items;
  }

  references(): Map<string, Set<string>> {
    return this.remember('references', () => this.scanReferences());
  }

  private scanReferences() {
    const sources = new Map<string, Set<string>>();
    const scan = (value: unknown, ids: Set<string>) => {
      if (Array.isArray(value)) value.forEach(item => scan(item, ids));
      else if (value && typeof value === 'object') {
        for (const [key, item] of Object.entries(value)) {
          if ((key === 'mediaId' || key.endsWith('MediaId')) && typeof item === 'string') ids.add(item);
          scan(item, ids);
        }
      }
    };
    const visit = (directory: string) => {
      for (const file of list(directory)) {
        if (file.name.startsWith('.') || file.name === 'node_modules' || (directory === this.root && ['assets', 'projects', 'writing'].includes(file.name))) continue;
        const path = join(directory, file.name);
        if (file.isDirectory()) { visit(path); continue; }
        if (!file.isFile() || !/\.(json|md)$/i.test(file.name)) continue;
        const ids = new Set<string>();
        if (path === this.path('site.json')) scan(this.site(), ids);
        else if (/\.json$/i.test(file.name)) scan(readJson(path), ids);
        else for (const id of extractMarkdownMediaIds(markdownBody(readText(path)!))) ids.add(id);
        if (ids.size) sources.set(relative(this.root, path).split(sep).join('/'), ids);
      }
    };
    visit(this.root);
    return sources;
  }
}
