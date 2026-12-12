import { useMemo, useRef, useState } from 'react';
import { ImagePlus, Star } from 'lucide-react';
import type { Album, Locale } from '@cairn/shared';
import { albumFramesFromMarkdown, extractMarkdownMediaIds, markdownBodies } from '@cairn/shared/markdown';
import type { Entry, MediaListEntry } from '../../contracts.ts';
import { api, getEntry, importSingleMedia, mediaUrl } from '../api.ts';
import { useData, useEntries, useEntryOrder, useEntrySelection, useStudio } from '../context.ts';
import { CategoryDialog, categoryOptions } from '../components/CategoryDialog.tsx';
import { CoverFrame } from '../components/CoverFrame.tsx';
import { DeleteButton, Publication } from '../components/EntryControls.tsx';
import { mediaFiles, MediaMonthGrid, mediaType, MediaThumb, useMedia } from '../components/MediaPickerModal.tsx';
import { Button, Check, Files, Header, Modal, newKey, optionalText, showText, SortableList, Tabs } from '../components/ui.tsx';
import { recoverNewEntries } from '../components/useAutosave.ts';
import { useEntryAction } from '../components/useEntryAction.ts';
import { draftWritingFields, hasBody, savedSlug, SlugField, useWritingEntry, useWritingProperties, WritingCategories } from '../components/WritingControls.tsx';
import { WritingPaper } from '../components/WritingPaper.tsx';
import type { PaperHandle } from '../components/WritingPaper.tsx';

const mediaFilters = [['all', '全部'], ['image', '图片'], ['video', '视频']] as const;

function newAlbum(category: string, order: number, key = newKey('album')): Entry<'gallery'> {
  return { kind: 'gallery', key, saved: false, body: {}, data: { id: key, slug: '', status: 'draft', category, title: {}, order, featured: false } };
}

function prepareAlbum(entry: Entry<'gallery'>, previous: Entry<'gallery'>): Entry<'gallery'> | undefined {
  const { data, body } = entry;
  if (!entry.saved && !optionalText(data.title) && !optionalText(data.subtitle) && !hasBody(body) && !data.coverMediaId) return;
  const { body: savedBody, ...fields } = draftWritingFields(entry, previous);
  return { ...entry, body: savedBody, data: { ...data, ...fields, slug: savedSlug(data.slug, previous.data.slug, entry.key, 'all') } };
}

function AlbumWriting({ initial, site, albums, media }: { initial: Entry<'gallery'>; site: Entry<'site'>; albums: Entry<'gallery'>[]; media?: MediaListEntry[] }) {
  const { navigate, overview, bilingual } = useStudio();
  const paper = useRef<PaperHandle>(null);
  const action = useEntryAction();
  const { entry, setEntry, updateBody, save, uploads, status, reload, saved, lastSaved, composition } = useWritingEntry<'gallery'>(initial, prepareAlbum);
  const [locale, setLocale] = useState<Locale>('zh');
  const [manage, setManage] = useState(false);
  const properties = useWritingProperties('影集属性');
  const categories = site.data.albumCategories;
  const data = entry.data;
  const body = entry.body ?? {};
  const { zh, en } = body;
  const markdown = useMemo(() => markdownBodies({ zh, en }), [zh, en]);
  const items = useMemo(() => albumFramesFromMarkdown(markdown, bilingual), [markdown, bilingual]);
  const currentIds = useMemo(() => new Set(extractMarkdownMediaIds(markdown[locale])), [markdown, locale]);
  const cover = data.coverMediaId ?? items[0]?.mediaId;
  const label = overview?.sections?.gallery?.label?.zh ?? '相册';
  const update = (value: Partial<Album>) => setEntry(previous => ({ ...previous, data: { ...previous.data, ...value } }));
  const back = () => navigate('gallery');
  const actions = <>
    <SlugField collection="gallery" value={data.slug} previous={lastSaved()?.data.slug} onChange={slug => update({ slug })} />
    <Check label="首页精选" value={data.featured} onChange={featured => update({ featured })} />
    <CoverFrame label="影集封面" value={data.coverMediaId} fallback={items[0]?.mediaId} media={media}
      onChange={coverMediaId => update({ coverMediaId })} trackUpload={uploads.track} />
    <section className="paper-section">
      <div className="split section-head paper-media-head"><h2>本页照片</h2>
        <Button className="text-button icon-button" title="批量添加照片" aria-label="批量添加照片" onClick={() => {
          properties.closeDrawer(); paper.current?.addMedia();
        }}><ImagePlus size={18} aria-hidden="true" /></Button></div>
      <ul className="paper-media-list">{items.map((item, index) => {
        const asset = media?.find(({ data }) => data.id === item.mediaId)?.data;
        const caption = item.note?.[locale] || item.title[locale] || showText(item.title) || `${asset?.kind === 'video' ? '视频' : '照片'} ${index + 1}`;
        const selected = cover === item.mediaId;
        return <li key={item.mediaId}>
          <button type="button" className="paper-media-link" title="在正文中查看" onClick={() => {
            properties.closeDrawer();
            paper.current?.locateMedia(item.mediaId, !bilingual || currentIds.has(item.mediaId) ? locale : locale === 'zh' ? 'en' : 'zh');
          }}><MediaThumb media={asset} /><span>{caption}</span></button>
          <Button className="text-button icon-button" aria-label={`设为封面：${caption}`} aria-pressed={selected} title={selected ? '当前封面' : '设为封面'}
            onClick={() => update({ coverMediaId: item.mediaId })}><Star size={17} fill={selected ? 'currentColor' : 'none'} aria-hidden="true" /></Button></li>;
      })}</ul>
    </section>
    {saved && <div className="inspector-footer"><DeleteButton title={showText(data.title) || '未命名影集'} published={data.status === 'published'} disabled={action.busy}
      remove={async () => { if (await save()) void action.remove(entry, back); }} /></div>}
  </>;
  return <>
    <WritingPaper composition={composition} ref={paper} album label={label} back={back} uploads={uploads} save={save} reload={reload} promote={{ kind: 'gallery', key: entry.key }}
      previewPath={() => { const saved = lastSaved(); return saved && `gallery/${saved.data.slug}/`; }} title={data.title} subtitle={data.subtitle} body={body}
      updateTitle={(locale, text) => setEntry(previous => ({ ...previous, data: { ...previous.data, title: { ...previous.data.title, [locale]: text } } }))}
      updateSubtitle={(locale, text) => setEntry(previous => ({ ...previous, data: { ...previous.data, subtitle: { ...previous.data.subtitle, [locale]: text } } }))}
      updateBody={updateBody} status={status} onLanguage={setLocale} properties={properties.panel(actions)}
      meta={language => <WritingCategories locale={language} categories={categories} value={data.category} onChange={category => update({ category })}
        manage={async () => { if (await save()) setManage(true); }} />} />
    {manage && <CategoryDialog initial={site} field="albumCategories" entries={albums} close={() => setManage(false)}
      onSaved={(next, moves) => {
        const target = moves[data.category];
        if (target && lastSaved()) void reload();
        else if (target || !next.data.albumCategories.some(category => category.id === data.category)) update({ category: target ?? next.data.albumCategories[0].id });
      }} />}
  </>;
}

