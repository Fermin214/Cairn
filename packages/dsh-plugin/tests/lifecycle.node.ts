import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import vm from 'node:vm';
import { buildStudioSwitchUrl, mapPreviewToStudioHash, mapStudioHashToPreviewRoute, openCairn } from '../src/client-helpers.ts';
import { discoverCairnSetup, readPluginOverride, siteIdOf, writePluginOverride } from '../src/discover.ts';
import { ConnectionRejected, LocalStudio } from '../src/lifecycle.ts';

const connection = { pid: 123, port: 4322, token: 'local', owner: 'studio' };

test('reuses Studio and releases only the plugin sessions', async () => {
  const requests: unknown[] = [];
  const studio = new LocalStudio({ find: async () => connection, start: async () => assert.fail('already running'),
    call: async (_, request) => { requests.push(request); } });
  await studio.call('session-a', { action: 'selection', session: 'another-session' });
  await studio.dispose();
  assert.deepEqual(requests, [{ action: 'selection', session: 'session-a' }, { action: 'end-session', session: 'session-a' }]);
});

test('concurrent callers share one startup and close their own process on disposal', async () => {
  let starts = 0;
  const requests: unknown[] = [];
  const studio = new LocalStudio({ find: async () => undefined, start: async () => { starts++; return connection; },
    call: async (_, request) => { requests.push(request); } });
  await Promise.all([studio.call('a', { action: 'preview', session: 'a' }), studio.call('b', { action: 'status' })]);
  await studio.end('a');
  assert.equal(starts, 1);
  await studio.dispose();
  assert.deepEqual(requests.slice(2), [{ action: 'end-session', session: 'a' }, { action: 'end-session', session: 'b' }, { action: 'shutdown' }]);
});

test('ending a session during its first preview waits for the call and shuts down the unused Studio', async () => {
  const start = Promise.withResolvers<Connection>();
  const opening = Promise.withResolvers<void>();
  const requests: string[] = [];
  const studio = new LocalStudio({
    find: async () => undefined,
    start: () => { opening.resolve(); return start.promise; },
    call: async (_, request) => { requests.push(String(request.action)); },
  });
  const preview = studio.call('a', { action: 'preview', session: 'a' });
  await opening.promise;
  const end = studio.end('a');
  start.resolve(connection);
  await Promise.all([preview, end]);
  assert.deepEqual(requests, ['preview', 'end-session', 'shutdown']);
});

test('opens the documented Browser tab with the same loopback selection reference', () => {
  const url = 'http://127.0.0.1:4323/#cairn-session=test-session';
  openCairn({ openTab(type, options) { assert.equal(type, 'browser'); assert.deepEqual(options, { params: { url } }); } }, url);
  assert.throws(() => openCairn({ openTab: () => assert.fail() }, 'https://example.com'), /本机预览/);
});

test('a rejected binding is rechecked against the configured site during the first safe call', async () => {
  const next = { ...connection, token: 'rotated' };
  let configured = connection;
  const requests: string[] = [];
  const studio = new LocalStudio({
    find: async () => configured, start: async () => assert.fail('already running'),
    call: async (active, request) => {
      if (active !== configured) throw new ConnectionRejected('site switched');
      requests.push(`${active.token}:${request.action}`);
    },
  });
  await studio.call('a', { action: 'status' });
  configured = next;
  await studio.call('a', { action: 'read' });
  await studio.dispose();
  assert.deepEqual(requests, ['local:status', 'rotated:read', 'rotated:end-session']);
});

