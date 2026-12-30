// Self-describing retained scene graph traversal, slab-backed transform reconciliation,
// skeleton joint packing, instanced/batched draw expansion, static subtree replay, and
// transparent queue sorting bridge (zero Three.js dependency).

import type {
  KernelPrimitiveTopology,
  KernelSceneSource,
  KernelStandardLightInput,
  KernelStandardSkylightInput,
} from '@forgeax/engine-shader/kernel-frame';
import { ok, type Result } from '@forgeax/engine-types';
import {
  type CustomGeometryGroup,
  isTwoPassDoubleSideTransparent,
  type LocalClippingSpec,
} from './asset-primitives.js';
import type { KernelError } from './errors.js';
import type { RenderObjectId } from './handles.js';
import {
  KernelTransformSlab,
  OBJ_FLAG_TRANSPARENT,
  type SceneInstancedBatchInput,
  type UpsertObjectInput,
} from './index.js';
import type { SceneSlabSet, SlabTransformFlushTarget } from './native-slab.js';
import type {
  EnsureRetainedMaterialOptions,
  KernelRetainedAssetBridge,
  RetainedGeometryInputLike,
  RetainedMaterialInputLike,
  RetainedRuntimeGeometryEntry,
  RetainedRuntimeMaterialEntry,
  RetainedStaticUniformMaterialGroup,
  RetainedTextureInputLike,
} from './retained-asset-bridge.js';
import {
  accumulateRetainedObjectFlags,
  bindRetainedRowTransformSlab,
  buildBatchedSubmeshDraws,
  buildInstancedBatchInputs,
  classifyGenericRenderTopology,
  commitRetainedSceneDelta,
  computeInstancedWorldBounds,
  computeRetainedRowFlags,
  computeSpriteBillboardMatrix,
  createRetainedObjectUpsert,
  determinantMat3,
  extractWebGpuFrustumPlanesInto,
  IDENTITY_MAT4_F32,
  isAffineMat4,
  isIdentityMat4,
  isObjectWorldSphereOutsideFrustum,
  matricesDiffer16,
  multiplyMat4AtOffsets,
  projectRetainedClipZ,
  type RetainedDesiredDraw,
  type RetainedFrameAccumulator,
  type RetainedObjectTrackState,
  RetainedTransformCache,
  reconcileRetainedObjectRows,
  recordRetainedMaterialFlags,
  sweepUnseenRetainedStateList,
  type TransformPropagatableNodeLike,
  trimRetainedObjectRows,
  type Vec3Tuple,
  type Vec4Tuple,
  writeSkinnedJointMatrices,
} from './scene-sync-primitives.js';

export type RetainedSlabObjectLike = {
  readonly id: number;
  visible: boolean;
  readonly children: readonly RetainedSlabObjectLike[];
  matrixWorld: { elements: Float32Array };
} & Partial<{
  readonly isMesh: boolean;
  readonly isInstancedMesh: boolean;
  readonly isSkinnedMesh: boolean;
  readonly isSprite: boolean;
  readonly isLine: boolean;
  readonly isPoints: boolean;
  readonly geometry: unknown;
  readonly material: unknown;
}>;

interface SlabBoundNodeRecord {
  readonly objectId: number;
  readonly object: RetainedSlabObjectLike;
  readonly slabSlot: number;
  readonly slabView: Float32Array;
}

export interface WarmSubtreeAssetsOptions {
  readonly prestageGpuAssets?: boolean | undefined;
  readonly preserveOpaqueAlpha?: boolean | undefined;
  readonly sceneEnvironmentIntensity?: number | undefined;
  readonly skipMatrixUpdate?: boolean | undefined;
}

export interface RetainedSceneSyncStats {
  visitedNodes: number;
  skippedStaticSubtrees: number;
  registeredRenderables: number;
  removedRenderables: number;
  flushedTransforms: number;
}

export interface RetainedRenderSortItem<TObj = unknown, TGeo = unknown, TMat = unknown> {
  readonly id: number;
  readonly object: TObj;
  readonly geometry: TGeo | null;
  readonly material: TMat;
  readonly groupOrder: number;
  readonly renderOrder: number;
  readonly z: number;
  readonly group: null;
}

export interface RetainedRuntimeSyncOptions<TMat = unknown, TSortItem = unknown> {
  readonly shadowMapEnabled: boolean;
  readonly shadowMapAutoUpdate?: boolean | undefined;
  readonly shadowMapType?: number | undefined;
  readonly updateMatrices?: boolean | undefined;
  readonly overrideMaterial?: TMat | null | undefined;
  readonly cameraMatrixWorld?: ArrayLike<number> | undefined;
  readonly cameraMatrixWorldInverse?: ArrayLike<number> | undefined;
  readonly cameraProjectionMatrix?: ArrayLike<number> | undefined;
  readonly cameraViewProj?: ArrayLike<number> | undefined;
  readonly viewportWidth?: number | undefined;
  readonly viewportHeight?: number | undefined;
  readonly pixelRatio?: number | undefined;
  readonly cameraIsOrthographic?: boolean | undefined;
  readonly preserveOpaqueAlpha?: boolean | undefined;
  readonly cameraLayerMask?: number | undefined;
  readonly overrideLayerMask?: number | undefined;
  readonly skipEnvIrradianceFallback?: boolean | undefined;
  readonly publishLights?: boolean | undefined;
  readonly deferCommitDelta?: boolean | undefined;
  readonly sortObjects?: boolean | undefined;
  readonly transparentSort?: ((a: TSortItem, b: TSortItem) => number) | null | undefined;
}

export interface RetainedRuntimeSyncOutput<TDirLight = unknown> {
  readonly hasTransparent: boolean;
  readonly hasUnfoggedOpaque: boolean;
  readonly hasCustomBlend: boolean;
  readonly hasAlphaReducingBlend: boolean;
  readonly hasTransmission: boolean;
  readonly hasRoughTransmission: boolean;
  readonly skinnedObjectCount: number;
  readonly shadowCastersRevision: number;
  readonly skipShadowRender: boolean;
  readonly overrideMode: 'normal' | 'depth' | undefined;
  readonly clippingPlane: Vec4Tuple | undefined;
  readonly clippingPlane1?: Vec4Tuple | undefined;
  readonly clipIntersection?: boolean | undefined;
  readonly stencilRef: number | undefined;
  readonly transparentQueueCount: number | undefined;
  readonly transmissionPreEnd?: number | undefined;
  readonly transmissionBackEnd?: number | undefined;
  readonly lights: readonly KernelStandardLightInput[];
  readonly skylight: KernelStandardSkylightInput;
  readonly primaryShadowLight: TDirLight | undefined;
  readonly fallbackDraws: KernelSceneSource['fallbackDraws'];
  readonly stats: {
    objectCount: number;
    triangleCount: number;
    upserts: number;
    dirtyTransforms: number;
    removed: number;
    sceneRevision: number;
    skippedStaticSubtrees?: number | undefined;
  };
}

export interface RetainedSceneObjectLike {
  readonly id: number;
  visible: boolean;
  readonly renderOrder: number;
  readonly frustumCulled: boolean;
  readonly castShadow: boolean;
  readonly receiveShadow: boolean;
  readonly layers: { readonly mask: number };
  readonly matrixWorldAutoUpdate: boolean;
  readonly matrixWorld: { elements: ArrayLike<number> };
  readonly children: readonly this[];
  updateMatrixWorld(force?: boolean): void;
  traverse(callback: (obj: this) => void): void;
}

export interface RetainedSceneSyncHooks<
  TObj extends RetainedSceneObjectLike,
  TMat extends RetainedMaterialInputLike,
  TDirLight,
  TSortItem = unknown,
  TFingerprint = unknown,
> {
  readonly resetFrameLights: () => void;
  readonly classifyLight: (obj: TObj) => boolean;
  readonly evaluateLightingAndShadows: (
    scene: TObj,
    options: RetainedRuntimeSyncOptions<TMat, TSortItem>,
  ) => {
    readonly lights: readonly KernelStandardLightInput[];
    readonly skylight: KernelStandardSkylightInput;
    readonly primaryShadowLight: TDirLight | undefined;
    readonly skipShadowRender: boolean;
    readonly forceRevisionBump: boolean;
  };
  readonly getStaticObjectMeta?:
    | ((obj: TObj) => { isStatic: boolean; dirty: boolean; version: number } | undefined)
    | undefined;
  readonly isStaticAuditActive?: (() => boolean) | undefined;
  readonly computeStaticFingerprint?: ((root: TObj) => TFingerprint) | undefined;
  readonly checkStaticFingerprint?:
    | ((root: TObj, fp: TFingerprint) => string | undefined)
    | undefined;
  readonly reportStaticViolation?: ((detail: string) => void) | undefined;
  readonly updateSkeleton?:
    | ((skeleton: object, getBoneWorldVer?: (bone: object) => number) => void)
    | undefined;
  readonly defaultUpdateMatrix?: ((...args: never[]) => unknown) | undefined;
  readonly defaultUpdateMatrixWorld?: ((force?: boolean) => void) | undefined;
}

interface StaticSubtreeDynamicMaterial<TMat, TGeo, TTex = unknown> {
  readonly mat: TMat;
  readonly geo: TGeo | undefined;
  readonly skinned: boolean;
  readonly topology: KernelPrimitiveTopology;
  readonly mirrored: boolean;
  lastEntry?: RetainedRuntimeMaterialEntry<TTex> | undefined;
}

interface CachedFrameSkinSlot {
  readonly slot: number;
  readonly worldSpace: boolean;
  readonly boneCount: number;
  readonly bindMat: ArrayLike<number>;
  readonly bindInv: ArrayLike<number>;
}

interface RetainedStaticSubtree<TObj, TGeo, TMat, TFingerprint, TTex = unknown> {
  readonly root: TObj;
  readonly version: number;
  readonly visible: boolean;
  readonly preserveOpaqueAlpha: boolean;
  readonly envIntensity: number;
  readonly members: RetainedObjectTrackState<TObj, TGeo, TMat>[];
  readonly dynamicLights: TObj[];
  readonly dynamicObjects: TObj[];
  readonly foldedMetas: {
    readonly meta: { isStatic: boolean; dirty: boolean; version: number };
    readonly version: number;
  }[];
  readonly dynamicMaterials: StaticSubtreeDynamicMaterial<TMat, TGeo, TTex>[];
  readonly uniformOnlyMaterials: RetainedStaticUniformMaterialGroup<TMat, TTex>[];
  readonly exemptedMaterials: TMat[];
  readonly monitoredTextures: { tex: TTex; ver: number; gen?: number | undefined }[];
  readonly seenMaterialKeys: Set<string>;
  capturedParentWorldVer: number;
  capturedRootWorldVer: number;
  lastReplayedEpoch: number;
  evicted?: boolean;
  liveObjCount: number;
  triTotal: number;
  skinnedCount: number;
  hasTransparent: boolean;
  hasUnfogged: boolean;
  hasCustomBlend: boolean;
  hasAlphaRed: boolean;
  hasTrans: boolean;
  hasRoughTrans: boolean;
  stencilRef?: number | undefined;
  fingerprint?: TFingerprint | undefined;
}

interface DeferredSkinnedSyncItem<TObj> {
  readonly obj: TObj;
  readonly worldVer: number;
  readonly groupOrder: number;
  readonly localClipping: LocalClippingSpec | undefined;
}

interface RetainedSyncAccumulator<TObj, TGeo, TMat, TSortItem>
  extends RetainedFrameAccumulator<TMat, TObj, TGeo> {
  instancedBatches: SceneInstancedBatchInput[];
  seenSkeletons: Set<object>;
  skinSlots: Map<object, CachedFrameSkinSlot[]>;
  deferredSkinned: DeferredSkinnedSyncItem<TObj>[];
  fuseMatrices: boolean;
  seenLiveCount: number;
  hasOverrideMat: boolean;
  preserveOpaque: boolean;
  getStaticMeta:
    | ((obj: TObj) => { isStatic: boolean; dirty: boolean; version: number } | undefined)
    | undefined;
  skippedStatic: number;
  envIntensity: number;
  groupOrder: number;
  frustumActive: boolean;
  opts: RetainedRuntimeSyncOptions<TMat, TSortItem>;
  clipPlane?: Vec4Tuple | undefined;
  clipPlane1?: Vec4Tuple | undefined;
  clipIntersection?: boolean | undefined;
  localClipping?: LocalClippingSpec | undefined;
}

interface SkeletonNodeLike {
  readonly bones: readonly unknown[];
  readonly boneMatrices?: Float32Array;
  update(): void;
}

interface SkinnedNodeLike {
  readonly skeleton?: SkeletonNodeLike;
  readonly bindMode?: string;
  readonly bindMatrix: { readonly elements: ArrayLike<number> };
  readonly bindMatrixInverse: { readonly elements: ArrayLike<number> };
  readonly matrixWorld: { readonly elements: ArrayLike<number> };
  readonly castShadow?: boolean;
}

interface InstancedNodeLike {
  readonly count: number;
  readonly boundingBox?: {
    readonly min: { readonly x: number; readonly y: number; readonly z: number };
    readonly max: { readonly x: number; readonly y: number; readonly z: number };
  } | null;
  readonly instanceMatrix: { readonly array: ArrayLike<number>; readonly version: number };
  readonly instanceColor?: { readonly array: ArrayLike<number>; readonly version: number } | null;
  readonly morphTexture?: {
    readonly image?: { readonly data?: ArrayLike<number>; readonly width?: number };
  } | null;
}

interface BatchedNodeLike<TGeo> {
  readonly id: number;
  readonly renderOrder: number;
  readonly frustumCulled: boolean;
  readonly castShadow?: boolean;
  readonly receiveShadow?: boolean;
  readonly layers: { readonly mask: number };
  readonly matrixWorld: { elements: ArrayLike<number> };
  readonly geometry: TGeo;
  /** @internal */
  readonly _instanceInfo?: readonly { active: boolean; visible: boolean; geometryIndex: number }[];
  /** @internal */
  readonly _geometryInfo?: readonly CustomGeometryGroup[];
  /** @internal */
  readonly _matricesTexture?: { image?: { data?: Float32Array } } | null;
  /** @internal */
  readonly _colorsTexture?: { image?: { data?: Float32Array } } | null;
}

const RGBADEPTH_PACKING_CODE = 3201;
const MAX_DENSE_TRACKED_ID = 262_144;
const SKINNED_FAST_BOUNDS_MIN: readonly [number, number, number] = [-1e4, -1e4, -1e4];
const SKINNED_FAST_BOUNDS_MAX: readonly [number, number, number] = [1e4, 1e4, 1e4];

function matricesDifferSlotF64(
  a: Float64Array,
  b: Float64Array,
  a32: Float32Array,
  b32: Float32Array,
): boolean {
  if (
    a[6] === b[6] &&
    a[7] === b[7] &&
    a[0] === b[0] &&
    a[2] === b[2] &&
    a[5] === b[5] &&
    a[1] === b[1] &&
    a[3] === b[3] &&
    a[4] === b[4]
  ) {
    return false;
  }
  return matricesDiffer16(a32, b32);
}

export class KernelRetainedSceneSync<
  TObj extends RetainedSceneObjectLike = RetainedSceneObjectLike,
  TTex extends RetainedTextureInputLike = RetainedTextureInputLike,
  TGeo extends RetainedGeometryInputLike = RetainedGeometryInputLike,
  TMat extends RetainedMaterialInputLike = RetainedMaterialInputLike,
  TDirLight = unknown,
  TSortItem = RetainedRenderSortItem<TObj, TGeo, TMat>,
  TFingerprint = unknown,
