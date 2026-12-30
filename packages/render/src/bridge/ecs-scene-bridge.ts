import {
  Disabled,
  ENTITY_NULL_RAW,
  Entity,
  type EntityHandle,
  type World,
} from '@forgeax/engine-ecs';
import * as ext from '@forgeax/engine-ecs/externalization';
import { readRenderArrayView, routeWorldError } from '@forgeax/engine-ecs/projection';
import { worldRead } from '@forgeax/engine-ecs/world-read';
import {
  copyMeshAttribute,
  createDeformationEvaluator,
  deformationMeshSignature,
  meshAttributeWindow,
} from '@forgeax/engine-geometry';
import { encodeDualQuaternionPalette, Skin } from '@forgeax/engine-geometry/skinning';
import type { MaterialCookRasterContext } from '@forgeax/engine-pack/material-cook';
import {
  bindRendererTextureHosts,
  buildBridgeVelocityEntityExtra,
  buildKernelCustomVelocityVb,
  type CustomSurfaceModelProvider,
  collectKernelSubsurfaceProfiles,
  customSurfaceDefinesFinishHook,
  type ExternalTextureSyncHostAdapter,
  entityNumFromRowId,
  extractFrustumPlanes,
  type GpuTextureBakeHostAdapter,
  getReplicaMaterialSlotResolver,
  hasMaterialValuesUntrackedDisplacement,
  isMirroredWorldMatrix,
  isRigidUniformPositiveScaleMatrix,
  KERNEL_NO_SKIN,
  type KernelAssetApi,
  type KernelAssetBridgeRegistryLike,
  KernelBridgeRowState,
  KernelCapsuleShadowTracker,
  KernelCustomVelocityTracker,
  type KernelDeformationSyncHooks,
  type KernelError,
  KernelMorphSync,
  type KernelResolvedSkin,
  type KernelResourceKey,
  type KernelSceneSource,
  type KernelSceneSourceSyncMeta,
  KernelSkinPaletteManager,
  type KernelStandardCustomShaderOptions,
  type KernelStandardLightInput,
  type KernelStandardMaterialCustomBinding,
  type KernelStandardMaterialInput,
  type KernelStandardMeshInput,
  type KernelStandardRenderObjectInput,
  type KernelStandardSceneRenderer,
  type KernelStandardTextureInput,
  MaterialChainSnapshotCache,
  type MaterialId,
  MaterialSlotDiagnosticTracker,
  type MaterialSnapshotReaderLike,
  type MeshId,
  OBJ_FLAG_FRUSTUM_CULLED,
  ok,
  type PublishedSkinPalette,
  packTransparentSortConfigBits,
  type RenderKernelExecutionTarget,
  type ResolvedGeneratedEnvTexture,
  type Result,
  type readCachedSkeletonAsset,
  resolveBridgeEntityCustomVelocity,
  resolveBridgeSubmeshMaterials,
  resolveKernelCapabilities,
  resolveOpaqueVelocitySubmeshRanges,
  type SceneVelocityDrawItem,
  type SkinningInspection,
  type SkinVelBufferApi,
  type SlabRenderableEntry,
  SlabRenderableIndex,
  type SubsurfaceProfileEntry,
  shiftKernelUpsertsByTranslation,
  type TextureId,
  testLocalAabbAgainstFrustumCpu,
  type VelocityCustomSurfaceResolution,
  type VelocityMeshRecordInput,
  writeKernelPoseMatrixAt,
} from '@forgeax/engine-render-kernel';
import {
  ChildOf,
  Cloth,
  Flesh,
  GlobalTransform,
  MorphWeights,
  propagateTransforms,
  Transform,
} from '@forgeax/engine-scene';
import type { AssetHandle, MaterialAsset } from '@forgeax/engine-types';
import {
  CapsuleShadow,
  Instances,
  Layer,
  Lines,
  MeshFilter,
  MeshRenderer,
  Points,
  ShadowParticipation,
} from '../components/index';
import { resolveVisibility, Visibility, type VisibilitySnapshot } from '../components/visibility';
import { getTransparentSortConfig } from '../systems/active-camera';
import {
  type ActiveMediumSurfaceArtifact,
  buildKernelVerticesFromMeshAsset,
  EcsAssetBridge,
  type EcsMeshSubmeshMeta,
  type PublishedCanvasFrameInput,
  packDeformableMeshFromAsset,
  renderMaterialContext,
} from './asset-bridge';
import { InstanceVelocity } from './instance-velocity';
import { isSingleLayerMediumMaterialAsset } from './medium-surface-registry';
import { UniformMoves } from './uniform-moves.js';
import {
  type ExtractedKernelWorldView,
  type ExtractWorldToKernelOptions,
  extractLodCameraParams,
  extractWorldViewToKernel,
  resolveEntityWorldMatrix,
} from './view-extract';

type VelocityPrograms = Map<
  MaterialAsset,
  ReturnType<EcsAssetBridge['resolveCustomVelocityProgram']>
>;

export type { EcsFeatureSyncContext, EcsFeatureSyncer } from '@forgeax/engine-render-kernel';
export { EcsFeatureSyncRegistry } from '@forgeax/engine-render-kernel';
export type EcsSceneSourceOptions = Partial<
  Record<'autoSyncAssets' | 'autoPropagateTransforms', boolean | undefined>
> & {
  readonly resolveSkin?:
    | ((
        entity: EntityHandle,
        world: World,
      ) =>
        | {
            readonly skinKey?: KernelResourceKey;
            readonly skinSlot?: number;
            readonly skinInLocalSpace?: boolean;
          }
        | undefined)
    | undefined;
  readonly namespace?: string | undefined;
  readonly materialContext?: MaterialCookRasterContext | undefined;
};
type SyncBoolKey =
  | 'deferCommitDelta'
  | 'hasDirectionalShadow'
  | 'forwardPrepassDisabled'
  | 'forceCpuMorph'
  | 'keepMeshLevels'
  | 'clusterLodEnabled'
  | 'virtualShadowMapEnabled';
type EcsSceneSourceSyncOptions = Partial<
  Record<'elapsedSeconds' | 'deltaSeconds', number | undefined>
> &
  Partial<Record<SyncBoolKey, boolean | undefined>> & {
    readonly lights?: readonly KernelStandardLightInput[] | undefined;
    readonly excludedEntities?: ReadonlySet<EntityHandle> | undefined;
    readonly cameraEntity?: EntityHandle | undefined;
    readonly preViewTranslation?: readonly [number, number, number] | undefined;
    readonly stableViewOrigin?: boolean;
  };
const ID_MAT4 = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
const EMPTY_MATS: readonly (AssetHandle | undefined)[] = Object.freeze([]);
function cmpNum(a: number, b: number): number {
  return a - b;
}
function sortMoveIds(list: number[]): void {
  const len = list.length;
  if (len <= 1) return;
  if (len > 128) {
    list.sort(cmpNum);
    return;
  }
  for (let i = 1; i < len; i++) {
    const v = list[i] as number;
    let j = i - 1;
    while (j >= 0 && (list[j] as number) > v) {
      list[j + 1] = list[j] as number;
      j -= 1;
    }
    list[j + 1] = v;
  }
}
const CAPSULE_SHADOW_COMPS = { CapsuleShadow, MeshFilter, MeshRenderer, ShadowParticipation };
function noopSetSkinPalette(): number {
  return 0;
}
type SnapReader = Parameters<typeof readCachedSkeletonAsset>[1];
// Used only during synchronous pose resolution. No column escapes the read.
const poseGlobal = { world: new Float32Array(16) };
const poseLocal = {
  pos: new Float32Array(3),
  quat: new Float32Array(4),
  scale: new Float32Array(3),
};
function readWorldMatrixInto(
  world: World,
  jNum: number,
  out: Float32Array,
  autoPropagated = false,
): void {
  const je = jNum as EntityHandle;
  if (!world.hasComponent(je, Entity)) {
    out.set(ID_MAT4);
    return;
  }
  const read = world[worldRead];
  if (autoPropagated && read.copyArray(je, GlobalTransform, 'world', out) === 16) {
    return;
  }
  const pRaw = read.getFieldValue(je, ChildOf, 'parent');
  const hasParent =
    pRaw !== undefined &&
    pRaw !== ENTITY_NULL_RAW &&
    world.hasComponent(pRaw as EntityHandle, Entity);
  const gt = read.copyArray(je, GlobalTransform, 'world', poseGlobal.world) === 16;
  const tr =
    read.copyArray(je, Transform, 'pos', poseLocal.pos) === 3 &&
    read.copyArray(je, Transform, 'quat', poseLocal.quat) === 4 &&
    read.copyArray(je, Transform, 'scale', poseLocal.scale) === 3;
  if (!hasParent) {
    writeKernelPoseMatrixAt(gt ? poseGlobal : undefined, tr ? poseLocal : undefined, out, 0);
    return;
  }
  resolveEntityWorldMatrix(world, je, gt ? poseGlobal : undefined, tr ? poseLocal : undefined, out);
}
function readSkinMembership(world: World, skinComp: typeof Skin, entity: EntityHandle) {
  if (!world.hasComponent(entity, skinComp)) return undefined;
  const r = world[worldRead];
  const skeleton = Number(r.getFieldValue(entity, skinComp, 'skeleton') ?? 0);
  const skinJoints = readRenderArrayView(world, entity, skinComp, 'joints');
  if (!(skeleton > 0) || !skinJoints?.length) return undefined;
  return {
    skeleton,
    affinePoint: Boolean(r.getFieldValue(entity, skinComp, 'affinePoint')),
    dualQuaternion: Boolean(r.getFieldValue(entity, skinComp, 'dualQuaternion')),
    joints: skinJoints,
  };
}

