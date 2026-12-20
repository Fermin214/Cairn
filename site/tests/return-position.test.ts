import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { clearReturnRequest, prepareReturnPosition, rememberGameReturnPosition, rememberReturnPosition, requestReturnPosition, restoreReturnPosition } from '../src/lib/return-position.ts';

const event = new Event('click') as MouseEvent;
const writing = { href: 'https://cairn.example/writing/' } as HTMLAnchorElement;
const scroll = vi.fn();
const origin = { origin: 'https://cairn.example', pathname: '/writing/' };
const choice = { dataset: { filter: 'essay' }, classList: { toggle: vi.fn() }, setAttribute: vi.fn() };
const filters = { querySelectorAll: (selector: string) => selector === '.filter-pill' ? [choice] : [], querySelector: () => null };
const page = { querySelector: () => filters };

beforeEach(() => {
  const values = new Map<string, string>();
  origin.pathname = '/writing/';
  choice.setAttribute.mockClear();
  scroll.mockClear();
  vi.stubGlobal('sessionStorage', { getItem: values.get.bind(values), setItem: values.set.bind(values), removeItem: values.delete.bind(values) });
  vi.stubGlobal('location', origin);
  vi.stubGlobal('document', page);
  vi.stubGlobal('scrollY', 412.7);
  vi.stubGlobal('scrollTo', scroll);
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => callback(0));
});
afterEach(() => vi.unstubAllGlobals());

it('文章返回先准备目标分类，再同步恢复滚动位置，并且只恢复一次', () => {
  rememberReturnPosition(event, 'essay');
  requestReturnPosition(event, writing);
  expect(prepareReturnPosition(page as unknown as Document, '/writing/')).toMatchObject({ y: 413, category: 'essay' });
  expect(choice.setAttribute).toHaveBeenCalledExactlyOnceWith('aria-pressed', 'true');
  expect(scroll).not.toHaveBeenCalled();
  restoreReturnPosition();
  expect(scroll).toHaveBeenCalledExactlyOnceWith({ top: 413, behavior: 'instant' });
  restoreReturnPosition();
  expect(scroll).toHaveBeenCalledTimes(1);
});

it('关联文章能返回游戏墙原位置，外站链接和顶栏跳转不恢复位置', () => {
  origin.pathname = '/games/';
  const games = { href: 'https://cairn.example/games/' } as HTMLAnchorElement;
  rememberReturnPosition(event);
  requestReturnPosition(event, { href: 'https://elsewhere.example/games/' } as HTMLAnchorElement);
  restoreReturnPosition();
  expect(scroll).not.toHaveBeenCalled();

  requestReturnPosition(event, games);
  clearReturnRequest();
  restoreReturnPosition();
  expect(scroll).not.toHaveBeenCalled();

  requestReturnPosition(event, games);
  restoreReturnPosition();
  expect(scroll).toHaveBeenCalledExactlyOnceWith({ top: 413, behavior: 'instant' });
});

it('画布追加查询参数后，从关联文章仍能返回游戏墙原位置', () => {
  const studio = 'cairn-studio=http%3A%2F%2F127.0.0.1%3A4321';
  const games = { href: `https://cairn.example/games/?${studio}` } as HTMLAnchorElement;
  class ClickTarget {
    closest(selector: string) {
      return selector === 'a[href]' ? { href: `https://cairn.example/writing/article/?from=games&${studio}` } : null;
    }
  }
  vi.stubGlobal('Element', ClickTarget);
  origin.pathname = '/games/';
  const click = new Event('click');
  Object.defineProperty(click, 'target', { value: new ClickTarget() });

  rememberGameReturnPosition(click as MouseEvent);
  requestReturnPosition(event, games);
  restoreReturnPosition();

  expect(scroll).toHaveBeenCalledExactlyOnceWith({ top: 413, behavior: 'instant' });
});

it('切换语言后返回当前语言频道顶部', () => {
  rememberReturnPosition(event, 'essay');
  requestReturnPosition(event, { href: 'https://cairn.example/en/writing/' } as HTMLAnchorElement);
  origin.pathname = '/en/writing/';
  restoreReturnPosition();
  expect(scroll).not.toHaveBeenCalled();
});
