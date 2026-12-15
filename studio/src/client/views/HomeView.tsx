import { useEffect, useMemo, useRef, useState } from 'react';
import { Monitor, PanelRightClose, PanelRightOpen, Smartphone, X } from 'lucide-react';
import { resolveHomeConfig } from '@cairn/shared/schemas';
import type { EditTarget, Locale, Site } from '@cairn/shared';
import type { ColorMode } from '@cairn/shared/theme';
import type { CanvasToStudioMessage, DesignPanel, StudioToCanvasMessage } from '@cairn/shared/frame-messages';
import type { Entry } from '../../contracts.ts';
import { canonicalJson, homeFieldNames, homeFieldValue } from '../../home-fields.ts';
import { entryPath, api } from '../api.ts';
import { useData, useEntries, useNavigationGuard, useStudio } from '../context.ts';
import { useWritingUploads } from '../components/useWritingUploads.ts';
import { Button, Header, Language, newKey, SaveConflict, SaveState } from '../components/ui.tsx';
import { useAutosave, useSaveQueue, useSaveShortcut } from '../components/useAutosave.ts';
import type { SaveStatus } from '../components/useAutosave.ts';

import { HomeCardPanel } from './HomeCardPanel.tsx';
import { HomeStructurePanel } from './HomeStructurePanel.tsx';
import { HomeAppearancePanel } from './HomeAppearancePanel.tsx';
import { invalidHome, isNowRowIncomplete, prepareHome, prepareNow } from './home-helpers.ts';
import type { HomeConfigPatch, HomeRows } from './home-helpers.ts';
type DeviceMode = 'desktop' | 'mobile';
type DesktopPref = { open: boolean; panel: DesignPanel };
function prefKey(workspaceId: string) {
  return `cairn-design-panel:${workspaceId}`;
}

function routeCacheKey(workspaceId: string) {
  return `cairn-design-route:${workspaceId}`;
}

function readDesktopPref(workspaceId: string): DesktopPref | undefined {
  try {
    const raw = JSON.parse(localStorage.getItem(prefKey(workspaceId)) ?? 'null') as Partial<DesktopPref> | null;
    if (!raw || typeof raw.open !== 'boolean') return undefined;
    if (raw.panel === 'card' || raw.panel === 'structure' || raw.panel === 'appearance') {
      return { open: raw.open, panel: raw.panel };
    }
    return { open: raw.open, panel: 'card' };
  } catch {
    return undefined;
  }
}

function writeDesktopPref(workspaceId: string, pref: DesktopPref) {
  try {
    localStorage.setItem(prefKey(workspaceId), JSON.stringify(pref));
  } catch {}
}

function parseHashQuery(): { panel?: DesignPanel; focus?: string } {
  const query = location.hash.split('?')[1];
  if (!query) return {};
  const params = new URLSearchParams(query);
  const rawPanel = params.get('panel');
  const panel: DesignPanel | undefined = rawPanel === 'card' || rawPanel === 'structure' || rawPanel === 'appearance'
    ? rawPanel : undefined;
  return { panel, focus: params.get('focus') ?? undefined };
}

function selectionPanel(target?: EditTarget): { panel: DesignPanel; anchor?: string } | undefined {
  if (target?.kind === 'theme') return { panel: 'appearance' };
  if (target?.kind === 'now') return { panel: 'card', anchor: target.id ? `now-${target.id}` : 'now' };
  if (target?.kind !== 'site') return;
  const { field } = target;
  if (field === 'sections') return { panel: 'structure', anchor: 'nav' };
  if (field === 'homeRecentWriting' || field === 'homeRecentGames' || field === 'homeFeaturedAlbums') return { panel: 'structure', anchor: 'home' };
  return { panel: 'card', anchor: field === 'social' ? 'links' : field };
}

function isHomePathname(pathname: string) {
  const clean = pathname.replace(/\/+$/, '') || '/';
  return clean === '/' || clean === '/en';
}

async function saveHome(entry: Entry<'site'>, previous: Entry<'site'>, baseRevision?: string) {
  const changes = homeFieldNames.flatMap(field => {
    const before = homeFieldValue(previous.data, field);
    const value = homeFieldValue(entry.data, field);
    return canonicalJson(before) === canonicalJson(value) ? [] : [{ field, value }];
  });
  if (!changes.length && baseRevision) return previous;
  return api<Entry<'site'>>('/home', 'PATCH', { changes, baseRevision });
}

