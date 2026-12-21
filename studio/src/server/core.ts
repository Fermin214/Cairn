import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, isAbsolute } from 'node:path';
import { z } from 'zod';
import { collections, gameSchema, mediaReferenceFile, operationId, siteSchema, themeModes } from '@cairn/shared';
import type { Site } from '@cairn/shared';
import { localMediaPath } from '@cairn/shared/node';
import { sessionSchema } from '@cairn/shared/operations';
import type { Entry, MediaImportResult, Overview, PublishProgress, WorkspaceEvent } from '../contracts.ts';
import { canonicalJson, homeFields, setHomeField } from '../home-fields.ts';
import { assertInsideRoot, hash, readText, StudioError, withEditLock } from './fs-utils.ts';
import { dismissedMoeriseIds, prepareMoerise, moeriseNotes, translate } from './external.ts';
import { integrations, sitePulse, testIntegration } from './insights.ts';
import { commentsSettingsPatch, commentsSettingsSchema, settingsSchema } from '../contracts.ts';
import { clientSettings, validateComments, moeriseConfigured, obsidianVaultRoot, readSettings, saveSettings } from './local-settings.ts';
import { MediaLibrary, mediaFile, r2Client, thumbnail } from './media.ts';
import type { ImportFile } from './migration.ts';
import { importNotePath, ObsidianMigration, portablePath, vaultFiles } from './migration.ts';
import { readPreferences, savePreferences } from './preferences.ts';
import { CommentsManagement } from './comments.ts';
import { CloudflareClient } from './cloudflare.ts';
import type { Connection } from './connection.ts';
import { appearance, colorsFromHero, saveAppearance, validateThemeFile } from './appearance.ts';
import { linkedWorkDetails, linkedWorks, overview, siteStatus } from './overview.ts';
import { readTarget, studioKeyForRoute } from './selection.ts';
import { validationMessage } from './validation.ts';
import { Preview } from './preview.ts';
import { executePublish, planPublish, preparePublish, publishInput, validate } from './publish.ts';
import { appearanceInput, batchItems, gameAddInput, gameUpdateInput, importSelection, mediaBatchItem, mediaFileInput, notePaths, nowAddInput,
  preferencesInput, publishTarget, renameInput, reorderInput, revisionSchema, saveSchema, siteUpdateInput } from './operation-inputs.ts';
import { publishLog } from './publish-log.ts';
import { ContentStore, contentPath, kinds } from './store.ts';
import { isExampleWorkspace } from './workspace-paths.ts';
import type { FfmpegState } from './ffmpeg.ts';

export type CoreOptions = {
  ffmpeg: boolean;
  ffmpegState?: FfmpegState;
  ffmpegReady?: Promise<boolean>;
  configuredDirectory?: boolean;
  localOwner?: Connection['owner'];
  fetcher?: typeof fetch;
  makeR2?: typeof r2Client;
  cloudflare?: CloudflareClient;
  build?: Parameters<typeof executePublish>[5];
  changed?: (store: ContentStore, change: Omit<WorkspaceEvent, 'workspaceId' | 'at' | 'version'>) => void;
};
type MediaSource = { name: string; bytes(): Promise<Buffer> };

export class CairnCore {
  readonly store: ContentStore;
  readonly workspaceId: string;
  readonly library: MediaLibrary;
  readonly preview: Preview;
  readonly cloudflare: CloudflareClient;
  readonly sessions = new Set<string>();
  readonly usingExampleContent: boolean;
  private migration?: ObsidianMigration;
  private publication?: PublishProgress;
  private publishing?: ReturnType<typeof executePublish>;
  private moeriseSyncing?: Promise<{ count: number; missing: string[] }>;
  private readonly options: CoreOptions;
  private readonly fetcher: typeof fetch;
  private ffmpegState: FfmpegState;

  constructor(directory: string, options: CoreOptions = { ffmpeg: false }) {
    this.store = new ContentStore(directory);
    this.workspaceId = hash(this.store.root);
    this.library = new MediaLibrary(this.store, options.ffmpeg, undefined, options.makeR2);
    this.library.ffmpegReady = options.ffmpegReady;
    this.preview = new Preview(options.localOwner === 'plugin' || options.localOwner === 'cli');
    this.usingExampleContent = !options.configuredDirectory && isExampleWorkspace(this.store.root);
    this.options = options;
    this.fetcher = options.fetcher ?? fetch;
    this.ffmpegState = options.ffmpegState ?? (options.ffmpeg ? 'available' : 'unavailable');
    this.library.ffmpegState = this.ffmpegState;
    this.cloudflare = options.cloudflare ?? new CloudflareClient(this.fetcher);
    this.cloudflare.enableCache();
  }

