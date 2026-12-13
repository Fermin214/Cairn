import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { copyFileSync, cpSync, createReadStream, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import type { Server } from 'node:http';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { tmpdir } from 'node:os';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import { z } from 'zod';
import { parse, serialize } from 'parse5';
import type { DefaultTreeAdapterTypes as Html } from 'parse5';
import { contentAssetPath, operationId, parseMarkdown, repositoryRoot, resolveTranslation, sectionVisibility, splitMarkdown } from '@cairn/shared';
import { lookup } from 'mrmime';
import { visit } from 'unist-util-visit';
import { PutObjectCommand } from '@aws-sdk/client-s3';
import { isExampleWorkspace } from './workspace.ts';
import { accountIdSchema, cfEntrypoint, cfEnvironment, cfError, cfProfile, cloudDeployment, cloudVersion, workersAddress } from './cloudflare.ts';
import { commitIdSchema, firstPublicationSelection, freezeContent, publicationChanges, publicationSelection, publicationStatus, selectionRevision, snapshot, snapshotPath } from './publication-state.ts';
import type { Receipt, Selection } from './publication-state.ts';
import { assertInsideRoot, hash, identifier, readJson, readText, StudioError, writeJson, writeText } from './fs-utils.ts';
import { privateDirectory, readSettings } from './local-settings.ts';
import { cachedMediaPath, MediaLibrary, r2Client, runFile } from './media.ts';
import { ContentStore } from './store.ts';
import { validate } from './publish.ts';
import { validationMessage } from './validation.ts';
import { originPath, origins } from './migration.ts';
import { syncWriting } from './writing-sources.ts';
import { resolvePublishDependencies } from './publish-dependencies.ts';
import { validateThemeFile } from './theme-colors.ts';
import type { PublishDependency, PublishProgress } from '../contracts.ts';

const root = join(repositoryRoot, 'site');
const require = createRequire(join(root, 'package.json'));
const maxAssetBytes = 25 * 1024 * 1024;
const candidateDir = '.cairn/candidates';
export const candidateInput = z.strictObject({ worker: identifier.max(63), accountId: accountIdSchema.optional(),
  url: z.url({ protocol: /^https?$/ }).optional(), select: z.array(publicationSelection).default([]), full: z.boolean().optional(), resolutions: z.record(z.string(), z.enum(['keep', 'remove', 'publish'])).optional() });
export type CandidateInput = z.infer<typeof candidateInput>;
export class UnresolvedPublishDependencies extends StudioError {
  readonly dependencies: PublishDependency[];
  constructor(dependencies: PublishDependency[]) {
    super(409, '请先逐条处理发布依赖，再生成访客版');
    this.dependencies = dependencies;
  }
}
export const adoptionInput = candidateInput.pick({ worker: true, url: true }).extend({
  accountId: accountIdSchema, directory: z.string().min(1), contentCommit: commitIdSchema, programCommit: commitIdSchema,
  versionId: operationId, run: z.url().refine(url => /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/actions\/runs\/\d+(?:\/attempts\/\d+)?\/?$/.test(url)),
});
const manifestSchema = z.object({ id: operationId, siteId: z.string(), worker: identifier, accountId: accountIdSchema.optional(),
  revision: z.string(), url: z.string(), dependencies: z.array(z.string()), select: z.array(publicationSelection),
  baseline: z.string().optional(), onlineVersion: z.string().optional(), routes: z.array(z.string()), media: z.array(z.string()), blobs: z.array(z.string()),
  mediaDependencies: z.record(z.string(), z.object({ files: z.array(z.string()), revision: z.string() })).default({}),
  localMedia: z.record(z.string(), z.string()), remoteMediaOrigins: z.array(z.url()).default([]), program: z.string(), scope: z.enum(['full', 'selected']),
  changes: z.array(publicationSelection.extend({ label: z.string(), action: z.enum(['add', 'update', 'remove']), impact: z.string().optional() })),
  removedRoutes: z.array(z.string()), addedRoutes: z.array(z.string()),
  dependencyImpacts: z.array(z.string()).default([]),
  omittedNowLinks: z.array(z.object({ nowId: z.string(), postId: z.string() })),
  r2: z.object({ accountId: z.string(), bucket: z.string(), publicBaseUrl: z.string(),
    uploads: z.array(z.object({ file: z.string(), objectKey: z.string(), id: z.string() })) }).optional() });
type Manifest = z.infer<typeof manifestSchema>;
const blobDir = '.cairn/public/blobs';

const lockPath = (store: ContentStore) => store.path(`${candidateDir}/operation`);
export function publicationLock(store: ContentStore) {
  const pid = Number(readText(join(lockPath(store), 'pid')));
  if (!pid) return existsSync(lockPath(store));
  try { process.kill(pid, 0); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') rmSync(lockPath(store), { recursive: true, force: true });
  }
  return existsSync(lockPath(store));
}
async function withCandidateOperation<T>(store: ContentStore, operation: () => Promise<T>) {
  if (publicationLock(store)) throw new StudioError(409, '访客候选正在处理，请等操作结束后再试');
  mkdirSync(store.path(candidateDir), { recursive: true });
  try { mkdirSync(lockPath(store)); } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    throw new StudioError(409, '访客候选正在处理，请等操作结束后再试');
  }
  try {
    writeText(join(lockPath(store), 'pid'), String(process.pid));
    return await operation();
  }
  finally { rmSync(lockPath(store), { recursive: true, force: true }); }
}

function placeBlob(store: ContentStore, source: string, destination: string) {
  const fingerprint = hash(readFileSync(source));
  const blob = store.path(`${blobDir}/${fingerprint}`);
  mkdirSync(dirname(blob), { recursive: true });
  if (!existsSync(blob)) copyFileSync(source, blob);
  mkdirSync(dirname(destination), { recursive: true });
  if (!existsSync(destination)) linkSync(blob, destination);
  return fingerprint;
}

