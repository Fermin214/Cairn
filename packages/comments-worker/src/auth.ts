import { base64url, digest, hash, random } from './crypto.ts';
import { cacheAvatar } from './avatar.ts';
import { cookie, cookieValue, sessionCookie } from './env.ts';
import type { Env, User } from './env.ts';
import type { Provider, RuntimeConfig } from './types.ts';

const authPath = '/api/comments/auth';
const steamEndpoint = 'https://steamcommunity.com/openid/login';
const popupAttempt = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const nonceName = (state: string) => `cairn_oauth_${state.slice(0, 12)}`;
const oauthCookie = (state: string, nonce: string, age: number) => cookieValue(nonceName(state), nonce, authPath, age);
function returnUrl(value: string, origin: string) {
  try {
    const parsed = new URL(value, origin);
    if ((parsed.protocol === 'https:' || parsed.protocol === 'http:') && parsed.origin === origin && !parsed.username && !parsed.password) return parsed;
  } catch {}
  return new URL('/', origin);
}
const redirect = (location: string, cookies: string[]) => {
  const headers = new Headers({ Location: location, 'Cache-Control': 'private, no-store' });
  for (const value of cookies) headers.append('Set-Cookie', value);
  return new Response(null, { status: 302, headers });
};
const endpoint = (url: string, query: Record<string, string>) => `${url}?${new URLSearchParams(query)}`;
const authHeaders = { Accept: 'application/json', 'User-Agent': 'Cairn-Comments' };
async function json<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, { ...init, signal: AbortSignal.timeout(10000), headers: { ...authHeaders, ...init?.headers } });
  if (!response.ok) throw new Error('Authentication failed');
  return response.json<T>();
}
const form = (values: Record<string, string>): RequestInit => ({
  method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(values),
});

