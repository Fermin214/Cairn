import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { cp, mkdir, mkdtemp, readdir, readFile, rename, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { bundleMediaPath, parseMarkdownFile, writeBundleFile } from '@cairn/shared';
import { exampleContentDirectory, loadContent, repositoryRoot } from '@cairn/shared/node';
import { chromium } from 'playwright';
import type { Browser, BrowserContextOptions, Locator, Page } from 'playwright';
import { workspaceHeader } from '../src/contracts.ts';
import type { MediaImportResult } from '../src/contracts.ts';
import { createApp } from '../src/server/app.ts';
import { hash } from '../src/server/fs-utils.ts';
import { hasFfmpeg } from '../src/server/media.ts';
import { CloudflareClient } from '../src/server/cloudflare.ts';
import { planPublish } from '../src/server/publish.ts';
import { ContentStore } from '../src/server/store.ts';

const examples = join(repositoryRoot, 'examples', 'content');
const temp = await mkdtemp(join(tmpdir(), 'cairn-studio-e2e-'));
const directory = join(temp, '创作 内容');
const screenshots = process.env.CAIRN_SCREENSHOTS && resolve(process.env.CAIRN_SCREENSHOTS);
const screenshotFilter = process.env.CAIRN_SCREENSHOT_FILTER && new RegExp(process.env.CAIRN_SCREENSHOT_FILTER);
if (screenshots) await mkdir(screenshots, { recursive: true });
const executable = process.env.CAIRN_BROWSER_PATH ?? '/home/dev/.cache/ms-playwright/chromium_headless_shell-1248/chrome-headless-shell-linux64/chrome-headless-shell';
const errors: string[] = [];
let browser: Browser | undefined;
let app: Awaited<ReturnType<typeof createApp>> | undefined;
let exampleApp: Awaited<ReturnType<typeof createApp>> | undefined;
let address: string;
let captureCount = 0;
const account = { id: '0123456789abcdef'.repeat(2), name: '测试账号' };
const worker = 'fixture-site';
const deployment = '19cf36aa-4536-4afb-8947-84498b449a26';

async function replaceFixture(path: string, text: string) {
  const staged = join(temp, randomUUID());
  await writeFile(staged, text);
  await rename(staged, path);
}

async function publishDialog(page: Page) {
  await button(page, '发布').click();
  const dialog = page.getByRole('dialog');
  await button(dialog, '确认发布').waitFor();
  return dialog;
}

const navigation = ['概览', '文章', '游戏', '相册', '动态', '网站设计', '项目', '关于', '设置'];
const button = (page: Page | Locator, name: string) => page.getByRole('button', { name, exact: true });
const field = (page: Page | Locator, label: string) => page.getByLabel(label, { exact: true });
const put = (page: Page) => page.waitForResponse(response => response.request().method() === 'PUT' && response.ok());
const saveHome = (page: Page) => page.waitForResponse(response => response.request().method() === 'PATCH' && response.url().endsWith('/api/home') && response.ok());

async function open(options: BrowserContextOptions) {
  const context = await browser!.newContext({ baseURL: address, reducedMotion: 'reduce', locale: 'zh-CN', ...options });
  const page = await context.newPage();
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', message => {
    const text = message.text();
    const url = message.location().url;
    const expected = (text.includes('422') && url.endsWith('/api/media/import')) ||
      ((text.includes('503') && url.endsWith('/api/entities/about/index')) || (text.includes('409') && url.endsWith('/api/publish'))) ||
      (text.includes('409') && url.includes('/api/entities/articles/')) ||
      (text.includes('412') && url.includes('/api/')) || (text.includes('404') && url.endsWith('/api/entities/site/index'));
    if (message.type() === 'error' && !expected) errors.push(url ? `${text} (${url})` : text);
  });
  page.setDefaultTimeout(8000);
  return page;
}

async function view(page: Page, route: string) {
  await page.goto(`/#${route}`);
  await page.waitForURL(`**/#${route}`);
}

const canvas = (page: Page) => page.frameLocator('iframe[title="网站编辑预览"]');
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

async function capture(page: Page, name: string) {
  const layout = await page.waitForFunction(() => {
    const images = [...document.querySelectorAll<HTMLImageElement>('img[src]')];
    for (const image of images) image.loading = 'eager';
    if (document.readyState === 'loading' || document.fonts.status === 'loading' ||
        images.some(image => !image.complete || image.naturalWidth === 0)) return;
    return {
      fits: document.documentElement.scrollWidth <= innerWidth &&
        [...document.querySelectorAll('dialog[open]')].every(dialog => dialog.scrollWidth <= dialog.clientWidth + 1),
    };
  });
  assert((await layout.jsonValue())!.fits, `横向溢出：${name}`);
  if (screenshots && (!screenshotFilter || screenshotFilter.test(name))) await page.screenshot({ path: join(screenshots, `${name}.jpg`), quality: 87, animations: 'disabled' });
  captureCount++;
}

async function assertCentered(page: Page) {
  const desk = await page.locator('.writing-desk').boundingBox();
  const paper = await page.locator('.writing-paper:not([hidden])').boundingBox();
  assert(desk && paper);
  const screenCenter = page.viewportSize()!.width >= 1440 && await page.locator('.writing:not([data-properties]) .writing-desk:not(.writing-compare)').count();
  const center = screenCenter ? page.viewportSize()!.width / 2 : desk.x + desk.width / 2;
  assert(Math.abs(paper.x + paper.width / 2 - center) < 1, '稿纸居中');
}

async function assertBook(page: Page, split: boolean) {
  const book = (await page.locator('.writing-book').boundingBox())!;
  assert(book.y + book.height >= page.viewportSize()!.height - 1, '稿纸铺满视口');
  if (split) {
    const pages = page.locator('.writing-paper:visible');
    const left = (await pages.nth(0).boundingBox())!;
    const right = (await pages.nth(1).boundingBox())!;
    assert(Math.abs(left.x + left.width - right.x) < 2, '双页之间只有书脊');
    assert(Math.abs(left.y + left.height - right.y - right.height) < 2, '双页底边齐平');
    assert(await pages.locator('.ProseMirror').evaluateAll(editors => editors.every(editor => editor.scrollWidth <= editor.clientWidth + 1)), '正文限于自己的书页');
  }
}

async function drag(page: Page, handles: Locator) {
  await handles.first().scrollIntoViewIfNeeded();
  const from = (await handles.nth(0).boundingBox())!;
  const to = (await handles.nth(1).boundingBox())!;
  const x = from.x + from.width / 2;
  const y = from.y + from.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x, y + 10, { steps: 3 });
  await page.mouse.move(to.x + to.width / 2, to.y + to.height / 2, { steps: 12 });
  await page.mouse.up();
  await page.waitForTimeout(60);
}

async function uploadEvent(page: Page, picture: Buffer, name: string) {
  return page.evaluateHandle(({ bytes, name }) => {
    const data = new DataTransfer();
    data.items.add(new File([new Uint8Array(bytes)], name, { type: 'image/jpeg' }));
    return data;
  }, { bytes: [...picture], name });
}