function HomeEditor({ initial, initialNow }: { initial: Entry<'site'>; initialNow: Entry<'now'> }) {
  const { overview, bilingual, refresh, switchHint, clearSwitchHint, navigate } = useStudio();
  const workspaceId = overview!.workspaceId;
  const isEmptySite = !overview?.profileReady && !overview?.hasContent && !overview?.publication?.last;

  const [initialHint] = useState(() => switchHint);
  const [hashTarget] = useState(() => parseHashQuery());
  const [isNarrow, setIsNarrow] = useState(() => matchMedia('(max-width: 840px)').matches);
  const [desktopPref, setDesktopPref] = useState<DesktopPref>(() => readDesktopPref(workspaceId) ?? { open: true, panel: 'card' });

  const socialMeta = useRef<HomeRows['socialMeta']['current']>(initial.data.social.map(item => ({ id: newKey('soc'), saved: item })));
  const footerMeta = useRef<HomeRows['footerMeta']['current']>(initial.data.footer.map(item => ({ id: newKey('ftr'), saved: item })));
  const whisperMeta = useRef<HomeRows['whisperMeta']['current']>(initial.data.whispers.map(item => ({ id: newKey('wsp'), saved: item })));

  const rows = { socialMeta, footerMeta, whisperMeta };

  const initialPanelState = (): { open: boolean; panel: DesignPanel; showEmpty: boolean; focusField?: string; anchor?: string } => {
    if (hashTarget.panel || hashTarget.focus) {
      return {
        open: true,
        panel: hashTarget.panel ?? 'card',
        showEmpty: true,
        focusField: hashTarget.focus === 'greeting' || hashTarget.focus === 'description' ? hashTarget.focus : undefined,
        anchor: hashTarget.focus,
      };
    }
    const selection = selectionPanel(initialHint?.selection);
    if (selection) return { ...selection, open: true, showEmpty: isEmptySite || selection.panel === 'card' };
    if (matchMedia('(max-width: 840px)').matches) return { open: false, panel: desktopPref.panel, showEmpty: isEmptySite };
    return { open: desktopPref.open, panel: desktopPref.panel, showEmpty: isEmptySite };
  };

  const boot = useMemo(initialPanelState, []);
  const [panel, setPanel] = useState<DesignPanel>(boot.panel);
  const [inspectorOpen, setInspectorOpen] = useState<boolean>(boot.open);
  const [showEmptyCard, setShowEmptyCard] = useState<boolean>(boot.showEmpty);
  const [device, setDevice] = useState<DeviceMode>('desktop');
  const [locale, setLocale] = useState<Locale>(() => bilingual ? initialHint?.locale ?? 'zh' : 'zh');
  const [canvasTheme, setCanvasTheme] = useState<ColorMode>(() => (document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light'));
  const initialRoute = useMemo(() => {
    if (hashTarget.panel === 'card' || hashTarget.focus === 'greeting' || hashTarget.focus === 'description') return '/';
    if (initialHint?.route !== undefined) return initialHint.route;
    try {
      return sessionStorage.getItem(routeCacheKey(workspaceId)) || '/';
    } catch {
      return '/';
    }
  }, [workspaceId]);
  const [canvasRoute, setCanvasRoute] = useState<string>(initialRoute);
  const [appearanceStatus, setAppearanceStatus] = useState<SaveStatus>('saved');
  const [workbenchWidth, setWorkbenchWidth] = useState(1440);

  const [previewBase, setPreviewBase] = useState<string>();
  const [previewSrc, setPreviewSrc] = useState<string>();
  const [previewError, setPreviewError] = useState('');
  const frame = useRef<HTMLIFrameElement>(null);
  const workbenchRef = useRef<HTMLDivElement>(null);
  const inspectorRef = useRef<HTMLElement>(null);
  const pendingFocusField = useRef<string | undefined>(boot.focusField);
  const pendingAnchor = useRef<string | undefined>(boot.anchor);
  const packet = useRef<(event: MessageEvent<CanvasToStudioMessage>) => void>(() => {});

  const buildIframeUrl = (base: string, routePath: string, lang: Locale, emptyFlag: boolean, scrollY?: number) => {
    const clean = routePath.replace(/^\/+/, '');
    const normalized = lang === 'en' && bilingual
      ? (clean.startsWith('en/') || clean === 'en' ? clean : `en/${clean}`)
      : clean.replace(/^en(?:\/|$)/, '');
    const target = new URL(normalized, base);
    target.searchParams.set('cairn-studio', location.origin);
    target.searchParams.set('cairn-theme', canvasTheme);
    if (emptyFlag) target.searchParams.set('cairn-empty', '1');
    if (scrollY && scrollY > 0) target.hash = `cairn-scroll=${Math.round(scrollY)}`;
    return target.href;
  };

  function postToCanvas(payload: StudioToCanvasMessage) {
    if (!previewBase || !frame.current?.contentWindow) return;
    frame.current.contentWindow.postMessage(payload, new URL(previewBase).origin);
  }

  function scrollInspectorTo(anchor?: string) {
    if (!anchor || !inspectorRef.current) return;
    requestAnimationFrame(() => {
      const container = inspectorRef.current;
      const target = container?.querySelector<HTMLElement>(`[data-anchor="${anchor}"]`);
      if (!container || !target) return;
      const headHeight = container.querySelector<HTMLElement>('.home-inspector-head')?.offsetHeight ?? 0;
      const top = target.getBoundingClientRect().top - container.getBoundingClientRect().top + container.scrollTop - headHeight - 12;
      container.scrollTo({ top: Math.max(0, top), behavior: 'smooth' });
    });
  }

  function startPreview() {
    setPreviewError('');
    return api<{ url: string }>('/preview', 'POST').then(({ url }) => {
      setPreviewBase(url);
      setPreviewSrc(buildIframeUrl(url, initialRoute, locale, showEmptyCard, initialHint?.scrollY));
      refresh();
    }, error => setPreviewError(error.message));
  }

  useEffect(() => {
    void startPreview();
  }, []);

  useEffect(() => {
    if (!switchHint) return;
    if (switchHint !== initialHint) {
      if (!previewBase) return;
      const selection = selectionPanel(switchHint.selection);
      const lang = bilingual ? switchHint.locale ?? locale : 'zh';
      const showEmpty = showEmptyCard || selection?.panel === 'card';
      if (selection) {
        setPanel(selection.panel);
        setInspectorOpen(true);
        setShowEmptyCard(showEmpty);
        scrollInspectorTo(selection.anchor);
      }
      setLocale(lang);
      setPreviewSrc(buildIframeUrl(previewBase, switchHint.route ?? canvasRoute, lang, showEmpty, switchHint.scrollY));
    }
    clearSwitchHint();
  }, [switchHint, previewBase]);

  useEffect(() => {
    const mq = matchMedia('(max-width: 840px)');
    const onChange = (event: MediaQueryListEvent) => {
      setIsNarrow(event.matches);
      if (event.matches) setInspectorOpen(false);
      else {
        const pref = readDesktopPref(workspaceId) ?? desktopPref;
        setInspectorOpen(pref.open);
        setPanel(pref.panel);
      }
    };
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, [workspaceId, desktopPref]);

  useEffect(() => {
    const el = workbenchRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(entries => {
      const width = entries[0]?.contentRect.width;
      if (width) setWorkbenchWidth(width);
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    const onHash = () => {
      const next = parseHashQuery();
      if (!next.panel && !next.focus) return;
      if (next.panel) setPanel(next.panel);
      setInspectorOpen(true);
      if (next.panel === 'card' || next.focus === 'greeting' || next.focus === 'description') {
        setShowEmptyCard(true);
        postToCanvas({ type: 'cairn:show-empty', showEmpty: true });
      }
      if (next.focus === 'greeting' || next.focus === 'description') {
        if (!isHomePathname(canvasRoute) && previewBase) {
          pendingFocusField.current = next.focus;
          setPreviewSrc(buildIframeUrl(previewBase, '', locale, true));
        } else {
          postToCanvas({ type: 'cairn:focus-field', field: next.focus });
        }
      } else if (next.focus) {
        scrollInspectorTo(next.focus);
      }
    };
    addEventListener('hashchange', onHash);
    return () => removeEventListener('hashchange', onHash);
  }, [canvasRoute, previewBase, locale]);

  useEffect(() => {
    const listener = (event: MessageEvent<CanvasToStudioMessage>) => packet.current(event);
    addEventListener('message', listener);
    return () => removeEventListener('message', listener);
  }, []);

  useEffect(() => {
    postToCanvas({ type: 'cairn:show-empty', showEmpty: showEmptyCard });
  }, [showEmptyCard]);

  const enqueue = useSaveQueue();
  const savedNowIds = useMemo(() => new Set((initialNow.data ?? []).map(item => item.id)), [initialNow]);
  const site = useAutosave({
    initial,
    prepare: (entry, previous) => prepareHome(entry, previous, rows),
    enqueue,
    save: saveHome,
    incomplete: entry => invalidHome(entry, rows).size > 0,
    onReload: ({ data }) => {
      socialMeta.current = data.social.map(item => ({ id: newKey('soc'), saved: item }));
      footerMeta.current = data.footer.map(item => ({ id: newKey('ftr'), saved: item }));
      whisperMeta.current = data.whispers.map(item => ({ id: newKey('wsp'), saved: item }));
    },
    hasPending: ({ data }, { data: stored }) => data.social.length > stored.social.length
      || data.footer.length > stored.footer.length || data.whispers.length > stored.whispers.length,
  });
  const now = useAutosave({
    initial: initialNow,
    prepare: prepareNow,
    enqueue,
    incomplete: entry => entry.data.some(item => isNowRowIncomplete(item, savedNowIds)),
    hasPending: ({ data }, stored) => data.length > stored.data.length,
  });
  const articles = useEntries('articles');
  const gallery = useEntries('gallery');

  const data = site.entry.data;
  const update = (value: Partial<Site>) => site.setEntry(previous => ({ ...previous, data: { ...previous.data, ...value } }));
  const resolvedHome = resolveHomeConfig(data);
  const updateHomeConfig = (patch: HomeConfigPatch) => {
    const nextCardOnly = patch.cardOnly ?? resolvedHome.cardOnly;
    const nextShowNow = patch.showNow ?? resolvedHome.showNow;
    const nextBlocks = patch.blocks ?? resolvedHome.blocks;
    postToCanvas({
      type: 'cairn:home-layout',
      cardOnly: nextCardOnly,
      showNow: nextShowNow,
      order: nextBlocks.map(item => item.key),
    });
    update({
      home: {
        mode: nextCardOnly ? 'card' : 'manual',
        showNow: nextShowNow,
        blocks: nextBlocks,
      },
    });
  };
  const uploads = useWritingUploads();
  const save = async (leaving = false) => await uploads.finish() && (await Promise.all([site.flush(leaving), now.flush(leaving)])).every(Boolean);
  useNavigationGuard(leaving => save(leaving));
  useSaveShortcut(() => void save(false));

  const states = [site.status, now.status, appearanceStatus];
  const invalid = invalidHome(site.entry, rows);
  const status = uploads.busy ? 'saving' : (['error', 'saving', 'pending'] as const).find(state => states.includes(state)) ?? 'saved';
  const isHomePage = isHomePathname(canvasRoute);

  const editWorkTarget = useMemo(() => {
    const clean = canvasRoute.replace(/^\/+/, '').replace(/^en(?:\/|$)/, '').replace(/\/+$/, '');
    if (clean.startsWith('writing/')) {
      const slug = clean.slice('writing/'.length);
      const matched = articles?.find(item => item.data.slug === slug);
      if (matched) return { label: '编辑此文', hash: `articles/${encodeURIComponent(matched.key)}` };
    }
    if (clean.startsWith('gallery/') && clean !== 'gallery/all') {
      const slug = clean.slice('gallery/'.length);
      const matched = gallery?.find(item => item.data.slug === slug);
      if (matched) return { label: '编辑影集', hash: `gallery/${encodeURIComponent(matched.key)}` };
    }
    return undefined;
  }, [canvasRoute, articles, gallery]);

  const userChoosePanel = (nextPanel: DesignPanel) => {
    setPanel(nextPanel);
    setInspectorOpen(true);
    if (nextPanel === 'card') {
      setShowEmptyCard(true);
      if (!isHomePage && previewBase) {
        setPreviewSrc(buildIframeUrl(previewBase, '', locale, true));
      }
    }
    if (!isNarrow) {
      const pref: DesktopPref = { open: true, panel: nextPanel };
      setDesktopPref(pref);
      writeDesktopPref(workspaceId, pref);
    }
  };

  const userToggleInspector = () => {
    const nextOpen = !inspectorOpen;
    setInspectorOpen(nextOpen);
    if (!isNarrow) {
      const pref: DesktopPref = { open: nextOpen, panel };
      setDesktopPref(pref);
      writeDesktopPref(workspaceId, pref);
    }
  };

  const switchLocale = (nextLocale: Locale) => {
    if (nextLocale === locale) return;
    setLocale(nextLocale);
    if (previewBase) {
      setPreviewSrc(buildIframeUrl(previewBase, canvasRoute, nextLocale, showEmptyCard));
    }
  };

  const switchCanvasTheme = (mode: ColorMode) => {
    setCanvasTheme(mode);
    postToCanvas({ type: 'cairn:set-theme', theme: mode });
  };

  const syncInlineCopyToCanvas = (lang: Locale) => {
    postToCanvas({
      type: 'cairn:sync-copy',
      values: {
        greeting: data.greeting[lang] ?? '',
        description: data.description[lang] ?? '',
        author: data.author[lang] ?? '',
        homeRecentWriting: data.copy?.homeRecentWriting?.[lang] ?? '',
        homeRecentGames: data.copy?.homeRecentGames?.[lang] ?? '',
        homeFeaturedAlbums: data.copy?.homeFeaturedAlbums?.[lang] ?? '',
      },
    });
  };

  packet.current = event => {
    if (!previewBase || event.origin !== new URL(previewBase).origin || event.source !== frame.current?.contentWindow) return;
    const message = event.data;
    if (!message || (message.locale !== 'zh' && message.locale !== 'en')) return;
    if (message.type === 'cairn:ready') {
      const lang = message.locale;
      setLocale(lang);
      if (typeof message.route === 'string') {
        setCanvasRoute(message.route);
        try { sessionStorage.setItem(routeCacheKey(workspaceId), message.route); } catch {}
      }
      if (message.theme === 'light' || message.theme === 'dark') setCanvasTheme(message.theme);
      postToCanvas({ type: 'cairn:show-empty', showEmpty: showEmptyCard });
      syncInlineCopyToCanvas(lang);
      if (pendingFocusField.current) {
        const field = pendingFocusField.current;
        pendingFocusField.current = undefined;
        postToCanvas({ type: 'cairn:focus-field', field });
      }
      if (pendingAnchor.current) {
        const anchor = pendingAnchor.current;
        pendingAnchor.current = undefined;
        scrollInspectorTo(anchor);
      }
      return;
    }
    if (message.type === 'cairn:panel') {
      setPanel(message.panel);
      setInspectorOpen(true);
      if (message.panel === 'card') setShowEmptyCard(true);
      scrollInspectorTo(message.anchor);
      return;
    }
    if (message.type === 'cairn:focus-panel') {
      if (inspectorOpen) setPanel(message.panel);
      return;
    }
    if (message.type === 'cairn:copy' && typeof message.value === 'string') {
      const language = message.locale;
      const field = message.field;
      if (field === 'author' || field === 'greeting' || field === 'description') {
        site.setEntry(previous => ({ ...previous, data: { ...previous.data, [field]: { ...previous.data[field], [language]: message.value } } }));
      } else {
        site.setEntry(previous => ({
          ...previous,
          data: {
            ...previous.data,
            copy: { ...previous.data.copy, [field]: { ...previous.data.copy?.[field], [language]: message.value } },
          },
        }));
      }
    }
  };

  const overlayInspector = !isNarrow && device === 'desktop' && inspectorOpen && workbenchWidth < 1190;

  return <Language.Provider value={locale}>
    <div className="design-shell">
      <header className="design-topbar">
        <div className="design-topbar-left">
          <h1 className="design-title">网站设计</h1>
          <SaveState status={status} retry={() => void save(false)} />
          {bilingual && <div className="segmented design-locale" role="group" aria-label="画布语言">
            <button type="button" aria-pressed={locale === 'zh'} onClick={() => switchLocale('zh')}>中</button>
            <button type="button" aria-pressed={locale === 'en'} onClick={() => switchLocale('en')}>EN</button>
          </div>}
          {editWorkTarget && <Button className="text-button" onClick={() => navigate(editWorkTarget.hash)}>{editWorkTarget.label}</Button>}
        </div>

        <div className="segmented design-device" role="group" aria-label="视口设备">
          <button type="button" aria-pressed={device === 'desktop'} onClick={() => setDevice('desktop')}>
            <Monitor size={16} aria-hidden="true" /><span>桌面</span>
          </button>
          <button type="button" aria-pressed={device === 'mobile'} onClick={() => setDevice('mobile')}>
            <Smartphone size={16} aria-hidden="true" /><span>手机</span>
          </button>
        </div>

        <div className="design-topbar-right">
          <div className="design-tabs" role="group" aria-label="设计分区">
            <button type="button" className="button text-button" aria-pressed={inspectorOpen && panel === 'card'} onClick={() => userChoosePanel('card')}>名片</button>
            <button type="button" className="button text-button" aria-pressed={inspectorOpen && panel === 'structure'} onClick={() => userChoosePanel('structure')}>结构</button>
            <button type="button" className="button text-button" aria-pressed={inspectorOpen && panel === 'appearance'} onClick={() => userChoosePanel('appearance')}>外观</button>
          </div>
          <Button className="icon-button" aria-label={inspectorOpen ? '收起编辑栏' : '展开编辑栏'} title={inspectorOpen ? '收起编辑栏' : '展开编辑栏'}
            aria-expanded={inspectorOpen} onClick={userToggleInspector}>
            {inspectorOpen ? <PanelRightClose size={18} /> : <PanelRightOpen size={18} />}
          </Button>
        </div>
      </header>

      <div ref={workbenchRef} className="home-workbench"
        data-inspector={inspectorOpen ? 'open' : undefined}
        data-overlay={overlayInspector || undefined}
        data-device={device}>
        <div className="home-canvas">
          <SaveConflict {...site} />
          <SaveConflict {...now} />
          {previewSrc ? (
            <div className="canvas-viewport" data-device={device}>
              <iframe ref={frame} title="网站编辑预览" src={previewSrc} />
            </div>
          ) : (
            <div className="canvas-message">
              {previewError ? <><p role="alert">{previewError}</p><Button onClick={() => void startPreview()}>重新打开预览</Button></> : <p role="status">正在打开网站预览…</p>}
            </div>
          )}
        </div>

        <aside ref={inspectorRef} className="home-inspector" aria-label="网站设计面板" hidden={!inspectorOpen}>
          <div className="home-inspector-head">
            <strong>{panel === 'card' ? '个人名片' : panel === 'structure' ? '结构与导航' : '外观'}</strong>
            <Button className="icon-button" aria-label="收起编辑栏" onClick={userToggleInspector}><X size={18} /></Button>
          </div>

          <div className="settings-stack home-editor"
            onCompositionStart={() => { site.composition.onCompositionStart(); now.composition.onCompositionStart(); }}
            onCompositionEnd={() => { site.composition.onCompositionEnd(); now.composition.onCompositionEnd(); }}
            onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) { site.composition.onBlur(); now.composition.onBlur(); } }}>

            <HomeCardPanel hidden={panel !== 'card'} data={data} update={update} setSiteEntry={site.setEntry}
              invalid={invalid} locale={locale} resolvedHome={resolvedHome} updateHomeConfig={updateHomeConfig}
              rows={rows} postToCanvas={postToCanvas} setShowEmptyCard={setShowEmptyCard} trackUpload={uploads.track}
              nowEntry={now.entry} setNowEntry={now.setEntry} savedNowIds={savedNowIds} />

            <HomeStructurePanel hidden={panel !== 'structure'} data={data} update={update} setSiteEntry={site.setEntry}
              isHomePage={isHomePage} locale={locale} resolvedHome={resolvedHome} updateHomeConfig={updateHomeConfig} postToCanvas={postToCanvas} />

            <HomeAppearancePanel hidden={panel !== 'appearance'} mode={canvasTheme} onModeChange={switchCanvasTheme}
              hasHero={Boolean(data.hero?.light?.mediaId || data.hero?.dark?.mediaId)} onJumpToHero={() => {
                userChoosePanel('card');
                scrollInspectorTo('hero');
              }}
              ensureHeroSaved={() => save(false)} postToCanvas={postToCanvas} onStatusChange={setAppearanceStatus} />
          </div>
        </aside>
      </div>

    </div>
  </Language.Provider>;
}

export function HomeView() {
  const { overview } = useStudio();
  const site = useData<Entry<'site'>>(entryPath('site'));
  const now = useData<Entry<'now'>>(entryPath('now'));
  return overview && site && now ? <HomeEditor initial={site} initialNow={now} /> : <Header title="网站设计" />;
}
