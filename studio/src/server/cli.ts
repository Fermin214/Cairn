import { spawn } from 'node:child_process';
import { closeSync, existsSync, openAsBlob, openSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { inspect, parseArgs } from 'node:util';
import { z } from 'zod';
import { contentDirectory, repositoryRoot } from '@cairn/shared/node';
import { sessionSchema } from '@cairn/shared/operations';
import { collections } from '@cairn/shared';
import { startCfLogin } from './cloudflare.ts';
import { callApi, connectionFor } from './connection.ts';
import type { Connection } from './connection.ts';
import { CairnCore } from './core.ts';
import { StudioError } from './fs-utils.ts';
import { privateDirectory } from './local-settings.ts';
import { hasFfmpeg } from './media.ts';
import { directoryImportFiles } from './migration.ts';
import { PublishCheckError } from './publish.ts';
import type { ContentStore } from './store.ts';
import { validationMessage } from './validation.ts';
import { initializeWorkspace, isExampleWorkspace, saveWorkspaceDirectory, switchInput } from './workspace.ts';

const help = `Cairn Studio
  serve | doctor [--video] | init --name 名称 [--url 网址] [--bilingual] | validate | status
  list [类别] | get 类别 [ID] | read --target JSON
  save 类别 [ID] --input JSON | rename 类别 ID --input JSON | delete 类别 ID | reorder 类别 --input JSON
  import-media 文件 | import-notes --input JSON [--apply] [--draft] | import [--source 目录] [--apply] [--select JSON] [--category 分类] [--draft]
  preview [--route 路径] [--refresh|--stop] | selection [--clear]
  preferences [get] | preferences save --input JSON
  publish login [--device] | publish plan [--input JSON] | publish run [--worker 名称] [--account 名称]
  通用参数 --dir 目录、--json，预览和选区可加 --session ID`;

async function activeConnection(core: CairnCore, stopping: boolean) {
  const connection = connectionFor(core.store);
  if (!connection) return;
  try {
    const { id } = await callApi(connection, 'GET', '/api/connection');
    if (id !== core.workspaceId) throw new StudioError(409, '工作台连接指向其他站点，请检查站点目录');
    return connection;
  }
  catch (error) {
    if (!(error instanceof TypeError)) throw error;
    if (stopping) {
      try { process.kill(connection.pid, 0); }
      catch (cause) { if ((cause as NodeJS.ErrnoException).code === 'ESRCH') return; }
      throw new StudioError(503, 'Cairn 连接中断，无法确认预览是否已停止');
    }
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

export async function runCli(args: string[]) {
  const envFile = join(repositoryRoot, '.env');
  if (existsSync(envFile)) process.loadEnvFile(envFile);
  try {
    const { values, positionals } = parseArgs({ args, allowPositionals: true, options: {
      dir: { type: 'string' }, json: { type: 'boolean' }, help: { type: 'boolean' }, name: { type: 'string' },
      url: { type: 'string' }, bilingual: { type: 'boolean' }, video: { type: 'boolean' }, device: { type: 'boolean' },
      stop: { type: 'boolean' }, refresh: { type: 'boolean' }, session: { type: 'string' }, target: { type: 'string' },
      input: { type: 'string' }, route: { type: 'string' }, clear: { type: 'boolean' }, path: { type: 'string' },
      apply: { type: 'boolean' }, draft: { type: 'boolean' }, category: { type: 'string' }, source: { type: 'string' },
      worker: { type: 'string' }, account: { type: 'string' }, select: { type: 'string' },
    } });
    const [command, operand, id, ...extra] = positionals;
    const output = (result: unknown) => console.log(values.json ? JSON.stringify(result) : typeof result === 'string' ? result : inspect(result, { depth: null, colors: false }));
    if (values.help) { output(help); return; }
    if (extra.length || id && !['get', 'save', 'rename', 'delete'].includes(command)) throw new StudioError(400, '参数过多，请查看 --help');
    const root = contentDirectory(values.dir);
    if (command === 'serve') {
      process.env.CAIRN_CONTENT_DIR = root;
      const { ensureSiteEngine } = await import('@cairn/site/engine');
      await ensureSiteEngine();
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
    if (command === 'publish' && operand === 'login') {
        if (!process.stdin.isTTY || (values.device && !process.stderr.isTTY)) throw new StudioError(403, '请在交互终端完成 Cloudflare 授权');
        const login = startCfLogin(values.device ? 'device' : 'browser', ({ url, code }) => process.stderr.write(`打开 ${url}，输入设备码 ${code}\n`));
        process.once('SIGINT', login.stop);
        try { await login.done; output(await core.cloudflare.listAccounts()); }
        finally { process.off('SIGINT', login.stop); }
        return;
    }
    if (command === 'validate') { output(core.validate()); return; }

    let connection = await activeConnection(core, command === 'preview' && !!values.stop);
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
      case 'rename': {
        write(); const body = input();
        output(await run('POST', `${entry}/rename`, () => core.rename(operand, key, body), body)); break;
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
        if (values.apply) write();
        const typed = z.object({ paths: z.array(z.string()).optional(), rows: z.array(z.object({ path: z.string(), category: z.string().optional(), date: z.iso.date().optional(), slug: z.string().optional() })).optional(),
          acceptSuggestions: z.boolean().optional() }).parse(values.input ? input() : {});
        const source = values.source ? resolve(values.source) : undefined;
        const selected = values.select ? z.array(z.string()).parse(parse(values.select, '--select')) : typed.paths;
        const rowPaths = typed.rows?.map(row => row.path);
        const explicit = values.apply && rowPaths ? rowPaths.filter(path => !selected || selected.includes(path)) : selected ?? rowPaths;
        let scan;
        if (connection && source) {
          const { paths, files, ambiguousNames } = directoryImportFiles(source, explicit);
          const form = new FormData();
          form.set('source', 'directory');
          for (const path of paths) form.append('path', path);
          for (const name of ambiguousNames) form.append('ambiguousName', name);
          for (const [name, file] of files) form.append('files', await openAsBlob(file), encodeURIComponent(name));
          scan = await callApi(connection, 'POST', '/api/obsidian/scan', form) as ReturnType<CairnCore['scanNotes']>;
        } else {
          const paths = explicit ?? (!source && command === 'import' ? core.notePaths().filter(path => !path.includes('/')) : undefined);
          scan = await run('POST', '/obsidian/scan', () => core.scanNotes({ paths }, undefined, source), { paths });
        }
        if (!values.apply) { output({ ...scan, applied: false, message: '仅扫描，未执行导入。加 --apply 才会写入。' }); break; }
        const rows = typed.rows ?? scan.rows.filter(row => row.state !== 'existing' && (!row.dateIssue || row.blocked)).map(row => ({ path: row.path, category: values.category }));
        const body = { id: scan.id, rows, acceptSuggestions: typed.acceptSuggestions, draft: values.draft };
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
      case 'publish': {
        if (operand !== 'plan' && operand !== 'run') throw new StudioError(400, '请选择 publish login、publish plan 或 publish run');
        const body = values.input ? input() : undefined;
        let plan = await run('POST', '/publish/plan', () => core.publishPlan(body), body);
        if (operand === 'plan') { output(plan); break; }
        write();
        if (!process.stdin.isTTY) throw new StudioError(403, '请在交互终端确认发布');
        let target = plan.target;
        if (!target || values.worker || values.account) {
          const accounts = await core.cloudflare.listAccounts().catch(error => {
            const message = error instanceof StudioError && [401, 403].includes(error.statusCode)
              ? `${error.message} 请运行 cairn publish login。` : '无法读取 Cloudflare 账号，请检查网络后重试。';
            throw new PublishCheckError(message, plan);
          });
          const account = values.account ? accounts.find(item => item.name === values.account || item.id === values.account)
            : accounts.find(item => item.id === plan.target?.accountId) ?? (accounts.length === 1 ? accounts[0] : undefined);
          if (!account) throw new StudioError(400, `请用 --account 选择 Cloudflare 账号：${accounts.map(item => item.name).join('、')}`);
          target = { accountId: account.id, worker: values.worker ?? plan.target?.worker ?? 'cairn' };
        }
        plan = await core.preparePublish(target);
        if (plan.issues.length) throw new StudioError(400, plan.issues.join('\n'));
        const verification = plan.verification!;
        if (verification.state === 'unavailable') {
          throw new PublishCheckError(verification.authorize ? `${verification.message} 请运行 cairn publish login。` : verification.message, plan);
        }
        console.error(inspect(plan, { depth: null, colors: false, maxArrayLength: Infinity }));
        const replace = verification.state === 'replace';
        const action = replace ? '将替换已有 Worker' : verification.state === 'new' ? '将在此账号新建站点' : '将更新此站点';
        const terminal = createInterface({ input: process.stdin, output: process.stderr });
        try {
          const answer = await terminal.question(replace ? `${action}。确认后请输入 Worker 名称：` : `${action}。确认发布？[y/N] `);
          if (replace ? answer.trim() !== target.worker : answer.trim().toLowerCase() !== 'y') throw new StudioError(400, '已取消发布');
        } finally { terminal.close(); }
        const request = { ...target, expectedDigest: plan.contentDigest, expectedConfirmation: verification.confirmation, confirmOverwrite: replace };
        output(await core.publish(request));
        break;
      }
      case 'selection':
        if (values.clear && connection) output(await callApi(connection, 'DELETE', '/api/selection', { session }));
        else output(await run('GET', `/selection?session=${session}`, () => core.selection(session))); break;
      case 'preview':
        if (values.stop) {
          if (!connection) { output({ stopped: true, message: '没有运行中的 Cairn 预览' }); break; }
          try {
            const result = await callApi(connection, 'DELETE', '/api/preview', { session });
            if (result.stopped && connection.owner === 'cli') {
              const { shutdown } = await callApi(connection, 'POST', '/api/shutdown');
              output({ ...result, shutdown, ...(!shutdown && { message: '预览已停止，工作台进程仍在使用' }) });
            } else output(result);
          } catch (error) {
            if (error instanceof TypeError) throw new StudioError(503, 'Cairn 连接中断，无法确认清理是否完成');
            throw error;
          }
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
    if (args.includes('--json')) console.log(JSON.stringify({ error: { code, message, ...(error instanceof PublishCheckError && { plan: error.plan }) } }));
    else {
      console.error(message);
      if (error instanceof PublishCheckError) console.error(inspect(error.plan, { depth: null, colors: false, maxArrayLength: Infinity }));
    }
    process.exitCode = 1;
  }
}
