import { useEffect, useRef, useState } from 'react';
import { ImagePlus, Trash2, X } from 'lucide-react';
import type { Note } from '@cairn/shared';
import type { Entry, MoeriseNote } from '../../contracts.ts';
import { api, entryPath, importSingleMedia } from '../api.ts';
import { useData, useDataState, useEntries, useEntrySelection, useNavigationGuard, useStudio } from '../context.ts';
import { DateField } from '../components/DateField.tsx';
import { DraftCheck, Publication, RowDraft } from '../components/EntryControls.tsx';
import { imageFiles, MediaPickerModal, MediaThumb } from '../components/MediaPickerModal.tsx';
import { Button, Check, Header, Language, Localized, newKey, optionalText, SaveConflict, SaveState, showText, today, TranslateButton, useLanguageChoice } from '../components/ui.tsx';
import { useAutosave } from '../components/useAutosave.ts';
import { useEntryAction } from '../components/useEntryAction.ts';
import { useWritingUploads } from '../components/useWritingUploads.ts';

function newNote(): Entry<'notes'> {
  const key = newKey('note');
  return { kind: 'notes', key, saved: false, data: { id: key, date: today(), text: {}, status: 'published' } };
}

function NoteEditor({ initial, close, quick = false }: { initial: Entry<'notes'>; close(): void; quick?: boolean }) {
  const prepare = (entry: Entry<'notes'>) => {
    const text = optionalText(entry.data.text);
    const image = entry.data.image && { ...entry.data.image, title: optionalText(entry.data.image.title) ?? {} };
    return { ...entry, data: { ...entry.data, status: entry.data.status, text: text ?? {}, image } };
  };
  const pending = useAutosave({ initial, prepare: value => quick ? undefined : prepare(value) });
  const { entry, setEntry } = pending;
  const media = useEntries('media');
  const { notify, bilingual, refresh, switchHint, clearSwitchHint } = useStudio();
  const [locale, language] = useLanguageChoice(bilingual, quick ? undefined : switchHint?.locale);
  useEffect(() => { if (!quick && switchHint) clearSwitchHint(); }, [quick, switchHint, clearSwitchHint]);
  const [picker, setPicker] = useState(false);
  const [preview, setPreview] = useState<string>();
  const fileInput = useRef<HTMLInputElement>(null);
  const { busy: uploading, track, finish } = useWritingUploads();
  useEffect(() => () => { if (preview) URL.revokeObjectURL(preview); }, [preview]);
  const action = useEntryAction();
  const { data } = entry;
  const update = (value: Partial<Note>) => setEntry(previous => ({ ...previous, data: { ...previous.data, ...value } }));
  const empty = data.status === 'published' && !optionalText(data.text) && !data.image;
  const flush = async (leaving = false) => await finish() && pending.flush(leaving);
  const save = async () => {
    if (!quick) { if (await flush()) close(); return; }
    if (empty || action.busy || uploading) return;
    void action.save<'notes'>(prepare(entry), () => setEntry(() => newNote()));
  };
  useNavigationGuard(leaving => quick ? Promise.resolve(true) : flush(leaving));
  const image = data.image && media?.find(({ data: item }) => item.id === data.image?.mediaId)?.data;
  const setImage = (mediaId: string) => setEntry(previous => ({ ...previous, data: { ...previous.data,
    image: { mediaId, title: previous.data.image?.title ?? {} } } }));
  function uploadImage(file: File) {
    if (uploading) return;
    setPreview(URL.createObjectURL(file));
    track(importSingleMedia(file).then(item => { setImage(item.id); refresh(); return true; })
      .catch(error => { notify((error as Error).message, true); return false; })
      .finally(() => setPreview(undefined)));
  }
  return <section className={`quick-composer${quick ? '' : ' composer-inline'}`}
    onDragOver={event => { if (event.dataTransfer.types.includes('Files')) event.preventDefault(); }} onDrop={event => {
      const file = [...event.dataTransfer.files].find(file => file.type.startsWith('image/'));
      if (!file) return;
      event.preventDefault();
      void uploadImage(file);
    }}>
    <Language.Provider value={locale}>
      <form className="form-stack" {...pending.composition} onSubmit={event => { event.preventDefault(); void save(); }} onKeyDown={event => {
        if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') { event.preventDefault(); event.currentTarget.requestSubmit(); }
      }}>
        <textarea className="composer-text" aria-label="动态内容" rows={2} placeholder={quick ? '写点此刻的想法……' : undefined}
          value={data.text[locale] ?? ''} onChange={event => update({ text: { ...data.text, [locale]: event.target.value } })} />
        <TranslateButton visible={locale === 'en'} text={data.text.zh} translation={data.text.en} onResult={en => update({ text: { ...data.text, en } })} />
        {preview ? <div className="composer-image"><img className="media-thumb" src={preview} alt="" /><span className="meta" role="status">正在上传…</span></div>
        : data.image && <div className="composer-image"><MediaThumb media={image} />
          <Localized label="配图说明" hideLabel placeholder="配图说明" value={data.image.title} onChange={title => update({ image: { ...data.image!, title } })} />
          <Button className="text-button icon-button" title="移除配图" aria-label="移除配图" onClick={() => update({ image: undefined })}><X size={17} /></Button>
        </div>}
        <div className="composer-bar">
          <input ref={fileInput} type="file" accept={imageFiles} hidden onChange={event => {
            const file = event.currentTarget.files?.[0]; event.currentTarget.value = '';
            if (file) void uploadImage(file);
          }} />
          <Button className="text-button icon-button" title="配图" aria-label="配图" onClick={() => fileInput.current?.click()} disabled={uploading}><ImagePlus size={19} aria-hidden="true" /></Button>
          <Button className="text-button" onClick={() => setPicker(true)} disabled={uploading}>从媒体库选择</Button>
          <DateField label="日期" value={data.date} onChange={date => update({ date })} />
          <div className="composer-actions">{language}
            <DraftCheck value={data.status} onChange={status => update({ status })} />
            {quick ? <Button type="submit" primary disabled={empty || action.busy || uploading}>保存</Button> : <>
              <SaveConflict {...pending} /><SaveState status={uploading ? 'saving' : pending.status} retry={() => void pending.flush()} />
              <Button type="submit" disabled={uploading}>完成</Button></>}
          </div>
        </div>
      </form>
    </Language.Provider>
    {picker && <MediaPickerModal imagesOnly close={() => setPicker(false)} select={([item]) => { if (item) setImage(item.id); }} />}
  </section>;
}

