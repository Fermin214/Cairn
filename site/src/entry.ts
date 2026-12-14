import { readFile } from 'node:fs/promises';
import { createApp } from 'astro/app/entrypoint';
import { lookup } from 'mrmime';
import { feed } from './lib/feed.ts';
import { siteRequest } from './lib/request.ts';
import type { RenderOptions } from './lib/request.ts';
import { matchRoute } from './lib/routes.ts';

const app = createApp();

export async function render(request: Request, options: RenderOptions): Promise<Response> {
  const url = new URL(request.url);
  let path: string;
  try { path = decodeURIComponent(url.pathname); }
  catch { return new Response(null, { status: 404 }); }
  const route = matchRoute(path, options.content, options.allowDraftRoute);
  if (route.kind === 'asset') {
    const bytes = await readFile(route.source);
    return new Response(new Uint8Array(bytes), { headers: { 'Content-Type': lookup(route.file) || 'application/octet-stream' } });
  }
  return siteRequest.run({ ...options, page: route.kind === 'page' ? route.page : undefined }, async () => {
    if (route.kind === 'feed') return feed(route.locale);
    if (route.kind === 'page') return app.render(request);
    return app.render(new Request(new URL('/404', url)));
  });
}
