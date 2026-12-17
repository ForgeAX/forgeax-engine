// Weighted Blended Order-Independent Transparency (McGuire & Bavoil 2013 WBOIT, #5418)
// Authoritative 2-target shared-blend-state contract (100% WebGPU & WebGL2 identical):
//   - Target 0: `oit-accum`  (`rgba16float`, clear [0, 0, 0, 1])
//               rgb = sum(color_premul * w(z, a)), a = prod(1 - a) (revealage)
//   - Target 1: `oit-weight` (`r16float`, fallback `rgba16float` if !r16floatRenderable, clear [0, 0, 0, 0])
//               r = sum(a * w(z, a))
//   - Shared blend across BOTH MRTs (no OES_draw_buffers_indexed needed on WebGL2):
//               color: ONE + ONE (add), alpha: ZERO + ONE_MINUS_SRC_ALPHA (add)
//   - Depth:    depthWriteEnabled = false, depthCompare = 'greater-equal' (Reverse-Z),
//               matching active scene depthFormat (`depth32float` | `depth32float-stencil8`) and sampleCount (`1 | 4`).
//   - Composite: reads resolved single-sample `oit-accum` + `oit-weight` via `OIT_COMPOSITE_WGSL`
//               (`averageColor = accum.rgb / max(weight.r, OIT_WEIGHT_BIAS * OIT_STORAGE_SCALE)`,
//               `outColor = vec4(averageColor * coverage, coverage)` where `coverage = 1 - accum.a`)
//               and blends premultiplied-over (`OIT_COMPOSITE_BLEND_STATE`) onto HDR scene color.

import { OIT_COMMON_WGSL, OIT_COMPOSITE_KERNEL_WGSL } from '@forgeax/engine-shader';
import type { MaterialRenderState } from '@forgeax/engine-types';
import { COLOR_DOMAIN_LINEAR_HDR } from '../../command-stream.js';
import type {
  KernelAssetApi,
  KernelColorTargetDesc,
  KernelDepthStencilDesc,
} from '../../contract.js';
import { type KernelError, ok, type Result } from '../../errors.js';
import type {
  KernelGraphColorAttachment,
  KernelGraphTextureHandle,
  KernelRenderFeature,
  KernelRenderFeatureStage,
  KernelRenderGraphBuilderLike,
} from '../../graph/types.js';
import type { BindingSetId, ShaderProgramId } from '../../handles.js';
import type { KernelStandardPipelineFrame } from '../types.js';

/** Logical render-graph target names produced by `standard-oit-accumulate`. */
export const OIT_ACCUM_TARGET_NAME = 'oit-accum' as const;
export const OIT_WEIGHT_TARGET_NAME = 'oit-weight' as const;
const OIT_ACCUMULATE_STAGE_LABEL = 'standard-oit-accumulate' as const;

export { OIT_ACCUMULATE_STAGE_LABEL as OIT_ACCUMULATE_PASS_NAME };

const OIT_COMPOSITE_STAGE_LABEL = 'standard-oit-composite' as const;

export { OIT_COMPOSITE_STAGE_LABEL as OIT_COMPOSITE_PASS_NAME };

/** Authoritative OIT accumulation fragment entrypoints. */
export const OIT_FRAGMENT_ENTRY = 'fs_oit' as const;
export const OIT_PREMULTIPLIED_FRAGMENT_ENTRY = 'fs_oit_premultiplied' as const;

/** Frozen authoritative Target 0 (`oit-accum`) format and clear color `[0, 0, 0, 1]`. */
export const OIT_ACCUM_FORMAT = 'rgba16float' as const;
export const OIT_ACCUM_CLEAR: readonly [number, number, number, number] = Object.freeze([
  0.0, 0.0, 0.0, 1.0,
]);

/** Frozen authoritative Target 1 (`oit-weight`) format options and clear color `[0, 0, 0, 0]`. */
export type OitWeightFormat = 'r16float' | 'rgba16float';
export const OIT_WEIGHT_CLEAR: readonly [number, number, number, number] = Object.freeze([
  0.0, 0.0, 0.0, 0.0,
]);

/** Supported Reverse-Z scene depth formats paired with `standard-oit-accumulate`. */
export type OitDepthFormat = 'depth32float' | 'depth32float-stencil8';

/**
 * Resolves the authoritative `oit-weight` render target format:
 * `r16float` when renderable, falling back cleanly to `rgba16float` when `!r16floatRenderable`.
 */
export function resolveOitWeightFormat(r16floatRenderable = true): OitWeightFormat {
  return r16floatRenderable ? 'r16float' : 'rgba16float';
}

/**
 * Single shared blend state applied identically across BOTH WBOIT MRTs (`oit-accum` & `oit-weight`).
 * 100% WebGL2 legal without `OES_draw_buffers_indexed` and identical on WebGPU / Dawn / Native wgpu.
 */
