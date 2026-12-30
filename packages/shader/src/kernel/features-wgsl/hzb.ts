import { DEPTH_PYRAMID_SEED_MSAA_COMPUTE_WGSL } from '../../hzb-wgsl.js';
import { composeWgslModules } from '../../wgsl-slice-helpers.js';
import { HZB_WGSL_ASSETS } from '../wgsl-slices/hzb.js';

/** Authoritative binding 3 slot for texture_depth_multisampled_2d in MSAA HZB compute seed. */
export const DEPTH_PYRAMID_SEED_MSAA_BINDING = 3;

export const DEPTH_PYRAMID_SEED_MSAA_BINDING3_WGSL = /*#__PURE__*/ (() =>
  DEPTH_PYRAMID_SEED_MSAA_COMPUTE_WGSL.replace(
    '@group(0) @binding(0) var sourceDepthMultisampled : texture_depth_multisampled_2d;',
    `@group(0) @binding(${DEPTH_PYRAMID_SEED_MSAA_BINDING}) var sourceDepthMultisampled : texture_depth_multisampled_2d;`,
  ))();

const DEPTH_PYRAMID_NDC_VERTEX_WGSL = HZB_WGSL_ASSETS['culling/depth-pyramid/ndc-vertex'];

export function buildDepthPyramidFirstLevelNdcWgsl(msaa: boolean): string {
  return composeWgslModules(
    [DEPTH_PYRAMID_NDC_VERTEX_WGSL, HZB_WGSL_ASSETS['culling/depth-pyramid/fragment']],
    { defines: { MSAA_DEPTH: msaa } },
  );
}

export const DEPTH_PYRAMID_NEXT_LEVEL_NDC_WGSL = composeWgslModules([
  DEPTH_PYRAMID_NDC_VERTEX_WGSL,
  HZB_WGSL_ASSETS['culling/depth-pyramid/next-level-ndc'],
]);
