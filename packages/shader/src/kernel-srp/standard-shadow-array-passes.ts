// Wave D Reverse-Z 3-Typed-Array Shadow Pool & Graph Passes (`E-P0-3`, `E-P0-4`, `R3-P0-2`):
//   - `t_shadow_csm`:   `depth32float` `2d-array` (`layers = max(2, cascadeCount)`)
//   - `t_shadow_spot`:  `depth32float` `2d-array` (`layers = max(2, spotCount)`, cap 8 on 4-BGL / 4 on WebGL2)
//   - `t_shadow_point`: lazy `depth32float` `cube-array` (`layers = 24`, 4 cubes x 6 faces, gated on `supportsCubeArrayDepth`)
//   - Reverse-Z `clearDepth: 0.0`, `depthCompare: 'greater-equal'`, per-layer `2d` views (`baseArrayLayer`).
//   - Deletes legacy monolithic 36-slot 2D shadow atlas & `standard-primary-shadow-extract` + dummy `r8unorm`.

import {
  encodeClusterLodPairedIndirectDraws,
  prepareClusterLodRowSliceBindings,
} from './cluster-lod/cluster-lod-graph-passes.js';
import type { ClusterLodPreparedInstanceDraw } from './cluster-lod/cluster-lod-types.js';
import type {
  KernelAssetApi,
  KernelGraphFrameResources,
  KernelGraphLoadOp,
  KernelGraphRasterEncoder,
  KernelGraphTextureHandle,
  KernelRenderGraphBuilderLike,
} from './kernel-interfaces.js';
import {
  DRAW_FLAG_DYNAMIC_ONLY,
  DRAW_FLAG_INSTANCING,
  DRAW_FLAG_SHADOW_CASTER_ONLY,
  DRAW_FLAG_STATIC_ONLY,
  SORT_MATERIAL_PSO,
} from './kernel-interfaces.js';
import type { BindingSetId, CullId, ShaderProgramId, TextureId } from './kernel-primitives.js';
import {
  type KernelError,
  ok,
  PASS_TAG_SHADOW_DEPTH,
  type Result,
  TEXTURE_FORMAT_DEPTH32_FLOAT,
  type TextureFormatCode,
} from './kernel-primitives.js';
import {
  hasPassShaderDescriptor,
  resolveShaderForPass,
  selectValidBuiltinShader,
} from './pass-shader-resolution.js';
import { OBJ_FLAG_CAST_SHADOW, OBJ_FLAG_STATIC } from './scene-delta.js';
import {
  type ChangedShadowBoundsTracker,
  type KernelShadowCacheController,
  type KernelTypedShadowArrayCache,
  MIN_SHADOW_ARRAY_LAYERS,
  resolveTypedShadowArrayShapes,
  type ShadowViewInvalidationReason,
  type TypedShadowArrayShapeRequest,
  type TypedShadowArrayShapes,
} from './shadow-cache.js';
import {
  encodeFallbackDepthDraws,
  FALLBACK_DEPTH_UBO_FLOATS,
  forEachUnexcludedQueueRange,
  type KernelStandardGraphTopology,
  type PreparedFallbackDepthBatch,
  prepareFallbackDepthDraws,
} from './standard-graph-passes.js';
import { GPU_TEX_RENDER_ATTACHMENT, GPU_TEX_TEXTURE_BINDING } from './standard-renderer-helpers.js';
import type {
  KernelStandardPipelineFrame,
  KernelStandardPointShadowState,
  KernelStandardSpotShadowState,
} from './types.js';

export const STANDARD_SHADOW_CSM_TARGET = 'standard-shadow-csm' as const;
export const STANDARD_SHADOW_CSM_STATIC_TARGET = 'standard-shadow-csm-static' as const;
export const STANDARD_SHADOW_SPOT_TARGET = 'standard-shadow-spot' as const;
export const STANDARD_SHADOW_POINT_TARGET = 'standard-shadow-point' as const;

const GPU_TEX_COPY_SRC = 0x01;
const GPU_TEX_COPY_DST = 0x02;
const SKINNED_SHADOW_QUEUE_MIN = 2451;
const SKINNED_SHADOW_QUEUE_MAX = 2490;

export interface TypedShadowArrayDims {
  readonly csmTileDim: number;
  readonly spotTileDim: number;
  readonly pointTileDim: number;
}

export interface TypedShadowArrayEnsureResult {
  readonly shapes: TypedShadowArrayShapes;
  readonly csmTextureId: TextureId | undefined;
  readonly spotTextureId: TextureId | undefined;
  readonly pointTextureId: TextureId | undefined;
  readonly reallocatedCsm: boolean;
  readonly reallocatedSpot: boolean;
  readonly reallocatedPoint: boolean;
}

interface ArrayTexSlot {
  textureId: TextureId | undefined;
  dim: number;
  layers: number;
}

function makeArrayTexSlot(): ArrayTexSlot {
  return { textureId: undefined, dim: 0, layers: 0 };
}

function ensureArrayTexSlot(
  assets: KernelAssetApi,
  slot: ArrayTexSlot,
  dim: number,
  layers: number,
  _viewDimension: '2d-array' | 'cube-array',
  label: string,
  extraUsage = 0,
): Result<
  { readonly textureId: TextureId | undefined; readonly reallocated: boolean },
  KernelError
> {
  if (layers <= 0 || dim <= 0) {
    if (slot.textureId !== undefined) {
      assets.destroyTexture(slot.textureId);
      slot.textureId = undefined;
      slot.dim = 0;
      slot.layers = 0;
      return ok({ textureId: undefined, reallocated: true });
    }
    return ok({ textureId: undefined, reallocated: false });
  }
  if (slot.textureId !== undefined && slot.dim === dim && slot.layers === layers) {
    return ok({ textureId: slot.textureId, reallocated: false });
  }
  if (slot.textureId !== undefined) {
    assets.destroyTexture(slot.textureId);
    slot.textureId = undefined;
  }
  const created = assets.createTexture({
    width: dim,
    height: dim,
    arrayLayerCount: layers,
    format: TEXTURE_FORMAT_DEPTH32_FLOAT as TextureFormatCode,
    usage: GPU_TEX_TEXTURE_BINDING | GPU_TEX_RENDER_ATTACHMENT | extraUsage,
    label,
  });
  if (!created.ok) return created;
  slot.textureId = created.value;
  slot.dim = dim;
  slot.layers = layers;
  return ok({ textureId: created.value, reallocated: true });
}

/**
 * Persistent GPU texture owner for the 3 typed Reverse-Z shadow arrays
 * (`t_shadow_csm`, optional static CSM cache array, `t_shadow_spot`, lazy `t_shadow_point`).
 */
