import { visibleComment } from './schema.ts';

type Query = <T = Record<string, unknown>>(sql: string, params: (string | number | null)[], readOnly?: boolean) => Promise<T[]>;

export const commentPathsAsset = '/cairn-comment-paths.json';

export async function notifyComment(query: Query, fetcher: typeof fetch, config: {
  apiKey?: string; from?: string; ownerEmail?: string; siteName: string; url: string;
}, id: string, pathFor: (thread: string) => Promise<string | undefined> | string | undefined) {
  if (!config.apiKey || !config.from) return;
  const [row] = await query<{ body: string; name: string; thread: string; replyToId?: string; authorEmail?: string; targetEmail?: string; isOwner: number }>(
    `SELECT c.body,c.author_name AS name,c.thread_id AS thread,c.reply_to_id AS replyToId,c.is_owner AS isOwner,u.email AS authorEmail,target.email AS targetEmail
    FROM comments c JOIN users u ON u.id=c.user_id LEFT JOIN comments p ON p.id=c.reply_to_id LEFT JOIN users target ON target.id=p.user_id
    WHERE c.id=? AND c.notified=0 AND ${visibleComment}`, [id], true);
  if (!row) return;
  const to = row.replyToId ? row.targetEmail : config.ownerEmail;
  if (!to || to.toLowerCase() === row.authorEmail?.toLowerCase() || row.isOwner && !row.replyToId) return;
  const now = Date.now();
  const claimed = await query("UPDATE comments AS c SET notify_attempt=? WHERE id=? AND notified=0 AND notify_attempt<? AND " + visibleComment + " RETURNING id", [now, id, now - 30000]);
  if (!claimed.length) return;
  let sent = false;
  try {
    const path = await pathFor(row.thread);
    if (path) {
      const response = await fetcher('https://api.resend.com/emails', { method: 'POST', signal: AbortSignal.timeout(10000),
        headers: { Authorization: 'Bearer ' + config.apiKey, 'Content-Type': 'application/json', 'Idempotency-Key': 'comment-' + id },
        body: JSON.stringify({ from: config.from, to: [to], subject: config.siteName + ' · 评论 / Comment',
          text: row.name + '\n\n' + row.body + '\n\n' + new URL(path, config.url).href + '#comments' }),
      });
      sent = response.ok;
    }
  } catch {}
  await query('UPDATE comments SET notified=?,notify_attempt=? WHERE id=? AND notify_attempt=?', [Number(sent), sent ? 0 : -1, id, now]);
  return sent ? undefined : 'retry' as const;
}
