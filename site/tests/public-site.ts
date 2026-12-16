import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { chromium } from 'playwright';
import type { BrowserContextOptions, Page } from 'playwright';

const baseURL = process.env.CAIRN_PREVIEW_URL || 'http://127.0.0.1:4321';
const screenshots = process.env.CAIRN_SCREENSHOTS && resolve(process.env.CAIRN_SCREENSHOTS);
const screenshotFilter = process.env.CAIRN_SCREENSHOT_FILTER && new RegExp(process.env.CAIRN_SCREENSHOT_FILTER);
if (screenshots) await mkdir(screenshots, { recursive: true });
const browser = await chromium.launch({ executablePath: process.env.CAIRN_BROWSER_PATH });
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
    for (const image of document.images) image.loading = 'eager';
  });
  await page.waitForFunction(() => [...document.images].every(image => image.complete && image.naturalWidth > 0));
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `Horizontal overflow at ${path}`);
  assert.equal(await page.locator('.artalk-section, script[data-website-id]').count(), 0);
}

async function capture(page: Page, name: string, fullPage = false) {
  if (screenshots && (!screenshotFilter || screenshotFilter.test(name))) await page.screenshot({ path: join(screenshots, `${name}.jpg`), fullPage, quality: 86, animations: 'disabled' });
}

const routes = {
  home: '/', writing: '/writing/', reading: '/writing/rebuilding-cairn-site/', games: '/games/',
  gallery: '/gallery/', wall: '/gallery/all/', album: '/gallery/outer-wilds/',
  notes: '/notes/', projects: '/projects/', about: '/about/',
};

