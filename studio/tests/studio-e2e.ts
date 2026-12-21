import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { articles } from './e2e/articles.ts';
import { gallery } from './e2e/gallery.ts';
import { canvasNavigation, homePreview } from './e2e/home-preview.ts';
import { notesGames } from './e2e/notes-games.ts';
import { publishRetry, settingsPublish } from './e2e/settings-publish.ts';
import { workspace, workspaceStartup } from './e2e/workspace.ts';

const suites = { articles, gallery, 'notes-games': notesGames, 'home-preview': homePreview, 'canvas-navigation': canvasNavigation,
  'settings-publish': settingsPublish, 'publish-retry': publishRetry, workspace, 'workspace-startup': workspaceStartup };
const filter = process.argv.slice(2);
for (const name of filter) {
  if (!Object.hasOwn(suites, name)) throw new Error(`未知套件：${name}。可选：${Object.keys(suites).join('、')}`);
}
const selected = Object.entries(suites).filter(([name]) => !filter.length || filter.includes(name));
const concurrency = Number(process.env.CAIRN_E2E_CONCURRENCY ?? 2);
if (!Number.isInteger(concurrency) || concurrency < 1) throw new Error('CAIRN_E2E_CONCURRENCY 必须是正整数');
const cachedBrowser = join(homedir(), '.cache', 'ms-playwright', 'chromium_headless_shell-1248', 'chrome-headless-shell-linux64', 'chrome-headless-shell');
const browser = await chromium.launch({ executablePath: process.env.CAIRN_BROWSER_PATH ?? (existsSync(cachedBrowser) ? cachedBrowser : undefined) });
const failed = new Map<string, unknown>();
let next = 0;
let total = 0;
try {
  await Promise.all(Array.from({ length: Math.min(concurrency, selected.length) }, async () => {
    while (next < selected.length) {
      const [name, run] = selected[next++];
      const start = performance.now();
      let captureCount = 0;
      try {
        const result = await run(browser);
        captureCount = result.captureCount;
        if (result.failure) failed.set(name, result.failure.error);
      } catch (error) {
        failed.set(name, error);
      }
      total += captureCount;
      console.log(`[${name}] ${failed.has(name) ? '失败' : '通过'}，${((performance.now() - start) / 1000).toFixed(1)} 秒，${captureCount} 个截图检查点`);
    }
  }));
} finally {
  await browser.close();
}
if (failed.size) {
  for (const [name, error] of failed) console.error(`[${name}]`, error);
  process.exitCode = 1;
} else {
  console.log(`Local Studio：${selected.length} 个套件通过，${total} 个截图检查点，控制台 0 个意外错误，横向溢出 0。`);
}
