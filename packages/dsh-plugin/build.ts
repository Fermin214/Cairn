import { build } from 'esbuild';
import { basename, resolve } from 'node:path';

const root = import.meta.dirname;
const checking = process.argv.includes('--check');
const browser = await build({ absWorkingDir: root, entryPoints: ['src/client.ts'], outfile: 'dist/client.js', bundle: true,
  platform: 'browser', format: 'esm', write: false, metafile: true, logLevel: 'silent' });
if (Object.keys(browser.metafile.inputs).some(path => resolve(root, path) !== resolve(root, 'src/client.ts')) ||
  Object.values(browser.metafile.outputs).some(output => output.imports.length)) {
  throw new Error('DSH Client purity gate：侧栏入口只能包含浏览器适配代码');
}
if (!checking) {
  const { mkdirSync, writeFileSync } = await import('node:fs');
  mkdirSync(resolve(root, 'dist'), { recursive: true });
  for (const output of browser.outputFiles) writeFileSync(resolve(root, 'dist', basename(output.path)), output.contents);
  await build({ absWorkingDir: root, entryPoints: ['src/host.ts'], outfile: 'dist/host.js', bundle: true, platform: 'node',
    target: 'node24', format: 'esm', external: ['@deepseek-ai/dsh-tools'] });
}
console.log('DSH Client purity gate passed');
