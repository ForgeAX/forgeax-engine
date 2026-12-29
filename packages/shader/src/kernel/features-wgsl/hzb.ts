import { DEPTH_PYRAMID_SEED_MSAA_COMPUTE_WGSL } from '../../hzb-wgsl.js';
import { HZB_WGSL_ASSETS } from '../wgsl-slices/hzb.js';

/** Authoritative binding 3 slot for texture_depth_multisampled_2d in MSAA HZB compute seed. */
export const DEPTH_PYRAMID_SEED_MSAA_BINDING = 3;

export const DEPTH_PYRAMID_SEED_MSAA_BINDING3_WGSL = /*#__PURE__*/ (() =>
  DEPTH_PYRAMID_SEED_MSAA_COMPUTE_WGSL.replace(
    '@group(0) @binding(0) var sourceDepthMultisampled : texture_depth_multisampled_2d;',
    HZB_WGSL_ASSETS['culling/depth-pyramid/seed-msaa-binding3'].replaceAll(
      '__FX_TPL_0__',
      String(DEPTH_PYRAMID_SEED_MSAA_BINDING),
    ),
  ))();

const DEPTH_PYRAMID_NDC_VERTEX_WGSL = HZB_WGSL_ASSETS['culling/depth-pyramid/ndc-vertex'];

export function buildDepthPyramidFirstLevelNdcWgsl(msaa: boolean): string {
  return HZB_WGSL_ASSETS['culling/depth-pyramid/fragment']
    .replaceAll('__FX_TPL_0__', String(DEPTH_PYRAMID_NDC_VERTEX_WGSL))
    .replaceAll('__FX_TPL_1__', String(msaa ? 'texture_depth_multisampled_2d' : 'texture_depth_2d'))
    .replaceAll('__FX_TPL_2__', String(msaa ? '' : ', 0'))
    .replaceAll(
      '__FX_TPL_3__',
      String(
        msaa
          ? '      for (var s = 0; s < 4; s++) { farthest = min(farthest, textureLoad(t_depth, vec2<i32>(x, y), s)); }'
          : '      farthest = min(farthest, textureLoad(t_depth, vec2<i32>(x, y), 0));',
      ),
    );
}

export const DEPTH_PYRAMID_NEXT_LEVEL_NDC_WGSL = HZB_WGSL_ASSETS[
  'culling/depth-pyramid/next-level-ndc'
].replaceAll('__FX_TPL_0__', String(DEPTH_PYRAMID_NDC_VERTEX_WGSL));
