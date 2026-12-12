import { useEffect, useMemo, useRef, useState } from 'react';
import { X } from 'lucide-react';
import type { Article, Locale } from '@cairn/shared';
import { readingMinutes, splitMarkdown } from '@cairn/shared/markdown';
import type { Entry, LocalSettings } from '../../contracts.ts';
import { api, getEntry, upload } from '../api.ts';
import { useData, useEntries, useStudio } from '../context.ts';
import { CategoryDialog, categoryOptions } from '../components/CategoryDialog.tsx';
import { DateField } from '../components/DateField.tsx';
import { DeleteButton, Publication, RowDelete } from '../components/EntryControls.tsx';
import { WritingPaper } from '../components/WritingPaper.tsx';
import { recoverNewEntries } from '../components/useAutosave.ts';
import { draftWritingFields, hasBody, savedSlug, SlugField, useWritingEntry, useWritingProperties, WritingCategories } from '../components/WritingControls.tsx';
import { DirectoryField } from '../components/DirectoryField.tsx';
import { CoverFrame } from '../components/CoverFrame.tsx';
import { Button, Files, Header, Language, Localized, Modal, newKey, optionalText, showText, Tabs, today } from '../components/ui.tsx';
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
  const { navigate, overview } = useStudio();
  const media = useEntries('media');
  const action = useEntryAction();
  const { entry, setEntry, updateBody, save, uploads, status, reload, saved, lastSaved, composition } = useWritingEntry<'articles'>(initial, prepareArticle);
  const properties = useWritingProperties('文章属性');
  const [manage, setManage] = useState(false);
  const [locale, setLocale] = useState<Locale>('zh');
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
    <Localized label="摘要" value={data.description} onChange={description => update({ description })} lines={3} />
    <CoverFrame label="文章封面" media={media} value={data.coverMediaId} onChange={coverMediaId => update({ coverMediaId })} trackUpload={uploads.track} />
    <SlugField collection="writing" value={data.slug} previous={lastSaved()?.data.slug} onChange={slug => update({ slug })} />
    {site.data.showReadTime && <small className="meta read-estimate">预计阅读 {minutes} 分钟（按字数自动估算）</small>}
    {saved && <div className="inspector-footer"><DeleteButton title={showText(data.title) || '未命名文章'} published={data.status === 'published'} disabled={action.busy} remove={async () => {
      if (await save()) void action.remove(entry, back);
    }} /></div>}
  </Language.Provider>;

  return <>
    <WritingPaper composition={composition} label={label} back={back} uploads={uploads} save={save} reload={reload} promote={{ kind: 'articles', key: entry.key }}
      previewPath={() => { const saved = lastSaved(); return saved && `writing/${saved.data.slug}/`; }} title={data.title} subtitle={data.subtitle} body={entry.body ?? {}}
      updateTitle={(locale, text) => setEntry(previous => ({ ...previous, data: { ...previous.data, title: { ...previous.data.title, [locale]: text } } }))}
      updateSubtitle={(locale, text) => setEntry(previous => ({ ...previous, data: { ...previous.data, subtitle: { ...previous.data.subtitle, [locale]: text } } }))}
      updateBody={updateBody} status={status} onLanguage={setLocale}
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

function ObsidianImport({ close, submit }: { close(): void; submit(files: File[], directory?: string): void }) {
  const settings = useData(() => api<LocalSettings>('/settings'));
  const [directory, setDirectory] = useState<string>();
  return <Modal title="导入文章" close={close}>
    {settings && (!settings.obsidianDirectory || directory !== undefined) && <DirectoryField label="Obsidian 仓库目录" value={directory} onChange={setDirectory} />}
    <div className="actions modal-actions">
      <Files label="导入" accept=".md" multiple={false} disabled={!settings} onFiles={files => { submit(files, directory); close(); }} />
    </div>
  </Modal>;
}

