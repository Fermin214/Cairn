import assert from 'node:assert/strict';
import type { Browser } from 'playwright';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { writeBundleFile } from '@cairn/shared';
import { loadContent } from '@cairn/shared/node';
import type { Page } from 'playwright';
import { button, canvas, checkLayout, field, observe, put, uploadEvent, view, withSuite } from './harness.ts';

const saveHome = (page: Page) => observe(page.waitForResponse(response => response.request().method() === 'PATCH' && response.url().endsWith('/api/home') && response.ok()));
async function homePanel(page: Page, panel: string) {
  const map: Record<string, { tab: string; anchor?: string }> = {
    '名片': { tab: '名片' },
    '主图': { tab: '名片' },
    '首页近况': { tab: '名片' },
    '联系与外链': { tab: '名片', anchor: 'links' },
    '结构': { tab: '结构' },
    '首页组合': { tab: '结构' },
    '导航': { tab: '结构' },
    '外观': { tab: '外观' },
  };
  const target = map[panel] ?? { tab: panel };
  await button(page, target.tab).click();
  await page.getByRole('complementary', { name: '网站设计面板' }).waitFor();
  if (target.anchor) {
    await page.locator(`[data-anchor="${target.anchor}"]`).scrollIntoViewIfNeeded();
  }
}

