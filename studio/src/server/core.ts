import { existsSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, isAbsolute } from 'node:path';
import { visit } from 'unist-util-visit';
import { z } from 'zod';
import { artalkBaseUrl, homeCopyFields, operationId, parseMarkdown, sectionVisibility, sessionSchema, siteSchema, targetLabel, targetSchema, themeSchema, themeModes } from '@cairn/shared';
import { collections } from '../contracts.ts';
import type { Collection, Entry, MediaImportResult, Overview, PublishProgress, WorkspaceEvent } from '../contracts.ts';
import { homeFieldNames, setHomeField } from '../home-fields.ts';
import { assertInsideRoot, hash, StudioError, withEditLock } from './fs-utils.ts';
import { importMoerise, moeriseConfigured, moeriseNotes, translate } from './external.ts';
import { integrations, overviewStats, sitePulse, testIntegration } from './insights.ts';
import { obsidianVaultRoot, readSettings, saveSettings, settingsSchema } from './local-settings.ts';
import { cachedMediaPath, MediaLibrary, mediaFile, r2Client } from './media.ts';
import { importObsidian } from './obsidian.ts';
import type { ImportFile } from './obsidian.ts';
import { importNotePath, ObsidianMigration, portablePath, vaultFiles } from './migration.ts';
import { readPreferences, savePreferences } from './preferences.ts';
import { applyCandidate, CandidatePreview, discardCandidate, candidateFor, candidateInput, prepareCandidate, publicationLock, reviewCandidateDependencies } from './candidate.ts';
import { cloudVersion } from './cloudflare.ts';
import { firstPublicationSelection, publicationChanges, publicationStatus, snapshot } from './publication-state.ts';
import { appearance, saveAppearance } from './appearance.ts';
import { colorsFromHero, validateThemeFile } from './theme-colors.ts';
import { validationMessage } from './validation.ts';
import { Preview } from './preview.ts';
import { describeChange, validate } from './publish.ts';
import { publishLog } from './publish-log.ts';
import { ContentStore, kinds, revisionSchema, saveSchema } from './store.ts';
import { isExampleWorkspace } from './workspace.ts';

export function contentCounts(entries: Entry[]) {
  return {
    articles: entries.filter(entry => entry.kind === 'articles').length,
    games: entries.filter(entry => entry.kind === 'games').length,
    gallery: entries.filter(entry => entry.kind === 'gallery').length,
    notes: entries.filter(entry => entry.kind === 'notes').length,
    media: entries.filter(entry => entry.kind === 'media').length,
    now: entries.find((entry): entry is Entry<'now'> => entry.kind === 'now')?.data.length ?? 0,
    hasAbout: entries.some(entry => entry.kind === 'about' && Object.values(entry.body ?? {}).some(body => body.trim())),
    hasProjects: entries.some(entry => entry.kind === 'projects' && Object.values(entry.body ?? {}).some(body => body.trim())),
  };
}

