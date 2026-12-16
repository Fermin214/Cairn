import { existsSync, readFileSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { hasFfmpeg } from './ffmpeg.ts';
import { exampleWorkspaceHint, isExampleWorkspace } from './workspace-paths.ts';

export async function doctor(repositoryRoot: string, directory: string, video: boolean) {
  const manifest = JSON.parse(readFileSync(join(repositoryRoot, 'package.json'), 'utf8'));
  const required: string = manifest.engines.node;
  const [major, minor, patch] = process.versions.node.split('.').map(Number);
  const [expectedMajor, minimumMinor, minimumPatch] = required.slice(1).split('.').map(Number);
  const supported = major === expectedMajor && (minor > minimumMinor || minor === minimumMinor && patch >= minimumPatch);
  const missing = (workspace: string, modules: string[]) => {
    const require = createRequire(join(repositoryRoot, workspace, 'package.json'));
    return modules.filter(module => {
      try { require.resolve(module); return false; }
      catch { return true; }
    });
  };
  const astro = missing('site', ['astro/package.json', '@cairn/shared/node']);
  const studio = missing('studio', ['fastify', '@fastify/static', '@fastify/multipart', 'sharp', 'zod', 'cf/package.json']);
  const entry = existsSync(join(repositoryRoot, 'site', 'dist-ssr', 'server', 'entry.mjs'));
  const studioBuilt = statSync(join(repositoryRoot, 'studio', 'dist', 'client', 'index.html'), { throwIfNoEntry: false })?.isFile() ?? false;
  const directoryFound = statSync(directory, { throwIfNoEntry: false })?.isDirectory() ?? false;
  const siteFound = directoryFound && (statSync(join(directory, 'site.json'), { throwIfNoEntry: false })?.isFile() ?? false);
  let siteConfig: { url?: string } | undefined;
  if (siteFound) {
    try {
      const data = JSON.parse(readFileSync(join(directory, 'site.json'), 'utf8').replace(/^\uFEFF/, ''));
      if (typeof data?.name === 'string' && data.name.trim()) siteConfig = { url: typeof data.url === 'string' ? data.url : undefined };
    } catch {}
  }
  const siteReady = !!siteConfig;
  const example = isExampleWorkspace(directory);
  const buildReady = supported && siteReady && !astro.length;
  const publicUrl = URL.parse(process.env.CAIRN_SITE_URL || siteConfig?.url || '');
  const publicUrlConfigured = !!publicUrl && ['http:', 'https:'].includes(publicUrl.protocol);
  const ffmpeg = video ? await hasFfmpeg() : undefined;
  return {
    environment: { node: process.version, required, supported, platform: process.platform, arch: process.arch,
      envFileFound: existsSync(join(repositoryRoot, '.env')), missingDependencies: [...astro, ...studio] },
    site: { directory, directoryFound, siteFound, configReadable: siteReady, example },
    preview: { available: !example && buildReady && !studio.length, engineBuilt: entry, studioBuilt, ...(example && { remedy: exampleWorkspaceHint }) },
    build: { available: buildReady && publicUrlConfigured, publicUrlConfigured },
    ...(video && { video: { ffmpeg, remedy: ffmpeg ? undefined : '请安装 FFmpeg 并加入 PATH。' } }),
    remedies: [!supported && `请安装 Node.js ${required}。`,
      !!(astro.length || studio.length) && '请在 Cairn 程序目录运行 npm ci。',
      !siteFound && '请用 --dir 指向已有站点，或先运行 cairn init。',
      siteFound && !siteReady && '请检查 site.json 中的 JSON 和站名。',
      !studioBuilt && '工作台前端尚未构建，首次预览时会自动构建。',
      siteReady && !publicUrlConfigured && '构建公开站需设置有效的公开网址。'].filter(Boolean),
  };
}
