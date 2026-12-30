import { defineConfig } from 'tsup';
import { baseTsupConfig } from '../../config/tsup.base';

export default defineConfig({
  ...baseTsupConfig,
  splitting: true,
  entry: {
    index: 'src/index.ts',
    poly: 'src/poly.ts',
    geometry: 'src/geometry.ts',
    wasm: 'src/wasm.ts',
    'wasm-poly': 'src/wasm-poly.ts',
    'wasm-auto': 'src/wasm-auto.ts',
  },
  external: [
    '@forgeax/modeling-kernel/wasm',
    '@forgeax/modeling-kernel/wasm/poly',
  ],
  clean: false,
});
