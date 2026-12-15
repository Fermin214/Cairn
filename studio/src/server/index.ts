import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { contentDirectory, repositoryRoot } from '@cairn/shared/node';
import open from 'open';
import { createApp } from './app.ts';

const mode = process.argv.includes('--dev');
const serve = process.argv[2] === 'serve';
const envFile = join(repositoryRoot, '.env');
if (existsSync(envFile)) process.loadEnvFile(envFile);
const port = Number(process.env.CAIRN_STUDIO_PORT ?? 4322);
const host = '127.0.0.1';
const studio = join(repositoryRoot, 'studio');
const app = await createApp({ directory: contentDirectory(), envFile, configuredDirectory: !!process.env.CAIRN_CONTENT_DIR?.trim(),
  localOwner: serve ? process.env.CAIRN_SERVICE_OWNER === 'plugin' ? 'plugin' : 'cli' : 'studio',
  clientDirectory: mode || (serve && !existsSync(join(studio, 'dist', 'client', 'index.html'))) ? undefined : join(studio, 'dist', 'client') });
await app.listen({ host, port: mode || serve ? 0 : port });
let closeClient: (() => Promise<void>) | undefined;
if (mode) {
  const { createServer } = await import('vite');
  const address = app.server.address() as { port: number };
  const vite = await createServer({ root: studio, configLoader: 'native', server: { host, port, strictPort: true,
    proxy: { '/api': { target: `http://${host}:${address.port}`, changeOrigin: false } } } });
  try { await vite.listen(); } catch (error) { await app.close(); throw error; }
  closeClient = () => vite.close();
}
const address = app.server.address() as { port: number };
const url = `http://${host}:${mode ? port : address.port}`;
if (serve) console.error(`Cairn ${url}`);
else console.log(`Cairn Studio ${url}`);
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, async () => {
    await closeClient?.();
    await app.close();
  });
}
if (!serve && !process.argv.includes('--no-open') && process.env.CAIRN_NO_OPEN !== '1') {
  open(url).catch(() => console.log(`请在浏览器打开 ${url}`));
}
