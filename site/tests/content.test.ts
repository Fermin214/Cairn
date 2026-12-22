import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { articleSchema, nowSchema, resolveTranslation, signalParts, siteSchema, socialIcons, writeBundleFile } from '@cairn/shared';
import { contentDirectory, loadContent } from '@cairn/shared/node';
import { ensureSiteEngine } from '../engine.ts';
import { draftEntryFor, matchRoute, publicRedirects, publicRoutes } from '../src/lib/routes.ts';
import { gameArticleUrl, readTime, sectionTitle } from '../src/lib/content.ts';
import { editableText } from '../src/lib/editable.ts';
import { renderMarkdown, renderNoteMarkdown } from '../src/lib/markdown.ts';
import { currentRequest, siteRequest } from '../src/lib/request.ts';

const demo = contentDirectory(join('examples', 'content'));
let fixture: string | undefined;

function write(path: string[], value: unknown) {
  const file = join(fixture!, ...path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(value));
}

function bundle(kind: string, slug: string, data: Record<string, unknown>, zh = '', en = '') {
  const path = join(fixture!, kind, slug);
  mkdirSync(path, { recursive: true });
  writeFileSync(join(path, 'index.md'), writeBundleFile(data, 'zh', zh));
  const translation = writeBundleFile(data, 'en', en);
  if (translation) writeFileSync(join(path, 'index.en.md'), translation);
}

function blankSite() {
  fixture = mkdtempSync(join(tmpdir(), 'cairn-content-'));
  cpSync(join(demo, 'site.json'), join(fixture, 'site.json'));
  const site = JSON.parse(readFileSync(join(fixture, 'site.json'), 'utf8'));
  delete site.avatarMediaId;
  delete site.hero;
  write(['site.json'], site);
  return fixture;
}

afterEach(() => {
  if (fixture) rmSync(fixture, { recursive: true, force: true });
  fixture = undefined;
});

