import { execFile } from 'node:child_process';
import * as fs from 'node:fs';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Readable } from 'node:stream';
import * as tty from 'node:tty';
import { exampleContentDirectory, loadContent, repositoryRoot } from '@cairn/shared/node';
import { exportSite } from '@cairn/site/engine';
import sharp from 'sharp';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createApp } from '../src/server/app.ts';
import { ensureStudioClient } from '../src/server/build-studio.ts';
import { runCli } from '../src/server/cli.ts';
import { connectionFile, connectionFor } from '../src/server/connection.ts';
import { CairnCore } from '../src/server/core.ts';
import { describe } from '../src/server/describe.ts';
import { doctor } from '../src/server/doctor.ts';
import { hash } from '../src/server/fs-utils.ts';
import { MediaLibrary, videoExtension } from '../src/server/media.ts';
import { gameAddInput, gameUpdateInput, importSelection, mediaBatchItem, nowAddInput, siteUpdateInput } from '../src/server/operation-inputs.ts';
import { summarizePublishPlan } from '../src/server/publish.ts';
import { ContentStore } from '../src/server/store.ts';
import { initializeWorkspace } from '../src/server/workspace.ts';

vi.mock('node:fs', { spy: true });
vi.mock('node:tty', { spy: true });

let root: string;
let store: ContentStore;
const picture = () => sharp({ create: { width: 4, height: 3, channels: 3, background: '#427055' } });
const entry = join(repositoryRoot, 'studio', 'start.ts');

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'cairn-agent-中文 空格-')));
  store = new ContentStore(initializeWorkspace({ directory: join(root, '站点'), site: { name: '松间', url: 'https://example.test', bilingual: true } }));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function cli(args: string[], stdin?: unknown, nodeOptions: string[] = [], directory = store.root) {
  return new Promise<{ code: number | string; data: any }>((resolve, reject) => {
    const child = execFile(process.execPath, [...nodeOptions, entry, ...args, '--dir', directory, '--json'], { cwd: root, windowsHide: true },
      (error, stdout, stderr) => {
        try { resolve({ code: error?.code ?? 0, data: JSON.parse(stdout) }); }
        catch { reject(new Error(`${stdout}\n${stderr}`)); }
      });
    child.stdin?.on('error', reject);
    child.stdin?.end(stdin === undefined ? undefined : JSON.stringify(stdin));
  });
}

it('help、doctor 和 describe 在禁止加载重依赖时仍能工作', async () => {
  const hook = `import { registerHooks } from 'node:module';
    registerHooks({ resolve(specifier, context, next) {
      if (/^(astro|@cairn\\/site\\/engine|sharp|fastify|cf)(\\/|$)/.test(specifier)) throw new Error(specifier);
      return next(specifier, context);
    } });`;
  const flags = ['--import', `data:text/javascript,${encodeURIComponent(hook)}`];
  expect(await cli(['--help'], undefined, flags)).toMatchObject({ code: 0, data: expect.stringContaining('describe') });
  expect(await cli(['doctor', '--video'], undefined, flags)).toMatchObject({ code: 0, data: {
    environment: { node: process.version, required: expect.any(String) }, site: { directory: store.root, siteFound: true },
    preview: { available: expect.any(Boolean), engineBuilt: expect.any(Boolean), studioBuilt: expect.any(Boolean) },
    build: { publicUrlConfigured: true }, video: { ffmpeg: expect.any(Boolean) },
  } });
  const example = await cli(['doctor'], undefined, flags, exampleContentDirectory);
  expect(example).toMatchObject({ code: 0, data: { site: { example: true }, preview: {
    available: false, remedy: '先用 init 建站，或用 --dir 打开自己的站点',
  } } });
  expect(await cli(['preview'], undefined, [], exampleContentDirectory)).toMatchObject({
    code: 1, data: { error: { code: 403, message: example.data.preview.remedy } },
  });
  expect(await cli(['describe', 'games'], undefined, flags)).toMatchObject({ code: 0, data: {
    topic: 'games', commands: [{ inputSchema: { type: 'array' } }, { inputSchema: { type: 'array' } }],
  } });
});

