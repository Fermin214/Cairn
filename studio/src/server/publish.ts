import { randomUUID } from 'node:crypto';
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { PutObjectCommand } from '@aws-sdk/client-s3';
import { localize, markdownSummary } from '@cairn/shared';
import type { Media } from '@cairn/shared';
import { commentPaths, exportSite } from '@cairn/site/engine';
import { lookup } from 'mrmime';
import { z } from 'zod';
import { collections, writingPages } from '@cairn/shared';
import type { Entry, Kind, PendingChange, PublicationPlan, PublicationReceipt, PublishProgress, PublishTarget, PublishVerification } from '../contracts.ts';
import { canonicalJson } from '../home-fields.ts';
import type { CloudflareClient } from './cloudflare.ts';
import { hash, readText, StudioError, withEditLock, withPublishLock } from './fs-utils.ts';
import { r2Configured, readSettings, validateComments } from './local-settings.ts';
import { mediaFile, mediaKey, r2Client, type MediaLibrary } from './media.ts';
import { publishError, recordPublish } from './publish-log.ts';
import { ContentStore } from './store.ts';
import { publishTarget, revisionSchema } from './operation-inputs.ts';
import { validateThemeFile } from './appearance.ts';
import { publicationReceipts, writePublicationReceipts } from './receipt.ts';
import { commentsWorker, deployComments, verifyCommentsDatabase } from './comments-deploy.ts';
import { validationMessage } from './validation.ts';

const pageLabels = { about: '关于页', projects: '项目页', now: '首页近况', site: '站点配置' } as const;
const fileLabels: Record<string, string> = { 'theme.json': '站点外观', 'theme.css': '自定义样式', 'redirects.json': '网址重定向' };
const targetKey = ({ accountId, worker }: PublishTarget) => `${accountId}:${worker}`;
export const publishInput = publishTarget.extend({ expectedDigest: revisionSchema, expectedConfirmation: revisionSchema, confirmOverwrite: z.boolean().default(false) });

export class PublishCheckError extends StudioError {
  readonly plan: PublicationPlan;
  constructor(message: string, plan: PublicationPlan, code = 'publish_changed') {
    super(409, message, code);
    this.plan = plan;
  }
}
export function describeChange(entry: Entry, store?: ContentStore): PendingChange & { kind: Kind } {
  const { kind, key, data } = entry;
  if (kind === 'now' || kind === 'site' || kind === 'about' || kind === 'projects') return { kind, key, label: pageLabels[kind] };
  const label = 'title' in data ? localize(data.title, 'zh') : 'text' in data
    ? markdownSummary(localize(data.text, 'zh')) || (data.images.length
      ? store?.get('media', data.images[0].mediaId)?.data.kind === 'video' ? '视频动态' : '配图动态' : '') : data.file;
  const names = { articles: '未命名文章', gallery: '未命名影集', games: '未命名游戏', notes: '无内容动态', media: key };
  return { kind, key, label: label || names[kind] };
}

function resolveChangeLabel(store: ContentStore, key: string, labels: Map<string, string>, previous?: Record<string, string>) {
  const label = labels.get(key) ?? previous?.[key] ?? fileLabels[key];
  if (label !== undefined) return label;
  const [kind, entryKey] = key.split('/', 2);
  if (!entryKey) return key;
  if (entryKey === 'index' && Object.hasOwn(pageLabels, kind)) return pageLabels[kind as keyof typeof pageLabels];
  const collection = collections.find(candidate => candidate === kind);
  const entry = collection && store.get(collection, entryKey);
  return entry ? describeChange(entry, store).label : entryKey;
}

function changeThumbnail(store: ContentStore, key: string) {
  if (key.startsWith('assets/')) {
    const file = key.slice(7);
    return existsSync(store.path(key)) ? `/api/assets/${encodeURIComponent(file)}?thumb=1` : undefined;
  }
  if (!key.startsWith('media/')) return;
  const id = key.slice(6);
  return store.get('media', id) ? `/api/media/${encodeURIComponent(id)}/file?thumb=1` : undefined;
}

export function validate(store: ContentStore) {
  return store.remember('validate', () => {
    const content = store.publicContent();
    const entries = [store.get('site', 'index')!, store.get('now', 'index')!, ...writingPages.map(kind => store.get(kind, 'index')!),
      ...collections.flatMap(kind => store.list(kind))];
    const publicEntries = new Set(['site/index', ...(content.now.length ? ['now/index'] : []),
      ...writingPages.filter(page => content.sections[page]).map(page => `${page}/index`),
      ...(['articles', 'gallery', 'games', 'notes'] as const).flatMap(kind => content[kind].map(item => `${kind}/${item.id}`))]);
    return { entries, publicEntries };
  });
}