export function homePreview(browser: Browser) {
  return withSuite(browser, 'home-preview', {}, async ({ address, app, atomicWriteBundle, atomicWriteFile, capture, closeApp, directory, open, picture, sameOrigin, store }) => {
    const beforeVisual = store.site();
    for (const [width, height] of [[2560, 1440], [1920, 1080], [1440, 900], [390, 844]]) {
      for (const colorScheme of ['light', 'dark'] as const) {
        const shot = await open({ viewport: { width, height }, colorScheme, hasTouch: width === 390 });
        const tag = `${width}-${colorScheme}-home`;
        await view(shot, 'home');
        const greeting = canvas(shot).getByRole('textbox', { name: '开场' });
        await greeting.waitFor({ timeout: 30_000 });
        assert((await shot.locator('.home-canvas').boundingBox())!.width > 300);
        assert.equal(await greeting.evaluate(node => getComputedStyle(node.ownerDocument.documentElement).scrollbarWidth), 'thin');
        await greeting.focus();
        await capture(shot, `${tag}-full`, width === 1440);
        await homePanel(shot, '联系与外链');
        const inspector = (await shot.getByRole('complementary', { name: '网站设计面板' }).boundingBox())!;
        if (width === 390) assert(inspector.height > 100);
        else assert(inspector.width >= 300);
        await checkLayout(shot, `${tag}-links`);
        await shot.getByRole('complementary', { name: '网站设计面板' }).getByRole('button', { name: '收起编辑栏' }).click();
        if (colorScheme === 'dark') {
          const menu = canvas(shot).locator('.mobile-menu-btn');
          if (await menu.isVisible()) await menu.click();
          await canvas(shot).locator('#langToggle').click();
          await canvas(shot).getByRole('textbox', { name: 'Greeting' }).waitFor();
          await checkLayout(shot, `${tag}-english`);
        }
        if (width === 2560 && colorScheme === 'light') {
          const description = canvas(shot).getByRole('textbox', { name: '介绍' });
          await description.focus();
          const oneLine = (await description.boundingBox())!.height;
          const saved = saveHome(shot);
          await description.fill('第一行。\n第二行。\n第三行。');
          assert((await description.boundingBox())!.height > oneLine);
          await saved;
          await checkLayout(shot, `${tag}-autogrow`);
          const reverted = saveHome(shot);
          await description.fill(beforeVisual.description.zh ?? '');
          await reverted;
        }
        await shot.context().close();
      }
    }
    const stopped = await app.inject({ method: 'DELETE', url: '/api/preview', headers: sameOrigin });
    assert.equal(stopped.statusCode, 200, stopped.body);

    const page = await open({ viewport: { width: 1440, height: 900 }, colorScheme: 'light' });
    await view(page, 'overview');
    const previewTab = observe(page.waitForEvent('popup'));
    const previewStarted = observe(page.waitForResponse(response => response.url().endsWith('/api/preview') && response.request().method() === 'POST'));
    await button(page, '本地预览').click();
    const previewResponse = await previewStarted;
    assert(previewResponse.ok(), await previewResponse.text());
    const preview = await previewTab;
    await preview.getByRole('heading', { name: /欢迎来到 Cairn/ }).waitFor({ timeout: 30_000 });
    assert.equal(await preview.locator('[data-cairn-inline], .cairn-canvas-pencil, .draft-mark, .cairn-selection').count(), 0);
    await preview.locator('#langToggle').click();
    await preview.getByRole('heading', { name: /welcome to Cairn/ }).waitFor();
    await preview.close();
    const reopenedTab = observe(page.waitForEvent('popup'));
    await button(page, '打开预览').click();
    const reopened = await reopenedTab;
    await reopened.getByRole('heading', { name: /欢迎来到 Cairn/ }).waitFor();
    assert.equal(await reopened.locator('.cairn-selection').count(), 0);
    await reopened.close();
    const stoppedPreview = observe(page.waitForResponse(response =>
      response.url().endsWith('/api/preview') && response.request().method() === 'DELETE', { timeout: 30_000 }));
    await button(page, '停止预览').click();
    const stoppedResponse = await stoppedPreview;
    assert(stoppedResponse.ok(), await stoppedResponse.text());

    const patchCopy = async (changes: { field: string; value: string | null }[]) => {
      const response = await app.inject({ method: 'PATCH', url: '/api/home', headers: sameOrigin, payload: { changes } });
      assert.equal(response.statusCode, 200, response.body);
    };
    await patchCopy([{ field: 'copy.homeRecentWriting.zh', value: '自定义文章标题' }]);
    await view(page, 'home');
    const card = page.getByRole('complementary', { name: '网站设计面板' });
    await card.waitFor();
    await canvas(page).locator('#langToggle').click({ timeout: 30_000 });
    const englishGreeting = canvas(page).getByRole('textbox', { name: 'Greeting' });
    await englishGreeting.waitFor({ timeout: 30_000 });
    let save = saveHome(page);
    await englishGreeting.fill('Hello from Studio');
    await save;
    await checkLayout(page, '1440-home-inline-en');
    await canvas(page).locator('#langToggle').click();
    await canvas(page).getByRole('textbox', { name: '开场' }).waitFor();
    await homePanel(page, '首页近况');
    const introLink = button(page.getByRole('group', { name: '介绍格式' }), '链接');
    assert.equal(await introLink.getAttribute('title'), '链接');
    assert.equal(await introLink.locator('svg[aria-hidden="true"]').count(), 1);
    assert.equal(await introLink.innerText(), '');
    const frame = await (await page.locator('iframe[title="网站编辑预览"]').elementHandle())!.contentFrame();
    const savedPulse = page.locator('.save-state[data-status="saved"]').filter({ hasText: /^已保存$/ });
    const waitForCopy = (fieldName: string, text: string | null) => observe(page.waitForResponse(response =>
      response.url().endsWith('/api/home') && response.request().method() === 'PATCH' && response.ok() &&
      response.request().postDataJSON().changes.some((change: { field: string; value: unknown }) => change.field === fieldName && change.value === text)));
    for (const [key, label, fromCard, fromCanvas] of [
      ['greeting', '开场', '你好，从名片编辑', '你好，从画布编辑'],
      ['description', '介绍', '**介绍从名片写入画布。**', '~~介绍从画布写回名片。~~'],
    ] as const) {
      const cardInput = field(card, label);
      const inline = canvas(page).getByRole('textbox', { name: label, exact: true });
      await inline.waitFor();
      const cardSaved = waitForCopy(`${key}.zh`, fromCard);
      await cardInput.fill(fromCard);
      await cardInput.press('Control+s');
      await Promise.all([cardSaved, savedPulse.waitFor({ state: 'visible' })]);
      await frame!.waitForFunction(({ label, text }) => document.querySelector<HTMLTextAreaElement>(`textarea[aria-label="${label}"]`)?.value === text,
        { label, text: fromCard }, { polling: 100 });
      if (key === 'description') await canvas(page).locator('.hero-description strong').filter({ hasText: '介绍从名片写入画布。' }).waitFor();

      const canvasSaved = waitForCopy(`${key}.zh`, fromCanvas);
      await inline.fill(fromCanvas);
      if (key === 'description') {
        await inline.press('Control+s');
        await Promise.all([canvasSaved, savedPulse.waitFor({ state: 'visible' })]);
      } else {
        await canvasSaved;
      }
      assert.equal(await cardInput.inputValue(), fromCanvas);
      if (key === 'description') {
        await inline.blur();
        await canvas(page).locator('.hero-description del').filter({ hasText: '介绍从画布写回名片。' }).waitFor();
        const nextParagraph = `${fromCanvas}\n续写。`;
        const returnSaved = waitForCopy('description.zh', nextParagraph);
        await cardInput.fill(nextParagraph);
        await cardInput.press('Control+End');
        await cardInput.press('Enter');
        await returnSaved;
        await cardInput.press('Control+s');
        await savedPulse.waitFor({ state: 'visible' });
        assert.equal(await cardInput.inputValue(), `${nextParagraph}\n`);
        assert.equal(await cardInput.evaluate((input: HTMLTextAreaElement) => input.selectionStart), nextParagraph.length + 1);
      }
    }
    await field(page, '近况').first().fill('最近在读《山与海》');
    save = put(page);
    await field(page, '近况').first().press('Control+s');
    await save;
    assert.equal(JSON.parse(await readFile(join(directory, 'now.json'), 'utf8'))[0].text.zh, '最近在读《山与海》');
    const nowPath = join(directory, 'now.json');
    const nowBefore = await readFile(nowPath, 'utf8');
    save = put(page);
    await button(page, '移除近况').first().click();
    await save;
    assert.doesNotMatch(await readFile(nowPath, 'utf8'), /山与海/);
    await checkLayout(page, '1440-home-undo');
    save = put(page);
    await button(page, '撤销').click();
    await save;
    assert.equal(await readFile(nowPath, 'utf8'), nowBefore);
    const nowCount = await field(page, '近况').count();
    await button(page, '新增一条').click();
    await page.waitForTimeout(850);
    assert.equal(await field(page, '近况').count(), nowCount + 1);
    const newNow = field(page, '近况').nth(nowCount);
    await newNow.fill('新增近况测试');
    save = put(page);
    await newNow.press('Control+s');
    await save;
    assert.equal(store.get('now', 'index')?.data.find(item => item.text.zh === '新增近况测试')?.status, 'published');
    await homePanel(page, '联系与外链');
    await page.getByRole('heading', { name: '联系与外链', exact: true }).waitFor();
    const linksBefore = store.site();
    const socialRows = page.locator('.social-edit-row');
    const linkCount = await socialRows.count();
    await button(page, '新增外链').click();
    await page.waitForTimeout(850);
    assert.equal(await socialRows.count(), linkCount + 1);
    const socialRow = socialRows.nth(linkCount);
    const newLink = { icon: 'link', label: { zh: '新外链' }, url: 'https://example.test/new-link' };
    assert.equal(await field(socialRow, '平台').inputValue(), newLink.icon);
    await field(socialRow, '外链名称').fill(newLink.label.zh);
    save = saveHome(page);
    await field(socialRow, '外链地址').fill(newLink.url);
    await save;
    assert.deepEqual(store.site().social, [...linksBefore.social, newLink]);

    const footerRows = page.locator('.link-edit-row').filter({ has: field(page, '页脚名称') });
    const footerCount = await footerRows.count();
    await button(page, '新增页脚链接').click();
    await page.waitForTimeout(850);
    assert.equal(await footerRows.count(), footerCount + 1);
    const footerRow = footerRows.nth(footerCount);
    const newFooter = { label: '新页脚', url: 'https://example.test/new-footer' };
    await field(footerRow, '页脚名称').fill(newFooter.label);
    save = saveHome(page);
    await field(footerRow, '页脚链接').fill(newFooter.url);
    await save;
    assert.deepEqual(store.site().footer, [...linksBefore.footer, newFooter]);

    const previousHero = store.get('site', 'index')!;
    const siteFile = join(directory, 'site.json');
    await atomicWriteFile(siteFile, JSON.stringify({ ...previousHero.data, hero: { ...previousHero.data.hero!, x: 20, y: 80 } }));
    await view(page, 'home');
    await homePanel(page, '主图');
    const hero = page.locator('[data-anchor=hero] .cover-frame').nth(1);
    assert.equal(await page.getByLabel(/主图替代文字/).count(), 0);
    const savedHero = saveHome(page);
    await hero.dispatchEvent('drop', { dataTransfer: await uploadEvent(page, picture, '松枝.jpg') });
    await hero.locator('img[src^="/api/media/media-"]').waitFor();
    await hero.hover();
    await savedHero;
    const newHero = store.get('site', 'index')?.data.hero;
    assert(newHero);
    assert.notEqual(newHero.mediaId, previousHero.data.hero?.mediaId);
    assert.deepEqual([newHero.x, newHero.y], [50, 50]);
    const slider = page.locator('[data-anchor=hero] input[type=range]').first();
    const focalSaved = saveHome(page);
    await slider.press('Home');
    await focalSaved;
    assert.equal(store.site().hero?.x, 0);
    await capture(page, '1440-home');
    await homePanel(page, '首页组合');
    await page.getByRole('heading', { name: '首页区块标题' }).scrollIntoViewIfNeeded();
    await capture(page, '1440-home-section-titles');
    const title = field(page, '最近文章');
    const documentStart = await frame!.evaluate(() => performance.timeOrigin);
    assert.equal(await title.inputValue(), '自定义文章标题');
    const titleCleared = waitForCopy('copy.homeRecentWriting.zh', null);
    await title.fill('');
    await title.press('Control+s');
    await Promise.all([titleCleared, savedPulse.waitFor({ state: 'visible' })]);
    assert.equal(store.site().copy?.homeRecentWriting?.zh, undefined);
    await canvas(page).getByRole('textbox', { name: '最近文章标题' }).and(canvas(page).getByPlaceholder('最近文章', { exact: true })).waitFor();

    const description = store.site().description;
    const renderedIntro = canvas(page).locator('.cairn-intro-render');
    await patchCopy([{ field: 'description.zh', value: null }]);
    await renderedIntro.getByText(description.en!, { exact: true }).waitFor();
    await patchCopy([{ field: 'description.en', value: '**Updated English introduction**' }]);
    await renderedIntro.locator('strong').filter({ hasText: /^Updated English introduction$/ }).waitFor();
    assert.equal(await frame!.evaluate(() => performance.timeOrigin), documentStart);
    await patchCopy([{ field: 'description.zh', value: description.zh! }, { field: 'description.en', value: description.en! }]);
    await renderedIntro.locator('p').filter({ hasText: /^续写。$/ }).waitFor();

    await homePanel(page, '联系与外链');
    await page.getByRole('heading', { name: '社交外链' }).scrollIntoViewIfNeeded();
    await capture(page, '1440-home-links');
    const beforeExternalFooter = store.site();
    const footer = field(page, '页脚链接').first();
    const externallyEditedUrl = 'https://example.test/external-footer';
    const [firstFooter, ...otherFooters] = beforeExternalFooter.footer;
    const externalFooter = [{ ...firstFooter, url: externallyEditedUrl }, ...otherFooters];
    await atomicWriteFile(siteFile, JSON.stringify({ ...beforeExternalFooter, footer: externalFooter }));
    await page.waitForFunction(url => document.querySelector<HTMLInputElement>('input[name="页脚链接"]')?.value === url, externallyEditedUrl);
    const email = field(page, '联系邮箱');
    const savedWhileIncomplete = saveHome(page);
    await footer.fill('');
    await email.fill('edited@example.test');
    await savedWhileIncomplete;
    assert.deepEqual(store.site().footer, externalFooter);
    const restoredLinks = saveHome(page);
    await footer.fill(firstFooter.url);
    await email.fill(beforeExternalFooter.email ?? '');
    await restoredLinks;
    assert.deepEqual(store.site().footer, beforeExternalFooter.footer);
    const linkRemoved = saveHome(page);
    await button(socialRow, '移除外链').click();
    await linkRemoved;
    const footerRemoved = saveHome(page);
    await button(footerRow, '移除页脚链接').click();
    await footerRemoved;
    assert.deepEqual(store.site().social, linksBefore.social);
    assert.deepEqual(store.site().footer, linksBefore.footer);
    await homePanel(page, '外观');
    await button(page, '从图片取色').click();
    const sample = page.getByRole('region', { name: '主图取色预览' });
    await sample.locator('.sample-dot-item').first().waitFor();
    await button(sample, '取消').click();
    await sample.waitFor({ state: 'hidden' });
    await button(page, '从图片取色').click();
    await sample.locator('.sample-dot-item').first().waitFor();
    const externalTheme = await app.inject({ method: 'PATCH', url: '/api/appearance', headers: sameOrigin,
      payload: { colors: { bg: '#fafafa' } } });
    assert.equal(externalTheme.statusCode, 200, externalTheme.body);
    await sample.waitFor({ state: 'hidden' });
    const appearanceFrame = await (await page.locator('iframe[title="网站编辑预览"]').elementHandle())!.contentFrame();
    assert(appearanceFrame);
    await appearanceFrame.waitForFunction(() => getComputedStyle(document.documentElement).getPropertyValue('--bg').trim() === '#fafafa');
    await Promise.all([appearanceFrame.waitForNavigation(), appearanceFrame.evaluate(() => { setTimeout(() => location.reload(), 0); })]);
    await appearanceFrame.waitForFunction(() => getComputedStyle(document.documentElement).getPropertyValue('--bg').trim() === '#fafafa');
    const publicContent = loadContent(directory);
    assert(publicContent.now.some(item => item.text.zh === '新增近况测试'));
    await canvas(page).locator('.nav-link[href*="/notes/"]').click();
    const externalNote = store.get('notes', '2026-12-08')!;
    const canvasNote = canvas(page).locator('#note-2026-12-08');
    await canvasNote.waitFor();
    const noteFile = join(directory, 'notes', `${externalNote.key}.json`);
    const noteText = Array.from({ length: 15 }, (_, index) => `画布更新动态 ${index + 1}。${'日光照在石阶上，蕨类和青苔的颜色层层叠叠。'.repeat(3)}`).join('\n\n');
    await atomicWriteFile(noteFile, JSON.stringify({ ...externalNote.data, text: { ...externalNote.data.text, zh: noteText } }));
    await button(canvasNote, '展开').click();
    await button(canvasNote, '收起').waitFor();
    await atomicWriteFile(noteFile, JSON.stringify(externalNote.data));
    await page.context().close();

    for (const colorScheme of ['light', 'dark'] as const) {
      const wide = await open({ viewport: { width: 1920, height: 1080 }, colorScheme });
      await view(wide, 'home');
      await canvas(wide).getByRole('textbox', { name: '开场' }).waitFor({ timeout: 30_000 });
      await checkLayout(wide, `1920-${colorScheme}-home-closed`);
      await homePanel(wide, '首页近况');
      await checkLayout(wide, `1920-${colorScheme}-home`);
      await button(wide, '移除近况').first().click();
      await button(wide, '撤销').hover();
      await checkLayout(wide, `1920-${colorScheme}-home-undo`);
      await button(wide, '撤销').click();
      await wide.context().close();
    }

    const mobile = await open({ viewport: { width: 390, height: 844 }, colorScheme: 'light', isMobile: true, hasTouch: true, deviceScaleFactor: 1 });
    await view(mobile, 'home');
    assert(await mobile.evaluate(() => {
      const style = getComputedStyle(document.documentElement);
      return parseFloat(style.getPropertyValue('--text-meta')) <= parseFloat(style.getPropertyValue('--text-ui'))
        && parseFloat(style.getPropertyValue('--text-row')) <= parseFloat(style.getPropertyValue('--text-body'));
    }));
    await canvas(mobile).getByRole('textbox', { name: '开场' }).waitFor({ timeout: 30_000 });
    await checkLayout(mobile, '390-home-closed');
    await homePanel(mobile, '首页近况');
    await capture(mobile, '390-home');
    const target = button(mobile, '链接到').first();
    await target.click();
    const noTarget = button(mobile.getByRole('dialog', { name: '链接到' }), '无');
    assert.equal(await target.evaluate(element => getComputedStyle(element).justifyContent), 'space-between');
    assert.equal(await target.locator('svg[aria-hidden="true"]').count(), 1);
    assert.match(await noTarget.evaluate(element => getComputedStyle(element).justifyContent), /^(?:(?:flex|flow)-)?start$/);
    await checkLayout(mobile, '390-home-target-picker');
    await mobile.keyboard.press('Escape');
    await view(mobile, 'home');
    assert(await mobile.evaluate(() => {
      const style = getComputedStyle(document.documentElement);
      return parseFloat(style.getPropertyValue('--text-meta')) <= parseFloat(style.getPropertyValue('--text-ui'))
        && parseFloat(style.getPropertyValue('--text-row')) <= parseFloat(style.getPropertyValue('--text-body'));
    }));
    const greeting = canvas(mobile).getByRole('textbox', { name: '开场' });
    await greeting.waitFor({ timeout: 30_000 });
    const savedGreeting = saveHome(mobile);
    await greeting.fill('欢迎回来');
    await savedGreeting;
    await checkLayout(mobile, '390-home-pending');
    await mobile.reload();
    assert.equal(await greeting.inputValue({ timeout: 30_000 }), '欢迎回来');

    await mobile.context().close();

    const finalSite = store.site();
    await atomicWriteFile(siteFile, JSON.stringify({ ...finalSite, hero: { mediaId: 'observatory', x: 37, y: 65 } }));
    const article = join(directory, 'articles', 'quiet-web-reading', 'index.md');
    const finalArticle = store.get('articles', 'quiet-web-reading')!;
    await atomicWriteFile(article, writeBundleFile(finalArticle.data, 'zh', `${finalArticle.body?.zh ?? ''}\n\n最后一段只准备中文。`, await readFile(article, 'utf8')));
    await atomicWriteFile(siteFile, JSON.stringify({ ...store.site(), bilingual: true }));
    for (const [width, height] of [[2560, 1440], [1920, 1080], [1440, 900], [390, 844]]) {
      for (const colorScheme of ['light', 'dark'] as const) {
        const shot = await open({ viewport: { width, height }, colorScheme });
        const tag = `${width}-${colorScheme}-stage-c`;
        await view(shot, 'home');
        const inline = canvas(shot).getByRole('textbox', { name: '介绍' });
        await inline.waitFor({ timeout: 30_000 });
        await inline.focus();
        await checkLayout(shot, `${tag}-home-inline`);
        if (width === 1440) {
          const frameWidth = await inline.evaluate(node => node.ownerDocument.defaultView!.innerWidth);
          assert(frameWidth > 860, `1440 宽屏桌面画布不应被挤破 860 断点，实际 ${frameWidth}`);
        }
        await homePanel(shot, '主图');
        const hero = shot.locator('[data-anchor=hero] .cover-frame').nth(1);
        await hero.scrollIntoViewIfNeeded();
        await checkLayout(shot, `${tag}-hero`);
        if (width === 390) {
          await homePanel(shot, '首页近况');
          await button(shot, '新增一条').click();
          const row = shot.locator('.now-edit-row').last();
          const invalid = shot.getByText('请填写近况正文，或移除这条近况。');
          assert.equal(await invalid.count(), 0);
          const link = button(row, '链接到');
          await link.click();
          const picker = shot.getByRole('dialog', { name: '链接到' });
          const search = field(picker, '搜索链接到');
          await search.press('ArrowDown');
          await search.press('Enter');
          await invalid.scrollIntoViewIfNeeded();
          await checkLayout(shot, `${tag}-unsaved-now`);
          await button(row, '移除近况').click();
          await invalid.waitFor({ state: 'hidden' });
        }
        await homePanel(shot, '外观');
        await shot.getByText('展开颜色明细', { exact: true }).click();
        await capture(shot, `${tag}-appearance`, width === 1440 && colorScheme === 'light');
        await shot.context().close();
      }
    }

    const stageEHeaders = { ...sameOrigin, 'Content-Type': 'application/json' };
    for (const key of ['g-observatory', 'g-outer-wilds']) {
      const game = store.get('games', key)!;
      await atomicWriteFile(join(directory, 'games', `${key}.json`), JSON.stringify({ ...game.data, note: {}, gotyQuote: undefined }));
    }
    const previewStart = await fetch(`${address}/api/preview`, {
      method: 'POST', headers: stageEHeaders, body: JSON.stringify({ session: 'stage-e' }),
    });
    assert(previewStart.ok);
    const { url: stageEPreviewUrl } = await previewStart.json() as { url: string };
    for (const [label, viewport, colorScheme] of [
      ['1440-light', { width: 1440, height: 900 }, 'light'],
      ['440-dark', { width: 440, height: 844 }, 'dark'],
      ['390-light', { width: 390, height: 844 }, 'light'],
    ] as const) {
      const pv = await open({ viewport, colorScheme });
      await pv.goto(stageEPreviewUrl);
      await pv.locator('.cairn-selection').waitFor({ timeout: 30_000 });
      assert.equal(await pv.locator('footer .cairn-selection').count(), 0);
      const barBox = await pv.locator('.cairn-selection').boundingBox();
      assert(barBox && barBox.y >= 0 && barBox.y + barBox.height <= viewport.height);
      if (label === '440-dark' || label === '1440-light') {
        if (label === '440-dark') {
          await pv.locator('#cairnPick').click();
          await pv.locator('.mobile-menu-btn').click();
          await pv.locator('#mobile-menu .nav-link').first().click();
          await pv.locator('#mobile-menu').waitFor({ state: 'hidden' });
          assert(await pv.locator('#cairnShare').evaluate(node => node === document.activeElement));
          const delivered = observe(pv.waitForResponse(response => response.url().endsWith('/__cairn_selection') && !!response.request().postDataJSON()?.target));
          await pv.locator('#cairnShare').click();
          assert.equal((await delivered).request().postDataJSON().target.field, 'sections');
          await pv.locator('#cairnShare').waitFor({ state: 'hidden' });
        }
        await pv.locator('#cairnPick').click();
        await pv.locator('.hero-greeting').click();
        await pv.locator('#cairnShare').waitFor();
        await capture(pv, `stage-e-${label}-preview-picking`, label === '1440-light');
        await pv.locator('#cairnShare').click();
        await pv.locator('#cairnShare').waitFor({ state: 'hidden' });
        const shareFeedback = pv.locator('#cairnShareFeedback');
        await shareFeedback.waitFor();
        assert.equal(await pv.locator('#cairnPick').getAttribute('aria-pressed'), 'false');
        await checkLayout(pv, `stage-e-${label}-preview-shared`);
        await shareFeedback.waitFor({ state: 'hidden' });
        await pv.reload();
        await pv.locator('#cairnPick').waitFor();
        await shareFeedback.waitFor({ state: 'hidden' });
        if (label === '1440-light') {
          await pv.goto(new URL('games/', stageEPreviewUrl).href);
          const noNote = pv.locator('.game-item').filter({ hasText: '群山观测者' });
          const noQuote = pv.locator('.goty-showcase').filter({ hasText: '星际拓荒' });
          await noNote.waitFor();
          await noQuote.waitFor();
          assert.equal(await noNote.locator('.game-note').count(), 0);
          assert.equal(await noQuote.locator('.goty-quote').count(), 0);
          for (const [path, selector, kind, field] of [
            ['', '.now-signal-item:visible', 'now'], ['', '.hero-socials', 'site', 'social'],
            ['', '.footer-links', 'site', 'footer'], ['', '.footer-brand-year', 'site', 'copyright'],
            ['', '.hero-portrait-wrap', 'site', 'hero'], ['', '.nav-links', 'site', 'sections'],
            ['games/', '.game-item[data-cairn-field]', 'games'], ['gallery/', '.album-cover-card', 'gallery'],
            ['gallery/outer-wilds/', '.page-heading h1', 'gallery'], ['notes/', '.note-entry', 'notes'],
            ['', '.post-row .post-title', 'articles', 'title'], ['writing/', '.post-row .post-excerpt[data-cairn-field]', 'articles', 'description'],
            ['writing/rebuilding-cairn-site/', '.prose', 'articles', 'body'],
            ['about/', '.about-prose', 'about'], ['projects/', '.projects-prose', 'projects'],
          ] as const) {
            await pv.goto(new URL(path, stageEPreviewUrl).href);
            await pv.locator('#cairnPick').click();
            const element = pv.locator(selector).first();
            if (await element.evaluate(node => node.tagName === 'A')) await element.click();
            else await element.press('Enter');
            const delivered = observe(pv.waitForResponse(response => response.url().endsWith('/__cairn_selection') && !!response.request().postDataJSON()?.target));
            await pv.locator('#cairnShare').click();
            const response = await delivered;
            assert(response.ok());
            const { target } = response.request().postDataJSON();
            assert.equal(target.kind, kind);
            if (field) assert.equal(target.field, field);
          }
          await pv.goto(stageEPreviewUrl);
          await pv.locator('#langToggle').click();
          await pv.getByRole('button', { name: 'Select content' }).waitFor();
          await checkLayout(pv, 'stage-e-1440-light-preview-en');
        }
      } else {
        await checkLayout(pv, `stage-e-${label}-preview-selection`);
      }
      await pv.context().close();
    }
    await fetch(`${address}/api/preview`, { method: 'DELETE', headers: stageEHeaders, body: JSON.stringify({}) });

    const forest = { title: { zh: '林间笔记', en: 'Forest notes' }, category: 'essay', date: '2026-12-14', status: 'published' };
    await atomicWriteBundle(join(directory, 'articles', 'forest-notes'), {
      'index.md': writeBundleFile(forest, 'zh', ''),
      'index.en.md': writeBundleFile(forest, 'en', 'The forest is quiet.'),
    });
    const switchCheck = await open({ viewport: { width: 1440, height: 900 }, colorScheme: 'light' });
    await switchCheck.goto(`${address}/?siteRoute=writing%2Fforest-notes&locale=en`);
    await switchCheck.getByRole('textbox', { name: 'Article title' }).waitFor({ timeout: 20_000 });
    await field(switchCheck, 'English body').getByText('The forest is quiet.').waitFor();
    await switchCheck.goto(`${address}/?siteRoute=&locale=zh`);
    await canvas(switchCheck).getByRole('textbox', { name: '开场' }).waitFor({ timeout: 20_000 });
    const reopenedPreview = await switchCheck.request.post(`${address}/api/preview`, { headers: sameOrigin, data: {} });
    const selection = await open({ viewport: { width: 1440, height: 900 } });
    await selection.goto(new URL('writing/forest-notes/?cairn-session=foreground', (await reopenedPreview.json()).url).href);
    await selection.locator('#cairnPick').click();
    const prose = selection.locator('.prose');
    assert.equal(await prose.getAttribute('lang'), 'en');
    await prose.press('Enter');
    const delivery = observe(selection.waitForResponse(response => response.url().endsWith('/__cairn_selection') && !!response.request().postDataJSON()?.target));
    await selection.locator('#cairnShare').click();
    const picked = await delivery;
    assert(picked.ok());
    assert.deepEqual(picked.request().postDataJSON().target, { kind: 'articles', id: 'forest-notes', field: 'body', locale: 'en' });
    await selection.context().close();
    await switchCheck.context().close();

    const firstNoteData = {
      id: 'dsh-switch-first', date: '2026-12-14', text: { zh: '从预览点选的动态。' }, status: 'published',
    };
    const secondNoteData = {
      id: 'dsh-switch-second', date: '2026-12-15', text: { zh: '切回工作台前正在编辑的动态。' }, status: 'published',
    };
    await atomicWriteFile(join(directory, 'notes', `${firstNoteData.id}.json`), JSON.stringify(firstNoteData));
    await atomicWriteFile(join(directory, 'notes', `${secondNoteData.id}.json`), JSON.stringify(secondNoteData));
    const firstNote = store.get('notes', firstNoteData.id)!;
    const secondNote = store.get('notes', secondNoteData.id)!;
    const embedded = await open({ viewport: { width: 1440, height: 900 }, colorScheme: 'light' });
    await embedded.route('**/dsh-fixture', route => route.fulfill({ contentType: 'text/html',
      body: '<iframe src="/?siteRoute=&locale=zh" style="width:100%;height:95vh;border:0"></iframe>' }));
    await embedded.goto(`${address}/dsh-fixture`);
    const studioFrame = embedded.frameLocator('iframe');
    await studioFrame.frameLocator('iframe[title="网站编辑预览"]').getByRole('textbox', { name: '开场' }).waitFor();
    const previewIframe = studioFrame.locator('iframe[title="网站编辑预览"]');
    const canvasUrl = await previewIframe.getAttribute('src');
    const originalIframe = await previewIframe.elementHandle();
    const inspector = studioFrame.getByRole('complementary', { name: '网站设计面板' });
    await embedded.evaluate(() => document.querySelector('iframe')!.contentWindow!.postMessage({ type: 'cairn:studio-connect' }, location.origin));
    for (const [selection, heading, anchor] of [
      [{ kind: 'site', field: 'sections' }, '结构与导航', 'nav'],
      [{ kind: 'now', id: 'game' }, '个人名片', 'now-game'],
      [{ kind: 'site', field: 'sections' }, '结构与导航', 'nav'],
      [{ kind: 'site', field: 'footer' }, '个人名片', 'footer'],
    ] as const) {
      await embedded.evaluate(target => document.querySelector('iframe')!.contentWindow!.postMessage({
        type: 'cairn:studio-navigate', hash: '#home', route: '', locale: 'zh', selection: target,
      }, location.origin), selection);
      await inspector.getByText(heading, { exact: true }).waitFor();
      const section = inspector.locator(`[data-anchor="${anchor}"]`);
      await section.waitFor();
      const frame = await (await embedded.locator('iframe').elementHandle())!.contentFrame();
      await frame!.waitForFunction(selector => {
        const section = document.querySelector(selector)?.getBoundingClientRect();
        const inspector = document.querySelector('.home-inspector')?.getBoundingClientRect();
        return section && inspector && section.top >= inspector.top && section.top < inspector.bottom;
      }, `[data-anchor="${anchor}"]`);
    }
    const afterSelection = new URL((await previewIframe.getAttribute('src'))!);
    assert.equal(afterSelection.origin + afterSelection.pathname, new URL('/', canvasUrl!).href);
    assert(await originalIframe!.evaluate(element => element.isConnected), '切换点选目标时复用预览 iframe');
    const pickNote = () => embedded.evaluate(id => document.querySelector('iframe')!.contentWindow!.postMessage({
      type: 'cairn:studio-navigate', hash: `#notes/${id}`, route: '/notes/', locale: 'zh', selection: { kind: 'notes', id },
    }, location.origin), firstNote.key);
    await pickNote();
    const editor = studioFrame.locator('.composer-inline').getByRole('textbox', { name: '动态内容' });
    await editor.waitFor();
    await studioFrame.locator('.content-rows .content-row').filter({ hasText: secondNote.data.text.zh }).click();
    const studio = await (await embedded.locator('iframe').elementHandle())!.contentFrame();
    const inlineNote = '.composer-inline textarea[aria-label="动态内容"]';
    await studio!.waitForFunction(({ selector, text }) => document.querySelector<HTMLTextAreaElement>(selector)?.value === text, { selector: inlineNote, text: secondNote.data.text.zh });
    await editor.fill('切回工作台前的最后一笔。');
    await pickNote();
    await studio!.waitForFunction(({ selector, text }) => document.querySelector<HTMLTextAreaElement>(selector)?.value === text, { selector: inlineNote, text: firstNote.data.text.zh });
    assert.equal(store.get('notes', secondNote.key)?.data.text.zh, '切回工作台前的最后一笔。');
    await embedded.context().close();

    const stream = await fetch(new URL('/__cairn_events', canvasUrl!), { signal: AbortSignal.timeout(5000) });
    const events = stream.body!.getReader();
    assert.match(new TextDecoder().decode((await events.read()).value), /: cairn/);
    events.releaseLock();
    await Promise.all([closeApp(), stream.body!.pipeTo(new WritableStream())]);

  });
}

