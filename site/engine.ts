import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { linkOrCopy, loadContent, repositoryRoot } from '@cairn/shared';
import { href } from './src/lib/i18n.ts';
import { publicRoutes } from './src/lib/routes.ts';
export { draftEntryFor } from './src/lib/routes.ts';

const site = import.meta.dirname;
const entry = new URL('./dist-ssr/server/entry.mjs', import.meta.url);
export const engineClientDirectory = join(site, 'dist-ssr', 'client');

export function latestMtime(target: string): number {
  if (!existsSync(target)) return 0;
  const stat = statSync(target);
  if (!stat.isDirectory()) return stat.mtimeMs;
  return readdirSync(target).reduce((latest, file) => Math.max(latest, latestMtime(join(target, file))), stat.mtimeMs);
}

export async function ensureSiteEngine(): Promise<Pick<typeof import('./src/entry.ts'), 'render'>> {
  const sourceAt = Math.max(latestMtime(join(site, 'src')), latestMtime(join(site, 'astro.config.mjs')),
    latestMtime(join(repositoryRoot, 'packages', 'shared', 'src')));
  if (!existsSync(entry) || sourceAt > statSync(entry).mtimeMs) {
    const astro = fileURLToPath(new URL('./bin/astro.mjs', import.meta.resolve('astro/package.json')));
    const result = spawnSync(process.execPath, [astro, 'build'], {
      cwd: site, env: { ...process.env, ASTRO_TELEMETRY_DISABLED: '1' }, stdio: ['ignore', 2, 2],
    });
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error('站点渲染引擎编译失败');
  }
  return import(entry.href);
}

const xml = (text: string) => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');

export async function exportSite(directory: string, dist: string, url?: string) {
  const content = loadContent(directory);
  const siteUrl = url || content.site.url;
  if (!siteUrl) throw new Error('site.json：请先设置公开主站域名');
  const engine = await ensureSiteEngine();
  const { pages, feeds, assets } = publicRoutes(content);
  const publicUrl = (path: string) => new URL(path, siteUrl).href;
  const paths = new Set(pages.map(page => page.path));
  const redirectsFile = join(directory, 'redirects.json');
  const redirects = existsSync(redirectsFile) ? Object.entries(JSON.parse(await readFile(redirectsFile, 'utf8')) as Record<string, string>).flatMap(([from, to]) => {
    if (!/^\/(?:[\p{L}\p{N}_%.-]+\/)+$/u.test(from) || from.split('/').some(part => part === '.' || part === '..') || paths.has(from) || !paths.has(to)) return [];
    return [`${encodeURI(from).replace(/%25(?=[0-9a-f]{2})/gi, '%')} ${to} 301`];
  }) : [];
  await rm(dist, { recursive: true, force: true });
  await mkdir(dist, { recursive: true });
  const render = async (path: string, name: string, status = 200) => {
    const response = await engine.render(new Request(publicUrl(path)), { content, siteUrl, previewMode: false, studioCanvas: false });
    if (response.status !== status) throw new Error(`渲染 ${path} 失败（HTTP ${response.status}）`);
    const output = join(dist, name);
    await mkdir(dirname(output), { recursive: true });
    await writeFile(output, await response.text());
  };
  const links = pages.map(({ path, route }) => `<url><loc>${xml(publicUrl(path))}</loc>${content.site.bilingual
    ? `<xhtml:link rel="alternate" hreflang="zh-CN" href="${xml(publicUrl(href('zh', route)))}"/><xhtml:link rel="alternate" hreflang="en" href="${xml(publicUrl(href('en', route)))}"/>` : ''}</url>`);
  const sitemap = '<?xml version="1.0" encoding="UTF-8"?>';
  const results = await Promise.allSettled([
    ...pages.map(({ path }) => render(path, join(path.slice(1), 'index.html'))),
    ...feeds.map(({ path }) => render(path, path.slice(1))),
    render('/404', '404.html', 404),
    writeFile(join(dist, '_redirects'), redirects.length ? `${redirects.join('\n')}\n` : ''),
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
  await Promise.all((await readdir(dist, { recursive: true })).filter(file => /\.(?:html|xml)$/i.test(file)).map(async file => {
    if (/\.cairn[\\/]|preferences\.md/i.test(await readFile(join(dist, file), 'utf8'))) throw new Error(`公开产物包含工作台私有路径：${file}`);
  }));
}
