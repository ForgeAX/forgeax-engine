// Modular bridge between KernelStandardSceneRenderer / StandardRendererPasses and ClusterLodController.
// Keeps `standard-renderer.ts` well below the 4,096-line gate while unifying queue management,
// main + shadow view Cluster LOD preparation, and temporal cut-transition tracking.

import type {
  DirectRowIndirectMaterialMeta,
  DirectRowIndirectObjectInfo,
} from '../direct-row-indirect.js';
import type { KernelAssetApi, RenderKernelExecutionTarget } from '../kernel-interfaces.js';
import type { MaterialId, MeshId } from '../kernel-primitives.js';
import { OBJ_FLAG_CAST_SHADOW, OBJ_FLAG_STATIC } from '../scene-delta.js';
import type { KernelSceneObjects, SceneObjectRecord } from '../scene-objects.js';
import type { KernelSceneSource } from '../scene-source.js';
import type { KernelStandardGraphTopology } from '../standard-graph-passes.js';
import type { CachedMaterialRecord, CachedMeshRecord } from '../standard-renderer-resources.js';
import type {
  KernelResourceKey,
  KernelStandardCameraInput,
  KernelStandardPointShadowState,
  KernelStandardSpotShadowState,
} from '../types.js';
import { ClusterLodController, type ClusterLodPreparedViewPlan } from './cluster-lod-controller.js';
import { collectAdmittedMultiMaterialObjectIds } from './cluster-lod-multimaterial.js';
import {
  CLUSTER_LOD_OPAQUE_QUEUE,
  type ClusterLodAssetTables,
  type ClusterLodCpuSelectionMode,
  type ClusterLodFrameDiagnostics,
  type ClusterLodFrameOptions,
  type ClusterLodGpuReadbackSnapshot,
  type ClusterLodGpuTraversalMode,
  type ClusterLodMotionHistoryMode,
  type ClusterLodPreparedInstanceDraw,
  type ClusterLodRejectionReason,
  type ClusterLodViewInput,
} from './cluster-lod-types.js';
import {
  GeometryRoutingDebugController,
  type PreparedGeometryRoutingPlan,
} from './geometry-routing-debug.js';

export interface ResolvedClusterLodConfig {
  readonly enabled: boolean;
  readonly targetPixelsPerEdge?: number | undefined;
  readonly shadowTargetPixelsPerEdge?: number | undefined;
  readonly maxShadowInstances?: number | undefined;
  /** Reuse submitted flat orthographic shadow index streams with identical selection inputs. */
  readonly reuseShadowCuts?: boolean | undefined;
  readonly overrideProjectedScale?: number | undefined;
  readonly outputCapacityOverride?: number | undefined;
  readonly maxBatchByteBudgetOverride?: number | undefined;
  readonly tierSafetyMultiplier?: number | undefined;
  readonly motionHistoryMode?: ClusterLodMotionHistoryMode | undefined;
  readonly cpuSelectionMode?: ClusterLodCpuSelectionMode | undefined;
  readonly pooledIndexBytesPerRow?: number | undefined;
  readonly shareTierIndexHeadroom?: boolean | undefined;
  readonly compactVisibleReferences?: boolean | undefined;
  readonly twoPassOcclusion?: boolean | undefined;
  readonly gpuTraversalMode?: ClusterLodGpuTraversalMode | undefined;
  readonly maxVisibleClustersOverride?: number | undefined;
}

export function formatClusterLodShadowCacheKey(
  opt: boolean | ClusterLodFrameOptions | undefined,
): string {
  if (opt === undefined || opt === false) return '0';
  if (opt === true) return '1';
  return `${opt.enabled !== false ? 1 : 0}:${opt.shadowTargetPixelsPerEdge ?? ''}:${opt.maxShadowInstances ?? ''}:${opt.overrideProjectedScale ?? ''}`;
}

export function resolveClusterLodConfig(
  opt: boolean | ClusterLodFrameOptions | undefined,
): ResolvedClusterLodConfig {
  if (opt === undefined || opt === false) return { enabled: false };
  if (opt === true) return { enabled: true };
  return {
    enabled: opt.enabled !== false,
    targetPixelsPerEdge: opt.targetPixelsPerEdge,
    shadowTargetPixelsPerEdge: opt.shadowTargetPixelsPerEdge,
    maxShadowInstances: opt.maxShadowInstances,
    reuseShadowCuts: opt.reuseShadowCuts,
    overrideProjectedScale: opt.overrideProjectedScale,
    outputCapacityOverride: opt.outputCapacityOverride,
    maxBatchByteBudgetOverride: opt.maxBatchByteBudgetOverride,
    tierSafetyMultiplier: opt.tierSafetyMultiplier,
    motionHistoryMode: opt.motionHistoryMode,
    cpuSelectionMode: opt.cpuSelectionMode,
    pooledIndexBytesPerRow: opt.pooledIndexBytesPerRow,
    shareTierIndexHeadroom: opt.shareTierIndexHeadroom,
    compactVisibleReferences: opt.compactVisibleReferences,
    twoPassOcclusion: opt.twoPassOcclusion,
    gpuTraversalMode: opt.gpuTraversalMode,
    maxVisibleClustersOverride: opt.maxVisibleClustersOverride,
  };
}

