import { useEffect, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight, ImagePlus, Images, Trash2, X } from 'lucide-react';
import { markdownPlainText, videoFilePath } from '@cairn/shared';
import type { Frame, Media, Note } from '@cairn/shared';
import type { Entry, MediaListEntry } from '../../contracts.ts';
import { api, entryPath, importMedia, mediaImportMessage } from '../api.ts';
import { removeEntityCache, useDataState, useEntries, useEntrySelection, useNavigationGuard, useStudio } from '../context.ts';
import { DateField } from '../components/DateField.tsx';
import { DraftCheck, Publication, RowDraft } from '../components/EntryControls.tsx';
import { mediaFiles, MediaPickerModal, MediaThumb } from '../components/MediaPickerModal.tsx';
import { MarkdownEditor } from '../components/MarkdownEditor.tsx';
import { Button, Header, Language, Localized, newKey, optionalText, SaveConflict, SaveState, showText, today, TranslateButton, useLanguageChoice } from '../components/ui.tsx';
import { useAutosave } from '../components/useAutosave.ts';
import { useEntryAction } from '../components/useEntryAction.ts';
import { useWritingUploads } from '../components/useWritingUploads.ts';

function newNote(): Entry<'notes'> {
  const key = newKey('note');
  return { kind: 'notes', key, saved: false, data: { id: key, date: today(), createdAt: new Date().toISOString(), text: {}, images: [], status: 'draft' } };
}

function QuickNote({ draftKey }: { draftKey: string }) {
  const [initial] = useState(() => {
    const empty = newNote();
    try {
      const draft = JSON.parse(localStorage.getItem(draftKey) ?? 'null') as Note | null;
      if (draft) return { ...empty, key: draft.id, data: { ...draft, images: draft.images ?? [] } };
    } catch {}
    return empty;
  });
  return <NoteEditor initial={initial} close={() => {}} draftKey={draftKey} />;
}