it('describe 的操作示例通过实际写入解析器', () => {
  const examples = (topic: string) => {
    const result = describe(topic);
    if (!('commands' in result)) throw new Error(`缺少主题说明 ${topic}`);
    return result.commands.filter(command => command.inputSchema).map(command => command.example);
  };
  const overview = describe();
  expect(overview).toMatchObject({ topics: expect.arrayContaining([expect.objectContaining({ topic: 'publish' })]) });
  const [add, update] = examples('games') as unknown[][];
  expect(gameAddInput.parse(add[0]).status).toBe('draft');
  expect(gameAddInput.parse(add[0]).playedAt).toBe('2026-12-16');
  expect(gameUpdateInput.parse(update[0]).changes).toHaveProperty('note.zh');
  const [target, , siteUpdate] = examples('content');
  expect(target).toEqual({ kind: 'site', field: 'description', locale: 'zh' });
  expect(siteUpdateInput.parse(siteUpdate)).toHaveProperty('changes.description.zh');
  const content = describe('content');
  expect(content).toMatchObject({ fields: { site: { properties: { showPhotoExif: { type: 'boolean', default: true } } } } });
  if (!('commands' in content)) throw new Error('缺少内容操作说明');
  expect(content.commands.find(command => command.signature === 'cairn site update --input JSON')?.inputSchema).toHaveProperty(
    ['anyOf', '1', 'properties', 'showPhotoExif', 'type'], 'boolean');
  for (const example of examples('import')) expect(importSelection.safeParse(example).success).toBe(true);
  for (const example of examples('import-media')[0] as unknown[]) expect(mediaBatchItem.safeParse(example).success).toBe(true);
  expect(nowAddInput.parse(examples('now')[0]).text.en).toBeTruthy();
});

it('首页介绍点选直接读取并保留其他语言', async () => {
  store.writeJson('site.json', { ...store.site(), description: { zh: '**松间一笔**\n站点简介', en: '**Among the pines**\n站点简介' }, hero: { size: 'large' }, heroSize: 'large' });
  const core = new CairnCore(store.root);
  expect(core.readTarget({ kind: 'site', field: 'description', locale: 'zh' }).value).toBe('**松间一笔**\n站点简介');
  expect(core.readTarget({ kind: 'site', field: 'description', locale: 'en' }).value).toBe('**Among the pines**\n站点简介');
  await core.saveHome({ changes: [{ field: 'description.zh', value: '**松间一笔**\n新介绍' }] });
  expect(store.site().description).toEqual({ zh: '**松间一笔**\n新介绍', en: '**Among the pines**\n站点简介' });
  expect(store.site()).not.toHaveProperty('heroSize');
  expect(store.site().hero).not.toHaveProperty('size');
});

it('site update 合并顶层与双语字段，校验修订并清空指定值', async () => {
  store.writeJson('site.json', { ...store.site(), bilingual: false, showReadTime: false,
    description: { zh: '**松间一笔**\n旧介绍', en: 'English intro' }, email: 'author@example.test',
    copy: { homeRecentWriting: { zh: '最近文章', en: 'Recent Writing' }, gamesTitle: { zh: '游戏记录' } } });
  const baseRevision = store.get('site', 'index')!.revision;
  const args = ['site', 'update', '--input', '-'];
  expect(store.site().showPhotoExif).toBe(true);
  expect(await cli(args, { changes: { greeting: { zh: '你好' }, showPhotoExif: false }, baseRevision })).toMatchObject({ code: 0, data: {
    data: { name: '松间', bilingual: false, showReadTime: false, showPhotoExif: false, email: 'author@example.test', greeting: { zh: '你好' } },
  } });
  expect(store.site().showPhotoExif).toBe(false);
  const app = await createApp({ directory: store.root, ffmpeg: false, localOwner: 'studio' });
  try {
    await app.listen({ host: '127.0.0.1', port: 0 });
    expect(await cli(args, { description: { en: null }, email: null, copy: { homeRecentWriting: { zh: '新文章' } } })).toMatchObject({ code: 0, data: {
      data: { greeting: { zh: '你好' }, description: { zh: '**松间一笔**\n旧介绍' } },
    } });
    expect(store.site().description).toEqual({ zh: '**松间一笔**\n旧介绍' });
    expect(store.site().copy).toEqual({ homeRecentWriting: { zh: '新文章', en: 'Recent Writing' }, gamesTitle: { zh: '游戏记录' } });
    const core = new CairnCore(store.root);
    await core.updateSite({ copy: { homeRecentWriting: { en: null }, gamesTitle: { zh: null } } });
    expect(store.site().copy).toEqual({ homeRecentWriting: { zh: '新文章' } });
    await core.updateSite({ copy: null });
    expect(store.site()).not.toHaveProperty('copy');
    expect(store.site()).not.toHaveProperty('email');
    const { token } = connectionFor(store)!;
    const update = (payload: object) => app.inject({ method: 'POST', url: '/api/site/update',
      headers: { host: 'localhost', authorization: `Bearer ${token}` }, payload });
    expect((await update({ changes: { name: '新站名' }, baseRevision })).statusCode).toBe(409);
    expect(store.site().name).toBe('松间');
    expect((await update({ name: null })).statusCode).toBe(400);
  } finally { await app.close(); }
});

