import { randomUUID } from 'node:crypto';
import { closeSync, openSync, readFileSync, readSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { posix, relative, resolve, sep } from 'node:path';
import { parseDocument } from 'yaml';
import { articleSchema, bundleMediaPath, decodeImagePath, imageFilePath, imageReferencePath, localImageReferencePath, markdownReferences, mediaReferenceFile, missingImageName, missingImageUrl, markdownPlainText, parseMarkdown, splitMarkdown } from '@cairn/shared';
import { mediaAlt, obsidianAttachmentReference, obsidianCoverTarget } from '@cairn/shared/markdown';
import type { Locale, Media, Reference } from '@cairn/shared';
import type { LocalSettings, ObsidianImageMatch, ObsidianScanRow } from '../contracts.ts';
import { assertInsideRoot, hash, identifier, lf, StudioError } from './fs-utils.ts';
import { obsidianVaultRoot, r2Configured } from './local-settings.ts';
import { videoExtension } from './media.ts';
import type { MediaLibrary } from './media.ts';
export interface ImportFile { name: string; bytes: Buffer }

const normalizedPath = (path: string) => posix.normalize(path.replaceAll('\\', '/'));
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
export const automaticSource = (path: string) => importNotePath(path) && !path.split('/').slice(0, -1).some(part => /^(日记|diary|journal)$/i.test(part));
const pathKey = (path: string) => path.toLowerCase();

function noteSource(original: string) {
  const { frontmatter, markdownText } = splitMarkdown(lf(original));
  const yaml = frontmatter.replace(/^\uFEFF/, '').trimEnd().split('\n').slice(1, -1).join('\n');
  try {
    const parsed = parseDocument(yaml);
    if (parsed.errors.length) throw parsed.errors[0];
    const value: unknown = parsed.toJS();
    const metadata = value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
    const bodyFrontmatter = Object.hasOwn(metadata, 'cover') && parsed.delete('cover') ? `---\n${parsed.toString()}---\n` : frontmatter;
    return { frontmatter: bodyFrontmatter, markdownText, metadata, invalid: false };
  } catch { return { frontmatter, markdownText, metadata: {}, invalid: true }; }
}
const privateNote = (metadata: Record<string, unknown>) => metadata.private === true || metadata.publish === false;

export function sourceRevision(file: string) {
  const info = statSync(file, { throwIfNoEntry: false });
  return info?.isFile() ? `${info.size}:${info.mtimeMs}` : undefined;
}

function header(file: string) {
  const fd = openSync(file, 'r');
  try {
    const bytes = Buffer.alloc(12);
    return bytes.subarray(0, readSync(fd, bytes, 0, bytes.length, 0));
  } finally { closeSync(fd); }
}

type Asset = { path: string; bytes(): Buffer; size(): number; header(): Buffer; file?: string };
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
    const onDisk = (file: string) => assertInsideRoot(root!, realpathSync(file));
    const asset: Asset = { path, bytes: () => Buffer.isBuffer(value) ? value : readFileSync(onDisk(value)),
      size: () => Buffer.isBuffer(value) ? value.length : statSync(value, { throwIfNoEntry: false })?.size ?? 0,
      header: () => Buffer.isBuffer(value) ? value.subarray(0, 12) : header(onDisk(value)),
      file: typeof value === 'string' ? value : undefined };
    add(exact, path, asset);
    if (prefix && path.startsWith(prefix)) add(exact, path.slice(prefix.length), asset);
    add(names, posix.basename(path), asset);
  }
  return {
    named: (path: string) => names.get(pathKey(posix.basename(path))) ?? [],
    match(note: string, target: string) {
      const nearby = localImageReferencePath(target, note);
      if (!nearby) return [];
      const image = localImageReferencePath(target);
      return exact.get(pathKey(nearby)) ?? (image ? exact.get(pathKey(image)) : undefined) ??
        (image && !imageReferencePath(target).includes('/') ? names.get(pathKey(image)) : undefined) ?? [];
    },
  };
}

