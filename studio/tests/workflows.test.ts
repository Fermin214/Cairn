import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, truncateSync, utimesSync, writeFileSync } from 'node:fs';
import { execFile, execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { buffer } from 'node:stream/consumers';
import type { Readable } from 'node:stream';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { DeleteObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { contrast, missingImageUrl, parseMarkdownFile, parsePreferences, resolveHomeConfig, siteAuthor, siteSchema, themeCss, validateTheme, writeBundleFile } from '@cairn/shared';
import { exampleContentDirectory, loadContent, repositoryRoot } from '@cairn/shared/node';
import { createApp } from '../src/server/app.ts';
import { CloudflareClient, startCfLogin } from '../src/server/cloudflare.ts';
import { hash, publishLockFile, readJson, StudioError, withEditLock, withPublishLock, writeJson, writeText } from '../src/server/fs-utils.ts';
import { readPreferences, savePreferences } from '../src/server/preferences.ts';
import { ContentStore } from '../src/server/store.ts';
import { colorsFromHero } from '../src/server/appearance.ts';
import { readSettings, saveSettings } from '../src/server/local-settings.ts';
import { MediaLibrary } from '../src/server/media.ts';
import { overview } from '../src/server/overview.ts';
import { checkAssetSizes, executePublish, planPublish, preparePublish } from '../src/server/publish.ts';
import { publicationReceipts, writePublicationReceipts } from '../src/server/receipt.ts';
import { initializeWorkspace } from '../src/server/workspace.ts';
import { ObsidianMigration } from '../src/server/migration.ts';

vi.mock('node:child_process', { spy: true });

let root: string;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'cairn-workflows-')); });
afterEach(() => rmSync(root, { recursive: true, force: true }));

const target = { accountId: 'a'.repeat(32), worker: 'cairn' };
const version = '19cf36aa-4536-4afb-8947-84498b449a26';

async function consumeUpload(command: unknown) {
  if (!(command instanceof PutObjectCommand)) throw new Error('Expected an R2 upload');
  await buffer(command.input.Body as Readable);
  return {};
}

it('recovers edit and publish locks left by an exited process', async () => {
  const pid = Number(execFileSync(process.execPath, ['-p', 'process.pid'], { encoding: 'utf8' }));
  for (const [file, acquire] of [['.cairn/edit.lock', withEditLock], [publishLockFile, withPublishLock]] as const) {
    const lock = join(root, file);
    writeJson(lock, { pid, createdAt: Date.now(), token: 'exited' });
    await acquire(root, async () => {
      expect(readJson(lock)).toEqual({ pid: process.pid, createdAt: expect.any(Number), token: expect.stringMatching(/^[a-f0-9]{16}$/) });
    });
    expect(existsSync(lock)).toBe(false);
  }
});

it('serializes stale publish lock recovery and keeps a lock acquired by another process', async () => {
  const lock = join(root, publishLockFile);
  const recovery = join(dirname(lock), '.lock-recovery');
  const pid = Number(execFileSync(process.execPath, ['-p', 'process.pid'], { encoding: 'utf8' }));
  const stale = { pid, createdAt: Date.now(), token: 'exited' };
  const live = { pid: process.pid, createdAt: Date.now(), token: 'live' };
  writeJson(lock, stale);
  mkdirSync(recovery);
  await expect(withPublishLock(root, async () => {})).rejects.toMatchObject({ statusCode: 409 });
  expect(readJson(lock)).toEqual(stale);
  rmSync(recovery, { recursive: true });

  const probe = vi.spyOn(process, 'kill').mockImplementationOnce(() => {
    writeJson(lock, live);
    throw Object.assign(new Error('process exited'), { code: 'ESRCH' });
  });
  try { await expect(withPublishLock(root, async () => {})).rejects.toMatchObject({ statusCode: 409 }); }
  finally { probe.mockRestore(); }
  expect(readJson(lock)).toEqual(live);
  expect(existsSync(recovery)).toBe(false);
});

it('preserves live edit and publish locks regardless of age', async () => {
  const live = { pid: process.pid, createdAt: 0, token: 'live' };
  const edit = join(root, '.cairn/edit.lock');
  const publish = join(root, publishLockFile);
  writeJson(edit, live);
  writeJson(publish, live);
  const run = vi.fn(async () => {});
  await expect(withPublishLock(root, run)).rejects.toMatchObject({ statusCode: 409 });
  await expect(withEditLock(root, run)).rejects.toMatchObject({ statusCode: 409, code: 'edit_locked' });
  expect(run).not.toHaveBeenCalled();
  expect(readJson(edit)).toEqual(live);
  expect(readJson(publish)).toEqual(live);
});

it('gives fresh empty locks time to initialize and recovers stale empty locks', async () => {
  const lock = join(root, publishLockFile);
  mkdirSync(dirname(lock), { recursive: true });
  writeFileSync(lock, '');
  await expect(withPublishLock(root, async () => {})).rejects.toMatchObject({ statusCode: 409 });
  expect(readFileSync(lock, 'utf8')).toBe('');
  const stale = new Date(Date.now() - 5000);
  utimesSync(lock, stale, stale);
  await expect(withPublishLock(root, async () => 'acquired')).resolves.toBe('acquired');
  expect(existsSync(lock)).toBe(false);
});

it('leaves a replaced publish lock in place when releasing', async () => {
  const lock = join(root, publishLockFile);
  const replacement = { pid: process.pid, createdAt: Date.now(), token: 'replacement' };
  await withPublishLock(root, async () => writeJson(lock, replacement));
  expect(readJson(lock)).toEqual(replacement);
});

it('atomically overwrites workspace text and JSON without leaving temporary files', () => {
  const directory = join(root, '内容 文件');
  const text = join(directory, '正文.md');
  const json = join(directory, '站点.json');
  writeText(text, '原文');
  writeText(text, '新文\r\n正文');
  writeJson(json, { name: '旧名' });
  writeJson(json, { name: '新名' });
  expect(readFileSync(text, 'utf8')).toBe('新文\n正文');
  expect(readJson(json)).toEqual({ name: '新名' });
  expect(() => writeText(directory, '不能覆盖目录')).toThrow();
  expect(readdirSync(root)).toEqual(['内容 文件']);
  expect(readdirSync(directory).sort()).toEqual(['正文.md', '站点.json']);
});

it.skipIf(process.platform === 'win32')('preserves POSIX file permissions and creates local settings with mode 0600', () => {
  const settings = join(root, '.cairn', 'local-settings.json');
  saveSettings(root, { translation: { baseUrl: 'https://example.test', apiKey: 'fixture', model: 'fixture' } });
  expect(statSync(settings).mode & 0o777).toBe(0o600);
  saveSettings(root, { translation: { ...readSettings(root).translation!, apiKey: 'updated' } });
  expect(statSync(settings).mode & 0o777).toBe(0o600);
  expect(readSettings(root).translation?.apiKey).toBe('updated');

  const text = join(root, 'note.md');
  writeText(text, '原文');
  chmodSync(text, 0o664);
  writeText(text, '新文');
  expect(statSync(text).mode & 0o777).toBe(0o664);
});

it('ignores temporary workspace files during invalidation and remote media enumeration', () => {
  const store = new ContentStore(root, true);
  const version = store.version;
  expect(store.invalidate('articles/hello/.index.md.1234.abcd.tmp')).toBeUndefined();
  expect(store.version).toBe(version);
  const item = { id: 'old', objectKey: 'media/old.webp', url: 'https://media.example/media/old.webp' };
  store.writeJson('.cairn/remote-media/old.json', item);
  store.writeText('.cairn/remote-media/.old.json.1234.abcd.tmp', '{');
  store.writeText('.cairn/remote-media/.ignored.json', '{');
  expect(new MediaLibrary(store, false).remoteItems()).toMatchObject([item]);
});

it('starts cairn OAuth without inheriting global API credentials', async () => {
  vi.stubEnv('CLOUDFLARE_API_TOKEN', 'other-project');
  vi.stubEnv('CF_API_KEY', 'other-project-key');
  const child = vi.mocked(execFile).mockImplementationOnce((_file, _args, _options, callback) => {
    callback?.(null, '', '');
    return {} as ReturnType<typeof execFile>;
  });
  try {
    await startCfLogin('browser', () => {}).done;
    const [, args, options] = child.mock.lastCall!;
    expect(args).toEqual(expect.arrayContaining(['auth', 'create', 'cairn']));
    expect(options?.env).toBeDefined();
    expect(options?.env).not.toHaveProperty('CLOUDFLARE_API_TOKEN');
    expect(options?.env).not.toHaveProperty('CF_API_KEY');
    expect(process.env.CLOUDFLARE_API_TOKEN).toBe('other-project');
  } finally { vi.unstubAllEnvs(); }
});

