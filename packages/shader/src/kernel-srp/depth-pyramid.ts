// Shared per-view conservative HZB Depth Pyramid (`r32float` mip chain) on KernelRenderGraph.
// Consumes the single-authority WGSL from `@forgeax/engine-shader` (`depth-pyramid-{sample,seed,reduce}.wgsl`),
// aliases transient pyramid storage via `KernelRenderGraph`'s `TransientTexturePool`, supports
// single lazy memoized per-view `viewHzb` construction (furthest `hzb` + optional `hzb-closest`),
// direct MSAA compute seeding (`binding(3)`), infinite Reverse-Z depth linearization, and
// WebGL2 / non-compute fragment fallback with odd-mip scratch+copy alternation (zero feedback loops).

import {
  DEPTH_PYRAMID_REDUCE_BATCH4_COMPUTE_WGSL,
  DEPTH_PYRAMID_REDUCE_COMPUTE_WGSL,
  DEPTH_PYRAMID_REDUCE_FRAGMENT_WGSL,
  DEPTH_PYRAMID_SEED_BATCH_COMPUTE_WGSL,
  DEPTH_PYRAMID_SEED_COMPUTE_WGSL,
  DEPTH_PYRAMID_SEED_FRAGMENT_WGSL,
} from '../hzb-wgsl.js';
import {
  DEPTH_PYRAMID_SEED_MSAA_BINDING,
  DEPTH_PYRAMID_SEED_MSAA_BINDING3_WGSL,
} from '../kernel/features-wgsl/hzb.js';
import {
  FORWARD_INLINE_SSR_HZB_MIPS,
  invertKernelProjectionMat4,
  SHARED_VIEW_HZB_EXTRA_KEY,
  SHARED_VIEW_HZB_EXTRA_KEY as SHARED_VIEW_HZB_EXTRA_SLOT,
} from './feature-keys.js';
import type {
  KernelAssetApi,
  KernelGraphTextureHandle,
  KernelGraphTextureRef,
  KernelGraphTextureViewHandle,
  KernelPipelineTargets,
  KernelRenderGraphBuilderLike,
  MutableKernelPipelineTargets,
} from './kernel-interfaces.js';
import type { BindingSetId, ShaderProgramId } from './kernel-primitives.js';
import { type KernelError, ok, type Result } from './kernel-primitives.js';
import { projectionFar } from './math.js';
import type { KernelStandardPipelineFrame } from './types.js';

/** Storage/sampled texture format used by every per-view HZB depth pyramid. */
export const DEPTH_PYRAMID_FORMAT = 'r32float' as const;
/** Empty-depth sentinel matching `depth-pyramid-sample.wgsl` (`DEPTH_PYRAMID_EMPTY_DEPTH`). */
export const DEPTH_PYRAMID_EMPTY_DEPTH = 3.402823e38;
/**
 * Finite far-plane surrogate for infinite Reverse-Z perspective projections (`far = Infinity`).
 * Stays well below `DEPTH_PYRAMID_EMPTY_DEPTH` so `linearizeViewDepth` produces exact `near / d`
 * without `Infinity / Infinity = NaN` or empty-sentinel rejection (`DTL-P0-6`).
 */
export const KERNEL_INFINITE_REVERSE_Z_FAR = 1e16;
/** Authoritative `binding(3)` slot for `texture_depth_multisampled_2d` in MSAA HZB compute seed. */
export { DEPTH_PYRAMID_SEED_MSAA_BINDING };
/** UE 5.9 `FHZBBuildCS::kMaxMipBatchSize` / `HZB.usf` `MAX_MIP_BATCH_SIZE`: up to 4 mips per LDS dispatch. */
export const HZB_MAX_MIP_BATCH_SIZE = 4;
/** UE 5.9 `HZB.usf` `GROUP_TILE_SIZE`: 8x8 workgroup covering 8x8 -> 4x4 -> 2x2 -> 1x1 mips. */
export const HZB_GROUP_TILE_SIZE = 8;
/** Multi-mip HZB budget for screen-space SSAO (`mip 0..3`, driven by `ambientOcclusionMipLevelFactor`). */
export const FORWARD_AO_ONLY_HZB_MIPS = 4;
/** Forward Inline SSR HZB budget: 6 mips (`traceSsrRay` reads up to mip 5). */
export { FORWARD_INLINE_SSR_HZB_MIPS, invertKernelProjectionMat4, SHARED_VIEW_HZB_EXTRA_KEY };

/** Targets extra key for the authoritative `KernelDepthPyramidPlan` paired with `hzb`. */
const SHARED_VIEW_HZB_PLAN_EXTRA_SLOT = 'hzbPlan' as const;

export { SHARED_VIEW_HZB_PLAN_EXTRA_SLOT as SHARED_VIEW_HZB_PLAN_EXTRA_KEY };

/** Targets extra key for the optional per-view closest HZB texture. */
const SHARED_VIEW_HZB_CLOSEST_EXTRA_SLOT = 'hzb-closest' as const;

export { SHARED_VIEW_HZB_CLOSEST_EXTRA_SLOT as SHARED_VIEW_HZB_CLOSEST_EXTRA_KEY };

/** Targets extra key for the authoritative `KernelDepthPyramidPlan` paired with `hzb-closest`. */
const SHARED_VIEW_HZB_CLOSEST_PLAN_EXTRA_SLOT = 'hzb-closest-plan' as const;

export { SHARED_VIEW_HZB_CLOSEST_PLAN_EXTRA_SLOT as SHARED_VIEW_HZB_CLOSEST_PLAN_EXTRA_KEY };

export type KernelDepthPyramidReduction = 'furthest' | 'closest';
export type KernelDepthPyramidMsaaMode = boolean | 'nearest' | 'all-samples';

export interface KernelDepthPyramidExtent {
  readonly width: number;
  readonly height: number;
}

export interface KernelDepthPyramidLevelPlan extends KernelDepthPyramidExtent {
  readonly level: number;
}

export interface KernelDepthPyramidPlan {
  readonly extent: KernelDepthPyramidExtent;
  readonly mipLevelCount: number;
  readonly levels: readonly KernelDepthPyramidLevelPlan[];
  readonly paddedView: boolean;
}

/** Rounds a positive integer up to the next power of two. */
export function nextPowerOfTwo(value: number): number {
  let v = Math.max(1, value | 0);
  v -= 1;
  v |= v >> 1;
  v |= v >> 2;
  v |= v >> 4;
  v |= v >> 8;
  v |= v >> 16;
  return v + 1;
}

/** True for odd mip levels that must render to a scratch texture on WebGL2 / non-compute raster paths. */
export function isOddMipScratchLevel(mipLevel: number): boolean {
  return (mipLevel & 1) === 1;
}

function extractPerspectiveRange(
  p22: number,
  p32: number,
  nearIn: number | undefined,
  farIn: number | undefined,
): {
  readonly near: number | undefined;
  readonly far: number | undefined;
  readonly infinite: boolean;
} {
  let near = nearIn;
  let far = farIn;
  let infinite = false;
  if (p22 > 1e-8 && p32 > 1e-8) {
    // Finite Reverse-Z perspective: p22 = near / (far - near), p32 = far * near / (far - near).
    if (near === undefined) near = p32 / (1 + p22);
    if (far === undefined) far = p32 / p22;
  } else if (Math.abs(p22) <= 1e-8 && p32 > 1e-8) {
    // Infinite Reverse-Z perspective: p22 = 0, p32 = near, far = Infinity.
    if (near === undefined) near = p32;
    if (far === undefined) far = KERNEL_INFINITE_REVERSE_Z_FAR;
    infinite = true;
  } else if (p22 < -1e-8 && p32 < -1e-8) {
    // Standard-Z perspective: p22 = far / (near - far), p32 = far * near / (near - far).
    if (near === undefined) near = p32 / p22;
    if (far === undefined) far = p32 / (1 + p22);
  }
  return { near, far, infinite };
}