import { getClusterLodStreamingFactory } from '../cluster-lod/host-registry';
import type { EcsClusterLodStreamingController } from '../kernel/ecs-cluster-lod-streaming';
export class EcsSceneBridge<TWorld = World> extends SlabRenderableIndex<TWorld> {
  static create = createEcsSceneSource;
  private instanceVelocity?: InstanceVelocity;
  private instancePlanes?: Float32Array;
  private readonly rows = new KernelBridgeRowState();
  private readonly skinManager = new KernelSkinPaletteManager();
  private readonly capsuleTracker = new KernelCapsuleShadowTracker();
  readonly morphSync = new KernelMorphSync();
  getCapsuleShadowState = () => this.capsuleTracker.state;
  private readonly slotDiagnostics = new MaterialSlotDiagnosticTracker();
  private readonly velocityVp = new Float32Array(16);
  private readonly velocityPlanes = new Float32Array(24);
  // The material chain and negative lookups stay valid only for a single
  // synchronous collection. Registry and shader edits can occur before the next view.
  private readonly frameMaterials = new Map<
    number,
    ReturnType<EcsAssetBridge['materialCache']['read']>
  >();
  private readonly customVel = new KernelCustomVelocityTracker();
  private velocityPrepared = false;
  private slabsFlushedThisSync = false;
  private materialErrorListener: ((error: unknown) => void) | undefined;
  private streaming?: EcsClusterLodStreamingController;
  private streamingDevice?: Parameters<EcsClusterLodStreamingController['bindGpuDevice']>[0];
  get activeStreaming() {
    return this.streaming;
  }
  get clusterLodStreaming(): EcsClusterLodStreamingController {
    if (!this.kernelSource) throw Error('Streaming requires a kernel scene source');
    if (!this.streaming) {
      const factory = getClusterLodStreamingFactory();
      if (!factory) {
        throw Error(
          'Cluster LOD streaming requires clusterLodStreamingPlugin (@forgeax/engine/render/cluster-lod)',
        );
      }
      const controller = factory(this.kernelSource);
      controller.setActiveMeshUsePredicate((key) => (this.meshToEntities.get(key)?.size ?? 0) > 0);
      if (this.streamingDevice) controller.bindGpuDevice(this.streamingDevice);
      this.streaming = controller;
    }
    return this.streaming;
  }
  setStreamingDevice(assets: KernelAssetApi, onSubmittedWorkDone: () => Promise<void>): void {
    this.streamingDevice = { assets, onSubmittedWorkDone };
    this.streaming?.bindGpuDevice(this.streamingDevice);
  }
  private kernelSource: KernelSceneSource | undefined;
  private kernelOptions: EcsSceneSourceOptions | undefined;
  private assetBridge: EcsAssetBridge | undefined;
  private boundWorld: World | undefined;
  private trChangedQ: ReturnType<World['query']> | undefined;
  private mfChangedQ: ReturnType<World['query']> | undefined;
  private mrChangedQ: ReturnType<World['query']> | undefined;
  // Only the current sync borrows these handles. Propagation reports changes
  // down the hierarchy even when an ancestor alone was edited.
  private readonly windingCandidates = new Set<number>();
  private readonly transformScratch = new Float32Array(16);
  private uniformMoves: UniformMoves | undefined;
  private gtChangedQ: ReturnType<World['query']> | undefined;
  private instChangedQ: ReturnType<World['query']> | undefined;
  private skinChangedQ: ReturnType<World['query']> | undefined;
  private spChangedQ: ReturnType<World['query']> | undefined;
  private layerChangedQ: ReturnType<World['query']> | undefined;
  private visChangedQ: ReturnType<World['query']> | undefined;
  // A changed query cannot report the removal of an optional input.
  private readonly removedInputs = [ShadowParticipation, Layer, Transform, GlobalTransform].map(
    (component) => ({ component, value: 0 }),
  );
  private lastStructEpoch = -1;
  private lastRelEpoch = -1;
  private childOfActiveQ: ReturnType<World['query']> | undefined;
  private childOfDisabledQ: ReturnType<World['query']> | undefined;
  private cachedChildrenRelEpoch = -1;
  private readonly childrenByParent = new Map<number, number[]>();
  private readonly visChangedScratch: EntityHandle[] = [];
  private readonly visQueueScratch: number[] = [];
  private readonly visVisitedScratch = new Set<number>();
  private lastExcl: ReadonlySet<EntityHandle> | undefined;
  private activeWaterFlag = false;
  private animatedWaterFlag = false;
  private surfaceSubsystem:
    | {
        readonly hasSurfaces: boolean;
        readonly hasAnimatedSurfaces?: boolean | undefined;
        syncDraws(
          world: World,
          elapsedSeconds: number,
          upserts: KernelStandardRenderObjectInput[],
          removed: number[],
        ): void;
        clear(): void;
      }
    | undefined;
  private readonly entityMaterialKeyOverrides = new Map<number, Map<number, KernelResourceKey>>();
  private readonly dirtyMaterialOverrideEntities = new Set<number>();
  private clusterLodEnabled = false;
  private virtualShadowMapEnabled = false;
  private readonly clusterLodBypassed = new Set<number>();
  private lastSourceRecoveryRev = 0;
  private lastPvt: readonly [number, number, number] = [0, 0, 0];
  // A rejected delta has already drained change queries and released row IDs.
  // Retain its removals until the source accepts the next publication.
  private pendingHiddenPreparations: Set<EntityHandle> | undefined;
  private rejectedRemovals: readonly number[] | undefined;
  private hasActivePvt = false;
  private retainViewOrigin = false;
  private isDisposed = false;
  private syncStatsState = {
    upserts: 0,
    dirtyTransforms: 0,
    removed: 0,
    trackedEntities: 0,
    fullScan: false,
  };
  constructor(source?: KernelSceneSource, options?: EcsSceneSourceOptions) {
    super();
    this.kernelSource = source;
    this.kernelOptions = options;
    if (source) {
      this.assetBridge = new EcsAssetBridge(source, options?.materialContext);
      this.assetBridge.setStreamingBridge({
        admit: (key, mesh, root, split) =>
          this.clusterLodStreaming.admitMeshRootPack(key, root, mesh, split)?.syntheticRootAsset,
        unloadMesh: (key) => this.streaming?.unloadMesh(key) ?? false,
        resolveActiveMeshKey: (key) => this.streaming?.resolveActiveMeshKey(key),
        getActiveSubmeshMeta: (key) => this.streaming?.getActiveSubmeshMeta(key),
      });
    }
  }
  get namespace() {
    return this.kernelSource?.namespace ?? 'ecs';
  }
  get disposed() {
    return this.isDisposed;
  }
  get supportsScene4Bgl() {
    return this.kernelSource?.supportsScene4Bgl === true;
  }
  get hasInstancedBatches() {
    return this.rows.hasInstancedBatches;
  }
  get lastSyncStats() {
    return this.syncStatsState;
  }
  get lastLodStats() {
    return this.rows.lastLodStats;
  }
  get skinning() {
    return this.skinManager;
  }
  get rawSource() {
    return this.kernelSource;
  }
  get assets() {
    return this.assetBridge;
  }
  get hasUnlitOnlyMaterials() {
    return this.assetBridge?.hasUnlitOnlyMaterials() ?? false;
  }
  get hasSingleLayerMediumMaterials() {
    return this.assetBridge?.hasSingleLayerMediumMaterials() ?? false;
  }
  get singleLayerMediumMaterialCount() {
    return this.assetBridge?.getActiveMediumSurfaceArtifacts().length ?? 0;
  }
  get hasTransmissiveMaterials() {
    return this.activeWaterFlag || (this.assetBridge?.hasTransmissiveMaterials() ?? false);
  }
  get hasTransmissiveGlassMaterials() {
    return this.assetBridge?.hasTransmissiveGlassMaterials() ?? false;
  }
  get hasTransmissionBackMaterials() {
    return this.assetBridge?.hasTransmissionBackMaterials() ?? false;
  }
  get hasRoughTransmissiveMaterials() {
    return this.assetBridge?.hasRoughTransmissiveMaterials() ?? false;
  }
  get hasActiveWater() {
    return (
      this.activeWaterFlag ||
      (this.assetBridge?.hasSurfaceModelMaterials('single-layer-water') ?? false)
    );
  }
  get hasAnimatedWater() {
    return this.activeWaterFlag && this.animatedWaterFlag;
  }
  setHasActiveWater = (v: boolean) => {
    this.activeWaterFlag = v;
  };
  setSurfaceSubsystem = (
    sub:
      | {
          readonly hasSurfaces: boolean;
          readonly hasAnimatedSurfaces?: boolean | undefined;
          syncDraws(
            world: World,
            elapsedSeconds: number,
            upserts: KernelStandardRenderObjectInput[],
            removed: number[],
          ): void;
          clear(): void;
        }
      | undefined,
  ): void => {
    this.surfaceSubsystem = sub;
    this.activeWaterFlag = sub?.hasSurfaces === true;
    this.animatedWaterFlag = sub?.hasAnimatedSurfaces === true;
  };
  hasSurfaceModelMaterials = (model: string): boolean =>
    this.assetBridge?.hasSurfaceModelMaterials(model) ?? false;
  registerSurfaceModelProvider = (provider: CustomSurfaceModelProvider): void => {
    this.assetBridge?.registerSurfaceModelProvider(provider);
  };
  setSurfaceModelBindings = (
    model: string,
    bindings: readonly KernelStandardMaterialCustomBinding[] | undefined,
  ): void => {
    this.assetBridge?.setSurfaceModelBindings(model, bindings);
  };
  resolveMaterialAssetKey(world: World, handle: AssetHandle): KernelResourceKey | undefined {
    return this.assetBridge?.ensureMaterialKey(world, handle);
  }
  resolveMeshAssetKey(world: World, handle: AssetHandle): KernelResourceKey | undefined {
    return this.assetBridge?.ensureMeshKey(world, handle);
  }
  resolveGeneratedTexture(
    registry: unknown,
    handle: AssetHandle,
  ): ResolvedGeneratedEnvTexture | undefined {
    return this.assetBridge?.resolveGeneratedTexture(registry, handle);
  }
  setEntityMaterialKeyOverride = (
    entity: EntityHandle,
    slot: number,
    materialKey: KernelResourceKey | undefined,
  ): void => {
    const eNum = Number(entity);
    if (!Number.isInteger(slot) || slot < 0 || !(eNum > 0)) return;
    let bySlot = this.entityMaterialKeyOverrides.get(eNum);
    const prev = bySlot?.get(slot);
    if (prev === materialKey) return;
    if (materialKey === undefined) {
      if (!bySlot) return;
      bySlot.delete(slot);
      if (bySlot.size === 0) this.entityMaterialKeyOverrides.delete(eNum);
    } else {
      if (!bySlot) {
        bySlot = new Map<number, KernelResourceKey>();
        this.entityMaterialKeyOverrides.set(eNum, bySlot);
      }
      bySlot.set(slot, materialKey);
    }
    this.dirtyMaterialOverrideEntities.add(eNum);
  };
  setMaterialErrorListener = (listener: ((error: unknown) => void) | undefined): void => {
    this.materialErrorListener = listener;
  };
  private emitMaterialAdmissionError(world: World, error: unknown): void {
    this.materialErrorListener?.(error);
    routeWorldError(world, error, { systemName: 'KernelRenderHost.material-admission' });
  }
  registerMesh(i: KernelStandardMeshInput) {
    this.assetBridge?.markManualMesh(i.key);
    return this.kernelSource ? this.kernelSource.ensureMesh(i) : ok(0 as MeshId);
  }
  registerTexture(i: KernelStandardTextureInput) {
    this.assetBridge?.markManualTexture(i.key);
    return this.kernelSource ? this.kernelSource.ensureTexture(i) : ok(0 as TextureId);
  }
  registerMaterial(i: KernelStandardMaterialInput) {
    this.assetBridge?.markManualMaterial(i.key);
    return this.kernelSource ? this.kernelSource.ensureMaterial(i) : ok(0 as MaterialId);
  }
  registerCustomShader(k: KernelResourceKey, c: string, o?: KernelStandardCustomShaderOptions) {
    return this.kernelSource?.registerCustomShader(k, c, o);
  }
  setRenderTargetTextureResolver = (
    fn: ((t: unknown) => KernelResourceKey | undefined) | undefined,
  ) => void this.assetBridge?.setRenderTargetTextureResolver(fn);
  syncPublishedCanvasFrames = (f: readonly PublishedCanvasFrameInput[] | undefined) =>
    void this.assetBridge?.syncPublishedCanvasFrames(f);
  setExternalTextureResolver = (r: unknown) => void this.assetBridge?.setExternalTextureResolver(r);
  bindExternalTextureHost = (h: ExternalTextureSyncHostAdapter | undefined) =>
    void this.assetBridge?.setExternalTextureHost(h);
  bindGpuTextureHost = (h: GpuTextureBakeHostAdapter | undefined) =>
    void this.assetBridge?.setGpuTextureHost(h);
  prepareTextureBakes = () => void this.assetBridge?.prepareTextureBakes();
  setFallbackShaderRegistry = (r: unknown) => void this.assetBridge?.setFallbackShaderRegistry(r);
  consumeUnresolvedVideoErrorCount = (): number =>
    this.assetBridge?.consumeUnresolvedVideoErrorCount() ?? 0;
  hasPendingEncodedTextures = (): boolean => this.assetBridge?.hasPendingEncodedTextures() ?? false;
  getActiveMediumSurfaceArtifact = (): ActiveMediumSurfaceArtifact | undefined =>
    this.assetBridge?.getActiveMediumSurfaceArtifact();
  getActiveMediumSurfaceArtifacts = (): readonly ActiveMediumSurfaceArtifact[] =>
    this.assetBridge?.getActiveMediumSurfaceArtifacts() ?? [];
  get velocityData() {
    return this.rows.velocityData;
  }
  markEntityTeleported(entity: EntityHandle | number): void {
    this.rows.velocityData.markTeleport(Number(entity));
  }
  private seedPreviousVelocityFromSceneRow(eNum: number): void {
    if (this.rows.velocityData.hasEntry(eNum)) return;
    const src = this.kernelSource;
    if (
      !src ||
      typeof src.getObjectId !== 'function' ||
      typeof src.getObjectByObjectId !== 'function'
    ) {
      return;
    }
    const objId = this.resolveMemberObjectSlot(eNum as EntityHandle);
    const oldRow = objId !== undefined && objId > 0 ? src.getObjectByObjectId(objId) : undefined;
    if (oldRow) this.rows.velocityData.seedPreviousMatrix(eNum, oldRow.world, oldRow.offset);
  }
  private hasTransformChain(world: World, entity: EntityHandle): boolean {
    const read = world[worldRead];
    let cur = entity;
    for (let depth = 0; depth < 128; depth++) {
      if (!world.hasComponent(cur, Entity) || !world.hasComponent(cur, Transform)) return false;
      const pRaw = read.getFieldValue(cur, ChildOf, 'parent');
      if (pRaw === undefined || pRaw === ENTITY_NULL_RAW) return true;
      cur = pRaw as EntityHandle;
    }
    return false;
  }
  private isSlabIdentityTrs(slabs: ext.EcsNativeSlabSet, slot: number): boolean {
    const l = slabs.localTransforms.view(slot);
    return (
      l[0] === 0 &&
      l[1] === 0 &&
      l[2] === 0 &&
      l[4] === 0 &&
      l[5] === 0 &&
      l[6] === 0 &&
      l[7] === 1 &&
      l[8] === 1 &&
      l[9] === 1 &&
      l[10] === 1
    );
  }
  private hasSlabTransformAuthority(
    world: World,
    slabs: ext.EcsNativeSlabSet,
    jNum: number,
  ): boolean {
    const read = world[worldRead];
    const autoProp = this.kernelOptions?.autoPropagateTransforms !== false;
    let curNum = jNum;
    for (let depth = 0; depth < 128; depth++) {
      const cur = curNum as EntityHandle;
      if (!world.hasComponent(cur, Entity) || !world.hasComponent(cur, Transform)) return false;
      const slot = slabs.slotOfEntity(curNum);
      if (slot === undefined) return false;
      if (
        !autoProp &&
        world.hasComponent(cur, GlobalTransform) &&
        this.isSlabIdentityTrs(slabs, slot)
      ) {
        return false;
      }
      const pRaw = read.getFieldValue(cur, ChildOf, 'parent');
      if (pRaw === undefined || pRaw === ENTITY_NULL_RAW) return true;
      curNum = Number(pRaw);
    }
    return false;
  }
  private readVelocityJointWorld(
    world: World,
    slabs: ext.EcsNativeSlabSet | undefined,
    canReadSlab: boolean,
    jNum: number,
    out: Float32Array,
  ): void {
    // Only read slab globals when the joint and every ancestor have Transform authority.
    // Pure GlobalTransform joints (whose slab slot holds identity) fall back to ECS world read.
    if (canReadSlab && slabs !== undefined && this.hasSlabTransformAuthority(world, slabs, jNum)) {
      const slot = slabs.slotOfEntity(jNum);
      if (slot !== undefined && slabs.globalTransforms.copyInto(slot, out)) return;
    }
    readWorldMatrixInto(world, jNum, out);
  }
  notifyFrameReceipt = (s: unknown) => {
    const ready = s === 'ready';
    if (this.velocityPrepared) {
      this.velocityPrepared = false;
      this.instanceVelocity?.finish(
        ready,
        (eNum) =>
          !this.rows.velocityData.wasVisitedInCurrentFrame(eNum) &&
          (this.rows.trackedSubmeshes.get(eNum) ?? 0) > 0 &&
          this.rows.hasInstanceRows(eNum),
      );
      this.rows.finishVelocity(ready);
      this.skinManager.finishVelocity(ready);
      this.customVel.finishVelocity(ready);
    }
    if (ready) this.assetBridge?.notifyFrameSubmitted();
  };
  setSkinPalette = (k: KernelResourceKey, m: Float32Array, c?: number): number =>
    this.kernelSource?.setSkinPalette(k, m, c) ?? 0;
  setGpuVertexMeshOverride(eNum: number, k: KernelResourceKey | undefined): void {
    this.rows.setGpuVertexOverride(eNum, k);
    this.rows.velocityData.markDirty(eNum);
  }
  resetVelocityHistory = () => {
    this.velocityPrepared = false;
    this.instanceVelocity?.clear();
    this.rows.resetVelocityHistory();
    this.skinManager.resetVelocity();
    this.customVel.resetHistory();
  };
  setMediumCustomBindings = (b: readonly KernelStandardMaterialCustomBinding[]) =>
    void this.assetBridge?.setMediumCustomBindings(b);
  getTrackedSubmeshCount = (e: unknown): number => this.rows.trackedSubmeshes.get(Number(e)) ?? 0;
  resolveMemberEntityId = (e: EntityHandle, d = 0, i = 0): number | undefined =>
    this.rows.resolveMemberEntityId(Number(e), d, i);
  resolveMemberObjectSlot = (e: EntityHandle, d = 0, i = 0): number | undefined => {
    const id = this.rows.resolveMemberEntityId(Number(e), d, i);
    return id === undefined ? undefined : this.kernelSource?.getObjectId(id);
  };
  getMeshLocalAabb = (k: number) => this.assetBridge?.getMeshLocalAabb(k);
  getMeshSubmeshMeta = (k: number): readonly EcsMeshSubmeshMeta[] | undefined =>
    this.assetBridge?.getMeshSubmeshMeta(k);
  extractView = (world: World, options: ExtractWorldToKernelOptions): ExtractedKernelWorldView =>
    extractWorldViewToKernel(world, options);
  private singleRigidMaterial(
    entity: number,
    materials: readonly (AssetHandle | undefined)[],
    skinned: boolean,
  ) {
    if (skinned || materials.length !== 1 || this.deformation.getDeformedMeshInfo(entity))
      return undefined;
    return materials[0];
  }
  prepareEntityResources(world: World, entity: EntityHandle, prewarm = false): boolean {
    if (this.kernelOptions?.autoSyncAssets === false || !this.assetBridge) return false;
    const [fr, rr] = [world.get(entity, MeshFilter), world.get(entity, MeshRenderer)];
    if (!fr.ok || !rr.ok || !(Number(fr.value.assetHandle) > 0)) return false;
    const meshKey = Number(fr.value.assetHandle);
    const single = this.singleRigidMaterial(
      Number(entity),
      rr.value.materials,
      world.hasComponent(entity, Skin),
    );
    if (!this.assetBridge.syncMeshForDraw(world, fr.value.assetHandle, single).ok) return false;
    const { matKeys, rawMatKeys } = this.resolveSubmeshMaterials(
      world,
      entity,
      fr.value.assetHandle,
      meshKey,
      rr.value.materials,
      true,
      false,
    );
    const meshes = this.prepareMaterialLayouts(world, meshKey, matKeys, rawMatKeys);
    if (!meshes) return false;
    this.assetBridge.ensureMeshLodChain(world, meshKey);
    if (prewarm && this.kernelSource) {
      for (let slot = 0; slot < matKeys.length; slot++) {
        const primary = matKeys[slot],
          mesh = meshes[slot];
        if (!primary || !mesh) continue;
        const extra = this.assetBridge.getExtraPassMaterialKeys(rawMatKeys[slot] ?? 0);
        this.kernelSource.prepareSurfacePipelines(mesh, primary, extra);
      }
    }
    return true;
  }
  private prepareMaterialLayouts(
    world: World,
    meshKey: number,
    matKeys: readonly KernelResourceKey[],
    rawMatKeys: readonly number[],
  ) {
    const bridge = this.assetBridge;
    if (!bridge) return undefined;
    const meshes: KernelResourceKey[] = [];
    for (let slot = 0; slot < matKeys.length; slot++) {
      // Empty slots defer the default until the first draw. A refused
      // authored slot, including a still-live older revision, is not ready.
      const raw = rawMatKeys[slot] ?? 0;
      if (raw > 0 && (!matKeys[slot] || bridge.isPendingMaterialAdmission(raw))) return undefined;
      if (!matKeys[slot]) continue;
      const mesh = bridge.resolveSubmeshMeshKey(world, meshKey, meshKey, raw, true);
      if (!mesh) return undefined;
      meshes[slot] = mesh;
    }
    return meshes;
  }
  scopeMeshKey = (meshKey: number): KernelResourceKey => this.scopeResidentMesh(meshKey, false);
  private scopeResidentMesh(meshKey: number, positionOnly: boolean): KernelResourceKey {
    return this.kernelSource
      ? this.kernelSource.scopeKey(
          this.streaming?.resolveActiveMeshKey(meshKey) ??
            this.assetBridge?.resolveResidentMeshKey(meshKey, positionOnly) ??
            meshKey,
        )
      : meshKey;
  }
  hasClusterLodMesh = (meshKey: number): boolean =>
    this.assetBridge?.hasClusterLodMesh(meshKey) ?? false;
  get activeStencilRef(): number | undefined {
    return this.assetBridge?.getActiveStencilRef();
  }
  entityNumOfRow(rowId: number): number | undefined {
    return this.rows.entityNumOfRow(rowId);
  }
  resolveEntityForObjectId(objectId: number): EntityHandle | null {
    const row = this.kernelSource?.getEntityIdForObjectId(objectId);
    if (row === undefined) return null;
    return (this.rows.entityNumOfRow(row) as EntityHandle | undefined) ?? null;
  }
  getEntityRenderObjectId(eNum: number, section = 0): number | undefined {
    const subs = this.rows.trackedSubmeshes.get(eNum) ?? 0;
    if (section < 0 || section >= subs || this.rows.isInstancedLodEntity(eNum)) return undefined;
    const r0 = this.rows.rowIds.get(eNum, section, 0);
    if (r0 === undefined || this.rows.rowIds.get(eNum, 0, 1) !== undefined) return undefined;
    type RowsMap = ReadonlyMap<number, { readonly objectId: number }>;
    return (
      this.kernelSource as { readonly internalObjects?: { readonly rows?: RowsMap } } | undefined
    )?.internalObjects?.rows?.get(r0)?.objectId;
  }
  resolveMaterialTextureId(
    world: World,
    renderer: KernelStandardSceneRenderer,
    texVal: import('@forgeax/engine-types').MaterialTextureValue,
    materialHandle: number,
  ): TextureId | undefined {
    const k = this.assetBridge?.resolveMaterialTexture(world, texVal, materialHandle);
    return k === undefined || !this.kernelSource
      ? undefined
      : (renderer.getTextureId?.(this.kernelSource.scopeKey(k)) ?? renderer.getTextureId?.(k));
  }
  resolveTextureAssetId(
    world: World,
    renderer: KernelStandardSceneRenderer,
    h: AssetHandle,
  ): TextureId | undefined {
    const k = this.assetBridge?.ensureTexture(world, h);
    return k === undefined || !this.kernelSource
      ? undefined
      : (renderer.getTextureId?.(this.kernelSource.scopeKey(k)) ?? renderer.getTextureId?.(k));
  }
  private updateVelocityPlanes(view: {
    readonly viewProj: Float32Array;
    readonly width: number;
    readonly height: number;
  }) {
    const { viewProj, width, height } = view;
    const vp = this.velocityVp;
    vp.set(viewProj);
    // Guard both edges for the sample jitter and raster coverage.
    for (let i = 0; i < 16; i += 4) {
      vp[i] = ((viewProj[i] as number) * width) / (width + 4);
      vp[i + 1] = ((viewProj[i + 1] as number) * height) / (height + 4);
    }
    extractFrustumPlanes(vp, this.velocityPlanes);
  }
  private resolveVelocityTraversalPlan(
    world: World,
    movingOnly: boolean,
    gpuDriven: boolean,
    emitMaterialClassification: boolean,
    occludeStaticDepth: boolean,
  ): {
    readonly unsyncedWorldEdits: boolean;
    readonly effectiveMovingOnly: boolean;
    readonly fullScan: boolean;
    readonly targetEntries: Iterable<[number, SlabRenderableEntry]>;
  } {
    const read = world[worldRead];
    const unsyncedWorldEdits = this.rows.velocityData.hasUnsyncedEpochs(
      read.getComponentEpoch(Transform),
      read.getComponentEpoch(GlobalTransform),
      read.getComponentEpoch(Instances),
      world.getStructureEpoch(),
    );
    const effectiveMovingOnly =
      movingOnly && !gpuDriven && !emitMaterialClassification && !occludeStaticDepth;
    const fullScan =
      !effectiveMovingOnly ||
      this.rows.velocityData.needsFullScan ||
      unsyncedWorldEdits ||
      gpuDriven ||
      emitMaterialClassification;
    const targetEntries: Iterable<[number, SlabRenderableEntry]> =
      effectiveMovingOnly && !fullScan
        ? this.rows.velocityData.collectActiveEntries(this.entities, (push) =>
            this.skinManager.forEachTrackedEntity(push),
          )
        : this.entities;
    return { unsyncedWorldEdits, effectiveMovingOnly, fullScan, targetEntries };
  }
  private readVelocityEntityMatrix(
    world: World,
    src: KernelSceneSource,
    slabs: ext.EcsNativeSlabSet | undefined,
    eNum: number,
    mat: Float32Array,
  ): Float32Array | undefined {
    if (!world.hasComponent(eNum as EntityHandle, Entity)) return undefined;
    // A published scene row must use its committed world matrix so the
    // velocity pass matches color depth without ULP drift.
    if (slabs || !this.rows.hasInstanceRows(eNum)) {
      const slot = slabs?.slotOfEntity(eNum);
      const objectId =
        slabs && slot !== undefined
          ? (slabs.hierarchy.view(slot)[1] ?? 0)
          : (this.resolveMemberObjectSlot(eNum as EntityHandle) ?? 0);
      const row = objectId > 0 ? src.getObjectByObjectId(objectId) : undefined;
      if (row) {
        for (let i = 0; i < 16; i++) mat[i] = row.world[row.offset + i] as number;
        return mat;
      }
    }
    readWorldMatrixInto(world, eNum, mat);
    if (this.hasActivePvt) {
      mat[12] = (mat[12] ?? 0) + this.lastPvt[0];
      mat[13] = (mat[13] ?? 0) + this.lastPvt[1];
      mat[14] = (mat[14] ?? 0) + this.lastPvt[2];
    }
    return mat;
  }
  collectVelocityDraws(
    getMeshRec: (k: KernelResourceKey) => VelocityMeshRecordInput | undefined,
    assets?: SkinVelBufferApi,
    supportsCompute = true,
    activeClusterLodEnabled = false,
    gpuDriven = false,
    emitMaterialClassification = false,
    instanceViewProj?: Float32Array,
    occludeStaticDepth = false,
    view?: { readonly viewProj: Float32Array; readonly width: number; readonly height: number },
    movingOnly = false,
  ): SceneVelocityDrawItem[] {
    const [src, world, ab, mat] = [
      this.kernelSource,
      this.boundWorld,
      this.assetBridge,
      new Float32Array(16),
    ];
    if (!src || !world) return [];
    this.velocityPrepared = true;
    const reg = (world as unknown as { readonly assets?: KernelAssetBridgeRegistryLike }).assets;
    const slabs =
      src.supportsScene4Bgl && !this.hasActivePvt ? ext.getWorldNativeSlabs(world) : undefined;
    this.frameMaterials.clear();
    const readMaterial = (h: number) => this.velocityMaterial(world, ab, h)?.asset;
    const admittedCull = (eNum: number, submesh: number) => {
      const id = this.rows.resolveMemberEntityId(eNum, submesh);
      return id === undefined ? undefined : src.getObjectCullMode(id);
    };
    const planes = this.prepareVelocityFrustumPlanes(instanceViewProj, view);
    // Shader imports can change between collections without a material revision.
    // Share both hits and misses only during this synchronous traversal.
    let programs: VelocityPrograms | undefined;
    const plan = this.resolveVelocityTraversalPlan(
      world,
      movingOnly,
      gpuDriven,
      emitMaterialClassification,
      occludeStaticDepth,
    );
    const canReadSlabJoints =
      slabs !== undefined && this.slabsFlushedThisSync && !plan.unsyncedWorldEdits;
    const draws = this.rows.collectVelocityDraws(
      plan.targetEntries,
      (eNum) => this.readVelocityEntityMatrix(world, src, slabs, eNum, mat),
      (k) => (typeof k === 'number' ? this.scopeResidentMesh(k, true) : src.scopeKey(k)),
      getMeshRec,
      assets
        ? {
            manager: this.skinManager,
            assets,
            supportsCompute,
            preViewTranslation: this.hasActivePvt ? this.lastPvt : undefined,
            readJointWorld: (jNum, out) =>
              this.readVelocityJointWorld(world, slabs, canReadSlabJoints, jNum, out),
          }
        : undefined,
      ab && assets && reg
        ? (eNum, entry, mode) => {
            programs ??= new Map();
            return this.resolveEntityCustomVelocity(
              world,
              reg,
              ab,
              assets,
              supportsCompute,
              eNum,
              entry,
              mode,
              programs,
            );
          }
        : undefined,
      activeClusterLodEnabled && ab
        ? (eNum, entry) =>
            ab.hasClusterLodMesh(entry.meshHandle) ? this.getEntityRenderObjectId(eNum) : undefined
        : undefined,
      ab
        ? this.buildVelocityExtra(
            src,
            world,
            ab,
            reg,
            gpuDriven,
            emitMaterialClassification,
            activeClusterLodEnabled,
            readMaterial,
            admittedCull,
            view !== undefined,
          )
        : undefined,
      (eNum, base, settling) =>
        this.resolveEntityVelocityInstances(
          world,
          src,
          eNum,
          base,
          assets,
          activeClusterLodEnabled,
          planes,
          occludeStaticDepth,
          plan.effectiveMovingOnly,
          settling === true,
        ),
      {
        movingOnly: plan.effectiveMovingOnly,
        fullScan: plan.fullScan,
        didInstanceMove: (eNum) => this.instanceVelocity?.didLastPrepareMove(eNum) === true,
      },
    );
    this.frameMaterials.clear();
    return draws;
  }
  private prepareVelocityFrustumPlanes(
    instanceViewProj: Float32Array | undefined,
    view:
      | { readonly viewProj: Float32Array; readonly width: number; readonly height: number }
      | undefined,
  ): Float32Array | undefined {
    if (view) this.updateVelocityPlanes(view);
    if (!instanceViewProj) return undefined;
    this.instancePlanes ??= new Float32Array(24);
    extractFrustumPlanes(instanceViewProj, this.instancePlanes);
    return this.instancePlanes;
  }
  private resolveEntityVelocityInstances(
    world: World,
    src: KernelSceneSource,
    eNum: number,
    base: SceneVelocityDrawItem,
    assets: SkinVelBufferApi | undefined,
    activeClusterLodEnabled: boolean,
    planes: Float32Array | undefined,
    occludeStaticDepth: boolean,
    effectiveMovingOnly: boolean,
    settling: boolean,
  ) {
    if (base.currJointsBuf !== undefined || !this.rows.hasInstanceRows(eNum)) return undefined;
    const transforms = readRenderArrayView(world, eNum as EntityHandle, Instances, 'transforms');
    if (!transforms) return undefined;
    this.instanceVelocity ??= new InstanceVelocity();
    const entry = activeClusterLodEnabled ? this.entities.get(eNum) : undefined;
    if (!entry || !this.requiresClusterInstanceRows(entry.meshHandle)) {
      const bounds =
        planes && assets && base.motionValid && !base.customSurfaceVelocity
          ? this.instanceDepthBounds(src, eNum)
          : undefined;
      return this.instanceVelocity.prepare(
        eNum,
        base,
        transforms,
        assets,
        bounds,
        planes,
        occludeStaticDepth,
        effectiveMovingOnly,
        effectiveMovingOnly && settling,
      );
    }
    return this.collectClusterMembers(src, eNum, base, Math.floor(transforms.length / 16));
  }
  private buildVelocityExtra(
    src: KernelSceneSource,
    world: World,
    ab: EcsAssetBridge,
    reg: KernelAssetBridgeRegistryLike | undefined,
    gpuDriven: boolean,
    emitMaterialClassification: boolean,
    activeClusterLodEnabled: boolean,
    readMaterial: (h: number) => MaterialAsset | undefined,
    admittedCull: (eNum: number, submesh: number) => GPUCullMode | undefined,
    hasView: boolean,
  ) {
    return buildBridgeVelocityEntityExtra({
      writeAllStaticVelocity: gpuDriven,
      outsideView: hasView
        ? (eNum, entry, model) => this.isVelocityEntityOutsideView(src, eNum, entry, model)
        : undefined,
      emitMaterialClassification,
      isNonSurfaceMesh: (mh) => ab.isNonSurfaceMeshTopology(mh),
      readMaterial,
      admittedCull,
      isSingleLayerMedium: isSingleLayerMediumMaterialAsset,
      resolveOpaqueSubmeshRanges: (eNum, entry, currModel, isSkinned) =>
        resolveOpaqueVelocitySubmeshRanges(
          ab.getMeshSubmeshMeta(entry.meshHandle),
          ab.getMeshDefaultMaterials(entry.meshHandle) as
            | readonly (number | undefined)[]
            | undefined,
          entry.materialHandles,
          readMaterial,
          isSingleLayerMediumMaterialAsset,
          activeClusterLodEnabled &&
            (ab.hasClusterLodMesh(entry.meshHandle) || src.hasMeshClusterLod?.(entry.meshHandle))
            ? (section) => this.getEntityRenderObjectId(eNum, section)
            : undefined,
          (submesh) => admittedCull(eNum, submesh),
          currModel,
          isSkinned,
        ),
      hasUntrackedDisp: hasMaterialValuesUntrackedDisplacement,
      hasFinishHook: (m) => customSurfaceDefinesFinishHook(m, reg?.shaderRegistry),
      resolveLodChain: (eNum, meshHandle) => {
        if (this.clusterLodBypassed.has(eNum)) return undefined;
        const activeMeshKeys = this.rows.lodTracker.getActiveMeshKeys(eNum);
        const chain = activeMeshKeys ? ab.resolveMeshLodChain(world, meshHandle) : undefined;
        if (!activeMeshKeys || !chain) return undefined;
        const allMeshKeys = [meshHandle];
        for (const lv of chain.levels) if (lv.meshKey !== undefined) allMeshKeys.push(lv.meshKey);
        return { allMeshKeys, activeMeshKeys };
      },
    });
  }
  private isVelocityEntityOutsideView(
    src: KernelSceneSource,
    eNum: number,
    entry: { readonly meshHandle: number; readonly materialHandles: readonly number[] },
    model: Float32Array,
  ): boolean {
    // A batch has an independent transform stream. A section or LOD
    // can have its own bounds and material. Only test an ordinary row.
    if (
      entry.materialHandles.length > 1 ||
      this.rows.trackedSubmeshes.get(eNum) !== 1 ||
      this.rows.hasInstanceRows(eNum) ||
      this.rows.lodTracker.hasEntity(eNum)
    )
      return false;
    const id = this.rows.rowIds.get(eNum, 0, 0);
    const row = id === undefined ? undefined : src.internalObjects?.rows?.get(id);
    if (!row || row.skinned || (row.objFlags & OBJ_FLAG_FRUSTUM_CULLED) === 0) return false;
    const b = row.localBoundsMin,
      c = row.localBoundsMax;
    if (
      !b ||
      !c ||
      !(b[0] <= c[0] && b[1] <= c[1] && b[2] <= c[2]) ||
      !Number.isFinite(b[0] + b[1] + b[2] + c[0] + c[1] + c[2])
    )
      return false;
    return !testLocalAabbAgainstFrustumCpu(
      b[0],
      b[1],
      b[2],
      c[0],
      c[1],
      c[2],
      model,
      0,
      this.velocityPlanes,
    );
  }
  private instanceDepthBounds(src: KernelSceneSource, eNum: number) {
    const slot = this.resolveMemberObjectSlot(eNum as EntityHandle);
    const row = slot === undefined ? undefined : src.getObjectByObjectId(slot);
    if (!row || !(row.objFlags & OBJ_FLAG_FRUSTUM_CULLED)) return undefined;
    const entry = this.entities.get(eNum);
    return entry && this.getMeshLocalAabb(entry.meshHandle);
  }
  private collectClusterMembers(
    src: KernelSceneSource,
    eNum: number,
    base: SceneVelocityDrawItem,
    count: number,
  ) {
    const rowAt = (ordinal: number, draw: number) => {
      const id = this.rows.rowIds.get(eNum, draw, ordinal);
      const objectId = id === undefined ? undefined : src.getObjectId(id);
      return objectId === undefined ? undefined : src.getObjectByObjectId(objectId);
    };
    // Emitted draw indices may differ from mesh sections (extra passes or missing slots).
    const sections = new Map<number, number>();
    const emitted = this.rows.trackedSubmeshes.get(eNum) ?? 0;
    for (let draw = 0; draw < emitted; draw++) {
      const row = rowAt(0, draw);
      if (row && !sections.has(row.submeshStart)) sections.set(row.submeshStart, draw);
    }
    const poses = this.instanceVelocity?.prepareRetained(eNum, base, count, (i) => rowAt(i, 0));
    return {
      count,
      resolveDraw: (ordinal: number, section: number) => {
        const draw = sections.get(section);
        const pose = poses?.[ordinal];
        if (draw === undefined || !pose) return undefined;
        const row = rowAt(ordinal, draw);
        if (!row) return undefined;
        return {
          ...base,
          objectId: row.objectId,
          cullMode: src.getObjectCullMode(row.entityId) ?? base.cullMode,
          currModel: pose.currModel,
          prevModel: pose.prevModel,
          writeVelocity: base.writeVelocity || pose.moved,
        };
      },
    };
  }

