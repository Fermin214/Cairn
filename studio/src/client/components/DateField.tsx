import { useId, useRef, useState } from 'react';
import { CalendarDays, ChevronLeft, ChevronRight } from 'lucide-react';
import { Button, today } from './ui.tsx';

const weekdays = ['一', '二', '三', '四', '五', '六', '日'];
const months = Array.from({ length: 12 }, (_, month) => month);
const digits = (value: number, length = 2) => String(value).padStart(length, '0');
type Panel = 'days' | 'months' | 'years';

function monthOf(value: string) {
  const [year, month] = value.split('-').map(Number);
  return year * 12 + month - 1;
}

function dateOf(year: number, month: number, day = 1) {
  const date = new Date(0);
  date.setUTCFullYear(year, month, day);
  return date;
}

export function DateField({ label, value, onChange }: { label: string; value: string; onChange(value: string): void }) {
  const id = useId();
  const popover = useRef<HTMLDivElement>(null);
  const [view, setView] = useState(() => monthOf(value));
  const [panel, setPanel] = useState<Panel>('days');
  const year = Math.floor(view / 12);
  const month = view % 12;
  const yearStart = Math.max(0, Math.floor(year / 12) * 12);
  const years = Array.from({ length: 12 }, (_, index) => yearStart + index).filter(item => item <= 9999);
  const first = (dateOf(year, month).getUTCDay() + 6) % 7;
  const days = dateOf(year, month + 1, 0).getUTCDate();
  const current = today();
  const [selectedYear, selectedMonth] = value.split('-').map(Number);

  function open() {
    setView(monthOf(value));
    setPanel('days');
  }

  function select(date: string) {
    popover.current?.hidePopover();
    onChange(date);
  }

  function step(delta: number) {
    if (panel === 'days') setView(Math.min(9999 * 12 + 11, Math.max(0, view + delta)));
    else if (panel === 'months') setView(Math.min(9999, Math.max(0, year + delta)) * 12 + month);
    else setView(Math.min(9999, Math.max(0, year + delta * 12)) * 12 + month);
  }

  const prevLabel = panel === 'years' ? '前十二年' : panel === 'months' ? '上一年' : '上个月';
  const nextLabel = panel === 'years' ? '后十二年' : panel === 'months' ? '下一年' : '下个月';
  const prevDisabled = panel === 'days' ? view === 0 : panel === 'months' ? year === 0 : yearStart === 0;
  const nextDisabled = panel === 'days' ? view === 9999 * 12 + 11 : panel === 'months' ? year === 9999 : yearStart + 12 > 9999;

  return <>
    <Button className="text-button date-trigger" aria-label={`${label} ${value}`} popoverTarget={id} onClick={open}>
      <CalendarDays size={16} aria-hidden="true" /> <time dateTime={value}>{value}</time>
    </Button>
    <div id={id} className="date-popover" ref={popover} popover="auto" role="dialog" aria-label={label}>
      <div className="date-navigation">
        <Button className="text-button icon-button" aria-label={prevLabel} disabled={prevDisabled} onClick={() => step(-1)}>
          <ChevronLeft size={17} aria-hidden="true" />
        </Button>
        <div className="date-heading">
          <Button className="text-button date-switch" aria-label="选择年份" aria-pressed={panel === 'years'}
            onClick={() => setPanel(currentPanel => currentPanel === 'years' ? 'days' : 'years')}>
            {panel === 'years' ? `${years[0]}–${years.at(-1)}` : `${digits(year, 4)} 年`}
          </Button>
          {panel !== 'years' && <Button className="text-button date-switch" aria-label="选择月份" aria-pressed={panel === 'months'}
            onClick={() => setPanel(currentPanel => currentPanel === 'months' ? 'days' : 'months')}>
            {month + 1} 月
          </Button>}
        </div>
        <Button className="text-button icon-button" aria-label={nextLabel} disabled={nextDisabled} onClick={() => step(1)}>
          <ChevronRight size={17} aria-hidden="true" />
        </Button>
      </div>
      {panel === 'days' && <div className="date-days">
        {weekdays.map(day => <span key={day} className="meta" aria-hidden="true">{day}</span>)}
        {Array.from({ length: days }, (_, index) => {
          const date = `${digits(year, 4)}-${digits(month + 1)}-${digits(index + 1)}`;
          return <button key={date} type="button" aria-label={date} aria-pressed={date === value} aria-current={date === current ? 'date' : undefined}
            style={index === 0 ? { gridColumnStart: first + 1 } : undefined} onClick={() => select(date)}>{index + 1}</button>;
        })}
      </div>}
      {panel === 'months' && <div className="date-grid">
        {months.map(item => <button key={item} type="button" aria-pressed={year === selectedYear && item + 1 === selectedMonth}
          onClick={() => { setView(year * 12 + item); setPanel('days'); }}>{item + 1} 月</button>)}
      </div>}
      {panel === 'years' && <div className="date-grid">
        {years.map(item => <button key={item} type="button" aria-pressed={item === selectedYear}
          onClick={() => { setView(item * 12 + month); setPanel('months'); }}>{item}</button>)}
      </div>}
      <Button className="text-button date-today" onClick={() => select(current)}>今天</Button>
    </div>
  </>;
}