function needsR2Upload(item: Media, digest: string | undefined, r2On: boolean) {
  return r2On && !!digest && (!item.url || !item.objectKey || item.hash !== digest);
}

function publicMediaInput(item: Media, digest: string | undefined, r2Pending: boolean) {
  return { ...item, hash: digest ?? item.hash, r2Pending: r2Pending || undefined };
}

function publicInput(store: ContentStore, freeze = false, receipt?: PublicationReceipt) {
  const content = store.publicContent();
  validateThemeFile(store.root);
  const settings = readSettings(store.root);
  const { r2 } = settings;
  const r2On = r2Configured(r2);
  const r2PendingMediaIds: string[] = [];
  const items: Record<string, string> = {};
  const labels = new Map<string, string>();
  const files = new Map<string, string>();
  const assets = new Map<string, { path: string; digest: string }>();
  const media = new Map<string, { item: Media; digest?: string; revision?: string }>();
  function add(key: string, label: string, value: unknown) {
    items[key] = hash(canonicalJson(value));
    labels.set(key, label);
  }
  function keep(key: string, value: string | undefined) {
    if (freeze && value !== undefined) files.set(key, value);
  }
  const site = store.site();
  validateComments(site, settings);
  const commentsSource = site.comments?.enabled ? commentsWorker() : undefined;
  const commentsInput = commentsSource ? { comments: site.comments, commentsConfigVersion: settings.comments?.commentsConfigVersion ?? 0,
    commentsWorkerDigest: hash(commentsSource), commentsDbId: receipt?.commentsDbId } : undefined;
  if (commentsInput) add('comments', '站点评论', commentsInput);
  const articleIds = new Set(content.articles.map(item => item.id));
  const gameIds = new Set(content.games.map(item => item.id));
  add('site/index', pageLabels.site, site);
  keep('site.json', JSON.stringify(site));
  if (content.now.length) {
    const now = content.now.map(item => ({ ...item, postId: item.postId && articleIds.has(item.postId) ? item.postId : undefined,
      gameId: item.gameId && gameIds.has(item.gameId) ? item.gameId : undefined }));
    add('now/index', pageLabels.now, now);
    keep('now.json', JSON.stringify(now));
  }
  const entries = [
    ...content.articles.map(({ id }) => store.get('articles', id)!), ...content.gallery.map(({ id }) => store.get('gallery', id)!),
    ...content.games.map(({ id }) => store.get('games', id)!), ...content.notes.map(({ id }) => store.get('notes', id)!),
    ...writingPages.filter(kind => content.sections[kind]).map(kind => store.get(kind, 'index')!),
  ];
  for (const entry of entries) {
    const { kind, key, label } = describeChange(entry, store);
    if (entry.kind === 'games') {
      const data = { ...entry.data, postId: entry.data.postId && articleIds.has(entry.data.postId) ? entry.data.postId : undefined };
      add(`${kind}/${key}`, label, { data });
      keep(store.files(kind, key)[0], JSON.stringify(data));
      continue;
    }
    add(`${kind}/${key}`, label, { data: entry.data, body: entry.body });
    for (const file of store.files(kind, key)) keep(file, freeze ? readText(store.path(file)) : undefined);
  }
  for (const [file, label] of Object.entries(fileLabels)) {
    const value = readText(store.path(file));
    if (value === undefined) continue;
    add(file, label, file.endsWith('.json') ? JSON.parse(value) : value);
    keep(file, value);
  }
  const registered = new Set(content.media.map(item => item.file));
  for (const [file, path] of content.assetPaths) {
    if (registered.has(file)) continue;
    const digest = store.mediaHash(file, path)!;
    add(`assets/${file}`, file, digest);
    if (freeze) assets.set(file, { path, digest });
  }
  for (const item of content.media) {
    const path = mediaFile(store, item.file);
    const digest = store.mediaHash(item.file, path);
    const pending = needsR2Upload(item, digest, r2On);
    if (pending) r2PendingMediaIds.push(item.id);
    add(`media/${item.id}`, item.file, publicMediaInput(item, digest, pending));
    if (freeze) {
      media.set(item.id, { item, digest, revision: store.get('media', item.id)?.revision });
      if (digest && (!item.url || pending)) assets.set(item.file, { path, digest });
    }
  }
  store.saveMediaHashes();
  return { site, items, files, assets, media, labels, r2, settings, commentsInput, commentsSource, commentPaths: commentsSource ? commentPaths(content) : undefined,
    r2PendingMediaIds, contentDigest: hash(canonicalJson(items)) };
}

