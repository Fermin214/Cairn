import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { contrast, exampleContentDirectory, loadContent, siteAuthor, siteSchema, validateTheme } from '@cairn/shared';
import { applyCandidate, CandidatePreview, checkAssetSizes, prepareCandidate } from '../src/server/candidate.ts';
import { backupFiles, restoreBackup } from '../src/server/backup.ts';
import { edit, readField } from '../src/server/edits.ts';
import { readJson, writeJson } from '../src/server/fs-utils.ts';
import { sharedWriting } from '../src/server/shared-writing.ts';
import { publicationChanges, publicationStatus, snapshot } from '../src/server/publication-state.ts';
import { ContentStore } from '../src/server/store.ts';
import { colorsFromHero } from '../src/server/theme-colors.ts';
import { saveSettings } from '../src/server/local-settings.ts';
import { appearance, restoreAppearance, saveAppearance, themeHistory } from '../src/server/theme-history.ts';
import type { r2Client } from '../src/server/media.ts';
import { initializeWorkspace } from '../src/server/workspace.ts';
import type { WritingRoot } from '../src/server/shared-writing.ts';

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

it('applies only selected differences and keeps a subsequent manual edit on undo', () => {
  initializeWorkspace({ directory: root, site: { name: '松间', bilingual: true, url: '' } });
  const store = new ContentStore(root);
  const author = { kind: 'site', field: 'author', locale: 'zh' } as const;
  const greeting = { kind: 'site', field: 'greeting', locale: 'zh' } as const;
  const input = { session: 'local', changes: [{ ...readField(store, author), value: '松与石' }, { ...readField(store, greeting), value: '欢迎' }] };
  const proposal = edit(store, { action: 'propose', input }) as { id: string };
  expect(() => edit(store, { action: 'apply', id: proposal.id, session: 'another' })).toThrow(/会话/);
  const first = edit(store, { action: 'apply', id: proposal.id, session: 'local', indexes: [0] }) as { id: string };
  expect(readField(store, author).value).toBe('松与石');
  expect(readField(store, greeting).value).toBe('');
  const final = edit(store, { action: 'apply', id: proposal.id, session: 'local' }) as { id: string };
  store.save('site', 'index', { data: { ...store.site(), author: { zh: '手动改过' } } });
  expect(edit(store, { action: 'undo', id: first.id })).toMatchObject({ reverted: [], kept: [author] });
  expect(edit(store, { action: 'undo', id: final.id })).toMatchObject({ reverted: [greeting] });
  expect(readField(store, greeting).value).toBe('');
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
    run.mockImplementationOnce(async () => {
      store.save('articles', b.key, { data: b.data, body: { zh: '乙部署时继续编辑' } });
      return { stdout: `Current Version ID: ${versionId}\nDeploy complete` };
    });
    await applyCandidate(store, second.id, false, async () => true, run, r2);
    expect(upload).toHaveBeenCalledTimes(1);
    expect(store.get('media', media)?.data).toMatchObject({ status: 'published', url: expect.stringContaining('https://media.example/') });
    expect(store.get('media', 'private-image')?.data.status).toBe('draft');
    const online = snapshot(store, accountId, worker)!.store;
    expect(online.get('articles', b.key)?.body?.zh).toContain('乙完成');
    expect(store.get('articles', b.key)?.body?.zh).toBe('乙部署时继续编辑');
    expect(publicationChanges(store, online).map(change => change.id)).toEqual(expect.arrayContaining([a.key, b.key, 'article-c']));
  } finally { await visitor.stop(); }
}, 60_000);

