import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, posix, relative, resolve, sep } from 'node:path';
import { parseDocument } from 'yaml';
import { articleImageIssue, articleSchema, decodeImagePath, imageFilePath, imageReferencePath, localImageReferencePath, markdownReferences, missingImageName, missingImageUrl, missingMarkdownImages, markdownPlainText, parseMarkdown, splitMarkdown } from '@cairn/shared';
import type { Locale, Reference } from '@cairn/shared';
import type { LocalSettings, ObsidianImageMatch, ObsidianScanRow } from '../contracts.ts';
import { assertInsideRoot, hash, identifier, lf, readJson, readText, StudioError, writeJson } from './fs-utils.ts';
import { obsidianVaultRoot, privateDirectory } from './local-settings.ts';
import type { ImportFile } from './obsidian.ts';
import type { MediaLibrary } from './media.ts';
import { ContentStore } from './store.ts';

export type Origin = { id: string; locale: Locale; path: string; root: 'upload' | 'vault' | 'site' | 'writing'; mode: 'copy' | 'relay' | 'shared';
  original: string; cairn: string; attachments: Record<string, string>; previousPath?: string; subdirectory?: string; directoryId?: string;
  vaultId?: string; linkRevision?: string; attachmentMedia?: Record<string, string>; previousCairn?: string; previousOriginal?: string };
export const vaultIdentity = (root: string) => hash(root);
export const originDirectory = '.cairn/obsidian';
export const originPath = (id: string, locale: Locale) => `${originDirectory}/sources/${hash(id)}-${locale}.json`;
export const originalAsset = (digest: string) => `${originDirectory}/attachments/${identifier.parse(digest)}`;
export function originFor(store: ContentStore, id: string, locale: Locale) {
  const file = store.path(originPath(id, locale));
  return existsSync(file) ? readJson(file) as Origin : undefined;
}
export function origins(store: ContentStore) {
  const root = store.path(`${originDirectory}/sources`);
  return existsSync(root) ? readdirSync(root).filter(file => file.endsWith('.json')).map(file => readJson(resolve(root, file)) as Origin)
    .filter(record => existsSync(store.path(store.files('articles', record.id)[0]))) : [];
}
export function saveOrigin(store: ContentStore, record: Origin, assets?: Map<string, Buffer>) {
  privateDirectory(store.root);
  if (assets) for (const [path, digest] of Object.entries(record.attachments)) {
    const file = store.path(originalAsset(digest));
    if (existsSync(file)) continue;
    const bytes = assets.get(path);
    if (!bytes) continue;
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, bytes);
  }
  writeJson(store.path(originPath(record.id, record.locale)), record);
}
export function originFiles(store: ContentStore) {
  return origins(store).flatMap(record => [originPath(record.id, record.locale), ...Object.values(record.attachments).map(originalAsset)]);
}
export const normalizedPath = (path: string) => posix.normalize(path.replaceAll('\\', '/'));
const scopedPath = (path: string) => !!path && path !== '.' && !path.startsWith('/') && !path.split('/').some(part => part.startsWith('.') || part === 'node_modules') && !/[:\0]/.test(path);

export const portablePath = scopedPath;

export function vaultFiles(root: string) {
  const files = new Map<string, string>();
  function walk(directory: string) {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
      const path = resolve(directory, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.isFile()) files.set(relative(root, path).split(sep).join('/'), path);
    }
  }
  walk(root);
  return files;
}

export const importNotePath = (path: string) => /\.md$/i.test(path) && !path.split('/').slice(0, -1).some(part => /^(附件|attachments?)$/i.test(part));
const automaticSource = (path: string) => importNotePath(path) && !path.split('/').slice(0, -1).some(part => /^(日记|diary|journal)$/i.test(part));
const pathKey = (path: string) => path.toLowerCase();

function noteSource(original: string) {
  const { frontmatter, markdownText } = splitMarkdown(lf(original));
  const yaml = frontmatter.replace(/^\uFEFF/, '').trimEnd().split('\n').slice(1, -1).join('\n');
  try {
    const parsed = parseDocument(yaml);
    if (parsed.errors.length) throw parsed.errors[0];
    const value: unknown = parsed.toJS();
    const metadata = value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
    return { frontmatter, markdownText, metadata, invalid: false };
  } catch { return { frontmatter, markdownText, metadata: {}, invalid: true }; }
}
const privateNote = (metadata: Record<string, unknown>) => metadata.private === true || metadata.publish === false;

