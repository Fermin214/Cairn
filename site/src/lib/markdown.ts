import { createHash } from 'node:crypto';
import { isGameEmbedParagraph, markdownDefinitions, markdownGameReferences, mediaReferences, parseMarkdown } from '@cairn/shared/markdown';
import { resolveMedia } from '@cairn/shared';
import type { Locale } from '@cairn/shared';
import type { Element, ElementData, Root as HtmlRoot } from 'hast';
import type { Root, PhrasingContent } from 'mdast';
import type { BundledLanguage } from 'shiki';
import { visit } from 'unist-util-visit';
import { codeThemes } from './code-theme.ts';
import { mediaUrl } from './content.ts';
import { mediaFigures } from './media-figures.ts';
import { collectGameNote, currentRequest } from './request.ts';
import { translated } from './i18n.ts';

const trailingMediaMarker = '<!--cairn:trailing-media-->';

function gameEmbeds() {
  return (tree: Root) => {
    const definitions = markdownDefinitions(tree);
    visit(tree, 'paragraph', node => {
      const game = isGameEmbedParagraph(node, definitions);
      if (!game) return;
      node.data = { ...node.data, hName: 'div', hProperties: { 'data-game-embed': true } };
    });
  };
}

function noteFormatting() {
  return (tree: Root) => {
    visit(tree, 'html', (node, index, parent) => {
      if (parent && index !== undefined) {
        const block = parent.type === 'root' || parent.type === 'blockquote' || parent.type === 'listItem';
        const emptyLine = node.value.trim() === '<br />' && (block || parent.type === 'paragraph' && parent.children.length === 1);
        const content: PhrasingContent = emptyLine ? { type: 'break' } : { type: 'text', value: node.value };
        parent.children.splice(index, 1, block ? { type: 'paragraph', children: [content] } : content);
      }
    });
    visit(tree, 'text', (node, index, parent) => {
      if (!parent || index === undefined || !node.value.includes('\n')) return;
      const parts = node.value.split('\n');
      const children: PhrasingContent[] = parts.flatMap((value, position) =>
        position ? [{ type: 'break' }, { type: 'text', value }] : [{ type: 'text', value }]);
      parent.children.splice(index, 1, ...children);
      return index + children.length;
    });
  };
}

let highlighter: Promise<import('shiki').Highlighter> | undefined;

function codeBlocks() {
  return async (tree: HtmlRoot) => {
    const blocks: { pre: Element; code: Element; language?: string; text: string }[] = [];
    visit(tree, 'element', pre => {
      const code = pre.children[0];
      if (pre.tagName !== 'pre' || code?.type !== 'element' || code.tagName !== 'code'
        || !code.children.every(child => child.type === 'text')) return;
      const language = (Array.isArray(code.properties.className) ? code.properties.className : [])
        .find((value): value is string => typeof value === 'string' && value.startsWith('language-'))?.slice(9);
      blocks.push({ pre, code, language, text: code.children.map(child => child.value).join('') });
    });
    const locale = currentRequest().page?.locale ?? 'zh';
    for (const { pre, code, language, text } of blocks) {
      const meta = (code.data as (ElementData & { meta?: string }) | undefined)?.meta;
      const title = typeof meta === 'string' ? /(?:^|\s)title="([^"]+)"/.exec(meta)?.[1] : undefined;
      let body: Element = { type: 'element', tagName: 'pre', properties: {}, children: [code] };
      if (language) {
        const { bundledLanguages, createHighlighter } = await import('shiki');
        if (Object.hasOwn(bundledLanguages, language)) {
          const instance = await (highlighter ??= createHighlighter({ themes: Object.values(codeThemes), langs: [] }));
          const lang = language as BundledLanguage;
          await instance.loadLanguage(lang);
          body = instance.codeToHast(text, { lang, themes: codeThemes, defaultColor: false }).children[0] as Element;
        }
      }
      const button: Element = { type: 'element', tagName: 'button', properties: {
        type: 'button', className: ['code-copy-btn'], dataCopied: translated(locale, '已复制', 'Copied'),
      }, children: [{ type: 'text', value: translated(locale, '复制', 'Copy') }] };
      pre.tagName = 'figure';
      pre.properties = { className: ['code-block'] };
      pre.children = [title ? { type: 'element', tagName: 'figcaption', properties: {}, children: [
        { type: 'element', tagName: 'span', properties: {}, children: [{ type: 'text', value: title }] }, button,
      ] } : button, body];
    }
  };
}

