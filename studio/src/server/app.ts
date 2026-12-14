import { createReadStream, existsSync, readFileSync, rmSync, statSync, watch, writeFileSync } from 'node:fs';
import type { ServerResponse } from 'node:http';
import { join } from 'node:path';
import Fastify from 'fastify';
import type { FastifyRequest } from 'fastify';
import multipart from '@fastify/multipart';
import serveStatic from '@fastify/static';
import { lookup } from 'mrmime';
import { z } from 'zod';
import { artalkBaseUrl, operationId, preferencePartitionSchema, sectionVisibility, siteSchema, themeSchema, themeModes } from '@cairn/shared';
import { collections, isWritingCollection, workspaceHeader, writingPages } from '../contracts.ts';
import type { Collection, Entry, MediaImportResult, Overview, PublishProgress, WorkspaceEvent } from '../contracts.ts';
import { canonicalJson, homeFieldLabel, homeFieldNames, homeFieldValue, setHomeField } from '../home-fields.ts';
import { cleanupStaleProposals, mergeFields, recordArticleRefinementClues, withEditLock } from './edits.ts';
import { hash, StudioError } from './fs-utils.ts';
import { importMoerise, moeriseConfigured, moeriseNotes, translate } from './external.ts';
import { integrations, overviewStats, sitePulse, testIntegration } from './insights.ts';
import { obsidianVaultRoot, readSettings, saveSettings, settingsSchema } from './local-settings.ts';
import { cachedMediaPath, hasFfmpeg, MediaLibrary, mediaFile, r2Client } from './media.ts';
import { importObsidian } from './obsidian.ts';
import type { ImportFile } from './obsidian.ts';
import { importNotePath, ObsidianMigration, vaultFiles } from './migration.ts';
import {
  applyPreferenceRule, confirmPreferenceRule, confirmedPreferenceRules, deletePreferenceRule, getPreferencesState,
  preferenceRuleInput, proposePreferenceRule, recordPreferenceClue, resolvePreferenceSuggestion, savePreferencesRaw,
} from './preferences.ts';
import { editWritingSource, readWritingSource, syncWriting, writingActionNames, writingDirectory, writingPaths } from './writing-sources.ts';
import { contentCounts, LocalCommands, saveStudioEntry, TrackedCandidatePreview } from './local-commands.ts';
import type { Connection } from './local-commands.ts';
import { applyCandidate, discardCandidate, candidateFor, candidateInput, prepareCandidate, publicationLock, reviewCandidateDependencies } from './candidate.ts';
import { backupStatus, createBackup } from './backup.ts';
import { CloudflareAuthorization, cloudVersion, cfAccounts } from './cloudflare.ts';
import { firstPublicationSelection, publicationChanges, publicationStatus, snapshot } from './publication-state.ts';
import { appearance, restoreAppearance, saveAppearance, themeHistory } from './theme-history.ts';
import { colorsFromHero } from './theme-colors.ts';
import { validationMessage } from './validation.ts';
import { Preview } from './preview.ts';
import { describeChange, validate } from './publish.ts';
import { publishLog } from './publish-log.ts';
import { ContentStore, kinds, saveSchema } from './store.ts';
import { initializeWorkspace, inspectWorkspace, isExampleWorkspace, pickDirectory, saveWorkspaceDirectory, switchInput, workspaceInput } from './workspace.ts';

function uploadedName(filename: string) {
  try { return decodeURIComponent(filename); } catch { return filename; }
}

function mergeStudioFields(before: unknown, next: unknown, current: unknown, path: string) {
  const conflicts: string[] = [];
  const merged = mergeFields(before, next, current, (field, conflict) => { if (conflict) conflicts.push(field); }, path);
  if (conflicts.length) throw new StudioError(409, `${conflicts.join('、')} 已在别处修改，请核对后再保存`);
  return merged;
}

async function uploaded(request: FastifyRequest) {
  const files: ImportFile[] = [];
  for await (const file of request.files()) {
    files.push({ name: uploadedName(file.filename), bytes: await file.toBuffer() });
  }
  if (!files.length) throw new StudioError(400, '请选择文件');
  return files;
}

