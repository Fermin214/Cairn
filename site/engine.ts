import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { linkOrCopy, loadContent, repositoryRoot } from '@cairn/shared/node';
import { localize, SECTIONS, stripIntroMarkdown } from '@cairn/shared';
import type { SiteContent } from '@cairn/shared';
import { commentPathsAsset } from '@cairn/comments-worker/notification';
import { href } from './src/lib/i18n.ts';
import { publicRedirects, publicRoutes } from './src/lib/routes.ts';
import type { Page } from './src/lib/routes.ts';
export { draftEntryFor } from './src/lib/routes.ts';

const site = import.meta.dirname;
const entry = new URL('./dist-ssr/server/entry.mjs', import.meta.url);
export const engineClientDirectory = join(site, 'dist-ssr', 'client');
let loadedAt: number | undefined;
const engineMtime = () => statSync(entry, { throwIfNoEntry: false })?.mtimeMs;
const restartEngine = () => new Error('站点渲染引擎已更新，请重启工作台后再预览或发布。');

export function assertSiteEngineCurrent() {
  if (loadedAt !== undefined && engineMtime() !== loadedAt) throw restartEngine();
}

export function latestMtime(target: string): number {
  if (!existsSync(target)) return 0;
  const stat = statSync(target);
  if (!stat.isDirectory()) return stat.mtimeMs;
  return readdirSync(target).reduce((latest, file) => Math.max(latest, latestMtime(join(target, file))), stat.mtimeMs);
}

export async function ensureSiteEngine(): Promise<Pick<typeof import('./src/entry.ts'), 'render'>> {
  const sourceAt = Math.max(latestMtime(join(site, 'src')), latestMtime(join(site, 'astro.config.mjs')),
    latestMtime(join(repositoryRoot, 'packages', 'shared', 'src')));
  const builtAt = engineMtime();
  if (loadedAt !== undefined && (builtAt !== loadedAt || sourceAt > loadedAt)) throw restartEngine();
  if (builtAt === undefined || sourceAt > builtAt) {
    const astro = fileURLToPath(new URL('./bin/astro.mjs', import.meta.resolve('astro/package.json')));
    const result = spawnSync(process.execPath, [astro, 'build'], {
      cwd: site, env: { ...process.env, ASTRO_TELEMETRY_DISABLED: '1' }, stdio: ['ignore', 2, 2],
    });
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error('站点渲染引擎编译失败');
  }
  loadedAt = statSync(entry).mtimeMs;
  return import(entry.href);
}

const xml = (text: string) => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');

export function commentPaths(content: SiteContent) {
  return Object.fromEntries([
    ...(content.sections.about ? [['page:about', '/about/']] : []),
    ...content.articles.map(post => ['article:' + (post.commentThread ?? post.slug), href('zh', 'writing/' + post.slug)]),
  ]);
}

