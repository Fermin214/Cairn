import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, openAsBlob, readFileSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, extname, join } from 'node:path';
import { repositoryRoot } from '@cairn/shared/node';
import { createBLAKE3 } from 'hash-wasm';
import { lookup } from 'mrmime';
import { getCfConfigPath } from '@cloudflare/workers-auth/cf';
import { getAuthConfigFilePath, getEncryptedAuthConfigFilePath } from '@cloudflare/workers-auth';
import type { CloudflareAccount, CloudflareLogin } from '../contracts.ts';
import { StudioError } from './fs-utils.ts';
import { accountIdSchema, workerSchema } from './operation-inputs.ts';

const require = createRequire(import.meta.url);
const cfRoot = dirname(require.resolve('cf/package.json'));
export const cfEntrypoint = join(cfRoot, 'bin', 'cf');
const cfProfile = 'cairn';
const cfScopes = ['account:read', 'workers_scripts:write', 'd1:write'];
const subdomainHelp = '这个 Cloudflare 账号还没有开通 workers.dev。到 Cloudflare 控制台的「Compute → Workers & Pages」设置子域名，再回来重试。';

export function cfError(error: unknown) {
  const failure = error as { stderr?: string; stdout?: string; message?: string };
  const text = [failure.stderr, failure.stdout, failure.message].filter(Boolean).join('\n');
  const httpStatus = text.match(/\b(?:HTTP|status(?: code)?)\s*[:=]?\s*([45]\d{2})\b/i)?.[1];
  const code = text.match(/\b(?:ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|ECONNREFUSED|UND_ERR_[A-Z_]+)\b/)?.[0]
    ?? (/fetch failed|network (?:error|request failed)/i.test(text) ? 'CF_NETWORK' : undefined);
  const mapped = (status: number, message: string) =>
    Object.assign(new StudioError(status, message), { httpStatus: httpStatus ? Number(httpStatus) : undefined, code });
  if (/register.{0,70}(workers\.dev|subdomain)|workers\.dev.{0,60}subdomain is not/i.test(text)) return mapped(400, subdomainHelp);
  if (/auth profile .+ not found|no authentication token found|not logged in|no credentials/i.test(text)) return mapped(401, '尚未连接 Cloudflare');
  if (/consent denied|access.denied|user cancelled/i.test(text)) return mapped(403, 'Cloudflare 授权已取消或被拒绝。');
  if (/re-authenticate|unauthorized|login was rejected/i.test(text)) return mapped(401, 'Cloudflare 登录已失效，请重新连接。');
  if (/forbidden|insufficient|permission|10000|10001/i.test(text)) return mapped(403, 'Cloudflare 账号权限不足，请核对授权范围。');
  if (/unknown argument|unknown command|invalid cf oauth scope|cannot find module/i.test(text)) return mapped(500, 'Cloudflare 工具版本不兼容，请重新运行 npm ci。');
  return mapped(502, 'Cloudflare 操作失败，请检查网络后重试。');
}

export type LoginMode = 'browser' | 'device';
type DeviceCode = { url: string; code: string };
export const cfLoginArgs = (mode: LoginMode) => ['auth', 'create', cfProfile, mode === 'browser' ? '--no-device' : '--device', '--scopes', ...cfScopes];
export function startCfLogin(mode: LoginMode, device: (info: DeviceCode) => void) {
  let output = '';
  const controller = new AbortController();
  const env: NodeJS.ProcessEnv = { ...process.env, NO_COLOR: '1' };
  for (const key of ['CLOUDFLARE_API_TOKEN', 'CLOUDFLARE_API_KEY', 'CLOUDFLARE_EMAIL', 'CF_API_TOKEN', 'CF_API_KEY', 'CF_EMAIL']) delete env[key];
  delete env.DEBUG;
  const done = new Promise<void>((resolve, reject) => {
    const child = execFile(process.execPath, [cfEntrypoint, ...cfLoginArgs(mode)], {
      cwd: repositoryRoot, env, signal: controller.signal, timeout: 300_000, windowsHide: true,
    }, (error, stdout, stderr) => {
      if (controller.signal.aborted) reject(new StudioError(400, '已取消 Cloudflare 授权'));
      else if (!error) resolve();
      else if (error.killed) reject(new StudioError(408, 'Cloudflare 授权超时，请重试或改用设备码。'));
      else reject(cfError({ stdout, stderr, message: 'Cloudflare 授权失败' }));
    });
    child.stdin?.end();
    if (mode === 'device') child.stderr?.on('data', (chunk: string) => {
      output = (output + chunk).slice(-4096);
      const match = output.match(/(https:\/\/[^\s]+)\s+and enter the code:\s+([A-Z0-9-]+)/);
      if (match && new URL(match[1]).hostname === 'dash.cloudflare.com') device({ url: match[1], code: match[2] });
    });
  });
  return { done, stop: () => controller.abort() };
}