it('omits a link to an unselected draft in the visitor candidate and keeps the working copy', async () => {
  const store = new ContentStore(initializeWorkspace({ directory: root, site: { name: '松间', bilingual: false, url: 'https://test.example' } }));
  store.save('articles', 'draft-post', { data: { id: 'draft-post', slug: 'draft-post', category: store.site().articleCategories[0].id,
    title: { zh: '草稿标题' }, date: '2026-12-12', status: 'draft' } });
  store.save('now', 'index', { data: [{ id: 'now-1', postId: 'draft-post', text: { zh: '近况正文' } }] });
  store.save('site', 'index', { data: { ...store.site(), umami: { mode: 'cloud', websiteId: '19cf36aa-4536-4afb-8947-84498b449a26' }, artalk: { server: 'https://comments.example' } } });
  const visitor = new CandidatePreview();
  try {
    const candidate = await prepareCandidate(store, visitor, { worker: 'test-site', select: [] });
    expect(candidate.omittedNowLinks).toEqual([{ nowId: 'now-1', postId: 'draft-post' }]);
    const now = readJson(store.path(`.cairn/candidates/${candidate.id}/input/now.json`)) as { postId?: string }[];
    expect(now[0]).not.toHaveProperty('postId');
    expect(store.get('now', 'index')!.data[0].postId).toBe('draft-post');
    const response = await fetch(candidate.preview);
    const html = await response.text();
    expect(response.headers.get('content-security-policy')).toContain("connect-src 'self'");
    expect(html).not.toMatch(/data-website-id|artalk-section/);
    const dist = store.path(`.cairn/candidates/${candidate.id}/dist`);
    expect(readFileSync(join(dist, 'index.html'), 'utf8')).toContain('cloud.umami.is');
    const about = await fetch(new URL('/about/', candidate.preview)).then(response => response.text());
    expect(about).not.toContain('artalk-section');
    expect(html).toContain('近况正文');
    expect(html).not.toContain('draft-post');
  } finally { await visitor.stop(); }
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

it('keeps ten appearance operations and restores only the chosen group', () => {
  const store = new ContentStore(root);
  for (let i = 0; i < 12; i++) saveAppearance(store, { theme: { version: 1, customCss: false }, css: `.home { padding: ${i}px; }` });
  expect(themeHistory(store)).toHaveLength(10);
  const last = appearance(store);
  saveAppearance(store, last);
  expect(themeHistory(store)[0].css).toContain('10px');
  restoreAppearance(store, 0, 'colors');
  expect(appearance(store)).toEqual(last);
  restoreAppearance(store, 0, 'css');
  expect(appearance(store).css).toContain('10px');
  restoreAppearance(store, undefined, 'all');
  expect(appearance(store)).toEqual({ theme: { version: 1 }, css: '' });
});

describe('shared Markdown', () => {
  it.each(['vault', 'site'] as const)('alternates external and Cairn saves in a %s source', async kind => {
    const directory = join(root, '共享站点');
    const target = join(root, '构建输入');
    cpSync(exampleContentDirectory, target, { recursive: true });
    const writingFolder = join(directory, kind === 'vault' ? '个人笔记/网站' : 'writing');
    const imageFolder = join(writingFolder, '图片');
    mkdirSync(imageFolder, { recursive: true });
    const file = join(writingFolder, '京都 雨夜.md');
    const header = '---\r\ntitle: 京都雨夜\r\nprivate_fields:\r\n  - id: [1, 2]\r\n    label: 保留原样 # 实体注释\r\n---\r\n';
    const image = '![雨巷](<图片/雨巷 有雨.jpg> "夜色")';
    const embeds = '副本 ![[图片/雨巷 有雨.jpg|巷口]] 与 ![[雨巷 有雨.jpg]]，例子 `![[无图.jpg]]`。';
    writeFileSync(join(imageFolder, '雨巷 有雨.jpg'), readFileSync(join(exampleContentDirectory, 'assets/alley.jpg')));
    writeFileSync(file, `${header}Obsidian 初稿\n\n${image}\n\n${embeds}\n`);
    const source: WritingRoot = kind === 'vault' ? { kind, vault: directory, subdirectory: '个人笔记/网站' } : { kind, directory };
    const shared = sharedWriting(source);
    const draft = shared.read('京都 雨夜.md');
    shared.save('京都 雨夜.md', draft.revision, `${draft.markdownText}\nCairn 继续写。\n`);
    expect(readFileSync(file, 'utf8')).toContain(`${header}Obsidian 初稿`);
    writeFileSync(file, readFileSync(file, 'utf8') + '\nObsidian 又写了一行。\n');
    expect(() => shared.save('京都 雨夜.md', draft.revision, '旧稿')).toThrow(/另一端保存/);
    const reread = shared.read('京都 雨夜.md');
    shared.save('京都 雨夜.md', reread.revision, `${reread.markdownText}\nCairn 定稿。\n`);
    expect(readFileSync(file, 'utf8')).toContain(image);
    expect(readFileSync(file, 'utf8')).toContain(embeds);
    expect(shared.read('京都 雨夜.md').frontmatter).toBe(header);
    const result = await shared.project({ source: '京都 雨夜.md', articleId: 'quiet-web-reading', locale: 'zh' }, new ContentStore(target));
    const content = loadContent(target);
    expect(content.articles.find(article => article.id === 'quiet-web-reading')?.body.zh).toContain(`![雨巷](media:${result.media[0]}`);
    expect(content.media.find(item => item.id === result.media[0])).toHaveProperty('file', `${result.media[0]}.jpg`);
    expect(result.body).not.toContain('private_fields');
    expect(result.body).toContain('Obsidian 又写了一行。');
    expect(result.body).toContain(`副本 ![巷口](media:${result.media[0]}) 与 ![](media:${result.media[0]})`);
    expect(result.body).toContain('`![[无图.jpg]]`');
    writeFileSync(join(directory, '私有图片.jpg'), readFileSync(join(imageFolder, '雨巷 有雨.jpg')));
    writeFileSync(file, `${header}![[${kind === 'vault' ? '../../' : '../'}私有图片.jpg]]`);
    await expect(shared.project({ source: '京都 雨夜.md', articleId: 'quiet-web-reading', locale: 'zh' }, new ContentStore(target)))
      .rejects.toThrow(/图片超出写作及附件目录/);
  });
});

it('restores a working draft, staged media and the prior deployment as an unverified baseline', () => {
  const backup = new ContentStore(join(root, 'backup'));
  const target = new ContentStore(join(root, '恢复 站点'));
  cpSync(exampleContentDirectory, backup.root, { recursive: true });
  cpSync(exampleContentDirectory, backup.path('public-baseline'), { recursive: true });
  const draft = backup.get('articles', 'quiet-web-reading')!;
  backup.save('articles', draft.key, { data: { ...draft.data, status: 'draft' }, body: { zh: '恢复后继续写 ![图](media:pine)' } });
  const pine = backup.get('media', 'pine')!.data;
  if (!('file' in pine)) throw new Error('fixture requires a local image');
  backup.save('media', 'pine', { data: { ...pine, status: 'draft' } });
  mkdirSync(backup.path('.cairn/media-staging'), { recursive: true });
  cpSync(backup.path(`assets/${pine.file}`), backup.path(`.cairn/media-staging/${pine.file}`));
  const receipt = { id: '19cf36aa-4536-4afb-8947-84498b449a26', accountId: '0123456789abcdef'.repeat(2), worker: 'test-site',
    url: backup.site().url, versionId: 'online', program: 'fixture', time: '2026-12-12T00:00:00Z', routes: ['/'], media: ['pine'] };
  writeJson(backup.path('cairn-backup.json'), { version: 1, receipt });
  expect(backupFiles(backup)).toContain(`.cairn/media-staging/${pine.file}`);
  restoreBackup(target, backup.root);
  expect(target.get('articles', draft.key)?.body?.zh).toContain('恢复后继续写');
  expect(readFileSync(target.path(`.cairn/media-staging/${pine.file}`)).length).toBeGreaterThan(0);
  expect(publicationStatus(target)).toMatchObject({ state: 'unverified', last: { receipt } });
});
