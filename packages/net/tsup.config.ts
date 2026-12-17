import { defineConfig } from 'tsup';
import { baseTsupConfig } from '../../config/tsup.base';

export default defineConfig({
  ...baseTsupConfig,
  splitting: true,
  entry: {
    index: 'src/index.ts',
    'websocket/browser': 'src/websocket/browser.ts',
    'websocket/node': 'src/websocket/node.ts',
  },
  external: ['@forgeax/engine-ecs', '@forgeax/engine-plugin', '@forgeax/engine-types', 'ws'],
});
