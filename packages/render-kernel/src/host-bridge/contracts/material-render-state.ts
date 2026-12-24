import type { MaterialRenderState } from '@forgeax/engine-types';
import { definedProps } from './gpu-resource.js';
export function isReflectedTransform(world: Float32Array, offset = 0): boolean {
  const a = world[offset] ?? 0,
    b = world[offset + 4] ?? 0,
    c = world[offset + 8] ?? 0;
  const d = world[offset + 1] ?? 0,
    e = world[offset + 5] ?? 0,
    f = world[offset + 9] ?? 0;
  const g = world[offset + 2] ?? 0,
    h = world[offset + 6] ?? 0,
    i = world[offset + 10] ?? 0;
  return a * (e * i - h * f) - b * (d * i - g * f) + c * (d * h - g * e) < 0;
}
const REVERSED_DEPTH_COMPARE: Record<GPUCompareFunction, GPUCompareFunction> = {
  never: 'never',
  less: 'greater',
  equal: 'equal',
  'less-equal': 'greater-equal',
  greater: 'less',
  'not-equal': 'not-equal',
  'greater-equal': 'less-equal',
  always: 'always',
};
export function materialDepthStencil(
  format: GPUTextureFormat,
  state?: MaterialRenderState,
): GPUDepthStencilState {
  return definedProps({
    format,
    depthWriteEnabled: state?.depthWriteEnabled ?? true,
    depthCompare: REVERSED_DEPTH_COMPARE[state?.depthCompare ?? 'less'],
    depthBias: state?.depthBias === undefined ? undefined : -state.depthBias,
    depthBiasSlopeScale:
      state?.depthBiasSlopeScale === undefined ? undefined : -state.depthBiasSlopeScale,
    depthBiasClamp: state?.depthBiasClamp === undefined ? undefined : -state.depthBiasClamp,
    stencilFront: state?.stencil,
    stencilBack: state?.stencil,
    stencilReadMask: state?.stencilReadMask,
    stencilWriteMask: state?.stencilWriteMask,
  });
}
export function shadowCasterRenderState(state: MaterialRenderState = {}): MaterialRenderState {
  return definedProps({
    cullMode: state.cullMode ?? 'back',
    frontFace: state.frontFace,
    depthBias: state.depthBias,
    depthBiasSlopeScale: state.depthBiasSlopeScale,
    depthBiasClamp: state.depthBiasClamp,
  });
}
