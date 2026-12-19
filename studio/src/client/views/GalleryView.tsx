import { useEffect, useMemo, useRef, useState } from 'react';
import { ImagePlus, ListOrdered, Star, Trash2 } from 'lucide-react';
import type { Album, Locale } from '@cairn/shared';
import { albumFramesFromMarkdown, bundleMediaPath, markdownBodies, markdownMedia, mediaReferenceFile, parseMarkdownBlocks, reorderMarkdownBlocks } from '@cairn/shared/markdown';
import type { Entry, MediaListEntry, MediaReference, RemoteMedia } from '../../contracts.ts';
import { entryPath, api, importSingleMedia, mediaUrl } from '../api.ts';
import { useData, useEntries, useEntryOrder, useStudio } from '../context.ts';
import { CategoryDialog, categoryOptions } from '../components/CategoryDialog.tsx';
import { CoverFrame } from '../components/CoverFrame.tsx';
import { DeleteButton, DraftCheck, Publication, RowDelete, RowDraft } from '../components/EntryControls.tsx';
import { mediaFiles, MediaMonthGrid, mediaType, MediaThumb, useMedia } from '../components/MediaPickerModal.tsx';
import { Button, Check, Files, Header, Modal, newKey, optionalText, showText, Tabs } from '../components/ui.tsx';
import { SortableList } from '../components/SortableList.tsx';
import { useEntryAction } from '../components/useEntryAction.ts';
import { draftWritingFields, hasBody, savedSlug, SlugField, useWritingEntry, useWritingProperties, WritingCategories } from '../components/WritingControls.tsx';
import { WritingPaper } from '../components/WritingPaper.tsx';
import type { PaperHandle } from '../components/WritingPaper.tsx';

const mediaFilters = [['all', '全部'], ['image', '图片'], ['video', '视频']] as const;

function newAlbum(category: string, order: number, key = newKey('album')): Entry<'gallery'> {
  return { kind: 'gallery', key, saved: false, body: {}, data: { id: key, slug: '', status: 'draft', category, title: {}, description: {}, order, featured: false } };
}

function prepareAlbum(entry: Entry<'gallery'>, previous: Entry<'gallery'>): Entry<'gallery'> | undefined {
  const { data, body } = entry;
  if (!entry.saved && !optionalText(data.title) && !optionalText(data.subtitle) && !optionalText(data.description) && !hasBody(body) && !data.cover && !data.slug.trim()) return;
  return { ...entry, data: { ...data, ...draftWritingFields(entry), slug: previous.saved ? previous.key : savedSlug(data.slug, '', entry.key, 'all') } };
}

function AlbumOrder({ source, cover, mediaByFile, close, confirm }: {
  source: string; cover?: string; mediaByFile: ReadonlyMap<string, MediaListEntry['data']>;
  close(): void; confirm(body?: string, cover?: string): void;
}) {
  const originalBlocks = useMemo(() => parseMarkdownBlocks(source), [source]);
  const [blocks, setBlocks] = useState(originalBlocks);
  const [selectedCover, setSelectedCover] = useState<string>();
  const [orderError, setOrderError] = useState(false);
  return <Modal title="整理顺序" close={close} wide>
    <div className="album-order-grid">
      <SortableList items={blocks} identify={block => String(block.index)} onChange={next => { setBlocks(next); setOrderError(false); }} grid render={(block, index, handle) => {
        if (block.kind === 'text') return <div className="album-order-text" data-heading={block.type === 'heading' || undefined}>
          {handle}<span title={block.preview}>{block.preview}</span>
        </div>;
        const { file, preview, src } = block;
        const selected = !!file && file === (selectedCover ?? cover);
        return <div className="album-order-photo">
          {!file && /^https?:\/\//i.test(src) ? <span className="media-thumb"><img src={src} alt="" loading="lazy" /></span>
            : <MediaThumb media={file ? mediaByFile.get(file) : undefined} file={file} />}
          <div className="album-order-caption" title={preview}>{preview}</div>
          <div className="actions">
            {handle}
            {file && <Button className="text-button icon-button" title={selected ? '当前封面' : '设为封面'} aria-label={`设为封面：${preview}`}
              aria-pressed={selected} onClick={() => setSelectedCover(file)}><Star size={17} fill={selected ? 'currentColor' : 'none'} aria-hidden="true" /></Button>}
            <Button className="text-button icon-button" title="移出影集" aria-label={`移出影集：${preview}`} onClick={() => {
              const remaining = blocks.filter((_, position) => position !== index);
              setBlocks(remaining);
              setOrderError(false);
              if (file && file === selectedCover && !remaining.some(item => item.kind === 'media' && item.file === file)) setSelectedCover(undefined);
            }}><Trash2 size={17} aria-hidden="true" /></Button>
          </div>
        </div>;
      }} />
    </div>
    {orderError && <p role="alert">此顺序会改变 Markdown 块结构，请调整顺序或先在源码中分隔相关内容。</p>}
    <div className="actions modal-actions"><Button onClick={close}>取消</Button>
      <Button primary onClick={() => {
        if (blocks.length === originalBlocks.length && blocks.every((block, index) => block === originalBlocks[index])) return confirm(undefined, selectedCover);
        const text = reorderMarkdownBlocks(source, blocks.map(block => block.index));
        if (text === undefined) setOrderError(true);
        else confirm(text === source ? undefined : text, selectedCover);
      }}>确认</Button></div>
  </Modal>;
}

