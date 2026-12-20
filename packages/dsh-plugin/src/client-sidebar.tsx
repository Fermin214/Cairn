import { useEffect, useRef, useState } from 'react';
import { Button, Modal } from '@deepseek-ai/dsh-client-ui-primitives/client';
import type { DshToStudioMessage, SelectionFrameMessage, StudioToDshMessage } from '../../shared/src/frame-messages.ts';
import { mapStudioHashToPreviewRoute } from '../../shared/src/routes.ts';
import { CairnConfigPanel } from './client-config.tsx';
import { buildStudioSwitchUrl } from './client-helpers.ts';
import type { CairnSelection, CairnStatusReply, CairnViewState, GetStatus } from './client-helpers.ts';

type SidebarPaneProps = {
  sessionId: string;
  callApi: (action: string, payload?: Record<string, unknown>) => Promise<Record<string, unknown>>;
  getStatus: GetStatus;
  shareToComposer: (sessionId: string, selection: CairnSelection) => boolean;
  visible?: boolean;
};

const toolbar = { display: 'flex', alignItems: 'center', gap: 4 } as const;
const toolbarButton = { paddingInline: 4 } as const;
const embedded = { flex: 1, width: '100%', minHeight: 0, border: '1px solid var(--dsw-alias-border-default)', borderRadius: 6 } as const;

