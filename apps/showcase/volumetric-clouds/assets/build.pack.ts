import type {} from '@forgeax/engine/devkit/plugin-build';
import { definePack } from '@forgeax/engine/pack/source';
import type { Plugin } from '@forgeax/engine/plugin';
import { ok } from '@forgeax/engine/types';
import { PACKAGE_IDS } from './shared/presets.ts';

export const cloudShowcaseBuild: Plugin = {
  name: 'volumetric-clouds/build',
  provide: ['devkitAppOptions'],
  apply(ctx) {
    ctx.provide('devkitAppOptions', {
      configuration: {
        schemaVersion: 1,
        quality: {
          base: { kind: 'preset', preset: 'high' },
        },
        settings: {
          rendering: {
            renderPath: 'forward',
            pbr: true,
          },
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
        module: { specifier: './build.pack.ts', export: 'cloudShowcaseBuild' },
      },
    }),
});
