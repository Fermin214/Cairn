import type { RuntimeConfig } from './types.ts';
export interface Env {
  ASSETS: Fetcher;
  COMMENTS_DB: D1Database;
  COMMENTS_CONFIG: string;
  SESSION_SECRET: string;
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;
  GITHUB_CLIENT_ID?: string;
  GITHUB_CLIENT_SECRET?: string;
  STEAM_API_KEY?: string;
  TURNSTILE_SECRET_KEY?: string;
  RESEND_API_KEY?: string;
}
export interface User {
  id: string;
  provider: string;
  provider_uid: string;
  display_name: string;
  email: string | null;
  avatar_etag?: string | null;
}
export const configFor = (env: Env): RuntimeConfig => JSON.parse(env.COMMENTS_CONFIG);
export const cookie = (request: Request, name: string) => request.headers.get('Cookie')?.split(';').map(part => part.trim()).find(part => part.startsWith(name + '='))?.slice(name.length + 1);
export const sessionCookie = 'cairn_comment_session';
export const cookieValue = (name: string, value: string, path: string, age: number) => `${name}=${value}; HttpOnly; Secure; SameSite=Lax; Path=${path}; Max-Age=${age}`;
export const avatarURL = (user: { id: string; avatar_etag?: string | null }) => user.avatar_etag ? `/api/comments/avatar/${user.id}?v=${user.avatar_etag}` : undefined;
export async function isOwner(env: Env, config: RuntimeConfig, user: User) {
  const identity = `${user.provider}:${user.provider_uid}`;
  if (config.ownerBind) return config.ownerBind === identity;
  if (!config.ownerEmail) return false;
  const owner = await env.COMMENTS_DB.prepare("SELECT value FROM meta WHERE key='owner_identity'").first<string>('value');
  return owner === JSON.stringify([config.ownerEmail.toLowerCase(), identity]);
}
