import { auth } from './auth.ts';
import { guestAvatar } from './avatar.ts';
import { hash } from './crypto.ts';
import { avatarURL, configFor, cookie, cookieValue, isOwner, sessionCookie } from './env.ts';
import type { Env, User } from './env.ts';
import { deleteThread, visibleComment } from './schema.ts';
import type { Comment, Provider, RuntimeConfig, Viewer } from './types.ts';

const api = '/api/comments';
class Failure extends Error {
  status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}
const json = (value: unknown, status = 200, headers?: HeadersInit) => Response.json(value, { status, headers: { 'Cache-Control': 'private, no-store', ...headers } });
const fail = (status: number, message: string): never => { throw new Failure(status, message); };
const string = (value: unknown, max: number, required = true) => {
  if (typeof value !== 'string' || value.trim().length > max || required && !value.trim()) fail(400, 'Invalid input');
  return (value as string).trim();
};
interface Row {
  id: string; thread_id: string; page_key: string; parent_id: string | null; reply_to_id: string | null; reply_to_name: string | null;
  user_id: string; author_name: string; is_owner: number; body: string; status: string; created_at: number; avatar_etag?: string;
}
const publicComment = (row: Row, viewer: Viewer | null): Comment => ({
  id: row.id, name: row.author_name, avatar: avatarURL({ id: row.user_id, avatar_etag: row.avatar_etag }),
  body: row.body, createdAt: row.created_at, parentId: row.parent_id ?? undefined, replyToName: row.reply_to_name ?? undefined,
  isOwner: !!row.is_owner, canDelete: !!viewer && (viewer.isOwner || viewer.id === row.user_id),
});
async function viewerFor(env: Env, config: RuntimeConfig, user: User): Promise<Viewer> {
  return { id: user.id, name: user.display_name, avatar: avatarURL(user), isOwner: await isOwner(env, config, user),
    notifyEmail: env.RESEND_API_KEY && user.provider !== 'steam' ? user.email ?? undefined : undefined };
}
function originCheck(request: Request) {
  const origin = request.headers.get('Origin') ?? request.headers.get('Referer');
  try { if (origin && new URL(origin).origin === new URL(request.url).origin) return; } catch {}
  fail(403, 'Invalid origin');
}
function thread(value: unknown) {
  const id = string(value, 180);
  if (!/^(article:[\p{L}\p{N}_-]+|page:about)$/u.test(id)) fail(400, 'Invalid thread');
  return id;
}
async function rate(env: Env, ip: string) {
  const now = Date.now(), window = Math.floor(now / 600000);
  const result = await env.COMMENTS_DB.batch([
    env.COMMENTS_DB.prepare('DELETE FROM rate_limits WHERE expires_at<=?').bind(now),
    env.COMMENTS_DB.prepare('INSERT INTO rate_limits VALUES (?,1,?) ON CONFLICT(bucket) DO UPDATE SET count=count+1 RETURNING count')
      .bind(`${ip}:${window}`, (window + 1) * 600000),
  ]);
  if (Number((result[1].results[0] as { count: number }).count) > 15) fail(429, 'Too many requests');
}
async function verifyTurnstile(env: Env, request: Request, token: unknown) {
  if (!env.TURNSTILE_SECRET_KEY) return;
  const response = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
    method: 'POST', body: new URLSearchParams({ secret: env.TURNSTILE_SECRET_KEY, response: string(token, 2048),
      remoteip: request.headers.get('CF-Connecting-IP') ?? '' }), signal: AbortSignal.timeout(5000),
  });
  const result = await response.json<{ success: boolean; hostname: string; action: string }>();
  if (!result.success || result.hostname !== new URL(request.url).hostname || result.action !== 'comment') fail(400, 'Verification failed');
}
async function notify(env: Env, config: RuntimeConfig, id: string) {
  if (!env.RESEND_API_KEY || !config.resendFrom) return;
  const db = env.COMMENTS_DB;
  const row = await db.prepare(`SELECT c.*, u.email AS author_email, target.email AS target_email FROM comments c
    JOIN users u ON u.id=c.user_id LEFT JOIN comments p ON p.id=c.reply_to_id LEFT JOIN users target ON target.id=p.user_id
    WHERE c.id=? AND ${visibleComment}`).bind(id).first<Row & { author_email?: string; target_email?: string }>();
  if (!row) return;
  const to = row.reply_to_id ? row.target_email : config.ownerEmail;
  if (!to || to.toLowerCase() === row.author_email?.toLowerCase() || row.is_owner && !row.reply_to_id) return;
  const claimed = await db.prepare("UPDATE comments SET notified=1 WHERE id=? AND status='approved' AND notified=0 RETURNING id").bind(id).first();
  if (!claimed) return;
  await fetch('https://api.resend.com/emails', { method: 'POST', headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, 'Content-Type': 'application/json', 'Idempotency-Key': `comment-${id}` },
    body: JSON.stringify({ from: config.resendFrom, to: [to], subject: config.siteName + ' · 评论 / Comment',
      text: `${row.author_name}\n\n${row.body}\n\n${new URL(row.page_key, config.siteUrl).href}#comments` }), signal: AbortSignal.timeout(10000) });
}

