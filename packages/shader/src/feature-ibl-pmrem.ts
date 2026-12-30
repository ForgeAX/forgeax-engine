export { IBL_PREFILTER_PMREM_WGSL } from './kernel/wgsl-slices/ibl-pmrem-slice.js';
export {
  computeEnvPmremMipCount,
  PMREM_CUBE_UV_MIN_WIDTH_UNIT,
  PMREM_DEFAULT_FACES_PER_STEP,
  type PrefilteredEnvCubemapResult,
  pmremCubeUvExtent,
  prefilterEnvironmentCubemapRgb32f,
  prefilterEnvironmentCubemapRgba16f,
} from './kernel-frame/env-pmrem.js';
