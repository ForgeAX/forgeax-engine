import type {} from '@forgeax/engine/devkit/plugin-build';
import type { Plugin } from '@forgeax/engine/plugin';

/** Project policy is declared before the generated Host creates engine services. */
export const projectConfiguration: Plugin = {
  name: 'tide-gate/configuration',
  provide: ['devkitAppOptions'],
  apply(ctx) {
    ctx.provide('devkitAppOptions', {
      configuration: {
        quality: { base: { kind: 'device-default' } },
        // The full procedural harbor carries 162 cooked meshes, textures, and water shader
        // closures in its initial baseline publication, exceeding the default 256 MiB budget.
        settings: { execution: { renderPublicationTransferBudgetBytes: 768 * 1024 * 1024 } },
      },
    });
  },
};
