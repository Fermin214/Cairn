import { SharedWritingSettings } from '../components/WritingSource.tsx';
import { useEffect, useRef, useState } from 'react';
import { BookOpen, Camera, FileText, Folder, Gamepad2, MessageSquare } from 'lucide-react';
import { sectionVisibility } from '@cairn/shared/schemas';
import type { Section, Site } from '@cairn/shared';
import type { Entry, LocalSettings } from '../../contracts.ts';
import { api, getEntry } from '../api.ts';
import { useData, useNavigationGuard, useStudio } from '../context.ts';
import { Button, Check, Header, Language, Modal, optionalText, Select, TextField, useLanguageChoice } from '../components/ui.tsx';
import { DirectoryField, directoryName } from '../components/DirectoryField.tsx';
import { ServiceToggle } from '../components/ServiceToggle.tsx';
import { WorkspaceDialog } from '../components/WorkspaceDialog.tsx';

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
  const save = async () => {
    if (inFlight.current) await inFlight.current;
    if (composing.current) return false;
    const snapshot = latest.current;
    const patch = Object.fromEntries(autoFields.filter(key => JSON.stringify(snapshot[key]) !== JSON.stringify(written.current[key]))
      .map(key => [key, key === 'sections' ? Object.fromEntries(Object.entries(snapshot.sections ?? {}).map(([id, value]) => [id, { ...value, label: optionalText(value.label) }])) : snapshot[key]]));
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
          {errors.url && <p role="alert" className="field-error">{errors.url}</p>}</div></div>
        <div className="actions setting-checks"><Check label="启用英文版（双语站）" value={data.bilingual} onChange={bilingual => update({ bilingual })} />
          <Check label="文章显示预计阅读时间" value={data.showReadTime} onChange={showReadTime => update({ showReadTime })} /></div>
      </div>
      <section className="paper-section form-stack"><h2>导航栏目</h2>
        {errors.sections && <p role="alert" className="field-error">{errors.sections}</p>}
        <div className="nav-settings">{sections.map(([key, zh, en, Icon]) => {
          const section = data.sections?.[key];
          return <div className="nav-setting" key={key}>
            <input type="checkbox" aria-label={`显示${zh}`} checked={sectionVisibility(data, key).nav} onChange={event => updateSection(key, { nav: event.target.checked })} />
            <Icon size={18} aria-hidden="true" />
            <input aria-label={`${zh}显示名`} placeholder={locale === 'en' ? en : zh} value={section?.label?.[locale] ?? ''}
              onChange={event => updateSection(key, { label: { ...section?.label, [locale]: event.target.value } })} />
            <Button onClick={() => {
              const visible = sectionVisibility(data, key).public;
              if (visible) setStopping(key);
              else updateSection(key, { public: true });
            }}>{sectionVisibility(data, key).public ? '停止公开' : '恢复公开'}</Button>
          </div>;
        })}</div>
      </section>
      <ServiceToggle title="Artalk 评论" label="启用 Artalk" enabled={!!data.artalk} onChange={enabled => update({ artalk: enabled ? {} : undefined })} actions={applyButton('artalk')}>
        {data.artalk && <>
          <div className="columns"><TextField label="Artalk 服务地址" type="url" value={data.artalk.server}
            onChange={server => update({ artalk: { ...data.artalk, server: server || undefined } })} />
            <TextField label="站点标识" value={data.artalk.site} onChange={site => update({ artalk: { ...data.artalk, site: site || undefined } })} /></div>
          <TextField label="Artalk 后台地址" type="url" placeholder="选填" value={dashboards?.artalk} onChange={url => setDashboard('artalk', url)} />
        </>}
      </ServiceToggle>
      <ServiceToggle title="Umami 访问统计" label="启用 Umami" enabled={umami.mode !== 'disabled'} onChange={enabled => update({ umami: enabled ? { mode: 'cloud', websiteId: '' } : { mode: 'disabled' } })} actions={applyButton('umami')}>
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
      <ServiceToggle title="Cloudflare R2 媒体存储" label="启用 R2" enabled={!!r2} onChange={enabled => setConfig({ ...config, r2: enabled ? emptyR2 : undefined })} actions={applyButton('r2')}>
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
      <ServiceToggle title="Moerise 导入" label="启用 Moerise 导入" enabled={!!moerise?.enabled} onChange={enabled => setConfig({ ...config, moerise: { ...(moerise ?? emptyMoerise), enabled } })} actions={applyButton('moerise')}>
        {moerise?.enabled && <><div className="columns"><TextField label="Moerise 服务地址" type="url" value={moerise.baseUrl} onChange={baseUrl => setConfig({ ...config, moerise: { ...moerise, baseUrl } })} />
          <TextField label="只读令牌" type="password" autoComplete="off" value={moerise.token} onChange={token => setConfig({ ...config, moerise: { ...moerise, token } })} />
          <TextField label="导入标签" value={moerise.tag} onChange={tag => setConfig({ ...config, moerise: { ...moerise, tag } })} />
        </div>{connection('moerise')}</>}
      </ServiceToggle>
      {data.bilingual && <ServiceToggle title="英文翻译服务" label="启用英文翻译" enabled={!!translation} onChange={enabled => setConfig({ ...config, translation: enabled ? emptyTranslation : undefined })} actions={applyButton('translation')}>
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

function BackupSettings() {
  const saved = useData(() => api<{ remote: string; at?: string; error?: string } | null>('/backup'));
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
  const site = useData(() => getEntry('site'));
  const settings = useData(() => api<LocalSettings>('/settings'));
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
