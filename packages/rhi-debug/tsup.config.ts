import { defineConfig } from 'tsup';
import { baseTsupConfig } from '../../config/tsup.base';

export default defineConfig({
  ...baseTsupConfig,
  // Bundle the portable CommonJS codec for native-ESM browser hosts. Keep
  // its package condition external until the consumer selects its realm.
  noExternal: ['pako'],
  entry: [
    'src/index.ts',
    'src/browser.ts',
    'src/vite/index.ts',
    'src/protocol/gzip.ts',
    'src/protocol/gzip-node.ts',
  ],
  external: [
    '#tape-gzip',
    'node:crypto',
    'node:fs/promises',
    'node:path',
    'node:zlib',
    'vite',
    '@forgeax/engine-types',
    '@forgeax/engine-platform',
    '@webgpu/types',
  ],
});
