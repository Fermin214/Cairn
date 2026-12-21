import { hex, md5 } from './crypto.ts';
import type { Env } from './env.ts';

const signatures: Record<string, (bytes: Uint8Array) => boolean> = {
  'image/jpeg': b => b[0] === 255 && b[1] === 216 && b[2] === 255,
  'image/png': b => hex(b.slice(0, 8)) === '89504e470d0a1a0a',
  'image/gif': b => ['474946383761', '474946383961'].includes(hex(b.slice(0, 6))),
  'image/webp': b => hex(b.slice(0, 4)) === '52494646' && hex(b.slice(8, 12)) === '57454250',
};

function allowed(url: URL, guest: boolean) {
  if (url.protocol !== 'https:' || url.port || url.username || url.password) return false;
  if (guest) return url.hostname === 'weavatar.com';
  return url.hostname.endsWith('.googleusercontent.com') || [
    'avatars.githubusercontent.com', 'avatars.steamstatic.com', 'cdn.cloudflare.steamstatic.com', 'steamcdn-a.akamaihd.net',
  ].includes(url.hostname);
}

export async function cacheAvatar(env: Env, userId: string, source: string, guest = false) {
  try {
    let url = new URL(source);
    const signal = AbortSignal.timeout(4000);
    for (let redirects = 0; redirects <= 2; redirects++) {
      if (!allowed(url, guest)) return;
      const response = await fetch(url, { redirect: 'manual', signal });
      const location = response.headers.get('location');
      if (response.status >= 300 && response.status < 400 && location) {
        await response.body?.cancel();
        url = new URL(location, url);
        continue;
      }
      const mime = response.headers.get('content-type')?.split(';')[0] ?? '';
      if (!response.ok || !signatures[mime] || !response.body || Number(response.headers.get('content-length')) > 65536) {
        await response.body?.cancel();
        return;
      }
      const reader = response.body.getReader();
      const bytes = new Uint8Array(65536);
      let size = 0;
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        if (size + value.length > bytes.length) { await reader.cancel(); return; }
        bytes.set(value, size);
        size += value.length;
      }
      const blob = bytes.slice(0, size);
      if (!signatures[mime](blob)) return;
      const etag = hex(new Uint8Array(await crypto.subtle.digest('SHA-256', blob)));
      await env.COMMENTS_DB.prepare('UPDATE users SET avatar_blob=?, avatar_mime=?, avatar_etag=? WHERE id=?')
        .bind(blob.buffer, mime, etag, userId).run();
      return;
    }
  } catch {}
}

export const guestAvatar = (env: Env, userId: string, email: string) =>
  cacheAvatar(env, userId, `https://weavatar.com/avatar/${md5(email.trim().toLowerCase())}?s=96&d=404`, true);