export function buildMaterialsByIdMap(
  materialsByKey: ReadonlyMap<KernelResourceKey, CachedMaterialRecord>,
  out: Map<MaterialId, CachedMaterialRecord>,
): Map<MaterialId, CachedMaterialRecord> {
  out.clear();
  for (const mat of materialsByKey.values()) {
    out.set(mat.materialId, mat);
    if (mat.skinnedMaterialId !== undefined) out.set(mat.skinnedMaterialId, mat);
  }
  return out;
}

export function buildMainClusterLodViewInput(
  camera: KernelStandardCameraInput,
  width: number,
  height: number,
  cfg: ResolvedClusterLodConfig,
): ClusterLodViewInput {
  const proj = camera.proj;
  const isOrtho =
    camera.projection === 'orthographic' ||
    (proj !== undefined && Math.abs(proj[3] ?? 0) < 1e-6 && Math.abs(proj[11] ?? 0) < 1e-6);
  const vp = camera.viewport;
  const vw = vp !== undefined ? Math.max(1, vp[2]) : Math.max(1, width);
  const vh = vp !== undefined ? Math.max(1, vp[3]) : Math.max(1, height);
  return {
    viewKey: 'main',
    isShadow: false,
    viewMatrix: camera.view,
    projMatrix: camera.proj,
    viewProjMatrix: camera.unjitteredViewProj ?? camera.viewProj,
    viewportWidth: vw,
    viewportHeight: vh,
    near: camera.near ?? 0.1,
    isOrthographic: isOrtho,
    targetPixelsPerEdge: cfg.targetPixelsPerEdge,
  };
}

export function syncClusterLodSceneObjectQueues(args: {
  readonly controller: ClusterLodController;
  readonly mainViewReady: boolean;
  readonly excludedObjectIds?: ReadonlySet<number> | undefined;
  readonly rootObjects: KernelSceneObjects;
  readonly sceneSources: Iterable<KernelSceneSource>;
  readonly meshesById: ReadonlyMap<MeshId, CachedMeshRecord>;
  readonly materialsById: ReadonlyMap<MaterialId, CachedMaterialRecord>;
  readonly commitRootDelta: () => void;
  readonly hadActiveOverrides: boolean;
}): boolean {
  if (!args.controller.hasRegisteredAssets && !args.hadActiveOverrides) return false;
  let anyOverridden = false;
  let multiMatAdmitted: Set<number> | undefined;
  if (args.mainViewReady) {
    const allRows: SceneObjectRecord[] = [];
    for (const r of args.rootObjects.rows.values()) {
      if ((args.controller.getAsset(r.meshId)?.sectionCount ?? 1) > 1) allRows.push(r);
    }
    for (const src of args.sceneSources) {
      for (const r of src.internalObjects.rows.values()) {
        if ((args.controller.getAsset(r.meshId)?.sectionCount ?? 1) > 1) allRows.push(r);
      }
    }
    if (allRows.length > 0) {
      multiMatAdmitted = collectAdmittedMultiMaterialObjectIds({
        rows: allRows,
        excludedObjectIds: args.excludedObjectIds,
        meshesById: args.meshesById,
        materialsById: args.materialsById,
        getSectionCount: (meshId) => args.controller.getAsset(meshId)?.sectionCount ?? 1,
        isRowAdmissible: (row, mesh, mat) =>
          args.controller.checkObjectAdmission(row, mesh, mat).eligible,
      });
    }
  }
  const resolveRowQueue = (row: SceneObjectRecord): number => {
    const mat = args.materialsById.get(row.materialId);
    const baseQueue =
      row.baseQueue ?? mat?.queue ?? (row.queue === CLUSTER_LOD_OPAQUE_QUEUE ? 2000 : row.queue);
    const clAsset = args.controller.getAsset(row.meshId);
    if (
      !args.mainViewReady ||
      clAsset === undefined ||
      args.excludedObjectIds?.has(row.objectId) === true
    ) {
      return row.queue === CLUSTER_LOD_OPAQUE_QUEUE ? baseQueue : row.queue;
    }
    if (clAsset.sectionCount > 1) {
      if (multiMatAdmitted?.has(row.objectId) === true) {
        anyOverridden = true;
        return CLUSTER_LOD_OPAQUE_QUEUE;
      }
      return row.queue === CLUSTER_LOD_OPAQUE_QUEUE ? baseQueue : row.queue;
    }
    const mesh = args.meshesById.get(row.meshId);
    const adm = args.controller.checkObjectAdmission(row, mesh, mat);
    if (adm.eligible) {
      anyOverridden = true;
      return CLUSTER_LOD_OPAQUE_QUEUE;
    }
    return row.queue === CLUSTER_LOD_OPAQUE_QUEUE ? baseQueue : row.queue;
  };

  if (args.rootObjects.rows.size > 0 && args.rootObjects.updateQueueOverrides(resolveRowQueue)) {
    args.commitRootDelta();
  }
  for (const src of args.sceneSources) {
    if (src.internalObjects.rows.size > 0) src.syncQueueOverrides(resolveRowQueue);
  }
  return anyOverridden;
}

