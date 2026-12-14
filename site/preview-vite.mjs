import { readFileSync } from 'node:fs';
import { relative, resolve, sep } from 'node:path';

function normalizeFilePath(filePath) {
  return filePath.replaceAll('\\', '/');
}

export function findModulesByFile(graph, targetPath) {
  const normalized = normalizeFilePath(targetPath);
  const direct = graph.getModulesByFile(normalized) ?? graph.getModulesByFile(targetPath);
  if (direct && direct.size > 0) return direct;
  const lower = normalized.toLowerCase();
  const matched = new Set();
  const map = graph.fileToModulesMap;
  if (map && typeof map.entries === 'function') {
    for (const [key, modules] of map.entries()) {
      if (normalizeFilePath(key).toLowerCase() === lower) {
        for (const mod of modules) matched.add(mod);
      }
    }
  }
  return matched;
}

export function editingPreview(directory, refresh) {
  const authorKey = () => {
    try {
      const { name, author } = JSON.parse(readFileSync(resolve(directory, 'site.json'), 'utf8').replace(/^\uFEFF/, ''));
      return JSON.stringify([name, author?.zh, author?.en]);
    } catch { return undefined; }
  };
  let author = authorKey();
  return {
    name: 'cairn-editing-preview',
    config() {
      const excluded = ['.cairn/candidates', '.cairn/public'].map(path => normalizeFilePath(resolve(directory, path)));
      return { server: { watch: { ignored: file => excluded.some(path => {
        const normalized = normalizeFilePath(file);
        return normalized === path || normalized.startsWith(`${path}/`);
      }) } } };
    },
    configureServer(server) {
      const contentFile = normalizeFilePath(resolve(import.meta.dirname, 'src/lib/content.ts'));
      const roots = new Set(['site.json', 'now.json', 'theme.json', 'theme.css', 'articles', 'gallery', 'games', 'notes', 'pages', 'media', 'assets']);
      const watched = [...roots, '.cairn/media-staging'].map(path => resolve(directory, path));
      server.watcher.add(watched);
      let timer;

      const invalidateServer = () => {
        refresh();
        for (const environment of Object.values(server.environments)) {
          const graph = environment.moduleGraph;
          for (const module of findModulesByFile(graph, contentFile)) graph.invalidateModule(module);
          environment.hot.send({ type: 'custom', event: 'astro:content-changed' });
        }
      };

      const broadcastClient = () => {
        clearTimeout(timer);
        timer = setTimeout(() => {
          server.environments.client.hot.send('cairn:canvas-changed', {});
          server.environments.client.hot.send('cairn:content-changed', {});
        }, 120);
      };

      server.watcher.on('all', (event, file) => {
        if (!['add', 'change', 'unlink'].includes(event)) return;
        const path = relative(directory, file).split(sep).join('/');
        if (!roots.has(path.split('/')[0]) && !path.startsWith('.cairn/media-staging/')) return;
        invalidateServer();
        broadcastClient();
        if (path === 'site.json') {
          const next = authorKey();
          if (next && next !== author) server.environments.client.hot.send('cairn:author-changed');
          author = next;
        }
      });
      const sharedSessions = new Set();
      process.on('message', message => {
        if (message?.type === 'selection-cleared' && typeof message.session === 'string') {
          sharedSessions.delete(message.session);
          server.environments.client.hot.send('cairn:selection-cleared', { session: message.session });
          return;
        }
        if (message?.type === 'content-changed') {
          invalidateServer();
          broadcastClient();
          const next = authorKey();
          if (next && next !== author) {
            server.environments.client.hot.send('cairn:author-changed');
            author = next;
          }
          if (typeof message.seq === 'number') process.send?.({ type: 'content-invalidated', seq: message.seq });
        }
      });
      server.middlewares.use('/__cairn_selection', async (req, res) => {
        if (req.method === 'GET') {
          const session = new URL(req.url, 'http://127.0.0.1').searchParams.get('session') ?? 'local';
          res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ active: sharedSessions.has(session) }));
          return;
        }
        if (req.method !== 'POST' || req.headers.origin !== `http://${req.headers.host}` ||
            req.headers['content-type'] !== 'application/json' || !process.send) {
          res.writeHead(403).end(); return;
        }
        let body = '';
        for await (const chunk of req) {
          body += chunk;
          if (body.length > 4096) { res.writeHead(400).end(); return; }
        }
        try {
          const parsed = JSON.parse(body);
          if (parsed?.clear && typeof parsed.session === 'string') sharedSessions.delete(parsed.session);
          else if (parsed?.target && typeof parsed.session === 'string') sharedSessions.add(parsed.session);
          process.send({ type: 'selection', data: parsed });
          res.writeHead(204).end();
        }
        catch { res.writeHead(400).end(); }
      });
    },
  };
}
