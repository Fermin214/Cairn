import { useRef, useState } from 'react';
import type { DragEvent, ReactNode } from 'react';
import type { AlbumCategory } from '@cairn/shared';
import type { LocalSettings, ObsidianScan, ObsidianScanRow } from '../../contracts.ts';
import { api } from '../api.ts';
import { useData, useStudio } from '../context.ts';
import { categoryOptions } from './CategoryDialog.tsx';
import { Button, Check, Modal, Select, TextField } from './ui.tsx';

type Result = { path: string; id: string; error?: string };

export async function droppedNotes(event: DragEvent) {
  const roots = [...event.dataTransfer.items].map(item => item.webkitGetAsEntry()).filter(entry => entry !== null);
  const fallback = [...event.dataTransfer.files];
  async function gather(entry: FileSystemEntry): Promise<{ file: File; path: string }[]> {
    if (entry.isFile) return new Promise((resolve, reject) => (entry as FileSystemFileEntry).file(file => resolve([{ file, path: entry.fullPath.slice(1) }]), reject));
    if (!entry.isDirectory || entry.name.startsWith('.')) return [];
    const reader = (entry as FileSystemDirectoryEntry).createReader();
    const children: FileSystemEntry[] = [];
    for (;;) {
      const chunk = await new Promise<FileSystemEntry[]>((resolve, reject) => reader.readEntries(resolve, reject));
      if (!chunk.length) break;
      children.push(...chunk);
    }
    return (await Promise.all(children.map(gather))).flat();
  }
  return roots.length ? (await Promise.all(roots.map(gather))).flat() : fallback.map(file => ({ file, path: file.webkitRelativePath || file.name }));
}

export function useObsidianImport(categories: AlbumCategory[], imported: (ids: string[]) => void) {
  const { notify, refresh, bilingual } = useStudio();
  const input = useRef<HTMLInputElement>(null);
  const folder = useRef<HTMLInputElement>(null);
  const settings = useData(() => api<LocalSettings>('/settings'));
  const [scan, setScan] = useState<ObsidianScan>();
  const [paths, setPaths] = useState<string[]>();
  const [busy, setBusy] = useState(false);
  const [results, setResults] = useState<Result[]>([]);
  async function start(files: { file: File; path: string }[] | string[]) {
    setBusy(true);
    try {
      let body: FormData | { paths: string[] };
      if (typeof files[0] === 'string') body = { paths: files as string[] };
      else {
        body = new FormData();
        for (const { file, path } of files as { file: File; path: string }[]) body.append('files', file, encodeURIComponent(path));
      }
      const data = await api<ObsidianScan>('/obsidian/scan', 'POST', body);
      setPaths(undefined); setResults([]); setScan(data);
    } catch (error) { notify((error as Error).message, true); }
    finally { setBusy(false); }
  }
  const onFiles = (input: HTMLInputElement) => {
    const files = [...input.files ?? []];
    input.value = '';
    if (files.length) void start(files.map(file => ({ file, path: file.webkitRelativePath || file.name })));
  };
  const field = (ref: typeof input, label: string, directory = false) => <input ref={ref} type="file" aria-label={label} multiple hidden
    {...(directory ? { webkitdirectory: '' } : {})} onChange={event => onFiles(event.currentTarget)} />;
  const close = () => {
    if (busy) return;
    setScan(undefined);
    void api('/obsidian/scan', 'DELETE').catch(() => {});
    const ids = results.filter(item => !item.error).map(item => item.id);
    if (ids.length) imported([...new Set(ids)]);
    setResults([]);
  };
  return {
    busy, start, tools: <>{field(input, '选择 Markdown 与附件')}{field(folder, '选择文件夹', true)}
      <Button disabled={busy} onClick={() => input.current?.click()}>{busy ? '正在处理…' : '导入'}</Button>
      <Button className="text-button" disabled={busy} onClick={() => folder.current?.click()}>导入文件夹</Button>
      {settings?.obsidianDirectory && <Button className="text-button" disabled={busy} onClick={async () => {
        try { setPaths(await api<string[]>('/obsidian/paths')); } catch (error) { notify((error as Error).message, true); }
      }}>从 Obsidian 选择</Button>}</>,
    dialogs: <>{paths && <VaultChoice paths={paths} close={() => setPaths(undefined)} submit={selected => void start(selected)} busy={busy} />}
      {scan && <ScanDialog scan={scan} categories={categories} bilingual={bilingual} results={results} busy={busy} close={close} apply={async (rows, redirects) => {
        setBusy(true);
        try {
          const next = await api<Result[]>('/obsidian/apply', 'POST', { id: scan.id, rows, redirects });
          setResults(previous => [...previous.filter(item => !next.some(result => result.path === item.path)), ...next]);
          refresh();
        } catch (error) { notify((error as Error).message, true); }
        finally { setBusy(false); }
      }} />}</>,
  };
}

