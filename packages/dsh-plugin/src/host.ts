import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { defineTool } from '@deepseek-ai/dsh-tools';
import { ConnectionRejected, disconnected, LocalStudio } from './lifecycle.ts';
import type { Connection } from './lifecycle.ts';

export const inject = ['tools'];
export const name = 'cairn';
type Context = { tools: { register(tool: unknown): () => void }; effect(setup: () => () => unknown): void;
  on(event: 'session/disposed', listener: (session: { id: string }) => void): void };
type Configuration = { programDirectory?: string; contentDirectory?: string; node?: string };
const sessionKey = (id: string) => createHash('sha256').update(id).digest('hex');

export function apply(ctx: Context, config: Configuration = {}) {
  const { programDirectory = process.env.CAIRN_PROGRAM_DIR ?? '', contentDirectory = process.env.CAIRN_CONTENT_DIR ?? '', node = 'node' } = config;
  const expectedSite = createHash('sha256').update(resolve(contentDirectory.trim())).digest('hex');
  function location() {
    const entry = join(programDirectory, 'studio', 'start.ts');
    if (!isAbsolute(programDirectory) || !isAbsolute(contentDirectory) || !existsSync(entry) || !existsSync(join(contentDirectory, 'site.json'))) {
      throw new Error('请先按 Cairn 仓库指南安装并建站，再填写程序目录和站点目录。');
    }
    return entry;
  }
  function readConnection(): Connection | undefined {
    const path = join(contentDirectory, '.cairn', 'studio-session.json');
    if (!existsSync(path)) return;
    const connection = JSON.parse(readFileSync(path, 'utf8'));
    if (Number.isInteger(connection.port) && connection.port > 0 && connection.port <= 65535 && /^[a-f\d]{64}$/.test(connection.token)) return connection;
  }
  const call = async (connection: Connection, command: Record<string, unknown>) => {
    const reply = await fetch(`http://127.0.0.1:${connection.port}/local/cairn`, { method: 'POST',
      headers: { Authorization: `Bearer ${connection.token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(command) });
    const result = await reply.json();
    if (reply.status === 403) throw new ConnectionRejected(result.message);
    if (!reply.ok) throw new Error(result.message);
    return result;
  };
  async function checkSite(connection: Connection) {
    if ((await call(connection, { action: 'status' })).id !== expectedSite) {
      throw new ConnectionRejected('工作台连接指向其他站点，请检查插件配置的站点目录。');
    }
    return connection;
  }
  const studio = new LocalStudio({
    call,
    async find() {
      location();
      const connection = readConnection();
      if (connection) {
        try { return await checkSite(connection); }
        catch (error) { if (!disconnected(error)) throw error; }
      }
    },
    async start() {
      const child = spawn(node, [location(), 'serve', '--dir', contentDirectory], {
        windowsHide: true, stdio: 'ignore', env: { ...process.env, CAIRN_SERVICE_OWNER: 'plugin' },
      });
      let failure: Error | undefined;
      child.on('error', error => { failure = error; });
      for (let i = 0; i < 100 && !failure && child.exitCode === null; i++) {
        const connection = readConnection();
        if (connection && connection.pid === child.pid) {
          try { await checkSite(connection); child.unref(); return connection; }
          catch (error) { child.kill(); throw error; }
        }
        await delay(100);
      }
      if (child.pid && child.exitCode === null) child.kill();
      throw failure ?? new Error('Cairn 未能启动，请先运行仓库的 doctor。');
    },
  });
  const descriptions = {
    preview: '打开指定站点的本机编辑预览，将返回的地址交还给作者。',
    selection: '读取作者明确分享的页面选区及字段版本。',
    status: '读取站点摘要。',
    read: '读取指定语义字段及版本，参数 target 包含 kind、field、locale，以及文章的 id。',
    propose: '为指定字段创建差异。每项须提供 target、baseRevision 和 value。',
    apply: '采纳已交办的本地提案。可通过 indexes 指定差异序号。',
    undo: '撤销一次本地操作。',
  };
  const unregister = ctx.tools.register(defineTool({
    name: 'cairn_site', description: Object.entries(descriptions).map(([key, text]) => `${key} ${text}`).join('\n'),
    parameters: { action: { type: 'string', enum: Object.keys(descriptions), required: true }, args: { type: 'json' } },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    async execute(args, exec) {
      const session = exec.agent?.session.id;
      if (!session) throw new Error('请在本机会话打开 Cairn。');
      const key = sessionKey(session);
      const data = (args.args ?? {}) as { id?: string; target?: unknown; changes?: unknown; indexes?: unknown; replace?: string; proposal?: string };
      const action = args.action as keyof typeof descriptions;
      const command = action === 'propose' ? { action, input: { session: key, changes: data.changes, replace: data.replace } }
        : action === 'read' ? { action, target: data.target }
        : action === 'apply' ? { action, id: data.id, indexes: data.indexes, session: key }
        : action === 'undo' ? { action, id: data.id }
        : action === 'preview' ? { action, session: key, proposal: data.proposal }
        : action === 'selection' ? { action, session: key } : { action: 'status' };
      return JSON.stringify(await studio.call(key, command));
    },
  }));
  ctx.on('session/disposed', session => { void studio.end(sessionKey(session.id)).catch(() => {}); });
  ctx.effect(() => async () => { unregister(); await studio.dispose(); });
}