function buildShadowViewFromVp(
  viewKey: string,
  vp: Float32Array,
  cullVp: Float32Array | undefined,
  camOrigin: readonly [number, number, number],
  tileDim: number,
  near: number,
  cfg: ResolvedClusterLodConfig,
): ClusterLodViewInput | undefined {
  const w0 = vp[3] ?? 0;
  const w1 = vp[7] ?? 0;
  const w2 = vp[11] ?? 0;
  const wLen = Math.hypot(w0, w1, w2);
  const isOrtho = wLen < 1e-5;
  const projYScale = Math.hypot(vp[1] ?? 0, vp[5] ?? 0, vp[9] ?? 0);
  if (!(projYScale > 1e-8)) return undefined;
  const forward: readonly [number, number, number] = isOrtho
    ? [0, 0, -1]
    : [w0 / wLen, w1 / wLen, w2 / wLen];
  return {
    viewKey,
    isShadow: true,
    viewProjMatrix: vp,
    ...(cullVp !== undefined ? { cullViewProjMatrix: cullVp } : {}),
    camWorldOrigin: camOrigin,
    camWorldForward: forward,
    projYScale,
    viewportWidth: Math.max(1, tileDim),
    viewportHeight: Math.max(1, tileDim),
    near: Math.max(1e-4, near),
    isOrthographic: isOrtho,
    targetPixelsPerEdge: cfg.shadowTargetPixelsPerEdge,
    maxShadowInstances: cfg.maxShadowInstances,
  };
}

export interface ShadowViewsClusterLodInput {
  readonly renderShadowPass: boolean;
  readonly dirCascadeCount: number;
  readonly csmDirtyLayerMask: number;
  readonly shadowStaticDirtySlotMask: number;
  readonly shadowUseStaticLayer?: boolean | undefined;
  readonly csmTileDim: number;
  readonly spotShadows: readonly KernelStandardSpotShadowState[];
  readonly spotShadowSlots: readonly { readonly lightIndex: number; readonly slot: number }[];
  readonly spotDirtyLayerMask: number;
  readonly spotTileDim: number;
  readonly pointShadows: readonly KernelStandardPointShadowState[];
  readonly pointDirtyLayerMask: number;
  readonly pointTileDim: number;
  readonly cascadeVps: readonly Float32Array[];
  readonly cascadeCullVps?: readonly Float32Array[] | undefined;
  readonly cascadeCamPositions: readonly (readonly [number, number, number])[];
  readonly cascadeLayerMasks?: ArrayLike<number> | undefined;
}

export interface PreparedClusterLodFrameBundle {
  readonly active: boolean;
  readonly mainPlan: ClusterLodPreparedViewPlan | undefined;
  readonly allPlans: readonly ClusterLodPreparedViewPlan[];
  readonly shadowPlans: ReadonlyMap<string, ClusterLodPreparedViewPlan>;
  readonly cutChangedObjectIds: ReadonlySet<number>;
}

interface ShadowPlanBuilderCtx {
  readonly controller: ClusterLodController;
  readonly cfg: ResolvedClusterLodConfig;
  readonly supportsCompute: boolean;
  readonly rowToObjectId: ArrayLike<number> | undefined;
  readonly resolveCaster: (objectId: number) => DirectRowIndirectObjectInfo | undefined;
  readonly meshesById: ReadonlyMap<MeshId, CachedMeshRecord>;
  readonly materialsById: ReadonlyMap<MaterialId, CachedMaterialRecord>;
  readonly materialMetaById: ReadonlyMap<MaterialId, DirectRowIndirectMaterialMeta>;
  readonly shadowPlans: Map<string, ClusterLodPreparedViewPlan>;
}

interface SingleShadowViewArgs {
  readonly key: string;
  readonly vp: Float32Array | undefined;
  readonly cullVp: Float32Array | undefined;
  readonly pos: readonly [number, number, number] | undefined;
  readonly tileDim: number;
  readonly near: number;
  readonly layerMask: number;
  readonly dynamicOnly?: boolean | undefined;
}

