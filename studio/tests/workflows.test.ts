import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { contrast, exampleContentDirectory, loadContent, siteAuthor, siteSchema, validateTheme } from '@cairn/shared';
import { checkAssetSizes, dryRunCandidate } from '../src/server/candidate.ts';
import { edit, readField } from '../src/server/edits.ts';
import { writeJson } from '../src/server/fs-utils.ts';
import { sharedWriting } from '../src/server/shared-writing.ts';
import { ContentStore } from '../src/server/store.ts';
import { colorsFromHero } from '../src/server/theme-colors.ts';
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
    url: 'https://test.example', revision: '', paths: [], routes: ['/'], media: [], localMedia: {}, program: 'fixture', scope: 'full' });
  await expect(dryRunCandidate(store, id, async summary => { expect(summary.id).toBe(id); return false; })).rejects.toThrow(/完整 ID/);
});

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
    writeFileSync(join(imageFolder, '雨巷 有雨.jpg'), readFileSync(join(exampleContentDirectory, 'assets/alley.jpg')));
    writeFileSync(file, `${header}Obsidian 初稿\n\n${image}\n`);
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
    expect(shared.read('京都 雨夜.md').frontmatter).toBe(header);
    const result = await shared.project({ source: '京都 雨夜.md', articleId: 'quiet-web-reading', locale: 'zh' }, new ContentStore(target));
    const content = loadContent(target);
    expect(content.articles.find(article => article.id === 'quiet-web-reading')?.body.zh).toContain(`![雨巷](media:${result.media[0]}`);
    expect(content.media.find(item => item.id === result.media[0])).toHaveProperty('file', `${result.media[0]}.jpg`);
    expect(result.body).not.toContain('private_fields');
    expect(result.body).toContain('Obsidian 又写了一行。');
  });
});
