import { defineConfig } from 'tsup';
import { baseTsupConfig } from '../../config/tsup.base';

export default defineConfig({
  ...baseTsupConfig,
  entry: [
    'src/index.ts',
    'src/ktx2.ts',
    'src/zstd.ts',
    'src/zstd-wasm.ts',
    'src/basis-transcoder.ts',
    'src/native-host.ts',
    'src/encode/index.ts',
    'src/basis-browser.ts',
  ],
  external: ['@forgeax/engine-codec/basis-factory'],
});
