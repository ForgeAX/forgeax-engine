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
    // WebGPU device adapter for replay and GPU test fixtures. No renderer imports it.
    'src/webgpu-adapter/index.ts',
    // Headless no-op device for structural tests of recording and device-taking code.
    'src/null-adapter/index.ts',
    'src/protocol/gzip.ts',
    'src/protocol/gzip-node.ts',
  ],
  external: [
    '#tape-gzip',
    'node:zlib',
    '@forgeax/engine-rhi',
    '@forgeax/engine-types',
    '@forgeax/engine-platform',
    '@webgpu/types',
  ],
});