it('shares one in-flight OAuth token request across parallel Cloudflare checks', async () => {
  const readToken = vi.fn().mockResolvedValueOnce(undefined).mockResolvedValueOnce('renewed-token');
  vi.doMock('@cloudflare/workers-auth/cf', () => ({ createCfAuth: () => ({
    setProfile: vi.fn(), readAuthCredentials: () => ({ oauth_token: 'expired-token' }), getOAuthTokenFromLocalState: readToken,
  }) }));
  const fetcher = vi.fn<typeof fetch>(async (input, init) => {
    expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer renewed-token');
    if (String(input).includes('/workers/workers/')) return Response.json({ success: false, errors: [{ code: 10007 }] }, { status: 404 });
    return Response.json({ success: true, result: [] });
  });
  const cloud = new CloudflareClient(fetcher);
  const checks = () => [cloud.listAccounts(), cloud.inspectWorker(target.accountId, target.worker)] as const;
  try {
    const failed = await Promise.allSettled(checks());
    expect(failed).toEqual(Array(2).fill({ status: 'rejected', reason: expect.objectContaining({ statusCode: 401 }) }));
    expect(readToken).toHaveBeenCalledTimes(1);
    expect(fetcher).not.toHaveBeenCalled();
    await expect(Promise.all(checks())).resolves.toEqual([[], undefined]);
    expect(readToken).toHaveBeenCalledTimes(2);
    expect(fetcher).toHaveBeenCalledTimes(3);
  } finally { vi.doUnmock('@cloudflare/workers-auth/cf'); }
});

it.each(['empty', 'single', 'batch'] as const)('uploads static assets with a %s session', async mode => {
  const uploads: string[] = [];
  const manifest = new Map([
    ['index.html', '<h1>Cairn</h1>'],
    ['404.html', '<h1>404</h1>'],
    ['_redirects', '/old/ / 301\n'],
    ['_headers', '/_astro/*\n  Cache-Control: public, max-age=31536000, immutable\n'],
  ]);
  const files = new Map([...manifest].map(([name, text]) => {
    const path = join(root, name);
    writeFileSync(path, text);
    return [name, path];
  }));
  const token = `header.${Buffer.from(JSON.stringify({ wrangler_single_asset_uploads: mode === 'single' })).toString('base64url')}.signature`;
  let digests: string[] = [];
  const subdomainRequests: unknown[] = [];
  const cloud = new CloudflareClient(async (input, init) => {
    const path = new URL(String(input)).pathname;
    const headers = new Headers(init?.headers);
    if (path.endsWith('/assets-upload-session')) {
      expect(headers.get('Authorization')).toBe('Bearer oauth-fixture');
      const { manifest } = JSON.parse(String(init?.body));
      expect(Object.keys(manifest)).toEqual(['/index.html', '/404.html']);
      expect(manifest['/index.html'].size).toBe(14);
      digests = Object.values<{ hash: string }>(manifest).map(entry => entry.hash);
      return Response.json({ success: true, result: { jwt: token,
        buckets: mode === 'empty' ? [] : mode === 'single' ? [digests] : digests.map(hash => [hash]) } });
    }
    if (path.includes('/assets/upload')) {
      expect(headers.get('Authorization')).toBe(`Bearer ${token}`);
      if (mode === 'single') {
        const hash = path.split('/').at(-1)!;
        expect(await (init!.body as Blob).text()).toBe([...manifest.values()][digests.indexOf(hash)]);
        uploads.push(hash);
      } else {
        expect(new URL(String(input)).search).toBe('?base64=true');
        const [[hash, file]] = [...(init!.body as FormData)] as [string, File][];
        expect(Buffer.from(await file.text(), 'base64').toString()).toBe([...manifest.values()][digests.indexOf(hash)]);
        uploads.push(hash);
      }
      return Response.json({ success: true, result: uploads.length === 2 ? { jwt: 'completed' } : {} });
    }
    if (path.endsWith('/subdomain')) {
      subdomainRequests.push(JSON.parse(String(init?.body)));
      return Response.json({ success: true, result: {} });
    }
    expect(init?.method).toBe('PUT');
    expect(JSON.parse(String((init!.body as FormData).get('metadata'))).assets).toEqual({ jwt: mode === 'empty' ? token : 'completed',
      config: {
        html_handling: 'force-trailing-slash',
        not_found_handling: '404-page',
        _redirects: '/old/ / 301\n',
        _headers: '/_astro/*\n  Cache-Control: public, max-age=31536000, immutable\n',
      } });
    return Response.json({ success: true, result: { deployment_id: version } });
  }, async () => 'oauth-fixture');
  await expect(cloud.deployStaticAssets(target.accountId, target.worker, files, async () => {})).resolves.toBe(version.replaceAll('-', ''));
  if (mode === 'empty') {
    await cloud.enableWorkersDev(target.accountId, target.worker, true);
    await cloud.enableWorkersDev(target.accountId, target.worker, false);
    expect(subdomainRequests).toEqual([{ enabled: true, previews_enabled: false }, { enabled: true, previews_enabled: false }]);
  }
  expect(uploads.sort()).toEqual(mode === 'empty' ? [] : digests.sort());
});

it('confirms the on-disk publication before the workspace watcher updates cached content', async () => {
  const directory = initializeWorkspace({ directory: root, site: { name: '松间', bilingual: false, url: 'https://example.test' } });
  const cached = new ContentStore(directory, true);
  const old = planPublish(cached, target);
  writeJson(cached.path('site.json'), { ...cached.site(), name: '外部修改' });
  const cloud = new CloudflareClient();
  vi.spyOn(cloud, 'inspectWorker').mockResolvedValue(undefined);
  expect(planPublish(cached, target).contentDigest).toBe(old.contentDigest);
  const confirmed = await preparePublish(cached, target, cloud);
  expect(confirmed.contentDigest).not.toBe(old.contentDigest);
  expect(confirmed.contentDigest).toBe(planPublish(new ContentStore(directory), target).contentDigest);
});

