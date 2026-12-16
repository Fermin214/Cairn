import type { CanvasCopyField, CanvasToStudioMessage, StudioToCanvasMessage } from '@cairn/shared/frame-messages';
import type { Locale } from '@cairn/shared';
import { formatCopyrightYear, HOME_COPY_FIELDS, homeContentBlocks } from '@cairn/shared';
import { parsePublicRoute } from '@cairn/shared/routes';
import { parseIntroMarkdown } from '@cairn/shared/text';

export function initStudioCanvas() {
  const params = new URLSearchParams(location.search);
  const origin = params.get('cairn-studio');
  if (parent === window || !origin || !/^http:\/\/(?:localhost|127\.0\.0\.1):\d+$/.test(origin)) return;
  const root = document.documentElement;
  root.classList.add('cairn-canvas');
  if (params.get('cairn-empty') === '1') root.classList.add('cairn-show-empty');
  const locale: Locale = root.lang === 'en' ? 'en' : 'zh';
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
  const ariaLabels: Record<CanvasCopyField, string> = {
    greeting: translate('开场', 'Greeting'),
    description: translate('介绍', 'Introduction'),
    author: translate('作者署名', 'Author name'),
    homeRecentWriting: translate('最近文章标题', 'Recent writing title'),
    homeRecentGames: translate('近期游戏标题', 'Recent games title'),
    homeFeaturedAlbums: translate('精选影集标题', 'Featured albums title'),
  };
  const placeholders: Partial<Record<CanvasCopyField, string>> & { description: string } = {
    greeting: translate('写一句开场', 'Write a greeting'),
    description: translate('写几句自我介绍', 'Write a short introduction'),
    author: translate('作者署名', 'Author name'),
  };
  const inputs = new Map<string, HTMLTextAreaElement>();
  const fieldState = new Map<string, { setSynced(value: string): void }>();
  let changedAt = 0;
  let inlineSyncAt = 0;
  let timer: ReturnType<typeof setTimeout>;
  let stale = false;
  let syncing = false;
  let navigating = false;

  const setupInlineFields = () => {
    inputs.clear();
    fieldState.clear();
    for (const field of document.querySelectorAll<HTMLElement>('[data-cairn-inline]')) {
      const key = field.dataset.cairnInline as CanvasCopyField;
      const raw = field.dataset.cairnRaw;
      const fallbackText = field.textContent ?? '';
      const rawValue = raw !== undefined ? raw : fallbackText;
      const isSectionHeading = HOME_COPY_FIELDS.some(field => field === key);
      const input = document.createElement('textarea');
      input.className = 'cairn-canvas-copy';
      input.rows = 1;
      input.setAttribute('aria-label', ariaLabels[key] ?? key);
      input.value = rawValue;
      const fallback = field.dataset.cairnFallback;
      input.placeholder = fallback ?? (rawValue ? placeholders[key] ?? fallbackText : fallbackText || placeholders[key] || '');
      const intro = key === 'description' ? document.createElement('div') : undefined;
      if (intro) {
        intro.className = 'cairn-intro-render';
        intro.inert = true;
        input.placeholder = placeholders.description;
      }
      let composing = false;
      let previous = input.value;
      const syncDisplay = () => {
        const text = input.value.trim() || fallback || '';
        if (text) delete field.dataset.cairnEmpty;
        else field.dataset.cairnEmpty = '1';
        if (intro) {
          const { html, rich } = parseIntroMarkdown(text);
          field.dataset.cairnRaw = input.value;
          field.toggleAttribute('data-rich', rich);
          intro.innerHTML = html;
          intro.hidden = !html || document.activeElement === input;
        }
      };
      const edit = () => {
        if (composing || previous === input.value) return;
        previous = input.value;
        changedAt = performance.now();
        inlineSyncAt = changedAt;
        syncDisplay();
        send({ type: 'cairn:copy', locale, field: key, value: input.value });
      };
      input.addEventListener('focus', () => {
        if (intro) intro.hidden = true;
        clearTimeout(timer);
        send({ type: 'cairn:focus-panel', locale, panel: isSectionHeading ? 'structure' : 'card', anchor: isSectionHeading ? 'home' : key });
      });
      input.addEventListener('compositionstart', () => { composing = true; });
      input.addEventListener('compositionend', () => { composing = false; edit(); });
      input.addEventListener('input', edit);
      input.addEventListener('blur', () => { composing = false; edit(); syncDisplay(); align(); });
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
      fieldState.set(key, {
        setSynced: nextVal => {
          previous = nextVal;
          if (document.activeElement !== input) {
            input.value = nextVal;
            syncDisplay();
          }
        },
      });
    }
  };

  const setupPencils = () => {
    for (const old of document.querySelectorAll('.cairn-canvas-pencil')) old.remove();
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
    if (portraitWrap && !portraitWrap.dataset.cairnHeroBound) {
      portraitWrap.dataset.cairnHeroBound = '1';
      portraitWrap.addEventListener('click', event => {
        if (event.target instanceof Element && event.target.matches('img, .hero-portrait-hit')) {
          event.preventDefault();
          send({ type: 'cairn:panel', locale, panel: 'card', anchor: 'hero' });
        }
      });
    }
    const yearEl = document.querySelector<HTMLElement>('.footer-brand-year[data-cairn-copyright]');
    if (yearEl && !yearEl.dataset.cairnYearBound) {
      yearEl.dataset.cairnYearBound = '1';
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

  const normalizeForCompare = (rootEl: HTMLElement) => {
    const clone = rootEl.cloneNode(true) as HTMLElement;
    for (const pencil of clone.querySelectorAll('.cairn-canvas-pencil')) pencil.remove();
    for (const field of clone.querySelectorAll<HTMLElement>('[data-cairn-inline]')) {
      const input = field.querySelector<HTMLTextAreaElement>('textarea.cairn-canvas-copy');
      const raw = input?.value ?? field.dataset.cairnRaw;
      if (raw !== undefined) field.textContent = raw;
      delete field.dataset.cairnEmpty;
      field.removeAttribute('data-rich');
    }
    for (const el of clone.querySelectorAll<HTMLElement>('[data-cairn-canvas-panel]')) delete el.dataset.cairnCanvasPanel;
    for (const el of clone.querySelectorAll<HTMLElement>('[data-cairn-hero-bound]')) delete el.dataset.cairnHeroBound;
    for (const el of clone.querySelectorAll<HTMLElement>('[data-cairn-year-bound]')) delete el.dataset.cairnYearBound;
    return clone.innerHTML;
  };

  const appearance = document.createElement('style');
  document.head.append(appearance);

  async function patchFromServer() {
    if (syncing || navigating) return;
    if (document.activeElement?.matches('.cairn-canvas-copy')) return;
    syncing = true;
    stale = false;
    const savedScrollY = scrollY;
    try {
      const response = await fetch(location.href, { cache: 'no-store' });
      if (!response.ok) throw new Error(String(response.status));
      const html = await response.text();
      const doc = new DOMParser().parseFromString(html, 'text/html');
      const nextStyle = doc.querySelector('#cairn-appearance');
      const currentStyle = document.querySelector('#cairn-appearance');
      if (nextStyle && currentStyle && currentStyle.textContent !== nextStyle.textContent) {
        currentStyle.textContent = nextStyle.textContent;
        if (performance.now() - inlineSyncAt > 1200) appearance.textContent = '';
      }
      let domChanged = false;
      const patchHomeBlocks = (currentMain: HTMLElement, nextMain: HTMLElement) => {
        const curBlocks = currentMain.querySelector('.home-blocks');
        const nextBlocks = nextMain.querySelector('.home-blocks');
        if (!curBlocks || !nextBlocks) return false;
        const curMap = new Map((Array.from(curBlocks.children) as HTMLElement[]).map(el => [el.dataset.homeBlock, el]));
        const nextChildren = Array.from(nextBlocks.children) as HTMLElement[];
        const nextKeys = new Set(nextChildren.map(el => el.dataset.homeBlock));
        for (const [key, el] of curMap) {
          if (!nextKeys.has(key)) { el.remove(); domChanged = true; }
        }
        nextChildren.forEach((nextChild, idx) => {
          const key = nextChild.dataset.homeBlock;
          const existing = curMap.get(key);
          let targetNode = existing;
          if (!existing || normalizeForCompare(existing) !== normalizeForCompare(nextChild) || existing.className !== nextChild.className) {
            const imported = document.importNode(nextChild, true);
            if (existing) existing.replaceWith(imported);
            else curBlocks.appendChild(imported);
            targetNode = imported;
            domChanged = true;
          }
          const refNode = curBlocks.children[idx];
          if (targetNode && refNode !== targetNode) {
            curBlocks.insertBefore(targetNode, refNode ?? null);
            domChanged = true;
          }
        });
        return true;
      };
      for (const selector of ['header.site-header', 'main.main-wrap', 'footer.site-footer']) {
        const currentEl = document.querySelector<HTMLElement>(selector);
        const nextEl = doc.querySelector<HTMLElement>(selector);
        if (!currentEl || !nextEl) continue;
        if (selector === 'main.main-wrap' && patchHomeBlocks(currentEl, nextEl)) continue;
        if (normalizeForCompare(currentEl) !== normalizeForCompare(nextEl)) {
          currentEl.replaceWith(document.importNode(nextEl, true));
          domChanged = true;
        }
      }
      if (domChanged) {
        refreshLinks();
        setupInlineFields();
        setupPencils();
        if (typeof window.__cairnInitHome === 'function') window.__cairnInitHome();
        requestAnimationFrame(() => scrollTo(0, savedScrollY));
      }
    } catch {
      sessionStorage.setItem(scrollKey, JSON.stringify({ path: location.pathname, y: savedScrollY }));
      location.reload();
    } finally {
      syncing = false;
      if (stale) align();
    }
  }

  function align() {
    clearTimeout(timer);
    if (!stale || navigating || document.activeElement?.matches('.cairn-canvas-copy')) return;
    const delay = Math.max(180, changedAt + 750 - performance.now());
    timer = setTimeout(() => { void patchFromServer(); }, delay);
  }

  document.addEventListener('click', event => {
    const link = event.target instanceof Element && event.target.closest<HTMLAnchorElement>('a[href]');
    if (!link) return;
    if (link.hasAttribute('data-cairn-inline')) {
      event.preventDefault();
      return;
    }
    if (link.target || event.defaultPrevented || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    const target = new URL(link.href);
    if (target.origin === location.origin && (target.pathname !== location.pathname || target.search !== location.search)) {
      navigating = true;
      clearTimeout(timer);
    }
  });

  refreshLinks();
  setupInlineFields();
  setupPencils();

  window.addEventListener('message', (event: MessageEvent<StudioToCanvasMessage>) => {
    if (event.source !== parent || event.origin !== origin || !event.data) return;
    const data = event.data;
    if (data.type === 'cairn:appearance' && typeof data.css === 'string') {
      inlineSyncAt = performance.now();
      appearance.textContent = data.css;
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
      inlineSyncAt = performance.now();
      for (const [key, value] of Object.entries(data.values)) {
        if (typeof value === 'string') fieldState.get(key)?.setSynced(value);
      }
    } else if (data.type === 'cairn:hero-position' && typeof data.x === 'number' && typeof data.y === 'number') {
      inlineSyncAt = performance.now();
      const img = document.querySelector<HTMLImageElement>('.hero-portrait');
      if (img) img.style.objectPosition = `${data.x}% ${data.y}%`;
    } else if (data.type === 'cairn:copyright' && data.copyright && typeof data.copyright === 'object') {
      inlineSyncAt = performance.now();
      const yearNode = document.querySelector<HTMLElement>('.footer-brand-year[data-cairn-copyright]');
      if (yearNode) {
        const hidden = data.copyright.hidden === true;
        yearNode.hidden = hidden;
        const nowYear = new Date().getFullYear();
        const start = Number(data.copyright.startYear);
        yearNode.dataset.startYear = Number.isFinite(start) && start > 0 ? String(start) : '';
        yearNode.textContent = formatCopyrightYear(data.copyright, nowYear);
      }
    } else if (data.type === 'cairn:home-layout' && Array.isArray(data.order)) {
      const blocksWrap = document.querySelector('.home-blocks');
      if (blocksWrap && !data.cardOnly) {
        let allPresent = true;
        const desired = new Set(data.order);
        for (const key of data.order) {
          const node = blocksWrap.querySelector<HTMLElement>(`:scope > [data-home-block="${key}"]`);
          if (!node) { allPresent = false; continue; }
          node.hidden = false;
          blocksWrap.appendChild(node);
        }
        for (const key of homeContentBlocks) {
          if (desired.has(key)) continue;
          const node = blocksWrap.querySelector<HTMLElement>(`:scope > [data-home-block="${key}"]`);
          if (node) node.hidden = true;
        }
        const nowRow = document.querySelector<HTMLElement>('#nowSignalRow');
        if (nowRow && typeof data.showNow === 'boolean') nowRow.hidden = !data.showNow;
        if (allPresent) inlineSyncAt = performance.now();
      }
    } else if (data.type === 'cairn:nav' && Array.isArray(data.items)) {
      const navLinks = document.querySelector('.nav-links');
      if (navLinks) {
        let handledAll = true;
        for (const item of data.items) {
          const link = [...navLinks.querySelectorAll<HTMLAnchorElement>('a.nav-link')]
            .find(a => parsePublicRoute(new URL(a.href).pathname).route === item.section);
          if (link) {
            link.hidden = !item.visibleInHeader;
            if (item.label) link.textContent = item.label;
          } else if (item.visibleInHeader) {
            handledAll = false;
          }
        }
        if (handledAll) inlineSyncAt = performance.now();
      }
    }
  });
  addEventListener('cairn:content-changed', () => {
    if (performance.now() - inlineSyncAt < 900) return;
    stale = true;
    align();
  });
  send({ type: 'cairn:ready', locale, route: location.pathname, theme: root.dataset.theme });
}
