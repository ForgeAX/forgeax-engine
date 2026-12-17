import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';

const here = dirname(fileURLToPath(import.meta.url));
const monorepoRoot = resolve(here, '..', '..');

export default defineConfig({
  base: './',
  assetsInclude: ['**/*.wasm', '**/*.ttf', '**/*.TTF'],
  server: {
    headers: {
      'Cache-Control': 'no-store',
    },
    watch: {
      usePolling: true,
      interval: 250,
    },
    fs: {
      allow: [monorepoRoot],
    },
  },
  preview: {
    host: '127.0.0.1',
    port: 4179,
  },
  build: {
    target: 'esnext',
    assetsInlineLimit: 4096,
    rollupOptions: {
      input: {
        main: resolve(here, 'index.html'),
      },
    },
  },
});