it('verifies all four publish target states and rejects a stale replacement confirmation', async () => {
  const store = new ContentStore(initializeWorkspace({ directory: root, site: { name: '松间', bilingual: false, url: 'https://example.test' } }));
  const receiptVersion = version.replaceAll('-', '');
  const key = `${target.accountId}:${target.worker}`;
  writePublicationReceipts(store, { lastTarget: key, targets: { [key]: { ...target, versionId: receiptVersion,
    defaultUrl: false, url: store.site().url, publishedAt: '2026-12-12', items: {}, remoteObjectKeys: [] } } });
  let exists = false;
  let authorized = true;
  let offline = false;
  let metadataError = false;
  let workerId = 'worker-a';
  let changeDuringUpload = false;
  let loseIdentityDuringUpload = false;
  let deployments = [{ id: 'deployment-a', versions: [{ version_id: version, percentage: 100 }] }];
  const putWorker = vi.fn(() => Response.json({ success: true, result: { deployment_id: version } }));
  const fetcher = vi.fn<typeof fetch>(async (input, init) => {
    const path = new URL(String(input)).pathname;
    if (path.endsWith('/assets-upload-session')) {
      const { manifest } = JSON.parse(String(init?.body));
      return Response.json({ success: true, result: { jwt: 'fixture-assets', buckets: [[manifest['/index.html'].hash]] } });
    }
    if (path.endsWith('/assets/upload')) {
      if (changeDuringUpload) deployments[0].versions = [{ version_id: 'other-publish', percentage: 100 }];
      if (loseIdentityDuringUpload) metadataError = true;
      return Response.json({ success: true, result: { jwt: 'fixture-completion' } });
    }
    if (init?.method === 'PUT') return putWorker();
    if (path.endsWith('/subdomain')) {
      if (init?.method === 'POST') expect(JSON.parse(String(init.body))).toEqual({ enabled: false, previews_enabled: false });
      return Response.json({ success: true, result: { enabled: false, previews_enabled: false } });
    }
    if (offline) throw new TypeError('offline');
    if (path.includes('/workers/workers/')) return metadataError
      ? Response.json({ success: false }, { status: 503 })
      : exists ? Response.json({ success: true, result: { id: workerId, name: path.split('/').at(-1), created_on: '2026-12-12' } })
        : Response.json({ success: false, errors: [{ code: 10007 }] }, { status: 404 });
    expect(path).toMatch(/\/(cairn|another)\/deployments$/);
    if (!exists) return Response.json({ success: false }, { status: 404 });
    return Response.json({ success: true, result: { deployments } });
  });
  const cloud = new CloudflareClient(fetcher, async () => {
    if (!authorized) throw new StudioError(401, '尚未连接 Cloudflare');
    return 'fixture-token';
  });
  const prepare = (destination = target) => preparePublish(store, destination, cloud);
  expect(planPublish(store, target)).toMatchObject({ target, changes: expect.any(Array), issues: [] });
  expect(fetcher).not.toHaveBeenCalled();
  const missing = await prepare();
  expect(missing.verification).toMatchObject({ state: 'new' });
  expect(fetcher).toHaveBeenCalledTimes(2);
  exists = true;
  expect((await prepare()).verification).toMatchObject({ state: 'update', version: receiptVersion });
  expect(fetcher).toHaveBeenCalledTimes(3);
  const emptyDeployments = deployments.splice(0);
  const empty = await prepare();
  expect(empty.verification).toMatchObject({ state: 'replace', confirmation: expect.any(String) });
  metadataError = true;
  expect((await prepare()).verification).toMatchObject({ state: 'unavailable' });
  metadataError = false;
  workerId = 'worker-b';
  expect((await prepare()).verification).not.toEqual(empty.verification);
  deployments = emptyDeployments;
  expect((await prepare({ ...target, accountId: 'b'.repeat(32) })).verification).toMatchObject({ state: 'replace' });
  expect((await prepare({ ...target, worker: 'another' })).verification).toMatchObject({ state: 'replace' });
  deployments[0].versions = [{ version_id: 'external-version', percentage: 100 }];
  const changed = await prepare();
  expect(changed.verification).toMatchObject({ state: 'replace', version: 'externalversion' });
  const build = vi.fn<NonNullable<Parameters<typeof executePublish>[5]>>(async (_source, dist) => {
    mkdirSync(dist);
    writeFileSync(join(dist, 'index.html'), 'Cairn');
  });
  const run = (plan: typeof changed, destination = target, confirmOverwrite = true) => executePublish(new MediaLibrary(store, false), {
    ...destination, expectedDigest: plan.contentDigest,
    expectedConfirmation: (plan.verification as { confirmation: string }).confirmation, confirmOverwrite,
  }, cloud, vi.fn(), undefined, build, async () => new Response());
  await expect(run(changed, target, false)).rejects.toMatchObject({ code: 'publish_overwrite' });
  await expect(run(changed, { ...target, worker: 'another' })).rejects.toMatchObject({ code: 'publish_changed' });
  await expect(run(changed, { ...target, accountId: 'b'.repeat(32) })).rejects.toMatchObject({ code: 'publish_changed' });
  deployments[0].versions = [{ version_id: version, percentage: 10 }, { version_id: 'other-version', percentage: 90 }];
  await expect(run(changed)).rejects.toMatchObject({ code: 'publish_changed', plan: { verification: { state: 'replace', version: 'split' } } });
  const split = await prepare();
  deployments[0].id = 'deployment-b';
  await expect(run(split)).rejects.toMatchObject({ code: 'publish_changed' });
  authorized = false;
  const before = fetcher.mock.calls.length;
  expect((await prepare()).verification).toMatchObject({ state: 'unavailable', authorize: true });
  expect(fetcher).toHaveBeenCalledTimes(before);
  authorized = true;
  offline = true;
  await expect(run(split)).rejects.toMatchObject({ plan: { changes: missing.changes, verification: { state: 'unavailable', authorize: false } } });
  expect(putWorker).not.toHaveBeenCalled();
  offline = false;
  const beforeUpload = await prepare();
  changeDuringUpload = true;
  await expect(run(beforeUpload)).rejects.toMatchObject({ code: 'publish_changed', plan: { verification: { state: 'replace', version: 'otherpublish' } } });
  expect(putWorker).not.toHaveBeenCalled();
  changeDuringUpload = false;
  const existingDeployments = deployments;
  deployments = [];
  const emptyBeforeUpload = await prepare();
  loseIdentityDuringUpload = true;
  await expect(run(emptyBeforeUpload)).rejects.toMatchObject({ plan: { verification: { state: 'unavailable' } } });
  expect(putWorker).not.toHaveBeenCalled();
  loseIdentityDuringUpload = metadataError = false;
  deployments = existingDeployments;
  const replacement = await prepare();
  await expect(run(replacement)).resolves.toMatchObject({ versionId: receiptVersion });
  expect(putWorker).toHaveBeenCalledTimes(1);
});

it('deduplicates Worker checks and discards a result from an invalidated authorization epoch', async () => {
  let resolveOld!: (response: Response) => void;
  const old = new Promise<Response>(resolve => { resolveOld = resolve; });
  let resolveRequested!: () => void;
  const requested = new Promise<void>(resolve => { resolveRequested = resolve; });
  const deployment = (id: string) => Response.json({ success: true, result: { deployments: [{ id,
    versions: [{ version_id: id, percentage: 100 }] }] } });
  const fetcher = vi.fn<typeof fetch>().mockImplementationOnce(() => { resolveRequested(); return old; })
    .mockImplementationOnce(async () => deployment('current'));
  const cloud = new CloudflareClient(fetcher, async () => 'test-token');
  cloud.enableCache();
  const inspect = (force = false) => cloud.inspectWorker(target.accountId, target.worker, force);
  const superseded = Promise.allSettled([inspect(), inspect()]);
  await requested;
  expect(fetcher).toHaveBeenCalledTimes(1);
  await expect(inspect(true)).resolves.toMatchObject({ deploymentId: 'current' });
  resolveOld(deployment('old'));
  expect(await superseded).toEqual(Array(2).fill({ status: 'rejected', reason: expect.objectContaining({ statusCode: 409 }) }));
  await expect(inspect()).resolves.toMatchObject({ deploymentId: 'current' });
  expect(fetcher).toHaveBeenCalledTimes(2);
});

it('shows a published article as removed by title after marking it as draft', () => {
  const store = new ContentStore(initializeWorkspace({ directory: root, site: { name: '松间', bilingual: false, url: '' } }));
  const key = 'pine';
  const title = '松间笔记';
  const entry = { data: { id: key, slug: key, category: 'essay', title: { zh: title }, date: '2026-12-12', status: 'published' },
    body: { zh: '文章正文。' } };
  store.save('articles', key, entry);
  const published = planPublish(store, target);
  const receiptKey = `${target.accountId}:${target.worker}`;
  writePublicationReceipts(store, { lastTarget: receiptKey, targets: { [receiptKey]: {
    ...target, url: 'https://cairn.example.com', defaultUrl: true, versionId: version, publishedAt: '2026-12-12T00:00:00Z',
    items: Object.fromEntries(published.changes.map(change => [change.key, 'published'])), remoteObjectKeys: [],
  } } });
  store.save('articles', key, { ...entry, data: { ...entry.data, status: 'draft' } });

  expect(planPublish(store).changes).toContainEqual({ key: `articles/${key}`, label: title, action: 'remove' });
  expect(overview(store, 'test', false, false).pending).toContainEqual({ kind: 'articles', key, label: title, deleted: true });
});