function extractOrthoRange(
  p22: number,
  p32: number,
  nearIn: number | undefined,
  farIn: number | undefined,
): { readonly near: number | undefined; readonly far: number | undefined } {
  if (Math.abs(p22) <= 1e-8) return { near: nearIn, far: farIn };
  // Reverse-Z ortho: d = (far - z) / (far - near) -> p22 = 1 / (far - near), p32 = far / (far - near).
  const range = 1 / Math.abs(p22);
  const far = farIn ?? p32 * range;
  const near = nearIn ?? far - range;
  return { near, far };
}

/**
 * Extracts finite, infinite-Reverse-Z-safe `[near, far, isOrtho]` camera projection parameters
 * for `depth-pyramid-sample.wgsl:linearizeViewDepth` (`DTL-P0-6`).
 */
export function extractProjectionNearFar(camera: {
  readonly near?: number | undefined;
  readonly far?: number | undefined;
  readonly proj?: ArrayLike<number> | undefined;
}): {
  readonly near: number;
  readonly far: number;
  readonly isOrtho: number;
  readonly isInfiniteFar: boolean;
} {
  const proj = camera.proj;
  const isOrtho = proj !== undefined && Math.abs(proj[15] ?? 0) > 0.5 ? 1 : 0;
  let near = camera.near;
  let far = projectionFar(camera);
  let isInfiniteFar = far === Number.POSITIVE_INFINITY;

  if ((near === undefined || far === undefined) && proj !== undefined && proj.length >= 16) {
    const p22 = proj[10] ?? 0;
    const p32 = proj[14] ?? 0;
    if (isOrtho === 0) {
      const extracted = extractPerspectiveRange(p22, p32, near, far);
      near = extracted.near;
      far = extracted.far;
      isInfiniteFar = isInfiniteFar || extracted.infinite;
    } else {
      const extracted = extractOrthoRange(p22, p32, near, far);
      near = extracted.near;
      far = extracted.far;
    }
  }

  const safeNear = near !== undefined && Number.isFinite(near) ? Math.max(1e-4, near) : 0.1;
  const rawFar =
    far === undefined
      ? 1000
      : !Number.isFinite(far) || far >= KERNEL_INFINITE_REVERSE_Z_FAR
        ? KERNEL_INFINITE_REVERSE_Z_FAR
        : far;
  const safeFar = Math.min(KERNEL_INFINITE_REVERSE_Z_FAR, Math.max(safeNear + 1e-2, rawFar));
  return { near: safeNear, far: safeFar, isOrtho, isInfiniteFar };
}

/**
 * Infinite-Reverse-Z-safe linear view-depth conversion matching `depth-pyramid-sample.wgsl:linearizeViewDepth`.
 * Never produces `Infinity / Infinity = NaN` when `far === Infinity` (`DTL-P0-6`).
 */
export function linearizeReverseZDepth(
  depth: number,
  near: number,
  far: number,
  isOrtho = 0,
): number {
  if (
    !(depth > 0 && depth <= 1 && Number.isFinite(depth)) ||
    !(near > 0 && Number.isFinite(near))
  ) {
    return DEPTH_PYRAMID_EMPTY_DEPTH;
  }
  if (isOrtho > 0.5) {
    if (!(far > near && Number.isFinite(far))) return DEPTH_PYRAMID_EMPTY_DEPTH;
    return far - depth * (far - near);
  }
  const nearOverFar =
    Number.isFinite(far) && far > near && far < DEPTH_PYRAMID_EMPTY_DEPTH ? near / far : 0;
  const denom = depth + (1 - depth) * nearOverFar;
  if (!(denom > 0 && Number.isFinite(denom))) return DEPTH_PYRAMID_EMPTY_DEPTH;
  const distance = near / denom;
  return Number.isFinite(distance) && distance > 0 && distance < DEPTH_PYRAMID_EMPTY_DEPTH
    ? distance
    : DEPTH_PYRAMID_EMPTY_DEPTH;
}

/** Inverse of `linearizeReverseZDepth`, matching `depth-pyramid-sample.wgsl:projectViewDepth`. */
export function projectReverseZViewDepth(
  distance: number,
  near: number,
  far: number,
  isOrtho = 0,
): number {
  if (
    !(distance > 0 && distance < DEPTH_PYRAMID_EMPTY_DEPTH && Number.isFinite(distance)) ||
    !(near > 0 && Number.isFinite(near))
  ) {
    return 0;
  }
  if (isOrtho > 0.5) {
    if (!(far > near && Number.isFinite(far))) return 0;
    return (far - distance) / (far - near);
  }
  if (!Number.isFinite(far) || far >= KERNEL_INFINITE_REVERSE_Z_FAR) {
    return near / distance;
  }
  if (!(far > near)) return 0;
  return ((far - distance) / (far - near)) * (near / distance);
}

/**
 * Derives the HZB pyramid extent and mip chain for a view of `width x height`.
 * Padded view uses `mip0 = nextPow2(ceil(W / 2)) x nextPow2(ceil(H / 2))`,
 * matching `9f09ae2490~1:packages/render/src/depth-pyramid/{plan,graph}.ts`.
 */
export function buildKernelDepthPyramidPlan(
  width: number,
  height: number,
  options: { readonly paddedView?: boolean; readonly mipLevelLimit?: number } = {},
): KernelDepthPyramidPlan {
  const paddedView = options.paddedView ?? true;
  const clampedW = Math.max(1, width | 0);
  const clampedH = Math.max(1, height | 0);
  const halfW = Math.max(1, paddedView ? Math.ceil(clampedW / 2) : Math.floor(clampedW / 2));
  const halfH = Math.max(1, paddedView ? Math.ceil(clampedH / 2) : Math.floor(clampedH / 2));
  const level0W = paddedView ? nextPowerOfTwo(halfW) : halfW;
  const level0H = paddedView ? nextPowerOfTwo(halfH) : halfH;

  const levels: KernelDepthPyramidLevelPlan[] = [];
  let cw = level0W;
  let ch = level0H;
  let level = 0;
  const limit = options.mipLevelLimit !== undefined ? Math.max(1, options.mipLevelLimit | 0) : 32;
  while (levels.length < limit) {
    levels.push({ level, width: cw, height: ch });
    if (cw === 1 && ch === 1) break;
    cw = Math.max(1, Math.floor(cw / 2));
    ch = Math.max(1, Math.floor(ch / 2));
    level += 1;
  }
  return {
    extent: { width: level0W, height: level0H },
    mipLevelCount: levels.length,
    levels,
    paddedView,
  };
}

/**
 * Authoritative AO HZB mip level count.
 * GTAO needs `3 + max(0, 2 - qualityPerm)` levels on both Forward and Deferred;
 * Multi-mip SSAO uses `FORWARD_AO_ONLY_HZB_MIPS` (`4` levels) driven by `ambientOcclusionMipLevelFactor`.
 */
export function standardAoHzbLevels(input: {
  readonly renderPath?: 'forward' | 'deferred' | undefined;
  readonly aoMethod?: 'ssao' | 'gtao' | undefined;
  readonly aoQualityPermutation?: number | undefined;
}): number {
  if (input.aoMethod === 'gtao') {
    const perm = Math.max(0, Math.min(4, input.aoQualityPermutation ?? 2));
    return 3 + Math.max(0, 2 - perm);
  }
  return FORWARD_AO_ONLY_HZB_MIPS;
}

export interface KernelHzbMipBudgetInput {
  readonly renderPath?: 'forward' | 'deferred' | undefined;
  readonly ambientOcclusion?: boolean | undefined;
  readonly aoMethod?: 'ssao' | 'gtao' | undefined;
  readonly aoQualityPermutation?: number | undefined;
  readonly inlineSsr?: boolean | undefined;
  readonly deferredSsr?: boolean | undefined;
  readonly occlusionCulling?: boolean | undefined;
  readonly volumetricFog?: boolean | undefined;
}

