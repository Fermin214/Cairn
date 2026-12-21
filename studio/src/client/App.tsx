import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useTransition } from 'react';
import { BookOpen, Camera, FileText, Folder, Gamepad2, House, LayoutDashboard, Menu, MessageSquare, Moon, Settings2, Square, Sun, Sprout, X } from 'lucide-react';
import type { EditTarget } from '@cairn/shared/operations';
import { SECTIONS } from '@cairn/shared/sections';
import { mapPreviewToStudioHash, studioHashForTarget } from '@cairn/shared/routes';
import type { DshToStudioMessage, StudioToDshMessage } from '@cairn/shared/frame-messages';
import { targetSchema } from '@cairn/shared/operations';
import type { Overview } from '../contracts.ts';
import { api, bindWorkspace, mediaUrl, subscribeWorkspace, windowId } from './api.ts';
import { clearWorkspaceData, hasEntityRevision, invalidateData, preloadData, runNavigationGuards, seedOverviewData, Studio } from './context.ts';
import type { SwitchHint } from './context.ts';
import { Button, Modal } from './components/ui.tsx';
import { OverviewView } from './views/OverviewView.tsx';
import { HomeView } from './views/HomeView.tsx';
import { WritingPageView } from './views/WritingPageView.tsx';
const GamesView = lazy(() => import('./views/GamesView.tsx').then(module => ({ default: module.GamesView })));
const NotesView = lazy(() => import('./views/NotesView.tsx').then(module => ({ default: module.NotesView })));
const CommentsView = lazy(() => import('./views/CommentsView.tsx').then(module => ({ default: module.CommentsView })));
const SettingsView = lazy(() => import('./views/SettingsView.tsx').then(module => ({ default: module.SettingsView })));
const ArticlesView = lazy(() => import('./views/ArticlesView.tsx').then(module => ({ default: module.ArticlesView })));
const GalleryView = lazy(() => import('./views/GalleryView.tsx').then(module => ({ default: module.GalleryView })));

const groups = [
  [{ id: 'overview', name: '概览', icon: LayoutDashboard, component: OverviewView }],
  [
    { id: SECTIONS.writing.studio, section: SECTIONS.writing.key, name: SECTIONS.writing.defaultLabels.zh, icon: FileText, component: ArticlesView },
    { id: SECTIONS.games.studio, section: SECTIONS.games.key, name: SECTIONS.games.defaultLabels.zh, icon: Gamepad2, component: GamesView },
    { id: SECTIONS.gallery.studio, section: SECTIONS.gallery.key, name: SECTIONS.gallery.defaultLabels.zh, icon: Camera, component: GalleryView },
    { id: SECTIONS.notes.studio, section: SECTIONS.notes.key, name: SECTIONS.notes.defaultLabels.zh, icon: MessageSquare, component: NotesView },
  ],
  [
    { id: 'home', name: '网站设计', icon: House, component: HomeView },
    { id: SECTIONS.projects.studio, section: SECTIONS.projects.key, name: SECTIONS.projects.defaultLabels.zh, icon: Folder, component: () => <WritingPageView kind="projects" /> },
    { id: SECTIONS.about.studio, section: SECTIONS.about.key, name: SECTIONS.about.defaultLabels.zh, icon: BookOpen, component: () => <WritingPageView kind="about" /> },
  ],
  [{ id: 'comments', name: '评论', icon: MessageSquare, component: CommentsView }, { id: 'settings', name: '设置', icon: Settings2, component: SettingsView }],
] as const;
const items = [...groups[0], ...groups[1], ...groups[2], ...groups[3]];

const initialTheme = () => localStorage.getItem('cairn-studio-theme') === 'dark' ? 'dark'
  : localStorage.getItem('cairn-studio-theme') === 'light' ? 'light'
    : matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';

type Notice = { message: string; error: boolean };
type UndoAction = { undo: () => void; commit?: () => void };
type UndoNotice = { message: string; actions: UndoAction[]; remaining: number };

