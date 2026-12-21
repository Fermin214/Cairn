import { useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { siteSchema, umamiEnabled } from '@cairn/shared/schemas';
import { parsePreferences } from '@cairn/shared/preferences';
import type { Site } from '@cairn/shared';
import { commentSecretFields, settingsSchema } from '../../contracts.ts';
import type { CloudflareAccount, Entry, ClientSettings, CommentsSettingsPatch, ClientCommentsSettings } from '../../contracts.ts';
import { canonicalJson } from '../../home-fields.ts';
import { entryPath, api } from '../api.ts';
import { useData, useDataState, useNavigationGuard, useStudio } from '../context.ts';
import { Button, Check, Header, Modal, Select, TextField } from '../components/ui.tsx';
import { DirectoryField, directoryName } from '../components/DirectoryField.tsx';
import { useAutosaveTask } from '../components/useAutosave.ts';
import { WorkspaceDialog } from '../components/WorkspaceDialog.tsx';

const umamiModes = [['cloud', 'Umami Cloud'], ['self-hosted', '自建 Umami']] as const;
const emptyR2 = { enabled: false, accountId: '', bucket: '', accessKeyId: '', secretAccessKey: '', publicBaseUrl: '' };
const emptyMoerise = { enabled: false, baseUrl: '', token: '', tag: '公开' };
const emptyTranslation = { enabled: false, baseUrl: '', apiKey: '', model: '' };
const autoFields = ['name', 'url', 'bilingual', 'showReadTime', 'showPhotoExif'] as const;
const serviceNames = ['umami', 'r2', 'moerise', 'translation'] as const;
type Service = typeof serviceNames[number];
type DashboardService = 'umami';
type Message = { text: string; error?: boolean; pending?: boolean };

function servicePatch(service: Service, site: Site, local: ClientSettings) {
  const sitePatch = service === 'umami' ? { [service]: site[service] ?? null } : {};
  const localPatch = service === 'umami' ? { umamiToken: local.umamiToken ?? null }
    : { [service]: local[service] ?? null };
  return {
    site: sitePatch,
    local: {
      ...localPatch,
      ...(service === 'umami'
        ? { dashboards: { [service]: local.dashboards?.[service] ?? null } } : {}),
    },
  };
}

function ServiceSection({ title, enabled, active, busy, onChange, extraChecks, children, actions }: {
  title: string; enabled: boolean; active: boolean; busy: boolean; onChange(enabled: boolean): void; extraChecks?: ReactNode; children: ReactNode; actions: ReactNode;
}) {
  const check = <Check label="启用此服务" value={enabled} disabled={busy} onChange={onChange} />;
  return <details className="service-section">
    <summary className="service-head">
      <span>{title}</span>
      <span className="text-button service-expand">{active ? '管理' : '配置'}</span><span className="text-button service-collapse">收起</span>
    </summary>
    <div className="form-stack service-fields">
      {extraChecks ? <div className="actions setting-checks">{check}{extraChecks}</div> : check}
      {children}
      {actions}
    </div>
  </details>;
}

function CommentsSettings({ site, local, url, onSaved }: {
  site: Site; local?: ClientCommentsSettings; url?: string; onSaved(value: { site: Entry<'site'>; local: ClientSettings }): void;
}) {
  const { confirm, notify } = useStudio();
  const defaults = { enabled: false, allowGuest: true, moderateGuest: false };
  const [draft, setDraft] = useState<NonNullable<Site['comments']>>(site.comments ?? defaults);
  const [fields, setFields] = useState<CommentsSettingsPatch>({});
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<Message>();
  const dirty = canonicalJson(draft) !== canonicalJson(site.comments ?? defaults) || Object.keys(fields).length > 0;
  useEffect(() => { if (!dirty) setDraft(site.comments ?? defaults); }, [site.comments]);
  useNavigationGuard(async leaving => !busy && (!dirty || leaving && await confirm('评论设置尚未保存', '放弃并离开')));
  const update = (patch: Partial<typeof draft>) => { setDraft(current => ({ ...current, ...patch })); setMessage(undefined); };
  const setField = (key: keyof CommentsSettingsPatch, value: string | null) => {
    setMessage(undefined); setFields(current => ({ ...current, [key]: value }));
  };
  const reset = () => { setDraft(site.comments ?? defaults); setFields({}); setMessage(undefined); };
  const save = async () => {
    setBusy(true);
    try {
      const result = await api<{ site: Entry<'site'>; local: ClientSettings }>('/settings/service', 'PATCH', { site: { comments: draft }, local: { comments: fields } });
      onSaved(result); setDraft(result.site.data.comments ?? defaults); setFields({}); setMessage({ text: '已保存' });
    } catch (error) { setMessage({ text: (error as Error).message, error: true }); }
    finally { setBusy(false); }
  };
  const publicField = (key: 'ownerEmail' | 'googleClientId' | 'githubClientId' | 'turnstileSiteKey' | 'resendFrom', label: string, placeholder?: string) =>
    <TextField label={label} value={fields[key] ?? local?.[key]} placeholder={placeholder} onChange={value => setField(key, value)} />;
  const secret = (key: typeof commentSecretFields[number], label: string) =>
    <div className="comment-secret"><TextField label={label} type="password" autoComplete="new-password" value={fields[key] ?? ''}
      placeholder={fields[key] === null ? '已清除' : local?.configured[key] ? '已配置' : undefined} onChange={value => {
        if (value.trim()) setField(key, value);
        else setFields(current => { const next = { ...current }; delete next[key]; return next; });
      }} />
      {(local?.configured[key] || fields[key]) && fields[key] !== null && <Button className="text-button" onClick={() => setField(key, null)}>清除</Button>}</div>;
  const callback = (provider: 'google' | 'github') => url && URL.canParse(url) ? new URL(`/api/comments/auth/${provider}/callback`, url).href : '';
  return <ServiceSection title="站点评论" enabled={draft.enabled} active={!!site.comments?.enabled} busy={busy}
    onChange={enabled => update({ enabled })} extraChecks={<>
      <Check label="允许游客免登录留言" disabled={busy} value={draft.allowGuest} onChange={allowGuest => update({ allowGuest })} />
      {draft.allowGuest && <Check label="游客留言先审后发" disabled={busy} value={draft.moderateGuest} onChange={moderateGuest => update({ moderateGuest })} />}
    </>} actions={<div className="actions service-actions">
      <Button primary disabled={!dirty || busy} onClick={() => void save()}>保存</Button><Button disabled={!dirty || busy} onClick={reset}>还原</Button>
      {message && <span className="meta" role={message.error ? 'alert' : 'status'}>{message.text}</span>}
    </div>}>
    <div className="columns">{publicField('ownerEmail', '站长邮箱')}
      <TextField label="站长标识" value={draft.ownerLabel} placeholder="作者" maxLength={20} onChange={ownerLabel => update({ ownerLabel })} />
    </div>
    <h3 className="service-group-title">社交登录</h3>
    {(['google', 'github'] as const).map(provider => <div className="form-stack" key={provider}>
      <div className="split comment-provider"><strong>{provider === 'google' ? 'Google' : 'GitHub'}</strong>
        {callback(provider) && <div className="actions"><span className="meta">{callback(provider)}</span>
          <Button className="text-button" onClick={() => void navigator.clipboard.writeText(callback(provider)).then(() => notify('已复制'))}>复制</Button></div>}</div>
      <div className="columns">{publicField(provider === 'google' ? 'googleClientId' : 'githubClientId', 'Client ID')}
        {secret(provider === 'google' ? 'googleSecret' : 'githubSecret', 'Client Secret')}</div>
    </div>)}
    <div className="form-stack"><strong className="comment-provider">Steam</strong>{secret('steamApiKey', 'Web API Key')}</div>
    <h3 className="service-group-title">防垃圾与邮件通知</h3>
    <div className="columns">{publicField('turnstileSiteKey', 'Turnstile Site Key')}{secret('turnstileSecret', 'Turnstile Secret Key')}</div>
    <div className="columns">{secret('resendApiKey', 'Resend API Key')}{publicField('resendFrom', '发件邮箱', 'noreply@你的域名')}</div>
  </ServiceSection>;
}

function WorkspaceSettings({ open, obsidian, onObsidian, hasSite }: { open(): void; hasSite: boolean; obsidian?: string; onObsidian?(value?: string): void }) {
  const { overview } = useStudio();
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState('');
  return <section className="paper-section">
    <h2>工作区</h2>
    <div className="path-item">
      <div className="path-label"><span>内容文件夹</span><span className="path-name meta" title={overview?.contentDirectory}>{directoryName(overview?.contentDirectory)}</span></div>
      <Button className="text-button" aria-label="切换内容文件夹" onClick={open}>切换</Button></div>
    {onObsidian && <div className="path-item">
      <div className="path-label"><span>Obsidian 仓库目录</span><span className="path-name meta" title={obsidian}>{directoryName(obsidian)}</span></div>
      <Button className="text-button" aria-label="修改 Obsidian 仓库目录" onClick={() => { setValue(obsidian ?? ''); setEditing(true); }}>{obsidian ? '切换' : '选择'}</Button></div>}
    {onObsidian && <PreferencesSettings />}
    {hasSite && <TrashRow />}
    {editing && <Modal title="Obsidian 仓库目录" close={() => setEditing(false)}>
      <DirectoryField label="路径" value={value} onChange={setValue} autoFocus />
      <div className="actions modal-actions"><Button onClick={() => setEditing(false)}>取消</Button>
        <Button primary onClick={() => { onObsidian?.(value.trim() || undefined); setEditing(false); }}>保存</Button></div>
    </Modal>}
  </section>;
}

function SettingsEditor({ initial, initialLocal, updateSite, openWorkspace }: {
  initial: Entry<'site'>; initialLocal: ClientSettings; updateSite(site: Entry<'site'>): void; openWorkspace(): void;
}) {
  const last = useStudio().overview?.publication?.last;
  const workersDevUrl = last?.defaultUrl ? last.url : undefined;
  const [base, setBase] = useState({ site: initial, local: initialLocal });
  const [data, setData] = useState(initial.data);
  const [config, setConfig] = useState(initialLocal);
  const [knownAccount, setKnownAccount] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [leave, setLeave] = useState<(allow: boolean) => void>();
  const [errors, setErrors] = useState<Partial<Record<typeof autoFields[number], string>>>({});
  const [applied, setApplied] = useState<Partial<Record<Service, Message>>>({});
  const [tests, setTests] = useState<Partial<Record<Service, Message>>>({});
  const { refresh, notify, setSavedBilingual, flushEdits } = useStudio();
  const { r2: r2Draft = emptyR2, moerise = emptyMoerise, translation = emptyTranslation, dashboards } = config;
  const accountId = last?.accountId ?? knownAccount;
  const r2 = !r2Draft.accountId && config.r2 === base.local.r2 && accountId ? { ...r2Draft, accountId } : r2Draft;
  useEffect(() => {
    if (last?.accountId || initialLocal.r2?.accountId) return;
    let active = true;
    void api<CloudflareAccount[]>('/cloudflare/accounts').then(accounts => {
      if (active && accounts.length === 1) setKnownAccount(accounts[0].id);
    }).catch(() => {});
    return () => { active = false; };
  }, [last?.accountId, initialLocal.r2?.accountId]);
  const umami = data.umami;
  const umamiMode = umami.mode;
  const umamiDraft = { websiteId: umami.websiteId ?? '', scriptUrl: umami.scriptUrl ?? '' };
  const serviceDirty = (service: Service) =>
    canonicalJson(servicePatch(service, data, config)) !== canonicalJson(servicePatch(service, base.site.data, base.local));
  const unapplied = serviceNames.some(serviceDirty);
  const autoDirty = autoFields.some(key => JSON.stringify(data[key]) !== JSON.stringify(base.site.data[key]));
  const dirty = unapplied || autoDirty;
  const autosave = useAutosaveTask(data, autoDirty, save, 650);
  const update = (value: Partial<Site>) => setData(current => ({ ...current, ...value }));
  const editService = (service: Service, site?: Partial<Site>, local?: Partial<ClientSettings>) => {
    setApplied(current => ({ ...current, [service]: undefined }));
    setTests(current => ({ ...current, [service]: undefined }));
    if (site) update(site);
    if (local) setConfig(current => ({ ...current, ...local }));
  };
  const setDashboard = (service: DashboardService, url: string) =>
    editService(service, undefined, { dashboards: { ...dashboards, [service]: url.trim() ? url : undefined } });
  const updateUmami = (enabled: boolean, mode = umamiMode, values = umamiDraft) =>
    editService('umami', { umami: { enabled, mode, ...values } });

  function toggleService(service: Service, enabled: boolean) {
    const site = service === 'umami'
      ? { umami: { enabled, mode: umamiMode, ...umamiDraft } } : undefined;
    const local = service === 'r2' ? { r2: { ...r2, enabled } } : service === 'moerise'
      ? { moerise: { ...moerise, enabled } } : service === 'translation' ? { translation: { ...translation, enabled } } : undefined;
    const ready = service === 'umami' ? siteSchema.shape.umami.safeParse({ enabled: true, mode: umamiMode, ...umamiDraft }).success
      : settingsSchema.safeParse({ [service]: { ...{ r2, moerise, translation }[service], enabled: true } }).success;
    const autoApply = ready && !serviceDirty(service);
    editService(service, site, local);
    if (autoApply) void apply(service, servicePatch(service, { ...data, ...site }, { ...config, ...local }));
  }

  const latest = useRef({ data, config });
  latest.current = { data, config };
  const written = useRef(initial.data);
  const incoming = useRef({ site: initial, local: initialLocal });
  useEffect(() => {
    const previous = incoming.current;
    incoming.current = { site: initial, local: initialLocal };
    if (previous.site !== initial) {
      if (!dirty) { written.current = initial.data; setData(initial.data); }
      setBase(current => ({ ...current, site: initial }));
      setSavedBilingual(initial.data.bilingual);
    }
    if (previous.local !== initialLocal) {
      if (!unapplied) setConfig(initialLocal);
      setBase(current => ({ ...current, local: initialLocal }));
    }
  }, [initial, initialLocal]);
  function save() {
    return autosave.run(async () => {
      const snapshot = latest.current.data;
      const failures: typeof errors = {};
      for (const key of autoFields) {
        if (snapshot[key] === written.current[key]) continue;
        try {
          const site = await api<Entry<'site'>>('/settings/site', 'PATCH', { [key]: snapshot[key] });
          if (key === 'bilingual') setSavedBilingual(site.data.bilingual);
          written.current = { ...written.current, [key]: site.data[key] };
          setData(current => ({ ...current, [key]: current[key] === snapshot[key] ? site.data[key] : current[key] }));
          setBase(previous => ({ ...previous, site: { ...site, data: { ...previous.site.data, [key]: site.data[key] } } }));
          updateSite(site);
          refresh();
        } catch (error) { failures[key] = (error as Error).message; }
      }
      setErrors(failures);
      return !Object.keys(failures).length;
    });
  }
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
  const unchanged = (service: Service, snapshot: string) =>
    snapshot === canonicalJson(servicePatch(service, latest.current.data, latest.current.config));

  async function apply(service: Service, patch = servicePatch(service, data, config)) {
    const snapshot = canonicalJson(patch);
    setBusy(true);
    try {
      const saved = await api<typeof base>('/settings/service', 'PATCH', patch);
      setBase(saved);
      updateSite(saved.site);
      if (unchanged(service, snapshot)) {
        if (service === 'umami') setData(current => ({ ...current, [service]: saved.site.data[service] }));
        setConfig(current => ({
          ...current,
          ...(service === 'umami' ? { umamiToken: saved.local.umamiToken } : { [service]: saved.local[service] }),
          ...((service === 'umami') && {
            dashboards: { ...current.dashboards, [service]: saved.local.dashboards?.[service] },
          }),
        }));
        setApplied(current => ({ ...current, [service]: { text: '已保存' } }));
      }
      refresh();
    } catch (error) {
      if (unchanged(service, snapshot)) setApplied(current => ({ ...current, [service]: { text: (error as Error).message, error: true } }));
    }
    finally { setBusy(false); }
  }

  async function test(service: Service) {
    const snapshot = canonicalJson(servicePatch(service, data, config));
    const pending = { text: '正在测试…', pending: true };
    setTests(current => ({ ...current, [service]: pending }));
    const input = service === 'umami' ? { umamiToken: config.umamiToken } : { [service]: { r2, moerise, translation }[service] };
    let message: Message;
    try {
      const result = await api<{ message: string }>('/integrations/test', 'POST', {
        service, config: input, umami: service === 'umami' ? { enabled: false, mode: umamiMode, ...umamiDraft } : undefined,
      });
      message = { text: result.message };
    } catch (error) { message = { text: (error as Error).message, error: true }; }
    const result = unchanged(service, snapshot) ? message : undefined;
    setTests(current => current[service] === pending ? { ...current, [service]: result } : current);
  }

  const serviceActions = (service: Service) => <div className="actions service-actions">
    {<Button aria-label={`测试${{ r2: ' R2', moerise: ' Moerise', translation: '翻译服务', umami: ' Umami' }[service]}连接`}
      disabled={tests[service]?.pending} onClick={() => void test(service)}>测试连接</Button>}
    <Button primary disabled={busy || !serviceDirty(service)} onClick={() => void apply(service)}>保存</Button>
    {[tests[service], applied[service]].map((message, index) => message &&
      <span key={index} className="meta" role={message.error ? 'alert' : 'status'}>{message.text}</span>)}
  </div>;
  const savedSite = base.site.data;
  const savedLocal = base.local;

  return <div className="settings-stack" {...autosave.composition}>
      <Header title="设置" />
      <div className="form-stack">
        <div className="columns"><div><TextField label="站点名称" value={data.name} onChange={name => update({ name })} required aria-invalid={!!errors.name} />
          {errors.name && <p role="alert" className="field-error">{errors.name}</p>}</div>
          <div><div className="site-url-field">
            <TextField label="站点公开网址" type="url" value={data.url} onChange={url => update({ url })} aria-invalid={!!errors.url}
              placeholder={`选填，留空则使用 ${workersDevUrl ?? 'Cloudflare 默认地址'}`} aria-describedby="site-url-hint" />
            <p id="site-url-hint" className="meta">使用自己的域名时，需先在 Cloudflare 为站点绑定该域名。</p>
          </div>
          {errors.url && <p role="alert" className="field-error">{errors.url}</p>}</div></div>
        <div className="actions setting-checks"><Check label="启用英文版（双语站）" value={data.bilingual} onChange={bilingual => update({ bilingual })} />
          <Check label="文章显示预计阅读时间" value={data.showReadTime} onChange={showReadTime => update({ showReadTime })} />
          <Check label="灯箱显示拍摄参数" value={data.showPhotoExif} onChange={showPhotoExif => update({ showPhotoExif })} /></div>
      </div>
      <section className="paper-section">
        <h2>外部服务</h2>
        <CommentsSettings site={savedSite} local={savedLocal.comments} url={data.url || workersDevUrl}
          onSaved={saved => {
            setBase(current => ({ site: { ...saved.site, data: { ...current.site.data, comments: saved.site.data.comments } }, local: { ...current.local, comments: saved.local.comments } }));
            setData(current => ({ ...current, comments: saved.site.data.comments }));
            setConfig(current => ({ ...current, comments: saved.local.comments }));
            updateSite(saved.site); refresh();
          }} />
        <ServiceSection title="Umami 访问统计" enabled={umamiEnabled(data)} busy={busy} active={umamiEnabled(savedSite)}
          onChange={enabled => toggleService('umami', enabled)} actions={serviceActions('umami')}>
          <Select label="统计模式" options={umamiModes} value={umamiMode} onChange={mode => updateUmami(umamiEnabled(data), mode)} />
          <div className="columns">
            <TextField label="网站标识" value={umamiDraft.websiteId}
              onChange={websiteId => updateUmami(umamiEnabled(data), umamiMode, { ...umamiDraft, websiteId })} />
            <TextField label="Umami 访问令牌" type="password" autoComplete="off" placeholder="选填" value={config.umamiToken}
              onChange={token => editService('umami', undefined, { umamiToken: token.trim() ? token : undefined })} />
          </div>
          {umamiMode === 'self-hosted' && <TextField label="统计脚本地址" type="url" value={umamiDraft.scriptUrl}
            onChange={scriptUrl => updateUmami(umamiEnabled(data), umamiMode, { ...umamiDraft, scriptUrl })} />}
          <TextField label="Umami 面板地址" type="url" placeholder="选填" value={dashboards?.umami} onChange={url => setDashboard('umami', url)} />
        </ServiceSection>
        <ServiceSection title="Cloudflare R2 媒体存储" enabled={r2.enabled} busy={busy} active={!!savedLocal.r2?.enabled}
          onChange={enabled => toggleService('r2', enabled)} actions={serviceActions('r2')}>
          <div className="columns">
            <TextField label="账户标识" value={r2.accountId} onChange={accountId => editService('r2', undefined, { r2: { ...r2, accountId } })} />
            <TextField label="存储桶" value={r2.bucket} onChange={bucket => editService('r2', undefined, { r2: { ...r2, bucket } })} />
          </div>
          <div className="columns">
            <TextField label="访问密钥标识" value={r2.accessKeyId} onChange={accessKeyId => editService('r2', undefined, { r2: { ...r2, accessKeyId } })} />
            <TextField label="访问密钥" type="password" autoComplete="off" value={r2.secretAccessKey}
              onChange={secretAccessKey => editService('r2', undefined, { r2: { ...r2, secretAccessKey } })} />
          </div>
          <TextField label="公开媒体域名" type="url" value={r2.publicBaseUrl}
            onChange={publicBaseUrl => editService('r2', undefined, { r2: { ...r2, publicBaseUrl } })} />
        </ServiceSection>
        <ServiceSection title="Moerise 导入" enabled={moerise.enabled} busy={busy} active={!!savedLocal.moerise?.enabled}
          onChange={enabled => toggleService('moerise', enabled)} actions={serviceActions('moerise')}>
          <div className="columns">
            <TextField label="Moerise 服务地址" type="url" value={moerise.baseUrl}
              onChange={baseUrl => editService('moerise', undefined, { moerise: { ...moerise, baseUrl } })} />
            <TextField label="只读令牌" type="password" autoComplete="off" value={moerise.token}
              onChange={token => editService('moerise', undefined, { moerise: { ...moerise, token } })} />
            <TextField label="导入标签" value={moerise.tag} onChange={tag => editService('moerise', undefined, { moerise: { ...moerise, tag } })} />
          </div>
        </ServiceSection>
        <ServiceSection title="英文翻译服务" enabled={translation.enabled} busy={busy} active={!!savedLocal.translation?.enabled}
          onChange={enabled => toggleService('translation', enabled)} actions={serviceActions('translation')}>
          <div className="columns">
            <TextField label="翻译接口地址" type="url" value={translation.baseUrl}
              onChange={baseUrl => editService('translation', undefined, { translation: { ...translation, baseUrl } })} />
            <TextField label="翻译密钥" type="password" autoComplete="off" value={translation.apiKey}
              onChange={apiKey => editService('translation', undefined, { translation: { ...translation, apiKey } })} />
            <TextField label="模型名称" value={translation.model}
              onChange={model => editService('translation', undefined, { translation: { ...translation, model } })} />
          </div>
        </ServiceSection>
      </section>
      <WorkspaceSettings hasSite open={async () => { if (await flushEdits(true)) openWorkspace(); }} obsidian={config.obsidianDirectory}
        onObsidian={obsidianDirectory => { void api<ClientSettings>('/settings/obsidian', 'PUT', { obsidianDirectory: obsidianDirectory ?? '' }).then(local => {
          setConfig(previous => ({ ...previous, obsidianDirectory: local.obsidianDirectory }));
          setBase(previous => ({ ...previous, local: { ...previous.local, obsidianDirectory: local.obsidianDirectory } }));
          refresh();
        }, error => notify(error.message, true)); }} />
      {leave && <Modal title="服务设置尚未应用" showClose={false} close={() => finishLeave(false)}>
        <div className="actions modal-actions"><Button primary autoFocus onClick={() => finishLeave(false)}>留在设置</Button>
          <Button onClick={() => finishLeave(true)}>放弃并离开</Button></div>
      </Modal>}
    </div>;
}

function PreferencesSettings() {
  const { overview, notify, refresh, confirm } = useStudio();
  const state = useData<ReturnType<typeof parsePreferences>>('/preferences');
  const [draft, setDraft] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [open, setOpen] = useState(false);
  useNavigationGuard(async leaving => draft === undefined || leaving && await confirm('偏好尚未保存', '放弃并离开'));
  if (!state) return null;
  return <div data-preferences-section>
    <div className="path-item"><div className="path-label"><span>个人偏好</span>{state.rules.length > 0 && <span className="meta">已记录 {state.rules.length} 条</span>}</div>
      <Button className="text-button" aria-expanded={open} onClick={() => setOpen(!open)}>{open ? '收起' : '展开'}</Button></div>
    {open && <div className="form-stack"><TextField label="偏好原文 (.cairn/preferences.md)" lines={1} value={draft ?? state.raw} onChange={setDraft} />
    <div className="actions"><Button primary disabled={busy || draft === undefined || overview?.usingExampleContent} onClick={async () => {
      setBusy(true);
      try { await api('/preferences', 'PUT', { raw: draft }); setDraft(undefined); refresh(); }
      catch (error) { notify((error as Error).message, true); }
      finally { setBusy(false); }
    }}>保存</Button></div></div>}
  </div>;
}

export function SettingsView() {
  const [site, setSite] = useDataState<Entry<'site'>>(entryPath('site'));
  const settings = useData<ClientSettings>('/settings');
  const [workspace, setWorkspace] = useState(false);
  const open = () => setWorkspace(true);
  return <>
    {site && settings ? <SettingsEditor initial={site} initialLocal={settings} updateSite={setSite} openWorkspace={open} /> : <section className="settings-stack">
      <Header title="设置" />
      <WorkspaceSettings open={open} hasSite={!!site} />
    </section>}
    {workspace && <WorkspaceDialog title="切换内容文件夹" close={() => setWorkspace(false)} />}
  </>;
}

function TrashRow() {
  const [open, setOpen] = useState(false);
  return <div className="path-item"><div className="path-label"><span>回收站</span></div><Button className="text-button" onClick={() => setOpen(true)}>查看</Button>
    {open && <TrashDialog close={() => setOpen(false)} />}</div>;
}

function TrashDialog({ close }: { close(): void }) {
  const { notify, refresh, overview, confirm } = useStudio();
  const entries = useData<{ id: string; label: string; deletedAt: string }[]>('/trash');
  async function restore(id: string) {
    try { await api(`/trash/${encodeURIComponent(id)}/restore`, 'POST'); refresh('workspace'); notify('已恢复'); }
    catch (error) { notify((error as Error).message, true); }
  }
  async function clear() {
    if (!await confirm('永久删除回收站中的内容？', '清空回收站')) return;
    try { await api('/trash', 'DELETE'); refresh('workspace'); notify('已清空回收站'); }
    catch (error) { notify((error as Error).message, true); }
  }
  return <Modal title="回收站" close={close} tools={!!entries?.length && <Button disabled={overview?.usingExampleContent} onClick={() => void clear()}>清空</Button>}>
    {entries?.length === 0 && <p className="empty">回收站为空</p>}
    <ul className="rows">{entries?.map(entry => <li className="split" key={entry.id}><span>{entry.label}</span>
      <Button onClick={() => void restore(entry.id)}>恢复</Button></li>)}</ul>
  </Modal>;
}