/**
 * Resolves the explicit `mipLevelLimit` budget for the single shared per-view HZB:
 * - Deferred SSR / Occlusion Culling / Volumetric Fog: `undefined` (full chain)
 * - Forward Inline SSR: `6`
 * - Deferred GTAO (no SSR): `3 + max(0, 2 - qualityPerm)`
 * - Forward AO-only: `1`
 */
export function resolveKernelViewHzbMipLimit(input: KernelHzbMipBudgetInput): number | undefined {
  if (
    input.deferredSsr === true ||
    input.occlusionCulling === true ||
    input.volumetricFog === true
  ) {
    return undefined;
  }
  let required = 0;
  if (input.inlineSsr === true) {
    required = Math.max(required, FORWARD_INLINE_SSR_HZB_MIPS);
  }
  if (input.ambientOcclusion === true) {
    required = Math.max(required, standardAoHzbLevels(input));
  }
  return required > 0 ? required : undefined;
}

export interface KernelDepthPyramidBatchPass {
  readonly kind: 'seed' | 'reduce';
  readonly firstMip: number;
  readonly mipCount: 1 | 2 | 3 | 4;
  readonly mips: readonly number[];
  readonly sourceMip?: number | undefined;
}

/**
 * True when `coarse` can be computed from `fine` inside an 8x8 workgroup LDS 2x2 step
 * without cross-workgroup halo reads: every axis is either an exact `/2` halving or already
 * clamped at `1 -> 1` (covering rectangular power-of-2 tails such as `2x1 -> 1x1`).
 */
export function canReduceDepthPyramidLdsStep(
  fine: KernelDepthPyramidLevelPlan | undefined,
  coarse: KernelDepthPyramidLevelPlan | undefined,
): boolean {
  if (fine === undefined || coarse === undefined) return false;
  const widthExact = fine.width === coarse.width * 2 || (fine.width === 1 && coarse.width === 1);
  const heightExact =
    fine.height === coarse.height * 2 || (fine.height === 1 && coarse.height === 1);
  return widthExact && heightExact;
}

/**
 * Plans the UE 5.9 `FHZBBuildCS` compute dispatch schedule (up to `HZB_MAX_MIP_BATCH_SIZE = 4`
 * mips per LDS pass, cleanly truncating tail batches to 1..3 mips and breaking before any odd
 * unpadded step that requires a 3-texel overlapping footprint).
 */
export function planKernelDepthPyramidComputeBatches(
  plan: KernelDepthPyramidPlan,
  options: {
    readonly maxBatchSize?: number | undefined;
    readonly allowSeedBatching?: boolean | undefined;
    readonly allowReduceBatching?: boolean | undefined;
  } = {},
): readonly KernelDepthPyramidBatchPass[] {
  const cap = Math.max(
    1,
    Math.min(HZB_MAX_MIP_BATCH_SIZE, (options.maxBatchSize ?? HZB_MAX_MIP_BATCH_SIZE) | 0),
  );
  const allowSeedBatching = options.allowSeedBatching !== false;
  const allowReduceBatching = options.allowReduceBatching !== false;
  const batches: KernelDepthPyramidBatchPass[] = [];
  let cursor = 0;
  while (cursor < plan.mipLevelCount) {
    const kind: 'seed' | 'reduce' = cursor === 0 ? 'seed' : 'reduce';
    const maxForPass = (kind === 'seed' ? allowSeedBatching : allowReduceBatching) ? cap : 1;
    const mips: number[] = [cursor];
    while (
      mips.length < maxForPass &&
      cursor + mips.length < plan.mipLevelCount &&
      canReduceDepthPyramidLdsStep(
        plan.levels[cursor + mips.length - 1],
        plan.levels[cursor + mips.length],
      )
    ) {
      mips.push(cursor + mips.length);
    }
    batches.push({
      kind,
      firstMip: cursor,
      mipCount: mips.length as 1 | 2 | 3 | 4,
      mips,
      ...(kind === 'reduce' ? { sourceMip: cursor - 1 } : {}),
    });
    cursor += mips.length;
  }
  return batches;
}

export interface KernelDepthPyramidBatchShaderSet {
  readonly batch2: ShaderProgramId;
  readonly batch3: ShaderProgramId;
  readonly batch4: ShaderProgramId;
}

export interface KernelDepthPyramidShaders {
  readonly seedFurthestCompute: ShaderProgramId;
  readonly seedFurthestMsaaCompute: ShaderProgramId;
  readonly seedFurthestMsaaAllSamplesCompute?: ShaderProgramId | undefined;
  readonly seedClosestCompute?: ShaderProgramId | undefined;
  readonly seedFurthestBatchCompute?: KernelDepthPyramidBatchShaderSet | undefined;
  readonly seedClosestBatchCompute?: KernelDepthPyramidBatchShaderSet | undefined;
  readonly reduceFurthestCompute: ShaderProgramId;
  readonly reduceClosestCompute?: ShaderProgramId | undefined;
  readonly reduceFurthestBatchCompute?: ShaderProgramId | undefined;
  readonly reduceFurthestBatch4Compute?: KernelDepthPyramidBatchShaderSet | undefined;
  readonly reduceClosestBatch4Compute?: KernelDepthPyramidBatchShaderSet | undefined;
  readonly seedFurthestFragment: ShaderProgramId;
  readonly seedFurthestPaddedFragment: ShaderProgramId;
  readonly seedClosestFragment?: ShaderProgramId | undefined;
  readonly seedClosestPaddedFragment?: ShaderProgramId | undefined;
  readonly reduceFurthestFragment: ShaderProgramId;
  readonly reduceClosestFragment?: ShaderProgramId | undefined;
  dispose?(): void;
}

function appendBatchShaderIds(
  out: (ShaderProgramId | undefined)[],
  set: KernelDepthPyramidBatchShaderSet | undefined,
): void {
  if (set === undefined) return;
  out.push(set.batch2, set.batch3, set.batch4);
}

/** Destroys every non-zero shader program owned by a `KernelDepthPyramidShaders` set. */
export function destroyKernelDepthPyramidShaders(
  assets: KernelAssetApi,
  shaders: KernelDepthPyramidShaders,
): void {
  const ids: (ShaderProgramId | undefined)[] = [
    shaders.seedFurthestCompute,
    shaders.seedFurthestMsaaCompute,
    shaders.seedFurthestMsaaAllSamplesCompute,
    shaders.seedClosestCompute,
    shaders.reduceFurthestCompute,
    shaders.reduceClosestCompute,
    shaders.reduceFurthestBatchCompute,
    shaders.seedFurthestFragment,
    shaders.seedFurthestPaddedFragment,
    shaders.seedClosestFragment,
    shaders.seedClosestPaddedFragment,
    shaders.reduceFurthestFragment,
    shaders.reduceClosestFragment,
  ];
  appendBatchShaderIds(ids, shaders.seedFurthestBatchCompute);
  appendBatchShaderIds(ids, shaders.seedClosestBatchCompute);
  appendBatchShaderIds(ids, shaders.reduceFurthestBatch4Compute);
  appendBatchShaderIds(ids, shaders.reduceClosestBatch4Compute);
  const seen = new Set<ShaderProgramId>();
  for (const id of ids) {
    if (id !== undefined && id !== 0 && !seen.has(id)) {
      seen.add(id);
      assets.destroyShaderProgram(id);
    }
  }
}

/** Publishes the authoritative `KernelDepthPyramidPlan` onto `targets.extras['hzbPlan']` (or `'hzb-closest-plan'`). */
export function publishKernelDepthPyramidPlan(
  targets: KernelPipelineTargets | undefined,
  plan: KernelDepthPyramidPlan,
  reduction: KernelDepthPyramidReduction = 'furthest',
): void {
  if (targets === undefined) return;
  const key =
    reduction === 'closest'
      ? SHARED_VIEW_HZB_CLOSEST_PLAN_EXTRA_SLOT
      : SHARED_VIEW_HZB_PLAN_EXTRA_SLOT;
  if (typeof targets.setExtra === 'function') {
    targets.setExtra(key, plan as unknown as KernelGraphTextureHandle);
    return;
  }
  const bag = targets.extras as Record<string, unknown> | undefined;
  if (bag !== undefined) {
    bag[key] = plan;
  }
}

