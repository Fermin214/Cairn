import { execFile, execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import * as fs from 'node:fs';
import { get as httpGet } from 'node:http';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { parseEnv, promisify } from 'node:util';
import { DeleteObjectCommand, HeadBucketCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { exampleContentDirectory, loadAllContent, loadContent, repositoryRoot } from '@cairn/shared/node';
import { bundleMediaPath, markdownMedia, parseMarkdownFile, sectionVisibility, umamiEnabled, writeBundleFile, splitMarkdown, missingMarkdownImages, noteSchema } from '@cairn/shared';
import exifr from 'exifr';
import sharp from 'sharp';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LocalSettings, MediaImportResult, Overview } from '../src/contracts.ts';
import * as siteEngine from '@cairn/site/engine';
import { workspaceHeader } from '../src/contracts.ts';
import { createApp } from '../src/server/app.ts';
import { cfError } from '../src/server/cloudflare.ts';
import { CairnCore } from '../src/server/core.ts';
import { prepareMoerise, moeriseNotes, translate } from '../src/server/external.ts';
import { assertInsideRoot, hasActivePublishLock, hash, publishLockFile, writeJson } from '../src/server/fs-utils.ts';
import { settingsSchema } from '../src/contracts.ts';
import { moeriseConfigured, r2Configured, readSettings, saveSettings, translationConfigured } from '../src/server/local-settings.ts';
import { callApi, connectionFor } from '../src/server/connection.ts';
import { detectFfmpeg, hasFfmpeg, runFile } from '../src/server/ffmpeg.ts';
import { MediaLibrary, mediaFile } from '../src/server/media.ts';
import { ObsidianMigration } from '../src/server/migration.ts';
import { overviewStats } from '../src/server/insights.ts';
import { overview } from '../src/server/overview.ts';
import { describeChange, preparePublish, validate } from '../src/server/publish.ts';
import { Preview } from '../src/server/preview.ts';
import { publishError } from '../src/server/publish-log.ts';
import { ContentStore } from '../src/server/store.ts';
import { inspectWorkspace, pickDirectory, saveWorkspaceDirectory } from '../src/server/workspace.ts';

vi.mock('node:fs', { spy: true });

const examples = join(repositoryRoot, 'examples', 'content');
const r2: NonNullable<LocalSettings['r2']> = {
  enabled: true, accountId: 'fixture', bucket: 'fixtures', accessKeyId: 'fixture-id', secretAccessKey: 'fixture-key', publicBaseUrl: 'https://media.example',
};
const png = () => sharp({ create: { width: 32, height: 20, channels: 3, background: '#2f5e4e' } }).png().toBuffer();
const asResponse = (image: Buffer) => new Response(new Uint8Array(image), { headers: { 'Content-Type': 'image/png' } });
let directory: string;
let store: ContentStore;
let library: MediaLibrary;
const workspaceHeaders = (root = directory, host = 'localhost') => ({ host, origin: `http://${host}`, [workspaceHeader]: hash(root) });

async function postFiles(app: Awaited<ReturnType<typeof createApp>>, path: string, files: { name: string; bytes: Buffer }[], headers = workspaceHeaders()) {
  const form = new FormData();
  for (const { name, bytes } of files) form.append('files', new Blob([new Uint8Array(bytes)]), encodeURIComponent(name));
  const request = new Request(`http://127.0.0.1/api/${path}`, { method: 'POST', body: form });
  return app.inject({ url: `/api/${path}`, method: 'POST',
    headers: { ...headers, 'content-type': request.headers.get('content-type')! }, payload: Buffer.from(await request.arrayBuffer()) });
}

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'cairn-studio-test-'));
  cpSync(examples, directory, { recursive: true });
  store = new ContentStore(directory);
  library = new MediaLibrary(store, false);
});
afterEach(() => rmSync(directory, { recursive: true, force: true }));


function draftArticle(id: string, body: string) {
  return store.save('articles', id, { body: { zh: body }, data: {
    id, slug: id, title: { zh: '草稿文章' }, description: { zh: '简介' }, date: '2026-12-10', category: 'essay', status: 'draft',
  } });
}