export function planPublish(store: ContentStore, requested?: PublishTarget): PublicationPlan {
  const { targets, lastTarget } = publicationReceipts(store);
  const previous = lastTarget && targets[lastTarget] || undefined;
  const target = requested ?? (previous && { accountId: previous.accountId, worker: previous.worker });
  const key = target && targetKey(target);
  const receipt = key ? targets[key] : undefined;
  const last = receipt && { accountId: receipt.accountId, worker: receipt.worker, url: receipt.url,
    defaultUrl: receipt.defaultUrl, publishedAt: receipt.publishedAt, versionId: receipt.versionId };
  const url = store.site().url;
  const defaultUrl = last?.defaultUrl ? last.url : undefined;
  const base = { target, last, url: url || defaultUrl, defaultUrl: !url };
  try {
    const { items, labels, contentDigest, r2PendingMediaIds } = publicInput(store, false, receipt);
    const before = receipt?.items ?? {};
    const changes = [...new Set([...Object.keys(items), ...Object.keys(before)])].sort()
      .filter(key => items[key] !== before[key]).map(key => ({ key, label: resolveChangeLabel(store, key, labels, receipt?.labels),
        thumbnail: changeThumbnail(store, key),
        action: items[key] === undefined ? 'remove' as const : before[key] === undefined ? 'add' as const : 'update' as const }));
    return { ...base, contentDigest, changes, r2PendingMediaIds, issues: [] };
  } catch (error) {
    return { ...base, contentDigest: '', changes: [], r2PendingMediaIds: [], issues: (validationMessage(error, store.root) ?? (error as Error).message).split('\n') };
  }
}

export function summarizePublishPlan(plan: PublicationPlan) {
  const { changes } = plan;
  const summary = { add: 0, update: 0, remove: 0 };
  for (const { action } of changes) summary[action]++;
  const omitted = Math.max(0, changes.length - 12);
  return { ...plan, summary, omitted, changes: omitted ? [...changes.slice(0, 8), ...changes.slice(-4)] : changes };
}

async function verifyTarget(cloud: CloudflareClient, target: PublishTarget, contentDigest: string, previousVersion?: string, force = false): Promise<PublishVerification> {
  const { accountId, worker } = target;
  try {
    const live = await cloud.inspectWorker(accountId, worker, force);
    const version = live?.version;
    const state = !live ? 'new' : version && version !== 'split' && version === previousVersion ? 'update' : 'replace';
    return { state, version, confirmation: hash(canonicalJson({ accountId, worker, contentDigest, state, live })) };
  } catch (error) {
    const authorize = error instanceof StudioError && [401, 403].includes(error.statusCode);
    return { state: 'unavailable', authorize, message: authorize ? error.message : '暂时无法核实 Cloudflare 目标，请检查网络后重试。' };
  }
}

export async function preparePublish(store: ContentStore, target: PublishTarget, cloud: CloudflareClient): Promise<PublicationPlan> {
  store.recheckSite();
  const plan = planPublish(store, target);
  const verification = verifyTarget(cloud, target, plan.contentDigest, plan.last?.versionId,
    (target as PublishTarget & { force?: boolean }).force);
  const cachedName = cloud.cachedAccountName(target.accountId);
  const accounts = cachedName || !cloud.cacheActive()
    ? undefined
    : cloud.listAccounts().then(items => items.find(item => item.id === target.accountId)?.name).catch(() => undefined);
  let [checked, fetchedName] = await Promise.all([verification, accounts]);
  if (checked.state !== 'unavailable' && store.site().comments?.enabled && !plan.issues.length) {
    try {
      const receipt = publicationReceipts(store).targets[targetKey(target)];
      const siteId = readSettings(store.root).commentsSiteId;
      if (siteId && receipt?.commentsDbId && receipt.commentsSiteId !== siteId) throw new StudioError(409, '评论数据库归属校验失败');
      await verifyCommentsDatabase(cloud, target, receipt);
    }
    catch (error) {
      checked = { state: 'unavailable', authorize: error instanceof StudioError && [401, 403].includes(error.statusCode),
        message: (error as Error).message };
    }
  }
  const accountName = cachedName ?? fetchedName;
  return { ...plan, ...(accountName ? { accountName } : {}), verification: checked };
}