export const OIT_SHARED_BLEND_STATE: GPUBlendState = Object.freeze({
  color: Object.freeze({ srcFactor: 'one', dstFactor: 'one', operation: 'add' }),
  alpha: Object.freeze({
    srcFactor: 'zero',
    dstFactor: 'one-minus-src-alpha',
    operation: 'add',
  }),
}) as GPUBlendState;

/**
 * Premultiplied-over blend state used by `standard-oit-composite` when blending `OIT_COMPOSITE_WGSL`
 * onto the HDR scene color attachment (`loadOp: 'load'`).
 */
export const OIT_COMPOSITE_BLEND_STATE: GPUBlendState = Object.freeze({
  color: Object.freeze({
    srcFactor: 'one',
    dstFactor: 'one-minus-src-alpha',
    operation: 'add',
  }),
  alpha: Object.freeze({
    srcFactor: 'zero',
    dstFactor: 'one',
    operation: 'add',
  }),
}) as GPUBlendState;

/**
 * Returns the 2-MRT `colorTargets` descriptor for `standard-oit-accumulate` pipelines,
 * sharing `OIT_SHARED_BLEND_STATE` identically across `oit-accum` and `oit-weight`.
 */
export function createOitAccumulateColorTargets(
  r16floatRenderable = true,
): readonly [KernelColorTargetDesc, KernelColorTargetDesc] {
  return [
    { format: OIT_ACCUM_FORMAT, blendState: OIT_SHARED_BLEND_STATE },
    { format: resolveOitWeightFormat(r16floatRenderable), blendState: OIT_SHARED_BLEND_STATE },
  ];
}

/**
 * Returns the read-only Reverse-Z depth-stencil state for `standard-oit-accumulate` pipelines.
 */
export function createOitAccumulateDepthStencil(
  depthFormat: OitDepthFormat = 'depth32float',
): KernelDepthStencilDesc {
  return {
    format: depthFormat,
    depthWriteEnabled: false,
    depthCompare: 'greater-equal',
  };
}

const OIT_COMPOSITE_STRAIGHT_RETURN =
  'return vec4<f32>(accum.rgb / max(weight, OIT_WEIGHT_BIAS * OIT_STORAGE_SCALE), 1.0 - revealage);';

const OIT_COMPOSITE_PREMUL_RETURN = [
  'let coverage = 1.0 - revealage;',
  '  let averageColor = accum.rgb / max(weight, OIT_WEIGHT_BIAS * OIT_STORAGE_SCALE);',
  '  return vec4<f32>(averageColor * coverage, coverage);',
].join('\n');

function buildOitCompositeWgsl(source: string): string {
  if (!source.includes(OIT_COMPOSITE_STRAIGHT_RETURN)) {
    throw new Error('OIT_COMPOSITE_KERNEL_WGSL missing canonical composite return statement');
  }
  return source.replace(OIT_COMPOSITE_STRAIGHT_RETURN, OIT_COMPOSITE_PREMUL_RETURN);
}

/**
 * Authoritative premultiplied-over WBOIT composite WGSL built directly from
 * `packages/shader/src/oit-composite.wgsl` and `packages/shader/src/oit.wgsl`.
 * Pairs with `OIT_COMPOSITE_BLEND_STATE` (`color: one + one-minus-src-alpha`, `alpha: zero + one`)
 * and samples resolved single-sample 2D `oitAccum` + `oitWeight` via `textureLoad`.
 */
export const OIT_COMPOSITE_WGSL: string = buildOitCompositeWgsl(OIT_COMPOSITE_KERNEL_WGSL);