export class CloudflareAuthorization {
  status: CloudflareLogin = { state: 'idle' };
  private current?: ReturnType<typeof startCfLogin>;
  private readonly accounts: () => Promise<CloudflareAccount[]>;
  private readonly launch: typeof startCfLogin;
  constructor(accounts: () => Promise<CloudflareAccount[]>, launch = startCfLogin) {
    this.accounts = accounts;
    this.launch = launch;
  }

  async start(mode: LoginMode) {
    await this.stop();
    this.status = { state: 'waiting', mode };
    const current = this.current = this.launch(mode, info => { this.status = { state: 'waiting', mode, ...info }; });
    void current.done.then(async () => {
      if (this.current !== current) return;
      const accounts = await this.accounts();
      if (this.current === current) this.status = { state: 'ready', accounts };
    }).catch(error => {
      if (this.current === current) this.status = { state: 'failed', mode, message: (error as Error).message };
    });
    return this.status;
  }

  async stop() {
    const current = this.current;
    this.current = undefined;
    this.status = { state: 'idle' };
    if (current) { current.stop(); await current.done.catch(() => {}); }
    return this.status;
  }
}

let pendingOAuthToken: Promise<string> | undefined;

function oauthToken() {
  return pendingOAuthToken ??= readOAuthToken().finally(() => { pendingOAuthToken = undefined; });
}

async function readOAuthToken() {
  const { createCfAuth } = await import('@cloudflare/workers-auth/cf');
  const quiet = () => {};
  const unavailable = async () => { throw new StudioError(401, '请在工作台中连接 Cloudflare'); };
  const oauth = createCfAuth({ logger: { debug: quiet, log: quiet, info: quiet, warn: quiet, error: quiet },
    userAgent: 'Cairn', prompt: unavailable, select: unavailable, isNoDefaultValueProvidedError: () => false });
  oauth.setProfile(cfProfile);
  if (!oauth.readAuthCredentials()?.oauth_token) throw new StudioError(401, '尚未连接 Cloudflare');
  const token = await oauth.getOAuthTokenFromLocalState();
  if (!token) throw new StudioError(401, 'Cloudflare 登录已失效，请重新连接。');
  return token;
}

type ApiResult<T> = { success: boolean; result: T; errors?: { code: number; message: string }[] };
const apiRoot = 'https://api.cloudflare.com/client/v4';
const scriptPath = (accountId: string, worker: string) => `/accounts/${accountId}/workers/scripts/${worker}`;
const versionId = (value: string) => value.replaceAll('-', '').toLowerCase();
type WorkerInspection = { workerId?: string; createdOn?: string; version?: string; deploymentId?: string; versions?: unknown[] };

function singleAssetUploads(jwt: string) {
  try { return JSON.parse(Buffer.from(jwt.split('.')[1], 'base64url').toString()).wrangler_single_asset_uploads === true; }
  catch { return false; }
}

export type WorkerModule = { source: string; bindings: { name: string; type: string; text?: string; id?: string }[] };
export type D1Statement = { sql: string; params?: (string | number | null)[] };
export type D1Result<T> = { success: boolean; results: T[]; meta?: { changes?: number } };
export class CloudflareClient {
  private readonly fetcher: typeof fetch;
  private readonly token: () => Promise<string>;
  private cacheEnabled = false;
  private authEpoch = 0;
  private credentialFingerprint?: string;
  private accountsCache?: { epoch: number; expires: number; value?: Promise<CloudflareAccount[]> };
  private accountsSnapshot?: { epoch: number; expires: number; value: CloudflareAccount[] };
  private workerCache = new Map<string, { epoch: number; expires: number; value: Promise<WorkerInspection | undefined> }>();