try {
  for (const colorScheme of ['light', 'dark'] as const) {
    const page = await open({ viewport: { width: 1920, height: 1080 }, colorScheme, permissions: ['clipboard-read', 'clipboard-write'] });
    for (const [name, path] of Object.entries(routes)) {
      await visit(page, path);
      assert.equal(await page.locator('html').getAttribute('data-theme'), colorScheme);
      await capture(page, `1920-${colorScheme}-${name}`, ['home', 'reading', 'games', 'album'].includes(name));
    }

    await visit(page, '/');
    const portrait = page.locator('img.hero-portrait').first();
    assert.equal(await portrait.getAttribute('alt'), '');
    assert.equal(await page.locator('.now-signal-item:first-child .signal-dot').count(), 1);
    assert.equal(await page.locator('.now-signal-item .signal-dot').count(), await page.locator('.now-signal-item').count());
    assert.equal(await page.locator('.post-row').getByText(/约 \d+ 分钟/).count(), 0);
    assert.equal(await page.locator('.home-game-card .status-dot').count(), 0);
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
    assert.equal(new URL(page.url()).pathname, '/en/');
    assert.equal(await page.locator('html').getAttribute('data-theme'), nextTheme);
    assert.match(await page.locator('h1').innerText(), /^Hi, welcome/);
    const englishSignal = page.locator('.now-signal-item').first().locator('a.signal-highlight');
    assert.equal(await englishSignal.innerText(), 'Outer Wilds');
    assert.equal(await englishSignal.getAttribute('href'), '/en/writing/outer-wilds-reflection/');
    await englishSignal.click();
    assert.equal(new URL(page.url()).pathname, '/en/writing/outer-wilds-reflection/');

    await visit(page, routes.writing);
    assert.equal(await page.locator('.post-row').getByText(/约 \d+ 分钟/).count(), 0);
    await page.locator('[data-filter="game"]').click();
    assert.equal(await page.locator('.post-row:visible').count(), 3);
    await page.locator('.post-row:visible').first().hover();
    await capture(page, `1920-${nextTheme}-writing-filter-hover`);
    await page.locator('[data-filter="all"]').first().click();
    await page.getByRole('link', { name: /为什么我重新搭了/ }).click();
    await page.locator('.article-meta-top').getByText(/约 \d+ 分钟/).waitFor();
    await page.locator('.side-toc').hover();
    await page.waitForFunction(() => getComputedStyle(document.querySelector('.toc-panel')!).opacity === '1');
    await capture(page, `1920-${nextTheme}-reading-toc`);
    await page.locator('.toc-item-btn').nth(1).click();
    await page.waitForFunction(() => document.querySelectorAll('.toc-item-btn')[1].getAttribute('aria-current') === 'location');
    const code = page.locator('.expressive-code');
    await code.waitFor();
    await code.hover();
    await code.getByRole('button').click();
    assert.match(await page.evaluate(() => navigator.clipboard.readText()), /resolveTranslation/);
    if (colorScheme === 'light') await capture(page, '1920-dark-code-copy');
    await page.locator('#langToggle').click();
    assert.equal(new URL(page.url()).pathname, `/en${routes.reading}`);

    await visit(page, routes.games);
    assert.equal(await page.locator('.game-item .status-dot').count(), 0);
    assert.equal(await page.getByText('在玩', { exact: true }).count(), 0);
    await page.getByRole('link', { name: '2025', exact: true }).click();
    assert.equal(new URL(page.url()).hash, '#games-year-2025');
    await page.locator('.goty-showcase .goty-title').last().click();
    await page.locator('.back-btn').filter({ hasText: /游戏/ }).click();
    assert.equal(new URL(page.url()).pathname, routes.games);

    await visit(page, routes.gallery);
    await page.getByRole('button', { name: '摄影', exact: true }).click();
    await page.locator('.album-cover-card:visible').hover();
    await capture(page, `1920-${nextTheme}-gallery-photo-tab`);
    await page.getByRole('button', { name: '向右滚动' }).click();
    await page.waitForFunction(() => document.querySelector('.photostream-strip')!.scrollLeft > 0);
    await page.getByRole('link', { name: '查看全部' }).click();
    assert.equal(await page.locator('.stream-wall-item').count(), 7);

    await visit(page, routes.album);
    const [albumHead, paragraph, widePhoto] = await Promise.all([
      page.locator('.photo-essay-col > header').boundingBox(), page.locator('.photo-essay-prose > p').first().boundingBox(),
      page.locator('.photo-essay-prose > figure').first().boundingBox(),
    ]);
    assert(widePhoto!.width === 960 && paragraph!.width <= 680 && albumHead!.width <= 680);
    assert.equal(albumHead!.x, widePhoto!.x);
    assert.equal(paragraph!.x, widePhoto!.x);
    assert.equal(await page.locator('.photo-essay-prose figure').count(), 3);
    await page.locator('.photo-essay-prose figure [data-lightbox]').first().click();
    const modal = page.getByRole('dialog', { name: '图片全屏灯箱' });
    const next = modal.getByRole('button', { name: '下一张', includeHidden: true });
    const previous = modal.getByRole('button', { name: '上一张', includeHidden: true });
    const close = modal.getByRole('button', { name: '关闭灯箱' });
    await modal.locator('.pswp__item[aria-hidden="false"] img.pswp__img:not(.pswp__img--placeholder)').waitFor();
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
    await modal.getByRole('button', { name: '▶ 播放' }).click();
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
    await page.locator('.clip-card .clip-play-btn').click();
    await page.waitForFunction(() => document.querySelector<HTMLVideoElement>('.clip-card video')!.currentTime > 0);
    assert.equal((await inPageClip.boundingBox())?.height, posterRect.height);
    await capture(page, `1920-${nextTheme}-album-playing`);
    await page.locator('.clip-expand-btn').click();
    await modal.waitFor();
    assert.equal(await page.locator('.clip-card video').evaluate(video => (video as HTMLVideoElement).paused), true);
    await close.click();
    await modal.waitFor({ state: 'hidden' });

    await visit(page, '/gallery/kyoto/');
    assert.equal(await page.locator('.photo-essay-prose figcaption .frame-meta').count(), 2);
    await capture(page, `1920-${nextTheme}-album-kyoto`);
    await visit(page, routes.about);
    await page.getByRole('columnheader', { name: '项目', exact: true }).waitFor();
    await visit(page, '/writing/outer-wilds-reflection/');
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
    await medium.locator('.side-toc').hover();
    await capture(medium, `1440-${colorScheme}-english-toc`);
    await medium.context().close();

    const mobile = await open({ viewport: { width: 390, height: 844 }, colorScheme, isMobile: true, hasTouch: true });
    await visit(mobile, '/');
    const heroCopy = await mobile.locator('.hero-copy').boundingBox();
    const heroPortrait = await mobile.locator('.hero-portrait-wrap').boundingBox();
    assert(heroCopy && heroPortrait && heroPortrait.y >= heroCopy.y + heroCopy.height);
    assert(heroPortrait.width >= 240 && heroPortrait.x + heroPortrait.width <= 390);
    assert(await mobile.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await capture(mobile, `390-${colorScheme}-home`, true);
    await visit(mobile, '/en/');
    const navTop = (await mobile.locator('.nav-link').first().boundingBox())?.y;
    assert.equal((await mobile.locator('#themeToggle').boundingBox())?.y, navTop);
    await capture(mobile, `390-${colorScheme}-english-home`);
    await visit(mobile, routes.projects);
    await capture(mobile, `390-${colorScheme}-projects`);
    await visit(mobile, routes.games);
    await capture(mobile, `390-${colorScheme}-games`);
    await visit(mobile, routes.reading);
    await capture(mobile, `390-${colorScheme}-reading`);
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
  assert.deepEqual(errors, [], 'Browser console errors');
  console.log('Public site passed at 1920×1080, 1440×900, and 390×844 in light and dark themes.');
} finally {
  await browser.close();
}
