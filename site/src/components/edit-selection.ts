import type { EditTarget, Locale } from '@cairn/shared';
import type { SelectionFrameMessage } from '@cairn/shared/frame-messages';

async function syncPreview(events: EventSource) {
  const scrollKey = 'cairn-preview-scroll';
  const stored = sessionStorage.getItem(scrollKey);
  if (stored) {
    sessionStorage.removeItem(scrollKey);
    const { url, x, y } = JSON.parse(stored);
    if (url === location.href) {
      await document.fonts.ready;
      requestAnimationFrame(() => scrollTo(x, y));
    }
  }
  const scrollTarget = Number(sessionStorage.getItem('cairn-pending-scroll') ?? new URLSearchParams(location.hash.slice(1)).get('cairn-scroll'));
  if (Number.isFinite(scrollTarget) && scrollTarget > 0) {
    sessionStorage.removeItem('cairn-pending-scroll');
    await document.fonts.ready;
    requestAnimationFrame(() => scrollTo(0, scrollTarget));
  }
  if (!document.documentElement.classList.contains('cairn-canvas')) {
    let reloading = false;
    const reloadKeepingScroll = () => {
      if (reloading) return;
      reloading = true;
      sessionStorage.setItem(scrollKey, JSON.stringify({ url: location.href, x: scrollX, y: scrollY }));
      location.reload();
    };
    events.addEventListener('content-changed', reloadKeepingScroll);
  } else events.addEventListener('content-changed', () => window.dispatchEvent(new Event('cairn:content-changed')));
}

