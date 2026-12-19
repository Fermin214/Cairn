import { useImperativeHandle, useLayoutEffect, useRef, useState } from 'react';
import type { Ref } from 'react';
import { EditorContent, Extension, useEditor, useEditorState } from '@tiptap/react';
import type { Editor } from '@tiptap/react';
import StarterKit from '@tiptap/starter-kit';
import Link from '@tiptap/extension-link';
import Placeholder from '@tiptap/extension-placeholder';
import { TableCell, TableHeader, TableKit } from '@tiptap/extension-table';
import { bundleMediaPath, formatGameEmbedMarkdown, mediaReferenceFile, splitMarkdown, videoFilePath } from '@cairn/shared/markdown';
import type { Media } from '@cairn/shared';
import { assetUrl, importMedia, mediaImportMessage } from '../api.ts';
import { useStudio } from '../context.ts';
import { editorToMarkdown, markdownToEditor } from './editor-markdown.ts';
import { GameEmbedNode, MediaFigureNode, MissingImageNode, RawMarkdownNode } from './EditorNodes.tsx';
import { EditorToolbar } from './EditorFormat.tsx';
import { GamePickerPopover } from './GamePickerPopover.tsx';
import { imageFiles, mediaFiles } from './MediaPickerModal.tsx';

export type MediaInsert = (items: Media[]) => void;
export type EditorHandle = { pick(): void; locate(file: string): void };

const isVideo = (file: File) => file.type.startsWith('video/') || videoFilePath(file.name);
const mediaAttrs = (item: Media) => ({ src: bundleMediaPath(item.file), video: item.kind === 'video' });

export const markdownExtensions = [
  StarterKit.configure({ link: false, underline: false }),
  Link.configure({ openOnClick: false, autolink: false, linkOnPaste: false, HTMLAttributes: { target: null, rel: null } }),
  TableKit.configure({ table: { renderWrapper: true }, tableCell: false, tableHeader: false }),
  TableCell.extend({ content: 'paragraph' }), TableHeader.extend({ content: 'paragraph' }),
  Extension.create({
    name: 'markdownAttributes',
    addGlobalAttributes: () => [
      { types: ['codeBlock'], attributes: { meta: { default: null, rendered: false } } },
      { types: ['bulletList', 'orderedList', 'listItem'], attributes: { spread: { default: false, rendered: false } } },
    ],
  }),
  MediaFigureNode, MissingImageNode, GameEmbedNode, RawMarkdownNode,
];

