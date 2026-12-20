import type { CanvasCopy, CanvasCopyField, CanvasToStudioMessage, StudioToCanvasMessage } from '@cairn/shared/frame-messages';
import type { Locale } from '@cairn/shared';
import { formatCopyrightYear, HOME_COPY_FIELDS } from '@cairn/shared';
import { parseIntroMarkdown } from '@cairn/shared/text';

export function initStudioCanvas() {
  const params = new URLSearchParams(location.search);
  const origin = params.get('cairn-studio');
  if (parent === window || !origin || !/^http:\/\/(?:localhost|127\.0\.0\.1):\d+$/.test(origin)) return;
  const root = document.documentElement;
  root.classList.add('cairn-canvas');
  if (params.get('cairn-empty') === '1') root.classList.add('cairn-show-empty');
  let locale: Locale = root.lang === 'en' ? 'en' : 'zh';
  const send = (message: CanvasToStudioMessage) => parent.postMessage(message, origin);
  const initialTheme = params.get('cairn-theme');
  if (initialTheme && !sessionStorage.getItem('cairn-canvas-open')) {
    root.dataset.theme = initialTheme;
    sessionStorage.setItem('cairn-canvas-open', '1');
    localStorage.setItem('cairn-theme', initialTheme);
  }
  const scrollKey = 'cairn-canvas-scroll';
  const position = sessionStorage.getItem(scrollKey);
  if (position) {
    sessionStorage.removeItem(scrollKey);
    try {
      const { path, y } = JSON.parse(position);
      if (path === location.pathname) document.fonts.ready.then(() => scrollTo(0, y));
    } catch {}
  }
  const hashScroll = Number(new URLSearchParams(location.hash.slice(1)).get('cairn-scroll'));
  if (Number.isFinite(hashScroll) && hashScroll > 0) {
    history.replaceState(null, '', location.pathname + location.search);
    document.fonts.ready.then(() => requestAnimationFrame(() => scrollTo(0, hashScroll)));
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
      input.addEventListener('compositionstart', () => { composing = true; });
      input.addEventListener('compositionend', () => { composing = false; edit(); });
      input.addEventListener('input', edit);
      input.addEventListener('blur', () => { composing = false; edit(); syncDisplay(); if (reloadPending) reload(); });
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

  const setupNotes = () => {
    if (customElements.get('note-text')) return;
    for (const note of document.querySelectorAll<HTMLElement>('note-text')) {
      const text = note.querySelector<HTMLElement>('.note-markdown');
      const button = note.querySelector<HTMLButtonElement>('.note-expand-btn');
      if (!text || !button) continue;
      const update = () => {
        const styles = getComputedStyle(text);
        const clampLines = Number.parseFloat(styles.getPropertyValue('--note-clamp-lines')) || 16;
        const lineHeight = Number.parseFloat(styles.lineHeight) || text.scrollHeight / clampLines;
        const long = text.scrollHeight > (clampLines + 4) * lineHeight;
        button.hidden = !long;
        text.classList.toggle('note-text-clamped', long && button.getAttribute('aria-expanded') !== 'true');
      };
      button.onclick = () => {
        const expanded = button.getAttribute('aria-expanded') !== 'true';
        button.setAttribute('aria-expanded', String(expanded));
        button.textContent = expanded ? button.dataset.collapse ?? '收起' : button.dataset.expand ?? '展开';
        update();
        text.scrollTop = 0;
      };
      update();
    }
  };

  let appearance = document.querySelector<HTMLStyleElement>('#cairn-appearance')!;

  const loadDocument = async (href: string) => {
    const id = ++navId;
    activeAbort?.abort();
    const controller = activeAbort = new AbortController();
    const response = await fetch(href, { signal: controller.signal });
    if (!response.ok) throw new Error(`页面加载失败：${response.status}`);
    const html = await response.text();
    const parsed = new DOMParser().parseFromString(html, 'text/html');
    const styles = [...parsed.head.querySelectorAll<HTMLLinkElement>('link[rel="stylesheet"]')].map(link => {
      const existing = document.head.querySelector<HTMLLinkElement>(`link[rel="stylesheet"][href="${CSS.escape(link.href)}"]`);
      if (existing) return Promise.resolve();
      const next = document.createElement('link');
      next.rel = 'stylesheet';
      next.href = link.href;
      document.head.append(next);
      return new Promise<void>(resolve => {
        const finish = () => {
          clearTimeout(timeout);
          resolve();
        };
        const timeout = setTimeout(finish, 800);
        next.addEventListener('load', finish, { once: true });
        next.addEventListener('error', finish, { once: true });
      });
    });
    await Promise.all(styles);
    const images = [...parsed.body.querySelectorAll<HTMLImageElement>('img')].slice(0, 12);
    await Promise.all(images.map(async image => {
      if (!image.src) return;
      const preload = new Image();
      preload.src = image.src;
      try { await Promise.race([preload.decode(), new Promise(resolve => setTimeout(resolve, 800))]); } catch {}
    }));
    if (id !== navId || controller.signal.aborted) return;
    const showEmpty = root.classList.contains('cairn-show-empty');
    document.documentElement.lang = parsed.documentElement.lang;
    document.documentElement.dataset.theme = root.dataset.theme ?? parsed.documentElement.dataset.theme ?? 'light';
    document.documentElement.className = parsed.documentElement.className;
    for (const style of [...parsed.head.querySelectorAll<HTMLStyleElement>('style[id]')]) {
      const current = document.head.querySelector<HTMLStyleElement>(`style#${CSS.escape(style.id)}`);
      if (current) current.textContent = style.textContent;
      else document.head.append(style.cloneNode(true));
    }
    root.classList.add('cairn-canvas');
    if (showEmpty) root.classList.add('cairn-show-empty');
    document.title = parsed.title;
    document.body.replaceWith(parsed.body);
    appearance = document.querySelector<HTMLStyleElement>('#cairn-appearance')!;
    locale = document.documentElement.lang === 'en' ? 'en' : 'zh';
    inputs.clear();
    fieldState.clear();
    refreshLinks();
    setupInlineFields();
    setupPencils();
    setupNotes();
    document.dispatchEvent(new CustomEvent('cairn:after-swap'));
    navigating = false;
    send({ type: 'cairn:ready', locale, route: location.pathname, theme: root.dataset.theme, navId });
  };

  function reload() {
    if (navigating) return;
    if (document.activeElement?.matches('.cairn-canvas-copy')) {
      reloadPending = true;
      return;
    }
    navigating = true;
    const y = scrollY;
    void loadDocument(location.href).then(() => scrollTo({ top: y, behavior: 'instant' })).catch(() => { navigating = false; });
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
    if (target.origin === location.origin && (target.pathname !== location.pathname || target.search !== location.search)) {
      event.preventDefault();
      history.pushState(history.state, '', target.href);
      void loadDocument(target.href).catch(() => { location.href = target.href; });
    }
  });

  refreshLinks();
  setupInlineFields();
  setupPencils();

  window.addEventListener('message', (event: MessageEvent<StudioToCanvasMessage>) => {
    if (event.source !== parent || event.origin !== origin || !event.data) return;
    const data = event.data;
    if (data.type === 'cairn:appearance' && typeof data.css === 'string') {
      appearance.textContent = data.css;
      if (data.density === 'compact') root.dataset.density = 'compact';
      else delete root.dataset.density;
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
    } else if (data.type === 'cairn:sync-copy' && data.values && typeof data.values === 'object') {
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
  addEventListener('popstate', () => void loadDocument(location.href));
  addEventListener('cairn:content-changed', reload);
  send({ type: 'cairn:ready', locale, route: location.pathname, theme: root.dataset.theme, navId });
}
