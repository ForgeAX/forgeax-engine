import type {} from '@forgeax/engine/devkit/plugin-build';
import { definePack } from '@forgeax/engine/pack/source';
import type { Plugin } from '@forgeax/engine/plugin';
import { DEFAULT_STANDARD_PROFILE } from '@forgeax/engine/render';
import { ok } from '@forgeax/engine/types';
import { PACKAGE_IDS, SANCTUM_DEFAULT_TARGET_PIXELS_PER_EDGE } from './shared/presets.ts';

export const sanctumShowcaseBuild: Plugin = {
  name: 'cluster-lod-sanctum/build',
  provide: ['devkitAppOptions'],
  apply(ctx) {
    ctx.provide('devkitAppOptions', {
      execution: {
        workers: {
          engine: false,
          render: false,
          kernels: false,
        },
      },
      standardProfile: {
        ...DEFAULT_STANDARD_PROFILE,
        renderPath: 'deferred',
    gbufferFormat: 'default',
    ambientOcclusion: { enabled: false, method: 'gtao' },
        visibilityBuffer: true,
        clusterLod: {
          enabled: true,
          targetPixelsPerEdge: SANCTUM_DEFAULT_TARGET_PIXELS_PER_EDGE,
        },
      },
    });
  },
};

export default definePack({
  schemaVersion: '2.0.0',
  plugins: true,
  packageId: PACKAGE_IDS.build,
  build: () =>
    ok({
      'plugin/build': {
        kind: 'plugin',
        module: { specifier: './build.pack.ts', export: 'sanctumShowcaseBuild' },
      },
    }),
});
