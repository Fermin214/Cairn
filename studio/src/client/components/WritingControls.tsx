import { useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { X } from 'lucide-react';
import type { AlbumCategory, Locale } from '@cairn/shared';
import { splitMarkdown } from '@cairn/shared/markdown';
import type { Bilingual, Entry } from '../../contracts.ts';
import { useNavigationGuard } from '../context.ts';
import { useWritingUploads } from './useWritingUploads.ts';
import { useAutosave, useSaveShortcut } from './useAutosave.ts';
import { Button, Modal, optionalText, showText, Tabs, TextField } from './ui.tsx';

const wideProperties = '(min-width: 1280px)';
const propertiesKey = 'cairn-studio-properties';

export function useWritingProperties(title: string) {
  const [wide, setWide] = useState(() => matchMedia(wideProperties).matches);
  const [desktop, setDesktop] = useState(() => localStorage.getItem(propertiesKey) !== 'closed');
  const [drawer, setDrawer] = useState(false);
  const open = wide ? desktop : drawer;
  const toggle = () => {
    if (!wide) { setDrawer(value => !value); return; }
    localStorage.setItem(propertiesKey, desktop ? 'closed' : 'open');
    setDesktop(!desktop);
  };
  useEffect(() => {
    const query = matchMedia(wideProperties);
    const resize = () => { setWide(query.matches); setDrawer(false); };
    query.addEventListener('change', resize);
    return () => query.removeEventListener('change', resize);
  }, []);
  return { open, toggle, closeDrawer: () => setDrawer(false), panel: (children: ReactNode) => ({ open, toggle, content: open && (wide
    ? <aside className="inspector form-stack" aria-label={title}>
      <div className="split inspector-head"><h2>{title}</h2><Button className="icon-button text-button" aria-label="收起属性" onClick={toggle}><X size={17} /></Button></div>
      {children}
    </aside>
    : <Modal title={title} className="sheet property-sheet" close={toggle}><div className="form-stack">{children}</div></Modal>) }) };
}

export function useWritingEntry<K extends 'articles' | 'gallery' | 'projects' | 'about'>(initial: Entry<K>, prepare?: (entry: Entry<K>, previous: Entry<K>) => Entry<K> | undefined) {
  const state = useAutosave<K>(initial, prepare);
  const uploads = useWritingUploads();
  const save = async () => await uploads.finish() && state.flush();
  useNavigationGuard(async leaving => await uploads.finish() && state.flush(leaving));
  useSaveShortcut(() => void save());
  return { ...state, uploads, save, updateBody: (locale: Locale, text: string) => state.setEntry(previous => ({ ...previous, body: { ...previous.body, [locale]: text } })) };
}

const normalizeSlug = (text: string) => text.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/-{2,}/g, '-');
export const savedSlug = (text: string, previous: string, key: string, reserved?: string) =>
  /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(text) && text !== reserved ? text : previous || key;

export const hasBody = (body?: Bilingual) => Object.values(body ?? {}).some(text => splitMarkdown(text).markdownText.trim());

export function draftWritingFields(entry: Entry<'articles' | 'gallery'>, previous: Entry<'articles' | 'gallery'>) {
  const title = optionalText(entry.data.title);
  const published = entry.data.status === 'published';
  return { title: title ?? (published ? previous.data.title : {}), subtitle: optionalText(entry.data.subtitle),
    body: published && !hasBody(entry.body) ? previous.body : entry.body };
}

export function SlugField({ collection, value, previous, onChange }: {
  collection: 'writing' | 'gallery'; value: string; previous?: string; onChange(value: string): void;
}) {
  return <TextField label="自定义链接" prefix={`/${collection}/`} placeholder={previous || '自动生成'} value={value}
    autoCapitalize="none" spellCheck={false} onChange={input => onChange(normalizeSlug(input))}
    onBlur={() => { const trimmed = value.replace(/^-|-$/g, ''); if (trimmed !== value) onChange(trimmed); }} />;
}

export function WritingCategories({ locale, categories, value, onChange, manage, children }: {
  locale: Locale; categories: AlbumCategory[]; value: string; onChange(value: string): void; manage(): void; children?: ReactNode;
}) {
  return <div className="paper-meta"><Tabs label="选择分类" items={categories.map(category => [category.id, category.label[locale] ?? showText(category.label)] as const)}
    value={value} onChange={onChange} /><Button className="text-button" onClick={manage}>+ 分类</Button>{children}</div>;
}
