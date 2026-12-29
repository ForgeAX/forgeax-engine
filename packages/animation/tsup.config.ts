import { defineConfig } from 'tsup';
import { baseTsupConfig, esmChunkCleanup } from '../../config/tsup.base';

export default defineConfig({
  ...baseTsupConfig,
  splitting: true,
  plugins: esmChunkCleanup(),
  entry: {
    index: 'src/index.ts',
    'target-id': 'src/target-id.ts',
    'animated-bounds': 'src/animated-bounds.ts',
    'skeletal-motion': 'src/skeletal-motion.ts',
    'spline-ik': 'src/spline-ik.ts',
    visibility: 'src/visibility.ts',
    clip: 'src/clip.ts',
    skeletal: 'src/skeletal.ts',
    morph: 'src/morph.ts',
  },
  external: ['@forgeax/engine-plugin', '@forgeax/engine-plugin/core'],
});