function tryPrepareSingleShadowView(ctx: ShadowPlanBuilderCtx, args: SingleShadowViewArgs): void {
  if (args.vp === undefined || args.pos === undefined) return;
  const view = buildShadowViewFromVp(
    args.key,
    args.vp,
    args.cullVp,
    args.pos,
    args.tileDim,
    args.near,
    ctx.cfg,
  );
  if (view === undefined) return;
  const resolveObject =
    args.dynamicOnly === true
      ? (objectId: number) => {
          const obj = ctx.resolveCaster(objectId);
          return obj !== undefined && (obj.objFlags & OBJ_FLAG_STATIC) === 0 ? obj : undefined;
        }
      : ctx.resolveCaster;
  const plan = ctx.controller.prepareView(
    {
      enabled: true,
      emitDebugMeta: false,
      view,
      layerMask: args.layerMask >>> 0,
      reuseShadowCuts: ctx.cfg.reuseShadowCuts,
      maxBatchByteBudgetOverride: ctx.cfg.maxBatchByteBudgetOverride,
      tierSafetyMultiplier: ctx.cfg.tierSafetyMultiplier,
      motionHistoryMode: ctx.cfg.motionHistoryMode,
      cpuSelectionMode: ctx.cfg.cpuSelectionMode,
      gpuTraversalMode: ctx.cfg.gpuTraversalMode,
      maxVisibleClustersOverride: ctx.cfg.maxVisibleClustersOverride,
      rowToObjectId: ctx.rowToObjectId,
      resolveObject,
      meshesById: ctx.meshesById,
      materialsById: ctx.materialsById,
      materialMetaById: ctx.materialMetaById,
    },
    ctx.supportsCompute,
  );
  if (plan.active) ctx.shadowPlans.set(args.key, plan);
}

function resolveSlotLayerMask(sh: ShadowViewsClusterLodInput, slot: number): number {
  return (sh.cascadeLayerMasks?.[slot] ?? 0xffff_ffff) >>> 0;
}

function prepareCsmShadowClusterPlans(
  sh: ShadowViewsClusterLodInput,
  ctx: ShadowPlanBuilderCtx,
): void {
  const csmMask = (sh.csmDirtyLayerMask | sh.shadowStaticDirtySlotMask) >>> 0;
  if (csmMask === 0) return;
  const useStaticLayer = sh.shadowUseStaticLayer === true;
  for (let c = 0; c < sh.dirCascadeCount; c++) {
    const bit = 1 << c;
    const staticDirty = (sh.shadowStaticDirtySlotMask & bit) !== 0;
    const dynamicActive = useStaticLayer ? sh.csmDirtyLayerMask >>> 0 !== 0 : (csmMask & bit) !== 0;
    if (!staticDirty && !dynamicActive) continue;
    tryPrepareSingleShadowView(ctx, {
      key: `csm-${c}`,
      vp: sh.cascadeVps[c],
      cullVp: sh.cascadeCullVps?.[c] ?? sh.cascadeVps[c],
      pos: sh.cascadeCamPositions[c],
      tileDim: sh.csmTileDim,
      near: 0.1,
      layerMask: resolveSlotLayerMask(sh, c),
      dynamicOnly: useStaticLayer && !staticDirty,
    });
  }
}

function prepareAllShadowClusterPlans(
  sh: ShadowViewsClusterLodInput,
  ctx: ShadowPlanBuilderCtx,
): void {
  prepareCsmShadowClusterPlans(sh, ctx);
  for (let s = 0; s < sh.spotShadowSlots.length; s++) {
    const slotInfo = sh.spotShadowSlots[s];
    if (slotInfo === undefined || (sh.spotDirtyLayerMask & (1 << s)) === 0) continue;
    const slot = slotInfo.slot;
    tryPrepareSingleShadowView(ctx, {
      key: `spot-${s}`,
      vp: sh.cascadeVps[slot],
      cullVp: sh.cascadeCullVps?.[slot] ?? sh.cascadeVps[slot],
      pos: sh.cascadeCamPositions[slot],
      tileDim: sh.spotTileDim,
      near: 0.1,
      layerMask: resolveSlotLayerMask(sh, slot),
    });
  }
  for (let p = 0; p < sh.pointShadows.length; p++) {
    const ps = sh.pointShadows[p];
    if (ps === undefined) continue;
    for (let f = 0; f < 6; f++) {
      const layerIdx = p * 6 + f;
      if ((sh.pointDirtyLayerMask & (1 << layerIdx)) === 0) continue;
      const slot = ps.baseSlot + f;
      tryPrepareSingleShadowView(ctx, {
        key: `point-${layerIdx}`,
        vp: sh.cascadeVps[slot],
        cullVp: sh.cascadeCullVps?.[slot] ?? sh.cascadeVps[slot],
        pos: sh.cascadeCamPositions[slot],
        tileDim: sh.pointTileDim,
        near: ps.near,
        layerMask: resolveSlotLayerMask(sh, slot),
      });
    }
  }
}

const EMPTY_SHADOW_PLANS: ReadonlyMap<string, ClusterLodPreparedViewPlan> = new Map();
const EMPTY_CUT_CHANGED: ReadonlySet<number> = new Set();
const EMPTY_CLUSTER_LOD_PLANS: readonly ClusterLodPreparedViewPlan[] = Object.freeze([]);
const EMPTY_CLUSTER_LOD_BUNDLE: PreparedClusterLodFrameBundle = Object.freeze({
  active: false,
  mainPlan: undefined,
  allPlans: EMPTY_CLUSTER_LOD_PLANS,
  shadowPlans: EMPTY_SHADOW_PLANS,
  cutChangedObjectIds: EMPTY_CUT_CHANGED,
});

function isClusterLodOptionEnabled(opt: boolean | ClusterLodFrameOptions | undefined): boolean {
  return opt === true || (typeof opt === 'object' && opt !== null && opt.enabled !== false);
}

