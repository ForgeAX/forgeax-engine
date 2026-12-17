import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { defineConfig, type Options } from 'tsup';
import { baseTsupConfig } from '../../config/tsup.base';

/**
 * Reads a workspace package from its source entry. Package builds run in no fixed order, so
 * a bundle that inlines another package cannot read that package's build output.
 */
const workspaceSources: NonNullable<Options['esbuildPlugins']>[number] = {
  name: 'workspace-sources',
  setup(build) {
    build.onResolve({ filter: /^@forgeax\/engine-/ }, ({ path }) => {
      const [, name, subpath = ''] = /^@forgeax\/engine-([^/]+)(\/.*)?$/.exec(path) ?? [];
      const directory = fileURLToPath(new URL(`../${name}/`, import.meta.url));
      const manifest = JSON.parse(readFileSync(`${directory}package.json`, 'utf8'));
      const built: string = manifest.exports[`.${subpath}`].import;
      return { path: directory + built.replace('./dist/', 'src/').replace(/\.mjs$/, '.ts') };
    });
  },
};

export default defineConfig([
  {
    ...baseTsupConfig,
    entry: {
      index: 'src/index.ts',
      internal: 'src/internal.ts',
      caustics: 'src/caustics.ts',
      scene: 'src/scene.ts',
      render: 'src/render.ts',
      app: 'src/app.ts',
    },
    splitting: true,
    // Native ESM browser hosts may disable Vite dependency discovery.
    noExternal: ['cdt2d'],
  },
  {
    ...baseTsupConfig,
    // Physics imports this module by URL inside its solver Worker; `scene/water-buoyancy.ts`
    // names it beside its own chunk. An application bundler copies or inlines the file
    // without resolving its specifiers and without its map, so it carries everything it
    // imports and names no map.
    entry: { 'water-buoyancy-solver': 'src/scene/water-buoyancy-solver.ts' },
    splitting: false,
    sourcemap: false,
    noExternal: [/.*/],
    esbuildPlugins: [workspaceSources],
  },
]);
