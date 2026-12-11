import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { createRequire } from 'node:module';
import { readdirSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { once } from 'node:events';
import { repositoryRoot } from '@cairn/shared';

const site = join(repositoryRoot, 'site');
const require = createRequire(join(site, 'package.json'));

function contentStamp(directory: string) {
  const parts: (string | number)[] = [directory];
  function visit(path: string) {
    const stat = statSync(path, { throwIfNoEntry: false });
    if (!stat) return;
    parts.push(path, stat.mtimeMs, stat.size);
    if (stat.isDirectory()) for (const name of readdirSync(path)) visit(join(path, name));
  }
  for (const name of ['site.json', 'now.json', 'articles', 'games', 'gallery', 'notes', 'pages', 'media', 'assets', '.cairn/media-staging']) {
    visit(join(directory, name));
  }
  return JSON.stringify(parts);
}

export class Preview {
  private child?: ChildProcess;
  private stamp?: string;
  private changing: Promise<unknown> = Promise.resolve();
  url?: string;

  start(contentDirectory: string) {
    return this.changing = this.changing.catch(() => {}).then(() => this.open(contentDirectory));
  }

  private async open(contentDirectory: string) {
    const stamp = contentStamp(contentDirectory);
    if (this.url && this.stamp === stamp) return this.url;
    await this.close();
    const astroPackage = require.resolve('astro/package.json');
    const astro = join(dirname(astroPackage), require(astroPackage).bin.astro);
    const child = spawn(process.execPath, [astro, 'dev', '--host', '127.0.0.1', '--port', process.env.CAIRN_PREVIEW_PORT || '4323'], {
      cwd: site, env: { ...process.env, CAIRN_CONTENT_DIR: contentDirectory, CAIRN_PREVIEW_DRAFTS: '1',
        ASTRO_DEV_BACKGROUND: '0', ASTRO_TELEMETRY_DISABLED: '1', NO_COLOR: '1' },
      stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
    });
    this.child = child;
    this.stamp = stamp;
    child.once('close', () => { if (child === this.child) { this.child = undefined; this.url = undefined; } });
    try {
      return await new Promise<string>((resolve, reject) => {
        let output = '';
        const timeout = setTimeout(() => reject(new Error('本地预览启动超时')), 30_000);
        child.once('error', reject);
        child.once('close', () => {
          clearTimeout(timeout);
          const message = output.trim();
          const detail = message.startsWith('Another astro dev server is already running.')
            ? message.split(/\r?\n\s*Location:/, 1)[0]
            : message;
          reject(new Error(detail || '本地预览已退出'));
        });
        child.stderr.on('data', chunk => { output += chunk; });
        child.stdout.on('data', chunk => {
          if (this.url) return;
          output += chunk;
          const url = output.match(/http:\/\/(?:127\.0\.0\.1|localhost):\d+\//)?.[0];
          if (url) { clearTimeout(timeout); this.url = url.replace('localhost', '127.0.0.1'); resolve(this.url); }
        });
      });
    } catch (error) { await this.close(); throw error; }
  }

  stop() {
    return this.changing = this.changing.catch(() => {}).then(() => this.close());
  }

  private async close() {
    const child = this.child;
    if (!child) return;
    child.kill();
    await once(child, 'close');
  }
}