export default function MarkdownEditor({ value, onChange, english, video, pickMedia, uploading, trackUpload, ref }: {
  value: string; onChange(value: string): void; english: boolean; video?: boolean; pickMedia(insert: MediaInsert): void;
  uploading: boolean; trackUpload(task: Promise<boolean>): void; ref?: Ref<EditorHandle>;
}) {
  const { notify, refresh, bilingual } = useStudio();
  const locale = english ? 'en' : 'zh';
  const label = english ? 'English body' : '正文';
  const mediaLabel = video ? '插入图片或视频' : '插图';
  const { frontmatter, markdownText } = splitMarkdown(value);
  const latest = useRef({ onChange, frontmatter, trackUpload, video, notify, refresh });
  useLayoutEffect(() => { latest.current = { onChange, frontmatter, trackUpload, video, notify, refresh }; });
  const source = useRef(markdownText);
  const fileInput = useRef<HTMLInputElement>(null);
  const replacementInput = useRef<HTMLInputElement>(null);
  const replacementPosition = useRef<() => number | undefined>(undefined);
  const [sourceMode, setSourceMode] = useState(false);
  const editor = useEditor({
    extensions: [...markdownExtensions.filter(extension => !['missingImage', 'gameEmbed'].includes(extension.name)),
      MissingImageNode.configure({
        pickReplacement: getPos => { replacementPosition.current = getPos; replacementInput.current?.click(); },
        replace: (instance, file, position) => upload(instance, [file], position, true),
      }),
      GameEmbedNode.configure({ locale }),
      Placeholder.configure({ placeholder: english ? 'Start writing…' : '从这里开始写……', showOnlyCurrent: false })],
    content: markdownToEditor(markdownText),
    editorProps: {
      attributes: { class: 'editor-body prose', 'aria-label': label, role: 'textbox', 'aria-multiline': 'true', spellcheck: 'false' },
      handlePaste(_view, event) {
        const files = [...event.clipboardData?.files ?? []];
        if (!files.length) return false;
        upload(editor!, files);
        return true;
      },
      handleDrop(view, event) {
        const files = [...event.dataTransfer?.files ?? []];
        if (!files.length) return false;
        const target = event.target instanceof Element && event.target.closest('.editor-missing');
        if (target) return true;
        const position = view.posAtCoords({ left: event.clientX, top: event.clientY })?.pos;
        upload(editor!, files, position);
        return true;
      },
    },
    onUpdate({ editor }) {
      const text = editorToMarkdown(editor.getJSON());
      if (text !== source.current) {
        source.current = text;
        latest.current.onChange(latest.current.frontmatter + text);
      }
    },
  });

  useLayoutEffect(() => {
    if (!editor || sourceMode || source.current === markdownText) return;
    source.current = markdownText;
    editor.commands.setContent(markdownToEditor(markdownText), { emitUpdate: false });
  }, [editor, markdownText, sourceMode]);

  const state = useEditorState({ editor, selector: ({ editor }) => ({
    inTable: editor?.isActive('table') ?? false,
    slash: !!editor?.isFocused && !!editor.state.selection.empty && editor.isActive('paragraph') && editor.state.selection.$from.parent.textContent === '/',
  }) });
  const [dismissSlash, setDismissSlash] = useState(false);
  useLayoutEffect(() => { if (!state?.slash) setDismissSlash(false); }, [state?.slash]);
  const pick = () => { if (!sourceMode) fileInput.current?.click(); };
  const insert = (instance: Editor, nodes: ReturnType<typeof markdownToEditor>[], position = instance.state.selection.from) => {
    const { doc } = instance.state;
    const $pos = doc.resolve(position);
    const empty = $pos.depth === 1 && $pos.parent.type.name === 'paragraph' && !$pos.parent.content.size;
    const at = $pos.depth ? (empty ? $pos.before(1) : $pos.after(1)) : position;
    instance.commands.insertContentAt(empty ? { from: at, to: $pos.after(1) } : at, nodes);
  };
  function editSource(text: string) {
    onChange(frontmatter + text);
  }

  function upload(instance: Editor, files: File[], position?: number, replace = false) {
    const config = latest.current;
    const accepted = files.filter(file => file.type.startsWith('image/') || (!replace && config.video && isVideo(file)));
    if (accepted.length !== files.length) config.notify(!replace && config.video ? '请选择图片或视频' : '请选择图片', true);
    if (!accepted.length) return;
    const original = replace && position !== undefined ? instance.state.doc.nodeAt(position) : undefined;
    const urls = accepted.map(file => URL.createObjectURL(file));
    const nodes = urls.map((preview, index) => ({ type: 'mediaFigure', attrs: { ...original?.attrs, preview, video: isVideo(accepted[index]) } }));
    const pending = instance.state.schema.nodes.mediaFigure;
    if (original && position !== undefined) {
      instance.view.dispatch(instance.state.tr.replaceWith(position, position + original.nodeSize, pending.create(nodes[0].attrs)).setMeta('preventUpdate', true));
    } else {
      const $pos = instance.state.doc.resolve(position ?? instance.state.selection.from);
      const at = $pos.depth ? $pos.after(1) : $pos.pos;
      instance.view.dispatch(instance.state.tr.insert(at, nodes.map(node => pending.create(node.attrs))).setMeta('preventUpdate', true));
    }
    function settle(items: (Media | undefined)[]) {
      if (instance.isDestroyed) return;
      const transaction = instance.state.tr;
      instance.state.doc.descendants((node, at) => {
        const index = urls.indexOf(node.attrs.preview);
        if (index === -1) return;
        const item = items[index];
        const from = transaction.mapping.map(at);
        if (item) transaction.setNodeMarkup(from, pending, { ...node.attrs, ...mediaAttrs(item), preview: null });
        else transaction.replaceWith(from, from + node.nodeSize, original ? [original] : []);
      });
      if (transaction.docChanged) instance.view.dispatch(transaction.setMeta('preventUpdate', !items.some(Boolean)));
    }
    config.trackUpload(importMedia(accepted).then(async ({ imported, failed }) => {
      if (failed.length) config.notify(mediaImportMessage(failed), true);
      if (imported.length) config.refresh('media');
      await Promise.all(imported.map(async ({ entry: { data } }) => {
        if (data.kind === 'video') return;
        const image = new Image();
        image.src = assetUrl(data.file);
        await image.decode().catch(() => {});
      }));
      const items = new Map(imported.map(({ index, entry }) => [index, entry.data]));
      settle(accepted.map((_, index) => items.get(index)));
      return imported.length > 0;
    }).catch(error => { settle([]); config.notify(error.message, true); return false; })
      .finally(() => urls.forEach(url => URL.revokeObjectURL(url))));
  }

  useImperativeHandle(ref, () => ({ pick, locate(file) {
    editor?.state.doc.descendants((node, position) => {
      if (typeof node.attrs.src !== 'string' || mediaReferenceFile(node.attrs.src) !== file) return;
      const element = editor.view.nodeDOM(position);
      if (element instanceof HTMLElement) element.scrollIntoView({ block: 'center' });
      return false;
    });
  } }));

  const addMedia = (items: Media[]) => {
    if (!editor || editor.isDestroyed) return;
    insert(editor, items.map(item => ({ type: 'mediaFigure', attrs: mediaAttrs(item) })));
    editor.commands.focus();
  };
  return <div className="markdown-editor" onKeyDown={event => {
    if (state?.slash && !dismissSlash && event.key === 'Escape') { event.stopPropagation(); setDismissSlash(true); }
  }}>
    {editor && <EditorToolbar editor={editor} label={english ? '英文格式' : '正文格式'} mediaLabel={mediaLabel} pick={pick}
      chooseFromLibrary={() => pickMedia(addMedia)} sourceMode={sourceMode} toggleSource={() => setSourceMode(!sourceMode)} sourceDisabled={uploading} inTable={state?.inTable}
      gamePicker={<GamePickerPopover locale={locale} select={game => {
        insert(editor, markdownToEditor(formatGameEmbedMarkdown(game, { locale, bilingual })).content!);
        editor.commands.focus('end');
      }} />} />}
    <input type="file" accept={video ? mediaFiles : imageFiles} ref={fileInput} hidden multiple onChange={event => {
      if (editor && !sourceMode) upload(editor, [...event.currentTarget.files ?? []]);
      event.currentTarget.value = '';
    }} />
    <input type="file" accept={imageFiles} ref={replacementInput} hidden onChange={event => {
      const position = replacementPosition.current?.();
      const file = event.currentTarget.files?.[0];
      replacementPosition.current = undefined;
      event.currentTarget.value = '';
      if (editor && !sourceMode && file && position !== undefined) upload(editor, [file], position, true);
    }} />
    <div className="markdown-paper" hidden={sourceMode}>
      <EditorContent editor={editor} />
      {state?.slash && !dismissSlash && <EditorToolbar editor={editor!} label="插入格式" mediaLabel={mediaLabel} pick={pick} slash />}
    </div>
    {sourceMode && <textarea className="editor-source" aria-label={english ? 'English Markdown' : 'Markdown 源码'} value={markdownText}
      onChange={event => editSource(event.target.value)} />}
  </div>;
}
