import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { parseEnv } from 'node:util';
import { DeleteObjectCommand, HeadBucketCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { exampleContentDirectory, extractMarkdownMediaIds, loadAllContent, loadContent, repositoryRoot, splitMarkdown } from '@cairn/shared';
import exifr from 'exifr';
import sharp from 'sharp';
import { simpleGit } from 'simple-git';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LocalSettings, MediaImportResult, Overview } from '../src/contracts.ts';
import { workspaceHeader } from '../src/contracts.ts';
import { createApp } from '../src/server/app.ts';
import { importMoerise, moeriseNotes, translate } from '../src/server/external.ts';
import { assertInsideRoot, hash } from '../src/server/fs-utils.ts';
import { readSettings, saveSettings } from '../src/server/local-settings.ts';
import { connectionFor, sendLocal } from '../src/server/local-commands.ts';
import { hasFfmpeg, MediaLibrary, mediaFile, runFile } from '../src/server/media.ts';
import { importObsidian } from '../src/server/obsidian.ts';
import { overviewStats } from '../src/server/insights.ts';
import { contentGit, contentStatus, pendingChanges, publish, validate } from '../src/server/publish.ts';
import { ContentStore } from '../src/server/store.ts';
import { inspectWorkspace, pickDirectory, saveWorkspaceDirectory } from '../src/server/workspace.ts';

vi.mock('simple-git', async original => {
  const actual = await original<typeof import('simple-git')>();
  return { ...actual, simpleGit: vi.fn(actual.simpleGit) };
});

const examples = join(repositoryRoot, 'examples', 'content');
const r2: NonNullable<LocalSettings['r2']> = {
  accountId: 'fixture', bucket: 'fixtures', accessKeyId: 'fixture-id', secretAccessKey: 'fixture-key', publicBaseUrl: 'https://media.example',
};
const png = () => sharp({ create: { width: 32, height: 20, channels: 3, background: '#2f5e4e' } }).png().toBuffer();
const asResponse = (image: Buffer) => new Response(new Uint8Array(image), { headers: { 'Content-Type': 'image/png' } });
let directory: string;
let store: ContentStore;
let library: MediaLibrary;
const workspaceHeaders = (root = directory, host = 'localhost') => ({ host, [workspaceHeader]: hash(root) });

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

async function initGit() {
  const git = simpleGit(directory);
  await git.init();
  await git.addConfig('user.email', 'cairn@example.test');
  await git.addConfig('user.name', 'Cairn Tests');
  await git.add('.');
  await git.commit('Fixture content');
  return git;
}

async function mockContentPush(git: ReturnType<typeof simpleGit>) {
  await git.addRemote('origin', './test-remote');
  const { simpleGit: actual } = await vi.importActual<typeof import('simple-git')>('simple-git');
  const push = vi.fn(async (_remote: string, branch: string) => {
    await git.raw(['update-ref', `refs/remotes/origin/${branch}`, 'HEAD']);
  });
  const factory = vi.mocked(simpleGit).mockImplementation(() => {
    const instance = actual(directory);
    instance.push = push as unknown as typeof instance.push;
    return instance;
  });
  return { push, restore: () => factory.mockImplementation(actual) };
}

function draftArticle(id: string, body: string) {
  return store.save('articles', id, { body: { zh: body }, data: {
    id, slug: id, title: { zh: '草稿文章' }, description: { zh: '简介' }, date: '2026-12-10', category: 'essay', status: 'draft',
  } });
}

