import { useId, useImperativeHandle, useLayoutEffect, useRef, useState } from 'react';
import type { ReactNode, Ref } from 'react';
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
import { bundleMediaPath, mediaReferenceFile, missingImageName, parseMediaAlt, splitMarkdown, videoFilePath } from '@cairn/shared/markdown';
import { localize } from '@cairn/shared';
import type { Media } from '@cairn/shared';
import type { MediaImportResult } from '../../contracts.ts';
import { assetUrl, importMedia, importSingleMedia, mediaImportMessage } from '../api.ts';
import { useEntries, useStudio } from '../context.ts';
import { EditorToolbar, GamePickerButton, slashMenu } from './EditorFormat.tsx';
import { imageFiles, mediaFiles } from './MediaPickerModal.tsx';
import '../styles/writing.css';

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

export function MarkdownEditor({ value, onChange, english, video, pickMedia, trackUpload, ref, mode = 'article', onSubmit, onAttachFiles, placeholder, disabled = false, footer, editorKey }: {
  value: string; onChange(value: string): void; english: boolean; video?: boolean; pickMedia?(insert: MediaInsert): void;
  trackUpload: TrackUpload; ref?: Ref<EditorHandle>; mode?: 'article' | 'note'; onSubmit?(): void;
  onAttachFiles?(files: File[]): void; placeholder?: string; disabled?: boolean;
  footer?(gamePicker: ReactNode, formats: ReactNode): ReactNode;
  editorKey?: string;
}) {
  const note = mode === 'note';
  const id = useId();
  const host = useRef<HTMLDivElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const replacement = useRef<HTMLInputElement>(null);
  const replaceImage = useRef<(file: File) => void>(undefined);
  const instance = useRef<Crepe>(null);
  const context = useRef<Ctx>(null);
  const [format, setFormat] = useState<string[]>([]);
  const { notify, refresh, bilingual } = useStudio();
  const games = useEntries('games')?.filter(({ data }) => localize(data.title, english ? 'en' : 'zh').trim());
  const { frontmatter, markdownText } = note ? { frontmatter: '', markdownText: value } : splitMarkdown(value);
  const latest = useRef({ onChange, notify, refresh, frontmatter, pickMedia, trackUpload });
  const source = useRef(markdownText);
  const mediaLabel = video ? '插入图片或视频' : '插图';

  function pick() {
    fileInput.current?.click();
  }

  function chooseFromLibrary() {
    const ctx = context.current;
    if (!ctx) return;
    latest.current.pickMedia?.(items => {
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
    source.current = markdownText;
    const crepe = new Crepe({
      root: host.current, defaultValue: source.current, preserveSource: true,
      features: { [feature.Latex]: false, [feature.BlockEdit]: false, [feature.Toolbar]: !note },
      featureConfigs: {
        [feature.Placeholder]: { text: placeholder ?? (english ? 'Start writing…' : '从这里开始写……'), mode: 'doc' },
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
    crepe.editor.use(slashMenu(pick, mediaLabel, note));
    crepe.editor.config(ctx => {
      ctx.update(imageBlockSchema.key, previous => schemaCtx => {
        const schema = previous(schemaCtx);
        return {
          ...schema,
          attrs: { ...schema.attrs, width: { default: null, validate: 'number|null' } },
          parseMarkdown: {
            ...schema.parseMarkdown,
            runner(state, node, type) {
              const { alt, width, ratio } = parseMediaAlt(String(node.alt ?? ''));
              state.addNode(type, { src: node.url, caption: node.title ?? '', alt: alt || (ratio ? null : ''), width: width ?? null, ratio: ratio ?? 1 });
            },
          },
          toMarkdown: {
            ...schema.toMarkdown,
            runner(state, node) {
              if (!node.attrs.width) {
                schema.toMarkdown.runner(state, node);
                return;
              }
              state.openNode('paragraph');
              state.addNode('image', undefined, undefined, {
                url: node.attrs.src, title: node.attrs.caption, alt: `${node.attrs.alt ?? ''}|${node.attrs.width}`,
              });
              state.closeNode();
            },
          },
        };
      });
      ctx.set(listenerConfigCtx, { debounce: 0 });
      ctx.update(editorViewOptionsCtx, previous => ({ ...previous, attributes: {
        id, 'aria-label': note ? '动态内容' : english ? 'English body' : '正文', role: 'textbox', 'aria-multiline': 'true', spellcheck: 'false',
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
        ...[['strong', 'bold'], ['emphasis', 'italic'], ['strike_through', 'strike'], ['inlineCode', 'inline-code'], ['link', 'link']].flatMap(([type, name]) => schema.marks[type] && (selection.empty
          ? (storedMarks ?? $from.marks()).some(mark => mark.type === schema.marks[type]) : doc.rangeHasMark(from, to, schema.marks[type])) ? [name] : []),
      ];
      for (let depth = 1; depth <= $from.depth; depth++) {
        const type = $from.node(depth).type.name;
        if (type === 'blockquote') next.push('quote');
        if (type === 'bullet_list') next.push('ul');
      }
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
          if (node.type.name === 'image-block' && node.attrs.width) {
            decorations.push(Decoration.node(start, start + node.nodeSize, {
              class: 'pixel-width-image',
              style: `max-width: min(100%, ${node.attrs.width}px); margin-inline: auto`,
            }));
          }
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
    crepe.setReadonly(disabled);
    const ready = crepe.create();
    void ready.then(() => { if (mounted) context.current = crepe.editor.ctx; }, error => {
      if (mounted) latest.current.notify(error.message, true);
    });
    return () => {
      mounted = false;
      instance.current = context.current = null;
      void ready.then(() => crepe.destroy(), () => crepe.destroy());
    };
  }, [english, video, id, mode, placeholder, editorKey]);
  useLayoutEffect(() => { instance.current?.setReadonly(disabled); }, [disabled]);
  useLayoutEffect(() => {
    if (source.current.replace(/\r\n?/g, '\n') === markdownText.replace(/\r\n?/g, '\n')) return;
    source.current = markdownText;
    instance.current?.setMarkdown(markdownText, { origin: external, addToHistory: false });
  }, [markdownText]);

  const gamePicker = games?.length ? <GamePickerButton games={games.map(({ key, data }) => ({ key, title: localize(data.title, english ? 'en' : 'zh'), year: data.year }))}
    select={key => {
      const game = games.find(entry => entry.key === key)?.data;
      const view = context.current?.get(editorViewCtx);
      if (!game || !view) return;
      const { schema, selection: { $from, to } } = view.state;
      const empty = $from.depth === 1 && $from.parent.type.name === 'paragraph' && !$from.parent.content.size;
      const start = $from.depth ? (empty ? $from.before(1) : $from.after(1)) : to;
      const end = empty ? $from.after(1) : start;
      const title = localize(game.title, english ? 'en' : 'zh');
      const href = `${english && bilingual ? '/en' : ''}/games#game-${game.id}`;
      const paragraph = schema.nodes.paragraph.create(null, schema.text(title, [schema.marks.link.create({ href })]));
      view.dispatch(view.state.tr.replaceWith(start, end, paragraph));
      view.focus();
    }} /> : undefined;
  const toolbar = <EditorToolbar note={note} context={() => disabled ? undefined : context.current ?? undefined}
    label={english ? '英文格式' : '正文格式'} state={format} pick={pick} mediaLabel={mediaLabel}
    chooseFromLibrary={chooseFromLibrary} gamePicker={gamePicker} />;

  return <div className={`markdown-editor${note ? ' note-editor' : ''}`}
    onPasteCapture={event => {
      if (!note || !event.clipboardData.files.length) return;
      event.preventDefault(); event.stopPropagation();
      if (!disabled) onAttachFiles?.([...event.clipboardData.files]);
    }}
    onDropCapture={event => {
      if (!note || !event.dataTransfer.files.length) return;
      event.preventDefault(); event.stopPropagation();
      if (!disabled) onAttachFiles?.([...event.dataTransfer.files]);
    }}
    onKeyDownCapture={event => {
      if (!note || !(event.ctrlKey || event.metaKey) || event.key !== 'Enter' || event.nativeEvent.isComposing || event.keyCode === 229) return;
      event.preventDefault(); event.stopPropagation();
      if (!disabled) onSubmit?.();
    }}>
    {!note && toolbar}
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
    <div key={editorKey} ref={host} className="markdown-paper" onPointerDownCapture={event => {
      const handle = (event.target as HTMLElement).closest<HTMLElement>('.pixel-width-image .image-resize-handle');
      const block = handle?.closest<HTMLElement>('.pixel-width-image');
      const image = block?.querySelector('img');
      const view = context.current?.get(editorViewCtx);
      if (!handle || !block || !image?.naturalWidth || !view?.editable || event.button !== 0) return;
      const pos = view.posAtDOM(block, 0);
      const node = view.state.doc.nodeAt(pos);
      if (!node?.attrs.width) return;
      event.preventDefault();
      event.stopPropagation();
      const start = image.getBoundingClientRect().width;
      const startY = event.clientY;
      const original = block.style.maxWidth;
      const limit = Math.min(1200, image.naturalWidth, block.parentElement!.clientWidth);
      handle.setPointerCapture(event.pointerId);
      handle.onpointermove = move => {
        const width = Math.min(limit, Math.max(60, start + (move.clientY - startY) * image.naturalWidth / image.naturalHeight));
        block.style.maxWidth = `min(100%, ${width}px)`;
      };
      const finish = (save: boolean) => {
        const width = Math.round(image.getBoundingClientRect().width);
        block.style.maxWidth = original;
        handle.onpointermove = handle.onpointerup = handle.onpointercancel = null;
        if (save && width !== Math.round(start)) view.dispatch(view.state.tr.setNodeAttribute(pos, 'width', Math.min(1200, Math.max(60, width))));
      };
      handle.onpointerup = () => finish(true);
      handle.onpointercancel = () => finish(false);
    }} />
    {note && footer?.(gamePicker, toolbar)}
  </div>;
}
