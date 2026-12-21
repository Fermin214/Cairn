import type { CanvasCopy, CanvasCopyField, CanvasToStudioMessage, StudioToCanvasMessage } from '@cairn/shared/frame-messages';
import type { Locale } from '@cairn/shared';
import { formatCopyrightYear, HOME_COPY_FIELDS } from '@cairn/shared';
import { parseIntroMarkdown } from '@cairn/shared/text';
import { enterPage, leavePage, prepareInteractions, preparePage } from '../lib/lifecycle.ts';

export function initStudioCanvas() {
  const params = new URLSearchParams(location.search);
  const origin = params.get('cairn-studio');
  if (parent === window || !origin || !/^http:\/\/(?:localhost|127\.0\.0\.1):\d+$/.test(origin)) return;
  const root = document.documentElement;
  root.classList.add('cairn-canvas');
  if (params.get('cairn-empty') === '1') root.classList.add('cairn-show-empty');
  let locale: Locale = root.lang === 'en' ? 'en' : 'zh';
  let committed = 0;
  let committedUrl = new URL(location.href);
  type CanvasMessage<T = CanvasToStudioMessage> = T extends CanvasToStudioMessage ? Omit<T, 'navId'> : never;
  const send = (message: CanvasMessage) => parent.postMessage({ ...message, navId: committed }, origin);
  const initialTheme = params.get('cairn-theme');
  if (initialTheme && !sessionStorage.getItem('cairn-canvas-open')) {
    root.dataset.theme = initialTheme;
    sessionStorage.setItem('cairn-canvas-open', '1');
    localStorage.setItem('cairn-theme', initialTheme);
  }
  const decorateLink = (link: HTMLAnchorElement) => {
    const url = new URL(link.href);
    if (url.origin === location.origin && !/\.[a-z0-9]+$/i.test(url.pathname)) {
      url.searchParams.set('cairn-studio', origin);
      if (root.classList.contains('cairn-show-empty')) url.searchParams.set('cairn-empty', '1');
      else url.searchParams.delete('cairn-empty');
      link.href = url.href;
    } else if (url.protocol === 'https:' || url.protocol === 'http:') {
      link.target = '_blank'; link.rel = 'noopener';
    }
  };
  const refreshLinks = () => {
    for (const link of document.querySelectorAll<HTMLAnchorElement>('a[href]:not([data-lightbox])')) decorateLink(link);
  };

  const translate = (zh: string, en: string) => locale === 'zh' ? zh : en;
  const ariaLabels = (): Record<CanvasCopyField, string> => ({
    greeting: translate('开场', 'Greeting'),
    description: translate('介绍', 'Introduction'),
    author: translate('作者署名', 'Author name'),
    homeRecentWriting: translate('最近文章标题', 'Recent writing title'),
    homeRecentGames: translate('近期游戏标题', 'Recent games title'),
    homeFeaturedAlbums: translate('精选影集标题', 'Featured albums title'),
    'sectionTitle:writing': translate('文章页面标题', 'Writing page title'),
    'sectionTitle:games': translate('游戏页面标题', 'Games page title'),
    'sectionTitle:gallery': translate('相册页面标题', 'Gallery page title'),
    'sectionTitle:notes': translate('动态页面标题', 'Notes page title'),
    'sectionTitle:projects': translate('项目页面标题', 'Projects page title'),
    'sectionTitle:about': translate('关于页面标题', 'About page title'),
  });
  const placeholders = (): Partial<Record<CanvasCopyField, string>> & { description: string } => ({
    greeting: translate('写一句开场', 'Write a greeting'),
    description: translate('写几句自我介绍', 'Write a short introduction'),
    author: translate('作者署名', 'Author name'),
  });
  const inputs = new Map<string, HTMLTextAreaElement>();
  const fieldState = new Map<string, (copy: CanvasCopy) => void>();
  let reloadPending = false;
  let navigating = false;
  let navId = 0;
  let activeAbort: AbortController | undefined;
  let composition = false;
  let pendingCommit: (() => void) | undefined;
  const protectedInput = () => composition || document.activeElement?.matches('.cairn-canvas-copy');
  const resume = () => queueMicrotask(() => {
    if (protectedInput()) return;
    if (pendingCommit) {
      const commit = pendingCommit;
      pendingCommit = undefined;
      commit();
    } else if (reloadPending) reload();
  });

  const setupInlineFields = () => {
    const labels = ariaLabels();
    const fieldPlaceholders = placeholders();
    for (const field of document.querySelectorAll<HTMLElement>('[data-cairn-inline]')) {
      const key = field.dataset.cairnInline as CanvasCopyField;
      const isSectionHeading = HOME_COPY_FIELDS.some(field => field === key) || key.startsWith('sectionTitle:');
      const sectionTitle = key.startsWith('sectionTitle:');
      const input = document.createElement('textarea');
      input.className = 'cairn-canvas-copy';
      input.rows = 1;
      input.setAttribute('aria-label', labels[key] ?? key);
      input.value = field.dataset.cairnRaw ?? '';
      const intro = key === 'description' ? document.createElement('div') : undefined;
      if (intro) {
        intro.className = 'cairn-intro-render';
        intro.inert = true;
      }
      let composing = false;
      let previous = input.value;
      const syncDisplay = () => {
        const fallback = field.dataset.cairnFallback ?? '';
        input.placeholder = (intro ? fieldPlaceholders.description : fallback || fieldPlaceholders[key]) ?? '';
        const text = input.value.trim() || fallback;
        if (text) delete field.dataset.cairnEmpty;
        else field.dataset.cairnEmpty = '1';
        if (intro) {
          const { html, rich } = parseIntroMarkdown(text);
          field.dataset.cairnRaw = input.value;
          field.toggleAttribute('data-rich', rich);
          intro.innerHTML = html;
          intro.hidden = !html || document.activeElement === input;
        }
        if (sectionTitle) document.title = text || fallback;
      };
      const edit = () => {
        if (composing || previous === input.value) return;
        previous = input.value;
        syncDisplay();
        send({ type: 'cairn:copy', locale, field: key, value: input.value });
      };
      input.addEventListener('focus', () => {
        if (intro) intro.hidden = true;
        send({ type: 'cairn:focus-panel', locale, panel: isSectionHeading ? 'structure' : 'card', anchor: sectionTitle ? 'section-title' : isSectionHeading ? 'home' : key });
      });
      input.addEventListener('compositionstart', () => { composition = composing = true; });
      input.addEventListener('compositionend', () => { composition = composing = false; edit(); resume(); });
      input.addEventListener('input', edit);
      input.addEventListener('blur', () => { edit(); syncDisplay(); resume(); });
      input.addEventListener('keydown', event => {
        if (event.isComposing) return;
        if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
          event.preventDefault();
          send({ type: 'cairn:save', locale });
        } else if (event.key === 'Enter' && key !== 'description') { event.preventDefault(); input.blur(); }
      });
      field.replaceChildren(...(intro ? [intro, input] : [input]));
      syncDisplay();
      inputs.set(key, input);
      fieldState.set(key, ({ value, fallback }) => {
        if (fallback !== undefined) field.dataset.cairnFallback = fallback;
        if (document.activeElement !== input) previous = input.value = value;
        syncDisplay();
      });
    }
  };

  const setupPencils = () => {
    const pencils = [
      ['.nav-group', 'structure', 'nav', translate('编辑导航', 'Edit navigation')],
      ['.footer-links', 'card', 'footer', translate('编辑链接', 'Edit links')],
      ['.hero-socials', 'card', 'links', translate('编辑链接', 'Edit links')],
      ['.hero-portrait-wrap', 'card', 'hero', translate('编辑主图', 'Edit portrait')],
      ['.now-signal-row', 'card', 'now', translate('编辑近况', 'Edit updates')],
      ['.home-section-head, .home-shelf-head', 'structure', 'home', translate('编辑首页组合', 'Edit home layout')],
    ] as const;
    for (const [selector, panel, anchor, label] of pencils) for (const element of document.querySelectorAll<HTMLElement>(selector)) {
      element.dataset.cairnCanvasPanel = panel;
      const button = document.createElement('button');
      button.type = 'button'; button.className = 'cairn-canvas-pencil';
      button.setAttribute('aria-label', label); button.title = label;
      button.innerHTML = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true"><path d="m4 16-1 5 5-1L20 8l-4-4Z M13 7l4 4"/></svg>';
      button.addEventListener('click', () => send({ type: 'cairn:panel', locale, panel, anchor }));
      element.append(button);
    }
    const portraitWrap = document.querySelector<HTMLElement>('.hero-portrait-wrap');
    if (portraitWrap) {
      portraitWrap.addEventListener('click', event => {
        if (event.target instanceof Element && event.target.matches('img, .hero-portrait-hit')) {
          event.preventDefault();
          send({ type: 'cairn:panel', locale, panel: 'card', anchor: 'hero' });
        }
      });
    }
    const yearEl = document.querySelector<HTMLElement>('.footer-brand-year[data-cairn-copyright]');
    if (yearEl) {
      yearEl.tabIndex = 0;
      yearEl.setAttribute('role', 'button');
      yearEl.setAttribute('aria-label', translate('编辑页脚年份', 'Edit footer year'));
      const openCopyright = () => {
        send({ type: 'cairn:panel', locale, panel: 'card', anchor: 'copyright' });
      };
      yearEl.addEventListener('click', openCopyright);
      yearEl.addEventListener('keydown', event => {
        if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); openCopyright(); }
      });
    }
  };

  let appearance = document.querySelector<HTMLStyleElement>('#cairn-appearance')!;
  let savedAppearance = { css: appearance.textContent ?? '', density: root.dataset.density };
  let appearanceDraft: { css: string; density?: string } | undefined;
  function showAppearance(value: { css: string; density?: string }) {
    appearance.textContent = value.css;
    if (value.density) root.dataset.density = value.density;
    else delete root.dataset.density;
  }
  let copyDraft: Extract<StudioToCanvasMessage, { type: 'cairn:sync-copy' }> | undefined;

  const loadDocument = async (href: string, mode: 'push' | 'pop' | 'refresh', y?: number) => {
    const id = ++navId;
    activeAbort?.abort();
    pendingCommit = undefined;
    navigating = true;
    const controller = activeAbort = new AbortController();
    const initialY = scrollY;
    const restore = new AbortController();
    if (y !== undefined) {
      const cancel = () => restore.abort();
      controller.signal.addEventListener('abort', cancel, { once: true });
      for (const type of ['wheel', 'touchstart', 'keydown'] as const) window.addEventListener(type, cancel, { passive: true, signal: restore.signal });
      window.addEventListener('scroll', () => { if (scrollY !== initialY) cancel(); }, { passive: true, signal: restore.signal });
    }
    const response = await fetch(href, { signal: controller.signal });
    if (!response.ok) throw new Error(`页面加载失败：${response.status}`);
    const html = await response.text();
    const parsed = new DOMParser().parseFromString(html, 'text/html');
    const url = new URL(response.url || href);
    url.hash = new URL(href).hash;
    const sheets: HTMLLinkElement[] = [];
    const addresses = new Set<string>();
    const styles = [...parsed.head.querySelectorAll<HTMLLinkElement>('link[rel="stylesheet"]')].map(link => {
      const address = new URL(link.getAttribute('href')!, url).href;
      addresses.add(address);
      const existing = [...document.head.querySelectorAll<HTMLLinkElement>('link[rel="stylesheet"]')].find(sheet => sheet.href === address && sheet.media !== 'not all');
      if (existing) return Promise.resolve();
      const next = document.createElement('link');
      next.rel = 'stylesheet';
      next.href = address;
      next.media = 'not all';
      sheets.push(next);
      document.head.append(next);
      return new Promise<void>(resolve => {
        const finish = () => {
          clearTimeout(timeout);
          resolve();
        };
        const timeout = setTimeout(finish, 800);
        next.addEventListener('load', finish, { once: true });
        next.addEventListener('error', finish, { once: true });
        controller.signal.addEventListener('abort', () => { next.remove(); finish(); }, { once: true });
      });
    });
    const [images] = await Promise.all([preparePage(parsed, url, controller.signal), prepareInteractions(parsed, url, controller.signal), ...styles]);
    if (id !== navId || controller.signal.aborted) return;
    const commit = () => {
      if (id !== navId || controller.signal.aborted) return;
      const top = mode === 'refresh' || restore.signal.aborted || y !== undefined && scrollY !== initialY ? scrollY : y;
      restore.abort();
      if (mode === 'push') {
        history.replaceState({ ...history.state, cairnScroll: scrollY }, '');
        history.pushState({}, '', url.href);
      } else if (mode === 'pop' && location.href !== url.href) history.replaceState(history.state, '', url.href);
      leavePage();
      const showEmpty = root.classList.contains('cairn-show-empty');
      root.lang = parsed.documentElement.lang;
      root.className = parsed.documentElement.className;
      for (const style of parsed.head.querySelectorAll<HTMLStyleElement>('style[id]')) {
        const current = document.head.querySelector<HTMLStyleElement>(`style#${CSS.escape(style.id)}`);
        if (current) current.textContent = style.textContent;
        else document.head.append(style.cloneNode(true));
      }
      root.classList.add('cairn-canvas');
      if (showEmpty) root.classList.add('cairn-show-empty');
      document.title = parsed.title;
      for (const sheet of document.head.querySelectorAll<HTMLLinkElement>('link[rel="stylesheet"][href*="/_astro/"]')) {
        if (!addresses.has(sheet.href)) sheet.remove();
      }
      for (const sheet of sheets) sheet.media = '';
      document.body.replaceWith(parsed.body);
      appearance = document.querySelector<HTMLStyleElement>('#cairn-appearance')!;
      locale = root.lang === 'en' ? 'en' : 'zh';
      committedUrl = url;
      committed = id;
      savedAppearance = { css: appearance.textContent ?? '', density: parsed.documentElement.dataset.density };
      showAppearance(appearanceDraft ?? savedAppearance);
      inputs.clear();
      fieldState.clear();
      refreshLinks();
      setupInlineFields();
      if (copyDraft?.locale === locale) for (const [key, copy] of Object.entries(copyDraft.values)) fieldState.get(key)?.(copy);
      setupPencils();
      if (top !== undefined) scrollTo({ top, behavior: 'instant' });
      else if (url.hash && !url.hash.startsWith('#cairn-scroll=')) {
        try { document.getElementById(decodeURIComponent(url.hash.slice(1)))?.scrollIntoView({ behavior: 'instant' }); } catch {}
      } else scrollTo({ top: 0, behavior: 'instant' });
      enterPage();
      images.length = 0;
      navigating = false;
      activeAbort = undefined;
      send({ type: 'cairn:ready', locale, route: location.pathname, theme: root.dataset.theme });
      if (reloadPending) reload();
    };
    if (protectedInput()) pendingCommit = commit;
    else commit();
  };

  function navigate(href: string, mode: 'push' | 'pop' | 'refresh', y?: number) {
    const pending = loadDocument(href, mode, y);
    const id = navId;
    void pending.catch(() => {
      if (id !== navId) return;
      activeAbort?.abort();
      navigating = false;
    });
  }

  function reload() {
    if (navigating || protectedInput()) {
      reloadPending = true;
      return;
    }
    reloadPending = false;
    navigate(location.href, 'refresh');
  }

  document.addEventListener('click', event => {
    const link = event.target instanceof Element && event.target.closest<HTMLAnchorElement>('a[href]');
    if (!link) return;
    if (link.hasAttribute('data-cairn-inline')) {
      event.preventDefault();
      return;
    }
    if (link.target || event.defaultPrevented || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey ||
      link.hasAttribute('download') || link.hasAttribute('data-lightbox')) return;
    const target = new URL(link.href);
    if (target.origin === location.origin && !/\.[a-z0-9]+$/i.test(target.pathname) &&
      (target.pathname !== location.pathname || target.search !== location.search)) {
      event.preventDefault();
      navigate(target.href, 'push');
    }
  });

  refreshLinks();
  setupInlineFields();
  setupPencils();

  window.addEventListener('message', (event: MessageEvent<StudioToCanvasMessage>) => {
    if (event.source !== parent || event.origin !== origin || !event.data) return;
    const data = event.data;
    if (data.type === 'cairn:navigate') {
      const target = URL.parse(data.url);
      if (target?.origin === location.origin) navigate(target.href, 'push', Number(new URLSearchParams(target.hash.slice(1)).get('cairn-scroll')) || undefined);
    } else if (data.type === 'cairn:pause') {
      document.querySelectorAll('video').forEach(video => video.pause());
      appearanceDraft = undefined;
      copyDraft = undefined;
      showAppearance(savedAppearance);
    } else if (data.type === 'cairn:appearance' && typeof data.css === 'string') {
      appearanceDraft = { css: data.css, density: data.density === 'compact' ? 'compact' : undefined };
      showAppearance(appearanceDraft);
    } else if (data.type === 'cairn:show-empty') {
      root.classList.toggle('cairn-show-empty', data.showEmpty);
      refreshLinks();
    } else if (data.type === 'cairn:set-theme' && (data.theme === 'light' || data.theme === 'dark')) {
      root.dataset.theme = data.theme;
      try { localStorage.setItem('cairn-theme', data.theme); } catch {}
    } else if (data.type === 'cairn:focus-field' && typeof data.field === 'string') {
      const target = inputs.get(data.field);
      if (target) {
        root.classList.add('cairn-show-empty');
        target.scrollIntoView({ behavior: 'smooth', block: 'center' });
        target.focus({ preventScroll: true });
      }
    } else if (data.type === 'cairn:sync-copy' && data.locale === locale && data.navId === committed) {
      copyDraft = data;
      for (const [key, copy] of Object.entries(data.values)) {
        if (typeof copy?.value === 'string') fieldState.get(key)?.(copy);
      }
    } else if (data.type === 'cairn:hero-position' && typeof data.x === 'number' && typeof data.y === 'number') {
      const img = document.querySelector<HTMLImageElement>('.hero-portrait');
      if (img) img.style.objectPosition = `${data.x}% ${data.y}%`;
    } else if (data.type === 'cairn:copyright' && data.copyright && typeof data.copyright === 'object') {
      const yearNode = document.querySelector<HTMLElement>('.footer-brand-year[data-cairn-copyright]');
      if (yearNode) {
        const hidden = data.copyright.hidden === true;
        yearNode.hidden = hidden;
        const nowYear = new Date().getFullYear();
        const start = Number(data.copyright.startYear);
        yearNode.dataset.startYear = Number.isFinite(start) && start > 0 ? String(start) : '';
        yearNode.textContent = formatCopyrightYear(data.copyright, nowYear);
      }
    }
  });
  history.scrollRestoration = 'manual';
  addEventListener('popstate', event => {
    if (committedUrl.pathname === location.pathname && committedUrl.search === location.search) {
      activeAbort?.abort();
      activeAbort = undefined;
      pendingCommit = undefined;
      navigating = false;
      if (reloadPending) reload();
      return;
    }
    navigate(location.href, 'pop', event.state?.cairnScroll);
  });
  addEventListener('cairn:content-changed', reload);
  send({ type: 'cairn:ready', locale, route: location.pathname, theme: root.dataset.theme });
}
