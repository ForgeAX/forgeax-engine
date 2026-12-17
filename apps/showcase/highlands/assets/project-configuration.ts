import type {} from '@forgeax/engine/devkit/plugin-build';
import type { Plugin } from '@forgeax/engine/plugin';

/** Project policy is declared before the generated Host creates engine services. */
export const projectConfiguration: Plugin = {
  name: 'game-3d/configuration',
  provide: ['devkitAppOptions'],
  apply(ctx) {
    ctx.provide('devkitAppOptions', {
      configuration: { // The first draw publication carries every mesh and texture of the scene to the render Worker;
      // with the rover's atlases it passes the default 256 MB.
      settings: { rendering: { renderPath: 'deferred' }, execution: { renderPublicationTransferBudgetBytes: 768 * 1024 * 1024 } }, quality: { base: { kind: 'device-default' } } },
    });
  },
};
