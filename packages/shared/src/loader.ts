import { themeSchema, themeCss, safeThemeCss } from './theme.ts';
import { sectionVisibility } from './schemas.ts';
import type { Section } from './sections.ts';
import { writingPages } from './sections.ts';
import { compareGames, parseContent, resolveMedia, resolveTranslation } from './content.ts';
import type { DraftEntry, SiteContent } from './content.ts';
import { copyFileSync, existsSync, linkSync, readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { z } from 'zod';
import {
  albumSchema, articleSchema, gameSchema, locales, localize, mediaSchema,
  noteSchema, nowSchema, siteSchema,
} from './schemas.ts';
import type { Locale, Media, Note } from './schemas.ts';
import { albumFramesFromMarkdown, articleDescriptions, articleImageIssue, bundleFiles, mediaReferenceFile, mediaReferences, missingMarkdownImages, parseBundle, parseMarkdown, parseMarkdownFile, readingMinutes } from './markdown.ts';

export const repositoryRoot = resolve(import.meta.dirname, '..', '..', '..');
export const exampleContentDirectory = join(repositoryRoot, 'examples', 'content');
export function contentDirectory(value = process.env.CAIRN_CONTENT_DIR): string {
  return resolve(repositoryRoot, value?.trim() || exampleContentDirectory);
}

export const contentAssetPath = (directory: string, file: string) => join(directory, 'assets', file);
export function linkOrCopy(source: string, destination: string) {
  try { linkSync(source, destination); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw error;
    copyFileSync(source, destination);
  }
}

export function localMediaPath(directory: string, item: Media) {
  const file = contentAssetPath(directory, item.file);
  if (existsSync(file)) return file;
}

type Translations = Partial<Record<Locale, string>>;

function readJson<T>(schema: z.ZodType<T>, path: string): T {
  let input: unknown;
  try {
    input = JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, ''));
  } catch (error) {
    throw new Error(`${path}: ${error instanceof Error ? error.message : error}`);
  }
  return parseContent(schema, input, path);
}

function list(directory: string) {
  return existsSync(directory) ? readdirSync(directory, { withFileTypes: true }) : [];
}

function readBundle(directory: string): Translations {
  return Object.fromEntries(locales.flatMap(locale => {
    const path = join(directory, bundleFiles[locale]);
    return existsSync(path) ? [[locale, readFileSync(path, 'utf8')]] : [];
  }));
}

const pageBodies = (files: Translations): Translations => Object.fromEntries(locales.flatMap(locale => {
  const body = parseMarkdownFile(files[locale] ?? '').body.trim();
  return body ? [[locale, body]] : [];
}));

function unique<T>(entries: T[], key: (entry: T) => string, source: string) {
  const ids = new Set<string>();
  for (const entry of entries) {
    const value = key(entry);
    if (ids.has(value)) throw new Error(`${source}: duplicate identifier "${value}"`);
    ids.add(value);
  }
  return ids;
}

export function loadAllContent(directory = contentDirectory()) {
  const rows = <T extends { id: string }>(collection: string, schema: z.ZodType<T>) => {
    const collectionDir = join(directory, collection);
    return list(collectionDir).filter(entry => entry.isFile() && entry.name.endsWith('.json'))
      .map(entry => readJson(schema, join(collectionDir, entry.name)));
  };
  const site = readJson(siteSchema, join(directory, 'site.json'));
  const nowPath = join(directory, 'now.json');
  const now = existsSync(nowPath) ? readJson(nowSchema, nowPath) : [];
  const writing = <T extends { status: string }>(collection: string, schema: z.ZodType<T>) =>
    list(join(directory, collection)).filter(entry => entry.isDirectory())
    .flatMap(entry => {
      const folder = join(directory, collection, entry.name);
      const files = readBundle(folder);
      if (files.zh === undefined) return [];
      const bundle = parseBundle(entry.name, files);
      const data = parseContent(schema, bundle.data, join(folder, bundleFiles.zh));
      return [{ ...data, body: bundle.body, files }];
    });
  const articles = writing('articles', articleSchema);
  const games = rows('games', gameSchema);
  const gallery = writing('gallery', albumSchema);
  const notes = rows('notes', noteSchema);
  const pages = { about: readBundle(join(directory, 'pages', 'about')), projects: readBundle(join(directory, 'pages', 'projects')) };
  const projects = pageBodies(pages.projects);
  const media = rows('media', mediaSchema);
  const about = pageBodies(pages.about);
  for (const [collection, entries, categories] of [
    ['articles', articles, site.articleCategories], ['gallery', gallery, site.albumCategories],
  ] as const) {
    const categoryIds = new Set(categories.map(category => category.id));
    for (const entry of entries) {
      if (!categoryIds.has(entry.category)) throw new Error(`${collection}/${entry.id}: unknown category "${entry.category}"`);
    }
  }
  return { directory, site, now, articles, games, gallery, notes, projects, media, about, pages };
}