function parseInitialSwitch() {
  const params = new URLSearchParams(location.search);
  let selection: EditTarget | undefined;
  const rawSelection = params.get('selection');
  if (rawSelection) {
    try {
      selection = targetSchema.safeParse(JSON.parse(rawSelection)).data;
    } catch {}
  }
  const localeParam = selection && 'locale' in selection && selection.locale || params.get('locale');
  const siteRoute = params.get('siteRoute');
  const rawScroll = Number(params.get('scrollY'));
  const scrollY = Number.isFinite(rawScroll) && rawScroll > 0 ? Math.round(rawScroll) : undefined;
  const locale = localeParam === 'en' || localeParam === 'zh' ? localeParam
    : siteRoute && /^\/?en(?:\/|$)/.test(siteRoute) ? 'en' : undefined;
  let mapped = '';
  if (selection) mapped = studioHashForTarget(selection);
  else if (location.hash.slice(1)) mapped = location.hash.slice(1);
  else if (siteRoute !== null) mapped = mapPreviewToStudioHash(siteRoute);
  if (params.has('siteRoute') || params.has('locale') || params.has('scrollY') || params.has('selection')) {
    history.replaceState(null, '', mapped ? `#${mapped}` : location.pathname);
  }
  const hint: SwitchHint | undefined = locale || selection || siteRoute || scrollY
    ? { locale, route: siteRoute ?? undefined, scrollY, selection } : undefined;
  return { route: mapped, hint };
}

