import { createReadStream, existsSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import Fastify from 'fastify';
import type { FastifyRequest } from 'fastify';
import multipart from '@fastify/multipart';
import serveStatic from '@fastify/static';
import { lookup } from 'mrmime';
import { z } from 'zod';
import { artalkBaseUrl, ContentValidationError, siteSchema } from '@cairn/shared';
import { collections, isWritingCollection, workspaceHeader, writingPages } from '../contracts.ts';
import type { Collection, Entry, MediaImportResult, Overview } from '../contracts.ts';
import { homeFieldLabel, homeFieldNames, homeFieldValue, setHomeField } from '../home-fields.ts';
import { hash, StudioError } from './fs-utils.ts';
import { importMoerise, moeriseConfigured, moeriseNotes, translate } from './external.ts';
import { integrations, overviewStats, sitePulse, testIntegration } from './insights.ts';
import { readSettings, saveSettings, settingsSchema } from './local-settings.ts';
import { hasFfmpeg, MediaLibrary, mediaFile, r2Client } from './media.ts';
import { importObsidian } from './obsidian.ts';
import type { ImportFile } from './obsidian.ts';
import { LocalCommands } from './local-commands.ts';
import type { Connection } from './local-commands.ts';
import { Preview } from './preview.ts';
import { contentGit, contentStatus, describeChange, pendingChanges, preparePublication, publish, pushContent, validate } from './publish.ts';
import { ContentStore, kinds, saveSchema } from './store.ts';
import { initializeWorkspace, inspectWorkspace, isExampleWorkspace, pickDirectory, saveWorkspaceDirectory, switchInput, workspaceInput } from './workspace.ts';

const fieldNames: Record<string, string> = {
  name: '站点名称', url: '网址', bilingual: '英文版开关', showReadTime: '阅读时间开关', greeting: '首屏问候', description: '简介',
  email: '联系邮箱', title: '标题', subtitle: '副标题', note: '短评', gotyQuote: '年度寄语', label: '名称', text: '正文', body: '正文',
  slug: '自定义链接', category: '分类', articleCategories: '文章分类', albumCategories: '影集分类', date: '日期', year: '年份',
  whispers: '耳语', social: '社交外链', footer: '页脚链接', icon: '平台', id: '条目标识', keys: '要发布的内容',
  websiteId: 'Umami 网站标识', scriptUrl: '统计脚本地址', umamiToken: 'Umami 访问令牌', mode: '统计模式',
  server: 'Artalk 服务地址', site: '站点标识', baseUrl: '服务地址', token: '访问令牌', tag: '导入标签',
  publicBaseUrl: '公开媒体域名', accountId: '账户标识', bucket: '存储桶', accessKeyId: '访问密钥标识', secretAccessKey: '访问密钥',
  apiKey: '翻译密钥', model: '模型名称', directory: '数据目录', obsidianDirectory: 'Obsidian 仓库目录',
  mediaId: '媒体', coverMediaId: '封面', avatarMediaId: '头像', heroMediaId: '主视觉', posterMediaId: '视频封面',
  featured: '首页精选', status: '发布状态', order: '排序', file: '媒体文件', width: '宽度', height: '高度', duration: '时长',
};

function validationMessage(error: unknown, directory: string) {
  const cause = error instanceof Error ? error.cause : undefined;
  const validation = error instanceof z.ZodError ? error : cause instanceof z.ZodError ? cause : undefined;
  if (!validation) return;
  function translate(issue: z.core.$ZodIssue, parent: PropertyKey[] = []): string[] {
    const path = [...parent, ...issue.path];
    if (issue.code === 'invalid_union' && issue.errors.some(errors => errors.length)) {
      const choices = issue.errors.filter(errors => errors.length);
      const closest = choices.find(errors => !errors.some(item => item.path.at(-1) === 'status')) ?? choices[0];
      return closest.flatMap(item => translate(item, path));
    }
    const field = path.findLast(key => typeof key === 'string' && Object.hasOwn(fieldNames, key));
    const name = typeof field === 'string' ? fieldNames[field] : '内容';
    if (issue.code === 'custom') {
      if (issue.message === 'At least one translation is required') return [name === '内容' ? '请填写正文' : `请填写${name}`];
      if (issue.message === 'Category identifiers must be unique') return [`${name}有重复条目`];
      if (field === 'slug') return ['这个自定义链接已保留，请换一个'];
      if (path.at(-1) === 'moerise') return ['请填写 Moerise 服务地址和令牌'];
    }
    if (issue.code === 'invalid_format') {
      if (issue.format === 'url') return [`请输入完整的${name}，以 http:// 或 https:// 开头`];
      if (issue.format === 'email') return ['请输入有效的邮箱地址'];
      if (issue.format === 'date') return ['请选择有效的日期'];
      if (field === 'slug') return ['自定义链接请使用小写字母、数字和连字符'];
      return [`请检查${name}的格式`];
    }
    if (issue.code === 'too_small') return [issue.origin === 'array' ? `请至少选择或填写 ${issue.minimum} 项${name}`
      : issue.origin === 'number' ? `${name}不能小于 ${issue.minimum}` : `请填写${name}`];
    if (issue.code === 'too_big') return [`${name}超出允许范围`];
    if (issue.code === 'invalid_type' && issue.expected === 'string') return [`请填写${name}`];
    return [`请检查${name}`];
  }
  const source = error instanceof ContentValidationError ? relative(directory, error.source).split(sep).join('/') : '';
  return [...new Set(validation.issues.flatMap(issue => translate(issue)))].map(message => source ? `${source}：${message}` : message).join('\n');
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

export async function createApp(options: { directory: string; clientDirectory?: string; envFile?: string; configuredDirectory?: boolean;
  localOwner?: Connection['owner']; ffmpeg?: boolean; fetcher?: typeof fetch; makeR2?: typeof r2Client }) {
  const app = Fastify({ bodyLimit: 8 * 1024 * 1024 });
  let store = new ContentStore(options.directory);
  let workspaceId = hash(store.root);
  const ffmpeg = options.ffmpeg ?? await hasFfmpeg();
  const mediaLibrary = (content: ContentStore) => new MediaLibrary(content, ffmpeg, undefined, options.makeR2);
  let library = mediaLibrary(store);
  let usingExampleContent = !options.configuredDirectory && isExampleWorkspace(store.root);
  const preview = new Preview();
  const local = options.localOwner && new LocalCommands();
  const bindLocal = () => {
    if (!local) return;
    const address = app.server.address() as { port: number };
    local.bind(store, address.port, options.localOwner!);
  };
  const settings = () => readSettings(store.root);
  const fetcher = options.fetcher ?? fetch;
  let publishing = false;
  let writes = 0;
  const readOnly = new Set(['/api/publish/prepare', '/api/preview', '/api/translate', '/api/integrations/test',
    '/api/system/pick-directory', '/api/workspace/inspect']);

  app.addHook('onRoute', route => {
    if (![route.method].flat().some(method => ['POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) ||
        !route.url.startsWith('/api/') || readOnly.has(route.url)) return;
    const handler = route.handler;
    const exclusive = route.url === '/api/publish' || route.url === '/api/push';
    route.handler = async function (request, reply) {
      if (publishing) throw new StudioError(503, '正在发布，请稍后重试。');
      if (exclusive && writes) throw new StudioError(503, '内容正在保存，请稍后发布。');
      if (exclusive) publishing = true;
      else writes++;
      try { return await handler.call(this, request, reply); }
      finally {
        if (exclusive) publishing = false;
        else writes--;
      }
    };
  });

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
  app.addHook('onListen', async () => bindLocal());
  app.addHook('onClose', async () => { await preview.stop(); if (local) { local.unbind(); await local.visitor.stop(); } });
  if (local) app.post('/local/cairn', async (request, reply) => {
    const action = (request.body as { action?: string } | undefined)?.action;
    if (publishing && ['apply', 'undo'].includes(action ?? '')) throw new StudioError(503, '正在发布，请稍后继续编辑。');
    const result = await local.run(store, preview, request.headers.authorization, request.body);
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

  app.get('/api/overview', async (): Promise<Overview> => {
    if (local) local.openedStudio();
    const store = library.store;
    const id = workspaceId;
    const example = usingExampleContent;
    const git = existsSync(store.root) ? await contentGit(store.root) : { enabled: false };
    const status = git.enabled ? await contentStatus(store.root) : undefined;
    const issues: string[] = [];
    let publication: ReturnType<typeof validate> | undefined;
    try { publication = validate(store); } catch (error) { issues.push(...(validationMessage(error, store.root) ?? (error as Error).message).split('\n').filter(Boolean)); }
    const read = <T>(load: () => T, fallback: T) => { try { return load(); } catch (error) { if (!issues.length) throw error; return fallback; } };
    const entries = publication?.entries.filter((entry): entry is Entry<Collection> => collections.some(kind => kind === entry.kind))
      ?? collections.flatMap(kind => read(() => store.list(kind), []));
    const pending = publication ? pendingChanges(store, status, publication) : [];
    let config: ReturnType<typeof readSettings> = {};
    try { config = readSettings(store.root); } catch (error) { issues.push(validationMessage(error, store.root) ?? (error as Error).message); }
    const siteEntry = read(() => store.get('site', 'index'), undefined);
    const site = siteEntry?.data;
    const counts = Object.fromEntries(collections.map(kind => [kind, 0])) as Overview['counts'];
    const mediaSummary = { total: 0, r2Published: 0, r2Pending: 0, local: 0 };
    for (const { kind, data } of entries) {
      counts[kind]++;
      if (kind !== 'media') continue;
      mediaSummary.total++;
      if (data.objectKey && data.status === 'published') mediaSummary.r2Published++;
      else if (config.r2 && 'file' in data && publication?.draftMedia.has(data.id)) mediaSummary.r2Pending++;
      else mediaSummary.local++;
    }
    const albumDates = new Map<string, string>();
    const recent: Overview['recent'] = [];
    for (const entry of [...entries, ...writingPages.map(kind => store.get(kind, 'index')), read(() => store.get('now', 'index'), undefined)]) {
      if (!entry || entry.kind === 'media' || (!entry.saved && !(entry.kind === 'now' && siteEntry))) continue;
      const { kind, key, label, draft } = describeChange(entry);
      const files = store.files(kind, key);
      if (kind === 'now') files.push('site.json');
      const updatedAt = Math.max(...files.map(file => statSync(store.path(file), { throwIfNoEntry: false })?.mtimeMs ?? 0));
      if (kind === 'gallery') albumDates.set(key, new Date(updatedAt).toISOString());
      recent.push({ kind, key, label: kind === 'now' ? '首页' : label, status: draft ? 'draft' : 'published', updatedAt });
    }
    recent.sort((a, b) => b.updatedAt - a.updatedAt);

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
    return { contentDirectory: store.root, workspaceId: id, usingExampleContent: example, siteName: site?.name, avatarMediaId: site?.avatarMediaId,
      bilingual: site?.bilingual ?? true, mediaSummary, recent: recent.slice(0, 5), services,
      counts, ...overviewStats(entries, albumDates), issues, sections: site?.sections, pending, git,
      previewUrl: preview.url, ffmpeg, r2: !!config.r2, moerise: moeriseConfigured(config.moerise), translation: !!config.translation };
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
  app.put<{ Params: { kind: string; key: string } }>('/api/entities/:kind/:key', request => {
    const kind = kinds.parse(request.params.kind);
    if (kind === 'media') throw new StudioError(400, '请使用媒体库导入媒体');
    const { key } = request.params;
    const input = saveSchema.parse(request.body);
    if (isWritingCollection(kind)) {
      const status = store.get(kind, key)?.data.status ?? 'draft';
      input.data = { ...z.looseObject({}).parse(input.data), status };
    }
    return store.save(kind, key, input);
  });
  app.patch('/api/home', request => {
    const changes = z.array(z.strictObject({ field: z.enum(homeFieldNames), before: z.json(), value: z.json() })).parse(request.body);
    const site = store.site();
    for (const { field, before, value } of changes) {
      const current = JSON.stringify(homeFieldValue(site, field));
      if (current !== JSON.stringify(before) && current !== JSON.stringify(value)) {
        throw new StudioError(409, `「${homeFieldLabel(field)}」已在别处修改。你的输入已保留。`);
      }
    }
    const heroMediaId = site.heroMediaId;
    for (const { field, value } of changes) setHomeField(site, field, value);
    if (site.heroMediaId !== heroMediaId) delete site.heroAlt;
    return store.save('site', 'index', { data: site });
  });
  app.delete<{ Params: { kind: string; key: string } }>('/api/entities/:kind/:key', async request => {
    const kind = z.enum(collections).parse(request.params.kind);
    if (kind === 'media') {
      const { referencesRemovedOnline } = z.object({ referencesRemovedOnline: z.boolean().optional() }).parse(request.body ?? {});
      await library.remove(request.params.key, settings().r2, referencesRemovedOnline);
    } else store.remove(kind, request.params.key);
    return { removed: true };
  });

  app.put<{ Params: { kind: string } }>('/api/order/:kind', request =>
    store.reorder(z.enum(['games', 'gallery']).parse(request.params.kind), z.array(z.string()).min(2).parse(request.body)));

  app.get<{ Params: { id: string }; Querystring: { poster?: string } }>('/api/media/:id/file', (request, reply) => {
    const entry = store.get('media', request.params.id) ?? store.list('media').find(entry => entry.data.id === request.params.id);
    if (!entry) throw new StudioError(404, '媒体不存在');
    if (request.query.poster && entry.data.kind === 'video') return reply.redirect(`/api/media/${encodeURIComponent(entry.data.posterMediaId)}/file`);
    if ('url' in entry.data) return reply.redirect(entry.data.url);
    const file = mediaFile(store, entry.data.file);
    if (!existsSync(file)) throw new StudioError(404, '媒体文件不存在');
    return reply.type(lookup(entry.data.file) ?? 'application/octet-stream').send(createReadStream(file));
  });
  app.get('/api/media/referenced', () => [...new Set([...store.references().values()].flatMap(ids => [...ids]))]);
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
        result.imported.push({ name, entry: await target.import(bytes, name, r2) });
      } catch (error) {
        const message = error instanceof StudioError ? error.message : validationMessage(error, target.store.root) ?? '无法导入文件';
        result.failed.push({ name, message });
      }
    }
    if (!result.imported.length && !result.failed.length) throw new StudioError(400, '请选择文件');
    return result;
  });
  app.post('/api/obsidian/import', async request => {
    const target = library;
    const config = settings();
    return importObsidian(await uploaded(request), target, config);
  });
  app.get('/api/moerise', () => {
    const config = settings().moerise;
    if (!config) throw new StudioError(400, '请先在设置中启用 Moerise');
    return moeriseNotes(config, library, fetcher);
  });
  app.post('/api/moerise/import', request => importMoerise(z.array(z.string()).parse(request.body), settings(), library, fetcher));
  app.post('/api/translate', async request => ({
    text: await translate(z.string().trim().min(1).parse(request.body), settings().translation, fetcher),
  }));
  app.get('/api/settings', settings);
  app.put('/api/settings', request => saveSettings(store.root, request.body));
  app.put('/api/settings/obsidian', request => {
    const { obsidianDirectory } = settingsSchema.pick({ obsidianDirectory: true }).parse(request.body);
    return saveSettings(store.root, { ...settings(), obsidianDirectory }, { verifyObsidian: true });
  });
  app.put('/api/settings/all', request => {
    const { site, local } = z.object({ site: saveSchema, local: settingsSchema }).parse(request.body);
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
  app.post('/api/categories/reassign', request => {
    const { site, moves } = z.object({ site: saveSchema, moves: z.record(z.string(), z.record(z.string(), z.string())) }).parse(request.body);
    return store.save('site', 'index', site, moves);
  });
  app.post('/api/integrations/test', request => {
    const { service, config, umami } = z.object({ service: z.enum(integrations), config: settingsSchema,
      umami: siteSchema.shape.umami.optional() }).parse(request.body);
    return testIntegration(service, config, umami ?? { mode: 'disabled' }, fetcher, options.makeR2);
  });
  const emptyInput = z.strictObject({});
  const publishInput = emptyInput.extend({ promote: z.strictObject({ kind: z.enum(['articles', 'gallery']), key: z.string().min(1) }).optional() });
  function parseAction<T>(schema: z.ZodType<T>, request: FastifyRequest) {
    const result = schema.safeParse(request.body === undefined ? {} : request.body);
    if (!result.success) throw new StudioError(400, '操作参数无效，请刷新工作台后重试。');
    return result.data;
  }
  app.post('/api/publish/prepare', request => preparePublication(store, parseAction(publishInput, request), !!settings().r2));
  app.post('/api/publish', request => publish(store, parseAction(publishInput, request), settings().r2, options.makeR2));
  app.post('/api/push', async () => { await pushContent(store.root); return { pushed: true }; });
  app.post('/api/preview', async request => {
    parseAction(emptyInput, request);
    return { url: await preview.start(store.root) };
  });
  app.delete('/api/preview', async request => {
    parseAction(emptyInput, request);
    await preview.stop();
    return { stopped: true };
  });
  app.post('/api/system/pick-directory', async () => ({ directory: await pickDirectory() ?? null }));
  app.post('/api/workspace/inspect', request => inspectWorkspace(workspaceInput.parse(request.body).directory));
  app.post('/api/workspace/switch', async request => {
    const directory = initializeWorkspace(switchInput.parse(request.body));
    if (options.envFile) saveWorkspaceDirectory(options.envFile, directory);
    local?.unbind();
    store = new ContentStore(directory);
    const id = workspaceId = hash(directory);
    library = mediaLibrary(store);
    usingExampleContent = false;
    await preview.stop();
    if (local) { await local.visitor.stop(); bindLocal(); }
    return { directory, workspaceId: id };
  });

  if (options.clientDirectory) await app.register(serveStatic, { root: options.clientDirectory });
  else app.get('/', (_request, reply) => reply.type('text/html').send('<!doctype html><html lang="zh-CN"><title>Cairn Studio</title>Cairn Studio</html>'));
  return app;
}
