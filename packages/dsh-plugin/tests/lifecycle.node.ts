import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import vm from 'node:vm';
import { mapPreviewToStudioHash, mapStudioHashToPreviewRoute } from '../../shared/src/routes.ts';
import { buildStudioSwitchUrl } from '../src/client-helpers.ts';
import { discoverCairnSetup, readPluginOverride, siteIdOf, writePluginOverride } from '../src/discover.ts';
import { ConnectionRejected, LocalStudio } from '../src/lifecycle.ts';
import type { Connection } from '../src/lifecycle.ts';

const connection: Connection = { pid: 123, port: 4322, token: 'local', owner: 'studio' };

test('first discovery after warm rebinds writes and tolerates a half-written session file', async () => {
  const { apply } = await import('../src/host.ts');
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'cairn-dsh-discover-')));
  const homeVar = process.platform === 'win32' ? 'USERPROFILE' : 'HOME';
  const previousHome = process.env[homeVar];
  const previousContent = process.env.CAIRN_CONTENT_DIR;
  const previousFetch = globalThis.fetch;
  const program = join(home, 'Cairn 程序');
  const sites = [join(home, '站点 A'), join(home, '站点 B')];
  const connections = sites.map((_, index) => ({ ...connection, port: connection.port + index, token: String(index).repeat(64) }));
  const paths = sites.map(site => join(site, '.cairn', 'studio-session.json'));
  let dispatch!: (request: Request) => Promise<Response>;
  let tool!: { execute(args: unknown, context: unknown): Promise<unknown> };
  try {
    process.env[homeVar] = home;
    delete process.env.CAIRN_CONTENT_DIR;
    mkdirSync(join(program, 'studio'), { recursive: true });
    writeFileSync(join(program, 'studio', 'start.ts'), '');
    for (const [index, site] of sites.entries()) {
      mkdirSync(join(site, '.cairn'), { recursive: true });
      writeFileSync(join(site, 'site.json'), JSON.stringify({ name: `站点 ${index}` }));
      writeFileSync(paths[index], index === 0 ? '{' : JSON.stringify(connections[index]));
    }
    const select = (index: number) => writeFileSync(join(program, '.env'), `CAIRN_CONTENT_DIR="${sites[index]}"\n`);
    select(0);
    const writes: number[] = [];
    globalThis.fetch = async (input, init) => {
      const endpoint = new URL(String(input));
      const index = connections.findIndex(item => item.port === Number(endpoint.port));
      assert.equal(new Headers(init?.headers).get('authorization'), `Bearer ${connections[index].token}`);
      if (endpoint.pathname === '/api/connection') return Response.json({ id: siteIdOf(sites[index]) });
      if (endpoint.pathname === '/api/end-session') return Response.json({ ended: true });
      assert.equal(`${init?.method} ${endpoint.pathname}`, 'PUT /api/preferences');
      writes.push(index);
      return Response.json({});
    };
    apply({
      tools: { register: (value: typeof tool) => { tool = value; return () => {}; } },
      on() {}, effect() {},
      inject: (_deps: string[], register: (scope: object) => void) => register({
        effect: (setup: () => void) => setup(),
        connection: { fetch: { register: (value: { fetch: typeof dispatch }) => { dispatch = value.fetch; } } },
      }),
    }, { programDirectory: program });
    const request = (action: string) => dispatch(new Request('http://127.0.0.1/api/cairn', { method: 'POST', body: JSON.stringify({ action }) }));
    const warming = request('warm');
    await delay(30);
    writeFileSync(paths[0], JSON.stringify(connections[0]));
    assert.deepEqual(await (await warming).json(), { warmed: true, generation: 0 });
    const write = () => tool.execute({ action: 'preferences', args: { subaction: 'save', raw: '## 翻译' } }, { agent: { session: { id: 'chat-session' } } });
    await write();
    select(1);
    const discovered = await request('discover');
    assert(discovered.ok, await discovered.clone().text());
    const discovery = await discovered.json();
    assert.equal(discovery.contentDirectory, sites[1]);
    assert.equal(discovery.generation, 1);
    await write();
    assert.deepEqual(writes, [0, 1]);
  } finally {
    if (previousHome === undefined) delete process.env[homeVar];
    else process.env[homeVar] = previousHome;
    if (previousContent === undefined) delete process.env.CAIRN_CONTENT_DIR;
    else process.env.CAIRN_CONTENT_DIR = previousContent;
    globalThis.fetch = previousFetch;
    rmSync(home, { recursive: true, force: true });
  }
});

