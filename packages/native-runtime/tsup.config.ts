import { copyFileSync, mkdirSync } from 'node:fs';
import { defineConfig } from 'tsup';
import { baseTsupConfig } from '../../config/tsup.base';

export default defineConfig({
  ...baseTsupConfig,
  entry: {
    index: 'src/index.ts',
    batch: 'src/batch.ts',
    cabi: 'src/cabi.ts',
  },
  async onSuccess() {
    mkdirSync('dist', { recursive: true });
    copyFileSync('src/abi.generated.d.ts', 'dist/abi.generated.d.ts');
  },
});
