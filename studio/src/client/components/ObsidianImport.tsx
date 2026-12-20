import { SLUG_PATTERN } from '@cairn/shared/sections';
import { useEffect, useMemo, useRef, useState } from 'react';
import type { DragEvent, ReactNode } from 'react';
import { ChevronRight } from 'lucide-react';
import { imageFilePath, localImageReferencePath, markdownReferences, obsidianAttachmentReference, obsidianCoverTarget,
  parseMarkdownFile, splitMarkdown, videoFilePath } from '@cairn/shared/markdown';
import type { AlbumCategory } from '@cairn/shared';
import type { LocalSettings, ObsidianImageMatch, ObsidianScan, ObsidianScanRow } from '../../contracts.ts';
import { api } from '../api.ts';
import { useData, useStudio } from '../context.ts';
import { categoryOptions } from './CategoryDialog.tsx';
import { Button, Check, Modal, Select, TextField } from './ui.tsx';
import { mediaFiles } from './MediaPickerModal.tsx';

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
type Item = { path: string; category?: string; date?: string; slug?: string };
const notePath = (path: string) => /\.md$/i.test(path) && !path.split('/').slice(0, -1)
  .some(part => part.startsWith('.') || /^(附件|attachments?|node_modules)$/i.test(part));
const isDiaryPath = (path: string) => path.split('/').slice(0, -1).some(part => /^(日记|diary|journal)$/i.test(part));
const localFiles = (files: FileList | null): LocalFile[] => [...files ?? []].map(file => ({ file, path: file.webkitRelativePath || file.name }));
function upload(files: LocalFile[]) {
  const body = new FormData();
  for (const { file, path } of files) body.append('files', file, encodeURIComponent(path));
  return body;
}

export async function selectedFiles(files: LocalFile[], selected: string[]) {
  const wanted = new Set(selected);
  const notes = files.filter(({ path }) => wanted.has(path));
  const root = files[0]?.path.split('/')[0];
  const common = root && files.every(({ path }) => path.startsWith(`${root}/`)) ? root.length + 1 : 0;
  const exact = new Set<string>();
  const names = new Set<string>();
  for (const { file, path } of notes) {
    const text = await file.text();
    const targets = markdownReferences(splitMarkdown(text).markdownText).filter(obsidianAttachmentReference).map(ref => ref.target);
    try {
      const cover = obsidianCoverTarget(parseMarkdownFile(text).fields.cover);
      if (cover) targets.push(cover);
    } catch {}
    for (const target of targets) {
      const nearby = localImageReferencePath(target, path.slice(common));
      if (!nearby) continue;
      exact.add(`${path.slice(0, common)}${nearby}`.toLowerCase());
      const image = localImageReferencePath(target)?.toLowerCase();
      if (!image) continue;
      exact.add(image);
      if (!image.includes('/')) names.add(image);
    }
  }
  return files.filter(({ path }) => {
    if (wanted.has(path)) return true;
    if (path.split('/').at(-1)!.includes('.') && !imageFilePath(path) && !videoFilePath(path)) return false;
    const lower = path.toLowerCase();
    return exact.has(lower) || exact.has(lower.slice(common)) || names.has(lower.split('/').at(-1)!);
  });
}

type TreeNode = {
  name: string;
  key: string;
  folders: TreeNode[];
  files: { name: string; path: string }[];
  allPaths: string[];
};

function buildTree(paths: string[]): TreeNode {
  const root: TreeNode = { name: '', key: '', folders: [], files: [], allPaths: [] };
  const folderMap = new Map<string, TreeNode>([['', root]]);
  for (const path of paths) {
    const parts = path.split('/');
    const fileName = parts.pop()!;
    let parentKey = '';
    let parent = root;
    for (const part of parts) {
      const nextKey = parentKey ? `${parentKey}/${part}` : part;
      let folder = folderMap.get(nextKey);
      if (!folder) {
        folder = { name: part, key: nextKey, folders: [], files: [], allPaths: [] };
        folderMap.set(nextKey, folder);
        parent.folders.push(folder);
      }
      parent = folder;
      parentKey = nextKey;
    }
    parent.files.push({ name: fileName, path });
  }
  function collect(node: TreeNode): string[] {
    node.folders.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'));
    node.files.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'));
    node.allPaths = [
      ...node.files.map(file => file.path),
      ...node.folders.flatMap(collect),
    ];
    return node.allPaths;
  }
  collect(root);
  return root;
}