export function directoryImportFiles(directory: string, selected?: string[]) {
  directory = realpathSync(directory);
  const files = vaultFiles(directory);
  const paths = selected ?? [...files.keys()].filter(automaticSource);
  const index = fileIndex(files);
  const upload = new Set<string>();
  const ambiguousNames = new Set<string>();
  const sources = new Map<string, Set<string>>();
  for (const path of paths) {
    const file = files.get(path);
    if (!file || !importNotePath(path)) continue;
    const references = new Set([path]);
    sources.set(path, references);
    const { markdownText, metadata } = noteSource(readFileSync(assertInsideRoot(directory, realpathSync(file)), 'utf8'));
    const cover = obsidianCoverTarget(metadata.cover);
    if (cover && !externalCover(cover)) {
      for (const asset of index.match(path, cover)) references.add(asset.path);
    }
    for (const ref of markdownReferences(markdownText)) {
      if (obsidianAttachmentReference(ref)) {
        for (const asset of index.match(path, ref.target)) references.add(asset.path);
      } else if (ref.kind === 'link') {
        const [raw] = decodeImagePath(ref.target).split('#');
        const target = /\.md$/i.test(raw) ? raw : `${raw}.md`;
        if (!target.includes('/') && index.named(target).length > 1) ambiguousNames.add(pathKey(target));
      }
    }
    for (const name of references) upload.add(name);
  }
  return { paths, files: [...upload].map(path => [path, assertInsideRoot(directory, realpathSync(files.get(path)!))] as const), ambiguousNames, sources };
}

function uploadedFiles(files: ImportFile[]) {
  return new Map(files.flatMap(({ name, bytes }) => scopedPath(name.replaceAll('\\', '/')) ? [[normalizedPath(name), bytes] as const] : []));
}
function outerFolder(paths: string[]) {
  const first = paths[0]?.split('/')[0];
  return first && paths.every(path => path.startsWith(`${first}/`)) ? `${first}/` : '';
}

function text(value: unknown) { return typeof value === 'string' ? value.trim() : ''; }
const externalCover = (target: string) => /^(?:https?:\/\/|\/\/)/i.test(target);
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
  const value = target ? `${ref.kind === 'image' ? '!' : ''}[${label}](${target.startsWith('../../assets/') || missingImageName(target) ? target : `<${target}>`}${title})` : label;
  return body.slice(0, ref.start) + value + body.slice(ref.end);
}

type MigrationInput = { paths?: string[] } & ({ files: ImportFile[]; directoryUpload?: boolean; ambiguousNames?: string[] } |
  { directory: string } | { files?: never; directory?: never });
type Match = { ref: Reference; asset?: Asset; revision?: string; url?: string; image?: ObsidianImageMatch; cover?: boolean; siteCover?: string; targetPath?: string };

export class ObsidianMigration {
  readonly id = randomUUID();
  readonly rows: ObsidianScanRow[] = [];
  readonly missingPaths: string[] = [];
  private notes = new Map<string, { digest: string; fullBody: string; frontmatter: string; body: string; metadata: Record<string, unknown>; references: Match[];
    file?: string; revision?: string }>();
  private busy = false;
  private readonly root: 'upload' | 'vault';
  private readonly vaultRoot?: string;
  private readonly sourceIndex: ReturnType<typeof fileIndex>;
  private vaultIndex?: ReturnType<typeof fileIndex>;
  private readonly shelf = new Map<string, Buffer>();
  private readonly attachmentChoices = new Map<string, Map<number, Asset>>();
  private readonly importedMedia = new Map<string, Media>();
  private readonly r2Enabled: boolean;
  private readonly targetRevision: string;
  private readonly appliedCategories = new Map<string, string>();

  private readonly library: MediaLibrary;

