import { useRef, useState } from 'react';
import type { DragEvent } from 'react';
import { Node, NodeViewWrapper, ReactNodeViewRenderer } from '@tiptap/react';
import type { Editor, NodeViewProps } from '@tiptap/react';
import { formatGameEmbedMarkdown, mediaReferenceFile, missingImageName, parseMediaAlt, videoFilePath } from '@cairn/shared/markdown';
import type { Locale } from '@cairn/shared';
import { assetUrl } from '../api.ts';
import { useEntries } from '../context.ts';
import { Button } from './ui.tsx';
import { GameWritingCard } from './GamePickerPopover.tsx';

function editorMediaUrl(src: string, clip: boolean) {
  const file = mediaReferenceFile(src);
  if (!file) return src;
  const url = assetUrl(file);
  return clip ? url.split('?')[0] : url;
}

function MediaFigure({ node, updateAttributes }: NodeViewProps) {
  const { src, alt, caption, preview, video } = node.attrs;
  const { alt: description, width, ratio } = parseMediaAlt(alt);
  const image = useRef<HTMLImageElement>(null);
  const drag = useRef<{ x: number; width: number }>(undefined);
  const [resizing, setResizing] = useState<number>();
  const clip = video || videoFilePath(src.split(/[?#]/, 1)[0]);
  const url = preview || editorMediaUrl(src, clip);
  return <NodeViewWrapper as="figure" className={preview ? 'editor-media upload-preview' : 'editor-media'} contentEditable={false}>
    <div className="editor-media-image" style={{ width: resizing ?? width ?? (ratio ? `${ratio * 100}%` : undefined) }}>
      {clip ? <video src={url} preload="metadata" controls={!preview} /> : <img ref={image} src={url} alt={description} />}
      {!clip && !preview && <button type="button" className="image-resize-handle" aria-label="调整图片宽度" onPointerDown={event => {
        event.currentTarget.setPointerCapture(event.pointerId);
        drag.current = { x: event.clientX, width: image.current!.getBoundingClientRect().width };
      }} onPointerMove={event => {
        if (!drag.current) return;
        setResizing(Math.round(Math.max(60, Math.min(1200, drag.current.width + 2 * (event.clientX - drag.current.x)))));
      }} onLostPointerCapture={() => {
        drag.current = undefined;
        if (resizing) updateAttributes({ alt: `${description}|${resizing}` });
        setResizing(undefined);
      }} onKeyDown={event => {
        if (!['ArrowLeft', 'ArrowRight'].includes(event.key)) return;
        event.preventDefault();
        const size = image.current!.getBoundingClientRect().width + (event.key === 'ArrowRight' ? 10 : -10);
        updateAttributes({ alt: `${description}|${Math.round(Math.max(60, Math.min(1200, size)))}` });
      }} />}
    </div>
    {!preview && <input className="writing-object-input editor-caption" aria-label={clip ? '视频说明' : '图片说明'}
      placeholder={description || (clip ? '视频说明' : '图片说明')} value={caption ?? ''}
      onChange={event => updateAttributes({ caption: event.target.value || null })} />}
  </NodeViewWrapper>;
}

function MissingImage({ node, editor, extension, getPos }: NodeViewProps) {
  const replace = (file?: File) => {
    const position = getPos();
    if (file && position !== undefined) extension.options.replace(editor, file, position);
  };
  return <NodeViewWrapper className="editor-missing" contentEditable={false}
    onDragOver={(event: DragEvent) => { if (event.dataTransfer.types.includes('Files')) event.preventDefault(); }}
    onDrop={(event: DragEvent) => {
      if (!event.dataTransfer.files.length) return;
      event.preventDefault(); event.stopPropagation(); replace(event.dataTransfer.files[0]);
    }}>
    <span>缺少图片 · {missingImageName(node.attrs.src)}</span>
    <Button onClick={() => extension.options.pickReplacement(getPos)}>选择图片</Button>
  </NodeViewWrapper>;
}

function GameEmbed({ node, extension, updateAttributes, deleteNode }: NodeViewProps) {
  const { gameId, title, customNote, locale: language } = node.attrs;
  const locale: Locale = language ?? extension.options.locale;
  const game = useEntries('games')?.find(({ data }) => data.id === gameId)?.data;
  return <NodeViewWrapper contentEditable={false}>
    <GameWritingCard game={game} title={title} note={customNote} locale={locale} remove={deleteNode} change={note => {
      updateAttributes({ customNote: note, reference: false, source: formatGameEmbedMarkdown({ id: gameId, title: { [locale]: title } },
        { locale, bilingual: !!language, customNote: note }) });
    }} />
  </NodeViewWrapper>;
}

const mediaAttrs = () => ({ src: { default: '' }, alt: { default: '' }, caption: { default: null }, preview: { default: null }, video: { default: false } });

const readMedia = (element: HTMLElement) => ({
  src: element.getAttribute('data-src'), alt: element.getAttribute('data-alt'),
  caption: element.getAttribute('data-caption'), video: element.hasAttribute('data-video'),
});
const mediaHTML = ({ src, alt, caption, video }: Record<string, unknown>) => ({
  'data-src': src, 'data-alt': alt, 'data-caption': caption, 'data-video': video ? '' : null,
});

export const MediaFigureNode = Node.create({
  name: 'mediaFigure', group: 'block', atom: true,
  addAttributes: mediaAttrs,
  parseHTML: () => [{ tag: 'figure[data-cairn-media]', getAttrs: readMedia }],
  renderHTML: ({ node: { attrs } }) => {
    const clip = attrs.video || videoFilePath(attrs.src.split(/[?#]/, 1)[0]);
    return ['figure', { 'data-cairn-media': '', ...mediaHTML(attrs) },
      [clip ? 'video' : 'img', { src: attrs.preview || editorMediaUrl(attrs.src, clip), alt: attrs.alt, title: attrs.caption }]];
  },
  addNodeView: () => ReactNodeViewRenderer(MediaFigure),
});

export const MissingImageNode = Node.create<{
  pickReplacement(getPos: () => number | undefined): void;
  replace(editor: Editor, file: File, position: number): void;
}>({
  name: 'missingImage', group: 'block', atom: true,
  addAttributes: mediaAttrs,
  parseHTML: () => [{ tag: 'div[data-cairn-missing]', getAttrs: readMedia }],
  renderHTML: ({ node: { attrs } }) => ['div', { 'data-cairn-missing': '', ...mediaHTML(attrs) }, missingImageName(attrs.src) ?? ''],
  addNodeView: () => ReactNodeViewRenderer(MissingImage, { stopEvent: ({ event }) =>
    /^(dragover|drop)$/.test(event.type) || event.target instanceof Element && !!event.target.closest('button, input'),
  }),
});

export const GameEmbedNode = Node.create<{ locale: Locale }>({
  name: 'gameEmbed', group: 'block', atom: true,
  addAttributes: () => ({ gameId: { default: '' }, title: { default: '' }, customNote: { default: '' }, locale: { default: null },
    source: { default: '' }, reference: { default: false } }),
  parseHTML: () => [{ tag: 'div[data-cairn-game]', getAttrs: element => ({
    gameId: element.getAttribute('data-cairn-game'), title: element.getAttribute('data-title'),
    customNote: element.getAttribute('data-note'), locale: element.getAttribute('data-locale'), source: element.textContent,
  }) }],
  renderHTML: ({ node: { attrs } }) => {
    const locale = attrs.locale ?? 'zh';
    const source = attrs.reference ? formatGameEmbedMarkdown({ id: attrs.gameId, title: { [locale]: attrs.title } },
      { locale, bilingual: locale === 'en', customNote: attrs.customNote }) : attrs.source;
    return ['div', { 'data-cairn-game': attrs.gameId, 'data-title': attrs.title, 'data-note': attrs.customNote, 'data-locale': attrs.locale }, source];
  },
  addNodeView: () => ReactNodeViewRenderer(GameEmbed),
});

export const RawMarkdownNode = Node.create({
  name: 'rawMarkdown', group: 'block', content: 'text*', code: true, marks: '',
  parseHTML: () => [{ tag: 'pre[data-raw-markdown]', preserveWhitespace: 'full' }],
  renderHTML: () => ['pre', { 'data-raw-markdown': '', 'aria-label': 'Markdown 源码' }, ['code', 0]],
});
