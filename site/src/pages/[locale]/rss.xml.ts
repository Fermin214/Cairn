import type { APIRoute } from 'astro';
import { enabledLocales } from '../../lib/content.ts';
import { feed } from '../../lib/feed.ts';

export function getStaticPaths() {
  return enabledLocales.includes('en') ? [{ params: { locale: 'en' } }] : [];
}

export const GET: APIRoute = ({ url }) => feed('en', url.origin);