  constructor(library: MediaLibrary, settings: LocalSettings, input: MigrationInput) {
    this.library = library;
    this.r2Enabled = r2Configured(settings.r2);
    const store = library.store;
    const articles = store.list('articles');
    const slugs = new Map(articles.map(({ data }) => [data.slug, data.id]));
    const categories = store.site().articleCategories;
    this.targetRevision = this.importTargetRevision();
    const directory = 'directory' in input && input.directory ? realpathSync(input.directory) : undefined;
    const files = 'files' in input ? input.files : undefined;
    this.root = files || directory ? 'upload' : 'vault';
    this.vaultRoot = this.root === 'vault' ? obsidianVaultRoot(settings.obsidianDirectory ?? '') :
      directory || 'directoryUpload' in input && input.directoryUpload ? undefined : settings.obsidianDirectory;
    const root = directory ?? this.vaultRoot;
    const sources = files ? uploadedFiles(files) : vaultFiles(root!);
    const prefix = files && !('directoryUpload' in input && input.directoryUpload) ? outerFolder([...sources.keys()]) : '';
    this.sourceIndex = fileIndex(sources, root, prefix);
    const selected = input.paths ?? [...sources.keys()].filter(path => automaticSource(path.slice(prefix.length)));
    for (const path of [...new Set(selected)].sort()) {
      const source = sources.get(path);
      if (!source || !importNotePath(path.slice(prefix.length))) { this.missingPaths.push(path); continue; }
      const file = typeof source === 'string' ? source : undefined;
      const revision = file && sourceRevision(file);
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
      const stable = text(metadata.id ?? metadata.translationOf);
      const id = `article-${hash(stable || path).slice(0, 24)}`;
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
      if (existingRow) {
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
      const category = categoryMatches.length === 1 ? categoryMatches[0].id : undefined;
      if (!category && sourceCategory) issues.push(`原分类：${sourceCategory}`);
      if (this.rows.some(row => row.id === id && row.locale === locale)) issues.push('来源 ID 与同语言稿件重复');
      const state = issues.length ? 'review' : 'ready';
      this.rows.push({ path, id, revision: '', title, slug, autoSlug, date, dateIssue, category, blocked: invalid || privateNote(metadata),
        previousPath: oldPath(metadata.previousPath ?? metadata.permalink ?? metadata.oldPath ?? metadata.url), sourceCategory: sourceCategory || undefined, state, issues, locale });
      this.notes.set(path, { digest: hash(original), frontmatter, fullBody: markdownText, body, metadata, references: [], file, revision });
    }
    const targets = new Map(this.rows.map(row => [row.path, row] as const));
    const ambiguousNames = new Set('ambiguousNames' in input ? input.ambiguousNames : undefined);
    for (const row of this.rows) {
      const note = this.notes.get(row.path)!;
      const cover = obsidianCoverTarget(note.metadata.cover);
      if (cover) {
        note.references.push({ ref: { kind: 'image', start: -1, end: -1, line: 1, label: '', target: cover },
          cover: true, url: externalCover(cover) ? cover : undefined });
      }
      for (const ref of markdownReferences(note.body)) {
        if (obsidianAttachmentReference(ref) && (ref.kind === 'image' || this.sourceIndex.match(row.path, ref.target).length)) {
          note.references.push({ ref: { ...ref, kind: 'image' } }); continue;
        }
        const [raw, ...fragment] = decodeImagePath(ref.target).split('#');
        const anchor = fragment.join('#');
        const issue = (message: string) => row.issues.push(`第 ${ref.line} 行：${message}「${ref.target}」`);
        if (ref.kind === 'embed' || anchor.startsWith('^')) { issue('暂不支持嵌入或块引用'); note.references.push({ ref }); continue; }
        if (!raw && anchor) { note.references.push({ ref, url: `#${slugify(anchor) || encodeURIComponent(anchor)}` }); continue; }
        const target = /\.md$/i.test(raw) ? raw : `${raw}.md`;
        const nearby = normalizedPath(posix.join(posix.dirname(row.path), target));
        const sameName = !target.includes('/') ? this.sourceIndex.named(target) : [];
        const ambiguous = sameName.length > 1 || ambiguousNames.has(pathKey(target));
        const path = [nearby, target].find(candidate => scopedPath(candidate) && targets.has(candidate)) ??
          (!ambiguous && sameName.length === 1 ? sameName[0].path : undefined);
        const destination = path && !privateNote(this.notes.get(path)?.metadata ?? {}) ? targets.get(path) : undefined;
        if (!destination) { issue(ambiguous ? '同名路径有歧义' : '指向未选入的私人笔记'); note.references.push({ ref }); continue; }
        note.references.push({ ref, url: `${destination.locale === 'en' && store.site().bilingual ? '/en' : ''}/writing/${destination.slug}/${anchor ? `#${encodeURIComponent(anchor.toLowerCase().replace(/\s+/g, '-'))}` : ''}`, targetPath: path });
      }
      if (row.issues.length && row.state !== 'existing') row.state = 'review';
    }
    this.matchImages();
    if (!this.rows.length && !this.missingPaths.length) throw new StudioError(400, '请选择 Markdown 文件');
  }

  private readonly applied = new Set<string>();

  private importTargetRevision() {
    const { store } = this.library;
    const { articleCategories, bilingual } = store.site();
    return hash(JSON.stringify([store.root, articleCategories, bilingual]));
  }

  private matchImages() {
    const { store } = this.library;
    const explicit = fileIndex(this.shelf, undefined, outerFolder([...this.shelf.keys()]));
    const digests = new Map<Asset, string>();
    for (const row of this.rows) {
      if (this.applied.has(row.path)) continue;
      const note = this.notes.get(row.path)!;
      let confirmed: string | undefined;
      let checked = false;
      const images: ObsidianImageMatch[] = [];
      for (const match of note.references) {
        const { ref } = match;
        if (ref.kind !== 'image' || match.url) continue;
        const raw = imageReferencePath(ref.target);
        const image: ObsidianImageMatch = { id: ref.start, line: ref.line, name: raw, alt: mediaAlt(ref.label), state: 'missing', cover: match.cover };
        if (videoExtension(image.name)) image.video = true;
        match.image = image;
        match.asset = undefined;
        match.siteCover = undefined;
        match.revision = undefined;
        const localReference = localImageReferencePath(ref.target, row.path);
        const chosen = this.attachmentChoices.get(row.path)?.get(ref.start);
        const supplied = explicit.match(row.path, ref.target);
        const batch = this.sourceIndex.match(row.path, ref.target);
        let found = chosen ? [chosen] : batch.length === 1 || batch.length > 1 && supplied.length !== 1 ? batch : supplied;
        if (found.length) image.source = chosen || found === supplied ? 'attachments' : this.root === 'vault' ? 'vault' : 'batch';
        if (!found.length && localReference && this.root === 'upload' && this.vaultRoot) {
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
          found = confirmed ? vault.match(confirmed, ref.target) : raw.includes('/') ? vault.match('', ref.target) : [];
          if (found.length) image.source = 'vault';
          if (!confirmed && found.length === 1) image.state = 'suggested';
        }
        if (!found.length && match.cover) {
          const file = mediaReferenceFile(ref.target);
          const registered = file && store.list('media').some(({ data }) => data.file === file && data.kind !== 'video');
          const revision = file ? sourceRevision(store.path(`assets/${file}`)) : undefined;
          if (file && (registered || imageFilePath(file) && revision)) {
            match.siteCover = file;
            match.revision = revision;
            match.image = undefined;
            continue;
          }
        }
        images.push(image);
        if (!localReference) { image.state = 'outside'; continue; }
        if (found.length > 1) image.state = 'ambiguous';
        if (found.length === 1) {
          match.asset = found[0];
          match.revision = match.asset.file && sourceRevision(match.asset.file);
          if (!posix.extname(match.asset.path) && videoExtension(match.asset.path, match.asset.header())) image.video = true;
          image.preview = !image.video;
          if (image.state !== 'suggested') image.state = 'matched';
          if (image.video) {
            const warnings = [match.cover && '封面须为图片', !match.cover && this.library.ffmpegState === 'unavailable' && '需要安装 FFmpeg 才能导入视频',
              !this.r2Enabled && found[0].size() > 25 * 1024 * 1024 && '原视频超过 25 MiB，发布前请留意转码后的大小或启用 R2'];
            image.warning = warnings.filter(Boolean).join('。') || undefined;
          }
        }
      }
      row.images = images;
      const references = note.references.filter(match => match.image || match.siteCover);
      const attachments = references.map(({ asset, image, siteCover, revision }) => {
        if (asset && !digests.has(asset)) digests.set(asset, hash(asset.bytes()));
        return [asset?.path, asset && digests.get(asset), image?.state, siteCover, siteCover && revision];
      });
      row.revision = hash(JSON.stringify([this.targetRevision, row.path, note.digest, attachments]));
    }
  }

  addAttachments(files: ImportFile[], choice?: { path: string; reference: number }) {
    if (this.busy) throw new StudioError(409, '正在写入这批稿件');
    if (choice) {
      const match = this.notes.get(choice.path)?.references.find(({ ref }) => ref.kind === 'image' && ref.start === choice.reference);
      if (!match || files.length !== 1) throw new StudioError(400, '请选择要替换的图片');
      if (match.image?.state === 'outside') throw new StudioError(400, '此媒体引用超出可导入范围，请在正文中替换');
      const file = files[0];
      if (Boolean(match.image?.video && !match.cover) !== Boolean(videoExtension(file.name, file.bytes))) throw new StudioError(400, '请选择与引用类型相同的文件');
      const selections = this.attachmentChoices.get(choice.path) ?? new Map<number, Asset>();
      selections.set(choice.reference, { path: file.name, bytes: () => file.bytes, size: () => file.bytes.length, header: () => file.bytes.subarray(0, 12) });
      this.attachmentChoices.set(choice.path, selections);
    } else for (const [path, bytes] of uploadedFiles(files)) if (imageFilePath(path) || videoExtension(path, bytes) || !posix.extname(path)) this.shelf.set(path, bytes);
    this.matchImages();
  }

  readImage(path: string, reference: number): { name: string; bytes: Buffer } | undefined {
    const match = this.notes.get(path)?.references.find(({ ref }) => ref.kind === 'image' && ref.start === reference);
    if (!match?.asset) return undefined;
    return { name: match.asset.path, bytes: match.asset.bytes() };
  }

  async apply(items: { path: string; revision?: string; category?: string; date?: string; slug?: string }[], commit: (write: () => void) => Promise<void>, acceptSuggestions = false, draft = true) {
    if (this.busy) throw new StudioError(409, '正在写入这批稿件');
    this.busy = true;
    const store = this.library.store;
    const results: { path: string; id: string; error?: string; warnings?: string[] }[] = [];
    const customSlugsById = new Map<string, string>();
    const existingArticles = store.list('articles');
    for (const item of items) {
      const row = this.rows.find(candidate => candidate.path === item.path);
      if (!row) {
        results.push({ path: item.path, id: '', error: item.revision ? '原稿已移除，请重新扫描' : '找不到所选 Markdown 文件' });
        continue;
      }
      if (item.revision && item.revision !== row.revision) {
        results.push({ path: row.path, id: row.id, error: '原稿、附件或目标站点已变化，请重新扫描' });
        continue;
      }
      if (!item.slug) continue;
      const cleaned = item.slug.trim().toLowerCase();
      if (!identifier.safeParse(cleaned).success) {
        results.push({ path: item.path, id: row.id, error: '网址别名只能包含小写字母、数字和横杠 -' });
        continue;
      }
      if (existingArticles.some(article => article.data.slug === cleaned) && !this.rows.some(other => other.id === row.id && other.slug === cleaned && other.state === 'existing')) {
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
    const selectedPaths = new Set(items.filter(item => !results.some(result => result.path === item.path)).map(item => item.path));
    try {
      for (const item of items) {
        if (results.some(result => result.path === item.path)) continue;
        const row = rowByPath.get(item.path);
        if (!row || row.state === 'existing') continue;
        const resolvedSlug = finalSlugFor(row);
        try {
          const note = this.notes.get(row.path)!;
          if (note.file && sourceRevision(note.file) !== note.revision) throw new StudioError(409, '原稿已修改，请重新扫描');
          if (privateNote(note.metadata)) throw new StudioError(400, '原稿已标记为私密，请先明确修改来源设置');
          if (row.blocked) throw new StudioError(400, '请先修正原稿的 YAML');
          const references: { match: Match; digest?: string; save?: Awaited<ReturnType<MediaLibrary['prepareImport']>> }[] = [];
          const warnings: string[] = [];
          for (const match of note.references) {
            const { asset, image } = match;
            if (match.siteCover && sourceRevision(store.path(`assets/${match.siteCover}`)) !== match.revision) {
              throw new StudioError(409, '站点封面已修改，请重新扫描');
            }
            let digest;
            let save;
            if (asset && image && !(match.cover && image.video) && (image.state === 'matched' || acceptSuggestions && image.state === 'suggested')) {
              if (asset.file && sourceRevision(asset.file) !== match.revision) throw new StudioError(409, `附件「${asset.path}」已修改，请重新扫描`);
              const bytes = asset.bytes();
              digest = `${image.video ? 'video' : 'image'}:${hash(bytes)}`;
              try {
                if (!this.importedMedia.has(digest)) save = await this.library.prepareImport(bytes, asset.path);
              } catch (error) {
                if (image.video || !(error instanceof StudioError) || error.statusCode !== 400) throw error;
              }
            }
            if (!match.cover && image?.video && !digest) throw new StudioError(400, `未匹配到视频「${image.name}」，请选择视频文件`);
            references.push({ match, digest, save });
          }
          await commit(() => {
            if (this.importTargetRevision() !== this.targetRevision) throw new StudioError(409, '目标站点导入设置已变化，请重新扫描');
            const entry = store.get('articles', resolvedSlug);
            if (entry && (entry.body?.[row.locale] || !this.appliedCategories.has(row.id))) throw new StudioError(409, '网址已被使用，请更换别名');
            const category = item.category ?? entry?.data.category ?? row.category;
            if (!category) throw new StudioError(400, '请选择迁入分类');
            if (!store.site().articleCategories.some(item => item.id === category)) throw new StudioError(400, '所选分类已不存在，请重新选择');
            const importedCategory = this.appliedCategories.get(row.id);
            if (importedCategory && importedCategory !== category) throw new StudioError(400, '同一篇文章的中英文稿件共用分类');
            let body = note.body;
            let cover = entry?.data.cover;
            for (const { match, digest, save } of references) {
              const { ref, url, image, targetPath } = match;
              let target = match.siteCover ? bundleMediaPath(match.siteCover) : url;
              if (targetPath && rowByPath.has(targetPath)) {
                const destRow = rowByPath.get(targetPath)!;
                if (!selectedPaths.has(targetPath) && !store.get('articles', finalSlugFor(destRow))) {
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
              if (digest && !(match.cover && cover)) {
                const media = this.importedMedia.get(digest) ?? save?.().data;
                if (media) {
                  this.importedMedia.set(digest, media);
                  target = bundleMediaPath(media.file);
                }
              }
              if (match.cover) {
                if (!target && !cover && image) {
                  const reason = image.video ? '封面须为图片' : image.state === 'ambiguous' ? '同名文件有歧义' :
                    image.state === 'outside' ? '引用超出来源目录' : image.state === 'suggested' ? '候选图片尚未确认' :
                      image.state === 'matched' ? '无法读取图片' : '找不到图片';
                  warnings.push(`封面「${image.name}」：${reason}`);
                }
                cover ??= target;
                continue;
              }
              if (ref.kind !== 'embed') body = replaceReference(body, ref, target);
            }
            const subtitle = localized(note.metadata.subtitle, row.locale);
            const description = localized(note.metadata.description ?? note.metadata.summary, row.locale);
            const data = { slug: resolvedSlug, date: item.date ?? row.date, ...entry?.data, category, cover,
              status: entry?.data.status ?? (draft ? 'draft' : 'published'), title: { ...entry?.data.title, [row.locale]: row.title },
              subtitle: subtitle ? { ...entry?.data.subtitle, [row.locale]: subtitle } : entry?.data.subtitle,
              description: { ...entry?.data.description, [row.locale]: description || undefined } };
            store.save('articles', resolvedSlug, { data, body: { [row.locale]: body } }, undefined, { [row.locale]: note.frontmatter });
            if (row.previousPath) store.addRedirects({ [row.previousPath]: `${row.locale === 'en' && store.site().bilingual ? '/en' : ''}/writing/${resolvedSlug}/` });
            this.appliedCategories.set(row.id, category);
            row.slug = resolvedSlug;
            row.state = 'existing';
            this.applied.add(row.path);
            results.push({ path: row.path, id: resolvedSlug, warnings: warnings.length ? warnings : undefined });
          });
        } catch (error) { results.push({ path: row.path, id: row.id, error: (error as Error).message }); }
      }
      return results;
    } finally { this.busy = false; }
  }
}
