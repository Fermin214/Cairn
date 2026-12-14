import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, truncateSync, utimesSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  contrast, exampleContentDirectory, loadContent, missingImageUrl, parsePreferences,
  repositoryRoot, resolveHomeConfig, siteAuthor, siteSchema, themeCss, validateTheme,
} from '@cairn/shared';
import { applyCandidate, CandidatePreview, checkAssetSizes, prepareCandidate, reviewCandidateDependencies, streamDeploy } from '../src/server/candidate.ts';
import { createApp } from '../src/server/app.ts';
import { workspaceHeader } from '../src/contracts.ts';
import { hash, readJson, writeJson } from '../src/server/fs-utils.ts';
import { readPreferences, savePreferences } from '../src/server/preferences.ts';
import { freezeContent, publicationChanges, publicationStatus, recordReceipt, snapshot, snapshotInputPath, snapshotPath } from '../src/server/publication-state.ts';
import { ContentStore } from '../src/server/store.ts';
import { colorsFromHero } from '../src/server/theme-colors.ts';
import { saveSettings } from '../src/server/local-settings.ts';
import { MediaLibrary, runFile } from '../src/server/media.ts';
import type { r2Client } from '../src/server/media.ts';
import { initializeWorkspace } from '../src/server/workspace.ts';
import { ObsidianMigration, originFor } from '../src/server/migration.ts';
import { resolvePublishDependencies } from '../src/server/publish-dependencies.ts';

vi.mock('node:fs', async original => {
  const actual = await original<typeof import('node:fs')>();
  return { ...actual, renameSync: vi.fn(actual.renameSync) };
});

let root: string;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'cairn-workflows-')); });
afterEach(() => rmSync(root, { recursive: true, force: true }));

it('starts with a name-only card and resolves optional bilingual author credit', () => {
  const directory = initializeWorkspace({ directory: root, site: { name: '松间', bilingual: false, url: '' } });
  const site = new ContentStore(directory).site();
  expect(site).toMatchObject({ name: '松间', author: {}, greeting: {}, description: {}, url: '' });
  expect(siteAuthor(site, 'zh')).toBe('松间');
  expect(siteAuthor(siteSchema.parse({ name: '松间', author: { zh: '松 & 石' } }), 'en')).toBe('松 & 石');
  expect(siteAuthor(siteSchema.parse({ name: '松间', author: { zh: '松', en: 'Pine' } }), 'en')).toBe('Pine');
});

it('checks the exact static asset byte limit and requires confirmation before dry-run', async () => {
  const file = join(root, 'clip.mp4');
  writeFileSync(file, '');
  truncateSync(file, 25 * 1024 * 1024);
  expect(checkAssetSizes(root)).toEqual(['clip.mp4']);
  truncateSync(file, 25 * 1024 * 1024 + 1);
  expect(() => checkAssetSizes(root)).toThrow(/clip.mp4.*25 MiB/);
  const id = 'f4607eb3-77e1-441b-b466-34f549ef7c28';
  const store = new ContentStore(root);
  writeJson(store.path(`.cairn/candidates/${id}/candidate.json`), { id, siteId: 'fixture', worker: 'test-site',
    url: 'https://test.example', revision: '', select: [], dependencies: [], changes: [], addedRoutes: [], removedRoutes: [],
    omittedNowLinks: [], routes: ['/'], media: [], blobs: [], localMedia: {}, program: 'fixture', scope: 'selected' });
  await expect(applyCandidate(store, id, true, async summary => { expect(summary.id).toBe(id); return false; })).rejects.toThrow(/完整 ID/);
});

