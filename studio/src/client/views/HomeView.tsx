import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Monitor, PanelRightClose, PanelRightOpen, Smartphone, X } from 'lucide-react';
import { HOME_COPY_FIELDS, SECTIONS } from '@cairn/shared/sections';
import { resolveHomeConfig } from '@cairn/shared/schemas';
import { mapPreviewToStudioHash, parsePublicRoute } from '@cairn/shared/routes';
import type { EditTarget } from '@cairn/shared/operations';
import type { Locale, Section, Site } from '@cairn/shared';
import type { ColorMode } from '@cairn/shared/theme';
import type { CanvasToStudioMessage, DesignPanel, StudioToCanvasMessage } from '@cairn/shared/frame-messages';
import type { Entry } from '../../contracts.ts';
import { canonicalJson, homeFields, homeFieldValue } from '../../home-fields.ts';
import { entryPath, api } from '../api.ts';
import { useData, useEntries, useNavigationGuard, useStudio } from '../context.ts';
import { useWritingUploads } from '../components/useWritingUploads.ts';
import { Button, Header, Language, SaveConflict, SaveState } from '../components/ui.tsx';
import { useAutosave, useSaveQueue, useSaveShortcut } from '../components/useAutosave.ts';
import type { SaveStatus } from '../components/useAutosave.ts';

import { HomeCardPanel } from './HomeCardPanel.tsx';
import { HomeStructurePanel } from './HomeStructurePanel.tsx';
import { HomeAppearancePanel } from './HomeAppearancePanel.tsx';
import { isNowRowIncomplete, prepareNow, scrollInspectorAnchor, useHomeRows } from './home-helpers.ts';
type DeviceMode = 'desktop' | 'mobile';
type DesktopPref = { open: boolean; panel: DesignPanel };
const cardCopyFields = ['greeting', 'description'];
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
  if (HOME_COPY_FIELDS.some(key => key === field)) return { panel: 'structure', anchor: 'home' };
  return { panel: 'card', anchor: field === 'social' ? 'links' : field };
}

function isHomePathname(pathname: string) {
  const clean = pathname.replace(/\/+$/, '') || '/';
  return clean === '/' || clean === '/en';
}

function sectionFromCanvasRoute(pathname: string): Section | undefined {
  const clean = pathname.replace(/^\/+/, '').replace(/^en(?:\/|$)/, '').replace(/\/+$/, '');
  return Object.keys(SECTIONS).find(key => clean === key) as Section | undefined;
}

async function saveHome(entry: Entry<'site'>, previous: Entry<'site'>, baseRevision?: string) {
  const stored = previous.data;
  const changes = homeFields.flatMap(field => {
    const before = homeFieldValue(stored, field);
    const value = homeFieldValue(entry.data, field);
    return canonicalJson(before) === canonicalJson(value) ? [] : [{ field, value }];
  });
  if (!changes.length && baseRevision) return previous;
  return api<Entry<'site'>>('/home', 'PATCH', { changes, baseRevision });
}