function NoteEditor({ initial, close, draftKey }: { initial: Entry<'notes'>; close(): void; draftKey?: string }) {
  const quick = !!draftKey;
  const composer = useRef<HTMLElement>(null);
  useEffect(() => {
    if (!quick) composer.current?.scrollIntoView({ block: 'nearest', behavior: 'instant' });
  }, [quick]);
  const prepare = (entry: Entry<'notes'>) => {
    const text = optionalText(entry.data.text);
    const images = entry.data.images.map(frame => ({ ...frame, title: optionalText(frame.title) ?? {} }));
    return { ...entry, data: { ...entry.data, text: text ?? {}, images } };
  };
  const [media] = useDataState<MediaListEntry[]>('/entities/media');
  const [attached, setAttached] = useState<Media[]>([]);
  const { notify, bilingual, refresh, switchHint, clearSwitchHint } = useStudio();
  const [locale, language] = useLanguageChoice(bilingual, quick ? undefined : switchHint?.locale);
  const pending = useAutosave({ initial, prepare, locale, enabled: !quick });
  const { entry, setEntry } = pending;
  useEffect(() => { if (!quick && switchHint) clearSwitchHint(); }, [quick, switchHint, clearSwitchHint]);
  const [picker, setPicker] = useState(false);
  const [previews, setPreviews] = useState<{ url: string; video: boolean }[]>([]);
  const [caption, setCaption] = useState<number>();
  const dragged = useRef<number>(undefined);
  const fileInput = useRef<HTMLInputElement>(null);
  const { busy: uploading, track, finish } = useWritingUploads();
  const action = useEntryAction();
  const saving = useRef<Promise<boolean>>(undefined);
  const { data } = entry;
  const frames = data.images;
  const findMedia = (id?: string) => media?.find(item => item.data.id === id)?.data ?? attached.find(item => item.id === id);
  const first = findMedia(frames[0]?.mediaId);
  const hasVideo = first?.kind === 'video';
  const dirty = !!optionalText(data.text) || !!frames.length || data.date !== today() || data.status !== 'draft';
  const empty = !optionalText(data.text) && !frames.length;
  const resolving = !media && frames.some(frame => !findMedia(frame.mediaId));
  function update(value: Partial<Note> | ((note: Note) => Partial<Note>)) {
    setEntry(previous => {
      const data = { ...previous.data, ...(typeof value === 'function' ? value(previous.data) : value) };
      if (draftKey) localStorage.setItem(draftKey, JSON.stringify(data));
      return { ...previous, data };
    });
  }
  function clear() {
    if (draftKey) localStorage.removeItem(draftKey);
    setEntry(() => newNote());
    setAttached([]);
    setCaption(undefined);
  }
  const flush = async (leaving = false) => {
    const uploaded = await finish();
    if (quick) { await saving.current; return true; }
    return uploaded && pending.flush(leaving);
  };
  const save = async () => {
    if (!quick) { if (await flush()) close(); return; }
    if (empty || resolving || saving.current || uploading) return;
    saving.current = action.save<'notes'>(prepare({ ...entry, data: { ...data, createdAt: new Date().toISOString() } }), clear);
    try { await saving.current; } finally { saving.current = undefined; }
  };
  useNavigationGuard(flush);
  const setFrames = (images: Frame[]) => update({ images });
  function accepted<T>(items: T[], isVideo: (item: T) => boolean) {
    const video = frames.length ? hasVideo : items.length > 0 && isVideo(items[0]);
    const compatible = items.filter(item => isVideo(item) === video);
    if (compatible.length !== items.length) notify('动态仅支持 1–9 张图片，或 1 段视频', true);
    const limit = video ? 1 : 9 - frames.length;
    if (compatible.length > limit) notify(video ? '动态仅支持 1 段视频' : '动态最多支持 9 张图片', true);
    return compatible.slice(0, limit);
  }
  function attach(items: Media[]) {
    const chosen = accepted(items, item => item.kind === 'video');
    if (!chosen.length) return;
    setAttached(current => [...current, ...chosen]);
    const images = chosen.map(item => ({ mediaId: item.id, title: {} }));
    update(note => ({ images: hasVideo ? images : [...note.images, ...images] }));
    if (!frames.length) setCaption(0);
  }
  const isVideoFile = (file: File) => file.type.startsWith('video/') || videoFilePath(file.name);
  const filterFiles = (files: File[]) => {
    const supported = files.filter(file => file.type.startsWith('image/') || isVideoFile(file));
    if (supported.length !== files.length) notify('请选择图片或视频', true);
    return accepted(supported, isVideoFile);
  };
  function uploadFiles(files: File[]) {
    if (uploading || saving.current || resolving) return;
    const chosen = filterFiles(files);
    if (!chosen.length) return;
    const previews = chosen.map(file => ({ url: URL.createObjectURL(file), video: isVideoFile(file) }));
    setPreviews(previews);
    track(importMedia(chosen).then(({ imported, failed }) => {
      if (failed.length) notify(mediaImportMessage(failed), true);
      if (imported.length) { attach(imported.map(({ entry }) => entry.data)); refresh('media'); }
      return imported.length > 0;
    }).catch(error => { notify((error as Error).message, true); return false; })
      .finally(() => { previews.forEach(({ url }) => URL.revokeObjectURL(url)); setPreviews([]); }));
  }
  function move(from: number, to: number) {
    const images = [...frames];
    images.splice(to, 0, images.splice(from, 1)[0]);
    setFrames(images);
    setCaption(to);
  }
  return <section ref={composer} className={`quick-composer${quick ? '' : ' composer-inline'}`}
    onDragOver={event => { if (event.dataTransfer.types.includes('Files')) event.preventDefault(); }} onDrop={event => {
      if (!event.dataTransfer.files.length) return;
      event.preventDefault();
      uploadFiles([...event.dataTransfer.files]);
    }}>
    <Language.Provider value={locale}>
      <form {...(!quick ? pending.composition : {})} onSubmit={event => { event.preventDefault(); void save(); }} onKeyDown={event => {
        if ((event.ctrlKey || event.metaKey) && event.key === 'Enter' && !event.nativeEvent.isComposing && event.keyCode !== 229) { event.preventDefault(); void save(); }
      }}>
        <fieldset className="form-stack note-fields" disabled={action.busy}>
        <MarkdownEditor editorKey={`${entry.key}:${locale}`} mode="note" value={data.text[locale] ?? ''} english={locale === 'en'}
          onChange={text => update(note => ({ text: { ...note.text, [locale]: text } }))} trackUpload={track}
          placeholder={quick ? '写点此刻的想法……' : undefined} onSubmit={() => void save()} onAttachFiles={uploadFiles} disabled={action.busy}
          footer={(gamePicker, formats) => <>
        <TranslateButton visible={locale === 'en'} text={data.text.zh} translation={data.text.en} onResult={en => update(note => ({ text: { ...note.text, en } }))} />
        {(frames.length > 0 || previews.length > 0) && <div className="composer-media">
          {frames.map((frame, index) => {
            const item = findMedia(frame.mediaId);
            return <div className="composer-image" key={`${frame.mediaId}:${index}`} draggable={!uploading && !action.busy}
              onDragStart={event => { dragged.current = index; event.dataTransfer.effectAllowed = 'move'; event.dataTransfer.setData('text/plain', String(index)); }}
              onDragEnd={() => { dragged.current = undefined; }}
              onDragOver={event => { if (dragged.current !== undefined) event.preventDefault(); }}
              onDrop={event => { if (dragged.current === undefined) return; event.preventDefault(); event.stopPropagation(); move(dragged.current, index); dragged.current = undefined; }}>
              <button type="button" className="composer-thumb" aria-label={`编辑${item?.kind === 'video' ? '视频' : '配图'} ${index + 1} 说明`}
                aria-pressed={caption === index} onClick={() => setCaption(caption === index ? undefined : index)}>
                {!item ? <span className="media-thumb media-placeholder meta">{media ? '媒体已缺失' : '等待媒体列表'}</span> : <MediaThumb media={item} alt={showText(frame.title)} />}
                {item?.duration && <span className="clip-indicator tabular">{Math.floor(item.duration / 60)}:{String(Math.floor(item.duration % 60)).padStart(2, '0')}</span>}
              </button>
              <div className="composer-image-actions">
                {frames.length > 1 && <><Button className="text-button icon-button" title="向前移动" aria-label={`向前移动配图 ${index + 1}`} disabled={uploading || index === 0} onClick={() => move(index, index - 1)}><ChevronLeft size={16} /></Button>
                  <Button className="text-button icon-button" title="向后移动" aria-label={`向后移动配图 ${index + 1}`} disabled={uploading || index === frames.length - 1} onClick={() => move(index, index + 1)}><ChevronRight size={16} /></Button></>}
                <Button className="text-button icon-button" title="移除配图" aria-label={`移除配图 ${index + 1}`} disabled={uploading || resolving} onClick={() => { setFrames(frames.filter((_, position) => position !== index)); setCaption(undefined); }}><X size={16} /></Button>
              </div>
            </div>;
          })}
          {previews.map(({ url, video }) => <div className="composer-image" key={url}>
            <span className="media-thumb">{video ? <video src={url} preload="metadata" /> : <img src={url} alt="" />}</span>
            <span className="meta" role="status">正在上传…</span>
          </div>)}
        </div>}
        {caption !== undefined && frames[caption] && <Localized label={hasVideo ? '视频说明' : '配图说明'} hideLabel placeholder={hasVideo ? '视频说明' : '配图说明'}
          value={frames[caption].title} onChange={title => setFrames(frames.map((frame, index) => index === caption ? { ...frame, title } : frame))} />}
        <div className="composer-bar">
          <input ref={fileInput} type="file" accept={mediaFiles} multiple hidden onChange={event => {
            const files = [...event.currentTarget.files ?? []]; event.currentTarget.value = '';
            uploadFiles(files);
          }} />
          <div className="composer-media-tools">
            <Button className="text-button icon-button" title="上传图片或视频" aria-label="配图" onClick={() => fileInput.current?.click()} disabled={uploading || resolving}><ImagePlus size={17} aria-hidden="true" /></Button>
            <Button className="text-button icon-button" title="从媒体库选择" aria-label="从媒体库选择" onClick={() => setPicker(true)} disabled={uploading || resolving}><Images size={17} aria-hidden="true" /></Button>
            {gamePicker}
          </div>
          <span className="composer-divider" aria-hidden="true" />
          {formats}
          <span className="composer-divider" aria-hidden="true" />
          <DateField label="日期" value={data.date} onChange={date => update({ date })} />
          <div className="composer-actions">
            {quick && dirty && <Button className="text-button" disabled={uploading} onClick={clear}>清空</Button>}
            {language}
            <DraftCheck value={data.status} onChange={status => update({ status })} />
            {quick ? <Button type="submit" primary disabled={empty || resolving || action.busy || uploading}>保存</Button> : <>
              <SaveConflict {...pending} /><SaveState status={uploading ? 'saving' : pending.status} retry={() => void pending.flush()} />
              <Button type="submit" disabled={uploading}>保存</Button></>}
          </div>
        </div>
        </>} />
        </fieldset>
      </form>
    </Language.Provider>
    {picker && <MediaPickerModal imagesOnly={frames.length > 0 && !hasVideo} videosOnly={hasVideo} multiple noteLimit={hasVideo ? 1 : 9 - frames.length}
      close={() => setPicker(false)} select={attach} trackUpload={track} filterFiles={filterFiles} />}
  </section>;
}

