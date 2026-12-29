import { defineConfig } from 'tsup';
import { baseTsupConfig, esmChunkCleanup } from '../../config/tsup.base';

export default defineConfig({
  ...baseTsupConfig,
  splitting: true,
  plugins: esmChunkCleanup(),
  entry: {
    index: 'src/index.ts',
    backend: 'src/backend.ts',
    'wasm-browser': 'src/wasm-browser.ts',
    native: 'src/native.ts',
    'solver-worker-entry': 'src/solver-worker-entry.ts',
  },
  external: [
    '@forgeax/engine-physics-rapier3d/wasm-runtime',
    '../pkg/rapier-native.mjs',
    '../pkg/rapier.mjs',
    '../pkg/rapier-simd.mjs',
    '@forgeax/engine-ecs',
    '@forgeax/engine-math',
    '@forgeax/engine-physics',
    '@forgeax/engine-plugin',
    '@forgeax/engine-plugin/core',
    '@forgeax/engine-types',
  ],
});
