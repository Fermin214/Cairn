import { spawn } from 'node:child_process';
import { closeSync, existsSync, openAsBlob, openSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { inspect, parseArgs } from 'node:util';
import { z } from 'zod';
import { contentDirectory, operationId, repositoryRoot, sessionSchema } from '@cairn/shared';
import { collections } from '../contracts.ts';
import { candidateInput, UnresolvedPublishDependencies } from './candidate.ts';
import { cfAccounts, startCfLogin } from './cloudflare.ts';
import { callApi, connectionFile, connectionFor } from './connection.ts';
import type { Connection } from './connection.ts';
import { CairnCore } from './core.ts';
import { StudioError } from './fs-utils.ts';
import { privateDirectory } from './local-settings.ts';
import { hasFfmpeg } from './media.ts';
import { automaticSource, vaultFiles } from './migration.ts';
import type { ContentStore } from './store.ts';
import { validationMessage } from './validation.ts';
import { initializeWorkspace, isExampleWorkspace, saveWorkspaceDirectory, switchInput } from './workspace.ts';

const help = `Cairn Studio
  serve | doctor [--video] | init --name 名称 [--url 网址] [--bilingual] | validate | status
  list [类别] | get 类别 [ID] | read --target JSON
  save 类别 [ID] --input JSON | delete 类别 ID | reorder 类别 --input JSON
  import-media 文件 | import-notes --input JSON | import [--source 目录] [--apply] [--select JSON] [--category 分类] [--redirects]
  preview [--route 路径] [--refresh|--stop] | selection [--clear]
  preferences [get] | preferences save --input JSON
  publish-check [--input JSON] | publish login [--device]
  publish prepare --worker 名称 [--account 名称] [--url 网址] [--select JSON] [--resolutions JSON] [--full] [--dry-run]
  publish apply 候选ID [--dry-run]
  通用参数 --dir 目录、--json，预览和选区可加 --session ID`;

async function activeConnection(store: ContentStore) {
  const connection = connectionFor(store);
  if (!connection) return;
  try { await callApi(connection, 'GET', '/api/connection'); return connection; }
  catch (error) {
    if (!(error instanceof TypeError)) throw error;
    rmSync(connectionFile(store), { force: true });
  }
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

async function publishingAccount(name?: string) {
  const accounts = await cfAccounts();
  const account = name ? accounts.find(account => account.name === name) : accounts.length === 1 ? accounts[0] : undefined;
  if (!account) throw new StudioError(400, accounts.length ? `请用 --account 选择账号：${accounts.map(account => account.name).join('、')}` : '请先运行 publish login 连接 Cloudflare');
  return account;
}

export async function runCli(args: string[]) {
  const envFile = join(repositoryRoot, '.env');
  if (existsSync(envFile)) process.loadEnvFile(envFile);
  try {
    const { values, positionals } = parseArgs({ args, allowPositionals: true, options: {
      dir: { type: 'string' }, json: { type: 'boolean' }, help: { type: 'boolean' }, name: { type: 'string' },
      url: { type: 'string' }, bilingual: { type: 'boolean' }, video: { type: 'boolean' }, device: { type: 'boolean' },
      stop: { type: 'boolean' }, refresh: { type: 'boolean' }, session: { type: 'string' }, target: { type: 'string' },
      input: { type: 'string' }, route: { type: 'string' }, clear: { type: 'boolean' }, path: { type: 'string' },
      apply: { type: 'boolean' }, category: { type: 'string' }, redirects: { type: 'boolean' }, source: { type: 'string' },
      worker: { type: 'string' }, account: { type: 'string' }, full: { type: 'boolean' }, 'dry-run': { type: 'boolean' },
      select: { type: 'string' }, resolutions: { type: 'string' },
    } });
    const [command, operand, id, ...extra] = positionals;
    const output = (result: unknown) => console.log(values.json ? JSON.stringify(result) : typeof result === 'string' ? result : inspect(result, { depth: null, colors: false }));
    if (values.help) { output(help); return; }
    if (extra.length || id && !['get', 'save', 'delete', 'publish'].includes(command)) throw new StudioError(400, '参数过多，请查看 --help');
    const root = contentDirectory(values.dir);
    if (command === 'serve') {
      process.env.CAIRN_CONTENT_DIR = root;
      await import('./index.ts');
      return;
    }
    if (command === 'doctor') {
      output({ node: process.version, node24: Number(process.versions.node.split('.')[0]) === 24,
        installed: existsSync(join(repositoryRoot, 'node_modules', 'astro')), siteFound: !isExampleWorkspace(root) && existsSync(join(root, 'site.json')),
        ...(values.video ? { ffmpeg: await hasFfmpeg() } : {}) });
      return;
    }
    if (command === 'init') {
      const directory = contentDirectory(values.dir ?? process.env.CAIRN_CONTENT_DIR ?? join(homedir(), 'Cairn Site'));
      const initialized = existsSync(join(directory, 'site.json')) ? directory : initializeWorkspace(switchInput.parse({ directory,
        site: { name: values.name, url: values.url, bilingual: !!values.bilingual } }));
      saveWorkspaceDirectory(envFile, initialized);
      output({ site: new CairnCore(initialized).status(), directory: initialized });
      return;
    }
    const parse = (text: string | undefined, flag: string) => {
      if (!text) throw new StudioError(400, `请提供 ${flag} JSON`);
      return JSON.parse(text) as unknown;
    };
    const input = () => parse(values.input, '--input');
    const core = new CairnCore(root, { ffmpeg: ['import-media', 'import-notes', 'import'].includes(command) && await hasFfmpeg() });
    if (command === 'publish') {
      if (operand === 'login') {
        if (!process.stdin.isTTY || (values.device && !process.stderr.isTTY)) throw new StudioError(403, '请在交互终端完成 Cloudflare 授权');
        const login = startCfLogin(values.device ? 'device' : 'browser', ({ url, code }) => process.stderr.write(`打开 ${url}，输入设备码 ${code}\n`));
        process.once('SIGINT', login.stop);
        try { await login.done; output(await cfAccounts()); }
        finally { process.off('SIGINT', login.stop); }
        return;
      }
      const dryRun = !!values['dry-run'];
      if (operand === 'apply') {
        if (values.worker || values.account || values.url || values.select || values.resolutions) throw new StudioError(400, '部署目标与范围须在 publish prepare 时指定');
        if (!process.stdin.isTTY) throw new StudioError(403, '请在交互终端由作者输入候选 ID');
        output(await core.publish({ id: operationId.parse(id) }, console.error, dryRun, async summary => {
          console.error(inspect({ operation: dryRun ? '部署演练' : '公开部署', ...summary }, { depth: null, colors: false, maxArrayLength: Infinity }));
          const terminal = createInterface({ input: process.stdin, output: process.stderr });
          try { return (await terminal.question('确认目标与范围后，输入完整候选 ID：')).trim() === summary.id; }
          finally { terminal.close(); }
        }));
        return;
      }
      if (operand !== 'prepare') throw new StudioError(400, '请选择 publish prepare 或 publish apply');
      const account = dryRun ? undefined : await publishingAccount(values.account);
      const select = values.select ? parse(values.select, '--select') : [];
      if (values.select && Array.isArray(select) && !select.length && !values.full) throw new StudioError(400, '请至少选择一项发布内容');
      try {
        const { preview, ...candidate } = await core.preparePublish(candidateInput.parse({ worker: values.worker, accountId: account?.id, url: values.url,
          full: values.full, select, resolutions: values.resolutions ? parse(values.resolutions, '--resolutions') : undefined }), dryRun);
        output(process.stdin.isTTY ? { ...candidate, preview } : candidate);
        if (process.stdin.isTTY) {
          const terminal = createInterface({ input: process.stdin, output: process.stderr });
          try { await terminal.question('核对访客版后，按回车关闭预览。'); }
          finally { terminal.close(); }
        }
      } catch (error) {
        if (!(error instanceof UnresolvedPublishDependencies)) throw error;
        output({ status: 'needs-resolutions', dependencies: error.dependencies });
        process.exitCode = 1;
      } finally { await core.close(); }
      return;
    }
    if (command === 'validate') { output(core.validate()); return; }

    let connection = await activeConnection(core.store);
    const run = async <T>(method: string, path: string, direct: () => T | Promise<T>, body?: unknown): Promise<T> =>
      connection ? callApi(connection, method, `/api${path}`, body) : direct();
    const write = () => { if (core.usingExampleContent) throw new StudioError(403, '请先建立自己的站点'); };
    const session = sessionSchema.parse(values.session ?? 'local');
    const key = id ?? 'index';
    const entry = `/entities/${encodeURIComponent(operand ?? '')}/${encodeURIComponent(key)}`;
    switch (command) {
      case 'status': output(await run('GET', '/status', () => core.status())); break;
      case 'list': {
        const kinds = operand ? [operand] : collections;
        const lists = await Promise.all(kinds.map(kind => run('GET', `/entities/${encodeURIComponent(kind)}`, () => core.list(kind))));
        output(lists.flat()); break;
      }
      case 'get': {
        if (operand === 'appearance') output(await run('GET', '/appearance', () => core.appearance()));
        else output(await run('GET', entry, () => core.get(operand, key)));
        break;
      }
      case 'read': {
        const target = parse(values.target, '--target');
        output(await run('GET', `/target?${new URLSearchParams({ target: JSON.stringify(target) })}`, () => core.readTarget(target)));
        break;
      }
      case 'save': {
        write(); const body = input();
        output(operand === 'appearance' ? await run('PATCH', '/appearance', () => core.patchAppearance(body), body) :
          await run('PUT', entry, () => core.save(operand, key, body), body)); break;
      }
      case 'delete':
        write();
        output(operand === 'media' ? await run('POST', '/media/remove-local', () => core.removeLocalMedia([key]), [key]) :
          await run('DELETE', entry, () => core.delete(operand, key))); break;
      case 'reorder': {
        write(); const body = input();
        output(await run('PUT', `/order/${encodeURIComponent(operand)}`, () => core.reorder(operand, body), body)); break;
      }
      case 'import-media': {
        write(); const body = { path: operand ?? values.path };
        output(await run('POST', '/media/import', () => core.importMediaFile(body), body)); break;
      }
      case 'import': case 'import-notes': {
        if (command === 'import-notes' && !values.input && !values.source && !values.apply && !values.select) {
          output(await run('GET', '/obsidian/paths', () => core.notePaths())); break;
        }
        write();
        const typed = z.object({ paths: z.array(z.string()).optional(), rows: z.array(z.object({ path: z.string(), category: z.string().optional(), date: z.iso.date().optional(), slug: z.string().optional() })).optional(),
          redirects: z.boolean().optional(), acceptSuggestions: z.boolean().optional() }).parse(values.input ? input() : {});
        const source = values.source ? resolve(values.source) : undefined;
        const explicit = values.select ? z.array(z.string()).parse(parse(values.select, '--select')) : typed.paths ?? typed.rows?.map(row => row.path);
        let scan;
        if (connection && source) {
          const files = vaultFiles(source);
          const paths = explicit ?? [...files.keys()].filter(automaticSource);
          const form = new FormData();
          form.set('source', 'directory');
          for (const path of paths) form.append('path', path);
          for (const [name, file] of files) form.append('files', await openAsBlob(file), encodeURIComponent(name));
          scan = await callApi(connection, 'POST', '/api/obsidian/scan', form) as ReturnType<CairnCore['scanNotes']>;
        } else {
          const paths = explicit ?? (!source && command === 'import' ? core.notePaths().filter(path => !path.includes('/')) : undefined);
          scan = await run('POST', '/obsidian/scan', () => core.scanNotes({ paths }, undefined, source), { paths });
        }
        if (!values.apply && !typed.rows) { output(scan); break; }
        const rows = typed.rows ?? scan.rows.filter(row => row.state !== 'existing' && (!row.dateIssue || row.blocked)).map(row => ({ path: row.path, category: values.category }));
        const body = { id: scan.id, rows, redirects: values.redirects ?? typed.redirects, acceptSuggestions: typed.acceptSuggestions };
        const results = await run('POST', '/obsidian/apply', () => core.applyNotes(body), body);
        const pending = typed.rows ? [] : scan.rows.filter(row => row.dateIssue && !row.blocked && row.state !== 'existing').map(row => ({ path: row.path, id: row.id, error: row.dateIssue }));
        const report = [...results, ...pending];
        output(values.json ? { results: report } : report.map(row => `${row.path}：${row.error ?? '已导入'}`).join('\n') || '没有需要导入的笔记');
        break;
      }
      case 'preferences': {
        if (!operand || operand === 'get') output(await run('GET', '/preferences', () => core.preferences()));
        else if (operand === 'save') { write(); const body = input(); output(await run('PUT', '/preferences', () => core.savePreferences(body), body)); }
        else throw new StudioError(400, '请选择 preferences get 或 preferences save');
        break;
      }
      case 'publish-check': {
        const body = values.input ? input() : undefined;
        output(await run('POST', '/publish/plan', () => core.publishPlan(body), body)); break;
      }
      case 'selection':
        if (values.clear && connection) output(await callApi(connection, 'DELETE', '/api/selection', { session }));
        else output(await run('GET', `/selection?session=${session}`, () => core.selection(session))); break;
      case 'preview':
        if (values.stop) {
          if (!connection) { output({ stopped: true }); break; }
          output(await callApi(connection, 'DELETE', '/api/preview', { session }));
          await callApi(connection, 'POST', '/api/end-session', { session });
          if (connection.owner === 'cli') await callApi(connection, 'POST', '/api/shutdown');
        } else {
          connection ??= await startService(core.store);
          output(await callApi(connection, 'POST', '/api/preview', { session, route: values.route, refresh: values.refresh }));
        }
        break;
      default: throw new StudioError(400, '未知命令，请查看 --help');
    }
  } catch (error) {
    const message = validationMessage(error, contentDirectory()) ?? (error instanceof Error ? error.message : String(error));
    const code = error instanceof StudioError ? error.statusCode : 400;
    if (args.includes('--json')) console.log(JSON.stringify({ error: { code, message } }));
    else console.error(message);
    process.exitCode = 1;
  }
}
