import { useId, useImperativeHandle, useLayoutEffect, useRef, useState } from 'react';
import type { Ref } from 'react';
import { Crepe } from '@milkdown/crepe';
import { imageBlockSchema } from '@milkdown/kit/component/image-block';
import { editorViewCtx, editorViewOptionsCtx } from '@milkdown/kit/core';
import type { Ctx } from '@milkdown/kit/ctx';
import { listenerConfigCtx } from '@milkdown/kit/plugin/listener';
import { uploadConfig } from '@milkdown/kit/plugin/upload';
import { Slice } from '@milkdown/kit/prose/model';
import { NodeSelection, Plugin } from '@milkdown/kit/prose/state';
import type { EditorState } from '@milkdown/kit/prose/state';
import { Decoration, DecorationSet } from '@milkdown/kit/prose/view';
import { $prose } from '@milkdown/kit/utils';
import { bundleMediaPath, mediaReferenceFile, missingImageName, splitMarkdown, videoFilePath } from '@cairn/shared/markdown';
import type { Media } from '@cairn/shared';
import type { MediaImportResult } from '../../contracts.ts';
import { assetUrl, importMedia, importSingleMedia, mediaImportMessage } from '../api.ts';
import { useStudio } from '../context.ts';
import { EditorToolbar, slashMenu } from './EditorFormat.tsx';
import { imageFiles, mediaFiles } from './MediaPickerModal.tsx';

export type MediaInsert = (items: Media[]) => void;
export type EditorHandle = { pick(): void; locate(file: string): void };
type TrackUpload = (task: Promise<boolean>) => void;
const feature = Crepe.Feature;
const external = 'cairn-content';
const mediaAttrs = (item: Media) => ({ src: bundleMediaPath(item.file), alt: '' });
const isVideo = (file: File) => file.type.startsWith('video/') || videoFilePath(file.name);

function preloadImage(url: string, timeoutMs = 3000) {
  return new Promise<void>(resolve => {
    const image = new Image();
    const timeout = setTimeout(resolve, timeoutMs);
    const settle = () => { clearTimeout(timeout); resolve(); };
    image.src = url;
    void image.decode().then(settle, settle);
  });
}

