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
  const destination = new URL(back.href);
  if (destination.origin === location.origin && returnPosition(destination.pathname)) sessionStorage.setItem(restoreKey, '1');
}

export function clearReturnRequest() {
  sessionStorage.removeItem(restoreKey);
}

function returnPosition(pathname: string) {
  const raw = sessionStorage.getItem(positionKey);
  if (!raw) return;
  const position = JSON.parse(raw) as { path: string; y: number; category?: string };
  return position.path === pathname ? position : undefined;
}

export function applyCategory(root: HTMLElement, key: string) {
  for (const choice of root.querySelectorAll<HTMLButtonElement>('.filter-pill')) {
    const active = choice.dataset.filter === key;
    choice.classList.toggle('active', active);
    choice.setAttribute('aria-pressed', String(active));
  }
  let visible = 0;
  for (const item of root.querySelectorAll<HTMLElement>('[data-category]')) {
    item.hidden = key !== 'all' && key !== item.dataset.category;
    if (!item.hidden) visible++;
  }
  for (const year of root.querySelectorAll<HTMLElement>('.year-group')) year.hidden = !year.querySelector('[data-category]:not([hidden])');
  const count = root.querySelector<HTMLElement>('[data-count]');
  if (count) count.textContent = `${visible} ${visible === 1 ? count.dataset.single : count.dataset.count}`;
  const empty = root.querySelector<HTMLElement>('.empty-state');
  if (empty) empty.hidden = visible > 0;
}

export function prepareReturnPosition(next: Document, pathname: string) {
  if (sessionStorage.getItem(restoreKey) !== '1') return;
  const position = returnPosition(pathname);
  const filters = next.querySelector<HTMLElement>('[data-filters]');
  if (filters && position?.category) applyCategory(filters, position.category);
  return position;
}

export function restoreReturnPosition() {
  if (sessionStorage.getItem(restoreKey) !== '1') return;
  const position = prepareReturnPosition(document, location.pathname);
  clearReturnRequest();
  sessionStorage.removeItem(positionKey);
  if (position) scrollTo({ top: position.y, behavior: 'instant' });
}