export class KernelTypedShadowArrayPool {
  private readonly csmSlot = makeArrayTexSlot();
  private readonly staticCsmSlot = makeArrayTexSlot();
  private readonly spotSlot = makeArrayTexSlot();
  private readonly pointSlot = makeArrayTexSlot();
  private boundCsm: TextureId | 0 = 0;
  private boundSpot: TextureId | 0 = 0;
  private boundPoint: TextureId | 0 = 0;

  get csmTextureId(): TextureId | undefined {
    return this.csmSlot.textureId;
  }
  get staticCsmTextureId(): TextureId | undefined {
    return this.staticCsmSlot.textureId;
  }
  get spotTextureId(): TextureId | undefined {
    return this.spotSlot.textureId;
  }
  get pointTextureId(): TextureId | undefined {
    return this.pointSlot.textureId;
  }
  get csmLayers(): number {
    return this.csmSlot.layers;
  }
  get staticCsmLayers(): number {
    return this.staticCsmSlot.layers;
  }
  get spotLayers(): number {
    return this.spotSlot.layers;
  }
  get pointLayers(): number {
    return this.pointSlot.layers;
  }

  hasValidCsm(dim: number, layers: number): boolean {
    return (
      this.csmSlot.textureId !== undefined &&
      this.csmSlot.dim === dim &&
      this.csmSlot.layers === layers
    );
  }

  hasValidStaticCsm(dim: number, layers: number): boolean {
    return (
      this.staticCsmSlot.textureId !== undefined &&
      this.staticCsmSlot.dim === dim &&
      this.staticCsmSlot.layers === layers
    );
  }

  hasValidSpot(dim: number, layers: number): boolean {
    return (
      this.spotSlot.textureId !== undefined &&
      this.spotSlot.dim === dim &&
      this.spotSlot.layers === layers
    );
  }

  hasValidPoint(dim: number, layers: number): boolean {
    return (
      this.pointSlot.textureId !== undefined &&
      this.pointSlot.dim === dim &&
      this.pointSlot.layers === layers
    );
  }

  ensureStaticCsm(
    assets: KernelAssetApi,
    dim: number,
    layers: number,
  ): Result<TextureId | undefined, KernelError> {
    const res = ensureArrayTexSlot(
      assets,
      this.staticCsmSlot,
      dim,
      layers,
      '2d-array',
      'standard.shadow-csm-static-array',
      GPU_TEX_COPY_SRC,
    );
    if (!res.ok) return res;
    return ok(res.value.textureId);
  }

  destroyStaticCsm(assets: KernelAssetApi): void {
    if (this.staticCsmSlot.textureId !== undefined) {
      assets.destroyTexture(this.staticCsmSlot.textureId);
    }
    this.staticCsmSlot.textureId = undefined;
    this.staticCsmSlot.dim = 0;
    this.staticCsmSlot.layers = 0;
  }

  ensure(
    assets: KernelAssetApi,
    cache: KernelTypedShadowArrayCache,
    req: TypedShadowArrayShapeRequest,
    dims: TypedShadowArrayDims,
  ): Result<TypedShadowArrayEnsureResult, KernelError> {
    const shapes = resolveTypedShadowArrayShapes(req);
    const csmRes = ensureArrayTexSlot(
      assets,
      this.csmSlot,
      dims.csmTileDim,
      shapes.activeCsmLayers > 0 ? shapes.csmArrayLayers : 0,
      '2d-array',
      'standard.shadow-csm-array',
      GPU_TEX_COPY_SRC | GPU_TEX_COPY_DST,
    );
    if (!csmRes.ok) return csmRes;
    const spotRes = ensureArrayTexSlot(
      assets,
      this.spotSlot,
      dims.spotTileDim,
      shapes.activeSpotLayers > 0 ? shapes.spotArrayLayers : 0,
      '2d-array',
      'standard.shadow-spot-array',
    );
    if (!spotRes.ok) return spotRes;
    const pointRes = ensureArrayTexSlot(
      assets,
      this.pointSlot,
      dims.pointTileDim,
      shapes.pointCubeArrayLayers,
      'cube-array',
      'standard.shadow-point-cube-array',
    );
    if (!pointRes.ok) return pointRes;

    cache.markPointCubeArrayAllocated(pointRes.value.textureId !== undefined);
    const nextCsm = csmRes.value.textureId ?? (0 as const);
    const nextSpot = spotRes.value.textureId ?? (0 as const);
    const nextPoint = pointRes.value.textureId ?? (0 as const);
    if (nextCsm !== this.boundCsm || nextSpot !== this.boundSpot || nextPoint !== this.boundPoint) {
      assets.setSceneShadowArrays?.(nextCsm, nextSpot, nextPoint);
      this.boundCsm = nextCsm;
      this.boundSpot = nextSpot;
      this.boundPoint = nextPoint;
    }
    return ok({
      shapes,
      csmTextureId: csmRes.value.textureId,
      spotTextureId: spotRes.value.textureId,
      pointTextureId: pointRes.value.textureId,
      reallocatedCsm: csmRes.value.reallocated,
      reallocatedSpot: spotRes.value.reallocated,
      reallocatedPoint: pointRes.value.reallocated,
    });
  }

  destroy(assets: KernelAssetApi): void {
    if (this.csmSlot.textureId !== undefined) assets.destroyTexture(this.csmSlot.textureId);
    if (this.staticCsmSlot.textureId !== undefined) {
      assets.destroyTexture(this.staticCsmSlot.textureId);
    }
    if (this.spotSlot.textureId !== undefined) assets.destroyTexture(this.spotSlot.textureId);
    if (this.pointSlot.textureId !== undefined) assets.destroyTexture(this.pointSlot.textureId);
    assets.setSceneShadowArrays?.(0, 0, 0);
    this.reset();
  }

  reset(): void {
    this.csmSlot.textureId = undefined;
    this.csmSlot.dim = 0;
    this.csmSlot.layers = 0;
    this.staticCsmSlot.textureId = undefined;
    this.staticCsmSlot.dim = 0;
    this.staticCsmSlot.layers = 0;
    this.spotSlot.textureId = undefined;
    this.spotSlot.dim = 0;
    this.spotSlot.layers = 0;
    this.pointSlot.textureId = undefined;
    this.pointSlot.dim = 0;
    this.pointSlot.layers = 0;
    this.boundCsm = 0;
    this.boundSpot = 0;
    this.boundPoint = 0;
  }
}