export function prepareClusterLodFramePlans(args: {
  readonly controller: ClusterLodController;
  readonly cfg: ResolvedClusterLodConfig;
  readonly emitDebugMeta: boolean;
  readonly supportsCompute: boolean;
  readonly camera: KernelStandardCameraInput;
  readonly width: number;
  readonly height: number;
  readonly shadow: ShadowViewsClusterLodInput;
  readonly rowToObjectId: ArrayLike<number> | undefined;
  readonly resolveObject: (objectId: number) => DirectRowIndirectObjectInfo | undefined;
  readonly meshesById: ReadonlyMap<MeshId, CachedMeshRecord>;
  readonly materialsById: ReadonlyMap<MaterialId, CachedMaterialRecord>;
  readonly materialMetaById: ReadonlyMap<MaterialId, DirectRowIndirectMaterialMeta>;
}): PreparedClusterLodFrameBundle {
  args.controller.beginFrame(args.cfg.enabled);
  if (!args.cfg.enabled || !args.controller.hasRegisteredAssets) {
    args.controller.endFrame();
    return EMPTY_CLUSTER_LOD_BUNDLE;
  }
  const shadowPlans = new Map<string, ClusterLodPreparedViewPlan>();
  const cutChanged = new Set<number>();

  const mainPlan = args.controller.prepareView(
    {
      enabled: true,
      emitDebugMeta: args.emitDebugMeta,
      view: buildMainClusterLodViewInput(args.camera, args.width, args.height, args.cfg),
      layerMask: (args.camera.cullMask ?? 0xffff_ffff) >>> 0,
      overrideProjectedScale: args.cfg.overrideProjectedScale,
      outputCapacityOverride: args.cfg.outputCapacityOverride,
      maxBatchByteBudgetOverride: args.cfg.maxBatchByteBudgetOverride,
      tierSafetyMultiplier: args.cfg.tierSafetyMultiplier,
      motionHistoryMode: args.cfg.motionHistoryMode,
      cpuSelectionMode: args.cfg.cpuSelectionMode,
      pooledIndexBytesPerRow: args.cfg.pooledIndexBytesPerRow,
      shareTierIndexHeadroom: args.cfg.shareTierIndexHeadroom,
      compactVisibleReferences: args.cfg.compactVisibleReferences,
      twoPassOcclusion: args.cfg.twoPassOcclusion,
      gpuTraversalMode: args.cfg.gpuTraversalMode,
      maxVisibleClustersOverride: args.cfg.maxVisibleClustersOverride,
      rowToObjectId: args.rowToObjectId,
      resolveObject: args.resolveObject,
      meshesById: args.meshesById,
      materialsById: args.materialsById,
      materialMetaById: args.materialMetaById,
    },
    args.supportsCompute,
  );
  for (const d of mainPlan.draws) {
    if (d.cutChanged) cutChanged.add(d.objectId);
  }

  if (args.shadow.renderShadowPass) {
    const failedSet =
      mainPlan.failedObjectIds.length > 0 ? new Set(mainPlan.failedObjectIds) : undefined;
    prepareAllShadowClusterPlans(args.shadow, {
      controller: args.controller,
      cfg: args.cfg,
      supportsCompute: args.supportsCompute,
      rowToObjectId: args.rowToObjectId,
      resolveCaster: (objectId) => {
        if (failedSet?.has(objectId) === true) return undefined;
        const obj = args.resolveObject(objectId);
        return obj !== undefined && (obj.objFlags & OBJ_FLAG_CAST_SHADOW) !== 0 ? obj : undefined;
      },
      meshesById: args.meshesById,
      materialsById: args.materialsById,
      materialMetaById: args.materialMetaById,
      shadowPlans,
    });
  }

  args.controller.endFrame();
  return {
    active: mainPlan.active || shadowPlans.size > 0,
    mainPlan,
    allPlans: args.controller.activePlans,
    shadowPlans,
    cutChangedObjectIds: cutChanged,
  };
}

export class RendererClusterLodState {
  readonly controller: ClusterLodController;
  readonly geometryRouting: GeometryRoutingDebugController;
  lastFrameMeta:
    | {
        width: number;
        height: number;
        cameraViewProj: Float32Array;
        cameraLayerMask: number;
        deferredPath: boolean;
        requestedClusterLod: boolean;
        requestedVisibilityBuffer: boolean;
      }
    | undefined;
  private readonly byMeshKey = new Map<KernelResourceKey, ClusterLodAssetTables>();
  private readonly genByMeshKey = new Map<KernelResourceKey, number>();
  private readonly materialsScratch = new Map<MaterialId, CachedMaterialRecord>();
  private lastQueueSyncArgs:
    | {
        readonly rootObjects: KernelSceneObjects;
        readonly sceneSources: readonly KernelSceneSource[];
        readonly meshesById: ReadonlyMap<MeshId, CachedMeshRecord>;
        readonly commitRootDelta: () => void;
      }
    | undefined;
  hadQueueOverrides = false;
  private boundHost:
    | {
        readonly supportsGpu: () => boolean;
        readonly getRowToObjectId: () => ArrayLike<number> | undefined;
        readonly resolveObject: (objectId: number) => DirectRowIndirectObjectInfo | undefined;
        readonly meshesById: ReadonlyMap<MeshId, CachedMeshRecord>;
        readonly materials: ReadonlyMap<KernelResourceKey, CachedMaterialRecord>;
        readonly materialMetaById: ReadonlyMap<MaterialId, DirectRowIndirectMaterialMeta>;
      }
    | undefined;

