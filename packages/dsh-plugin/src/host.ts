import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { defineTool } from '@deepseek-ai/dsh-tools';
import { collections, writingPages } from '../../shared/src/sections.ts';
import Schema from '@deepseek-ai/schemastery';
import { discoverCairnSetup, readPluginOverride, siteIdOf, writePluginOverride } from './discover.ts';
import { ConnectionRejected, disconnected, isReadOnlyRequest, LocalStudio } from './lifecycle.ts';
import type { ApiRequest, Connection } from './lifecycle.ts';
import type { CairnToolEvent } from './client-helpers.ts';

export const inject = ['tools'];
export const name = 'cairn';
const getKinds = [...collections, 'now', 'site', ...writingPages, 'appearance'];

type Configuration = { programDirectory?: string; contentDirectory?: string; node?: string };
type FetchEndpoint = {
  path: string;
  methods: string[];
  requestBody: 'buffered';
  fetch(request: Request): Promise<Response>;
};
type Context = {
  tools: { register(tool: unknown): () => void };
  effect(setup: () => () => unknown): void;
  on(event: string, listener: (arg: unknown, next: () => void | Promise<void>) => void | Promise<void>): void;
  inject(deps: string[], callback: (scope: {
    effect(setup: () => () => unknown, label?: string): void;
    connection: { fetch: { register(endpoint: FetchEndpoint): () => void } };
  }) => void): void;
};

export const Config = Schema.object({
  programDirectory: Schema.string().default(''),
  contentDirectory: Schema.string().default(''),
  node: Schema.string().default(''),
});
const sessionKey = (id: string) => createHash('sha256').update(id).digest('hex');

class CairnError extends Error {
  readonly status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}

const pluginPackageRoot = resolve(import.meta.dirname, '..');

