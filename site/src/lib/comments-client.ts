import type { Comment, CommentPage, Provider, Viewer } from '@cairn/comments-worker/types';
import { commentAvatar, replaceAvatar } from './comment-avatar.ts';
import { oauthIconPaths } from './comment-icons.ts';

type Turnstile = {
  render(node: HTMLElement, options: { sitekey: string; action: string; callback(token: string): void; 'expired-callback'(): void; 'error-callback'(): void; theme: string; appearance: 'interaction-only'; size: 'normal' | 'compact' }): string;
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
function composer(form: HTMLFormElement) {
  return {
    form, body: form.querySelector('textarea')!, send: form.querySelector<HTMLButtonElement>('.comments-send')!,
    guest: form.querySelector<HTMLElement>('.comments-guest')!, name: form.querySelector<HTMLInputElement>('input[name=name]')!,
    email: form.querySelector<HTMLInputElement>('input[name=email]')!, slot: form.querySelector<HTMLElement>('.comments-turnstile')!,
    submission: undefined as { snapshot: string; nonce: string } | undefined,
  };
}
type Draft = { body?: string; replyBody?: string; replyTo?: Pick<Comment, 'id' | 'name'>; name?: string; email?: string; roots?: number };

export function mountComments() {
  const found = document.querySelector<HTMLElement>('.comments-section');
  if (!found) return;
  const section = found;
  const controller = new AbortController(), { signal } = controller;
  const threadId = section.dataset.thread!, pageKey = section.dataset.page!, locale = section.dataset.locale;
  const t = (zh: string, en: string) => locale === 'zh' ? zh : en;
  const select = <T extends HTMLElement>(selector: string) => section.querySelector<T>(selector)!;
  const content = select('.comments-content'), auth = select('.comments-auth-quick'), main = composer(select<HTMLFormElement>('.comments-form'));
  const inline = composer(main.form.cloneNode(true) as HTMLFormElement);
  inline.form.classList.add('comments-reply');
  const replyLabel = element('p', 'comments-meta');
  inline.form.prepend(replyLabel);
  const login = select('.comments-login'), list = select('.comments-list'), more = select<HTMLButtonElement>('.comments-more');
  const notice = select('.comments-notice'), count = select('.comments-count');
  const presets = JSON.parse(section.dataset.avatars!) as string[];
  const rows = new Map<string, HTMLElement>();
  let data: CommentPage, replyTo: Pick<Comment, 'id' | 'name'> | undefined, pageRequest: AbortController | undefined;
  let authRequest: Promise<void> | undefined;
  let restoringReply = false;
  let submitting = false;
  let verification: { editor: typeof main; token: string; widget?: string; api?: Turnstile } | undefined;
  let popup: { window: Window; attempt: string } | undefined;
  const authChannel = typeof BroadcastChannel === 'function' ? new BroadcastChannel('cairn-comment-auth') : undefined;
  const draftKey = `cairn-comment-draft:${threadId}`;
  const request = async <T>(path = '', method = 'GET', payload?: unknown, requestSignal = signal) => {
    const response = await fetch('/api/comments' + path, { method, signal: requestSignal, credentials: 'same-origin',
      headers: payload === undefined ? undefined : { 'Content-Type': 'application/json' }, body: payload === undefined ? undefined : JSON.stringify(payload) });
    if (!response.ok) throw Object.assign(new Error(t('操作失败，请重试', 'Could not complete. Try again.')), { status: response.status });
    return await response.json() as T;
  };
  const verificationUnavailable = t('验证暂时不可用', 'Verification unavailable');
  const message = (text: string, replyId?: string, previousText?: string) => {
    const row = replyId ? rows.get(replyId)?.querySelector('.comments-row-main') : undefined;
    if (replyId && !row) return;
    let status = row ? row.querySelector<HTMLElement>('.comments-notice') : notice;
    if (!status && row && text) {
      status = element('p', 'comments-notice');
      status.setAttribute('role', 'status');
      row.append(status);
    }
    if (status && (previousText === undefined || status.textContent === previousText)) { status.textContent = text; status.hidden = !text; }
  };
  const cancelPage = () => { pageRequest?.abort(); pageRequest = undefined; more.disabled = false; };
  const needsVerification = () => !data.viewer && data.config.allowGuest && !!data.config.turnstileSiteKey;
  const updateSend = () => {
    for (const editor of [main, inline]) {
      const ready = !!editor.body.value.trim();
      editor.send.disabled = !ready || submitting || editor === inline && (!replyTo || !rows.has(replyTo.id)) ||
        needsVerification() && !(verification?.editor === editor && verification.token);
      editor.send.classList.toggle('ready', ready);
    }
  };
  const resize = ({ body }: typeof main) => {
    body.style.height = '';
    if (body.value && !body.closest('[hidden]')) body.style.height = Math.min(240, body.scrollHeight + 1) + 'px';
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
    try {
      sessionStorage.setItem(draftKey, JSON.stringify({ body: main.body.value, replyBody: inline.body.value,
        replyTo, name: main.name.value, email: main.email.value, roots: data.comments.filter(comment => !comment.parentId).length }));
    } catch {}
  };
  function clearDraft() {
    restoringReply = false;
    try { sessionStorage.removeItem(draftKey); } catch {}
  }
  const providerButton = (provider: Provider, labeled: boolean) => {
    const node = button(labeled ? providerName[provider] : '', () => {
      const path = '/api/comments/auth/' + provider;
      const query = new URLSearchParams({ returnTo: location.pathname + location.search });
      const left = Math.round(window.screenX + (window.outerWidth - 520) / 2);
      const top = Math.round(window.screenY + (window.outerHeight - 640) / 2);
      const attempt = crypto.randomUUID();
      const opened = window.open(path + '?' + query + '&popup=1&attempt=' + attempt, 'cairn-comment-auth-' + attempt,
        'popup,width=520,height=640,left=' + left + ',top=' + top);
      popup = opened ? { window: opened, attempt } : undefined;
      if (!opened) { saveDraft(); location.assign(path + '?' + query); }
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
    const actions = element('div', 'comments-actions'), buttons = element('div', 'comments-buttons');
    const save = element('button', 'comments-send ready', t('保存', 'Save')); save.type = 'submit';
    buttons.append(button(t('取消', 'Cancel'), () => popover.remove(), 'comments-cancel'), save);
    actions.append(buttons); popover.append(actions);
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
    for (const editor of [main, inline]) {
      editor.guest.hidden = !!viewer || !config.allowGuest;
      editor.name.required = !editor.guest.hidden;
      editor.form.hidden = !viewer && !config.allowGuest;
      resize(editor);
    }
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
    if (!needsVerification()) removeVerification();
    updateSend();
  }
  function removeVerification() {
    const current = verification;
    verification = undefined;
    if (current?.widget !== undefined) current.api!.remove(current.widget);
  }
  function verify(editor: typeof main) {
    if (!needsVerification() || verification?.editor === editor || editor === inline && (!replyTo || !rows.has(replyTo.id))) return;
    removeVerification();
    const current: NonNullable<typeof verification> = { editor, token: '' };
    const replyId = editor === inline ? replyTo?.id : undefined;
    verification = current;
    updateSend();
    void turnstile().then(api => {
      if (verification !== current || signal.aborted) return;
      current.api = api;
      current.widget = api.render(editor.slot, { sitekey: data.config.turnstileSiteKey!, action: 'comment',
        theme: document.documentElement.dataset.theme ?? 'auto', appearance: 'interaction-only', size: editor.form.clientWidth < 300 ? 'compact' : 'normal',
        callback(token) {
          if (verification !== current) return;
          current.token = token;
          updateSend();
          message('', replyId, verificationUnavailable);
        },
        'expired-callback'() {
          if (verification !== current) return;
          current.token = '';
          if (current.widget !== undefined) api.reset(current.widget);
          updateSend();
        },
        'error-callback'() {
          if (verification !== current) return;
          current.token = '';
          updateSend();
          message(verificationUnavailable, replyId);
        },
      });
    }).catch(() => {
      if (verification !== current || signal.aborted) return;
      removeVerification(); message(verificationUnavailable, replyId);
    });
  }
  function attachReply() {
    const target = replyTo && rows.get(replyTo.id)?.querySelector('.comments-row-main');
    if (replyTo && !inline.form.hidden) {
      if (target) {
        replyLabel.textContent = t('回复 ', 'Reply to ') + replyTo.name;
        replyLabel.removeAttribute('role');
        if (inline.form.parentElement !== target) target.insertBefore(inline.form, target.querySelector('.comments-notice'));
        if (restoringReply) clearDraft();
      } else {
        if (verification?.editor === inline) removeVerification();
        replyLabel.textContent = t('原回复对象已不可用，草稿已保留。请选择其他评论继续回复。', 'The original comment is unavailable. Your draft is saved. Choose another comment to reply to.');
        replyLabel.setAttribute('role', 'status');
        if (inline.form.parentElement !== content) content.insertBefore(inline.form, list);
        restoringReply = true;
        saveDraft();
      }
      resize(inline);
    } else {
      if (verification?.editor === inline) removeVerification();
      inline.form.remove();
    }
    updateSend();
  }
  function startReply(comment: Comment) {
    if (replyTo?.id !== comment.id && verification?.editor === inline) removeVerification();
    replyTo = { id: comment.id, name: comment.name };
    replyLabel.textContent = t('回复 ', 'Reply to ') + comment.name;
    if (inline.form.hidden) {
      if (restoringReply) saveDraft();
      login.scrollIntoView({ block: 'nearest', behavior: 'instant' });
      login.querySelector('button')?.focus({ preventScroll: true });
    } else {
      attachReply();
      inline.body.focus({ preventScroll: true });
      inline.body.scrollIntoView({ block: 'nearest', behavior: 'instant' });
    }
  }
  function closeReply(restoreFocus = false) {
    const trigger = inline.form.parentElement?.querySelector<HTMLButtonElement>('.comments-row-actions button');
    if (verification?.editor === inline) removeVerification();
    replyTo = undefined;
    inline.body.value = '';
    inline.submission = undefined;
    inline.form.remove();
    if (restoringReply) clearDraft();
    if (restoreFocus) trigger?.focus({ preventScroll: true });
  }
  function createRow(comment: Comment) {
    const row = element('article', 'comments-row' + (comment.parentId ? ' comments-child' : ''));
    row.dataset.commentId = comment.id;
    const main = element('div', 'comments-row-main');
    const head = element('div', 'comments-row-head');
    head.append(element('strong', '', comment.name));
    if (comment.isOwner) head.append(element('span', 'comments-owner', section.dataset.ownerLabel || t('作者', 'Author')));
    const time = element('time', 'comments-meta', new Date(comment.createdAt).toLocaleDateString(locale === 'zh' ? 'zh-CN' : 'en', { year: 'numeric', month: 'short', day: 'numeric' }));
    time.dateTime = new Date(comment.createdAt).toISOString();
    head.append(time);
    const text = element('p', 'comments-body');
    if (comment.replyToName) text.append(element('span', 'comments-meta', t('回复 ', 'Reply to ') + comment.replyToName + ' · '));
    text.append(document.createTextNode(comment.body));
    const actions = element('div', 'comments-row-actions');
    actions.append(button(t('回复', 'Reply'), () => startReply(comment)));
    main.append(head, text, actions); row.append(picture(comment.id, comment.avatar, comment.isOwner), main);
    row.dataset.avatar = comment.avatar ?? '';
    return row;
  }
  function deleteButton(comment: Comment) {
    return button(t('删除', 'Delete'), async () => {
      if (!window.confirm(t('删除这条评论？', 'Delete this comment?'))) return;
      try {
        await request('/' + encodeURIComponent(comment.id), 'DELETE');
        if (signal.aborted) return;
        const remaining = data.comments.filter(row => row.id !== comment.id && row.parentId !== comment.id);
        if (replyTo && !remaining.some(row => row.id === replyTo?.id)) closeReply();
        data.comments = remaining; renderComments();
        await reconcileTotal();
      } catch { if (!signal.aborted) message(t('删除失败', 'Could not delete')); }
    }, 'comments-delete');
  }
  function renderComments() {
    const visible = new Set(data.comments.map(comment => comment.id));
    for (const [id, row] of rows) {
      if (visible.has(id)) continue;
      (row.classList.contains('comments-child') ? row : row.parentElement)?.remove();
      rows.delete(id);
    }
    const roots = new Map<string, HTMLElement>();
    const last = new Map<HTMLElement, HTMLElement>();
    const ordered = data.comments.slice().sort((a, b) => Number(!!a.parentId) - Number(!!b.parentId) || a.createdAt - b.createdAt || a.id.localeCompare(b.id));
    for (const comment of ordered) {
      const parent = comment.parentId ? roots.get(comment.parentId) : list;
      if (!parent) continue;
      let row = rows.get(comment.id);
      if (!row) { row = createRow(comment); rows.set(comment.id, row); }
      const actions = row.querySelector('.comments-row-actions')!;
      const remove = actions.querySelector('.comments-delete');
      if (comment.canDelete && !remove) actions.append(deleteButton(comment));
      if (!comment.canDelete) remove?.remove();
      if (row.dataset.avatar !== (comment.avatar ?? '')) {
        row.querySelector('.comments-avatar')!.replaceWith(picture(comment.id, comment.avatar, comment.isOwner));
        row.dataset.avatar = comment.avatar ?? '';
      }
      let item = row;
      if (!comment.parentId) {
        item = row.parentElement ?? element('div', 'comments-thread');
        if (!row.parentElement) item.append(row);
        roots.set(comment.id, item);
      }
      const previous = last.get(parent);
      const next = previous ? previous.nextSibling : parent === list ? list.firstChild : parent.firstChild!.nextSibling;
      if (item !== next) parent.insertBefore(item, next);
      last.set(parent, item);
    }
    attachReply();
    renderCount(); more.hidden = !data.nextCursor;
  }
  function renderCount() { count.hidden = !data.total; count.textContent = String(data.total); }
  async function reconcileTotal() {
    while (authRequest) await authRequest;
    if (signal.aborted) return;
    await load('total');
  }
  async function load(mode: 'first' | 'more' | 'auth' | 'total' = 'first') {
    const append = mode === 'more';
    if (append && (pageRequest || !data.nextCursor)) return;
    cancelPage();
    const current = pageRequest = new AbortController();
    const readSignal = AbortSignal.any([signal, current.signal]);
    more.disabled = true;
    try {
      let draft: Draft | null = null;
      if (mode === 'first') {
        try { draft = JSON.parse(sessionStorage.getItem(draftKey) ?? 'null'); } catch {}
      }
      const beforeAuth = mode === 'auth' ? new Set(data.comments.map(comment => comment.id)) : undefined;
      const loadedRoots = mode === 'auth' ? data.comments.filter(comment => !comment.parentId).length : draft?.roots ?? 0;
      const query = new URLSearchParams({ thread: threadId });
      if (append) query.set('cursor', data.nextCursor!);
      if (mode === 'total') query.set('limit', '1');
      if (loadedRoots > 30) query.set('limit', String(Math.min(100, loadedRoots)));
      const next = await request<CommentPage>('?' + query, 'GET', undefined, readSignal);
      let roots = next.comments.filter(comment => !comment.parentId).length;
      while (next.nextCursor) {
        const targetId = (mode === 'auth' ? replyTo : draft?.replyTo)?.id;
        if (roots >= loadedRoots && (!targetId || next.comments.some(comment => comment.id === targetId))) break;
        query.set('cursor', next.nextCursor);
        query.set('limit', String(roots < loadedRoots ? Math.min(100, loadedRoots - roots) : 30));
        const page = await request<CommentPage>('?' + query, 'GET', undefined, readSignal);
        next.comments.push(...page.comments);
        next.nextCursor = page.nextCursor;
        next.total = page.total;
        roots += page.comments.filter(comment => !comment.parentId).length;
      }
      if (readSignal.aborted || !section.isConnected || section.dataset.thread !== threadId) return;
      if (mode === 'total') { data.total = next.total; renderCount(); return; }
      if (append) {
        const seen = new Set(next.comments.map(comment => comment.id));
        const changedViewer = data.viewer?.id !== next.viewer?.id || data.viewer?.isOwner !== next.viewer?.isOwner;
        next.comments = [...data.comments.filter(comment => !seen.has(comment.id)).map(comment =>
          changedViewer ? { ...comment, canDelete: !!next.viewer?.isOwner } : comment), ...next.comments];
      } else if (beforeAuth) {
        const currentIds = new Set(data.comments.map(comment => comment.id));
        const removed = new Set([...beforeAuth].filter(id => !currentIds.has(id)));
        next.comments = next.comments.filter(comment => !removed.has(comment.id));
        const received = new Set(next.comments.map(comment => comment.id));
        const changedViewer = data.viewer?.id !== next.viewer?.id || data.viewer?.isOwner !== next.viewer?.isOwner;
        next.comments.push(...data.comments.filter(comment => !beforeAuth.has(comment.id) && !received.has(comment.id)).map(comment =>
          changedViewer ? { ...comment, canDelete: !!next.viewer?.isOwner } : comment));
        const visible = new Set(next.comments.map(comment => comment.id));
        next.comments = next.comments.filter(comment => !comment.parentId || visible.has(comment.parentId));
      }
      const y = window.scrollY;
      if (draft) {
        main.body.value = draft.body ?? ''; inline.body.value = draft.replyBody ?? '';
        main.name.value = inline.name.value = draft.name ?? '';
        main.email.value = inline.email.value = draft.email ?? '';
        if (draft.replyTo?.id && draft.replyTo?.name) {
          restoringReply = true;
          replyTo = draft.replyTo;
          replyLabel.textContent = t('回复 ', 'Reply to ') + replyTo.name;
        } else clearDraft();
      }
      data = next; content.hidden = false; renderAuth(); renderComments();
      if (mode === 'auth') window.scrollTo({ top: y, behavior: 'instant' });
      if (mode === 'first' && new URLSearchParams(location.search).has('commentLogin')) message(t('登录失败，请重试', 'Sign-in failed. Try again.'));
    } catch { if (!readSignal.aborted) { if (!data) select('.comments-offline').hidden = false; else message(t('加载失败', 'Could not load comments')); } }
    finally { if (pageRequest === current) { pageRequest = undefined; more.disabled = false; } }
  }
  function refreshAuth() {
    return authRequest ??= load('auth').finally(() => { authRequest = undefined; });
  }
  function loginResult(result: { attempt?: unknown; ok?: unknown } | null) {
    if (!popup || result?.attempt !== popup.attempt || typeof result.ok !== 'boolean') return;
    popup = undefined;
    if (result.ok) { message(''); void refreshAuth(); }
    else message(t('登录失败，请重试', 'Sign-in failed. Try again.'));
  }
  authChannel?.addEventListener('message', event => loginResult(event.data), { signal });
  window.addEventListener('message', event => {
    if (event.origin === location.origin && event.source === popup?.window && event.data?.type === 'cairn-comment-auth') loginResult(event.data);
  }, { signal });
  inline.form.querySelector('.comments-buttons')!.prepend(button(t('取消', 'Cancel'), () => closeReply(true), 'comments-cancel'));
  inline.form.addEventListener('keydown', event => {
    if (event.key === 'Escape') { event.preventDefault(); closeReply(true); }
  }, { signal });
  for (const editor of [main, inline]) {
    editor.name.addEventListener('input', () => { (editor === main ? inline : main).name.value = editor.name.value; if (restoringReply) saveDraft(); }, { signal });
    editor.email.addEventListener('input', () => { (editor === main ? inline : main).email.value = editor.email.value; if (restoringReply) saveDraft(); }, { signal });
    editor.body.addEventListener('focus', () => verify(editor), { signal });
    editor.body.addEventListener('input', () => { resize(editor); verify(editor); updateSend(); if (restoringReply) saveDraft(); }, { signal });
    editor.form.addEventListener('submit', event => { event.preventDefault(); void submit(editor); }, { signal });
  }
  more.addEventListener('click', () => void load('more'), { signal });
  const draftPayload = (editor: typeof main) => ({ threadId, pageKey, body: editor.body.value,
    name: editor.name.value, email: editor.email.value, replyToId: editor === inline ? replyTo?.id : undefined });
  async function submit(editor: typeof main) {
    if (editor.send.disabled || editor === inline && !replyTo) return;
    const payload = draftPayload(editor);
    submitting = true; updateSend(); message('', payload.replyToId);
    const snapshot = JSON.stringify([data.viewer?.id, payload]);
    const submission = editor.submission?.snapshot === snapshot ? editor.submission : { snapshot, nonce: crypto.randomUUID() };
    editor.submission = submission;
    const currentVerification = verification?.editor === editor ? verification : undefined;
    try {
      const result = await request<{ status: string; comment: Comment }>('', 'POST', { ...payload, clientNonce: submission.nonce, turnstileToken: currentVerification?.token });
      if (signal.aborted) return;
      if (editor.submission === submission) {
        editor.submission = undefined;
        if (snapshot === JSON.stringify([data.viewer?.id, draftPayload(editor)])) {
          editor.body.value = ''; resize(editor);
          if (editor === inline) closeReply();
          else if (verification === currentVerification) removeVerification();
        }
      }
      if (result.status === 'approved' && !data.comments.some(comment => comment.id === result.comment.id) &&
        (!result.comment.parentId || data.comments.some(comment => comment.id === result.comment.parentId))) {
        data.comments.push({ ...result.comment, canDelete: !!data.viewer && result.comment.canDelete });
        renderComments();
      }
      if (restoringReply) saveDraft();
      if (result.status === 'pending') message(t('留言已提交，等待审核', 'Comment submitted for review.'), payload.replyToId);
      if (result.status === 'approved') void reconcileTotal();
    } catch (error) {
      if (signal.aborted) return;
      if ((error as { status?: number }).status === 401) {
        await refreshAuth();
        if (!signal.aborted) message(data.config.allowGuest
          ? t('登录已失效，请重新登录或填写昵称后发送', 'Sign in again or enter a name to post as a guest.')
          : t('登录已失效，请重新登录后发送', 'Sign in again to post.'), payload.replyToId);
      } else message(t('发送失败，请重试', 'Could not send. Try again.'), payload.replyToId);
    }
    finally {
      submitting = false;
      if (!signal.aborted) {
        if (currentVerification && verification === currentVerification) {
          currentVerification.token = '';
          if (currentVerification.widget !== undefined) currentVerification.api!.reset(currentVerification.widget);
        }
        updateSend();
      }
    }
  }
  const observer = new IntersectionObserver(entries => {
    if (entries.some(entry => entry.isIntersecting)) { observer.disconnect(); void load(); }
  }, { rootMargin: '240px' });
  observer.observe(section);
  return () => { observer.disconnect(); controller.abort(); authChannel?.close(); removeVerification(); };
}
