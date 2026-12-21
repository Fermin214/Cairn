import { fileURLToPath } from 'node:url';
import { build } from 'rolldown';

await build({
  input: fileURLToPath(new URL('./src/index.ts', import.meta.url)),
  output: { file: fileURLToPath(new URL('./dist/comments-worker.js', import.meta.url)), format: 'esm' },
});
