import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Miniflare, convertV4MiniflareOptions, Response as MFResponse } from 'miniflare';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migrations } from '../src/schema.ts';
import { commentPathsAsset } from '../src/notification.ts';
import { md5 } from '../src/crypto.ts';
import type { RuntimeConfig } from '../src/types.ts';

const root = fileURLToPath(new URL('..', import.meta.url));
const assets = mkdtempSync(join(tmpdir(), 'cairn-comments-assets-'));
const origin = 'https://example.test';
const api = origin + '/api/comments';
const png = new Uint8Array([137,80,78,71,13,10,26,10,0,0,0,0]);
const config: RuntimeConfig = { siteName: 'Cairn', siteUrl: origin, allowGuest: true, moderateGuest: true,
  providers: ['google','github','steam'], ownerEmail: 'owner@example.test', resendFrom: 'sender@example.test', turnstileSiteKey: 'site-key' };
let mf: Miniflare;
let avatarMode = 'png';
const outbound: string[] = [];
const emails: { text: string; key: string | null }[] = [];
let mailStatus = 200;
const steamId = '76561198000000001';
const providers = {
  google: { uid: 'google-id', name: 'Google name' },
  github: { uid: '12345', name: 'GitHub name' },
  steam: { uid: steamId, name: 'Steam name' },
};
beforeAll(async () => {
  execFileSync(process.execPath, [join(root, 'build.ts')]);
  writeFileSync(join(assets, 'index.html'), 'static asset');
  writeFileSync(join(assets, '404.html'), 'static missing');
  writeFileSync(join(assets, commentPathsAsset.slice(1)), JSON.stringify({ 'page:about': '/about/', 'article:post': '/writing/renamed/' }));
  mf = new Miniflare(convertV4MiniflareOptions({
    name: 'comments-test', modules: true, scriptPath: join(root, 'dist', 'comments-worker.js'), compatibilityDate: '2026-12-10',
    assets: { directory: assets, binding: 'ASSETS', routerConfig: { has_user_worker: true }, run_worker_first: ['/api/comments', '/api/comments/*'],
      assetConfig: { html_handling: 'force-trailing-slash', not_found_handling: '404-page' } },
    d1Databases: { COMMENTS_DB: 'comments-test' },
    bindings: { COMMENTS_CONFIG: JSON.stringify(config), SESSION_SECRET: 'session-sentinel', GOOGLE_CLIENT_ID: 'google-id',
      GOOGLE_CLIENT_SECRET: 'google-sentinel', GITHUB_CLIENT_ID: 'github-id', GITHUB_CLIENT_SECRET: 'github-sentinel',
      STEAM_API_KEY: 'steam-sentinel', TURNSTILE_SECRET_KEY: 'turnstile-sentinel', RESEND_API_KEY: 'resend-sentinel' },
    outboundService: async request => {
      const url = new URL(request.url); outbound.push(url.href);
      switch (url.hostname) {
        case 'oauth2.googleapis.com':
        case 'github.com': {
          const body = new URLSearchParams(await request.text());
          expect(body.get('code_verifier')).toMatch(/^[a-f0-9]{64}$/);
          expect(body.get('code')).toBe('fixture');
          expect(request.headers.get('accept')).toBe('application/json');
          return MFResponse.json({ access_token: 'token' });
        }
        case 'openidconnect.googleapis.com':
          return MFResponse.json({ sub: providers.google.uid, name: providers.google.name, email: config.ownerEmail, email_verified: true,
            picture: 'https://lh3.googleusercontent.com/avatar' });
        case 'api.github.com':
          expect(request.headers.get('user-agent')).toBe('Cairn-Comments');
          return MFResponse.json(url.pathname === '/user' ? { id: 12345, name: providers.github.name, login: 'github-login', avatar_url: 'https://avatars.githubusercontent.com/avatar' }
            : [{ email: 'github@example.test', primary: true, verified: true }]);
        case 'steamcommunity.com':
          expect(new URLSearchParams(await request.text()).get('openid.mode')).toBe('check_authentication');
          return new MFResponse('ns:http://specs.openid.net/auth/2.0\nis_valid:true\n');
        case 'api.steampowered.com':
          expect(url.searchParams.get('steamids')).toBe(steamId);
          return MFResponse.json({ response: { players: [{ steamid: steamId, personaname: providers.steam.name, avatarmedium: 'https://avatars.steamstatic.com/avatar' }] } });
        case 'challenges.cloudflare.com': {
          const fields = new URLSearchParams(await request.text());
          return MFResponse.json({ success: fields.get('response') === 'valid', hostname: 'example.test', action: 'comment' });
        }
        case 'api.resend.com':
          emails.push({ ...await request.json<{ text: string }>(), key: request.headers.get('Idempotency-Key') });
          return MFResponse.json({ id: 'sent' }, { status: mailStatus });
        case 'weavatar.com':
          expect(url.pathname).toMatch(/^\/avatar\/[a-f0-9]{32}$/);
          expect(url.searchParams.get('d')).toBe('404');
          return new MFResponse(png, { headers: { 'Content-Type': 'image/png' } });
        case 'lh3.googleusercontent.com':
        case 'avatars.githubusercontent.com':
        case 'avatars.steamstatic.com':
          if (avatarMode === 'redirect') return new MFResponse(null, { status: 302, headers: { Location: 'https://unexpected.example/avatar' } });
          if (avatarMode === 'svg') return new MFResponse('<svg/>', { headers: { 'Content-Type': 'image/svg+xml' } });
          if (avatarMode === 'large') return new MFResponse(new Uint8Array(65537), { headers: { 'Content-Type': 'image/png' } });
          return new MFResponse(png, { headers: { 'Content-Type': 'image/png' } });
        default: throw new Error('Unexpected outbound host ' + url.hostname);
      }
    },
  }));
  const db = await mf.getD1Database('COMMENTS_DB');
  for (const migration of migrations) await db.batch(migration.map(sql => db.prepare(sql)));
}, 30000);
afterAll(async () => { await mf?.dispose(); rmSync(assets, { recursive: true, force: true }); });

