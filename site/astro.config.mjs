import { fileURLToPath } from 'node:url';
import { defineConfig } from 'astro/config';

export default defineConfig({
  output: 'server',
  outDir: './dist-ssr',
  trailingSlash: 'ignore',
  devToolbar: { enabled: false },
  integrations: [{
    name: 'cairn-engine',
    hooks: {
      'astro:config:done': ({ setAdapter }) => setAdapter({
        name: 'cairn-engine',
        entrypointResolution: 'auto',
        serverEntrypoint: fileURLToPath(new URL('./src/entry.ts', import.meta.url)),
        supportedAstroFeatures: { serverOutput: 'stable', sharpImageService: 'stable' },
      }),
    },
  }],
});
