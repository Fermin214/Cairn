import assert from 'node:assert/strict';
import type { Browser, Request } from 'playwright';
import { mkdir, readdir, readFile, rename } from 'node:fs/promises';
import { join } from 'node:path';
import { button, canvas, checkLayout, field, observe, view, withSuite } from './harness.ts';

export function workspaceStartup(browser: Browser) {
  return withSuite(browser, 'workspace-startup', {}, async ({ open }) => {
    for (const [kind, delay] of [['projects', 0], ['about', 50], ['projects', -1], ['about', -1]] as const) {
      const page = await open({ viewport: { width: 1440, height: 900 } });
      const requests: string[] = [];
      page.on('request', request => requests.push(new URL(request.url()).pathname));
      await page.addInitScript(({ kind, delay }) => {
        const observer = new MutationObserver(() => {
          const link = document.querySelector<HTMLAnchorElement>(`nav a[href="#${kind}"]`);
          if (!link) return;
          observer.disconnect();
          if (delay === 0) link.click();
          if (delay > 0) setTimeout(() => link.click(), delay);
          const sample = () => {
            if (location.hash !== `#${kind}`) return requestAnimationFrame(sample);
            const editor = document.querySelector<HTMLElement>('.ProseMirror[contenteditable="true"]');
            document.body.dataset.testStartup = JSON.stringify({ editing: !!editor, text: editor?.textContent?.trim() ?? '' });
          };
          requestAnimationFrame(sample);
        });
        observer.observe(document, { childList: true, subtree: true });
      }, { kind, delay });
      await page.goto(delay < 0 ? `/#${kind}` : '/', { waitUntil: 'domcontentloaded' });
      await page.waitForFunction(() => document.body.hasAttribute('data-test-startup'));
      const frame = JSON.parse((await page.locator('body').getAttribute('data-test-startup'))!);
      assert(frame.editing && frame.text, `#${kind}, ${delay}ms：首帧需要有可编辑正文`);
      assert(!requests.includes(`/api/entities/${kind}/index`));
      assert(!requests.includes('/api/settings'));
      await page.context().close();
    }
  });
}

