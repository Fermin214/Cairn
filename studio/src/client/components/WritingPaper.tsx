import { lazy, Suspense, useImperativeHandle, useLayoutEffect, useRef, useState } from 'react';
import type { ReactNode, Ref } from 'react';
import { ChevronLeft, PanelRight } from 'lucide-react';
import type { Locale, Theme } from '@cairn/shared';
import { splitMarkdown } from '@cairn/shared/markdown';
import type { Bilingual } from '../../contracts.ts';
import type { SaveStatus } from './useAutosave.ts';
import type { useWritingUploads } from './useWritingUploads.ts';
import { api } from '../api.ts';
import { useData, useStudio } from '../context.ts';
import { MediaPickerModal } from './MediaPickerModal.tsx';
import type { EditorHandle, MediaInsert } from './MarkdownEditor.tsx';
import { AutoTextarea, Button, LanguageSwitch, SaveConflict, SaveState, TranslateButton } from './ui.tsx';
import '../styles/writing.css';

import { editor, preloadMarkdownEditor } from './editor-loader.ts';

const LazyEditor = lazy(preloadMarkdownEditor);

export type PaperHandle = { addMedia(): void; locateMedia(id: string, locale: Locale): void };

export function WritingPaper({ label, back, save, previewPath, reload, status, body, updateBody, title, updateTitle, subtitle, updateSubtitle, meta, properties, onLanguage, initialLanguage = 'zh', uploads, composition, album = false, summary = false, conflict, overwrite, ref }: {
  label: string; back?: () => void; save(): Promise<boolean>; previewPath(): { path: string; draft?: boolean } | undefined;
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
  conflict: boolean;
  overwrite(): Promise<boolean>;
  ref?: Ref<PaperHandle>;
}) {
  const { bilingual, notify, refresh, switchHint } = useStudio();
  const appearance = useData<{ theme: Theme }>('/appearance');
  const [MarkdownEditor] = useState(() => editor?.MarkdownEditor ?? LazyEditor);
  const chinese = splitMarkdown(body.zh ?? '');
  const english = splitMarkdown(body.en ?? '');
  const selection = switchHint?.selection;
  const pickedBody = selection?.kind === 'about' || selection?.kind === 'projects'
    || (selection?.kind === 'articles' && selection.field === 'body');
  const pickedLanguage = bilingual || (pickedBody && (switchHint?.locale === 'zh' || english.markdownText.trim()))
    ? switchHint?.locale : undefined;
  const openingLanguage = pickedLanguage ?? (bilingual ? initialLanguage : 'zh');
  const [language, setLanguage] = useState<Locale | 'split'>(openingLanguage);
  const [active, setActive] = useState<Locale>(openingLanguage);
  const [picker, setPicker] = useState<MediaInsert>();
  const [previewing, setPreviewing] = useState(false);
  const busy = previewing;
  const mode = !bilingual && language === 'split' ? active : language;
  const chosen = mode === 'split' ? active : mode;
  const editors = useRef<Partial<Record<Locale, EditorHandle>>>({});
  const titleLabel = album ? '影集标题' : '文章标题';
  const video = title !== undefined;
  const choose = (locale: Locale | 'split') => {
    const selected = locale === 'split' ? chosen : locale;
    setActive(selected); setLanguage(locale); onLanguage?.(selected);
  };
  useLayoutEffect(() => {
    if (pickedLanguage) choose(pickedLanguage);
  }, [switchHint, pickedLanguage]);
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
      const target = previewPath();
      if (!target) throw new Error('先写一点内容再预览');
      const route = `/${bilingual && chosen === 'en' ? 'en/' : ''}${target.path}`;
      const { url } = await api<{ url: string }>('/preview', 'POST', { route, allowDraftRoute: target.draft ? route : undefined });
      tab.location.href = url;
      refresh();
    } catch (error) { tab.close(); notify((error as Error).message, true); }
    finally { setPreviewing(false); }
  }

  return <section className="writing" data-typography={appearance?.theme.typography} onCompositionStart={composition.onCompositionStart} onCompositionEnd={composition.onCompositionEnd} data-properties={properties?.open || undefined}>
    <header className="writing-top">
      <div className="writing-toolbar">
        <div className="writing-left">
          {back ? <Button className="text-button" onClick={back}><ChevronLeft size={16} aria-hidden="true" />{label}</Button> : <span className="writing-label">{label}</span>}
          {!conflict && <SaveState status={uploads.busy ? 'saving' : status} retry={() => void save()} />}
        </div>
        <div className="writing-right">
          <LanguageSwitch value={mode} split onChange={choose} />
          {properties && <Button className={properties.open ? '' : 'text-button'} aria-expanded={properties.open} onClick={properties.toggle}>
            <PanelRight size={17} aria-hidden="true" />属性</Button>}
          <Button className="text-button" disabled={busy} onClick={() => void preview()}>预览</Button>
        </div>
      </div>
      <SaveConflict conflict={conflict} reload={reload} overwrite={overwrite} />
    </header>
    <div className="writing-layout" inert={busy}>
      <div className={`writing-desk ${mode === 'split' ? 'writing-compare' : ''}`}>
        <div className="writing-book">
        {(bilingual ? ['zh', 'en'] as const : [chosen]).map(locale => <div className="writing-paper" key={locale} hidden={mode !== 'split' && locale !== mode}
          lang={locale} onFocus={() => { setActive(locale); onLanguage?.(locale); }}>
          <div className="paper-head">
          {mode === 'split' && <div className="compare-caption">{locale === 'zh' ? '中文' : 'English'}</div>}
          {title && <textarea className="paper-title" rows={1} aria-label={locale === 'zh' ? titleLabel : album ? 'Album title' : 'Article title'}
            placeholder={locale === 'zh' ? titleLabel : album ? 'Album title' : 'Article title'} value={title[locale] ?? ''} onChange={event => updateTitle?.(locale, event.target.value.replace(/\n/g, ' '))} />}
          {updateSubtitle && <AutoTextarea className="paper-subtitle" aria-label={summary ? (locale === 'zh' ? '影集摘要' : 'Album summary') : (locale === 'zh' ? '副标题' : 'Subtitle')}
            placeholder={summary ? (locale === 'zh' ? '影集摘要' : 'Album summary') : (locale === 'zh' ? '副标题' : 'Subtitle')} value={subtitle?.[locale] ?? ''} onChange={event => updateSubtitle(locale, event.target.value)} />}
          {(mode === locale || (mode === 'split' && locale === 'zh')) && meta?.(locale)}
          {locale === 'en' && <TranslateButton text={chinese.markdownText} translation={body.en}
            onResult={text => updateBody('en', (english.frontmatter || chinese.frontmatter) + text)} />}
          </div>
          {<Suspense fallback={<div className="markdown-paper" />}><MarkdownEditor ref={editor => { if (editor) editors.current[locale] = editor; }} value={body[locale] ?? ''} english={locale === 'en'} video={video}
            pickMedia={insert => setPicker(() => insert)}
            onChange={text => updateBody(locale, text)} trackUpload={uploads.track} /></Suspense>}
        </div>)}
        </div>
      </div>
      {properties?.content}
    </div>
    {picker && <MediaPickerModal close={() => setPicker(undefined)} imagesOnly={!video} multiple trackUpload={uploads.track} select={picker} />}
  </section>;
}