type Asset = { path: string; bytes(): Buffer };
function fileIndex(values: Map<string, Buffer | string>, root?: string, prefix = '') {
  const exact = new Map<string, Asset[]>();
  const names = new Map<string, Asset[]>();
  function add(index: Map<string, Asset[]>, key: string, asset: Asset) {
    key = pathKey(key);
    const previous = index.get(key) ?? [];
    previous.push(asset);
    index.set(key, previous);
  }
  for (const [path, value] of values) {
    if (!scopedPath(path)) continue;
    const asset: Asset = { path, bytes: () => Buffer.isBuffer(value) ? value : readFileSync(assertInsideRoot(root!, realpathSync(value))) };
    add(exact, path, asset);
    if (prefix && path.startsWith(prefix)) add(exact, path.slice(prefix.length), asset);
    add(names, posix.basename(path), asset);
  }
  return {
    named: (path: string) => names.get(pathKey(posix.basename(path))) ?? [],
    match(note: string, image: string) {
      const nearby = posix.join(posix.dirname(note), image);
      return exact.get(pathKey(nearby)) ?? exact.get(pathKey(image)) ?? (!image.includes('/') ? names.get(pathKey(image)) : undefined) ?? [];
    },
  };
}

function uploadedFiles(files: ImportFile[]) {
  return new Map(files.flatMap(({ name, bytes }) => scopedPath(name.replaceAll('\\', '/')) ? [[normalizedPath(name), bytes] as const] : []));
}
function outerFolder(paths: string[]) {
  const first = paths[0]?.split('/')[0];
  return first && paths.every(path => path.startsWith(`${first}/`)) ? `${first}/` : '';
}

function text(value: unknown) { return typeof value === 'string' ? value.trim() : ''; }
function localized(value: unknown, locale: Locale) {
  return typeof value === 'object' && value ? text((value as Record<string, unknown>)[locale]) : text(value);
}
const slugify = (value: string) => value.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
const localToday = () => {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
};
const day = (value: unknown) => {
  if (value instanceof Date && !Number.isNaN(value.getTime())) return value.toISOString().slice(0, 10);
  return text(value).match(/^\d{4}-\d{2}-\d{2}(?=$|[Tt ])/)?.[0];
};
const filenameDay = (path: string) => posix.basename(path, '.md').match(/(?:^|[^0-9])(\d{4}-\d{2}-\d{2})(?=$|[^0-9])/)?.[1];
const nextUniqueSlug = (base: string, id: string, used: Map<string, string>) => {
  if (!used.has(base) || used.get(base) === id) return base;
  let index = 2;
  while (used.has(`${base}-${index}`) && used.get(`${base}-${index}`) !== id) index++;
  return `${base}-${index}`;
};
const oldPath = (value: unknown) => /^\/(?:[\p{L}\p{N}_%-]+\/)*[\p{L}\p{N}_%.-]+\/?$/u.test(text(value)) ? `/${text(value).slice(1).replace(/\/$/, '')}/` : undefined;
const escapeLabel = (value: string) => value.replace(/[\\[\]]/g, '\\$&');

export { markdownReferences } from '@cairn/shared';
export type { Reference } from '@cairn/shared';

export function replaceReference(body: string, ref: Reference, url?: string) {
  const label = escapeLabel(ref.label);
  const title = ref.title ? ` "${ref.title.replace(/["\\]/g, '\\$&')}"` : '';
  const target = url ?? (ref.kind === 'image' ? missingImageUrl(posix.basename(imageReferencePath(ref.target))) : undefined);
  const value = target ? `${ref.kind === 'image' ? '!' : ''}[${label}](${target.startsWith('media:') || missingImageName(target) ? target : `<${target}>`}${title})` : label;
  return body.slice(0, ref.start) + value + body.slice(ref.end);
}

type MigrationInput = { files: ImportFile[]; paths?: string[] } | { paths: string[] } | { directory: string; paths?: string[] };
type Match = { ref: Reference; asset?: Asset; url?: string; image?: ObsidianImageMatch };

