import { useId, useRef, useState } from 'react';
import { ChevronDown } from 'lucide-react';
import { Button } from './ui.tsx';
import '../styles/writing-objects.css';

export interface EntityPickerOption {
  value: string;
  label: string;
  searchText?: string;
}

export function EntityPicker({ label, value, options, onChange }: {
  label: string;
  value: string;
  options: readonly EntityPickerOption[];
  onChange(value: string): void;
}) {
  const id = useId();
  const popover = useRef<HTMLDivElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [moved, setMoved] = useState<number>();
  const term = query.trim().toLocaleLowerCase();
  const filtered = options.filter(({ label, searchText }) => (searchText ?? label).toLocaleLowerCase().includes(term));
  const defaultActive = term ? (filtered.length ? 1 : -1) : 0;
  const active = moved !== undefined && moved <= filtered.length ? moved : defaultActive;
  const close = () => popover.current?.hidePopover();
  const choose = (next: string) => { close(); onChange(next); };
  const selected = options.find(option => option.value === value)?.label || '无';

  return <div className="field entity-picker-field">
    <label htmlFor={id}>{label}</label>
    <Button id={id} className="entity-picker-trigger" aria-label={label} aria-haspopup="dialog" aria-expanded={open}
      popoverTarget={`picker-${id}`}>
      <span>{selected}</span>
      <ChevronDown size={14} aria-hidden="true" />
    </Button>
    <div id={`picker-${id}`} ref={popover} className="entity-picker" popover="auto" role="dialog" aria-label={label}
      onToggle={event => {
        const opened = event.newState === 'open';
        setOpen(opened);
        if (opened) { setQuery(''); setMoved(undefined); search.current?.focus(); }
      }} onKeyDown={event => {
        if (event.nativeEvent.isComposing) return;
        if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close(); }
        if (!['ArrowDown', 'ArrowUp', 'Enter'].includes(event.key)) return;
        if (event.key === 'Enter' && event.target !== search.current) return;
        event.preventDefault();
        const count = filtered.length + 1;
        if (event.key === 'Enter') {
          if (active >= 0) choose(active === 0 ? '' : filtered[active - 1].value);
          return;
        }
        const next = active < 0 ? 0 : (active + count + (event.key === 'ArrowDown' ? 1 : -1)) % count;
        setMoved(next);
        popover.current?.querySelectorAll<HTMLButtonElement>('.entity-picker-item')[next]?.scrollIntoView({ block: 'nearest' });
      }}>
      <input className="writing-object-input" ref={search} type="search" aria-label={`搜索${label}`} placeholder={`搜索${label}`} value={query}
        onChange={event => { setQuery(event.target.value); setMoved(undefined); }} />
      <Button className="text-button entity-picker-item" data-active={active === 0} aria-pressed={!value} onClick={() => choose('')}>无</Button>
      {filtered.map((option, index) => <Button key={option.value} className="text-button entity-picker-item" data-active={active === index + 1}
        aria-pressed={value === option.value} onClick={() => choose(option.value)}><span>{option.label}</span></Button>)}
    </div>
  </div>;
}