function AlbumWriting({ initial, site, albums, media, onFirstSave }: {
  initial: Entry<'gallery'>; site: Entry<'site'>; albums: Entry<'gallery'>[]; media?: MediaListEntry[]; onFirstSave(entry: Entry<'gallery'>): void;
}) {
  const { navigate, overview, bilingual, switchHint, clearSwitchHint, notify } = useStudio();
  const paper = useRef<PaperHandle>(null);
  const action = useEntryAction();
  const [initialLanguage] = useState<Locale>(() => switchHint?.locale ?? 'zh');
  const [locale, setLocale] = useState<Locale>(initialLanguage);
  const { entry, setEntry, updateBody, save, rename, uploads, status, reload, saved, lastSaved, composition, conflict, overwrite, discard } = useWritingEntry<'gallery'>(initial, locale, prepareAlbum, onFirstSave);
  useEffect(() => { if (switchHint) clearSwitchHint(); }, [switchHint, clearSwitchHint]);
  const [manage, setManage] = useState(false);
  const [orderEditor, setOrderEditor] = useState<{ locale: Locale; source: string }>();
  const properties = useWritingProperties('影集属性');
  const categories = site.data.albumCategories;
  const data = entry.data;
  const body = entry.body ?? {};
  const { zh, en } = body;
  const markdown = useMemo(() => markdownBodies({ zh, en }), [zh, en]);
  const mediaByFile = useMemo(() => new Map(media?.map(({ data }) => [data.file, data])), [media]);
  const items = useMemo(() => albumFramesFromMarkdown(markdown, bilingual, mediaByFile), [markdown, bilingual, mediaByFile]);
  const currentFiles = new Set(markdownMedia(markdown[locale]).map(({ src }) => mediaReferenceFile(src)));
  const coverFile = data.cover ? mediaReferenceFile(data.cover) : undefined;
  const firstFile = items[0] && (media?.find(({ data }) => data.id === items[0].mediaId)?.data.file ?? items[0].mediaId);
  const cover = coverFile ?? firstFile;
  const label = overview?.sections?.gallery?.label?.zh ?? '相册';
  const update = (value: Partial<Album>) => setEntry(previous => ({ ...previous, data: { ...previous.data, ...value } }));
  const back = () => navigate('gallery');
  const actions = <>
    <DraftCheck value={data.status} onChange={status => update({ status })} />
    <SlugField collection="gallery" value={data.slug} previous={lastSaved()?.data.slug} onChange={slug => update({ slug })} rename={rename} />
    <Check label="首页精选" value={data.featured} onChange={featured => update({ featured })} />
    <CoverFrame label="影集封面" byFile value={coverFile} fallback={firstFile} media={media}
      onChange={file => update({ cover: file ? bundleMediaPath(file) : undefined })} trackUpload={uploads.track} />
    <section className="paper-section">
      <div className="split section-head paper-media-head"><h2>本页照片</h2>
        <div className="actions">
          <Button className="text-button icon-button" title="批量添加照片" aria-label="批量添加照片" onClick={() => {
            properties.closeDrawer(); paper.current?.addMedia();
          }}><ImagePlus size={18} aria-hidden="true" /></Button>
          <Button className="text-button icon-button" title="整理顺序" aria-label="整理顺序" disabled={uploads.busy || !markdown[locale].trim()} onClick={() => {
            properties.closeDrawer(); setOrderEditor({ locale, source: body[locale] ?? '' });
          }}><ListOrdered size={18} aria-hidden="true" /></Button>
        </div></div>
      <ul className="paper-media-list">{items.map((item, index) => {
        const asset = media?.find(({ data }) => data.id === item.mediaId)?.data;
        const file = asset?.file ?? item.mediaId;
        const caption = item.note?.[locale] || item.title[locale] || showText(item.title) || `${asset?.kind === 'video' ? '视频' : '照片'} ${index + 1}`;
        const selected = cover === file;
        return <li key={item.mediaId}>
          <button type="button" className="paper-media-link" title="在正文中查看" onClick={() => {
            properties.closeDrawer();
            paper.current?.locateMedia(file, !bilingual || currentFiles.has(file) ? locale : locale === 'zh' ? 'en' : 'zh');
          }}><MediaThumb media={asset} file={file} /><span>{caption}</span></button>
          <Button className="text-button icon-button" aria-label={`设为封面：${caption}`} aria-pressed={selected} title={selected ? '当前封面' : '设为封面'}
            onClick={() => update({ cover: bundleMediaPath(file) })}><Star size={17} fill={selected ? 'currentColor' : 'none'} aria-hidden="true" /></Button></li>;
      })}</ul>
    </section>
    {saved && <div className="inspector-footer"><DeleteButton title={showText(data.title) || '未命名影集'} published={data.status === 'published'} disabled={action.busy}
      remove={() => { void action.remove(lastSaved()!, () => { discard(); back(); }); }} /></div>}
  </>;
  return <>
    <WritingPaper composition={composition} ref={paper} album summary label={label} back={back} uploads={uploads} save={save} reload={reload} conflict={conflict} overwrite={overwrite}
      initialLanguage={initialLanguage} previewPath={() => { const saved = lastSaved(); return saved && { path: `gallery/${saved.data.slug}/`, draft: saved.data.status === 'draft' }; }} title={data.title} subtitle={data.subtitle} body={body}
      updateTitle={(locale, text) => setEntry(previous => ({ ...previous, data: { ...previous.data, title: { ...previous.data.title, [locale]: text } } }))}
      updateSubtitle={(locale, text) => setEntry(previous => ({ ...previous, data: { ...previous.data, subtitle: { ...previous.data.subtitle, [locale]: text } } }))}
      updateBody={updateBody} status={status} onLanguage={setLocale} properties={properties.panel(actions)}
      meta={language => <WritingCategories locale={language} categories={categories} value={data.category} onChange={category => update({ category })}
        manage={async () => { if (await save()) setManage(true); }} />} />
    {orderEditor && <AlbumOrder source={orderEditor.source} cover={cover} mediaByFile={mediaByFile} close={() => setOrderEditor(undefined)}
      confirm={(text, file) => {
        let stale = false;
        if (text !== undefined || file) setEntry(previous => {
          if (text !== undefined && (previous.body?.[orderEditor.locale] ?? '') !== orderEditor.source) {
            stale = true;
            return previous;
          }
          return { ...previous,
            ...(text !== undefined && { body: { ...previous.body, [orderEditor.locale]: text } }),
            ...(file && { data: { ...previous.data, cover: bundleMediaPath(file) } }),
          };
        });
        setOrderEditor(undefined);
        if (stale) notify('正文已更新，请重新打开「整理顺序」。', true);
      }} />}
    {manage && <CategoryDialog initial={site} field="albumCategories" entries={albums} close={() => setManage(false)}
      onSaved={(next, moves) => {
        const target = moves[data.category];
        if (target && lastSaved()) void reload();
        else if (target || !next.data.albumCategories.some(category => category.id === data.category)) update({ category: target ?? next.data.albumCategories[0].id });
      }} />}
  </>;
}

