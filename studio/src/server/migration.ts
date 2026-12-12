import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, posix, relative, resolve, sep } from 'node:path';
import { parseDocument } from 'yaml';
import { visit } from 'unist-util-visit';
import { articleSchema, markdownPlainText, parseMarkdown, splitMarkdown } from '@cairn/shared';
import type { Locale } from '@cairn/shared';
import type { LocalSettings, ObsidianScanRow } from '../contracts.ts';
import { assertInsideRoot, hash, identifier, lf, readJson, readText, StudioError, writeJson } from './fs-utils.ts';
import { obsidianVaultRoot, privateDirectory } from './local-settings.ts';
import { decodeImagePath, obsidianImage } from './obsidian.ts';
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
const scopedPath = (path: string) => path !== '.' && !path.startsWith('/') && !path.split('/').some(part => part === '..' || part === '.obsidian' || part === '.git' || part === '.cairn') && !/[:\0]/.test(path);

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

function text(value: unknown) { return typeof value === 'string' ? value.trim() : ''; }
function localized(value: unknown, locale: Locale) {
  return typeof value === 'object' && value ? text((value as Record<string, unknown>)[locale]) : text(value);
}
const slugify = (value: string) => value.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
const day = (value: unknown) => text(value).match(/^\d{4}-\d{2}-\d{2}(?=$|[Tt ])/ )?.[0];
const oldPath = (value: unknown) => /^\/(?:[\p{L}\p{N}_%-]+\/)*[\p{L}\p{N}_%.-]+\/?$/u.test(text(value)) ? `/${text(value).slice(1).replace(/\/$/, '')}/` : undefined;
const escapeLabel = (value: string) => value.replace(/[\\[\]]/g, '\\$&');

