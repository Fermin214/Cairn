import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  build: {
    outDir: 'dist/client',
    rolldownOptions: {
      output: { codeSplitting: { groups: [{ name: 'markdown-ast', test: /\/packages\/shared\/src\/markdown\.ts$/ }] } },
    },
  },
});