it('describe --all 输出全部主题的可读 JSON 和预览地址说明', async () => {
  const { stdout } = await new Promise<{ stdout: string }>((resolve, reject) => {
    execFile(process.execPath, [entry, 'describe', '--all', '--json'], { cwd: root }, (error, stdout) =>
      error ? reject(error) : resolve({ stdout }));
  });
  expect(stdout).toContain('\n  "topics": [');
  const overview = describe();
  const result = JSON.parse(stdout);
  if (!('topics' in overview)) throw new Error('缺少主题目录');
  expect(result.topics.map((topic: { topic: string }) => topic.topic)).toEqual(overview.topics.map(topic => topic.topic));
  expect(result.topics).toContainEqual(expect.objectContaining({ topic: 'preview', commands: expect.arrayContaining([
    expect.objectContaining({ constraints: expect.arrayContaining([expect.stringContaining('url 和工作台 studioUrl')]) }),
  ]) }));
});

it('ensureStudioClient 只在前端产物缺失或旧于源码时构建，doctor 报告产物状态', async () => {
  const studio = join(root, 'studio');
  const html = join(studio, 'dist', 'client', 'index.html');
  const vite = join(root, 'node_modules', 'vite', 'bin', 'vite.js');
  mkdirSync(dirname(vite), { recursive: true });
  mkdirSync(join(root, 'packages', 'shared', 'src'), { recursive: true });
  mkdirSync(join(studio, 'src', 'client'), { recursive: true });
  writeFileSync(join(root, 'package.json'), '{"engines":{"node":"^24.22.0"}}');
  writeFileSync(vite, `const fs = require('node:fs');
    fs.mkdirSync('dist/client', { recursive: true });
    fs.appendFileSync('dist/client/index.html', process.argv[2]);`);
  expect((await doctor(root, store.root, false)).preview.studioBuilt).toBe(false);
  ensureStudioClient(root);
  expect((await doctor(root, store.root, false)).preview.studioBuilt).toBe(true);
  ensureStudioClient(root);
  expect(readFileSync(html, 'utf8')).toBe('build');
  utimesSync(html, 1, 1);
  ensureStudioClient(root);
  expect(readFileSync(html, 'utf8')).toBe('buildbuild');
});

it('构建缺少公开主站域名时提示 CAIRN_SITE_URL', async () => {
  store.writeJson('site.json', { ...store.site(), url: '' });
  await expect(exportSite(store.root, join(root, 'dist'))).rejects.toThrow('本地验证也可临时设置环境变量 CAIRN_SITE_URL');
});

it('now add 接受 UTF-8 @文件、stdin 和内联 JSON，双语追加可幂等重试', async () => {
  store.writeJson('site.json', { ...store.site(), home: { blocks: [] } });
  const originalSite = readFileSync(store.path('site.json'), 'utf8');
  const original = { id: 'prior', text: { en: 'Before' }, status: 'published' };
  store.writeJson('now.json', [original]);
  const input = { text: { zh: '开了一局', en: 'Started a game' } };
  const inputPath = '近况 输入.json';
  writeFileSync(join(root, inputPath), `\uFEFF${JSON.stringify(input)}`);
  const { data: added } = await cli(['now', 'add', '--input', `@${inputPath}`]);
  expect(added).toMatchObject({ id: expect.any(String), created: true, visible: true, preview: { route: '/#nowSignalRow' } });
  const saved = readFileSync(store.path('now.json'), 'utf8');
  expect(await cli(['now', 'add', '--input', '-'], input)).toMatchObject({ code: 0, data: { id: added.id, created: false } });
  expect(await cli(['now', 'add', '--input', JSON.stringify(input)])).toMatchObject({ code: 0, data: { id: added.id, created: false } });
  expect(readFileSync(store.path('now.json'), 'utf8')).toBe(saved);
  expect(readFileSync(store.path('site.json'), 'utf8')).toBe(originalSite);
  expect(store.get('now', 'index')?.data).toMatchObject([original, { id: added.id, ...input }]);
});

