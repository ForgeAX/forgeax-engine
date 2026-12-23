import { kernelWater as rawKernelWater } from './render/kernel-water.js';
import { withWaterRenderWorldPublication } from './render/world-publication.js';

export const kernelWater = withWaterRenderWorldPublication(rawKernelWater);

export {
  type CreateKernelWater,
  inspectWaterRenderCapabilities,
  type KernelWater,
  type KernelWaterFrame,
  type KernelWaterHost,
  KernelWaterSystems,
  type KernelWaterUnderwaterStatus,
  type WaterGpuExecutionMode,
  type WaterRenderCapabilities,
  type WaterRenderCapabilityInput,
  type WaterRenderCapabilityTier,
} from './render/kernel-water.js';
export {
  OCEAN_PATCH_DEFAULTS,
  WATER_OCEAN_FFT_KERNEL_FEATURE,
  type WaterOceanFftConfig,
} from './render/ocean-fft-kernel-feature.js';
export {
  OCEAN_PATCH_WORLD_CONFIG,
  type WaterOceanFftWorldConfig,
  type WaterOceanFftWorldState,
} from './render/water-ocean-sync.js';