function VaultChoice({ paths, busy, close, submit }: { paths: string[]; busy: boolean; close(): void; submit(paths: string[]): void }) {
  const [query, setQuery] = useState('');
  const [selected, setSelected] = useState<string[]>([]);
  const filtered = paths.filter(path => path.toLowerCase().includes(query.toLowerCase()));
  return <Modal title="选择 Obsidian 稿件" close={close} closeDisabled={busy} wide>
    <div className="form-stack"><TextField label="文件名或子目录" value={query} onChange={setQuery} />
      <Check label={`全选匹配的 ${filtered.length} 篇`} value={!!filtered.length && filtered.every(path => selected.includes(path))}
        onChange={checked => setSelected(current => checked ? [...new Set([...current, ...filtered])] : current.filter(path => !filtered.includes(path)))} />
      <ul className="rows import-rows">{filtered.map(path => <li key={path}><Check label={path} value={selected.includes(path)}
        onChange={checked => setSelected(current => checked ? [...current, path] : current.filter(value => value !== path))} /></li>)}</ul>
      <div className="actions modal-actions"><Button primary disabled={busy || !selected.length} onClick={() => submit(selected)}>扫描 {selected.length} 篇</Button></div>
    </div>
  </Modal>;
}

function ScanDialog({ scan, categories, bilingual, results, busy, close, apply }: {
  scan: ObsidianScan; categories: AlbumCategory[]; bilingual: boolean; results: Result[]; busy: boolean; close(): void;
  apply(rows: { path: string; category?: string; date?: string }[], redirects: boolean): Promise<void>;
}) {
  const [included, setIncluded] = useState(() => new Set(scan.rows.filter(row => row.state === 'ready').map(row => row.path)));
  const [mapping, setMapping] = useState<Record<string, string>>({});
  const [dates, setDates] = useState<Record<string, string>>({});
  const [redirects, setRedirects] = useState(false);
  const previous = new Map(results.map(result => [result.path, result]));
  const pending = scan.rows.filter(row => row.state !== 'existing' && (!previous.has(row.path) || previous.get(row.path)?.error));
  const loaded = results.filter(item => !item.error).length;
  const groups = [...new Set(pending.filter(row => !row.category && row.sourceCategory).map(row => row.sourceCategory!))];
  const options = [['', '选择分类'], ...categoryOptions(categories)] as const;
  const candidate = (row: ObsidianScanRow) => ({ path: row.path, category: mapping[row.sourceCategory ?? ''] || row.category, date: dates[row.path] || undefined });
  const selected = pending.filter(row => included.has(row.path) && candidate(row).category);
  const count = (state: ObsidianScanRow['state']) => scan.rows.filter(row => row.state === state).length;
  const row = (item: ObsidianScanRow): ReactNode => <li key={item.path} className="import-row">
    <Check label={item.title} value={item.state === 'existing' || (!!previous.get(item.path) && !previous.get(item.path)?.error) || included.has(item.path)} onChange={checked => {
      if (!pending.includes(item)) return;
      setIncluded(old => { const next = new Set(old); if (checked) next.add(item.path); else next.delete(item.path); return next; });
    }} />
    <p className="meta">{item.path} · {item.locale === 'en' ? '英文' : '中文'}</p>
    <p className="meta">{item.previousPath && `${item.previousPath} → `}{bilingual && item.locale === 'en' ? '/en' : ''}/writing/{item.slug}/</p>
    {!!item.issues.length && <ul>{item.issues.map((issue, index) => <li key={index}>{issue}</li>)}</ul>}
    {item.issues.some(issue => issue.includes('请确认发布日期')) && pending.includes(item) && <TextField label="发布日期" type="date" value={dates[item.path] ?? item.date}
      onChange={date => setDates(current => ({ ...current, [item.path]: date }))} />}
    {previous.get(item.path)?.error && <div className="actions"><p role="alert">{previous.get(item.path)?.error}</p>
      <Button disabled={busy || !candidate(item).category} onClick={() => void apply([candidate(item)], redirects)}>重试这一篇</Button></div>}
  </li>;
  return <Modal title="Obsidian 导入清单" wide close={close} closeDisabled={busy}>
    <div className="form-stack">
      <div className="actions import-counts"><span>可导入 {count('ready')}</span><span>已有 {count('existing')}</span><span>需要处理 {count('review')}</span>{!!loaded && <strong>已写入 {loaded}</strong>}</div>
      {groups.map(group => <Select key={group} label={`将「${group}」迁入`} options={options} value={mapping[group] ?? ''} onChange={category => {
        setMapping(current => ({ ...current, [group]: category }));
        if (category) setIncluded(current => new Set([...current, ...pending.filter(row => row.sourceCategory === group && row.issues.length === 1).map(row => row.path)]));
      }} />)}
      {scan.rows.some(item => item.previousPath) && <Check label="保留已知旧网址的重定向" value={redirects} onChange={setRedirects} />}
      {!!count('review') && <details open><summary>需要处理（{count('review')}）</summary><ul className="rows import-rows">{scan.rows.filter(item => item.state === 'review').map(row)}</ul></details>}
      {(['ready', 'existing'] as const).filter(state => count(state)).map(state => <details key={state} open={scan.rows.length <= 8}>
        <summary>{state === 'ready' ? '可导入' : '已有'}（{count(state)}）</summary><ul className="rows import-rows">{scan.rows.filter(item => item.state === state).map(row)}</ul></details>)}
      <div className="actions modal-actions"><Button onClick={close} disabled={busy}>{loaded ? '查看导入的文章' : '关闭'}</Button>
        <Button primary disabled={busy || !selected.length} onClick={() => void apply(selected.map(candidate), redirects)}>{busy ? '正在写入…' : `导入 ${selected.length} 篇`}</Button></div>
    </div>
  </Modal>;
}
