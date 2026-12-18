import { useEffect, useId, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { Bold, CodeXml, Gamepad2, Heading2, Heading3, ImagePlus, Images, Italic, Link, List, ListOrdered, Quote, Strikethrough, Table2, Code } from 'lucide-react';

function TextIcon({ size = 17 }: { size?: number }) {
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M6 6h12" />
    <path d="M12 6v12" />
  </svg>;
}
import type { Ctx } from '@milkdown/kit/ctx';
import { commandsCtx, editorViewCtx } from '@milkdown/kit/core';
import { toggleLinkCommand } from '@milkdown/kit/component/link-tooltip';
import {
  codeBlockSchema, createCodeBlockCommand, headingSchema, setBlockTypeCommand, toggleEmphasisCommand, toggleStrongCommand,
  turnIntoTextCommand, wrapInBlockquoteCommand, wrapInBulletListCommand, wrapInOrderedListCommand, toggleInlineCodeCommand,
} from '@milkdown/kit/preset/commonmark';
import { insertTableCommand, toggleStrikethroughCommand } from '@milkdown/kit/preset/gfm';
import { SlashProvider } from '@milkdown/kit/plugin/slash';
import { Plugin } from '@milkdown/kit/prose/state';
import type { EditorView } from '@milkdown/kit/prose/view';
import { $prose } from '@milkdown/kit/utils';
import { Button } from './ui.tsx';

const command = (ctx: Ctx) => ctx.get(commandsCtx);
const heading = (ctx: Ctx, level: number) => command(ctx).call(setBlockTypeCommand.key, { nodeType: headingSchema.type(ctx), attrs: { level } });

const formats = [
  { id: 'text', label: '正文', Icon: TextIcon, run: (ctx: Ctx) => command(ctx).call(turnIntoTextCommand.key) },
  { id: 'h2', label: '二级标题', Icon: Heading2, run: (ctx: Ctx) => heading(ctx, 2) },
  { id: 'h3', label: '三级标题', Icon: Heading3, run: (ctx: Ctx) => heading(ctx, 3) },
  { id: 'bold', label: '加粗', Icon: Bold, run: (ctx: Ctx) => command(ctx).call(toggleStrongCommand.key) },
  { id: 'italic', label: '斜体', Icon: Italic, run: (ctx: Ctx) => command(ctx).call(toggleEmphasisCommand.key) },
  { id: 'link', label: '链接', Icon: Link, run: (ctx: Ctx) => command(ctx).call(toggleLinkCommand.key) },
  { id: 'quote', label: '引用', Icon: Quote, run: (ctx: Ctx) => command(ctx).call(wrapInBlockquoteCommand.key) },
  { id: 'ul', label: '无序列表', Icon: List, run: (ctx: Ctx) => command(ctx).call(wrapInBulletListCommand.key) },
  { id: 'ol', label: '有序列表', Icon: ListOrdered, run: (ctx: Ctx) => command(ctx).call(wrapInOrderedListCommand.key) },
  { id: 'code', label: '代码块', Icon: CodeXml, run: (ctx: Ctx) => command(ctx).call(createCodeBlockCommand.key, { language: '' }) },
  { id: 'table', label: '插入表格', Icon: Table2, run: (ctx: Ctx) => command(ctx).call(insertTableCommand.key) },
  { id: 'media', label: '插图', Icon: ImagePlus, run: undefined },
  { id: 'strike', label: '删除线', Icon: Strikethrough, run: (ctx: Ctx) => command(ctx).call(toggleStrikethroughCommand.key) },
  { id: 'inline-code', label: '行内代码', Icon: Code, run: (ctx: Ctx) => command(ctx).call(toggleInlineCodeCommand.key) },
] as const;

type Format = typeof formats[number];
const groups = [formats.slice(0, 3), formats.slice(3, 6), formats.slice(6, 9), formats.slice(9, 12)];
const groupNames = ['段落', '文字', '引用与列表', '插入'];

function apply(format: Format, ctx: Ctx, pick: () => void) {
  const view = ctx.get(editorViewCtx);
  view.focus();
  if (format.id === 'code' && view.state.selection.$from.parent.content.size) {
    command(ctx).call(setBlockTypeCommand.key, { nodeType: codeBlockSchema.type(ctx) });
  } else if (format.run) format.run(ctx);
  else pick();
}

export function GamePickerButton({ games, select }: { games: { key: string; title: string; year: number }[]; select(key: string): void }) {
  const id = useId();
  const popover = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  useEffect(() => {
    const close = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || !popover.current?.matches(':popover-open')) return;
      event.preventDefault();
      event.stopPropagation();
      popover.current.hidePopover();
    };
    window.addEventListener('keydown', close, true);
    return () => window.removeEventListener('keydown', close, true);
  }, []);
  return <>
    <Button className="text-button icon-button" aria-label="插入游戏卡片" title="插入游戏卡片" aria-haspopup="menu"
      aria-expanded={open} popoverTarget={id} onMouseDown={event => event.preventDefault()}>
      <Gamepad2 size={17} aria-hidden="true" />
    </Button>
    <div id={id} ref={popover} className="game-picker" popover="auto" role="menu" aria-label="插入游戏卡片"
      onToggle={event => setOpen(event.newState === 'open')}>
      <div className="meta game-picker-heading">插入游戏卡片</div>
      {games.map(game => <Button key={game.key} className="text-button game-picker-item" role="menuitem" onClick={() => {
        popover.current?.hidePopover();
        select(game.key);
      }}><span>{game.title}</span><span className="meta tabular">{game.year}</span></Button>)}
    </div>
  </>;
}

