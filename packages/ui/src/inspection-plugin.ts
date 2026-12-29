import { type DescribedPlugin, definePlugin, type Plugin } from '@forgeax/engine-plugin/core';
import { inspectUi } from './inspection.js';

/** Service exposed by {@link uiInspectionPlugin} for bounded DOM/shadow UI inspection. */
export interface UiInspectionService {
  readonly inspect: typeof inspectUi;
}

declare module '@forgeax/engine-plugin/core' {
  interface CoreContextServices {
    uiInspection?: UiInspectionService;
  }
}

/** Fine-grained Host plugin providing dev UI inspection without pulling authoring/i18n. */
export const uiInspectionPlugin: DescribedPlugin<Plugin.Object> = /*#__PURE__*/ definePlugin(
  {
    id: 'forgeax.ui.inspection',
    displayName: 'UI Inspection',
    realm: 'host',
    capabilities: ['dom'],
    origin: 'engine',
    summary: 'Bounded synchronous DOM/shadow UI tree inspection for dev tools.',
  },
  {
    name: 'forgeax.ui.inspection',
    provide: 'uiInspection',
    apply(ctx) {
      ctx.provide('uiInspection', { inspect: inspectUi });
    },
  },
);
