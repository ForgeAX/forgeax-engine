import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDefaultCloudCookers } from '@forgeax/engine/devkit';
import { createStandaloneRuntimeAssetBinding } from '@forgeax/engine-types';
import { pluginPack } from '@forgeax/engine-vite-plugin-pack';
import { withRhiDebug } from '../../shared/src/rhi-debug-vite-preset';

const here = dirname(fileURLToPath(import.meta.url));

export default withRhiDebug({
  here,
  rootDepth: 3,
  port: 4173,
  extraPlugins: [
    pluginPack({
      roots: [resolve(here, 'assets')],
      importers: [],
      cookers: createDefaultCloudCookers(),
      runtimeBinding: createStandaloneRuntimeAssetBinding('hello-ssr'),
    }),
  ],
  materialPackages: [resolve(here, 'src/ssr-reflection.pack.json')],
});
