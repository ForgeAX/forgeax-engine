import { TAA_WGSL_ASSETS } from '../wgsl-slices/taa.js';

export function buildTaaResolveWgsl(msaaDepth: boolean): string {
  const depthType = msaaDepth ? 'texture_depth_multisampled_2d' : 'texture_depth_2d';
  const depthDims = msaaDepth
    ? 'vec2<i32>(textureDimensions(t_depth))'
    : 'vec2<i32>(textureDimensions(t_depth, 0))';
  return TAA_WGSL_ASSETS['post/taa/depth-dims']
    .replaceAll('__FX_TPL_0__', String(depthType))
    .replaceAll('__FX_TPL_1__', String(depthDims));
}
