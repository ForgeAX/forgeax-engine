import { ANALYTIC_FOG_WGSL_ASSETS } from './wgsl-slices/analytic-fog.js';
import { ATMOSPHERE_SKY_WGSL_ASSETS } from './wgsl-slices/atmosphere-sky.js';
import { BAKED_FIELD_WGSL_ASSETS } from './wgsl-slices/baked-field.js';
import { BLOOM_WGSL_ASSETS } from './wgsl-slices/bloom.js';
import { CAPSULE_SHADOW_WGSL_ASSETS } from './wgsl-slices/capsule-shadow.js';
import { CORE_WGSL_ASSETS } from './wgsl-slices/core.js';
import { DEBUG_DRAW_WGSL_ASSETS } from './wgsl-slices/debug-draw.js';
import { DECALS_WGSL_ASSETS } from './wgsl-slices/decals.js';
import { DEFERRED_LIGHTING_WGSL_ASSETS } from './wgsl-slices/deferred-lighting.js';
import { DYNAMIC_GI_COMMON_WGSL_ASSETS } from './wgsl-slices/dynamic-gi-common.js';
import { DYNAMIC_GI_RADIANCE_CACHE_WGSL_ASSETS } from './wgsl-slices/dynamic-gi-radiance-cache.js';
import { DYNAMIC_GI_SCREEN_PROBE_WGSL_ASSETS } from './wgsl-slices/dynamic-gi-screen-probe.js';
import { DYNAMIC_GI_SURFACE_CACHE_WGSL_ASSETS } from './wgsl-slices/dynamic-gi-surface-cache.js';
import { DYNAMIC_GI_TRANSLUCENCY_VOLUME_WGSL_ASSETS } from './wgsl-slices/dynamic-gi-translucency-volume.js';
import { FORWARD_SCREEN_SHADOW_WGSL_ASSETS } from './wgsl-slices/forward-screen-shadow.js';
import { FORWARD_SHADOW_PROJECTION_WGSL_ASSETS } from './wgsl-slices/forward-shadow-projection.js';
import { GTAO_WGSL_ASSETS } from './wgsl-slices/gtao.js';
import { HWRT_DIR_SHADOW_WGSL_ASSETS } from './wgsl-slices/hwrt-dir-shadow.js';
import { HZB_WGSL_ASSETS } from './wgsl-slices/hzb.js';
import { LENS_POST_WGSL_ASSETS } from './wgsl-slices/lens-post.js';
import { LTC_PLANAR_WGSL_ASSETS } from './wgsl-slices/ltc-planar.js';
import { MOTION_BLUR_WGSL_ASSETS } from './wgsl-slices/motion-blur.js';
import { OCCLUSION_CULL_WGSL_ASSETS } from './wgsl-slices/occlusion-cull.js';
import { OIT_WGSL_ASSETS } from './wgsl-slices/oit.js';
import { PBR_SHARED_WGSL_ASSETS } from './wgsl-slices/pbr-shared.js';
import { PLANAR_REFLECTION_WGSL_ASSETS } from './wgsl-slices/planar-reflection.js';
import { POST_SHARED_WGSL_ASSETS } from './wgsl-slices/post-shared.js';
import { SSAO_WGSL_ASSETS } from './wgsl-slices/ssao.js';
import { SSGI_WGSL_ASSETS } from './wgsl-slices/ssgi.js';
import { SSR_WGSL_ASSETS } from './wgsl-slices/ssr.js';
import { STANDARD_MATERIAL_WGSL_ASSETS } from './wgsl-slices/standard-material.js';
import { STANDARD_MATERIAL_LOBES_WGSL_ASSETS } from './wgsl-slices/standard-material-lobes.js';
import { TAA_WGSL_ASSETS } from './wgsl-slices/taa.js';
import { TEMPORAL_UPSCALER_WGSL_ASSETS } from './wgsl-slices/temporal-upscaler.js';
import { VFX_WGSL_ASSETS } from './wgsl-slices/vfx.js';

/** Authoritative externalized WGSL assets for `@forgeax/engine-shader` kernel pipelines. */
export const PIPELINE_WGSL_ASSETS = /*#__PURE__*/ (() =>
  ({
    ...ANALYTIC_FOG_WGSL_ASSETS,
    ...ATMOSPHERE_SKY_WGSL_ASSETS,
    ...BAKED_FIELD_WGSL_ASSETS,
    ...BLOOM_WGSL_ASSETS,
    ...CAPSULE_SHADOW_WGSL_ASSETS,
    ...CORE_WGSL_ASSETS,
    ...DEBUG_DRAW_WGSL_ASSETS,
    ...DECALS_WGSL_ASSETS,
    ...DEFERRED_LIGHTING_WGSL_ASSETS,
    ...FORWARD_SCREEN_SHADOW_WGSL_ASSETS,
    ...FORWARD_SHADOW_PROJECTION_WGSL_ASSETS,
    ...GTAO_WGSL_ASSETS,
    ...HWRT_DIR_SHADOW_WGSL_ASSETS,
    ...HZB_WGSL_ASSETS,
    ...LENS_POST_WGSL_ASSETS,
    ...LTC_PLANAR_WGSL_ASSETS,
    ...DYNAMIC_GI_COMMON_WGSL_ASSETS,
    ...DYNAMIC_GI_RADIANCE_CACHE_WGSL_ASSETS,
    ...DYNAMIC_GI_SCREEN_PROBE_WGSL_ASSETS,
    ...DYNAMIC_GI_SURFACE_CACHE_WGSL_ASSETS,
    ...DYNAMIC_GI_TRANSLUCENCY_VOLUME_WGSL_ASSETS,
    ...MOTION_BLUR_WGSL_ASSETS,
    ...OCCLUSION_CULL_WGSL_ASSETS,
    ...OIT_WGSL_ASSETS,
    ...PBR_SHARED_WGSL_ASSETS,
    ...PLANAR_REFLECTION_WGSL_ASSETS,
    ...POST_SHARED_WGSL_ASSETS,
    ...SSAO_WGSL_ASSETS,
    ...SSGI_WGSL_ASSETS,
    ...SSR_WGSL_ASSETS,
    ...STANDARD_MATERIAL_WGSL_ASSETS,
    ...STANDARD_MATERIAL_LOBES_WGSL_ASSETS,
    ...TAA_WGSL_ASSETS,
    ...TEMPORAL_UPSCALER_WGSL_ASSETS,
    ...VFX_WGSL_ASSETS,
  }) as const)();
