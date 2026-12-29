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
    'wasm-solid': 'src/wasm-solid.ts',
    'wasm-auto': 'src/wasm-auto.ts',
  },
  external: [
    '@forgeax/modeling-kernel/wasm',
    '@forgeax/modeling-kernel/wasm/poly',
    '@forgeax/modeling-kernel/wasm/solid',
  ],
  clean: false,
});
