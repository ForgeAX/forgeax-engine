import { type DescribedPlugin, definePlugin, type Plugin } from '@forgeax/engine-plugin/core';
import { createUiLoader, type UiLoader } from './loader.js';

/** Service exposed by {@link uiCorePlugin} for DOM-free UI document loading and validation. */
export interface UiCoreService {
  readonly createLoader: () => UiLoader;
}

declare module '@forgeax/engine-plugin/core' {
  interface CoreContextServices {
    uiLoader?: UiCoreService;
  }
}

/** Fine-grained DOM-free plugin providing portable UI document loading and validation. */
export const uiCorePlugin: DescribedPlugin<Plugin.Object> = /*#__PURE__*/ definePlugin(
  {
    id: 'forgeax.ui.core',
    displayName: 'UI Core',
    realm: 'shared',
    origin: 'engine',
    summary: 'Portable UI document loader and validation core (DOM-free).',
  },
  {
    name: 'forgeax.ui.core',
    provide: 'uiLoader',
    apply(ctx) {
      ctx.provide('uiLoader', { createLoader: createUiLoader });
    },
  },
);