export class ObsidianMigration {
  readonly id = randomUUID();
  readonly rows: ObsidianScanRow[] = [];
  private notes = new Map<string, { original: string; fullBody: string; frontmatter: string; body: string; metadata: Record<string, unknown>; references: Match[] }>();
  private busy = false;
  private readonly root: Origin['root'];
  private readonly vaultId?: string;
  private readonly vaultRoot?: string;
  private readonly sourceIndex: ReturnType<typeof fileIndex>;
  private vaultIndex?: ReturnType<typeof fileIndex>;
  private readonly shelf = new Map<string, Buffer>();
  private readonly attachmentChoices = new Map<string, Map<number, Asset>>();
  private readonly importedImages = new Map<string, string>();
  private readonly appliedCategories = new Map<string, string>();

  private readonly library: MediaLibrary;
  private readonly settings: LocalSettings;

  constructor(library: MediaLibrary, settings: LocalSettings, input: MigrationInput) {
    this.library = library;
    this.settings = settings;
    const store = library.store;
    const known = origins(store);
    const articles = store.list('articles');
    const slugs = new Map(articles.map(({ data }) => [data.slug, data.id]));
    const categories = store.site().articleCategories;
    const directory = 'directory' in input ? realpathSync(input.directory) : undefined;
    this.root = 'files' in input || directory ? 'upload' : 'vault';
    this.vaultRoot = this.root === 'vault' ? obsidianVaultRoot(settings.obsidianDirectory ?? '') : settings.obsidianDirectory;
    this.vaultId = this.root === 'vault' ? vaultIdentity(this.vaultRoot!) : undefined;
    const root = directory ?? this.vaultRoot;
    const sources = 'files' in input ? uploadedFiles(input.files) : vaultFiles(root!);
    const prefix = 'files' in input ? outerFolder([...sources.keys()]) : '';
    this.sourceIndex = fileIndex(sources, root, prefix);
    const selected = input.paths ?? [...sources.keys()].filter(path => automaticSource(path.slice(prefix.length)));
    const scopedOrigins = known.flatMap(record => {
      if (record.vaultId !== this.vaultId) return [];
      if (record.root === this.root) return [record];
      if (this.root === 'vault' && record.root === 'writing') return [{ ...record, path: posix.join(record.subdirectory ?? '', record.path) }];
      return [];
    });
    for (const path of [...new Set(selected)].sort()) {
      const source = sources.get(path);
      if (!source || !importNotePath(path.slice(prefix.length))) continue;
      const original = (Buffer.isBuffer(source) ? source : readFileSync(assertInsideRoot(root!, realpathSync(source)))).toString('utf8');
      const { frontmatter, markdownText, metadata, invalid } = noteSource(original);
      const issues: string[] = [];
      if (invalid) issues.push('YAML 无法解析');
      if (privateNote(metadata)) issues.push('原稿标记为私密');
      const locale = /^(en|en-|english)/i.test(text(metadata.locale ?? metadata.lang)) ? 'en' : 'zh';
      const heading = parseMarkdown(markdownText).children.find(node => node.type === 'heading' && node.depth === 1);
      const title = localized(metadata.title, locale) || (heading ? markdownPlainText(markdownText.slice(heading.position?.start.offset, heading.position?.end.offset)) : '') || posix.basename(path).replace(/\.md$/i, '');
      const body = heading?.position && !markdownText.slice(0, heading.position.start.offset).trim() && !localized(metadata.title, locale)
        ? markdownText.slice(heading.position.end.offset).trimStart() : markdownText;
      const previous = scopedOrigins.find(record => record.path === path && record.locale === locale);
      const renamed = !previous && scopedOrigins.filter(record => record.locale === locale && record.original === original && !sources.has(record.path));
      if (renamed && renamed.length === 1 && this.root === 'vault') issues.push(`可能从「${renamed[0].path}」改名，请在原文章中重新关联`);
      const stable = text(metadata.id ?? metadata.translationOf);
      const id = previous?.id ?? `article-${hash(`${this.root}:${this.vaultId ? `${this.vaultId}:` : ''}${stable || path}`).slice(0, 24)}`;
      const existing = articles.find(entry => entry.key === id);
      const declaredDates = [metadata.date, metadata.created, metadata.createdAt].flatMap(value => day(value) ?? []);
      const nameDate = filenameDay(path);
      const rawDate = declaredDates[0] ?? nameDate ?? localToday();
      const validDate = articleSchema.safeParse({ id, title: {}, description: {}, slug: 'check', date: rawDate, category: categories[0].id, status: 'draft' }).success;
      const date = validDate ? rawDate : localToday();
      const dateIssue = new Set(declaredDates).size > 1 ? '日期字段不一致，已默认取首个日期' : undefined;
      const requestedSlug = text(metadata.slug);
      const explicitSlug = identifier.safeParse(requestedSlug).success ? requestedSlug : undefined;
      const existingRow = this.rows.find(row => row.id === id);
      let slug: string;
      let autoSlug: string | undefined;
      if (existing?.data.slug) {
        slug = existing.data.slug;
      } else if (existingRow) {
        slug = existingRow.slug;
        autoSlug = existingRow.autoSlug;
      } else if (explicitSlug) {
        slug = nextUniqueSlug(explicitSlug, id, slugs);
      } else {
        slug = nextUniqueSlug(date, id, slugs);
        autoSlug = slug;
      }
      slugs.set(slug, id);
      const sourceCategory = text(metadata.category);
      const categoryMatches = categories.filter(item => [item.id, item.label.zh, item.label.en].some(value => value?.trim().toLowerCase() === sourceCategory.toLowerCase()));
      const category = existing?.data.category ?? (categoryMatches.length === 1 ? categoryMatches[0].id : undefined);
      if (!category && sourceCategory) issues.push(`原分类：${sourceCategory}`);
      if (this.rows.some(row => row.id === id && row.locale === locale) || existing?.body?.[locale] && !previous) issues.push('来源 ID 与同语言稿件重复');
      if (previous && previous.original !== original && (existing?.body?.[locale] ?? '') !== previous.cairn) issues.push('两边都改过，请从文章属性查看并接力');
      const state = previous?.original === original ? 'existing' : issues.length ? 'review' : 'ready';
      this.rows.push({ path, id, title, slug, autoSlug, date, dateIssue, category, blocked: invalid || privateNote(metadata),
        previousPath: oldPath(metadata.permalink ?? metadata.oldPath ?? metadata.url), sourceCategory: sourceCategory || undefined, state, issues, locale });
      this.notes.set(path, { original, frontmatter, fullBody: markdownText, body, metadata, references: [] });
    }
    const targets = new Map([...scopedOrigins.filter(record => articles.some(article => article.key === record.id)).map(record =>
      [record.path, { slug: articles.find(article => article.key === record.id)!.data.slug, locale: record.locale }] as const), ...this.rows.map(row => [row.path, row] as const)]);
    for (const row of this.rows) {
      const note = this.notes.get(row.path)!;
      for (const ref of markdownReferences(note.body)) {
        if (ref.kind === 'image') { note.references.push({ ref }); continue; }
        const [raw, ...fragment] = decodeImagePath(ref.target).split('#');
        const anchor = fragment.join('#');
        const issue = (message: string) => row.issues.push(`第 ${ref.line} 行：${message}「${ref.target}」`);
        if (ref.kind === 'embed' || anchor.startsWith('^')) { issue('暂不支持嵌入或块引用'); note.references.push({ ref }); continue; }
        if (!raw && anchor) { note.references.push({ ref, url: `#${slugify(anchor) || encodeURIComponent(anchor)}` }); continue; }
        const target = /\.md$/i.test(raw) ? raw : `${raw}.md`;
        const nearby = normalizedPath(posix.join(posix.dirname(row.path), target));
        const sameName = !target.includes('/') ? this.sourceIndex.named(target) : [];
        const path = [nearby, target].find(candidate => scopedPath(candidate) && targets.has(candidate)) ??
          (sameName.length === 1 ? sameName[0].path : undefined);
        const destination = path && !privateNote(this.notes.get(path)?.metadata ?? {}) ? targets.get(path) : undefined;
        if (!destination) { issue(sameName.length > 1 ? '同名路径有歧义' : '指向未选入的私人笔记'); note.references.push({ ref }); continue; }
        note.references.push({ ref, url: `${destination.locale === 'en' && store.site().bilingual ? '/en' : ''}/writing/${destination.slug}/${anchor ? `#${encodeURIComponent(anchor.toLowerCase().replace(/\s+/g, '-'))}` : ''}`, targetPath: path } as Match & { targetPath?: string });
      }
      if (row.issues.length && row.state !== 'existing') row.state = 'review';
    }
    this.matchImages();
    if (!this.rows.length) throw new StudioError(400, '请选择 Markdown 文件');
  }

  private readonly applied = new Set<string>();

  private matchImages() {
    const explicit = fileIndex(this.shelf, undefined, outerFolder([...this.shelf.keys()]));
    for (const row of this.rows) {
      if (this.applied.has(row.path)) continue;
      const note = this.notes.get(row.path)!;
      let confirmed: string | undefined;
      let checked = false;
      const images: ObsidianImageMatch[] = [];
      for (const match of note.references) {
        const { ref } = match;
        if (ref.kind !== 'image') continue;
        const raw = localImageReferencePath(ref.target);
        const image: ObsidianImageMatch = { id: ref.start, line: ref.line, name: raw ?? imageReferencePath(ref.target), alt: ref.label, state: 'missing' };
        match.image = image;
        match.asset = undefined;
        images.push(image);
        if (!raw) { image.state = 'outside'; continue; }
        const chosen = this.attachmentChoices.get(row.path)?.get(ref.start);
        const supplied = explicit.match(row.path, raw);
        const batch = this.sourceIndex.match(row.path, raw);
        let found = chosen ? [chosen] : batch.length === 1 || batch.length > 1 && supplied.length !== 1 ? batch : supplied;
        if (found.length) image.source = chosen || found === supplied ? 'attachments' : this.root === 'vault' ? 'vault' : 'batch';
        if (!found.length && this.root === 'upload' && this.vaultRoot) {
          const root = obsidianVaultRoot(this.vaultRoot);
          const vault = this.vaultIndex ??= fileIndex(vaultFiles(root), root);
          if (!checked) {
            checked = true;
            const candidates = vault.named(row.path).filter(candidate => {
              if (!automaticSource(candidate.path) || !note.fullBody.trim()) return false;
              const original = noteSource(candidate.bytes().toString('utf8'));
              return !original.invalid && !privateNote(original.metadata) && original.markdownText === note.fullBody;
            });
            if (candidates.length === 1) confirmed = candidates[0].path;
          }
          found = confirmed ? vault.match(confirmed, raw) : raw.includes('/') ? vault.match('', raw) : [];
          if (found.length) image.source = 'vault';
          if (!confirmed && found.length === 1) image.state = 'suggested';
        }
        if (found.length > 1) image.state = 'ambiguous';
        if (found.length === 1) {
          match.asset = found[0];
          image.preview = true;
          if (image.state !== 'suggested') image.state = 'matched';
        }
      }
      row.images = images;
      const origin = row.state === 'existing' && originFor(this.library.store, row.id, row.locale);
      if (origin && origin.mode === 'copy' && note.references.some(({ asset, image }) => asset && image?.state === 'matched' && hash(asset.bytes()) !== origin.attachments[asset.path])) row.state = 'ready';
    }
  }

  addAttachments(files: ImportFile[], choice?: { path: string; reference: number }) {
    if (this.busy) throw new StudioError(409, '正在写入这批稿件');
    if (choice) {
      const match = this.notes.get(choice.path)?.references.find(({ ref }) => ref.kind === 'image' && ref.start === choice.reference);
      if (!match || files.length !== 1) throw new StudioError(400, '请选择要替换的图片');
      const name = localImageReferencePath(match.ref.target);
      if (!name) throw new StudioError(400, '此图片引用超出可导入范围，请在正文中替换');
      const selections = this.attachmentChoices.get(choice.path) ?? new Map<number, Asset>();
      selections.set(choice.reference, { path: name, bytes: () => files[0].bytes });
      this.attachmentChoices.set(choice.path, selections);
    } else for (const [path, bytes] of uploadedFiles(files)) if (imageFilePath(path)) this.shelf.set(path, bytes);
    this.matchImages();
  }

  readImage(path: string, reference: number): { name: string; bytes: Buffer } | undefined {
    const match = this.notes.get(path)?.references.find(({ ref }) => ref.kind === 'image' && ref.start === reference);
    if (!match?.asset) return undefined;
    return { name: match.asset.path, bytes: match.asset.bytes() };
  }

  async apply(items: { path: string; category?: string; date?: string; slug?: string }[], redirects = false, acceptSuggestions = false) {
    if (this.busy) throw new StudioError(409, '正在写入这批稿件');
    this.busy = true;
    const store = this.library.store;
    const results: { path: string; id: string; error?: string }[] = [];
    const customSlugsById = new Map<string, string>();
    const existingArticles = store.list('articles');
    for (const item of items) {
      const row = this.rows.find(candidate => candidate.path === item.path);
      if (!row || !item.slug) continue;
      const cleaned = item.slug.trim().toLowerCase();
      if (!identifier.safeParse(cleaned).success) {
        results.push({ path: item.path, id: row.id, error: '网址别名只能包含小写字母、数字和横杠 -' });
        continue;
      }
      if (existingArticles.some(article => article.key !== row.id && article.data.slug === cleaned)) {
        results.push({ path: item.path, id: row.id, error: `网址别名「${cleaned}」已被其他文章使用` });
        continue;
      }
      customSlugsById.set(row.id, cleaned);
    }
    const finalSlugFor = (row: ObsidianScanRow) => customSlugsById.get(row.id) ?? row.slug;
    const slugOwners = new Map<string, string>();
    for (const item of items) {
      const row = this.rows.find(candidate => candidate.path === item.path);
      if (!row || results.some(result => result.path === item.path)) continue;
      const chosenSlug = finalSlugFor(row);
      const owner = slugOwners.get(chosenSlug);
      if (owner && owner !== row.id) {
        results.push({ path: item.path, id: row.id, error: `批次内存在重复网址别名「${chosenSlug}」` });
      } else {
        slugOwners.set(chosenSlug, row.id);
      }
    }
    const rowByPath = new Map(this.rows.map(row => [row.path, row] as const));
    const selectedPaths = new Set(items.map(item => item.path));
    try {
      for (const item of items) {
        if (results.some(result => result.path === item.path)) continue;
        const row = rowByPath.get(item.path);
        if (!row || row.state === 'existing') continue;
        const resolvedSlug = finalSlugFor(row);
        try {
          const note = this.notes.get(row.path)!;
          if (privateNote(note.metadata)) throw new StudioError(400, '原稿已标记为私密，请先明确修改来源设置');
          const previous = originFor(store, row.id, row.locale);
          const entry = store.get('articles', row.id);
          if (previous?.mode === 'shared') throw new StudioError(409, '稿件已转为共享写作，请打开原稿');
          if (previous && (previous.path !== row.path || previous.root !== this.root || previous.vaultId !== this.vaultId || entry?.body?.[row.locale] !== previous.cairn) || !previous && entry?.body?.[row.locale]) {
            throw new StudioError(409, '已有不同正文，请打开文章核对');
          }
          if (row.issues.some(issue => issue.startsWith('可能从'))) throw new StudioError(409, row.issues.find(issue => issue.startsWith('可能从'))!);
          if (row.blocked) throw new StudioError(400, '请先修正原稿的 YAML');
          const category = item.category ?? entry?.data.category ?? row.category;
          if (!category) throw new StudioError(400, '请选择迁入分类');
          const importedCategory = this.appliedCategories.get(row.id);
          if (importedCategory && importedCategory !== category) throw new StudioError(400, '同一篇文章的中英文稿件共用分类');
          const assets = new Map<string, Buffer>();
          const attachments: Record<string, string> = {};
          const attachmentMedia: Record<string, string> = {};
          let body = note.body;
          for (const match of note.references as (Match & { targetPath?: string })[]) {
            const { ref, asset, url, image, targetPath } = match;
            let target = url;
            if (targetPath && rowByPath.has(targetPath)) {
              const destRow = rowByPath.get(targetPath)!;
              if (!selectedPaths.has(targetPath) && !store.get('articles', destRow.id)) {
                target = undefined;
              } else {
                const anchorPart = url?.includes('#') ? url.slice(url.indexOf('#')) : '';
                target = `${destRow.locale === 'en' && store.site().bilingual ? '/en' : ''}/writing/${finalSlugFor(destRow)}/${anchorPart}`;
              }
            } else {
              const slug = url?.match(/^\/(?:en\/)?writing\/([^/]+)\//)?.[1];
              if (slug && !store.list('articles').some(existingItem => existingItem.data.slug === slug) &&
                !this.rows.some(candidate => finalSlugFor(candidate) === slug && selectedPaths.has(candidate.path))) target = undefined;
            }
            if (asset && (image?.state === 'matched' || acceptSuggestions && image?.state === 'suggested')) {
              const bytes = asset.bytes();
              const digest = hash(bytes);
              try {
                const id = this.importedImages.get(digest) ?? (await this.library.image(bytes, this.settings.r2)).data.id;
                this.importedImages.set(digest, id);
                assets.set(asset.path, bytes);
                attachments[asset.path] = digest;
                attachmentMedia[asset.path] = id;
                target = `media:${id}`;
              } catch (error) {
                if (!(error instanceof StudioError) || error.statusCode !== 400) throw error;
              }
            }
            if (ref.kind !== 'embed') body = replaceReference(body, ref, target);
          }
          if (entry?.data.status === 'published' && articleImageIssue(body, row.locale)) {
            throw new StudioError(400, '补齐原稿的图片后再更新已发布文章');
          }
          body = note.frontmatter + body;
          const data = entry ? { ...entry.data, category, ...(item.date ? { date: item.date } : {}), title: { ...entry.data.title, [row.locale]: entry.data.title[row.locale] || row.title } }
            : { id: row.id, slug: resolvedSlug, date: item.date ?? row.date, category, status: 'draft', title: { [row.locale]: row.title }, description: { [row.locale]: localized(note.metadata.description ?? note.metadata.summary, row.locale) || undefined } };
          const record: Origin = { id: row.id, locale: row.locale, path: row.path, root: this.root, vaultId: this.vaultId, mode: previous?.mode ?? 'copy', original: note.original,
            cairn: body, attachments, attachmentMedia, previousPath: redirects ? row.previousPath : previous?.previousPath };
          if (entry) store.save('articles', row.id, { data, body: { [row.locale]: body } });
          else {
            const staging = store.path(`${originDirectory}/staging/${row.id}`);
            const temporary = new ContentStore(staging);
            try {
              writeJson(temporary.path('site.json'), store.site());
              temporary.save('articles', row.id, { data, body: { [row.locale]: body } });
              mkdirSync(store.path('articles'), { recursive: true });
              if (store.list('articles').some(existingItem => existingItem.data.slug === resolvedSlug)) throw new StudioError(409, '网址已被使用，请更换别名');
              renameSync(temporary.path(`articles/${row.id}`), store.path(`articles/${row.id}`));
              store.invalidate(`articles/${row.id}`);
            } finally { rmSync(staging, { recursive: true, force: true }); }
          }
          saveOrigin(store, record, assets);
          this.appliedCategories.set(row.id, category);
          row.slug = resolvedSlug;
          row.state = 'existing';
          this.applied.add(row.path);
          results.push({ path: row.path, id: row.id });
        } catch (error) { results.push({ path: row.path, id: row.id, error: (error as Error).message }); }
      }
      return results;
    } finally { this.busy = false; }
  }
}

export function vaultFile(root: string, source: string) {
  const path = source.replaceAll('\\', '/');
  if (!scopedPath(path) || !/\.md$/i.test(path)) throw new StudioError(400, '请选择目录内的 Markdown 稿件');
  try { return assertInsideRoot(root, realpathSync(assertInsideRoot(root, path))); }
  catch { throw new StudioError(404, `找不到原稿 ${source}`); }
}

export async function importObsidian(files: ImportFile[], library: MediaLibrary, settings: LocalSettings = {}) {
  const migration = new ObsidianMigration(library, settings, { files });
  const results = await migration.apply(migration.rows.map(({ path }) => ({ path })));
  return results.map(result => {
    if (result.error) return result;
    const row = migration.rows.find(item => item.path === result.path)!;
    const entry = library.store.get('articles', result.id)!;
    const missing = missingMarkdownImages(entry.body?.[row.locale] ?? '').map(image => image.name);
    return { ...result, entry, missing };
  });
}
