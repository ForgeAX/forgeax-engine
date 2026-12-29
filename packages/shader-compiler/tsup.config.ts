import { resolve } from 'node:path';
import { defineConfig } from 'tsup';
import { baseTsupConfig } from '../../config/tsup.base';

const nagaDir = resolve(import.meta.dirname, 'src/naga');

export default defineConfig([
  {
    ...baseTsupConfig,
    // Portable cross-browser / Node wrapper over @forgeax/engine-render-wasm raw naga bindings.
    entry: { 'naga/index': 'src/naga/index.ts' },
    target: 'esnext',
    external: [
      '@forgeax/engine-shader',
      '@forgeax/engine-render-wasm',
      '@forgeax/engine-render-wasm/composer',
      '@forgeax/engine-types',
      '@webgpu/types',
    ],
  },
  {
    ...baseTsupConfig,
    // index main entry re-exports errors / reflection; tsup walks the dependency graph and auto-compiles submodules.
    entry: { index: 'src/index.ts', program: 'src/program.ts' },
    // top-level await + wasm-bindgen ESM loading (plan-strategy §S-5) requires esnext target.
    target: 'esnext',
    external: [
      '@forgeax/engine-shader-compiler/naga',
      '@forgeax/engine-shader',
      '@forgeax/engine-render-wasm',
      '@forgeax/engine-render-wasm/composer',
      '@forgeax/engine-types',
      '@webgpu/types',
    ],
    esbuildPlugins: [
      {
        name: 'externalize-naga-subpath',
        setup(build) {
          build.onResolve({ filter: /^\..*\/naga(?:\/index(?:\.js)?)?$/ }, (args) => {
            if (args.importer.startsWith(nagaDir)) return undefined;
            return { path: '@forgeax/engine-shader-compiler/naga', external: true };
          });
        },
      },
    ],
  },
]);
