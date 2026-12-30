import type { MaterialRenderState } from '@forgeax/engine-types';
import type {
  KernelPipelineTargets,
  KernelRenderFeature,
  KernelRenderGraphBuilderLike,
} from '../kernel-interfaces.js';
import { type KernelError, ok, type Result } from '../kernel-primitives.js';
import type { KernelStandardMaterialInput } from '../types.js';

export const MORPH_CHANNEL_POSITION = 1;
export const MORPH_CHANNEL_NORMAL = 2;
export const MORPH_CHANNEL_TANGENT = 4;

const OIT_RIGID_STRAIGHT_QUEUE = 3000;
const OIT_RIGID_PREMUL_QUEUE = 3250;
const OIT_SKINNED_STRAIGHT_QUEUE = 3500;
const OIT_SKINNED_PREMUL_QUEUE = 3750;
const OIT_NON_ELIGIBLE_TRANSPARENT_QUEUE = 4000;
const TRANSMISSION_BACK_TRANSPARENT_QUEUE = 4010;
const TRANSMISSION_FRONT_TRANSPARENT_QUEUE = 4011;

/** Frozen authoritative Target 1 (`oit-weight`) format options. */
export type OitWeightFormat = 'r16float' | 'rgba16float';

/**
 * Resolves the authoritative `oit-weight` render target format:
 * `r16float` when renderable, falling back cleanly to `rgba16float` when `!r16floatRenderable`.
 */
export function resolveOitWeightFormat(r16floatRenderable = true): OitWeightFormat {
  return r16floatRenderable ? 'r16float' : 'rgba16float';
}

/**
 * Why a transparent draw under a `weighted-blended` view stays in `standard-transparent`.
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
 * Classifies one transparent draw for Weighted Blended OIT accumulation.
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

function resolveNonOitTransparentQueue(input: KernelStandardMaterialInput): number {
  if ((input.transmission ?? 0) > 0) {
    if (input.queue === 3001) return TRANSMISSION_BACK_TRANSPARENT_QUEUE;
    if (input.queue === 3002) return TRANSMISSION_FRONT_TRANSPARENT_QUEUE;
  }
  if (input.queue !== undefined && input.queue > 3000 && input.queue < 3010) {
    if (input.thinTranslucentStage === 'filter' && input.queue === 3009) {
      return OIT_NON_ELIGIBLE_TRANSPARENT_QUEUE + 8;
    }
    return OIT_NON_ELIGIBLE_TRANSPARENT_QUEUE + (input.queue - 3000);
  }
  if (input.thinTranslucentStage === 'radiance') {
    return input.queue === 3010
      ? OIT_NON_ELIGIBLE_TRANSPARENT_QUEUE + 9
      : OIT_NON_ELIGIBLE_TRANSPARENT_QUEUE + 1;
  }
  return OIT_NON_ELIGIBLE_TRANSPARENT_QUEUE;
}

/**
 * Classifies a transparent material into non-overlapping WBOIT sub-queue bands (`3000`/`3250`
 * rigid straight/premul, `3500`/`3750` skinned straight/premul) or sorted non-OIT (`>= 4000`),
 * preserving SLW water (`2550`), custom-shadow transparents (`3900..3999`), and explicit `>= 4000`.
 */
export function resolveTransparentMaterialQueue(
  input: KernelStandardMaterialInput,
  skinned: boolean,
): number {
  if (input.queue !== undefined && (input.queue === 2550 || input.queue >= 3900)) {
    return input.queue;
  }
  const eligibility = classifyOitMaterial({
    transparent: true,
    alphaMode: input.alphaMode,
    baseColor: input.baseColor,
    blendMode: input.blendMode,
    additive: input.additive,
    noBlending: input.noBlending,
    premultipliedAlpha: input.premultipliedAlpha,
    depthWrite: input.depthWrite,
    transmission: input.transmission,
    alphaToCoverage: input.alphaToCoverage,
    customShaderKey: input.customShaderKey,
    skinned,
    supportsSkinnedOit: true,
    unlit: input.unlit,
    primitiveTopology: input.primitiveTopology,
  });
  if (!eligibility.eligible) return resolveNonOitTransparentQueue(input);
  if (skinned) {
    return eligibility.premultiplied ? OIT_SKINNED_PREMUL_QUEUE : OIT_SKINNED_STRAIGHT_QUEUE;
  }
  if (eligibility.premultiplied) return OIT_RIGID_PREMUL_QUEUE;
  if (input.queue !== undefined && input.queue >= 2501 && input.queue <= 3199) {
    return input.queue;
  }
  return OIT_RIGID_STRAIGHT_QUEUE;
}

export const SUBSURFACE_SCATTER_FEATURE_NAME = 'kernel.subsurface-scatter';

/**
 * Finds the active subsurface-scatter feature in a pipeline feature list so Deferred
 * lane builders can install it immediately after Deferred Lighting + GI and before
 * `temporal-upscaler-measure-opaque` / Deferred SSR without double-installing in generic `after-opaque`.
 */
export function findSubsurfaceScatterFeature<Frame>(
  features: readonly KernelRenderFeature<Frame>[],
  name = SUBSURFACE_SCATTER_FEATURE_NAME,
): KernelRenderFeature<Frame> | undefined {
  for (let i = 0; i < features.length; i++) {
    const f = features[i];
    if (f !== undefined && f.enabled !== false && f.name === name) {
      return f;
    }
  }
  return undefined;
}

/**
 * Installs the Deferred subsurface scattering feature immediately after Deferred Lighting + GI
 * and before `temporal-upscaler-measure-opaque` and Deferred SSR. Returns `true` when installed so the caller
 * can exclude it from the subsequent generic `after-opaque` stage pass list.
 */
export function installDeferredSubsurfaceScatterFeature<Frame>(
  builder: KernelRenderGraphBuilderLike<Frame>,
  features: readonly KernelRenderFeature<Frame>[],
  targets: KernelPipelineTargets,
  name = SUBSURFACE_SCATTER_FEATURE_NAME,
): Result<boolean, KernelError> {
  const feature = findSubsurfaceScatterFeature(features, name);
  if (feature === undefined) return ok(false);
  const res = feature.install(builder, targets);
  if (!res.ok) return res;
  return ok(true);
}