export interface TypedShadowFrameCacheInput {
  readonly assets: KernelAssetApi;
  readonly pool: KernelTypedShadowArrayPool;
  readonly shadowCache: KernelShadowCacheController;
  readonly supportsScene4Bgl: boolean;
  readonly compositeOnly: boolean;
  readonly skipShadowRender: boolean;
  readonly hasShadowLight: boolean;
  readonly shadowLightIdx: number;
  readonly dirCascadeCount: number;
  readonly totalSlots: number;
  readonly spotShadows: readonly KernelStandardSpotShadowState[];
  readonly pointShadows: readonly KernelStandardPointShadowState[];
  readonly ensured: TypedShadowArrayEnsureResult;
  readonly csmTileDim: number;
  readonly spotTileDim: number;
  readonly pointTileDim: number;
  readonly cascadeVps: readonly Float32Array[];
  readonly cascadeLayerMasks: Uint32Array;
  readonly externalRev: number | undefined;
  readonly internalRev: number;
  readonly allowStaticCache: boolean;
  readonly staggerCascades: boolean;
  readonly hasFeatureShadowDraws: boolean;
  readonly staticCasterCount: number;
  readonly dynamicCasterCount: number;
  readonly staticChanges: ChangedShadowBoundsTracker;
  readonly dynamicChanges: ChangedShadowBoundsTracker;
  readonly staticBudgetBytes: number;
  readonly atlasRenderedOnce: boolean;
}

export interface TypedShadowFrameCacheResult {
  readonly cachedStaticShadowTextureId: TextureId | undefined;
  readonly csmDirtyLayerMask: number;
  readonly spotDirtyLayerMask: number;
  readonly pointDirtyLayerMask: number;
  readonly renderShadowPass: boolean;
  readonly shadowDirtySlotMask: number;
  readonly shadowStaticDirtySlotMask: number;
  readonly shadowUseStaticLayer: boolean;
  readonly shadowClearFullAtlas: boolean;
  readonly shadowClearFullStaticAtlas: boolean;
  readonly renderedOnce: boolean;
}

function resolveTypedShadowEvalExtent(
  ensured: TypedShadowArrayEnsureResult,
  csmTileDim: number,
  spotTileDim: number,
  pointTileDim: number,
): { readonly width: number; readonly height: number } {
  if (ensured.shapes.activeCsmLayers > 0) {
    return { width: csmTileDim * ensured.shapes.csmArrayLayers, height: csmTileDim };
  }
  if (ensured.shapes.activeSpotLayers > 0) {
    return { width: spotTileDim * ensured.shapes.spotArrayLayers, height: spotTileDim };
  }
  return {
    width: pointTileDim * Math.max(1, ensured.shapes.pointCubeArrayLayers),
    height: pointTileDim,
  };
}

function deriveTypedDirtyLayerMasks(
  slotReasons: readonly (ShadowViewInvalidationReason | undefined)[],
  ensured: TypedShadowArrayEnsureResult,
  spotShadows: readonly KernelStandardSpotShadowState[],
  pointShadows: readonly KernelStandardPointShadowState[],
): {
  readonly csmDirtyLayerMask: number;
  readonly spotDirtyLayerMask: number;
  readonly pointDirtyLayerMask: number;
} {
  let csmDirtyLayerMask = 0;
  for (let c = 0; c < ensured.shapes.activeCsmLayers; c++) {
    if (slotReasons[c] !== undefined) {
      csmDirtyLayerMask |= (1 << c) >>> 0;
    }
  }
  let spotDirtyLayerMask = 0;
  const activeSpot = Math.min(ensured.shapes.activeSpotLayers, spotShadows.length);
  for (let i = 0; i < activeSpot; i++) {
    const slot = (spotShadows[i] as KernelStandardSpotShadowState).atlasSlot;
    if (slotReasons[slot] !== undefined) {
      spotDirtyLayerMask |= (1 << i) >>> 0;
    }
  }
  let pointDirtyLayerMask = 0;
  const activePointCubes = Math.min((ensured.shapes.activePointFaces / 6) | 0, pointShadows.length);
  for (let p = 0; p < activePointCubes; p++) {
    const baseSlot = (pointShadows[p] as KernelStandardPointShadowState).baseSlot;
    for (let f = 0; f < 6; f++) {
      if (slotReasons[baseSlot + f] !== undefined) {
        pointDirtyLayerMask |= (1 << (p * 6 + f)) >>> 0;
      }
    }
  }
  return {
    csmDirtyLayerMask: csmDirtyLayerMask >>> 0,
    spotDirtyLayerMask: spotDirtyLayerMask >>> 0,
    pointDirtyLayerMask: pointDirtyLayerMask >>> 0,
  };
}

function buildInactiveShadowCacheResult(renderedOnce: boolean): TypedShadowFrameCacheResult {
  return {
    cachedStaticShadowTextureId: undefined,
    csmDirtyLayerMask: 0,
    spotDirtyLayerMask: 0,
    pointDirtyLayerMask: 0,
    renderShadowPass: false,
    shadowDirtySlotMask: 0,
    shadowStaticDirtySlotMask: 0,
    shadowUseStaticLayer: false,
    shadowClearFullAtlas: true,
    shadowClearFullStaticAtlas: false,
    renderedOnce,
  };
}

function evaluateFallbackShadowCache(
  input: TypedShadowFrameCacheInput,
): TypedShadowFrameCacheResult {
  input.pool.destroyStaticCsm(input.assets);
  if (!input.skipShadowRender) {
    input.staticChanges.reset();
    input.dynamicChanges.reset();
  }
  const renderShadowPass = input.hasShadowLight && !input.skipShadowRender;
  const activeCsm = input.ensured.shapes.activeCsmLayers;
  const activeSpot = Math.min(input.ensured.shapes.activeSpotLayers, input.spotShadows.length);
  const csmDirtyLayerMask = renderShadowPass && activeCsm > 0 ? ((1 << activeCsm) - 1) >>> 0 : 0;
  const spotDirtyLayerMask = renderShadowPass && activeSpot > 0 ? ((1 << activeSpot) - 1) >>> 0 : 0;
  const slotCount = Math.min(31, input.totalSlots);
  return {
    cachedStaticShadowTextureId: undefined,
    csmDirtyLayerMask,
    spotDirtyLayerMask,
    pointDirtyLayerMask: 0,
    renderShadowPass,
    shadowDirtySlotMask: renderShadowPass && slotCount > 0 ? ((1 << slotCount) - 1) >>> 0 : 0,
    shadowStaticDirtySlotMask: 0,
    shadowUseStaticLayer: false,
    shadowClearFullAtlas: true,
    shadowClearFullStaticAtlas: false,
    renderedOnce: input.atlasRenderedOnce || renderShadowPass,
  };
}

