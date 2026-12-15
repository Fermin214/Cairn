import { build } from 'esbuild';
import { basename, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = import.meta.dirname;
const invokedDirectly = process.argv[1] === fileURLToPath(import.meta.url);
const checking = process.argv.includes('--check');

const ALLOWED_CLIENT_EXTERNALS = new Set([
  'react',
  'react/jsx-runtime',
  '@deepseek-ai/dsh-client-ui-primitives',
  '@deepseek-ai/dsh-client-ui-slots',
  '@deepseek-ai/dsh-client-store',
  '@deepseek-ai/cordis',
]);
const ALLOWED_SHARED_CLIENT_INPUTS = new Set([
  resolve(root, '../shared/src/routes.ts'),
  resolve(root, '../shared/src/sections.ts'),
]);

const browser = await build({
  absWorkingDir: root,
  entryPoints: ['src/client.tsx'],
  outfile: 'dist/client.js',
  bundle: true,
  platform: 'browser',
  format: 'cjs',
  jsx: 'automatic',
  loader: { '.svg': 'text' },
  plugins: [{
    name: 'dsh-client-primitives',
    setup(builder) {
      builder.onResolve({ filter: /^@deepseek-ai\/dsh-client-ui-primitives\/client$/ }, () => ({ path: '@deepseek-ai/dsh-client-ui-primitives', external: true }));
    },
  }],
  external: [...ALLOWED_CLIENT_EXTERNALS],
  write: false,
  metafile: true,
  logLevel: 'silent',
});

const badInputs = Object.keys(browser.metafile.inputs).filter(inputPath => {
  if (inputPath === 'icon.svg' || ALLOWED_SHARED_CLIENT_INPUTS.has(resolve(root, inputPath))) return false;
  const rel = relative(resolve(root, 'src'), resolve(root, inputPath)).replaceAll('\\', '/');
  return rel.startsWith('..') || !basename(rel).startsWith('client');
});
const badImports = Object.values(browser.metafile.outputs)
  .flatMap(output => output.imports)
  .filter(imp => !ALLOWED_CLIENT_EXTERNALS.has(imp.path));

if (badInputs.length || badImports.length) {
  throw new Error('DSH Client purity gate：侧栏入口只能包含浏览器适配代码');
}

const rawClientCode = new TextDecoder().decode(browser.outputFiles[0].contents);
export const wrappedClientCode = `window.__ModuleLoader__.load({id:"cairn-dsh-plugin",factory:require=>{var module={exports:{}};var exports=module.exports;\n${rawClientCode}\nreturn module.exports}});\n`;

if (invokedDirectly && !checking) {
  const { mkdirSync, writeFileSync } = await import('node:fs');
  mkdirSync(resolve(root, 'dist'), { recursive: true });
  writeFileSync(resolve(root, 'dist', 'client.js'), wrappedClientCode);
  await build({
    absWorkingDir: root,
    entryPoints: ['src/host.ts'],
    outfile: 'dist/host.js',
    bundle: true,
    platform: 'node',
    target: 'node24',
    format: 'esm',
    external: ['@deepseek-ai/dsh-tools', '@deepseek-ai/schemastery', '@deepseek-ai/cordis'],
  });
}
if (invokedDirectly) console.log('DSH Client purity gate passed');