it('advances the snapshot only after a deployment receipt and keeps edits made during deployment', async () => {
  const store = new ContentStore(initializeWorkspace({ directory: root, site: { name: '松间', bilingual: false, url: 'https://test.example' } }));
  const accountId = '0123456789abcdef'.repeat(2);
  const worker = 'test-site';
  const versionId = '19cf36aa-4536-4afb-8947-84498b449a26';
  const create = (id: string, text: string, status: 'published' | 'draft' = 'published') => store.save('articles', id, {
    data: { id, slug: id, status, category: 'essay', title: { zh: id }, date: '2026-12-12' }, body: { zh: text },
  });
  const visitor = new CandidatePreview();
  const media = 'shared-image';
  saveSettings(store.root, { r2: { accountId, bucket: 'media', accessKeyId: 'test', secretAccessKey: 'test', publicBaseUrl: 'https://media.example' } });
  mkdirSync(store.path('.cairn/media-staging'), { recursive: true });
  for (const id of [media, 'private-image']) {
    cpSync(join(exampleContentDirectory, 'assets/pine.jpg'), store.path(`.cairn/media-staging/${id}.jpg`));
    store.save('media', id, { data: { id, kind: 'image', file: `${id}.jpg`, width: 100, height: 100, status: 'draft' } });
  }
  const upload = vi.fn();
  const r2 = (() => ({ send: upload, destroy() {} })) as unknown as typeof r2Client;
  const run = vi.fn<NonNullable<Parameters<typeof applyCandidate>[4]>>().mockResolvedValue({ stdout: `Current Version ID: ${versionId}\nDeploy complete` });
  try {
    create('article-a', '线上甲');
    const first = await prepareCandidate(store, visitor, { worker, accountId, select: [], full: true });
    await expect(applyCandidate(store, first.id, false, async () => false, run)).rejects.toThrow(/完整 ID/);
    await applyCandidate(store, first.id, false, async () => true, run);
    expect(run.mock.calls[0][1]).toEqual(expect.arrayContaining(['--profile', 'cairn']));
    const a = store.get('articles', 'article-a')!;
    store.save('articles', a.key, { data: a.data, body: { zh: '甲改一半' } });
    store.save('site', 'index', { data: { ...store.site(), url: 'https://unfinished.example' } });
    const b = create('article-b', `乙完成\n\n![共有图片](media:${media})`, 'draft');
    create('article-c', `丙私稿\n\n![共有图片](media:${media}) ![私图](media:private-image)`, 'draft');
    writeFileSync(store.path('site-extra.txt'), '留在本机');
    const second = await prepareCandidate(store, visitor, { worker, accountId, select: [{ kind: 'articles', id: b.key }] });
    const frozen = new ContentStore(store.path(`.cairn/candidates/${second.id}/input`));
    expect(frozen.site().url).toBe('https://test.example');
    expect(store.site().url).toBe('https://unfinished.example');
    expect(frozen.get('articles', a.key)?.body?.zh).toBe('线上甲');
    expect(frozen.get('articles', 'article-c')).toBeUndefined();
    expect(second.routes).not.toContain('/writing/article-c/');
    expect(second.r2?.uploads.map(item => item.id)).toEqual([media]);
    const url = new URL('/writing/article-b/', second.preview);
    const response = await fetch(url);
    const localPath = (await response.text()).match(/\/__cairn_media\/[^" ]+\.jpg/)?.[0];
    expect(localPath).toBeDefined();
    expect((await fetch(new URL(localPath!, url))).status).toBe(200);
    expect(readFileSync(store.path(`.cairn/candidates/${second.id}/dist/writing/article-b/index.html`), 'utf8')).toContain('https://media.example/');
    upload.mockImplementationOnce(async () => {
      store.save('articles', b.key, { data: b.data, body: { zh: '乙上传时继续编辑' } });
    });
    run.mockRejectedValueOnce(new Error('connection lost'));
    await expect(applyCandidate(store, second.id, false, async () => true, run, r2)).rejects.toThrow(/Cloudflare/);
    expect(store.get('articles', b.key)?.body?.zh).toBe('乙上传时继续编辑');
    store.save('articles', b.key, { data: b.data, body: b.body });
    run.mockResolvedValueOnce({ stdout: 'Deploy complete' });
    await expect(applyCandidate(store, second.id, false, async () => true, run, r2)).rejects.toThrow(/回执/);
    expect(publicationStatus(store).last?.receipt.id).toBe(first.id);
    const secondVersion = '429b2b42-84fd-4577-ac2d-d122208ffb17';
    run.mockImplementationOnce(async () => {
      store.save('articles', b.key, { data: b.data, body: { zh: '乙部署时继续编辑' } });
      return { stdout: `Current Version ID: ${secondVersion}\nDeploy complete` };
    });
    const active = store.path('.cairn/public/active.json');
    const previous = readJson(active);
    const native = await vi.importActual<typeof import('node:fs')>('node:fs');
    vi.mocked(renameSync).mockImplementation((source, destination) => {
      if (destination === active) throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
      native.renameSync(source, destination);
    });
    try {
      await expect(applyCandidate(store, second.id, false, async () => true, run, r2)).rejects.toMatchObject({ code: 'EPERM' });
    } finally { vi.mocked(renameSync).mockReset(); }
    expect(readJson(active)).toEqual(previous);
    const publicRoot = snapshotPath(accountId, worker);
    expect(readJson(store.path(`${publicRoot}/receipt.json`))).toMatchObject({ id: second.id });
    expect(publicationStatus(store).last?.receipt.id).toBe(first.id);
    expect(publicationStatus(store).last?.store.get('articles', a.key)?.body?.zh).toBe('线上甲');
    expect(snapshot(store, accountId, worker)?.receipt.id).toBe(first.id);
    expect(snapshotInputPath(store, publicRoot, 'receipt.json')).toBe(`${publicRoot}/snapshots/${first.id}/input`);
    expect(existsSync(frozen.path('site.json'))).toBe(true);
    const deployCalls = run.mock.calls.length;
    await applyCandidate(store, second.id, false, async () => true, run, r2,
      async () => ({ versionId: secondVersion, message: undefined, time: undefined }));
    expect(run).toHaveBeenCalledTimes(deployCalls);
    expect(publicationStatus(store).last?.receipt.id).toBe(second.id);
    expect(upload).toHaveBeenCalledTimes(1);
    expect(existsSync(store.path(`${snapshotPath(accountId, worker)}/snapshots/${first.id}`))).toBe(false);
    expect(store.get('media', media)?.data).toMatchObject({ status: 'published', url: expect.stringContaining('https://media.example/') });
    expect(store.get('media', 'private-image')?.data.status).toBe('draft');
    const online = snapshot(store, accountId, worker)!.store;
    expect(online.get('articles', b.key)?.body?.zh).toContain('乙完成');
    expect(store.get('articles', b.key)?.body?.zh).toBe('乙部署时继续编辑');
    expect(store.get('articles', b.key)?.data.status).toBe('draft');
    expect(publicationChanges(store, online).map(change => change.id)).toEqual(expect.arrayContaining([a.key, b.key, 'article-c']));
  } finally { await visitor.stop(); }
}, 60_000);

it('isolates invalid work and counts only media that visitors can use, including legacy R2 media', async () => {
  const store = new ContentStore(initializeWorkspace({ directory: root, site: { name: '松间', bilingual: false, url: 'https://test.example' } }));
  const worker = 'test-site';
  const accountId = '0123456789abcdef'.repeat(2);
  const versionId = '19cf36aa-4536-4afb-8947-84498b449a26';
  const edit = (id: string, zh: string, en?: string, status: 'published' | 'draft' = 'published') => store.save('articles', id, { data: {
    id, slug: id, status, category: 'essay', title: { zh: id }, date: '2026-12-12',
  }, body: { zh, en } });
  const remote = store.save('media', 'legacy-photo', { data: { id: 'legacy-photo', kind: 'image', status: 'published',
    width: 10, height: 10, url: 'https://old-media.example/photo.webp', objectKey: 'photo.webp' } });
  mkdirSync(store.path('assets'), { recursive: true });
  for (const id of ['english-local', 'english-r2']) {
    cpSync(join(exampleContentDirectory, 'assets/pine.jpg'), store.path(`assets/${id}.jpg`));
    store.save('media', id, { data: { id, kind: 'image', status: id === 'english-local' ? 'published' : 'draft', file: `${id}.jpg`, width: 10, height: 10 } });
  }
  const english = 'Original translation\n\n![](media:english-local) ![](media:english-r2)';
  edit('post-a', '旧版甲');
  edit('post-b', `乙的旧版\n\n![](media:${remote.key})`, english);
  const base = new ContentStore(store.path(`${snapshotPath(accountId, worker)}/snapshots/${versionId}/input`));
  for (const path of ['articles', 'media', 'assets', 'site.json']) cpSync(store.path(path), base.path(path), { recursive: true });
  recordReceipt(store, { id: versionId, versionId, accountId, worker, url: store.site().url, program: 'fixture',
    time: '2026-12-12T00:00:00Z', routes: [], media: [remote.key] });
  store.save('site', 'index', { data: { ...store.site(), bilingual: true, showReadTime: false } });
  saveSettings(store.root, { r2: { accountId, bucket: 'media', accessKeyId: 'test', secretAccessKey: 'test', publicBaseUrl: 'https://media.example' } });
  edit('post-b', `乙改好了\n\n![](media:${remote.key})`, english.replace('Original', 'New'), 'draft');
  writeFileSync(store.path('articles/post-a/meta.json'), '{');
  writeJson(store.path('theme.json'), { version: 99 });
  const visitor = new CandidatePreview();
  const run = vi.fn<NonNullable<Parameters<typeof applyCandidate>[4]>>().mockResolvedValue({ stdout: `Current Version ID: ${versionId}\nDeploy complete` });
  const upload = vi.fn();
  const r2 = (() => ({ send: upload, destroy() {} })) as unknown as typeof r2Client;
  try {
    const plan = publicationChanges(store, base);
    expect(plan).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'post-a', error: expect.any(String) }),
      expect.objectContaining({ kind: 'theme', id: 'appearance', error: expect.any(String) }),
    ]));
    for (const select of [{ kind: 'articles', id: 'post-a', part: 'zh' }, { kind: 'theme', id: 'appearance' }] as const) {
      await expect(prepareCandidate(store, visitor, { worker, accountId, select: [select] })).rejects.toThrow(/post-a|主题配色/);
    }
    const chinese = await prepareCandidate(store, visitor, { worker, accountId, select: [{ kind: 'articles', id: 'post-b', part: 'zh' }] });
    expect(chinese.media).toEqual([remote.key]);
    expect(chinese.r2).toBeUndefined();
    expect(chinese.routes.some(route => route.startsWith('/en/'))).toBe(false);
    expect(existsSync(store.path(`.cairn/candidates/${chinese.id}/dist/assets/english-local.jpg`))).toBe(false);
    const response = await fetch(new URL('/writing/post-b/', chinese.preview));
    expect(response.headers.get('content-security-policy')).toContain("img-src 'self' data: https://old-media.example");
    expect(response.headers.get('content-security-policy')).toContain("connect-src 'self'");
    expect(await response.text()).toContain('https://old-media.example/photo.webp');
    expect(await fetch(new URL('/writing/post-a/', chinese.preview)).then(result => result.text())).toContain('旧版甲');
    await applyCandidate(store, chinese.id, false, async () => true, run, r2);
    expect(upload).not.toHaveBeenCalled();
    expect(store.get('articles', 'post-b')?.data.status).toBe('draft');
    const translated = await prepareCandidate(store, visitor, { worker, accountId, select: [{ kind: 'articles', id: 'post-b', part: 'en' }] });
    expect(translated.changes).toContainEqual(expect.objectContaining({ label: '启用英文版' }));
    expect(translated.media).toEqual(expect.arrayContaining(['english-local', 'english-r2']));
    expect(translated.r2?.uploads.map(item => item.id)).toEqual(['english-local', 'english-r2']);
    expect(await fetch(new URL('/en/writing/post-b/', translated.preview)).then(result => result.text())).toContain('New translation');
    expect(new ContentStore(store.path(`.cairn/candidates/${translated.id}/input`)).site().showReadTime).toBe(true);
    await applyCandidate(store, translated.id, false, async () => true, run, r2);
    expect(store.get('articles', 'post-b')?.data.status).toBe('published');
  } finally { await visitor.stop(); }
}, 60_000);

