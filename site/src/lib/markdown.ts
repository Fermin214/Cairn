import { createHash } from 'node:crypto';
import { mediaReferences } from '@cairn/shared/markdown';
import type { Locale } from '@cairn/shared';
import { codeTheme } from './code-theme.ts';
import { mediaUrl } from './content.ts';
import { mediaFigures } from './media-figures.ts';
import { currentRequest } from './request.ts';

async function createRenderer() {
  const [{ createMarkdownProcessor }, { default: rehypeExpressiveCode }] = await Promise.all([
    import('@astrojs/markdown-remark'), import('rehype-expressive-code'),
  ]);
  return createMarkdownProcessor({
    syntaxHighlight: false, gfm: true, smartypants: true,
    rehypePlugins: [[rehypeExpressiveCode, codeTheme], function figures() {
      return tree => {
        const { content, allowDraftRoute } = currentRequest();
        mediaFigures({ media: content.media, assetPaths: new Map([...content.assetPaths, ...content.draftAssetPaths]),
          allowMissing: !!allowDraftRoute, mediaUrl })(tree);
      };
    }],
  });
}

let renderer: ReturnType<typeof createRenderer> | undefined;
type Rendered = Awaited<ReturnType<Awaited<ReturnType<typeof createRenderer>>['render']>>;
const rendered = new Map<string, Promise<Rendered>>();

export function renderMarkdown(body: string, locale: Locale) {
  const { content, previewMode, allowDraftRoute } = currentRequest();
  const mediaById = new Map(content.media.map(item => [item.id, item]));
  const mediaByFile = new Map(content.media.map(item => [item.file, item]));
  const refs = mediaReferences(null, [body], undefined, mediaById, mediaByFile, process.platform === 'win32');
  const mediaSig = [allowDraftRoute, [...refs.ids].map(id => mediaById.get(id)), [...refs.files].map(file =>
    [file, content.assetPaths.has(file), content.draftAssetPaths.has(file)])];
  const key = createHash('sha256').update(JSON.stringify({ body, locale, mediaSig, previewMode })).digest('hex');
  let markup = rendered.get(key);
  if (markup) rendered.delete(key);
  else {
    markup = (renderer ??= createRenderer()).then(parser => parser.render(body));
    void markup.catch(() => { if (rendered.get(key) === markup) rendered.delete(key); });
  }
  rendered.set(key, markup);
  if (rendered.size > 200) rendered.delete(rendered.keys().next().value!);
  return markup;
}