export function App() {
  const initialSwitch = useMemo(() => parseInitialSwitch(), []);
  const [route, setRoute] = useState(initialSwitch.route);
  const [, startTransition] = useTransition();
  const [switchHint, setSwitchHint] = useState<SwitchHint | undefined>(initialSwitch.hint);
  const parentOrigin = useRef<string>(undefined);
  const clearSwitchHint = useCallback(() => setSwitchHint(undefined), []);
  const [routePath] = route.split('?');
  const [section, entryKey] = routePath.split('/');
  const [overview, setOverview] = useState<Overview | undefined>(() => {
    const raw = document.getElementById('cairn-overview')?.textContent;
    if (!raw) return;
    const data = JSON.parse(raw) as Overview;
    bindWorkspace(data.workspaceId);
    seedOverviewData(data.workspaceId, data);
    return data;
  });
  const view = section === 'comments' && !overview?.commentsEnabled ? 'overview' : items.find(item => item.id === section)?.id ?? 'overview';
  const [pendingComments, setPendingComments] = useState(0);
  const bootstrapped = useRef(!!overview);
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    let active = true;
    setPendingComments(0);
    if (overview?.commentsEnabled) void api<{ pending: number }>('/comments/summary').then(value => {
      if (active) setPendingComments(value.pending);
    }).catch(() => {});
    return () => { active = false; };
  }, [overview?.workspaceId, overview?.commentsEnabled, revision]);
  useEffect(() => {
    if (overview && section === 'comments' && !overview.commentsEnabled) {
      history.replaceState(null, '', '#overview'); setRoute('overview');
    }
  }, [overview, section]);
  const [drawer, setDrawer] = useState(false);
  const [theme, setTheme] = useState(initialTheme);
  const guards = useRef(new Set<(leaving: boolean) => Promise<boolean>>());
  const [sectionDraft, setSectionDraft] = useState<Overview['sections']>();
  const guardNavigation = useCallback((handler: (leaving: boolean) => Promise<boolean>) => {
    guards.current.add(handler);
    return () => { guards.current.delete(handler); };
  }, []);
  const [savedBilingual, setSavedBilingual] = useState<boolean>();
  const bilingual = savedBilingual ?? (overview?.bilingual === true);
  const [notice, setNotice] = useState<Notice>();
  const [undoNotice, setUndoNotice] = useState<UndoNotice>();
  const pendingUndo = useRef<UndoNotice>(undefined);
  const [paused, setPaused] = useState(false);
  const [previewBusy, setPreviewBusy] = useState(false);
  const [decision, setDecision] = useState<{ title: string; accept: string; cancel: string; resolve(value: boolean): void }>();
  const decisions = useRef(Promise.resolve(false));
  function confirm(title: string, accept: string, cancel = '取消') {
    return decisions.current = decisions.current.then(() => new Promise<boolean>(resolve => setDecision({ title, accept, cancel, resolve })));
  }
  function decide(value: boolean) { setDecision(undefined); decision?.resolve(value); }
  function finishUndo(restore = false) {
    const group = pendingUndo.current;
    if (!group) return;
    pendingUndo.current = undefined;
    setUndoNotice(undefined);
    setPaused(false);
    if (restore) for (const { undo } of group.actions.toReversed()) undo();
    else for (const { commit } of group.actions) commit?.();
  }
  const notify = (message: string, error = false) => setNotice({ message, error });
  function notifyUndo(message: string, undo: () => void, commit?: () => void) {
    const actions = [...(pendingUndo.current?.actions ?? []), { undo, commit }];
    const next = { message, actions, remaining: 5000 };
    pendingUndo.current = next;
    setUndoNotice(next);
  }
  const refresh = useCallback((kind: Parameters<typeof invalidateData>[1] = 'workspace') => {
    if (overview?.workspaceId) invalidateData(overview.workspaceId, kind, notify);
    setRevision(value => value + 1);
  }, [overview?.workspaceId]);

  async function reloadWorkspace(id: string) {
    if (overview && overview.workspaceId !== id) clearWorkspaceData(overview.workspaceId);
    bindWorkspace(id, true);
    setSavedBilingual(undefined);
    const next = await api<Overview>(`/overview?window=${encodeURIComponent(windowId)}`);
    history.replaceState(null, '', '#overview');
    setRoute('overview');
    seedOverviewData(id, next);
    setOverview(next);
    window.scrollTo(0, 0);
  }

  const updateRoute = useRef<() => void>(() => {});
  useEffect(() => {
    if (!overview?.workspaceId) return;
    return subscribeWorkspace(event => {
      if (event.kind === 'preview' || event.kind === 'capabilities') {
        setOverview(current => current && (event.kind === 'preview' ? {
          ...current, previewUrl: event.previewUrl, previewInstanceId: event.previewInstanceId,
        } : { ...current, ffmpegState: event.ffmpegState }));
        return;
      }
      const local = event.originWindow === windowId;
      if (!local && hasEntityRevision(event)) return;
      invalidateData(event.workspaceId, event.kind, notify, local);
      if (!local) setRevision(value => value + 1);
    });
  }, [overview?.workspaceId]);

  useEffect(() => {
    if (!overview || overview.siteMissing) return;
    const id = overview.workspaceId;
    const task = requestIdleCallback(() => {
      for (const kind of ['articles', 'notes', 'games', 'gallery']) preloadData(id, `/entities/${kind}`, notify);
    });
    return () => cancelIdleCallback(task);
  }, [overview?.workspaceId, overview?.siteMissing]);

  useEffect(() => {
    if (revision === 0 && bootstrapped.current) return;
    let active = true;
    api<Overview>(`/overview?window=${encodeURIComponent(windowId)}`).then(data => {
      if (active && bindWorkspace(data.workspaceId)) {
        seedOverviewData(data.workspaceId, data);
        setOverview(data);
      }
    })
      .catch(error => { if (active) notify(error.message, true); });
    return () => { active = false; };
  }, [revision, windowId]);
  useLayoutEffect(() => {
    let moving = false;
    let requested: { route: string; hint: SwitchHint } | undefined;
    const sendLocation = () => {
      if (parentOrigin.current) window.parent.postMessage({ type: 'cairn:studio-location', url: location.href } satisfies StudioToDshMessage, parentOrigin.current);
    };
    const update = async () => {
      if (moving || (location.hash.slice(1) === route && !requested)) return;
      moving = true;
      if (guards.current.size && !await runNavigationGuards(guards.current, true)) {
        moving = false;
        requested = undefined;
        history.replaceState(null, '', route ? `#${route}` : `${location.pathname}${location.search}`);
        return;
      }
      finishUndo();
      setNotice(undefined);
      const next = location.hash.slice(1);
      const hint = requested?.route === next ? requested.hint : undefined;
      requested = undefined;
      moving = false;
      const applyRoute = () => {
        setSwitchHint(hint);
        setRoute(next);
        if (!next || next === 'overview') setRevision(value => value + 1);
      };
      if (next === 'projects' || next === 'about') applyRoute();
      else startTransition(applyRoute);
      sendLocation();
    };
    const onMessage = (event: MessageEvent<DshToStudioMessage>) => {
      if (window.parent === window || event.source !== window.parent || event.origin === 'null') return;
      const message = event.data;
      if (message?.type === 'cairn:studio-connect') {
        parentOrigin.current = event.origin;
        sendLocation();
      } else if (event.origin === parentOrigin.current && message?.type === 'cairn:studio-refresh') location.reload();
      else if (event.origin === parentOrigin.current && message?.type === 'cairn:studio-navigate' &&
        typeof message.hash === 'string' && message.hash.startsWith('#')) {
        const selection = targetSchema.safeParse(message.selection).data;
        const locale = selection && 'locale' in selection && selection.locale || message.locale;
        const hint = { selection, locale, route: message.route, scrollY: message.scrollY };
        const next = selection ? studioHashForTarget(selection) : message.hash.slice(1);
        requested = { route: next, hint };
        if (next === location.hash.slice(1)) void update();
        else location.hash = next;
      }
    };
    updateRoute.current = () => void update();
    addEventListener('hashchange', update);
    addEventListener('message', onMessage);
    return () => {
      removeEventListener('hashchange', update);
      removeEventListener('message', onMessage);
    };
  }, [route]);
  useEffect(() => { window.scrollTo(0, 0); }, [route]);
  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    localStorage.setItem('cairn-studio-theme', theme);
  }, [theme]);
  useEffect(() => {
    if (!notice || notice.error) return;
    const timer = setTimeout(() => setNotice(undefined), 4200);
    return () => clearTimeout(timer);
  }, [notice]);
  useEffect(() => {
    if (!undoNotice || paused) return;
    const start = performance.now();
    const timer = setTimeout(() => { if (pendingUndo.current === undoNotice) finishUndo(); }, undoNotice.remaining);
    return () => {
      clearTimeout(timer);
      undoNotice.remaining -= performance.now() - start;
    };
  }, [undoNotice, paused]);
  useEffect(() => {
    const unload = () => {
      finishUndo();
      void api(`/studio/window?id=${encodeURIComponent(windowId)}`, 'DELETE', undefined, true).catch(() => {});
    };
    addEventListener('pagehide', unload);
    return () => removeEventListener('pagehide', unload);
  }, [windowId]);

  const flushEdits = (leaving = false) => runNavigationGuards(guards.current, leaving);

  async function controlPreview(stop = false) {
    const tab = stop ? null : window.open('', '_blank');
    if (tab) tab.opener = null;
    setPreviewBusy(true);
    try {
      if (stop) { await api('/preview', 'DELETE'); notify('已停止预览'); }
      else {
        if (!await flushEdits()) { tab?.close(); return; }
        const { url } = await api<{ url: string }>('/preview', 'POST');
        if (tab) tab.location.href = url;
      }
    } catch (error) { tab?.close(); notify((error as Error).message, true); }
    finally { setPreviewBusy(false); }
  }

  const navigate = (target: string) => { location.hash = target; updateRoute.current(); setDrawer(false); };
  const component = overview?.siteMissing ? items[0] : items.find(item => item.id === view)!;
  const ActiveView = component.component;
  const toast = notice && <div className="toast">
    <span role={notice.error ? 'alert' : 'status'}>{notice.message}</span>
    <Button className="icon-button" aria-label="关闭提示" onClick={() => setNotice(undefined)}><X size={18} /></Button></div>;

  function navigation() {
    return <>
      <a className="brand" href="#overview" onClick={event => { event.preventDefault(); navigate('overview'); }}>
        {overview?.avatarMediaId ? <img src={mediaUrl(overview.avatarMediaId)} alt="" /> : <Sprout size={23} aria-hidden="true" />}
        <strong>{overview?.siteName ?? 'Cairn'}</strong></a>
      <nav aria-label="工作台导航">
        {groups.map(group => <ul className="nav-list" key={group[0].id}>{group.map(item => {
          const { id, name, icon: Icon } = item;
          if (id === 'comments' && !overview?.commentsEnabled) return null;
          const options = 'section' in item ? (sectionDraft ?? overview?.sections)?.[item.section] : undefined;
          return <li key={id}><a href={`#${id}`} className="nav-item" aria-current={view === id ? 'page' : undefined}
            data-disabled={options?.enabled === false || undefined} onClick={event => { event.preventDefault(); navigate(id); }}><Icon size={18} aria-hidden="true" />{options?.label?.zh?.trim() || name}{id === 'comments' && pendingComments > 0 && <span className="nav-count">{pendingComments}</span>}</a></li>; })}</ul>)}
      </nav>
      <div className="sidebar-footer">
        <div className="sidebar-controls">
          <Button className="preview-button" disabled={previewBusy || !overview || !!overview.siteMissing} onClick={() => void controlPreview()}>
            {previewBusy ? '正在启动…' : overview?.previewUrl ? '打开预览' : '本地预览'}</Button>
          {overview?.previewUrl && <Button className="icon-button" aria-label="停止预览" onClick={() => void controlPreview(true)} disabled={previewBusy}><Square size={15} /></Button>}
          <Button className="icon-button" aria-label={theme === 'dark' ? '切换浅色主题' : '切换深色主题'}
            onClick={() => setTheme(theme === 'dark' ? 'light' : 'dark')}>{theme === 'dark' ? <Sun size={18} /> : <Moon size={18} />}</Button>
        </div>
      </div>
    </>;
  }

  return <Studio.Provider value={{ overview, bilingual, entryKey, revision, switchHint, clearSwitchHint, guardNavigation, flushEdits, setSectionDraft, setSavedBilingual,
    refresh, confirm, reloadWorkspace, navigate, notify, notifyUndo }}>
    <aside className="sidebar">{navigation()}</aside>
    <header className="mobile-bar"><Button className="icon-button" aria-label="打开导航" aria-expanded={drawer} onClick={() => setDrawer(true)}><Menu size={22} /></Button>
      <strong>{overview?.siteName ?? 'Cairn'}</strong></header>
    {drawer && <Modal title="工作台导航" className="drawer" close={() => setDrawer(false)}>{navigation()}</Modal>}
    {decision && <Modal title={decision.title} showClose={false} close={() => decide(false)}>
      <div className="actions modal-actions"><Button onClick={() => decide(false)}>{decision.cancel}</Button>
        <Button primary autoFocus onClick={() => decide(true)}>{decision.accept}</Button></div>
    </Modal>}
    <main className="workspace" id="workspace">
      <Suspense fallback={<p className="meta">正在读取</p>}>{overview ? <>
        {!overview.siteMissing && <HomeView key={overview.workspaceId} active={view === 'home'} />}
        {(overview.siteMissing || view !== 'home') && <ActiveView key={`${overview.workspaceId}:${section === 'articles' || section === 'gallery' ? section : routePath}`} />}
      </> : <p className="meta">正在读取</p>}</Suspense>
    </main>
    {(undoNotice || toast) && <div className="toast-stack" role="region" aria-label="提示">
      {toast}
      {undoNotice && <div className="toast" onPointerEnter={event => { if (event.pointerType === 'mouse') setPaused(true); }}
        onPointerLeave={() => setPaused(false)}>
        <span role="status">{undoNotice.actions.length > 1 ? `已移除 ${undoNotice.actions.length} 项` : undoNotice.message}</span>
        <Button className="text-button" onClick={() => finishUndo(true)}>撤销</Button>
        <Button className="icon-button" aria-label="关闭撤销提示" onClick={() => finishUndo()}><X size={18} /></Button>
      </div>}
    </div>}
  </Studio.Provider>;
}