  private velocityMaterial(world: World, ab: EcsAssetBridge | undefined, h: number) {
    const facts = this.frameMaterials;
    if (!facts.has(h)) facts.set(h, ab?.materialCache.read(world, h as AssetHandle));
    return facts.get(h);
  }

  private resolveEntityCustomVelocity(
    world: World,
    reg: KernelAssetBridgeRegistryLike,
    ab: EcsAssetBridge,
    assets: SkinVelBufferApi,
    supportsCompute: boolean,
    eNum: number,
    entry: SlabRenderableEntry,
    mode: 'rigid' | 'skinned',
    programs: VelocityPrograms,
  ): VelocityCustomSurfaceResolution | undefined {
    const matH = entry.materialHandles[0] ?? 0;
    const asset = matH > 0 ? this.velocityMaterial(world, ab, matH)?.asset : undefined;
    if (asset && !programs.has(asset)) {
      programs.set(asset, ab.resolveCustomVelocityProgram(reg, asset));
    }
    // Clear any previous program even for rigid materials. A replacement
    // invalidates history, but it needs no mesh readers or packing callbacks.
    const prog = asset ? programs.get(asset) : undefined;
    if (prog === undefined) return this.customVel.clearEntityProgram(eNum);
    return resolveBridgeEntityCustomVelocity({
      customVel: this.customVel,
      reg,
      expandClusterLodMesh: ab.expandClusterLodMesh,
      prog,
      cachedValues: asset?.values,
      assets,
      supportsCompute,
      eNum,
      matHandle: matH,
      meshHandle: entry.meshHandle,
      mode,
      getAttrWindow: (m, k) =>
        meshAttributeWindow(m, k as keyof import('@forgeax/engine-types').MeshAsset['attributes']),
      copyNormal: (m) => {
        const n = copyMeshAttribute(m, 'normal');
        return n instanceof Float32Array ? n : undefined;
      },
      buildVb: buildKernelCustomVelocityVb,
    });
  }
  private ensureSlabChain(
    world: World,
    slabs: ext.EcsNativeSlabSet,
    entity: EntityHandle,
    forceTopology = true,
  ): number {
    const num = Number(entity);
    const existing = slabs.slotOfEntity(num);
    if (!forceTopology && existing !== undefined) return existing;
    const pRaw = world[worldRead].getFieldValue(entity, ChildOf, 'parent');
    const pSlot =
      pRaw !== undefined &&
      pRaw !== ENTITY_NULL_RAW &&
      world.hasComponent(pRaw as EntityHandle, Entity)
        ? this.ensureSlabChain(world, slabs, pRaw as EntityHandle, forceTopology)
        : ext.ECS_INVALID_SLAB_SLOT;
    const existed = existing !== undefined;
    const slot = slabs.ensureEntitySlot(num, undefined, pSlot);
    if (!existed && world.hasComponent(entity, Transform)) {
      const read = world[worldRead];
      if (
        read.copyArray(entity, Transform, 'pos', poseLocal.pos) === 3 &&
        read.copyArray(entity, Transform, 'quat', poseLocal.quat) === 4 &&
        read.copyArray(entity, Transform, 'scale', poseLocal.scale) === 3
      ) {
        slabs.writeLocalTrs(slot, poseLocal.pos, poseLocal.quat, poseLocal.scale);
      } else {
        const tr = world.get(entity, Transform);
        if (tr.ok) slabs.writeLocalTrs(slot, tr.value.pos, tr.value.quat, tr.value.scale);
      }
    }
    return slot;
  }
  private buildSkinBoneBindings(
    world: World,
    slabs: ext.EcsNativeSlabSet,
    joints: readonly number[],
    off: number,
    ibms: Float32Array,
  ): ext.EcsSkinBoneBinding[] {
    return joints.map((raw, j) => {
      const je = raw as EntityHandle;
      const io = j * 16;
      return {
        boneTransformSlot: world.hasComponent(je, Entity)
          ? this.ensureSlabChain(world, slabs, je)
          : ext.ECS_INVALID_SLAB_SLOT,
        rootInvSlot: ext.ECS_INVALID_SLAB_SLOT,
        dstJointIndex: off + j,
        invBindMatrix: io + 16 <= ibms.length ? ibms.subarray(io, io + 16) : ID_MAT4,
      };
    });
  }
  private resolveSkinBinding(
    world: World,
    slabs: ext.EcsNativeSlabSet,
    entity: EntityHandle,
  ): KernelResolvedSkin {
    const src = this.kernelSource;
    if (!src) return KERNEL_NO_SKIN;
    const eNum = Number(entity);
    const skinComp = (world.components.resolve(Skin.name) as typeof Skin | undefined) ?? Skin;
    const hasSkinComp = world.hasComponent(entity, skinComp);
    if (!hasSkinComp && !this.kernelOptions?.resolveSkin && !this.skinManager.hasEntity(eNum)) {
      return KERNEL_NO_SKIN;
    }
    const custom = this.kernelOptions?.resolveSkin?.(entity, world);
    const r = world[worldRead];
    let jointsHaveTr = true;
    let info: ReturnType<typeof readSkinMembership>;
    const reg = (world as { readonly assets?: SnapReader }).assets;
    if (hasSkinComp) {
      const skeleton = Number(r.getFieldValue(entity, skinComp, 'skeleton') ?? 0);
      const skinJoints = readRenderArrayView(world, entity, skinComp, 'joints');
      if (skeleton > 0 && skinJoints?.length) {
        const affinePoint = Boolean(r.getFieldValue(entity, skinComp, 'affinePoint'));
        const dualQuaternion = Boolean(r.getFieldValue(entity, skinComp, 'dualQuaternion'));
        for (let i = 0; i < skinJoints.length; i++) {
          if (!this.hasTransformChain(world, skinJoints[i] as EntityHandle)) {
            jointsHaveTr = false;
            break;
          }
        }
        if (custom === undefined) {
          const reused = this.skinManager.tryReuseEntityBinding(
            eNum,
            src.supportsScene4Bgl && jointsHaveTr,
            skeleton,
            affinePoint,
            dualQuaternion,
            skinJoints,
            reg,
            this.hasActivePvt,
          );
          if (reused !== undefined) return reused;
        }
        info = { skeleton, affinePoint, dualQuaternion, joints: skinJoints };
      }
    }
    const autoPropagated = this.kernelOptions?.autoPropagateTransforms !== false;
    const binding = this.skinManager.resolveEntityBinding({
      eNum,
      supportsScene4Bgl: src.supportsScene4Bgl && jointsHaveTr,
      custom,
      info,
      reg,
      allocateSkinRange: (jc) => src.allocateSkinRange(jc),
      releaseSkinRange: (off, jc) => src.releaseSkinRange(off, jc),
      bindSlabJoints: (slabKey, joints, off, ibms) =>
        slabs.setEntitySkinBindings(
          slabKey,
          this.buildSkinBoneBindings(world, slabs, joints, off, ibms),
        ),
      clearSlabJoints: (slabKey) => slabs.setEntitySkinBindings(slabKey, []),
      readJointWorld: (jNum, out) => readWorldMatrixInto(world, jNum, out, autoPropagated),
      localSpaceOnPvt: this.hasActivePvt,
    });
    // World joints already contain the mesh transform. The identity row becomes
    // just the view translation at publication. Apply it after blending as a point.
    return binding;
  }
  private clearTrackedEntity(
    world: World,
    eNum: number,
    slabs: ext.EcsNativeSlabSet,
    removed: number[],
  ): void {
    const rep = getReplicaMaterialSlotResolver(world)?.(eNum, 0);
    this.slotDiagnostics.forgetEntity(rep?.sourceEntity ?? eNum);
    this.slotDiagnostics.forgetEntity(eNum);
    this.clusterLodBypassed.delete(eNum);
    const slot = slabs.slotOfEntity(eNum);
    if (slot !== undefined) {
      slabs.setTopology(slot, slabs.hierarchy.view(slot)[0] ?? ext.ECS_INVALID_SLAB_SLOT, 0);
    }
    this.instanceVelocity?.remove(eNum);
    this.rows.clearEntity(eNum, removed, (rid) => slabs.removeEntity(-rid));
    this.skinManager.removeEntity(eNum);
  }
  syncSubsurfaceProfileSlots(world: World, keys: readonly number[]): void {
    const ab = this.assetBridge;
    if (!ab) return;
    if (ab.syncSubsurfaceProfileSlots(world, keys) && this.boundWorld === world) {
      const affected = new Set<number>();
      for (const mk of ab.consumeReplacedMaterialKeys() ?? []) {
        for (const eNum of this.materialToEntities.get(mk) ?? []) affected.add(eNum);
      }
      if (affected.size) this.reupsertEntities(world, affected);
    }
  }
  extractSubsurfaceProfiles(world: World): readonly SubsurfaceProfileEntry[] {
    const handles = new Set<number>();
    for (const mk of this.materialUse.materials()) if (mk > 0) handles.add(mk);
    const assets = (world as unknown as { readonly assets?: MaterialSnapshotReaderLike }).assets;
    const q = world.query({ read: [MeshRenderer] });
    if (q.ok)
      q.value.forEach((r) => {
        const mats = r.get(MeshRenderer).materials;
        for (const m of mats) if (Number(m) > 0) handles.add(Number(m));
        if (mats.length === 0 && assets !== undefined && world.hasComponent(r.entity, MeshFilter)) {
          const mf = world.get(r.entity, MeshFilter);
          if (mf.ok && Number(mf.value.assetHandle) > 0) {
            const snap = assets.snapshot?.(mf.value.assetHandle);
            if (snap?.ok) {
              try {
                const mesh = snap.value.read<{
                  readonly kind?: string;
                  readonly materialSlots?: readonly { readonly defaultMaterial?: number }[];
                }>(Number(mf.value.assetHandle));
                if (mesh.ok && mesh.value.kind === 'mesh') {
                  for (const slot of mesh.value.materialSlots ?? []) {
                    if (slot.defaultMaterial !== undefined && Number(slot.defaultMaterial) > 0)
                      handles.add(Number(slot.defaultMaterial));
                  }
                }
              } finally {
                snap.value.dispose();
              }
            }
          }
        }
      });
    return collectKernelSubsurfaceProfiles(assets, handles, MaterialChainSnapshotCache);
  }
  private resolveSubmeshMaterials(
    world: World,
    entity: EntityHandle,
    meshHandle: AssetHandle,
    meshKey: number,
    rawMats: readonly (AssetHandle | undefined)[],
    preparing: boolean,
    isSkinned: boolean,
    mirrored = false,
  ): { readonly matKeys: KernelResourceKey[]; readonly rawMatKeys: number[] } {
    const eNum = Number(entity);
    const deform = this.deformation.getDeformedMeshInfo(eNum);
    const base = resolveBridgeSubmeshMaterials({
      world,
      entityNum: eNum,
      meshHandle,
      meshKey,
      renderMeshKey: deform?.key ?? meshKey,
      rawMats,
      preparing,
      isSkinned,
      isInterleavedDynamic: deform !== undefined,
      mirrored,
      forceVc: deform?.hasVertexColors === true,
      autoSyncAssets: this.kernelOptions?.autoSyncAssets !== false,
      meshPrepared: true,
      assetBridge: this.assetBridge,
      kernelSource: this.kernelSource,
      slotDiagnostics: this.slotDiagnostics,
      replicaResolver: getReplicaMaterialSlotResolver(world),
      emitError: (err) => this.emitMaterialAdmissionError(world, err),
    });
    const overrides = this.entityMaterialKeyOverrides.get(eNum);
    if (!overrides || overrides.size === 0) return base;
    const matKeys = [...base.matKeys];
    for (let i = 0; i < matKeys.length; i++) {
      const ov = overrides.get(i);
      if (ov !== undefined) matKeys[i] = ov;
    }
    return { matKeys, rawMatKeys: base.rawMatKeys };
  }
  private resolveDiscreteLodChainActive(
    eNum: number,
    meshKey: number,
    hasInst: boolean,
    isSkinned: boolean,
    rawMatKeys: readonly number[],
    worldMatrix: Float32Array,
  ): boolean {
    const raw =
      this.kernelOptions?.autoSyncAssets !== false &&
      (this.assetBridge?.hasMeshLodChain(meshKey) ?? false);

    const bypass =
      raw &&
      this.clusterLodEnabled &&
      !hasInst &&
      !isSkinned &&
      rawMatKeys.length > 0 &&
      rawMatKeys.every((key) => key > 0 && this.assetBridge?.isClusterLodEligibleMaterial(key)) &&
      (this.assetBridge?.hasClusterLodMesh(meshKey) ?? false) &&
      isRigidUniformPositiveScaleMatrix(worldMatrix);
    if (bypass) this.clusterLodBypassed.add(eNum);
    else this.clusterLodBypassed.delete(eNum);
    return raw && !bypass;
  }
  private requiresInstanceRows(
    meshKey: number,
    hasInstances: boolean,
    castShadow: boolean,
  ): boolean {
    if (!hasInstances) return false;
    // Virtual raster reads scene rows directly. Its instance index identifies a
    // dirty window, so a spatial batch cannot supply the member transforms.
    if (this.virtualShadowMapEnabled && castShadow) return true;
    return this.requiresClusterInstanceRows(meshKey);
  }
  private requiresClusterInstanceRows(meshKey: number): boolean {
    // Depth and velocity must follow per-member cluster cuts. VSM alone can keep velocity batched.
    return (
      this.clusterLodEnabled &&
      (this.hasClusterLodMesh(meshKey) || this.kernelSource?.hasMeshClusterLod?.(meshKey) === true)
    );
  }
  private retryHiddenPreparations(
    world: World,
    pending: ReadonlySet<EntityHandle>,
    emitted: ReadonlySet<number>,
    vis: ReturnType<typeof resolveVisibility>,
    excl: ReadonlySet<EntityHandle> | undefined,
  ): void {
    for (const entity of pending) {
      if (
        emitted.has(Number(entity)) ||
        world.hasComponent(entity, Disabled) ||
        !world.hasComponent(entity, MeshRenderer) ||
        !world.hasComponent(entity, MeshFilter)
      )
        continue;
      this.shouldEmitStandardMesh(world, entity, vis, excl, true);
    }
  }

