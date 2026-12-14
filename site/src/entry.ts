import { readFile } from 'node:fs/promises';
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
    const bytes = await readFile(route.source);
    return new Response(new Uint8Array(bytes), { headers: { 'Content-Type': lookup(route.file) || 'application/octet-stream' } });
  }
  if (route.kind === 'missing' && options.previewMode && !path.startsWith('/assets/')) {
    const target = publicRedirects(options.content).find(([from]) => from === url.pathname)?.[1];
    if (target) return new Response(null, { status: 301, headers: { Location: target } });
  }
  return siteRequest.run({ ...options, page: route.kind === 'page' ? route.page : undefined }, async () => {
    if (route.kind === 'feed') return feed(route.locale);
    if (route.kind === 'page') return app.render(request);
    return app.render(new Request(new URL('/404', url)));
  });
}