export function canvasNavigation(browser: Browser) {
  return withSuite(browser, 'canvas-navigation', {}, async ({ app, sameOrigin, open }) => {
    const page = await open({ viewport: { width: 1440, height: 900 } });
    await view(page, 'home');
    const iframe = page.locator('iframe[title="网站编辑预览"]');
    const greeting = canvas(page).getByRole('textbox', { name: '开场' });
    await greeting.waitFor();
    const element = (await iframe.elementHandle())!;
    const frame = (await element.contentFrame())!;
    const src = await iframe.getAttribute('src');
    await frame.evaluate(() => { document.documentElement.dataset.testDocument = 'retained'; });
    await greeting.focus();
    await greeting.dispatchEvent('compositionstart');
    const loaded = observe(page.waitForResponse(response => new URL(response.url()).pathname === '/en/' && response.request().resourceType() === 'fetch'));
    await frame.locator('#langToggle').evaluate(link => (link as HTMLElement).click());
    assert((await loaded).ok());
    await frame.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert(await greeting.evaluate(input => input === input.ownerDocument.activeElement));
    assert.equal(await frame.locator('html').getAttribute('lang'), 'zh-CN');
    await greeting.dispatchEvent('compositionend');
    await greeting.blur();
    await canvas(page).getByRole('textbox', { name: 'Greeting' }).waitFor();
    assert.equal(await iframe.getAttribute('src'), src);
    assert.equal(await frame.locator('html.cairn-canvas').getAttribute('data-test-document'), 'retained');
    let started!: () => void;
    const preparing = new Promise<void>(resolve => { started = resolve; });
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    await page.route(url => url.pathname === '/en/writing/' && url.searchParams.has('cairn-studio'), async route => {
      started();
      await held;
      await route.continue().catch(() => {});
    });
    await frame.locator('a.nav-link[href*="/en/writing/"]').click();
    await preparing;
    try {
      assert.equal(new URL(frame.url()).pathname, '/en/');
      await frame.locator('a.nav-link[href*="/en/games/"]').click();
      await frame.waitForURL(url => url.pathname === '/en/games/');
    } finally { release(); }
    await page.unrouteAll({ behavior: 'wait' });
    assert.equal(new URL(frame.url()).pathname, '/en/games/');
    // Keep the refresh pending while the author scrolls the existing document.
    let refreshing!: () => void;
    const refreshStarted = new Promise<void>(resolve => { refreshing = resolve; });
    let finishRefresh!: () => void;
    const pendingRefresh = new Promise<void>(resolve => { finishRefresh = resolve; });
    await page.route(url => url.pathname === '/en/games/' && url.searchParams.has('cairn-studio'), async route => {
      refreshing();
      await pendingRefresh;
      await route.continue().catch(() => {});
    });
    const previousBody = (await frame.locator('body').elementHandle())!;
    const oldScroll = await frame.evaluate(() => {
      scrollTo({ top: 200, behavior: 'instant' });
      window.dispatchEvent(new Event('cairn:content-changed'));
      return scrollY;
    });
    try {
      await refreshStarted;
      assert(oldScroll > 0);
      await frame.evaluate(() => scrollTo({ top: 0, behavior: 'instant' }));
    } finally { finishRefresh(); }
    await frame.waitForFunction(body => !body.isConnected, previousBody);
    assert.equal(await frame.evaluate(() => scrollY), 0);
    await page.unrouteAll({ behavior: 'wait' });
    await frame.locator('a.brand-btn').click();
    await canvas(page).getByRole('textbox', { name: 'Greeting' }).waitFor();
    await page.locator('nav a[href="#notes"]').click();
    await page.waitForURL('**/#notes');
    await iframe.waitFor({ state: 'hidden' });
    await page.locator('nav a[href="#home"]').click();
    await canvas(page).getByRole('textbox', { name: 'Greeting' }).waitFor();
    assert(await element.evaluate(node => node.isConnected));
    assert.equal(await frame.locator('html').getAttribute('data-test-document'), 'retained');
    await homePanel(page, '外观');
    await page.getByText('展开颜色明细', { exact: true }).click();
    await page.locator('input[name=背景]').fill('invalid');
    const invalid = page.getByText(/颜色值格式无效/);
    await invalid.waitFor();
    await page.locator('nav a[href="#notes"]').click();
    await page.waitForURL('**/#notes');
    const updated = await app.inject({ method: 'PATCH', url: '/api/appearance', headers: sameOrigin,
      payload: { colors: { bg: '#fafafa' } } });
    assert.equal(updated.statusCode, 200, updated.body);
    await page.locator('nav a[href="#home"]').click();
    await homePanel(page, '外观');
    await page.getByText('展开颜色明细', { exact: true }).click();
    await frame.waitForFunction(() => getComputedStyle(document.documentElement).getPropertyValue('--bg').trim() === '#fafafa');
    assert.equal(await page.locator('input[name=背景]').inputValue(), '#fafafa');
    assert.equal(await invalid.count(), 0);
    await page.locator('nav a[href="#notes"]').click();
    await page.waitForURL('**/#notes');
    assert.equal((await app.inject({ method: 'DELETE', url: '/api/preview', headers: sameOrigin })).statusCode, 200);
    assert.equal((await app.inject({ method: 'POST', url: '/api/preview', headers: sameOrigin })).statusCode, 200);
    await page.locator('nav a[href="#home"]').click();
    await canvas(page).getByRole('textbox', { name: 'Greeting' }).waitFor();
    assert.notEqual(await iframe.getAttribute('src'), src);
    assert.equal(await canvas(page).locator('html').getAttribute('data-test-document'), null);
  });
}
