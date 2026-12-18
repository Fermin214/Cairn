export interface OAuthProvider {
  name: string;
  label: string;
  path: string;
}

export interface CommentAuth {
  providers: OAuthProvider[];
  callback_origin?: string;
}

export function anonymousCommentAuth(data: unknown): CommentAuth | undefined {
  if (!data || typeof data !== 'object' || !('anonymous' in data) || data.anonymous !== true
    || !('providers' in data) || !Array.isArray(data.providers)) return;
  const providers = data.providers.filter((provider): provider is OAuthProvider =>
    provider && typeof provider.name === 'string' && typeof provider.label === 'string'
    && typeof provider.path === 'string' && provider.path.trim() !== ''
    && provider.name !== 'skip' && provider.name !== 'email');
  if (!providers.length) return;
  return {
    providers,
    callback_origin: 'callback_origin' in data && typeof data.callback_origin === 'string' ? data.callback_origin : undefined,
  };
}

export function openCommentOAuth(server: string, provider: OAuthProvider, callbackOrigin: string | undefined,
  onToken: (token: string) => void): (() => void) | undefined {
  const url = /^https?:\/\//i.test(provider.path) ? provider.path : `${server}${provider.path}`;
  let origin: string;
  try { origin = new URL(callbackOrigin || url, window.location.href).origin; }
  catch { return; }
  const width = 1020;
  const height = 618;
  const left = window.screenX + (window.outerWidth - width) / 2;
  const top = window.screenY + (window.outerHeight - height) / 2;
  const popup = window.open(url, '_blank', `width=${width},height=${height},left=${left},top=${top}`);
  if (!popup) return;

  const cleanup = () => {
    window.clearInterval(timer);
    window.removeEventListener('message', receive);
    if (!popup.closed) popup.close();
  };
  const receive = (event: MessageEvent) => {
    if (event.source !== popup || event.origin !== origin || event.data?.type !== 'ATK_AUTH_CALLBACK'
      || typeof event.data.payload !== 'string' || !event.data.payload.length) return;
    cleanup();
    onToken(event.data.payload);
  };
  const timer = window.setInterval(() => {
    if (popup.closed) cleanup();
    else popup.postMessage({ type: 'ATK_LOGIN' }, origin);
  }, 1000);
  window.addEventListener('message', receive);
  return cleanup;
}

async function loadCommentProfile(ctx: Context, token: string): Promise<boolean> {
  const user = ctx.getUser();
  user.update({ token });
  try {
    const { data } = await ctx.getApi().user.getUser();
    if (ctx.isDestroyed() || user.getData().token !== token) return false;
    if (data.is_login && data.user) {
      const { name, email, link, is_admin } = data.user;
      user.update({ name, email, link, is_admin });
      return true;
    }
  } catch {}
  if (!ctx.isDestroyed() && user.getData().token === token) user.logout();
  return false;
}

export async function completeCommentOAuth(ctx: Context, token: string): Promise<void> {
  if (!await loadCommentProfile(ctx, token)) return;
  const user = ctx.getUser();
  const merge = await ctx.getApi().auth.checkDataMerge().then(({ data }) => data).catch(() => undefined);
  if (!merge?.need_merge || ctx.isDestroyed() || user.getData().token !== token) return;
  const name = window.prompt(`${ctx.$t('accountMergeNotice')}\n${ctx.$t('accountMergeSelectOne')}\n\n${merge.user_names.join('\n')}`);
  if (!name || !merge.user_names.includes(name) || !window.confirm(ctx.$t('accountMergeConfirm', { id: name }))) return;
  try {
    const { data: { user_token } } = await ctx.getApi().auth.applyDataMerge({ user_name: name });
    if (user_token && !ctx.isDestroyed() && user.getData().token === token) await loadCommentProfile(ctx, user_token);
  } catch (error) {
    window.alert(error instanceof Error ? error.message : String(error));
  }
}

export const oauthIconPaths = new Map([
  ['google', 'M21.35 12.2c0-.71-.06-1.39-.18-2.05H12v3.88h5.25a4.48 4.48 0 0 1-1.95 2.94v2.44h3.16c1.85-1.71 2.89-4.23 2.89-7.21ZM12 22c2.64 0 4.85-.88 6.46-2.59l-3.16-2.44c-.87.59-1.99.94-3.3.94-2.54 0-4.7-1.71-5.47-4.02H3.27v2.52A9.999 9.999 0 0 0 12 22ZM6.53 13.89a6.02 6.02 0 0 1 0-3.78V7.59H3.27a10 10 0 0 0 0 8.82ZM12 6.09c1.44 0 2.73.5 3.75 1.47l2.81-2.81A9.62 9.62 0 0 0 12 2a9.999 9.999 0 0 0-8.73 5.59l3.26 2.52C7.3 7.8 9.46 6.09 12 6.09Z'],
  ['github', 'M12 0C5.37 0 0 5.37 0 12c0 5.3 3.44 9.8 8.21 11.39.6.11.82-.26.82-.58v-2.23c-3.34.73-4.04-1.42-4.04-1.42-.55-1.39-1.33-1.76-1.33-1.76-1.09-.74.08-.73.08-.73 1.21.08 1.84 1.24 1.84 1.24 1.07 1.83 2.81 1.3 3.5.99.11-.78.42-1.3.76-1.6-2.67-.3-5.47-1.34-5.47-5.94 0-1.31.47-2.38 1.24-3.22-.12-.3-.54-1.52.12-3.17 0 0 1.01-.32 3.3 1.23a11.53 11.53 0 0 1 6 0c2.29-1.55 3.3-1.23 3.3-1.23.66 1.65.24 2.87.12 3.17.77.84 1.24 1.91 1.24 3.22 0 4.61-2.81 5.63-5.49 5.93.43.38.82 1.11.82 2.24v3.28c0 .32.22.7.83.58A12 12 0 0 0 24 12C24 5.37 18.63 0 12 0Z'],
  ['steam', 'M11.98 0C5.68 0 .51 4.86.02 11.04l6.43 2.66a3.4 3.4 0 0 1 2.1-.59l2.86-4.14v-.06a4.53 4.53 0 1 1 4.53 4.53h-.11l-4.08 2.91v.16a3.4 3.4 0 0 1-6.73.68L.43 15.28A12 12 0 1 0 11.98 0ZM7.54 17.78l-1.37-.57a2.55 2.55 0 1 0 1.4-3.29l1.42.59a1.77 1.77 0 0 1-1.45 3.27ZM12.94 8.91a3.02 3.02 0 1 0 6.04 0 3.02 3.02 0 1 0-6.04 0Zm.76-.01a2.26 2.26 0 1 1 4.52 0 2.26 2.26 0 1 1-4.52 0Z'],
]);
import type { Context } from 'artalk';

