import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { repositoryRoot } from '@cairn/shared/node';
import sharp from 'sharp';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createApp } from '../src/server/app.ts';
import { runCli } from '../src/server/cli.ts';
import { connectionFile } from '../src/server/connection.ts';
import { CairnCore } from '../src/server/core.ts';
import { describe } from '../src/server/describe.ts';
import { hash } from '../src/server/fs-utils.ts';
import { MediaLibrary, videoExtension } from '../src/server/media.ts';
import { gameAddInput, gameUpdateInput, importSelection, mediaBatchItem, nowAddInput } from '../src/server/operation-inputs.ts';
import { summarizePublishPlan } from '../src/server/publish.ts';
import { ContentStore } from '../src/server/store.ts';
import { initializeWorkspace } from '../src/server/workspace.ts';

let root: string;
let store: ContentStore;
const picture = () => sharp({ create: { width: 4, height: 3, channels: 3, background: '#427055' } });
const entry = join(repositoryRoot, 'studio', 'start.ts');

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'cairn-agent-中文 空格-')));
  store = new ContentStore(initializeWorkspace({ directory: join(root, '站点'), site: { name: '松间', url: 'https://example.test', bilingual: true } }));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function cli(args: string[], stdin?: unknown, nodeOptions: string[] = []) {
  return new Promise<{ code: number | string; data: any }>((resolve, reject) => {
    const child = execFile(process.execPath, [...nodeOptions, entry, ...args, '--dir', store.root, '--json'], { cwd: root, windowsHide: true },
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
    preview: { available: expect.any(Boolean), engineBuilt: expect.any(Boolean) },
    build: { publicUrlConfigured: true }, video: { ffmpeg: expect.any(Boolean) },
  } });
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
  expect(gameAddInput.parse(add[0]).status).toBe('published');
  expect(gameUpdateInput.parse(update[0]).changes).toHaveProperty('note.zh');
  for (const example of examples('import')) expect(importSelection.safeParse(example).success).toBe(true);
  for (const example of examples('import-media')[0] as unknown[]) expect(mediaBatchItem.safeParse(example).success).toBe(true);
  expect(nowAddInput.parse(examples('now')[0]).text.en).toBeTruthy();
});

it('now add 接受 UTF-8 @文件、stdin 和内联 JSON，双语追加可幂等重试', async () => {
  store.writeJson('site.json', { ...store.site(), home: { mode: 'manual', showNow: false, blocks: [] } });
  const originalSite = readFileSync(store.path('site.json'), 'utf8');
  const original = { id: 'prior', text: { en: 'Before' }, status: 'published' };
  store.writeJson('now.json', [original]);
  const input = { text: { zh: '开了一局', en: 'Started a game' } };
  const inputPath = '近况 输入.json';
  writeFileSync(join(root, inputPath), `\uFEFF${JSON.stringify(input)}`);
  const { data: added } = await cli(['now', 'add', '--input', `@${inputPath}`]);
  expect(added).toMatchObject({ id: expect.any(String), created: true, visible: false, preview: { route: '/#nowSignalRow' } });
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
    '未选.md': '---\ncover: 附件/未选.png\n---\n未选正文',
  };
  const png = await picture().png().toBuffer();
  for (const [name, contents] of [...Object.entries(files), ...['附件/封面 图片', '附件/未选.png', '一/duplicate.png', '二/duplicate.png'].map(name => [name, png] as const)]) {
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
    expect(store.list('articles')).toHaveLength(0);
    expect(store.list('media')).toHaveLength(0);
    const { data: applied } = await cli([...args, '--apply'], { rows });
    expect(applied.results.map((row: { warnings?: string[] }) => row.warnings?.[0])).toEqual([
      undefined, expect.stringContaining('找不到图片'), expect.stringContaining('同名'), expect.stringContaining('超出来源目录'), undefined,
    ]);
    const article = store.get('articles', 'article-0')!;
    expect(article.data.cover).toMatch(/^\.\.\/\.\.\/assets\/media-.*\.webp$/);
    expect(article.body?.zh).toContain(article.data.cover);
    expect(store.get('articles', 'article-4')!.data.cover).toBe('https://example.test/cover.jpg');
    expect(store.list('articles')).toHaveLength(5);
    expect(store.list('media')).toHaveLength(1);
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
  const plan = { changes, defaultUrl: true, contentDigest: 'digest', issues: ['首条异常', '末条异常'] };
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
  } finally { await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())); }
});
