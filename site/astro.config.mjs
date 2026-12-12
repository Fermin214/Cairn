import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'astro/config';
import { unified } from '@astrojs/markdown-remark';
import sitemap from '@astrojs/sitemap';
import expressiveCode from 'astro-expressive-code';
import { contentDirectory, loadContent } from '@cairn/shared';
import { editingPreview } from './preview-vite.mjs';
import { mediaFigures } from './src/lib/media-figures.ts';

const envFile = fileURLToPath(new URL('../.env', import.meta.url));
const previewDrafts = process.env.CAIRN_PREVIEW_DRAFTS === '1';
if (existsSync(envFile)) process.loadEnvFile(envFile);
const directory = contentDirectory();
if (previewDrafts && process.send) process.once('disconnect', () => process.exit(0));

export default defineConfig({
  output: 'static',
  trailingSlash: 'ignore',
  integrations: [
    {
      name: 'cairn-content',
      hooks: {
        'astro:build:done': ({ dir, pages }) => {
          const table = join(directory, 'redirects.json');
          if (!existsSync(table)) return;
          const paths = new Set(pages.map(({ pathname }) => `/${pathname.replace(/\/$/, '')}/`));
          const redirects = Object.entries(JSON.parse(readFileSync(table, 'utf8'))).flatMap(([from, to]) => {
            if (!/^\/(?:[\p{L}\p{N}_%.-]+\/)+$/u.test(from) || from.split('/').some(part => part === '.' || part === '..') || paths.has(from) || !paths.has(to)) return [];
            return [`${encodeURI(from).replace(/%25(?=[0-9a-f]{2})/gi, '%')} ${to} 301`];
          });
          if (redirects.length) writeFileSync(new URL('_redirects', dir), `${redirects.join('\n')}\n`);
        },
        'astro:config:setup': ({ command, updateConfig }) => {
          const includeDrafts = command === 'dev' && previewDrafts;
          let snapshot = loadContent(directory, { includeDrafts });
          const site = snapshot.site;
          if (command === 'build' && !site.url) throw new Error('site.json：请先设置公开主站域名');
          updateConfig({
            site: site.url || undefined,
            devToolbar: { enabled: !includeDrafts },
            markdown: { processor: unified({ rehypePlugins: [function figures() {
              return tree => mediaFigures({ ...(snapshot ??= loadContent(directory, { includeDrafts })), includeDrafts })(tree);
            }] }) },
            vite: {
              plugins: includeDrafts ? [editingPreview(directory, () => { snapshot = undefined; })] : [],
              define: {
                __CAIRN_CONTENT_DIR__: JSON.stringify(directory),
                __CAIRN_INCLUDE_DRAFTS__: JSON.stringify(includeDrafts),
              },
            },
          });
        },
      },
    },
    expressiveCode({
      themes: ['github-light', 'github-dark'],
      customizeTheme(theme) {
        const dark = theme.type === 'dark';
        const foreground = dark ? '#E7E4DC' : '#222724';
        theme.colors['editor.foreground'] = foreground;
        theme.colors['editor.background'] = dark ? '#1B221E' : '#F2F0E9';
        theme.fg = foreground;
        theme.bg = theme.colors['editor.background'];
        theme.settings = [
          { settings: { foreground } },
          { scope: ['keyword', 'storage'], settings: { foreground: dark ? '#7EB09B' : '#2F5E4E' } },
          { scope: ['string', 'constant'], settings: { foreground: dark ? '#C9856D' : '#A65E46' } },
          { scope: ['comment'], settings: { foreground: dark ? '#96A099' : '#69706B', fontStyle: 'italic' } },
        ];
      },
      useDarkModeMediaQuery: false,
      themeCssSelector: theme => `[data-theme='${theme.type}']`,
      styleOverrides: {
        borderRadius: 'var(--radius-sm)',
        borderColor: 'var(--ink-ghost)',
        codeBackground: 'color-mix(in srgb, var(--surface) 35%, var(--bg))',
        codeFontFamily: 'var(--font-mono)',
        codeFontSize: '13px',
        codeLineHeight: '1.72',
        codePaddingBlock: '18px',
        codePaddingInline: '20px',
        uiFontFamily: 'var(--font-mono)',
        uiFontSize: '12px',
        uiPaddingBlock: '10px',
        uiPaddingInline: '16px',
        frames: {
          editorBackground: 'color-mix(in srgb, var(--surface) 35%, var(--bg))',
          editorTabBarBackground: 'color-mix(in srgb, var(--surface) 74%, var(--bg))',
          editorActiveTabBackground: 'transparent',
          editorTabBarBorderBottomColor: 'var(--ink-ghost)',
          editorActiveTabForeground: 'var(--ink-muted)',
          editorActiveTabIndicatorBottomColor: 'transparent',
          editorActiveTabIndicatorTopColor: 'transparent',
          editorTabBorderRadius: '0',
          shadowColor: 'transparent',
        },
      },
    }),
    sitemap({ i18n: { defaultLocale: 'zh', locales: { zh: 'zh-CN', en: 'en' } } }),
  ],
});
