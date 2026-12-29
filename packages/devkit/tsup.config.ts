import { defineConfig } from 'tsup';
import { baseTsupConfig, esmChunkCleanup } from '../../config/tsup.base';

export default defineConfig([
  {
    ...baseTsupConfig,
    platform: 'node',
    plugins: esmChunkCleanup('host'),
    loader: { '.svg': 'text' },
    splitting: true,
    external: [/^@forgeax\/engine-devkit\//],
    entry: {
      cli: 'src/cli.ts',
      'preview/index': 'src/preview/index.ts',
      'preview/material': 'src/preview/material.ts',
      'preview/mesh': 'src/preview/mesh.ts',
      'preview/vfx': 'src/preview/vfx.ts',
      'preview/texture': 'src/preview/texture.ts',
      'project/index': 'src/project/index.ts',
      index: 'src/index.ts',
      'desktop-platform': 'src/build/desktop-platform.ts',
      'build-process': 'src/build/build-process.ts',
      'pack-program-host': 'src/build/pack-program-host.ts',
      'plugin-build': 'src/plugin-build.ts',
      'analyze/index': 'src/analyze/index.ts',
      'analyze/types': 'src/analyze/types.ts',
      'analyze/feature-byte-audit': 'src/analyze/feature-byte-audit.ts',
    },
  },
  {
    ...baseTsupConfig,
    platform: 'neutral',
    outDir: 'dist/host',
    splitting: true,
    entry: {
      index: 'src/host/index.ts',
      frontend: 'src/host/frontend.ts',
      backend: 'src/host/backend.ts',
      protocol: 'src/host/protocol.ts',
      transport: 'src/host/transport.ts',
      platform: 'src/host/platform.ts',
      'game-time': 'src/host/game-time.ts',
    },
  },
]);
