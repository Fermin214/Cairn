import { createHash } from 'node:crypto';
import { mediaReferences, parseMarkdown } from '@cairn/shared/markdown';
import { resolveMedia } from '@cairn/shared';
import type { Locale } from '@cairn/shared';
import type { Root, PhrasingContent } from 'mdast';
import { defaultTreeAdapter, parseFragment } from 'parse5';
import { visit } from 'unist-util-visit';
import { codeTheme } from './code-theme.ts';
import { mediaUrl } from './content.ts';
import { mediaFigures } from './media-figures.ts';
import { currentRequest } from './request.ts';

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

async function createRenderer(mode: 'article' | 'note') {
  const [{ createMarkdownProcessor }, { default: rehypeExpressiveCode }] = await Promise.all([
    import('@astrojs/markdown-remark'), import('rehype-expressive-code'),
  ]);
  return createMarkdownProcessor({
    syntaxHighlight: false, gfm: true, smartypants: true,
    remarkPlugins: mode === 'note' ? [noteFormatting] : [],
    rehypePlugins: [[rehypeExpressiveCode, codeTheme], function figures() {
      return tree => {
        const { content, allowDraftRoute, page } = currentRequest();
        if (mode === 'note') visit(tree, 'element', node => {
          if (node.tagName !== 'a' || typeof node.properties.href !== 'string') return;
          const url = URL.parse(node.properties.href, 'https://example.com');
          if (!url || !['http:', 'https:', 'mailto:'].includes(url.protocol)) delete node.properties.href;
        });
        mediaFigures({ media: content.media, assetPaths: new Map([...content.assetPaths, ...content.draftAssetPaths]),
          games: content.games, locale: page?.locale, allowMissing: mode === 'note' || !!allowDraftRoute, mediaUrl,
          docDir: mode === 'note' ? 'notes' : undefined })(tree);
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
  const { code } = result;
  const { isElementNode, isTextNode } = defaultTreeAdapter;
  const { childNodes } = parseFragment(code, { sourceCodeLocationInfo: true });
  let mediaStart = code.length;
  for (const node of childNodes.toReversed()) {
    if (isTextNode(node) && !node.value.trim()) continue;
    if (!isElementNode(node)) break;
    const figure = node.tagName === 'figure' && node.attrs.some(attr => attr.name === 'class' && attr.value.split(/\s+/).includes('media-figure'));
    let children = node.childNodes.filter(child => !isTextNode(child) || child.value.trim());
    if (children.length === 1 && isElementNode(children[0]) && children[0].tagName === 'a') {
      children = children[0].childNodes.filter(child => !isTextNode(child) || child.value.trim());
    }
    const image = node.tagName === 'p' && children.length === 1 && isElementNode(children[0]) && children[0].tagName === 'img';
    if (!figure && !image) break;
    mediaStart = node.sourceCodeLocation!.startOffset;
  }
  return { ...result, code: code.slice(0, mediaStart).trim(), trailingMedia: code.slice(mediaStart) };
}

export function renderMarkdown(body: string, locale: Locale, mode: 'article' | 'note' = 'article') {
  const { content, previewMode, allowDraftRoute, page } = currentRequest();
  const mediaById = new Map(content.media.map(item => [item.id, item]));
  const mediaByFile = new Map(content.media.map(item => [item.file, item]));
  const refs = mediaReferences(null, [mode === 'note' ? parseMarkdown(body) : body], mode === 'note' ? 'notes' : undefined, mediaById, mediaByFile, process.platform === 'win32');
  const games = content.games.filter(game => body.includes(`#game-${game.id}`));
  const mediaSig = [allowDraftRoute, [...refs.ids].map(id => mediaById.get(id)), [...refs.files].map(file =>
    [file, content.assetPaths.has(file), content.draftAssetPaths.has(file)]),
    games.map(game => [game, game.coverMediaId && resolveMedia(game.coverMediaId, mediaById)])];
  const key = createHash('sha256').update(JSON.stringify({ body, locale, mode, pageLocale: page?.locale, mediaSig, previewMode })).digest('hex');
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
