import { lazy, Suspense, useImperativeHandle, useRef, useState } from 'react';
import type { ReactNode, Ref } from 'react';
import { PanelRight } from 'lucide-react';
import type { Locale } from '@cairn/shared';
import { splitMarkdown } from '@cairn/shared/markdown';
import type { Bilingual, PublishOptions } from '../../contracts.ts';
import type { SaveStatus } from './useAutosave.ts';
import type { useWritingUploads } from './useWritingUploads.ts';
import { api } from '../api.ts';
import { useStudio } from '../context.ts';
import { MediaPickerModal } from './MediaPickerModal.tsx';
import type { EditorHandle, MediaInsert } from './MarkdownEditor.tsx';
import { usePublication } from './usePublication.tsx';
import { AutoTextarea, Button, LanguageSwitch, SaveState, TranslateButton } from './ui.tsx';
import '../styles/writing.css';

import { editor, preloadMarkdownEditor } from './editor-loader.ts';

const LazyEditor = lazy(preloadMarkdownEditor);

export type PaperHandle = { addMedia(): void; locateMedia(id: string, locale: Locale): void };

export function WritingPaper({ label, back, save, promote, previewPath, reload, status, body, updateBody, title, updateTitle, subtitle, updateSubtitle, meta, properties, onLanguage, initialLanguage = 'zh', uploads, composition, album = false, summary = false, source, translationSource, ref }: {
  label: string; back?: () => void; save(): Promise<boolean>; promote?: PublishOptions['promote']; previewPath(): string | undefined;
  reload(): Promise<void>; status: SaveStatus;
  uploads: ReturnType<typeof useWritingUploads>;
  body: Bilingual; updateBody(locale: Locale, text: string): void;
  title?: Bilingual; updateTitle?: (locale: Locale, title: string) => void;
  subtitle?: Bilingual; updateSubtitle?: (locale: Locale, subtitle: string) => void; meta?: (locale: Locale) => ReactNode;
  onLanguage?(locale: Locale): void;
  initialLanguage?: Locale;
  properties?: { open: boolean; toggle(): void; content: ReactNode };
  composition: ReturnType<typeof import('./useAutosave.ts').useAutosave>['composition'];
  album?: boolean;
  summary?: boolean;
  source?(locale: Locale): ReactNode;
  translationSource?: { zh?: string; en?: string; revision?: string; ready: boolean; save?(text: string): Promise<void> };
  ref?: Ref<PaperHandle>;
}) {
  const { bilingual, notify, refresh } = useStudio();
  const [MarkdownEditor] = useState(() => editor?.MarkdownEditor ?? LazyEditor);
  const [language, setLanguage] = useState<Locale | 'split'>(bilingual ? initialLanguage : 'zh');
  const [active, setActive] = useState<Locale>(bilingual ? initialLanguage : 'zh');
  const [picker, setPicker] = useState<MediaInsert>();
  const [previewing, setPreviewing] = useState(false);
  const translation = useRef<Promise<void>>(undefined);
  const publication = usePublication({ promote }, {
    async beforePrepare() {
      if (!await save()) return false;
      if (promote && !previewPath()) throw new Error('请填写标题和正文');
      return true;
    },
    async beforePublish() {
      await translation.current;
      return save();
    },
    reload,
  });
  const busy = previewing || publication.busy;
  const mode = bilingual ? language : 'zh';
  const chosen = mode === 'split' ? active : mode;
  const chinese = splitMarkdown(body.zh ?? '');
  const english = splitMarkdown(body.en ?? '');
  const editors = useRef<Partial<Record<Locale, EditorHandle>>>({});
  const titleLabel = album ? '影集标题' : '文章标题';
  const choose = (locale: Locale | 'split') => {
    const selected = locale === 'split' ? chosen : locale;
    setActive(selected); setLanguage(locale); onLanguage?.(selected);
  };
  useImperativeHandle(ref, () => ({
    addMedia: () => editors.current[chosen]?.pick(),
    locateMedia(id, locale) {
      if (mode !== 'split' && mode !== locale) choose(locale);
      requestAnimationFrame(() => editors.current[locale]?.locate(id));
    },
  }));

  async function preview() {
    const tab = window.open('', '_blank');
    if (!tab) { notify('请允许打开预览标签页', true); return; }
    tab.opener = null;
    setPreviewing(true);
    try {
      if (!await save()) { tab.close(); return; }
      const path = previewPath();
      if (!path) throw new Error('先写一点内容再预览');
      const { url } = await api<{ url: string }>('/preview', 'POST');
      tab.location.href = new URL(`${chosen === 'en' ? 'en/' : ''}${path}`, url).href;
      refresh();
    } catch (error) { tab.close(); notify((error as Error).message, true); }
    finally { setPreviewing(false); }
  }

  return <section className="writing" onCompositionStart={composition.onCompositionStart} onCompositionEnd={composition.onCompositionEnd} data-properties={properties?.open || undefined}>
    <header className="writing-top">
      <div className="writing-left">
        {back ? <Button className="text-button" onClick={back}>{label}</Button> : <span className="writing-label">{label}</span>}
        <SaveState status={uploads.busy ? 'saving' : status} retry={() => void save()} />
      </div>
      <div className="writing-right">
        <LanguageSwitch value={mode} split onChange={choose} />
        {properties && <Button className={properties.open ? '' : 'text-button'} aria-expanded={properties.open} onClick={properties.toggle}>
          <PanelRight size={17} aria-hidden="true" />属性</Button>}
        <Button className="text-button" disabled={busy} onClick={() => void preview()}>预览</Button>
        <Button primary disabled={busy} onClick={() => void publication.prepare()}>发布</Button>
      </div>
    </header>
    <div className="writing-layout" inert={busy}>
      <div className={`writing-desk ${mode === 'split' ? 'writing-compare' : ''}`}>
        <div className="writing-book">
        {(bilingual ? ['zh', 'en'] as const : ['zh'] as const).map(locale => <div className="writing-paper" key={locale} hidden={mode !== 'split' && locale !== mode}
          lang={locale} onFocus={() => { setActive(locale); onLanguage?.(locale); }}>
          <div className="paper-head">
          {mode === 'split' && <div className="compare-caption">{locale === 'zh' ? '中文' : 'English'}</div>}
          {title && <textarea className="paper-title" rows={1} aria-label={locale === 'zh' ? titleLabel : album ? 'Album title' : 'Article title'}
            placeholder={locale === 'zh' ? titleLabel : album ? 'Album title' : 'Article title'} value={title[locale] ?? ''} onChange={event => updateTitle?.(locale, event.target.value.replace(/\n/g, ' '))} />}
          {updateSubtitle && <AutoTextarea className="paper-subtitle" aria-label={summary ? (locale === 'zh' ? '影集摘要' : 'Album summary') : (locale === 'zh' ? '副标题' : 'Subtitle')}
            placeholder={summary ? (locale === 'zh' ? '影集摘要' : 'Album summary') : (locale === 'zh' ? '副标题' : 'Subtitle')} value={subtitle?.[locale] ?? ''} onChange={event => updateSubtitle(locale, event.target.value)} />}
          {(mode === locale || (mode === 'split' && locale === 'zh')) && meta?.(locale)}
          {locale === 'en' && <TranslateButton visible={translationSource?.ready ?? true}
            text={translationSource?.zh ?? chinese.markdownText} translation={translationSource?.en ?? body.en} revision={translationSource?.revision}
            track={task => { translation.current = task; }}
            onResult={text => translationSource?.save ? translationSource.save(text) : updateBody('en', (english.frontmatter || chinese.frontmatter) + text)} />}
          </div>
          {source?.(locale) ?? <Suspense fallback={<div className="markdown-paper" />}><MarkdownEditor ref={editor => { if (editor) editors.current[locale] = editor; }} value={body[locale] ?? ''} english={locale === 'en'} video={album}
            pickMedia={insert => setPicker(() => insert)}
            onChange={text => updateBody(locale, text)} trackUpload={uploads.track} /></Suspense>}
        </div>)}
        </div>
      </div>
      {properties?.content}
    </div>
    {picker && <MediaPickerModal close={() => setPicker(undefined)} imagesOnly={!album} multiple trackUpload={uploads.track} select={picker} />}
    {publication.dialog}
  </section>;
}