/** Reads the published `KernelDepthPyramidPlan` from `targets.extras['hzbPlan']` (or `'hzb-closest-plan'`). */
export function readKernelDepthPyramidPlan(
  targets: KernelPipelineTargets | undefined,
  reduction: KernelDepthPyramidReduction = 'furthest',
): KernelDepthPyramidPlan | undefined {
  const extras = targets?.extras as Record<string, unknown> | undefined;
  if (extras === undefined) return undefined;
  const key =
    reduction === 'closest'
      ? SHARED_VIEW_HZB_CLOSEST_PLAN_EXTRA_SLOT
      : SHARED_VIEW_HZB_PLAN_EXTRA_SLOT;
  const candidate = extras[key] as Partial<KernelDepthPyramidPlan> | undefined;
  if (
    candidate === undefined ||
    typeof candidate !== 'object' ||
    candidate === null ||
    candidate.extent === undefined ||
    !Array.isArray(candidate.levels) ||
    typeof candidate.mipLevelCount !== 'number'
  ) {
    return undefined;
  }
  return candidate as KernelDepthPyramidPlan;
}

interface ComputeDepthPyramidShaderSet {
  readonly seedFurthestCompute: ShaderProgramId;
  readonly seedFurthestMsaaCompute: ShaderProgramId;
  readonly seedFurthestMsaaAllSamplesCompute: ShaderProgramId;
  readonly seedClosestCompute: ShaderProgramId;
  readonly seedFurthestBatchCompute?: KernelDepthPyramidBatchShaderSet | undefined;
  readonly seedClosestBatchCompute?: KernelDepthPyramidBatchShaderSet | undefined;
  readonly reduceFurthestCompute: ShaderProgramId;
  readonly reduceClosestCompute: ShaderProgramId;
  readonly reduceFurthestBatchCompute: ShaderProgramId;
  readonly reduceFurthestBatch4Compute?: KernelDepthPyramidBatchShaderSet | undefined;
  readonly reduceClosestBatch4Compute?: KernelDepthPyramidBatchShaderSet | undefined;
}

function registerBatchShaderSet(
  assets: KernelAssetApi,
  code: string,
  entryPrefix: string,
  labelPrefix: string,
): Result<KernelDepthPyramidBatchShaderSet, KernelError> {
  const b2 = assets.registerShaderProgram({
    code,
    computeEntryPoint: `${entryPrefix}2`,
    layoutFamilyId: 0,
    label: `${labelPrefix}2`,
  });
  if (!b2.ok) return b2;
  const b3 = assets.registerShaderProgram({
    code,
    computeEntryPoint: `${entryPrefix}3`,
    layoutFamilyId: 0,
    label: `${labelPrefix}3`,
  });
  if (!b3.ok) return b3;
  const b4 = assets.registerShaderProgram({
    code,
    computeEntryPoint: `${entryPrefix}4`,
    layoutFamilyId: 0,
    label: `${labelPrefix}4`,
  });
  if (!b4.ok) return b4;
  return ok({ batch2: b2.value, batch3: b3.value, batch4: b4.value });
}

function registerComputeDepthPyramidShaders(
  assets: KernelAssetApi,
  allowMsaa: boolean,
): Result<ComputeDepthPyramidShaderSet, KernelError> {
  const zero = 0 as ShaderProgramId;
  const s1 = assets.registerShaderProgram({
    code: DEPTH_PYRAMID_SEED_COMPUTE_WGSL,
    computeEntryPoint: 'depth_pyramid_seed_furthest',
    layoutFamilyId: 0,
    label: 'standard.hzb-seed-furthest',
  });
  if (!s1.ok) return s1;

  const sc = assets.registerShaderProgram({
    code: DEPTH_PYRAMID_SEED_COMPUTE_WGSL,
    computeEntryPoint: 'depth_pyramid_seed',
    layoutFamilyId: 0,
    label: 'standard.hzb-seed-closest',
  });
  if (!sc.ok) return sc;

  let msaaResolve = zero;
  let msaaAll = zero;
  if (allowMsaa) {
    const s2 = assets.registerShaderProgram({
      code: DEPTH_PYRAMID_SEED_MSAA_BINDING3_WGSL,
      computeEntryPoint: 'depth_pyramid_seed_furthest_resolve_msaa',
      layoutFamilyId: 0,
      label: 'standard.hzb-seed-furthest-msaa',
    });
    if (!s2.ok) return s2;
    msaaResolve = s2.value;

    const s2All = assets.registerShaderProgram({
      code: DEPTH_PYRAMID_SEED_MSAA_BINDING3_WGSL,
      computeEntryPoint: 'depth_pyramid_seed_furthest_multisampled',
      layoutFamilyId: 0,
      label: 'standard.hzb-seed-furthest-msaa-all',
    });
    if (!s2All.ok) return s2All;
    msaaAll = s2All.value;
  }

  const r1 = assets.registerShaderProgram({
    code: DEPTH_PYRAMID_REDUCE_COMPUTE_WGSL,
    computeEntryPoint: 'depth_pyramid_reduce_furthest',
    layoutFamilyId: 0,
    label: 'standard.hzb-reduce-furthest',
  });
  if (!r1.ok) return r1;

  const rc = assets.registerShaderProgram({
    code: DEPTH_PYRAMID_REDUCE_COMPUTE_WGSL,
    computeEntryPoint: 'depth_pyramid_reduce',
    layoutFamilyId: 0,
    label: 'standard.hzb-reduce-closest',
  });
  if (!rc.ok) return rc;

  const seedFurthestBatch = registerBatchShaderSet(
    assets,
    DEPTH_PYRAMID_SEED_BATCH_COMPUTE_WGSL,
    'depth_pyramid_seed_furthest_batch',
    'standard.hzb-seed-furthest-batch',
  );
  if (!seedFurthestBatch.ok) return seedFurthestBatch;

  const seedClosestBatch = registerBatchShaderSet(
    assets,
    DEPTH_PYRAMID_SEED_BATCH_COMPUTE_WGSL,
    'depth_pyramid_seed_closest_batch',
    'standard.hzb-seed-closest-batch',
  );
  if (!seedClosestBatch.ok) return seedClosestBatch;

  const reduceFurthestBatch = registerBatchShaderSet(
    assets,
    DEPTH_PYRAMID_REDUCE_BATCH4_COMPUTE_WGSL,
    'depth_pyramid_reduce_furthest_batch',
    'standard.hzb-reduce-furthest-batch',
  );
  if (!reduceFurthestBatch.ok) return reduceFurthestBatch;

  const reduceClosestBatch = registerBatchShaderSet(
    assets,
    DEPTH_PYRAMID_REDUCE_BATCH4_COMPUTE_WGSL,
    'depth_pyramid_reduce_closest_batch',
    'standard.hzb-reduce-closest-batch',
  );
  if (!reduceClosestBatch.ok) return reduceClosestBatch;

  return ok({
    seedFurthestCompute: s1.value,
    seedFurthestMsaaCompute: msaaResolve,
    seedFurthestMsaaAllSamplesCompute: msaaAll,
    seedClosestCompute: sc.value,
    seedFurthestBatchCompute: seedFurthestBatch.value,
    seedClosestBatchCompute: seedClosestBatch.value,
    reduceFurthestCompute: r1.value,
    reduceClosestCompute: rc.value,
    reduceFurthestBatchCompute: reduceFurthestBatch.value.batch3,
    reduceFurthestBatch4Compute: reduceFurthestBatch.value,
    reduceClosestBatch4Compute: reduceClosestBatch.value,
  });
}

