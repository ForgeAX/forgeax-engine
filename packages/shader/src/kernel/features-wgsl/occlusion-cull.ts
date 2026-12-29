import { OCCLUSION_CULL_WGSL_ASSETS } from '../wgsl-slices/occlusion-cull.js';
import { POST_SHARED_WGSL_ASSETS } from '../wgsl-slices/post-shared.js';

// --- Occlusion Cull ---
const OCCLUSION_GROUP = 64;
export const OCCLUSION_VISIBLE_WGSL = OCCLUSION_CULL_WGSL_ASSETS['culling/occlusion/visible'];
export const OCCLUSION_STATISTICS_WGSL = OCCLUSION_CULL_WGSL_ASSETS['culling/occlusion/statistics'];

function buildOcclusionFirstTestMainWgsl(draw: boolean): string {
  return OCCLUSION_CULL_WGSL_ASSETS['culling/occlusion/compute-build-occlusion-first-test-main']
    .replaceAll('__FX_TPL_0__', String(OCCLUSION_GROUP))
    .replaceAll(
      '__FX_TPL_1__',
      String(draw ? POST_SHARED_WGSL_ASSETS['post/shared/build-occlusion-first-test-main'] : ''),
    );
}

export function buildOcclusionCullWgsl(mode: 'test' | 'draw' | 'retest'): string {
  const draw = mode !== 'test';
  return OCCLUSION_CULL_WGSL_ASSETS['culling/occlusion/draw']
    .replaceAll(
      '__FX_TPL_0__',
      String(
        mode === 'retest'
          ? '@group(0) @binding(4) var t_first: texture_2d<f32>;'
          : '@group(0) @binding(4) var t_verdict: texture_storage_2d<rgba8unorm, write>;',
      ),
    )
    .replaceAll(
      '__FX_TPL_1__',
      String(draw ? OCCLUSION_CULL_WGSL_ASSETS['culling/occlusion/draw-args'] : ''),
    )
    .replaceAll('__FX_TPL_2__', String(OCCLUSION_VISIBLE_WGSL))
    .replaceAll(
      '__FX_TPL_3__',
      String(
        mode === 'retest'
          ? OCCLUSION_CULL_WGSL_ASSETS['culling/occlusion/compute-mode-retest'].replaceAll(
              '__FX_TPL_0__',
              String(OCCLUSION_GROUP),
            )
          : buildOcclusionFirstTestMainWgsl(mode === 'draw'),
      ),
    );
}