export function initEditSelection(bar: HTMLElement) {
  const locale: Locale = bar.dataset.locale === 'en' ? 'en' : 'zh';
  const route = bar.dataset.route ?? '';
  const label = (zh: string, en: string) => locale === 'en' ? en : zh;
  const messages = {
    sep: label('：', ': '),
    picked: label('已选中', 'Selected'),
    shareVerb: label('交给助手', 'Share'),
    shared: label('已交给助手', 'Shared'),
    cleared: label('已清除分享的选区', 'Shared selection cleared'),
    failed: label('选区未送达，请刷新预览后重试。', 'Could not deliver selection. Refresh the preview and try again.'),
  };
  const events = new EventSource('/__cairn_events');
  const pick = bar.querySelector<HTMLElement>('#cairnPick')!;
  const pickSep = bar.querySelector<HTMLElement>('#cairnPickSep')!;
  const pickedLabel = bar.querySelector<HTMLElement>('#cairnPickedLabel')!;
  const share = bar.querySelector<HTMLElement>('#cairnShare')!;
  const feedback = bar.querySelector<HTMLElement>('#cairnShareFeedback')!;
  const status = bar.querySelector<HTMLElement>('#cairnSelectionStatus')!;
  const fields = [...document.querySelectorAll<HTMLElement>('[data-cairn-field]')];
  let composing = false;
  document.addEventListener('compositionstart', () => { composing = true; }, true);
  document.addEventListener('compositionend', () => { composing = false; }, true);

  if (!('focusGroup' in HTMLElement.prototype) && bar) {
    const controls = () => [...bar.querySelectorAll<HTMLElement>('button, a')].filter(el => !el.hidden && !el.closest('[hidden]'));
    bar.addEventListener('keydown', event => {
      const items = controls();
      const index = items.findIndex(item => item === document.activeElement);
      if (index < 0) return;
      const step = event.key === 'ArrowRight' ? 1
        : event.key === 'ArrowLeft' ? -1
        : event.key === 'Home' ? -index
        : event.key === 'End' ? items.length - 1 - index : 0;
      if (!step && event.key !== 'Home' && event.key !== 'End') return;
      event.preventDefault();
      items[(index + step + items.length) % items.length]?.focus();
    });
  }

  const hashParams = new URLSearchParams(location.hash.slice(1));
  const pendingScroll = hashParams.get('cairn-scroll');
  if (pendingScroll) sessionStorage.setItem('cairn-pending-scroll', pendingScroll);
  let key = hashParams.get('cairn-session');
  if (key) {
    sessionStorage.setItem('cairn-session', key);
    history.replaceState(null, '', location.pathname + location.search);
  } else {
    key = sessionStorage.getItem('cairn-session') || 'local';
    if (key !== 'local') sessionStorage.setItem('cairn-session', key);
    if (pendingScroll) history.replaceState(null, '', location.pathname + location.search);
  }
  const canShare = key !== 'sidebar';

  function labelForLocale(entry: string | { label?: string; labels?: Partial<Record<Locale, string>> }, fallback: string) {
    if (!entry) return '';
    if (typeof entry === 'string') return entry;
    return entry.labels?.[locale] || entry.label || fallback || '';
  }

  let feedbackTimer: ReturnType<typeof setTimeout>;
  const handleExternalClear = (detail: Pick<SelectionFrameMessage, 'session'>) => {
    if (!detail?.session || detail.session === key) {
      feedback.hidden = true;
      status.textContent = messages.cleared;
    }
  };
  events.addEventListener('selection-cleared', (event: MessageEvent<string>) => handleExternalClear(JSON.parse(event.data)));
  window.addEventListener('message', (event: MessageEvent<SelectionFrameMessage>) => {
    if (event.source === window.parent && event.data?.type === 'cairn:selection-cleared') handleExternalClear(event.data);
  });

  const send = (data: { target?: EditTarget; excerpt?: string }) => fetch('/__cairn_selection', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ session: key, route, locale, scrollY: Math.round(scrollY), ...data }),
  });

  if (!document.documentElement.classList.contains('cairn-canvas')) {
    let navTimer: ReturnType<typeof setTimeout>;
    const reportNav = () => {
      clearTimeout(navTimer);
      navTimer = setTimeout(() => { void send({}).catch(() => {}); }, 250);
    };
    window.addEventListener('scroll', reportNav, { passive: true });
    reportNav();
  }

  let selected: HTMLElement | undefined;
  function toggle(active: boolean) {
    pick.setAttribute('aria-pressed', String(active));
    document.documentElement.classList.toggle('cairn-picking', active);
    if (active) feedback.hidden = true;
    for (const field of fields) if (field.tagName !== 'A') {
      if (active) field.tabIndex = 0;
      else field.removeAttribute('tabindex');
    }
    if (!active) {
      selected?.removeAttribute('data-cairn-selected');
      selected = undefined;
      pickSep.hidden = true;
      pickedLabel.hidden = true;
      pickedLabel.textContent = '';
      pickedLabel.removeAttribute('title');
      share.hidden = true;
    }
  }

  pick.addEventListener('click', () => toggle(pick.getAttribute('aria-pressed') === 'false'));
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape' && pick.getAttribute('aria-pressed') === 'true') { toggle(false); pick.focus(); }
    if ((event.key === 'Enter' || event.key === ' ') && event.target instanceof HTMLElement && event.target.matches('[data-cairn-field]:not(a)') && pick.getAttribute('aria-pressed') === 'true') {
      event.preventDefault(); event.target.click();
    }
  });
  document.addEventListener('click', event => {
    const field = event.target instanceof Element && event.target.closest<HTMLElement>('[data-cairn-field]');
    if (!field || pick.getAttribute('aria-pressed') !== 'true') return;
    event.preventDefault(); event.stopPropagation();
    selected?.removeAttribute('data-cairn-selected');
    selected = field;
    selected.setAttribute('data-cairn-selected', '');
    const parsed = JSON.parse(field.dataset.cairnField!);
    const label = labelForLocale(parsed, field.textContent?.trim().slice(0, 24) || messages.picked);
    pickSep.hidden = false;
    pickedLabel.textContent = label;
    pickedLabel.title = label;
    pickedLabel.hidden = false;
    share.textContent = messages.shareVerb;
    share.hidden = !canShare;
    status.textContent = `${messages.picked} ${label}`;
    if (canShare) share.focus({ preventScroll: true });
  }, true);
  share.addEventListener('click', async () => {
    if (!canShare || composing) return;
    const field = selected;
    if (!field) return;
    try {
      if (selected !== field) return;
      const payload = JSON.parse(field.dataset.cairnField!);
      const response = await send({ target: payload.target, excerpt: field.textContent?.trim().slice(0, 300) || '' });
      if (response.ok) {
        const label = labelForLocale(payload, field.textContent?.trim().slice(0, 24) || '');
        feedback.hidden = false;
        clearTimeout(feedbackTimer);
        feedbackTimer = setTimeout(() => { feedback.hidden = true; }, 1200);
        status.textContent = `${messages.shared}${messages.sep}${label}`;
        toggle(false);
        pick.focus({ preventScroll: true });
      } else {
        status.textContent = messages.failed;
      }
    } catch { status.textContent = messages.failed; }
  });
  void syncPreview(events);
}
