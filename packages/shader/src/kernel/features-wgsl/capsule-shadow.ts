import { CAPSULE_SHADOW_WGSL } from '../../embedded-wgsl.js';
import { CAPSULE_SHADOW_WGSL_ASSETS } from '../wgsl-slices/capsule-shadow.js';

// --- Capsule Shadow ---
export const CAPSULE_SHADOW_TILE_SIZE = 16;
export const CAPSULE_SHADOW_TILE_INDEX_CAPACITY = 65536;
export const CAPSULE_SHADOW_TILE_COUNT_BITS = 6;
const CAPSULE_SHADOW_FALLBACK_MAX_CAPSULES = 64;

export function buildCapsuleShadowFallbackWgsl(): string {
  return CAPSULE_SHADOW_WGSL_ASSETS['shadows/capsule/shadow-fallback-uniform']
    .replaceAll('__FX_TPL_0__', String(CAPSULE_SHADOW_FALLBACK_MAX_CAPSULES * 2))
    .replaceAll('__FX_TPL_1__', String(CAPSULE_SHADOW_WGSL))
    .replaceAll('__FX_TPL_2__', String(CAPSULE_SHADOW_FALLBACK_MAX_CAPSULES));
}

export function buildCapsuleShadowWgsl(msaaDepth: boolean): string {
  const depthType = msaaDepth ? 'texture_depth_multisampled_2d' : 'texture_depth_2d';
  const depthDims = msaaDepth
    ? 'vec2<i32>(textureDimensions(t_depth))'
    : 'vec2<i32>(textureDimensions(t_depth, 0))';
  return CAPSULE_SHADOW_WGSL_ASSETS['shadows/capsule/depth-dims']
    .replaceAll('__FX_TPL_0__', String(CAPSULE_SHADOW_WGSL))
    .replaceAll('__FX_TPL_1__', String(depthType))
    .replaceAll('__FX_TPL_2__', String(depthDims))
    .replaceAll('__FX_TPL_3__', String(CAPSULE_SHADOW_TILE_SIZE))
    .replaceAll('__FX_TPL_4__', String(CAPSULE_SHADOW_TILE_SIZE))
    .replaceAll('__FX_TPL_5__', String((1 << CAPSULE_SHADOW_TILE_COUNT_BITS) - 1))
    .replaceAll('__FX_TPL_6__', String(CAPSULE_SHADOW_TILE_COUNT_BITS));
}