function MediaDetails({ initial, close }: { initial: Entry<'media'>; close(): void }) {
  const { data } = initial;
  const references = useData(() => api<string[]>(`/media/${encodeURIComponent(data.id)}/references`));
  const action = useEntryAction();
  return <Modal title="媒体详情" close={close} wide>
    {data.kind === 'video' ? <video className="media-detail-image" src={mediaUrl(data.id)} poster={mediaUrl(data.posterMediaId)} controls preload="metadata" />
      : <img className="media-detail-image" src={mediaUrl(data.id)} alt="" />}
    <p className="meta media-detail-meta"><Publication status={data.status} /><span>{data.width} × {data.height}</span>{data.exif && <code>{data.exif}</code>}
      {data.kind === 'video' && <span>{Math.round(data.duration)} 秒</span>}</p>
    <section className="paper-section"><h2>引用位置</h2>
      {references?.length ? <ul className="rows reference-list">{references.map(label => <li key={label}>{label}</li>)}</ul>
        : references && <p className="meta">暂无引用</p>}
    </section>
    <div className="actions modal-actions"><DeleteButton title={mediaType(data)} disabled={action.busy || !references || !!references.length}
      r2={!!data.objectKey} remove={() => void action.remove(initial, close, !!data.objectKey)} /></div>
  </Modal>;
}

function MediaView({ media }: { media?: MediaListEntry[] }) {
  const { notify, refresh, overview } = useStudio();
  const [filter, setFilter] = useState<typeof mediaFilters[number][0]>('all');
  const { mediaTab } = useStudio();
  const [selected, setSelected] = useEntrySelection(mediaTab ? media : undefined);
  const [progress, setProgress] = useState<string>();
  const [over, setOver] = useState(false);
  const used = useData(() => api<string[]>('/media/referenced'));
  const [unusedOnly, setUnusedOnly] = useState(false);
  const hasVideo = media?.some(({ data }) => data.kind === 'video');
  const unused = new Set(used ? media?.filter(({ data }) => !used.includes(data.id)).map(({ data }) => data.id) : []);
  const effectiveFilter = hasVideo ? filter : 'all';
  const filtered = media?.filter(({ data }) => (effectiveFilter === 'all' || (effectiveFilter === 'video' ? data.kind === 'video' : data.kind !== 'video')) &&
    (!unusedOnly || !unused.size || unused.has(data.id)));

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
    {(hasVideo || unused.size > 0) && <div className="split list-bar media-filters">{hasVideo && <Tabs items={mediaFilters} label="筛选媒体" value={filter} onChange={setFilter} />}
      {!!unused.size && <Check label={`未使用 ${unused.size}`} value={unusedOnly} onChange={setUnusedOnly} />}</div>}
    <div className="drop-zone" data-over={over || undefined} onDragOver={event => { event.preventDefault(); if (event.dataTransfer.types.includes('Files')) setOver(true); }}
      onDragLeave={event => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setOver(false); }} onDrop={event => {
      event.preventDefault(); setOver(false);
      const files = [...event.dataTransfer.files];
      if (!progress && files.length) void importFiles(files);
    }}>
      <ImagePlus size={24} /><div><strong>{progress || '拖入照片、截图或视频'}</strong>{overview && !overview.ffmpeg && <p className="meta">视频需要 FFmpeg</p>}</div>
      <Files label="选择本地文件" accept={mediaFiles} onFiles={importFiles} disabled={!!progress} />
    </div>
    <MediaMonthGrid entries={filtered ?? []} render={entry => <button type="button" className="media-tile" aria-label={mediaType(entry.data)} key={entry.key}
      onClick={() => setSelected(entry)}><MediaThumb media={entry.data} /></button>} />
    {filtered?.length === 0 && <p className="empty">没有匹配的媒体</p>}
    {selected && <MediaDetails initial={selected} close={() => setSelected(undefined)} />}
  </>;
}

