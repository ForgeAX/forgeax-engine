// Water for an App: pass `appWater` as `createApp` option `water`, and return it as `water`
// from an execution bootstrap entry, so each realm installs it. An App without it loads no
// water module, draws no water and refuses water content.

import type { RenderFeature } from '@forgeax/engine-render';
import {
  createWaterInfoSourceFeature,
  createWaterUnderwaterFeature,
  kernelWater,
} from './render.js';
import { installWaterRenderWorld, waterScenePlugin } from './scene.js';

export const appWater = Object.freeze({
  /** The World install: water systems, asset decoders and the render source. */
  plugin: waterScenePlugin,
  /** What a kernel render host draws and simulates for water. */
  kernel: kernelWater,
  /** Features an Engine Worker publishes when a render Worker owns the Renderer. */
  sourceFeatures: (): RenderFeature<unknown>[] => [
    createWaterInfoSourceFeature(),
    createWaterUnderwaterFeature(),
  ],
  /** The reconcile a render Worker runs on the World it receives. */
  receivedWorld: installWaterRenderWorld,
});