export function MarkdownEditor({ value, onChange, english, video, pickMedia, trackUpload, ref }: {
  value: string; onChange(value: string): void; english: boolean; video: boolean; pickMedia(insert: MediaInsert): void;
  trackUpload: TrackUpload; ref?: Ref<EditorHandle>;
}) {
  const id = useId();
  const host = useRef<HTMLDivElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const replacement = useRef<HTMLInputElement>(null);
  const replaceImage = useRef<(file: File) => void>(undefined);
  const instance = useRef<Crepe>(null);
  const context = useRef<Ctx>(null);
  const [format, setFormat] = useState<string[]>([]);
  const { notify, refresh } = useStudio();
  const { frontmatter, markdownText } = splitMarkdown(value);
  const latest = useRef({ onChange, notify, refresh, frontmatter, pickMedia, trackUpload });
  const source = useRef(markdownText);
  const mediaLabel = video ? '插入图片或视频' : '插图';

  function pick() {
    fileInput.current?.click();
  }

  function chooseFromLibrary() {
    const ctx = context.current;
    if (!ctx) return;
    latest.current.pickMedia(items => {
      if (context.current !== ctx) return;
      const view = ctx.get(editorViewCtx);
      const { $from, to } = view.state.selection;
      const empty = $from.depth === 1 && $from.parent.type.name === 'paragraph' && !$from.parent.content.size;
      const start = $from.depth ? (empty ? $from.before(1) : $from.after(1)) : to;
      const end = empty ? $from.after(1) : start;
      const nodes = items.map(item => imageBlockSchema.type(ctx).create(mediaAttrs(item)));
      view.dispatch(view.state.tr.replaceWith(start, end, nodes));
      requestAnimationFrame(() => { if (context.current === ctx) view.focus(); });
    });
  }

  useImperativeHandle(ref, () => ({ pick, locate(file) {
    const view = context.current?.get(editorViewCtx);
    view?.state.doc.descendants((node, position) => {
      if (typeof node.attrs.src !== 'string' || mediaReferenceFile(node.attrs.src) !== file) return;
      const element = view.nodeDOM(position);
      if (element instanceof HTMLElement) element.scrollIntoView({ block: 'center', behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
      return false;
    });
  } }));
  useLayoutEffect(() => { latest.current = { onChange, notify, refresh, frontmatter, pickMedia, trackUpload }; });
  useLayoutEffect(() => {
    let mounted = true;
    let pendingPreviews: File[] = [];
    const crepe = new Crepe({
      root: host.current, defaultValue: source.current, preserveSource: true,
      features: { [feature.Latex]: false, [feature.BlockEdit]: false },
      featureConfigs: {
        [feature.Placeholder]: { text: english ? 'Start writing…' : '从这里开始写……', mode: 'doc' },
        [feature.Table]: { selectCellOnClick: false },
        [feature.Toolbar]: { boldLabel: '加粗', italicLabel: '斜体', strikethroughLabel: '删除线', codeLabel: '行内代码', linkLabel: '链接' },
        [feature.LinkTooltip]: { inputPlaceholder: '粘贴链接', onCopyLink: () => latest.current.notify('已复制链接') },
        [feature.CodeMirror]: { theme: [], searchPlaceholder: '搜索语言', copyText: '复制', noResultText: '没有匹配的语言' },
        [feature.ImageBlock]: {
          onUpload(file) {
            const task = importSingleMedia(file).then(async item => {
              latest.current.refresh();
              if (item.kind !== 'video') await preloadImage(assetUrl(item.file));
              return bundleMediaPath(item.file);
            })
              .catch(error => { latest.current.notify(error.message, true); return ''; });
            latest.current.trackUpload(task.then(src => new Promise<boolean>(resolve => setTimeout(() => resolve(!!src), 0))));
            return task;
          },
          proxyDomURL(url) {
            if (missingImageName(url)) return 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';
            const file = mediaReferenceFile(url);
            return file ? assetUrl(file) : url;
          },
          blockUploadButton: '上传图片', inlineUploadButton: '上传图片', blockConfirmButton: '插入',
          blockCaptionPlaceholderText: '图片说明', blockUploadPlaceholderText: '或粘贴图片地址', inlineUploadPlaceholderText: '或粘贴图片地址',
        },
      },
    });
    crepe.editor.use(slashMenu(pick, mediaLabel));
    crepe.editor.config(ctx => {
      ctx.set(listenerConfigCtx, { debounce: 0 });
      ctx.update(editorViewOptionsCtx, previous => ({ ...previous, attributes: {
        id, 'aria-label': english ? 'English body' : '正文', role: 'textbox', 'aria-multiline': 'true', spellcheck: 'false',
      } }));
      ctx.update(uploadConfig.key, previous => ({ ...previous, enableHtmlFileUploader: true,
        getInsertPos(event, ctx, pos) {
          const files = event instanceof DragEvent ? event.dataTransfer?.files : event.clipboardData?.files;
          pendingPreviews = [...files ?? []].filter(file => file.type.startsWith('image/') || video && isVideo(file));
          if (!pendingPreviews.length) return pos;
          const drop = ctx.get(editorViewCtx).state.doc.resolve(pos);
          return drop.depth === 1 && drop.parent.isTextblock && !drop.parent.content.size ? drop.after(1) : pos;
        },
        uploader(files) {
          const accepted: File[] = [];
          const unsupported: MediaImportResult['failed'] = [];
          for (const file of files) {
            if (file.type.startsWith('image/') || video && isVideo(file)) accepted.push(file);
            else unsupported.push({ name: file.name, message: video ? '请选择图片或视频' : '请选择图片' });
          }
          if (!accepted.length) {
            latest.current.notify(mediaImportMessage(unsupported), true);
            return Promise.resolve([]);
          }
          const task = importMedia(accepted).then(async ({ imported, failed }) => {
            if (failed.length || unsupported.length) latest.current.notify(mediaImportMessage([...failed, ...unsupported]), true);
            if (imported.length) latest.current.refresh();
            await Promise.all(imported.map(({ entry: { data } }) => data.kind !== 'video' && preloadImage(assetUrl(data.file))));
            return imported.map(({ entry }) => imageBlockSchema.type(ctx).create(mediaAttrs(entry.data)));
          }).catch(error => { latest.current.notify(error.message, true); return []; });
          latest.current.trackUpload(task.then(nodes => new Promise<boolean>(resolve => setTimeout(() => resolve(nodes.length > 0), 0))));
          return task;
        },
        uploadWidgetFactory(pos, spec) {
          const preview = document.createElement('span');
          const previews = pendingPreviews.map(file => ({ url: URL.createObjectURL(file), video: isVideo(file) }));
          pendingPreviews = [];
          if (previews.length) {
            preview.className = 'upload-preview';
            for (const item of previews) {
              const element = item.video ? document.createElement('video') : document.createElement('img');
              if (element instanceof HTMLVideoElement) element.preload = 'metadata';
              else element.alt = '';
              element.src = item.url;
              preview.append(element);
            }
          } else {
            preview.className = 'meta';
            preview.textContent = '正在上传…';
          }
          return Decoration.widget(pos, preview, { ...spec, destroy: () => previews.forEach(({ url }) => URL.revokeObjectURL(url)) });
        },
      }));
    });
    function syncFormat(state: EditorState) {
      if (!mounted) return;
      const { selection, storedMarks, doc, schema } = state;
      const { $from, from, to } = selection;
      const block = $from.parent;
      const next = [
        ...(block.type.name === 'heading' ? [`h${block.attrs.level}`] : block.type.name === 'paragraph' ? ['text'] : []),
        ...[['strong', 'bold'], ['emphasis', 'italic']].flatMap(([type, name]) => (selection.empty
          ? (storedMarks ?? $from.marks()).some(mark => mark.type === schema.marks[type]) : doc.rangeHasMark(from, to, schema.marks[type])) ? [name] : []),
      ];
      setFormat(previous => previous.join() === next.join() ? previous : next);
    }
    crepe.editor.use($prose(() => new Plugin({
      view(view) {
        syncFormat(view.state);
        return { update: next => syncFormat(next.state) };
      },
      props: { decorations({ doc }) {
        const decorations: Decoration[] = [];
        doc.descendants((node, start) => {
          if (node.type.name === 'table_header_row' && !node.textContent.trim()) {
            decorations.push(Decoration.node(start, start + node.nodeSize, { class: 'empty-table-header' }));
          }
          const name = typeof node.attrs.src === 'string' && missingImageName(node.attrs.src);
          if (!name) return;
          decorations.push(Decoration.node(start, start + node.nodeSize, { class: 'unresolved-image-node' }));
          decorations.push(Decoration.widget(start, (view, getPos) => {
            const placeholder = document.createElement(node.isInline ? 'span' : 'div');
            placeholder.className = 'unresolved-image';
            const caption = document.createElement('span');
            caption.textContent = `${english ? 'Missing image' : '缺少图片'} · ${name}`;
            const button = document.createElement('button');
            button.type = 'button';
            button.className = 'button text-button';
            button.textContent = english ? 'Choose image' : '选择图片';
            const select = () => {
              const position = getPos();
              if (position === undefined || view.state.doc.nodeAt(position) !== node) return;
              view.dispatch(view.state.tr.setSelection(NodeSelection.create(view.state.doc, position)));
              view.focus();
            };
            const upload = (file: File) => {
              button.disabled = true;
              latest.current.trackUpload(importSingleMedia(file).then(item => {
                if (!mounted) return false;
                let position: number | undefined;
                view.state.doc.descendants((current, start) => { if (current === node) position = start; });
                latest.current.refresh();
                if (position === undefined) return false;
                view.dispatch(view.state.tr.setNodeMarkup(position, undefined, { ...node.attrs, src: bundleMediaPath(item.file) }));
                return true;
              }).catch(error => { latest.current.notify(error.message, true); return false; }).finally(() => { button.disabled = false; }));
            };
            caption.onclick = select;
            button.onclick = () => { replaceImage.current = upload; replacement.current?.click(); };
            placeholder.ondragover = event => { event.preventDefault(); event.stopPropagation(); };
            placeholder.ondrop = event => {
              event.preventDefault(); event.stopPropagation();
              const file = event.dataTransfer?.files[0];
              if (file && !button.disabled) upload(file);
            };
            placeholder.append(caption, button);
            return placeholder;
          }, { side: -1, stopEvent: () => true }));
        });
        return DecorationSet.create(doc, decorations);
      } },
    })));
    crepe.on(listener => listener.markdownUpdated((_ctx, markdown, _previous, { origins }) => {
      if (!mounted || origins.every(origin => origin === external)) return;
      source.current = markdown;
      latest.current.onChange(latest.current.frontmatter + markdown);
    }));
    instance.current = crepe;
    const ready = crepe.create();
    void ready.then(() => { if (mounted) context.current = crepe.editor.ctx; }, error => {
      if (mounted) latest.current.notify(error.message, true);
    });
    return () => {
      mounted = false;
      instance.current = context.current = null;
      void ready.then(() => crepe.destroy(), () => crepe.destroy());
    };
  }, [english, video, id]);
  useLayoutEffect(() => {
    if (source.current.replace(/\r\n?/g, '\n') === markdownText.replace(/\r\n?/g, '\n')) return;
    source.current = markdownText;
    instance.current?.setMarkdown(markdownText, { origin: external, addToHistory: false });
  }, [markdownText]);

  return <div className="markdown-editor">
    <EditorToolbar context={() => context.current ?? undefined} label={english ? '英文格式' : '正文格式'} state={format} pick={pick} mediaLabel={mediaLabel} chooseFromLibrary={chooseFromLibrary} />
    <input ref={fileInput} type="file" multiple hidden accept={video ? mediaFiles : imageFiles} onChange={event => {
      const view = context.current?.get(editorViewCtx);
      const transfer = new DataTransfer();
      for (const file of event.currentTarget.files ?? []) transfer.items.add(file);
      event.currentTarget.value = '';
      if (!view || !transfer.files.length) return;
      view.focus();
      const paste = new ClipboardEvent('paste', { clipboardData: transfer });
      view.someProp('handlePaste', handler => handler(view, paste, Slice.empty));
    }} />
    <input ref={replacement} type="file" accept="image/*" aria-label={english ? 'Replace missing image' : '替换缺失图片'} hidden onChange={event => {
      const file = event.currentTarget.files?.[0];
      event.currentTarget.value = '';
      if (file) replaceImage.current?.(file);
    }} />
    <div ref={host} className="markdown-paper" />
  </div>;
}
