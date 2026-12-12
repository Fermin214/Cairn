import { spawn } from 'node:child_process';
import { existsSync, openSync, closeSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { inspect, parseArgs } from 'node:util';
import { z } from 'zod';
import { contentDirectory, operationId, repositoryRoot, sessionSchema, targetSchema } from '@cairn/shared';
import { adoptDeployment, adoptionInput, applyCandidate, candidateInput } from './candidate.ts';
import { editsInput, proposalInput, runEdit } from './edits.ts';
import { StudioError } from './fs-utils.ts';
import { connectionFile, connectionFor, sendLocal, siteStatus } from './local-commands.ts';
import type { Connection, LocalCommand } from './local-commands.ts';
import { privateDirectory } from './local-settings.ts';
import { hasFfmpeg } from './media.ts';
import { validate } from './publish.ts';
import { createBackup, restoreBackup } from './backup.ts';
import { cfAccounts } from './cloudflare.ts';
import { validationMessage } from './validation.ts';
import { ContentStore } from './store.ts';
import { validateThemeFile } from './theme-colors.ts';
import { initializeWorkspace, isExampleWorkspace, saveWorkspaceDirectory, switchInput } from './workspace.ts';

const help = `Cairn Studio
  无参数启动工作台，可加 --dev 或 --no-open
  doctor [--video]
  init --name 名称 [--url 网址] [--bilingual]
  status | validate
  read --target JSON
  propose --input JSON
  apply 候选提案ID [--indexes JSON] | undo 操作ID
  preview [--proposal ID] [--stop] | selection
  publish login
  publish prepare --worker 名称 [--url 网址] [--account 名称] [--select JSON] [--resolutions JSON] [--full]
  publish prepare --worker 名称 --url 网址 --dry-run
  publish apply 候选ID [--dry-run]
  publish adopt --worker 名称 --source 内容仓目录 --content-commit SHA --program-commit SHA --version Worker版本 --run Actions链接 [--account 名称] [--url 网址]
  backup save --remote 仓库网址 | backup restore --source 备份目录 --dir 新目录
  通用参数 --dir 目录、--json，编辑会话可加 --session ID`;

async function activeConnection(store: ContentStore) {
  const connection = connectionFor(store);
  if (!connection) return;
  try { await sendLocal(connection, { action: 'status' }); return connection; }
  catch (error) {
    if (!(error instanceof TypeError)) throw error;
    rmSync(connectionFile(store), { force: true });
  }
}

async function publishingAccount(name?: string) {
  const accounts = await cfAccounts();
  const account = name ? accounts.find(account => account.name === name) : accounts.length === 1 ? accounts[0] : undefined;
  if (!account) throw new StudioError(400, accounts.length ? `请用 --account 选择账号：${accounts.map(account => account.name).join('、')}` : '请先运行 publish login 连接 Cloudflare');
  return account;
}

async function startService(store: ContentStore): Promise<Connection> {
  if (isExampleWorkspace(store.root)) throw new StudioError(403, '先用 init 建站，或用 --dir 打开自己的站点');
  store.site();
  const log = openSync(join(privateDirectory(store.root), 'studio.log'), 'a', 0o600);
  const child = spawn(process.execPath, [join(repositoryRoot, 'studio', 'start.ts'), 'serve', '--dir', store.root], {
    detached: true, windowsHide: true, stdio: ['ignore', log, log], env: { ...process.env, CAIRN_SERVICE_OWNER: 'cli' },
  });
  closeSync(log);
  child.unref();
  for (let i = 0; i < 100 && child.exitCode === null; i++) {
    const connection = connectionFor(store);
    if (connection && connection.pid === child.pid) return connection;
    await delay(100);
  }
  if (child.exitCode === null) child.kill();
  throw new StudioError(503, '本机预览服务启动失败，请查看内容目录 .cairn/studio.log');
}

function show(result: unknown, json: boolean) {
  console.log(json ? JSON.stringify(result) : typeof result === 'string' ? result : inspect(result, { depth: 5, colors: process.stdout.isTTY, maxArrayLength: Infinity }));
}

export async function runCli(args: string[]) {
  const envFile = join(repositoryRoot, '.env');
  if (existsSync(envFile)) process.loadEnvFile(envFile);
  try {
    const { values, positionals } = parseArgs({ args, allowPositionals: true, options: {
      dir: { type: 'string' }, json: { type: 'boolean' }, help: { type: 'boolean' }, name: { type: 'string' },
      url: { type: 'string' }, bilingual: { type: 'boolean' }, video: { type: 'boolean' }, stop: { type: 'boolean' },
      session: { type: 'string' }, target: { type: 'string' }, proposal: { type: 'string' }, input: { type: 'string' }, indexes: { type: 'string' },
      remote: { type: 'string' }, source: { type: 'string' }, worker: { type: 'string' }, account: { type: 'string' }, full: { type: 'boolean' }, 'dry-run': { type: 'boolean' }, select: { type: 'string' },
      resolutions: { type: 'string' },
      'content-commit': { type: 'string' }, 'program-commit': { type: 'string' }, version: { type: 'string' }, run: { type: 'string' },
    } });
    const [command, operand, id, ...extras] = positionals;
    if (values.help) { show(help, !!values.json); return; }
    if (extras.length || (command !== 'publish' && id)) throw new StudioError(400, '参数过多，请查看 --help');
    const store = new ContentStore(contentDirectory(values.dir));
    const output = (result: unknown) => show(result, !!values.json);
    const session = sessionSchema.parse(values.session ?? 'local');
    const parse = (text: string | undefined, flag: string): unknown => {
      if (!text) throw new StudioError(400, `请提供 ${flag} JSON`);
      return JSON.parse(text);
    };
    if (command === 'serve') {
      process.env.CAIRN_CONTENT_DIR = store.root;
      await import('./index.ts');
      return;
    }
    if (command === 'doctor') {
      output({ node: process.version, node24: Number(process.versions.node.split('.')[0]) === 24,
        installed: existsSync(join(repositoryRoot, 'node_modules', 'astro')), siteFound: !isExampleWorkspace(store.root) && existsSync(store.path('site.json')),
        ...(values.video ? { ffmpeg: await hasFfmpeg() } : {}) });
      return;
    }
    if (command === 'init') {
      const directory = values.dir ?? process.env.CAIRN_CONTENT_DIR ?? join(homedir(), 'Cairn Site');
      const requested = new ContentStore(contentDirectory(directory));
      const initialized = existsSync(requested.path('site.json')) ? requested.root : initializeWorkspace(switchInput.parse({ directory,
        site: { name: values.name, url: values.url, bilingual: !!values.bilingual } }));
      saveWorkspaceDirectory(envFile, initialized);
      output({ site: siteStatus(new ContentStore(initialized)), directory: initialized });
      return;
    }
    if (command === 'backup' && operand === 'save' && values.remote) { output(await createBackup(store, values.remote)); return; }
    if (command === 'backup' && operand === 'restore' && values.source && values.dir) { output(restoreBackup(store, contentDirectory(values.source))); return; }
    if (command === 'validate') {
      validate(store);
      validateThemeFile(store.root);
      output({ valid: true }); return;
    }
    if (command === 'publish' && operand === 'login') {
      if (!process.stdin.isTTY) throw new StudioError(403, '请在交互终端完成浏览器授权');
      output(await cfAccounts(true));
      return;
    }
    if (command === 'publish' && operand === 'apply') {
      if (values.worker || values.account || values.url || values.select || values.resolutions) {
        throw new StudioError(400, '部署目标与范围须在 publish prepare 时指定');
      }
      if (!process.stdin.isTTY) throw new StudioError(403, '请在交互终端由作者输入候选 ID');
      const dryRun = !!values['dry-run'];
      output(await applyCandidate(store, operationId.parse(id), dryRun, async summary => {
        console.error(inspect({ operation: dryRun ? '部署演练' : '公开部署', ...summary }, { depth: null, colors: false, maxArrayLength: Infinity }));
        const terminal = createInterface({ input: process.stdin, output: process.stderr });
        try { return (await terminal.question('确认目标与范围后，输入完整候选 ID：')).trim() === summary.id; }
        finally { terminal.close(); }
      }));
      return;
    }
    if (command === 'publish' && operand === 'adopt') {
      const account = await publishingAccount(values.account);
      output(await adoptDeployment(store, adoptionInput.parse({ accountId: account.id, worker: values.worker, url: values.url,
        directory: values.source, contentCommit: values['content-commit'], programCommit: values['program-commit'], versionId: values.version, run: values.run })));
      return;
    }
    let request: LocalCommand;
    switch (command) {
      case 'status': request = { action: 'status' }; break;
      case 'read': request = { action: 'read', target: targetSchema.parse(parse(values.target, '--target')) }; break;
      case 'propose': request = { action: 'propose', input: proposalInput.parse({ session, ...z.looseObject({}).parse(parse(values.input, '--input')) }) }; break;
      case 'apply': request = { action: 'apply', id: operationId.parse(operand), session, indexes: values.indexes ? z.array(z.number()).parse(parse(values.indexes, '--indexes')) : undefined }; break;
      case 'undo': request = { action: 'undo', id: operationId.parse(operand) }; break;
      case 'selection': request = { action: 'selection', session }; break;
      case 'preview': request = values.stop ? { action: 'preview-stop' } : { action: 'preview', session, proposal: values.proposal ? operationId.parse(values.proposal) : undefined }; break;
      case 'publish': {
        if (operand !== 'prepare') throw new StudioError(400, '请选择 publish prepare、publish apply 或 publish adopt');
        const account = values['dry-run'] ? undefined : await publishingAccount(values.account);
        request = { action: 'publish-prepare', input: candidateInput.parse({ worker: values.worker, accountId: account?.id, url: values.url,
          full: values.full, select: values.select ? parse(values.select, '--select') : [],
          resolutions: values.resolutions ? parse(values.resolutions, '--resolutions') : undefined }) }; break;
      }
      default: throw new StudioError(400, '未知命令，请查看 --help');
    }
    let connection = await activeConnection(store);
    if (!connection && (request.action === 'preview' || request.action === 'publish-prepare')) connection = await startService(store);
    if (connection) {
      if (request.action === 'preview-stop') {
        await sendLocal(connection, { action: 'end-session', session });
        const result = await sendLocal(connection, request);
        if (connection.owner === 'cli') await sendLocal(connection, { action: 'shutdown' });
        output(result);
      } else {
        const result = await sendLocal(connection, request);
        if (request.action === 'publish-prepare' && result.status === 'needs-resolutions') {
          if (!values.json) console.error('请用 --resolutions 传入各项选择，例如 {"依赖ID":"remove"}');
          process.exitCode = 1;
        }
        output(result);
      }
    } else if (request.action === 'status') output(siteStatus(store));
    else if (request.action === 'preview-stop') output({ stopped: true });
    else if (request.action === 'selection') output({ selection: null });
    else {
      if (isExampleWorkspace(store.root) && request.action !== 'read') throw new StudioError(403, '请先建立自己的站点');
      output(runEdit(store, editsInput.parse(request)));
    }
  } catch (error) {
    const message = validationMessage(error, contentDirectory()) ?? (error instanceof Error ? error.message : String(error));
    const code = error instanceof StudioError ? error.statusCode : 400;
    if (args.includes('--json')) show({ error: { code, message } }, true);
    else console.error(message);
    process.exitCode = 1;
  }
}