const lastMoeriseSync = new Map<string, number>();

export function NotesView() {
  const notes = useEntries('notes');
  const media = useEntries('media');
  const { overview, notify, notifyUndo, refresh, flushEdits, entryKey } = useStudio();
  const [entry, setEntry] = useEntrySelection(notes);
  const [hidden, setHidden] = useState<string[]>([]);
  const [syncStatus, setSyncStatus] = useState<'syncing' | 'failed'>();
  const [retrySync, setRetrySync] = useState(0);
  const [limit, setLimit] = useState(50);
  const workspaceId = overview?.workspaceId;
  const moerise = overview?.moerise;

  useEffect(() => {
    if (!moerise || !workspaceId) return;
    let active = true;
    let syncing = false;
    async function sync() {
      if (!workspaceId || syncing || Date.now() - (lastMoeriseSync.get(workspaceId) ?? 0) < 30_000) return;
      syncing = true;
      setSyncStatus('syncing');
      try {
        const result = await api<{ count: number; missing: string[] }>('/moerise/sync', 'POST', undefined, false, workspaceId);
        lastMoeriseSync.set(workspaceId, Date.now());
        if (!active) return;
        setSyncStatus(result.missing.length ? 'failed' : undefined);
        if (result.count > 0) {
          refresh('notes');
          notify([`已从 Moerise 同步 ${result.count} 条动态`, ...result.missing].join('\n'), !!result.missing.length);
        }
      } catch {
        if (active) setSyncStatus('failed');
      } finally { syncing = false; }
    }
    void sync();
    window.addEventListener('focus', sync);
    return () => { active = false; window.removeEventListener('focus', sync); };
  }, [moerise, workspaceId, retrySync, refresh]);

  function remove(item: Entry<'notes'>) {
    const restore = () => setHidden(current => current.filter(key => key !== item.key));
    setHidden(current => [...current, item.key]);
    if (entry?.key === item.key) setEntry(undefined);
    notifyUndo('已移入回收站', restore, () => {
      void api(entryPath('notes', item.key, true), 'DELETE', undefined, true)
        .then(() => { removeEntityCache(workspaceId!, 'notes', item.key, notify); restore(); refresh('overview'); })
        .catch(error => { restore(); notify(error.message, true); refresh('notes'); });
    });
  }

  const shown = notes?.filter(({ key }) => !hidden.includes(key)).sort((a, b) => b.data.date.localeCompare(a.data.date) ||
    (b.data.createdAt ?? '').localeCompare(a.data.createdAt ?? '') || b.data.id.localeCompare(a.data.id));
  const routed = shown?.findIndex(note => encodeURIComponent(note.key) === entryKey) ?? -1;
  const visible = Math.max(limit, Math.ceil((routed + 1) / 50) * 50);
  return <div className="notes-page">
    <Header title={overview?.sections?.notes?.label?.zh ?? '动态'} />
    <QuickNote draftKey={`cairn:note-draft:${overview!.workspaceId}`} />
    {shown && <div className="list-bar meta split"><span>{shown.length} 条</span>
      {moerise && syncStatus === 'syncing' && <span role="status">正在同步 Moerise…</span>}
      {moerise && syncStatus === 'failed' && <span>Moerise 同步未完成 <Button className="text-button" onClick={() => {
        lastMoeriseSync.delete(workspaceId!); setRetrySync(value => value + 1);
      }}>重试</Button></span>}
    </div>}
    <ul className="rows content-rows">{shown?.slice(0, visible).map(item => {
      const frames = item.data.images;
      const first = media?.find(entry => entry.data.id === frames[0]?.mediaId)?.data;
      const video = first?.kind === 'video';
      const summary = markdownPlainText(showText(item.data.text)) || (video ? '视频动态' : frames.length ? `${frames.length} 张图片` : '');
      return <li key={item.key}>{entry?.key === item.key
      ? <NoteEditor key={item.key} initial={entry} close={() => setEntry(undefined)} />
      : <div className="row-with-delete"><button type="button" className="content-row split" onClick={async () => {
      if (await flushEdits()) setEntry(item);
    }}><span className="row-with-image note-row">
        {frames.length > 0 && <MediaThumb media={first} />}
        <span className="note-row-summary">{summary}</span></span><span className="row-meta"><Publication status={item.data.status} />{video ? <span>视频</span> : frames.length > 1 && <span>{frames.length} 张图</span>}<span>{item.data.date}</span></span>
      </button><div className="actions row-actions"><RowDraft entry={item} /><Button className="icon-button text-button row-delete" aria-label={`删除${summary}`} title="删除" onClick={() => remove(item)}>
        <Trash2 size={17} aria-hidden="true" />
      </Button></div></div>}</li>; })}</ul>
    {shown && shown.length > visible && <Button onClick={() => setLimit(visible + 50)}>加载更多</Button>}
  </div>;
}