  constructor(
    kernel: RenderKernelExecutionTarget,
    assets: KernelAssetApi,
    supportsGpu: () => boolean,
  ) {
    this.controller = new ClusterLodController(kernel, assets, supportsGpu);
    this.geometryRouting = new GeometryRoutingDebugController(assets);
  }

  bindHost(host: NonNullable<RendererClusterLodState['boundHost']>): void {
    this.boundHost = host;
  }

  readonly prepareFromPassHost = (
    input: Omit<import('../types.js').KernelStandardFrameInput, 'objects'>,
    sh: Omit<
      ShadowViewsClusterLodInput,
      'cascadeVps' | 'cascadeCullVps' | 'cascadeCamPositions' | 'cascadeLayerMasks'
    >,
    cascadeVps: readonly Float32Array[],
    cascadeCullVps: readonly Float32Array[],
    cascadeCamPositions: readonly (readonly [number, number, number])[],
    cascadeLayerMasks: ArrayLike<number>,
    width: number,
    height: number,
  ): PreparedClusterLodFrameBundle => {
    const h = this.boundHost;
    if (h === undefined) return EMPTY_CLUSTER_LOD_BUNDLE;
    const cfgEnabled = isClusterLodOptionEnabled(input.clusterLod);
    const vp = input.camera.unjitteredViewProj ?? input.camera.viewProj;
    let meta = this.lastFrameMeta;
    if (meta === undefined) {
      meta = {
        width,
        height,
        cameraViewProj: new Float32Array(16),
        cameraLayerMask: input.camera.cullMask ?? 0xffffffff,
        deferredPath: input.deferredPath === true,
        requestedClusterLod: cfgEnabled,
        requestedVisibilityBuffer: input.visibilityBuffer === true,
      };
      this.lastFrameMeta = meta;
    } else {
      meta.width = width;
      meta.height = height;
      meta.cameraLayerMask = input.camera.cullMask ?? 0xffffffff;
      meta.deferredPath = input.deferredPath === true;
      meta.requestedClusterLod = cfgEnabled;
      meta.requestedVisibilityBuffer = input.visibilityBuffer === true;
    }
    const metaVp = meta.cameraViewProj;
    const copyLen = vp.length < 16 ? vp.length : 16;
    for (let i = 0; i < copyLen; i++) metaVp[i] = vp[i] as number;
    for (let i = copyLen; i < 16; i++) metaVp[i] = 0;
    if (!cfgEnabled || !this.controller.hasRegisteredAssets) {
      this.controller.beginFrame(false);
      this.controller.endFrame();
      return EMPTY_CLUSTER_LOD_BUNDLE;
    }
    return this.prepareFrame({
      // Visibility and routing overlays address static ranges before GPU selection.
      clusterLodOpt:
        typeof input.clusterLod === 'object' &&
        input.clusterLod.pooledIndexBytesPerRow !== undefined &&
        (input.visibilityBuffer || input.geometryRoutingDebug || input.clusterLodDebug)
          ? {
              ...input.clusterLod,
              pooledIndexBytesPerRow: undefined,
              shareTierIndexHeadroom: undefined,
            }
          : input.clusterLod,
      emitDebugMeta: input.clusterLodDebug === true,
      supportsGpu: h.supportsGpu(),
      camera: input.camera,
      width,
      height,
      shadow: { ...sh, cascadeVps, cascadeCullVps, cascadeCamPositions, cascadeLayerMasks },
      rowToObjectId: h.getRowToObjectId(),
      resolveObject: h.resolveObject,
      meshesById: h.meshesById,
      materials: h.materials,
      materialMetaById: h.materialMetaById,
    });
  };

  register(
    key: KernelResourceKey,
    mesh: CachedMeshRecord | undefined,
    tables: ClusterLodAssetTables,
  ): {
    readonly ok: boolean;
    readonly reason?: ClusterLodRejectionReason | undefined;
    readonly detail?: string | undefined;
  } {
    if (mesh === undefined) {
      return {
        ok: false,
        reason: 'missing-cluster-artifact',
        detail: `mesh '${String(key)}' not found`,
      };
    }
    if (mesh.vertexCount < tables.vertexCount) {
      return {
        ok: false,
        reason: 'invalid-cluster-tables',
        detail: `GPU mesh vertexCount (${mesh.vertexCount}) < Cluster LOD hierarchy vertexCount (${tables.vertexCount})`,
      };
    }
    const prevGen = this.genByMeshKey.get(key);
    if (tables.generation !== undefined && prevGen !== undefined && tables.generation < prevGen) {
      return {
        ok: false,
        reason: 'stale-asset-generation',
        detail: `Stale Cluster LOD generation ${tables.generation} < active ${prevGen}`,
      };
    }
    const nextGen = tables.generation ?? (prevGen !== undefined ? prevGen + 1 : 1);
    const tagged = { ...tables, generation: nextGen };
    const res = this.controller.registerAsset(mesh.meshId, tagged);
    if (res.ok) {
      this.byMeshKey.set(key, tagged);
      this.genByMeshKey.set(key, nextGen);
    }
    return res;
  }