it('recovers the original candidate by its deployed message even after the working body changed', async () => {
  const store = new ContentStore(initializeWorkspace({ directory: root, site: { name: '松间', bilingual: false, url: 'https://test.example' } }));
  const worker = 'test-site';
  const accountId = '0123456789abcdef'.repeat(2);
  const versionId = '19cf36aa-4536-4afb-8947-84498b449a26';
  saveSettings(store.root, { r2: { accountId, bucket: 'media', accessKeyId: 'test', secretAccessKey: 'test', publicBaseUrl: 'https://media.example' } });
  mkdirSync(store.path('.cairn/media-staging'), { recursive: true });
  cpSync(join(exampleContentDirectory, 'assets/pine.jpg'), store.path('.cairn/media-staging/photo.jpg'));
  store.save('media', 'photo', { data: { id: 'photo', kind: 'image', file: 'photo.jpg', status: 'draft', width: 10, height: 10 } });
  const post = store.save('articles', 'published-post', { data: { id: 'published-post', slug: 'published-post',
    status: 'published', category: 'essay', title: { zh: '上线稿' }, date: '2026-12-12' }, body: { zh: '已确认的正文\n\n![](media:photo)' } });
  const draft = store.save('articles', 'queued-draft', { data: { ...post.data, id: 'queued-draft', slug: 'queued-draft', status: 'draft' },
    body: { zh: '已选中的草稿' } });
  const visitor = new CandidatePreview();
  const run = vi.fn<NonNullable<Parameters<typeof applyCandidate>[4]>>().mockRejectedValue(new Error('connection lost'));
  const deployed = vi.fn<typeof import('../src/server/cloudflare.ts').cloudDeployment>().mockResolvedValueOnce(undefined);
  const upload = vi.fn();
  const r2 = (() => ({ send: upload, destroy() {} })) as unknown as typeof r2Client;
  try {
    const candidate = await prepareCandidate(store, visitor, { worker, accountId, full: true, select: [{ kind: 'articles', id: draft.key }] });
    await expect(applyCandidate(store, candidate.id, false, async () => true, run, r2, deployed)).rejects.toThrow(/Cloudflare/);
    expect(publicationStatus(store).last).toBeUndefined();
    store.save('articles', post.key, { data: post.data, body: { zh: '新的未发布正文' } });
    deployed.mockResolvedValueOnce({ versionId, message: 'Other deployment', time: undefined });
    await expect(applyCandidate(store, candidate.id, false, async () => true, run, r2, deployed)).rejects.toThrow(/线上版本已变化/);
    const snapshotDir = `snapshots/${candidate.id}/input`;
    cpSync(store.path(`.cairn/candidates/${candidate.id}/input`), store.path(`${snapshotPath(accountId, worker)}/${snapshotDir}`), { recursive: true });
    recordReceipt(store, { id: candidate.id, versionId, accountId, worker, url: candidate.url, program: candidate.program,
      routes: candidate.routes, media: candidate.media, time: '2026-12-12T00:01:00Z' });
    deployed.mockResolvedValueOnce({ versionId, message: undefined, time: undefined });
    const receipt = await applyCandidate(store, candidate.id, false, async () => true, run, r2, deployed);
    expect(receipt).toMatchObject({ id: candidate.id, versionId, time: '2026-12-12T00:01:00Z' });
    expect(run).toHaveBeenCalledTimes(1);
    expect(upload).toHaveBeenCalledTimes(1);
    expect(snapshot(store, accountId, worker)?.store.get('articles', post.key)?.body?.zh).toBe(post.body?.zh);
    expect(store.get('articles', post.key)?.body?.zh).toBe('新的未发布正文');
    expect(store.get('articles', draft.key)?.data.status).toBe('published');
    expect(store.get('media', 'photo')?.data).toMatchObject({ status: 'published', url: expect.stringContaining('https://media.example/') });
    expect(existsSync(store.path(`.cairn/candidates/${candidate.id}`))).toBe(false);
  } finally { await visitor.stop(); }
}, 60_000);

