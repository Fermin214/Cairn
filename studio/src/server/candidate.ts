import { randomUUID } from 'node:crypto';
import { copyFileSync, createReadStream, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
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
import { collections, isWritingCollection, writingPages } from '../contracts.ts';
import { assertInsideRoot, hash, identifier, readJson, readText, StudioError, writeJson, writeText } from './fs-utils.ts';
import { privateDirectory, readSettings } from './local-settings.ts';
import { mediaKey } from './media.ts';
import { ContentStore } from './store.ts';
import { validate } from './publish.ts';
import { validateThemeFile } from './theme-colors.ts';
import { runFile } from './media.ts';

const root = join(repositoryRoot, 'site');
const require = createRequire(join(root, 'package.json'));
const wrangler = join(repositoryRoot, 'node_modules', 'wrangler', 'bin', 'wrangler.js');
const maxAssetBytes = 25 * 1024 * 1024;
const candidateDir = '.cairn/candidates';
const selection = z.object({ kind: z.enum(['articles', 'gallery']), id: identifier });
export const candidateInput = z.strictObject({ worker: identifier.max(63), accountId: z.string().regex(/^[a-f\d]{32}$/i).optional(),
  url: z.url({ protocol: /^https?$/ }).optional(), select: z.array(selection).default([]) });
const manifestSchema = z.object({ id: operationId, siteId: z.string(), worker: identifier, accountId: z.string().optional(),
  revision: z.string(), url: z.string(), paths: z.array(z.string()), routes: z.array(z.string()), media: z.array(z.string()),
  localMedia: z.record(z.string(), z.string()), program: z.string(), scope: z.literal('full') });
type Manifest = z.infer<typeof manifestSchema>;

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

export async function prepareCandidate(store: ContentStore, preview: CandidatePreview, input: z.infer<typeof candidateInput>) {
  const id = randomUUID();
  const site = { ...store.site(), url: input.url ?? store.site().url };
  if (!site.url) throw new StudioError(400, '请指定候选的公开网址 --url');
  validateThemeFile(store.root);
  const r2 = readSettings(store.root).r2;
  privateDirectory(store.root);
  const location = store.path(`${candidateDir}/${id}`);
  const frozen = new ContentStore(join(location, 'input'));
  const paths = ['site.json', 'theme.json', 'now.json'];
  const localMedia: Manifest['localMedia'] = {};
  const copy = (path: string) => {
    paths.push(path);
    const source = readText(store.path(path));
    if (source === undefined) return;
    writeText(frozen.path(path), path.endsWith('.md') ? splitMarkdown(source).markdownText : source);
  };
  try {
    writeJson(frozen.path('site.json'), site);
    writeJson(frozen.path('now.json'), store.get('now', 'index')!.data.filter(item => item.status === 'published'));
    for (const page of writingPages) for (const path of store.files(page, 'index')) copy(path);
    for (const kind of collections) {
      if (kind === 'media') continue;
      const directory = store.path(kind);
      if (!existsSync(directory)) continue;
      for (const file of readdirSync(directory, { withFileTypes: true })) {
        if (isWritingCollection(kind) ? !file.isDirectory() : !file.isFile() || !file.name.endsWith('.json')) continue;
        const key = isWritingCollection(kind) ? file.name : file.name.slice(0, -5);
        const [meta, ...body] = store.files(kind, key);
        const raw = readJson(store.path(meta)) as { status?: string };
        const selected = input.select.some(item => item.kind === kind && item.id === key);
        if (raw?.status === 'draft' && !selected) continue;
        paths.push(meta);
        writeJson(frozen.path(meta), selected ? { ...raw, status: 'published' } : raw);
        for (const path of body) copy(path);
      }
    }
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
      paths, revision, routes, media: [...references], localMedia, program: `Astro ${require(astroPackage).version}`, scope: 'full' };
    writeJson(join(location, 'candidate.json'), manifest);
    const address = await preview.start(store, manifest);
    for (const name of readdirSync(store.path(candidateDir))) if (name !== id && operationId.safeParse(name).success) {
      rmSync(store.path(`${candidateDir}/${name}`), { recursive: true, force: true });
    }
    return { ...candidateSummary(manifest), preview: address };
  } catch (error) { rmSync(location, { recursive: true, force: true }); throw error; }
}

function candidateSummary(manifest: Manifest) {
  const { id, siteId, worker, accountId, url, routes, media, scope, revision, program } = manifest;
  return { id, siteId, worker, accountId, url, routes, media, scope, revision, program };
}

export function candidateFor(store: ContentStore, id: string) {
  const path = store.path(`${candidateDir}/${operationId.parse(id)}/candidate.json`);
  if (!existsSync(path)) throw new StudioError(404, '找不到候选，请重新准备访客版');
  return manifestSchema.parse(readJson(path));
}

export async function dryRunCandidate(store: ContentStore, id: string, confirm: (summary: ReturnType<typeof candidateSummary>) => Promise<boolean>) {
  const manifest = candidateFor(store, id);
  if (!await confirm(candidateSummary(manifest))) throw new StudioError(403, '需要作者输入这次候选的完整 ID');
  if (manifest.siteId !== hash(store.root) || manifest.revision !== sourceRevision(store, manifest.paths)) {
    throw new StudioError(409, '候选引用的内容已变化，请重新准备并确认');
  }
  const location = store.path(`${candidateDir}/${id}`);
  const { stdout } = await runFile(process.execPath, [wrangler, 'deploy', '--dry-run', '--config', join(repositoryRoot, 'wrangler.jsonc'),
    '--assets', join(location, 'dist'), '--outdir', join(location, 'wrangler'), '--name', manifest.worker], {
    cwd: repositoryRoot, env: { ...process.env, WRANGLER_SEND_METRICS: 'false' },
  });
  return { id, worker: manifest.worker, dryRun: true, summary: stdout.trim() };
}
