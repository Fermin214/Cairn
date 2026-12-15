import { useCallback, useEffect, useRef, useState } from 'react';
import { Button, Input, Modal, Tag, Tooltip } from '@deepseek-ai/dsh-client-ui-primitives/client';
import cairnSvg from '../icon.svg';
import { buildStudioSwitchUrl, mapStudioHashToPreviewRoute } from './client-helpers.ts';
import type { CairnToolEvent, CairnViewState, DshSidebarRight, StudioPreviewEntry } from './client-helpers.ts';
import type { EditTarget } from '../../shared/src/operations.ts';
import type { DshToStudioMessage, SelectionFrameMessage, StudioToDshMessage } from '../../shared/src/frame-messages.ts';

export { buildStudioSwitchUrl, mapPreviewToStudioHash, mapStudioHashToPreviewRoute } from './client-helpers.ts';
export const CAIRN_PACKAGE_ID = 'cairn-dsh-plugin';
export const CAIRN_ROW_CONFIG_KEY = 'cairn-dsh-plugin#cairn';
export const CAIRN_TAB_ID = 'cairn-dsh-plugin/preview';
export const CAIRN_TAB_KIND = 'cairn';
const workbenchTitle = 'Cairn 工作台';
const cairnPaths = [...cairnSvg.matchAll(/<path d="([^"]+)"/g)].map(([, path]) => path);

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
  sidebarRight?: DshSidebarRight & {
    mounted: { getSnapshot(): string | undefined };
  };
  layout?: {
    selectPanel(panelId: null): void;
  };
  sidebarRightTabs?: {
    get?(kind: string): unknown;
    register(definition: Record<string, unknown>): () => void;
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
};

type DiscoveredSite = { directory: string; name: string; active: boolean };
type CairnSelection = {
  target: EditTarget;
  session: string;
  shareId: number;
  route: string;
  excerpt: string;
  consumed?: boolean;
};

type CairnStatusReply = {
  generation: number;
  sources: Record<'programDirectory' | 'contentDirectory' | 'node', 'host' | 'saved' | 'discovery'>;
  ready: boolean;
  programDirectory: string;
  contentDirectory: string;
  node: string;
  running?: boolean;
  studioUrl?: string;
  site?: { id: string; name: string };
  selection?: CairnSelection | null;
  consumed?: boolean;
  viewState?: CairnViewState;
  studioKey?: string;
  discovered: { programDirectory?: string; contentDirectory?: string; sites: DiscoveredSite[] };
  message?: string;
};

type ConfigPageProps = {
  view?: 'summary' | 'page';
  getStatus: (discover?: boolean) => Promise<CairnStatusReply>;
  openCairnPreview: () => void;
};

type ActivationProps = {
  packageName: string;
  onDismiss: () => void;
  onOpenDetails: () => void;
  getStatus: (discover?: boolean) => Promise<CairnStatusReply>;
  openCairnPreview: () => void;
};