describe('本机 API 与内容文件', () => {
  it('切站时撤销旧凭据，返回原站后也须使用新凭据', async () => {
    const app = await createApp({ directory, localOwner: 'studio', ffmpeg: false });
    const other = join(directory, '另一站');
    const target = { kind: 'site', field: 'author', locale: 'zh' } as const;
    try {
      await app.listen({ host: '127.0.0.1', port: 0 });
      const original = connectionFor(store)!;
      expect(await sendLocal(original, { action: 'status' })).toMatchObject({ id: hash(directory) });
      const change = await sendLocal(original, { action: 'read', target });
      const switchTo = (from: string, to: string) => app.inject({ method: 'POST', url: '/api/workspace/switch',
        headers: workspaceHeaders(from), payload: { directory: to, site: { name: '另一站', url: '', bilingual: false } } });
      expect((await switchTo(directory, other)).statusCode).toBe(200);
      expect(connectionFor(store)).toBeUndefined();
      for (const command of [{ action: 'read', target }, { action: 'preview' },
        { action: 'propose', input: { changes: [{ target, baseRevision: change.baseRevision, value: '不应写入' }] } }] as const) {
        await expect(sendLocal(original, command.action === 'propose' ? { ...command, input: { changes: [...command.input.changes] } } : command))
          .rejects.toMatchObject({ statusCode: 403 });
      }
      const next = connectionFor(new ContentStore(other))!;
      expect(next.token).not.toBe(original.token);
      expect(await sendLocal(next, { action: 'status' })).toMatchObject({ id: hash(other) });
      expect((await switchTo(other, directory)).statusCode).toBe(200);
      await expect(sendLocal(original, { action: 'status' })).rejects.toMatchObject({ statusCode: 403 });
      expect(await sendLocal(connectionFor(store)!, { action: 'status' })).toMatchObject({ id: hash(directory) });
    } finally { await app.close(); }
  });

  it('首页只写修改字段，遇同字段冲突时保留磁盘中的较新值', async () => {
    const app = await createApp({ directory, ffmpeg: false });
    try {
      const original = store.site();
      store.save('site', 'index', { data: { ...original, author: { zh: '助手的新署名' } } });
      const patch = (payload: unknown[]) => app.inject({ method: 'PATCH', url: '/api/home', headers: workspaceHeaders(), payload });
      const updated = await patch([{ field: 'description.zh', before: original.description.zh ?? null, value: '手动改简介' }]);
      expect(updated.statusCode).toBe(200);
      expect(store.site()).toMatchObject({ author: { zh: '助手的新署名' }, description: { zh: '手动改简介' } });
      const conflict = await patch([{ field: 'author.zh', before: original.author.zh ?? null, value: '手动改署名' }]);
      expect(conflict.statusCode).toBe(409);
      expect(conflict.json().message).toContain('中文作者署名');
      const english = await patch([{ field: 'author.en', before: original.author.en ?? null, value: 'New pen name' }]);
      expect(english.statusCode).toBe(200);
      expect(store.site().author).toEqual({ zh: '助手的新署名', en: 'New pen name' });
    } finally { await app.close(); }
  });

  it('从示例初始化空白站、保留环境配置并热切换内容和媒体库', async () => {
    const envFile = join(directory, 'test.env');
    const original = '# 配置\r\nCAIRN_CONTENT_DIR=old\r\nCAIRN_STUDIO_PORT=4322\r\n';
    writeFileSync(envFile, original);
    const next = join(directory, '新站 内容 #1');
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
      expect(readFileSync(join(next, 'now.json'), 'utf8')).toBe('[]\n');
      const note = { id: 'old-tab', text: { zh: '旧标签页' }, date: '2026-12-11', status: 'draft' };
      const rejected = await app.inject({ method: 'PUT', url: '/api/entities/notes/old-tab', headers: before, payload: { data: note } });
      expect(rejected.statusCode).toBe(412);
      expect(rejected.json().message).toContain('请刷新工作台');
      expect(existsSync(join(next, 'notes', 'old-tab.json'))).toBe(false);
      expect((await app.inject({ method: 'POST', url: '/api/publish', headers: before })).statusCode).toBe(412);
      for (const kind of ['about', 'projects']) expect(readFileSync(join(next, 'pages', kind, 'zh.md'), 'utf8')).toBe('');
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
      const put = { method: 'PUT', url: '/api/settings', payload: {} } as const;
      expect((await app.inject({ ...put, headers: { host: headers.host } })).statusCode).toBe(412);
      expect((await app.inject({ ...put, headers: { ...headers, origin: 'https://elsewhere.example' } })).statusCode).toBe(403);
      expect((await app.inject({ ...put, headers: { ...headers, origin: 'http://localhost:4322' } })).statusCode).toBe(403);
      expect((await app.inject({ ...put, headers: { ...headers, origin: 'http://127.0.0.1:4322' } })).statusCode).toBe(200);
      expect((await app.inject({ url: '/api/entities/articles/..%2Fsite', headers })).statusCode).toBe(400);
      expect(() => assertInsideRoot(directory, '../sibling')).toThrow('路径超出内容目录');
    } finally { await app.close(); }
  });

  it('首次保存集成时忽略 .cairn，保留现有忽略项并使用 LF', () => {
    writeFileSync(join(directory, '.gitignore'), 'originals/\r\n');
    saveSettings(directory, { r2 });
    saveSettings(directory, { r2 });
    expect(readFileSync(join(directory, '.gitignore'), 'utf8')).toBe('originals/\n.cairn/\n');
    expect(readSettings(directory).r2).toEqual(r2);
    expect(readFileSync(join(directory, '.cairn/local-settings.json'), 'utf8')).not.toContain('\r');
  });

  it('概览列出最新内容、媒体计数和本机服务入口', async () => {
    const site = store.get('site', 'index')!;
    const websiteId = 'd84237be-37cb-4095-a4bc-fdde3350193f';
    const data = { ...site.data, bilingual: false, artalk: { server: 'https://comments.example' } };
    store.save('site', 'index', { data: { ...data, umami: { mode: 'self-hosted', websiteId, scriptUrl: 'https://stats.example/tools/script.js' } } });
    const article = draftArticle('recent-draft', '正文');
    const newest = new Date('2035-01-01T00:00:00Z');
    utimesSync(join(directory, 'articles', article.key, 'zh.md'), newest, newest);
    const total = store.list('media').length;
    store.save('media', 'hosted', { data: {
      id: 'hosted', kind: 'image', width: 32, height: 20, url: 'https://media.example/media/image.webp', objectKey: 'media/image.webp',
    } });
    saveSettings(directory, { r2 });
    await library.image(await png(), r2);
    const fetcher = vi.fn<typeof fetch>();
    const app = await createApp({ directory, ffmpeg: false, fetcher });
    const overview = async () => (await app.inject({ url: '/api/overview', headers: { host: 'localhost' } })).json();
    try {
      const summary = await overview();
      expect(summary).toMatchObject({
        bilingual: false, counts: { media: total + 2 },
        mediaSummary: { total: total + 2, r2Published: 1, r2Pending: 0, local: total + 1 },
        services: { artalkUrl: 'https://comments.example', artalkSite: site.data.name,
          umamiUrl: 'https://stats.example', umamiMode: 'self-hosted', r2Bucket: r2.bucket, r2DashboardUrl: 'https://dash.cloudflare.com/' },
      });
      expect(summary.recent).toHaveLength(5);
      expect(summary.recent[0]).toEqual({ kind: 'articles', key: article.key, label: '草稿文章', status: 'draft', updatedAt: newest.getTime() });
      expect(summary.recent.map(({ kind }: { kind: string }) => kind)).not.toContain('media');
      expect(summary.pending).toEqual([]);
      saveSettings(directory, { r2, dashboards: { artalk: 'https://comments.example/admin', r2: 'https://dash.example/bucket' } });
      store.save('site', 'index', { data: { ...data, umami: { mode: 'cloud', websiteId } } });
      expect((await overview()).services).toMatchObject({
        artalkUrl: 'https://comments.example/admin', r2DashboardUrl: 'https://dash.example/bucket',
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
        payload: { data: { ...album.data, slug: 'BAD SLUG' } } });
      expect(invalidSlug.statusCode).toBe(400);
      expect(invalidSlug.json().message).toBe('自定义链接请使用小写字母、数字和连字符');
      const site = store.get('site', 'index')!;
      const invalidEmail = await app.inject({ url: '/api/settings/all', method: 'PUT', headers,
        payload: { site: { data: { ...site.data, email: 'bad' } }, local: {} } });
      expect(invalidEmail.json().message).toBe('请输入有效的邮箱地址');
      const invalidSource = await app.inject({ url: '/api/settings/obsidian', method: 'PUT', headers, payload: { obsidianDirectory: 123 } });
      expect(invalidSource.json().message).toBe('请填写Obsidian 仓库目录');
    } finally { await app.close(); }
  });

  it('概览和发布校验翻译错误时保留出错的内容文件', async () => {
    const album = store.get('gallery', 'kyoto')!;
    writeFileSync(store.path('gallery/kyoto/meta.json'), JSON.stringify({ ...album.data, title: {} }));
    const app = await createApp({ directory, ffmpeg: false });
    const headers = workspaceHeaders();
    try {
      const message = 'gallery/kyoto/meta.json：请填写标题';
      const overview = await app.inject({ url: '/api/overview', headers });
      expect(overview.json().issues).toContain(message);
      const response = await app.inject({ url: '/api/publish/prepare', method: 'POST', headers, payload: {} });
      expect(response.statusCode).toBe(400);
      expect(response.json().message).toBe(message);
    } finally { await app.close(); }
  });

  it.each([['articles', '文章'], ['gallery', '影集']] as const)('阻止 %s 自动保存复用其他条目的链接', async (kind, label) => {
    const [entry, other] = store.list(kind);
    const app = await createApp({ directory, ffmpeg: false });
    try {
      const save = (slug: string) => app.inject({ url: `/api/entities/${kind}/${entry.key}`, method: 'PUT', headers: workspaceHeaders(),
        payload: { data: { ...entry.data, slug }, body: { zh: '正在写的正文' } } });
      const response = await save(other.data.slug);
      expect(response.statusCode).toBe(400);
      expect(response.json().message).toBe(`自定义链接已被其他${label}使用，请换一个`);
      expect(store.get(kind, entry.key)).toEqual(entry);

      expect((await save(entry.data.slug)).statusCode).toBe(200);
      expect(store.get(kind, entry.key)?.body?.zh).toBe('正在写的正文');
    } finally { await app.close(); }
  });

  it('批量媒体上传保留坏文件前后的有效图片与文件名', async () => {
    const image = await png();
    const other = await sharp(image).negate().png().toBuffer();
    const app = await createApp({ directory, ffmpeg: false });
    try {
      const response = await postFiles(app, 'media/import', [
        { name: '第一张.png', bytes: image }, { name: '坏图.png', bytes: Buffer.from('bad image') }, { name: '第二张.png', bytes: other },
      ]);
      expect(response.statusCode).toBe(200);
      const { imported, failed } = response.json<MediaImportResult>();
      expect(failed).toEqual([{ name: '坏图.png', message: '无法读取图片' }]);
      expect(imported.map(({ name }) => name)).toEqual(['第一张.png', '第二张.png']);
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

      const site = store.get('site', 'index')!;
      const updated = await app.inject({ url: '/api/settings/all', method: 'PUT', headers, payload: {
        site: { data: { ...site.data, name: '搬家后的站点' } }, local: { obsidianDirectory: vault },
      } });
      expect(updated.statusCode).toBe(200);
      expect(store.site().name).toBe('搬家后的站点');
      expect(readSettings(directory).obsidianDirectory).toBe(vault);

      const plain = await postFiles(app, 'obsidian/import', [{ name: '手记.md', bytes: Buffer.from('# 手记\n\n只有正文') }]);
      expect(plain.statusCode).toBe(200);
      expect(plain.json()[0]).toMatchObject({ entry: { body: { zh: '只有正文' } }, missing: [] });
      const attached = await postFiles(app, 'obsidian/import', [{ name: '照片.md', bytes: Buffer.from('![[照片.png]]') }]);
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

  it('将使用中的文章与影集分类一起迁移并保留 Markdown', async () => {
    const site = store.get('site', 'index')!;
    const article = store.list('articles').find(entry => entry.data.category === 'essay')!;
    const album = store.list('gallery').find(entry => entry.data.category === 'photo')!;
    const app = await createApp({ directory, ffmpeg: false });
    try {
      const payload = { site: { data: { ...site.data,
        articleCategories: site.data.articleCategories.filter(row => row.id !== 'essay'),
        albumCategories: site.data.albumCategories.filter(row => row.id !== 'photo'),
      } }, moves: { articleCategories: { essay: 'building' }, albumCategories: { photo: 'game' } } };
      const change = () => app.inject({ method: 'POST', url: '/api/categories/reassign', headers: workspaceHeaders(), payload });
      expect((await change()).statusCode).toBe(200);
      expect(store.get('articles', article.key)).toMatchObject({ body: article.body, data: { category: 'building' } });
      expect(store.get('gallery', album.key)?.data.category).toBe('game');
      expect(loadContent(directory).site.articleCategories.some(row => row.id === 'essay')).toBe(false);
      expect((await change()).statusCode).toBe(200);
    } finally { await app.close(); }
  });

  it('允许只有正文的草稿落盘，转正时检查标题和缺图', async () => {
    const entry = store.save('articles', 'raw-draft', { body: { zh: '山水，a quiet day。\n\n![图](media:missing)' },
      data: { id: 'raw-draft', slug: 'raw-draft', category: 'essay', status: 'draft', date: '2026-12-10', title: {}, description: {} } });
    const album = store.list('gallery')[0];
    const stats = overviewStats([entry, album], new Map([[album.key, '2026-01-05']]), new Date('2026-12-10T12:00:00Z'));
    expect(stats).toMatchObject({ words: 5, missingEnglish: 1 });
    expect(stats.months).toHaveLength(12);
    expect(stats.months[0]).toEqual({ month: '2026-01', count: 1 });
    expect(stats.months.at(-1)).toEqual({ month: '2026-12', count: 1 });
    const app = await createApp({ directory, ffmpeg: false });
    try {
      const headers = workspaceHeaders();
      const overview = await app.inject({ url: '/api/overview', headers });
      expect(overview.json().issues).toEqual([]);
      const options = { method: 'POST' as const, url: '/api/publish', headers, payload: { promote: { kind: 'articles', key: entry.key } } };
      expect((await app.inject(options)).json().message).toContain('请填写标题');
      store.save('articles', entry.key, { data: { ...entry.data, title: { zh: '山水' } } });
      expect((await app.inject(options)).json().message).toContain('找不到媒体 missing');
      expect(store.get('articles', entry.key)?.data.status).toBe('draft');
    } finally { await app.close(); }
  });

  it('本机集成写入失败时恢复原站点文件，修复目录后可直接重试', async () => {
    const path = join(directory, 'site.json');
    const original = readFileSync(path, 'utf8').replaceAll('\n', '\r\n');
    writeFileSync(path, original);
    const site = store.get('site', 'index')!;
    const settingsPath = join(directory, '.cairn', 'local-settings.json');
    mkdirSync(settingsPath, { recursive: true });
    const app = await createApp({ directory, ffmpeg: false });
    try {
      const save = () => app.inject({ method: 'PUT', url: '/api/settings/all', headers: workspaceHeaders(), payload: {
        site: { data: { ...site.data, name: '保存后的站点' } }, local: { umamiToken: 'settings-fixture-token' },
      } });
      expect((await save()).statusCode).toBe(500);
      expect(readFileSync(path, 'utf8')).toBe(original);
      expect(store.get('site', 'index')).toEqual(site);
      rmSync(settingsPath, { recursive: true });
      expect((await save()).statusCode).toBe(200);
      expect(store.get('site', 'index')?.data.name).toBe('保存后的站点');
    } finally { await app.close(); }
  });

  it('脉搏请求独立降级，连接测试执行真实协议并保持 Token 在本机', async () => {
    const websiteId = 'd84237be-37cb-4095-a4bc-fdde3350193f';
    const site = store.get('site', 'index')!;
    const config: LocalSettings = { r2, umamiToken: 'fixture-token', moerise: { enabled: true, baseUrl: 'https://moerise.test', token: 'fixture', tag: '公开' },
      translation: { baseUrl: 'https://translation.test/v1', apiKey: '', model: 'fixture' } };
    const umami = { mode: 'cloud' as const, websiteId };
    const fetcher = vi.fn<typeof fetch>(async (input, init) => {
      const url = new URL(String(input));
      expect(init?.signal).toBeInstanceOf(AbortSignal);
      if (url.hostname === 'artalk.test') {
        if (url.searchParams.get('site_name') === 'offline') throw new Error('offline');
        expect(url.pathname).toBe('/api/v2/stats/latest_comments');
        return Response.json({ data: [{ nick: '松', date: '2026-12-10', content: '<p>纸上见。</p>', visible: true },
          { nick: '未公开', date: '2026-12-10', content: '不可见', visible: false }] });
      }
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
      const save = await app.inject({ method: 'PUT', url: '/api/settings/all', headers, payload: {
        site: { data: { ...site.data, artalk: { server: 'https://artalk.test/api/' }, umami } }, local: config,
      } });
      expect(save.statusCode).toBe(200);
      expect(readFileSync(join(directory, 'site.json'), 'utf8')).not.toContain(config.umamiToken);
      expect(readSettings(directory).umamiToken).toBe(config.umamiToken);
      const pulse = () => app.inject({ url: '/api/overview/pulse', headers }).then(response => response.json());
      expect((await app.inject({ url: '/api/overview', headers })).json().services.artalkUrl).toBe('https://artalk.test');
      expect(await pulse()).toEqual({ comments: [{ nick: '松', date: '2026-12-10', excerpt: '纸上见。' }], umami: { visitors: 2, views: 4 } });
      const next = store.get('site', 'index')!;
      store.save('site', 'index', { data: { ...next.data, artalk: { server: 'https://artalk.test', site: 'offline' } } });
      expect(await pulse()).toEqual({ umami: { visitors: 2, views: 4 } });
      for (const service of ['r2', 'moerise', 'translation', 'umami']) {
        const result = await app.inject({ method: 'POST', url: '/api/integrations/test', headers, payload: { service, config, umami } });
        expect(result.json()).toEqual({ message: '连接成功' });
      }
      expect(send).toHaveBeenCalledWith(expect.any(HeadBucketCommand), expect.objectContaining({ abortSignal: expect.any(AbortSignal) }));
      const error = await app.inject({ method: 'POST', url: '/api/integrations/test', headers, payload: { service: 'umami', config: {}, umami } });
      expect(error.statusCode).toBe(400);
    } finally { await app.close(); }
  });

  it('读取原始双语 Markdown，保存最新编辑并允许直接删除', async () => {
    const app = await createApp({ directory, ffmpeg: false });
    try {
      const headers = workspaceHeaders();
      const article = draftArticle('external-draft', '---\r\ntags: [obsidian]\r\n---\r\n正文');
      expect(loadAllContent(directory).articles.some(item => item.id === article.key)).toBe(true);
      expect(loadContent(directory).articles.some(item => item.id === article.key)).toBe(false);
      const url = `/api/entities/articles/${article.key}`;
      const bodyPath = join(directory, `articles/${article.key}/zh.md`);
      expect((await app.inject({ url, headers })).json().body.zh).toBe('---\ntags: [obsidian]\n---\n正文');
      const payload = { data: article.data, body: { zh: '---\r\ntags: [obsidian]\r\n---\r\n工作台内容' } };
      writeFileSync(bodyPath, '外部内容');
      const saved = await app.inject({ url, headers, method: 'PUT', payload });
      expect(saved.statusCode).toBe(200);
      expect(saved.json().saved).toBe(true);
      expect(readFileSync(bodyPath, 'utf8')).toBe('---\ntags: [obsidian]\n---\n工作台内容');
      writeFileSync(bodyPath, '再次外部编辑');
      expect((await app.inject({ url, headers, method: 'DELETE' })).statusCode).toBe(200);
      expect(store.get('articles', article.key)).toBeUndefined();
      store.save('about', 'index', { data: null, body: { zh: '---\nlayout: folded\n---\n关于' } });
      expect(store.get('about', 'index')?.body?.zh).toBe('---\nlayout: folded\n---\n关于');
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
    const saved = await library.image(source);
    expect(saved.data).toMatchObject({ kind: 'image', width: 32, height: 20, status: 'draft' });
    expect(saved.data.exif).toContain('35 mm');
    expect(saved.data.exif).toContain('1/125 s');
    expect(saved.data.exif).not.toContain('Private');
    const output = readFileSync(mediaFile(store, 'file' in saved.data ? saved.data.file : ''));
    expect(await sharp(output).metadata()).toMatchObject({ format: 'webp', hasProfile: false });
    expect((await sharp(output).metadata()).exif).toBeUndefined();
    expect((await library.image(source)).key).toBe(saved.key);
  });

  it('保留两帧 GIF 动图及每帧尺寸', async () => {
    const frame = 2 * 2 * 3;
    const source = await sharp(Buffer.concat([Buffer.alloc(frame, 30), Buffer.alloc(frame, 175)]), {
      raw: { width: 2, height: 4, channels: 3, pageHeight: 2 },
    }).gif({ delay: [120, 170] }).toBuffer();
    const entry = await library.image(source);
    expect(entry.data).toMatchObject({ kind: 'gif', width: 2, height: 2 });
    const filename = 'file' in entry.data ? entry.data.file : '';
    expect(await sharp(mediaFile(store, filename), { animated: true }).metadata())
      .toMatchObject({ format: 'webp', pages: 2, pageHeight: 2, delay: [120, 170] });
  });

  it('无 FFmpeg 时图片可用，有 FFmpeg 时以参数数组转码并抽首帧', async () => {
    const missing = vi.fn(async () => { throw new Error('ENOENT'); });
    expect(await hasFfmpeg(missing as unknown as typeof runFile)).toBe(false);
    expect(missing).toHaveBeenCalledWith('ffmpeg', ['-version']);
    await expect(library.import(Buffer.from('fake'), '短 录屏.mov')).rejects.toThrow('winget install Gyan.FFmpeg');
    const image = await png();
    const run = vi.fn(async (command: string, args: string[]) => {
      if (command === 'ffprobe') return { stdout: '{"streams":[{"width":1920,"height":1080}],"format":{"duration":"4.1"}}', stderr: '' };
      const output = args.at(-1)!;
      writeFileSync(output, output.endsWith('.webp') ? image : Buffer.from('transcoded'));
      return { stdout: '', stderr: '' };
    });
    const video = await new MediaLibrary(store, true, run as unknown as typeof runFile).import(Buffer.from('fake'), '短 录屏.mov');
    expect(run.mock.calls[0][1]).toEqual(expect.arrayContaining(['libx264', '+faststart', expect.stringContaining('min(1080,ih)')]));
    expect(run.mock.calls[2][1]).toEqual(expect.arrayContaining(['-frames:v', '1']));
    expect(video.data).toMatchObject({ kind: 'video', duration: 4.1, posterMediaId: expect.stringMatching(/^media-/) });
  });

  it('目录导入改写本地图，保留 YAML 并列出缺图；删除扫描草稿和关于页', async () => {
    const image = await png();
    const [imported] = await importObsidian([
      { name: '笔记/文章.md', bytes: Buffer.from('---\r\ntags: [归档]\r\n---\r\n# 新文章\r\n\r\n![[图 一.png|一帧]]\r\n![相对](<图 一.png> "窗外")\r\n![[原图/图 一.png]]\r\n![[未选.png]]') },
      { name: '笔记/图 一.png', bytes: image },
      { name: '归档/原图/图 一.png', bytes: image },
    ], library);
    expect(imported.missing).toEqual(['原图/图 一.png', '未选.png']);
    expect(imported.entry.body?.zh).toMatch(/^---\ntags: \[归档\]\n---\n/);
    const ids = extractMarkdownMediaIds(splitMarkdown(imported.entry.body!.zh!).markdownText);
    expect(ids).toHaveLength(1);
    expect(imported.entry.body?.zh).toContain(`![一帧](media:${ids[0]})`);
    expect(imported.entry.body?.zh).toContain(`![相对](media:${ids[0]} "窗外")`);
    const media = store.get('media', ids[0])!;
    store.save('about', 'index', { data: null, body: { zh: `![照片](media:${media.key})` } });
    await expect(library.remove(media.key)).rejects.toThrow('关于页');
    await expect(library.remove(media.key)).rejects.toThrow('文章 · 《新文章》');
    const spare = await library.image(await sharp(await png()).flop().negate().png().toBuffer());
    await library.remove(spare.key);
    expect(store.get('media', spare.key)).toBeUndefined();
  });

  it('单文件导入用正文定位同名笔记，再按笔记目录、仓库根与同名附件查图', async () => {
    const vault = join(directory, '.vault');
    const note = join(vault, '旅行', '川边.md');
    const images = ['旅行/近景.png', 'Attachments/远景.png', '旧资料/云.png'];
    const markdown = '# 川边\n\n先在河边走了一段。\n\n![[近景.png]]\n\n![[Attachments/远景.png]]\n\n![[云.png]]\n\n![[不存在/远景.png]]';
    for (const [index, file] of images.entries()) {
      const [folder, name] = file.split('/');
      mkdirSync(join(vault, folder), { recursive: true });
      writeFileSync(join(vault, folder, name), await sharp({ create: { width: 32, height: 20, channels: 3, background: { r: index * 75, g: 85, b: 95 } } }).png().toBuffer());
    }
    writeFileSync(note, `---\ntags: [旅行]\n---\n${markdown}`);
    writeFileSync(join(vault, '川边.md'), '# 川边\n\n别处的正文。\n\n![[近景.png]]');
    writeFileSync(join(vault, '近景.png'), await sharp(await png()).resize(24).png().toBuffer());
    const [result] = await importObsidian([{ name: '川边.md', bytes: Buffer.from(markdown.replaceAll('\n', '\r\n')) }], library, { obsidianDirectory: vault });
    expect(result.missing).toEqual(['不存在/远景.png']);
    expect(result.entry.data).toMatchObject({ title: { zh: '川边' }, description: {} });
    expect(result.entry.body?.zh).toMatch(/^先在河边走了一段。/);
    const ids = extractMarkdownMediaIds(result.entry.body!.zh!);
    expect(ids).toHaveLength(3);
    expect(store.get('media', ids[0])?.data.width).toBe(32);
    expect(result.entry.body?.zh).toContain(`![](media:${ids[0]})`);
    expect(result.entry.body?.zh).toContain('![[不存在/远景.png]]');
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
    const [result] = await importObsidian([{ name: '手记.md', bytes: Buffer.from(body) }], library, { obsidianDirectory: vault });
    expect(result.missing).toEqual(['照片.png']);
    expect(result.entry.body?.zh).toBe('![[照片.png]]');
  });

  it('保留 Obsidian 笔记嵌入，坏图进入缺图清单，后续笔记继续导入', async () => {
    const body = '# 导入\n\n![[另一篇笔记.md]]\n\n![[坏图.png]]\n\n![[可用.png]]';
    const imported = await importObsidian([
      { name: '导入.md', bytes: Buffer.from(body) },
      { name: '另一篇笔记.md', bytes: Buffer.from('# 另一篇\n\n正文') },
      { name: '坏图.png', bytes: Buffer.from('bad image') },
      { name: '可用.png', bytes: await png() },
    ], library);
    expect(imported).toHaveLength(2);
    expect(imported[0].missing).toEqual(['坏图.png']);
    expect(imported[0].entry.body?.zh).toMatch(/!\[\[另一篇笔记\.md\]\][\s\S]*!\[\[坏图\.png\]\][\s\S]*!\[\]\(media:media-/);
  });

  it('处理 Obsidian 附图时移除首个分类，文章改用其后的首个分类', async () => {
    const site = store.get('site', 'index')!;
    const category = { id: 'field-notes', label: { zh: '观察' } };
    store.save('site', 'index', { data: { ...site.data, articleCategories: [category, ...site.data.articleCategories] } });
    const saveImage = library.image.bind(library);
    vi.spyOn(library, 'image').mockImplementationOnce(async (...args) => {
      const media = await saveImage(...args);
      store.save('site', 'index', { data: site.data });
      return media;
    });
    const [result] = await importObsidian([
      { name: '观察.md', bytes: Buffer.from('# 观察\n\n![[画面.png]]') },
      { name: '画面.png', bytes: await png() },
    ], library);
    expect(result.entry.data.category).toBe(site.data.articleCategories[0].id);
    expect(extractMarkdownMediaIds(result.entry.body!.zh!)).toHaveLength(1);
  });

  it('R2 媒体删除需要确认线上已去引用，本地仍有引用时拒绝', async () => {
    const media = store.save('media', 'remote-photo', { data: {
      id: 'remote-photo', kind: 'image', width: 10, height: 10, status: 'published',
      url: 'https://media.example/media/remote-photo.webp', objectKey: 'media/remote-photo.webp',
    } });
    saveSettings(directory, { r2 });
    const send = vi.spyOn(S3Client.prototype, 'send').mockResolvedValue(undefined);
    const app = await createApp({ directory, ffmpeg: false });
    const headers = workspaceHeaders();
    const reference = draftArticle('remote-photo-reference', '![图片](media:remote-photo)');
    const remove = (referencesRemovedOnline?: boolean) => app.inject({ method: 'DELETE', url: '/api/entities/media/remote-photo', headers,
      payload: { referencesRemovedOnline } });
    try {
      const references = await app.inject({ url: '/api/media/remote-photo/references', headers });
      expect(references.json()).toEqual(['文章 · 《草稿文章》']);
      expect((await remove(true)).json().message).toContain('媒体仍被引用');
      store.remove('articles', reference.key);
      expect((await remove()).json().message).toContain('确认线上已移除引用');
      expect(send).not.toHaveBeenCalled();
      expect(store.get('media', media.key)).toBeDefined();
      expect((await remove(true)).statusCode).toBe(200);
      expect(send).toHaveBeenCalledWith(expect.any(DeleteObjectCommand));
      expect(store.get('media', media.key)).toBeUndefined();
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
    expect(await importMoerise(['memos/a', 'memos/b'], { moerise }, library, fetcher)).toEqual({ count: 2, missing: ['私有图.png：Moerise 未提供只读下载地址'] });
    expect(fetcher.mock.calls.map(([url]) => String(url)).some(url => url.includes('/api/app/'))).toBe(false);
    expect(store.list('notes').find(entry => entry.data.sourceId === 'memos/a')?.data).toMatchObject({ status: 'published',
      text: { zh: '导入正文' }, image: { mediaId: expect.stringMatching(/^media-/) } });
    expect(await moeriseNotes(moerise, library, fetcher)).toEqual([]);
  });

  it('OpenAI 兼容翻译保留 Markdown 媒体引用并拦截丢图译文', async () => {
    const cfg = { baseUrl: 'http://127.0.0.1:3000/v1/', apiKey: 'translation-token', model: 'local' };
    const source = '**你好**\n\n![树](media:pine)';
    const english = '**Hello**\n\n![Pine](media:pine)';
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
  it('过时的发布请求提示刷新，工作区改动留在本地', async () => {
    const git = await initGit();
    const head = await git.revparse(['HEAD']);
    draftArticle('unsynced', '草稿正文');
    const app = await createApp({ directory, ffmpeg: false });
    try {
      for (const path of ['publish/prepare', 'publish', 'preview']) {
        const response = await app.inject({ method: 'POST', url: `/api/${path}`, headers: workspaceHeaders(),
          payload: { keys: ['articles/unsynced'] } });
        expect(response.statusCode).toBe(400);
        expect(response.json().message).toContain('请刷新工作台');
      }
      expect(await git.revparse(['HEAD'])).toBe(head);
      expect(store.get('articles', 'unsynced')?.data.status).toBe('draft');
    } finally { await app.close(); }
  });

  it.each(['articles', 'gallery'] as const)('普通保存保留 %s 的落盘状态', async kind => {
    const key = 'old-tab';
    const data = { id: key, slug: key, title: { zh: '旧标签页' }, category: kind === 'articles' ? 'essay' : 'photo', date: '2026-12-11' };
    const app = await createApp({ directory, ffmpeg: false });
    const save = (status: string, title = data.title) => app.inject({ method: 'PUT', url: `/api/entities/${kind}/${key}`,
      headers: workspaceHeaders(), payload: { data: { ...data, title, status }, body: { zh: '正文' } } });
    try {
      expect((await save('published')).json().data.status).toBe('draft');
      expect((await app.inject({ method: 'POST', url: '/api/publish', headers: workspaceHeaders(), payload: { promote: { kind, key } } })).statusCode).toBe(200);
      const edited = await save('draft', { zh: '续写后的标题' });
      expect(edited.json().data).toMatchObject({ title: { zh: '续写后的标题' }, status: 'published' });
    } finally { await app.close(); }
  });

  it('发布暂时占用内容仓，R2 上传结束后可以继续保存', async () => {
    const git = await initGit();
    saveSettings(directory, { r2 });
    const image = await library.image(await png(), r2);
    const draft = draftArticle('uploading', `正文\n\n![](media:${image.key})`);
    let uploading!: () => void;
    let uploaded!: () => void;
    const started = new Promise<void>(resolve => { uploading = resolve; });
    const finished = new Promise<void>(resolve => { uploaded = resolve; });
    const upload = vi.fn(async () => { uploading(); await finished; });
    const makeR2 = (() => ({ send: upload, destroy: vi.fn() })) as unknown as Parameters<typeof createApp>[0]['makeR2'];
    const app = await createApp({ directory, ffmpeg: false, makeR2 });
    const release = (promote?: { kind: 'articles'; key: string }) =>
      app.inject({ method: 'POST', url: '/api/publish', headers: workspaceHeaders(), payload: { promote } });
    const save = () => app.inject({ method: 'PUT', url: `/api/entities/articles/${draft.key}`, headers: workspaceHeaders(),
      payload: { data: { ...draft.data, title: { zh: '上传期间的修改' } } } });
    const first = Promise.resolve(release({ kind: 'articles', key: draft.key }));
    try {
      await Promise.race([started, first.then(result => { throw new Error(`发布提前结束：${result.statusCode}`); })]);
      expect((await save()).statusCode).toBe(503);
      expect((await release()).statusCode).toBe(503);
      expect(store.get('articles', draft.key)?.data.title).toEqual(draft.data.title);
      uploaded();
      expect((await first).statusCode).toBe(200);
      expect((await git.status()).isClean()).toBe(true);
      expect((await save()).json().data).toMatchObject({ status: 'published', title: { zh: '上传期间的修改' } });
    } finally { uploaded(); await first; await app.close(); }
  });

  it('无 Git 时可从概览发布首页引用的头像和主视觉', async () => {
    const image = await png();
    const avatar = await library.image(image);
    const hero = await library.image(await sharp(image).resize(24).png().toBuffer());
    const orphan = await library.image(await sharp(image).negate().png().toBuffer());
    const site = store.get('site', 'index')!;
    const app = await createApp({ directory, ffmpeg: false });
    const headers = workspaceHeaders();
    try {
      const saved = await app.inject({ method: 'PUT', url: '/api/entities/site/index', headers, payload: {
        data: { ...site.data, avatarMediaId: avatar.data.id, heroMediaId: hero.data.id },
      } });
      expect(saved.statusCode).toBe(200);
      const overview = (await app.inject({ url: '/api/overview', headers })).json<Overview>();
      expect(overview.git.enabled).toBe(false);
      expect(overview.pending.map(({ kind, key }) => `${kind}/${key}`).sort()).toEqual([`media/${avatar.key}`, `media/${hero.key}`].sort());
      const result = await app.inject({ method: 'POST', url: '/api/publish', headers, payload: {} });
      expect(result.json()).toEqual({ published: true });
      const visible = loadContent(directory).media.map(entry => entry.id);
      expect(visible).toEqual(expect.arrayContaining([avatar.data.id, hero.data.id]));
      expect(visible).not.toContain(orphan.data.id);
    } finally { await app.close(); }
  });

  it('程序仓内示例禁止提交和推送，独立仓须以内容目录为根', async () => {
    expect(await contentGit(examples)).toEqual({ enabled: false });
    expect(await contentGit(directory)).toEqual({ enabled: false });
    await initGit();
    expect((await contentGit(directory)).enabled).toBe(true);
    expect(await contentGit(join(directory, 'articles'))).toEqual({ enabled: false });
  });

  it('项目作为单页落盘并发布，文章摘要按语言从纯文本补齐', async () => {
    const git = await initGit();
    const zh = '# 项目\n\n![松枝](media:pine)';
    const en = '## Notes';
    const app = await createApp({ directory, ffmpeg: false });
    const headers = workspaceHeaders();
    try {
      const page = await app.inject({ method: 'PUT', url: '/api/entities/projects/index', headers,
        payload: { data: null, body: { zh, en } } });
      expect(page.json()).toMatchObject({ kind: 'projects', key: 'index', data: null, body: { zh, en } });
      expect((await app.inject({ url: '/api/entities/projects', headers })).statusCode).toBe(400);
      expect(store.mediaReferences('pine')).toContain('项目页');
      expect(pendingChanges(store, await contentStatus(directory), validate(store))).toMatchObject([{ kind: 'projects', key: 'index', label: '项目页' }]);
      await publish(store, {});
      expect((await git.log({ maxCount: 1 })).latest?.message).toBe('发布项目页');
      expect((await git.diff(['HEAD~', '--name-only'])).trim().split('\n')).toEqual(['pages/projects/en.md', 'pages/projects/zh.md']);
      const article = draftArticle('summary', '原文');
      store.save('articles', article.key, { data: { ...article.data, description: {} }, body: {
        zh: '---\nsecret: frontmatter\n---\n\n# 松枝\n\n**松风**与[星光](https://example.com)。\n\n![隐藏](media:pine)',
        en: 'A **long** note ' + 'x'.repeat(85),
      } });
      await publish(store, { promote: { kind: 'articles', key: article.key } });
      expect((await git.log({ maxCount: 1 })).latest?.message).toBe('发布文章《草稿文章》');
      expect(store.get('articles', 'summary')?.data.description).toEqual({ zh: '松枝 松风与星光。', en: 'A long note ' + 'x'.repeat(68) });
    } finally { await app.close(); }
  });

  it('确认发布时尝试推送，失败后概览显示未推送，内容可原样重试', async () => {
    const git = await initGit();
    const { push, restore } = await mockContentPush(git);
    push.mockRejectedValueOnce(new Error('远端不可达'));
    const app = await createApp({ directory, ffmpeg: false });
    const headers = workspaceHeaders();
    const overview = async () => (await app.inject({ url: '/api/overview', headers })).json();
    try {
      draftArticle('push-draft', '正文');
      const result = await app.inject({ method: 'POST', url: '/api/publish', headers });
      expect(result.statusCode).toBe(502);
      expect(await overview()).toMatchObject({ git: { unpushed: true }, pending: [] });
      expect((await app.inject({ method: 'POST', url: '/api/push', headers })).statusCode).toBe(200);
      expect((await overview()).git.unpushed).toBe(false);
      expect(store.get('articles', 'push-draft')?.data.status).toBe('draft');
      const branch = await git.revparse(['--abbrev-ref', 'HEAD']);
      expect(push.mock.calls).toEqual([['origin', branch], ['origin', branch]]);
    } finally { restore(); await app.close(); }
  });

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
    const body = '正文提到 media:example，行内代码 `![图](media:example)`。\n\n```md\n![图](media:example)\n```\n\n![实图][pine]\n\n[pine]: media:pine';
    expect(extractMarkdownMediaIds(body)).toEqual(['pine']);
    const article = draftArticle('media-reference-check', body);
    expect(() => validate(store)).not.toThrow();
    store.save('articles', article.key, { data: { ...article.data, status: 'published' }, body: { zh: `${body}\n\n![错误](media:pine_old)` } });
    expect(() => validate(store)).toThrow('找不到媒体 pine_old');
  });

  it('概览同步短内容和草稿，写作页逐篇转正并上传各自的媒体', async () => {
    const git = await initGit();
    saveSettings(directory, { r2 });
    const image = await png();
    const [articleImage, albumImage, sharedImage, orphan] = await Promise.all([32, 28, 24, 20].map(async width =>
      library.image(await sharp(image).resize(width).png().toBuffer(), r2)));
    const file = (entry: typeof articleImage) => 'file' in entry.data ? entry.data.file : '';
    const article = draftArticle('release-article', `正文\n\n![](media:${articleImage.key})\n\n![](media:${sharedImage.key})`);
    const album = store.save('gallery', 'release-album', { body: { zh: `![](media:${albumImage.key})` }, data: {
      id: 'release-album', slug: 'release-album', category: 'photo', title: { zh: '草稿影集' }, status: 'draft',
    } });
    store.save('games', 'new-game', { data: { id: 'new-game', title: { zh: '新游戏' }, year: 2026, note: { zh: '短评' },
      coverMediaId: sharedImage.data.id, postId: article.data.id } });
    store.save('notes', 'new-note', { data: { id: 'new-note', date: '2026-12-10', text: { zh: '新动态' } } });
    store.save('now', 'index', { data: [{ id: 'new-now', gameId: 'new-game', postId: article.data.id, text: { zh: '新近况' } }] });
    writeFileSync(store.path('site-extra.txt'), 'staged change');
    await git.add('site-extra.txt');
    const send = vi.fn(async (_command: PutObjectCommand) => ({}));
    const makeR2 = (() => ({ send, destroy: vi.fn() })) as unknown as Parameters<typeof createApp>[0]['makeR2'];
    const uploaded = () => send.mock.calls.map(([command]) => command.input.Key);
    const { push, restore } = await mockContentPush(git);
    const app = await createApp({ directory, ffmpeg: false, makeR2 });
    const publishRequest = (path: string, payload = {}) => app.inject({ method: 'POST', url: `/api/publish${path}`, headers: workspaceHeaders(), payload });
    try {
      const summary = await publishRequest('/prepare');
      expect(summary.json()).toMatchObject({ draftMedia: 1, uploadMedia: 1, entries: expect.arrayContaining([
        expect.objectContaining({ kind: 'articles', key: article.key, draft: true, mediaCount: 2 }),
        expect.objectContaining({ kind: 'gallery', key: album.key, draft: true, mediaCount: 1 }),
        expect.objectContaining({ kind: 'games', key: 'new-game', draft: false, mediaCount: 1 }),
      ]) });
      expect(send).not.toHaveBeenCalled();
      expect((await publishRequest('')).statusCode).toBe(200);
      expect(uploaded()).toEqual([`media/${file(sharedImage)}`]);
      expect((await git.status()).isClean()).toBe(true);
      expect(await git.raw(['ls-files', '--', 'site-extra.txt', '.cairn'])).toBe('site-extra.txt\n');
      const publicContent = loadContent(directory);
      expect(publicContent.games.map(({ id }) => id)).toContain('new-game');
      expect(publicContent.notes.map(({ id }) => id)).toContain('new-note');
      expect(publicContent.now.map(({ id }) => id)).toEqual(['new-now']);
      expect(publicContent.articles.map(({ id }) => id)).not.toContain(article.key);
      expect(publicContent.gallery.map(({ id }) => id)).not.toContain(album.key);
      for (const item of [articleImage, albumImage, orphan]) {
        expect(store.get('media', item.key)?.data.status).toBe('draft');
        expect(existsSync(store.path(`.cairn/media-staging/${file(item)}`))).toBe(true);
      }

      const articleOptions = { promote: { kind: 'articles', key: article.key } };
      expect((await publishRequest('/prepare', articleOptions)).json()).toMatchObject({ promotion: '草稿文章', draftMedia: 1 });
      expect((await publishRequest('', articleOptions)).statusCode).toBe(200);
      expect(loadContent(directory).articles.map(({ id }) => id)).toContain(article.key);
      expect(store.get('gallery', album.key)?.data.status).toBe('draft');
      expect(uploaded()).toEqual([`media/${file(sharedImage)}`, `media/${file(articleImage)}`]);
      expect((await publishRequest('', { promote: { kind: 'gallery', key: album.key } })).statusCode).toBe(200);
      expect(loadContent(directory).gallery.find(({ id }) => id === album.key)?.items.map(({ mediaId }) => mediaId)).toEqual([albumImage.key]);
      expect(uploaded()).toEqual([sharedImage, articleImage, albumImage].map(item => `media/${file(item)}`));
      for (const item of [articleImage, albumImage]) {
        expect(store.get('media', item.key)?.data).toMatchObject({ status: 'published', url: `${r2.publicBaseUrl}/media/${file(item)}` });
        expect(existsSync(store.path(`.cairn/media-staging/${file(item)}`))).toBe(false);
      }
      expect(store.get('media', orphan.key)?.data.status).toBe('draft');
      expect((await git.status()).isClean()).toBe(true);
      expect(push).toHaveBeenCalledTimes(3);
    } finally { restore(); await app.close(); }
  });

  it('本地发布媒体时将取消 R2 后的暂存文件移到 assets', async () => {
    const media = await library.image(await png(), r2);
    const file = 'file' in media.data ? media.data.file : '';
    const site = store.get('site', 'index')!;
    store.save('site', 'index', { data: { ...site.data, heroMediaId: media.data.id } });
    await publish(store, {});
    expect(existsSync(join(directory, 'assets', file))).toBe(true);
    expect(store.get('media', media.key)?.data.status).toBe('published');
  });
});
