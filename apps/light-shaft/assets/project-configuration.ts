import type {} from '@forgeax/engine/devkit/plugin-build';
import type { Plugin } from '@forgeax/engine/plugin';

export const projectConfiguration: Plugin = {
  name: 'light-shaft/configuration',
  provide: ['devkitAppOptions'],
  apply(ctx) {
    ctx.provide('devkitAppOptions', {
      execution: { workers: { engine: false, render: false } },
      configuration: {
        settings: {
          rendering: {
            renderPath: 'deferred',
            atmosphere: { aerialPerspectiveQuality: 'fast' },
            ambientOcclusion: { enabled: false },
          },
        },
        quality: { base: { kind: 'device-default' } },
      },
    });
  },
};
