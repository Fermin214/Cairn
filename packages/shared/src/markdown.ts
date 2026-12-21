import { locales, localize } from './schemas.ts';
import type { Album, Article, Frame, Game, Locale, Media } from './schemas.ts';
import type { Definition, Nodes, PhrasingContent, Root } from 'mdast';
import { fromMarkdown } from 'mdast-util-from-markdown';
import { gfmFromMarkdown } from 'mdast-util-gfm';
import { gfm } from 'micromark-extension-gfm';
import { SKIP, visit } from 'unist-util-visit';
import { parse, stringify } from 'yaml';

export function parseMarkdown(markdown: string) {
  return fromMarkdown(markdown, { extensions: [gfm()], mdastExtensions: [gfmFromMarkdown()] });
}

type Markdown = string | ReturnType<typeof parseMarkdown>;

export function parseGameEmbedLink(href: string, title?: string | null) {
  const match = /^(?:\/(en\/)?|\.\/)?games\/?#game-([\w-]+)$/.exec(href);
  if (match) return { gameId: match[2], locale: match[1] ? 'en' as const : undefined, customNote: title ?? '' };
}

export function markdownDefinitions(tree: Root) {
  const definitions = new Map<string, Definition>();
  visit(tree, 'definition', node => { if (!definitions.has(node.identifier)) definitions.set(node.identifier, node); });
  return definitions;
}

export function isGameEmbedParagraph(node: Nodes, definitions: ReadonlyMap<string, Definition>) {
  if (node.type !== 'paragraph') return;
  const children = node.children.filter(child => child.type !== 'text' || child.value.trim());
  const [link] = children;
  if (children.length !== 1 || (link.type !== 'link' && link.type !== 'linkReference')) return;
  const target = link.type === 'link' ? link : definitions.get(link.identifier);
  const game = target && parseGameEmbedLink(target.url, target.title);
  if (!game || !target) return;
  const parts: string[] = [];
  visit(link, child => {
    if (child.type === 'text' || child.type === 'inlineCode') parts.push(child.value);
    if (child.type === 'image' || child.type === 'imageReference') parts.push(child.alt ?? '');
  });
  return { ...game, title: parts.join(''), position: node.position, href: target.url, reference: link.type === 'linkReference' };
}