it('收到完整回执后无需查询即可回收挂起的部署进程', async () => {
  const versionId = '19cf36aa-4536-4afb-8947-84498b449a26';
  const verify = vi.fn(async () => { throw new Error('查询超时'); });
  const script = `console.log(process.pid); console.log('Current Version ID: ${versionId}');
    process.stdout.write('Deploy com'); setTimeout(() => console.log('plete'), 20); setInterval(() => {}, 1000);`;
  const { stdout, deployed } = await streamDeploy(process.execPath, ['-e', script], { cwd: root, env: process.env }, verify);
  expect(deployed?.versionId).toBe(versionId);
  expect(verify).not.toHaveBeenCalled();
  const pid = Number(stdout.split('\n')[0]);
  expect(pid).toBeGreaterThan(0);
  await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(), { timeout: 2000 });
}, 10_000);

it('部署进程退出时缺少完整回执则从云端确认', async () => {
  const online = { versionId: '19cf36aa-4536-4afb-8947-84498b449a26', message: 'Cairn fixture', time: undefined };
  const verify = vi.fn(async () => online);
  const { deployed } = await streamDeploy(process.execPath, ['-e', "console.log('Deploy complete')"], { cwd: root, env: process.env }, verify);
  expect(deployed).toEqual(online);
  expect(verify).toHaveBeenCalledOnce();
});

it('selects near-term order independently of edited, added and deleted entries', () => {
  const store = new ContentStore(initializeWorkspace({ directory: root, site: { name: '松间', bilingual: false, url: 'https://test.example' } }));
  const entries = ['one', 'two', 'three'].map(id => ({ id, text: { zh: id } }));
  store.save('now', 'index', { data: entries });
  const base = new ContentStore(store.path('.cairn/base'));
  cpSync(store.path('site.json'), base.path('site.json'), { recursive: true });
  cpSync(store.path('now.json'), base.path('now.json'));
  store.save('now', 'index', { data: [{ id: 'four', text: { zh: 'new' } }, entries[2], { ...entries[0], text: { zh: 'unfinished' } }] });
  const order = publicationChanges(store, base).find(item => item.kind === 'now-order');
  expect(order?.label).toBe('首页近况顺序');
  const frozen = new ContentStore(store.path('.cairn/frozen'));
  freezeContent(store, frozen, base, [order!], false, store.site().url);
  expect(frozen.get('now', 'index')?.data.map(item => [item.id, item.text.zh])).toEqual([['three', 'three'], ['two', 'two'], ['one', 'one']]);
});

it('requires the CLI to resolve a link to an unselected draft and keeps the working copy', async () => {
  const store = new ContentStore(initializeWorkspace({ directory: root, site: { name: '松间', bilingual: false, url: 'https://test.example' } }));
  store.save('articles', 'draft-post', { data: { id: 'draft-post', slug: 'draft-post', category: store.site().articleCategories[0].id,
    title: { zh: '草稿标题' }, date: '2026-12-12', status: 'draft' } });
  store.save('now', 'index', { data: [{ id: 'now-1', postId: 'draft-post', text: { zh: '近况正文' } }] });
  store.save('site', 'index', { data: { ...store.site(), umami: { mode: 'cloud', websiteId: '19cf36aa-4536-4afb-8947-84498b449a26' }, artalk: { server: 'https://comments.example' } } });
  const app = await createApp({ directory: root, localOwner: 'studio', ffmpeg: false });
  await app.listen({ host: '127.0.0.1', port: 0 });
  const args = [join(repositoryRoot, 'studio/start.ts'), 'publish', 'prepare', '--worker', 'test-site', '--dir', root, '--dry-run', '--json', '--full'];
  try {
    const review = await runFile(process.execPath, args).catch(error => {
      expect(error.code).toBe(1);
      return JSON.parse(error.stdout);
    });
    expect(review).toMatchObject({ status: 'needs-resolutions', dependencies: [{ label: expect.stringContaining('草稿标题'), choices: ['remove', 'publish'] }] });
    expect(store.get('now', 'index')!.data[0].postId).toBe('draft-post');
    const { stdout } = await runFile(process.execPath, [...args, '--resolutions', JSON.stringify({ [review.dependencies[0].id]: 'remove' })]);
    const candidate = JSON.parse(stdout);
    expect(candidate.dependencyImpacts).toEqual([expect.stringContaining('解除引用')]);
    const now = readJson(store.path(`.cairn/candidates/${candidate.id}/input/now.json`)) as { postId?: string }[];
    expect(now[0]).not.toHaveProperty('postId');
    expect(store.get('now', 'index')!.data[0].postId).toBe('draft-post');
    expect(candidate.preview).toBeUndefined();
    const dist = store.path(`.cairn/candidates/${candidate.id}/dist`);
    const html = readFileSync(join(dist, 'index.html'), 'utf8');
    expect(html).toContain('cloud.umami.is');
    expect(html).toContain('近况正文');
    expect(html).not.toContain('draft-post');
  } finally { await app.close(); }
}, 30_000);

it('checks both color modes and builds two accessible OKLCH palettes from images', async () => {
  expect(validateTheme({ version: 1 }).issues).toEqual([]);
  expect(validateTheme({ version: 1, colors: { dark: { 'ink-faint': 'rgb(255 255 255 / 10%)' } } }).issues)
    .toEqual(expect.arrayContaining([expect.objectContaining({ mode: 'dark', use: 'ink-faint' })]));
  expect(contrast('#767676', '#ffffff')).toBeGreaterThan(4.5);
  expect(contrast('#777777', '#ffffff')).toBeLessThan(4.5);
  const light = await colorsFromHero(join(exampleContentDirectory, 'assets/pine.jpg'), 'light');
  const dark = await colorsFromHero(join(exampleContentDirectory, 'assets/outer-wilds.jpg'), 'dark');
  expect(validateTheme({ version: 1, colors: { light, dark } }).issues).toEqual([]);
  expect(light.bg).not.toBe(dark.bg);
});

