import { SharedWritingSettings } from '../components/WritingSource.tsx';
import { useEffect, useRef, useState } from 'react';
import { BookOpen, Camera, FileText, Folder, Gamepad2, MessageSquare, Trash2 } from 'lucide-react';
import { PREFERENCE_HARD_CHARS, PREFERENCE_HARD_LINES, preferencePartitions } from '@cairn/shared/preferences';
import type { PreferencePartition } from '@cairn/shared/preferences';
import { sectionVisibility } from '@cairn/shared/schemas';
import type { Section, Site } from '@cairn/shared';
import type { Entry, LocalSettings, PreferencesOverview } from '../../contracts.ts';
import { entryPath, api } from '../api.ts';
import { useData, useNavigationGuard, useStudio } from '../context.ts';
import { Button, Check, Header, Language, Modal, optionalText, Select, TextField, useLanguageChoice } from '../components/ui.tsx';
import { DirectoryField, directoryName } from '../components/DirectoryField.tsx';
import { ServiceToggle } from '../components/ServiceToggle.tsx';
import { WorkspaceDialog } from '../components/WorkspaceDialog.tsx';
import { rebaseDraft } from '../components/useAutosave.ts';

const umamiModes = [['cloud', 'Umami Cloud'], ['self-hosted', '自建 Umami']] as const;
const sections = [
  ['writing', '文章', 'Writing', FileText], ['games', '游戏', 'Games', Gamepad2], ['gallery', '相册', 'Gallery', Camera],
  ['notes', '动态', 'Notes', MessageSquare], ['projects', '项目', 'Projects', Folder], ['about', '关于', 'About', BookOpen],
] as const;
const emptyR2 = { accountId: '', bucket: '', accessKeyId: '', secretAccessKey: '', publicBaseUrl: '' };
const emptyMoerise = { enabled: false, baseUrl: '', token: '', tag: '公开' };
const emptyTranslation = { baseUrl: '', apiKey: '', model: '' };
const autoFields = ['name', 'url', 'bilingual', 'showReadTime', 'sections'] as const;
type Service = 'r2' | 'moerise' | 'translation' | 'umami';

function WorkspacePaths({ open, obsidian, onObsidian }: { open(): void; obsidian?: string; onObsidian?(value?: string): void }) {
  const { overview } = useStudio();
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState('');
  return <section className="paper-section workspace-paths">
    <h2 className="meta">本机路径</h2>
    <div className="path-item"><span>内容文件夹</span><span className="path-name meta" title={overview?.contentDirectory}>{directoryName(overview?.contentDirectory)}</span>
      <Button className="text-button" aria-label="切换内容文件夹" onClick={open}>切换</Button></div>
    {onObsidian && <div className="path-item"><span>Obsidian 仓库目录</span><span className="path-name meta" title={obsidian}>{directoryName(obsidian)}</span>
      <Button className="text-button" aria-label="修改 Obsidian 仓库目录" onClick={() => { setValue(obsidian ?? ''); setEditing(true); }}>{obsidian ? '切换' : '选择'}</Button></div>}
    {editing && <Modal title="Obsidian 仓库目录" close={() => setEditing(false)}>
      <DirectoryField label="路径" value={value} onChange={setValue} autoFocus />
      <div className="actions modal-actions"><Button onClick={() => setEditing(false)}>取消</Button>
        <Button primary onClick={() => { onObsidian?.(value.trim() || undefined); setEditing(false); }}>保存</Button></div>
    </Modal>}
  </section>;
}