  async close() { await this.preview.stop(); }

  private async notifyChange(kind: WorkspaceEvent['kind'] = 'workspace', key?: string, revision?: string, originWindow?: string,
    canvas: 'reload' | 'copy' | 'theme' = kind === 'theme' ? 'theme' : 'reload') {
    this.options.changed?.(this.store, { kind, key, revision, source: 'studio', ...(originWindow && { originWindow }) });
    if (kind !== 'preferences') this.preview.notifyContentChanged(canvas);
  }

  status() { return siteStatus(this.store); }
  validate() { validate(this.store); validateThemeFile(this.store.root); return { valid: true }; }
  settings() { return readSettings(this.store.root); }
  comments() { return new CommentsManagement(this.store, this.cloudflare, this.fetcher); }
  get publishProgress() { return this.publication; }
  get isPublishing() { return !!this.publishing; }

  overview(): Overview {
    const { store, workspaceId, usingExampleContent } = this;
    return { ...overview(store, workspaceId, usingExampleContent, this.options.ffmpeg), ffmpegState: this.ffmpegState,
      previewUrl: this.preview.url, previewInstanceId: this.preview.instanceId, activePublish: this.publishProgress };
  }

  setFfmpegState(state: FfmpegState) {
    this.ffmpegState = state;
    this.options.ffmpeg = state === 'available';
    this.library.ffmpeg = state === 'available';
    this.library.ffmpegState = state;
  }

  pulse() {
    return sitePulse(this.store.site(), this.settings(), this.fetcher);
  }

  list(kindValue: string) {
    const { store } = this;
    const parsed = z.enum(collections).safeParse(kindValue);
    if (!parsed.success) throw new StudioError(400, `list 支持的 kind：${collections.join('、')}`);
    const kind = parsed.data;
    if (kind !== 'media') return store.list(kind);
    return store.list('media').map(entry => {
      const metadata = store.path(store.files('media', entry.key)[0]);
      const asset = statSync(mediaFile(store, entry.data.file), { throwIfNoEntry: false });
      return { ...entry, updatedAt: Math.max(statSync(metadata).mtimeMs, asset?.mtimeMs ?? 0) };
    });
  }

  get(kindValue: string, key: string) {
    const { store } = this;
    const parsed = kinds.safeParse(kindValue);
    if (!parsed.success) throw new StudioError(400, `get 支持的 kind：${kinds.options.join('、')}`);
    const result = store.get(parsed.data, key);
    if (!result) throw new StudioError(404, '内容不存在');
    return result;
  }

  readTarget(input: unknown) { return readTarget(this.store, input); }

  async save(kindValue: string, key: string, body: unknown, originWindow?: string) {
    const { store } = this;
    const kind = kinds.exclude(['media']).parse(kindValue);
    const input = saveSchema.parse(body);
    if (kind === 'site' && input.data && typeof input.data === 'object' &&
      ['ownerEmail', 'ownerProvider', 'ownerProviderUid', 'commentsSiteId', 'local'].some(field => Object.hasOwn(input.data as object, field))) {
      throw new StudioError(400, '站长身份仅可在工作台评论设置中修改');
    }
    const saved = await withEditLock(store.root, () => store.save(kind, key, input));
    const listWrite = kind === 'articles' || kind === 'gallery' || kind === 'games' || kind === 'notes';
    await this.notifyChange(kind === 'site' ? 'workspace' : kind, saved.key, saved.revision, listWrite ? originWindow : undefined);
    return saved;
  }

  async rename(kindValue: string, key: string, body: unknown) {
    const kind = z.enum(['articles', 'gallery']).parse(kindValue);
    const { slug, baseRevision } = renameInput.parse(body);
    const saved = await withEditLock(this.store.root, () => this.store.rename(kind, key, slug, baseRevision));
    await this.notifyChange('workspace');
    return saved;
  }

  private patchSite(allowedPatch: (current: Site) => Site, baseRevision?: string, moves?: Parameters<ContentStore['save']>[3]) {
    const { store } = this;
    store.checkRevision('site', 'index', baseRevision);
    const data = allowedPatch(new ContentStore(store.root).site());
    return store.save('site', 'index', { data }, moves);
  }

