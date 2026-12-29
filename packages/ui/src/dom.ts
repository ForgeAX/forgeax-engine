import { type DescribedPlugin, definePlugin, type Plugin } from '@forgeax/engine-plugin/core';
import { mountUi } from './mount.js';

/** Service exposed by {@link uiDomPlugin} for DOM mounting and CSS resource projection. */
export interface UiDomService {
  readonly mount: typeof mountUi;
}

declare module '@forgeax/engine-plugin/core' {
  interface CoreContextServices {
    uiBackend?: UiDomService;
  }
}

/** Fine-grained Host plugin providing browser DOM mounting, shadow roots, and CSS bridging. */
export const uiDomPlugin: DescribedPlugin<Plugin.Object> = /*#__PURE__*/ definePlugin(
  {
    id: 'forgeax.ui.dom',
    displayName: 'UI DOM Backend',
    realm: 'host',
    capabilities: ['dom'],
    fallbackGroup: 'ui-backend',
    priority: 100,
    origin: 'engine',
    summary: 'Browser DOM mounting, shadow roots, and CSS resource bridge.',
  },
  {
    name: 'forgeax.ui.dom',
    provide: 'uiBackend',
    apply(ctx) {
      ctx.provide('uiBackend', { mount: mountUi });
    },
  },
);
