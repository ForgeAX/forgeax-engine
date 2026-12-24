import { cp } from 'node:fs/promises';
import { resolve } from 'node:path';
import { defineConfig } from 'tsup';
import { baseTsupConfig } from '../../config/tsup.base';

export default defineConfig([
  {
    ...baseTsupConfig,
    clean: false,
    entry: {
      index: 'src/index.ts',
      internal: 'src/internal.ts',
      content: 'src/content.ts',
      caustics: 'src/caustics.ts',
      scene: 'src/scene.ts',
      render: 'src/render.ts',
      app: 'src/app.ts',
    },
    splitting: true,
    // Native ESM browser hosts may disable Vite dependency discovery.
    noExternal: ['cdt2d'],
    async onSuccess() {
      await cp(resolve('src/caustics/shaders'), resolve('dist/caustics/shaders'), {
        recursive: true,
      });
    },
  },
]);