  unregister(key: KernelResourceKey, mesh: CachedMeshRecord | undefined): boolean {
    this.byMeshKey.delete(key);
    this.genByMeshKey.delete(key);
    if (mesh === undefined || !this.controller.hasAsset(mesh.meshId)) return false;
    this.controller.unregisterAsset(mesh.meshId);
    return true;
  }

  has(mesh: CachedMeshRecord | undefined): boolean {
    return mesh !== undefined && this.controller.hasAsset(mesh.meshId);
  }

  onRemoveMesh(key: KernelResourceKey, meshId: MeshId): void {
    this.controller.unregisterAsset(meshId);
    this.byMeshKey.delete(key);
    this.genByMeshKey.delete(key);
  }

  get diagnostics(): ClusterLodFrameDiagnostics | undefined {
    return this.controller.diagnostics;
  }

  readGpuCounters(): Promise<ClusterLodGpuReadbackSnapshot | undefined> {
    return this.controller.readGpuCounters();
  }

  get mainDraws(): readonly ClusterLodPreparedInstanceDraw[] {
    return this.controller.currentMainPlan?.draws ?? [];
  }

  syncQueues(args: {
    readonly opt: boolean | ClusterLodFrameOptions | undefined;
    readonly camera: KernelStandardCameraInput;
    readonly width: number;
    readonly height: number;
    readonly supportsScene4Bgl: boolean;
    readonly supportsCompute: boolean;
    readonly materials: ReadonlyMap<KernelResourceKey, CachedMaterialRecord>;
    readonly rootObjects: KernelSceneObjects;
    readonly sceneSources: Iterable<KernelSceneSource>;
    readonly meshesById: ReadonlyMap<MeshId, CachedMeshRecord>;
    readonly commitRootDelta: () => void;
  }): void {
    if (!this.controller.hasRegisteredAssets && !this.hadQueueOverrides) {
      this.lastQueueSyncArgs = undefined;
      return;
    }
    const cfg = resolveClusterLodConfig(args.opt);
    const matsById = buildMaterialsByIdMap(args.materials, this.materialsScratch);
    const sourcesArr = Array.from(args.sceneSources);
    const mainViewReady =
      cfg.enabled &&
      args.supportsScene4Bgl &&
      this.controller.canRunView(
        buildMainClusterLodViewInput(args.camera, args.width, args.height, cfg),
        args.supportsCompute && args.supportsScene4Bgl,
      );
    this.lastQueueSyncArgs = {
      rootObjects: args.rootObjects,
      sceneSources: sourcesArr,
      meshesById: args.meshesById,
      commitRootDelta: args.commitRootDelta,
    };
    this.hadQueueOverrides = syncClusterLodSceneObjectQueues({
      controller: this.controller,
      mainViewReady,
      rootObjects: args.rootObjects,
      sceneSources: sourcesArr,
      meshesById: args.meshesById,
      materialsById: matsById,
      commitRootDelta: args.commitRootDelta,
      hadActiveOverrides: this.hadQueueOverrides,
    });
  }

  prepareFrame(args: {
    readonly clusterLodOpt: boolean | ClusterLodFrameOptions | undefined;
    readonly emitDebugMeta: boolean;
    readonly supportsGpu: boolean;
    readonly camera: KernelStandardCameraInput;
    readonly width: number;
    readonly height: number;
    readonly shadow: ShadowViewsClusterLodInput;
    readonly rowToObjectId: ArrayLike<number> | undefined;
    readonly resolveObject: (objectId: number) => DirectRowIndirectObjectInfo | undefined;
    readonly meshesById: ReadonlyMap<MeshId, CachedMeshRecord>;
    readonly materials: ReadonlyMap<KernelResourceKey, CachedMaterialRecord>;
    readonly materialMetaById: ReadonlyMap<MaterialId, DirectRowIndirectMaterialMeta>;
  }): PreparedClusterLodFrameBundle {
    const cfg = resolveClusterLodConfig(args.clusterLodOpt);
    const matsById =
      cfg.enabled && this.controller.hasRegisteredAssets
        ? buildMaterialsByIdMap(args.materials, this.materialsScratch)
        : this.materialsScratch;
    const bundle = prepareClusterLodFramePlans({
      controller: this.controller,
      cfg,
      emitDebugMeta: args.emitDebugMeta,
      supportsCompute: args.supportsGpu,
      camera: args.camera,
      width: args.height > 0 ? args.width : 1,
      height: args.height,
      shadow: args.shadow,
      rowToObjectId: args.rowToObjectId,
      resolveObject: args.resolveObject,
      meshesById: args.meshesById,
      materialsById: matsById,
      materialMetaById: args.materialMetaById,
    });
    const failed = bundle.mainPlan?.failedObjectIds;
    if (failed !== undefined && failed.length > 0 && this.lastQueueSyncArgs !== undefined) {
      this.hadQueueOverrides = syncClusterLodSceneObjectQueues({
        controller: this.controller,
        mainViewReady: true,
        excludedObjectIds: new Set(failed),
        rootObjects: this.lastQueueSyncArgs.rootObjects,
        sceneSources: this.lastQueueSyncArgs.sceneSources,
        meshesById: this.lastQueueSyncArgs.meshesById,
        materialsById: matsById,
        commitRootDelta: this.lastQueueSyncArgs.commitRootDelta,
        hadActiveOverrides: this.hadQueueOverrides,
      });
    }
    return bundle;
  }

