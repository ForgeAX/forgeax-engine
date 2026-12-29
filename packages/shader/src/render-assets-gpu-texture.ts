import R_ecs_gpu_texture_env_cube_prefilter from './render-assets/ecs/gpu-texture/env-cube-prefilter.wgsl?raw';
import R_ecs_gpu_texture_env_cube_to_pmrem2d from './render-assets/ecs/gpu-texture/env-cube-to-pmrem2d.wgsl?raw';
import R_ecs_gpu_texture_env_equirect_to_cube from './render-assets/ecs/gpu-texture/env-equirect-to-cube.wgsl?raw';
import R_ecs_gpu_texture_fs_volume_slice_fragment from './render-assets/ecs/gpu-texture/fs-volume-slice-fragment.wgsl?raw';
import R_ecs_gpu_texture_fs_volume_slice_volume_slice_params from './render-assets/ecs/gpu-texture/fs-volume-slice-volume-slice-params.wgsl?raw';
import R_ecs_gpu_texture_fullscreen_vertex from './render-assets/ecs/gpu-texture/fullscreen-vertex.wgsl?raw';
import R_ecs_gpu_texture_proc_blur from './render-assets/ecs/gpu-texture/proc-blur.wgsl?raw';
import R_ecs_gpu_texture_proc_common from './render-assets/ecs/gpu-texture/proc-common.wgsl?raw';
import R_ecs_gpu_texture_proc_directional_warp from './render-assets/ecs/gpu-texture/proc-directional-warp.wgsl?raw';
import R_ecs_gpu_texture_proc_height_to_ao from './render-assets/ecs/gpu-texture/proc-height-to-ao.wgsl?raw';
import R_ecs_gpu_texture_proc_height_to_normal from './render-assets/ecs/gpu-texture/proc-height-to-normal.wgsl?raw';
import R_ecs_gpu_texture_proc_normal_to_curvature from './render-assets/ecs/gpu-texture/proc-normal-to-curvature.wgsl?raw';
import R_ecs_gpu_texture_proc_slope_blur from './render-assets/ecs/gpu-texture/proc-slope-blur.wgsl?raw';
import R_ecs_gpu_texture_proc_studio_env from './render-assets/ecs/gpu-texture/proc-studio-env.wgsl?raw';
import R_ecs_gpu_texture_proc_toksvig_mip from './render-assets/ecs/gpu-texture/proc-toksvig-mip.wgsl?raw';
import R_ecs_gpu_texture_volume_rgba8_unpack from './render-assets/ecs/gpu-texture/volume-rgba8-unpack.wgsl?raw';
import R_ecs_gpu_texture_volume_unpack from './render-assets/ecs/gpu-texture/volume-unpack.wgsl?raw';

export const RENDER_GPU_TEXTURE_WGSL_ASSETS = {
  'ecs/gpu-texture/env-cube-prefilter': R_ecs_gpu_texture_env_cube_prefilter,
  'ecs/gpu-texture/env-cube-to-pmrem2d': R_ecs_gpu_texture_env_cube_to_pmrem2d,
  'ecs/gpu-texture/env-equirect-to-cube': R_ecs_gpu_texture_env_equirect_to_cube,
  'ecs/gpu-texture/fs-volume-slice-fragment': R_ecs_gpu_texture_fs_volume_slice_fragment,
  'ecs/gpu-texture/fs-volume-slice-volume-slice-params':
    R_ecs_gpu_texture_fs_volume_slice_volume_slice_params,
  'ecs/gpu-texture/fullscreen-vertex': R_ecs_gpu_texture_fullscreen_vertex,
  'ecs/gpu-texture/proc-blur': R_ecs_gpu_texture_proc_blur,
  'ecs/gpu-texture/proc-common': R_ecs_gpu_texture_proc_common,
  'ecs/gpu-texture/proc-directional-warp': R_ecs_gpu_texture_proc_directional_warp,
  'ecs/gpu-texture/proc-height-to-ao': R_ecs_gpu_texture_proc_height_to_ao,
  'ecs/gpu-texture/proc-height-to-normal': R_ecs_gpu_texture_proc_height_to_normal,
  'ecs/gpu-texture/proc-normal-to-curvature': R_ecs_gpu_texture_proc_normal_to_curvature,
  'ecs/gpu-texture/proc-slope-blur': R_ecs_gpu_texture_proc_slope_blur,
  'ecs/gpu-texture/proc-studio-env': R_ecs_gpu_texture_proc_studio_env,
  'ecs/gpu-texture/proc-toksvig-mip': R_ecs_gpu_texture_proc_toksvig_mip,
  'ecs/gpu-texture/volume-rgba8-unpack': R_ecs_gpu_texture_volume_rgba8_unpack,
  'ecs/gpu-texture/volume-unpack': R_ecs_gpu_texture_volume_unpack,
} as const;

/** Seamless periodic texture-load helpers for GPU texture-generator raster passes. */
export const GPU_TEXTURE_PROC_COMMON_WGSL = R_ecs_gpu_texture_proc_common;

/** Built-in engine GPU procedural texture filter modules resolved by `EcsGpuTextureSync`. */
export const GPU_TEXTURE_BUILTIN_FILTERS: Readonly<Record<string, string>> = {
  'forgeax::proc-slope-blur': R_ecs_gpu_texture_proc_slope_blur,
  'forgeax::proc-blur': R_ecs_gpu_texture_proc_blur,
  'forgeax::proc-directional-warp': R_ecs_gpu_texture_proc_directional_warp,
  'forgeax::proc-height-to-normal': R_ecs_gpu_texture_proc_height_to_normal,
  'forgeax::proc-height-to-ao': R_ecs_gpu_texture_proc_height_to_ao,
  'forgeax::proc-normal-to-curvature': R_ecs_gpu_texture_proc_normal_to_curvature,
  'forgeax::proc-studio-env': R_ecs_gpu_texture_proc_studio_env,
  'forgeax::proc-toksvig-mip': R_ecs_gpu_texture_proc_toksvig_mip,
};