const OIT_ACCUMULATE_HELPERS_WGSL = /* wgsl */ `
fn oitLinearizeReverseZDepth(depth : f32, projection : vec4<f32>) -> f32 {
  let near = max(projection.x, 1e-4);
  let far = projection.y;
  let z = clamp(depth, 0.0, 1.0);
  if (projection.z > 0.5) {
    let safeFar = max(far, near + 1e-4);
    return max(safeFar - z * (safeFar - near), 0.0);
  }
  if (far > near && far < 1.0e30) {
    return select(near / (z + (1.0 - z) * (near / far)), far, z == 0.0);
  }
  // Infinite Reverse-Z perspective: z = near / viewDepth -> viewDepth = near / max(z, 1e-6).
  return near / max(z, 1e-6);
}

fn oitAccumulateViewDepth(
  premultipliedColor : vec3<f32>,
  alpha : f32,
  viewDepth : f32,
) -> OitOutput {
  if (!(alpha > 0.0)) {
    discard;
  }
  let a = min(alpha, 1.0);
  let w = a * oitDepthWeight(viewDepth) * OIT_STORAGE_SCALE;
  var output : OitOutput;
  output.accum = vec4<f32>(premultipliedColor * w, a);
  output.weight = vec4<f32>(a * w, 0.0, 0.0, a);
  return output;
}

fn oitAccumulateProjected(
  premultipliedColor : vec3<f32>,
  alpha : f32,
  fragDepth : f32,
  projection : vec4<f32>,
) -> OitOutput {
  let viewDepth = oitLinearizeReverseZDepth(fragDepth, projection);
  return oitAccumulateViewDepth(premultipliedColor, alpha, viewDepth);
}

// Reverse-Z infinite-safe WBOIT accumulation helper taking straight HDR litColor,
// alpha in [0, 1], and hardware Reverse-Z fragment depth (1.0 = near, 0.0 = far/infinite).
fn oitAccumulate(litColor : vec3<f32>, alpha : f32, fragDepth : f32) -> OitOutput {
  if (!(alpha > 0.0)) {
    discard;
  }
  let a = min(alpha, 1.0);
  let z = clamp(fragDepth, 0.0, 1.0);
  let revDepth = (1.0 - z) / max(z, 1e-4);
  return oitAccumulateViewDepth(litColor * a, a, revDepth);
}
`;

/**
 * Authoritative WGSL accumulation snippet wrapping `packages/shader/src/oit.wgsl`
 * (`OIT_WEIGHT_*`, `OIT_STORAGE_SCALE`, `struct OitOutput`, `oitDepthWeight`,
 * `oitLinearizeReverseZDepth`, `oitAccumulateViewDepth`, `oitAccumulateProjected`,
 * and infinite-safe Reverse-Z `oitAccumulate(litColor, alpha, fragDepth)`).
 * Ready to splice directly into `WGSL_KERNEL_4BGL_PBR_OIT`, `WGSL_KERNEL_4BGL_SKINNED_OIT`,
 * `WGSL_KERNEL_UNIFORM_PBR_OIT`, and `WGSL_KERNEL_UNIFORM_UNLIT_OIT`.
 */
export const OIT_ACCUMULATE_WGSL_HELPER: string = [
  OIT_COMMON_WGSL,
  OIT_ACCUMULATE_HELPERS_WGSL,
].join('\n');

// ---------------------------------------------------------------------------
// Authoritative Draw Eligibility Classification (ported from 9f09ae2490~1:oit/eligibility.ts)
// ---------------------------------------------------------------------------

/**
 * Why a transparent draw under a `weighted-blended` view stays in `standard-transparent`.
 * Closed union aligned verbatim with `9f09ae2490~1:packages/render/src/oit/eligibility.ts`.
 */
export type OitTransparentIneligibleReason =
  | 'blend-not-eligible'
  | 'depth-write-enabled'
  | 'program-without-oit-output';

export const OIT_TRANSPARENT_INELIGIBLE_REASONS: readonly OitTransparentIneligibleReason[] =
  Object.freeze(['blend-not-eligible', 'depth-write-enabled', 'program-without-oit-output']);

export type OitTransparentDrawEligibility =
  | { readonly eligible: true; readonly premultiplied: boolean }
  | { readonly eligible: false; readonly reason: OitTransparentIneligibleReason };

const PROGRAM_UNAVAILABLE: OitTransparentDrawEligibility = Object.freeze({
  eligible: false,
  reason: 'program-without-oit-output',
});
const UNSUPPORTED_BLEND: OitTransparentDrawEligibility = Object.freeze({
  eligible: false,
  reason: 'blend-not-eligible',
});
const DEPTH_WRITES: OitTransparentDrawEligibility = Object.freeze({
  eligible: false,
  reason: 'depth-write-enabled',
});
const STRAIGHT_OVER: OitTransparentDrawEligibility = Object.freeze({
  eligible: true,
  premultiplied: false,
});
const PREMULTIPLIED_OVER: OitTransparentDrawEligibility = Object.freeze({
  eligible: true,
  premultiplied: true,
});

const OIT_ELIGIBLE_PROGRAMS: ReadonlySet<string> = new Set([
  'forgeax::default-standard-pbr',
  'forgeax::default-unlit',
]);

const CANONICAL_STRAIGHT_OVER_BLEND: GPUBlendState = Object.freeze({
  color: Object.freeze({
    srcFactor: 'src-alpha',
    dstFactor: 'one-minus-src-alpha',
    operation: 'add',
  }),
  alpha: Object.freeze({
    srcFactor: 'one',
    dstFactor: 'one-minus-src-alpha',
    operation: 'add',
  }),
}) as GPUBlendState;

const CANONICAL_PREMUL_OVER_BLEND: GPUBlendState = Object.freeze({
  color: Object.freeze({
    srcFactor: 'one',
    dstFactor: 'one-minus-src-alpha',
    operation: 'add',
  }),
  alpha: Object.freeze({
    srcFactor: 'one',
    dstFactor: 'one-minus-src-alpha',
    operation: 'add',
  }),
}) as GPUBlendState;

