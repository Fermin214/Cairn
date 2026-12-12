import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import vm from 'node:vm';
import { buildStudioSwitchUrl, mapPreviewToStudioHash, openCairn } from '../src/client-helpers.ts';
import { discoverCairnSetup, readPluginOverride, writePluginOverride } from '../src/discover.ts';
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

test('opens the documented Browser tab with the same loopback selection reference', () => {
  const url = 'http://127.0.0.1:4323/#cairn-session=test-session';
  openCairn({ openTab(type, options) { assert.equal(type, 'browser'); assert.deepEqual(options, { params: { url } }); } }, url);
  assert.throws(() => openCairn({ openTab: () => assert.fail() }, 'https://example.com'), /本机预览/);
});

test('a rejected binding is rechecked against the configured site on the next call', async () => {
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
  await assert.rejects(studio.call('a', { action: 'read' }), /site switched/);
  await studio.call('a', { action: 'read' });
  await studio.dispose();
  assert.deepEqual(requests, ['local:status', 'rotated:read', 'rotated:end-session']);
});

test('supports DSH 0.2.2-rc.5 compatibility, site discovery, switch URL mapping, and idle plugin shutdown', async () => {
  const pkg = JSON.parse(readFileSync(resolve(import.meta.dirname, '..', 'package.json'), 'utf8')) as {
    engines: { dsh: string };
    exports: Record<string, string>;
    dsh: { client: { inject: string[]; platform: string } };
  };
  assert.equal(pkg.engines.dsh, '>=0.2.2-rc.5');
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

    assert.equal(mapPreviewToStudioHash('en/writing/hello-world'), 'articles/hello-world');
    assert.equal(
      buildStudioSwitchUrl('http://127.0.0.1:4322/', { route: 'writing/hello-world', locale: 'en', scrollY: 420 }),
      'http://127.0.0.1:4322/?siteRoute=writing%2Fhello-world&locale=en&scrollY=420#articles/hello-world',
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
  const registeredShortcuts: string[] = [];
  const mockCtx = {
    effect: (fn: () => void | (() => void)) => { fn(); },
    inject: (_deps: string[], cb: (scope: unknown) => void) => cb(mockCtx),
    get: () => undefined,
    slots: {
      inject: (_name: string, fn: () => () => void) => fn(),
      register: (opts: { name: string }) => { registeredSlots.push(opts.name); return () => {}; },
    },
    sidebarRight: { openTab: () => {} },
    sidebarRightTabs: {
      get: () => ({ id: 'cairn' }),
      register: (def: { kind: string }) => { registeredTabs.push(def.kind); return () => {}; },
    },
    shortcuts: {
      register: (cmd: { id: string }) => { registeredShortcuts.push(cmd.id); return () => {}; },
    },
  };
  (exportsObj.apply as (ctx: unknown) => void)(mockCtx);
  assert(registeredSlots.includes('sidebar.right.pane.tab'));
  assert(registeredSlots.includes('plugins.bundle.config'));
  assert(registeredSlots.includes('plugins.row.config'));
  assert(registeredSlots.includes('plugins.bundle.activation'));
  assert.deepEqual(registeredTabs, ['cairn']);
  assert.deepEqual(registeredShortcuts, ['cairn.open']);
});