  private shouldEmitStandardMesh(
    world: World,
    entity: EntityHandle,
    vis: ReturnType<typeof resolveVisibility>,
    excl: ReadonlySet<EntityHandle> | undefined,
    prepareHidden = false,
  ): boolean {
    if (
      excl?.has(entity) ||
      world.hasComponent(entity, Points) ||
      world.hasComponent(entity, Lines)
    ) {
      return false;
    }
    if (vis.effective(entity) !== 'hidden') return true;
    // A loading-only mesh requests the actual surface pipeline without a scene row.
    // Read the flag directly so ordinary hidden entities allocate no material array.
    if (
      prepareHidden &&
      world[worldRead].getFieldValue(entity, MeshRenderer, 'preparePipelines') === 1
    ) {
      if (!this.prepareEntityResources(world, entity, true)) {
        this.pendingHiddenPreparations ??= new Set();
        this.pendingHiddenPreparations.add(entity);
      }
    }
    return false;
  }
  private submitEntityRows(
    world: World,
    slabs: ext.EcsNativeSlabSet,
    entity: EntityHandle,
    eNum: number,
    meshHandle: AssetHandle,
    meshKey: number,
    rawMats: readonly (AssetHandle | undefined)[],
    matKeys: KernelResourceKey[],
    rawMatKeys: number[],
    worldMatrix: Float32Array,
    skin: KernelResolvedSkin,
    isSkinned: boolean,
    instVal:
      | {
          transforms: Float32Array;
          colors: Float32Array;
          numCustomDataFloats: number;
          customData: Float32Array;
          randomSeed: number;
        }
      | undefined,
    nonSurface: boolean,
    mirrored: boolean,
    cast: number | undefined,
    layer: number | undefined,
    upserts: KernelStandardRenderObjectInput[],
    removed: number[],
  ): void {
    const read = world[worldRead];
    const instOk = instVal !== undefined;
    const hasLodChain = this.resolveDiscreteLodChainActive(
      eNum,
      meshKey,
      instOk,
      isSkinned,
      rawMatKeys,
      worldMatrix,
    );
    const castShadow = !nonSurface && !this.capsuleTracker.isSuppressed(eNum) && cast !== 0;
    const frustumCulled = read.getFieldValue(entity, MeshRenderer, 'frustumCulled') !== 0;
    const rayTracingFarField = read.getFieldValue(entity, MeshRenderer, 'rayTracingFarField') === 1;
    const rayTracingMinLod = Math.max(
      0,
      Math.trunc(read.getFieldValue(entity, MeshRenderer, 'rayTracingMinLod') ?? 0),
    );
    const renderLayers = read.getFieldValue(entity, MeshRenderer, 'renderLayers') ?? 1;
    const lightingChannels = read.getFieldValue(entity, MeshRenderer, 'lightingChannels');
    const tint =
      read.copyArray(entity, MeshRenderer, 'tint', this.transformScratch) === 4
        ? this.transformScratch
        : undefined;
    const ab = this.assetBridge;
    const hasNoShadow = ab?.hasNoShadowCasterMaterials === true;
    const hasExtraPasses = ab?.hasExtraPassMaterials === true;
    const effMesh = ab ? this.rows.getEffectiveMeshKey(eNum, meshKey) : meshKey;
    const needsSubmeshKey = ab?.needsSubmeshMeshKeyResolution(meshKey, effMesh) === true;
    this.rows.emitEntity({
      eNum,
      meshKey,
      matKeys,
      worldMatrix,
      instanceTransforms: instVal?.transforms,
      instanceColors: instVal && instVal.colors.length > 0 ? instVal.colors : undefined,
      instanceNumCustomDataFloats: instVal?.numCustomDataFloats,
      instanceCustomData: instVal && instVal.customData.length > 0 ? instVal.customData : undefined,
      instanceRandomSeed: instVal?.randomSeed,
      hasInstancesComponent: instOk,
      requiresInstanceRows: this.requiresInstanceRows(meshKey, instOk, castShadow),
      supportsScene4Bgl: this.kernelSource?.supportsScene4Bgl === true,
      hasLodChain,
      getMeshLocalAabb:
        instOk && !isSkinned ? (effKey) => this.assetBridge?.getMeshLocalAabb(effKey) : undefined,
      skin,
      castShadow,
      slotCastsShadow:
        castShadow && hasNoShadow
          ? (s) =>
              (rawMatKeys[s] ?? 0) === 0 ||
              (this.assetBridge?.materialHasShadowCasterPass(rawMatKeys[s] ?? 0) ?? true)
          : undefined,
      receiveShadow: read.getFieldValue(entity, ShadowParticipation, 'receive') !== 0,
      frustumCulled,
      rayTracingFarField,
      rayTracingMinLod,
      renderLayers,
      lightingChannels,
      tint,
      layerValue: layer ?? 0,
      mirrored,
      nonSurface,
      resolveMirroredMatKeys:
        instOk && !nonSurface
          ? (m) =>
              this.resolveSubmeshMaterials(
                world,
                entity,
                meshHandle,
                meshKey,
                rawMats,
                false,
                isSkinned,
                m,
              ).matKeys
          : undefined,
      resolveSubmeshMeshKey: needsSubmeshKey
        ? (s) =>
            this.assetBridge?.resolveSubmeshMeshKey(
              world,
              meshKey,
              effMesh,
              rawMatKeys[s] ?? 0,
              true,
            ) ?? meshKey
        : undefined,
      resolveExtraPassMatKeys: hasExtraPasses
        ? (s) => this.assetBridge?.getExtraPassMaterialKeys(rawMatKeys[s] ?? 0)
        : undefined,
      upserts,
      removed,
      onReleaseRow: (rid) => slabs.removeEntity(-rid),
    });
  }
  private emitUpserts(
    world: World,
    slabs: ext.EcsNativeSlabSet,
    entity: EntityHandle,
    vis: ReturnType<typeof resolveVisibility>,
    excl: ReadonlySet<EntityHandle> | undefined,
    upserts: KernelStandardRenderObjectInput[],
    removed: number[],
    forceSlabTopology = false,
  ): void {
    const eNum = Number(entity);
    if (!this.shouldEmitStandardMesh(world, entity, vis, excl, true)) {
      this.clearTrackedEntity(world, eNum, slabs, removed);
      return;
    }
    const read = world[worldRead];
    const rawMeshHandle = read.getFieldValue(entity, MeshFilter, 'assetHandle');
    const meshKey = Number(rawMeshHandle);
    if (!(meshKey > 0) || !world.hasComponent(entity, MeshRenderer)) return;
    this.rows.velocityData.markDirty(eNum);
    const rawMats = (readRenderArrayView(world, entity, MeshRenderer, 'materials') ??
      EMPTY_MATS) as readonly (AssetHandle | undefined)[];
    const meshHandle = rawMeshHandle as AssetHandle;
    const autoPropagated = this.kernelOptions?.autoPropagateTransforms !== false;
    if (this.supportsScene4Bgl) this.ensureSlabChain(world, slabs, entity, forceSlabTopology);
    const skin = this.resolveSkinBinding(world, slabs, entity);
    const isSkinned = skin.skinSlot > 0 || skin.skinKey !== undefined;
    const cast = read.getFieldValue(entity, ShadowParticipation, 'cast');
    const layer = read.getFieldValue(entity, Layer, 'value');
    const ir = world.hasComponent(entity, Instances) ? world.get(entity, Instances) : undefined;
    const worldMatrix = new Float32Array(16);
    readWorldMatrixInto(world, eNum, worldMatrix, autoPropagated);
    let retryLayout = false;
    if (this.kernelOptions?.autoSyncAssets !== false) {
      const single = this.singleRigidMaterial(eNum, rawMats, isSkinned);
      retryLayout = this.assetBridge?.syncMeshForDraw(world, meshHandle, single)?.retry === true;
    }
    const nonSurface = this.assetBridge?.isNonSurfaceMeshTopology(meshKey) === true;
    const mirrored = !nonSurface && isMirroredWorldMatrix(worldMatrix);
    const { matKeys, rawMatKeys } = this.resolveSubmeshMaterials(
      world,
      entity,
      meshHandle,
      meshKey,
      rawMats,
      false,
      isSkinned,
      mirrored,
    );
    this.indexKernelAssets(eNum, meshKey, rawMatKeys);
    // Retain asset dependencies, but never emit an unregistered numeric key.
    // The bridge retries refused layouts even when no ECS component changes.
    if (retryLayout) matKeys.fill(0);
    this.submitEntityRows(
      world,
      slabs,
      entity,
      eNum,
      meshHandle,
      meshKey,
      rawMats,
      matKeys,
      rawMatKeys,
      worldMatrix,
      skin,
      isSkinned,
      ir?.ok ? ir.value : undefined,
      nonSurface,
      mirrored,
      cast,
      layer,
      upserts,
      removed,
    );
  }
  private bindUpsertTopology(
    world: World,
    source: KernelSceneSource,
    slabs: ext.EcsNativeSlabSet,
    upserts: readonly KernelStandardRenderObjectInput[],
  ): void {
    if (!source.supportsScene4Bgl) return;
    for (const u of upserts) {
      const eNum = this.rows.entityNumOfRow(u.entityId) ?? entityNumFromRowId(u.entityId);
      const objId = source.getObjectId?.(u.entityId) ?? 0;
      const pSlot = slabs.slotOfEntity(eNum);
      if (!(objId > 0) || pSlot === undefined) continue;
      const hasLocalTr = world.hasComponent(eNum as EntityHandle, Transform);
      const boundId =
        this.hasActivePvt ||
        !hasLocalTr ||
        this.skinManager.isWorldSpaceSkin(eNum) ||
        this.rows.isInstancedLodEntity(eNum)
          ? 0
          : objId;
      if (this.rows.isPrimaryRow(u.entityId)) {
        slabs.setTopology(
          pSlot,
          slabs.hierarchy.view(pSlot)[0] ?? ext.ECS_INVALID_SLAB_SLOT,
          boundId,
        );
      } else if (boundId > 0) {
        slabs.ensureEntitySlot(-u.entityId, boundId, pSlot);
      } else {
        slabs.removeEntity(-u.entityId);
      }
    }
  }
  private needsClusterLodTransformCheck(eNum: number): boolean {
    if (this.clusterLodBypassed.has(eNum)) return true;
    if (!this.clusterLodEnabled || !this.rows.lodTracker.hasEntity(eNum)) return false;
    const mh = this.entities.get(eNum)?.meshHandle ?? 0;
    return mh > 0 && (this.assetBridge?.hasClusterLodMesh(mh) ?? false);
  }
  private collectMovedRows(
    world: World,
    slabs: ext.EcsNativeSlabSet,
    incremental: boolean,
    reemit: Set<number> | undefined,
  ) {
    let sawTrChange = this.windingCandidates.size > 0;
    const useSlabs = this.supportsScene4Bgl;
    const read = world[worldRead];
    if (this.trChangedQ?.ok) {
      this.trChangedQ.value.forEach((row) => {
        sawTrChange = true;
        const eNum = Number(row.entity);
        if (this.rows.isTracked(eNum)) {
          this.windingCandidates.add(eNum);
          this.seedPreviousVelocityFromSceneRow(eNum);
          this.rows.velocityData.markDirty(eNum);
        }
        if (useSlabs) {
          const slot = slabs.slotOfEntity(eNum);
          if (slot !== undefined) {
            if (
              read.copyArray(row.entity, Transform, 'pos', poseLocal.pos) === 3 &&
              read.copyArray(row.entity, Transform, 'quat', poseLocal.quat) === 4 &&
              read.copyArray(row.entity, Transform, 'scale', poseLocal.scale) === 3
            ) {
              slabs.writeLocalTrs(slot, poseLocal.pos, poseLocal.quat, poseLocal.scale);
            } else {
              const tr = row.get(Transform);
              slabs.writeLocalTrs(slot, tr.pos, tr.quat, tr.scale);
            }
          }
        }
        if (
          incremental &&
          this.rows.isTracked(eNum) &&
          (!useSlabs ||
            this.skinManager.isWorldSpaceSkin(eNum) ||
            this.needsClusterLodTransformCheck(eNum) ||
            this.rows.isInstancedLodEntity(eNum))
        ) {
          reemit ??= new Set<number>();
          reemit.add(eNum);
        }
      });
    }
    // Uniform rows are already visited below, including inherited moves.
    const autoProp = this.kernelOptions?.autoPropagateTransforms !== false;
    const checkWinding = useSlabs || !autoProp;
    if (incremental && sawTrChange && checkWinding && this.rows.trackedEntityCount > 0) {
      const flipped = this.rows.collectMirrorFlippedEntities(
        (eNum) => {
          const ent = eNum as EntityHandle;
          if (!world.hasComponent(ent, Entity)) return undefined;
          readWorldMatrixInto(world, eNum, this.transformScratch, autoProp);
          return this.transformScratch;
        },
        (eNum) => {
          const mh = this.entities.get(eNum)?.meshHandle ?? 0;
          return mh > 0 && this.assetBridge?.isNonSurfaceMeshTopology(mh) === true;
        },
        // Manually scheduled worlds can have local edits not yet propagated.
        autoProp ? this.windingCandidates : undefined,
      );
      if (flipped.length) {
        reemit ??= new Set<number>();
        for (let i = 0; i < flipped.length; i++) reemit.add(flipped[i] as number);
      }
    }
    if (reemit !== this.windingCandidates) this.windingCandidates.clear();
    // With scene bindings the instance synchronizer owns this change cursor.
    // Draining it here would lose edits made by callbacks after row emission.
    if (!this.kernelSource?.supportsScene4Bgl && reemit && this.instChangedQ?.ok) {
      const target = reemit;
      this.instChangedQ.value.forEach((row) => {
        const eNum = Number(row.entity);
        if (this.rows.isTracked(eNum)) {
          this.rows.velocityData.markDirty(eNum);
          target.add(eNum);
        }
      });
    }
    return reemit;
  }
  private stageUniformMove(
    world: World,
    source: KernelSceneSource,
    eNum: number,
    vis: ReturnType<typeof resolveVisibility>,
    excl: ReadonlySet<EntityHandle> | undefined,
  ): boolean {
    const entity = eNum as EntityHandle;
    if (
      source.supportsScene4Bgl ||
      !source.hasFallbackDraw ||
      this.kernelOptions?.resolveSkin ||
      this.skinManager.hasEntity(eNum) ||
      world.hasComponent(entity, Instances) ||
      !this.shouldEmitStandardMesh(world, entity, vis, excl)
    )
      return false;
    const mat = this.transformScratch;
    readWorldMatrixInto(world, eNum, mat, this.kernelOptions?.autoPropagateTransforms !== false);
    const row = this.rows.rigidTransformRow(eNum, isMirroredWorldMatrix(mat));
    if (row === undefined || !source.hasFallbackDraw(row)) return false;
    this.uniformMoves ??= new UniformMoves();
    this.uniformMoves.add(row, mat, this.lastPvt);
    return true;
  }
  private collectAlreadyUpserted(
    upserts: readonly KernelStandardRenderObjectInput[],
  ): Set<number> | undefined {
    if (upserts.length === 0) return undefined;
    const already = new Set<number>();
    for (let i = 0; i < upserts.length; i++) {
      const id = (upserts[i] as KernelStandardRenderObjectInput).entityId;
      already.add(this.rows.entityNumOfRow(id) ?? entityNumFromRowId(id));
    }
    return already;
  }
  private collectMoveListRows(
    world: World,
    slabs: ext.EcsNativeSlabSet,
    moveList: number[] | undefined,
  ): number[] | undefined {
    let out = moveList;
    const useSlabs = this.supportsScene4Bgl;
    const read = world[worldRead];
    if (this.trChangedQ?.ok) {
      this.trChangedQ.value.forEach((row) => {
        const eNum = Number(row.entity);
        if (useSlabs) {
          const slot = slabs.slotOfEntity(eNum);
          if (
            slot !== undefined &&
            !this.writeMovedSlabTrsFromFields(read, slabs, row.entity, slot)
          ) {
            const tr = row.get(Transform);
            slabs.writeLocalTrs(slot, tr.pos, tr.quat, tr.scale);
          }
        }
        if (this.rows.isTracked(eNum)) {
          this.seedPreviousVelocityFromSceneRow(eNum);
          this.rows.velocityData.markDirty(eNum);
          out ??= [];
          out.push(eNum);
        }
      });
    }
    const autoProp = this.kernelOptions?.autoPropagateTransforms !== false;
    if ((useSlabs || !autoProp) && this.rows.trackedEntityCount > 0) {
      const flipped = this.collectFlippedTrackedRows(world, autoProp, autoProp ? out : undefined);
      for (let i = 0; i < flipped.length; i++) {
        out ??= [];
        out.push(flipped[i] as number);
      }
    }
    if (!this.kernelSource?.supportsScene4Bgl && this.instChangedQ?.ok) {
      this.instChangedQ.value.forEach((row) => {
        const eNum = Number(row.entity);
        if (this.rows.isTracked(eNum)) {
          this.rows.velocityData.markDirty(eNum);
          out ??= [];
          out.push(eNum);
        }
      });
    }
    return out;
  }
  private writeMovedSlabTrsFromFields(
    read: World[typeof worldRead],
    slabs: ext.EcsNativeSlabSet,
    entity: EntityHandle,
    slot: number,
  ): boolean {
    if (
      read.copyArray(entity, Transform, 'pos', poseLocal.pos) === 3 &&
      read.copyArray(entity, Transform, 'quat', poseLocal.quat) === 4 &&
      read.copyArray(entity, Transform, 'scale', poseLocal.scale) === 3
    ) {
      slabs.writeLocalTrs(slot, poseLocal.pos, poseLocal.quat, poseLocal.scale);
      return true;
    }
    return false;
  }
  private collectFlippedTrackedRows(
    world: World,
    autoProp: boolean,
    candidates: Iterable<number> | undefined,
  ): number[] {
    return this.rows.collectMirrorFlippedEntities(
      (eNum) => {
        const ent = eNum as EntityHandle;
        if (!world.hasComponent(ent, Entity)) return undefined;
        readWorldMatrixInto(world, eNum, this.transformScratch, autoProp);
        return this.transformScratch;
      },
      (eNum) => {
        const mh = this.entities.get(eNum)?.meshHandle ?? 0;
        return mh > 0 && this.assetBridge?.isNonSurfaceMeshTopology(mh) === true;
      },
      candidates,
    );
  }
  private syncMoveListDeltas(
    world: World,
    source: KernelSceneSource,
    slabs: ext.EcsNativeSlabSet,
    vis: ReturnType<typeof resolveVisibility>,
    excl: ReadonlySet<EntityHandle> | undefined,
    gtOnlyDirty: number[] | undefined,
    upserts: KernelStandardRenderObjectInput[],
    removed: number[],
  ): void {
    const list = this.collectMoveListRows(world, slabs, gtOnlyDirty);
    if (!list?.length) return;
    sortMoveIds(list);
    const already = this.collectAlreadyUpserted(upserts);
    let prev = -1;
    for (let i = 0; i < list.length; i++) {
      const eNum = list[i] as number;
      if (eNum === prev) continue;
      prev = eNum;
      if (already?.has(eNum) || !world.hasComponent(eNum as EntityHandle, Entity)) continue;
      if (this.stageUniformMove(world, source, eNum, vis, excl)) continue;
      this.emitUpserts(world, slabs, eNum as EntityHandle, vis, excl, upserts, removed);
    }
    this.uniformMoves?.seal(upserts.length);
  }
  private syncTransformDeltas(
    world: World,
    source: KernelSceneSource,
    slabs: ext.EcsNativeSlabSet,
    vis: ReturnType<typeof resolveVisibility>,
    excl: ReadonlySet<EntityHandle> | undefined,
    incremental: boolean,
    gtOnlyDirty: number[] | undefined,
    upserts: KernelStandardRenderObjectInput[],
    removed: number[],
  ): void {
    this.uniformMoves?.clear();
    if (incremental && (!source.supportsScene4Bgl || this.hasActivePvt)) {
      this.syncMoveListDeltas(world, source, slabs, vis, excl, gtOnlyDirty, upserts, removed);
      return;
    }
    let reemit: Set<number> | undefined;
    if (incremental && gtOnlyDirty && gtOnlyDirty.length > 0) {
      reemit = new Set<number>();
      for (let i = 0; i < gtOnlyDirty.length; i++) reemit.add(gtOnlyDirty[i] as number);
    }
    try {
      reemit = this.collectMovedRows(world, slabs, incremental, reemit);
      if (!reemit?.size) return;
      const already = this.collectAlreadyUpserted(upserts);
      for (const eNum of reemit) {
        if (already?.has(eNum) || !world.hasComponent(eNum as EntityHandle, Entity)) continue;
        if (this.stageUniformMove(world, source, eNum, vis, excl)) continue;
        this.emitUpserts(world, slabs, eNum as EntityHandle, vis, excl, upserts, removed);
      }
      this.uniformMoves?.seal(upserts.length);
    } finally {
      this.windingCandidates.clear();
    }
  }
  private drainVisibilityChanges(): readonly EntityHandle[] | undefined {
    if (!this.visChangedQ?.ok) return undefined;
    const out = this.visChangedScratch;
    out.length = 0;
    for (const span of this.visChangedQ.value.spans().unwrap()) {
      const entities = span.entities;
      for (let i = 0; i < span.length; i++) {
        out.push(entities[i] as EntityHandle);
      }
    }
    return out.length > 0 ? out : undefined;
  }
  private indexChildOfQuery(q: ReturnType<World['query']> | undefined): void {
    if (!q?.ok) return;
    for (const span of q.value.spans().unwrap()) {
      const entities = span.entities;
      const parents = (span.get(ChildOf) as { readonly parent: ArrayLike<number | undefined> })
        .parent;
      for (let i = 0; i < span.length; i++) {
        const parentRaw = parents[i];
        if (parentRaw === undefined || parentRaw === ENTITY_NULL_RAW) continue;
        const parent = Number(parentRaw);
        if (parent < 0) continue;
        let list = this.childrenByParent.get(parent);
        if (list === undefined) {
          list = [];
          this.childrenByParent.set(parent, list);
        }
        list.push(Number(entities[i]));
      }
    }
  }
  private ensureChildrenByParent(relEpoch: number): void {
    if (this.cachedChildrenRelEpoch === relEpoch) return;
    this.cachedChildrenRelEpoch = relEpoch;
    this.childrenByParent.clear();
    // Include Disabled intermediate ancestors so subtree traversal matches resolveVisibility().
    this.indexChildOfQuery(this.childOfActiveQ);
    this.indexChildOfQuery(this.childOfDisabledQ);
  }
  private enqueueVisibilityChildren(eNum: number, queue: number[], visited: Set<number>): void {
    const children = this.childrenByParent.get(eNum);
    if (children === undefined) return;
    for (let i = 0; i < children.length; i++) {
      const child = children[i] as number;
      if (!visited.has(child)) {
        visited.add(child);
        queue.push(child);
      }
    }
  }
  private reconcileVisibilitySubtrees(
    world: World,
    slabs: ext.EcsNativeSlabSet,
    vis: ReturnType<typeof resolveVisibility>,
    excl: ReadonlySet<EntityHandle> | undefined,
    relEpoch: number,
    changedRoots: readonly EntityHandle[],
    emitted: Set<number>,
    upserts: KernelStandardRenderObjectInput[],
    removed: number[],
  ): void {
    this.ensureChildrenByParent(relEpoch);
    const queue = this.visQueueScratch;
    const visited = this.visVisitedScratch;
    queue.length = 0;
    visited.clear();
    for (let i = 0; i < changedRoots.length; i++) {
      const eNum = Number(changedRoots[i]);
      if (!visited.has(eNum)) {
        visited.add(eNum);
        queue.push(eNum);
      }
    }
    for (let head = 0; head < queue.length; head++) {
      const eNum = queue[head] as number;
      // Always traverse through Disabled intermediate ancestors without short-circuiting.
      this.enqueueVisibilityChildren(eNum, queue, visited);
      const ent = eNum as EntityHandle;
      if (
        !world.hasComponent(ent, Entity) ||
        world.hasComponent(ent, Disabled) ||
        !world.hasComponent(ent, MeshFilter) ||
        !world.hasComponent(ent, MeshRenderer)
      ) {
        continue;
      }
      const isHidden = !this.shouldEmitStandardMesh(world, ent, vis, excl);
      const wasTracked = this.rows.isTracked(eNum);
      if ((!wasTracked && !isHidden) || (wasTracked && isHidden)) {
        emitted.add(eNum);
        this.emitUpserts(world, slabs, ent, vis, excl, upserts, removed);
      }
    }
  }
  private consumeRendererChanges(
    world: World,
    structural: boolean,
    getSeen: () => Set<number>,
    fn: (e: EntityHandle) => void,
  ): void {
    let seen: Set<number> | undefined;
    const emit = (entity: EntityHandle) => {
      const n = Number(entity);
      seen ??= getSeen();
      if (seen.has(n)) return;
      seen.add(n);
      fn(entity);
    };
    if (structural) {
      const lost = (entity: EntityHandle) => {
        if (this.rows.isTracked(Number(entity))) emit(entity);
      };
      for (let i = 0; i < this.removedInputs.length; i++) {
        const cursor = this.removedInputs[i] as (typeof this.removedInputs)[number];
        world[worldRead].readRemoved(cursor.component, cursor, lost);
      }
    }
    const visit = (row: { readonly entity: EntityHandle }) => {
      emit(row.entity);
    };
    if (this.mfChangedQ?.ok) this.mfChangedQ.value.forEach(visit);
    if (this.mrChangedQ?.ok) this.mrChangedQ.value.forEach(visit);
    if (this.skinChangedQ?.ok) this.skinChangedQ.value.forEach(visit);
    if (this.spChangedQ?.ok) this.spChangedQ.value.forEach(visit);
    if (this.layerChangedQ?.ok) this.layerChangedQ.value.forEach(visit);
  }
  private reconcileStructuralEntities(
    world: World,
    slabs: ext.EcsNativeSlabSet,
    vis: ReturnType<typeof resolveVisibility>,
    excl: ReadonlySet<EntityHandle> | undefined,
    emitAll: boolean,
    relEpoch: number,
    emitted: Set<number>,
    upserts: KernelStandardRenderObjectInput[],
    removed: number[],
  ): void {
    const skinComp = (world.components.resolve(Skin.name) as typeof Skin | undefined) ?? Skin;
    const [seen, allQ] = [
      new Set<number>(),
      world.query({ read: [MeshFilter, MeshRenderer], optional: [Instances] }),
    ];
    if (allQ.ok) {
      allQ.value.forEach((row) => {
        const eNum = Number(row.entity);
        seen.add(eNum);
        const isHidden = !this.shouldEmitStandardMesh(world, row.entity, vis, excl);
        const wasTracked = this.rows.isTracked(eNum);
        const skinFlipped =
          this.skinManager.hasEntity(eNum) !== world.hasComponent(row.entity, skinComp);
        if (
          emitAll ||
          (!wasTracked && !isHidden) ||
          (wasTracked && isHidden) ||
          (wasTracked &&
            this.rows.hasInstanceRows(eNum) &&
            !world.hasComponent(row.entity, Instances)) ||
          skinFlipped
        ) {
          emitted.add(eNum);
          this.emitUpserts(world, slabs, row.entity, vis, excl, upserts, removed);
        } else if (relEpoch !== -1 && this.supportsScene4Bgl) {
          this.ensureSlabChain(world, slabs, row.entity, true);
        }
      });
    }
    for (const eNum of [...this.rows.trackedSubmeshes.keys()]) {
      if (seen.has(eNum)) continue;
      this.entityMaterialKeyOverrides.delete(eNum);
      this.dirtyMaterialOverrideEntities.delete(eNum);
      this.clearTrackedEntity(world, eNum, slabs, removed);
      slabs.removeEntity(eNum);
      const old = this.entities.get(eNum);
      if (old) {
        this.unindexAsset(this.meshToEntities, old.meshHandle, eNum);
        for (const m of old.materialHandles) this.unindexAsset(this.materialToEntities, m, eNum);
        this.entities.delete(eNum);
      }
    }
    if (relEpoch !== -1) {
      for (const jNum of this.skinManager.getActiveJointEntityNums()) {
        const je = jNum as EntityHandle;
        if (world.hasComponent(je, Entity)) this.ensureSlabChain(world, slabs, je);
      }
    }
    this.skinManager.pruneUnusedSkeletons();
  }
  private checkStructOrExclChanged(
    structEpoch: number,
    relEpoch: number,
    excl: ReadonlySet<EntityHandle> | undefined,
  ): boolean {
    const structChanged = structEpoch !== this.lastStructEpoch || relEpoch !== this.lastRelEpoch;
    this.lastStructEpoch = structEpoch;
    this.lastRelEpoch = relEpoch;
    const nextExcl = excl?.size ? excl : undefined;
    let exclChanged = (nextExcl?.size ?? 0) !== (this.lastExcl?.size ?? 0);
    if (!exclChanged && nextExcl !== undefined && this.lastExcl !== undefined) {
      for (const e of nextExcl) {
        if (!this.lastExcl.has(e)) {
          exclChanged = true;
          break;
        }
      }
    }
    this.lastExcl = nextExcl;
    return structChanged || exclChanged;
  }
  private resetWorldState(world: World, removed: number[]): void {
    for (const cursor of this.removedInputs) cursor.value = 0;
    [
      this.boundWorld,
      this.lastStructEpoch,
      this.lastRelEpoch,
      this.lastExcl,
      this.lastPvt,
      this.hasActivePvt,
    ] = [world, -1, -1, undefined, [0, 0, 0], false];
    for (const n of [...this.rows.trackedSubmeshes.keys()])
      this.rows.clearEntity(n, removed, () => {});
    this.instanceVelocity?.clear();
    this.rows.clear();
    this.slotDiagnostics.clear();
    this.skinManager.clear();
    this.capsuleTracker.clear();
    this.deformation.clear(this.kernelSource);
    this.morphSync.clear(
      this.kernelSource,
      this.assetBridge
        ? {
            replaceSyntheticMesh: (k, a) => Boolean(this.assetBridge?.replaceSyntheticMesh(k, a)),
            removeSyntheticMesh: (k) => void this.assetBridge?.removeSyntheticMesh(k),
            packVertices: (a) => buildKernelVerticesFromMeshAsset(a),
          }
        : undefined,
      (n, k) => this.rows.setGpuVertexOverride(n, k),
    );
    this.clusterLodBypassed.clear();
    this.entityMaterialKeyOverrides.clear();
    this.dirtyMaterialOverrideEntities.clear();
    this.surfaceSubsystem?.clear();
    this.activeWaterFlag = false;
    this.animatedWaterFlag = false;
    this.entities.clear();
    this.meshToEntities.clear();
    this.materialToEntities.clear();
    this.cachedChildrenRelEpoch = -1;
    this.childrenByParent.clear();
    this.childOfActiveQ = world.query({ read: [ChildOf] });
    this.childOfDisabledQ = world.query({ read: [ChildOf], with: [Disabled] });
    this.slabsFlushedThisSync = false;
    this.trChangedQ = world.query({ read: [Transform], changed: [Transform] });
    this.gtChangedQ = world.query({ read: [GlobalTransform], changed: [GlobalTransform] });
    this.mfChangedQ = world.query({ read: [MeshFilter], changed: [MeshFilter] });
    this.mrChangedQ = world.query({ read: [MeshRenderer], changed: [MeshRenderer] });
    this.instChangedQ = world.query({ read: [Instances], changed: [Instances] });
    this.spChangedQ = world.query({ read: [ShadowParticipation], changed: [ShadowParticipation] });
    this.layerChangedQ = world.query({ read: [Layer], changed: [Layer] });
    const skinComp = (world.components.resolve(Skin.name) as typeof Skin | undefined) ?? Skin;
    this.skinChangedQ = world.query({ read: [skinComp], changed: [skinComp] });
    const visComp =
      (world.components.resolve(Visibility.name) as typeof Visibility | undefined) ?? Visibility;
    this.visChangedQ = world.query({ read: [visComp], changed: [visComp] });
  }
  private syncAssetRevisions(
    world: World,
    slabs: ext.EcsNativeSlabSet,
    vis: ReturnType<typeof resolveVisibility>,
    excl: ReadonlySet<EntityHandle> | undefined,
    upserts: KernelStandardRenderObjectInput[],
    removed: number[],
    elapsedSeconds?: number,
  ): void {
    if (this.kernelOptions?.autoSyncAssets === false || !this.assetBridge) return;
    const changed = this.assetBridge.syncTrackedRevisions(world, elapsedSeconds);
    const rm = this.streaming?.mergeRepublishedMeshKeys(changed) ?? changed;
    const rmat = this.assetBridge.consumeReplacedMaterialKeys();
    if (!rm?.size && !rmat?.size) return;
    const aff = new Set<number>();
    for (const mk of rm ?? []) this.collectEntitiesUsingMesh(mk, aff);
    for (const mk of rmat ?? []) this.collectEntitiesUsingMaterial(mk, aff);
    for (const eNum of aff) {
      if (world.hasComponent(eNum as EntityHandle, Entity)) {
        this.emitUpserts(world, slabs, eNum as EntityHandle, vis, excl, upserts, removed);
      }
    }
  }
  private syncCapsuleState(
    world: World,
    slabs: ext.EcsNativeSlabSet,
    vis: ReturnType<typeof resolveVisibility>,
    options: EcsSceneSourceSyncOptions | undefined,
    upserts: KernelStandardRenderObjectInput[],
    removed: number[],
  ): void {
    const excl = options?.excludedEntities;
    const changed = this.capsuleTracker.sync({
      world,
      comps: CAPSULE_SHADOW_COMPS,
      isExcluded: (e) =>
        Boolean(excl?.has(e as EntityHandle)) || vis.effective(e as EntityHandle) === 'hidden',
      hasDirectionalShadow: Boolean(
        options?.hasDirectionalShadow ??
          options?.lights?.some((l) => l.kind === 'directional' && l.castShadow === true),
      ),
      forwardPrepassDisabled: options?.forwardPrepassDisabled === true,
      ensureMaterial:
        this.kernelOptions?.autoSyncAssets !== false
          ? (h) => void this.assetBridge?.ensureMaterial(world, h as AssetHandle<'material'>)
          : undefined,
      hasActiveSkin: (n) => this.skinManager.hasEntity(n),
      getCapsules: (n) =>
        this.skinManager.getWorldCapsules(n, (j, out) => readWorldMatrixInto(world, j, out)),
    });
    for (const n of changed)
      this.emitUpserts(world, slabs, n as EntityHandle, vis, excl, upserts, removed);
  }
  private syncInstanceAndLodFrame(
    world: World,
    source: KernelSceneSource,
    slabs: ext.EcsNativeSlabSet,
    vis: ReturnType<typeof resolveVisibility>,
    options: EcsSceneSourceSyncOptions | undefined,
    emitted: ReadonlySet<number> | undefined,
    instanceEpoch: number,
    upserts: KernelStandardRenderObjectInput[],
    removed: number[],
  ): void {
    if (this.instChangedQ?.ok && source.supportsScene4Bgl) {
      this.instChangedQ.value.forEach((row) => {
        const eNum = Number(row.entity);
        if (this.rows.isTracked(eNum)) this.rows.velocityData.markDirty(eNum);
        // Full emission already read Instances and queued its payload. Drain the query,
        // but revisit those rows if a callback wrote Instances during this sync.
        if (emitted?.has(eNum) && world[worldRead].getComponentEpoch(Instances) === instanceEpoch)
          return;
        const inst = row.get(Instances);
        const reemit = this.rows.handleInstanceUpdate(
          eNum,
          this.entities.get(eNum)?.meshHandle,
          inst.transforms,
          (effKey) => this.assetBridge?.getMeshLocalAabb(effKey),
          {
            colors: inst.colors.length > 0 ? inst.colors : undefined,
            numCustomDataFloats: inst.numCustomDataFloats,
            customData: inst.customData.length > 0 ? inst.customData : undefined,
            randomSeed: inst.randomSeed,
          },
          source,
        );
        if (reemit) {
          this.emitUpserts(
            world,
            slabs,
            row.entity,
            vis,
            options?.excludedEntities,
            upserts,
            removed,
          );
        }
      });
    }
    const ab = this.assetBridge;
    if (options?.keepMeshLevels === true || !this.rows.lodTracker.hasTrackedEntities || !ab) return;
    this.rows.lodTracker.syncFrame({
      cam: extractLodCameraParams(world, options?.cameraEntity),
      resolveChain: (mk) => ab.resolveMeshLodChain(world, mk),
      readEntityWorld: (eNum, out) => {
        if (!world.hasComponent(eNum as EntityHandle, Entity)) return false;
        readWorldMatrixInto(world, eNum, out);
        return true;
      },
      upsertsOut: upserts,
      removedOut: removed,
      onReleaseRow: (rid) => slabs.removeEntity(-rid),
    });
  }
  private hasSceneDelta(
    upsertCount: number,
    removalCount: number,
    cpuSkinUpdated: boolean,
  ): boolean {
    const timeAnim = this.assetBridge?.consumeTimeAnimatedUpdated() === true;
    return (
      upsertCount > 0 ||
      removalCount > 0 ||
      this.rows.hasPendingInstances ||
      cpuSkinUpdated ||
      timeAnim
    );
  }