function HomeEditor({ initial, initialNow, active }: { initial: Entry<'site'>; initialNow: Entry<'now'>; active: boolean }) {
  const { overview, bilingual, switchHint, clearSwitchHint, navigate, setSectionDraft } = useStudio();
  const workspaceId = overview!.workspaceId;
  const isEmptySite = !overview?.profileReady && !overview?.hasContent && !overview?.publication?.last;

  const [initialHint] = useState(() => switchHint);
  const [hashTarget] = useState(() => parseHashQuery());
  const [isNarrow, setIsNarrow] = useState(() => matchMedia('(max-width: 840px)').matches);
  const [desktopPref, setDesktopPref] = useState<DesktopPref>(() => readDesktopPref(workspaceId) ?? { open: true, panel: 'card' });

  const rows = useHomeRows(initial.data);

  const initialPanelState = (): { open: boolean; panel: DesignPanel; showEmpty: boolean; focusField?: string; anchor?: string } => {
    if (hashTarget.panel || hashTarget.focus) {
      return {
        open: true,
        panel: hashTarget.panel ?? 'card',
        showEmpty: true,
        focusField: hashTarget.focus && cardCopyFields.includes(hashTarget.focus) ? hashTarget.focus : undefined,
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
    if (hashTarget.panel === 'card' || cardCopyFields.includes(hashTarget.focus ?? '')) return '/';
    if (initialHint?.route !== undefined) return initialHint.route;
    try {
      return sessionStorage.getItem(routeCacheKey(workspaceId)) || '/';
    } catch {
      return '/';
    }
  }, [workspaceId]);
  const [canvasRoute, setCanvasRoute] = useState<string>(initialRoute);
  const [canvasReady, setCanvasReady] = useState(0);
  const [appearanceStatus, setAppearanceStatus] = useState<SaveStatus>('saved');
  const [savePulse, setSavePulse] = useState(0);

  const [previewBase, setPreviewBase] = useState<string | undefined>(overview?.previewUrl);
  const [previewSrc, setPreviewSrc] = useState(() => overview?.previewUrl &&
    buildIframeUrl(overview.previewUrl, initialRoute, locale, showEmptyCard, initialHint?.scrollY));
  const instance = useRef(overview?.previewInstanceId);
  const committedCanvas = useRef({ locale, navId: 0 });
  const [previewError, setPreviewError] = useState('');
  const frame = useRef<HTMLIFrameElement>(null);
  const inspectorRef = useRef<HTMLElement>(null);
  const pendingFocusField = useRef<string | undefined>(boot.focusField);
  const [pendingAnchor, scrollInspectorTo] = useState(boot.anchor);
  const packet = useRef<(event: MessageEvent<CanvasToStudioMessage>) => void>(() => {});

  function buildIframeUrl(base: string, routePath: string, lang: Locale, emptyFlag: boolean, scrollY?: number) {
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
  }

  function postToCanvas(payload: StudioToCanvasMessage) {
    if (!previewBase || !frame.current?.contentWindow) return;
    frame.current.contentWindow.postMessage(payload, new URL(previewBase).origin);
  }

  useLayoutEffect(() => {
    if (!pendingAnchor || !inspectorOpen) return;
    const container = inspectorRef.current;
    const target = container?.querySelector<HTMLElement>(`[data-anchor="${CSS.escape(pendingAnchor)}"]`);
    if (container && target && scrollInspectorAnchor(container, target)) scrollInspectorTo(undefined);
  }, [panel, inspectorOpen, pendingAnchor]);

  function startPreview() {
    setPreviewError('');
    function setInstance(url: string, id?: string) {
      if (instance.current === id && previewBase === url && previewSrc) return;
      instance.current = id;
      committedCanvas.current = { locale, navId: 0 };
      setPreviewBase(url);
      setPreviewSrc(buildIframeUrl(url, canvasRoute, locale, showEmptyCard, initialHint?.scrollY));
    }
    if (overview?.previewUrl) {
      setInstance(overview.previewUrl, overview.previewInstanceId);
      return Promise.resolve();
    }
    return api<{ url: string; previewInstanceId?: string }>('/preview', 'POST').then(({ url, previewInstanceId }) => {
      setInstance(url, previewInstanceId);
    }, error => { setPreviewSrc(undefined); setPreviewError(error.message); });
  }

  useEffect(() => { if (active) void startPreview(); }, [active, overview?.previewUrl, overview?.previewInstanceId]);
  useEffect(() => {
    if (active) return;
    postToCanvas({ type: 'cairn:pause' });
  }, [active]);

  useEffect(() => {
    if (!active || !switchHint) return;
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
      postToCanvas({ type: 'cairn:navigate', url: buildIframeUrl(previewBase, switchHint.route ?? canvasRoute, lang, showEmpty, switchHint.scrollY) });
    }
    clearSwitchHint();
  }, [active, switchHint, previewBase]);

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
    if (!active) return;
    const onHash = () => {
      const next = parseHashQuery();
      if (!next.panel && !next.focus) return;
      if (next.panel) setPanel(next.panel);
      setInspectorOpen(true);
      if (next.panel === 'card' || cardCopyFields.includes(next.focus ?? '')) {
        setShowEmptyCard(true);
        postToCanvas({ type: 'cairn:show-empty', showEmpty: true });
      }
      if (next.focus && cardCopyFields.includes(next.focus)) {
        if (!isHomePathname(canvasRoute) && previewBase) {
          pendingFocusField.current = next.focus;
          postToCanvas({ type: 'cairn:navigate', url: buildIframeUrl(previewBase, '', locale, true) });
        } else {
          postToCanvas({ type: 'cairn:focus-field', field: next.focus });
        }
      } else if (next.focus) {
        scrollInspectorTo(next.focus);
      }
    };
    addEventListener('hashchange', onHash);
    return () => removeEventListener('hashchange', onHash);
  }, [active, canvasRoute, previewBase, locale]);

  useEffect(() => {
    const listener = (event: MessageEvent<CanvasToStudioMessage>) => packet.current(event);
    addEventListener('message', listener);
    return () => removeEventListener('message', listener);
  }, []);

  useEffect(() => {
    if (active) postToCanvas({ type: 'cairn:show-empty', showEmpty: showEmptyCard });
  }, [active, showEmptyCard]);

  const enqueue = useSaveQueue();
  const savedNowIds = useMemo(() => new Set((initialNow.data ?? []).map(item => item.id)), [initialNow]);
  const site = useAutosave({
    initial,
    locale,
    prepare: rows.prepare,
    enqueue,
    save: saveHome,
    incomplete: entry => rows.invalid(entry).size > 0,
    onReload: ({ data }) => rows.reset(data),
    hasPending: ({ data }, { data: stored }) => data.social.length > stored.social.length
      || data.footer.length > stored.footer.length || data.whispers.length > stored.whispers.length,
  });
  const now = useAutosave({
    initial: initialNow,
    locale,
    prepare: prepareNow,
    enqueue,
    incomplete: entry => entry.data.some(item => isNowRowIncomplete(item, savedNowIds)),
    hasPending: ({ data }, stored) => data.length > stored.data.length,
  });
  const articles = useEntries('articles');
  const gallery = useEntries('gallery');

  const data = site.entry.data;
  useEffect(() => { setSectionDraft(active ? data.sections : undefined); }, [active, data.sections, setSectionDraft]);
  useEffect(() => () => setSectionDraft(undefined), [setSectionDraft]);
  const update = (value: Partial<Site>) => site.setEntry(previous => ({ ...previous, data: { ...previous.data, ...value } }));
  const resolvedHome = resolveHomeConfig(data);
  const updateHomeConfig = (blocks: typeof resolvedHome.blocks) => {
    update({ home: { blocks } });
  };
  const uploads = useWritingUploads();
  const save = async (leaving = false) => await uploads.finish() && (await Promise.all([site.flush(leaving), now.flush(leaving)])).every(Boolean);
  useNavigationGuard(leaving => save(leaving), active);
  const saveNow = useSaveShortcut(() => void save(false), () => setSavePulse(value => value + 1), active);

  const states = [site.status, now.status, appearanceStatus];
  const invalid = rows.invalid(site.entry);
  const status = uploads.busy ? 'saving' : (['error', 'saving', 'pending'] as const).find(state => states.includes(state)) ?? 'saved';
  const isHomePage = isHomePathname(canvasRoute);
  const sectionContext = isHomePage ? undefined : sectionFromCanvasRoute(canvasRoute);

  const editWorkTarget = useMemo(() => {
    const { entry } = parsePublicRoute(canvasRoute);
    if (!entry) return;
    const isArticle = entry.kind === 'articles';
    const matched = (isArticle ? articles : gallery)?.find(item => item.data.slug === entry.slug);
    if (matched) return { label: isArticle ? '编辑此文' : '编辑影集', hash: mapPreviewToStudioHash(canvasRoute, matched.key) };
  }, [canvasRoute, articles, gallery]);

  const userChoosePanel = (nextPanel: DesignPanel) => {
    setPanel(nextPanel);
    setInspectorOpen(true);
    if (nextPanel === 'card') {
      setShowEmptyCard(true);
      if (!isHomePage && previewBase) {
        postToCanvas({ type: 'cairn:navigate', url: buildIframeUrl(previewBase, '', locale, true) });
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
    if (previewBase) {
      postToCanvas({ type: 'cairn:navigate', url: buildIframeUrl(previewBase, canvasRoute, nextLocale, showEmptyCard) });
    }
  };

  const switchCanvasTheme = (mode: ColorMode) => {
    setCanvasTheme(mode);
    postToCanvas({ type: 'cairn:set-theme', theme: mode });
  };

  const syncInlineCopyToCanvas = (lang: Locale, route = canvasRoute) => {
    const other = lang === 'zh' ? 'en' : 'zh';
    const section = sectionFromCanvasRoute(route);
    const sectionValues = section ? {
      [`sectionTitle:${section}`]: {
        value: data.sections?.[section]?.title?.[lang] ?? '',
        fallback: data.sections?.[section]?.label?.[lang] ?? SECTIONS[section].defaultLabels[lang],
      },
    } : {};
    postToCanvas({
      type: 'cairn:sync-copy',
      locale: lang,
      navId: committedCanvas.current.navId,
      values: {
        greeting: { value: data.greeting[lang] ?? '', fallback: data.greeting[other]?.trim() || data.name },
        description: { value: data.description[lang] ?? '', fallback: data.description[other] ?? '' },
        author: { value: data.author[lang] ?? '', fallback: data.author[other]?.trim() || data.name },
        ...Object.fromEntries(HOME_COPY_FIELDS.map(key => [key, { value: data.copy?.[key]?.[lang] ?? '' }])),
        ...sectionValues,
      },
    });
  };

  useEffect(() => { if (active) syncInlineCopyToCanvas(locale); }, [active, data.name, data.greeting, data.description, data.author, data.copy, data.sections, locale, canvasRoute]);

  packet.current = event => {
    if (!previewBase || event.origin !== new URL(previewBase).origin || event.source !== frame.current?.contentWindow) return;
    const message = event.data;
    if (!message || (message.locale !== 'zh' && message.locale !== 'en') || message.navId < committedCanvas.current.navId) return;
    if (message.type === 'cairn:ready') {
      committedCanvas.current = { locale: message.locale, navId: message.navId };
      setCanvasReady(value => value + 1);
      const lang = message.locale;
      setLocale(lang);
      if (typeof message.route === 'string') {
        setCanvasRoute(message.route);
        if (active) syncInlineCopyToCanvas(lang, message.route);
        try { sessionStorage.setItem(routeCacheKey(workspaceId), message.route); } catch {}
      }
      if (message.theme === 'light' || message.theme === 'dark') setCanvasTheme(message.theme);
      if (!active) return;
      postToCanvas({ type: 'cairn:show-empty', showEmpty: showEmptyCard });
      if (pendingFocusField.current) {
        const field = pendingFocusField.current;
        pendingFocusField.current = undefined;
        postToCanvas({ type: 'cairn:focus-field', field });
      }
      return;
    }
    if (!active || message.navId !== committedCanvas.current.navId || message.locale !== committedCanvas.current.locale) return;
    if (message.type === 'cairn:panel') {
      setPanel(message.panel);
      setInspectorOpen(true);
      if (message.panel === 'card') setShowEmptyCard(true);
      scrollInspectorTo(message.anchor);
      return;
    }
    if (message.type === 'cairn:focus-panel') {
      setPanel(message.panel);
      setInspectorOpen(true);
      scrollInspectorTo(message.anchor);
      return;
    }
    if (message.type === 'cairn:save') {
      saveNow();
      return;
    }
    if (message.type === 'cairn:copy' && typeof message.value === 'string') {
      const language = message.locale;
      const field = message.field;
      if (field === 'description') {
        site.setEntry(previous => ({ ...previous, data: { ...previous.data,
          description: { ...previous.data.description, [language]: message.value } } }));
      } else if (field === 'author' || field === 'greeting') {
        site.setEntry(previous => ({ ...previous, data: { ...previous.data, [field]: { ...previous.data[field], [language]: message.value } } }));
      } else if (field.startsWith('sectionTitle:')) {
        const section = field.slice('sectionTitle:'.length) as Section;
        if (Object.hasOwn(SECTIONS, section)) {
          site.setEntry(previous => ({
            ...previous,
            data: {
              ...previous.data,
              sections: {
                ...previous.data.sections,
                [section]: { ...previous.data.sections?.[section], title: { ...previous.data.sections?.[section]?.title, [language]: message.value } },
              },
            },
          }));
        }
      } else {
        const copyField = field as typeof HOME_COPY_FIELDS[number];
        site.setEntry(previous => ({
          ...previous,
          data: {
            ...previous.data,
            copy: { ...previous.data.copy, [copyField]: { ...previous.data.copy?.[copyField], [language]: message.value } },
          },
        }));
      }
    }
  };

  return <Language.Provider value={locale}>
    <div className="design-shell" hidden={!active} aria-hidden={!active} inert={!active}>
      <header className="design-topbar">
        <div className="design-topbar-left">
          <h1 className="design-title">网站设计</h1>
          {bilingual && <div className="segmented design-locale" role="group" aria-label="画布语言">
            <button type="button" aria-pressed={locale === 'zh'} onClick={() => switchLocale('zh')}>中</button>
            <button type="button" aria-pressed={locale === 'en'} onClick={() => switchLocale('en')}>EN</button>
          </div>}
          {editWorkTarget && <Button className="text-button" onClick={() => navigate(editWorkTarget.hash)}>{editWorkTarget.label}</Button>}
          <SaveState status={status} retry={() => void save(false)} pulse={savePulse} />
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

      <div className="home-workbench">
        <div className="home-canvas">
          <SaveConflict {...site} />
          <SaveConflict {...now} />
          {previewSrc ? (
            <div className="canvas-viewport" data-device={device}>
              <iframe key={instance.current} ref={frame} title="网站编辑预览" src={previewSrc} />
            </div>
          ) : (
            <div className="canvas-message">
              {previewError ? <><p role="alert">{previewError}</p><Button onClick={() => void startPreview()}>重新打开预览</Button></> : <p role="status">正在打开网站预览…</p>}
            </div>
          )}
        </div>

        {active && <aside ref={inspectorRef} className="home-inspector" aria-label="网站设计面板" hidden={!inspectorOpen}>
          <div className="home-inspector-head">
            <strong>{panel === 'card' ? '个人名片' : panel === 'structure' ? '结构与导航' : '外观'}</strong>
            <Button className="icon-button" aria-label="收起编辑栏" onClick={userToggleInspector}><X size={18} /></Button>
          </div>

          <div className="settings-stack home-editor"
            onCompositionStart={() => { site.composition.onCompositionStart(); now.composition.onCompositionStart(); }}
            onCompositionEnd={() => { site.composition.onCompositionEnd(); now.composition.onCompositionEnd(); }}
            onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) { site.composition.onBlur(); now.composition.onBlur(); } }}>

            <HomeCardPanel hidden={panel !== 'card'} data={data} update={update} setSiteEntry={site.setEntry}
              invalid={invalid} locale={locale}
              rows={rows.edit} postToCanvas={postToCanvas} setShowEmptyCard={setShowEmptyCard} trackUpload={uploads.track}
              nowEntry={now.entry} setNowEntry={now.setEntry} savedNowIds={savedNowIds} />

            <HomeStructurePanel hidden={panel !== 'structure'} data={data} update={update} setSiteEntry={site.setEntry}
              isHomePage={isHomePage} sectionContext={sectionContext} locale={locale} resolvedHome={resolvedHome} updateHomeConfig={updateHomeConfig} />

            <HomeAppearancePanel hidden={panel !== 'appearance'} mode={canvasTheme} onModeChange={switchCanvasTheme}
              hasHero={Boolean(data.hero?.light?.mediaId || data.hero?.dark?.mediaId)} onJumpToHero={() => {
                userChoosePanel('card');
                scrollInspectorTo('hero');
              }}
              ensureHeroSaved={() => save(false)} postToCanvas={postToCanvas} onStatusChange={setAppearanceStatus} canvasReady={canvasReady} />
          </div>
        </aside>}
      </div>

    </div>
  </Language.Provider>;
}

export function HomeView({ active = true }: { active?: boolean }) {
  const { overview } = useStudio();
  const site = useData<Entry<'site'>>(entryPath('site'));
  const now = useData<Entry<'now'>>(entryPath('now'));
  return overview && site && now ? <HomeEditor initial={site} initialNow={now} active={active} /> : active ? <Header title="网站设计" /> : null;
}
