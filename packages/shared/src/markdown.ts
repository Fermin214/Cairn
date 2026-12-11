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