it('游戏批量只改指定记录和字段，返回缺项、冲突及可重试结果', async () => {
  const core = new CairnCore(store.root);
  const games = [{ id: 'peak', title: { en: 'PEAK', zh: '山峰' }, year: 2026, note: { zh: '旧感想', en: 'Before' }, order: 3 },
    { id: 'keep', title: { zh: '保留' }, year: 2025, note: {} }];
  expect((await cli(['games', 'add', '--input', '-'], games)).data.results.map((row: { status: string }) => row.status)).toEqual(['saved', 'saved']);
  const keep = readFileSync(store.path('games/keep.json'), 'utf8');
  const baseRevision = store.get('games', 'peak')!.revision;
  const patch = { id: 'peak', baseRevision, changes: { note: { zh: '新感想' }, featured: true } };
  const { results } = await core.writeGames('update', [
    { id: 'missing', changes: { featured: true } }, patch, { id: 'peak', baseRevision, changes: { year: 2025 } },
    { id: 'peak', changes: { postId: 'missing-article' } }, { id: 'peak', changes: { coverMediaId: 'missing-cover' } },
  ]);
  expect(results.map(row => row.status)).toEqual(['failed', 'saved', 'conflict', 'failed', 'failed']);
  expect((await core.writeGames('update', [patch])).results[0].status).toBe('skipped');
  expect((await core.writeGames('add', [games[0]])).results[0].status).toBe('conflict');
  expect((await core.writeGames('add', [games[1]])).results[0].status).toBe('skipped');
  expect(store.get('games', 'peak')!.data).toMatchObject({ year: 2026, order: 3, featured: true, note: { zh: '新感想', en: 'Before' } });
  expect(readFileSync(store.path('games/keep.json'), 'utf8')).toBe(keep);
  expect(store.get('games', 'missing')).toBeUndefined();
});

it('游戏按游玩日期排序，只能在同组重排，日期可以清空', async () => {
  const core = new CairnCore(store.root);
  const games = [
    { id: 'previous', year: 2025, order: 0 },
    { id: 'year-only', year: 2026, order: 1 },
    { id: 'dated-a', year: 2026, playedAt: '2026-03-03', order: 5 },
    { id: 'dated-b', year: 2026, playedAt: '2026-03-03', order: 5 },
    { id: 'latest', year: 2026, playedAt: '2026-12-16', order: 10, goty: true },
  ];
  const addedGames = await core.writeGames('add', games.map(game => ({ ...game, title: { en: game.id }, note: {}, status: 'published' })));
  expect(addedGames.results.map(item => item.status)).toEqual(games.map(() => 'saved'));
  const ids = () => loadContent(store.root).games.map(game => game.id);
  expect(ids()).toEqual(['latest', 'dated-a', 'dated-b', 'year-only', 'previous']);
  const revision = store.get('games', 'year-only')!.revision;
  await expect(core.reorder('games', ['dated-a', 'year-only'])).rejects.toThrow('只能调整同日或同年未填日期的游戏');
  await core.reorder('games', ['dated-b', 'dated-a']);
  expect(ids()).toEqual(['latest', 'dated-b', 'dated-a', 'year-only', 'previous']);
  expect(store.get('games', 'year-only')!.revision).toBe(revision);
  const update = (changes: Record<string, unknown>) => core.writeGames('update', [{ id: 'previous', changes }]);
  expect((await update({ playedAt: '2026-02-29' })).results[0].status).toBe('failed');
  expect((await update({ playedAt: '2026-07-01', goty: true })).results[0]).toMatchObject({ status: 'conflict', message: expect.stringContaining('已有年度游戏') });
  expect((await update({ playedAt: '2026-07-01' })).results[0].status).toBe('saved');
  expect(store.get('games', 'previous')!.data).toMatchObject({ year: 2026, playedAt: '2026-07-01' });
  expect((await update({ goty: true })).results[0]).toMatchObject({ status: 'conflict', message: expect.stringContaining('已有年度游戏') });
  const added = await core.writeGames('add', [{ id: 'second-award', year: 2026, title: { en: 'Second award' }, note: {}, goty: true }]);
  expect(added.results[0]).toMatchObject({ status: 'conflict', message: expect.stringContaining('已有年度游戏') });
  expect((await update({ year: 2025 })).results[0]).toMatchObject({ status: 'failed', message: expect.stringContaining('年份应与游玩日期一致') });
  expect((await update({ playedAt: null })).results[0].status).toBe('saved');
  expect(store.get('games', 'previous')!.data.year).toBe(2026);
  expect(store.get('games', 'previous')!.data).not.toHaveProperty('playedAt');
});

