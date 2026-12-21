import { randomBytes } from 'node:crypto';
import { createReadStream, existsSync, readFileSync, rmSync, watch, writeFileSync, renameSync } from 'node:fs';
import type { ServerResponse } from 'node:http';
import { join } from 'node:path';
import Fastify from 'fastify';
import type { FastifyRequest } from 'fastify';
import multipart from '@fastify/multipart';
import serveStatic from '@fastify/static';
import { lookup } from 'mrmime';
import { z } from 'zod';
import { sessionSchema } from '@cairn/shared/operations';
import { workspaceHeader } from '../contracts.ts';
import type { WorkspaceEvent } from '../contracts.ts';
import { CairnCore } from './core.ts';
import type { CoreOptions } from './core.ts';
import { connectionFile, connectionFor } from './connection.ts';
import type { Connection } from './connection.ts';
import { CloudflareAuthorization } from './cloudflare.ts';
import type { CloudflareAccount } from '../contracts.ts';
import { hasActivePublishLock, StudioError } from './fs-utils.ts';
import { clientSettings, privateDirectory } from './local-settings.ts';
import { detectFfmpeg, ffmpegStatus } from './ffmpeg.ts';
import type { FfmpegState } from './ffmpeg.ts';
import type { ImportFile } from './migration.ts';
import { PublishCheckError, summarizePublishPlan } from './publish.ts';
import { validationMessage } from './validation.ts';
import { initializeWorkspace, inspectWorkspace, pickDirectory, saveWorkspaceDirectory, switchInput, workspaceInput } from './workspace.ts';

declare module 'fastify' {
  interface FastifyContextConfig { assistant?: boolean }
}

function uploadedName(filename: string) {
  try { return decodeURIComponent(filename); } catch { return filename; }
}

async function uploaded(request: FastifyRequest) {
  const files: ImportFile[] = [];
  for await (const file of request.files()) {
    files.push({ name: uploadedName(file.filename), bytes: await file.toBuffer() });
  }
  if (!files.length) throw new StudioError(400, '请选择文件');
  return files;
}

async function* mediaUploads(request: FastifyRequest) {
  for await (const file of request.files({ throwFileSizeLimit: false })) {
    yield { name: uploadedName(file.filename), async bytes() {
      const bytes = await file.toBuffer();
      if (file.file.truncated) throw new StudioError(400, '文件超过 256 MB');
      return bytes;
    } };
  }
}

