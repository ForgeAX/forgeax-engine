import { defineConfig } from 'tsup';
import { baseTsupConfig, esmChunkCleanup } from '../../config/tsup.base';

export default defineConfig({
  ...baseTsupConfig,
  splitting: true,
  plugins: esmChunkCleanup(),
  entry: {
    index: 'src/index.ts',
    core: 'src/core.ts',
    dom: 'src/dom.ts',
    'inspection-plugin': 'src/inspection-plugin.ts',
    decoder: 'src/decoder.ts',
    'importer/index': 'src/importer/index.ts',
    'authoring/index': 'src/authoring/index.ts',
    'native-bundle': 'src/native-bundle.ts',
    'preview/index': 'src/preview/index.ts',
    'localization/index': 'src/localization/index.ts',
  },
  external: ['@forgeax/engine-types', '@forgeax/engine-plugin', '@forgeax/engine-plugin/core'],
});
