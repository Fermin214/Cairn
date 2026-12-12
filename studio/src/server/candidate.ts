import { randomUUID } from 'node:crypto';
import { closeSync, copyFileSync, createReadStream, existsSync, mkdirSync, openSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import type { Server } from 'node:http';
import { dirname, join, relative, sep } from 'node:path';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import { z } from 'zod';
import { parse, serialize } from 'parse5';
import type { DefaultTreeAdapterTypes as Html } from 'parse5';
import { contentAssetPath, operationId, repositoryRoot, splitMarkdown } from '@cairn/shared';
import { lookup } from 'mrmime';
import { PutObjectCommand } from '@aws-sdk/client-s3';
import { collections, isWritingCollection, writingPages } from '../contracts.ts';
import { assertInsideRoot, hash, identifier, readJson, readText, StudioError, writeJson, writeText } from './fs-utils.ts';
import { privateDirectory, readSettings } from './local-settings.ts';
import { mediaKey, r2Client, runFile } from './media.ts';
import { ContentStore } from './store.ts';
import { validate } from './publish.ts';
import { validateThemeFile } from './theme-colors.ts';

const root = join(repositoryRoot, 'site');
const require = createRequire(join(root, 'package.json'));
const wrangler = join(repositoryRoot, 'node_modules', 'wrangler', 'bin', 'wrangler.js');
const maxAssetBytes = 25 * 1024 * 1024;
const candidateDir = '.cairn/candidates';
const selection = z.object({ kind: z.enum(['articles', 'gallery']), id: identifier });
const accountId = z.string().regex(/^[a-f\d]{32}$/i);
export const candidateInput = z.strictObject({ worker: identifier.max(63), accountId: accountId.optional(),
  url: z.url({ protocol: /^https?$/ }).optional(), select: z.array(selection).default([]) });
const manifestSchema = z.object({ id: operationId, siteId: z.string(), worker: identifier, accountId: accountId.optional(),
  revision: z.string(), url: z.string(), paths: z.array(z.string()), routes: z.array(z.string()), media: z.array(z.string()),
  localMedia: z.record(z.string(), z.string()), program: z.string(), scope: z.literal('full'),
  omittedNowLinks: z.array(z.object({ nowId: z.string(), postId: z.string() })).default([]),
  r2: z.object({ accountId: z.string(), bucket: z.string(), publicBaseUrl: z.string(),
    uploads: z.array(z.object({ file: z.string(), objectKey: z.string() })) }).optional() });
type Manifest = z.infer<typeof manifestSchema>;
const deployReceipt = z.object({ type: z.literal('deploy'), worker_name: z.string(), version_id: z.string().min(1),
  targets: z.array(z.string()).default([]) });

const sourceRevision = (store: ContentStore, paths: string[]) => hash(JSON.stringify(paths.sort().map(path => {
  const file = store.path(path);
  if (!existsSync(file)) return [path, null];
  const stat = statSync(file);
  return [path, /\.md$|\.json$/.test(path) ? hash(readFileSync(file)) : [stat.size, stat.mtimeMs]];
})));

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
        if (Object.hasOwn(localMedia, attr.value)) attr.value = localMedia[attr.value];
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
        response.setHeader('Content-Security-Policy', "script-src 'self' 'unsafe-inline'; connect-src 'self'; frame-src 'none'");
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

async function withCandidateOperation<T>(store: ContentStore, operation: () => Promise<T>) {
  const lock = store.path('.cairn/candidate.lock');
  let descriptor: number;
  try { descriptor = openSync(lock, 'wx'); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new StudioError(409, '访客候选正在处理，请稍后再试');
    throw error;
  }
  try { return await operation(); }
  finally { closeSync(descriptor); rmSync(lock); }
}

export function prepareCandidate(store: ContentStore, preview: CandidatePreview, input: z.infer<typeof candidateInput>) {
  privateDirectory(store.root);
  return withCandidateOperation(store, () => buildCandidate(store, preview, input));
}

async function buildCandidate(store: ContentStore, preview: CandidatePreview, input: z.infer<typeof candidateInput>) {
  const id = randomUUID();
  const site = { ...store.site(), url: input.url ?? store.site().url };
  if (!site.url) throw new StudioError(400, '请指定候选的公开网址 --url');
  validateThemeFile(store.root);
  const r2 = readSettings(store.root).r2;
  const location = store.path(`${candidateDir}/${id}`);
  const frozen = new ContentStore(join(location, 'input'));
  const paths = ['site.json', 'theme.json', 'now.json'];
  const localMedia: Manifest['localMedia'] = {};
  const omittedDrafts = new Map<string, string>();
  const omittedNowLinks: Manifest['omittedNowLinks'] = [];
  const uploads: NonNullable<Manifest['r2']>['uploads'] = [];
  const copy = (path: string) => {
    paths.push(path);
    const source = readText(store.path(path));
    if (source === undefined) return;
    writeText(frozen.path(path), path.endsWith('.md') ? splitMarkdown(source).markdownText : source);
  };
  try {
    writeJson(frozen.path('site.json'), site);
    for (const page of writingPages) for (const path of store.files(page, 'index')) copy(path);
    for (const kind of collections) {
      if (kind === 'media') continue;
      const directory = store.path(kind);
      if (!existsSync(directory)) continue;
      for (const file of readdirSync(directory, { withFileTypes: true })) {
        if (isWritingCollection(kind) ? !file.isDirectory() : !file.isFile() || !file.name.endsWith('.json')) continue;
        const key = isWritingCollection(kind) ? file.name : file.name.slice(0, -5);
        const [meta, ...body] = store.files(kind, key);
        const raw = readJson(store.path(meta)) as { status?: string; id?: string };
        const selected = input.select.some(item => item.kind === kind && item.id === key);
        if (raw?.status === 'draft' && !selected) {
          if (kind === 'articles' && raw.id) omittedDrafts.set(raw.id, meta);
          continue;
        }
        paths.push(meta);
        writeJson(frozen.path(meta), selected ? { ...raw, status: 'published' } : raw);
        for (const path of body) copy(path);
      }
    }
    const now = store.get('now', 'index')!.data.filter(item => item.status === 'published');
    for (const item of now) {
      const path = item.postId && omittedDrafts.get(item.postId);
      if (!path) continue;
      paths.push(path);
      omittedNowLinks.push({ nowId: item.id, postId: item.postId! });
      delete item.postId;
    }
    writeJson(frozen.path('now.json'), now);
    for (const item of input.select) if (!frozen.get(item.kind, item.id)) throw new StudioError(404, `找不到作品 ${item.id}`);
    const references = new Set([...frozen.references().values()].flatMap(ids => [...ids]));
    for (const mediaId of references) {
      const entry = store.get('media', mediaId);
      if (!entry) throw new StudioError(400, `找不到媒体 ${mediaId}`);
      const item = entry.data;
      paths.push(`media/${mediaId}.json`);
      if (item.kind === 'video') references.add(item.posterMediaId);
      if (!('file' in item)) { writeJson(frozen.path(`media/${mediaId}.json`), { ...item, status: 'published' }); continue; }
      const { file, ...metadata } = item;
      const source = contentAssetPath(store.root, file, item.status === 'draft');
      paths.push(relative(store.root, source));
      if (!existsSync(source)) throw new StudioError(400, `找不到媒体文件 ${file}`);
      if (r2 && item.status === 'draft') {
        const objectKey = mediaKey(item);
        const url = `${r2.publicBaseUrl.replace(/\/$/, '')}/${objectKey.split('/').map(encodeURIComponent).join('/')}`;
        localMedia[url] = `/__cairn_media/${encodeURIComponent(file)}`;
        uploads.push({ file, objectKey });
        mkdirSync(join(location, 'r2'), { recursive: true });
        copyFileSync(source, join(location, 'r2', file));
        writeJson(frozen.path(`media/${mediaId}.json`), { ...metadata, url, objectKey, status: 'published' });
      } else {
        mkdirSync(frozen.path('assets'), { recursive: true });
        copyFileSync(source, frozen.path(`assets/${file}`));
        writeJson(frozen.path(`media/${mediaId}.json`), { ...item, status: 'published' });
      }
    }
    validate(frozen);
    const revision = sourceRevision(store, paths);
    const astroPackage = require.resolve('astro/package.json');
    const dist = join(location, 'dist');
    await runFile(process.execPath, [join(dirname(astroPackage), require(astroPackage).bin.astro), 'build', '--outDir', dist], {
      cwd: root, env: { ...process.env, CAIRN_CONTENT_DIR: frozen.root, CAIRN_PREVIEW_DRAFTS: '0', ASTRO_TELEMETRY_DISABLED: '1' },
    });
    const routes = checkAssetSizes(dist).filter(file => file.endsWith('.html') || file.endsWith('.xml'))
      .map(file => `/${file.replace(/index\.html$/, '')}`).sort();
    const manifest: Manifest = { id, siteId: hash(store.root), worker: input.worker, accountId: input.accountId, url: site.url,
      paths, revision, routes, media: [...references], localMedia, omittedNowLinks,
      r2: r2 && uploads.length ? { accountId: r2.accountId, bucket: r2.bucket, publicBaseUrl: r2.publicBaseUrl, uploads } : undefined,
      program: `Astro ${require(astroPackage).version}`, scope: 'full' };
    writeJson(join(location, 'candidate.json'), manifest);
    const address = await preview.start(store, manifest);
    for (const name of readdirSync(store.path(candidateDir))) if (name !== id && operationId.safeParse(name).success) {
      rmSync(store.path(`${candidateDir}/${name}`), { recursive: true, force: true });
    }
    return { ...candidateSummary(manifest), preview: address };
  } catch (error) { rmSync(location, { recursive: true, force: true }); throw error; }
}

function candidateSummary(manifest: Manifest) {
  const { id, siteId, worker, accountId, url, routes, media, scope, revision, program, omittedNowLinks, r2 } = manifest;
  return { id, siteId, worker, accountId, url, routes, media, scope, revision, program, omittedNowLinks, r2 };
}

export function candidateFor(store: ContentStore, id: string) {
  const path = store.path(`${candidateDir}/${operationId.parse(id)}/candidate.json`);
  if (!existsSync(path)) throw new StudioError(404, '找不到候选，请重新准备访客版');
  return manifestSchema.parse(readJson(path));
}

export async function applyCandidate(store: ContentStore, id: string, dryRun: boolean,
  confirm: (summary: ReturnType<typeof candidateSummary>) => Promise<boolean>,
  run: (file: string, args: string[], options: { cwd: string; env: NodeJS.ProcessEnv }) => Promise<{ stdout: string }> = runFile,
  makeR2 = r2Client) {
  const manifest = candidateFor(store, id);
  if (!dryRun && !manifest.accountId) throw new StudioError(400, '直发须先用 --account-id 指定 Cloudflare 账号并重新准备候选');
  if (!await confirm(candidateSummary(manifest))) throw new StudioError(403, '需要作者输入这次候选的完整 ID');
  return withCandidateOperation(store, async () => {
    const location = store.path(`${candidateDir}/${id}`);
    const dist = join(location, 'dist');
    if (manifest.siteId !== hash(store.root) || manifest.revision !== sourceRevision(store, manifest.paths) || !existsSync(dist)) {
      throw new StudioError(409, '候选引用的内容已变化，请重新准备并确认');
    }
    if (!dryRun && Object.keys(manifest.localMedia).length) {
      const r2 = readSettings(store.root).r2;
      if (!r2 || !manifest.r2 || r2.accountId !== manifest.r2.accountId || r2.bucket !== manifest.r2.bucket ||
          r2.publicBaseUrl !== manifest.r2.publicBaseUrl) {
        throw new StudioError(409, '候选的 R2 目标需要重新确认，请重新准备');
      }
      const client = makeR2(r2);
      try {
        for (const { file, objectKey } of manifest.r2.uploads) {
          await client.send(new PutObjectCommand({ Bucket: r2.bucket, Key: objectKey,
            Body: readFileSync(assertInsideRoot(join(location, 'r2'), file)), ContentType: lookup(file) }));
        }
      } finally { client.destroy(); }
    }
    const output = join(location, 'wrangler-result.jsonl');
    rmSync(output, { force: true });
    const { stdout } = await run(process.execPath, [wrangler, 'deploy', '--config', join(repositoryRoot, 'wrangler.jsonc'),
      '--assets', dist, '--name', manifest.worker, ...(dryRun ? ['--dry-run', '--outdir', join(location, 'wrangler')] : [])], {
      cwd: repositoryRoot, env: { ...process.env, WRANGLER_SEND_METRICS: 'false', WRANGLER_OUTPUT_FILE_PATH: output,
        ...(manifest.accountId ? { CLOUDFLARE_ACCOUNT_ID: manifest.accountId } : {}) },
    });
    const result = { id, worker: manifest.worker, dryRun, url: manifest.url, summary: stdout.trim() };
    if (dryRun) return result;
    const receipt = readText(output)?.trim().split('\n').map(line => deployReceipt.safeParse(JSON.parse(line)))
      .find(entry => entry.success)?.data;
    if (receipt?.worker_name !== manifest.worker) throw new StudioError(502, 'Wrangler 未返回该目标的部署版本，请在 Cloudflare 核对部署记录');
    return { ...result, versionId: receipt.version_id, targets: receipt.targets };
  });
}
