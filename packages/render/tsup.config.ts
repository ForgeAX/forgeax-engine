import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { defineConfig } from 'tsup';
import { baseTsupConfig } from '../../config/tsup.base';

export default defineConfig({
  ...baseTsupConfig,
  entry: [
    'src/index.ts', 'src/debug-draw/index.ts',
    'src/authoring.ts',
    'src/debug-view/index.ts',
    'src/internal.ts',
    'src/temporal/index.ts',
    'src/assembly/backend-contract.ts',
    'src/host-contract.ts',
    'src/host-data.ts',
    'src/kernel/index.ts',
    'src/tasks.ts',
    'src/cloud/plugin.ts',
    'src/cluster-lod/plugin.ts',
    'src/glyph/index.ts',
  ],
  splitting: true,
  esbuildPlugins: [{ name: 'wgsl-source', setup(build) {
    build.onLoad({ filter: /\.wgsl\?raw$/ }, async ({ path }) => ({ contents: await readFile(path.slice(0, -4), 'utf8'), loader: 'text' }));
    build.onResolve({ filter: /\.wgsl\?raw$/ }, ({ path, resolveDir }) => ({ path: resolve(resolveDir, path) }));
  } }],
  // Keep ECS/math identity shared with host worlds. Bundling a second ECS
  // copy makes component tokens incomparable and manifests as a silent
  // render-system-no-camera failure in real app consumers.
  external: [
    '@forgeax/engine-ecs',
    '@forgeax/engine-assets-runtime',
    '@forgeax/engine-math',
    '@forgeax/engine-pack',
    '@forgeax/engine-render-kernel',
  ],
});
