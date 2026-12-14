import { useEffect, useMemo, useRef, useState } from 'react';
import { X } from 'lucide-react';
import type { Article, Locale } from '@cairn/shared';
import { readingMinutes, splitMarkdown } from '@cairn/shared/markdown';
import type { Entry } from '../../contracts.ts';
import { entryPath, api } from '../api.ts';
import { useData, useEntries, useStudio } from '../context.ts';
import { CategoryDialog, categoryOptions } from '../components/CategoryDialog.tsx';
import { DateField } from '../components/DateField.tsx';
import { DeleteButton, Publication, RowDelete } from '../components/EntryControls.tsx';
import { WritingPaper } from '../components/WritingPaper.tsx';
import { recoverNewEntries } from '../components/useAutosave.ts';
import { draftWritingFields, hasBody, savedSlug, SlugField, useWritingEntry, useWritingProperties, WritingCategories } from '../components/WritingControls.tsx';
import { droppedNotes, useObsidianImport } from '../components/ObsidianImport.tsx';
import { SharedBody, useWritingSources, WritingSourceControls } from '../components/WritingSource.tsx';
import { usePublication } from '../components/usePublication.tsx';
import { CoverFrame } from '../components/CoverFrame.tsx';
import { Button, Check, Header, Language, Localized, newKey, optionalText, Select, showText, Tabs, today } from '../components/ui.tsx';
import { useEntryAction } from '../components/useEntryAction.ts';

function newArticle(category: string, key = newKey('article')): Entry<'articles'> {
  return { kind: 'articles', key, saved: false, body: {},
    data: { id: key, slug: '', title: {}, description: {}, date: today(), category, status: 'draft' } };
}

function prepareArticle(entry: Entry<'articles'>, previous: Entry<'articles'>): Entry<'articles'> | undefined {
  const { data, body } = entry;
  if (!entry.saved && !optionalText(data.title) && !optionalText(data.subtitle) && !optionalText(data.description)
    && !hasBody(body) && !data.coverMediaId && !data.slug.trim()) return;
  const name = (data.title.en || data.title.zh || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 54).replace(/-$/, '');
  const slug = savedSlug(data.slug, previous.data.slug, `${name || `article-${data.date}`}-${entry.key.split('-').at(-1)}`);
  const { body: savedBody, ...fields } = draftWritingFields(entry, previous);
  return { ...entry, body: savedBody, data: { ...data, ...fields, slug, description: optionalText(data.description) ?? {} } };
}

