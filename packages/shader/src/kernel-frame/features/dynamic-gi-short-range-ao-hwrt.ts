// `DynamicGiShortRangeAOHardwareRayTracing` helper module.
// Provides shader registration, mutual-exclusion gating, dispatch sizing, and RenderGraph pass
// wiring for Hardware Ray-Traced Short-Range AO + Bent Normal (`short-range-ao-hwrt.wgsl`).
// Runs mutually exclusively with screen-space `short-range-ao.wgsl`, writing the identical
// RGBA16F `shortAoRaw` target (`.xy = oct_encode(bent_normal)`, `.z = short_ao`, `.w = cam_dist`)
// so `gi-resolve.wgsl` and `composite-v2.wgsl` consume both paths transparently.

import { WGSL_DYNAMIC_GI_SHORT_RANGE_AO_HWRT } from '../../kernel/dynamic-gi-wgsl.js';
import type {
  KernelAssetApi,
  KernelGraphTextureHandle,
  KernelGraphTextureViewHandle,
  KernelRenderGraphBuilderLike,
} from '../kernel-interfaces.js';
import type { BindingSetId, KernelError, Result, ShaderProgramId } from '../kernel-primitives.js';
import type { KernelStandardPipelineFrame } from '../types.js';
import { resolveRenderDims } from './dynamic-gi-uniforms.js';

/** default: default 0. */
export const DYNAMIC_GI_SHORT_RANGE_AO_HWRT_DEFAULT_ENABLED = false;

/** Static `@group(0)` binding slots declared and consumed by `short-range-ao-hwrt.wgsl`. */
export const DYNAMIC_GI_SHORT_RANGE_AO_HWRT_BINDINGS = {
  ubo: 0,
  depth: 1,
  normal: 2,
  sceneTlas: 3,
  outShortAo: 4,
} as const;

export type DynamicGiShortRangeAoDownsampleFactor = 1 | 2;

export interface DynamicGiShortRangeAoHwrtHandles {
  readonly depthView: KernelGraphTextureViewHandle;
  readonly gbufNormal: KernelGraphTextureHandle;
  readonly shortAoRaw: KernelGraphTextureHandle;
}

export interface DynamicGiShortRangeAoHwrtPassContext {
  readonly name: string;
  readonly shader: ShaderProgramId;
  readonly isViewActive: (frame: KernelStandardPipelineFrame) => boolean;
  readonly isHwrtShortAoEnabled: (frame: KernelStandardPipelineFrame) => boolean;
  readonly getDownsampleFactor: () => DynamicGiShortRangeAoDownsampleFactor;
  readonly getUbo: () => { readonly offset: number; readonly length: number };
  readonly handles: DynamicGiShortRangeAoHwrtHandles;
}

/** Registers the `short-range-ao-hwrt` compute shader program. */
export function registerDynamicGiShortRangeAoHwrtShader(
  assets: KernelAssetApi,
  name: string,
): Result<ShaderProgramId, KernelError> {
  return assets.registerShaderProgram({
    code: WGSL_DYNAMIC_GI_SHORT_RANGE_AO_HWRT,
    computeEntryPoint: 'cs_main',
    layoutFamilyId: 0,
    label: `${name}.short-ao-hwrt`,
  });
}

/** Destroys a previously registered `short-range-ao-hwrt` shader program. */
export function destroyDynamicGiShortRangeAoHwrtShader(
  assets: KernelAssetApi,
  shader: ShaderProgramId,
): void {
  assets.destroyShaderProgram(shader);
}

/** Computes 8x8 workgroup dispatch counts matching `shortAoRaw` dimensions for 1x1 or 2x2 downsample. */
export function computeDynamicGiShortRangeAoGroups(
  frame: KernelStandardPipelineFrame,
  downsampleFactor: DynamicGiShortRangeAoDownsampleFactor,
): readonly [number, number] {
  const { rw, rh } = resolveRenderDims(frame);
  if (downsampleFactor === 1) {
    return [Math.ceil(rw / 8), Math.ceil(rh / 8)];
  }
  return [Math.ceil(((rw + 1) >>> 1) / 8), Math.ceil(((rh + 1) >>> 1) / 8)];
}

/** Mutual-exclusion predicate for the screen-space `short-ao` pass. */
export function shouldRunScreenSpaceShortRangeAo(
  isViewActive: (frame: KernelStandardPipelineFrame) => boolean,
  isHwrtShortAoEnabled: (frame: KernelStandardPipelineFrame) => boolean,
  frame: KernelStandardPipelineFrame,
): boolean {
  return isViewActive(frame) && !isHwrtShortAoEnabled(frame);
}

/** Mutual-exclusion predicate for the hardware ray-traced `short-ao-hwrt` pass. */
export function shouldRunHwrtShortRangeAo(
  isViewActive: (frame: KernelStandardPipelineFrame) => boolean,
  isHwrtShortAoEnabled: (frame: KernelStandardPipelineFrame) => boolean,
  frame: KernelStandardPipelineFrame,
): boolean {
  return isViewActive(frame) && isHwrtShortAoEnabled(frame);
}

/**
 * Adds the `short-ao-hwrt` RenderGraph compute pass writing `handles.shortAoRaw`.
 * Gate the sibling screen-space `short-ao` pass with `shouldRunScreenSpaceShortRangeAo`
 * so the two passes remain strictly mutually exclusive on every frame.
 */
export function addDynamicGiShortRangeAoHwrtPass(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  ctx: DynamicGiShortRangeAoHwrtPassContext,
): Result<void, KernelError> {
  let bg: BindingSetId | 0 = 0;
  return builder.addComputePass(`${ctx.name}.short-ao-hwrt`, {
    when: (frame) => shouldRunHwrtShortRangeAo(ctx.isViewActive, ctx.isHwrtShortAoEnabled, frame),
    textureReads: [ctx.handles.depthView, ctx.handles.gbufNormal],
    textureWrites: [ctx.handles.shortAoRaw],
    prepare(_frame, res) {
      const ubo = ctx.getUbo();
      const b = res.beginBindingSet();
      b.bindUniformSlice(DYNAMIC_GI_SHORT_RANGE_AO_HWRT_BINDINGS.ubo, ubo.offset, ubo.length);
      res.bindTexture(b, DYNAMIC_GI_SHORT_RANGE_AO_HWRT_BINDINGS.depth, ctx.handles.depthView);
      res.bindTexture(b, DYNAMIC_GI_SHORT_RANGE_AO_HWRT_BINDINGS.normal, ctx.handles.gbufNormal);
      res.bindSceneTlas(b, DYNAMIC_GI_SHORT_RANGE_AO_HWRT_BINDINGS.sceneTlas);
      res.bindTexture(
        b,
        DYNAMIC_GI_SHORT_RANGE_AO_HWRT_BINDINGS.outShortAo,
        ctx.handles.shortAoRaw,
      );
      bg = b.finish();
    },
    encode(pass, frame) {
      if (bg === 0) return;
      const [gx, gy] = computeDynamicGiShortRangeAoGroups(frame, ctx.getDownsampleFactor());
      pass.dispatch(ctx.shader, bg, 0, 0, gx, gy, 1);
    },
  });
}
