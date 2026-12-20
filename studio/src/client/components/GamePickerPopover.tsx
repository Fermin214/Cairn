import { useId, useRef, useState } from 'react';
import { Gamepad2, X } from 'lucide-react';
import { localize } from '@cairn/shared';
import type { Game, Locale } from '@cairn/shared';
import { mediaUrl } from '../api.ts';
import { useEntries } from '../context.ts';
import { Button } from './ui.tsx';
import '../styles/writing-objects.css';

export function GamePickerPopover({ locale, select }: { locale: Locale; select(game: Game): void }) {
  const id = useId();
  const popover = useRef<HTMLDivElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const games = useEntries('games');
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  const filtered = (games ?? []).filter(({ data }) => localize(data.title, locale).trim() &&
    `${data.title.zh ?? ''} ${data.title.en ?? ''}`.toLowerCase().includes(query.trim().toLowerCase()));
  const close = () => popover.current?.hidePopover();
  const choose = (game: Game) => { close(); select(game); };
  return <>
    <Button className="text-button icon-button" aria-label="插入游戏卡片" title="插入游戏卡片" aria-haspopup="dialog" aria-expanded={open}
      popoverTarget={id} onMouseDown={event => event.preventDefault()}><Gamepad2 size={17} aria-hidden="true" /></Button>
    <div id={id} ref={popover} className="game-picker" popover="auto" role="dialog" aria-label="插入游戏卡片"
      onToggle={event => {
        const opened = event.newState === 'open';
        setOpen(opened);
        if (opened) { setQuery(''); setActive(0); search.current?.focus(); }
      }} onKeyDown={event => {
        if (event.nativeEvent.isComposing) return;
        if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close(); }
        if (!filtered.length || !['ArrowDown', 'ArrowUp', 'Enter'].includes(event.key)) return;
        if (event.key === 'Enter' && event.target !== search.current) return;
        event.preventDefault();
        if (event.key === 'Enter') { choose(filtered[Math.min(active, filtered.length - 1)].data); return; }
        const index = (active + filtered.length + (event.key === 'ArrowDown' ? 1 : -1)) % filtered.length;
        setActive(index);
        popover.current?.querySelectorAll('.game-picker-item')[index]?.scrollIntoView({ block: 'nearest' });
      }}>
      <input className="writing-object-input" ref={search} autoFocus type="search" aria-label="搜索游戏" placeholder="搜索游戏"
        value={query} onChange={event => { setQuery(event.target.value); setActive(0); }} />
      {filtered.map(({ data }, index) => <Button key={data.id} className="text-button game-picker-item" data-active={index === active}
        onClick={() => choose(data)}><span>{localize(data.title, locale)}</span><span className="meta tabular">{data.year}</span></Button>)}
    </div>
  </>;
}

export function GameWritingCard({ game, title, note, locale, change, remove }: {
  game?: Game; title: string; note: string; locale: Locale; change(note: string): void; remove(): void;
}) {
  const name = game ? localize(game.title, locale) : title;
  return <div className="game-writing-card">
    <span className="game-writing-cover">{game?.coverMediaId ? <img src={`${mediaUrl(game.coverMediaId)}?thumb=1`} alt="" /> : game?.typoChar ?? name[0]}</span>
    <div className="game-writing-copy"><strong>{name}</strong>
      <input className="writing-object-input" aria-label="游戏卡片短评" placeholder={game ? localize(game.note, locale).replace(/\s+/g, ' ') || '短评' : '短评'}
        value={note} onChange={event => change(event.target.value)} />
    </div>
    <Button className="text-button icon-button" title="移除游戏卡片" aria-label="移除游戏卡片" onClick={remove}><X size={16} /></Button>
  </div>;
}
