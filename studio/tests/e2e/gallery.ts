import assert from 'node:assert/strict';
import type { Browser } from 'playwright';
import { readFile, readdir, utimes } from 'node:fs/promises';
import { join } from 'node:path';
import { parseMarkdownFile, writeBundleFile } from '@cairn/shared';
import type { r2Client } from '../../src/server/media.ts';
import { assertBook, button, checkLayout, drag, examples, field, observe, put, view, withSuite } from './harness.ts';

export function gallery(browser: Browser) {
  const r2 = { enabled: true, accountId: 'fixture', bucket: 'fixture', accessKeyId: 'fixture', secretAccessKey: 'fixture', publicBaseUrl: 'https://r2.example.test' };
  const removedObjects: string[] = [];
  return withSuite(browser, 'gallery', {
    settings: { r2 },
    makeR2: () => ({ send: async ({ input }: { input: { Key: string } }) => { removedObjects.push(input.Key); }, destroy() {} }) as unknown as ReturnType<typeof r2Client>,
  }, async ({ atomicWriteBundle, atomicWriteFile, capture, directory, ffmpeg, open, picture, store }) => {
    for (const [id, month] of [['pine', '11'], ['observatory', '10']]) {
      const metadata = join(directory, 'media', `${id}.json`);
      const { file } = JSON.parse(await readFile(metadata, 'utf8'));
      const time = new Date(`2024-${month}-15T12:00:00Z`);
      await utimes(metadata, time, time);
      await utimes(join(directory, 'assets', file), time, time);
    }
    if (ffmpeg) {
      const { data } = store.get('media', 'campfire')!;
      const file = 'imported-campfire.mp4';
      await atomicWriteFile(join(directory, 'assets', file), await readFile(join(examples, 'assets', 'campfire.mp4')));
      await atomicWriteFile(join(directory, 'media', 'imported-campfire.json'), JSON.stringify({ ...data, file, id: 'imported-campfire', posterMediaId: 'observatory' }));
      await atomicWriteBundle(join(directory, 'articles', 'imported-campfire'), {
        'index.md': writeBundleFile({ title: { zh: '篝火片段' }, category: 'essay', date: '2026-12-11', status: 'published' }, 'zh', `![回放](../../assets/${file})`),
      });
    }
    await atomicWriteFile(join(directory, 'assets', 'spare-photo.jpg'), await readFile(join(examples, 'assets', 'alley.jpg')));
    const page = await open({ viewport: { width: 1440, height: 900 }, colorScheme: 'light' });
    await atomicWriteFile(join(directory, 'media/spare-photo.json'), JSON.stringify({ id: 'spare-photo', kind: 'image', file: 'spare-photo.jpg', width: 1200, height: 900 }));
    await view(page, 'gallery');
    await page.locator('.album-card').first().hover();
    await checkLayout(page, '1440-gallery-hover');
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
    await checkLayout(page, '1440-media-unused');
    const unusedPhotos = page.locator('.media-quick');
    await unusedPhotos.first().hover();
    await unusedPhotos.first().getByRole('checkbox').click();
    await unusedPhotos.last().hover();
    await unusedPhotos.last().getByRole('checkbox').click({ modifiers: ['Shift'] });
    assert.equal(await page.locator('.media-quick[data-selected]').count(), await unusedPhotos.count());
    await checkLayout(page, '1440-media-shift');
    await page.getByRole('button', { name: /^从本机移除 \d+ 项$/ }).click();
    await checkLayout(page, '1440-media-undo');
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
    assert.equal(await field(page, '草稿').isChecked(), true);
    await assertBook(page, false);
    await checkLayout(page, '1440-album-blank');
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
    const uploadConflicts: string[] = [];
    page.on('response', response => {
      if (response.status() === 409 && new URL(response.url()).pathname.startsWith('/api/entities/gallery/')) uploadConflicts.push(response.url());
    });
    const dropParagraph = albumBody.locator('p').last();
    await dropParagraph.scrollIntoViewIfNeeded();
    const photoPosition = await dropParagraph.boundingBox();
    assert(photoPosition, '影集正文的落点段落应可见');
    await dropParagraph.dispatchEvent('drop', { dataTransfer: photos, clientX: photoPosition.x + 8, clientY: photoPosition.y + 8 });
    await albumBody.locator('img[src^="/api/assets/"][alt=""]').nth(10).waitFor();
    assert.equal(await albumBody.locator('.upload-preview').count(), 0);
    assert.equal(await albumBody.locator('img[src^="/api/assets/"]').count(), 11);
    assert.equal(await draftEditor!.evaluate(element => element.isConnected), true);
    await page.locator('.paper-media-link').getByText('照片 1', { exact: true }).waitFor();
    await albumBody.press('Control+End');
    const albumFiles = observe(page.waitForEvent('filechooser'));
    await button(page, '批量添加照片').click();
    const albumChooser = await albumFiles;
    assert.equal(albumChooser.isMultiple(), true);
    await albumChooser.setFiles({ name: '松林补图.jpg', mimeType: 'image/jpeg', buffer: picture });
    const picker = page.getByRole('dialog', { name: '从媒体库选择' });
    await albumBody.locator('img[src^="/api/assets/"][alt=""]').nth(11).waitFor();
    await button(page.getByRole('toolbar', { name: '正文格式' }), '从媒体库选择').click();
    await button(picker, '视频').filter({ has: page.locator('img[src="/api/media/campfire/file?thumb=1"]') }).click();
    await button(picker, '图片').first().click();
    await checkLayout(page, '1440-album-picker');
    await button(picker, '插入 2 项').click();
    const campfireClip = albumBody.locator('video[src*="campfire"]');
    await campfireClip.waitFor();
    const videoCover = page.getByRole('button', { name: /^设为封面：视频/ });
    await videoCover.click();
    assert.equal(await videoCover.getAttribute('aria-pressed'), 'true');
    await page.locator('.paper-media-link').filter({ hasText: /^视频/ }).click();
    await campfireClip.waitFor({ state: 'visible' });
    await checkLayout(page, '1440-album-media-position');
    await page.evaluate(() => window.scrollTo(0, 0));
    await button(page, '对照').click();
    await assertBook(page, true);
    await capture(page, '1440-album-compare');
    await field(page, 'English body').fill('A walk through the pines.');
    await field(page, 'Album title').fill('Pine Road');
    const albumPopup = observe(page.waitForEvent('popup'));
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
    assert.equal(album.fields.status, 'draft');
    assert.equal(album.fields.cover, '../../assets/campfire.mp4');
    assert(!Object.hasOwn(album.fields, 'items'));
    assert.match(album.body, /campfire\.mp4/);
    assert.match(await readFile(join(albumDirectory, 'pine-road', 'index.en.md'), 'utf8'), /walk through the pines/);
    assert.deepEqual(uploadConflicts, []);
    await button(page, '停止预览').click();
    await field(page, '自定义链接').fill('pine-trail');
    await button(page, '重命名').click();
    await page.waitForURL('**/#gallery/pine-trail');
    await albumBody.getByText('沿溪边走到松林。', { exact: true }).waitFor();
    assert(!store.get('gallery', 'pine-road'));
    const albumRow = page.locator('.sortable-album').filter({ hasText: '松间旅途' });
    await button(page, '相册').click();
    await albumRow.hover();
    await button(albumRow, '取消草稿').click();
    await button(albumRow, '标为草稿').waitFor();
    await albumRow.getByText('草稿', { exact: true }).waitFor({ state: 'hidden' });
    await button(albumRow, '标为草稿').click();
    await albumRow.getByText('草稿', { exact: true }).waitFor();

    const { data: spare } = store.get('media', 'spare-photo')!;
    const objectKey = `media/${spare.file}`;
    const remoteUrl = `${r2.publicBaseUrl}/${objectKey}`;
    await atomicWriteFile(join(directory, 'media', 'spare-photo.json'), JSON.stringify({ ...spare, objectKey, url: remoteUrl }));
    await button(page, '媒体库').click();
    await button(page, '清理 R2').click();
    const cleanup = page.getByRole('dialog', { name: 'R2 线上媒体' });
    await button(cleanup.locator('.remote-media-row').filter({ hasText: remoteUrl }), '查看删除影响').click();
    await cleanup.getByText('删除后，使用此网址的旧链接将无法打开。').waitFor();
    const deleted = observe(page.waitForResponse(response => response.request().method() === 'DELETE' && response.url().endsWith('/api/media/remote')));
    await button(cleanup, '删除线上对象').click();
    assert((await deleted).ok());
    await cleanup.getByText('没有 R2 对象').waitFor();
    assert.deepEqual(removedObjects, [objectKey]);
    assert.equal(store.get('media', 'spare-photo')?.data.objectKey, undefined);
    assert.equal((await readFile(join(directory, 'assets', spare.file))).length > 0, true);

    const orderedAlbum = join(albumDirectory, 'photo-order');
    const blocks = Array.from({ length: 4 }, (_, group) => [
      `## 第 ${group + 1} 节`,
      ...Array.from({ length: 6 }, (_, index) => `![看片台照片 ${group * 6 + index + 1}](../../assets/alley.jpg)`),
    ]).flat();
    await atomicWriteBundle(orderedAlbum, {
      'index.md': writeBundleFile({ title: { zh: '看片台长影集' }, category: 'photo', status: 'draft' }, 'zh', blocks.join('\n\n')),
    });
    await view(page, 'gallery/photo-order');
    await button(page, '整理顺序').click();
    const order = page.getByRole('dialog', { name: '整理顺序' });
    const orderBody = order.locator('.modal-body');
    const head = order.locator('.modal-head');
    const footer = order.locator('.modal-footer');
    await order.evaluate(node => Promise.all(node.getAnimations().map(animation => animation.finished)));
    assert.equal(await order.locator('.album-order-photo').count(), 24);
    const [headY, footerY] = await Promise.all([head, footer].map(async part => (await part.boundingBox())!.y));
    assert(await orderBody.evaluate(node => { node.scrollTop = node.scrollHeight; return node.scrollTop > 0; }));
    assert.equal((await head.boundingBox())!.y, headY);
    assert.equal((await footer.boundingBox())!.y, footerY);
    assert(await button(head, '关闭').isVisible() && await button(footer, '取消').isVisible() && await button(footer, '确认').isVisible());
    await orderBody.evaluate(node => { node.scrollTop = 0; });

    const first = order.locator('.album-order-grid > .sortable-row').filter({ has: page.locator('.album-order-caption[title="看片台照片 1"]') });
    const row = (await first.boundingBox())!;
    const handle = (await button(first, '拖动排序').boundingBox())!;
    const headingRow = order.locator('.sortable-row').filter({ hasText: '第 2 节' });
    const heading = (await headingRow.boundingBox())!;
    const startX = handle.x + handle.width / 2;
    const startY = handle.y + handle.height / 2;
    await page.mouse.move(startX, startY);
    await page.mouse.down();
    await page.mouse.move(startX + 10, startY, { steps: 3 });
    const insertX = heading.x + 24;
    await page.mouse.move(insertX, heading.y + heading.height / 2, { steps: 12 });
    const overlay = order.locator('.sortable-overlay');
    await overlay.waitFor();
    const floated = (await overlay.locator('.sortable-overlay-content').boundingBox())!;
    assert(Math.abs(floated.width - row.width) < 1 && Math.abs(floated.height - row.height) < 1);
    await order.locator('.sortable-row[data-insert="after"]').filter({ hasText: '第 2 节' }).waitFor();
    assert.deepEqual(await headingRow.boundingBox(), heading);
    assert.equal(await order.locator('[data-dragging]').evaluate(node => getComputedStyle(node).opacity), '0.3');
    const lineY = await headingRow.evaluate(node => {
      const line = getComputedStyle(node, '::after');
      return node.getBoundingClientRect().bottom - parseFloat(getComputedStyle(node).borderBottomWidth)
        - parseFloat(line.bottom) - (parseFloat(line.borderTopWidth) + parseFloat(line.borderBottomWidth)) / 2;
    });
    assert(lineY > heading.y + heading.height);
    await page.mouse.move(insertX, lineY, { steps: 4 });
    assert.equal(await headingRow.getAttribute('data-insert'), 'after');
    await page.mouse.up();
    await page.waitForFunction(() => {
      const animation = document.querySelector('.sortable-overlay')?.getAnimations()[0];
      const endTime = animation?.effect?.getComputedTiming().endTime;
      if (!animation || endTime === undefined) return false;
      animation.pause();
      animation.currentTime = endTime;
      return true;
    });
    const landed = (await overlay.locator('.sortable-overlay-content').boundingBox())!;
    const destination = (await first.boundingBox())!;
    assert(Math.abs(landed.x - destination.x) < 1 && Math.abs(landed.y - destination.y) < 1);
    await overlay.evaluate(node => node.getAnimations()[0].finish());
    await overlay.waitFor({ state: 'detached' });
    const orderSave = put(page);
    await button(footer, '确认').click();
    await orderSave;
    assert.match(await readFile(join(orderedAlbum, 'index.md'), 'utf8'), /## 第 2 节\s+!\[看片台照片 1\]/);
    await page.context().close();

    for (const colorScheme of ['light', 'dark'] as const) {
      const wide = await open({ viewport: { width: 1920, height: 1080 }, colorScheme });
      await view(wide, 'gallery');
      await wide.locator('.album-card').first().waitFor();
      await checkLayout(wide, `1920-${colorScheme}-gallery`);
      await wide.locator('.album-card').filter({ hasText: '星际拓荒' }).click();
      await field(wide, '影集标题').waitFor();
      await checkLayout(wide, `1920-${colorScheme}-album-properties`);
      const albumSummary = field(wide, '影集摘要');
      await albumSummary.fill('第一行摘要\n第二行摘要\n第三行摘要');
      await albumSummary.scrollIntoViewIfNeeded();
      await checkLayout(wide, `1920-${colorScheme}-album-autogrow`);
      await button(wide, '对照').click();
      await assertBook(wide, true);
      await checkLayout(wide, `1920-${colorScheme}-album-compare`);
      await button(wide, '相册').click();
      await button(wide, '媒体库').click();
      await wide.locator('.media-tile').first().hover();
      await checkLayout(wide, `1920-${colorScheme}-media-library`);
      await wide.context().close();
    }

    const mobile = await open({ viewport: { width: 390, height: 844 }, colorScheme: 'light', isMobile: true, hasTouch: true, deviceScaleFactor: 1 });
    await view(mobile, 'gallery');
    await mobile.locator('.album-card').first().waitFor();
    await capture(mobile, '390-gallery');
    await mobile.locator('.album-card').filter({ hasText: '星际拓荒' }).click();
    await field(mobile, '影集标题').waitFor();
    await checkLayout(mobile, '390-album-properties-closed');
    await button(mobile, '属性').click();
    await checkLayout(mobile, '390-album-properties');
    await button(mobile, '关闭').click();
    await button(mobile, '相册').click();
    await button(mobile, '媒体库').click();
    await mobile.locator('.media-month h2').first().waitFor();
    await checkLayout(mobile, '390-media-library');
    await mobile.context().close();
  });
}
