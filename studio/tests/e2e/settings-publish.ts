import assert from 'node:assert/strict';
import type { Browser } from 'playwright';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { bundleMediaPath, writeBundleFile } from '@cairn/shared';
import { loadContent } from '@cairn/shared/node';
import { CloudflareClient } from '../../src/server/cloudflare.ts';
import { button, canvas, checkLayout, deployment, field, mockFetch, navigation, observe, publishDialog, put, view, withSuite } from './harness.ts';

export function settingsPublish(browser: Browser) {
  let beginBuild!: (source: string) => void;
  let finishBuild!: () => void;
  const build = new Promise<string>(resolve => { beginBuild = resolve; });
  const building = new Promise<void>(resolve => { finishBuild = resolve; });
  let deliveries = 0;
  return withSuite(browser, 'settings-publish', { publication: true, fetcher: picture => {
    const fetcher = mockFetch(picture);
    return async (input, init) => {
      if (String(input) !== 'https://api.resend.com/emails') return fetcher(input, init);
      return ++deliveries === 1 ? Response.json({}, { status: 429 }) : Response.json({ id: 'email' });
    };
  }, beforeBuild: async source => {
    beginBuild(source);
    await building;
  } }, async ({ app, atomicWriteBundle, atomicWriteFile, capture, directory, open, picture, sameOrigin, store, temp }) => {
    for (const colorScheme of ['light', 'dark'] as const) {
      const page = await open({ viewport: { width: 1920, height: 1080 }, colorScheme });
      await page.route('**/api/overview?*', async route => {
        const response = await route.fetch();
        await route.fulfill({ response, json: { ...await response.json(), siteUrl: '' } });
      }, { times: 1 });
      await view(page, 'overview');
      const nav = page.getByRole('navigation', { name: '工作台导航' });
      await nav.getByRole('link', { name: '概览' }).waitFor();
      assert.deepEqual(await nav.getByRole('link').allTextContents(), navigation);
      assert.equal(await nav.getByRole('list').count(), 4);
      assert.equal(await page.getByRole('checkbox').count(), 0);
      assert.equal(await page.locator('.recent-link[href^="#media/"]').count(), 0);
      assert.equal(await page.locator('.recent-link').count(), 8);
      await page.getByRole('link', { name: '访问线上站' }).waitFor();
      assert.equal(await page.getByText(/^默认地址/).count(), 0);
      await page.locator('.creation-rhythm > span').last().hover();
      await capture(page, `1920-${colorScheme}-overview`);
      if (colorScheme === 'dark') {
        const warm = observe(page.waitForResponse('**/api/publish/warm'));
        await button(page, '发布').hover();
        assert((await warm).ok());
        await page.evaluate(() => {
          const sample: { height: number; text: string }[] = [];
          Object.assign(window, { publishFrames: sample });
          function measure() {
            const dialog = document.querySelector<HTMLDialogElement>('dialog[open]');
            if (dialog) sample.push({ height: dialog.getBoundingClientRect().height, text: dialog.innerText });
            requestAnimationFrame(measure);
          }
          requestAnimationFrame(measure);
        });
        await button(page, '发布').click();
        const dialog = page.getByRole('dialog');
        await button(dialog.locator('.modal-footer'), '确认发布').hover();
        await checkLayout(page, '1920-dark-publish-dialog');
        const frames = () => page.evaluate(() => (window as unknown as { publishFrames: { height: number; text: string }[] }).publishFrames);
        const hot = await frames();
        assert.match(hot[0].text, /测试账号/);
        assert.match(hot[0].text, /确认发布/);
        assert.equal(new Set(hot.map(frame => frame.height)).size, 1);
        await button(dialog, '关闭').click();
        const beforeSlow = (await frames()).length;
        await page.route('**/api/publish/confirm', async route => {
          const response = await route.fetch();
          await new Promise(resolve => setTimeout(resolve, 450));
          await route.fulfill({ response });
        }, { times: 1 });
        await button(page, '发布').click();
        await dialog.getByRole('status').filter({ hasText: '正在检查线上状态' }).waitFor();
        await dialog.getByText(/测试账号/).waitFor();
        await button(dialog, '确认发布').hover();
        const slow = (await frames()).slice(beforeSlow);
        assert(slow.some(frame => frame.text.includes('正在检查线上状态')));
        assert.equal(new Set(slow.map(frame => frame.height)).size, 1);
        await button(dialog, '关闭').click();
      }
      await page.context().close();
    }

    const page = await open({ viewport: { width: 1440, height: 900 }, colorScheme: 'light' });
    await view(page, 'settings');
    const nav = page.getByRole('navigation', { name: '工作台导航' });
    await field(page, '站点名称').waitFor();
    assert.equal(await page.getByRole('heading', { name: '导航栏目', exact: true }).count(), 0);
    assert.equal(await page.locator('.service-section:not([open])').count(), 5);
    const domain = field(page, '站点公开网址');
    const hint = page.locator('#site-url-hint');
    const bilingual = field(page, '启用英文版（双语站）');
    assert.equal(await domain.getAttribute('placeholder'), '选填，留空则使用 Cloudflare 默认地址');
    assert(await hint.isHidden());
    const workspace = page.locator('.settings-stack > .paper-section').filter({ has: page.getByRole('heading', { name: '工作区', exact: true }) });
    const workspaceLabels = workspace.locator('.path-label > span:first-child');
    await workspace.getByText('个人偏好', { exact: true }).waitFor();
    assert.deepEqual(await workspaceLabels.allTextContents(), ['内容文件夹', 'Obsidian 仓库目录', '个人偏好', '回收站']);
    assert.deepEqual(await workspaceLabels.evaluateAll(labels => labels.map(label => getComputedStyle(label).fontSize)), Array(4).fill('17px'));
    assert.equal(await button(workspace, '查看').evaluate(element => getComputedStyle(element).borderWidth), '0px');
    await capture(page, '1440-settings');
    const bilingualY = (await bilingual.boundingBox())!.y;
    await domain.focus();
    assert(await hint.isVisible());
    assert.equal((await bilingual.boundingBox())!.y, bilingualY);
    await capture(page, '1440-settings-url-focus');
    await domain.blur();
    assert(await hint.isHidden());
    const saveHome = (field: string, value: string | boolean | null) => observe(page.waitForResponse(response => response.url().endsWith('/api/home') &&
      response.request().method() === 'PATCH' &&
      response.request().postDataJSON().changes.some((change: { field: string; value: unknown }) => change.field === field && change.value === value))
      .then(async response => assert(response.ok(), await response.text())));
    const saveSite = (field: string, value: string | boolean) => observe(page.waitForResponse(response => response.url().endsWith('/api/settings/site') &&
      response.request().method() === 'PATCH' && response.ok() && response.request().postDataJSON()[field] === value));
    const preview = canvas(page);
    await view(page, 'home');
    await button(page, '结构').click();
    assert.equal(await page.getByRole('checkbox', { name: /仅展示个人名片|在首页显示近况/ }).count(), 0);
    await field(page, '文章栏目名').fill('案头随记');
    await nav.getByRole('link', { name: '案头随记' }).click();
    await page.waitForURL('**/#articles');
    await button(page, '写新文章').waitFor();
    await view(page, 'home');
    await button(page, '结构').click();
    await preview.locator('html.cairn-canvas[lang="zh-CN"]').waitFor();
    const clearedLabel = saveHome('sections.writing.label.zh', null);
    await field(page, '文章栏目名').fill('');
    await button(page, 'EN').click();
    await preview.locator('html.cairn-canvas[lang="en"]').waitFor();
    await clearedLabel;
    const savedEnglishLabel = saveHome('sections.writing.label.en', 'Field Journal');
    await field(page, '文章栏目名').fill('Field Journal');
    await button(page, '中').click();
    const chineseHeader = preview.locator('html.cairn-canvas[lang="zh-CN"] .site-header');
    await chineseHeader.getByRole('link', { name: '文章', exact: true }).waitFor();
    await savedEnglishLabel;
    const notes = page.locator('.structure-nav-item').filter({ has: field(page, '动态栏目名') });
    await field(notes, '启用').click();
    const stopNotes = page.getByRole('dialog', { name: '停用动态' });
    const notesDisabled = saveHome('sections.notes.enabled', false);
    await button(stopNotes, '停用').click();
    await notesDisabled;
    assert.deepEqual(store.site().sections?.notes, { enabled: false });
    await button(page, '手机').click();
    await chineseHeader.getByRole('link', { name: '动态', exact: true }).waitFor({ state: 'detached' });
    const { origin, centers } = await chineseHeader.evaluate(async header => {
      await header.ownerDocument.fonts.ready;
      return {
        origin: header.ownerDocument.location.origin,
        centers: [header.querySelector('.brand-btn')!, header.querySelector('.mobile-menu-btn')!].map(node => {
          const { y, height } = node.getBoundingClientRect();
          return Math.round(y + height / 2);
        }),
      };
    });
    assert(centers.every(center => center === centers[0]), '手机画布的站名与菜单同排');
    await preview.locator('.mobile-menu-btn').click();
    assert.deepEqual(await preview.locator('#mobile-menu .nav-link').allTextContents(), ['文章', '游戏', '相册']);
    await preview.locator('#mobile-menu .paper-dialog-close').click();
    const notesUrl = new URL('/notes/', origin).href;
    assert.equal((await page.request.get(notesUrl)).status(), 404);
    await button(page, '桌面').click();
    await capture(page, '1440-structure');
    await view(page, 'settings');
    const service = (title: string) => page.locator('.service-section').filter({ has: page.locator('summary').getByText(title, { exact: true }) });
    const applyService = (section: ReturnType<typeof service>, enabled: boolean) => Promise.all([
      page.waitForResponse(response => response.url().endsWith('/api/settings/service') && response.request().method() === 'PATCH' && response.ok()),
      field(section, '启用此服务').setChecked(enabled),
    ]);
    const titles = ['站点评论', 'Umami 访问统计', 'Cloudflare R2 媒体存储', 'Moerise 导入', '英文翻译服务'];
    for (const title of titles) {
      await service(title).locator('summary').getByText('配置', { exact: true }).waitFor();
      await service(title).locator('summary').click();
      assert(await button(service(title), '保存').isDisabled());
      await field(service(title), '启用此服务').check();
    }
    const comments = service('站点评论');
    const checks = await comments.getByRole('checkbox').evaluateAll(boxes => boxes.map(box => box.getBoundingClientRect().y));
    assert.equal(checks.length, 3);
    assert.equal(new Set(checks).size, 1);
    assert.deepEqual(await comments.locator('summary > span:first-child, h3').evaluateAll(headings => headings.map(heading => getComputedStyle(heading).fontSize)), ['17px', '15px', '15px']);
    assert.equal(await comments.getByPlaceholder('选填', { exact: true }).count(), 0);
    assert.equal(await field(comments, '站长标识').getAttribute('placeholder'), '作者');
    await field(comments, '站长标识').fill(' 松间主人 ');
    await field(page, '站长邮箱').fill('owner@example.test');
    await field(page, 'Resend API Key').fill('fixture-resend');
    await field(page, '发件邮箱').fill('sender@example.test');
    await field(page, '统计模式').selectOption('cloud');
    await field(page, '网站标识').fill('d84237be-37cb-4095-a4bc-fdde3350193f');
    await field(page, 'Moerise 服务地址').fill('https://moerise.test');
    await field(page, '只读令牌').fill('fixture-token');
    await field(page, '翻译接口地址').fill('http://127.0.0.1:3000/v1');
    await field(page, '模型名称').fill(' fixture-model ');
    await field(page, 'Umami 访问令牌').fill(' fixture-umami ');
    assert.equal(await field(page, '账户标识').inputValue(), '0123456789abcdef'.repeat(2));
    assert.equal(await field(page, 'R2 控制台地址').count(), 0);
    await field(page, '账户标识').fill('fixture');
    await field(page, '存储桶').fill('fixture-bucket');
    await field(page, '访问密钥标识').fill('fixture-id');
    await field(page, '访问密钥').fill('fixture-key');
    await field(page, '公开媒体域名').fill('https://media.test');
    await button(page, '测试 Umami连接').click();
    const analytics = service('Umami 访问统计');
    await analytics.getByText('连接成功', { exact: true }).waitFor();
    const translation = service('英文翻译服务');
    const translationTest = button(translation, '测试翻译服务连接');
    let releaseTest!: () => void;
    const testResponse = new Promise<void>(resolve => { releaseTest = resolve; });
    await page.route('**/api/integrations/test', async route => {
      const response = await route.fetch();
      await testResponse;
      await route.fulfill({ response });
    }, { times: 1 });
    await translationTest.click();
    await translation.getByText('正在测试…', { exact: true }).waitFor();
    for (const title of titles) {
      await button(service(title), '保存').click();
      await service(title).getByText('已保存', { exact: true }).waitFor();
    }
    assert.equal(store.site().comments?.ownerLabel, '松间主人');
    assert.equal(await field(comments, '站长标识').inputValue(), '松间主人');
    assert.equal(await field(comments, 'Resend API Key').getAttribute('placeholder'), '已配置');
    const resend = comments.locator('.comment-secret').filter({ has: page.getByLabel('Resend API Key', { exact: true }) });
    await button(resend, '清除').click();
    assert.equal(await field(resend, 'Resend API Key').getAttribute('placeholder'), '已清除');
    await button(comments, '还原').click();
    assert.equal(await field(resend, 'Resend API Key').getAttribute('placeholder'), '已配置');
    assert.equal(await field(page, '模型名称').inputValue(), 'fixture-model');
    releaseTest();
    await translation.getByText('正在测试…', { exact: true }).waitFor({ state: 'hidden' });
    assert.equal(await translation.getByText('连接成功', { exact: true }).count(), 0);
    await translationTest.click();
    await translation.getByText('连接成功', { exact: true }).waitFor();
    assert.equal(await field(page, 'Umami 访问令牌').inputValue(), 'fixture-umami');
    await analytics.locator('summary').click();
    await analytics.locator('summary').getByText('管理', { exact: true }).waitFor();
    await analytics.locator('summary').click();
    await applyService(analytics, false);
    await analytics.locator('summary').click();
    await analytics.locator('summary').getByText('配置', { exact: true }).waitFor();
    await analytics.locator('summary').click();
    assert.equal(await field(analytics, 'Umami 访问令牌').inputValue(), 'fixture-umami');
    assert.equal(await field(analytics, '网站标识').inputValue(), 'd84237be-37cb-4095-a4bc-fdde3350193f');
    await button(page, '测试 Umami连接').click();
    await analytics.getByText('连接成功', { exact: true }).waitFor();
    await applyService(analytics, true);
    await analytics.locator('summary').click();
    await analytics.locator('summary').getByText('管理', { exact: true }).waitFor();
    const r2 = service('Cloudflare R2 媒体存储');
    await applyService(r2, false);
    await r2.locator('summary').click();
    await r2.locator('summary').getByText('配置', { exact: true }).waitFor();
    await r2.locator('summary').click();
    assert.equal(await field(r2, '访问密钥').inputValue(), 'fixture-key');
    assert.equal(await field(r2, '账户标识').inputValue(), 'fixture');
    await nav.getByRole('link', { name: '相册', exact: true }).click();
    await button(page, '媒体库').click();
    assert.equal(await button(page, '清理 R2').count(), 0);
    await view(page, 'settings');
    await analytics.locator('summary').click();
    await field(page, 'Umami 访问令牌').scrollIntoViewIfNeeded();
    await capture(page, '1440-settings-services');
    await workspace.getByRole('heading', { name: '工作区' }).scrollIntoViewIfNeeded();
    await checkLayout(page, '1440-settings-paths');
    await service('英文翻译服务').locator('summary').click();
    await field(page, '翻译密钥').fill('unapplied-fixture-key');
    await button(page, '修改 Obsidian 仓库目录').click();
    const obsidian = page.getByRole('dialog', { name: 'Obsidian 仓库目录' });
    await field(obsidian, '路径').fill(directory);
    const savedDirectory = put(page);
    await button(obsidian, '保存').click();
    await savedDirectory;
    assert.equal(await field(page, '翻译密钥').inputValue(), 'unapplied-fixture-key');
    await nav.getByRole('link', { name: '网站设计', exact: true }).click();
    const leave = page.getByRole('dialog', { name: '服务设置尚未应用' });
    await button(leave, '留在设置').click();
    await page.waitForURL('**/#settings');
    assert.equal(await field(page, '翻译密钥').inputValue(), 'unapplied-fixture-key');
    await nav.getByRole('link', { name: '网站设计', exact: true }).click();
    await button(leave, '放弃并离开').click();
    await button(page, '名片').waitFor();
    assert.equal(await nav.getByRole('link', { name: '动态' }).getAttribute('data-disabled'), 'true');
    assert.equal(store.site().sections?.writing?.label?.en, 'Field Journal');
    await button(page, '结构').click();
    const notesRestored = saveHome('sections.notes.enabled', true);
    await field(notes, '启用').click();
    await notesRestored;
    assert.equal((await page.request.get(notesUrl)).status(), 200);

    await view(page, 'settings');
    const readingTimeDisabled = saveSite('showReadTime', false);
    await field(page, '启用英文版（双语站）').uncheck();
    await field(page, '文章显示预计阅读时间').uncheck();
    await readingTimeDisabled;
    await nav.getByRole('link', { name: '文章', exact: true }).click();
    await button(page, '写新文章').waitFor();
    assert.equal(await button(page, '待补英文').count(), 0);
    await button(page, '写新文章').click();
    await field(page, '正文').waitFor();
    assert.equal(await page.getByRole('group', { name: '编辑语言' }).count(), 0);
    await view(page, 'settings');
    const readingTimeSaved = saveSite('showReadTime', true);
    await field(page, '启用英文版（双语站）').check();
    await field(page, '文章显示预计阅读时间').check();
    await readingTimeSaved;

    const siteName = field(page, '站点名称');
    const savedName = await siteName.inputValue();
    const temporaryName = `${savedName}（临时）`;
    await page.route('**/api/settings/site', async route => {
      if (route.request().method() === 'PATCH' && route.request().postDataJSON().name === temporaryName) await siteName.fill(savedName);
      await route.continue();
    });
    await Promise.all([
      saveSite('name', savedName),
      siteName.fill(temporaryName),
    ]);
    await page.unroute('**/api/settings/site');
    assert.equal(store.site().name, savedName);

    await domain.fill('example.com');
    await page.getByRole('alert').and(page.locator('.field-error')).waitFor();
    assert(await domain.evaluate(element => element === document.activeElement));
    assert(await hint.isHidden());
    const domainSaved = saveSite('url', '');
    await domain.fill('');
    await domainSaved;
    assert.equal(store.site().url, '');
    await view(page, 'home');
    await button(page, '结构').click();
    for (const [key, name] of [['projects', '项目'], ['about', '关于']] as const) {
      const group = page.getByRole('group', { name: `${name}导航位置` });
      for (const [position, label, selector] of [['header', '顶栏', '.nav-links'], ['footer', '页脚', '.footer-links']] as const) {
        const saved = saveHome(`sections.${key}.navPosition`, position);
        await button(group, label).click();
        await saved;
        assert.equal(store.site().sections?.[key]?.navPosition, position);
        await preview.locator(selector).getByRole('link', { name, exact: true }).waitFor();
      }
      await button(group, '停用').click();
      const stop = page.getByRole('dialog', { name: `停用${name}` });
      await button(stop, '取消').click();
      assert.equal(loadContent(directory).sections[key], true);
      await button(group, '停用').click();
      const stopped = saveHome(`sections.${key}.enabled`, false);
      await button(stop, '停用').click();
      await stopped;
      assert.equal((await page.request.get(new URL(`/${key}/`, origin).href)).status(), 404);
      const restored = saveHome(`sections.${key}.enabled`, true);
      await button(group, '页脚').click();
      await restored;
      assert.equal((await page.request.get(new URL(`/${key}/`, origin).href)).status(), 200);
    }

    const exampleGame = store.get('games', 'g-observatory')!.data;
    await atomicWriteFile(join(directory, 'games', 'published-game.json'), JSON.stringify({ ...exampleGame, id: 'published-game',
      title: { zh: '星际拓荒测试' }, status: 'published' }));
    await atomicWriteFile(join(directory, 'notes', 'published-note.json'), JSON.stringify({ id: 'published-note',
      date: '2026-12-11', text: { zh: '把今天的星光收好。' }, status: 'published' }));
    await atomicWriteFile(join(directory, 'now.json'), JSON.stringify([...store.get('now', 'index')!.data, {
      id: 'published-now', text: { zh: '新增近况测试' }, status: 'published',
    }]));

    for (const [kind, key, title, category] of [['articles', 'article-draft', '未完成的文章', 'game'],
      ['gallery', 'album-draft', '未完成的影集', 'photo']] as const) {
      const media = `${key}-image`;
      const file = `${media}.jpg`;
      await atomicWriteFile(join(directory, 'assets', file), picture);
      await atomicWriteFile(join(directory, 'media', `${media}.json`), JSON.stringify({ id: media, kind: 'image', file, width: 1200, height: 1200 }));
      await atomicWriteBundle(join(directory, kind, key), {
        'index.md': writeBundleFile({ title: { zh: title }, category, date: '2026-12-11', status: 'draft' }, 'zh', `![照片](${bundleMediaPath(file)})`),
      });
    }
    await view(page, 'overview');
    await page.getByText('近 7 天 · 12 访客 · 27 浏览').waitFor();
    await page.getByText('近 7 天 · 12 访客 · 27 浏览').scrollIntoViewIfNeeded();
    await checkLayout(page, '1440-overview-pulse');
    assert.equal(await page.getByRole('checkbox').count(), 0);
    const syncDialog = await publishDialog(page);
    assert.equal(await syncDialog.getByText(/未完成的文章|未完成的影集/).count(), 0);
    await button(syncDialog, '更改发布目标').click();
    await field(syncDialog, 'Worker 名称').fill('fixture-overwrite');
    const [planResponse] = await Promise.all([
      page.waitForResponse(response => response.url().endsWith('/api/publish/confirm') && response.ok()),
      button(syncDialog, '查看变更').click(),
    ]);
    const plan = await planResponse.json();
    const overwrite = field(syncDialog, '将覆盖已有 Worker，确认发布到此目标');
    await overwrite.waitFor();
    assert(await button(syncDialog, '确认发布').isDisabled());
    await syncDialog.getByText('Cloudflare 默认地址', { exact: true }).waitFor();
    await overwrite.check();
    await capture(page, '1440-publish-dialog');
    const publication = observe(page.waitForResponse(response => response.url().endsWith('/api/publish') && response.request().method() === 'POST'));
    try {
      await button(syncDialog, '确认发布').click();
      await page.getByRole('dialog', { name: '正在发布' }).waitFor();
      const source = await Promise.race([build, publication.then(async response => { throw new Error(`发布未进入构建阶段：${await response.text()}`); })]);
      const duplicate = await app.inject({ method: 'POST', url: '/api/publish', headers: sameOrigin,
        payload: { ...plan.target, expectedDigest: plan.contentDigest, expectedConfirmation: plan.verification.confirmation, confirmOverwrite: true } });
      assert.equal(duplicate.statusCode, 409, duplicate.body);
      const switchWorkspace = await app.inject({ method: 'POST', url: '/api/workspace/switch', headers: sameOrigin,
        payload: { directory: join(temp, '另一个 内容站') } });
      assert.equal(switchWorkspace.statusCode, 409, switchWorkspace.body);
      const duringPublish = { ...store.get('games', 'published-game')!.data, title: { zh: '发布途中修改' } };
      const edit = await app.inject({ method: 'PUT', url: '/api/entities/games/published-game', headers: sameOrigin,
        payload: { data: duringPublish } });
      assert.equal(edit.statusCode, 200, edit.body);
      assert.equal(loadContent(source).games.find(item => item.id === 'published-game')?.title.zh, '星际拓荒测试');
      const restoredGame = await app.inject({ method: 'PUT', url: '/api/entities/games/published-game', headers: sameOrigin,
        payload: { data: { ...duringPublish, title: { zh: '星际拓荒测试' } } } });
      assert.equal(restoredGame.statusCode, 200, restoredGame.body);
    } finally {
      finishBuild();
    }
    const published = await publication;
    assert(published.ok(), await published.text());
    await page.locator('.toast').getByText('已发布', { exact: true }).waitFor();
    const url = 'https://fixture-overwrite.fixture.workers.dev';
    assert.equal((await published.json()).url, url);
    const receipts = JSON.parse(await readFile(join(directory, '.cairn', 'publication.json'), 'utf8'));
    const receipt = receipts.targets[receipts.lastTarget];
    assert.equal(receipt.url, url);
    assert.equal(receipt.defaultUrl, true);
    assert.equal(receipt.versionId, deployment.replaceAll('-', ''));
    assert.equal(store.get('articles', 'article-draft')?.data.status, 'draft');
    assert.equal(store.get('gallery', 'album-draft')?.data.status, 'draft');
    const publicContent = loadContent(directory);
    assert(publicContent.games.some(item => item.title.zh === '星际拓荒测试'));
    assert(publicContent.notes.some(item => item.text.zh === '把今天的星光收好。'));
    assert(publicContent.now.some(item => item.text.zh === '新增近况测试'));
    assert(!publicContent.articles.some(item => item.id === 'article-draft'));
    assert(!publicContent.gallery.some(item => item.id === 'album-draft'));
    await nav.getByRole('link', { name: /评论/ }).waitFor();
    let listRequests = 0;
    page.on('request', request => { if (new URL(request.url()).pathname === '/api/comments') listRequests++; });
    await view(page, 'comments');
    await page.getByText('待审核留言', { exact: true }).waitFor();
    assert.equal(listRequests, 1);
    await button(page, '待审核').click();
    await page.getByText('待审核留言', { exact: true }).waitFor();
    await button(page, '全部').click();
    await page.getByText('待审核留言', { exact: true }).waitFor();
    await button(page, '待审核').click();
    assert.equal(listRequests, 1);
    await view(page, 'overview');
    let releaseComments!: () => void;
    const heldComments = new Promise<void>(resolve => { releaseComments = resolve; });
    await page.route(url => url.pathname === '/api/comments', async route => {
      await heldComments;
      await route.continue();
    }, { times: 1 });
    const refreshed = observe(page.waitForResponse(response => new URL(response.url()).pathname === '/api/comments'));
    try {
      await view(page, 'comments');
      await page.getByText('待审核留言', { exact: true }).waitFor();
      await button(page, '待审核').click();
      await page.getByText('待审核留言', { exact: true }).waitFor();
    } finally { releaseComments(); }
    assert((await refreshed).ok());
    assert.equal(listRequests, 2);
    await button(page, '通过').click();
    await page.getByText('暂无评论', { exact: true }).waitFor();
    await button(page, '全部').click();
    await page.getByText('待审核留言', { exact: true }).waitFor();
    const retry = button(page, '重试邮件通知');
    await retry.click();
    await retry.waitFor({ state: 'detached' });
    assert.equal(deliveries, 2);
    await button(page, '回复').click();
    await field(page, '回复').fill('站长回复');
    await button(page, '发送').click();
    await page.getByText('站长回复', { exact: false }).waitFor();
    await page.context().close();

    for (const colorScheme of ['light', 'dark'] as const) {
      const wide = await open({ viewport: { width: 1920, height: 1080 }, colorScheme });
      await view(wide, 'settings');
      await field(wide, '站点名称').waitFor();
      await capture(wide, `1920-${colorScheme}-settings-collapsed`);
      await wide.locator('.service-section summary').filter({ hasText: 'Umami 访问统计' }).click();
      await checkLayout(wide, `1920-${colorScheme}-settings-integrations`);
      await capture(wide, `1920-${colorScheme}-settings-integrations`);
      await wide.context().close();
    }

    const mobile = await open({ viewport: { width: 390, height: 844 }, colorScheme: 'light', isMobile: true, hasTouch: true, deviceScaleFactor: 1 });
    const projectsFile = join(directory, 'pages', 'projects');
    const projectEnglish = join(projectsFile, 'index.en.md');
    const originalEnglish = await readFile(projectEnglish, 'utf8');
    await atomicWriteFile(projectEnglish, `${originalEnglish}\n\nTool notes.\n`);
    await view(mobile, 'overview');
    await mobile.locator('.overview-counts').waitFor();
    assert.equal(await mobile.getByRole('checkbox').count(), 0);
    await capture(mobile, '390-overview');
    const mobilePublication = await publishDialog(mobile);
    await mobilePublication.getByText(/项目页/).waitFor();
    await checkLayout(mobile, '390-overview-publish');
    await button(mobilePublication, '关闭').click();
    await button(mobile, '打开导航').click();
    assert.deepEqual(await mobile.getByRole('dialog').getByRole('navigation').getByRole('link').allTextContents(), [...navigation.slice(0, -1), '评论', '设置']);
    await mobile.keyboard.press('Escape');
    await view(mobile, 'settings');
    await field(mobile, '站点名称').waitFor();
    const mobileDomain = field(mobile, '站点公开网址');
    assert.equal(await mobileDomain.getAttribute('placeholder'), `选填，留空则使用 ${url}`);
    await capture(mobile, '390-settings');
    const mobileChecks = mobile.locator('.settings-stack > .form-stack > .setting-checks');
    const mobileChecksY = (await mobileChecks.boundingBox())!.y;
    await mobileDomain.focus();
    const mobileHint = await mobile.locator('#site-url-hint').boundingBox();
    assert(mobileHint && mobileHint.y + mobileHint.height <= mobileChecksY);
    assert.equal((await mobileChecks.boundingBox())!.y, mobileChecksY);
    await mobileDomain.blur();
    await atomicWriteFile(projectEnglish, originalEnglish);
    await view(mobile, 'overview');
    const unchanged = await publishDialog(mobile);
    assert.equal(await unchanged.getByText('项目页', { exact: true }).count(), 0);
    const republish = button(unchanged, '重新发布');
    await republish.click({ trial: true });
    assert.equal(await unchanged.locator('button.primary').count(), 0);
    await button(unchanged, '关闭').click();
    await view(mobile, 'projects');
    const projectBody = field(mobile, '正文');
    await projectBody.getByRole('heading', { name: 'Cairn' }).waitFor();
    await checkLayout(mobile, '390-projects');
    await projectBody.press('Control+End');
    await projectBody.press('Enter');
    await mobile.keyboard.insertText('项目记录。');
    await Promise.all([
      mobile.waitForResponse(response => response.request().method() === 'PUT' && new URL(response.url()).pathname === '/api/entities/projects/index' && response.ok()),
      projectBody.press('Control+s'),
    ]);
    await view(mobile, 'overview');
    const projectPublication = await publishDialog(mobile);
    await projectPublication.getByText('项目页', { exact: true }).waitFor();
    await checkLayout(mobile, '390-project-publish');
    await button(projectPublication, '关闭').click();
    await mobile.context().close();

    for (const [width, height] of [[2560, 1440], [1920, 1080], [1440, 900], [390, 844]]) {
      for (const colorScheme of ['light', 'dark'] as const) {
        const shot = await open({ viewport: { width, height }, colorScheme });
        const tag = `${width}-${colorScheme}-stage-c`;
        await view(shot, 'overview');
        await button(shot, '发布').waitFor();
        await checkLayout(shot, `${tag}-overview`);
        const dialog = await publishDialog(shot);
        await button(dialog, '更改发布目标').hover();
        await checkLayout(shot, `${tag}-publish`);
        await button(shot, '关闭').click();
        await view(shot, 'home');
        await button(shot, '结构').click();
        const writing = shot.locator('.structure-nav-item').filter({ has: field(shot, '文章栏目名') });
        await field(writing, '启用').click();
        const stop = shot.getByRole('dialog', { name: '停用文章' });
        await button(stop, '停用').hover();
        await checkLayout(shot, `${tag}-visibility`);
        await button(stop, '取消').click();
        await view(shot, 'settings');
        await shot.locator('.service-section summary').filter({ hasText: '英文翻译服务' }).click();
        await field(shot, '翻译密钥').fill('unapplied-visual-fixture');
        await shot.evaluate(() => { location.hash = 'home'; });
        const leave = shot.getByRole('dialog', { name: '服务设置尚未应用' });
        await button(leave, '放弃并离开').hover();
        await checkLayout(shot, `${tag}-unapplied-services`);
        await button(leave, '留在设置').click();
        await shot.waitForURL('**/#settings');
        assert.equal(await field(shot, '翻译密钥').inputValue(), 'unapplied-visual-fixture');
        await field(shot, '翻译密钥').fill('');
        await shot.context().close();
      }
    }

    for (const [label, viewport, colorScheme] of [
      ['1920-light', { width: 1920, height: 1080 }, 'light'],
      ['1440-dark', { width: 1440, height: 900 }, 'dark'],
      ['440-dark', { width: 440, height: 844 }, 'dark'],
      ['390-light', { width: 390, height: 844 }, 'light'],
    ] as const) {
      const prefPage = await open({ viewport, colorScheme });
      await view(prefPage, 'settings');
      const preferenceSection = prefPage.locator('[data-preferences-section]');
      await button(preferenceSection, '展开').waitFor();
      assert.equal(await preferenceSection.locator('.meta').count(), 0);
      const preferences = prefPage.getByRole('textbox', { name: '偏好原文 (.cairn/preferences.md)' });
      await preferences.waitFor({ state: 'hidden' });
      await button(preferenceSection, '展开').click();
      await preferences.waitFor();
      assert.deepEqual(await preferences.evaluate(element => {
        const style = getComputedStyle(element);
        return [style.borderTopWidth, style.borderRightWidth, style.borderBottomWidth, style.borderLeftWidth];
      }), ['1px', '1px', '1px', '1px']);
      await preferences.scrollIntoViewIfNeeded();
      await capture(prefPage, `stage-e-${label}-settings-preferences`, label === '1440-dark');
      if (label === '390-light') {
        const raw = `${await preferences.inputValue()}\n- 优先保留文章原有的段落。\n`;
        await preferences.fill(raw);
        const saved = put(prefPage);
        await button(preferenceSection, '保存').click();
        await saved;
        await preferenceSection.getByText('已记录 1 条', { exact: true }).waitFor();
        assert.equal(await readFile(join(directory, '.cairn', 'preferences.md'), 'utf8'), raw);
      }
      await prefPage.context().close();
    }
  });
}