describe('本机 API 与内容文件', () => {
  it('preparePublish 优先带回账号名称缓存，账号列表失败不阻塞准备发布', async () => {
    const target = { accountId: '0123456789abcdef0123456789abcdef', worker: 'cairn-site' };
    const inspectWorker = vi.fn().mockResolvedValue(undefined);
    const cachedCloud = {
      cachedAccountName: vi.fn().mockReturnValue('缓存账号'), cacheActive: () => true,
      listAccounts: vi.fn().mockRejectedValue(new Error('network')), inspectWorker,
    };
    const cached = await preparePublish(store, target, cachedCloud as never);
    expect(cached.accountName).toBe('缓存账号');
    expect(cachedCloud.listAccounts).not.toHaveBeenCalled();

    const staleCloud = {
      cachedAccountName: vi.fn().mockReturnValue(undefined), cacheActive: () => true,
      listAccounts: vi.fn().mockRejectedValue(new Error('network')), inspectWorker,
    };
    const prepared = await preparePublish(store, target, staleCloud as never);
    expect(prepared.accountName).toBeUndefined();
    expect(prepared.verification).toMatchObject({ state: 'new' });
  });
  it('切站和新工作台直接复用进程级 FFmpeg 探测结果', async () => {
    const detected = detectFfmpeg();
    expect(detectFfmpeg()).toBe(detected);
    const state = await detected ? 'available' : 'unavailable';
    const app = await createApp({ directory });
    try {
      expect((await app.inject('/api/overview')).json().ffmpegState).toBe(state);
      const other = join(directory, '另一站');
      const switched = await app.inject({ method: 'POST', url: '/api/workspace/switch', headers: workspaceHeaders(),
        payload: { directory: other, site: { name: '另一站', url: '', bilingual: false } } });
      expect(switched.statusCode).toBe(200);
      expect((await app.inject('/api/overview')).json().ffmpegState).toBe(state);
    } finally { await app.close(); }
  });

  it('删除远程媒体和保存 Obsidian 设置都会广播工作区变化', async () => {
    const changes: unknown[] = [];
    const core = new CairnCore(directory, { ffmpeg: false, changed: (_store, change) => changes.push(change) });
    const removeRemote = vi.spyOn(core.library, 'removeRemote').mockResolvedValue({ removed: true });
    await expect(core.deleteRemoteMedia({ objectKey: 'media/remote', confirmed: true })).resolves.toEqual({ removed: true });
    expect(removeRemote).toHaveBeenCalledExactlyOnceWith('media/remote', undefined);
    expect(changes).toContainEqual(expect.objectContaining({ kind: 'media', source: 'studio' }));

    const vault = join(directory, 'Obsidian Vault');
    mkdirSync(vault);
    await core.saveObsidianSetting({ obsidianDirectory: vault });
    expect(changes).toContainEqual(expect.objectContaining({ kind: 'workspace', source: 'studio' }));
    expect(readSettings(directory).obsidianDirectory).toBe(vault);
  });

  it('发布变更、最近编辑与回收站共用规范化的动态摘要', () => {
    const text = `**松林**\t  散步\n\n${'路'.repeat(153)}🌲尾字`;
    store.writeJson('notes/long-note.json', { id: 'long-note', date: '2026-12-10', status: 'draft', text: { zh: text } });
    const newest = new Date('2035-01-01T00:00:00Z');
    utimesSync(store.path('notes/long-note.json'), newest, newest);
    const entry = store.get('notes', 'long-note')!;
    const label = '松林 散步';
    expect(describeChange(entry, store).label).toBe(label);
    expect(overview(store, 'fixture', false, false).recent).toContainEqual(expect.objectContaining({ key: entry.key, label, status: 'draft' }));
    store.moveToTrash('notes', entry.key);
    expect(store.trash()).toContainEqual(expect.objectContaining({ key: entry.key, label }));
  });

  it('回收站保留视频和封面引用，拒绝覆盖同名条目，清空后解除保护', async () => {
    const core = new CairnCore(directory, { ffmpeg: false });
    const poster = (await library.prepareImage(await png()))().data;
    store.writeAsset('trashed.mp4', Buffer.from('video'));
    store.writeJson('media/trashed-video.json', { id: 'trashed-video', kind: 'video', file: 'trashed.mp4', width: 32, height: 20, duration: 1, posterMediaId: poster.id });
    const data = { id: 'trashed-note', date: '2026-12-10', status: 'draft', text: {}, images: [{ mediaId: 'trashed-video', title: {} }] };
    store.save('notes', data.id, { data });
    await core.delete('notes', data.id);
    const [trashed] = core.trash();
    expect(trashed.mediaIds).toEqual(expect.arrayContaining(['trashed-video', poster.id]));
    expect(core.referencedMedia()).toEqual(expect.arrayContaining(['trashed-video', poster.id]));
    store.save('notes', data.id, { data: { ...data, text: { zh: '同名新稿' }, images: [] } });
    await expect(core.restoreTrash(trashed.id)).rejects.toMatchObject({ statusCode: 409 });
    store.removeFile(`notes/${data.id}.json`);
    await expect(core.restoreTrash(trashed.id)).resolves.toMatchObject({ data: { images: data.images } });
    await core.delete('notes', data.id);
    await core.clearTrash();
    expect(await core.removeLocalMedia(['trashed-video'])).toEqual({ removed: ['trashed-video', poster.id], kept: [] });
  });
  it('动态保存统一媒体字段并扫描正文引用', () => {
    const data = { id: 'rich-note', date: '2026-12-10', text: {}, status: 'published' as const };
    const old = { mediaId: 'alley', title: {} };
    const next = { mediaId: 'pine', title: {} };
    store.writeJson('media/pine.json', { id: 'pine', file: 'pine.png', kind: 'image', width: 32, height: 20 });
    store.writeJson('media/clip.json', { id: 'clip', file: 'clip.mp4', kind: 'video', width: 32, height: 20, posterMediaId: 'pine', duration: 1 });
    expect(noteSchema.parse(data).images).toEqual([]);
    expect(noteSchema.parse({ ...data, images: [next] }).images).toEqual([next]);
    expect(noteSchema.safeParse({ ...data, images: Array(10).fill(old) }).success).toBe(false);
    expect(noteSchema.safeParse({ ...data, images: Array(9).fill(old) }).success).toBe(true);
    expect(store.save('notes', data.id, { data: { ...data, images: [old] } }).data).toEqual({ ...data, images: [old] });
    store.writeJson(`notes/${data.id}.json`, { ...data, images: [next] });
    expect(store.references().get(`notes/${data.id}.json`)).toEqual(new Set(['pine']));
    store.save('notes', data.id, { data: { ...data, images: [next], text: { zh: '---\n今天想看一会书。\n---\n\n![照片](../assets/alley.jpg)' } } });
    expect(store.references().get(`notes/${data.id}.json`)).toEqual(new Set(['pine', 'alley']));
    expect(store.save('notes', data.id, { data: { ...data, images: [] } }).data.images).toEqual([]);
    const clip = { mediaId: 'clip', title: {} };
    expect(() => store.save('notes', data.id, { data: { ...data, images: [old, clip] } })).toThrow('动态仅支持 1–9 张图片，或 1 段视频');
    expect(() => store.save('notes', data.id, { data: { ...data, images: [clip, clip] } })).toThrow('动态仅支持 1–9 张图片，或 1 段视频');
    expect(store.save('notes', data.id, { data: { ...data, images: [clip] } }).data.images).toEqual([clip]);
  });
  it('公开内容随工作区失效刷新，撤回文章后取消放行其专用图片', () => {
    store.cached = true;
    store.writeText('assets/preview-only.jpg', 'image fixture');
    const article = draftArticle('preview-article', '![照片](../../assets/preview-only.jpg)');
    expect(store.previewContent().assetPaths.has('preview-only.jpg')).toBe(false);
    store.save('articles', article.key, { ...article, data: { ...article.data, status: 'published' } });
    expect(store.previewContent().assetPaths.has('preview-only.jpg')).toBe(true);
    store.save('articles', article.key, article);
    expect(store.previewContent().assetPaths.has('preview-only.jpg')).toBe(false);
  });

  it('草稿自动保存只刷新该草稿的预览和概览，转公开后更新基础快照', async () => {
    const article = draftArticle('preview-article', '旧正文');
    const core = new CairnCore(directory, { ffmpeg: false });
    core.store.cached = true;
    const draft = { kind: 'articles', slug: article.key } as const;
    const base = core.store.previewContent();
    const published = core.store.publicContent();
    const first = core.store.draftContent(draft);
    const before = core.overview();
    expect(first.draftArticle?.body.zh).toBe('旧正文');
    const saved = await core.save(article.kind, article.key, { data: article.data, body: { zh: '更新了草稿正文' } });
    expect(core.store.previewContent()).toBe(base);
    expect(core.store.publicContent()).toBe(published);
    expect(core.store.draftContent(draft).draftArticle?.body.zh).toBe('更新了草稿正文');
    expect(core.overview().words).toBeGreaterThan(before.words);
    await core.save(article.kind, article.key, { data: { ...saved.data, status: 'published' } });
    expect(core.store.previewContent()).not.toBe(base);
    expect(core.store.publicContent().articles.find(item => item.id === article.key)?.body.zh).toBe('更新了草稿正文');
    expect(core.store.draftContent(draft).draftArticle).toBeUndefined();
  });

  it('外部修改站点文件后刷新概览缓存并推送 SSE', async () => {
    const app = await createApp({ directory, ffmpeg: false });
    const controller = new AbortController();
    const list = vi.spyOn(ContentStore.prototype, 'list');
    try {
      const address = await app.listen({ host: '127.0.0.1', port: 0 });
      const before: Overview = await fetch(`${address}/api/overview?window=writer`).then(response => response.json());
      expect(list).toHaveBeenCalled();
      list.mockClear();
      await fetch(`${address}/api/overview`).then(response => response.json());
      expect(list).not.toHaveBeenCalled();
      const site = () => fetch(`${address}/api/entities/site/index`).then(response => response.json());
      expect(await site()).toMatchObject({ data: { name: before.siteName } });
      const events = await fetch(`${address}/api/events?workspace=${before.workspaceId}`, {
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(3000)]),
      });
      const reader = events.body!.pipeThrough(new TextDecoderStream()).getReader();
      await reader.read();
      const note = store.list('notes')[0];
      const saved = await app.inject({ method: 'PUT', url: `/api/entities/notes/${encodeURIComponent(note.key)}?window=writer`,
        headers: workspaceHeaders(), payload: { data: { ...note.data, status: 'draft' }, baseRevision: note.revision } });
      expect(saved.statusCode).toBe(200);
      const written = (await reader.read()).value!;
      expect(JSON.parse(written.trim().slice('data: '.length))).toMatchObject({
        kind: 'notes', key: note.key, source: 'studio', originWindow: 'writer', revision: saved.json().revision,
      });
      writeJson(store.path('site.json'), { ...store.site(), name: '外部编辑后的站名' });
      const event = (await reader.read()).value!;
      expect(JSON.parse(event.trim().slice('data: '.length))).toMatchObject({
        kind: 'site', source: 'external', version: expect.any(Number),
      });
      expect(await site()).toMatchObject({ data: { name: '外部编辑后的站名' } });
      expect(await fetch(`${address}/api/overview`).then(response => response.json())).toMatchObject({ siteName: '外部编辑后的站名' });
    } finally { list.mockRestore(); controller.abort(); await app.close(); }
  });

  it('文件监听仅报告受管文件及目录的实际变化', () => {
    const watched = new ContentStore(directory, true);
    const bundle = 'articles/quiet-web-reading';
    writeFileSync(store.path('theme.css'), '');
    writeJson(store.path('theme.json'), {});
    writeJson(store.path('redirects.json'), {});
    watched.startWatching();
    writeFileSync(store.path(bundle + '/README.txt'), '本地维护说明');
    for (const file of [bundle + '/README.txt', bundle, bundle + '/index.md', 'articles', 'assets', 'assets/pine.jpg', 'theme.json', 'theme.css', 'redirects.json']) {
      expect(watched.externalChanges(file), file).toEqual([]);
    }
    const newest = new Date();
    utimesSync(store.path(bundle + '/index.md'), newest, newest);
    expect(watched.externalChanges(bundle + '/index.md')).toEqual([]);
    watched.writeText('theme.css', '/* 工作台写入 */');
    expect(watched.externalChanges('theme.css')).toEqual([]);
    for (const [file, kind] of [['theme.json', 'theme'], ['theme.css', 'theme'], ['redirects.json', 'workspace'], ['assets/pine.jpg', 'media']]) {
      fs.appendFileSync(store.path(file), '\n');
      expect(watched.externalChanges(file)).toEqual([kind]);
      expect(watched.externalChanges(file)).toEqual([]);
    }
    fs.renameSync(store.path(bundle), store.path('local-backup'));
    expect(watched.externalChanges('articles')).toContain('articles');
    expect(watched.get('articles', 'quiet-web-reading')).toBeUndefined();
    fs.renameSync(store.path('local-backup'), store.path(bundle));
    expect(watched.externalChanges(bundle)).toContain('articles');
    expect(watched.get('articles', 'quiet-web-reading')).toBeDefined();
    expect(watched.externalChanges('articles')).toEqual([]);
  });

  it('编辑窗口事件连接断开后从活跃窗口列表移除', async () => {
    const app = await createApp({ directory, ffmpeg: false });
    const controller = new AbortController();
    try {
      const address = await app.listen({ host: '127.0.0.1', port: 0 });
      const { workspaceId }: Overview = (await app.inject({ url: '/api/overview?window=writer' })).json();
      const status = await new Promise(resolve => {
        httpGet(`${address}/api/events?workspace=${workspaceId}&window=writer`, { signal: controller.signal, agent: false },
          response => resolve(response.statusCode)).on('error', () => resolve(undefined));
      });
      expect(status).toBe(200);
      const windows = () => app.inject({ url: '/api/studio/windows' }).then(response => response.json());
      expect(await windows()).toEqual(['writer']);
      controller.abort();
      await vi.waitFor(async () => expect(await windows()).toEqual([]));
    } finally { controller.abort(); await app.close(); }
  });

  it('发布日志只记录上游 HTTP 状态与脱敏网络错误码', () => {
    const reset = cfError({ stderr: 'fetch failed: ECONNRESET https://example.test?token=private' });
    expect(reset.statusCode).toBe(502);
    expect(JSON.stringify(publishError(reset))).toBe('{"code":"ECONNRESET"}');
    expect(publishError(cfError({ stderr: 'Status code: 503' })).status).toBe(503);
    expect(publishError(cfError({ stderr: 'Forbidden\nStatus code: 403' })).status).toBe(403);
  });

  it('助手令牌仅访问白名单接口，切站后旧令牌失效', async () => {
    const app = await createApp({ directory, localOwner: 'studio', ffmpeg: false });
    const other = join(directory, '另一站');
    try {
      await app.listen({ host: '127.0.0.1', port: 0 });
      const original = connectionFor(store)!;
      const headers = { authorization: `Bearer ${original.token}` };
      expect(await callApi(original, 'GET', '/api/connection')).toMatchObject({ id: hash(directory) });
      expect((await app.inject({ method: 'PUT', url: '/api/preferences', headers, payload: { raw: '## 翻译\n- 保留 Cairn\n' } })).statusCode).toBe(200);
      for (const [method, url] of [
        ['GET', '/api/events'], ['GET', '/api/overview'], ['GET', '/api/overview/pulse'],
        ['GET', '/api/studio/windows'], ['DELETE', '/api/studio/window'], ['POST', '/api/shutdown'],
        ['GET', '/api/trash'], ['POST', '/api/trash/fixture/restore'], ['DELETE', '/api/trash'],
        ['GET', '/api/media/remote'], ['DELETE', '/api/media/remote'], ['GET', '/api/assets/pine.jpg'],
        ['POST', '/api/translate'], ['GET', '/api/settings'], ['PUT', '/api/settings/obsidian'],
        ['PATCH', '/api/settings/site'], ['PATCH', '/api/settings/service'], ['POST', '/api/integrations/test'],
        ['POST', '/api/publish/confirm'], ['GET', '/api/publish/status'], ['GET', '/api/publish/log/fixture'], ['POST', '/api/publish'],
        ['GET', '/api/cloudflare/accounts'], ['POST', '/api/cloudflare/login'], ['GET', '/api/cloudflare/login'], ['DELETE', '/api/cloudflare/login'],
        ['POST', '/api/system/pick-directory'], ['POST', '/api/workspace/inspect'], ['POST', '/api/workspace/switch'],
      ] as const) {
        expect((await app.inject({ method, url, headers })).statusCode, `${method} ${url}`).toBe(403);
      }
      saveSettings(directory, { umamiToken: 'local-only-fixture' });
      for (const [method, url, payload] of [
        ['POST', '/api/site/update', { changes: { local: { umamiToken: 'denied' } } }],
        ['PATCH', '/api/home', { changes: [{ field: 'local', value: { umamiToken: 'denied' } }] }],
      ] as const) expect((await app.inject({ method, url, headers, payload })).statusCode).toBe(400);
      const site = await app.inject({ method: 'POST', url: '/api/site/update', headers, payload: { greeting: { zh: '纸上见' } } });
      expect(site.statusCode).toBe(200);
      expect(site.json().data).not.toHaveProperty('local');
      expect(site.body).not.toContain('local-only-fixture');
      expect(readSettings(directory).umamiToken).toBe('local-only-fixture');
      const switchTo = (from: string, to: string) => app.inject({ method: 'POST', url: '/api/workspace/switch',
        headers: workspaceHeaders(from), payload: { directory: to, site: { name: '另一站', url: '', bilingual: false } } });
      expect((await switchTo(directory, other)).statusCode).toBe(200);
      expect(connectionFor(store)).toBeUndefined();
      await expect(callApi(original, 'GET', '/api/connection')).rejects.toMatchObject({ statusCode: 403 });
      const next = connectionFor(new ContentStore(other))!;
      expect(next.token).not.toBe(original.token);
      expect(await callApi(next, 'GET', '/api/connection')).toMatchObject({ id: hash(other) });
      expect((await switchTo(other, directory)).statusCode).toBe(200);
      await expect(callApi(original, 'GET', '/api/connection')).rejects.toMatchObject({ statusCode: 403 });
      expect(await callApi(connectionFor(store)!, 'GET', '/api/connection')).toMatchObject({ id: hash(directory) });
    } finally { await app.close(); }
  });

  it('外部发布锁阻止切站，空闲的 CLI 预览仍可关闭', async () => {
    const app = await createApp({ directory, localOwner: 'cli', ffmpeg: false, accounts: async () => [] });
    try {
      await app.listen({ host: '127.0.0.1', port: 0 });
      writeJson(store.path(publishLockFile), { pid: process.pid, createdAt: Date.now(), token: 'live' });
      expect(hasActivePublishLock(directory)).toBe(true);
      const switched = await app.inject({ method: 'POST', url: '/api/workspace/switch', headers: workspaceHeaders(),
        payload: { directory: join(directory, '另一站'), site: { name: '另一站', url: '', bilingual: false } } });
      expect(switched.statusCode).toBe(409);
      const closed = await app.inject({ method: 'POST', url: '/api/shutdown',
        headers: { authorization: `Bearer ${connectionFor(store)!.token}` } });
      expect(closed.statusCode).toBe(200);
      expect(closed.json()).toEqual({ shutdown: true });
      expect(hasActivePublishLock(directory)).toBe(true);
    } finally { await app.close(); }
  });

  it('回收已退出进程的发布锁后允许切站', async () => {
    const app = await createApp({ directory, ffmpeg: false, accounts: async () => [] });
    const lock = store.path(publishLockFile);
    const pid = Number(execFileSync(process.execPath, ['-p', 'process.pid'], { encoding: 'utf8' }));
    const stale = { pid, createdAt: Date.now(), token: 'exited' };
    try {
      writeJson(lock, stale);
      expect(hasActivePublishLock(directory)).toBe(false);
      expect(existsSync(lock)).toBe(false);
      writeJson(lock, stale);
      const switched = await app.inject({ method: 'POST', url: '/api/workspace/switch', headers: workspaceHeaders(),
        payload: { directory: join(directory, '另一站'), site: { name: '另一站', url: '', bilingual: false } } });
      expect(switched.statusCode).toBe(200);
      expect(existsSync(lock)).toBe(false);
    } finally { await app.close(); }
  });

  it('助手可读发布清单，正式发布需要工作台权限', async () => {
    const accounts = vi.fn(async () => []);
    const app = await createApp({ directory, localOwner: 'studio', ffmpeg: false, accounts });
    try {
      await app.listen({ host: '127.0.0.1', port: 0 });
      const connection = connectionFor(store)!;
      const target = { accountId: 'a'.repeat(32), worker: 'fixture' };
      const plan = await callApi(connection, 'POST', '/api/publish/plan', target);
      expect(plan).toMatchObject({ target, contentDigest: expect.stringMatching(/^[a-f0-9]{64}$/) });
      expect(plan.verification).toBeUndefined();
      expect(accounts).not.toHaveBeenCalled();
      await expect(callApi(connection, 'POST', '/api/publish/confirm', target)).rejects.toMatchObject({ statusCode: 403 });
      await expect(callApi(connection, 'POST', '/api/publish', target)).rejects.toMatchObject({ statusCode: 403 });
    } finally { await app.close(); }
  });

  it('CLI preview --stop 关闭当前会话，保留占用中的预览并只输出一次', { timeout: 15_000 }, async () => {
    const app = await createApp({ directory, localOwner: 'cli', ffmpeg: false });
    let disconnect = false;
    app.addHook('onRequest', async (request, reply) => {
      if (disconnect && request.url === '/api/shutdown') {
        reply.hijack();
        reply.raw.destroy();
      }
    });
    const start = vi.spyOn(Preview.prototype, 'start').mockResolvedValue('http://127.0.0.1:4320/');
    const stop = vi.spyOn(Preview.prototype, 'stop').mockResolvedValue(undefined);
    const cli = (session: string) => promisify(execFile)(process.execPath,
      [join(repositoryRoot, 'studio', 'start.ts'), 'preview', '--stop', '--dir', directory, '--session', session, '--json']);
    try {
      await app.listen({ host: '127.0.0.1', port: 0 });
      const connection = connectionFor(store)!;
      for (const session of ['first', 'second']) await callApi(connection, 'POST', '/api/preview', { session });
      const shared = await cli('first');
      expect(JSON.parse(shared.stdout)).toMatchObject({ stopped: false, message: expect.stringContaining('其他会话') });
      expect(stop).not.toHaveBeenCalled();
      disconnect = true;
      await expect(cli('second')).rejects.toMatchObject({ code: 1, stdout: `${JSON.stringify({
        stopped: true, shutdown: null,
        error: { code: 503, message: 'Cairn 连接中断，无法确认工作台进程是否已关闭' },
      })}\n` });
      disconnect = false;
      await callApi(connection, 'POST', '/api/preview', { session: 'second' });
      const idle = await cli('second');
      expect(JSON.parse(idle.stdout)).toEqual({ stopped: true, shutdown: true });
      expect(stop).toHaveBeenCalled();
    } finally { await app.close(); start.mockRestore(); stop.mockRestore(); }
  });

  it.each(['studio', 'cli', 'plugin'] as const)('预览根据启动方式或显式会话启用点选内容（%s）', async localOwner => {
    const engine = vi.spyOn(siteEngine, 'ensureSiteEngine').mockResolvedValue({
      render: async (_request, { previewMode, studioCanvas, editSelection }) => Response.json({ previewMode, studioCanvas, editSelection }),
    });
    const app = await createApp({ directory, localOwner, ffmpeg: false });
    try {
      const started = await app.inject({ method: 'POST', url: '/api/preview', headers: workspaceHeaders(), payload: {} });
      expect(started.statusCode).toBe(200);
      const { url } = started.json<{ url: string }>();
      for (const [query, studioCanvas, editSelection] of [
        ['', false, localOwner !== 'studio'],
        ['?cairn-session=local', false, localOwner !== 'studio'],
        ['?cairn-session=assistant', false, true],
        ['?cairn-studio=http://127.0.0.1:3000&cairn-session=assistant', true, false],
      ] as const) {
        const response = await fetch(new URL(query, url));
        expect(await response.json()).toEqual({ previewMode: true, studioCanvas, editSelection });
      }
    } finally {
      await app.close();
      engine.mockRestore();
    }
  });

  it('关停回执等待连接登记和预览资源清理完成', async () => {
    let beginClose!: () => void;
    let finishClose!: () => void;
    const closing = new Promise<void>(resolve => { beginClose = resolve; });
    const pending = new Promise<void>(resolve => { finishClose = resolve; });
    let cleaned = false;
    const close = vi.spyOn(CairnCore.prototype, 'close').mockImplementation(async () => {
      beginClose();
      await pending;
      cleaned = true;
    });
    const app = await createApp({ directory, localOwner: 'cli', ffmpeg: false });
    app.addHook('onSend', async (request) => {
      if (request.url === '/api/shutdown') expect(cleaned).toBe(true);
    });
    try {
      await app.listen({ host: '127.0.0.1', port: 0 });
      const response = callApi(connectionFor(store)!, 'POST', '/api/shutdown');
      try {
        await closing;
        expect(connectionFor(store)).toBeUndefined();
      } finally { finishClose(); }
      await expect(response).resolves.toEqual({ shutdown: true });
      expect(close).toHaveBeenCalledTimes(1);
    } finally { await app.close(); close.mockRestore(); }
  });

  it('首页保存返回磁盘版本，过期版本冲突后可显式覆盖改动字段', async () => {
    const app = await createApp({ directory, ffmpeg: false });
    try {
      const revision = store.get('site', 'index')!.revision;
      store.save('site', 'index', { data: { ...store.site(), author: { zh: '磁盘署名' } } });
      const patch = (baseRevision?: string) => app.inject({ method: 'PATCH', url: '/api/home', headers: workspaceHeaders(),
        payload: { baseRevision, changes: [{ field: 'description.zh', value: '手动改简介' }] } });
      const stale = await patch(revision);
      expect(stale.statusCode).toBe(409);
      expect(stale.json().code).toBe('revision_conflict');
      const [saved, concurrent] = await Promise.all([patch(), patch()]);
      expect(concurrent.statusCode).toBe(200);
      expect(saved.statusCode).toBe(200);
      expect(saved.json().revision).toBe(store.get('site', 'index')!.revision);
      expect(store.site()).toMatchObject({ author: { zh: '磁盘署名' }, description: { zh: '手动改简介' } });
    } finally { await app.close(); }
  });

  it('助手删除前检查文章链接与首页近况引用', async () => {
    const target = draftArticle('linked-work', '作品正文');
    const source = draftArticle('linking-work', '[引用作品](/en/writing/linked-work/)');
    const previousNow = store.get('now', 'index')!.data;
    store.save('now', 'index', { data: [...previousNow, { id: 'linked-now', text: { zh: '正在写' }, postId: target.key }] });
    const app = await createApp({ directory, localOwner: 'studio', ffmpeg: false });
    try {
      await app.listen({ host: '127.0.0.1', port: 0 });
      const connection = connectionFor(store)!;
      const remove = () => callApi(connection, 'DELETE', `/api/entities/articles/${target.key}`);
      await expect(remove()).rejects.toMatchObject({ statusCode: 409, message: expect.stringContaining('首页近况 linked-now、articles/linking-work') });
      const unlink = () => callApi(connection, 'DELETE', `/api/entities/articles/${target.key}?unlink=1`);
      await expect(unlink()).rejects.toMatchObject({ statusCode: 409 });
      expect(store.get('now', 'index')!.data.at(-1)?.postId).toBe(target.key);
      expect(store.get('articles', target.key)).toBeDefined();
      await callApi(connection, 'PUT', `/api/entities/articles/${source.key}`, { data: source.data, body: { zh: '已移除链接' } });
      expect(await unlink()).toEqual({ removed: true, unlinked: ['now'] });
      expect(store.get('now', 'index')!.data.at(-1)).toMatchObject({ id: 'linked-now' });
      expect(store.get('now', 'index')!.data.at(-1)?.postId).toBeUndefined();
      expect(store.get('articles', target.key)).toBeUndefined();
    } finally { await app.close(); }
  });

  it.each(['首页介绍', '同级文章', '动态分页'])('删文时阻止 %s 留下失效链接', async source => {
    const target = draftArticle('linked-work', '作品正文');
    const game = store.list('games')[0];
    store.save('games', game.key, { data: { ...game.data, postId: target.key } });
    let blocking: string;
    if (source === '首页介绍') {
      store.save('site', 'index', { data: { ...store.site(), description: { zh: '[作品](/writing/linked-work/#section)' } } });
      blocking = source;
    } else if (source === '同级文章') {
      const article = draftArticle('linking-work', '[作品][ref]\n\n[ref]: ../linked-work/');
      blocking = 'articles/' + article.key;
    } else {
      for (let index = 0; index < 30; index++) {
        const id = 'new-note-' + index;
        store.save('notes', id, { data: { id, text: { zh: '稍后的动态' }, date: '2026-12-20' } });
      }
      store.save('notes', 'older-note', { data: { id: 'older-note', text: { zh: '[作品](../../../writing/linked-work/)' }, date: '2020-01-01' } });
      blocking = 'notes/older-note';
    }
    const app = await createApp({ directory, ffmpeg: false });
    try {
      const response = await app.inject({ method: 'DELETE', url: '/api/entities/articles/linked-work?unlink=1', headers: workspaceHeaders() });
      expect(response.statusCode).toBe(409);
      expect(response.json()).toMatchObject({ code: 'referenced', blocking: [blocking] });
      expect(store.get('articles', target.key)).toBeDefined();
      expect(store.get('games', game.key)?.data.postId).toBe(target.key);
    } finally { await app.close(); }
  });

  it('删文后拒绝旧表单写入失效的游戏和首页近况关联', async () => {
    const target = draftArticle('deleted-before-save', '作品正文');
    const game = store.list('games')[0];
    const now = store.get('now', 'index')!;
    const app = await createApp({ directory, ffmpeg: false });
    try {
      const headers = workspaceHeaders();
      await app.inject({ url: '/api/overview' });
      const deleted = await app.inject({ method: 'DELETE', url: '/api/entities/articles/' + target.key, headers });
      expect(deleted.statusCode).toBe(200);
      for (const [entry, data] of [[game, { ...game.data, postId: target.key }],
        [now, [...now.data, { id: 'late-now', text: { zh: '正在写' }, postId: target.key }]]] as const) {
        const file = store.path(store.files(entry.kind, entry.key)[0]);
        const original = readFileSync(file, 'utf8');
        const result = await app.inject({ method: 'PUT', url: '/api/entities/' + entry.kind + '/' + entry.key,
          headers, payload: { data, baseRevision: entry.revision } });
        expect(result.statusCode).toBe(404);
        expect(result.json().message).toBe('关联文章不存在');
        expect(readFileSync(file, 'utf8')).toBe(original);
      }
      expect(loadContent(directory, { preview: true }).articles.some(article => article.id === target.key)).toBe(false);
    } finally { await app.close(); }
  });

  it('移动文章失败时清除回收站残项并回滚已解除的关联', async () => {
    const entry = draftArticle('locked-work', '正文');
    const game = store.list('games')[0];
    store.save('games', game.key, { data: { ...game.data, postId: entry.key } });
    store.save('now', 'index', { data: [...store.get('now', 'index')!.data, { id: 'locked-now', text: { zh: '最近在写' }, postId: entry.key }] });
    const files = [store.files('games', game.key)[0], 'now.json', ...store.files('articles', entry.key).filter(file => existsSync(store.path(file)))];
    const originals = files.map(file => readFileSync(store.path(file), 'utf8'));
    const core = new CairnCore(directory, { ffmpeg: false });
    const { renameSync: rename } = await vi.importActual<typeof fs>('node:fs');
    const spy = vi.mocked(fs.renameSync).mockImplementation((from, to) => {
      if (from === store.path('articles/locked-work')) throw Object.assign(new Error('目录被占用'), { code: 'EBUSY' });
      rename(from, to);
    });
    try {
      await expect(core.delete('articles', entry.key, undefined, true)).rejects.toMatchObject({ code: 'EBUSY' });
      expect(files.map(file => readFileSync(store.path(file), 'utf8'))).toEqual(originals);
      expect(core.trash()).toEqual([]);
      expect(fs.readdirSync(store.path('.cairn/trash'))).toEqual([]);
    } finally { spy.mockRestore(); await core.close(); }
  });

  it('从示例初始化空白站、保留环境配置并热切换内容和媒体库', async () => {
    const envFile = join(directory, 'test.env');
    const original = '# 配置\r\nCAIRN_CONTENT_DIR=old\r\nCAIRN_STUDIO_PORT=4322\r\n';
    writeFileSync(envFile, original);
    const next = join(directory, '新站 内容 #1');
    mkdirSync(join(next, '.cairn'), { recursive: true });
    const app = await createApp({ directory: exampleContentDirectory, envFile, ffmpeg: false });
    const before = workspaceHeaders(exampleContentDirectory);
    let headers = before;
    try {
      const overview = () => app.inject({ url: '/api/overview', headers: { host: 'localhost' } }).then(result => result.json());
      const post = (path: string, payload: { directory: string; site?: { name: string; url: string; bilingual: boolean } }) =>
        app.inject({ url: `/api/workspace/${path}`, method: 'POST', headers, payload });
      expect(await overview()).toMatchObject({ usingExampleContent: true, contentDirectory: exampleContentDirectory });
      expect((await post('inspect', { directory: relative(repositoryRoot, next) })).json()).toEqual({ directory: next });
      const site = { name: '山舍', url: 'https://example.test', bilingual: false };
      expect((await post('switch', { directory: next, site })).json()).toEqual({ directory: next, workspaceId: hash(next) });
      headers = workspaceHeaders(next);
      expect(await overview()).toMatchObject({ usingExampleContent: false, contentDirectory: next, siteName: '山舍',
        counts: { articles: 0, games: 0, gallery: 0, notes: 0, media: 0 } });
      expect(readFileSync(envFile, 'utf8')).toBe(original.replace('=old', `='${next}'`));
      expect(existsSync(join(next, 'now.json'))).toBe(false);
      const note = { id: 'old-tab', text: { zh: '旧标签页' }, date: '2026-12-11', status: 'draft' };
      const rejected = await app.inject({ method: 'PUT', url: '/api/entities/notes/old-tab', headers: before, payload: { data: note } });
      expect(rejected.statusCode).toBe(412);
      expect(rejected.json().message).toContain('请刷新工作台');
      expect(existsSync(join(next, 'notes', 'old-tab.json'))).toBe(false);
      expect((await app.inject({ method: 'POST', url: '/api/publish', headers: before })).statusCode).toBe(412);
      for (const kind of ['about', 'projects']) expect(existsSync(join(next, 'pages', kind, 'index.md'))).toBe(false);
      expect((await post('inspect', { directory: next })).json().site).toEqual(site);
      expect((await post('switch', { directory: next, site: { ...site, name: '替换名称' } })).statusCode).toBe(200);
      expect((await overview()).siteName).toBe('山舍');
      const imported = await postFiles(app, 'media/import', [{ name: 'screen.png', bytes: await png() }], headers);
      expect(imported.statusCode).toBe(200);
      expect(existsSync(join(next, 'media', `${imported.json<MediaImportResult>().imported[0].entry.key}.json`))).toBe(true);
      const list = await app.inject({ url: '/api/entities/media', headers });
      expect(list.json()).toHaveLength(1);
    } finally { await app.close(); }
  });

  it('把 Windows 路径写入测试环境文件并保留反斜杠、空格和中文', () => {
    const envFile = join(directory, 'windows.env');
    const path = String.raw`C:\new site\research\作者的'文稿`;
    writeFileSync(envFile, 'OTHER="keep me"');
    saveWorkspaceDirectory(envFile, path);
    expect(parseEnv(readFileSync(envFile, 'utf8'))).toEqual({ OTHER: 'keep me', CAIRN_CONTENT_DIR: path });
  });

  it('媒体列表取资产或元数据的较新修改时间', async () => {
    const [entry] = store.list('media').filter(entry => 'file' in entry.data);
    if (!('file' in entry.data)) throw new Error('缺少测试媒体');
    const metadata = store.path(store.files('media', entry.key)[0]);
    const asset = mediaFile(store, entry.data.file);
    const older = new Date('2026-10-04T03:00:00Z');
    const newer = new Date('2026-11-04T03:00:00Z');
    utimesSync(metadata, older, older);
    utimesSync(asset, newer, newer);
    const app = await createApp({ directory, ffmpeg: false });
    try {
      const response = await app.inject({ url: '/api/entities/media', headers: { host: 'localhost' } });
      expect(response.json().find((row: { key: string }) => row.key === entry.key).updatedAt).toBe(newer.getTime());
    } finally { await app.close(); }
  });

  it('校验 Host 和写入 Origin，并限制内容路径', async () => {
    const app = await createApp({ directory, ffmpeg: false });
    try {
      const headers = workspaceHeaders(directory, '127.0.0.1:4322');
      expect((await app.inject({ url: '/api/overview', headers })).statusCode).toBe(200);
      expect((await app.inject({ url: '/api/overview', headers: { host: 'elsewhere.example' } })).statusCode).toBe(403);
      const put = { method: 'PUT', url: '/api/settings/obsidian', payload: {} } as const;
      expect((await app.inject({ ...put, headers: { host: headers.host } })).statusCode).toBe(403);
      expect((await app.inject({ ...put, headers: { host: headers.host, origin: headers.origin } })).statusCode).toBe(412);
      expect((await app.inject({ ...put, headers: { ...headers, origin: 'https://elsewhere.example' } })).statusCode).toBe(403);
      expect((await app.inject({ ...put, headers: { ...headers, origin: 'http://localhost:4322' } })).statusCode).toBe(403);
      expect((await app.inject({ ...put, headers: { ...headers, origin: 'http://127.0.0.1:4322' } })).statusCode).toBe(200);
      expect((await app.inject({ url: '/api/entities/articles/..%2Fsite', headers })).statusCode).toBe(400);
      expect(() => assertInsideRoot(directory, '../sibling')).toThrow('路径超出内容目录');
    } finally { await app.close(); }
  });

  it('首次保存集成时忽略 .cairn，保留现有忽略项并使用 LF', () => {
    writeFileSync(join(directory, '.gitignore'), 'originals/\r\n');
    const { enabled: _enabled, ...legacyR2 } = r2;
    saveSettings(directory, { r2: legacyR2 });
    saveSettings(directory, { r2 });
    expect(readFileSync(join(directory, '.gitignore'), 'utf8')).toBe('originals/\n.cairn/\n');
    expect(readSettings(directory).r2).toEqual(r2);
    expect(readFileSync(join(directory, '.cairn/local-settings.json'), 'utf8')).not.toContain('\r');
  });

  it('外部服务保存规范值，停用保留配置并关闭常规入口', async () => {
    const core = new CairnCore(directory);
    const websiteId = 'd84237be-37cb-4095-a4bc-fdde3350193f';
    const translation = { baseUrl: 'https://translate.example/v1', apiKey: 'token', model: 'fixture' };
    await expect(core.saveServiceSettings({ site: { comments: { enabled: true, allowGuest: false } }, local: {} }))
      .rejects.toThrow('关闭游客留言前请配置至少一个社交登录平台');
    for (const umami of [{ enabled: true, mode: 'cloud', websiteId: ' ' },
      { enabled: true, mode: 'self-hosted', websiteId },
      { enabled: true, mode: 'self-hosted', websiteId, scriptUrl: 'ftp://umami.test/script.js' }]) {
      await expect(core.saveServiceSettings({ site: { umami }, local: {} })).rejects.toThrow();
    }
    const incomplete = { enabled: false, mode: 'self-hosted', websiteId: '', scriptUrl: 'incomplete' };
    expect((await core.saveServiceSettings({ site: { umami: incomplete }, local: {} })).site.data.umami).toEqual(incomplete);
    const enabled = await core.saveServiceSettings({
      site: { comments: { enabled: true },
        umami: { enabled: true, mode: 'self-hosted', websiteId: ` ${websiteId} `, scriptUrl: ' https://umami.test/script.js ' } },
      local: { r2: { ...r2, bucket: ' fixtures ' }, translation: { ...translation, model: ' fixture ' }, umamiToken: ' token ',
        moerise: { enabled: true, baseUrl: 'https://moerise.test', token: 'read-only', tag: ' 公开 ' } },
    });
    expect(enabled.site.data.comments).toEqual({ enabled: true, allowGuest: true, moderateGuest: false });
    expect(enabled.site.data.umami).toEqual({ enabled: true, mode: 'self-hosted', websiteId, scriptUrl: 'https://umami.test/script.js' });
    expect(enabled.local).toMatchObject({ r2, translation: { ...translation, enabled: true }, umamiToken: 'token', moerise: { tag: '公开' } });
    expect([enabled.site.data.comments?.enabled, umamiEnabled(enabled.site.data), r2Configured(enabled.local.r2),
      translationConfigured(enabled.local.translation), moeriseConfigured(enabled.local.moerise)]).toEqual([true, true, true, true, true]);
    const commentsChanged = await core.saveServiceSettings({ site: { comments: { ...enabled.site.data.comments, moderateGuest: true } }, local: {} });
    expect(commentsChanged.site.data.umami).toEqual(enabled.site.data.umami);
    expect(store.site().umami).toEqual(enabled.site.data.umami);
    await expect(core.saveServiceSettings({ site: { comments: { enabled: true, allowGuest: false } }, local: {} }))
      .rejects.toThrow('关闭游客留言前请配置至少一个社交登录平台');
    expect(store.site().comments).toEqual(commentsChanged.site.data.comments);

    const disabledComments = { ...enabled.site.data.comments, enabled: false };
    const disabledUmami = { ...enabled.site.data.umami, enabled: false };
    const disabledLocal = { r2: { ...r2, enabled: false }, translation: { ...translation, enabled: false },
      moerise: { ...enabled.local.moerise, enabled: false } };
    const disabled = await core.saveServiceSettings({ site: { comments: disabledComments, umami: disabledUmami }, local: disabledLocal });
    expect(disabled.site.data).toMatchObject({ comments: disabledComments, umami: disabledUmami });
    expect(disabled.local).toMatchObject({ ...disabledLocal, umamiToken: 'token' });
    expect([disabled.site.data.comments?.enabled, umamiEnabled(disabled.site.data), r2Configured(disabled.local.r2),
      translationConfigured(disabled.local.translation), moeriseConfigured(disabled.local.moerise)]).toEqual([false, false, false, false, false]);
    expect(settingsSchema.safeParse({ r2: { enabled: false, bucket: 'partial' }, translation: { enabled: false, model: 'partial' } }).success).toBe(true);
    expect(settingsSchema.safeParse({ r2: { enabled: true, bucket: 'partial' } }).success).toBe(false);
    expect(settingsSchema.safeParse({ translation: { enabled: true, model: 'partial' } }).success).toBe(false);
  });

  it('概览列出最新内容、媒体计数和本机服务入口', async () => {
    const site = store.get('site', 'index')!;
    const websiteId = 'd84237be-37cb-4095-a4bc-fdde3350193f';
    const data = { ...site.data, bilingual: false, comments: { enabled: true, allowGuest: true, moderateGuest: false } };
    store.save('site', 'index', { data: { ...data, umami: { enabled: true, mode: 'self-hosted', websiteId, scriptUrl: 'https://stats.example/tools/script.js' } } });
    const article = draftArticle('recent-draft', '正文');
    const newest = new Date('2035-01-01T00:00:00Z');
    utimesSync(join(directory, 'articles', article.key, 'index.md'), newest, newest);
    store.save('about', 'index', { data: null, body: { zh: '---\ntitle: 关于\n---\n', en: '' } });
    utimesSync(store.path('pages/about/index.md'), newest, newest);
    const total = store.list('media').length;
    store.save('media', 'hosted', { data: {
      id: 'hosted', kind: 'image', file: 'hosted.webp', width: 32, height: 20, url: 'https://media.example/media/image.webp', objectKey: 'media/image.webp',
    } });
    saveSettings(directory, { r2 });
    (await library.prepareImage(await png()))();
    const fetcher = vi.fn<typeof fetch>();
    const app = await createApp({ directory, ffmpeg: false, fetcher });
    const overview = async () => (await app.inject({ url: '/api/overview', headers: { host: 'localhost' } })).json();
    try {
      const summary = await overview();
      expect(summary).toMatchObject({
        bilingual: false, counts: { media: total + 2 },
        mediaSummary: { total: total + 2, r2Published: 1, r2Pending: total, local: 1 },
        commentsEnabled: true, services: {
          umamiUrl: 'https://stats.example', umamiMode: 'self-hosted', r2Bucket: r2.bucket,
          r2DashboardUrl: `https://dash.cloudflare.com/${r2.accountId}/r2/default/buckets/${r2.bucket}` },
      });
      expect(summary.recent).toHaveLength(8);
      expect(summary.recent[0]).toEqual({ kind: 'articles', key: article.key, label: '草稿文章', status: 'draft', updatedAt: newest.getTime() });
      expect(summary.recent.map(({ kind }: { kind: string }) => kind)).not.toContain('media');
      expect(summary.recent.map(({ kind }: { kind: string }) => kind)).not.toContain('about');
      expect(summary.pending).toEqual([]);
      saveSettings(directory, { r2, dashboards: { r2: 'https://dash.example/bucket' } });
      store.save('site', 'index', { data: { ...data, umami: { enabled: true, mode: 'cloud', websiteId } } });
      expect((await overview()).services).toMatchObject({
        r2DashboardUrl: 'https://dash.example/bucket',
        umamiUrl: 'https://cloud.umami.is/', umamiMode: 'cloud',
      });
      expect(readFileSync(join(directory, 'site.json'), 'utf8')).not.toContain('/admin');
      expect(fetcher).not.toHaveBeenCalled();
    } finally { await app.close(); }
  });

  it('集中翻译站点、影集与接口参数的存档错误', async () => {
    const app = await createApp({ directory, ffmpeg: false });
    const headers = workspaceHeaders();
    try {
      const album = store.get('gallery', 'kyoto')!;
      const invalidSlug = await app.inject({ url: '/api/entities/gallery/kyoto', method: 'PUT', headers,
        payload: { baseRevision: album.revision, data: { ...album.data, slug: 'BAD SLUG' } } });
      expect(invalidSlug.statusCode).toBe(400);
      expect(invalidSlug.json().message).toBe('自定义链接请使用小写字母、数字和连字符');
      const site = await new CairnCore(directory).saveSiteSettings({ url: 'https://site.example.test' });
      const patched = await app.inject({ url: '/api/settings/site', method: 'PATCH', headers, payload: { bilingual: false, showPhotoExif: false } });
      expect(patched.json().data).toMatchObject({ url: site.data.url, bilingual: false, showPhotoExif: false });
      expect(store.site().showPhotoExif).toBe(false);
      expect(store.site().url).toBe('https://site.example.test');
      const invalidEmail = await app.inject({ url: '/api/home', method: 'PATCH', headers,
        payload: { changes: [{ field: 'email', value: 'bad' }] } });
      expect(invalidEmail.json().message).toBe('请输入有效的邮箱地址');
      const invalidSource = await app.inject({ url: '/api/settings/obsidian', method: 'PUT', headers, payload: { obsidianDirectory: 123 } });
      expect(invalidSource.json().message).toBe('请填写Obsidian 仓库目录');
      for (const [url, action, supported] of [['/api/entities/unknown', 'list', 'articles、gallery、games、notes、media'],
        ['/api/entities/unknown/index', 'get', 'articles、gallery、games、notes、media、now、site、about、projects']]) {
        const invalidKind = await app.inject({ url, headers });
        expect(invalidKind.statusCode).toBe(400);
        expect(invalidKind.json().message).toBe(`${action} 支持的 kind：${supported}`);
      }
    } finally { await app.close(); }
  });

  it('概览和发布预检都显示影集缺少的字段', async () => {
    const album = store.get('gallery', 'kyoto')!;
    writeFileSync(store.path('gallery/kyoto/index.md'), writeBundleFile({ ...album.data, title: {} }, 'zh', album.body!.zh!));
    rmSync(store.path('gallery/kyoto/index.en.md'));
    const app = await createApp({ directory, ffmpeg: false });
    const headers = workspaceHeaders();
    try {
      const message = '未命名影集（kyoto）缺少标题，请补全或勾为草稿';
      const overview = await app.inject({ url: '/api/overview', headers });
      expect(overview.json().issues).toContain(message);
      const response = await app.inject({ url: '/api/publish/plan', method: 'POST', headers, payload: { worker: 'test-site', accountId: 'a'.repeat(32) } });
      expect(response.statusCode).toBe(200);
      expect(response.json().issues).toContain(message);
    } finally { await app.close(); }
  });

  it.each(['articles', 'gallery'] as const)('阻止 %s 自动保存改名', async kind => {
    const [entry, other] = store.list(kind);
    const app = await createApp({ directory, ffmpeg: false });
    try {
      const save = (slug: string) => app.inject({ url: `/api/entities/${kind}/${entry.key}`, method: 'PUT', headers: workspaceHeaders(),
        payload: { baseRevision: entry.revision, data: { ...entry.data, slug }, body: { zh: '正在写的正文' } } });
      const response = await save(other.data.slug);
      expect(response.statusCode).toBe(400);
      expect(response.json().message).toBe('请使用重命名修改自定义链接');
      expect(store.get(kind, entry.key)).toEqual(entry);

      expect((await save(entry.data.slug)).statusCode).toBe(200);
      expect(store.get(kind, entry.key)?.body?.zh).toBe('正在写的正文');
    } finally { await app.close(); }
  });

  it('批量媒体上传按请求顺序标记同名图片的成功和失败结果', async () => {
    const image = await png();
    const other = await sharp(image).negate().png().toBuffer();
    const app = await createApp({ directory, ffmpeg: false });
    try {
      const response = await postFiles(app, 'media/import', [
        { name: '同名.png', bytes: image }, { name: '同名.png', bytes: Buffer.from('bad image') }, { name: '同名.png', bytes: other },
      ]);
      expect(response.statusCode).toBe(200);
      const { imported, failed } = response.json<MediaImportResult>();
      expect(failed).toEqual([{ index: 1, name: '同名.png', message: '无法读取图片' }]);
      expect(imported.map(({ index, name }) => [index, name])).toEqual([[0, '同名.png'], [2, '同名.png']]);
      expect(imported[0].entry.key).not.toBe(imported[1].entry.key);
      expect(imported.map(({ entry }) => store.get('media', entry.key))).toEqual(imported.map(({ entry }) => entry));
    } finally { await app.close(); }
  });

  it('校验仓库目录写入，仓库失效后仍可保存其他设置和导入纯文字笔记', async () => {
    const vault = join(directory, '.vault');
    mkdirSync(vault);
    const app = await createApp({ directory, ffmpeg: false });
    const headers = workspaceHeaders();
    try {
      const save = (obsidianDirectory: string) => app.inject({ url: '/api/settings/obsidian', method: 'PUT', headers, payload: { obsidianDirectory } });
      expect((await save(vault)).statusCode).toBe(200);
      const message = 'Obsidian 仓库目录不存在或无法读取，请重新选择';
      expect((await save(join(directory, 'site.json'))).json().message).toBe(message);
      expect(readSettings(directory).obsidianDirectory).toBe(vault);
      rmSync(vault, { recursive: true });
      expect((await save(vault)).json().message).toBe(message);

      const updated = await app.inject({ url: '/api/settings/site', method: 'PATCH', headers, payload: { name: '搬家后的站点' } });
      expect(updated.statusCode).toBe(200);
      expect(store.site().name).toBe('搬家后的站点');
      expect(readSettings(directory).obsidianDirectory).toBe(vault);

      const plain = await postFiles(app, 'obsidian/scan', [{ name: '手记.md', bytes: Buffer.from(`---\ncategory: ${store.site().articleCategories[0].id}\n---\n# 手记\n\n只有正文`) }]);
      expect(plain.statusCode).toBe(200);
      const imported = await app.inject({ url: '/api/obsidian/apply', method: 'POST', headers, payload: { id: plain.json().id, rows: [{ path: '手记.md' }] } });
      expect(imported.statusCode).toBe(200);
      expect(store.get('articles', imported.json()[0].id)?.body?.zh).toContain('只有正文');
      const attached = await postFiles(app, 'obsidian/scan', [{ name: '照片.md', bytes: Buffer.from('![[照片.png]]') }]);
      expect(attached.statusCode).toBe(400);
      expect(attached.json().message).toBe(message);
    } finally { await app.close(); }
  });

  it('无桌面时保留手填入口，桌面命令缺失时可选另一套原生选择器', async () => {
    const run = vi.fn<NonNullable<Parameters<typeof pickDirectory>[0]>>();
    expect(await pickDirectory(run, 'linux', {})).toBeUndefined();
    expect(run).not.toHaveBeenCalled();
    run.mockRejectedValueOnce(Object.assign(new Error(), { code: 'ENOENT' })).mockResolvedValueOnce({ stdout: ' /home/dev/我的仓库\n' });
    expect(await pickDirectory(run, 'linux', { DISPLAY: ':0' })).toBe('/home/dev/我的仓库');
    expect(run.mock.calls.map(([command]) => command)).toEqual(['zenity', 'kdialog']);
  });

  it('Windows 目录选择器通过编码脚本与 Base64 传回中文路径，并允许刚克隆的空 Git 仓库', async () => {
    const run = vi.fn<NonNullable<Parameters<typeof pickDirectory>[0]>>();
    const chosen = 'C:\\Users\\测试\\我的站点';
    run.mockResolvedValueOnce({ stdout: `${Buffer.from(chosen, 'utf8').toString('base64')}\r\n` });
    expect(await pickDirectory(run, 'win32', {})).toBe(chosen);
    const [command, args] = run.mock.calls[0];
    expect(command).toBe('powershell.exe');
    expect(args.slice(0, 4)).toEqual(['-NoProfile', '-NonInteractive', '-STA', '-EncodedCommand']);
    const script = Buffer.from(args[4], 'base64').toString('utf16le');
    expect(script).not.toContain('Console]::OutputEncoding');
    expect(script).toContain('IFileDialog');

    const repoDir = mkdtempSync(join(tmpdir(), 'cairn-git-empty-'));
    try {
      mkdirSync(join(repoDir, '.git'));
      writeFileSync(join(repoDir, 'README.md'), '# content\n');
      expect(inspectWorkspace(repoDir)).toEqual({ directory: repoDir });
      writeFileSync(join(repoDir, 'other.txt'), 'nope');
      expect(() => inspectWorkspace(repoDir)).toThrow('请选择空文件夹或已有站点的内容目录');
    } finally { rmSync(repoDir, { recursive: true, force: true }); }
  });

  it('分类写入保护已有文章与影集，并拒绝分配不存在的分类', () => {
    const site = store.get('site', 'index')!;
    const article = draftArticle('custom-draft', '正文');
    const album = store.list('gallery')[0];
    const custom = { id: 'field-notes', label: { zh: '观察' } };
    const data = { ...site.data, articleCategories: [custom, ...site.data.articleCategories],
      albumCategories: [custom, ...site.data.albumCategories] };
    const saved = store.save('site', 'index', { data });
    expect(store.save('articles', article.key, { data: { ...article.data, category: custom.id } }).data.category).toBe(custom.id);
    expect(store.save('gallery', album.key, { data: { ...album.data, category: custom.id } }).data.category).toBe(custom.id);
    expect(() => store.save('site', 'index', { data: { ...data, articleCategories: site.data.articleCategories } }))
      .toThrow('这个分类仍有内容');
    expect(() => store.save('site', 'index', { data: { ...data, albumCategories: site.data.albumCategories } }))
      .toThrow('这个分类仍有内容');
    expect(() => store.save('gallery', album.key, { data: { ...album.data, category: 'missing' } }))
      .toThrow('所选分类已不存在');
    expect(store.get('site', 'index')).toEqual(saved);
    store.save('articles', article.key, { data: article.data });
    const removed = store.save('site', 'index', { data: { ...data, articleCategories: site.data.articleCategories } });
    expect(removed.data.articleCategories.some(category => category.id === custom.id)).toBe(false);
  });

  it('分别迁移使用中的文章与影集分类并保留 Markdown', async () => {
    const site = store.get('site', 'index')!;
    const article = store.list('articles').find(entry => entry.data.category === 'essay')!;
    const album = store.list('gallery').find(entry => entry.data.category === 'photo')!;
    const app = await createApp({ directory, ffmpeg: false });
    try {
      const payload = { site: { data: { ...site.data,
        articleCategories: site.data.articleCategories.filter(row => row.id !== 'essay'),
        albumCategories: site.data.albumCategories.filter(row => row.id !== 'photo'),
      } }, moves: { articleCategories: { essay: 'building' }, albumCategories: { photo: 'game' } } };
      const change = (field: keyof typeof payload.moves) => app.inject({ method: 'POST', url: '/api/categories/reassign', headers: workspaceHeaders(),
        payload: { site: payload.site, field, moves: { [field]: payload.moves[field] } } });
      expect((await change('articleCategories')).statusCode).toBe(200);
      expect(store.get('gallery', album.key)?.data.category).toBe('photo');
      expect((await change('albumCategories')).statusCode).toBe(200);
      expect(store.get('articles', article.key)).toMatchObject({ body: article.body, data: { category: 'building' } });
      expect(store.get('gallery', album.key)?.data.category).toBe('game');
      expect(loadContent(directory).site.articleCategories.some(row => row.id === 'essay')).toBe(false);
      expect((await change('albumCategories')).statusCode).toBe(200);
    } finally { await app.close(); }
  });

  it('公开稿可先存正文，正式内容加载、命令校验和发布预检阻止未完成内容', async () => {
    const data = { slug: 'raw-draft', category: 'essay', status: 'published', date: '2026-12-10', title: {}, description: {} };
    const app = await createApp({ directory, ffmpeg: false });
    const headers = workspaceHeaders();
    const save = (next: typeof data, body?: { zh: string }) => app.inject({ method: 'PUT', url: '/api/entities/articles/raw-draft', headers,
      payload: { data: next, body } });
    const plan = async () => (await app.inject({ url: '/api/publish/plan', method: 'POST', headers,
      payload: { worker: 'test-site', accountId: 'a'.repeat(32) } })).json();
    try {
      expect((await save(data, { zh: '山水，a quiet day。\n\n![图](cairn-missing:missing.png)' })).statusCode).toBe(200);
      const message = '未命名文章（raw-draft）缺少标题，请补全或勾为草稿';
      expect(() => loadContent(directory)).toThrow(message);
      expect(() => new CairnCore(directory).validate()).toThrow(message);
      expect((await plan()).issues).toContain(message);
      expect((await app.inject({ url: '/api/overview', headers })).json().issues).toContain(message);
      expect(store.previewContent().articles.find(item => item.slug === 'raw-draft')).toMatchObject({
        title: { zh: '未命名文章' }, body: { zh: expect.stringContaining('缺少图片 · missing.png') },
      });
      expect((await save({ ...data, title: { zh: '山水' } })).statusCode).toBe(200);
      expect((await plan()).issues.join('\n')).toContain('缺少图片：missing.png');
      expect((await save({ ...data, status: 'draft' })).statusCode).toBe(200);
      expect((await plan()).issues).toEqual([]);
      store.save('games', 'partial-game', { data: { id: 'partial-game', title: {}, note: {}, year: 2026, status: 'published' } });
      store.save('notes', 'partial-note', { data: { id: 'partial-note', text: {}, date: '2026-12-10', status: 'published' } });
      const blocked = await plan();
      expect(blocked.contentDigest).toBe('');
      expect(blocked.issues).toEqual(['未命名游戏（partial-game）缺少名称，请补全或勾为草稿',
        '无内容动态（partial-note）缺少内容，请补全或勾为草稿']);
      store.save('games', 'partial-game', { data: { id: 'partial-game', title: { zh: '只有名称的游戏' }, note: {}, year: 2026, status: 'published' } });
      expect((await plan()).issues).toEqual(['无内容动态（partial-note）缺少内容，请补全或勾为草稿']);
    } finally { await app.close(); }
  });

  it('创作节奏从首篇所在月起算，单月即有数据且最多显示 36 个月', () => {
    const entry = draftArticle('raw-draft', '山水，a quiet day。');
    const album = store.list('gallery')[0];
    const now = new Date('2026-12-10T12:00:00Z');
    expect(overviewStats([entry], new Map(), now).months).toEqual([{ month: '2026-12', count: 1 }]);
    const stats = overviewStats([entry, album], new Map([[album.key, '2026-01-05']]), now);
    expect(stats).toMatchObject({ words: 5, missingEnglish: 1 });
    expect(stats.months).toHaveLength(12);
    expect(stats.months[0]).toEqual({ month: '2026-01', count: 1 });
    expect(stats.months.at(-1)).toEqual({ month: '2026-12', count: 1 });
    expect(overviewStats([entry, album], new Map([[album.key, '2020-01-05']]), now).months).toHaveLength(12);
  });

  it('脉搏请求独立降级，连接测试执行真实协议并保持 Token 在本机', async () => {
    const websiteId = 'd84237be-37cb-4095-a4bc-fdde3350193f';
    const config: LocalSettings = { r2, umamiToken: 'fixture-token', moerise: { enabled: true, baseUrl: 'https://moerise.test', token: 'fixture', tag: '公开' },
      translation: { enabled: true, baseUrl: 'https://translation.test/v1', apiKey: '', model: 'fixture' } };
    const umami = { enabled: true, mode: 'cloud' as const, websiteId };
    const fetcher = vi.fn<typeof fetch>(async (input, init) => {
      const url = new URL(String(input));
      expect(init?.signal).toBeInstanceOf(AbortSignal);
      if (url.hostname === 'api.umami.is') {
        expect(init?.headers).toEqual({ 'x-umami-api-key': 'fixture-token' });
        expect(url.pathname).toBe(`/v1/websites/${websiteId}/stats`);
        return Response.json({ visitors: 2, pageviews: { value: 4 } });
      }
      if (url.hostname === 'moerise.test') return Response.json({ notes: [] });
      return Response.json({ choices: [{ message: { content: 'Hello' } }] });
    });
    const send = vi.fn(async () => ({}));
    const makeR2 = (() => ({ send, destroy: vi.fn() })) as unknown as Parameters<typeof createApp>[0]['makeR2'];
    const app = await createApp({ directory, ffmpeg: false, fetcher, makeR2 });
    try {
      const headers = workspaceHeaders();
      const save = await app.inject({ method: 'PATCH', url: '/api/settings/service', headers, payload: {
        site: { umami }, local: config,
      } });
      expect(save.statusCode).toBe(200);
      expect(readFileSync(join(directory, 'site.json'), 'utf8')).not.toContain(config.umamiToken);
      expect(readSettings(directory).umamiToken).toBe(config.umamiToken);
      const pulse = () => app.inject({ url: '/api/overview/pulse', headers }).then(response => response.json());
      expect(await pulse()).toEqual({ umami: { visitors: 2, views: 4 } });
      const disabledConfig = { ...config, r2: { ...r2, enabled: false, publicBaseUrl: '' },
        moerise: { ...config.moerise, enabled: false }, translation: { ...config.translation, enabled: false } };
      for (const service of ['r2', 'moerise', 'translation', 'umami']) {
        const result = await app.inject({ method: 'POST', url: '/api/integrations/test', headers,
          payload: { service, config: disabledConfig, umami: { ...umami, enabled: false } } });
        expect(result.json()).toEqual({ message: '连接成功' });
      }
      expect(send).toHaveBeenCalledWith(expect.any(HeadBucketCommand), expect.objectContaining({ abortSignal: expect.any(AbortSignal) }));
      const error = await app.inject({ method: 'POST', url: '/api/integrations/test', headers, payload: { service: 'umami', config: {}, umami } });
      expect(error.statusCode).toBe(400);
    } finally { await app.close(); }
  });

  it('读取原始双语 Markdown，拒绝覆盖外部编辑并允许直接删除', async () => {
    const app = await createApp({ directory, ffmpeg: false });
    try {
      const headers = workspaceHeaders();
      const article = draftArticle('external-draft', '---\r\ntags: [obsidian]\r\n---\r\n正文');
      expect(loadAllContent(directory).articles.some(item => item.id === article.key)).toBe(true);
      expect(loadContent(directory).articles.some(item => item.id === article.key)).toBe(false);
      const url = `/api/entities/articles/${article.key}`;
      const bodyPath = join(directory, `articles/${article.key}/index.md`);
      expect((await app.inject({ url, headers })).json().body.zh).toBe('---\ntags: [obsidian]\n---\n正文');
      const payload = { baseRevision: article.revision, data: article.data, body: { zh: '---\r\ntags: [obsidian]\r\n---\r\n工作台内容' } };
      const original = readFileSync(bodyPath, 'utf8');
      const external = original.replace(/正文$/, '外部内容');
      writeFileSync(bodyPath, external);
      const saved = await app.inject({ url, headers, method: 'PUT', payload });
      expect(saved.statusCode).toBe(409);
      expect(saved.json().message).toBe('文件已在外部修改');
      expect(readFileSync(bodyPath, 'utf8')).toBe(external);
      writeFileSync(bodyPath, original.replace(/正文$/, '再次外部编辑'));
      expect((await app.inject({ url, headers, method: 'DELETE' })).statusCode).toBe(200);
      expect(store.get('articles', article.key)).toBeUndefined();
      store.save('about', 'index', { data: null, body: { zh: '---\nlayout: folded\n---\n关于' } });
      expect(store.get('about', 'index')?.body?.zh).toBe('关于');
      store.save('about', 'index', { data: null, body: { zh: '关于本站' } });
      expect(readFileSync(join(directory, 'pages/about/index.md'), 'utf8')).toBe('---\nlayout: folded\n---\n关于本站');
    } finally { await app.close(); }
  });
});

