import { useEffect, useRef, useState } from 'react';
import { BookOpen, Camera, FileText, Folder, Gamepad2, MessageSquare } from 'lucide-react';
import type { Section, Site } from '@cairn/shared';
import type { Entry, LocalSettings } from '../../contracts.ts';
import { api, getEntry } from '../api.ts';
import { useData, useStudio } from '../context.ts';
import { Button, Check, Header, Language, Modal, optionalText, Select, TextField, useLanguageChoice } from '../components/ui.tsx';
import { DirectoryField, directoryName } from '../components/DirectoryField.tsx';
import { ServiceToggle } from '../components/ServiceToggle.tsx';
import { useLeavePrompt } from '../components/useLeavePrompt.tsx';
import { WorkspaceDialog } from '../components/WorkspaceDialog.tsx';

const umamiModes = [['cloud', 'Umami Cloud'], ['self-hosted', '自建 Umami']] as const;
const sections = [
  ['writing', '文章', 'Writing', FileText], ['games', '游戏', 'Games', Gamepad2], ['gallery', '相册', 'Gallery', Camera],
  ['notes', '动态', 'Notes', MessageSquare], ['projects', '项目', 'Projects', Folder], ['about', '关于', 'About', BookOpen],
] as const;
const emptyR2 = { accountId: '', bucket: '', accessKeyId: '', secretAccessKey: '', publicBaseUrl: '' };
const emptyMoerise = { enabled: false, baseUrl: '', token: '', tag: '公开' };
const emptyTranslation = { baseUrl: '', apiKey: '', model: '' };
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
  const [tests, setTests] = useState<Partial<Record<Service, { text: string; pending?: boolean; error?: boolean }>>>({});
  const inFlight = useRef<Promise<boolean>>(undefined);
  const { refresh, notify, setSectionDraft } = useStudio();
  const [locale, language] = useLanguageChoice(data.bilingual);
  const { r2, moerise, translation, dashboards } = config;
  const umami = data.umami;
  const dirty = JSON.stringify([data, config]) !== JSON.stringify([base.site.data, base.local]);
  const update = (value: Partial<Site>) => setData(current => ({ ...current, ...value }));
  const updateSection = (key: Section, change: NonNullable<Site['sections']>[Section]) =>
    update({ sections: { ...data.sections, [key]: { ...data.sections?.[key], ...change } } });
  useEffect(() => { setSectionDraft(data.sections); }, [data.sections]);
  useEffect(() => () => setSectionDraft(undefined), []);

  function save(): Promise<boolean> {
    if (inFlight.current) return inFlight.current;
    const submit = async () => {
      const normalized = Object.fromEntries(Object.entries(data.sections ?? {}).map(([key, value]) => [key, { ...value, label: optionalText(value.label) }]));
      setBusy(true);
      try {
        const result = await api<typeof base>('/settings/all', 'PUT', { site: { data: { ...data, sections: normalized } }, local: config });
        setBase(result); setData(result.site.data); setConfig(result.local);
        refresh(); notify('已保存');
        return true;
      } catch (error) {
        notify((error as Error).message, true);
        return false;
      } finally { setBusy(false); }
    };
    inFlight.current = submit().finally(() => { inFlight.current = undefined; });
    return inFlight.current;
  }

  const { confirm: confirmLeave, prompt } = useLeavePrompt({ title: '设置尚未保存', dirty, busy, save,
    discard: () => { setData(base.site.data); setConfig(base.local); } });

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
    <form className="settings-stack" noValidate onSubmit={event => { event.preventDefault(); void save(); }}>
      <Header title="设置" actions={<>{language}<Button type="submit" primary disabled={busy}>保存</Button></>} />
      <div className="form-stack">
        <div className="columns"><TextField label="站点名称" value={data.name} onChange={name => update({ name })} required />
          <TextField label="公开主站域名" type="url" value={data.url} onChange={url => update({ url })} required /></div>
        <div className="actions setting-checks"><Check label="启用英文版（双语站）" value={data.bilingual} onChange={bilingual => update({ bilingual })} />
          <Check label="文章显示预计阅读时间" value={data.showReadTime} onChange={showReadTime => update({ showReadTime })} /></div>
      </div>
      <section className="paper-section form-stack"><h2>导航栏目</h2>
        <div className="nav-settings">{sections.map(([key, zh, en, Icon]) => {
          const section = data.sections?.[key];
          return <div className="nav-setting" key={key}>
            <input type="checkbox" aria-label={`显示${zh}`} checked={section?.enabled !== false} onChange={event => updateSection(key, { enabled: event.target.checked })} />
            <Icon size={18} aria-hidden="true" />
            <input aria-label={`${zh}显示名`} placeholder={locale === 'en' ? en : zh} value={section?.label?.[locale] ?? ''}
              onChange={event => updateSection(key, { label: { ...section?.label, [locale]: event.target.value } })} />
          </div>;
        })}</div>
      </section>
      <ServiceToggle title="Artalk 评论" label="启用 Artalk" enabled={!!data.artalk} onChange={enabled => update({ artalk: enabled ? {} : undefined })}>
        {data.artalk && <>
          <div className="columns"><TextField label="Artalk 服务地址" type="url" value={data.artalk.server}
            onChange={server => update({ artalk: { ...data.artalk, server: server || undefined } })} />
            <TextField label="站点标识" value={data.artalk.site} onChange={site => update({ artalk: { ...data.artalk, site: site || undefined } })} /></div>
          <TextField label="Artalk 后台地址" type="url" placeholder="选填" value={dashboards?.artalk} onChange={url => setDashboard('artalk', url)} />
        </>}
      </ServiceToggle>
      <ServiceToggle title="Umami 访问统计" label="启用 Umami" enabled={umami.mode !== 'disabled'} onChange={enabled => update({ umami: enabled ? { mode: 'cloud', websiteId: '' } : { mode: 'disabled' } })}>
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
      <ServiceToggle title="Cloudflare R2 媒体存储" label="启用 R2" enabled={!!r2} onChange={enabled => setConfig({ ...config, r2: enabled ? emptyR2 : undefined })}>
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
      <ServiceToggle title="Moerise 导入" label="启用 Moerise 导入" enabled={!!moerise?.enabled} onChange={enabled => setConfig({ ...config, moerise: { ...(moerise ?? emptyMoerise), enabled } })}>
        {moerise?.enabled && <><div className="columns"><TextField label="Moerise 服务地址" type="url" value={moerise.baseUrl} onChange={baseUrl => setConfig({ ...config, moerise: { ...moerise, baseUrl } })} />
          <TextField label="只读令牌" type="password" autoComplete="off" value={moerise.token} onChange={token => setConfig({ ...config, moerise: { ...moerise, token } })} />
          <TextField label="导入标签" value={moerise.tag} onChange={tag => setConfig({ ...config, moerise: { ...moerise, tag } })} />
        </div>{connection('moerise')}</>}
      </ServiceToggle>
      {data.bilingual && <ServiceToggle title="英文翻译服务" label="启用英文翻译" enabled={!!translation} onChange={enabled => setConfig({ ...config, translation: enabled ? emptyTranslation : undefined })}>
        {translation && <><div className="columns"><TextField label="翻译接口地址" type="url" value={translation.baseUrl} onChange={baseUrl => setConfig({ ...config, translation: { ...translation, baseUrl } })} />
          <TextField label="翻译密钥" type="password" autoComplete="off" value={translation.apiKey} onChange={apiKey => setConfig({ ...config, translation: { ...translation, apiKey } })} />
          <TextField label="模型名称" value={translation.model} onChange={model => setConfig({ ...config, translation: { ...translation, model } })} />
        </div>{connection('translation')}</>}
      </ServiceToggle>}
      <WorkspacePaths open={async () => { if (await confirmLeave()) openWorkspace(); }} obsidian={config.obsidianDirectory}
        onObsidian={obsidianDirectory => setConfig({ ...config, obsidianDirectory })} />
    </form>
    {prompt}
  </Language.Provider>;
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