function hasValidLiveTypedShadowArrays(input: TypedShadowFrameCacheInput): boolean {
  const { ensured, pool, csmTileDim, spotTileDim, pointTileDim } = input;
  if (ensured.reallocatedCsm || ensured.reallocatedSpot || ensured.reallocatedPoint) {
    return false;
  }
  const csmValid =
    ensured.shapes.activeCsmLayers === 0 ||
    pool.hasValidCsm(csmTileDim, ensured.shapes.csmArrayLayers);
  const spotValid =
    ensured.shapes.activeSpotLayers === 0 ||
    pool.hasValidSpot(spotTileDim, ensured.shapes.spotArrayLayers);
  const pointValid =
    ensured.shapes.pointCubeArrayLayers === 0 ||
    pool.hasValidPoint(pointTileDim, ensured.shapes.pointCubeArrayLayers);
  return csmValid && spotValid && pointValid;
}

function resolveStaticCsmShadowTarget(
  input: TypedShadowFrameCacheInput,
  useStaticCsm: boolean,
): Result<TextureId | undefined, KernelError> {
  if (useStaticCsm) {
    return input.pool.ensureStaticCsm(
      input.assets,
      input.csmTileDim,
      input.ensured.shapes.csmArrayLayers,
    );
  }
  if (input.pool.staticCsmTextureId !== undefined) {
    input.pool.destroyStaticCsm(input.assets);
  }
  return ok(undefined);
}

/**
 * Evaluates per-slot CSM stagger cadence, split static/dynamic CSM caching, and per-array
 * dirty layer masks over `KernelShadowCacheController` and `KernelTypedShadowArrayPool`.
 */
export function evaluateTypedShadowFrameCache(
  input: TypedShadowFrameCacheInput,
): Result<TypedShadowFrameCacheResult, KernelError> {
  if (input.compositeOnly) {
    return ok(buildInactiveShadowCacheResult(input.atlasRenderedOnce));
  }
  if (!input.supportsScene4Bgl) {
    return ok(evaluateFallbackShadowCache(input));
  }
  const reallocatedAny =
    input.ensured.reallocatedCsm || input.ensured.reallocatedSpot || input.ensured.reallocatedPoint;
  if (reallocatedAny) {
    input.shadowCache.invalidate();
  }
  const effectiveRenderedOnce = reallocatedAny ? false : input.atlasRenderedOnce;
  const hasCsm = input.ensured.shapes.activeCsmLayers > 0;
  const extent = resolveTypedShadowEvalExtent(
    input.ensured,
    input.csmTileDim,
    input.spotTileDim,
    input.pointTileDim,
  );
  const staticAtlasValid =
    hasCsm && input.pool.hasValidStaticCsm(input.csmTileDim, input.ensured.shapes.csmArrayLayers);
  const evalRes = input.shadowCache.evaluate({
    hasShadowLight: input.hasShadowLight,
    shadowLightIdx: input.shadowLightIdx,
    dirCascadeCount: input.dirCascadeCount,
    slotCount: input.hasShadowLight ? input.totalSlots : 0,
    atlasWidth: extent.width,
    atlasHeight: extent.height,
    atlasValid: hasValidLiveTypedShadowArrays(input),
    atlasRenderedOnce: effectiveRenderedOnce,
    staticAtlasValid,
    cascadeVps: input.cascadeVps,
    cascadeLayerMasks: input.cascadeLayerMasks,
    externalRev: input.externalRev,
    internalRev: input.internalRev,
    skipShadowRender: input.skipShadowRender,
    allowStaticCache: input.allowStaticCache,
    staggerCascades: input.staggerCascades,
    hasFeatureShadowDraws: input.hasFeatureShadowDraws,
    staticCasterCount: hasCsm ? input.staticCasterCount : 0,
    dynamicCasterCount: input.dynamicCasterCount,
    staticChanges: input.staticChanges,
    dynamicChanges: input.dynamicChanges,
    staticBudgetBytes: input.staticBudgetBytes,
  });
  if (evalRes.skipped !== true) {
    input.staticChanges.reset();
    input.dynamicChanges.reset();
  }

  const useStaticCsm = evalRes.useStaticLayer && hasCsm;
  const staticTargetRes = resolveStaticCsmShadowTarget(input, useStaticCsm);
  if (!staticTargetRes.ok) return staticTargetRes;
  const cachedStaticShadowTextureId = staticTargetRes.value;

  const masks = deriveTypedDirtyLayerMasks(
    evalRes.slotReasons,
    input.ensured,
    input.spotShadows,
    input.pointShadows,
  );
  const csmFullMask = hasCsm ? ((1 << input.ensured.shapes.activeCsmLayers) - 1) >>> 0 : 0;
  const csmStaticDirtyMask = useStaticCsm ? (evalRes.staticDirtySlotMask & csmFullMask) >>> 0 : 0;
  const renderShadowPass =
    evalRes.renderShadowPass &&
    (masks.csmDirtyLayerMask !== 0 ||
      masks.spotDirtyLayerMask !== 0 ||
      masks.pointDirtyLayerMask !== 0);
  return ok({
    cachedStaticShadowTextureId,
    csmDirtyLayerMask: masks.csmDirtyLayerMask,
    spotDirtyLayerMask: masks.spotDirtyLayerMask,
    pointDirtyLayerMask: masks.pointDirtyLayerMask,
    renderShadowPass,
    shadowDirtySlotMask: evalRes.dirtySlotMask,
    shadowStaticDirtySlotMask: csmStaticDirtyMask,
    shadowUseStaticLayer: useStaticCsm,
    shadowClearFullAtlas: evalRes.clearFullAtlas,
    shadowClearFullStaticAtlas: evalRes.clearFullStaticAtlas,
    renderedOnce: effectiveRenderedOnce || renderShadowPass,
  });
}

export interface ImportedTypedShadowTargets {
  readonly csmShadowDepth: KernelGraphTextureHandle | undefined;
  readonly staticCsmShadowDepth?: KernelGraphTextureHandle | undefined;
  readonly spotShadowDepth: KernelGraphTextureHandle | undefined;
  readonly pointShadowDepth: KernelGraphTextureHandle | undefined;
}

