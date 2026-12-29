import { GTAO_SLICE_INTEGRAL_WGSL } from '../../embedded-wgsl.js';
import { GTAO_WGSL_ASSETS } from '../wgsl-slices/gtao.js';

const GTAO_FULLSCREEN_VS = GTAO_WGSL_ASSETS['ao/gtao/fullscreen-vs'];

export type GtaoNormalEncoding = 'view' | 'view-packed' | 'world';

export function gtaoNormalEncodingCode(encoding: GtaoNormalEncoding | undefined): number {
  if (encoding === 'view-packed') return 1;
  if (encoding === 'world') return 2;
  return 0;
}

export function buildGtaoHorizonWgsl(msaaDepth: boolean): string {
  const depthType = msaaDepth ? 'texture_depth_multisampled_2d' : 'texture_depth_2d';
  const depthLoad = 'textureLoad(gtao_depth, clamp(coord, vec2<i32>(0), dims - vec2<i32>(1)), 0)';
  const depthDims = msaaDepth
    ? 'vec2<i32>(textureDimensions(gtao_depth))'
    : 'vec2<i32>(textureDimensions(gtao_depth, 0))';
  return GTAO_WGSL_ASSETS['ao/gtao/depth-dims-load-depth-px']
    .replaceAll('__FX_TPL_0__', String(GTAO_FULLSCREEN_VS))
    .replaceAll('__FX_TPL_1__', String(depthType))
    .replaceAll('__FX_TPL_2__', String(depthLoad))
    .replaceAll('__FX_TPL_3__', String(GTAO_SLICE_INTEGRAL_WGSL))
    .replaceAll('__FX_TPL_4__', String(depthDims));
}

export function buildGtaoDenoiseWgsl(axis: 'horizontal' | 'vertical'): string {
  const isHorizontal = axis === 'horizontal';
  const stepExpr = isHorizontal ? 'vec2<i32>(1, 0)' : 'vec2<i32>(0, 1)';
  const bgReturn = isHorizontal
    ? 'return vec4<f32>(1.0, 1e4, 0.0, 1.0);'
    : 'return vec4<f32>(1.0, 1.0, 1.0, select(1.0, 1e4, u_denoise.params.z > 0.5));';
  const finalReturn = isHorizontal
    ? 'return vec4<f32>(filtered, c_z, 0.0, 1.0);'
    : GTAO_WGSL_ASSETS['ao/gtao/final-return'].trim();
  const historyBindingDecl = isHorizontal
    ? ''
    : '@group(0) @binding(2) var gtao_history: texture_2d<f32>;';
  return GTAO_WGSL_ASSETS['ao/gtao/history-binding-decl']
    .replaceAll('__FX_TPL_0__', String(GTAO_FULLSCREEN_VS))
    .replaceAll('__FX_TPL_1__', String(historyBindingDecl))
    .replaceAll('__FX_TPL_2__', String(bgReturn))
    .replaceAll('__FX_TPL_3__', String(stepExpr))
    .replaceAll('__FX_TPL_4__', String(finalReturn));
}

export const GTAO_DENOISE_H_WGSL = /*#__PURE__*/ buildGtaoDenoiseWgsl('horizontal');
export const GTAO_DENOISE_V_WGSL = /*#__PURE__*/ buildGtaoDenoiseWgsl('vertical');

export function buildGtaoApplyWgsl(msaaDepth: boolean): string {
  const depthType = msaaDepth ? 'texture_depth_multisampled_2d' : 'texture_depth_2d';
  const depthDims = msaaDepth
    ? 'vec2<i32>(textureDimensions(scene_depth))'
    : 'vec2<i32>(textureDimensions(scene_depth, 0))';
  return GTAO_WGSL_ASSETS['ao/gtao/depth-dims-gtao-multi-bounce']
    .replaceAll('__FX_TPL_0__', String(GTAO_FULLSCREEN_VS))
    .replaceAll('__FX_TPL_1__', String(depthType))
    .replaceAll('__FX_TPL_2__', String(depthDims));
}
