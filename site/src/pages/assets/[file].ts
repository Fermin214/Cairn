import { readFile } from 'node:fs/promises';
import { contentAssetPath } from '@cairn/shared';
import { lookup } from 'mrmime';
import type { APIRoute } from 'astro';
import { content } from '../../lib/content.ts';

export function getStaticPaths() {
  const files = new Set(content.media.flatMap(item => 'file' in item ? [item.file] : []));
  return [...files].map(file => ({ params: { file } }));
}

export const GET: APIRoute = async ({ params }) => {
  const file = params.file!;
  const staged = content.media.some(item => 'file' in item && item.file === file && item.status === 'draft');
  const bytes = await readFile(contentAssetPath(content.directory, file, staged));
  return new Response(new Uint8Array(bytes), {
    headers: { 'content-type': lookup(file) || 'application/octet-stream' },
  });
};