it('媒体批量导入用 sharp 识别无后缀图片，报告失败并复用已导入媒体', async () => {
  const source = join(root, '封面 文件');
  const missing = join(root, '稍后补齐');
  writeFileSync(source, await picture().png().toBuffer());
  const batch = [source, { path: missing }, { path: source }];
  const path = join(root, '媒体 清单.json');
  writeFileSync(path, JSON.stringify(batch));
  const { data } = await cli(['import-media', '--input', `@${path}`]);
  expect(data.results).toMatchObject([{ index: 0, path: source, status: 'imported', id: expect.any(String) },
    { index: 1, path: missing, status: 'failed' }, { index: 2, path: source, status: 'skipped', id: data.results[0].id }]);
  const original = readFileSync(store.path(`media/${data.results[0].id}.json`), 'utf8');
  writeFileSync(missing, await picture().resize(2, 2).png().toBuffer());
  expect(await new CairnCore(store.root).importMediaBatch([missing])).toMatchObject({ results: [{ status: 'imported' }] });
  expect(readFileSync(store.path(`media/${data.results[0].id}.json`), 'utf8')).toBe(original);
  expect(store.list('media')).toHaveLength(2);
});

it('无扩展名视频使用精准 brand 和 WebM 魔数，HEIC/AVIF 仍走图片处理', async () => {
  const ftyp = (brand: string) => Buffer.concat([Buffer.from([0, 0, 0, 16]), Buffer.from(`ftyp${brand}`), Buffer.alloc(4)]);
  for (const brand of ['isom', 'mp41', 'mp42', 'M4V ']) expect(videoExtension('video', ftyp(brand))).toBe('.mp4');
  expect(videoExtension('video', ftyp('qt  '))).toBe('.mov');
  expect(videoExtension('video', Buffer.from([0x1a, 0x45, 0xdf, 0xa3]))).toBe('.webm');
  for (const brand of ['heic', 'heix', 'avif', 'mif1', 'isom'.toUpperCase()]) expect(videoExtension('image', ftyp(brand))).toBeUndefined();
  const library = new MediaLibrary(store, false);
  await expect(library.prepareImport(ftyp('isom'), 'video')).rejects.toThrow('FFmpeg');
  const avif = await picture().avif().toBuffer();
  expect((await library.prepareImport(avif, 'cover'))().data.kind).toBe('image');
});