it('publishes a fixed public input, retains local R2 files, and confirms changes to the deployment target', async () => {
  const store = new ContentStore(initializeWorkspace({ directory: root, site: { name: '松间', bilingual: false, url: '' } }));
  const library = new MediaLibrary(store, false);
  const kept = (await library.prepareImage(readFileSync(join(exampleContentDirectory, 'assets/pine.jpg'))))();
  const unused = (await library.prepareImage(readFileSync(join(exampleContentDirectory, 'assets/outer-wilds.jpg'))))();
  const data = { id: 'pine', slug: 'pine', category: 'essay', title: { zh: '松' }, date: '2026-12-12', status: 'published' };
  store.save('articles', 'pine', { data, body: { zh: `原正文。\n\n![松](../../assets/${kept.data.file})` } });
  store.save('articles', 'draft', { data: { ...data, id: 'draft', slug: 'draft', status: 'draft' }, body: { zh: `![](../../assets/${unused.data.file})` } });
  saveSettings(root, { r2: { accountId: 'r2', bucket: 'r2', publicBaseUrl: 'https://cdn.example', accessKeyId: 'key', secretAccessKey: 'secret' } });
  store.writeJson('.cairn/moerise-dismissed.json', { sourceIds: ['memos/private-deleted'] });
  const r2 = new S3Client({ region: 'auto' });
  const send = vi.spyOn(r2, 'send').mockImplementation(consumeUpload);
  const cloud = new CloudflareClient();
  const latest = vi.spyOn(cloud, 'inspectWorker').mockResolvedValue(undefined);
  vi.spyOn(cloud, 'getSubdomain').mockResolvedValue('fixture');
  vi.spyOn(cloud, 'enableWorkersDev').mockResolvedValue();
  vi.spyOn(cloud, 'deployStaticAssets').mockImplementation(async (_account, _worker, _files, beforeDeploy) => {
    await beforeDeploy();
    return version.replaceAll('-', '');
  });
  const plan = () => planPublish(store, target);
  const first = await preparePublish(store, target, cloud);
  const confirmation = (first.verification as { confirmation: string }).confirmation;
  const receive = vi.fn();
  const build: NonNullable<Parameters<typeof executePublish>[5]> = async (directory, dist, url) => {
    const source = new ContentStore(directory);
    expect(existsSync(source.path('.cairn/moerise-dismissed.json'))).toBe(false);
    expect(source.get('articles', 'pine')?.body?.zh).toContain('原正文');
    expect(source.get('articles', 'draft')).toBeUndefined();
    expect(source.list('media').map(item => item.key)).toEqual([kept.key]);
    expect(existsSync(source.path(`assets/${kept.data.file}`))).toBe(false);
    expect(url).toBe('https://cairn.fixture.workers.dev');
    await expect(executePublish(new MediaLibrary(new ContentStore(store.root), false), {
      ...target, expectedDigest: plan().contentDigest, expectedConfirmation: confirmation, confirmOverwrite: true,
    }, cloud, receive, () => r2, build, async () => new Response())).rejects.toMatchObject({ statusCode: 409 });
    await expect(new MediaLibrary(new ContentStore(store.root), false).removeRemote('media/unused', readSettings(root).r2))
      .rejects.toMatchObject({ statusCode: 409 });
    store.save('articles', 'pine', { data, body: { zh: '发布中编辑。' } });
    mkdirSync(dist);
    writeFileSync(join(dist, 'index.html'), 'Cairn');
  };
  const run = (expectedDigest: string, expectedConfirmation = confirmation, render = build) => executePublish(library,
    { ...target, expectedDigest, expectedConfirmation, confirmOverwrite: false }, cloud, receive, () => r2, render, async () => new Response());
  expect(plan()).toMatchObject({ defaultUrl: true });
  expect(plan().changes.map(item => item.key)).toContain(`media/${kept.key}`);
  expect(plan().changes.map(item => item.key)).not.toContain(`media/${unused.key}`);
  await expect(run('0'.repeat(64))).rejects.toMatchObject({ code: 'publish_changed' });
  await run(plan().contentDigest);
  expect(existsSync(store.path(publishLockFile))).toBe(false);
  expect(send).toHaveBeenCalledExactlyOnceWith(expect.any(PutObjectCommand));
  expect((send.mock.calls[0][0] as PutObjectCommand).input.CacheControl).toBe('public, max-age=31536000, immutable');
  const recorded = store.get('media', kept.key)!.data;
  expect(recorded).toMatchObject({ file: kept.data.file, url: expect.stringMatching(/^https:\/\/cdn.example\//) });
  expect(existsSync(store.path(`assets/${recorded.file}`))).toBe(true);
  expect(store.site().url).toBe('');
  expect(receive).toHaveBeenLastCalledWith(expect.objectContaining({ stage: 'done' }));
  expect(plan().changes.map(item => [item.key, item.action])).toEqual([['articles/pine', 'update'], [`media/${kept.key}`, 'remove']]);
  expect(publicationReceipts(store).targets[`${target.accountId}:${target.worker}`].remoteObjectKeys).toEqual([recorded.objectKey]);
  expect(plan()).toMatchObject({ url: 'https://cairn.fixture.workers.dev', last: { defaultUrl: true } });
  latest.mockResolvedValue({ createdOn: undefined, version: version.replaceAll('-', '') });
  const next = await preparePublish(store, target, cloud);
  expect(next.verification).toMatchObject({ state: 'update' });
  latest.mockResolvedValue({ createdOn: undefined, version: 'online-changed' });
  await expect(run(next.contentDigest, (next.verification as { confirmation: string }).confirmation, async (_source, dist) => {
    mkdirSync(dist);
  }))
    .rejects.toMatchObject({ code: 'publish_changed', plan: { verification: { state: 'replace' } } });
});

it('counts an R2 upload as a pending change and clears it after publication', async () => {
  const store = new ContentStore(initializeWorkspace({ directory: root, site: { name: '松间', bilingual: false, url: '' } }));
  const library = new MediaLibrary(store, false);
  const media = (await library.prepareImage(readFileSync(join(exampleContentDirectory, 'assets/pine.jpg'))))();
  store.save('site', 'index', { data: { ...store.site(), avatarMediaId: media.key } });
  const r2 = new S3Client({ region: 'auto' });
  const send = vi.spyOn(r2, 'send').mockImplementation(consumeUpload);
  const cloud = new CloudflareClient();
  const inspect = vi.spyOn(cloud, 'inspectWorker').mockResolvedValue(undefined);
  vi.spyOn(cloud, 'getSubdomain').mockResolvedValue('fixture');
  vi.spyOn(cloud, 'enableWorkersDev').mockResolvedValue();
  vi.spyOn(cloud, 'deployStaticAssets').mockImplementation(async (_account, _worker, _files, confirm) => {
    await confirm();
    inspect.mockResolvedValue({ createdOn: undefined, version });
    return version;
  });
  const receive = vi.fn();
  async function publish() {
    const plan = await preparePublish(store, target, cloud);
    assertVerification(plan.verification);
    await executePublish(library, { ...target, expectedDigest: plan.contentDigest,
      expectedConfirmation: plan.verification.confirmation, confirmOverwrite: false }, cloud, receive, () => r2, async (_source, dist) => {
      mkdirSync(dist);
    }, async () => new Response());
  }
  function assertVerification(verification: Awaited<ReturnType<typeof preparePublish>>['verification']): asserts verification is { state: 'new' | 'update'; confirmation: string } {
    if (verification?.state !== 'new' && verification?.state !== 'update') throw new Error('Expected a publishable target');
  }
  const summary = () => overview(new ContentStore(root), 'test', false, false).mediaSummary;
  await publish();
  expect(planPublish(store).changes).toEqual([]);
  saveSettings(root, { r2: { accountId: 'r2', bucket: 'r2', publicBaseUrl: 'https://cdn.example', accessKeyId: 'key', secretAccessKey: 'secret' } });
  expect(planPublish(store)).toMatchObject({ r2PendingMediaIds: [media.key], changes: [{ key: `media/${media.key}`, action: 'update' }] });
  expect(summary()).toMatchObject({ r2Pending: 1, r2Published: 0 });
  await publish();
  expect(send).toHaveBeenCalledTimes(1);
  expect(receive).toHaveBeenCalledWith(expect.objectContaining({ stage: 'uploading', message: '正在同步媒体 1 / 1' }));
  expect(planPublish(store)).toMatchObject({ changes: [], r2PendingMediaIds: [] });
  expect(summary()).toMatchObject({ r2Pending: 0, r2Published: 1 });
  const replacement = await library.prepareImage(readFileSync(join(exampleContentDirectory, 'assets/outer-wilds.jpg')));
  const other = replacement().data;
  writeFileSync(store.path(`assets/${media.data.file}`), readFileSync(store.path(`assets/${other.file}`)));
  expect(planPublish(store).r2PendingMediaIds).toEqual([media.key]);
  expect(summary()).toMatchObject({ r2Pending: 1, r2Published: 0 });
  await publish();
  expect(planPublish(store)).toMatchObject({ changes: [], r2PendingMediaIds: [] });
});

it('detects a same-size media replacement after reopening the workspace', () => {
  const directory = initializeWorkspace({ directory: root, site: { name: '松间', bilingual: false, url: '' } });
  const first = new ContentStore(directory, true);
  first.writeAsset('photo.webp', Buffer.from('old'));
  const path = first.path('assets/photo.webp');
  expect(first.mediaHash('photo.webp', path)).toBe(hash('old'));
  first.saveMediaHashes();
  expect(readJson(first.path('.cairn/media-hash-cache.json'))).toMatchObject({ 'photo.webp': { mtimeMs: expect.any(Number), size: 3, sha256: hash('old') } });
  writeFileSync(path, 'new');
  const modified = new Date(Date.now() + 1000);
  utimesSync(path, modified, modified);
  expect(new ContentStore(directory, true).mediaHash('photo.webp', path)).toBe(hash('new'));
});

it('概览为公开引用的媒体持久化哈希', async () => {
  const store = new ContentStore(initializeWorkspace({ directory: root, site: { name: '松间', bilingual: false, url: '' } }));
  store.writeAsset('photo.webp', Buffer.from('published image'));
  store.save('media', 'photo', { data: { id: 'photo', kind: 'image', file: 'photo.webp', width: 10, height: 10 } });
  store.save('notes', 'walk', { data: { id: 'walk', date: '2026-12-10', status: 'published', text: { zh: '散步' }, images: [{ mediaId: 'photo', title: {} }] } });
  const app = await createApp({ directory: store.root, ffmpeg: false });
  try {
    const response = await app.inject({ url: '/api/overview', headers: { host: 'localhost' } });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ issues: [], counts: { media: 1 } });
    const { mtimeMs, size } = statSync(store.path('assets/photo.webp'));
    expect(readJson(store.path('.cairn/media-hash-cache.json'))).toEqual({ 'photo.webp': { mtimeMs, size, sha256: hash('published image') } });
  } finally { await app.close(); }
});

it('keeps the receipt untouched on deployment failure and skips changed media revisions after success', async () => {
  const store = new ContentStore(initializeWorkspace({ directory: root, site: { name: '松间', bilingual: false, url: '' } }), true);
  const library = new MediaLibrary(store, false);
  const media = (await library.prepareImage(readFileSync(join(exampleContentDirectory, 'assets/pine.jpg'))))();
  store.save('site', 'index', { data: { ...store.site(), avatarMediaId: media.key } });
  saveSettings(root, { r2: { accountId: 'r2', bucket: 'r2', publicBaseUrl: 'https://cdn.example', accessKeyId: 'key', secretAccessKey: 'secret' } });
  const r2 = new S3Client({ region: 'auto' });
  vi.spyOn(r2, 'send').mockImplementation(consumeUpload);
  const cloud = new CloudflareClient();
  vi.spyOn(cloud, 'inspectWorker').mockResolvedValue(undefined);
  vi.spyOn(cloud, 'getSubdomain').mockResolvedValue('fixture');
  vi.spyOn(cloud, 'enableWorkersDev').mockResolvedValue();
  const deploy = vi.spyOn(cloud, 'deployStaticAssets').mockRejectedValueOnce(new Error('部署测试失败')).mockResolvedValue(version);
  const run = async () => {
    const plan = await preparePublish(store, target, cloud);
    await executePublish(library, { ...target, expectedDigest: plan.contentDigest,
      expectedConfirmation: (plan.verification as { confirmation: string }).confirmation, confirmOverwrite: false }, cloud, vi.fn(), () => r2,
      async (_source, dist) => { mkdirSync(dist); }, async () => new Response());
  };
  const receipt = store.path('.cairn/publication.json');
  const before = readFileSync(store.path(`media/${media.key}.json`), 'utf8');
  await expect(run()).rejects.toThrow('部署测试失败');
  expect(existsSync(receipt)).toBe(false);
  expect(readFileSync(store.path(`media/${media.key}.json`), 'utf8')).toBe(before);
  deploy.mockImplementationOnce(async () => {
    new ContentStore(root).save('media', media.key, { data: { ...media.data, width: media.data.width + 1 } });
    return version;
  });
  await run();
  expect(publicationReceipts(store).targets[`${target.accountId}:${target.worker}`]).toMatchObject({ versionId: version, remoteObjectKeys: [expect.any(String)] });
  const updated = new ContentStore(root).get('media', media.key)?.data;
  expect(updated?.width).toBe(media.data.width + 1);
  expect(updated?.url).toBeUndefined();
});

it('keeps a successful deployment receipt when workers.dev fails and enables it on the next publish', async () => {
  const store = new ContentStore(initializeWorkspace({ directory: root, site: { name: '松间', bilingual: false, url: '' } }), true);
  const library = new MediaLibrary(store, false);
  const cloud = new CloudflareClient();
  const inspect = vi.spyOn(cloud, 'inspectWorker').mockResolvedValue(undefined);
  const versionId = version.replaceAll('-', '');
  vi.spyOn(cloud, 'getSubdomain').mockResolvedValue('fixture');
  vi.spyOn(cloud, 'deployStaticAssets').mockImplementation(async (_account, _worker, _files, confirm) => {
    await confirm();
    inspect.mockResolvedValue({ createdOn: undefined, version: versionId });
    return versionId;
  });
  const enable = vi.spyOn(cloud, 'enableWorkersDev').mockImplementation(async () => {
    expect(publicationReceipts(store).targets[`${target.accountId}:${target.worker}`]).toMatchObject({ defaultUrl: true, versionId });
    if (enable.mock.calls.length === 1) throw new Error('无法连接');
  });
  const run = async (state: 'new' | 'update') => {
    const plan = await preparePublish(store, target, cloud);
    expect(plan.verification).toMatchObject({ state });
    return executePublish(library, { ...target, expectedDigest: plan.contentDigest,
      expectedConfirmation: (plan.verification as { confirmation: string }).confirmation, confirmOverwrite: false }, cloud, vi.fn(),
    undefined, async (_source, dist) => { mkdirSync(dist); }, async () => new Response());
  };
  await expect(run('new')).rejects.toMatchObject({ code: 'publish_subdomain' });
  await expect(run('update')).resolves.toMatchObject({ versionId });
  expect(enable.mock.calls).toEqual([[target.accountId, target.worker, true, true], [target.accountId, target.worker, false, true]]);
});

it('holds the publication lock through R2 deletion and metadata cleanup', async () => {
  const store = new ContentStore(initializeWorkspace({ directory: root, site: { name: '松间', bilingual: false, url: '' } }));
  let completeDeletion!: (value: undefined) => void;
  const deletion = new Promise<undefined>(resolve => { completeDeletion = resolve; });
  const r2 = new S3Client({ region: 'auto' });
  const send = vi.spyOn(r2, 'send').mockImplementation(() => deletion);
  const library = new MediaLibrary(store, false, undefined, () => r2);
  const entry = (await library.prepareImage(readFileSync(join(exampleContentDirectory, 'assets/pine.jpg'))))();
  const objectKey = `media/${entry.data.file}`;
  const settings = { enabled: true, accountId: 'r2', bucket: 'r2', publicBaseUrl: 'https://cdn.example', accessKeyId: 'key', secretAccessKey: 'secret' };
  store.save('media', entry.key, { data: { ...entry.data, objectKey, url: `${settings.publicBaseUrl}/${objectKey}` } });

  const operation = library.removeRemote(objectKey, settings);
  const separate = new MediaLibrary(new ContentStore(root), false);
  const cloud = new CloudflareClient(async () => { throw new Error('不应调用 Cloudflare'); }, async () => 'fixture-token');
  const publish = () => executePublish(separate, { ...target, expectedDigest: '0'.repeat(64), expectedConfirmation: '0'.repeat(64), confirmOverwrite: true }, cloud, vi.fn());
  try {
    expect(send).toHaveBeenCalledExactlyOnceWith(expect.any(DeleteObjectCommand));
    await expect(publish()).rejects.toMatchObject({ statusCode: 409 });
    await expect(separate.removeRemote(objectKey, settings)).rejects.toMatchObject({ statusCode: 409 });
    expect(store.get('media', entry.key)?.data.objectKey).toBe(objectKey);
  } finally {
    completeDeletion(undefined);
    await operation;
  }
  expect(store.get('media', entry.key)?.data).toEqual(entry.data);
  expect(existsSync(store.path(publishLockFile))).toBe(false);
  await expect(publish()).rejects.toMatchObject({ code: 'publish_changed' });
});

it('records a manually configured workers.dev address as custom even after the field is cleared', async () => {
  const url = 'https://another-worker.fixture.workers.dev';
  const store = new ContentStore(initializeWorkspace({ directory: root, site: { name: '松间', bilingual: false, url } }));
  const cloud = new CloudflareClient();
  vi.spyOn(cloud, 'inspectWorker').mockResolvedValue(undefined);
  vi.spyOn(cloud, 'deployStaticAssets').mockImplementation(async (_account, _worker, _files, beforeDeploy) => {
    await beforeDeploy();
    return version;
  });
  vi.spyOn(cloud, 'enableWorkersDev').mockResolvedValue();
  const subdomain = vi.spyOn(cloud, 'getSubdomain');
  const plan = () => planPublish(store, target);
  const first = await preparePublish(store, target, cloud);
  await executePublish(new MediaLibrary(store, false), { ...target, expectedDigest: first.contentDigest,
    expectedConfirmation: (first.verification as { confirmation: string }).confirmation, confirmOverwrite: false }, cloud, vi.fn(),
    undefined, async (_source, dist, address) => {
      expect(address).toBe(url);
      mkdirSync(dist);
      writeFileSync(join(dist, 'index.html'), 'Cairn');
    }, async () => new Response());
  expect(subdomain).not.toHaveBeenCalled();
  expect(plan()).toMatchObject({ url, defaultUrl: false, last: { url, defaultUrl: false } });
  store.save('site', 'index', { data: { ...store.site(), url: '' } });
  expect(plan()).toMatchObject({ defaultUrl: true, last: { url, defaultUrl: false } });
  expect(plan().url).toBeUndefined();
});

it('keeps the 25 MiB static asset limit', () => {
  const path = join(root, 'asset.webp');
  writeFileSync(path, '');
  truncateSync(path, 25 * 1024 * 1024);
  expect(checkAssetSizes(root).get('asset.webp')).toBe(path);
  truncateSync(path, 25 * 1024 * 1024 + 1);
  expect(() => checkAssetSizes(root)).toThrow('25 MiB');
});

it('validates redirects before renaming a page bundle, then preserves fields and updates incoming links', () => {
  const store = new ContentStore(initializeWorkspace({ directory: root, site: { name: '松间', bilingual: true, url: 'https://example.test' } }));
  const data = { id: 'pine', slug: 'pine', category: 'essay', title: { zh: '松', en: 'Pine' }, subtitle: { zh: '山间', en: 'Mountain' }, date: '2026-12-12', status: 'draft' };
  store.save('articles', 'pine', { data, body: { zh: '正文。', en: 'Body.' } });
  const source = store.path('articles/pine/index.md');
  writeFileSync(source, writeBundleFile(data, 'zh', '正文。', '---\ntags: [森林]\n---\n'));
  store.save('articles', 'pine', { data, body: { zh: '新正文。' } });
  store.save('games', 'game', { data: { id: 'game', year: 2026, status: 'draft', title: {}, note: {}, postId: 'pine' } });
  store.save('now', 'index', { data: [{ id: 'now', text: { zh: '此刻', en: 'Now' }, postId: 'pine' }] });
  store.writeText('redirects.json', '{');
  expect(() => store.rename('articles', 'pine', 'forest')).toThrow(SyntaxError);
  expect(existsSync(source)).toBe(true);
  expect(existsSync(store.path('articles/forest'))).toBe(false);
  expect(store.get('games', 'game')?.data.postId).toBe('pine');
  expect(store.get('now', 'index')?.data[0].postId).toBe('pine');
  expect(readFileSync(store.path('redirects.json'), 'utf8')).toBe('{');
  store.removeFile('redirects.json');

  const redirectsBefore = '{"/old/":"/writing/pine/"}\n';
  store.writeText('redirects.json', redirectsBefore);
  const gameBefore = readFileSync(store.path('games/game.json'), 'utf8');
  const nowBefore = readFileSync(store.path('now.json'), 'utf8');
  const error = new Error('now write failed');
  const originalWrite = store.writeJson.bind(store);
  const write = vi.spyOn(store, 'writeJson').mockImplementation((file, value) => {
    if (file === 'now.json') {
      expect(existsSync(store.path('articles/forest'))).toBe(true);
      expect(readJson(store.path('redirects.json'))).toMatchObject({ '/old/': '/writing/forest/' });
      expect(store.get('games', 'game')?.data.postId).toBe('forest');
      throw error;
    }
    originalWrite(file, value);
  });
  try { expect(() => store.rename('articles', 'pine', 'forest')).toThrow(error); }
  finally { write.mockRestore(); }
  expect(existsSync(source)).toBe(true);
  expect(existsSync(store.path('articles/forest'))).toBe(false);
  expect(readFileSync(store.path('redirects.json'), 'utf8')).toBe(redirectsBefore);
  expect(readFileSync(store.path('games/game.json'), 'utf8')).toBe(gameBefore);
  expect(readFileSync(store.path('now.json'), 'utf8')).toBe(nowBefore);

  expect(store.rename('articles', 'pine', 'forest')).toMatchObject({ key: 'forest', data: { subtitle: data.subtitle }, body: { zh: '新正文。', en: 'Body.' } });
  expect(existsSync(source)).toBe(false);
  expect(parseMarkdownFile(readFileSync(store.path('articles/forest/index.md'), 'utf8')).fields.tags).toEqual(['森林']);
  expect(store.get('games', 'game')?.data.postId).toBe('forest');
  expect(store.get('now', 'index')?.data[0].postId).toBe('forest');
  expect(readJson(store.path('redirects.json'))).toEqual({ '/old/': '/writing/forest/', '/writing/pine/': '/writing/forest/', '/en/writing/pine/': '/en/writing/forest/' });
});

it('checks images in the languages visitors can read', () => {
  const store = new ContentStore(initializeWorkspace({ directory: root, site: { name: '松间', bilingual: false, url: 'https://example.test' } }));
  store.save('articles', 'pine', { data: { id: 'pine', slug: 'pine', status: 'published', category: 'essay',
    title: { zh: '松间', en: 'Pine' }, date: '2026-12-12' }, body: { zh: '中文完整。', en: `![Pine](${missingImageUrl('pine.png')})` } });
  expect(planPublish(store).issues).toEqual([]);
  store.save('site', 'index', { data: { ...store.site(), bilingual: true } });
  expect(planPublish(store).issues[0]).toContain('pine.png');
});

it('starts with a name-only card and resolves optional bilingual author credit', () => {
  const directory = initializeWorkspace({ directory: root, site: { name: '松间', bilingual: false, url: '' } });
  const site = new ContentStore(directory).site();
  expect(site).toMatchObject({ name: '松间', author: {}, greeting: {}, description: {}, url: '' });
  expect(siteAuthor(site, 'zh')).toBe('松间');
  expect(siteAuthor(siteSchema.parse({ name: '松间', author: { zh: '松 & 石' } }), 'en')).toBe('松 & 石');
  expect(siteAuthor(siteSchema.parse({ name: '松间', author: { zh: '松', en: 'Pine' } }), 'en')).toBe('Pine');
});

it('checks light palette and builds accessible OKLCH palettes from images', async () => {
  expect(validateTheme({ version: 1 }).issues).toEqual([]);
  expect(validateTheme({ version: 1, colors: { 'ink-faint': 'rgb(255 255 255 / 10%)' } }).issues)
    .toEqual(expect.arrayContaining([expect.objectContaining({ use: 'ink-faint' })]));
  expect(contrast('#767676', '#ffffff')).toBeGreaterThan(4.5);
  expect(contrast('#777777', '#ffffff')).toBeLessThan(4.5);
  const light = await colorsFromHero(join(exampleContentDirectory, 'assets/pine.jpg'));
  const dark = await colorsFromHero(join(exampleContentDirectory, 'assets/outer-wilds.jpg'));
  expect(validateTheme({ version: 1, colors: light }).issues).toEqual([]);
  expect(validateTheme({ version: 1, colors: dark }).issues).toEqual([]);
  expect(light.bg).not.toBe(dark.bg);
});

it('imports bilingual Obsidian files into bundles with shared attachments and redirects', async () => {
  initializeWorkspace({ directory: root, site: { name: '纸上', bilingual: true, url: 'https://example.test' } });
  const store = new ContentStore(root);
  const library = new MediaLibrary(store, false);
  const image = readFileSync(join(exampleContentDirectory, 'assets', 'pine.jpg'));
  const category = store.site().articleCategories[0].id;
  const files = Array.from({ length: 8 }, (_, index) => ({
    name: index === 4 ? '第三处/双链.md' : `中文 目录 ${index % 2}/${index === 2 || index === 3 ? '同名' : `篇 ${index}`}.md`,
    bytes: Buffer.from(`---\nlang: ${index % 2 ? 'en' : 'zh'}\ntitle: ${index % 2 ? 'English' : '中文'} ${index}\ndate: ${index === 4 ? '2024-01-03' : '2024-01-02T23:40:00-08:00'}\ncategory: ${category}\nslug: old-note\nprivateProperty: {source: keep}\n${index === 0 ? 'oldPath: /archive/first/\n' : ''}---\n\n# First heading\n\n${index === 0 ? '[[篇 1]] ![[松.jpg]] ![[缺.png]]' : index === 1 ? '![Pine](松.jpg)' : index === 4 ? '[[同名]]' : '正文 ' + index}\n`),
  }));
  files.push({ name: '附件/松.jpg', bytes: image });
  const migration = new ObsidianMigration(library, {}, { files });
  expect(store.list('articles')).toHaveLength(0);
  expect(migration.rows).toHaveLength(8);
  expect(new Set(migration.rows.map(row => row.slug)).size).toBe(8);
  const first = migration.rows.find(row => row.title === '中文 0')!;
  const second = migration.rows.find(row => row.title === 'English 1')!;
  expect(migration.rows.find(row => row.title === '中文 4')).toMatchObject({ date: '2024-01-03', state: 'review', issues: [expect.stringContaining('同名路径有歧义')] });
  expect(first).toMatchObject({ date: '2024-01-02', previousPath: '/archive/first/', images: expect.arrayContaining([expect.objectContaining({ name: '缺.png', state: 'missing' })]) });
  const applied = await migration.apply(migration.rows, async write => write());
  expect(applied.filter(row => row.error)).toEqual([]);
  expect(store.get('articles', first.slug)?.body?.zh).toContain(`/en/writing/${second.slug}/`);
  expect(store.list('media')).toHaveLength(1);
  expect(readFileSync(store.path(`articles/${first.slug}/index.md`), 'utf8')).toContain('privateProperty');
  expect(readJson(store.path('redirects.json'))).toEqual({ '/archive/first/': `/writing/${first.slug}/` });
  expect(existsSync(store.path('.cairn/obsidian'))).toBe(false);
});

it('keeps identical source paths in different imported vaults separate', async () => {
  initializeWorkspace({ directory: root, site: { name: '纸上', bilingual: false, url: 'https://example.test' } });
  const store = new ContentStore(root);
  const library = new MediaLibrary(store, false);
  const header = `---\nid: same-source-id\nslug: travel\ndate: 2026-12-12\ncategory: ${store.site().articleCategories[0].id}\n---\n\n`;
  const path = '日记/旅行.md';
  const [one, two] = ['旧 库', '新 库'].map(name => join(root, name));
  for (const [vault, text] of [[one, '旧原文'], [two, '另一篇']]) {
    mkdirSync(join(vault, '日记'), { recursive: true });
    writeFileSync(join(vault, path), header + text);
  }
  saveSettings(root, { obsidianDirectory: one });
  const first = new ObsidianMigration(library, { obsidianDirectory: one }, { paths: [path] });
  await first.apply(first.rows, async write => write());
  saveSettings(root, { obsidianDirectory: two });
  const second = new ObsidianMigration(library, { obsidianDirectory: two }, { paths: [path] });
  expect(second.rows[0].slug).not.toBe(first.rows[0].slug);
  expect((await second.apply(second.rows, async write => write()))[0].error).toBeUndefined();
  expect(store.get('articles', first.rows[0].slug)?.body?.zh).toContain('旧原文');
  expect(store.get('articles', second.rows[0].slug)?.body?.zh).toContain('另一篇');
});

it('directly stores the four preference sections and reads translation rules', () => {
  const store = new ContentStore(root);
  expect(readPreferences(store).raw).toBe('## 视觉审美\n\n## 写作口吻\n\n## 翻译\n\n## 禁忌\n');
  const raw = '## 翻译\n- 保留 Cairn 专名\n\n## 禁忌\n- 不加感叹号\n';
  expect(savePreferences(store, raw)).toEqual({ raw, rules: [
    { partition: '翻译', text: '保留 Cairn 专名' }, { partition: '禁忌', text: '不加感叹号' },
  ] });
});

it('runs unified CLI commands cleanly with human-readable Chinese output and --json without Git or AI', async () => {
  const { runCli } = await import('../src/server/cli.ts');
  const legacyDir = join(root, 'legacy-no-git');
  initializeWorkspace({ directory: legacyDir, site: { name: '旧站松风', bilingual: false, url: '' } });

  const logs: string[] = [];
  const origLog = console.log;
  console.log = (...items: unknown[]) => { logs.push(items.map(String).join(' ')); };
  try {
    await runCli(['status', '--dir', legacyDir]);
    expect(logs.at(-1)).toContain('旧站松风');
    await runCli(['status', '--dir', legacyDir, '--json']);
    expect(JSON.parse(logs.at(-1)!)).toMatchObject({ name: '旧站松风', bilingual: false, obsidianBound: false,
      counts: { articles: 0, games: 0, gallery: 0, notes: 0, media: 0, now: 0, hasAbout: false, hasProjects: false } });

    const raw = '## 写作口吻\n- 全站不用感叹号\n';
    await runCli(['preferences', 'save', '--dir', legacyDir, '--input', JSON.stringify({ raw }), '--json']);
    expect(JSON.parse(logs.at(-1)!)).toMatchObject({ raw });
    await runCli(['preferences', '--dir', legacyDir]);
    expect(logs.at(-1)).toContain('全站不用感叹号');

    await runCli(['list', 'articles', '--dir', legacyDir, '--json']);
    expect(JSON.parse(logs.at(-1)!)).toEqual([]);
    await runCli(['get', 'site', '--dir', legacyDir, '--json']);
    const site = JSON.parse(logs.at(-1)!);
    await runCli(['save', 'site', '--dir', legacyDir, '--input', JSON.stringify({ baseRevision: site.revision, data: { ...site.data, greeting: { zh: '松间见' } } }), '--json']);
    expect(JSON.parse(logs.at(-1)!)).toMatchObject({ data: { greeting: { zh: '松间见' } } });

    const importDir = join(root, 'markdown-import');
    mkdirSync(importDir);
    writeFileSync(join(importDir, 'first-note.md'), '---\ntitle: 外部导入文章\ndate: 2026-12-10\n---\n正文第一段。\n');
    await runCli(['import', '--dir', legacyDir, '--source', importDir, '--category', new ContentStore(legacyDir).site().articleCategories[0].id, '--apply', '--json']);
    const imported = JSON.parse(logs.at(-1)!) as { results: Array<{ id: string }> };
    expect(imported.results).toHaveLength(1);

    const cliStdout = execFileSync(process.execPath, [join(repositoryRoot, 'studio/start.ts'), 'status', '--dir', legacyDir, '--json'], { encoding: 'utf8' });
    expect(JSON.parse(cliStdout)).toMatchObject({ name: '旧站松风' });
  } finally {
    console.log = origLog;
  }
});

it('同批双语稿重试沿用共享分类', async () => {
  const store = new ContentStore(initializeWorkspace({ directory: root, site: { name: '松间', bilingual: true, url: 'https://example.test' } }));
  const [first, second] = store.site().articleCategories;
  const note = (name: string, locale: string, body = name) => ({ name, bytes: Buffer.from(`---\nid: pine\nlocale: ${locale}\ndate: 2026-12-12\n---\n${body}`) });
  const migration = new ObsidianMigration(new MediaLibrary(store, false), {}, { files: [note('a.md', 'zh'), note('b.md', 'en', 'b.md\n\n![[missing.png]]')] });
  const chinese = { path: 'a.md', category: first.id };
  const english = { path: 'b.md', category: second.id };
  const [saved, failed] = await migration.apply([chinese, english], async write => write());
  expect(saved.error).toBeUndefined();
  expect(failed.error).toContain('中英文稿件共用分类');
  expect((await migration.apply([english], async write => write()))[0].error).toBe(failed.error);
  expect(store.get('articles', saved.id)?.data.category).toBe(first.id);
  expect((await migration.apply([{ ...english, category: first.id }], async write => write()))[0].error).toBeUndefined();
  const article = store.get('articles', saved.id)!;
  expect(article.body?.en).toContain('b.md');
  expect(article.data.status).toBe('draft');
  expect(planPublish(store).issues).toEqual([]);
  store.save('articles', article.key, { data: { ...article.data, status: 'published' }, baseRevision: article.revision });
  expect(planPublish(store).issues.join('\n')).toContain('英文正文缺少图片：missing.png');
});

it('导入图片先分离 URL 片段，指定附件目录可以解决同名歧义', async () => {
  const store = new ContentStore(initializeWorkspace({ directory: root, site: { name: '松间', bilingual: false, url: 'https://example.test' } }));
  const image = readFileSync(join(exampleContentDirectory, 'assets/pine.jpg'));
  const migration = new ObsidianMigration(new MediaLibrary(store, false), {}, { files: [
    { name: 'a.md', bytes: Buffer.from('![松](./附件/图.jpg#片段)\n\n![[附件/图%23一.jpg]]\n\n![[重名.jpg]]\n\n![[%2e%2e/附件/图.jpg]]') },
    { name: '附件/图.jpg', bytes: image }, { name: '附件/图#一.jpg', bytes: image },
    { name: '甲/重名.jpg', bytes: image }, { name: '乙/重名.jpg', bytes: image },
  ] });
  const states = () => Object.fromEntries(migration.rows[0].images!.map(item => [item.name, [item.state, item.source]]));
  expect(states()).toMatchObject({ '附件/图.jpg': ['matched', 'batch'], '附件/图#一.jpg': ['matched', 'batch'],
    '重名.jpg': ['ambiguous', 'batch'], '../附件/图.jpg': ['outside', undefined] });
  migration.addAttachments([{ name: '补选/重名.jpg', bytes: image }, { name: '补选/附件/图.jpg', bytes: image }]);
  expect(states()).toMatchObject({ '重名.jpg': ['matched', 'attachments'], '附件/图.jpg': ['matched', 'batch'] });
});

it('CLI 在工作台开关两种情况下遵循同一套 Obsidian 默认选择', async () => {
  const { runCli } = await import('../src/server/cli.ts');
  initializeWorkspace({ directory: root, site: { name: '松间', bilingual: false, url: 'https://example.test' } });
  const source = join(root, 'source');
  const rootNote = '案头.md', nested = '文章/随记.md', diary = '日记/今天.md';
  for (const path of [rootNote, nested, diary]) {
    mkdirSync(dirname(join(source, path)), { recursive: true });
    writeFileSync(join(source, path), path);
  }
  saveSettings(root, { obsidianDirectory: source });
  const output = vi.spyOn(console, 'log').mockImplementation(() => {});
  const app = await createApp({ directory: root, localOwner: 'studio', ffmpeg: false });
  const scan = async (...args: string[]) => {
    await runCli(['import', '--dir', root, '--json', ...args]);
    return (JSON.parse(output.mock.lastCall?.[0]).rows as { path: string }[]).map(row => row.path).sort();
  };
  try {
    expect(await scan()).toEqual([rootNote]);
    const local = await scan('--source', source);
    expect(local).toEqual([rootNote, nested].sort());
    await app.listen({ host: '127.0.0.1', port: 0 });
    expect(await scan()).toEqual([rootNote]);
    expect(await scan('--source', source)).toEqual(local);
    expect(await scan('--source', source, '--select', JSON.stringify([diary]))).toEqual([diary]);
  } finally { await app.close(); output.mockRestore(); }
});

it('CLI import-notes --draft 预填缺失日期、跳过冲突日期并保存草稿', async () => {
  const { runCli } = await import('../src/server/cli.ts');
  const store = new ContentStore(initializeWorkspace({ directory: root, site: { name: '松间', bilingual: false, url: 'https://example.test' } }));
  const source = join(root, 'source');
  mkdirSync(source);
  writeFileSync(join(source, '无日期.md'), '没有日期。');
  writeFileSync(join(source, '冲突.md'), '---\ndate: 2026-12-12\ncreated: 2026-12-11\n---\n日期冲突。');
  writeFileSync(join(source, '待分类.md'), '---\ndate: 2026-12-12\n---\n没有分类。');
  const output = vi.spyOn(console, 'log').mockImplementation(() => {});
  const args = ['import-notes', '--dir', root, '--source', source, '--apply', '--draft'];
  try {
    await runCli(args);
    expect(output.mock.lastCall?.[0]).toMatch(/待分类\.md：请选择迁入分类/);
    expect(store.list('articles')).toHaveLength(0);
    await runCli([...args, '--category', store.site().articleCategories[0].id, '--json']);
    const parsed = JSON.parse(output.mock.lastCall?.[0]);
    expect(parsed.results).toEqual(expect.arrayContaining([
      expect.objectContaining({ path: '冲突.md', error: '日期字段不一致，已默认取首个日期' }),
    ]));
    expect(store.list('articles').map(entry => entry.data.status)).toEqual(['draft', 'draft']);
  } finally { output.mockRestore(); }
});

it('CLI rows 只扫描，连接工作台后只上传选稿和匹配附件', async () => {
  const { runCli } = await import('../src/server/cli.ts');
  const store = new ContentStore(initializeWorkspace({ directory: root, site: { name: '松间', bilingual: false, url: 'https://example.test' } }));
  const source = join(root, '旧稿 文件');
  const selected = '文章/选稿.md', linked = '随笔/同名.md', skipped = '归档/同名.md', image = '附件/封 面.jpg';
  for (const [path, contents] of [[selected, '![[封 面.jpg]]\n\n![](../../目录外.jpg)\n\n[[同名]] 与 [[随笔/同名|准确链接]]'],
    [linked, '选入正文'], [skipped, '![[未选.png]]'],
    [image, readFileSync(join(exampleContentDirectory, 'assets/pine.jpg'))], ['附件/未选.png', '未选附件'], ['私密.txt', '无关文件']] as const) {
    mkdirSync(dirname(join(source, path)), { recursive: true });
    writeFileSync(join(source, path), contents);
  }
  const app = await createApp({ directory: root, localOwner: 'studio', ffmpeg: false });
  const output = vi.spyOn(console, 'log').mockImplementation(() => {});
  const fetcher = globalThis.fetch;
  const uploaded: string[][] = [];
  const requests: string[] = [];
  const requestsSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
    requests.push(new URL(String(url)).pathname);
    if (init?.body instanceof FormData) uploaded.push(init.body.getAll('files').map(file => decodeURIComponent((file as File).name)));
    return fetcher(url, init);
  });
  const args = ['--dir', root, '--source', source, '--json', '--input',
    JSON.stringify({ rows: [selected, linked].map(path => ({ path, category: 'essay' })) })];
  try {
    await runCli(['import-notes', ...args]);
    const offline = JSON.parse(output.mock.lastCall?.[0]);
    expect(offline).toMatchObject({ applied: false, message: expect.stringContaining('--apply'), rows: [
      { path: selected, issues: [expect.stringContaining('同名路径有歧义')] }, { path: linked },
    ] });
    await app.listen({ host: '127.0.0.1', port: 0 });
    await runCli(['import', ...args]);
    const connected = JSON.parse(output.mock.lastCall?.[0]);
    expect(connected).toMatchObject({ applied: false, rows: [{ path: selected,
      images: expect.arrayContaining([expect.objectContaining({ name: '封 面.jpg', state: 'matched' }),
        expect.objectContaining({ state: 'outside' })]) }, { path: linked }] });
    expect(connected.rows).toEqual(offline.rows);
    expect(requests).not.toContain('/api/obsidian/apply');
    expect(store.list('articles')).toEqual([]);
    expect(store.list('media')).toEqual([]);
    await runCli(['import', ...args, '--select', JSON.stringify([selected, linked, skipped]), '--apply']);
    const { results } = JSON.parse(output.mock.lastCall?.[0]);
    expect(results).toEqual([selected, linked].map(path => ({ path, id: expect.any(String) })));
    expect(uploaded).toEqual([[selected, image, linked], [selected, image, linked]]);
    expect(store.list('articles')).toHaveLength(2);
    const imported = store.get('articles', results[0].id)?.body?.zh;
    expect(imported).toContain(`同名 与 [准确链接](</writing/${offline.rows[1].slug}/>)`);
    expect(store.list('media')).toHaveLength(1);
    expect(readSettings(root).obsidianDirectory).toBeUndefined();
  } finally { requestsSpy.mockRestore(); output.mockRestore(); await app.close(); }
});

