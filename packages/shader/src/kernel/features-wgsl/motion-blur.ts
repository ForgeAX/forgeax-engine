import { composeWgslModules } from '../../wgsl-slice-helpers.js';
import { MOTION_BLUR_WGSL_ASSETS } from '../wgsl-slices/motion-blur.js';

// --- Motion Blur ---
export const MOTION_BLUR_MAX_OBJECTS = 32;
export const MOTION_BLUR_TILE_GRID_DIM = 16;
export const MOTION_BLUR_TILE_COUNT = MOTION_BLUR_TILE_GRID_DIM * MOTION_BLUR_TILE_GRID_DIM;

const MOTION_BLUR_UNIFORM_CONSTANTS = {
  MOTION_BLUR_MAX_OBJECTS: `${MOTION_BLUR_MAX_OBJECTS}u`,
  MOTION_BLUR_TILE_MASK_VEC4_COUNT: `${MOTION_BLUR_TILE_COUNT / 4}u`,
} as const;

const MOTION_BLUR_HELPER_CONSTANTS = {
  ...MOTION_BLUR_UNIFORM_CONSTANTS,
  MOTION_BLUR_TILE_GRID_DIM: `${MOTION_BLUR_TILE_GRID_DIM}u`,
} as const;

export function buildMotionBlurTileMaxWgsl(msaaDepth: boolean): string {
  return composeWgslModules(
    [
      MOTION_BLUR_WGSL_ASSETS['post/motion-blur/uniform-header'],
      MOTION_BLUR_WGSL_ASSETS['post/motion-blur/depth-dims-velocity'],
      MOTION_BLUR_WGSL_ASSETS['post/motion-blur/read-tile-mask'],
    ],
    {
      defines: { MOTION_BLUR_CONSTANTS: true, MSAA_DEPTH: msaaDepth },
      constants: MOTION_BLUR_HELPER_CONSTANTS,
    },
  );
}

export function buildMotionBlurNeighborMaxWgsl(): string {
  return composeWgslModules(
    [
      MOTION_BLUR_WGSL_ASSETS['post/motion-blur/uniform-header'],
      MOTION_BLUR_WGSL_ASSETS['post/motion-blur/fragment'],
    ],
    {
      defines: { MOTION_BLUR_CONSTANTS: true },
      constants: MOTION_BLUR_UNIFORM_CONSTANTS,
    },
  );
}

export function buildMotionBlurGatherWgsl(msaaDepth: boolean): string {
  return composeWgslModules(
    [
      MOTION_BLUR_WGSL_ASSETS['post/motion-blur/uniform-header'],
      MOTION_BLUR_WGSL_ASSETS['post/motion-blur/depth-dims-fragment'],
      MOTION_BLUR_WGSL_ASSETS['post/motion-blur/read-tile-mask'],
    ],
    {
      defines: { MOTION_BLUR_CONSTANTS: true, MSAA_DEPTH: msaaDepth },
      constants: MOTION_BLUR_HELPER_CONSTANTS,
    },
  );
}