test('failed warm is retried by the first open and an existing Studio is never shut down', async () => {
  let attempts = 0;
  const paths: string[] = [];
  const studio = new LocalStudio({ idleShutdownMs: 10,
    find: async () => { if (++attempts === 1) throw new Error('offline'); return connection; },
    start: async () => assert.fail('already running'),
    call: async (_, request) => { paths.push(request.path); } });
  await assert.rejects(studio.warm(), /offline/);
  await studio.call('a', { method: 'POST', path: '/open-sidebar' });
  await studio.end('a');
  await studio.warm();
  await delay(30);
  await studio.dispose();
  assert.equal(attempts, 2);
  assert.deepEqual(paths, ['/open-sidebar', '/end-session']);
});

test('closing cancels the merged open and serializes reopening the same session', async () => {
  const entered = Promise.withResolvers<void>();
  const requests: string[] = [];
  const studio = new LocalStudio({ find: async () => connection, start: async () => assert.fail('already running'),
    call: async (_, request, signal) => {
      requests.push(request.path);
      if (requests.length !== 1) return;
      entered.resolve();
      await delay(10_000, undefined, { signal });
    } });
  const request = { method: 'POST', path: '/open-sidebar' } as const;
  const cancelled = assert.rejects(studio.call('a', request), { name: 'AbortError' });
  await entered.promise;
  const closing = studio.end('a');
  const reopened = studio.call('a', request);
  await Promise.all([cancelled, closing, reopened]);
  assert.deepEqual(requests, ['/open-sidebar', '/end-session', '/open-sidebar']);
  await studio.dispose();
});

test('checks a warm binding before writes and switches to the currently registered instance', async () => {
  const next = { ...connection, pid: 456, token: 'replacement' };
  let registered = connection;
  const written: Connection[] = [];
  const studio = new LocalStudio({ find: async () => registered, start: async () => assert.fail('already running'),
    isCurrent: async candidate => candidate === registered,
    call: async (candidate, request) => { if (request.method === 'PUT') written.push(candidate); } });
  await studio.warm();
  registered = next;
  await studio.call('a', { method: 'PUT', path: '/entities/articles/example' });
  assert.deepEqual(written, [next]);
  await studio.dispose();
});

test('reuses Studio and releases only the plugin sessions', async () => {
  const requests: unknown[] = [];
  const studio = new LocalStudio({ find: async () => connection, start: async () => assert.fail('already running'),
    call: async (_, request) => { requests.push(request); } });
  await studio.call('session-a', { method: 'GET', path: '/selection?session=session-a' });
  await studio.dispose();
  assert.deepEqual(requests, [{ method: 'GET', path: '/selection?session=session-a' }, { method: 'POST', path: '/end-session', body: { session: 'session-a' } }]);
});

test('concurrent callers share one startup and close their own process on disposal', async () => {
  let starts = 0;
  const requests: unknown[] = [];
  const studio = new LocalStudio({ find: async () => undefined, start: async () => { starts++; return connection; },
    call: async (_, request) => { requests.push(request); return { shutdown: true }; } });
  await Promise.all([studio.call('a', { method: 'POST', path: '/preview', body: { session: 'a' } }), studio.call('b', { method: 'GET', path: '/status' })]);
  await studio.end('a');
  assert.equal(starts, 1);
  await studio.dispose();
  assert.deepEqual(requests.slice(2), [{ method: 'POST', path: '/end-session', body: { session: 'a' } }, { method: 'POST', path: '/end-session', body: { session: 'b' } }, { method: 'POST', path: '/shutdown' }]);
});

test('disposal continues to shutdown after an end-session timeout', async () => {
  const calls: string[] = [];
  const studio = new LocalStudio({ find: async () => undefined, start: async () => connection,
    call: async (_, request) => {
      calls.push(request.path);
      if (request.path !== '/status') throw new DOMException('Timed out', 'TimeoutError');
    } });
  await studio.call('session-a', { method: 'GET', path: '/status' });
  await studio.dispose();
  assert.deepEqual(calls, ['/status', '/end-session', '/shutdown']);
});

test('ending a session during its first preview waits for the call and keeps Studio warm', async () => {
  const start = Promise.withResolvers<Connection>();
  const opening = Promise.withResolvers<void>();
  const requests: string[] = [];
  const studio = new LocalStudio({
    find: async () => undefined,
    start: () => { opening.resolve(); return start.promise; },
    call: async (_, request) => { requests.push(String(request.path.slice(1))); return { shutdown: true }; },
  });
  const preview = studio.call('a', { method: 'POST', path: '/preview', body: { session: 'a' } });
  await opening.promise;
  const end = studio.end('a');
  start.resolve(connection);
  await Promise.all([preview, end]);
  assert.deepEqual(requests, ['preview', 'end-session']);
  await studio.dispose();
  assert.deepEqual(requests, ['preview', 'end-session', 'shutdown']);
});