it.each([false, true])('选稿封面在工作台连接=%s 时随稿导入并反馈缺失、同名和越界', async connected => {
  const source = join(root, '旧稿 目录');
  const files = {
    '文稿/匹配.md': '---\ncover: "[[封面 图片]]"\n---\n\n![[封面 图片]]',
    '文稿/缺图.md': '---\ncover: missing.jpg\n---\n没有可用封面',
    '文稿/同名.md': '---\ncover: duplicate.png\n---\n同名封面',
    '文稿/越界.md': '---\ncover: ../../outside.jpg\n---\n越界封面',
    '文稿/外链.md': '---\ncover: https://example.test/cover.jpg\n---\n保留外链',
    '文稿/专题/来源优先.md': '---\ncover: ../../assets/photo.png\n---\n使用原稿图片',
    '文稿/站内.md': '---\ncover: /assets/photo.png\n---\n复用站内图片',
    '未选.md': '---\ncover: 附件/未选.png\n---\n未选正文',
  };
  const png = await picture().png().toBuffer();
  const different = await sharp({ create: { width: 2, height: 2, channels: 3, background: '#704255' } }).png().toBuffer();
  writeFileSync(store.path('assets/photo.png'), different);
  for (const [name, contents] of [...Object.entries(files), ...['附件/封面 图片', '附件/未选.png', '一/duplicate.png', '二/duplicate.png', 'assets/photo.png'].map(name => [name, png] as const)]) {
    mkdirSync(dirname(join(source, name)), { recursive: true });
    writeFileSync(join(source, name), contents);
  }
  const app = connected ? await createApp({ directory: store.root, ffmpeg: false, localOwner: 'studio' }) : undefined;
  try {
    await app?.listen({ host: '127.0.0.1', port: 0 });
    const rows = Object.keys(files).filter(path => path !== '未选.md').map((path, index) => ({
      path: path.replaceAll('/', '\\'), category: 'essay', slug: `article-${index}`,
    }));
    const args = [connected ? 'import-notes' : 'import', '--source', source, '--input', '-'];
    const { data: scan } = await cli(args, { rows });
    expect(scan.applied).toBe(false);
    for (const [name, state] of [['匹配', 'matched'], ['缺图', 'missing'], ['同名', 'ambiguous'], ['越界', 'outside']]) {
      expect(scan.rows.find((row: { path: string }) => row.path === `文稿/${name}.md`).images)
        .toContainEqual(expect.objectContaining({ cover: true, state }));
    }
    expect(scan.rows.find((row: { path: string }) => row.path === '文稿/专题/来源优先.md').images)
      .toContainEqual(expect.objectContaining({ cover: true, state: 'matched' }));
    expect(store.list('articles')).toHaveLength(0);
    expect(store.list('media')).toHaveLength(0);
    const { data: applied } = await cli([...args, '--apply'], { rows });
    expect(applied.results.map((row: { warnings?: string[] }) => row.warnings?.[0])).toEqual([
      undefined, expect.stringContaining('找不到图片'), expect.stringContaining('同名'), expect.stringContaining('超出来源目录'),
      undefined, undefined, undefined,
    ]);
    const article = store.get('articles', 'article-0')!;
    expect(article.data.cover).toMatch(/^\.\.\/\.\.\/assets\/media-.*\.webp$/);
    expect(article.body?.zh).toContain(article.data.cover);
    expect(store.get('articles', 'article-4')!.data.cover).toBe('https://example.test/cover.jpg');
    expect(store.get('articles', 'article-5')!.data.cover).toBe(article.data.cover);
    expect(store.get('articles', 'article-6')!.data.cover).toBe('../../assets/photo.png');
    expect(store.list('articles')).toHaveLength(7);
    expect(store.list('media')).toHaveLength(1);
  } finally { await app?.close(); }
});

it.each([false, true])('CLI 确认清单用逐稿版本发现改动，连接工作台=%s', async connected => {
  const source = join(root, '旧稿');
  mkdirSync(source);
  const cover = join(source, 'cover.png');
  writeFileSync(cover, await picture().png().toBuffer());
  const note = '---\ncategory: essay\n---\n';
  writeFileSync(join(source, '原稿.md'), `${note}旧正文`);
  writeFileSync(join(source, '封面.md'), '---\ncategory: essay\ncover: cover.png\n---\n封面原稿');
  writeFileSync(join(source, '保留.md'), `${note}保留原稿\n\n[[原稿]]`);
  writeFileSync(join(source, '移除.md'), `${note}移除原稿`);
  const app = connected ? await createApp({ directory: store.root, ffmpeg: false, localOwner: 'studio' }) : undefined;
  try {
    await app?.listen({ host: '127.0.0.1', port: 0 });
    const args = ['import', '--source', source, '--input', '-'];
    const { data: scan } = await cli(args, { paths: ['原稿.md', '封面.md', '保留.md', '移除.md'] });
    expect(scan.rows).toHaveLength(4);
    expect(scan.rows.every((row: { revision: string }) => /^[a-f0-9]{64}$/.test(row.revision))).toBe(true);
    writeFileSync(join(source, '原稿.md'), `${note}新正文`);
    writeFileSync(cover, await picture().resize(2, 2).png().toBuffer());
    rmSync(join(source, '移除.md'));
    writeFileSync(join(root, 'scan.json'), JSON.stringify(scan));
    const { data: applied } = await cli(['import', '--source', source, '--input', '@scan.json', '--apply']);
    const byPath = Object.fromEntries(applied.results.map((row: { path: string; error?: string }) => [row.path, row.error]));
    expect(byPath).toEqual({
      '原稿.md': '原稿、附件或目标站点已变化，请重新扫描',
      '封面.md': '原稿、附件或目标站点已变化，请重新扫描',
      '保留.md': undefined, '移除.md': '原稿已移除，请重新扫描',
    });
    expect(store.list('articles')).toHaveLength(1);
    expect(store.list('articles')[0].body?.zh).not.toContain('/writing/');
    expect(store.list('media')).toHaveLength(0);
  } finally { await app?.close(); }
});