function MediaDetails({ initial, close, remove }: { initial: Entry<'media'>; close(): void; remove(id: string): void }) {
  const { data } = initial;
  const references = useData<MediaReference[]>(`/media/${encodeURIComponent(data.id)}/locations`);
  return <Modal title="媒体详情" close={close} wide>
    {data.kind === 'video' ? <video className="media-detail-image" src={mediaUrl(data.id)} poster={data.posterMediaId && mediaUrl(data.posterMediaId)} controls preload="metadata" />
      : <img className="media-detail-image" src={mediaUrl(data.id)} alt="" />}
    <p className="meta media-detail-meta"><span>{data.width} × {data.height}</span>{data.exif && <code>{data.exif}</code>}
      {data.duration && <span>{Math.round(data.duration)} 秒</span>}</p>
    <section className="paper-section"><h2>引用位置</h2>
      {references?.length ? <ul className="rows reference-list">{references.map(({ label, route }) => <li key={route ?? label}>{route ? <a href={`#${route}`} onClick={close}>{label}</a> : label}</li>)}</ul>
        : references && <p className="meta">暂无引用</p>}
    </section>
    <div className="actions modal-actions"><Button disabled={!references || !!references.length} onClick={() => { close(); remove(initial.key); }}>从本机移除</Button></div>
  </Modal>;
}

