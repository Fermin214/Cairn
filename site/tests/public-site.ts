import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { exampleContentDirectory, loadContent } from '@cairn/shared/node';
import { themeCss } from '@cairn/shared';
import type { CommentData } from 'artalk';
import { chromium } from 'playwright';
import type { BrowserContextOptions, Page } from 'playwright';
import { ensureSiteEngine } from '../engine.ts';

const baseURL = process.env.CAIRN_PREVIEW_URL || 'http://127.0.0.1:4321';
const screenshots = process.env.CAIRN_SCREENSHOTS && resolve(process.env.CAIRN_SCREENSHOTS);
const screenshotFilter = process.env.CAIRN_SCREENSHOT_FILTER && new RegExp(process.env.CAIRN_SCREENSHOT_FILTER);
if (screenshots) await mkdir(screenshots, { recursive: true });
const browser = await chromium.launch({
  executablePath: process.env.CAIRN_BROWSER_PATH,
  ignoreDefaultArgs: ['--hide-scrollbars'],
});
const errors: string[] = [];

async function open(options: BrowserContextOptions) {
  const context = await browser.newContext({ baseURL, ...options });
  const page = await context.newPage();
  page.on('pageerror', error => errors.push(`${page.url()}: ${error.message}`));
  page.on('console', message => {
    if (message.type() === 'error') errors.push(`${page.url()}: ${message.text()}`);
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
  assert.equal(await page.locator('.artalk-section, script[data-website-id]').count(), 0);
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
  const server = new URL('/mock-artalk', baseURL).href;
  content.site.artalk = { server };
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
  const script = fileURLToPath(import.meta.resolve('artalk/dist/Artalk.js'));
  const stylesheet = fileURLToPath(import.meta.resolve('artalk/Artalk.css'));
  const authPlugin = join(fileURLToPath(import.meta.resolve('@artalk/plugin-auth')), '..', 'artalk-plugin-auth.js');
  const pluginPath = '/dist/plugins/artalk-plugin-auth.js';
  const providers = ['Google', 'GitHub', 'Steam', 'skip'].map(label => ({
    name: label.toLowerCase(), label, path: `${server}/auth/${label.toLowerCase()}`, icon: '',
  }));
  const comments = [
    { nick: '松间主人', badge_name: '管理员', is_verified: true },
    { nick: '拾叶', is_verified: true, email_encrypted: 'verified-visitor' },
    ...Array.from({ length: 6 }, (_, index) => ({ nick: `访客 ${index + 1}`, email_encrypted: `visitor${index}` })),
  ].map((comment, index) => ({
    id: index + 1, user_id: index + 1, rid: 0, date: '2026-12-17 12:00:00',
    content: '在这里留个脚印。', content_marked: '<p>在这里留个脚印。</p>',
    link: '', ua: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36',
    email_encrypted: '', badge_name: '', badge_color: '',
    is_collapsed: false, is_pending: false, is_pinned: false, is_verified: false, is_allow_reply: true,
    visible: true, vote_up: 0, vote_down: 0, page_key: routes.about, page_url: new URL(routes.about, baseURL).href,
    site_name: content.site.name, ...comment,
  } satisfies CommentData & { content_marked: string; user_id: number }));

  for (const colorScheme of ['light', 'dark'] as const) {
    for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
      const mobile = viewport.width === 390;
      const label = `${viewport.width}-${colorScheme}`;
      const page = await open({ viewport, colorScheme, isMobile: mobile, hasTouch: mobile });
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

      await page.route(new URL(routes.about, baseURL).href, route => route.fulfill({ contentType: 'text/html', body: about }));
      await page.route(new URL(routes.reading, baseURL).href, route => route.fulfill({ contentType: 'text/html', body: reading }));
      let anonymous = true;
      let emailConflict = false;
      const gravatarRequests: string[] = [];
      page.on('request', request => { if (/gravatar/i.test(new URL(request.url()).hostname)) gravatarRequests.push(request.url()); });
      await page.route(`${server}/**`, async route => {
        const url = new URL(route.request().url());
        const path = url.pathname.slice(new URL(server).pathname.length);
        switch (path) {
          case '/dist/Artalk.js': return route.fulfill({ path: script });
          case '/dist/Artalk.css': return route.fulfill({ path: stylesheet });
          case pluginPath: return route.fulfill({ path: authPlugin });
          case '/api/v2/conf': return route.fulfill({ json: { frontend_conf: { pluginURLs: [pluginPath], vote: true, emoticons: true, uaBadge: true } } });
          case '/api/v2/conf/auth/providers': return route.fulfill({ json: { providers, anonymous } });
          case '/api/v2/auth/merge':
            assert.equal(route.request().method(), 'GET');
            return route.fulfill({ json: { need_merge: emailConflict, user_names: emailConflict ? ['原账号', '平台访客'] : [] } });
          case '/api/v2/user': return route.fulfill({ json: {
            is_login: !!route.request().headers()['authorization'], notifies: [], notifies_count: 0,
            user: { name: '平台访客', email: 'platform@example.com', link: '', is_admin: false },
          } });
          case '/api/v2/notifies':
            assert.equal(route.request().method(), 'GET');
            return route.fulfill({ json: { count: 0, notifies: [] } });
          case '/api/v2/comments': {
            if (route.request().method() === 'POST') return route.fulfill({ json: {
              ...comments[2], id: 100, nick: '游客', content: '游客直接留言', content_marked: '<p>游客直接留言</p>',
              page_key: routes.reading, page_url: new URL(routes.reading, baseURL).href,
            } });
            const key = url.searchParams.get('page_key')!;
            const listed = key === routes.about ? comments : [];
            return route.fulfill({ json: { comments: listed, count: listed.length, roots_count: listed.length,
              page: { key, url: new URL(key, baseURL).href } } });
          }
          default: throw new Error(`Unexpected Artalk request: ${path}`);
        }
      });
      assert.equal((await page.goto(routes.about))?.status(), 200);
      const section = page.locator('.artalk-section');
      const mount = section.locator('#artalk-comments');
      const count = section.locator('#artalk-count');
      const editor = mount.locator('.atk-main-editor');
      const submit = mount.getByRole('button', { name: '发送', exact: true });
      const quick = section.locator('.artalk-auth-quick');
      await quick.waitFor();
      await submit.waitFor();
      await mount.getByPlaceholder('昵称', { exact: true }).waitFor();
      await count.waitFor();
      assert.equal(await count.innerText(), String(comments.length));
      assert.equal(await quick.getByText('或登录', { exact: true }).count(), 1);
      assert.equal(await quick.getByRole('button').count(), 3);
      for (const provider of ['Google', 'GitHub', 'Steam']) {
        const button = quick.getByRole('button', { name: `使用 ${provider} 登录` });
        assert.equal(await button.getAttribute('title'), `使用 ${provider} 登录`);
        const icon = button.locator('svg');
        assert.equal(await icon.getAttribute('fill'), 'currentColor');
        assert.equal(await icon.getAttribute('width'), provider === 'Google' ? '16' : '17');
        const box = (await button.boundingBox())!;
        assert.equal(box.width, mobile ? 34 : 30);
        assert.equal(box.height, mobile ? 34 : 30);
      }
      const headingBox = (await section.locator('.artalk-head-left').boundingBox())!;
      const quickBox = (await quick.boundingBox())!;
      assert(headingBox.x + headingBox.width <= quickBox.x && Math.abs(headingBox.y + headingBox.height / 2 - quickBox.y - quickBox.height / 2) < 1);
      assert.equal(await editor.evaluate(node => getComputedStyle(node).marginBottom), '36px');
      assert.equal(await mount.getByText(/^赞同 \(\d+\)$/).count(), 0);
      assert.equal(await mount.getByRole('img', { name: '表情', exact: true }).count(), 0);
      assert.equal(await mount.locator('.atk-ua').count(), 0);
      const presets: string[] = JSON.parse((await section.getAttribute('data-avatars'))!);
      assert.equal(presets.length, 6);
      assert(presets.every(url => /^\/.*\.webp$/.test(url)));
      const avatars = mount.locator('.atk-comment .atk-avatar img');
      await page.waitForFunction(count => {
        const images = [...document.querySelectorAll<HTMLImageElement>('.atk-comment .atk-avatar img')];
        return images.length === count && images.every(image => image.complete && image.naturalWidth > 0);
      }, comments.length);
      const sources = await avatars.evaluateAll(images => images.map(image => (image as HTMLImageElement).src));
      const localPresets = new Set(presets.map(url => new URL(url, baseURL).href));
      assert.equal(sources[0], new URL('/assets/pine.jpg', baseURL).href);
      assert(localPresets.has(sources[1]));
      assert.deepEqual(new Set(sources.slice(2)), localPresets);
      assert.deepEqual(gravatarRequests, []);
      assert.equal((await avatars.first().boundingBox())?.width, 36);
      await submit.scrollIntoViewIfNeeded();
      await capture(page, `${label}-comments`);
      assert.doesNotMatch(await section.innerText(), /不登录|自动分配|选填|小动物/);

      assert.equal((await page.goto(routes.reading))?.status(), 200);
      await quick.waitFor();
      await submit.waitFor();
      assert(await count.isHidden());
      assert.equal(await mount.evaluate(node => getComputedStyle(node).minHeight), '0px');
      assert.equal(await editor.evaluate(node => getComputedStyle(node).marginBottom), '0px');
      assert.equal(await main.evaluate(node => getComputedStyle(node).paddingBottom), mobile ? '18px' : '32px');
      const name = mount.getByPlaceholder('昵称', { exact: true });
      const email = mount.getByPlaceholder('邮箱（仅用于接收回复，不公开）', { exact: true });
      await email.waitFor();
      const input = editor.locator('.atk-textarea');
      assert.equal(await input.getAttribute('rows'), '1');
      const singleLineHeight = (await input.boundingBox())!.height;
      await input.fill('第一行\n第二行\n第三行');
      assert((await input.boundingBox())!.height > singleLineHeight);
      await input.clear();
      assert.equal((await input.boundingBox())!.height, singleLineHeight);
      await section.scrollIntoViewIfNeeded();
      await capture(page, `${label}-reading-comments-empty`);
      await name.fill('游客');
      await email.fill('guest@example.com');
      await input.fill('游客直接留言');
      const posted = page.waitForRequest(request => request.url() === `${server}/api/v2/comments` && request.method() === 'POST');
      await submit.click();
      assert.deepEqual(await posted.then(request => {
        const { name, email, content } = request.postDataJSON();
        return { name, email, content };
      }), { name: '游客', email: 'guest@example.com', content: '游客直接留言' });
      await mount.getByText('游客直接留言', { exact: true }).waitFor();
      assert.equal(await count.innerText(), '1');

      if (!mobile && colorScheme === 'light') {
        await page.context().route(`${server}/auth/github`, route => route.fulfill({
          contentType: 'text/html', body: `<script>addEventListener('message', event => {
            if (event.data?.type === 'ATK_LOGIN') event.source.postMessage({ type: 'ATK_AUTH_CALLBACK', payload: 'fixture-token' }, event.origin);
          });</script>`,
        }));
        emailConflict = true;
        await quick.getByRole('button', { name: '使用 GitHub 登录' }).click();
        await section.getByText('此邮箱已关联其他账号，请使用原登录方式。').waitFor();
        await quick.waitFor();
        await name.waitFor();
        emailConflict = false;
        const checkedEmail = page.waitForResponse(`${server}/api/v2/auth/merge`);
        const opened = page.waitForEvent('popup');
        await quick.getByRole('button', { name: '使用 GitHub 登录' }).click();
        const popup = await opened;
        await editor.locator('.atk-editor-user .atk-name').filter({ hasText: /^平台访客$/ }).waitFor();
        await checkedEmail;
        assert(popup.isClosed());
        assert(await quick.isHidden());
        assert(await name.isHidden());
        await submit.waitFor();
        await page.reload();
        await editor.locator('.atk-editor-user .atk-name').filter({ hasText: /^平台访客$/ }).waitFor();
        await submit.waitFor();
        assert(await quick.isHidden());
        assert(await name.isHidden());
        page.once('dialog', dialog => dialog.accept());
        await editor.locator('.atk-logout').click();
        await quick.waitFor();
        await name.waitFor();
        await submit.waitFor();
        assert.equal(await name.inputValue(), '');
        assert.equal(await email.inputValue(), '');
      }

      if (!mobile) {
        await page.setViewportSize({ width: 1100, height: viewport.height });
        await useClassicScrollbar(page);
        const title = page.locator('.article-title');
        const titleLeft = (await title.boundingBox())!.x;
        const contents = page.getByRole('dialog', { name: '目录' });
        await page.locator('.reading-tools .reading-toc-toggle').click();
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
      if (!mobile && colorScheme === 'light') {
        anonymous = false;
        await page.reload();
        const login = mount.getByRole('button', { name: '登录', exact: true });
        await login.waitFor();
        assert(await quick.isHidden());
        assert(await name.isHidden());
        await login.hover();
        assert(await login.evaluate(node => {
          const style = getComputedStyle(node);
          const probe = document.createElement('span');
          probe.style.backgroundColor = 'var(--accent-soft)';
          node.append(probe);
          const expected = getComputedStyle(probe).backgroundColor;
          probe.remove();
          return style.backgroundColor === expected && expected !== 'rgba(0, 0, 0, 0)';
        }));
        await page.addInitScript(() => Object.defineProperty(navigator, 'onLine', { value: false }));
        await page.reload();
        await section.locator('.artalk-offline-link').waitFor();
        assert(await section.locator('.artalk-auth-notice').isHidden());
      }
      await page.context().close();
    }
  }
}

try {
  for (const colorScheme of ['light', 'dark'] as const) {
    const page = await open({ viewport: { width: 1920, height: 1080 }, colorScheme, permissions: ['clipboard-read', 'clipboard-write'] });
    let homeAxis = 0;
    for (const [name, path] of Object.entries(routes)) {
      await visit(page, path);
      assert.equal(await page.locator('html').getAttribute('data-theme'), colorScheme);
      if (['home', 'writing', 'games', 'gallery', 'notes'].includes(name)) {
        const { x } = (await page.locator('h1').boundingBox())!;
        if (name === 'home') homeAxis = x;
        assert(Math.abs(x - homeAxis) < 1, `${name} 的标题应与首页左轴对齐`);
        for (const selector of ['.header-inner', '.main-wrap', '.site-footer']) {
          const stage = await page.locator(selector).evaluate(node => {
            const { width, paddingLeft, paddingRight } = getComputedStyle(node);
            return { width, paddingLeft, paddingRight, x: node.getBoundingClientRect().x };
          });
          assert.deepEqual({ ...stage, x: Math.abs(stage.x + 24 - x) < 1 }, { width: '888px', paddingLeft: '24px', paddingRight: '24px', x: true });
        }
        if (name !== 'home') assert.equal(await page.locator('.nav-link.active').evaluate(node => getComputedStyle(node).fontWeight), '400');
      }
      await capture(page, `1920-${colorScheme}-${name}`, ['home', 'reading', 'games', 'album'].includes(name));
    }

    await visit(page, '/');
    assert.equal(await page.locator('.hero-greeting').evaluate(node => getComputedStyle(node).fontWeight), '460');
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
    await page.locator('.hero-portrait-hit').click();
    await page.locator('.pine-whisper.visible').waitFor();
    await page.locator('.hero-socials [data-label="GitHub"]').hover();
    await capture(page, `1920-${colorScheme}-home-hover-whisper`);
    await page.locator('#homeEmailBtn').click();
    assert.equal(await page.evaluate(() => navigator.clipboard.readText()), 'hello@cairn.example');
    await page.locator('#emailInlineStatus.visible').waitFor();
    if (colorScheme === 'light') await capture(page, '1920-light-email-copied');
    await page.locator('#themeToggle').click();
    const nextTheme = colorScheme === 'light' ? 'dark' : 'light';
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
      return node.clientWidth === 700 && fontSize === '17.5px' && fontWeight === '520'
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
    assert.equal(await page.locator('.reading-col article > *').count(), 2);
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
    await page.evaluate(() => window.scrollTo({ top: 0, behavior: 'instant' }));
    await page.waitForFunction(() => !document.body.hasAttribute('data-header-hidden'));
    await page.locator('#themeToggle').click();
    await page.evaluate(() => window.scrollTo({ top: 320, behavior: 'instant' }));
    await page.waitForFunction(() => document.querySelector('.site-header')!.getBoundingClientRect().bottom < 1);
    await page.keyboard.press('Shift+Tab');
    await page.waitForFunction(() => document.querySelector('.site-header')!.getBoundingClientRect().top >= -1);
    await page.evaluate(() => window.scrollTo({ top: 0, behavior: 'instant' }));
    await page.locator('#themeToggle').click();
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
        && kicker.fontSize === '18px' && kicker.fontFamily.includes('Noto Serif SC Variable')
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
    assert.equal(await page.locator('.album-grid').evaluate(node => getComputedStyle(node).gridTemplateColumns), '408px 408px');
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
    assert(widePhoto!.width === 840 && paragraph!.width <= 640 && albumHead!.width <= 640);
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
    assert(Math.abs(heroPortrait.width / heroPortrait.height - 4 / 3) < 0.01);
    assert.equal(await mobile.locator('.hero-portrait').first().evaluate(node => getComputedStyle(node).objectPosition), '50% 50%');
    assert(await mobile.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await capture(mobile, `390-${colorScheme}-home`, true);
    await visit(mobile, '/en/');
    const navTop = (await mobile.locator('.nav-link').first().boundingBox())?.y;
    assert.equal((await mobile.locator('#themeToggle').boundingBox())?.y, navTop);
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
      return fontSize === '17px' && fontWeight === '520' && fontFamily.includes('Newsreader Variable') && fontFamily.includes('Noto Serif SC Variable')
        && [...document.fonts].some(font => font.family.includes('Noto Serif SC Variable') && font.status === 'loaded');
    }));
    await capture(mobile, `390-${colorScheme}-reading`);
    const contents = mobile.getByRole('dialog', { name: '目录' });
    await mobile.locator('.reading-tools .reading-toc-toggle').click();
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
  await checkCommentAndGameFixtures();
  assert.deepEqual(errors, [], 'Browser console errors');
  console.log('Public site passed at 1920×1080, 1440×900, and 390×844 in light and dark themes.');
} finally {
  await browser.close();
}
