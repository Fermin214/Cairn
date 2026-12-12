import { useEffect, useRef, useState } from 'react';
import type { Locale } from '@cairn/shared';
import type { LocalSettings, WritingSource } from '../../contracts.ts';
import { api, importSingleMedia } from '../api.ts';
import { useNavigationGuard, useStudio } from '../context.ts';
import { Button, Files, Modal, SaveState, Select, TextField } from './ui.tsx';

type Draft = { text: string; revision: string; overwrite?: boolean };
const languages = ['zh', 'en'] as const;

export function useWritingSources(id: string, saved: boolean, afterChange: () => Promise<void>, initiallySaved: boolean) {
  const { overview, notify, refresh } = useStudio();
  const [sources, setSources] = useState<Partial<Record<Locale, WritingSource | null>>>(initiallySaved ? {} : { zh: null, en: null });
  const sourcesRef = useRef(sources);
  const [draft, setDraft] = useState<Partial<Record<Locale, Draft>>>({});
  const drafts = useRef(draft);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const queued = useRef<Promise<boolean>>(undefined);
  const composing = useRef(false);
  const storage = (locale: Locale) => `cairn:shared:${overview?.contentDirectory}:${id}:${locale}`;
  const path = (locale: Locale) => `/writing/${encodeURIComponent(id)}/${locale}`;
  const apply = (locale: Locale, source: WritingSource | null) => {
    sourcesRef.current = { ...sourcesRef.current, [locale]: source };
    setSources(sourcesRef.current);
  };
  const set = (locale: Locale, value?: Draft) => {
    drafts.current = { ...drafts.current, [locale]: value };
    setDraft(drafts.current);
    try {
      if (value) localStorage.setItem(storage(locale), JSON.stringify(value));
      else localStorage.removeItem(storage(locale));
    } catch {}
  };
  useEffect(() => {
    if (!saved) return;
    let active = true;
    for (const locale of languages) {
      try { const value = localStorage.getItem(storage(locale)); if (value) set(locale, JSON.parse(value) as Draft); } catch {}
    }
    const load = async () => {
      if (queued.current || composing.current) return;
      for (const locale of languages) {
        try {
          const source = await api<WritingSource | null>(path(locale));
          if (!active || queued.current) return;
          apply(locale, source);
          if (source?.mode === 'shared' && source.sourceChanged && !source.projectionError && !drafts.current[locale] && !source.cairnChanged) {
            apply(locale, await api<WritingSource>(path(locale), 'POST', { action: 'pull', revision: source.revision }));
            refresh();
          }
        } catch (failure) { if (active) setError((failure as Error).message); }
      }
    };
    void load();
    const timer = setInterval(() => { if (document.visibilityState === 'visible') void load(); }, 1800);
    addEventListener('focus', load);
    return () => { active = false; clearInterval(timer); removeEventListener('focus', load); };
  }, [saved, id]);

  const change = (locale: Locale, text: string) => {
    const prior = drafts.current[locale];
    const revision = prior?.revision ?? sourcesRef.current[locale]?.revision;
    if (revision) set(locale, { ...prior, text, revision });
  };
  function flush(): Promise<boolean> {
    if (queued.current) return queued.current;
    if (composing.current) return Promise.resolve(false);
    if (languages.every(locale => !drafts.current[locale])) return Promise.resolve(true);
    const task = async () => {
      setSaving(true);
      try {
        let locale: Locale | undefined;
        while ((locale = languages.find(language => drafts.current[language]))) {
          const value = drafts.current[locale]!;
          const next = await api<WritingSource>(path(locale), 'POST', { action: 'save', body: value.text, revision: value.revision, resolution: value.overwrite ? 'cairn' : undefined });
          apply(locale, next);
          if (drafts.current[locale] === value) set(locale);
          else if (drafts.current[locale] && next.revision) set(locale, { text: drafts.current[locale]!.text, revision: next.revision });
        }
        setError(''); refresh(); return true;
      } catch (failure) { setError((failure as Error).message); return false; }
      finally { setSaving(false); }
    };
    queued.current = task().finally(() => { queued.current = undefined; });
    return queued.current;
  }
  useNavigationGuard(leaving => leaving && error ? Promise.resolve(true) : flush());
  useEffect(() => {
    if (!languages.some(locale => draft[locale])) return;
    const timer = setTimeout(() => void flush(), 650);
    return () => clearTimeout(timer);
  }, [draft]);

  const compose = (active: boolean) => { composing.current = active; if (!active) setDraft({ ...drafts.current }); };
  return {
    flush, sources, draft, change, compose, saving, error,
    async translate(text: string) { change('en', text); await flush(); },
    compare: (locale: Locale, sourcePath: string) => api<WritingSource>(path(locale), 'POST', { action: 'compare', path: sourcePath }),
    async act(locale: Locale, action: string, options = {}) {
      try {
        if (action !== 'bind' && action !== 'save' && action !== 'pull' && action !== 'rename' && !await flush()) return false;
        apply(locale, await api<WritingSource | null>(path(locale), 'POST', { action, ...options }));
        if (action === 'pull') set(locale);
        setError('');
        await afterChange();
        return true;
      } catch (failure) { notify((failure as Error).message, true); return false; }
    },
    rebase(locale: Locale) {
      const revision = sourcesRef.current[locale]?.revision;
      const value = drafts.current[locale];
      if (value && revision) set(locale, { ...value, revision, overwrite: true });
    },
  };
}