function RemoteCleanup({ close }: { close(): void }) {
  const { notify, refresh } = useStudio();
  const items = useData<RemoteMedia[]>('/media/remote');
  const [target, setTarget] = useState<RemoteMedia>();
  const [busy, setBusy] = useState(false);
  return <Modal title="R2 线上媒体" close={close} closeDisabled={busy} wide>
    {target ? <div className="form-stack"><p>删除后，使用此网址的旧链接将无法打开。</p><code>{target.url}</code>
      <div className="actions"><Button disabled={busy} onClick={() => setTarget(undefined)}>返回</Button><Button primary disabled={busy} onClick={async () => {
        setBusy(true);
        try { await api('/media/remote', 'DELETE', { objectKey: target.objectKey, confirmed: true }); setTarget(undefined); refresh(); }
        catch (error) { notify((error as Error).message, true); }
        finally { setBusy(false); }
      }}>删除线上对象</Button></div></div> : items?.length ? <ul className="rows content-rows">{items.map(item => <li className="remote-media-row" key={item.objectKey}>
      <code>{item.url}</code>{item.protectedBy ? <span className="meta">{item.protectedBy}仍在使用</span> : <Button onClick={() => setTarget(item)}>查看删除影响</Button>}</li>)}</ul>
      : items && <p className="empty">没有 R2 对象</p>}
  </Modal>;
}