type SidebarPaneProps = {
  sessionId: string;
  callApi: (action: string, payload?: Record<string, unknown>) => Promise<Record<string, unknown>>;
  getStatus: ConfigPageProps['getStatus'];
  shareToComposer: (sessionId: string, selection: CairnSelection) => boolean;
  visible?: boolean;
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

function CairnActivationDialog(props: ActivationProps) {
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

const toolbar = { display: 'flex', alignItems: 'center', gap: 4, flexWrap: 'wrap' } as const;
const embedded = { flex: 1, width: '100%', minHeight: 0, border: '1px solid var(--dsw-alias-border-default)', borderRadius: 6 } as const;

function CairnConversationPane({ useTabInfo, ...props }: SidebarPaneProps & { useTabInfo(): { tab: { visible: boolean } } }) {
  const { tab } = useTabInfo();
  return <CairnSidebarPane {...props} visible={tab.visible} />;
}

function CairnSidebarPane({ sessionId, callApi, getStatus, shareToComposer, visible = true }: SidebarPaneProps) {
  const isVisible = useRef(visible);
  isVisible.current = visible;
  const composing = useRef(false);
  const [mode, setMode] = useState<'preview' | 'studio'>('preview');
  const [studioFrame, setStudioFrame] = useState<string>();
  const studio = useRef<HTMLIFrameElement>(null);
  const studioLocation = useRef<string>(undefined);
  const studioKey = useRef<string>(undefined);
  const [frame, setFrame] = useState<{ url: string; studioUrl: string }>();
  const [selection, setSelection] = useState<CairnSelection | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [settingsOpen, setSettingsOpen] = useState(false);
  const iframe = useRef<HTMLIFrameElement>(null);
  const connection = useRef<{ generation: number; studioUrl?: string; ready: boolean }>(undefined);
  const shared = useRef<CairnSelection | null>(null);
  const [retryQuote, setRetryQuote] = useState(false);
  const attemptedQuote = useRef<number>(undefined);
  const scope = useRef(0);
  const view = useRef<CairnViewState>(null);
  const canQuote = () => !!sessionId && isVisible.current && !document.hidden && document.hasFocus() && !composing.current;

  function syncSelection(next: CairnSelection | null) {
    const previous = shared.current;
    if (next?.shareId !== previous?.shareId) {
      attemptedQuote.current = undefined;
      setRetryQuote(false);
    }
    shared.current = next;
    setSelection(next);
    if (next?.consumed) setRetryQuote(false);
  }

  async function quote(next: CairnSelection, retry = false) {
    const identity = next.shareId;
    if (!canQuote() || next.consumed || !retry && attemptedQuote.current === identity) return;
    const revision = scope.current;
    attemptedQuote.current = identity;
    const payload = { sessionId, shareId: next.shareId };
    const claimed = await callApi('quote', { ...payload, result: 'claim' });
    if (!claimed.accepted || revision !== scope.current) return;
    let accepted = false;
    try { accepted = canQuote() && shareToComposer(sessionId, next); }
    finally {
      await callApi('quote', { ...payload, result: accepted ? 'consumed' : 'retry' });
      if (revision === scope.current) {
        if (accepted && shared.current?.shareId === next.shareId) syncSelection({ ...next, consumed: true });
        else if (!canQuote()) attemptedQuote.current = undefined;
        else setRetryQuote(true);
      }
    }
  }

  function forget() {
    syncSelection(null);
    setMode('preview'); setStudioFrame(undefined); studioLocation.current = undefined;
    studioKey.current = undefined;
    lastPreviewDestination.current = undefined;
    studioEntryHash.current = undefined;
  }

  async function showPreview(from = view.current, refresh = false, entry?: StudioPreviewEntry) {
    const revision = scope.current;
    const result = await callApi('preview', { sessionId, route: from?.locale === 'en' ? `en/${from.route ?? ''}` : from?.route, entry, scrollY: from?.scrollY, refresh });
    if (revision !== scope.current || connection.current && result.generation !== connection.current.generation) return false;
    connection.current = { generation: Number(result.generation), studioUrl: String(result.studioUrl), ready: true };
    studioKey.current = result.studioKey as string | undefined;
    const url = String(result.url);
    if (refresh && iframe.current?.src === url) iframe.current.src = url;
    setFrame({ url, studioUrl: String(result.studioUrl) });
    return true;
  }

  const lastPreviewDestination = useRef<string>(undefined);
  const studioEntryHash = useRef<string>(undefined);

  function openStudio() {
    void task(async () => {
      const revision = scope.current;
      const status = await callApi('sidebar-status', { sessionId }) as CairnStatusReply;
      if (revision !== scope.current || status.generation !== connection.current?.generation) return;
      if (status.viewState !== undefined) {
        view.current = status.viewState;
        studioKey.current = status.studioKey;
      }
      if (!frame) return;
      const selection = status.selection?.route === (view.current?.route ?? '') ? status.selection : undefined;
      const address = buildStudioSwitchUrl(frame.studioUrl, view.current, selection, studioKey.current);
      const url = new URL(address);
      const destination = `${url.hash}:${view.current?.locale ?? ''}`;
      if (!studioFrame) {
        studioEntryHash.current = url.hash;
        setStudioFrame(address);
      } else if (url.hash && (selection || destination !== lastPreviewDestination.current)) {
        studioEntryHash.current = url.hash;
        studio.current?.contentWindow?.postMessage({ type: 'cairn:studio-navigate', hash: url.hash,
          selection: selection?.target, locale: view.current?.locale, route: view.current?.route, scrollY: view.current?.scrollY } satisfies DshToStudioMessage, url.origin);
      } else {
        studioEntryHash.current = studioLocation.current && new URL(studioLocation.current).hash;
      }
      lastPreviewDestination.current = destination;
      setMode('studio');
    });
  }

  function openPreview() {
    if (mode === 'preview') return;
    const hash = studioLocation.current && new URL(studioLocation.current).hash;
    const destination = hash && hash !== studioEntryHash.current ? mapStudioHashToPreviewRoute(hash) : undefined;
    if (!destination) { setMode('preview'); return; }
    void task(async () => {
      if (await showPreview( { route: destination.route, locale: view.current?.locale }, false, destination.entry)) setMode('preview');
    });
  }

  function refreshFrame() {
    if (mode === 'preview') return void task(() => showPreview( view.current, true));
    if (studioFrame) studio.current?.contentWindow?.postMessage({ type: 'cairn:studio-refresh' } satisfies DshToStudioMessage, new URL(studioFrame).origin);
  }

  function previewAddress() {
    if (!frame || !view.current || view.current.route === undefined) return frame?.url;
    const url = new URL(frame.url);
    url.pathname = `/${view.current.locale === 'en' ? 'en/' : ''}${view.current.route.replace(/^\/+|\/+$/g, '')}`;
    return url.href;
  }

  function openWindow() {
    const url = mode === 'preview' ? previewAddress() : studioLocation.current ?? studioFrame;
    if (url) window.open(url, '_blank', 'noopener,noreferrer');
  }

  async function task(work: () => Promise<unknown>) {
    const revision = scope.current;
    setBusy(true); setError('');
    try { await work(); }
    catch (error) { if (scope.current === revision) setError((error as Error).message); }
    finally { if (scope.current === revision) setBusy(false); }
  }

  useEffect(() => {
    let mounted = true;
    let timer: ReturnType<typeof setTimeout>;
    let attempted = false;
    const beginComposition = () => { composing.current = true; };
    const endComposition = () => { composing.current = false; };
    const trackStudio = (event: MessageEvent<StudioToDshMessage>) => {
      if (event.source !== studio.current?.contentWindow || event.data?.type !== 'cairn:studio-location') return;
      const url = URL.parse(event.data.url);
      if (url?.origin === new URL(studio.current!.src).origin && event.origin === url?.origin) studioLocation.current = url.href;
    };
    window.addEventListener('message', trackStudio);
    document.addEventListener('compositionstart', beginComposition, true);
    document.addEventListener('compositionend', endComposition, true);
    async function poll() {
      try {
        const status = await callApi('sidebar-status', { sessionId, skipSelection: !canQuote() }) as CairnStatusReply;
        if (!mounted) return;
        const previous = connection.current;
        const changed = previous && previous.generation !== status.generation;
        if (changed || !status.ready) {
          scope.current++; forget(); setFrame(undefined); setBusy(false); view.current = null;
        }
        connection.current = { generation: status.generation, studioUrl: status.studioUrl, ready: status.ready };
        if (!status.ready) { setError(status.message ?? '请设置 Cairn 站点目录。'); attempted = false; return; }
        if (status.running) {
          if (!composing.current && status.selection !== undefined) {
            const selection = status.selection && { ...status.selection, consumed: status.consumed };
            syncSelection(selection);
            if (selection) await quote(selection);
          }
          if (!mounted) return;
          if (status.viewState !== undefined) {
            view.current = status.viewState;
            studioKey.current = status.studioKey;
          }
        }
        const lost = previous?.studioUrl && previous.studioUrl !== status.studioUrl;
        if (!previous || changed || !previous.ready || lost && !attempted) {
          attempted = true;
          await task(() => showPreview());
        } else if (status.running) attempted = false;
      } catch (error) { if (mounted) setError((error as Error).message); }
      finally { if (mounted) timer = setTimeout(poll, 1400); }
    }
    void poll();
    return () => {
      mounted = false; scope.current++; clearTimeout(timer); connection.current = undefined;
      window.removeEventListener('message', trackStudio);
      document.removeEventListener('compositionstart', beginComposition, true);
      document.removeEventListener('compositionend', endComposition, true);
      shared.current = null;
      void callApi('end-session', { sessionId }).catch(() => {});
    };
  }, [sessionId]);

  return <div style={{ display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0, gap: 8, padding: 8, boxSizing: 'border-box' }}>
    <div style={{ ...toolbar, justifyContent: 'space-between' }}>
      <div role="group" aria-label="Cairn 视图" style={toolbar}>
        <Button size="sm" variant={mode === 'preview' ? 'outline' : 'ghost'} aria-pressed={mode === 'preview'} disabled={busy} onClick={openPreview}>预览</Button>
        <Button size="sm" variant={mode === 'studio' ? 'outline' : 'ghost'} aria-pressed={mode === 'studio'} disabled={!frame || busy} onClick={openStudio}>工作台</Button>
      </div>
      <div style={toolbar}>
        <Button size="sm" variant="ghost" disabled={busy} onClick={refreshFrame}>刷新</Button>
        <Button size="sm" variant="ghost" disabled={!frame} onClick={openWindow}>新窗口</Button>
        <Button size="sm" variant="ghost" onClick={() => setSettingsOpen(true)}>设置</Button>
      </div>
    </div>
    {mode === 'preview' && retryQuote && selection && !selection.consumed && <div role="status" style={{ display: 'flex', alignItems: 'center', gap: 4, border: '1px solid var(--dsw-alias-border-default)', borderRadius: 6, paddingInline: 8 }}>
      <span title={selection.excerpt} style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{selection.excerpt || '页面选区'}</span>
      <Button size="sm" variant="ghost" disabled={busy} style={{ flexShrink: 0 }} onClick={() => void task(() => quote(selection, true))}>引用到聊天</Button>
      <Button size="sm" variant="ghost" style={{ borderInlineStart: '1px solid var(--dsw-alias-border-default)', flexShrink: 0 }} aria-label="清除选区" onClick={() => void task(async () => {
        const revision = scope.current;
        await callApi('selection', { sessionId, clear: true });
        if (revision !== scope.current) return;
        syncSelection(null);
        if (frame) iframe.current?.contentWindow?.postMessage({ type: 'cairn:selection-cleared' } satisfies SelectionFrameMessage, new URL(frame.url).origin);
      })}>×</Button>
    </div>}
    {error && <p role="alert" style={{ margin: 0, overflowWrap: 'anywhere' }}>{error}</p>}
    {frame && <iframe key={frame.studioUrl} ref={iframe} src={frame.url} title="Cairn 预览" style={{ ...embedded, display: mode === 'preview' ? 'block' : 'none' }} />}
    {studioFrame && <iframe ref={studio} src={studioFrame} title="Cairn 工作台" onLoad={() => {
      studio.current?.contentWindow?.postMessage({ type: 'cairn:studio-connect' } satisfies DshToStudioMessage, new URL(studioFrame).origin);
    }} style={{ ...embedded, display: mode === 'studio' ? 'block' : 'none' }} />}
    {settingsOpen && <Modal open title="Cairn 插件设置" closeLabel="关闭" onClose={() => setSettingsOpen(false)}>
      <CairnConfigPanel getStatus={getStatus} openCairnPreview={() => setSettingsOpen(false)} />
    </Modal>}
  </div>;
}

function CairnHeaderButton({ open }: { open: () => void }) {
  return <Tooltip label="打开 Cairn 工作台" side="bottom" delayMs={500}>
    <Button size="sm" variant="ghost" data-cairn-header aria-label="打开 Cairn 工作台" onClick={open}
      style={{ flexShrink: 0, width: 28, minWidth: 28, height: 28, padding: 0 }}>
      <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1"
        strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        {cairnPaths.map(path => <path key={path} d={path} vectorEffect="non-scaling-stroke" />)}
      </svg>
    </Button>
  </Tooltip>;
}

export const inject = ['slots'];

export function apply(ctx: ClientContext) {
  ctx.effect(() => {
    const style = document.createElement('style');
    style.textContent = `[data-cairn-header] { color: var(--dsw-alias-label-secondary); }
      [data-cairn-header]:is(:hover, :focus-visible) { color: var(--dsw-alias-label-primary); }`;
    document.head.append(style);
    return () => style.remove();
  }, 'cairn: header button style');
  const currentSession = () => (ctx.get('uiSession') as ClientContext['uiSession'])?.adapter?.current?.getSnapshot().key;
  const getStatus = (discover = false) => callCairnApi<CairnStatusReply>(discover ? 'discover' : 'status', {
    sessionId: currentSession(),
  });

  const openCairnPreview = () => {
    const right = ctx.get('sidebarRight') as ClientContext['sidebarRight'];
    if (!right) return;
    if (right.mounted.getSnapshot() !== undefined) {
      right.openTab(CAIRN_TAB_KIND);
      return;
    }
    (ctx.get('layout') as ClientContext['layout'])?.selectPanel(null);
    requestAnimationFrame(() => {
      if (right.mounted.getSnapshot() !== undefined) right.openTab(CAIRN_TAB_KIND);
    });
  };

  ctx.effect(() => {
    const events = new EventSource(`${apiRoute()}/events`);
    events.onmessage = ({ data }: MessageEvent<string>) => {
      const { sessionId, action } = JSON.parse(data) as CairnToolEvent;
      if (sessionId !== currentSession()) return;
      const openedKey = `cairn:opened:${sessionId}`;
      if (action !== 'preview' && sessionStorage.getItem(openedKey)) return;
      sessionStorage.setItem(openedKey, '1');
      openCairnPreview();
    };
    return () => events.close();
  }, 'cairn: tool events');

  const shareToComposer = (sessionId: string, selection: CairnSelection): boolean => {
    const sessions = ctx.get('sessions') as ClientContext['sessions'];
    const actx = sessions?.scope(sessionId);
    const input = actx?.get?.('conversation')?.input?.for(actx);
    if (!input?.insertQuote) return false;
    const label = selection.excerpt || ('field' in selection.target && selection.target.field) || '页面选区';
    const quoteText = `Cairn 页面选区「${label}」\n\`\`\`json\n${JSON.stringify({ shareId: selection.shareId, route: selection.route, target: selection.target, excerpt: selection.excerpt })}\n\`\`\``;
    return input.insertQuote(quoteText, {
      label: 'Cairn：',
      title: `已选择页面对象：${label}`,
      detail: selection.route,
      body: label,
    });
  };

  ctx.inject(['slots', 'sidebarRight', 'sidebarRightTabs'], scope => {
    scope.effect(() => scope.sidebarRightTabs!.register({
      id: CAIRN_TAB_ID,
      kind: CAIRN_TAB_KIND,
      priority: 'extension',
      keepMounted: true,
      title: () => workbenchTitle,
      guide: [{
        id: 'open',
        commandId: 'cairn.open',
        order: 25,
        title: () => '打开 Cairn 站点预览',
        description: () => '在会话旁切换站点预览和工作台，点选内容交给助手',
      }],
    }), 'cairn: sidebar tab definition');

    scope.effect(() => scope.slots!.inject('conversation.session.header.utilities', () => scope.slots!.register({
      name: 'conversation.session.header.utilities',
      id: CAIRN_PACKAGE_ID,
      inject: () => ({ open: openCairnPreview }),
    }, CairnHeaderButton)), 'cairn: conversation header');

    scope.effect(() => scope.slots!.inject('sidebar.right.pane.tab', () => scope.slots!.register({
      name: 'sidebar.right.pane.tab',
      key: CAIRN_TAB_ID,
      inject: (sessionId: string) => ({
        sessionId,
        callApi: callCairnApi,
        getStatus,
        shareToComposer,
      }),
    }, CairnConversationPane)), 'cairn: sidebar tab pane');

    scope.effect(() => scope.slots!.inject('sidebar.right.pane.tab.title', () => scope.slots!.register({
      name: 'sidebar.right.pane.tab.title',
      key: CAIRN_TAB_ID,
    }, () => <span title={workbenchTitle} style={{ paddingInlineEnd: 30 }}>{workbenchTitle}</span>)), 'cairn: sidebar tab title');
  });

  ctx.inject(['slots'], scope => {
    const configProps = () => ({
      getStatus,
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
        'desktop:macos': { code: 'KeyO', modifiers: ['primary', 'alt', 'shift'] },
        'desktop:windows': { code: 'KeyO', modifiers: ['primary', 'alt', 'shift'] },
        'desktop:linux': { code: 'KeyO', modifiers: ['primary', 'alt', 'shift'] },
        'web:macos': { code: 'KeyO', modifiers: ['primary', 'alt', 'shift'] },
        'web:windows': { code: 'KeyO', modifiers: ['primary', 'alt', 'shift'] },
      },
      regions: ['page', 'editable'],
      modals: [],
      resolve: ({ target }: { target: unknown }) => {
        if (!scope.sidebarRight) return { status: 'blocked', reason: '右侧栏未加载' };
        if ((scope.get('sidebarRightTabs') as ClientContext['sidebarRightTabs'])?.get?.(CAIRN_TAB_KIND) && scope.sidebarRight.openTabFromTarget && scope.sidebarRight.commandTarget) {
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