test('reopening during the idle grace period reuses Studio and cancels shutdown', async () => {
  let starts = 0;
  const requests: string[] = [];
  const studio = new LocalStudio({
    idleShutdownMs: 50,
    find: async () => undefined,
    start: async () => { starts++; return connection; },
    call: async (_, request) => { requests.push(request.path); return { shutdown: true }; },
  });
  await studio.call('a', { method: 'POST', path: '/preview', body: { session: 'a' } });
  await studio.end('a');
  assert.deepEqual(requests, ['/preview', '/end-session']);
  await studio.call('b', { method: 'GET', path: '/status' });
  await delay(75);
  assert.equal(starts, 1);
  assert.deepEqual(requests, ['/preview', '/end-session', '/status']);
  await studio.dispose();
});

test('Studio shuts down after the last session exceeds the idle grace period', async () => {
  let starts = 0;
  const requests: string[] = [];
  const studio = new LocalStudio({
    idleShutdownMs: 50,
    find: async () => undefined,
    start: async () => { starts++; return connection; },
    call: async (_, request) => { requests.push(request.path); return { shutdown: true }; },
  });
  await studio.call('a', { method: 'GET', path: '/status' });
  await studio.end('a');
  assert.deepEqual(requests, ['/status', '/end-session']);
  await delay(75);
  assert.deepEqual(requests, ['/status', '/end-session', '/shutdown']);
  await studio.call('b', { method: 'GET', path: '/status' });
  assert.equal(starts, 2);
  await studio.dispose();
});

test('disposing an idle Studio shuts it down immediately and cancels the timer', async () => {
  const requests: string[] = [];
  const studio = new LocalStudio({
    idleShutdownMs: 50,
    find: async () => undefined,
    start: async () => connection,
    call: async (_, request) => { requests.push(request.path); return { shutdown: true }; },
  });
  await studio.call('a', { method: 'GET', path: '/status' });
  await studio.end('a');
  assert.deepEqual(requests, ['/status', '/end-session']);
  await studio.dispose();
  assert.deepEqual(requests, ['/status', '/end-session', '/shutdown']);
  await delay(75);
  assert.deepEqual(requests, ['/status', '/end-session', '/shutdown']);
});

test('Studio keeps ownership when an open browser window prevents idle shutdown', async () => {
  let started = false;
  let allowShutdown = false;
  const requests: string[] = [];
  const studio = new LocalStudio({
    idleShutdownMs: 50,
    find: async () => started ? connection : undefined,
    start: async () => { started = true; return connection; },
    call: async (_, request) => { requests.push(request.path); return { shutdown: allowShutdown }; },
  });
  await studio.call('a', { method: 'GET', path: '/status' });
  await studio.end('a');
  await delay(75);
  assert.deepEqual(requests, ['/status', '/end-session', '/shutdown']);
  await studio.call('b', { method: 'GET', path: '/status' });
  allowShutdown = true;
  await studio.dispose();
  assert.deepEqual(requests, ['/status', '/end-session', '/shutdown', '/status', '/end-session', '/shutdown']);
});

test('preview stop reports shared use and keeps Studio warm until disposal', async () => {
  let shared = true;
  const requests: string[] = [];
  const studio = new LocalStudio({
    find: async () => undefined,
    start: async () => ({ ...connection, owner: 'plugin' }),
    call: async (_, request) => {
      requests.push(request.path);
      if (request.method === 'DELETE') return shared ? { stopped: false, message: '其他会话仍在使用预览' } : { stopped: true };
      if (request.path === '/shutdown') throw new TypeError('connection lost');
      return {};
    },
  });
  assert.deepEqual(await studio.end('a', true), { stopped: false, message: '当前会话没有打开预览' });
  await studio.call('a', { method: 'POST', path: '/preview', body: { session: 'a' } });
  await studio.call('b', { method: 'POST', path: '/preview', body: { session: 'b' } });
  assert.deepEqual(await studio.end('a', true), { stopped: false, message: '其他会话仍在使用预览' });
  assert.deepEqual(requests, ['/preview', '/preview', '/preview']);
  shared = false;
  assert.deepEqual(await studio.end('b', true), { stopped: true });
  assert.deepEqual(requests.slice(3), ['/preview']);
  await studio.dispose();
  assert.deepEqual(requests.slice(3), ['/preview', '/shutdown']);
});

for (const stopPreview of [true, false]) {
  const path = stopPreview ? '/preview' : '/end-session';
  const method = stopPreview ? 'DELETE' : 'POST';
  test(`${method} ${path} can be retried after a failed close`, async () => {
    let attempts = 0;
    const studio = new LocalStudio({
      find: async () => connection, start: async () => assert.fail('already running'),
      call: async (_, request) => {
        if (request.method === method && request.path === path && ++attempts === 1) throw new TypeError('connection lost');
        return stopPreview ? { stopped: true } : { closed: true };
      },
    });
    await studio.call('a', { method: 'POST', path: '/preview', body: { session: 'a' } });
    await assert.rejects(studio.end('a', stopPreview), /connection lost/);
    assert.deepEqual(await studio.end('a', stopPreview), stopPreview ? { stopped: true } : { ended: true });
    assert.equal(attempts, 2);
  });
}