function MediaView({ media }: { media?: MediaListEntry[] }) {
  const { notify, notifyUndo, refresh, overview } = useStudio();
  const [filter, setFilter] = useState<typeof mediaFilters[number][0]>('all');
  const [selected, setSelected] = useState<Entry<'media'>>();
  const [progress, setProgress] = useState<string>();
  const [over, setOver] = useState(false);
  const used = useData<string[]>('/media/referenced');
  const [unusedOnly, setUnusedOnly] = useState(false);
  const [selection, setSelection] = useState<string[]>([]);
  const [hidden, setHidden] = useState<string[]>([]);
  const [remote, setRemote] = useState(false);
  const anchor = useRef<string>(undefined);
  const workingMedia = media?.filter(item => !hidden.includes(item.key));
  const hasVideo = media?.some(({ data }) => data.kind === 'video');
  const unused = new Set(used ? workingMedia?.filter(({ data }) => !used.includes(data.id)).map(({ data }) => data.id) : []);
  const effectiveFilter = hasVideo ? filter : 'all';
  const filtered = workingMedia?.filter(({ data }) => (effectiveFilter === 'all' || (effectiveFilter === 'video' ? data.kind === 'video' : data.kind !== 'video')) &&
    (!unusedOnly || unused.has(data.id)));

  function toggle(id: string, shift: boolean) {
    const order = (filtered ?? []).map(item => item.key);
    const start = anchor.current ? order.indexOf(anchor.current) : -1;
    const end = order.indexOf(id);
    if (shift && start >= 0) setSelection(current => [...new Set([...current, ...order.slice(Math.min(start, end), Math.max(start, end) + 1)])]);
    else setSelection(current => current.includes(id) ? current.filter(key => key !== id) : [...current, id]);
    anchor.current = id;
  }
  function remove(keys: string[]) {
    const restore = () => setHidden(current => current.filter(key => !keys.includes(key)));
    setHidden(current => [...current, ...keys]);
    setSelection(current => current.filter(key => !keys.includes(key)));
    notifyUndo(`已从本机移除 ${keys.length} 项媒体`, restore, () => {
      void api<{ removed: string[]; kept: { id: string; references: string[] }[] }>('/media/remove-local', 'POST', keys, true).then(({ kept }) => {
        if (kept.length) notify(kept.map(item => `${item.id}：${item.references.join('、')}`).join('\n'), true);
        if (kept.length) setHidden(current => current.filter(key => !kept.some(item => key === item.id)));
        refresh();
      }, error => { restore(); notify(error.message, true); });
    });
  }

  async function importFiles(files: File[]) {
    const errors: string[] = [];
    setProgress(`正在处理 0 / ${files.length}`);
    for (const [index, file] of files.entries()) {
      setProgress(`正在处理 ${index + 1} / ${files.length}`);
      try { await importSingleMedia(file); }
      catch (error) { errors.push(`${file.name}：${(error as Error).message}`); }
    }
    setProgress(undefined);
    refresh();
    notify(errors.length ? errors.join('\n') : `已处理 ${files.length} 个文件`, !!errors.length);
  }

  return <>
    <div className="split list-bar media-filters">{hasVideo && <Tabs items={mediaFilters} label="筛选媒体" value={filter} onChange={setFilter} />}
      <div className="actions">{(unused.size > 0 || unusedOnly) && <Check label={`未使用 ${unused.size}`} value={unusedOnly} onChange={setUnusedOnly} />}
        {unusedOnly && <Button disabled={!filtered?.length} onClick={() => setSelection(filtered?.map(item => item.key) ?? [])}>全选未使用</Button>}
        {!!selection.length && <Button onClick={() => remove(selection)}>从本机移除 {selection.length} 项</Button>}
        {overview?.r2 && <Button className="text-button" onClick={() => setRemote(true)}>清理 R2</Button>}
      </div>
    </div>
    <div className="drop-zone" data-over={over || undefined} onDragOver={event => { event.preventDefault(); if (event.dataTransfer.types.includes('Files')) setOver(true); }}
      onDragLeave={event => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setOver(false); }} onDrop={event => {
      event.preventDefault(); setOver(false);
      const files = [...event.dataTransfer.files];
      if (!progress && files.length) void importFiles(files);
    }}>
      <ImagePlus size={24} /><div><strong>{progress || '拖入照片、截图或视频'}</strong>{overview && !overview.ffmpeg && <p className="meta">视频需要 FFmpeg。<a href={
        /Windows/i.test(navigator.userAgent) ? 'https://www.gyan.dev/ffmpeg/builds/' : /Macintosh/i.test(navigator.userAgent)
          ? 'https://formulae.brew.sh/formula/ffmpeg' : 'https://ffmpeg.org/download.html#build-linux'
      } target="_blank" rel="noreferrer">安装指引</a></p>}</div>
      <Files label="选择本地文件" accept={mediaFiles} onFiles={importFiles} disabled={!!progress} />
    </div>
    <MediaMonthGrid entries={filtered ?? []} render={entry => <div className="media-quick" data-selected={selection.includes(entry.key) || undefined} key={entry.key}>
      <button type="button" className="media-tile" aria-label={mediaType(entry.data)} onClick={event => {
        if (event.shiftKey) toggle(entry.key, true); else setSelected(entry);
      }}><MediaThumb media={entry.data} /></button>
      <div className="media-quick-actions"><label className="media-select"><input type="checkbox" aria-label={`选择${mediaType(entry.data)}`}
        checked={selection.includes(entry.key)} onClick={event => toggle(entry.key, event.shiftKey)} readOnly /></label>
        {unused.has(entry.data.id) && <Button className="icon-button" aria-label="从本机移除此媒体" title="从本机移除" onClick={() => remove([entry.key])}><Trash2 size={16} /></Button>}</div>
    </div>} />
    {!!media?.length && filtered?.length === 0 && <p className="empty">没有匹配的媒体</p>}
    {selected && <MediaDetails initial={selected} close={() => setSelected(undefined)} remove={key => remove([key])} />}
    {remote && <RemoteCleanup close={() => setRemote(false)} />}

  </>;
}

