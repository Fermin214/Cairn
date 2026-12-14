import { useEffect, useRef, useState } from 'react';
import { Trash2 } from 'lucide-react';
import type { AlbumCategory, Site } from '@cairn/shared';
import type { Entry } from '../../contracts.ts';
import { api } from '../api.ts';
import { useStudio } from '../context.ts';
import { Button, Language, Localized, Modal, newKey, optionalText, SaveState, Select, useLanguageChoice } from './ui.tsx';
import { SortableList } from './SortableList.tsx';

import { useLeavePrompt } from './useLeavePrompt.tsx';

type CategoryKey = 'articleCategories' | 'albumCategories';
type Row = AlbumCategory & { saved?: boolean };

export const categoryOptions = (categories: AlbumCategory[]) => categories.map(({ id, label }) => [id, label.zh ?? label.en ?? id] as const);
const rowsFrom = (site: Site, field: CategoryKey): Row[] => site[field].map(category => ({ ...category, saved: true }));

export function CategoryDialog({ initial, field, entries, close, onSaved }: {
  initial: Entry<'site'>; field: CategoryKey; entries: { data: { category: string } }[]; close(): void;
  onSaved?(site: Entry<'site'>, moves: Record<string, string>): void;
}) {
  const { bilingual, notify, refresh } = useStudio();
  const [locale, language] = useLanguageChoice(bilingual);
  const [rows, setRows] = useState(() => rowsFrom(initial.data, field));
  const [moves, setMoves] = useState<Record<string, string>>({});
  const [removing, setRemoving] = useState<string>();
  const [target, setTarget] = useState('');
  const [busy, setBusy] = useState(false);
  const [closing, setClosing] = useState(false);
  const [composing, setComposing] = useState(false);
  const commit = useRef(initial);
  const request = useRef<Promise<boolean>>(undefined);
  const [failed, setFailed] = useState(false);
  const needsConfirmation = rows.some(row => !row.saved) || Object.keys(moves).length > 0 || rows.length !== commit.current.data[field].length;
  const dirty = JSON.stringify(rows) !== JSON.stringify(rowsFrom(commit.current.data, field));
  const articles = field === 'articleCategories';
  const references = new Map<string, number>();
  for (const { data: { category } } of entries) {
    const current = moves[category] ?? category;
    references.set(current, (references.get(current) ?? 0) + 1);
  }
  const update = (id: string, change: Partial<Row>) => setRows(value => value.map(row => row.id === id ? { ...row, ...change } : row));
  function remove(id: string, destination?: string) {
    if (destination) setMoves(current => ({ ...Object.fromEntries(Object.entries(current).map(([from, to]) => [from, to === id ? destination : to])), [id]: destination }));
    setRows(value => value.filter(row => row.id !== id));
    setRemoving(undefined);
  }
  function save(confirmed = true) {
    if (request.current) return request.current;
    const pending = write(confirmed).finally(() => { request.current = undefined; });
    request.current = pending;
    return pending;
  }
  async function write(confirmed: boolean) {
    if (!confirmed && JSON.stringify(rows) === JSON.stringify(rowsFrom(commit.current.data, field))) return true;
    const reserved = new Set(['all', ...commit.current.data[field].map(row => row.id), ...rows.map(row => row.id)]);
    const ids = new Map<string, string>();
    const categories = rows.map(({ id, label, saved }) => {
      const slug = label.en?.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
      const finalId = !saved && slug && !reserved.has(slug) ? slug : id;
      reserved.add(finalId);
      ids.set(id, finalId);
      return { id: finalId, label: optionalText(label) ?? {} };
    });
    if (categories.some(row => !optionalText(row.label))) { notify('请为每个分类填写名称', true); return false; }
    const migrations = Object.fromEntries(Object.entries(moves).map(([from, to]) => [from, ids.get(to) ?? to]));
    setBusy(true); setFailed(false);
    try {
      const result = await api<Entry<'site'>>('/categories/reassign', 'POST', {
        site: {
          data: { ...commit.current.data, [field]: categories },
          baseRevision: commit.current.revision,
          before: { data: commit.current.data },
        },
        field,
        moves: { [field]: migrations },
      });
      commit.current = result; refresh(); onSaved?.(result, migrations); if (confirmed) close();
      return true;
    } catch (error) {
      setFailed(true); notify((error as Error).message, true);
      return false;
    } finally { setBusy(false); }
  }

  const title = articles ? '管理文章分类' : '管理影集分类';
  useEffect(() => {
    if (!dirty || closing || composing || needsConfirmation || !!removing || rows.some(row => !optionalText(row.label))) return;
    let active = true;
    const timer = setTimeout(async () => {
      if (request.current) await request.current;
      if (active) void save(false);
    }, 600);
    return () => { active = false; clearTimeout(timer); };
  }, [rows, composing, needsConfirmation, removing, closing]);
  const { confirm, prompt } = useLeavePrompt({ title: '分类尚未保存', busy, save,
    dirty: needsConfirmation && dirty });
  const leave = async () => {
    if (closing) return;
    if (needsConfirmation) { if (await confirm()) close(); return; }
    setClosing(true);
    try {
      if (request.current && !await request.current) return;
      if (await save(false)) close();
    } finally { setClosing(false); }
  };

  return <><Modal title={title} close={() => void leave()} closeDisabled={closing} tools={language}>
    <Language.Provider value={locale}>
      <form className="category-form" inert={closing || busy && needsConfirmation} onCompositionStart={() => setComposing(true)} onCompositionEnd={() => setComposing(false)} onSubmit={event => { event.preventDefault(); void save(); }}>
        <SortableList items={rows} identify={row => row.id} onChange={setRows} render={(row, _index, handle) => <div className="category-row">
          {handle}<Localized label="名称" hideLabel value={row.label} onChange={label => update(row.id, { label })} />
          <Button className="text-button icon-button" aria-label={`删除分类 ${categoryOptions([row])[0][1]}`} title="删除分类"
            disabled={rows.length <= 1 || busy || removing === row.id} onClick={() => {
              if (!references.get(row.id)) { remove(row.id); return; }
              setRemoving(row.id); setTarget(rows.find(item => item.id !== row.id)!.id);
            }}><Trash2 size={17} aria-hidden="true" /></Button>
          {removing === row.id && <div className="category-move">
            <Select label={`迁入目标分类（${references.get(row.id)} ${articles ? '篇文章' : '组影集'}）`} value={target} onChange={setTarget}
              options={categoryOptions(rows.filter(item => item.id !== row.id))} />
            <div className="actions"><Button onClick={() => setRemoving(undefined)}>取消</Button>
              <Button onClick={() => remove(row.id, target)}>迁入并删除</Button></div>
          </div>}
        </div>} />
        <div className="split modal-actions"><Button disabled={busy} onClick={() => setRows(value => [...value, { id: newKey('category'), label: {} }])}>新增分类</Button>
          <div className="actions">{needsConfirmation ? <><Button onClick={() => void leave()}>取消</Button><Button primary type="submit" disabled={busy || !!removing}>保存</Button></>
            : <><SaveState status={failed ? 'error' : busy ? 'saving' : dirty ? 'pending' : 'saved'} retry={() => void save(false)} />
              <Button onClick={() => void leave()} disabled={busy}>完成</Button></>}</div></div>
      </form>
    </Language.Provider>
  </Modal>{prompt}</>;
}