function SettingsEditor({ initial, initialLocal, openWorkspace }: { initial: Entry<'site'>; initialLocal: LocalSettings; openWorkspace(): void }) {
  const defaultUrl = useStudio().overview?.publication?.last?.url;
  const [base, setBase] = useState({ site: initial, local: initialLocal });
  const [data, setData] = useState(initial.data);
  const [config, setConfig] = useState(initialLocal);
  const [busy, setBusy] = useState(false);
  const [leave, setLeave] = useState<(allow: boolean) => void>();
  const [stopping, setStopping] = useState<Section>();
  const [errors, setErrors] = useState<Partial<Record<'name' | 'url' | 'bilingual' | 'showReadTime' | 'sections', string>>>({});
  const [applied, setApplied] = useState<Partial<Record<Service | 'artalk', { text: string; error?: boolean }>>>({});
  const [tests, setTests] = useState<Partial<Record<Service | 'artalk' | 'obsidian', { text: string; pending?: boolean; error?: boolean }>>>({});
  const inFlight = useRef<Promise<boolean>>(undefined);
  const { refresh, notify, setSectionDraft, setSavedBilingual } = useStudio();
  const [locale, language] = useLanguageChoice(data.bilingual);
  const { r2, moerise, translation, dashboards } = config;
  const umami = data.umami;
  const services = (site: Site, local: LocalSettings) =>
    [site.artalk, site.umami, local.r2, local.translation, local.moerise, local.umamiToken,
      local.dashboards?.artalk, local.dashboards?.umami, local.dashboards?.r2];
  const unapplied = JSON.stringify(services(data, config)) !== JSON.stringify(services(base.site.data, base.local));
  const dirty = unapplied || autoFields.some(key => JSON.stringify(data[key]) !== JSON.stringify(base.site.data[key]));
  const update = (value: Partial<Site>) => setData(current => ({ ...current, ...value }));
  const updateSection = (key: Section, change: NonNullable<Site['sections']>[Section]) =>
    update({ sections: { ...data.sections, [key]: { ...data.sections?.[key], ...change } } });
  useEffect(() => { setSectionDraft(data.sections); }, [data.sections]);
  useEffect(() => () => setSectionDraft(undefined), []);

  const latest = useRef(data);
  latest.current = data;
  const composing = useRef(false);
  const written = useRef(initial.data);
  const incoming = useRef({ site: initial, local: initialLocal });
  useEffect(() => {
    const previous = incoming.current;
    incoming.current = { site: initial, local: initialLocal };
    if (previous.site !== initial) {
      const [, draft] = rebaseDraft(base.site.data, initial.data, data);
      written.current = initial.data;
      setBase(current => ({ ...current, site: initial }));
      setData(draft as Site);
      setSavedBilingual(initial.data.bilingual);
    }
    if (previous.local !== initialLocal) {
      const [, draft] = rebaseDraft(base.local, initialLocal, config);
      setBase(current => ({ ...current, local: initialLocal }));
      setConfig(draft as LocalSettings);
    }
  }, [initial, initialLocal]);
  const save = async () => {
    if (inFlight.current) await inFlight.current;
    if (composing.current) return false;
    const snapshot = latest.current;
    const patch: Record<string, unknown> = {};
    for (const key of autoFields) {
      if (JSON.stringify(snapshot[key]) === JSON.stringify(written.current[key])) continue;
      if (key !== 'sections') {
        patch[key] = snapshot[key];
        continue;
      }
      const prevSections = written.current.sections ?? {};
      const nextSections = snapshot.sections ?? {};
      const diffSections: Record<string, Record<string, unknown>> = {};
      for (const id of Object.keys({ ...prevSections, ...nextSections }) as Section[]) {
        const prevVal = prevSections[id];
        const nextVal = nextSections[id];
        if (JSON.stringify(prevVal) === JSON.stringify(nextVal)) continue;
        const entryDiff: Record<string, unknown> = {};
        const prevRec = (prevVal ?? {}) as Record<string, unknown>;
        const nextRec = (nextVal ?? {}) as Record<string, unknown>;
        for (const prop of Object.keys({ ...prevRec, ...nextRec })) {
          const val = prop === 'label' ? optionalText(nextRec.label as Site['author']) : nextRec[prop];
          const old = prop === 'label' ? optionalText(prevRec.label as Site['author']) : prevRec[prop];
          if (JSON.stringify(val) !== JSON.stringify(old)) entryDiff[prop] = val;
        }
        if (Object.keys(entryDiff).length) diffSections[id] = entryDiff;
      }
      if (Object.keys(diffSections).length) patch.sections = diffSections;
    }
    if (!Object.keys(patch).length) return true;
    inFlight.current = (async () => {
      const failures: typeof errors = {};
      for (const [field, value] of Object.entries(patch)) {
        try {
          const site = await api<Entry<'site'>>('/settings/site', 'PATCH', { [field]: value });
          if (field === 'bilingual') setSavedBilingual(site.data.bilingual);
          written.current = { ...written.current, [field]: snapshot[field as keyof Site] };
          setBase(previous => ({ ...previous, site: { ...site, data: { ...previous.site.data, [field]: snapshot[field as keyof Site] } } }));
          refresh();
        } catch (error) { failures[field as keyof typeof failures] = (error as Error).message; }
      }
      setErrors(failures);
      return !Object.keys(failures).length;
    })().finally(() => { inFlight.current = undefined; });
    return inFlight.current;
  };
  useEffect(() => {
    const timer = setTimeout(() => void save(), 650);
    return () => clearTimeout(timer);
  }, [data]);
  async function canLeave(leaving: boolean) {
    if (!await save()) return false;
    if (!leaving) return true;
    if (busy) return false;
    return !unapplied || new Promise<boolean>(resolve => setLeave(() => resolve));
  }
  useNavigationGuard(canLeave);
  const finishLeave = (allow: boolean) => { setLeave(undefined); leave?.(allow); };
  useEffect(() => {
    if (!dirty) return;
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    addEventListener('beforeunload', warn);
    return () => removeEventListener('beforeunload', warn);
  }, [dirty]);
  async function apply(service: Service | 'artalk') {
    setBusy(true);
    try {
      const sitePatch = service === 'artalk' || service === 'umami' ? { [service]: data[service] ?? null } : {};
      const localPatch = service === 'artalk' || service === 'umami' || service === 'r2' ? { ...(service === 'artalk' ? {} : { [service === 'umami' ? 'umamiToken' : service]: (service === 'umami' ? config.umamiToken : config.r2) ?? null }), dashboards: { [service]: dashboards?.[service] ?? null } }
        : { [service]: config[service] ?? null };
      await api<typeof base>('/settings/service', 'PATCH', { site: sitePatch, local: localPatch });
      setBase(previous => ({
        site: { ...previous.site, data: service === 'artalk' || service === 'umami' ? { ...previous.site.data, [service]: data[service] } : previous.site.data },
        local: {
          ...previous.local,
          ...(service === 'umami' ? { umamiToken: config.umamiToken } : service === 'artalk' ? {} : { [service]: config[service] }),
          ...((service === 'artalk' || service === 'umami' || service === 'r2') && { dashboards: { ...previous.local.dashboards, [service]: dashboards?.[service] } }),
        },
      }));
      refresh();
      setApplied(current => ({ ...current, [service]: { text: '已应用' } }));
    } catch (error) { setApplied(current => ({ ...current, [service]: { text: (error as Error).message, error: true } })); }
    finally { setBusy(false); }
  }
  const serviceDirty = (service: Service | 'artalk') => {
    if (service === 'artalk') return JSON.stringify([data.artalk, dashboards?.artalk]) !== JSON.stringify([base.site.data.artalk, base.local.dashboards?.artalk]);
    if (service === 'umami') return JSON.stringify([data.umami, config.umamiToken, dashboards?.umami]) !== JSON.stringify([base.site.data.umami, base.local.umamiToken, base.local.dashboards?.umami]);
    if (service === 'r2') return JSON.stringify([config.r2, dashboards?.r2]) !== JSON.stringify([base.local.r2, base.local.dashboards?.r2]);
    return JSON.stringify(config[service]) !== JSON.stringify(base.local[service]);
  };
  const applyButton = (service: Service | 'artalk') => <div className="actions"><Button disabled={busy} onClick={() => void apply(service)}>应用</Button>
    {applied[service] && <span className="meta" role={applied[service].error ? 'alert' : 'status'}>{applied[service].text}</span>}</div>;
  const setDashboard = (service: keyof NonNullable<LocalSettings['dashboards']>, url: string) =>
    setConfig({ ...config, dashboards: { ...dashboards, [service]: url.trim() || undefined } });

  async function test(service: Service) {
    setTests(current => ({ ...current, [service]: { text: '正在测试…', pending: true } }));
    const input = service === 'umami' ? { umamiToken: config.umamiToken } : { [service]: config[service] };
    try {
      const result = await api<{ message: string }>('/integrations/test', 'POST', { service, config: input, umami: service === 'umami' ? umami : undefined });
      setTests(current => ({ ...current, [service]: { text: result.message } }));
    } catch (error) { setTests(current => ({ ...current, [service]: { text: (error as Error).message, error: true } })); }
  }

  const connection = (service: Service) => <div className="actions connection-test">
    <Button aria-label={`测试${{ r2: ' R2', moerise: ' Moerise', translation: '翻译服务', umami: ' Umami' }[service]}连接`}
      disabled={tests[service]?.pending} onClick={() => void test(service)}>测试连接</Button>
    {tests[service] && <span className="meta" role={tests[service].error ? 'alert' : 'status'}>{tests[service].text}</span>}
  </div>;

  return <Language.Provider value={locale}>
    <div className="settings-stack" onCompositionStart={() => { composing.current = true; }} onCompositionEnd={() => { composing.current = false; }} onBlur={() => { if (!composing.current) void save(); }}>
      <Header title="设置" actions={language} />
      <div className="form-stack">
        <div className="columns"><div><TextField label="站点名称" value={data.name} onChange={name => update({ name })} required aria-invalid={!!errors.name} />
          {errors.name && <p role="alert" className="field-error">{errors.name}</p>}</div>
          <div><TextField label="公开主站域名" type="url" value={data.url} onChange={url => update({ url })} aria-invalid={!!errors.url} />
          {!data.url && defaultUrl && <p className="meta">默认地址 {defaultUrl}</p>}
          {errors.url && <p role="alert" className="field-error">{errors.url}</p>}</div></div>
        <div className="actions setting-checks"><Check label="启用英文版（双语站）" value={data.bilingual} onChange={bilingual => update({ bilingual })} />
          <Check label="文章显示预计阅读时间" value={data.showReadTime} onChange={showReadTime => update({ showReadTime })} /></div>
      </div>
      <section className="paper-section form-stack"><h2>导航栏目</h2>
        {errors.sections && <p role="alert" className="field-error">{errors.sections}</p>}
        <div className="nav-settings">{sections.map(([key, zh, en, Icon]) => {
          const section = data.sections?.[key];
          const vis = sectionVisibility(data, key);
          const movable = key === 'projects' || key === 'about';
          const positionValue = vis.nav ? vis.navPosition : 'hidden';
          return <div className="nav-setting" data-movable={movable || undefined} key={key}>
            {movable ? (
              <select className="nav-position-select" aria-label={`${zh}导航位置`} value={positionValue}
                onChange={event => {
                  const next = event.target.value;
                  if (next === 'hidden') updateSection(key, { nav: false });
                  else updateSection(key, { nav: true, navPosition: next as 'header' | 'footer' });
                }}>
                <option value="header">顶栏</option>
                <option value="footer">页脚</option>
                <option value="hidden">隐藏</option>
              </select>
            ) : (
              <input type="checkbox" aria-label={`显示${zh}`} checked={vis.nav} onChange={event => updateSection(key, { nav: event.target.checked })} />
            )}
            <Icon size={18} aria-hidden="true" />
            <input aria-label={`${zh}显示名`} placeholder={locale === 'en' ? en : zh} value={section?.label?.[locale] ?? ''}
              onChange={event => updateSection(key, { label: { ...section?.label, [locale]: event.target.value } })} />
            <Button onClick={() => {
              if (vis.public) setStopping(key);
              else updateSection(key, { public: true });
            }}>{vis.public ? '停止公开' : '恢复公开'}</Button>
          </div>;
        })}</div>
      </section>
      <ServiceToggle title="Artalk 评论" enabled={!!data.artalk} showActions={!!data.artalk || serviceDirty('artalk') || !!applied.artalk} onChange={enabled => update({ artalk: enabled ? {} : undefined })} actions={applyButton('artalk')}>
        {data.artalk && <>
          <div className="columns"><TextField label="Artalk 服务地址" type="url" value={data.artalk.server}
            onChange={server => update({ artalk: { ...data.artalk, server: server || undefined } })} />
            <TextField label="站点标识" value={data.artalk.site} onChange={site => update({ artalk: { ...data.artalk, site: site || undefined } })} /></div>
          <TextField label="Artalk 后台地址" type="url" placeholder="选填" value={dashboards?.artalk} onChange={url => setDashboard('artalk', url)} />
        </>}
      </ServiceToggle>
      <ServiceToggle title="Umami 访问统计" enabled={umami.mode !== 'disabled'} showActions={umami.mode !== 'disabled' || serviceDirty('umami') || !!applied.umami} onChange={enabled => update({ umami: enabled ? { mode: 'cloud', websiteId: '' } : { mode: 'disabled' } })} actions={applyButton('umami')}>
        {umami.mode !== 'disabled' && <>
          <Select label="统计模式" options={umamiModes} value={umami.mode} onChange={mode => update({ umami: mode === 'cloud' ? { mode, websiteId: umami.websiteId }
            : { mode, websiteId: umami.websiteId, scriptUrl: '' } })} />
          <div className="columns"><TextField label="网站标识" value={umami.websiteId} onChange={websiteId => update({ umami: { ...umami, websiteId } })} required />
            <TextField label="Umami 访问令牌" type="password" autoComplete="off" placeholder="选填" value={config.umamiToken}
              onChange={token => setConfig({ ...config, umamiToken: token.trim() || undefined })} /></div>
          {umami.mode === 'self-hosted' && <TextField label="统计脚本地址" type="url" value={umami.scriptUrl} onChange={scriptUrl => update({ umami: { ...umami, scriptUrl } })} required />}
          <TextField label="Umami 面板地址" type="url" placeholder="选填" value={dashboards?.umami} onChange={url => setDashboard('umami', url)} />
          {connection('umami')}
        </>}
      </ServiceToggle>
      <ServiceToggle title="Cloudflare R2 媒体存储" enabled={!!r2} showActions={!!r2 || serviceDirty('r2') || !!applied.r2} onChange={enabled => setConfig({ ...config, r2: enabled ? emptyR2 : undefined })} actions={applyButton('r2')}>
        {r2 && <>
          <div className="columns"><TextField label="账户标识" value={r2.accountId} onChange={accountId => setConfig({ ...config, r2: { ...r2, accountId } })} />
            <TextField label="存储桶" value={r2.bucket} onChange={bucket => setConfig({ ...config, r2: { ...r2, bucket } })} /></div>
          <div className="columns"><TextField label="访问密钥标识" value={r2.accessKeyId} onChange={accessKeyId => setConfig({ ...config, r2: { ...r2, accessKeyId } })} />
            <TextField label="访问密钥" type="password" autoComplete="off" value={r2.secretAccessKey} onChange={secretAccessKey => setConfig({ ...config, r2: { ...r2, secretAccessKey } })} /></div>
          <div className="columns"><TextField label="公开媒体域名" type="url" value={r2.publicBaseUrl} onChange={publicBaseUrl => setConfig({ ...config, r2: { ...r2, publicBaseUrl } })} />
            <TextField label="R2 控制台地址" type="url" placeholder="选填" value={dashboards?.r2} onChange={url => setDashboard('r2', url)} /></div>
          {connection('r2')}
        </>}
      </ServiceToggle>
      <ServiceToggle title="Moerise 导入" enabled={!!moerise?.enabled} showActions={!!moerise?.enabled || serviceDirty('moerise') || !!applied.moerise} onChange={enabled => setConfig({ ...config, moerise: { ...(moerise ?? emptyMoerise), enabled } })} actions={applyButton('moerise')}>
        {moerise?.enabled && <><div className="columns"><TextField label="Moerise 服务地址" type="url" value={moerise.baseUrl} onChange={baseUrl => setConfig({ ...config, moerise: { ...moerise, baseUrl } })} />
          <TextField label="只读令牌" type="password" autoComplete="off" value={moerise.token} onChange={token => setConfig({ ...config, moerise: { ...moerise, token } })} />
          <TextField label="导入标签" value={moerise.tag} onChange={tag => setConfig({ ...config, moerise: { ...moerise, tag } })} />
        </div>{connection('moerise')}</>}
      </ServiceToggle>
      {data.bilingual && <ServiceToggle title="英文翻译服务" enabled={!!translation} showActions={!!translation || serviceDirty('translation') || !!applied.translation} onChange={enabled => setConfig({ ...config, translation: enabled ? emptyTranslation : undefined })} actions={applyButton('translation')}>
        {translation && <><div className="columns"><TextField label="翻译接口地址" type="url" value={translation.baseUrl} onChange={baseUrl => setConfig({ ...config, translation: { ...translation, baseUrl } })} />
          <TextField label="翻译密钥" type="password" autoComplete="off" value={translation.apiKey} onChange={apiKey => setConfig({ ...config, translation: { ...translation, apiKey } })} />
          <TextField label="模型名称" value={translation.model} onChange={model => setConfig({ ...config, translation: { ...translation, model } })} />
        </div>{connection('translation')}</>}
      </ServiceToggle>}
      <SharedWritingSettings settings={config} onSaved={local => {
        setConfig(previous => ({ ...previous, sharedWriting: local.sharedWriting }));
        setBase(previous => ({ ...previous, local: { ...previous.local, sharedWriting: local.sharedWriting } }));
        notify('已应用写作目录');
      }} />
      <PreferencesSettings />
      <BackupSettings />
      <WorkspacePaths open={async () => { if (await canLeave(true)) openWorkspace(); }} obsidian={config.obsidianDirectory}
        onObsidian={obsidianDirectory => { void api<LocalSettings>('/settings/obsidian', 'PUT', { obsidianDirectory: obsidianDirectory ?? '' }).then(local => {
          setConfig(previous => ({ ...previous, obsidianDirectory: local.obsidianDirectory }));
          setBase(previous => ({ ...previous, local: { ...previous.local, obsidianDirectory: local.obsidianDirectory } }));
          refresh();
        }, error => notify(error.message, true)); }} />
      {leave && <Modal title="服务设置尚未应用" showClose={false} close={() => finishLeave(false)}>
        <div className="actions modal-actions"><Button primary autoFocus onClick={() => finishLeave(false)}>留在设置</Button>
          <Button onClick={() => finishLeave(true)}>放弃并离开</Button></div>
      </Modal>}
      {stopping && <Modal title={`停止公开${sections.find(([key]) => key === stopping)?.[1]}`} close={() => setStopping(undefined)}>
        <p>发布后，栏目与详情的原网址将无法访问。稿件仍保存在本机。</p>
        <div className="actions modal-actions"><Button onClick={() => setStopping(undefined)}>取消</Button>
          <Button primary onClick={() => { updateSection(stopping, { public: false }); setStopping(undefined); }}>停止公开</Button></div>
      </Modal>}
    </div>
  </Language.Provider>;
}