it('Obsidian 导入自动生成日期短别名，支持手填改名并统一重解析互链', async () => {
  const store = new ContentStore(initializeWorkspace({ directory: root, site: { name: '松间', bilingual: false, url: 'https://example.test' } }));
  const category = store.site().articleCategories[0].id;
  const migration = new ObsidianMigration(new MediaLibrary(store, false), {}, { files: [
    { name: '2026-12-13-第一篇.md', bytes: Buffer.from('---\ncategory: essay\n---\n见 [[第二篇#小结]]。') },
    { name: '第二篇.md', bytes: Buffer.from('---\ndate: 2026-12-13\ncategory: essay\n---\n## 小结\n正文。') },
  ] });
  expect(migration.rows.map(row => row.slug)).toEqual(['2026-12-13', '2026-12-13-2']);
  const results = await migration.apply([
    { path: '2026-12-13-第一篇.md', category, slug: 'first-note' },
    { path: '第二篇.md', category, slug: 'second-note' },
  ], async write => write());
  expect(results.every(item => !item.error)).toBe(true);
  const first = store.list('articles').find(item => item.data.slug === 'first-note');
  expect(first?.body?.zh).toContain('/writing/second-note/#');
});

it('合并重复前景对比度告警并应用首页布局配置', () => {
  const merged = validateTheme({ version: 1, colors: { accent: '#c9a96e' } }).issues;
  const accentIssues = merged.filter(issue => issue.use === 'accent');
  expect(accentIssues).toHaveLength(1);
  expect(accentIssues[0].backgrounds).toEqual(['背景', '辅助底色']);
  const css = themeCss({ version: 1 });
  expect(css).not.toContain('.main-wrap');
  const manual = siteSchema.parse({ name: '松间', home: { blocks: [{ key: 'gallery', limit: 3 }] } });
  expect(resolveHomeConfig(manual)).toEqual({ blocks: [{ key: 'gallery', limit: 3 }] });
  const emptyHome = siteSchema.parse({ name: '松间', home: { blocks: [] } });
  expect(emptyHome.home).toEqual({ blocks: [] });
  expect(resolveHomeConfig(emptyHome)).toEqual({ blocks: [] });
  const defaultSite = siteSchema.parse({ name: '松间' });
  expect(resolveHomeConfig(defaultSite)).toEqual({
    blocks: [{ key: 'writing', limit: 5 }, { key: 'games', limit: 4 }, { key: 'gallery', limit: 2 }],
  });
});