function linkedWorks(store: ContentStore, entry: Entry) {
  const uses: string[] = [];
  if (entry.kind === 'games' || entry.kind === 'articles') {
    for (const item of store.get('now', 'index')?.data ?? []) {
      if ((entry.kind === 'games' ? item.gameId : item.postId) === entry.data.id) uses.push(`首页近况 ${item.id}`);
    }
    if (entry.kind === 'articles') {
      for (const { key, data } of store.list('games')) if (data.postId === entry.data.id) uses.push(`游戏 ${key}`);
    }
  }
  if (entry.kind === 'articles' || entry.kind === 'gallery') {
    const site = store.site();
    const base = new URL(site.url || 'http://cairn.local');
    const route = `/${entry.kind === 'articles' ? 'writing' : 'gallery'}/${entry.data.slug}`;
    const linksTo = (target: string) => {
      const url = URL.parse(target, base);
      return url?.origin === base.origin && url.pathname.replace(/^\/en\//, '/').replace(/\/$/, '') === route;
    };
    for (const link of [...site.social, ...site.footer]) if (linksTo(link.url)) uses.push('首页外链');
    for (const item of [...store.list('articles'), ...store.list('gallery'), store.get('about', 'index'), store.get('projects', 'index')]) {
      if (!item || (item.kind === entry.kind && item.key === entry.key)) continue;
      if (Object.values(item.body ?? {}).some(body => {
        let found = false;
        visit(parseMarkdown(body), ['link', 'definition'], node => { if ((node.type === 'link' || node.type === 'definition') && linksTo(node.url)) found = true; });
        return found;
      })) uses.push(`${item.kind}/${item.key}`);
    }
  }
  return uses;
}

function health(store: ContentStore) {
  const issues: string[] = [];
  let entries: Entry[] | undefined;
  for (const check of [() => { entries = validate(store).entries; }, () => validateThemeFile(store.root)]) {
    try { check(); } catch (error) { issues.push(...(validationMessage(error, store.root) ?? (error as Error).message).split('\n').filter(Boolean)); }
  }
  return { issues, entries };
}

function publishPlan(store: ContentStore) {
  const { issues } = health(store);
  const publication = publicationStatus(store);
  try {
    const changes = publicationChanges(store, publication.last?.store).map(({ before, after, ...change }) => change);
    return { publication: publication.state, pendingCount: changes.length, changes, issues };
  } catch (error) {
    issues.push(validationMessage(error, store.root) ?? (error as Error).message);
    return { publication: publication.state, pendingCount: 0, changes: [], issues: [...new Set(issues)] };
  }
}

function siteStatus(store: ContentStore) {
  const site = store.site();
  const { issues, entries } = health(store);
  const publication = publicationStatus(store);
  let pendingCount = 0;
  try { pendingCount = publicationChanges(store, publication.last?.store).length; }
  catch (error) { issues.push(validationMessage(error, store.root) ?? (error as Error).message); }
  let obsidianBound = false;
  try { obsidianBound = Boolean(readSettings(store.root).obsidianDirectory); }
  catch (error) { issues.push(validationMessage(error, store.root) ?? (error as Error).message); }
  const counts = contentCounts(entries ?? [...collections.flatMap(kind => store.list(kind, true)),
    ...(['now', 'about', 'projects'] as const).flatMap(kind => {
      try { return [store.get(kind, 'index')!]; } catch { return []; }
    })]);
  return { id: hash(store.root), name: site.name, bilingual: site.bilingual, url: site.url || null,
    publication: publication.state, counts, pendingCount, issues: [...new Set(issues)], obsidianBound, example: isExampleWorkspace(store.root) };
}

function studioKeyForRoute(store: ContentStore, route?: string) {
  const match = route?.match(/^\/?(?:en\/)?(writing|gallery)\/([^/]+)/);
  if (!match || match[1] === 'gallery' && match[2] === 'all') return undefined;
  return store.list(match[1] === 'writing' ? 'articles' : 'gallery', true).find(entry => entry.data.slug === match[2])?.key;
}


export type CoreOptions = {
  ffmpeg: boolean;
  configuredDirectory?: boolean;
  fetcher?: typeof fetch;
  makeR2?: typeof r2Client;
  deploy?: Parameters<typeof applyCandidate>[4];
  changed?: (store: ContentStore, change: Omit<WorkspaceEvent, 'workspaceId' | 'at' | 'version'>) => void;
};

export class CairnCore {
  readonly store: ContentStore;
  readonly workspaceId: string;
  readonly library: MediaLibrary;
  readonly preview = new Preview();
  readonly visitor = new CandidatePreview();
  readonly sessions = new Set<string>();
  readonly usingExampleContent: boolean;
  private migration?: ObsidianMigration;
  private publication?: { progress: PublishProgress; result?: ReturnType<typeof applyCandidate> };
  private readonly options: CoreOptions;
  private readonly fetcher: typeof fetch;

  constructor(directory: string, options: CoreOptions = { ffmpeg: false }) {
    this.store = new ContentStore(directory);
    this.workspaceId = hash(this.store.root);
    this.library = new MediaLibrary(this.store, options.ffmpeg, undefined, options.makeR2);
    this.usingExampleContent = !options.configuredDirectory && isExampleWorkspace(this.store.root);
    this.options = options;
    this.fetcher = options.fetcher ?? fetch;
  }

  async close() { await this.preview.stop(); await this.visitor.stop(); }

  private async notifyChange(kind: WorkspaceEvent['kind'] = 'workspace', key?: string, revision?: string) {
    this.store.invalidateDerived();
    this.options.changed?.(this.store, { kind, key, revision, source: 'studio' });
    if (kind !== 'preferences') await this.preview.notifyContentChanged();
  }

  status() { return siteStatus(this.store); }
  validate() { validate(this.store); validateThemeFile(this.store.root); return { valid: true }; }
  settings() { return readSettings(this.store.root); }
  get publishProgress() { return this.publication?.progress; }

  overview(): Overview {
    const { store, workspaceId, usingExampleContent } = this;
    const { ffmpeg } = this.options;
    const id = workspaceId;
    const example = usingExampleContent;
    if (!existsSync(store.path('site.json'))) {
      return {
        contentDirectory: store.root, workspaceId: id, usingExampleContent: example, siteMissing: true,
        bilingual: true, counts: { articles: 0, gallery: 0, games: 0, notes: 0, media: 0 },
        words: 0, missingEnglish: 0, months: [], issues: [], pending: [], recent: [],
        mediaSummary: { total: 0, r2Published: 0, r2Pending: 0, local: 0 },
        services: { umamiMode: 'disabled' },
        ffmpeg, r2: false, moerise: false, translation: false,
      };
    }
    const publicationState = publicationStatus(store);
    return { ...store.remember(`overview:${publicationState.state}:${publicationState.last?.receipt.id ?? ''}`, overviewContent), previewUrl: this.preview.url, activePublish: this.publishProgress };

    function overviewContent() {
      const issues: string[] = [];
      let publication: ReturnType<typeof validate> | undefined;
      try { publication = validate(store); } catch (error) { issues.push(...(validationMessage(error, store.root) ?? (error as Error).message).split('\n').filter(Boolean)); }
      const read = <T>(load: () => T, fallback: T) => { try { return load(); } catch (error) { if (!issues.length) throw error; return fallback; } };
      const entries = publication?.entries.filter((entry): entry is Entry<Collection> => collections.some(kind => kind === entry.kind))
        ?? collections.flatMap(kind => read(() => store.list(kind), []));
      const changes = read(() => publicationChanges(store, publicationState.last?.store), []);
      const pending = publicationState.state === 'live' ? changes.map(change => ({ kind: change.kind === 'theme' ? 'site' as const : change.kind === 'now-order' ? 'now' as const : change.kind,
        key: `${change.id}${change.part ? `/${change.part}` : ''}`, label: change.label, draft: !!change.draft, deleted: change.action === 'remove' })) : [];
      let config: ReturnType<typeof readSettings> = {};
      try { config = readSettings(store.root); } catch (error) { issues.push(validationMessage(error, store.root) ?? (error as Error).message); }
      const siteEntry = read(() => store.get('site', 'index'), undefined);
      const site = siteEntry?.data;
      const aboutEntry = read(() => store.get('about', 'index'), undefined);
      const projectsEntry = read(() => store.get('projects', 'index'), undefined);
      const nowEntry = read(() => store.get('now', 'index'), undefined);
      const counts = contentCounts([...entries, ...[aboutEntry, projectsEntry, nowEntry].filter(entry => entry !== undefined)]);
      const mediaSummary = { total: 0, r2Published: 0, r2Pending: 0, local: 0 };
      for (const { kind, data } of entries) {
        if (kind !== 'media') continue;
        mediaSummary.total++;
        if (data.objectKey && data.status === 'published') mediaSummary.r2Published++;
        else if (config.r2 && 'file' in data && publication?.draftMedia.has(data.id)) mediaSummary.r2Pending++;
        else mediaSummary.local++;
      }
      const albumDates = new Map<string, string>();
      const recent: Overview['recent'] = [];
      for (const entry of [...entries, aboutEntry, projectsEntry, nowEntry]) {
        if (!entry || entry.kind === 'media' || (!entry.saved || (entry.kind === 'now' && !entry.data.length) || ((entry.kind === 'about' || entry.kind === 'projects') && !Object.values(entry.body ?? {}).some(body => body.trim())))) continue;
        const { kind, key, label, draft } = describeChange(entry);
        const files = store.files(kind, key);
        if (kind === 'now') files.push('site.json');
        const updatedAt = Math.max(...files.map(file => statSync(store.path(file), { throwIfNoEntry: false })?.mtimeMs ?? 0));
        if (kind === 'gallery') albumDates.set(key, new Date(updatedAt).toISOString());
        const onlineStore = publicationState.state === 'live' ? publicationState.last?.store : undefined;
        const isOnline = !!onlineStore && (
          kind === 'now' ? (onlineStore.get('now', 'index')?.data.length ?? 0) > 0
            : (kind === 'about' || kind === 'projects') ? Object.values(onlineStore.get(kind, 'index')?.body ?? {}).some(b => b.trim().length > 0)
              : !!onlineStore.get(kind, key)
        );
        const status: 'draft' | 'local' | 'published' = draft ? 'draft' : isOnline ? 'published' : 'local';
        recent.push({ kind, key, label: kind === 'now' ? '首页近况' : label, status, updatedAt });
      }
      recent.sort((a, b) => b.updatedAt - a.updatedAt);

      const hasLocalizedText = (value?: Partial<Record<'zh' | 'en', string>>) =>
        !!(value?.zh?.trim() || value?.en?.trim());
      const profileReady = !!(
        site && (
          hasLocalizedText(site.greeting)
          || hasLocalizedText(site.description)
          || hasLocalizedText(site.author)
          || !!site.email?.trim()
          || site.social.length > 0
          || !!site.avatarMediaId
          || !!site.hero?.light?.mediaId
          || !!site.hero?.dark?.mediaId
        )
      );
      const hasContent = (
        counts.articles > 0
        || counts.games > 0
        || counts.gallery > 0
        || counts.notes > 0
        || (nowEntry?.data.some(item => hasLocalizedText(item.text)) ?? false)
        || (aboutEntry ? Object.values(aboutEntry.body ?? {}).some(body => body.trim().length > 0) : false)
        || (projectsEntry ? Object.values(projectsEntry.body ?? {}).some(body => body.trim().length > 0) : false)
      );

      const umami = site?.umami;
      const artalk = site?.artalk?.server && artalkBaseUrl(site.artalk.server);
      const services = {
        artalkUrl: artalk ? config.dashboards?.artalk ?? artalk : undefined,
        artalkSite: artalk ? site.artalk?.site ?? site.name : undefined,
        umamiMode: umami?.mode ?? 'disabled',
        umamiUrl: umami && umami.mode !== 'disabled' ? config.dashboards?.umami ??
          (umami.mode === 'cloud' ? 'https://cloud.umami.is/' : new URL(umami.scriptUrl).origin) : undefined,
        r2Bucket: config.r2?.bucket,
        r2DashboardUrl: config.r2 ? config.dashboards?.r2 ?? 'https://dash.cloudflare.com/' : undefined,
      };
      return { contentDirectory: store.root, workspaceId: id, usingExampleContent: example, siteName: site?.name, siteUrl: site?.url, avatarMediaId: site?.avatarMediaId,
        profileReady, hasContent,
        bilingual: site?.bilingual ?? true, mediaSummary, recent: recent.slice(0, 5), services,
        counts, ...overviewStats(entries, albumDates), issues, sections: site?.sections, pending,
        publication: { state: publicationState.state, last: publicationState.last?.receipt, changes: changes.map(({ before, after, ...change }) => change) },
        ffmpeg, r2: !!config.r2, moerise: moeriseConfigured(config.moerise), translation: !!config.translation };
    }
  }

  pulse() {
    return sitePulse(this.store.site(), this.settings(), this.fetcher);
  }

  list(kindValue: string) {
    const { store } = this;
    const kind = z.enum(collections).parse(kindValue);
    if (kind !== 'media') return store.list(kind);
    return store.list('media').map(entry => {
      const metadata = store.path(store.files('media', entry.key)[0]);
      const asset = 'file' in entry.data ? statSync(mediaFile(store, entry.data.file), { throwIfNoEntry: false }) : undefined;
      return { ...entry, updatedAt: Math.max(statSync(metadata).mtimeMs, asset?.mtimeMs ?? 0) };
    });
  }

  get(kindValue: string, key: string) {
    const { store } = this;
    const result = store.get(kinds.parse(kindValue), key);
    if (!result) throw new StudioError(404, '内容不存在');
    return result;
  }

  readTarget(input: unknown) {
    const target = targetSchema.parse(input);
    let value;
    if (target.kind === 'theme') value = this.appearance();
    else if (target.kind === 'articles') {
      const article = this.store.get('articles', target.id);
      if (!article) throw new StudioError(404, '文章不存在');
      value = article.data[target.field]?.[target.locale] ?? '';
    } else {
      const site = this.store.site();
      const copy = homeCopyFields.find(field => field === target.field);
      const text = copy ? site.copy?.[copy] : site[target.field as 'author' | 'greeting' | 'description'];
      value = text?.[target.locale] ?? '';
    }
    return { target, label: targetLabel(target), value };
  }

  async save(kindValue: string, key: string, body: unknown) {
    const { store } = this;
    const kind = kinds.exclude(['media']).parse(kindValue);
    const input = saveSchema.parse(body);
    const saved = withEditLock(store.root, () => store.save(kind, key, input));
    await this.notifyChange(kind, key, saved.revision);
    return saved;
  }

  async saveHome(body: unknown) {
    const { store } = this;
    const { changes, baseRevision } = z.strictObject({
      changes: z.array(z.strictObject({ field: z.enum(homeFieldNames), value: z.json() })), baseRevision: revisionSchema.optional(),
    }).parse(body);
    const saved = withEditLock(store.root, () => {
      store.checkRevision('site', 'index', baseRevision);
      const site = new ContentStore(store.root).site();
      for (const { field, value } of changes) setHomeField(site, field, value);
      return store.save('site', 'index', { data: site });
    });
    await this.notifyChange('site', 'index', saved.revision);
    return saved;
  }

  async delete(kindValue: string, key: string, body?: unknown) {
    const { store, library } = this;
    const kind = z.enum(collections).parse(kindValue);
    if (kind === 'media') {
      const { referencesRemovedOnline } = z.object({ referencesRemovedOnline: z.boolean().optional() }).parse(body ?? {});
      await library.remove(key, this.settings().r2, referencesRemovedOnline);
    } else withEditLock(store.root, () => {
      const entry = store.get(kind, key);
      if (!entry) throw new StudioError(404, '找不到内容');
      const references = linkedWorks(store, entry);
      if (references.length) throw new StudioError(409, `仍被这些位置引用，请先处理引用：${references.join('、')}`);
      store.remove(kind, key);
    });
    await this.notifyChange(kind, key);
    return { removed: true };
  }

  async reorder(kindValue: string, body: unknown) {
    const { store } = this;
    const kind = z.enum(['games', 'gallery']).parse(kindValue);
    const result = withEditLock(store.root, () => store.reorder(kind, z.array(z.string()).min(2).parse(body)));
    await this.notifyChange(kind);
    return result;
  }

  mediaFile(id: string, poster: boolean) {
    const entry = this.store.get('media', id) ?? this.store.list('media').find(entry => entry.data.id === id);
    if (!entry) throw new StudioError(404, '媒体不存在');
    if (poster && entry.data.kind === 'video') return { url: `/api/media/${encodeURIComponent(entry.data.posterMediaId)}/file` };
    if ('url' in entry.data) {
      const cache = entry.data.objectKey && cachedMediaPath(this.store, entry.data.id, entry.data.objectKey);
      return cache && existsSync(cache) ? { file: cache } : { url: entry.data.url };
    }
    const file = mediaFile(this.store, entry.data.file);
    if (!existsSync(file)) throw new StudioError(404, '媒体文件不存在');
    return { file };
  }

  referencedMedia() {
    return [...new Set([...this.library.references().values()].flatMap(ids => [...ids]))];
  }

  mediaLocations(id: string) {
    return this.store.mediaReferenceLocations(id, this.library.references());
  }

  async removeLocalMedia(body: unknown) {
    const { library } = this;
    const ids = z.array(z.string()).min(1).parse(body);
    const target = library;
    const result = await withEditLock(target.store.root, () => target.removeBatch(ids));
    await this.notifyChange('media', undefined);
    return result;
  }

  remoteMedia() {
    return this.library.remoteItems();
  }

  deleteRemoteMedia(body: unknown) {
    const { store, library } = this;
    const { objectKey } = z.object({ objectKey: z.string(), confirmed: z.literal(true) }).parse(body);
    if (publicationLock(store)) throw new StudioError(409, '请等访客版处理完成后再清理 R2');
    return library.removeRemote(objectKey, this.settings().r2);
  }

  mediaReferences(id: string) {
    return this.store.mediaReferences(id);
  }

  importMediaFile(body: unknown) {
    const { path } = z.object({ path: z.string().min(1) }).parse(body);
    const relative = path.replaceAll('\\', '/');
    if (!isAbsolute(path) && !portablePath(relative)) throw new StudioError(400, '请提供完整文件路径或已绑定库内的相对路径');
    const root = isAbsolute(path) ? undefined : obsidianVaultRoot(this.settings().obsidianDirectory ?? '');
    const file = root ? assertInsideRoot(root, relative) : path;
    const info = statSync(file, { throwIfNoEntry: false });
    if (!info?.isFile()) throw new StudioError(404, '找不到指定媒体文件');
    if (info.size > 256 * 1024 * 1024) throw new StudioError(400, '文件超过 256 MB');
    const real = root ? assertInsideRoot(root, realpathSync(file)) : file;
    return this.importMedia([{ name: basename(file), bytes: async () => readFileSync(real) }]);
  }

  async importMedia(files: AsyncIterable<{ name: string; bytes(): Promise<Buffer> }> | Iterable<{ name: string; bytes(): Promise<Buffer> }>) {
    const { store, library } = this;
    const r2 = this.settings().r2;
    const result: MediaImportResult = { imported: [], failed: [] };
    for await (const file of files) {
      const { name } = file;
      try {
        const bytes = await file.bytes();
        result.imported.push({ name, entry: await withEditLock(store.root, () => library.import(bytes, name, r2)) });
      } catch (error) {
        const message = error instanceof StudioError ? error.message : validationMessage(error, store.root) ?? '无法导入文件';
        result.failed.push({ name, message });
      }
    }
    if (!result.imported.length && !result.failed.length) throw new StudioError(400, '请选择文件');
    if (result.imported.length) await this.notifyChange('media');
    return result;
  }

  async importObsidian(files: ImportFile[]) {
    const { store, library } = this;
    const result = await withEditLock(store.root, () => importObsidian(files, library, this.settings()));
    await this.notifyChange('articles');
    return result;
  }

  notePaths() {
    return [...vaultFiles(obsidianVaultRoot(this.settings().obsidianDirectory ?? '')).keys()].filter(importNotePath).sort();
  }

  scanNotes(body: unknown, files?: ImportFile[], directory?: string) {
    const { paths } = z.object({ paths: z.array(z.string()).optional() }).parse(body ?? {});
    const input = files ? { files, paths: paths ?? files.map(file => file.name).filter(importNotePath), directoryUpload: paths !== undefined } :
      directory ? { directory, paths } : { paths };
    this.migration = new ObsidianMigration(this.library, this.settings(), input);
    return { id: this.migration.id, rows: this.migration.rows };
  }

  noteAttachments(query: unknown, files: ImportFile[]) {
    const { id, path, reference } = z.object({ id: operationId, path: z.string().optional(), reference: z.coerce.number().int().optional() }).parse(query);
    const batch = this.migration;
    if (batch?.id !== id) throw new StudioError(409, '导入清单已更新，请重新扫描');
    batch.addAttachments(files, path && reference !== undefined ? { path, reference } : undefined);
    return { id, rows: batch.rows };
  }

  noteImage(query: unknown) {
    const { id, path, reference } = z.object({ id: operationId, path: z.string(), reference: z.coerce.number().int() }).parse(query);
    if (this.migration?.id !== id) throw new StudioError(404, '导入清单已过期');
    const image = this.migration.readImage(path, reference);
    if (!image) throw new StudioError(404, '未找到预览图片');
    return image;
  }

  async applyNotes(body: unknown) {
    const { store } = this;
    const input = z.object({ id: operationId, rows: z.array(z.object({ path: z.string(), category: z.string().optional(), date: z.iso.date().optional(), slug: z.string().optional() })), redirects: z.boolean().optional(), acceptSuggestions: z.boolean().optional() }).parse(body);
    if (this.migration?.id !== input.id) throw new StudioError(409, '导入清单已更新，请重新扫描');
    const batch = this.migration;
    const target = store;
    const result = await withEditLock(target.root, () => batch.apply(input.rows, input.redirects, input.acceptSuggestions));
    await this.notifyChange('articles', undefined);
    return result;
  }

  closeNotes(body?: unknown) {
    const input = z.object({ id: operationId }).optional().parse(body);
    if (!input || this.migration?.id === input.id) this.migration = undefined;
    return { closed: true };
  }

  async assignArticleCategories(body: unknown) {
    const { store } = this;
    const { ids, category } = z.object({ ids: z.array(z.string()), category: z.string() }).parse(body);
    if (!store.site().articleCategories.some(item => item.id === category)) throw new StudioError(400, '请选择已有分类');
    withEditLock(store.root, () => {
      for (const id of ids) {
        const article = store.get('articles', id);
        if (article) store.save('articles', id, { data: { ...article.data, category } });
      }
    });
    await this.notifyChange('articles');
    return { count: ids.length };
  }

  moerise() {
    const { library, fetcher } = this;
    const config = this.settings().moerise;
    if (!config) throw new StudioError(400, '请先在设置中启用 Moerise');
    return moeriseNotes(config, library, fetcher);
  }

  async importMoerise(body: unknown) {
    const { library, fetcher } = this;
    const ids = z.array(z.string()).parse(body);
    const target = library;
    const config = this.settings();
    const result = await withEditLock(target.store.root, () => importMoerise(ids, config, target, fetcher));
    await this.notifyChange('notes', undefined);
    return result;
  }

  async translate(body: unknown) {
    const rules = this.preferences().rules.filter(rule => rule.partition === '翻译').map(rule => rule.text);
    return { text: await translate(z.string().trim().min(1).parse(body), this.settings().translation, this.fetcher, rules) };
  }

  preferences() {
    return readPreferences(this.store);
  }

  async savePreferences(body: unknown) {
    const { store } = this;
    if (this.usingExampleContent) throw new StudioError(403, '请先创建自己的站点');
    const { raw } = z.strictObject({ raw: z.string().max(20_000) }).parse(body);
    const result = withEditLock(store.root, () => savePreferences(store, raw));
    await this.notifyChange('preferences');
    return result;
  }

  saveSettings(body: unknown) {
    return saveSettings(this.store.root, body);
  }

  saveObsidianSetting(body: unknown) {
    const { store } = this;
    const { obsidianDirectory } = z.object({ obsidianDirectory: z.string().trim().optional() }).parse(body);
    return saveSettings(store.root, { ...this.settings(), obsidianDirectory: obsidianDirectory || undefined }, { verifyObsidian: true });
  }

  async saveSiteSettings(body: unknown) {
    const { store } = this;
    const patch = z.object({ name: z.unknown(), url: z.unknown(), bilingual: z.unknown(),
      showReadTime: z.unknown(), sections: z.record(z.string(), z.record(z.string(), z.unknown())).optional() }).partial().parse(body);
    const current = store.site();
    let mergedSections = current.sections;
    if (patch.sections) {
      const nextSections: Record<string, unknown> = { ...(current.sections ?? {}) };
      for (const [key, value] of Object.entries(patch.sections)) {
        const prev = (nextSections[key] && typeof nextSections[key] === 'object' ? nextSections[key] : {}) as Record<string, unknown>;
        const merged = { ...prev, ...value };
        if (merged.label === undefined) delete merged.label;
        nextSections[key] = merged;
      }
      mergedSections = nextSections as typeof current.sections;
    }
    const saved = store.save('site', 'index', { data: siteSchema.parse({ ...current, ...patch, ...(patch.sections ? { sections: mergedSections } : {}) }) });
    await this.notifyChange();
    return saved;
  }

  async saveServiceSettings(body: unknown) {
    const { store } = this;
    const input = z.object({ site: z.partialRecord(z.enum(['umami', 'artalk']), z.unknown()), local: z.record(z.string(), z.unknown()) }).parse(body);
    const assign = (base: object, changes: Record<string, unknown>) => Object.fromEntries(Object.entries({ ...base, ...changes }).filter(([, value]) => value !== null));
    const before = this.settings();
    const local = settingsSchema.parse(assign(before, { ...input.local, ...(input.local.dashboards ? { dashboards: assign(before.dashboards ?? {}, z.record(z.string(), z.unknown()).parse(input.local.dashboards)) } : {}) }));
    const site = siteSchema.parse(assign(store.site(), input.site));
    const result = { site: store.save('site', 'index', { data: site }), local: saveSettings(store.root, local) };
    await this.notifyChange();
    return result;
  }

  async saveAllSettings(body: unknown) {
    const { store } = this;
    const { site, local } = z.object({ site: saveSchema, local: settingsSchema }).parse(body);
    const result = withEditLock(store.root, () => {
      const path = store.path('site.json');
      const previous = existsSync(path) ? readFileSync(path) : undefined;
      const entry = store.save('site', 'index', site);
      try { return { site: entry, local: saveSettings(store.root, local) }; }
      catch (error) {
        if (previous) writeFileSync(path, previous);
        else rmSync(path, { force: true });
        throw error;
      }
    });
    await this.notifyChange('site', 'index', result.site.revision);
    return result;
  }

  async reassignCategories(body: unknown) {
    const { store } = this;
    const { site, moves, field } = z.object({ site: saveSchema, field: z.enum(['articleCategories', 'albumCategories']).optional(), moves: z.record(z.string(), z.record(z.string(), z.string())) }).parse(body);
    const saved = withEditLock(store.root, () => {
      if (!field) return store.save('site', 'index', site, moves);
      store.checkRevision('site', 'index', site.baseRevision);
      const current = new ContentStore(store.root).site();
      return store.save('site', 'index', { data: { ...current, [field]: siteSchema.parse(site.data)[field] } }, moves);
    });
    await this.notifyChange();
    return saved;
  }

  testIntegration(body: unknown) {
    const { fetcher, options } = this;
    const { service, config, umami } = z.object({ service: z.enum(integrations), config: settingsSchema,
      umami: siteSchema.shape.umami.optional() }).parse(body);
    return testIntegration(service, config, umami ?? { mode: 'disabled' }, fetcher, options.makeR2);
  }

  appearance() {
    return appearance(this.store);
  }

  async saveAppearance(body: unknown) {
    const { store } = this;
    const input = z.object({ theme: themeSchema, css: z.string().optional() }).parse(body);
    const current = appearance(store);
    const nextTheme = {
      ...input.theme,
      ...(input.css === undefined && input.theme.customCss === undefined && current.theme.customCss !== undefined
        ? { customCss: current.theme.customCss } : {}),
    };
    const saved = withEditLock(store.root, () => saveAppearance(store, { theme: nextTheme, css: input.css ?? current.css }));
    await this.notifyChange('theme');
    return saved;
  }

  async patchAppearance(body: unknown) {
    const { store } = this;
    const input = z.object({
      colors: themeSchema.shape.colors.nullable().optional(),
      typography: themeSchema.shape.typography.nullable().optional(),
      density: themeSchema.shape.density.nullable().optional(),
      customCss: themeSchema.shape.customCss.nullable().optional(),
      css: z.string().optional(),
    }).parse(body);
    const saved = withEditLock(store.root, () => {
      const current = appearance(store);
      const theme = { ...current.theme };
      for (const key of ['colors', 'typography', 'density', 'customCss'] as const) {
        if (input[key] === null) delete theme[key];
        else if (input[key] !== undefined) Object.assign(theme, { [key]: input[key] });
      }
      return saveAppearance(store, { theme, css: input.css ?? current.css });
    });
    await this.notifyChange('theme');
    return saved;
  }

  sampleColors(body: unknown) {
    const { store } = this;
    const { mode } = z.object({ mode: z.enum(themeModes) }).parse(body);
    const site = store.site();
    const id = (site.hero?.[mode] ?? site.hero?.[mode === 'light' ? 'dark' : 'light'])?.mediaId;
    const media = id && store.get('media', id)?.data;
    const file = media && ('file' in media ? mediaFile(store, media.file) : media.objectKey && cachedMediaPath(store, media.id, media.objectKey));
    if (!file || !existsSync(file)) throw new StudioError(400, '请先选择一张本地主图');
    return colorsFromHero(file, mode);
  }

  async publishPlan(body?: unknown) {
    if (body === undefined) return publishPlan(this.store);
    const workspace = this.library;
    const { worker, accountId } = z.object({ worker: candidateInput.shape.worker, accountId: candidateInput.shape.accountId }).parse(body);
    const base = snapshot(workspace.store, accountId, worker);
    const online = accountId && !this.options.deploy ? await cloudVersion(accountId, worker) : base?.receipt.versionId;
    const matches = base && online === base.receipt.versionId;
    const active = publicationStatus(workspace.store).last?.receipt;
    if (matches && active && active.accountId === accountId && active.worker === worker) {
      rmSync(workspace.store.path('.cairn/public/verify.json'), { force: true });
    }
    const changes = publicationChanges(workspace.store, matches ? base.store : undefined);
    const first = !matches && !online && publicationStatus(workspace.store).state === 'new';
    const working = workspace.store.site();
    const published = matches ? base.store.site() : siteSchema.parse({ name: working.name });
    const articleVisibility = (site: typeof working) => ({ bilingual: site.bilingual, writing: sectionVisibility(site, 'writing').public });
    return { last: matches ? base.receipt : undefined, replace: !!online && !matches, full: !matches && !first,
      initial: first ? firstPublicationSelection(workspace.store, changes) : [], changes,
      articleVisibility: { working: articleVisibility(working), published: articleVisibility(published) } };
  }

  publishDependencies(body: unknown) {
    return reviewCandidateDependencies(this.store, candidateInput.parse(body));
  }

  preparePublish(body: unknown, dryRun = false) {
    return prepareCandidate(this.store, this.visitor, candidateInput.parse(body), dryRun || this.options.deploy ? undefined : cloudVersion);
  }

  discardPublish(id: string) {
    return discardCandidate(this.store, this.visitor, id);
  }

  publishLog(id: string) {
    return publishLog(this.store, operationId.parse(id));
  }

  publish(body: unknown, onError: (error: unknown) => void, dryRun = false, confirm?: Parameters<typeof applyCandidate>[3]) {
    const { store, visitor, options } = this;
    const { id } = z.strictObject({ id: operationId }).parse(body);
    const existing = this.publication;
    if (existing?.result) {
      if (existing.progress.id === id) return existing.result;
      throw new StudioError(409, '这个站点正在发布，请等操作结束后再试');
    }
    const target = store;
    const candidate = candidateFor(target, id);
    const startedAt = Date.now();
    const job: NonNullable<typeof existing> = { progress: {
      id, worker: candidate.worker, stage: 'uploading', message: '正在准备发布', startedAt, updatedAt: startedAt,
    } };
    this.publication = job;
    function update(stage: PublishProgress['stage'], message: string, details: Partial<PublishProgress> = {}) {
      job.progress = { ...job.progress, ...details, stage, message, updatedAt: Date.now() };
    }
    job.result = applyCandidate(target, id, dryRun, confirm ?? (async summary => summary.id === id), options.deploy, options.makeR2, undefined, update)
      .then(result => {
        update('done', '发布完成', { url: result.url });
        void visitor.stop().catch(error => onError(error));
        void this.notifyChange().catch(error => onError(error));
        return result;
      })
      .catch(error => {
        update('failed', '发布失败', { error: (error as Error).message });
        throw error;
      })
      .finally(() => { job.result = undefined; });
    return job.result;
  }

  async openPreview(body?: unknown) {
    const input = z.strictObject({ session: sessionSchema.optional(), route: z.string().max(400).optional(), refresh: z.boolean().optional(),
      scrollY: z.number().optional(), entry: z.object({ kind: z.enum(['articles', 'gallery']), id: z.string() }).optional() }).parse(body ?? {});
    const base = await this.preview.start(this.store.root);
    if (!input.session) return { url: base };
    const { session } = input;
    this.sessions.add(session);
    const url = new URL(input.route ? `./${input.route.replace(/^\/+/, '')}` : '', base);
    if (input.entry) {
      const entry = this.store.getValid(input.entry.kind, input.entry.id);
      if (entry) url.pathname = `${url.pathname.replace(/\/+$/, '')}/${encodeURIComponent(entry.data.slug)}/`;
    }
    const params = new URLSearchParams({ 'cairn-session': session });
    if (input.scrollY) params.set('cairn-scroll', String(Math.round(input.scrollY)));
    url.hash = params.toString();
    if (input.refresh) await this.preview.notifyContentChanged();
    return { url: url.href, studioKey: studioKeyForRoute(this.store, url.pathname), siteId: this.workspaceId,
      session, viewState: this.preview.viewState(session) ?? null };
  }

  async stopPreview(session?: string) {
    if (session && [...this.sessions].some(id => id !== session)) throw new StudioError(409, '其他会话仍在使用预览');
    await this.preview.stop();
    return { stopped: true };
  }

  selection(session: string) {
    const viewState = this.preview.viewState(session) ?? null;
    return { ...this.preview.selection(session), viewState, studioKey: studioKeyForRoute(this.store, viewState?.route) };
  }

  endSession(session: string) {
    this.sessions.delete(session);
    this.preview.endSession(session);
    return { closed: true };
  }
}
