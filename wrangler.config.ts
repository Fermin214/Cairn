import { defineWranglerConfig } from 'wrangler/experimental-config';

export default defineWranglerConfig({ assetsDirectory: './site/dist', types: { generate: false } });