describe('本地媒体与 Obsidian', () => {
  it('输出 WebP、清除隐私 EXIF、记录光学参数并按内容复用', async () => {
    const source = await sharp(await png()).jpeg().withExif({
      IFD0: { Make: 'Camera', Model: 'Private Model', Artist: 'Private Author' },
      IFD2: { FocalLength: '35/1', FNumber: '28/10', ExposureTime: '1/125', ISOSpeedRatings: '200' },
      IFD3: { GPSLatitudeRef: 'N', GPSLatitude: '32/1 0/1 0/1', GPSLongitudeRef: 'W', GPSLongitude: '96/1 0/1 0/1' },
    }).toBuffer();
    expect(await exifr.gps(source)).toMatchObject({ latitude: 32, longitude: -96 });
    const saved = (await library.prepareImage(source))();
    expect(saved.data).toMatchObject({ kind: 'image', width: 32, height: 20 });
    expect(saved.data.exif).toContain('35 mm');
    expect(saved.data.exif).toContain('1/125 s');
    expect(saved.data.exif).not.toContain('Private');
    const output = readFileSync(mediaFile(store, 'file' in saved.data ? saved.data.file : ''));
    expect(await sharp(output).metadata()).toMatchObject({ format: 'webp', hasProfile: false });
    expect((await sharp(output).metadata()).exif).toBeUndefined();
    expect((await library.prepareImage(source))().key).toBe(saved.key);
  });

  it('保留两帧 GIF 动图及每帧尺寸', async () => {
    const frame = 2 * 2 * 3;
    const source = await sharp(Buffer.concat([Buffer.alloc(frame, 30), Buffer.alloc(frame, 175)]), {
      raw: { width: 2, height: 4, channels: 3, pageHeight: 2 },
    }).gif({ delay: [120, 170] }).toBuffer();
    const entry = (await library.prepareImage(source))();
    expect(entry.data).toMatchObject({ kind: 'gif', width: 2, height: 2 });
    const filename = 'file' in entry.data ? entry.data.file : '';
    expect(await sharp(mediaFile(store, filename), { animated: true }).metadata())
      .toMatchObject({ format: 'webp', pages: 2, pageHeight: 2, delay: [120, 170] });
  });

  it('Obsidian 视频扫描提示异常，导入经 FFmpeg 转码并抽首帧', async () => {
    const missing = vi.fn(async () => { throw new Error('ENOENT'); });
    expect(await hasFfmpeg(missing as unknown as typeof runFile)).toBe(false);
    expect(missing).toHaveBeenCalledWith('ffmpeg', ['-version'], { timeout: 5000, windowsHide: true });
    const installHint = process.platform === 'win32' ? 'winget install Gyan.FFmpeg' : process.platform === 'darwin' ? 'brew install ffmpeg' : '用系统包管理器安装 ffmpeg';
    await expect(library.prepareImport(Buffer.from('fake'), '短 录屏.mov')).rejects.toThrow(installHint);
    const image = await png();
    const run = vi.fn(async (command: string, args: string[]) => {
      if (command === 'ffprobe') return { stdout: '{"streams":[{"width":1920,"height":1080}],"format":{"duration":"4.1"}}', stderr: '' };
      const output = args.at(-1)!;
      writeFileSync(output, output.endsWith('.webp') ? image : Buffer.from('transcoded'));
      return { stdout: '', stderr: '' };
    });
    const note = (name: string, body: string) => ({ name, bytes: Buffer.from(`---\ncategory: essay\n---\n\n${body}`) });
    const files = [note('notes/录像.md', '![[短 录屏.mov]]\n\n[回放](<../attachments/短 录屏.mov>)'),
      note('遗失.md', '![[缺失.webm]]'), { name: 'attachments/短 录屏.mov', bytes: Buffer.alloc(26 * 1024 * 1024) }];
    const withoutFfmpeg = new ObsidianMigration(library, {}, { files });
    expect(withoutFfmpeg.rows.find(row => row.path === 'notes/录像.md')?.images?.[1]?.warning).toMatch(/FFmpeg.*25 MiB/);
    const migration = new ObsidianMigration(new MediaLibrary(store, true, run as unknown as typeof runFile), {}, { files });
    const [imported, missingVideo] = await migration.apply([{ path: 'notes/录像.md' }, { path: '遗失.md' }], async write => write());
    expect(missingVideo.error).toContain('未匹配到视频「缺失.webm」');
    expect(imported.error).toBeUndefined();
    const video = store.list('media').find(item => item.data.kind === 'video' && item.data.duration === 4.1)!;
    expect(run.mock.calls[0][1]).toEqual(expect.arrayContaining(['libx264', '+faststart', expect.stringContaining('min(1080,ih)')]));
    expect(run.mock.calls[2][1]).toEqual(expect.arrayContaining(['-frames:v', '1']));
    expect(video.data).toMatchObject({ kind: 'video', duration: 4.1, posterMediaId: expect.stringMatching(/^media-/) });
    const article = store.get('articles', imported.id)!;
    expect(article.data.status).toBe('draft');
    expect(article.body?.zh?.match(/\.\.\/\.\.\/assets\/[^ )]+\.mp4/g)).toEqual(Array(2).fill(bundleMediaPath(video.data.file)));
    const drafts = new ObsidianMigration(library, {}, { files: [note('备忘.md', '正文。')] });
    const [published] = await drafts.apply([{ path: '备忘.md' }], async write => write(), false, false);
    expect(store.get('articles', published.id)?.data.status).toBe('published');
  });

  it('Obsidian 手选带片段的视频附件并识别越界引用', () => {
    const path = 'notes/录像.md';
    const migration = new ObsidianMigration(library, {}, { files: [{ name: path,
      bytes: Buffer.from('[回放](clip.mp4#t=3)\n\n[越界](../../clip.mp4)') }] });
    const row = migration.rows[0];
    const clip = row.images!.find(item => item.name === 'clip.mp4')!;
    expect(clip).toMatchObject({ name: 'clip.mp4', video: true, state: 'missing' });
    expect(row.images!.find(item => item.name === '../../clip.mp4')?.state).toBe('outside');
    migration.addAttachments([{ name: 'clip.mp4', bytes: Buffer.from('video') }], { path, reference: clip.id });
    expect(row.images!.find(item => item.id === clip.id)).toMatchObject({ state: 'matched', source: 'attachments', video: true });
  });

  it('目录导入改写本地图，保留 YAML 并列出缺图，保护仍被引用的媒体', async () => {
    const image = await png();
    const migration = new ObsidianMigration(library, {}, { files: [
      { name: '笔记/文章.md', bytes: Buffer.from(`---\r\ntags: [归档]\r\ncategory: CATEGORY\r\n---\r\n# 新文章\r\n\r\n![[图 一.png|一帧]]\r\n![相对](<图 一.png> "窗外")\r\n![[原图/图 一.png]]\r\n![[未选.png]]`.replace('CATEGORY', store.site().articleCategories[0].id)) },
      { name: '笔记/图 一.png', bytes: image },
      { name: '归档/原图/图 一.png', bytes: image },
    ] });
    const [result] = await migration.apply(migration.rows.map(({ path }) => ({ path })), async write => write());
    const imported = store.get('articles', result.id)!;
    expect(missingMarkdownImages(imported.body?.zh ?? '').map(image => image.name)).toEqual(['图 一.png', '未选.png']);
    expect(parseMarkdownFile(readFileSync(store.path(`articles/${imported.key}/index.md`), 'utf8')).fields.tags).toEqual(['归档']);
    const ids = [...new Set(markdownMedia(imported.body!.zh!).filter(({ src }) => src.startsWith('../../assets/'))
      .map(({ src }) => store.list('media').find(({ data }) => bundleMediaPath(data.file) === src)!.key))];
    expect(ids).toHaveLength(1);
    expect(imported.body?.zh).toContain(`![一帧](${bundleMediaPath(store.get('media', ids[0])!.data.file)})`);
    expect(imported.body?.zh).toContain(`![相对](${bundleMediaPath(store.get('media', ids[0])!.data.file)} "窗外")`);
    const media = store.get('media', ids[0])!;
    store.save('about', 'index', { data: null, body: { zh: `![照片](${bundleMediaPath(media.data.file)})` } });
    expect(library.removeBatch([media.key]).kept[0].references).toEqual(expect.arrayContaining(['关于页', '文章 · 《新文章》']));
    const spare = (await library.prepareImage(await sharp(await png()).flop().negate().png().toBuffer()))();
    expect(library.removeBatch([spare.key]).removed).toEqual([spare.key]);
    expect(store.get('media', spare.key)).toBeUndefined();
  });

  it('单文件导入用正文定位同名笔记，再按笔记目录、仓库根与同名附件查图', async () => {
    const vault = join(directory, '.vault');
    const note = join(vault, '旅行', '川边.md');
    const images = ['旅行/近景.png', 'Attachments/远景.png', '旧资料/云.png'];
    const markdown = '# 川边\n\n先在河边走了一段。\n\n![[近景.png]]\n\n![[Attachments/远景.png]]\n\n![[旧资料/云.png]]\n\n![[不存在/远景.png]]';
    for (const [index, file] of images.entries()) {
      const [folder, name] = file.split('/');
      mkdirSync(join(vault, folder), { recursive: true });
      writeFileSync(join(vault, folder, name), await sharp({ create: { width: 32, height: 20, channels: 3, background: { r: index * 75, g: 85, b: 95 } } }).png().toBuffer());
    }
    writeFileSync(note, `---\ntags: [旅行]\n---\n${markdown}`);
    writeFileSync(join(vault, '川边.md'), '# 川边\n\n别处的正文。\n\n![[近景.png]]');
    writeFileSync(join(vault, '近景.png'), await sharp(await png()).resize(24).png().toBuffer());
    const migration = new ObsidianMigration(library, { obsidianDirectory: vault }, { files: [{ name: '川边.md', bytes: Buffer.from(`---\ncategory: ${store.site().articleCategories[0].id}\n---\n${markdown}`.replaceAll('\n', '\r\n')) }] });
    const [result] = await migration.apply(migration.rows.map(({ path }) => ({ path })), async write => write());
    const entry = store.get('articles', result.id)!;
    expect(missingMarkdownImages(entry.body?.zh ?? '').map(image => image.name)).toEqual(['远景.png']);
    expect(entry.data).toMatchObject({ title: { zh: '川边' }, description: {} });
    expect(splitMarkdown(entry.body!.zh!).markdownText).toMatch(/^先在河边走了一段。/);
    const ids = markdownMedia(entry.body!.zh!).filter(({ src }) => src.startsWith('../../assets/')).map(({ src }) => store.list('media').find(({ data }) => bundleMediaPath(data.file) === src)!.key);
    expect(ids).toHaveLength(3);
    expect(store.get('media', ids[0])?.data.width).toBe(32);
    expect(entry.body?.zh).toContain(`![](${bundleMediaPath(store.get('media', ids[0])!.data.file)})`);
    expect(entry.body?.zh).toContain('cairn-missing:');
  });

  it('多篇同名笔记正文仍相同时，将相对附件列为缺图', async () => {
    const vault = join(directory, '.vault');
    const body = '# 手记\n\n![[照片.png]]';
    const bytes = await png();
    for (const folder of ['东', '西']) {
      const path = join(vault, folder);
      mkdirSync(path, { recursive: true });
      writeFileSync(join(path, '手记.md'), body);
      writeFileSync(join(path, '照片.png'), bytes);
    }
    const migration = new ObsidianMigration(library, { obsidianDirectory: vault }, { files: [{ name: '手记.md', bytes: Buffer.from(`---\ncategory: ${store.site().articleCategories[0].id}\n---\n${body}`) }] });
    const [result] = await migration.apply(migration.rows.map(({ path }) => ({ path })), async write => write());
    const entry = store.get('articles', result.id)!;
    expect(missingMarkdownImages(entry.body?.zh ?? '').map(image => image.name)).toEqual(['照片.png']);
    expect(entry.body?.zh).toContain('cairn-missing:');
  });

  it('保留 Obsidian 笔记嵌入，坏图进入缺图清单，后续笔记继续导入', async () => {
    const body = '# 导入\n\n![[另一篇笔记.md]]\n\n![[坏图.png]]\n\n![[可用.png]]';
    const migration = new ObsidianMigration(library, {}, { files: [
      { name: '导入.md', bytes: Buffer.from(`---\ncategory: ${store.site().articleCategories[0].id}\n---\n${body}`) },
      { name: '另一篇笔记.md', bytes: Buffer.from(`---\ncategory: ${store.site().articleCategories[0].id}\n---\n# 另一篇\n\n正文`) },
      { name: '坏图.png', bytes: Buffer.from('bad image') },
      { name: '可用.png', bytes: await png() },
    ] });
    const imported = await migration.apply(migration.rows.map(({ path }) => ({ path })), async write => write());
    expect(imported).toHaveLength(2);
    const note = store.get('articles', imported.find(item => item.path === '导入.md')!.id)!;
    expect(missingMarkdownImages(note.body?.zh ?? '').map(image => image.name)).toEqual(['坏图.png']);
    expect(note.body?.zh).toMatch(/!\[\[另一篇笔记\.md\]\][\s\S]*!\[\]\(cairn-missing:[^)]+\)[\s\S]*!\[\]\(\.\.\/\.\.\/assets\/media-/);
  });

  it('多标签不推断分类，指定分类后沿用扫描结果导入', async () => {
    const { ObsidianMigration } = await import('../src/server/migration.ts');
    const migration = new ObsidianMigration(library, {}, { files: [{ name: '观察.md', bytes: Buffer.from('---\ntags: [旅行, 观察]\n---\n正文') }] });
    expect(migration.rows[0].category).toBeUndefined();
    expect((await migration.apply([{ path: '观察.md' }], async write => write()))[0].error).toContain('分类');
    const category = store.site().articleCategories[0].id;
    const [result] = await migration.apply([{ path: '观察.md', category }], async write => write());
    expect(store.get('articles', result.id)?.data.category).toBe(category);
    expect(await migration.apply([{ path: '观察.md', category }], async write => write())).toEqual([]);
  });

  it('清理 R2 只删除线上对象并保留本地文件和媒体记录', async () => {
    const entry = (await library.prepareImage(await png()))();
    const objectKey = `media/${entry.data.file}`;
    store.save('media', entry.key, { data: { ...entry.data, objectKey, url: `${r2.publicBaseUrl}/${objectKey}` } });
    saveSettings(directory, { r2 });
    const send = vi.spyOn(S3Client.prototype, 'send').mockResolvedValue(undefined);
    const app = await createApp({ directory, ffmpeg: false });
    const path = mediaFile(store, entry.data.file);
    const original = readFileSync(path);
    try {
      const response = await app.inject({ method: 'DELETE', url: '/api/media/remote', headers: workspaceHeaders(), payload: { objectKey, confirmed: true } });
      expect(response.statusCode).toBe(200);
      expect(send).toHaveBeenCalledExactlyOnceWith(expect.any(DeleteObjectCommand));
      expect(readFileSync(path)).toEqual(original);
      expect(store.get('media', entry.key)?.data).toEqual(entry.data);
    } finally { send.mockRestore(); await app.close(); }
  });
});