export function CairnConversationPane({ useTabInfo, ...props }: SidebarPaneProps & { useTabInfo(): { tab: { visible: boolean } } }) {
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
  const [studioLocation, setStudioLocation] = useState<string>();
  const studioKey = useRef<string>(undefined);
  const [frame, setFrame] = useState<{ url: string; studioUrl: string }>();
  const [previewView, setPreviewView] = useState<CairnViewState>(null);
  const [copiedUrl, setCopiedUrl] = useState<string>();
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
    setMode('preview'); setStudioFrame(undefined); setStudioLocation(undefined);
    studioKey.current = undefined;
    lastPreviewDestination.current = undefined;
    studioEntryHash.current = undefined;
  }

  async function showPreview(from = view.current, refresh = false, entry?: NonNullable<ReturnType<typeof mapStudioHashToPreviewRoute>>['entry']) {
    const revision = scope.current;
    const result = await callApi('preview', { sessionId, route: from?.locale === 'en' ? `en/${from.route ?? ''}` : from?.route, entry, scrollY: from?.scrollY, refresh });
    if (revision !== scope.current || connection.current && result.generation !== connection.current.generation) return false;
    connection.current = { generation: Number(result.generation), studioUrl: String(result.studioUrl), ready: true };
    studioKey.current = result.studioKey as string | undefined;
    const url = String(result.url);
    if (refresh && iframe.current?.src === url) iframe.current.src = url;
    setFrame({ url, studioUrl: String(result.studioUrl) });
    setPreviewView(null);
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
        setPreviewView(status.viewState);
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
        studioEntryHash.current = studioLocation && new URL(studioLocation).hash;
      }
      lastPreviewDestination.current = destination;
      setMode('studio');
    });
  }

  function openPreview() {
    if (mode === 'preview') return;
    const hash = studioLocation && new URL(studioLocation).hash;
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
    if (!frame || !previewView || previewView.route === undefined) return frame?.url;
    const url = new URL(frame.url);
    url.pathname = `/${previewView.locale === 'en' ? 'en/' : ''}${previewView.route.replace(/^\/+|\/+$/g, '')}`;
    return url.href;
  }

  const currentUrl = frame && (mode === 'preview' ? previewAddress() : studioLocation ?? studioFrame);

  function openWindow() {
    if (currentUrl) window.open(currentUrl, '_blank', 'noopener,noreferrer');
  }

  async function copyAddress() {
    if (!currentUrl) return;
    try {
      await navigator.clipboard.writeText(currentUrl);
      setCopiedUrl(currentUrl);
    } catch {}
  }

  useEffect(() => {
    if (!copiedUrl) return;
    const timer = setTimeout(() => setCopiedUrl(undefined), 1500);
    return () => clearTimeout(timer);
  }, [copiedUrl]);

  async function task(work: () => Promise<unknown>) {
    const revision = scope.current;
    setBusy(true); setError('');
    try { await work(); }
    catch (error) { if (scope.current === revision) setError((error as Error).message); }
    finally { if (scope.current === revision) setBusy(false); }
  }

  useEffect(() => {
    if (!visible) return;
    let mounted = true;
    let timer: ReturnType<typeof setTimeout>;
    let attempted = false;
    const beginComposition = () => { composing.current = true; };
    const endComposition = () => { composing.current = false; };
    const trackStudio = (event: MessageEvent<StudioToDshMessage>) => {
      if (event.source !== studio.current?.contentWindow || event.data?.type !== 'cairn:studio-location') return;
      const url = URL.parse(event.data.url);
      if (url?.origin === new URL(studio.current!.src).origin && event.origin === url?.origin) setStudioLocation(url.href);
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
          scope.current++; forget(); setFrame(undefined); setBusy(false); view.current = null; setPreviewView(null);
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
            setPreviewView(status.viewState);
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
    void (async () => {
      try {
        const result = await callApi('open-sidebar', { sessionId, skipSelection: !canQuote() }) as CairnStatusReply & { url: string };
        if (!mounted) return;
        connection.current = { generation: result.generation, studioUrl: result.studioUrl, ready: true };
        view.current = result.viewState ?? null;
        studioKey.current = result.studioKey;
        setFrame({ url: result.url, studioUrl: result.studioUrl! });
        setPreviewView(view.current);
        setError('');
        if (result.selection !== undefined) {
          const next = result.selection && { ...result.selection, consumed: result.consumed };
          syncSelection(next);
          if (next) await quote(next);
        }
      } catch (error) { if (mounted) setError((error as Error).message); }
      finally { if (mounted) timer = setTimeout(poll, 1400); }
    })();
    return () => {
      mounted = false; scope.current++; clearTimeout(timer); connection.current = undefined;
      window.removeEventListener('message', trackStudio);
      document.removeEventListener('compositionstart', beginComposition, true);
      document.removeEventListener('compositionend', endComposition, true);
      shared.current = null;
      void callApi('end-session', { sessionId }).catch(() => {});
    };
  }, [sessionId, visible]);

  return <div style={{ display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0, gap: 8, padding: 8, boxSizing: 'border-box' }}>
    <div style={{ ...toolbar, gap: 6, justifyContent: 'space-between' }}>
      <div role="group" aria-label="Cairn 视图" style={{ ...toolbar, flexShrink: 0, whiteSpace: 'nowrap' }}>
        <Button size="sm" variant={mode === 'preview' ? 'outline' : 'ghost'} style={toolbarButton} aria-pressed={mode === 'preview'} disabled={busy} onClick={openPreview}>预览</Button>
        <Button size="sm" variant={mode === 'studio' ? 'outline' : 'ghost'} style={toolbarButton} aria-pressed={mode === 'studio'} disabled={!frame || busy} onClick={openStudio}>工作台</Button>
      </div>
      {currentUrl && <button type="button" title={`${currentUrl}\n点击复制地址`} aria-label={`复制地址 ${currentUrl}`} onClick={() => void copyAddress()}
        style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', textAlign: 'left',
          fontFamily: 'monospace', fontSize: 12, color: 'var(--dsw-alias-label-secondary)', background: 'var(--dsw-alias-bg-layer-2, rgba(128,128,128,0.08))',
          border: 0, borderRadius: 4, padding: '4px', cursor: 'pointer' }}>
        {copiedUrl === currentUrl ? '已复制' : currentUrl}
      </button>}
      <div style={{ ...toolbar, flexShrink: 0, whiteSpace: 'nowrap' }}>
        <Button size="sm" variant="ghost" style={toolbarButton} disabled={busy} onClick={refreshFrame}>刷新</Button>
        <Button size="sm" variant="ghost" style={toolbarButton} disabled={!currentUrl} onClick={openWindow}>浏览器打开</Button>
        <Button size="sm" variant="ghost" style={toolbarButton} onClick={() => setSettingsOpen(true)}>设置</Button>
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
