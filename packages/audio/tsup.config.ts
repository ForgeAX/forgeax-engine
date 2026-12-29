import { defineConfig } from 'tsup';
import { baseTsupConfig, esmChunkCleanup } from '../../config/tsup.base';

export default defineConfig({
  ...baseTsupConfig,
  splitting: true,
  plugins: esmChunkCleanup(),
  entry: {
    index: 'src/index.ts',
    internal: 'src/internal.ts',
    core: 'src/core.ts',
    spatial: 'src/spatial.ts',
    'sound-cue-plugin': 'src/sound-cue-plugin.ts',
    'assets/audio-decoder': 'src/assets/audio-decoder.ts',
    'webaudio/index': 'src/webaudio/index.ts',
    'importer/index': 'src/importer/index.ts',
  },
  external: ['@forgeax/engine-plugin', '@forgeax/engine-plugin/core'],
});