export function GalleryView() {
  const { overview, entryKey, navigate, bilingual } = useStudio();
  const [tab, setTab] = useState<'albums' | 'media'>('albums');
  const [filter, setFilter] = useState('all');
  const [manage, setManage] = useState(false);
  const site = useData<Entry<'site'>>(entryPath('site'));
  const albums = useEntries('gallery');
  const { ordered, reorder } = useEntryOrder('gallery', albums);
  const [draft, setDraft] = useState<Entry<'gallery'>>();
  const draftMountKey = useRef<string>(undefined);
  const media = useMedia();
  const decodedKey = entryKey ? decodeURIComponent(entryKey) : '';
  const isNewDraft = draft && (draft.key === decodedKey || draftMountKey.current === decodedKey);
  const edit = (albums ?? []).find(entry => entry.key === decodedKey || (decodedKey && entry.data.slug === decodedKey)) ?? (isNewDraft ? draft : undefined);
  useEffect(() => { if (!isNewDraft) setDraft(undefined); }, [entryKey]);
  const categories = site?.data.albumCategories ?? [];
  const options = categoryOptions(categories);
  const labels = new Map(options);
  const activeFilter = labels.has(filter) ? filter : 'all';
  const filtered = ordered && ordered.filter(({ data }) => activeFilter === 'all' || data.category === activeFilter).sort((a, b) => a.data.order - b.data.order || a.key.localeCompare(b.key));
  const open = (entry: Entry<'gallery'>) => navigate(`gallery/${encodeURIComponent(entry.key)}`);
  if (edit && site) return <AlbumWriting key={isNewDraft ? draftMountKey.current : edit.key} initial={edit}
    site={site} albums={albums ?? []} media={media} onFirstSave={setDraft} />;
  return <>
    <Header title={overview?.sections?.gallery?.label?.zh ?? '相册'} beside={<Tabs label="媒体内容" items={[[ 'albums', '影集'], ['media', '媒体库']]} value={tab} onChange={setTab} />} actions={tab === 'albums' && <>
      <Button disabled={!site || !albums} onClick={() => setManage(true)}>管理分类</Button>
      <Button primary disabled={!site} onClick={() => {
        const next = newAlbum(categories[0].id, Math.max(-1, ...(albums ?? []).map(item => item.data.order)) + 1);
        draftMountKey.current = next.key;
        setDraft(next); open(next);
      }}>新增影集</Button>
    </>} />
    {tab === 'media' ? <MediaView media={media} /> : <>
      <div className="split list-bar"><Tabs label="筛选影集" items={[[ 'all', '全部影集'], ...options]} value={activeFilter} onChange={setFilter} />
        {filtered && <span className="meta">{filtered.length} 组影集</span>}</div>
      <div className="album-grid"><SortableList items={filtered ?? []} identify={item => item.key} onChange={items => void reorder(items.filter(item => item.saved))} grid render={(entry, _index, handle) => {
        const { data } = entry;
        const cover = data.cover ? mediaReferenceFile(data.cover)
          : albumFramesFromMarkdown(markdownBodies(entry.body), bilingual, new Map())[0]?.mediaId;
        return <div className="sortable-album">{handle}<button className="album-card" type="button" onClick={() => open(entry)}>
          <MediaThumb media={media?.find(item => item.data.file === cover)?.data} file={cover} />
          <span className="split album-caption"><span><strong>{showText(data.title) || '未命名影集'}<Publication status={data.status} /></strong>
            {data.subtitle && <span className="meta row-summary">{showText(data.subtitle)}</span>}</span>
            <span className="row-meta"><span className="row-category">{labels.get(data.category)}</span></span></span>
        </button><div className="actions row-actions"><RowDraft entry={entry} /><RowDelete entry={entry} title={showText(data.title) || '未命名影集'} /></div></div>;
      }} /></div>
      {!!ordered?.length && filtered?.length === 0 && <p className="empty">没有匹配的影集</p>}
    </>}
    {manage && site && albums && <CategoryDialog initial={site} field="albumCategories" entries={albums} close={() => setManage(false)} />}
  </>;
}