/** Imports the persistent typed shadow arrays (plus optional static CSM cache array) into `KernelRenderGraphBuilder`. */
export function importTypedShadowArrayTargets(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  topology: KernelStandardGraphTopology,
): Result<ImportedTypedShadowTargets, KernelError> {
  if (!topology.hasShadowLight || topology.compositeOnly === true) {
    return ok({
      csmShadowDepth: undefined,
      staticCsmShadowDepth: undefined,
      spotShadowDepth: undefined,
      pointShadowDepth: undefined,
    });
  }
  const tileDim = Math.max(16, topology.shadowAtlasDim || 512);
  const csmLayers = Math.max(0, topology.csmArrayLayers ?? 0);
  const spotLayers = Math.max(0, topology.spotArrayLayers ?? 0);
  const pointLayers = Math.max(0, topology.pointCubeArrayLayers ?? 0);

  let csmShadowDepth: KernelGraphTextureHandle | undefined;
  let staticCsmShadowDepth: KernelGraphTextureHandle | undefined;
  if (csmLayers > 0) {
    const res = builder.importTexture(
      STANDARD_SHADOW_CSM_TARGET,
      { format: 'depth32float', width: tileDim, height: tileDim, arrayLayerCount: csmLayers },
      (frame) =>
        frame.csmShadowTextureId ?? frame.cachedShadowTextureId ?? frame.defaultShadowTexture,
    );
    if (!res.ok) return res;
    csmShadowDepth = res.value;
    if (topology.hasStaticShadowLayer === true && topology.supportsScene4Bgl) {
      const staticRes = builder.importTexture(
        STANDARD_SHADOW_CSM_STATIC_TARGET,
        { format: 'depth32float', width: tileDim, height: tileDim, arrayLayerCount: csmLayers },
        (frame) =>
          frame.cachedStaticShadowTextureId ??
          frame.csmShadowTextureId ??
          frame.defaultShadowTexture,
      );
      if (!staticRes.ok) return staticRes;
      staticCsmShadowDepth = staticRes.value;
    }
  }

  let spotShadowDepth: KernelGraphTextureHandle | undefined;
  if (spotLayers > 0) {
    const res = builder.importTexture(
      STANDARD_SHADOW_SPOT_TARGET,
      { format: 'depth32float', width: tileDim, height: tileDim, arrayLayerCount: spotLayers },
      (frame) =>
        frame.spotShadowTextureId ?? frame.defaultSpotShadowTextureId ?? frame.defaultShadowTexture,
    );
    if (!res.ok) return res;
    spotShadowDepth = res.value;
  }

  let pointShadowDepth: KernelGraphTextureHandle | undefined;
  if (pointLayers > 0 && topology.supportsCubeArrayDepth !== false) {
    const pointTileDim = Math.min(tileDim, 512);
    const res = builder.importTexture(
      STANDARD_SHADOW_POINT_TARGET,
      {
        format: 'depth32float',
        width: pointTileDim,
        height: pointTileDim,
        arrayLayerCount: pointLayers,
      },
      (frame) => frame.pointShadowTextureId ?? frame.defaultShadowTexture,
    );
    if (!res.ok) return res;
    pointShadowDepth = res.value;
  }

  return ok({ csmShadowDepth, staticCsmShadowDepth, spotShadowDepth, pointShadowDepth });
}

function emitShadowCasterRange(
  pass: KernelGraphRasterEncoder,
  cullId: CullId,
  qMin: number,
  qMax: number,
  viewOffset: number,
  viewLength: number,
  overrideShader: ShaderProgramId,
  extraDrawFlags = 0,
): void {
  if (overrideShader === 0 || qMin > qMax) return;
  pass.drawRenderers({
    cullId,
    passTag: PASS_TAG_SHADOW_DEPTH,
    sortMode: SORT_MATERIAL_PSO,
    drawFlags: DRAW_FLAG_INSTANCING | DRAW_FLAG_SHADOW_CASTER_ONLY | extraDrawFlags,
    queueMin: qMin,
    queueMax: qMax,
    layerMask: 0xffff_ffff,
    viewUniformOffset: viewOffset,
    viewUniformLength: viewLength,
    overrideShader,
    passAttachmentId: 1,
  });
}

function hasCustomShadowShader(
  entry: KernelStandardPipelineFrame['customShadowQueues'][number],
): boolean {
  return (
    hasPassShaderDescriptor(entry.shaderKey, entry.shaderId) ||
    entry.defaultShadowFallback !== undefined
  );
}

function resolveBuiltinRigidShadowShader(
  frame: KernelStandardPipelineFrame,
  masked: boolean,
  reflectedWinding: boolean,
): ShaderProgramId {
  if (masked || frame.hasShadowClipping) {
    return reflectedWinding
      ? selectValidBuiltinShader(
          frame.shaders.shadowMaskedReflected,
          () => frame.shaders.shadowMasked,
        )
      : frame.shaders.shadowMasked;
  }
  return reflectedWinding
    ? selectValidBuiltinShader(frame.shaders.shadowReflected, () => frame.shaders.shadow)
    : frame.shaders.shadow;
}

function resolveBuiltinSkinnedShadowShader(
  frame: KernelStandardPipelineFrame,
  masked: boolean,
  reflectedWinding: boolean,
): ShaderProgramId {
  if (masked || frame.hasShadowClipping) {
    return reflectedWinding
      ? selectValidBuiltinShader(
          frame.shaders.skinnedShadowReflected,
          () => frame.shaders.skinnedShadow,
        )
      : frame.shaders.skinnedShadow;
  }
  return reflectedWinding
    ? selectValidBuiltinShader(frame.shaders.skinnedShadowOpaqueReflected, () =>
        resolveBuiltinSkinnedShadowShader(frame, true, true),
      )
    : selectValidBuiltinShader(
        frame.shaders.skinnedShadowOpaque,
        () => frame.shaders.skinnedShadow,
      );
}

function emitShadowCasterRangeExcludingCustom(
  pass: KernelGraphRasterEncoder,
  frame: KernelStandardPipelineFrame,
  cullId: CullId,
  rangeMin: number,
  rangeMax: number,
  viewOffset: number,
  viewLength: number,
  overrideShader: ShaderProgramId,
  extraDrawFlags = 0,
): void {
  if (overrideShader === 0 || rangeMin > rangeMax) return;
  if (frame.customShadowQueues.length === 0) {
    emitShadowCasterRange(
      pass,
      cullId,
      rangeMin,
      rangeMax,
      viewOffset,
      viewLength,
      overrideShader,
      extraDrawFlags,
    );
    return;
  }
  forEachUnexcludedQueueRange(
    rangeMin,
    rangeMax,
    frame.customShadowQueues,
    (entry) =>
      hasCustomShadowShader(entry as KernelStandardPipelineFrame['customShadowQueues'][number]),
    (qMin, qMax) => {
      emitShadowCasterRange(
        pass,
        cullId,
        qMin,
        qMax,
        viewOffset,
        viewLength,
        overrideShader,
        extraDrawFlags,
      );
    },
  );
}