function isOverComponent(
  component: GPUBlendComponent | undefined,
  src: GPUBlendFactor,
  dst: GPUBlendFactor,
): boolean {
  return (
    component !== undefined &&
    (component.operation ?? 'add') === 'add' &&
    (component.srcFactor ?? 'one') === src &&
    (component.dstFactor ?? 'zero') === dst
  );
}

/** Returns `true` for premultiplied over, `false` for straight over, `null` otherwise. */
function overBlendKind(blend: GPUBlendState | undefined): boolean | null {
  if (blend === undefined) return null;
  if (isOverComponent(blend.color, 'src-alpha', 'one-minus-src-alpha')) {
    return isOverComponent(blend.alpha, 'src-alpha', 'one-minus-src-alpha') ||
      isOverComponent(blend.alpha, 'one', 'one-minus-src-alpha')
      ? false
      : null;
  }
  if (isOverComponent(blend.color, 'one', 'one-minus-src-alpha')) {
    return isOverComponent(blend.alpha, 'one', 'one-minus-src-alpha') ? true : null;
  }
  return null;
}

export interface OitTransparentDrawInput {
  readonly materialShaderId?: string | undefined;
  readonly skinned?: boolean | undefined;
  /** Allows skinned draws when the pipeline binds a skinned OIT shader (`WGSL_KERNEL_4BGL_SKINNED_OIT`). */
  readonly supportsSkinnedOit?: boolean | undefined;
  readonly renderState?: MaterialRenderState | undefined;
  readonly fragmentEntry?: string | undefined;
  readonly transmission?: number | undefined;
  readonly refraction?: boolean | undefined;
  readonly decal?: boolean | undefined;
  readonly domain?: string | undefined;
}

function hasOitIneligibleProgram(input: OitTransparentDrawInput): boolean {
  if (input.decal === true || input.domain === 'decal') return true;
  if ((input.transmission ?? 0) > 0 || input.refraction === true) return true;
  if (input.skinned === true && input.supportsSkinnedOit !== true) return true;
  const program = input.materialShaderId ?? 'forgeax::default-standard-pbr';
  if (!OIT_ELIGIBLE_PROGRAMS.has(program)) return true;
  if (input.fragmentEntry !== undefined && input.fragmentEntry !== 'fs_main') return true;
  return input.renderState?.outputs !== undefined;
}

/**
 * Classifies one transparent draw for Weighted Blended OIT accumulation,
 * ported verbatim from `9f09ae2490~1:packages/render/src/oit/eligibility.ts`.
 */
export function classifyOitTransparentDraw(
  input: OitTransparentDrawInput,
): OitTransparentDrawEligibility {
  if (hasOitIneligibleProgram(input)) return PROGRAM_UNAVAILABLE;
  if (input.renderState?.alphaToCoverageEnabled === true) return UNSUPPORTED_BLEND;
  const premultiplied = overBlendKind(input.renderState?.blend);
  if (premultiplied === null) return UNSUPPORTED_BLEND;
  if (input.renderState?.depthWriteEnabled === true) return DEPTH_WRITES;
  return premultiplied ? PREMULTIPLIED_OVER : STRAIGHT_OVER;
}

/**
 * Structural material descriptor accepted by `classifyOitMaterial` and `isOitEligibleMaterial`
 * (compatible with `KernelStandardMaterialInput`, `KernelUniformFallbackDraw`, and ECS materials).
 */
export interface OitMaterialEligibilityInput {
  readonly transparent?: boolean | undefined;
  readonly alphaMode?: 'opaque' | 'mask' | 'blend' | undefined;
  readonly baseColor?: readonly [number, number, number, number] | undefined;
  readonly blendMode?:
    | 'none'
    | 'alpha'
    | 'premultiplied'
    | 'additive'
    | 'multiply'
    | 'subtractive'
    | 'custom'
    | undefined;
  readonly blendState?: GPUBlendState | undefined;
  readonly renderState?: MaterialRenderState | undefined;
  readonly additive?: boolean | undefined;
  readonly noBlending?: boolean | undefined;
  readonly premultipliedAlpha?: boolean | undefined;
  readonly depthWrite?: boolean | undefined;
  readonly depthWriteEnabled?: boolean | undefined;
  readonly transmission?: number | undefined;
  readonly refraction?: boolean | undefined;
  readonly decal?: boolean | undefined;
  readonly domain?: string | undefined;
  readonly alphaToCoverage?: boolean | undefined;
  readonly customShaderKey?: unknown;
  readonly materialShaderId?: string | undefined;
  readonly fragmentEntry?: string | undefined;
  readonly skinned?: boolean | undefined;
  readonly supportsSkinnedOit?: boolean | undefined;
  readonly unlit?: boolean | undefined;
  readonly primitiveTopology?: string | undefined;
}

