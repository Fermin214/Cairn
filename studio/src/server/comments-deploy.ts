import { spawnSync } from 'node:child_process';
import { randomUUID, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { repositoryRoot } from '@cairn/shared/node';
import { latestMtime } from '@cairn/site/engine';
import { migrations, schemaVersion } from '@cairn/comments-worker/schema';
import type { Provider, RuntimeConfig } from '@cairn/comments-worker/types';
import type { LocalSettings, PublicationReceipt, PublishTarget } from '../contracts.ts';
import { commentsSettingsSchema } from '../contracts.ts';
import type { Site } from '@cairn/shared';
import type { CloudflareClient, WorkerModule } from './cloudflare.ts';
import { StudioError, withEditLock } from './fs-utils.ts';
import { readSettings, saveSettings } from './local-settings.ts';
import type { ContentStore } from './store.ts';

export function commentsWorker() {
  const root = join(repositoryRoot, 'packages', 'comments-worker');
  const file = join(root, 'dist', 'comments-worker.js');
  if (latestMtime(file) < Math.max(latestMtime(join(root, 'src')), latestMtime(join(root, 'build.ts')))) {
    const result = spawnSync(process.execPath, [join(root, 'build.ts')], { cwd: root, stdio: 'pipe' });
    if (result.status !== 0) throw new StudioError(500, '评论 Worker 编译失败');
  }
  return readFileSync(file, 'utf8');
}

async function databaseMeta(cloud: CloudflareClient, target: PublishTarget, dbId: string) {
  const [tables] = await cloud.d1Query<{ name: string }>(target.accountId, dbId, [{ sql: "SELECT name FROM sqlite_master WHERE type='table' AND name='meta'" }], true);
  if (!tables.results.length) return {};
  const [meta] = await cloud.d1Query<{ key: string; value: string }>(target.accountId, dbId, [{ sql: "SELECT key,value FROM meta WHERE key IN ('site_id','schema_version')" }], true);
  return Object.fromEntries(meta.results.map(row => [row.key, row.value]));
}

export async function verifyCommentsDatabase(cloud: CloudflareClient, target: PublishTarget, receipt?: PublicationReceipt) {
  if (!receipt?.commentsDbId) { await cloud.listDatabases(target.accountId); return; }
  const meta = await databaseMeta(cloud, target, receipt.commentsDbId);
  if (!receipt.commentsSiteId || meta.site_id !== receipt.commentsSiteId) throw new StudioError(409, '评论数据库归属校验失败');
  if (Number(meta.schema_version ?? 0) > schemaVersion) throw new StudioError(409, '评论数据库版本高于当前 Cairn');
  return meta;
}

export async function deployComments(store: ContentStore, cloud: CloudflareClient, target: PublishTarget, receipt: PublicationReceipt | undefined,
  site: Site, settings: LocalSettings, url: string, source: string) {
  const { accountId, worker } = target;
  const local = await withEditLock(store.root, () => {
    const current = readSettings(store.root);
    const commentsSiteId = current.commentsSiteId ?? receipt?.commentsSiteId ?? randomUUID();
    const sessionSecret = current.comments?.sessionSecret ?? randomBytes(32).toString('hex');
    saveSettings(store.root, { ...current, commentsSiteId, comments: commentsSettingsSchema.parse({ ...current.comments, sessionSecret }) });
    return { commentsSiteId, sessionSecret };
  });
  const siteId = local.commentsSiteId;
  let dbId = receipt?.commentsDbId, version = 0;
  if (dbId) {
    if (receipt?.commentsSiteId !== siteId) throw new StudioError(409, '评论数据库归属校验失败');
    const meta = await verifyCommentsDatabase(cloud, target, receipt);
    version = Number(meta?.schema_version ?? 0);
  } else {
    for (const name of [`cairn-comments-${worker}`, `cairn-comments-${worker}-${siteId.slice(0, 6)}`]) {
      const existing = (await cloud.listDatabases(accountId, name)).find(db => db.name === name);
      if (existing) {
        const meta = await databaseMeta(cloud, target, existing.uuid);
        if (meta.site_id !== siteId) continue;
        dbId = existing.uuid; version = Number(meta.schema_version ?? 0);
        break;
      }
      try {
        dbId = (await cloud.createDatabase(accountId, name)).uuid;
      } catch (error) {
        if (error instanceof StudioError && [401, 403].includes(error.statusCode)) throw error;
        const found = (await cloud.listDatabases(accountId, name)).find(db => db.name === name);
        if (found && (await databaseMeta(cloud, target, found.uuid)).site_id === siteId) {
          dbId = found.uuid;
          version = Number((await databaseMeta(cloud, target, found.uuid)).schema_version ?? 0);
          break;
        }
        else if (found) continue;
        else throw error;
      }
      if (dbId) {
        await cloud.d1Query(accountId, dbId, [
          { sql: migrations[0][0] }, { sql: "INSERT INTO meta (key,value) VALUES ('site_id',?)", params: [siteId] },
        ]);
        break;
      }
    }
    if (!dbId) throw new StudioError(409, '评论数据库名称已被其他站点占用');
  }
  if (!Number.isInteger(version) || version < 0 || version > schemaVersion) throw new StudioError(409, '评论数据库版本不受支持');
  for (let i = version; i < schemaVersion; i++) {
    await cloud.d1Query(accountId, dbId, [
      ...migrations[i].map(sql => ({ sql })),
      { sql: "INSERT INTO meta (key,value) VALUES ('schema_version',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", params: [String(i + 1)] },
    ]);
  }
  const c = settings.comments;
  const providers: Provider[] = [];
  if (c?.googleClientId && c.googleSecret) providers.push('google');
  if (c?.githubClientId && c.githubSecret) providers.push('github');
  if (c?.steamApiKey) providers.push('steam');
  const config: RuntimeConfig = { allowGuest: site.comments!.allowGuest, moderateGuest: site.comments!.moderateGuest, providers,
    siteName: site.name, siteUrl: url, ownerEmail: c?.ownerEmail, ownerBind: c?.ownerProvider && c.ownerProviderUid ? `${c.ownerProvider}:${c.ownerProviderUid}` : undefined,
    turnstileSiteKey: c?.turnstileSiteKey, resendFrom: c?.resendFrom };
  const bindings: WorkerModule['bindings'] = [
    { name: 'ASSETS', type: 'assets' }, { name: 'COMMENTS_DB', type: 'd1', id: dbId },
    { name: 'COMMENTS_CONFIG', type: 'plain_text', text: JSON.stringify(config) },
  ];
  for (const [name, value] of Object.entries({ SESSION_SECRET: local.sessionSecret, GOOGLE_CLIENT_ID: c?.googleClientId, GOOGLE_CLIENT_SECRET: c?.googleSecret,
    GITHUB_CLIENT_ID: c?.githubClientId, GITHUB_CLIENT_SECRET: c?.githubSecret, STEAM_API_KEY: c?.steamApiKey, TURNSTILE_SECRET_KEY: c?.turnstileSecret, RESEND_API_KEY: c?.resendApiKey })) {
    if (value) bindings.push({ name, type: 'secret_text', text: value });
  }
  return { module: { source, bindings }, fields: { commentsDbId: dbId, commentsSiteId: siteId, commentsEnabled: true, commentsSchemaVersion: schemaVersion } };
}
