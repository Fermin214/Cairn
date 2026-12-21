import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { localize, siteAuthor } from '@cairn/shared';
import { notificationRetryWindow, notifyComment } from '@cairn/comments-worker/notification';
import { deleteThread, schemaVersion } from '@cairn/comments-worker/schema';
import type { ManagedComments } from '../contracts.ts';
import type { CloudflareClient, D1Statement } from './cloudflare.ts';
import { verifyCommentsDatabase } from './comments-deploy.ts';
import { StudioError } from './fs-utils.ts';
import { readSettings } from './local-settings.ts';
import { publicationReceipts } from './receipt.ts';
import type { ContentStore } from './store.ts';

const eligible = "(c.parent_id IS NULL OR EXISTS (SELECT 1 FROM comments root WHERE root.id=c.parent_id AND root.status='approved'))";
export class CommentsManagement {
  constructor(privateStore: ContentStore, client: CloudflareClient, fetcher = fetch) {
    this.store = privateStore;
    this.cloud = client;
    this.fetcher = fetcher;
  }
  private readonly store: ContentStore;
  private readonly cloud: CloudflareClient;
  private readonly fetcher: typeof fetch;

  private async database() {
    const { lastTarget, targets } = publicationReceipts(this.store);
    const receipt = lastTarget && targets[lastTarget];
    if (!receipt || !receipt.commentsDbId || (receipt.commentsSchemaVersion ?? 0) < schemaVersion) throw new StudioError(409, '请先发布站点评论');
    const siteId = readSettings(this.store.root).commentsSiteId;
    if (siteId && receipt.commentsSiteId !== siteId) throw new StudioError(409, '评论数据库归属校验失败');
    await verifyCommentsDatabase(this.cloud, receipt, receipt);
    const query = <T = Record<string, unknown>>(sql: string, params: D1Statement['params'] = [], readOnly = false) =>
      this.cloud.d1Query<T>(receipt.accountId, receipt.commentsDbId!, [{ sql, params }], readOnly).then(results => results[0].results);
    return { receipt, query };
  }

  async summary() {
    try {
      if (!this.store.site().comments?.enabled) return { pending: 0 };
      const { query } = await this.database();
      const [row] = await query<{ count: number }>(`SELECT count(*) AS count FROM comments c WHERE status='pending' AND ${eligible}`, [], true);
      return { pending: row?.count ?? 0 };
    } catch { return { pending: 0 }; }
  }

  async list(input: unknown): Promise<ManagedComments> {
    const { status, cursor } = z.object({ status: z.enum(['all', 'pending']).default('all'), cursor: z.string().optional() }).parse(input);
    const { receipt, query } = await this.database();
    const [time, id] = cursor?.split('_') ?? [];
    const rows = await query<{ id: string; name: string; body: string; threadId: string; pageKey: string; status: string;
      createdAt: number; avatarEtag: string | null; userId: string; isOwner: number; parentId?: string; replyToName?: string; notification: ManagedComments['comments'][number]['notification'] }>(
      `SELECT c.id,c.author_name AS name,c.body,c.thread_id AS threadId,c.page_key AS pageKey,c.status,c.created_at AS createdAt,
      u.avatar_etag AS avatarEtag,c.user_id AS userId,c.is_owner AS isOwner,c.parent_id AS parentId,c.reply_to_name AS replyToName,
      CASE WHEN c.notified=0 AND c.notify_attempt<>0 AND c.notify_attempt<? THEN
        CASE WHEN c.notify_started<=? THEN 'expired' WHEN c.notify_payload IS NOT NULL THEN 'unknown' ELSE 'retry' END END AS notification
      FROM comments c JOIN users u ON u.id=c.user_id WHERE c.status<>'deleted' AND (?='all' OR c.status='pending')
      AND ${eligible} AND (c.created_at<? OR (c.created_at=? AND c.id<?)) ORDER BY c.created_at DESC,c.id DESC LIMIT 31`,
      [Date.now() - 30000, Date.now() - notificationRetryWindow, status, Number(time) || Date.now() + 1, Number(time) || Date.now() + 1, id ?? ''], true);
    const more = rows.length > 30;
    if (more) rows.pop();
    const end = rows.at(-1);
    const articles = new Map(this.store.list('articles').map(entry => ['article:' + (entry.data.commentThread ?? entry.data.slug), entry]));
    return { comments: rows.map(({ avatarEtag, userId, isOwner, notification, ...row }) => {
      const article = articles.get(row.threadId);
      return { ...row, title: row.threadId === 'page:about' ? '关于' : article ? localize(article.data.title, 'zh') : row.pageKey,
        pageKey: receipt.commentPaths?.[row.threadId], isOwner: !!isOwner, notification: notification ?? undefined,
        avatar: avatarEtag ? new URL(`/api/comments/avatar/${userId}?v=${avatarEtag}`, receipt.url).href : undefined };
    }), nextCursor: more && end ? `${end.createdAt}_${end.id}` : null };
  }

  async approve(id: string) {
    const { query, receipt } = await this.database();
    await query(`UPDATE comments AS c SET status='approved' WHERE id=? AND status='pending' AND ${eligible} RETURNING id`, [id]);
    return this.retryNotification(id, { query, receipt });
  }

  async reply(id: string, input: unknown) {
    const { body } = z.object({ body: z.string().trim().min(1).max(4000) }).parse(input);
    const { query, receipt } = await this.database(), now = Date.now(), replyId = randomUUID();
    const site = this.store.site(), name = siteAuthor(site, 'zh'), email = readSettings(this.store.root).comments?.ownerEmail ?? '';
    const [user] = await query<{ id: string }>(`INSERT INTO users (id,provider,provider_uid,display_name,email,created_at,updated_at)
      VALUES (?,'owner','studio',?,?,?,?) ON CONFLICT(provider,provider_uid) DO UPDATE SET display_name=excluded.display_name,email=excluded.email RETURNING id`,
      [randomUUID(), name, email, now, now]);
    const rows = await query<{ id: string }>(`INSERT INTO comments (id,thread_id,page_key,parent_id,reply_to_id,reply_to_name,user_id,author_name,is_owner,body,status,created_at)
      SELECT ?,c.thread_id,c.page_key,coalesce(c.parent_id,c.id),c.id,c.author_name,?,?,1,?,'approved',?
      FROM comments c WHERE c.id=? AND c.status='approved' AND ${eligible} RETURNING id`, [replyId, user.id, name, body, now, id]);
    if (!rows.length) throw new StudioError(409, '请先通过评论审核');
    return this.retryNotification(replyId, { query, receipt });
  }

  async remove(id: string) {
    const { query } = await this.database();
    await query(deleteThread, [id, id]);
    return { ok: true };
  }

  async retryNotification(id: string, database?: Awaited<ReturnType<CommentsManagement['database']>>) {
    const { query, receipt } = database ?? await this.database();
    const c = readSettings(this.store.root).comments;
    const state = await notifyComment(query, this.fetcher, { apiKey: c?.resendApiKey, from: c?.resendFrom,
      ownerEmail: c?.ownerEmail, siteName: this.store.site().name, url: receipt.url }, id, thread => receipt.commentPaths?.[thread]);
    return { ok: true, notification: state };
  }
}
