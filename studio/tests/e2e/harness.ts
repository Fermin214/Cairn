import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { cp, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { exampleContentDirectory, repositoryRoot } from '@cairn/shared/node';
import type { Browser, BrowserContext, BrowserContextOptions, Locator, Page } from 'playwright';
import { workspaceHeader } from '../../src/contracts.ts';
import type { LocalSettings } from '../../src/contracts.ts';
import { createApp } from '../../src/server/app.ts';
import { CloudflareClient } from '../../src/server/cloudflare.ts';
import { hash } from '../../src/server/fs-utils.ts';
import { hasFfmpeg } from '../../src/server/ffmpeg.ts';
import { planPublish } from '../../src/server/publish.ts';
import { ContentStore } from '../../src/server/store.ts';

export const examples = exampleContentDirectory;
const account = { id: '0123456789abcdef'.repeat(2), name: '测试账号' };
const worker = 'fixture-site';
export const deployment = '19cf36aa-4536-4afb-8947-84498b449a26';

export async function publishDialog(page: Page) {
  await button(page, '发布').click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('button', { name: /^(确认发布|重新发布)$/ }).waitFor();
  return dialog;
}

export const navigation = ['概览', '文章', '游戏', '相册', '动态', '网站设计', '项目', '关于', '设置'];
export const button = (page: Page | Locator, name: string) => page.getByRole('button', { name, exact: true });
export const field = (page: Page | Locator, label: string) => page.getByLabel(label, { exact: true });
export function observe<T>(wait: Promise<T>) {
  void wait.catch(() => {});
  return wait;
}

export const put = (page: Page) => observe(page.waitForResponse(response => response.request().method() === 'PUT' && response.ok()));

export async function view(page: Page, route: string) {
  await page.goto(`/#${route}`);
  await page.waitForURL(`**/#${route}`);
}

export const canvas = (page: Page) => page.frameLocator('iframe[title="网站编辑预览"]');

export async function assertCentered(page: Page) {
  const desk = await page.locator('.writing-desk').boundingBox();
  const paper = await page.locator('.writing-paper:not([hidden])').boundingBox();
  assert(desk && paper);
  const screenCenter = page.viewportSize()!.width >= 1440 && await page.locator('.writing:not([data-properties]) .writing-desk:not(.writing-compare)').count();
  const center = screenCenter
    ? await page.locator('body').evaluate(node => { const { left, right } = node.getBoundingClientRect(); return (left + right) / 2; })
    : desk.x + desk.width / 2;
  assert(Math.abs(paper.x + paper.width / 2 - center) < 1, '稿纸居中');
}

export async function assertBook(page: Page, split: boolean) {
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

export async function drag(page: Page, handles: Locator) {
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

export async function uploadEvent(page: Page, picture: Buffer, name: string) {
  return page.evaluateHandle(({ bytes, name }) => {
    const data = new DataTransfer();
    data.items.add(new File([new Uint8Array(bytes)], name, { type: 'image/jpeg' }));
    return data;
  }, { bytes: [...picture], name });
}

export async function checkLayout(page: Page, name: string) {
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
}

function publicationCloud() {
  const databases = new Map<string, { name: string; db: DatabaseSync }>();
  return new CloudflareClient(async (input, init) => {
    const endpoint = String(input);
    const respond = (result: unknown) => Response.json({ success: true, result });
    if (endpoint.includes('/d1/database')) {
      if (endpoint.endsWith('/database') && init?.method === 'POST') {
        const { name } = JSON.parse(String(init.body));
        const uuid = randomUUID();
        databases.set(uuid, { name, db: new DatabaseSync(':memory:') });
        return respond({ uuid, name });
      }
      if (endpoint.endsWith('/query')) {
        const db = databases.get(endpoint.split('/').at(-2)!)!.db;
        const body = JSON.parse(String(init?.body));
        const statements = body.batch ?? [body];
        const results = statements.map(({ sql, params = [] }: { sql: string; params?: (string | number | null)[] }) => ({
          success: true, results: db.prepare(sql).all(...params),
        }));
        if (statements.some(({ sql }: { sql: string }) => sql.includes("VALUES ('schema_version'"))) {
          db.exec("INSERT INTO users(id,provider,provider_uid,display_name,created_at,updated_at) VALUES ('guest','guest','guest','访客',1,1)");
          db.exec("INSERT INTO comments(id,thread_id,page_key,user_id,author_name,body,status,created_at) VALUES ('root','page:about','/about/','guest','访客','待审核留言','pending',1)");
        }
        return respond(results);
      }
      return respond([...databases].map(([uuid, { name }]) => ({ uuid, name })));
    }
    const result = endpoint.endsWith('/scripts') ? [{ id: worker }, { id: 'fixture-overwrite' }]
      : endpoint.endsWith('/deployments') ? { deployments: [{ id: 'fixture-deployment', versions: [{ version_id: deployment, percentage: 100 }] }] }
      : endpoint.endsWith('/assets-upload-session') ? { jwt: 'upload-token', buckets: [] }
      : endpoint.endsWith('/subdomain') ? { subdomain: 'fixture', enabled: true } : { deployment_id: deployment };
    return respond(result);
  }, async () => 'fixture-token');
}

export function mockFetch(picture: Buffer): typeof fetch {
  return async (input, init) => {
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
  };
}

type App = Awaited<ReturnType<typeof createApp>>;
type SuiteOptions = {
  example?: boolean;
  publication?: boolean;
  cloudflare?: CloudflareClient;
  beforeBuild?: (source: string) => Promise<void>;
  makeR2?: Parameters<typeof createApp>[0]['makeR2'];
  settings?: LocalSettings;
  fetcher?: typeof mockFetch;
};
type SuiteFixture = {
  temp: string;
  directory: string;
  envFile: string;
  store: ContentStore;
  picture: Buffer;
  ffmpeg: boolean;
  app: App;
  address: string;
  sameOrigin: Record<string, string>;
  open(options: BrowserContextOptions): Promise<Page>;
  capture(page: Page, name: string, keep?: boolean): Promise<void>;
  atomicWriteFile(path: string, value: string | Buffer): Promise<void>;
  atomicWriteBundle(path: string, files: Record<string, string>): Promise<void>;
  closeApp(): Promise<void>;
};

export async function withSuite(browser: Browser, name: string, options: SuiteOptions, fn: (fixture: SuiteFixture) => Promise<void>) {
  const screenshots = process.env.CAIRN_SCREENSHOTS && resolve(process.env.CAIRN_SCREENSHOTS);
  const screenshotFilter = process.env.CAIRN_SCREENSHOT_FILTER && new RegExp(process.env.CAIRN_SCREENSHOT_FILTER);
  const contexts = new Set<BrowserContext>();
  const errors: string[] = [];
  let captureCount = 0;
  let temp: string | undefined;
  let app: App | undefined;
  async function closeApp() {
    await app?.close();
    app = undefined;
  }
  try {
    try {
      if (screenshots) await mkdir(screenshots, { recursive: true });
      const root = temp = await mkdtemp(join(tmpdir(), `cairn-e2e-${name}-`));
      const directory = options.example ? examples : join(root, '创作 内容');
      if (!options.example) await cp(examples, directory, { recursive: true });
      const envFile = join(root, 'studio.env');
      const store = new ContentStore(directory);
      const picture = await readFile(join(examples, 'assets', 'pine.jpg'));
      async function atomicWriteFile(path: string, value: string | Buffer) {
        const staged = join(root, randomUUID());
        await writeFile(staged, value);
        await rename(staged, path);
      }
      async function atomicWriteBundle(path: string, files: Record<string, string>) {
        const staged = await mkdtemp(join(root, 'bundle-'));
        for (const [file, text] of Object.entries(files)) await atomicWriteFile(join(staged, file), text);
        await rename(staged, path);
      }
      if (options.publication) {
        const target = { accountId: account.id, worker };
        const targetKey = `${account.id}:${worker}`;
        const baseline = planPublish(store, target);
        await mkdir(store.path('.cairn'), { recursive: true });
        await atomicWriteFile(store.path('.cairn/publication.json'), JSON.stringify({ lastTarget: targetKey, targets: {
          [targetKey]: { ...target, versionId: deployment.replaceAll('-', ''), url: store.site().url, defaultUrl: false, publishedAt: '2026-12-12T00:00:00Z',
            items: Object.fromEntries(baseline.changes.map(change => [change.key, 'previous'])), remoteObjectKeys: [] },
        } }));
      }
      if (options.settings) {
        await mkdir(join(directory, '.cairn'), { recursive: true });
        await atomicWriteFile(join(directory, '.cairn', 'local-settings.json'), JSON.stringify(options.settings));
      }
      const ffmpeg = !options.example && await hasFfmpeg();
      app = await createApp({ directory, envFile, ffmpeg, clientDirectory: join(repositoryRoot, 'studio', 'dist', 'client'),
        accounts: async () => options.publication ? [account] : [],
        ...(options.publication && { cloudflare: options.cloudflare ?? publicationCloud(),
          build: async (source, output) => {
            await options.beforeBuild?.(source);
            await mkdir(output, { recursive: true });
            await atomicWriteFile(join(output, 'index.html'), '<h1>Cairn</h1>');
          },
        }),
        fetcher: options.fetcher?.(picture),
        makeR2: options.makeR2,
      });
      const address = await app.listen({ host: '127.0.0.1', port: 0 });
      const sameOrigin = { host: new URL(address).host, origin: new URL(address).origin, [workspaceHeader]: hash(directory) };
      async function open(contextOptions: BrowserContextOptions) {
        const context = await browser.newContext({ baseURL: address, reducedMotion: 'reduce', locale: 'zh-CN', ...contextOptions });
        contexts.add(context);
        context.on('close', () => contexts.delete(context));
        context.on('page', page => {
          page.on('pageerror', error => errors.push(error.message));
          page.on('console', message => {
            const text = message.text();
            const url = message.location().url;
            const expected = (name === 'settings-publish' && text.includes('400') && url.endsWith('/api/settings/site')) ||
              (text.includes('422') && url.endsWith('/api/media/import')) ||
              (text.includes('503') && /\/api\/entities\/about\/index(?:\?|$)/.test(url)) || (text.includes('409') && url.endsWith('/api/publish')) ||
              (text.includes('409') && url.includes('/api/entities/articles/')) ||
              (text.includes('412') && url.includes('/api/'));
            if (message.type() === 'error' && !expected) errors.push(url ? `${text} (${url})` : text);
          });
          page.setDefaultTimeout(8000);
        });
        return context.newPage();
      }
      async function capture(page: Page, name: string, keep = true) {
        await checkLayout(page, name);
        if (!keep) return;
        if (screenshots && (!screenshotFilter || screenshotFilter.test(name))) {
          await page.screenshot({ path: join(screenshots, `${name}.jpg`), quality: 87, animations: 'disabled' });
        }
        captureCount++;
      }
      await fn({ temp: root, directory, envFile, store, picture, ffmpeg, app, address, sameOrigin, open, capture,
        atomicWriteFile, atomicWriteBundle, closeApp });
      assert.deepEqual(errors, [], '浏览器控制台错误');
    } catch (error) {
      if (errors.length) console.error(`[${name}]`, errors);
      const pages = [...contexts].flatMap(context => context.pages());
      if (screenshots) {
        await pages.at(-1)?.screenshot({ path: join(screenshots, `failed-${name}.jpg`), animations: 'disabled', timeout: 3000 }).catch(() => {});
      }
      for (const page of pages) {
        const notice = await page.locator('.toast > span').allTextContents().catch(() => []);
        if (notice.length) console.error(`[${name}]`, notice.join('\n'));
      }
      throw error;
    } finally {
      try { await Promise.all([...contexts].map(context => context.close())); }
      finally {
        try { await closeApp(); }
        finally { if (temp) await rm(temp, { recursive: true, force: true }); }
      }
    }
    return { captureCount };
  } catch (error) {
    return { captureCount, failure: { error } };
  }
}
