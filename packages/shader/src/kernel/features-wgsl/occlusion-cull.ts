import { composeWgslModules } from '../../wgsl-slice-helpers.js';
import { OCCLUSION_CULL_WGSL_ASSETS } from '../wgsl-slices/occlusion-cull.js';

// --- Occlusion Cull ---
const OCCLUSION_GROUP = 64;
export const OCCLUSION_VISIBLE_WGSL = OCCLUSION_CULL_WGSL_ASSETS['culling/occlusion/visible'];
export const OCCLUSION_STATISTICS_WGSL = OCCLUSION_CULL_WGSL_ASSETS['culling/occlusion/statistics'];

export function buildOcclusionCullWgsl(mode: 'test' | 'draw' | 'retest'): string {
  const draw = mode !== 'test';
  const retest = mode === 'retest';
  return composeWgslModules(
    [
      OCCLUSION_CULL_WGSL_ASSETS['culling/occlusion/draw'],
      draw && OCCLUSION_CULL_WGSL_ASSETS['culling/occlusion/draw-args'],
      OCCLUSION_VISIBLE_WGSL,
      retest
        ? OCCLUSION_CULL_WGSL_ASSETS['culling/occlusion/compute-mode-retest']
        : OCCLUSION_CULL_WGSL_ASSETS['culling/occlusion/compute-build-occlusion-first-test-main'],
    ],
    {
      defines: {
        OCCLUSION_RETEST: retest,
        OCCLUSION_DRAW: mode === 'draw',
      },
      constants: {
        OCCLUSION_GROUP: `${OCCLUSION_GROUP}u`,
      },
    },
  );
}