export async function exportSite(directory: string, dist: string, url?: string) {
  const content = loadContent(directory);
  const siteUrl = url || content.site.url;
  if (!siteUrl) throw new Error('site.json：请先设置公开主站域名（本地验证也可临时设置环境变量 CAIRN_SITE_URL）');
  const engine = await ensureSiteEngine();
  const { pages, feeds, assets } = publicRoutes(content);
  const publicUrl = (path: string) => new URL(path, siteUrl).href;
  const redirects = publicRedirects(content, pages).map(([from, to]) => `${from} ${to} 301`);
  await rm(dist, { recursive: true, force: true });
  await mkdir(dist, { recursive: true });
  const render = async (path: string, name: string, page?: Page) => {
    const response = await engine.render(new Request(publicUrl(path)), { content, siteUrl, previewMode: false, studioCanvas: false }, page);
    if (response.status !== (path === '/404' ? 404 : 200)) throw new Error(`渲染 ${path} 失败（HTTP ${response.status}）`);
    const output = join(dist, name);
    await mkdir(dirname(output), { recursive: true });
    await writeFile(output, await response.text());
  };
  const links = pages.map(({ path, route }) => `<url><loc>${xml(publicUrl(path))}</loc>${content.site.bilingual
    ? `<xhtml:link rel="alternate" hreflang="zh-CN" href="${xml(publicUrl(href('zh', route)))}"/><xhtml:link rel="alternate" hreflang="en" href="${xml(publicUrl(href('en', route)))}"/>` : ''}</url>`);
  const sitemap = '<?xml version="1.0" encoding="UTF-8"?>';
  for (let index = 0; index < pages.length; index += 16) {
    const results = await Promise.allSettled(pages.slice(index, index + 16).map(page => render(page.path, join(page.path.slice(1), 'index.html'), page)));
    const failure = results.find(result => result.status === 'rejected');
    if (failure) throw failure.reason;
  }
  const results = await Promise.allSettled([
    ...feeds.map(({ path }) => render(path, path.slice(1))),
    ...(content.site.comments?.enabled ? [writeFile(join(dist, commentPathsAsset.slice(1)), JSON.stringify(commentPaths(content)))] : []),
    render('/404', '404.html'),
    writeFile(join(dist, 'robots.txt'), `User-agent: *\nAllow: /\nDisallow: /api/\n\nSitemap: ${publicUrl('/sitemap-index.xml')}\n`),
    writeFile(join(dist, 'llms.txt'), [`# ${content.site.name}`,
      `> ${stripIntroMarkdown(localize(content.site.description, 'zh')) || content.site.name}`, '',
      ...pages.flatMap(page => {
        const section = Object.values(SECTIONS).find(section => section.key === page.route);
        const visible = section && (section.key === 'writing' ? content.articles.length : section.key === 'gallery' ? content.gallery.length :
          section.key === 'games' ? content.games.length : section.key === 'notes' ? content.notes.length : content.sections[section.key]);
        const title = page.post ? localize(page.post.title, page.locale)
          : visible && section ? content.site.sections?.[section.key]?.label?.[page.locale] ?? section.defaultLabels[page.locale] : !page.route ? content.site.name : undefined;
        return title ? [`- [${title.replaceAll('\n', ' ')}](${publicUrl(page.path)})`] : [];
      }), ...feeds.map(feed => `- [RSS](${publicUrl(feed.path)})`), '',
    ].join('\n')),
    writeFile(join(dist, '_redirects'), redirects.length ? `${redirects.join('\n')}\n` : ''),
    writeFile(join(dist, '_headers'), '/_astro/*\n  Cache-Control: public, max-age=31536000, immutable\n\n/assets/media-*\n  Cache-Control: public, max-age=31536000, immutable\n'),
    writeFile(join(dist, 'sitemap-index.xml'), `${sitemap}<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><sitemap><loc>${xml(publicUrl('/sitemap-0.xml'))}</loc></sitemap></sitemapindex>`),
    writeFile(join(dist, 'sitemap-0.xml'), `${sitemap}<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:xhtml="http://www.w3.org/1999/xhtml">${links.join('')}</urlset>`),
  ]);
  const failure = results.find(result => result.status === 'rejected');
  if (failure) throw failure.reason;
  for (const file of await readdir(engineClientDirectory, { recursive: true, withFileTypes: true })) {
    const output = join(dist, relative(engineClientDirectory, file.parentPath), file.name);
    if (!file.isFile()) continue;
    await mkdir(dirname(output), { recursive: true });
    linkOrCopy(join(file.parentPath, file.name), output);
  }
  if (assets.size) await mkdir(join(dist, 'assets'), { recursive: true });
  for (const [file, source] of assets) linkOrCopy(source, join(dist, 'assets', file));
  await Promise.all((await readdir(dist, { recursive: true })).filter(file => /\.(?:html|xml|txt)$/i.test(file)).map(async file => {
    if (/\.cairn[\\/]|preferences\.md/i.test(await readFile(join(dist, file), 'utf8'))) throw new Error(`公开产物包含工作台私有路径：${file}`);
  }));
}
