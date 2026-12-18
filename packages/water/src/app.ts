import type { RenderFeature } from '@forgeax/engine-render';
import { kernelWater } from './render.js';
import { installWaterRenderWorld, waterScenePlugin } from './scene.js';

export const appWater = Object.freeze({
  /** The World install: water systems, asset decoders and the render source. */
  plugin: waterScenePlugin,
  /** What a kernel render host draws and simulates for water. */
  kernel: kernelWater,
  /** Engine Worker publishes no legacy WaterInfo/Underwater RenderFeature duplicates. */
  sourceFeatures: (): RenderFeature<unknown>[] => [],
  /** The reconcile a render Worker runs on the World it receives. */
  receivedWorld: installWaterRenderWorld,
});