export function ArticlesView() {
  const articles = useEntries('articles');
  const site = useData(() => getEntry('site'));
  const { bilingual, refresh, notify, entryKey, overview, navigate } = useStudio();
  const [filter, setFilter] = useState(entryKey === ':missing' ? ':missing' : 'all');
  const [query, setQuery] = useState('');
  const search = useRef<HTMLInputElement>(null);
  const [manage, setManage] = useState(false);
  const [newDraft, setNewDraft] = useState<Entry<'articles'>>();
  const directory = overview?.contentDirectory;
  const recovered = useMemo(() => directory && articles ? recoverNewEntries<'articles'>(directory, 'articles', articles) : [], [directory, articles]);
  const allArticles = [...(articles ?? []), ...recovered];
  const entry = allArticles.find(item => encodeURIComponent(item.key) === entryKey)
    ?? (newDraft?.key === entryKey ? newDraft : undefined);
  useEffect(() => { if (entryKey === ':missing') setFilter(':missing'); }, [entryKey]);
  const [importDialog, setImportDialog] = useState(false);
  const [importing, setImporting] = useState(false);
  const [missing, setMissing] = useState<string[]>([]);
  const open = (value: Entry<'articles'>) => navigate(`articles/${encodeURIComponent(value.key)}`);

  async function importFiles(files: File[], directory?: string) {
    if (!files.some(file => /\.md$/i.test(file.name))) { notify('请选择 Markdown 文件', true); return; }
    setImporting(true);
    try {
      if (directory?.trim()) await api('/settings/obsidian', 'PUT', { obsidianDirectory: directory.trim() });
      const imported = await upload<{ entry: Entry<'articles'>; missing: string[] }[]>('/obsidian/import', files);
      setMissing(imported.flatMap(({ entry, missing }) => missing.map(file => `${showText(entry.data.title)}：${file}`)));
      refresh();
      notify(`已导入 ${imported.length} 篇文章`);
    } catch (error) { notify((error as Error).message, true); }
    finally { setImporting(false); }
  }

  const categories = site?.data.articleCategories ?? [];
  const options = categoryOptions(categories);
  const filters = [['all', '全部'], ...options, ...(bilingual && !!overview?.missingEnglish ? [[':missing', '待补英文']] as const : [])] as const;
  const activeFilter = filters.some(([id]) => id === filter) ? filter : 'all';
  const labels = new Map(options);
  if (entry && site && overview) {
    const initial = recovered.includes(entry) ? newArticle(entry.data.category, entry.key) : entry;
    return <ArticleEditor key={entry.key} initial={initial} site={site} articles={articles ?? []} />;
  }
  const term = query.trim().toLowerCase();
  const shown = allArticles.filter(({ data, body }) => (activeFilter === 'all' ||
    (activeFilter === ':missing' ? !data.title.en || !body?.en?.trim() : data.category === activeFilter)) &&
    (!term || [data.title, data.subtitle, data.description].some(value =>
      Object.values(value ?? {}).some(text => text.toLowerCase().includes(term))))).sort((a, b) => b.data.date.localeCompare(a.data.date));
  return <section onDragOver={event => { if (event.dataTransfer.types.includes('Files')) event.preventDefault(); }} onDrop={event => {
    if (!event.dataTransfer.files.length) return;
    event.preventDefault();
    if (!importing) void importFiles([...event.dataTransfer.files]);
  }}>
    <Header title={overview?.sections?.writing?.label?.zh ?? '文章'} actions={<>
      <Button disabled={importing} onClick={() => setImportDialog(true)}>{importing ? '正在导入' : '导入'}</Button>
      <Button disabled={!site || !articles} onClick={() => setManage(true)}>管理分类</Button>
      <Button primary disabled={!site} onClick={() => { const draft = newArticle(categories[0].id); setNewDraft(draft); open(draft); }}>写新文章</Button>
    </>} />
    <div className="split list-bar article-list-bar"><Tabs items={filters} value={activeFilter} onChange={setFilter} label="按文章分类筛选" />
      <div className="actions article-list-tools"><search className="article-search">
        <input ref={search} type="search" name="q" aria-label="搜索文章" placeholder="搜索文章" value={query} onChange={event => setQuery(event.target.value)} />
        {query && <Button className="icon-button text-button" aria-label="清空搜索" title="清空搜索" onClick={() => { setQuery(''); search.current?.focus(); }}><X size={16} /></Button>}
      </search>{articles && <span className="meta">{shown.length} 篇</span>}</div></div>
    {missing.length > 0 && <div className="paper-section missing-list"><div className="split"><h2>导入时缺少的图片</h2>
      <Button className="text-button" onClick={() => setMissing([])}>关闭明细</Button></div><ul>{missing.map((file, index) => <li key={index}>{file}</li>)}</ul></div>}
    <ul className="rows content-rows">{shown.map(item => <li key={item.key} className="row-with-delete">
      <button className="content-row split" type="button" onClick={() => open(item)}>
        <span><strong>{showText(item.data.title) || '未命名文章'}</strong><span className="meta row-summary">{showText(item.data.description)}</span></span>
        <span className="row-meta"><span className="row-category">{labels.get(item.data.category)}</span><span>{item.data.date}</span><Publication status={item.data.status} /></span>
      </button><RowDelete entry={item} title={showText(item.data.title) || '未命名文章'} /></li>)}</ul>
    {articles && !shown.length && <p className="empty">没有匹配的文章</p>}
    {importDialog && <ObsidianImport close={() => setImportDialog(false)} submit={(files, directory) => void importFiles(files, directory)} />}
    {manage && site && articles && <CategoryDialog initial={site} field="articleCategories" entries={articles} close={() => setManage(false)} />}
  </section>;
}