try {
  await cp(examples, directory, { recursive: true });
  const store = new ContentStore(directory);
  for (const [id, month] of [['pine', '11'], ['observatory', '10']]) {
    const metadata = join(directory, 'media', `${id}.json`);
    const { file } = JSON.parse(await readFile(metadata, 'utf8'));
    const time = new Date(`2024-${month}-15T12:00:00Z`);
    await utimes(metadata, time, time);
    await utimes(join(directory, 'assets', file), time, time);
  }
  const target = { accountId: account.id, worker };
  const targetKey = `${account.id}:${worker}`;
  const baseline = planPublish(store, target);
  await mkdir(store.path('.cairn'), { recursive: true });
  await writeFile(store.path('.cairn/publication.json'), JSON.stringify({ lastTarget: targetKey, targets: {
    [targetKey]: { ...target, versionId: deployment.replaceAll('-', ''), url: store.site().url, defaultUrl: false, publishedAt: '2026-12-12T00:00:00Z',
      items: Object.fromEntries(baseline.changes.map(change => [change.key, 'previous'])), remoteObjectKeys: [] },
  } }));
  const picture = await readFile(join(examples, 'assets', 'pine.jpg'));
  const article = join(directory, 'articles/quiet-web-reading/index.md');
  const frontmatter = '---\ntags: [观测]\n---\n';
  const articleData = store.get('articles', 'quiet-web-reading')!.data;
  const articleFile = (body: string) => writeBundleFile(articleData, 'zh', body, frontmatter);
  const table = '| 景物 | 时间 |\n| --- | --- |\n| [松枝](https://cairn.example/) | **傍晚** |';
  const sample = `## 夜读\n\n这里有 **粗体**、*斜体* 与 \`行内代码\`。\n\n> 纸上有一间安静的屋子。\n\n${table}\n\n\`\`\`ts\nconst light = "pine";\n\`\`\`\n\n![松枝](../../assets/pine.jpg)\n\n继续正文。`;
  await writeFile(article, articleFile(sample));
  const aboutPath = join(directory, 'pages/about');
  const aboutChinese = await readFile(join(aboutPath, 'index.md'), 'utf8');
  const englishHeader = '---\ntags: [original-english]\n---\n';
  await writeFile(join(aboutPath, 'index.md'), frontmatter + aboutChinese);
  const aboutEnglish = await readFile(join(aboutPath, 'index.en.md'), 'utf8');
  await writeFile(join(aboutPath, 'index.en.md'), `${englishHeader}${aboutEnglish}\n\n| | |\n| --- | --- |\n| Legacy | row |\n`);
  const englishArticle = join(directory, 'articles/quiet-web-reading/index.en.md');
  const articleEnglishSource = await readFile(englishArticle, 'utf8');
  await rm(englishArticle);
  const pendingNote = join(directory, 'notes/2026-12-08.json');
  const note = JSON.parse(await readFile(pendingNote, 'utf8'));
  await writeFile(pendingNote, JSON.stringify({ ...note, status: 'draft', image: { mediaId: 'note-photo', title: {} } }));
  for (const id of ['note-photo', 'unused-photo']) {
    await writeFile(join(directory, 'assets', `${id}.jpg`), picture);
    await writeFile(join(directory, 'media', `${id}.json`), JSON.stringify({ id, file: `${id}.jpg`, kind: 'image', width: 1200, height: 1200 }));
  }
  const ffmpeg = await hasFfmpeg();
  app = await createApp({ directory, clientDirectory: join(repositoryRoot, 'studio/dist/client'), ffmpeg,
    accounts: async () => [account], cloudflare: new CloudflareClient(async input => {
      const endpoint = String(input);
      const result = endpoint.endsWith('/deployments') ? { deployments: [{ versions: [{ version_id: deployment, percentage: 100 }] }] }
        : endpoint.endsWith('/assets-upload-session') ? { jwt: 'upload-token', buckets: [] } : { deployment_id: deployment };
      return Response.json({ success: true, result });
    }, async () => 'fixture-token'),
    build: async (_directory, output) => {
      await mkdir(output, { recursive: true });
      await writeFile(join(output, 'index.html'), '<h1>Cairn</h1>');
    },
    fetcher: async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith('chat/completions')) {
        const text = JSON.parse(String(init?.body)).messages.at(-1).content;
        return Response.json({ choices: [{ message: { content: `English draft\n\n${text}` } }] });
      }
      if (url.pathname === '/api/ext/v1/notes') return Response.json({ notes: [{ name: 'memos/e2e', content: '用于导入的散步记录。\n#公开',
        tags: ['公开'], create_time: '2026-12-10T10:00:00Z', attachments: [{ filename: '松枝.jpg', type: 'image/jpeg', content_url: '/cover' }] }] });
      if (url.pathname.includes('latest_comments')) return Response.json({ data: [{ nick: '松枝', content: '好久不见。', date: '2026-12-10' }] });
      if (url.pathname.endsWith('/stats')) return Response.json({ visitors: 12, pageviews: 27 });
      return new Response(new Uint8Array(picture), { headers: { 'Content-Type': 'image/jpeg' } });
    } });
  address = await app.listen({ host: '127.0.0.1', port: 0 });
  const sameOrigin = { host: new URL(address).host, origin: new URL(address).origin, [workspaceHeader]: hash(directory) };
  browser = await chromium.launch({ executablePath: executable });

  const beforeVisual = store.site();
  for (const [width, height] of [[2560, 1440], [1920, 1080], [1440, 900], [390, 844]]) {
    for (const colorScheme of ['light', 'dark'] as const) {
      const shot = await open({ viewport: { width, height }, colorScheme, hasTouch: width === 390 });
      const tag = `${width}-${colorScheme}-home`;
      await view(shot, 'home');
      const greeting = canvas(shot).getByRole('textbox', { name: '首屏问候' });
      await greeting.waitFor({ timeout: 30_000 });
      assert((await shot.locator('.home-canvas').boundingBox())!.width > 300);
      assert.equal(await greeting.evaluate(node => getComputedStyle(node.ownerDocument.documentElement).scrollbarWidth), 'thin');
      await greeting.focus();
      await capture(shot, `${tag}-full`);
      await homePanel(shot, '联系与外链');
      const inspector = (await shot.getByRole('complementary', { name: '网站设计面板' }).boundingBox())!;
      if (width === 390) assert(inspector.height > 100);
      else assert(inspector.width >= 300);
      await capture(shot, `${tag}-links`);
      await shot.getByRole('complementary', { name: '网站设计面板' }).getByRole('button', { name: '收起编辑栏' }).click();
      if (colorScheme === 'dark') {
        await canvas(shot).locator('#langToggle').click();
        await canvas(shot).getByRole('textbox', { name: 'Greeting' }).waitFor();
        await capture(shot, `${tag}-english`);
      }
      if (width === 2560 && colorScheme === 'light') {
        const description = canvas(shot).getByRole('textbox', { name: '站点简介' });
        const oneLine = (await description.boundingBox())!.height;
        const saved = saveHome(shot);
        await description.fill('第一行。\n第二行。\n第三行。');
        assert((await description.boundingBox())!.height > oneLine);
        await saved;
        await capture(shot, `${tag}-autogrow`);
        const reverted = saveHome(shot);
        await description.fill(beforeVisual.description.zh ?? '');
        await reverted;
      }
      await shot.context().close();
    }
  }
  const stopped = await app.inject({ method: 'DELETE', url: '/api/preview', headers: sameOrigin });
  assert.equal(stopped.statusCode, 200, stopped.body);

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
      await capture(page, '1920-dark-publish-dialog');
      await button(dialog, '关闭').click();
    }
    await page.getByRole('link', { name: /待补英文/ }).click();
    assert.equal(await button(page, '待补英文').getAttribute('aria-pressed'), 'true');
    await button(page, '全部').click();
    const row = page.locator('.content-row').filter({ hasText: '在安静的网页里慢慢阅读' });
    await row.hover();
    if (colorScheme === 'light') await capture(page, '1920-light-article-hover');
    await row.click();
    await field(page, '文章标题').waitFor();
    const prose = field(page, '正文');
    const grid = prose.locator('.milkdown-table-block table.children');
    await grid.waitFor();
    await prose.locator('img[src="/api/assets/pine.jpg?poster=1"]').waitFor();
    assert.equal(await prose.locator('blockquote').evaluate(quote => getComputedStyle(quote).paddingInlineStart), '16px');
    assert.equal(await prose.locator('.milkdown-code-block').count(), 1);
    assert.equal(await grid.getByRole('link', { name: '松枝' }).getAttribute('href'), 'https://cairn.example/');
    assert.equal(await grid.locator('td strong').innerText(), '傍晚');
    assert.equal(await page.locator('.save-state').count(), 0);
    const toolbar = page.getByRole('toolbar', { name: '正文格式' });
    await button(toolbar, '设为正文').locator('svg').waitFor();
    for (const [label, icon] of [['二级标题', 'heading-2'], ['三级标题', 'heading-3']]) {
      assert.equal(await button(toolbar, label).locator(`.lucide-${icon}`).count(), 1);
    }
    const articleDate = page.getByRole('button', { name: /^发布日期 \d/ });
    await articleDate.click();
    const dateDialog = page.getByRole('dialog', { name: '发布日期' });
    await dateDialog.locator('[aria-pressed="true"]').waitFor();
    await page.keyboard.press('Escape');
    await dateDialog.waitFor({ state: 'hidden' });
    await assertCentered(page);
    await button(page, '预览').hover();
    await capture(page, `1920-${colorScheme}-article-open`);
    const cell = grid.getByRole('cell', { name: '傍晚' });
    await cell.click();
    await page.waitForFunction(() => document.getSelection()?.anchorNode?.parentElement?.closest('td')?.textContent === '傍晚');
    const linkedText = grid.getByRole('link', { name: '松枝' });
    await linkedText.hover();
    const linkPreview = page.locator('.milkdown-link-preview[data-show="true"]');
    await linkPreview.waitFor();
    await capture(page, `1920-${colorScheme}-link-preview`);
    await linkPreview.locator('.link-edit-button').click();
    const linkInput = page.locator('.milkdown-link-edit[data-show="true"]').getByPlaceholder('粘贴链接');
    await linkInput.waitFor();
    assert.equal(await linkInput.inputValue(), 'https://cairn.example/');
    assert.equal(await linkInput.evaluate(input => getComputedStyle(input).outlineStyle), 'none');
    const linkRect = (await linkedText.boundingBox())!;
    assert((await linkInput.boundingBox())!.y >= linkRect.y + linkRect.height);
    await capture(page, `1920-${colorScheme}-link-edit`);
    await linkInput.press('Escape');
    await linkInput.waitFor({ state: 'hidden' });
    await capture(page, `1920-${colorScheme}-table-edit`);
    const strong = cell.locator('strong');
    await strong.selectText();
    await page.locator('.milkdown-toolbar[data-show="true"]').waitFor();
    await button(page.locator('.milkdown-toolbar[data-show="true"]'), '加粗').hover();
    await capture(page, `1920-${colorScheme}-table-toolbar`);
    await button(page, '属性').click();
    assert.equal(await button(page, '属性').getAttribute('aria-expanded'), 'false');
    await assertCentered(page);
    await capture(page, `1920-${colorScheme}-article-closed`);
    await page.reload();
    await field(page, '文章标题').waitFor();
    assert.equal(await button(page, '属性').getAttribute('aria-expanded'), 'false');
    await button(page, '对照').click();
    await field(page, 'English body').waitFor();
    await capture(page, `1920-${colorScheme}-writing-compare`);
    await button(page, '文章').click();
    await button(page, '写新文章').click();
    await field(page, '正文').waitFor();
    await capture(page, `1920-${colorScheme}-article-blank`);
    await page.context().close();
  }

  await replaceFixture(englishArticle, articleEnglishSource);
  const page = await open({ viewport: { width: 1440, height: 900 }, colorScheme: 'light', permissions: ['clipboard-read', 'clipboard-write'] });
  await view(page, 'overview');
  await page.locator('.overview-counts').waitFor();
  assert.equal(await page.getByRole('link', { name: /待补英文/ }).count(), 0);
  await page.locator('.recent-link[href="#notes/2026-12-08"]').click();
  await page.locator('.composer-inline').waitFor();
  assert.equal(await page.getByRole('group', { name: '筛选动态' }).count(), 0);
  await field(page.locator('.composer-inline'), '动态内容').press('Control+Enter');
  await page.locator('.composer-inline').waitFor({ state: 'hidden' });
  assert.equal(JSON.parse(await readFile(pendingNote, 'utf8')).status, 'draft');
  await capture(page, '1440-notes-ready');
  const previewTab = page.waitForEvent('popup');
  const previewStarted = page.waitForResponse(response => response.url().endsWith('/api/preview') && response.request().method() === 'POST');
  await button(page, '本地预览').click();
  const previewResponse = await previewStarted;
  assert(previewResponse.ok(), await previewResponse.text());
  const preview = await previewTab;
  await preview.getByRole('heading', { name: /欢迎来到 Cairn/ }).waitFor({ timeout: 30_000 });
  assert.equal(await preview.locator('[data-cairn-inline], .cairn-canvas-pencil, .draft-mark').count(), 0);
  await preview.locator('#langToggle').click();
  await preview.getByRole('heading', { name: /welcome to Cairn/ }).waitFor();
  await preview.close();
  await button(page, '打开预览').waitFor();
  await button(page, '停止预览').click();
  await page.getByText('已停止预览', { exact: true }).waitFor();

  await view(page, 'articles');
  const folders = () => readdir(join(directory, 'articles'));
  await button(page, '全部').waitFor();
  assert.equal(await button(page, '待补英文').count(), 0);
  const search = field(page, '搜索文章');
  await search.fill('whitespace');
  await page.locator('.content-row').filter({ hasText: '在安静的网页里慢慢阅读' }).waitFor();
  assert.equal(await page.locator('.content-row').count(), 1);
  await button(page, '清空搜索').hover();
  await capture(page, '1440-article-search');
  await button(page, '玩后感').click();
  await page.getByText('没有匹配的文章').waitFor();
  await button(page, '清空搜索').click();
  await button(page, '全部').click();
  const before = await folders();
  await button(page, '写新文章').click();
  await button(page, '文章').click();
  await button(page, '写新文章').waitFor();
  assert.deepEqual(await folders(), before);
  await button(page, '写新文章').click();
  await field(page, '正文').waitFor();
  await assertBook(page, false);
  await capture(page, '1440-article-blank');
  assert.equal(await button(page, '随笔').getAttribute('aria-pressed'), 'true');
  await button(page, '选择文章封面').waitFor();
  assert.equal(await field(page, '草稿').isChecked(), false);
  const coverFiles = page.waitForEvent('filechooser');
  await button(page, '选择文章封面').click();
  await (await coverFiles).setFiles([]);
  assert.equal(await page.getByRole('dialog', { name: '从媒体库选择' }).count(), 0);
  await page.getByText(/预计阅读 1 分钟/).waitFor();
  await button(page, '玩后感').click();
  assert.equal(await button(page, '玩后感').getAttribute('aria-pressed'), 'true');
  await page.getByText('文章封面', { exact: true }).waitFor();
  const title = field(page, '文章标题');
  let unblock!: () => void;
  const pause = new Promise<void>(resolve => { unblock = resolve; });
  let writeStarted!: () => void;
  const started = new Promise<void>(resolve => { writeStarted = resolve; });
  await page.route('**/api/entities/articles/article-*', async route => {
    const response = await route.fetch();
    writeStarted();
    await pause;
    await route.fulfill({ response });
  }, { times: 1 });
  await title.fill('第一稿');
  await started;
  assert.equal((await folders()).length, before.length + 1);
  await title.fill('第二稿');
  const body = field(page, '正文');
  const draftBody = await body.elementHandle();
  const uploadPreview = body.locator('.upload-preview img[src^="blob:"]');
  await body.fill('开始落笔。');
  assert.equal(await page.locator('.milkdown-block-handle').count(), 0);
  const finalWrite = page.waitForResponse(response => response.request().method() === 'PUT' && response.request().postDataJSON().data.title.zh === '第二稿');
  unblock();
  assert((await finalWrite).ok());
  assert.equal(await draftBody!.evaluate(element => element.isConnected), true);
  const draft = (await folders()).find(key => !before.includes(key))!;
  assert.equal(parseMarkdownFile(await readFile(join(directory, 'articles', draft, 'index.md'), 'utf8')).body.trim(), '开始落笔。');
  await field(page, '摘要').fill('本地草稿');
  const savedSummary = put(page);
  await body.press('Control+s');
  await savedSummary;
  await assertCentered(page);
  await body.press('Control+End');
  await page.keyboard.type(' A/B 2026/12/11 https://cairn.example/');
  assert.equal(await page.locator('.milkdown-slash-menu[data-show="true"]').count(), 0);
  await body.press('Enter');
  await page.keyboard.type('/');
  const menu = page.locator('.milkdown-slash-menu[data-show="true"]');
  const chooseImage = menu.getByText('插入图片或视频', { exact: true });
  await chooseImage.waitFor();
  await capture(page, '1440-editor-slash-menu');
  const articleFiles = page.waitForEvent('filechooser');
  await chooseImage.click();
  const articleChooser = await articleFiles;
  assert.equal(articleChooser.isMultiple(), true);
  await articleChooser.setFiles([]);
  await page.keyboard.press('Escape');
  await button(page.getByRole('toolbar', { name: '正文格式' }), '从媒体库选择').click();
  const picker = page.getByRole('dialog', { name: '从媒体库选择' });
  await picker.waitFor();
  await capture(page, '1440-media-picker');
  await button(picker, '图片').filter({ has: page.locator('img[src="/api/media/pine/file"]') }).click();
  await button(picker, '插入 1 项').click();
  await body.locator('img[alt=""]').first().waitFor();
  await body.press('Control+End');
  await body.press('Enter');
  const imageDrop = await uploadEvent(page, await readFile(join(examples, 'assets', 'observatory.jpg')), '观测站.jpg');
  const dropPoint = (await body.locator('p').last().boundingBox())!;
  await body.dispatchEvent('drop', { dataTransfer: imageDrop, clientX: dropPoint.x + 8, clientY: dropPoint.y + dropPoint.height / 2 });
  await body.locator('img[alt=""]').nth(1).waitFor();
  await button(page, 'EN').click();
  const articleEnglish = field(page, 'English body');
  await articleEnglish.fill('A separate English manuscript.');
  await button(page, '对照').click();
  await body.press('Control+End');
  await body.press('Enter');
  await page.keyboard.insertText('中文对照补记。');
  await articleEnglish.press('Control+End');
  await articleEnglish.press('Enter');
  await page.keyboard.insertText('English comparison note.');
  await assertBook(page, true);
  await capture(page, '1440-article-compare');
  await articleEnglish.press('End');
  await articleEnglish.press('Enter');
  await button(page.getByRole('toolbar', { name: '英文格式' }), '插入表格').click();
  const englishTable = articleEnglish.locator('table.children');
  await englishTable.waitFor();
  const rowsBefore = await englishTable.locator('tr').count();
  const columnCount = await englishTable.locator('th').count();
  const lastCell = englishTable.locator('td').last();
  const box = (await lastCell.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height - 3);
  const tableBlock = articleEnglish.locator('.milkdown-table-block');
  const addRow = tableBlock.locator('[data-role="x-line-drag-handle"][data-show="true"] button');
  await addRow.click();
  assert.equal(await englishTable.locator('tr').count(), rowsBefore + 1);
  const tableHeader = englishTable.locator('th').first();
  await articleEnglish.focus();
  await tableHeader.evaluate(element => element.scrollIntoView({ block: 'center' }));
  const headerCell = (await tableHeader.boundingBox())!;
  await page.mouse.move(headerCell.x + headerCell.width - 3, headerCell.y + headerCell.height / 2);
  const addColumn = tableBlock.locator('[data-role="y-line-drag-handle"][data-show="true"] button');
  await addColumn.click();
  assert.equal(await englishTable.locator('th').count(), columnCount + 1);
  await englishTable.locator('td').last().hover();
  const rowHandle = tableBlock.locator('[data-role="row-drag-handle"][data-show="true"]');
  await rowHandle.click();
  await rowHandle.locator('.button-group button').click();
  assert.equal(await englishTable.locator('tr').count(), rowsBefore);
  await englishTable.locator('td').last().hover();
  const columnHandle = tableBlock.locator('[data-role="col-drag-handle"][data-show="true"]');
  await columnHandle.click();
  await columnHandle.locator('.button-group button').last().click();
  assert.equal(await englishTable.locator('th').count(), columnCount);

  const bilingualWrite = put(page);
  await articleEnglish.press('Control+s');
  await bilingualWrite;
  const draftPath = join(directory, 'articles', draft);
  const droppedMarkdown = await readFile(join(draftPath, 'index.md'), 'utf8');
  assert.match(droppedMarkdown, /开始落笔。[\s\S]*中文对照补记。/);
  assert.match(droppedMarkdown, /!\[\]\(\.\.\/\.\.\/assets\/media-[\da-f]+\.webp\)/);
  assert.doesNotMatch(droppedMarkdown, /观测站/);
  assert.doesNotMatch(await readFile(join(draftPath, 'index.md'), 'utf8'), /English/);
  assert.match(await readFile(join(draftPath, 'index.en.md'), 'utf8'), /A separate English manuscript.[\s\S]*English comparison note./);
  assert.doesNotMatch(await readFile(join(draftPath, 'index.en.md'), 'utf8'), /中文/);
  await button(page, '中文').click();
  const autosavedTitle = put(page);
  await title.fill('自动保存的标题');
  assert.equal(await page.locator('.save-state').innerText(), '保存中…');
  await autosavedTitle;
  assert.equal(parseMarkdownFile(await readFile(join(directory, 'articles', draft, 'index.md'), 'utf8')).fields.title, '自动保存的标题');
  await page.reload();
  assert.equal(await title.inputValue(), '自动保存的标题');
  const paper = (await page.locator('.writing-paper:not([hidden])').boundingBox())!;
  const screen = await page.screenshot({ clip: { x: paper.x + (paper.width - 600) / 2, y: paper.y + 12, width: 600, height: 420 } });
  await page.evaluate(async bytes => {
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': new Blob([new Uint8Array(bytes)], { type: 'image/png' }) })]);
  }, [...screen]);
  const blockedActions: string[] = [];
  const recordWritingAction = (request: { url(): string }) => {
    if (/\/api\/(preview|publish)$/.test(request.url())) blockedActions.push(request.url());
  };
  page.on('request', recordWritingAction);
  for (const label of ['预览']) {
    let rejectUpload!: () => void;
    const rejected = new Promise<void>(resolve => { rejectUpload = resolve; });
    await page.route('**/api/media/import', async route => {
      await rejected;
      await route.fulfill({ status: 422, json: { message: '无法读取图片' } });
    }, { times: 1 });
    const failedUpload = page.waitForRequest('**/api/media/import');
    await body.press('Control+End');
    await body.press('Control+v');
    await failedUpload;
    await uploadPreview.waitFor();
    const opened = label === '预览' ? page.waitForEvent('popup') : undefined;
    await button(page, label).click();
    const tab = await opened;
    const closed = tab?.waitForEvent('close');
    rejectUpload();
    await page.getByRole('alert').getByText('无法读取图片', { exact: true }).waitFor();
    await page.waitForFunction(() => !document.querySelector('.writing-right .primary:disabled'));
    await closed;
    await button(page, '关闭提示').click();
  }
  page.off('request', recordWritingAction);
  assert.deepEqual(blockedActions, []);
  const draftedArticle = put(page);
  await field(page, '草稿').check();
  await draftedArticle;

  const siteFile = join(directory, 'site.json');
  const originalSite = await readFile(siteFile, 'utf8');
  await replaceFixture(siteFile, JSON.stringify({ ...JSON.parse(originalSite), artalk: { server: 'https://comments.test' },
    umami: { mode: 'self-hosted', websiteId: 'd84237be-37cb-4095-a4bc-fdde3350193f', scriptUrl: 'https://analytics.test/script.js' } }));
  const missingArticle = join(directory, 'articles/preview-missing-image');
  const stagedArticle = join(temp, 'preview-missing-image');
  const missingPhoto = join(directory, 'media/preview-missing-image.json');
  await mkdir(stagedArticle);
  const missingData = { ...articleData, title: { zh: '松林小径', en: 'Pine trail' }, status: 'draft' };
  await writeFile(join(stagedArticle, 'index.md'), writeBundleFile(missingData, 'zh', '松林小径。\n\n![松林](../../assets/preview-missing-image.jpg)\n\n回程时下了雨。'));
  await writeFile(join(stagedArticle, 'index.en.md'), writeBundleFile(missingData, 'en', 'A pine trail.\n\n![Pine trail](../../assets/preview-missing-image.jpg)\n\nIt rained on the way back.'));
  await replaceFixture(missingPhoto, JSON.stringify({ id: 'preview-missing-image', file: 'preview-missing-image.jpg', kind: 'image', width: 600, height: 400 }));
  await rename(stagedArticle, missingArticle);
  const previewRequests: string[] = [];
  await page.context().route(/https:\/\/(comments|analytics)\.test\//, route => {
    previewRequests.push(route.request().url());
    return route.fulfill({ status: 200, body: '' });
  });
  let releasePaste!: () => void;
  const pendingPaste = new Promise<void>(resolve => { releasePaste = resolve; });
  const pasteRequest = page.waitForRequest(request => request.method() === 'POST' && request.url().endsWith('/api/media/import'));
  const pasteResponse = page.waitForResponse(response => response.url().endsWith('/api/media/import') && response.ok());
  await page.route('**/api/media/import', async route => { await pendingPaste; await route.continue(); }, { times: 1 });
  await body.press('Control+End');
  await body.press('Enter');
  await body.press('Control+v');
  await pasteRequest;
  await uploadPreview.waitFor();
  const openDraft = page.waitForEvent('popup');
  await button(page, '预览').click();
  const draftPreview = await openDraft;
  assert.equal(draftPreview.url(), 'about:blank');
  releasePaste();
  const { imported: [{ entry: { data: pasted } }] }: MediaImportResult = await (await pasteResponse).json();
  const slug = draft;
  await draftPreview.getByRole('heading', { name: '自动保存的标题', exact: true }).waitFor({ timeout: 40_000 });
  assert.equal(new URL(draftPreview.url()).pathname, `/writing/${slug}/`);
  await draftPreview.locator(`img[src*="${pasted.file}"]`).waitFor();
  const pastedMarkdown = await readFile(join(draftPath, 'index.md'), 'utf8');
  assert(pastedMarkdown.includes(`![](${bundleMediaPath(pasted.file)})`) && !pastedMarkdown.includes('data:image/'));
  await draftPreview.waitForLoadState('load');
  await capture(draftPreview, '1440-draft-preview');
  await draftPreview.locator(`img[src*="${pasted.file}"]`).scrollIntoViewIfNeeded();
  await capture(draftPreview, '1440-draft-preview-pasted-image');
  const previewBase = draftPreview.url();
  const missingPath = '/writing/preview-missing-image/';
  const publicView = (path: string) => draftPreview.request.get(new URL(path, previewBase).href);
  assert.equal((await publicView(missingPath)).status(), 404);
  assert.equal((await publicView(`/assets/${encodeURIComponent(pasted.file)}`)).status(), 404);
  assert.doesNotMatch(await (await publicView('/writing/')).text(), /松林小径|自动保存的标题/);
  const missingPreview = new URL(missingPath, previewBase);
  missingPreview.searchParams.set('cairn-draft', missingPath);
  await draftPreview.goto(missingPreview.href);
  await draftPreview.getByText('媒体缺失', { exact: true }).waitFor();
  assert.equal(await draftPreview.locator('.artalk-section, [data-website-id]').count(), 0);
  await capture(draftPreview, '1440-review-missing-media');
  await draftPreview.setViewportSize({ width: 1920, height: 1080 });
  await draftPreview.locator('#themeToggle').click();
  await draftPreview.locator('#langToggle').click();
  await draftPreview.getByText('Media unavailable', { exact: true }).waitFor();
  await capture(draftPreview, '1920-dark-review-missing-media');
  assert.deepEqual(previewRequests, []);
  await draftPreview.close();
  await replaceFixture(siteFile, originalSite);
  await rename(missingArticle, stagedArticle);
  await rm(missingPhoto);

  await title.fill('单篇发布测试');
  const slugField = field(page, '自定义链接');
  for (const input of ['', '-']) {
    await slugField.fill(input);
    await slugField.press('Control+s');
  }
  await slugField.fill('Forest Notes');
  assert.equal(await slugField.inputValue(), 'forest-notes');
  await button(page, '重命名').click();
  await page.waitForURL('**/#articles/forest-notes');
  await button(page, 'EN').click();
  await field(page, 'Article title').fill('A quiet draft');
  const englishPreviewOpened = page.waitForEvent('popup');
  await button(page, '预览').click();
  const englishPreview = await englishPreviewOpened;
  const englishSlug = 'forest-notes';
  await englishPreview.getByRole('heading', { name: 'A quiet draft', exact: true }).waitFor({ timeout: 40_000 });
  assert.equal(new URL(englishPreview.url()).pathname, `/en/writing/${englishSlug}/`);
  assert.equal(await englishPreview.locator('html').getAttribute('lang'), 'en');
  await englishPreview.waitForLoadState('load');
  await capture(englishPreview, '1440-english-draft-preview');
  await englishPreview.close();
  await button(page, '中文').click();
  const publishedDraft = put(page);
  await field(page, '草稿').uncheck();
  await publishedDraft;
  assert.equal(store.get('articles', englishSlug)?.data.status, 'published');
  await button(page, '停止预览').click();
  await page.getByText('已停止预览', { exact: true }).waitFor();
  await button(page, '文章').click();
  await button(page, '写新文章').waitFor();

  const articleRow = page.locator('.content-rows > li').filter({ hasText: '单篇发布测试' });
  const singleDraft = put(page);
  await articleRow.hover();
  await button(articleRow, '标为草稿').click();
  await singleDraft;
  await button(articleRow, '取消草稿').waitFor();
  assert.equal(new URL(page.url()).hash, '#articles');
  await field(articleRow, '选择 单篇发布测试').check();
  const batchPublish = put(page);
  await button(page.locator('.batch-articles'), '取消草稿').click();
  await batchPublish;
  await articleRow.hover();
  await button(articleRow, '标为草稿').waitFor();
  await field(articleRow, '选择 单篇发布测试').check();
  const changeCategory = page.waitForResponse(response => response.url().endsWith('/api/articles/categories') && response.ok());
  await field(page, '批量分类').selectOption('essay');
  await button(page, '应用分类').click();
  await changeCategory;
  assert.equal(store.get('articles', englishSlug)?.data.category, 'essay');

  await page.locator('.content-row').filter({ hasText: '在安静的网页里慢慢阅读' }).click();
  await body.press('Control+Home');
  assert.equal(await body.getByRole('heading', { name: '夜读' }).innerText(), '夜读');
  await body.press('Control+End');
  await body.press('End');
  await body.press('Enter');
  await page.keyboard.insertText('工作台修改。');
  let image = await uploadEvent(page, picture, '松枝.jpg');
  let releaseImage!: () => void;
  const slowImage = new Promise<void>(resolve => { releaseImage = resolve; });
  const imageRequest = page.waitForRequest(request => request.url().endsWith('/api/media/import'));
  await page.route('**/api/media/import', async route => { await slowImage; await route.continue(); }, { times: 1 });
  await body.evaluate((element, data) => element.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true })), image);
  await imageRequest;
  await uploadPreview.waitFor();
  await button(page, '文章').click();
  assert(await body.isVisible());
  await page.locator('.save-state[data-saving]').filter({ hasText: /^保存中…$/ }).waitFor();
  releaseImage();
  await button(page, '写新文章').waitFor();
  assert.match(await readFile(article, 'utf8'), /!\[[^\]]*\]\(\.\.\/\.\.\/assets\/media-/);
  assert.deepEqual(parseMarkdownFile(await readFile(article, 'utf8')).fields.tags, ['观测']);
  assert((await readFile(article, 'utf8')).includes(table));
  await page.locator('.content-row').filter({ hasText: '在安静的网页里慢慢阅读' }).click();
  await page.route('**/api/entities/articles/quiet-web-reading', async route => {
    if (route.request().method() === 'PUT') await replaceFixture(article, articleFile('外部修改'));
    await route.continue();
  });
  await body.press('Control+End');
  await page.keyboard.insertText('工作台续写。');
  const conflictWrite = page.waitForResponse(response => response.request().method() === 'PUT' && response.status() === 409);
  await body.press('Control+s');
  await conflictWrite;
  await page.unroute('**/api/entities/articles/quiet-web-reading');
  const conflict = page.getByRole('alert').filter({ hasText: '文件已在外部修改' });
  await conflict.waitFor();
  const banner = (await conflict.boundingBox())!;
  assert(banner.y >= 0 && banner.y + banner.height <= page.viewportSize()!.height);
  assert.equal(await readFile(article, 'utf8'), articleFile('外部修改'));
  await button(conflict, '重新载入').click();
  await conflict.waitFor({ state: 'hidden' });
  assert.equal(await body.innerText(), '外部修改');
  await view(page, 'overview');
  const publishUpdate = await publishDialog(page);
  await publishUpdate.getByText(/在安静的网页里慢慢阅读/).waitFor();
  await button(publishUpdate, '确认发布').click();
  await page.locator('.toast').getByText('已发布', { exact: true }).waitFor();
  await page.getByRole('navigation', { name: '工作台导航' }).getByRole('link', { name: '文章', exact: true }).click();
  await button(page, '管理分类').click();
  const categories = page.getByRole('dialog', { name: '管理文章分类' });
  await drag(page, categories.locator('.drag-handle'));
  assert.equal(await field(categories, '名称').first().inputValue(), '玩后感');
  await capture(page, '1440-category-reordered');
  await button(categories, '删除分类 随笔').click();
  const move = categories.getByLabel(/迁入目标分类/);
  await move.selectOption('building');
  await capture(page, '1440-category-move');
  await button(categories, '迁入并删除').click();
  await button(categories, '新增分类').click();
  await field(categories, '名称').last().fill('新随笔');
  await button(categories, 'EN').click();
  await field(categories, '名称').last().fill('Essay');
  await button(categories, '保存').click();
  await categories.waitFor({ state: 'hidden' });
  const metadata = parseMarkdownFile(await readFile(article, 'utf8')).fields;
  assert.equal(metadata.category, 'building');
  const migratedSite = JSON.parse(await readFile(join(directory, 'site.json'), 'utf8'));
  assert(!migratedSite.articleCategories.some((row: { id: string }) => row.id === 'essay'));
  assert.equal(migratedSite.articleCategories.at(-1).label.en, 'Essay');

  for (const [width, height, colorScheme] of [[1920, 1080, 'light'], [390, 844, 'dark']] as const) {
    const editing = await open({ viewport: { width, height }, colorScheme, hasTouch: width === 390 });
    await view(editing, 'articles');
    await button(editing, '管理分类').click();
    const dialog = editing.getByRole('dialog', { name: '管理文章分类' });
    const name = field(dialog, '名称').last();
    let releaseSave!: () => void;
    const waiting = new Promise<void>(resolve => { releaseSave = resolve; });
    await editing.route('**/api/categories/reassign', async route => { await waiting; await route.continue(); }, { times: 1 });
    const firstSave = editing.waitForRequest('**/api/categories/reassign');
    await name.fill(`随笔 ${width}`);
    await firstSave;
    await name.fill(`新随笔 ${width}`);
    await button(dialog, '关闭').hover();
    await capture(editing, `review-${width}-${colorScheme}-category-saving`);
    if (width === 390) await button(dialog, '关闭').click();
    else await editing.keyboard.press('Escape');
    releaseSave();
    await dialog.waitFor({ state: 'hidden' });
    const current = JSON.parse(await readFile(join(directory, 'site.json'), 'utf8'));
    assert.equal(current.articleCategories.at(-1).label.zh, `新随笔 ${width}`);
    await editing.context().close();
  }

  await view(page, 'articles');
  const importDir = join(temp, 'Obsidian', 'Attachments');
  await mkdir(importDir, { recursive: true });
  await writeFile(join(temp, 'Obsidian', '散步.md'), `# 散步手记\n\n${table}\n\n![[Attachments/松枝.jpg]]\n\n![[缺失.png]]`);
  await mkdir(join(temp, 'Obsidian', 'notes'));
  await writeFile(join(temp, 'Obsidian', 'notes', '篝火.md'), `---\ncategory: ${store.site().articleCategories[0].id}\n---\n\n# 篝火片段\n\n[回放](../Attachments/campfire.mp4)`);
  await writeFile(join(importDir, '松枝.jpg'), picture);
  await cp(join(examples, 'assets', 'campfire.mp4'), join(importDir, 'campfire.mp4'));
  const imported = await page.request.put(`${address}/api/settings/obsidian`, { headers: sameOrigin, data: { obsidianDirectory: join(temp, 'Obsidian') } });
  assert(imported.ok(), await imported.text());
  await page.reload();
  image = await uploadEvent(page, picture, '松枝.jpg');
  await button(page, '导入').click();
  const vault = page.getByRole('dialog', { name: '导入文章' });
  await vault.getByRole('checkbox', { name: '散步.md', exact: true }).check();
  await vault.getByRole('checkbox', { name: '选择文件夹 notes', exact: true }).check();
  await button(vault, '下一步').click();
  const importing = page.getByRole('dialog', { name: '导入清单' });
  await importing.getByText(/缺失.png · 缺少图片/).waitFor();
  const walkRow = importing.locator('.import-row').filter({ has: page.getByRole('checkbox', { name: '散步手记', exact: true }) });
  const clipRow = importing.locator('.import-row').filter({ has: page.getByRole('checkbox', { name: '篝火片段', exact: true }) });
  assert.equal(await field(importing, '为未分类稿件指定分类').count(), 0);
  assert.equal(await field(walkRow, '分类').inputValue(), store.site().articleCategories[0].id);
  assert.equal(await field(importing, '导入为草稿').isChecked(), false);
  if (ffmpeg) {
    await clipRow.getByText('含 1 段视频').waitFor();
    assert.equal(await clipRow.locator('details').getAttribute('open'), null);
  } else {
    await clipRow.getByText(/需要安装 FFmpeg/).waitFor();
    await field(clipRow, '篝火片段').uncheck();
  }
  await capture(page, '1440-import-dialog');
  await importing.getByRole('checkbox', { name: '散步手记', exact: true }).check();
  const importedCount = ffmpeg ? 2 : 1;
  await button(importing, `导入 ${importedCount} 篇`).click();
  await page.getByText(`已导入 ${importedCount} 篇`, { exact: true }).waitFor();
  assert.equal(await page.getByRole('button', { name: '本次导入' }).count(), 0);
  if (ffmpeg) assert.match(store.list('articles').find(item => item.data.title.zh === '篝火片段')!.body!.zh!, /\.\.\/\.\.\/assets\/[^ )]+\.mp4/);
  await page.locator('.content-row').filter({ hasText: '散步手记' }).click();
  await field(page, '正文').locator('.milkdown-table-block table.children').waitFor();
  await field(page, '正文').locator('img[src^="/api/assets/media-"][alt=""]').waitFor();
  assert.equal(await field(page, '摘要').inputValue(), '');
  assert.equal(await field(page, '正文').locator('h1').count(), 0);
  const missing = field(page, '正文').getByText('缺少图片 · 缺失.png', { exact: true });
  await missing.scrollIntoViewIfNeeded();
  await capture(page, '1440-article-missing-image');
  const chooseReplacement = page.waitForEvent('filechooser');
  await button(field(page, '正文'), '选择图片').click();
  await (await chooseReplacement).setFiles({ name: '补图.jpg', mimeType: 'image/jpeg', buffer: picture });
  await missing.waitFor({ state: 'hidden' });
  assert.equal(await field(page, '正文').locator('img[src^="/api/assets/media-"]').count(), 2);
  await button(page, '文章').click();
  await page.locator('.content-row').filter({ hasText: '散步手记' }).hover();
  await button(page, '删除散步手记').click();
  await page.getByRole('dialog', { name: '删除「散步手记」？' }).waitFor();
  await capture(page, '1440-row-delete');
  await button(page.getByRole('dialog'), '删除').click();
  await page.locator('.content-row').filter({ hasText: '散步手记' }).waitFor({ state: 'hidden' });

  await view(page, 'games');
  await button(page, '修改游戏页标题').click();
  await field(page, '修改游戏页标题').fill('游戏档案');
  await field(page, '修改游戏页标题').press('Enter');
  await page.getByRole('heading', { name: '修改游戏页标题' }).getByText('游戏档案').waitFor();
  await button(page, '新增游戏').click();
  const game = page.getByRole('dialog', { name: '新增游戏' });
  await field(game, '名称').fill('星际拓荒测试');
  await field(game, '短评').fill('用烤棉花糖开启一晚。');
  await button(game, 'EN').click();
  await field(game, '名称').fill('Outer Wilds');
  await game.locator('.cover-frame').dispatchEvent('drop', { dataTransfer: image });
  await game.locator('.cover-frame img').waitFor();
  await game.locator('.cover-frame').hover();
  await capture(page, '1440-game-modal');
  const gameBox = (await game.boundingBox())!;
  assert(Math.abs(gameBox.x + gameBox.width / 2 - 720) < 2);
  await button(game, '取消').click();
  const unsavedGame = page.getByRole('dialog', { name: '游戏尚未保存' });
  await unsavedGame.waitFor();
  await capture(page, '1440-game-unsaved');
  await button(unsavedGame, '取消').click();
  await button(game, '保存').click();
  await game.waitFor({ state: 'hidden' });
  assert.equal(store.list('games').find(({ data }) => data.title.zh === '星际拓荒测试')?.data.status, 'published');
  const firstGame = await page.locator('.game-rows .content-row strong').first().innerText();
  const gameMove = put(page);
  await drag(page, page.locator('.game-rows .drag-handle'));
  await gameMove;
  await page.waitForFunction(title => document.querySelector('.game-rows .content-row strong')?.textContent !== title, firstGame);


  await cp(join(examples, 'assets/alley.jpg'), join(directory, 'assets/spare-photo.jpg'));
  await replaceFixture(join(directory, 'media/spare-photo.json'), JSON.stringify({ id: 'spare-photo', kind: 'image', file: 'spare-photo.jpg', width: 1200, height: 900 }));
  await view(page, 'gallery');
  await page.locator('.album-card').first().hover();
  await capture(page, '1440-gallery-hover');
  await button(page, '媒体库').click();
  await page.locator('.media-tile').first().waitFor();
  assert.deepEqual((await page.locator('.media-month h2').allTextContents()).slice(-2), ['2024 年 11 月', '2024 年 10 月']);
  await button(page.getByRole('group', { name: '筛选媒体' }), '视频').click();
  assert.equal(await button(page.locator('.media-grid'), '视频').count(), ffmpeg ? 2 : 1);
  const unused = page.getByRole('checkbox', { name: /^未使用 / });
  await unused.check();
  await page.getByText('没有匹配的媒体').waitFor();
  await button(page.getByRole('group', { name: '筛选媒体' }), '全部').click();
  await page.locator('.media-tile img[src*="spare-photo"]').waitFor();
  await capture(page, '1440-media-unused');
  const unusedPhotos = page.locator('.media-quick');
  await unusedPhotos.first().hover();
  await unusedPhotos.first().getByRole('checkbox').click();
  await unusedPhotos.last().hover();
  await unusedPhotos.last().getByRole('checkbox').click({ modifiers: ['Shift'] });
  assert.equal(await page.locator('.media-quick[data-selected]').count(), await unusedPhotos.count());
  await capture(page, '1440-media-shift');
  await page.getByRole('button', { name: /^从本机移除 \d+ 项$/ }).click();
  await capture(page, '1440-media-undo');
  await button(page, '撤销').click();
  await page.locator('.media-tile img[src*="spare-photo"]').waitFor();
  assert(store.get('media', 'spare-photo'));
  await unused.uncheck();
  await page.locator('.media-tile').first().hover();
  await capture(page, '1440-media-library');
  await button(page, '影集').click();
  const firstAlbum = await page.locator('.album-card strong').first().innerText();
  const albumMove = put(page);
  await drag(page, page.locator('.album-grid .drag-handle'));
  await albumMove;
  await page.waitForFunction(title => document.querySelector('.album-card strong')?.textContent !== title, firstAlbum);
  const albumDirectory = join(directory, 'gallery');
  const beforeAlbums = await readdir(albumDirectory);
  await button(page, '新增影集').click();
  const albumTitle = field(page, '影集标题');
  await albumTitle.waitFor();
  assert.equal(await field(page, '草稿').isChecked(), false);
  await assertBook(page, false);
  await capture(page, '1440-album-blank');
  await button(page, '相册').click();
  await button(page, '新增影集').waitFor();
  assert.deepEqual(await readdir(albumDirectory), beforeAlbums);
  await button(page, '新增影集').click();
  await field(page, '自定义链接').fill('Pine Road');
  await albumTitle.fill('松间旅途');
  const albumBody = field(page, '正文');
  const draftEditor = await albumBody.elementHandle();
  await albumTitle.press('Control+s');
  await page.waitForURL('**/#gallery/pine-road');
  assert.equal(await draftEditor!.evaluate(element => element.isConnected), true);
  await albumBody.fill('沿溪边走到松林。');
  await albumBody.press('Enter');
  const photos = await page.evaluateHandle(bytes => {
    const data = new DataTransfer();
    const photo = new Uint8Array(bytes);
    for (let index = 1; index <= 11; index++) data.items.add(new File([photo], `松林 ${index}.jpg`, { type: 'image/jpeg' }));
    return data;
  }, [...picture]);
  const dropParagraph = albumBody.locator('p').last();
  await dropParagraph.scrollIntoViewIfNeeded();
  const photoPosition = await dropParagraph.boundingBox();
  assert(photoPosition, '影集正文的落点段落应可见');
  await dropParagraph.dispatchEvent('drop', { dataTransfer: photos, clientX: photoPosition.x + 8, clientY: photoPosition.y + 8 });
  await albumBody.locator('img[src^="/api/assets/"][alt=""]').nth(10).waitFor();
  assert.equal(await albumBody.locator('img[src^="/api/assets/"]').count(), 11);
  await page.locator('.paper-media-link').getByText('照片 1', { exact: true }).waitFor();
  await albumBody.press('Control+End');
  const albumFiles = page.waitForEvent('filechooser');
  await button(page, '批量添加照片').click();
  const albumChooser = await albumFiles;
  assert.equal(albumChooser.isMultiple(), true);
  await albumChooser.setFiles({ name: '松林补图.jpg', mimeType: 'image/jpeg', buffer: picture });
  await albumBody.locator('img[src^="/api/assets/"][alt=""]').nth(11).waitFor();
  await button(page.getByRole('toolbar', { name: '正文格式' }), '从媒体库选择').click();
  await button(picker, '视频').filter({ has: page.locator('img[src="/api/media/outer-wilds/file"]') }).click();
  await button(picker, '图片').first().click();
  await capture(page, '1440-album-picker');
  await button(picker, '插入 2 项').click();
  await albumBody.locator('img[src*="campfire"]').waitFor();
  const videoCover = page.getByRole('button', { name: /^设为封面：视频/ });
  await videoCover.click();
  assert.equal(await videoCover.getAttribute('aria-pressed'), 'true');
  await page.locator('.paper-media-link').filter({ hasText: /^视频/ }).click();
  await albumBody.locator('img[src*="campfire"]').waitFor({ state: 'visible' });
  await capture(page, '1440-album-media-position');
  await page.evaluate(() => window.scrollTo(0, 0));
  await button(page, '对照').click();
  await assertBook(page, true);
  await capture(page, '1440-album-compare');
  await field(page, 'English body').fill('A walk through the pines.');
  await field(page, 'Album title').fill('Pine Road');
  const albumPopup = page.waitForEvent('popup');
  await button(page, '预览').click();
  const albumPreview = await albumPopup;
  await albumPreview.getByRole('heading', { name: 'Pine Road' }).waitFor({ timeout: 40_000 });
  assert.equal(new URL(albumPreview.url()).pathname, '/en/gallery/pine-road/');
  await albumPreview.locator('#langToggle').click();
  const firstPhoto = albumPreview.locator('.photo-essay-prose figure:not(.clip-card)').first();
  await firstPhoto.locator('img[alt=""]').waitFor();
  assert.equal(await firstPhoto.locator('figcaption').count(), 0);
  await firstPhoto.getByRole('link', { name: '查看照片' }).waitFor();
  await capture(albumPreview, '1440-photo-essay-uncaptioned');
  await firstPhoto.locator('[data-lightbox]').click();
  await albumPreview.locator('.darkroom:not([aria-busy])').waitFor();
  assert.equal(await albumPreview.locator('.lightbox-colophon-left').isVisible(), false);
  assert.equal(await albumPreview.locator('.pswp__button--arrow--prev').isVisible(), false);
  await capture(albumPreview, '1440-darkroom-uncaptioned');
  await albumPreview.close();
  const album = parseMarkdownFile(await readFile(join(albumDirectory, 'pine-road', 'index.md'), 'utf8'));
  assert.equal(album.fields.status, 'published');
  assert.equal(album.fields.cover, '../../assets/campfire.mp4');
  assert(!Object.hasOwn(album.fields, 'items'));
  assert.match(album.body, /campfire\.mp4/);
  assert.match(await readFile(join(albumDirectory, 'pine-road', 'index.en.md'), 'utf8'), /walk through the pines/);
  await button(page, '停止预览').click();

  await view(page, 'home');
  await canvas(page).locator('#langToggle').click({ timeout: 30_000 });
  const englishGreeting = canvas(page).getByRole('textbox', { name: 'Greeting' });
  await englishGreeting.waitFor({ timeout: 30_000 });
  let save = saveHome(page);
  await englishGreeting.fill('Hello from Studio');
  await save;
  await capture(page, '1440-home-inline-en');
  await canvas(page).locator('#langToggle').click();
  await canvas(page).getByRole('textbox', { name: '首屏问候' }).waitFor();
  await homePanel(page, '首页近况');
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
  await capture(page, '1440-home-undo');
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

  const whisperCount = await field(page, '耳语').count();
  await button(page, '新增耳语').click();
  await page.waitForTimeout(850);
  assert.equal(await field(page, '耳语').count(), whisperCount + 1);
  save = saveHome(page);
  await field(page, '耳语').nth(whisperCount).fill('新耳语');
  await save;
  assert.deepEqual(store.site().whispers, [...linksBefore.whispers, { zh: '新耳语' }]);
  const previousHero = store.get('site', 'index')!;
  store.save('site', 'index', { data: { ...previousHero.data, hero: { ...previousHero.data.hero, light: { ...previousHero.data.hero!.light!, alt: { zh: '旧图描述', en: 'Previous image' }, x: 20, y: 80 } } } });
  await view(page, 'home');
  await homePanel(page, '主图');
  const hero = page.locator('.hero-fields .cover-frame').first();
  const savedHero = saveHome(page);
  await hero.dispatchEvent('drop', { dataTransfer: image });
  await hero.locator('img[src^="/api/media/media-"]').waitFor();
  await hero.hover();
  await savedHero;
  const newHero = store.get('site', 'index')?.data.hero?.light;
  assert(newHero);
  assert.notEqual(newHero.mediaId, previousHero.data.hero?.light?.mediaId);
  assert.equal(newHero.alt, undefined);
  assert.deepEqual([newHero.x, newHero.y], [50, 50]);
  await capture(page, '1440-home');
  await homePanel(page, '首页组合');
  await page.getByRole('heading', { name: '首页区块标题' }).scrollIntoViewIfNeeded();
  await capture(page, '1440-home-section-titles');
  await homePanel(page, '联系与外链');
  await page.getByRole('heading', { name: '社交外链' }).scrollIntoViewIfNeeded();
  await capture(page, '1440-home-links');
  const beforeExternalFooter = store.site();
  const footer = field(page, '页脚链接').first();
  const externallyEditedUrl = 'https://example.test/external-footer';
  const [firstFooter, ...otherFooters] = beforeExternalFooter.footer;
  const externalFooter = [{ ...firstFooter, url: externallyEditedUrl }, ...otherFooters];
  store.save('site', 'index', { data: { ...beforeExternalFooter, footer: externalFooter } });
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
  await capture(page, '1440-settings-paths');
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
  store.save('site', 'index', { data: { ...siteAfterSettings, sections: {
    ...siteAfterSettings.sections, writing: { ...writingSection, label: { en: englishLabel } },
  } } });

  await view(page, 'notes');
  const noteRow = page.locator('.row-with-delete').filter({ hasText: note.text.zh });
  const deleteNote = () => button(noteRow, `删除${note.text.zh}`).click();
  const noteDeletions: string[] = [];
  page.on('request', request => { if (request.method() === 'DELETE' && request.url().includes('/api/entities/notes/')) noteDeletions.push(request.url()); });
  await deleteNote();
  await noteRow.waitFor({ state: 'hidden' });
  await button(page, '撤销').hover();
  await capture(page, '1440-note-undo');
  await button(page, '撤销').click();
  await noteRow.waitFor();
  assert.equal(noteDeletions.length, 0);
  const deletedNote = page.waitForResponse(response => response.request().method() === 'DELETE' && response.url().endsWith('/api/entities/notes/2026-12-08'));
  await deleteNote();
  await button(page, '关闭撤销提示').click();
  assert((await deletedNote).ok());
  assert.equal(noteDeletions.length, 1);
  const importedNote = page.locator('.row-with-delete').filter({ hasText: '用于导入的散步记录。' });
  async function importNote() {
    await button(page, '从 Moerise 导入').click();
    await field(page, '用于导入的散步记录。').check();
    await button(page, '导入选中条目（1）').click();
    await page.getByText('已导入 1 条动态', { exact: true }).waitFor();
    await importedNote.waitFor();
  }
  await importNote();
  const deleteImported = page.waitForResponse(response => response.request().method() === 'DELETE' && response.ok());
  await button(importedNote, '删除用于导入的散步记录。').click();
  await button(page, '关闭撤销提示').click();
  await deleteImported;
  await importNote();
  await field(page, '动态内容').fill('把今天的星光收好。');
  const noteFiles = page.waitForEvent('filechooser');
  await button(page, '配图').click();
  await (await noteFiles).setFiles({ name: '星光.jpg', mimeType: 'image/jpeg', buffer: picture });
  await field(page, '配图说明').waitFor();
  assert.equal(await page.getByRole('dialog', { name: '从媒体库选择' }).count(), 0);
  await button(page, 'EN').click();
  await button(page, 'AI 译自中文').click();
  await page.waitForFunction(() => document.querySelector<HTMLTextAreaElement>('textarea[aria-label="动态内容"]')?.value.startsWith('English draft'));
  await capture(page, '1440-notes-composer');
  const noteDate = page.getByRole('button', { name: /^日期 \d/ });
  await noteDate.click();
  const noteCalendar = page.getByRole('dialog', { name: '日期' });
  await noteCalendar.locator('[aria-current="date"][aria-pressed="true"]').waitFor();
  await button(noteCalendar, '下个月').click();
  assert.equal(await noteCalendar.locator('[aria-pressed="true"]').count(), 0);
  await button(noteCalendar, '上个月').click();
  await noteCalendar.locator('[aria-current="date"]').waitFor();
  await capture(page, '1440-notes-date');
  await button(noteCalendar, '选择年份').click();
  await button(noteCalendar, '2024').click();
  await button(noteCalendar, '2 月').click();
  await button(noteCalendar, '2024-02-29').click();
  await noteCalendar.waitFor({ state: 'hidden' });
  assert.match(await noteDate.innerText(), /2024-02-29/);
  await noteDate.click();
  await button(noteCalendar, '今天').click();
  await noteDate.click();
  await page.getByRole('heading', { name: '动态', exact: true }).click();
  await noteCalendar.waitFor({ state: 'hidden' });
  await noteDate.click();
  await button(noteCalendar, '选择年份').click();
  await button(noteCalendar, '2026').click();
  await button(noteCalendar, '12 月').click();
  await button(noteCalendar, '2026-12-09').click();
  const noteButtons = page.locator('.row-with-delete .row-delete');
  const notesBefore = await noteButtons.count();
  await noteButtons.first().click();
  await noteButtons.first().click();
  await page.getByText('已移除 2 项', { exact: true }).waitFor();
  await field(page, '动态内容').focus();
  await field(page, '动态内容').press('Control+Enter');
  await page.getByText('已保存', { exact: true }).waitFor();
  await button(page, '撤销').hover();
  await capture(page, '1440-review-undo-with-notice');
  await button(page, '撤销').click();
  await page.getByText(`${notesBefore + 1} 条`, { exact: true }).waitFor();
  assert.equal(noteDeletions.length, 2);
  assert.equal(await field(page, '动态内容').inputValue(), '');
  const savedNote = store.list('notes').find(({ data }) => data.text.zh === '把今天的星光收好。');
  assert.equal(savedNote?.data.status, 'published');
  const noteRows = page.locator('.content-rows .content-row');
  await noteRows.filter({ hasText: '把今天的星光收好。' }).click();
  const inlineNote = page.locator('.composer-inline');
  let releaseNoteImage!: () => void;
  const slowNoteImage = new Promise<void>(resolve => { releaseNoteImage = resolve; });
  await page.route('**/api/media/import', async route => { await slowNoteImage; await route.continue(); }, { times: 1 });
  const noteImageRequest = page.waitForRequest('**/api/media/import');
  const noteImageResponse = page.waitForResponse(response => response.url().endsWith('/api/media/import') && response.ok());
  const replacementPicture = await readFile(join(examples, 'assets', 'alley.jpg'));
  await inlineNote.dispatchEvent('drop', { dataTransfer: await uploadEvent(page, replacementPicture, '动态配图.jpg') });
  await noteImageRequest;
  await inlineNote.locator('.composer-image img[src^="blob:"]').waitFor();
  await noteRows.filter({ hasText: '用于导入的散步记录。' }).click();
  assert.equal(await field(inlineNote, '动态内容').inputValue(), '把今天的星光收好。');
  releaseNoteImage();
  const { imported: [{ entry: { data: noteImage } }] }: MediaImportResult = await (await noteImageResponse).json();
  await page.waitForFunction(() => document.querySelector<HTMLTextAreaElement>('.composer-inline textarea')?.value === '用于导入的散步记录。');
  assert.notEqual(noteImage.id, savedNote?.data.image?.mediaId);
  assert.equal(store.get('notes', savedNote!.key)?.data.image?.mediaId, noteImage.id);

  await view(page, 'projects');
  const projectsFile = join(directory, 'pages/projects');
  const originalProject = await readFile(join(projectsFile, 'index.md'), 'utf8');
  await field(page, '正文').getByRole('heading', { name: 'Cairn' }).waitFor();
  await capture(page, '1440-projects');
  await button(page, 'EN').click();
  await articleEnglish.press('Control+End');
  await articleEnglish.press('Enter');
  await page.keyboard.insertText('Notes on my tools');
  save = put(page);
  await articleEnglish.press('Control+s');
  await save;
  assert.match(await readFile(join(projectsFile, 'index.en.md'), 'utf8'), /Notes on my tools/);
  assert.equal(await readFile(join(projectsFile, 'index.md'), 'utf8'), originalProject);
  await page.locator('.save-state').waitFor({ state: 'hidden' });
  await view(page, 'about');
  await button(page, '对照').click();
  const english = field(page, 'English body');
  await english.getByRole('columnheader', { name: 'Area', exact: true }).waitFor();
  const emptyHeader = english.locator('table.children').last().locator('tr[data-is-header]');
  await emptyHeader.waitFor({ state: 'attached' });
  assert.equal(await emptyHeader.isVisible(), false);
  await english.focus();
  assert.equal(await emptyHeader.isVisible(), true);
  const translate = page.waitForRequest(request => request.url().endsWith('/api/translate'));
  let renderTranslation!: () => void;
  const pendingTranslation = new Promise<void>(resolve => { renderTranslation = resolve; });
  await page.route('**/api/translate', async route => {
    await pendingTranslation;
    await route.continue();
  }, { times: 1 });
  await button(page, 'AI 译自中文').click();
  assert.equal((await translate).postDataJSON(), aboutChinese);
  save = put(page);
  renderTranslation();
  await english.getByText(/English draft/).waitFor();
  await english.press('Control+s');
  await save;
  await capture(page, '1440-about-translated');
  save = put(page);
  await english.fill('English edited by hand.');
  await english.press('Control+s');
  await save;
  assert.equal((await readFile(join(aboutPath, 'index.en.md'), 'utf8')).trimEnd(), englishHeader + 'English edited by hand.');
  await page.reload();
  await button(page, 'EN').click();
  await english.waitFor();
  assert.equal(await english.innerText(), 'English edited by hand.');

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
  const readingTimeSaved = page.waitForResponse(response => response.url().endsWith('/api/settings/site') &&
    response.request().method() === 'PATCH' && response.ok() && response.request().postDataJSON().showReadTime === true);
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
  const restoredName = page.waitForResponse(response => response.url().endsWith('/api/settings/site') &&
    response.request().method() === 'PATCH' && response.ok() && response.request().postDataJSON().name === savedName);
  await siteName.fill(temporaryName);
  await restoredName;
  await page.unroute('**/api/settings/site');
  assert.equal(store.site().name, savedName);

  for (const [kind, key, title, category] of [['articles', 'article-draft', '未完成的文章', 'game'],
    ['gallery', 'album-draft', '未完成的影集', 'photo']] as const) {
    const media = `${key}-image`;
    const file = `${media}.jpg`;
    await writeFile(join(directory, 'assets', file), picture);
    store.save('media', media, { data: { id: media, kind: 'image', file, width: 1200, height: 1200 } });
    store.save(kind, key, { data: { id: key, slug: key, title: { zh: title }, category, date: '2026-12-11', status: 'draft' },
      body: { zh: `![照片](${bundleMediaPath(file)})` } });
  }
  await view(page, 'overview');
  await page.getByText('近 7 天 · 12 访客 · 27 浏览').waitFor();
  await page.getByText('近 7 天 · 12 访客 · 27 浏览').scrollIntoViewIfNeeded();
  await capture(page, '1440-overview-pulse');
  assert.equal(await page.getByRole('checkbox').count(), 0);
  const syncDialog = await publishDialog(page);
  assert.equal(await syncDialog.getByText(/未完成的文章|未完成的影集/).count(), 0);
  await capture(page, '1440-publish-dialog');
  await button(page, '确认发布').click();
  await page.locator('.toast').getByText('已发布', { exact: true }).waitFor();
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
    await view(wide, 'home');
    await canvas(wide).getByRole('textbox', { name: '首屏问候' }).waitFor({ timeout: 30_000 });
    await capture(wide, `1920-${colorScheme}-home-closed`);
    await homePanel(wide, '首页近况');
    await capture(wide, `1920-${colorScheme}-home`);
    await button(wide, '移除近况').first().click();
    await button(wide, '撤销').hover();
    await capture(wide, `1920-${colorScheme}-home-undo`);
    await button(wide, '撤销').click();
    await view(wide, 'notes');
    await field(wide, '动态内容').waitFor();
    await capture(wide, `1920-${colorScheme}-notes`);
    await wide.getByRole('button', { name: /^日期 \d/ }).click();
    await capture(wide, `1920-${colorScheme}-notes-date`);
    await wide.keyboard.press('Escape');
    await view(wide, 'games');
    await button(wide, '新增游戏').click();
    await capture(wide, `1920-${colorScheme}-game-modal`);
    await wide.keyboard.press('Escape');
    await view(wide, 'projects');
    await field(wide, '正文').getByRole('heading', { name: 'Cairn' }).waitFor();
    await capture(wide, `1920-${colorScheme}-projects`);
    await view(wide, 'gallery');
    await wide.locator('.album-card').first().waitFor();
    await capture(wide, `1920-${colorScheme}-gallery`);
    await wide.locator('.album-card').filter({ hasText: '星际拓荒' }).click();
    await field(wide, '影集标题').waitFor();
    await capture(wide, `1920-${colorScheme}-album-properties`);
    const albumSummary = field(wide, '影集摘要');
    await albumSummary.fill('第一行摘要\n第二行摘要\n第三行摘要');
    await albumSummary.scrollIntoViewIfNeeded();
    await capture(wide, `1920-${colorScheme}-album-autogrow`);
    await button(wide, '对照').click();
    await assertBook(wide, true);
    await capture(wide, `1920-${colorScheme}-album-compare`);
    await button(wide, '相册').click();
    await button(wide, '媒体库').click();
    await wide.locator('.media-tile').first().hover();
    await capture(wide, `1920-${colorScheme}-media-library`);
    await view(wide, 'articles');
    await field(wide, '搜索文章').fill('quiet web');
    await capture(wide, `1920-${colorScheme}-article-search`);
    await view(wide, 'about');
    await button(wide, 'EN').click();
    await field(wide, 'English body').waitFor();
    await capture(wide, `1920-${colorScheme}-about`);
    await view(wide, 'settings');
    await field(wide, '文章显示名').waitFor();
    await field(wide, 'Umami 访问令牌').scrollIntoViewIfNeeded();
    await capture(wide, `1920-${colorScheme}-settings-integrations`);
    await wide.context().close();
  }

  const mobile = await open({ viewport: { width: 390, height: 844 }, colorScheme: 'light', isMobile: true, hasTouch: true, deviceScaleFactor: 1 });
  const projectEnglish = join(projectsFile, 'index.en.md');
  await replaceFixture(projectEnglish, `${await readFile(projectEnglish, 'utf8')}\n\nTool notes.\n`);
  await view(mobile, 'overview');
  await mobile.locator('.overview-counts').waitFor();
  assert.equal(await mobile.getByRole('checkbox').count(), 0);
  await capture(mobile, '390-overview');
  const mobilePublication = await publishDialog(mobile);
  await mobilePublication.getByText(/项目页/).waitFor();
  await capture(mobile, '390-overview-publish');
  await button(mobilePublication, '关闭').click();
  await button(mobile, '打开导航').click();
  assert.deepEqual(await mobile.getByRole('dialog').getByRole('navigation').getByRole('link').allTextContents(), navigation);
  await mobile.getByRole('dialog').getByRole('link', { name: '文章', exact: true }).click();
  await field(mobile, '搜索文章').fill('安静');
  await mobile.locator('.content-row').filter({ hasText: '在安静的网页里慢慢阅读' }).waitFor();
  await capture(mobile, '390-article-search');
  await button(mobile, '清空搜索').click();
  await mobile.locator('.content-row').filter({ hasText: '在安静的网页里慢慢阅读' }).click();
  await field(mobile, '正文').waitFor();
  await assertCentered(mobile);
  assert.equal(await button(mobile, '属性').getAttribute('aria-expanded'), 'false');
  await capture(mobile, '390-article');
  await button(mobile, '属性').click();
  await mobile.getByRole('dialog', { name: '文章属性' }).waitFor();
  await capture(mobile, '390-properties');
  await mobile.keyboard.press('Escape');
  await button(mobile, '对照').click();
  await field(mobile, 'English body').waitFor();
  await assertBook(mobile, true);
  await capture(mobile, '390-article-compare');
  await button(mobile, '文章').click();
  await button(mobile, '写新文章').click();
  const mobileBody = field(mobile, '正文');
  await mobileBody.focus();
  await capture(mobile, '390-article-blank');
  await button(mobile, '属性').click();
  assert.equal(await field(mobile.getByRole('dialog', { name: '文章属性' }), '草稿').isChecked(), false);
  await mobile.keyboard.press('Escape');
  await mobileBody.focus();
  await mobile.keyboard.type('/');
  await mobile.locator('.milkdown-slash-menu[data-show="true"]').waitFor();
  await capture(mobile, '390-editor-slash-menu');
  await mobile.keyboard.press('Escape');
  await mobile.keyboard.press('Backspace');

  await view(mobile, 'games');
  await button(mobile, '新增游戏').click();
  await capture(mobile, '390-game-modal');
  await mobile.keyboard.press('Escape');
  await view(mobile, 'notes');
  await field(mobile, '动态内容').waitFor();
  await capture(mobile, '390-notes');
  await mobile.getByRole('button', { name: /^日期 \d/ }).tap();
  const mobileCalendar = mobile.getByRole('dialog', { name: '日期' });
  await mobileCalendar.waitFor();
  const calendarRect = (await mobileCalendar.boundingBox())!;
  assert(calendarRect.x >= 0 && calendarRect.x + calendarRect.width <= 390 && calendarRect.y >= 0 && calendarRect.y + calendarRect.height <= 844);
  await capture(mobile, '390-notes-date');
  await mobile.keyboard.press('Escape');
  const mobileNotes = store.list('notes');
  const expiringNote = mobileNotes.find(({ data }) => data.text.zh === '用于导入的散步记录。')!;
  const leavingNote = mobileNotes.find(({ data }) => data.text.zh === '把今天的星光收好。')!;
  const reloadingNote = store.get('notes', '2026-11-29')!;
  const waitForNoteDeletion = (key: string) => mobile.waitForResponse(response => response.request().method() === 'DELETE' &&
    new URL(response.url()).pathname === `/api/entities/notes/${encodeURIComponent(key)}`);
  const removedNote = waitForNoteDeletion(expiringNote.key);
  await button(mobile, `删除${expiringNote.data.text.zh}`).click();
  await capture(mobile, '390-note-undo');
  assert((await removedNote).ok());
  const noteOnLeave = waitForNoteDeletion(leavingNote.key);
  await button(mobile, `删除${leavingNote.data.text.zh}`).click();
  await button(mobile, '打开导航').click();
  await mobile.getByRole('dialog').getByRole('link', { name: '网站设计', exact: true }).click();
  assert((await noteOnLeave).ok());
  await mobile.getByRole('group', { name: '设计分区', exact: true }).waitFor();
  await view(mobile, 'notes');
  const notesBeforeReload = await readdir(join(directory, 'notes'));
  assert.equal(notesBeforeReload.length, mobileNotes.length - 2);
  await button(mobile, `删除${reloadingNote.data.text.zh}`).click();
  await mobile.getByText('已移除动态', { exact: true }).waitFor();
  await mobile.reload();
  await mobile.getByText(`${notesBeforeReload.length - 1} 条`, { exact: true }).waitFor();
  assert.equal((await readdir(join(directory, 'notes'))).length, notesBeforeReload.length - 1);
  await view(mobile, 'home');
  await canvas(mobile).getByRole('textbox', { name: '首屏问候' }).waitFor({ timeout: 30_000 });
  await capture(mobile, '390-home-closed');
  await homePanel(mobile, '首页近况');
  await capture(mobile, '390-home');
  await field(mobile, '链接到').first().click();
  await capture(mobile, '390-home-target-picker');
  await mobile.keyboard.press('Escape');
  await view(mobile, 'settings');
  await field(mobile, '文章显示名').waitFor();
  await capture(mobile, '390-settings');
  await view(mobile, 'gallery');
  await mobile.locator('.album-card').first().waitFor();
  await capture(mobile, '390-gallery');
  await mobile.locator('.album-card').filter({ hasText: '星际拓荒' }).click();
  await field(mobile, '影集标题').waitFor();
  await capture(mobile, '390-album-properties-closed');
  await button(mobile, '属性').click();
  await capture(mobile, '390-album-properties');
  await button(mobile, '关闭').click();
  await button(mobile, '相册').click();
  await button(mobile, '媒体库').click();
  await mobile.locator('.media-month h2').first().waitFor();
  await capture(mobile, '390-media-library');
  await view(mobile, 'projects');
  await field(mobile, '正文').getByRole('heading', { name: 'Cairn' }).waitFor();
  await capture(mobile, '390-projects');
  await field(mobile, '正文').press('Control+End');
  const savedProject = put(mobile);
  await field(mobile, '正文').press('Enter');
  await mobile.keyboard.insertText('项目记录。');
  await field(mobile, '正文').press('Control+s');
  await savedProject;
  await view(mobile, 'overview');
  const projectPublication = await publishDialog(mobile);
  await projectPublication.getByText('项目页', { exact: true }).waitFor();
  await capture(mobile, '390-project-publish');
  await button(projectPublication, '关闭').click();
  await view(mobile, 'home');
  const greeting = canvas(mobile).getByRole('textbox', { name: '首屏问候' });
  await greeting.waitFor({ timeout: 30_000 });
  const savedGreeting = saveHome(mobile);
  await greeting.fill('欢迎回来');
  await savedGreeting;
  await capture(mobile, '390-home-pending');
  await mobile.reload();
  assert.equal(await greeting.inputValue({ timeout: 30_000 }), '欢迎回来');

  await mobile.context().close();
  const closed = await open({ viewport: { width: 1440, height: 900 } });
  await view(closed, 'articles');
  await button(closed, '写新文章').click();
  await closed.route('**/api/entities/articles/article-*', route => route.request().method() === 'PUT' ? undefined : route.continue());
  await field(closed, '文章标题').fill('关闭时尚未落盘的草稿');
  const unsavedKey = new URL(closed.url()).hash.split('/').at(-1)!;
  assert(!(await folders()).includes(unsavedKey));
  const context = closed.context();
  const closeWarning = closed.waitForEvent('dialog');
  const closedPage = closed.waitForEvent('close');
  await closed.close({ runBeforeUnload: true });
  const warning = await closeWarning;
  assert.equal(warning.type(), 'beforeunload');
  await warning.accept();
  await closedPage;
  const reopened = await context.newPage();
  await view(reopened, 'articles');
  await button(reopened, '写新文章').waitFor();
  assert.equal(await reopened.locator('.content-row').filter({ hasText: '关闭时尚未落盘的草稿' }).count(), 0);
  assert(!(await folders()).includes(unsavedKey));
  await context.close();

  const finalSite = store.site();
  store.save('site', 'index', { data: { ...finalSite, hero: { ...finalSite.hero,
    dark: { mediaId: 'observatory', x: 37, y: 65, alt: { zh: '夜空', en: 'Night sky' } } } } });
  const finalArticle = store.get('articles', 'quiet-web-reading')!;
  await replaceFixture(article, writeBundleFile(finalArticle.data, 'zh', `${finalArticle.body?.zh ?? ''}\n\n最后一段只准备中文。`, await readFile(article, 'utf8')));
  store.save('site', 'index', { data: { ...store.site(), bilingual: true } });
  for (const [width, height] of [[2560, 1440], [1920, 1080], [1440, 900], [390, 844]]) {
    for (const colorScheme of ['light', 'dark'] as const) {
      const shot = await open({ viewport: { width, height }, colorScheme });
      const tag = `${width}-${colorScheme}-stage-c`;
      await view(shot, 'overview');
      await button(shot, '发布').waitFor();
      await capture(shot, `${tag}-overview`);
      const dialog = await publishDialog(shot);
      await button(dialog, '更改发布目标').hover();
      await capture(shot, `${tag}-publish`);
      await button(shot, '关闭').click();
      await view(shot, 'home');
      const inline = canvas(shot).getByRole('textbox', { name: '站点简介' });
      await inline.waitFor({ timeout: 30_000 });
      await inline.focus();
      await capture(shot, `${tag}-home-inline`);
      if (width === 1440) {
        const frameWidth = (await shot.locator('.canvas-viewport').boundingBox())!.width;
        assert(frameWidth > 860, `1440 宽屏桌面画布不应被挤破 860 断点，实际 ${frameWidth}`);
      }
      await homePanel(shot, '主图');
      const hero = shot.locator('.hero-fields').last();
      await hero.scrollIntoViewIfNeeded();
      await capture(shot, `${tag}-hero`);
      if (width === 390) {
        await homePanel(shot, '首页近况');
        await button(shot, '新增一条').click();
        const row = shot.locator('.now-edit-row').last();
        const invalid = shot.getByText('请填写近况正文，或移除这条近况。');
        assert.equal(await invalid.count(), 0);
        const link = field(row, '链接到');
        await link.selectOption({ index: 1 });
        await invalid.scrollIntoViewIfNeeded();
        await capture(shot, `${tag}-unsaved-now`);
        await button(row, '移除近况').click();
        await invalid.waitFor({ state: 'hidden' });
      }
      await homePanel(shot, '外观');
      await shot.getByRole('group', { name: '配色模式' }).getByRole('button', { name: colorScheme === 'dark' ? '深色' : '浅色' }).click();
      await shot.getByText('展开颜色明细', { exact: true }).click();
      await capture(shot, `${tag}-appearance`);
      await view(shot, 'settings');
      await shot.locator('.nav-setting').first().getByRole('button', { name: '停止公开' }).click();
      const stop = shot.getByRole('dialog', { name: '停止公开文章' });
      await button(stop, '停止公开').hover();
      await capture(shot, `${tag}-visibility`);
      await button(stop, '取消').click();
      await field(shot, '翻译密钥').fill('unapplied-visual-fixture');
      await shot.evaluate(() => { location.hash = 'home'; });
      const leave = shot.getByRole('dialog', { name: '服务设置尚未应用' });
      await button(leave, '放弃并离开').hover();
      await capture(shot, `${tag}-unapplied-services`);
      await button(leave, '留在设置').click();
      await shot.waitForURL('**/#settings');
      assert.equal(await field(shot, '翻译密钥').inputValue(), 'unapplied-visual-fixture');
      await field(shot, '翻译密钥').fill('');
      await shot.context().close();
    }
  }

  const summaryView = await open({ viewport: { width: 1440, height: 900 }, colorScheme: 'dark' });
  await view(summaryView, 'articles/quiet-web-reading');
  const articleProperties = button(summaryView, '属性');
  if (await articleProperties.getAttribute('aria-expanded') === 'false') await articleProperties.click();
  const articleSummary = field(summaryView, '摘要');
  const summarySaved = put(summaryView);
  await articleSummary.fill('第一行摘要\n第二行摘要\n第三行摘要');
  await articleSummary.scrollIntoViewIfNeeded();
  await summarySaved;
  await capture(summaryView, '1440-dark-article-autogrow');
  await summaryView.context().close();

  const stageEHeaders = { ...sameOrigin, 'Content-Type': 'application/json' };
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
    const preferences = prefPage.getByRole('textbox', { name: '偏好原文 (.cairn/preferences.md)' });
    await preferences.waitFor({ state: 'hidden' });
    await button(preferenceSection, '展开').click();
    await preferences.waitFor();
    assert.deepEqual(await preferences.evaluate(element => {
      const style = getComputedStyle(element);
      return [style.borderTopWidth, style.borderRightWidth, style.borderBottomWidth, style.borderLeftWidth];
    }), ['1px', '1px', '1px', '1px']);
    await preferences.scrollIntoViewIfNeeded();
    await capture(prefPage, `stage-e-${label}-settings-preferences`);
    await prefPage.context().close();
  }

  const previewStart = await fetch(`${address}/api/preview`, {
    method: 'POST', headers: stageEHeaders, body: JSON.stringify({}),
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
      await pv.locator('#cairnPick').click();
      await pv.locator('.hero-greeting').click();
      await pv.locator('#cairnShare').waitFor();
      await capture(pv, `stage-e-${label}-preview-picking`);
      await pv.locator('#cairnShare').click();
      await pv.locator('#cairnShare').waitFor({ state: 'hidden' });
      const shareFeedback = pv.locator('#cairnShareFeedback');
      await shareFeedback.waitFor();
      assert.equal(await pv.locator('#cairnPick').getAttribute('aria-pressed'), 'false');
      await capture(pv, `stage-e-${label}-preview-shared`);
      await shareFeedback.waitFor({ state: 'hidden' });
      await pv.reload();
      await pv.locator('#cairnPick').waitFor();
      await shareFeedback.waitFor({ state: 'hidden' });
      if (label === '1440-light') {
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
          const delivered = pv.waitForResponse(response => response.url().endsWith('/__cairn_selection') && !!response.request().postDataJSON()?.target);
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
        await capture(pv, 'stage-e-1440-light-preview-en');
      }
    } else {
      await capture(pv, `stage-e-${label}-preview-selection`);
    }
    await pv.context().close();
  }
  await fetch(`${address}/api/preview`, { method: 'DELETE', headers: stageEHeaders, body: JSON.stringify({}) });

  const switchCheck = await open({ viewport: { width: 1440, height: 900 }, colorScheme: 'light' });
  await switchCheck.goto(`${address}/?siteRoute=writing%2Fforest-notes&locale=en`);
  await switchCheck.getByRole('textbox', { name: 'Article title' }).waitFor({ timeout: 20_000 });
  await switchCheck.goto(`${address}/?siteRoute=&locale=zh`);
  await canvas(switchCheck).getByRole('textbox', { name: '首屏问候' }).waitFor({ timeout: 20_000 });
  const canvasUrl = await switchCheck.locator('iframe[title="网站编辑预览"]').getAttribute('src');
  await switchCheck.context().close();

  const firstNote = store.save('notes', 'dsh-switch-first', { data: {
    id: 'dsh-switch-first', date: '2026-12-14', text: { zh: '从预览点选的动态。' }, status: 'published',
  } });
  const secondNote = store.save('notes', 'dsh-switch-second', { data: {
    id: 'dsh-switch-second', date: '2026-12-15', text: { zh: '切回工作台前正在编辑的动态。' }, status: 'published',
  } });
  const embedded = await open({ viewport: { width: 1440, height: 900 }, colorScheme: 'light' });
  await embedded.route('**/dsh-fixture', route => route.fulfill({ contentType: 'text/html',
    body: '<iframe src="/?siteRoute=&locale=zh" style="width:100%;height:95vh;border:0"></iframe>' }));
  await embedded.goto(`${address}/dsh-fixture`);
  const studioFrame = embedded.frameLocator('iframe');
  await studioFrame.frameLocator('iframe[title="网站编辑预览"]').getByRole('textbox', { name: '首屏问候' }).waitFor();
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
  const pickNote = () => embedded.evaluate(id => document.querySelector('iframe')!.contentWindow!.postMessage({
    type: 'cairn:studio-navigate', hash: `#notes/${id}`, route: '/notes/', locale: 'zh', selection: { kind: 'notes', id },
  }, location.origin), firstNote.key);
  await pickNote();
  const editor = studioFrame.locator('.composer-inline').getByRole('textbox', { name: '动态内容' });
  await editor.waitFor();
  await studioFrame.locator('.content-rows .content-row').filter({ hasText: secondNote.data.text.zh }).click();
  const studio = await (await embedded.locator('iframe').elementHandle())!.contentFrame();
  await studio!.waitForFunction(text => document.querySelector<HTMLTextAreaElement>('.composer-inline textarea')?.value === text, secondNote.data.text.zh);
  await editor.fill('切回工作台前的最后一笔。');
  await pickNote();
  await studio!.waitForFunction(text => document.querySelector<HTMLTextAreaElement>('.composer-inline textarea')?.value === text, firstNote.data.text.zh);
  assert.equal(store.get('notes', secondNote.key)?.data.text.zh, '切回工作台前的最后一笔。');
  await embedded.context().close();

  const stream = await fetch(new URL('/__cairn_events', canvasUrl!), { signal: AbortSignal.timeout(5000) });
  const events = stream.body!.getReader();
  assert.match(new TextDecoder().decode((await events.read()).value), /: cairn/);
  events.releaseLock();
  await Promise.all([app.close(), stream.body!.pipeTo(new WritableStream())]);
  app = undefined;

  const envFile = join(temp, 'studio.env');
  exampleApp = await createApp({ directory: exampleContentDirectory, envFile, clientDirectory: join(repositoryRoot, 'studio/dist/client'), ffmpeg: false });
  address = await exampleApp.listen({ host: '127.0.0.1', port: 0 });
  for (const colorScheme of ['light', 'dark'] as const) {
    const intro = await open({ viewport: { width: 1920, height: 1080 }, colorScheme });
    await view(intro, 'overview');
    const create = button(intro, '选择内容文件夹');
    await create.hover();
    await capture(intro, `1920-${colorScheme}-workspace-intro`);
    await create.click();
    await intro.getByRole('dialog', { name: '开始建你的个人站' }).waitFor();
    await capture(intro, `1920-${colorScheme}-workspace-path`);
    await button(intro, '取消').click();
    await button(intro, '关闭开站提示').click();
    await create.waitFor({ state: 'hidden' });
    await intro.context().close();
  }

  const setup = await open({ viewport: { width: 390, height: 844 }, colorScheme: 'light', isMobile: true, hasTouch: true, deviceScaleFactor: 1 });
  const stale = await open({ viewport: { width: 1920, height: 1080 }, colorScheme: 'dark' });
  await view(stale, 'notes');
  await field(stale, '动态内容').fill('旧标签页的动态');
  const newDirectory = join(temp, '自己的 内容站');
  await view(setup, 'overview');
  await button(setup, '打开导航').click();
  const oldPreviewOpened = setup.waitForEvent('popup');
  await button(setup, '本地预览').click();
  const oldPreview = await oldPreviewOpened;
  await oldPreview.getByRole('heading', { name: /欢迎来到 Cairn/ }).waitFor({ timeout: 40_000 });
  const oldPreviewUrl = oldPreview.url();
  await oldPreview.close();
  await setup.keyboard.press('Escape');
  await capture(setup, '390-workspace-intro');
  await button(setup, '选择内容文件夹').click();
  await field(setup, '本地路径').fill(newDirectory);
  await capture(setup, '390-workspace-path');
  await button(setup, '下一步').click();
  await field(setup, '站点名称').fill('松间手记');
  await field(setup, '自定义域名（选填）').fill('https://pine.example');
  await field(setup, '启用英文版').uncheck();
  await capture(setup, '390-workspace-details');
  await button(setup, '保存并切换').click();
  await setup.getByRole('dialog').waitFor({ state: 'hidden' });
  await setup.locator('.mobile-bar').getByText('松间手记', { exact: true }).waitFor();
  await view(setup, 'gallery');
  await button(setup, '媒体库').click();
  await setup.getByText('没有匹配的媒体').waitFor();
  assert.equal(await setup.getByRole('group', { name: '筛选媒体' }).count(), 0);
  assert.equal(await setup.getByRole('checkbox', { name: /^未使用 / }).count(), 0);
  await assert.rejects(() => fetch(oldPreviewUrl));
  await view(setup, 'home');
  await canvas(setup).getByRole('textbox', { name: '首屏问候' }).waitFor({ timeout: 30_000 });
  await capture(setup, '390-light-home-empty');
  assert((await readFile(envFile, 'utf8')).includes(newDirectory));
  const oldWrite = stale.waitForResponse(response => response.request().method() === 'PUT' && response.status() === 412);
  await button(stale, '保存').click();
  await oldWrite;
  await stale.getByRole('alert').getByText('内容目录已切换，请刷新工作台。').waitFor();
  await capture(stale, '1920-dark-review-stale-workspace');
  assert.equal(await field(stale, '动态内容').inputValue(), '旧标签页的动态');
  assert.deepEqual(await readdir(join(newDirectory, 'notes')), []);
  await stale.context().close();
  new ContentStore(newDirectory).save('notes', 'first-note', { data: {
    id: 'first-note', date: new Date().toISOString().slice(0, 10), text: { zh: '新站第一条动态' }, status: 'published',
  } });
  await view(setup, 'overview');
  await setup.locator('.creation-rhythm > span').first().waitFor();
  assert.equal(await setup.locator('.creation-rhythm > span').count(), 1);
  await capture(setup, '390-overview-single-month');
  await view(setup, 'settings');
  await setup.getByText('自己的 内容站', { exact: true }).waitFor();
  assert.equal(await setup.getByText('自己的 内容站', { exact: true }).getAttribute('title'), newDirectory);
  await capture(setup, '390-workspace-settings');
  const moved = join(temp, '搬走的 内容站');
  await rename(newDirectory, moved);
  await setup.reload();
  await setup.getByRole('heading', { name: '这个文件夹还没有站点配置' }).waitFor();
  await capture(setup, '390-review-workspace-missing');
  await button(setup, '选择其他文件夹').click();
  const switcher = setup.getByRole('dialog', { name: '选择内容文件夹' });
  await capture(setup, '390-review-workspace-switch');
  await field(switcher, '本地路径').fill(moved);
  await button(switcher, '下一步').click();
  assert.equal(await field(switcher, '站点名称').inputValue(), '松间手记');
  await button(switcher, '保存并切换').click();
  await setup.waitForURL('**/#overview');
  assert((await readFile(envFile, 'utf8')).includes(moved));
  const restored = join(temp, '已恢复的 内容站');
  await rename(moved, restored);
  await mkdir(join(moved, '.cairn'), { recursive: true });
  await setup.reload();
  await setup.getByRole('heading', { name: '这个文件夹还没有站点配置' }).waitFor();
  await button(setup, '在此目录初始化站点').click();
  await setup.locator('.mobile-bar').getByText('我的站点', { exact: true }).waitFor();
  await setup.getByRole('heading', { name: '概览', exact: true }).waitFor();
  assert.equal(JSON.parse(await readFile(join(moved, 'site.json'), 'utf8')).name, '我的站点');
  await setup.context().close();
  assert.deepEqual(errors, [], '浏览器控制台错误');
} catch (error) {
  if (errors.length) console.error(errors);
  if (screenshots) {
    const last = browser?.contexts().at(-1)?.pages().at(-1);
    await last?.screenshot({ path: join(screenshots, 'failed.jpg'), animations: 'disabled' }).catch(() => {});
  }
  for (const context of browser?.contexts() ?? []) {
    for (const page of context.pages()) {
      const notice = await page.locator('.toast > span').allTextContents().catch(() => []);
      if (notice.length) console.error(notice.join('\n'));
    }
  }
  throw error;
} finally {
  await browser?.close();
  await exampleApp?.close();
  await app?.close();
  await rm(temp, { recursive: true, force: true });
}
console.log(`Local Studio：核心交互通过，${captureCount} 个截图检查点，控制台 0 个意外错误，横向溢出 0。`);