function encode4BglSkinnedShadowCasters(
  pass: KernelGraphRasterEncoder,
  frame: KernelStandardPipelineFrame,
  cullId: CullId,
  viewOffset: number,
  viewLength: number,
  reflectedWinding = false,
): void {
  if (frame.skinnedObjectCount <= 0) return;
  const skinMasked = resolveBuiltinSkinnedShadowShader(frame, true, reflectedWinding);
  const skinOpaque = frame.hasShadowClipping
    ? skinMasked
    : resolveBuiltinSkinnedShadowShader(frame, false, reflectedWinding);
  if (frame.unfoggedOpaque === true) {
    emitShadowCasterRangeExcludingCustom(
      pass,
      frame,
      cullId,
      2451,
      2467,
      viewOffset,
      viewLength,
      skinOpaque,
    );
    emitShadowCasterRangeExcludingCustom(
      pass,
      frame,
      cullId,
      2468,
      2468,
      viewOffset,
      viewLength,
      skinMasked,
    );
    emitShadowCasterRangeExcludingCustom(
      pass,
      frame,
      cullId,
      2469,
      2488,
      viewOffset,
      viewLength,
      skinOpaque,
    );
  } else {
    emitShadowCasterRangeExcludingCustom(
      pass,
      frame,
      cullId,
      2451,
      2488,
      viewOffset,
      viewLength,
      skinOpaque,
    );
  }
  emitShadowCasterRangeExcludingCustom(
    pass,
    frame,
    cullId,
    2489,
    2490,
    viewOffset,
    viewLength,
    skinMasked,
  );
}

function encode4BglCustomShadowCasters(
  pass: KernelGraphRasterEncoder,
  frame: KernelStandardPipelineFrame,
  cullId: CullId,
  viewOffset: number,
  viewLength: number,
  extraDrawFlags: number,
  includeSkinned: boolean,
  reflectedWinding = false,
): void {
  const customQueues = frame.customShadowQueues;
  for (let i = 0; i < customQueues.length; i++) {
    const q = customQueues[i];
    if (q === undefined) continue;
    const isSkinnedQueue =
      q.skinned === true ||
      (q.queue >= SKINNED_SHADOW_QUEUE_MIN && q.queue <= SKINNED_SHADOW_QUEUE_MAX);
    if (isSkinnedQueue && (!includeSkinned || frame.skinnedObjectCount <= 0)) continue;
    if (!hasCustomShadowShader(q)) continue;
    const resolved =
      q.defaultShadowFallback !== undefined
        ? resolveShaderForPass(frame, {
            fallback: () =>
              q.defaultShadowFallback === 'skinned'
                ? resolveBuiltinSkinnedShadowShader(frame, true, reflectedWinding)
                : resolveBuiltinRigidShadowShader(frame, true, reflectedWinding),
          })
        : resolveShaderForPass(frame, {
            shaderKey: q.shaderKey,
            shaderId: q.shaderId,
            fallback: () =>
              isSkinnedQueue
                ? resolveBuiltinSkinnedShadowShader(frame, q.masked === true, reflectedWinding)
                : resolveBuiltinRigidShadowShader(frame, q.masked === true, reflectedWinding),
          });
    if (resolved.shaderId === undefined) continue;
    emitShadowCasterRange(
      pass,
      cullId,
      q.queue,
      q.queue,
      viewOffset,
      viewLength,
      resolved.shaderId,
      isSkinnedQueue ? 0 : extraDrawFlags,
    );
  }
}

function encode4BglLayerShadowCasters(
  pass: KernelGraphRasterEncoder,
  frame: KernelStandardPipelineFrame,
  cullId: CullId,
  viewOffset: number,
  viewLength: number,
  extraDrawFlags = 0,
  includeSkinned = true,
  reflectedWinding = false,
): void {
  if (frame.skipScene4BglDraw) return;
  const maskedShader = resolveBuiltinRigidShadowShader(frame, true, reflectedWinding);
  const opaqueShader = frame.hasShadowClipping
    ? maskedShader
    : resolveBuiltinRigidShadowShader(frame, false, reflectedWinding);
  // Preserve Wave A masked shadow queues `2346..2347`, `2450`, and `2489..2490`,
  // plus unfogged masked queues (`2344` rigid, `2468` skinned) when `unfoggedOpaque` is active.
  if (frame.unfoggedOpaque === true) {
    emitShadowCasterRangeExcludingCustom(
      pass,
      frame,
      cullId,
      0,
      2343,
      viewOffset,
      viewLength,
      opaqueShader,
      extraDrawFlags,
    );
    emitShadowCasterRangeExcludingCustom(
      pass,
      frame,
      cullId,
      2344,
      2344,
      viewOffset,
      viewLength,
      maskedShader,
      extraDrawFlags,
    );
    emitShadowCasterRangeExcludingCustom(
      pass,
      frame,
      cullId,
      2345,
      2345,
      viewOffset,
      viewLength,
      opaqueShader,
      extraDrawFlags,
    );
  } else {
    emitShadowCasterRangeExcludingCustom(
      pass,
      frame,
      cullId,
      0,
      2345,
      viewOffset,
      viewLength,
      opaqueShader,
      extraDrawFlags,
    );
  }
  emitShadowCasterRangeExcludingCustom(
    pass,
    frame,
    cullId,
    2346,
    2347,
    viewOffset,
    viewLength,
    maskedShader,
    extraDrawFlags,
  );
  emitShadowCasterRangeExcludingCustom(
    pass,
    frame,
    cullId,
    2348,
    2449,
    viewOffset,
    viewLength,
    opaqueShader,
    extraDrawFlags,
  );
  emitShadowCasterRangeExcludingCustom(
    pass,
    frame,
    cullId,
    2450,
    2450,
    viewOffset,
    viewLength,
    maskedShader,
    extraDrawFlags,
  );
  if (frame.camera.hasTransmission === true) {
    // Transmissive meshes render in transparent queues (e.g. 3001/3002) while casting grounding shadows.
    emitShadowCasterRangeExcludingCustom(
      pass,
      frame,
      cullId,
      2501,
      5000,
      viewOffset,
      viewLength,
      opaqueShader,
      extraDrawFlags,
    );
  }
  if (includeSkinned) {
    encode4BglSkinnedShadowCasters(pass, frame, cullId, viewOffset, viewLength, reflectedWinding);
  }
  encode4BglCustomShadowCasters(
    pass,
    frame,
    cullId,
    viewOffset,
    viewLength,
    extraDrawFlags,
    includeSkinned,
    reflectedWinding,
  );
}