  private configureViewOrigin(source: KernelSceneSource, options?: EcsSceneSourceSyncOptions) {
    const wasRetained = this.retainViewOrigin;
    const pvtChanged = this.updatePreViewTranslation(options?.preViewTranslation);
    this.retainViewOrigin =
      this.hasActivePvt &&
      options?.stableViewOrigin === true &&
      source.supportsScene4Bgl &&
      typeof source.internalObjects?.rebaseView === 'function';
    const rebase = wasRetained && this.retainViewOrigin && pvtChanged;
    const restored = (source.recoveryRevision ?? 0) !== this.lastSourceRecoveryRev;
    return {
      rebase,
      republish:
        (pvtChanged && !rebase) ||
        wasRetained !== this.retainViewOrigin ||
        (this.retainViewOrigin && restored),
    };
  }

  private translateUpserts(upserts: readonly KernelStandardRenderObjectInput[]) {
    if (this.retainViewOrigin) return this.lastPvt;
    if (this.hasActivePvt) shiftKernelUpsertsByTranslation(upserts, this.lastPvt);
    return undefined;
  }

  private commitSyncedFrame(
    world: World,
    source: KernelSceneSource,
    slabs: ext.EcsNativeSlabSet,
    sortConfigBits: number,
    upserts: readonly KernelStandardRenderObjectInput[],
    removed: readonly number[],
    rebase: boolean,
    options?: EcsSceneSourceSyncOptions,
  ): Result<
    { readonly syncMeta: KernelSceneSourceSyncMeta; readonly dirtyTransforms: number },
    KernelError
  > {
    const cpuSkinUpdated = this.skinManager.hasDirtyCpuPalettes
      ? this.skinManager.flushCpuPalettes(
          (k, m, c, encoding) => source.setSkinPalette(k, m, c, encoding),
          encodeDualQuaternionPalette,
        )
      : this.skinManager.flushCpuPalettes(noopSetSkinPalette, encodeDualQuaternionPalette);
    let syncMeta: KernelSceneSourceSyncMeta;
    const canDelta = source.supportsScene4Bgl && typeof source.commitSceneDelta === 'function';
    const moves = this.uniformMoves;
    moves?.excludeReplacements(upserts);
    if (upserts.length > 0 || removed.length > 0 || !canDelta || rebase) {
      const ir = source.syncIncremental({
        preViewTranslation: this.translateUpserts(upserts),
        dirtyTransformEntityIds: moves?.ids,
        dirtyTransformMatrices: moves?.matrices,
        dirtyTransformCount: moves?.count,
        ...(upserts.length ? { upserts } : {}),
        ...(removed.length ? { removedEntityIds: removed } : {}),
        lights: options?.lights,
        elapsedSeconds: options?.elapsedSeconds,
        deltaSeconds: options?.deltaSeconds,
        sortConfigBits,
      });
      if (!ir.ok) return ir;
      syncMeta = ir.value;
      this.bindUpsertTopology(world, source, slabs, upserts);
    } else {
      syncMeta = {
        hasTransparent: source.hasTransparent,
        skinnedObjectCount: source.skinnedObjectCount,
      };
    }
    let dirtyTransforms = moves?.count ?? 0;
    const hadDelta = this.hasSceneDelta(upserts.length, removed.length, cpuSkinUpdated) || rebase;
    this.slabsFlushedThisSync = false;
    if (canDelta) {
      const recRev = source.recoveryRevision ?? 0;
      if (recRev !== this.lastSourceRecoveryRev) {
        this.lastSourceRecoveryRev = recRev;
        slabs.markAllDirtyForReplay();
      }
      const cr = source.commitSceneDelta(
        (writer) => {
          dirtyTransforms = slabs.flushToKernel(writer, (oid, mat) => {
            const rowId = source.getEntityIdForObjectId?.(oid);
            const eNum = rowId !== undefined ? this.rows.entityNumOfRow(rowId) : undefined;
            if (eNum !== undefined) {
              if (!this.rows.velocityData.hasEntry(eNum)) {
                const oldRow = source.getObjectByObjectId?.(oid);
                if (oldRow) {
                  this.rows.velocityData.seedPreviousMatrix(eNum, oldRow.world, oldRow.offset);
                }
              }
              this.rows.velocityData.markDirty(eNum);
            }
            source.mirrorObjectWorld?.(oid, mat, writer);
          }).dirtyLocalRows;
          this.slabsFlushedThisSync = true;
          dirtyTransforms += this.rows.flushInstances(
            source,
            writer,
            this.lastPvt[0],
            this.lastPvt[1],
            this.lastPvt[2],
          );
        },
        {
          elapsedSeconds: options?.elapsedSeconds,
          deltaSeconds: options?.deltaSeconds,
          sortConfigBits,
          lights: options?.lights,
          // Keep structural edits synchronous, including retirement and skin data.
          deferCommit: !hadDelta && options?.deferCommitDelta,
          meta: {
            hasTransparent: source.hasTransparent,
            skinnedObjectCount: source.skinnedObjectCount,
            shadowCastersChanged: hadDelta || dirtyTransforms > 0,
          },
        },
      );
      if (!cr.ok) return cr;
      if (!hadDelta && dirtyTransforms > 0)
        source.updateSyncMeta?.({
          hasTransparent: source.hasTransparent,
          skinnedObjectCount: source.skinnedObjectCount,
          shadowCastersChanged: true,
        });
    }
    this.rows.flushRetiredRows();
    return ok({ syncMeta, dirtyTransforms });
  }
  private static readonly DEFORM_HOOKS: KernelDeformationSyncHooks = {
    Cloth,
    Flesh,
    MeshFilter,
    MeshRenderer,
    deformationMeshSignature,
    createDeformationEvaluator,
    packDeformableMesh: packDeformableMeshFromAsset,
  };
  private updateClusterLodFlag(enabled: boolean | undefined): boolean {
    const next = enabled === true;
    const changed =
      next !== this.clusterLodEnabled &&
      ((this.assetBridge?.hasAnyClusterLodMeshes ?? false) ||
        this.clusterLodBypassed.size > 0 ||
        this.kernelOptions?.autoSyncAssets === false);
    this.clusterLodEnabled = next;
    return changed;
  }
  private updateSyncRenderFlags(options: EcsSceneSourceSyncOptions | undefined): boolean {
    const clusterChanged = this.updateClusterLodFlag(options?.clusterLodEnabled);
    const virtual = options?.virtualShadowMapEnabled === true;
    const virtualChanged = this.virtualShadowMapEnabled !== virtual;
    this.virtualShadowMapEnabled = virtual;
    return clusterChanged || virtualChanged;
  }
  private syncDeformation(world: World, source: KernelSceneSource): readonly number[] {
    return this.deformation.syncDirect(
      world,
      world[worldRead],
      source,
      EcsSceneBridge.DEFORM_HOOKS,
      (n) => this.rows.hasExternalGpuVertexOverride(n),
      (n, k) => this.rows.setGpuVertexOverride(n, k),
    );
  }
  private emitReboundEntities(
    world: World,
    slabs: ReturnType<typeof ext.attachWorldNativeSlabs>,
    ids: Iterable<number> | undefined,
    vis: ReturnType<typeof resolveVisibility>,
    excl: ReadonlySet<EntityHandle> | undefined,
    emitted: Set<number>,
    upserts: KernelStandardRenderObjectInput[],
    removed: number[],
  ): void {
    if (!ids) return;
    for (const eNum of ids) {
      if (!emitted.has(eNum) && world.hasComponent(eNum as EntityHandle, Entity)) {
        emitted.add(eNum);
        this.emitUpserts(world, slabs, eNum as EntityHandle, vis, excl, upserts, removed);
      }
    }
  }
  private recordGlobalTransformMove(
    world: World,
    entity: EntityHandle,
    syncAllTracked: boolean,
    out: number[] | undefined,
  ): number[] | undefined {
    const eNum = Number(entity);
    if (!this.rows.isTracked(eNum)) return out;
    this.seedPreviousVelocityFromSceneRow(eNum);
    this.rows.velocityData.markDirty(eNum);
    if (syncAllTracked) {
      out ??= [];
      out.push(eNum);
      return out;
    }
    this.windingCandidates.add(eNum);
    if (
      !world.hasComponent(entity, Transform) ||
      this.skinManager.isWorldSpaceSkin(eNum) ||
      this.rows.isInstancedLodEntity(eNum) ||
      this.needsClusterLodTransformCheck(eNum)
    ) {
      out ??= [];
      out.push(eNum);
    }
    return out;
  }
  private drainGlobalTransformMoves(world: World, syncAllTracked: boolean): number[] | undefined {
    let out: number[] | undefined;
    if (!this.gtChangedQ?.ok) return out;
    const changes = this.gtChangedQ.value;
    if (!this.skinManager.hasCpuJointUses) {
      changes.forEach((row) => {
        out = this.recordGlobalTransformMove(world, row.entity, syncAllTracked, out);
      });
      return out;
    }
    // GlobalTransform is a dense, fixed-size component. Borrow its matrix column
    // only for spans containing a CPU joint, just like standalone skin sync.
    for (const span of changes.spans().unwrap()) {
      const entities = span.entities;
      this.skinManager.drainJointSpan(entities, span.length, () => span.get(GlobalTransform).world);
      for (let i = 0; i < span.length; i++) {
        out = this.recordGlobalTransformMove(
          world,
          entities[i] as EntityHandle,
          syncAllTracked,
          out,
        );
      }
    }
    return out;
  }
  private beginWorldSync(world: World): void {
    this.assetBridge?.beginMeshSync();
    if (this.kernelOptions?.autoSyncAssets !== false) this.streaming?.prepareBeforeWorldSync();
    if (this.kernelOptions?.autoPropagateTransforms !== false) propagateTransforms(world);
  }

