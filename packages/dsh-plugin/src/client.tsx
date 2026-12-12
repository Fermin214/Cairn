import { useCallback, useEffect, useRef, useState } from 'react';
import { Button, Input, Modal, Tag } from '@deepseek-ai/dsh-client-ui-primitives';
import { buildStudioSwitchUrl, openCairn } from './client-helpers.ts';
import type { CairnViewState, DshSidebarRight } from './client-helpers.ts';

export { openCairn, buildStudioSwitchUrl, mapPreviewToStudioHash } from './client-helpers.ts';
export const CAIRN_PACKAGE_ID = 'cairn-dsh-plugin';
export const CAIRN_ROW_CONFIG_KEY = 'cairn-dsh-plugin#cairn';
export const CAIRN_TAB_ID = 'cairn-dsh-plugin/preview';
export const CAIRN_TAB_KIND = 'cairn';

type ConfigFormSnapshot = {
  status: string;
  value?: Record<string, unknown>;
  revision?: number;
  writable: boolean;
};

type ConfigFormHandle = {
  getSnapshot(): ConfigFormSnapshot;
  subscribe(listener: () => void): () => void;
  mutate(ops: Array<{ op: 'set'; path: readonly string[]; value: unknown }>, revision?: number): Promise<void>;
};

type QuoteSummary = {
  label: string;
  title: string;
  detail?: string;
  body: string;
};

type ConversationScope = {
  get?(service: string): {
    input?: {
      for(actx: unknown): {
        insertQuote?(text: string, summary?: QuoteSummary): boolean;
      };
    };
  };
};

type ClientContext = {
  effect(setup: () => void | (() => void), label?: string): void;
  inject(deps: string[], callback: (scope: ClientContext) => void): void;
  get(name: string): unknown;
  slots?: {
    inject(slot: string, setup: () => () => void): () => void;
    register(options: Record<string, unknown>, component: unknown): () => void;
  };
  shortcuts?: {
    register(command: Record<string, unknown>): () => void;
  };
  sidebarRight?: DshSidebarRight;
  sidebarRightTabs?: {
    get?(kind: string): unknown;
    register(definition: Record<string, unknown>): () => void;
  };
  configForms?: {
    get(namespace: string): ConfigFormHandle;
    whileServed(namespaces: string[], setup: (served: Set<string>) => () => void): () => void;
  };
  uiSession?: {
    adapter?: {
      current?: {
        getSnapshot(): { key?: string };
        subscribe(listener: () => void): () => void;
      };
    };
  };
  sessions?: {
    scope(id: string): ConversationScope | undefined;
  };
  pluginNavigation?: {
    openBundle(name: string): void;
  };
};

type DiscoveredSite = { directory: string; name: string; active: boolean };
type CairnProposalSummary = { id: string; label?: string; count?: number; changes?: unknown[] };
type CairnSelection = {
  target: Record<string, unknown>;
  baseRevision: string;
  displayedLocale: 'zh' | 'en';
  label?: string;
  sharedAt?: number;
};

type CairnStatusReply = {
  configured: boolean;
  ready: boolean;
  programDirectory: string;
  contentDirectory: string;
  node: string;
  running?: boolean;
  studioUrl?: string;
  site?: { name?: string; url?: string | null; bilingual?: boolean; publication?: string; counts?: { articles: number; gallery: number } };
  selection?: CairnSelection | null;
  viewState?: CairnViewState;
  proposals?: CairnProposalSummary[];
  discovered: { programDirectory?: string; contentDirectory?: string; sites: DiscoveredSite[] };
  message?: string;
};

type ConfigPageProps = {
  view?: 'summary' | 'page';
  form?: {
    state: ConfigFormSnapshot;
    mutate(ops: Array<{ op: 'set'; path: readonly string[]; value: unknown }>, revision?: number): Promise<void>;
  };
  getStatus: () => Promise<CairnStatusReply>;
  getFormHandle: () => ConfigFormHandle | undefined;
  openCairnPreview: () => void;
};

type ActivationProps = {
  packageName: string;
  onDismiss: () => void;
  onOpenDetails: () => void;
  getStatus: () => Promise<CairnStatusReply>;
  openCairnPreview: () => void;
};

type SidebarPaneProps = {
  sessionId?: string;
  useTabInfo?: () => { tab?: { id?: string; sessionId?: string } };
  callApi: (action: string, payload?: Record<string, unknown>) => Promise<Record<string, unknown>>;
  openBrowserTab: (url: string) => void;
  openPluginConfig: () => void;
  shareToComposer: (sessionId: string | undefined, selection: CairnSelection) => boolean;
};

