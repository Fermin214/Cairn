import { execFile } from 'node:child_process';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { repositoryRoot } from '@cairn/shared';
import { z } from 'zod';
import { runFile } from './media.ts';
import type { CloudflareAccount, CloudflareLogin } from '../contracts.ts';
import { StudioError } from './fs-utils.ts';

const require = createRequire(import.meta.url);
const cfRoot = dirname(require.resolve('cf/package.json'));
export const cfEntrypoint = join(cfRoot, 'bin', 'cf');
export const cfProfile = 'cairn';
export const cfScopes = ['account:read', 'workers_scripts:write'];
export const accountIdSchema = z.string().regex(/^[a-f\d]{32}$/i);
const account = z.object({ id: accountIdSchema, name: z.string() });
export const subdomainHelp = '这个 Cloudflare 账号还没有开通 workers.dev。到 Cloudflare 控制台的「Compute → Workers & Pages」设置子域名，再回来重试。';

export function cfEnvironment(accountId?: string, worker?: string) {
  const env: NodeJS.ProcessEnv = { ...process.env, NO_COLOR: '1', CLOUDFLARE_AUTH_PROFILE: cfProfile, CLOUDFLARE_ACCOUNT_ID: accountId, CAIRN_WORKER: worker };
  for (const key of ['CLOUDFLARE_API_TOKEN', 'CLOUDFLARE_API_KEY', 'CLOUDFLARE_EMAIL', 'CF_API_TOKEN', 'CF_API_KEY', 'CF_EMAIL']) delete env[key as keyof typeof env];
  return env;
}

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

export async function cfAccounts(run: (file: string, args: string[], options: { cwd: string; env: NodeJS.ProcessEnv; timeout: number }) => Promise<{ stdout: string }> = runFile): Promise<CloudflareAccount[]> {
  try {
    const { stdout } = await run(process.execPath, [cfEntrypoint, 'accounts', 'list', '--per-page', '50', '--quiet', '--profile', cfProfile],
      { cwd: repositoryRoot, env: { ...cfEnvironment(), CI: '1' }, timeout: 60_000 });
    return z.array(account).parse(JSON.parse(stdout));
  } catch (error) { throw cfError(error); }
}

export type LoginMode = 'browser' | 'device';
type DeviceCode = { url: string; code: string };
export const cfLoginArgs = (mode: LoginMode) => ['auth', 'create', cfProfile, mode === 'browser' ? '--no-device' : '--device', '--scopes', ...cfScopes];
export function startCfLogin(mode: LoginMode, device: (info: DeviceCode) => void) {
  let output = '';
  const controller = new AbortController();
  const env = cfEnvironment();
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

export function cfSubdomainModules() {
  return ['auth-token-CocT-upK.mjs', 'oauth-C_B_KG1W.mjs'].map(file => pathToFileURL(join(cfRoot, 'dist', file)).href);
}

export async function workersAddress(id: string, worker: string) {
  const account = accountIdSchema.parse(id);
  const [auth, oauth] = cfSubdomainModules();
  const program = `import { t as token } from ${JSON.stringify(auth)};
    import { h as profile } from ${JSON.stringify(oauth)};
    profile(${JSON.stringify(cfProfile)});
    const reply = await fetch('https://api.cloudflare.com/client/v4/accounts/${account}/workers/subdomain', {
      headers: { Authorization: 'Bearer ' + await token() }, signal: AbortSignal.timeout(15000),
    });
    const data = await reply.json();
    console.log(JSON.stringify({ status: reply.status, subdomain: data.result?.subdomain }));`;
  let result: { status: number; subdomain?: string };
  try { result = JSON.parse((await runFile(process.execPath, ['--input-type=module', '-e', program], { cwd: repositoryRoot, env: cfEnvironment(account) })).stdout); }
  catch (error) { throw cfError(error); }
  if (result.status === 404 || (result.status === 200 && !result.subdomain)) throw new StudioError(400, subdomainHelp);
  if (result.status === 401) throw new StudioError(401, 'Cloudflare 登录已失效，请重新连接。');
  if (result.status === 403) throw new StudioError(403, 'Cloudflare 账号权限不足，无法读取 workers.dev 地址。');
  if (result.status !== 200 || !result.subdomain) throw new StudioError(502, '无法读取 workers.dev 地址，请检查 Cloudflare 连接。');
  return `https://${worker}.${result.subdomain}.workers.dev`;
}

async function workerRecord(accountId: string, worker: string, command: string[], deadline: number) {
  const { stdout } = await runFile(process.execPath, [cfEntrypoint, 'workers', ...command, '--worker', worker, '--profile', cfProfile, '--quiet'],
    { cwd: repositoryRoot, env: cfEnvironment(accountId), timeout: Math.max(1, deadline - Date.now()), windowsHide: true });
  return JSON.parse(stdout) as unknown;
}

const annotations = z.object({ 'workers/message': z.string().optional() }).optional();

export async function cloudDeployment(accountId: string, worker: string, candidate?: { id: string; previous?: string }) {
  const deadline = Date.now() + 20_000;
  try {
    const parsed = z.object({ deployments: z.array(z.object({ created_on: z.string().optional(), annotations,
      versions: z.array(z.object({ version_id: z.string(), percentage: z.number() })) })) });
    const raw = await workerRecord(accountId, worker, ['deployments', 'list'], deadline);
    const deployed = parsed.parse(Array.isArray(raw) ? { deployments: raw } : raw).deployments[0];
    if (!deployed?.versions.length) return;
    const { versions } = deployed;
    if (versions.length !== 1 || versions[0].percentage !== 100) return { versionId: 'split' };
    const versionId = versions[0].version_id;
    let message = deployed.annotations?.['workers/message'];
    if (candidate && versionId !== candidate.previous && message !== `Cairn ${candidate.id}`) {
      const version = z.object({ annotations }).parse(await workerRecord(accountId, worker, ['versions', 'get', versionId], deadline));
      message = version.annotations?.['workers/message'];
    }
    return { versionId, message, time: deployed.created_on };
  } catch (error) {
    const text = String((error as { stderr?: string }).stderr ?? (error as Error).message);
    if (/no such worker|worker.*does not exist|script.*not found|10007/i.test(text)) return;
    throw cfError(error);
  }
}

export async function cloudVersion(accountId: string, worker: string) {
  return (await cloudDeployment(accountId, worker))?.versionId;
}
