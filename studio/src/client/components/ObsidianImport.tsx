import { useRef, useState } from 'react';
import type { DragEvent } from 'react';
import { decodeImagePath, markdownReferences, splitMarkdown } from '@cairn/shared/markdown';
import type { AlbumCategory } from '@cairn/shared';
import type { LocalSettings, ObsidianImageMatch, ObsidianScan, ObsidianScanRow } from '../../contracts.ts';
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
    if (!entry.isDirectory || (entry.name.startsWith('.') || entry.name === 'node_modules')) return [];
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

type LocalFile = { file: File; path: string };
type Item = { path: string; category?: string; date?: string };
const notePath = (path: string) => /\.md$/i.test(path) && !path.split('/').slice(0, -1)
  .some(part => part.startsWith('.') || /^(附件|attachments?|node_modules)$/i.test(part));
const imagePath = (path: string) => /\.(avif|gif|heic|heif|jpe?g|png|svg|tiff?|webp)$/i.test(path);
const localFiles = (files: FileList | null): LocalFile[] => [...files ?? []].map(file => ({ file, path: file.webkitRelativePath || file.name }));
function upload(files: LocalFile[]) {
  const body = new FormData();
  for (const { file, path } of files) body.append('files', file, encodeURIComponent(path));
  return body;
}

async function selectedFiles(files: LocalFile[], selected: string[]) {
  const wanted = new Set(selected);
  const notes = files.filter(({ path }) => wanted.has(path));
  const root = files[0]?.path.split('/')[0];
  const common = root && files.every(({ path }) => path.startsWith(`${root}/`)) ? root.length + 1 : 0;
  const exact = new Set<string>();
  const names = new Set<string>();
  for (const { file, path } of notes) {
    for (const ref of markdownReferences(splitMarkdown(await file.text()).markdownText)) {
      if (ref.kind !== 'image') continue;
      const image = decodeImagePath(ref.target).split('#')[0].toLowerCase();
      if (image.startsWith('/') || image.split('/').some(part => part.startsWith('.'))) continue;
      exact.add(image);
      exact.add(path.slice(0, path.lastIndexOf('/') + 1).toLowerCase() + image);
      if (!image.includes('/')) names.add(image);
    }
  }
  return files.filter(({ path }) => {
    if (wanted.has(path)) return true;
    if (!imagePath(path)) return false;
    const lower = path.toLowerCase();
    return exact.has(lower) || exact.has(lower.slice(common)) || names.has(lower.split('/').at(-1)!);
  });
}