async function createRenderer(mode: 'article' | 'note') {
  const { createMarkdownProcessor } = await import('@astrojs/markdown-remark');
  return createMarkdownProcessor({
    syntaxHighlight: false, gfm: true, smartypants: true,
    remarkPlugins: mode === 'note' ? [gameEmbeds, noteFormatting] : [gameEmbeds],
    rehypePlugins: [codeBlocks, function figures() {
      return tree => {
        const { content, allowDraftRoute, page } = currentRequest();
        if (mode === 'note') visit(tree, 'element', node => {
          if (node.tagName !== 'a' || typeof node.properties.href !== 'string') return;
          const url = URL.parse(node.properties.href, 'https://example.com');
          if (!url || !['http:', 'https:', 'mailto:'].includes(url.protocol)) delete node.properties.href;
        });
        mediaFigures({ media: content.media, assetPaths: new Map([...content.assetPaths, ...content.draftAssetPaths]),
          games: content.games, locale: page?.locale, allowMissing: mode === 'note' || !!allowDraftRoute, mediaUrl,
          showPhotoExif: content.site.showPhotoExif,
          docDir: mode === 'note' ? 'notes' : undefined })(tree);
        if (mode === 'note') {
          let start = tree.children.length;
          for (let index = start - 1; index >= 0; index--) {
            const node = tree.children[index];
            if (node.type === 'text' && !node.value.trim()) continue;
            if (node.type !== 'element') break;
            const figure = node.tagName === 'figure' && Array.isArray(node.properties.className) && node.properties.className.includes('media-figure');
            let children = node.children.filter(child => child.type !== 'text' || child.value.trim());
            const link = children[0];
            if (children.length === 1 && link?.type === 'element' && link.tagName === 'a') {
              children = link.children.filter(child => child.type !== 'text' || child.value.trim());
            }
            const image = node.tagName === 'p' && children.length === 1 && children[0]?.type === 'element' && children[0].tagName === 'img';
            if (!figure && !image) break;
            start = index;
          }
          if (start < tree.children.length) tree.children.splice(start, 0, { type: 'comment', value: 'cairn:trailing-media' });
        }
      };
    }],
  });
}

let renderer: ReturnType<typeof createRenderer> | undefined;
let noteRenderer: ReturnType<typeof createRenderer> | undefined;
type Rendered = Awaited<ReturnType<Awaited<ReturnType<typeof createRenderer>>['render']>>;
const rendered = new Map<string, Promise<Rendered>>();

export async function renderNoteMarkdown(body: string, locale: Locale) {
  const result = await renderMarkdown(body, locale, 'note');
  const [code, trailingMedia = ''] = result.code.split(trailingMediaMarker, 2);
  return { ...result, code: code.trim(), trailingMedia };
}

export function renderMarkdown(body: string, locale: Locale, mode: 'article' | 'note' = 'article') {
  const { content, previewMode, allowDraftRoute, page } = currentRequest();
  const mediaById = new Map(content.media.map(item => [item.id, item]));
  const mediaByFile = new Map(content.media.map(item => [item.file, item]));
  const tree = parseMarkdown(body);
  const refs = mediaReferences(null, [tree], mode === 'note' ? 'notes' : undefined, mediaById, mediaByFile, process.platform === 'win32');
  const gameRefs = markdownGameReferences(tree);
  const games = content.games.filter(game => gameRefs.some(ref => ref.gameId === game.id));
  for (const ref of gameRefs) {
    if (games.some(game => game.id === ref.gameId)) collectGameNote(ref.gameId, ref.locale ?? page?.locale ?? 'zh');
  }
  const mediaSig = [allowDraftRoute, [...refs.ids].map(id => mediaById.get(id)), [...refs.files].map(file =>
    [file, content.assetPaths.has(file), content.draftAssetPaths.has(file)]),
    games.map(({ id, title, note, typoChar, coverMediaId }) => [id, title, note, typoChar, coverMediaId && resolveMedia(coverMediaId, mediaById)])];
  const key = createHash('sha256').update(JSON.stringify({ body, locale, mode, pageLocale: page?.locale, mediaSig, previewMode,
    showPhotoExif: content.site.showPhotoExif })).digest('hex');
  let markup = rendered.get(key);
  if (markup) rendered.delete(key);
  else {
    const processor = mode === 'note' ? (noteRenderer ??= createRenderer(mode)) : (renderer ??= createRenderer(mode));
    markup = processor.then(parser => parser.render(body));
    void markup.catch(() => { if (rendered.get(key) === markup) rendered.delete(key); });
  }
  rendered.set(key, markup);
  if (rendered.size > 200) rendered.delete(rendered.keys().next().value!);
  return markup;
}