  async updateSite(body: unknown) {
    if (this.usingExampleContent) throw new StudioError(403, '请先建立自己的站点');
    const { store } = this;
    const input = siteUpdateInput.parse(body);
    const { changes, baseRevision } = 'changes' in input ? input : { changes: input };
    const { author, copy, greeting, description, sections, ...fields } = changes;
    const saved = await withEditLock(store.root, () => this.patchSite(current => {
      const merge = (before?: typeof current.description, patch?: typeof description) => patch === null ? {}
        : Object.fromEntries(Object.entries({ ...before, ...patch }).filter(([, value]) => value !== null));
      const nextCopy = { ...current.copy };
      for (const key of Object.keys(copy ?? {}) as (keyof typeof nextCopy)[]) {
        const text = merge(nextCopy[key] ?? {}, copy?.[key]);
        if (text.zh || text.en) nextCopy[key] = text;
        else delete nextCopy[key];
      }
      const nextSections = { ...current.sections };
      for (const [key, patch] of Object.entries(sections ?? {})) {
        if (patch === null) {
          delete nextSections[key as keyof typeof nextSections];
          continue;
        }
        if (!patch) continue;
        const previous = current.sections?.[key as keyof typeof current.sections];
        const next = { enabled: previous?.enabled ?? true, ...previous, ...patch };
        if ('label' in patch) {
          const label = merge(previous?.label, patch.label);
          if (label.zh || label.en) next.label = label;
          else delete next.label;
        }
        if ('title' in patch) {
          const title = merge(previous?.title, patch.title);
          if (title.zh || title.en) next.title = title;
          else delete next.title;
        }
        nextSections[key as keyof typeof nextSections] = next as never;
      }
      return {
        ...current,
        ...Object.fromEntries(Object.entries(fields).map(([key, value]) => [key, value ?? undefined])),
        author: merge(current.author, author),
        greeting: merge(current.greeting, greeting),
        ...(sections === null ? { sections: undefined } : sections !== undefined && { sections: Object.keys(nextSections).length ? nextSections : undefined }),
        ...(copy !== undefined && { copy: copy === null ? undefined : nextCopy }),
        ...(description !== undefined && { description: merge(current.description, description) }),
      };
    }, baseRevision));
    const copyOnly = Object.keys(fields).length === 0 && sections !== null && Object.entries(sections ?? {}).every(([, patch]) =>
      patch && Object.keys(patch).every(field => field === 'title')) && copy !== null;
    await this.notifyChange('site', 'index', saved.revision, undefined, copyOnly ? 'copy' : 'reload');
    return saved;
  }

  async saveHome(body: unknown) {
    const { store } = this;
    const { changes, baseRevision } = z.strictObject({
      changes: z.array(z.strictObject({ field: z.enum(homeFields), value: z.json() })), baseRevision: revisionSchema.optional(),
    }).parse(body);
    const saved = await withEditLock(store.root, () => this.patchSite(site => {
      for (const { field, value } of changes) setHomeField(site, field, value);
      return site;
    }, baseRevision));
    const copyOnly = changes.every(({ field }) => /^(?:author|greeting|description|copy|sections\.[^.]+\.title\.)/.test(field));
    await this.notifyChange('site', 'index', saved.revision, undefined, copyOnly ? 'copy' : 'reload');
    return saved;
  }

  async addNow(body: unknown) {
    if (this.usingExampleContent) throw new StudioError(403, '请先建立自己的站点');
    const { store } = this;
    const { id, ...fields } = nowAddInput.parse(body);
    const result = await withEditLock(store.root, () => {
      const current = new ContentStore(store.root);
      const existing = current.get('now', 'index')!.data;
      const sameContent = ({ id: _id, ...item }: typeof existing[number]) => canonicalJson(item) === canonicalJson(fields);
      const key = id ?? `now-${hash(canonicalJson(fields)).slice(0, 24)}`;
      const sameId = existing.find(item => item.id === key);
      if (sameId && !sameContent(sameId)) throw new StudioError(409, '这条近况的 ID 已在使用');
      const match = sameId ?? (!id ? existing.find(sameContent) : undefined);
      const idToReport = match?.id ?? key;
      if (!match) {
        if (fields.gameId && !current.get('games', fields.gameId)) throw new StudioError(404, '关联游戏不存在');
        store.save('now', 'index', { data: [...existing, { ...fields, id: key }] });
      }
      const visible = fields.status === 'published';
      const route = '/#nowSignalRow';
      return { id: idToReport, created: !match, visible, preview: { route, url: this.preview.url && new URL(route, this.preview.url).href } };
    });
    if (result.created) await this.notifyChange('now', result.id);
    return result;
  }