it('indexes and imports a hundred bilingual Obsidian notes with stable paths and raw attachments', async () => {
  initializeWorkspace({ directory: root, site: { name: '纸上', bilingual: true, url: 'https://example.test' } });
  const store = new ContentStore(root);
  const library = new MediaLibrary(store, false);
  const image = readFileSync(join(exampleContentDirectory, 'assets', 'pine.jpg'));
  const category = store.site().articleCategories[0].id;
  const files = Array.from({ length: 100 }, (_, index) => ({
    name: index === 4 ? '第三处/双链.md' : `中文 目录 ${index % 2}/${index === 2 || index === 3 ? '同名' : `篇 ${index}`}.md`,
    bytes: Buffer.from(`---\nlang: ${index % 2 ? 'en' : 'zh'}\ntitle: ${index % 2 ? 'English' : '中文'} ${index}\ndate: ${index === 4 ? '2024-01-03' : '2024-01-02T23:40:00-08:00'}\ncategory: ${category}\nslug: old-note\nprivateProperty: {source: keep}\n${index === 0 ? 'oldPath: /archive/first/\n' : ''}---\n\n# First heading\n\n${index === 0 ? '[[篇 1]] ![[松.jpg]] ![[缺.png]]' : index === 1 ? '![Pine](松.jpg)' : index === 4 ? '[[同名]]' : '正文 ' + index}\n`),
  }));
  files.push({ name: '附件/松.jpg', bytes: image });
  const migration = new ObsidianMigration(library, {}, { files });
  expect(store.list('articles')).toHaveLength(0);
  expect(migration.rows).toHaveLength(100);
  expect(new Set(migration.rows.map(row => row.slug)).size).toBe(100);
  const first = migration.rows.find(row => row.title === '中文 0')!;
  const second = migration.rows.find(row => row.title === 'English 1')!;
  expect(migration.rows.find(row => row.title === '中文 4')).toMatchObject({ date: '2024-01-03', state: 'review', issues: [expect.stringContaining('同名路径有歧义')] });
  expect(first).toMatchObject({ date: '2024-01-02', previousPath: '/archive/first/', images: expect.arrayContaining([expect.objectContaining({ name: '缺.png', state: 'missing' })]) });
  const applied = await migration.apply(migration.rows, true);
  expect(applied.filter(row => row.error)).toEqual([]);
  expect(store.get('articles', first.id)?.body?.zh).toContain(`/en/writing/${second.slug}/`);
  expect(store.list('media')).toHaveLength(1);
  expect(originFor(store, first.id, 'zh')?.original).toContain('privateProperty');
  expect(new ObsidianMigration(library, {}, { files }).rows.every(row => row.state === 'existing')).toBe(true);
  const visitor = new CandidatePreview();
  try {
    const accountId = 'a'.repeat(32);
    const versionId = '19cf36aa-4536-4afb-8947-84498b449a26';
    const input = { worker: 'test-site', accountId, select: [{ kind: 'articles' as const, id: first.id }] };
    const review = await reviewCandidateDependencies(store, input);
    await expect(prepareCandidate(store, visitor, { ...input, resolutions: { [review[0].id]: 'remove' } })).rejects.toThrow('缺.png');
    const working = store.get('articles', first.id)!;
    store.save('articles', first.id, { data: working.data, body: { zh: working.body!.zh!.replace(/!\[\]\(cairn-missing:[^)]+\)/g, '') } });
    const candidate = await prepareCandidate(store, visitor, { ...input, resolutions: { [review[0].id]: 'remove' } });
    const target = `/writing/${first.slug}/`;
    expect(readFileSync(store.path(`.cairn/candidates/${candidate.id}/dist/_redirects`), 'utf8')).toContain(`/archive/first/ ${target} 301`);
    const response = await fetch(new URL('/archive/first/', candidate.preview), { redirect: 'manual' });
    expect(response.status).toBe(301);
    expect(response.headers.get('location')).toBe(target);
    await applyCandidate(store, candidate.id, false, async () => true, async () => ({ stdout: `Current Version ID: ${versionId}\nDeploy complete`, stderr: '' }));
    const article = store.get('articles', first.id)!;
    store.save('articles', first.id, { data: { ...article.data, slug: 'new-article-address' } });
    const renamed = await prepareCandidate(store, visitor, { ...input, select: [{ ...input.select[0], part: 'shared' }] });
    const redirected = await fetch(new URL('/archive/first/', renamed.preview), { redirect: 'manual' });
    expect(redirected.status).toBe(301);
    expect(redirected.headers.get('location')).toBe('/writing/new-article-address/');
  } finally { await visitor.stop(); }
}, 30_000);

it('keeps identical source paths in different imported vaults separate', async () => {
  initializeWorkspace({ directory: root, site: { name: '纸上', bilingual: false, url: 'https://example.test' } });
  const store = new ContentStore(root);
  const library = new MediaLibrary(store, false);
  const header = `---\nid: same-source-id\nslug: travel\ndate: 2026-12-12\ncategory: ${store.site().articleCategories[0].id}\n---\n\n`;
  const path = '日记/旅行.md';
  const [one, two] = ['旧 库', '新 库'].map(name => join(root, name));
  for (const [vault, text] of [[one, '旧原文'], [two, '另一篇']]) {
    mkdirSync(join(vault, '日记'), { recursive: true });
    writeFileSync(join(vault, path), header + text);
  }
  saveSettings(root, { obsidianDirectory: one });
  const first = new ObsidianMigration(library, { obsidianDirectory: one }, { paths: [path] });
  await first.apply(first.rows);
  const id = first.rows[0].id;
  saveSettings(root, { obsidianDirectory: two });
  const second = new ObsidianMigration(library, { obsidianDirectory: two }, { paths: [path] });
  expect(second.rows[0].id).not.toBe(id);
  expect(second.rows[0].slug).not.toBe(first.rows[0].slug);
  expect((await second.apply(second.rows))[0].error).toBeUndefined();
  expect(store.get('articles', id)?.body?.zh).toContain('旧原文');
  expect(store.get('articles', second.rows[0].id)?.body?.zh).toContain('另一篇');
});

it('separates local media removal from R2 and preserves snapshot and candidate objects', async () => {
  initializeWorkspace({ directory: root, site: { name: '纸上', bilingual: false, url: 'https://example.test' } });
  const store = new ContentStore(root);
  const send = vi.fn();
  const library = new MediaLibrary(store, false, runFile, () => ({ send, destroy: vi.fn() }) as unknown as ReturnType<typeof r2Client>);
  const asset = { id: 'test-pine', url: 'https://assets.example.test/media/pine.webp', objectKey: 'media/pine.webp', kind: 'image', status: 'published', width: 100, height: 100 } as const;
  const r2 = { accountId: 'a'.repeat(32), accessKeyId: 'test', secretAccessKey: 'test', bucket: 'test', publicBaseUrl: 'https://assets.example.test' };
  store.save('media', asset.id, { data: asset });
  const id = '19cf36aa-4536-4afb-8947-84498b449a26';
  const worker = 'test-site';
  const target = snapshotPath(r2.accountId, worker);
  const snapshotInput = `${target}/snapshots/${id}/input`;
  writeJson(store.path(`${snapshotInput}/site.json`), store.site());
  writeJson(store.path(`${snapshotInput}/media/${asset.id}.json`), asset);
  for (const invalid of ['{}', '']) {
    writeFileSync(store.path(`${target}/receipt.json`), invalid);
    expect(library.remoteItems()[0].protectedBy).toBeUndefined();
  }
  recordReceipt(store, { id, accountId: r2.accountId, worker, url: store.site().url, versionId: id,
    time: '2026-12-12', program: 'fixture', routes: ['/'], media: [asset.id] });
  const candidate = '.cairn/candidates/fixture';
  for (const [location, label] of [[target, '已上线版本'], [candidate, '待发布的访客版']]) {
    if (location === candidate) {
      writeJson(store.path(`${candidate}/candidate.json`), {});
      writeJson(store.path(`${candidate}/input/media/${asset.id}.json`), asset);
    }
    expect(library.remoteItems()[0].protectedBy).toBe(label);
    await expect(library.removeRemote(asset.objectKey, r2)).rejects.toThrow(label);
    rmSync(store.path(location), { recursive: true });
  }
  expect(library.removeBatch([asset.id]).removed).toEqual([asset.id]);
  expect(send).not.toHaveBeenCalled();
  expect(store.get('media', asset.id)).toBeUndefined();
  await library.removeRemote(asset.objectKey, r2);
  expect(send).toHaveBeenCalledTimes(1);
});

