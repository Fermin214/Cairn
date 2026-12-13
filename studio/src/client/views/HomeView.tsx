import { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowDown, ArrowUp, Eye, Monitor, PanelRightClose, PanelRightOpen, Smartphone, Trash2, X } from 'lucide-react';
import { homeContentBlocks, resolveHomeConfig, sectionVisibility, siteSchema } from '@cairn/shared/schemas';
import type { HeroSize, HomeContentBlock, Locale, NowItem, Section, Site } from '@cairn/shared';
import type { ColorMode } from '@cairn/shared/theme';
import { socialIcons, socialIconPaths } from '@cairn/shared/icons';
import type { Entry } from '../../contracts.ts';
import { canonicalJson, homeFieldNames, homeFieldValue, setHomeField } from '../../home-fields.ts';
import { api, getEntry } from '../api.ts';
import { useData, useEntries, useNavigationGuard, useStudio } from '../context.ts';
import { AppearanceEditor } from '../components/AppearanceEditor.tsx';
import { CoverFrame } from '../components/CoverFrame.tsx';
import { useWritingUploads } from '../components/useWritingUploads.ts';
import { Button, Check, Header, Language, Localized, newKey, optionalText, SaveState, Select, showText, SortableList, TextField } from '../components/ui.tsx';
import { useAutosave, useSaveQueue, useSaveShortcut } from '../components/useAutosave.ts';
import type { SaveStatus } from '../components/useAutosave.ts';

type DesignPanel = 'card' | 'structure' | 'appearance';
type DeviceMode = 'desktop' | 'mobile';
type DesktopPref = { open: boolean; panel: DesignPanel };
type HomeCopyKey = 'homeRecentWriting' | 'homeRecentGames' | 'homeFeaturedAlbums';
type RowMeta<T> = { id: string; saved?: T };

const homeCopy: readonly [HomeCopyKey, string, string][] = [
  ['homeRecentWriting', '最近文章', 'Recent Writing'],
  ['homeRecentGames', '近期游戏', 'Recent Games'],
  ['homeFeaturedAlbums', '精选影集', 'Featured Albums'],
];

const allSections: readonly [Section, string, string][] = [
  ['writing', '文章', 'Writing'],
  ['games', '游戏', 'Games'],
  ['gallery', '相册', 'Gallery'],
  ['notes', '动态', 'Notes'],
  ['projects', '项目', 'Projects'],
  ['about', '关于', 'About'],
];

const contentBlockNames: Record<HomeContentBlock, string> = { writing: '文章', games: '游戏', gallery: '影集' };
const defaultBlockLimits: Record<HomeContentBlock, number> = { writing: 5, games: 4, gallery: 2 };
const platforms = new Map(socialIcons);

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
    ? rawPanel : rawPanel === 'hero' || rawPanel === 'now' || rawPanel === 'links' ? 'card'
    : rawPanel === 'home' || rawPanel === 'nav' ? 'structure' : undefined;
  return { panel, focus: params.get('focus') ?? undefined };
}

function mapLegacyPanel(raw?: string): { panel: DesignPanel; anchor?: string } | undefined {
  if (!raw) return undefined;
  if (raw === 'card' || raw === 'structure' || raw === 'appearance') return { panel: raw };
  if (raw === 'hero' || raw === 'now' || raw === 'links') return { panel: 'card', anchor: raw };
  if (raw === 'home' || raw === 'nav') return { panel: 'structure', anchor: raw };
  return undefined;
}

function isHomePathname(pathname: string) {
  const clean = pathname.replace(/\/+$/, '') || '/';
  return clean === '/' || clean === '/en';
}

function isSocialRowEmpty(link: Site['social'][number]) {
  return !link.url.trim() && !optionalText(link.label);
}

function normalizeSocialRow(link: Site['social'][number]): Site['social'][number] | undefined {
  const normalized = { ...link, url: link.url.trim(), label: optionalText(link.label) };
  return siteSchema.shape.social.safeParse([normalized]).success ? (normalized as Site['social'][number]) : undefined;
}

function isFooterRowEmpty(link: Site['footer'][number]) {
  return !link.label.trim() && !link.url.trim();
}

function normalizeFooterRow(link: Site['footer'][number]): Site['footer'][number] | undefined {
  const normalized = { label: link.label.trim(), url: link.url.trim() };
  return siteSchema.shape.footer.safeParse([normalized]).success ? normalized : undefined;
}

function isNowRowIncomplete(item: NowItem, savedIds: ReadonlySet<string>) {
  if (optionalText(item.text)) return false;
  return savedIds.has(item.id) || item.active || !!item.postId || !!item.gameId;
}

function prepareNow(entry: Entry<'now'>, previous: Entry<'now'>): Entry<'now'> {
  return {
    ...entry,
    data: entry.data.flatMap(item => {
      const text = optionalText(item.text);
      const saved = previous.data.find(old => old.id === item.id);
      return text ? [{ ...item, text }] : saved ? [saved] : [];
    }),
  };
}

async function saveHome(entry: Entry<'site'>, previous: Entry<'site'>) {
  const changes = homeFieldNames.flatMap(field => {
    const before = homeFieldValue(previous.data, field);
    const value = homeFieldValue(entry.data, field);
    return canonicalJson(before) === canonicalJson(value) ? [] : [{ field, before, value }];
  });
  if (!changes.length) return entry;
  const confirmed = await api<Entry<'site'>>('/home', 'PATCH', changes);
  const nextData: Site = structuredClone(previous.data);
  for (const { field } of changes) {
    setHomeField(nextData, field, homeFieldValue(confirmed.data, field));
  }
  return { ...entry, data: nextData };
}

