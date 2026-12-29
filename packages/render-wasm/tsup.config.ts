import { defineConfig } from 'tsup';
import { baseTsupConfig } from '../../config/tsup.base';

export default defineConfig({
  ...baseTsupConfig,
  entry: [
    'src/index.ts',
    'src/webgpu.ts',
    'src/webgl2.ts',
    'src/composer.ts',
    'src/native-host.ts',
  ],
  // wasm-pack outputs `pkg/**/render_wasm.js` at build time; tsup must not bundle
  // them (resolved relative to dist/*.mjs by Node or a browser host at import time).
  external: [
    '../pkg/render_wasm.js',
    '../pkg/webgpu/render_wasm.js',
    '../pkg/webgl2/render_wasm.js',
    '../pkg/composer/render_wasm.js',
  ],
});