  private updatePreViewTranslation(
    preViewTranslation: readonly [number, number, number] | undefined,
  ): boolean {
    const p0 = preViewTranslation ? preViewTranslation[0] : 0;
    const p1 = preViewTranslation ? preViewTranslation[1] : 0;
    const p2 = preViewTranslation ? preViewTranslation[2] : 0;
    const pvtChanged = p0 !== this.lastPvt[0] || p1 !== this.lastPvt[1] || p2 !== this.lastPvt[2];
    if (pvtChanged) {
      this.lastPvt = [p0, p1, p2];
      this.hasActivePvt = p0 !== 0 || p1 !== 0 || p2 !== 0;
    }
    return pvtChanged;
  }

  private syncSurfaceSubsystem(
    world: World,
    elapsedSeconds: number,
    upserts: KernelStandardRenderObjectInput[],
    removed: number[],
  ): void {
    if (!this.surfaceSubsystem) return;
    this.surfaceSubsystem.syncDraws(world, elapsedSeconds, upserts, removed);
    this.activeWaterFlag = this.surfaceSubsystem.hasSurfaces;
    this.animatedWaterFlag = this.surfaceSubsystem.hasAnimatedSurfaces === true;
  }

  private flushDirtyMaterialOverrides(
    world: World,
    slabs: ReturnType<typeof ext.attachWorldNativeSlabs>,
    vis: VisibilitySnapshot,
    excludedEntities: ReadonlySet<EntityHandle> | undefined,
    emitted: Set<number>,
    upserts: KernelStandardRenderObjectInput[],
    removed: number[],
  ): void {
    if (this.dirtyMaterialOverrideEntities.size === 0) return;
    const dirtyOverrides = [...this.dirtyMaterialOverrideEntities];
    this.dirtyMaterialOverrideEntities.clear();
    for (const eNum of dirtyOverrides) {
      if (world.hasComponent(eNum as EntityHandle, Entity)) {
        emitted.add(eNum);
        this.emitUpserts(
          world,
          slabs,
          eNum as EntityHandle,
          vis,
          excludedEntities,
          upserts,
          removed,
        );
      } else {
        this.entityMaterialKeyOverrides.delete(eNum);
      }
    }
  }