export async function createApp(options: Omit<CoreOptions, 'ffmpeg' | 'changed'> & {
  directory: string; clientDirectory?: string; envFile?: string; ffmpeg?: boolean;
  accounts?: () => Promise<CloudflareAccount[]>; authorize?: ConstructorParameters<typeof CloudflareAuthorization>[1];
}) {
  const accounts = options.accounts ?? (() => core.cloudflare.listAccounts());
  const authorization = new CloudflareAuthorization(() => { core.cloudflare.invalidateAuth(); return accounts(); }, options.authorize);
  const app = Fastify({ bodyLimit: 8 * 1024 * 1024 });
  let ffmpegState: FfmpegState = options.ffmpeg === undefined ? ffmpegStatus() : options.ffmpeg ? 'available' : 'unavailable';
  const ffmpegReady = options.ffmpeg === undefined ? detectFfmpeg() : Promise.resolve(options.ffmpeg);
  const eventClients = new Map<ServerResponse, string | undefined>();
  const windows = new Set<string>();
  const makeCore = (directory: string, configuredDirectory = options.configuredDirectory) => new CairnCore(directory, {
    ...options, ffmpeg: ffmpegState === 'available', ffmpegReady, ffmpegState, configuredDirectory,
    changed: (store, change) => { if (store === core.store) broadcast(change); },
  });
  let core = makeCore(options.directory);
  if (ffmpegState === 'unknown') void ffmpegReady.then(value => {
    ffmpegState = value ? 'available' : 'unavailable';
    core.setFfmpegState(ffmpegState);
    broadcast({ kind: 'capabilities', source: 'studio', ffmpegState });
  });
  let connection: Connection | undefined;
  let stopWatching: (() => void) | undefined;
  let shutdownCleanup: Promise<void> | undefined;

  function broadcast(change: Omit<WorkspaceEvent, 'workspaceId' | 'at' | 'version'>) {
    const event: WorkspaceEvent = { ...change, workspaceId: core.workspaceId, at: Date.now(), version: core.store.version };
    for (const client of eventClients.keys()) client.write(`data: ${JSON.stringify(event)}\n\n`);
  }

  function mountWorkspace() {
    const target = core.store;
    if (!existsSync(target.root)) return;
    const preview = core.preview;
    target.cached = true;
    const changes = new Set<WorkspaceEvent['kind']>();
    let timer: ReturnType<typeof setTimeout>;
    target.startWatching();
    const watcher = watch(target.root, { recursive: true }, (_event, filename) => {
      const file = typeof filename === 'string' ? filename.replaceAll('\\', '/') : undefined;
      if (!file) return;
      const kinds = target.externalChanges(file);
      if (!kinds.length) return;
      for (const kind of kinds) changes.add(kind);
      clearTimeout(timer);
      timer = setTimeout(() => {
        for (const kind of changes) broadcast({ kind, source: 'external' });
        if ([...changes].some(kind => kind !== 'preferences')) preview.notifyContentChanged(
          [...changes].every(kind => kind === 'theme' || kind === 'preferences') ? 'theme' : 'reload');
        changes.clear();
      }, 100);
    });
    watcher.on('error', error => { target.invalidate(); app.log.error(error); });
    return () => { clearTimeout(timer); watcher.close(); };
  }

  function bind() {
    const address = app.server.address();
    if (!options.localOwner || core.usingExampleContent || !address || typeof address === 'string') return;
    connection = { port: address.port, owner: options.localOwner, token: randomBytes(32).toString('hex'), pid: process.pid };
    privateDirectory(core.store.root);
    const target = connectionFile(core.store);
    const temporary = `${target}.${process.pid}.tmp`;
    writeFileSync(temporary, JSON.stringify(connection), { mode: 0o600 });
    renameSync(temporary, target);
  }

  function unbind() {
    if (connection && connectionFor(core.store)?.token === connection.token) rmSync(connectionFile(core.store), { force: true });
    connection = undefined;
  }

  function releaseWorkspace() {
    stopWatching?.();
    for (const client of eventClients.keys()) client.end();
    unbind();
  }

  async function closeWorkspace() {
    await authorization.stop();
    await core.close();
  }

  app.addHook('onRequest', async request => {
    if (shutdownCleanup) throw new StudioError(503, 'Cairn 正在关闭');
    const host = request.headers.host ?? '';
    if (!/^(127\.0\.0\.1|localhost)(:\d+)?$/i.test(host)) throw new StudioError(403, '工作台仅供本机访问');
    if (!request.url.startsWith('/api/')) return;
    const origin = request.headers.origin;
    if (origin && origin !== `http://${host}`) throw new StudioError(403, '请求须来自工作台');
    if (request.headers.authorization !== undefined) {
      if (!connection || request.headers.authorization !== `Bearer ${connection.token}` ||
        !request.routeOptions.config?.assistant) {
        throw new StudioError(403, '助手无权调用此接口，或站点连接已失效');
      }
      return;
    }
    const id = request.headers[workspaceHeader];
    const write = !['GET', 'HEAD', 'OPTIONS'].includes(request.method);
    if (write && origin !== `http://${host}`) throw new StudioError(403, '写入请求须来自工作台');
    if ((write || id !== undefined || (request.routeOptions.url === '/api/settings' || request.url.startsWith('/api/comments'))) && id !== core.workspaceId) {
      throw new StudioError(412, '内容目录已切换，请刷新工作台。');
    }
  });
  app.addHook('onListen', async () => {
    stopWatching = mountWorkspace();
    bind();
    if ((options.localOwner === 'plugin' || options.localOwner === 'cli') && existsSync(core.store.path('site.json'))) {
      void core.warmPreview().catch(() => {});
    }
  });
  app.addHook('preClose', async () => { if (!shutdownCleanup) releaseWorkspace(); });
  app.addHook('onClose', async () => { await (shutdownCleanup ?? closeWorkspace()); });
  app.setErrorHandler((error, _request, reply) => {
    const message = validationMessage(error, core.store.root);
    if (message) return reply.code(400).send({ message });
    return reply.code((error as { statusCode?: number }).statusCode ?? 500)
      .send({ message: error instanceof Error ? error.message : '操作失败', code: error instanceof StudioError ? error.code : undefined,
        ...(error instanceof StudioError && error.code === 'referenced' ? { unlinkable: error.unlinkable ?? [], blocking: error.blocking ?? [] } : {}),
        ...(error instanceof PublishCheckError && { plan: error.plan }) });
  });
  await app.register(multipart, { limits: { fileSize: 256 * 1024 * 1024, files: 1000 } });
  const assistant = { config: { assistant: true } };

  app.get('/api/events', (request, reply) => {
    const { workspace, window } = z.object({ workspace: z.string(), window: z.string().optional() }).parse(request.query);
    if (workspace !== core.workspaceId) throw new StudioError(412, '内容目录已切换，请刷新工作台。');
    reply.hijack();
    reply.raw.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
    reply.raw.write(': cairn\n\n');
    reply.raw.write(`data: ${JSON.stringify({ kind: 'capabilities', source: 'studio', workspaceId: core.workspaceId,
      at: Date.now(), version: core.store.version, ffmpegState })}\n\n`);
    reply.raw.write(`data: ${JSON.stringify({ kind: 'preview', source: 'studio', workspaceId: core.workspaceId,
      at: Date.now(), version: core.store.version, previewUrl: core.preview.url, previewInstanceId: core.preview.instanceId })}\n\n`);
    if (window) windows.add(window);
    eventClients.set(reply.raw, window);
    reply.raw.on('close', () => {
      eventClients.delete(reply.raw);
      if (window && ![...eventClients.values()].includes(window)) windows.delete(window);
    });
  });
  app.get<{ Querystring: { window?: string } }>('/api/overview', request => {
    if (typeof request.query.window === 'string') windows.add(request.query.window);
    return bootstrap();
  });
  app.get('/api/studio/windows', () => [...windows]);
  app.delete<{ Querystring: { id?: string } }>('/api/studio/window', request => {
    if (typeof request.query.id === 'string') windows.delete(request.query.id);
    return { closed: true };
  });
  app.get('/api/connection', assistant, () => ({ id: core.workspaceId, name: core.store.site().name }));
  app.post('/api/end-session', assistant, request => core.endSession(sessionSchema.parse((request.body as { session?: string })?.session)));
  app.post('/api/shutdown', assistant, async (request, reply) => {
    if (!request.headers.authorization || connection?.owner === 'studio') throw new StudioError(403, '请从工作台关闭此进程');
    const shutdown = !core.sessions.size && !windows.size && !core.isPublishing;
    if (shutdown) {
      reply.raw.once('finish', () => void app.close().catch(error => app.log.error(error)));
      releaseWorkspace();
      await (shutdownCleanup = closeWorkspace());
    }
    return { shutdown };
  });
  app.get('/api/status', assistant, () => core.status());
  app.get('/api/validate', assistant, () => core.validate());
  app.get('/api/target', assistant, request => core.readTarget(JSON.parse(z.object({ target: z.string() }).parse(request.query).target)));
  app.get('/api/overview/pulse', () => core.pulse());
  app.get<{ Params: { kind: string } }>('/api/entities/:kind', assistant, request => core.list(request.params.kind));
  app.get<{ Params: { kind: string; key: string } }>('/api/entities/:kind/:key', assistant, request => core.get(request.params.kind, request.params.key));
  app.put<{ Params: { kind: string; key: string }; Querystring: { window?: string } }>('/api/entities/:kind/:key', assistant, request =>
    core.save(request.params.kind, request.params.key, request.body, windows.has(request.query.window ?? '') ? request.query.window : undefined));
  app.post<{ Params: { kind: string; key: string } }>('/api/entities/:kind/:key/rename', assistant, request => core.rename(request.params.kind, request.params.key, request.body));
  app.patch('/api/home', assistant, request => core.saveHome(request.body));
  app.post('/api/site/update', assistant, request => core.updateSite(request.body));
  app.post('/api/now/add', assistant, request => core.addNow(request.body));
  app.post('/api/games/add', assistant, request => core.writeGames('add', request.body));
  app.post('/api/games/update', assistant, request => core.writeGames('update', request.body));
  app.delete<{ Params: { kind: string; key: string }; Querystring: { window?: string; unlink?: string } }>('/api/entities/:kind/:key', assistant, request =>
    core.delete(request.params.kind, request.params.key, windows.has(request.query.window ?? '') ? request.query.window : undefined, request.query.unlink === '1'));
  app.get('/api/trash', () => core.trash());
  app.post<{ Params: { id: string } }>('/api/trash/:id/restore', request => core.restoreTrash(request.params.id));
  app.delete('/api/trash', () => core.clearTrash());
  app.put<{ Params: { kind: string } }>('/api/order/:kind', assistant, request => core.reorder(request.params.kind, request.body));
  app.get('/api/media/referenced', assistant, () => core.referencedMedia());
  app.get<{ Params: { id: string } }>('/api/media/:id/locations', assistant, request => core.mediaLocations(request.params.id));
  app.post('/api/media/remove-local', assistant, request => core.removeLocalMedia(request.body));
  app.get('/api/media/remote', () => core.remoteMedia());
  app.delete('/api/media/remote', request => core.deleteRemoteMedia(request.body));
  app.post('/api/media/import', assistant, request => request.isMultipart() ? core.importMedia(mediaUploads(request)) : core.importMediaFile(request.body));
  app.post('/api/media/import-batch', assistant, request => core.importMediaBatch(request.body));
  app.get('/api/obsidian/paths', assistant, () => core.notePaths());
  app.post('/api/obsidian/scan', assistant, async request => {
    if (!request.isMultipart()) return core.scanNotes(request.body);
    const files: ImportFile[] = [];
    const paths: string[] = [];
    const ambiguousNames: string[] = [];
    let directoryUpload = false;
    for await (const part of request.parts()) {
      if (part.type === 'file') files.push({ name: uploadedName(part.filename), bytes: await part.toBuffer() });
      else if (part.fieldname === 'path' && typeof part.value === 'string') paths.push(part.value);
      else if (part.fieldname === 'ambiguousName' && typeof part.value === 'string') ambiguousNames.push(part.value);
      else if (part.fieldname === 'source' && part.value === 'directory') directoryUpload = true;
    }
    if (!directoryUpload && !files.length) throw new StudioError(400, '请选择文件');
    return core.scanNotes(directoryUpload ? { paths, ambiguousNames } : undefined, files);
  });
  app.post('/api/obsidian/attachments', assistant, async request => core.noteAttachments(request.query, await uploaded(request)));
  app.post('/api/obsidian/apply', assistant, request => core.applyNotes(request.body));
  app.delete('/api/obsidian/scan', assistant, request => core.closeNotes(request.body));
  app.post('/api/articles/categories', assistant, request => core.assignArticleCategories(request.body));
  app.get('/api/moerise', assistant, () => core.moerise());
  app.post('/api/moerise/import', assistant, request => core.importMoerise(request.body));
  app.post('/api/moerise/sync', assistant, () => core.syncMoerise());
  app.post('/api/translate', request => core.translate(request.body));
  app.get('/api/preferences', assistant, () => core.preferences());
  app.put('/api/preferences', assistant, request => core.savePreferences(request.body));
  app.get('/api/comments/summary', () => core.comments().summary());
  app.get('/api/comments', request => core.comments().list(request.query));
  app.post<{ Params: { id: string } }>('/api/comments/:id/approve', request => core.comments().approve(request.params.id));
  app.post<{ Params: { id: string } }>('/api/comments/:id/reply', request => core.comments().reply(request.params.id, request.body));
  app.post<{ Params: { id: string } }>('/api/comments/:id/retry', request => core.comments().retryNotification(request.params.id));
  app.delete<{ Params: { id: string } }>('/api/comments/:id', request => core.comments().remove(request.params.id));
  app.get('/api/settings', () => clientSettings(core.settings()));
  app.put('/api/settings/obsidian', request => core.saveObsidianSetting(request.body));
  app.patch('/api/settings/site', request => core.saveSiteSettings(request.body));
  app.patch('/api/settings/service', request => core.saveServiceSettings(request.body));
  app.post('/api/categories/reassign', assistant, request => core.reassignCategories(request.body));
  app.post('/api/integrations/test', request => core.testIntegration(request.body));
  app.get('/api/appearance', assistant, () => core.appearance());
  app.patch('/api/appearance', assistant, request => core.patchAppearance(request.body));
  app.post('/api/appearance/sample', assistant, request => core.sampleColors(request.body));
  app.post('/api/publish/plan', assistant, request => {
    const { full, ...target } = z.looseObject({ full: z.boolean().optional() }).parse(request.body ?? {});
    const plan = core.publishPlan(Object.keys(target).length ? target : undefined);
    return full === false ? summarizePublishPlan(plan) : plan;
  });
  app.post('/api/publish/confirm', request => core.preparePublish(request.body));
  app.get('/api/publish/warm', () => {
    warmPublication(core.publishPlan());
    return { warming: true };
  });
  app.get('/api/publish/status', () => core.publishProgress ?? null);
  app.get<{ Params: { id: string } }>('/api/publish/log/:id', request => core.publishLog(request.params.id));
  app.post('/api/publish', request => core.publish(request.body, error => app.log.error(error)));
  app.get<{ Params: { id: string }; Querystring: { poster?: string; thumb?: string } }>('/api/media/:id/file', assistant, async (request, reply) => {
    const result = await core.mediaFile(request.params.id, !!request.query.poster, request.query.thumb === '1');
    if (result.url) return reply.redirect(result.url);
    return reply.type(lookup(result.file!) ?? 'application/octet-stream').send(createReadStream(result.file!));
  });
  app.get<{ Params: { file: string }; Querystring: { poster?: string; thumb?: string } }>('/api/assets/:file', async (request, reply) => {
    const result = await core.assetFile(request.params.file, !!request.query.poster, request.query.thumb === '1');
    if (result.url) return reply.redirect(result.url);
    return reply.type(lookup(result.file!) ?? 'application/octet-stream').send(createReadStream(result.file!));
  });
  app.get('/api/obsidian/image', assistant, (request, reply) => {
    const image = core.noteImage(request.query);
    return reply.type(lookup(image.name) ?? 'application/octet-stream').send(image.bytes);
  });
  app.get<{ Querystring: { force?: string } }>('/api/cloudflare/accounts', request => {
    if (request.query.force === '1') core.cloudflare.invalidateAuth();
    return accounts();
  });
  app.post('/api/cloudflare/login', request => {
    const { mode } = z.object({ mode: z.enum(['browser', 'device']).default('browser') }).parse(request.body ?? {});
    core.cloudflare.invalidateAuth();
    return authorization.start(mode);
  });
  app.get('/api/cloudflare/login', () => authorization.status);
  app.delete('/api/cloudflare/login', () => authorization.stop());
  app.post('/api/preview', assistant, async request => {
    const result = await core.openPreview(request.body);
    return { ...result, studioUrl: `http://${request.headers.host}/` };
  });
  app.post('/api/open-sidebar', assistant, async (request, reply) => {
    const { session, skipSelection } = z.object({ session: sessionSchema, skipSelection: z.boolean().default(false) }).parse(request.body);
    const controller = new AbortController();
    const cancel = () => controller.abort();
    reply.raw.once('close', cancel);
    try { return { ...await core.openSidebar(session, skipSelection, controller.signal), studioUrl: `http://${request.headers.host}/` }; }
    finally { reply.raw.removeListener('close', cancel); }
  });
  app.delete('/api/preview', assistant, request => {
    const session = z.object({ session: sessionSchema.optional() }).parse(request.body ?? {}).session;
    if (request.headers.authorization) {
      if (!session) throw new StudioError(400, '请指定要关闭的预览会话');
      core.endSession(session);
      if (windows.size) return { stopped: false, message: '工作台窗口仍在使用预览，已关闭当前会话' };
      if (core.sessions.size) return { stopped: false, message: '其他会话仍在使用预览，已关闭当前会话' };
    }
    return core.stopPreview(session);
  });
  app.get('/api/selection', assistant, request => core.selection(z.object({ session: sessionSchema.default('local') }).parse(request.query).session));
  app.post('/api/selection/quote', assistant, request => {
    const { session, shareId, result } = z.object({ session: sessionSchema, shareId: z.number().int().positive(), result: z.enum(['claim', 'consumed', 'retry']) }).parse(request.body);
    return { accepted: core.preview.quoteSelection(session, shareId, result) };
  });
  app.delete('/api/selection', assistant, request => {
    const { session } = z.object({ session: sessionSchema.default('local') }).parse(request.body ?? {});
    core.preview.clearSelection(session, true);
    return { cleared: true };
  });
  app.post('/api/system/pick-directory', async () => ({ directory: await pickDirectory() ?? null }));
  app.post('/api/workspace/inspect', request => inspectWorkspace(workspaceInput.parse(request.body).directory));
  app.post('/api/workspace/switch', async request => {
    if (core.isPublishing || hasActivePublishLock(core.store.root)) throw new StudioError(409, '请在发布完成后切换站点');
    const directory = initializeWorkspace(switchInput.parse(request.body));
    if (options.envFile) saveWorkspaceDirectory(options.envFile, directory);
    unbind();
    for (const client of eventClients.keys()) client.end();
    eventClients.clear();
    stopWatching?.();
    const previous = core;
    await previous.close();
    core = makeCore(directory, true);
    stopWatching = app.server.listening ? mountWorkspace() : undefined;
    bind();
    return { directory, workspaceId: core.workspaceId };
  });

  function warmPublication(plan: ReturnType<CairnCore['publishPlan']> | undefined) {
    const target = plan?.target ?? plan?.last;
    if (target) {
      void core.cloudflare.inspectWorker(target.accountId, target.worker).catch(() => {});
      void accounts().then(items => core.cloudflare.cacheAccounts(items)).catch(() => {});
    }
  }

  function bootstrap() {
    const overview = core.overview();
    warmPublication(overview.publication);
    return overview;
  }

  if (options.clientDirectory) {
    const index = readFileSync(join(options.clientDirectory, 'index.html'), 'utf8');
    app.get('/', (_request, reply) => {
      const data = JSON.stringify(bootstrap()).replaceAll('<', '\\u003c');
      return reply.header('Cache-Control', 'no-store').type('text/html').send(index.replace('</body>', () =>
        `<script type="application/json" id="cairn-overview">${data}</script></body>`));
    });
    await app.register(serveStatic, { root: options.clientDirectory, index: false });
  }
  else app.get('/', (_request, reply) => reply.type('text/html').send('<!doctype html><html lang="zh-CN"><title>Cairn Studio</title>Cairn Studio</html>'));
  return app;
}