export function useObsidianImport(categories: AlbumCategory[], imported: (ids: string[]) => void, open: (id: string) => void) {
  const { refresh, bilingual, notify } = useStudio();
  const input = useRef<HTMLInputElement>(null);
  const folder = useRef<HTMLInputElement>(null);
  const settings = useData(() => api<LocalSettings>('/settings'));
  const [choosing, setChoosing] = useState(false);
  const [files, setFiles] = useState<LocalFile[]>();
  const [paths, setPaths] = useState<string[]>();
  const [scan, setScan] = useState<ObsidianScan>();
  const [results, setResults] = useState<Result[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function task(work: () => Promise<void>) {
    setBusy(true); setError('');
    try { await work(); } catch (error) { setError((error as Error).message); }
    finally { setBusy(false); }
  }
  async function vault() {
    setFiles(undefined);
    await task(async () => setPaths(await api<string[]>('/obsidian/paths')));
  }
  async function scanFiles(body: FormData | { paths: string[] } | Promise<FormData>) {
    await task(async () => {
      setScan(await api<ObsidianScan>('/obsidian/scan', 'POST', await body));
      setResults([]); setChoosing(false);
    });
  }
  async function start(incoming: LocalFile[]) {
    if (busy || scan) return;
    setChoosing(true); setFiles(undefined); setPaths(undefined); setError('');
    const notes = incoming.filter(({ path }) => notePath(path));
    if (!notes.length) { setError('请选择 Markdown 文件'); return; }
    if (incoming.some(({ path }) => path.includes('/'))) { setFiles(incoming); return; }
    await scanFiles(upload(incoming.filter(({ path }) => notePath(path) || imagePath(path))));
  }
  const sources = <div className="actions">
    <Button disabled={busy} onClick={() => input.current?.click()}>选择本机文件</Button>
    <Button disabled={busy} onClick={() => folder.current?.click()}>选择本机文件夹</Button>
    {settings?.obsidianDirectory && !paths && <Button disabled={busy} onClick={() => void vault()}>从 Obsidian 选择</Button>}
  </div>;
  function close(id?: string) {
    setChoosing(false); setScan(undefined); setPaths(undefined); setFiles(undefined); setError('');
    if (!scan) return;
    void api('/obsidian/scan', 'DELETE', { id: scan.id }).catch(error => notify(error.message, true));
    const ids = [...new Set(results.filter(item => !item.error).map(item => item.id))];
    if (ids.length) imported(ids);
    setResults([]);
    if (id) open(id);
  }
  return {
    busy, start,
    tools: <><input ref={input} type="file" multiple aria-label="选择 Markdown 与附件" hidden onChange={event => {
      const incoming = localFiles(event.currentTarget.files); event.currentTarget.value = ''; if (incoming.length) void start(incoming);
    }} /><input ref={folder} type="file" multiple aria-label="选择文件夹" webkitdirectory="" hidden onChange={event => {
      const incoming = localFiles(event.currentTarget.files); event.currentTarget.value = ''; if (incoming.length) void start(incoming);
    }} />
      <Button disabled={busy} onClick={() => { setChoosing(true); if (settings?.obsidianDirectory) void vault(); }}>导入</Button></>,
    dialogs: <>{choosing && <Modal title="导入文章" wide close={() => close()} closeDisabled={busy} className="obsidian-dialog">
      <div className="form-stack">
        {sources}
        {busy && <p role="status" className="meta">正在读取稿件…</p>}
        {error && <p role="alert" className="field-error">{error}</p>}
        {files ? <NoteChoice key="folder" paths={files.map(item => item.path).filter(notePath)} busy={busy} submit={selected => {
          void scanFiles(selectedFiles(files, selected).then(upload));
        }} /> : paths && <NoteChoice key="vault" paths={paths} busy={busy} submit={selected => void scanFiles({ paths: selected })} />}
      </div>
    </Modal>}
    {scan && <ScanDialog scan={scan} categories={categories} bilingual={bilingual} results={results} busy={busy} error={error} close={close}
      attach={(files, choice) => void task(async () => {
        const query = new URLSearchParams({ id: scan.id, ...(choice ? { path: choice.path, reference: String(choice.reference) } : {}) });
        setScan(await api<ObsidianScan>(`/obsidian/attachments?${query}`, 'POST', upload(files)));
      })} apply={(rows, redirects, acceptSuggestions) => void task(async () => {
        const next = await api<Result[]>('/obsidian/apply', 'POST', { id: scan.id, rows, redirects, acceptSuggestions });
        setResults(previous => [...previous.filter(item => !next.some(result => result.path === item.path)), ...next]);
        refresh();
      })} />}</>,
  };
}

function NoteChoice({ paths, busy, submit }: { paths: string[]; busy: boolean; submit(paths: string[]): void }) {
  const [query, setQuery] = useState('');
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const filtered = paths.filter(path => path.toLowerCase().includes(query.trim().toLowerCase()));
  const selectable = query.trim() ? filtered : filtered.filter(path => !path.split('/').slice(0, -1).some(part => /^(日记|diary|journal)$/i.test(part)));
  const all = !!selectable.length && selectable.every(path => selected.has(path));
  return <>
    <TextField label="文件名或子目录" value={query} onChange={setQuery} />
    <Check disabled={busy || !selectable.length} label={`全选这 ${selectable.length} 篇`} value={all} onChange={checked => setSelected(current => checked ? new Set([...current, ...selectable]) : new Set([...current].filter(path => !selectable.includes(path))))} />
    <ul className="rows import-rows">{filtered.map(path => <li key={path}><Check disabled={busy} label={path} value={selected.has(path)} onChange={checked => setSelected(current => {
      const next = new Set(current); if (checked) next.add(path); else next.delete(path); return next;
    })} /></li>)}</ul>
    <div className="actions modal-actions"><Button primary disabled={busy || !selected.size} onClick={() => submit([...selected])}>扫描 {selected.size} 篇</Button></div>
  </>;
}

const imageStatus: Record<ObsidianImageMatch['state'], string> = {
  matched: '已匹配', suggested: '建议匹配', missing: '缺少图片', ambiguous: '同名图片有歧义', outside: '路径超出范围',
};
function ScanDialog({ scan, categories, bilingual, results, busy, error, close, apply, attach }: {
  scan: ObsidianScan; categories: AlbumCategory[]; bilingual: boolean; results: Result[]; busy: boolean; error: string; close(id?: string): void;
  apply(rows: Item[], redirects: boolean, acceptSuggestions: boolean): void;
  attach(files: LocalFile[], choice?: { path: string; reference: number }): void;
}) {
  const [included, setIncluded] = useState(() => new Set(scan.rows.filter(row => !row.blocked && row.state !== 'existing').map(row => row.path)));
  const [mapping, setMapping] = useState<Record<string, string>>({});
  const [batch, setBatch] = useState('');
  const [dates, setDates] = useState<Record<string, string>>({});
  const [redirects, setRedirects] = useState(false);
  const [acceptSuggestions, setAcceptSuggestions] = useState(false);
  const attachmentDirectory = useRef<HTMLInputElement>(null);
  const attachmentFile = useRef<HTMLInputElement>(null);
  const choice = useRef<{ path: string; reference: number }>(undefined);
  const previous = new Map(results.map(result => [result.path, result]));
  const loaded = results.filter(item => !item.error).length;
  const pending = scan.rows.filter(row => !row.blocked && row.state !== 'existing' && (!previous.has(row.path) || previous.get(row.path)?.error));
  const selected = pending.filter(row => included.has(row.path));
  const unclassified = selected.filter(row => !row.category && !mapping[row.path] && !batch);
  const options = [['', '选择分类'], ...categoryOptions(categories)] as const;
  const category = (row: ObsidianScanRow) => mapping[row.path] || row.category || (included.has(row.path) ? batch : '') || undefined;
  const candidate = (row: ObsidianScanRow) => ({ path: row.path, category: mapping[row.path] || (!row.category ? batch : '') || undefined, date: dates[row.path] || undefined });
  const ready = selected.filter(row => category(row));
  const suggestions = selected.some(row => row.images?.some(image => image.state === 'suggested'));
  const row = (item: ObsidianScanRow) => {
    const result = previous.get(item.path);
    const saved = result && !result.error;
    const editable = pending.includes(item);
    return <li key={item.path} className="import-row">
      <Check label={item.title} disabled={busy || !editable} value={!!saved || item.state === 'existing' || included.has(item.path)} onChange={checked => {
        setIncluded(current => { const next = new Set(current); if (checked) next.add(item.path); else next.delete(item.path); return next; });
      }} />
      <p className="meta">{item.path} · {item.locale === 'en' ? '英文' : '中文'}</p>
      {saved && <Button className="text-button" onClick={() => close(result.id)}>打开文章</Button>}
      {!saved && <>
        <p className="meta">{item.previousPath && `${item.previousPath} → `}{`${bilingual && item.locale === 'en' ? '/en' : ''}/writing/${item.slug}/`}</p>
        {!!item.issues.length && <ul>{item.issues.filter(issue => issue !== '请选择迁入分类' || !category(item)).map(issue => <li key={issue}>{issue}</li>)}</ul>}
        {editable && <Select label={`「${item.title}」的分类`} options={options} value={category(item) ?? ''} onChange={value => setMapping(current => ({ ...current, [item.path]: value }))} />}
        {editable && item.issues.some(issue => issue.includes('请确认发布日期')) && <TextField label="发布日期" type="date" value={dates[item.path] ?? item.date}
          onChange={date => setDates(current => ({ ...current, [item.path]: date }))} />}
        {!!item.images?.length && <details open={item.images.some(image => image.state !== 'matched')}><summary>图片（{item.images.length}）</summary>
          <ul>{item.images.map(image => <li key={image.id}>
            <span>第 {image.line} 行 · {image.name} · {imageStatus[image.state]}{image.source === 'vault' && image.state === 'matched' ? '自已绑定 Obsidian 库' : ''}</span>
            {editable && image.state !== 'outside' && <Button disabled={busy} className="text-button" onClick={() => {
              choice.current = { path: item.path, reference: image.id }; attachmentFile.current?.click();
            }}>{image.state === 'matched' ? '更换图片' : '选择图片'}</Button>}
          </li>)}</ul>
        </details>}
      </>}
      {result?.error && <div className="actions"><p role="alert" className="field-error">{result.error}</p>
        <Button disabled={busy || !category(item)} onClick={() => apply([candidate(item)], redirects, acceptSuggestions)}>重试这一篇</Button></div>}
    </li>;
  };
  function onAttachment(event: React.ChangeEvent<HTMLInputElement>, single = false) {
    const files = localFiles(event.currentTarget.files); event.currentTarget.value = '';
    if (files.length) attach(files, single ? choice.current : undefined);
  }
  return <Modal title="导入清单" wide close={() => close()} closeDisabled={busy} className="obsidian-dialog">
    <div className="form-stack">
      <input ref={attachmentDirectory} type="file" webkitdirectory="" multiple aria-label="附件目录" hidden onChange={event => onAttachment(event)} />
      <input ref={attachmentFile} type="file" accept="image/*" aria-label="匹配图片文件" hidden onChange={event => onAttachment(event, true)} />
      <div className="actions import-counts"><span>{ready.length} 篇可导入</span>{!!unclassified.length && <span>{unclassified.length} 篇待分类</span>}{!!loaded && <span>已写入 {loaded} 篇</span>}
        {pending.some(item => item.images?.length) && <Button disabled={busy} onClick={() => attachmentDirectory.current?.click()}>选择附件目录</Button>}
      </div>
      {selected.some(item => !item.category && !mapping[item.path]) && <Select label="为未分类稿件指定分类" options={options} value={batch} onChange={setBatch} />}
      {suggestions && <Check label="采用已绑定 Obsidian 库中的明确路径匹配" value={acceptSuggestions} onChange={setAcceptSuggestions} />}
      {scan.rows.some(item => item.previousPath) && <Check label="保留已知旧网址的重定向" value={redirects} onChange={setRedirects} />}
      <ul className="rows import-rows">{scan.rows.map(row)}</ul>
      {error && <p role="alert" className="field-error">{error}</p>}
      <div className="actions modal-actions"><Button onClick={() => close()} disabled={busy}>{loaded ? '查看导入的文章' : '关闭'}</Button>
        <Button primary disabled={busy || !ready.length} onClick={() => apply(ready.map(candidate), redirects, acceptSuggestions)}>{busy ? '正在处理…' : `导入 ${ready.length} 篇`}</Button></div>
    </div>
  </Modal>;
}