it('resolves an unpublished article link, a changed category, and a shared image in the visitor draft', () => {
  const base = new ContentStore(join(root, 'base'));
  const store = new ContentStore(join(root, 'working'));
  cpSync(exampleContentDirectory, base.root, { recursive: true });
  cpSync(exampleContentDirectory, store.root, { recursive: true });
  const site = store.site();
  const category = site.articleCategories[0];
  store.save('site', 'index', { data: { ...site, articleCategories: site.articleCategories.map(item => item.id === category.id ? { ...item, label: { zh: '更名分类' } } : item) } });
  const current = store.get('articles', 'quiet-web-reading')!;
  store.save('articles', 'quiet-web-reading', { data: current.data, body: { zh: '[新文章](/writing/extra/)\n\n![图片](media:pine)' } });
  store.save('articles', 'extra', { data: { ...current.data, id: 'extra', slug: 'extra', title: { zh: '新文章' }, status: 'draft' }, body: { zh: '未上线正文' } });
  const pine = store.get('media', 'pine')!;
  store.save('media', 'pine', { data: { ...pine.data, width: pine.data.width + 1 } });
  const select = [{ kind: 'articles', id: 'quiet-web-reading', part: 'zh' }, { kind: 'site', id: 'categories' }] as const;
  const frozen = new ContentStore(join(root, 'frozen'));
  const review = resolvePublishDependencies(store, frozen, base, [...select], false, site.url, {}).review;
  const link = review.find(row => row.label.includes('引用「新文章」'))!;
  const media = review.find(row => row.label.includes('共享媒体'))!;
  expect(link.choices).toEqual(['remove', 'publish']);
  expect(media.choices).toEqual(['keep', 'remove', 'publish']);
  const version = resolvePublishDependencies(store, frozen, base, [...select], false, site.url, {
    [link.id]: 'publish', [media.id]: 'remove',
  });
  expect(version.select).toContainEqual({ kind: 'articles', id: 'extra' });
  expect(frozen.get('articles', 'extra')?.data.status).toBe('published');
  expect(frozen.get('articles', 'quiet-web-reading')?.body?.zh).toContain('/writing/extra/');
  expect(frozen.get('articles', 'quiet-web-reading')?.body?.zh).not.toContain('media:pine');
});

it('directly stores the four preference sections and reads translation rules', () => {
  const store = new ContentStore(root);
  expect(readPreferences(store).raw).toBe('## 视觉审美\n\n## 写作口吻\n\n## 翻译\n\n## 禁忌\n');
  const raw = '## 翻译\n- 保留 Cairn 专名\n\n## 禁忌\n- 不加感叹号\n';
  expect(savePreferences(store, raw)).toEqual({ raw, rules: [
    { partition: '翻译', text: '保留 Cairn 专名' }, { partition: '禁忌', text: '不加感叹号' },
  ] });
});

it('runs unified CLI commands cleanly with human-readable Chinese output and --json without Git or AI', async () => {
  const { runCli } = await import('../src/server/cli.ts');
  const legacyDir = join(root, 'legacy-no-git');
  initializeWorkspace({ directory: legacyDir, site: { name: '旧站松风', bilingual: false, url: '' } });

  const logs: string[] = [];
  const origLog = console.log;
  console.log = (...items: unknown[]) => { logs.push(items.map(String).join(' ')); };
  try {
    await runCli(['status', '--dir', legacyDir]);
    expect(logs.at(-1)).toContain('旧站松风');
    await runCli(['status', '--dir', legacyDir, '--json']);
    expect(JSON.parse(logs.at(-1)!)).toMatchObject({ name: '旧站松风', bilingual: false, obsidianBound: false,
      counts: { articles: 0, games: 0, gallery: 0, notes: 0, media: 0, now: 0, hasAbout: false, hasProjects: false } });

    const raw = '## 写作口吻\n- 全站不用感叹号\n';
    await runCli(['preferences', 'save', '--dir', legacyDir, '--input', JSON.stringify({ raw }), '--json']);
    expect(JSON.parse(logs.at(-1)!)).toMatchObject({ raw });
    await runCli(['preferences', '--dir', legacyDir]);
    expect(logs.at(-1)).toContain('全站不用感叹号');

    await runCli(['list', 'articles', '--dir', legacyDir, '--json']);
    expect(JSON.parse(logs.at(-1)!)).toEqual([]);
    await runCli(['get', 'site', '--dir', legacyDir, '--json']);
    const site = JSON.parse(logs.at(-1)!);
    await runCli(['save', 'site', '--dir', legacyDir, '--input', JSON.stringify({ baseRevision: site.revision, data: { ...site.data, greeting: { zh: '松间见' } } }), '--json']);
    expect(JSON.parse(logs.at(-1)!)).toMatchObject({ data: { greeting: { zh: '松间见' } } });

    const importDir = join(root, 'markdown-import');
    mkdirSync(importDir);
    writeFileSync(join(importDir, 'first-note.md'), '---\ntitle: 外部导入文章\ndate: 2026-12-10\n---\n正文第一段。\n');
    await runCli(['import', '--dir', legacyDir, '--source', importDir, '--category', new ContentStore(legacyDir).site().articleCategories[0].id, '--apply', '--json']);
    const imported = JSON.parse(logs.at(-1)!) as { results: Array<{ id: string }> };
    expect(imported.results).toHaveLength(1);

    const cliStdout = execFileSync(process.execPath, [join(repositoryRoot, 'studio/start.ts'), 'status', '--dir', legacyDir, '--json'], { encoding: 'utf8' });
    expect(JSON.parse(cliStdout)).toMatchObject({ name: '旧站松风' });
  } finally {
    console.log = origLog;
  }
});