/** Registers the shared per-view HZB depth pyramid shader programs from `@forgeax/engine-shader`. */
export function createKernelDepthPyramidShaders(
  assets: KernelAssetApi,
  supportsCompute: boolean,
  supportsStorageTexture = supportsCompute,
  supportsMsaaDepth = supportsCompute,
): Result<KernelDepthPyramidShaders, KernelError> {
  const zero = 0 as ShaderProgramId;
  const nativeHzb = supportsCompute && supportsStorageTexture;
  let computeSet: ComputeDepthPyramidShaderSet = {
    seedFurthestCompute: zero,
    seedFurthestMsaaCompute: zero,
    seedFurthestMsaaAllSamplesCompute: zero,
    seedClosestCompute: zero,
    reduceFurthestCompute: zero,
    reduceClosestCompute: zero,
    reduceFurthestBatchCompute: zero,
  };

  if (nativeHzb) {
    const res = registerComputeDepthPyramidShaders(assets, supportsMsaaDepth);
    if (!res.ok) return res;
    computeSet = res.value;
  }

  const sf1 = assets.registerShaderProgram({
    code: DEPTH_PYRAMID_SEED_FRAGMENT_WGSL,
    vertexEntryPoint: 'depth_pyramid_fullscreen',
    fragmentEntryPoint: 'depth_pyramid_seed_furthest_fragment',
    layoutFamilyId: 0,
    colorFormats: [DEPTH_PYRAMID_FORMAT],
    label: 'standard.hzb-seed-furthest-fragment',
  });
  if (!sf1.ok) return sf1;

  const sf2 = assets.registerShaderProgram({
    code: DEPTH_PYRAMID_SEED_FRAGMENT_WGSL,
    vertexEntryPoint: 'depth_pyramid_fullscreen',
    fragmentEntryPoint: 'depth_pyramid_seed_furthest_padded_fragment',
    layoutFamilyId: 0,
    colorFormats: [DEPTH_PYRAMID_FORMAT],
    label: 'standard.hzb-seed-furthest-padded-fragment',
  });
  if (!sf2.ok) return sf2;

  const sfc1 = assets.registerShaderProgram({
    code: DEPTH_PYRAMID_SEED_FRAGMENT_WGSL,
    vertexEntryPoint: 'depth_pyramid_fullscreen',
    fragmentEntryPoint: 'depth_pyramid_seed_fragment',
    layoutFamilyId: 0,
    colorFormats: [DEPTH_PYRAMID_FORMAT],
    label: 'standard.hzb-seed-closest-fragment',
  });
  if (!sfc1.ok) return sfc1;

  const sfc2 = assets.registerShaderProgram({
    code: DEPTH_PYRAMID_SEED_FRAGMENT_WGSL,
    vertexEntryPoint: 'depth_pyramid_fullscreen',
    fragmentEntryPoint: 'depth_pyramid_seed_padded_fragment',
    layoutFamilyId: 0,
    colorFormats: [DEPTH_PYRAMID_FORMAT],
    label: 'standard.hzb-seed-closest-padded-fragment',
  });
  if (!sfc2.ok) return sfc2;

  const rf1 = assets.registerShaderProgram({
    code: DEPTH_PYRAMID_REDUCE_FRAGMENT_WGSL,
    vertexEntryPoint: 'depth_pyramid_fullscreen',
    fragmentEntryPoint: 'depth_pyramid_reduce_furthest_fragment',
    layoutFamilyId: 0,
    colorFormats: [DEPTH_PYRAMID_FORMAT],
    label: 'standard.hzb-reduce-furthest-fragment',
  });
  if (!rf1.ok) return rf1;

  const rfc1 = assets.registerShaderProgram({
    code: DEPTH_PYRAMID_REDUCE_FRAGMENT_WGSL,
    vertexEntryPoint: 'depth_pyramid_fullscreen',
    fragmentEntryPoint: 'depth_pyramid_reduce_fragment',
    layoutFamilyId: 0,
    colorFormats: [DEPTH_PYRAMID_FORMAT],
    label: 'standard.hzb-reduce-closest-fragment',
  });
  if (!rfc1.ok) return rfc1;

  let disposed = false;
  const shaders: KernelDepthPyramidShaders = {
    ...computeSet,
    seedFurthestFragment: sf1.value,
    seedFurthestPaddedFragment: sf2.value,
    seedClosestFragment: sfc1.value,
    seedClosestPaddedFragment: sfc2.value,
    reduceFurthestFragment: rf1.value,
    reduceClosestFragment: rfc1.value,
    dispose() {
      if (disposed) return;
      disposed = true;
      destroyKernelDepthPyramidShaders(assets, shaders);
    },
  };
  return ok(shaders);
}

export interface KernelDepthPyramidGraphOutput {
  readonly texture: KernelGraphTextureHandle;
  readonly pyramidView: KernelGraphTextureViewHandle;
  readonly levelViews: readonly KernelGraphTextureViewHandle[];
  readonly plan: KernelDepthPyramidPlan;
  readonly reduction?: KernelDepthPyramidReduction | undefined;
  readonly execution?: 'compute' | 'fragment' | undefined;
}

export interface AddKernelDepthPyramidOptions {
  readonly label?: string | undefined;
  readonly reduction?: KernelDepthPyramidReduction | undefined;
  readonly depth: KernelGraphTextureHandle;
  readonly depthSampleCount?: 1 | 4 | undefined;
  readonly width?: number | undefined;
  readonly height?: number | undefined;
  readonly paddedView?: boolean | undefined;
  readonly mipLevelLimit?: number | undefined;
  readonly multisampled?: KernelDepthPyramidMsaaMode | undefined;
  readonly supportsCompute: boolean;
  readonly supportsStorageTexture?: boolean | undefined;
  readonly shaders: KernelDepthPyramidShaders;
  /** Optional targets carrier to publish `hzb` / `hzb-closest` extra handles. */
  readonly targets?: MutableKernelPipelineTargets | undefined;
  /** Optional dynamic predicate to skip HZB pyramid execution when no consumer is active. */
  readonly when?: ((frame: KernelStandardPipelineFrame) => boolean) | undefined;
}

interface DepthPyramidLaneContext {
  readonly prefix: string;
  readonly reduction: KernelDepthPyramidReduction;
  readonly options: AddKernelDepthPyramidOptions;
  readonly plan: KernelDepthPyramidPlan;
  readonly levelViews: readonly KernelGraphTextureViewHandle[];
  readonly depthView: KernelGraphTextureViewHandle;
  readonly hasExplicitSize: boolean;
  readonly paddedView: boolean;
  readonly viewUboBytes: Uint8Array;
  readonly writeProjectionUbo: (frame: KernelStandardPipelineFrame) => void;
}

function isComputeSeedMultisampled(
  ctx: DepthPyramidLaneContext,
  frame: KernelStandardPipelineFrame,
): boolean {
  if (ctx.reduction === 'closest' || ctx.options.shaders.seedFurthestMsaaCompute === 0) {
    return false;
  }
  const { multisampled, depthSampleCount } = ctx.options;
  if (multisampled === false || depthSampleCount === 1) return false;
  if (multisampled === true || multisampled === 'nearest' || multisampled === 'all-samples') {
    return true;
  }
  if (depthSampleCount !== undefined) return depthSampleCount > 1;
  return frame.sampleCount === 4;
}

function selectComputeSeedShader(ctx: DepthPyramidLaneContext, msaa: boolean): ShaderProgramId {
  const { shaders, multisampled } = ctx.options;
  if (ctx.reduction === 'closest') {
    return shaders.seedClosestCompute && shaders.seedClosestCompute !== 0
      ? shaders.seedClosestCompute
      : shaders.seedFurthestCompute;
  }
  if (!msaa) return shaders.seedFurthestCompute;
  const wantAllSamples = multisampled === 'all-samples' || multisampled === true;
  if (
    wantAllSamples &&
    shaders.seedFurthestMsaaAllSamplesCompute !== undefined &&
    shaders.seedFurthestMsaaAllSamplesCompute !== 0
  ) {
    return shaders.seedFurthestMsaaAllSamplesCompute;
  }
  return shaders.seedFurthestMsaaCompute !== 0
    ? shaders.seedFurthestMsaaCompute
    : shaders.seedFurthestCompute;
}

