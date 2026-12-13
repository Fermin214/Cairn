import { useCallback, useEffect, useRef, useState } from 'react';
import { Button, Input, Modal, Tag } from '@deepseek-ai/dsh-client-ui-primitives/client';
import { buildStudioSwitchUrl, mapStudioHashToPreviewRoute } from './client-helpers.ts';
import type { CairnViewState, DshSidebarRight, StudioPreviewEntry } from './client-helpers.ts';

export { openCairn, buildStudioSwitchUrl, mapPreviewToStudioHash, mapStudioHashToPreviewRoute } from './client-helpers.ts';
export const CAIRN_PACKAGE_ID = 'cairn-dsh-plugin';
export const CAIRN_ROW_CONFIG_KEY = 'cairn-dsh-plugin#cairn';
export const CAIRN_TAB_ID = 'cairn-dsh-plugin/preview';
export const CAIRN_TAB_KIND = 'cairn';
const workbenchTitle = 'Cairn 工作台';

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
type CairnProposalSummary = { id: string; label?: string; changes?: { target: { field?: string; locale?: string }; before: string; value: string }[] };
type CairnSelection = {
  target: Record<string, unknown>;
  baseRevision: string;
  displayedLocale: 'zh' | 'en';
  label?: string;
  sharedAt: number;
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
  site?: { id?: string; name?: string; url?: string | null; bilingual?: boolean; publication?: string; counts?: { articles: number; gallery: number } };
  selection?: CairnSelection | null;
  viewState?: CairnViewState;
  studioKey?: string;
  proposals?: CairnProposalSummary[];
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
  shareToComposer: (sessionId: string | undefined, selection: CairnSelection) => boolean;
  useTabInfo: () => { tab: { visible: boolean } };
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

function CairnSidebarPane({ sessionId, callApi, getStatus, shareToComposer, useTabInfo }: SidebarPaneProps) {
  const { tab } = useTabInfo();
  const visible = useRef(tab.visible);
  visible.current = tab.visible;
  const composing = useRef(false);
  const [mode, setMode] = useState<'preview' | 'studio'>('preview');
  const [studioFrame, setStudioFrame] = useState<string>();
  const studio = useRef<HTMLIFrameElement>(null);
  const studioLocation = useRef<string>(undefined);
  const studioKey = useRef<string>(undefined);
  const [frame, setFrame] = useState<{ url: string; studioUrl: string }>();
  const [active, setActive] = useState<string>();
  const [indexes, setIndexes] = useState<number[]>([]);
  const [operation, setOperation] = useState<string>();
  const [proposals, setProposals] = useState<CairnProposalSummary[]>([]);
  const [selection, setSelection] = useState<CairnSelection | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [settingsOpen, setSettingsOpen] = useState(false);
  const iframe = useRef<HTMLIFrameElement>(null);
  const connection = useRef<{ generation: number; studioUrl?: string; ready: boolean }>(undefined);
  const shared = useRef<CairnSelection | null>(null);
  const [retryQuote, setRetryQuote] = useState(false);
  const attemptedQuote = useRef<string>(undefined);
  const scope = useRef(0);
  const activeChange = useRef<string>(undefined);
  const view = useRef<CairnViewState>(null);
  const proposed = proposals.find(item => item.id === active);
  const canQuote = () => visible.current && !document.hidden && document.hasFocus() && !composing.current;

  function syncSelection(next: CairnSelection | null) {
    const previous = shared.current;
    if (next?.sharedAt !== previous?.sharedAt || next?.baseRevision !== previous?.baseRevision) {
      attemptedQuote.current = undefined;
      setRetryQuote(false);
    }
    shared.current = next;
    setSelection(next);
    if (next?.consumed) setRetryQuote(false);
  }

  async function quote(next: CairnSelection, retry = false) {
    const identity = `${next.sharedAt}:${next.baseRevision}`;
    if (!canQuote() || next.consumed || !retry && attemptedQuote.current === identity) return;
    const revision = scope.current;
    attemptedQuote.current = identity;
    const payload = { sessionId, sharedAt: next.sharedAt, baseRevision: next.baseRevision };
    const claimed = await callApi('quote', { ...payload, result: 'claim' });
    if (!claimed.accepted || revision !== scope.current) return;
    let accepted = false;
    try { accepted = canQuote() && shareToComposer(sessionId, next); }
    finally {
      await callApi('quote', { ...payload, result: accepted ? 'consumed' : 'retry' });
      if (revision === scope.current) {
        if (accepted && shared.current?.sharedAt === next.sharedAt) syncSelection({ ...next, consumed: true });
        else if (!canQuote()) attemptedQuote.current = undefined;
        else setRetryQuote(true);
      }
    }
  }

  function forget() {
    syncSelection(null); setProposals([]); setOperation(undefined); setActive(undefined); setIndexes([]);
    setMode('preview'); setStudioFrame(undefined); studioLocation.current = undefined;
    activeChange.current = undefined;
    studioKey.current = undefined;
    lastPreviewDestination.current = undefined;
    studioEntryHash.current = undefined;
  }

  async function showPreview(proposal?: string, from = view.current, refresh = false, entry?: StudioPreviewEntry) {
    const revision = scope.current;
    const result = await callApi('preview', { sessionId, proposal, route: from?.locale === 'en' ? `en/${from.route ?? ''}` : from?.route, entry, scrollY: from?.scrollY, refresh });
    if (revision !== scope.current || connection.current && result.generation !== connection.current.generation) return false;
    connection.current = { generation: Number(result.generation), studioUrl: String(result.studioUrl), ready: true };
    studioKey.current = result.studioKey as string | undefined;
    const url = String(result.url);
    if (refresh && iframe.current?.src === url) iframe.current.src = url;
    setFrame({ url, studioUrl: String(result.studioUrl) });
    setActive(proposal);
    activeChange.current = proposal;
    return true;
  }

  function studioAddress() {
    return frame && buildStudioSwitchUrl(frame.studioUrl, view.current, shared.current, studioKey.current);
  }

  const lastPreviewDestination = useRef<string>(undefined);
  const studioEntryHash = useRef<string>(undefined);

  function openStudio() {
    void task(async () => {
      const revision = scope.current;
      const status = await callApi('sidebar-status', { sessionId, skipSelection: true }) as CairnStatusReply;
      if (revision !== scope.current || status.generation !== connection.current?.generation) return;
      if (status.viewState !== undefined) {
        view.current = status.viewState;
        studioKey.current = status.studioKey;
      }
      const address = studioAddress();
      if (!address) return;
      const url = new URL(address);
      if (!studioFrame) {
        studioEntryHash.current = url.hash;
        setStudioFrame(address);
      } else if (url.hash && url.hash !== lastPreviewDestination.current) {
        studioEntryHash.current = url.hash;
        studio.current?.contentWindow?.postMessage({ type: 'cairn:studio-navigate', hash: url.hash }, url.origin);
      } else {
        studioEntryHash.current = studioLocation.current && new URL(studioLocation.current).hash;
      }
      lastPreviewDestination.current = url.hash;
      setMode('studio');
    });
  }

  function openPreview() {
    if (mode === 'preview') return;
    const hash = studioLocation.current && new URL(studioLocation.current).hash;
    const destination = hash && hash !== studioEntryHash.current ? mapStudioHashToPreviewRoute(hash) : undefined;
    if (!destination) { setMode('preview'); return; }
    void task(async () => {
      if (await showPreview(active, { route: destination.route, locale: view.current?.locale }, false, destination.entry)) setMode('preview');
    });
  }

  function refreshFrame() {
    if (mode === 'preview') return void task(() => showPreview(active, view.current, true));
    if (studioFrame) studio.current?.contentWindow?.postMessage({ type: 'cairn:studio-refresh' }, new URL(studioFrame).origin);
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
    const trackStudio = (event: MessageEvent) => {
      if (event.source !== studio.current?.contentWindow || event.data?.type !== 'cairn:studio-location') return;
      const url = URL.parse(event.data.url);
      if (url?.origin === new URL(studio.current!.src).origin && event.origin === url?.origin) studioLocation.current = url.href;
    };
    window.addEventListener('message', trackStudio);
    document.addEventListener('compositionstart', beginComposition, true);
    document.addEventListener('compositionend', endComposition, true);
    async function poll() {
      try {
        const selected = activeChange.current;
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
            syncSelection(status.selection);
            if (status.selection) await quote(status.selection);
          }
          if (!mounted) return;
          const items = status.proposals ?? [];
          setProposals(items);
          if (status.viewState !== undefined) {
            view.current = status.viewState;
            studioKey.current = status.studioKey;
          }
          if (selected && selected === activeChange.current && !items.some(item => item.id === selected)) {
            await task(() => showPreview());
            return;
          }
        }
        const lost = previous?.studioUrl && previous.studioUrl !== status.studioUrl;
        if (!previous || changed || !previous.ready || lost && !attempted) {
          attempted = true;
          await task(() => showPreview(status.running ? activeChange.current : undefined));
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
      <span title={selection.label} style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{selection.label || '页面选区'}</span>
      <Button size="sm" variant="ghost" disabled={busy} style={{ flexShrink: 0 }} onClick={() => void task(() => quote(selection, true))}>引用到聊天</Button>
      <Button size="sm" variant="ghost" style={{ borderInlineStart: '1px solid var(--dsw-alias-border-default)', flexShrink: 0 }} aria-label="清除选区" onClick={() => void task(async () => {
        const revision = scope.current;
        await callApi('selection', { sessionId, clear: true });
        if (revision !== scope.current) return;
        syncSelection(null);
        if (frame) iframe.current?.contentWindow?.postMessage({ type: 'cairn:selection-cleared' }, new URL(frame.url).origin);
      })}>×</Button>
    </div>}
    {mode === 'preview' && !!proposals.length && <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
      <Button size="sm" variant={active ? 'outline' : 'primary'} disabled={busy} onClick={() => void task(() => showPreview())}>原稿</Button>
      {proposals.map((item, index) => <Button key={item.id} size="sm" variant={active === item.id ? 'primary' : 'outline'} disabled={busy}
        onClick={() => { setIndexes(item.changes?.map((_, index) => index) ?? []); void task(() => showPreview(item.id)); }}>{item.label || `提案 ${index + 1}`}</Button>)}
    </div>}
    {mode === 'preview' && proposed && <details open style={{ maxHeight: '32%', overflow: 'auto', overflowWrap: 'anywhere' }}>
      <summary>修改内容</summary>
      {proposed.changes?.map(({ target, before, value }, index) => <div key={index} style={{ paddingBlock: 6 }}>
        <label><input type="checkbox" disabled={busy} checked={indexes.includes(index)} onChange={event => {
          setIndexes(event.target.checked ? [...indexes, index] : indexes.filter(value => value !== index));
        }} />{({ author: '署名', greeting: '问候语', description: '简介', title: '标题', subtitle: '副标题', appearance: '外观', homeRecentWriting: '文章区标题', homeRecentGames: '游戏区标题', homeFeaturedAlbums: '影集区标题' })[target.field as 'author'] ?? target.field}{target.locale ? ` · ${target.locale === 'en' ? 'EN' : '中文'}` : ''}</label>
        <div style={{ whiteSpace: 'pre-wrap' }}>原稿 · {before || '空'}</div><div style={{ whiteSpace: 'pre-wrap' }}>提案 · {value || '空'}</div>
      </div>)}
      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
        <Button size="sm" variant="primary" disabled={busy || !indexes.length} onClick={() => void task(async () => {
          const reply = await callApi('apply', { id: active, indexes, sessionId });
          setOperation(String(reply.id)); await showPreview();
        })}>采纳所选</Button>
        <Button size="sm" variant="ghost" disabled={busy} onClick={() => void task(async () => {
          await callApi('discard', { id: active, sessionId }); await showPreview();
        })}>放弃</Button>
      </div>
    </details>}
    {mode === 'preview' && operation && <div><Button size="sm" variant="outline" disabled={busy} onClick={() => void task(async () => {
      await callApi('undo', { id: operation, sessionId }); setOperation(undefined); await showPreview();
    })}>撤销采纳</Button></div>}
    {error && <p role="alert" style={{ margin: 0, overflowWrap: 'anywhere' }}>{error}</p>}
    {frame && <iframe key={frame.studioUrl} ref={iframe} src={frame.url} title="Cairn 预览" style={{ ...embedded, display: mode === 'preview' ? 'block' : 'none' }} />}
    {studioFrame && <iframe ref={studio} src={studioFrame} title="Cairn 工作台" onLoad={() => {
      studio.current?.contentWindow?.postMessage({ type: 'cairn:studio-connect' }, new URL(studioFrame).origin);
    }} style={{ ...embedded, display: mode === 'studio' ? 'block' : 'none' }} />}
    {settingsOpen && <Modal open title="Cairn 插件设置" closeLabel="关闭" onClose={() => setSettingsOpen(false)}>
      <CairnConfigPanel getStatus={getStatus} openCairnPreview={() => setSettingsOpen(false)} />
    </Modal>}
  </div>;
}

const cairnQuoteIdentity = (selection: CairnSelection) => `版本 ${selection.baseRevision.slice(0, 8)} · ${new Date(selection.sharedAt).toLocaleTimeString()}`;

function CairnHeaderButton({ open }: { open: () => void }) {
  return <Button size="sm" variant="ghost" title="打开 Cairn 工作台" aria-label="打开 Cairn 工作台" style={{ flexShrink: 0 }} onClick={open}>
    <svg width="18" height="18" viewBox="9 6 18 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
      <rect x="11" y="23" width="14" height="5" rx="2.5" />
      <rect x="13" y="16" width="10" height="4.5" rx="2.25" />
      <circle cx="18" cy="10.5" r="2.75" />
    </svg>
  </Button>;
}

export const inject = ['slots'];

export function apply(ctx: ClientContext) {
  const getStatus = (discover = false) => callCairnApi<CairnStatusReply>(discover ? 'discover' : 'status', {
    sessionId: (ctx.get('uiSession') as ClientContext['uiSession'])?.adapter?.current?.getSnapshot().key,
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

  const shareToComposer = (sessionId: string | undefined, selection: CairnSelection): boolean => {
    if (!sessionId) return false;
    const sessions = ctx.get('sessions') as ClientContext['sessions'];
    const actx = sessions?.scope(sessionId);
    const input = actx?.get?.('conversation')?.input?.for(actx);
    if (!input?.insertQuote) return false;
    const label = selection.label || String(selection.target.field ?? '页面选区');
    const quoteText = `Cairn 页面选区「${label}」\n\`\`\`json\n${JSON.stringify({ target: selection.target, baseRevision: selection.baseRevision })}\n\`\`\``;
    return input.insertQuote(quoteText, {
      label: 'Cairn：',
      title: `已选择页面对象：${label}`,
      detail: cairnQuoteIdentity(selection),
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
        description: () => '侧栏预览与完整工作台切换、多提案对比及页面点选',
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
    }, CairnSidebarPane)), 'cairn: sidebar tab pane');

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
