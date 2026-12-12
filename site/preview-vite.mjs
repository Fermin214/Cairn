import { readFileSync } from 'node:fs';
import { changeSchema, operationId, sessionSchema } from '@cairn/shared';
import { previewRequest } from './src/lib/preview-request.ts';
import { relative, resolve, sep } from 'node:path';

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
    configureServer(server) {
      const contentFile = resolve(import.meta.dirname, 'src/lib/content.ts');
      const writingPaths = JSON.parse(process.env.CAIRN_PREVIEW_WRITING || '[]');
      const roots = new Set(['site.json', 'now.json', 'theme.json', 'theme.css', 'writing', 'articles', 'gallery', 'games', 'notes', 'pages', 'media', 'assets']);
      server.watcher.add(directory);
      server.watcher.add(writingPaths);
      server.watcher.add(resolve(directory, '.cairn/obsidian/sources'));
      let timer;
      let writingTimer;
      server.watcher.add(resolve(directory, '.cairn/media-staging'));
      server.watcher.on('all', (event, file) => {
        if (!['add', 'change', 'unlink'].includes(event)) return;
        const path = relative(directory, file).split(sep).join('/');
        if (path.startsWith('.cairn/obsidian/sources/') || /^articles\/[^/]+\/meta\.json$/.test(path) || writingPaths.some(root => {
          const child = relative(root, file).split(sep).join('/');
          return child && !child.startsWith('..') && !child.split('/').some(part => part.startsWith('.'));
        })) {
          clearTimeout(writingTimer);
          writingTimer = setTimeout(() => process.send?.({ type: 'writing-change' }), 240);
        }
        if (!roots.has(path.split('/')[0]) && !path.startsWith('.cairn/media-staging/')) return;
        refresh();
        for (const environment of Object.values(server.environments)) {
          const graph = environment.moduleGraph;
          for (const module of graph.getModulesByFile(contentFile) ?? []) graph.invalidateModule(module);

        }
        clearTimeout(timer);
        timer = setTimeout(() => {
          server.environments.client.hot.send('cairn:canvas-changed');
          for (const environment of Object.values(server.environments)) environment.hot.send({ type: 'custom', event: 'astro:content-changed' });
        }, 200);
        if (path === 'site.json') {
          const next = authorKey();
          if (next && next !== author) server.environments.client.hot.send('cairn:author-changed');
          author = next;
        }
      });
      server.middlewares.use((req, _res, next) => {
        const params = new URL(req.url, 'http://127.0.0.1').searchParams;
        const id = operationId.safeParse(params.get('cairn-proposal'));
        const session = sessionSchema.safeParse(params.get('cairn-session'));
        if (!id.success || !session.success) return next();
        let changes;
        try {
          const data = JSON.parse(readFileSync(resolve(directory, '.cairn', 'proposals', `${id.data}.json`), 'utf8'));
          if (data.session === session.data) changes = data.changes.map(item => changeSchema.strip().parse(item));
        } catch {}
        return changes ? previewRequest.run(changes, next) : next();
      });
      const sharedSessions = new Set();
      process.on('message', message => {
        if (message?.type === 'selection-cleared' && typeof message.session === 'string') {
          sharedSessions.delete(message.session);
          server.environments.client.hot.send('cairn:selection-cleared', { session: message.session });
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
