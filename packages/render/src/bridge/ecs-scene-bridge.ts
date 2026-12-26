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
import * as K from '@forgeax/engine-render-kernel';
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
import { isSingleLayerMediumMaterialAsset } from '../cloud/syncer/medium-surface-wgsl';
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
            readonly skinKey?: K.KernelResourceKey;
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
    readonly lights?: readonly K.KernelStandardLightInput[] | undefined;
    readonly excludedEntities?: ReadonlySet<EntityHandle> | undefined;
    readonly cameraEntity?: EntityHandle | undefined;
    readonly preViewTranslation?: readonly [number, number, number] | undefined;
    readonly stableViewOrigin?: boolean;
  };
const ID_MAT4 = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
type SnapReader = Parameters<typeof K.readCachedSkeletonAsset>[1];
function readJointWorldMatrix(world: World, jNum: number, out: Float32Array): void {
  const je = jNum as EntityHandle;
  if (!world.hasComponent(je, Entity)) {
    out.set(ID_MAT4);
    return;
  }
  const [gt, tr] = [world.get(je, GlobalTransform), world.get(je, Transform)];
  out.set(
    resolveEntityWorldMatrix(world, je, gt.ok ? gt.value : undefined, tr.ok ? tr.value : undefined),
  );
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
    joints: Object.freeze(Array.from(skinJoints, Number)),
  };
}

