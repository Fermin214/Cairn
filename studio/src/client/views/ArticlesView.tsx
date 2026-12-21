import { useEffect, useRef, useState } from 'react';
import { X } from 'lucide-react';
import type { Article, Locale } from '@cairn/shared';
import { bundleMediaPath, mediaReferenceFile, readingMinutes, splitMarkdown } from '@cairn/shared/markdown';
import type { Entry } from '../../contracts.ts';
import { entryPath, api, saveEntry } from '../api.ts';
import { upsertEntityCache, useData, useEntries, useStudio } from '../context.ts';
import { CategoryDialog, categoryOptions } from '../components/CategoryDialog.tsx';
import { DateField } from '../components/DateField.tsx';
import { DeleteButton, DraftCheck, Publication, RowDelete, RowDraft } from '../components/EntryControls.tsx';
import { WritingPaper } from '../components/WritingPaper.tsx';
import { draftWritingFields, hasBody, savedSlug, SlugField, useWritingEntry, useWritingProperties, WritingCategories } from '../components/WritingControls.tsx';
import { droppedNotes, useObsidianImport } from '../components/ObsidianImport.tsx';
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
    && !hasBody(body) && !data.cover && !data.slug.trim()) return;
  const name = (data.title.en || data.title.zh || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 54).replace(/-$/, '');
  const slug = previous.saved ? previous.key : savedSlug(data.slug, '', `${name || `article-${data.date}`}-${entry.key.split('-').at(-1)}`);
  return { ...entry, data: { ...data, ...draftWritingFields(entry), slug, description: optionalText(data.description) ?? {} } };
}