function isTransparentMaterialInput(material: OitMaterialEligibilityInput): boolean {
  if (material.transparent === false || material.noBlending === true) return false;
  if (material.blendMode === 'none') return false;
  if (material.transparent === true || material.alphaMode === 'blend') return true;
  if (material.blendMode === 'alpha' || material.blendMode === 'premultiplied') return true;
  return material.blendState !== undefined || material.renderState?.blend !== undefined;
}

function hasRejectedBlendFlags(material: OitMaterialEligibilityInput): boolean {
  if (material.additive === true || material.alphaToCoverage === true) return true;
  const mode = material.blendMode;
  return mode === 'additive' || mode === 'multiply' || mode === 'subtractive' || mode === 'custom';
}

function hasRejectedProgramFeatures(material: OitMaterialEligibilityInput): boolean {
  if (material.customShaderKey !== undefined) return true;
  const topo = material.primitiveTopology;
  return topo !== undefined && topo !== 'triangle-list' && topo !== 'triangle-strip';
}

function resolveMaterialBlendState(material: OitMaterialEligibilityInput): GPUBlendState {
  if (material.renderState?.blend !== undefined) return material.renderState.blend;
  if (material.blendState !== undefined) return material.blendState;
  const premul = material.blendMode === 'premultiplied' || material.premultipliedAlpha === true;
  return premul ? CANONICAL_PREMUL_OVER_BLEND : CANONICAL_STRAIGHT_OVER_BLEND;
}

/**
 * Classifies a high-level material / draw input for Weighted Blended OIT eligibility.
 * Eligible: standard alpha-blended PBR or Unlit transparent materials without transmission,
 * refraction, additive/multiplicative/custom blend, depthWrite, alpha-to-coverage, or decals.
 */
export function classifyOitMaterial(
  material: OitMaterialEligibilityInput,
): OitTransparentDrawEligibility {
  if (hasRejectedProgramFeatures(material)) return PROGRAM_UNAVAILABLE;
  if (!isTransparentMaterialInput(material) || hasRejectedBlendFlags(material)) {
    return UNSUPPORTED_BLEND;
  }
  const depthWriteEnabled =
    material.depthWrite === true ||
    material.depthWriteEnabled === true ||
    material.renderState?.depthWriteEnabled === true;
  const effectiveRenderState: MaterialRenderState = {
    ...material.renderState,
    blend: resolveMaterialBlendState(material),
    depthWriteEnabled,
  };
  const shaderId =
    material.materialShaderId ??
    (material.unlit === true ? 'forgeax::default-unlit' : 'forgeax::default-standard-pbr');
  return classifyOitTransparentDraw({
    materialShaderId: shaderId,
    skinned: material.skinned,
    supportsSkinnedOit: material.supportsSkinnedOit,
    renderState: effectiveRenderState,
    fragmentEntry: material.fragmentEntry,
    transmission: material.transmission,
    refraction: material.refraction,
    decal: material.decal,
    domain: material.domain,
  });
}

/** Returns `true` when the material is eligible for `standard-oit-accumulate`. */
export function isOitEligibleMaterial(material: OitMaterialEligibilityInput): boolean {
  return classifyOitMaterial(material).eligible;
}

/**
 * Partitions transparent draws into WBOIT-eligible (`standard-oit-accumulate`) and
 * ineligible (`standard-transparent`) buckets in deterministic input order.
 */
export function partitionOitTransparentDraws<T>(
  draws: readonly T[],
  getMaterial: (draw: T) => OitMaterialEligibilityInput,
): { readonly oitDraws: readonly T[]; readonly sortedTransparentDraws: readonly T[] } {
  const oitDraws: T[] = [];
  const sortedTransparentDraws: T[] = [];
  for (let i = 0; i < draws.length; i++) {
    const draw = draws[i] as T;
    if (isOitEligibleMaterial(getMaterial(draw))) {
      oitDraws.push(draw);
    } else {
      sortedTransparentDraws.push(draw);
    }
  }
  return { oitDraws, sortedTransparentDraws };
}

// ---------------------------------------------------------------------------
// Graph Targets, Composite Pass & KernelRenderFeature (Zero CPU Flattening)
// ---------------------------------------------------------------------------

export interface OitGraphTargetOptions {
  readonly prefix?: string | undefined;
  readonly r16floatRenderable?: boolean | undefined;
  readonly sampleCount?: 1 | 4 | undefined;
  readonly width?: number | undefined;
  readonly height?: number | undefined;
  readonly scale?: number | undefined;
}

