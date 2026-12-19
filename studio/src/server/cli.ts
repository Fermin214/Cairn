import { spawn } from 'node:child_process';
import { closeSync, existsSync, openAsBlob, openSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { isatty, ReadStream } from 'node:tty';
import { fileURLToPath } from 'node:url';
import { inspect, parseArgs } from 'node:util';
import type { Connection } from './connection.ts';
import type { CairnCore } from './core.ts';
import type { ContentStore } from './store.ts';
import { exampleWorkspaceHint, isExampleWorkspace } from './workspace-paths.ts';

const repositoryRoot = fileURLToPath(new URL('../../..', import.meta.url));
const help = `Cairn Studio
  serve | doctor [--video] | describe [主题|--all] | init --name 名称 [--url 网址] [--bilingual] | validate | status
  list [类别] | get 类别 [ID] | read --target JSON
  save 类别 [ID] --input JSON | rename 类别 ID --input JSON | delete 类别 ID | reorder 类别 --input JSON
  site update --input JSON | now add [文字] [--input JSON] | games add|update --input JSON
  import-media 文件 | import-media --input JSON
  import | import-notes [--source 目录] [--input JSON] [--apply] [--select JSON] [--category 分类] [--draft]
  preview [--route 路径] [--refresh|--stop] | selection [--clear]
  preferences [get] | preferences save --input JSON
  publish login [--device] | publish plan [--input JSON] [--full] | publish run [--input JSON] [--worker 名称] [--account 名称]
  JSON 参数接受内联 JSON、@文件路径或 -（标准输入）
  通用参数 --dir 目录、--json，预览和选区可加 --session ID`;

async function activeConnection(core: CairnCore, stopping: boolean) {
  const { callApi, connectionFor } = await import('./connection.ts');
  const { StudioError } = await import('./fs-utils.ts');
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
  const { StudioError } = await import('./fs-utils.ts');
  const { privateDirectory } = await import('./local-settings.ts');
  const { connectionFor } = await import('./connection.ts');
  if (isExampleWorkspace(store.root)) throw new StudioError(403, exampleWorkspaceHint);
  store.site();
  const log = openSync(join(privateDirectory(store.root), 'studio.log'), 'a', 0o600);
  const child = spawn(process.execPath, [join(repositoryRoot, 'studio', 'start.ts'), 'serve', '--dir', store.root], {
    detached: true, windowsHide: true, stdio: ['ignore', log, log], env: { ...process.env, CAIRN_SERVICE_OWNER: 'cli' },
  });
  closeSync(log);
  child.unref();
  for (let i = 0; i < 600 && child.exitCode === null; i++) {
    const connection = connectionFor(store);
    if (connection && connection.pid === child.pid) return connection;
    await delay(100);
  }
  if (child.exitCode === null) child.kill();
  throw new StudioError(503, '本机预览服务启动失败，请查看内容目录 .cairn/studio.log');
}

function openConfirmationTerminal() {
  let fd: number | undefined;
  try {
    fd = openSync(process.platform === 'win32' ? 'CONIN$' : '/dev/tty', 'r');
    if (isatty(fd)) return new ReadStream(fd);
  } catch {}
  if (fd !== undefined) closeSync(fd);
}

export async function runCli(args: string[]) {
  const contentDirectory = (value = process.env.CAIRN_CONTENT_DIR) =>
    resolve(repositoryRoot, value?.trim() || 'examples/content');
  const envFile = join(repositoryRoot, '.env');
  let formatError: typeof import('./validation.ts')['validationMessage'] | undefined;
  let root = contentDirectory();
  try {
    const { values, positionals } = parseArgs({ args, allowPositionals: true, allowNegative: true, options: {
      dir: { type: 'string' }, json: { type: 'boolean' }, help: { type: 'boolean' }, name: { type: 'string' },
      url: { type: 'string' }, bilingual: { type: 'boolean' }, video: { type: 'boolean' }, device: { type: 'boolean' },
      stop: { type: 'boolean' }, refresh: { type: 'boolean' }, session: { type: 'string' }, target: { type: 'string' },
      input: { type: 'string' }, route: { type: 'string' }, clear: { type: 'boolean' }, path: { type: 'string' },
      apply: { type: 'boolean' }, draft: { type: 'boolean' }, category: { type: 'string' }, source: { type: 'string' },
      worker: { type: 'string' }, account: { type: 'string' }, select: { type: 'string' }, full: { type: 'boolean' }, all: { type: 'boolean' },
    } });
    const [command, operand, id, ...extra] = positionals;
    const output = (result: unknown) => console.log(values.json ? JSON.stringify(result) : typeof result === 'string' ? result : inspect(result, { depth: null, colors: false, maxArrayLength: Infinity }));
    if (values.help) { output(help); return; }
    if (extra.length || id && !['get', 'save', 'rename', 'delete', 'now'].includes(command)) throw new Error('参数过多，请查看 --help');
    if (command === 'describe') {
      const { describe } = await import('./describe.ts');
      if (operand && values.all) throw new Error('请选择一个主题或使用 describe --all');
      const result = describe(operand, values.all);
      if (values.json) console.log(JSON.stringify(result, null, 2));
      else output(result);
      return;
    }
    if (existsSync(envFile)) process.loadEnvFile(envFile);
    root = contentDirectory(values.dir);
    if (command === 'doctor') {
      const { doctor } = await import('./doctor.ts');
      output(await doctor(repositoryRoot, root, !!values.video));
      return;
    }
    if (command === 'serve') {
      process.env.CAIRN_CONTENT_DIR = root;
      const { ensureSiteEngine } = await import('@cairn/site/engine');
      const { ensureStudioClient } = await import('./build-studio.ts');
      await ensureSiteEngine();
      ensureStudioClient(repositoryRoot);
      await import('./index.ts');
      return;
    }
    const { CairnCore } = await import('./core.ts');
    const { StudioError } = await import('./fs-utils.ts');
    const { callApi } = await import('./connection.ts');
    formatError = (await import('./validation.ts')).validationMessage;
    if (command === 'init') {
      const { initializeWorkspace, saveWorkspaceDirectory, switchInput } = await import('./workspace.ts');
      const directory = contentDirectory(values.dir ?? process.env.CAIRN_CONTENT_DIR ?? join(homedir(), 'Cairn Site'));
      const initialized = existsSync(join(directory, 'site.json')) ? directory : initializeWorkspace(switchInput.parse({ directory,
        site: { name: values.name, url: values.url, bilingual: !!values.bilingual } }));
      saveWorkspaceDirectory(envFile, initialized);
      output({ site: new CairnCore(initialized).status(), directory: initialized });
      return;
    }
    const parse = async (text: string | undefined, flag: string) => {
      if (!text) throw new StudioError(400, `请提供 ${flag} JSON`);
      if (text === '-') {
        const chunks: Buffer[] = [];
        for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
        text = Buffer.concat(chunks).toString('utf8');
      } else if (text.startsWith('@')) text = readFileSync(text.slice(1), 'utf8');
      try { return JSON.parse(text.replace(/^\uFEFF/, '')) as unknown; }
      catch { throw new StudioError(400, `${flag} 需要有效的 JSON`); }
    };
    const input = () => parse(values.input, '--input');
    const { hasFfmpeg } = await import('./ffmpeg.ts');
    const { sessionSchema } = await import('@cairn/shared/operations');
    const core = new CairnCore(root, { ffmpeg: ['import-media', 'import-notes', 'import'].includes(command) && await hasFfmpeg() });
    if (command === 'publish' && operand === 'login') {
      const { startCfLogin } = await import('./cloudflare.ts');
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
        const { collections } = await import('@cairn/shared/sections');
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
        const target = values.input === undefined ? await parse(values.target, '--target') : await input();
        output(await run('GET', `/target?${new URLSearchParams({ target: JSON.stringify(target) })}`, () => core.readTarget(target)));
        break;
      }
      case 'save': {
        write(); const body = await input();
        output(operand === 'appearance' ? await run('PATCH', '/appearance', () => core.patchAppearance(body), body) :
          await run('PUT', entry, () => core.save(operand, key, body), body)); break;
      }
      case 'rename': {
        write(); const body = await input();
        output(await run('POST', `${entry}/rename`, () => core.rename(operand, key, body), body)); break;
      }
      case 'delete':
        write();
        output(operand === 'media' ? await run('POST', '/media/remove-local', () => core.removeLocalMedia([key]), [key]) :
          await run('DELETE', entry, () => core.delete(operand, key))); break;
      case 'reorder': {
        write(); const body = await input();
        output(await run('PUT', `/order/${encodeURIComponent(operand)}`, () => core.reorder(operand, body), body)); break;
      }
      case 'now': {
        if (operand !== 'add' || id && values.input !== undefined) throw new StudioError(400, '请用 now add 文字 或 now add --input JSON');
        write();
        const body = id === undefined ? await input() : { text: { zh: id } };
        output(await run('POST', '/now/add', () => core.addNow(body), body)); break;
      }
      case 'site': {
        if (operand !== 'update') throw new StudioError(400, '请用 site update --input JSON');
        write();
        const body = await input();
        output(await run('POST', '/site/update', () => core.updateSite(body), body)); break;
      }
      case 'games': {
        if (operand !== 'add' && operand !== 'update') throw new StudioError(400, '请选择 games add 或 games update');
        write();
        const body = await input();
        output(await run('POST', `/games/${operand}`, () => core.writeGames(operand, body), body)); break;
      }
      case 'import-media': {
        write();
        const batch = values.input !== undefined;
        if (batch && (operand !== undefined || values.path !== undefined)) throw new StudioError(400, '请提供文件路径或 --input JSON');
        const body = batch ? await input() : { path: operand ?? values.path };
        output(batch ? await run('POST', '/media/import-batch', () => core.importMediaBatch(body), body)
          : await run('POST', '/media/import', () => core.importMediaFile(body), body));
        break;
      }
      case 'import': case 'import-notes': {
        if (command === 'import-notes' && values.input === undefined && !values.source && !values.apply && values.select === undefined) {
          output(await run('GET', '/obsidian/paths', () => core.notePaths())); break;
        }
        if (values.apply) write();
        const { importSelection, notePaths } = await import('./operation-inputs.ts');
        const typed = importSelection.parse(values.input === undefined ? {} : await input());
        const source = values.source ? resolve(values.source) : undefined;
        const selected = values.select === undefined ? typed.paths : notePaths.parse(await parse(values.select, '--select'));
        const rowPaths = typed.rows?.map(row => row.path);
        const explicit = values.apply && rowPaths ? rowPaths.filter(path => !selected || selected.includes(path)) : selected ?? rowPaths;
        let scan;
        const changed = new Set<string>();
        if (connection && source) {
          const { directoryImportFiles, sourceRevision } = await import('./migration.ts');
          const { paths, files, ambiguousNames, sources } = directoryImportFiles(source, explicit);
          const revisions = new Map(files.map(([name, file]) => [name, sourceRevision(file)]));
          const form = new FormData();
          form.set('source', 'directory');
          for (const path of paths) form.append('path', path);
          for (const name of ambiguousNames) form.append('ambiguousName', name);
          for (const [name, file] of files) form.append('files', await openAsBlob(file), encodeURIComponent(name));
          scan = await callApi(connection, 'POST', '/api/obsidian/scan', form) as ReturnType<CairnCore['scanNotes']>;
          if (values.apply) {
            const modified = new Set(files.filter(([name, file]) => sourceRevision(file) !== revisions.get(name)).map(([name]) => name));
            for (const [path, names] of sources) if ([...names].some(name => modified.has(name))) changed.add(path);
          }
        } else {
          const paths = explicit ?? (!source && command === 'import' ? core.notePaths().filter(path => !path.includes('/')) : undefined);
          scan = await run('POST', '/obsidian/scan', () => core.scanNotes({ paths }, undefined, source), { paths });
        }
        if (!values.apply) {
          const options = new Map(typed.rows?.map(row => [row.path, row]));
          const rows = scan.rows.map(row => {
            const chosen = options.get(row.path);
            return { ...row, category: chosen?.category ?? values.category ?? row.category, date: chosen?.date ?? row.date,
              slug: chosen?.slug ?? row.slug, status: values.draft === false ? 'published' : 'draft' };
          });
          output({ ...scan, rows, applied: false, message: '仅扫描，未执行导入。将选中的 rows 连同 revision 传给 --input，并加 --apply 写入。' });
          break;
        }
        const rows = typed.rows?.filter(row => !selected || selected.includes(row.path)).map(row => ({ ...row, category: row.category ?? values.category })) ??
          scan.rows.filter(row => row.state !== 'existing' && (!row.dateIssue || row.blocked)).map(row => ({ path: row.path, category: values.category }));
        const missing = new Set(scan.missingPaths);
        const body = { id: scan.id, rows: rows.filter(row => !changed.has(row.path) && !missing.has(row.path)),
          acceptSuggestions: typed.acceptSuggestions, draft: values.draft };
        const results = await run('POST', '/obsidian/apply', () => core.applyNotes(body), body);
        const pending = typed.rows ? [] : scan.rows.filter(row => row.dateIssue && !row.blocked && row.state !== 'existing' && !changed.has(row.path))
          .map(row => ({ path: row.path, id: row.id, error: row.dateIssue, warnings: undefined }));
        const checked = new Set(typed.rows?.filter(row => row.revision).map(row => row.path));
        const report = [...results, ...pending, ...[...missing].map(path => ({
          path, error: checked.has(path) ? '原稿已移除，请重新扫描' : '找不到所选 Markdown 文件', warnings: undefined,
        })),
          ...[...changed].map(path => ({ path, error: '原稿或附件已修改，请重新扫描', warnings: undefined }))];
        output(values.json ? { results: report } : report.map(row => [`${row.path}：${row.error ?? '已导入'}`, ...(row.warnings ?? [])].join('；')).join('\n') || '没有需要导入的笔记');
        break;
      }
      case 'preferences': {
        if (!operand || operand === 'get') output(await run('GET', '/preferences', () => core.preferences()));
        else if (operand === 'save') { write(); const body = await input(); output(await run('PUT', '/preferences', () => core.savePreferences(body), body)); }
        else throw new StudioError(400, '请选择 preferences get 或 preferences save');
        break;
      }
      case 'publish': {
        if (operand !== 'plan' && operand !== 'run') throw new StudioError(400, '请选择 publish login、publish plan 或 publish run');
        const { PublishCheckError, summarizePublishPlan } = await import('./publish.ts');
        const body = values.input === undefined ? undefined : await input();
        let plan = await run('POST', '/publish/plan', () => core.publishPlan(body), body);
        if (operand === 'plan') { output(values.full ? plan : summarizePublishPlan(plan)); break; }
        write();
        const pipedTerminal = process.stdin.isTTY ? undefined : openConfirmationTerminal();
        const confirmation = pipedTerminal ?? (process.stdin.isTTY ? process.stdin : undefined);
        if (!confirmation) throw new StudioError(403, '请在交互终端确认发布');
        try {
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
          const terminal = createInterface({ input: confirmation, output: process.stderr });
          try {
            terminal.setPrompt(replace ? `${action}。确认后请输入 Worker 名称：` : `${action}。确认发布？[y/N] `);
            terminal.prompt();
            const { value } = await terminal[Symbol.asyncIterator]().next();
            const answer = value?.trim();
            if (replace ? answer !== target.worker : answer?.toLowerCase() !== 'y') throw new StudioError(400, '已取消发布');
          } finally { terminal.close(); }
          const request = { ...target, expectedDigest: plan.contentDigest, expectedConfirmation: verification.confirmation, confirmOverwrite: replace };
          output(await core.publish(request));
        } finally { pipedTerminal?.destroy(); }
        break;
      }
      case 'selection':
        if (values.clear && connection) output(await callApi(connection, 'DELETE', '/api/selection', { session }));
        else output(await run('GET', `/selection?session=${session}`, () => core.selection(session))); break;
      case 'preview':
        if (values.stop) {
          if (!connection) { output({ stopped: true, message: '没有运行中的 Cairn 预览' }); break; }
          const result = await callApi(connection, 'DELETE', '/api/preview', { session }).catch(error => {
            if (error instanceof TypeError) throw new StudioError(503, 'Cairn 连接中断，无法确认清理是否完成');
            throw error;
          });
          if (result.stopped && connection.owner === 'cli') {
            try {
              const { shutdown } = await callApi(connection, 'POST', '/api/shutdown');
              output({ ...result, shutdown, ...(!shutdown && { message: '预览已停止，工作台进程仍在使用' }) });
            } catch (error) {
              output({ ...result, shutdown: null, error: {
                code: error instanceof StudioError ? error.statusCode : 503,
                message: error instanceof StudioError ? error.message : 'Cairn 连接中断，无法确认工作台进程是否已关闭',
              } });
              process.exitCode = 1;
            }
          } else output(result);
        } else {
          connection ??= await startService(core.store);
          output(await callApi(connection, 'POST', '/api/preview', { session, route: values.route, refresh: values.refresh }));
        }
        break;
      default: throw new StudioError(400, '未知命令，请查看 --help');
    }
  } catch (error) {
    const message = formatError?.(error, root) ?? (error instanceof Error ? error.message : String(error));
    const code = error instanceof Error && 'statusCode' in error ? error.statusCode : 400;
    const plan = error instanceof Error && 'plan' in error ? error.plan : undefined;
    if (args.includes('--json')) console.log(JSON.stringify({ error: { code, message, plan } }));
    else {
      console.error(message);
      if (plan) console.error(inspect(plan, { depth: null, colors: false, maxArrayLength: Infinity }));
    }
    process.exitCode = 1;
  }
}