type Sources = ReturnType<typeof useWritingSources>;
export function SharedBody({ state, locale }: { state: Sources; locale: Locale }) {
  const { notify } = useStudio();
  const input = useRef<HTMLTextAreaElement>(null);
  const source = state.sources[locale];
  const draft = state.draft[locale];
  if (source?.mode !== 'shared') return null;
  const conflict = !!draft && !!source.revision && draft.revision !== source.revision;
  const text = draft?.text ?? source.body ?? source.original;
  return <div className="shared-body form-stack">
    <div className="split"><span className="meta">{source.path}</span>{!conflict && <SaveState status={state.saving ? 'saving' : state.error ? 'error' : draft ? 'pending' : 'saved'} retry={() => void state.flush()} />}</div>
    {source.error && <p role="alert" className="field-error">{source.error}</p>}
    {!!source.issues?.length && <ul className="rows field-error">{source.issues.map((issue, index) => <li key={index}>{issue}</li>)}</ul>}
    {source.renamed && <Button className="align-start" onClick={() => void state.act(locale, 'rename')}>重新关联到 {source.renamed}</Button>}
    {conflict && <details className="publication-diff" open><summary>共享稿在另一端修改</summary>
      <div className="columns"><div><span className="meta">Obsidian</span><pre>{source.body?.trimStart()}</pre></div>
        <div><span className="meta">Cairn</span><pre>{draft.text}</pre></div></div>
      {!!source.attachmentChanges?.length && <p className="meta">附件变化　{source.attachmentChanges.join('、')}</p>}
      <div className="actions"><Button onClick={() => void state.act(locale, 'pull', { revision: source.revision, resolution: 'source', body: draft.text })}>载入另一端正文</Button>
        <Button onClick={() => state.rebase(locale)}>保留我的编辑并保存</Button></div>
    </details>}
    <textarea ref={input} aria-label={locale === 'zh' ? '共享稿正文' : 'Shared Markdown'} className="shared-markdown" rows={6} readOnly={!!source.error}
      value={text} onCompositionStart={() => state.compose(true)} onCompositionEnd={() => state.compose(false)} onChange={event => state.change(locale, event.target.value)} />
    <div className="actions"><Files label="插入本地图片" accept="image/*" disabled={!!source.error || state.saving} onFiles={async files => {
      const editor = input.current;
      if (!editor) return;
      const start = editor.selectionStart;
      const finish = editor.selectionEnd;
      const items: string[] = [];
      try {
        for (const file of files) items.push(`![](media:${(await importSingleMedia(file)).id})`);
        const current = editor.value;
        state.change(locale, `${current.slice(0, start)}\n${items.join('\n')}\n${current.slice(finish)}`);
      } catch (failure) { notify((failure as Error).message, true); }
    }} /></div>
  </div>;
}