describe('外部只读集成', () => {
  it('Moerise 按页读取、在本地过滤标签与去重，并压缩可下载的配图', async () => {
    const moerise = { enabled: true, baseUrl: 'https://moerise.example', token: 'read-token', tag: '公开' };
    const image = await png();
    const fetcher = vi.fn<typeof fetch>(async (input, init) => {
      const url = new URL(String(input));
      expect(init?.headers).toMatchObject({ Authorization: 'Bearer read-token' });
      if (!url.pathname.endsWith('/notes')) return url.pathname === '/cover' ? asResponse(image) : new Response(null, { status: 401 });
      expect(url.pathname).toBe('/api/ext/v1/notes');
      expect(url.searchParams.get('state')).toBe('NORMAL');
      expect(url.searchParams.get('page_size')).toBe('50');
      expect(url.searchParams.has('tag')).toBe(false);
      const shared = { content: '导入正文\n#公开', tags: ['公开'], create_time: '2026-12-10T10:30:00Z' };
      return url.searchParams.get('page_token') ? Response.json({ notes: [
        { ...shared, name: 'memos/a', attachments: [{ name: 'attachments/a', filename: '图.png', type: 'image/png', content_url: '/cover' }] },
        { ...shared, name: 'memos/b', attachments: [{ name: 'attachments/b', filename: '私有图.png', type: 'image/png' }] },
      ] }) : Response.json({ notes: [{ ...shared, name: 'memos/private', tags: ['私有'] }], next_page_token: 'next' });
    });
    const notes = await moeriseNotes(moerise, library, fetcher);
    expect(notes.map(note => note.sourceId)).toEqual(['memos/a', 'memos/b']);
    const commit = await prepareMoerise(['memos/a', 'memos/b'], { moerise }, library, fetcher);
    const concurrent = await prepareMoerise(['memos/a'], { moerise }, library, fetcher);
    expect(commit()).toEqual({ count: 2, missing: ['私有图.png：Moerise 未提供只读下载地址'] });
    expect(concurrent()).toEqual({ count: 0, missing: [] });
    expect(fetcher.mock.calls.map(([url]) => String(url)).some(url => url.includes('/api/app/'))).toBe(false);
    expect(store.list('notes').find(entry => entry.data.sourceId === 'memos/a')?.data).toMatchObject({ status: 'draft',
      text: { zh: '导入正文' }, createdAt: '2026-12-10T10:30:00.000Z', images: [{ mediaId: expect.stringMatching(/^media-/) }] });
    expect(await moeriseNotes(moerise, library, fetcher)).toEqual([]);
  });

  it('Moerise 最多导入九张配图并保留纯图动态与原始时间', async () => {
    const moerise = { enabled: true, baseUrl: 'https://moerise.example', token: 'read-token', tag: '公开' };
    const image = await png();
    const attachments = Array.from({ length: 10 }, (_, index) => ({
      name: `attachments/${index}`, filename: `${index}.png`, type: 'image/png', content_url: `/image/${index}`,
    }));
    const fetcher = vi.fn<typeof fetch>(async input => String(input).includes('/notes?') ? Response.json({ notes: [{
      name: 'memos/pictures', content: '#公开', tags: ['公开'], create_time: '2026-12-10T12:34:56Z', attachments,
    }] }) : asResponse(image));
    const commit = await prepareMoerise(['memos/pictures'], { moerise }, library, fetcher);
    expect(commit()).toEqual({ count: 1, missing: ['2026-12-10：动态最多导入 9 张图片，其余图片已忽略'] });
    const note = store.list('notes').find(entry => entry.data.sourceId === 'memos/pictures')!.data;
    expect(note.text).toEqual({});
    expect(note.createdAt).toBe('2026-12-10T12:34:56.000Z');
    expect(note.images).toHaveLength(9);
    expect(fetcher).toHaveBeenCalledTimes(10);
  });

  it('Moerise 只重试失败附件并保留作者改过的文字和图注', async () => {
    const moerise = { enabled: true, baseUrl: 'https://moerise.example', token: 'read-token', tag: '公开' };
    const image = await png();
    const fetched: string[] = [];
    let downloadReady = false;
    const fetcher: typeof fetch = async input => {
      const { pathname } = new URL(String(input));
      if (pathname.endsWith('/notes')) return Response.json({ notes: [{ name: 'memos/retry', content: '原文', tags: ['公开'],
        create_time: '2026-12-10T12:34:56Z', attachments: ['first', 'second'].map(name => ({ name, filename: name, type: 'image/png', content_url: `/${name}` })),
      }] });
      fetched.push(pathname);
      return pathname === '/first' || downloadReady ? asResponse(image) : new Response(null, { status: 404 });
    };
    const sync = async () => (await prepareMoerise(undefined, { moerise }, library, fetcher))();
    expect(await sync()).toMatchObject({ count: 1, missing: [expect.stringContaining('second')] });
    const entry = store.list('notes').find(item => item.data.sourceId === 'memos/retry')!;
    store.save('notes', entry.key, { data: { ...entry.data, text: { zh: '改过的正文' }, images: [{ ...entry.data.images[0], title: { zh: '新图注' } }] } });
    downloadReady = true;
    expect(await sync()).toEqual({ count: 1, missing: [] });
    expect(fetched).toEqual(['/first', '/second', '/second']);
    const restored = store.get('notes', entry.key)!.data;
    expect(restored.text.zh).toBe('改过的正文');
    expect(restored.images).toHaveLength(2);
    expect(restored.images[0].title.zh).toBe('新图注');
    expect(restored.images[1]).toEqual({ mediaId: restored.images[0].mediaId, title: {} });
    expect(await sync()).toEqual({ count: 0, missing: [] });
    expect(fetched).toHaveLength(3);
  });

  it('Moerise 自动同步单飞导入，保留本地修改并记住已删除条目', async () => {
    const image = await png();
    const fetcher = vi.fn<typeof fetch>(async input => String(input).includes('/notes?') ? Response.json({ notes: [{
      name: 'memos/auto', content: '自动同步\n#公开', tags: ['公开'], create_time: '2026-12-10T12:34:56Z',
      attachments: [{ filename: '图.png', type: 'image/png', content_url: '/cover' }],
    }] }) : asResponse(image));
    const changed = vi.fn();
    const core = new CairnCore(directory, { ffmpeg: false, fetcher, changed });
    expect(await core.syncMoerise()).toEqual({ count: 0, missing: [] });
    expect(fetcher).not.toHaveBeenCalled();
    saveSettings(directory, { moerise: { enabled: true, baseUrl: 'https://moerise.example', token: 'fixture', tag: '公开' } });
    const first = core.syncMoerise();
    expect(core.syncMoerise()).toBe(first);
    expect(await first).toEqual({ count: 1, missing: [] });
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(changed).toHaveBeenCalledExactlyOnceWith(core.store, expect.objectContaining({ kind: 'workspace' }));
    const note = core.store.list('notes').find(entry => entry.data.sourceId === 'memos/auto')!;
    expect(note.data).toMatchObject({ status: 'draft', createdAt: '2026-12-10T12:34:56.000Z', images: [{ mediaId: expect.any(String) }] });
    await core.save('notes', note.key, { data: { ...note.data, text: { zh: '本地修改' } } });
    expect(await core.syncMoerise()).toEqual({ count: 0, missing: [] });
    expect(core.store.get('notes', note.key)?.data.text.zh).toBe('本地修改');
    await core.delete('notes', note.key);
    expect(JSON.parse(readFileSync(join(directory, '.cairn/moerise-dismissed.json'), 'utf8'))).toEqual({ sourceIds: ['memos/auto'] });
    expect(await core.moerise()).toEqual([]);
    expect(await core.syncMoerise()).toEqual({ count: 0, missing: [] });
    expect(await core.importMoerise(['memos/auto'])).toEqual({ count: 0, missing: [] });
    expect(loadContent(directory).notes.some(item => item.sourceId === 'memos/auto')).toBe(false);
  });

  it('OpenAI 兼容翻译保留 Markdown 媒体引用并拦截丢图译文', async () => {
    const cfg = { enabled: true, baseUrl: 'http://127.0.0.1:3000/v1/', apiKey: 'translation-token', model: 'local' };
    const source = '**你好**\n\n![树](../../assets/pine.jpg)';
    const english = '**Hello**\n\n![Pine](../../assets/pine.jpg)';
    const fetcher = vi.fn<typeof fetch>(async (input, init) => {
      expect(input).toBe('http://127.0.0.1:3000/v1/chat/completions');
      expect(JSON.parse(String(init?.body))).toMatchObject({ model: 'local', messages: [expect.anything(), { role: 'user', content: source }] });
      return Response.json({ choices: [{ message: { content: english } }] });
    });
    expect(await translate(source, cfg, fetcher)).toBe(english);
    await expect(translate(source, cfg, async () => Response.json({ choices: [{ message: { content: 'Hello' } }] }))).rejects.toThrow('修改了媒体引用');
  });
});