const apiRoute = () => new URL('api/cairn', typeof document !== 'undefined' ? document.baseURI : 'http://127.0.0.1/').href;

async function callCairnApi<T = Record<string, unknown>>(action: string, payload: Record<string, unknown> = {}): Promise<T> {
  const response = await fetch(apiRoute(), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action, ...payload }),
  });
  const data = await response.json().catch(() => ({})) as T & { message?: string };
  if (!response.ok) throw new Error(data.message || `HTTP ${response.status}`);
  return data;
}

function CairnConfigPanel(props: ConfigPageProps) {
  const { view, form: pageForm, getStatus, getFormHandle, openCairnPreview } = props;
  const [status, setStatus] = useState<CairnStatusReply>();
  const [programDir, setProgramDir] = useState('');
  const [contentDir, setContentDir] = useState('');
  const [nodeBin, setNodeBin] = useState('node');
  const [saving, setSaving] = useState(false);
  const [feedback, setFeedback] = useState<{ text: string; tone: 'success' | 'danger' | 'info' }>();
  const [formSnap, setFormSnap] = useState<ConfigFormSnapshot | undefined>(() => pageForm?.state ?? getFormHandle()?.getSnapshot());
  const seeded = useRef(false);

  const loadStatus = useCallback(async (seedFields = false) => {
    try {
      const next = await getStatus();
      setStatus(next);
      if (seedFields) {
        const saved = formSnap?.value;
        setProgramDir(String(saved?.programDirectory ?? '') || next.programDirectory || next.discovered.programDirectory || '');
        setContentDir(String(saved?.contentDirectory ?? '') || next.contentDirectory || next.discovered.contentDirectory || '');
        setNodeBin(String(saved?.node ?? '') || next.node || 'node');
      }
    } catch (error) {
      setFeedback({ text: error instanceof Error ? error.message : '读取站点状态失败', tone: 'danger' });
    }
  }, [getStatus, formSnap?.value]);

  useEffect(() => {
    if (view === 'summary') return;
    const handle = getFormHandle();
    if (!handle) {
      if (!seeded.current) { seeded.current = true; void loadStatus(true); }
      return;
    }
    const sync = () => setFormSnap(handle.getSnapshot());
    sync();
    const off = handle.subscribe(sync);
    if (!seeded.current) { seeded.current = true; void loadStatus(true); }
    return off;
  }, [view, getFormHandle, loadStatus]);

  if (view === 'summary') return '管理本机 Cairn 程序与站点目录、自动发现与快捷预览入口。';

  async function saveConfig(nextProgram = programDir, nextContent = contentDir, nextNode = nodeBin) {
    setSaving(true);
    setFeedback(undefined);
    try {
      const handle = getFormHandle();
      const snap = pageForm?.state ?? handle?.getSnapshot();
      const mutate = pageForm?.mutate ?? (handle ? (ops: Array<{ op: 'set'; path: readonly string[]; value: unknown }>, rev?: number) => handle.mutate(ops, rev) : undefined);
      if (mutate && snap?.writable) {
        await mutate([
          { op: 'set', path: ['programDirectory'], value: nextProgram.trim() },
          { op: 'set', path: ['contentDirectory'], value: nextContent.trim() },
          { op: 'set', path: ['node'], value: nextNode.trim() || 'node' },
        ], snap.revision);
      } else {
        await callCairnApi('save-setup', {
          programDirectory: nextProgram.trim(),
          contentDirectory: nextContent.trim(),
          node: nextNode.trim() || 'node',
        });
      }
      await loadStatus(false);
      setFeedback({ text: '已保存配置并即时生效。', tone: 'success' });
    } catch (error) {
      setFeedback({ text: error instanceof Error ? error.message : '保存失败', tone: 'danger' });
    } finally {
      setSaving(false);
    }
  }

  return (
    <div style={{ display: 'grid', gap: 16 }}>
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
                <span style={{ fontSize: 13 }}>
                  <strong>{site.name}</strong> · <code style={{ fontSize: 12 }}>{site.directory}</code>
                </span>
                <Button size="sm" variant="outline" disabled={saving} onClick={() => {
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
        <label style={{ display: 'grid', gap: 4, fontSize: 13 }}>
          <span>Cairn 程序目录（包含 studio/start.ts）</span>
          <Input value={programDir} placeholder="例如 /home/dev/projects/Cairn 或 C:\\Projects\\Cairn"
            onChange={event => setProgramDir(event.target.value)} />
        </label>
        <label style={{ display: 'grid', gap: 4, fontSize: 13 }}>
          <span>Cairn 站点内容目录（包含 site.json）</span>
          <Input value={contentDir} placeholder="例如 /home/dev/Cairn Site 或 C:\\Users\\你的名字\\Cairn Site"
            onChange={event => setContentDir(event.target.value)} />
        </label>
        <label style={{ display: 'grid', gap: 4, fontSize: 13 }}>
          <span>Node 可执行命令</span>
          <Input value={nodeBin} placeholder="node" onChange={event => setNodeBin(event.target.value)} />
        </label>
      </div>

      {feedback && <p role="status" style={{ margin: 0, fontSize: 13, color: feedback.tone === 'danger' ? 'var(--dsw-alias-text-danger, #c63b3b)' : 'var(--dsw-alias-text-secondary, inherit)' }}>{feedback.text}</p>}

      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
        <Button variant="primary" size="sm" disabled={saving}
          onClick={() => void saveConfig()}>{saving ? '保存中…' : '保存配置'}</Button>
        <Button variant="outline" size="sm" onClick={() => void loadStatus(true)}>重新扫描本机站点</Button>
        <Button variant="outline" size="sm" onClick={openCairnPreview}>打开侧栏预览</Button>
      </div>
    </div>
  );
}

function CairnActivationDialog(props: ActivationProps) {
  const { onDismiss, onOpenDetails, getStatus, openCairnPreview } = props;
  const [status, setStatus] = useState<CairnStatusReply>();

  useEffect(() => {
    void getStatus().then(setStatus).catch(() => {});
  }, [getStatus]);

  return (
    <Modal open onClose={onDismiss} title="Cairn 个人站点已启用" closeLabel="关闭"
      description={status?.ready
        ? `已发现站点：${status.contentDirectory}。可直接在右侧栏打开预览与选区助手，或按下 Ctrl/Cmd+Alt+O 随时呼出。`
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

function CairnSidebarPane(props: SidebarPaneProps) {
  const tabInfo = props.useTabInfo?.();
  const activeSessionId = props.sessionId ?? tabInfo?.tab?.sessionId;

  const [status, setStatus] = useState<CairnStatusReply>();
  const [mode, setMode] = useState<'preview' | 'studio'>('preview');
  const [frameUrl, setFrameUrl] = useState('');
  const [activeProposal, setActiveProposal] = useState<string>();
  const [proposals, setProposals] = useState<CairnProposalSummary[]>([]);
  const [selection, setSelection] = useState<CairnSelection | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [composerFeedback, setComposerFeedback] = useState('');
  const lastQuotedRevision = useRef('');
  const iframeRef = useRef<HTMLIFrameElement>(null);

  const syncSelection = useCallback((sel: CairnSelection | null) => {
    setSelection(sel);
    if (!sel) {
      lastQuotedRevision.current = '';
      setComposerFeedback('');
      return;
    }
    const token = `${sel.baseRevision}:${sel.sharedAt ?? ''}:${JSON.stringify(sel.target)}`;
    if (token !== lastQuotedRevision.current) {
      lastQuotedRevision.current = token;
      const ok = props.shareToComposer(activeSessionId, sel);
      setComposerFeedback(ok ? '已填入对话输入框' : '未自动填入，请切回可输入对话窗口后点「引用到聊天」');
    }
  }, [activeSessionId, props]);

  const refreshLive = useCallback(async (ensurePreview = false, proposal?: string, targetMode = mode) => {
    if (ensurePreview) setBusy(true);
    setError('');
    try {
      const next = await props.callApi('status', { sessionId: activeSessionId }) as CairnStatusReply;
      setStatus(next);
      setProposals(next.proposals ?? []);
      const sel = next.selection ?? null;
      syncSelection(sel);
      if (ensurePreview || targetMode === 'preview') {
        const preview = await props.callApi('preview', {
          sessionId: activeSessionId,
          ...(proposal ? { proposal } : {}),
          ...(targetMode === 'preview' && next.viewState?.route !== undefined ? { route: next.viewState.locale === 'en' ? `en/${next.viewState.route}` : next.viewState.route } : {}),
          ...(targetMode === 'preview' && next.viewState?.scrollY ? { scrollY: next.viewState.scrollY } : {}),
        }) as { url: string; studioUrl: string; proposals?: CairnProposalSummary[]; viewState?: CairnViewState };
        if (targetMode === 'preview') setFrameUrl(preview.url);
        else setFrameUrl(buildStudioSwitchUrl(preview.studioUrl, preview.viewState ?? next.viewState, sel));
        if (Array.isArray(preview.proposals)) setProposals(preview.proposals);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : '连接 Cairn 失败');
    } finally {
      if (ensurePreview) setBusy(false);
    }
  }, [activeSessionId, mode, props, syncSelection]);

  useEffect(() => {
    void refreshLive(true, activeProposal, mode);
    const timer = setInterval(() => {
      void props.callApi('status', { sessionId: activeSessionId }).then((next: Record<string, unknown>) => {
        const s = next as CairnStatusReply;
        setStatus(s);
        setProposals(s.proposals ?? []);
        syncSelection(s.selection ?? null);
      }).catch(() => {});
    }, 1800);
    return () => {
      clearInterval(timer);
      void props.callApi('end-session', { sessionId: activeSessionId }).catch(() => {});
    };
  }, [activeSessionId]);

  async function switchMode(nextMode: 'preview' | 'studio') {
    setBusy(true);
    setError('');
    try {
      const latest = await props.callApi('selection', { sessionId: activeSessionId }) as { viewState?: CairnViewState; selection?: CairnSelection | null };
      const view = latest.viewState ?? status?.viewState ?? {};
      if (nextMode === 'studio') {
        const studioUrl = status?.studioUrl
          || (await props.callApi('preview', { sessionId: activeSessionId }) as { studioUrl: string }).studioUrl;
        setMode('studio');
        setFrameUrl(buildStudioSwitchUrl(studioUrl, view, latest.selection ?? selection));
      } else {
        const routePrefix = view?.locale === 'en' ? `en/${view?.route ?? ''}` : (view?.route ?? '');
        const preview = await props.callApi('preview', {
          sessionId: activeSessionId,
          ...(activeProposal ? { proposal: activeProposal } : {}),
          ...(routePrefix ? { route: routePrefix } : {}),
          ...(view?.scrollY ? { scrollY: view.scrollY } : {}),
        }) as { url: string };
        setMode('preview');
        setFrameUrl(preview.url);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : '切换视图失败');
    } finally {
      setBusy(false);
    }
  }

  async function switchProposal(proposalId?: string) {
    setActiveProposal(proposalId);
    setBusy(true);
    try {
      const latest = await props.callApi('selection', { sessionId: activeSessionId }) as { viewState?: CairnViewState };
      const view = latest.viewState ?? status?.viewState;
      const routePrefix = view?.locale === 'en' ? `en/${view?.route ?? ''}` : view?.route;
      const preview = await props.callApi('preview', {
        sessionId: activeSessionId,
        ...(proposalId ? { proposal: proposalId } : {}),
        ...(routePrefix ? { route: routePrefix } : {}),
        ...(view?.scrollY ? { scrollY: view.scrollY } : {}),
      }) as { url: string; proposals?: CairnProposalSummary[] };
      setMode('preview');
      setFrameUrl(preview.url);
      if (Array.isArray(preview.proposals)) setProposals(preview.proposals);
    } catch (err) {
      setError(err instanceof Error ? err.message : '切换提案失败');
    } finally {
      setBusy(false);
    }
  }

  async function handleClearSelection() {
    lastQuotedRevision.current = '';
    setSelection(null);
    setComposerFeedback('');
    iframeRef.current?.contentWindow?.postMessage({ type: 'cairn:selection-cleared', session: activeSessionId }, '*');
    await props.callApi('selection', { sessionId: activeSessionId, clear: true }).catch(() => {});
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0, gap: 6, padding: 8, boxSizing: 'border-box' }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6, flexWrap: 'wrap' }}>
        <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
          <Button size="sm" variant={mode === 'preview' ? 'primary' : 'outline'} disabled={busy}
            onClick={() => void switchMode('preview')}>站点预览</Button>
          <Button size="sm" variant={mode === 'studio' ? 'primary' : 'outline'} disabled={busy}
            onClick={() => void switchMode('studio')}>完整工作台</Button>
        </div>
        <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
          {frameUrl && <Button size="sm" variant="ghost" onClick={() => props.openBrowserTab(frameUrl)}>在浏览器标签打开</Button>}
          <Button size="sm" variant="ghost" onClick={() => void refreshLive(true, activeProposal, mode)} disabled={busy}>刷新</Button>
          <Button size="sm" variant="ghost" onClick={props.openPluginConfig}>设置</Button>
        </div>
      </div>

      {proposals.length > 0 && (
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', padding: '4px 6px', borderRadius: 6, border: '1px solid var(--dsw-alias-border-default, rgba(128,128,128,0.22))' }}>
          <span style={{ fontSize: 12 }}>提案对照：</span>
          <Button size="sm" variant={!activeProposal ? 'primary' : 'outline'} disabled={busy}
            onClick={() => void switchProposal(undefined)}>原版</Button>
          {proposals.map((item, idx) => (
            <Button key={item.id} size="sm" variant={activeProposal === item.id ? 'primary' : 'outline'} disabled={busy}
              onClick={() => void switchProposal(item.id)}>{item.label || `方案 ${idx + 1}`}</Button>
          ))}
          {activeProposal && (
            <>
              <Button size="sm" variant="outline" disabled={busy} onClick={() => {
                setBusy(true);
                void props.callApi('apply', { id: activeProposal, sessionId: activeSessionId })
                  .then(() => switchProposal(undefined))
                  .finally(() => setBusy(false));
              }}>采纳此方案</Button>
              <Button size="sm" variant="ghost" disabled={busy} onClick={() => {
                setBusy(true);
                void props.callApi('discard', { id: activeProposal, sessionId: activeSessionId })
                  .then(() => switchProposal(undefined))
                  .finally(() => setBusy(false));
              }}>放弃</Button>
            </>
          )}
        </div>
      )}

      {selection && (
        <div role="status" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, padding: '6px 8px', borderRadius: 6, background: 'var(--dsw-alias-bg-secondary, rgba(47,94,78,0.08))', fontSize: 12.5 }}>
          <span>
            <strong>已交给助手：{selection.label || '页面对象'}</strong>
            {composerFeedback ? ` · ${composerFeedback}` : ''}
          </span>
          <div style={{ display: 'flex', gap: 4 }}>
            <Button size="sm" variant="outline" onClick={() => {
              const ok = props.shareToComposer(activeSessionId, selection);
              setComposerFeedback(ok ? '已填入对话输入框' : '请切换到可输入对话窗口');
            }}>引用到聊天</Button>
            <Button size="sm" variant="ghost" aria-label="清除已交给助手的选区" onClick={() => void handleClearSelection()}>×</Button>
          </div>
        </div>
      )}

      {error && (
        <div role="alert" style={{ padding: 8, borderRadius: 6, fontSize: 12.5, border: '1px solid var(--dsw-alias-text-danger, #c63b3b)' }}>
          {error}{' '}
          <Button size="sm" variant="outline" onClick={props.openPluginConfig}>打开插件设置</Button>
        </div>
      )}

      {frameUrl ? (
        <iframe ref={iframeRef} src={frameUrl} title="Cairn 预览" style={{ flex: 1, width: '100%', minHeight: 320, border: '1px solid var(--dsw-alias-border-default, rgba(128,128,128,0.22))', borderRadius: 8, background: 'var(--dsw-alias-bg-primary, #fff)' }} />
      ) : (
        <div style={{ padding: 16, fontSize: 13 }}>正在连接本机 Cairn 站点…</div>
      )}
    </div>
  );
}

