import { SSGI_WGSL_ASSETS } from '../wgsl-slices/ssgi.js';

// --- SSGI ---
// Single-authority WGSL builders for native Screen-Space Global Illumination (SSGI):
//   - Pass 1 (Trace): SSILVB 32-bit visibility bitmask AO (@location(0)) + 1-bounce diffuse GI (@location(1))
//     * Automatic Standard-Z & Reverse-Z depth handling (zero hardcoded sky-depth assumption)
//     * Non-MSAA (`texture_depth_2d`) & 4x MSAA (`texture_depth_multisampled_2d`) variants
//     * Optional HZB depth-pyramid mip-selected sampling (linear-view-distance & raw-device-depth modes)
//     * Portable across WebGPU/Dawn, Metal, DX12, Vulkan without `rg11b10ufloat-renderable` or `textureGather`
//   - Pass 2 (Temporal): Optional motion-vector / camera-reprojection MRT temporal filter with 3x3 variance clamp
//   - Pass 3 (Apply): Multi-bounce AO + diffuse indirect GI composite into scene HDR color

const SSGI_FULLSCREEN_VS = SSGI_WGSL_ASSETS['reflections/ssgi/fullscreen-vs'];

export interface BuildSsgiTraceWgslOptions {
  readonly msaaDepth: boolean;
  readonly hasHzb: boolean;
}

function buildHzbSamplingHelpers(hasHzb: boolean): string {
  if (!hasHzb) {
    return SSGI_WGSL_ASSETS['reflections/ssgi/sample-step-view-pos'];
  }

  return SSGI_WGSL_ASSETS['reflections/ssgi/reconstruct-view-pos-from-linear-dist'];
}

export function buildSsgiTraceWgsl(options: BuildSsgiTraceWgslOptions): string {
  const depthType = options.msaaDepth ? 'texture_depth_multisampled_2d' : 'texture_depth_2d';
  const depthDims = options.msaaDepth
    ? 'vec2<i32>(textureDimensions(t_depth))'
    : 'vec2<i32>(textureDimensions(t_depth, 0))';
  const hzbHelpers = buildHzbSamplingHelpers(options.hasHzb);

  return SSGI_WGSL_ASSETS['reflections/ssgi/hzb-helpers']
    .replaceAll('__FX_TPL_0__', String(SSGI_FULLSCREEN_VS))
    .replaceAll('__FX_TPL_1__', String(depthType))
    .replaceAll('__FX_TPL_2__', String(hzbHelpers))
    .replaceAll('__FX_TPL_3__', String(depthDims));
}

export function buildSsgiTemporalWgsl(msaaDepth: boolean): string {
  const depthType = msaaDepth ? 'texture_depth_multisampled_2d' : 'texture_depth_2d';
  const depthDims = msaaDepth
    ? 'vec2<i32>(textureDimensions(t_depth))'
    : 'vec2<i32>(textureDimensions(t_depth, 0))';

  return SSGI_WGSL_ASSETS['reflections/ssgi/depth-dims']
    .replaceAll('__FX_TPL_0__', String(SSGI_FULLSCREEN_VS))
    .replaceAll('__FX_TPL_1__', String(depthType))
    .replaceAll('__FX_TPL_2__', String(depthDims));
}

export function buildSsgiApplyWgsl(): string {
  return SSGI_WGSL_ASSETS['reflections/ssgi/multi-bounce-ao'].replaceAll(
    '__FX_TPL_0__',
    String(SSGI_FULLSCREEN_VS),
  );
}