export function checkAssetSizes(dist: string) {
  const files = new Map<string, string>();
  for (const file of readdirSync(dist, { recursive: true, withFileTypes: true })) {
    if (!file.isFile()) continue;
    const path = join(file.parentPath, file.name);
    const name = path.slice(dist.length + 1).replaceAll('\\', '/');
    if (statSync(path).size > 25 * 1024 * 1024) throw new StudioError(400, `文件超过 25 MiB：${name}`);
    files.set(name, path);
  }
  return files;
}

export async function executePublish(library: MediaLibrary, input: z.infer<typeof publishInput>, cloud: CloudflareClient,
  onProgress: (progress: PublishProgress) => void, makeR2 = r2Client, build = exportSite, fetcher = fetch) {
  return withPublishLock(library.store.root, () => deployPublication(library, input, cloud, onProgress, makeR2, build, fetcher));
}

async function deployPublication(library: MediaLibrary, input: z.infer<typeof publishInput>, cloud: CloudflareClient,
  onProgress: (progress: PublishProgress) => void, makeR2: typeof r2Client, build: typeof exportSite, fetcher: typeof fetch) {
  const { store } = library;
  const { accountId, worker, expectedDigest, expectedConfirmation, confirmOverwrite } = input;
  const key = targetKey(input);
  const target = { accountId, worker };
  const receipts = publicationReceipts(store);
  const disk = new ContentStore(store.root);
  let batch: ReturnType<typeof publicInput>;
  try { batch = publicInput(disk, true, receipts.targets[key]); }
  catch { throw new PublishCheckError('本地内容无法发布，请查看发布清单', planPublish(disk, target)); }
  if (expectedDigest !== batch.contentDigest) throw new PublishCheckError('内容已变化，请重新查看发布清单', planPublish(disk, target));
  const { r2 } = batch;
  const id = randomUUID();
  const startedAt = Date.now();
  const progress = (stage: PublishProgress['stage'], message: string, details: Partial<PublishProgress> = {}) => {
    const updatedAt = Date.now();
    recordPublish(store, { id, stage, elapsedMs: updatedAt - startedAt, error: details.error });
    onProgress({ id, worker, stage, message, startedAt, updatedAt, ...details });
  };
  const url = batch.site.url || `https://${worker}.${await cloud.getSubdomain(accountId)}.workers.dev`;
  const location = mkdtempSync(join(tmpdir(), 'cairn-publish-'));
  const client = r2Configured(r2) ? makeR2(r2) : undefined;
  let deployed = false;
  try {
    const source = join(location, 'content');
    for (const [file, { path, digest }] of batch.assets) {
      const destination = join(source, 'assets', file);
      mkdirSync(dirname(destination), { recursive: true });
      const checksum = createHash('sha256');
      await pipeline(createReadStream(path), async function* (chunks) {
        for await (const chunk of chunks) { checksum.update(chunk); yield chunk; }
      }, createWriteStream(destination));
      if (checksum.digest('hex') !== digest) throw new PublishCheckError('媒体已变化，请重新确认发布', planPublish(new ContentStore(store.root), target));
    }
    const totalToUpload = batch.r2PendingMediaIds.length;
    let uploaded = 0;
    const backfill: { item: Media; previous: Media; revision?: string }[] = [];
    const pending = [...batch.media.values()];
    async function upload({ item, digest, revision }: typeof pending[number]) {
      let metadata = item;
      if (r2 && client && digest && needsR2Upload(item, digest, true)) {
        progress('uploading', `正在同步媒体 ${++uploaded} / ${totalToUpload}`);
        const objectKey = mediaKey(item, digest);
        const path = join(source, 'assets', item.file);
        await client.send(new PutObjectCommand({ Bucket: r2.bucket, Key: objectKey, Body: createReadStream(path),
          ContentLength: statSync(path).size, ContentType: lookup(item.file) ?? 'application/octet-stream',
          CacheControl: 'public, max-age=31536000, immutable' }));
        const url = `${r2.publicBaseUrl.replace(/\/+$/, '')}/${objectKey.split('/').map(encodeURIComponent).join('/')}`;
        metadata = { ...item, hash: digest, url, objectKey };
        backfill.push({ item: metadata, previous: item, revision });
        batch.items[`media/${item.id}`] = hash(canonicalJson(publicMediaInput(metadata, digest, false)));
      }
      batch.files.set(`media/${item.id}.json`, JSON.stringify(metadata));
      if (metadata.objectKey) batch.media.get(item.id)!.item = metadata;
    }
    for (let index = 0; index < pending.length; index += 4) {
      const results = await Promise.allSettled(pending.slice(index, index + 4).map(upload));
      const failed = results.find(result => result.status === 'rejected');
      if (failed) throw failed.reason;
    }
    for (const { item } of backfill) rmSync(join(source, 'assets', item.file), { force: true });
    for (const [file, value] of batch.files) {
      const path = join(source, file);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, value);
    }
    const dist = join(location, 'dist');
    progress('deploying', '正在构建公开站点');
    await build(source, dist, url);
    const files = checkAssetSizes(dist);
    progress('deploying', '正在上传站点');
    let created = false;
    let commentsFields: Pick<PublicationReceipt, 'commentsDbId' | 'commentsSiteId' | 'commentsEnabled' | 'commentsSchemaVersion'> = {
      commentsDbId: receipts.targets[key]?.commentsDbId, commentsSiteId: receipts.targets[key]?.commentsSiteId,
      commentsEnabled: false, commentsSchemaVersion: receipts.targets[key]?.commentsSchemaVersion,
    };
    const versionId = await cloud.deployStaticAssets(accountId, worker, files, async () => {
      const verification = await verifyTarget(cloud, target, batch.contentDigest, receipts.targets[key]?.versionId, true);
      if (verification.state === 'unavailable') throw new PublishCheckError(verification.message, { ...planPublish(disk, target), verification });
      const changed = verification.confirmation !== expectedConfirmation;
      if (changed || verification.state === 'replace' && !confirmOverwrite) {
        const plan = planPublish(disk, target);
        throw new PublishCheckError('请查看最新发布清单并重新确认',
          { ...plan, verification: plan.contentDigest === batch.contentDigest ? verification : undefined },
          changed ? 'publish_changed' : 'publish_overwrite');
      }
      created = verification.state === 'new';
      if (batch.commentsSource && batch.commentsInput) {
        try {
          const result = await deployComments(store, cloud, target, receipts.targets[key], batch.site, batch.settings, url, batch.commentsSource);
          commentsFields = result.fields;
          batch.items.comments = hash(canonicalJson({ ...batch.commentsInput, commentsDbId: commentsFields.commentsDbId }));
          return result.module;
        } catch (error) {
          if (error instanceof StudioError && [401, 403].includes(error.statusCode)) {
            throw new PublishCheckError(error.message, { ...planPublish(disk, target), verification: { state: 'unavailable', authorize: true, message: error.message } });
          }
          throw error;
        }
      }
    });
    deployed = true;
    progress('finalizing', '正在保存发布回执');
    const remoteObjectKeys = [...new Set([...batch.media.values()].flatMap(({ item }) => item.objectKey ? [item.objectKey] : []))];
    const receipt: PublicationReceipt = { accountId, worker, url, defaultUrl: !batch.site.url, versionId,
      publishedAt: new Date().toISOString(), items: batch.items, remoteObjectKeys, labels: Object.fromEntries(batch.labels),
      commentPaths: batch.commentPaths, ...commentsFields };
    await withEditLock(store.root, () => writePublicationReceipts(store, { lastTarget: key, targets: { ...receipts.targets, [key]: receipt } }));
    await withEditLock(store.root, () => {
      for (const { item, previous, revision } of backfill) {
        if (!revision || disk.get('media', item.id)?.revision !== revision) continue;
        if (item.objectKey !== previous.objectKey) library.rememberRemote(previous);
        store.save('media', item.id, { data: item });
      }
    });
    store.invalidateDerived();
    {
      try { await cloud.enableWorkersDev(accountId, worker, created, receipt.defaultUrl ? true : null); }
      catch { throw new StudioError(502, '站点版本已部署，但未能更新 workers.dev 和预览网址设置。请检查网络或权限后重新发布。', 'publish_subdomain'); }
    }
    progress('done', '发布完成', { url });
    const probeStarted = Date.now();
    void fetcher(url, { method: 'HEAD', signal: AbortSignal.timeout(10_000) }).then(response => {
      recordPublish(store, { id, stage: 'probe', elapsedMs: Date.now() - probeStarted, status: response.status });
    }).catch(error => recordPublish(store, { id, stage: 'probe', elapsedMs: Date.now() - probeStarted, ...publishError(error) }));
    return { id, url, versionId };
  } catch (error) {
    if (error instanceof StudioError && error.code === 'publish_subdomain') {
      progress('failed', error.message, { error: error.message });
      throw error;
    }
    const message = '线上已发布，本机回填未完成，请重试';
    progress('failed', deployed ? message : '发布失败', { error: deployed ? `${message}：${(error as Error).message}` : (error as Error).message });
    if (deployed) throw new StudioError(500, message, 'publish_backfill');
    throw error;
  } finally {
    client?.destroy();
    rmSync(location, { recursive: true, force: true });
  }
}
