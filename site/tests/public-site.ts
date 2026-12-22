import assert from 'node:assert/strict';
import { mkdir, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { exampleContentDirectory, loadContent } from '@cairn/shared/node';
import { themeCss } from '@cairn/shared';
import type { Comment } from '@cairn/comments-worker/types';
import { chromium } from 'playwright';
import type { BrowserContextOptions, Page, Route } from 'playwright';
import { engineClientDirectory, ensureSiteEngine } from '../engine.ts';
import { lookup } from 'mrmime';
const commentsOnly = process.argv.includes('--comments');

const baseURL = process.env.CAIRN_PREVIEW_URL || 'http://127.0.0.1:4321';
const screenshots = process.env.CAIRN_SCREENSHOTS && resolve(process.env.CAIRN_SCREENSHOTS);
const screenshotFilter = process.env.CAIRN_SCREENSHOT_FILTER && new RegExp(process.env.CAIRN_SCREENSHOT_FILTER);
if (screenshots) await mkdir(screenshots, { recursive: true });
const browser = await chromium.launch({
  executablePath: process.env.CAIRN_BROWSER_PATH,
  ignoreDefaultArgs: ['--hide-scrollbars'],
});
const errors: string[] = [];

async function open(options: BrowserContextOptions, expectedCommentErrors?: Set<number>) {
  const context = await browser.newContext({ baseURL, ...options });
  const page = await context.newPage();
  page.on('pageerror', error => errors.push(`${page.url()}: ${error.message}`));
  page.on('console', message => {
    if (message.type() !== 'error') return;
    const status = message.text().match(/^Failed to load resource: the server responded with a status of (\d+) \(/);
    if (status && message.location().url === new URL('/api/comments', baseURL).href && expectedCommentErrors?.delete(Number(status[1]))) return;
    errors.push(`${page.url()}: ${message.text()}`);
  });
  return page;
}

async function visit(page: Page, path: string) {
  const response = await page.goto(path);
  assert.equal(response?.status(), 200, path);
  await page.locator('h1').waitFor();
  await page.evaluate(async () => {
    await document.fonts.ready;
    for (const image of document.images) if (image.loading === 'lazy') image.loading = 'eager';
  });
  await page.waitForFunction(() => [...document.images].every(image => !image.hasAttribute('src') || image.complete && image.naturalWidth > 0));
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `Horizontal overflow at ${path}`);
  assert(!await page.evaluate(() => [...document.fonts].some(font => font.family.includes('Zhuque Fangsong'))));
  assert.equal(await page.locator('.comments-section, script[data-website-id]').count(), 0);
}

async function capture(page: Page, name: string, fullPage = false) {
  if (screenshots && (!screenshotFilter || screenshotFilter.test(name))) await page.screenshot({ path: join(screenshots, `${name}.jpg`), fullPage, quality: 86, animations: 'disabled' });
}

async function useClassicScrollbar(page: Page) {
  await page.addStyleTag({ content: 'html::-webkit-scrollbar { width: 16px; }' });
  assert(await page.evaluate(() => innerWidth > document.documentElement.clientWidth && document.documentElement.scrollHeight > innerHeight),
    'Expected a vertical scrollbar that takes up layout width');
}

const routes = {
  home: '/', writing: '/writing/', reading: '/writing/rebuilding-cairn-site/', games: '/games/',
  gallery: '/gallery/', wall: '/gallery/all/', album: '/gallery/outer-wilds/',
  notes: '/notes/', projects: '/projects/', about: '/about/',
};

async function checkCommentAndGameFixtures() {
  const content = loadContent(exampleContentDirectory);
  content.site.comments = { enabled: true, allowGuest: true, moderateGuest: false, ownerLabel: '松间作者' };
  const fullNote = '每一次推开新区域的大门都像初见。'.repeat(12);
  content.games.find(game => game.id === 'g-elden-ring')!.note.zh = fullNote;
  const longNote = content.notes.find(note => note.id === '2026-11-29')!;
  longNote.text = {
    zh: Array.from({ length: 15 }, (_, index) => `第 ${index + 1} 段散步记录。${'日光照在石阶上，蕨类和青苔的颜色层层叠叠。'.repeat(3)}`).join('\n\n') + '\n\n[散步记录链接](https://example.com/walk)',
    en: Array.from({ length: 15 }, (_, index) => `Walk ${index + 1}. ${'Sunlight falls across the stone steps, with layers of ferns and moss. '.repeat(3)}`).join('\n\n'),
  };
  const markdownMediaNote = content.notes.find(note => note.id === '2026-11-12')!;
  markdownMediaNote.text.zh += '\n\n![石阶](../assets/alley.jpg)';
  const { render } = await ensureSiteEngine();
  const options = { content, siteUrl: baseURL, previewMode: false, studioCanvas: false };
  const about = await (await render(new Request(new URL(routes.about, baseURL)), options)).text();
  const reading = await (await render(new Request(new URL(routes.reading, baseURL)), options)).text();
  const games = await (await render(new Request(new URL(routes.games, baseURL)), options)).text();
  const notes = await (await render(new Request(new URL(routes.notes, baseURL)), options)).text();
  const englishNotes = await (await render(new Request(new URL(`/en${routes.notes}`, baseURL)), options)).text();
  const album = content.gallery.find(item => item.slug === 'outer-wilds')!;
  album.body.zh += '\n\n## 穿插标题\n\n> 穿插引文\n\n- 穿插列表';
  const albumMarkup = await (await render(new Request(new URL(routes.album, baseURL)), options)).text();
  const comments: Comment[] = Array.from({ length: 8 }, (_, index) => ({
    id: String(index + 1), name: index === 0 ? '松间主人' : `访客 ${index}`, isOwner: index === 0, body: '在这里留个脚印。',
    createdAt: Date.parse('2026-12-17T12:00:00Z'), canDelete: false,
    avatar: index === 1 ? '/api/comments/avatar/fixture' : undefined,
  }));
  for (const colorScheme of (commentsOnly ? ['light'] : ['light', 'dark']) as ('light'|'dark')[]) {
    for (const viewport of (commentsOnly ? [{ width: 1440, height: 900 }] : [{ width: 1440, height: 900 }, { width: 390, height: 844 }])) {
      const mobile = viewport.width === 390;
      const label = `${viewport.width}-${colorScheme}`;
      const expectedCommentErrors = new Set<number>();
      const page = await open({ viewport, colorScheme, isMobile: mobile, hasTouch: mobile }, expectedCommentErrors);
      if (commentsOnly) {
        await page.route(baseURL + '/**', async route => {
          const url = new URL(route.request().url());
          if (url.pathname.startsWith('/_astro/')) {
            const file = join(engineClientDirectory, '_astro', url.pathname.split('/').at(-1)!);
            return route.fulfill({ body: await readFile(file), contentType: lookup(file) || 'application/octet-stream' });
          }
          const response = await render(new Request(url), options);
          return route.fulfill({ status: response.status, headers: Object.fromEntries(response.headers), body: Buffer.from(await response.arrayBuffer()) });
        });
      } else {
      if (!mobile && colorScheme === 'light') {
        await page.route(new URL(routes.album, baseURL).href, route => route.fulfill({ contentType: 'text/html', body: albumMarkup }));
        await visit(page, routes.album);
        const center = (await page.locator('.photo-essay-prose').evaluate(node => {
          const { x, width } = node.getBoundingClientRect();
          return x + width / 2;
        }));
        for (const tag of ['h2', 'blockquote', 'ul']) {
          const { x, width } = (await page.locator(`.photo-essay-prose > ${tag}`).boundingBox())!;
          assert.equal(x + width / 2, center);
        }
      }
      await page.route(new URL(routes.games, baseURL).href, route => route.fulfill({ contentType: 'text/html', body: games }));
      await visit(page, routes.games);
      const card = page.locator('#game-g-elden-ring[data-note-ready]');
      const excerpt = card.locator('.game-note a[aria-haspopup="dialog"]');
      await excerpt.waitFor();
      const { text, lineCount, nextCharacterOverflows } = await excerpt.evaluate((link, fullNote) => {
        const note = link.parentElement!;
        const text = link.textContent!;
        const lineHeight = parseFloat(getComputedStyle(note).lineHeight);
        const lineCount = Math.round(note.getBoundingClientRect().height / lineHeight);
        link.textContent = text + fullNote[text.length];
        const nextCharacterOverflows = note.scrollHeight > Math.ceil(lineHeight * 2 + 1);
        link.textContent = text;
        return { text, lineCount, nextCharacterOverflows };
      }, fullNote);
      assert.equal(lineCount, 2);
      assert(nextCharacterOverflows && fullNote.startsWith(text) && text.length < fullNote.length);
      assert.equal(await page.locator('dialog.game-note-dialog').count(), 1);
      await capture(page, `${label}-game-note-two-lines`);
      const main = page.locator('.main-wrap');
      if (!mobile) await useClassicScrollbar(page);
      const mainLeft = (await main.boundingBox())!.x;
      const coverImage = card.locator(':scope > .game-cover img');
      if (!mobile) {
        await coverImage.hover();
        await page.waitForFunction(() => getComputedStyle(document.querySelector('#game-g-elden-ring > .game-cover img')!).transform === 'matrix(1.02, 0, 0, 1.02, 0, 0)');
        assert.equal(await card.evaluate(node => getComputedStyle(node).transform), 'none');
      }
      await excerpt.click();
      const dialog = page.locator('.game-note-dialog[open]');
      await dialog.waitFor();
      assert.equal((await main.boundingBox())!.x, mainLeft);
      assert.equal(await dialog.locator('.game-note-body').innerText(), fullNote);
      assert.match((await dialog.getByRole('link', { name: '阅读关联文章' }).getAttribute('href'))!, /elden-ring-reflection/);
      assert.equal(await coverImage.evaluate(node => getComputedStyle(node).transform), 'none');
      assert.equal(await coverImage.evaluate(node => getComputedStyle(node).transitionDuration), '0s');
      await dialog.getByRole('button', { name: '关闭' }).click();
      await dialog.waitFor({ state: 'hidden' });
      assert.equal(new URL(page.url()).pathname, routes.games);
      assert.equal((await main.boundingBox())!.x, mainLeft);

      await page.route(new URL(routes.notes, baseURL).href, route => route.fulfill({ contentType: 'text/html', body: notes }));
      await visit(page, routes.notes);
      const shortNote = page.locator('#note-2026-12-08');
      const longEntry = page.locator(`#note-${longNote.id}`);
      const markdown = longEntry.locator('.note-markdown');
      const expand = longEntry.getByRole('button', { name: '展开', exact: true });
      await expand.waitFor();
      assert.equal(await shortNote.locator('.note-expand-btn').isVisible(), false);
      assert(await shortNote.locator('.note-markdown').evaluate(node => node.scrollHeight === node.clientHeight));
      const markdownMedia = page.locator(`#note-${markdownMediaNote.id}`);
      await markdownMedia.locator('.note-body > figure.media-figure img').waitFor();
      assert.equal(await markdownMedia.locator('.note-expand-btn').isVisible(), false);
      const collapsedHeight = await markdown.evaluate(node => node.clientHeight);
      assert(await markdown.evaluate(node => {
        const style = getComputedStyle(node);
        const clampLines = Number.parseFloat(style.getPropertyValue('--note-clamp-lines'));
        return node.scrollHeight > node.clientHeight
          && Math.abs(node.clientHeight - clampLines * parseFloat(style.lineHeight)) < 1
          && style.maskImage !== 'none';
      }), 'Collapsed note should clip to the configured line height with a fading edge');
      assert.equal(await expand.getAttribute('aria-expanded'), 'false');
      const media = longEntry.locator('.note-media-grid');
      assert((await media.boundingBox())!.y >= (await expand.boundingBox())!.y + (await expand.boundingBox())!.height);
      await expand.scrollIntoViewIfNeeded();
      await capture(page, `${label}-notes-long-collapsed`);
      await expand.click();
      const collapse = longEntry.getByRole('button', { name: '收起', exact: true });
      await collapse.waitFor();
      assert.equal(await collapse.getAttribute('aria-expanded'), 'true');
      assert(await markdown.evaluate((node, height) => node.scrollHeight === node.clientHeight && node.clientHeight > height, collapsedHeight));
      await capture(page, `${label}-notes-long-expanded`);
      await collapse.click();
      await expand.waitFor();
      assert.equal(await expand.getAttribute('aria-expanded'), 'false');
      assert.equal(await markdown.evaluate(node => node.clientHeight), collapsedHeight);
      if (!mobile && colorScheme === 'light') {
        await longEntry.getByRole('link', { name: '散步记录链接', exact: true }).focus();
        await collapse.waitFor();
        assert.equal(await collapse.getAttribute('aria-expanded'), 'true');
        assert(await markdown.evaluate(node => node.scrollTop === 0 && node.scrollHeight === node.clientHeight));
        await page.route(new URL(`/en${routes.notes}`, baseURL).href, route => route.fulfill({ contentType: 'text/html', body: englishNotes }));
        await visit(page, `/en${routes.notes}`);
        await longEntry.getByRole('button', { name: 'More', exact: true }).click();
        await longEntry.getByRole('button', { name: 'Less', exact: true }).click();
        await longEntry.getByRole('button', { name: 'More', exact: true }).waitFor();
      }

      }
      await page.route(new URL(routes.about, baseURL).href, route => route.fulfill({ contentType: 'text/html', body: about }));
      await page.route(new URL(routes.reading, baseURL).href, route => route.fulfill({ contentType: 'text/html', body: reading }));
      await page.route('**/api/comments/avatar/fixture', async route => {
        const result = await render(new Request(new URL('/assets/pine.jpg', baseURL)), options);
        return route.fulfill({ body: Buffer.from(await result.arrayBuffer()), contentType: 'image/jpeg' });
      });
      let allowGuest = true, turnstileRequests = 0, viaOpener = false;
      await page.context().route('https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit', route => {
        turnstileRequests++;
        return route.fulfill({ contentType: 'text/javascript', body: `window.turnstile = {
          render(slot, options) {
            if (window.failVerification) throw new Error('Fixture unavailable');
            const button = document.createElement('button');
            button.type = 'button'; button.textContent = '完成验证'; button.dataset.appearance = options.appearance;
            button.onclick = () => options.callback('fixture-token');
            window.fixtureVerificationError = options['error-callback'];
            slot.append(button); this.button = button; this.callback = options.callback; return 'widget';
          }, remove() { this.button.remove(); }, reset() {
            if (window.autoVerifyOnReset) setTimeout(this.callback, 0, 'fixture-token');
          }
        };` });
      });
      let viewer: { id: string; name: string; isOwner: boolean; notifyEmail: string } | null = null;
      let readingComments: Comment[] = [];
      let pausePage: Promise<void> | undefined, pausePost: Promise<void> | undefined, pauseDelete: Promise<void> | undefined;
      let pauseAuthRead: Promise<void> | undefined, pausePopup: Promise<void> | undefined;
      let pauseWrite: Promise<void> | undefined, beforeLogin: (() => void) | undefined;
      let authReadStarted: (() => void) | undefined;
      let losePostResponse = false, postStatus: number | undefined, pendingPost = false;
      const postedNonces = new Map<string, Comment>();
      await page.route('**/api/comments?*', async route => {
        const query = new URL(route.request().url()).searchParams;
        const list = query.get('thread') === 'page:about' ? comments : readingComments;
        const cursor = Number(query.get('cursor'));
        const limit = Number(query.get('limit')) || 30;
        const roots = list.filter(comment => !comment.parentId);
        const offset = cursor ? roots.findIndex(comment => Number(comment.id) > cursor) : 0;
        const pageRoots = offset < 0 ? [] : roots.slice(offset, offset + limit);
        const page = pageRoots.flatMap(root => [root, ...list.filter(comment => comment.parentId === root.id)]);
        const result = { config: { allowGuest, moderateGuest: false, providers: ['google','github','steam'], turnstileSiteKey: 'fixture' }, viewer,
          comments: page.map(comment => ({ ...comment, canDelete: !!viewer })),
          total: list.length, nextCursor: roots.length > offset + limit ? pageRoots.at(-1)?.id ?? null : null };
        if (cursor && pausePage) await pausePage;
        if (!cursor && limit !== 1 && viewer && pauseAuthRead) {
          authReadStarted?.(); authReadStarted = undefined;
          await pauseAuthRead;
        }
        await route.fulfill({ json: result }).catch(error => { if (!cursor && limit !== 1) throw error; });
      });
      await page.route('**/api/comments', async route => {
        const { name, body, replyToId, clientNonce } = route.request().postDataJSON();
        if (postStatus) {
          expectedCommentErrors.add(postStatus);
          return route.fulfill({ status: postStatus, json: {} });
        }
        const existing = postedNonces.get(clientNonce);
        if (existing) return route.fulfill({ json: { status: 'approved', comment: existing } });
        const comment = { id: String(Number(readingComments.at(-1)?.id ?? 99) + 1), name: viewer?.name ?? name, body, isOwner: false, canDelete: !!viewer,
          createdAt: Date.now(), parentId: replyToId, replyToName: replyToId ? readingComments[0].name : undefined };
        if (pendingPost) return route.fulfill({ json: { status: 'pending', comment } });
        if (pauseWrite) await pauseWrite;
        readingComments.push(comment);
        postedNonces.set(clientNonce, comment);
        if (pausePost) await pausePost;
        if (losePostResponse) { losePostResponse = false; return route.fulfill({ status: 201, body: '' }); }
        return route.fulfill({ json: { status: 'approved', comment } });
      });
      await page.route('**/api/comments/me', route => {
        viewer = { ...viewer!, name: route.request().postDataJSON().name }; return route.fulfill({ json: { viewer } });
      });
      await page.route('**/api/comments/logout', route => { viewer = null; return route.fulfill({ json: { ok: true } }); });
      await page.route(/\/api\/comments\/10[01]$/, async route => {
        const id = route.request().url().split('/').at(-1);
        if (pauseWrite) await pauseWrite;
        readingComments = readingComments.filter(comment => comment.id !== id && comment.parentId !== id);
        if (pauseDelete) await pauseDelete;
        return route.fulfill({ json: { ok: true } });
      });
      const githubAuth = async (route: Route) => {
        if (pausePopup) await pausePopup;
        beforeLogin?.(); beforeLogin = undefined;
        viewer = { id: 'fixture', name: '平台访客', isOwner: false, notifyEmail: 'platform@example.com' };
        const query = new URL(route.request().url()).searchParams;
        const popup = query.get('popup') === '1';
        const result = JSON.stringify({ attempt: query.get('attempt'), ok: true });
        const script = !popup ? 'location.replace(' + JSON.stringify(routes.reading + '#comments') + ')' : viaOpener
          ? 'opener.postMessage({type:"cairn-comment-auth",attempt:crypto.randomUUID(),ok:false},location.origin);opener.postMessage({type:"cairn-comment-auth",...' + result + '},location.origin);window.close()'
          : 'new BroadcastChannel("cairn-comment-auth").postMessage(' + result + ');window.close()';
        return route.fulfill({ contentType: 'text/html', body: '<script>' + script + '</script>' });
      };
      await page.context().route('**/api/comments/auth/github?*', githubAuth);
      await page.route('**/api/comments/auth/github?*', githubAuth);
      assert.equal((await page.goto(routes.about))?.status(), 200);
      const section = page.locator('.comments-section'), count = section.locator('.comments-count'), quick = section.locator('.comments-auth-quick');
      const main = section.locator('.comments-content > .comments-form:not(.comments-reply)');
      const reply = section.locator('.comments-reply');
      const submit = main.getByRole('button', { name: '发送', exact: true });
      await section.scrollIntoViewIfNeeded(); await submit.waitFor();
      assert.equal(await count.innerText(), String(comments.length));
      assert.equal(await quick.getByRole('button').count(), 3);
      const badge = section.locator('.comments-owner');
      assert.equal(await badge.innerText(), '松间作者');
      assert(await badge.evaluate(node => getComputedStyle(node).backgroundColor !== 'rgba(0, 0, 0, 0)' && getComputedStyle(node).fontSize === '12px'));
      assert.equal(turnstileRequests, 0);
      const avatars = section.locator('.comments-row .comments-avatar');
      await page.waitForFunction(count => [...document.querySelectorAll<HTMLImageElement>('.comments-row .comments-avatar')].length === count &&
        [...document.querySelectorAll<HTMLImageElement>('.comments-row .comments-avatar')].every(image => image.complete && image.naturalWidth > 0), comments.length);
      assert.equal(await avatars.first().getAttribute('src'), '/assets/pine.jpg');
      await page.waitForFunction(() => document.querySelectorAll('.comments-row .comments-avatar')[1]?.getAttribute('src')?.includes('/api/comments/avatar/fixture'));
      assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      await capture(page, `${label}-comments`);
      if (commentsOnly) {
        const rows = section.locator('.comments-row');
        for (const i of [0, 2]) {
          await rows.nth(i).getByRole('button', { name: '回复', exact: true }).click();
          assert.equal(await reply.count(), 1);
          assert.equal(await rows.nth(i).locator('.comments-reply').count(), 1);
        }
        await reply.getByRole('button', { name: '取消' }).click();
        await reply.waitFor({ state: 'detached' });
      }
      const requestsBeforeReading = turnstileRequests;
      await page.goto(routes.reading); await section.scrollIntoViewIfNeeded(); await submit.waitFor();
      assert.equal(turnstileRequests, requestsBeforeReading);
      assert(await count.isHidden());
      const name = main.getByPlaceholder('昵称', { exact: true }), email = main.getByPlaceholder('邮箱（接收回复，不公开）', { exact: true });
      const input = main.locator('textarea');
      assert(await submit.isDisabled());
      const singleLine = (await input.boundingBox())!.height;
      assert(Math.abs(singleLine - (await name.boundingBox())!.height) < 2);
      assert.equal(await input.evaluate(node => getComputedStyle(node).resize), 'none');
      await input.fill('第一行\n第二行');
      assert((await input.boundingBox())!.height > singleLine);
      await input.fill('增高\n'.repeat(30));
      assert.equal((await input.boundingBox())!.height, 240);
      await name.fill('游客'); await email.fill('guest@example.com'); await input.fill('游客直接留言');
      const verify = main.getByRole('button', { name: '完成验证' });
      await verify.waitFor();
      assert.equal(turnstileRequests, requestsBeforeReading + 1);
      assert(await submit.isDisabled());
      assert.equal(await verify.getAttribute('data-appearance'), 'interaction-only');
      assert((await verify.boundingBox())!.x < (await submit.boundingBox())!.x);
      await verify.click();
      await submit.click(); await section.getByText('游客直接留言', { exact: true }).waitFor();
      await count.filter({ hasText: /^1$/ }).waitFor();
      await verify.waitFor({ state: 'detached' });
      assert.equal((await input.boundingBox())!.height, singleLine);
      if (!mobile && colorScheme === 'light') {
        const text = reply.locator('textarea');
        const row = section.locator('[data-comment-id="100"]');
        const replyButton = row.getByRole('button', { name: '回复', exact: true });
        await replyButton.click();
        assert.equal(await row.locator('.comments-reply').count(), 1);
        assert.equal(await reply.getByPlaceholder('昵称', { exact: true }).inputValue(), '游客');
        await reply.getByPlaceholder('昵称', { exact: true }).fill('新游客');
        assert.equal(await name.inputValue(), '新游客');
        await reply.getByRole('button', { name: '完成验证' }).waitFor();
        await text.press('Escape');
        await reply.waitFor({ state: 'detached' });
        assert(await replyButton.evaluate(node => node === document.activeElement));
        await input.fill('主框草稿');
        await replyButton.click();
        await text.fill('登录后再发送');
        const buttons = async (container: typeof reply, primary: string) => {
          const cancel = container.getByRole('button', { name: '取消' });
          assert(await cancel.evaluate(node => getComputedStyle(node).borderWidth === '1px' && getComputedStyle(node).backgroundColor !== 'rgba(0, 0, 0, 0)'));
          assert.equal((await cancel.boundingBox())!.height, (await container.getByRole('button', { name: primary }).boundingBox())!.height);
        };
        await buttons(reply, '发送');
        const signIn = quick.getByRole('button', { name: 'GitHub' });
        await signIn.scrollIntoViewIfNeeded();
        const url = page.url(), scroll = await page.evaluate(() => scrollY);
        const loginPopup = page.waitForEvent('popup');
        await signIn.click(); await loginPopup;
        await quick.getByRole('button', { name: '平台访客' }).waitFor();
        assert.equal(page.url(), url);
        assert.equal(await page.evaluate(() => scrollY), scroll);
        assert.equal(await input.inputValue(), '主框草稿');
        assert.equal(await text.inputValue(), '登录后再发送');
        assert(await name.isHidden());
        assert(await reply.getByPlaceholder('昵称', { exact: true }).isHidden());
        await quick.getByRole('button', { name: '平台访客' }).click();
        const popup = section.locator('.comments-name-popover');
        await buttons(popup, '保存');
        await popup.locator('input').fill('新昵称'); await popup.getByRole('button', { name: '保存' }).click();
        await quick.getByRole('button', { name: '新昵称' }).waitFor();
        await reply.getByRole('button', { name: '发送' }).click(); await section.getByText('登录后再发送', { exact: false }).waitFor();
        await reply.waitFor({ state: 'detached' });
        assert.equal(await section.locator('.comments-child').count(), 1);
        page.once('dialog', dialog => dialog.accept());
        await section.locator('.comments-row').first().getByRole('button', { name: '删除' }).click();
        await count.waitFor({ state: 'hidden' });
        await quick.getByRole('button', { name: '退出' }).click(); await name.waitFor();
        allowGuest = false; await page.reload(); await section.scrollIntoViewIfNeeded();
        await section.getByText('登录后留下你的想法').waitFor();
        assert(await name.isHidden()); assert.equal(await quick.getByRole('button').count(), 0);
        allowGuest = true;
        if (commentsOnly) {
          readingComments = [{ ...comments[2], id: '100' }];
          allowGuest = false;
          await page.reload(); await section.scrollIntoViewIfNeeded();
          await row.getByRole('button', { name: '回复', exact: true }).click();
          assert.equal(await reply.count(), 0);
          const requiredLogin = section.locator('.comments-login').getByRole('button', { name: 'GitHub' });
          await requiredLogin.click();
          await row.locator('.comments-reply textarea').waitFor();
          await reply.getByRole('button', { name: '取消' }).click();
          await quick.getByRole('button', { name: '退出' }).click();
          await requiredLogin.waitFor();

          const more = section.getByRole('button', { name: '加载更多' });
          const laterRow = section.locator('[data-comment-id="130"]');
          readingComments = Array.from({ length: 125 }, (_, index) => ({ ...comments[2], id: String(index + 100), body: '评论 ' + index }));
          allowGuest = true;
          await page.reload(); await section.scrollIntoViewIfNeeded();
          await more.click(); await laterRow.waitFor();
          await laterRow.getByRole('button', { name: '回复', exact: true }).click();
          await reply.getByPlaceholder('昵称', { exact: true }).fill('后页游客');
          await text.fill('分页时正在回复');
          const replySend = reply.getByRole('button', { name: '发送' });
          const replyVerify = reply.getByRole('button', { name: '完成验证' });
          await replyVerify.click();
          const widget = await replyVerify.elementHandle();
          await more.click(); await section.getByText('评论 64', { exact: true }).waitFor();
          assert(await widget!.evaluate(node => node.isConnected));
          assert(await replySend.isEnabled());
          await more.click(); await section.getByText('评论 119', { exact: true }).waitFor();
          await more.click(); await section.getByText('评论 124', { exact: true }).waitFor();
          await reply.getByRole('button', { name: '取消' }).click();

          await input.fill('弹窗被拦时保留主框草稿');
          const restoredRow = section.locator('[data-comment-id="224"]');
          await restoredRow.getByRole('button', { name: '回复', exact: true }).click();
          await text.fill('弹窗被拦时保留回复草稿');
          beforeLogin = () => readingComments.unshift({ ...comments[2], id: '99', body: '登录期间批准的旧评论', createdAt: comments[2].createdAt - 1 });
          await page.evaluate(() => { window.open = () => null; });
          await quick.getByRole('button', { name: 'GitHub' }).click();
          await page.waitForURL('**/#comments');
          await quick.getByRole('button', { name: '平台访客' }).waitFor();
          assert.equal(await input.inputValue(), '弹窗被拦时保留主框草稿');
          assert.equal(await restoredRow.locator('.comments-reply textarea').inputValue(), '弹窗被拦时保留回复草稿');
          assert.equal(await section.getByText('评论 124', { exact: true }).count(), 1);
          assert.equal(await section.getByText('登录期间批准的旧评论', { exact: true }).count(), 1);
          assert.equal(await page.locator('html').evaluate(node => getComputedStyle(node).scrollBehavior), 'auto');

          viewer = null; postStatus = 401;
          await replySend.click();
          await name.waitFor();
          const localStatus = restoredRow.getByRole('status');
          await localStatus.filter({ hasText: '登录已失效' }).waitFor();
          assert.equal(await text.inputValue(), '弹窗被拦时保留回复草稿');
          await page.evaluate(() => Object.assign(window, { failVerification: true }));
          await text.fill('在评论下显示反馈');
          await localStatus.filter({ hasText: '验证暂时不可用' }).waitFor();
          await page.evaluate(() => Object.assign(window, { failVerification: false }));
          await text.fill('验证后重试');
          await replyVerify.click();
          await page.evaluate(() => (window as unknown as { fixtureVerificationError(): void }).fixtureVerificationError());
          await localStatus.filter({ hasText: '验证暂时不可用' }).waitFor();
          assert(await replySend.isDisabled());
          await replyVerify.click();
          postStatus = 500;
          await page.evaluate(() => Object.assign(window, { autoVerifyOnReset: true }));
          await replySend.click();
          await page.waitForFunction(() => document.querySelector<HTMLButtonElement>('.comments-reply .comments-send')?.disabled === false);
          await localStatus.filter({ hasText: '发送失败，请重试' }).waitFor();
          assert.equal(await text.inputValue(), '验证后重试');
          postStatus = undefined; pendingPost = true;
          await replySend.click();
          await reply.waitFor({ state: 'detached' });
          await localStatus.filter({ hasText: '留言已提交，等待审核' }).waitFor();
          pendingPost = false;

          await input.fill('主框发送失败后自动验证');
          await verify.click();
          postStatus = 500;
          await submit.click();
          await page.waitForFunction(() => document.querySelector<HTMLButtonElement>('.comments-content > .comments-form:not(.comments-reply) .comments-send')?.disabled === false);
          await section.locator('.comments-content > .comments-notice').filter({ hasText: '发送失败，请重试' }).waitFor();
          assert.equal(await input.inputValue(), '主框发送失败后自动验证');
          postStatus = undefined;
          await page.evaluate(() => Object.assign(window, { autoVerifyOnReset: false }));

          const waitingPost = Promise.withResolvers<void>();
          const waitingPopup = Promise.withResolvers<void>();
          const waitingAuth = Promise.withResolvers<void>();
          pauseWrite = waitingPost.promise; pausePopup = waitingPopup.promise; pauseAuthRead = waitingAuth.promise;
          await input.fill('发表期间完成登录');
          await verify.click();
          const guestPost = page.waitForRequest(request => request.method() === 'POST' && request.url().endsWith('/api/comments'));
          await submit.click(); await guestPost;
          const opening = page.context().waitForEvent('request', { predicate: request => request.url().includes('/auth/github?') });
          await quick.getByRole('button', { name: 'GitHub' }).click();
          const attempt = new URL((await opening).url()).searchParams.get('attempt');
          assert(attempt);
          await page.evaluate(async () => {
            const channel = new BroadcastChannel('cairn-comment-auth');
            channel.postMessage({ attempt: crypto.randomUUID(), ok: false });
            channel.close();
          });
          const authRead = Promise.withResolvers<void>();
          authReadStarted = authRead.resolve;
          waitingPopup.resolve(); pausePopup = undefined;
          await authRead.promise;
          waitingPost.resolve(); pauseWrite = undefined;
          await section.getByText('发表期间完成登录', { exact: true }).waitFor();
          waitingAuth.resolve(); pauseAuthRead = undefined;
          await quick.getByRole('button', { name: '平台访客' }).waitFor();
          assert.equal(await section.getByText('登录失败，请重试', { exact: true }).count(), 0);
          assert.equal(await section.getByText('发表期间完成登录', { exact: true }).count(), 1);

          const waitingDelete = Promise.withResolvers<void>();
          pauseWrite = waitingDelete.promise;
          page.once('dialog', dialog => dialog.accept());
          const deleting = page.waitForRequest(request => request.method() === 'DELETE' && request.url().endsWith('/101'));
          await section.locator('[data-comment-id="101"]').getByRole('button', { name: '删除' }).click();
          await deleting;
          await quick.getByRole('button', { name: '退出' }).click(); await name.waitFor();
          const waitingDeleteAuth = Promise.withResolvers<void>();
          pauseAuthRead = waitingDeleteAuth.promise;
          const deleteAuthRead = Promise.withResolvers<void>();
          authReadStarted = deleteAuthRead.resolve;
          await quick.getByRole('button', { name: 'GitHub' }).click();
          await deleteAuthRead.promise;
          waitingDelete.resolve(); pauseWrite = undefined;
          await section.getByText('评论 1', { exact: true }).waitFor({ state: 'detached' });
          waitingDeleteAuth.resolve(); pauseAuthRead = undefined;
          await quick.getByRole('button', { name: '平台访客' }).waitFor();
          await count.filter({ hasText: /^126$/ }).waitFor();
          assert.equal(await section.getByText('评论 1', { exact: true }).count(), 0);
          await quick.getByRole('button', { name: '退出' }).click(); await name.waitFor();

          readingComments = [];
          await page.goto(routes.reading); await section.scrollIntoViewIfNeeded();
          await quick.getByRole('button', { name: 'GitHub' }).waitFor();
          assert(await count.isHidden());
          readingComments = Array.from({ length: 35 }, (_, index) => ({ ...comments[2], id: String(index + 100), body: '外部评论 ' + index }));
          await quick.getByRole('button', { name: 'GitHub' }).click();
          await quick.getByRole('button', { name: '平台访客' }).waitFor();
          assert.equal(await count.innerText(), '35');
          await section.getByText('外部评论 0', { exact: true }).waitFor();
          await more.click(); await section.getByText('外部评论 34', { exact: true }).waitFor();
          await quick.getByRole('button', { name: '退出' }).click(); await name.waitFor();
          readingComments = readingComments.filter(comment => comment.id !== '100');
          readingComments.push({ ...comments[2], id: '135', parentId: '101', body: '其他访客的新回复' });
          await quick.getByRole('button', { name: 'GitHub' }).click();
          await quick.getByRole('button', { name: '平台访客' }).waitFor();
          await section.getByText('其他访客的新回复', { exact: true }).waitFor();
          assert.equal(await section.getByText('外部评论 0', { exact: true }).count(), 0);
          await quick.getByRole('button', { name: '退出' }).click(); await name.waitFor();

          await input.fill('原主框草稿');
          await section.locator('[data-comment-id="134"]').getByRole('button', { name: '回复', exact: true }).click();
          await text.fill('原回复对象被删时保留的草稿');
          beforeLogin = () => { readingComments = readingComments.filter(comment => comment.id !== '134'); };
          await page.evaluate(() => { window.open = () => null; });
          await quick.getByRole('button', { name: 'GitHub' }).click();
          await page.waitForURL('**/#comments');
          await quick.getByRole('button', { name: '平台访客' }).waitFor();
          await reply.getByRole('status').filter({ hasText: '原回复对象已不可用' }).waitFor();
          assert.equal(await input.inputValue(), '原主框草稿');
          assert.equal(await text.inputValue(), '原回复对象被删时保留的草稿');
          assert(await replySend.isDisabled());
          await text.fill('补充原回复草稿');
          await page.reload(); await section.scrollIntoViewIfNeeded();
          await reply.getByRole('status').filter({ hasText: '原回复对象已不可用' }).waitFor();
          assert.equal(await text.inputValue(), '补充原回复草稿');
          await section.locator('[data-comment-id="101"]').getByRole('button', { name: '回复', exact: true }).click();
          assert.equal(await section.locator('[data-comment-id="101"] .comments-reply textarea').inputValue(), '补充原回复草稿');
          assert(await replySend.isEnabled());
          assert.equal(await input.inputValue(), '原主框草稿');
          await reply.getByRole('button', { name: '取消' }).click();
          await quick.getByRole('button', { name: '退出' }).click(); await name.waitFor();

          viaOpener = true;
          readingComments = Array.from({ length: 35 }, (_, index) => ({ ...comments[2], id: String(index + 100), body: '评论 ' + index }));
          await page.goto(routes.reading);
          await section.scrollIntoViewIfNeeded();
          await quick.getByRole('button', { name: 'GitHub' }).click();
          await quick.getByRole('button', { name: '平台访客' }).waitFor();
          async function slowPage() {
            const { promise, resolve } = Promise.withResolvers<void>();
            pausePage = promise;
            const started = page.waitForRequest('**/api/comments?*cursor=*');
            await more.click(); await started;
            return () => { resolve(); pausePage = undefined; };
          }
          const releaseDelete = await slowPage();
          page.once('dialog', dialog => dialog.accept());
          await section.locator('[data-comment-id="100"]').getByRole('button', { name: '删除' }).click();
          await section.getByText('评论 0', { exact: true }).waitFor({ state: 'detached' });
          releaseDelete();

          const { promise, resolve } = Promise.withResolvers<void>();
          pausePost = promise;
          const releasePost = await slowPage();
          await input.fill('分页时发布');
          const posted = page.waitForRequest(request => request.method() === 'POST' && request.url().endsWith('/api/comments'));
          await submit.click(); await posted;
          await input.fill('等待时继续写');
          resolve(); pausePost = undefined;
          await section.getByText('分页时发布', { exact: true }).waitFor();
          assert.equal(await input.inputValue(), '等待时继续写');
          releasePost();

          const releaseLogout = await slowPage();
          await quick.getByRole('button', { name: '退出' }).click(); await name.waitFor();
          releaseLogout();
          await more.click();
          await section.getByText('评论 34', { exact: true }).waitFor();
          assert(await name.isVisible());
          assert.equal(await section.getByRole('button', { name: '删除' }).count(), 0);
          assert.equal(await section.getByText('分页时发布', { exact: true }).count(), 1);
          assert.equal(await section.getByText('评论 0', { exact: true }).count(), 0);

          readingComments = Array.from({ length: 65 }, (_, index) => ({ ...comments[2], id: String(index + 100), body: '评论 ' + index }));
          await page.reload(); await section.scrollIntoViewIfNeeded();
          await quick.getByRole('button', { name: 'GitHub' }).click();
          await quick.getByRole('button', { name: '平台访客' }).waitFor();
          async function holdWrite(method: 'POST' | 'DELETE', click: () => Promise<void>) {
            const { promise, resolve } = Promise.withResolvers<void>();
            if (method === 'POST') pausePost = promise; else pauseDelete = promise;
            const path = method === 'POST' ? '/api/comments' : '/api/comments/101';
            const started = page.waitForRequest(request => request.method() === method && new URL(request.url()).pathname === path);
            await click(); await started;
            return () => { resolve(); pausePost = pauseDelete = undefined; };
          }
          await input.fill('在第三页的新评论');
          const finishPost = await holdWrite('POST', () => submit.click());
          await more.click();
          await count.filter({ hasText: /^66$/ }).waitFor();
          finishPost();
          await section.getByText('在第三页的新评论', { exact: true }).waitFor();
          assert.equal(await count.innerText(), '66');
          assert.equal(await section.getByText('评论 59', { exact: true }).count(), 1);

          page.once('dialog', dialog => dialog.accept());
          const finishDelete = await holdWrite('DELETE', () => section.locator('[data-comment-id="101"]').getByRole('button', { name: '删除' }).click());
          await more.click();
          await count.filter({ hasText: /^65$/ }).waitFor();
          finishDelete();
          await section.getByText('评论 1', { exact: true }).waitFor({ state: 'detached' });
          assert.equal(await count.innerText(), '65');
          assert.equal(await section.getByText('评论 64', { exact: true }).count(), 1);

          losePostResponse = true;
          await input.fill('已入库但响应丢失');
          await submit.click();
          await section.getByText('发送失败，请重试', { exact: true }).waitFor();
          assert.equal(await input.inputValue(), '已入库但响应丢失');
          await input.fill('修改后重新发送');
          await submit.click();
          await section.getByText('修改后重新发送', { exact: true }).waitFor();
          await count.filter({ hasText: /^67$/ }).waitFor();
          assert.deepEqual(readingComments.slice(-2).map(comment => comment.body), ['已入库但响应丢失', '修改后重新发送']);
        }
      }
      if (commentsOnly) { await page.context().close(); continue; }
      if (!mobile) {
        await page.setViewportSize({ width: 1100, height: viewport.height });
        await useClassicScrollbar(page);
        const title = page.locator('.article-title');
        const titleLeft = (await title.boundingBox())!.x;
        const contents = page.getByRole('dialog', { name: '目录' });
        await page.locator('.nav-tools .reading-toc-toggle').click();
        await contents.waitFor();
        assert.equal((await title.boundingBox())!.x, titleLeft);
        await contents.getByRole('button', { name: '关闭' }).click();
        await contents.waitFor({ state: 'hidden' });
        assert.equal((await title.boundingBox())!.x, titleLeft);
      }
      const customCss = themeCss({ version: 1 }) + '@media (max-width: 640px) { :root { --text-ui: 15px; --text-reading: 18px; } }';
      await page.locator('#cairn-appearance').evaluate((node, css) => { node.textContent = css; }, customCss);
      assert(await page.locator('.reading-page .prose').evaluate((node, mobile) => {
        const { fontFamily, fontSize } = getComputedStyle(node);
        return fontFamily.includes('Noto Serif SC Variable') && fontSize === (mobile ? '18px' : '17.5px');
      }, mobile));
      assert.equal(await page.locator('.back-btn').evaluate(node => getComputedStyle(node).fontSize), mobile ? '15px' : '14.5px');

      await page.context().close();
    }
  }
}

async function checkHomeCover() {
  const content = loadContent(exampleContentDirectory);
  const { render } = await ensureSiteEngine();
  const options = { content, siteUrl: baseURL, previewMode: false, studioCanvas: false };
  const page = await open({ viewport: { width: 1920, height: 1080 }, colorScheme: 'dark' });
  await page.route(baseURL + '/**', async route => {
    const url = new URL(route.request().url());
    if (url.pathname.startsWith('/_astro/')) {
      const file = join(engineClientDirectory, '_astro', url.pathname.split('/').at(-1)!);
      return route.fulfill({ body: await readFile(file), contentType: lookup(file) || 'application/octet-stream' });
    }
    const response = await render(new Request(url), options);
    return route.fulfill({ status: response.status, headers: Object.fromEntries(response.headers), body: Buffer.from(await response.arrayBuffer()) });
  });
  await page.addInitScript(() => localStorage.setItem('cairn-theme', 'dark'));
  await page.goto('/');
  await page.evaluate(() => document.fonts.ready);
  assert.equal(await page.locator('html').getAttribute('data-theme'), 'light');
  const hero = await page.locator('.home-hero').boundingBox();
  const image = await page.locator('.hero-portrait').boundingBox();
  assert(hero && image && Math.abs(image.width - image.height) < 1 && hero.height >= 864);
  const axis = await page.locator('.hero-copy').boundingBox();
  const header = await page.locator('.brand-btn').boundingBox();
  assert(axis && header && Math.abs(axis.x - header.x) < 1);
  assert(await page.locator('.nav-divider').isVisible());
  assert.equal(await page.locator('.main-wrap').evaluate(node => getComputedStyle(node).width), '908px');
  assert.equal(await page.locator('.home-below-fold').getAttribute('data-home-reveal'), 'armed');
  await page.mouse.wheel(0, 80);
  await page.waitForFunction(() => document.querySelector('.home-below-fold')?.getAttribute('data-home-reveal') === 'revealed');
  await page.goto('/?hash-test=1#missing');
  assert.equal(await page.locator('.home-below-fold').getAttribute('data-home-reveal'), null);
  await page.goto('/');
  await page.addStyleTag({ content: '.home-hero { min-height: 0; padding: 0; } .home-below-fold { height: 1px; overflow: hidden; }' });
  assert(await page.evaluate(() => document.documentElement.scrollHeight <= innerHeight));
  await page.mouse.wheel(0, 1);
  await page.waitForFunction(() => document.querySelector('.home-below-fold')?.getAttribute('data-home-reveal') === 'revealed');
  content.site.name = '松间漫步与山水之间的漫长生活记录';
  await page.setViewportSize({ width: 320, height: 844 });
  await page.goto('/');
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  content.site.sections = { ...content.site.sections, projects: { enabled: true, navPosition: 'header' }, about: { enabled: true, navPosition: 'header' } };
  await page.setViewportSize({ width: 568, height: 320 });
  await page.goto('/');
  await page.locator('.mobile-menu-btn').click();
  const menu = page.locator('#mobile-menu');
  assert.equal(await menu.locator('.nav-link').count(), 6);
  const scroll = menu.locator('.paper-dialog-scroll');
  assert(await scroll.evaluate(node => node.scrollHeight > node.clientHeight));
  await menu.locator('#langToggle').scrollIntoViewIfNeeded();
  assert(await scroll.evaluate(node => node.scrollTop > 0));
  await menu.locator('#langToggle').click();
  await page.waitForURL('/en/');
  assert.equal(await page.locator('#langToggle').count(), 1);
  await page.setViewportSize({ width: 900, height: 844 });
  await page.waitForFunction(() => !!document.querySelector('.site-header #langToggle'));
  content.site.hero = undefined;
  await page.goto('/');
  assert.equal(await page.locator('.hero-portrait').count(), 0);
  assert.equal(await page.locator('.hero-avatar').count(), 1);
  content.site.bilingual = false;
  await page.setViewportSize({ width: 1920, height: 1080 });
  for (const path of [routes.home, routes.reading]) {
    await page.goto(path);
    await page.evaluate(() => document.fonts.ready);
    assert(!await page.locator('.nav-divider').isVisible());
    assert(!await page.locator('.nav-tools').isVisible());
    assert(await page.locator('.nav-links .nav-link').last().evaluate(node => {
      const range = document.createRange();
      range.selectNodeContents(node);
      const main = document.querySelector('.main-wrap')!;
      const axisRight = main.getBoundingClientRect().right - parseFloat(getComputedStyle(main).paddingRight);
      return Math.abs(range.getBoundingClientRect().right - axisRight) < 1;
    }), '纯中文主导航末项文字应贴齐内容右轴');
  }
  await page.setViewportSize({ width: 1180, height: 900 });
  assert(!await page.locator('.nav-divider').isVisible());
  assert(!await page.locator('.nav-tools').isVisible());
  await page.setViewportSize({ width: 1100, height: 900 });
  assert(await page.locator('.nav-divider').isVisible());
  await page.locator('.nav-tools .reading-toc-toggle').click();
  await page.getByRole('dialog', { name: '目录' }).getByRole('button', { name: '关闭' }).click();
  await page.setViewportSize({ width: 680, height: 900 });
  assert(!await page.locator('.nav-divider').isVisible());
  assert(await page.locator('.nav-tools .reading-toc-toggle').isVisible());
  assert(await page.locator('.mobile-menu-btn').isVisible());
  await page.setViewportSize({ width: 1920, height: 1080 });
  await visit(page, routes.games);
  assert(await page.locator('.goty-kicker').first().evaluate(node => Math.abs(parseFloat(getComputedStyle(node).fontSize) - 18) < 0.05));
  await visit(page, routes.gallery);
  assert.equal(await page.locator('.album-grid').evaluate(node => getComputedStyle(node).gridTemplateColumns), '418px 418px');
  await visit(page, routes.album);
  assert.equal((await page.locator('.photo-essay-prose > figure').first().boundingBox())!.width, 860);
  await page.setViewportSize({ width: 2560, height: 1440 });
  assert.equal(await page.locator('.main-wrap').evaluate(node => getComputedStyle(node).width), '968px');
  await page.context().close();
  assert.deepEqual(errors, []);
}

try {
  if (process.argv.includes('--home-cover')) {
    await checkHomeCover();
    console.log('Public home cover passed.');
  } else {
  if (!commentsOnly) {
  for (const colorScheme of ['light', 'dark'] as const) {
    const page = await open({ viewport: { width: 1920, height: 1080 }, colorScheme, permissions: ['clipboard-read', 'clipboard-write'] });
    let homeAxis = 0;
    for (const [name, path] of Object.entries(routes)) {
      await visit(page, path);
      assert.equal(await page.locator('html').getAttribute('data-theme'), 'light');
      if (['home', 'writing', 'games', 'gallery', 'notes'].includes(name)) {
        const { x } = (await page.locator('h1').boundingBox())!;
        if (name === 'home') homeAxis = x;
        assert(Math.abs(x - homeAxis) < 1, `${name} 的标题应与首页左轴对齐`);
        for (const selector of ['.header-inner', '.main-wrap', '.site-footer']) {
          const stage = await page.locator(selector).evaluate(node => {
            const { width, paddingLeft, paddingRight } = getComputedStyle(node);
            return { width, paddingLeft, paddingRight, x: node.getBoundingClientRect().x };
          });
          assert.deepEqual({ ...stage, x: Math.abs(stage.x + 24 - x) < 1 }, { width: '908px', paddingLeft: '24px', paddingRight: '24px', x: true });
        }
        if (name !== 'home') assert.equal(await page.locator('.nav-link.active').evaluate(node => getComputedStyle(node).fontWeight), '400');
      }
      await capture(page, `1920-${colorScheme}-${name}`, ['home', 'reading', 'games', 'album'].includes(name));
    }

    await visit(page, '/');
    assert.equal(await page.locator('.hero-greeting').evaluate(node => getComputedStyle(node).fontWeight), '450');
    const portrait = page.locator('img.hero-portrait').first();
    assert.equal(await portrait.getAttribute('alt'), '');
    assert.equal(await page.locator('.now-signal-item:first-child .signal-dot').count(), 1);
    assert.equal(await page.locator('.now-signal-item .signal-dot').count(), await page.locator('.now-signal-item').count());
    assert.equal(await page.locator('.post-row').getByText(/约 \d+ 分钟/).count(), 0);
    assert.equal(await page.locator('.home-game-card .status-dot').count(), 0);
    for (const selector of ['.home-game-card:has(img)', '.home-albums-row .album-cover-card:has(img)']) {
      const card = page.locator(selector).first();
      await card.hover();
      assert.equal(await card.evaluate(node => getComputedStyle(node).transform), 'none');
      await page.waitForFunction(selector => getComputedStyle(document.querySelector(`${selector} img`)!).transform === 'matrix(1.02, 0, 0, 1.02, 0, 0)', selector);
    }
    const signal = page.locator('.now-signal-item').first().locator('a.signal-highlight');
    assert.equal(await signal.innerText(), '《星际拓荒》');
    assert.equal(await signal.getAttribute('href'), '/writing/outer-wilds-reflection/');
    assert.equal(await page.locator('.now-signal-item').first().innerText(), '最近在重玩《星际拓荒》');
    await page.evaluate(() => window.scrollTo({ top: 0, behavior: 'instant' }));
    await page.locator('#homeEmailBtn').click();
    assert.equal(await page.evaluate(() => navigator.clipboard.readText()), 'hello@cairn.example');
    await page.locator('#emailInlineStatus.visible').waitFor();
    if (colorScheme === 'light') await capture(page, '1920-light-email-copied');
    const nextTheme = 'light';
    await page.waitForFunction(theme => document.documentElement.dataset.theme === theme, nextTheme);
    assert.equal(await portrait.getAttribute('alt'), '');
    await page.locator('#langToggle').click();
    await page.waitForURL('/en/');
    await page.getByRole('heading', { level: 1, name: /^Hi, welcome/ }).waitFor();
    assert.equal(await page.locator('html').getAttribute('data-theme'), nextTheme);
    assert.match(await page.locator('h1').innerText(), /^Hi, welcome/);
    const englishSignal = page.locator('.now-signal-item').first().locator('a.signal-highlight');
    assert.equal(await englishSignal.innerText(), 'Outer Wilds');
    assert.equal(await englishSignal.getAttribute('href'), '/en/writing/outer-wilds-reflection/');
    await englishSignal.click();
    await page.waitForURL('/en/writing/outer-wilds-reflection/');

    await visit(page, routes.writing);
    for (const thumb of await page.locator('.post-row').all().then(rows => rows.slice(0, 6))) {
      const image = thumb.locator('.post-thumb');
      if (await image.count()) assert.equal(await image.getAttribute('loading'), null);
    }
    assert.equal(await page.locator('.post-row').getByText(/约 \d+ 分钟/).count(), 0);
    await page.locator('[data-filter="game"]').click();
    assert.equal(await page.locator('.post-row:visible').count(), 3);
    await page.locator('.post-row:visible').first().hover();
    await capture(page, `1920-${nextTheme}-writing-filter-hover`);
    await page.locator('[data-filter="all"]').first().click();
    await page.getByRole('link', { name: /为什么我重新搭了/ }).click();
    await page.locator('.article-meta-row').getByText(/约 \d+ 分钟/).waitFor();
    await page.locator('.article-meta-row').getByText('折腾', { exact: true }).waitFor();
    assert.equal(await page.locator('.article-meta-row time').count(), 1);
    assert.deepEqual(await page.locator('.article-header > *').evaluateAll(nodes => nodes.map(node => node.className)),
      ['article-title', 'article-subtitle', 'article-meta-row']);
    assert(await page.locator('.reading-page .prose').evaluate(async node => {
      await document.fonts.ready;
      const { fontSize, fontFamily, fontWeight } = getComputedStyle(node);
      const fonts = [...document.fonts];
      return node.clientWidth === 700 && fontSize === '17.5px' && fontWeight === '490'
        && fontFamily.includes('Newsreader Variable') && fontFamily.includes('Noto Serif SC Variable') && !fontFamily.includes('Zhuque Fangsong')
        && fonts.some(font => font.family.includes('Inter') && font.status === 'loaded')
        && fonts.some(font => font.family.includes('Noto Serif SC Variable') && font.status === 'loaded')
        && !fonts.some(font => font.family.includes('Zhuque Fangsong'));
    }));
    assert(await page.locator('.article-title').evaluate(node => {
      const { fontSize, fontWeight } = getComputedStyle(node);
      return fontSize === '30px' && fontWeight === '600';
    }));
    const back = page.locator('.reading-tools .back-btn');
    await page.mouse.move(0, 0);
    await page.waitForFunction(() => getComputedStyle(document.querySelector('.reading-tools .back-btn')!, '::after').width === '14px');
    await back.hover();
    await page.waitForFunction(() => {
      const link = document.querySelector('.reading-tools .back-btn')!;
      return Math.abs(parseFloat(getComputedStyle(link, '::after').width) - link.getBoundingClientRect().width) < 1;
    });
    await page.mouse.move(0, 0);
    assert.deepEqual(await page.locator('.reading-col > article > :not(script)').evaluateAll(nodes => nodes.map(node => node.className)),
      ['article-header', 'prose']);
    await page.locator('.side-toc').hover();
    await page.waitForFunction(() => getComputedStyle(document.querySelector('.toc-panel')!).opacity === '1');
    await capture(page, `1920-${nextTheme}-reading-toc`);
    await page.locator('.side-toc .toc-item-btn').nth(1).click();
    await page.waitForFunction(() => document.querySelectorAll('.side-toc .toc-item-btn')[1].getAttribute('aria-current') === 'location');
    const code = page.locator('figure.code-block');
    await code.waitFor();
    assert.match(await code.locator('figcaption').innerText(), /site\/src\/views\/Reading\.astro/);
    assert((await code.locator('pre.shiki code .line').count()) > 1);
    await code.hover();
    await code.getByRole('button').click();
    await code.getByRole('button', { name: '已复制' }).waitFor();
    assert.match(await page.evaluate(() => navigator.clipboard.readText()), /resolveTranslation/);
    if (colorScheme === 'light') await capture(page, '1920-dark-code-copy');
    const tocLinks = page.locator('.side-toc .toc-item-btn');
    for (const index of [0, 2]) {
      await page.locator('.side-toc').hover();
      const link = tocLinks.nth(index);
      await link.click();
      assert.equal(new URL(page.url()).hash, await link.getAttribute('href'));
    }
    await page.goBack();
    await page.waitForURL('/writing/');
    await page.getByRole('link', { name: /为什么我重新搭了/ }).click();
    await page.waitForURL(routes.reading);
    await back.focus();
    await page.evaluate(() => window.scrollTo({ top: 0, behavior: 'instant' }));
    await page.waitForFunction(() => !document.body.hasAttribute('data-header-hidden'));
    await page.evaluate(() => window.scrollTo({ top: 320, behavior: 'instant' }));
    await page.waitForFunction(() => document.querySelector('.site-header')!.getBoundingClientRect().bottom < 1);
    await page.keyboard.press('Shift+Tab');
    assert.equal(await page.locator('#langToggle').evaluate(node => node === document.activeElement), true);
    await page.waitForFunction(() => document.querySelector('.site-header')!.getBoundingClientRect().top >= -1);
    await page.evaluate(() => window.scrollTo({ top: 0, behavior: 'instant' }));
    await page.locator('#langToggle').click();
    await page.waitForURL(`/en${routes.reading}`);

    await visit(page, routes.games);
    const showcase = page.locator('.goty-showcase').first();
    assert.equal(await showcase.locator('.goty-kicker').innerText(), '年度游戏');
    assert(await showcase.evaluate(node => {
      const frame = node.getBoundingClientRect();
      const section = node.parentElement!.getBoundingClientRect();
      const cover = node.querySelector('.goty-cover-box')!.getBoundingClientRect();
      const detail = node.querySelector('.game-detail')!.getBoundingClientRect();
      const firstCard = node.parentElement!.querySelector('.game-grid .game-cover-box')!.getBoundingClientRect();
      const secondCard = node.parentElement!.querySelectorAll('.game-grid .game-item')[1]!.getBoundingClientRect();
      const kicker = getComputedStyle(node.querySelector('.goty-kicker')!);
      const style = getComputedStyle(node);
      return Math.abs(frame.left - section.left) < 1 && Math.abs(cover.left - section.left) < 1
        && Math.abs(cover.width - firstCard.width) < 0.5 && Math.abs(cover.right - firstCard.right) < 0.5
        && Math.abs(detail.left - secondCard.left) < 0.5
        && Math.abs((detail.top + detail.bottom) - (cover.top + cover.bottom)) <= 2
        && Math.abs(parseFloat(kicker.fontSize) - 18) < 0.05 && kicker.fontFamily.includes('Noto Serif SC Variable')
        && style.backgroundColor === 'rgba(0, 0, 0, 0)' && style.borderTopWidth === '0px' && style.borderBottomWidth === '1px';
    }));
    assert.equal(await page.locator('.game-item .status-dot').count(), 0);
    assert.equal(await page.getByText('在玩', { exact: true }).count(), 0);
    await page.getByRole('link', { name: '2025', exact: true }).click();
    await page.waitForURL(`${routes.games}#games-year-2025`);
    const annualGame = page.locator('#games-year-2025 .goty-title');
    const annualNote = page.locator('.game-note-dialog[open]');
    await annualGame.click();
    await annualNote.getByRole('heading', { name: '十三机兵防卫圈' }).waitFor();
    await annualNote.getByRole('button', { name: '关闭' }).click();
    await annualNote.waitFor({ state: 'hidden' });
    assert.equal(new URL(page.url()).hash, '#games-year-2025');
    await annualGame.click();
    await annualNote.getByRole('link', { name: '阅读关联文章' }).click();
    await page.waitForURL('/writing/sentinels-reflection/?from=games');
    await page.locator('.back-btn').filter({ hasText: /游戏/ }).click();
    await page.waitForURL(url => url.pathname === routes.games);

    await visit(page, routes.gallery);
    assert.equal(await page.locator('.album-grid').evaluate(node => getComputedStyle(node).gridTemplateColumns), '418px 418px');
    for (const image of [...(await page.locator('.stream-card img').all()).slice(0, 6),
      ...(await page.locator('.album-grid-item:not([hidden]) img').all()).slice(0, 4)]) {
      assert.equal(await image.getAttribute('loading'), null);
    }
    await page.getByRole('button', { name: '摄影', exact: true }).click();
    await page.locator('.album-cover-card:visible').hover();
    assert.equal(await page.locator('.album-cover-card:visible').evaluate(node => getComputedStyle(node).transform), 'none');
    await page.waitForFunction(() => [...document.querySelectorAll('.album-cover-card img')].some(img => getComputedStyle(img).transform === 'matrix(1.02, 0, 0, 1.02, 0, 0)'));
    await capture(page, `1920-${nextTheme}-gallery-photo-tab`);
    await page.getByRole('button', { name: '向右滚动' }).click();
    await page.waitForFunction(() => document.querySelector('.photostream-strip')!.scrollLeft > 0);
    await page.getByRole('link', { name: '查看全部' }).click();
    await page.waitForURL(routes.wall);
    assert.equal(await page.locator('.stream-wall-item').count(), 7);

    await visit(page, routes.album);
    assert.equal(await page.locator('.reading-page, .reading-progress').count(), 0);
    const [albumHead, paragraph, widePhoto] = await Promise.all([
      page.locator('.photo-essay-col > header').boundingBox(), page.locator('.photo-essay-prose > p').first().boundingBox(),
      page.locator('.photo-essay-prose > figure').first().boundingBox(),
    ]);
    assert(widePhoto!.width === 860 && paragraph!.width <= 640 && albumHead!.width <= 640);
    assert.equal(albumHead!.x + albumHead!.width / 2, widePhoto!.x + widePhoto!.width / 2);
    assert.equal(paragraph!.x + paragraph!.width / 2, widePhoto!.x + widePhoto!.width / 2);
    assert.equal(await page.locator('.photo-essay-prose figure').count(), 3);
    await page.locator('.photo-essay-prose figure [data-lightbox]').first().click();
    const modal = page.getByRole('dialog', { name: '图片全屏灯箱' });
    await modal.locator('.pswp__item[aria-hidden="false"] img.pswp__img:not(.pswp__img--placeholder)').waitFor();
    assert(await page.locator('.photo-essay-prose img').evaluateAll(nodes => nodes.every(node => {
      const style = getComputedStyle(node);
      return style.transform === 'none' && style.transitionDuration === '0s';
    })));
    const next = modal.getByRole('button', { name: '下一张', includeHidden: true });
    const previous = modal.getByRole('button', { name: '上一张', includeHidden: true });
    const close = modal.getByRole('button', { name: '关闭灯箱' });
    assert(await previous.isDisabled());
    assert(!await previous.isVisible());
    const positions = await Promise.all([next.boundingBox(), close.boundingBox()]);
    await page.keyboard.press('ArrowLeft');
    assert.equal(await modal.locator('.lightbox-counter').innerText(), '1 / 3');
    await capture(page, `1920-${nextTheme}-darkroom-portrait`);
    await next.click();
    await page.waitForFunction(() => document.querySelector('.lightbox-counter')?.textContent === '2 / 3');
    assert.deepEqual(await Promise.all([next.boundingBox(), close.boundingBox()]), positions);
    const previousPosition = await previous.boundingBox();
    await capture(page, `1920-${nextTheme}-darkroom-landscape`);
    await page.keyboard.press('ArrowRight');
    await page.waitForFunction(() => document.querySelector('.lightbox-counter')?.textContent === '3 / 3');
    assert(await next.isDisabled());
    assert(!await next.isVisible());
    assert.deepEqual(await previous.boundingBox(), previousPosition);
    await page.keyboard.press('ArrowRight');
    assert.equal(await modal.locator('.lightbox-counter').innerText(), '3 / 3');
    const modalVideo = modal.locator('.pswp__item[aria-hidden="false"] video');
    await modal.locator('.pswp__item[aria-hidden="false"] .clip-start').click();
    await page.waitForFunction(() => {
      const video = document.querySelector<HTMLVideoElement>('.pswp__item[aria-hidden="false"] video');
      return video && !video.paused && video.currentTime > 0;
    });
    await capture(page, `1920-${nextTheme}-darkroom-playing`);
    assert.equal(await modalVideo.evaluate(video => (video as HTMLVideoElement).videoHeight), 1080);
    await page.keyboard.press('Escape');
    await modal.waitFor({ state: 'hidden' });
    const inPageClip = page.locator('.clip-card video');
    const posterRect = (await inPageClip.boundingBox())!;
    assert(Math.abs(posterRect.width / posterRect.height - 16 / 9) < 0.05);
    await page.locator('.clip-card .clip-start').click();
    await page.waitForFunction(() => document.querySelector<HTMLVideoElement>('.clip-card video')!.currentTime > 0);
    assert.equal((await inPageClip.boundingBox())?.height, posterRect.height);
    await capture(page, `1920-${nextTheme}-album-playing`);
    const clip = page.locator('.clip-card');
    await clip.getByRole('button', { name: '静音', exact: true }).hover();
    const volume = clip.getByRole('slider', { name: '音量' });
    await volume.fill('0.35');
    await volume.fill('0');
    await clip.getByRole('button', { name: '取消静音' }).waitFor();
    await inPageClip.hover();
    await page.locator('.clip-expand-btn').click();
    await modal.waitFor();
    assert.deepEqual(await modalVideo.evaluate(video => { const clip = video as HTMLVideoElement; return [clip.volume, clip.muted]; }), [0, true]);
    const activeSlide = modal.locator('.pswp__item[aria-hidden="false"]');
    await activeSlide.locator('.clip-start').click();
    await activeSlide.getByRole('button', { name: '取消静音' }).click();
    await page.waitForFunction(() => {
      const video = document.querySelector<HTMLVideoElement>('.clip-card video')!;
      return video.volume === 0.35 && !video.muted;
    });
    assert.equal(await page.locator('.clip-card video').evaluate(video => (video as HTMLVideoElement).paused), true);
    await close.click();
    await modal.waitFor({ state: 'hidden' });

    await visit(page, '/gallery/kyoto/');
    assert.equal(await page.locator('.photo-essay-prose figcaption .frame-meta').count(), 0);
    assert.equal(await page.locator('.photo-essay-prose [data-lightbox][data-meta]').count(), 2);
    await capture(page, `1920-${nextTheme}-album-kyoto`);
    await visit(page, routes.about);
    assert(await page.locator('.prose').evaluate(node => getComputedStyle(node).fontFamily.includes('Noto Serif SC Variable')));
    await page.getByRole('columnheader', { name: '项目', exact: true }).waitFor();
    await visit(page, '/writing/outer-wilds-reflection/');
    const prose = page.locator('.reading-page .prose');
    assert(await prose.locator('blockquote').evaluate(node => {
      const { fontSize, fontFamily } = getComputedStyle(node);
      return fontSize === '17.5px' && fontFamily.includes('Newsreader Variable') && fontFamily.includes('Noto Serif SC Variable');
    }));
    const wideFigure = page.locator('.reading-page .prose > figure[data-wide-media]');
    const [proseBox, figureBox, imageBox] = await Promise.all([
      prose.boundingBox(), wideFigure.boundingBox(), wideFigure.locator('img').boundingBox(),
    ]);
    for (const box of [figureBox, imageBox]) {
      assert(Math.abs(box!.width - proseBox!.width) < 1 && Math.abs(box!.x - proseBox!.x) < 1);
    }
    await page.locator('.prose figure [data-lightbox]').click();
    await modal.waitFor();
    assert.equal(await next.isVisible(), false);
    await close.click();
    await modal.waitFor({ state: 'hidden' });
    await page.context().close();
  }

  for (const colorScheme of ['light', 'dark'] as const) {
    const medium = await open({ viewport: { width: 1440, height: 900 }, colorScheme });
    await visit(medium, '/en/');
    await capture(medium, `1440-${colorScheme}-english-home`);
    await visit(medium, `/en${routes.projects}`);
    assert.equal(await medium.locator('.prose h2').count(), 2);
    assert.equal(await medium.locator('.prose a').count(), 2);
    assert(await medium.locator('.prose').evaluate(node => getComputedStyle(node).fontFamily.includes('Noto Serif SC Variable')));
    await capture(medium, `1440-${colorScheme}-english-projects`);
    await medium.locator('.prose a').first().hover();
    await capture(medium, `1440-${colorScheme}-english-projects-hover`);
    await visit(medium, `/en${routes.album}`);
    await capture(medium, `1440-${colorScheme}-english-album`);
    await visit(medium, `/en${routes.about}`);
    await medium.getByRole('columnheader', { name: 'Area', exact: true }).waitFor();
    await visit(medium, routes.games);
    await capture(medium, `1440-${colorScheme}-games`);
    await visit(medium, `/en${routes.reading}`);
    await capture(medium, `1440-${colorScheme}-english-reading`);
    await medium.locator('.side-toc').hover();
    await capture(medium, `1440-${colorScheme}-english-toc`);
    await medium.context().close();

    const mobile = await open({ viewport: { width: 390, height: 844 }, colorScheme, isMobile: true, hasTouch: true });
    await visit(mobile, '/');
    const heroCopy = await mobile.locator('.hero-copy').boundingBox();
    const heroPortrait = await mobile.locator('.hero-portrait-wrap').boundingBox();
    assert(heroCopy && heroPortrait && heroPortrait.y >= heroCopy.y + heroCopy.height);
    assert.equal(heroPortrait.width, heroCopy.width);
    assert(Math.abs(heroPortrait.width / heroPortrait.height - 1) < 0.01);
    assert.equal(await mobile.locator('.hero-portrait').first().evaluate(node => getComputedStyle(node).objectPosition), '50% 50%');
    assert(await mobile.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await capture(mobile, `390-${colorScheme}-home`, true);
    await visit(mobile, '/en/');
    await capture(mobile, `390-${colorScheme}-english-home`);
    await visit(mobile, routes.projects);
    await capture(mobile, `390-${colorScheme}-projects`);
    await visit(mobile, routes.writing);
    assert.equal(await mobile.locator('.year-group:visible').last().evaluate(node => getComputedStyle(node).marginBottom), '0px');
    await mobile.locator('[data-filter="game"]').click();
    assert.equal(await mobile.locator('.filter-pill.active').evaluate(node => getComputedStyle(node, '::after').bottom), '8px');
    assert.equal(await mobile.locator('.year-group:visible').last().evaluate(node => getComputedStyle(node).marginBottom), '0px');
    assert.equal(await mobile.locator('main').evaluate(node => getComputedStyle(node).paddingBottom), '36px');
    await visit(mobile, routes.games);
    const annual = mobile.locator('.goty-showcase').first();
    const cover = (await annual.locator('.goty-cover-box').boundingBox())!;
    const detail = (await annual.locator('.game-detail').boundingBox())!;
    const grid = annual.locator('..').locator('.game-grid');
    const firstCover = (await grid.locator('.game-cover-box').first().boundingBox())!;
    const secondCover = (await grid.locator('.game-cover-box').nth(1).boundingBox())!;
    assert(Math.abs(cover.x - firstCover.x) < 0.5 && Math.abs(cover.width - firstCover.width) < 0.5);
    assert(Math.abs(detail.x - secondCover.x) < 0.5 && Math.abs(detail.y + detail.height / 2 - cover.y - cover.height / 2) < 1);
    assert.equal(await mobile.locator('.game-year-section').last().evaluate(node => getComputedStyle(node).marginBottom), '0px');
    assert.equal(await mobile.locator('main').evaluate(node => getComputedStyle(node).paddingBottom), '36px');
    await capture(mobile, `390-${colorScheme}-games`);
    const game = mobile.locator('#game-g-phantom-blade');
    await game.locator('.game-title').click();
    const gameDialog = mobile.locator('.game-note-dialog[open]');
    await gameDialog.evaluate(async node => { await Promise.all(node.getAnimations().map(animation => animation.finished)); });
    const gameBox = (await gameDialog.boundingBox())!;
    assert.equal(gameBox.width, 390);
    assert.equal(gameBox.y + gameBox.height, 844);
    assert(gameBox.y >= 844 * 0.18 - 1);
    await capture(mobile, `390-${colorScheme}-game-note`);
    const head = gameDialog.locator('.game-note-head');
    const noteCover = (await head.locator('.game-cover').boundingBox())!;
    const noteTitle = (await head.getByRole('heading').boundingBox())!;
    assert(noteTitle.x > noteCover.x + noteCover.width && noteTitle.y < noteCover.y + noteCover.height);
    await gameDialog.locator('.game-note-body').evaluate(node => { node.textContent = `${node.textContent}\n`.repeat(30); });
    const headTop = (await head.boundingBox())!.y;
    assert(await gameDialog.locator('.paper-dialog-scroll').evaluate(node => { node.scrollTop = 400; return node.scrollTop > 0; }));
    assert.equal((await head.boundingBox())?.y, headTop);
    await mobile.touchscreen.tap(20, 20);
    await gameDialog.waitFor({ state: 'hidden' });
    await visit(mobile, routes.reading);
    const articleTitle = mobile.locator('.article-title');
    assert.equal(await articleTitle.evaluate(node => getComputedStyle(node).fontWeight), '600');
    assert.equal(await mobile.locator('.reading-page .prose h2').first().evaluate(node => getComputedStyle(node).fontWeight), '560');
    assert(await mobile.locator('.reading-page .prose').evaluate(async node => {
      await document.fonts.ready;
      const { fontSize, fontFamily, fontWeight } = getComputedStyle(node);
      return fontSize === '17px' && fontWeight === '490' && fontFamily.includes('Newsreader Variable') && fontFamily.includes('Noto Serif SC Variable')
        && [...document.fonts].some(font => font.family.includes('Noto Serif SC Variable') && font.status === 'loaded');
    }));
    await capture(mobile, `390-${colorScheme}-reading`);
    const contents = mobile.getByRole('dialog', { name: '目录' });
    await mobile.locator('.nav-tools .reading-toc-toggle').click();
    await contents.waitFor();
    await mobile.touchscreen.tap(20, 20);
    await contents.waitFor({ state: 'hidden' });
    await mobile.evaluate(() => window.scrollTo({ top: 480, behavior: 'instant' }));
    await mobile.waitForFunction(() => document.body.hasAttribute('data-header-hidden') && document.querySelector('.site-header')!.getBoundingClientRect().bottom < 1);
    const progress = mobile.locator('.reading-progress');
    assert(await progress.evaluate(node => getComputedStyle(node).height === '2px' && node.getBoundingClientRect().width > 0));
    await capture(mobile, `390-${colorScheme}-reading-scroll`);
    await mobile.evaluate(() => window.scrollBy({ top: -65, behavior: 'instant' }));
    await mobile.waitForFunction(() => !document.body.hasAttribute('data-header-hidden') && document.querySelector('.site-header')!.getBoundingClientRect().top >= -1);
    await mobile.locator('.nav-tools .reading-toc-toggle').click();
    await contents.waitFor();
    await capture(mobile, `390-${colorScheme}-reading-toc`);
    const heading = contents.getByRole('link').nth(1);
    const hash = await heading.getAttribute('href');
    assert(hash?.startsWith('#'));
    await heading.click();
    await contents.waitFor({ state: 'hidden' });
    await mobile.waitForURL(`${routes.reading}${hash}`);
    await visit(mobile, routes.album);
    await capture(mobile, `390-${colorScheme}-album`, true);
    await visit(mobile, routes.wall);
    await capture(mobile, `390-${colorScheme}-wall`);
    await visit(mobile, routes.gallery);
    await mobile.locator('.stream-card').first().tap();
    await mobile.locator('.pswp[aria-modal="true"]:not([aria-busy])').waitFor();
    await mobile.locator('.pswp__item[aria-hidden="false"] img.pswp__img:not(.pswp__img--placeholder)').waitFor();
    await capture(mobile, `390-${colorScheme}-darkroom`);
    const session = await mobile.context().newCDPSession(mobile);
    await session.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: 310, y: 370 }] });
    for (const x of [280, 240, 190, 130, 75]) {
      await session.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y: 370 }] });
      await mobile.evaluate(() => new Promise(requestAnimationFrame));
    }
    await session.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await mobile.waitForFunction(() => document.querySelector('.lightbox-counter')?.textContent === '2 / 7');
    await mobile.context().close();
  }

  for (const [path, text] of [['/rss.xml', '<language>zh-CN</language>'], ['/en/rss.xml', '<language>en</language>'], ['/sitemap-index.xml', '<sitemapindex']]) {
    const response = await fetch(new URL(path, baseURL));
    assert.equal(response.status, 200, path);
    assert((await response.text()).includes(text), path);
  }
  if (process.env.CAIRN_MONOLINGUAL_PREVIEW_URL) {
    const mono = await open({ baseURL: process.env.CAIRN_MONOLINGUAL_PREVIEW_URL });
    for (const path of ['/', routes.writing, routes.games, routes.reading, routes.about, routes.album]) {
      await visit(mono, path);
      assert.equal(await mono.locator('#langToggle').count(), 0);
      assert.equal(await mono.getByText(/约 \d+ 分钟/).count(), 0);
      assert.deepEqual(await mono.locator('link[hreflang]').evaluateAll(links => links.map(link => link.getAttribute('hreflang'))), ['zh-CN']);
      const canonical = await mono.locator('link[rel=canonical]').getAttribute('href');
      assert.equal(new URL(canonical!).pathname, path);
    }
    for (const path of ['/en/', '/en/games/', '/en/rss.xml']) assert.equal((await mono.request.get(path)).status(), 404, path);
    assert.match(await (await mono.request.get('/rss.xml')).text(), /<language>zh-CN<\/language>/);
    assert.doesNotMatch(await (await mono.request.get('/sitemap-0.xml')).text(), /\/en\//);
    await mono.context().close();
  }
  }
  await checkCommentAndGameFixtures();
  assert.deepEqual(errors, [], 'Browser console errors');
  console.log(commentsOnly ? 'Public comments passed.' : 'Public site passed at 1920×1080, 1440×900, and 390×844 in the light theme.');
  }
} finally {
  await browser.close();
}