function selectComputeReduceShader(ctx: DepthPyramidLaneContext): ShaderProgramId {
  const { shaders } = ctx.options;
  if (
    ctx.reduction === 'closest' &&
    shaders.reduceClosestCompute !== undefined &&
    shaders.reduceClosestCompute !== 0
  ) {
    return shaders.reduceClosestCompute;
  }
  return shaders.reduceFurthestCompute;
}

function selectFragmentSeedShader(ctx: DepthPyramidLaneContext): ShaderProgramId {
  const { shaders } = ctx.options;
  if (ctx.reduction === 'closest') {
    const padded = shaders.seedClosestPaddedFragment;
    const unpadded = shaders.seedClosestFragment;
    if (ctx.paddedView && padded !== undefined && padded !== 0) return padded;
    if (!ctx.paddedView && unpadded !== undefined && unpadded !== 0) return unpadded;
  }
  return ctx.paddedView ? shaders.seedFurthestPaddedFragment : shaders.seedFurthestFragment;
}

function selectFragmentReduceShader(ctx: DepthPyramidLaneContext): ShaderProgramId {
  const { shaders } = ctx.options;
  if (
    ctx.reduction === 'closest' &&
    shaders.reduceClosestFragment !== undefined &&
    shaders.reduceClosestFragment !== 0
  ) {
    return shaders.reduceClosestFragment;
  }
  return shaders.reduceFurthestFragment;
}

function selectBatchShaderForCount(
  set: KernelDepthPyramidBatchShaderSet | undefined,
  mipCount: 1 | 2 | 3 | 4,
): ShaderProgramId {
  if (set === undefined || mipCount < 2) return 0 as ShaderProgramId;
  if (mipCount === 4) return set.batch4;
  if (mipCount === 3) return set.batch3;
  return set.batch2;
}

function selectComputeSeedBatchShaderSet(
  ctx: DepthPyramidLaneContext,
): KernelDepthPyramidBatchShaderSet | undefined {
  const { shaders } = ctx.options;
  return ctx.reduction === 'closest'
    ? shaders.seedClosestBatchCompute
    : shaders.seedFurthestBatchCompute;
}

function selectComputeReduceBatchShaderSet(
  ctx: DepthPyramidLaneContext,
): KernelDepthPyramidBatchShaderSet | undefined {
  const { shaders } = ctx.options;
  return ctx.reduction === 'closest'
    ? shaders.reduceClosestBatch4Compute
    : shaders.reduceFurthestBatch4Compute;
}

function isStaticallySingleSampleSeed(ctx: DepthPyramidLaneContext): boolean {
  return (
    ctx.reduction === 'closest' ||
    ctx.options.shaders.seedFurthestMsaaCompute === 0 ||
    ctx.options.multisampled === false ||
    ctx.options.depthSampleCount === 1
  );
}

function addComputeSeedBatchPass(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  ctx: DepthPyramidLaneContext,
  batch: KernelDepthPyramidBatchPass,
  shader: ShaderProgramId,
  isActive: (frame: KernelStandardPipelineFrame) => boolean,
): Result<void, KernelError> {
  const { prefix, plan, levelViews, depthView, viewUboBytes, writeProjectionUbo } = ctx;
  const dstViews = batch.mips.map((m) => levelViews[m] as KernelGraphTextureViewHandle);
  const mip0Plan = plan.levels[0] as KernelDepthPyramidLevelPlan;
  let seedBg: BindingSetId = 0 as BindingSetId;
  return builder.addComputePass(`${prefix}-seed`, {
    when: isActive,
    textureReads: [depthView],
    textureWrites: dstViews,
    prepare(frame, res) {
      writeProjectionUbo(frame);
      const u = res.writeUniform(viewUboBytes);
      const b = res.beginBindingSet();
      res.bindTexture(b, 0, depthView);
      res.bindTexture(b, 1, dstViews[0] as KernelGraphTextureViewHandle);
      b.bindUniformSlice(2, u.offset, u.length);
      for (let i = 1; i < dstViews.length; i++) {
        res.bindTexture(b, 2 + i, dstViews[i] as KernelGraphTextureViewHandle);
      }
      seedBg = b.finish();
    },
    encode(pass) {
      if (seedBg === 0) return;
      pass.dispatch(
        shader,
        seedBg,
        0,
        0,
        Math.ceil(mip0Plan.width / HZB_GROUP_TILE_SIZE),
        Math.ceil(mip0Plan.height / HZB_GROUP_TILE_SIZE),
        1,
      );
    },
  });
}

function addComputeSingleSeedPass(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  ctx: DepthPyramidLaneContext,
  isActive: (frame: KernelStandardPipelineFrame) => boolean,
): Result<void, KernelError> {
  const { prefix, plan, levelViews, depthView, hasExplicitSize, viewUboBytes, writeProjectionUbo } =
    ctx;
  const mip0 = levelViews[0] as KernelGraphTextureViewHandle;
  const mip0Plan = plan.levels[0] as KernelDepthPyramidLevelPlan;
  let seedBg: BindingSetId = 0 as BindingSetId;
  let seedMsaaActive = false;
  return builder.addComputePass(`${prefix}-seed`, {
    when: isActive,
    textureReads: [depthView],
    textureWrites: [mip0],
    prepare(frame, res) {
      writeProjectionUbo(frame);
      seedMsaaActive = isComputeSeedMultisampled(ctx, frame);
      const u = res.writeUniform(viewUboBytes);
      const b = res.beginBindingSet();
      res.bindTexture(b, seedMsaaActive ? DEPTH_PYRAMID_SEED_MSAA_BINDING : 0, depthView);
      res.bindTexture(b, 1, mip0);
      b.bindUniformSlice(2, u.offset, u.length);
      seedBg = b.finish();
    },
    encode(pass, frame) {
      if (seedBg === 0) return;
      const shader = selectComputeSeedShader(ctx, seedMsaaActive);
      const dw = hasExplicitSize ? mip0Plan.width : Math.max(1, Math.round(frame.width * 0.5));
      const dh = hasExplicitSize ? mip0Plan.height : Math.max(1, Math.round(frame.height * 0.5));
      pass.dispatch(
        shader,
        seedBg,
        0,
        0,
        Math.ceil(dw / HZB_GROUP_TILE_SIZE),
        Math.ceil(dh / HZB_GROUP_TILE_SIZE),
        1,
      );
    },
  });
}

function addComputeReduceBatchPass(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  ctx: DepthPyramidLaneContext,
  batch: KernelDepthPyramidBatchPass,
  shader: ShaderProgramId,
  isActive: (frame: KernelStandardPipelineFrame) => boolean,
): Result<void, KernelError> {
  const { prefix, plan, levelViews, hasExplicitSize } = ctx;
  const srcView = levelViews[
    (batch.sourceMip ?? batch.firstMip - 1) as number
  ] as KernelGraphTextureViewHandle;
  const dstViews = batch.mips.map((m) => levelViews[m] as KernelGraphTextureViewHandle);
  const dstPlan = plan.levels[batch.firstMip] as KernelDepthPyramidLevelPlan;
  const mipLevel = batch.firstMip;
  let reduceBg: BindingSetId = 0 as BindingSetId;
  return builder.addComputePass(`${prefix}-reduce-${batch.firstMip}`, {
    when: isActive,
    textureReads: [srcView],
    textureWrites: dstViews,
    prepare(_frame, res) {
      const b = res.beginBindingSet();
      res.bindTexture(b, 0, srcView);
      for (let i = 0; i < dstViews.length; i++) {
        res.bindTexture(b, 1 + i, dstViews[i] as KernelGraphTextureViewHandle);
      }
      reduceBg = b.finish();
    },
    encode(pass, frame) {
      if (reduceBg === 0) return;
      const dw = hasExplicitSize
        ? dstPlan.width
        : Math.max(1, Math.round(frame.width * 0.5) >> mipLevel);
      const dh = hasExplicitSize
        ? dstPlan.height
        : Math.max(1, Math.round(frame.height * 0.5) >> mipLevel);
      pass.dispatch(
        shader,
        reduceBg,
        0,
        0,
        Math.ceil(dw / HZB_GROUP_TILE_SIZE),
        Math.ceil(dh / HZB_GROUP_TILE_SIZE),
        1,
      );
    },
  });
}

