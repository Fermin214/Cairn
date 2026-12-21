import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { cp, mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { exampleContentDirectory, repositoryRoot } from '@cairn/shared/node';

const root = await mkdtemp(join(tmpdir(), 'cairn-serve-'));
const directory = join(root, '创作 内容');
const entry = join(repositoryRoot, 'studio', 'dist', 'server', 'server', 'index.js');
const start = join(repositoryRoot, 'studio', 'start.ts');
try {
  await cp(exampleContentDirectory, directory, { recursive: true });
  await rm(entry, { force: true });
  let compiled: number | undefined;
  for (const warm of [false, true]) {
    const child = spawn(process.execPath, [start, 'serve', '--dir', directory], { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
    const exit = once(child, 'exit');
    void exit.catch(() => {});
    let stderr = '';
    child.stderr.on('data', chunk => { stderr += String(chunk); });
    try {
      const file = join(directory, '.cairn', 'studio-session.json');
      const deadline = Date.now() + 30_000;
      let session: { port: number; pid: number; token: string } | undefined;
      for (;;) {
        try { session = JSON.parse(await readFile(file, 'utf8')); break; }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
        assert(child.exitCode === null && Date.now() < deadline, stderr || 'serve 未写入会话');
        await delay(20);
      }
      assert(session && session.pid === child.pid);
      assert.match(session.token, /^[a-f\d]{64}$/);
      const address = `http://127.0.0.1:${session.port}`;
      const headers = { Authorization: `Bearer ${session.token}` };
      let previewUrl: string | undefined;
      for (;;) {
        const overview = await fetch(`${address}/api/overview`);
        assert(overview.ok);
        ({ previewUrl } = await overview.json());
        if (previewUrl) break;
        assert(child.exitCode === null && Date.now() < deadline, stderr || 'serve 未在后台启动预览');
        await delay(20);
      }
      assert(previewUrl);
      const warmed = await fetch(previewUrl);
      assert.equal(warmed.status, 200);
      assert.match(await warmed.text(), /欢迎来到 Cairn/);
      const { url } = await (await fetch(`${address}/api/open-sidebar`, { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ session: 'serve-test', skipSelection: true }) })).json();
      assert.equal(new URL(url).origin, new URL(previewUrl).origin);
      const homepage = await fetch(url);
      assert.equal(homepage.status, 200);
      assert.match(await homepage.text(), /欢迎来到 Cairn/);
      const mtime = (await stat(entry)).mtimeMs;
      if (warm) assert.equal(mtime, compiled, '热启动不得重新编译');
      else compiled = mtime;
      await fetch(`${address}/api/end-session`, { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify({ session: 'serve-test' }) });
      assert.deepEqual(await (await fetch(`${address}/api/shutdown`, { method: 'POST', headers })).json(), { shutdown: true });
      await exit;
    } finally {
      if (child.exitCode === null) child.kill();
      await exit;
    }
  }
} finally { await rm(root, { recursive: true, force: true }); }
console.log('serve --dir：冷、热产物、原子会话文件与首页均通过。');