export function WritingSourceControls({ state, locale, slug, save }: { state: Sources; locale: Locale; slug: string; save(): Promise<boolean> }) {
  const source = state.sources[locale];
  const [open, setOpen] = useState(false);
  const [paths, setPaths] = useState<string[]>();
  const [path, setPath] = useState('');
  const [comparison, setComparison] = useState<WritingSource>();
  const [busy, setBusy] = useState(false);
  const { notify } = useStudio();
  async function act(action: string, options: object = {}, keep = false) {
    setBusy(true);
    try { if (await save() && await state.act(locale, action, options) && !keep) setOpen(false); }
    finally { setBusy(false); }
  }
  async function compare() {
    if (!await save()) return;
    setBusy(true);
    try { setComparison(await state.compare(locale, path)); }
    catch (error) { notify((error as Error).message, true); }
    finally { setBusy(false); }
  }
  return <>
    <Button className="align-start" onClick={() => { setPath(source?.path ?? `${slug || '稿件'}.md`); setPaths(undefined); setComparison(undefined); setOpen(true); }}>
      {source?.mode === 'shared' ? '共享写作' : 'Obsidian 接力与共享'}</Button>
    {open && <Modal title="Obsidian 接力与共享" close={() => setOpen(false)} closeDisabled={busy} wide>
      <div className="form-stack">
        {source && <p className="meta">{source.mode === 'shared' ? '共享写作' : source.mode === 'relay' ? '接力来源' : '导入副本'}　{source.path}</p>}
        {source?.error && <p role="alert">{source.error}</p>}
        {source?.mode === 'relay' && source.error && !source.revision && <Button disabled={busy} onClick={() => void act('enable', { path })}>重新开启接力</Button>}
        {source?.previousCairn && <details className="publication-diff"><summary>保留的 Cairn 正文</summary><pre>{source.previousCairn}</pre></details>}
        {source?.previousOriginal && <details className="publication-diff"><summary>保留的 Obsidian 原稿</summary><pre>{source.previousOriginal}</pre></details>}
        {source?.renamed && <Button disabled={busy} onClick={() => void act('rename')}>重新关联到 {source.renamed}</Button>}
        {(source?.mode !== 'shared' || source.error || paths) && <>
          <TextField label="相对 Markdown 路径" value={path} onChange={value => { setPath(value); setComparison(undefined); }} />
          {paths && <Select label="共享目录内的稿件" value={paths.includes(path) ? path : ''} options={[[ '', '选择稿件'], ...paths.map(path => [path, path] as const)]} onChange={value => { setPath(value); setComparison(undefined); }} />}
          <div className="actions">
            {source?.mode === 'copy' && <Button disabled={busy || !path} onClick={() => void act('enable', { path })}>开启接力</Button>}
            {source?.mode !== 'shared' && <><Button disabled={busy || !path} onClick={() => void act('export', { path })}>导出到 Obsidian</Button>
              <Button disabled={busy || !path || paths?.includes(path)} onClick={() => void act('bind', { path })}>转为共享写作</Button></>}
            <Button disabled={busy || !path} onClick={() => void compare()}>对照原稿</Button>
          </div>
          {comparison && <><div className="columns publication-diff"><div><span>所选 Markdown</span><pre>{comparison.original}</pre></div><div><span>Cairn</span><pre>{comparison.cairn}</pre></div></div>
            <Button className="align-start" disabled={busy} onClick={() => void act('bind', { path, revision: comparison.revision })}>关联所选原稿</Button></>}
        </>}
        <Button className="align-start" disabled={busy} onClick={async () => { try { setPaths(await api<string[]>('/writing/paths')); } catch (error) { notify((error as Error).message, true); } }}>选择共享稿</Button>
        {source?.mode === 'relay' && <>
          {!!(source.sourceChanged || source.cairnChanged) && <details className="publication-diff" open><summary>两端正文</summary>
            <div className="columns"><div><span>Obsidian</span><pre>{source.original}</pre></div><div><span>Cairn</span><pre>{source.cairn}</pre></div></div>
            {!!source.attachmentChanges?.length && <p className="meta">附件变化　{source.attachmentChanges.join('、')}</p>}
          </details>}
          <div className="actions"><Button disabled={busy || !source.sourceChanged || source.cairnChanged} onClick={() => void act('pull', { revision: source.revision })}>取回修改</Button>
            <Button disabled={busy || !source.cairnChanged || source.sourceChanged || !source.revision} onClick={() => void act('push', { revision: source.revision }, true)}>送回 Obsidian</Button>
            {source.sourceChanged && source.cairnChanged && <>
              <Button disabled={busy} onClick={() => void act('pull', { revision: source.revision, resolution: 'source' })}>采用 Obsidian 正文</Button>
              <Button disabled={busy} onClick={() => void act('push', { revision: source.revision, resolution: 'cairn' }, true)}>送回并列副本</Button>
            </>}</div>
        </>}
        {source && source.mode !== 'copy' && <Button className="align-start" disabled={busy} onClick={() => void act('detach')}>改为站内副本</Button>}
      </div>
    </Modal>}
  </>;
}

export function SharedWritingSettings({ settings, onSaved }: { settings: LocalSettings; onSaved(local: LocalSettings): void }) {
  const { notify } = useStudio();
  const current = settings.sharedWriting;
  const [kind, setKind] = useState(current?.kind ?? 'site');
  const [subdirectory, setSubdirectory] = useState(current?.kind === 'vault' ? current.subdirectory : '');
  const [attachments, setAttachments] = useState(current?.kind === 'vault' ? current.attachments ?? '' : '');
  return <section className="paper-section form-stack"><h2>共享写作</h2>
    <Select<'site' | 'vault'> label="稿件目录" value={kind} options={settings.obsidianDirectory ? [[ 'site', '站内 writing/'], ['vault', 'Obsidian 库内子目录']] : [[ 'site', '站内 writing/']]} onChange={setKind} />
    {kind === 'vault' && <><TextField label="写作子目录" value={subdirectory} onChange={setSubdirectory} />
      <TextField label="库内只读附件目录" value={attachments} onChange={setAttachments} /></>}
    <Button className="align-start" disabled={kind === 'vault' && !subdirectory.trim()} onClick={async () => {
      try { onSaved(await api<LocalSettings>('/settings/writing', 'PUT', kind === 'site' ? { kind } : { kind, subdirectory: subdirectory.trim(), attachments: attachments.trim() || undefined })); }
      catch (error) { notify((error as Error).message, true); }
    }}>应用写作目录</Button>
  </section>;
}
