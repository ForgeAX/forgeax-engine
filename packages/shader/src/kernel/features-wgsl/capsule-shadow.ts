import { CAPSULE_SHADOW_WGSL } from '../../embedded-wgsl.js';
import { composeWgslModules } from '../../wgsl-slice-helpers.js';
import { CAPSULE_SHADOW_WGSL_ASSETS } from '../wgsl-slices/capsule-shadow.js';

// --- Capsule Shadow ---
export const CAPSULE_SHADOW_TILE_SIZE = 16;
export const CAPSULE_SHADOW_TILE_INDEX_CAPACITY = 65536;
export const CAPSULE_SHADOW_TILE_COUNT_BITS = 6;
const CAPSULE_SHADOW_FALLBACK_MAX_CAPSULES = 64;

export function buildCapsuleShadowFallbackWgsl(): string {
  return composeWgslModules(
    [CAPSULE_SHADOW_WGSL, CAPSULE_SHADOW_WGSL_ASSETS['shadows/capsule/shadow-fallback-uniform']],
    {
      defines: { CAPSULE_SHADOW_CONSTANTS: true },
      constants: {
        CAPSULE_SHADOW_FALLBACK_MAX_CAPSULES: `${CAPSULE_SHADOW_FALLBACK_MAX_CAPSULES}u`,
        CAPSULE_SHADOW_FALLBACK_MAX_CAPSULE_VECS: `${CAPSULE_SHADOW_FALLBACK_MAX_CAPSULES * 2}u`,
      },
    },
  );
}

export function buildCapsuleShadowWgsl(msaaDepth: boolean): string {
  return composeWgslModules(
    [CAPSULE_SHADOW_WGSL, CAPSULE_SHADOW_WGSL_ASSETS['shadows/capsule/depth-dims']],
    {
      defines: { MSAA_DEPTH: msaaDepth },
      constants: {
        CAPSULE_SHADOW_TILE_SIZE: `${CAPSULE_SHADOW_TILE_SIZE}u`,
        CAPSULE_SHADOW_TILE_COUNT_MASK: `${(1 << CAPSULE_SHADOW_TILE_COUNT_BITS) - 1}u`,
        CAPSULE_SHADOW_TILE_COUNT_BITS: `${CAPSULE_SHADOW_TILE_COUNT_BITS}u`,
      },
    },
  );
}
