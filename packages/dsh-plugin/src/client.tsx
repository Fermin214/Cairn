import { useCallback, useEffect, useRef, useState } from 'react';
import { Button, Input, Modal, Tag } from '@deepseek-ai/dsh-client-ui-primitives/client';
import { buildStudioSwitchUrl } from './client-helpers.ts';
import type { CairnViewState, DshSidebarRight } from './client-helpers.ts';

export { openCairn, buildStudioSwitchUrl, mapPreviewToStudioHash } from './client-helpers.ts';
export const CAIRN_PACKAGE_ID = 'cairn-dsh-plugin';
export const CAIRN_ROW_CONFIG_KEY = 'cairn-dsh-plugin#cairn';
export const CAIRN_TAB_ID = 'cairn-dsh-plugin/preview';
export const CAIRN_TAB_KIND = 'cairn';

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
  pluginNavigation?: {
    openBundle(name: string): void;
  };
};

type DiscoveredSite = { directory: string; name: string; active: boolean };
type CairnProposalSummary = { id: string; label?: string; changes?: { target: { field?: string; locale?: string }; before: string; value: string }[] };
type CairnSelection = {
  target: Record<string, unknown>;
  baseRevision: string;
  displayedLocale: 'zh' | 'en';
  label?: string;
  sharedAt?: number;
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
  proposals?: CairnProposalSummary[];
  discovered: { programDirectory?: string; contentDirectory?: string; sites: DiscoveredSite[] };
  message?: string;
};

