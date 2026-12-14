import { readFile } from 'node:fs/promises';
import { lookup } from 'mrmime';
import type { APIRoute } from 'astro';
import { content } from '../../lib/content.ts';

export function getStaticPaths() {
  return [...content.assetPaths.keys()].map(file => ({ params: { file } }));
}

export const GET: APIRoute = async ({ params }) => {
  const file = params.file!;
  const path = content.assetPaths.get(file);
  if (!path) return new Response(null, { status: 404 });
  const bytes = await readFile(path);
  return new Response(new Uint8Array(bytes), {
    headers: { 'content-type': lookup(file) || 'application/octet-stream' },
  });
};