  async writeGames(action: 'add' | 'update', body: unknown) {
    if (this.usingExampleContent) throw new StudioError(403, '请先建立自己的站点');
    const { store } = this;
    const items = batchItems.parse(body);
    let changed = false;
    const results = await withEditLock(store.root, () => items.map((item, index) => {
      let id = typeof item === 'object' && item && 'id' in item && typeof item.id === 'string' ? item.id : undefined;
      try {
        const input = action === 'add' ? gameAddInput.parse(item) : gameUpdateInput.parse(item);
        id = input.id;
        store.invalidate(`games/${id}.json`);
        const entry = store.get('games', id);
        let data;
        let baseRevision;
        if ('changes' in input) {
          if (!entry) throw new StudioError(404, '游戏不存在，请先用 games add 新增');
          baseRevision = input.baseRevision;
          const { title, note, gotyQuote, ...fields } = input.changes;
          const merge = (before: typeof entry.data.note | undefined, patch: typeof note) =>
            Object.fromEntries(Object.entries({ ...before, ...patch }).filter(([, value]) => value != null));
          const quote = merge(entry.data.gotyQuote, gotyQuote ?? undefined);
          data = gameSchema.parse({ ...entry.data,
            ...Object.fromEntries(Object.entries(fields).map(([key, value]) => [key, value ?? undefined])),
            ...(fields.playedAt && fields.year === undefined ? { year: Number(fields.playedAt.slice(0, 4)) } : {}),
            title: merge(entry.data.title, title), note: merge(entry.data.note, note),
            gotyQuote: gotyQuote === null || !Object.keys(quote).length ? undefined : quote });
        } else data = input;
        if (entry && canonicalJson(entry.data) === canonicalJson(data)) return { index, id, status: 'skipped', revision: entry.revision };
        if (action === 'add' && entry) throw new StudioError(409, '游戏 ID 已在使用，请用 games update 更新');
        if (data.coverMediaId && data.coverMediaId !== entry?.data.coverMediaId) {
          const cover = store.get('media', data.coverMediaId)?.data;
          if (!cover || cover.kind === 'video') throw new StudioError(404, '关联封面图片不存在');
        }
        const saved = store.save('games', id, { data, baseRevision });
        changed = true;
        return { index, id, status: 'saved', revision: saved.revision };
      } catch (error) {
        return { index, id, status: error instanceof StudioError && error.statusCode === 409 ? 'conflict' : 'failed',
          message: validationMessage(error, store.root) ?? (error as Error).message };
      }
    }));
    if (changed) await this.notifyChange('games');
    return { results };
  }

  async delete(kindValue: string, key: string, originWindow?: string, unlink = false) {
    const { store } = this;
    const kind = z.enum(['articles', 'gallery', 'games', 'notes']).parse(kindValue);
    const changedKinds = new Set<WorkspaceEvent['kind']>([kind]);
    await withEditLock(store.root, () => {
      const entry = store.get(kind, key);
      if (!entry) throw new StudioError(404, '找不到内容');
      const details = linkedWorkDetails(store, entry);
      if (details.blocking.length || (details.unlinkable.length && !(unlink && kind === 'articles'))) {
        const references = linkedWorks(store, entry);
        throw new StudioError(409, `仍被这些位置引用，请先处理引用：${references.join('、')}`, 'referenced', details);
      }
      if (entry.kind === 'notes' && entry.data.sourceId) {
        const sourceIds = new Set(dismissedMoeriseIds(store));
        sourceIds.add(entry.data.sourceId);
        store.writeJson('.cairn/moerise-dismissed.json', { sourceIds: [...sourceIds] });
      }
      const changedFiles = new Map<string, string>();
      try {
        if (details.unlinkable.length) {
          const now = store.get('now', 'index');
          if (now?.data.some(item => item.postId === entry.data.id)) {
            const data = now.data.map(item => item.postId === entry.data.id ? { ...item, postId: undefined } : item);
            const file = contentPath('now', 'index');
            const previous = readText(store.path(file))!;
            store.save('now', 'index', { data, baseRevision: now.revision });
            changedFiles.set(file, previous);
            changedKinds.add('now');
          }
          for (const game of store.list('games')) if (game.data.postId === entry.data.id) {
            const file = contentPath('games', game.key);
            const previous = readText(store.path(file))!;
            store.save('games', game.key, { data: { ...game.data, postId: undefined }, baseRevision: game.revision });
            changedFiles.set(file, previous);
            changedKinds.add('games');
          }
        }
        store.moveToTrash(kind, key);
      } catch (error) {
        for (const [file, previous] of changedFiles) store.writeText(file, previous);
        throw error;
      }
    });
    for (const changedKind of changedKinds) await this.notifyChange(changedKind, changedKind === kind ? key : undefined, undefined,
      changedKind === kind ? originWindow : undefined);
    const unlinked = [...changedKinds].filter(changedKind => changedKind !== kind);
    return unlinked.length ? { removed: true, unlinked } : { removed: true };
  }

