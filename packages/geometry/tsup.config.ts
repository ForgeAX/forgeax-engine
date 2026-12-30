import { defineConfig } from 'tsup';
import { baseTsupConfig } from '../../config/tsup.base';

export default defineConfig({
  ...baseTsupConfig,
  splitting: true,
  entry: [
    'src/index.ts',
    'src/skinning/index.ts',
    'src/navmesh/index.ts',
    'src/internal/grid-indices.ts',
  ],
});