export function compareNotes(a: Note, b: Note) {
  return b.date.localeCompare(a.date) || (b.createdAt ?? '').localeCompare(a.createdAt ?? '') || b.id.localeCompare(a.id);
}

export function loadContent(directory = contentDirectory(), { draft, preview = false, base, draftMedia }: {
  draft?: DraftEntry; preview?: boolean; base?: SiteContent; draftMedia?: Media[];
} = {}): SiteContent {
  const caseInsensitive = process.platform === 'win32';
  function readDraft() {
    const files = readBundle(join(directory, draft!.kind, draft!.slug));
    if (files.zh === undefined) return { articles: [], gallery: [] };
    const bundle = parseBundle(draft!.slug, files);
    return draft!.kind === 'articles'
      ? { articles: [{ ...articleSchema.parse(bundle.data), body: bundle.body, files }], gallery: [] }
      : { articles: [], gallery: [{ ...albumSchema.parse(bundle.data), body: bundle.body, files }] };
  }
  const { site, now, articles, games, gallery, notes, projects, media, about } = base && draft
    ? { ...base, ...readDraft(), now: [], games: [], notes: [], media: draftMedia ?? base.media } : loadAllContent(directory);
  const visible = <T extends { status: string }>(entries: T[]) =>
    entries.filter(entry => entry.status === 'published');
  if (!preview) {
    const missing = (id: string, label: string, fields: (false | string)[]) => {
      const names = fields.filter(Boolean).join('、');
      return names ? [`${label}（${id}）缺少${names}，请补全或勾为草稿`] : [];
    };
    const issues = [
      ...([[articles, '未命名文章'], [gallery, '未命名影集']] as const).flatMap(([entries, fallback]) =>
        entries.filter(entry => entry.status === 'published').flatMap(entry => missing(entry.id, localize(entry.title, 'zh') || fallback, [
          !localize(entry.title, 'zh') && '标题', !Object.values(entry.body).some(text => text.trim()) && '正文',
        ]))),
      ...visible(games).flatMap(entry => missing(entry.id, localize(entry.title, 'zh') || '未命名游戏', [
        !localize(entry.title, 'zh') && '名称',
      ])),
      ...visible(notes).flatMap(entry => missing(entry.id, '无内容动态', [!localize(entry.text, 'zh') && !entry.images.length && '内容'])),
    ];
    if (issues.length) throw Object.assign(new Error(issues.join('\n')), { statusCode: 400 });
  }
  const articleIds = unique(articles, entry => entry.id, 'articles');
  const gameIds = unique(games, entry => entry.id, 'games');
  unique(media, entry => entry.id, 'media');
  unique(articles, entry => entry.slug, 'articles');
  unique(gallery, entry => entry.slug, 'gallery');
  for (const [name, entries] of Object.entries({ now, gallery, notes })) {
    unique<{ id: string }>(entries, entry => entry.id, name);
  }

  const byDate = (a: { date: string }, b: { date: string }) => b.date.localeCompare(a.date);
  const visibleSection = (section: Section) => sectionVisibility(site, section).enabled;
  const visibleArticles = visibleSection('writing') ? visible(articles) : [];
  if (!preview) {
    const threads = new Map<string, string>();
    for (const article of visibleArticles) {
      const id = article.commentThread ?? article.slug;
      if (threads.has(id)) throw new Error(`文章 ${threads.get(id)} 与 ${article.slug} 使用同一讨论标识 ${id}`);
      threads.set(id, article.slug);
    }
  }
  const visibleAlbums = visibleSection('gallery') ? visible(gallery) : [];
  const visibleGames = visibleSection('games') ? visible(games) : [];
  const visibleNow = visible(now);
  const publicNotes = visibleSection('notes') ? visible(notes).sort(compareNotes) : [];
  const draftArticle = draft?.kind === 'articles' ? articles.find(entry => entry.slug === draft.slug && entry.status === 'draft') : undefined;
  const draftAlbum = draft?.kind === 'gallery' ? gallery.find(entry => entry.slug === draft.slug && entry.status === 'draft') : undefined;
  for (const [kind, entries] of [['games', visibleGames], ['now', visibleNow]] as const) {
    for (const entry of entries) {
      if (entry.postId && !articleIds.has(entry.postId)) throw new Error(`${kind}/${entry.id}: postId "${entry.postId}" was not found in articles`);
      if ('gameId' in entry && entry.gameId && !gameIds.has(entry.gameId)) throw new Error(`${kind}/${entry.id}: gameId "${entry.gameId}" was not found in games`);
    }
  }
  const mediaById = new Map(media.map(item => [item.id, item]));
  for (const note of notes) {
    const frames = note.images;
    if (frames.length > 9 || frames.length > 1 && frames.some(frame => mediaById.get(frame.mediaId)?.kind === 'video')) {
      throw new Error(`notes/${note.id}: 动态仅支持 1–9 张图片，或 1 段视频`);
    }
  }
  const mediaByFile = new Map(media.map(item => [item.file, item]));
  const referencedIds = new Set<string>();
  const referencedFiles = new Set<string>();
  const addReferences = (data: unknown, documents: Parameters<typeof mediaReferences>[1], folder: string) => {
    const refs = mediaReferences(data, documents, folder, mediaById, mediaByFile, caseInsensitive);
    for (const id of refs.ids) referencedIds.add(id);
    for (const file of refs.files) referencedFiles.add(file);
  };
  const publicDocuments = (body: Translations) => site.bilingual ? Object.values(body) : [resolveTranslation(body, 'zh').body];
  const prepare = <T extends { body: Translations }>(entry: T) => ({ entry,
    markdown: {
      zh: entry.body.zh?.trim() ? parseMarkdown(entry.body.zh) : undefined,
      en: entry.body.en?.trim() ? parseMarkdown(entry.body.en) : undefined,
    },
  });
  const articleDocuments = visibleArticles.map(prepare);
  const albumDocuments = visibleAlbums.map(prepare);
  const draftArticleDocument = draftArticle && prepare(draftArticle);
  const draftAlbumDocument = draftAlbum && prepare(draftAlbum);
  const publicTrees = ({ entry, markdown }: ReturnType<typeof prepare>) =>
    (site.bilingual ? Object.values(markdown) : [markdown[resolveTranslation(entry.body, 'zh').locale]])
      .filter(tree => tree !== undefined);
  if (!base) addReferences({ avatarMediaId: site.avatarMediaId, hero: site.hero, visibleGames }, [], '');
  for (const note of publicNotes) {
    addReferences(note.images, preview ? [] : publicDocuments(note.text).map(parseMarkdown), 'notes');
  }
  for (const [folder, documents] of [['articles', articleDocuments], ['gallery', albumDocuments]] as const) {
    for (const document of documents) addReferences({ cover: document.entry.cover }, publicTrees(document), `${folder}/${document.entry.slug}`);
  }
  for (const page of writingPages) if (!base && visibleSection(page)) {
    addReferences(null, publicDocuments(page === 'about' ? about : projects), `pages/${page}`);
  }
  for (const id of referencedIds) {
    if (!resolveMedia(id, mediaById)) throw new Error(`media/${id}: 找不到媒体或视频封面`);
  }
  const assetPaths = base?.assetPaths ?? new Map<string, string>();
  for (const file of referencedFiles) {
    const item = mediaByFile.get(file);
    if (item?.url && !preview) continue;
    const path = contentAssetPath(directory, file);
    if (!existsSync(path)) {
      if (item?.url) continue;
      throw new Error(`assets/${file}: 找不到媒体文件`);
    }
    assetPaths.set(file, path);
  }
  if (preview) for (const note of publicNotes) {
    const refs = mediaReferences(null, publicDocuments(note.text).map(parseMarkdown), 'notes', mediaById, mediaByFile, caseInsensitive);
    for (const id of refs.ids) referencedIds.add(id);
    for (const file of refs.files) {
      if (assetPaths.has(file)) continue;
      const path = contentAssetPath(directory, file);
      if (existsSync(path)) assetPaths.set(file, path);
    }
  }
  const draftAssetPaths = new Map<string, string>();
  const draftBundle = draftArticleDocument ?? draftAlbumDocument;
  if (draft && draftBundle) {
    const refs = mediaReferences({ cover: draftBundle.entry.cover }, publicTrees(draftBundle),
      `${draft.kind}/${draft.slug}`, mediaById, mediaByFile, caseInsensitive);
    for (const id of refs.ids) referencedIds.add(id);
    for (const file of refs.files) {
      const item = mediaByFile.get(file);
      const path = item ? localMediaPath(directory, item) : contentAssetPath(directory, file);
      if (path && !assetPaths.has(file) && existsSync(path)) draftAssetPaths.set(file, path);
    }
  }
  const hasAsset = (file: string) => assetPaths.has(file) || draftAssetPaths.has(file);
  const publicMedia = base ? [...new Map([...base.media, ...media.filter(item => referencedIds.has(item.id) && (item.url || hasAsset(item.file)))].map(item => [item.id, item])).values()]
    : media.filter(item => referencedIds.has(item.id) && (item.url || hasAsset(item.file)));
  const availableMedia = new Map(publicMedia.map(item => [item.id, item]));
  const coverId = (cover: string | undefined, folder: string) => {
    const file = cover && mediaReferenceFile(cover, folder, mediaByFile, caseInsensitive);
    if (!file) return undefined;
    const item = mediaByFile.get(file);
    return item ? resolveMedia(item.id, availableMedia)?.item.id : hasAsset(file) ? file : undefined;
  };
  const byOrder = (a: { order: number; id: string }, b: { order: number; id: string }) => a.order - b.order || a.id.localeCompare(b.id);
  const albumView = ({ entry: { files, ...album }, markdown }: typeof albumDocuments[number]) => {
    const items = albumFramesFromMarkdown(markdown, site.bilingual, mediaByFile, caseInsensitive)
      .filter(({ mediaId }) => resolveMedia(mediaId, availableMedia) || hasAsset(mediaId));
    return { ...album, items, coverMediaId: coverId(album.cover, `gallery/${album.slug}`) ?? items[0]?.mediaId,
      title: album.title.zh || album.title.en ? album.title : { zh: '未命名影集', en: 'Untitled Album' } };
  };
  const articleView = ({ entry: { files, ...article }, markdown }: typeof articleDocuments[number]) => {
    const body = { ...article.body };
    for (const locale of site.bilingual ? locales : [resolveTranslation(body, 'zh').locale]) {
      const text = body[locale];
      const tree = markdown[locale];
      if (!text || !tree) continue;
      if (preview || article.status === 'draft') {
        body[locale] = missingMarkdownImages(tree).reverse().reduce((result, { name, start, end }) =>
          `${result.slice(0, start)}${locale === 'en' ? 'Missing image' : '缺少图片'} · ${name.replace(/[\\`*_[\]<>]/g, '\\$&')}${result.slice(end)}`, text);
      } else {
        const issue = articleImageIssue(tree, locale);
        if (issue) throw new Error(`articles/${article.id}/${bundleFiles[locale]}: ${issue}`);
      }
    }
    const documents = {
      zh: body.zh === article.body.zh ? markdown.zh : parseMarkdown(body.zh),
      en: body.en === article.body.en ? markdown.en : parseMarkdown(body.en),
    };
    const readMinutes: Partial<Record<Locale, number>> = {};
    if (site.showReadTime) for (const locale of locales) {
      if (documents[locale]) readMinutes[locale] = readingMinutes(documents[locale], locale);
    }
    const title = article.title.zh || article.title.en ? article.title : article.status === 'draft'
      ? { zh: '未命名草稿', en: 'Untitled Draft' } : { zh: '未命名文章', en: 'Untitled Article' };
    return { ...article, body, coverMediaId: coverId(article.cover, `articles/${article.slug}`), title,
      description: articleDescriptions(article.description, documents), readMinutes };
  };
  const drafts = { draftArticle: draftArticleDocument && articleView(draftArticleDocument), draftAlbum: draftAlbumDocument && albumView(draftAlbumDocument) };
  if (base) return { ...base, ...drafts, media: publicMedia, draftAssetPaths };
  const themePath = join(directory, 'theme.json');
  const theme = existsSync(themePath) ? readJson(themeSchema, themePath) : { version: 1 as const };
  const cssPath = join(directory, 'theme.css');
  const appearance = themeCss(theme) + (theme.customCss !== false && existsSync(cssPath) ? safeThemeCss(readFileSync(cssPath, 'utf8')) : '');
  return {
    appearance, density: theme.density ?? 'comfortable', directory, site, about, now: visibleNow, articles: articleDocuments.map(articleView).sort(byDate),
    games: visibleGames.sort(compareGames),
    gallery: albumDocuments.map(albumView).sort(byOrder),
    ...drafts,
    notes: publicNotes, projects, media: publicMedia, assetPaths, draftAssetPaths,
    sections: {
      writing: visibleSection('writing'), games: visibleSection('games'), gallery: visibleSection('gallery'),
      notes: visibleSection('notes') && publicNotes.length > 0, projects: visibleSection('projects') && Object.keys(projects).length > 0,
      about: visibleSection('about') && Object.keys(about).length > 0,
    },
  };
}
