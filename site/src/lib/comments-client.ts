import type { Comment, CommentPage, Provider, Viewer } from '@cairn/comments-worker/types';
import { commentAvatar, replaceAvatar } from './comment-avatar.ts';
import { oauthIconPaths } from './comment-icons.ts';

type Turnstile = {
  render(node: HTMLElement, options: { sitekey: string; action: string; callback(token: string): void; 'expired-callback'(): void; theme: string }): string;
  reset(id: string): void; remove(id: string): void;
};
let turnstileScript: Promise<Turnstile> | undefined;
function turnstile() {
  return turnstileScript ??= new Promise<Turnstile>((resolve, reject) => {
    const script = document.createElement('script');
    script.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
    script.async = true;
    script.onload = () => resolve((window as unknown as { turnstile: Turnstile }).turnstile);
    script.onerror = () => { turnstileScript = undefined; script.remove(); reject(new Error('Verification unavailable')); };
    document.head.append(script);
  });
}
const providerName = { google: 'Google', github: 'GitHub', steam: 'Steam' };
function element<K extends keyof HTMLElementTagNameMap>(tag: K, cls = '', text = '') {
  const node = document.createElement(tag);
  node.className = cls;
  node.textContent = text;
  return node;
}

export function mountComments() {
  const found = document.querySelector<HTMLElement>('.comments-section');
  if (!found) return;
  const section = found;
  const controller = new AbortController(), { signal } = controller;
  const threadId = section.dataset.thread!, pageKey = section.dataset.page!, locale = section.dataset.locale;
  const t = (zh: string, en: string) => locale === 'zh' ? zh : en;
  const select = <T extends HTMLElement>(selector: string) => section.querySelector<T>(selector)!;
  const content = select('.comments-content'), auth = select('.comments-auth-quick'), form = select<HTMLFormElement>('.comments-form');
  const guest = select('.comments-guest'), login = select('.comments-login'), list = select('.comments-list'), more = select<HTMLButtonElement>('.comments-more');
  const name = select<HTMLInputElement>('input[name=name]'), email = select<HTMLInputElement>('input[name=email]'), body = select<HTMLTextAreaElement>('textarea');
  const send = select<HTMLButtonElement>('.comments-send'), notice = select('.comments-notice'), reply = select('.comments-reply'), count = select('.comments-count');
  const presets = JSON.parse(section.dataset.avatars!) as string[];
  let data: CommentPage, replyTo: Pick<Comment, 'id' | 'name'> | undefined, pageRequest: AbortController | undefined;
  let submitting = false, submission: { snapshot: string; nonce: string } | undefined, widget: string | undefined;
  let turnstileToken = '', verification: Turnstile | undefined;
  const draftKey = `cairn-comment-draft:${threadId}`;
  const request = async <T>(path = '', method = 'GET', payload?: unknown, requestSignal = signal) => {
    const response = await fetch('/api/comments' + path, { method, signal: requestSignal, credentials: 'same-origin',
      headers: payload === undefined ? undefined : { 'Content-Type': 'application/json' }, body: payload === undefined ? undefined : JSON.stringify(payload) });
    if (!response.ok) throw Object.assign(new Error(t('操作失败，请重试', 'Could not complete. Try again.')), { status: response.status });
    return await response.json() as T;
  };
  const message = (text: string) => { notice.textContent = text; notice.hidden = !text; };
  const cancelPage = () => { pageRequest?.abort(); pageRequest = undefined; more.disabled = false; };
  const updateSend = () => {
    send.disabled = !body.value.trim() || submitting || !!data?.config.turnstileSiteKey && !data.viewer && !turnstileToken;
    send.classList.toggle('ready', !!body.value.trim());
  };
  const button = (label: string, action: () => void, cls = '') => {
    const node = element('button', cls, label);
    node.type = 'button';
    node.addEventListener('click', action, { signal });
    return node;
  };
  const picture = (identity: string, candidate: string | undefined, isOwner: boolean) => {
    const img = element('img', 'comments-avatar');
    img.alt = '';
    img.src = commentAvatar(identity, section.dataset.ownerAvatar, presets, isOwner);
    if (!isOwner) queueMicrotask(() => replaceAvatar(img, candidate, signal));
    return img;
  };
  const saveDraft = () => {
    try { sessionStorage.setItem(draftKey, JSON.stringify({ body: body.value, replyTo: replyTo && { id: replyTo.id, name: replyTo.name } })); } catch {}
  };
  const providerButton = (provider: Provider, labeled: boolean) => {
    const node = button(labeled ? providerName[provider] : '', () => {
      saveDraft();
      window.location.assign(`/api/comments/auth/${provider}?${new URLSearchParams({ returnTo: location.pathname + location.search })}`);
    });
    node.setAttribute('aria-label', providerName[provider]);
    node.title = providerName[provider];
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 24 24'); svg.setAttribute('width', '17'); svg.setAttribute('height', '17');
    svg.setAttribute('fill', 'currentColor'); svg.setAttribute('aria-hidden', 'true');
    const path = document.createElementNS(svg.namespaceURI, 'path');
    path.setAttribute('d', oauthIconPaths.get(provider)!); svg.append(path); node.prepend(svg);
    return node;
  };
  function namePopover(viewer: Viewer) {
    const previous = auth.querySelector('.comments-name-popover');
    if (previous) { previous.remove(); return; }
    const popover = element('form', 'comments-name-popover');
    const label = element('label', '', t('修改昵称', 'Edit name'));
    const field = element('input'); field.value = viewer.name; field.maxLength = 40; field.required = true;
    label.append(field); popover.append(label);
    if (viewer.notifyEmail) popover.append(element('p', 'comments-meta', t('回复通知：', 'Reply notifications: ') + viewer.notifyEmail));
    const actions = element('div', 'comments-actions');
    const save = element('button', 'comments-send ready', t('保存', 'Save')); save.type = 'submit';
    actions.append(button(t('取消', 'Cancel'), () => popover.remove()), save); popover.append(actions);
    popover.addEventListener('submit', async event => {
      event.preventDefault(); save.disabled = true;
      try {
        const result = await request<{ viewer: Viewer }>('/me', 'PATCH', { name: field.value });
        if (!signal.aborted && data.viewer?.id === viewer.id) { cancelPage(); data.viewer = result.viewer; renderAuth(); }
      } catch { message(t('修改失败', 'Could not change name')); save.disabled = false; }
    }, { signal });
    auth.append(popover); field.focus();
  }
  function renderAuth() {
    auth.replaceChildren(); login.replaceChildren();
    const { viewer, config } = data;
    guest.hidden = !!viewer || !config.allowGuest; name.required = !guest.hidden;
    form.hidden = !viewer && !config.allowGuest;
    login.hidden = !!viewer || config.allowGuest;
    if (viewer) {
      const identity = button(viewer.name, () => namePopover(viewer), 'comments-identity');
      identity.prepend(picture(viewer.id, viewer.avatar, viewer.isOwner));
      auth.append(identity, element('span', 'comments-separator', '|'), button(t('退出', 'Sign out'), async () => {
        try {
          await request('/logout', 'POST');
          if (signal.aborted) return;
          cancelPage();
          data.viewer = null;
          for (const comment of data.comments) comment.canDelete = false;
          renderAuth(); renderComments();
        } catch { if (!signal.aborted) message(t('退出失败', 'Could not sign out')); }
      }));
    } else if (config.allowGuest) {
      if (config.providers.length) auth.append(element('span', '', t('或登录', 'Or sign in')), ...config.providers.map(provider => providerButton(provider, false)));
    } else {
      login.append(element('span', '', t('登录后留下你的想法', 'Sign in to leave a thought')), ...config.providers.map(provider => providerButton(provider, true)));
    }
    if (widget && (viewer || !config.turnstileSiteKey)) { verification?.remove(widget); widget = undefined; turnstileToken = ''; }
    if (!viewer && config.allowGuest && config.turnstileSiteKey && !widget) {
      void turnstile().then(api => {
        if (signal.aborted || data.viewer || widget) return;
        verification = api;
        widget = api.render(select('.comments-turnstile'), { sitekey: config.turnstileSiteKey!, action: 'comment',
          theme: document.documentElement.dataset.theme ?? 'auto', callback(token) { turnstileToken = token; updateSend(); },
          'expired-callback'() { resetVerification(); } });
      }).catch(() => { if (!signal.aborted) message(t('验证暂时不可用', 'Verification unavailable')); });
    }
    updateSend();
  }
  function resetVerification() {
    turnstileToken = '';
    if (widget) verification?.reset(widget);
    updateSend();
  }
  function startReply(comment?: Pick<Comment, 'id' | 'name'>) {
    replyTo = comment; reply.hidden = !comment; reply.replaceChildren();
    if (comment) {
      reply.append(element('span', '', t('回复 ', 'Reply to ') + comment.name), button(t('取消', 'Cancel'), () => startReply()));
      if (!form.hidden) { form.scrollIntoView({ block: 'center' }); body.focus({ preventScroll: true }); }
      else login.scrollIntoView({ block: 'center' });
    }
  }
  function renderComments() {
    list.replaceChildren();
    const roots = new Map<string, HTMLElement>();
    const ordered = data.comments.slice().sort((a, b) => Number(!!a.parentId) - Number(!!b.parentId) || a.createdAt - b.createdAt || a.id.localeCompare(b.id));
    for (const comment of ordered) {
      const row = element('article', 'comments-row' + (comment.parentId ? ' comments-child' : ''));
      row.dataset.commentId = comment.id;
      const main = element('div', 'comments-row-main');
      const head = element('div', 'comments-row-head');
      head.append(element('strong', '', comment.name));
      if (comment.isOwner) head.append(element('span', 'comments-owner', t('站长', 'Author')));
      const time = element('time', 'comments-meta', new Date(comment.createdAt).toLocaleDateString(locale === 'zh' ? 'zh-CN' : 'en', { year: 'numeric', month: 'short', day: 'numeric' }));
      time.dateTime = new Date(comment.createdAt).toISOString();
      head.append(time);
      const text = element('p', 'comments-body');
      if (comment.replyToName) text.append(element('span', 'comments-meta', t('回复 ', 'Reply to ') + comment.replyToName + ' · '));
      text.append(document.createTextNode(comment.body));
      const actions = element('div', 'comments-row-actions');
      actions.append(button(t('回复', 'Reply'), () => startReply(comment)));
      if (comment.canDelete) actions.append(button(t('删除', 'Delete'), async () => {
        if (!window.confirm(t('删除这条评论？', 'Delete this comment?'))) return;
        try {
          await request('/' + encodeURIComponent(comment.id), 'DELETE');
          if (signal.aborted) return;
          const remaining = data.comments.filter(row => row.id !== comment.id && row.parentId !== comment.id);
          if (replyTo && (replyTo.id === comment.id || data.comments.some(row => row.id === replyTo?.id && row.parentId === comment.id))) startReply();
          data.comments = remaining; renderComments();
          void load('total');
        } catch { if (!signal.aborted) message(t('删除失败', 'Could not delete')); }
      }));
      main.append(head, text, actions); row.append(picture(comment.id, comment.avatar, comment.isOwner), main);
      if (comment.parentId) roots.get(comment.parentId)?.append(row);
      else { const root = element('div', 'comments-thread'); root.append(row); list.append(root); roots.set(comment.id, root); }
    }
    renderCount(); more.hidden = !data.nextCursor;
  }
  function renderCount() { count.hidden = !data.total; count.textContent = String(data.total); }
  async function load(mode: 'first' | 'more' | 'total' = 'first') {
    const append = mode === 'more';
    if (append && (pageRequest || !data.nextCursor)) return;
    cancelPage();
    const current = pageRequest = new AbortController();
    const readSignal = AbortSignal.any([signal, current.signal]);
    more.disabled = true;
    try {
      const query = new URLSearchParams({ thread: threadId });
      if (append) query.set('cursor', data.nextCursor!);
      if (mode === 'total') query.set('limit', '1');
      const next = await request<CommentPage>('?' + query, 'GET', undefined, readSignal);
      if (readSignal.aborted || !section.isConnected || section.dataset.thread !== threadId) return;
      if (mode === 'total') { data.total = next.total; renderCount(); return; }
      if (append) {
        const unseen = new Set(next.comments.map(comment => comment.id));
        const changedViewer = data.viewer?.id !== next.viewer?.id || data.viewer?.isOwner !== next.viewer?.isOwner;
        next.comments = [...data.comments.filter(comment => !unseen.has(comment.id)).map(comment =>
          changedViewer ? { ...comment, canDelete: !!next.viewer?.isOwner } : comment), ...next.comments];
      }
      const firstLoad = !data;
      data = next; content.hidden = false; renderAuth(); renderComments();
      if (firstLoad) {
        try {
          const draft = JSON.parse(sessionStorage.getItem(draftKey) ?? 'null');
          if (draft) {
            body.value = draft.body ?? '';
            if (draft.replyTo?.id && draft.replyTo?.name) startReply(draft.replyTo);
            sessionStorage.removeItem(draftKey); updateSend();
          }
        } catch {}
        if (new URLSearchParams(location.search).has('commentLogin')) message(t('登录失败，请重试', 'Sign-in failed. Try again.'));
      }
    } catch { if (!readSignal.aborted) { if (!data) select('.comments-offline').hidden = false; else message(t('加载失败', 'Could not load comments')); } }
    finally { if (pageRequest === current) { pageRequest = undefined; more.disabled = false; } }
  }
  body.addEventListener('input', updateSend, { signal });
  more.addEventListener('click', () => void load('more'), { signal });
  const draftPayload = () => ({ threadId, pageKey, body: body.value, name: name.value, email: email.value, replyToId: replyTo?.id });
  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (submitting) return;
    submitting = true; updateSend(); message('');
    const payload = draftPayload();
    const snapshot = JSON.stringify([data.viewer?.id, payload]);
    if (submission?.snapshot !== snapshot) submission = { snapshot, nonce: crypto.randomUUID() };
    try {
      const result = await request<{ status: string; comment: Comment }>('', 'POST', { ...payload, clientNonce: submission.nonce, turnstileToken });
      if (signal.aborted) return;
      submission = undefined;
      if (snapshot === JSON.stringify([data.viewer?.id, draftPayload()])) { body.value = ''; startReply(); }
      if (result.status === 'approved' && !data.comments.some(comment => comment.id === result.comment.id) &&
        (!result.comment.parentId || data.comments.some(comment => comment.id === result.comment.parentId))) {
        data.comments.push({ ...result.comment, canDelete: !!data.viewer && result.comment.canDelete });
        renderComments();
      }
      if (result.status === 'pending') message(t('留言已提交，等待审核', 'Comment submitted for review.'));
      if (result.status === 'approved') void load('total');
    } catch (error) {
      if (signal.aborted) return;
      if ((error as { status?: number }).status === 401) {
        await load();
        if (!signal.aborted) message(data.config.allowGuest
          ? t('登录已失效，请重新登录或填写昵称后发送', 'Sign in again or enter a name to post as a guest.')
          : t('登录已失效，请重新登录后发送', 'Sign in again to post.'));
      } else message(t('发送失败，请重试', 'Could not send. Try again.'));
    }
    finally { submitting = false; resetVerification(); }
  }, { signal });
  const observer = new IntersectionObserver(entries => {
    if (entries.some(entry => entry.isIntersecting)) { observer.disconnect(); void load(); }
  }, { rootMargin: '240px' });
  observer.observe(section);
  return () => { observer.disconnect(); controller.abort(); if (widget) verification?.remove(widget); };
}
