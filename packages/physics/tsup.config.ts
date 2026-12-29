import { defineConfig } from 'tsup';
import { baseTsupConfig, esmChunkCleanup } from '../../config/tsup.base';

export default defineConfig({
  ...baseTsupConfig,
  splitting: true,
  plugins: esmChunkCleanup(),
  entry: {
    index: 'src/index.ts',
    rapier: 'src/rapier.ts',
    'rigid-body': 'src/rigid-body.ts',
    character: 'src/character.ts',
    joints: 'src/joints.ts',
    query: 'src/query.ts',
    debug: 'src/debug.ts',
  },
  external: [
    '@forgeax/engine-ecs',
    '@forgeax/engine-math',
    '@forgeax/engine-plugin',
    '@forgeax/engine-plugin/core',
    '@forgeax/engine-scene',
    '@forgeax/engine-types',
  ],
});