export function EditorToolbar({ context, label, state, pick, mediaLabel, chooseFromLibrary, gamePicker, note = false }: {
  context(): Ctx | undefined; label: string; state: string[]; pick(): void; mediaLabel: string; chooseFromLibrary(): void;
  gamePicker?: ReactNode; note?: boolean;
}) {
  const [index, setIndex] = useState(0);
  const nativeFocus = 'focusGroup' in HTMLElement.prototype;
  const pressed = ['text', 'h2', 'h3', 'bold', 'italic', 'strike', 'inline-code', 'link', 'quote', 'ul'];
  const shown = note ? [['bold', 'strike', 'link', 'quote', 'ul'].map(id => formats.find(format => format.id === id)!)] : groups;
  const buttons = shown.flat();
  return <div className={note ? 'composer-formats' : 'editor-toolbar'} role="toolbar" aria-label={label} {...{ focusgroup: 'toolbar wrap' }}
    onKeyDown={event => {
      if (nativeFocus || !(event.target instanceof HTMLButtonElement) || !event.target.hasAttribute('data-format') || !['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
      event.preventDefault();
      const next = event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1 :
        (index + buttons.length + (event.key === 'ArrowLeft' ? -1 : 1)) % buttons.length;
      event.currentTarget.querySelectorAll<HTMLButtonElement>('[data-format]')[next].focus();
    }}>
    {shown.map((group, number) => <div key={groupNames[number]} role="group" aria-label={note ? '常用格式' : groupNames[number]}>
      {group.map(format => {
        const { id, Icon } = format;
        const name = id === 'media' ? mediaLabel : format.label;
        const position = buttons.indexOf(format);
        return <Button key={id} data-format={id} className="text-button icon-button" aria-label={id === 'text' ? '设为正文' : name} title={name}
          tabIndex={nativeFocus || position === index ? undefined : -1} onFocus={() => setIndex(position)}
          aria-pressed={pressed.includes(id) ? state.includes(id) : undefined}
          onMouseDown={event => event.preventDefault()} onClick={() => { const ctx = context(); if (ctx) apply(format, ctx, pick); }}>
          <Icon size={17} aria-hidden="true" />
        </Button>;
      })}
      {groupNames[number] === '插入' && <Button className="text-button icon-button" aria-label="从媒体库选择" title="从媒体库选择"
        onMouseDown={event => event.preventDefault()} onClick={chooseFromLibrary}><Images size={17} aria-hidden="true" /></Button>}
      {groupNames[number] === '插入' && gamePicker}
    </div>)}
  </div>;
}

export function slashMenu(pick: () => void, mediaLabel: string, note = false) {
  return $prose(ctx => {
    const container = document.createElement('div');
    container.className = 'milkdown-slash-menu writing-slash';
    container.dataset.show = 'false';
    container.setAttribute('role', 'group');
    container.setAttribute('aria-label', '插入格式');
    let at = -1;
    let active = -1;
    const matches = (view: EditorView) => view.state.selection.empty && view.state.selection.from === at &&
      view.state.selection.$from.parent.textContent === '/';
    const provider = new SlashProvider({ content: container, debounce: 0, offset: 7, shouldShow: view => view.hasFocus() && matches(view) });
    const close = () => { at = -1; provider.hide(); };
    const items = formats.filter(format => (note ? ['quote', 'ul', 'ol'] : ['h2', 'h3', 'quote', 'ul', 'code', 'table', 'media']).includes(format.id));
    const run = (view: EditorView, format: Format) => {
      if (!matches(view)) return;
      view.dispatch(view.state.tr.delete(at - 1, at));
      close();
      apply(format, ctx, pick);
    };
    const buttons = items.map(format => {
      const button = document.createElement('button');
      button.type = 'button';
      button.tabIndex = -1;
      button.textContent = format.id === 'media' ? mediaLabel : format.label;
      button.onmousedown = event => event.preventDefault();
      button.onclick = () => run(ctx.get(editorViewCtx), format);
      container.append(button);
      return button;
    });
    const highlight = (index: number) => {
      active = index;
      buttons.forEach((button, position) => { button.dataset.active = String(position === index); });
    };
    return new Plugin({
      view(view) {
        provider.update(view);
        return { update(next) { if (!matches(next)) close(); provider.update(next); },
          destroy() { provider.destroy(); container.remove(); } };
      },
      props: {
        handleTextInput(view, from, to, text) {
          const parent = view.state.doc.resolve(from).parent;
          if (text !== '/' || from !== to || parent.type.name !== 'paragraph' || parent.content.size) return false;
          at = from + 1;
          highlight(-1);
          view.dispatch(view.state.tr.insertText(text, from, to));
          return true;
        },
        handleKeyDown(view, event) {
          if (!matches(view) || container.dataset.show !== 'true') return false;
          if (event.key === 'Escape') { close(); return true; }
          if (event.key === 'Enter' && active >= 0) { run(view, items[active]); return true; }
          if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return false;
          highlight(active < 0 ? (event.key === 'ArrowDown' ? 0 : items.length - 1) : (active + items.length + (event.key === 'ArrowDown' ? 1 : -1)) % items.length);
          return true;
        },
        handleDOMEvents: { blur() { close(); return false; } },
      },
    });
  });
}
