import { createHash } from 'node:crypto';
import { mediaReferences } from '@cairn/shared/markdown';
import { resolveMedia } from '@cairn/shared';
import type { Locale } from '@cairn/shared';
import type { Root, PhrasingContent } from 'mdast';
import { visit } from 'unist-util-visit';
import { codeTheme } from './code-theme.ts';
import { mediaUrl } from './content.ts';
import { mediaFigures } from './media-figures.ts';
import { currentRequest } from './request.ts';

function noteFormatting() {
  return (tree: Root) => {
    visit(tree, 'html', (node, index, parent) => {
      if (parent && index !== undefined) {
        const text = { type: 'text' as const, value: node.value };
        parent.children.splice(index, 1, parent.type === 'root' ? { type: 'paragraph', children: [text] } : text);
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

export function renderNoteMarkdown(body: string, locale: Locale) {
  return renderMarkdown(body, locale, 'note');
}

export function renderMarkdown(body: string, locale: Locale, mode: 'article' | 'note' = 'article') {
  const { content, previewMode, allowDraftRoute, page } = currentRequest();
  const mediaById = new Map(content.media.map(item => [item.id, item]));
  const mediaByFile = new Map(content.media.map(item => [item.file, item]));
  const refs = mediaReferences(null, [body], mode === 'note' ? 'notes' : undefined, mediaById, mediaByFile, process.platform === 'win32');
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