export function apply(ctx: Context, initialConfig: Configuration = {}) {
  const eventStreams = new Map<ReadableStreamDefaultController<Uint8Array>, () => void>();
  const encoder = new TextEncoder();
  let seq = 0;
  let config: Configuration = { ...initialConfig };
  let generation = 0;
  let setupError: string | undefined;
  const fields = ['programDirectory', 'contentDirectory', 'node'] as const;
  const resolveSetup = (saved = readPluginOverride(), host = config) => {
    const configuredProgram = host.programDirectory?.trim() || saved.programDirectory?.trim();
    const configuredContent = host.contentDirectory?.trim() || saved.contentDirectory?.trim();
    const discovery = discoverCairnSetup({ configuredProgram, configuredContent, pluginRoot: pluginPackageRoot });
    const programDirectory = configuredProgram || discovery.programDirectory || '';
    const contentDirectory = configuredContent || discovery.contentDirectory || '';
    const node = host.node?.trim() || saved.node?.trim() || 'node';
    const sources = Object.fromEntries(fields.map(field => [field, host[field]?.trim() ? 'host' : saved[field]?.trim() ? 'saved' : 'discovery']));
    return { programDirectory, contentDirectory, node, discovery, sources };
  };

  let resolved: ReturnType<typeof resolveSetup> | undefined;
  const currentSetup = () => resolved ??= resolveSetup();

  function program(setup = currentSetup()) {
    const { programDirectory, node } = setup;
    if (!isAbsolute(programDirectory) || !statSync(programDirectory, { throwIfNoEntry: false })?.isDirectory()) throw new Error('请填写有效的 Cairn 程序目录。');
    const entry = join(programDirectory, 'studio', 'start.ts');
    if (!existsSync(entry)) throw new Error('Cairn 程序目录缺少 studio/start.ts。');
    return { entry, node };
  }

  function location(setup = currentSetup()) {
    const { entry, node } = program(setup);
    const { contentDirectory } = setup;
    if (!isAbsolute(contentDirectory) || !statSync(contentDirectory, { throwIfNoEntry: false })?.isDirectory()) throw new Error('请填写有效的 Cairn 站点目录。');
    const root = realpathSync(contentDirectory);
    if (!existsSync(join(root, 'site.json'))) throw new Error('Cairn 站点目录缺少 site.json。');
    const site = JSON.parse(readFileSync(join(root, 'site.json'), 'utf8').replace(/^\uFEFF/, '')) as { name: string };
    return { entry, contentDirectory: root, node, expectedSite: siteIdOf(root), name: site.name };
  }

  function callCli({ entry, node }: ReturnType<typeof program>, args: string[], input?: unknown) {
    return new Promise<unknown>((resolve, reject) => {
      const child = execFile(node, [entry, ...args, '--json'], { windowsHide: true, maxBuffer: 8 * 1024 * 1024 }, (error, stdout, stderr) => {
        try {
          const response = JSON.parse(stdout);
          if (error) reject(new Error(response.error?.message ?? error.message));
          else resolve(response);
        } catch {
          reject(new Error(stderr.trim() || error?.message || 'Cairn CLI 未返回有效 JSON。'));
        }
      });
      child.stdin?.on('error', reject);
      child.stdin?.end(input === undefined ? undefined : JSON.stringify(input));
    });
  }

  function readConnection(contentDirectory: string): Connection | undefined {
    const path = join(contentDirectory, '.cairn', 'studio-session.json');
    if (!existsSync(path)) return;
    const connection = JSON.parse(readFileSync(path, 'utf8'));
    if (Number.isInteger(connection.port) && connection.port > 0 && connection.port <= 65535 && /^[a-f\d]{64}$/.test(connection.token)) return connection;
  }

  const call = async (connection: Connection, { method, path, body }: ApiRequest) => {
    const reply = await fetch(`http://127.0.0.1:${connection.port}/api${path}`, {
      method,
      headers: { Authorization: `Bearer ${connection.token}`, ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
      body: JSON.stringify(body),
    });
    const result = await reply.json().catch(() => { throw new ConnectionRejected('Cairn 本机连接已失效。'); });
    if (reply.status === 403 && /站点连接已失效/.test(result.message)) throw new ConnectionRejected(result.message);
    if (!reply.ok) throw new CairnError(reply.status, result.message);
    return result;
  };

  async function checkSite(connection: Connection, target: ReturnType<typeof location>) {
    const status = await call(connection, { method: 'GET', path: '/connection' });
    if (status.id !== target.expectedSite || status.name !== target.name) {
      throw new ConnectionRejected('工作台连接指向其他站点，请检查插件配置的站点目录。');
    }
    return connection;
  }

  const studio = new LocalStudio({
    call,
    async find() {
      const target = location();
      const connection = readConnection(target.contentDirectory);
      if (connection) {
        try { return await checkSite(connection, target); }
        catch (error) { if (!disconnected(error)) throw error; }
      }
    },
    async start() {
      const target = location();
      const { entry, contentDirectory, node } = target;
      const child = spawn(node, [entry, 'serve', '--dir', contentDirectory], {
        windowsHide: true,
        stdio: 'ignore',
        env: { ...process.env, CAIRN_SERVICE_OWNER: 'plugin' },
      });
      let failure: Error | undefined;
      child.on('error', error => { failure = error; });
      for (let i = 0; i < 600 && !failure && child.exitCode === null; i++) {
        const connection = readConnection(contentDirectory);
        if (connection && connection.pid === child.pid) {
          try { await checkSite(connection, target); child.unref(); return connection; }
          catch (error) { child.kill(); throw error; }
        }
        await delay(100);
      }
      if (child.pid && child.exitCode === null) child.kill();
      throw failure ?? new Error('Cairn 未能启动，请先运行仓库的 doctor。');
    },
  });

  function reconnect() {
    setupError = undefined;
    generation++;
    return studio.reset();
  }
  function checkSetup(setup: ReturnType<typeof resolveSetup>) {
    try { location(setup); }
    catch (error) { setupError = (error as Error).message; throw error; }
  }
  ctx.on('internal/update', async value => {
    const next = { ...(value as Configuration) };
    const setup = resolveSetup(undefined, next);
    checkSetup(setup);
    config = next;
    resolved = setup;
    await reconnect();
  });

  function callStudio(session: string, request: ApiRequest) {
    if (setupError && !isReadOnlyRequest(request)) throw new Error(`请先修正并保存 Cairn 插件配置。${setupError}`);
    return studio.call(session, request);
  }

  const actions = {
    status: ['读取站名、待发布项和健康问题。', {}],
    describe: ['按主题查询 Cairn 命令签名、JSON 字段格式、示例和约束。省略 topic 查询主题，传 all: true 读取全部契约。', { topic: 'games' }],
    validate: ['校验全站内容、资源引用和主题配置。', {}],
    list: ['列出指定类别（articles、games、gallery、notes、media）。', { kind: 'articles' }],
    get: ['读取工作稿，单页可省略 id。外观用 kind: appearance。', { kind: 'articles', id: 'hello-world' }],
    read: ['读取选区对应的字段。首页介绍 description 支持加粗、删除线和链接。', { target: { kind: 'site', field: 'description', locale: 'zh' } }],
    save: ['直接保存工作稿。data 是完整结构化内容，body 可传 zh/en Markdown；外观用 kind: appearance 和 colors、typography、density、customCss 或 css。', { kind: 'notes', id: 'first-note', data: { id: 'first-note', text: { zh: '一条动态' }, date: '2026-12-14', status: 'draft' } }],
    rename: ['修改文章或影集的 slug，同时保留旧网址跳转。', { kind: 'articles', id: 'old-slug', slug: 'new-slug' }],
    delete: ['删除内容或从本机移除媒体。', { kind: 'notes', id: 'first-note' }],
    reorder: ['按 ID 列表排序。游戏限同日或同年未填游玩日期的组。', { kind: 'games', ids: ['first-game', 'second-game'] }],
    'now-add': ['追加一条首页近况，text 可含 zh 和 en。相同请求可安全重试。', { text: { zh: '刚写完一篇旅行笔记' } }],
    'site-update': ['局部更新站点设置。copy 按文案键和语言合并。省略的字段和翻译保持原值，null 可清空可选字段或单个翻译。可传 baseRevision。', { changes: { description: { zh: '**写点日常。**' } } }],
    'games-add': ['批量新增游戏。playedAt 为选填的游玩日期（YYYY-MM-DD），须与年份一致。note 为双语感想。', { rows: [{ id: 'peak', title: { en: 'PEAK' }, year: 2026, playedAt: '2026-12-16', note: {} }] }],
    'games-update': ['按 ID 局部更新游戏。仅修改 playedAt 时同步年份，传 null 清空游玩日期。', { rows: [{ id: 'peak', changes: { playedAt: null } }] }],
    'import-media': ['导入本机媒体。path 为单文件，paths 为批量路径。接受完整路径或绑定库相对路径。', { paths: ['附件/封面.jpg'] }],
    import: ['用 source 指定本次稿件目录。paths 或 rows 选稿，传 apply: true 才写入。执行已确认的清单时保留 rows 每行的 revision。可加 category 和 draft。', { source: 'C:\\稿件', paths: ['旅行.md'] }],
    'import-notes': ['省略参数列出绑定库笔记。传 paths 或 rows 扫描，可加 source 指定目录。写入须显式传 apply: true，保留扫描返回的 revision，rows 可覆盖 category、date 和 slug。', { paths: ['文章/旅行.md'] }],
    'publish-plan': ['查看紧凑发布清单，可选传 worker 和 accountId 指定目标。传 full: true 可查看全部明细。', {}],
    preview: ['打开或刷新本机预览。', { route: 'en/writing/hello-world', refresh: true }],
    selection: ['读取作者主动分享的页面选区，也可传 clear 清除。', {}],
    preferences: ['读取或直接保存四个分区的 Markdown，保存时传完整 raw。', { subaction: 'get' }],
  } as const;

  const unregister = ctx.tools.register(defineTool({
    name: 'cairn_site',
    description: Object.entries(actions).map(([action, [text, args]]) => `${text} ${JSON.stringify({ action, args })}`).join('\n'),
    parameters: { action: { type: 'string', enum: Object.keys(actions), required: true }, args: { type: 'json' } },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    async execute(args, exec) {
      const id = exec.agent?.session.id;
      if (!id) throw new Error('请在本机会话打开 Cairn。');
      const session = sessionKey(id);
      if (args.args != null && (typeof args.args !== 'object' || Array.isArray(args.args))) throw new Error('args 必须是 JSON 对象。');
      const { kind, id: key, ...data } = (args.args ?? {}) as Record<string, unknown>;
      const supported: readonly string[] | undefined = args.action === 'list' ? collections : args.action === 'get' ? getKinds : undefined;
      if (supported && !supported.some(value => value === kind)) throw new Error(`${args.action} 支持的 kind：${supported.join('、')}`);
      if (args.action !== 'preview' || !data.stop) {
        const event: CairnToolEvent = { sessionId: id, action: args.action, seq: ++seq };
        const message = encoder.encode(`data: ${JSON.stringify(event)}\n\n`);
        for (const stream of eventStreams.keys()) stream.enqueue(message);
      }
      const run = (method: ApiRequest['method'], path: string, body?: unknown) => callStudio(session, { method, path, body });
      const route = () => {
        if (typeof kind !== 'string' || !kind) throw new Error('请提供 args.kind。');
        return `/entities/${encodeURIComponent(kind)}`;
      };
      const entry = () => `${route()}/${encodeURIComponent(String(key ?? 'index'))}`;
      let result: unknown;
      switch (args.action) {
        case 'status': result = await run('GET', '/status'); break;
        case 'describe':
          if (data.topic !== undefined && (typeof data.topic !== 'string' || data.topic.startsWith('-'))) throw new Error('args.topic 须为主题名称。');
          result = await callCli(program(), ['describe', ...(data.topic ? [data.topic] : []), ...(data.all === true ? ['--all'] : [])]);
          break;
        case 'validate': result = await run('GET', '/validate'); break;
        case 'list': result = await run('GET', route()); break;
        case 'get': result = await run('GET', kind === 'appearance' ? '/appearance' : entry()); break;
        case 'read':
          if (!data.target) throw new Error('请提供 args.target。');
          result = await run('GET', `/target?${new URLSearchParams({ target: JSON.stringify(data.target) })}`); break;
        case 'save': result = kind === 'appearance' ? await run('PATCH', '/appearance', data) : await run('PUT', entry(), data); break;
        case 'rename': result = await run('POST', `${entry()}/rename`, { slug: data.slug, baseRevision: data.baseRevision }); break;
        case 'delete': result = kind === 'media' ? await run('POST', '/media/remove-local', [key]) : await run('DELETE', entry()); break;
        case 'reorder':
          if (kind !== 'games' && kind !== 'gallery') throw new Error('args.kind 须为 games 或 gallery。');
          result = await run('PUT', `/order/${kind}`, data.ids); break;
        case 'now-add': result = await run('POST', '/now/add', { ...data, ...(key !== undefined && { id: key }) }); break;
        case 'site-update': result = await run('POST', '/site/update', data); break;
        case 'games-add': result = await run('POST', '/games/add', data.rows); break;
        case 'games-update': result = await run('POST', '/games/update', data.rows); break;
        case 'import-media':
          if (data.paths !== undefined) result = await run('POST', '/media/import-batch', data.paths);
          else {
            if (typeof data.path !== 'string' || !data.path) throw new Error('请提供 args.path 或 args.paths。');
            result = await run('POST', '/media/import', { path: data.path });
          }
          break;
        case 'import':
        case 'import-notes': {
          if (data.source !== undefined || args.action === 'import') {
            if (typeof data.source !== 'string' || !data.source.trim()) throw new Error('请提供 args.source 稿件目录。');
            if (data.apply === true && !(Array.isArray(data.rows) && data.rows.length || Array.isArray(data.paths) && data.paths.length)) {
              throw new Error('请用 args.rows 或 args.paths 指定要导入的稿件。');
            }
            if (data.apply === true && setupError) throw new Error(`请先修正并保存 Cairn 插件配置。${setupError}`);
            const target = location();
            result = await callCli(target, [args.action, '--dir', target.contentDirectory, `--source=${data.source}`, '--input', '-',
              ...(data.apply === true ? ['--apply'] : []), ...(data.draft === true ? ['--draft'] : []),
              ...(typeof data.category === 'string' ? [`--category=${data.category}`] : [])],
            { paths: data.paths, rows: data.rows, acceptSuggestions: data.acceptSuggestions });
            break;
          }
          if (data.apply === true && !Array.isArray(data.rows)) throw new Error('请提供要导入的 args.rows。');
          if (!data.paths && !data.rows) { result = await run('GET', '/obsidian/paths'); break; }
          const rows = data.rows as { path: string }[] | undefined;
          const scan = await run('POST', '/obsidian/scan', { paths: data.paths ?? rows?.map(row => row.path) }) as { id: string };
          result = data.apply === true ? await run('POST', '/obsidian/apply', { id: scan.id, rows, acceptSuggestions: data.acceptSuggestions, draft: data.draft })
            : { ...scan, applied: false, message: '仅扫描，未执行导入。传入选中的 rows（保留 revision）和 apply: true 才会写入。' };
          break;
        }
        case 'publish-plan': result = await run('POST', '/publish/plan', { ...data, full: data.full === true }); break;
        case 'preview': {
          const { stop, ...options } = data;
          result = stop ? await studio.end(session, true) : await run('POST', '/preview', { ...options, session }); break;
        }
        case 'selection': result = data.clear ? await run('DELETE', '/selection', { session }) : await run('GET', `/selection?session=${session}`); break;
        case 'preferences': {
          if (data.subaction === 'save') {
            if (typeof data.raw !== 'string') throw new Error('请提供 args.raw。');
            result = await run('PUT', '/preferences', { raw: data.raw });
          } else if (data.subaction === undefined || data.subaction === 'get') result = await run('GET', '/preferences');
          else throw new Error('args.subaction 须为 get 或 save。');
          break;
        }
        default: throw new Error('不支持的 Cairn 工具操作。');
      }
      return JSON.stringify(result);
    },
  }));

  ctx.inject(['connection'], scope => {
    scope.effect(() => {
      const unregisterEvents = scope.connection.fetch.register({
        path: '/api/cairn/events',
        methods: ['GET'],
        requestBody: 'buffered',
        async fetch({ signal }) {
          let stream: ReadableStreamDefaultController<Uint8Array>;
          const remove = () => {
            eventStreams.delete(stream);
            signal.removeEventListener('abort', close);
          };
          const close = () => { remove(); stream.close(); };
          const body = new ReadableStream<Uint8Array>({
            start(controller) {
              stream = controller;
              if (signal.aborted) { stream.close(); return; }
              eventStreams.set(stream, close);
              signal.addEventListener('abort', close, { once: true });
            },
            cancel: remove,
          });
          return new Response(body, { headers: { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' } });
        },
      });
      return () => {
        unregisterEvents();
        for (const close of eventStreams.values()) close();
      };
    }, 'cairn: /api/cairn/events');

    scope.effect(() => scope.connection.fetch.register({
      path: '/api/cairn',
      methods: ['GET', 'POST'],
      requestBody: 'buffered',
      async fetch(request: Request) {
        try {
          const url = new URL(request.url, 'http://127.0.0.1');
          const payload = request.method === 'POST'
            ? await request.json().catch(() => ({})) as Record<string, unknown>
            : { action: url.searchParams.get('action') ?? 'status', sessionId: url.searchParams.get('sessionId') ?? undefined };
          const action = String(payload.action ?? 'status');
          const session = typeof payload.sessionId === 'string' && payload.sessionId ? sessionKey(payload.sessionId) : 'local';

          if (action === 'status' || action === 'discover' || action === 'sidebar-status') {
            const setup = action === 'discover' ? resolved = resolveSetup() : currentSetup();
            const revision = generation;
            const { discovery, ...effective } = setup;
            const base = { ...effective, discovered: discovery, generation: revision };
            let target: ReturnType<typeof location>;
            try { target = location(setup); }
            catch (error) { return Response.json({ ...base, ready: false, message: (error as Error).message }); }
            const site = { id: target.expectedSite, name: target.name };
            const conn = readConnection(target.contentDirectory);
            let live;
            if (conn) {
              try {
                await checkSite(conn, target);
                const poll = action === 'sidebar-status';
                const sel = poll ? await call(conn, { method: 'GET', path: `/selection?session=${session}` }) : undefined;
                live = { running: true, studioUrl: `http://127.0.0.1:${conn.port}/`, selection: payload.skipSelection ? undefined : sel?.selection,
                  consumed: sel?.consumed, viewState: sel?.viewState, studioKey: sel?.studioKey };
              } catch (error) { if (!disconnected(error)) throw error; }
            }
            if (revision !== generation) return Response.json({ message: '站点配置已改变，请重新读取。' }, { status: 409 });
            return Response.json({ ...base, ready: true, site, ...live, message: setupError });
          }

          if (action === 'preview') {
            const { route, entry, scrollY, refresh } = payload;
            const result = await callStudio(session, { method: 'POST', path: '/preview', body: { session, route, entry, scrollY, refresh } });
            return Response.json({ ...(result as object), generation });
          }

          if (action === 'selection') {
            return Response.json(await callStudio(session, payload.clear ? { method: 'DELETE', path: '/selection', body: { session } } :
              { method: 'GET', path: `/selection?session=${session}` }));
          }

          if (action === 'quote') {
            return Response.json(await callStudio(session, { method: 'POST', path: '/selection/quote',
              body: { session, shareId: payload.shareId, result: payload.result } }));
          }

          if (action === 'end-session') {
            return Response.json(await studio.end(session));
          }

          if (action === 'save-setup') {
            const setup = currentSetup();
            const saved = readPluginOverride();
            for (const field of fields) {
              const value = payload[field];
              if (!config[field]?.trim() && typeof value === 'string') saved[field] = value.trim();
            }
            const next = resolveSetup(saved);
            checkSetup(next);
            writePluginOverride(saved);
            resolved = next;
            if (fields.some(field => setup[field] !== next[field])) await reconnect();
            else setupError = undefined;
            return Response.json({ saved: true });
          }

          return Response.json({ message: '不支持的 Cairn 插件操作' }, { status: 400 });
        } catch (error) {
          return Response.json({ message: error instanceof Error ? error.message : '操作失败' }, { status: error instanceof CairnError ? error.status : 400 });
        }
      },
    }), 'cairn: /api/cairn');
  });

  ctx.on('session/disposed', session => {
    const id = (session as { id?: string })?.id;
    if (id) void studio.end(sessionKey(id)).catch(() => {});
  });
  ctx.effect(() => () => { unregister(); return studio.dispose(); });
}