describe('public content', () => {
  it('频道页标题按自定义 title、label、默认 label 依次回退', () => {
    const content = loadContent(demo);
    const sections = {
      ...content.site.sections,
      writing: { ...content.site.sections?.writing, enabled: true, label: { zh: '文章栏目' }, title: { zh: '随笔集' } },
      games: { ...content.site.sections?.games, enabled: true, label: { zh: '游玩记录' } },
    };
    siteRequest.run({ content: { ...content, site: { ...content.site, sections } }, siteUrl: content.site.url, previewMode: false, studioCanvas: false }, () => {
      expect(sectionTitle('writing', 'zh')).toBe('随笔集');
      expect(sectionTitle('games', 'zh')).toBe('游玩记录');
      expect(sectionTitle('about', 'zh')).toBe('关于');
    });
  });

  it('只为公开站输出软导航和预取，预览画布在 head 内输出首帧约束', { timeout: 30_000 }, async () => {
    const { render } = await ensureSiteEngine();
    const content = loadContent(demo);
    const html = async (path: string, previewMode: boolean, studioCanvas: boolean) => {
      const response = await render(new Request(new URL(path, content.site.url)), { content, siteUrl: content.site.url, previewMode, studioCanvas });
      expect(response.status).toBe(200);
      return response.text();
    };
    const publicSite = await html('/games/', false, false);
    expect(publicSite).toMatch(/<html[^>]+data-client-router="1"/);
    expect(publicSite).toContain('name="astro-view-transitions-enabled"');
    expect(publicSite).toMatch(/<a[^>]+class="brand-btn"[^>]+data-astro-prefetch="load"/);
    expect(publicSite).not.toContain('speculationrules');
    expect(publicSite).not.toContain('document.prerendering');
    const covers = [...publicSite.matchAll(/class="game-cover [^"]*"[^>]*>\s*(<img[^>]+>)/g)];
    expect(covers.length).toBeGreaterThan(0);
    for (const [, image] of covers) expect(image).not.toMatch(/loading="lazy"|decoding="async"/);
    const preview = await html('/', true, false);
    const canvas = await html('/', true, true);
    for (const page of [preview, canvas]) {
      expect(page).not.toMatch(/data-client-router=|name="astro-view-transitions-enabled"|data-astro-prefetch=/);
    }
    expect(canvas).toMatch(/<html[^>]+class="cairn-canvas"/);
    expect(canvas.split('</head>')[0]).toMatch(/<style id="cairn-canvas-style">[^<]*scrollbar-width:\s*thin/);
  });

  it('adds one route per notes page in each enabled language', () => {
    const directory = blankSite();
    for (let index = 0; index < 61; index++) write(['notes', `${index}.json`], {
      id: `${index}`, date: '2026-12-10', text: { zh: '动态' }, status: 'published',
    });
    const content = loadContent(directory);
    expect(publicRoutes(content).pages.filter(page => page.locale === 'zh' && page.view === 'notes').map(page => page.path))
      .toEqual(['/notes/', '/notes/page/2/', '/notes/page/3/']);
    expect(matchRoute('/notes/page/3/', content)).toMatchObject({ kind: 'page', page: { notesPage: 3 } });
    expect(matchRoute('/notes/page/4/', content)).toMatchObject({ kind: 'missing' });
  });
  it('labels article titles and summaries independently using the language of each field', () => {
    const content = loadContent(demo);
    const target = { kind: 'articles', id: 'pine' } as const;
    siteRequest.run({ content, siteUrl: content.site.url, previewMode: true, studioCanvas: false }, () => {
      const title = editableText({ ...target, field: 'title' }, { zh: '松' }, 'zh');
      const description = editableText({ ...target, field: 'description' }, { en: 'A pine in the woods.' }, 'zh');
      expect(JSON.parse(title['data-cairn-field']!).target).toEqual({ ...target, field: 'title', locale: 'zh' });
      expect(JSON.parse(description['data-cairn-field']!).target).toEqual({ ...target, field: 'description', locale: 'en' });
      expect(editableText({ ...target, field: 'description' }, {}, 'zh')).toEqual({});
    });
  });

  it('renders Markdown headings, code and local images with the request content', async () => {
    const content = loadContent(demo);
    const result = await siteRequest.run({ content, siteUrl: content.site.url, previewMode: false, studioCanvas: false }, () =>
      renderMarkdown('## 松间\n\n```ts title="pine.ts"\nconst pine = true;\n```\n\n```unknown\n<script>&\n```\n\n![石阶](../../assets/alley.jpg)', 'zh'));
    expect(result.metadata.headings).toMatchObject([{ depth: 2, text: '松间' }]);
    expect(result.code).toContain('<figure class="code-block"><figcaption><span>pine.ts</span><button type="button" class="code-copy-btn"');
    expect(result.code).toContain('--shiki-light:#2F5E4E');
    expect(result.code).toMatch(/<pre><code class="language-unknown">&#x3C;script>&#x26;\n<\/code><\/pre>/);
    expect(result.code).toContain('/assets/alley.jpg');
  });

  it('shows EXIF only in lightbox data and reflects setting changes in rendered Markdown', async () => {
    const content = loadContent(demo);
    const render = (showPhotoExif: boolean) => siteRequest.run({ content: { ...content, site: { ...content.site, showPhotoExif } },
      siteUrl: content.site.url, previewMode: true, studioCanvas: false }, () => renderMarkdown('![石阶](../../assets/alley.jpg)', 'zh'));
    const enabled = await render(true);
    expect(enabled.code).toContain('data-meta=');
    expect(enabled.code).toContain('<figcaption>石阶</figcaption>');
    expect(enabled.code).not.toContain('frame-meta');
    const disabled = await render(false);
    expect(disabled.code).not.toContain('data-meta');
    expect(disabled.code).toContain('<figcaption>石阶</figcaption>');
  });

  it('renders note Markdown with soft breaks, literal HTML and independent article rendering', async () => {
    const content = loadContent(demo);
    const game = content.games[0];
    const body = `**松间**\n第二行 ~~取消~~ *斜体* \`代码\`\n\n> 引文\n\n- 列表\n\n[链接](https://example.com)\n\n<em>原始 HTML</em>\n\n<script>alert(1)</script>\n\n[游戏](/games#game-${game.id})\n\n![石阶](../assets/alley.jpg)`;
    const result = await siteRequest.run({ content, siteUrl: content.site.url, previewMode: false, studioCanvas: false }, async () =>
      ({ note: await renderNoteMarkdown(body, 'zh'), article: await renderMarkdown(body.replace('../assets/alley.jpg', '/assets/alley.jpg'), 'zh'),
        sameNote: await renderNoteMarkdown('第一行\n第二行', 'zh'), sameArticle: await renderMarkdown('第一行\n第二行', 'zh') }));
    expect(result.note.code).toContain('<strong>松间</strong><br');
    for (const fragment of ['<del>取消</del>', '<em>斜体</em>', '<code>代码</code>', '<blockquote>', '<ul>', 'href="https://example.com"', 'href="/games#game-' + game.id + '"', '&#x3C;em>', '&#x3C;script>']) {
      expect(result.note.code).toContain(fragment);
    }
    expect(result.note.trailingMedia).toContain('/assets/alley.jpg');
    expect(result.note.trailingMedia).toContain('data-lightbox');
    expect(result.note.code).not.toContain('media-figure');
    expect(result.note.code).not.toContain('<script>');
    expect(result.article.code).toContain('<em>原始 HTML</em>');
    expect(result.sameNote.code).toContain('<br');
    expect(result.sameArticle.code).not.toContain('<br');
  });

  it('separates trailing standalone note media while retaining images within the body', async () => {
    const content = loadContent(demo);
    const body = '![前图](https://example.com/first.jpg)\n\n正文 ![行内图](https://example.com/inline.jpg)\n\n![末图](../assets/alley.jpg)\n\n[![外链图](https://example.com/last.jpg)](https://example.com)';
    const result = await siteRequest.run({ content, siteUrl: content.site.url, previewMode: false, studioCanvas: false }, () =>
      renderNoteMarkdown(body, 'zh'));
    expect(result.code).toContain('https://example.com/first.jpg');
    expect(result.code).toContain('https://example.com/inline.jpg');
    expect(result.code).not.toContain('/assets/alley.jpg');
    expect(result.code).not.toContain('https://example.com/last.jpg');
    expect(result.trailingMedia.indexOf('/assets/alley.jpg')).toBeGreaterThanOrEqual(0);
    expect(result.trailingMedia.indexOf('https://example.com/last.jpg')).toBeGreaterThan(result.trailingMedia.indexOf('/assets/alley.jpg'));
  });

  it('renders legacy game links as ordinary links even on a Markdown cache hit', async () => {
    const content = loadContent(demo);
    const game = content.games.find(item => item.id === 'g-elden-ring')!;
    const body = `[引文][game]\n\n[重复](./games#game-${game.id})\n\n[English](/en/games#game-${game.id})\n\n行内 [游戏](/games#game-${game.id})\n\n\`\`\`md\n[代码](/games#game-${game.id})\n\`\`\`\n\n[game]: /games#game-${game.id} "自定义短评"`;
    const options = { content, siteUrl: content.site.url, previewMode: false, studioCanvas: false };
    const first = await siteRequest.run({ ...options }, () => renderMarkdown(body, 'zh'));
    await siteRequest.run({ ...options }, async () => {
      expect(currentRequest().gameNotes).toBeUndefined();
      expect(await renderMarkdown(body, 'zh')).toBe(first);
      expect(currentRequest().gameNotes).toBeUndefined();
      expect(first.code).not.toContain('game-embed-card');
      expect(first.code).toContain(`href="/games/#game-${game.id}"`);
      expect(first.code).toContain('自定义短评');
      expect(first.code).not.toContain('elden-ring-reflection');
      expect(gameArticleUrl(game.postId, 'zh', 'games')).toBe('/writing/elden-ring-reflection/?from=games');
      expect(gameArticleUrl(game.postId, 'zh', 'writing/elden-ring-reflection')).toBeUndefined();
    });
  });

  it('renders note Markdown with safe links and editor empty paragraphs', async () => {
    const content = loadContent(demo);
    const body = '第一段\n\n<br />\n\n第二段\n\n[外链](https://example.com) [站内](../about/) [锚点](#here) [来信](mailto:mail@example.com)\n\n[脚本](javascript:alert(1)) [引用][unsafe] [编码](javascript&#58;alert(1))\n\n[unsafe]: javascript:alert(1)';
    const result = await siteRequest.run({ content, siteUrl: content.site.url, previewMode: false, studioCanvas: false }, () =>
      renderNoteMarkdown(body, 'zh'));
    expect(result.code).toMatch(/<p><br>\s*<\/p>/);
    expect(result.code).not.toContain('&#x3C;br');
    for (const target of ['https://example.com', '../about/', '#here', 'mailto:mail@example.com']) {
      expect(result.code).toContain(`href="${target}"`);
    }
    expect(result.code).not.toMatch(/href="[^"]*(?:javascript|alert)/i);
    for (const label of ['脚本', '引用', '编码']) expect(result.code).toContain(`<a>${label}</a>`);
  });

  it('publishes media-only notes, orders same-day timestamps and scans only effective media', () => {
    const directory = blankSite();
    const image = { mediaId: 'photo', title: {} };
    const video = { mediaId: 'clip', title: {} };
    write(['media', 'photo.json'], { id: 'photo', file: 'photo.jpg', kind: 'image', width: 32, height: 20, url: 'https://example.com/photo.jpg' });
    write(['media', 'clip.json'], { id: 'clip', file: 'clip.mp4', kind: 'video', width: 32, height: 20, posterMediaId: 'photo', duration: 2, url: 'https://example.com/clip.mp4' });
    write(['media', 'inline.json'], { id: 'inline', file: 'inline.jpg', kind: 'image', width: 32, height: 20, url: 'https://example.com/inline.jpg' });
    const common = { date: '2026-12-10', text: {} };
    write(['notes', 'a.json'], { ...common, id: 'a', createdAt: '2026-12-10T10:00:00Z', images: [image] });
    write(['notes', 'b.json'], { ...common, id: 'b', createdAt: '2026-12-10T11:00:00Z', images: [video] });
    write(['notes', 'c.json'], { ...common, id: 'c', text: { zh: '---\n今天想看一会书。\n---\n\n![图片](../assets/inline.jpg)' } });
    const content = loadContent(directory);
    expect(content.notes.map(note => note.id)).toEqual(['b', 'a', 'c']);
    expect(content.media.map(item => item.id).sort()).toEqual(['clip', 'inline', 'photo']);
    write(['notes', 'b.json'], { ...common, id: 'b', images: [image, video] });
    expect(() => loadContent(directory)).toThrow('动态仅支持 1–9 张图片，或 1 段视频');
  });

  it('renders missing note body media placeholders in preview and checks files for publishing', async () => {
    const directory = blankSite();
    write(['assets', 'available.jpg'], 'image fixture');
    write(['media', 'registered.json'], { id: 'registered', file: 'registered.jpg', kind: 'image', width: 32, height: 20 });
    const body = '---\n今天想看一会书。\n---\n\n![照片](../assets/missing.jpg)\n\n![已登记照片](../assets/registered.jpg)\n\n![现有照片](../assets/available.jpg)';
    write(['notes', 'note.json'], { id: 'note', date: '2026-12-10', text: { zh: body } });
    const content = loadContent(directory, { preview: true });
    expect(content.assetPaths.has('available.jpg')).toBe(true);
    const result = await siteRequest.run({ content, siteUrl: content.site.url, previewMode: true, studioCanvas: false }, () =>
      renderNoteMarkdown(body, 'zh'));
    expect(result.code.match(/class="missing-media"/g)).toHaveLength(2);
    expect(result.code).toContain('今天想看一会书。');
    expect(result.trailingMedia).toContain('/assets/available.jpg');
    expect(() => loadContent(directory)).toThrow('找不到媒体文件');
  });

  it('loads the bilingual demo and rejects malformed article metadata', () => {
    const content = loadContent(demo);
    expect(content.sections).toEqual({ writing: true, games: true, gallery: true, notes: true, projects: true, about: true });
    expect(content.articles.every(article => article.body.zh && article.body.en)).toBe(true);
    expect(articleSchema.safeParse({ ...content.articles[0], date: '2026-02-31' }).success).toBe(false);
  });

  it('ignores legacy density and dark-only colors', () => {
    const directory = blankSite();
    write(['theme.json'], { version: 1, density: 'compact', colors: { dark: { bg: '#181E1A' } } });
    const content = loadContent(directory);
    expect(content.appearance).toContain('--bg:#F6F4EF');
    expect(content.appearance).not.toContain('181E1A');
    expect(content.appearance).not.toContain('.home-hero');
  });

  it('reads single-sentence now items and highlights marked passages without rewriting the sentence', () => {
    const input = [{ id: 'now', text: { zh: '读《山川》再听**松风**', en: 'Read **Mountains**' }, status: 'draft' }];
    expect(nowSchema.parse(input)).toEqual(input);
    expect(signalParts(input[0].text.zh)).toEqual([
      { text: '读', emphasis: false }, { text: '《山川》', emphasis: true },
      { text: '再听', emphasis: false }, { text: '松风', emphasis: true }, { text: '', emphasis: false },
    ]);
  });

  it.each([
    ['postId', { id: 'game', text: { en: 'Game' }, postId: 'missing' }],
    ['gameId', { id: 'game', text: { en: 'Game' }, gameId: 'missing' }],
  ])('reports a missing %s', (key, item) => {
    const directory = blankSite();
    write(['now.json'], [item]);
    expect(() => loadContent(directory)).toThrow(`now/game: ${key} "missing"`);
  });

  it('reports missing nested media references', () => {
    const directory = blankSite();
    write(['notes', 'note.json'], { id: 'note', date: '2026-12-10', text: { zh: '雨' }, images: [{ mediaId: 'missing', title: { zh: '雨' } }] });
    expect(() => loadContent(directory)).toThrow('media/missing: 找不到媒体或视频封面');
  });

  it('filters drafts and hides optional sections that have no published content', () => {
    const directory = blankSite();
    write(['notes', 'draft.json'], { id: 'draft', date: '2026-12-10', status: 'draft', text: { en: 'Draft' } });
    bundle('articles', 'draft', {
      id: 'draft', slug: 'draft', category: 'essay', date: '2026-12-10', status: 'draft', title: { en: 'Draft' }, description: { en: 'Draft' },
    });
    const content = loadContent(directory);
    expect(content.sections).toEqual({ writing: true, games: true, gallery: true, notes: false, projects: false, about: false });
    expect(content.articles).toEqual([]);
    expect(content.notes).toEqual([]);
    expect(content.projects).toEqual({});
  });

  it('allows one draft detail and its local assets while keeping lists and feeds public', () => {
    const directory = blankSite();
    const demoContent = loadContent(demo);
    const image = { kind: 'image', width: 32, height: 20, };
    write(['media', 'draft-photo.json'], { ...image, id: 'draft-photo', file: 'draft.webp' });
    write(['media', 'missing.json'], { ...image, id: 'missing', file: 'missing.webp' });
    mkdirSync(join(directory, 'assets'), { recursive: true });
    writeFileSync(join(directory, 'assets', 'draft.webp'), 'draft bytes');
    bundle('gallery', 'draft-gallery', { category: 'photo', status: 'draft', title: {} }, '![照片](../../assets/draft.webp)\n\n![缺图](../../assets/missing.webp)');
    const { coverMediaId: _cover, postId: _post, ...game } = demoContent.games[0];
    write(['games', 'draft-game.json'], { ...game, status: 'draft' });
    write(['now.json'], [{ id: 'draft-now', text: { zh: '草稿近况' }, status: 'draft' }]);
    write(['notes', 'draft-note.json'], { id: 'draft-note', date: '2026-12-11', text: { zh: '草稿动态' }, status: 'draft' });
    bundle('articles', 'draft', {
      id: 'draft', slug: 'draft', category: 'essay', date: '2026-12-11', status: 'draft', title: {},
    }, '这段正文也会作为摘要。');

    const path = '/gallery/draft-gallery/';
    const article = loadContent(directory, { draft: draftEntryFor('/writing/draft/') });
    expect(article.draftArticle).toMatchObject({ title: { zh: '未命名草稿', en: 'Untitled Draft' },
      description: { zh: '这段正文也会作为摘要。' } });
    const preview = loadContent(directory, { draft: draftEntryFor(path) });
    expect(preview.draftAlbum?.items.map(item => item.mediaId)).toEqual(['draft-photo']);
    expect([...preview.draftAssetPaths.keys()]).toEqual(['draft.webp']);
    for (const kind of ['articles', 'now', 'games', 'notes', 'gallery'] as const) expect(preview[kind]).toEqual([]);
    expect(publicRoutes(preview).assets.size).toBe(0);
    expect(publicRoutes(preview).pages.map(page => page.path)).not.toContain(path);
    expect(matchRoute(path, preview, path)).toMatchObject({ kind: 'page', page: { view: 'album' } });
    expect(matchRoute('/assets/draft.webp', preview, path)).toMatchObject({ kind: 'asset' });
    for (const url of [path, '/assets/draft.webp', '/assets/missing.webp', '/no-such-path/']) {
      expect(matchRoute(url, preview)).toEqual({ kind: 'missing' });
    }
    write(['site.json'], { ...preview.site, bilingual: false });
    const monolingual = loadContent(directory);
    expect(publicRoutes(monolingual).feeds.map(feed => feed.path)).toEqual(['/rss.xml']);
    for (const url of ['/en/', '/en/rss.xml', '/zz/rss.xml']) expect(matchRoute(url, monolingual)).toEqual({ kind: 'missing' });
  });

  it('keeps the original Markdown when a translation is missing', () => {
    const directory = blankSite();
    const about = join(directory, 'pages', 'about');
    mkdirSync(about, { recursive: true });
    writeFileSync(join(about, 'index.md'), '\uFEFF---\r\ntags: [private]\r\n---\r\n你好。');
    writeFileSync(join(about, 'index.en.md'), '---\ntags: [private]\n---\n\n');
    const content = loadContent(directory);
    expect(content.sections.about).toBe(true);
    expect(resolveTranslation(content.about, 'en')).toEqual({ body: '你好。', locale: 'zh', fallback: true });
    expect(resolveTranslation({ en: 'Hello.' }, 'zh')).toEqual({ body: 'Hello.', locale: 'en', fallback: true });
  });

  it('displays reading time using the available translation', () => {
    const directory = blankSite();
    bundle('articles', 'reading-time', { category: 'essay', date: '2026-12-10', status: 'published', title: { en: 'Reading' } }, '', 'Read '.repeat(221));
    const content = loadContent(directory);
    expect(readTime(content.articles[0], 'zh')).toBe('约 2 分钟');
    expect(readTime(content.articles[0], 'en')).toBe('2 min read');
  });

  it('keeps redirects to live pages and drops conflicts, drafts and disabled English routes', () => {
    const directory = blankSite();
    const site = loadContent(directory).site;
    write(['site.json'], { ...site, bilingual: false });
    bundle('articles', 'pine', { category: 'essay', date: '2026-12-11', status: 'published', title: { zh: '松' } }, '正文');
    bundle('articles', 'draft', { category: 'essay', date: '2026-12-11', status: 'draft', title: { zh: '草稿' } }, '草稿');
    write(['redirects.json'], {
      '/旧文/': '/writing/pine/', '/100%/': '/writing/', '/q/': '/writing/draft/', '/writing/pine/': '/writing/',
      '/en/old/': '/writing/pine/', '/old-en/': '/en/writing/pine/', '/archive/%2e%2e/': '/writing/',
    });
    expect(publicRedirects(loadContent(directory))).toEqual([[encodeURI('/旧文/'), '/writing/pine/'], ['/100%25/', '/writing/']]);
  });

  it('preserves code indentation after stripping article frontmatter', () => {
    const directory = blankSite();
    const code = '    const value = 1;\n    console.log(value);\n';
    bundle('articles', 'example', { category: 'essay', date: '2026-12-10', status: 'published', title: { zh: '示例' } }, code);
    expect(loadContent(directory).articles[0].body.zh).toBe(code);
  });

  it('derives album photos, videos, captions and cover from bilingual Markdown', () => {
    const directory = blankSite();
    const image = { kind: 'image', width: 800, height: 600, url: 'https://media.example/image.jpg', exif: '35mm' };
    write(['media', 'public.json'], { ...image, id: 'public', file: 'public.jpg' });
    write(['media', 'english.json'], { ...image, id: 'english', file: 'english.jpg' });
    write(['media', 'clip.json'], {
      id: 'clip', file: 'clip.mp4', kind: 'video', width: 1920, height: 1080, url: 'https://media.example/clip.mp4', duration: 3, posterMediaId: 'public',
    });
    const data = { category: 'photo', status: 'published', title: { zh: '影集' } };
    const english = '![Steps](../../assets/public.jpg "Afternoon")\n\n![](../../assets/english.jpg)';
    bundle('gallery', 'essay', data, '![石阶][stairs]\n\n---\n\n![小溪](../../assets/clip.mp4)\n\n[stairs]: ../../assets/public.jpg "午后"', english);
    const { site, gallery: [album] } = loadContent(directory);
    expect(album.coverMediaId).toBe('public');
    expect(album.items.map(item => item.mediaId)).toEqual(['public', 'clip', 'english']);
    expect(album.items[0]).toMatchObject({ title: { zh: '石阶', en: 'Steps' }, note: { zh: '午后', en: 'Afternoon' }, meta: { zh: '35mm' } });
    write(['site.json'], { ...site, bilingual: false, showReadTime: false });
    expect(loadContent(directory).gallery[0].items.map(item => item.mediaId)).toEqual(['public', 'clip']);
    expect(loadContent(directory).site.showReadTime).toBe(false);
    bundle('gallery', 'essay', data, '\n  \n', english);
    expect(loadContent(directory).gallery[0]).toMatchObject({ coverMediaId: 'public', items: [{ mediaId: 'public' }, { mediaId: 'english' }] });
  });

  it('publishes only actual references, including the video poster and an unregistered cover', () => {
    const directory = blankSite();
    const image = { kind: 'image', width: 800, height: 600, url: 'https://media.example/image.jpg' };
    write(['media', 'poster.json'], { ...image, id: 'poster', file: 'poster.jpg' });
    write(['media', 'unused.json'], { ...image, id: 'unused', file: 'unused.jpg' });
    write(['media', 'clip.json'], { id: 'clip', file: 'clip.mp4', kind: 'video', width: 1920, height: 1080,
      url: 'https://media.example/clip.mp4', duration: 3, posterMediaId: 'poster' });
    mkdirSync(join(directory, 'assets'));
    writeFileSync(join(directory, 'assets', '封面.jpg'), 'local image');
    const data = { category: 'photo', status: 'published', title: { zh: '影集' }, cover: '../../assets/%E5%B0%81%E9%9D%A2.jpg', featured: true, order: 7 };
    bundle('gallery', 'essay', data, '![视频](../../assets/clip.mp4)');
    const { gallery: [album], media, assetPaths } = loadContent(directory);
    expect(album).toMatchObject({ coverMediaId: '封面.jpg', featured: true, order: 7 });
    expect(album.items.map(item => item.mediaId)).toEqual(['clip']);
    expect(media.map(item => item.id)).toEqual(['clip', 'poster']);
    expect([...assetPaths.keys()]).toEqual(['封面.jpg']);
    bundle('gallery', 'essay', data, '![缺图](../../assets/missing.jpg)');
    expect(() => loadContent(directory)).toThrow('assets/missing.jpg: 找不到媒体文件');
  });

  it('publishes content without a status and keeps explicit drafts private', () => {
    const directory = blankSite();
    mkdirSync(join(directory, 'assets'));
    writeFileSync(join(directory, 'assets', 'draft.jpg'), 'local image');
    const body = '![草稿](../../assets/draft.jpg)';
    bundle('articles', 'draft', { category: 'essay', date: '2026-12-10', status: 'draft', title: { zh: '文章' } }, body);
    bundle('articles', 'published', { category: 'essay', date: '2026-12-10', title: { zh: '公开文章' } }, '正文');
    bundle('gallery', 'draft', { category: 'photo', status: 'draft', title: { zh: '影集' } }, body);
    bundle('gallery', 'published', { category: 'photo', title: { zh: '公开影集' } }, '正文');
    write(['games', 'game.json'], { id: 'game', title: { zh: '游戏' }, year: 2026, note: { zh: '短评' } });
    write(['notes', 'note.json'], { id: 'note', date: '2026-12-10', text: { zh: '动态' } });
    const published = loadContent(directory);
    expect(published.articles).toMatchObject([{ slug: 'published', status: 'published' }]);
    expect(published.gallery).toMatchObject([{ slug: 'published', status: 'published' }]);
    expect(published.assetPaths.size).toBe(0);
    expect(published.games[0].status).toBe('published');
    expect(published.notes[0].status).toBe('published');
    expect(loadContent(directory, { draft: { kind: 'articles', slug: 'draft' } }).draftArticle?.status).toBe('draft');
    expect(loadContent(directory, { draft: { kind: 'gallery', slug: 'draft' } }).draftAlbum?.status).toBe('draft');
  });

  it('loads default site categories', () => {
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
    const article = { id: 'example', slug: 'example', date: '2026-12-10', status: 'published', title: { en: 'Title' }, description: { en: 'Text' } };
    const album = { id: 'example', slug: 'example', status: 'published', title: { en: 'Album' } };
    bundle('articles', 'example', { ...article, category: 'essay' }, '', 'Example');
    expect(() => loadContent(directory)).toThrow('articles/example: unknown category "essay"');
    bundle('articles', 'example', { ...article, category: 'field-notes' }, '', 'Example');
    bundle('gallery', 'example', { ...album, category: 'photo' }, '', 'Gallery');
    expect(() => loadContent(directory)).toThrow('gallery/example: unknown category "photo"');
    bundle('gallery', 'example', { ...album, category: 'night' }, '', 'Gallery');
    write(['media', 'media.json'], { id: 'media', file: 'photo.jpg', kind: 'image', width: 800, height: 600, url: 'https://media.example/image.jpg' });
    write(['games', 'game.json'], { id: 'game', year: 2026, title: { zh: '游戏' }, note: {}, status: 'published' });
    write(['notes', 'note.json'], { id: 'note', date: '2026-12-10', text: { en: 'Note' } });
    mkdirSync(join(directory, 'pages', 'projects'), { recursive: true });
    writeFileSync(join(directory, 'pages', 'projects', 'index.en.md'), '## Project\n\n[Read more](https://example.com)');
    mkdirSync(join(directory, 'pages', 'about'), { recursive: true });
    writeFileSync(join(directory, 'pages', 'about', 'index.en.md'), 'About');
    const loaded = loadContent(directory);
    expect(loaded.sections).toEqual({ writing: false, games: false, gallery: false, notes: false, projects: false, about: false });
    expect([loaded.articles, loaded.games, loaded.gallery, loaded.notes]).toEqual([[], [], [], []]);
    expect(publicRoutes(loaded).pages.map(page => page.route)).toEqual(['', '']);
    expect(resolveTranslation(loaded.projects, 'zh')).toEqual({ body: '## Project\n\n[Read more](https://example.com)', locale: 'en', fallback: true });

    write(['site.json'], { ...site, sections: { ...site.sections, writing: { enabled: true }, gallery: { enabled: true } } });
    const restored = loadContent(directory);
    expect(restored.articles[0].category).toBe('field-notes');
    expect(restored.gallery[0].category).toBe('night');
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

it('exports public-only robots, llms and metadata with escaped structured data', { timeout: 30000 }, async () => {
  const { exportSite } = await import('../engine.ts');
  const { readdirSync } = await import('node:fs');
  const directory = blankSite();
  const site = JSON.parse(readFileSync(join(directory, 'site.json'), 'utf8'));
  site.url = 'https://example.test';
  site.bilingual = true;
  site.comments = { enabled: true };
  write(['site.json'], site);
  write(['.cairn', 'local-settings.json'], { comments: { sessionSecret: 'private-comment-sentinel' } });
  mkdirSync(join(directory, 'assets'));
  cpSync(join(demo, 'assets', 'pine.jpg'), join(directory, 'assets', 'pine.jpg'));
  bundle('articles', 'visible', { title: { zh: '可见 <文章>', en: 'Visible' }, date: '2026-12-01', category: 'essay', cover: '../../assets/pine.jpg' }, '公开正文', 'Public content');
  bundle('articles', 'private-draft', { title: { zh: '不公开' }, date: '2026-12-01', category: 'essay', status: 'draft' }, '草稿');
  const dist = join(directory, 'dist');
  await exportSite(directory, dist);
  expect(readFileSync(join(dist, 'robots.txt'), 'utf8')).toContain('Disallow: /api/\n\nSitemap: https://example.test/sitemap-index.xml');
  const llms = readFileSync(join(dist, 'llms.txt'), 'utf8');
  expect(llms).toContain('https://example.test/writing/visible/');
  expect(llms).toContain('https://example.test/en/writing/visible/');
  expect(llms).not.toMatch(/private-draft|\/gallery\/|\/games\//);
  const html = readFileSync(join(dist, 'writing', 'visible', 'index.html'), 'utf8');
  expect(html).toContain('property="og:url" content="https://example.test/writing/visible/"');
  expect(html).toContain('name="twitter:card"');
  expect(html).toContain('property="og:image" content="https://example.test/assets/pine.jpg"');
  expect(html).toContain('name="twitter:image" content="https://example.test/assets/pine.jpg"');
  const json = html.match(/<script[^>]+type="application\/ld\+json"[^>]*>(.*?)<\/script>/s)![1];
  expect(json).toContain('\\u003c');
  expect(JSON.parse(json)).toMatchObject({ '@type': 'BlogPosting', url: 'https://example.test/writing/visible/', image: 'https://example.test/assets/pine.jpg' });
  expect(JSON.parse(readFileSync(join(dist, 'cairn-comment-paths.json'), 'utf8'))).toEqual({ 'article:visible': '/writing/visible/' });
  for (const file of readdirSync(dist, { recursive: true }) as string[]) {
    if (/\.(html|xml|txt)$/.test(file)) expect(readFileSync(join(dist, file), 'utf8')).not.toContain('private-comment-sentinel');
  }
});

it('blocks public export of two articles sharing a discussion', () => {
  blankSite();
  const data = { title: { zh: '文章' }, date: '2026-12-01', category: 'essay', commentThread: 'shared' };
  bundle('articles', 'one', data, '正文');
  bundle('articles', 'two', data, '正文');
  expect(() => loadContent(fixture)).toThrow('同一讨论标识 shared');
});
