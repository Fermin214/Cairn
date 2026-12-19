import { useRef } from 'react';
import type { ReactNode } from 'react';
import { Bold, Link, List, Quote, Strikethrough } from 'lucide-react';
import type { Locale } from '@cairn/shared';
import { formatGameEmbedMarkdown, markdownGameReferences } from '@cairn/shared/markdown';
import { useEntries, useStudio } from '../context.ts';
import { GamePickerPopover, GameWritingCard } from './GamePickerPopover.tsx';
import { Button } from './ui.tsx';

const formats = [
  ['bold', '加粗', Bold, '**', '**'], ['strike', '删除线', Strikethrough, '~~', '~~'], ['link', '链接', Link, '[', '](https://)'],
  ['quote', '引用', Quote, '> ', ''], ['ul', '无序列表', List, '- ', ''],
] as const;

export function NoteComposer({ value, locale, onChange, onAttachFiles, placeholder, footer }: {
  value: string; locale: Locale; onChange(text: string): void; onAttachFiles(files: File[]): void; placeholder?: string;
  footer(gamePicker: ReactNode, formats: ReactNode): ReactNode;
}) {
  const input = useRef<HTMLTextAreaElement>(null);
  const games = useEntries('games');
  const { bilingual } = useStudio();
  const insert = (prefix: string, suffix: string, block = false) => {
    const element = input.current!;
    let { selectionStart: from, selectionEnd: to } = element;
    if (block && !suffix) { from = value.lastIndexOf('\n', from - 1) + 1; to = from; }
    const before = value.slice(0, from);
    const after = value.slice(to);
    const selected = value.slice(from, to);
    const text = block && suffix ? `${before && !before.endsWith('\n\n') ? before.endsWith('\n') ? '\n' : '\n\n' : ''}${prefix}${after.startsWith('\n\n') ? '' : after.startsWith('\n') ? '\n' : '\n\n'}` : prefix + selected + suffix;
    onChange(before + text + after);
    const caret = from + (block && suffix || selected ? text.length : prefix.length);
    requestAnimationFrame(() => { element.focus(); element.setSelectionRange(caret, caret); });
  };
  return <>
    <textarea key={locale} ref={input} className="note-composer-input" aria-label="动态内容" value={value} placeholder={placeholder}
      onChange={event => onChange(event.target.value)} onPaste={event => {
        if (!event.clipboardData.files.length) return;
        event.preventDefault(); onAttachFiles([...event.clipboardData.files]);
      }} />
    {markdownGameReferences(value).map(({ gameId, position, title, locale: language, customNote }, index) => {
      const game = games?.find(({ data }) => data.id === gameId)?.data;
      const replace = (source: string) => onChange(value.slice(0, position!.start.offset) + source + value.slice(position!.end.offset));
      return <GameWritingCard key={`${gameId}:${index}`} game={game} title={title} locale={language ?? locale} note={customNote}
        change={customNote => replace(formatGameEmbedMarkdown({ id: gameId, title: { [language ?? locale]: title } }, { locale: language ?? locale, bilingual: !!language, customNote }))}
        remove={() => replace('')} />;
    })}
    {footer(<GamePickerPopover locale={locale} select={game => insert(formatGameEmbedMarkdown(game, { locale, bilingual }), '\n', true)} />,
      <div className="composer-formats" role="toolbar" aria-label="常用格式"><div>
        {formats.map(([id, label, Icon, prefix, suffix]) => <Button key={id} className="text-button icon-button" data-format={id} aria-label={label} title={label}
          onMouseDown={event => event.preventDefault()} onClick={() => insert(prefix, suffix, !suffix)}><Icon size={17} aria-hidden="true" /></Button>)}
      </div></div>)}
  </>;
}