  constructor(fetcher = fetch, token = oauthToken) { this.fetcher = fetcher; this.token = token; }
  enableCache() { this.cacheEnabled = true; }
  cacheActive() { return this.cacheEnabled; }

  private async request<T>(path: string, { init, jwt, optional, missingWorker, retry = true, timeout = 15_000 }: {
    init?: RequestInit; jwt?: string; optional?: boolean; missingWorker?: boolean; retry?: boolean; timeout?: number;
  } = {}): Promise<T> {
    const authorization = jwt ?? await this.token();
    const send = () => this.fetcher(`${apiRoot}${path}`, { ...init,
      headers: { ...init?.headers, Authorization: `Bearer ${authorization}` }, signal: AbortSignal.timeout(timeout) });
    let response = await send().catch(error => { if (!retry) throw error; });
    if (!response || retry && (response.status === 429 || response.status >= 500)) {
      await response?.body?.cancel();
      response = await send();
    }
    if (response.status === 401) throw new StudioError(401, 'Cloudflare 登录已失效，请重新连接。');
    if (response.status === 403) throw new StudioError(403, 'Cloudflare 账号权限不足，请核对授权范围。');
    const body: ApiResult<T> | undefined = await response.json().catch(() => undefined);
    if (optional && (response.status === 404 || body?.errors?.some(error => error.code === 10007))) return undefined as T;
    if (missingWorker && response.status === 404 && body?.errors?.some(error => error.code === 10007)) return undefined as T;
    if (!response.ok || !body?.success) throw Object.assign(new StudioError(502, 'Cloudflare 操作失败'), { httpStatus: response.status });
    if (missingWorker && body.result == null) throw new StudioError(502, 'Cloudflare 操作失败');
    return body.result;
  }

  invalidateAuth() {
    this.authEpoch++;
    this.accountsCache = undefined;
    this.accountsSnapshot = undefined;
    this.workerCache.clear();
  }