export function formatGameEmbedMarkdown(game: Pick<Game, 'id' | 'title'>, { locale, bilingual, customNote }: { locale: Locale; bilingual: boolean; customNote?: string }) {
  const title = localize(game.title, locale).replace(/[\\\[\]`*_<>~&]/g, '\\$&').replace(/\s+/g, ' ');
  const note = customNote?.replace(/[\r\n]+/g, ' ').replace(/[\\"&]/g, '\\$&');
  return `[${title}](${bilingual && locale === 'en' ? '/en' : ''}/games#game-${game.id}${note ? ` "${note}"` : ''})`;
}

export function markdownGameReferences(body: Markdown) {
  const tree = typeof body === 'string' ? parseMarkdown(body) : body;
  const definitions = markdownDefinitions(tree);
  const references: NonNullable<ReturnType<typeof isGameEmbedParagraph>>[] = [];
  visit(tree, 'paragraph', node => {
    const game = isGameEmbedParagraph(node, definitions);
    if (game) references.push(game);
  });
  return references;
}

export const bundleFiles = { zh: 'index.md', en: 'index.en.md' } as const;
const bundleFieldScopes = {
  category: 'shared', commentThread: 'shared', date: 'shared', status: 'shared', cover: 'shared', featured: 'shared', order: 'shared',
  title: 'localized', subtitle: 'localized', description: 'localized',
} satisfies Record<Exclude<keyof Article | keyof Album, 'id' | 'slug'>, 'shared' | 'localized'>;
const bundleFields = Object.entries(bundleFieldScopes);

export function parseMarkdownFile(value: string) {
  const { frontmatter, markdownText } = splitMarkdown(value);
  const fields: unknown = frontmatter.length > 1 ? parse(frontmatter.trim().split(/\r?\n/).slice(1, -1).join('\n')) : {};
  if (fields != null && (typeof fields !== 'object' || Array.isArray(fields))) throw new Error('YAML Frontmatter 必须是对象');
  return { fields: (fields ?? {}) as Record<string, unknown>, body: markdownText };
}

export function parseBundle(slug: string, files: Partial<Record<Locale, string>>) {
  const zh = parseMarkdownFile(files.zh ?? '');
  const en = parseMarkdownFile(files.en ?? '');
  const data = { ...zh.fields };
  for (const [key, scope] of bundleFields) {
    if (scope !== 'localized') continue;
    if (key === 'subtitle' && !zh.fields[key] && !en.fields[key]) continue;
    data[key] = { zh: zh.fields[key], en: en.fields[key] };
  }
  return { data: { ...data, id: slug, slug }, body: { zh: zh.body, en: en.body } };
}

export function writeBundleFile(data: Record<string, unknown>, locale: Locale, body: string, previous = '', source?: string) {
  const fields = { ...parseMarkdownFile(source ?? '').fields, ...parseMarkdownFile(previous).fields };
  for (const [key, scope] of bundleFields) {
    if (scope === 'localized') fields[key] = (data[key] as Partial<Record<Locale, string>> | undefined)?.[locale];
    else if (locale === 'zh') fields[key] = data[key];
  }
  for (const key of Object.keys(fields)) if (fields[key] === undefined) delete fields[key];
  return Object.keys(fields).length ? `---\n${stringify(fields)}---\n${body}` : body;
}

const missingImagePrefix = 'cairn-missing:';
export const missingImageUrl = (name: string) => missingImagePrefix + encodeURIComponent(name).replaceAll('(', '%28').replaceAll(')', '%29');
export function missingImageName(url: string) {
  if (!url.startsWith(missingImagePrefix)) return;
  try { return decodeURIComponent(url.slice(missingImagePrefix.length)); }
  catch { return url.slice(missingImagePrefix.length); }
}

export function missingMarkdownImages(body: Markdown) {
  if (typeof body === 'string' && !body.includes(missingImagePrefix)) return [];
  const tree = typeof body === 'string' ? parseMarkdown(splitMarkdown(body).markdownText) : body;
  const definitions = new Map<string, string>();
  visit(tree, 'definition', node => { if (!definitions.has(node.identifier)) definitions.set(node.identifier, node.url); });
  const images: { name: string; start: number; end: number }[] = [];
  visit(tree, node => {
    const url = node.type === 'image' ? node.url : node.type === 'imageReference' ? definitions.get(node.identifier) : undefined;
    const name = url && missingImageName(url);
    const start = node.position?.start.offset;
    const end = node.position?.end.offset;
    if (name && start !== undefined && end !== undefined) images.push({ name, start, end });
  });
  return images;
}

export function articleImageIssue(body: Markdown, locale: Locale) {
  const names = [...new Set(missingMarkdownImages(body).map(image => image.name))];
  if (names.length) return `${locale === 'zh' ? '中文' : '英文'}正文缺少图片：${names.join('、')}`;
}

export function markdownMedia(body: Markdown) {
  if (typeof body === 'string' && !body.includes('!')) return [];
  const tree = typeof body === 'string' ? parseMarkdown(body) : body;
  const definitions = new Map<string, { url: string; title?: string | null }>();
  visit(tree, 'definition', node => {
    if (!definitions.has(node.identifier)) definitions.set(node.identifier, node);
  });
  const items: { src: string; alt: string; caption: string }[] = [];
  visit(tree, node => {
    if (node.type !== 'image' && node.type !== 'imageReference') return;
    const reference = node.type === 'image' ? node : definitions.get(node.identifier);
    if (reference) items.push({ src: reference.url, alt: mediaAlt(node.alt), caption: reference.title?.trim() ?? '' });
  });
  return items;
}

export function parseMediaAlt(value?: string | null): { alt: string; width?: number; ratio?: number } {
  const source = (value ?? '').trim();
  const match = /^(?:(.*?)\|)?(\d+(?:\.\d+)?)$/.exec(source);
  if (match) {
    const size = Number(match[2]);
    const alt = (match[1] ?? '').trim();
    if (!match[2].includes('.') && size >= 60 && size <= 1200) return { alt, width: size };
    if (match[2].includes('.') || size === 1) return { alt, ratio: Math.min(1, Math.max(0.15, size)) };
  }
  return { alt: source };
}

export function mediaAlt(value?: string | null) {
  return parseMediaAlt(value).alt;
}

export function albumFramesFromMarkdown(body: Partial<Record<Locale, Markdown>>, bilingual: boolean, mediaByFile: ReadonlyMap<string, Media>, caseInsensitive?: boolean): Frame[] {
  const frames = new Map<string, Frame>();
  const hasChinese = typeof body.zh === 'string' ? body.zh.trim() : body.zh;
  for (const locale of bilingual ? locales : hasChinese ? ['zh'] as const : ['en'] as const) {
    for (const { src, alt, caption } of markdownMedia(body[locale] ?? '')) {
      const file = mediaReferenceFile(src, undefined, mediaByFile, caseInsensitive);
      if (!file) continue;
      const item = mediaByFile.get(file);
      const id = item?.id ?? file;
      const frame = frames.get(id) ?? { mediaId: id, title: {} };
      if (!frame.title[locale] && (alt || caption)) frame.title[locale] = alt || caption;
      if (caption && alt && caption !== alt) frame.note = { ...frame.note, [locale]: caption };
      const exif = item?.exif;
      if (exif) frame.meta = { zh: exif, en: exif };
      frames.set(id, frame);
    }
  }
  return [...frames.values()];
}

export function splitMarkdown(value: string) {
  const frontmatter = value.match(/^\uFEFF?---[ \t]*\r?\n(?:[^\n]*\n)*?---[ \t]*(?:\r?\n|$)/)?.[0] ?? (value.startsWith('\uFEFF') ? '\uFEFF' : '');
  return { frontmatter, markdownText: value.slice(frontmatter.length) };
}

function markdownBlockSlices(markdown: string) {
  const tree = parseMarkdown(markdown);
  const definitions = markdownDefinitions(tree);
  function media(child: PhrasingContent) {
    const image = child.type === 'image' || child.type === 'imageReference';
    const reference = child.type === 'image' || child.type === 'link' ? child
      : child.type === 'imageReference' || child.type === 'linkReference' ? definitions.get(child.identifier) : undefined;
    if (!reference || (!image && !videoFilePath(imageReferencePath(reference.url)))) return;
    return { image, src: reference.url, file: mediaReferenceFile(reference.url), caption: reference.title?.trim() || (image ? mediaAlt(child.alt) : '') };
  }
  function slice(node: Root['children'][number], position = node.position!, item?: ReturnType<typeof media>) {
    const { start, end } = position;
    const lineStart = start.offset! - start.column + 1;
    const from = /^[ \t]*$/.test(markdown.slice(lineStart, start.offset)) ? lineStart : start.offset!;
    const endOffset = end.offset!;
    const trailing = item && /^[ \t]*(?=\r|\n|$)/.exec(markdown.slice(endOffset))?.[0];
    const to = endOffset + (trailing?.length ?? 0);
    return { node, from, to, source: markdown.slice(from, to), item };
  }
  return tree.children.flatMap(node => {
    if (node.type !== 'paragraph') return [slice(node)];
    const children = node.children.filter(child => child.type !== 'text' || child.value.trim());
    const items = children.map(media);
    if ((items.length === 1 && items[0]) || (items.length > 1 && items.every(item => item?.image && item.file))) {
      return children.map((child, index) => slice(node, child.position, items[index]));
    }
    return [slice(node)];
  });
}

type MarkdownBlock = { index: number; source: string; preview: string } &
  ({ kind: 'media'; file?: string; src: string } | { kind: 'text'; type: Root['children'][number]['type'] });

export function parseMarkdownBlocks(markdown: string): MarkdownBlock[] {
  const blocks = markdownBlockSlices(splitMarkdown(markdown).markdownText);
  return blocks.flatMap<MarkdownBlock>(({ node, source, item }, index) => {
    if (node.type === 'definition') return [];
    if (item) {
      const { image, file, src, caption } = item;
      return [{ index, source, kind: 'media', file, src, preview: caption || (!image && markdownPlainText(source)) || file || src }];
    }
    const text = markdownPlainText({ type: 'root', children: [node] }) || source.replace(/\s+/g, ' ').trim();
    return [{ index, source, kind: 'text', type: node.type, preview: [...text].slice(0, 100).join('') }];
  });
}

export function reorderMarkdownBlocks(value: string, orderedIndices: readonly number[]) {
  const { frontmatter, markdownText } = splitMarkdown(value);
  const blocks = markdownBlockSlices(markdownText);
  if (!blocks.length) return value;
  const indices = orderedIndices.concat(blocks.flatMap((block, index) => block.node.type === 'definition' ? [index] : []));
  const ordered = indices.map(index => blocks[index]);
  if (!ordered.length) return frontmatter;
  const newline = markdownText.match(/\r\n|\n|\r/)?.[0] ?? '\n';
  const content = ordered.map((block, index) => {
    const previous = ordered[index - 1];
    const gap = !previous ? markdownText.slice(0, blocks[0].from) : indices[index - 1] + 1 === indices[index]
      ? markdownText.slice(previous.to, block.from) : newline.repeat(2);
    return gap + block.source;
  });
  const result = frontmatter + content.join('') + markdownText.slice(blocks.at(-1)!.to);
  const candidate = splitMarkdown(result);
  const actual = markdownBlockSlices(candidate.markdownText);
  if (candidate.frontmatter === frontmatter && actual.length === ordered.length && actual.every((block, index) => {
    const expected = ordered[index];
    return block.node.type === expected.node.type && block.source === expected.source && block.item?.src === expected.item?.src;
  })) return result;
}

export function markdownBodies(files: Partial<Record<Locale, string>> = {}) {
  return { zh: splitMarkdown(files.zh ?? '').markdownText, en: splitMarkdown(files.en ?? '').markdownText };
}

export function markdownPlainText(body: Markdown) {
  const blocks: string[] = [];
  const tree = typeof body === 'string' ? parseMarkdown(body) : body;
  const definitions = markdownDefinitions(tree);
  for (const block of tree.children) {
    const parts: string[] = [];
    visit(block, node => {
      if (node.type === 'paragraph') {
        const game = isGameEmbedParagraph(node, definitions);
        if (game) { parts.push(' ', game.title, ' ', game.customNote, ' '); return SKIP; }
      }
      if (node.type === 'text' || node.type === 'inlineCode') parts.push(node.value);
      if (node.type === 'break' || node.type === 'paragraph' || node.type === 'tableCell') parts.push(' ');
      if (node.type === 'image' || node.type === 'imageReference' || node.type === 'footnoteDefinition') return SKIP;
    });
    blocks.push(parts.join(''));
  }
  return blocks.join(' ').replace(/\s+/g, ' ').trim();
}

export function markdownSummary(body: Markdown, limit = 160) {
  const source = typeof body === 'string' ? body : markdownPlainText(body);
  const firstLine = source.split(/\r?\n/).find(line => line.trim())?.trim() ?? '';
  const summary = markdownPlainText(firstLine ? parseMarkdown(firstLine) : body);
  return [...summary].slice(0, limit).join('').trimEnd();
}

export function articleDescriptions(description: Partial<Record<Locale, string>>, body?: Partial<Record<Locale, Markdown>>) {
  const result = { ...description };
  for (const locale of locales) {
    if (result[locale]?.trim() || !body?.[locale]) continue;
    const summary = [...markdownPlainText(body[locale])].slice(0, 80).join('').trimEnd();
    if (summary) result[locale] = summary;
  }
  return result;
}

export function countWords(body: Markdown) {
  return (markdownPlainText(body).match(/\p{Script=Han}|[^\p{Script=Han}\s\p{P}\p{S}]+/gu) ?? []).length;
}

export function readingMinutes(body: Markdown, locale: Locale) {
  return Math.max(1, Math.ceil(countWords(body) / (locale === 'zh' ? 400 : 220)));
}

const imageExtension = /\.(avif|gif|heic|heif|jpe?g|png|svg|tiff?|webp)$/i;
export const imageFilePath = (path: string) => imageExtension.test(path);
export const videoFilePath = (path: string) => /\.(mp4|mov|webm)$/i.test(path);

export function decodeImagePath(path: string) {
  try { return decodeURIComponent(path).replaceAll('\\', '/'); }
  catch { return path.replaceAll('%20', ' ').replaceAll('\\', '/'); }
}

export function mediaReferenceFile(src: string, docDir = 'articles/item', mediaByFile?: ReadonlyMap<string, Media>, caseInsensitive?: boolean) {
  if (/^(?:[a-z][\w+.-]*:|\/\/|#)/i.test(src)) return;
  const input = decodeImagePath(src.split(/[?#]/, 1)[0]);
  const segments: string[] = input.startsWith('/') ? [] : docDir.split('/').filter(Boolean);
  for (const part of input.split('/')) {
    if (part === '..') segments.pop();
    else if (part && part !== '.') segments.push(part);
  }
  const [folder, file] = segments;
  if (segments.length !== 2 || folder !== 'assets' || !/^[^./\\:?#\0][^/\\:?#\0]*$/.test(file)) return;
  if (caseInsensitive && mediaByFile && !mediaByFile.has(file)) {
    const folded = file.toLowerCase();
    for (const registered of mediaByFile.keys()) if (registered.toLowerCase() === folded) return registered;
  }
  return file;
}

export function bundleMediaPath(file: string) {
  return `../../assets/${encodeURIComponent(file).replaceAll('(', '%28').replaceAll(')', '%29')}`;
}

export function mediaReferences(data: unknown, documents: readonly Markdown[], docDir: string | undefined, mediaById: ReadonlyMap<string, Media>, mediaByFile: ReadonlyMap<string, Media>, caseInsensitive?: boolean) {
  const ids = new Set<string>();
  const files = new Set<string>();
  const addId = (id: string) => {
    if (ids.has(id)) return;
    ids.add(id);
    const item = mediaById.get(id);
    if (!item) return;
    files.add(item.file);
    if (item.kind === 'video' && item.posterMediaId) addId(item.posterMediaId);
  };
  const addPath = (src: string) => {
    const file = mediaReferenceFile(src, docDir, mediaByFile, caseInsensitive);
    if (!file) return;
    files.add(file);
    const item = mediaByFile.get(file);
    if (item) addId(item.id);
  };
  const scan = (value: unknown) => {
    if (Array.isArray(value)) value.forEach(scan);
    else if (value && typeof value === 'object') for (const [key, field] of Object.entries(value)) {
      if (typeof field === 'string' && (key === 'mediaId' || key.endsWith('MediaId'))) addId(field);
      else if (key === 'cover' && typeof field === 'string') addPath(field);
      else scan(field);
    }
  };
  scan(data);
  for (const document of documents) {
    if (typeof document !== 'string') {
      for (const { src } of markdownMedia(document)) addPath(src);
      continue;
    }
    const { fields, body } = parseMarkdownFile(document);
    if (typeof fields.cover === 'string') addPath(fields.cover);
    for (const { src } of markdownMedia(body)) addPath(src);
  }
  return { ids, files };
}

export function imageReferencePath(target: string) {
  const path = decodeImagePath(target.split('#', 1)[0]);
  const segments = path.split('/').filter(part => part && part !== '.');
  return (path.startsWith('/') ? '/' : '') + segments.join('/');
}

export function localImageReferencePath(target: string, note = '') {
  const path = imageReferencePath(target);
  if (!path || path.startsWith('/') || /[:\0]/.test(path)) return;
  const parts = note.split('/').slice(0, -1);
  for (const part of path.split('/')) {
    if (part === '..') {
      if (!parts.length) return;
      parts.pop();
    } else if (part.startsWith('.') || part === 'node_modules') return;
    else parts.push(part);
  }
  return parts.join('/') || undefined;
}

export function obsidianCoverTarget(value: unknown) {
  const target = typeof value === 'string' ? value.trim() : '';
  return target.match(/^!?\[\[([^\]|]+)(?:\|[^\]]*)?\]\]$/)?.[1].trim() ?? target;
}

export function obsidianAttachmentReference(ref: Reference) {
  return ref.kind === 'image' || ref.kind === 'embed' && !imageReferencePath(ref.target).split('/').at(-1)!.includes('.');
}

export function obsidianImage(path: string) {
  if (/^(?:[\w+-]+:|\/\/|#)/i.test(path)) return;
  const decoded = imageReferencePath(path);
  if (imageFilePath(decoded)) return decoded;
}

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
      const media = 'alt' in node || videoFilePath(imageReferencePath(destination.url));
      if (!media && !/\.md(?:#|$)/i.test(destination.url)) return;
      matches.push({ start: start.offset, end: end.offset, line: start.line, target: destination.url,
        label: 'alt' in node ? node.alt ?? '' : markdownPlainText(source), title: destination.title, kind: media ? 'image' : 'link' });
    } else if (node.type === 'text') {
      for (const match of source.matchAll(/(?<![\\\[])!?\[\[([^\]|\n]+)(?:\|([^\]\n]+))?\]\]/g)) {
        const [whole, target, alias] = match;
        const embed = whole.startsWith('!');
        const size = alias && /^(\d+)(?:x\d+)?$/i.exec(alias.trim());
        matches.push({ start: start.offset + match.index, end: start.offset + match.index + whole.length,
          line: start.line + source.slice(0, match.index).split('\n').length - 1, target, label: embed && size ? `|${size[1]}` : alias || (embed ? '' : target.split('#')[0].replaceAll('\\', '/').split('/').at(-1)!.replace(/\.md$/i, '')),
          kind: embed ? (obsidianImage(target) || videoFilePath(imageReferencePath(target)) ? 'image' : 'embed') : 'link' });
      }
    }
  });
  return matches.sort((a, b) => b.start - a.start);
}