it.each([false, true])('确认扫描后改变目标站点的导入设置会按稿报告冲突，连接工作台=%s', async connected => {
  const source = join(root, '旧稿');
  mkdirSync(source);
  writeFileSync(join(source, '稿件.md'), '---\ncategory: essay\n---\n正文');
  const app = connected ? await createApp({ directory: store.root, ffmpeg: false, localOwner: 'studio' }) : undefined;
  try {
    await app?.listen({ host: '127.0.0.1', port: 0 });
    const args = ['import', '--source', source, '--input'];
    const { data: scan } = await cli([...args, '-'], { paths: ['稿件.md'] });
    writeFileSync(join(root, 'scan.json'), JSON.stringify(scan));
    store.writeJson('site.json', { ...store.site(), bilingual: false });
    expect(await cli([...args, '@scan.json', '--apply'])).toMatchObject({ code: 0, data: {
      results: [{ path: '稿件.md', error: '原稿、附件或目标站点已变化，请重新扫描' }],
    } });
    expect(store.list('articles')).toHaveLength(0);
  } finally { await app?.close(); }
});

it('选稿后修改所依赖的封面会返回冲突', async () => {
  const source = join(root, '旧稿');
  mkdirSync(source);
  const cover = join(source, 'cover.png');
  writeFileSync(cover, await picture().png().toBuffer());
  writeFileSync(join(source, '稿件.md'), '---\ncover: cover.png\ncategory: essay\n---\n正文');
  const core = new CairnCore(store.root);
  const { id } = core.scanNotes({}, undefined, source);
  writeFileSync(cover, '已修改');
  expect(await core.applyNotes({ id, rows: [{ path: '稿件.md' }] })).toMatchObject([{ error: expect.stringContaining('附件「cover.png」已修改') }]);
  expect(store.list('articles')).toHaveLength(0);
});

it('发布摘要截掉 221 项中间的普通变化并完整保留异常，--full 保留全部明细', async () => {
  const changes = Array.from({ length: 221 }, (_, index) => ({ key: `assets/${index}.jpg`, label: String(index), action: 'add' as const }));
  const plan = { changes, defaultUrl: true, contentDigest: 'digest', issues: ['首条异常', '末条异常'], r2PendingMediaIds: [] };
  const compact = summarizePublishPlan(plan);
  expect(compact).toMatchObject({ summary: { add: 221, update: 0, remove: 0 }, omitted: 209, issues: plan.issues });
  expect(compact.changes).toEqual([...changes.slice(0, 8), ...changes.slice(-4)]);
  const publish = vi.spyOn(CairnCore.prototype, 'publishPlan').mockReturnValue(plan);
  const output = vi.spyOn(console, 'log').mockImplementation(() => {});
  try {
    const args = ['publish', 'plan', '--json', '--dir', store.root];
    await runCli(args);
    expect(JSON.parse(output.mock.lastCall![0])).toEqual(compact);
    await runCli([...args, '--full']);
    expect(JSON.parse(output.mock.lastCall![0])).toEqual(plan);
    expect(plan.changes).toHaveLength(221);
  } finally { output.mockRestore(); publish.mockRestore(); }
});

