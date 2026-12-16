import assert from 'node:assert/strict';
import type { Browser } from 'playwright';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { bundleMediaPath, writeBundleFile } from '@cairn/shared';
import { loadContent } from '@cairn/shared/node';
import { button, checkLayout, deployment, field, mockFetch, navigation, observe, publishDialog, put, view, withSuite } from './harness.ts';

export function settingsPublish(browser: Browser) {
  let beginBuild!: (source: string) => void;
  let finishBuild!: () => void;
  const build = new Promise<string>(resolve => { beginBuild = resolve; });
  const building = new Promise<void>(resolve => { finishBuild = resolve; });
  return withSuite(browser, 'settings-publish', { publication: true, fetcher: mockFetch, beforeBuild: async source => {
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
        await button(page, '发布').click();
        const dialog = page.getByRole('dialog');
        await button(dialog, '确认发布').hover();
        await checkLayout(page, '1920-dark-publish-dialog');
        await button(dialog, '关闭').click();
      }
      await page.context().close();
    }

    const page = await open({ viewport: { width: 1440, height: 900 }, colorScheme: 'light' });
    await view(page, 'settings');
    const nav = page.getByRole('navigation', { name: '工作台导航' });
    await field(page, '文章显示名').fill('案头随记');
    await nav.getByRole('link', { name: '案头随记' }).click();
    await page.waitForURL('**/#articles');
    await button(page, '写新文章').waitFor();
    await view(page, 'settings');
    await field(page, '文章显示名').fill('');
    await button(page, 'EN').click();
    await field(page, '文章显示名').fill('Field Journal');
    await field(page, '显示动态').uncheck();
    await capture(page, '1440-settings');
    await field(page, 'Artalk 评论').check();
    await field(page, 'Artalk 服务地址').fill('https://artalk.test');
    await field(page, 'Umami 访问统计').check();
    await field(page, '统计模式').selectOption('cloud');
    await field(page, '网站标识').fill('d84237be-37cb-4095-a4bc-fdde3350193f');
    await field(page, 'Moerise 导入').check();
    await field(page, 'Moerise 服务地址').fill('https://moerise.test');
    await field(page, '只读令牌').fill('fixture-token');
    await field(page, '英文翻译服务').check();
    await field(page, '翻译接口地址').fill('http://127.0.0.1:3000/v1');
    await field(page, '模型名称').fill('fixture-model');
    await field(page, 'Umami 访问令牌').fill('fixture-umami');
    await button(page, '测试 Umami连接').click();
    await page.getByText('连接成功', { exact: true }).last().waitFor();
    for (const title of ['Artalk 评论', 'Umami 访问统计', 'Moerise 导入', '英文翻译服务']) {
      const service = page.locator('section').filter({ has: page.getByRole('heading', { name: title, exact: true }) });
      await button(service, '应用').click();
      await service.getByText('已应用', { exact: true }).waitFor();
    }
    await field(page, 'Umami 访问令牌').scrollIntoViewIfNeeded();
    await capture(page, '1440-settings-services');
    await page.getByText('本机路径', { exact: true }).scrollIntoViewIfNeeded();
    await checkLayout(page, '1440-settings-paths');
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
    const siteAfterSettings = store.site();
    const writingSection = siteAfterSettings.sections?.writing;
    const englishLabel = writingSection?.label?.en;
    assert.equal(englishLabel, 'Field Journal');
    await atomicWriteFile(join(directory, 'site.json'), JSON.stringify({ ...siteAfterSettings, sections: {
      ...siteAfterSettings.sections, writing: { ...writingSection, label: { en: englishLabel } },
    } }));

    await view(page, 'settings');
    await field(page, '启用英文版（双语站）').uncheck();
    await field(page, '文章显示预计阅读时间').uncheck();
    await page.waitForFunction(async () => (await (await fetch('/api/overview')).json()).bilingual === false);
    await nav.getByRole('link', { name: '文章', exact: true }).click();
    await button(page, '写新文章').waitFor();
    assert.equal(await button(page, '待补英文').count(), 0);
    await button(page, '写新文章').click();
    await field(page, '正文').waitFor();
    assert.equal(await page.getByRole('group', { name: '编辑语言' }).count(), 0);
    await view(page, 'settings');
    const readingTimeSaved = observe(page.waitForResponse(response => response.url().endsWith('/api/settings/site') &&
      response.request().method() === 'PATCH' && response.ok() && response.request().postDataJSON().showReadTime === true));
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
      page.waitForResponse(response => response.url().endsWith('/api/settings/site') &&
        response.request().method() === 'PATCH' && response.ok() && response.request().postDataJSON().name === savedName),
      siteName.fill(temporaryName),
    ]);
    await page.unroute('**/api/settings/site');
    assert.equal(store.site().name, savedName);

    const saveSite = () => observe(page.waitForResponse(response => response.url().endsWith('/api/settings/site') &&
      response.request().method() === 'PATCH' && response.ok()));
    const domain = field(page, '站点公开网址（选填）');
    assert.match(await domain.getAttribute('placeholder') ?? '', /Cloudflare 默认地址/);
    const domainSaved = saveSite();
    await domain.fill('');
    await domainSaved;
    assert.equal(store.site().url, '');
    const projects = page.locator('.nav-setting').filter({ has: field(page, '项目导航位置') });
    for (const position of ['header', 'footer']) {
      const saved = saveSite();
      await field(projects, '项目导航位置').selectOption(position);
      await saved;
      assert.equal(store.site().sections?.projects?.navPosition, position);
    }
    await button(projects, '停止公开').click();
    const stopProjects = page.getByRole('dialog', { name: '停止公开项目' });
    const stopped = saveSite();
    await button(stopProjects, '停止公开').click();
    await stopped;
    assert.equal(loadContent(directory).sections.projects, false);
    const restored = saveSite();
    await button(projects, '恢复公开').click();
    await restored;
    assert.equal(loadContent(directory).sections.projects, true);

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
    await page.context().close();

    for (const colorScheme of ['light', 'dark'] as const) {
      const wide = await open({ viewport: { width: 1920, height: 1080 }, colorScheme });
      await view(wide, 'settings');
      await field(wide, '文章显示名').waitFor();
      await field(wide, 'Umami 访问令牌').scrollIntoViewIfNeeded();
      await checkLayout(wide, `1920-${colorScheme}-settings-integrations`);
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
    assert.deepEqual(await mobile.getByRole('dialog').getByRole('navigation').getByRole('link').allTextContents(), navigation);
    await mobile.keyboard.press('Escape');
    await view(mobile, 'settings');
    await field(mobile, '文章显示名').waitFor();
    assert.equal(await field(mobile, '站点公开网址（选填）').getAttribute('placeholder'), `留空则使用 ${url}`);
    await capture(mobile, '390-settings');
    await atomicWriteFile(projectEnglish, originalEnglish);
    await view(mobile, 'overview');
    const unchanged = await publishDialog(mobile);
    assert.equal(await unchanged.getByText('项目页', { exact: true }).count(), 0);
    await button(unchanged, '关闭').click();
    await view(mobile, 'projects');
    const projectBody = field(mobile, '正文');
    await projectBody.getByRole('heading', { name: 'Cairn' }).waitFor();
    await checkLayout(mobile, '390-projects');
    await projectBody.press('Control+End');
    await projectBody.press('Enter');
    await mobile.keyboard.insertText('项目记录。');
    await Promise.all([
      mobile.waitForResponse(response => response.request().method() === 'PUT' && response.url().endsWith('/api/entities/projects/index') && response.ok()),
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
        await view(shot, 'settings');
        await shot.locator('.nav-setting').first().getByRole('button', { name: '停止公开' }).click();
        const stop = shot.getByRole('dialog', { name: '停止公开文章' });
        await button(stop, '停止公开').hover();
        await checkLayout(shot, `${tag}-visibility`);
        await button(stop, '取消').click();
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