  private runPreTransformSyncPasses(
    world: World,
    slabs: ext.EcsNativeSlabSet,
    vis: ReturnType<typeof resolveVisibility>,
    excl: ReadonlySet<EntityHandle> | undefined,
    emitAll: boolean,
    structChanged: boolean,
    visChangedEntities: readonly EntityHandle[] | undefined,
    relEpoch: number,
    relChanged: boolean,
    deformChanged: readonly number[],
    skelRebound: readonly number[] | undefined,
    elapsedSeconds: number | undefined,
    getEmitted: () => Set<number>,
    upserts: KernelStandardRenderObjectInput[],
    removed: number[],
  ): void {
    if (emitAll || structChanged) {
      this.reconcileStructuralEntities(
        world,
        slabs,
        vis,
        excl,
        emitAll,
        relChanged ? relEpoch : -1,
        getEmitted(),
        upserts,
        removed,
      );
    } else if (visChangedEntities !== undefined) {
      this.reconcileVisibilitySubtrees(
        world,
        slabs,
        vis,
        excl,
        relEpoch,
        visChangedEntities,
        getEmitted(),
        upserts,
        removed,
      );
    }
    this.consumeRendererChanges(world, structChanged, getEmitted, (e) =>
      this.emitUpserts(world, slabs, e, vis, excl, upserts, removed),
    );
    if (deformChanged.length > 0) {
      this.emitReboundEntities(
        world,
        slabs,
        deformChanged,
        vis,
        excl,
        getEmitted(),
        upserts,
        removed,
      );
    }
    if (skelRebound && skelRebound.length > 0) {
      this.emitReboundEntities(
        world,
        slabs,
        skelRebound,
        vis,
        excl,
        getEmitted(),
        upserts,
        removed,
      );
    }
    this.syncAssetRevisions(world, slabs, vis, excl, upserts, removed, elapsedSeconds);
  }

