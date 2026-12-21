import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { z } from 'zod';
import { albumSchema, articleSchema, bundleFiles, ContentValidationError, gameSchema, locales, localize, markdownSummary, mediaReferences, mediaSchema, noteSchema, nowSchema, parseBundle, parseContent, parseMarkdown, siteSchema, splitMarkdown, writeBundleFile } from '@cairn/shared';
import { loadContent } from '@cairn/shared/node';
import type { DraftEntry, Game, Note, NowItem, Site } from '@cairn/shared';
import { collections, isWritingCollection, isWritingPage, writingPages } from '@cairn/shared';
import type { Bilingual, Entry, Kind, MediaReference, WorkspaceEvent } from '../contracts.ts';
import type { Collection } from '@cairn/shared';
import { canonicalJson } from '../home-fields.ts';
import { assertInsideRoot, hash, identifier, readJson, readText, StudioError, writeJson, writeText } from './fs-utils.ts';
import type { saveSchema } from './operation-inputs.ts';
import { privateDirectory } from './local-settings.ts';

const schemas = {
  articles: articleSchema, gallery: albumSchema, games: gameSchema, notes: noteSchema,
  projects: z.null(), media: mediaSchema, now: nowSchema, site: siteSchema, about: z.null(),
};
const list = (directory: string) => existsSync(directory) ? readdirSync(directory, { withFileTypes: true }) : [];
export const kinds = z.enum([...collections, 'now', 'site', ...writingPages]);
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
  private watchedFiles?: Map<string, string>;
  private mediaHashes?: Record<string, { mtimeMs: number; size: number; sha256: string }>;

  constructor(root: string, cached = false) { this.root = root; this.cached = cached; }

  path(path: string) { return assertInsideRoot(this.root, path); }

  previewContent() { return this.remember('preview-content', () => loadContent(this.root, { preview: true })); }
  draftContent(draft: DraftEntry) {
    return this.remember(`draft:${draft.kind}/${draft.slug}`, () =>
      loadContent(this.root, { draft, preview: true, base: this.previewContent(), draftMedia: this.list('media').map(({ data }) => data) }));
  }
  publicContent() { return this.remember('public-content', () => loadContent(this.root)); }
  mediaByFile() { return this.remember('media-by-file', () => new Map(this.list('media').map(({ data }) => [data.file, data]))); }

  mediaHash(file: string, path: string) {
    const stat = statSync(path, { throwIfNoEntry: false });
    if (!stat?.isFile()) return undefined;
    this.mediaHashes ??= (existsSync(this.path('.cairn/media-hash-cache.json'))
      ? readJson(this.path('.cairn/media-hash-cache.json')) : {}) as NonNullable<ContentStore['mediaHashes']>;
    const cached = this.mediaHashes[file];
    if (cached?.mtimeMs === stat.mtimeMs && cached.size === stat.size) return cached.sha256;
    const sha256 = hash(readFileSync(path));
    this.mediaHashes[file] = { mtimeMs: stat.mtimeMs, size: stat.size, sha256 };
    return sha256;
  }

  saveMediaHashes() {
    if (this.mediaHashes) writeJson(this.path('.cairn/media-hash-cache.json'), this.mediaHashes);
  }

  recordWrite(file: string) {
    if (this.watchedFiles) this.updateWatchedFiles(file);
  }

  recheckSite() {
    if (!this.cached) return;
    const previous = this.entries.get('site/index');
    const latest = this.read('site', 'index');
    if (previous?.revision !== latest?.revision) this.invalidate('site.json');
    this.entries.set('site/index', latest);
  }

  remember<T>(key: string, read: () => T): T {
    if (!this.cached) return read();
    let result = this.derived.get(key);
    if (!result) {
      try { result = { value: read() }; }
      catch (error) { result = { error }; }
      this.derived.set(key, result);
    }
    if ('error' in result) throw result.error;
    return result.value as T;
  }

  invalidateDerived(draft?: string) {
    if (draft) {
      for (const key of [draft, 'overview', 'validate', 'references']) this.derived.delete(key);
    } else this.derived.clear();
    this.version++;
  }

  invalidate(file?: string, draft?: string): WorkspaceEvent['kind'] | undefined {
    if (!this.cached || file !== undefined && !this.managedPath(file)) return;
    const [top, name] = file?.split('/') ?? [];
    if (file === '.cairn/preferences.md') return 'preferences';
    if (file === '.cairn/publication.json') {
      this.invalidateDerived();
      return 'workspace';
    }
    if (top?.startsWith('.') || top === 'node_modules') return;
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
    this.invalidateDerived(draft);
    return kind;
  }

  private managedPath(file: string): 'file' | 'directory' | undefined {
    if (file.endsWith('.tmp') || /(?:^|\/)(?:desktop\.ini|thumbs\.db)(?:\/|$)/i.test(file)) return;
    if (/^(?:site|now|theme|redirects)\.json$|^theme\.css$|^\.cairn\/(?:preferences\.md|publication\.json)$/.test(file)) return 'file';
    if (/^(?:articles|gallery|games|notes|media|assets|pages|\.cairn)$|^(?:(?:articles|gallery)\/[^/]+|pages\/(?:about|projects))$/.test(file)) return 'directory';
    if (/^(?:(?:articles|gallery)\/[^/]+|pages\/(?:about|projects))\/index(?:\.en)?\.md$/.test(file)
      || /^(?:games|notes|media)\/[^/]+\.json$|^assets\/[^/]+$/.test(file)) return 'file';
  }

  startWatching() {
    this.watchedFiles = new Map();
    this.updateWatchedFiles('');
  }

  externalChanges(file: string) {
    if (!this.watchedFiles || !this.managedPath(file)) return [];
    return this.updateWatchedFiles(file).flatMap(path => {
      const kind = this.invalidate(path);
      return kind ? [kind] : [];
    });
  }

  private updateWatchedFiles(file: string) {
    const snapshots = this.watchedFiles!;
    const current = new Map<string, string>();
    const scan = (path: string) => {
      const type = path ? this.managedPath(path) : 'directory';
      if (!type) return;
      const target = this.path(path);
      try {
        const stat = statSync(target, { throwIfNoEntry: false });
        if (type === 'directory' && stat?.isDirectory()) {
          for (const entry of readdirSync(target)) scan(path ? `${path}/${entry}` : entry);
        } else if (type === 'file' && stat?.isFile()) {
          const fingerprint = path.startsWith('assets/') ? `${stat.ino}:${stat.mtimeMs}:${stat.size}` : hash(readFileSync(target));
          current.set(path, fingerprint);
        }
      } catch (error) {
        if (!['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
      }
    };
    scan(file);
    const changed = [];
    const previous = this.managedPath(file) === 'file' ? [file] : [...snapshots.keys()].filter(path => !file || path.startsWith(`${file}/`));
    for (const path of previous) if (snapshots.has(path) && !current.has(path)) {
      snapshots.delete(path);
      changed.push(path);
    }
    for (const [path, value] of current) if (snapshots.get(path) !== value) {
      snapshots.set(path, value);
      changed.push(path);
    }
    return changed;
  }

  writeJson(file: string, value: unknown) {
    this.invalidate(file);
    writeJson(this.path(file), value);
    this.recordWrite(file);
  }

  writeText(file: string, value: string, draft?: string) {
    this.invalidate(file, draft);
    writeText(this.path(file), value);
    this.recordWrite(file);
  }

  writeAsset(name: string, bytes: Buffer) {
    const file = `assets/${name}`;
    mkdirSync(this.path('assets'), { recursive: true });
    writeFileSync(this.path(file), bytes);
    this.invalidate(file);
    this.recordWrite(file);
  }

  removeFile(file: string, draft?: string) {
    this.invalidate(file, draft);
    rmSync(this.path(file), { force: true });
    this.recordWrite(file);
  }

  files(kind: Kind, key: string) {
    const path = contentPath(kind, key);
    if (!isWritingPage(kind) && !isWritingCollection(kind)) return [path];
    return locales.map(locale => `${path}/${bundleFiles[locale]}`);
  }

  get<K extends Kind>(kind: K, key: string): Entry<K> | undefined {
    const id = `${kind}/${kind === 'site' || kind === 'now' ? 'index' : key}`;
    if (!this.cached) return this.read(kind, key);
    if (!this.entries.has(id)) {
      const entry = this.read(kind, key);
      this.entries.set(id, entry);
    }
    return this.entries.get(id) as Entry<K> | undefined;
  }

  private read<K extends Kind>(kind: K, key: string): Entry<K> | undefined {
    const [first, second] = this.files(kind, key);
    const primary = readText(this.path(first));
    if (primary === undefined && kind !== 'now' && !isWritingPage(kind)) return;
    const saved = primary !== undefined;
    if (isWritingCollection(kind) || isWritingPage(kind)) {
      const files = { zh: primary ?? '', en: readText(this.path(second)) ?? '' };
      const bundle = parseBundle(key, files);
      const data = isWritingPage(kind) ? null : parseContent<unknown>(schemas[kind], bundle.data, this.path(first));
      return { kind, key, data, body: bundle.body, saved, revision: hash(canonicalJson(files)) } as Entry<K>;
    }
    const data = parseContent<unknown>(schemas[kind], saved ? readJson(this.path(first)) : [], this.path(first));
    return { kind, key, data, saved, revision: hash(canonicalJson({ kind, key, data, saved })) } as Entry<K>;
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

  private trashThread(id: string, key: string) {
    const zh = readText(this.path('.cairn/trash/' + id + '/content/index.md'))!;
    const article = articleSchema.parse(parseBundle(key, { zh }).data);
    return article.commentThread ?? article.slug;
  }

  private retiredThreads() {
    const file = readText(this.path('.cairn/comment-threads.json'));
    return new Set(file ? z.array(articleSchema.shape.commentThread.unwrap()).parse(JSON.parse(file)) : []);
  }

  private reserveThreads(threads: string[]) {
    if (!threads.length) return;
    const reserved = this.retiredThreads();
    if (threads.every(thread => reserved.has(thread))) return;
    writeJson(join(privateDirectory(this.root), 'comment-threads.json'), [...new Set([...reserved, ...threads])].sort());
  }

  private activeThreads(except?: string) {
    return new Set(this.list('articles', true).filter(entry => entry.key !== except).map(({ data }) => data.commentThread ?? data.slug));
  }

  checkRevision(kind: Kind, key: string, baseRevision?: string) {
    if (baseRevision === undefined) return;
    const disk = new ContentStore(this.root).get(kind, key);
    if (disk?.revision !== baseRevision) throw new StudioError(409, '文件已在外部修改', 'revision_conflict');
  }

  save<K extends Kind>(kind: K, key: string, input: z.infer<typeof saveSchema>, moves?: z.infer<typeof categoryMoves>, frontmatter?: Bilingual): Entry<K> {
    const [file] = this.files(kind, key);
    this.checkRevision(kind, key, input.baseRevision);
    if (collections.some(collection => collection === kind) && !existsSync(this.path(file))) identifier.parse(key);
    const writing = isWritingCollection(kind);
    const data = schemas[kind].parse(writing && input.data && typeof input.data === 'object' ? { ...input.data, id: key } : input.data);
    if (data && 'id' in data && data.id !== key && data.id !== (this.get(kind, key)?.data as { id?: string } | undefined)?.id) {
      throw new StudioError(400, '新条目的标识须与文件名一致');
    }
    if (kind === 'articles') {
      const existing = this.getValid('articles', key)?.data;
      const slug = articleSchema.parse(data).slug;
      const active = this.activeThreads(key);
      if (existing && active.has(existing.commentThread ?? existing.slug)) throw new StudioError(409, '文章讨论标识重复');
      const occupied = active.has(slug) || this.retiredThreads().has(slug) || this.trash().some(entry =>
        entry.kind === 'articles' && this.trashThread(entry.id, entry.key) === slug);
      const commentThread = existing ? existing.commentThread : occupied ? randomUUID() : undefined;
      Object.assign(data!, { commentThread });
    }
    if (kind === 'notes') {
      const note = data as Note;
      const frames = note.images;
      if (frames.length > 9 || frames.length > 1 && frames.some(frame => this.get('media', frame.mediaId)?.data.kind === 'video')) {
        throw new StudioError(400, '动态仅支持 1–9 张图片，或 1 段视频');
      }
    }
    if (kind === 'games' || kind === 'now') {
      const disk = new ContentStore(this.root);
      const validatePostId = (postId?: string, previous?: string) => {
        if (postId && postId !== previous && !disk.get('articles', postId)) throw new StudioError(404, '关联文章不存在');
      };
      if (kind === 'games') validatePostId((data as Game).postId, disk.get('games', key)?.data.postId);
      else {
        const previous = new Map(disk.get('now', key)?.data.map(item => [item.id, item.postId]));
        for (const item of data as NowItem[]) validatePostId(item.postId, previous.get(item.id));
      }
    }
    if (kind === 'games' && (data as Game).goty) {
      const game = data as Game;
      const previous = this.getValid('games', key)?.data;
      if ((!previous?.goty || game.year !== previous.year)
        && this.list('games', true).some(entry => entry.key !== key && entry.data.year === game.year && entry.data.goty)) {
        throw new StudioError(409, '这一年已有年度游戏。请先取消其中一款的年度标记。');
      }
    }
    if (kind === 'site') {
      const site = data as Site;
      const migration = categoryMoves.optional().parse(moves);
      const changes: { path: string; before: string; after: Record<string, unknown> }[] = [];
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
        for (const { path, before, after } of changes) this.writeText(path, writeBundleFile(after, 'zh', markdownBody(before), before));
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
      if (existsSync(this.path(file)) && data.slug !== key) throw new StudioError(400, '请使用重命名修改自定义链接');
      if (data.slug !== key && existsSync(this.path(contentPath(kind, data.slug)))) throw new StudioError(400, '自定义链接已被使用，请换一个');
    }
    if (isWritingCollection(kind) || isWritingPage(kind)) {
      const destination = isWritingCollection(kind) && data && 'slug' in data ? data.slug as string : key;
      const paths = this.files(kind, destination);
      const draft = isWritingCollection(kind) && data && 'status' in data && data.status === 'draft'
        && this.getValid(kind, destination)?.data.status === 'draft' ? `draft:${kind}/${destination}` : undefined;
      for (const locale of locales) {
        const path = paths[locales.indexOf(locale)];
        const previous = readText(this.path(path)) ?? '';
        const body = input.body?.[locale] ?? markdownBody(previous);
        const text = isWritingCollection(kind) ? writeBundleFile(data as Record<string, unknown>, locale, body, previous, frontmatter?.[locale])
          : splitMarkdown(body).frontmatter ? body : `${splitMarkdown(previous).frontmatter}${body}`;
        if (text || locale === 'zh' && (writing || input.body)) this.writeText(path, text, draft);
        else if (previous) this.removeFile(path, draft);
      }
      return this.get(kind, destination)!;
    }
    this.writeJson(file, data);
    return this.get(kind, key)!;
  }

  private mergedRedirects(redirects: Record<string, string>) {
    const before = readText(this.path('redirects.json'));
    const table = before === undefined ? {} : z.record(z.string(), z.string()).parse(JSON.parse(before.replace(/^\uFEFF/, '')));
    for (const [source, target] of Object.entries(table)) if (redirects[target]) table[source] = redirects[target];
    Object.assign(table, redirects);
    for (const from of Object.keys(table)) if (from === table[from]) delete table[from];
    return { file: 'redirects.json', value: table, before };
  }

  addRedirects(redirects: Record<string, string>) {
    if (!Object.keys(redirects).length) return;
    const { file, value } = this.mergedRedirects(redirects);
    this.writeJson(file, value);
  }

  rename(kind: 'articles' | 'gallery', key: string, slug: string, baseRevision?: string) {
    this.checkRevision(kind, key, baseRevision);
    const entry = this.get(kind, key);
    if (!entry) throw new StudioError(404, '内容不存在');
    if (key === slug) return entry;
    if (entry.kind === 'articles' && this.activeThreads(key).has(entry.data.commentThread ?? key)) throw new StudioError(409, '文章讨论标识重复');
    schemas[kind].parse({ ...entry.data, id: slug, slug });
    const from = contentPath(kind, key);
    const to = contentPath(kind, slug);
    const source = this.path(from);
    const target = this.path(to);
    if (existsSync(target)) throw new StudioError(400, '自定义链接已被使用，请换一个');
    const games = kind === 'articles' ? this.list('games').filter(game => game.data.postId === key) : [];
    const now = kind === 'articles' ? this.get('now', 'index')!.data : [];
    const route = kind === 'articles' ? 'writing' : 'gallery';
    const redirects = this.mergedRedirects(Object.fromEntries(['', '/en'].map(prefix => [`${prefix}/${route}/${key}/`, `${prefix}/${route}/${slug}/`])));
    const changes: { file: string; value: unknown; before: string | undefined }[] = [redirects, ...games.map(game => {
      const file = contentPath('games', game.key);
      return { file, before: readText(this.path(file)), value: { ...game.data, postId: slug } };
    })];
    if (now.some(item => item.postId === key)) {
      changes.push({ file: 'now.json', before: readText(this.path('now.json')), value: now.map(item => item.postId === key ? { ...item, postId: slug } : item) });
    }
    if (entry.kind === 'articles' && !entry.data.commentThread) {
      const file = this.files(kind, key)[0];
      const before = readText(this.path(file))!;
      changes.push({ file: this.files(kind, slug)[0], before, value: { ...entry.data, commentThread: key } });
    }
    renameSync(source, target);
    let written = 0;
    try {
      for (const { file, value } of changes) {
        if (file.endsWith('/index.md')) this.writeText(file, writeBundleFile(value as Record<string, unknown>, 'zh', markdownBody(readText(this.path(file))!), readText(this.path(file))));
        else this.writeJson(file, value);
        written++;
      }
    } catch (error) {
      for (const { file, before } of changes.slice(0, written).reverse()) {
        if (before === undefined) this.removeFile(file);
        else this.writeText(file, before);
      }
      renameSync(target, source);
      throw error;
    }
    this.invalidate(from);
    this.invalidate(to);
    this.recordWrite(from);
    this.recordWrite(to);
    for (const file of this.files(kind, slug)) this.recordWrite(file);
    return this.get(kind, slug)!;
  }

  remove(kind: Collection, key: string) {
    if (kind === 'articles') {
      const article = this.getValid(kind, key)?.data;
      if (article) this.reserveThreads([article.commentThread ?? article.slug]);
    }
    for (const path of this.files(kind, key)) this.removeFile(path);
    if (isWritingCollection(kind)) {
      const folder = this.path(contentPath(kind, key));
      if (existsSync(folder) && !readdirSync(folder).length) rmSync(folder, { recursive: true });
    }
  }

  trash() {
    return list(this.path('.cairn/trash')).filter(entry => entry.isDirectory()).map(({ name }) => ({
      id: name, ...(readJson(this.path(`.cairn/trash/${name}/entry.json`)) as {
        kind: 'articles' | 'gallery' | 'games' | 'notes'; key: string; label: string; mediaIds: string[]; deletedAt: string;
      }),
    }));
  }

  moveToTrash(kind: 'articles' | 'gallery' | 'games' | 'notes', key: string) {
    const entry = this.get(kind, key)!;
    if (entry.kind === 'articles') this.reserveThreads([entry.data.commentThread ?? entry.data.slug]);
    const original = contentPath(kind, key);
    const id = `${Date.now()}-${kind}-${key}`;
    const folder = this.path(`.cairn/trash/${id}`);
    const mediaIds = [...new Set([...this.references()].filter(([path]) => path === original || path.startsWith(`${original}/`))
      .flatMap(([, ids]) => [...ids]))];
    const text = 'title' in entry.data ? localize(entry.data.title, 'zh') : markdownSummary(localize(entry.data.text, 'zh'));
    const fallback = entry.kind === 'notes'
      ? entry.data.images.length
        ? this.get('media', entry.data.images[0].mediaId)?.data.kind === 'video' ? '视频动态' : '配图动态'
        : '无内容动态'
      : key;
    const label = [...text.replace(/\s+/g, ' ').trim()].slice(0, 160).join('').trimEnd() || fallback;
    mkdirSync(dirname(folder), { recursive: true });
    mkdirSync(folder);
    try {
      writeJson(join(folder, 'entry.json'), { kind, key, label, mediaIds, deletedAt: new Date().toISOString() });
      renameSync(this.path(original), join(folder, 'content'));
    } catch (error) {
      try { rmSync(folder, { recursive: true, force: true }); }
      finally { throw error; }
    }
    this.invalidate(original);
    this.recordWrite(original);
    for (const file of this.files(kind, key)) this.recordWrite(file);
  }

  restoreTrash(id: string) {
    const entry = this.trash().find(item => item.id === id);
    if (!entry) throw new StudioError(404, '回收站条目不存在');
    const original = contentPath(entry.kind, entry.key);
    if (existsSync(this.path(original))) throw new StudioError(409, '原位置已有同名条目，请先处理后恢复');
    if (entry.kind === 'articles' && this.activeThreads().has(this.trashThread(id, entry.key))) {
      throw new StudioError(409, '文章讨论标识已被使用，请先处理后恢复');
    }
    mkdirSync(this.path(entry.kind), { recursive: true });
    renameSync(this.path(`.cairn/trash/${id}/content`), this.path(original));
    rmSync(this.path(`.cairn/trash/${id}`), { recursive: true, force: true });
    this.invalidate(original);
    this.recordWrite(original);
    for (const file of this.files(entry.kind, entry.key)) this.recordWrite(file);
    return this.get(entry.kind, entry.key)!;
  }

  clearTrash() {
    this.reserveThreads(this.trash().filter(entry => entry.kind === 'articles').map(entry => this.trashThread(entry.id, entry.key)));
    rmSync(this.path('.cairn/trash'), { recursive: true, force: true });
    this.invalidateDerived();
  }

  reorder(kind: 'games' | 'gallery', keys: string[]) {
    const entries = this.list(kind).sort((a, b) => a.data.order - b.data.order
      || (kind === 'games' ? a.data.id.localeCompare(b.data.id) : a.key.localeCompare(b.key)));
    const byKey = new Map(entries.map(entry => [entry.key, entry]));
    const selected = new Set(keys);
    if (selected.size !== keys.length || keys.some(key => !byKey.has(key))) throw new StudioError(400, '排序条目已变化，请刷新');
    const first = byKey.get(keys[0]);
    const outsideGroup = (entry: typeof entries[number]) => entry.kind === 'games' && first?.kind === 'games'
      && (entry.data.year !== first.data.year || entry.data.playedAt !== first.data.playedAt);
    if (keys.some(key => outsideGroup(byKey.get(key)!))) throw new StudioError(400, '只能调整同日或同年未填日期的游戏');
    let index = 0;
    let nextOrder = 0;
    return entries.map(entry => {
      if (outsideGroup(entry)) return entry;
      const item = selected.has(entry.key) ? byKey.get(keys[index++])! : entry;
      const order = nextOrder++;
      if (item.data.order === order) return item;
      return this.save(kind, item.key, { data: { ...item.data, order } });
    });
  }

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
      else if (kind === '.cairn') label = '回收站';
      else label = '其他内容';
      locations.set(route ?? label, { route, label });
    }
    return [...locations.values()];
  }

  references(): Map<string, Set<string>> {
    return this.remember('references', () => this.scanReferences());
  }

  private scanReferences() {
    const sources = new Map<string, Set<string>>();
    const media = this.list('media').map(entry => entry.data);
    const byId = new Map(media.map(item => [item.id, item]));
    const byFile = new Map(media.map(item => [item.file, item]));
    const visit = (directory: string) => {
      for (const file of list(directory)) {
        if (file.name.startsWith('.') || file.name === 'node_modules' || (directory === this.root && file.name === 'assets')) continue;
        const path = join(directory, file.name);
        if (file.isDirectory()) { visit(path); continue; }
        if (!file.isFile() || !/\.(json|md)$/i.test(file.name)) continue;
        const dir = relative(this.root, directory).split(sep).join('/');
        const markdown = /\.md$/i.test(file.name);
        const data = markdown ? null : readJson(path);
        const note = dir === 'notes' && !markdown ? noteSchema.parse(data) : undefined;
        const { ids } = mediaReferences(note ? note.images : data,
          markdown ? [readText(path)!] : note ? Object.values(note.text).map(parseMarkdown) : [], dir, byId, byFile, process.platform === 'win32');
        if (ids.size) sources.set(relative(this.root, path).split(sep).join('/'), ids);
      }
    };
    visit(this.root);
    for (const entry of this.trash()) sources.set(`.cairn/trash/${entry.id}`, new Set(entry.mediaIds));
    return sources;
  }
}