export const inject = ['slots'];

export function apply(ctx: ClientContext) {
  const getStatus = () => callCairnApi<CairnStatusReply>('status', {
    sessionId: ctx.uiSession?.adapter?.current?.getSnapshot().key,
  });

  const openCairnPreview = () => {
    const right = ctx.sidebarRight;
    if (!right) return;
    if (ctx.sidebarRightTabs?.get?.(CAIRN_TAB_KIND)) {
      right.openTab(CAIRN_TAB_KIND, {});
      return;
    }
    const url = globalThis.prompt?.('输入 Cairn 预览地址（例如 http://127.0.0.1:4323）');
    if (url) openCairn(right, url);
  };

  const shareToComposer = (sessionId: string | undefined, selection: CairnSelection): boolean => {
    const targetSession = sessionId ?? ctx.uiSession?.adapter?.current?.getSnapshot().key;
    if (!targetSession || !ctx.sessions) return false;
    const actx = ctx.sessions.scope(targetSession);
    const input = actx?.get?.('conversation')?.input?.for(actx);
    if (!input?.insertQuote) return false;
    const label = selection.label || String(selection.target.field ?? '页面选区');
    const quoteText = `Cairn 页面选区「${label}」\n\`\`\`json\n${JSON.stringify({ target: selection.target, baseRevision: selection.baseRevision })}\n\`\`\``;
    return input.insertQuote(quoteText, {
      label: `Cairn：${label}`,
      title: `已选择页面对象：${label}`,
      detail: `版本 ${selection.baseRevision.slice(0, 8)}`,
      body: label,
    });
  };

  ctx.inject(['slots', 'sidebarRight', 'sidebarRightTabs'], scope => {
    scope.effect(() => scope.sidebarRightTabs!.register({
      id: CAIRN_TAB_ID,
      kind: CAIRN_TAB_KIND,
      priority: 'extension',
      keepMounted: true,
      title: () => 'Cairn 预览',
      guide: [{
        id: 'open',
        commandId: 'cairn.open',
        order: 25,
        title: () => '打开 Cairn 站点预览',
        description: () => '侧栏预览与完整工作台切换、多提案对比及页面点选',
      }],
    }), 'cairn: sidebar tab definition');

    scope.effect(() => scope.slots!.inject('sidebar.right.pane.tab', () => scope.slots!.register({
      name: 'sidebar.right.pane.tab',
      key: CAIRN_TAB_ID,
      inject: (sessionId?: string) => ({
        sessionId,
        callApi: callCairnApi,
        openBrowserTab: (url: string) => { if (scope.sidebarRight) openCairn(scope.sidebarRight, url); },
        openPluginConfig: () => { ctx.pluginNavigation?.openBundle(CAIRN_PACKAGE_ID); },
        shareToComposer,
      }),
    }, CairnSidebarPane)), 'cairn: sidebar tab pane');
  });

  ctx.inject(['slots'], scope => {
    const configProps = () => ({
      getStatus,
      getFormHandle: () => ctx.configForms?.get('cairn'),
      openCairnPreview,
    });

    scope.effect(() => scope.slots!.inject('plugins.bundle.config', () => scope.slots!.register({
      name: 'plugins.bundle.config',
      key: CAIRN_PACKAGE_ID,
      inject: configProps,
    }, CairnConfigPanel)), 'cairn: bundle config');

    scope.effect(() => scope.slots!.inject('plugins.row.config', () => scope.slots!.register({
      name: 'plugins.row.config',
      key: CAIRN_ROW_CONFIG_KEY,
      inject: configProps,
    }, CairnConfigPanel)), 'cairn: row config');

    scope.effect(() => scope.slots!.inject('plugins.bundle.activation', () => scope.slots!.register({
      name: 'plugins.bundle.activation',
      key: CAIRN_PACKAGE_ID,
      inject: () => ({ getStatus, openCairnPreview }),
    }, CairnActivationDialog)), 'cairn: bundle activation');
  });

  ctx.inject(['shortcuts', 'sidebarRight'], scope => {
    scope.effect(() => scope.shortcuts!.register({
      id: 'cairn.open',
      label: () => '打开 Cairn 站点预览',
      aliases: ['cairn', 'cairn preview'],
      defaults: {
        'desktop:macos': { code: 'KeyO', modifiers: ['primary', 'alt'] },
        'desktop:windows': { code: 'KeyO', modifiers: ['primary', 'alt'] },
        'desktop:linux': { code: 'KeyO', modifiers: ['primary', 'alt'] },
        'web:macos': { code: 'KeyO', modifiers: ['primary', 'alt'] },
        'web:windows': { code: 'KeyO', modifiers: ['primary', 'alt'] },
      },
      regions: ['page', 'editable'],
      modals: [],
      resolve: ({ target }: { target: unknown }) => {
        if (!scope.sidebarRight) return { status: 'blocked', reason: '右侧栏未加载' };
        if (scope.sidebarRightTabs?.get?.(CAIRN_TAB_KIND) && scope.sidebarRight.openTabFromTarget && scope.sidebarRight.commandTarget) {
          const dest = scope.sidebarRight.commandTarget(target);
          if (dest !== undefined) {
            return { status: 'handled', run: () => scope.sidebarRight!.openTabFromTarget!(CAIRN_TAB_KIND, dest) };
          }
        }
        return { status: 'handled', run: openCairnPreview };
      },
    }), 'cairn: shortcut');
  });
}