function sweepBlobs(store: ContentStore) {
  if (!existsSync(store.path(blobDir))) return;
  for (const file of readdirSync(store.path(blobDir))) {
    const path = store.path(`${blobDir}/${file}`);
    if (statSync(path).nlink === 1) rmSync(path);
  }
}

export function checkAssetSizes(directory: string) {
  const files = readdirSync(directory, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile());
  for (const file of files) {
    const path = join(file.parentPath, file.name);
    if (statSync(path).size > maxAssetBytes) throw new StudioError(400, `${relative(directory, path)} 超过 25 MiB，请换小文件或使用 R2`);
  }
  return files.map(file => relative(directory, join(file.parentPath, file.name)).split(sep).join('/'));
}

function publicRoutesIn(dist: string) {
  return checkAssetSizes(dist).filter(file => file.endsWith('.html') || file.endsWith('.xml'))
    .map(file => `/${file.replace(/index\.html$/, '')}`).sort();
}

function visitorHtml(text: string, localMedia: Manifest['localMedia']) {
  const html = parse(text);
  const walk = (node: Html.ParentNode) => {
    node.childNodes = node.childNodes.filter(child => !('attrs' in child && child.attrs.some(attr => attr.name === 'data-website-id' || (attr.name === 'class' && attr.value.split(/\s+/).includes('artalk-section')))));
    for (const child of node.childNodes) {
      if ('attrs' in child) for (const attr of child.attrs) {
        for (const [remote, local] of Object.entries(localMedia)) attr.value = attr.value.replaceAll(remote, local);
      }
      if ('childNodes' in child) walk(child);
    }
  };
  walk(html);
  return serialize(html);
}

function renderedMedia(dist: string) {
  const urls = new Set<string>();
  const walk = (node: Html.ParentNode) => {
    for (const child of node.childNodes) {
      if ('attrs' in child) for (const { name, value } of child.attrs) {
        if (['src', 'href', 'poster', 'data-video'].includes(name)) urls.add(value);
        if (name === 'data-hero-light' || name === 'data-hero-dark') {
          try { const { src } = JSON.parse(value); if (typeof src === 'string') urls.add(src); } catch {}
        }
      }
      if ('childNodes' in child) walk(child);
    }
  };
  for (const file of readdirSync(dist, { recursive: true, withFileTypes: true })) {
    if (file.isFile() && file.name.endsWith('.html')) walk(parse(readFileSync(join(file.parentPath, file.name), 'utf8')));
  }
  return urls;
}