export interface OitGraphTargets {
  /** Resolved single-sample `oit-accum` (`rgba16float`) sampled by `standard-oit-composite`. */
  readonly accum: KernelGraphTextureHandle;
  /** Resolved single-sample `oit-weight` (`r16float` or `rgba16float`) sampled by `standard-oit-composite`. */
  readonly weight: KernelGraphTextureHandle;
  /** Attachment target for `standard-oit-accumulate` (4x MSAA under MSAA, else `accum`). */
  readonly accumAttachment: KernelGraphTextureHandle;
  /** Attachment target for `standard-oit-accumulate` (4x MSAA under MSAA, else `weight`). */
  readonly weightAttachment: KernelGraphTextureHandle;
  /** Resolve target for Target 0 when `sampleCount === 4`. */
  readonly accumResolveTarget?: KernelGraphTextureHandle | undefined;
  /** Resolve target for Target 1 when `sampleCount === 4`. */
  readonly weightResolveTarget?: KernelGraphTextureHandle | undefined;
  readonly weightFormat: OitWeightFormat;
  readonly sampleCount: 1 | 4;
}

/**
 * Allocates the authoritative 2-target WBOIT pair (`oit-accum`, `oit-weight`) on a render graph,
 * plus 4x MSAA accumulation attachments resolving into the 1x pair when `sampleCount === 4`.
 */
export function allocateOitTargets<Frame = KernelStandardPipelineFrame>(
  builder: KernelRenderGraphBuilderLike<Frame>,
  options: OitGraphTargetOptions = {},
): Result<OitGraphTargets, KernelError> {
  const sampleCount: 1 | 4 = options.sampleCount === 4 ? 4 : 1;
  const weightFormat = resolveOitWeightFormat(options.r16floatRenderable ?? true);
  const accumName =
    options.prefix !== undefined
      ? `${options.prefix}.${OIT_ACCUM_TARGET_NAME}`
      : OIT_ACCUM_TARGET_NAME;
  const weightName =
    options.prefix !== undefined
      ? `${options.prefix}.${OIT_WEIGHT_TARGET_NAME}`
      : OIT_WEIGHT_TARGET_NAME;
  const extent = {
    ...(options.width !== undefined ? { width: options.width } : {}),
    ...(options.height !== undefined ? { height: options.height } : {}),
    ...(options.scale !== undefined ? { scale: options.scale } : {}),
    colorDomain: COLOR_DOMAIN_LINEAR_HDR,
  };

  const accumRes = builder.createTexture(accumName, { format: OIT_ACCUM_FORMAT, ...extent });
  if (!accumRes.ok) return accumRes;
  const weightRes = builder.createTexture(weightName, { format: weightFormat, ...extent });
  if (!weightRes.ok) return weightRes;

  if (sampleCount === 1) {
    return ok({
      accum: accumRes.value,
      weight: weightRes.value,
      accumAttachment: accumRes.value,
      weightAttachment: weightRes.value,
      weightFormat,
      sampleCount: 1,
    });
  }

  const accumMsaaRes = builder.createTexture(`${accumName}-msaa`, {
    format: OIT_ACCUM_FORMAT,
    sampleCount: 4,
    ...extent,
  });
  if (!accumMsaaRes.ok) return accumMsaaRes;
  const weightMsaaRes = builder.createTexture(`${weightName}-msaa`, {
    format: weightFormat,
    sampleCount: 4,
    ...extent,
  });
  if (!weightMsaaRes.ok) return weightMsaaRes;

  return ok({
    accum: accumRes.value,
    weight: weightRes.value,
    accumAttachment: accumMsaaRes.value,
    weightAttachment: weightMsaaRes.value,
    accumResolveTarget: accumRes.value,
    weightResolveTarget: weightRes.value,
    weightFormat,
    sampleCount: 4,
  });
}

/**
 * Builds the 2-MRT `colorAttachments` array for `standard-oit-accumulate` with frozen clear values
 * (`[0, 0, 0, 1]` on `oit-accum`, `[0, 0, 0, 0]` on `oit-weight`) and 4x MSAA resolve.
 */
export function createOitAccumulateColorAttachments<Frame = KernelStandardPipelineFrame>(
  targets: OitGraphTargets,
): readonly [KernelGraphColorAttachment<Frame>, KernelGraphColorAttachment<Frame>] {
  const storeOp = targets.sampleCount === 4 ? ('discard' as const) : ('store' as const);
  return [
    {
      target: targets.accumAttachment,
      ...(targets.accumResolveTarget !== undefined
        ? { resolveTarget: targets.accumResolveTarget }
        : {}),
      loadOp: 'clear',
      storeOp,
      clearColor: OIT_ACCUM_CLEAR,
    },
    {
      target: targets.weightAttachment,
      ...(targets.weightResolveTarget !== undefined
        ? { resolveTarget: targets.weightResolveTarget }
        : {}),
      loadOp: 'clear',
      storeOp,
      clearColor: OIT_WEIGHT_CLEAR,
    },
  ];
}