export async function createApp(options: { directory: string; clientDirectory?: string; envFile?: string; configuredDirectory?: boolean;
  localOwner?: Connection['owner']; ffmpeg?: boolean; fetcher?: typeof fetch; makeR2?: typeof r2Client; deploy?: Parameters<typeof applyCandidate>[4]; accounts?: () => ReturnType<typeof cfAccounts>; authorize?: ConstructorParameters<typeof CloudflareAuthorization>[1] }) {
  const accounts = options.accounts ?? cfAccounts;
  const authorization = new CloudflareAuthorization(accounts, options.authorize);
  const app = Fastify({ bodyLimit: 8 * 1024 * 1024 });
  let store = new ContentStore(options.directory);
  let workspaceId = hash(store.root);
  cleanupStaleProposals(store);
  const ffmpeg = options.ffmpeg ?? await hasFfmpeg();
  const mediaLibrary = (content: ContentStore) => new MediaLibrary(content, ffmpeg, undefined, options.makeR2);
  let library = mediaLibrary(store);
  let usingExampleContent = !options.configuredDirectory && isExampleWorkspace(store.root);
  let migration: ObsidianMigration | undefined;
  const eventClients = new Map<ServerResponse, string>();
  function broadcast(target: ContentStore, change: Omit<WorkspaceEvent, 'workspaceId' | 'at' | 'version'>, invalidate = true) {
    const id = hash(target.root);
    if (invalidate) target.invalidateDerived();
    const event: WorkspaceEvent = { ...change, workspaceId: id, at: Date.now(), version: target.version };
    for (const [client, workspace] of eventClients) if (workspace === id) client.write(`data: ${JSON.stringify(event)}\n\n`);
  }
  function mountWorkspace() {
    const target = store;
    if (!existsSync(target.root)) return;
    target.cached = true;
    const changes = new Set<WorkspaceEvent['kind']>();
    let timer: ReturnType<typeof setTimeout>;
    const watcher = watch(target.root, { recursive: true }, (_event, filename) => {
      const kind = target.invalidate(filename?.replaceAll('\\', '/'));
      if (!kind) return;
      changes.add(kind);
      clearTimeout(timer);
      timer = setTimeout(() => {
        for (const kind of changes) broadcast(target, { kind, source: 'external' }, false);
        changes.clear();
      }, 100);
    });
    watcher.on('error', error => { target.invalidate(); app.log.error(error); });
    try { getOverview(); } catch (error) { app.log.error(error); }
    return () => { clearTimeout(timer); watcher.close(); };
  }
  let stopWatching: (() => void) | undefined;
  const preview = new Preview(() => {
    const target = library;
    void syncWriting(target).then(changed => {
      if (changed && target === library) broadcast(target.store, { kind: 'articles', source: 'external' });
    }).catch(error => app.log.error(error));
  });
  const visitor = new TrackedCandidatePreview();
  const publications = new Map<string, { progress: PublishProgress; result?: ReturnType<typeof applyCandidate> }>();
  const local = options.localOwner && new LocalCommands(visitor, broadcast);
  async function notifyChange(kind: WorkspaceEvent['kind'] = 'workspace', key?: string, revision?: string, target = store) {
    broadcast(target, { kind, key, revision, source: 'studio' });
    if (target === store) await preview.notifyContentChanged();
  }
  const bindLocal = () => {
    if (!local) return;
    const address = app.server.address() as { port: number };
    local.bind(store, address.port, options.localOwner!);
  };
  const settings = () => readSettings(store.root);
  const fetcher = options.fetcher ?? fetch;
  app.addHook('onRequest', async request => {
    const host = request.headers.host ?? '';
    if (!/^(127\.0\.0\.1|localhost)(:\d+)?$/i.test(host)) throw new StudioError(403, '工作台仅供本机访问');
    const origin = request.headers.origin;
    if (!['GET', 'HEAD', 'OPTIONS'].includes(request.method) && origin && origin !== `http://${host}`) {
      throw new StudioError(403, '写入请求须来自工作台');
    }
  });
  app.addHook('preHandler', (request, _reply, done) => {
    const id = request.headers[workspaceHeader];
    const write = !['GET', 'HEAD', 'OPTIONS'].includes(request.method);
    if (request.url.startsWith('/api/') && (write || id !== undefined) && id !== workspaceId) {
      done(new StudioError(412, '内容目录已切换，请刷新工作台。'));
    } else done();
  });
  app.addHook('onListen', async () => { stopWatching = mountWorkspace(); bindLocal(); });
  app.addHook('preClose', async () => { stopWatching?.(); for (const client of eventClients.keys()) client.end(); });
  app.addHook('onClose', async () => { await authorization.stop(); await preview.stop(); await visitor.stop(); if (local) local.unbind(); });
  if (local) app.post('/local/cairn', async (request, reply) => {
    const result = await local.dispatch(store, preview, request.headers.authorization, request.body);
    if (result && 'shutdown' in result && result.shutdown) reply.raw.once('finish', () => void app.close());
    return result;
  });
  app.setErrorHandler((error, _request, reply) => {
    const message = validationMessage(error, store.root);
    if (message) return reply.code(400).send({ message });
    return reply.code((error as { statusCode?: number }).statusCode ?? 500)
      .send({ message: error instanceof Error ? error.message : '操作失败' });
  });
  await app.register(multipart, { limits: { fileSize: 256 * 1024 * 1024, files: 1000 } });

  app.get('/api/events', (request, reply) => {
    const { workspace } = z.object({ workspace: z.string() }).parse(request.query);
    if (workspace !== workspaceId) throw new StudioError(412, '内容目录已切换，请刷新工作台。');
    if (request.headers.origin && request.headers.origin !== `http://${request.headers.host}`) throw new StudioError(403, '事件订阅须来自工作台');
    reply.hijack();
    reply.raw.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
    reply.raw.write(': cairn\n\n');
    eventClients.set(reply.raw, workspace);
    reply.raw.on('close', () => eventClients.delete(reply.raw));
  });
  app.get('/api/overview', async (request): Promise<Overview> => {
    const windowId = typeof (request.query as { window?: unknown })?.window === 'string' ? (request.query as { window: string }).window : undefined;
    if (local && windowId) local.openedStudio(windowId);
    return { ...getOverview(), previewUrl: preview.url, activePublish: publications.get(workspaceId)?.progress };
  });
  function getOverview(): Overview {
    const id = workspaceId;
    const example = usingExampleContent;
    if (!existsSync(store.path('site.json'))) {
      return {
        contentDirectory: store.root, workspaceId: id, usingExampleContent: example, siteMissing: true,
        bilingual: true, counts: { articles: 0, gallery: 0, games: 0, notes: 0, media: 0 },
        words: 0, missingEnglish: 0, months: [], issues: [], pending: [], recent: [],
        mediaSummary: { total: 0, r2Published: 0, r2Pending: 0, local: 0 },
        services: { umamiMode: 'disabled' }, git: { enabled: false },
        ffmpeg, r2: false, moerise: false, translation: false,
      };
    }
    const publicationState = publicationStatus(store);
    return store.remember(`overview:${publicationState.state}:${publicationState.last?.receipt.id ?? ''}`, overviewContent);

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
        counts, ...overviewStats(entries, albumDates), issues, sections: site?.sections, pending, git: { enabled: false },
        publication: { state: publicationState.state, last: publicationState.last?.receipt, changes: changes.map(({ before, after, ...change }) => change) },
        ffmpeg, r2: !!config.r2, moerise: moeriseConfigured(config.moerise), translation: !!config.translation };
    }
  }
  app.delete('/api/studio/window', request => {
    const windowId = typeof (request.query as { id?: unknown })?.id === 'string' ? (request.query as { id: string }).id : undefined;
    if (local && windowId) local.closedStudio(windowId);
    return { closed: true };
  });
  app.get('/api/overview/pulse', () => sitePulse(store.site(), settings(), fetcher));
  app.get<{ Params: { kind: string } }>('/api/entities/:kind', request => {
    const kind = z.enum(collections).parse(request.params.kind);
    if (kind !== 'media') return store.list(kind);
    return store.list('media').map(entry => {
      const metadata = store.path(store.files('media', entry.key)[0]);
      const asset = 'file' in entry.data ? statSync(mediaFile(store, entry.data.file), { throwIfNoEntry: false }) : undefined;
      return { ...entry, updatedAt: Math.max(statSync(metadata).mtimeMs, asset?.mtimeMs ?? 0) };
    });
  });
  app.get<{ Params: { kind: string; key: string } }>('/api/entities/:kind/:key', request => {
    const result = store.get(kinds.parse(request.params.kind), request.params.key);
    if (!result) throw new StudioError(404, '内容不存在');
    return result;
  });
  app.put<{ Params: { kind: string; key: string } }>('/api/entities/:kind/:key', async request => {
    const kind = kinds.parse(request.params.kind);
    if (kind === 'media') throw new StudioError(400, '请使用媒体库导入媒体');
    const { key } = request.params;
    const input = saveSchema.parse(request.body);
    const savedEntry = withEditLock(store, () => {
      const saved = saveStudioEntry(store, kind, key, input);
      if (saved.kind === 'articles' && !usingExampleContent) recordArticleRefinementClues(store, key, saved.data);
      return saved;
    });
    await notifyChange(kind, key, savedEntry.revision);
    return savedEntry;
  });
  app.patch('/api/home', async request => {
    const changes = z.array(z.strictObject({ field: z.enum(homeFieldNames), before: z.json(), value: z.json() })).parse(request.body);
    const saved = withEditLock(store, () => {
      const site = store.site();
      for (const { field, before, value } of changes) {
        const current = canonicalJson(homeFieldValue(site, field));
        if (current !== canonicalJson(before) && current !== canonicalJson(value)) {
          throw new StudioError(409, `「${homeFieldLabel(field)}」已在别处修改。你的输入已保留。`);
        }
      }
      for (const { field, value } of changes) setHomeField(site, field, value);
      return store.save('site', 'index', { data: site });
    });
    await notifyChange('site', 'index', saved.revision);
    return saved;
  });
  app.delete<{ Params: { kind: string; key: string } }>('/api/entities/:kind/:key', async request => {
    const kind = z.enum(collections).parse(request.params.kind);
    const target = store;
    if (kind === 'media') {
      const { referencesRemovedOnline } = z.object({ referencesRemovedOnline: z.boolean().optional() }).parse(request.body ?? {});
      await library.remove(request.params.key, settings().r2, referencesRemovedOnline);
    } else withEditLock(store, () => store.remove(kind, request.params.key));
    await notifyChange(kind, request.params.key, undefined, target);
    return { removed: true };
  });

  app.put<{ Params: { kind: string } }>('/api/order/:kind', async request => {
    const kind = z.enum(['games', 'gallery']).parse(request.params.kind);
    const result = withEditLock(store, () => store.reorder(kind, z.array(z.string()).min(2).parse(request.body)));
    await notifyChange(kind);
    return result;
  });

  app.get<{ Params: { id: string }; Querystring: { poster?: string } }>('/api/media/:id/file', (request, reply) => {
    const entry = store.get('media', request.params.id) ?? store.list('media').find(entry => entry.data.id === request.params.id);
    if (!entry) throw new StudioError(404, '媒体不存在');
    if (request.query.poster && entry.data.kind === 'video') return reply.redirect(`/api/media/${encodeURIComponent(entry.data.posterMediaId)}/file`);
    if ('url' in entry.data) {
      const cache = entry.data.objectKey && cachedMediaPath(store, entry.data.id, entry.data.objectKey);
      return cache && existsSync(cache) ? reply.type(lookup(cache) ?? 'application/octet-stream').send(createReadStream(cache)) : reply.redirect(entry.data.url);
    }
    const file = mediaFile(store, entry.data.file);
    if (!existsSync(file)) throw new StudioError(404, '媒体文件不存在');
    return reply.type(lookup(entry.data.file) ?? 'application/octet-stream').send(createReadStream(file));
  });
  app.get('/api/media/referenced', () => [...new Set([...library.references().values()].flatMap(ids => [...ids]))]);
  app.get<{ Params: { id: string } }>('/api/media/:id/locations', request =>
    store.mediaReferenceLocations(request.params.id, library.references()));
  app.post('/api/media/remove-local', async request => {
    const ids = z.array(z.string()).min(1).parse(request.body);
    const target = library;
    const result = await withEditLock(target.store, () => target.removeBatch(ids));
    await notifyChange('media', undefined, undefined, target.store);
    return result;
  });
  app.get('/api/media/remote', () => library.remoteItems());
  app.delete('/api/media/remote', request => {
    const { objectKey } = z.object({ objectKey: z.string(), confirmed: z.literal(true) }).parse(request.body);
    if (publicationLock(store)) throw new StudioError(409, '请等访客版处理完成后再清理 R2');
    return library.removeRemote(objectKey, settings().r2);
  });
  app.get<{ Params: { id: string } }>('/api/media/:id/references', request =>
    store.mediaReferences(request.params.id));
  app.post('/api/media/import', async (request): Promise<MediaImportResult> => {
    const target = library;
    const r2 = settings().r2;
    const result: MediaImportResult = { imported: [], failed: [] };
    for await (const file of request.files({ throwFileSizeLimit: false })) {
      const name = uploadedName(file.filename);
      try {
        const bytes = await file.toBuffer();
        if (file.file.truncated) throw new StudioError(400, '文件超过 256 MB');
        result.imported.push({ name, entry: await withEditLock(target.store, () => target.import(bytes, name, r2)) });
      } catch (error) {
        const message = error instanceof StudioError ? error.message : validationMessage(error, target.store.root) ?? '无法导入文件';
        result.failed.push({ name, message });
      }
    }
    if (!result.imported.length && !result.failed.length) throw new StudioError(400, '请选择文件');
    if (result.imported.length) await notifyChange('media', undefined, undefined, target.store);
    return result;
  });
  app.post('/api/obsidian/import', async request => {
    const target = library;
    const config = settings();
    const files = await uploaded(request);
    const result = await withEditLock(target.store, () => importObsidian(files, target, config));
    await notifyChange('articles', undefined, undefined, target.store);
    return result;
  });
  const pathsInput = z.object({ paths: z.array(z.string()).min(1) });
  app.get('/api/obsidian/paths', () => [...vaultFiles(obsidianVaultRoot(settings().obsidianDirectory ?? '')).keys()]
    .filter(importNotePath).sort());
  app.post('/api/obsidian/scan', async request => {
    const target = library;
    const config = settings();
    const input = request.isMultipart() ? await uploaded(request).then(files => ({ files, paths: files.map(file => file.name).filter(importNotePath) })) : pathsInput.parse(request.body);
    if (target !== library) throw new StudioError(409, '内容目录已切换，请重新扫描');
    migration = new ObsidianMigration(target, config, input);
    return { id: migration.id, rows: migration.rows };
  });
  app.post('/api/obsidian/attachments', async request => {
    const { id, path, reference } = z.object({ id: operationId, path: z.string().optional(), reference: z.coerce.number().int().optional() }).parse(request.query);
    const batch = migration;
    if (batch?.id !== id) throw new StudioError(409, '导入清单已更新，请重新扫描');
    const files = await uploaded(request);
    if (batch !== migration) throw new StudioError(409, '导入清单已更新，请重新扫描');
    batch.addAttachments(files, path && reference !== undefined ? { path, reference } : undefined);
    return { id, rows: batch.rows };
  });
  app.get('/api/obsidian/image', (request, reply) => {
    const { id, path, reference } = z.object({ id: operationId, path: z.string(), reference: z.coerce.number().int() }).parse(request.query);
    if (migration?.id !== id) throw new StudioError(404, '导入清单已过期');
    const image = migration.readImage(path, reference);
    if (!image) throw new StudioError(404, '未找到预览图片');
    return reply.type(lookup(image.name) ?? 'application/octet-stream').send(image.bytes);
  });
  app.post('/api/obsidian/apply', async request => {
    const input = z.object({ id: operationId, rows: z.array(z.object({ path: z.string(), category: z.string().optional(), date: z.iso.date().optional(), slug: z.string().optional() })), redirects: z.boolean().optional(), acceptSuggestions: z.boolean().optional() }).parse(request.body);
    if (migration?.id !== input.id) throw new StudioError(409, '导入清单已更新，请重新扫描');
    const batch = migration;
    const target = store;
    const result = await withEditLock(target, () => batch.apply(input.rows, input.redirects, input.acceptSuggestions));
    await notifyChange('articles', undefined, undefined, target);
    return result;
  });
  app.delete('/api/obsidian/scan', request => {
    const input = z.object({ id: operationId }).optional().parse(request.body);
    if (!input || migration?.id === input.id) migration = undefined;
    return { closed: true };
  });
  app.post('/api/articles/categories', async request => {
    const { ids, category } = z.object({ ids: z.array(z.string()), category: z.string() }).parse(request.body);
    if (!store.site().articleCategories.some(item => item.id === category)) throw new StudioError(400, '请选择已有分类');
    withEditLock(store, () => {
      for (const id of ids) {
        const article = store.get('articles', id);
        if (article) store.save('articles', id, { data: { ...article.data, category } });
      }
    });
    await notifyChange('articles');
    return { count: ids.length };
  });
  app.get('/api/writing/paths', () => [...vaultFiles(writingDirectory(store, settings(), true).directory).keys()].filter(path => /\.md$/i.test(path)).sort());
  app.get<{ Params: { id: string; locale: string } }>('/api/writing/:id/:locale', request =>
    readWritingSource(store, request.params.id, z.enum(['zh', 'en']).parse(request.params.locale)));
  app.post<{ Params: { id: string; locale: string } }>('/api/writing/:id/:locale', async request => {
    const input = z.object({ action: z.enum(writingActionNames), path: z.string().optional(), body: z.string().optional(), revision: z.string().optional(),
      resolution: z.enum(['source', 'cairn']).optional() }).parse(request.body);
    const target = library;
    const result = await editWritingSource(target, request.params.id, z.enum(['zh', 'en']).parse(request.params.locale), input);
    await notifyChange('articles', request.params.id, target.store.get('articles', request.params.id)?.revision, target.store);
    return result;
  });
  app.put('/api/settings/writing', async request => {
    const sharedWriting = settingsSchema.shape.sharedWriting.parse(request.body);
    const next = { ...settings(), sharedWriting };
    writingDirectory(store, next, true);
    await preview.stop();
    return saveSettings(store.root, next);
  });
  app.get('/api/moerise', () => {
    const config = settings().moerise;
    if (!config) throw new StudioError(400, '请先在设置中启用 Moerise');
    return moeriseNotes(config, library, fetcher);
  });
  app.post('/api/moerise/import', async request => {
    const ids = z.array(z.string()).parse(request.body);
    const target = library;
    const config = settings();
    const result = await withEditLock(target.store, () => importMoerise(ids, config, target, fetcher));
    await notifyChange('notes', undefined, undefined, target.store);
    return result;
  });
  app.post('/api/translate', async request => ({
    text: await translate(z.string().trim().min(1).parse(request.body), settings().translation, fetcher,
      confirmedPreferenceRules(store, '翻译').map(rule => rule.text)),
  }));
  app.get('/api/preferences', () => getPreferencesState(store));
  app.post('/api/preferences/propose', request =>
    proposePreferenceRule(store, preferenceRuleInput.pick({ partition: true, text: true, scope: true }).parse(request.body)));
  const changePreferences = <T>(change: () => T) => {
    if (usingExampleContent) throw new StudioError(403, '请先创建自己的站点');
    const result = withEditLock(store, change);
    broadcast(store, { kind: 'preferences', source: 'studio' });
    return result;
  };
  app.post('/api/preferences/apply', request => changePreferences(() => {
    return applyPreferenceRule(store, preferenceRuleInput.parse(request.body));
  }));
  app.put('/api/preferences/raw', request => changePreferences(() => {
    return savePreferencesRaw(store, z.strictObject({ raw: z.string().max(20_000) }).parse(request.body).raw);
  }));
  app.delete('/api/preferences/rule', request => changePreferences(() => {
    const body = z.strictObject({ partition: preferencePartitionSchema, text: z.string().trim().min(1) }).parse(request.body);
    return deletePreferenceRule(store, body.partition, body.text);
  }));
  app.post('/api/preferences/confirm', request => changePreferences(() => {
    const body = z.strictObject({ partition: preferencePartitionSchema, text: z.string().trim().min(1) }).parse(request.body);
    return confirmPreferenceRule(store, body.partition, body.text);
  }));
  app.post('/api/preferences/clue', request => changePreferences(() => {
    const body = z.strictObject({
      signature: z.string().trim().min(1).max(80),
      partition: preferencePartitionSchema,
      statement: z.string().trim().min(1).max(300),
      workKey: z.string().trim().min(1).max(160),
      scope: z.string().trim().max(40).optional(),
    }).parse(request.body);
    return recordPreferenceClue(store, body);
  }));
  app.post('/api/preferences/suggestion', request => changePreferences(() => {
    const body = z.strictObject({
      signature: z.string().trim().min(1).max(80).optional(),
      decision: z.enum(['adopt', 'rewrite', 'ignore', 'disable', 'enable']),
      text: z.string().trim().max(300).optional(),
      partition: preferencePartitionSchema.optional(),
      scope: z.string().trim().max(40).optional(),
      expectedRevision: z.string().optional(),
      confirmedReplace: z.boolean().optional(),
      confirmed: z.boolean().optional(),
    }).parse(request.body);
    return resolvePreferenceSuggestion(store, body);
  }));
  app.get('/api/settings', settings);
  app.put('/api/settings', request => saveSettings(store.root, request.body));
  app.put('/api/settings/obsidian', async request => {
    const { obsidianDirectory } = z.object({ obsidianDirectory: z.string().trim().optional() }).parse(request.body);
    return saveSettings(store.root, { ...settings(), obsidianDirectory: obsidianDirectory || undefined }, { verifyObsidian: true });
  });
  app.patch('/api/settings/site', async request => {
    const patch = z.object({ name: z.unknown(), url: z.unknown(), bilingual: z.unknown(),
      showReadTime: z.unknown(), sections: z.record(z.string(), z.record(z.string(), z.unknown())).optional() }).partial().parse(request.body);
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
    await notifyChange();
    return saved;
  });
  app.patch('/api/settings/service', async request => {
    const input = z.object({ site: z.partialRecord(z.enum(['umami', 'artalk']), z.unknown()), local: z.record(z.string(), z.unknown()) }).parse(request.body);
    const assign = (base: object, changes: Record<string, unknown>) => Object.fromEntries(Object.entries({ ...base, ...changes }).filter(([, value]) => value !== null));
    const before = settings();
    const local = settingsSchema.parse(assign(before, { ...input.local, ...(input.local.dashboards ? { dashboards: assign(before.dashboards ?? {}, z.record(z.string(), z.unknown()).parse(input.local.dashboards)) } : {}) }));
    const site = siteSchema.parse(assign(store.site(), input.site));
    const result = { site: store.save('site', 'index', { data: site }), local: saveSettings(store.root, local) };
    await notifyChange();
    return result;
  });
  app.put('/api/settings/all', async request => {
    const { site, local } = z.object({ site: saveSchema, local: settingsSchema }).parse(request.body);
    const result = withEditLock(store, () => {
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
    await notifyChange('site', 'index', result.site.revision);
    return result;
  });
  app.post('/api/categories/reassign', async request => {
    const { site, moves, field } = z.object({ site: saveSchema, field: z.enum(['articleCategories', 'albumCategories']).optional(), moves: z.record(z.string(), z.record(z.string(), z.string())) }).parse(request.body);
    const saved = withEditLock(store, () => {
      if (!field) return store.save('site', 'index', site, moves);
      const current = store.get('site', 'index')!;
      const next = siteSchema.parse(site.data)[field];
      const before = site.before?.data === undefined ? undefined : siteSchema.parse(site.before.data)[field];
      if (!before && site.baseRevision && site.baseRevision !== current.revision) {
        throw new StudioError(409, '分类已在别处修改，请重新读取后再保存');
      }
      const categories = before ? mergeStudioFields(before, next, current.data[field], field) : next;
      return store.save('site', 'index', { data: { ...current.data, [field]: categories } }, moves);
    });
    await notifyChange();
    return saved;
  });
  app.post('/api/integrations/test', request => {
    const { service, config, umami } = z.object({ service: z.enum(integrations), config: settingsSchema,
      umami: siteSchema.shape.umami.optional() }).parse(request.body);
    return testIntegration(service, config, umami ?? { mode: 'disabled' }, fetcher, options.makeR2);
  });
  const emptyInput = z.strictObject({});
  function parseAction<T>(schema: z.ZodType<T>, request: FastifyRequest) {
    const result = schema.safeParse(request.body === undefined ? {} : request.body);
    if (!result.success) throw new StudioError(400, '操作参数无效，请刷新工作台后重试。');
    return result.data;
  }
  app.get('/api/appearance', () => ({ ...appearance(store), history: themeHistory(store) }));
  app.put('/api/appearance', async request => {
    const input = z.object({ theme: themeSchema, css: z.string().optional() }).parse(request.body);
    const current = appearance(store);
    const nextTheme = {
      ...input.theme,
      ...(input.css === undefined && input.theme.customCss === undefined && current.theme.customCss !== undefined
        ? { customCss: current.theme.customCss } : {}),
    };
    const saved = withEditLock(store, () => saveAppearance(store, { theme: nextTheme, css: input.css ?? current.css }));
    await notifyChange('theme');
    return saved;
  });
  app.patch('/api/appearance', async request => {
    const input = z.object({
      colors: themeSchema.shape.colors.nullable().optional(),
      typography: themeSchema.shape.typography.nullable().optional(),
      density: themeSchema.shape.density.nullable().optional(),
      customCss: themeSchema.shape.customCss.nullable().optional(),
      css: z.string().optional(),
      before: z.object({ theme: themeSchema, css: z.string() }).optional(),
    }).parse(request.body);
    const saved = withEditLock(store, () => {
      const current = appearance(store);
      const before = input.before ?? current;
      const nextTheme: Record<string, unknown> = { ...before.theme };
      for (const key of ['colors', 'typography', 'density', 'customCss'] as const) {
        if (input[key] === null) delete nextTheme[key];
        else if (input[key] !== undefined) nextTheme[key] = input[key];
      }
      const theme = mergeStudioFields(before.theme, themeSchema.parse(nextTheme), current.theme, 'theme');
      const css = mergeStudioFields(before.css, input.css ?? before.css, current.css, 'css');
      return saveAppearance(store, { theme: themeSchema.parse(theme), css: z.string().parse(css) });
    });
    await notifyChange('theme');
    return saved;
  });
  app.post('/api/appearance/restore', async request => {
    const { index, group } = z.object({ index: z.number().int().min(0).optional(), group: z.enum(['all', 'colors', 'typography', 'density', 'css']) }).parse(request.body);
    const restored = withEditLock(store, () => restoreAppearance(store, index, group));
    await notifyChange('theme');
    return restored;
  });
  app.post('/api/appearance/sample', async request => {
    const { mode } = z.object({ mode: z.enum(themeModes) }).parse(request.body);
    const site = store.site();
    const id = (site.hero?.[mode] ?? site.hero?.[mode === 'light' ? 'dark' : 'light'])?.mediaId;
    const media = id && store.get('media', id)?.data;
    const file = media && ('file' in media ? mediaFile(store, media.file) : media.objectKey && cachedMediaPath(store, media.id, media.objectKey));
    if (!file || !existsSync(file)) throw new StudioError(400, '请先选择一张本地主图');
    return colorsFromHero(file, mode);
  });
  app.get('/api/backup', () => backupStatus(store) ?? null);
  app.post('/api/backup', request => {
    if (usingExampleContent) throw new StudioError(403, '请先创建自己的站点');
    return createBackup(store, z.object({ remote: z.string() }).parse(request.body).remote);
  });
  app.get('/api/cloudflare/accounts', () => accounts());
  app.post('/api/cloudflare/login', request => {
    const { mode } = z.object({ mode: z.enum(['browser', 'device']).default('browser') }).parse(request.body ?? {});
    return authorization.start(mode);
  });
  app.get('/api/cloudflare/login', () => authorization.status);
  app.delete('/api/cloudflare/login', () => authorization.stop());
  app.post('/api/publish/plan', async request => {
    const workspace = library;
    const { worker, accountId } = candidateInput.pick({ worker: true, accountId: true }).parse(request.body);
    const base = snapshot(workspace.store, accountId, worker);
    const online = accountId && !options.deploy ? await cloudVersion(accountId, worker) : base?.receipt.versionId;
    const matches = base && online === base.receipt.versionId;
    const active = publicationStatus(workspace.store).last?.receipt;
    if (matches && active && active.accountId === accountId && active.worker === worker) {
      rmSync(workspace.store.path('.cairn/public/verify.json'), { force: true });
    }
    const sourceErrors: { id: string; locale: 'zh' | 'en'; message: string }[] = [];
    await syncWriting(workspace, undefined, false, (record, error) => {
      sourceErrors.push({ id: record.id, locale: record.locale, message: `${record.path}：${error.message}` });
    });
    const changes = publicationChanges(workspace.store, matches ? base.store : undefined, sourceErrors);
    const first = !matches && !online && publicationStatus(workspace.store).state === 'new';
    const working = workspace.store.site();
    const published = matches ? base.store.site() : siteSchema.parse({ name: working.name });
    const articleVisibility = (site: typeof working) => ({ bilingual: site.bilingual, writing: sectionVisibility(site, 'writing').public });
    return { last: matches ? base.receipt : undefined, replace: !!online && !matches, full: !matches && !first,
      initial: first ? firstPublicationSelection(workspace.store, changes) : [], changes,
      articleVisibility: { working: articleVisibility(working), published: articleVisibility(published) } };
  });
  app.post('/api/publish/dependencies', request => reviewCandidateDependencies(store, candidateInput.parse(request.body)));
  app.post('/api/publish/prepare', async request => {
    const input = candidateInput.parse(request.body);
    return prepareCandidate(store, visitor, input, options.deploy ? undefined : cloudVersion);
  });
  app.delete<{ Params: { id: string } }>('/api/publish/candidate/:id', request => discardCandidate(store, visitor, request.params.id));
  app.get('/api/publish/status', () => publications.get(workspaceId)?.progress ?? null);
  app.get('/api/publish/log/:id', request => publishLog(store, z.object({ id: operationId }).parse(request.params).id));
  app.post('/api/publish', request => {
    if (request.headers.origin !== `http://${request.headers.host}`) throw new StudioError(403, '请在工作台确认这次发布');
    const { id } = z.strictObject({ id: operationId }).parse(request.body);
    const existing = publications.get(workspaceId);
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
    publications.set(workspaceId, job);
    function update(stage: PublishProgress['stage'], message: string, details: Partial<PublishProgress> = {}) {
      job.progress = { ...job.progress, ...details, stage, message, updatedAt: Date.now() };
    }
    job.result = applyCandidate(target, id, false, async summary => summary.id === id, options.deploy, options.makeR2, undefined, update)
      .then(result => {
        update('done', '发布完成', { url: result.url });
        void visitor.stop().catch(error => app.log.error(error));
        void notifyChange('workspace', undefined, undefined, target).catch(error => app.log.error(error));
        return result;
      })
      .catch(error => {
        update('failed', '发布失败', { error: (error as Error).message });
        throw error;
      })
      .finally(() => { job.result = undefined; });
    return job.result;
  });
  app.post('/api/preview', async request => {
    parseAction(emptyInput, request);
    const target = library;
    if (await syncWriting(target)) broadcast(target.store, { kind: 'articles', source: 'external' });
    if (target !== library) throw new StudioError(409, '内容目录已切换，请重新打开预览');
    return { url: await preview.start(target.store.root, writingPaths(target.store)) };
  });
  app.delete('/api/preview', async request => {
    parseAction(emptyInput, request);
    await preview.stop();
    return { stopped: true };
  });
  app.post('/api/system/pick-directory', async () => ({ directory: await pickDirectory() ?? null }));
  app.post('/api/workspace/inspect', request => inspectWorkspace(workspaceInput.parse(request.body).directory));
  app.post('/api/workspace/switch', async request => {
    if (publicationLock(store)) throw new StudioError(409, '请等访客版处理完成后再切换站点');
    await visitor.stop();
    const directory = initializeWorkspace(switchInput.parse(request.body));
    if (options.envFile) saveWorkspaceDirectory(options.envFile, directory);
    local?.unbind();
    for (const client of eventClients.keys()) client.end();
    stopWatching?.();
    store = new ContentStore(directory);
    cleanupStaleProposals(store);
    const id = workspaceId = hash(directory);
    library = mediaLibrary(store);
    migration = undefined;
    usingExampleContent = false;
    stopWatching = app.server.listening ? mountWorkspace() : undefined;
    await preview.stop();
    if (local) bindLocal();
    return { directory, workspaceId: id };
  });

  if (options.clientDirectory) await app.register(serveStatic, { root: options.clientDirectory });
  else app.get('/', (_request, reply) => reply.type('text/html').send('<!doctype html><html lang="zh-CN"><title>Cairn Studio</title>Cairn Studio</html>'));
  return app;
}