export class CandidatePreview {
  private server?: Server;
  async start(store: ContentStore, manifest: Manifest) {
    await this.stop();
    const dist = store.path(`${candidateDir}/${manifest.id}/dist`);
    const r2 = store.path(`${candidateDir}/${manifest.id}/r2`);
    const origins = manifest.remoteMediaOrigins.join(' ');
    const redirects = new Map((readText(join(dist, '_redirects')) ?? '').trim().split('\n').filter(Boolean).map(line => {
      const [from, to] = line.split(' ');
      return [from.replace(/\/$/, ''), to];
    }));
    const server = createServer((request, response) => {
      try {
        if (!/^127\.0\.0\.1:\d+$/.test(request.headers.host ?? '') || !['GET', 'HEAD'].includes(request.method ?? '')) {
          response.writeHead(403).end(); return;
        }
        const pathname = decodeURIComponent(new URL(request.url!, 'http://127.0.0.1').pathname);
        const redirect = redirects.get(new URL(request.url!, 'http://127.0.0.1').pathname.replace(/\/$/, ''));
        if (redirect) { response.writeHead(301, { Location: redirect }).end(); return; }
        const mapped = pathname.startsWith('/__cairn_media/');
        let file = assertInsideRoot(mapped ? r2 : dist, mapped ? pathname.slice('/__cairn_media/'.length) : `.${pathname}`);
        if (statSync(file, { throwIfNoEntry: false })?.isDirectory()) {
          if (!pathname.endsWith('/')) { response.writeHead(308, { Location: `${encodeURI(pathname)}/` }).end(); return; }
          file = join(file, 'index.html');
        }
        const found = statSync(file, { throwIfNoEntry: false })?.isFile();
        if (!found) file = join(dist, '404.html');
        response.setHeader('Content-Security-Policy', `script-src 'self' 'unsafe-inline'; connect-src 'self'; frame-src 'none'; img-src 'self' data: ${origins}; media-src 'self' ${origins}; style-src 'self' 'unsafe-inline'; font-src 'self' data:`);
        response.writeHead(found ? 200 : 404, { 'Content-Type': lookup(file) ?? 'application/octet-stream', 'Cache-Control': 'no-store' });
        if (request.method === 'HEAD') response.end();
        else if (file.endsWith('.html')) response.end(visitorHtml(readFileSync(file, 'utf8'), manifest.localMedia));
        else createReadStream(file).pipe(response);
      } catch { response.end(); }
    });
    this.server = server;
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    return `http://127.0.0.1:${(server.address() as { port: number }).port}/`;
  }
  async stop() {
    const server = this.server;
    this.server = undefined;
    if (server) await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
}

function selectFirstPublication(store: ContentStore, input: CandidateInput) {
  if (input.full !== undefined) return input;
  const select = [...firstPublicationSelection(store, publicationChanges(store)), ...input.select];
  return { ...input, full: false, select: select.filter((item, index) => select.findIndex(other =>
    other.kind === item.kind && other.id === item.id && other.part === item.part) === index) };
}

export async function reviewCandidateDependencies(store: ContentStore, input: CandidateInput) {
  const base = snapshot(store, input.accountId, input.worker)?.store;
  if (!base && publicationStatus(store).state === 'new') input = selectFirstPublication(store, input);
  const full = input.full ?? (!base && !input.select.length);
  await syncWriting(new MediaLibrary(store, false), record => full && store.get('articles', record.id)?.data.status === 'published' ||
    input.select.some(item => item.kind === 'articles' && item.id === record.id && (!item.part || item.part === record.locale)), true);
  const temporary = mkdtempSync(join(tmpdir(), 'cairn-dependencies-'));
  try {
    return (await resolveSharedDependencies(store, new ContentStore(temporary), base, input, full, input.url ?? store.site().url)).review;
  } finally { rmSync(temporary, { recursive: true, force: true }); }
}

async function resolveSharedDependencies(store: ContentStore, frozen: ContentStore, base: ContentStore | undefined, input: CandidateInput, full: boolean, url: string) {
  const synced = new Set<string>();
  const library = new MediaLibrary(store, false);
  let result = resolvePublishDependencies(store, frozen, base, input.select, full, url, input.resolutions ?? {});
  for (;;) {
    const extra = new Set(result.select.slice(input.select.length).filter(item => item.kind === 'articles' && !synced.has(item.id)).map(item => item.id));
    if (!extra.size || !await syncWriting(library, record => extra.has(record.id), true)) return result;
    for (const id of extra) synced.add(id);
    result = resolvePublishDependencies(store, frozen, base, input.select, full, url, input.resolutions ?? {});
  }
}

export function prepareCandidate(store: ContentStore, preview: CandidatePreview, input: CandidateInput, online?: typeof cloudVersion) {
  if (isExampleWorkspace(store.root)) throw new StudioError(403, '请先创建自己的站点');
  privateDirectory(store.root);
  return withCandidateOperation(store, () => buildCandidate(store, preview, input, online));
}

async function buildCandidate(store: ContentStore, preview: CandidatePreview, input: CandidateInput, online?: typeof cloudVersion) {
  const id = randomUUID();
  const saved = snapshot(store, input.accountId, input.worker);
  const onlineVersion = input.accountId && online ? await online(input.accountId, input.worker) : undefined;
  const base = online && input.accountId && saved?.receipt.versionId !== onlineVersion ? undefined : saved;
  const first = !base && !onlineVersion && publicationStatus(store).state === 'new';
  if (first) input = selectFirstPublication(store, input);
  const full = input.full ?? (!base && !input.select.length);
  if (!full && !input.select.length) throw new StudioError(400, '请至少选择一项发布内容');
  const useWorkingAddress = !base || full || input.select.some(item => item.kind === 'site' && item.id === 'address');
  const configuredAddress = useWorkingAddress ? store.site().url : base.receipt.url;
  const url = input.url ?? (configuredAddress || (input.accountId ? await workersAddress(input.accountId, input.worker) : undefined));
  if (!url) throw new StudioError(400, '请先连接 Cloudflare，或为本机演练填写一个公开网址。');
  if (!base && !full && !first) throw new StudioError(409, '缺少该目标的上线快照，请先整站发布建立基线');
  await syncWriting(new MediaLibrary(store, false), record => full && store.get('articles', record.id)?.data.status === 'published' ||
    input.select.some(item => item.kind === 'articles' && item.id === record.id && (!item.part || item.part === record.locale)), true);
  const allChanges = publicationChanges(store, base?.store);
  let selections = input.select;
  const tracked = full ? allChanges.filter(item => !item.draft || selections.some(selected => selected.kind === item.kind && selected.id === item.id))
    .map(({ kind, id, part }) => ({ kind, id, part })) : [...selections];
  const changes = full ? allChanges.filter(item => !item.draft || selections.some(selected => selected.kind === item.kind && selected.id === item.id))
    : selections.flatMap(selected => allChanges.filter(item => item.kind === selected.kind && item.id === selected.id && (!selected.part || item.part === selected.part)));
  const invalid = allChanges.find(item => item.error && ((full && !item.draft) ||
    selections.some(selected => selected.kind === item.kind && (selected.id === item.id && (!item.part || !selected.part || selected.part === item.part) || item.kind === 'now' && item.id === 'index')) ||
    item.kind === 'now' && selections.some(selected => selected.kind === 'now-order')));
  if (invalid) throw new StudioError(400, invalid.error!);
  if (full && !base) changes.unshift({ kind: 'site', id: 'identity', label: '整站首发与建档', action: 'add' });
  if (base && url !== base.receipt.url && !changes.some(item => item.kind === 'site' && item.id === 'address')) changes.push({ kind: 'site', id: 'address', label: '公开网址', action: 'update', impact: '所有页面、订阅和站点地图' });
  if (input.accountId && online && !full && onlineVersion !== base?.receipt.versionId) {
    throw new StudioError(409, '线上已有同名 Worker，或线上版本已变化。请换个 Worker 名称，或勾选整站发布。');
  }
  const r2 = readSettings(store.root).r2;
  const location = store.path(`${candidateDir}/${id}`);
  const frozen = new ContentStore(join(location, 'input'));
  const dependencies = new Set<string>();
  const mediaDependencies: Manifest['mediaDependencies'] = {};
  const fingerprints = new Set<string>();
  const localMedia: Manifest['localMedia'] = {};
  const omittedNowLinks: Manifest['omittedNowLinks'] = [];
  const uploads: NonNullable<Manifest['r2']>['uploads'] = [];
  try {
    const resolved = await resolveSharedDependencies(store, frozen, base?.store, input, full, url);
    if (resolved.review.some(item => !item.choices.some(choice => choice === input.resolutions?.[item.id]))) {
      throw new UnresolvedPublishDependencies(resolved.review);
    }
    const relatedChanges = resolved.select.length > selections.length ? publicationChanges(store, base?.store) : [];
    for (const item of resolved.select.slice(selections.length)) {
      tracked.push(item);
      changes.push(...relatedChanges.filter(change => change.kind === item.kind && change.id === item.id));
    }
    selections = resolved.select;
    const { media: replacementMedia, keptMedia, impacts: dependencyImpacts } = resolved;
    for (const file of resolved.files) dependencies.add(file);
    const redirects = new Map<string, string>(base ? Object.entries((readText(base.store.path('redirects.json')) ? readJson(base.store.path('redirects.json')) : {}) as Record<string, string>) : []);
    for (const record of origins(store)) {
      if (!record.previousPath || !full && !selections.some(item => item.kind === 'articles' && item.id === record.id)) continue;
      const target = frozen.get('articles', record.id);
      if (!target) continue;
      const destination = `${record.locale === 'en' && frozen.site().bilingual ? '/en' : ''}/writing/${target.data.slug}/`;
      const mapped = redirects.get(record.previousPath);
      const previous = base?.store.get('articles', record.id);
      const priorDestination = previous && `${record.locale === 'en' && base!.store.site().bilingual ? '/en' : ''}/writing/${previous.data.slug}/`;
      if (!mapped || mapped === priorDestination) {
        if (record.previousPath === destination) redirects.delete(record.previousPath);
        else redirects.set(record.previousPath, destination);
      }
      dependencies.add(originPath(record.id, record.locale));
    }
    for (const record of origins(store)) if (record.mode === 'shared' && (full && store.getValid('articles', record.id)?.data.status === 'published' || selections.some(item => item.kind === 'articles' && item.id === record.id && (!item.part || item.part === record.locale)))) {
      dependencies.add(originPath(record.id, record.locale));
    }
    if (redirects.size) writeJson(frozen.path('redirects.json'), Object.fromEntries(redirects));
    if (!frozen.site().bilingual && selections.some(item => item.part === 'en')) {
      if (!store.site().bilingual) throw new StudioError(400, '请先在设置中启用英文版，再选发英文稿');
      writeJson(frozen.path('site.json'), { ...frozen.site(), bilingual: true });
      tracked.push({ kind: 'site', id: 'bilingual' });
      changes.push({ kind: 'site', id: 'display', label: '启用英文版', action: 'update', impact: '选发英文稿需要公开全站英文页面，缺少英文的页面沿用中文' });
    }
    const articleIds = new Set(frozen.list('articles').map(({ data }) => data.id));
    const gameIds = new Set(frozen.list('games').map(({ data }) => data.id));
    const now = frozen.get('now', 'index')!.data;
    for (const item of now) {
      if (item.postId && !articleIds.has(item.postId)) { omittedNowLinks.push({ nowId: item.id, postId: item.postId }); delete item.postId; }
      if (item.gameId && !gameIds.has(item.gameId)) delete item.gameId;
    }
    writeJson(frozen.path('now.json'), now);
    for (const game of frozen.list('games')) if (game.data.postId && !articleIds.has(game.data.postId)) {
      changes.push({ kind: 'games', id: game.key, action: 'update', label: game.data.title.zh ?? game.key, impact: '移除无法公开的文章入口' });
      frozen.save('games', game.key, { data: { ...game.data, postId: undefined } });
    }
    const sections = { articles: 'writing', games: 'games', gallery: 'gallery', notes: 'notes', about: 'about', projects: 'projects' } as const;
    const site = frozen.site();
    const baseSite = base?.store.site();
    for (const change of changes) {
      if (!site.bilingual || !['zh', 'en'].includes(change.part ?? '') || (change.kind !== 'articles' && change.kind !== 'gallery')) continue;
      const entry = frozen.get(change.kind, change.id);
      const other = change.part === 'zh' ? 'en' : 'zh';
      if (resolveTranslation(entry?.body ?? {}, other).fallback) change.impact = `${other === 'en' ? '英文' : '中文'}页也将显示这版正文`;
    }
    const sources = frozen.references();
    const references = new Set([...sources.values()].flatMap(ids => [...ids]));
    const plannedUploads = new Map<string, { file: string; objectKey: string; id: string; original: object; source: string }>();
    for (const field of ['articleCategories', 'albumCategories'] as const) {
      for (const category of site[field]) if (baseSite && !baseSite[field].some(item => item.id === category.id) &&
          !selections.some(item => item.kind === 'site' && item.id === 'categories') && !full) {
        changes.push({ kind: 'site', id: 'categories', label: category.label.zh ?? category.label.en ?? category.id, action: 'add', impact: '选发作品需要这个分类' });
      }
    }
    for (const mediaId of references) {
      const old = (keptMedia.has(mediaId) || !full && !replacementMedia.has(mediaId)) ? base?.store.get('media', mediaId) : undefined;
      const entry = old ?? store.get('media', mediaId);
      if (!entry) throw new StudioError(400, `找不到媒体 ${mediaId}`);
      const sourceStore = old ? base!.store : store;
      const item = entry.data;
      if (!old) dependencies.add(`media/${mediaId}.json`);
      if (item.kind === 'video') references.add(item.posterMediaId);
      if (!('file' in item)) {
        if (item.objectKey) {
          const cached = cachedMediaPath(store, mediaId, item.objectKey);
          if (existsSync(cached)) {
            const file = basename(item.objectKey);
            localMedia[item.url] = `/__cairn_media/${mediaId}/${encodeURIComponent(file)}`;
            fingerprints.add(placeBlob(store, cached, join(location, 'r2', mediaId, file)));
          }
        }
        writeJson(frozen.path(`media/${mediaId}.json`), { ...item, status: 'published' });
        continue;
      }
      const { file, ...metadata } = item;
      const source = contentAssetPath(sourceStore.root, file, item.status === 'draft');
      if (!old) dependencies.add(relative(store.root, source));
      if (!existsSync(source)) throw new StudioError(400, `找不到媒体文件 ${file}`);
      if (!old && item.status === 'draft') {
        const files = [`media/${mediaId}.json`, relative(store.root, source)];
        mediaDependencies[mediaId] = { files, revision: selectionRevision(store, [], files) };
      }
      if (r2 && (item.status === 'draft' || old && !base?.receipt.media.includes(mediaId))) {
        const objectKey = `media/${hash(readFileSync(source))}/${file}`;
        const url = `${r2.publicBaseUrl.replace(/\/$/, '')}/${objectKey.split('/').map(encodeURIComponent).join('/')}`;
        const staged = `${mediaId}/${file}`;
        plannedUploads.set(mediaId, { file: staged, objectKey, id: mediaId, original: item, source });
        writeJson(frozen.path(`media/${mediaId}.json`), { ...metadata, url, objectKey, status: 'published' });
      } else {
        fingerprints.add(placeBlob(store, source, frozen.path(`assets/${file}`)));
        writeJson(frozen.path(`media/${mediaId}.json`), { ...item, status: 'published' });
      }
    }
    try { validate(frozen, true); } catch (error) {
      const message = validationMessage(error, frozen.root);
      if (message) throw new StudioError(400, message);
      throw error;
    }
    validateThemeFile(frozen.root);
    const revision = selectedRevision(store, tracked, [...dependencies], full);
    const astroPackage = require.resolve('astro/package.json');
    const program = `Astro ${require(astroPackage).version}`;
    const dist = join(location, 'dist');
    await runFile(process.execPath, [join(repositoryRoot, 'scripts/build-site.ts'), '--outDir', dist], {
      cwd: root, env: { ...process.env, CAIRN_CONTENT_DIR: frozen.root, CAIRN_PREVIEW_DRAFTS: '0' },
    });
    const urls = renderedMedia(dist);
    const publicMedia = new Set<string>();
    const visibleFiles = new Set<string>();
    const remoteMediaOrigins = new Set<string>();
    const media = frozen.list('media');
    for (const { data: item } of media) {
      if (!urls.has('file' in item ? `/assets/${encodeURIComponent(item.file)}` : item.url)) continue;
      publicMedia.add(item.id);
      const planned = plannedUploads.get(item.id);
      if ('file' in item) visibleFiles.add(item.file);
      else if (planned) {
        const { id, file, objectKey, source } = planned;
        localMedia[item.url] = `/__cairn_media/${id}/${encodeURIComponent(basename(file))}`;
        uploads.push({ id, file, objectKey });
        fingerprints.add(placeBlob(store, source, join(location, 'r2', file)));
      } else if (!localMedia[item.url]) {
        remoteMediaOrigins.add(new URL(item.url).origin);
      }
    }
    for (const { data: item } of media) {
      if ('file' in item && !visibleFiles.has(item.file)) rmSync(join(dist, 'assets', item.file), { force: true });
      const planned = plannedUploads.get(item.id);
      if (planned && !publicMedia.has(item.id)) {
        fingerprints.add(placeBlob(store, planned.source, frozen.path(`assets/${basename(planned.file)}`)));
        writeJson(frozen.path(`media/${item.id}.json`), { ...planned.original, status: 'published' });
      }
    }
    const routes = publicRoutesIn(dist);
    const publicRoutes = new Set(routes);
    for (const kind of ['articles', 'gallery', 'about', 'projects'] as const) {
      if (!sectionVisibility(site, sections[kind]).public) continue;
      const entries = kind === 'about' || kind === 'projects' ? [frozen.get(kind, 'index')!] : frozen.list(kind);
      for (const entry of entries) for (const [locale, body] of Object.entries(entry.body ?? {})) {
        if (!body) continue;
        const tree = parseMarkdown(body);
        const links = new Map<string, string>();
        visit(tree, 'definition', node => { if (!links.has(node.identifier)) links.set(node.identifier, node.url); });
        visit(tree, node => {
          const target = node.type === 'link' ? node.url : node.type === 'linkReference' ? links.get(node.identifier) : undefined;
          if (!target || !/^(?:\/(?!\/)|https?:)/.test(target)) return;
          let address: URL;
          try { address = new URL(target, url); } catch { return; }
          const path = address.pathname.replace(/\/*$/, '/');
          if (address.origin !== new URL(url).origin || !/^\/(?:en\/)?(?:writing|gallery|games|notes|about|projects)\//.test(path) || publicRoutes.has(path)) return;
          changes.push({ kind, id: entry.key, action: 'update', label: `${kind}/${entry.key}/${locale}.md`, impact: `第 ${node.position?.start.line ?? 1} 行的链接无法访问：${target}` });
        });
      }
    }
    const earlierRoutes = saved?.receipt.routes ?? [];
    const manifest: Manifest = { id, siteId: hash(store.root), worker: input.worker, accountId: input.accountId, url,
      select: tracked, dependencies: [...dependencies], revision, routes, media: [...publicMedia], mediaDependencies, localMedia, remoteMediaOrigins: [...remoteMediaOrigins], omittedNowLinks,
      baseline: saved?.receipt.versionId, onlineVersion, changes, removedRoutes: earlierRoutes.filter(route => !routes.includes(route)),
      addedRoutes: routes.filter(route => !earlierRoutes.includes(route)), blobs: [...fingerprints],
      r2: r2 && uploads.length ? { accountId: r2.accountId, bucket: r2.bucket, publicBaseUrl: r2.publicBaseUrl, uploads } : undefined,
      dependencyImpacts, program, scope: full ? 'full' : 'selected' };
    writeJson(join(location, 'candidate.json'), manifest);
    const address = await preview.start(store, manifest);
    for (const name of readdirSync(store.path(candidateDir))) if (name !== id && operationId.safeParse(name).success) {
      rmSync(store.path(`${candidateDir}/${name}`), { recursive: true, force: true });
    }
    sweepBlobs(store);
    return { ...candidateSummary(manifest), preview: address };
  } catch (error) { rmSync(location, { recursive: true, force: true }); sweepBlobs(store); throw error; }
}

function selectedRevision(store: ContentStore, select: Selection[], dependencies: string[], full: boolean) {
  return selectionRevision(store, full ? [...select, ...publicationChanges(store).filter(item => !item.draft),
    ...['identity', 'address', 'author', 'home', 'navigation', 'visibility', 'categories', 'services', 'display'].map(id => ({ kind: 'site' as const, id })),
    { kind: 'theme', id: 'appearance' }, { kind: 'theme', id: 'css' }, { kind: 'now-order', id: 'index' }] : select, dependencies);
}

function candidateSummary({ dependencies, select, blobs, localMedia, remoteMediaOrigins, mediaDependencies, ...summary }: Manifest) { return summary; }

export async function discardCandidate(store: ContentStore, preview: CandidatePreview, id: string) {
  return withCandidateOperation(store, async () => {
    await preview.stop();
    rmSync(store.path(`${candidateDir}/${operationId.parse(id)}`), { recursive: true, force: true });
    sweepBlobs(store);
    return { stopped: true };
  });
}

export function candidateFor(store: ContentStore, id: string) {
  const path = store.path(`${candidateDir}/${operationId.parse(id)}/candidate.json`);
  if (!existsSync(path)) throw new StudioError(404, '找不到候选，请重新准备访客版');
  return manifestSchema.parse(readJson(path));
}

function replaceFile(path: string, text: string) {
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    writeText(temporary, text);
    renameSync(temporary, path);
  } finally { rmSync(temporary, { force: true }); }
}

function saveSnapshot(store: ContentStore, frozen: ContentStore, receipt: Receipt, saved = false) {
  const path = store.path(snapshotPath(receipt.accountId, receipt.worker));
  const snapshotDir = saved ? receipt.snapshotDir : `snapshots/${receipt.id}/input`;
  const input = join(path, snapshotDir ?? 'input');
  const receiptFile = join(path, 'receipt.json');
  const text = `${JSON.stringify({ ...receipt, snapshotDir }, null, 2)}\n`;
  const active = store.path('.cairn/public/active.json');
  if (!saved) {
    rmSync(dirname(input), { recursive: true, force: true });
    cpSync(frozen.root, input, { recursive: true });
    replaceFile(receiptFile, text);
  }
  if (!saved || readText(active) !== text) replaceFile(active, text);
  rmSync(store.path('.cairn/public/verify.json'), { force: true });
  const snapshots = join(path, 'snapshots');
  for (const name of existsSync(snapshots) ? readdirSync(snapshots) : []) {
    if (name === receipt.id || !operationId.safeParse(name).success) continue;
    try { rmSync(join(snapshots, name), { recursive: true, force: true }); } catch {}
  }
  if (snapshotDir?.startsWith('snapshots/')) {
    try { rmSync(join(path, 'input'), { recursive: true, force: true }); } catch {}
  }
  return new ContentStore(input);
}

export async function adoptDeployment(store: ContentStore, input: z.infer<typeof adoptionInput>, deployment = cloudDeployment,
  runNpm: (file: string, args: string[], options: { cwd: string; env: NodeJS.ProcessEnv }) => Promise<unknown> = runFile) {
  if (isExampleWorkspace(store.root)) throw new StudioError(403, '请先打开自己的站点');
  store.site();
  const directory = privateDirectory(store.root);
  return withCandidateOperation(store, async () => {
    const { worker, accountId, contentCommit, programCommit, versionId, run } = input;
    const online = await deployment(accountId, worker);
    if (online?.versionId !== versionId) throw new StudioError(409, '这个 Worker 正在提供的版本和部署记录不同，请核对后重试');
    const npm = process.env.npm_execpath;
    if (!npm) throw new StudioError(400, '请通过 npm run studio -- publish adopt 运行接管');
    const temp = mkdtempSync(join(directory, 'adopt-'));
    const checkout = join(temp, 'content');
    const program = join(temp, 'program');
    try {
      try {
        await runFile('git', ['clone', '--shared', '--no-checkout', '--', resolve(input.directory), checkout]);
        await runFile('git', ['checkout', '--detach', contentCommit], { cwd: checkout });
        await runFile('git', ['clone', '--shared', '--no-checkout', '--', repositoryRoot, program]);
        await runFile('git', ['checkout', '--detach', programCommit], { cwd: program });
      } catch { throw new StudioError(400, '找不到内容或 Cairn 程序的部署提交，请核对 Actions 记录并在本机取回对应提交'); }
      const history = new ContentStore(checkout);
      const url = input.url ?? history.site().url;
      if (!url) throw new StudioError(400, '历史内容未填写公开网址，请加 --url 指定该次部署的实际网址');
      if (input.url) writeJson(history.path('site.json'), { ...(readJson(history.path('site.json')) as object), url });
      const env = { ...process.env, CAIRN_CONTENT_DIR: checkout, CAIRN_PREVIEW_DRAFTS: '0', ASTRO_TELEMETRY_DISABLED: '1' };
      try {
        await runNpm(process.execPath, [npm, 'ci', '--no-audit', '--no-fund'], { cwd: program, env });
        await runNpm(process.execPath, [npm, 'run', 'build'], { cwd: program, env });
      } catch { throw new StudioError(400, '历史版本构建失败，请核对部署记录中的 Node 版本、依赖和内容提交'); }
      const dist = join(program, 'site', 'dist');
      const routes = publicRoutesIn(dist);
      const urls = renderedMedia(dist);
      const frozen = new ContentStore(join(temp, 'input'));
      freezeContent(history, frozen, undefined, [], true, url);
      const media: string[] = [];
      for (const { data: item } of history.list('media')) {
        if (item.status === 'draft') continue;
        writeJson(frozen.path(`media/${item.id}.json`), item);
        if ('file' in item) {
          mkdirSync(frozen.path('assets'), { recursive: true });
          copyFileSync(history.path(`assets/${item.file}`), frozen.path(`assets/${item.file}`));
          if (existsSync(join(dist, 'assets', item.file))) media.push(item.id);
        } else if (urls.has(item.url)) media.push(item.id);
      }
      const receipt: Receipt = { id: randomUUID(), accountId, worker, url, versionId, program: programCommit,
        time: online.time ?? new Date().toISOString(), routes, media, actions: { contentCommit, run } };
      saveSnapshot(store, frozen, receipt);
      return receipt;
    } finally { rmSync(temp, { recursive: true, force: true }); }
  });
}

type Deployment = NonNullable<Awaited<ReturnType<typeof cloudDeployment>>>;

function deploymentIn(stdout: string): Deployment | undefined {
  const versionId = stdout.match(/Current Version ID:\s*([a-f0-9-]{36})/i)?.[1];
  if (versionId && /Deploy complete/i.test(stdout)) return { versionId, message: undefined, time: undefined };
}

export async function streamDeploy(file: string, args: string[], options: { cwd: string; env: NodeJS.ProcessEnv },
  verify?: () => Promise<Deployment | undefined>) {
  const child = spawn(file, args, { ...options, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '', stderr = '';
  let finished = false, timedOut = false;
  let reported: Deployment | undefined;
  let confirmOutput!: (deployed: Deployment) => void;
  const confirmed = new Promise<Deployment>(resolve => { confirmOutput = resolve; });
  let exitCode: number | null = null;
  let failure: Error | undefined;
  let lastOutput = Date.now(), lastCheck = lastOutput;
  let wake: (() => void) | undefined;
  const wait = (ms: number) => new Promise<void>(resolve => {
    const timer = setTimeout(() => wake?.(), ms);
    wake = () => { wake = undefined; clearTimeout(timer); resolve(); };
  });
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
    stdout = (stdout + chunk).slice(-32_768);
    lastOutput = Date.now();
    if (verify && !reported && (reported = deploymentIn(stdout))) {
      confirmOutput(reported);
      wake?.();
    }
  });
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
    stderr = (stderr + chunk).slice(-32_768);
    lastOutput = Date.now();
  });
  child.once('error', error => { failure = error; wake?.(); });
  child.once('close', code => { finished = true; exitCode = code; wake?.(); });
  const deadline = Date.now() + 180_000;
  const hardTimeout = setTimeout(() => {
    timedOut = true;
    child.kill('SIGKILL');
    wake?.();
  }, 180_000);
  try {
    while (true) {
      if (failure) throw cfError(failure);
      const last = finished || timedOut;
      const interval = verify ? Math.max(lastOutput, lastCheck) + 15_000 - Date.now() : deadline - Date.now();
      if (!last && !reported && interval > 0) {
        await wait(interval);
        continue;
      }
      const timeout = () => new StudioError(504, 'Cloudflare 部署超时，已保留发布候选，请重试。');
      if (!verify) {
        if (timedOut) throw timeout();
        if (!finished) { await wait(1); continue; }
        if (exitCode !== 0) throw cfError({ stdout, stderr });
        return { stdout };
      }
      const deployed = reported ?? await Promise.race([confirmed, verify().catch(error => {
        if (last && !timedOut) throw error;
      })]);
      if (deployed) {
        if (!finished && !timedOut) await wait(3000);
        return { stdout, deployed };
      }
      if (timedOut) throw timeout();
      if (last && exitCode !== 0) throw cfError({ stdout, stderr });
      if (last) throw new StudioError(502, 'Cloudflare 尚未确认此版本上线，已保留发布候选，请核对后重试。');
      lastCheck = Date.now();
    }
  } finally {
    clearTimeout(hardTimeout);
    if (!finished && !timedOut) child.kill('SIGKILL');
  }
}

type PublishStage = Exclude<PublishProgress['stage'], 'done' | 'failed'>;

export async function applyCandidate(store: ContentStore, id: string, dryRun: boolean,
  confirm: (summary: ReturnType<typeof candidateSummary>) => Promise<boolean>,
  run: (file: string, args: string[], options: { cwd: string; env: NodeJS.ProcessEnv }) => Promise<{ stdout: string }> = runFile,
  makeR2 = r2Client, deployment: typeof cloudDeployment | undefined = run === runFile ? cloudDeployment : undefined,
  onProgress?: (stage: PublishStage, message: string) => void) {
  const manifest = candidateFor(store, id);
  if (!dryRun && !manifest.accountId) throw new StudioError(400, '请先连接 Cloudflare，再准备访客版');
  if (!await confirm(candidateSummary(manifest))) throw new StudioError(403, '需要作者输入这次候选的完整 ID');
  return withCandidateOperation(store, async () => {
    const location = store.path(`${candidateDir}/${id}`);
    const dist = join(location, 'dist');
    const base = snapshot(store, manifest.accountId, manifest.worker);
    const staged = base?.receipt.id === id ? base : snapshot(store, manifest.accountId, manifest.worker, id);
    if (manifest.siteId !== hash(store.root) || (!staged && manifest.baseline !== base?.receipt.versionId)) {
      throw new StudioError(409, '候选引用的内容已变化，请重新准备并确认');
    }
    const readDeployment = () => deployment?.(manifest.accountId!, manifest.worker, { id, previous: manifest.onlineVersion });
    const matches = (online: Deployment | undefined) => online && online.versionId !== 'split' &&
      (online.message === `Cairn ${id}` || staged?.receipt.versionId === online.versionId);
    const online = dryRun ? undefined : await readDeployment();
    const recovered = matches(online) ? online : undefined;
    const saved = recovered && staged?.receipt.versionId === recovered.versionId ? staged : undefined;
    if ((!recovered && !existsSync(dist)) || (staged && !saved)) {
      throw new StudioError(409, '候选引用的内容已变化，请重新准备并确认');
    }
    if (!dryRun && deployment && !recovered && online?.versionId !== manifest.onlineVersion) {
      throw new StudioError(409, '线上版本已变化，请重新准备访客版并核对目标。');
    }
    let unchanged = false;
    try {
      await syncWriting(new MediaLibrary(store, false), record => manifest.scope === 'full' && store.get('articles', record.id)?.data.status === 'published' ||
        manifest.select.some(item => item.kind === 'articles' && item.id === record.id && (!item.part || item.part === record.locale)), true);
      unchanged = manifest.revision === selectedRevision(store, manifest.select, manifest.dependencies, manifest.scope === 'full');
    }
    catch (error) { if (!recovered) throw error; }
    if (!recovered && !unchanged) throw new StudioError(409, '候选引用的内容已变化，请重新准备并确认');
    const frozen = new ContentStore(join(location, 'input'));
    const mediaBefore = new Map(manifest.media.map(id => [id, readText(store.path(`media/${id}.json`))]));
    const result = { id, worker: manifest.worker, dryRun, url: manifest.url };
    let deployed = recovered;
    if (!recovered) {
      if (!dryRun && manifest.r2) {
        onProgress?.('uploading', '正在上传本次发布的媒体');
        const r2 = readSettings(store.root).r2;
        if (!r2 || r2.accountId !== manifest.r2.accountId || r2.bucket !== manifest.r2.bucket || r2.publicBaseUrl !== manifest.r2.publicBaseUrl) {
          throw new StudioError(409, '候选的 R2 目标需要重新确认，请重新准备');
        }
        const uploadedPath = join(location, 'uploaded.json');
        const uploaded = new Set<string>(existsSync(uploadedPath) ? z.array(z.string()).parse(readJson(uploadedPath)) : []);
        const client = makeR2(r2);
        try {
          for (const { file, objectKey } of manifest.r2.uploads) {
            if (uploaded.has(objectKey)) continue;
            await client.send(new PutObjectCommand({ Bucket: r2.bucket, Key: objectKey,
              Body: readFileSync(assertInsideRoot(join(location, 'r2'), file)), ContentType: lookup(file) }));
            uploaded.add(objectKey);
            writeJson(uploadedPath, [...uploaded]);
          }
        } catch { throw new StudioError(502, 'R2 媒体上传失败，请检查存储设置后重试'); }
        finally { client.destroy(); }
      }
      for (const config of ['cloudflare.config.ts', 'wrangler.config.ts']) {
        writeText(join(location, config), `export { default } from ${JSON.stringify(pathToFileURL(join(repositoryRoot, config)).href)};\n`);
      }
      onProgress?.('deploying', '正在部署到 Cloudflare');
      const args = [cfEntrypoint, 'deploy', dist, '--profile', cfProfile, '--message', `Cairn ${id}`, ...(dryRun ? ['--dry-run'] : [])];
      const options = { cwd: location, env: cfEnvironment(manifest.accountId, manifest.worker) };
      const verify = async () => {
        onProgress?.('verifying', '正在确认线上版本');
        const current = await readDeployment();
        return matches(current) ? current : undefined;
      };
      let stdout: string;
      if (run === runFile) {
        ({ stdout, deployed } = await streamDeploy(process.execPath, args, options, dryRun ? undefined : verify));
      } else {
        try { ({ stdout } = await run(process.execPath, args, options)); }
        catch (error) { throw cfError(error); }
        if (!dryRun) deployed = deploymentIn(stdout) ?? (deployment ? await verify() : undefined);
      }
      if (dryRun) return { ...result, summary: stdout.trim() };
      if (!deployed) throw new StudioError(502, 'Cloudflare 未返回成功部署回执，请先到控制台核对这个站点的部署记录。');
    }
    onProgress?.('finalizing', '正在保存快照并同步本地稿件');
    const receipt: Receipt = saved?.receipt ?? { id, worker: manifest.worker, accountId: manifest.accountId!, url: manifest.url, versionId: deployed!.versionId,
      program: manifest.program, time: deployed!.time ?? new Date().toISOString(), routes: manifest.routes, media: manifest.media };
    const published = saveSnapshot(store, frozen, receipt, !!saved);
    for (const { file, objectKey, id } of manifest.r2?.uploads ?? []) {
      const cache = cachedMediaPath(store, id, objectKey);
      mkdirSync(dirname(cache), { recursive: true });
      if (!existsSync(cache)) linkSync(join(location, 'r2', file), cache);
    }
    for (const id of manifest.media) {
      const dependency = manifest.mediaDependencies[id];
      if (!unchanged && (!dependency || dependency.revision !== selectionRevision(store, [], dependency.files))) continue;
      const before = store.get('media', id)?.data;
      if (!before || before.status !== 'draft' || (manifest.scope !== 'full' && !manifest.dependencies.includes(`media/${id}.json`) && !manifest.r2?.uploads.some(upload => upload.id === id)) || readText(store.path(`media/${id}.json`)) !== mediaBefore.get(id)) continue;
      const after = published.get('media', id)!.data;
      if ('file' in after) {
        const target = store.path(`assets/${after.file}`);
        mkdirSync(dirname(target), { recursive: true });
        if (!existsSync(target)) copyFileSync(published.path(`assets/${after.file}`), target);
      }
      store.save('media', id, { data: after });
    }
    const checked = new Set<string>();
    for (const item of manifest.select) {
      if (item.kind !== 'articles' && item.kind !== 'gallery') continue;
      const key = `${item.kind}/${item.id}`;
      if (checked.has(key)) continue;
      checked.add(key);
      const current = store.getValid(item.kind, item.id);
      const online = published.get(item.kind, item.id);
      if (current?.data.status === 'draft' && online && JSON.stringify({ ...current.data, status: 'published' }) === JSON.stringify(online.data) &&
          (['zh', 'en'] as const).every(locale => splitMarkdown(current.body?.[locale] ?? '').markdownText.trimEnd() === (online.body?.[locale] ?? '').trimEnd())) {
        writeJson(store.path(store.files(item.kind, item.id)[0]), online.data);
      }
    }
    const files = new Set(store.list('media').flatMap(({ data }) => 'file' in data ? [data.file] : []));
    const staging = store.path('.cairn/media-staging');
    if (existsSync(staging)) for (const file of readdirSync(staging, { withFileTypes: true })) {
      if (file.isFile() && !files.has(file.name)) rmSync(join(staging, file.name), { force: true });
    }
    rmSync(location, { recursive: true, force: true });
    sweepBlobs(store);
    const probeRoute = async (route: string) => {
      const delays = [0, 1000, 2000];
      for (const delay of delays) {
        if (delay > 0) await new Promise(resolve => setTimeout(resolve, delay));
        try {
          if ((await fetch(new URL(route, receipt.url), { method: 'HEAD', signal: AbortSignal.timeout(5000) })).ok) {
            return { route, ok: true };
          }
        } catch {}
      }
      return { route, ok: false };
    };
    const access = run === runFile ? await Promise.all([...new Set(['/', manifest.addedRoutes.find(route => /\/(writing|gallery)\/.+\/$/.test(route))])]
      .filter((route): route is string => !!route).map(probeRoute)) : undefined;
    return { ...result, ...receipt, access };
  });
}
