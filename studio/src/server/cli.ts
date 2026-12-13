import { spawn } from 'node:child_process';
import { existsSync, openSync, closeSync, readFileSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { inspect, parseArgs } from 'node:util';
import { z } from 'zod';
import { collections, isWritingCollection } from '../contracts.ts';
import type { Locale } from '@cairn/shared';
import { contentDirectory, operationId, repositoryRoot, sessionSchema, targetSchema } from '@cairn/shared';
import { preferencePartitionSchema, targetLabel } from '@cairn/shared';
import { adoptDeployment, adoptionInput, applyCandidate, candidateInput } from './candidate.ts';
import { editsInput, proposalInput, runEdit } from './edits.ts';
import { StudioError } from './fs-utils.ts';
import { connectionFile, connectionFor, sendLocal, siteStatus } from './local-commands.ts';
import type { Connection, LocalCommand } from './local-commands.ts';
import { readSettings } from './local-settings.ts';
import { privateDirectory } from './local-settings.ts';
import { hasFfmpeg, MediaLibrary } from './media.ts';
import { importNotePath, ObsidianMigration, origins, vaultFiles } from './migration.ts';
import { preferenceCommandInput, runPreferenceCommand } from './preferences.ts';
import { validate } from './publish.ts';
import { createBackup, restoreBackup } from './backup.ts';
import { cfAccounts, startCfLogin } from './cloudflare.ts';
import { validationMessage } from './validation.ts';
import { ContentStore } from './store.ts';
import { validateThemeFile } from './theme-colors.ts';
import { editWritingSource, readWritingSource, writingActionNames } from './writing-sources.ts';
import { initializeWorkspace, isExampleWorkspace, saveWorkspaceDirectory, switchInput } from './workspace.ts';

const help = `Cairn Studio
  无参数启动工作台，可加 --dev 或 --no-open
  doctor [--video]
  init --name 名称 [--url 网址] [--bilingual]
  status | validate | list [articles|gallery|games|notes|media]
  read --target JSON
  propose --input JSON | propose list | propose discard 提案ID
  apply 候选提案ID [--indexes JSON] | undo 操作ID
  preview [--proposal ID] [--route 路径] [--stop] | selection [--clear]
  import [--source 目录] [--apply] [--select JSON] [--category 分类ID] [--redirects]
  handoff [status|enable|pull|push|export|bind|compare|detach|rename] [--id 文章ID] [--locale zh|en] [--path 路径] [--revision SHA]
  preferences [get] [--partition 分类]
  preferences propose --partition 分类 --text 规则 [--scope 范围]
  preferences apply --partition 分类 --text 规则 [--scope 范围] [--confirmed]
  preferences confirm --partition 分类 --text 规则 | preferences delete --partition 分类 --text 规则
  preferences clue --signature 标识 --partition 分类 --text 描述 --work 作品Key [--scope 范围]
  preferences suggestion --decision <adopt|rewrite|ignore|disable|enable> [--signature ID] [--text 规则]
  publish login [--device]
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

function formatHuman(command: string | undefined, result: unknown): string {
  if (typeof result === 'string') return result;
  if (!result || typeof result !== 'object') return String(result);
  const data = result as Record<string, unknown>;
  if (command === 'doctor') {
    return [
      `Node 版本：${data.node}（${data.node24 ? '符合 Node 24' : '建议升级到 Node 24'}）`,
      `依赖状态：${data.installed ? '已安装' : '缺少依赖，请先 npm install'}`,
      `当前站点：${data.siteFound ? '已初始化' : '未指向独立内容目录'}`,
      ...('ffmpeg' in data ? [`媒体转码 (ffmpeg)：${data.ffmpeg ? '可用' : '未安装'}`] : []),
    ].join('\n');
  }
  if (command === 'status') {
    const counts = (data.counts ?? {}) as { articles?: number; gallery?: number };
    return `站点「${data.name}」（${data.bilingual ? '双语' : '单语'}） · 文章 ${counts.articles ?? 0} · 相册 ${counts.gallery ?? 0} · 状态：${data.publication === 'live' ? '已公开过' : '未公开'}`;
  }
  if (command === 'import' && Array.isArray(data.results)) {
    const results = data.results as { path: string; error?: string }[];
    return [`已导入 ${results.filter(item => !item.error).length} 篇。`,
      ...results.flatMap(item => item.error ? [`${item.path}：${item.error}`] : [])].join('\n');
  }
  if (command === 'selection') {
    const sel = data.selection as { label?: string; target?: Parameters<typeof targetLabel>[0]; displayedLocale?: 'zh' | 'en' } | null | undefined;
    if (!sel) return '当前没有待处理的页面选区。';
    const label = sel.label ?? (sel.target ? targetLabel(sel.target, sel.displayedLocale) : '页面选区');
    return `已选中页面对象：${label}`;
  }
  if (command === 'preview' && 'url' in data) {
    return `预览地址：${data.url}\n工作台：${data.studioUrl}`;
  }
  if (command === 'list' && Array.isArray(data.items)) {
    const entries = data.items as Array<{ kind: string; id: string; title?: string; status?: string }>;
    return entries.length ? entries.map(item => `[${item.kind}] ${item.id} · ${item.title || '未命名'}（${item.status ?? 'draft'}）`).join('\n') : '当前没有内容。';
  }
  if (command === 'import' && Array.isArray(data.rows)) {
    const rows = data.rows as Array<{ path: string; title: string; state: string; issues: string[] }>;
    return `扫描 ${rows.length} 篇（可导入 ${rows.filter(r => r.state === 'ready').length} / 待核对 ${rows.filter(r => r.state === 'review').length} / 已一致 ${rows.filter(r => r.state === 'existing').length}）`;
  }
  if (command === 'import' && Array.isArray(data.results)) {
    const results = data.results as Array<{ path: string; id: string; error?: string }>;
    const failed = results.filter(r => r.error).length;
    return `已迁移 ${results.length - failed} 篇${failed ? `（失败 ${failed} 篇）` : ''}`;
  }
  if (command === 'preferences') {
    if ('needsConfirmation' in data && data.needsConfirmation) {
      return `需要确认同范围替换：\n现有：${data.before}\n改为：${data.after}\n请追加 --confirmed 执行替换。`;
    }
    const state = ('state' in data ? data.state : data) as {
      lines?: number; chars?: number; overLimit?: boolean; learningEnabled?: boolean;
      rules?: Array<{ partition: string; text: string }>;
      suggestions?: Array<{ signature: string; partition: string; statement: string; works: string[] }>;
    };
    if (Array.isArray(state.rules)) {
      const lines = [`个人偏好（${state.lines ?? 0}/60 行 · ${state.chars ?? 0}/4000 字 · 学习${state.learningEnabled ? '开启' : '关闭'}）`];
      if (state.overLimit) lines.push('警告：当前超过上限，已保留原文并暂停自动注入，请整理后再保存。');
      for (const rule of state.rules) lines.push(`- [${rule.partition}] ${rule.text}`);
      if (!state.rules.length) lines.push('暂无偏好规则。');
      if (state.suggestions?.length) {
        lines.push('待确认建议：');
        for (const item of state.suggestions) lines.push(`  · (${item.signature}) [${item.partition}] ${item.statement} [${item.works.length} 个作品]`);
      }
      return lines.join('\n');
    }
  }
  if (Array.isArray(result)) {
    if (!result.length) return command === 'publish' ? '没有可用的 Cloudflare 账号。' : '当前没有待处理提案。';
    return result.map((item: { id: string; label?: string; changes?: unknown[] }) =>
      `${item.id} · ${item.label || '未命名提案'}（${item.changes?.length ?? 0} 处改动）`).join('\n');
  }
  if (command === 'apply' && 'id' in data) {
    return `已采纳并写入磁盘，撤销操作 ID：${data.id}（剩余 ${data.remaining ?? 0} 处未采纳）`;
  }
  if (command === 'undo' && Array.isArray(data.reverted)) {
    return `已撤销 ${data.reverted.length} 处改动${Array.isArray(data.kept) && data.kept.length ? `，保留了 ${data.kept.length} 处后续人工修改` : ''}。`;
  }
  return inspect(result, { depth: 5, colors: process.stdout.isTTY, maxArrayLength: Infinity });
}

function show(result: unknown, json: boolean, command?: string) {
  console.log(json ? JSON.stringify(result) : formatHuman(command, result));
}

export async function runCli(args: string[]) {
  const envFile = join(repositoryRoot, '.env');
  if (existsSync(envFile)) process.loadEnvFile(envFile);
  try {
    const { values, positionals } = parseArgs({ args, allowPositionals: true, options: {
      dir: { type: 'string' }, json: { type: 'boolean' }, help: { type: 'boolean' }, name: { type: 'string' },
      url: { type: 'string' }, bilingual: { type: 'boolean' }, video: { type: 'boolean' }, device: { type: 'boolean' }, stop: { type: 'boolean' },
      session: { type: 'string' }, target: { type: 'string' }, proposal: { type: 'string' }, input: { type: 'string' }, indexes: { type: 'string' },
      route: { type: 'string' }, clear: { type: 'boolean' },
      partition: { type: 'string' }, text: { type: 'string' }, scope: { type: 'string' }, work: { type: 'string' },
      signature: { type: 'string' }, decision: { type: 'string' }, confirmed: { type: 'boolean' },
      id: { type: 'string' }, locale: { type: 'string' }, path: { type: 'string' }, revision: { type: 'string' },
      apply: { type: 'boolean' }, category: { type: 'string' }, redirects: { type: 'boolean' },
      remote: { type: 'string' }, source: { type: 'string' }, worker: { type: 'string' }, account: { type: 'string' }, full: { type: 'boolean' }, 'dry-run': { type: 'boolean' }, select: { type: 'string' },
      resolutions: { type: 'string' },
      'content-commit': { type: 'string' }, 'program-commit': { type: 'string' }, version: { type: 'string' }, run: { type: 'string' },
    } });
    const [command, operand, id, ...extras] = positionals;
    if (values.help) { show(help, !!values.json); return; }
    if (extras.length || (command !== 'publish' && command !== 'propose' && id)) throw new StudioError(400, '参数过多，请查看 --help');
    const store = new ContentStore(contentDirectory(values.dir));
    const output = (result: unknown) => show(result, !!values.json, command);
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
    if (command === 'list') {
      const targetKinds = operand ? [z.enum(collections).parse(operand)] : [...collections];
      const items = targetKinds.flatMap(kind => store.list(kind).map(entry => {
        const data = entry.data as { id?: string; slug?: string; status?: string; date?: string; title?: { zh?: string; en?: string } };
        return {
          kind,
          id: entry.key,
          ...(data.slug ? { slug: data.slug } : {}),
          title: data.title?.zh || data.title?.en || entry.key,
          status: data.status ?? (isWritingCollection(kind) ? 'draft' : 'published'),
          ...(data.date ? { date: data.date } : {}),
        };
      }));
      output({ items });
      return;
    }
    if (command === 'import') {
      if (isExampleWorkspace(store.root)) throw new StudioError(403, '请先建立自己的站点');
      const settings = readSettings(store.root);
      const library = new MediaLibrary(store, await hasFfmpeg());
      const chosenPaths = values.select ? z.array(z.string()).parse(parse(values.select, '--select')) : undefined;
      const migration = values.source
        ? new ObsidianMigration(library, settings, { directory: contentDirectory(values.source), paths: chosenPaths })
        : new ObsidianMigration(library, settings, { paths: chosenPaths ?? [...vaultFiles(settings.obsidianDirectory ?? '').keys()]
          .filter(path => importNotePath(path) && !path.includes('/')) });
      if (!values.apply) {
        output({
          id: migration.id,
          summary: {
            total: migration.rows.length,
            ready: migration.rows.filter(r => r.state === 'ready').length,
            review: migration.rows.filter(r => r.state === 'review').length,
            existing: migration.rows.filter(r => r.state === 'existing').length,
          },
          rows: migration.rows,
        });
        return;
      }
      const rows = migration.rows.filter(row => row.state !== 'existing');
      const pendingDates = rows.filter(row => row.dateIssue && !row.blocked).map(({ path, id, dateIssue, category }) => ({
        path, id, error: [dateIssue, !category && !values.category && '请选择迁入分类'].filter(Boolean).join('；'),
      }));
      const items = rows.filter(row => !row.dateIssue || row.blocked).map(row => ({ path: row.path, category: values.category }));
      output({ results: [...await migration.apply(items, !!values.redirects), ...pendingDates] });
      return;
    }
    if (command === 'handoff') {
      const action = operand ?? 'status';
      if (action === 'status' && !values.id) {
        output({ sources: origins(store).map(item => ({ id: item.id, locale: item.locale, mode: item.mode, path: item.path, root: item.root })) });
        return;
      }
      const articleId = z.string().trim().min(1).parse(values.id);
      const locale = z.enum(['zh', 'en']).parse(values.locale ?? 'zh') as Locale;
      if (action === 'status') {
        output(readWritingSource(store, articleId, locale));
        return;
      }
      if (isExampleWorkspace(store.root)) throw new StudioError(403, '请先建立自己的站点');
      const parsedAction = z.enum(writingActionNames).parse(action);
      const library = new MediaLibrary(store, false);
      output(await editWritingSource(library, articleId, locale, { action: parsedAction, path: values.path, revision: values.revision }));
      return;
    }
    if (command === 'publish' && operand === 'login') {
      if (!process.stdin.isTTY || (values.device && !process.stderr.isTTY)) throw new StudioError(403, '请在交互终端完成 Cloudflare 授权');
      const login = startCfLogin(values.device ? 'device' : 'browser', ({ url, code }) => process.stderr.write(`打开 ${url}，输入设备码 ${code}\n`));
      process.once('SIGINT', login.stop);
      try { await login.done; output(await cfAccounts()); }
      finally { process.off('SIGINT', login.stop); }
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
      case 'propose':
        if (operand === 'list') request = { action: 'proposals', session };
        else if (operand === 'discard') request = { action: 'discard', id: operationId.parse(id), session };
        else request = { action: 'propose', input: proposalInput.parse({ session, ...z.looseObject({}).parse(parse(values.input, '--input')) }) };
        break;
      case 'apply': request = { action: 'apply', id: operationId.parse(operand), session, indexes: values.indexes ? z.array(z.number()).parse(parse(values.indexes, '--indexes')) : undefined }; break;
      case 'undo': request = { action: 'undo', id: operationId.parse(operand) }; break;
      case 'selection': request = { action: 'selection', session, ...(values.clear ? { clear: true } : {}) }; break;
      case 'preview': request = values.stop ? { action: 'preview-stop' } : { action: 'preview', session, proposal: values.proposal ? operationId.parse(values.proposal) : undefined, route: values.route }; break;
      case 'preferences': {
        const sub = operand ?? 'get';
        if (sub === 'get') request = { action: 'preferences', input: { subaction: 'get', ...(values.partition ? { partition: preferencePartitionSchema.parse(values.partition) } : {}) } };
        else if (sub === 'propose') request = { action: 'preferences', input: { subaction: 'propose', partition: preferencePartitionSchema.parse(values.partition), text: z.string().trim().min(1).parse(values.text), ...(values.scope ? { scope: values.scope } : {}) } };
        else if (sub === 'apply') request = { action: 'preferences', input: { subaction: 'apply', partition: preferencePartitionSchema.parse(values.partition), text: z.string().trim().min(1).parse(values.text), ...(values.scope ? { scope: values.scope } : {}), ...(values.confirmed ? { confirmed: true, confirmedReplace: true } : {}) } };
        else if (sub === 'delete') request = { action: 'preferences', input: { subaction: 'delete', partition: preferencePartitionSchema.parse(values.partition), text: z.string().trim().min(1).parse(values.text) } };
        else if (sub === 'confirm') request = { action: 'preferences', input: { subaction: 'confirm', partition: preferencePartitionSchema.parse(values.partition), text: z.string().trim().min(1).parse(values.text) } };
        else if (sub === 'clue') request = { action: 'preferences', input: { subaction: 'clue', signature: z.string().trim().min(1).max(80).parse(values.signature), partition: preferencePartitionSchema.parse(values.partition), statement: z.string().trim().min(1).max(300).parse(values.text), workKey: z.string().trim().min(1).max(160).parse(values.work), ...(values.scope ? { scope: values.scope } : {}) } };
        else if (sub === 'suggestion') request = { action: 'preferences', input: { subaction: 'suggestion', decision: z.enum(['adopt', 'rewrite', 'ignore', 'disable', 'enable']).parse(values.decision), ...(values.signature ? { signature: values.signature } : {}), ...(values.text ? { text: values.text } : {}), ...(values.partition ? { partition: preferencePartitionSchema.parse(values.partition) } : {}), ...(values.confirmed ? { confirmed: true, confirmedReplace: true } : {}) } };
        else throw new StudioError(400, 'preferences 支持 get、propose、apply、confirm、delete、clue 或 suggestion');
        break;
      }
      case 'publish': {
        if (operand !== 'prepare') throw new StudioError(400, '请选择 publish prepare、publish apply 或 publish adopt');
        const account = values['dry-run'] ? undefined : await publishingAccount(values.account);
        const selected = values.select ? parse(values.select, '--select') : [];
        if (values.select && Array.isArray(selected) && !selected.length && !values.full) throw new StudioError(400, '请至少选择一项发布内容');
        request = { action: 'publish-prepare', input: candidateInput.parse({ worker: values.worker, accountId: account?.id, url: values.url,
          full: values.full, select: selected,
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
    else if (request.action === 'preferences') {
      if (isExampleWorkspace(store.root) && request.input.subaction !== 'get') throw new StudioError(403, '请先建立自己的站点');
      output(runPreferenceCommand(store, preferenceCommandInput.parse(request.input)));
    }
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