interface TypedShadowLayerPassSpec {
  readonly passName: string;
  readonly shadowPlanKey: string;
  readonly targetTexture: KernelGraphTextureHandle;
  readonly layerIndex: number;
  readonly loadOp?: KernelGraphLoadOp<KernelStandardPipelineFrame> | undefined;
  readonly when?: ((frame: KernelStandardPipelineFrame) => boolean) | undefined;
  readonly isLayerActive: (frame: KernelStandardPipelineFrame) => boolean;
  readonly resolveViewBytes: (frame: KernelStandardPipelineFrame) => Uint8Array | undefined;
  readonly resolveVp: (frame: KernelStandardPipelineFrame) => Float32Array | undefined;
  readonly resolveCullId: (frame: KernelStandardPipelineFrame) => CullId | undefined;
  readonly resolveExtraDrawFlags?: ((frame: KernelStandardPipelineFrame) => number) | undefined;
  readonly includeSkinned?: boolean | undefined;
  readonly reflectedWinding?: boolean | undefined;
}

function prepareClusterLodShadowDraws(
  frame: KernelStandardPipelineFrame,
  res: KernelGraphFrameResources,
  shadowPlanKey: string,
  extraFlags: number,
  outDraws: ClusterLodPreparedInstanceDraw[],
  outRowBgs: BindingSetId[],
): void {
  const shPlan = frame.clusterLodShadowPlans?.get(shadowPlanKey);
  if (shPlan?.active !== true) return;
  for (const d of shPlan.draws) {
    if ((d.objFlags & OBJ_FLAG_CAST_SHADOW) === 0) continue;
    const isStatic = (d.objFlags & OBJ_FLAG_STATIC) !== 0;
    if ((extraFlags & DRAW_FLAG_STATIC_ONLY) !== 0 && !isStatic) continue;
    if ((extraFlags & DRAW_FLAG_DYNAMIC_ONLY) !== 0 && isStatic) continue;
    outDraws.push(d);
  }
  prepareClusterLodRowSliceBindings(res, outDraws, outRowBgs);
}

function encodeClusterLodShadowDraws(
  pass: KernelGraphRasterEncoder,
  frame: KernelStandardPipelineFrame,
  reflectedWinding: boolean,
  viewOffset: number,
  draws: readonly ClusterLodPreparedInstanceDraw[],
  rowBgs: readonly BindingSetId[],
): void {
  if (rowBgs.length === 0) return;
  const overrideShader = resolveBuiltinRigidShadowShader(
    frame,
    frame.hasShadowClipping === true,
    reflectedWinding,
  );
  encodeClusterLodPairedIndirectDraws(pass, draws, rowBgs, {
    viewUniformOffset: viewOffset,
    extraBindings: 0,
    overrideShader,
    passAttachmentId: 1,
  });
}

function addSingleTypedShadowLayerPass(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  spec: TypedShadowLayerPassSpec,
): Result<void, KernelError> {
  const layerView = builder.view(spec.targetTexture, {
    baseArrayLayer: spec.layerIndex,
    aspect: 'depth-only',
  });
  let viewOffset = 0;
  let viewLength = 0;
  const fallbackScratchF32 = new Float32Array(FALLBACK_DEPTH_UBO_FLOATS);
  const fallbackScratchBytes = new Uint8Array(fallbackScratchF32.buffer);
  const fallbackBatches: PreparedFallbackDepthBatch[] = [];
  const fallbackPageScratchRef: { f32?: Float32Array; bytes?: Uint8Array } = {};
  const includeSkinned = spec.includeSkinned !== false;
  const reflectedWinding = spec.reflectedWinding === true;
  const clusterShadowDraws: ClusterLodPreparedInstanceDraw[] = [];
  const clusterShadowRowBgs: BindingSetId[] = [];

  return builder.addRasterPass(spec.passName, {
    when:
      spec.when ??
      ((frame) => frame.hasShadowLight && frame.renderShadowPass && spec.isLayerActive(frame)),
    colorAttachments: [],
    depthAttachment: {
      target: layerView,
      loadOp: spec.loadOp ?? 'clear',
      storeOp: 'store',
      // Reverse-Z shadow clear: far = 0.0, near = 1.0 (`depthCompare: 'greater-equal'`).
      clearDepth: 0.0,
    },
    prepare(frame, res) {
      fallbackBatches.length = 0;
      clusterShadowDraws.length = 0;
      clusterShadowRowBgs.length = 0;
      if (frame.supportsScene4Bgl) {
        const bytes = spec.resolveViewBytes(frame);
        if (bytes !== undefined) {
          const slice = res.writeUniform(bytes);
          viewOffset = slice.offset;
          viewLength = slice.length;
          prepareClusterLodShadowDraws(
            frame,
            res,
            spec.shadowPlanKey,
            spec.resolveExtraDrawFlags?.(frame) ?? 0,
            clusterShadowDraws,
            clusterShadowRowBgs,
          );
        } else {
          viewOffset = 0;
          viewLength = 0;
        }
        return;
      }
      prepareFallbackDepthDraws(
        frame,
        res,
        spec.resolveVp(frame),
        true,
        fallbackScratchF32,
        fallbackScratchBytes,
        fallbackBatches,
        frame.shaders.fallbackShadowDepthInstanced !== 0,
        fallbackPageScratchRef,
      );
    },
    encode(pass, frame) {
      if (frame.supportsScene4Bgl) {
        const cullId = spec.resolveCullId(frame);
        if (cullId !== undefined && viewLength > 0) {
          const extraFlags = spec.resolveExtraDrawFlags?.(frame) ?? 0;
          encode4BglLayerShadowCasters(
            pass,
            frame,
            cullId,
            viewOffset,
            viewLength,
            extraFlags,
            includeSkinned,
            reflectedWinding,
          );
          encodeClusterLodShadowDraws(
            pass,
            frame,
            reflectedWinding,
            viewOffset,
            clusterShadowDraws,
            clusterShadowRowBgs,
          );
        }
        return;
      }
      encodeFallbackDepthDraws(
        pass,
        fallbackBatches,
        frame.shaders.fallbackShadowDepth,
        frame.shaders.fallbackShadowDepthInstanced,
        frame.shaders.fallbackShadowDepthSkinned,
        frame.shaders.fallbackShadowDepthMasked,
        frame.shaders.fallbackShadowDepthMaskedSkinned,
      );
    },
  });
}

