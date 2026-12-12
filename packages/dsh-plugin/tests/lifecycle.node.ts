import assert from 'node:assert/strict';
import { test } from 'node:test';
import { LocalStudio } from '../src/lifecycle.ts';
import { openCairn } from '../src/client.ts';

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