test('a rejected binding is rechecked against the configured site during the first safe call', async () => {
  const next = { ...connection, token: 'rotated' };
  let configured = connection;
  const requests: string[] = [];
  const studio = new LocalStudio({
    find: async () => configured, start: async () => assert.fail('already running'),
    call: async (active, request) => {
      if (active !== configured) throw new ConnectionRejected('site switched');
      requests.push(`${active.token}:${request.path.slice(1)}`);
    },
  });
  await studio.call('a', { method: 'GET', path: '/status' });
  configured = next;
  await studio.call('a', { method: 'GET', path: '/target' });
  await studio.dispose();
  assert.deepEqual(requests, ['local:status', 'rotated:target', 'rotated:end-session']);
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
      buildStudioSwitchUrl('http://127.0.0.1:4322/', { route: 'writing/hello-world', locale: 'en', scrollY: 420 }, { route: 'writing/other', target: { kind: 'articles', id: 'a1' } }),
      'http://127.0.0.1:4322/?siteRoute=writing%2Fhello-world&locale=en&scrollY=420#articles/hello-world',
    );
    assert.equal(
      buildStudioSwitchUrl('http://127.0.0.1:4322/', { route: '', locale: 'en' }, { route: '', target: { kind: 'now', id: 'book', locale: 'zh' } }),
      'http://127.0.0.1:4322/?siteRoute=&locale=en&selection=%7B%22kind%22%3A%22now%22%2C%22id%22%3A%22book%22%2C%22locale%22%3A%22zh%22%7D#home',
    );

    const calls: string[] = [];
    const owned = { pid: 999, port: 4322, token: 'owned', owner: 'plugin' };
    const pluginStudio = new LocalStudio({
      find: async () => undefined,
      start: async () => owned,
      call: async (_conn, req) => { calls.push(String(req.path.slice(1))); return { shutdown: true }; },
    });
    await pluginStudio.call('sess-1', { method: 'GET', path: '/status' });
    await pluginStudio.end('sess-1');
    assert.deepEqual(calls, ['status', 'end-session']);
    await pluginStudio.dispose();
    assert.deepEqual(calls, ['status', 'end-session', 'shutdown']);

    const switchCalls: string[] = [];
    const switchStudio = new LocalStudio({
      find: async () => undefined,
      start: async () => owned,
      call: async (_conn, req) => { switchCalls.push(String(req.path.slice(1))); return { shutdown: true }; },
    });
    await switchStudio.call('sess-old', { method: 'POST', path: '/preview', body: { session: 'sess-old' } });
    await switchStudio.reset();
    assert.deepEqual(switchCalls, ['preview', 'end-session', 'shutdown']);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

test('client mounts the header and right pane and opens once per foreground session or on preview', async () => {
  const { wrappedClientCode } = await import('../build.ts');
  let registered: { id: string; factory: (require: (name: string) => unknown) => Record<string, unknown> } | undefined;
  const events = new Map<string, { sessionId: string; action: string; seq: number; previewSeq: number }>();
  let poll: (() => Promise<void>) | undefined;
  let visibility: (() => void) | undefined;
  let requests = 0;
  const document = {
    baseURI: 'http://127.0.0.1/', hidden: false, createElement: () => ({ remove() {} }), head: { append() {} },
    addEventListener: (name: string, callback: () => void) => { if (name === 'visibilitychange') visibility = callback; },
    removeEventListener: () => { visibility = undefined; },
  };
  const stored = new Map<string, string>();
  const sandbox = {
    window: {
      __ModuleLoader__: {
        load(entry: typeof registered) { registered = entry; },
      },
    },
    globalThis: {} as Record<string, unknown>,
    document,
    setTimeout, clearTimeout,
    setInterval: (callback: () => Promise<void>) => { poll = callback; return 1; },
    clearInterval: () => { poll = undefined; },
    AbortController, AbortSignal,
    fetch: async (url: string, init: RequestInit) => {
      assert.equal(url, 'http://127.0.0.1/api/cairn');
      const body = JSON.parse(String(init.body));
      if (body.action === 'warm') return Response.json({ warmed: true });
      assert.equal(body.action, 'tool-event');
      assert(init.signal instanceof AbortSignal);
      requests++;
      return Response.json({ event: events.get(body.sessionId) ?? null });
    },
    sessionStorage: {
      getItem: (key: string) => stored.get(key) ?? null,
      setItem: (key: string, value: string) => stored.set(key, value),
    },
    URL,
  };
  type Element = { type: unknown; props: Record<string, unknown> };
  const jsx = (type: unknown, props: Element['props']): Element => ({ type, props });
  const seed = {
    react: { useCallback: (fn: unknown) => fn, useEffect: () => {}, useRef: (v: unknown) => ({ current: v }), useState: (v: unknown) => [v, () => {}] },
    'react/jsx-runtime': { jsx, jsxs: jsx, Fragment: Symbol('Fragment') },
    '@deepseek-ai/dsh-client-ui-primitives': { Button: () => null, Input: () => null, Modal: () => null, Tag: () => null, Tooltip: () => null },
  };
  const loadClient = () => {
    const page = { ...sandbox };
    page.globalThis = page;
    vm.runInNewContext(wrappedClientCode, page);
    assert.equal(registered?.id, 'cairn-dsh-plugin');
    const exportsObj = registered!.factory(name => {
      if (!(name in seed)) throw new Error(`disallowed module: ${name}`);
      return seed[name as keyof typeof seed];
    });
    assert.equal(typeof exportsObj.apply, 'function');
    return exportsObj.apply as (ctx: unknown) => void;
  };

  const registeredSlots: string[] = [];
  const registeredTabs: string[] = [];
  const registeredShortcuts: Array<{ id: string; defaults: Record<string, { code: string; modifiers: string[] }> }> = [];
  const cleanups: (() => void)[] = [];
  const openedTabs: string[] = [];
  let mounted = true;
  let mountListener: (() => void) | undefined;
  let openFromHeader: (() => void) | undefined;
  let foreground = 'chat-session';
  const mockCtx = {
    effect: (fn: () => void | (() => void)) => { const cleanup = fn(); if (cleanup) cleanups.push(cleanup); },
    inject: (_deps: string[], cb: (scope: unknown) => void) => cb(mockCtx),
    get: (name: string) => ({
      uiSession: { adapter: { current: { getSnapshot: () => ({ key: foreground }) } } },
      sidebarRight: mockCtx.sidebarRight,
    })[name],
    slots: {
      inject: (_name: string, fn: () => () => void) => fn(),
      register: (opts: { name: string; inject?: (sessionId: string) => { sessionId?: string; open?(): void } }, component: (props: { open(): void }) => Element) => {
        registeredSlots.push(opts.name);
        if (opts.name === 'sidebar.right.pane.tab') assert.equal(opts.inject?.('chat-session').sessionId, 'chat-session');
        if (opts.name === 'conversation.session.header.utilities') {
          openFromHeader = opts.inject?.('chat-session').open;
          const tooltip = component({ open() {} });
          assert.equal(tooltip.type, seed['@deepseek-ai/dsh-client-ui-primitives'].Tooltip);
          assert.equal(tooltip.props.delayMs, 500);
          const button = tooltip.props.children as Element;
          const icon = button.props.children as Element;
          assert.equal(icon.type, 'svg');
          assert.equal(icon.props.width, '16');
          assert.equal(icon.props.height, '16');
          assert.equal(icon.props.viewBox, '0 0 16 16');
          assert.equal(icon.props.stroke, 'currentColor');
          assert.equal(icon.props.strokeWidth, '1.25');
          const paths = icon.props.children as Element[];
          assert.deepEqual(Array.from(paths, path => path.type), ['path', 'path', 'circle']);
        }
        return () => {};
      },
    },
    sidebarRight: { openTab: (kind: string) => openedTabs.push(kind), mounted: {
      getSnapshot: () => mounted ? foreground : undefined,
      subscribe: (listener: () => void) => { mountListener = listener; return () => { mountListener = undefined; }; },
    } },
    sidebarRightTabs: {
      get: () => ({ id: 'cairn' }),
      register: (def: { kind: string }) => { registeredTabs.push(def.kind); return () => {}; },
    },
    shortcuts: {
      register: (cmd: { id: string; defaults: Record<string, { code: string; modifiers: string[] }> }) => { registeredShortcuts.push(cmd); return () => {}; },
    },
  };
  loadClient()(mockCtx);
  assert(registeredSlots.includes('conversation.session.header.utilities'));
  assert(registeredSlots.includes('sidebar.right.pane.tab'));
  assert(!registeredSlots.includes('sidebar.panellist'));
  assert(!registeredSlots.includes('main'));
  assert(registeredSlots.includes('plugins.bundle.config'));
  assert(registeredSlots.includes('plugins.row.config'));
  assert(!registeredSlots.includes('plugins.bundle.activation'));
  assert.deepEqual(registeredTabs, ['cairn']);
  assert.deepEqual(registeredShortcuts.map(c => c.id), ['cairn.open']);
  mounted = false;
  openFromHeader!();
  assert.deepEqual(openedTabs, []);
  assert(mountListener);
  mounted = true;
  mountListener();
  assert.deepEqual(openedTabs.splice(0), ['cairn']);
  assert.equal(mountListener, undefined);

  let seq = 0;
  await new Promise(setImmediate);
  const send = async (sessionId: string, action: string, immediate = true) => {
    events.set(sessionId, { sessionId, action, seq: ++seq,
      previewSeq: action === 'preview' ? seq : events.get(sessionId)?.previewSeq ?? 0 });
    if (immediate) await poll?.();
  };
  await send('other-session', 'preview');
  assert.deepEqual(openedTabs, []);
  await send('chat-session', 'status');
  assert.deepEqual(openedTabs, ['cairn']);
  openedTabs.pop();
  await send('chat-session', 'list');
  assert.deepEqual(openedTabs, []);
  for (const cleanup of cleanups.splice(0)) cleanup();
  assert.equal(poll, undefined);
  assert.equal(visibility, undefined);
  loadClient()(mockCtx);
  await new Promise(setImmediate);
  await send('chat-session', 'status');
  assert.deepEqual(openedTabs, []);
  await send('chat-session', 'preview', false);
  await send('chat-session', 'status');
  assert.deepEqual(openedTabs, ['cairn']);
  await poll?.();
  assert.deepEqual(openedTabs, ['cairn']);
  foreground = 'other-session';
  document.hidden = true;
  const before = requests;
  await send('other-session', 'status');
  assert.equal(requests, before);
  document.hidden = false;
  visibility?.();
  await new Promise(setImmediate);
  assert.deepEqual(openedTabs, ['cairn', 'cairn']);
  for (const cleanup of cleanups) cleanup();
  assert.equal(poll, undefined);

  const reservedCodes = new Set(['KeyC', 'KeyV', 'KeyX', 'KeyZ', 'KeyY', 'KeyQ', 'KeyH']);
  const linux = registeredShortcuts[0].defaults['desktop:linux'];
  assert(linux && !(linux.modifiers.includes('primary') && reservedCodes.has(linux.code)));
  for (const key of ['desktop:macos', 'desktop:windows', 'desktop:linux', 'web:macos', 'web:windows']) {
    assert(registeredShortcuts[0].defaults[key]?.code === 'KeyO');
  }
});

test('host returns the latest tool event and an invalid settings save pauses writes until corrected', async t => {
  const { apply } = await import('../src/host.ts');
  const home = mkdtempSync(join(tmpdir(), 'cairn-dsh-settings-'));
  const homeVar = process.platform === 'win32' ? 'USERPROFILE' : 'HOME';
  const previousHome = process.env[homeVar];
  process.env[homeVar] = home;
  const previousFetch = globalThis.fetch;
  const timeout = AbortSignal.timeout;
  const timeouts: number[] = [];
  t.mock.method(AbortSignal, 'timeout', (ms: number) => {
    timeouts.push(ms);
    return timeout(ms);
  });
  try {
    const program = join(home, 'Cairn');
    const site = join(home, '站点');
    mkdirSync(join(program, 'studio'), { recursive: true });
    writeFileSync(join(program, 'studio', 'start.ts'), '');
    mkdirSync(join(site, '.cairn'), { recursive: true });
    writeFileSync(join(site, 'site.json'), JSON.stringify({ name: '站点' }));
    writeFileSync(join(site, '.cairn', 'studio-session.json'), JSON.stringify({ ...connection, token: '0'.repeat(64) }));
    writePluginOverride({ contentDirectory: site }, home);
    const endpoints = new Map<string, { fetch(request: Request): Promise<Response> }>();
    let tool!: { execute(args: unknown, ctx: unknown): Promise<unknown> };
    const calls: string[] = [];
    const revision = 'd'.repeat(64);
    globalThis.fetch = async (url, init) => {
      const path = new URL(String(url)).pathname;
      assert.equal(new Headers(init?.headers).get('authorization'), `Bearer ${'0'.repeat(64)}`);
      assert(init?.signal instanceof AbortSignal);
      calls.push(`${init?.method} ${path}`);
      if (path === '/api/connection') return Response.json({ id: siteIdOf(site), name: '站点' });
      if (path === '/api/preview' && init?.method === 'DELETE') return Response.json({ stopped: true });
      if (path === '/api/obsidian/scan') return Response.json({ id: 'scan', rows: JSON.parse(init?.body as string).paths.map((path: string) => ({ path, revision })) });
      if (path === '/api/obsidian/apply') {
        const body = JSON.parse(init?.body as string);
        assert.equal(body.id, 'scan');
        assert.equal(body.rows[0].revision, revision);
        return Response.json([{ path: '旅行.md', id: 'trip' }]);
      }
      return Response.json({});
    };
    apply({
      tools: { register: (value: typeof tool) => { tool = value; return () => {}; } },
      on() {}, effect() {},
      inject: (_deps: string[], register: (scope: object) => void) => register({
        effect: (setup: () => void) => setup(),
        connection: { fetch: { register: (value: { path: string; fetch(request: Request): Promise<Response> }) => { endpoints.set(value.path, value); } } },
      }),
    }, { programDirectory: program });
    const request = (action: string, data = {}) => endpoints.get('/api/cairn')!.fetch(new Request('http://127.0.0.1/api/cairn', {
      method: 'POST', body: JSON.stringify({ action, sessionId: 'chat-session', ...data }),
    }));
    assert.equal((await request('preview')).status, 200);
    const exec = { agent: { session: { id: 'chat-session' } } };
    assert(!endpoints.has('/api/cairn/events'));
    assert.deepEqual(await (await request('tool-event')).json(), { event: null });
    assert.equal(await tool.execute({ action: 'preview', args: { stop: true } }, exec), '{"stopped":true}');
    assert.equal((await request('save-setup', { contentDirectory: join(home, 'typo') })).status, 400);
    assert.deepEqual(readPluginOverride(home), { contentDirectory: site });
    const rule = { subaction: 'save', raw: '## 翻译\n- 保留小标题\n' };
    await assert.rejects(tool.execute({ action: 'preferences', args: rule }, exec), /修正并保存/);
    assert.deepEqual(await (await request('tool-event')).json(), { event: { sessionId: 'chat-session', action: 'preferences', seq: 1, previewSeq: 0 } });
    assert.deepEqual(await (await request('tool-event', { sessionId: 'other-session' })).json(), { event: null });
    await tool.execute({ action: 'preferences' }, exec);
    assert.equal((await request('save-setup', { contentDirectory: site })).status, 200);
    await tool.execute({ action: 'preferences', args: rule }, exec);
    assert.deepEqual(calls, ['GET /api/connection', 'POST /api/preview', 'DELETE /api/preview', 'GET /api/preferences', 'PUT /api/preferences']);
    assert.deepEqual(timeouts, [4000, 120_000, 4000, 4000, 4000]);
    await tool.execute({ action: 'preview' }, exec);
    await tool.execute({ action: 'status' }, exec);
    assert.deepEqual(await (await request('tool-event')).json(), { event: { sessionId: 'chat-session', action: 'status', seq: 5, previewSeq: 4 } });
    const rows = [{ path: '旅行.md', category: 'essay' }];
    for (const flag of [{}, { apply: false }, { apply: 'true' }]) {
      const scan = JSON.parse(await tool.execute({ action: 'import-notes', args: { rows, ...flag } }, exec) as string);
      assert.deepEqual(scan.rows, [{ path: '旅行.md', revision }]);
      assert.equal(scan.applied, false);
      assert.match(scan.message, /未执行导入.*apply: true/);
    }
    assert(!calls.includes('POST /api/obsidian/apply'));
    const report = await tool.execute({ action: 'import-notes', args: { rows: rows.map(row => ({ ...row, revision })), apply: true } }, exec);
    assert.deepEqual(JSON.parse(report as string), [{ path: '旅行.md', id: 'trip' }]);
    assert.deepEqual(calls.slice(-2), ['POST /api/obsidian/scan', 'POST /api/obsidian/apply']);
    assert.equal(timeouts.at(-1), 600_000);
    await tool.execute({ action: 'import-media', args: { path: 'video.mp4' } }, exec);
    assert.equal(timeouts.at(-1), 600_000);
    await tool.execute({ action: 'import-media', args: { paths: ['video.mp4'] } }, exec);
    assert.equal(timeouts.at(-1), 600_000);
    globalThis.fetch = async () => { throw new DOMException('Timed out', 'TimeoutError'); };
    await assert.rejects(tool.execute({ action: 'import-media', args: { path: 'video.mp4' } }, exec), /结果待确认/);
  } finally {
    if (previousHome === undefined) delete process.env[homeVar];
    else process.env[homeVar] = previousHome;
    globalThis.fetch = previousFetch;
    rmSync(home, { recursive: true, force: true });
  }
});

test('host routes Agent operations and keeps directory import read-only without apply true', async () => {
  const { apply } = await import('../src/host.ts');
  const temp = realpathSync(mkdtempSync(join(tmpdir(), 'cairn-dsh-agent-')));
  const previousFetch = globalThis.fetch;
  try {
    const site = join(temp, '本地 站点');
    const source = join(temp, '旧稿 目录');
    mkdirSync(join(temp, 'studio'), { recursive: true });
    mkdirSync(join(site, '.cairn'), { recursive: true });
    writeFileSync(join(site, 'site.json'), JSON.stringify({ name: '站点' }));
    writeFileSync(join(site, '.cairn', 'studio-session.json'), JSON.stringify({ ...connection, token: '0'.repeat(64) }));
    writeFileSync(join(temp, 'studio', 'start.ts'), `
      import { readFileSync } from 'node:fs';
      const args = process.argv.slice(2);
      console.log(JSON.stringify(args[0] === 'describe' ? args.includes('--all') ? { all: true } : { topic: args[1] }
        : { source: args.find(arg => arg.startsWith('--source=')), directory: args[args.indexOf('--dir') + 1],
          applied: args.includes('--apply'), input: JSON.parse(readFileSync(0, 'utf8')) }));
    `);
    const calls: { path: string; body: unknown }[] = [];
    globalThis.fetch = async (url, init) => {
      const path = new URL(String(url)).pathname;
      if (path === '/api/connection') return Response.json({ id: siteIdOf(site), name: '站点' });
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
      calls.push({ path, body });
      return Response.json({ ok: true });
    };
    let tool!: { execute(args: unknown, context: unknown): Promise<string> };
    apply({ tools: { register(value: typeof tool) { tool = value; return () => {}; } }, on() {}, effect() {}, inject() {} },
      { programDirectory: temp, contentDirectory: site, node: process.execPath });
    const run = async (action: string, args?: unknown) =>
      JSON.parse(await tool.execute({ action, ...(args !== undefined && { args }) }, { agent: { session: { id: 'local' } } }));
    assert.deepEqual(await run('describe', { topic: 'games' }), { topic: 'games' });
    assert.deepEqual(await run('describe', { all: true }), { all: true });
    const paths = ['选稿.md'];
    for (const apply of [undefined, false, 'true', true]) {
      assert.deepEqual(await run('import', { source, paths, ...(apply !== undefined && { apply }) }), {
        source: `--source=${source}`, directory: site, applied: apply === true, input: { paths },
      });
    }
    const rows = [{ path: paths[0], revision: 'd'.repeat(64) }];
    assert.deepEqual((await run('import', { source, rows, apply: true })).input, { rows });
    await assert.rejects(run('import', { source, apply: true }), /指定要导入的稿件/);
    const text = { zh: '近况', en: 'Now' };
    const siteUpdate = { changes: { description: { zh: '**介绍**' } }, baseRevision: 'a'.repeat(64) };
    const add = [{ id: 'peak', title: { en: 'PEAK' }, year: 2026, note: {} }];
    const update = [{ id: 'peak', changes: { featured: true } }];
    await run('validate');
    await run('now-add', { id: 'new', text });
    await run('site-update', siteUpdate);
    await run('games-add', { rows: add });
    await run('games-update', { rows: update });
    await run('import-media', { paths: ['封面.png'] });
    await run('publish-plan');
    await run('publish-plan', { full: true, worker: 'cairn', accountId: 'a'.repeat(32) });
    assert.deepEqual(calls, [
      { path: '/api/validate', body: undefined }, { path: '/api/now/add', body: { id: 'new', text } },
      { path: '/api/site/update', body: siteUpdate },
      { path: '/api/games/add', body: add }, { path: '/api/games/update', body: update },
      { path: '/api/media/import-batch', body: ['封面.png'] },
      { path: '/api/publish/plan', body: { full: false } },
      { path: '/api/publish/plan', body: { full: true, worker: 'cairn', accountId: 'a'.repeat(32) } },
    ]);
  } finally {
    globalThis.fetch = previousFetch;
    rmSync(temp, { recursive: true, force: true });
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
  const actions = ['status', 'describe', 'validate', 'list', 'get', 'read', 'save', 'rename', 'delete', 'reorder', 'now-add', 'site-update',
    'games-add', 'games-update', 'import-media', 'import', 'import-notes', 'publish-plan', 'preview', 'selection', 'preferences'];
  assert.deepEqual(tool.parameters.properties.action.enum, actions);
  for (const action of actions) assert(tool.description.includes(`"action":"${action}","args":`));
  await assert.rejects(tool.execute({ action: 'preferences', args: { subaction: 'save' } }, { agent: { session: { id: 'fixture' } } }), /args\.raw/);
  await assert.rejects(tool.execute({ action: 'preferences', args: { subaction: 'unknown' } },
    { agent: { session: { id: 'fixture' } } }), /args\.subaction/);
  const context = { agent: { session: { id: 'fixture' } } };
  await assert.rejects(tool.execute({ action: 'list', args: { kind: 'unknown' } }, context), /articles、gallery、games、notes、media/);
  await assert.rejects(tool.execute({ action: 'get', args: { kind: 'unknown', id: 'index' } }, context), /media、now、site、about、projects、appearance/);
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
      if (request.method === 'PUT') { writes++; throw new ConnectionRejected('lost'); }
      if (request.path === '/target' && active === connection) return new Promise(resolve => { finish = resolve; signalRead(); });
      return active.port;
    },
  });
  await assert.rejects(studio.call('a', { method: 'PUT', path: '/preferences' }), /结果未知/);
  assert.equal(writes, 1);
  const read = studio.call('a', { method: 'GET', path: '/target' });
  await started;
  current = { ...connection, port: 6543 };
  await studio.reset();
  finish('old content');
  await assert.rejects(read, /配置已改变/);
  assert.equal(await studio.call('a', { method: 'GET', path: '/target' }), 6543);
  await studio.dispose();
});
