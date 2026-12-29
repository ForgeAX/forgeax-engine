import { RENDER_CLOUD_WGSL_ASSETS } from './render-assets-cloud.js';
import { RENDER_CORE_WGSL_ASSETS } from './render-assets-core.js';
import {
  GPU_TEXTURE_BUILTIN_FILTERS,
  GPU_TEXTURE_PROC_COMMON_WGSL,
  RENDER_GPU_TEXTURE_WGSL_ASSETS,
} from './render-assets-gpu-texture.js';
import { RENDER_MEDIUM_SURFACE_WGSL_ASSETS } from './render-assets-medium-surface.js';
import { RENDER_SDF_WGSL_ASSETS } from './render-assets-sdf.js';
import { RENDER_TERRAIN_WGSL_ASSETS } from './render-assets-terrain.js';

export { GPU_TEXTURE_BUILTIN_FILTERS, GPU_TEXTURE_PROC_COMMON_WGSL };

/** Authoritative externalized `.wgsl` assets composed from domain slices. */
export const RENDER_WGSL_ASSETS = /*#__PURE__*/ (() =>
  ({
    ...RENDER_CORE_WGSL_ASSETS,
    ...RENDER_CLOUD_WGSL_ASSETS,
    ...RENDER_MEDIUM_SURFACE_WGSL_ASSETS,
    ...RENDER_GPU_TEXTURE_WGSL_ASSETS,
    ...RENDER_TERRAIN_WGSL_ASSETS,
    ...RENDER_SDF_WGSL_ASSETS,
  }) as const)();
