import { defineConfig } from 'cf/config';

export default defineConfig({ worker: {
  name: process.env.CAIRN_WORKER ?? 'cairn',
  compatibilityDate: '2026-12-10',
  assets: { htmlHandling: 'force-trailing-slash', notFoundHandling: '404-page' },
} });