  readonly prepareGeometryRoutingFromPassHost = (
    input: Omit<import('../types.js').KernelStandardFrameInput, 'objects'>,
    sampleCount: number,
    visibilityBufferActive: boolean,
    clusterLodMainPlan: ClusterLodPreparedViewPlan | undefined,
  ): PreparedGeometryRoutingPlan | undefined => {
    const h = this.boundHost;
    const want =
      (input.geometryRoutingDebug === true ||
        input.geometryRoutingReadbackTicketId !== undefined) &&
      input.compositeOnly !== true &&
      sampleCount === 1;
    if (!want || h === undefined) return undefined;
    return this.geometryRouting.prepareFrame({
      active: true,
      camera: input.camera,
      deferredPath: input.deferredPath === true,
      visibilityBufferActive,
      rowToObjectId: h.getRowToObjectId(),
      resolveObject: h.resolveObject,
      meshesById: h.meshesById,
      materialMetaById: h.materialMetaById,
      clusterLodMainPlan,
    });
  };

  buildMaterialsLookup(): ReadonlyMap<MaterialId, CachedMaterialRecord> {
    const h = this.boundHost;
    return h !== undefined
      ? buildMaterialsByIdMap(h.materials, this.materialsScratch)
      : this.materialsScratch;
  }

  snapshotForRecovery(): Map<KernelResourceKey, ClusterLodAssetTables> {
    const snap = new Map(this.byMeshKey);
    this.controller.resetForRecovery();
    this.geometryRouting.resetForRecovery();
    this.byMeshKey.clear();
    this.hadQueueOverrides = false;
    this.lastQueueSyncArgs = undefined;
    return snap;
  }

  replayAfterRecovery(
    snap: ReadonlyMap<KernelResourceKey, ClusterLodAssetTables>,
    meshes: ReadonlyMap<KernelResourceKey, CachedMeshRecord>,
  ): void {
    for (const [key, tables] of snap) {
      this.byMeshKey.set(key, tables);
      const m = meshes.get(key);
      if (m !== undefined) this.register(key, m, tables);
    }
  }

  dispose(): void {
    this.controller.dispose();
    this.geometryRouting.dispose();
    this.byMeshKey.clear();
    this.genByMeshKey.clear();
    this.materialsScratch.clear();
    this.lastQueueSyncArgs = undefined;
    this.hadQueueOverrides = false;
  }
}

export function resolveClusterLodTopologyOverlay(
  clusterLodDebug: boolean | undefined,
  baseBuilt: { readonly topology: KernelStandardGraphTopology; readonly topoKey: string },
  clusterLodBundle: PreparedClusterLodFrameBundle,
  profileSelection = false,
  splitSelectionCut = false,
): { readonly topology: KernelStandardGraphTopology; readonly topoKey: string } {
  if (!clusterLodBundle.active || baseBuilt.topology.compositeOnly === true) {
    return baseBuilt;
  }
  const mainOnly =
    (profileSelection || splitSelectionCut) &&
    clusterLodBundle.mainPlan?.active === true &&
    clusterLodBundle.allPlans.every(
      (plan) => plan === clusterLodBundle.mainPlan || !plan.active || plan.dispatches.length === 0,
    );
  const profileMain = mainOnly && profileSelection;
  const splitCut = mainOnly && splitSelectionCut && !profileSelection;
  const occlusion = clusterLodBundle.mainPlan?.occlusion !== undefined;
  const wantDebug =
    clusterLodDebug === true &&
    clusterLodBundle.mainPlan?.active === true &&
    (baseBuilt.topology.sampleCount ?? 1) === 1;
  return {
    topology: {
      ...baseBuilt.topology,
      clusterLod: true,
      clusterLodTwoPass: occlusion,
      ...(splitCut ? { clusterLodSplitCut: true } : {}),
      ...(profileMain ? { clusterLodProfileMain: true } : {}),
      ...(wantDebug ? { clusterLodDebug: true } : {}),
    },
    topoKey: `${baseBuilt.topoKey}:cl1${splitCut ? ':split-cut' : ''}${profileMain ? ':profile=main' : ''}${occlusion ? ':clhz' : ''}${wantDebug ? ':cldbg' : ''}`,
  };
}