function hasBatchShaderSet(set: KernelDepthPyramidBatchShaderSet | undefined): boolean {
  return set !== undefined && set.batch2 !== 0 && set.batch3 !== 0 && set.batch4 !== 0;
}

function addComputeDepthPyramidPasses(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  ctx: DepthPyramidLaneContext,
): Result<void, KernelError> {
  const { plan, hasExplicitSize } = ctx;
  const isActive = (frame: KernelStandardPipelineFrame): boolean =>
    !frame.compositeOnly && (ctx.options.when === undefined || ctx.options.when(frame));
  const seedBatchSet = selectComputeSeedBatchShaderSet(ctx);
  const reduceBatchSet = selectComputeReduceBatchShaderSet(ctx);
  const allowSeedBatching =
    hasExplicitSize && isStaticallySingleSampleSeed(ctx) && hasBatchShaderSet(seedBatchSet);
  const allowReduceBatching = hasExplicitSize && hasBatchShaderSet(reduceBatchSet);
  const batches = planKernelDepthPyramidComputeBatches(plan, {
    maxBatchSize: HZB_MAX_MIP_BATCH_SIZE,
    allowSeedBatching,
    allowReduceBatching,
  });
  const singleReduceShader = selectComputeReduceShader(ctx);

  for (let i = 0; i < batches.length; i++) {
    const batch = batches[i] as KernelDepthPyramidBatchPass;
    if (batch.kind === 'seed') {
      const batchShader = selectBatchShaderForCount(seedBatchSet, batch.mipCount);
      const res =
        batchShader !== 0
          ? addComputeSeedBatchPass(builder, ctx, batch, batchShader, isActive)
          : addComputeSingleSeedPass(builder, ctx, isActive);
      if (!res.ok) return res;
      continue;
    }
    const batchShader = selectBatchShaderForCount(reduceBatchSet, batch.mipCount);
    const res = addComputeReduceBatchPass(
      builder,
      ctx,
      batch,
      batchShader !== 0 ? batchShader : singleReduceShader,
      isActive,
    );
    if (!res.ok) return res;
  }
  return ok(undefined);
}

function addFragmentDepthPyramidPasses(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  ctx: DepthPyramidLaneContext,
): Result<void, KernelError> {
  const { prefix, plan, levelViews, depthView, hasExplicitSize, viewUboBytes, writeProjectionUbo } =
    ctx;
  const mip0 = levelViews[0] as KernelGraphTextureViewHandle;
  const seedShader = selectFragmentSeedShader(ctx);
  const reduceShader = selectFragmentReduceShader(ctx);

  const isActive = (frame: KernelStandardPipelineFrame): boolean =>
    !frame.compositeOnly && (ctx.options.when === undefined || ctx.options.when(frame));
  // Portable fragment Hi-Z fallback (WebGL2 / no compute / no storage textures):
  // Level 0 (even) renders directly into `pyramid.texture` mip 0.
  let seedBg: BindingSetId = 0 as BindingSetId;
  const seedRes = builder.addRasterPass(`${prefix}-seed`, {
    when: isActive,
    reads: [depthView],
    colorAttachments: [
      { target: mip0, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 0] },
    ],
    prepare(frame, res) {
      writeProjectionUbo(frame);
      const u = res.writeUniform(viewUboBytes);
      const b = res.beginBindingSet();
      res.bindTexture(b, 0, depthView);
      b.bindUniformSlice(1, u.offset, u.length);
      seedBg = b.finish();
    },
    encode(pass) {
      if (seedBg === 0) return;
      pass.drawFullscreen(seedShader, seedBg);
    },
  });
  if (!seedRes.ok) return seedRes;

  // CAP-P0-9 odd-mip scratch + copy alternation:
  // Even mips (`0, 2, 4...`) render directly into `levelViews[m]` while sampling the previous odd
  // mip's `-scratch` texture; odd mips (`1, 3, 5...`) render into `${passName}-scratch` while
  // sampling the previous even mip of `pyramid.texture`, then copy into `levelViews[m]` via
  // `${passName}-publish`. Eliminates every WebGL2 same-texture mip feedback loop.
  const baseW = plan.extent.width;
  const baseH = plan.extent.height;
  let previous: KernelGraphTextureRef = mip0;
  for (let m = 1; m < plan.mipLevelCount; m++) {
    const srcRef = previous;
    const dstView = levelViews[m] as KernelGraphTextureViewHandle;
    const mipLevel = m;
    const passName = `${prefix}-reduce-${m}`;
    const useScratch = isOddMipScratchLevel(m);
    const scratchW = Math.max(1, baseW >>> mipLevel);
    const scratchH = Math.max(1, baseH >>> mipLevel);
    let target: KernelGraphTextureRef = dstView;
    let scratchTex: KernelGraphTextureHandle | undefined;
    if (useScratch) {
      const scratchRes = builder.createTexture(
        `${passName}-scratch`,
        hasExplicitSize
          ? { format: DEPTH_PYRAMID_FORMAT, width: scratchW, height: scratchH }
          : { format: DEPTH_PYRAMID_FORMAT, scale: 0.5 / (1 << mipLevel) },
      );
      if (!scratchRes.ok) return scratchRes;
      scratchTex = scratchRes.value;
      target = scratchTex;
    }
    let reduceBg: BindingSetId = 0 as BindingSetId;
    const reduceRes = builder.addRasterPass(passName, {
      when: isActive,
      reads: [srcRef],
      colorAttachments: [{ target, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 0] }],
      prepare(_frame, res) {
        const b = res.beginBindingSet();
        res.bindTexture(b, 0, srcRef);
        reduceBg = b.finish();
      },
      encode(pass, frame) {
        if (reduceBg === 0) return;
        if (!hasExplicitSize && useScratch) {
          const dw = Math.max(1, Math.round(frame.width * 0.5) >>> mipLevel);
          const dh = Math.max(1, Math.round(frame.height * 0.5) >>> mipLevel);
          pass.setViewport(0, 0, dw, dh, 0, 1);
          pass.setScissor(0, 0, dw, dh);
        }
        pass.drawFullscreen(reduceShader, reduceBg);
      },
    });
    if (!reduceRes.ok) return reduceRes;
    previous = target;
    if (scratchTex !== undefined) {
      const copyRes = builder.addCopyTexturePass(`${passName}-publish`, {
        when: isActive,
        source: scratchTex,
        destination: dstView,
        width: hasExplicitSize
          ? scratchW
          : (frame) => Math.max(1, Math.round(frame.width * 0.5) >>> mipLevel),
        height: hasExplicitSize
          ? scratchH
          : (frame) => Math.max(1, Math.round(frame.height * 0.5) >>> mipLevel),
      });
      if (!copyRes.ok) return copyRes;
    }
  }
  return ok(undefined);
}

function createDepthPyramidPlanAndTexture(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  options: AddKernelDepthPyramidOptions,
  reduction: KernelDepthPyramidReduction,
  prefix: string,
): Result<
  {
    readonly plan: KernelDepthPyramidPlan;
    readonly texture: KernelGraphTextureHandle;
    readonly hasExplicitSize: boolean;
    readonly paddedView: boolean;
  },
  KernelError
