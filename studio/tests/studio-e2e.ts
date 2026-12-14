import assert from 'node:assert/strict';
import { cp, mkdir, mkdtemp, readdir, readFile, rename, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { exampleContentDirectory, loadContent, repositoryRoot } from '@cairn/shared';
import { chromium } from 'playwright';
import type { Browser, BrowserContextOptions, Locator, Page } from 'playwright';
import { simpleGit } from 'simple-git';
import { workspaceHeader } from '../src/contracts.ts';
import type { MediaImportResult } from '../src/contracts.ts';
import { createApp } from '../src/server/app.ts';
import { hash } from '../src/server/fs-utils.ts';
import { recordReceipt, snapshotPath } from '../src/server/publication-state.ts';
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
async function publishDialog(page: Page) {
  const dialog = page.getByRole('dialog');
  await button(dialog, '查看清单').click();
  const prepared = page.waitForResponse(response => response.url().endsWith('/api/publish/prepare'), { timeout: 45_000 });
  await button(dialog, '生成预览').click();
  const response = await prepared;
  assert(response.ok(), await response.text());
  await button(dialog, '确认发布').waitFor({ timeout: 45_000 });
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
      (text.includes('409') && (url.includes('/api/writing/') || url.includes('/api/entities/articles/'))) ||
      (text.includes('412') && url.includes('/api/')) || (text.includes('404') && url.endsWith('/api/entities/site/index'));
    if (message.type() === 'error' && !expected) errors.push(text);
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
  const git = simpleGit(directory);
  await git.init();
  await git.addConfig('user.name', 'Cairn Browser Tests');
  await git.addConfig('user.email', 'cairn@example.test');
  await git.add('.');
  await git.commit('Fixture content');
  const store = new ContentStore(directory);
  for (const [id, month] of [['pine', '11'], ['observatory', '10']]) {
    const metadata = join(directory, 'media', `${id}.json`);
    const { file } = JSON.parse(await readFile(metadata, 'utf8'));
    const time = new Date(`2024-${month}-15T12:00:00Z`);
    await utimes(metadata, time, time);
    await utimes(join(directory, 'assets', file), time, time);
  }
  await cp(examples, store.path(`${snapshotPath(account.id, worker)}/snapshots/${deployment}/input`), { recursive: true });
  recordReceipt(store, { id: deployment, accountId: account.id, worker, versionId: deployment, url: store.site().url, time: '2026-12-12T00:00:00Z', program: 'fixture', routes: [], media: [] });
  const picture = await readFile(join(examples, 'assets', 'pine.jpg'));
  const article = join(directory, 'articles/quiet-web-reading/zh.md');
  const frontmatter = '---\ntags: [观测]\n---\n';
  const table = '| 景物 | 时间 |\n| --- | --- |\n| [松枝](https://cairn.example/) | **傍晚** |';
  const sample = `${frontmatter}## 夜读\n\n这里有 **粗体**、*斜体* 与 \`行内代码\`。\n\n> 纸上有一间安静的屋子。\n\n${table}\n\n\`\`\`ts\nconst light = "pine";\n\`\`\`\n\n![松枝](media:pine)\n\n继续正文。`;
  await writeFile(article, sample);
  const aboutPath = join(directory, 'pages/about');
  const aboutChinese = await readFile(join(aboutPath, 'zh.md'), 'utf8');
  const englishHeader = '---\ntags: [original-english]\n---\n';
  await writeFile(join(aboutPath, 'zh.md'), frontmatter + aboutChinese);
  const aboutEnglish = await readFile(join(aboutPath, 'en.md'), 'utf8');
  await writeFile(join(aboutPath, 'en.md'), `${englishHeader}${aboutEnglish}\n\n| | |\n| --- | --- |\n| Legacy | row |\n`);
  const englishArticle = join(directory, 'articles/quiet-web-reading/en.md');
  const articleEnglishSource = await readFile(englishArticle, 'utf8');
  await rm(englishArticle);
  const pendingNote = join(directory, 'notes/2026-12-08.json');
  const note = JSON.parse(await readFile(pendingNote, 'utf8'));
  await writeFile(pendingNote, JSON.stringify({ ...note, status: 'draft', image: { mediaId: 'note-photo', title: {} } }));
  for (const id of ['note-photo', 'unused-photo']) {
    await writeFile(join(directory, 'media', `${id}.json`), JSON.stringify({ id, file: 'pine.jpg', kind: 'image', width: 1200, height: 1200, status: 'draft' }));
  }
  app = await createApp({ directory, clientDirectory: join(repositoryRoot, 'studio/dist/client'), ffmpeg: false,
    accounts: async () => [account], deploy: async () => ({ stdout: `Current Version ID: ${deployment}\nDeploy complete` }),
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
  const originalNow = store.get('now', 'index')!.data;
  const source = store.get('articles', 'quiet-web-reading')!;
  store.save('articles', 'dependency-fixture', { data: { ...source.data, id: 'dependency-fixture', slug: 'dependency-fixture', title: { zh: '尚未公开的手记' }, status: 'draft' }, body: { zh: '正文' } });
  store.save('now', 'index', { data: [{ id: 'dependency-update', active: false, status: 'published', text: { zh: '下一篇手记' }, postId: 'dependency-fixture' }, ...originalNow] });
  const dependency = await open({ viewport: { width: 1440, height: 900 }, colorScheme: 'dark' });
  await view(dependency, 'overview');
  await button(dependency, '发布').click();
  const dependencyDialog = dependency.getByRole('dialog');
  await button(dependencyDialog, '查看清单').click();
  await dependencyDialog.getByRole('checkbox', { name: /下一篇手记/ }).check();
  await button(dependencyDialog, '生成预览').click();
  const decision = dependencyDialog.getByLabel(/下一篇手记 引用/);
  await decision.waitFor();
  await decision.selectOption('remove');
  await capture(dependency, '1440-dark-dependency-choice');
  await button(dependencyDialog, '生成预览').click();
  await button(dependencyDialog, '确认发布').waitFor({ timeout: 45_000 });
  await dependencyDialog.getByText(/下一篇手记.*解除引用/).waitFor();
  await capture(dependency, '1440-dark-dependency-candidate');
  const discarded = dependency.waitForResponse(response => response.request().method() === 'DELETE' && response.url().includes('/publish/candidate/'));
  await button(dependencyDialog, '关闭').click();
  await discarded;
  await dependency.context().close();
  store.remove('articles', 'dependency-fixture');
  store.save('now', 'index', { data: originalNow });
  await app.inject({ method: 'DELETE', url: '/api/preview', headers: { [workspaceHeader]: hash(directory) } });

  for (const colorScheme of ['light', 'dark'] as const) {
    const page = await open({ viewport: { width: 1920, height: 1080 }, colorScheme });
    await view(page, 'overview');
    const nav = page.getByRole('navigation', { name: '工作台导航' });
    await nav.getByRole('link', { name: '概览' }).waitFor();
    assert.deepEqual(await nav.getByRole('link').allTextContents(), navigation);
    assert.equal(await nav.getByRole('list').count(), 4);
    await page.locator('.pending-list').getByText('动态 · 草稿', { exact: true }).waitFor();
    assert.equal(await page.getByRole('checkbox').count(), 0);
    assert.equal(await page.locator('.recent-link[href^="#media/"]').count(), 0);
    await page.locator('.creation-rhythm > span').last().hover();
    await capture(page, `1920-${colorScheme}-overview`);
    if (colorScheme === 'dark') {
      await button(page, '发布').click();
      const dialog = page.getByRole('dialog');
      await button(dialog, '查看清单').click();
      await button(dialog, '生成预览').hover();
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
    await prose.locator('img[src="/api/media/pine/file"]').waitFor();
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

  await writeFile(englishArticle, articleEnglishSource);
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
  await button(page, '本地预览').click();
  const preview = await previewTab;
  await preview.getByRole('heading', { name: /欢迎来到 Cairn/ }).waitFor({ timeout: 30_000 });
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
  await body.fill('开始落笔。');
  assert.equal(await page.locator('.milkdown-block-handle').count(), 0);
  const finalWrite = page.waitForResponse(response => response.request().method() === 'PUT' && response.request().postDataJSON().data.title.zh === '第二稿');
  unblock();
  assert((await finalWrite).ok());
  const draft = (await folders()).find(key => !before.includes(key))!;
  assert.equal((await readFile(join(directory, 'articles', draft, 'zh.md'), 'utf8')).trim(), '开始落笔。');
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
  const chooseImage = menu.getByText('插图', { exact: true });
  await chooseImage.waitFor();
  await capture(page, '1440-editor-slash-menu');
  await chooseImage.click();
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
  const droppedMarkdown = await readFile(join(draftPath, 'zh.md'), 'utf8');
  assert.match(droppedMarkdown, /开始落笔。[\s\S]*中文对照补记。/);
  assert.match(droppedMarkdown, /!\[\]\(media:media-[\da-f]+\)/);
  assert.doesNotMatch(droppedMarkdown, /观测站/);
  assert.doesNotMatch(await readFile(join(draftPath, 'zh.md'), 'utf8'), /English/);
  assert.match(await readFile(join(draftPath, 'en.md'), 'utf8'), /A separate English manuscript.[\s\S]*English comparison note./);
  assert.doesNotMatch(await readFile(join(draftPath, 'en.md'), 'utf8'), /中文/);
  await button(page, '中文').click();
  await title.fill('刷新恢复的标题');
  assert.equal(await page.locator('.save-state').innerText(), '保存中…');
  await page.reload();
  assert.equal(await title.inputValue(), '刷新恢复的标题');
  const resumed = put(page);
  await title.press('Control+s');
  await resumed;
  assert.equal(JSON.parse(await readFile(join(directory, 'articles', draft, 'meta.json'), 'utf8')).title.zh, '刷新恢复的标题');
  const paper = (await page.locator('.writing-paper:not([hidden])').boundingBox())!;
  const screen = await page.screenshot({ clip: { x: paper.x + (paper.width - 600) / 2, y: paper.y + 12, width: 600, height: 420 } });
  await page.evaluate(async bytes => {
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': new Blob([new Uint8Array(bytes)], { type: 'image/png' }) })]);
  }, [...screen]);
  const blockedActions: string[] = [];
  const recordWritingAction = (request: { url(): string }) => {
    if (/\/api\/(preview|publish\/prepare)$/.test(request.url())) blockedActions.push(request.url());
  };
  page.on('request', recordWritingAction);
  for (const label of ['预览', '发布']) {
    let rejectUpload!: () => void;
    const rejected = new Promise<void>(resolve => { rejectUpload = resolve; });
    await page.route('**/api/media/import', async route => {
      await rejected;
      await route.fulfill({ status: 422, json: { message: '无法读取图片' } });
    }, { times: 1 });
    await body.press('Control+End');
    await body.press('Control+v');
    await page.getByText('正在上传…', { exact: true }).waitFor();
    const opened = label === '预览' ? page.waitForEvent('popup') : undefined;
    await button(page, label).click();
    const tab = await opened;
    const closed = tab?.waitForEvent('close');
    rejectUpload();
    await page.getByRole('alert').getByText('无法读取图片', { exact: true }).waitFor();
    await page.waitForFunction(() => !document.querySelector('.writing-right .primary:disabled'));
    await closed;
    assert.equal(await page.getByRole('dialog', { name: '发布当前作品' }).count(), 0);
    if (label === '发布') await capture(page, '1440-review-upload-failed');
    await button(page, '关闭提示').click();
  }
  page.off('request', recordWritingAction);
  assert.deepEqual(blockedActions, []);

  const siteFile = join(directory, 'site.json');
  const originalSite = await readFile(siteFile, 'utf8');
  await writeFile(siteFile, JSON.stringify({ ...JSON.parse(originalSite), artalk: { server: 'https://comments.test' },
    umami: { mode: 'self-hosted', websiteId: 'd84237be-37cb-4095-a4bc-fdde3350193f', scriptUrl: 'https://analytics.test/script.js' } }));
  const missingArticle = join(directory, 'articles/preview-missing-image');
  const missingPhoto = join(directory, 'media/preview-missing-image.json');
  await mkdir(missingArticle);
  await writeFile(join(missingArticle, 'meta.json'), JSON.stringify({ id: 'preview-missing-image', slug: 'preview-missing-image',
    category: 'essay', date: '2026-12-10', status: 'draft', title: { zh: '山路手记', en: 'Along the mountain trail' } }));
  await writeFile(join(missingArticle, 'zh.md'), '松林小径。\n\n![松林](media:preview-missing-image)\n\n回程时下了雨。');
  await writeFile(join(missingArticle, 'en.md'), 'A pine trail.\n\n![Pine trail](media:preview-missing-image)\n\nIt rained on the way back.');
  await writeFile(missingPhoto, JSON.stringify({ id: 'preview-missing-image', file: 'missing-image.jpg', kind: 'image',
    status: 'draft', width: 600, height: 400 }));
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
  await page.getByText('正在上传…', { exact: true }).waitFor();
  const openDraft = page.waitForEvent('popup');
  await button(page, '预览').click();
  const draftPreview = await openDraft;
  assert.equal(draftPreview.url(), 'about:blank');
  releasePaste();
  const { imported: [{ entry: { data: pasted } }] }: MediaImportResult = await (await pasteResponse).json();
  const { slug } = JSON.parse(await readFile(join(draftPath, 'meta.json'), 'utf8'));
  await draftPreview.getByRole('heading', { name: '刷新恢复的标题', exact: true }).waitFor({ timeout: 40_000 });
  assert.equal(new URL(draftPreview.url()).pathname, `/writing/${slug}/`);
  await draftPreview.locator(`img[src*="${pasted.id}"]`).waitFor();
  const pastedMarkdown = await readFile(join(draftPath, 'zh.md'), 'utf8');
  assert(pastedMarkdown.includes(`![](media:${pasted.id})`) && !pastedMarkdown.includes('data:image/'));
  await draftPreview.waitForLoadState('networkidle');
  await capture(draftPreview, '1440-draft-preview');
  await draftPreview.locator(`img[src*="${pasted.id}"]`).scrollIntoViewIfNeeded();
  await capture(draftPreview, '1440-draft-preview-pasted-image');
  const previewBase = draftPreview.url();
  await draftPreview.goto(new URL('/writing/preview-missing-image/', previewBase).href);
  await draftPreview.getByText('媒体缺失', { exact: true }).waitFor();
  assert.equal(await draftPreview.locator('.artalk-section, [data-website-id]').count(), 0);
  await capture(draftPreview, '1440-review-missing-media');
  await draftPreview.setViewportSize({ width: 1920, height: 1080 });
  await draftPreview.locator('#themeToggle').click();
  await draftPreview.goto(new URL('/en/writing/preview-missing-image/', previewBase).href);
  await draftPreview.getByText('Media unavailable', { exact: true }).waitFor();
  await capture(draftPreview, '1920-dark-review-missing-media');
  assert.deepEqual(previewRequests, []);
  await draftPreview.close();
  await writeFile(siteFile, originalSite);
  await rm(missingArticle, { recursive: true });
  await rm(missingPhoto);

  await title.fill('单篇发布测试');
  const slugField = field(page, '自定义链接');
  for (const input of ['', '-']) {
    await slugField.fill(input);
    await slugField.press('Control+s');
  }
  await slugField.fill('Forest Notes');
  assert.equal(await slugField.inputValue(), 'forest-notes');
  await button(page, 'EN').click();
  await field(page, 'Article title').fill('A quiet draft');
  const englishPreviewOpened = page.waitForEvent('popup');
  await button(page, '预览').click();
  const englishPreview = await englishPreviewOpened;
  const englishSlug = 'forest-notes';
  await englishPreview.getByRole('heading', { name: 'A quiet draft', exact: true }).waitFor({ timeout: 40_000 });
  assert.equal(new URL(englishPreview.url()).pathname, `/en/writing/${englishSlug}/`);
  assert.equal(await englishPreview.locator('html').getAttribute('lang'), 'en');
  await englishPreview.waitForLoadState('networkidle');
  await capture(englishPreview, '1440-english-draft-preview');
  await englishPreview.close();
  await button(page, '中文').click();
  await button(page, '发布').click();
  const publishDraft = await publishDialog(page);
  await publishDraft.getByText(/单篇发布测试/).waitFor();
  await button(publishDraft, '确认发布').hover();
  await capture(page, '1440-single-publish');
  await button(publishDraft, '确认发布').click();
  await page.locator('.toast').getByText('已发布', { exact: true }).waitFor();
  assert.equal(store.get('articles', draft)?.data.status, 'published');
  assert.equal(store.get('media', 'note-photo')?.data.status, 'draft');
  await button(page, '停止预览').click();
  await page.getByText('已停止预览', { exact: true }).waitFor();
  await button(page, '文章').click();
  await button(page, '写新文章').waitFor();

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
  await button(page, '文章').click();
  assert(await body.isVisible());
  assert.equal(await page.locator('.save-state').innerText(), '保存中…');
  releaseImage();
  await button(page, '写新文章').waitFor();
  assert.match(await readFile(article, 'utf8'), /!\[[^\]]*\]\(media:media-/);
  assert((await readFile(article, 'utf8')).startsWith(frontmatter));
  assert((await readFile(article, 'utf8')).includes(table));
  await page.locator('.content-row').filter({ hasText: '在安静的网页里慢慢阅读' }).click();
  await writeFile(article, `${frontmatter}外部修改`);
  await body.press('Control+End');
  await page.keyboard.insertText('工作台续写。');
  const conflictWrite = page.waitForResponse(response => response.request().method() === 'PUT' && response.status() === 409);
  await body.press('Control+s');
  await conflictWrite;
  await page.locator('.toast').getByText(/已在别处修改/).waitFor();
  assert.equal(await readFile(article, 'utf8'), `${frontmatter}外部修改`);
  await page.evaluate(() => localStorage.clear());
  page.once('dialog', dialog => dialog.accept());
  await page.reload();
  await body.waitFor();
  assert.equal(await body.innerText(), '外部修改');
  await button(page, '发布').click();
  const publishUpdate = await publishDialog(page);
  await publishUpdate.getByText(/在安静的网页里慢慢阅读/).waitFor();
  await button(publishUpdate, '确认发布').click();
  await page.locator('.toast').getByText('已发布', { exact: true }).waitFor();
  await button(page, '文章').click();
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
  const metadata = JSON.parse(await readFile(join(directory, 'articles/quiet-web-reading/meta.json'), 'utf8'));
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
  await writeFile(join(importDir, '松枝.jpg'), picture);
  const overview = await (await page.request.get(`${address}/api/overview`)).json();
  const imported = await page.request.put(`${address}/api/settings/obsidian`, { headers: { [workspaceHeader]: overview.workspaceId }, data: { obsidianDirectory: join(temp, 'Obsidian') } });
  assert(imported.ok(), await imported.text());
  await page.reload();
  image = await uploadEvent(page, picture, '松枝.jpg');
  await button(page, '导入').click();
  const vault = page.getByRole('dialog', { name: '导入文章' });
  await vault.getByRole('checkbox', { name: '散步.md', exact: true }).check();
  await button(vault, '下一步').click();
  const importing = page.getByRole('dialog', { name: '导入清单' });
  await importing.getByText(/缺失.png · 缺少图片/).waitFor();
  assert.equal(await field(importing, '为未分类稿件指定分类').count(), 0);
  assert.equal(await field(importing, '分类').inputValue(), store.site().articleCategories[0].id);
  await capture(page, '1440-import-dialog');
  await importing.getByRole('checkbox', { name: '散步手记', exact: true }).check();
  await button(importing, '导入 1 篇').click();
  await field(page, '正文').locator('.milkdown-table-block table.children').waitFor();
  await field(page, '正文').locator('img[src^="/api/media/media-"][alt=""]').waitFor();
  assert.equal(await field(page, '摘要').inputValue(), '');
  assert.equal(await field(page, '正文').locator('h1').count(), 0);
  const missing = field(page, '正文').getByText('缺少图片 · 缺失.png', { exact: true });
  await missing.scrollIntoViewIfNeeded();
  await capture(page, '1440-article-missing-image');
  const chooseReplacement = page.waitForEvent('filechooser');
  await button(field(page, '正文'), '选择图片').click();
  await (await chooseReplacement).setFiles({ name: '补图.jpg', mimeType: 'image/jpeg', buffer: picture });
  await missing.waitFor({ state: 'hidden' });
  assert.equal(await field(page, '正文').locator('img[src^="/api/media/media-"]').count(), 2);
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


  await writeFile(join(directory, 'media/spare-photo.json'), JSON.stringify({ id: 'spare-photo', kind: 'image', file: 'alley.jpg', width: 1200, height: 900 }));
  await view(page, 'gallery');
  await page.locator('.album-card').first().hover();
  await capture(page, '1440-gallery-hover');
  await button(page, '媒体库').click();
  await page.locator('.media-tile').first().waitFor();
  assert.deepEqual((await page.locator('.media-month h2').allTextContents()).slice(-2), ['2024 年 11 月', '2024 年 10 月']);
  await button(page.getByRole('group', { name: '筛选媒体' }), '视频').click();
  assert.equal(await page.locator('.media-month').count(), 1);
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
  await assertBook(page, false);
  await capture(page, '1440-album-blank');
  await button(page, '相册').click();
  await button(page, '新增影集').waitFor();
  assert.deepEqual(await readdir(albumDirectory), beforeAlbums);
  await button(page, '新增影集').click();
  await albumTitle.fill('松间旅途');
  await field(page, '自定义链接').fill('Pine Road');
  const albumBody = field(page, '正文');
  await albumBody.fill('沿溪边走到松林。');
  await albumBody.press('Enter');
  const tenPhotos = await page.evaluateHandle(bytes => {
    const data = new DataTransfer();
    const photo = new Uint8Array(bytes);
    for (let index = 1; index <= 11; index++) data.items.add(new File([photo], `松林 ${index}.jpg`, { type: 'image/jpeg' }));
    return data;
  }, [...picture]);
  const photoPosition = (await albumBody.locator('p').last().boundingBox())!;
  await albumBody.dispatchEvent('drop', { dataTransfer: tenPhotos, clientX: photoPosition.x + 8, clientY: photoPosition.y + 8 });
  await albumBody.locator('img[alt=""]').nth(10).waitFor();
  assert.equal(await albumBody.locator('img').count(), 11);
  await page.locator('.paper-media-link').getByText('照片 1', { exact: true }).waitFor();
  await button(page, '批量添加照片').click();
  await button(picker, '视频').click();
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
  await albumPreview.locator('.photo-essay-prose [data-lightbox]').first().click();
  await albumPreview.locator('.darkroom:not([aria-busy])').waitFor();
  assert.equal(await albumPreview.locator('.lightbox-colophon-left').isVisible(), false);
  assert.equal(await albumPreview.locator('.pswp__button--arrow--prev').isVisible(), false);
  await capture(albumPreview, '1440-darkroom-uncaptioned');
  await albumPreview.close();
  await button(page, '发布').click();
  await publishDialog(page);
  await publishDraft.getByText(/松间旅途/).waitFor();
  await capture(page, '1440-album-publish');
  await button(publishDraft, '确认发布').click();
  await page.locator('.toast').getByText('已发布', { exact: true }).waitFor();
  const albumKey = (await readdir(albumDirectory)).find(id => !beforeAlbums.includes(id))!;
  const albumMeta = JSON.parse(await readFile(join(albumDirectory, albumKey, 'meta.json'), 'utf8'));
  assert.equal(albumMeta.status, 'published');
  assert.equal(albumMeta.coverMediaId, 'campfire');
  assert(!Object.hasOwn(albumMeta, 'items'));
  assert.match(await readFile(join(albumDirectory, albumKey, 'zh.md'), 'utf8'), /media:campfire/);
  assert.match(await readFile(join(albumDirectory, albumKey, 'en.md'), 'utf8'), /walk through the pines/);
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
  await button(page, '新增一条').click();
  const newNow = field(page, '近况').last();
  await newNow.fill('新增近况测试');
  save = put(page);
  await newNow.press('Control+s');
  await save;
  assert.equal(store.get('now', 'index')?.data.find(item => item.text.zh === '新增近况测试')?.status, 'published');
  const previousHero = store.get('site', 'index')!;
  store.save('site', 'index', { data: { ...previousHero.data, hero: { ...previousHero.data.hero, light: { ...previousHero.data.hero!.light!, alt: { zh: '旧图描述', en: 'Previous image' } } } } });
  await view(page, 'home');
  await homePanel(page, '主图');
  const hero = page.locator('.hero-fields .cover-frame').first();
  const savedHero = saveHome(page);
  await hero.dispatchEvent('drop', { dataTransfer: image });
  await hero.locator('img[src^="/api/media/media-"]').waitFor();
  await hero.hover();
  await savedHero;
  assert.notEqual(store.get('site', 'index')?.data.hero?.light?.mediaId, previousHero.data.hero?.light?.mediaId);
  assert.equal(store.get('site', 'index')?.data.hero?.light?.alt, undefined);
  await capture(page, '1440-home');
  await homePanel(page, '首页组合');
  await page.getByRole('heading', { name: '首页区块标题' }).scrollIntoViewIfNeeded();
  await capture(page, '1440-home-section-titles');
  await homePanel(page, '联系与外链');
  await page.getByRole('heading', { name: '社交外链' }).scrollIntoViewIfNeeded();
  await capture(page, '1440-home-links');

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
  assert.equal(JSON.parse(await readFile(join(directory, 'site.json'), 'utf8')).sections.writing.label.en, 'Field Journal');
  assert.equal(await nav.getByRole('link', { name: '动态' }).getAttribute('data-disabled'), 'true');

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
  assert.equal(store.list('notes').find(({ data }) => data.text.zh === '把今天的星光收好。')?.data.status, 'published');

  await view(page, 'projects');
  const projectsFile = join(directory, 'pages/projects');
  const originalProject = await readFile(join(projectsFile, 'zh.md'), 'utf8');
  await field(page, '正文').getByRole('heading', { name: 'Cairn' }).waitFor();
  await capture(page, '1440-projects');
  await button(page, 'EN').click();
  await articleEnglish.press('Control+End');
  await articleEnglish.press('Enter');
  await page.keyboard.insertText('Notes on my tools');
  save = put(page);
  await articleEnglish.press('Control+s');
  await save;
  assert.match(await readFile(join(projectsFile, 'en.md'), 'utf8'), /Notes on my tools/);
  assert.equal(await readFile(join(projectsFile, 'zh.md'), 'utf8'), originalProject);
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
  await button(page, '发布').click();
  const aboutPublish = await publishDialog(page);
  const confirmed = button(aboutPublish, '确认发布');
  const publicationRequests: string[] = [];
  page.on('request', request => { if (request.url().endsWith('/api/publish')) publicationRequests.push(request.url()); });
  await button(aboutPublish, '确认发布').hover();
  await capture(page, '1440-about-publish-translation');
  await page.route('**/api/entities/about/index', route => route.fulfill({ status: 503, json: { message: '正在发布，请稍后重试。' } }), { times: 1 });
  await confirmed.click();
  await button(aboutPublish, '正在发布…').waitFor();
  renderTranslation();
  await page.locator('.toast').getByText('正在发布，请稍后重试。').waitFor();
  assert.equal(publicationRequests.length, 0);
  assert.equal(await readFile(join(aboutPath, 'en.md'), 'utf8'), `${englishHeader}${aboutEnglish}\n\n| | |\n| --- | --- |\n| Legacy | row |\n`);
  await capture(page, '1440-about-publish-save-failed');
  await confirmed.click();
  await aboutPublish.getByText(/候选引用的内容已变化/).waitFor();
  await button(aboutPublish, '返回').click();
  await button(aboutPublish, '生成预览').click();
  await confirmed.click({ timeout: 45_000 });
  await page.locator('.toast').getByText('已发布', { exact: true }).waitFor();
  assert.equal(publicationRequests.length, 2);
  assert((await readFile(join(aboutPath, 'en.md'), 'utf8')).startsWith(`${englishHeader}English draft`));
  await capture(page, '1440-about-translated');
  await english.fill('English edited by hand.');
  assert.equal(await page.locator('.save-state').innerText(), '保存中…');
  await page.reload();
  await button(page, 'EN').click();
  assert.equal(await english.innerText(), 'English edited by hand.');
  save = put(page);
  await english.press('Control+s');
  await save;
  assert.equal((await readFile(join(aboutPath, 'en.md'), 'utf8')).trimEnd(), englishHeader + 'English edited by hand.');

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
  await field(page, '启用英文版（双语站）').check();
  await field(page, '文章显示预计阅读时间').check();
  await page.waitForResponse(response => response.url().endsWith('/api/settings/site') && response.ok());

  for (const [kind, key, title, category] of [['articles', 'article-draft', '未完成的文章', 'game'],
    ['gallery', 'album-draft', '未完成的影集', 'photo']] as const) {
    const media = `${key}-image`;
    const file = `${media}.jpg`;
    await writeFile(join(directory, 'assets', file), picture);
    store.save('media', media, { data: { id: media, kind: 'image', file, width: 1200, height: 1200, status: 'draft' } });
    store.save(kind, key, { data: { id: key, slug: key, title: { zh: title }, category, date: '2026-12-11', status: 'draft' },
      body: { zh: `![照片](media:${media})` } });
  }
  await view(page, 'overview');
  await page.getByText('近 7 天 · 12 访客 · 27 浏览').waitFor();
  for (const label of ['未完成的文章', '未完成的影集']) {
    const row = page.locator('.pending-list li').filter({ hasText: label });
    await row.getByText(/草稿/).waitFor();
  }
  await page.getByText('近 7 天 · 12 访客 · 27 浏览').scrollIntoViewIfNeeded();
  await capture(page, '1440-overview-pulse');
  assert.equal(await page.getByRole('checkbox').count(), 0);
  await button(page, '发布').click();
  await button(page, '查看清单').click();
  const syncDialog = page.getByRole('dialog');
  await syncDialog.getByText(/未完成的文章/).waitFor();
  await syncDialog.getByText(/未完成的影集/).waitFor();
  await capture(page, '1440-publish-dialog');
  await button(syncDialog, '生成预览').click();
  await button(syncDialog, '确认发布').waitFor({ timeout: 45_000 });
  await button(page, '确认发布').click();
  await page.locator('.toast').getByText('已发布', { exact: true }).waitFor();
  assert(!(await git.status()).isClean());
  assert.equal(store.get('articles', 'article-draft')?.data.status, 'draft');
  assert.equal(store.get('gallery', 'album-draft')?.data.status, 'draft');
  assert.equal(store.get('media', 'article-draft-image')?.data.status, 'draft');
  assert.equal(store.get('media', 'album-draft-image')?.data.status, 'draft');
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
    if (colorScheme === 'dark') {
      await field(wide, 'English body').fill('A few notes about the site.');
      await button(wide, '发布').click();
      await publishDialog(wide);
      await wide.getByRole('dialog').getByText(/关于页/).waitFor();
      await button(wide, '确认发布').hover();
      await capture(wide, `1920-${colorScheme}-single-publish`);
      await button(wide, '确认发布').click();
      await wide.locator('.toast').getByText('已发布', { exact: true }).waitFor();
    }
    await view(wide, 'settings');
    await field(wide, '文章显示名').waitFor();
    await field(wide, 'Umami 访问令牌').scrollIntoViewIfNeeded();
    await capture(wide, `1920-${colorScheme}-settings-integrations`);
    await wide.context().close();
  }

  const mobile = await open({ viewport: { width: 390, height: 844 }, colorScheme: 'light', isMobile: true, hasTouch: true, deviceScaleFactor: 1 });
  const projectEnglish = join(projectsFile, 'en.md');
  await writeFile(projectEnglish, `${await readFile(projectEnglish, 'utf8')}\n\nTool notes.\n`);
  await view(mobile, 'overview');
  await mobile.locator('.overview-counts').waitFor();
  assert.equal(await mobile.getByRole('checkbox').count(), 0);
  await capture(mobile, '390-overview');
  await button(mobile, '发布').click();
  const mobilePublication = mobile.getByRole('dialog');
  await button(mobilePublication, '查看清单').click();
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
  await button(mobile, '发布').click();
  await mobile.getByRole('alert').getByText('请填写标题和正文').waitFor();
  await button(mobile, '关闭提示').click();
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
  const removedNote = mobile.waitForResponse(response => response.request().method() === 'DELETE' && response.ok());
  await mobile.getByRole('button', { name: /^删除/ }).first().click();
  await capture(mobile, '390-note-undo');
  assert((await removedNote).ok());
  const noteOnLeave = mobile.waitForResponse(response => response.request().method() === 'DELETE' && response.ok());
  await mobile.getByRole('button', { name: /^删除/ }).first().click();
  await button(mobile, '打开导航').click();
  await mobile.getByRole('dialog').getByRole('link', { name: '网站设计', exact: true }).click();
  assert((await noteOnLeave).ok());
  await view(mobile, 'notes');
  const notesBeforeReload = await readdir(join(directory, 'notes'));
  await mobile.getByRole('button', { name: /^删除/ }).first().click();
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
  await field(mobile, '正文').press('Enter');
  await mobile.keyboard.insertText('项目记录。');
  await button(mobile, '发布').click();
  await mobile.getByRole('dialog', { name: '发布到 Cloudflare', exact: true }).waitFor();
  await capture(mobile, '390-single-publish');
  await button(mobile.getByRole('dialog'), '关闭').click();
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
  await field(closed, '文章标题').fill('关闭标签页前的草稿');
  const recoveredKey = new URL(closed.url()).hash.split('/').at(-1)!;
  assert(!(await folders()).includes(recoveredKey));
  const context = closed.context();
  await closed.close();
  const reopened = await context.newPage();
  await view(reopened, 'articles');
  await reopened.locator('.content-row').filter({ hasText: '关闭标签页前的草稿' }).click();
  assert.equal(await field(reopened, '文章标题').inputValue(), '关闭标签页前的草稿');
  const recoveredWrite = put(reopened);
  await field(reopened, '文章标题').press('Control+s');
  await recoveredWrite;
  assert((await folders()).includes(recoveredKey));
  await context.close();

  const finalSite = store.site();
  store.save('site', 'index', { data: { ...finalSite, hero: { ...finalSite.hero,
    dark: { mediaId: 'observatory', x: 37, y: 65, alt: { zh: '夜空', en: 'Night sky' } } } } });
  const finalArticle = store.get('articles', 'quiet-web-reading')!;
  await writeFile(article, `${finalArticle.body?.zh ?? ''}\n\n最后一段只准备中文。`);
  store.save('site', 'index', { data: { ...store.site(), bilingual: true } });
  for (const [width, height] of [[2560, 1440], [1920, 1080], [1440, 900], [390, 844]]) {
    for (const colorScheme of ['light', 'dark'] as const) {
      const shot = await open({ viewport: { width, height }, colorScheme });
      const tag = `${width}-${colorScheme}-stage-c`;
      await view(shot, 'overview');
      await button(shot, '发布').waitFor();
      await capture(shot, `${tag}-overview`);
      await button(shot, '发布').click();
      await button(shot, '查看清单').click();
      await button(shot, '生成预览').hover();
      await capture(shot, `${tag}-publish`);
      const diff = shot.getByText('查看差异', { exact: true }).first();
      await diff.click();
      await capture(shot, `${tag}-difference`);
      await button(shot, '生成预览').click();
      await button(shot, '确认发布').waitFor({ timeout: 45_000 });
      await capture(shot, `${tag}-candidate`);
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
        await row.getByRole('checkbox', { name: '进行中' }).check();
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

  const sharedView = await open({ viewport: { width: 1440, height: 900 }, colorScheme: 'dark' });
  const sharedPath = '案头.md';
  const sharedFile = join(directory, 'writing', sharedPath);
  await mkdir(join(directory, 'writing'), { recursive: true });
  await writeFile(sharedFile, '---\nprivate: 仅留在原稿\n---\n\nObsidian 原稿。\n');
  await view(sharedView, 'articles/quiet-web-reading');
  const articleProperties = button(sharedView, '属性');
  if (await articleProperties.getAttribute('aria-expanded') === 'false') await articleProperties.click();
  const articleSummary = field(sharedView, '摘要');
  await articleSummary.fill('第一行摘要\n第二行摘要\n第三行摘要');
  await articleSummary.scrollIntoViewIfNeeded();
  await capture(sharedView, '1440-dark-article-autogrow');
  await button(sharedView, 'Obsidian 接力与共享').click();
  await field(sharedView, '相对 Markdown 路径').fill(sharedPath);
  await button(sharedView, '选择共享稿').click();
  await field(sharedView, '共享目录内的稿件').selectOption(sharedPath);
  await button(sharedView, '对照原稿').click();
  await button(sharedView, '关联所选原稿').waitFor();
  await capture(sharedView, '1440-dark-shared-compare');
  await button(sharedView, '关联所选原稿').click();
  const sharedBody = field(sharedView, '共享稿正文');
  await sharedBody.waitFor();
  assert.match(await sharedBody.inputValue(), /Obsidian 原稿/);
  await sharedBody.fill('Cairn 未保存正文。');
  await writeFile(sharedFile, '---\nprivate: 仅留在原稿\n---\n\nObsidian 外部修改。\n');
  await sharedView.getByText('共享稿在另一端修改', { exact: true }).waitFor();
  await capture(sharedView, '1440-dark-shared-conflict');
  const sharedSaved = sharedView.waitForResponse(response => new URL(response.url()).pathname.startsWith('/api/writing/') && response.request().method() !== 'GET' && response.ok());
  await button(sharedView, '保留我的编辑并保存').click();
  await sharedSaved;
  await sharedView.getByText('共享稿在另一端修改', { exact: true }).waitFor({ state: 'hidden' });
  assert.match(await readFile(sharedFile, 'utf8'), /Cairn 未保存正文/);
  await sharedView.context().close();

  const englishPath = 'Desk.md';
  const englishFile = join(directory, 'writing', englishPath);
  await writeFile(englishFile, '---\nprivateProperty: desk\n---\n\nSee [[A private note]].\n');
  const translating = await open({ viewport: { width: 2560, height: 1440 }, colorScheme: 'light' });
  const englishEndpoint = '/api/writing/quiet-web-reading/en';
  const headers = { [workspaceHeader]: hash(directory) };
  const comparison = await translating.request.post(address + englishEndpoint, { headers, data: { action: 'compare', path: englishPath } });
  assert(comparison.ok(), await comparison.text());
  const bound = await translating.request.post(address + englishEndpoint, { headers, data: { action: 'bind', path: englishPath, revision: (await comparison.json()).revision } });
  assert(bound.ok(), await bound.text());
  let releaseSource!: () => void;
  const pendingSource = new Promise<void>(resolve => { releaseSource = resolve; });
  await translating.route(`**${englishEndpoint}`, async route => { await pendingSource; await route.continue(); }, { times: 1 });
  await view(translating, 'articles/quiet-web-reading');
  await button(translating, 'EN').click();
  await translating.locator('.writing-paper:visible').getByText('正在读取正文…', { exact: true }).waitFor();
  assert.equal(await field(translating, 'English body').count(), 0);
  await capture(translating, 'review-2560-light-shared-loading');
  releaseSource();
  await field(translating, 'Shared Markdown').waitFor();
  await translating.getByText('第 5 行链接尚未关联的笔记「A private note」').waitFor();
  await button(translating, 'AI 译自中文').hover();
  await capture(translating, 'review-2560-light-shared-link-warning');
  const englishSaved = translating.waitForResponse(response => response.url().endsWith(englishEndpoint) && response.request().method() === 'POST' && response.ok());
  await button(translating, 'AI 译自中文').click();
  const translated = await englishSaved;
  assert((translated.request().postDataJSON().revision as string).length > 0);
  assert.match(await readFile(englishFile, 'utf8'), /privateProperty: desk[\s\S]*English draft[\s\S]*Cairn 未保存正文/);
  await translating.getByText('第 5 行链接尚未关联的笔记「A private note」').waitFor({ state: 'hidden' });
  await capture(translating, 'review-2560-light-shared-translated');
  await translating.context().close();

  await app.inject({ method: 'DELETE', url: '/api/preview', headers });
  await rm(englishFile);
  await writeFile(sharedFile, 'Obsidian 在预览关闭时保存。\n');
  const overviewReview = await open({ viewport: { width: 390, height: 844 }, colorScheme: 'dark', hasTouch: true, isMobile: true });
  await view(overviewReview, 'overview');
  await button(overviewReview, '发布').click();
  const plan = overviewReview.getByRole('dialog');
  await button(plan, '查看清单').click();
  const offline = plan.locator('li').filter({ hasText: 'Desk.md' });
  const accessible = overviewReview.getByRole('checkbox', { name: /在安静的网页里慢慢阅读（中文）/ });
  await offline.waitFor();
  assert(await offline.getByRole('checkbox').isDisabled());
  assert(await accessible.isChecked());
  const updated = plan.locator('li').filter({ has: accessible });
  await updated.getByText('查看差异').click();
  await updated.locator('pre').filter({ hasText: 'Obsidian 在预览关闭时保存。' }).scrollIntoViewIfNeeded();
  await capture(overviewReview, 'review-390-dark-shared-publication');
  await overviewReview.context().close();

  const stageEHeaders = { 'Content-Type': 'application/json', host: new URL(address).host, origin: new URL(address).origin, [workspaceHeader]: hash(directory) };
  for (const [label, viewport, colorScheme] of [
    ['1920-light', { width: 1920, height: 1080 }, 'light'],
    ['1440-dark', { width: 1440, height: 900 }, 'dark'],
    ['440-dark', { width: 440, height: 844 }, 'dark'],
    ['390-light', { width: 390, height: 844 }, 'light'],
  ] as const) {
    const prefPage = await open({ viewport, colorScheme });
    if (label === '1920-light') {
      await fetch(`${address}/api/preferences/clue`, {
        method: 'POST', headers: stageEHeaders,
        body: JSON.stringify({ signature: 'calm-spacing', partition: '视觉审美', statement: '全站保持大白纸留白', workKey: 'site:a' }),
      });
      await fetch(`${address}/api/preferences/clue`, {
        method: 'POST', headers: stageEHeaders,
        body: JSON.stringify({ signature: 'calm-spacing', partition: '视觉审美', statement: '全站保持大白纸留白', workKey: 'site:b' }),
      });
    }
    await view(prefPage, 'settings');
    const prefSection = prefPage.locator('[data-preferences-section]');
    await prefSection.waitFor();
    await prefSection.scrollIntoViewIfNeeded();
    if (label === '1920-light') {
      await button(prefSection, '管理').click();
      await field(prefSection, '新增规则').fill('技术专有名词保留英文原文');
      await button(prefSection, '添加').click();
      await prefSection.getByText('技术专有名词保留英文原文', { exact: true }).waitFor();
      await field(prefSection, '新增规则').fill('技术专有名词全部音译成中文');
      await button(prefSection, '添加').click();
      const modal = prefPage.getByRole('dialog', { name: '确认替换同范围冲突规则' });
      await modal.waitFor();
      await capture(prefPage, 'stage-e-1920-light-pref-diff');
      await button(modal, '确认替换').click();
      await modal.waitFor({ state: 'hidden' });
      await field(prefSection, '新增规则').fill('技术专有名词音译成中文，优先标准译名');
      await button(prefSection, '添加').click();
      const mergeModal = prefPage.getByRole('dialog', { name: '确认合并同类偏好' });
      await mergeModal.waitFor();
      await button(mergeModal, '确认替换').click();
      await mergeModal.waitFor({ state: 'hidden' });
      await button(prefSection, '采纳').click();
      await prefSection.getByText('全站保持大白纸留白', { exact: true }).waitFor();
    }
    await capture(prefPage, `stage-e-${label}-settings-preferences`);
    await prefPage.context().close();
  }

  const previewStart = await fetch(`${address}/api/preview`, {
    method: 'POST', headers: stageEHeaders, body: JSON.stringify({}),
  });
  assert(previewStart.ok);
  const { url: stageEPreviewUrl } = await previewStart.json() as { url: string };
  const storeForProposal = new ContentStore(directory);
  const { edit: editStageE, readField: readStageE, discardSession: discardStageE } = await import('../src/server/edits.ts');
  const greetingRead = readStageE(storeForProposal, { kind: 'site', field: 'greeting', locale: 'zh' });
  const themeRead = readStageE(storeForProposal, { kind: 'theme', field: 'appearance' });
  const stageEProposal = editStageE(storeForProposal, {
    action: 'propose',
    input: {
      session: 'local',
      label: '松青主题提案',
      changes: [
        { ...greetingRead, value: '欢迎来到松青预览' },
        { ...themeRead, value: JSON.stringify({ theme: { version: 1, colors: { light: { accent: '#1F4B3B' } } }, css: '' }) },
      ],
    },
  }) as { id: string };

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
      assert.equal(await pv.locator('#cairnPick').getAttribute('aria-pressed'), 'false');
      await capture(pv, `stage-e-${label}-preview-shared`);
      if (label === '1440-light') {
        await pv.locator('#langToggle').click();
        await pv.getByRole('button', { name: 'Select content' }).waitFor();
        await capture(pv, 'stage-e-1440-light-preview-en');
        const proposalUrl = new URL(pv.url());
        proposalUrl.searchParams.set('cairn-proposal', stageEProposal.id);
        proposalUrl.searchParams.set('cairn-session', 'local');
        await pv.goto(proposalUrl.href);
        await pv.locator('#cairnProposalChip').waitFor();
        await capture(pv, 'stage-e-1440-light-preview-proposal');
      } else {
        const proposalUrl = new URL(pv.url());
        proposalUrl.searchParams.set('cairn-proposal', stageEProposal.id);
        proposalUrl.searchParams.set('cairn-session', 'local');
        await pv.goto(proposalUrl.href);
        await pv.getByRole('heading', { name: '欢迎来到松青预览' }).waitFor();
        await capture(pv, 'stage-e-440-dark-preview-proposal');
        await pv.locator('#cairnExitProposal').click();
      }
      assert.equal(await pv.locator('#cairnSharedChip').isVisible(), false);
    } else {
      await capture(pv, `stage-e-${label}-preview-selection`);
    }
    await pv.context().close();
  }
  discardStageE(storeForProposal, 'local');
  await fetch(`${address}/api/preview`, { method: 'DELETE', headers: stageEHeaders, body: JSON.stringify({}) });

  const switchCheck = await open({ viewport: { width: 1440, height: 900 }, colorScheme: 'light' });
  await switchCheck.goto(`${address}/?siteRoute=writing%2Fforest-notes&locale=en`);
  await switchCheck.getByRole('textbox', { name: 'Article title' }).waitFor({ timeout: 20_000 });
  await switchCheck.goto(`${address}/?siteRoute=&locale=zh`);
  await canvas(switchCheck).getByRole('textbox', { name: '首屏问候' }).waitFor({ timeout: 20_000 });
  await switchCheck.context().close();

  await app.close();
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
  await field(setup, '公开主站域名').fill('https://pine.example');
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
