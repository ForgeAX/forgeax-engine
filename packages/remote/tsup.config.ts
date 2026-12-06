import { defineConfig } from 'tsup';
import { baseTsupConfig } from '../../config/tsup.base';

export default defineConfig({
  ...baseTsupConfig,
  entry: [
    'src/index.ts',
    'src/server.ts',
    'src/execute.ts',
    'src/introspect.ts',
  ],
  // Shared chunks keep one RemoteError class across entries, so `instanceof`
  // holds when a script throws an error built from another sub-path.
  splitting: true,
  external: ['@forgeax/engine-runtime', '@forgeax/engine-ecs', '@forgeax/engine-gltf', '@forgeax/engine-image', '@forgeax/engine-pack', 'ws', 'node:vm', 'node:util'],
});