export function GalleryView() {
  const { mediaTab, overview, entryKey, navigate, bilingual } = useStudio();
  const [tab, setTab] = useState<'albums' | 'media'>(mediaTab ? 'media' : 'albums');
  const [filter, setFilter] = useState('all');
  const [manage, setManage] = useState(false);
  const site = useData(() => getEntry('site'));
  const albums = useEntries('gallery');
  const { ordered, reorder } = useEntryOrder('gallery', albums);
  const [draft, setDraft] = useState<Entry<'gallery'>>();
  const media = useMedia();
  const directory = overview?.contentDirectory;
  const recovered = useMemo(() => directory && albums ? recoverNewEntries<'gallery'>(directory, 'gallery', albums) : [], [directory, albums]);
  const edit = [...(albums ?? []), ...recovered].find(entry => encodeURIComponent(entry.key) === entryKey) ?? (draft?.key === entryKey ? draft : undefined);
  const categories = site?.data.albumCategories ?? [];
  const options = categoryOptions(categories);
  const labels = new Map(options);
  const activeFilter = labels.has(filter) ? filter : 'all';
  const filtered = ordered && [...ordered, ...recovered].filter(({ data }) => activeFilter === 'all' || data.category === activeFilter).sort((a, b) => a.data.order - b.data.order || a.key.localeCompare(b.key));
  const open = (entry: Entry<'gallery'>) => navigate(`gallery/${encodeURIComponent(entry.key)}`);
  if (!mediaTab && edit && site) return <AlbumWriting key={edit.key} initial={recovered.includes(edit) ? newAlbum(edit.data.category, edit.data.order, edit.key) : edit}
    site={site} albums={albums ?? []} media={media} />;
  return <>
    <Header title={overview?.sections?.gallery?.label?.zh ?? '相册'} beside={<Tabs label="媒体内容" items={[[ 'albums', '影集'], ['media', '媒体库']]} value={tab} onChange={setTab} />} actions={tab === 'albums' && <>
      <Button disabled={!site || !albums} onClick={() => setManage(true)}>管理分类</Button>
      <Button primary disabled={!site} onClick={() => {
        const next = newAlbum(categories[0].id, Math.max(-1, ...(albums ?? []).map(item => item.data.order)) + 1);
        setDraft(next); open(next);
      }}>新增影集</Button>
    </>} />
    {tab === 'media' ? <MediaView media={media} /> : <>
      <div className="split list-bar"><Tabs label="筛选影集" items={[[ 'all', '全部影集'], ...options]} value={activeFilter} onChange={setFilter} />
        {filtered && <span className="meta">{filtered.length} 组影集</span>}</div>
      <div className="album-grid"><SortableList items={filtered ?? []} identify={item => item.key} onChange={items => void reorder(items.filter(item => item.saved))} grid render={(entry, _index, handle) => {
        const { data } = entry;
        const cover = data.coverMediaId ?? albumFramesFromMarkdown(markdownBodies(entry.body), bilingual)[0]?.mediaId;
        return <div className="sortable-album">{handle}<button className="album-card" type="button" onClick={() => open(entry)}>
          <MediaThumb media={media?.find(item => item.data.id === cover)?.data} />
          <span className="split album-caption"><span><strong>{showText(data.title) || '未命名影集'}</strong>
            {data.subtitle && <span className="meta row-summary">{showText(data.subtitle)}</span>}</span>
            <span className="row-meta"><span className="row-category">{labels.get(data.category)}</span><Publication status={data.status} /></span></span>
        </button></div>;
      }} /></div>
      {filtered?.length === 0 && <p className="empty">没有匹配的影集</p>}
    </>}
    {manage && site && albums && <CategoryDialog initial={site} field="albumCategories" entries={albums} close={() => setManage(false)} />}
  </>;
}