function ArticleEditor({ initial, site, articles, onFirstSave }: {
  initial: Entry<'articles'>; site: Entry<'site'>; articles: Entry<'articles'>[]; onFirstSave(entry: Entry<'articles'>): void;
}) {
  const { navigate, overview, switchHint, clearSwitchHint } = useStudio();
  const media = useEntries('media');
  const action = useEntryAction();
  const properties = useWritingProperties('文章属性');
  const [manage, setManage] = useState(false);
  const [initialLanguage] = useState<Locale>(() => switchHint?.locale ?? 'zh');
  const [locale, setLocale] = useState<Locale>(initialLanguage);
  const { entry, setEntry, updateBody, save, rename, uploads, status, reload, saved, lastSaved, composition, conflict, overwrite, discard, pulse } = useWritingEntry<'articles'>(initial, locale, prepareArticle, onFirstSave);
  useEffect(() => {
    if (!switchHint) return;
    const fieldName = switchHint.selection?.kind === 'articles' ? switchHint.selection.field : undefined;
    if (fieldName === 'description' && !properties.open) properties.toggle();
    if (fieldName) {
      requestAnimationFrame(() => {
        const paper = `.writing-paper[lang="${switchHint.locale ?? locale}"]`;
        if (fieldName === 'body') document.querySelector(`${paper} .paper-head`)?.scrollIntoView({ block: 'end' });
        else document.querySelector<HTMLElement>(fieldName === 'description' ? '.inspector textarea, .property-sheet textarea' : `${paper} .paper-${fieldName}`)?.focus();
      });
    }
    clearSwitchHint();
  }, [switchHint, clearSwitchHint]);
  const categories = site.data.articleCategories;
  const data = entry.data;
  const label = overview?.sections?.writing?.label?.zh ?? '文章';
  const update = (value: Partial<Article>) => setEntry(previous => ({ ...previous, data: { ...previous.data, ...value } }));
  const manageCategories = async () => { if (await save()) setManage(true); };
  const back = () => navigate('articles');
  const otherLocale = locale === 'zh' ? 'en' : 'zh';
  const markdown = splitMarkdown(entry.body?.[locale] ?? '').markdownText;
  const minutes = markdown.trim() ? readingMinutes(markdown, locale) : readingMinutes(splitMarkdown(entry.body?.[otherLocale] ?? '').markdownText, otherLocale);

  const inspector = <Language.Provider value={locale}>
    <DraftCheck value={data.status} onChange={status => update({ status })} />
    <Localized label="摘要" value={data.description} onChange={description => update({ description })} lines={1} />
    <CoverFrame label="文章封面" ratio="auto" byFile media={media} value={data.cover ? mediaReferenceFile(data.cover) : undefined}
      onChange={file => update({ cover: file ? bundleMediaPath(file) : undefined })} trackUpload={uploads.track} />
    <SlugField collection="writing" value={data.slug} previous={lastSaved()?.data.slug} onChange={slug => update({ slug })} rename={rename} />
    {site.data.showReadTime && <small className="meta read-estimate">预计阅读 {minutes} 分钟（按字数自动估算）</small>}
    {saved && <div className="inspector-footer"><DeleteButton title={showText(data.title) || '未命名文章'} published={data.status === 'published'} disabled={action.busy}
      remove={(onReferenced, unlink) => action.remove(lastSaved()!, () => { discard(); back(); }, onReferenced, unlink)} /></div>}
  </Language.Provider>;

  return <>
    <WritingPaper composition={composition} label={label} back={back} uploads={uploads} save={save} reload={reload} conflict={conflict} overwrite={overwrite}
      initialLanguage={initialLanguage} previewPath={() => { const saved = lastSaved(); return saved && { path: `writing/${saved.data.slug}/`, draft: saved.data.status === 'draft' }; }} title={data.title} subtitle={data.subtitle} body={entry.body ?? {}}
      updateTitle={(locale, text) => setEntry(previous => ({ ...previous, data: { ...previous.data, title: { ...previous.data.title, [locale]: text } } }))}
      updateSubtitle={(locale, text) => setEntry(previous => ({ ...previous, data: { ...previous.data, subtitle: { ...previous.data.subtitle, [locale]: text } } }))}
      updateBody={updateBody} status={status} pulse={pulse} onLanguage={setLocale}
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
  const draftMountKey = useRef<string>(undefined);
  const allArticles = articles ?? [];
  const decodedKey = entryKey ? decodeURIComponent(entryKey) : '';
  const isNewDraft = newDraft && (newDraft.key === decodedKey || draftMountKey.current === decodedKey);
  const entry = allArticles.find(item => item.key === decodedKey || (decodedKey && item.data.slug === decodedKey))
    ?? (isNewDraft ? newDraft : undefined);
  useEffect(() => { if (!isNewDraft) setNewDraft(undefined); }, [entryKey]);
  useEffect(() => { if (entryKey === ':missing') setFilter(':missing'); }, [entryKey]);
  const [selected, setSelected] = useState<string[]>([]);
  const [batchCategory, setBatchCategory] = useState('');
  const [batchBusy, setBatchBusy] = useState(false);
  const open = (value: Entry<'articles'>) => navigate(`articles/${encodeURIComponent(value.key)}`);
  const categories = site?.data.articleCategories ?? [];
  const migration = useObsidianImport(categories, () => { setFilter('all'); setQuery(''); setSelected([]); }, id => navigate(`articles/${encodeURIComponent(id)}`));
  const options = categoryOptions(categories);
  const filters = [['all', '全部'], ...options, ...(bilingual && !!overview?.missingEnglish ? [[':missing', '待补英文']] as const : [])] as const;
  const activeFilter = filters.some(([id]) => id === filter) ? filter : 'all';
  const labels = new Map(options);
  if (entry && site && overview) {
    const initial = entry;
    return <ArticleEditor key={isNewDraft ? draftMountKey.current : entry.key} initial={initial} site={site} articles={articles ?? []} onFirstSave={setNewDraft} />;
  }
  const term = query.trim().toLowerCase();
  const shown = allArticles.filter(({ data, body }) => (activeFilter === 'all' ||
    (activeFilter === ':missing' ? !data.title.en || !body?.en?.trim() : data.category === activeFilter)) &&
    (!term || [data.title, data.subtitle, data.description, body].some(value =>
      Object.values(value ?? {}).some(text => text.toLowerCase().includes(term))))).sort((a, b) => b.data.date.localeCompare(a.data.date));
  const checked = shown.filter(item => selected.includes(item.key));
  async function applyBatch(status?: Article['status']) {
    setBatchBusy(true);
    try {
      if (status) {
        for (const item of checked) if (item.data.status !== status) {
          const saved = await saveEntry<'articles'>({ ...item, data: { ...item.data, status }, baseRevision: item.revision });
          upsertEntityCache(overview!.workspaceId, 'articles', saved, notify);
        }
      } else await api('/articles/categories', 'POST', { ids: checked.map(item => item.key), category: batchCategory });
      setSelected([]);
    } catch (error) { notify((error as Error).message, true); }
    finally { refresh(status ? 'overview' : 'articles'); setBatchBusy(false); }
  }
  return <section onDragOver={event => { if (event.dataTransfer.types.includes('Files')) event.preventDefault(); }} onDrop={event => {
    if (!event.dataTransfer.files.length) return;
    event.preventDefault();
    if (!migration.busy) void droppedNotes(event).then(migration.start).catch(error => notify(error.message, true));
  }}>
    <Header title={overview?.sections?.writing?.label?.zh ?? '文章'} actions={<>
      {migration.tools}
      <Button disabled={!site || !articles} onClick={() => setManage(true)}>管理分类</Button>
      <Button primary disabled={!site} onClick={() => {
        const draft = newArticle(categories[0].id);
        draftMountKey.current = draft.key;
        setNewDraft(draft); open(draft);
      }}>写新文章</Button>
    </>} />
    <div className="split list-bar article-list-bar"><Tabs items={filters} value={activeFilter} onChange={setFilter} label="按文章分类筛选" />
      <div className="actions article-list-tools"><search className="article-search">
        <input ref={search} type="search" name="q" aria-label="搜索文章" placeholder="搜索文章" value={query} onChange={event => setQuery(event.target.value)} />
        {query && <Button className="icon-button text-button" aria-label="清空搜索" title="清空搜索" onClick={() => { setQuery(''); search.current?.focus(); }}><X size={16} /></Button>}
      </search>{articles && <span className="meta">{shown.length} 篇</span>}</div></div>
    {shown.length > 0 && <div className="actions batch-articles">
      <Check label="全选" disabled={batchBusy} value={shown.length === checked.length} onChange={all => setSelected(all ? shown.map(item => item.key) : [])} />
      {checked.length > 0 && <>
        <Button disabled={batchBusy} onClick={() => void applyBatch('draft')}>标为草稿</Button>
        <Button disabled={batchBusy} onClick={() => void applyBatch('published')}>取消草稿</Button>
        <Select label="批量分类" hideLabel options={[[ '', '修改分类'], ...options]} value={batchCategory} onChange={setBatchCategory} />
        <Button disabled={batchBusy || !batchCategory} onClick={() => void applyBatch()}>应用分类</Button>
      </>}
    </div>}
    <ul className="rows content-rows">{shown.map(item => <li key={item.key} className="row-with-delete">
      <Check hideLabel label={`选择 ${showText(item.data.title) || '未命名文章'}`} disabled={batchBusy} value={selected.includes(item.key)} onChange={checked => setSelected(current => checked ? [...current, item.key] : current.filter(key => key !== item.key))} />
      <button className="content-row split" type="button" onClick={() => open(item)}>
        <span><strong>{showText(item.data.title) || '未命名文章'}<Publication status={item.data.status} /></strong><span className="meta row-summary">{showText(item.data.description)}</span></span>
        <span className="row-meta"><span className="row-category">{labels.get(item.data.category)}</span><span>{item.data.date}</span></span>
      </button><div className="actions row-actions"><RowDraft entry={item} disabled={batchBusy} /><RowDelete entry={item} title={showText(item.data.title) || '未命名文章'} /></div></li>)}</ul>
    {!!articles?.length && !shown.length && <p className="empty">没有匹配的文章</p>}
    {migration.dialogs}
    {manage && site && articles && <CategoryDialog initial={site} field="articleCategories" entries={articles} close={() => setManage(false)} />}
  </section>;
}
