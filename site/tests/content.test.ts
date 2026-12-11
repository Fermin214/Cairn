import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { articleSchema, contentDirectory, loadContent, nowSchema, resolveTranslation, signalParts, siteSchema, socialIcons } from '@cairn/shared';

const demo = contentDirectory(join('examples', 'content'));
let fixture: string | undefined;

function write(path: string[], value: unknown) {
  const file = join(fixture!, ...path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(value));
}

function blankSite() {
  fixture = mkdtempSync(join(tmpdir(), 'cairn-content-'));
  cpSync(join(demo, 'site.json'), join(fixture, 'site.json'));
  const site = JSON.parse(readFileSync(join(fixture, 'site.json'), 'utf8'));
  delete site.avatarMediaId;
  delete site.heroMediaId;
  write(['site.json'], site);
  return fixture;
}

afterEach(() => {
  if (fixture) rmSync(fixture, { recursive: true, force: true });
  fixture = undefined;
});

describe('public content', () => {
  it('loads the bilingual demo and rejects malformed article metadata', () => {
    const content = loadContent(demo);
    expect(content.sections).toEqual({ writing: true, games: true, gallery: true, notes: true, projects: true, about: true });
    expect(content.articles.every(article => article.body.zh && article.body.en)).toBe(true);
    expect(articleSchema.safeParse({ ...content.articles[0], date: '2026-02-31' }).success).toBe(false);
  });

  it('reads legacy game and now markers while dropping unused metadata and references', () => {
    const directory = blankSite();
    const site = loadContent(directory).site;
    write(['site.json'], { ...site, bilingual: false, signatureMediaId: 'missing' });
    const game = { title: { zh: '游戏' }, note: { zh: '短评' }, year: 2026, genre: {}, developer: '工作室' };
    for (const [id, state] of Object.entries({
      'game-a': { tier: 'playing' }, 'game-b': { tier: 'fond' }, 'game-c': { tier: 'playing', playing: false },
    })) write(['games', `${id}.json`], { id, ...game, ...state });
    write(['now.json'], [
      { id: 'a', kind: 'game', prefix: { zh: '最近玩', en: 'Lately playing' }, title: { zh: '《游戏》', en: 'Game' }, suffix: { zh: '的续作', en: 'again' } },
      { id: 'b', kind: 'book', title: { zh: '读' } },
      { id: 'c', kind: 'game', active: false, text: { zh: '新版《近况》' } },
    ]);
    write(['articles', 'example', 'meta.json'], {
      id: 'example', slug: 'example', category: 'essay', date: '2026-12-10', title: { zh: '示例' },
      description: { zh: '简介' }, gameId: 'missing',
    });
    writeFileSync(join(directory, 'articles', 'example', 'zh.md'), '正文');
    const loaded = loadContent(directory);
    expect(loaded.site.bilingual).toBe(false);
    expect(loaded.site).not.toHaveProperty('signatureMediaId');
    for (const game of loaded.games) for (const key of ['playing', 'tier', 'genre', 'developer']) expect(game).not.toHaveProperty(key);
    expect(loaded.now.map(({ active }) => active)).toEqual([true, false, false]);
    expect(loaded.now[0].text).toEqual({ zh: '最近玩《游戏》的续作', en: 'Lately playing **Game** again' });
    expect(loaded.now[2].text.zh).toBe('新版《近况》');
    expect(loaded.now[0]).not.toHaveProperty('title');
    expect(loaded.now[0]).not.toHaveProperty('kind');
    expect(loaded.articles[0]).not.toHaveProperty('gameId');
  });

  it('reads single-sentence now items and highlights marked passages without rewriting the sentence', () => {
    const input = [{ id: 'now', active: true, text: { zh: '读《山川》再听**松风**', en: 'Read **Mountains**' }, status: 'draft' }];
    expect(nowSchema.parse(input)).toEqual(input);
    expect(signalParts(input[0].text.zh)).toEqual([
      { text: '读', emphasis: false }, { text: '《山川》', emphasis: true },
      { text: '再听', emphasis: false }, { text: '松风', emphasis: true }, { text: '', emphasis: false },
    ]);
  });

  it.each([
    ['postId', { id: 'game', kind: 'game', title: { en: 'Game' }, postId: 'missing' }],
    ['gameId', { id: 'game', kind: 'game', title: { en: 'Game' }, gameId: 'missing' }],
  ])('reports a missing %s', (key, item) => {
    const directory = blankSite();
    write(['now.json'], [item]);
    expect(() => loadContent(directory)).toThrow(`now/game: ${key} "missing"`);
  });

  it('reports missing nested media references', () => {
    const directory = blankSite();
    write(['notes', 'note.json'], { id: 'note', date: '2026-12-10', text: { zh: '雨' }, image: { mediaId: 'missing', title: { zh: '雨' } } });
    expect(() => loadContent(directory)).toThrow('notes/note: mediaId "missing"');
  });

  it('filters drafts and hides optional sections that have no published content', () => {
    const directory = blankSite();
    write(['notes', 'draft.json'], { id: 'draft', date: '2026-12-10', status: 'draft', text: { en: 'Draft' } });
    write(['articles', 'draft', 'meta.json'], {
      id: 'draft', slug: 'draft', category: 'essay', date: '2026-12-10', status: 'draft', title: { en: 'Draft' }, description: { en: 'Draft' },
    });
    const content = loadContent(directory);
    expect(content.sections).toEqual({ writing: true, games: true, gallery: true, notes: false, projects: false, about: false });
    expect(content.articles).toEqual([]);
    expect(content.notes).toEqual([]);
    expect(content.projects).toEqual({});
  });

  it('loads all preview draft types and skips draft media whose local file is missing', () => {
    const directory = blankSite();
    const demoContent = loadContent(demo);
    const image = { kind: 'image', width: 32, height: 20, status: 'draft' };
    write(['media', 'draft-photo.json'], { ...image, id: 'draft-photo', file: 'draft.webp' });
    write(['media', 'missing.json'], { ...image, id: 'missing', file: 'missing.webp' });
    mkdirSync(join(directory, '.cairn', 'media-staging'), { recursive: true });
    writeFileSync(join(directory, '.cairn', 'media-staging', 'draft.webp'), 'draft bytes');
    write(['gallery', 'draft-gallery', 'meta.json'], { id: 'draft-gallery', slug: 'draft-gallery', category: 'photo', status: 'draft', title: {} });
    writeFileSync(join(directory, 'gallery/draft-gallery/zh.md'), '![照片](media:draft-photo)\n\n![缺图](media:missing)');
    const { coverMediaId: _cover, postId: _post, ...game } = demoContent.games[0];
    write(['games', 'draft-game.json'], { ...game, status: 'draft' });
    write(['now.json'], [{ id: 'draft-now', text: { zh: '草稿近况' }, status: 'draft' }]);
    write(['notes', 'draft-note.json'], { id: 'draft-note', date: '2026-12-11', text: { zh: '草稿动态' }, status: 'draft' });
    write(['articles', 'draft', 'meta.json'], {
      id: 'draft', slug: 'draft', category: 'essay', date: '2026-12-11', status: 'draft', title: {},
    });
    writeFileSync(join(directory, 'articles', 'draft', 'zh.md'), '这段正文也会作为摘要。');

    vi.stubEnv('CAIRN_PREVIEW_DRAFTS', '1');
    try {
      const preview = loadContent(directory);
      expect(preview.articles[0]).toMatchObject({ title: { zh: '未命名草稿', en: 'Untitled Draft' },
        description: { zh: '这段正文也会作为摘要。' } });
      expect(preview.now).toHaveLength(1);
      expect(preview.games).toHaveLength(1);
      expect(preview.notes).toHaveLength(1);
      expect(preview.gallery[0].items.map(item => item.mediaId)).toEqual(['draft-photo']);
      expect(preview.media.map(item => item.id)).toEqual(['draft-photo']);
      const production = loadContent(directory, { includeDrafts: false });
      for (const kind of ['articles', 'now', 'games', 'notes', 'gallery', 'media'] as const) expect(production[kind]).toEqual([]);
    } finally { vi.unstubAllEnvs(); }
  });

  it('keeps the original Markdown when a translation is missing', () => {
    const directory = blankSite();
    const about = join(directory, 'pages', 'about');
    mkdirSync(about, { recursive: true });
    writeFileSync(join(about, 'zh.md'), '\uFEFF---\r\ntags: [private]\r\n---\r\n你好。');
    writeFileSync(join(about, 'en.md'), '---\ntags: [private]\n---\n\n');
    const content = loadContent(directory);
    expect(content.sections.about).toBe(true);
    expect(resolveTranslation(content.about, 'en')).toEqual({ body: '你好。', locale: 'zh', fallback: true });
    expect(resolveTranslation({ en: 'Hello.' }, 'zh')).toEqual({ body: 'Hello.', locale: 'en', fallback: true });
  });

  it('preserves code indentation after stripping article frontmatter', () => {
    const directory = blankSite();
    write(['articles', 'example', 'meta.json'], {
      id: 'example', slug: 'example', category: 'essay', date: '2026-12-10', title: { zh: '示例' }, description: { zh: '代码' },
    });
    const code = '    const value = 1;\n    console.log(value);\n';
    writeFileSync(join(directory, 'articles', 'example', 'zh.md'), `---\ntags: [private]\n---\n${code}`);
    expect(loadContent(directory).articles[0].body.zh).toBe(code);
  });

  it('derives album photos, videos, captions and cover from bilingual Markdown', () => {
    const directory = blankSite();
    const image = { kind: 'image', width: 800, height: 600, url: 'https://media.example/image.jpg', exif: '35mm' };
    write(['media', 'public.json'], { ...image, id: 'public' });
    write(['media', 'english.json'], { ...image, id: 'english' });
    write(['media', 'clip.json'], {
      id: 'clip', kind: 'video', width: 1920, height: 1080, url: 'https://media.example/clip.mp4', duration: 3, posterMediaId: 'public',
    });
    write(['gallery', 'essay', 'meta.json'], { id: 'essay', slug: 'essay', category: 'photo', title: { zh: '影集' } });
    writeFileSync(join(directory, 'gallery/essay/zh.md'), '---\ntags: [private]\n---\n---\n\n![石阶][stairs]\n\n---\n\n![小溪](media:clip)\n\n[stairs]: media:public "午后"');
    writeFileSync(join(directory, 'gallery/essay/en.md'), '![Steps](media:public "Afternoon")\n\n![](media:english)');
    const { site, gallery: [album] } = loadContent(directory);
    expect(album.coverMediaId).toBe('public');
    expect(album.items.map(item => item.mediaId)).toEqual(['public', 'clip', 'english']);
    expect(album.items[0]).toMatchObject({ title: { zh: '石阶', en: 'Steps' }, note: { zh: '午后', en: 'Afternoon' }, meta: { zh: '35mm' } });
    write(['site.json'], { ...site, bilingual: false, showReadTime: false });
    expect(loadContent(directory).gallery[0].items.map(item => item.mediaId)).toEqual(['public', 'clip']);
    expect(loadContent(directory).site.showReadTime).toBe(false);
  });

  it('skips drafts and videos with draft posters in published albums, including the cover', () => {
    const directory = blankSite();
    const image = { kind: 'image', width: 800, height: 600, url: 'https://media.example/image.jpg' };
    write(['media', 'draft.json'], { ...image, id: 'draft', status: 'draft' });
    write(['media', 'photo.json'], { ...image, id: 'photo' });
    write(['media', 'clip.json'], {
      id: 'clip', kind: 'video', width: 1920, height: 1080, url: 'https://media.example/clip.mp4', duration: 3, posterMediaId: 'draft',
    });
    write(['gallery', 'essay', 'meta.json'], { id: 'essay', slug: 'essay', category: 'photo', title: { zh: '影集' }, coverMediaId: 'clip' });
    const path = join(directory, 'gallery/essay/zh.md');
    const body = '![草稿](media:draft)\n\n![视频](media:clip)\n\n正文 ![照片](media:photo)';
    writeFileSync(path, body);

    const [album] = loadContent(directory).gallery;
    expect(album.coverMediaId).toBe('photo');
    expect(album.items.map(item => item.mediaId)).toEqual(['photo']);
    const [preview] = loadContent(directory, { includeDrafts: true }).gallery;
    expect(preview.coverMediaId).toBe('clip');
    expect(preview.items.map(item => item.mediaId)).toEqual(['draft', 'clip', 'photo']);

    writeFileSync(path, `${body}\n\n![缺图](media:missing)`);
    expect(() => loadContent(directory)).toThrow('gallery/essay: 正文找不到已发布的媒体「missing」');
  });

  it('loads legacy site settings with default categories', () => {
    const directory = blankSite();
    const { name, url, greeting, description } = loadContent(directory).site;
    write(['site.json'], { name, url, greeting, description });
    const { site } = loadContent(directory);
    expect(site.bilingual).toBe(true);
    expect(site.showReadTime).toBe(true);
    expect(site.articleCategories.map(({ id }) => id)).toEqual(['essay', 'game', 'building']);
    expect(site.albumCategories.map(({ id }) => id)).toEqual(['game', 'photo']);
    expect(site.copy).toBeUndefined();
  });

  it('loads custom categories, rejects dangling assignments and honors section switches', () => {
    const directory = blankSite();
    const original = loadContent(directory).site;
    const site = { ...original, articleCategories: [{ id: 'field-notes', label: { en: 'Field Notes' } }],
      albumCategories: [{ id: 'night', label: { en: 'Night' } }],
      sections: { writing: { enabled: false }, games: { enabled: false }, gallery: { enabled: false },
        notes: { enabled: false }, projects: { enabled: false }, about: { enabled: false } },
    };
    write(['site.json'], site);
    const article = { id: 'example', slug: 'example', date: '2026-12-10', title: { en: 'Title' }, description: { en: 'Text' } };
    const album = { id: 'example', slug: 'example', title: { en: 'Album' } };
    write(['articles', 'example', 'meta.json'], { ...article, category: 'essay' });
    writeFileSync(join(directory, 'articles', 'example', 'en.md'), 'Example');
    expect(() => loadContent(directory)).toThrow('articles/example: unknown category "essay"');
    write(['articles', 'example', 'meta.json'], { ...article, category: 'field-notes' });
    write(['gallery', 'example', 'meta.json'], { ...album, category: 'photo' });
    writeFileSync(join(directory, 'gallery/example/en.md'), '![Image](media:media)');
    expect(() => loadContent(directory)).toThrow('gallery/example: unknown category "photo"');
    write(['gallery', 'example', 'meta.json'], { ...album, category: 'night' });
    write(['media', 'media.json'], { id: 'media', kind: 'image', width: 800, height: 600, url: 'https://media.example/image.jpg' });
    write(['notes', 'note.json'], { id: 'note', date: '2026-12-10', text: { en: 'Note' } });
    mkdirSync(join(directory, 'pages', 'projects'), { recursive: true });
    writeFileSync(join(directory, 'pages', 'projects', 'en.md'), '## Project\n\n[Read more](https://example.com)');
    mkdirSync(join(directory, 'pages', 'about'), { recursive: true });
    writeFileSync(join(directory, 'pages', 'about', 'en.md'), 'About');
    const loaded = loadContent(directory);
    expect(loaded.sections).toEqual({ writing: false, games: false, gallery: false, notes: false, projects: false, about: false });
    expect(loaded.articles[0].category).toBe('field-notes');
    expect(loaded.gallery[0].category).toBe('night');
    expect(loaded.notes).toHaveLength(1);
    expect(resolveTranslation(loaded.projects, 'zh')).toEqual({ body: '## Project\n\n[Read more](https://example.com)', locale: 'en', fallback: true });
  });

  it('requires unique non-reserved category identifiers and recognizes all 13 social icons', () => {
    const { site } = loadContent(demo);
    for (const field of ['articleCategories', 'albumCategories'] as const) {
      const [first] = site[field];
      for (const categories of [[], [first, first], [{ ...first, id: 'all' }], [{ ...first, id: 'Not a slug' }]]) {
        expect(siteSchema.safeParse({ ...site, [field]: categories }).success).toBe(false);
      }
    }
    const icons = ['github', 'steam', 'zhihu', 'heybox', 'bilibili', 'douban', 'x', 'xiaohongshu', 'weibo', 'youtube', 'telegram', 'rss', 'link'];
    expect(socialIcons.map(([id]) => id)).toEqual(icons);
    const social = icons.map(icon => ({ ...site.social[0], icon }));
    expect(siteSchema.safeParse({ ...site, social }).success).toBe(true);
    expect(siteSchema.safeParse({ ...site, social: [{ ...social[0], icon: 'unknown' }] }).success).toBe(false);
  });
});