function addStaticAndCopyCsmPasses(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  csmShadowDepth: KernelGraphTextureHandle,
  staticCsmShadowDepth: KernelGraphTextureHandle,
  csmLayers: number,
): Result<void, KernelError> {
  for (let c = 0; c < csmLayers; c++) {
    const idx = c;
    const staticRes = addSingleTypedShadowLayerPass(builder, {
      passName: `standard-shadow-static-csm-${idx}`,
      shadowPlanKey: `csm-${idx}`,
      targetTexture: staticCsmShadowDepth,
      layerIndex: idx,
      loadOp: 'clear',
      when: (frame) => {
        if (
          !frame.supportsScene4Bgl ||
          !frame.hasShadowLight ||
          frame.shadowUseStaticLayer !== true
        ) {
          return false;
        }
        const active = frame.dirCascadeCount ?? frame.cascadeCount;
        const staticMask = (frame.shadowStaticDirtySlotMask ?? 0) >>> 0;
        return idx < active && (staticMask & (1 << idx)) !== 0;
      },
      isLayerActive: () => true,
      resolveViewBytes: (frame) => frame.cascadeViewUboBytes[idx],
      resolveVp: (frame) => frame.cascadeVps[idx],
      resolveCullId: (frame) => frame.shadowCullIds[idx],
      resolveExtraDrawFlags: () => DRAW_FLAG_STATIC_ONLY,
      includeSkinned: false,
    });
    if (!staticRes.ok) return staticRes;
  }
  return builder.addCopyTexturePass('standard-shadow-static-copy', {
    source: staticCsmShadowDepth,
    destination: csmShadowDepth,
    width: (frame) => Math.max(1, frame.csmShadowTileDim ?? frame.shadowTileDim),
    height: (frame) => Math.max(1, frame.csmShadowTileDim ?? frame.shadowTileDim),
    depth: (frame) =>
      Math.max(
        MIN_SHADOW_ARRAY_LAYERS,
        Math.min(csmLayers, frame.dirCascadeCount ?? frame.cascadeCount),
      ),
    when: (frame) =>
      frame.supportsScene4Bgl &&
      frame.hasShadowLight &&
      frame.renderShadowPass &&
      frame.shadowUseStaticLayer === true &&
      (frame.csmDirtyLayerMask ?? 0) !== 0,
  });
}

function addCsmTypedShadowPasses(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  csmLayers: number,
  csmShadowDepth: KernelGraphTextureHandle,
  staticCsmShadowDepth: KernelGraphTextureHandle | undefined,
): Result<void, KernelError> {
  const hasStatic = staticCsmShadowDepth !== undefined;
  if (hasStatic) {
    const staticRes = addStaticAndCopyCsmPasses(
      builder,
      csmShadowDepth,
      staticCsmShadowDepth,
      csmLayers,
    );
    if (!staticRes.ok) return staticRes;
  }
  const csmLoadOp: KernelGraphLoadOp<KernelStandardPipelineFrame> = hasStatic
    ? (frame) => (frame.supportsScene4Bgl && frame.shadowUseStaticLayer === true ? 'load' : 'clear')
    : 'clear';
  for (let c = 0; c < csmLayers; c++) {
    const idx = c;
    const res = addSingleTypedShadowLayerPass(builder, {
      passName: `standard-shadow-csm-${idx}`,
      shadowPlanKey: `csm-${idx}`,
      targetTexture: csmShadowDepth,
      layerIndex: idx,
      loadOp: csmLoadOp,
      isLayerActive: (frame) => {
        const active = frame.dirCascadeCount ?? frame.cascadeCount;
        const mask = frame.csmDirtyLayerMask ?? 0xffff_ffff;
        if (hasStatic && frame.supportsScene4Bgl && frame.shadowUseStaticLayer === true) {
          // Static copy reset all CSM layers to static-only depth; overlay dynamic casters on every active cascade.
          return idx < active && mask !== 0;
        }
        return idx < active && (mask & (1 << idx)) !== 0;
      },
      resolveViewBytes: (frame) => frame.cascadeViewUboBytes[idx],
      resolveVp: (frame) => frame.cascadeVps[idx],
      resolveCullId: (frame) => frame.shadowCullIds[idx],
      resolveExtraDrawFlags: hasStatic
        ? (frame) =>
            frame.supportsScene4Bgl && frame.shadowUseStaticLayer === true
              ? DRAW_FLAG_DYNAMIC_ONLY
              : 0
        : undefined,
    });
    if (!res.ok) return res;
  }
  return ok(undefined);
}

/**
 * Emits Reverse-Z per-layer raster shadow passes for the 3 typed shadow arrays
 * (`standard-shadow-csm-*`, optional split static CSM cache passes, `standard-shadow-spot-*`,
 * lazy `standard-shadow-point-*`).
 */
export function addStandardTypedShadowPasses(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  topology: KernelStandardGraphTopology,
  targets: ImportedTypedShadowTargets,
): Result<void, KernelError> {
  const csmLayers = Math.max(0, topology.csmArrayLayers ?? 0);
  if (targets.csmShadowDepth !== undefined) {
    const res = addCsmTypedShadowPasses(
      builder,
      csmLayers,
      targets.csmShadowDepth,
      targets.staticCsmShadowDepth,
    );
    if (!res.ok) return res;
  }

  const spotLayers = Math.max(0, topology.spotArrayLayers ?? 0);
  if (targets.spotShadowDepth !== undefined) {
    for (let s = 0; s < spotLayers; s++) {
      const idx = s;
      const res = addSingleTypedShadowLayerPass(builder, {
        passName: `standard-shadow-spot-${idx}`,
        shadowPlanKey: `spot-${idx}`,
        targetTexture: targets.spotShadowDepth,
        layerIndex: idx,
        isLayerActive: (frame) => {
          const active = frame.spotShadowSlots?.length ?? 0;
          const mask = frame.spotDirtyLayerMask ?? 0xffff_ffff;
          return idx < active && (mask & (1 << idx)) !== 0;
        },
        resolveViewBytes: (frame) => frame.spotShadowViewUboBytes?.[idx],
        resolveVp: (frame) => frame.spotShadowVps?.[idx],
        resolveCullId: (frame) => frame.spotShadowCullIds?.[idx],
      });
      if (!res.ok) return res;
    }
  }

  const pointLayers = Math.max(0, topology.pointCubeArrayLayers ?? 0);
  if (targets.pointShadowDepth !== undefined) {
    for (let f = 0; f < pointLayers; f++) {
      const idx = f;
      const res = addSingleTypedShadowLayerPass(builder, {
        passName: `standard-shadow-point-${idx}`,
        shadowPlanKey: `point-${idx}`,
        reflectedWinding: true,
        targetTexture: targets.pointShadowDepth,
        layerIndex: idx,
        isLayerActive: (frame) => {
          const active = (frame.pointShadows?.length ?? 0) * 6;
          const mask = frame.pointDirtyLayerMask ?? 0xffff_ffff;
          return idx < active && (mask & (1 << idx)) !== 0;
        },
        resolveViewBytes: (frame) => frame.pointShadowViewUboBytes?.[idx],
        resolveVp: (frame) => frame.pointShadowVps?.[idx],
        resolveCullId: (frame) => frame.pointShadowCullIds?.[idx],
      });
      if (!res.ok) return res;
    }
  }

  return ok(undefined);
}