type PreferencePlanReply = {
  applied?: boolean;
  needsConfirmation?: boolean;
  action?: string;
  before?: string;
  after?: string;
  compressed?: Array<{ partition: PreferencePartition; before: [string, string]; after: string }>;
  reason?: string;
  revision?: string;
};

function PreferencesSettings() {
  const { overview, refresh, notify } = useStudio();
  const state = useData<PreferencesOverview>('/preferences');
  const [expanded, setExpanded] = useState(false);
  const [partition, setPartition] = useState<PreferencePartition>('视觉审美');
  const [ruleText, setRuleText] = useState('');
  const [editingRaw, setEditingRaw] = useState(false);
  const [rawDraft, setRawDraft] = useState('');
  const [rewriting, setRewriting] = useState<{ signature: string; partition: PreferencePartition; text: string }>();
  const [pendingConflict, setPendingConflict] = useState<{
    mode: 'add' | 'adopt' | 'rewrite';
    action?: string;
    signature?: string;
    partition: PreferencePartition;
    text: string;
    scope?: string;
    before?: string;
    after?: string;
    compressed?: Array<{ partition: PreferencePartition; before: [string, string]; after: string }>;
    revision?: string;
  }>();
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (state) setRawDraft(state.raw);
  }, [state?.raw]);

  if (!state) return null;
  const readonly = !!overview?.usingExampleContent;
  const unconfirmedSet = new Set(state.unconfirmed ?? []);

  async function addRule(confirmed = false, expectedRevision?: string) {
    if (!ruleText.trim()) return;
    setBusy(true);
    try {
      const reply = await api<PreferencePlanReply>('/preferences/apply', 'POST', {
        partition,
        text: ruleText.trim(),
        ...(confirmed ? { confirmed: true, confirmedReplace: true } : {}),
        ...(expectedRevision ? { expectedRevision } : {}),
      });
      if (reply.needsConfirmation) {
        setPendingConflict({
          mode: 'add',
          action: reply.action,
          partition,
          text: ruleText.trim(),
          before: reply.before,
          after: reply.after,
          compressed: reply.compressed,
          revision: reply.revision,
        });
      } else {
        setRuleText('');
        setPendingConflict(undefined);
        notify(reply.action === 'merge' ? '已合并到相近偏好' : '已保存偏好规则');
        refresh();
      }
    } catch (error) {
      notify((error as Error).message, true);
    } finally {
      setBusy(false);
    }
  }

  async function handleSuggestion(
    signature: string,
    decision: 'adopt' | 'rewrite' | 'ignore',
    payload?: { partition: PreferencePartition; text: string; scope?: string; confirmedReplace?: boolean; confirmed?: boolean; expectedRevision?: string },
  ) {
    setBusy(true);
    try {
      const reply = await api<PreferencePlanReply | PreferencesOverview>('/preferences/suggestion', 'POST', {
        signature,
        decision,
        ...payload,
      });
      if ('needsConfirmation' in reply && reply.needsConfirmation) {
        setPendingConflict({
          mode: decision === 'rewrite' ? 'rewrite' : 'adopt',
          action: reply.action,
          signature,
          partition: payload?.partition ?? '写作口吻',
          text: payload?.text ?? reply.after ?? '',
          scope: payload?.scope,
          before: reply.before,
          after: reply.after,
          compressed: reply.compressed,
          revision: reply.revision,
        });
      } else {
        setRewriting(undefined);
        setPendingConflict(undefined);
        notify(decision === 'ignore' ? '已忽略此建议' : '已更新个人偏好');
        refresh();
      }
    } catch (error) {
      notify((error as Error).message, true);
    } finally {
      setBusy(false);
    }
  }

  async function saveRaw() {
    setBusy(true);
    try {
      const result = await api<{ overLimit: boolean; warning?: string }>('/preferences/raw', 'PUT', { raw: rawDraft });
      if (result.overLimit && result.warning) notify(result.warning, true);
      else {
        setEditingRaw(false);
        notify('已保存个人偏好');
      }
      refresh();
    } catch (error) {
      notify((error as Error).message, true);
    } finally {
      setBusy(false);
    }
  }

  const isOpen = expanded || state.overLimit;

  if (!isOpen) {
    const ruleSummary = state.rules.length ? `已存 ${state.rules.length} 条 AI 协作规则` : '尚未保存 AI 协作规则';
    const extraHint = state.suggestions.length ? ` · ${state.suggestions.length} 条待确认建议` : '';
    return <section className="paper-section" data-preferences-section>
      <div className="pref-compact-bar">
        <div className="pref-compact-info">
          <strong>个人偏好</strong>
          <span className="meta">{ruleSummary}{extraHint}</span>
        </div>
        <Button onClick={() => setExpanded(true)}>管理</Button>
      </div>
    </section>;
  }

  return <section className="paper-section form-stack" data-preferences-section>
    <div className="split">
      <h2>个人偏好</h2>
      <div className="actions">
        <span className="meta">{state.lines}/{PREFERENCE_HARD_LINES} 行 · {state.chars}/{PREFERENCE_HARD_CHARS} 字</span>
        {!state.overLimit && <Button className="text-button" onClick={() => setExpanded(false)}>收起</Button>}
      </div>
    </div>
    {state.overLimit && <p role="alert" className="field-error">
      偏好文件已超过 {PREFERENCE_HARD_LINES} 行或 {PREFERENCE_HARD_CHARS} 字符上限，已保留原文件并暂停自动注入，请整理缩减后保存。
    </p>}
    {state.invalidReason && !state.overLimit && <p role="alert" className="field-error">{state.invalidReason}</p>}
    {!readonly && !state.overLimit && <div className="pref-add">
      <Select<PreferencePartition> label="偏好分类" hideLabel value={partition} onChange={setPartition}
        options={preferencePartitions.map(item => [item, item] as const)} />
      <TextField label="新增规则" hideLabel placeholder="例如：全站文章少用感叹号" value={ruleText} onChange={setRuleText}
        onKeyDown={event => { if (event.key === 'Enter') { event.preventDefault(); void addRule(); } }} />
      <Button disabled={busy || !ruleText.trim()} onClick={() => void addRule()}>添加</Button>
    </div>}
    {(editingRaw || state.overLimit) ? <div className="form-stack">
      <TextField label="偏好原文 (.cairn/preferences.md)" lines={10} value={rawDraft} onChange={setRawDraft} />
      <div className="actions">
        <Button primary disabled={busy || readonly} onClick={() => void saveRaw()}>保存整理结果</Button>
        {!state.overLimit && <Button onClick={() => { setRawDraft(state.raw); setEditingRaw(false); }}>取消</Button>}
      </div>
    </div> : <>
      {state.rules.length > 0 ? <div className="pref-groups">
        {preferencePartitions.map(group => {
          const items = state.rules.filter(rule => rule.partition === group);
          if (!items.length) return null;
          return <div key={group} className="pref-group">
            <h3 className="meta">{group}</h3>
            <ul className="pref-rule-list">
              {items.map(rule => {
                const pendingConfirm = unconfirmedSet.has(`${group}\n${rule.text}`);
                return <li key={`${group}:${rule.text}`} className="row-with-delete">
                  <span>{rule.text}{pendingConfirm && <span className="meta">（助手写入，待确认）</span>}</span>
                  <div className="actions">
                    {!readonly && pendingConfirm && <Button className="text-button" disabled={busy}
                      onClick={() => {
                        setBusy(true);
                        void api('/preferences/confirm', 'POST', { partition: group, text: rule.text })
                          .then(() => { notify('已确认纳入私人备份'); refresh(); })
                          .catch((error: Error) => notify(error.message, true))
                          .finally(() => setBusy(false));
                      }}>确认</Button>}
                    {!readonly && <Button className="icon-button" aria-label={`删除规则：${rule.text}`} disabled={busy}
                      onClick={() => {
                        setBusy(true);
                        void api('/preferences/rule', 'DELETE', { partition: group, text: rule.text })
                          .then(() => { notify('已删除偏好规则'); refresh(); })
                          .catch((error: Error) => notify(error.message, true))
                          .finally(() => setBusy(false));
                      }}><Trash2 size={16} /></Button>}
                  </div>
                </li>;
              })}
            </ul>
          </div>;
        })}
      </div> : <p className="meta">暂无个人偏好。添加后的规则会在 AI 协同创作与翻译时遵循，仅可随私人备份迁移，不会进入公开站点。</p>}
      <div className="split">
        <Check label="跨作品学习偏好" value={state.learningEnabled} onChange={enabled => {
          if (readonly) return;
          setBusy(true);
          void api('/preferences/suggestion', 'POST', { decision: enabled ? 'enable' : 'disable' })
            .then(() => { notify(enabled ? '已开启跨作品偏好学习' : '已关闭并清除未确认线索'); refresh(); })
            .catch((error: Error) => notify(error.message, true))
            .finally(() => setBusy(false));
        }} />
        {!readonly && <Button className="text-button" onClick={() => setEditingRaw(true)}>编辑原文</Button>}
      </div>
    </>}
    {state.suggestions.length > 0 && <div className="pref-suggestions">
      <h3 className="meta">跨作品重复发现</h3>
      {state.suggestions.map(item => <div key={item.signature} className="pref-suggestion">
        {rewriting?.signature === item.signature ? <div className="form-stack">
          <div className="pref-add">
            <Select<PreferencePartition> label="分类" hideLabel value={rewriting.partition}
              onChange={next => setRewriting({ ...rewriting, partition: next })}
              options={preferencePartitions.map(p => [p, p] as const)} />
            <TextField label="改写规则" hideLabel value={rewriting.text}
              onChange={next => setRewriting({ ...rewriting, text: next })} />
            <Button primary disabled={busy || !rewriting.text.trim()}
              onClick={() => void handleSuggestion(item.signature, 'rewrite', {
                partition: rewriting.partition,
                text: rewriting.text,
                scope: item.scope,
              })}>确认采纳</Button>
          </div>
          <Button className="text-button" onClick={() => setRewriting(undefined)}>取消改写</Button>
        </div> : <>
          <div>
            <strong>[{item.partition}]</strong> {item.statement}
            <p className="meta">出现在 {item.works.length} 个作品中</p>
          </div>
          <div className="actions">
            <Button primary disabled={busy || readonly} onClick={() => void handleSuggestion(item.signature, 'adopt', {
              partition: item.partition, text: item.statement, scope: item.scope,
            })}>采纳</Button>
            <Button disabled={busy || readonly} onClick={() => setRewriting({
              signature: item.signature, partition: item.partition, text: item.statement,
            })}>改写</Button>
            <Button disabled={busy || readonly} onClick={() => void handleSuggestion(item.signature, 'ignore')}>忽略</Button>
          </div>
        </>}
      </div>)}
    </div>}
    {pendingConflict && <Modal title={pendingConflict.action === 'merge' ? '确认合并同类偏好' : pendingConflict.compressed?.length ? '确认压缩并保存偏好' : '确认替换同范围冲突规则'} close={() => setPendingConflict(undefined)}>
      <div className="pref-diff">
        {pendingConflict.before && <p className="meta">现有规则：{pendingConflict.before}</p>}
        {pendingConflict.after && <p><strong>{pendingConflict.action === 'replace' ? '改为：' : '写入后：'}</strong>{pendingConflict.after}</p>}
        {pendingConflict.compressed?.map((item, idx) => (
          <p key={idx} className="meta">[{item.partition}] 合并：{item.before.join(' + ')}，合为 {item.after}</p>
        ))}
      </div>
      <div className="actions modal-actions">
        <Button onClick={() => setPendingConflict(undefined)}>取消</Button>
        <Button primary disabled={busy} onClick={() => {
          if (pendingConflict.mode === 'add') void addRule(true, pendingConflict.revision);
          else if (pendingConflict.signature) {
            void handleSuggestion(pendingConflict.signature, pendingConflict.mode === 'rewrite' ? 'rewrite' : 'adopt', {
              partition: pendingConflict.partition,
              text: pendingConflict.text,
              scope: pendingConflict.scope,
              expectedRevision: pendingConflict.revision,
              confirmedReplace: true,
              confirmed: true,
            });
          }
        }}>确认替换</Button>
      </div>
    </Modal>}
  </section>;
}