test('supports DSH 0.3.0-rc.1 compatibility, site discovery, switch URL mapping, and idle plugin shutdown', async () => {
  const pkg = JSON.parse(readFileSync(resolve(import.meta.dirname, '..', 'package.json'), 'utf8')) as {
    engines: { dsh: string };
    exports: Record<string, string>;
    dsh: { client: { inject: string[]; platform: string } };
  };
  assert.equal(pkg.engines.dsh, '>=0.3.0-rc.1');
  assert.equal(pkg.exports['./client'], './dist/client.js');
  assert.equal(pkg.dsh.client.platform, 'web');
  assert(pkg.dsh.client.inject.includes('@deepseek-ai/dsh-client-ui-plugin-manager'));

  const temp = mkdtempSync(join(tmpdir(), 'cairn-dsh-test-'));
  try {
    const program = join(temp, 'Cairn');
    const siteDir = join(temp, '松间');
    mkdirSync(join(program, 'studio'), { recursive: true });
    writeFileSync(join(program, 'studio', 'start.ts'), '');
    mkdirSync(siteDir, { recursive: true });
    writeFileSync(join(siteDir, 'site.json'), JSON.stringify({ name: '松间' }));
    writeFileSync(join(program, '.env'), `CAIRN_CONTENT_DIR="${siteDir}"\n`);

    const discovered = discoverCairnSetup({ pluginRoot: join(program, 'packages', 'dsh-plugin'), home: temp, env: {} });
    assert.equal(discovered.programDirectory, program);
    assert.equal(discovered.contentDirectory, siteDir);
    assert.equal(discovered.sites[0].name, '松间');

    writePluginOverride({ programDirectory: program, contentDirectory: siteDir, node: 'node' }, temp);
    assert.deepEqual(readPluginOverride(temp), { programDirectory: program, contentDirectory: siteDir, node: 'node' });

    assert.equal(mapPreviewToStudioHash(''), 'home');
    assert.equal(mapPreviewToStudioHash('/'), 'home');
    assert.equal(mapPreviewToStudioHash('en/writing/hello-world'), 'articles/hello-world');
    assert.equal(mapPreviewToStudioHash('en/gallery/outer-wilds'), 'gallery/outer-wilds');
    assert.deepEqual(mapStudioHashToPreviewRoute('#articles/%E6%9D%BE'), { route: 'writing', entry: { kind: 'articles', id: '松' } });
    assert.deepEqual(mapStudioHashToPreviewRoute('#gallery/album-id'), { route: 'gallery', entry: { kind: 'gallery', id: 'album-id' } });
    for (const route of ['games', 'notes', 'projects', 'about']) assert.deepEqual(mapStudioHashToPreviewRoute(`#${route}`), { route });
    for (const route of ['overview', 'settings', 'home']) assert.equal(mapStudioHashToPreviewRoute(`#${route}`), undefined);
    assert.equal(
      buildStudioSwitchUrl('http://127.0.0.1:4322/', { route: '', locale: 'en' }),
      'http://127.0.0.1:4322/?siteRoute=&locale=en#home',
    );
    assert.equal(
      buildStudioSwitchUrl('http://127.0.0.1:4322/', { route: 'writing/hello-world', locale: 'en', scrollY: 420 }, { target: { kind: 'articles', id: 'a1' } }),
      'http://127.0.0.1:4322/?siteRoute=writing%2Fhello-world&locale=en&scrollY=420#articles/hello-world',
    );
    assert.equal(
      buildStudioSwitchUrl('http://127.0.0.1:4322/', { route: 'writing/hello-world', locale: 'en', scrollY: 420 }, { target: { kind: 'articles', id: 'a1' } }, 'a1'),
      'http://127.0.0.1:4322/?siteRoute=writing%2Fhello-world&locale=en&scrollY=420&selection=%7B%22kind%22%3A%22articles%22%2C%22id%22%3A%22a1%22%7D#articles/a1',
    );

    const calls: string[] = [];
    const owned = { pid: 999, port: 4322, token: 'owned', owner: 'plugin' };
    const pluginStudio = new LocalStudio({
      find: async () => undefined,
      start: async () => owned,
      call: async (_conn, req) => { calls.push(String(req.action)); return { shutdown: true }; },
    });
    await pluginStudio.call('sess-1', { action: 'status' });
    await pluginStudio.end('sess-1');
    assert.deepEqual(calls, ['status', 'end-session', 'shutdown']);

    const switchCalls: string[] = [];
    const switchStudio = new LocalStudio({
      find: async () => undefined,
      start: async () => owned,
      call: async (_conn, req) => { switchCalls.push(String(req.action)); return { shutdown: true }; },
    });
    await switchStudio.call('sess-old', { action: 'preview', session: 'sess-old' });
    await switchStudio.reset();
    assert.deepEqual(switchCalls, ['preview', 'end-session', 'shutdown']);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

test('built dist/client.js registers through __ModuleLoader__, uses only DSH seed modules, and mounts sidebar/settings/shortcuts', () => {
  const clientJs = readFileSync(resolve(import.meta.dirname, '..', 'dist', 'client.js'), 'utf8');
  let registered: { id: string; factory: (require: (name: string) => unknown) => Record<string, unknown> } | undefined;
  const sandbox = {
    window: {
      __ModuleLoader__: {
        load(entry: typeof registered) { registered = entry; },
      },
    },
    globalThis: {} as Record<string, unknown>,
  };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(clientJs, sandbox);
  assert.equal(registered?.id, 'cairn-dsh-plugin');

  const seed = {
    react: { useCallback: (fn: unknown) => fn, useEffect: () => {}, useRef: (v: unknown) => ({ current: v }), useState: (v: unknown) => [v, () => {}] },
    'react/jsx-runtime': { jsx: () => null, jsxs: () => null, Fragment: Symbol('Fragment') },
    '@deepseek-ai/dsh-client-ui-primitives': { Button: () => null, Input: () => null, Modal: () => null, Tag: () => null },
  };
  const exportsObj = registered!.factory(name => {
    if (!(name in seed)) throw new Error(`disallowed module: ${name}`);
    return seed[name as keyof typeof seed];
  });
  assert.equal(typeof exportsObj.apply, 'function');

  const registeredSlots: string[] = [];
  const registeredTabs: string[] = [];
  const registeredShortcuts: Array<{ id: string; defaults: Record<string, { code: string; modifiers: string[] }> }> = [];
  const mockCtx = {
    effect: (fn: () => void | (() => void)) => { fn(); },
    inject: (_deps: string[], cb: (scope: unknown) => void) => cb(mockCtx),
    get: () => undefined,
    slots: {
      inject: (_name: string, fn: () => () => void) => fn(),
      register: (opts: { name: string; inject?: (sessionId: string) => { sessionId?: string } }) => {
        registeredSlots.push(opts.name);
        if (opts.name === 'sidebar.right.pane.tab') assert.equal(opts.inject?.('chat-session').sessionId, 'chat-session');
        return () => {};
      },
    },
    sidebarRight: { openTab: () => {} },
    sidebarRightTabs: {
      get: () => ({ id: 'cairn' }),
      register: (def: { kind: string }) => { registeredTabs.push(def.kind); return () => {}; },
    },
    shortcuts: {
      register: (cmd: { id: string; defaults: Record<string, { code: string; modifiers: string[] }> }) => { registeredShortcuts.push(cmd); return () => {}; },
    },
  };
  (exportsObj.apply as (ctx: unknown) => void)(mockCtx);
  assert(registeredSlots.includes('conversation.session.header.utilities'));
  assert(registeredSlots.includes('sidebar.right.pane.tab'));
  assert(registeredSlots.includes('plugins.bundle.config'));
  assert(registeredSlots.includes('plugins.row.config'));
  assert(registeredSlots.includes('plugins.bundle.activation'));
  assert.deepEqual(registeredTabs, ['cairn']);
  assert.deepEqual(registeredShortcuts.map(c => c.id), ['cairn.open']);

  const reservedCodes = new Set(['KeyC', 'KeyV', 'KeyX', 'KeyZ', 'KeyY', 'KeyQ', 'KeyH']);
  const linux = registeredShortcuts[0].defaults['desktop:linux'];
  assert(linux && !(linux.modifiers.includes('primary') && reservedCodes.has(linux.code)));
  for (const key of ['desktop:macos', 'desktop:windows', 'desktop:linux', 'web:macos', 'web:windows']) {
    assert(registeredShortcuts[0].defaults[key]?.code === 'KeyO');
  }
});

test('an invalid settings save preserves the current connection and pauses writes until corrected', async () => {
  const { apply } = await import(new URL('../dist/host.js', import.meta.url).href);
  const home = mkdtempSync(join(tmpdir(), 'cairn-dsh-settings-'));
  const homeVar = process.platform === 'win32' ? 'USERPROFILE' : 'HOME';
  const previousHome = process.env[homeVar];
  process.env[homeVar] = home;
  const previousFetch = globalThis.fetch;
  try {
    const program = join(home, 'Cairn');
    const site = join(home, '站点');
    mkdirSync(join(program, 'studio'), { recursive: true });
    writeFileSync(join(program, 'studio', 'start.ts'), '');
    mkdirSync(join(site, '.cairn'), { recursive: true });
    writeFileSync(join(site, 'site.json'), JSON.stringify({ name: '站点' }));
    writeFileSync(join(site, '.cairn', 'studio-session.json'), JSON.stringify({ ...connection, token: '0'.repeat(64) }));
    writePluginOverride({ contentDirectory: site }, home);
    let endpoint!: { fetch(request: Request): Promise<Response> };
    let tool!: { execute(args: unknown, ctx: unknown): Promise<unknown> };
    let allowPreference = false;
    const preferenceActors: string[] = [];
    const calls: string[] = [];
    globalThis.fetch = async (_url, init) => {
      const { action, input } = JSON.parse(String(init?.body));
      calls.push(action);
      if (action === 'preferences') preferenceActors.push(input.actor);
      return Response.json(action === 'connection' ? { id: siteIdOf(site), name: '站点' }
        : action === 'proposals' ? [{ id: 'saved-proposal' }] : {});
    };
    apply({
      tools: { register: (value: typeof tool) => { tool = value; return () => {}; } },
      on() {}, effect() {},
      inject: (_deps: string[], register: (scope: object) => void) => register({
        effect: (setup: () => void) => setup(),
        connection: { fetch: { register: (value: typeof endpoint) => { endpoint = value; } } },
        approval: { request: async () => allowPreference ? 'allowed-once' : 'rejected' },
      }),
    }, { programDirectory: program });
    const request = (action: string, data = {}) => endpoint.fetch(new Request('http://127.0.0.1/api/cairn', {
      method: 'POST', body: JSON.stringify({ action, sessionId: 'chat-session', ...data }),
    }));
    assert.equal((await request('preview')).status, 200);
    assert.equal((await request('save-setup', { contentDirectory: join(home, 'typo') })).status, 400);
    assert.deepEqual(readPluginOverride(home), { contentDirectory: site });
    assert.equal((await request('apply', { id: 'saved-proposal' })).status, 400);
    assert.deepEqual(await (await request('proposals')).json(), [{ id: 'saved-proposal' }]);
    assert.equal((await request('save-setup', { contentDirectory: site })).status, 200);
    assert.equal((await request('apply', { id: 'saved-proposal' })).status, 200);
    assert.deepEqual(calls, ['connection', 'preview', 'proposals', 'apply']);
    const exec = { agent: { session: { id: 'chat-session' } }, callId: 'fixture', signal: new AbortController().signal };
    const rule = { subaction: 'delete', partition: '翻译', text: '保留小标题' };
    await assert.rejects(tool.execute({ action: 'preferences', args: { ...rule, actor: 'author', authorRequest: true } }, exec), /对话中确认/);
    assert.deepEqual(preferenceActors, []);
    await tool.execute({ action: 'preferences', args: { ...rule, subaction: 'propose', actor: 'author' } }, exec);
    allowPreference = true;
    await tool.execute({ action: 'preferences', args: rule }, exec);
    assert.deepEqual(preferenceActors, ['tool', 'author']);
  } finally {
    if (previousHome === undefined) delete process.env[homeVar];
    else process.env[homeVar] = previousHome;
    globalThis.fetch = previousFetch;
    rmSync(home, { recursive: true, force: true });
  }
});

test('built host registers the workbench actions with examples and required argument feedback', async () => {
  const entry = new URL('../dist/host.js', import.meta.url).href;
  const { apply } = await import(entry);
  let tool: { parameters: { properties: { action: { enum: string[] } } }; description: string;
    execute(args: unknown, ctx: unknown): Promise<unknown> } | undefined;
  apply({
    tools: { register: (value: typeof tool) => { tool = value; return () => {}; } },
    on() {}, inject() {}, effect() {},
  });
  assert(tool);
  const actions = ['status', 'list', 'get', 'read', 'save', 'delete', 'reorder', 'import-media', 'import-notes', 'publish-check', 'preview', 'selection', 'propose', 'proposals', 'discard', 'apply', 'undo', 'preferences'];
  assert.deepEqual(tool.parameters.properties.action.enum, actions);
  for (const action of actions) assert(tool.description.includes(`"action":"${action}","args":`));
  await assert.rejects(tool.execute({ action: 'preferences' }, { agent: { session: { id: 'fixture' } } }), /args\.subaction/);
  await assert.rejects(tool.execute({ action: 'preferences', args: { subaction: 'apply', partition: '错误分区', text: '规则' } },
    { agent: { session: { id: 'fixture' } } }), /视觉审美、写作口吻、翻译、禁忌/);
});

test('an interrupted write is not replayed and a response from the old configuration is discarded', async () => {
  let current = connection;
  let finish: (value: unknown) => void = () => assert.fail('read not started');
  let signalRead: () => void = () => {};
  const started = new Promise<void>(resolve => { signalRead = resolve; });
  let writes = 0;
  const studio = new LocalStudio({
    find: async () => current,
    start: async () => assert.fail('reuse the running fixture'),
    call: async (active, request) => {
      if (request.action === 'apply') { writes++; throw new ConnectionRejected('lost'); }
      if (request.action === 'read' && active === connection) return new Promise(resolve => { finish = resolve; signalRead(); });
      return active.port;
    },
  });
  await assert.rejects(studio.call('a', { action: 'apply' }), /结果未知/);
  assert.equal(writes, 1);
  const read = studio.call('a', { action: 'read' });
  await started;
  current = { ...connection, port: 6543 };
  await studio.reset();
  finish('old content');
  await assert.rejects(read, /配置已改变/);
  assert.equal(await studio.call('a', { action: 'read' }), 6543);
  await studio.dispose();
});
