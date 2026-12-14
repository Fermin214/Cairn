import { createReadStream, readFileSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { parseArgs } from 'node:util';
import { lookup } from 'mrmime';

const { values } = parseArgs({ options: { host: { type: 'string' }, port: { type: 'string' } } });
const host = values.host || '127.0.0.1';
const port = Number(values.port ?? 4321);
const root = join(import.meta.dirname, 'dist');
const notFound = join(root, '404.html');
const redirects = join(root, '_redirects');

function entry(path: string) {
  try { return statSync(path, { throwIfNoEntry: false }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOTDIR') throw error; }
}

const server = createServer((request, response) => {
  let path: string;
  let pathname: string;
  try {
    pathname = new URL(request.url ?? '/', 'http://localhost').pathname;
    path = resolve(root, `.${decodeURIComponent(pathname)}`);
  }
  catch { response.writeHead(404).end(); return; }
  const child = relative(root, path);
  const inside = child !== '..' && !child.startsWith(`..${sep}`) && !isAbsolute(child) && !child.includes('\0');
  if (inside && entry(path)?.isDirectory()) path = join(path, 'index.html');
  const found = inside && path !== notFound && entry(path)?.isFile();
  if (inside && !found && entry(redirects)?.isFile()) {
    for (const line of readFileSync(redirects, 'utf8').split('\n')) {
      const [from, to, status] = line.trim().split(/\s+/);
      if (from === pathname && status === '301') { response.writeHead(301, { Location: to }).end(); return; }
    }
  }
  if (!found) path = notFound;
  response.writeHead(found ? 200 : 404, { 'Content-Type': lookup(path) || 'application/octet-stream' });
  if (request.method === 'HEAD' || (!found && !entry(notFound)?.isFile())) response.end();
  else createReadStream(path).pipe(response);
});
server.listen(port, host, () => console.log(`Cairn http://${host}:${port}/`));
