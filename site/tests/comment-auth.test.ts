import { afterEach, describe, expect, it, vi } from 'vitest';
import { anonymousCommentAuth, openCommentOAuth } from '../src/lib/comment-auth.ts';

const github = { name: 'github', label: 'GitHub', path: '/auth/github' };
const other = { name: 'other', label: 'Other', path: 'https://auth.example/login', icon: 'ignored' };

describe('anonymous comment auth', () => {
  it('uses the server’s available OAuth providers only when guest comments are enabled', () => {
    const providers = [github, other, null, { name: 'empty', label: 'Empty', path: '' },
      { name: 'skip', label: 'Skip', path: '/skip' }, { name: 'email', label: 'Email', path: '/email' }];
    const data = { anonymous: true, providers, callback_origin: 'https://callback.example' };
    expect(anonymousCommentAuth(data)).toEqual({ providers: [github, other], callback_origin: data.callback_origin });
    expect(anonymousCommentAuth({ ...data, anonymous: false })).toBeUndefined();
    expect(anonymousCommentAuth({ providers })).toBeUndefined();
    expect(anonymousCommentAuth({ ...data, providers: providers.slice(2) })).toBeUndefined();
    expect(anonymousCommentAuth(undefined)).toBeUndefined();
  });
});

describe('OAuth popup', () => {
  function browser() {
    vi.useFakeTimers();
    const popup = { closed: false, postMessage: vi.fn(), close: vi.fn() };
    const win = {
      location: { href: 'https://site.example/article' },
      screenX: 0, screenY: 0, outerWidth: 1440, outerHeight: 900,
      open: vi.fn<() => typeof popup | null>().mockReturnValue(popup),
      addEventListener: vi.fn(), removeEventListener: vi.fn(),
      setInterval, clearInterval,
    };
    vi.stubGlobal('window', win);
    return { popup, win };
  }

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('uses the callback origin and accepts only the matching popup and nonempty token', () => {
    const { popup, win } = browser();
    const onToken = vi.fn();
    openCommentOAuth('https://comments.example', github, 'https://callback.example/path', onToken);
    expect(win.open).toHaveBeenCalledWith('https://comments.example/auth/github', '_blank', expect.any(String));
    vi.advanceTimersByTime(1000);
    expect(popup.postMessage).toHaveBeenCalledWith({ type: 'ATK_LOGIN' }, 'https://callback.example');
    const receive = win.addEventListener.mock.calls[0][1];
    const callback = { source: popup, origin: 'https://callback.example', data: { type: 'ATK_AUTH_CALLBACK', payload: 'token' } };
    receive({ ...callback, source: {} });
    receive({ ...callback, origin: 'https://wrong.example' });
    receive({ ...callback, data: { ...callback.data, type: 'other' } });
    receive({ ...callback, data: { ...callback.data, payload: '' } });
    receive({ ...callback, data: { ...callback.data, payload: 1 } });
    expect(onToken).not.toHaveBeenCalled();
    receive(callback);
    expect(onToken).toHaveBeenCalledOnce();
    expect(onToken).toHaveBeenCalledWith('token');
    expect(popup.close).toHaveBeenCalledOnce();
    expect(win.removeEventListener).toHaveBeenCalledWith('message', receive);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('cleans up a closed or cancelled popup and ignores blocked popups', () => {
    const { popup, win } = browser();
    const onToken = vi.fn();
    openCommentOAuth('https://comments.example', other, undefined, onToken);
    expect(win.open).toHaveBeenCalledWith(other.path, '_blank', expect.any(String));
    vi.advanceTimersByTime(1000);
    expect(popup.postMessage).toHaveBeenCalledWith({ type: 'ATK_LOGIN' }, 'https://auth.example');
    popup.closed = true;
    vi.advanceTimersByTime(1000);
    expect(win.removeEventListener).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
    popup.closed = false;
    const cancel = openCommentOAuth('https://comments.example', github, undefined, onToken);
    cancel!();
    expect(popup.close).toHaveBeenCalledOnce();
    expect(win.removeEventListener).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
    win.open.mockReturnValue(null);
    expect(openCommentOAuth('https://comments.example', github, undefined, onToken)).toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);
    expect(win.addEventListener).toHaveBeenCalledTimes(2);
    expect(onToken).not.toHaveBeenCalled();
  });
});