export interface RegisterOitCompositeShaderOptions {
  readonly hdrFormat?: GPUTextureFormat | undefined;
  readonly sampleCount?: 1 | 4 | undefined;
  readonly label?: string | undefined;
}

/**
 * Registers the WBOIT composite shader program (`OIT_COMPOSITE_WGSL` + `OIT_COMPOSITE_BLEND_STATE`).
 * Defaults to single-sample (`sampleCount: 1`); never compiles an MSAA pipeline unless requested.
 */
export function registerOitCompositeShader(
  assets: KernelAssetApi,
  options: RegisterOitCompositeShaderOptions = {},
): Result<ShaderProgramId, KernelError> {
  const hdrFormat = options.hdrFormat ?? OIT_ACCUM_FORMAT;
  const sampleCount: 1 | 4 = options.sampleCount === 4 ? 4 : 1;
  return assets.registerShaderProgram({
    code: OIT_COMPOSITE_WGSL,
    vertexEntryPoint: 'vs_oit_composite',
    fragmentEntryPoint: 'fs_oit_composite',
    layoutFamilyId: 0,
    colorTargets: [{ format: hdrFormat, blendState: OIT_COMPOSITE_BLEND_STATE }],
    ...(sampleCount === 4 ? { sampleCount: 4 as const } : {}),
    label:
      options.label ??
      (sampleCount === 4 ? 'standard.oit.composite.msaa' : 'standard.oit.composite'),
  });
}

export interface StandardOitCompositePassInput<Frame = KernelStandardPipelineFrame> {
  readonly passName?: string | undefined;
  /** Resolved single-sample `oit-accum` texture produced by `standard-oit-accumulate`. */
  readonly accum: KernelGraphTextureHandle;
  /** Resolved single-sample `oit-weight` texture produced by `standard-oit-accumulate`. */
  readonly weight: KernelGraphTextureHandle;
  /** Destination HDR scene color attachment blended in-place (`loadOp: 'load'`). */
  readonly targetColor: KernelGraphTextureHandle;
  /** Optional resolve target if `targetColor` is 4x MSAA. */
  readonly resolveColor?: KernelGraphTextureHandle | undefined;
  /** Composite shader program (or per-frame resolver). */
  readonly compositeShader: ShaderProgramId | ((frame: Frame) => ShaderProgramId | undefined);
  /** Optional predicate; when false, the pass gracefully no-ops. */
  readonly when?: ((frame: Frame) => boolean) | undefined;
}

/**
 * Adds the `standard-oit-composite` raster pass consuming resolved `oit-accum` + `oit-weight`
 * targets produced by `standard-oit-accumulate` and blending premultiplied-over onto `targetColor`.
 */
export function addStandardOitCompositePass<Frame = KernelStandardPipelineFrame>(
  builder: KernelRenderGraphBuilderLike<Frame>,
  input: StandardOitCompositePassInput<Frame>,
): Result<void, KernelError> {
  let compBg = 0;
  return builder.addRasterPass(input.passName ?? OIT_COMPOSITE_STAGE_LABEL, {
    ...(input.when !== undefined ? { when: input.when } : {}),
    reads: [input.accum, input.weight],
    colorAttachments: [
      {
        target: input.targetColor,
        ...(input.resolveColor !== undefined ? { resolveTarget: input.resolveColor } : {}),
        loadOp: 'load',
        storeOp: input.resolveColor !== undefined ? 'auto' : 'store',
      },
    ],
    prepare: (_frame, res) => {
      const b = res.beginBindingSet();
      res.bindTexture(b, 0, input.accum);
      res.bindTexture(b, 1, input.weight);
      compBg = b.finish();
    },
    encode: (pass, frame) => {
      const shader =
        typeof input.compositeShader === 'function'
          ? input.compositeShader(frame)
          : input.compositeShader;
      if (shader === undefined || shader === 0) return;
      pass.drawFullscreen(shader, compBg as BindingSetId);
    },
  });
}

export interface OitCompositeState {
  readonly enabled: boolean;
  readonly eligibleCount: number;
  readonly r16floatRenderable?: boolean | undefined;
  readonly hdrFormat?: GPUTextureFormat | undefined;
}

export interface OitCompositeKernelFeatureOptions {
  readonly name?: string | undefined;
  readonly stage?: KernelRenderFeatureStage | undefined;
  readonly hdrFormat?: GPUTextureFormat | undefined;
  readonly r16floatRenderable?: boolean | undefined;
  readonly enabled?: boolean | undefined;
}