  sync(
    world: World,
    options?: EcsSceneSourceSyncOptions,
  ): Result<KernelSceneSourceSyncMeta, KernelError> {
    const source = this.kernelSource;
    if (!source) return ok({ hasTransparent: false });
    this.beginWorldSync(world);
    const slabs = ext.attachWorldNativeSlabs(world);
    const sortCfg = getTransparentSortConfig(world);
    const sortConfigBits = packTransparentSortConfigBits(
      sortCfg.mode as 0 | 1 | 2 | 3,
      sortCfg.yzAlpha,
      true,
    );
    const structEpoch = world.getStructureEpoch();
    const relEpoch = world[worldRead].getRelationshipEpoch(ChildOf);
    const fullScan = this.boundWorld !== world;
    const vis = resolveVisibility(world);
    let emitted: Set<number> | undefined;
    const getEmitted = (): Set<number> => {
      emitted ??= new Set<number>();
      return emitted;
    };
    const upserts: KernelStandardRenderObjectInput[] = [];
    const removed: number[] = [];
    // Retry at most once per sync, only while the original hidden entity still
    // requests preparation. The ordinary change queries win over pending work.
    const pending = fullScan ? undefined : this.pendingHiddenPreparations;
    this.pendingHiddenPreparations = undefined;
    if (fullScan) this.resetWorldState(world, removed);
    const elapsedSeconds = options?.elapsedSeconds ?? 0;
    const { rebase, republish } = this.configureViewOrigin(source, options);
    const prevRelEpoch = this.lastRelEpoch;
    const flagsChanged = this.updateSyncRenderFlags(options);
    // An ancestor can change membership anywhere below it. Reconcile against
    // the final effective visibility, without rebuilding unrelated scene rows.
    const visChangedEntities = this.drainVisibilityChanges();
    const emitAll = fullScan || republish || flagsChanged || this.rejectedRemovals !== undefined;
    if (emitAll || rebase) this.rows.velocityData.requestFullScan();
    this.skinManager.beginFrame();
    const skelRebound = this.skinManager.pollSkeletons(
      (world as { readonly assets?: SnapReader }).assets,
    );
    const gtOnlyDirty = this.drainGlobalTransformMoves(
      world,
      !source.supportsScene4Bgl || this.hasActivePvt,
    );
    const structChanged = this.checkStructOrExclChanged(
      structEpoch,
      relEpoch,
      options?.excludedEntities,
    );
    const deformChanged = this.syncDeformation(world, source);
    const instanceEpoch = source.supportsScene4Bgl
      ? world[worldRead].getComponentEpoch(Instances)
      : 0;
    this.runPreTransformSyncPasses(
      world,
      slabs,
      vis,
      options?.excludedEntities,
      emitAll,
      structChanged,
      visChangedEntities,
      relEpoch,
      relEpoch !== prevRelEpoch,
      deformChanged,
      skelRebound,
      options?.elapsedSeconds,
      getEmitted,
      upserts,
      removed,
    );
    this.syncTransformDeltas(
      world,
      source,
      slabs,
      vis,
      options?.excludedEntities,
      !emitAll,
      gtOnlyDirty,
      upserts,
      removed,
    );
    this.syncInstanceAndLodFrame(
      world,
      source,
      slabs,
      vis,
      options,
      emitted,
      instanceEpoch,
      upserts,
      removed,
    );
    if (pending)
      this.retryHiddenPreparations(
        world,
        pending,
        emitted ?? getEmitted(),
        vis,
        options?.excludedEntities,
      );
    this.syncCapsuleState(world, slabs, vis, options, upserts, removed);
    this.syncMorphFrame(world, source, slabs, vis, options, upserts, removed);
    this.syncSurfaceSubsystem(world, elapsedSeconds, upserts, removed);
    if (this.dirtyMaterialOverrideEntities.size > 0) {
      this.flushDirtyMaterialOverrides(
        world,
        slabs,
        vis,
        options?.excludedEntities,
        getEmitted(),
        upserts,
        removed,
      );
    }
    // The scene consumes removals before upserts. A reused ID is removed and
    // then installed with its current owner, even after multiple rejections.
    const removals = this.rejectedRemovals?.length
      ? [...new Set([...this.rejectedRemovals, ...removed])]
      : removed;
    const committed = this.commitSyncedFrame(
      world,
      source,
      slabs,
      sortConfigBits,
      upserts,
      removals,
      rebase,
      options,
    );
    this.rejectedRemovals = committed.ok ? undefined : removals;
    if (!committed.ok) return committed;
    const { syncMeta, dirtyTransforms } = committed.value;
    this.frameIndex += 1;
    this.features.syncFrame({
      world: world as unknown as TWorld,
      frameIndex: this.frameIndex,
      elapsedSeconds,
      deltaSeconds: options?.deltaSeconds ?? 0,
    });
    const read = world[worldRead];
    this.rows.velocityData.recordSyncedEpochs(
      read.getComponentEpoch(Transform),
      read.getComponentEpoch(GlobalTransform),
      read.getComponentEpoch(Instances),
      world.getStructureEpoch(),
    );
    this.syncStatsState = {
      upserts: upserts.length,
      dirtyTransforms,
      removed: removals.length,
      trackedEntities: this.rows.trackedEntityCount,
      fullScan,
    };
    return ok(syncMeta);
  }
  private syncMorphFrame(
    world: World,
    source: KernelSceneSource,
    slabs: ReturnType<typeof ext.attachWorldNativeSlabs>,
    vis: VisibilitySnapshot,
    options: EcsSceneSourceSyncOptions | undefined,
    upserts: KernelStandardRenderObjectInput[],
    removed: number[],
  ): void {
    const ab = this.assetBridge;
    if (!ab || !this.morphSync.hasMorphFeature()) return;
    const mc = this.morphSync.sync({
      world,
      comps: { MorphWeights, MeshFilter, MeshRenderer },
      source,
      bridge: {
        replaceSyntheticMesh: (k, a) => ab.replaceSyntheticMesh(k, a),
        removeSyntheticMesh: (k) => ab.removeSyntheticMesh(k),
        packVertices: (a) => buildKernelVerticesFromMeshAsset(a),
      },
      forceCpu: options?.forceCpuMorph === true,
      setOverride: (n, k) => this.rows.setGpuVertexOverride(n, k),
    });
    for (const n of mc) {
      this.emitUpserts(
        world,
        slabs,
        n as EntityHandle,
        vis,
        options?.excludedEntities,
        upserts,
        removed,
      );
    }
  }
  reupsertEntities(world: World, entityNums: Iterable<number>): void {
    const [src, slabs] = [
      this.kernelSource,
      this.boundWorld ? ext.getWorldNativeSlabs(this.boundWorld) : undefined,
    ];
    if (!src || !slabs) return;
    const [vis, upserts, removed] = [
      resolveVisibility(world),
      [] as KernelStandardRenderObjectInput[],
      [] as number[],
    ];
    for (const eNum of entityNums) {
      if (world.hasComponent(eNum as EntityHandle, Entity)) {
        this.emitUpserts(
          world,
          slabs,
          eNum as EntityHandle,
          vis,
          undefined,
          upserts,
          removed,
          true,
        );
      }
    }
    if (upserts.length || removed.length) {
      const result = src.syncIncremental({
        preViewTranslation: this.translateUpserts(upserts),
        ...(upserts.length ? { upserts } : {}),
        ...(removed.length ? { removedEntityIds: removed } : {}),
      });
      if (!result.ok) {
        this.rejectedRemovals = [...new Set([...(this.rejectedRemovals ?? []), ...removed])];
        return;
      }
      this.bindUpsertTopology(world, src, slabs, upserts);
    }
  }
  dispose(): void {
    if (this.isDisposed) return;
    this.isDisposed = true;
    this.uniformMoves = undefined;
    this.pendingHiddenPreparations = undefined;
    this.cachedChildrenRelEpoch = -1;
    this.childrenByParent.clear();
    this.childOfActiveQ = undefined;
    this.childOfDisabledQ = undefined;
    this.disposeSlabIndex(!this.kernelSource);
    this.instanceVelocity?.clear();
    this.rows.clear();
    this.slotDiagnostics.clear();
    this.deformation.clear(this.kernelSource);
    this.customVel.dispose();
    this.skinManager.clear(true);
    this.capsuleTracker.clear();
    this.streaming?.clear();
    this.entityMaterialKeyOverrides.clear();
    this.dirtyMaterialOverrideEntities.clear();
    this.surfaceSubsystem?.clear();
    this.assetBridge?.clear();
    this.kernelSource?.dispose();
  }
}
export function createEcsSceneSource(
  renderer: KernelStandardSceneRenderer,
  options?: EcsSceneSourceOptions,
): Result<EcsSceneBridge<World>, KernelError> {
  const r = renderer.createSceneSource(options?.namespace ?? 'ecs');
  if (!r.ok) return r;
  const kernel = (renderer as { readonly kernel?: RenderKernelExecutionTarget }).kernel;
  const caps = kernel ? resolveKernelCapabilities(kernel, renderer, 'rgba16float') : undefined;
  const materialContext =
    options?.materialContext ??
    (caps ? renderMaterialContext(caps.rhiCaps, caps.deviceLimits).materialContext : undefined);
  const bridge = new EcsSceneBridge<World>(r.value, { ...options, materialContext });
  bindRendererTextureHosts(bridge.assets, renderer as never);
  return ok(bridge);
}
export class EcsSkinSync {
  private readonly mgr = new KernelSkinPaletteManager();
  private boundWorld: World | undefined;
  private qs:
    | {
        skins: Extract<ReturnType<World['query']>, { ok: true }>['value'];
        edits: Extract<ReturnType<World['query']>, { ok: true }>['value'];
        gtMoves: ReturnType<World['query']>;
        gtRead: Extract<ReturnType<World['query']>, { ok: true }>['value'];
      }
    | undefined;
  private epoch = -1;
  get activeCount(): number {
    return this.mgr.activeCount;
  }
  hasActiveSkin = (e: EntityHandle): boolean => this.mgr.hasActiveSkin(e);
  skinKeyOf = (e: EntityHandle): string | undefined => this.mgr.skinKeyOf(e);
  publishedPalette = (e: EntityHandle): PublishedSkinPalette | undefined =>
    this.mgr.publishedPalette(e);
  getWorldCapsules = (e: EntityHandle): Float32Array | undefined => this.mgr.getWorldCapsules(e);
  inspect = (): SkinningInspection | undefined => this.mgr.inspect();
  clear(): void {
    this.boundWorld = undefined;
    this.qs = undefined;
    this.epoch = -1;
    this.mgr.clear(false);
  }
  sync(world: World, source: KernelSceneSource): ReadonlySet<EntityHandle> | undefined {
    const reg = (world as { readonly assets?: SnapReader }).assets;
    if (!reg || typeof reg.revision !== 'function' || typeof reg.snapshot !== 'function')
      return undefined;
    if (this.boundWorld !== world) {
      this.clear();
      this.boundWorld = world;
      const [s, ed, gm, gr] = [
        world.query({ read: [Skin, MeshFilter, MeshRenderer] }),
        world.query({ read: [Skin, MeshFilter, MeshRenderer], changed: [Skin] }),
        world.query({ read: [GlobalTransform], changed: [GlobalTransform] }),
        world.query({ read: [GlobalTransform] }),
      ];
      if (s.ok && ed.ok && gm.ok && gr.ok)
        this.qs = { skins: s.value, edits: ed.value, gtMoves: gm, gtRead: gr.value };
    }
    const qs = this.qs;
    if (!qs) return undefined;
    const res = this.mgr.syncStandaloneCpu<EntityHandle>({
      reg,
      epoch: world.getStructureEpoch(),
      prevEpoch: this.epoch,
      gtComp: GlobalTransform,
      gtMovesQ: qs.gtMoves as never,
      skinsForEach: (fn) => qs.skins.forEach((r) => void fn(r.entity)),
      editsForEach: (fn) => qs.edits.forEach((r) => void fn(r.entity)),
      editsMarkObserved: () => qs.edits.markObserved(),
      readMembership: (e) => readSkinMembership(world, Skin, e),
      readJointWorld: (jNum, out) =>
        out.set(qs.gtRead.at(jNum as EntityHandle)?.get(GlobalTransform).world ?? ID_MAT4),
      setSkinPalette: (k, m, c, encoding) => source.setSkinPalette(k, m, c, encoding),
      encodeDqs: encodeDualQuaternionPalette,
    });
    this.epoch = res.nextEpoch;
    return res.rebound;
  }
}
