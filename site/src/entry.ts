import { readFile, stat } from 'node:fs/promises';
import { createApp } from 'astro/app/entrypoint';
import { lookup } from 'mrmime';
import { feed } from './lib/feed.ts';
import { siteRequest } from './lib/request.ts';
import type { RenderOptions } from './lib/request.ts';
import { matchRoute, publicRedirects } from './lib/routes.ts';
import type { Page } from './lib/routes.ts';

const app = createApp();

export async function render(request: Request, options: RenderOptions, page?: Page): Promise<Response> {
  const url = new URL(request.url);
  let path: string;
  try { path = decodeURIComponent(url.pathname); }
  catch { return new Response(null, { status: 404 }); }
  const route = page ? { kind: 'page' as const, page } : matchRoute(path, options.content, options.allowDraftRoute);
  if (route.kind === 'asset') {
    const { mtimeMs, size } = await stat(route.source);
    const tag = `"${mtimeMs}-${size}"`;
    const headers = { ETag: `W/${tag}`, 'Cache-Control': 'private, max-age=0, must-revalidate',
      'Content-Type': lookup(route.file) || 'application/octet-stream' };
    if (request.headers.get('If-None-Match')?.split(',').some(value => value.trim() === '*' || value.trim().replace(/^W\//, '') === tag)) {
      return new Response(null, { status: 304, headers });
    }
    const bytes = request.method === 'HEAD' ? null : new Uint8Array(await readFile(route.source));
    return new Response(bytes, { headers: { ...headers, 'Content-Length': String(size) } });
  }
  if (route.kind === 'missing' && options.previewMode && !path.startsWith('/assets/')) {
    const target = publicRedirects(options.content).find(([from]) => from === url.pathname)?.[1];
    if (target) {
      const redirect = new URL(target, url);
      for (const key of ['cairn-studio', 'cairn-theme', 'cairn-empty', 'cairn-session']) {
        const value = url.searchParams.get(key);
        if (value !== null) redirect.searchParams.set(key, value);
      }
      return new Response(null, { status: 301, headers: { Location: redirect.href } });
    }
  }
  return siteRequest.run({ ...options, page: route.kind === 'page' ? route.page : undefined }, async () => {
    if (route.kind === 'feed') return feed(route.locale);
    if (route.kind === 'page') return app.render(request);
    return app.render(new Request(new URL('/404', url)));
  });
}
