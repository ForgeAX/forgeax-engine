// The render realm of Water: what a kernel host and a renderer take to draw water. A host
// without `kernelWater` draws no water surface and runs no water simulation feature. The
// library entry (`@forgeax/engine-water`) has no render code, so cookers and tools load it
// without the render packages.
export {
  inspectWaterRenderCapabilities,
  type WaterRenderCapabilities,
} from './render/capabilities.js';
export { KernelWaterSystems, kernelWater } from './render/kernel-water.js';
export { waterGerstnerSurfaceBindings } from './render/surface-source.js';
export {
  createWaterUnderwaterFeature,
  WATER_UNDERWATER_FEATURE_IDENTITY,
} from './render/underwater-feature.js';
export { createWaterInfoSourceFeature } from './render/water-info-feature.js';
export {
  WATER_INFO_FEATURE_IDENTITY,
  type WaterInfoPublicationInput,
} from './render/water-info-publication-work.js';