export function workspace(browser: Browser) {
  return withSuite(browser, 'workspace', { example: true }, async ({ atomicWriteFile, capture, envFile, open, temp }) => {
    for (const colorScheme of ['light', 'dark'] as const) {
      const intro = await open({ viewport: { width: 1920, height: 1080 }, colorScheme });
      await view(intro, 'overview');
      const create = button(intro, '选择内容文件夹');
      await create.hover();
      await capture(intro, `1920-${colorScheme}-workspace-intro`, colorScheme === 'light');
      await create.click();
      await intro.getByRole('dialog', { name: '开始建你的个人站' }).waitFor();
      await checkLayout(intro, `1920-${colorScheme}-workspace-path`);
      await button(intro, '取消').click();
      await button(intro, '关闭开站提示').click();
      await create.waitFor({ state: 'hidden' });
      if (colorScheme === 'light') {
        const title = intro.locator('.workspace .page-head h1:visible');
        const left = (await title.boundingBox())!.x;
        for (const [route, name] of [['overview', '概览'], ['articles', '文章'], ['games', '游戏'], ['gallery', '相册'], ['notes', '动态'], ['settings', '设置']]) {
          await view(intro, route);
          if (route === 'settings') await field(intro, '站点名称').waitFor();
          const heading = title.and(intro.getByRole('heading', { name, exact: true }));
          const { x, fontSize, fontFamily } = await heading.evaluate(node => {
            const { fontSize, fontFamily } = getComputedStyle(node);
            return { x: node.getBoundingClientRect().x, fontSize, fontFamily };
          });
          assert(Math.abs(x - left) < 1, route);
          assert.equal(fontSize, '34px', route);
          assert(fontFamily.includes('Noto Serif SC Variable'), route);
        }
        await intro.setViewportSize({ width: 1440, height: 900 });
        const sidebar = intro.locator('.sidebar');
        const sidebarWidth = (await sidebar.boundingBox())!.width;
        for (const [route, selector, name] of [['home', '.design-topbar', '网站设计'], ['projects', '.writing-toolbar', '项目'], ['about', '.writing-toolbar', '关于']]) {
          await view(intro, route);
          const bar = intro.locator(selector);
          const label = bar.locator('.design-title, .writing-label').and(intro.getByText(name, { exact: true }));
          await label.waitFor();
          assert.equal((await sidebar.boundingBox())!.width, sidebarWidth);
          assert.equal((await bar.boundingBox())!.height, 56);
          assert.equal((await label.boundingBox())!.x, sidebarWidth + 24);
          assert.equal(await label.evaluate(node => getComputedStyle(node).fontWeight), '500');
        }
      }
      await intro.context().close();
    }

    const mobile = { viewport: { width: 390, height: 844 }, colorScheme: 'light', isMobile: true, hasTouch: true, deviceScaleFactor: 1 } as const;
    const stale = await open({ viewport: { width: 1920, height: 1080 }, colorScheme: 'dark' });
    await view(stale, 'notes');
    await field(stale, '动态内容').fill('旧标签页的动态');
    const newDirectory = join(temp, '自己的 内容站');
    const previewOwner = await open(mobile);
    await view(previewOwner, 'overview');
    await button(previewOwner, '打开导航').click();
    const oldPreviewOpened = observe(previewOwner.waitForEvent('popup'));
    await previewOwner.getByRole('dialog', { name: '工作台导航' }).getByRole('button', { name: /^(本地预览|打开预览)$/ }).click();
    const oldPreview = await oldPreviewOpened;
    await oldPreview.getByRole('heading', { name: /欢迎来到 Cairn/ }).waitFor({ timeout: 40_000 });
    const oldPreviewUrl = oldPreview.url();
    const stylesheet = await oldPreview.locator('link[rel="stylesheet"][href^="/_astro/"]').first().getAttribute('href');
    assert(stylesheet);
    const cachedAsset = await fetch(new URL(stylesheet, oldPreviewUrl));
    assert(cachedAsset.ok);
    assert.match(cachedAsset.headers.get('cache-control') ?? '', /max-age=31536000.*immutable/);
    await cachedAsset.arrayBuffer();
    await previewOwner.context().close();
    const setup = await open(mobile);
    await view(setup, 'overview');
    await checkLayout(setup, '390-workspace-intro');
    await button(setup, '选择内容文件夹').click();
    await field(setup, '本地路径').fill(newDirectory);
    await checkLayout(setup, '390-workspace-path');
    await button(setup, '下一步').click();
    await field(setup, '站点名称').fill('松间手记');
    await field(setup, '自定义域名（选填）').fill('https://pine.example');
    await field(setup, '启用英文版').uncheck();
    await capture(setup, '390-workspace-details');
    const [switched] = await Promise.all([
      setup.waitForResponse(response => response.url().endsWith('/api/workspace/switch')),
      button(setup, '保存并切换').click(),
    ]);
    assert(switched.ok(), await switched.text());
    await setup.getByRole('dialog').waitFor({ state: 'hidden' });
    await setup.locator('.mobile-bar').getByText('松间手记', { exact: true }).waitFor();
    await view(setup, 'gallery');
    await button(setup, '媒体库').click();
    await setup.getByText('拖入照片、截图或视频').waitFor();
    assert.equal(await setup.locator('.media-tile').count(), 0);
    assert.equal(await setup.getByText('没有匹配的媒体').count(), 0);
    assert.equal(await setup.getByRole('group', { name: '筛选媒体' }).count(), 0);
    assert.equal(await setup.getByRole('checkbox', { name: /^未使用 / }).count(), 0);
    await assert.rejects(() => fetch(oldPreviewUrl));
    await view(setup, 'home');
    await canvas(setup).getByRole('textbox', { name: '开场' }).waitFor({ timeout: 30_000 });
    await capture(setup, '390-light-home-empty');
    assert((await readFile(envFile, 'utf8')).includes(newDirectory));
    const oldWrite = observe(stale.waitForResponse(response => response.request().method() === 'PUT' && response.status() === 412));
    await button(stale, '保存').click();
    await oldWrite;
    await stale.getByRole('alert').getByText('内容目录已切换，请刷新工作台。').waitFor();
    await capture(stale, '1920-dark-review-stale-workspace');
    assert.equal(await field(stale, '动态内容').inputValue(), '旧标签页的动态');
    assert.deepEqual(await readdir(join(newDirectory, 'notes')), []);
    await stale.context().close();
    await atomicWriteFile(join(newDirectory, 'notes', 'first-note.json'), JSON.stringify({
      id: 'first-note', date: new Date().toISOString().slice(0, 10), text: { zh: '新站第一条动态' }, status: 'published',
    }));
    const longNote = '草稿动态有很长的内容，窄屏只显示一行。'.repeat(7);
    await atomicWriteFile(join(newDirectory, 'notes', 'draft-note.json'), JSON.stringify({
      id: 'draft-note', date: new Date().toISOString().slice(0, 10), text: { zh: longNote }, status: 'draft',
    }));
    await view(setup, 'overview');
    await setup.locator('.creation-rhythm > span').first().waitFor();
    assert.equal(await setup.locator('.creation-rhythm > span').count(), 1);
    assert.equal(await setup.locator('.overview-counts strong').first().evaluate(node => getComputedStyle(node).fontWeight), '400');
    assert(await setup.locator('.overview .paper-section').evaluateAll(nodes => nodes.every(node => getComputedStyle(node).borderTopWidth === '0px')));
    const recentDraft = setup.locator('.recent-link').filter({ hasText: longNote });
    assert(await recentDraft.locator('.recent-title').evaluate(node => {
      const { whiteSpace, textOverflow } = getComputedStyle(node);
      return whiteSpace === 'nowrap' && textOverflow === 'ellipsis' && node.scrollWidth > node.clientWidth;
    }));
    assert.equal(await recentDraft.locator('.recent-title').getAttribute('title'), longNote);
    assert(await recentDraft.getByText('草稿', { exact: true }).isVisible());
    await checkLayout(setup, '390-overview-single-month');
    await view(setup, 'settings');
    await setup.getByText('自己的 内容站', { exact: true }).waitFor();
    assert.equal(await setup.getByText('自己的 内容站', { exact: true }).getAttribute('title'), newDirectory);
    await checkLayout(setup, '390-workspace-settings');
    const moved = join(temp, '搬走的 内容站');
    await rename(newDirectory, moved);
    const missingHeading = setup.getByRole('heading', { name: '这个文件夹还没有站点配置' });
    const missingRequests: string[] = [];
    const trackMissingRequests = (request: Request) => {
      const { pathname } = new URL(request.url());
      if (pathname.startsWith('/api/entities/')) missingRequests.push(pathname);
    };
    setup.on('request', trackMissingRequests);
    await setup.reload();
    await missingHeading.waitFor();
    await capture(setup, '390-review-workspace-missing');
    await button(setup, '选择其他文件夹').click();
    const switcher = setup.getByRole('dialog', { name: '选择内容文件夹' });
    await checkLayout(setup, '390-review-workspace-switch');
    await field(switcher, '本地路径').fill(moved);
    await button(switcher, '下一步').click();
    assert.equal(await field(switcher, '站点名称').inputValue(), '松间手记');
    assert.deepEqual(missingRequests, [], '缺站恢复页不应读取内容实体');
    setup.off('request', trackMissingRequests);
    const [reopened] = await Promise.all([
      setup.waitForResponse(response => response.url().endsWith('/api/workspace/switch')),
      button(switcher, '保存并切换').click(),
    ]);
    assert(reopened.ok(), await reopened.text());
    assert.equal((await reopened.json()).directory, moved);
    await switcher.waitFor({ state: 'hidden' });
    await setup.locator('.mobile-bar').getByText('松间手记', { exact: true }).waitFor();
    await setup.locator('.creation-rhythm > span').first().waitFor();
    assert.equal(await setup.evaluate(() => location.hash), '#overview');
    assert((await readFile(envFile, 'utf8')).includes(moved));
    const restored = join(temp, '已恢复的 内容站');
    await rename(moved, restored);
    await mkdir(join(moved, '.cairn'), { recursive: true });
    missingRequests.length = 0;
    setup.on('request', trackMissingRequests);
    await setup.goto('/?missing#home');
    await missingHeading.waitFor();
    const [initialized] = await Promise.all([
      setup.waitForResponse(response => response.url().endsWith('/api/workspace/switch')).then(response => {
        setup.off('request', trackMissingRequests);
        return response;
      }),
      button(setup, '在此目录初始化站点').click(),
    ]);
    assert.deepEqual(missingRequests, [], '从网站设计进入缺站恢复页也不应读取内容实体');
    assert(initialized.ok(), await initialized.text());
    await setup.locator('.mobile-bar').getByText('我的站点', { exact: true }).waitFor();
    await setup.getByRole('heading', { name: '概览', exact: true }).waitFor();
    assert.equal(JSON.parse(await readFile(join(moved, 'site.json'), 'utf8')).name, '我的站点');
    await setup.context().close();
  });
}
