import { defineConfig } from 'tsup';
import { baseTsupConfig } from '../../config/tsup.base';

export default defineConfig({
  ...baseTsupConfig,
  entry: {
    index: 'src/index.ts',
    'node-host-spi': 'src/node-host-spi.ts',
    vite: 'src/vite.ts',
  },
});