it('新站只预选名片和设计，导航搬动与页面正文可以分别发布', async () => {
  const { firstPublicationSelection } = await import('../src/server/publication-state.ts');
  const base = new ContentStore(initializeWorkspace({ directory: root, site: { name: '松间', bilingual: true, url: 'https://example.test' } }));
  base.save('projects', 'index', { data: null, body: { zh: '线上项目', en: 'Online project' } });
  const working = new ContentStore(join(root, 'working'));
  const initial = base.site();
  writeJson(working.path('site.json'), { ...initial, author: { zh: '松作者' }, sections: { projects: { navPosition: 'header' }, about: { navPosition: 'footer' } } });
  writeJson(working.path('now.json'), [{ id: 'today', text: { zh: '私人近况' }, status: 'draft' }]);
  working.save('projects', 'index', { data: null, body: { zh: '项目改稿', en: 'Working project' } });
  const initialSelection = firstPublicationSelection(working, publicationChanges(working));
  expect(initialSelection.map(({ kind, id }) => `${kind}/${id}`)).toEqual(expect.arrayContaining(['site/identity', 'site/author', 'site/navigation']));
  expect(initialSelection.every(item => item.kind === 'site' || item.kind === 'theme')).toBe(true);
  const navigated = new ContentStore(join(root, 'navigated'));
  freezeContent(working, navigated, base, [{ kind: 'site', id: 'navigation' }], false, initial.url);
  expect(navigated.site().sections?.projects?.navPosition).toBe('header');
  expect(navigated.get('projects', 'index')?.body).toEqual({ zh: '线上项目', en: 'Online project' });
  const rewritten = new ContentStore(join(root, 'rewritten'));
  freezeContent(working, rewritten, base, [{ kind: 'projects', id: 'index' }], false, initial.url);
  expect(rewritten.site().sections?.projects?.navPosition).toBeUndefined();
  expect(rewritten.get('projects', 'index')?.body?.zh).toBe('项目改稿');
});

it('只根据访客版实际公开的语言阻止缺图稿发布', async () => {
  const worker = 'cairn';
  const accountId = 'a'.repeat(32);
  const versionId = '00000000-0000-4000-8000-000000000001';
  const store = new ContentStore(initializeWorkspace({ directory: root, site: { name: '松间', bilingual: false, url: 'https://example.test' } }));
  const base = new ContentStore(store.path(`${snapshotPath(accountId, worker)}/snapshots/${versionId}/input`));
  writeJson(base.path('site.json'), store.site());
  recordReceipt(store, { id: versionId, versionId, accountId, worker, url: store.site().url, program: 'fixture', time: '2026-12-12', routes: [], media: [] });
  store.save('site', 'index', { data: { ...store.site(), bilingual: true } });
  store.save('articles', 'pine', { data: { id: 'pine', slug: 'pine', status: 'draft', category: store.site().articleCategories[0].id,
    title: { zh: '松间', en: 'Pine' }, date: '2026-12-12' }, body: { zh: '中文完整。', en: `![Pine](${missingImageUrl('pine.png')})` } });
  expect(publicationChanges(store, base).find(item => item.id === 'pine')).toMatchObject({
    imageIssues: { en: { message: '英文正文缺少图片：pine.png', chineseFallback: false } },
  });
  const article = { kind: 'articles', id: 'pine' } as const;
  const visitor = new CandidatePreview();
  try {
    const candidate = await prepareCandidate(store, visitor, { worker, accountId, select: [article] });
    expect(candidate.addedRoutes).toContain('/writing/pine/');
    expect(candidate.addedRoutes).not.toContain('/en/writing/pine/');
    await expect(prepareCandidate(store, visitor, { worker, accountId, select: [article, { kind: 'site', id: 'display' }] })).rejects.toThrow('pine.png');
  } finally { await visitor.stop(); }
}, 30_000);

it('同批双语稿重试沿用共享分类', async () => {
  const store = new ContentStore(initializeWorkspace({ directory: root, site: { name: '松间', bilingual: true, url: 'https://example.test' } }));
  const [first, second] = store.site().articleCategories;
  const note = (name: string, locale: string) => ({ name, bytes: Buffer.from(`---\nid: pine\nlocale: ${locale}\ndate: 2026-12-12\n---\n${name}`) });
  const migration = new ObsidianMigration(new MediaLibrary(store, false), {}, { files: [note('a.md', 'zh'), note('b.md', 'en')] });
  const chinese = { path: 'a.md', category: first.id };
  const english = { path: 'b.md', category: second.id };
  const [saved, failed] = await migration.apply([chinese, english]);
  expect(saved.error).toBeUndefined();
  expect(failed.error).toContain('中英文稿件共用分类');
  expect((await migration.apply([english]))[0].error).toBe(failed.error);
  expect(store.get('articles', saved.id)?.data.category).toBe(first.id);
  expect((await migration.apply([{ ...english, category: first.id }]))[0].error).toBeUndefined();
  expect(store.get('articles', saved.id)?.body?.en).toContain('b.md');
});

it('导入图片先分离 URL 片段，指定附件目录可以解决同名歧义', async () => {
  const store = new ContentStore(initializeWorkspace({ directory: root, site: { name: '松间', bilingual: false, url: 'https://example.test' } }));
  const image = readFileSync(join(exampleContentDirectory, 'assets/pine.jpg'));
  const migration = new ObsidianMigration(new MediaLibrary(store, false), {}, { files: [
    { name: 'a.md', bytes: Buffer.from('![松](./附件/图.jpg#片段)\n\n![[附件/图%23一.jpg]]\n\n![[重名.jpg]]\n\n![[%2e%2e/附件/图.jpg]]') },
    { name: '附件/图.jpg', bytes: image }, { name: '附件/图#一.jpg', bytes: image },
    { name: '甲/重名.jpg', bytes: image }, { name: '乙/重名.jpg', bytes: image },
  ] });
  const states = () => Object.fromEntries(migration.rows[0].images!.map(item => [item.name, [item.state, item.source]]));
  expect(states()).toMatchObject({ '附件/图.jpg': ['matched', 'batch'], '附件/图#一.jpg': ['matched', 'batch'],
    '重名.jpg': ['ambiguous', 'batch'], '../附件/图.jpg': ['outside', undefined] });
  migration.addAttachments([{ name: '补选/重名.jpg', bytes: image }, { name: '补选/附件/图.jpg', bytes: image }]);
  expect(states()).toMatchObject({ '重名.jpg': ['matched', 'attachments'], '附件/图.jpg': ['matched', 'batch'] });
});