export interface OitCompositeKernelFeatureHandle {
  readonly feature: KernelRenderFeature<KernelStandardPipelineFrame>;
  readonly featureName: string;
  readonly compositeShader: ShaderProgramId;
  readonly weightFormat: OitWeightFormat;
  readonly hdrFormat: GPUTextureFormat;
  /** Updates active WBOIT state from ECS/pipeline classification (zero CPU triangle flattening). */
  setState(state: OitCompositeState): void;
  /** Returns the current WBOIT state snapshot. */
  getState(): OitCompositeState;
  clear(): void;
  dispose(): void;
}

/**
 * Creates the Weighted Blended OIT composite `KernelRenderFeature` over `KernelRenderGraph`.
 *
 * Consumes `oit-accum` + `oit-weight` published by `standard-oit-accumulate` and gracefully
 * no-ops when no OIT accumulation targets or eligible OIT draws are present. Registers only
 * the single-sample composite pipeline at creation time (lazy 4x MSAA compilation on demand,
 * zero eager MSAA crash on WebGL2, zero CPU vertex buffer flattening).
 */
export function createOitCompositeKernelFeature(
  assets: KernelAssetApi,
  options: OitCompositeKernelFeatureOptions = {},
): Result<OitCompositeKernelFeatureHandle, KernelError> {
  const initialHdrFormat = options.hdrFormat ?? OIT_ACCUM_FORMAT;
  const initialR16float = options.r16floatRenderable ?? true;
  const featureName = options.name ?? 'kernel.oit';

  const baseCompRes = registerOitCompositeShader(assets, {
    hdrFormat: initialHdrFormat,
    sampleCount: 1,
    label: `${featureName}.composite`,
  });
  if (!baseCompRes.ok) return baseCompRes;

  const shadersByVariant = new Map<string, ShaderProgramId>([
    [`${initialHdrFormat}:1`, baseCompRes.value],
  ]);

  const resolveCompositeShader = (
    format: GPUTextureFormat,
    sampleCount: 1 | 4,
  ): Result<ShaderProgramId, KernelError> => {
    const key = `${format}:${sampleCount}`;
    const cached = shadersByVariant.get(key);
    if (cached !== undefined) return ok(cached);
    const created = registerOitCompositeShader(assets, {
      hdrFormat: format,
      sampleCount,
      label: sampleCount === 4 ? `${featureName}.composite.msaa` : `${featureName}.composite`,
    });
    if (!created.ok) return created;
    shadersByVariant.set(key, created.value);
    return created;
  };

  let state: OitCompositeState = {
    enabled: options.enabled ?? false,
    eligibleCount: 0,
    r16floatRenderable: initialR16float,
    hdrFormat: initialHdrFormat,
  };

  const feature: KernelRenderFeature<KernelStandardPipelineFrame> = {
    name: featureName,
    stage: options.stage ?? 'after-transparent',
    before: [
      'kernel.vfx',
      'kernel.volumetric-fog',
      'kernel.water-advanced',
      'kernel.depth-of-field',
      'standard-light-shafts',
      'kernel.debug-draw',
    ],
    enabled: options.enabled ?? true,
    install(builder, targets) {
      const accum = targets.extras?.[OIT_ACCUM_TARGET_NAME];
      const weight = targets.extras?.[OIT_WEIGHT_TARGET_NAME];
      // Gracefully no-op when `standard-oit-accumulate` did not publish OIT targets.
      if (accum === undefined || weight === undefined) return ok(undefined);

      const targetColor = targets.currentColor ?? targets.sceneColor;
      const targetSamples: 1 | 4 = targetColor === targets.extras?.msaaColor ? 4 : 1;
      const shaderRes = resolveCompositeShader(targetColor.format, targetSamples);
      if (!shaderRes.ok) return shaderRes;

      return addStandardOitCompositePass(builder, {
        passName: `${featureName}.composite`,
        accum,
        weight,
        targetColor,
        compositeShader: shaderRes.value,
        when: () => state.enabled && state.eligibleCount > 0,
      });
    },
  };

  return ok({
    feature,
    featureName,
    compositeShader: baseCompRes.value,
    weightFormat: resolveOitWeightFormat(initialR16float),
    hdrFormat: initialHdrFormat,
    setState(next) {
      state = {
        enabled: next.enabled,
        eligibleCount: Math.max(0, next.eligibleCount | 0),
        r16floatRenderable: next.r16floatRenderable ?? state.r16floatRenderable,
        hdrFormat: next.hdrFormat ?? state.hdrFormat,
      };
    },
    getState() {
      return Object.freeze({ ...state });
    },
    clear() {
      state = {
        ...state,
        enabled: false,
        eligibleCount: 0,
      };
    },
    dispose() {
      for (const shaderId of shadersByVariant.values()) {
        assets.destroyShaderProgram(shaderId);
      }
      shadersByVariant.clear();
    },
  });
}
