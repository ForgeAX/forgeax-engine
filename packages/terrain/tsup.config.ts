import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { defineConfig } from 'tsup';
import { baseTsupConfig } from '../../config/tsup.base';

export default defineConfig({
  ...baseTsupConfig,
  splitting: true,
  entry: ['src/index.ts', 'src/cook.ts', 'src/assets.ts', 'src/render.ts'],
  esbuildPlugins: [
    {
      name: 'wgsl-source',
      setup(build) {
        build.onLoad({ filter: /\.wgsl\?raw$/ }, async ({ path }) => ({
          contents: await readFile(path.slice(0, -4), 'utf8'),
          loader: 'text',
        }));
        build.onResolve({ filter: /\.wgsl\?raw$/ }, ({ path, resolveDir }) => ({
          path: resolve(resolveDir, path),
        }));
      },
    },
  ],
  external: [
    '@forgeax/engine-ecs',
    '@forgeax/engine-assets-runtime',
    '@forgeax/engine-render',
    '@forgeax/engine-render-kernel',
    '@forgeax/engine-codec',
    '@forgeax/engine-pack',
    '@forgeax/engine-scene',
  ],
});