function request(path = '', method = 'GET', body?: unknown, cookie?: string, headers: Record<string, string> = {}) {
  return mf.dispatchFetch(api + path, { method, redirect: 'manual', headers: { Origin: origin, ...(cookie && { Cookie: cookie }),
    ...(body && { 'Content-Type': 'application/json' }), ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
}
const thread = '?thread=page%3Aabout';
const guest = { threadId: 'page:about', pageKey: '/about/', name: 'Guest', email: 'guest@example.test', body: 'Hello', turnstileToken: 'valid', clientNonce: 'guest-1' };
const popupAttempt = '141c8389-96bb-4b83-8ab6-532cc4ebf435';
async function startLogin(provider: keyof typeof providers, returnTo = '/en/about/?from=test', popup = false) {
  const query = new URLSearchParams({ returnTo, ...(popup && { popup: '1', attempt: popupAttempt }) });
  const response = await request('/auth/' + provider + '?' + query);
  expect(response.status).toBe(302);
  const destination = new URL(response.headers.get('location')!);
  const state = provider === 'steam' ? new URL(destination.searchParams.get('openid.return_to')!).searchParams.get('state')! : destination.searchParams.get('state')!;
  const nonce = response.headers.getSetCookie()[0].split(';')[0];
  const callback = new URLSearchParams({ state, code: 'fixture' });
  if (provider === 'steam') {
    const identity = 'https://steamcommunity.com/openid/id/' + steamId;
    const values = { mode: 'id_res', op_endpoint: 'https://steamcommunity.com/openid/login', return_to: api + '/auth/steam/callback?state=' + state,
      claimed_id: identity, identity, response_nonce: 'fixture', assoc_handle: 'fixture',
      signed: 'op_endpoint,claimed_id,identity,return_to,response_nonce,assoc_handle' };
    for (const [key, value] of Object.entries(values)) callback.set('openid.' + key, value);
  } else {
    expect(destination.searchParams.get('code_challenge_method')).toBe('S256');
  }
  return { path: `/auth/${provider}/callback?${callback}`, nonce };
}
async function login(provider: keyof typeof providers) {
  const { path, nonce } = await startLogin(provider);
  const response = await request(path, 'GET', undefined, nonce);
  expect(response.status).toBe(302);
  expect(response.headers.get('location')).toBe(origin + '/en/about/?from=test#comments');
  const cookies = response.headers.getSetCookie();
  expect(cookies).toHaveLength(2);
  const session = cookies.find(value => value.startsWith('cairn_comment_session='))!;
  expect(session).toContain('Path=/api/comments; Max-Age=2592000');
  expect(session).toContain('HttpOnly; Secure; SameSite=Lax');
  expect((await request(path, 'GET', undefined, nonce)).status).toBe(400);
  return session.split(';')[0];
}

describe('worker runtime with assets and D1', () => {
  it('notifies the opener on successful and failed popup callbacks', async () => {
    for (const provider of ['github', 'steam'] as const) {
      const { path, nonce } = await startLogin(provider, '/en/about/?from=test', true);
      const result = await request(path, 'GET', undefined, nonce);
      expect(result.status).toBe(200);
      expect(result.headers.get('cache-control')).toBe('private, no-store');
      expect(result.headers.get('content-type')).toContain('text/html');
      expect(result.headers.getSetCookie().find(value => value.startsWith('cairn_comment_session='))).toContain('HttpOnly');
      const html = await result.text();
      expect(html).toContain('cairn-comment-auth');
      expect(html).toContain('new BroadcastChannel(type)');
      expect(html).toContain('channel.postMessage(result)');
      expect(html).toContain('postMessage({ type, ...result }, location.origin)');
      expect(html).toContain(JSON.stringify({ attempt: popupAttempt, ok: true }));
      expect(html).toContain('window.close()');
      expect(html).toContain(origin + '/en/about/?from=test#comments');
    }
    const { path, nonce } = await startLogin('github', 'https://elsewhere.example/', true);
    const response = await request(path.replace('&code=fixture', ''), 'GET', undefined, nonce);
    expect(response.status).toBe(200);
    expect(response.headers.getSetCookie()).toHaveLength(1);
    const html = await response.text();
    expect(html).toContain(JSON.stringify({ attempt: popupAttempt, ok: false }));
    expect(html).toContain(origin + '/?commentLogin=failed#comments');
    expect(html).not.toContain('elsewhere.example');
  });
  it('allows only same-origin HTTP(S) callback destinations', async () => {
    const blob = 'blob:' + origin + '/</script><script>alert(1)</script>';
    expect(new URL(blob).origin).toBe(origin);
    const { path, nonce } = await startLogin('github', blob, true);
    const popup = await request(path, 'GET', undefined, nonce);
    expect(popup.status).toBe(200);
    const html = await popup.text();
    expect(html).toContain(JSON.stringify(origin + '/#comments'));
    expect(html).not.toContain('blob:');
    expect(html.match(/<\/script>/gi)).toHaveLength(1);

    const direct = await startLogin('github', blob);
    const redirect = await request(direct.path, 'GET', undefined, direct.nonce);
    expect(redirect.headers.get('location')).toBe(origin + '/#comments');
  });
  it('rejects duplicate OpenID fields before contacting Steam', async () => {
    const { path, nonce } = await startLogin('steam');
    const before = outbound.length;
    const response = await request(path + '&openid.mode=id_res', 'GET', undefined, nonce);
    expect(response.headers.get('location')).toBe(origin + '/en/about/?from=test&commentLogin=failed#comments');
    expect(response.headers.getSetCookie().some(value => value.startsWith('cairn_comment_session='))).toBe(false);
    expect(outbound).toHaveLength(before);
  });
  it('serves static assets without invoking the API and routes both API paths', async () => {
    expect(await (await mf.dispatchFetch(origin)).text()).toBe('static asset');
    expect(await (await mf.dispatchFetch(origin + '/missing/')).text()).toBe('static missing');
    const result = await request(thread);
    expect(result.status, await result.clone().text()).toBe(200);
    expect(result.headers.get('cache-control')).toBe('private, no-store');
    expect(await result.json()).toMatchObject({ total: 0, viewer: null });
    expect((await request('/me')).status).toBe(404);
  });
  it('enforces same origin, Turnstile, guest moderation, and concurrent nonce deduplication', async () => {
    expect((await request('', 'POST', guest, undefined, { Origin: 'http://example.test' })).status).toBe(403);
    expect((await request('', 'POST', { ...guest, turnstileToken: 'bad' })).status).toBe(400);
    const responses = await Promise.all([request('', 'POST', guest), request('', 'POST', guest)]);
    const posted = await Promise.all(responses.map(response => response.json() as Promise<{ comment: { id: string }; status: string }>));
    expect(posted[0].status).toBe('pending');
    expect(posted[0].comment.id).toBe(posted[1].comment.id);
    expect(await (await request(thread)).json()).toMatchObject({ total: 0 });
    const db = await mf.getD1Database('COMMENTS_DB');
    expect(await db.prepare('SELECT count(*) AS count FROM comments').first('count')).toBe(1);
    await viWait(async () => expect(await db.prepare('SELECT avatar_etag FROM users WHERE provider=\'guest\'').first('avatar_etag')).toBeTruthy());
    expect(emails).toHaveLength(0);
    expect(outbound.some(url => url.includes(md5(guest.email)))).toBe(true);
    await db.prepare("UPDATE comments SET status='approved'").run();
    const publicResult = await (await request(thread)).text();
    expect(publicResult).not.toContain(guest.email);
    expect(publicResult).not.toContain(md5(guest.email));
    expect(JSON.parse(publicResult).comments[0].avatar).toContain('/api/comments/avatar/');
  });
  it('runs all three sign-in callbacks, persists sessions, preserves a custom nickname, and clears sessions', async () => {
    for (const provider of ['google','github','steam'] as const) {
      const cookie = await login(provider);
      const page = await (await request(thread, 'GET', undefined, cookie)).json() as { viewer: { name: string; avatar: string; isOwner: boolean; notifyEmail?: string } };
      expect(page.viewer.name).toBe(providers[provider].name);
      expect(page.viewer.isOwner).toBe(provider === 'google');
      expect(page.viewer.notifyEmail).toBe(provider === 'steam' ? undefined : provider === 'google' ? config.ownerEmail : 'github@example.test');
      const avatar = await mf.dispatchFetch(origin + page.viewer.avatar);
      expect(avatar.status).toBe(200);
      expect(new Uint8Array(await avatar.arrayBuffer())).toEqual(png);
      expect(avatar.headers.get('x-content-type-options')).toBe('nosniff');
      expect((await mf.dispatchFetch(origin + page.viewer.avatar, { headers: { 'If-None-Match': avatar.headers.get('etag')! } })).status).toBe(304);
      const payload = { threadId: guest.threadId, pageKey: guest.pageKey, body: 'Signed in', clientNonce: 'avatar-' + provider };
      const posted = await request('', 'POST', payload, cookie, { 'CF-Connecting-IP': '192.0.2.1' });
      expect(posted.status).toBe(201);
      const result = await posted.json();
      expect(result).toMatchObject({ comment: { avatar: page.viewer.avatar } });
      const retry = await request('', 'POST', payload, cookie);
      expect(retry.status).toBe(200);
      expect(await retry.json()).toEqual(result);
      if (provider === 'github') {
        expect((await request('/me', 'PATCH', { name: 'Custom' }, cookie)).status).toBe(200);
        const nextCookie = await login(provider);
        expect(await (await request(thread, 'GET', undefined, nextCookie)).json()).toMatchObject({ viewer: { name: 'Custom' } });
      }
      const logout = await request('/logout', 'POST', undefined, cookie);
      expect(logout.headers.get('set-cookie')).toContain('Max-Age=0');
      expect(await (await request(thread, 'GET', undefined, cookie)).json()).toMatchObject({ viewer: null });
    }
  });
  it('rejects unsafe avatar redirects and formats while preserving cached bytes', async () => {
    for (const mode of ['svg', 'large', 'redirect']) {
      avatarMode = mode;
      const cookie = await login('google');
      const result = await (await request(thread, 'GET', undefined, cookie)).json() as { viewer: { avatar: string } };
      expect(new Uint8Array(await (await mf.dispatchFetch(origin + result.viewer.avatar)).arrayBuffer())).toEqual(png);
    }
    avatarMode = 'png';
    expect(outbound.some(url => url.includes('unexpected.example'))).toBe(false);
  });
  it('keeps callback redirects absolute and on the site on success and failure', async () => {
    const target = origin + '//nested/about/?from=test';
    for (const success of [true, false]) {
      const { path, nonce } = await startLogin('github', target);
      const result = await request(success ? path : path.replace('&code=fixture', ''), 'GET', undefined, nonce);
      expect(result.status).toBe(302);
      expect(result.headers.get('location')).toBe(target + (success ? '' : '&commentLogin=failed') + '#comments');
    }
  });
  it('clears invalid sessions on read and allows the guest submission flow', async () => {
    const db = await mf.getD1Database('COMMENTS_DB');
    for (const method of ['GET', 'POST']) {
      const session = await login('steam');
      await db.prepare("UPDATE users SET provider='disabled' WHERE provider='steam'").run();
      try {
        const response = method === 'GET' ? await request(thread, 'GET', undefined, session)
          : await request('', 'POST', { ...guest, clientNonce: 'revoked' }, session);
        expect(response.headers.get('set-cookie')).toContain('Max-Age=0');
        expect(await response.json()).toMatchObject(method === 'GET' ? { viewer: null } : { status: 'pending' });
      } finally { await db.prepare("UPDATE users SET provider='steam' WHERE provider='disabled'").run(); }
    }
    await db.prepare("DELETE FROM comments WHERE client_nonce='revoked'").run();
  });
  it('locks replies to approved roots, paginates, sends one notification and deletes entire threads', async () => {
    const github = await login('github'), owner = await login('google');
    const rootResult = await request('', 'POST', { ...guest, threadId: 'article:post', pageKey: '/writing/post/', clientNonce: 'root' }, github);
    expect(rootResult.status).toBe(201);
    const root = (await rootResult.json() as { comment: { id: string } }).comment.id;
    await viWait(() => expect(emails.some(mail => mail.key === 'comment-' + root)).toBe(true));
    const replyInput = { ...guest, replyToId: root, clientNonce: 'reply' };
    mailStatus = 503;
    const replyResult = await request('', 'POST', replyInput, owner);
    expect(replyResult.status).toBe(201);
    const reply = (await replyResult.json() as { comment: { id: string; parentId: string } }).comment;
    expect(reply.parentId).toBe(root);
    const db = await mf.getD1Database('COMMENTS_DB');
    await viWait(async () => expect(await db.prepare('SELECT notified,notify_attempt FROM comments WHERE id=?').bind(reply.id).first()).toMatchObject({ notified: 0, notify_attempt: -1 }));
    mailStatus = 200;
    expect(await (await request('', 'POST', replyInput, owner)).json()).toMatchObject({ comment: { id: reply.id } });
    await viWait(async () => expect(await db.prepare('SELECT notified FROM comments WHERE id=?').bind(reply.id).first('notified')).toBe(1));
    const deliveries = emails.filter(mail => mail.key === 'comment-' + reply.id);
    expect(deliveries).toHaveLength(2);
    expect(deliveries.every(mail => mail.text.endsWith(origin + '/writing/renamed/#comments'))).toBe(true);
    const again = await request('', 'POST', { ...guest, replyToId: reply.id, clientNonce: 'reply-2' }, github);
    expect((await again.json() as { comment: { parentId: string } }).comment.parentId).toBe(root);
    await request('', 'POST', { ...guest, threadId: 'article:post', pageKey: '/writing/post/', clientNonce: 'root-2' }, github);
    const page = await (await request('?thread=article:post&limit=1', 'GET', undefined, github)).json() as { total: number; nextCursor: string; comments: unknown[] };
    expect(page.total).toBe(4);
    expect(page.comments).toHaveLength(3);
    expect(page.nextCursor).toBeTruthy();
    expect(await (await request('?thread=article:post&cursor=' + page.nextCursor)).json()).toMatchObject({ nextCursor: null });
    await viWait(() => expect(emails.length).toBeGreaterThan(0));
    expect((await request('/' + root, 'DELETE', undefined, github)).status).toBe(200);
    expect(await (await request('?thread=article:post')).json()).toMatchObject({ total: 1 });
    expect((await request('', 'POST', { ...guest, replyToId: reply.id, clientNonce: 'orphan' }, owner)).status).toBe(409);
  });
});
async function viWait(assertion: () => unknown | Promise<unknown>) {
  const end = Date.now() + 3000;
  for (;;) {
    try { await assertion(); return; } catch (error) { if (Date.now() > end) throw error; }
    await new Promise(resolve => setTimeout(resolve, 30));
  }
}