  async reorder(kindValue: string, body: unknown) {
    const { store } = this;
    const kind = z.enum(['games', 'gallery']).parse(kindValue);
    const result = await withEditLock(store.root, () => store.reorder(kind, reorderInput.parse(body)));
    await this.notifyChange(kind);
    return result;
  }

  trash() { return this.store.trash(); }

  async restoreTrash(id: string) {
    const { store } = this;
    const entry = await withEditLock(store.root, () => {
      const restored = store.restoreTrash(id);
      if (restored.kind === 'notes' && restored.data.sourceId) {
        store.writeJson('.cairn/moerise-dismissed.json', { sourceIds: dismissedMoeriseIds(store).filter(id => id !== restored.data.sourceId) });
      }
      return restored;
    });
    await this.notifyChange('workspace');
    return entry;
  }

  async clearTrash() {
    await withEditLock(this.store.root, () => this.store.clearTrash());
    await this.notifyChange('workspace');
    return { cleared: true };
  }

  async mediaFile(id: string, poster: boolean, thumb = false): Promise<{ file?: string; url?: string }> {
    const entry = this.store.get('media', id) ?? this.store.list('media').find(entry => entry.data.id === id);
    if (!entry) throw new StudioError(404, '媒体不存在');
    if (thumb && entry.data.posterMediaId) return this.mediaFile(entry.data.posterMediaId, false, true);
    if (poster && entry.data.posterMediaId) return { url: `/api/media/${encodeURIComponent(entry.data.posterMediaId)}/file` };
    const file = localMediaPath(this.store.root, entry.data);
    if (file) return { file: thumb ? await thumbnail(this.store, file, entry.data.id) : file };
    if (entry.data.url) return { url: entry.data.url };
    throw new StudioError(404, '媒体文件不存在');
  }

