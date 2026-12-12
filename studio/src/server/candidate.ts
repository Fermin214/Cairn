import { randomUUID } from 'node:crypto';
import { copyFileSync, createReadStream, existsSync, linkSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import type { Server } from 'node:http';
import { basename, dirname, join, relative, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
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
import { accountIdSchema, cfEntrypoint, cfEnvironment, cfError, cfProfile, cloudVersion, workersAddress } from './cloudflare.ts';
import { freezeContent, publicationChanges, publicationSelection, publicationStatus, recordReceipt, selectionRevision, snapshot, snapshotPath } from './publication-state.ts';
import type { Receipt, Selection } from './publication-state.ts';
import { assertInsideRoot, hash, identifier, readJson, readText, StudioError, writeJson, writeText } from './fs-utils.ts';
import { privateDirectory, readSettings } from './local-settings.ts';
import { r2Client, runFile } from './media.ts';
import { ContentStore } from './store.ts';
import { validate } from './publish.ts';
import { validationMessage } from './validation.ts';
import { validateThemeFile } from './theme-colors.ts';

const root = join(repositoryRoot, 'site');
const require = createRequire(join(root, 'package.json'));
const maxAssetBytes = 25 * 1024 * 1024;
const candidateDir = '.cairn/candidates';
export const candidateInput = z.strictObject({ worker: identifier.max(63), accountId: accountIdSchema.optional(),
  url: z.url({ protocol: /^https?$/ }).optional(), select: z.array(publicationSelection).default([]), full: z.boolean().optional() });
export type CandidateInput = z.infer<typeof candidateInput>;
const manifestSchema = z.object({ id: operationId, siteId: z.string(), worker: identifier, accountId: accountIdSchema.optional(),
  revision: z.string(), url: z.string(), dependencies: z.array(z.string()), select: z.array(publicationSelection),
  baseline: z.string().optional(), onlineVersion: z.string().optional(), routes: z.array(z.string()), media: z.array(z.string()), blobs: z.array(z.string()),
  localMedia: z.record(z.string(), z.string()), program: z.string(), scope: z.enum(['full', 'selected']),
  changes: z.array(publicationSelection.extend({ label: z.string(), action: z.enum(['add', 'update', 'remove']), impact: z.string().optional() })),
  removedRoutes: z.array(z.string()), addedRoutes: z.array(z.string()),
  omittedNowLinks: z.array(z.object({ nowId: z.string(), postId: z.string() })),
  r2: z.object({ accountId: z.string(), bucket: z.string(), publicBaseUrl: z.string(),
    uploads: z.array(z.object({ file: z.string(), objectKey: z.string(), id: z.string() })) }).optional() });
type Manifest = z.infer<typeof manifestSchema>;
const blobDir = '.cairn/public/blobs';
export const cachedMediaPath = (store: ContentStore, id: string, objectKey: string) => store.path(`.cairn/media-cache/${identifier.parse(id)}/${hash(objectKey)}/${basename(objectKey)}`);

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

export class CandidatePreview {
  private server?: Server;
  async start(store: ContentStore, manifest: Manifest) {
    await this.stop();
    const dist = store.path(`${candidateDir}/${manifest.id}/dist`);
    const r2 = store.path(`${candidateDir}/${manifest.id}/r2`);
    const server = createServer((request, response) => {
      try {
        if (!/^127\.0\.0\.1:\d+$/.test(request.headers.host ?? '') || !['GET', 'HEAD'].includes(request.method ?? '')) {
          response.writeHead(403).end(); return;
        }
        const pathname = decodeURIComponent(new URL(request.url!, 'http://127.0.0.1').pathname);
        const mapped = pathname.startsWith('/__cairn_media/');
        let file = assertInsideRoot(mapped ? r2 : dist, mapped ? pathname.slice('/__cairn_media/'.length) : `.${pathname}`);
        if (statSync(file, { throwIfNoEntry: false })?.isDirectory()) {
          if (!pathname.endsWith('/')) { response.writeHead(308, { Location: `${encodeURI(pathname)}/` }).end(); return; }
          file = join(file, 'index.html');
        }
        const found = statSync(file, { throwIfNoEntry: false })?.isFile();
        if (!found) file = join(dist, '404.html');
        response.setHeader('Content-Security-Policy', "script-src 'self' 'unsafe-inline'; connect-src 'self'; frame-src 'none'; img-src 'self' data:; media-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self' data:");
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
  const full = input.full ?? (!base && !input.select.length);
  const useWorkingAddress = !base || full || input.select.some(item => item.kind === 'site' && item.id === 'address');
  const configuredAddress = useWorkingAddress ? store.site().url : base.receipt.url;
  const url = input.url ?? (configuredAddress || (input.accountId ? await workersAddress(input.accountId, input.worker) : undefined));
  if (!url) throw new StudioError(400, '请先连接 Cloudflare，或为本机演练填写一个公开网址。');
  if (!base && !full && publicationStatus(store).state !== 'new') throw new StudioError(409, '缺少该目标的上线快照，请先整站发布建立基线');
  const allChanges = publicationChanges(store, base?.store);
  const selections = input.select;
  const tracked = full ? allChanges.map(({ kind, id, part }) => ({ kind, id, part })) : selections;
  const changes = full ? allChanges.filter(item => !item.draft || selections.some(selected => selected.kind === item.kind && selected.id === item.id))
    : selections.flatMap(selected => allChanges.filter(item => item.kind === selected.kind && item.id === selected.id && (!selected.part || item.part === selected.part)));
  if (full && !base) changes.unshift({ kind: 'site', id: 'identity', label: '整站首发与建档', action: 'add' });
  if (base && url !== base.receipt.url && !changes.some(item => item.kind === 'site' && item.id === 'address')) changes.push({ kind: 'site', id: 'address', label: '公开网址', action: 'update', impact: '所有页面、订阅和站点地图' });
  if (input.accountId && online && !full && onlineVersion !== base?.receipt.versionId) {
    throw new StudioError(409, '线上已有同名 Worker，或线上版本已变化。请换个 Worker 名称，或勾选整站发布。');
  }
  const r2 = readSettings(store.root).r2;
  const location = store.path(`${candidateDir}/${id}`);
  const frozen = new ContentStore(join(location, 'input'));
  const dependencies = new Set<string>();
  const fingerprints = new Set<string>();
  const localMedia: Manifest['localMedia'] = {};
  const omittedNowLinks: Manifest['omittedNowLinks'] = [];
  const uploads: NonNullable<Manifest['r2']>['uploads'] = [];
  try {
    freezeContent(store, frozen, base?.store, selections, full, url);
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
    const publicMedia = new Set([...sources].flatMap(([path, ids]) => {
      const [folder, page] = path.split('/');
      const section = sections[(folder === 'pages' ? page : folder) as keyof typeof sections];
      return section && !sectionVisibility(site, section).public ? [] : [...ids];
    }));
    for (const mediaId of publicMedia) {
      const media = (!full ? base?.store.get('media', mediaId) : undefined) ?? store.get('media', mediaId);
      if (media?.data.kind === 'video') publicMedia.add(media.data.posterMediaId);
    }
    for (const field of ['articleCategories', 'albumCategories'] as const) {
      for (const category of site[field]) if (baseSite && !baseSite[field].some(item => item.id === category.id) &&
          !selections.some(item => item.kind === 'site' && item.id === 'categories') && !full) {
        changes.push({ kind: 'site', id: 'categories', label: category.label.zh ?? category.label.en ?? category.id, action: 'add', impact: '选发作品需要这个分类' });
      }
    }
    for (const mediaId of references) {
      const old = !full ? base?.store.get('media', mediaId) : undefined;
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
      if (r2 && publicMedia.has(mediaId) && (item.status === 'draft' || old && !base?.receipt.media.includes(mediaId))) {
        const objectKey = `media/${hash(readFileSync(source))}/${file}`;
        const url = `${r2.publicBaseUrl.replace(/\/$/, '')}/${objectKey.split('/').map(encodeURIComponent).join('/')}`;
        const staged = `${mediaId}/${file}`;
        localMedia[url] = `/__cairn_media/${mediaId}/${encodeURIComponent(file)}`;
        uploads.push({ file: staged, objectKey, id: mediaId });
        fingerprints.add(placeBlob(store, source, join(location, 'r2', staged)));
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
    const visibleFiles = new Set([...publicMedia].flatMap(id => {
      const item = frozen.get('media', id)?.data;
      return item && 'file' in item ? [item.file] : [];
    }));
    for (const id of references) {
      const item = frozen.get('media', id)?.data;
      if (item && 'file' in item && !visibleFiles.has(item.file)) rmSync(join(dist, 'assets', item.file), { force: true });
    }
    const routes = checkAssetSizes(dist).filter(file => file.endsWith('.html') || file.endsWith('.xml'))
      .map(file => `/${file.replace(/index\.html$/, '')}`).sort();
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
      select: tracked, dependencies: [...dependencies], revision, routes, media: [...publicMedia], localMedia, omittedNowLinks,
      baseline: saved?.receipt.versionId, onlineVersion, changes, removedRoutes: earlierRoutes.filter(route => !routes.includes(route)),
      addedRoutes: routes.filter(route => !earlierRoutes.includes(route)), blobs: [...fingerprints],
      r2: r2 && uploads.length ? { accountId: r2.accountId, bucket: r2.bucket, publicBaseUrl: r2.publicBaseUrl, uploads } : undefined,
      program, scope: full ? 'full' : 'selected' };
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
    { kind: 'theme', id: 'appearance' }, { kind: 'theme', id: 'css' }] : select, dependencies);
}

function candidateSummary({ dependencies, select, blobs, localMedia, ...summary }: Manifest) { return summary; }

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

export async function applyCandidate(store: ContentStore, id: string, dryRun: boolean,
  confirm: (summary: ReturnType<typeof candidateSummary>) => Promise<boolean>,
  run: (file: string, args: string[], options: { cwd: string; env: NodeJS.ProcessEnv }) => Promise<{ stdout: string }> = runFile,
  makeR2 = r2Client, version: typeof cloudVersion = cloudVersion) {
  const manifest = candidateFor(store, id);
  if (!dryRun && !manifest.accountId) throw new StudioError(400, '请先连接 Cloudflare，再准备访客版');
  if (!await confirm(candidateSummary(manifest))) throw new StudioError(403, '需要作者输入这次候选的完整 ID');
  return withCandidateOperation(store, async () => {
    const location = store.path(`${candidateDir}/${id}`);
    const dist = join(location, 'dist');
    const base = snapshot(store, manifest.accountId, manifest.worker);
    if (manifest.siteId !== hash(store.root) || manifest.baseline !== base?.receipt.versionId ||
        manifest.revision !== selectedRevision(store, manifest.select, manifest.dependencies, manifest.scope === 'full') || !existsSync(dist)) {
      throw new StudioError(409, '候选引用的内容已变化，请重新准备并确认');
    }
    if (!dryRun && run === runFile) {
      const online = await version(manifest.accountId!, manifest.worker);
      if (online !== manifest.onlineVersion) throw new StudioError(409, '线上版本已变化，请重新准备访客版并核对目标。');
    }
    const frozen = new ContentStore(join(location, 'input'));
    const mediaBefore = new Map(manifest.media.map(id => [id, readText(store.path(`media/${id}.json`))]));
    if (!dryRun && manifest.r2) {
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
    let stdout: string;
    try {
      ({ stdout } = await run(process.execPath, [cfEntrypoint, 'deploy', dist, '--profile', cfProfile,
        '--message', `Cairn ${id}`, ...(dryRun ? ['--dry-run'] : [])], {
        cwd: location, env: cfEnvironment(manifest.accountId, manifest.worker),
      }));
    } catch (error) { throw cfError(error); }
    const result = { id, worker: manifest.worker, dryRun, url: manifest.url };
    if (dryRun) return { ...result, summary: stdout.trim() };
    const versionId = stdout.match(/Current Version ID:\s*([a-f0-9-]{36})/i)?.[1];
    if (!versionId || !/Deploy complete/.test(stdout)) throw new StudioError(502, 'Cloudflare 未返回成功部署回执，请先到控制台核对这个 Worker 的部署记录。');
    const receipt: Receipt = { id, worker: manifest.worker, accountId: manifest.accountId!, url: manifest.url, versionId,
      program: manifest.program, time: new Date().toISOString(), routes: manifest.routes, media: manifest.media };
    const path = store.path(snapshotPath(receipt.accountId, receipt.worker));
    mkdirSync(path, { recursive: true });
    rmSync(join(path, 'input'), { recursive: true, force: true });
    renameSync(frozen.root, join(path, 'input'));
    recordReceipt(store, receipt);
    for (const { file, objectKey, id } of manifest.r2?.uploads ?? []) {
      const cache = cachedMediaPath(store, id, objectKey);
      mkdirSync(dirname(cache), { recursive: true });
      if (!existsSync(cache)) linkSync(join(location, 'r2', file), cache);
    }
    const published = new ContentStore(join(path, 'input'));
    for (const id of manifest.media) {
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
    for (const item of manifest.select) {
      if (item.part || (item.kind !== 'articles' && item.kind !== 'gallery')) continue;
      const current = store.get(item.kind, item.id);
      const online = published.get(item.kind, item.id);
      if (current?.data.status === 'draft' && online && JSON.stringify({ ...current.data, status: 'published' }) === JSON.stringify(online.data) &&
          Object.entries(current.body ?? {}).every(([locale, body]) => splitMarkdown(body ?? '').markdownText.trimEnd() === (online.body?.[locale as 'zh' | 'en'] ?? '').trimEnd())) {
        store.save(item.kind, item.id, { data: online.data });
      }
    }
    const files = new Set(store.list('media').flatMap(({ data }) => 'file' in data ? [data.file] : []));
    const staging = store.path('.cairn/media-staging');
    if (existsSync(staging)) for (const file of readdirSync(staging, { withFileTypes: true })) {
      if (file.isFile() && !files.has(file.name)) rmSync(join(staging, file.name), { force: true });
    }
    rmSync(location, { recursive: true, force: true });
    sweepBlobs(store);
    const access = run === runFile ? await Promise.all([...new Set(['/', manifest.addedRoutes.find(route => /\/(writing|gallery)\/.+\/$/.test(route))])]
      .filter((route): route is string => !!route).map(async route => {
        try { return { route, ok: (await fetch(new URL(route, receipt.url), { method: 'HEAD', signal: AbortSignal.timeout(5000) })).ok }; }
        catch { return { route, ok: false }; }
      })) : undefined;
    return { ...result, ...receipt, access };
  });
}
