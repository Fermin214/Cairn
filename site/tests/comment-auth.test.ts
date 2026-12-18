import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Context, LocalUser } from 'artalk';
import { anonymousCommentAuth, completeCommentOAuth, openCommentOAuth } from '../src/lib/comment-auth.ts';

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

describe('OAuth login completion', () => {
  const profile = { name: 'Platform visitor', email: 'platform@example.com', link: '', is_admin: false };

  function login() {
    const data: LocalUser = { token: '', name: 'Guest', email: 'guest@example.com', link: '', is_admin: false };
    const user = {
      getData: () => data,
      update: (patch: Partial<LocalUser>) => Object.assign(data, patch),
      logout: () => Object.assign(data, { token: '', is_admin: false }),
    };
    const getProfile = vi.fn(async (): Promise<{ data: { is_login: boolean; user?: typeof profile } }> =>
      ({ data: { is_login: true, user: profile } }));
    const checkDataMerge = vi.fn(async () => ({ data: { need_merge: false, user_names: [] as string[] } }));
    const applyDataMerge = vi.fn(async () => ({ data: { user_token: 'merged-token' } }));
    const ctx = {
      getUser: () => user,
      getApi: () => ({ user: { getUser: getProfile }, auth: { checkDataMerge, applyDataMerge } }),
      isDestroyed: () => false,
      $t: (key: string) => key,
    } as unknown as Context;
    return { ctx, data, user, getProfile, checkDataMerge, applyDataMerge };
  }

  afterEach(() => { vi.unstubAllGlobals(); });

  it('restores guest status when the profile request fails or the session is invalid', async () => {
    const { ctx, data, getProfile, checkDataMerge } = login();
    getProfile.mockRejectedValueOnce(new Error('offline'));
    await completeCommentOAuth(ctx, 'token');
    expect(data).toMatchObject({ token: '', name: 'Guest', email: 'guest@example.com' });
    getProfile.mockResolvedValueOnce({ data: { is_login: false } });
    await completeCommentOAuth(ctx, 'token');
    expect(data.token).toBe('');
    expect(checkDataMerge).not.toHaveBeenCalled();
  });

  it('does not write a late profile response after the user logs out', async () => {
    const { ctx, data, user, getProfile, checkDataMerge } = login();
    let respond!: (response: { data: { is_login: boolean; user: typeof profile } }) => void;
    getProfile.mockReturnValueOnce(new Promise(resolve => { respond = resolve; }));
    const pending = completeCommentOAuth(ctx, 'token');
    user.update({ token: '', name: '', email: '', link: '', is_admin: false });
    respond({ data: { is_login: true, user: profile } });
    await pending;
    expect(data).toMatchObject({ token: '', name: '', email: '' });
    expect(checkDataMerge).not.toHaveBeenCalled();
  });

  it('checks the original account merge requirement and only merges after confirmation', async () => {
    const { ctx, data, getProfile, checkDataMerge, applyDataMerge } = login();
    const prompt = vi.fn().mockReturnValue('Guest');
    const confirm = vi.fn().mockReturnValueOnce(false).mockReturnValueOnce(true);
    vi.stubGlobal('window', { prompt, confirm });
    checkDataMerge.mockResolvedValue({ data: { need_merge: true, user_names: ['Guest', profile.name] } });
    await completeCommentOAuth(ctx, 'token');
    expect(data).toMatchObject({ token: 'token', ...profile });
    expect(applyDataMerge).not.toHaveBeenCalled();
    expect(prompt).toHaveBeenCalledWith(expect.stringContaining('Guest'));
    getProfile.mockResolvedValueOnce({ data: { is_login: true, user: profile } });
    getProfile.mockResolvedValueOnce({ data: { is_login: true, user: { ...profile, name: 'Guest' } } });
    await completeCommentOAuth(ctx, 'token');
    expect(applyDataMerge).toHaveBeenCalledExactlyOnceWith({ user_name: 'Guest' });
    expect(data).toMatchObject({ token: 'merged-token', name: 'Guest' });
    expect(checkDataMerge).toHaveBeenCalledTimes(2);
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