  private checkCredentials(force: boolean) {
    if (!this.cacheEnabled) return;
    const config = getCfConfigPath();
    const fingerprint = this.token === oauthToken ? [getAuthConfigFilePath(config, cfProfile, 'json'), getEncryptedAuthConfigFilePath(config, cfProfile)].map(path => {
      const stat = statSync(path, { throwIfNoEntry: false });
      if (!stat) return '';
      try { return `${stat.mtimeMs}:${stat.size}:${createHash('sha256').update(readFileSync(path)).digest('hex')}`; }
      catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return ''; throw error; }
    }).join('/') : undefined;
    if (force || fingerprint !== this.credentialFingerprint) this.invalidateAuth();
    this.credentialFingerprint = fingerprint;
  }

  listAccounts(force = false) {
    this.checkCredentials(force);
    const now = Date.now();
    if (this.cacheEnabled && !force && this.accountsCache && this.accountsCache.epoch === this.authEpoch && this.accountsCache.expires > now) {
      return this.accountsCache.value!;
    }
    const epoch = this.authEpoch;
    const value = this.request<CloudflareAccount[]>('/accounts?per_page=50').then(accounts => {
      if (epoch !== this.authEpoch) throw new StudioError(409, '暂时无法核实 Cloudflare 目标，请检查网络后重试。');
      this.accountsSnapshot = { epoch, expires: now + 5 * 60_000, value: accounts };
      return accounts;
    });
    if (this.cacheEnabled) {
      const entry = this.accountsCache = { epoch: this.authEpoch, expires: now + 5 * 60_000, value };
      void value.catch(() => { if (this.accountsCache === entry) this.accountsCache = undefined; });
    }
    return value;
  }

  cachedAccountName(accountId: string) {
    const snapshot = this.accountsSnapshot;
    if (!snapshot || snapshot.epoch !== this.authEpoch || snapshot.expires <= Date.now()) return;
    return snapshot.value.find(account => account.id === accountId)?.name;
  }

  cacheAccounts(accounts: CloudflareAccount[]) {
    this.accountsSnapshot = { epoch: this.authEpoch, expires: Date.now() + 5 * 60_000, value: accounts };
  }

  async getSubdomain(accountId: string) {
    const result = await this.request<{ subdomain?: string } | undefined>(`/accounts/${accountId}/workers/subdomain`, { optional: true });
    if (!result?.subdomain) throw new StudioError(400, subdomainHelp);
    return result.subdomain;
  }

  async inspectWorker(accountId: string, worker: string, force = false): Promise<WorkerInspection | undefined> {
    this.checkCredentials(force);
    const key = `${accountId}:${worker}`;
    const now = Date.now();
    const cached = this.workerCache.get(key);
    if (this.cacheEnabled && !force && cached && cached.epoch === this.authEpoch && cached.expires > now) return cached.value;
    const epoch = this.authEpoch;
    const value = this.inspectWorkerFresh(accountId, worker).then(inspection => {
      if (epoch !== this.authEpoch) throw new StudioError(409, '暂时无法核实 Cloudflare 目标，请检查网络后重试。');
      return inspection;
    });
    if (this.cacheEnabled) {
      const entry = { epoch: this.authEpoch, expires: now + 2 * 60_000, value };
      this.workerCache.set(key, entry);
      void value.catch(() => { if (this.workerCache.get(key) === entry) this.workerCache.delete(key); });
    }
    return value;
  }

  private async inspectWorkerFresh(accountId: string, worker: string): Promise<WorkerInspection | undefined> {
    const path = scriptPath(accountId, worker);
    const jwt = await this.token();
    try {
      const result = await this.request<{ deployments?: unknown[] } | unknown[]>(`${path}/deployments`, { jwt, retry: false });
      const deployments = Array.isArray(result) ? result : result?.deployments;
      const deployment = (Array.isArray(deployments) ? deployments[0] : undefined) as
        { id?: string; versions?: { version_id?: string; percentage?: number }[] } | null | undefined;
      const versions = deployment?.versions;
      if (typeof deployment?.id === 'string' && deployment.id && Array.isArray(versions) && versions.length &&
        versions.every(item => typeof item?.version_id === 'string' && !!versionId(item.version_id) &&
          typeof item.percentage === 'number' && item.percentage > 0 && item.percentage <= 100) &&
        Math.abs(versions.reduce((sum, item) => sum + item.percentage!, 0) - 100) < 0.001) {
        return { version: versions.length === 1 ? versionId(versions[0].version_id!) : 'split', deploymentId: deployment.id,
          ...(versions.length > 1 && { versions }) };
      }
    } catch (error) {
      if ((error as { httpStatus?: number }).httpStatus !== 404) throw error;
    }
    const result = await this.request<{ id?: string; name?: string; created_on?: string } | undefined>(
      `/accounts/${accountId}/workers/workers/${worker}`, { jwt, retry: false, missingWorker: true });
    if (result === undefined) return;
    if (result?.name === worker && result.id && result.created_on) return { workerId: result.id, createdOn: result.created_on };
    throw new StudioError(502, '暂时无法核实 Cloudflare 目标，请检查网络后重试。');
  }

  listDatabases(accountId: string, name?: string) {
    return this.request<{ uuid: string; name: string }[]>(`/accounts/${accountId}/d1/database${name ? '?' + new URLSearchParams({ name }) : ''}`);
  }

  createDatabase(accountId: string, name: string) {
    return this.request<{ uuid: string; name: string }>(`/accounts/${accountId}/d1/database`, {
      retry: false, init: { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name }) },
    });
  }

  async d1Query<T = Record<string, unknown>>(accountId: string, dbId: string, statements: D1Statement[], readOnly = false) {
    const result = await this.request<D1Result<T>[]>(`/accounts/${accountId}/d1/database/${dbId}/query`, {
      retry: readOnly, init: { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(statements.length === 1 ? statements[0] : { batch: statements }) },
    });
    if (!Array.isArray(result) || result.length !== statements.length || !result.every(row => row.success !== false)) throw new StudioError(502, 'D1 查询失败');
    return result;
  }

  async deployStaticAssets(accountId: string, worker: string, files: ReadonlyMap<string, string>, beforeDeploy: () => Promise<WorkerModule | void>) {
    const script = scriptPath(accountId, worker);
    const hasher = await createBLAKE3();
    const manifest: Record<string, { hash: string; size: number }> = {};
    const paths = new Map<string, string>();
    for (const [name, path] of files) {
      if (name === '_redirects' || name === '_headers') continue;
      const bytes = readFileSync(path);
      const hash = hasher.init().update(bytes.toString('base64')).update(extname(name).slice(1)).digest('hex').slice(0, 32);
      manifest[`/${name}`] = { hash, size: bytes.length };
      paths.set(hash, path);
    }
    const session = await this.request<{ jwt: string; buckets: string[][] }>(`${script}/assets-upload-session`, {
      init: { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ manifest }) },
    });
    const single = singleAssetUploads(session.jwt);
    const buckets = single ? session.buckets.flat().map(hash => [hash]) : session.buckets.filter(bucket => bucket.length);
    let jwt = buckets.length ? '' : session.jwt;
    const upload = `/accounts/${accountId}/workers/assets/upload`;
    for (let index = 0; index < buckets.length; index += 3) {
      const uploads = await Promise.allSettled(buckets.slice(index, index + 3).map(async bucket => {
        const parts = bucket.map(hash => {
          const path = paths.get(hash);
          if (!path) throw new StudioError(502, 'Cloudflare 请求了清单以外的文件');
          return { hash, path, type: lookup(path) ?? 'application/octet-stream' };
        });
        if (single) {
          const [{ hash, path, type }] = parts;
          return this.request<{ jwt?: string }>(`${upload}/${hash}`, { jwt: session.jwt, timeout: 120_000,
            init: { method: 'POST', headers: { 'Content-Type': type }, body: await openAsBlob(path, { type }) } });
        }
        const body = new FormData();
        for (const { hash, path, type } of parts) body.append(hash, new File([readFileSync(path).toString('base64')], hash, { type }));
        return this.request<{ jwt?: string }>(`${upload}?base64=true`, { jwt: session.jwt, timeout: 120_000, init: { method: 'POST', body } });
      }));
      for (const result of uploads) {
        if (result.status === 'rejected') throw result.reason;
        jwt = result.value?.jwt || jwt;
      }
    }
    if (!jwt) throw new StudioError(502, 'Cloudflare 未返回静态资产上传回执');
    const redirects = files.get('_redirects');
    const headers = files.get('_headers');
    const metadata = new FormData();
    const config = {
      html_handling: 'force-trailing-slash',
      not_found_handling: '404-page',
      ...(redirects && { _redirects: readFileSync(redirects, 'utf8') }),
      ...(headers && existsSync(headers) && { _headers: readFileSync(headers, 'utf8') }),
    };
    const module = await beforeDeploy();
    metadata.set('metadata', JSON.stringify({ compatibility_date: '2026-12-10',
      assets: { jwt, config: { ...config, ...(module && { run_worker_first: ['/api/comments', '/api/comments/*'] }) } },
      ...(module && { main_module: 'comments-worker.js', bindings: module.bindings }),
    }));
    if (module) metadata.set('comments-worker.js', new File([module.source], 'comments-worker.js', { type: 'application/javascript+module' }));
    const deployed = await this.request<{ deployment_id: string }>(script, { init: { method: 'PUT', body: metadata }, retry: false });
    return versionId(deployed.deployment_id);
  }

  async enableWorkersDev(accountId: string, worker: string, _created = false, enabled: boolean | null = true) {
    if (enabled === null) {
      const current = await this.request<{ enabled: boolean }>(`${scriptPath(accountId, worker)}/subdomain`);
      enabled = current.enabled;
    }
    await this.request(`${scriptPath(accountId, worker)}/subdomain`, { retry: false, init: { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled, previews_enabled: false }) } });
  }
}
