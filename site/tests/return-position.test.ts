import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { clearReturnRequest, rememberGameReturnPosition, rememberReturnPosition, requestReturnPosition, restoreReturnPosition } from '../src/lib/return-position.ts';

const event = new Event('click') as MouseEvent;
const writing = { href: 'https://cairn.example/writing/' } as HTMLAnchorElement;
const scroll = vi.fn();
const origin = { pathname: '/writing/' };
const page = { referrer: writing.href, fonts: { ready: Promise.resolve() } };

beforeEach(() => {
  const values = new Map<string, string>();
  origin.pathname = '/writing/';
  page.referrer = writing.href;
  scroll.mockClear();
  vi.stubGlobal('sessionStorage', { getItem: values.get.bind(values), setItem: values.set.bind(values), removeItem: values.delete.bind(values) });
  vi.stubGlobal('location', origin);
  vi.stubGlobal('document', page);
  vi.stubGlobal('scrollY', 412.7);
  vi.stubGlobal('scrollTo', scroll);
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => callback(0));
});
afterEach(() => vi.unstubAllGlobals());

it('文章返回先恢复分类和滚动位置，并且只恢复一次', async () => {
  const category = vi.fn(() => expect(scroll).not.toHaveBeenCalled());
  rememberReturnPosition(event, 'essay');
  requestReturnPosition(event, writing);
  await restoreReturnPosition(category);
  expect(category).toHaveBeenCalledExactlyOnceWith('essay');
  expect(scroll).toHaveBeenCalledExactlyOnceWith({ top: 413, behavior: 'instant' });
  await restoreReturnPosition(category);
  expect(category).toHaveBeenCalledTimes(1);
  expect(scroll).toHaveBeenCalledTimes(1);
});

it('关联文章能返回游戏墙原位置，直接打开文章和顶栏跳转保持在顶部', async () => {
  origin.pathname = '/games/';
  const games = { href: 'https://cairn.example/games/' } as HTMLAnchorElement;
  rememberReturnPosition(event);
  page.referrer = 'https://elsewhere.example/games/';
  requestReturnPosition(event, games);
  await restoreReturnPosition();
  expect(scroll).not.toHaveBeenCalled();

  page.referrer = games.href;
  requestReturnPosition(event, games);
  clearReturnRequest();
  await restoreReturnPosition();
  expect(scroll).not.toHaveBeenCalled();

  requestReturnPosition(event, games);
  await restoreReturnPosition();
  expect(scroll).toHaveBeenCalledExactlyOnceWith({ top: 413, behavior: 'instant' });
});

it('画布追加查询参数后，从关联文章仍能返回游戏墙原位置', async () => {
  const studio = 'cairn-studio=http%3A%2F%2F127.0.0.1%3A4321';
  const games = { href: `https://cairn.example/games/?${studio}` } as HTMLAnchorElement;
  class ClickTarget {
    closest(selector: string) {
      return selector === 'a[href]' ? { href: `https://cairn.example/writing/article/?from=games&${studio}` } : null;
    }
  }
  vi.stubGlobal('Element', ClickTarget);
  origin.pathname = '/games/';
  page.referrer = games.href;
  const click = new Event('click');
  Object.defineProperty(click, 'target', { value: new ClickTarget() });

  rememberGameReturnPosition(click as MouseEvent);
  requestReturnPosition(event, games);
  await restoreReturnPosition();

  expect(scroll).toHaveBeenCalledExactlyOnceWith({ top: 413, behavior: 'instant' });
});

it('切换语言后返回当前语言频道顶部', async () => {
  rememberReturnPosition(event, 'essay');
  page.referrer = 'https://cairn.example/writing/article/';
  requestReturnPosition(event, { href: 'https://cairn.example/en/writing/' } as HTMLAnchorElement);
  origin.pathname = '/en/writing/';
  await restoreReturnPosition();
  expect(scroll).not.toHaveBeenCalled();
});