it('CLI 在工作台开关两种情况下遵循同一套 Obsidian 默认选择', async () => {
  const { runCli } = await import('../src/server/cli.ts');
  initializeWorkspace({ directory: root, site: { name: '松间', bilingual: false, url: 'https://example.test' } });
  const source = join(root, 'source');
  const rootNote = '案头.md', nested = '文章/随记.md', diary = '日记/今天.md';
  for (const path of [rootNote, nested, diary]) {
    mkdirSync(dirname(join(source, path)), { recursive: true });
    writeFileSync(join(source, path), path);
  }
  saveSettings(root, { obsidianDirectory: source });
  const output = vi.spyOn(console, 'log').mockImplementation(() => {});
  const app = await createApp({ directory: root, localOwner: 'studio', ffmpeg: false });
  const scan = async (...args: string[]) => {
    await runCli(['import', '--dir', root, '--json', ...args]);
    return (JSON.parse(output.mock.lastCall?.[0]).rows as { path: string }[]).map(row => row.path).sort();
  };
  try {
    expect(await scan()).toEqual([rootNote]);
    const local = await scan('--source', source);
    expect(local).toEqual([rootNote, nested].sort());
    await app.listen({ host: '127.0.0.1', port: 0 });
    expect(await scan()).toEqual([rootNote]);
    expect(await scan('--source', source)).toEqual(local);
    expect(await scan('--source', source, '--select', JSON.stringify([diary]))).toEqual([diary]);
  } finally { await app.close(); output.mockRestore(); }
});

it('CLI 导入静默预填缺失日期并跳过日期字段冲突稿件', async () => {
  const { runCli } = await import('../src/server/cli.ts');
  const store = new ContentStore(initializeWorkspace({ directory: root, site: { name: '松间', bilingual: false, url: 'https://example.test' } }));
  const source = join(root, 'source');
  mkdirSync(source);
  writeFileSync(join(source, '无日期.md'), '没有日期。');
  writeFileSync(join(source, '冲突.md'), '---\ndate: 2026-12-12\ncreated: 2026-12-11\n---\n日期冲突。');
  writeFileSync(join(source, '待分类.md'), '---\ndate: 2026-12-12\n---\n没有分类。');
  const output = vi.spyOn(console, 'log').mockImplementation(() => {});
  const args = ['import', '--dir', root, '--source', source, '--apply'];
  try {
    await runCli(args);
    expect(output.mock.lastCall?.[0]).toMatch(/待分类\.md：请选择迁入分类/);
    expect(store.list('articles')).toHaveLength(0);
    await runCli([...args, '--category', store.site().articleCategories[0].id, '--json']);
    const parsed = JSON.parse(output.mock.lastCall?.[0]);
    expect(parsed.results).toEqual(expect.arrayContaining([
      expect.objectContaining({ path: '冲突.md', error: '日期字段不一致，已默认取首个日期' }),
    ]));
    expect(store.list('articles')).toHaveLength(2);
  } finally { output.mockRestore(); }
});

it('Obsidian 导入自动生成日期短别名，支持手填改名并统一重解析互链', async () => {
  const store = new ContentStore(initializeWorkspace({ directory: root, site: { name: '松间', bilingual: false, url: 'https://example.test' } }));
  const category = store.site().articleCategories[0].id;
  const migration = new ObsidianMigration(new MediaLibrary(store, false), {}, { files: [
    { name: '2026-12-13-第一篇.md', bytes: Buffer.from('---\ncategory: essay\n---\n见 [[第二篇#小结]]。') },
    { name: '第二篇.md', bytes: Buffer.from('---\ndate: 2026-12-13\ncategory: essay\n---\n## 小结\n正文。') },
  ] });
  expect(migration.rows.map(row => row.slug)).toEqual(['2026-12-13', '2026-12-13-2']);
  const results = await migration.apply([
    { path: '2026-12-13-第一篇.md', category, slug: 'first-note' },
    { path: '第二篇.md', category, slug: 'second-note' },
  ]);
  expect(results.every(item => !item.error)).toBe(true);
  const first = store.list('articles').find(item => item.data.slug === 'first-note');
  expect(first?.body?.zh).toContain('/writing/second-note/#');
});

it('首次部署缺少英文回执短语时通过云端部署记录匹配标记一次成功', async () => {
  const store = new ContentStore(initializeWorkspace({ directory: root, site: { name: '松间', bilingual: false, url: 'https://example.test' } }));
  const visitor = new CandidatePreview();
  const changes = publicationChanges(store);
  const candidate = await prepareCandidate(store, visitor, {
    worker: 'cairn',
    accountId: '0123456789abcdef0123456789abcdef',
    url: 'https://cairn.example.workers.dev',
    select: changes.filter(c => !c.error).map(({ kind, id, part }) => ({ kind, id, part })),
    full: true,
  }, async () => undefined);
  await visitor.stop();
  let deployCalls = 0;
  let verifyCalls = 0;
  const deployed = await applyCandidate(
    store,
    candidate.id,
    false,
    async () => true,
    async () => {
      deployCalls++;
      return { stdout: 'Uploaded cairn' };
    },
    undefined,
    async (_accountId, _worker, check) => {
      verifyCalls++;
      if (verifyCalls === 1) return undefined;
      return { versionId: '11111111-2222-3333-4444-555555555555', message: `Cairn ${check?.id}`, time: undefined };
    },
  );
  expect(deployCalls).toBe(1);
  expect(deployed).toMatchObject({ versionId: '11111111-2222-3333-4444-555555555555' });
}, 30_000);

it('合并重复前景对比度告警、收紧紧凑首页间距并兼容旧首页配置', () => {
  const merged = validateTheme({ version: 1, colors: { light: { accent: '#c9a96e' } } }).issues;
  const accentIssues = merged.filter(issue => issue.mode === 'light' && issue.use === 'accent');
  expect(accentIssues).toHaveLength(1);
  expect(accentIssues[0].backgrounds).toEqual(['背景', '卡片底色']);
  const css = themeCss({ version: 1, density: 'compact' });
  expect(css).toContain('.home-hero:not(.home-name-card)');
  expect(css).toContain('.home-shelf-section');
  expect(css).not.toContain('.main-wrap');
  const legacyManual = siteSchema.parse({ name: '松间', home: { mode: 'manual', blocks: [{ key: 'intro' }, { key: 'gallery', limit: 3 }] } });
  expect(resolveHomeConfig(legacyManual)).toEqual({ cardOnly: false, showNow: false, blocks: [{ key: 'gallery', limit: 3 }] });
  const defaultSite = siteSchema.parse({ name: '松间' });
  expect(resolveHomeConfig(defaultSite)).toEqual({
    cardOnly: false,
    showNow: true,
    blocks: [{ key: 'writing', limit: 5 }, { key: 'games', limit: 4 }, { key: 'gallery', limit: 2 }],
  });
});