describe('发布与内容仓边界', () => {
  it('拖拽排序接口写入游戏和影集顺序', async () => {
    const app = await createApp({ directory, ffmpeg: false });
    try {
      for (const kind of ['games', 'gallery'] as const) {
        const items = store.list(kind).sort((a, b) => a.data.order - b.data.order || a.key.localeCompare(b.key));
        const keys = [items[1].key, items[0].key];
        const result = await app.inject({ method: 'PUT', url: `/api/order/${kind}`, headers: workspaceHeaders(), payload: keys });
        expect(result.statusCode).toBe(200);
        expect(store.list(kind).sort((a, b) => a.data.order - b.data.order).slice(0, 2).map(item => item.key)).toEqual(keys);
      }
    } finally { await app.close(); }
  });

  it('媒体校验识别 Markdown 图片完整地址，跳过正文和代码示例', () => {
    const body = '正文提到 media:example，行内代码 `![图](media:example)`。\n\n```md\n![图](media:example)\n```\n\n![实图][pine]\n\n[pine]: ../../assets/pine.jpg';
    expect(markdownMedia(body).map(({ src }) => src)).toEqual(['../../assets/pine.jpg']);
    const article = draftArticle('media-reference-check', body);
    expect(() => validate(store)).not.toThrow();
    store.save('articles', article.key, { data: { ...article.data, status: 'published' }, body: { zh: `${body}\n\n![错误](../../assets/pine_old.jpg)` } });
    expect(() => validate(store)).toThrow('assets/pine_old.jpg: 找不到媒体文件');
  });

  it('Windows 为大小写不同的媒体引用保留删除保护并使用登记文件名', async () => {
    const entry = (await library.prepareImage(await png()))();
    const body = `![实图][photo]\n\n[photo]: ../../assets/${entry.data.file.toUpperCase()}`;
    const article = draftArticle('mixed-case', body);
    const platform = process.platform;
    Object.defineProperty(process, 'platform', { value: 'win32' });
    try {
      expect(library.removeBatch([entry.key])).toEqual({ removed: [], kept: [{ id: entry.key, references: ['文章 · 《草稿文章》'] }] });
      const url = `https://media.example/${entry.data.file}`;
      store.save('media', entry.key, { data: { ...entry.data, url } });
      store.save('articles', article.key, { data: { ...article.data, status: 'published' } });
      const content = loadContent(directory);
      expect(content.media.find(item => item.id === entry.key)).toMatchObject({ file: entry.data.file, url });
      expect(content.assetPaths.has(entry.data.file.toUpperCase())).toBe(false);
    } finally { Object.defineProperty(process, 'platform', { value: platform }); }
  });

  it('清空最后一种区块标题译文后清理空对象，且支持站名与项目/关于导航位置补丁', async () => {
    const app = await createApp({ directory, ffmpeg: false });
    try {
      const patch = (changes: unknown[]) => app.inject({ method: 'PATCH', url: '/api/home', headers: workspaceHeaders(), payload: { changes } });
      expect((await patch([
        { field: 'copy.homeRecentWriting.zh', value: '近作' },
        { field: 'copy.homeRecentWriting.en', value: null },
      ])).statusCode).toBe(200);
      expect(store.site().copy?.homeRecentWriting).toEqual({ zh: '近作' });

      const cleared = await patch([{ field: 'copy.homeRecentWriting.zh', value: null }]);
      expect(cleared.statusCode).toBe(200);
      expect(store.site().copy?.homeRecentWriting).toBeUndefined();

      const positioned = await patch([
        { field: 'name', value: '新站名' },
        { field: 'sections.projects.enabled', value: true },
        { field: 'sections.projects.navPosition', value: 'header' },
        { field: 'sections.about.navPosition', value: 'footer' },
      ]);
      expect(positioned.statusCode).toBe(200);
      expect(store.site().name).toBe('新站名');
      expect(store.site().sections?.projects?.navPosition).toBe('header');
      expect(store.site().sections?.about?.navPosition).toBe('footer');
      expect((await patch([{ field: '站点名称', value: '另一站名' }])).statusCode).toBe(400);
      expect(store.site().name).toBe('新站名');
    } finally { await app.close(); }
  });

  it('校验错误按字段名和行号提示，不误归为请填写正文', async () => {
    const { validationMessage } = await import('../src/server/validation.ts');
    const { siteSchema, nowSchema } = await import('@cairn/shared');
    const siteResult = siteSchema.safeParse({ ...store.site(), copy: { homeRecentWriting: {} } });
    expect(siteResult.success).toBe(false);
    if (!siteResult.success) {
      const message = validationMessage(siteResult.error, directory);
      expect(message).toContain('最近文章标题');
      expect(message).not.toContain('请填写正文');
    }
    const nowResult = nowSchema.safeParse([
      { id: 'one', text: { zh: '有效近况' }, status: 'published' },
      { id: 'two', text: {}, status: 'published' },
    ]);
    expect(nowResult.success).toBe(false);
    if (!nowResult.success) {
      const { ContentValidationError } = await import('@cairn/shared');
      const message = validationMessage(new ContentValidationError(join(directory, 'now.json'), nowResult.error), directory);
      expect(message).toContain('第 2 条近况');
    }
  });

  it('外观按组补丁保留已有 theme.css，首页补丁保留其他导航设置', async () => {
    const app = await createApp({ directory, ffmpeg: false });
    try {
      writeFileSync(store.path('theme.css'), '.hero-greeting { letter-spacing: 0.04em; }\n');
      const patchTheme = await app.inject({
        method: 'PATCH',
        url: '/api/appearance',
        headers: workspaceHeaders(),
        payload: { colors: { bg: '#FAF9F5' } },
      });
      expect(patchTheme.statusCode).toBe(200);
      expect(readFileSync(store.path('theme.css'), 'utf8')).toContain('letter-spacing: 0.04em');

      const heroSet = await app.inject({
        method: 'PATCH',
        url: '/api/home',
        headers: workspaceHeaders(),
        payload: { changes: [{ field: 'hero', value: { mediaId: 'pine', x: 0, y: 100 } }] },
      });
      expect(heroSet.statusCode).toBe(200);
      expect(new ContentStore(directory).site().hero).toEqual({ mediaId: 'pine', x: 0, y: 100 });
      const oldColors = await app.inject({ method: 'PATCH', url: '/api/appearance', headers: workspaceHeaders(),
        payload: { colors: { dark: { bg: '#181E1A' } } } });
      expect(oldColors.statusCode).toBe(400);
      expect(JSON.parse(readFileSync(store.path('theme.json'), 'utf8')).colors).toEqual({ bg: '#FAF9F5' });
      const oldHero = await app.inject({ method: 'PATCH', url: '/api/home', headers: workspaceHeaders(),
        payload: { changes: [{ field: 'hero', value: { dark: { mediaId: 'pine' } } }] } });
      expect(oldHero.statusCode).toBe(400);
      expect(store.site().hero).toEqual({ mediaId: 'pine', x: 0, y: 100 });
      const clear = await app.inject({ method: 'PATCH', url: '/api/home', headers: workspaceHeaders(),
        payload: { changes: [{ field: 'hero', value: null }] } });
      expect(clear.statusCode).toBe(200);
      expect(new ContentStore(directory).site().hero).toBeUndefined();

      expect((await app.inject({
        method: 'PATCH',
        url: '/api/home',
        headers: workspaceHeaders(),
        payload: { changes: [{ field: 'sections.projects.navPosition', value: 'header' }] },
      })).statusCode).toBe(200);
      expect((await app.inject({
        method: 'PATCH',
        url: '/api/home',
        headers: workspaceHeaders(),
        payload: { changes: [{ field: 'sections.about.enabled', value: false }] },
      })).statusCode).toBe(200);
      expect(store.site().sections?.projects?.navPosition).toBe('header');
      expect(store.site().sections?.about).toEqual({ enabled: false });
      expect(sectionVisibility(store.site(), 'about')).toMatchObject({ enabled: false });
    } finally {
      await app.close();
    }
  });
});