async function handle(request: Request, env: Env, ctx: ExecutionContext) {
  const url = new URL(request.url), path = url.pathname.slice(api.length), db = env.COMMENTS_DB, config = configFor(env);
  const method = request.method;
  if (method === 'GET' && /^\/auth\/(google|github|steam)(\/callback)?$/.test(path)) {
    const [, provider, callback] = path.match(/^\/auth\/(google|github|steam)(\/callback)?$/)!;
    return auth(request, env, config, provider as Provider, !!callback);
  }
  if (method === 'GET' && path.startsWith('/avatar/')) {
    const user = await db.prepare('SELECT avatar_blob,avatar_mime,avatar_etag FROM users WHERE id=?').bind(path.slice(8))
      .first<{ avatar_blob: number[] | ArrayBuffer; avatar_mime: string; avatar_etag: string }>();
    if (!user?.avatar_blob) return json({ message: 'Not found' }, 404);
    const etag = '"' + user.avatar_etag + '"';
    const headers = { 'Content-Type': user.avatar_mime, 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'; sandbox",
      'Cache-Control': 'public, max-age=604800, immutable', ETag: etag };
    if (request.headers.get('If-None-Match') === etag) return new Response(null, { status: 304, headers });
    const bytes = Array.isArray(user.avatar_blob) ? new Uint8Array(user.avatar_blob) : new Uint8Array(user.avatar_blob);
    return new Response(bytes, { headers });
  }
  if (method !== 'GET') originCheck(request);
  const token = cookie(request, sessionCookie), tokenHash = token ? await hash(token) : undefined;
  const user = tokenHash ? await db.prepare('SELECT u.* FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token_hash=? AND s.expires_at>?')
    .bind(tokenHash, Date.now()).first<User>() : null;
  const active = user && config.providers.includes(user.provider as Provider) ? user : null;
  const viewer = active ? await viewerFor(env, config, active) : null;
  if (method === 'POST' && path === '/logout') {
    if (tokenHash) await db.prepare('DELETE FROM sessions WHERE token_hash=?').bind(tokenHash).run();
    return json({ ok: true }, 200, { 'Set-Cookie': cookieValue(sessionCookie, '', api, 0) });
  }
  if (method === 'GET' && !path) {
    const id = thread(url.searchParams.get('thread'));
    const limit = Math.max(1, Math.min(100, Number(url.searchParams.get('limit')) || 30));
    const cursor = url.searchParams.get('cursor');
    const [time, last] = cursor?.split('_') ?? [];
    const roots = (await db.prepare(`SELECT c.*,u.avatar_etag FROM comments c JOIN users u ON u.id=c.user_id
      WHERE c.thread_id=? AND c.parent_id IS NULL AND c.status='approved' AND (c.created_at>? OR (c.created_at=? AND c.id>?))
      ORDER BY c.created_at,c.id LIMIT ?`).bind(id, Number(time) || 0, Number(time) || 0, last ?? '', Math.floor(limit) + 1).all<Row>()).results;
    const more = roots.length > limit;
    if (more) roots.pop();
    const comments: Row[] = [];
    if (roots.length) {
      const replies = (await db.prepare(`SELECT c.*,u.avatar_etag FROM comments c JOIN users u ON u.id=c.user_id
        WHERE c.parent_id IN (${roots.map(() => '?').join(',')}) AND ${visibleComment} ORDER BY c.created_at,c.id`)
        .bind(...roots.map(root => root.id)).all<Row>()).results;
      for (const root of roots) comments.push(root, ...replies.filter(reply => reply.parent_id === root.id));
    }
    const total = await db.prepare(`SELECT count(*) AS total FROM comments c WHERE thread_id=? AND ${visibleComment}`).bind(id).first<number>('total');
    const { allowGuest, moderateGuest, providers, turnstileSiteKey } = config;
    const end = roots.at(-1);
    return json({ config: { allowGuest, moderateGuest, providers, turnstileSiteKey }, viewer, comments: comments.map(row => publicComment(row, viewer)),
      total, nextCursor: more && end ? `${end.created_at}_${end.id}` : null });
  }
  if (method === 'PATCH' && path === '/me') {
    if (!active) return json({ message: 'Sign in required' }, 401);
    const body = await request.json<{ name?: unknown }>();
    const name = string(body.name, 40);
    await db.prepare('UPDATE users SET display_name=?,custom_name=1,updated_at=? WHERE id=?').bind(name, Date.now(), active.id).run();
    return json({ viewer: await viewerFor(env, config, { ...active, display_name: name }) });
  }
  if (method === 'DELETE' && /^\/[^/]+$/.test(path)) {
    if (!viewer) return json({ message: 'Sign in required' }, 401);
    const id = path.slice(1), row = await db.prepare('SELECT user_id FROM comments WHERE id=?').bind(id).first<{ user_id: string }>();
    if (!row || (!viewer.isOwner && row.user_id !== viewer.id)) return json({ message: 'Forbidden' }, 403);
    await db.batch([db.prepare(deleteThread).bind(id, id)]);
    return json({ ok: true });
  }
  if (method === 'POST' && !path) {
    if (user && !active) return json({ message: 'Sign in again' }, 401);
    if (!active && !config.allowGuest) return json({ message: 'Sign in required' }, 401);
    const input = await request.json<Record<string, unknown>>();
    const body = string(input.body, 4000), nonce = input.clientNonce == null ? null : string(input.clientNonce, 128);
    const ip = await hash(env.SESSION_SECRET + ':' + (request.headers.get('CF-Connecting-IP') ?? 'unknown'));
    const now = Date.now();
    let author = active;
    let email: string | null = null;
    let guestUid: string | undefined;
    if (!author) {
      const name = string(input.name, 40);
      email = input.email ? string(input.email, 254).toLowerCase() : null;
      if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) fail(400, 'Invalid email');
      const uid = guestUid = 'guest:' + await hash(env.SESSION_SECRET + ':' + (email || ip + ':' + name));
      author = await db.prepare('SELECT * FROM users WHERE provider=? AND provider_uid=?').bind('guest', uid).first<User>();
    }
    if (nonce && author) {
      const existing = await db.prepare('SELECT c.*,u.avatar_etag FROM comments c JOIN users u ON u.id=c.user_id WHERE c.user_id=? AND c.client_nonce=?')
        .bind(author.id, nonce).first<Row>();
      if (existing) return json({ comment: publicComment(existing, viewer), status: existing.status });
    }
    await rate(env, ip);
    if (!active) await verifyTurnstile(env, request, input.turnstileToken);
    if (!author) author = await db.prepare(`INSERT INTO users (id,provider,provider_uid,display_name,email,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?) ON CONFLICT(provider,provider_uid) DO UPDATE SET updated_at=excluded.updated_at RETURNING *`)
      .bind(crypto.randomUUID(), 'guest', guestUid!, string(input.name, 40), email, now, now).first<User>();
    if (!author) return json({ message: 'Unable to post' }, 500);
    let threadId = thread(input.threadId), pageKey = string(input.pageKey, 512);
    if (!/^\/(?:en\/)?(?:about\/|writing\/[\p{L}\p{N}_-]+\/)$/u.test(pageKey)) fail(400, 'Invalid page');
    let rootId: string | null = null, replyId: string | null = null, replyName: string | null = null;
    if (input.replyToId) {
      const target = await db.prepare(`SELECT c.* FROM comments c WHERE id=? AND ${visibleComment}`).bind(string(input.replyToId, 80)).first<Row>();
      if (!target) return json({ message: 'Comment unavailable' }, 409);
      threadId = target.thread_id; pageKey = target.page_key; rootId = target.parent_id ?? target.id; replyId = target.id; replyName = target.author_name;
    }
    const status = active || !config.moderateGuest ? 'approved' : 'pending';
    const id = crypto.randomUUID(), name = active ? author.display_name : string(input.name, 40);
    const row = await db.prepare(`INSERT INTO comments (id,thread_id,page_key,parent_id,reply_to_id,reply_to_name,user_id,author_name,is_owner,body,status,client_nonce,ip_hash,created_at)
      SELECT ?,?,?,?,?,?,?,?,?,?,?,?,?,? WHERE ? IS NULL OR EXISTS (SELECT 1 FROM comments c WHERE c.id=? AND ${visibleComment})
      ON CONFLICT(user_id,client_nonce) WHERE client_nonce IS NOT NULL DO NOTHING RETURNING *`)
      .bind(id, threadId, pageKey, rootId, replyId, replyName, author.id, name, viewer?.isOwner ? 1 : 0, body, status, nonce, ip, now, replyId, replyId).first<Row>();
    if (!row) {
      const existing = nonce && await db.prepare('SELECT * FROM comments WHERE user_id=? AND client_nonce=?').bind(author.id, nonce).first<Row>();
      if (existing) return json({ comment: publicComment(existing, viewer), status: existing.status });
      return json({ message: 'Comment unavailable' }, 409);
    }
    if (!active && email && !author.avatar_etag) ctx.waitUntil(guestAvatar(env, author.id, email));
    if (status === 'approved') ctx.waitUntil(notify(env, config, id).catch(() => {}));
    return json({ comment: publicComment(row, viewer), status }, 201);
  }
  return json({ message: 'Not found' }, 404);
}
export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext) {
    const path = new URL(request.url).pathname;
    if (path !== api && !path.startsWith(api + '/')) return env.ASSETS.fetch(request);
    try { return await handle(request, env, ctx); }
    catch (error) { return json({ message: error instanceof Failure ? error.message : 'Comments unavailable' }, error instanceof Failure ? error.status : 500); }
  },
};
