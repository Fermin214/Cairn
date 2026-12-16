const positionKey = 'cairn-return-pos';
const restoreKey = 'cairn-return-restore';

export function rememberReturnPosition(event: MouseEvent, category?: string) {
  if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
  sessionStorage.setItem(positionKey, JSON.stringify({ path: location.pathname, y: Math.round(scrollY), category }));
}

export function rememberGameReturnPosition(event: MouseEvent) {
  const link = event.target instanceof Element && event.target.closest<HTMLAnchorElement>('a[href]');
  if (link && new URL(link.href).searchParams.get('from') === 'games') rememberReturnPosition(event);
}

export function requestReturnPosition(event: MouseEvent, back: HTMLAnchorElement) {
  if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
  if (!document.referrer) return;
  const origin = new URL(document.referrer);
  const destination = new URL(back.href);
  if (origin.origin === destination.origin && origin.pathname === destination.pathname) {
    sessionStorage.setItem(restoreKey, '1');
  }
}

export function clearReturnRequest() {
  sessionStorage.removeItem(restoreKey);
}

export async function restoreReturnPosition(applyCategory?: (category: string) => void) {
  if (sessionStorage.getItem(restoreKey) !== '1') return;
  clearReturnRequest();
  const raw = sessionStorage.getItem(positionKey);
  sessionStorage.removeItem(positionKey);
  if (!raw) return;
  const { path, y, category } = JSON.parse(raw);
  if (path !== location.pathname) return;
  if (category) applyCategory?.(category);
  await document.fonts.ready;
  requestAnimationFrame(() => scrollTo({ top: y, behavior: 'instant' }));
}
