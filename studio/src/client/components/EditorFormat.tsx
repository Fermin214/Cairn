import { useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { Bold, CodeXml, FileCode, Heading2, Heading3, ImagePlus, Images, Italic, Link, List, ListOrdered, Minus, Quote, Table2, Type } from 'lucide-react';
import type { ChainedCommands, Editor } from '@tiptap/react';
import { Button } from './ui.tsx';

const formats = [
  ['设为正文', Type, (chain: ChainedCommands) => chain.setParagraph(), 'paragraph'],
  ['二级标题', Heading2, (chain: ChainedCommands) => chain.toggleHeading({ level: 2 }), 'h2'],
  ['三级标题', Heading3, (chain: ChainedCommands) => chain.toggleHeading({ level: 3 }), 'h3'],
  ['加粗', Bold, (chain: ChainedCommands) => chain.toggleBold(), 'bold'],
  ['斜体', Italic, (chain: ChainedCommands) => chain.toggleItalic(), 'italic'],
  ['引用', Quote, (chain: ChainedCommands) => chain.toggleBlockquote(), 'blockquote'],
  ['无序列表', List, (chain: ChainedCommands) => chain.toggleBulletList(), 'bulletList'],
  ['有序列表', ListOrdered, (chain: ChainedCommands) => chain.toggleOrderedList(), 'orderedList'],
  ['代码块', CodeXml, (chain: ChainedCommands) => chain.toggleCodeBlock(), 'codeBlock'],
  ['插入表格', Table2, (chain: ChainedCommands) => chain.insertTable({ rows: 3, cols: 3 }), 'table'],
  ['分割线', Minus, (chain: ChainedCommands) => chain.setHorizontalRule(), 'horizontalRule'],
] as const;

export function EditorToolbar({ editor, label, mediaLabel, pick, chooseFromLibrary, sourceMode, toggleSource, sourceDisabled, gamePicker, slash, inTable }: {
  editor: Editor; label: string; mediaLabel: string; pick(): void; chooseFromLibrary?(): void; sourceMode?: boolean;
  toggleSource?(): void; sourceDisabled?: boolean; gamePicker?: ReactNode; slash?: boolean; inTable?: boolean;
}) {
  const linkForm = useRef<HTMLDivElement>(null);
  const [url, setUrl] = useState('');
  const chain = () => {
    const commands = editor.chain().focus();
    const { $from } = editor.state.selection;
    return slash ? commands.deleteRange({ from: $from.start(), to: $from.end() }) : commands;
  };
  const mouseDown = (event: React.MouseEvent) => event.preventDefault();
  const upload = () => {
    if (slash) chain().run();
    pick();
  };
  const button = ([name, Icon, run, type]: typeof formats[number]) => <Button key={type} className="text-button icon-button" aria-label={name}
    title={name} aria-pressed={type === 'h2' || type === 'h3' ? editor.isActive('heading', { level: Number(type[1]) }) : editor.isActive(type)}
    onMouseDown={mouseDown} onClick={() => run(chain()).run()}>{slash ? name : <Icon size={17} />}</Button>;
  if (slash) return <div className="writing-slash" role="group" aria-label={label}>
    {[1, 2, 5, 6, 8, 9, 10].map(index => button(formats[index]))}<Button onMouseDown={mouseDown} onClick={upload}>{mediaLabel}</Button>
  </div>;
  return <div className="editor-toolbar" role="toolbar" aria-label={label}>
    {!sourceMode && <>
      <div>{formats.slice(0, 3).map(button)}</div>
      <div>{formats.slice(3, 5).map(button)}
        <Button className="text-button icon-button" title="链接" aria-label="链接" aria-pressed={editor.isActive('link')} onMouseDown={mouseDown} onClick={() => {
          setUrl(editor.getAttributes('link').href ?? ''); linkForm.current?.showPopover();
        }}><Link size={17} /></Button>
        <div popover="auto" ref={linkForm} className="editor-link" role="dialog" aria-label="链接" onKeyDown={event => {
          if (event.key === 'Escape') { event.stopPropagation(); linkForm.current?.hidePopover(); editor.commands.focus(); }
          if (event.key !== 'Enter' || event.nativeEvent.isComposing) return;
          event.preventDefault();
          const commands = editor.chain().focus().extendMarkRange('link');
          if (url.trim()) commands.setLink({ href: url.trim() }).run();
          else commands.unsetLink().run();
          linkForm.current?.hidePopover();
        }}><input className="writing-object-input" autoFocus placeholder="粘贴链接" aria-label="粘贴链接" value={url} onChange={event => setUrl(event.target.value)} /></div>
      </div>
      <div>{formats.slice(5, 8).map(button)}</div>
      <div>{formats.slice(8).map(button)}
        <Button className="text-button icon-button" aria-label={mediaLabel} title={mediaLabel} onMouseDown={mouseDown} onClick={upload}><ImagePlus size={17} /></Button>
        <Button className="text-button icon-button" aria-label="从媒体库选择" title="从媒体库选择" onMouseDown={mouseDown} onClick={chooseFromLibrary}><Images size={17} /></Button>
        {gamePicker}
      </div>
      {inTable && <div>
        <Button className="text-button" onMouseDown={mouseDown} onClick={() => chain().addRowAfter().run()}>插入行</Button>
        <Button className="text-button" onMouseDown={mouseDown} onClick={() => chain().addColumnAfter().run()}>插入列</Button>
        <Button className="text-button" onMouseDown={mouseDown} onClick={() => chain().deleteRow().run()}>删除行</Button>
        <Button className="text-button" onMouseDown={mouseDown} onClick={() => chain().deleteColumn().run()}>删除列</Button>
      </div>}
    </>}
    <div><Button className="text-button icon-button" aria-label="Markdown 源码" title="Markdown 源码" aria-pressed={sourceMode} disabled={sourceDisabled} onClick={toggleSource}><FileCode size={17} /></Button></div>
  </div>;
}