it('浏览器授权完成后读取账号，切换设备码时先结束旧授权', async () => {
  const { CloudflareAuthorization, cfLoginArgs } = await import('../src/server/cloudflare.ts');
  const accounts = [{ id: 'a'.repeat(32), name: '样本文档' }];
  expect(cfLoginArgs('browser')).toEqual(['auth', 'create', 'cairn', '--no-device', '--scopes', 'account:read', 'workers_scripts:write', 'd1:write']);
  expect(cfLoginArgs('device')).toContain('--device');
  const events: string[] = [];
  let complete!: () => void;
  let fail!: (error: Error) => void;
  const lookup = vi.fn(async () => accounts);
  const login = new CloudflareAuthorization(lookup, (mode, device) => {
    events.push(mode);
    const done = new Promise<void>((resolve, reject) => { complete = resolve; fail = reject; });
    const reject = fail;
    if (mode === 'device') device({ url: 'https://dash.cloudflare.com/activate', code: 'FIXTURE' });
    return { done, stop: () => { events.push('stop'); reject(new Error('已取消')); } };
  });
  expect(await login.start('browser')).toEqual({ state: 'waiting', mode: 'browser' });
  expect(await login.start('device')).toMatchObject({ state: 'waiting', mode: 'device', code: 'FIXTURE' });
  expect(events).toEqual(['browser', 'stop', 'device']);
  fail(new Error('已拒绝'));
  await vi.waitFor(() => expect(login.status).toEqual({ state: 'failed', mode: 'device', message: '已拒绝' }));
  expect(lookup).not.toHaveBeenCalled();
  await login.start('browser');
  complete();
  await vi.waitFor(() => expect(login.status).toEqual({ state: 'ready', accounts }));
  await login.stop();
  expect(login.status).toEqual({ state: 'idle' });
});