function ArticleEditor({ initial, site, articles }: {
  initial: Entry<'articles'>; site: Entry<'site'>; articles: Entry<'articles'>[];
}) {
  const { navigate, overview, switchHint, clearSwitchHint } = useStudio();
  const media = useEntries('media');
  const action = useEntryAction();
  const { entry, setEntry, updateBody, save: saveEntry, uploads, status, reload, saved, lastSaved, composition } = useWritingEntry<'articles'>(initial, (draft, previous): Entry<'articles'> | undefined => {
    const next = prepareArticle(draft, previous);
    if (!next?.body) return next;
    const body = { ...next.body };
    for (const language of ['zh', 'en'] as const) {
      if (sources.sources[language]?.mode === 'shared' || body[language] === previous.body?.[language]) delete body[language];
    }
    return { ...next, body };
  });
  const sources = useWritingSources(initial.key, saved, reload, initial.saved);
  const save = async () => await sources.flush() && await saveEntry();
  const properties = useWritingProperties('文章属性');
  const [manage, setManage] = useState(false);
  const [initialLanguage] = useState<Locale>(() => (switchHint?.selection?.locale === 'en' || switchHint?.locale === 'en') ? 'en' : 'zh');
  const [locale, setLocale] = useState<Locale>(initialLanguage);
  useEffect(() => {
    if (!switchHint) return;
    const fieldName = switchHint.selection?.kind === 'articles' ? String(switchHint.selection.field ?? '') : '';
    if (fieldName === 'description' && !properties.open) properties.toggle();
    if (fieldName === 'title' || fieldName === 'subtitle' || fieldName === 'description') {
      requestAnimationFrame(() => {
        const selector = fieldName === 'description' ? `.inspector textarea, .inspector input` : `.writing-paper[lang="${locale}"] ${fieldName === 'subtitle' ? '.paper-subtitle' : '.paper-title'}`;
        document.querySelector<HTMLElement>(selector)?.focus();
      });
    }
    clearSwitchHint();
  }, [switchHint, clearSwitchHint]);
  const categories = site.data.articleCategories;
  const data = entry.data;
  const englishSource = sources.sources.en;
  const chineseSource = sources.sources.zh;
  const label = overview?.sections?.writing?.label?.zh ?? '文章';
  const update = (value: Partial<Article>) => setEntry(previous => ({ ...previous, data: { ...previous.data, ...value } }));
  const manageCategories = async () => { if (await save()) setManage(true); };
  const back = () => navigate('articles');
  const otherLocale = locale === 'zh' ? 'en' : 'zh';
  const markdown = splitMarkdown(entry.body?.[locale] ?? '').markdownText;
  const minutes = markdown.trim() ? readingMinutes(markdown, locale) : readingMinutes(splitMarkdown(entry.body?.[otherLocale] ?? '').markdownText, otherLocale);

  const inspector = <Language.Provider value={locale}>
    <Localized label="摘要" value={data.description} onChange={description => update({ description })} lines={1} />
    <CoverFrame label="文章封面" media={media} value={data.coverMediaId} onChange={coverMediaId => update({ coverMediaId })} trackUpload={uploads.track} />
    <SlugField collection="writing" value={data.slug} previous={lastSaved()?.data.slug} onChange={slug => update({ slug })} />
    {saved && sources.sources[locale] !== undefined && <WritingSourceControls state={sources} locale={locale} slug={data.slug} save={saveEntry} />}
    {site.data.showReadTime && <small className="meta read-estimate">预计阅读 {minutes} 分钟（按字数自动估算）</small>}
    {saved && <div className="inspector-footer"><DeleteButton title={showText(data.title) || '未命名文章'} published={data.status === 'published'} disabled={action.busy} remove={async () => {
      if (await save()) void action.remove(entry, back);
    }} /></div>}
  </Language.Provider>;

  return <>
    <WritingPaper composition={composition} label={label} back={back} uploads={uploads} save={save} reload={reload} promote={{ kind: 'articles', key: entry.key }}
      initialLanguage={initialLanguage} previewPath={() => { const saved = lastSaved(); return saved && `writing/${saved.data.slug}/`; }} title={data.title} subtitle={data.subtitle} body={entry.body ?? {}}
      updateTitle={(locale, text) => setEntry(previous => ({ ...previous, data: { ...previous.data, title: { ...previous.data.title, [locale]: text } } }))}
      updateSubtitle={(locale, text) => setEntry(previous => ({ ...previous, data: { ...previous.data, subtitle: { ...previous.data.subtitle, [locale]: text } } }))}
      updateBody={updateBody} source={language => sources.sources[language] === undefined
        ? <p className={sources.error ? 'field-error' : 'meta'} role="status">{sources.error || '正在读取正文…'}</p>
        : sources.sources[language]?.mode === 'shared' ? <SharedBody state={sources} locale={language} /> : undefined}
      translationSource={{
        zh: chineseSource?.mode === 'shared' ? sources.draft.zh?.text ?? chineseSource.body : undefined,
        en: englishSource?.mode === 'shared' ? sources.draft.en?.text ?? englishSource.body : undefined,
        revision: englishSource?.revision,
        ready: englishSource !== undefined && chineseSource !== undefined && !englishSource?.error && !chineseSource?.error,
        save: englishSource?.mode === 'shared' ? sources.translate : undefined,
      }}
      status={sources.error ? 'error' : sources.saving ? 'saving' : sources.draft.zh || sources.draft.en ? 'pending' : status} onLanguage={setLocale}
      meta={language => <WritingCategories locale={language} categories={categories} value={data.category} onChange={category => update({ category })} manage={() => void manageCategories()}>
        <DateField label="发布日期" value={data.date} onChange={date => update({ date })} />
      </WritingCategories>} properties={properties.panel(inspector)} />
    {manage && <CategoryDialog initial={site} field="articleCategories" entries={articles} close={() => setManage(false)}
      onSaved={(next, moves) => {
        const target = moves[data.category];
        if (target && lastSaved()) void reload();
        else if (target || !next.data.articleCategories.some(category => category.id === data.category)) update({ category: target ?? next.data.articleCategories[0].id });
      }} />}
  </>;
}