it('normalizes legacy site portraits and palettes while rejecting invalid new values', () => {
  const image = { mediaId: 'pine', x: 0, y: 100 };
  const other = { mediaId: 'alley', x: 50, y: 50 };
  for (const hero of [undefined, {}, { size: 'large' }]) expect(siteSchema.parse({ name: '松间', hero }).hero).toBeUndefined();
  for (const hero of [image, { light: image }, { dark: image }, { light: image, dark: other }]) {
    expect(siteSchema.parse({ name: '松间', hero }).hero).toEqual(image);
  }
  expect(siteSchema.parse({ name: '松间', hero: { mediaId: 'pine' } }).hero).toEqual({ mediaId: 'pine', x: 50, y: 50 });
  expect(siteSchema.safeParse({ name: '松间', hero: { mediaId: 'pine', x: -1 } }).success).toBe(false);
  const light = validateTheme({ version: 1, colors: { light: { bg: '#FAF9F5' }, dark: { bg: '#181E1A' } } });
  expect(light.colors.bg).toBe('#FAF9F5');
  expect(validateTheme({ version: 1, colors: { dark: { bg: 'invalid' } } }).colors).toEqual(validateTheme({ version: 1 }).colors);
  expect(() => validateTheme({ version: 1, colors: { light: { bg: 'invalid' } } })).toThrow();
});