function BackupSettings() {
  const saved = useData<{ remote: string; at?: string; error?: string } | null>('/backup');
  const [remote, setRemote] = useState<string>();
  const [busy, setBusy] = useState(false);
  const { refresh } = useStudio();
  const [error, setError] = useState<string>();
  const address = remote ?? saved?.remote ?? '';
  return <section className="paper-section form-stack">
    <h2>私人备份</h2>
    <TextField label="GitHub 私人仓库地址" value={address} onChange={setRemote} />
    <div className="actions"><Button disabled={busy || !address.trim()} onClick={async () => {
      setBusy(true); setError(undefined);
      try { await api('/backup', 'POST', { remote: address.trim() }); refresh(); }
      catch (failure) { setError((failure as Error).message); }
      finally { setBusy(false); }
    }}>{busy ? '备份中…' : '备份'}</Button>
    {saved?.at && <span className="meta">上次成功：{new Date(saved.at).toLocaleString('zh-CN')}</span>}</div>
    {(error ?? saved?.error) && <p role="alert" className="field-error">{error ?? saved?.error}</p>}
  </section>;
}

export function SettingsView() {
  const site = useData<Entry<'site'>>(entryPath('site'));
  const settings = useData<LocalSettings>('/settings');
  const [workspace, setWorkspace] = useState(false);
  const open = () => setWorkspace(true);
  return <>
    {site && settings ? <SettingsEditor initial={site} initialLocal={settings} openWorkspace={open} /> : <section>
      <Header title="设置" />
      <WorkspacePaths open={open} />
    </section>}
    {workspace && <WorkspaceDialog title="切换内容文件夹" close={() => setWorkspace(false)} />}
  </>;
}
