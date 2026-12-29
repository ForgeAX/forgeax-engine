import { MOTION_BLUR_WGSL_ASSETS } from '../wgsl-slices/motion-blur.js';

// --- Motion Blur ---
export const MOTION_BLUR_MAX_OBJECTS = 32;
export const MOTION_BLUR_TILE_GRID_DIM = 16;
export const MOTION_BLUR_TILE_COUNT = MOTION_BLUR_TILE_GRID_DIM * MOTION_BLUR_TILE_GRID_DIM;
const MOTION_BLUR_UNIFORM_HEADER_WGSL = MOTION_BLUR_WGSL_ASSETS['post/motion-blur/uniform-header']
  .replaceAll('__FX_TPL_0__', String(MOTION_BLUR_MAX_OBJECTS))
  .replaceAll('__FX_TPL_1__', String(MOTION_BLUR_MAX_OBJECTS))
  .replaceAll('__FX_TPL_2__', String(MOTION_BLUR_TILE_COUNT / 4));

function buildMotionBlurHelpersWgsl(): string {
  return MOTION_BLUR_WGSL_ASSETS['post/motion-blur/read-tile-mask']
    .replaceAll('__FX_TPL_0__', String(MOTION_BLUR_TILE_GRID_DIM))
    .replaceAll('__FX_TPL_1__', String(MOTION_BLUR_TILE_GRID_DIM - 1))
    .replaceAll('__FX_TPL_2__', String(MOTION_BLUR_TILE_GRID_DIM));
}

export function buildMotionBlurTileMaxWgsl(msaaDepth: boolean): string {
  const depthType = msaaDepth ? 'texture_depth_multisampled_2d' : 'texture_depth_2d';
  const depthDims = msaaDepth
    ? 'vec2<i32>(textureDimensions(t_depth))'
    : 'vec2<i32>(textureDimensions(t_depth, 0))';
  return MOTION_BLUR_WGSL_ASSETS['post/motion-blur/depth-dims-velocity']
    .replaceAll('__FX_TPL_0__', String(MOTION_BLUR_UNIFORM_HEADER_WGSL))
    .replaceAll('__FX_TPL_1__', String(depthType))
    .replaceAll('__FX_TPL_2__', String(buildMotionBlurHelpersWgsl()))
    .replaceAll('__FX_TPL_3__', String(depthDims));
}

export function buildMotionBlurNeighborMaxWgsl(): string {
  return MOTION_BLUR_WGSL_ASSETS['post/motion-blur/fragment'].replaceAll(
    '__FX_TPL_0__',
    String(MOTION_BLUR_UNIFORM_HEADER_WGSL),
  );
}

export function buildMotionBlurGatherWgsl(msaaDepth: boolean): string {
  const depthType = msaaDepth ? 'texture_depth_multisampled_2d' : 'texture_depth_2d';
  const depthDims = msaaDepth
    ? 'vec2<i32>(textureDimensions(t_depth))'
    : 'vec2<i32>(textureDimensions(t_depth, 0))';
  return MOTION_BLUR_WGSL_ASSETS['post/motion-blur/depth-dims-fragment']
    .replaceAll('__FX_TPL_0__', String(MOTION_BLUR_UNIFORM_HEADER_WGSL))
    .replaceAll('__FX_TPL_1__', String(depthType))
    .replaceAll('__FX_TPL_2__', String(buildMotionBlurHelpersWgsl()))
    .replaceAll('__FX_TPL_3__', String(depthDims));
}