it('publish run 从管道读取目标，且只接受独立终端确认', async () => {
  const target = { accountId: 'a'.repeat(32), worker: 'cairn' };
  const plan = { target, defaultUrl: true, contentDigest: 'digest', changes: [], issues: [], r2PendingMediaIds: [] };
  const prepare = vi.spyOn(CairnCore.prototype, 'preparePublish')
    .mockResolvedValue({ ...plan, verification: { state: 'replace', confirmation: 'checked' } });
  const id = '00000000-0000-4000-8000-000000000001';
  const publish = vi.spyOn(CairnCore.prototype, 'publish').mockResolvedValue({ id, url: 'https://example.test', versionId: 'mock' });
  const planSpy = vi.spyOn(CairnCore.prototype, 'publishPlan').mockReturnValue(plan);
  const stdout = vi.spyOn(console, 'log').mockImplementation(() => {});
  const stderrLog = vi.spyOn(console, 'error').mockImplementation(() => {});
  const stderrWrite = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
  const stdin = vi.spyOn(process, 'stdin', 'get');
  const realFs = await vi.importActual<typeof fs>('node:fs');
  const realTty = await vi.importActual<typeof tty>('node:tty');
  const open = vi.spyOn(fs, 'openSync');
  const terminalPath = process.platform === 'win32' ? 'CONIN$' : '/dev/tty';
  let hasTerminal = false;
  open.mockImplementation((path, flags, mode) => {
    if (path !== terminalPath) return realFs.openSync(path, flags, mode);
    if (hasTerminal) return 100;
    throw new Error('无控制终端');
  });
  const isTty = vi.spyOn(tty, 'isatty').mockReturnValue(true);
  const terminal = vi.spyOn(tty, 'ReadStream');
  const exitCode = process.exitCode;
  const run = async () => {
    process.exitCode = undefined;
    stdin.mockReturnValue(Readable.from([JSON.stringify(target)]) as NodeJS.ReadStream & { fd: 0 });
    await runCli(['publish', 'run', '--input', '-', '--dir', store.root, '--json']);
    return JSON.parse(stdout.mock.lastCall![0]);
  };
  try {
    expect(await run()).toMatchObject({ error: { code: 403 } });
    expect(prepare).not.toHaveBeenCalled();
    hasTerminal = true;
    terminal.mockImplementation(function () { return Readable.from(['y\n']) as unknown as tty.ReadStream; });
    expect(await run()).toMatchObject({ error: { message: '已取消发布' } });
    expect(publish).not.toHaveBeenCalled();
    terminal.mockImplementation(function () { return Readable.from(['cairn\n']) as unknown as tty.ReadStream; });
    expect(await run()).toMatchObject({ id });
    expect(prepare).toHaveBeenCalledWith(target);
    expect(publish).toHaveBeenCalledExactlyOnceWith({ ...target, expectedDigest: 'digest', expectedConfirmation: 'checked', confirmOverwrite: true });
  } finally {
    process.exitCode = exitCode;
    open.mockImplementation(realFs.openSync);
    isTty.mockImplementation(realTty.isatty);
    terminal.mockImplementation(realTty.ReadStream);
    prepare.mockRestore(); publish.mockRestore(); planSpy.mockRestore(); stdout.mockRestore(); stderrLog.mockRestore(); stderrWrite.mockRestore(); stdin.mockRestore();
  }
});

it('preview --stop 保留停止结果，并结构化输出 shutdown 的 403 和 503', async () => {
  let status = 403;
  const server = createServer((request, response) => {
    const shutdown = request.url === '/api/shutdown';
    response.writeHead(shutdown ? status : 200, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify(shutdown ? { message: '工作台正在关闭' } :
      request.url === '/api/connection' ? { id: hash(store.root) } : { stopped: true }));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('测试服务未监听端口');
    mkdirSync(dirname(connectionFile(store)), { recursive: true });
    writeFileSync(connectionFile(store), JSON.stringify({ port: address.port, pid: process.pid, owner: 'cli', token: 'a'.repeat(64) }));
    for (status of [403, 503]) {
      expect(await cli(['preview', '--stop'])).toEqual({ code: 1, data: { stopped: true, shutdown: null, error: { code: status, message: '工作台正在关闭' } } });
    }
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close(error => error ? reject(error) : resolve());
      server.closeAllConnections();
    });
  }
});