export async function auth(request: Request, env: Env, config: RuntimeConfig, provider: Provider, callback: boolean) {
  if (!config.providers.includes(provider)) return new Response('Provider unavailable', { status: 404 });
  const url = new URL(request.url);
  const origin = url.origin;
  const callbackUrl = `${origin}${authPath}/${provider}/callback`;
  const db = env.COMMENTS_DB;
  if (!callback) {
    const state = random(), nonce = random(), verifier = random(), now = Date.now();
    const attempt = url.searchParams.get('attempt') ?? '';
    const prefix = url.searchParams.get('popup') === '1' && popupAttempt.test(attempt) ? 'popup:' + attempt + ':' : '';
    const returnTo = prefix + returnUrl(url.searchParams.get('returnTo') ?? '/', origin).href;
    await db.batch([
      db.prepare('DELETE FROM oauth_states WHERE expires_at<=?').bind(now),
      db.prepare('INSERT INTO oauth_states VALUES (?,?,?,?,?,?)').bind(state, provider, returnTo, await hash(nonce), verifier, now + 600000),
    ]);
    const challenge = base64url(await digest(verifier));
    const common = { redirect_uri: callbackUrl, state, code_challenge: challenge, code_challenge_method: 'S256', response_type: 'code' };
    const destination = provider === 'google'
      ? endpoint('https://accounts.google.com/o/oauth2/v2/auth', { ...common, client_id: env.GOOGLE_CLIENT_ID!, scope: 'openid email profile' })
      : provider === 'github'
        ? endpoint('https://github.com/login/oauth/authorize', { ...common, client_id: env.GITHUB_CLIENT_ID!, scope: 'read:user user:email' })
        : endpoint(steamEndpoint, {
          'openid.ns': 'http://specs.openid.net/auth/2.0', 'openid.mode': 'checkid_setup',
          'openid.return_to': endpoint(callbackUrl, { state }), 'openid.realm': origin,
          'openid.identity': 'http://specs.openid.net/auth/2.0/identifier_select', 'openid.claimed_id': 'http://specs.openid.net/auth/2.0/identifier_select',
        });
    return redirect(destination, [oauthCookie(state, nonce, 600)]);
  }
  const state = url.searchParams.get('state') ?? '';
  const nonce = cookie(request, nonceName(state));
  if (!/^[a-f0-9]{64}$/.test(state) || !nonce) return new Response('Invalid state', { status: 400 });
  const saved = await db.prepare('DELETE FROM oauth_states WHERE state=? AND provider=? AND nonce_hash=? AND expires_at>? RETURNING return_to,code_verifier')
    .bind(state, provider, await hash(nonce), Date.now()).first<{ return_to: string; code_verifier: string }>();
  if (!saved) return new Response('Invalid state', { status: 400 });
  const [, attempt, target] = saved.return_to.match(/^popup:([^:]*):(.*)$/) ?? [];
  const destination = returnUrl(target ?? saved.return_to, origin);
  destination.searchParams.delete('commentLogin');
  destination.hash = 'comments';
  const cookies = [oauthCookie(state, '', 0)];
  let ok = false;
  try {
    let profile: { uid: string; name: string; email?: string; avatar?: string };
    if (provider === 'steam') {
      const values = new URLSearchParams();
      for (const [key, value] of url.searchParams) {
        if (!key.startsWith('openid.')) continue;
        if (values.has(key)) throw new Error('Duplicate OpenID field');
        values.set(key, value);
      }
      const get = (key: string) => values.get('openid.' + key);
      const claimed = get('claimed_id');
      const uid = claimed?.match(/^https:\/\/steamcommunity\.com\/openid\/id\/(\d{17})$/)?.[1];
      const signed = get('signed')?.split(',') ?? [];
      if (!uid || get('mode') !== 'id_res' || get('op_endpoint') !== steamEndpoint || get('identity') !== claimed ||
        get('return_to') !== endpoint(callbackUrl, { state }) ||
        !['op_endpoint', 'claimed_id', 'identity', 'return_to', 'response_nonce', 'assoc_handle'].every(key => signed.includes(key))) {
        throw new Error('Invalid OpenID response');
      }
      values.set('openid.mode', 'check_authentication');
      const checked = await fetch(steamEndpoint, { ...form(Object.fromEntries(values)), signal: AbortSignal.timeout(10000) });
      if (!checked.ok || !(await checked.text()).split(/\r?\n/).includes('is_valid:true')) throw new Error('Invalid OpenID signature');
      const data = await json<{ response: { players: { steamid: string; personaname: string; avatarmedium?: string; avatarfull?: string }[] } }>(
        endpoint('https://api.steampowered.com/ISteamUser/GetPlayerSummaries/v2/', { key: env.STEAM_API_KEY!, steamids: uid }));
      const player = data.response.players.find(player => player.steamid === uid);
      if (!player) throw new Error('Invalid Steam profile');
      profile = { uid, name: player.personaname, avatar: player.avatarmedium || player.avatarfull };
    } else {
      const google = provider === 'google';
      const code = url.searchParams.get('code');
      if (!code) throw new Error('Missing code');
      const tokens = await json<{ access_token?: string }>(google ? 'https://oauth2.googleapis.com/token' : 'https://github.com/login/oauth/access_token',
        form({ code, client_id: (google ? env.GOOGLE_CLIENT_ID : env.GITHUB_CLIENT_ID)!, client_secret: (google ? env.GOOGLE_CLIENT_SECRET : env.GITHUB_CLIENT_SECRET)!,
          redirect_uri: callbackUrl, code_verifier: saved.code_verifier, grant_type: 'authorization_code' }));
      if (!tokens.access_token) throw new Error('Missing token');
      const init = { headers: { Authorization: `Bearer ${tokens.access_token}` } };
      if (google) {
        const user = await json<{ sub: string; name?: string; email?: string; email_verified?: boolean; picture?: string }>('https://openidconnect.googleapis.com/v1/userinfo', init);
        profile = { uid: user.sub, name: user.name || user.email?.split('@')[0] || user.sub,
          email: user.email_verified === true ? user.email : undefined, avatar: user.picture && user.picture.replace(/=s\d+[^/]*$/, '') + '=s96-c' };
      } else {
        const user = await json<{ id: number; name?: string; login: string; avatar_url?: string }>('https://api.github.com/user', init);
        const emails = await json<{ email: string; primary: boolean; verified: boolean }[]>('https://api.github.com/user/emails', init);
        profile = { uid: String(user.id), name: user.name || user.login, email: emails.find(email => email.primary && email.verified)?.email,
          avatar: user.avatar_url && `${user.avatar_url.split('?')[0]}?s=96` };
      }
    }
    if (!profile.uid || !profile.name) throw new Error('Invalid profile');
    const now = Date.now();
    const user = await db.prepare(`INSERT INTO users (id,provider,provider_uid,display_name,email,created_at,updated_at) VALUES (?,?,?,?,?,?,?)
      ON CONFLICT(provider,provider_uid) DO UPDATE SET display_name=CASE WHEN custom_name=1 THEN display_name ELSE excluded.display_name END,
      email=excluded.email, updated_at=excluded.updated_at RETURNING id,provider,provider_uid,display_name,email,avatar_etag`)
      .bind(crypto.randomUUID(), provider, profile.uid, profile.name.slice(0, 40), profile.email?.toLowerCase() ?? null, now, now).first<User>();
    if (!user) throw new Error('User creation failed');
    if (!config.ownerBind && config.ownerEmail && profile.email?.toLowerCase() === config.ownerEmail.toLowerCase()) {
      const email = config.ownerEmail.toLowerCase();
      await db.prepare(`INSERT INTO meta (key,value) VALUES ('owner_identity',?)
        ON CONFLICT(key) DO UPDATE SET value=excluded.value WHERE json_extract(meta.value,'$[0]')<>?`)
        .bind(JSON.stringify([email, `${provider}:${profile.uid}`]), email).run();
    }
    if (profile.avatar) await cacheAvatar(env, user.id, profile.avatar);
    const token = random();
    await db.batch([
      db.prepare('DELETE FROM sessions WHERE expires_at<=?').bind(now),
      db.prepare('INSERT INTO sessions VALUES (?,?,?,?)').bind(await hash(token), user.id, now + 2592000000, now),
    ]);
    cookies.push(cookieValue(sessionCookie, token, '/api/comments', 2592000));
    ok = true;
  } catch {
    destination.searchParams.set('commentLogin', 'failed');
  }
  if (!attempt || !popupAttempt.test(attempt)) return redirect(destination.href, cookies);
  const headers = new Headers({ 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'private, no-store' });
  for (const value of cookies) headers.append('Set-Cookie', value);
  return new Response(
    '<!doctype html><meta charset="utf-8"><title>Cairn</title><script>' +
    'const type = "cairn-comment-auth";' +
    'const result = ' + JSON.stringify({ attempt, ok }) + ';' +
    'try { const channel = new BroadcastChannel(type); channel.postMessage(result); channel.close(); } catch {}' +
    'try { window.opener?.postMessage({ type, ...result }, location.origin); } catch {}' +
    'window.close();' +
    'setTimeout(() => location.replace(' + JSON.stringify(destination.href).replaceAll('<', '\\u003c') + '), 250);' +
    '</script>', { headers });
}