type ConfigPageProps = {
  view?: 'summary' | 'page';
  getStatus: () => Promise<CairnStatusReply>;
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
  callApi: (action: string, payload?: Record<string, unknown>) => Promise<Record<string, unknown>>;
  openPluginConfig: () => void;
  shareToComposer: (sessionId: string | undefined, selection: CairnSelection) => boolean;
  clearComposer: (selection: CairnSelection) => void;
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
  const loadStatus = useCallback(async () => {
    const next = await getStatus();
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
      await loadStatus().catch(() => {});
      setFeedback({ text: error instanceof Error ? error.message : '保存失败', tone: 'danger' });
    } finally {
      setSaving(false);
    }
  }

  const source = (field: keyof CairnStatusReply['sources']) => ({ host: '宿主配置', saved: '插件设置', discovery: '自动发现' }[status?.sources[field] ?? 'discovery']);
  const locked = (field: keyof CairnStatusReply['sources']) => status?.sources[field] === 'host';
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
        <label style={{ display: 'grid', gap: 4, fontSize: 13 }}>
          <span>Cairn 程序目录 · {source('programDirectory')}</span>
          <Input readOnly={locked('programDirectory')} value={programDir} placeholder="例如 /home/dev/projects/Cairn 或 C:\\Projects\\Cairn"
            onChange={event => setProgramDir(event.target.value)} />
        </label>
        <label style={{ display: 'grid', gap: 4, fontSize: 13 }}>
          <span>Cairn 站点目录 · {source('contentDirectory')}</span>
          <Input readOnly={locked('contentDirectory')} value={contentDir} placeholder="例如 /home/dev/Cairn Site 或 C:\\Users\\你的名字\\Cairn Site"
            onChange={event => setContentDir(event.target.value)} />
        </label>
        <label style={{ display: 'grid', gap: 4, fontSize: 13 }}>
          <span>Node 命令 · {source('node')}</span>
          <Input readOnly={locked('node')} value={nodeBin} placeholder="node" onChange={event => setNodeBin(event.target.value)} />
        </label>
      </div>

      {status?.message && !feedback && <p role="status" style={{ margin: 0 }}>{status.message}</p>}
      {feedback && <p role="status" style={{ margin: 0, fontSize: 13, color: feedback.tone === 'danger' ? 'var(--dsw-alias-text-danger, #c63b3b)' : 'var(--dsw-alias-text-secondary, inherit)' }}>{feedback.text}</p>}

      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
        <Button variant="primary" size="sm" disabled={saving}
          onClick={() => void saveConfig()}>{saving ? '保存中…' : '保存配置'}</Button>
        <Button variant="outline" size="sm" onClick={() => void loadStatus().catch(error => setFeedback({ text: error.message, tone: 'danger' }))}>重新扫描本机站点</Button>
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

function CairnSidebarPane({ sessionId, callApi, openPluginConfig, shareToComposer, clearComposer }: SidebarPaneProps) {
  const [frame, setFrame] = useState<{ url: string; studioUrl: string }>();
  const [active, setActive] = useState<string>();
  const [indexes, setIndexes] = useState<number[]>([]);
  const [operation, setOperation] = useState<string>();
  const [proposals, setProposals] = useState<CairnProposalSummary[]>([]);
  const [selection, setSelection] = useState<CairnSelection | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const iframe = useRef<HTMLIFrameElement>(null);
  const connection = useRef<{ generation: number; studioUrl?: string; ready: boolean }>(undefined);
  const shared = useRef<CairnSelection | null>(null);
  const [quoted, setQuoted] = useState(false);
  const scope = useRef(0);
  const activeChange = useRef<string>(undefined);
  const view = useRef<CairnViewState>(null);
  const proposed = proposals.find(item => item.id === active);

  function syncSelection(next: CairnSelection | null) {
    const previous = shared.current;
    const same = next?.sharedAt === previous?.sharedAt && next?.baseRevision === previous?.baseRevision;
    if (same) return;
    if (previous) clearComposer(previous);
    shared.current = next;
    setSelection(next);
    setQuoted(next ? shareToComposer(sessionId, next) : false);
  }
  function forget() {
    syncSelection(null); setProposals([]); setOperation(undefined); setActive(undefined); setIndexes([]);
    activeChange.current = undefined;
  }

  async function showPreview(proposal?: string, from = view.current) {
    const revision = scope.current;
    const result = await callApi('preview', { sessionId, proposal, route: from?.locale === 'en' ? `en/${from.route ?? ''}` : from?.route, scrollY: from?.scrollY });
    if (revision !== scope.current || connection.current && result.generation !== connection.current.generation) return;
    connection.current = { generation: Number(result.generation), studioUrl: String(result.studioUrl), ready: true };
    setFrame({ url: String(result.url), studioUrl: String(result.studioUrl) });
    setActive(proposal);
    activeChange.current = proposal;
  }

  async function task(work: () => Promise<void>) {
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
    async function poll() {
      try {
        const status = await callApi('status', { sessionId }) as CairnStatusReply;
        if (!mounted) return;
        const previous = connection.current;
        const changed = previous && previous.generation !== status.generation;
        if (changed || !status.ready) {
          scope.current++; forget(); setFrame(undefined); setBusy(false); view.current = null;
        }
        connection.current = { generation: status.generation, studioUrl: status.studioUrl, ready: status.ready };
        if (!status.ready) { setError(status.message ?? '请设置 Cairn 站点目录。'); attempted = false; return; }
        if (status.running) {
          syncSelection(status.selection ?? null);
          const items = status.proposals ?? [];
          setProposals(items);
          view.current = status.viewState ?? view.current;
          if (activeChange.current && !items.some(item => item.id === activeChange.current)) {
            activeChange.current = undefined; setActive(undefined);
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
      if (shared.current) clearComposer(shared.current);
      shared.current = null;
      void callApi('end-session', { sessionId }).catch(() => {});
    };
  }, [sessionId]);

  return <div style={{ display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0, gap: 8, padding: 8, boxSizing: 'border-box' }}>
    <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
      <Button size="sm" variant="outline" disabled={busy || !frame} onClick={() => {
        const target = connection.current?.studioUrl;
        if (target) window.open(buildStudioSwitchUrl(target, view.current, selection), '_blank', 'noopener,noreferrer');
      }}>打开完整工作台</Button>
      <Button size="sm" variant="ghost" disabled={busy} onClick={() => void task(() => showPreview(active))}>刷新预览</Button>
      <Button size="sm" variant="ghost" onClick={openPluginConfig}>设置</Button>
    </div>
    {selection && <div role="status" style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 6 }}>
      <span>已交给助手：{selection.label || '页面对象'}</span>
      {!quoted && <Button size="sm" variant="outline" onClick={() => setQuoted(shareToComposer(sessionId, selection))}>引用到聊天</Button>}
      <Button size="sm" variant="ghost" aria-label="清除已交给助手的选区" onClick={() => void task(async () => {
        await callApi('selection', { sessionId, clear: true });
        syncSelection(null);
        if (frame) iframe.current?.contentWindow?.postMessage({ type: 'cairn:selection-cleared' }, new URL(frame.url).origin);
      })}>×</Button>
    </div>}
    {!!proposals.length && <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
      <Button size="sm" variant={active ? 'outline' : 'primary'} disabled={busy} onClick={() => void task(() => showPreview())}>原稿</Button>
      {proposals.map((item, index) => <Button key={item.id} size="sm" variant={active === item.id ? 'primary' : 'outline'} disabled={busy}
        onClick={() => { setIndexes(item.changes?.map((_, index) => index) ?? []); void task(() => showPreview(item.id)); }}>{item.label || `提案 ${index + 1}`}</Button>)}
    </div>}
    {proposed && <details open style={{ maxHeight: '32%', overflow: 'auto', overflowWrap: 'anywhere' }}>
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
    {operation && <div><Button size="sm" variant="outline" disabled={busy} onClick={() => void task(async () => {
      await callApi('undo', { id: operation, sessionId }); setOperation(undefined); await showPreview();
    })}>撤销采纳</Button></div>}
    {error && <p role="alert" style={{ margin: 0, overflowWrap: 'anywhere' }}>{error}</p>}
    {frame && <iframe key={frame.studioUrl} ref={iframe} src={frame.url} title="Cairn 预览" style={{ flex: 1, width: '100%', minHeight: 0, border: '1px solid var(--dsw-alias-border-default)', borderRadius: 6 }} />}
  </div>;
}

const cairnQuoteIdentity = (selection: CairnSelection) => `版本 ${selection.baseRevision.slice(0, 8)} · ${new Date(selection.sharedAt ?? 0).toLocaleTimeString()}`;
function clearComposer(selection: CairnSelection) {
  const identity = cairnQuoteIdentity(selection);
  for (const chip of document.querySelectorAll('[data-composer-quote]')) {
    if (chip.querySelector('[data-quote-preview-text]')?.textContent?.includes(`已选择页面对象：${selection.label || '页面对象'} ${identity}`)) chip.querySelector('button')?.click();
  }
}

export const inject = ['slots'];

export function apply(ctx: ClientContext) {
  const getStatus = () => callCairnApi<CairnStatusReply>('status', {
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
      label: `Cairn：${label}`,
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
      inject: () => ({
        callApi: callCairnApi,
        openPluginConfig: () => { (ctx.get('pluginNavigation') as ClientContext['pluginNavigation'])?.openBundle(CAIRN_PACKAGE_ID); },
        shareToComposer, clearComposer,
      }),
    }, CairnSidebarPane)), 'cairn: sidebar tab pane');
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