export function publishRetry(browser: Browser) {
  let requests = 0;
  let failFirst!: () => void;
  const first = new Promise<void>(resolve => { failFirst = resolve; });
  const cloudflare = new CloudflareClient(async input => {
    assert(String(input).endsWith('/deployments'));
    if (++requests === 1) {
      await first;
      return Response.json({ success: false }, { status: 503 });
    }
    return Response.json({ success: true, result: { deployments: [{ id: 'fixture', versions: [{ version_id: deployment, percentage: 100 }] }] } });
  }, async () => 'fixture-token');
  return withSuite(browser, 'publish-retry', { publication: true, cloudflare }, async ({ open }) => {
    const page = await open({ viewport: { width: 1440, height: 900 } });
    await view(page, 'overview');
    const confirm = observe(page.waitForRequest(request => request.url().endsWith('/api/publish/confirm')));
    await button(page, '发布').click();
    await confirm;
    await page.getByRole('status').getByText('正在检查线上状态…', { exact: true }).waitFor();
    failFirst();
    const dialog = page.getByRole('dialog');
    const retried = observe(page.waitForRequest(request => request.url().endsWith('/api/publish/confirm') && request.postDataJSON().force === true));
    await button(dialog, '重试检查').click();
    await retried;
    await button(dialog, '确认发布').waitFor();
    const settled = requests;
    assert.equal(settled, 2);
    await button(dialog, '关闭').click();
    await page.evaluate(() => {
      new MutationObserver(() => {
        if (document.querySelector('[role="dialog"]')?.textContent?.includes('正在检查线上状态…')) document.body.dataset.testPublishSpinner = 'shown';
      }).observe(document.body, { childList: true, subtree: true });
    });
    await button(page, '发布').click();
    await button(dialog, '确认发布').waitFor();
    assert.equal(requests, settled);
    assert.equal(await page.locator('body').getAttribute('data-test-publish-spinner'), null);
    await button(dialog, '关闭').click();
    await view(page, 'articles');
    await page.locator('.content-row').filter({ hasText: '在安静的网页里慢慢阅读' }).click();
    const title = field(page, '文章标题');
    const updated = '刚保存的发布清单标题';
    const saved = observe(page.waitForResponse(response => new URL(response.url()).pathname === '/api/entities/articles/quiet-web-reading' && response.request().method() === 'PUT'));
    const plan = observe(page.waitForResponse(response => response.url().endsWith('/api/publish/confirm')));
    await title.fill(updated);
    await page.locator('nav a[href="#overview"]').click();
    await button(page, '发布').click();
    assert((await saved).ok());
    const response = await plan;
    assert(response.ok());
    assert((await response.json()).changes.some((change: { label: string }) => change.label === updated), '首次发布清单必须包含刚保存的标题');
    await button(dialog, '确认发布').waitFor();
    assert.equal(requests, settled);
  });
}
