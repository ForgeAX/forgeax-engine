import { defineConfig } from 'tsup';
import { baseTsupConfig } from '../../config/tsup.base';

export default defineConfig({
  ...baseTsupConfig,
  entry: {
    index: 'src/index.ts',
    'desktop/index': 'src/desktop/index.ts',
    'native-cabi': 'src/native-cabi.ts',
    'kernel-module-packaged': 'src/kernel-module-packaged.ts',
    'kernel-module-native': 'src/kernel-module-native.ts',
  },
  external: [
    '@forgeax/engine-native-runtime',
    '@forgeax/engine-native-runtime/cabi',
    '@forgeax/engine-rhi-debug',
    '@forgeax/engine-shader',
    '@forgeax/engine-shader/kernel-srp',
    '@forgeax/engine-types',
    '@forgeax/engine-render-wasm',
    '@forgeax/engine-render-kernel/kernel-module-runtime',
    '@webgpu/types',
    'node:fs',
    'node:fs/promises',
    'node:module',
    'node:process',
    'node:url',
    'node:path',
  ],
});
