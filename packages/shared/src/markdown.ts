import { locales } from './schemas.ts';
import type { Frame, Locale, Media } from './schemas.ts';
import { fromMarkdown } from 'mdast-util-from-markdown';
import { gfmFromMarkdown } from 'mdast-util-gfm';
import { gfm } from 'micromark-extension-gfm';
import { SKIP, visit } from 'unist-util-visit';

export function parseMarkdown(markdown: string) {
  return fromMarkdown(markdown, { extensions: [gfm()], mdastExtensions: [gfmFromMarkdown()] });
}

export function markdownMediaId(url: string) {
  return url.startsWith('media:') ? url.slice(6) : undefined;
}

const missingImagePrefix = 'cairn-missing:';
export const missingImageUrl = (name: string) => missingImagePrefix + encodeURIComponent(name).replaceAll('(', '%28').replaceAll(')', '%29');
export function missingImageName(url: string) {
  if (!url.startsWith(missingImagePrefix)) return;
  try { return decodeURIComponent(url.slice(missingImagePrefix.length)); }
  catch { return url.slice(missingImagePrefix.length); }
}

export function missingMarkdownImages(body: string) {
  if (!body.includes(missingImagePrefix)) return [];
  const tree = parseMarkdown(splitMarkdown(body).markdownText);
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

export function articleImageIssue(body: string, locale: Locale) {
  const names = [...new Set(missingMarkdownImages(body).map(image => image.name))];
  if (names.length) return `${locale === 'zh' ? '中文' : '英文'}正文缺少图片：${names.join('、')}`;
}

function markdownMedia(body: string) {
  const tree = parseMarkdown(body);
  const definitions = new Map<string, { url: string; title?: string | null }>();
  visit(tree, 'definition', node => {
    if (!definitions.has(node.identifier)) definitions.set(node.identifier, node);
  });
  const items: { id: string; alt: string; caption: string }[] = [];
  visit(tree, node => {
    if (node.type !== 'image' && node.type !== 'imageReference') return;
    const reference = node.type === 'image' ? node : definitions.get(node.identifier);
    const id = reference && markdownMediaId(reference.url);
    if (id !== undefined) items.push({ id, alt: mediaAlt(node.alt), caption: reference?.title?.trim() ?? '' });
  });
  return items;
}

export function mediaAlt(value?: string | null) {
  return (value ?? '').replace(/^\d+\.\d+$|\|\d+\.\d{2}$/, '').trim();
}

export function extractMarkdownMediaIds(body: string): string[] {
  return [...new Set(markdownMedia(body).map(item => item.id))];
}

export function albumFramesFromMarkdown(body: Partial<Record<Locale, string>>, bilingual = true, media?: ReadonlyMap<string, Media>): Frame[] {
  const frames = new Map<string, Frame>();
  for (const locale of bilingual ? locales : body.zh ? ['zh'] as const : ['en'] as const) {
    for (const { id, alt, caption } of markdownMedia(body[locale] ?? '')) {
      const frame = frames.get(id) ?? { mediaId: id, title: {} };
      if (!frame.title[locale] && (alt || caption)) frame.title[locale] = alt || caption;
      if (caption && alt && caption !== alt) frame.note = { ...frame.note, [locale]: caption };
      const exif = media?.get(id)?.exif;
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

export function markdownBodies(files: Partial<Record<Locale, string>> = {}) {
  return { zh: splitMarkdown(files.zh ?? '').markdownText, en: splitMarkdown(files.en ?? '').markdownText };
}

export function markdownPlainText(body: string) {
  const blocks: string[] = [];
  for (const block of parseMarkdown(body).children) {
    const parts: string[] = [];
    visit(block, node => {
      if (node.type === 'text' || node.type === 'inlineCode') parts.push(node.value);
      if (node.type === 'break' || node.type === 'paragraph' || node.type === 'tableCell') parts.push(' ');
      if (node.type === 'image' || node.type === 'imageReference' || node.type === 'footnoteDefinition') return SKIP;
    });
    blocks.push(parts.join(''));
  }
  return blocks.join(' ').replace(/\s+/g, ' ').trim();
}

export function articleDescriptions(description: Partial<Record<Locale, string>>, body?: Partial<Record<Locale, string>>) {
  const result = { ...description };
  for (const locale of locales) {
    if (result[locale]?.trim() || !body?.[locale]) continue;
    const summary = [...markdownPlainText(body[locale])].slice(0, 80).join('').trimEnd();
    if (summary) result[locale] = summary;
  }
  return result;
}

export function readingMinutes(body: string, locale: Locale) {
  const words = (markdownPlainText(body).match(/\p{Script=Han}|[^\p{Script=Han}\s\p{P}\p{S}]+/gu) ?? []).length;
  return Math.max(1, Math.ceil(words / (locale === 'zh' ? 400 : 220)));
}

const imageExtension = /\.(avif|gif|heic|heif|jpe?g|png|svg|tiff?|webp)$/i;
export const imageFilePath = (path: string) => imageExtension.test(path);

export function decodeImagePath(path: string) {
  try { return decodeURIComponent(path).replaceAll('\\', '/'); }
  catch { return path.replaceAll('%20', ' ').replaceAll('\\', '/'); }
}

export function imageReferencePath(target: string) {
  const path = decodeImagePath(target.split('#', 1)[0]);
  const segments = path.split('/').filter(part => part && part !== '.');
  return (path.startsWith('/') ? '/' : '') + segments.join('/');
}

export function localImageReferencePath(target: string) {
  const path = imageReferencePath(target);
  if (path && !path.startsWith('/') && !/[:\0]/.test(path) &&
    !path.split('/').some(part => part.startsWith('.') || part === 'node_modules')) return path;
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
      if ((node.type === 'link' || node.type === 'linkReference') && !/\.md(?:#|$)/i.test(destination.url)) return;
      matches.push({ start: start.offset, end: end.offset, line: start.line, target: destination.url,
        label: 'alt' in node ? node.alt ?? '' : markdownPlainText(source), title: destination.title, kind: 'alt' in node ? 'image' : 'link' });
    } else if (node.type === 'text') {
      for (const match of source.matchAll(/(?<![\\\[])!?\[\[([^\]|\n]+)(?:\|([^\]\n]+))?\]\]/g)) {
        const [whole, target, alias] = match;
        const embed = whole.startsWith('!');
        const size = alias && /^\d+(?:x\d+)?$/i.test(alias.trim());
        matches.push({ start: start.offset + match.index, end: start.offset + match.index + whole.length,
          line: start.line + source.slice(0, match.index).split('\n').length - 1, target, label: alias && !(embed && size) ? alias : (embed ? '' : target.split('#')[0].replaceAll('\\', '/').split('/').at(-1)!.replace(/\.md$/i, '')),
          kind: embed ? (obsidianImage(target) ? 'image' : 'embed') : 'link' });
      }
    }
  });
  return matches.sort((a, b) => b.start - a.start);
}
