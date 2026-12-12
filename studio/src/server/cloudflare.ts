import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { readdirSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { repositoryRoot } from '@cairn/shared';
import { z } from 'zod';
import { runFile } from './media.ts';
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
  const env = { ...process.env, NO_COLOR: '1', CLOUDFLARE_AUTH_PROFILE: cfProfile, CLOUDFLARE_ACCOUNT_ID: accountId, CAIRN_WORKER: worker };
  for (const key of ['CLOUDFLARE_API_TOKEN', 'CLOUDFLARE_API_KEY', 'CLOUDFLARE_EMAIL', 'CF_API_TOKEN', 'CF_API_KEY', 'CF_EMAIL']) delete env[key as keyof typeof env];
  return env;
}

export function cfError(error: unknown) {
  const failure = error as { stderr?: string; stdout?: string; message?: string };
  const text = [failure.stderr, failure.stdout, failure.message].filter(Boolean).join('\n');
  if (/register.{0,70}(workers\.dev|subdomain)|workers\.dev.{0,60}subdomain is not/i.test(text)) return new StudioError(400, subdomainHelp);
  if (/not logg|no credentials|authentication|unauthorized|re-authenticate/i.test(text)) return new StudioError(401, 'Cloudflare 登录已失效，请重新连接 Cloudflare。');
  return new StudioError(502, 'Cloudflare 操作失败，请检查网络、账户权限或 Worker 的部署记录后重试。');
}

export async function cfAccounts(login = false) {
  const run = (args: string[]) => runFile(process.execPath, [cfEntrypoint, ...args, '--profile', cfProfile],
    { cwd: repositoryRoot, env: cfEnvironment(), timeout: login ? 300_000 : 60_000 });
  try {
    if (login) await run(['auth', 'login', '--scopes', ...cfScopes]);
    return z.array(account).parse(JSON.parse((await run(['accounts', 'list', '--per-page', '50', '--quiet'])).stdout));
  } catch (error) { throw cfError(error); }
}

export async function workersAddress(id: string, worker: string) {
  const account = accountIdSchema.parse(id);
  const files = readdirSync(join(cfRoot, 'dist'));
  const file = files.find(name => /^auth-token-.+\.mjs$/.test(name));
  const oauth = files.find(name => name === 'oauth-C_B_KG1W.mjs');
  if (!file || !oauth) throw new StudioError(500, '找不到锁定版 Cloudflare 登录组件，请重新运行 npm ci。');
  const program = `import { t as token } from ${JSON.stringify(pathToFileURL(join(cfRoot, 'dist', file)).href)};
    import { h as profile } from ${JSON.stringify(pathToFileURL(join(cfRoot, 'dist', oauth)).href)};
    profile('cairn');
    const reply = await fetch('https://api.cloudflare.com/client/v4/accounts/${account}/workers/subdomain', {
      headers: { Authorization: 'Bearer ' + await token() }, signal: AbortSignal.timeout(15000),
    });
    const data = await reply.json();
    console.log(JSON.stringify({ status: reply.status, subdomain: data.result?.subdomain }));`;
  let result: { status: number; subdomain?: string };
  try { result = JSON.parse((await runFile(process.execPath, ['--input-type=module', '-e', program], { cwd: repositoryRoot, env: cfEnvironment(account) })).stdout); }
  catch (error) { throw cfError(error); }
  if (result.status === 404 || (result.status === 200 && !result.subdomain)) throw new StudioError(400, subdomainHelp);
  if (result.status !== 200 || !result.subdomain) throw new StudioError(401, '无法读取 workers.dev 地址，请重新连接 Cloudflare 并核对账号权限。');
  return `https://${worker}.${result.subdomain}.workers.dev`;
}

async function workerRecord(accountId: string, worker: string, command: string[]) {
  const { stdout } = await runFile(process.execPath, [cfEntrypoint, 'workers', ...command, '--worker', worker, '--profile', cfProfile, '--quiet'],
    { cwd: repositoryRoot, env: cfEnvironment(accountId) });
  return JSON.parse(stdout) as unknown;
}

const annotations = z.object({ 'workers/message': z.string().optional() }).optional();

export async function cloudDeployment(accountId: string, worker: string, candidate?: { id: string; previous?: string }) {
  try {
    const parsed = z.object({ deployments: z.array(z.object({ created_on: z.string().optional(), annotations,
      versions: z.array(z.object({ version_id: z.string(), percentage: z.number() })) })) });
    const raw = await workerRecord(accountId, worker, ['deployments', 'list']);
    const deployed = parsed.parse(Array.isArray(raw) ? { deployments: raw } : raw).deployments[0];
    if (!deployed?.versions.length) return;
    const { versions } = deployed;
    if (versions.length !== 1 || versions[0].percentage !== 100) return { versionId: 'split' };
    const versionId = versions[0].version_id;
    let message = deployed.annotations?.['workers/message'];
    if (candidate && versionId !== candidate.previous && message !== `Cairn ${candidate.id}`) {
      const version = z.object({ annotations }).parse(await workerRecord(accountId, worker, ['versions', 'get', versionId]));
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