function MoeriseImport({ back }: { back(): void }) {
  const { notify, refresh } = useStudio();
  const list = useData<MoeriseNote[]>('/moerise');
  const [selected, setSelected] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);

  async function importSelected() {
    setBusy(true);
    try {
      const result = await api<{ count: number; missing: string[] }>('/moerise/import', 'POST', selected);
      back(); refresh();
      notify([`已导入 ${result.count} 条动态`, ...result.missing].join('\n'), !!result.missing.length);
    } catch (error) { notify((error as Error).message, true); }
    finally { setBusy(false); }
  }

  return <><Header title="从 Moerise 导入" back={{ label: '返回动态', go: back }} actions={<Button primary disabled={!selected.length || busy}
    onClick={() => void importSelected()}>{busy ? '正在导入' : `导入选中条目${selected.length ? `（${selected.length}）` : ''}`}</Button>} />
    {list?.length ? <ul className="rows content-rows">{list.map(item => <li className="moerise-row" key={item.sourceId}>
      <Check label={item.text || item.images[0]?.name} value={selected.includes(item.sourceId)} onChange={checked => setSelected(current =>
        checked ? [...current, item.sourceId] : current.filter(id => id !== item.sourceId))} />
      <div className="row-meta"><span>{item.date}</span>{item.images.length > 0 && <span>{item.images.length} 张配图</span>}</div>
    </li>)}</ul> : list && <p className="empty">没有符合标签且尚未导入的动态</p>}
  </>;
}

export function NotesView() {
  const [notes, setNotes] = useDataState<Entry<'notes'>[]>('/entities/notes');
  const media = useEntries('media');
  const { overview, notify, notifyUndo, refresh, flushEdits } = useStudio();
  const [entry, setEntry] = useEntrySelection(notes);
  const [importing, setImporting] = useState(false);
  const [quick] = useState(newNote);
  const [hidden, setHidden] = useState<string[]>([]);

  function remove(item: Entry<'notes'>) {
    const restore = () => setHidden(current => current.filter(key => key !== item.key));
    setHidden(current => [...current, item.key]);
    if (entry?.key === item.key) setEntry(undefined);
    notifyUndo('已移除动态', restore, () => {
      void api(entryPath('notes', item.key), 'DELETE', undefined, true)
        .then(() => { setNotes(current => current?.filter(note => note.key !== item.key)); restore(); refresh(); })
        .catch(error => { restore(); notify(error.message, true); refresh(); });
    });
  }

  if (importing) return <MoeriseImport back={() => setImporting(false)} />;
  const shown = notes?.filter(({ key }) => !hidden.includes(key)).sort((a, b) => b.data.date.localeCompare(a.data.date));
  return <>
    <Header title={overview?.sections?.notes?.label?.zh ?? '动态'} actions={overview?.moerise && <Button onClick={async () => {
      if (!entry || await flushEdits()) setImporting(true);
    }}>从 Moerise 导入</Button>} />
    <NoteEditor initial={quick} close={() => {}} quick />
    {shown && <div className="list-bar meta">{shown.length} 条</div>}
    <ul className="rows content-rows">{shown?.map(item => <li key={item.key}>{entry?.key === item.key
      ? <NoteEditor key={item.key} initial={entry} close={() => setEntry(undefined)} />
      : <div className="row-with-delete"><button type="button" className="content-row split" onClick={async () => {
      if (!entry || await flushEdits()) setEntry(item);
    }}><span className="row-with-image note-row">
        {item.data.image && <MediaThumb media={media?.find(entry => entry.data.id === item.data.image?.mediaId)?.data} />}
        <span>{showText(item.data.text)}<Publication status={item.data.status} /></span></span><span className="row-meta"><span>{item.data.date}</span></span>
      </button><div className="actions row-actions"><RowDraft entry={item} /><Button className="icon-button text-button row-delete" aria-label={`删除${showText(item.data.text)}`} title="删除" onClick={() => remove(item)}>
        <Trash2 size={17} aria-hidden="true" />
      </Button></div></div>}</li>)}</ul>
    {shown?.length === 0 && <p className="empty">没有匹配的动态</p>}
  </>;
}