export type Reference = { start: number; end: number; line: number; target: string; label: string; title?: string | null; kind: 'image' | 'link' | 'embed' };
export function markdownReferences(markdown: string): Reference[] {
  const matches: Reference[] = [];
  const tree = parseMarkdown(markdown);
  const definitions = new Map<string, { url: string; title?: string | null }>();
  visit(tree, 'definition', node => { if (!definitions.has(node.identifier)) definitions.set(node.identifier, node); });
  visit(tree, node => {
    const { start, end } = node.position ?? {};
    if (start?.offset === undefined || end?.offset === undefined) return;
    const source = markdown.slice(start.offset, end.offset);
    if (node.type === 'image' || node.type === 'link' || node.type === 'imageReference' || node.type === 'linkReference') {
      const destination = 'url' in node ? node : definitions.get(node.identifier);
      if (!destination || /^(?:[a-z][\w+.-]*:|\/\/|#)/i.test(destination.url)) return;
      if ((node.type === 'link' || node.type === 'linkReference') && !/\.md(?:#|$)/i.test(destination.url)) return;
      matches.push({ start: start.offset, end: end.offset, line: start.line, target: destination.url,
        label: 'alt' in node ? node.alt ?? '' : markdownPlainText(source), title: destination.title, kind: 'alt' in node ? 'image' : 'link' });
    } else if (node.type === 'text') {
      for (const match of source.matchAll(/(?<![\\\[])!?\[\[([^\]|\n]+)(?:\|([^\]\n]+))?\]\]/g)) {
        const [whole, target, alias] = match;
        const embed = whole.startsWith('!');
        matches.push({ start: start.offset + match.index, end: start.offset + match.index + whole.length,
          line: start.line + source.slice(0, match.index).split('\n').length - 1, target, label: alias ?? (embed ? '' : posix.basename(target.split('#')[0]).replace(/\.md$/i, '')),
          kind: embed ? (obsidianImage(target) ? 'image' : 'embed') : 'link' });
      }
    }
  });
  return matches.sort((a, b) => b.start - a.start);
}

export function replaceReference(body: string, ref: Reference, url?: string) {
  const label = escapeLabel(ref.label);
  const title = ref.title ? ` "${ref.title.replace(/["\\]/g, '\\$&')}"` : '';
  const value = url ? `${ref.kind === 'image' ? '!' : ''}[${label}](<${url}>${title})` : label;
  return body.slice(0, ref.start) + value + body.slice(ref.end);
}

export class ObsidianMigration {
  readonly id = randomUUID();
  readonly rows: ObsidianScanRow[] = [];
  private sources: Map<string, string | Buffer>;
  private notes = new Map<string, { original: string; body: string; metadata: Record<string, unknown>; references: { ref: Reference; path?: string; url?: string }[] }>();
  private busy = false;
  private root: Origin['root'];
  private readonly vaultId?: string;
  private readonly library: MediaLibrary;
  private readonly settings: LocalSettings;

  constructor(library: MediaLibrary, settings: LocalSettings, input: { files: ImportFile[] } | { paths: string[] }) {
    this.library = library;
    this.settings = settings;
    const store = library.store;
    const known = origins(store);
    const articles = store.list('articles');
    const slugs = new Map(articles.map(({ data }) => [data.slug, data.id]));
    const categories = store.site().articleCategories;
    this.root = 'files' in input ? 'upload' : 'vault';
    const vault = 'paths' in input ? obsidianVaultRoot(settings.obsidianDirectory ?? '') : undefined;
    this.vaultId = vault && vaultIdentity(vault);
    this.sources = 'files' in input ? new Map(input.files.map(file => [normalizedPath(file.name), file.bytes]).filter(([name]) => scopedPath(name as string)) as [string, Buffer][])
      : vaultFiles(vault!);
    const scopedOrigins = known.flatMap(record => {
      if (record.vaultId !== this.vaultId) return [];
      if (record.root === this.root) return [record];
      if (this.root === 'vault' && record.root === 'writing') return [{ ...record, path: posix.join(record.subdirectory ?? '', record.path) }];
      return [];
    });
    const selected = 'files' in input ? [...this.sources.keys()] : [...new Set(input.paths)].filter(path => this.sources.has(path));
    const names = new Map<string, string[]>();
    for (const path of this.sources.keys()) {
      const name = posix.basename(path).toLowerCase();
      names.set(name, [...names.get(name) ?? [], path]);
    }
    for (const path of selected.sort()) {
      if (!/\.md$/i.test(path)) continue;
      const original = this.bytes(path).toString('utf8');
      const { frontmatter, markdownText } = splitMarkdown(lf(original));
      const issues: string[] = [];
      const yaml = frontmatter.startsWith('\uFEFF') ? frontmatter.slice(1) : frontmatter;
      const parsed = parseDocument(yaml.split('\n').slice(1, -2).join('\n'));
      let metadata: Record<string, unknown> = {};
      try {
        if (parsed.errors.length) throw parsed.errors[0];
        const value: unknown = parsed.toJS();
        if (value && typeof value === 'object' && !Array.isArray(value)) metadata = value as Record<string, unknown>;
      } catch { issues.push('YAML 无法解析'); }
      if (metadata.private === true || metadata.publish === false) issues.push('原稿标记为私密');
      const locale = /^(en|en-|english)/i.test(text(metadata.locale ?? metadata.lang)) ? 'en' : 'zh';
      const heading = parseMarkdown(markdownText).children.find(node => node.type === 'heading' && node.depth === 1);
      const title = localized(metadata.title, locale) || (heading ? markdownPlainText(markdownText.slice(heading.position?.start.offset, heading.position?.end.offset)) : '') || posix.basename(path, '.md');
      const body = heading?.position && !markdownText.slice(0, heading.position.start.offset).trim() && !localized(metadata.title, locale)
        ? markdownText.slice(heading.position.end.offset).trimStart() : markdownText;
      const previous = scopedOrigins.find(record => record.path === path && record.locale === locale);
      const renamed = !previous && scopedOrigins.filter(record => record.locale === locale && record.original === original && !this.sources.has(record.path));
      if (renamed && renamed.length === 1 && this.root === 'vault') issues.push(`可能从「${renamed[0].path}」改名，请在原文章中重新关联`);
      const stable = text(metadata.id ?? metadata.translationOf);
      const id = previous?.id ?? `article-${hash(`${this.root}:${this.vaultId ? `${this.vaultId}:` : ''}${stable || path}`).slice(0, 24)}`;
      const existing = articles.find(entry => entry.key === id);
      const requestedSlug = text(metadata.slug);
      let slug = existing?.data.slug ?? this.rows.find(row => row.id === id)?.slug ?? (identifier.safeParse(requestedSlug).success ? requestedSlug : slugify(posix.basename(path, '.md')) || id);
      if (slugs.has(slug) && slugs.get(slug) !== id) slug += `-${id.slice(-8)}`;
      slugs.set(slug, id);
      const declaredDates = [metadata.date, metadata.created, metadata.createdAt].flatMap(value => day(value) ?? []);
      const date = declaredDates[0];
      if (new Set(declaredDates).size > 1) issues.push('日期字段不一致，请确认发布日期');
      const validDate = date && articleSchema.safeParse({ id, title: {}, description: {}, slug, date, category: categories[0].id, status: 'draft' }).success;
      if (!validDate) issues.push('请确认发布日期');
      const sourceCategory = text(metadata.category ?? metadata.categories?.toString()) || (Array.isArray(metadata.tags) ? text(metadata.tags[0]) : '');
      const category = categories.find(item => [item.id, item.label.zh, item.label.en].some(value => value?.toLowerCase() === sourceCategory.toLowerCase()))?.id;
      if (sourceCategory && !category) issues.push(`分类待映射：${sourceCategory}`);
      if (this.rows.some(row => row.id === id && row.locale === locale) || existing?.body?.[locale] && !previous) issues.push('来源 ID 与同语言稿件重复');
      if (previous && previous.original !== original && (existing?.body?.[locale] ?? '') !== previous.cairn) issues.push('两边都改过，请从文章属性查看并接力');
      const state = previous?.original === original ? 'existing' : issues.length ? 'review' : 'ready';
      this.rows.push({ path, id, title, slug, date: validDate ? date : new Date().toISOString().slice(0, 10), category: category ?? (!sourceCategory ? categories[0].id : undefined),
        previousPath: oldPath(metadata.permalink ?? metadata.oldPath ?? metadata.url), sourceCategory: sourceCategory || undefined, state, issues, locale });
      this.notes.set(path, { original, body, metadata, references: [] });
    }
    const targets = new Map([...scopedOrigins.filter(record => articles.some(article => article.key === record.id)).map(record =>
      [record.path, { slug: articles.find(article => article.key === record.id)!.data.slug, locale: record.locale }] as const), ...this.rows.map(row => [row.path, row] as const)]);
    for (const row of this.rows) {
      const note = this.notes.get(row.path)!;
      for (const ref of markdownReferences(note.body)) {
        const [raw, ...fragment] = decodeImagePath(ref.target).split('#');
        const anchor = fragment.join('#');
        const issue = (message: string) => row.issues.push(`第 ${ref.line} 行：${message}「${ref.target}」`);
        if (ref.kind === 'embed' || anchor.startsWith('^')) { issue('暂不支持嵌入或块引用'); note.references.push({ ref }); continue; }
        if (!raw && anchor) { note.references.push({ ref, url: `#${slugify(anchor) || encodeURIComponent(anchor)}` }); continue; }
        const target = normalizedPath(ref.kind === 'link' && !/\.md$/i.test(raw) ? `${raw}.md` : raw);
        const nearby = normalizedPath(posix.join(posix.dirname(row.path), target));
        const candidates = target.startsWith('/') ? [] : [nearby, target].filter(path => scopedPath(path) && this.sources.has(path));
        const sameName = !target.includes('/') ? names.get(target.toLowerCase()) ?? [] : [];
        const path = candidates[0] ?? (sameName.length === 1 ? sameName[0] : undefined);
        if (!path) { issue(sameName.length > 1 ? '同名路径有歧义' : ref.kind === 'image' ? '找不到图片' : '找不到笔记'); note.references.push({ ref }); continue; }
        if (ref.kind === 'image') { note.references.push({ ref, path }); continue; }
        const privateNote = this.notes.get(path)?.metadata;
        const destination = privateNote?.private === true || privateNote?.publish === false ? undefined : targets.get(path);
        if (!destination) { issue('指向未选入的私人笔记'); note.references.push({ ref }); continue; }
        note.references.push({ ref, url: `${destination.locale === 'en' && store.site().bilingual ? '/en' : ''}/writing/${destination.slug}/${anchor ? `#${encodeURIComponent(anchor.toLowerCase().replace(/\s+/g, '-'))}` : ''}` });
      }
      const record = originFor(store, row.id, row.locale);
      if (row.state === 'existing' && record && note.references.some(({ path }) => path && hash(this.bytes(path)) !== record.attachments[path])) row.state = 'ready';
      if (row.issues.length && row.state !== 'existing') row.state = 'review';
    }
    if (!this.rows.length) throw new StudioError(400, '请选择 Markdown 文件');
  }

  private bytes(path: string) {
    const item = this.sources.get(path)!;
    return Buffer.isBuffer(item) ? item : readFileSync(item);
  }

  async apply(items: { path: string; category?: string; date?: string }[], redirects = false) {
    if (this.busy) throw new StudioError(409, '正在写入这批稿件');
    this.busy = true;
    const store = this.library.store;
    const results: { path: string; id: string; error?: string }[] = [];
    const importedImages = new Map<string, string>();
    try {
      for (const item of items) {
        const row = this.rows.find(row => row.path === item.path);
        if (!row || row.state === 'existing') continue;
        try {
          const note = this.notes.get(row.path)!;
          if (note.metadata.private === true || note.metadata.publish === false) throw new StudioError(400, '原稿已标记为私密，请先明确修改来源设置');
          const previous = originFor(store, row.id, row.locale);
          const entry = store.get('articles', row.id);
          if (previous?.mode === 'shared') throw new StudioError(409, '稿件已转为共享写作，请打开原稿');
          if (previous && (previous.path !== row.path || previous.root !== this.root || previous.vaultId !== this.vaultId || entry?.body?.[row.locale] !== previous.cairn) || !previous && entry?.body?.[row.locale]) {
            throw new StudioError(409, '已有不同正文，请打开文章核对');
          }
          if (row.issues.some(issue => issue.startsWith('可能从'))) throw new StudioError(409, row.issues.find(issue => issue.startsWith('可能从'))!);
          const category = item.category ?? row.category;
          if (!category) throw new StudioError(400, '请选择迁入分类');
          const assets = new Map<string, Buffer>();
          const attachments: Record<string, string> = {};
          const attachmentMedia: Record<string, string> = {};
          let body = note.body;
          for (const { ref, path, url } of note.references) {
            let target = url;
            const slug = url?.match(/^\/(?:en\/)?writing\/([^/]+)\//)?.[1];
            if (slug && !store.list('articles').some(item => item.data.slug === slug) &&
              !this.rows.some(item => item.slug === slug && items.some(selected => selected.path === item.path))) target = undefined;
            if (path) {
              const bytes = this.bytes(path);
              assets.set(path, bytes);
              const digest = hash(bytes);
              attachments[path] = digest;
              const id = importedImages.get(digest) ?? (await this.library.image(bytes, this.settings.r2)).data.id;
              importedImages.set(digest, id);
              attachmentMedia[path] = id;
              target = `media:${id}`;
            }
            body = replaceReference(body, ref, target);
          }
          const data = entry ? { ...entry.data, category, ...(item.date ? { date: item.date } : {}), title: { ...entry.data.title, [row.locale]: entry.data.title[row.locale] || row.title } }
            : { id: row.id, slug: row.slug, date: item.date ?? row.date, category, status: 'draft', title: { [row.locale]: row.title }, description: { [row.locale]: localized(note.metadata.description ?? note.metadata.summary, row.locale) || undefined } };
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
              if (store.list('articles').some(entry => entry.data.slug === row.slug)) throw new StudioError(409, '网址已被使用，请重新扫描');
              renameSync(temporary.path(`articles/${row.id}`), store.path(`articles/${row.id}`));
            } finally { rmSync(staging, { recursive: true, force: true }); }
          }
          saveOrigin(store, record, assets);
          row.state = 'existing';
          results.push({ path: row.path, id: row.id });
        } catch (error) { results.push({ path: row.path, id: row.id, error: (error as Error).message }); }
      }
      return results;
    } finally { this.busy = false; }
  }
}

export function vaultFile(root: string, source: string) {
  const path = normalizedPath(source);
  if (!scopedPath(path) || !/\.md$/i.test(path)) throw new StudioError(400, '请选择目录内的 Markdown 稿件');
  try { return assertInsideRoot(root, realpathSync(assertInsideRoot(root, path))); }
  catch { throw new StudioError(404, `找不到原稿 ${source}`); }
}