  async assetFile(file: string, poster: boolean, thumb = false): Promise<{ file?: string; url?: string }> {
    const byFile = this.store.mediaByFile();
    const name = mediaReferenceFile(`/assets/${encodeURIComponent(file)}`, undefined, byFile, process.platform === 'win32');
    if (!name) throw new StudioError(404, '媒体文件不存在');
    const item = byFile.get(name);
    if (item) return this.mediaFile(item.id, poster, thumb);
    const path = mediaFile(this.store, name);
    if (!statSync(path, { throwIfNoEntry: false })?.isFile()) throw new StudioError(404, '媒体文件不存在');
    return { file: thumb ? await thumbnail(this.store, path, name) : path };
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

  async deleteRemoteMedia(body: unknown) {
    const { library } = this;
    const { objectKey } = z.object({ objectKey: z.string(), confirmed: z.literal(true) }).parse(body);
    const result = await library.removeRemote(objectKey, this.settings().r2);
    await this.notifyChange('media');
    return result;
  }

  importMediaFile(body: unknown) {
    return this.importMedia([this.mediaSource(mediaFileInput.parse(body).path)]);
  }

  private mediaSource(path: string): MediaSource {
    const relative = path.replaceAll('\\', '/');
    if (!isAbsolute(path) && !portablePath(relative)) throw new StudioError(400, '请提供完整文件路径或已绑定库内的相对路径');
    const root = isAbsolute(path) ? undefined : obsidianVaultRoot(this.settings().obsidianDirectory ?? '');
    const file = root ? assertInsideRoot(root, relative) : path;
    const info = statSync(file, { throwIfNoEntry: false });
    if (!info?.isFile()) throw new StudioError(404, '找不到指定媒体文件');
    if (info.size > 256 * 1024 * 1024) throw new StudioError(400, '文件超过 256 MB');
    const real = root ? assertInsideRoot(root, realpathSync(file)) : file;
    return { name: basename(file), bytes: async () => readFileSync(real) };
  }

  private async saveMedia(file: MediaSource) {
    const { store, library } = this;
    const save = await library.prepareImport(await file.bytes(), file.name);
    let reused = false;
    const entry = await withEditLock(store.root, () => {
      store.invalidate('media');
      return save(() => { reused = true; });
    });
    return { entry, reused };
  }

  async importMedia(files: AsyncIterable<MediaSource> | Iterable<MediaSource>) {
    const result: MediaImportResult = { imported: [], failed: [] };
    let changed = false;
    for await (const file of files) {
      const { name } = file;
      const index = result.imported.length + result.failed.length;
      try {
        const { entry, reused } = await this.saveMedia(file);
        result.imported.push({ index, name, entry });
        changed ||= !reused;
      } catch (error) {
        const message = error instanceof StudioError ? error.message : validationMessage(error, this.store.root) ?? '无法导入文件';
        result.failed.push({ index, name, message });
      }
    }
    if (!result.imported.length && !result.failed.length) throw new StudioError(400, '请选择文件');
    if (changed) await this.notifyChange('media');
    return result;
  }

  async importMediaBatch(body: unknown) {
    if (this.usingExampleContent) throw new StudioError(403, '请先建立自己的站点');
    const items = batchItems.parse(body);
    const results = [];
    let changed = false;
    for (const [index, item] of items.entries()) {
      let path;
      try {
        const parsed = mediaBatchItem.parse(item);
        path = typeof parsed === 'string' ? parsed : parsed.path;
        const { entry, reused } = await this.saveMedia(this.mediaSource(path));
        changed ||= !reused;
        results.push({ index, path, status: reused ? 'skipped' : 'imported', id: entry.data.id });
      } catch (error) {
        results.push({ index, path, status: 'failed', message: validationMessage(error, this.store.root) ?? (error as Error).message });
      }
    }
    if (changed) await this.notifyChange('media');
    return { results };
  }

  notePaths() {
    return [...vaultFiles(obsidianVaultRoot(this.settings().obsidianDirectory ?? '')).keys()].filter(importNotePath).sort();
  }

  scanNotes(body: unknown, files?: ImportFile[], directory?: string) {
    const { paths, ambiguousNames } = z.object({ paths: notePaths.optional(), ambiguousNames: z.array(z.string()).optional() }).parse(body ?? {});
    const input = files ? { files, paths: paths ?? files.map(file => file.name).filter(importNotePath), directoryUpload: paths !== undefined, ambiguousNames } :
      directory ? { directory, paths } : { paths };
    this.migration = new ObsidianMigration(this.library, this.settings(), input);
    const { id, rows, missingPaths } = this.migration;
    return { id, rows, ...(missingPaths.length && { missingPaths }) };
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
    const input = importSelection.extend({ id: operationId, rows: importSelection.shape.rows.unwrap(), draft: z.boolean().optional() }).parse(body);
    if (this.migration?.id !== input.id) throw new StudioError(409, '导入清单已更新，请重新扫描');
    const batch = this.migration;
    const result = await batch.apply(input.rows, write => withEditLock(store.root, () => {
      store.invalidate('site.json');
      store.invalidate('articles');
      store.invalidate('media');
      return write();
    }), input.acceptSuggestions, input.draft);
    if (result.some(row => !row.error)) await this.notifyChange('workspace');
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
    await withEditLock(store.root, () => {
      for (const id of ids) {
        const article = store.get('articles', id);
        if (article) store.save('articles', id, { data: { ...article.data, category } });
      }
    });
    await this.notifyChange('workspace');
    return { count: ids.length };
  }

  moerise() {
    const { library, fetcher } = this;
    const config = this.settings().moerise;
    if (!config) throw new StudioError(400, '请先在设置中启用 Moerise');
    return moeriseNotes(config, library, fetcher);
  }

  async importMoerise(body: unknown) {
    return this.saveMoerise(z.array(z.string()).parse(body));
  }

  syncMoerise() {
    if (!moeriseConfigured(this.settings().moerise)) return Promise.resolve({ count: 0, missing: [] });
    return this.moeriseSyncing ??= this.saveMoerise().finally(() => { this.moeriseSyncing = undefined; });
  }

  private async saveMoerise(ids?: string[]) {
    const { library, fetcher } = this;
    const save = await prepareMoerise(ids, this.settings(), library, fetcher);
    const { store } = library;
    const result = await withEditLock(store.root, () => {
      store.invalidate('notes');
      store.invalidate('media');
      return save();
    });
    if (result.count > 0) await this.notifyChange('workspace');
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
    const { raw } = preferencesInput.parse(body);
    const result = await withEditLock(store.root, () => savePreferences(store, raw));
    await this.notifyChange('preferences');
    return result;
  }

  async saveObsidianSetting(body: unknown) {
    const { store } = this;
    const { obsidianDirectory } = z.object({ obsidianDirectory: z.string().trim().optional() }).parse(body);
    const result = await withEditLock(store.root, () =>
      saveSettings(store.root, { ...this.settings(), obsidianDirectory: obsidianDirectory || undefined }, { verifyObsidian: true }));
    await this.notifyChange();
    return clientSettings(result);
  }

  async saveSiteSettings(body: unknown) {
    const { store } = this;
    const { name, url, bilingual, showReadTime, showPhotoExif } = siteSchema.shape;
    const patch = z.strictObject({ name, url: url.unwrap(), bilingual: bilingual.unwrap(), showReadTime: showReadTime.unwrap(), showPhotoExif: showPhotoExif.unwrap() }).partial().parse(body);
    const saved = await withEditLock(store.root, () => this.patchSite(current => ({ ...current, ...patch })));
    await this.notifyChange();
    return saved;
  }

  async saveServiceSettings(body: unknown) {
    const { store } = this;
    const input = z.strictObject({
      site: z.strictObject({ comments: siteSchema.shape.comments.nullable(), umami: siteSchema.shape.umami.unwrap().nullable() }).partial(),
      local: z.strictObject({
        obsidianDirectory: settingsSchema.shape.obsidianDirectory.nullable(), r2: settingsSchema.shape.r2.nullable(),
        moerise: settingsSchema.shape.moerise.nullable(), translation: settingsSchema.shape.translation.nullable(),
        umamiToken: settingsSchema.shape.umamiToken.nullable(),
        comments: commentsSettingsPatch,
        dashboards: z.strictObject({ umami: z.string().nullable() }).partial(),
      }).partial(),
    }).parse(body);
    const assign = (base: object, changes: Record<string, unknown>) => Object.fromEntries(Object.entries({ ...base, ...changes }).filter(([, value]) => value !== null));
    const result = await withEditLock(store.root, () => {
      const before = readSettings(store.root);
      const { dashboards, comments, ...fields } = input.local;
      const commentSettings = comments && commentsSettingsSchema.parse(assign(before.comments ?? {}, {
        ...comments, commentsConfigVersion: (before.comments?.commentsConfigVersion ?? 0) + 1,
      }));
      const local = settingsSchema.parse(assign(before, { ...fields, ...(commentSettings && { comments: commentSettings }), ...(dashboards ? { dashboards: assign(before.dashboards ?? {}, dashboards) } : {}) }));
      validateComments(siteSchema.parse({ ...store.site(), ...Object.fromEntries(Object.entries(input.site).map(([key, value]) => [key, value ?? undefined])) }), local);
      const site = this.patchSite(current => ({ ...current, ...Object.fromEntries(Object.entries(input.site).map(([key, value]) => [key, value ?? undefined])) }));
      return { site, local: clientSettings(saveSettings(store.root, local)) };
    });
    await this.notifyChange();
    return result;
  }

  async reassignCategories(body: unknown) {
    const { store } = this;
    const { site, moves, field } = z.strictObject({ site: saveSchema.strict(), field: z.enum(['articleCategories', 'albumCategories']), moves: z.record(z.string(), z.record(z.string(), z.string())) }).parse(body);
    const saved = await withEditLock(store.root, () => this.patchSite(current => ({ ...current, [field]: siteSchema.parse(site.data)[field] }), site.baseRevision, moves));
    await this.notifyChange();
    return saved;
  }

  testIntegration(body: unknown) {
    const { fetcher, options } = this;
    const { service, config, umami } = z.object({ service: z.enum(integrations), config: z.record(z.string(), z.unknown()),
      umami: siteSchema.shape.umami.optional() }).parse(body);
    const local = settingsSchema.parse(service === 'umami' ? { umamiToken: config.umamiToken }
      : { [service]: { ...z.record(z.string(), z.unknown()).parse(config[service] ?? {}), enabled: false } });
    return testIntegration(service, local, umami ?? { enabled: false, mode: 'cloud' }, fetcher, options.makeR2);
  }

  appearance() {
    return appearance(this.store);
  }

  async patchAppearance(body: unknown) {
    const { store } = this;
    const input = appearanceInput.parse(body);
    const saved = await withEditLock(store.root, () => {
      const current = appearance(store);
      const theme = { ...current.theme };
      for (const key of ['colors', 'density', 'customCss'] as const) {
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
    const file = media && localMediaPath(store.root, media);
    if (!file || !existsSync(file)) throw new StudioError(400, '请先选择一张本地主图');
    return colorsFromHero(file, mode);
  }

  publishPlan(body?: unknown) {
    return planPublish(this.store, publishTarget.optional().parse(body));
  }

  preparePublish(body: unknown) {
    const target = publishTarget.parse(body);
    return preparePublish(this.store, target, this.cloudflare);
  }

  publishLog(id: string) {
    return publishLog(this.store, operationId.parse(id));
  }

  publish(body: unknown, onError: (error: unknown) => void = console.error) {
    if (this.usingExampleContent) throw new StudioError(403, '请先创建自己的站点');
    if (this.publishing) throw new StudioError(409, '这个站点正在发布，请等操作结束后再试');
    const input = publishInput.parse(body);
    this.publication = undefined;
    this.publishing = executePublish(this.library, input, this.cloudflare, progress => { this.publication = progress; },
      this.options.makeR2, this.options.build, this.fetcher)
      .then(result => {
        void this.notifyChange().catch(onError);
        return result;
      })
      .catch(error => {
        if (error instanceof StudioError && (error.code === 'publish_subdomain' || error.code === 'publish_backfill')) void this.notifyChange().catch(onError);
        throw error;
      })
      .finally(() => { this.publishing = undefined; this.cloudflare.invalidateAuth(); });
    return this.publishing;
  }

  async openPreview(body?: unknown, signal?: AbortSignal) {
    const input = z.strictObject({ session: sessionSchema.optional(), route: z.string().max(400).optional(), refresh: z.boolean().optional(),
      allowDraftRoute: z.string().max(400).optional(),
      scrollY: z.number().optional(), entry: z.object({ kind: z.enum(['articles', 'gallery']), id: z.string() }).optional() }).parse(body ?? {});
    if (input.refresh) this.store.invalidateDerived();
    const previous = this.preview.instanceId;
    const base = await this.preview.start(this.store);
    if (previous !== this.preview.instanceId) this.previewChanged();
    signal?.throwIfAborted();
    const previewInstanceId = this.preview.instanceId;
    const url = new URL(input.route ? `./${input.route.replace(/^\/+/, '')}` : '', base);
    if (input.entry) {
      const entry = this.store.getValid(input.entry.kind, input.entry.id);
      if (entry) url.pathname = `${url.pathname.replace(/\/+$/, '')}/${encodeURIComponent(entry.data.slug)}/`;
    }
    if (input.allowDraftRoute === url.pathname) url.searchParams.set('cairn-draft', url.pathname);
    if (input.refresh) this.preview.notifyContentChanged();
    if (!input.session) return { url: url.href, previewInstanceId };
    const { session } = input;
    this.sessions.add(session);
    const params = new URLSearchParams({ 'cairn-session': session });
    if (input.scrollY) params.set('cairn-scroll', String(Math.round(input.scrollY)));
    url.hash = params.toString();
    return { url: url.href, previewInstanceId, studioKey: studioKeyForRoute(this.store, url.pathname), siteId: this.workspaceId,
      session, viewState: this.preview.viewState(session) ?? null };
  }

  async warmPreview() {
    const previous = this.preview.instanceId;
    await this.preview.warm(this.store);
    if (previous !== this.preview.instanceId) this.previewChanged();
  }

  private previewChanged() {
    this.options.changed?.(this.store, { kind: 'preview', source: 'studio', previewUrl: this.preview.url, previewInstanceId: this.preview.instanceId });
  }

  async stopPreview(session?: string) {
    if (session && [...this.sessions].some(id => id !== session)) throw new StudioError(409, '其他会话仍在使用预览');
    await this.preview.stop();
    this.previewChanged();
    return { stopped: true };
  }

  selection(session: string) {
    const viewState = this.preview.viewState(session) ?? null;
    return { ...this.preview.selection(session), viewState, studioKey: studioKeyForRoute(this.store, viewState?.route) };
  }

  async openSidebar(session: string, skipSelection: boolean, signal: AbortSignal) {
    const { selection, consumed, viewState } = this.selection(session);
    const route = viewState?.route ?? selection?.route;
    const result = await this.openPreview({ session,
      route: viewState?.locale === 'en' ? `en/${route?.replace(/^\/+/, '') ?? ''}` : route, scrollY: viewState?.scrollY }, signal);
    return { ...result, selection: skipSelection ? undefined : selection, consumed, viewState };
  }

  endSession(session: string) {
    this.sessions.delete(session);
    this.preview.endSession(session);
    return { closed: true };
  }
}