it('预览以 shareId 标识主动共享，失败可重试且成功仅消费一次', () => {
  const preview = new Preview();
  const target = { kind: 'site', field: 'author', locale: 'zh' } as const;
  const share = { session: 'local', target, route: '', excerpt: '松间' };
  preview.shareSelection(share);
  const { shareId } = preview.selection('chat-a').selection!;
  expect(preview.quoteSelection('chat-a', shareId, 'claim')).toBe(true);
  expect(preview.quoteSelection('chat-b', shareId, 'claim')).toBe(false);
  expect(preview.quoteSelection('chat-a', shareId, 'retry')).toBe(true);
  expect(preview.quoteSelection('chat-b', shareId, 'claim')).toBe(true);
  expect(preview.quoteSelection('chat-b', shareId, 'consumed')).toBe(true);
  expect(preview.selection('chat-b').consumed).toBe(true);
  preview.shareSelection({ ...share, session: 'chat-b' });
  expect(preview.selection('chat-b').selection!.shareId).toBeGreaterThan(shareId);
});

it('助手通过统一接口导入已绑定库中的媒体', async () => {
  const vault = join(directory, '.vault');
  mkdirSync(join(vault, '附件'), { recursive: true });
  const path = '附件/封面.png';
  writeFileSync(join(vault, path), await png());
  saveSettings(directory, { obsidianDirectory: vault });
  const app = await createApp({ directory, localOwner: 'studio', ffmpeg: false });
  try {
    await app.listen({ host: '127.0.0.1', port: 0 });
    const result: MediaImportResult = await callApi(connectionFor(store)!, 'POST', '/api/media/import', { path });
    expect(result.failed).toEqual([]);
    expect(result.imported[0].entry.data.kind).toBe('image');
  } finally { await app.close(); }
});