function FolderCheckbox({ checked, indeterminate, disabled, label, onChange }: {
  checked: boolean; indeterminate: boolean; disabled: boolean; label: string; onChange(checked: boolean): void;
}) {
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (ref.current) ref.current.indeterminate = indeterminate;
  }, [indeterminate]);
  return <input ref={ref} type="checkbox" checked={checked} disabled={disabled} aria-label={label} onChange={event => onChange(event.target.checked)} />;
}

export function useObsidianImport(categories: AlbumCategory[], imported: (ids: string[]) => void, open: (id: string) => void) {
  const { refresh, bilingual, notify } = useStudio();
  const input = useRef<HTMLInputElement>(null);
  const folder = useRef<HTMLInputElement>(null);
  const settings = useData<LocalSettings>('/settings');
  const [choosing, setChoosing] = useState(false);
  const [files, setFiles] = useState<LocalFile[]>();
  const [paths, setPaths] = useState<string[]>();
  const [scan, setScan] = useState<ObsidianScan>();
  const [results, setResults] = useState<Result[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function task(work: () => Promise<void>) {
    setBusy(true); setError('');
    try { await work(); } catch (err) { setError((err as Error).message); }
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
    await scanFiles(selectedFiles(incoming, notes.map(({ path }) => path)).then(upload));
  }
  const sources = <div className="actions">
    <Button disabled={busy} onClick={() => input.current?.click()}>选择本机文件</Button>
    <Button disabled={busy} onClick={() => folder.current?.click()}>选择本机文件夹</Button>
    {settings?.obsidianDirectory && !paths && !busy && <Button disabled={busy} onClick={() => void vault()}>从 Obsidian 选择</Button>}
  </div>;
  function close(id?: string, completedIds?: string[]) {
    const activeScan = scan;
    setChoosing(false); setScan(undefined); setPaths(undefined); setFiles(undefined); setError('');
    if (activeScan) void api('/obsidian/scan', 'DELETE', { id: activeScan.id }).catch(err => notify(err.message, true));
    const ids = completedIds ?? [...new Set(results.filter(item => !item.error).map(item => item.id))];
    setResults([]);
    if (id) {
      open(id);
    } else if (ids.length) {
      imported(ids);
    }
  }
  return {
    busy, start,
    tools: <><input ref={input} type="file" multiple aria-label="选择 Markdown 与附件" hidden onChange={event => {
      const incoming = localFiles(event.currentTarget.files); event.currentTarget.value = ''; if (incoming.length) void start(incoming);
    }} /><input ref={folder} type="file" multiple aria-label="选择文件夹" webkitdirectory="" hidden onChange={event => {
      const incoming = localFiles(event.currentTarget.files); event.currentTarget.value = ''; if (incoming.length) void start(incoming);
    }} />
      <Button disabled={busy} onClick={() => { setChoosing(true); if (settings?.obsidianDirectory) void vault(); }}>导入</Button></>,
    dialogs: scan ? <ScanDialog scan={scan} categories={categories} bilingual={bilingual} results={results} busy={busy} error={error} close={close}
      attach={(attachFiles, choice) => void task(async () => {
        const query = new URLSearchParams({ id: scan.id, ...(choice ? { path: choice.path, reference: String(choice.reference) } : {}) });
        setScan(await api<ObsidianScan>(`/obsidian/attachments?${query}`, 'POST', upload(attachFiles)));
      })} apply={(rows, acceptSuggestions, draft) => void task(async () => {
        const next = await api<Result[]>('/obsidian/apply', 'POST', { id: scan.id, rows, acceptSuggestions, draft });
        const merged = [...results.filter(item => !next.some(result => result.path === item.path)), ...next];
        refresh();
        const failed = next.filter(item => item.error);
        if (!failed.length) {
          const allSucceededIds = [...new Set(merged.filter(item => !item.error).map(item => item.id))];
          notify(`已导入 ${allSucceededIds.length} 篇`);
          close(undefined, allSucceededIds);
          return;
        }
        setResults(merged);
      })} /> : choosing && <NoteChoice key={files ? 'folder' : 'vault'} paths={files ? files.map(item => item.path).filter(notePath) : paths}
      busy={busy} close={close} submit={selected => {
        void scanFiles(files ? selectedFiles(files, selected).then(upload) : { paths: selected });
      }}>
      {sources}
      {busy && <p role="status" className="meta">正在读取稿件…</p>}
      {error && <p role="alert" className="field-error">{error}</p>}
    </NoteChoice>,
  };
}

function NoteChoice({ paths, busy, submit, close, children }: {
  paths?: string[]; busy: boolean; submit(paths: string[]): void; close(): void; children: ReactNode;
}) {
  const [query, setQuery] = useState('');
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  const trimmed = query.trim().toLowerCase();
  const filtered = useMemo(() => (trimmed ? paths?.filter(path => path.toLowerCase().includes(trimmed)) : paths) ?? [], [paths, trimmed]);
  const tree = useMemo(() => buildTree(filtered), [filtered]);
  const selectable = useMemo(() => (trimmed ? filtered : filtered.filter(path => !isDiaryPath(path))), [filtered, trimmed]);
  const all = !!selectable.length && selectable.every(path => selected.has(path));

  const toggleFolder = (key: string) => setExpanded(current => {
    const next = new Set(current);
    if (next.has(key)) next.delete(key);
    else next.add(key);
    return next;
  });

  const setPaths = (targetPaths: string[], checked: boolean) => setSelected(current => {
    const next = new Set(current);
    for (const path of targetPaths) {
      if (checked) next.add(path);
      else next.delete(path);
    }
    return next;
  });

  function renderNode(node: TreeNode) {
    return <>
      {node.folders.map(folder => {
        const isOpen = !!trimmed || expanded.has(folder.key);
        const selectedCount = folder.allPaths.filter(path => selected.has(path)).length;
        const folderChecked = folder.allPaths.length > 0 && selectedCount === folder.allPaths.length;
        const folderIndeterminate = selectedCount > 0 && selectedCount < folder.allPaths.length;
        return <li key={folder.key}>
          <div className="import-tree-folder">
            <FolderCheckbox checked={folderChecked} indeterminate={folderIndeterminate} disabled={busy}
              label={`选择文件夹 ${folder.name}`} onChange={checked => setPaths(folder.allPaths, checked)} />
            <button type="button" className="import-tree-toggle" aria-expanded={isOpen} onClick={() => toggleFolder(folder.key)}>
              <ChevronRight size={15} style={{ transform: isOpen ? 'rotate(90deg)' : undefined, transition: 'transform 0.16s ease' }} aria-hidden="true" />
              <span>{folder.name}</span>
              <span className="meta">{folder.allPaths.length}</span>
            </button>
          </div>
          {isOpen && <ul>{renderNode(folder)}</ul>}
        </li>;
      })}
      {node.files.map(file => (
        <li key={file.path} className="import-tree-file">
          <Check disabled={busy} label={file.name} value={selected.has(file.path)}
            onChange={checked => setPaths([file.path], checked)} />
        </li>
      ))}
    </>;
  }

  return <Modal title="导入文章" wide close={close} closeDisabled={busy} className="obsidian-dialog"
    footer={paths && <Button primary disabled={busy || !selected.size} onClick={() => submit([...selected])}>下一步</Button>}>
    <div className="form-stack">
      {children}
      {paths && <>
        <TextField label="文件名或子目录" value={query} onChange={setQuery} />
        <div className="split">
          <Check disabled={busy || !selectable.length} label={`全选这 ${selectable.length} 篇`} value={all}
            onChange={checked => setPaths(selectable, checked)} />
          {selected.size > 0 && <span className="meta">已选 {selected.size} 篇</span>}
        </div>
        <ul className="import-tree import-rows">{renderNode(tree)}</ul>
      </>}
    </div>
  </Modal>;
}

const imageStatus: Record<ObsidianImageMatch['state'], string> = {
  matched: '已匹配', suggested: '建议匹配', missing: '缺少图片', ambiguous: '同名图片有歧义', outside: '路径超出范围',
};

function ScanDialog({ scan, categories, bilingual, results, busy, error, close, apply, attach }: {
  scan: ObsidianScan; categories: AlbumCategory[]; bilingual: boolean; results: Result[]; busy: boolean; error: string; close(id?: string): void;
  apply(rows: Item[], acceptSuggestions: boolean, draft: boolean): void;
  attach(files: LocalFile[], choice?: { path: string; reference: number }): void;
}) {
  const [included, setIncluded] = useState(() => new Set(scan.rows.filter(row => !row.blocked && row.state !== 'existing').map(row => row.path)));
  const [mapping, setMapping] = useState<Record<string, string>>({});
  const [batch, setBatch] = useState(categories[0]?.id ?? '');
  const [dates, setDates] = useState<Record<string, string>>({});
  const [slugsById, setSlugsById] = useState<Record<string, string>>(() =>
    Object.fromEntries(scan.rows.map(row => [row.id, row.slug])));
  const [manualSlugIds, setManualSlugIds] = useState<Set<string>>(() => new Set());
  const [acceptSuggestions, setAcceptSuggestions] = useState(false);
  const [draft, setDraft] = useState(true);
  const [previewThumb, setPreviewThumb] = useState<{ src: string; name: string; path: string; reference: number; editable: boolean }>();
  const attachmentDirectory = useRef<HTMLInputElement>(null);
  const attachmentFile = useRef<HTMLInputElement>(null);
  const choice = useRef<{ path: string; reference: number }>(undefined);

  const previous = new Map(results.map(result => [result.path, result]));
  const loaded = results.filter(item => !item.error).length;
  const pending = scan.rows.filter(row => !row.blocked && row.state !== 'existing' && (!previous.has(row.path) || previous.get(row.path)?.error));
  const selected = pending.filter(row => included.has(row.path));
  const selectedWorkCount = new Set(selected.map(row => row.id)).size;
  const options = categoryOptions(categories);
  const matchedCategories = new Map<string, string>();
  for (const row of scan.rows) {
    if (!row.blocked && row.category && !matchedCategories.has(row.id)) matchedCategories.set(row.id, row.category);
  }
  const unmatched = selected.filter(row => !matchedCategories.has(row.id));
  const category = (row: ObsidianScanRow) => mapping[row.id] || matchedCategories.get(row.id) || batch;
  const currentSlug = (row: ObsidianScanRow) => slugsById[row.id] ?? row.slug;
  const slugError = (row: ObsidianScanRow) => {
    const val = currentSlug(row).trim().toLowerCase();
    if (!val || !SLUG_PATTERN.test(val)) return '网址别名只能包含小写字母、数字和横杠 -';
    if (selected.some(other => other.id !== row.id && currentSlug(other).trim().toLowerCase() === val)) return '与本批另一篇文章别名重复';
    return '';
  };
  const candidate = (row: ObsidianScanRow): Item => ({
    path: row.path,
    category: category(row),
    date: dates[row.path] || undefined,
    slug: currentSlug(row).trim().toLowerCase(),
  });
  const ready = selected.filter(row => category(row) && !slugError(row));
  const suggestions = selected.some(row => row.images?.some(image => image.state === 'suggested'));
  const thumbUrl = (path: string, reference: number) =>
    `/api/obsidian/image?${new URLSearchParams({ id: scan.id, path, reference: String(reference) })}`;

  const updateRowDate = (item: ObsidianScanRow, nextDate: string) => {
    setDates(current => ({ ...current, [item.path]: nextDate }));
    if (item.autoSlug && !manualSlugIds.has(item.id) && /^\d{4}-\d{2}-\d{2}$/.test(nextDate)) {
      const usedByOthers = new Set(scan.rows.filter(other => other.id !== item.id).map(other => currentSlug(other)));
      let nextSlug = nextDate;
      let idx = 2;
      while (usedByOthers.has(nextSlug)) {
        nextSlug = `${nextDate}-${idx}`;
        idx++;
      }
      setSlugsById(current => ({ ...current, [item.id]: nextSlug }));
    }
  };

  const row = (item: ObsidianScanRow) => {
    const result = previous.get(item.path);
    const saved = result && !result.error;
    const editable = pending.includes(item);
    const slugVal = currentSlug(item);
    const slugErr = editable && included.has(item.path) ? slugError(item) : '';
    const prefix = `${bilingual && item.locale === 'en' ? '/en' : ''}/writing/`;
    const matchedImages = (item.images ?? []).filter(image => image.preview && (image.state === 'matched' || image.state === 'suggested'));
    const issues = item.issues;
    const issueImages = (item.images ?? []).filter(image => image.state !== 'matched' || image.warning);
    const videoCount = item.images?.filter(image => image.video && image.state === 'matched').length ?? 0;
    const issueCount = issues.length + issueImages.length + Number(!!slugErr) + Number(!!result?.error);

    return <li key={item.path} className="import-row">
      <div className="import-row-main">
        <Check label={item.title} title={item.path} disabled={busy || !editable} value={!!saved || item.state === 'existing' || included.has(item.path)} onChange={checked => {
          setIncluded(current => { const next = new Set(current); if (checked) next.add(item.path); else next.delete(item.path); return next; });
        }} />
        {bilingual && item.locale === 'en' && <span className="meta">EN</span>}
        {editable && <>
          <Select label="分类" hideLabel options={options} value={category(item)} onChange={value => setMapping(current => ({ ...current, [item.id]: value }))} />
          <TextField label="发布日期" hideLabel type="date" value={dates[item.path] ?? item.date} onChange={date => updateRowDate(item, date)} />
        </>}
        {issueCount > 0 ? <span className="meta">{issueCount} 项需注意</span> : (matchedImages.length > 0 || videoCount > 0) && <span className="meta">
          {matchedImages.length > 0 && `${matchedImages.length} 图就绪`}{matchedImages.length > 0 && videoCount > 0 && '，'}{videoCount > 0 && `含 ${videoCount} 段视频`}
        </span>}
        {saved && <Button className="text-button" onClick={() => close(result.id)}>打开文章</Button>}
      </div>
      {!saved && <details open={scan.rows.length <= 3 || issueCount > 0}>
        <summary>详情</summary>
        <div className="import-slug-row">
          {item.previousPath && <span className="meta">原网址 {item.previousPath}</span>}
          {editable ? <label className="import-slug-input" aria-label={`「${item.title}」的网址别名`}>
            <span>{prefix}</span>
            <input value={slugVal} onChange={event => {
              const normalized = event.target.value.toLowerCase().replace(/\s+/g, '-');
              setManualSlugIds(prev => new Set(prev).add(item.id));
              setSlugsById(prev => ({ ...prev, [item.id]: normalized }));
            }} />
            <span>/</span>
          </label> : <span className="meta">{prefix}{slugVal}/</span>}
        </div>
        {slugErr && <p className="field-error" role="alert" style={{ paddingInlineStart: 24 }}>{slugErr}</p>}
        {!!issues.length && <ul>{issues.map(issue => <li key={issue}>{issue}</li>)}</ul>}
        {matchedImages.length > 0 && <div className="import-thumb-strip" role="list" aria-label="已匹配配图">
          {matchedImages.map(image => {
            const src = thumbUrl(item.path, image.id);
            return <button key={image.id} type="button" className="import-thumb-item" role="listitem" title={image.name}
              onClick={() => setPreviewThumb({ src, name: image.name, path: item.path, reference: image.id, editable })}>
              <img src={src} alt={image.alt || image.name} loading="lazy" />
            </button>;
          })}
        </div>}
        {issueImages.length > 0 && <ul className="import-image-issues">
          {issueImages.map(image => <li key={image.id}>
            <span>第 {image.line} 行 · {image.name} · {image.warning || imageStatus[image.state].replace('图片', image.video ? '视频' : '图片')}</span>
            {editable && image.state !== 'outside' && <Button disabled={busy} className="text-button" onClick={() => {
              choice.current = { path: item.path, reference: image.id }; attachmentFile.current?.click();
            }}>{image.video ? '选择视频' : '选择图片'}</Button>}
          </li>)}
        </ul>}
        {result?.error && <div className="actions"><p role="alert" className="field-error">{result.error}</p>
          <Button disabled={busy || !category(item) || !!slugError(item)} onClick={() => apply([candidate(item)], acceptSuggestions, draft)}>重试这一篇</Button></div>}
      </details>}
    </li>;
  };

  function onAttachment(event: React.ChangeEvent<HTMLInputElement>, single = false) {
    const attachFiles = localFiles(event.currentTarget.files); event.currentTarget.value = '';
    if (attachFiles.length) attach(attachFiles, single ? choice.current : undefined);
  }

  return <>
    <Modal title="导入清单" wide close={() => close()} closeDisabled={busy} className="obsidian-dialog" footer={<>
      <Check label="导入为草稿" disabled={busy} value={draft} onChange={setDraft} />
      <Button onClick={() => close()} disabled={busy}>{loaded ? '关闭' : '取消'}</Button>
      <Button primary disabled={busy || !ready.length} onClick={() => apply(ready.map(candidate), acceptSuggestions, draft)}>
        {busy ? '正在导入…' : `导入 ${ready.length} 篇`}
      </Button>
    </>}>
      <div className="form-stack">
        <input ref={attachmentDirectory} type="file" webkitdirectory="" multiple aria-label="附件目录" hidden onChange={event => onAttachment(event)} />
        <input ref={attachmentFile} type="file" accept={`image/*,${mediaFiles}`} aria-label="匹配附件文件" hidden onChange={event => onAttachment(event, true)} />
        <div className="actions import-counts">
          <span>已选 {selected.length} 个文件{selectedWorkCount !== selected.length ? `（合并为 ${selectedWorkCount} 篇作品）` : ''}</span>
          {!!loaded && <span>已写入 {loaded} 篇</span>}
          {pending.some(item => item.images?.some(image => image.state !== 'matched')) && <Button disabled={busy} onClick={() => attachmentDirectory.current?.click()}>选择附件目录</Button>}
        </div>
        {suggestions && <Check label="采用已绑定 Obsidian 库中的明确路径匹配" value={acceptSuggestions} onChange={setAcceptSuggestions} />}
        <ul className="rows import-rows">{scan.rows.map(row)}</ul>
        {error && <p role="alert" className="field-error">{error}</p>}
        {unmatched.length >= 2 && <Select label="为未分类稿件指定分类" options={options} value={batch} onChange={setBatch} />}
      </div>
    </Modal>
    {previewThumb && <Modal title={previewThumb.name} close={() => setPreviewThumb(undefined)} className="import-thumb-preview">
      <div className="form-stack">
        <img src={previewThumb.src} alt={previewThumb.name} />
        <div className="actions modal-actions">
          {previewThumb.editable && <Button disabled={busy} onClick={() => {
            choice.current = { path: previewThumb.path, reference: previewThumb.reference };
            setPreviewThumb(undefined);
            attachmentFile.current?.click();
          }}>更换这张图片</Button>}
          <Button primary onClick={() => setPreviewThumb(undefined)}>关闭</Button>
        </div>
      </div>
    </Modal>}
  </>;
}
