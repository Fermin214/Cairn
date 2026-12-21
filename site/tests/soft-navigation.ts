import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createReadStream } from 'node:fs';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { exampleContentDirectory, loadContent } from '@cairn/shared/node';
import { lookup } from 'mrmime';
import { chromium } from 'playwright';
import { engineClientDirectory, ensureSiteEngine } from '../engine.ts';

const content = loadContent(exampleContentDirectory);
const featured = content.games.find(game => game.coverMediaId && game.note.zh)!;
content.games = Array.from({ length: 8 }, (_, index) => ({ ...featured, id: `fixture-${index}`, goty: false }));
const article = content.articles[0];
content.articles.push(...Array.from({ length: 18 }, (_, index) => ({ ...article, id: `fixture-${index}`, slug: `fixture-${index}` })));
content.notes[0].text.zh = '日光照在石阶上，蕨类和青苔层层叠叠。\n\n'.repeat(60) + 'First frame.';
const { render } = await ensureSiteEngine();
const analyticsScript = '/stats-fixture.js';
const commentScript = fileURLToPath(import.meta.resolve('artalk/dist/Artalk.js'));
const commentStyles = fileURLToPath(import.meta.resolve('artalk/Artalk.css'));
const server = createServer(async (request, response) => {
  const url = new URL(request.url!, `http://${request.headers.host}`);
  try {
    if (url.pathname === analyticsScript) {
      await delay(750);
      response.writeHead(200, { 'Content-Type': 'text/javascript' }).end(`window.umami = { track(payload) {
        (window.cairnViews ??= []).push(payload({ url: location.href, title: document.title, referrer: document.referrer }));
      }};`);
      return;
    }
    if (url.pathname.startsWith('/_astro/')) {
      const path = join(engineClientDirectory, '_astro', url.pathname.split('/').at(-1)!);
      response.setHeader('Content-Type', lookup(path) || 'application/octet-stream');
      createReadStream(path).on('error', () => response.destroy()).pipe(response);
      return;
    }
    const result = await render(new Request(url), { content, siteUrl: url.origin, previewMode: false, studioCanvas: false });
    response.writeHead(result.status, Object.fromEntries(result.headers));
    if (result.body) Readable.from(result.body).pipe(response);
    else response.end();
  } catch { response.writeHead(500).end(); }
});
await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
const address = server.address();
assert(address && typeof address !== 'string');
content.site.umami = { enabled: true, mode: 'self-hosted', websiteId: 'test-fixture', scriptUrl: `http://127.0.0.1:${address.port}${analyticsScript}` };
try {
  const browser = await chromium.launch({ executablePath: process.env.CAIRN_BROWSER_PATH, args: ['--disable-features=OverlayScrollbar'], ignoreDefaultArgs: ['--hide-scrollbars'] });
  try {
    for (const slow of [false, true]) {
      const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, colorScheme: 'light' });
      const errors: string[] = [];
      page.on('pageerror', error => errors.push(error.message));
      if (slow) await page.route(/\.woff2$|\/assets\//, async route => { await delay(150); await route.continue(); });
      await page.goto(`http://127.0.0.1:${address.port}/`, { waitUntil: 'domcontentloaded' });
      await page.evaluate(async () => {
        await document.fonts.ready;
        const shifts: { value: number; hadRecentInput: boolean }[] = [];
        new PerformanceObserver(list => {
          for (const { value, hadRecentInput } of list.getEntries() as (PerformanceEntry & typeof shifts[number])[]) shifts.push({ value, hadRecentInput });
        }).observe({ type: 'layout-shift' });
        const frames: { path: string; covers: number; folded: boolean; left: number }[] = [];
        const left = () => document.querySelector('.site-header .header-inner')!.getBoundingClientRect().left;
        frames.push({ path: location.pathname, covers: 0, folded: false, left: left() });
        Object.assign(window, { cairnShifts: shifts, cairnFrames: frames });
        document.addEventListener('cairn:after-swap', () => requestAnimationFrame(() => {
          const covers = [...document.querySelectorAll<HTMLImageElement>('.game-cover img:not([hidden])')].filter(image => {
            if (!image.complete || !image.naturalWidth) return false;
            const canvas = document.createElement('canvas');
            canvas.width = canvas.height = 8;
            const ctx = canvas.getContext('2d')!;
            ctx.drawImage(image, 0, 0, 8, 8);
            const pixels = ctx.getImageData(0, 0, 8, 8).data;
            return pixels.some((channel, index) => channel !== pixels[index % 4]);
          }).length;
          frames.push({ path: location.pathname, covers, folded: !!document.querySelector('note-text .note-markdown.note-text-clamped + .note-expand-btn:not([hidden])'), left: left() });
        }));
      });
      for (const path of ['/writing/', '/games/', '/notes/', '/games/', '/writing/', '/']) {
        await page.locator(`.site-header a[href="${path}"]`).click();
        await page.waitForURL(`**${path}`);
        if (path === '/games/') {
          await page.locator('[data-game-id="fixture-0"]').filter({ visible: true }).first().click();
          await page.locator('.game-note-dialog[open]').waitFor();
          await page.keyboard.press('Escape');
        }
      }
      await page.waitForFunction(() => (window as unknown as { cairnFrames: unknown[] }).cairnFrames.length === 7);
      const result = await page.evaluate(async () => {
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        const { cairnFrames, cairnShifts } = window as unknown as { cairnFrames: { path: string; covers: number; folded: boolean; left: number }[];
          cairnShifts: { value: number; hadRecentInput: boolean }[] };
        return { cairnFrames, cairnShifts };
      });
      assert.deepEqual(result.cairnFrames.map(frame => frame.path), ['/', '/writing/', '/games/', '/notes/', '/games/', '/writing/', '/']);
      for (const frame of result.cairnFrames) {
        assert.equal(frame.left, result.cairnFrames[0].left, `${frame.path} 滚动条占位`);
        if (frame.path === '/games/') assert.equal(frame.covers, 8, '首个动画帧的封面必须有已解码像素');
        if (frame.path === '/notes/') assert(frame.folded, '首个动画帧内长动态已折叠');
      }
      assert.equal(result.cairnShifts.reduce((total, entry) => total + entry.value, 0), 0, JSON.stringify(result.cairnShifts));
      await page.waitForFunction(() => (window as unknown as { cairnViews?: unknown[] }).cairnViews?.length === 7);
      const views = await page.evaluate(() => (window as unknown as { cairnViews: { url: string; title: string; referrer: string }[] }).cairnViews);
      assert.deepEqual(views.map(view => new URL(view.url).pathname), result.cairnFrames.map(frame => frame.path));
      assert.deepEqual(views.slice(1).map(view => view.referrer), views.slice(0, -1).map(view => view.url));

      let started!: () => void;
      const preparing = new Promise<void>(resolve => { started = resolve; });
      let release!: () => void;
      const held = new Promise<void>(resolve => { release = resolve; });
      await page.route('**/notes/', async route => {
        if (route.request().resourceType() !== 'fetch') return route.continue();
        started();
        await held;
        await route.continue().catch(() => {});
      });
      await page.locator('.site-header a[href="/notes/"]').click();
      await preparing;
      try {
        assert.equal(new URL(page.url()).pathname, '/');
        await page.locator('.site-header a[href="/writing/"]').click();
        await page.waitForURL('**/writing/');
      } finally { release(); }
      await page.unrouteAll({ behavior: 'wait' });
      const filter = page.locator(`.filter-pill[data-filter="${article.category}"]`);
      await filter.click();
      const row = page.locator('.post-row[href="/writing/fixture-8/"]');
      await row.scrollIntoViewIfNeeded();
      const expectedScroll = await page.evaluate(() => Math.round(scrollY));
      assert(expectedScroll > 0, '返回位置用例必须先滚动列表');
      await row.click();
      await page.waitForURL('**/writing/fixture-8/');
      await page.evaluate(() => {
        document.addEventListener('cairn:after-swap', () => {
          document.body.dataset.testReturn = JSON.stringify({ y: Math.round(scrollY), category: document.querySelector<HTMLElement>('.filter-pill[aria-pressed="true"]')?.dataset.filter });
        }, { once: true });
      });
      await page.locator('.back-btn').click();
      await page.waitForURL('**/writing/');
      assert.deepEqual(JSON.parse((await page.locator('body').getAttribute('data-test-return')) ?? 'null'), { y: expectedScroll, category: article.category });
      const committed = await page.evaluate(() => (window as unknown as { cairnViews: { url: string }[] }).cairnViews);
      assert.deepEqual(committed.slice(7).map(view => new URL(view.url).pathname), ['/writing/', '/writing/fixture-8/', '/writing/']);
      assert.deepEqual(errors, []);
      await page.close();
    }
    const origin = `http://127.0.0.1:${address.port}`;
    content.site.artalk = { server: `${origin}/comments-fixture` };
    content.site.hero = { light: { mediaId: 'pine', x: 50, y: 50 }, dark: { mediaId: 'alley', x: 50, y: 50 } };
    const dark = await browser.newPage({ viewport: { width: 1440, height: 900 }, colorScheme: 'dark' });
    let scripts = 0;
    let sheets = 0;
    await dark.route('**/comments-fixture/**', route => {
      const url = new URL(route.request().url());
      switch (url.pathname.replace('/comments-fixture', '')) {
        case '/dist/Artalk.js': scripts++; return route.fulfill({ path: commentScript });
        case '/dist/Artalk.css': sheets++; return route.fulfill({ path: commentStyles });
        case '/api/v2/conf': return route.fulfill({ json: { frontend_conf: {} } });
        case '/api/v2/conf/auth/providers': return route.fulfill({ json: { providers: [], anonymous: true } });
        case '/api/v2/user': return route.fulfill({ json: { is_login: false, notifies: [], notifies_count: 0, user: {} } });
        case '/api/v2/comments': return route.fulfill({ json: { comments: [], count: 0, roots_count: 0, page: { key: url.searchParams.get('page_key'), url: origin } } });
        default: throw new Error(`Unexpected comment request: ${url.pathname}`);
      }
    });
    await dark.goto(`${origin}/`, { waitUntil: 'domcontentloaded' });
    const portrait = dark.locator('.hero-portrait');
    const darkPortrait = await portrait.getAttribute('src');
    assert(darkPortrait && darkPortrait.includes('alley'));
    for (const attempt of [1, 2]) {
      await dark.locator('.site-header a[href="/writing/"]').click();
      await dark.locator(`.post-row[href="/writing/${article.slug}/"]`).click();
      await dark.locator('#artalk-comments:not([hidden]) .atk-textarea').waitFor();
      assert.equal(await dark.locator('link[data-artalk-css]').count(), 1);
      assert.equal(scripts, 1, 'Artalk 脚本跨页复用');
      assert.equal(sheets, attempt, '返回正文后重新挂载 Artalk 样式');
      await dark.locator('.site-header a[href="/gallery/"]').click();
      await dark.locator('.photostream-strip a[data-lightbox]').first().click();
      await dark.locator('.pswp--open:not([aria-busy])').waitFor();
      await dark.keyboard.press('Escape');
      await dark.locator('.pswp--open').waitFor({ state: 'hidden' });
      await dark.evaluate(() => {
        document.addEventListener('cairn:after-swap', () => {
          const image = document.querySelector<HTMLImageElement>('.hero-portrait');
          requestAnimationFrame(() => {
            document.body.dataset.testHero = JSON.stringify({ src: image?.getAttribute('src'), decoded: !!image?.complete && image.naturalWidth > 0 });
          });
        }, { once: true });
      });
      await dark.locator('.site-header a.brand-btn').click();
      await dark.waitForURL(`${origin}/`);
      await dark.waitForFunction(() => document.body.hasAttribute('data-test-hero'));
      assert.deepEqual(JSON.parse((await dark.locator('body').getAttribute('data-test-hero')) ?? 'null'), { src: darkPortrait, decoded: true });
    }
    await dark.close();
  } finally { await browser.close(); }
} finally { server.close(); }
console.log('公开站软导航：热缓存及 150ms 网络延迟下首帧通过。');
