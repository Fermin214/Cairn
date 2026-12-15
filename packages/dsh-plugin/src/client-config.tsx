import { useCallback, useEffect, useState } from 'react';
import { Button, Input, Modal, Tag } from '@deepseek-ai/dsh-client-ui-primitives/client';
import { callCairnApi } from './client-helpers.ts';
import type { CairnStatusReply, GetStatus } from './client-helpers.ts';

type ConfigPageProps = {
  view?: 'summary' | 'page';
  getStatus: GetStatus;
  openCairnPreview: () => void;
};

type ActivationProps = {
  packageName: string;
  onDismiss: () => void;
  onOpenDetails: () => void;
  getStatus: GetStatus;
  openCairnPreview: () => void;
};

export function CairnConfigPanel(props: ConfigPageProps) {
  const { view, getStatus, openCairnPreview } = props;
  const [status, setStatus] = useState<CairnStatusReply>();
  const [programDir, setProgramDir] = useState('');
  const [contentDir, setContentDir] = useState('');
  const [nodeBin, setNodeBin] = useState('node');
  const [saving, setSaving] = useState(false);
  const [feedback, setFeedback] = useState<{ text: string; tone: 'success' | 'danger' | 'info' }>();
  const loadStatus = useCallback(async (discover = false) => {
    const next = await getStatus(discover);
    setStatus(next);
    setProgramDir(next.programDirectory);
    setContentDir(next.contentDirectory);
    setNodeBin(next.node);
    return next;
  }, [getStatus]);

  useEffect(() => {
    if (view === 'summary') return;
    void loadStatus().catch(error => setFeedback({ text: error.message, tone: 'danger' }));
  }, [view, loadStatus]);

  if (view === 'summary') return '管理本机 Cairn 程序与站点目录、自动发现与快捷预览入口。';

  async function saveConfig(nextProgram = programDir, nextContent = contentDir, nextNode = nodeBin) {
    setSaving(true);
    setFeedback(undefined);
    try {
      await callCairnApi('save-setup', { programDirectory: nextProgram, contentDirectory: nextContent, node: nextNode });
      await loadStatus();
      setFeedback({ text: '已保存配置', tone: 'success' });
    } catch (error) {
      setFeedback({ text: error instanceof Error ? error.message : '保存失败', tone: 'danger' });
    } finally {
      setSaving(false);
    }
  }

  const source = (field: keyof CairnStatusReply['sources']) => ({ host: '宿主配置', saved: '插件设置', discovery: '自动发现' }[status?.sources[field] ?? 'discovery']);
  const locked = (field: keyof CairnStatusReply['sources']) => status?.sources[field] === 'host';
  const configField = { display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 4, fontSize: 13 };
  return (
    <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 16 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
        <Tag tone={status?.ready ? 'success' : 'warning'}>{status?.ready ? '已就绪' : '待配置目录'}</Tag>
        {status?.running && <Tag tone="info">本机工作台运行中</Tag>}
        {status?.site?.name && <Tag tone="neutral">当前站点：{status.site.name}</Tag>}
      </div>

      {status?.discovered.sites.length ? (
        <div style={{ display: 'grid', gap: 8, padding: 12, borderRadius: 8, border: '1px solid var(--dsw-alias-border-default, rgba(128,128,128,0.22))' }}>
          <div style={{ fontSize: 13, fontWeight: 500 }}>本机自动发现的 Cairn 站点</div>
          <div style={{ display: 'grid', gap: 6 }}>
            {status.discovered.sites.map(site => (
              <div key={site.directory} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                <span style={{ fontSize: 13, minWidth: 0, overflowWrap: 'anywhere' }}>
                  <strong>{site.name}</strong> · <code style={{ fontSize: 12 }}>{site.directory}</code>
                </span>
                <Button size="sm" variant="outline" disabled={saving || locked('contentDirectory')} onClick={() => {
                  const prog = status.discovered.programDirectory || programDir;
                  setProgramDir(prog);
                  setContentDir(site.directory);
                  void saveConfig(prog, site.directory, nodeBin);
                }}>设为当前站点</Button>
              </div>
            ))}
          </div>
        </div>
      ) : null}

      <div style={{ display: 'grid', gap: 10 }}>
        <label style={configField}>
          <span>Cairn 程序目录 · {source('programDirectory')}</span>
          <Input readOnly={locked('programDirectory')} value={programDir} placeholder="例如 /home/dev/projects/Cairn 或 C:\\Projects\\Cairn"
            onChange={event => setProgramDir(event.target.value)} />
        </label>
        <label style={configField}>
          <span>Cairn 站点目录 · {source('contentDirectory')}</span>
          <Input readOnly={locked('contentDirectory')} value={contentDir} placeholder="例如 /home/dev/Cairn Site 或 C:\\Users\\你的名字\\Cairn Site"
            onChange={event => setContentDir(event.target.value)} />
        </label>
        <label style={configField}>
          <span>Node 命令 · {source('node')}</span>
          <Input readOnly={locked('node')} value={nodeBin} placeholder="node" onChange={event => setNodeBin(event.target.value)} />
        </label>
      </div>

      {status?.message && !feedback && <p role="status" style={{ margin: 0 }}>{status.message}</p>}
      {feedback && <p role="status" style={{ margin: 0, fontSize: 13, color: feedback.tone === 'danger' ? 'var(--dsw-alias-text-danger, #c63b3b)' : 'var(--dsw-alias-text-secondary, inherit)' }}>{feedback.text}</p>}

      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
        <Button variant="primary" size="sm" disabled={saving}
          onClick={() => void saveConfig()}>{saving ? '保存中…' : '保存配置'}</Button>
        <Button variant="outline" size="sm" onClick={() => void loadStatus(true).catch(error => setFeedback({ text: error.message, tone: 'danger' }))}>重新扫描本机站点</Button>
        <Button variant="outline" size="sm" onClick={openCairnPreview}>打开侧栏预览</Button>
      </div>
    </div>
  );
}

export function CairnActivationDialog(props: ActivationProps) {
  const { onDismiss, onOpenDetails, getStatus, openCairnPreview } = props;
  const [status, setStatus] = useState<CairnStatusReply>();

  useEffect(() => {
    void getStatus().then(setStatus).catch(() => {});
  }, [getStatus]);

  return (
    <Modal open onClose={onDismiss} title="Cairn 个人站点已启用" closeLabel="关闭"
      description={status?.ready
        ? `已发现站点：${status.contentDirectory}。可直接在右侧栏打开预览与选区助手，或按下 Ctrl/Cmd+Alt+Shift+O 随时呼出。`
        : '请先填写本机 Cairn 程序目录与站点内容目录，或点击自动发现扫描站点。'}
      footer={(
        <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
          <Button variant="outline" size="sm" onClick={onDismiss}>稍后</Button>
          <Button variant="outline" size="sm" onClick={onOpenDetails}>插件配置</Button>
          {status?.ready && <Button variant="primary" size="sm" onClick={() => { onDismiss(); openCairnPreview(); }}>打开侧栏预览</Button>}
        </div>
      )}
    />
  );
}
