import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { fileURLToPath } from 'node:url';

export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: { '@codemirror/language-data': fileURLToPath(new URL('./src/client/components/code-languages.ts', import.meta.url)) },
  },
  build: {
    outDir: 'dist/client',
    rolldownOptions: {
      output: { codeSplitting: { groups: [{ name: 'markdown-ast', test: /\/packages\/shared\/src\/markdown\.ts$/ }] } },
    },
  },
});