export function ArticlesView() {
  const articles = useEntries('articles');
  const site = useData<Entry<'site'>>(entryPath('site'));
  const { bilingual, refresh, notify, entryKey, overview, navigate } = useStudio();
  const [filter, setFilter] = useState(entryKey === ':missing' ? ':missing' : 'all');
  const [query, setQuery] = useState('');
  const search = useRef<HTMLInputElement>(null);
  const [manage, setManage] = useState(false);
  const [newDraft, setNewDraft] = useState<Entry<'articles'>>();
  const directory = overview?.contentDirectory;
  const recovered = useMemo(() => directory && articles ? recoverNewEntries<'articles'>(directory, 'articles', articles) : [], [directory, articles]);
  const allArticles = [...(articles ?? []), ...recovered];
  const decodedKey = entryKey ? decodeURIComponent(entryKey) : '';
  const entry = allArticles.find(item => encodeURIComponent(item.key) === entryKey || (decodedKey && item.data.slug === decodedKey))
    ?? (newDraft?.key === entryKey ? newDraft : undefined);
  useEffect(() => { if (entryKey === ':missing') setFilter(':missing'); }, [entryKey]);
  const [imported, setImported] = useState<string[]>([]);
  const [selected, setSelected] = useState<string[]>([]);
  const [batchCategory, setBatchCategory] = useState('');
  const open = (value: Entry<'articles'>) => navigate(`articles/${encodeURIComponent(value.key)}`);
  const categories = site?.data.articleCategories ?? [];
  const migration = useObsidianImport(categories, ids => { setImported(ids); setSelected(ids); setFilter(':imported'); }, id => navigate(`articles/${encodeURIComponent(id)}`));
  const publication = usePublication({ articles: selected });
  const options = categoryOptions(categories);
  const filters = [['all', '全部'], ...options, ...(imported.length ? [[':imported', '本次导入']] as const : []), ...(bilingual && !!overview?.missingEnglish ? [[':missing', '待补英文']] as const : [])] as const;
  const activeFilter = filters.some(([id]) => id === filter) ? filter : 'all';
  const labels = new Map(options);
  if (entry && site && overview) {
    const initial = recovered.includes(entry) ? newArticle(entry.data.category, entry.key) : entry;
    return <ArticleEditor key={entry.key} initial={initial} site={site} articles={articles ?? []} />;
  }
  const term = query.trim().toLowerCase();
  const shown = allArticles.filter(({ data, body }) => (activeFilter === 'all' ||
    (activeFilter === ':imported' ? imported.includes(data.id) : activeFilter === ':missing' ? !data.title.en || !body?.en?.trim() : data.category === activeFilter)) &&
    (!term || [data.title, data.subtitle, data.description].some(value =>
      Object.values(value ?? {}).some(text => text.toLowerCase().includes(term))))).sort((a, b) => b.data.date.localeCompare(a.data.date));
  return <section onDragOver={event => { if (event.dataTransfer.types.includes('Files')) event.preventDefault(); }} onDrop={event => {
    if (!event.dataTransfer.files.length) return;
    event.preventDefault();
    if (!migration.busy) void droppedNotes(event).then(migration.start).catch(error => notify(error.message, true));
  }}>
    <Header title={overview?.sections?.writing?.label?.zh ?? '文章'} actions={<>
      {migration.tools}
      <Button disabled={!site || !articles} onClick={() => setManage(true)}>管理分类</Button>
      <Button primary disabled={!site} onClick={() => { const draft = newArticle(categories[0].id); setNewDraft(draft); open(draft); }}>写新文章</Button>
    </>} />
    <div className="split list-bar article-list-bar"><Tabs items={filters} value={activeFilter} onChange={setFilter} label="按文章分类筛选" />
      <div className="actions article-list-tools"><search className="article-search">
        <input ref={search} type="search" name="q" aria-label="搜索文章" placeholder="搜索文章" value={query} onChange={event => setQuery(event.target.value)} />
        {query && <Button className="icon-button text-button" aria-label="清空搜索" title="清空搜索" onClick={() => { setQuery(''); search.current?.focus(); }}><X size={16} /></Button>}
      </search>{articles && <span className="meta">{shown.length} 篇</span>}</div></div>
    {activeFilter === ':imported' && <div className="actions batch-articles">
      <Check label="全选" value={shown.length > 0 && shown.every(item => selected.includes(item.key))} onChange={checked => setSelected(checked ? shown.map(item => item.key) : [])} />
      <Select label="批量分类" hideLabel options={[[ '', '迁入分类'], ...options]} value={batchCategory} onChange={setBatchCategory} />
      <Button disabled={!selected.length || !batchCategory} onClick={async () => {
        try { await api('/articles/categories', 'POST', { ids: selected, category: batchCategory }); refresh(); } catch (error) { notify((error as Error).message, true); }
      }}>应用分类</Button>
      <Button disabled={!selected.length || publication.busy} onClick={() => void publication.prepare()}>发布选中的 {selected.length} 篇</Button>
    </div>}
    <ul className="rows content-rows">{shown.map(item => <li key={item.key} className="row-with-delete">
      {activeFilter === ':imported' && <Check hideLabel label={`选择 ${showText(item.data.title)}`} value={selected.includes(item.key)} onChange={checked => setSelected(current => checked ? [...current, item.key] : current.filter(key => key !== item.key))} />}
      <button className="content-row split" type="button" onClick={() => open(item)}>
        <span><strong>{showText(item.data.title) || '未命名文章'}</strong><span className="meta row-summary">{showText(item.data.description)}</span></span>
        <span className="row-meta"><span className="row-category">{labels.get(item.data.category)}</span><span>{item.data.date}</span><Publication status={item.data.status} /></span>
      </button><RowDelete entry={item} title={showText(item.data.title) || '未命名文章'} /></li>)}</ul>
    {articles && !shown.length && <p className="empty">没有匹配的文章</p>}
    {migration.dialogs}{publication.dialog}
    {manage && site && articles && <CategoryDialog initial={site} field="articleCategories" entries={articles} close={() => setManage(false)} />}
  </section>;
}
