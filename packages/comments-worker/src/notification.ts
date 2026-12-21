import { visibleComment } from './schema.ts';

type Query = <T = Record<string, unknown>>(sql: string, params: (string | number | null)[], readOnly?: boolean) => Promise<T[]>;

export const commentPathsAsset = '/cairn-comment-paths.json';
const requestTimeout = 10000;
export const notificationRetryWindow = 24 * 60 * 60 * 1000 - requestTimeout;

export async function notifyComment(query: Query, fetcher: typeof fetch, config: {
  apiKey?: string; from?: string; ownerEmail?: string; siteName: string; url: string;
}, id: string, pathFor: (thread: string) => Promise<string | undefined> | string | undefined) {
  if (!config.apiKey) return;
  const [row] = await query<{ body: string; name: string; thread: string; replyToId?: string; authorEmail?: string; targetEmail?: string; isOwner: number }>(
    `SELECT c.body,c.author_name AS name,c.thread_id AS thread,c.reply_to_id AS replyToId,c.is_owner AS isOwner,u.email AS authorEmail,target.email AS targetEmail
    FROM comments c JOIN users u ON u.id=c.user_id LEFT JOIN comments p ON p.id=c.reply_to_id LEFT JOIN users target ON target.id=p.user_id
    WHERE c.id=? AND c.notified=0 AND ${visibleComment}`, [id], true);
  if (!row) return;
  const now = Date.now();
  const [claim] = await query<{ payload: string | null; started: number | null }>(
    'UPDATE comments AS c SET notify_attempt=? WHERE id=? AND notified=0 AND notify_attempt<? AND ' + visibleComment +
    ' RETURNING notify_payload AS payload, notify_started AS started', [now, id, now - 30000]);
  if (!claim) return;
  let payload = claim.payload, started = claim.started;
  let outcome: 'sent' | 'retry' | 'unknown' | 'expired' | undefined;
  try {
    if (started !== null && now - started >= notificationRetryWindow) { outcome = 'expired'; return outcome; }
    if (!payload) {
      const to = row.replyToId ? row.targetEmail : config.ownerEmail;
      if (!config.from || !to || to.toLowerCase() === row.authorEmail?.toLowerCase() || row.isOwner && !row.replyToId) return;
      const path = await pathFor(row.thread);
      if (!path) { outcome = 'retry'; return outcome; }
      payload = JSON.stringify({ from: config.from, to: [to], subject: config.siteName + ' · 评论 / Comment',
        text: row.name + '\n\n' + row.body + '\n\n' + new URL(path, config.url).href + '#comments' });
      started = Date.now();
      const saved = await query('UPDATE comments AS c SET notify_payload=?,notify_started=? WHERE id=? AND notify_attempt=? AND ' +
        visibleComment + ' RETURNING id', [payload, started, id, now]);
      if (!saved.length) return;
    }
    const response = await fetcher('https://api.resend.com/emails', { method: 'POST', signal: AbortSignal.timeout(requestTimeout),
      headers: { Authorization: 'Bearer ' + config.apiKey, 'Content-Type': 'application/json', 'Idempotency-Key': 'comment-' + id },
      body: payload,
    });
    const rejected = response.status >= 400 && response.status < 500 && response.status !== 408 && response.status !== 409;
    outcome = response.ok ? 'sent' : !claim.payload && rejected ? 'retry' : 'unknown';
  } catch { outcome = payload ? 'unknown' : 'retry'; }
  finally {
    const uncertain = outcome === 'unknown' || outcome === 'expired';
    await query('UPDATE comments SET notified=?,notify_attempt=?,notify_payload=?,notify_started=? WHERE id=? AND notify_attempt=?',
      [Number(outcome === 'sent'), outcome && outcome !== 'sent' ? -1 : 0, outcome === 'unknown' ? payload : null, uncertain ? started : null, id, now]);
  }
  return outcome === 'sent' ? undefined : outcome;
}