import { EcsClusterLodStreamingController } from '../kernel/ecs-cluster-lod-streaming';
export class EcsSceneBridge<TWorld = World> extends K.SlabRenderableIndex<TWorld> {
  static create = createEcsSceneSource;
  private instanceVelocity?: InstanceVelocity;
  private instancePlanes?: Float32Array;
  private readonly rows = new K.KernelBridgeRowState();
  private readonly skinManager = new K.KernelSkinPaletteManager();
  private readonly capsuleTracker = new K.KernelCapsuleShadowTracker();
  readonly morphSync = new K.KernelMorphSync();
  getCapsuleShadowState = () => this.capsuleTracker.state;
  private readonly slotDiagnostics = new K.MaterialSlotDiagnosticTracker();
  private readonly velocityVp = new Float32Array(16);
  private readonly velocityPlanes = new Float32Array(24);
  // The material chain and negative lookups stay valid only for a single
  // synchronous collection. Registry and shader edits can occur before the next view.
  private readonly frameMaterials = new Map<
    number,
    ReturnType<EcsAssetBridge['materialCache']['read']>
  >();
  private readonly customVel = new K.KernelCustomVelocityTracker();
  private velocityPrepared = false;
  private materialErrorListener: ((error: unknown) => void) | undefined;
  private streaming?: EcsClusterLodStreamingController;
  private streamingDevice?: Parameters<EcsClusterLodStreamingController['bindGpuDevice']>[0];
  get activeStreaming() {
    return this.streaming;
  }
  get clusterLodStreaming(): EcsClusterLodStreamingController {
    if (!this.kernelSource) throw Error('Streaming requires a kernel scene source');
    if (!this.streaming) {
      const controller = new EcsClusterLodStreamingController(this.kernelSource);
      controller.setActiveMeshUsePredicate((key) => (this.meshToEntities.get(key)?.size ?? 0) > 0);
      if (this.streamingDevice) controller.bindGpuDevice(this.streamingDevice);
      this.streaming = controller;
    }
    return this.streaming;
  }
  setStreamingDevice(assets: K.KernelAssetApi, onSubmittedWorkDone: () => Promise<void>): void {
    this.streamingDevice = { assets, onSubmittedWorkDone };
    this.streaming?.bindGpuDevice(this.streamingDevice);
  }
  private kernelSource: K.KernelSceneSource | undefined;
  private kernelOptions: EcsSceneSourceOptions | undefined;
  private assetBridge: EcsAssetBridge | undefined;
  private boundWorld: World | undefined;
  private trChangedQ: ReturnType<World['query']> | undefined;
  private mfChangedQ: ReturnType<World['query']> | undefined;
  private mrChangedQ: ReturnType<World['query']> | undefined;
  // Only the current sync borrows these handles. Propagation reports changes
  // down the hierarchy even when an ancestor alone was edited.
  private readonly windingCandidates = new Set<number>();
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
          upserts: K.KernelStandardRenderObjectInput[],
          removed: number[],
        ): void;
        clear(): void;
      }
    | undefined;
  private readonly entityMaterialKeyOverrides = new Map<number, Map<number, K.KernelResourceKey>>();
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
  constructor(source?: K.KernelSceneSource, options?: EcsSceneSourceOptions) {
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
            upserts: K.KernelStandardRenderObjectInput[],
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
  registerSurfaceModelProvider = (provider: K.CustomSurfaceModelProvider): void => {
    this.assetBridge?.registerSurfaceModelProvider(provider);
  };
  setSurfaceModelBindings = (
    model: string,
    bindings: readonly K.KernelStandardMaterialCustomBinding[] | undefined,
  ): void => {
    this.assetBridge?.setSurfaceModelBindings(model, bindings);
  };
  resolveMaterialAssetKey(world: World, handle: AssetHandle): K.KernelResourceKey | undefined {
    return this.assetBridge?.ensureMaterialKey(world, handle);
  }
  resolveMeshAssetKey(world: World, handle: AssetHandle): K.KernelResourceKey | undefined {
    return this.assetBridge?.ensureMeshKey(world, handle);
  }
  setEntityMaterialKeyOverride = (
    entity: EntityHandle,
    slot: number,
    materialKey: K.KernelResourceKey | undefined,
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
        bySlot = new Map<number, K.KernelResourceKey>();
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
  registerMesh(i: K.KernelStandardMeshInput) {
    this.assetBridge?.markManualMesh(i.key);
    return this.kernelSource ? this.kernelSource.ensureMesh(i) : K.ok(0 as K.MeshId);
  }
  registerTexture(i: K.KernelStandardTextureInput) {
    this.assetBridge?.markManualTexture(i.key);
    return this.kernelSource ? this.kernelSource.ensureTexture(i) : K.ok(0 as K.TextureId);
  }
  registerMaterial(i: K.KernelStandardMaterialInput) {
    this.assetBridge?.markManualMaterial(i.key);
    return this.kernelSource ? this.kernelSource.ensureMaterial(i) : K.ok(0 as K.MaterialId);
  }
  registerCustomShader(k: K.KernelResourceKey, c: string, o?: K.KernelStandardCustomShaderOptions) {
    return this.kernelSource?.registerCustomShader(k, c, o);
  }
  setRenderTargetTextureResolver = (
    fn: ((t: unknown) => K.KernelResourceKey | undefined) | undefined,
  ) => void this.assetBridge?.setRenderTargetTextureResolver(fn);
  syncPublishedCanvasFrames = (f: readonly PublishedCanvasFrameInput[] | undefined) =>
    void this.assetBridge?.syncPublishedCanvasFrames(f);
  setExternalTextureResolver = (r: unknown) => void this.assetBridge?.setExternalTextureResolver(r);
  bindExternalTextureHost = (h: K.ExternalTextureSyncHostAdapter | undefined) =>
    void this.assetBridge?.setExternalTextureHost(h);
  bindGpuTextureHost = (h: K.GpuTextureBakeHostAdapter | undefined) =>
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
  notifyFrameReceipt = (s: unknown) => {
    const ready = s === 'ready';
    if (this.velocityPrepared) {
      this.velocityPrepared = false;
      this.rows.finishVelocity(ready);
      this.instanceVelocity?.finish(ready);
      this.skinManager.finishVelocity(ready);
      this.customVel.finishVelocity(ready);
    }
    if (ready) this.assetBridge?.notifyFrameSubmitted();
  };
  setSkinPalette = (k: K.KernelResourceKey, m: Float32Array, c?: number): number =>
    this.kernelSource?.setSkinPalette(k, m, c) ?? 0;
  setGpuVertexMeshOverride(eNum: number, k: K.KernelResourceKey | undefined): void {
    this.rows.setGpuVertexOverride(eNum, k);
  }
  resetVelocityHistory = () => {
    this.velocityPrepared = false;
    this.instanceVelocity?.clear();
    this.rows.resetVelocityHistory();
    this.skinManager.resetVelocity();
    this.customVel.resetHistory();
  };
  setMediumCustomBindings = (b: readonly K.KernelStandardMaterialCustomBinding[]) =>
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
    matKeys: readonly K.KernelResourceKey[],
    rawMatKeys: readonly number[],
  ) {
    const bridge = this.assetBridge;
    if (!bridge) return undefined;
    const meshes: K.KernelResourceKey[] = [];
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
  scopeMeshKey = (meshKey: number): K.KernelResourceKey => this.scopeResidentMesh(meshKey, false);
  private scopeResidentMesh(meshKey: number, positionOnly: boolean): K.KernelResourceKey {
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
    renderer: K.KernelStandardSceneRenderer,
    texVal: import('@forgeax/engine-types').MaterialTextureValue,
    materialHandle: number,
  ): K.TextureId | undefined {
    const k = this.assetBridge?.resolveMaterialTexture(world, texVal, materialHandle);
    return k === undefined || !this.kernelSource
      ? undefined
      : (renderer.getTextureId?.(this.kernelSource.scopeKey(k)) ?? renderer.getTextureId?.(k));
  }
  resolveTextureAssetId(
    world: World,
    renderer: K.KernelStandardSceneRenderer,
    h: AssetHandle,
  ): K.TextureId | undefined {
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
    K.extractFrustumPlanes(vp, this.velocityPlanes);
  }
  collectVelocityDraws(
    getMeshRec: (k: K.KernelResourceKey) => K.VelocityMeshRecordInput | undefined,
    assets?: K.SkinVelBufferApi,
    supportsCompute = true,
    activeClusterLodEnabled = false,
    gpuDriven = false,
    emitMaterialClassification = false,
    instanceViewProj?: Float32Array,
    occludeStaticDepth = false,
    view?: { readonly viewProj: Float32Array; readonly width: number; readonly height: number },
  ): K.SceneVelocityDrawItem[] {
    const [src, world, ab, mat] = [
      this.kernelSource,
      this.boundWorld,
      this.assetBridge,
      new Float32Array(16),
    ];
    if (!src || !world) return [];
    this.velocityPrepared = true;
    const reg = (world as unknown as { readonly assets?: K.KernelAssetBridgeRegistryLike }).assets;
    const slabs =
      src.supportsScene4Bgl && !this.hasActivePvt ? ext.getWorldNativeSlabs(world) : undefined;
    this.frameMaterials.clear();
    const readMaterial = (h: number) => this.velocityMaterial(world, ab, h)?.asset;
    const admittedCull = (eNum: number, submesh: number) => {
      const id = this.rows.resolveMemberEntityId(eNum, submesh);
      return id === undefined ? undefined : src.getObjectCullMode(id);
    };
    if (instanceViewProj) this.instancePlanes ??= new Float32Array(24);
    const planes = instanceViewProj ? this.instancePlanes : undefined;
    if (planes && instanceViewProj) K.extractFrustumPlanes(instanceViewProj, planes);
    // Shader imports can change between collections without a material revision.
    // Share both hits and misses only during this synchronous traversal.
    let programs: VelocityPrograms | undefined;
    if (view) this.updateVelocityPlanes(view);
    const draws = this.rows.collectVelocityDraws(
      this.entities,
      (eNum) => {
        if (!world.hasComponent(eNum as EntityHandle, Entity)) return undefined;
        // A slab-bound draw must use the scene's published world matrix. Rebuilding
        // it from local poses can make the color pass fail against its own depth.
        const translatedRigid =
          this.hasActivePvt &&
          !this.rows.hasInstanceRows(eNum) &&
          !this.skinManager.hasEntity(eNum);
        if (slabs || translatedRigid) {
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
        readJointWorldMatrix(world, eNum, mat);
        if (this.hasActivePvt) {
          mat[12] = (mat[12] ?? 0) + this.lastPvt[0];
          mat[13] = (mat[13] ?? 0) + this.lastPvt[1];
          mat[14] = (mat[14] ?? 0) + this.lastPvt[2];
        }
        return mat;
      },
      (k) => (typeof k === 'number' ? this.scopeResidentMesh(k, true) : src.scopeKey(k)),
      getMeshRec,
      assets
        ? {
            manager: this.skinManager,
            assets,
            supportsCompute,
            preViewTranslation: this.hasActivePvt ? this.lastPvt : undefined,
            readJointWorld: (jNum, out) => readJointWorldMatrix(world, jNum, out),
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
        ? K.buildBridgeVelocityEntityExtra({
            writeAllStaticVelocity: gpuDriven,
            outsideView: view
              ? (eNum, entry, model) => {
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
                  if (!row || row.skinned || (row.objFlags & K.OBJ_FLAG_FRUSTUM_CULLED) === 0)
                    return false;
                  const b = row.localBoundsMin,
                    c = row.localBoundsMax;
                  if (
                    !b ||
                    !c ||
                    !(b[0] <= c[0] && b[1] <= c[1] && b[2] <= c[2]) ||
                    !Number.isFinite(b[0] + b[1] + b[2] + c[0] + c[1] + c[2])
                  )
                    return false;
                  return !K.testLocalAabbAgainstFrustumCpu(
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
              : undefined,
            emitMaterialClassification,
            isNonSurfaceMesh: (mh) => ab.isNonSurfaceMeshTopology(mh),
            readMaterial,
            admittedCull,
            isSingleLayerMedium: isSingleLayerMediumMaterialAsset,
            resolveOpaqueSubmeshRanges: (eNum, entry) =>
              K.resolveOpaqueVelocitySubmeshRanges(
                ab.getMeshSubmeshMeta(entry.meshHandle),
                ab.getMeshDefaultMaterials(entry.meshHandle) as
                  | readonly (number | undefined)[]
                  | undefined,
                entry.materialHandles,
                readMaterial,
                isSingleLayerMediumMaterialAsset,
                activeClusterLodEnabled &&
                  (ab.hasClusterLodMesh(entry.meshHandle) ||
                    src.hasMeshClusterLod?.(entry.meshHandle))
                  ? (section) => this.getEntityRenderObjectId(eNum, section)
                  : undefined,
                (submesh) => admittedCull(eNum, submesh),
              ),
            hasUntrackedDisp: K.hasMaterialValuesUntrackedDisplacement,
            hasFinishHook: (m) => K.customSurfaceDefinesFinishHook(m, reg?.shaderRegistry),
            resolveLodChain: (eNum, meshHandle) => {
              if (this.clusterLodBypassed.has(eNum)) return undefined;
              const activeMeshKeys = this.rows.lodTracker.getActiveMeshKeys(eNum);
              const chain = activeMeshKeys ? ab.resolveMeshLodChain(world, meshHandle) : undefined;
              if (!activeMeshKeys || !chain) return undefined;
              const allMeshKeys = [meshHandle];
              for (const lv of chain.levels)
                if (lv.meshKey !== undefined) allMeshKeys.push(lv.meshKey);
              return { allMeshKeys, activeMeshKeys };
            },
          })
        : undefined,
      (eNum, base) => {
        const transforms = readRenderArrayView(
          world,
          eNum as EntityHandle,
          Instances,
          'transforms',
        );
        if (!transforms || base.currJointsBuf !== undefined) return undefined;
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
          );
        }
        return this.collectClusterMembers(src, eNum, base, Math.floor(transforms.length / 16));
      },
    );
    this.frameMaterials.clear();
    return draws;
  }
  private instanceDepthBounds(src: K.KernelSceneSource, eNum: number) {
    const slot = this.resolveMemberObjectSlot(eNum as EntityHandle);
    const row = slot === undefined ? undefined : src.getObjectByObjectId(slot);
    if (!row || !(row.objFlags & K.OBJ_FLAG_FRUSTUM_CULLED)) return undefined;
    const entry = this.entities.get(eNum);
    return entry && this.getMeshLocalAabb(entry.meshHandle);
  }
  private collectClusterMembers(
    src: K.KernelSceneSource,
    eNum: number,
    base: K.SceneVelocityDrawItem,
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
    reg: K.KernelAssetBridgeRegistryLike,
    ab: EcsAssetBridge,
    assets: K.SkinVelBufferApi,
    supportsCompute: boolean,
    eNum: number,
    entry: K.SlabRenderableEntry,
    mode: 'rigid' | 'skinned',
    programs: VelocityPrograms,
  ): K.VelocityCustomSurfaceResolution | undefined {
    const matH = entry.materialHandles[0] ?? 0;
    const asset = matH > 0 ? this.velocityMaterial(world, ab, matH)?.asset : undefined;
    if (asset && !programs.has(asset)) {
      programs.set(asset, ab.resolveCustomVelocityProgram(reg, asset));
    }
    // Clear any previous program even for rigid materials. A replacement
    // invalidates history, but it needs no mesh readers or packing callbacks.
    const prog = asset ? programs.get(asset) : undefined;
    if (prog === undefined) return this.customVel.clearEntityProgram(eNum);
    return K.resolveBridgeEntityCustomVelocity({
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
      buildVb: K.buildKernelCustomVelocityVb,
    });
  }
  private ensureSlabChain(world: World, slabs: ext.EcsNativeSlabSet, entity: EntityHandle): number {
    const [num, pRaw] = [Number(entity), world[worldRead].getFieldValue(entity, ChildOf, 'parent')];
    const pSlot =
      pRaw !== undefined &&
      pRaw !== ENTITY_NULL_RAW &&
      world.hasComponent(pRaw as EntityHandle, Entity)
        ? this.ensureSlabChain(world, slabs, pRaw as EntityHandle)
        : ext.ECS_INVALID_SLAB_SLOT;
    const [existed, slot] = [
      slabs.slotOfEntity(num) !== undefined,
      slabs.ensureEntitySlot(num, undefined, pSlot),
    ];
    if (!existed && world.hasComponent(entity, Transform)) {
      const tr = world.get(entity, Transform);
      if (tr.ok) slabs.writeLocalTrs(slot, tr.value.pos, tr.value.quat, tr.value.scale);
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
  ): K.KernelResolvedSkin {
    const src = this.kernelSource;
    if (!src) return K.KERNEL_NO_SKIN;
    const skinComp = (world.components.resolve(Skin.name) as typeof Skin | undefined) ?? Skin;
    const info = readSkinMembership(world, skinComp, entity);
    const jointsHaveTr =
      !info || info.joints.every((j) => world.hasComponent(j as EntityHandle, Transform));
    const binding = this.skinManager.resolveEntityBinding({
      eNum: Number(entity),
      supportsScene4Bgl: src.supportsScene4Bgl && jointsHaveTr,
      custom: this.kernelOptions?.resolveSkin?.(entity, world),
      info,
      reg: (world as { readonly assets?: SnapReader }).assets,
      allocateSkinRange: (jc) => src.allocateSkinRange(jc),
      releaseSkinRange: (off, jc) => src.releaseSkinRange(off, jc),
      bindSlabJoints: (slabKey, joints, off, ibms) =>
        slabs.setEntitySkinBindings(
          slabKey,
          this.buildSkinBoneBindings(world, slabs, joints, off, ibms),
        ),
      clearSlabJoints: (slabKey) => slabs.setEntitySkinBindings(slabKey, []),
      readJointWorld: (jNum, out) => readJointWorldMatrix(world, jNum, out),
    });
    // World joints already contain the mesh transform. The identity row becomes
    // just the view translation at publication. Apply it after blending as a point.
    return this.hasActivePvt && !binding.useEntityWorld
      ? { ...binding, skinInLocalSpace: true }
      : binding;
  }
  private clearTrackedEntity(
    world: World,
    eNum: number,
    slabs: ext.EcsNativeSlabSet,
    removed: number[],
  ): void {
    const rep = K.getReplicaMaterialSlotResolver(world)?.(eNum, 0);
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
  extractSubsurfaceProfiles(world: World): readonly K.SubsurfaceProfileEntry[] {
    const handles = new Set<number>();
    for (const mk of this.materialUse.materials()) if (mk > 0) handles.add(mk);
    const assets = (world as unknown as { readonly assets?: K.MaterialSnapshotReaderLike }).assets;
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
    return K.collectKernelSubsurfaceProfiles(assets, handles, K.MaterialChainSnapshotCache);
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
  ): { readonly matKeys: K.KernelResourceKey[]; readonly rawMatKeys: number[] } {
    const eNum = Number(entity);
    const deform = this.deformation.getDeformedMeshInfo(eNum);
    const base = K.resolveBridgeSubmeshMaterials({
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
      replicaResolver: K.getReplicaMaterialSlotResolver(world),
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
      K.isRigidUniformPositiveScaleMatrix(worldMatrix);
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
  private extractInstanceEmitFields(
    ir:
      | {
          ok: true;
          value: {
            transforms: Float32Array;
            colors: Float32Array;
            numCustomDataFloats: number;
            customData: Float32Array;
            randomSeed: number;
          };
        }
      | { ok: false },
  ): {
    instanceTransforms: Float32Array | undefined;
    instanceColors: Float32Array | undefined;
    instanceNumCustomDataFloats: number | undefined;
    instanceCustomData: Float32Array | undefined;
    instanceRandomSeed: number | undefined;
    hasInstancesComponent: boolean;
  } {
    if (!ir.ok) {
      return {
        instanceTransforms: undefined,
        instanceColors: undefined,
        instanceNumCustomDataFloats: undefined,
        instanceCustomData: undefined,
        instanceRandomSeed: undefined,
        hasInstancesComponent: false,
      };
    }
    const v = ir.value;
    return {
      instanceTransforms: v.transforms,
      instanceColors: v.colors.length > 0 ? v.colors : undefined,
      instanceNumCustomDataFloats: v.numCustomDataFloats,
      instanceCustomData: v.customData.length > 0 ? v.customData : undefined,
      instanceRandomSeed: v.randomSeed,
      hasInstancesComponent: true,
    };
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
  private emitUpserts(
    world: World,
    slabs: ext.EcsNativeSlabSet,
    entity: EntityHandle,
    vis: ReturnType<typeof resolveVisibility>,
    excl: ReadonlySet<EntityHandle> | undefined,
    upserts: K.KernelStandardRenderObjectInput[],
    removed: number[],
  ): void {
    const eNum = Number(entity);
    if (!this.shouldEmitStandardMesh(world, entity, vis, excl, true)) {
      this.clearTrackedEntity(world, eNum, slabs, removed);
      return;
    }
    const [fr, rr] = [world.get(entity, MeshFilter), world.get(entity, MeshRenderer)];
    if (!fr.ok || !rr.ok || !(Number(fr.value.assetHandle) > 0)) return;
    const meshKey = Number(fr.value.assetHandle);
    this.ensureSlabChain(world, slabs, entity);
    const skin = this.resolveSkinBinding(world, slabs, entity);
    const isSkinned = skin.skinSlot > 0 || skin.skinKey !== undefined;
    const read = world[worldRead];
    const cast = read.getFieldValue(entity, ShadowParticipation, 'cast');
    const layer = read.getFieldValue(entity, Layer, 'value');
    const ir = world.hasComponent(entity, Instances)
      ? world.get(entity, Instances)
      : { ok: false as const };
    const gt = world.get(entity, GlobalTransform);
    const tr = world.get(entity, Transform);
    const worldMatrix = resolveEntityWorldMatrix(
      world,
      entity,
      gt.ok ? gt.value : undefined,
      tr.ok ? tr.value : undefined,
    );
    let retryLayout = false;
    if (this.kernelOptions?.autoSyncAssets !== false) {
      const single = this.singleRigidMaterial(eNum, rr.value.materials, isSkinned);
      retryLayout =
        this.assetBridge?.syncMeshForDraw(world, fr.value.assetHandle, single)?.retry === true;
    }
    const nonSurface = this.assetBridge?.isNonSurfaceMeshTopology(meshKey) === true;
    const mirrored = !nonSurface && K.isMirroredWorldMatrix(worldMatrix);
    const { matKeys, rawMatKeys } = this.resolveSubmeshMaterials(
      world,
      entity,
      fr.value.assetHandle,
      meshKey,
      rr.value.materials,
      false,
      isSkinned,
      mirrored,
    );
    this.indexKernelAssets(eNum, meshKey, rawMatKeys);
    // Retain asset dependencies, but never emit an unregistered numeric key.
    // The bridge retries refused layouts even when no ECS component changes.
    if (retryLayout) matKeys.fill(0);
    const hasLodChain = this.resolveDiscreteLodChainActive(
      eNum,
      meshKey,
      ir.ok,
      isSkinned,
      rawMatKeys,
      worldMatrix,
    );
    const castShadow = !nonSurface && !this.capsuleTracker.isSuppressed(eNum) && cast !== 0;
    this.rows.emitEntity({
      eNum,
      meshKey,
      matKeys,
      worldMatrix,
      ...this.extractInstanceEmitFields(ir),
      requiresInstanceRows: this.requiresInstanceRows(meshKey, ir.ok, castShadow),
      supportsScene4Bgl: this.kernelSource?.supportsScene4Bgl === true,
      hasLodChain,
      getMeshLocalAabb: (effKey) => this.assetBridge?.getMeshLocalAabb(effKey),
      skin,
      castShadow,
      slotCastsShadow: (s) =>
        (rawMatKeys[s] ?? 0) === 0 ||
        (this.assetBridge?.materialHasShadowCasterPass(rawMatKeys[s] ?? 0) ?? true),
      receiveShadow: read.getFieldValue(entity, ShadowParticipation, 'receive') !== 0,
      frustumCulled: rr.value.frustumCulled !== false,
      rayTracingFarField: rr.value.rayTracingFarField === true,
      rayTracingMinLod: Math.max(0, Math.trunc(rr.value.rayTracingMinLod ?? 0)),
      renderLayers: rr.value.renderLayers,
      lightingChannels: rr.value.lightingChannels,
      tint: rr.value.tint,
      layerValue: layer ?? 0,
      mirrored,
      nonSurface,
      resolveMirroredMatKeys: (m) =>
        this.resolveSubmeshMaterials(
          world,
          entity,
          fr.value.assetHandle,
          meshKey,
          rr.value.materials,
          false,
          isSkinned,
          m,
        ).matKeys,
      resolveSubmeshMeshKey: this.assetBridge
        ? (s) =>
            this.assetBridge?.resolveSubmeshMeshKey(
              world,
              meshKey,
              this.rows.getEffectiveMeshKey(eNum, meshKey),
              rawMatKeys[s] ?? 0,
              true,
            ) ?? meshKey
        : undefined,
      resolveExtraPassMatKeys: this.assetBridge
        ? (s) => this.assetBridge?.getExtraPassMaterialKeys(rawMatKeys[s] ?? 0)
        : undefined,
      upserts,
      removed,
      onReleaseRow: (rid) => slabs.removeEntity(-rid),
    });
  }
  private bindUpsertTopology(
    world: World,
    source: K.KernelSceneSource,
    slabs: ext.EcsNativeSlabSet,
    upserts: readonly K.KernelStandardRenderObjectInput[],
  ): void {
    if (!source.supportsScene4Bgl) return;
    for (const u of upserts) {
      const eNum = this.rows.entityNumOfRow(u.entityId) ?? K.entityNumFromRowId(u.entityId);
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
    if (this.trChangedQ?.ok) {
      this.trChangedQ.value.forEach((row) => {
        sawTrChange = true;
        const eNum = Number(row.entity);
        if (this.rows.isTracked(eNum)) this.windingCandidates.add(eNum);
        const slot = slabs.slotOfEntity(eNum);
        if (slot !== undefined) {
          const tr = row.get(Transform);
          slabs.writeLocalTrs(slot, tr.pos, tr.quat, tr.scale);
        }
        if (
          (reemit && this.rows.isTracked(eNum)) ||
          (incremental &&
            (this.needsClusterLodTransformCheck(eNum) || this.rows.isInstancedLodEntity(eNum)))
        ) {
          reemit ??= new Set<number>();
          reemit.add(eNum);
        }
      });
    }
    if (incremental && sawTrChange && this.rows.trackedEntityCount > 0) {
      const flipped = this.rows.collectMirrorFlippedEntities(
        (eNum) => {
          const ent = eNum as EntityHandle;
          if (!world.hasComponent(ent, Entity)) return undefined;
          const [gt, tr] = [world.get(ent, GlobalTransform), world.get(ent, Transform)];
          return resolveEntityWorldMatrix(
            world,
            ent,
            gt.ok ? gt.value : undefined,
            tr.ok ? tr.value : undefined,
          );
        },
        (eNum) => {
          const mh = this.entities.get(eNum)?.meshHandle ?? 0;
          return mh > 0 && this.assetBridge?.isNonSurfaceMeshTopology(mh) === true;
        },
        // Manually scheduled worlds can have local edits not yet propagated.
        this.kernelOptions?.autoPropagateTransforms === false ? undefined : this.windingCandidates,
      );
      if (flipped.length) {
        reemit ??= new Set<number>();
        for (const eNum of flipped) reemit.add(eNum);
      }
    }
    this.windingCandidates.clear();
    // With scene bindings the instance synchronizer owns this change cursor.
    // Draining it here would lose edits made by callbacks after row emission.
    if (!this.kernelSource?.supportsScene4Bgl && reemit && this.instChangedQ?.ok) {
      const target = reemit;
      this.instChangedQ.value.forEach((row) => {
        const eNum = Number(row.entity);
        if (this.rows.isTracked(eNum)) target.add(eNum);
      });
    }
    return reemit;
  }
  private syncTransformDeltas(
    world: World,
    source: K.KernelSceneSource,
    slabs: ext.EcsNativeSlabSet,
    vis: ReturnType<typeof resolveVisibility>,
    excl: ReadonlySet<EntityHandle> | undefined,
    incremental: boolean,
    gtOnlyDirty: readonly number[],
    upserts: K.KernelStandardRenderObjectInput[],
    removed: number[],
  ): void {
    let reemit =
      (!source.supportsScene4Bgl || this.hasActivePvt) && incremental
        ? new Set<number>()
        : undefined;
    if (incremental && gtOnlyDirty.length > 0) {
      reemit ??= new Set<number>();
      for (const eNum of gtOnlyDirty) reemit.add(eNum);
    }
    reemit = this.collectMovedRows(world, slabs, incremental, reemit);
    if (!reemit?.size) return;
    const already = new Set(
      upserts.map((u) => this.rows.entityNumOfRow(u.entityId) ?? K.entityNumFromRowId(u.entityId)),
    );
    for (const eNum of reemit) {
      if (!already.has(eNum) && world.hasComponent(eNum as EntityHandle, Entity)) {
        this.emitUpserts(world, slabs, eNum as EntityHandle, vis, excl, upserts, removed);
      }
    }
  }
  private drainVisibilityChanges(): boolean {
    if (!this.visChangedQ?.ok) return false;
    let changed = false;
    this.visChangedQ.value.forEach(() => {
      changed = true;
    });
    return changed;
  }
  private consumeRendererChanges(
    world: World,
    structural: boolean,
    seen: Set<number>,
    fn: (e: EntityHandle) => void,
  ): void {
    const emit = (entity: EntityHandle) => {
      const n = Number(entity);
      if (seen.has(n)) return;
      seen.add(n);
      fn(entity);
    };
    if (structural) {
      const lost = (entity: EntityHandle) => {
        if (this.rows.isTracked(Number(entity))) emit(entity);
      };
      for (const cursor of this.removedInputs)
        world[worldRead].readRemoved(cursor.component, cursor, lost);
    }
    for (const q of [
      this.mfChangedQ,
      this.mrChangedQ,
      this.skinChangedQ,
      this.spChangedQ,
      this.layerChangedQ,
    ]) {
      if (!q?.ok) continue;
      q.value.forEach((row) => {
        emit(row.entity);
      });
    }
  }
  private reconcileStructuralEntities(
    world: World,
    slabs: ext.EcsNativeSlabSet,
    vis: ReturnType<typeof resolveVisibility>,
    excl: ReadonlySet<EntityHandle> | undefined,
    emitAll: boolean,
    relEpoch: number,
    emitted: Set<number>,
    upserts: K.KernelStandardRenderObjectInput[],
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
        } else if (relEpoch !== -1) this.ensureSlabChain(world, slabs, row.entity);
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
    [this.lastStructEpoch, this.lastRelEpoch] = [structEpoch, relEpoch];
    const nextExcl = excl?.size ? excl : undefined;
    const exclChanged =
      (nextExcl?.size ?? 0) !== (this.lastExcl?.size ?? 0) ||
      (nextExcl !== undefined &&
        this.lastExcl !== undefined &&
        [...nextExcl].some((e) => !this.lastExcl?.has(e)));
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
    upserts: K.KernelStandardRenderObjectInput[],
    removed: number[],
    elapsedSeconds?: number,
  ): void {
    if (this.kernelOptions?.autoSyncAssets === false || !this.assetBridge) return;
    const changed = this.assetBridge.syncTrackedRevisions(world, elapsedSeconds);
    const [rm, rmat] = [
      this.streaming?.mergeRepublishedMeshKeys(changed) ?? changed,
      this.assetBridge.consumeReplacedMaterialKeys(),
    ];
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
    upserts: K.KernelStandardRenderObjectInput[],
    removed: number[],
  ): void {
    const excl = options?.excludedEntities;
    const changed = this.capsuleTracker.sync({
      world,
      comps: { CapsuleShadow, MeshFilter, MeshRenderer, ShadowParticipation },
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
        this.skinManager.getWorldCapsules(n, (j, out) => readJointWorldMatrix(world, j, out)),
    });
    for (const n of changed)
      this.emitUpserts(world, slabs, n as EntityHandle, vis, excl, upserts, removed);
  }
  private syncInstanceAndLodFrame(
    world: World,
    source: K.KernelSceneSource,
    slabs: ext.EcsNativeSlabSet,
    vis: ReturnType<typeof resolveVisibility>,
    options: EcsSceneSourceSyncOptions | undefined,
    emitted: ReadonlySet<number>,
    instanceEpoch: number,
    upserts: K.KernelStandardRenderObjectInput[],
    removed: number[],
  ): void {
    if (this.instChangedQ?.ok && source.supportsScene4Bgl) {
      this.instChangedQ.value.forEach((row) => {
        const eNum = Number(row.entity);
        // Full emission already read Instances and queued its payload. Drain the query,
        // but revisit those rows if a callback wrote Instances during this sync.
        if (emitted.has(eNum) && world[worldRead].getComponentEpoch(Instances) === instanceEpoch)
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
        readJointWorldMatrix(world, eNum, out);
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

  private configureViewOrigin(source: K.KernelSceneSource, options?: EcsSceneSourceSyncOptions) {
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

  private translateUpserts(upserts: readonly K.KernelStandardRenderObjectInput[]) {
    if (this.retainViewOrigin) return this.lastPvt;
    if (this.hasActivePvt) K.shiftKernelUpsertsByTranslation(upserts, this.lastPvt);
    return undefined;
  }

  private commitSyncedFrame(
    world: World,
    source: K.KernelSceneSource,
    slabs: ext.EcsNativeSlabSet,
    sortConfigBits: number,
    upserts: readonly K.KernelStandardRenderObjectInput[],
    removed: readonly number[],
    rebase: boolean,
    options?: EcsSceneSourceSyncOptions,
  ): K.Result<
    { readonly syncMeta: K.KernelSceneSourceSyncMeta; readonly dirtyTransforms: number },
    K.KernelError
  > {
    const cpuSkinUpdated = this.skinManager.flushCpuPalettes(
      (k, m, c) => source.setSkinPalette(k, m, c),
      encodeDualQuaternionPalette,
    );
    let syncMeta: K.KernelSceneSourceSyncMeta = {
      hasTransparent: source.hasTransparent,
      skinnedObjectCount: source.skinnedObjectCount,
    };
    const canDelta = source.supportsScene4Bgl && typeof source.commitSceneDelta === 'function';
    if (upserts.length > 0 || removed.length > 0 || !canDelta || rebase) {
      const ir = source.syncIncremental({
        preViewTranslation: this.translateUpserts(upserts),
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
    }
    let dirtyTransforms = 0;
    const hadDelta = this.hasSceneDelta(upserts.length, removed.length, cpuSkinUpdated) || rebase;
    if (canDelta) {
      const recRev = source.recoveryRevision ?? 0;
      if (recRev !== this.lastSourceRecoveryRev) {
        this.lastSourceRecoveryRev = recRev;
        slabs.markAllDirtyForReplay();
      }
      const cr = source.commitSceneDelta(
        (writer) => {
          dirtyTransforms = slabs.flushToKernel(writer, (oid, mat) =>
            source.mirrorObjectWorld?.(oid, mat),
          ).dirtyLocalRows;
          this.rows.flushInstances(source, writer);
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
    return K.ok({ syncMeta, dirtyTransforms });
  }
  private static readonly DEFORM_HOOKS: K.KernelDeformationSyncHooks = {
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
  private syncDeformation(world: World, source: K.KernelSceneSource): readonly number[] {
    return this.deformation.sync({
      world,
      read: world[worldRead],
      source,
      hooks: EcsSceneBridge.DEFORM_HOOKS,
      hasExternalOverride: (n) => this.rows.hasExternalGpuVertexOverride(n),
      setOverride: (n, k) => this.rows.setGpuVertexOverride(n, k),
    });
  }
  private emitReboundEntities(
    world: World,
    slabs: ReturnType<typeof ext.attachWorldNativeSlabs>,
    ids: Iterable<number> | undefined,
    vis: ReturnType<typeof resolveVisibility>,
    excl: ReadonlySet<EntityHandle> | undefined,
    emitted: Set<number>,
    upserts: K.KernelStandardRenderObjectInput[],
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
  private drainGlobalTransformMoves(world: World, syncAllTracked: boolean): number[] {
    const out: number[] = [];
    if (!this.gtChangedQ?.ok) return out;
    this.gtChangedQ.value.forEach((row) => {
      const eNum = Number(row.entity);
      if (this.skinManager.hasCpuJointUses)
        this.skinManager.moveJoint(eNum, row.get(GlobalTransform).world, 0);
      if (!this.rows.isTracked(eNum)) return;
      this.windingCandidates.add(eNum);
      // Non-4BGL (WebGL2) and translated rows are detached from slab propagation. An ancestor can
      // change a child's global pose without editing its local Transform.
      const needsSync =
        syncAllTracked ||
        !world.hasComponent(row.entity, Transform) ||
        this.rows.isInstancedLodEntity(eNum) ||
        this.needsClusterLodTransformCheck(eNum);
      if (needsSync) out.push(eNum);
    });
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
    const nextPvt = preViewTranslation ?? [0, 0, 0];
    const pvtChanged =
      nextPvt[0] !== this.lastPvt[0] ||
      nextPvt[1] !== this.lastPvt[1] ||
      nextPvt[2] !== this.lastPvt[2];
    this.lastPvt = [nextPvt[0], nextPvt[1], nextPvt[2]];
    this.hasActivePvt = nextPvt[0] !== 0 || nextPvt[1] !== 0 || nextPvt[2] !== 0;
    return pvtChanged;
  }

  private syncSurfaceSubsystem(
    world: World,
    elapsedSeconds: number,
    upserts: K.KernelStandardRenderObjectInput[],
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
    upserts: K.KernelStandardRenderObjectInput[],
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

  sync(
    world: World,
    options?: EcsSceneSourceSyncOptions,
  ): K.Result<K.KernelSceneSourceSyncMeta, K.KernelError> {
    const source = this.kernelSource;
    if (!source) return K.ok({ hasTransparent: false });
    this.beginWorldSync(world);
    const [slabs, sortCfg] = [ext.attachWorldNativeSlabs(world), getTransparentSortConfig(world)];
    const sortConfigBits = K.packTransparentSortConfigBits(
      sortCfg.mode as 0 | 1 | 2 | 3,
      sortCfg.yzAlpha,
      true,
    );
    const [structEpoch, relEpoch, fullScan] = [
      world.getStructureEpoch(),
      world[worldRead].getRelationshipEpoch(ChildOf),
      this.boundWorld !== world,
    ];
    const [vis, emitted, upserts, removed] = [
      resolveVisibility(world),
      new Set<number>(),
      [] as K.KernelStandardRenderObjectInput[],
      [] as number[],
    ];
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
    const visChanged = this.drainVisibilityChanges();
    const emitAll = fullScan || republish || flagsChanged || this.rejectedRemovals !== undefined;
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
    const relEpochForReconcile = relEpoch !== prevRelEpoch ? relEpoch : -1;
    const deformChanged = this.syncDeformation(world, source);
    const instanceEpoch = source.supportsScene4Bgl
      ? world[worldRead].getComponentEpoch(Instances)
      : 0;
    if (emitAll || structChanged || visChanged) {
      this.reconcileStructuralEntities(
        world,
        slabs,
        vis,
        options?.excludedEntities,
        emitAll,
        relEpochForReconcile,
        emitted,
        upserts,
        removed,
      );
    }
    this.consumeRendererChanges(world, structChanged, emitted, (e) =>
      this.emitUpserts(world, slabs, e, vis, options?.excludedEntities, upserts, removed),
    );
    this.emitReboundEntities(
      world,
      slabs,
      deformChanged,
      vis,
      options?.excludedEntities,
      emitted,
      upserts,
      removed,
    );
    this.emitReboundEntities(
      world,
      slabs,
      skelRebound,
      vis,
      options?.excludedEntities,
      emitted,
      upserts,
      removed,
    );
    this.syncAssetRevisions(
      world,
      slabs,
      vis,
      options?.excludedEntities,
      upserts,
      removed,
      options?.elapsedSeconds,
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
      this.retryHiddenPreparations(world, pending, emitted, vis, options?.excludedEntities);
    this.syncCapsuleState(world, slabs, vis, options, upserts, removed);
    this.syncMorphFrame(world, source, slabs, vis, options, upserts, removed);
    this.syncSurfaceSubsystem(world, elapsedSeconds, upserts, removed);
    this.flushDirtyMaterialOverrides(
      world,
      slabs,
      vis,
      options?.excludedEntities,
      emitted,
      upserts,
      removed,
    );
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
    this.syncStatsState = {
      upserts: upserts.length,
      dirtyTransforms,
      removed: removals.length,
      trackedEntities: this.rows.trackedEntityCount,
      fullScan,
    };
    return K.ok(syncMeta);
  }
  private syncMorphFrame(
    world: World,
    source: K.KernelSceneSource,
    slabs: ReturnType<typeof ext.attachWorldNativeSlabs>,
    vis: VisibilitySnapshot,
    options: EcsSceneSourceSyncOptions | undefined,
    upserts: K.KernelStandardRenderObjectInput[],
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
      [] as K.KernelStandardRenderObjectInput[],
      [] as number[],
    ];
    for (const eNum of entityNums) {
      if (world.hasComponent(eNum as EntityHandle, Entity)) {
        this.emitUpserts(world, slabs, eNum as EntityHandle, vis, undefined, upserts, removed);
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
    this.pendingHiddenPreparations = undefined;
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
  renderer: K.KernelStandardSceneRenderer,
  options?: EcsSceneSourceOptions,
): K.Result<EcsSceneBridge<World>, K.KernelError> {
  const r = renderer.createSceneSource(options?.namespace ?? 'ecs');
  if (!r.ok) return r;
  const kernel = (renderer as { readonly kernel?: K.RenderKernelExecutionTarget }).kernel;
  const caps = kernel ? K.resolveKernelCapabilities(kernel, renderer, 'rgba16float') : undefined;
  const materialContext =
    options?.materialContext ??
    (caps ? renderMaterialContext(caps.rhiCaps, caps.deviceLimits).materialContext : undefined);
  const bridge = new EcsSceneBridge<World>(r.value, { ...options, materialContext });
  K.bindRendererTextureHosts(bridge.assets, renderer as never);
  return K.ok(bridge);
}
export class EcsSkinSync {
  private readonly mgr = new K.KernelSkinPaletteManager();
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
  publishedPalette = (e: EntityHandle): K.PublishedSkinPalette | undefined =>
    this.mgr.publishedPalette(e);
  getWorldCapsules = (e: EntityHandle): Float32Array | undefined => this.mgr.getWorldCapsules(e);
  inspect = (): K.SkinningInspection | undefined => this.mgr.inspect();
  clear(): void {
    this.boundWorld = undefined;
    this.qs = undefined;
    this.epoch = -1;
    this.mgr.clear(false);
  }
  sync(world: World, source: K.KernelSceneSource): ReadonlySet<EntityHandle> | undefined {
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
      setSkinPalette: (k, m, c) => source.setSkinPalette(k, m, c),
      encodeDqs: encodeDualQuaternionPalette,
    });
    this.epoch = res.nextEpoch;
    return res.rebound;
  }
}