> {
  private readonly slabs?: SceneSlabSet | undefined;
  protected readonly source?: KernelSceneSource | undefined;
  protected readonly assets?: KernelRetainedAssetBridge<TTex, TGeo, TMat> | undefined;
  private readonly hooks?:
    | RetainedSceneSyncHooks<TObj, TMat, TDirLight, TSortItem, TFingerprint>
    | undefined;
  private readonly transformSlab = new KernelTransformSlab();
  private readonly transformCache: RetainedTransformCache;
  private readonly records = new Map<number, SlabBoundNodeRecord>();
  private readonly threeIdToOid = new Map<number, number>();
  private nextMockId = 1;
  private readonly seenMock = new Set<number>();
  private readonly frozenRoots = new Set<number>();
  private readonly stateById: (RetainedObjectTrackState<TObj, TGeo, TMat> | undefined)[] = [];
  private readonly overflowTracked = new Map<number, RetainedObjectTrackState<TObj, TGeo, TMat>>();
  private readonly liveStates: RetainedObjectTrackState<TObj, TGeo, TMat>[] = [];
  private readonly staticTreeById: (
    | RetainedStaticSubtree<TObj, TGeo, TMat, TFingerprint, TTex>
    | undefined
  )[] = [];
  private readonly overflowStaticTrees = new Map<
    number,
    RetainedStaticSubtree<TObj, TGeo, TMat, TFingerprint, TTex>
  >();
  private readonly spriteScratch = new Float32Array(16);
  private readonly frustumPlanes = new Float64Array(24);
  private readonly upsertByOidScratch = new Map<number, UpsertObjectInput>();
  private readonly seenSkeletonsScratch = new Set<object>();
  private readonly skinSlotsScratch = new Map<object, CachedFrameSkinSlot[]>();
  private readonly deferredSkinnedScratch: DeferredSkinnedSyncItem<TObj>[] = [];
  private frameSkinJoints = new Float32Array(256 * 16);
  private prevFbIds = new Set<number>();
  private lastScene?: TObj | undefined;
  private epoch = 0;
  private nextEntId = 1;
  private shadowRev = 1;

  constructor(
    slabsOrSource: SceneSlabSet | KernelSceneSource,
    assets?: KernelRetainedAssetBridge<TTex, TGeo, TMat>,
    hooks?: RetainedSceneSyncHooks<TObj, TMat, TDirLight, TSortItem, TFingerprint>,
  ) {
    if ('flushDirtyGlobals' in slabsOrSource) this.slabs = slabsOrSource;
    else this.source = slabsOrSource;
    this.assets = assets;
    this.hooks = hooks;
    this.transformCache = new RetainedTransformCache(hooks?.defaultUpdateMatrix);
  }

  setStaticSubtree(node: RetainedSlabObjectLike, frozen = true): void {
    if (frozen) this.frozenRoots.add(node.id);
    else this.frozenRoots.delete(node.id);
  }

  markStaticDirty(node: RetainedSlabObjectLike): void {
    this.frozenRoots.delete(node.id);
  }

  private hasMockSubtree(node: RetainedSlabObjectLike): boolean {
    return this.threeIdToOid.has(node.id) || node.children.some((c) => this.hasMockSubtree(c));
  }

  private markMockSeen(node: RetainedSlabObjectLike): void {
    const id = this.threeIdToOid.get(node.id);
    if (id !== undefined) this.seenMock.add(id);
    for (const child of node.children) this.markMockSeen(child);
  }

  private detachMock(rec: SlabBoundNodeRecord): void {
    if (rec.object.matrixWorld.elements === rec.slabView) {
      rec.object.matrixWorld.elements = new Float32Array(rec.slabView);
    }
    this.slabs?.freeTransformSlot(rec.slabSlot);
    this.records.delete(rec.objectId);
    this.threeIdToOid.delete(rec.object.id);
  }

  private walkMock(
    node: RetainedSlabObjectLike,
    stats: RetainedSceneSyncStats,
    onRenderable?: (rec: SlabBoundNodeRecord) => void,
  ): void {
    if (!node.visible) return;
    if (this.frozenRoots.has(node.id) && this.hasMockSubtree(node)) {
      stats.skippedStaticSubtrees += 1;
      this.markMockSeen(node);
      return;
    }
    stats.visitedNodes += 1;
    if (
      node.isMesh ||
      node.isInstancedMesh ||
      node.isSkinnedMesh ||
      node.isSprite ||
      node.isLine ||
      node.isPoints
    ) {
      const slabs = this.slabs as SceneSlabSet;
      let oid = this.threeIdToOid.get(node.id);
      let rec = oid !== undefined ? this.records.get(oid) : undefined;
      if (!rec) {
        oid = this.nextMockId++;
        const slabSlot = slabs.allocTransformSlot(oid);
        const slabView = slabs.globalTransforms.view(slabSlot);
        slabView.set(node.matrixWorld.elements);
        node.matrixWorld.elements = slabView;
        rec = { objectId: oid, object: node, slabSlot, slabView };
        this.records.set(oid, rec);
        this.threeIdToOid.set(node.id, oid);
      } else if (node.matrixWorld.elements !== rec.slabView) {
        rec.slabView.set(node.matrixWorld.elements);
        node.matrixWorld.elements = rec.slabView;
      }
      slabs.globalTransforms.markDirty(rec.slabSlot);
      onRenderable?.(rec);
      this.seenMock.add(rec.objectId);
    }
    for (const child of node.children) this.walkMock(child, stats, onRenderable);
  }

  sync(
    root: RetainedSlabObjectLike,
    flushTarget: SlabTransformFlushTarget,
    onRenderable?: (rec: SlabBoundNodeRecord) => void,
  ): RetainedSceneSyncStats {
    this.seenMock.clear();
    const stats: RetainedSceneSyncStats = {
      visitedNodes: 0,
      skippedStaticSubtrees: 0,
      registeredRenderables: 0,
      removedRenderables: 0,
      flushedTransforms: 0,
    };
    this.walkMock(root, stats, onRenderable);
    for (const [oid, rec] of Array.from(this.records.entries())) {
      if (!this.seenMock.has(oid)) {
        this.detachMock(rec);
        stats.removedRenderables += 1;
      }
    }
    stats.registeredRenderables = this.records.size;
    stats.flushedTransforms = (this.slabs as SceneSlabSet).flushDirtyGlobals(flushTarget);
    return stats;
  }

  private prestageSubtreeRenderable(
    assets: KernelRetainedAssetBridge<TTex, TGeo, TMat>,
    rec: Record<string, unknown>,
    mats: readonly TMat[],
    tp: ReturnType<typeof classifyGenericRenderTopology>,
    preserveOpaqueAlpha: boolean,
    sceneEnvironmentIntensity: number,
  ): number {
    const rawGeo = rec.geometry as TGeo | undefined;
    let mat0: RetainedRuntimeMaterialEntry<TTex> | undefined;
    let warmed = 0;
    for (const mat of mats) {
      if (!mat) continue;
      const matOpts: EnsureRetainedMaterialOptions<TGeo> = {
        skinned: tp.isSkin,
        topology: tp.topo,
        mirrored: tp.mir,
        preserveOpaqueAlpha,
        geometry: rawGeo,
        sceneEnvironmentIntensity,
      };
      const entry = assets.ensureRuntimeMaterial(mat, matOpts);
      if (!mat0) mat0 = entry;
      if (tp.topo === 'triangle-list' && isTwoPassDoubleSideTransparent(mat)) {
        assets.ensureRuntimeMaterial(mat, { ...matOpts, cullOverride: 'front' });
        assets.ensureRuntimeMaterial(mat, { ...matOpts, cullOverride: 'back' });
      }
      warmed += 1;
    }
    if (tp.isSp) {
      assets.ensureSpriteQuadMesh();
    } else if (!tp.ptsBb && rawGeo) {
      const uvChannel = mat0?.uvChannel ?? 0;
      if (rec.isBatchedMesh === true) {
        const batchedGeo = (rec as { _geometryInfo?: readonly CustomGeometryGroup[] })
          ._geometryInfo;
        assets.ensureRuntimeGeometry(rawGeo, { uvChannel, customGroups: batchedGeo ?? [] });
      } else {
        assets.ensureRuntimeGeometry(rawGeo, {
          skinned: tp.isSkin,
          topology: tp.topo,
          uvChannel,
          lineLoop: rec.isLineLoop === true,
          wireframe: tp.wireframe,
          morphInfluences: rec.morphTargetInfluences as readonly number[] | undefined,
        });
      }
    }
    return warmed;
  }

  warmSubtreeAssets(root: TObj, options?: WarmSubtreeAssetsOptions): number {
    const assets = this.assets;
    if (!assets) return 0;
    const autoUpdate = (root as { readonly matrixWorldAutoUpdate?: boolean }).matrixWorldAutoUpdate;
    if (options?.skipMatrixUpdate !== true && autoUpdate !== false) {
      root.updateMatrixWorld?.(false);
    }
    const prestageGpu = options?.prestageGpuAssets === true;
    const preserveOpaqueAlpha = options?.preserveOpaqueAlpha === true;
    const sceneEnvironmentIntensity = options?.sceneEnvironmentIntensity ?? 1;
    let warmed = 0;
    root.traverse((obj) => {
      const rec = obj as unknown as Record<string, unknown>;
      const rawMat = rec.material as TMat | TMat[] | undefined;
      if ((!rec.isSprite && !rec.geometry) || !rawMat) return;
      const mats = Array.isArray(rawMat) ? rawMat : [rawMat];
      const primaryMat = mats.find((m): m is TMat => Boolean(m));
      if (!primaryMat) return;
      const tp = classifyGenericRenderTopology(
        rec,
        primaryMat as unknown as Record<string, unknown>,
        obj.matrixWorld.elements,
      );
      if (prestageGpu) {
        warmed += this.prestageSubtreeRenderable(
          assets,
          rec,
          mats,
          tp,
          preserveOpaqueAlpha,
          sceneEnvironmentIntensity,
        );
        return;
      }
      const rawGeo = rec.geometry as TGeo | undefined;
      for (const mat of mats) {
        if (mat) {
          assets.warmMaterialShadersOnly(
            mat,
            tp.isSkin,
            tp.topo,
            rawGeo,
            tp.mir,
            preserveOpaqueAlpha,
          );
          warmed += 1;
        }
      }
    });
    return warmed;
  }

  private findCachedSkinSlot(
    skel: object,
    worldSpace: boolean,
    boneCount: number,
    bindMat: ArrayLike<number>,
    bindInv: ArrayLike<number>,
    acc: RetainedSyncAccumulator<TObj, TGeo, TMat, TSortItem>,
  ): CachedFrameSkinSlot | undefined {
    const list = acc.skinSlots.get(skel);
    if (!list) return undefined;
    for (const item of list) {
      if (
        item.worldSpace === worldSpace &&
        item.boneCount === boneCount &&
        (worldSpace ||
          (!matricesDiffer16(item.bindMat, bindMat) && !matricesDiffer16(item.bindInv, bindInv)))
      ) {
        return item;
      }
    }
    return undefined;
  }

  private ensureSkeletonUpdatedForFrame(
    skel: SkeletonNodeLike,
    boneCount: number,
    acc: RetainedSyncAccumulator<TObj, TGeo, TMat, TSortItem>,
  ): void {
    if (acc.seenSkeletons.has(skel)) return;
    if (acc.fuseMatrices) {
      const epoch = this.epoch;
      for (let i = 0; i < boneCount; i++) {
        const bone = skel.bones[i] as TransformPropagatableNodeLike | undefined;
        if (bone && this.transformCache.getVisitedWorldVer(bone, epoch) === 0) {
          this.transformCache.ensureWorldChainSynced(bone, epoch);
        }
      }
    }
    if (this.hooks?.updateSkeleton) {
      const getVer = acc.fuseMatrices
        ? (bone: object) =>
            this.transformCache.getTrackedWorldVer(
              bone as TransformPropagatableNodeLike,
              this.epoch,
            )
        : undefined;
      this.hooks.updateSkeleton(skel, getVer);
    } else {
      skel.update();
    }
    acc.seenSkeletons.add(skel);
  }

  private syncSkeletonJoints(
    skinned: SkinnedNodeLike,
    acc: RetainedSyncAccumulator<TObj, TGeo, TMat, TSortItem>,
  ): { slot: number; worldSpace: boolean } {
    const skel = skinned.skeleton;
    const boneCount = skel?.bones.length ?? 0;
    if (!skel || boneCount <= 0) return { slot: 0, worldSpace: false };
    this.ensureSkeletonUpdatedForFrame(skel, boneCount, acc);
    if (!skel.boneMatrices) return { slot: 0, worldSpace: false };
    const src = this.source as KernelSceneSource;
    const bindMat = skinned.bindMatrix.elements;
    const bindInv = skinned.bindMatrixInverse.elements;
    const worldSpace =
      src.supportsScene4Bgl !== false &&
      skinned.bindMode === 'attached' &&
      skel.boneMatrices.length >= boneCount * 16 &&
      isAffineMat4(skinned.matrixWorld.elements) &&
      isIdentityMat4(bindMat);
    const cached = this.findCachedSkinSlot(skel, worldSpace, boneCount, bindMat, bindInv, acc);
    if (cached) {
      if (skinned.castShadow) this.shadowRev += 1;
      return { slot: cached.slot, worldSpace: cached.worldSpace };
    }
    const slotOffset = acc.skinOffset;
    const base = slotOffset * 16;
    const needed = base + boneCount * 16;
    if (this.frameSkinJoints.length < needed) {
      const grown = new Float32Array(Math.max(needed, this.frameSkinJoints.length * 2));
      grown.set(this.frameSkinJoints.subarray(0, base));
      this.frameSkinJoints = grown;
    }
    if (worldSpace) {
      this.frameSkinJoints.set(skel.boneMatrices.subarray(0, boneCount * 16), base);
    } else {
      writeSkinnedJointMatrices(
        this.frameSkinJoints,
        base,
        bindInv,
        bindMat,
        skel.boneMatrices,
        boneCount,
      );
    }
    acc.skinOffset += boneCount;
    if (!src.supportsScene4Bgl) {
      (src as { setSkinJoints?: (offset: number, data: Float32Array) => void }).setSkinJoints?.(
        slotOffset,
        this.frameSkinJoints.subarray(base, needed),
      );
    }
    const slot = slotOffset + 1;
    const record: CachedFrameSkinSlot = { slot, worldSpace, boneCount, bindMat, bindInv };
    const existingList = acc.skinSlots.get(skel);
    if (existingList) existingList.push(record);
    else acc.skinSlots.set(skel, [record]);
    if (skinned.castShadow) this.shadowRev += 1;
    return { slot, worldSpace };
  }

  private resolveActiveSubmeshMaterial(
    geo: RetainedRuntimeGeometryEntry,
    subIdx: number,
    rawMat: TMat | TMat[],
    mats: readonly TMat[],
    primaryMat: TMat,
  ): TMat | undefined {
    const sub = geo.submeshes[subIdx];
    const drawCount = (geo.indexCount ?? 0) > 0 ? (sub?.indexCount ?? 0) : (sub?.vertexCount ?? 0);
    if (drawCount <= 0) return undefined;
    const subMat = Array.isArray(rawMat) ? mats[sub?.materialIndex ?? 0] : primaryMat;
    return subMat && subMat.visible !== false ? subMat : undefined;
  }

  private collectDesiredDraws(
    geo: RetainedRuntimeGeometryEntry,
    rawMat: TMat | TMat[],
    mats: TMat[],
    primaryMat: TMat,
    mat0: RetainedRuntimeMaterialEntry<TTex>,
    isSkin: boolean,
    topology: KernelPrimitiveTopology,
    mirrored: boolean,
    rawGeo: TGeo | undefined,
    acc: RetainedSyncAccumulator<TObj, TGeo, TMat, TSortItem>,
  ): RetainedDesiredDraw<TMat>[] {
    const assets = this.assets as KernelRetainedAssetBridge<TTex, TGeo, TMat>;
    const isMultiGroup = Array.isArray(rawMat) && geo.submeshes.length > 1;
    const startSub = isMultiGroup ? 1 : 0;
    const submeshCount = isMultiGroup ? geo.submeshes.length : 1;
    const baseOpts: EnsureRetainedMaterialOptions<TGeo> = {
      skinned: isSkin,
      topology,
      mirrored,
      preserveOpaqueAlpha: acc.opts.preserveOpaqueAlpha,
      geometry: rawGeo,
      sceneEnvironmentIntensity: acc.envIntensity,
      localClipping: acc.localClipping,
    };
    const desired: RetainedDesiredDraw<TMat>[] = [];
    for (let subIdx = startSub; subIdx < submeshCount; subIdx++) {
      const subMat = this.resolveActiveSubmeshMaterial(geo, subIdx, rawMat, mats, primaryMat);
      if (!subMat) continue;
      const plane0 = (
        subMat as unknown as {
          clippingPlanes?: readonly {
            normal: { x: number; y: number; z: number };
            constant: number;
          }[];
        }
      ).clippingPlanes?.[0];
      if (plane0 && !acc.clipPlane) {
        acc.clipPlane = [plane0.normal.x, plane0.normal.y, plane0.normal.z, plane0.constant];
      }
      if (topology === 'triangle-list' && isTwoPassDoubleSideTransparent(subMat)) {
        const backMat = assets.ensureRuntimeMaterial(subMat, {
          ...baseOpts,
          cullOverride: 'front',
        });
        const frontMat = assets.ensureRuntimeMaterial(subMat, {
          ...baseOpts,
          cullOverride: 'back',
        });
        if (backMat) {
          desired.push({
            subIdx,
            mat: backMat,
            srcMat: subMat,
            transmissionBack: backMat.hasTransmission || undefined,
          });
        }
        if (frontMat) desired.push({ subIdx, mat: frontMat, srcMat: subMat });
      } else {
        const matEntry =
          subMat === primaryMat ? mat0 : assets.ensureRuntimeMaterial(subMat, baseOpts);
        if (matEntry) desired.push({ subIdx, mat: matEntry, srcMat: subMat });
      }
    }
    return desired;
  }

  private resolveObjectGeometry(
    obj: TObj,
    rec: Record<string, unknown>,
    primaryMat: TMat,
    uvChannel: number,
    tp: ReturnType<typeof classifyGenericRenderTopology>,
    options: RetainedRuntimeSyncOptions<TMat, TSortItem>,
  ): RetainedRuntimeGeometryEntry | undefined {
    const assets = this.assets as KernelRetainedAssetBridge<TTex, TGeo, TMat>;
    const rawGeo = rec.geometry as TGeo;
    if (tp.isSp) return assets.ensureSpriteQuadMesh();
    if (tp.ptsBb) {
      const ptsMat = primaryMat as unknown as { size?: number; sizeAttenuation?: boolean };
      return assets.ensurePointsBillboardMesh(obj, rawGeo, {
        worldMatrix: obj.matrixWorld.elements,
        cameraWorld: options.cameraMatrixWorld,
        cameraProj: options.cameraProjectionMatrix,
        viewportWidth: options.viewportWidth ?? 1,
        viewportHeight: options.viewportHeight ?? 1,
        pixelRatio: options.pixelRatio ?? 1,
        pointSize: ptsMat.size ?? 1,
        sizeAttenuation: ptsMat.sizeAttenuation !== false,
        isOrthographic: options.cameraIsOrthographic === true,
      });
    }
    return assets.ensureRuntimeGeometry(rawGeo, {
      skinned: tp.isSkin,
      topology: tp.topo,
      uvChannel,
      lineLoop: rec.isLineLoop === true,
      wireframe: tp.wireframe,
      morphInfluences: rec.morphTargetInfluences as readonly number[] | undefined,
    });
  }

  private instanceBatchChanged(
    mesh: InstancedNodeLike,
    state: RetainedObjectTrackState<TObj, TGeo, TMat>,
  ): boolean {
    // Attribute versions are local to the attribute. A replacement often starts at zero.
    return (
      state.instCount !== mesh.count ||
      state.instMatrixAttribute !== mesh.instanceMatrix ||
      state.instMatVer !== mesh.instanceMatrix.version ||
      state.instColorAttribute !== (mesh.instanceColor ?? undefined) ||
      state.instColVer !== mesh.instanceColor?.version
    );
  }

  private syncInstancedMeshBatch(
    instMesh: InstancedNodeLike,
    state: RetainedObjectTrackState<TObj, TGeo, TMat>,
    paramZ: number,
    castShadow: boolean,
    parentMatrixDirty: boolean,
    acc: RetainedSyncAccumulator<TObj, TGeo, TMat, TSortItem>,
  ): void {
    if (state.instCount !== undefined && instMesh.count < state.instCount) {
      acc.instRemoved += state.instCount - instMesh.count;
    }
    if (
      !parentMatrixDirty &&
      state.instMatVer !== undefined &&
      (state.instMatrixAttribute !== instMesh.instanceMatrix ||
        state.instMatVer !== instMesh.instanceMatrix.version)
    ) {
      acc.dirtyTransforms += 1;
    }
    state.instCount = instMesh.count;
    state.instMatVer = instMesh.instanceMatrix.version;
    state.instMatrixAttribute = instMesh.instanceMatrix;
    state.instColorAttribute = instMesh.instanceColor ?? undefined;
    state.instColVer = instMesh.instanceColor?.version;
    buildInstancedBatchInputs(
      state.rows,
      instMesh.count,
      instMesh.instanceMatrix.array as Float32Array,
      instMesh.instanceColor?.array as Float32Array | undefined,
      paramZ,
      acc.instancedBatches,
    );
    if (castShadow) this.shadowRev += 1;
  }

  private collectInstancedMorphedDraws(
    obj: TObj,
    instMesh: InstancedNodeLike,
    rawGeo: TGeo,
    primaryMat: TMat,
    mat0: RetainedRuntimeMaterialEntry<TTex>,
    tp: ReturnType<typeof classifyGenericRenderTopology>,
    state: RetainedObjectTrackState<TObj, TGeo, TMat>,
    paramZ: number,
    acc: RetainedSyncAccumulator<TObj, TGeo, TMat, TSortItem>,
  ): RetainedDesiredDraw<TMat>[] {
    if (state.instCount !== undefined) {
      for (const row of state.rows) {
        acc.instancedBatches.push({
          objectId: row.objectId,
          instanceCount: 1,
          paramZ,
          flags: 0,
          matrices: IDENTITY_MAT4_F32,
        });
      }
      state.instCount = undefined;
      state.instMatrixAttribute = undefined;
      state.instColorAttribute = undefined;
      state.instMatVer = undefined;
      state.instColVer = undefined;
    }
    const assets = this.assets as KernelRetainedAssetBridge<TTex, TGeo, TMat>;
    const morphData = instMesh.morphTexture?.image?.data;
    const morphWidth = Math.max(1, instMesh.morphTexture?.image?.width ?? 1);
    const morphPosLen =
      (rawGeo as unknown as { morphAttributes?: { position?: readonly unknown[] } }).morphAttributes
        ?.position?.length ?? 0;
    const targetCount = Math.max(0, Math.min(morphPosLen, morphWidth - 1));
    const parentElems = obj.matrixWorld.elements;
    const instArr = instMesh.instanceMatrix.array;
    const colArr = instMesh.instanceColor?.array;
    const desired: RetainedDesiredDraw<TMat>[] = [];
    for (let i = 0; i < instMesh.count; i++) {
      const weights = new Array<number>(targetCount);
      for (let t = 0; t < targetCount; t++) {
        weights[t] = morphData ? Number(morphData[i * morphWidth + 1 + t] ?? 0) : 0;
      }
      const instGeo = assets.ensureRuntimeGeometry(rawGeo, {
        skinned: false,
        topology: tp.topo,
        uvChannel: mat0.uvChannel,
        morphInfluences: weights,
        morphKey: `inst-${obj.id}-${i}`,
      });
      if (!instGeo) continue;
      const worldMat = new Float32Array(16);
      multiplyMat4AtOffsets(worldMat, 0, parentElems, 0, instArr, i * 16);
      const isMir = tp.topo === 'triangle-list' && determinantMat3(worldMat) < 0;
      const rowMat =
        isMir === tp.mir
          ? mat0
          : (assets.ensureRuntimeMaterial(primaryMat, {
              skinned: false,
              topology: tp.topo,
              mirrored: isMir,
              preserveOpaqueAlpha: acc.opts.preserveOpaqueAlpha,
              geometry: rawGeo,
              sceneEnvironmentIntensity: acc.envIntensity,
              localClipping: acc.localClipping,
            }) ?? mat0);
      const color: Vec3Tuple | undefined = colArr
        ? [
            Number(colArr[i * 3] ?? 1),
            Number(colArr[i * 3 + 1] ?? 1),
            Number(colArr[i * 3 + 2] ?? 1),
          ]
        : undefined;
      desired.push({
        subIdx: 0,
        mat: rowMat,
        srcMat: primaryMat,
        customMat: worldMat,
        color,
        meshId: instGeo.meshId,
        geoKey: instGeo.key,
      });
    }
    return desired;
  }

  private syncBatchedMesh(
    batched: BatchedNodeLike<TGeo> & TObj,
    primaryMat: TMat,
    mat0: RetainedRuntimeMaterialEntry<TTex>,
    state: RetainedObjectTrackState<TObj, TGeo, TMat>,
    acc: RetainedSyncAccumulator<TObj, TGeo, TMat, TSortItem>,
    isStatic: boolean,
  ): void {
    const geo = (this.assets as KernelRetainedAssetBridge<TTex, TGeo, TMat>).ensureRuntimeGeometry(
      batched.geometry,
      {
        uvChannel: mat0.uvChannel,
        customGroups: batched._geometryInfo ?? [],
      },
    );
    if (!geo) return;
    const desired = buildBatchedSubmeshDraws(
      batched._instanceInfo ?? [],
      geo.submeshes.length,
      batched.matrixWorld.elements,
      batched._matricesTexture?.image?.data,
      batched._colorsTexture?.image?.data,
      primaryMat,
      mat0,
    );
    const cast = batched.castShadow === true;
    const recv = batched.receiveShadow !== false;
    const mask = acc.opts.overrideLayerMask ?? (batched.layers.mask >>> 0) & 0xbfff_ffff;
    if (
      reconcileRetainedObjectRows(
        batched,
        state,
        geo,
        batched.geometry,
        desired,
        undefined,
        geo.boundsMin,
        geo.boundsMax,
        {
          isInst: false,
          isSkin: false,
          skinSlot: 0,
          skinWS: false,
          ptsBb: false,
          cast,
          recv,
          paramZ: recv ? 0 : -1,
          mask,
          isStatic,
          frustumCulled: batched.frustumCulled !== false,
          renderOrder: batched.renderOrder,
          groupOrder: acc.groupOrder,
          objectNumericId: batched.id,
          hasTransparentSort: acc.opts.sortObjects !== false,
          cameraWorld: acc.opts.cameraMatrixWorld,
          cameraWorldInverse: acc.opts.cameraMatrixWorldInverse,
          cameraProjection: acc.opts.cameraProjectionMatrix,
        },
        this.source as KernelSceneSource,
        this.transformSlab,
        () => this.nextEntId++,
        acc,
      ).shadowBumped
    ) {
      this.shadowRev += 1;
    }
    state.liveCount = desired.length;
    state.triangleCount = desired.reduce((sum, draw) => {
      const sub = geo.submeshes[draw.subIdx];
      return sum + Math.floor(((sub?.indexCount || sub?.vertexCount) ?? 0) / 3);
    }, 0);
    accumulateRetainedObjectFlags(acc, state);
  }

  private lookupTrackState(id: number): RetainedObjectTrackState<TObj, TGeo, TMat> | undefined {
    return id >= 0 && id < MAX_DENSE_TRACKED_ID ? this.stateById[id] : this.overflowTracked.get(id);
  }

  private evictTrackStateAt(
    state: RetainedObjectTrackState<TObj, TGeo, TMat>,
    liveIndex: number,
  ): void {
    const id = state.obj.id;
    if (id >= 0 && id < MAX_DENSE_TRACKED_ID) this.stateById[id] = undefined;
    else this.overflowTracked.delete(id);
    const lastIdx = this.liveStates.length - 1;
    if (liveIndex < lastIdx) {
      const tail = this.liveStates[lastIdx] as RetainedObjectTrackState<TObj, TGeo, TMat>;
      this.liveStates[liveIndex] = tail;
      tail.liveIdx = liveIndex;
    }
    this.liveStates.pop();
    state.liveIdx = undefined;
  }

  private getStaticTree(
    id: number,
  ): RetainedStaticSubtree<TObj, TGeo, TMat, TFingerprint, TTex> | undefined {
    return id >= 0 && id < MAX_DENSE_TRACKED_ID
      ? this.staticTreeById[id]
      : this.overflowStaticTrees.get(id);
  }

  private setStaticTree(
    id: number,
    tree: RetainedStaticSubtree<TObj, TGeo, TMat, TFingerprint, TTex> | undefined,
  ): void {
    if (id >= 0 && id < MAX_DENSE_TRACKED_ID) {
      this.staticTreeById[id] = tree;
    } else if (tree === undefined) {
      this.overflowStaticTrees.delete(id);
    } else {
      this.overflowStaticTrees.set(id, tree);
    }
  }

  private resolveInstancedBoundsFast(
    instMesh: InstancedNodeLike,
    geo: RetainedRuntimeGeometryEntry,
  ): {
    readonly boundsMin: readonly [number, number, number];
    readonly boundsMax: readonly [number, number, number];
  } {
    const bb = instMesh.boundingBox;
    if (bb && Number.isFinite(bb.min.x) && Number.isFinite(bb.max.x)) {
      return {
        boundsMin: [bb.min.x, bb.min.y, bb.min.z],
        boundsMax: [bb.max.x, bb.max.y, bb.max.z],
      };
    }
    const instBounds = computeInstancedWorldBounds(
      instMesh.instanceMatrix.array,
      instMesh.count,
      geo.boundsMin,
      geo.boundsMax,
    );
    return { boundsMin: instBounds.min, boundsMax: instBounds.max };
  }

  private markExistingTrackStateSeen(
    state: RetainedObjectTrackState<TObj, TGeo, TMat>,
    acc: RetainedSyncAccumulator<TObj, TGeo, TMat, TSortItem>,
  ): void {
    const epoch = this.epoch;
    if (state.lastSeenEpoch !== epoch && state.staticSubtree?.lastReplayedEpoch !== epoch) {
      acc.seenLiveCount += 1;
    }
    state.lastSeenEpoch = epoch;
    if (state.hiddenFrames) state.hiddenFrames = 0;
  }

  private registerStaticCaptureMember(
    state: RetainedObjectTrackState<TObj, TGeo, TMat>,
    mats: readonly (TMat | undefined)[],
    rawGeo: TGeo | undefined,
    tp: { isSkin: boolean; topo: KernelPrimitiveTopology; mir: boolean },
    capture: RetainedStaticSubtree<TObj, TGeo, TMat, TFingerprint, TTex>,
  ): void {
    if (state.staticSubtree && state.staticSubtree !== capture) {
      state.staticSubtree.evicted = true;
    }
    if (state.staticSubtree !== capture) {
      state.staticSubtree = capture;
      capture.members.push(state);
    }
    const assets = this.assets as KernelRetainedAssetBridge<TTex, TGeo, TMat> | undefined;
    for (const mat of mats) {
      if (!mat) continue;
      const usesGeo = Boolean(rawGeo && assets?.hasMaterialCustomAttrBindings(mat));
      const dedupKey = usesGeo && rawGeo ? `${mat.uuid}:${rawGeo.uuid}` : mat.uuid;
      if (capture.seenMaterialKeys.has(dedupKey)) continue;
      capture.seenMaterialKeys.add(dedupKey);
      capture.dynamicMaterials.push({
        mat,
        geo: rawGeo,
        skinned: tp.isSkin,
        topology: tp.topo,
        mirrored: tp.mir,
      });
    }
  }

  private getOrMakeTrackState(
    obj: TObj,
    mats: readonly (TMat | undefined)[],
    rawGeo: TGeo | undefined,
    tp: { isSkin: boolean; topo: KernelPrimitiveTopology; mir: boolean },
    acc: RetainedSyncAccumulator<TObj, TGeo, TMat, TSortItem>,
    capture?: RetainedStaticSubtree<TObj, TGeo, TMat, TFingerprint, TTex>,
  ): RetainedObjectTrackState<TObj, TGeo, TMat> {
    const id = obj.id;
    let state = this.lookupTrackState(id);
    if (!state) {
      state = {
        obj,
        rows: [],
        lastSeenEpoch: this.epoch,
        triangleCount: 0,
        liveCount: 0,
        liveIdx: this.liveStates.length,
      };
      if (id >= 0 && id < MAX_DENSE_TRACKED_ID) this.stateById[id] = state;
      else this.overflowTracked.set(id, state);
      this.liveStates.push(state);
      acc.seenLiveCount += 1;
    } else {
      state.obj = obj;
      this.markExistingTrackStateSeen(state, acc);
    }
    if (capture) {
      this.registerStaticCaptureMember(state, mats, rawGeo, tp, capture);
    } else if (state.staticSubtree) {
      state.staticSubtree.evicted = true;
      state.staticSubtree = undefined;
    }
    return state;
  }

  private resolveCustomWorldMatrix(
    obj: TObj,
    primaryMat: TMat,
    tp: { isSp: boolean; ptsBb: boolean; isSkin: boolean },
    options: RetainedRuntimeSyncOptions<TMat, TSortItem>,
  ): Float32Array | undefined {
    if (tp.isSp) {
      const sprite = obj as unknown as {
        matrixWorld: { elements: ArrayLike<number> };
        center: { x: number; y: number };
      };
      const spriteMat = primaryMat as unknown as { rotation?: number; sizeAttenuation?: boolean };
      return computeSpriteBillboardMatrix(
        sprite.matrixWorld.elements,
        sprite.center.x,
        sprite.center.y,
        spriteMat.rotation ?? 0,
        spriteMat.sizeAttenuation !== false,
        options.cameraMatrixWorld,
        options.cameraIsOrthographic === true,
        this.spriteScratch,
      );
    }
    if (tp.ptsBb || (tp.isSkin && (obj as unknown as SkinnedNodeLike).bindMode === 'detached')) {
      return IDENTITY_MAT4_F32;
    }
    return undefined;
  }

  private resolveMeshBounds(
    geo: RetainedRuntimeGeometryEntry,
    instMesh: InstancedNodeLike | undefined,
    isSkin: boolean,
  ): {
    readonly boundsMin: readonly [number, number, number];
    readonly boundsMax: readonly [number, number, number];
  } {
    if (instMesh) return this.resolveInstancedBoundsFast(instMesh, geo);
    if (isSkin) {
      return { boundsMin: [-1e4, -1e4, -1e4], boundsMax: [1e4, 1e4, 1e4] };
    }
    return { boundsMin: geo.boundsMin, boundsMax: geo.boundsMax };
  }

  private syncStandardMeshObject(
    obj: TObj,
    rec: Record<string, unknown>,
    rawMat: TMat | TMat[],
    mats: TMat[],
    primaryMat: TMat,
    mat0: RetainedRuntimeMaterialEntry<TTex>,
    tp: ReturnType<typeof classifyGenericRenderTopology>,
    rawGeo: TGeo | undefined,
    state: RetainedObjectTrackState<TObj, TGeo, TMat>,
    acc: RetainedSyncAccumulator<TObj, TGeo, TMat, TSortItem>,
    isStatic: boolean,
  ): void {
    const geo = this.resolveObjectGeometry(obj, rec, primaryMat, mat0.uvChannel, tp, acc.opts);
    if (!geo) return;
    const sk = tp.isSkin
      ? this.syncSkeletonJoints(obj as unknown as SkinnedNodeLike, acc)
      : { slot: 0, worldSpace: false };
    state.skinned = sk.slot > 0;
    const customMat = this.resolveCustomWorldMatrix(obj, primaryMat, tp, acc.opts);
    const instMesh = tp.isInst ? (obj as unknown as InstancedNodeLike) : undefined;
    const src = this.source as KernelSceneSource;
    const isMorphedInstanced = this.isMorphedInstancedDraw(instMesh, rawGeo, src.supportsScene4Bgl);
    const recv = obj.receiveShadow !== false;
    const paramZ = tp.isSkin && !sk.worldSpace ? (recv ? 1 : 2) : recv ? 0 : -1;
    const { boundsMin, boundsMax } = this.resolveMeshBounds(geo, instMesh, tp.isSkin);
    const desired =
      isMorphedInstanced && instMesh && rawGeo
        ? this.collectInstancedMorphedDraws(
            obj,
            instMesh,
            rawGeo,
            primaryMat,
            mat0,
            tp,
            state,
            paramZ,
            acc,
          )
        : this.collectDesiredDraws(
            geo,
            rawMat,
            mats,
            primaryMat,
            mat0,
            tp.isSkin,
            tp.topo,
            tp.mir,
            rawGeo,
            acc,
          );
    this.updateObjectDrawCounts(
      state,
      geo.triangleCount,
      desired.length,
      instMesh,
      isMorphedInstanced,
    );
    const cast =
      obj.castShadow === true && tp.topo === 'triangle-list' && !tp.isSp && !tp.wireframe;
    const reconcileFlags = this.buildObjectRowReconcileFlags(
      obj,
      tp,
      sk,
      instMesh,
      isMorphedInstanced,
      cast,
      recv,
      paramZ,
      isStatic,
      acc,
    );
    const reconciled = reconcileRetainedObjectRows(
      obj,
      state,
      geo,
      rawGeo ?? null,
      desired,
      customMat,
      boundsMin,
      boundsMax,
      reconcileFlags,
      src,
      this.transformSlab,
      () => this.nextEntId++,
      acc,
    );
    if (reconciled.shadowBumped) this.shadowRev += 1;
    if (
      instMesh &&
      !isMorphedInstanced &&
      src.supportsScene4Bgl &&
      this.instanceBatchChanged(instMesh, state)
    ) {
      this.syncInstancedMeshBatch(instMesh, state, paramZ, cast, reconciled.anyMatrixDirty, acc);
    }
    this.updateSingleMeshFastTrackCache(
      obj,
      state,
      rec,
      rawMat,
      primaryMat,
      mat0,
      rawGeo,
      geo,
      tp,
      isMorphedInstanced,
      desired.length,
      isStatic,
      src.supportsScene4Bgl,
      acc,
    );
    accumulateRetainedObjectFlags(acc, state);
  }

  private isMorphedInstancedDraw(
    instMesh: InstancedNodeLike | undefined,
    rawGeo: TGeo | undefined,
    supportsScene4Bgl: boolean,
  ): boolean {
    if (!instMesh || !supportsScene4Bgl || !instMesh.morphTexture?.image?.data || !rawGeo) {
      return false;
    }
    const morphPosLen =
      (rawGeo as unknown as { morphAttributes?: { position?: readonly unknown[] } }).morphAttributes
        ?.position?.length ?? 0;
    return morphPosLen > 0;
  }

  private updateObjectDrawCounts(
    state: RetainedObjectTrackState<TObj, TGeo, TMat>,
    baseTriangles: number,
    desiredCount: number,
    instMesh: InstancedNodeLike | undefined,
    isMorphedInstanced: boolean,
  ): void {
    const instMul = instMesh && !isMorphedInstanced ? Math.max(1, instMesh.count) : 1;
    state.triangleCount =
      baseTriangles * (isMorphedInstanced ? Math.max(1, desiredCount) : instMul);
    state.liveCount = desiredCount * instMul;
  }

  private buildObjectRowReconcileFlags(
    obj: TObj,
    tp: ReturnType<typeof classifyGenericRenderTopology>,
    sk: { slot: number; worldSpace: boolean },
    instMesh: InstancedNodeLike | undefined,
    isMorphedInstanced: boolean,
    cast: boolean,
    recv: boolean,
    paramZ: number,
    isStatic: boolean,
    acc: RetainedSyncAccumulator<TObj, TGeo, TMat, TSortItem>,
  ) {
    const mask = acc.opts.overrideLayerMask ?? (obj.layers.mask >>> 0) & 0xbfff_ffff;
    return {
      isInst: tp.isInst && !isMorphedInstanced,
      isSkin: tp.isSkin,
      skinSlot: sk.slot,
      skinWS: sk.worldSpace,
      ptsBb: tp.ptsBb,
      cast,
      recv,
      paramZ,
      mask,
      isStatic,
      frustumCulled: obj.frustumCulled !== false && !isMorphedInstanced,
      renderOrder: obj.renderOrder,
      groupOrder: acc.groupOrder,
      objectNumericId: obj.id,
      hasTransparentSort: acc.opts.sortObjects !== false,
      cameraWorld: acc.opts.cameraMatrixWorld,
      cameraWorldInverse: acc.opts.cameraMatrixWorldInverse,
      cameraProjection: acc.opts.cameraProjectionMatrix,
      instancedFallback:
        instMesh && !isMorphedInstanced
          ? {
              count: instMesh.count,
              matrices: instMesh.instanceMatrix.array,
              colors: instMesh.instanceColor?.array,
            }
          : undefined,
    };
  }

  private resolveSingleMeshFastKind(
    obj: TObj,
    rec: Record<string, unknown>,
    rawMat: TMat | TMat[],
    tp: ReturnType<typeof classifyGenericRenderTopology>,
    isMorphedInstanced: boolean,
    isStatic: boolean,
    supportsScene4Bgl: boolean,
    acc: RetainedSyncAccumulator<TObj, TGeo, TMat, TSortItem>,
  ): 0 | 1 | 2 | undefined {
    if (isStatic || !supportsScene4Bgl || Array.isArray(rawMat)) return undefined;
    if (acc.opts.overrideMaterial != null || acc.localClipping !== undefined) return undefined;
    if (
      rec.isMesh !== true ||
      rec.isBatchedMesh === true ||
      tp.isSp ||
      tp.ptsBb ||
      tp.wireframe ||
      tp.topo !== 'triangle-list'
    ) {
      return undefined;
    }
    if (!tp.isInst && !tp.isSkin) return 0;
    if (tp.isInst && !tp.isSkin && !isMorphedInstanced) return 1;
    if (tp.isSkin && !tp.isInst && (obj as unknown as SkinnedNodeLike).bindMode !== 'detached') {
      return 2;
    }
    return undefined;
  }

  private updateSingleMeshFastTrackCache(
    obj: TObj,
    state: RetainedObjectTrackState<TObj, TGeo, TMat>,
    rec: Record<string, unknown>,
    rawMat: TMat | TMat[],
    primaryMat: TMat,
    mat0: RetainedRuntimeMaterialEntry<TTex>,
    rawGeo: TGeo | undefined,
    geo: RetainedRuntimeGeometryEntry,
    tp: ReturnType<typeof classifyGenericRenderTopology>,
    isMorphedInstanced: boolean,
    desiredCount: number,
    isStatic: boolean,
    supportsScene4Bgl: boolean,
    acc: RetainedSyncAccumulator<TObj, TGeo, TMat, TSortItem>,
  ): void {
    const fastKind =
      rawGeo && desiredCount === 1 && state.rows.length === 1
        ? this.resolveSingleMeshFastKind(
            obj,
            rec,
            rawMat,
            tp,
            isMorphedInstanced,
            isStatic,
            supportsScene4Bgl,
            acc,
          )
        : undefined;
    if (rawGeo && fastKind !== undefined) {
      state.fastGeo = rawGeo;
      state.fastRtGeo = geo;
      state.fastMat = primaryMat;
      state.fastRtMat = mat0;
      state.fastMirrored = tp.mir;
      state.fastPreserveOpaqueAlpha = acc.opts.preserveOpaqueAlpha === true;
      state.fastUvChannel = mat0.uvChannel;
      state.fastKind = fastKind;
      state.fastCast = obj.castShadow === true;
      state.fastRecv = obj.receiveShadow !== false;
      state.fastFrustum = obj.frustumCulled !== false;
      state.fastMask = acc.opts.overrideLayerMask ?? (obj.layers.mask >>> 0) & 0xbfff_ffff;
      state.lastSyncedWorldVer = acc.fuseMatrices
        ? this.transformCache.getTrackedWorldVer(
            obj as unknown as TransformPropagatableNodeLike,
            this.epoch,
          )
        : 0;
      return;
    }
    state.fastGeo = undefined;
    state.fastMat = undefined;
    state.fastKind = undefined;
  }

  private hasSingleFastRowDrawStateChanged(
    row: NonNullable<RetainedObjectTrackState<TObj, TGeo, TMat>['rows'][0]>,
    geo: RetainedRuntimeGeometryEntry,
    matEntry: RetainedRuntimeMaterialEntry<TTex>,
    flags: number,
    queue: number,
    mask: number,
    skinSlot: number,
    bMin: readonly [number, number, number],
    bMax: readonly [number, number, number],
  ): boolean {
    const checkQ = !matEntry.transparent || queue >= 3900 || row.queue >= 3900 || row.queue < 3000;
    if (
      row.meshId !== geo.meshId ||
      row.submeshIndex !== 0 ||
      row.materialId !== matEntry.materialId ||
      row.objFlags !== flags ||
      (checkQ && row.queue !== queue) ||
      row.layerMask !== mask ||
      row.skinSlot !== skinSlot
    ) {
      return true;
    }
    return (
      row.boundsMin[0] !== bMin[0] ||
      row.boundsMin[1] !== bMin[1] ||
      row.boundsMin[2] !== bMin[2] ||
      row.boundsMax[0] !== bMax[0] ||
      row.boundsMax[1] !== bMax[1] ||
      row.boundsMax[2] !== bMax[2]
    );
  }

  private finalizeSingleFastMeshTrackState(
    obj: TObj,
    row: NonNullable<RetainedObjectTrackState<TObj, TGeo, TMat>['rows'][0]>,
    state: RetainedObjectTrackState<TObj, TGeo, TMat>,
    rawGeo: TGeo,
    geo: RetainedRuntimeGeometryEntry,
    rawMat: TMat,
    matEntry: RetainedRuntimeMaterialEntry<TTex>,
    keepCustomShadowQueue: boolean,
    liveMul: number,
    isSkinnedActive: boolean,
    acc: RetainedSyncAccumulator<TObj, TGeo, TMat, TSortItem>,
  ): void {
    if (state.lastSeenEpoch !== this.epoch) {
      state.lastSeenEpoch = this.epoch;
      if (state.hiddenFrames) state.hiddenFrames = 0;
      acc.seenLiveCount += 1;
    }
    state.groupOrder = acc.groupOrder;
    state.fastCast = obj.castShadow === true;
    state.fastRecv = obj.receiveShadow !== false;
    state.fastFrustum = obj.frustumCulled !== false;
    state.fastMask = acc.opts.overrideLayerMask ?? (obj.layers.mask >>> 0) & 0xbfff_ffff;
    state.rawGeo = rawGeo;
    if (!state.rowSrcMats) state.rowSrcMats = [rawMat];
    else {
      state.rowSrcMats.length = 1;
      state.rowSrcMats[0] = rawMat;
    }
    state.skinned = isSkinnedActive;
    state.triangleCount = geo.triangleCount * liveMul;
    state.liveCount = liveMul;
    state.transparent = false;
    state.unfoggedOpaque = false;
    state.customBlend = false;
    state.alphaReducing = false;
    state.hasTransmission = false;
    state.hasRoughTransmission = false;
    state.stencilRef = undefined;
    state.hasSpecialFlags = isSkinnedActive;
    recordRetainedMaterialFlags(state, matEntry);
    if (matEntry.transparent && !keepCustomShadowQueue) {
      acc.transItems.push({
        row,
        obj,
        geo: rawGeo,
        mat: rawMat,
        z: projectRetainedClipZ(
          obj.matrixWorld.elements,
          rawGeo,
          acc.opts.cameraMatrixWorldInverse,
          acc.opts.cameraProjectionMatrix,
          acc.opts.cameraMatrixWorld,
        ),
        groupOrder: acc.groupOrder,
        passOrder: 0,
      });
    }
    accumulateRetainedObjectFlags(acc, state);
  }

  private resolveSingleFastRowQueue(
    rowQueue: number,
    matEntry: RetainedRuntimeMaterialEntry<TTex>,
    keepCustomShadowQueue: boolean,
  ): number {
    if (!matEntry.transparent || keepCustomShadowQueue) return matEntry.queue;
    return rowQueue >= 3000 && rowQueue < 3900 ? rowQueue : 3000;
  }

  private syncSingleFastRowTransformAndState(
    obj: TObj,
    row: NonNullable<RetainedObjectTrackState<TObj, TGeo, TMat>['rows'][0]>,
    geo: RetainedRuntimeGeometryEntry,
    matEntry: RetainedRuntimeMaterialEntry<TTex>,
    matrixDirty: boolean,
    isSkin: boolean,
    skinSlot: number,
    paramZ: number,
    boundsMin: readonly [number, number, number],
    boundsMax: readonly [number, number, number],
    acc: RetainedSyncAccumulator<TObj, TGeo, TMat, TSortItem>,
  ): boolean {
    const cast = obj.castShadow === true;
    const recv = obj.receiveShadow !== false;
    const mask = acc.opts.overrideLayerMask ?? (obj.layers.mask >>> 0) & 0xbfff_ffff;
    const keepCustomShadowQueue = cast && matEntry.queue >= 3900;
    let shadowBumped = false;
    if (matrixDirty) {
      row.prevMat.set(obj.matrixWorld.elements);
      acc.dirtyTransforms += 1;
      if (cast) shadowBumped = true;
    }
    if (!row.slabSlot || obj.matrixWorld.elements !== row.slabSlot.view) {
      bindRetainedRowTransformSlab(
        obj.matrixWorld,
        row,
        undefined,
        false,
        false,
        this.transformSlab,
        acc.staticIds,
        acc.staticMats,
      );
    }
    const flags = computeRetainedRowFlags(
      cast,
      recv,
      obj.frustumCulled !== false,
      false,
      matEntry.transparent,
      matEntry.masked,
      keepCustomShadowQueue,
      matEntry.hasTransmission,
    );
    const queue = this.resolveSingleFastRowQueue(row.queue, matEntry, keepCustomShadowQueue);
    const changed = this.hasSingleFastRowDrawStateChanged(
      row,
      geo,
      matEntry,
      flags,
      queue,
      mask,
      skinSlot,
      boundsMin,
      boundsMax,
    );
    row.isTransmission = matEntry.hasTransmission;
    row.transmissionBack = false;
    if (changed) {
      row.meshId = geo.meshId;
      row.submeshIndex = 0;
      row.materialId = matEntry.materialId;
      row.objFlags = flags;
      row.queue = queue;
      row.layerMask = mask;
      row.skinSlot = skinSlot;
      row.boundsMin = boundsMin;
      row.boundsMax = boundsMax;
      const upsert = createRetainedObjectUpsert(row, obj.renderOrder);
      acc.upserts.push(upsert);
      acc.upsertByOid.set(row.objectId, upsert);
      if (cast) shadowBumped = true;
    }
    if (changed || row.paramZ !== paramZ) {
      row.paramZ = paramZ;
      acc.paramGroups.push({
        rows: [
          {
            objectId: row.objectId,
            skinSlot: skinSlot || (matEntry.transparent && !isSkin ? row.objectId : 0),
          },
        ],
        colors: undefined,
        objectParamZ: paramZ,
      });
    }
    if (shadowBumped) this.shadowRev += 1;
    return keepCustomShadowQueue;
  }

  private trySkipOffFrustumFastSkinnedMesh(
    obj: TObj,
    state: RetainedObjectTrackState<TObj, TGeo, TMat>,
    row: NonNullable<RetainedObjectTrackState<TObj, TGeo, TMat>['rows'][0]>,
    rawGeo: TGeo,
    matrixDirty: boolean,
    acc: RetainedSyncAccumulator<TObj, TGeo, TMat, TSortItem>,
  ): boolean {
    const canCullWithoutShadowDrift =
      !obj.castShadow || !acc.opts.shadowMapEnabled || acc.opts.shadowMapAutoUpdate === false;
    if (
      !acc.frustumActive ||
      obj.frustumCulled === false ||
      !canCullWithoutShadowDrift ||
      row.skinSlot <= 0 ||
      !isObjectWorldSphereOutsideFrustum(obj, rawGeo, obj.matrixWorld.elements, this.frustumPlanes)
    ) {
      return false;
    }
    if (matrixDirty) {
      row.prevMat.set(obj.matrixWorld.elements);
      acc.dirtyTransforms += 1;
    }
    if (!row.slabSlot || obj.matrixWorld.elements !== row.slabSlot.view) {
      bindRetainedRowTransformSlab(
        obj.matrixWorld,
        row,
        undefined,
        false,
        false,
        this.transformSlab,
        acc.staticIds,
        acc.staticMats,
      );
    }
    if (state.lastSeenEpoch !== this.epoch) {
      state.lastSeenEpoch = this.epoch;
      if (state.hiddenFrames) state.hiddenFrames = 0;
      acc.seenLiveCount += 1;
    }
    accumulateRetainedObjectFlags(acc, state);
    return true;
  }

  private reconcileSingleFastMeshByKind(
    obj: TObj,
    state: RetainedObjectTrackState<TObj, TGeo, TMat>,
    row: NonNullable<RetainedObjectTrackState<TObj, TGeo, TMat>['rows'][0]>,
    fastKind: 0 | 1 | 2,
    rawGeo: TGeo,
    geo: RetainedRuntimeGeometryEntry,
    rawMat: TMat,
    matEntry: RetainedRuntimeMaterialEntry<TTex>,
    matrixDirty: boolean,
    acc: RetainedSyncAccumulator<TObj, TGeo, TMat, TSortItem>,
  ): void {
    const recv = obj.receiveShadow !== false;
    let isSkin = false;
    let skinSlot = 0;
    let paramZ = recv ? 0 : -1;
    let liveMul = 1;
    let boundsMin: readonly [number, number, number] = geo.boundsMin;
    let boundsMax: readonly [number, number, number] = geo.boundsMax;
    let instMesh: InstancedNodeLike | undefined;
    let needInstSync = false;
    if (fastKind === 1) {
      instMesh = obj as unknown as InstancedNodeLike;
      liveMul = Math.max(1, instMesh.count);
      const instDirty = this.instanceBatchChanged(instMesh, state);
      if (instDirty) {
        const resolvedBounds = this.resolveInstancedBoundsFast(instMesh, geo);
        boundsMin = resolvedBounds.boundsMin;
        boundsMax = resolvedBounds.boundsMax;
      } else {
        boundsMin = row.boundsMin;
        boundsMax = row.boundsMax;
      }
      needInstSync = instDirty || row.paramZ !== paramZ;
    } else if (fastKind === 2) {
      if (this.trySkipOffFrustumFastSkinnedMesh(obj, state, row, rawGeo, matrixDirty, acc)) {
        return;
      }
      isSkin = true;
      const sk = this.syncSkeletonJoints(obj as unknown as SkinnedNodeLike, acc);
      skinSlot = sk.slot;
      paramZ = !sk.worldSpace ? (recv ? 1 : 2) : recv ? 0 : -1;
      boundsMin = SKINNED_FAST_BOUNDS_MIN;
      boundsMax = SKINNED_FAST_BOUNDS_MAX;
    }
    const keepCustomShadowQueue = this.syncSingleFastRowTransformAndState(
      obj,
      row,
      geo,
      matEntry,
      matrixDirty,
      isSkin,
      skinSlot,
      paramZ,
      boundsMin,
      boundsMax,
      acc,
    );
    if (needInstSync && instMesh) {
      this.syncInstancedMeshBatch(
        instMesh,
        state,
        paramZ,
        obj.castShadow === true,
        matrixDirty,
        acc,
      );
    }
    this.finalizeSingleFastMeshTrackState(
      obj,
      row,
      state,
      rawGeo,
      geo,
      rawMat,
      matEntry,
      keepCustomShadowQueue,
      liveMul,
      skinSlot > 0,
      acc,
    );
  }

  private isFastKindRuntimeValid(obj: TObj, fastKind: 0 | 1 | 2): boolean {
    if (fastKind === 1) {
      const instMesh = obj as unknown as InstancedNodeLike;
      return instMesh.count > 0 && !instMesh.morphTexture?.image?.data;
    }
    if (fastKind === 2) {
      return (obj as unknown as SkinnedNodeLike).bindMode !== 'detached';
    }
    return true;
  }

  private tryHitSteadyRigidSingleRow(
    obj: TObj,
    state: RetainedObjectTrackState<TObj, TGeo, TMat>,
    row: NonNullable<RetainedObjectTrackState<TObj, TGeo, TMat>['rows'][0]>,
    rawGeo: TGeo,
    geoEntry: RetainedRuntimeGeometryEntry,
    rawMat: TMat,
    matEntry: RetainedRuntimeMaterialEntry<TTex>,
    acc: RetainedSyncAccumulator<TObj, TGeo, TMat, TSortItem>,
  ): boolean {
    const mask = acc.opts.overrideLayerMask ?? (obj.layers.mask >>> 0) & 0xbfff_ffff;
    if (
      row.slabSlot === undefined ||
      obj.matrixWorld.elements !== row.slabSlot.view ||
      row.meshId !== geoEntry.meshId ||
      row.materialId !== matEntry.materialId ||
      row.boundsMin !== geoEntry.boundsMin ||
      row.boundsMax !== geoEntry.boundsMax ||
      state.fastMask !== mask ||
      state.fastCast !== (obj.castShadow === true) ||
      state.fastRecv !== (obj.receiveShadow !== false) ||
      state.fastFrustum !== (obj.frustumCulled !== false)
    ) {
      return false;
    }
    if (state.lastSeenEpoch !== this.epoch) {
      state.lastSeenEpoch = this.epoch;
      if (state.hiddenFrames) state.hiddenFrames = 0;
      acc.seenLiveCount += 1;
    }
    state.groupOrder = acc.groupOrder;
    if (!state.hasSpecialFlags) {
      acc.triTotal += state.triangleCount;
      acc.objTotal += state.liveCount;
      return true;
    }
    if (matEntry.transparent && !(state.fastCast && matEntry.queue >= 3900)) {
      acc.transItems.push({
        row,
        obj,
        geo: rawGeo,
        mat: rawMat,
        z: projectRetainedClipZ(
          obj.matrixWorld.elements,
          rawGeo,
          acc.opts.cameraMatrixWorldInverse,
          acc.opts.cameraProjectionMatrix,
          acc.opts.cameraMatrixWorld,
        ),
        groupOrder: acc.groupOrder,
        passOrder: 0,
      });
    }
    accumulateRetainedObjectFlags(acc, state);
    return true;
  }

  private hasIneligibleSingleMeshOverrides(rec: Record<string, unknown>, rawMat: TMat): boolean {
    const morph = rec.morphTargetInfluences as readonly number[] | undefined;
    if (morph !== undefined && morph.length > 0) return true;
    const matRec = rawMat as unknown as Record<string, unknown>;
    const clipPlanes = matRec.clippingPlanes as readonly unknown[] | null | undefined;
    if (matRec.wireframe === true || (clipPlanes != null && clipPlanes.length > 0)) {
      return true;
    }
    return rawMat.side === 2 && isTwoPassDoubleSideTransparent(rawMat);
  }

  private isFastSingleMeshInputEligible(
    rawGeo: TGeo | undefined,
    rawMat: TMat,
    acc: RetainedSyncAccumulator<TObj, TGeo, TMat, TSortItem>,
  ): rawGeo is TGeo {
    return (
      !acc.hasOverrideMat &&
      acc.localClipping === undefined &&
      rawGeo !== undefined &&
      rawGeo.drawRange.count > 0 &&
      rawMat.visible !== false
    );
  }

  private matchFastSingleMeshState(
    obj: TObj,
    rec: Record<string, unknown>,
    rawMat: TMat,
    acc: RetainedSyncAccumulator<TObj, TGeo, TMat, TSortItem>,
  ): RetainedObjectTrackState<TObj, TGeo, TMat> | undefined {
    const rawGeo = rec.geometry as TGeo | undefined;
    if (!this.isFastSingleMeshInputEligible(rawGeo, rawMat, acc)) {
      return undefined;
    }
    const id = obj.id;
    const state =
      id >= 0 && id < MAX_DENSE_TRACKED_ID ? this.stateById[id] : this.overflowTracked.get(id);
    if (
      !state ||
      state.fastGeo !== rawGeo ||
      state.fastMat !== rawMat ||
      state.rows.length !== 1 ||
      acc.preserveOpaque !== state.fastPreserveOpaqueAlpha
    ) {
      return undefined;
    }
    const morph = rec.morphTargetInfluences as readonly number[] | undefined;
    const matRec = rawMat as unknown as Record<string, unknown>;
    if (
      (morph !== undefined && morph.length > 0) ||
      matRec.wireframe === true ||
      matRec.clippingPlanes != null ||
      rawMat.side === 2
    ) {
      if (this.hasIneligibleSingleMeshOverrides(rec, rawMat)) return undefined;
    }
    const fastKind = state.fastKind as 0 | 1 | 2;
    if (fastKind !== 0 && !this.isFastKindRuntimeValid(obj, fastKind)) return undefined;
    return state;
  }

  private areFastMeshAssetsValid(
    state: RetainedObjectTrackState<TObj, TGeo, TMat>,
    rawGeo: TGeo,
    rawMat: TMat,
    fastMat: RetainedRuntimeMaterialEntry<TTex>,
    fastGeo: RetainedRuntimeGeometryEntry,
    fastKind: 0 | 1 | 2,
    acc: RetainedSyncAccumulator<TObj, TGeo, TMat, TSortItem>,
  ): boolean {
    const assets = this.assets as KernelRetainedAssetBridge<TTex, TGeo, TMat>;
    const assetEpoch = assets.epoch;
    const matOk =
      !fastMat.disposed &&
      fastMat.lastCheckedFrame === assetEpoch &&
      fastMat.version === rawMat.version &&
      fastMat.lastEnvIntensity === acc.envIntensity &&
      !fastMat.needsPerMeshCheck
        ? true
        : assets.revalidateRuntimeMaterial(
            rawMat,
            fastMat,
            rawGeo,
            acc.envIntensity,
            acc.preserveOpaque,
          ) !== undefined;
    if (!matOk || fastMat.uvChannel !== state.fastUvChannel) return false;
    if (fastKind !== 2 && !fastGeo.disposed && fastGeo.lastCheckedFrame === assetEpoch) {
      return true;
    }
    return assets.revalidateRuntimeGeometry(rawGeo, fastGeo, fastKind === 2) !== undefined;
  }

  private trySyncSingleMaterialMeshFast(
    obj: TObj,
    rec: Record<string, unknown>,
    rawMat: TMat,
    worldVer: number,
    acc: RetainedSyncAccumulator<TObj, TGeo, TMat, TSortItem>,
  ): boolean {
    const state = this.matchFastSingleMeshState(obj, rec, rawMat, acc);
    if (!state) return false;
    const rawGeo = state.fastGeo as TGeo;
    const fastKind = state.fastKind as 0 | 1 | 2;
    const row = state.rows[0] as NonNullable<(typeof state.rows)[0]>;
    const elements = obj.matrixWorld.elements;
    const slot = row.slabSlot;
    worldVer = this.transformCache.getTrackedWorldVer(
      obj as unknown as TransformPropagatableNodeLike,
      this.epoch,
      worldVer,
    );
    let matrixDirty = false;
    if (!(acc.fuseMatrices && worldVer !== 0 && state.lastSyncedWorldVer === worldVer)) {
      matrixDirty =
        slot !== undefined && elements === slot.view
          ? matricesDifferSlotF64(row.prevMatF64, slot.viewF64, row.prevMat, slot.view)
          : matricesDiffer16(row.prevMat, elements);
      if (matrixDirty && determinantMat3(elements) < 0 !== state.fastMirrored) {
        return false;
      }
    }
    const assetEpoch = (this.assets as KernelRetainedAssetBridge<TTex, TGeo, TMat>).epoch;
    const fastMat = state.fastRtMat as RetainedRuntimeMaterialEntry<TTex>;
    const fastGeo = state.fastRtGeo as RetainedRuntimeGeometryEntry;
    const bothEpochHit =
      fastKind !== 2 &&
      fastMat.lastCheckedFrame === assetEpoch &&
      fastGeo.lastCheckedFrame === assetEpoch &&
      !fastMat.needsPerMeshCheck &&
      fastMat.version === rawMat.version &&
      fastMat.lastEnvIntensity === acc.envIntensity;
    if (
      (!bothEpochHit &&
        !this.areFastMeshAssetsValid(state, rawGeo, rawMat, fastMat, fastGeo, fastKind, acc)) ||
      fastGeo.triangleCount <= 0
    ) {
      return false;
    }
    state.lastSyncedWorldVer = worldVer;
    if (
      fastKind === 0 &&
      !matrixDirty &&
      this.tryHitSteadyRigidSingleRow(obj, state, row, rawGeo, fastGeo, rawMat, fastMat, acc)
    ) {
      return true;
    }
    this.reconcileSingleFastMeshByKind(
      obj,
      state,
      row,
      fastKind,
      rawGeo,
      fastGeo,
      rawMat,
      fastMat,
      matrixDirty,
      acc,
    );
    return true;
  }

  private evictZeroCountInstancedRows(
    objId: number,
    acc: RetainedSyncAccumulator<TObj, TGeo, TMat, TSortItem>,
  ): void {
    const prev = this.lookupTrackState(objId);
    if (!prev) return;
    this.markExistingTrackStateSeen(prev, acc);
    prev.fastGeo = undefined;
    prev.fastMat = undefined;
    prev.fastKind = undefined;
    if (!prev.rows.length) return;
    trimRetainedObjectRows(
      prev.rows,
      prev.obj.matrixWorld,
      0,
      this.transformSlab,
      this.source,
      acc.removed,
    );
    prev.liveCount = 0;
    prev.triangleCount = 0;
    prev.instCount = undefined;
    this.shadowRev += 1;
  }

  private syncRenderable(
    obj: TObj,
    acc: RetainedSyncAccumulator<TObj, TGeo, TMat, TSortItem>,
    capture?: RetainedStaticSubtree<TObj, TGeo, TMat, TFingerprint, TTex>,
    worldVer = 0,
  ): void {
    const rec = obj as unknown as Record<string, unknown>;
    const rawMat = (acc.opts.overrideMaterial ?? rec.material) as TMat | TMat[] | undefined;
    if ((!rec.isSprite && !rec.geometry) || !rawMat) return;
    if (
      (rec.isInstancedMesh === true && (obj as unknown as InstancedNodeLike).count <= 0) ||
      (!rec.isSprite &&
        (rec.geometry as TGeo | undefined)?.drawRange.count !== undefined &&
        (rec.geometry as TGeo).drawRange.count <= 0)
    ) {
      this.evictZeroCountInstancedRows(obj.id, acc);
      return;
    }
    if (
      capture === undefined &&
      !Array.isArray(rawMat) &&
      this.trySyncSingleMaterialMeshFast(obj, rec, rawMat, worldVer, acc)
    ) {
      return;
    }
    const mats: TMat[] = Array.isArray(rawMat) ? rawMat : [rawMat];
    const primaryMat = mats[0];
    if (!primaryMat || (!Array.isArray(rawMat) && primaryMat.visible === false)) return;
    const tp = classifyGenericRenderTopology(
      rec,
      primaryMat as unknown as Record<string, unknown>,
      obj.matrixWorld.elements,
    );
    const rawGeo = rec.geometry as TGeo | undefined;
    const mat0 = (this.assets as KernelRetainedAssetBridge<TTex, TGeo, TMat>).ensureRuntimeMaterial(
      primaryMat,
      {
        skinned: tp.isSkin,
        topology: tp.topo,
        mirrored: tp.mir,
        preserveOpaqueAlpha: acc.opts.preserveOpaqueAlpha,
        geometry: rawGeo,
        sceneEnvironmentIntensity: acc.envIntensity,
        localClipping: acc.localClipping,
      },
    );
    if (!mat0) return;
    const state = this.getOrMakeTrackState(obj, mats, rawGeo, tp, acc, capture);
    if (rec.isBatchedMesh === true) {
      this.syncBatchedMesh(
        obj as unknown as BatchedNodeLike<TGeo> & TObj,
        primaryMat,
        mat0,
        state,
        acc,
        capture !== undefined,
      );
      return;
    }

    this.syncStandardMeshObject(
      obj,
      rec,
      rawMat,
      mats,
      primaryMat,
      mat0,
      tp,
      rawGeo,
      state,
      acc,
      capture !== undefined,
    );
  }

  private captureClippingGroupState(
    obj: TObj,
    acc: RetainedSyncAccumulator<TObj, TGeo, TMat, TSortItem>,
  ): LocalClippingSpec | undefined {
    const cg = obj as unknown as {
      isClippingGroup?: boolean;
      enabled?: boolean;
      clipIntersection?: boolean;
      clipShadows?: boolean;
      clippingPlanes?: readonly { normal: { x: number; y: number; z: number }; constant: number }[];
    };
    if (cg.isClippingGroup !== true || cg.enabled === false || !cg.clippingPlanes?.length) {
      return undefined;
    }
    if (!acc.clipPlane) {
      const p0 = cg.clippingPlanes[0];
      if (p0) acc.clipPlane = [p0.normal.x, p0.normal.y, p0.normal.z, p0.constant];
      const p1 = cg.clippingPlanes[1];
      if (p1) acc.clipPlane1 = [p1.normal.x, p1.normal.y, p1.normal.z, p1.constant];
      acc.clipIntersection = cg.clipIntersection === true;
      return undefined;
    }
    return {
      planes: cg.clippingPlanes.map(
        (p) => [p.normal.x, p.normal.y, p.normal.z, p.constant] as const,
      ),
      intersection: cg.clipIntersection === true,
      clipShadows: cg.clipShadows === true,
    };
  }

  private dispatchWalkNodePayload(
    obj: TObj,
    rec: Record<string, unknown>,
    acc: RetainedSyncAccumulator<TObj, TGeo, TMat, TSortItem>,
    capture?: RetainedStaticSubtree<TObj, TGeo, TMat, TFingerprint, TTex>,
  ): void {
    const isStandardMesh = rec.isMesh === true;
    if (!isStandardMesh && this.hooks?.classifyLight(obj)) {
      if (capture) capture.dynamicLights.push(obj);
      return;
    }
    if (
      !isStandardMesh &&
      !rec.isInstancedMesh &&
      !rec.isSkinnedMesh &&
      !rec.isBatchedMesh &&
      !rec.isSprite &&
      !rec.isLine &&
      !rec.isPoints
    ) {
      return;
    }
    if (
      capture &&
      (rec.isSkinnedMesh === true ||
        (Object.hasOwn(rec, 'morphTargetInfluences') && Array.isArray(rec.morphTargetInfluences)))
    ) {
      capture.dynamicObjects.push(obj);
      this.syncRenderable(obj, acc, undefined);
      return;
    }
    this.syncRenderable(obj, acc, capture);
  }

  private walkBody(
    obj: TObj,
    acc: RetainedSyncAccumulator<TObj, TGeo, TMat, TSortItem>,
    capture?: RetainedStaticSubtree<TObj, TGeo, TMat, TFingerprint, TTex>,
  ): void {
    const rec = obj as unknown as Record<string, unknown>;
    const nodeType = rec.type;
    const prevGroupOrder = acc.groupOrder;
    if (
      nodeType === 'Group' ||
      (nodeType !== 'Mesh' && nodeType !== 'Scene' && rec.isGroup === true)
    ) {
      acc.groupOrder = obj.renderOrder || 0;
    }
    const prevLocalClip = acc.localClipping;
    if (nodeType !== 'Mesh' && nodeType !== 'Scene' && rec.isClippingGroup === true) {
      const nestedClip = this.captureClippingGroupState(obj, acc);
      if (nestedClip) acc.localClipping = nestedClip;
    }
    if (nodeType !== 'Group' && nodeType !== 'Scene') {
      this.dispatchWalkNodePayload(obj, rec, acc, capture);
    }
    const children = obj.children;
    for (let i = 0; i < children.length; i++) {
      this.walkNode(children[i] as TObj, acc, capture);
    }
    acc.localClipping = prevLocalClip;
    acc.groupOrder = prevGroupOrder;
  }

  private partitionCapturedStaticMaterials(
    assets: KernelRetainedAssetBridge<TTex, TGeo, TMat>,
    subtree: RetainedStaticSubtree<TObj, TGeo, TMat, TFingerprint, TTex>,
  ): void {
    const texSet = new Set<TTex>();
    if (subtree.dynamicMaterials.length > 0) {
      let writeIdx = 0;
      const uniformByMat = new Map<TMat, Set<RetainedRuntimeMaterialEntry<TTex>>>();
      for (const item of subtree.dynamicMaterials) {
        const cls = assets.classifyStaticSubtreeMaterial(item.mat, item.geo);
        if (cls.tier === 1) {
          subtree.exemptedMaterials.push(item.mat);
        } else if (cls.tier === 2) {
          let entrySet = uniformByMat.get(item.mat);
          if (!entrySet) {
            entrySet = new Set();
            uniformByMat.set(item.mat, entrySet);
          }
          for (const entry of cls.entries) entrySet.add(entry);
        } else {
          subtree.dynamicMaterials[writeIdx++] = item;
        }
      }
      subtree.dynamicMaterials.length = writeIdx;
      for (const [mat, entrySet] of uniformByMat) {
        const entries = Array.from(entrySet);
        const attrRefs: RetainedStaticUniformMaterialGroup<TMat, TTex>['attrRefs'][number][] = [];
        const seenAttrs = new Set<object>();
        for (const entry of entries) {
          for (const ref of entry.staticAttrRefs ?? []) {
            const keyObj = (ref.attr ?? ref) as unknown as object;
            if (!seenAttrs.has(keyObj)) {
              seenAttrs.add(keyObj);
              attrRefs.push(ref);
            }
          }
        }
        subtree.uniformOnlyMaterials.push(
          assets.prepareStaticUniformMaterialGroup(mat, entries, attrRefs, texSet),
        );
      }
    }
    if (subtree.exemptedMaterials.length > 0) {
      const seenMats = new Set<TMat>();
      for (const mat of subtree.exemptedMaterials) {
        if (seenMats.has(mat)) continue;
        seenMats.add(mat);
        assets.collectMaterialTextures(mat, texSet);
      }
      subtree.exemptedMaterials.length = 0;
    }
    for (const tex of texSet) {
      subtree.monitoredTextures.push({
        tex,
        ver: tex.version,
        gen: assets.getRuntimeTextureGeneration(tex),
      });
    }
  }

  private finalizeCapturedStaticSubtree(
    subtree: RetainedStaticSubtree<TObj, TGeo, TMat, TFingerprint, TTex>,
  ): void {
    const assets = this.assets as KernelRetainedAssetBridge<TTex, TGeo, TMat> | undefined;
    if (assets) this.partitionCapturedStaticMaterials(assets, subtree);
    subtree.seenMaterialKeys.clear();
    for (const member of subtree.members) {
      if (member.liveCount <= 0) continue;
      subtree.liveObjCount += member.liveCount;
      subtree.triTotal += member.triangleCount;
      if (member.skinned) subtree.skinnedCount += 1;
      if (member.transparent) subtree.hasTransparent = true;
      if (member.unfoggedOpaque) subtree.hasUnfogged = true;
      if (member.customBlend) subtree.hasCustomBlend = true;
      if (member.alphaReducing) subtree.hasAlphaRed = true;
      if (member.hasTransmission) subtree.hasTrans = true;
      if (member.hasRoughTransmission) subtree.hasRoughTrans = true;
      if (subtree.stencilRef === undefined && member.stencilRef !== undefined) {
        subtree.stencilRef = member.stencilRef;
      }
    }
  }

  private refreshReplayedStaticMaterials(
    subtree: RetainedStaticSubtree<TObj, TGeo, TMat, TFingerprint, TTex>,
    assets: KernelRetainedAssetBridge<TTex, TGeo, TMat>,
    acc: RetainedSyncAccumulator<TObj, TGeo, TMat, TSortItem>,
  ): boolean {
    const monTex = subtree.monitoredTextures;
    for (let i = 0; i < monTex.length; i++) {
      const item = monTex[i] as (typeof monTex)[0];
      if (item.tex.version === item.ver) continue;
      if (!assets.checkMonitoredStaticTexture(item)) return false;
    }
    const assetEpoch = assets.epoch;
    const envInt = acc.envIntensity;
    const uMats = subtree.uniformOnlyMaterials;
    for (let i = 0; i < uMats.length; i++) {
      const uMat = uMats[i] as (typeof uMats)[0];
      const ms = uMat.matState;
      if (
        ms !== undefined &&
        ms.staticCheckedEpoch === assetEpoch &&
        ms.staticCheckedOk &&
        ms.staticCheckedVer === uMat.mat.version &&
        ms.staticCheckedEnvInt === envInt &&
        uMat.attrRefs.length === 0 &&
        uMat.matCommitGen === ms.commitGen &&
        uMat.appliedPackGen === (uMat.requiresRepack ? ms.packedGen : 0)
      ) {
        continue;
      }
      if (!assets.refreshUniformOnlyStaticMaterialGroup(uMat, envInt)) return false;
    }
    return subtree.dynamicMaterials.length === 0
      ? true
      : this.refreshReplayedDynamicSubtreeMaterials(subtree, assets, assetEpoch, acc);
  }

  private refreshReplayedDynamicSubtreeMaterials(
    subtree: RetainedStaticSubtree<TObj, TGeo, TMat, TFingerprint, TTex>,
    assets: KernelRetainedAssetBridge<TTex, TGeo, TMat>,
    assetEpoch: number,
    acc: RetainedSyncAccumulator<TObj, TGeo, TMat, TSortItem>,
  ): boolean {
    const dynMats = subtree.dynamicMaterials;
    for (let i = 0; i < dynMats.length; i++) {
      const dyn = dynMats[i] as (typeof dynMats)[0];
      const last = dyn.lastEntry;
      if (
        last &&
        !last.disposed &&
        last.lastCheckedFrame === assetEpoch &&
        last.version === dyn.mat.version &&
        last.lastEnvIntensity === acc.envIntensity
      ) {
        continue;
      }
      const updated = assets.ensureRuntimeMaterial(dyn.mat, {
        skinned: dyn.skinned,
        topology: dyn.topology,
        mirrored: dyn.mirrored,
        geometry: dyn.geo,
        preserveOpaqueAlpha: acc.opts.preserveOpaqueAlpha,
        sceneEnvironmentIntensity: acc.envIntensity,
      });
      if (!updated || (last && updated.materialId !== last.materialId)) return false;
      dyn.lastEntry = updated;
    }
    return true;
  }

  private syncReplayedStaticDynamicChildren(
    subtree: RetainedStaticSubtree<TObj, TGeo, TMat, TFingerprint, TTex>,
    acc: RetainedSyncAccumulator<TObj, TGeo, TMat, TSortItem>,
  ): void {
    for (let i = 0; i < subtree.dynamicLights.length; i++) {
      const dynLight = subtree.dynamicLights[i] as TObj;
      if (!dynLight.visible) continue;
      if (acc.fuseMatrices) {
        this.transformCache.ensureWorldChainSynced(
          dynLight as unknown as TransformPropagatableNodeLike,
          this.epoch,
        );
      }
      this.hooks?.classifyLight(dynLight);
    }
    for (let i = 0; i < subtree.dynamicObjects.length; i++) {
      const dynObj = subtree.dynamicObjects[i] as TObj;
      if (!dynObj.visible) continue;
      let ver = 0;
      if (acc.fuseMatrices) {
        ver = this.transformCache.ensureWorldChainSynced(
          dynObj as unknown as TransformPropagatableNodeLike,
          this.epoch,
        );
      }
      const rec = dynObj as unknown as Record<string, unknown>;
      if (acc.fuseMatrices && rec.isSkinnedMesh === true) {
        acc.deferredSkinned.push({
          obj: dynObj,
          worldVer: ver,
          groupOrder: acc.groupOrder,
          localClipping: acc.localClipping,
        });
      } else {
        this.syncRenderable(dynObj, acc, undefined, ver);
      }
    }
  }

  private replayStaticSubtree(
    obj: TObj,
    parent: TObj | null,
    parentWorldVer: number,
    subtree: RetainedStaticSubtree<TObj, TGeo, TMat, TFingerprint, TTex>,
    auditAlreadyChecked: boolean,
    acc: RetainedSyncAccumulator<TObj, TGeo, TMat, TSortItem>,
  ): void {
    if (!auditAlreadyChecked) {
      const violation =
        this.hooks?.isStaticAuditActive?.() && subtree.fingerprint !== undefined
          ? this.hooks.checkStaticFingerprint?.(obj, subtree.fingerprint)
          : undefined;
      if (violation) this.hooks?.reportStaticViolation?.(violation);
    }
    const assets = this.assets as KernelRetainedAssetBridge<TTex, TGeo, TMat>;
    if (!this.refreshReplayedStaticMaterials(subtree, assets, acc)) {
      subtree.lastReplayedEpoch = -1;
      for (const member of subtree.members) {
        if (member.staticSubtree === subtree) member.staticSubtree = undefined;
      }
      this.setStaticTree(obj.id, undefined);
      this.walkDynamicNode(obj, parent, parentWorldVer, acc);
      return;
    }
    acc.skippedStatic += 1;
    if (subtree.lastReplayedEpoch !== this.epoch) {
      subtree.lastReplayedEpoch = this.epoch;
      acc.seenLiveCount += subtree.members.length;
    }
    if (subtree.dynamicLights.length > 0 || subtree.dynamicObjects.length > 0) {
      this.syncReplayedStaticDynamicChildren(subtree, acc);
    }
    if (subtree.hasTransparent) {
      this.replayStaticSubtreeTransparentRows(subtree, acc);
    }
    this.accumulateReplayedStaticSubtreeStats(subtree, acc);
  }

  private replayStaticSubtreeTransparentRows(
    subtree: RetainedStaticSubtree<TObj, TGeo, TMat, TFingerprint, TTex>,
    acc: RetainedSyncAccumulator<TObj, TGeo, TMat, TSortItem>,
  ): void {
    const camMask = acc.opts.cameraLayerMask ?? 0xffff_ffff;
    for (const member of subtree.members) {
      if (!member.transparent || member.liveCount <= 0) continue;
      this.collectStaticMemberTransparentRows(member, camMask, acc);
    }
  }

  private collectStaticMemberTransparentRows(
    member: RetainedObjectTrackState<TObj, TGeo, TMat>,
    camMask: number,
    acc: RetainedSyncAccumulator<TObj, TGeo, TMat, TSortItem>,
  ): void {
    let z: number | undefined;
    for (let i = 0; i < member.rows.length; i++) {
      const row = member.rows[i];
      const srcMat = member.rowSrcMats?.[i];
      if (
        !row ||
        srcMat === undefined ||
        (row.objFlags & OBJ_FLAG_TRANSPARENT) === 0 ||
        row.queue >= 3900 ||
        (row.layerMask & camMask) === 0
      ) {
        continue;
      }
      z ??= projectRetainedClipZ(
        member.obj.matrixWorld.elements,
        member.rawGeo,
        acc.opts.cameraMatrixWorldInverse,
        acc.opts.cameraProjectionMatrix,
        acc.opts.cameraMatrixWorld,
      );
      acc.transItems.push({
        row,
        obj: member.obj,
        geo: member.rawGeo ?? null,
        mat: srcMat,
        z,
        groupOrder: member.groupOrder ?? 0,
        passOrder: i,
      });
    }
  }

  private accumulateReplayedStaticSubtreeStats(
    subtree: RetainedStaticSubtree<TObj, TGeo, TMat, TFingerprint, TTex>,
    acc: RetainedSyncAccumulator<TObj, TGeo, TMat, TSortItem>,
  ): void {
    acc.objTotal += subtree.liveObjCount;
    acc.triTotal += subtree.triTotal;
    acc.skinnedCount += subtree.skinnedCount;
    if (subtree.hasTransparent) acc.hasTransparent = true;
    if (subtree.hasUnfogged) acc.hasUnfogged = true;
    if (subtree.hasCustomBlend) acc.hasCustomBlend = true;
    if (subtree.hasAlphaRed) acc.hasAlphaRed = true;
    if (subtree.hasTrans) acc.hasTrans = true;
    if (subtree.hasRoughTrans) acc.hasRoughTrans = true;
    if (acc.stencilRef === undefined && subtree.stencilRef !== undefined) {
      acc.stencilRef = subtree.stencilRef;
    }
  }

  private canReplayStaticSubtree(
    existing: RetainedStaticSubtree<TObj, TGeo, TMat, TFingerprint, TTex> | undefined,
    meta: { isStatic: boolean; dirty: boolean; version: number },
    obj: TObj,
    parentWorldVer: number,
    rootWorldVer: number,
    acc: RetainedSyncAccumulator<TObj, TGeo, TMat, TSortItem>,
  ): boolean {
    if (
      !existing ||
      existing.evicted ||
      meta.dirty ||
      existing.version !== meta.version ||
      existing.visible !== obj.visible ||
      existing.envIntensity !== acc.envIntensity ||
      acc.opts.overrideMaterial ||
      (acc.fuseMatrices &&
        (existing.capturedParentWorldVer !== parentWorldVer ||
          existing.capturedRootWorldVer !== rootWorldVer))
    ) {
      return false;
    }
    if (
      existing.hasAlphaRed &&
      existing.preserveOpaqueAlpha !== Boolean(acc.opts.preserveOpaqueAlpha)
    ) {
      return false;
    }
    return !existing.foldedMetas.some(
      (folded) =>
        !folded.meta.isStatic || folded.meta.dirty || folded.meta.version !== folded.version,
    );
  }

  private preAuditStaticRootMutation(
    existing: RetainedStaticSubtree<TObj, TGeo, TMat, TFingerprint, TTex> | undefined,
    meta: { isStatic: boolean; dirty: boolean; version: number },
    obj: TObj,
    parentWorldVer: number,
    acc: RetainedSyncAccumulator<TObj, TGeo, TMat, TSortItem>,
  ): boolean {
    if (
      !acc.fuseMatrices ||
      !existing ||
      existing.evicted ||
      meta.dirty ||
      existing.version !== meta.version ||
      existing.capturedParentWorldVer !== parentWorldVer ||
      !this.hooks?.isStaticAuditActive?.() ||
      existing.fingerprint === undefined
    ) {
      return false;
    }
    const violation = this.hooks.checkStaticFingerprint?.(obj, existing.fingerprint);
    if (violation) this.hooks.reportStaticViolation?.(violation);
    return true;
  }

  private syncStaticNode(
    obj: TObj,
    parent: TObj | null,
    parentWorldVer: number,
    meta: { isStatic: boolean; dirty: boolean; version: number },
    acc: RetainedSyncAccumulator<TObj, TGeo, TMat, TSortItem>,
  ): void {
    let rootWorldVer = 0;
    if (acc.fuseMatrices) {
      this.transformCache.syncNodeSignedVer(
        obj as unknown as TransformPropagatableNodeLike,
        parent as unknown as TransformPropagatableNodeLike | null,
        parentWorldVer,
        this.epoch,
      );
      rootWorldVer = this.transformCache.lastWorldVer;
    }
    const existing = this.getStaticTree(obj.id);
    const audited = this.preAuditStaticRootMutation(existing, meta, obj, parentWorldVer, acc);
    if (this.canReplayStaticSubtree(existing, meta, obj, parentWorldVer, rootWorldVer, acc)) {
      this.replayStaticSubtree(
        obj,
        parent,
        parentWorldVer,
        existing as RetainedStaticSubtree<TObj, TGeo, TMat, TFingerprint, TTex>,
        audited,
        acc,
      );
      return;
    }
    if (existing) {
      existing.lastReplayedEpoch = -1;
      for (const member of existing.members) {
        if (member.staticSubtree === existing) member.staticSubtree = undefined;
      }
    }
    if (acc.fuseMatrices) {
      obj.updateMatrixWorld(true);
      this.transformCache.syncNodeSignedVer(
        obj as unknown as TransformPropagatableNodeLike,
        parent as unknown as TransformPropagatableNodeLike | null,
        parentWorldVer,
        this.epoch,
      );
      rootWorldVer = this.transformCache.lastWorldVer;
    }
    const next: RetainedStaticSubtree<TObj, TGeo, TMat, TFingerprint, TTex> = {
      root: obj,
      version: meta.version,
      visible: obj.visible,
      preserveOpaqueAlpha: Boolean(acc.opts.preserveOpaqueAlpha),
      envIntensity: acc.envIntensity,
      members: [],
      dynamicLights: [],
      dynamicObjects: [],
      foldedMetas: [],
      dynamicMaterials: [],
      uniformOnlyMaterials: [],
      exemptedMaterials: [],
      monitoredTextures: [],
      seenMaterialKeys: new Set(),
      capturedParentWorldVer: parentWorldVer,
      capturedRootWorldVer: rootWorldVer,
      lastReplayedEpoch: this.epoch,
      liveObjCount: 0,
      triTotal: 0,
      skinnedCount: 0,
      hasTransparent: false,
      hasUnfogged: false,
      hasCustomBlend: false,
      hasAlphaRed: false,
      hasTrans: false,
      hasRoughTrans: false,
    };
    this.setStaticTree(obj.id, next);
    meta.dirty = false;
    this.walkBody(obj, acc, next);
    this.finalizeCapturedStaticSubtree(next);
    if (this.hooks?.isStaticAuditActive?.()) {
      next.fingerprint = this.hooks.computeStaticFingerprint?.(obj);
    }
  }

  private walkDynamicNonMeshNode(
    obj: TObj,
    rec: Record<string, unknown>,
    worldVer: number,
    acc: RetainedSyncAccumulator<TObj, TGeo, TMat, TSortItem>,
  ): void {
    const children = obj.children;
    const childLen = children.length;
    if (rec.isGroup === true && rec.isClippingGroup !== true) {
      if (childLen === 0) return;
      const prevOrder = acc.groupOrder;
      acc.groupOrder = obj.renderOrder || 0;
      for (let i = 0; i < childLen; i++) {
        this.walkDynamicNode(children[i] as TObj, obj, worldVer, acc);
      }
      acc.groupOrder = prevOrder;
      return;
    }
    const prevGroupOrder = acc.groupOrder;
    const prevLocalClip = acc.localClipping;
    if (rec.isClippingGroup === true) {
      const nestedClip = this.captureClippingGroupState(obj, acc);
      if (nestedClip) acc.localClipping = nestedClip;
    }
    if (rec.isScene !== true) {
      this.dispatchWalkNodePayload(obj, rec, acc, undefined);
    }
    if (childLen > 0) {
      for (let i = 0; i < childLen; i++) {
        this.walkDynamicNode(children[i] as TObj, obj, worldVer, acc);
      }
    }
    acc.localClipping = prevLocalClip;
    acc.groupOrder = prevGroupOrder;
  }

  private walkDynamicNode(
    obj: TObj,
    parent: TObj | null,
    parentWorldVer: number,
    acc: RetainedSyncAccumulator<TObj, TGeo, TMat, TSortItem>,
  ): void {
    if (!obj.visible) return;
    const getStaticMeta = acc.getStaticMeta;
    if (getStaticMeta !== undefined) {
      const meta = getStaticMeta(obj);
      if (meta?.isStatic) {
        this.syncStaticNode(obj, parent, parentWorldVer, meta, acc);
        return;
      }
    }
    let worldVer = 0;
    if (acc.fuseMatrices) {
      this.transformCache.syncNodeSignedVer(
        obj as unknown as TransformPropagatableNodeLike,
        parent as unknown as TransformPropagatableNodeLike | null,
        parentWorldVer,
        this.epoch,
      );
      worldVer = this.transformCache.lastWorldVer;
    }
    const rec = obj as unknown as Record<string, unknown>;
    if (rec.isMesh !== true) {
      this.walkDynamicNonMeshNode(obj, rec, worldVer, acc);
      return;
    }
    const rawMat = (acc.hasOverrideMat ? acc.opts.overrideMaterial : rec.material) as
      | TMat
      | TMat[]
      | undefined;
    if (rawMat !== undefined) {
      if (acc.fuseMatrices && rec.isSkinnedMesh === true) {
        acc.deferredSkinned.push({
          obj,
          worldVer,
          groupOrder: acc.groupOrder,
          localClipping: acc.localClipping,
        });
      } else if (rec.isInstancedMesh === true && (obj as unknown as InstancedNodeLike).count <= 0) {
        this.evictZeroCountInstancedRows(obj.id, acc);
      } else if (
        Array.isArray(rawMat) ||
        !this.trySyncSingleMaterialMeshFast(obj, rec, rawMat, worldVer, acc)
      ) {
        this.syncRenderable(obj, acc, undefined, worldVer);
      }
    }
    const children = obj.children;
    const childLen = children.length;
    if (childLen > 0) {
      for (let i = 0; i < childLen; i++) {
        this.walkDynamicNode(children[i] as TObj, obj, worldVer, acc);
      }
    }
  }

  private flushDeferredSkinnedMeshes(
    acc: RetainedSyncAccumulator<TObj, TGeo, TMat, TSortItem>,
  ): void {
    if (acc.deferredSkinned.length === 0) return;
    const savedGroupOrder = acc.groupOrder;
    const savedClip = acc.localClipping;
    for (let i = 0; i < acc.deferredSkinned.length; i++) {
      const item = acc.deferredSkinned[i] as DeferredSkinnedSyncItem<TObj>;
      acc.groupOrder = item.groupOrder;
      acc.localClipping = item.localClipping;
      const rec = item.obj as unknown as Record<string, unknown>;
      const rawMat = (acc.opts.overrideMaterial ?? rec.material) as TMat | TMat[] | undefined;
      if (rawMat === undefined) continue;
      if (
        Array.isArray(rawMat) ||
        !this.trySyncSingleMaterialMeshFast(item.obj, rec, rawMat, item.worldVer, acc)
      ) {
        this.syncRenderable(item.obj, acc, undefined, item.worldVer);
      }
    }
    acc.groupOrder = savedGroupOrder;
    acc.localClipping = savedClip;
  }

  private canFuseTransformWalk(scene: TObj): boolean {
    const rec = scene as unknown as {
      readonly matrix?: { readonly elements?: unknown };
      readonly updateMatrixWorld?: unknown;
    };
    if (!rec.matrix?.elements) return false;
    const defaultFn = this.hooks?.defaultUpdateMatrixWorld;
    return defaultFn === undefined || rec.updateMatrixWorld === defaultFn;
  }

  private walkNode(
    obj: TObj,
    acc: RetainedSyncAccumulator<TObj, TGeo, TMat, TSortItem>,
    capture?: RetainedStaticSubtree<TObj, TGeo, TMat, TFingerprint, TTex>,
  ): void {
    if (!capture) {
      this.walkDynamicNode(obj, null, 0, acc);
      return;
    }
    if (!obj.visible) return;
    const rawMeta = this.hooks?.getStaticObjectMeta?.(obj);
    if (rawMeta?.isStatic) {
      rawMeta.dirty = false;
      capture.foldedMetas.push({ meta: rawMeta, version: rawMeta.version });
    }
    this.walkBody(obj, acc, capture);
  }

  private updateTransparentRowQueue(
    row: RetainedFrameAccumulator<TMat, TObj, TGeo>['transItems'][number]['row'],
    renderOrder: number,
    queue: number,
    acc: RetainedSyncAccumulator<TObj, TGeo, TMat, TSortItem>,
  ): void {
    if (row.queue === queue) return;
    row.queue = queue;
    const existing = acc.upsertByOid.get(row.objectId);
    if (existing) (existing as { queue: number }).queue = queue;
    else acc.upserts.push(createRetainedObjectUpsert(row, renderOrder));
  }

  private sortTransparentItemsInPlace(
    items: RetainedSyncAccumulator<TObj, TGeo, TMat, TSortItem>['transItems'],
    hasTransmission: boolean,
    sortObjects: boolean,
    sortFn: RetainedRuntimeSyncOptions<TMat, TSortItem>['transparentSort'],
  ): void {
    if (!sortObjects) {
      if (!hasTransmission) return;
      const indexed = items.map((it, idx) => ({ it, idx }));
      indexed.sort(
        (a, b) =>
          (a.it.row.transmissionBack === true ? 0 : 1) -
            (b.it.row.transmissionBack === true ? 0 : 1) ||
          a.idx - b.idx ||
          a.it.passOrder - b.it.passOrder,
      );
      for (let i = 0; i < indexed.length; i++) items[i] = (indexed[i] as (typeof indexed)[0]).it;
      return;
    }
    if (sortFn) {
      const wrapped = items.map((item) => ({
        item,
        transBackTier: item.row.transmissionBack === true ? 0 : 1,
        renderItem: {
          id: item.obj.id,
          object: item.obj,
          geometry: item.geo,
          material: item.mat,
          groupOrder: item.groupOrder,
          renderOrder: item.obj.renderOrder || 0,
          z: item.z,
          group: null,
        } as unknown as TSortItem,
      }));
      wrapped.sort(
        (a, b) =>
          a.transBackTier - b.transBackTier ||
          sortFn(a.renderItem, b.renderItem) ||
          a.item.passOrder - b.item.passOrder,
      );
      for (let i = 0; i < wrapped.length; i++) items[i] = (wrapped[i] as (typeof wrapped)[0]).item;
      return;
    }
    items.sort(
      (a, b) =>
        (a.row.transmissionBack === true ? 0 : 1) - (b.row.transmissionBack === true ? 0 : 1) ||
        a.groupOrder - b.groupOrder ||
        (a.obj.renderOrder || 0) - (b.obj.renderOrder || 0) ||
        b.z - a.z ||
        a.obj.id - b.obj.id ||
        a.passOrder - b.passOrder,
    );
  }

  private applyTransparentSort(acc: RetainedSyncAccumulator<TObj, TGeo, TMat, TSortItem>):
    | {
        readonly queueCount: number;
        readonly transmissionPreEnd?: number | undefined;
        readonly transmissionBackEnd?: number | undefined;
      }
    | undefined {
    const hasTransmission =
      Boolean(acc.hasTrans) || acc.transItems.some((it) => it.row.isTransmission === true);
    if (acc.transItems.length === 0) return undefined;
    if (acc.transItems.length === 1 && !hasTransmission) {
      const only = acc.transItems[0];
      if (only) this.updateTransparentRowQueue(only.row, only.obj.renderOrder, 3000, acc);
      return undefined;
    }
    const items = acc.transItems;
    this.sortTransparentItemsInPlace(
      items,
      hasTransmission,
      acc.opts.sortObjects !== false,
      acc.opts.transparentSort,
    );
    const maxBuckets = Math.min(items.length, 899);
    let transmissionPreEnd = maxBuckets;
    let transmissionBackEnd = 0;
    let bucketCursor = -1;
    let prevId = -1;
    let prevPass = -1;
    let prevTier = -1;
    for (let i = 0; i < items.length; i++) {
      const item = items[i] as (typeof items)[0];
      const itemId = item.obj.id;
      const itemTier = item.row.transmissionBack === true ? 0 : 1;
      if (itemId !== prevId || item.passOrder !== prevPass || itemTier !== prevTier) {
        bucketCursor += 1;
        prevId = itemId;
        prevPass = item.passOrder;
        prevTier = itemTier;
      }
      const bucketIdx = Math.min(bucketCursor, maxBuckets - 1);
      const row = item.row;
      this.updateTransparentRowQueue(row, item.obj.renderOrder, 3000 + bucketIdx, acc);
      if (row.isTransmission === true && bucketIdx < transmissionPreEnd) {
        transmissionPreEnd = bucketIdx;
      }
      if (row.transmissionBack === true && bucketIdx + 1 > transmissionBackEnd) {
        transmissionBackEnd = bucketIdx + 1;
      }
    }
    const usedBuckets = Math.min(bucketCursor + 1, maxBuckets);
    if (!hasTransmission) return { queueCount: usedBuckets };
    const preEnd = Math.min(transmissionPreEnd, usedBuckets);
    const backEnd = Math.min(Math.max(transmissionBackEnd, preEnd), usedBuckets);
    return { queueCount: usedBuckets, transmissionPreEnd: preEnd, transmissionBackEnd: backEnd };
  }

  private resetSyncScratch(): void {
    if (this.upsertByOidScratch.size > 0) this.upsertByOidScratch.clear();
    if (this.seenSkeletonsScratch.size > 0) this.seenSkeletonsScratch.clear();
    if (this.skinSlotsScratch.size > 0) this.skinSlotsScratch.clear();
    if (this.deferredSkinnedScratch.length > 0) this.deferredSkinnedScratch.length = 0;
  }

  private createSyncAccumulator(
    scene: TObj,
    options: RetainedRuntimeSyncOptions<TMat, TSortItem>,
    fuseMatrices: boolean,
  ): RetainedSyncAccumulator<TObj, TGeo, TMat, TSortItem> {
    const rawEnvInt = (scene as unknown as { isScene?: boolean; environmentIntensity?: number })
      .environmentIntensity;
    const envIntensity =
      (scene as unknown as { isScene?: boolean }).isScene &&
      typeof rawEnvInt === 'number' &&
      Number.isFinite(rawEnvInt)
        ? rawEnvInt
        : 1;
    this.resetSyncScratch();
    return {
      upserts: [],
      upsertByOid: this.upsertByOidScratch,
      removed: [],
      paramGroups: [],
      instancedBatches: [],
      fallbackUpserts: [],
      transItems: [],
      staticIds: [],
      staticMats: [],
      seenSkeletons: this.seenSkeletonsScratch,
      skinSlots: this.skinSlotsScratch,
      deferredSkinned: this.deferredSkinnedScratch,
      fuseMatrices,
      seenLiveCount: 0,
      hasOverrideMat: options.overrideMaterial != null,
      preserveOpaque: options.preserveOpaqueAlpha === true,
      getStaticMeta: this.hooks?.getStaticObjectMeta,
      skinOffset: 0,
      skinnedCount: 0,
      dirtyTransforms: 0,
      instRemoved: 0,
      triTotal: 0,
      objTotal: 0,
      skippedStatic: 0,
      envIntensity,
      groupOrder: 0,
      frustumActive: Boolean(
        options.cameraViewProj &&
          options.overrideLayerMask === undefined &&
          !options.overrideMaterial,
      ),
      opts: options,
      publishLights: options.publishLights,
      deferCommitDelta: options.deferCommitDelta,
    };
  }

  private resolveSyncOverrideMode(
    overrideMaterial: TMat | null | undefined,
  ): 'normal' | 'depth' | undefined {
    const ovr = overrideMaterial as
      | (TMat & {
          isMeshNormalMaterial?: boolean;
          isMeshDepthMaterial?: boolean;
          depthPacking?: number;
        })
      | null
      | undefined;
    if (ovr?.isMeshNormalMaterial) return 'normal';
    if (ovr?.isMeshDepthMaterial && ovr.depthPacking !== RGBADEPTH_PACKING_CODE) return 'depth';
    return undefined;
  }

  syncScene(
    scene: TObj,
    options: RetainedRuntimeSyncOptions<TMat, TSortItem>,
  ): Result<RetainedRuntimeSyncOutput<TDirLight>, KernelError> {
    const src = this.source as KernelSceneSource;
    this.epoch += 1;
    (this.assets as KernelRetainedAssetBridge<TTex, TGeo, TMat>).beginFrame();
    this.hooks?.resetFrameLights();
    const fuseMatrices =
      options.updateMatrices !== false &&
      scene.matrixWorldAutoUpdate !== false &&
      this.canFuseTransformWalk(scene);
    if (!fuseMatrices && options.updateMatrices !== false && scene.matrixWorldAutoUpdate) {
      scene.updateMatrixWorld();
    }
    const acc = this.createSyncAccumulator(scene, options, fuseMatrices);
    if (acc.frustumActive && options.cameraViewProj) {
      extractWebGpuFrustumPlanesInto(options.cameraViewProj, this.frustumPlanes);
    }
    this.walkDynamicNode(scene, null, 0, acc);
    this.flushDeferredSkinnedMeshes(acc);
    const sceneChanged = this.lastScene !== undefined && this.lastScene !== scene;
    this.lastScene = scene;
    if (fuseMatrices && (acc.objTotal > 0 || sceneChanged)) {
      this.transformCache.sweepUnvisited(this.epoch);
    }
    if (
      (sceneChanged || acc.seenLiveCount !== this.liveStates.length) &&
      sweepUnseenRetainedStateList(
        this.liveStates,
        (st, idx) => this.evictTrackStateAt(st, idx),
        this.epoch,
        sceneChanged,
        acc.hasOverrideMat,
        Boolean(options.shadowMapAutoUpdate),
        options.cameraLayerMask ?? 0xffff_ffff,
        this.transformSlab,
        this.source,
        acc,
      )
    ) {
      this.shadowRev += 1;
    }
    const transSort = this.applyTransparentSort(acc);
    const lighting = this.hooks
      ? this.hooks.evaluateLightingAndShadows(scene, options)
      : {
          lights: [] as readonly KernelStandardLightInput[],
          skylight: { skyColor: [0, 0, 0] as const, groundColor: [0, 0, 0] as const, intensity: 0 },
          primaryShadowLight: undefined,
          skipShadowRender: false,
          forceRevisionBump: false,
        };
    if (lighting.forceRevisionBump) this.shadowRev += 1;
    const committed = commitRetainedSceneDelta(
      src,
      this.transformSlab,
      this.frameSkinJoints,
      this.prevFbIds,
      acc,
      lighting.lights,
      lighting.forceRevisionBump,
    );
    this.resetSyncScratch();
    this.prevFbIds = committed.nextFallbackIds;
    if (!committed.result.ok) return committed.result;
    const overrideMode = this.resolveSyncOverrideMode(options.overrideMaterial);
    return ok({
      hasTransparent: Boolean(acc.hasTransparent),
      hasUnfoggedOpaque: Boolean(acc.hasUnfogged),
      hasCustomBlend: Boolean(acc.hasCustomBlend),
      hasAlphaReducingBlend: Boolean(acc.hasAlphaRed),
      hasTransmission: Boolean(acc.hasTrans),
      hasRoughTransmission: Boolean(acc.hasRoughTrans),
      skinnedObjectCount: acc.skinnedCount,
      shadowCastersRevision: this.shadowRev,
      skipShadowRender: lighting.skipShadowRender,
      overrideMode,
      clippingPlane: acc.clipPlane,
      clippingPlane1: acc.clipPlane1,
      clipIntersection: acc.clipIntersection,
      stencilRef: acc.stencilRef,
      transparentQueueCount: transSort?.queueCount,
      transmissionPreEnd: transSort?.transmissionPreEnd,
      transmissionBackEnd: transSort?.transmissionBackEnd,
      lights: lighting.lights,
      skylight: lighting.skylight,
      primaryShadowLight: lighting.primaryShadowLight,
      fallbackDraws: src.fallbackDraws,
      stats: {
        objectCount: acc.objTotal,
        triangleCount: acc.triTotal,
        upserts: acc.upserts.length,
        dirtyTransforms: committed.result.value,
        removed: acc.removed.length + acc.instRemoved,
        sceneRevision: src.sceneRevision,
        skippedStaticSubtrees: acc.skippedStatic,
      },
    });
  }

  clearRetainedScene(): void {
    const removed: RenderObjectId[] = [];
    for (let i = 0; i < this.liveStates.length; i++) {
      const state = this.liveStates[i] as RetainedObjectTrackState<TObj, TGeo, TMat>;
      const id = state.obj.id;
      if (id >= 0 && id < MAX_DENSE_TRACKED_ID) this.stateById[id] = undefined;
      state.liveIdx = undefined;
      trimRetainedObjectRows(
        state.rows,
        state.obj.matrixWorld,
        0,
        this.transformSlab,
        this.source,
        removed,
      );
    }
    this.liveStates.length = 0;
    this.lastScene = undefined;
    this.upsertByOidScratch.clear();
    this.seenSkeletonsScratch.clear();
    this.skinSlotsScratch.clear();
    this.deferredSkinnedScratch.length = 0;
    this.overflowTracked.clear();
    this.staticTreeById.length = 0;
    this.overflowStaticTrees.clear();
    this.transformSlab.clear();
    this.transformCache.dispose();
    if (removed.length && this.source?.supportsScene4Bgl) {
      this.source.commitSceneDelta((writer) => writer.removeObjects(removed), {
        meta: { hasTransparent: false, shadowCastersChanged: true },
      });
    }
  }

  dispose(): void {
    for (const rec of this.records.values()) this.detachMock(rec);
    this.frozenRoots.clear();
    this.clearRetainedScene();
  }
}
