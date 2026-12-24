import { defineConfig } from 'tsup';
import { baseTsupConfig } from '../../config/tsup.base';

export default defineConfig({
  ...baseTsupConfig,
  entry: {
    index: 'src/index.ts',
    core: 'src/core.ts',
    tools: 'src/tools.ts',
    asset: 'src/asset-entry.ts',
  },
  external: ['@forgeax/engine-ecs', '@forgeax/engine-types'],
});