it('keeps comment identities stable after renaming and reusing an article slug', () => {
  const article = draftArticle('comment-original', '正文');
  const renamed = store.rename('articles', article.key, 'comment-renamed', article.revision);
  expect(renamed.data).toMatchObject({ slug: 'comment-renamed', commentThread: 'comment-original' });
  store.moveToTrash('articles', renamed.key);
  const replacement = draftArticle('comment-original', '新正文');
  expect(replacement.data.commentThread).toMatch(/^[a-f0-9-]{36}$/);
  const restored = store.restoreTrash(store.trash().find(entry => entry.key === renamed.key)!.id);
  expect(restored.data).toMatchObject({ commentThread: 'comment-original' });
  expect(store.rename('articles', renamed.key, 'comment-final').data).toMatchObject({ commentThread: 'comment-original' });
  store.moveToTrash('articles', 'comment-final');
  store.moveToTrash('articles', replacement.key);
  store.clearTrash();
  const restarted = new ContentStore(directory);
  expect(restarted.save('articles', article.key, { data: article.data, body: { zh: '第三篇文章' } }).data.commentThread)
    .not.toBe(replacement.data.commentThread);
  expect(restarted.get('articles', article.key)?.data.commentThread).toMatch(/^[a-f0-9-]{36}$/);
});

it('redacts comment secrets from settings and preserves omitted keys', async () => {
  const secret = 'cairn-comment-private-sentinel';
  saveSettings(directory, { comments: { googleClientId: 'google', googleSecret: secret, sessionSecret: secret, steamApiKey: secret } });
  const app = await createApp({ directory });
  try {
    const headers = workspaceHeaders();
    const initial = await app.inject({ url: '/api/settings', headers });
    expect(initial.statusCode).toBe(200);
    expect(initial.body).not.toContain(secret);
    expect(initial.json().comments.configured).toMatchObject({ googleSecret: true, steamApiKey: true });
    const saved = await app.inject({ method: 'PATCH', url: '/api/settings/service', headers,
      payload: { site: { comments: { enabled: true } }, local: { comments: { steamApiKey: null } } } });
    expect(saved.statusCode).toBe(200);
    expect(saved.body).not.toContain(secret);
    expect(readSettings(directory).comments).toMatchObject({ sessionSecret: secret, googleSecret: secret, commentsConfigVersion: 1 });
    expect(readSettings(directory).comments?.steamApiKey).toBeUndefined();
    const invalid = await app.inject({ method: 'PATCH', url: '/api/settings/service', headers,
      payload: { site: {}, local: { comments: { googleClientId: '' } } } });
    expect(invalid.statusCode).toBe(400);
    expect(invalid.body).not.toContain(secret);
  } finally { await app.close(); }
});

it('isolates foreign D1 databases, migrates and manages comments through the Cloudflare REST client', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const { randomUUID } = await import('node:crypto');
  const { CloudflareClient } = await import('../src/server/cloudflare.ts');
  const { deployComments, verifyCommentsDatabase } = await import('../src/server/comments-deploy.ts');
  const { CommentsManagement } = await import('../src/server/comments.ts');
  const { publicationReceipts, writePublicationReceipts } = await import('../src/server/receipt.ts');
  const target = { accountId: 'a'.repeat(32), worker: 'fixture' };
  const databases = new Map<string, { name: string; db: InstanceType<typeof DatabaseSync> }>();
  const foreign = randomUUID(), db = new DatabaseSync(':memory:');
  db.exec("CREATE TABLE meta(key TEXT PRIMARY KEY,value TEXT); INSERT INTO meta VALUES ('site_id','foreign')");
  databases.set(foreign, { name: 'cairn-comments-fixture', db });
  let d1Requests = 0;
  let denied = true;
  let failMarker = true;
  let loseCreationReceipt = false;
  const cloud = new CloudflareClient(async (input, init) => {
    const url = new URL(String(input));
    if (denied) return Response.json({ errors: [{ message: 'cairn-private-error-sentinel' }] }, { status: 403 });
    const respond = (result: unknown) => Response.json({ success: true, result });
    if (url.pathname.endsWith('/database')) {
      if (init?.method === 'POST') {
        const { name } = JSON.parse(String(init.body));
        const uuid = randomUUID(); databases.set(uuid, { name, db: new DatabaseSync(':memory:') });
        if (loseCreationReceipt) throw new DOMException('Timed out', 'TimeoutError');
        return respond({ uuid, name });
      }
      return respond([...databases].map(([uuid, { name }]) => ({ uuid, name })));
    }
    d1Requests++;
    const database = databases.get(url.pathname.split('/').at(-2)!)!.db;
    const inputBody = JSON.parse(String(init?.body));
    const statements = inputBody.batch ?? [inputBody];
    if (failMarker && statements.some(({ sql }: { sql: string }) => sql.includes("VALUES ('site_id'"))) {
      failMarker = false;
      return Response.json({ success: false }, { status: 502 });
    }
    database.exec('BEGIN');
    try {
      const results = statements.map(({ sql, params = [] }: { sql: string; params?: (string | number | null)[] }) => ({
        success: true, results: database.prepare(sql).all(...params),
      }));
      database.exec('COMMIT');
      return respond(results);
    } catch {
      database.exec('ROLLBACK');
      return respond([{ success: false, results: [] }]);
    }
  }, async () => 'fixture-token');
  try {
    await expect(verifyCommentsDatabase(cloud, target)).rejects.toMatchObject({ statusCode: 403 });
    store.writeJson('site.json', { ...store.site(), comments: { enabled: true, allowGuest: true, moderateGuest: true } });
    vi.spyOn(cloud, 'inspectWorker').mockResolvedValue(undefined);
    const plan = await preparePublish(store, target, cloud);
    expect(plan.verification).toMatchObject({ state: 'unavailable', authorize: true });
    expect(JSON.stringify(plan)).not.toContain('cairn-private-error-sentinel');
    denied = false;
    saveSettings(directory, { comments: { ownerEmail: 'owner@example.test', resendApiKey: 'test-key', resendFrom: 'sender@example.test' } });
    const settings = readSettings(directory);
    const publishComments = (destination = target) => deployComments(store, cloud, destination, undefined, store.site(), settings, 'https://example.test', 'export default {}');
    await expect(publishComments()).rejects.toThrow();
    expect(databases.size).toBe(2);
    const interrupted = [...databases.keys()].find(id => id !== foreign);
    const deployed = await publishComments();
    const fields = deployed.fields;
    expect(fields.commentsDbId).toBe(interrupted);
    const lostTarget = { ...target, worker: 'lost-receipt' };
    loseCreationReceipt = true;
    await expect(publishComments(lostTarget)).rejects.toThrow('建库结果未确认');
    loseCreationReceipt = false;
    await expect(publishComments(lostTarget)).rejects.toThrow('建库结果未确认');
    expect(databases.size).toBe(3);
    const [lostId, lost] = [...databases].find(([, { name }]) => name === 'cairn-comments-lost-receipt')!;
    expect(lost.db.prepare('SELECT count(*) AS count FROM sqlite_master').get()).toMatchObject({ count: 0 });
    lost.db.close(); databases.delete(lostId);
    await expect(publishComments(lostTarget)).resolves.toBeDefined();
    expect(databases.get(fields.commentsDbId)?.name).toBe('cairn-comments-fixture-' + fields.commentsSiteId.slice(0, 6));
    const receipt = { ...target, ...fields, url: 'https://example.test', defaultUrl: false, versionId: 'version', publishedAt: new Date().toISOString(), items: {}, remoteObjectKeys: [],
      commentPaths: { 'article:original': '/writing/renamed/' } };
    const key = target.accountId + ':' + target.worker;
    writePublicationReceipts(store, { lastTarget: key, targets: { [key]: receipt } });
    expect(publicationReceipts(store).targets[key]).toMatchObject(fields);
    await expect(verifyCommentsDatabase(cloud, target, receipt)).resolves.toMatchObject({ site_id: fields.commentsSiteId, schema_version: '1' });
    await expect(verifyCommentsDatabase(cloud, target, { ...receipt, commentsDbId: foreign })).rejects.toThrow('归属');
    const own = databases.get(fields.commentsDbId)!.db;
    own.exec("INSERT INTO users(id,provider,provider_uid,display_name,email,created_at,updated_at) VALUES ('guest','guest','guest','访客','guest@example.test',1,1)");
    own.exec("INSERT INTO comments(id,thread_id,page_key,user_id,author_name,body,status,created_at) VALUES ('root','article:original','/writing/original/','guest','访客','留言','pending',1)");
    const send = vi.fn(async (_input: unknown, _init?: RequestInit) => Response.json({ id: 'email' }))
      .mockResolvedValueOnce(Response.json({}, { status: 429 }));
    const management = new CommentsManagement(store, cloud, send as typeof fetch);
    d1Requests = 0;
    expect(await management.summary()).toEqual({ pending: 1 });
    expect(d1Requests).toBe(1);
    d1Requests = 0;
    expect(await management.list({ status: 'pending' })).toMatchObject({ pending: 1, comments: [{ id: 'root', pageKey: '/writing/renamed/' }] });
    expect(d1Requests).toBe(1);
    expect(await management.approve('root')).toMatchObject({ ok: true, notification: 'retry' });
    expect(await management.list({})).toMatchObject({ pending: 0, total: 1, comments: [{ id: 'root', status: 'approved', notification: 'retry' }] });
    await Promise.all([management.approve('root'), management.approve('root')]);
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[0][1]?.headers).toMatchObject({ 'Idempotency-Key': 'comment-root' });
    expect(send.mock.calls[1][1]?.headers).toMatchObject({ 'Idempotency-Key': 'comment-root' });
    send.mockRejectedValueOnce(new DOMException('Timed out', 'TimeoutError'));
    expect(await management.reply('root', { body: '站长回复' })).toMatchObject({ notification: 'unknown' });
    expect(send).toHaveBeenCalledTimes(3);
    expect(JSON.parse(String(send.mock.calls[2][1]?.body)).text).toContain('https://example.test/writing/renamed/#comments');
    const { comments: [reply] } = await management.list({});
    expect(reply).toMatchObject({ isOwner: true, parentId: 'root', notification: 'unknown' });
    writePublicationReceipts(store, { lastTarget: key, targets: { [key]: { ...receipt, commentPaths: { 'article:original': '/writing/renamed-again/' } } } });
    send.mockResolvedValueOnce(Response.json({}, { status: 429 }));
    expect(await management.retryNotification(reply.id)).toMatchObject({ notification: 'unknown' });
    expect(send.mock.calls[3][1]?.body).toBe(send.mock.calls[2][1]?.body);
    expect(send.mock.calls[3][1]?.headers).toEqual(send.mock.calls[2][1]?.headers);
    expect(await management.retryNotification(reply.id)).toMatchObject({ ok: true, notification: undefined });
    expect(send.mock.calls[4][1]?.body).toBe(send.mock.calls[2][1]?.body);
    expect(own.prepare('SELECT notified,notify_payload FROM comments WHERE id=?').get(reply.id)).toMatchObject({ notified: 1, notify_payload: null });
    own.prepare('UPDATE comments SET notified=0,notify_attempt=-1,notify_started=1,notify_payload=? WHERE id=?').run(String(send.mock.calls[2][1]?.body), reply.id);
    expect(await management.retryNotification(reply.id)).toMatchObject({ notification: 'expired' });
    expect(send).toHaveBeenCalledTimes(5);
    await management.remove('root');
    expect(await management.list({})).toMatchObject({ comments: [] });
    expect(own.prepare("SELECT count(*) AS count FROM comments WHERE status='deleted'").get()).toMatchObject({ count: 2 });
    own.exec("WITH RECURSIVE ids(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM ids WHERE n<31) INSERT INTO comments(id,thread_id,page_key,user_id,author_name,body,status,created_at) SELECT 'page-'||n,'article:original','/writing/original/', (SELECT id FROM users LIMIT 1),'访客','分页','pending',n FROM ids");
    d1Requests = 0;
    const firstPage = await management.list({});
    expect(d1Requests).toBe(1);
    expect(firstPage.comments).toHaveLength(30);
    expect(firstPage.pending).toBe(31);
    expect(firstPage.total).toBe(31);
    expect(firstPage.nextCursor).not.toBeNull();
    const secondPage = await management.list({ cursor: firstPage.nextCursor });
    expect(secondPage.comments).toHaveLength(1);
    expect(secondPage.total).toBe(31);
    expect(secondPage.nextCursor).toBeNull();
    expect(new Set([...firstPage.comments, ...secondPage.comments].map(row => row.id)).size).toBe(31);
    own.exec("UPDATE meta SET value='foreign' WHERE key='site_id'");
    await expect(management.list({})).rejects.toThrow('归属校验失败');
    expect(await management.summary()).toEqual({});
    own.prepare("UPDATE meta SET value=? WHERE key='site_id'").run(fields.commentsSiteId);
    own.exec("UPDATE meta SET value='0' WHERE key='schema_version'");
    await expect(management.list({})).rejects.toThrow('版本不受支持');
    await expect(cloud.d1Query(target.accountId, fields.commentsDbId, [{ sql: 'invalid sql' }])).rejects.toThrow('D1 查询失败');
  } finally { for (const { db } of databases.values()) db.close(); }
});