> {
  const explicitW = options.width ?? options.targets?.sceneExtent?.width;
  const explicitH = options.height ?? options.targets?.sceneExtent?.height;
  const hasExplicitSize = explicitW !== undefined && explicitH !== undefined;
  const paddedView = hasExplicitSize ? (options.paddedView ?? true) : false;
  const plan = hasExplicitSize
    ? buildKernelDepthPyramidPlan(explicitW, explicitH, {
        paddedView,
        ...(options.mipLevelLimit === undefined ? {} : { mipLevelLimit: options.mipLevelLimit }),
      })
    : buildKernelDepthPyramidPlan(64, 64, {
        paddedView: false,
        mipLevelLimit: options.mipLevelLimit ?? 5,
      });
  const texName =
    reduction === 'closest' && prefix === SHARED_VIEW_HZB_CLOSEST_EXTRA_SLOT
      ? SHARED_VIEW_HZB_CLOSEST_EXTRA_SLOT
      : `${prefix}-${reduction}`;
  const texRes = builder.createTexture(
    texName,
    hasExplicitSize
      ? {
          format: DEPTH_PYRAMID_FORMAT,
          width: plan.extent.width,
          height: plan.extent.height,
          mipLevelCount: plan.mipLevelCount,
        }
      : {
          format: DEPTH_PYRAMID_FORMAT,
          scale: 0.5,
          mipLevelCount: plan.mipLevelCount,
        },
  );
  if (!texRes.ok) return texRes;
  return ok({ plan, texture: texRes.value, hasExplicitSize, paddedView });
}

/**
 * Installs a single per-view `r32float` conservative HZB pyramid (`hzb-seed` + `hzb-reduce-1..N`)
 * into `KernelRenderGraph`, backed by `TransientTexturePool`.
 */
export function addKernelDepthPyramidPasses(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  options: AddKernelDepthPyramidOptions,
): Result<KernelDepthPyramidGraphOutput, KernelError> {
  const reduction: KernelDepthPyramidReduction = options.reduction ?? 'furthest';
  const defaultPrefix =
    reduction === 'closest' ? SHARED_VIEW_HZB_CLOSEST_EXTRA_SLOT : SHARED_VIEW_HZB_EXTRA_SLOT;
  const prefix = options.label ?? defaultPrefix;
  const setupRes = createDepthPyramidPlanAndTexture(builder, options, reduction, prefix);
  if (!setupRes.ok) return setupRes;
  const { plan, texture, hasExplicitSize, paddedView } = setupRes.value;

  const levelViews: KernelGraphTextureViewHandle[] = [];
  for (let m = 0; m < plan.mipLevelCount; m++) {
    levelViews.push(builder.view(texture, { baseMipLevel: m, mipLevelCount: 1 }));
  }
  const pyramidView = builder.view(texture, {
    baseMipLevel: 0,
    mipLevelCount: plan.mipLevelCount,
  });
  const depthView = builder.view(options.depth, { aspect: 'depth-only' });
  const viewUboF32 = new Float32Array(4); // temporalProjection: [near, far, isOrtho, 0]
  const viewUboBytes = new Uint8Array(viewUboF32.buffer);

  const writeProjectionUbo = (frame: KernelStandardPipelineFrame): void => {
    const { near, far, isOrtho } = extractProjectionNearFar(frame.camera);
    viewUboF32[0] = near;
    viewUboF32[1] = far;
    viewUboF32[2] = isOrtho;
    viewUboF32[3] = 0;
  };

  const laneCtx: DepthPyramidLaneContext = {
    prefix,
    reduction,
    options,
    plan,
    levelViews,
    depthView,
    hasExplicitSize,
    paddedView,
    viewUboBytes,
    writeProjectionUbo,
  };
  const nativeHzb =
    options.supportsCompute &&
    (options.supportsStorageTexture ?? true) &&
    options.shaders.seedFurthestCompute !== 0;
  const laneRes = nativeHzb
    ? addComputeDepthPyramidPasses(builder, laneCtx)
    : addFragmentDepthPyramidPasses(builder, laneCtx);
  if (!laneRes.ok) return laneRes;

  options.targets?.setExtra?.(
    reduction === 'closest' ? SHARED_VIEW_HZB_CLOSEST_EXTRA_SLOT : SHARED_VIEW_HZB_EXTRA_SLOT,
    texture,
  );
  publishKernelDepthPyramidPlan(options.targets, plan, reduction);

  return ok({
    texture,
    pyramidView,
    levelViews,
    plan,
    reduction,
    execution: nativeHzb ? 'compute' : 'fragment',
  });
}

/** Lazy memoized per-view HZB accessor matching `9f09ae2490~1:standard-view-hzb.ts:ReadViewHzb`. */
export type ReadKernelViewHzb = () => Result<KernelDepthPyramidGraphOutput, KernelError>;

/**
 * Binds ONE lazy memoized depth pyramid to a specific opaque depth version.
 * Multiple consumers calling the returned function share the exact same passes and texture;
 * if no consumer calls it, zero textures and zero passes are emitted.
 */
export function createKernelViewHzb(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  options: AddKernelDepthPyramidOptions,
): ReadKernelViewHzb {
  let memoized: Result<KernelDepthPyramidGraphOutput, KernelError> | undefined;
  return () => {
    if (memoized !== undefined) return memoized;
    memoized = addKernelDepthPyramidPasses(builder, {
      ...options,
      paddedView: options.paddedView ?? true,
    });
    return memoized;
  };
}

export interface KernelViewHzbRegistryBaseOptions {
  readonly width?: number | undefined;
  readonly height?: number | undefined;
  readonly paddedView?: boolean | undefined;
  readonly mipLevelLimit?: number | undefined;
  readonly supportsCompute: boolean;
  readonly supportsStorageTexture?: boolean | undefined;
  readonly shaders: KernelDepthPyramidShaders;
  readonly targets?: MutableKernelPipelineTargets | undefined;
}

export interface KernelViewHzbRegistry {
  /** Lazily returns the single shared furthest HZB (`hzb`) for `depth`. */
  furthest(
    depth: KernelGraphTextureHandle,
    overrides?: Partial<
      Pick<
        AddKernelDepthPyramidOptions,
        'label' | 'mipLevelLimit' | 'multisampled' | 'depthSampleCount' | 'paddedView'
      >
    >,
  ): Result<KernelDepthPyramidGraphOutput, KernelError>;
  /** Lazily returns the optional closest HZB (`hzb-closest`) for `depth` ONLY when requested. */
  closest(
    depth: KernelGraphTextureHandle,
    overrides?: Partial<
      Pick<AddKernelDepthPyramidOptions, 'label' | 'mipLevelLimit' | 'paddedView'>
    >,
  ): Result<KernelDepthPyramidGraphOutput, KernelError>;
  /** True if `reduction` has already been built for `depth`. */
  has(depth: KernelGraphTextureHandle, reduction?: KernelDepthPyramidReduction): boolean;
}

/**
 * Per-view HZB registry enforcing single-authority memoization per `(depth, reduction)`:
 * all consumers of the same depth version share ONE `hzb` furthest pyramid, and `hzb-closest`
 * is allocated ONLY when an explicit consumer requests it.
 */
export function createKernelViewHzbRegistry(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  base: KernelViewHzbRegistryBaseOptions,
): KernelViewHzbRegistry {
  const entries = new Map<string, ReadKernelViewHzb>();
  const keyOf = (depth: KernelGraphTextureHandle, reduction: KernelDepthPyramidReduction): string =>
    `${depth.id}:${reduction}`;

  const resolve = (
    depth: KernelGraphTextureHandle,
    reduction: KernelDepthPyramidReduction,
    overrides?: Partial<
      Pick<
        AddKernelDepthPyramidOptions,
        'label' | 'mipLevelLimit' | 'multisampled' | 'depthSampleCount' | 'paddedView'
      >
    >,
  ): Result<KernelDepthPyramidGraphOutput, KernelError> => {
    const key = keyOf(depth, reduction);
    let reader = entries.get(key);
    if (reader === undefined) {
      reader = createKernelViewHzb(builder, {
        ...base,
        ...overrides,
        depth,
        reduction,
      });
      entries.set(key, reader);
    }
    return reader();
  };

  return {
    furthest: (depth, overrides) => resolve(depth, 'furthest', overrides),
    closest: (depth, overrides) => resolve(depth, 'closest', overrides),
    has: (depth, reduction = 'furthest') => entries.has(keyOf(depth, reduction)),
  };
}