function HomeEditor({ initial, initialNow }: { initial: Entry<'site'>; initialNow: Entry<'now'> }) {
  const { overview, bilingual, notifyUndo, refresh, switchHint, clearSwitchHint, navigate } = useStudio();
  const workspaceId = overview!.workspaceId;
  const isEmptySite = !overview?.profileReady && !overview?.hasContent && overview?.publication?.state === 'new';

  const [initialHint] = useState(() => switchHint);
  const [hashTarget] = useState(() => parseHashQuery());
  const [isNarrow, setIsNarrow] = useState(() => matchMedia('(max-width: 840px)').matches);
  const [desktopPref, setDesktopPref] = useState<DesktopPref>(() => readDesktopPref(workspaceId) ?? { open: true, panel: 'card' });

  const socialMeta = useRef<RowMeta<Site['social'][number]>[]>(initial.data.social.map(item => ({ id: newKey('soc'), saved: item })));
  const footerMeta = useRef<RowMeta<Site['footer'][number]>[]>(initial.data.footer.map(item => ({ id: newKey('ftr'), saved: item })));
  const whisperMeta = useRef<RowMeta<Site['whispers'][number]>[]>(initial.data.whispers.map(item => ({ id: newKey('wsp'), saved: item })));

  const prepareHomeWithMeta = (entry: Entry<'site'>, previous: Entry<'site'>): Entry<'site'> => {
    const { data } = entry;
    const copy = { ...data.copy };
    for (const [key] of homeCopy) copy[key] = optionalText(copy[key]);
    const name = data.name.trim() ? data.name.trim() : previous.data.name;
    const rawEmail = data.email?.trim() || undefined;
    const emailValid = rawEmail === undefined || siteSchema.shape.email.safeParse(rawEmail).success;

    const social: Site['social'] = [];
    data.social.forEach((link, index) => {
      const meta = socialMeta.current[index];
      const valid = normalizeSocialRow(link);
      if (valid) {
        if (meta) meta.saved = valid;
        social.push(valid);
      } else if (meta?.saved) {
        social.push(meta.saved);
      }
    });

    const footer: Site['footer'] = [];
    data.footer.forEach((link, index) => {
      const meta = footerMeta.current[index];
      const valid = normalizeFooterRow(link);
      if (valid) {
        if (meta) meta.saved = valid;
        footer.push(valid);
      } else if (meta?.saved) {
        footer.push(meta.saved);
      }
    });

    const whispers: Site['whispers'] = [];
    data.whispers.forEach((item, index) => {
      const meta = whisperMeta.current[index];
      const valid = optionalText(item);
      if (valid) {
        if (meta) meta.saved = valid;
        whispers.push(valid);
      } else if (meta?.saved) {
        whispers.push(meta.saved);
      }
    });

    const sections = data.sections ? Object.fromEntries(
      Object.entries(data.sections).map(([key, value]) => [
        key,
        value ? { ...value, label: optionalText(value.label) } : value,
      ]),
    ) as Site['sections'] : undefined;

    return {
      ...entry,
      data: {
        ...data,
        name,
        copy,
        sections,
        heroAlt: optionalText(data.heroAlt),
        author: optionalText(data.author) ?? {},
        greeting: optionalText(data.greeting) ?? {},
        description: optionalText(data.description) ?? {},
        email: emailValid ? rawEmail : previous.data.email,
        whispers,
        social,
        footer,
      },
    };
  };

  const invalidHomeWithMeta = (entry: Entry<'site'>) => {
    const fields = new Set<string>();
    const { data } = entry;
    if (!data.name.trim()) fields.add('name');
    const email = data.email?.trim();
    if (email && !siteSchema.shape.email.safeParse(email).success) fields.add('email');
    if (data.social.some((link, index) => {
      const meta = socialMeta.current[index];
      if (!meta?.saved && isSocialRowEmpty(link)) return false;
      return !normalizeSocialRow(link);
    })) fields.add('social');
    if (data.footer.some((link, index) => {
      const meta = footerMeta.current[index];
      if (!meta?.saved && isFooterRowEmpty(link)) return false;
      return !normalizeFooterRow(link);
    })) fields.add('footer');
    if (data.whispers.some((item, index) => {
      const meta = whisperMeta.current[index];
      return !!meta?.saved && !optionalText(item);
    })) fields.add('whispers');
    return fields;
  };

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
    if (initialHint?.selection?.kind === 'theme') return { open: true, panel: 'appearance', showEmpty: isEmptySite };
    if (initialHint?.selection?.kind === 'site') {
      const field = String(initialHint.selection.field ?? '');
      if (['homeRecentWriting', 'homeRecentGames', 'homeFeaturedAlbums'].includes(field)) {
        return { open: true, panel: 'structure', showEmpty: isEmptySite, anchor: 'home' };
      }
      return { open: true, panel: 'card', showEmpty: true, focusField: ['greeting', 'description', 'author'].includes(field) ? field : undefined };
    }
    if (matchMedia('(max-width: 840px)').matches) return { open: false, panel: desktopPref.panel, showEmpty: isEmptySite };
    return { open: desktopPref.open, panel: desktopPref.panel, showEmpty: isEmptySite };
  };

  const boot = useMemo(initialPanelState, []);
  const [panel, setPanel] = useState<DesignPanel>(boot.panel);
  const [inspectorOpen, setInspectorOpen] = useState<boolean>(boot.open);
  const [showEmptyCard, setShowEmptyCard] = useState<boolean>(boot.showEmpty);
  const [device, setDevice] = useState<DeviceMode>('desktop');
  const [previewMode, setPreviewMode] = useState(false);
  const [locale, setLocale] = useState<Locale>(() => (initialHint?.selection?.locale === 'en' || initialHint?.locale === 'en') ? 'en' : 'zh');
  const [canvasTheme, setCanvasTheme] = useState<ColorMode>(() => (document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light'));
  const initialRoute = useMemo(() => {
    if (hashTarget.panel === 'card' || hashTarget.focus === 'greeting' || hashTarget.focus === 'description') return '/';
    if (initialHint?.route) return initialHint.route;
    try {
      return sessionStorage.getItem(routeCacheKey(workspaceId)) || '/';
    } catch {
      return '/';
    }
  }, [workspaceId]);
  const [canvasRoute, setCanvasRoute] = useState<string>(initialRoute);
  const [touchedEmail, setTouchedEmail] = useState(false);
  const [touchedSocial, setTouchedSocial] = useState<Set<string>>(() => new Set());
  const [touchedFooter, setTouchedFooter] = useState<Set<string>>(() => new Set());
  const [focalDraft, setFocalDraft] = useState<Partial<Record<'light' | 'dark', { x: number; y: number }>>>({});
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
  const packet = useRef<(event: MessageEvent) => void>(() => {});

  const buildIframeUrl = (base: string, routePath: string, lang: Locale, viewPreview: boolean, emptyFlag: boolean, scrollY?: number) => {
    const clean = routePath.replace(/^\/+/, '');
    const normalized = lang === 'en' && bilingual
      ? (clean.startsWith('en/') || clean === 'en' ? clean : `en/${clean}`)
      : clean.replace(/^en(?:\/|$)/, '');
    const target = new URL(normalized, base);
    target.searchParams.set('cairn-studio', location.origin);
    target.searchParams.set('cairn-theme', canvasTheme);
    if (viewPreview) target.searchParams.set('cairn-view', 'preview');
    if (emptyFlag) target.searchParams.set('cairn-empty', '1');
    if (scrollY && scrollY > 0) target.hash = `cairn-scroll=${Math.round(scrollY)}`;
    return target.href;
  };

  function postToCanvas(payload: Record<string, unknown>) {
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
      setPreviewSrc(buildIframeUrl(url, initialRoute, locale, previewMode, showEmptyCard, initialHint?.scrollY));
      refresh();
    }, error => setPreviewError(error.message));
  }

  useEffect(() => {
    if (switchHint) clearSwitchHint();
    void startPreview();
  }, []);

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
        postToCanvas({ type: 'cairn:mode', mode: 'edit', showEmpty: true });
      }
      if (next.focus === 'greeting' || next.focus === 'description') {
        if (!isHomePathname(canvasRoute) && previewBase) {
          pendingFocusField.current = next.focus;
          setPreviewSrc(buildIframeUrl(previewBase, '', locale, false, true));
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
    const listener = (event: MessageEvent) => packet.current(event);
    addEventListener('message', listener);
    return () => removeEventListener('message', listener);
  }, []);

  useEffect(() => {
    postToCanvas({ type: 'cairn:mode', mode: previewMode ? 'preview' : 'edit', showEmpty: showEmptyCard });
  }, [previewMode, showEmptyCard]);

  const enqueue = useSaveQueue();
  const savedNowIds = useMemo(() => new Set((initialNow.data ?? []).map(item => item.id)), [initialNow]);
  const site = useAutosave(initial, prepareHomeWithMeta, enqueue, saveHome, entry => invalidHomeWithMeta(entry).size > 0);
  const now = useAutosave(initialNow, prepareNow, enqueue, undefined, entry => entry.data.some(item => isNowRowIncomplete(item, savedNowIds)));
  const media = useEntries('media');
  const articles = useEntries('articles');
  const games = useEntries('games');
  const gallery = useEntries('gallery');

  const data = site.entry.data;
  const update = (value: Partial<Site>) => site.setEntry(previous => ({ ...previous, data: { ...previous.data, ...value } }));
  const updateSection = (key: Section, change: NonNullable<Site['sections']>[Section]) =>
    site.setEntry(previous => {
      const nextSections = { ...previous.data.sections, [key]: { ...previous.data.sections?.[key], ...change } };
      const nextSite = { ...previous.data, sections: nextSections };
      postToCanvas({
        type: 'cairn:nav',
        items: allSections.map(([sectionKey, zh, en]) => {
          const vis = sectionVisibility(nextSite, sectionKey);
          const customLabel = nextSections[sectionKey]?.label?.[locale]?.trim();
          return {
            section: sectionKey,
            visibleInHeader: vis.nav && vis.navPosition === 'header',
            label: customLabel || (locale === 'en' ? en : zh),
          };
        }),
      });
      return { ...previous, data: nextSite };
    });

  const legacyHero = data.heroMediaId ? { mediaId: data.heroMediaId, alt: data.heroAlt, x: 50, y: 50 } : undefined;
  const hero = data.hero ?? (legacyHero ? { light: legacyHero } : {});
  const heroSize: HeroSize = hero.size ?? 'standard';
  const hasAnyHero = !!(hero.light?.mediaId || hero.dark?.mediaId || data.heroMediaId);

  const updateHeroSlot = (
    mode: 'light' | 'dark',
    updater: (current: NonNullable<Site['hero']>['light']) => NonNullable<Site['hero']>['light'],
    extra?: Partial<Site>,
  ) => {
    site.setEntry(previous => {
      const prevLegacy = previous.data.heroMediaId
        ? { mediaId: previous.data.heroMediaId, alt: previous.data.heroAlt, x: 50, y: 50 }
        : undefined;
      const prevHero = previous.data.hero ?? (prevLegacy ? { light: prevLegacy } : {});
      const nextSlot = updater(prevHero[mode]);
      const nextHero = { ...prevHero, [mode]: nextSlot };
      return {
        ...previous,
        data: {
          ...previous.data,
          ...extra,
          hero: nextHero.light || nextHero.dark || nextHero.size ? nextHero : undefined,
          heroMediaId: undefined,
          heroAlt: undefined,
        },
      };
    });
  };

  const updateHeroSize = (size: HeroSize) => {
    postToCanvas({ type: 'cairn:hero-size', size });
    site.setEntry(previous => {
      const prevLegacy = previous.data.heroMediaId
        ? { mediaId: previous.data.heroMediaId, alt: previous.data.heroAlt, x: 50, y: 50 }
        : undefined;
      const prevHero = previous.data.hero ?? (prevLegacy ? { light: prevLegacy } : {});
      const nextHero = { ...prevHero, size: size === 'standard' ? undefined : size };
      return {
        ...previous,
        data: {
          ...previous.data,
          hero: nextHero.light || nextHero.dark || nextHero.size ? nextHero : undefined,
          heroMediaId: undefined,
          heroAlt: undefined,
        },
      };
    });
  };

  const resolvedHome = resolveHomeConfig(data);
  const updateHomeConfig = (patch: { cardOnly?: boolean; showNow?: boolean; blocks?: { key: HomeContentBlock; limit?: number }[] }) => {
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
        blocks: [{ key: 'intro' }, ...nextBlocks.map(item => ({ key: item.key, ...(item.limit ? { limit: item.limit } : {}) }))],
      },
    });
  };
  const copyrightMode: 'auto' | 'range' | 'hidden' = data.copyright?.hidden ? 'hidden' : data.copyright?.startYear ? 'range' : 'auto';
  const updateCopyright = (next?: Site['copyright']) => {
    postToCanvas({ type: 'cairn:copyright', copyright: next ?? {} });
    update({ copyright: next });
  };
  const updateNow = (items: NowItem[]) => now.setEntry(previous => ({ ...previous, data: items }));
  const setItem = (id: string, change: Partial<NowItem>) => now.setEntry(previous => ({
    ...previous,
    data: previous.data.map(item => item.id === id ? { ...item, ...change, status: 'published' } : item),
  }));

  const uploads = useWritingUploads();
  const save = async (leaving = false) => await uploads.finish() && (await Promise.all([site.flush(leaving), now.flush(leaving)])).every(Boolean);
  useNavigationGuard(leaving => save(leaving));
  useSaveShortcut(() => void save(false));

  const states = [site.status, now.status, appearanceStatus];
  const invalid = invalidHomeWithMeta(site.entry);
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
    setPreviewMode(false);
    setPanel(nextPanel);
    setInspectorOpen(true);
    if (nextPanel === 'card') {
      setShowEmptyCard(true);
      if (!isHomePage && previewBase) {
        setPreviewSrc(buildIframeUrl(previewBase, '', locale, false, true));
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
      setPreviewSrc(buildIframeUrl(previewBase, canvasRoute, nextLocale, previewMode, showEmptyCard));
    }
  };

  const switchCanvasTheme = (mode: ColorMode) => {
    setCanvasTheme(mode);
    postToCanvas({ type: 'cairn:set-theme', theme: mode });
  };

  const moveBlock = (index: number, delta: -1 | 1) => {
    const target = index + delta;
    if (target < 0 || target >= resolvedHome.blocks.length) return;
    const next = [...resolvedHome.blocks];
    const [moved] = next.splice(index, 1);
    next.splice(target, 0, moved);
    updateHomeConfig({ blocks: next });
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
      const lang = message.locale as Locale;
      setLocale(lang);
      if (typeof message.route === 'string') {
        setCanvasRoute(message.route);
        try { sessionStorage.setItem(routeCacheKey(workspaceId), message.route); } catch {}
      }
      if (message.theme === 'light' || message.theme === 'dark') setCanvasTheme(message.theme);
      postToCanvas({ type: 'cairn:mode', mode: previewMode ? 'preview' : 'edit', showEmpty: showEmptyCard });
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
    if (previewMode) return;
    if (message.type === 'cairn:panel') {
      const mapped = mapLegacyPanel(message.panel);
      if (!mapped) return;
      setPanel(mapped.panel);
      setInspectorOpen(true);
      if (mapped.panel === 'card') setShowEmptyCard(true);
      scrollInspectorTo(typeof message.anchor === 'string' ? message.anchor : mapped.anchor);
      return;
    }
    if (message.type === 'cairn:focus-panel') {
      const mapped = mapLegacyPanel(message.panel);
      if (mapped && inspectorOpen) {
        setPanel(mapped.panel);
      }
      return;
    }
    if (message.type === 'cairn:copy' && typeof message.value === 'string') {
      const language = message.locale as Locale;
      if (['author', 'greeting', 'description'].includes(message.field)) {
        const field = message.field as 'author' | 'greeting' | 'description';
        site.setEntry(previous => ({ ...previous, data: { ...previous.data, [field]: { ...previous.data[field], [language]: message.value } } }));
      } else if (['homeRecentWriting', 'homeRecentGames', 'homeFeaturedAlbums'].includes(message.field)) {
        const field = message.field as HomeCopyKey;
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
    <div className="design-shell" data-preview-mode={previewMode || undefined}>
      {!previewMode && <header className="design-topbar">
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
          <Button primary onClick={() => setPreviewMode(true)}>
            <Eye size={16} aria-hidden="true" /><span>预览</span>
          </Button>
        </div>
      </header>}

      <div ref={workbenchRef} className="home-workbench"
        data-inspector={inspectorOpen && !previewMode ? 'open' : undefined}
        data-overlay={overlayInspector || undefined}
        data-device={device}>
        <div className="home-canvas">
          {site.conflict && <div className="canvas-banner" role="alert">
            <span>{site.conflict}</span>
            <Button onClick={() => void site.reload().then(() => {
              socialMeta.current = site.entry.data.social.map(item => ({ id: newKey('soc'), saved: item }));
              footerMeta.current = site.entry.data.footer.map(item => ({ id: newKey('ftr'), saved: item }));
              whisperMeta.current = site.entry.data.whispers.map(item => ({ id: newKey('wsp'), saved: item }));
            })}>载入已保存版本</Button>
          </div>}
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

        <aside ref={inspectorRef} className="home-inspector" aria-label="网站设计面板" hidden={!inspectorOpen || previewMode}>
          <div className="home-inspector-head">
            <strong>{panel === 'card' ? '个人名片' : panel === 'structure' ? '结构与导航' : '外观'}</strong>
            <Button className="icon-button" aria-label="收起编辑栏" onClick={userToggleInspector}><X size={18} /></Button>
          </div>

          <div className="settings-stack home-editor"
            onCompositionStart={() => { site.composition.onCompositionStart(); now.composition.onCompositionStart(); }}
            onCompositionEnd={() => { site.composition.onCompositionEnd(); now.composition.onCompositionEnd(); }}
            onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) { site.composition.onBlur(); now.composition.onBlur(); } }}>

            <section hidden={panel !== 'card'} className="paper-section form-stack">
              <div className="form-stack" data-anchor="greeting">
                <TextField label="站点名称" value={data.name} onChange={name => update({ name })} required aria-invalid={invalid.has('name')} />
                {invalid.has('name') && <p className="field-error" role="alert">请填写站点名称。</p>}
                <Localized label="页脚署名" placeholder={data.name} value={data.author} onChange={author => {
                  update({ author });
                  postToCanvas({ type: 'cairn:sync-copy', values: { author: author[locale] ?? '' } });
                }} />
                <div className="copyright-controls" data-anchor="copyright">
                  <span className="field-label">页脚年份</span>
                  <div className="segmented align-start" role="group" aria-label="页脚年份">
                    <button type="button" aria-pressed={copyrightMode === 'auto'} onClick={() => updateCopyright(undefined)}>自动当年</button>
                    <button type="button" aria-pressed={copyrightMode === 'range'} onClick={() => updateCopyright({ startYear: data.copyright?.startYear ?? new Date().getFullYear() })}>起始至今</button>
                    <button type="button" aria-pressed={copyrightMode === 'hidden'} onClick={() => updateCopyright({ hidden: true })}>隐藏</button>
                  </div>
                  {copyrightMode === 'range' && <div className="copyright-year-input">
                    <TextField label="起始年份" type="number" min={1970} max={9999} value={data.copyright?.startYear ?? ''}
                      onChange={raw => {
                        const parsed = Number(raw);
                        if (Number.isInteger(parsed) && parsed >= 1970 && parsed <= 9999) updateCopyright({ startYear: parsed });
                        else if (!raw) updateCopyright({ startYear: undefined });
                      }} />
                  </div>}
                </div>
                {isHomePage && <div className="actions">
                  <Button type="button" className="text-button" onClick={() => {
                    setShowEmptyCard(true);
                    postToCanvas({ type: 'cairn:focus-field', field: 'greeting' });
                  }}>编辑首屏问候</Button>
                  <Button type="button" className="text-button" onClick={() => {
                    setShowEmptyCard(true);
                    postToCanvas({ type: 'cairn:focus-field', field: 'description' });
                  }}>编辑站点简介</Button>
                </div>}
              </div>

              <div className="inspector-divider form-stack" data-anchor="hero">
                <h3>头像与主图</h3>
                <CoverFrame ratio="square" label="头像" directUpload trackUpload={uploads.track} media={media}
                  value={data.avatarMediaId} onChange={avatarMediaId => update({ avatarMediaId })} />

                {resolvedHome.cardOnly ? (
                  <div className="form-stack card-mode-hero">
                    <p className="meta">已开启仅展示个人名片，首页不显示主图。</p>
                    {hasAnyHero ? (
                      <Button type="button" className="align-start" onClick={() => updateHomeConfig({ cardOnly: false })}>关闭仅名片以显示主图</Button>
                    ) : (
                      <CoverFrame ratio="square" label="主图" directUpload primaryText="显示完整首页并添加主图"
                        trackUpload={uploads.track} media={media} value={undefined}
                        onChange={id => {
                          if (!id) return;
                          updateHeroSlot('light', () => ({ mediaId: id, x: 50, y: 50 }), {
                            home: {
                              mode: 'manual',
                              showNow: resolvedHome.showNow,
                              blocks: [{ key: 'intro' }, ...resolvedHome.blocks],
                            },
                          });
                        }} />
                    )}
                  </div>
                ) : (
                  <div className="hero-slots form-stack">
                    {hasAnyHero && <div className="hero-size-row">
                      <span className="field-label">主图尺寸</span>
                      <div className="segmented" role="group" aria-label="主图尺寸">
                        {([['compact', '紧凑'], ['standard', '标准'], ['large', '舒展']] as const).map(([size, label]) => (
                          <button key={size} type="button" aria-pressed={heroSize === size} onClick={() => updateHeroSize(size)}>{label}</button>
                        ))}
                      </div>
                    </div>}
                    {(['light', 'dark'] as const).map(mode => {
                      const own = hero[mode];
                      const other = hero[mode === 'light' ? 'dark' : 'light'];
                      const label = mode === 'light' ? '浅色主图' : '深色主图';
                      const focal = focalDraft[mode] ?? { x: own?.x ?? 50, y: own?.y ?? 50 };
                      return <div key={mode} className="hero-fields form-stack">
                        <CoverFrame ratio="square" label={label} directUpload
                          trackUpload={uploads.track} media={media}
                          value={own?.mediaId}
                          fallback={!own?.mediaId ? other?.mediaId : undefined}
                          fallbackNote={mode === 'dark' ? '沿用浅色图' : '沿用深色图'}
                          onChange={id => updateHeroSlot(mode, current => id ? { mediaId: id, alt: current?.alt, x: current?.x ?? 50, y: current?.y ?? 50 } : undefined)} />
                        {own && <>
                          <Localized label={`${label}替代文字`} value={own.alt}
                            onChange={alt => updateHeroSlot(mode, current => current ? { ...current, alt: optionalText(alt) } : current)} />
                          <div className="focal-sliders">
                            <label className="field">
                              <span>水平焦点 {focal.x}%</span>
                              <input type="range" min={0} max={100} value={focal.x}
                                onInput={event => {
                                  const x = Number((event.target as HTMLInputElement).value);
                                  setFocalDraft(prev => ({ ...prev, [mode]: { x, y: focal.y } }));
                                  postToCanvas({ type: 'cairn:hero-position', x, y: focal.y });
                                }}
                                onChange={event => {
                                  const x = Number(event.target.value);
                                  setFocalDraft(prev => ({ ...prev, [mode]: undefined }));
                                  updateHeroSlot(mode, current => current ? { ...current, x } : current);
                                }} />
                            </label>
                            <label className="field">
                              <span>垂直焦点 {focal.y}%</span>
                              <input type="range" min={0} max={100} value={focal.y}
                                onInput={event => {
                                  const y = Number((event.target as HTMLInputElement).value);
                                  setFocalDraft(prev => ({ ...prev, [mode]: { x: focal.x, y } }));
                                  postToCanvas({ type: 'cairn:hero-position', x: focal.x, y });
                                }}
                                onChange={event => {
                                  const y = Number(event.target.value);
                                  setFocalDraft(prev => ({ ...prev, [mode]: undefined }));
                                  updateHeroSlot(mode, current => current ? { ...current, y } : current);
                                }} />
                            </label>
                          </div>
                        </>}
                      </div>;
                    })}
                  </div>
                )}
              </div>

              <div className="inspector-divider form-stack" data-anchor="now">
                <div className="split section-head">
                  <h3>首页近况</h3>
                  <Button type="button" onClick={() => updateNow([...now.entry.data, { id: newKey('now'), active: false, text: {}, status: 'published' }])}>新增一条</Button>
                </div>
                <SortableList items={now.entry.data} identify={item => item.id} onChange={updateNow} render={(item, index, handle) => <div className="now-edit-row">
                  {handle}
                  <Localized label="近况" hideLabel value={item.text} onChange={text => setItem(item.id, { text })}
                    placeholder={locale === 'en' ? 'Lately reading **a book**' : '最近在读《一本书》'} />
                  <Button type="button" className="icon-button text-button" title="移除近况" aria-label="移除近况" onClick={() => {
                    updateNow(now.entry.data.filter(row => row.id !== item.id));
                    notifyUndo('已移除近况', () => now.setEntry(previous => ({ ...previous, data: previous.data.toSpliced(index, 0, item) })));
                  }}><Trash2 size={17} /></Button>
                  {isNowRowIncomplete(item, savedNowIds) && <p className="field-error" role="alert">请填写近况正文，或移除这条近况。</p>}
                  <div className="now-options">
                    <Check label="进行中" value={item.active} onChange={active => setItem(item.id, { active })} />
                    <Select label="链接到" inline value={item.postId ? `post/${item.postId}` : item.gameId ? `game/${item.gameId}` : ''}
                      onChange={target => {
                        const [kind, id] = target.split('/');
                        setItem(item.id, { postId: kind === 'post' ? id : undefined, gameId: kind === 'game' ? id : undefined });
                      }} options={[['', '无'], ...(articles ?? []).map(({ data: post }) => [`post/${post.id}`, showText(post.title) || '未命名文章'] as const),
                        ...(games ?? []).map(({ data: game }) => [`game/${game.id}`, showText(game.title)] as const)]} />
                  </div>
                </div>} />
              </div>

              <div className="inspector-divider form-stack" data-anchor="links">
                <h3>联系、外链与耳语</h3>
                <div className="link-group" onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) setTouchedEmail(true); }}>
                  <TextField label="联系邮箱" type="email" value={data.email} onChange={email => update({ email: email || undefined })} />
                  {touchedEmail && invalid.has('email') && <p className="field-error" role="alert">请输入有效的邮箱地址。</p>}
                </div>
                <div className="link-group">
                  <h3>社交外链</h3>
                  {data.social.map((link, index) => {
                    const rowId = socialMeta.current[index]?.id ?? `soc-${index}`;
                    const showRowError = touchedSocial.has(rowId) && !isSocialRowEmpty(link) && !normalizeSocialRow(link);
                    return <div className="form-stack" key={rowId} onBlur={event => {
                      if (!event.currentTarget.contains(event.relatedTarget)) {
                        setTouchedSocial(prev => new Set(prev).add(rowId));
                      }
                    }}>
                      <div className="link-edit-row social-edit-row" data-custom={link.icon === 'link' || undefined}>
                        <svg className="platform-icon" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                          {socialIconPaths[link.icon].map(path => <path key={path} d={path} />)}
                        </svg>
                        <Select label="平台" hideLabel options={socialIcons} value={link.icon} onChange={icon => update({
                          social: data.social.map((row, i) => {
                            if (i !== index) return row;
                            const name = platforms.get(icon);
                            return { ...row, icon, label: icon === 'link' ? {} : { zh: name } };
                          }),
                        })} />
                        {link.icon === 'link' && <Localized label="外链名称" hideLabel placeholder="名称" value={link.label}
                          onChange={label => update({ social: data.social.map((row, i) => i === index ? { ...row, label } : row) })} />}
                        <TextField label="外链地址" hideLabel placeholder="https://…" type="url" value={link.url}
                          onChange={url => update({ social: data.social.map((row, i) => i === index ? { ...row, url } : row) })} />
                        <Button type="button" className="icon-button text-button" aria-label="移除外链" title="移除外链"
                          onClick={() => {
                            socialMeta.current = socialMeta.current.filter((_, i) => i !== index);
                            setTouchedSocial(prev => { const next = new Set(prev); next.delete(rowId); return next; });
                            update({ social: data.social.filter((_, i) => i !== index) });
                          }}><Trash2 size={17} /></Button>
                      </div>
                      {showRowError && <p className="field-error" role="alert">请填写名称和以 http:// 或 https:// 开头的完整网址，或移除这一行。</p>}
                    </div>;
                  })}
                  <Button type="button" className="align-start" onClick={() => {
                    socialMeta.current = [...socialMeta.current, { id: newKey('soc') }];
                    update({ social: [...data.social, { icon: 'link', label: {}, url: '' }] });
                  }}>新增外链</Button>
                </div>

                <div className="link-group">
                  <h3>页脚链接</h3>
                  {data.footer.map((link, index) => {
                    const rowId = footerMeta.current[index]?.id ?? `ftr-${index}`;
                    const showRowError = touchedFooter.has(rowId) && !isFooterRowEmpty(link) && !normalizeFooterRow(link);
                    return <div className="form-stack" key={rowId} onBlur={event => {
                      if (!event.currentTarget.contains(event.relatedTarget)) {
                        setTouchedFooter(prev => new Set(prev).add(rowId));
                      }
                    }}>
                      <div className="link-edit-row">
                        <TextField label="页脚名称" hideLabel placeholder="名称" value={link.label}
                          onChange={label => update({ footer: data.footer.map((row, i) => i === index ? { ...row, label } : row) })} />
                        <TextField label="页脚链接" hideLabel placeholder="https://…" type="url" value={link.url}
                          onChange={url => update({ footer: data.footer.map((row, i) => i === index ? { ...row, url } : row) })} />
                        <Button type="button" className="icon-button text-button" aria-label="移除页脚链接" title="移除页脚链接"
                          onClick={() => {
                            footerMeta.current = footerMeta.current.filter((_, i) => i !== index);
                            setTouchedFooter(prev => { const next = new Set(prev); next.delete(rowId); return next; });
                            update({ footer: data.footer.filter((_, i) => i !== index) });
                          }}><Trash2 size={17} /></Button>
                      </div>
                      {showRowError && <p className="field-error" role="alert">请填写名称和以 http:// 或 https:// 开头的完整网址，或移除这一行。</p>}
                    </div>;
                  })}
                  <Button type="button" className="align-start" onClick={() => {
                    footerMeta.current = [...footerMeta.current, { id: newKey('ftr') }];
                    update({ footer: [...data.footer, { label: '', url: '' }] });
                  }}>新增页脚链接</Button>
                </div>

                <div className="link-group">
                  <h3>主图耳语</h3>
                  {invalid.has('whispers') && <p className="field-error" role="alert">请填写耳语正文，或点移除删除。</p>}
                  {data.whispers.map((value, index) => {
                    const rowId = whisperMeta.current[index]?.id ?? `wsp-${index}`;
                    return <div className="whisper-row" key={rowId}>
                      <Localized label="耳语" hideLabel value={value} onChange={val => update({ whispers: data.whispers.map((row, i) => i === index ? val : row) })} />
                      <Button type="button" className="text-button icon-button" aria-label="移除耳语" title="移除耳语"
                        onClick={() => {
                          whisperMeta.current = whisperMeta.current.filter((_, i) => i !== index);
                          update({ whispers: data.whispers.filter((_, i) => i !== index) });
                        }}><Trash2 size={17} aria-hidden="true" /></Button>
                    </div>;
                  })}
                  <Button type="button" className="align-start" onClick={() => {
                    whisperMeta.current = [...whisperMeta.current, { id: newKey('wsp') }];
                    update({ whispers: [...data.whispers, {}] });
                  }}>新增耳语</Button>
                </div>
              </div>
            </section>

            <section hidden={panel !== 'structure'} className="paper-section form-stack">
              {isHomePage && <div className="form-stack" data-anchor="home">
                <h3>首页版式</h3>
                <Check label="仅展示个人名片" value={resolvedHome.cardOnly} onChange={cardOnly => updateHomeConfig({ cardOnly })} />
                {!resolvedHome.cardOnly && <>
                  <Check label="在首页显示近况" value={resolvedHome.showNow} onChange={showNow => updateHomeConfig({ showNow })} />
                  <div className="form-stack">
                    <h3>首页内容栏目</h3>
                    <div className="actions">
                      {homeContentBlocks.map(key => <Check key={key} label={contentBlockNames[key]} value={resolvedHome.blocks.some(block => block.key === key)}
                        onChange={show => updateHomeConfig({
                          blocks: show
                            ? [...resolvedHome.blocks, { key, limit: defaultBlockLimits[key] }]
                            : resolvedHome.blocks.filter(block => block.key !== key),
                        })} />)}
                    </div>
                    {resolvedHome.blocks.length > 0 && <SortableList items={resolvedHome.blocks} identify={block => block.key}
                      onChange={blocks => updateHomeConfig({ blocks })}
                      render={(block, index, handle) => <div className="actions home-block-row">
                        {handle}
                        <span className="home-block-name">{contentBlockNames[block.key]}</span>
                        <div className="actions">
                          <Button type="button" className="icon-button text-button" aria-label={`上移${contentBlockNames[block.key]}`} disabled={index === 0} onClick={() => moveBlock(index, -1)}><ArrowUp size={15} /></Button>
                          <Button type="button" className="icon-button text-button" aria-label={`下移${contentBlockNames[block.key]}`} disabled={index === resolvedHome.blocks.length - 1} onClick={() => moveBlock(index, 1)}><ArrowDown size={15} /></Button>
                        </div>
                        <TextField label={`${contentBlockNames[block.key]}展示数量`} value={block.limit} type="number" min={1} max={20}
                          onChange={limit => updateHomeConfig({
                            blocks: resolvedHome.blocks.map(item => item.key === block.key ? { ...item, limit: limit ? Number(limit) : defaultBlockLimits[block.key] } : item),
                          })} />
                      </div>} />}
                  </div>
                </>}
                <div className="home-copy form-stack">
                  <h3>首页区块标题</h3>
                  {homeCopy.map(([key, zh, en]) => <Localized key={key} label={zh} placeholder={locale === 'en' ? en : zh}
                    value={data.copy?.[key]} onChange={value => {
                      update({ copy: { ...data.copy, [key]: value } });
                      postToCanvas({ type: 'cairn:sync-copy', values: { [key]: value[locale] ?? '' } });
                    }} />)}
                </div>
              </div>}

              <div className={isHomePage ? 'inspector-divider form-stack' : 'form-stack'} data-anchor="nav">
                <h3>导航与栏目</h3>
                <div className="structure-nav-list">
                  {allSections.map(([key, zh, en]) => {
                    const section = data.sections?.[key];
                    const vis = sectionVisibility(data, key);
                    const movable = key === 'projects' || key === 'about';
                    const pos = vis.nav ? vis.navPosition : 'hidden';
                    return <div key={key} className="structure-nav-item">
                      <div className="split">
                        <TextField label={`${zh}栏目名`} hideLabel placeholder={locale === 'en' ? en : zh}
                          value={section?.label?.[locale] ?? ''}
                          onChange={val => updateSection(key, { label: { ...section?.label, [locale]: val } })} />
                        {!movable && <Check label="显示" value={vis.nav} onChange={nav => updateSection(key, { nav })} />}
                      </div>
                      {movable && <div className="segmented nav-pos-group" role="group" aria-label={`${zh}导航位置`}>
                        <button type="button" aria-pressed={pos === 'header'} onClick={() => updateSection(key, { nav: true, navPosition: 'header' })}>顶栏</button>
                        <button type="button" aria-pressed={pos === 'footer'} onClick={() => updateSection(key, { nav: true, navPosition: 'footer' })}>页脚</button>
                        <button type="button" aria-pressed={pos === 'hidden'} onClick={() => updateSection(key, { nav: false })}>隐藏</button>
                      </div>}
                    </div>;
                  })}
                </div>
              </div>
            </section>

            <div hidden={panel !== 'appearance'}>
              <AppearanceEditor
                mode={canvasTheme}
                onModeChange={switchCanvasTheme}
                hasHero={hasAnyHero}
                onJumpToHero={() => {
                  userChoosePanel('card');
                  scrollInspectorTo('hero');
                }}
                ensureHeroSaved={() => save(false)}
                onPreview={css => postToCanvas({ type: 'cairn:appearance', css })}
                onStatusChange={setAppearanceStatus}
              />
            </div>
          </div>
        </aside>
      </div>

      {previewMode && <div className="preview-exit-bar" role="region" aria-label="预览控制">
        <span className="meta">工作稿预览</span>
        <Button primary onClick={() => setPreviewMode(false)}>返回编辑</Button>
      </div>}
    </div>
  </Language.Provider>;
}

export function HomeView() {
  const { overview } = useStudio();
  const site = useData(() => getEntry('site'));
  const now = useData(() => getEntry('now'));
  return overview && site && now ? <HomeEditor initial={site} initialNow={now} /> : <Header title="网站设计" />;
}
