import type {
  BatchedMeshInternal,
  DirectSceneSyncOutput,
  FastObject3D,
  StaticGroupRowVisibilitySnapshot,
  StaticGroupState,
  TrackedMeshState,
  TrackedRow,
} from './direct-scene-state';

export type { DirectSceneSyncOutput, TrackedMeshState, TrackedRow } from './direct-scene-state';

import { computeMeshSub0TriCount } from './direct-geometry-packing';
import {
  bindDynamicRowTransformSlab,
  buildSpriteBillboardMatrix,
  computeInstancedLocalBounds,
  computeMeshFlags,
  finiteMatrix,
  identityElements,
  readMaterialUvChannel,
  updateSkinnedShadowKeepSphere,
  warmSubtreeShaders,
} from './direct-scene-geometry';
import {
  type CachedSkinSlot,
  DEFAULT_SKELETON_UPDATE,
  isAffineMat4,
  matsEqual16,
  type StandardSkeletonCache,
  updateStandardSkeletonFast,
  writeSkinnedJoints,
} from './direct-scene-skinning';
import {
  auditStaticGroupIfNeeded,
  canReuseStaticSubtree,
  createStaticGroupState,
  finalizeStaticGroupCapture,
  isStaticGroupOutsideView,
  readObjectRefScalar,
  refreshStaticGroupMaterials,
} from './direct-scene-static-groups';
// Direct O(dirty) Three.js scene walker writing binary FXK1 SceneDelta straight into RenderKernel.
// Zero ECS World, zero intermediate entity mirror, automatic GPU instancing for THREE.InstancedMesh,
// GPU skinning for THREE.SkinnedMesh, and WebGL2 uniform fallback support.

import { mat4 } from '@forgeax/engine-math';
import {
  INSTANCES_FLAG_HAS_COLORS,
  INSTANCES_FLAG_WRITE_INSTANCE_INDEX,
  type KernelError,
  type KernelPrimitiveTopology,
  KernelSceneMatrixPages,
  type KernelSceneMatrixSlot,
  type KernelSceneSource,
  type KernelStandardLightInput,
  type KernelStandardSceneRenderer,
  KernelTransformSlab,
  type KernelUniformFallbackDraw,
  OBJ_FLAG_CAST_SHADOW,
  OBJ_FLAG_TRANSPARENT,
  ok,
  type RenderKernelExecutionTarget,
  type RenderObjectId,
  type Result,
  type SceneInstancedBatchInput,
  type SceneInstanceParams,
  type UpsertObjectInput,
} from '@forgeax/engine-render-kernel';
import {
  type BufferGeometry,
  type InstancedMesh,
  type Material,
  type Mesh,
  MeshDepthMaterial,
  MeshNormalMaterial,
  type Object3D,
  Scene,
  type Skeleton,
  type SkinnedMesh,
  type Sprite,
} from 'three/src/Three.Core.js';
import type {
  DirectMaterialEntry,
  DirectMeshEntry,
  ThreeDirectAssetCache,
} from './direct-asset-cache';
import {
  type CollectedThreeLights,
  classifyThreeLight,
  createCollectedThreeLights,
  type DirectShadowLightLike,
  evaluateDirectShadowUpdates,
  extractDirectLighting,
  resetCollectedThreeLights,
} from './direct-camera-env';
import { type DirectCompatibilityLedger, describeThreeOwner } from './direct-compat-ledger';
import {
  computeWorldBoundingSphere,
  extractWebGpuFrustumPlanes,
  worldSphereIntersectsFrustum,
} from './direct-frustum-cull';
import {
  allMixedInstancedRowsMatch,
  copyMat16At,
  getIdentityInstanceMatrices,
  INSTANCE_COLORS,
  INSTANCE_MATRICES,
  INSTANCE_PARENT,
  isMirroredMatrix,
  matsDiffer16At,
  readGeometryInstanceCount,
  resolveEffectiveRowQueue,
  resolveInstancedParity,
  rowMetadataMatches,
  syncInstanceAttributes,
} from './direct-instanced-parity';
import { canBlendReduceOpaqueAlpha } from './direct-material-blend';
import {
  isTwoPassDoubleSideTransparentMaterial,
  MAT_STEADY_TRANSMISSION,
} from './direct-material-packing';
import { type DirectReflectorBaseLike, hasAuthoredSurfaceNodes } from './direct-node-surface';
import type { DirectVelocityCandidate } from './direct-scene-velocity';
import {
  getStaticAuditMode,
  getStaticObjectMeta,
  hasAnyStaticObjects,
  type StaticObjectMeta,
} from './direct-static-contract';
import { DirectTransformCache } from './direct-transform-cache';
import { DirectTransparentSort } from './direct-transparent-sort';

const MAX_DENSE_OBJECT_ID = 262_144;
const HIBERNATE_GRACE_FRAMES = 16;
const MAX_HIBERNATED_ROWS = 2048;

/**
 * Reserved internal RenderKernel layer bit isolating reflector-sampling meshes (water/wet-deck/mirror)
 * from same-frame planar capture sub-passes so a reflector target is never bound simultaneously as
 * ColorAttachment and TextureBinding inside the same RenderPass.
 */
export const DIRECT_REFLECTOR_RECEIVER_LAYER_BIT = 0x4000_0000;

export class ThreeDirectSceneSink {
  private readonly renderer: KernelStandardSceneRenderer;
  private readonly assets: ThreeDirectAssetCache;
  private readonly supportsNativeInstancedBatches: boolean;
  private readonly transformCache = new DirectTransformCache();
  private readonly stateById: (TrackedMeshState | undefined)[] = [];
  private readonly overflowStates = new Map<number, TrackedMeshState>();
  private readonly liveStates: TrackedMeshState[] = [];
  private readonly skinnedShadowSphere = { x: 0, y: 0, z: 0, radius: -1 };
  private readonly deferredSkinnedMeshes: Mesh[] = [];
  private readonly deferredSkinnedSkipCmp: boolean[] = [];
  private readonly deferredSkinnedWorldVer: number[] = [];
  private readonly collectedLights: CollectedThreeLights = createCollectedThreeLights();
  private readonly pendingShadowLights: DirectShadowLightLike[] = [];

  private readonly matrices = new KernelSceneMatrixPages<Float64Array>(Float64Array);
  private readonly dynamicTransformSlab = new KernelTransformSlab();
  private slabDirtyTransforms = 0;
  private readonly upserts: UpsertObjectInput[] = [];
  private readonly removed: RenderObjectId[] = [];
  private readonly fallbackDraws: KernelUniformFallbackDraw[] = [];
  private transformCount = 0;
  private lastTransformEpoch = 0;
  private transformIds = new Uint32Array(0);
  private transformMatrices = new Float32Array(0);
  private readonly params: SceneInstanceParams[] = [];
  private readonly instancedBatches: SceneInstancedBatchInput[] = [];
  private readonly instanceMatScratch = new Float64Array(16);
  private readonly spriteMatScratch = new Float64Array(16);
  private readonly morphWeightsScratch: number[] = [];
  private readonly fallbackMatPool: Float32Array[] = [];
  private fallbackMatCursor = 0;
  private batchedColorScratch = new Float32Array(0);
  private readonly transparentSort = new DirectTransparentSort();
  private frameSkinJoints = new Float32Array(256 * 16);
  private lastSkinJointsSlice: Float32Array | undefined;
  private lastSkinWorldSpace = false;
  private readonly frameUpdatedSkeletons = new Set<Skeleton>();
  private readonly frameSkinSlots = new Map<Skeleton, CachedSkinSlot[]>();
  private readonly standardSkeletonCaches = new WeakMap<Skeleton, StandardSkeletonCache>();

  private readonly sceneSource: KernelSceneSource;
  private readonly ownsSceneSource: boolean;
  private frameEpoch = 0;
  private shadowCastersRevision = 0;
  private lastCommittedShadowCastersRevision = -1;
  private activeCameraMatrixWorld: ArrayLike<number> | undefined;
  private activeCameraProjMatrix: ArrayLike<number> | undefined;
  private activeViewportWidth = 128;
  private activeViewportHeight = 128;
  private activePixelRatio = 1;
  private activeCameraLayerMask = 0xffff_ffff;
  private activeSyncLayerMask = 0xffff_ffff;
  private activeShadowAutoUpdate = true;
  private activePreserveOpaqueAlpha = false;
  private activeOverrideMaterial: Material | null = null;
  private activeClippingPlane: readonly [number, number, number, number] | undefined;
  private activeClippingPlane1: readonly [number, number, number, number] | undefined;
  private activeClipIntersection = false;
  private frameStencilRef: number | undefined;
  private hasTransparent = false;
  private hasUnfoggedOpaque = false;
  private hasCustomBlend = false;
  private hasAlphaReducingBlend = false;
  private frustumCullingActive = false;
  private activeShadowEnabled = false;
  private readonly frustumPlanes = new Float64Array(24);
  private readonly sphereScratch = new Float64Array(4);
  private skinnedObjectCount = 0;
  private nextSkinSlotOffset = 0;
  private liveObjectCount = 0;
  private liveTriangleCount = 0;
  private live4BglCount = 0;
  private currentGroupOrder = 0;
  private activeCameraIsOrthographic = false;
  private retainedSceneRoot: Object3D | undefined;
  private readonly activeReflectors = new Map<DirectReflectorBaseLike, Material>();
  private lastReflectorScene: Object3D | undefined;
  private staticGroups = new WeakMap<Object3D, StaticGroupState>();
  private readonly staticAuditProgress = { cursor: 0, checked: 0, seen: 0 };
  private activeStaticCapture: StaticGroupState | undefined;
  private readonly ledger: DirectCompatibilityLedger | undefined;

  private static nextAnonymousSourceId = 1;

  constructor(
    kernel: RenderKernelExecutionTarget,
    renderer: KernelStandardSceneRenderer,
    assets: ThreeDirectAssetCache,
    ledger?: DirectCompatibilityLedger,
    sceneSource?: KernelSceneSource,
  ) {
    this.renderer = renderer;
    this.assets = assets;
    this.supportsNativeInstancedBatches = kernel.backendKind === 'rust-wgpu-native';
    this.ledger = ledger;
    if (sceneSource !== undefined) {
      this.sceneSource = sceneSource;
      this.ownsSceneSource = false;
    } else {
      const primary = renderer.createSceneSource('three');
      if (primary.ok) {
        this.sceneSource = primary.value;
      } else {
        const fallback = renderer.createSceneSource(
          `three:${ThreeDirectSceneSink.nextAnonymousSourceId++}`,
        );
        if (!fallback.ok) throw new Error(fallback.error.hint);
        this.sceneSource = fallback.value;
      }
      this.ownsSceneSource = true;
    }
  }

  get partition(): KernelSceneSource {
    return this.sceneSource;
  }

  private freeRow(row: TrackedRow): void {
    if ((row.objFlags & OBJ_FLAG_CAST_SHADOW) !== 0) {
      this.shadowCastersRevision += 1;
    }
    this.removed.push(row.objectId);
    this.sceneSource.releaseObjectId(row.objectId);
    if (row.slabSlot !== undefined) {
      this.dynamicTransformSlab.free(row.slabSlot, row.slabOwner?.matrixWorld);
      row.slabSlot = undefined;
      row.slabOwner = undefined;
    } else if (row.slot >= 0) {
      this.matrices.remove(row as unknown as KernelSceneMatrixSlot<Float64Array>);
      row.slot = -1;
    }
  }

  private bindDynamicRowTransformSlab(row: TrackedRow, obj: Object3D): void {
    bindDynamicRowTransformSlab(this.dynamicTransformSlab, this.matrices, row, obj);
  }

  /** Detaches a row from the dynamic transform slab into static matrix storage before freezing. */
  private detachRowFromDynamicSlab(row: TrackedRow): void {
    const slot = row.slabSlot;
    if (slot === undefined) return;
    const snap = new Float32Array(slot.view);
    this.dynamicTransformSlab.free(slot, row.slabOwner?.matrixWorld);
    row.slabSlot = undefined;
    row.slabOwner = undefined;
    row.world = this.matrices.empty;
    row.offset = 0;
    this.matrices.add(row as unknown as KernelSceneMatrixSlot<Float64Array>);
    this.stageTransform(row, snap, 0);
  }

  private publishParams(
    state: TrackedMeshState,
    colors?: ArrayLike<number>,
    instanceIndices?: boolean,
    objectParamY?: number,
    objectParamZ?: number,
    startIndex = 0,
  ): void {
    state.params ??= { rows: state.rows, colors };
    state.params.colors = colors;
    state.params.instanceIndices = instanceIndices;
    state.params.objectParamY = objectParamY;
    state.params.objectParamZ = objectParamZ;
    if (state.paramsEpoch === this.frameEpoch) {
      const prevStart = state.params.startIndex ?? 0;
      const merged = startIndex < prevStart ? startIndex : prevStart;
      state.params.startIndex = merged > 0 ? merged : undefined;
      return;
    }
    state.paramsEpoch = this.frameEpoch;
    state.params.startIndex = startIndex > 0 ? startIndex : undefined;
    this.params.push(state.params);
  }

  private recordMaterialReflectors(
    material: Material,
    matEntry: DirectMaterialEntry,
    mesh?: Mesh,
    geometry?: BufferGeometry,
  ): void {
    const reflectors = matEntry.tslPlan?.reflectors;
    if (reflectors === undefined || reflectors.length === 0) return;
    if (
      this.frustumCullingActive &&
      mesh !== undefined &&
      geometry !== undefined &&
      mesh.frustumCulled !== false &&
      computeWorldBoundingSphere(mesh, geometry, mesh.matrixWorld.elements, this.sphereScratch) &&
      !worldSphereIntersectsFrustum(
        this.sphereScratch[0] as number,
        this.sphereScratch[1] as number,
        this.sphereScratch[2] as number,
        this.sphereScratch[3] as number,
        this.frustumPlanes,
      )
    ) {
      return;
    }
    for (let i = 0; i < reflectors.length; i++) {
      this.activeReflectors.set(reflectors[i] as DirectReflectorBaseLike, material);
    }
  }

  private markTransparentState(state: TrackedMeshState, visible = true): void {
    if (visible) this.hasTransparent = true;
    this.transparentSort.track(state, this.frameEpoch);
  }

  private lookupTrackedStateFast(threeId: number): TrackedMeshState | undefined {
    return threeId >= 0 && threeId < MAX_DENSE_OBJECT_ID
      ? this.stateById[threeId]
      : this.overflowStates.get(threeId);
  }

  /**
   * Minimal off-frustum coarse check reserved exclusively for `SkinnedMesh`es to avoid
   * expensive `skeleton.update()` + bone matrix uploads when outside both camera and shadow bounds.
   * All ordinary mesh frustum & shadow culling is owned solely by Rust `kernel-core::cull`.
   */
  private trySkipOffFrustumSkinnedMesh(
    mesh: Mesh,
    geometry: BufferGeometry,
    state: TrackedMeshState | undefined,
  ): boolean {
    if (
      this.activeStaticCapture !== undefined ||
      !this.frustumCullingActive ||
      mesh.frustumCulled === false ||
      state === undefined ||
      state.rows.length === 0
    ) {
      return false;
    }
    if (this.activeShadowEnabled && mesh.castShadow && this.skinnedShadowSphere.radius < 0) {
      return false;
    }
    if (
      !computeWorldBoundingSphere(mesh, geometry, mesh.matrixWorld.elements, this.sphereScratch)
    ) {
      return false;
    }
    const sx = this.sphereScratch[0] as number;
    const sy = this.sphereScratch[1] as number;
    const sz = this.sphereScratch[2] as number;
    const sr = this.sphereScratch[3] as number;
    if (worldSphereIntersectsFrustum(sx, sy, sz, sr, this.frustumPlanes)) {
      return false;
    }
    if (this.activeShadowEnabled && mesh.castShadow && this.skinnedShadowSphere.radius > 0) {
      const dx = sx - this.skinnedShadowSphere.x;
      const dy = sy - this.skinnedShadowSphere.y;
      const dz = sz - this.skinnedShadowSphere.z;
      const rr = sr + this.skinnedShadowSphere.radius;
      if (dx * dx + dy * dy + dz * dz <= rr * rr) return false;
    }
    state.lastEpoch = this.frameEpoch;
    const firstRow = state.rows[0];
    if (firstRow !== undefined && firstRow.slabSlot !== undefined) {
      this.bindDynamicRowTransformSlab(firstRow, mesh);
    }
    for (let i = 0; i < state.rows.length; i++) {
      if (((state.rows[i] as TrackedRow).objFlags & OBJ_FLAG_TRANSPARENT) !== 0) {
        this.markTransparentState(state, false);
        break;
      }
    }
    return true;
  }

  private recordMaterialFlags(matEntry: DirectMaterialEntry): void {
    if (matEntry.transparent) this.hasTransparent = true;
    else if (!matEntry.fog) this.hasUnfoggedOpaque = true;
    if (matEntry.blendState !== undefined) {
      this.hasCustomBlend = true;
      if (canBlendReduceOpaqueAlpha(matEntry.blendState)) {
        this.hasAlphaReducingBlend = true;
      }
    }
  }

  private primeReflectorsWalk(obj: Object3D): void {
    if (!obj.visible) return;
    const fast = obj as FastObject3D;
    if (fast.isMesh === true && fast.material !== undefined) {
      const mats = Array.isArray(fast.material) ? fast.material : [fast.material];
      const skinned = fast.isSkinnedMesh === true;
      for (let i = 0; i < mats.length; i++) {
        const m = mats[i] as Material | undefined;
        if (m === undefined || m.visible === false || !hasAuthoredSurfaceNodes(m)) continue;
        const entry = this.assets.ensureMaterial(m, skinned, 'triangle-list', fast.geometry);
        if (entry !== undefined) this.recordMaterialReflectors(m, entry);
      }
    }
    const children = obj.children;
    for (let i = 0; i < children.length; i++) {
      this.primeReflectorsWalk(children[i] as Object3D);
    }
  }

  resolveReflectors(scene: Object3D): ReadonlyMap<DirectReflectorBaseLike, Material> {
    if (scene !== this.lastReflectorScene) {
      this.activeReflectors.clear();
      this.primeReflectorsWalk(scene);
      this.lastReflectorScene = scene;
    }
    return this.activeReflectors;
  }

  getRetainedSceneRoot(): Object3D | undefined {
    return this.retainedSceneRoot;
  }

  /**
   * Non-destructively warm shader/TSL compilation under a detached subtree
   * (e.g. `renderer.compileAsync(subRoot, camera, mainScene)`) without despawning the main
   * scene's retained objects, wiping `transformCache`, emitting a kernel SceneDelta, or
   * pre-uploading detached mesh VB/IB buffers and textures into GPU VRAM.
   */
  warmSubtreeAssets(root: Object3D): number {
    return warmSubtreeShaders(this.assets, root);
  }

  private shouldSkipNonCameraLayer(obj: Object3D): boolean {
    if ((obj.layers.mask & this.activeSyncLayerMask) !== 0) return false;
    if (this.activeOverrideMaterial === null && this.activeShadowAutoUpdate) return false;
    const id = obj.id;
    const state =
      id >= 0 && id < MAX_DENSE_OBJECT_ID ? this.stateById[id] : this.overflowStates.get(id);
    if (state !== undefined) {
      state.lastEpoch = this.frameEpoch;
    }
    return true;
  }

  private resolveRowLayerMask(obj: Object3D, matEntry: DirectMaterialEntry): number {
    const raw = (obj.layers.mask >>> 0) & ~DIRECT_REFLECTOR_RECEIVER_LAYER_BIT;
    if (
      this.renderer.supportsScene4Bgl &&
      matEntry.tslPlan !== undefined &&
      matEntry.tslPlan.reflectors.length > 0
    ) {
      return (raw & this.activeCameraLayerMask) !== 0 ? DIRECT_REFLECTOR_RECEIVER_LAYER_BIT : 0;
    }
    return raw;
  }

  private configureSceneOverride(scene: Object3D): 'normal' | 'depth' | undefined {
    const rawOverride = scene instanceof Scene ? scene.overrideMaterial : null;
    const overrideMode: 'normal' | 'depth' | undefined =
      rawOverride instanceof MeshNormalMaterial
        ? 'normal'
        : rawOverride instanceof MeshDepthMaterial
          ? 'depth'
          : undefined;
    this.activeOverrideMaterial = overrideMode === undefined ? rawOverride : null;
    return overrideMode;
  }

  private resetSyncScratch(
    scene: Object3D,
    options: {
      readonly shadowMapEnabled: boolean;
      readonly shadowMapAutoUpdate?: boolean | undefined;
      readonly cameraMatrixWorld?: ArrayLike<number> | undefined;
      readonly cameraProjectionMatrix?: ArrayLike<number> | undefined;
      readonly viewportWidth?: number | undefined;
      readonly viewportHeight?: number | undefined;
      readonly pixelRatio?: number | undefined;
      readonly cameraIsOrthographic?: boolean | undefined;
      readonly cameraViewProj?: Float32Array | undefined;
      readonly cameraLayerMask?: number | undefined;
      readonly extraSyncLayerMask?: number | undefined;
      readonly preserveReflectors?: boolean | undefined;
      /** When true, alpha-reducing custom blends preserve `dst.a = 1.0` for opaque display canvases (`alpha: false`). */
      readonly preserveOpaqueAlpha?: boolean | undefined;
      readonly skipEnvIrradianceFallback?: boolean | undefined;
    },
  ): void {
    this.frameEpoch += 1;
    if (getStaticAuditMode() === 'sample') {
      this.staticAuditProgress.cursor =
        this.staticAuditProgress.seen > 0
          ? (this.staticAuditProgress.cursor + this.staticAuditProgress.checked) %
            this.staticAuditProgress.seen
          : 0;
      this.staticAuditProgress.seen = 0;
      this.staticAuditProgress.checked = 0;
    }
    this.assets.beginFrameEpoch();
    if (options.preserveReflectors !== true) {
      this.activeReflectors.clear();
      this.lastReflectorScene = scene;
    }
    this.upserts.length = 0;
    this.removed.length = 0;
    this.fallbackDraws.length = 0;
    this.fallbackMatCursor = 0;
    this.deferredSkinnedMeshes.length = 0;
    this.deferredSkinnedSkipCmp.length = 0;
    this.deferredSkinnedWorldVer.length = 0;
    this.resetTransforms(this.liveObjectCount);
    this.slabDirtyTransforms = 0;
    this.params.length = 0;
    this.instancedBatches.length = 0;
    this.transparentSort.beginFrame();
    this.hasTransparent = false;
    this.hasUnfoggedOpaque = false;
    this.hasCustomBlend = false;
    this.hasAlphaReducingBlend = false;
    this.activeShadowEnabled = options.shadowMapEnabled;
    this.frustumCullingActive =
      options.cameraViewProj !== undefined &&
      options.preserveReflectors !== true &&
      (options.extraSyncLayerMask ?? 0) === 0 &&
      this.activeOverrideMaterial === null;
    if (this.frustumCullingActive && options.cameraViewProj !== undefined) {
      extractWebGpuFrustumPlanes(options.cameraViewProj, this.frustumPlanes);
    }
    this.skinnedObjectCount = 0;
    this.nextSkinSlotOffset = 0;
    this.frameUpdatedSkeletons.clear();
    this.frameSkinSlots.clear();
    this.liveObjectCount = 0;
    this.liveTriangleCount = 0;
    this.live4BglCount = 0;
    this.activeCameraMatrixWorld = options.cameraMatrixWorld;
    this.activeCameraProjMatrix = options.cameraProjectionMatrix;
    this.activeViewportWidth = options.viewportWidth ?? 128;
    this.activeViewportHeight = options.viewportHeight ?? 128;
    this.activePixelRatio = options.pixelRatio ?? 1;
    this.activeCameraLayerMask = (options.cameraLayerMask ?? 0xffff_ffff) >>> 0;
    this.activeSyncLayerMask =
      (this.activeCameraLayerMask | ((options.extraSyncLayerMask ?? 0) >>> 0)) >>> 0;
    this.activeCameraIsOrthographic = options.cameraIsOrthographic === true;
    this.activeShadowAutoUpdate = options.shadowMapAutoUpdate !== false;
    this.activePreserveOpaqueAlpha = options.preserveOpaqueAlpha === true;
    this.assets.setPreserveOpaqueAlpha(this.activePreserveOpaqueAlpha);
    this.currentGroupOrder = 0;
    this.activeClippingPlane = undefined;
    this.activeClippingPlane1 = undefined;
    this.activeClipIntersection = false;
    this.frameStencilRef = undefined;
  }

  syncScene(
    scene: Object3D,
    options: {
      readonly shadowMapEnabled: boolean;
      readonly shadowMapAutoUpdate?: boolean | undefined;
      readonly shadowMapType?: import('three/src/Three.Core.js').ShadowMapType | undefined;
      readonly updateMatrices: boolean;
      readonly cameraMatrixWorld?: ArrayLike<number> | undefined;
      readonly cameraProjectionMatrix?: ArrayLike<number> | undefined;
      readonly viewportWidth?: number | undefined;
      readonly viewportHeight?: number | undefined;
      readonly pixelRatio?: number | undefined;
      readonly cameraIsOrthographic?: boolean | undefined;
      readonly cameraViewProj?: Float32Array | undefined;
      readonly sortObjects?: boolean | undefined;
      readonly transparentSort?:
        | ((
            a: { id: number; z: number; renderOrder: number; groupOrder: number },
            b: { id: number; z: number; renderOrder: number; groupOrder: number },
          ) => number)
        | null
        | undefined;
      readonly cameraLayerMask?: number | undefined;
      readonly extraSyncLayerMask?: number | undefined;
      readonly preserveReflectors?: boolean | undefined;
      /** When true, alpha-reducing custom blends preserve `dst.a = 1.0` for opaque display canvases (`alpha: false`). */
      readonly preserveOpaqueAlpha?: boolean | undefined;
      readonly skipEnvIrradianceFallback?: boolean | undefined;
      /** When false, skips writing Three.js lights into SceneDelta (used when another authority owns lights). */
      readonly publishLights?: boolean | undefined;
      /**
       * When true and the backing kernel supports async pipelined submission, stages the FXK1
       * SceneDelta to coalesce into the immediately following `submitExternalSceneFrameAsync` call.
       */
      readonly deferCommitDelta?: boolean | undefined;
    },
  ): Result<DirectSceneSyncOutput, KernelError> {
    const fuseMatrices =
      options.updateMatrices && (scene as FastObject3D).matrixWorldAutoUpdate !== false;

    const overrideMode = this.configureSceneOverride(scene);
    this.resetSyncScratch(scene, options);
    resetCollectedThreeLights(this.collectedLights);

    const supports4Bgl = this.renderer.supportsScene4Bgl;
    if (fuseMatrices) {
      this.walkObjectFused(scene, null, 0, supports4Bgl, this.assets.currentEpoch);
    } else {
      this.walkObject(scene, supports4Bgl, this.assets.currentEpoch);
    }

    this.syncDeferredSkinnedMeshes();

    // Auxiliary custom-GLSL-only scenes (such as EffectComposer's FullScreenQuad) produce
    // zero 4-BGL rows; skip despawning & committing so the main scene's retained GPU rows,
    // transform cache, and shadow cache survive intact across post-processing passes.
    // An explicitly empty `THREE.Scene` (e.g. returning to an idle lobby) must NOT preserve
    // the previous scene; it despawns all prior rows immediately.
    const isEmptyThreeScene =
      (scene as FastObject3D).isScene === true && scene.children.length === 0;
    const preserveRetainedScene =
      supports4Bgl &&
      this.live4BglCount === 0 &&
      !isEmptyThreeScene &&
      this.retainedSceneRoot !== undefined &&
      scene !== this.retainedSceneRoot;

    if (fuseMatrices && !preserveRetainedScene) {
      this.transformCache.sweepUnvisited(this.frameEpoch);
    }

    const lighting = extractDirectLighting(
      this.collectedLights,
      options.shadowMapEnabled,
      scene,
      options.cameraMatrixWorld,
      options.skipEnvIrradianceFallback === true,
      this.activeCameraLayerMask,
      this.assets.buildActiveLightsNodeChannelMap(),
      options.shadowMapType,
    );
    const shadowUpdate = this.computeSyncShadowUpdate(preserveRetainedScene, options);
    const transparentSortInfo =
      !preserveRetainedScene &&
      supports4Bgl &&
      this.hasTransparent &&
      options.preserveReflectors !== true
        ? this.transparentSort.applyBuckets(
            this.frameEpoch,
            (this.activeCameraLayerMask | DIRECT_REFLECTOR_RECEIVER_LAYER_BIT) >>> 0,
            this.upserts,
            options.sortObjects === false ? null : options.transparentSort,
            options.cameraViewProj,
            options.sortObjects !== false,
          )
        : undefined;
    if (!preserveRetainedScene) {
      const commitErr = this.finalizeRetainedSceneCommit(
        scene,
        supports4Bgl,
        options.publishLights === false ? undefined : lighting.lights,
        options.deferCommitDelta === true,
      );
      if (commitErr !== undefined) return commitErr;
    }

    return ok(
      this.buildSyncSceneOutput(
        overrideMode,
        shadowUpdate.skipShadowRender,
        transparentSortInfo,
        preserveRetainedScene,
        lighting,
      ),
    );
  }

  private syncDeferredSkinnedMeshes(): void {
    // Sync deferred SkinnedMeshes AFTER the full scene walk so all sibling/descendant
    // bone world matrices and shadow lights are guaranteed up-to-date before skeleton.update().
    if (this.deferredSkinnedMeshes.length > 0) {
      updateSkinnedShadowKeepSphere(
        this.activeShadowEnabled && this.frustumCullingActive,
        this.collectedLights,
        this.skinnedShadowSphere,
      );
      for (let i = 0; i < this.deferredSkinnedMeshes.length; i++) {
        this.syncMesh(
          this.deferredSkinnedMeshes[i] as Mesh,
          true,
          this.deferredSkinnedSkipCmp[i] === true,
          this.deferredSkinnedWorldVer[i] ?? 0,
        );
      }
    }
  }

  private buildSyncSceneOutput(
    overrideMode: 'normal' | 'depth' | undefined,
    skipShadowRender: boolean,
    transparentSortInfo:
      | {
          readonly queueCount: number;
          readonly hasTransmission: boolean;
          readonly transmissionPreEnd: number;
          readonly transmissionBackEnd: number;
        }
      | undefined,
    preserveRetainedScene: boolean,
    lighting: ReturnType<typeof extractDirectLighting>,
  ): DirectSceneSyncOutput {
    const transparentFields =
      transparentSortInfo === undefined
        ? {}
        : {
            transparentQueueCount: transparentSortInfo.queueCount,
            ...(transparentSortInfo.hasTransmission
              ? {
                  hasTransmission: true,
                  transmissionPreEnd: transparentSortInfo.transmissionPreEnd,
                  transmissionBackEnd: transparentSortInfo.transmissionBackEnd,
                }
              : {}),
          };
    return {
      hasTransparent: this.hasTransparent,
      hasUnfoggedOpaque: this.hasUnfoggedOpaque,
      ...(this.hasCustomBlend ? { hasCustomBlend: true } : {}),
      ...(this.hasAlphaReducingBlend ? { hasAlphaReducingBlend: true } : {}),
      ...transparentFields,
      skinnedObjectCount: this.skinnedObjectCount,
      shadowCastersRevision: this.shadowCastersRevision,
      skipShadowRender,
      pendingShadowLights: this.pendingShadowLights,
      skipScene4BglDraw: preserveRetainedScene,
      ...(overrideMode === undefined ? {} : { overrideMode }),
      ...(this.activeClippingPlane === undefined
        ? {}
        : { clippingPlane: this.activeClippingPlane }),
      ...(this.activeClippingPlane1 === undefined
        ? {}
        : { clippingPlane1: this.activeClippingPlane1 }),
      ...(this.activeClipIntersection ? { clipIntersection: true } : {}),
      ...(this.frameStencilRef === undefined ? {} : { stencilRef: this.frameStencilRef }),
      lights: lighting.lights,
      skylight: lighting.skylight,
      ...(lighting.primaryShadowLight === undefined
        ? {}
        : { primaryShadowLight: lighting.primaryShadowLight }),
      fallbackDraws: this.fallbackDraws,
      stats: {
        objectCount: this.liveObjectCount,
        triangleCount: this.liveTriangleCount,
        upserts: this.upserts.length,
        dirtyTransforms: this.transformCount + this.slabDirtyTransforms,
        removed: this.removed.length,
        sceneRevision: this.sceneSource.sceneRevision,
      },
    };
  }

  private computeSyncShadowUpdate(
    preserveRetainedScene: boolean,
    options: {
      readonly shadowMapEnabled: boolean;
      readonly shadowMapAutoUpdate?: boolean | undefined;
      readonly shadowMapType?: import('three/src/Three.Core.js').ShadowMapType | undefined;
      readonly preserveReflectors?: boolean | undefined;
      /** When true, alpha-reducing custom blends preserve `dst.a = 1.0` for opaque display canvases (`alpha: false`). */
      readonly preserveOpaqueAlpha?: boolean | undefined;
    },
  ): { readonly skipShadowRender: boolean; readonly forceRevisionBump: boolean } {
    if (preserveRetainedScene) {
      this.pendingShadowLights.length = 0;
      return { skipShadowRender: false, forceRevisionBump: false };
    }
    // Secondary planar-reflection passes often exclude NO_REFL_LAYER on their reflection
    // camera; never let them steal a one-shot `shadow.needsUpdate = true` bake from the
    // main camera or overwrite the cached shadow atlas with a restricted layer mask.
    if (options.preserveReflectors === true) {
      this.pendingShadowLights.length = 0;
      return { skipShadowRender: true, forceRevisionBump: false };
    }
    const update = evaluateDirectShadowUpdates(
      this.collectedLights,
      options.shadowMapEnabled,
      options.shadowMapAutoUpdate,
      this.pendingShadowLights,
    );
    if (update.forceRevisionBump) this.shadowCastersRevision += 1;
    return update;
  }

  private finalizeRetainedSceneCommit(
    scene: Object3D,
    supports4Bgl: boolean,
    lights: readonly KernelStandardLightInput[] | undefined,
    deferCommit = false,
  ): Result<DirectSceneSyncOutput, KernelError> | undefined {
    const sceneChanged = this.retainedSceneRoot !== undefined && this.retainedSceneRoot !== scene;
    this.retainedSceneRoot = scene;
    if (sceneChanged) {
      this.activeReflectors.clear();
      this.lastReflectorScene = undefined;
    }
    this.despawnUnvisitedStates(sceneChanged);
    if (!supports4Bgl) {
      this.sceneSource.updateSyncMeta({
        hasTransparent: this.hasTransparent,
        skinnedObjectCount: this.skinnedObjectCount,
        fallbackDraws: this.fallbackDraws,
      });
      return undefined;
    }
    return this.commitDeltaIfNeeded(lights, deferCommit);
  }

  private commitDeltaIfNeeded(
    lights: readonly KernelStandardLightInput[] | undefined,
    deferCommit = false,
  ): Result<DirectSceneSyncOutput, KernelError> | undefined {
    const shadowCastersChanged =
      this.shadowCastersRevision !== this.lastCommittedShadowCastersRevision;
    this.lastCommittedShadowCastersRevision = this.shadowCastersRevision;
    const commit = this.sceneSource.commitSceneDelta(
      (writer) => {
        if (this.removed.length > 0) writer.removeObjects(this.removed);
        if (this.upserts.length > 0) writer.upsertObjects(this.upserts);
        if (this.transformCount > 0) {
          writer.setTransforms(this.transformIds, this.transformMatrices, this.transformCount);
        }
        this.dynamicTransformSlab.writeToDelta(writer);
        writer.setInstanceParams(this.params);
        for (let i = 0; i < this.instancedBatches.length; i++) {
          writer.setInstances(this.instancedBatches[i] as SceneInstancedBatchInput);
        }
        if (this.nextSkinSlotOffset > 0) {
          writer.setSkinJoints(0, this.frameSkinJoints, this.nextSkinSlotOffset);
        }
      },
      {
        lights,
        deferCommit,
        meta: {
          hasTransparent: this.hasTransparent,
          skinnedObjectCount: this.skinnedObjectCount,
          shadowCastersChanged,
          upserts: this.upserts.length,
          dirtyTransforms: this.transformCount + this.slabDirtyTransforms,
          removed: this.removed.length,
        },
      },
    );
    if (!commit.ok) return commit;
    return undefined;
  }

  private hideTrackedStateRows(state: TrackedMeshState): void {
    state.lastSyncedWorldVer = 0;
    const rows = state.rows;
    const isBulkBatch = state.instancedBatchCount !== undefined;
    for (let r = 0; r < rows.length; r++) {
      const row = rows[r] as TrackedRow;
      if (row.objFlags === 0 && row.layerMask === 0) continue;
      if ((row.objFlags & OBJ_FLAG_CAST_SHADOW) !== 0 && this.activeShadowAutoUpdate) {
        this.shadowCastersRevision += 1;
      }
      row.objFlags = 0;
      row.layerMask = 0;
      this.upserts.push(row);
      if (!isBulkBatch && row.slabSlot === undefined) this.stageTransform(row);
    }
  }

  private removeTrackedStateAt(index: number, state: TrackedMeshState): void {
    if (state.staticGroup !== undefined) {
      state.staticGroup.built = false;
      state.staticGroup = undefined;
    }
    const rows = state.rows;
    for (let r = 0; r < rows.length; r++) {
      this.freeRow(rows[r] as TrackedRow);
    }
    rows.length = 0;
    const id = state.threeId;
    if (id >= 0 && id < MAX_DENSE_OBJECT_ID) {
      this.stateById[id] = undefined;
    } else {
      this.overflowStates.delete(id);
    }
    const lastIdx = this.liveStates.length - 1;
    if (index !== lastIdx) {
      this.liveStates[index] = this.liveStates[lastIdx] as TrackedMeshState;
    }
    this.liveStates.length = lastIdx;
  }

  private despawnUnvisitedStates(immediateDespawn = false): void {
    const live = this.liveStates;
    const epoch = this.frameEpoch;
    const isSecondaryPass =
      !immediateDespawn && this.activeOverrideMaterial === null && !this.activeShadowAutoUpdate;
    let hibernatedRows = 0;
    let i = live.length;
    while (i > 0) {
      i -= 1;
      const state = live[i] as TrackedMeshState;
      const aliveEpoch =
        state.staticGroup !== undefined ? state.staticGroup.lastEpoch : state.lastEpoch;
      if (aliveEpoch === epoch) {
        state.hiddenFrames = 0;
        continue;
      }
      const rows = state.rows;
      const firstRow = rows[0];
      if (
        isSecondaryPass &&
        firstRow !== undefined &&
        (firstRow.layerMask &
          (this.activeCameraLayerMask | DIRECT_REFLECTOR_RECEIVER_LAYER_BIT)) ===
          0
      ) {
        continue;
      }
      const isBulkInstanced =
        state.instancedBatchCount !== undefined && state.instancedBatchCount > 0;
      if (
        !immediateDespawn &&
        state.instances !== undefined &&
        (rows.length > 1 || isBulkInstanced) &&
        state.hiddenFrames < HIBERNATE_GRACE_FRAMES &&
        hibernatedRows + rows.length <= MAX_HIBERNATED_ROWS
      ) {
        state.hiddenFrames += 1;
        hibernatedRows += rows.length;
        if (state.hiddenFrames === 1) this.hideTrackedStateRows(state);
        continue;
      }
      this.removeTrackedStateAt(i, state);
    }
  }

  private dispatchMeshObject(
    obj: Object3D,
    rec: FastObject3D,
    supports4Bgl: boolean,
    assetEpoch: number,
    skipMatrixCompare: boolean,
    worldVer: number,
  ): void {
    if (rec.isInstancedMesh === true) {
      this.syncInstancedMesh(obj as InstancedMesh, assetEpoch, skipMatrixCompare, worldVer);
    } else if (rec.isBatchedMesh === true) {
      this.syncBatchedMesh(obj as BatchedMeshInternal);
    } else if (rec.isSkinnedMesh === true) {
      this.deferredSkinnedMeshes.push(obj as Mesh);
      this.deferredSkinnedSkipCmp.push(skipMatrixCompare);
      this.deferredSkinnedWorldVer.push(worldVer);
    } else if (supports4Bgl && !Array.isArray((obj as Mesh).material)) {
      this.syncSingleMaterialMeshFast(obj as Mesh, assetEpoch, skipMatrixCompare, worldVer);
    } else {
      this.syncMesh(obj as Mesh, false, skipMatrixCompare, worldVer);
    }
  }

  private captureClippingGroup(rec: FastObject3D): void {
    if (
      this.activeClippingPlane !== undefined ||
      rec.isClippingGroup !== true ||
      rec.enabled === false ||
      rec.clippingPlanes === undefined ||
      rec.clippingPlanes.length === 0
    ) {
      return;
    }
    const p0 = rec.clippingPlanes[0];
    if (p0 !== undefined) {
      this.activeClippingPlane = [p0.normal.x, p0.normal.y, p0.normal.z, p0.constant];
    }
    const p1 = rec.clippingPlanes[1];
    if (p1 !== undefined) {
      this.activeClippingPlane1 = [p1.normal.x, p1.normal.y, p1.normal.z, p1.constant];
      this.activeClipIntersection =
        (rec as FastObject3D & { readonly clipIntersection?: boolean }).clipIntersection === true;
    }
  }

  private dispatchSceneObject(
    obj: Object3D,
    rec: FastObject3D,
    supports4Bgl: boolean,
    assetEpoch: number,
    skipMatrixCompare: boolean,
    worldVer: number,
  ): void {
    if (rec.isMesh === true) {
      this.dispatchMeshObject(obj, rec, supports4Bgl, assetEpoch, skipMatrixCompare, worldVer);
      return;
    }
    if (rec.isLight === true) {
      if ((obj.layers.mask & this.activeSyncLayerMask) === 0) return;
      if (!classifyThreeLight(obj, this.collectedLights)) {
        this.ledger?.recordOnce(obj, {
          severity: 'dropped',
          subsystem: 'light',
          code: 'unsupported-light-type',
          detail: `${describeThreeOwner(obj)} is not supported by direct-kernel`,
          owner: describeThreeOwner(obj),
        });
      }
      return;
    }
    if (rec.isPoints === true) {
      this.syncPointsObject(rec);
      return;
    }
    if (rec.isLine === true) {
      const topo =
        rec.isLineSegments === true || rec.isLineLoop === true ? 'line-list' : 'line-strip';
      this.syncPrimitiveObject(rec, topo, rec.isLineLoop === true);
      return;
    }
    if (rec.isSprite === true) {
      this.syncSprite(obj as Sprite);
      return;
    }
    this.captureClippingGroup(rec);
  }

  private detachStaticGroup(group: StaticGroupState): void {
    const members = group.memberStates;
    for (let i = 0; i < members.length; i++) {
      const m = members[i] as TrackedMeshState;
      if (m.staticGroup === group) m.staticGroup = undefined;
    }
    group.memberStates.length = 0;
    group.memberRowSnapshots.length = 0;
    group.dynamicMaterials.length = 0;
    group.monitoredTextures.length = 0;
    group.dynamicNodes.length = 0;
    group.transparentMemberStates.length = 0;
    group.foldedChildMetas.length = 0;
    group.auditObjectRefs.length = 0;
    group.reflectors.length = 0;
    group.built = false;
  }

  private hideStaticGroupRows(group: StaticGroupState): void {
    const members = group.memberStates;
    for (let i = 0; i < members.length; i++) {
      this.hideTrackedStateRows(members[i] as TrackedMeshState);
    }
  }

  private restoreStaticGroupRows(group: StaticGroupState): void {
    const snaps = group.memberRowSnapshots;
    for (let i = 0; i < snaps.length; i++) {
      const snap = snaps[i] as StaticGroupRowVisibilitySnapshot;
      const row = snap.row;
      if (row.objFlags === snap.objFlags && row.layerMask === snap.layerMask) continue;
      if ((snap.objFlags & OBJ_FLAG_CAST_SHADOW) !== 0 && this.activeShadowAutoUpdate) {
        this.shadowCastersRevision += 1;
      }
      row.objFlags = snap.objFlags;
      row.layerMask = snap.layerMask;
      this.upserts.push(row);
      if (!snap.isBulkBatch) this.stageTransform(row);
    }
  }

  private trySyncSteadyStaticGroup(
    group: StaticGroupState,
    supports4Bgl: boolean,
    assetEpoch: number,
    fused: boolean,
  ): boolean {
    auditStaticGroupIfNeeded(group, this.staticAuditProgress);
    group.lastEpoch = this.frameEpoch;
    if (!group.root.visible) {
      if (group.lastVisible) this.hideStaticGroupRows(group);
      group.lastVisible = false;
      return true;
    }
    if (!group.lastVisible) this.restoreStaticGroupRows(group);
    group.lastVisible = true;

    if (
      this.frustumCullingActive &&
      isStaticGroupOutsideView(group, this.activeShadowEnabled, this.frustumPlanes)
    ) {
      return true;
    }
    if (!refreshStaticGroupMaterials(group, this.assets, assetEpoch)) return false;
    this.applySteadyStaticGroupState(group, supports4Bgl, assetEpoch, fused);
    return true;
  }

  private applySteadyStaticGroupState(
    group: StaticGroupState,
    supports4Bgl: boolean,
    assetEpoch: number,
    fused: boolean,
  ): void {
    this.liveObjectCount += group.objectCount;
    this.live4BglCount += group.live4BglCount;
    this.liveTriangleCount += group.triangleCount;
    if (group.hasTransparent) this.hasTransparent = true;
    if (group.hasUnfoggedOpaque) this.hasUnfoggedOpaque = true;
    if (group.hasCustomBlend) this.hasCustomBlend = true;
    if (group.hasAlphaReducingBlend) this.hasAlphaReducingBlend = true;
    if (group.frameStencilRef !== undefined) this.frameStencilRef = group.frameStencilRef;
    for (const reflector of group.reflectors) {
      this.activeReflectors.set(reflector.reflector, reflector.material);
    }
    for (const member of group.transparentMemberStates) this.markTransparentState(member, false);
    for (const node of group.dynamicNodes) {
      if (fused) this.walkObjectFused(node, node.parent, 0, supports4Bgl, assetEpoch);
      else this.walkObject(node, supports4Bgl, assetEpoch);
    }
  }

  private trySyncStaticSubtree(
    obj: Object3D,
    parent: Object3D | null,
    parentWorldVer: number,
    supports4Bgl: boolean,
    assetEpoch: number,
    fused: boolean,
  ): boolean {
    const staticMeta = getStaticObjectMeta(obj);
    if (staticMeta === undefined) return false;
    const fastRoot = obj as FastObject3D;
    if (fastRoot.isSkinnedMesh === true || fastRoot.isLight === true) return false;

    if (this.activeStaticCapture !== undefined) {
      const nestedOld = this.staticGroups.get(obj);
      if (nestedOld !== undefined) {
        this.detachStaticGroup(nestedOld);
        this.staticGroups.delete(obj);
      }
      this.activeStaticCapture.foldedChildMetas.push({
        meta: staticMeta,
        capturedVersion: staticMeta.version,
      });
      return false;
    }

    const group = this.staticGroups.get(obj);
    if (!staticMeta.isStatic) {
      if (group !== undefined) {
        this.detachStaticGroup(group);
        this.staticGroups.delete(obj);
      }
      return false;
    }

    if (!supports4Bgl || this.activeOverrideMaterial !== null) {
      if (group !== undefined && this.activeOverrideMaterial !== null) {
        this.detachStaticGroup(group);
      }
      return false;
    }

    if (
      group !== undefined &&
      canReuseStaticSubtree(
        group,
        parentWorldVer,
        fused,
        this.activeSyncLayerMask,
        this.activePreserveOpaqueAlpha,
      ) &&
      this.trySyncSteadyStaticGroup(group, supports4Bgl, assetEpoch, fused)
    ) {
      return true;
    }
    return this.captureStaticSubtree(
      obj,
      parent,
      parentWorldVer,
      supports4Bgl,
      assetEpoch,
      fused,
      staticMeta,
      group,
    );
  }

  private captureStaticSubtree(
    obj: Object3D,
    parent: Object3D | null,
    parentWorldVer: number,
    supports4Bgl: boolean,
    assetEpoch: number,
    fused: boolean,
    staticMeta: StaticObjectMeta,
    group: StaticGroupState | undefined,
  ): boolean {
    // Capture or rebuild frame.
    if (!obj.visible) {
      if (group?.built) {
        if (group.lastVisible) {
          this.hideStaticGroupRows(group);
          group.lastVisible = false;
        }
        group.lastEpoch = this.frameEpoch;
      }
      return true;
    }

    if (group === undefined) {
      group = createStaticGroupState(obj, staticMeta, this.activePreserveOpaqueAlpha);
      this.staticGroups.set(obj, group);
    } else {
      this.detachStaticGroup(group);
    }

    const objBefore = this.liveObjectCount;
    const bglBefore = this.live4BglCount;
    const triBefore = this.liveTriangleCount;
    this.activeStaticCapture = group;
    try {
      if (fused) {
        this.walkObjectFusedBody(obj, parent, parentWorldVer, supports4Bgl, assetEpoch);
      } else {
        this.walkObjectBody(obj, supports4Bgl, assetEpoch);
      }
    } finally {
      this.activeStaticCapture = undefined;
    }
    finalizeStaticGroupCapture(group, objBefore, bglBefore, triBefore, parentWorldVer, {
      frameEpoch: this.frameEpoch,
      activePreserveOpaqueAlpha: this.activePreserveOpaqueAlpha,
      activeSyncLayerMask: this.activeSyncLayerMask,
      sphereScratch: this.sphereScratch,
      liveObjectCount: this.liveObjectCount,
      live4BglCount: this.live4BglCount,
      liveTriangleCount: this.liveTriangleCount,
      assets: this.assets,
      lookupTrackedStateFast: (id) => this.lookupTrackedStateFast(id),
      detachRowFromDynamicSlab: (row) => this.detachRowFromDynamicSlab(row),
    });
    return true;
  }

  private walkObjectFused(
    obj: Object3D,
    parent: Object3D | null,
    parentWorldVer: number,
    supports4Bgl: boolean,
    assetEpoch: number,
  ): void {
    if (
      hasAnyStaticObjects() &&
      this.trySyncStaticSubtree(obj, parent, parentWorldVer, supports4Bgl, assetEpoch, true)
    ) {
      return;
    }
    this.walkObjectFusedBody(obj, parent, parentWorldVer, supports4Bgl, assetEpoch);
  }

  private walkObjectFusedBody(
    obj: Object3D,
    parent: Object3D | null,
    parentWorldVer: number,
    supports4Bgl: boolean,
    assetEpoch: number,
  ): void {
    if (!obj.visible) return;
    const worldChanged = this.transformCache.syncNode(obj, parent, parentWorldVer, this.frameEpoch);
    const myWorldVer = this.transformCache.lastWorldVer;
    const skipMatrixCompare =
      !worldChanged && obj.matrixAutoUpdate && obj.matrixWorldAutoUpdate !== false;
    const rec = obj as FastObject3D & { readonly isGroup?: boolean };
    const prevGroupOrder = this.currentGroupOrder;
    if (rec.isGroup === true) this.currentGroupOrder = obj.renderOrder;
    this.dispatchSceneObject(obj, rec, supports4Bgl, assetEpoch, skipMatrixCompare, myWorldVer);

    const children = obj.children;
    const childCount = children.length;
    for (let i = 0; i < childCount; i++) {
      this.walkObjectFused(children[i] as Object3D, obj, myWorldVer, supports4Bgl, assetEpoch);
    }
    this.currentGroupOrder = prevGroupOrder;
  }

  private walkObject(obj: Object3D, supports4Bgl: boolean, assetEpoch: number): void {
    if (
      hasAnyStaticObjects() &&
      this.trySyncStaticSubtree(obj, null, 0, supports4Bgl, assetEpoch, false)
    ) {
      return;
    }
    this.walkObjectBody(obj, supports4Bgl, assetEpoch);
  }

  private walkObjectBody(obj: Object3D, supports4Bgl: boolean, assetEpoch: number): void {
    if (!obj.visible) return;
    const rec = obj as FastObject3D & { readonly isGroup?: boolean };
    const prevGroupOrder = this.currentGroupOrder;
    if (rec.isGroup === true) this.currentGroupOrder = obj.renderOrder;
    this.dispatchSceneObject(obj, rec, supports4Bgl, assetEpoch, false, 0);

    const children = obj.children;
    const childCount = children.length;
    for (let i = 0; i < childCount; i++) {
      this.walkObject(children[i] as Object3D, supports4Bgl, assetEpoch);
    }
    this.currentGroupOrder = prevGroupOrder;
  }

  private static readonly IDENTITY_MAT = new Float64Array([
    1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1,
  ]);

  private syncPointsObject(obj: FastObject3D): void {
    const geometry = obj.geometry;
    const rawMat =
      this.activeOverrideMaterial ?? (Array.isArray(obj.material) ? obj.material[0] : obj.material);
    if (geometry === undefined || rawMat === undefined || rawMat.visible === false) return;
    if (geometry.drawRange.count <= 0) return;
    const pm = rawMat as Material & {
      readonly isPointsMaterial?: boolean;
      readonly isPointsNodeMaterial?: boolean;
      readonly size?: number;
      readonly sizeAttenuation?: boolean;
      readonly map?: unknown;
    };
    const isStockPointsMat = pm.isPointsMaterial === true && pm.isPointsNodeMaterial !== true;
    const pointSize = pm.size ?? 1;
    const sizeAtten = pm.sizeAttenuation !== false;
    const useBillboard = isStockPointsMat && (pm.map != null || sizeAtten || pointSize > 1);
    if (!useBillboard) {
      this.syncPrimitiveObject(obj, 'point-list', false);
      return;
    }
    const meshEntry = this.assets.ensurePointsBillboardMesh(
      obj,
      geometry,
      obj.matrixWorld.elements,
      this.activeCameraMatrixWorld,
      this.activeCameraProjMatrix,
      this.activeViewportWidth,
      this.activeViewportHeight,
      this.activePixelRatio,
      pointSize,
      sizeAtten,
      this.activeCameraIsOrthographic,
    );
    if (meshEntry === undefined) return;
    const matEntry = this.assets.ensureMaterial(rawMat, false, 'triangle-list');
    if (matEntry === undefined) return;
    this.recordMaterialFlags(matEntry);
    this.liveObjectCount += 1;
    this.live4BglCount += 1;
    if (!this.renderer.supportsScene4Bgl) {
      this.pushFallbackDraw(
        meshEntry,
        0,
        matEntry,
        ThreeDirectSceneSink.IDENTITY_MAT,
        obj.layers.mask,
        obj.id,
      );
      return;
    }
    const state = this.getOrCreateState(obj);
    this.trimTrackedRows(state, 1);
    const layerMask = this.resolveRowLayerMask(obj, matEntry);
    const flags = computeMeshFlags(obj, matEntry) & ~OBJ_FLAG_CAST_SHADOW;
    this.syncTrackedRow(
      state,
      0,
      meshEntry,
      matEntry,
      0,
      layerMask,
      flags,
      matEntry.queue,
      0,
      ThreeDirectSceneSink.IDENTITY_MAT,
    );
  }

  private syncPrimitiveObject(
    obj: FastObject3D,
    topology: KernelPrimitiveTopology,
    closeLineLoop: boolean,
  ): void {
    const geometry = obj.geometry;
    const rawMat =
      this.activeOverrideMaterial ?? (Array.isArray(obj.material) ? obj.material[0] : obj.material);
    if (geometry === undefined || rawMat === undefined || rawMat.visible === false) return;
    if (geometry.drawRange.count <= 0) return;
    const meshEntry = this.assets.ensureMesh(geometry, false, false, topology, closeLineLoop);
    if (meshEntry === undefined) return;
    if (meshEntry.record.indexCount === 0 && meshEntry.record.vertexCount === 0) return;
    const matEntry = this.assets.ensureMaterial(rawMat, false, topology);
    if (matEntry === undefined) return;
    this.recordMaterialFlags(matEntry);
    this.liveObjectCount += 1;
    this.live4BglCount += 1;

    if (!this.renderer.supportsScene4Bgl) {
      this.pushFallbackDraw(
        meshEntry,
        0,
        matEntry,
        obj.matrixWorld.elements,
        obj.layers.mask,
        obj.id,
        undefined,
        0,
        false,
        undefined,
        topology,
      );
      return;
    }
    const state = this.getOrCreateState(obj);
    this.trimTrackedRows(state, 1);
    const layerMask = this.resolveRowLayerMask(obj, matEntry);
    const flags = computeMeshFlags(obj, matEntry) & ~OBJ_FLAG_CAST_SHADOW;
    this.syncTrackedRow(
      state,
      0,
      meshEntry,
      matEntry,
      0,
      layerMask,
      flags,
      matEntry.queue,
      0,
      obj.matrixWorld.elements,
    );
  }

  private syncSprite(sprite: Sprite): void {
    const rawMat = this.activeOverrideMaterial ?? sprite.material;
    if (rawMat === undefined) return;
    const meshEntry = this.assets.ensureSpriteQuadMesh();
    if (meshEntry === undefined) return;
    const matEntry = this.assets.ensureMaterial(rawMat, false, 'triangle-list');
    if (matEntry === undefined) return;
    this.recordMaterialFlags(matEntry);
    this.liveObjectCount += 1;
    this.live4BglCount += 1;

    const rot = (rawMat as { rotation?: number }).rotation ?? 0;
    const sizeAtten = (rawMat as { sizeAttenuation?: boolean }).sizeAttenuation !== false;
    buildSpriteBillboardMatrix(
      sprite.matrixWorld.elements,
      this.activeCameraMatrixWorld,
      rot,
      sprite.center?.x ?? 0.5,
      sprite.center?.y ?? 0.5,
      this.spriteMatScratch,
      sizeAtten,
      this.activeCameraIsOrthographic,
    );

    if (!this.renderer.supportsScene4Bgl) {
      this.pushFallbackDraw(
        meshEntry,
        0,
        matEntry,
        this.spriteMatScratch,
        sprite.layers.mask,
        sprite.id,
      );
      return;
    }
    const state = this.getOrCreateState(sprite);
    this.trimTrackedRows(state, 1);
    const layerMask = this.resolveRowLayerMask(sprite, matEntry);
    const flags = computeMeshFlags(sprite, matEntry) & ~OBJ_FLAG_CAST_SHADOW;
    this.syncTrackedRow(
      state,
      0,
      meshEntry,
      matEntry,
      0,
      layerMask,
      flags,
      matEntry.queue,
      0,
      this.spriteMatScratch,
    );
  }

  private getOrCreateState(obj: Object3D, previous?: TrackedMeshState): TrackedMeshState {
    const threeId = obj.id;
    const useDense = threeId >= 0 && threeId < MAX_DENSE_OBJECT_ID;
    let state = previous ?? (useDense ? this.stateById[threeId] : this.overflowStates.get(threeId));
    if (state === undefined) {
      state = {
        threeId,
        sourceObject: obj,
        lastEpoch: this.frameEpoch,
        hiddenFrames: 0,
        rows: [],
        lastGeometry: undefined,
        lastMeshEntry: undefined,
        lastUvChannel: 0,
        lastMaterial: undefined,
        lastMatEntry: undefined,
        lastMirrored: false,
        // Velocity history compares defined versions. Until sync, it must inspect the matrix.
        lastSyncedWorldVer: undefined,
        lastReceiveShadow: undefined,
        lastObjectRefVal: undefined,
        renderOrder: obj.renderOrder,
        groupOrder: this.currentGroupOrder,
        lastTransparentEpoch: 0,
      };
      if (useDense) {
        this.stateById[threeId] = state;
      } else {
        this.overflowStates.set(threeId, state);
      }
      this.liveStates.push(state);
      return state;
    }
    state.sourceObject = obj;
    state.lastEpoch = this.frameEpoch;
    state.renderOrder = obj.renderOrder;
    state.groupOrder = this.currentGroupOrder;
    return state;
  }

  private resolveCachedSingleMesh(
    state: TrackedMeshState,
    geometry: BufferGeometry,
    assetEpoch: number,
    uvChannel = 0,
    skinned = false,
  ): DirectMeshEntry | undefined {
    const cached = state.lastMeshEntry;
    const sameInputs =
      cached !== undefined &&
      state.lastGeometry === geometry &&
      (state.lastUvChannel ?? 0) === uvChannel &&
      Boolean(state.lastSkinned) === skinned;
    if (sameInputs && cached.lastCheckedEpoch === assetEpoch) {
      return cached;
    }
    const entry = sameInputs
      ? this.assets.validateCachedSingleMeshEntry(cached, geometry, uvChannel, skinned)
      : this.assets.ensureMesh(geometry, skinned, false, 'triangle-list', false, uvChannel);
    if (entry !== undefined) {
      state.lastGeometry = geometry;
      state.lastUvChannel = uvChannel;
      state.lastSkinned = skinned;
      state.lastMeshEntry = entry;
    }
    return entry;
  }

  private resolveCachedSingleMaterial(
    state: TrackedMeshState,
    threeMat: Exclude<Mesh['material'], unknown[]>,
    assetEpoch: number,
    geometry: BufferGeometry,
    mirrored = false,
  ): DirectMaterialEntry | undefined {
    const cached = state.lastMatEntry;
    const sameInputs =
      cached !== undefined &&
      state.lastMaterial === threeMat &&
      state.lastGeometry === geometry &&
      Boolean(state.lastMirrored) === mirrored;
    if (
      sameInputs &&
      cached.lastCheckedEpoch === assetEpoch &&
      cached.lastExternalTexVer === this.assets.externalTextureVersion
    ) {
      return cached;
    }
    const entry = sameInputs
      ? this.assets.validateCachedMaterialEntry(
          cached,
          threeMat,
          false,
          'triangle-list',
          geometry,
          mirrored,
        )
      : this.assets.ensureMaterial(threeMat, false, 'triangle-list', geometry, mirrored);
    if (entry !== undefined) {
      state.lastMaterial = threeMat;
      state.lastMirrored = mirrored;
      state.lastMatEntry = entry;
    }
    return entry;
  }

  private meshHasMorphTargets(mesh: Mesh, geometry: BufferGeometry): boolean {
    return (
      mesh.morphTargetInfluences !== undefined &&
      mesh.morphTargetInfluences.length > 0 &&
      geometry.morphAttributes?.position !== undefined &&
      geometry.morphAttributes.position.length > 0
    );
  }

  private addSubmeshTriangles(
    meshEntry: DirectMeshEntry,
    submeshIndex: number,
    multiplier = 1,
  ): void {
    const sub = meshEntry.record.submeshes[submeshIndex];
    const indexCount = sub?.indexCount ?? meshEntry.record.indexCount;
    const count = indexCount > 0 ? indexCount : (sub?.vertexCount ?? meshEntry.record.vertexCount);
    this.liveTriangleCount += Math.floor(count / 3) * multiplier;
  }

  private syncTwoPassDoubleSideFast(
    state: TrackedMeshState,
    mesh: Mesh,
    geometry: BufferGeometry,
    threeMat: Material,
    meshEntry: DirectMeshEntry,
    mirrored: boolean,
    matrixUnchanged: boolean,
  ): boolean {
    const backMat = this.assets.ensureMaterial(
      threeMat,
      false,
      'triangle-list',
      geometry,
      mirrored,
      'front',
    );
    const frontMat = this.assets.ensureMaterial(
      threeMat,
      false,
      'triangle-list',
      geometry,
      mirrored,
      'back',
    );
    if (backMat === undefined || frontMat === undefined) return false;
    this.recordMaterialReflectors(threeMat, backMat);
    this.recordMaterialFlags(backMat);
    this.recordMaterialFlags(frontMat);
    this.liveObjectCount += 1;
    this.live4BglCount += 1;
    this.addSubmeshTriangles(meshEntry, 0);
    const hadRow = state.rows[0] !== undefined;
    const layerMask = this.resolveRowLayerMask(mesh, backMat);
    const flags = computeMeshFlags(mesh, backMat);
    if (state.rows.length > 2) this.trimTrackedRows(state, 2);
    const matElems =
      matrixUnchanged && state.rows.length === 2 ? undefined : mesh.matrixWorld.elements;
    this.syncTrackedRow(state, 0, meshEntry, backMat, 0, layerMask, flags, 3000, 0, matElems);
    this.syncTrackedRow(state, 1, meshEntry, frontMat, 0, layerMask, flags, 3001, 0, matElems);
    if (state.rows[0] !== undefined) {
      state.rows[0].doubleSidePass = 1;
      state.rows[0].transmissionBack = backMat.transmission > 0;
    }
    if (state.rows[1] !== undefined) {
      state.rows[1].doubleSidePass = 2;
      state.rows[1].transmissionBack = false;
    }
    this.syncObjectRefParam(state, mesh, backMat, hadRow);
    return true;
  }

  private resolveSingleMaterialMeshEntry(
    state: TrackedMeshState,
    mesh: Mesh,
    geometry: BufferGeometry,
    threeMat: Material,
    assetEpoch: number,
  ): DirectMeshEntry | undefined {
    if (this.meshHasMorphTargets(mesh, geometry)) {
      return this.assets.ensureMorphTargetMesh(mesh, geometry, false, false);
    }
    return this.resolveCachedSingleMesh(
      state,
      geometry,
      assetEpoch,
      readMaterialUvChannel(threeMat),
    );
  }

  private noteSlabTransformChange(flags: number): void {
    this.slabDirtyTransforms += 1;
    if ((flags & OBJ_FLAG_CAST_SHADOW) !== 0 && this.activeShadowAutoUpdate) {
      this.shadowCastersRevision += 1;
    }
  }

  private commitSingleMaterialMeshFast(
    state: TrackedMeshState,
    mesh: Mesh,
    meshEntry: DirectMeshEntry,
    matEntry: DirectMaterialEntry,
    matrixUnchanged: boolean,
  ): void {
    const rows = state.rows;
    const hadRow = rows[0] !== undefined;
    const layerMask = this.resolveRowLayerMask(mesh, matEntry);
    const flags = computeMeshFlags(mesh, matEntry);
    if (rows.length > 1) this.trimTrackedRows(state, 1);
    if (state.rows[0] !== undefined) {
      state.rows[0].doubleSidePass = 0;
      state.rows[0].transmissionBack = false;
    }
    const useDynamicSlab =
      this.activeStaticCapture === undefined && this.renderer.supportsScene4Bgl;
    const matElems =
      useDynamicSlab || (matrixUnchanged && hadRow) ? undefined : mesh.matrixWorld.elements;
    this.syncTrackedRow(
      state,
      0,
      meshEntry,
      matEntry,
      0,
      layerMask,
      flags,
      matEntry.queue,
      0,
      matElems,
      0,
      useDynamicSlab ? mesh : undefined,
    );
    if (useDynamicSlab && (!hadRow || !matrixUnchanged)) {
      this.noteSlabTransformChange(flags);
    }
    this.syncObjectRefParam(state, mesh, matEntry, hadRow);
  }

  private syncSingleMaterialMeshFast(
    mesh: Mesh,
    assetEpoch: number,
    skipMatrixCompare: boolean,
    worldVer: number,
  ): void {
    if (this.shouldSkipNonCameraLayer(mesh)) return;
    const geometry = mesh.geometry as BufferGeometry | undefined;
    const rawMat = mesh.material;
    if (geometry === undefined || rawMat === undefined || Array.isArray(rawMat)) return;
    if (this.trySyncGeometryInstances(mesh, geometry)) {
      return;
    }
    const threeMat = this.activeOverrideMaterial ?? rawMat;
    if (threeMat.visible === false) return;
    if ((threeMat as Material & { wireframe?: boolean }).wireframe === true) {
      this.syncWireframeMesh(mesh, geometry, threeMat);
      return;
    }
    const state = this.getOrCreateState(mesh, this.lookupTrackedStateFast(mesh.id));
    const meshEntry = this.resolveSingleMaterialMeshEntry(
      state,
      mesh,
      geometry,
      threeMat,
      assetEpoch,
    );
    if (meshEntry === undefined) return;
    const firstRow = state.rows[0];
    const matrixUnchanged =
      firstRow !== undefined &&
      skipMatrixCompare &&
      worldVer !== 0 &&
      state.lastSyncedWorldVer === worldVer;
    const mirrored =
      matrixUnchanged && state.lastMirrored !== undefined
        ? state.lastMirrored
        : isMirroredMatrix(mesh.matrixWorld.elements);
    if (
      isTwoPassDoubleSideTransparentMaterial(threeMat) &&
      this.syncTwoPassDoubleSideFast(
        state,
        mesh,
        geometry,
        threeMat,
        meshEntry,
        mirrored,
        matrixUnchanged,
      )
    ) {
      state.lastSyncedWorldVer = worldVer;
      return;
    }
    const matEntry = this.resolveCachedSingleMaterial(
      state,
      threeMat,
      assetEpoch,
      geometry,
      mirrored,
    );
    if (matEntry === undefined) return;
    this.recordMaterialReflectors(threeMat, matEntry, mesh, geometry);
    this.recordMaterialFlags(matEntry);
    this.liveObjectCount += 1;
    this.live4BglCount += 1;
    this.liveTriangleCount += computeMeshSub0TriCount(meshEntry.record);
    if (!this.trySyncSteadySlabRow(state, mesh, meshEntry, matEntry, matrixUnchanged)) {
      this.commitSingleMaterialMeshFast(state, mesh, meshEntry, matEntry, matrixUnchanged);
    }
    state.lastSyncedWorldVer = worldVer;
  }

  private trySyncSteadySlabRow(
    state: TrackedMeshState,
    mesh: Mesh,
    meshEntry: DirectMeshEntry,
    matEntry: DirectMaterialEntry,
    matrixUnchanged: boolean,
  ): boolean {
    const row = state.rows[0];
    if (
      row === undefined ||
      state.rows.length !== 1 ||
      row.doubleSidePass !== 0 ||
      row.slabSlot === undefined ||
      this.activeStaticCapture !== undefined ||
      !this.renderer.supportsScene4Bgl ||
      matEntry.stencilWrite ||
      matEntry.tslPlan?.objectRefProp !== undefined ||
      state.paramsEpoch === this.frameEpoch ||
      state.lastReceiveShadow !== (mesh.receiveShadow !== false)
    ) {
      return false;
    }
    const flags = computeMeshFlags(mesh, matEntry);
    if (
      !rowMetadataMatches(
        row,
        meshEntry.record.meshId,
        0,
        matEntry.materialId,
        this.resolveRowLayerMask(mesh, matEntry),
        flags,
        resolveEffectiveRowQueue(row, flags, matEntry.queue),
        0,
      )
    ) {
      return false;
    }
    state.velocityMeshRec = meshEntry.record;
    row.isTransmission =
      matEntry.transmission > 0 || (matEntry.steadySpecialMask & MAT_STEADY_TRANSMISSION) !== 0;
    if ((flags & OBJ_FLAG_TRANSPARENT) !== 0) this.markTransparentState(state);
    if ((mesh.matrixWorld.elements as ArrayLike<number>) !== row.slabSlot.view) {
      this.bindDynamicRowTransformSlab(row, mesh);
    }
    if (!matrixUnchanged) this.noteSlabTransformChange(flags);
    return true;
  }

  private syncWireframeMesh(mesh: Mesh, geometry: BufferGeometry, threeMat: Material): void {
    const meshEntry = this.assets.ensureMesh(geometry, false, false, 'line-list', false, 0, true);
    if (meshEntry === undefined) return;
    const matEntry = this.assets.ensureMaterial(threeMat, false, 'line-list');
    if (matEntry === undefined) return;
    this.recordMaterialFlags(matEntry);
    this.liveObjectCount += 1;
    this.live4BglCount += 1;
    const state = this.getOrCreateState(mesh);
    this.clearInstancedBatchIfActive(state);
    state.lastSyncedWorldVer = 0;
    this.trimTrackedRows(state, 1);
    const layerMask = this.resolveRowLayerMask(mesh, matEntry);
    const flags = computeMeshFlags(mesh, matEntry) & ~OBJ_FLAG_CAST_SHADOW;
    this.syncTrackedRow(
      state,
      0,
      meshEntry,
      matEntry,
      0,
      layerMask,
      flags,
      matEntry.queue,
      0,
      mesh.matrixWorld.elements,
    );
  }

  private syncObjectRefParam(
    state: TrackedMeshState,
    mesh: Mesh,
    matEntry: DirectMaterialEntry,
    hadRow: boolean,
    isSkinned = false,
    worldSpaceSkin = false,
  ): void {
    const objRefVal = readObjectRefScalar(mesh, matEntry.tslPlan?.objectRefProp);
    const recvShadow = mesh.receiveShadow !== false;
    const paramZ = isSkinned && !worldSpaceSkin ? (recvShadow ? 1 : 2) : recvShadow ? 0 : -1;
    const refChanged = objRefVal !== undefined && (!hadRow || state.lastObjectRefVal !== objRefVal);
    const paramZChanged =
      (!hadRow && paramZ !== 0) ||
      (state.lastParamZ !== undefined && state.lastParamZ !== paramZ) ||
      (state.paramsEpoch === this.frameEpoch && paramZ !== 0);
    state.lastReceiveShadow = recvShadow;
    state.lastParamZ = paramZ;
    if (refChanged || paramZChanged) {
      if (objRefVal !== undefined) state.lastObjectRefVal = objRefVal;
      this.publishParams(state, undefined, false, objRefVal, paramZ);
    }
  }

  private ensureSkinJointCapacity(baseFloat: number, needed: number): void {
    if (this.frameSkinJoints.length >= needed) return;
    let nextLen = Math.max(256 * 16, this.frameSkinJoints.length);
    while (nextLen < needed) nextLen *= 2;
    const nextBuf = new Float32Array(nextLen);
    nextBuf.set(this.frameSkinJoints.subarray(0, baseFloat), 0);
    this.frameSkinJoints = nextBuf;
  }

  private findCachedSkinSlot(
    skeleton: Skeleton,
    worldSpace: boolean,
    bindMat: ArrayLike<number>,
    bindInv: ArrayLike<number>,
    boneCount: number,
    boneMatsLength: number,
  ): CachedSkinSlot | undefined {
    const entries = this.frameSkinSlots.get(skeleton);
    if (entries === undefined) return undefined;
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i] as CachedSkinSlot;
      if (
        entry.worldSpace === worldSpace &&
        entry.boneCount === boneCount &&
        entry.boneMatsLength === boneMatsLength &&
        (worldSpace || (matsEqual16(entry.bindMat, bindMat) && matsEqual16(entry.bindInv, bindInv)))
      ) {
        return entry;
      }
    }
    return undefined;
  }

  private uploadSkinnedJoints(mesh: SkinnedMesh, meshEntry: DirectMeshEntry): number {
    this.lastSkinWorldSpace = false;
    const skeleton = mesh.skeleton;
    if (skeleton === undefined || skeleton.bones.length === 0) return 0;
    if (!this.frameUpdatedSkeletons.has(skeleton)) {
      if (skeleton.update === DEFAULT_SKELETON_UPDATE) {
        updateStandardSkeletonFast(
          skeleton,
          this.standardSkeletonCaches,
          this.transformCache,
          this.frameEpoch,
        );
      } else {
        skeleton.update();
      }
      this.frameUpdatedSkeletons.add(skeleton);
    }
    const boneCount = skeleton.bones.length;
    const boneMats = skeleton.boneMatrices;
    if (boneMats === null) return 0;
    const bindMat = mesh.bindMatrix.elements;
    const bindInv = mesh.bindMatrixInverse.elements;
    // With an attached affine mesh and identity bindMatrix, the GPU can restore
    // the mesh-space homogeneous coordinate using the world translation. This
    // lets attached submeshes share the raw Skeleton joints in one slot.
    // Packed split streams use the kernel's mesh-space skinning shader.
    const worldSpace =
      this.renderer.supportsScene4Bgl &&
      meshEntry.record.hasSplitStreams !== true &&
      mesh.bindMode === 'attached' &&
      boneMats.length >= boneCount * 16 &&
      isAffineMat4(mesh.matrixWorld.elements) &&
      !matsDiffer16At(identityElements, 0, bindMat);
    this.lastSkinWorldSpace = worldSpace;
    const cached = this.findCachedSkinSlot(
      skeleton,
      worldSpace,
      bindMat,
      bindInv,
      boneCount,
      boneMats.length,
    );
    if (cached !== undefined) {
      this.lastSkinJointsSlice = cached.slice;
      this.skinnedObjectCount += 1;
      if (mesh.castShadow) {
        this.shadowCastersRevision += 1;
      }
      return cached.slot;
    }
    const slotOffset = this.nextSkinSlotOffset;
    const baseFloat = slotOffset * 16;
    const needed = baseFloat + boneCount * 16;
    this.ensureSkinJointCapacity(baseFloat, needed);
    if (worldSpace) {
      this.frameSkinJoints.set(boneMats.subarray(0, boneCount * 16), baseFloat);
    } else {
      writeSkinnedJoints(this.frameSkinJoints, baseFloat, bindInv, bindMat, boneMats, boneCount);
    }
    this.nextSkinSlotOffset += boneCount;
    const slice = this.frameSkinJoints.subarray(baseFloat, needed);
    const slot = slotOffset + 1;
    const record: CachedSkinSlot = {
      worldSpace,
      bindMat,
      bindInv,
      boneCount,
      boneMatsLength: boneMats.length,
      slot,
      slice,
    };
    const entries = this.frameSkinSlots.get(skeleton);
    if (entries === undefined) {
      this.frameSkinSlots.set(skeleton, [record]);
    } else {
      entries.push(record);
    }
    this.lastSkinJointsSlice = slice;
    if (!this.renderer.supportsScene4Bgl) this.renderer.setSkinJoints(slotOffset, slice);
    this.skinnedObjectCount += 1;
    if (mesh.castShadow) {
      this.shadowCastersRevision += 1;
    }
    return slot;
  }

  private syncMeshSubmesh(
    mesh: Mesh,
    geometry: BufferGeometry,
    meshEntry: DirectMeshEntry,
    state: TrackedMeshState,
    rowIdx: number,
    submeshIndex: number,
    threeMat: Material,
    isSkinned: boolean,
    _isMultiMat: boolean,
    skinSlot: number,
    skinJointsSlice: Float32Array | undefined,
    worldElems: readonly number[],
  ): void {
    const matEntry = this.assets.ensureMaterial(
      threeMat,
      isSkinned,
      'triangle-list',
      geometry,
      isMirroredMatrix(worldElems),
    );
    if (matEntry === undefined) return;
    this.recordMaterialReflectors(threeMat, matEntry);
    this.recordMaterialFlags(matEntry);
    this.liveObjectCount += 1;
    this.live4BglCount += 1;
    this.addSubmeshTriangles(meshEntry, submeshIndex);

    if (!this.renderer.supportsScene4Bgl) {
      this.pushFallbackDraw(
        meshEntry,
        submeshIndex,
        matEntry,
        worldElems,
        mesh.layers.mask,
        mesh.id + submeshIndex,
        undefined,
        0,
        isSkinned,
        skinJointsSlice,
      );
      return;
    }

    const layerMask = this.resolveRowLayerMask(mesh, matEntry);
    const flags = computeMeshFlags(mesh, matEntry);
    const queue =
      isSkinned && !matEntry.transparent && matEntry.queue < 3000
        ? Math.max(2451, Math.min(2490, matEntry.queue))
        : matEntry.queue;
    const prevRow = state.rows[rowIdx];
    const useDynamicSlab =
      !_isMultiMat &&
      rowIdx === 0 &&
      meshEntry.record.submeshes.length <= 1 &&
      this.activeStaticCapture === undefined &&
      this.renderer.supportsScene4Bgl;
    this.syncTrackedRow(
      state,
      rowIdx,
      meshEntry,
      matEntry,
      submeshIndex,
      layerMask,
      flags,
      queue,
      skinSlot,
      useDynamicSlab ? undefined : worldElems,
      0,
      useDynamicSlab ? mesh : undefined,
    );
    this.syncObjectRefParam(
      state,
      mesh,
      matEntry,
      prevRow !== undefined,
      isSkinned,
      isSkinned && this.lastSkinWorldSpace,
    );
  }

  private lookupExistingState(obj: Object3D): TrackedMeshState | undefined {
    const threeId = obj.id;
    const state =
      threeId >= 0 && threeId < MAX_DENSE_OBJECT_ID
        ? this.stateById[threeId]
        : this.overflowStates.get(threeId);
    if (state !== undefined) state.lastEpoch = this.frameEpoch;
    return state;
  }

  private trySyncGeometryInstances(mesh: Mesh, geometry: BufferGeometry, skinned = false): boolean {
    if (skinned) return false;
    const count = readGeometryInstanceCount(geometry);
    if (count === undefined) return false;
    this.syncIndirectMesh(mesh, geometry, count);
    return true;
  }

  private syncIndirectMesh(mesh: Mesh, geometry: BufferGeometry, count: number): void {
    if (count === 0) {
      const prev = this.lookupExistingState(mesh);
      if (prev !== undefined) this.trimTrackedRows(prev, 0);
      return;
    }
    const rawMat = Array.isArray(mesh.material) ? mesh.material[0] : mesh.material;
    const threeMat = this.activeOverrideMaterial ?? rawMat;
    if (threeMat === undefined || threeMat.visible === false) return;
    const state = this.getOrCreateState(mesh);
    const assetEpoch = this.assets.currentEpoch;
    const meshEntry = this.resolveCachedSingleMesh(
      state,
      geometry,
      assetEpoch,
      readMaterialUvChannel(threeMat),
    );
    const mirrored = isMirroredMatrix(mesh.matrixWorld.elements);
    const matEntry = this.resolveCachedSingleMaterial(
      state,
      threeMat,
      assetEpoch,
      geometry,
      mirrored,
    );
    if (meshEntry === undefined || matEntry === undefined) return;
    this.recordMaterialReflectors(threeMat, matEntry);
    this.recordMaterialFlags(matEntry);
    if (matEntry.transparent) this.markTransparentState(state);
    if (this.renderer.supportsScene4Bgl && this.supportsNativeInstancedBatches && count >= 2) {
      this.syncInstancedBufferGeometryBatch4Bgl(mesh, geometry, state, meshEntry, matEntry, count);
      return;
    }
    this.clearInstancedBatchIfActive(state);
    state.lastSyncedWorldVer = 0;
    this.trimTrackedRows(state, count);
    this.liveObjectCount += count;
    this.live4BglCount += count;
    if (this.renderer.supportsScene4Bgl) {
      this.syncExpandedGeometryInstances(mesh, state, meshEntry, matEntry, count);
    }
  }

  private syncExpandedGeometryInstances(
    mesh: Mesh,
    state: TrackedMeshState,
    meshEntry: DirectMeshEntry,
    matEntry: DirectMaterialEntry,
    count: number,
  ): void {
    const layerMask = this.resolveRowLayerMask(mesh, matEntry);
    const flags = computeMeshFlags(mesh, matEntry);
    const survivingCount = state.rows.length;
    const first = state.rows[0];
    const effectiveQueue = resolveEffectiveRowQueue(first, flags, matEntry.queue);
    const baseMetadataMatches =
      first !== undefined &&
      rowMetadataMatches(
        first,
        meshEntry.record.meshId,
        0,
        matEntry.materialId,
        layerMask,
        flags,
        effectiveQueue,
        0,
      );
    const objRefVal = readObjectRefScalar(mesh, matEntry.tslPlan?.objectRefProp);
    const needsTslInstParams = matEntry.tslPlan !== undefined;
    const refChanged = objRefVal !== state.lastObjectRefVal;
    const worldElems = mesh.matrixWorld.elements;

    if (baseMetadataMatches && !refChanged) {
      if (matsDiffer16At(first.world, first.offset, worldElems, 0)) {
        for (let i = 0; i < survivingCount; i++) {
          this.syncRowTransform(state.rows[i] as TrackedRow, worldElems);
        }
      }
      if (survivingCount < count) {
        for (let i = survivingCount; i < count; i++) {
          this.syncTrackedRow(
            state,
            i,
            meshEntry,
            matEntry,
            0,
            layerMask,
            flags,
            matEntry.queue,
            0,
            worldElems,
          );
        }
        this.publishIndirectTslParams(state, needsTslInstParams, objRefVal, survivingCount);
      }
      return;
    }
    state.lastObjectRefVal = objRefVal;
    for (let i = 0; i < count; i++) {
      this.syncTrackedRow(
        state,
        i,
        meshEntry,
        matEntry,
        0,
        layerMask,
        flags,
        matEntry.queue,
        0,
        worldElems,
      );
    }
    this.publishIndirectTslParams(state, needsTslInstParams, objRefVal);
  }

  private syncInstancedBufferGeometryBatch4Bgl(
    mesh: Mesh,
    geometry: BufferGeometry,
    state: TrackedMeshState,
    meshEntry: DirectMeshEntry,
    matEntry: DirectMaterialEntry,
    count: number,
  ): void {
    if (state.rows.length > 1) this.trimTrackedRows(state, 1);
    this.liveObjectCount += 1;
    this.live4BglCount += 1;
    this.addSubmeshTriangles(meshEntry, 0, count);
    const layerMask = this.resolveRowLayerMask(mesh, matEntry);
    const flags = computeMeshFlags(mesh, matEntry);
    const first = state.rows[0];
    const effectiveQueue = resolveEffectiveRowQueue(first, flags, matEntry.queue);
    const baseMetadataMatches =
      first !== undefined &&
      rowMetadataMatches(
        first,
        meshEntry.record.meshId,
        0,
        matEntry.materialId,
        layerMask,
        flags,
        effectiveQueue,
        0,
      );
    const recvShadow = mesh.receiveShadow !== false;
    const objRefVal = readObjectRefScalar(mesh, matEntry.tslPlan?.objectRefProp);
    const batchFlags = matEntry.tslPlan !== undefined ? INSTANCES_FLAG_WRITE_INSTANCE_INDEX : 0;
    const worldElems = mesh.matrixWorld.elements;
    const hadRow = first !== undefined;
    const worldDirty = !hadRow || matsDiffer16At(first.world, first.offset, worldElems, 0);
    const countChanged = state.instancedBatchCount !== count;
    const refChanged = objRefVal !== state.lastObjectRefVal;
    const recvChanged = state.lastReceiveShadow !== recvShadow;
    const flagsChanged = state.instancedBatchFlags !== batchFlags;
    if (
      baseMetadataMatches &&
      !worldDirty &&
      !countChanged &&
      !refChanged &&
      !recvChanged &&
      !flagsChanged
    ) {
      return;
    }
    this.syncTrackedRow(
      state,
      0,
      meshEntry,
      matEntry,
      0,
      layerMask,
      flags,
      effectiveQueue,
      0,
      worldDirty ? worldElems : undefined,
    );
    const row = state.rows[0] as TrackedRow;
    if (!hadRow || countChanged) {
      const bb = geometry.boundingBox;
      if (bb !== null) {
        row.localBoundsMin = [bb.min.x, bb.min.y, bb.min.z];
        row.localBoundsMax = [bb.max.x, bb.max.y, bb.max.z];
        if (baseMetadataMatches && hadRow) this.upserts.push(row);
      }
    }
    this.instancedBatches.push({
      objectId: row.objectId,
      instanceCount: count,
      paramY: objRefVal ?? 0,
      paramZ: recvShadow ? 0 : -1,
      flags: batchFlags,
      matrices: getIdentityInstanceMatrices(count),
    });
    state.instancedBatchCount = count;
    state.instancedBatchFlags = batchFlags;
    state.lastObjectRefVal = objRefVal;
    state.lastReceiveShadow = recvShadow;
  }

  private publishIndirectTslParams(
    state: TrackedMeshState,
    needsTslInstParams: boolean,
    objRefVal: number | undefined,
    startIndex?: number,
  ): void {
    if (!needsTslInstParams && objRefVal === undefined) return;
    this.publishParams(state, undefined, needsTslInstParams, objRefVal, undefined, startIndex);
  }

  private syncMesh(mesh: Mesh, isSkinned: boolean, skipMatrixCompare = false, worldVer = 0): void {
    if (this.shouldSkipNonCameraLayer(mesh)) return;
    const geometry = mesh.geometry as BufferGeometry | undefined;
    if (geometry === undefined) return;
    if (this.trySyncGeometryInstances(mesh, geometry, isSkinned)) return;
    if (
      isSkinned &&
      this.trySkipOffFrustumSkinnedMesh(mesh, geometry, this.lookupTrackedStateFast(mesh.id))
    ) {
      return;
    }
    const isMultiMat = Array.isArray(mesh.material);
    const firstMat =
      this.activeOverrideMaterial ??
      (isMultiMat ? (mesh.material as Material[])[0] : (mesh.material as Material));
    const state = this.getOrCreateState(mesh);
    const uvChannel = readMaterialUvChannel(firstMat);
    const meshEntry = this.meshHasMorphTargets(mesh, geometry)
      ? this.assets.ensureMorphTargetMesh(mesh, geometry, isSkinned, isMultiMat)
      : isMultiMat
        ? this.assets.ensureMesh(geometry, isSkinned, true, 'triangle-list', false, uvChannel)
        : this.resolveCachedSingleMesh(
            state,
            geometry,
            this.assets.currentEpoch,
            uvChannel,
            isSkinned,
          );
    if (meshEntry === undefined) return;

    this.syncMeshRows(
      mesh,
      geometry,
      state,
      meshEntry,
      isSkinned,
      isMultiMat,
      skipMatrixCompare,
      worldVer,
    );
  }

  private syncMeshRows(
    mesh: Mesh,
    geometry: BufferGeometry,
    state: TrackedMeshState,
    meshEntry: DirectMeshEntry,
    isSkinned: boolean,
    isMultiMat: boolean,
    skipMatrixCompare: boolean,
    worldVer: number,
  ): void {
    const matrixUnchanged =
      state.rows[0] !== undefined &&
      skipMatrixCompare &&
      worldVer !== 0 &&
      state.lastSyncedWorldVer === worldVer;
    this.lastSkinJointsSlice = undefined;
    const skinSlot = isSkinned ? this.uploadSkinnedJoints(mesh as SkinnedMesh, meshEntry) : 0;
    const skinJointsSlice = isSkinned ? this.lastSkinJointsSlice : undefined;
    const mats = isMultiMat ? (mesh.material as Material[]) : [mesh.material as Material];
    const subCount = Math.max(1, meshEntry.record.submeshes.length);
    this.clearInstancedBatchIfActive(state);
    if (state.rows.length > subCount) {
      this.trimTrackedRows(state, subCount);
    }

    const worldElems = mesh.matrixWorld.elements;
    let activeSubRow = 0;
    for (let s = 0; s < subCount; s++) {
      const matIdx = geometry.groups[s]?.materialIndex ?? 0;
      const threeMat = this.activeOverrideMaterial ?? mats[matIdx] ?? mats[0];
      if (threeMat === undefined || threeMat.visible === false) continue;
      this.syncMeshSubmesh(
        mesh,
        geometry,
        meshEntry,
        state,
        activeSubRow++,
        s,
        threeMat,
        isSkinned,
        isMultiMat,
        skinSlot,
        skinJointsSlice,
        worldElems,
      );
    }
    if (state.rows.length > activeSubRow) {
      this.trimTrackedRows(state, activeSubRow);
    }
    if (!isMultiMat && subCount === 1) {
      const row = state.rows[0];
      if (!matrixUnchanged && row?.slabSlot !== undefined) {
        this.noteSlabTransformChange(row.objFlags);
      }
      state.lastSyncedWorldVer = worldVer;
    } else {
      state.lastSyncedWorldVer = 0;
    }
  }

  private trimTrackedRows(state: TrackedMeshState, count: number): void {
    if (state.rows.length <= count) return;
    for (let i = count; i < state.rows.length; i++) {
      this.freeRow(state.rows[i] as TrackedRow);
    }
    state.rows.length = count;
  }

  private pushInstancedFallbackDraws(
    mesh: InstancedMesh,
    meshEntry: DirectMeshEntry,
    matEntry: DirectMaterialEntry,
    count: number,
    mirroredMatEntry?: DirectMaterialEntry,
  ): void {
    const parentElems = mesh.matrixWorld.elements;
    const instArr = mesh.instanceMatrix.array;
    const instColors = mesh.instanceColor?.array;
    const parentMirrored = mirroredMatEntry !== undefined ? isMirroredMatrix(parentElems) : false;
    for (let i = 0; i < count; i++) {
      const tint: [number, number, number, number] | undefined =
        instColors !== undefined
          ? [instColors[i * 3] ?? 1, instColors[i * 3 + 1] ?? 1, instColors[i * 3 + 2] ?? 1, 1]
          : undefined;
      const rowMat =
        mirroredMatEntry !== undefined && parentMirrored !== isMirroredMatrix(instArr, i * 16)
          ? mirroredMatEntry
          : matEntry;
      this.pushFallbackDraw(
        meshEntry,
        0,
        rowMat,
        parentElems,
        mesh.layers.mask >>> 0,
        mesh.id + i,
        instArr,
        i * 16,
        false,
        undefined,
        undefined,
        tint,
      );
    }
  }

  private buildBatchedSubmeshes(
    geometry: BufferGeometry,
    geoInfo: readonly {
      readonly active?: boolean;
      readonly start: number;
      readonly count: number;
    }[],
  ): {
    readonly submeshes: readonly {
      readonly firstIndex: number;
      readonly indexCount: number;
      readonly baseVertex: number;
      readonly firstVertex: number;
      readonly vertexCount: number;
    }[];
    readonly sig: string;
  } {
    const hasIndex = geometry.index !== null;
    const submeshes: {
      firstIndex: number;
      indexCount: number;
      baseVertex: number;
      firstVertex: number;
      vertexCount: number;
    }[] = [];
    let sig = hasIndex ? 'I:' : 'V:';
    for (let g = 0; g < geoInfo.length; g++) {
      const info = geoInfo[g];
      const active = info !== undefined && info.active !== false && info.count > 0;
      const start = active ? Math.max(0, info.start | 0) : 0;
      const count = active ? Math.max(0, info.count | 0) : 0;
      submeshes.push(
        hasIndex
          ? { firstIndex: start, indexCount: count, baseVertex: 0, firstVertex: 0, vertexCount: 0 }
          : { firstIndex: 0, indexCount: 0, baseVertex: 0, firstVertex: start, vertexCount: count },
      );
      sig += `${start},${count};`;
    }
    return { submeshes, sig };
  }

  private emitBatchedMeshInstance(
    state: TrackedMeshState,
    mesh: BatchedMeshInternal,
    meshEntry: DirectMeshEntry,
    matEntry: DirectMaterialEntry,
    instanceIndex: number,
    rowIdx: number,
    subIdx: number,
    layerMask: number,
    flags: number,
    parentElems: ArrayLike<number>,
    matData: ArrayLike<number> | undefined,
    colData: ArrayLike<number> | undefined,
    packedColors: Float32Array | undefined,
  ): void {
    if (matData !== undefined) {
      mat4.multiply(this.instanceMatScratch, parentElems, matData, instanceIndex * 16, 0, 0);
    } else {
      copyMat16At(this.instanceMatScratch, 0, parentElems);
    }
    this.liveObjectCount += 1;
    this.live4BglCount += 1;
    this.addSubmeshTriangles(meshEntry, subIdx);
    if (packedColors !== undefined && colData !== undefined) {
      packedColors[rowIdx * 3] = colData[instanceIndex * 4] ?? 1;
      packedColors[rowIdx * 3 + 1] = colData[instanceIndex * 4 + 1] ?? 1;
      packedColors[rowIdx * 3 + 2] = colData[instanceIndex * 4 + 2] ?? 1;
    }
    if (!this.renderer.supportsScene4Bgl) {
      const tint: [number, number, number, number] | undefined =
        colData !== undefined
          ? [
              colData[instanceIndex * 4] ?? 1,
              colData[instanceIndex * 4 + 1] ?? 1,
              colData[instanceIndex * 4 + 2] ?? 1,
              1,
            ]
          : undefined;
      this.pushFallbackDraw(
        meshEntry,
        subIdx,
        matEntry,
        this.instanceMatScratch,
        layerMask,
        mesh.id + rowIdx,
        undefined,
        0,
        false,
        undefined,
        undefined,
        tint,
      );
      return;
    }
    this.syncTrackedRow(
      state,
      rowIdx,
      meshEntry,
      matEntry,
      subIdx,
      layerMask,
      flags,
      matEntry.queue,
      0,
      this.instanceMatScratch,
    );
  }

  private resolveBatchedMeshResources(mesh: BatchedMeshInternal):
    | {
        readonly instInfo: NonNullable<BatchedMeshInternal['_instanceInfo']>;
        readonly submeshCount: number;
        readonly meshEntry: DirectMeshEntry;
        readonly matEntry: DirectMaterialEntry;
        readonly threeMat: Material;
      }
    | undefined {
    const geometry = mesh.geometry as BufferGeometry | undefined;
    const geoInfo = mesh._geometryInfo;
    const instInfo = mesh._instanceInfo;
    if (geometry === undefined || geoInfo === undefined || instInfo === undefined) return undefined;
    const rawMat = Array.isArray(mesh.material) ? mesh.material[0] : mesh.material;
    const threeMat = this.activeOverrideMaterial ?? rawMat;
    if (threeMat === undefined || threeMat.visible === false || geoInfo.length === 0)
      return undefined;

    const { submeshes, sig } = this.buildBatchedSubmeshes(geometry, geoInfo);
    const meshEntry = this.assets.ensureBatchedMesh(geometry, submeshes, sig);
    const matEntry = this.assets.ensureMaterial(threeMat, false, 'triangle-list', geometry);
    if (meshEntry === undefined || matEntry === undefined) return undefined;
    return { instInfo, submeshCount: submeshes.length, meshEntry, matEntry, threeMat };
  }

  private syncBatchedMesh(mesh: BatchedMeshInternal): void {
    if (this.shouldSkipNonCameraLayer(mesh)) return;
    const resolved = this.resolveBatchedMeshResources(mesh);
    if (resolved === undefined) return;
    const { instInfo, submeshCount, meshEntry, matEntry, threeMat } = resolved;
    this.recordMaterialReflectors(threeMat, matEntry);
    this.recordMaterialFlags(matEntry);

    const state = this.getOrCreateState(mesh);
    if (matEntry.transparent) this.markTransparentState(state);
    const parentElems = mesh.matrixWorld.elements;
    const matData = mesh._matricesTexture?.image?.data;
    const colData = mesh._colorsTexture?.image?.data;
    const layerMask = this.resolveRowLayerMask(mesh, matEntry);
    const flags = computeMeshFlags(mesh, matEntry);
    const neededColors = instInfo.length * 3;
    if (colData !== undefined && this.batchedColorScratch.length < neededColors) {
      this.batchedColorScratch = new Float32Array(neededColors);
    }
    const packedColors =
      colData !== undefined ? this.batchedColorScratch.subarray(0, neededColors) : undefined;
    let activeCount = 0;

    for (let i = 0; i < instInfo.length; i++) {
      const info = instInfo[i];
      if (info === undefined || !info.active || !info.visible) continue;
      const subIdx = info.geometryIndex;
      if (subIdx < 0 || subIdx >= submeshCount) continue;
      this.emitBatchedMeshInstance(
        state,
        mesh,
        meshEntry,
        matEntry,
        i,
        activeCount++,
        subIdx,
        layerMask,
        flags,
        parentElems,
        matData,
        colData,
        packedColors,
      );
    }
    this.trimTrackedRows(state, activeCount);
    if (this.renderer.supportsScene4Bgl && packedColors !== undefined && activeCount > 0) {
      this.publishParams(state, packedColors.subarray(0, activeCount * 3));
    }
  }

  private syncInstancedMorphedMesh(
    mesh: InstancedMesh,
    geometry: BufferGeometry,
    threeMat: Material,
    count: number,
  ): void {
    const state = this.getOrCreateState(mesh);
    const parity = resolveInstancedParity(state, mesh, count);
    const matEntry = this.assets.ensureMaterial(
      threeMat,
      false,
      'triangle-list',
      geometry,
      parity === 1,
    );
    if (matEntry === undefined) return;
    const mirroredMatEntry =
      parity === 2
        ? this.assets.ensureMaterial(threeMat, false, 'triangle-list', geometry, true)
        : undefined;
    if (parity === 2 && mirroredMatEntry === undefined) return;
    this.recordMaterialReflectors(threeMat, matEntry);
    this.recordMaterialFlags(matEntry);
    if (mirroredMatEntry !== undefined) this.recordMaterialFlags(mirroredMatEntry);
    this.clearInstancedBatchIfActive(state);
    state.lastSyncedWorldVer = 0;
    const prevRows = state.rows.length;
    this.trimTrackedRows(state, count);
    const instChanges = syncInstanceAttributes(state, mesh);
    this.liveObjectCount += count;
    this.live4BglCount += count;
    const morphTex = mesh.morphTexture;
    const morphData = morphTex?.image?.data as ArrayLike<number> | undefined;
    const morphWidth = Math.max(1, morphTex?.image?.width ?? 1);
    const targetCount = Math.max(
      0,
      Math.min(geometry.morphAttributes.position?.length ?? 0, morphWidth - 1),
    );
    const parentElems = mesh.matrixWorld.elements;
    const instArr = mesh.instanceMatrix.array;
    const layerMask = this.resolveRowLayerMask(mesh, matEntry);
    const flags = computeMeshFlags(mesh, matEntry);
    const affectsShadow = (flags & OBJ_FLAG_CAST_SHADOW) !== 0;
    const weights = this.morphWeightsScratch;
    weights.length = targetCount;
    for (let i = 0; i < count; i++) {
      for (let t = 0; t < targetCount; t++) {
        weights[t] = morphData !== undefined ? (morphData[i * morphWidth + 1 + t] ?? 0) : 0;
      }
      const meshEntry = this.assets.ensureInstanceMorphMesh(
        mesh,
        i,
        weights,
        geometry,
        affectsShadow,
      );
      if (meshEntry === undefined) continue;
      mat4.multiply(this.instanceMatScratch, parentElems, instArr, i * 16, 0, 0);
      const rowMat =
        mirroredMatEntry !== undefined && isMirroredMatrix(this.instanceMatScratch)
          ? mirroredMatEntry
          : matEntry;
      this.syncTrackedRow(
        state,
        i,
        meshEntry,
        rowMat,
        0,
        layerMask,
        flags,
        rowMat.queue,
        0,
        this.instanceMatScratch,
      );
    }
    if ((instChanges & INSTANCE_COLORS) !== 0 || prevRows < count) {
      this.publishParams(state, mesh.instanceColor?.array);
    }
  }

  private shouldUseInstancedMorphedPath(mesh: InstancedMesh, geometry: BufferGeometry): boolean {
    return (
      this.renderer.supportsScene4Bgl &&
      mesh.morphTexture !== null &&
      geometry.morphAttributes?.position !== undefined &&
      geometry.morphAttributes.position.length > 0
    );
  }

  private prepareExpandedInstancedRows(state: TrackedMeshState, count: number): void {
    this.clearInstancedBatchIfActive(state);
    this.trimTrackedRows(state, count);
    this.liveObjectCount += count;
    this.live4BglCount += count;
  }

  private syncMixedParityInstancedMesh(
    mesh: InstancedMesh,
    state: TrackedMeshState,
    geometry: BufferGeometry,
    threeMat: Material,
    meshEntry: DirectMeshEntry,
    count: number,
  ): void {
    const normalMat = this.assets.ensureMaterial(threeMat, false, 'triangle-list', geometry, false);
    const mirroredMat = this.assets.ensureMaterial(
      threeMat,
      false,
      'triangle-list',
      geometry,
      true,
    );
    if (normalMat === undefined || mirroredMat === undefined) return;
    state.lastMatEntry = undefined;
    state.lastMirrored = undefined;
    this.recordMaterialReflectors(threeMat, normalMat);
    this.recordMaterialFlags(normalMat);
    this.recordMaterialFlags(mirroredMat);
    this.prepareExpandedInstancedRows(state, count);
    if (!this.renderer.supportsScene4Bgl) {
      this.pushInstancedFallbackDraws(mesh, meshEntry, normalMat, count, mirroredMat);
      return;
    }
    this.syncInstanced4BglMesh(mesh, state, meshEntry, normalMat, count, mirroredMat);
    state.lastMixedParity = true;
  }

  private syncInstancedMesh(
    mesh: InstancedMesh,
    assetEpoch: number,
    skipMatrixCompare = false,
    worldVer = 0,
  ): void {
    if (this.shouldSkipNonCameraLayer(mesh)) return;
    const geometry = mesh.geometry as BufferGeometry | undefined;
    const count = Math.max(0, mesh.count | 0);
    if (geometry === undefined || count === 0) return;
    const rawMat = Array.isArray(mesh.material) ? mesh.material[0] : mesh.material;
    const threeMat = this.activeOverrideMaterial ?? rawMat;
    if (threeMat === undefined || threeMat.visible === false) return;
    if (this.syncSpecialInstancedMesh(mesh, geometry, threeMat, count)) return;
    const state = this.getOrCreateState(mesh);
    const meshEntry = this.resolveCachedSingleMesh(
      state,
      geometry,
      assetEpoch,
      readMaterialUvChannel(threeMat),
    );
    if (meshEntry === undefined) return;
    const parity = resolveInstancedParity(state, mesh, count);
    if (parity === 2) {
      this.syncMixedParityInstancedMesh(mesh, state, geometry, threeMat, meshEntry, count);
      return;
    }

    const matEntry = this.resolveCachedSingleMaterial(
      state,
      threeMat,
      assetEpoch,
      geometry,
      parity === 1,
    );
    if (matEntry === undefined) return;
    this.recordMaterialReflectors(threeMat, matEntry);
    this.recordMaterialFlags(matEntry);
    if (matEntry.transparent) this.markTransparentState(state);

    if (!this.renderer.supportsScene4Bgl) {
      this.prepareExpandedInstancedRows(state, count);
      this.pushInstancedFallbackDraws(mesh, meshEntry, matEntry, count);
      state.lastMixedParity = false;
      return;
    }
    const skipParentCompare =
      skipMatrixCompare && worldVer !== 0 && state.lastSyncedWorldVer === worldVer;
    if (this.supportsNativeInstancedBatches && count >= 2) {
      state.lastMixedParity = false;
      this.syncInstancedBatch4BglMesh(mesh, state, meshEntry, matEntry, count, skipParentCompare);
      state.lastSyncedWorldVer = worldVer;
      return;
    }
    this.prepareExpandedInstancedRows(state, count);
    this.syncInstanced4BglMesh(mesh, state, meshEntry, matEntry, count);
    state.lastMixedParity = false;
  }

  private syncSpecialInstancedMesh(
    mesh: InstancedMesh,
    geometry: BufferGeometry,
    material: Material,
    count: number,
  ): boolean {
    if (this.shouldUseInstancedMorphedPath(mesh, geometry)) {
      this.syncInstancedMorphedMesh(mesh, geometry, material, count);
      return true;
    }
    if (
      !this.renderer.supportsScene4Bgl ||
      !Array.isArray(mesh.material) ||
      geometry.groups.length <= 1
    )
      return false;
    this.syncMultiGroupInstancedMesh(mesh, geometry, mesh.material, count);
    return true;
  }

  private clearInstancedBatchIfActive(state: TrackedMeshState): void {
    if (state.instancedBatchCount === undefined) return;
    for (let i = 0; i < state.rows.length; i++) {
      const row = state.rows[i];
      if (row !== undefined) {
        this.instancedBatches.push({ objectId: row.objectId, instanceCount: 0 });
      }
    }
    state.instancedBatchCount = undefined;
    state.instancedBatchFlags = undefined;
  }

  private collectMultiGroupInstancedSubs(
    mesh: InstancedMesh,
    geometry: BufferGeometry,
    materials: readonly Material[],
    meshEntry: DirectMeshEntry,
    parity: 0 | 1 | 2,
  ): {
    readonly submeshIndex: number;
    readonly matEntry: DirectMaterialEntry;
    readonly mirroredMatEntry?: DirectMaterialEntry | undefined;
    readonly layerMask: number;
    readonly flags: number;
  }[] {
    const subCount = Math.max(1, meshEntry.record.submeshes.length);
    const activeSubs: {
      readonly submeshIndex: number;
      readonly matEntry: DirectMaterialEntry;
      readonly mirroredMatEntry?: DirectMaterialEntry | undefined;
      readonly layerMask: number;
      readonly flags: number;
    }[] = [];
    for (let s = 0; s < subCount; s++) {
      const matIdx = geometry.groups[s]?.materialIndex ?? 0;
      const threeMat = this.activeOverrideMaterial ?? materials[matIdx] ?? materials[0];
      if (threeMat === undefined || threeMat.visible === false) continue;
      const matEntry = this.assets.ensureMaterial(
        threeMat,
        false,
        'triangle-list',
        geometry,
        parity === 1,
      );
      if (matEntry === undefined) continue;
      const mirroredMatEntry =
        parity === 2
          ? this.assets.ensureMaterial(threeMat, false, 'triangle-list', geometry, true)
          : undefined;
      if (parity === 2 && mirroredMatEntry === undefined) continue;
      this.recordMaterialReflectors(threeMat, matEntry);
      this.recordMaterialFlags(matEntry);
      if (mirroredMatEntry !== undefined) this.recordMaterialFlags(mirroredMatEntry);
      activeSubs.push({
        submeshIndex: s,
        matEntry,
        ...(mirroredMatEntry === undefined ? {} : { mirroredMatEntry }),
        layerMask: this.resolveRowLayerMask(mesh, matEntry),
        flags: computeMeshFlags(mesh, matEntry),
      });
    }
    return activeSubs;
  }

  private multiGroupBatchMetadataMatches(
    state: TrackedMeshState,
    meshEntry: DirectMeshEntry,
    activeSubs: readonly {
      readonly submeshIndex: number;
      readonly matEntry: DirectMaterialEntry;
      readonly layerMask: number;
      readonly flags: number;
    }[],
    count: number,
  ): boolean {
    let allMatch = state.rows.length === activeSubs.length;
    for (let g = 0; g < activeSubs.length; g++) {
      const sub = activeSubs[g];
      if (sub === undefined) continue;
      this.addSubmeshTriangles(meshEntry, sub.submeshIndex, count);
      const existing = state.rows[g];
      const effectiveQueue = resolveEffectiveRowQueue(existing, sub.flags, sub.matEntry.queue);
      if (
        existing === undefined ||
        !rowMetadataMatches(
          existing,
          meshEntry.record.meshId,
          sub.submeshIndex,
          sub.matEntry.materialId,
          sub.layerMask,
          sub.flags,
          effectiveQueue,
          0,
        )
      ) {
        allMatch = false;
      }
    }
    return allMatch;
  }

  private publishMultiGroupInstancedSubBatch(
    mesh: InstancedMesh,
    state: TrackedMeshState,
    index: number,
    meshEntry: DirectMeshEntry,
    sub: {
      readonly submeshIndex: number;
      readonly matEntry: DirectMaterialEntry;
      readonly layerMask: number;
      readonly flags: number;
    },
    bounds: {
      readonly min: readonly [number, number, number];
      readonly max: readonly [number, number, number];
    },
    count: number,
    hasColors: boolean,
    recvShadow: boolean,
    parentDirty: boolean,
    boundsDirty: boolean,
  ): void {
    const existing = state.rows[index];
    const hadRow = existing !== undefined;
    const effectiveQueue = resolveEffectiveRowQueue(existing, sub.flags, sub.matEntry.queue);
    this.syncTrackedRow(
      state,
      index,
      meshEntry,
      sub.matEntry,
      sub.submeshIndex,
      sub.layerMask,
      sub.flags,
      effectiveQueue,
      0,
      !hadRow || parentDirty ? mesh.matrixWorld.elements : undefined,
    );
    const row = state.rows[index] as TrackedRow;
    if (!hadRow || boundsDirty) {
      row.localBoundsMin = bounds.min;
      row.localBoundsMax = bounds.max;
      if (hadRow) this.upserts.push(row);
      if ((sub.flags & OBJ_FLAG_CAST_SHADOW) !== 0) this.shadowCastersRevision += 1;
    }
    const batchFlags =
      (hasColors ? INSTANCES_FLAG_HAS_COLORS : 0) |
      (sub.matEntry.tslPlan !== undefined ? INSTANCES_FLAG_WRITE_INSTANCE_INDEX : 0);
    const objRefVal = readObjectRefScalar(mesh, sub.matEntry.tslPlan?.objectRefProp);
    this.instancedBatches.push({
      objectId: row.objectId,
      instanceCount: count,
      paramY: objRefVal ?? 0,
      paramZ: recvShadow ? 0 : -1,
      flags: batchFlags,
      matrices: mesh.instanceMatrix.array,
      ...(hasColors ? { colors: mesh.instanceColor?.array } : {}),
    });
  }

  private syncMultiGroupInstancedBatches(
    mesh: InstancedMesh,
    state: TrackedMeshState,
    meshEntry: DirectMeshEntry,
    activeSubs: readonly {
      readonly submeshIndex: number;
      readonly matEntry: DirectMaterialEntry;
      readonly layerMask: number;
      readonly flags: number;
    }[],
    count: number,
  ): void {
    const subLen = activeSubs.length;
    if (state.rows.length > subLen) this.trimTrackedRows(state, subLen);
    this.liveObjectCount += subLen;
    this.live4BglCount += subLen;
    const changes = syncInstanceAttributes(state, mesh);
    const recvShadow = mesh.receiveShadow !== false;
    const countChanged = state.instancedBatchCount !== count;
    const recvChanged = state.lastReceiveShadow !== recvShadow;
    const matricesDirty = (changes & INSTANCE_MATRICES) !== 0;
    const parentDirty = (changes & INSTANCE_PARENT) !== 0;
    const metaMatch = this.multiGroupBatchMetadataMatches(state, meshEntry, activeSubs, count);
    if (!countChanged && changes === 0 && !recvChanged && metaMatch) return;

    const bounds = computeInstancedLocalBounds(
      mesh,
      meshEntry.record.boundsMin,
      meshEntry.record.boundsMax,
      count,
    );
    const hasColors = mesh.instanceColor !== null;
    const boundsDirty = matricesDirty || countChanged;
    for (let g = 0; g < subLen; g++) {
      const sub = activeSubs[g];
      if (sub === undefined) continue;
      this.publishMultiGroupInstancedSubBatch(
        mesh,
        state,
        g,
        meshEntry,
        sub,
        bounds,
        count,
        hasColors,
        recvShadow,
        parentDirty,
        boundsDirty,
      );
    }
    state.instancedBatchCount = count;
    state.instancedBatchFlags = hasColors ? INSTANCES_FLAG_HAS_COLORS : 0;
    state.lastReceiveShadow = recvShadow;
  }

  private syncMultiGroupInstancedRows(
    mesh: InstancedMesh,
    state: TrackedMeshState,
    meshEntry: DirectMeshEntry,
    activeSubs: readonly {
      readonly submeshIndex: number;
      readonly matEntry: DirectMaterialEntry;
      readonly mirroredMatEntry?: DirectMaterialEntry | undefined;
      readonly layerMask: number;
      readonly flags: number;
    }[],
    count: number,
  ): void {
    this.clearInstancedBatchIfActive(state);
    const totalRows = activeSubs.length * count;
    this.trimTrackedRows(state, totalRows);
    this.liveObjectCount += totalRows;
    this.live4BglCount += totalRows;
    const changes = syncInstanceAttributes(state, mesh);
    const parentElems = mesh.matrixWorld.elements;
    const parentMirrored = isMirroredMatrix(parentElems);
    const instArr = mesh.instanceMatrix.array;
    const direct = !matsDiffer16At(identityElements, 0, parentElems);
    const matricesDirty = (changes & (INSTANCE_MATRICES | INSTANCE_PARENT)) !== 0;
    const colorsDirty = (changes & INSTANCE_COLORS) !== 0;
    const colArr = mesh.instanceColor?.array;
    const prevRowCount = state.rows.length;
    let rowCursor = 0;
    for (let g = 0; g < activeSubs.length; g++) {
      const sub = activeSubs[g];
      if (sub === undefined) continue;
      this.addSubmeshTriangles(meshEntry, sub.submeshIndex, count);
      for (let i = 0; i < count; i++, rowCursor++) {
        const prevRow = state.rows[rowCursor];
        const offset = i * 16;
        let worldArg: ArrayLike<number> | undefined;
        let worldOffset = 0;
        if (prevRow === undefined || matricesDirty) {
          if (direct && finiteMatrix(instArr, offset)) {
            worldArg = instArr;
            worldOffset = offset;
          } else {
            mat4.multiply(this.instanceMatScratch, parentElems, instArr, offset, 0, 0);
            worldArg = this.instanceMatScratch;
          }
        }
        const rowMat =
          sub.mirroredMatEntry !== undefined && parentMirrored !== isMirroredMatrix(instArr, offset)
            ? sub.mirroredMatEntry
            : sub.matEntry;
        this.syncTrackedRow(
          state,
          rowCursor,
          meshEntry,
          rowMat,
          sub.submeshIndex,
          sub.layerMask,
          sub.flags,
          rowMat.queue,
          0,
          worldArg,
          worldOffset,
        );
      }
    }
    if (colArr !== undefined && (prevRowCount < totalRows || colorsDirty)) {
      const expanded = new Float32Array(totalRows * 3);
      for (let g = 0; g < activeSubs.length; g++) {
        const dstBase = g * count * 3;
        for (let c = 0; c < count * 3; c++) {
          expanded[dstBase + c] = colArr[c] ?? 1;
        }
      }
      this.publishParams(state, expanded);
    }
  }

  private syncMultiGroupInstancedMesh(
    mesh: InstancedMesh,
    geometry: BufferGeometry,
    materials: readonly Material[],
    count: number,
  ): void {
    const firstMat = this.activeOverrideMaterial ?? materials[0];
    if (firstMat === undefined) return;
    const meshEntry = this.assets.ensureMesh(
      geometry,
      false,
      true,
      'triangle-list',
      false,
      readMaterialUvChannel(firstMat),
    );
    if (meshEntry === undefined) return;

    const state = this.getOrCreateState(mesh);
    const parity = resolveInstancedParity(state, mesh, count);
    const activeSubs = this.collectMultiGroupInstancedSubs(
      mesh,
      geometry,
      materials,
      meshEntry,
      parity,
    );
    if (activeSubs.length === 0) {
      this.clearInstancedBatchIfActive(state);
      this.trimTrackedRows(state, 0);
      return;
    }

    const allOpaque = activeSubs.every((entry) => !entry.matEntry.transparent);
    if (this.supportsNativeInstancedBatches && allOpaque && parity !== 2 && count >= 2) {
      this.syncMultiGroupInstancedBatches(mesh, state, meshEntry, activeSubs, count);
      return;
    }
    this.syncMultiGroupInstancedRows(mesh, state, meshEntry, activeSubs, count);
  }

  private syncInstancedBatch4BglMesh(
    mesh: InstancedMesh,
    state: TrackedMeshState,
    meshEntry: DirectMeshEntry,
    matEntry: DirectMaterialEntry,
    count: number,
    skipParentCompare = false,
  ): void {
    if (state.rows.length > 1) this.trimTrackedRows(state, 1);
    this.liveObjectCount += 1;
    this.live4BglCount += 1;
    this.addSubmeshTriangles(meshEntry, 0, count);

    const first = state.rows[0];
    const useDynamicSlab =
      this.activeStaticCapture === undefined && this.renderer.supportsScene4Bgl;
    const changes = syncInstanceAttributes(
      state,
      mesh,
      skipParentCompare || (useDynamicSlab && first?.slabSlot !== undefined),
    );
    const layerMask = this.resolveRowLayerMask(mesh, matEntry);
    const flags = computeMeshFlags(mesh, matEntry);
    const effectiveQueue = resolveEffectiveRowQueue(first, flags, matEntry.queue);
    const baseMetadataMatches =
      first !== undefined &&
      rowMetadataMatches(
        first,
        meshEntry.record.meshId,
        0,
        matEntry.materialId,
        layerMask,
        flags,
        effectiveQueue,
        0,
      );
    const recvShadow = mesh.receiveShadow !== false;
    const objRefVal = readObjectRefScalar(mesh, matEntry.tslPlan?.objectRefProp);
    const countChanged = state.instancedBatchCount !== count;
    const refChanged = objRefVal !== state.lastObjectRefVal;
    const recvChanged = state.lastReceiveShadow !== recvShadow;
    if (baseMetadataMatches && !countChanged && changes === 0 && !refChanged && !recvChanged) {
      if (useDynamicSlab) {
        this.bindDynamicRowTransformSlab(first, mesh);
        if (!skipParentCompare) {
          this.noteSlabTransformChange(flags);
        }
      }
      return;
    }

    const matricesDirty = (changes & INSTANCE_MATRICES) !== 0;
    const colorsDirty = (changes & INSTANCE_COLORS) !== 0;
    const parentDirty = (changes & INSTANCE_PARENT) !== 0;
    const hadRow = first !== undefined;
    const worldElems =
      useDynamicSlab || (hadRow && !parentDirty) ? undefined : mesh.matrixWorld.elements;
    this.syncTrackedRow(
      state,
      0,
      meshEntry,
      matEntry,
      0,
      layerMask,
      flags,
      effectiveQueue,
      0,
      worldElems,
      0,
      useDynamicSlab ? mesh : undefined,
    );
    if (useDynamicSlab && (!hadRow || !skipParentCompare)) {
      this.noteSlabTransformChange(flags);
    }
    const row = state.rows[0] as TrackedRow;
    this.updateInstancedBatchBoundsAndPayload(
      mesh,
      state,
      row,
      meshEntry,
      matEntry,
      count,
      flags,
      hadRow,
      baseMetadataMatches,
      countChanged,
      matricesDirty,
      colorsDirty,
      refChanged,
      recvChanged,
      objRefVal,
      recvShadow,
    );
  }

  private updateInstancedBatchBoundsAndPayload(
    mesh: InstancedMesh,
    state: TrackedMeshState,
    row: TrackedRow,
    meshEntry: DirectMeshEntry,
    matEntry: DirectMaterialEntry,
    count: number,
    flags: number,
    hadRow: boolean,
    baseMetadataMatches: boolean,
    countChanged: boolean,
    matricesDirty: boolean,
    colorsDirty: boolean,
    refChanged: boolean,
    recvChanged: boolean,
    objRefVal: number | undefined,
    recvShadow: boolean,
  ): void {
    if (!hadRow || matricesDirty || countChanged) {
      const bounds = computeInstancedLocalBounds(
        mesh,
        meshEntry.record.boundsMin,
        meshEntry.record.boundsMax,
        count,
      );
      row.localBoundsMin = bounds.min;
      row.localBoundsMax = bounds.max;
      if (baseMetadataMatches && hadRow) this.upserts.push(row);
      if ((flags & OBJ_FLAG_CAST_SHADOW) !== 0) this.shadowCastersRevision += 1;
    }
    const hasColors = mesh.instanceColor !== null;
    const batchFlags =
      (hasColors ? INSTANCES_FLAG_HAS_COLORS : 0) |
      (matEntry.tslPlan !== undefined ? INSTANCES_FLAG_WRITE_INSTANCE_INDEX : 0);
    const flagsChanged = state.instancedBatchFlags !== batchFlags;
    if (
      hadRow &&
      state.instancedBatchCount !== undefined &&
      !countChanged &&
      !matricesDirty &&
      !colorsDirty &&
      !refChanged &&
      !recvChanged &&
      !flagsChanged
    ) {
      return;
    }
    this.instancedBatches.push({
      objectId: row.objectId,
      instanceCount: count,
      paramY: objRefVal ?? 0,
      paramZ: recvShadow ? 0 : -1,
      flags: batchFlags,
      matrices: mesh.instanceMatrix.array,
      ...(hasColors ? { colors: mesh.instanceColor?.array } : {}),
    });
    state.instancedBatchCount = count;
    state.instancedBatchFlags = batchFlags;
    state.lastObjectRefVal = objRefVal;
    state.lastReceiveShadow = recvShadow;
  }

  private syncInstanced4BglMesh(
    mesh: InstancedMesh,
    state: TrackedMeshState,
    meshEntry: DirectMeshEntry,
    matEntry: DirectMaterialEntry,
    count: number,
    mirroredMatEntry?: DirectMaterialEntry,
  ): void {
    const survivingCount = state.rows.length;
    const changes = syncInstanceAttributes(state, mesh);
    const matricesDirty = (changes & (INSTANCE_MATRICES | INSTANCE_PARENT)) !== 0;
    const layerMask = this.resolveRowLayerMask(mesh, matEntry);
    const flags = computeMeshFlags(mesh, matEntry);
    const first = state.rows[0];
    const effectiveQueue = resolveEffectiveRowQueue(first, flags, matEntry.queue);
    const baseMetadataMatches =
      mirroredMatEntry !== undefined
        ? !matricesDirty &&
          survivingCount === count &&
          allMixedInstancedRowsMatch(
            state.rows,
            meshEntry.record.meshId,
            matEntry,
            mirroredMatEntry,
            layerMask,
            flags,
            mesh.matrixWorld.elements,
            mesh.instanceMatrix.array,
          )
        : state.lastMixedParity !== true &&
          first !== undefined &&
          rowMetadataMatches(
            first,
            meshEntry.record.meshId,
            0,
            matEntry.materialId,
            layerMask,
            flags,
            effectiveQueue,
            0,
          );
    const objRefVal = readObjectRefScalar(mesh, matEntry.tslPlan?.objectRefProp);
    const needsTslInstParams = matEntry.tslPlan !== undefined;
    const refChanged = objRefVal !== state.lastObjectRefVal;
    const appended = survivingCount < count;
    if (baseMetadataMatches && !appended && changes === 0 && !refChanged) return;
    state.lastObjectRefVal = objRefVal;
    this.syncInstancedRows(
      mesh,
      state,
      meshEntry,
      matEntry,
      count,
      survivingCount,
      layerMask,
      flags,
      matricesDirty,
      (changes & INSTANCE_COLORS) !== 0,
      baseMetadataMatches,
      needsTslInstParams,
      refChanged,
      objRefVal,
      mirroredMatEntry,
    );
  }

  private syncInstancedRows(
    mesh: InstancedMesh,
    state: TrackedMeshState,
    meshEntry: DirectMeshEntry,
    matEntry: DirectMaterialEntry,
    count: number,
    survivingCount: number,
    layerMask: number,
    flags: number,
    matricesDirty: boolean,
    colorsDirty: boolean,
    baseMetadataMatches: boolean,
    instanceIndices: boolean,
    refChanged: boolean,
    objectParamY?: number,
    mirroredMatEntry?: DirectMaterialEntry,
  ): void {
    const parentElems = mesh.matrixWorld.elements;
    const instArr = mesh.instanceMatrix.array;
    const colArr = mesh.instanceColor?.array;
    const fullParamsNeeded =
      colorsDirty ||
      (!baseMetadataMatches && (colArr !== undefined || instanceIndices)) ||
      (instanceIndices && refChanged);
    if (fullParamsNeeded) {
      this.publishParams(state, colArr, instanceIndices, objectParamY, undefined, 0);
    } else if (survivingCount < count && (instanceIndices || colArr !== undefined)) {
      this.publishParams(state, colArr, instanceIndices, objectParamY, undefined, survivingCount);
    }

    if (baseMetadataMatches) {
      if (matricesDirty && survivingCount > 0) {
        this.syncInstanceTransformsRange(mesh, state.rows, survivingCount);
      }
      if (survivingCount === count) return;
      this.syncInstancedRowRange(
        state,
        meshEntry,
        matEntry,
        survivingCount,
        count,
        layerMask,
        flags,
        parentElems,
        instArr,
        true,
        mirroredMatEntry,
      );
      return;
    }

    this.syncInstancedRowRange(
      state,
      meshEntry,
      matEntry,
      0,
      count,
      layerMask,
      flags,
      parentElems,
      instArr,
      matricesDirty,
      mirroredMatEntry,
    );
  }

  private syncInstancedRowRange(
    state: TrackedMeshState,
    meshEntry: DirectMeshEntry,
    matEntry: DirectMaterialEntry,
    start: number,
    end: number,
    layerMask: number,
    flags: number,
    parentElems: readonly number[],
    instArr: ArrayLike<number>,
    matricesDirty: boolean,
    mirroredMatEntry?: DirectMaterialEntry,
  ): void {
    const direct = !matsDiffer16At(identityElements, 0, parentElems);
    const parentMirrored = mirroredMatEntry !== undefined ? isMirroredMatrix(parentElems) : false;
    for (let i = start; i < end; i++) {
      const prevRow = state.rows[i];
      const offset = i * 16;
      const needsMat = prevRow === undefined || matricesDirty;
      let worldArg: ArrayLike<number> | undefined;
      let worldOffset = 0;
      if (needsMat) {
        if (direct && finiteMatrix(instArr, offset)) {
          worldArg = instArr;
          worldOffset = offset;
        } else {
          mat4.multiply(this.instanceMatScratch, parentElems, instArr, offset, 0, 0);
          worldArg = this.instanceMatScratch;
        }
      }
      const rowMat =
        mirroredMatEntry !== undefined && parentMirrored !== isMirroredMatrix(instArr, offset)
          ? mirroredMatEntry
          : matEntry;
      this.syncTrackedRow(
        state,
        i,
        meshEntry,
        rowMat,
        0,
        layerMask,
        flags,
        rowMat.queue,
        0,
        worldArg,
        worldOffset,
      );
    }
  }

  private syncInstanceTransformsRange(
    mesh: InstancedMesh,
    rows: readonly TrackedRow[],
    count: number,
  ): void {
    const local = mesh.instanceMatrix.array;
    const parent = mesh.matrixWorld.elements;
    const direct = !matsDiffer16At(identityElements, 0, parent);
    for (let i = 0; i < count; i++) {
      const row = rows[i] as TrackedRow;
      const offset = i * 16;
      if (direct && finiteMatrix(local, offset)) {
        this.syncRowTransform(row, local, offset);
      } else {
        mat4.multiply(this.instanceMatScratch, parent, local, offset, 0, 0);
        this.syncRowTransform(row, this.instanceMatScratch);
      }
    }
  }

  private resetTransforms(live: number): void {
    if (this.transformCount > 0) this.lastTransformEpoch = this.frameEpoch;
    this.transformCount = 0;
    if (
      this.transformIds.length > 32 &&
      (this.transformIds.length > live * 4 || this.frameEpoch - this.lastTransformEpoch === 8)
    ) {
      this.transformIds = new Uint32Array(0);
      this.transformMatrices = new Float32Array(0);
    }
  }

  /** Gather FXK1 rows while each changed source matrix is already being copied. */
  private stageTransform(row: TrackedRow, source?: ArrayLike<number>, sourceOffset = 0): void {
    const index = this.transformCount++;
    if (index === this.transformIds.length) {
      const capacity = Math.max(32, index * 2);
      const ids = new Uint32Array(capacity);
      const matrices = new Float32Array(capacity * 16);
      ids.set(this.transformIds);
      matrices.set(this.transformMatrices);
      this.transformIds = ids;
      this.transformMatrices = matrices;
    }
    this.transformIds[index] = row.objectId;
    const src = source ?? row.world;
    const start = source === undefined ? row.offset : sourceOffset;
    for (let k = 0; k < 16; k++) {
      const value = src[start + k] as number;
      row.world[row.offset + k] = value;
      this.transformMatrices[index * 16 + k] = value;
    }
  }

  private syncRowTransform(row: TrackedRow, worldMat: ArrayLike<number>, start = 0): void {
    if (!matsDiffer16At(row.world, row.offset, worldMat, start)) return;
    this.stageTransform(row, worldMat, start);
    if ((row.objFlags & OBJ_FLAG_CAST_SHADOW) !== 0) this.shadowCastersRevision++;
  }

  private syncTrackedRow(
    state: TrackedMeshState,
    rowIdx: number,
    mesh: DirectMeshEntry,
    mat: DirectMaterialEntry,
    submeshStart: number,
    layerMask: number,
    flags: number,
    queue: number,
    skinSlot: number,
    world: ArrayLike<number> | undefined,
    worldOffset = 0,
    bindSlabObj?: Object3D,
  ): void {
    state.velocityMeshRec = mesh.record;
    if (mat.stencilWrite) this.frameStencilRef = mat.stencilRef;
    if ((flags & OBJ_FLAG_TRANSPARENT) !== 0) this.markTransparentState(state);
    const isTransmission =
      mat.transmission > 0 || (mat.steadySpecialMask & MAT_STEADY_TRANSMISSION) !== 0;
    const useSlab = bindSlabObj !== undefined && this.activeStaticCapture === undefined;
    let row = state.rows[rowIdx];
    const effectiveQueue = resolveEffectiveRowQueue(row, flags, queue);
    if (
      row !== undefined &&
      rowMetadataMatches(
        row,
        mesh.record.meshId,
        submeshStart,
        mat.materialId,
        layerMask,
        flags,
        effectiveQueue,
        skinSlot,
      )
    ) {
      row.isTransmission = isTransmission;
      if (useSlab) {
        this.bindDynamicRowTransformSlab(row, bindSlabObj);
      } else {
        if (row.slabSlot !== undefined) this.detachRowFromDynamicSlab(row);
        if (world !== undefined) this.syncRowTransform(row, world, worldOffset);
      }
      return;
    }
    if (skinSlot !== (row?.skinSlot ?? 0)) this.publishParams(state);
    if (((flags | (row?.objFlags ?? 0)) & OBJ_FLAG_CAST_SHADOW) !== 0) this.shadowCastersRevision++;
    const isNewRow = row === undefined;
    if (row === undefined) {
      const baseRow: TrackedRow = {
        world: this.matrices.empty,
        offset: 0,
        slot: -1,
        objectId: this.sceneSource.allocateObjectId(),
        meshId: mesh.record.meshId,
        materialId: mat.materialId,
        submeshStart,
        layerMask,
        objFlags: flags,
        queue,
        skinSlot,
        isTransmission,
        entityOrder: (state.threeId + rowIdx) & 0xffff,
        localBoundsMin: mesh.record.boundsMin,
        localBoundsMax: mesh.record.boundsMax,
      };
      row = useSlab
        ? baseRow
        : (this.matrices.add(
            baseRow as unknown as KernelSceneMatrixSlot<Float64Array>,
          ) as unknown as TrackedRow);
      state.rows[rowIdx] = row;
    } else {
      const keepInstancedBounds =
        state.instancedBatchCount !== undefined && row.meshId === mesh.record.meshId;
      row.meshId = mesh.record.meshId;
      row.materialId = mat.materialId;
      row.submeshStart = submeshStart;
      row.layerMask = layerMask;
      row.objFlags = flags;
      row.queue = queue;
      row.skinSlot = skinSlot;
      row.isTransmission = isTransmission;
      if (!keepInstancedBounds) {
        row.localBoundsMin = mesh.record.boundsMin;
        row.localBoundsMax = mesh.record.boundsMax;
      }
    }
    this.upserts.push(row);
    this.stageSlabOrStaticRow(row, useSlab ? bindSlabObj : undefined, isNewRow, world, worldOffset);
  }

  private stageSlabOrStaticRow(
    row: TrackedRow,
    slabOwner: Object3D | undefined,
    isNewRow: boolean,
    world: ArrayLike<number> | undefined,
    worldOffset: number,
  ): void {
    if (slabOwner !== undefined) {
      this.bindDynamicRowTransformSlab(row, slabOwner);
      return;
    }
    if (row.slabSlot !== undefined) this.detachRowFromDynamicSlab(row);
    if (isNewRow || world !== undefined) this.stageTransform(row, world, worldOffset);
  }

  private acquireFallbackMatrix(): Float32Array {
    const idx = this.fallbackMatCursor++;
    let mat = this.fallbackMatPool[idx];
    if (mat === undefined) {
      mat = new Float32Array(16);
      this.fallbackMatPool.push(mat);
    }
    return mat;
  }

  private pushFallbackDraw(
    meshEntry: DirectMeshEntry,
    submeshIndex: number,
    matEntry: DirectMaterialEntry,
    worldElems: ArrayLike<number>,
    layerMask: number,
    entityOrder: number,
    instanceMatrices?: ArrayLike<number>,
    instanceOffset = 0,
    skinned = false,
    skinJoints?: Float32Array,
    primitiveTopology?: KernelPrimitiveTopology,
    tint?: readonly [number, number, number, number],
  ): void {
    const sub = meshEntry.record.submeshes[submeshIndex] ?? meshEntry.record.submeshes[0];
    if (sub === undefined) return;
    const matCopy = this.acquireFallbackMatrix();
    if (instanceMatrices)
      mat4.multiply(matCopy, worldElems, instanceMatrices, instanceOffset, 0, 0);
    else copyMat16At(matCopy, 0, worldElems);
    this.fallbackDraws.push({
      layerMask,
      entityOrder: entityOrder & 0xffff,
      meshId: meshEntry.record.meshId,
      indexCount: sub.indexCount,
      vertexCount: sub.vertexCount,
      isUint32Index: meshEntry.record.isUint32Index,
      firstIndex: sub.firstIndex,
      baseVertex: sub.baseVertex,
      firstVertex: sub.firstVertex,
      transparent: matEntry.transparent,
      additive: matEntry.additive,
      masked: matEntry.masked,
      alphaCutoff: matEntry.alphaCutoff,
      doubleSided: matEntry.doubleSided,
      cullMode: matEntry.cullMode,
      depthWrite: matEntry.depthWrite,
      ...(matEntry.depthBias === undefined ? {} : { depthBias: matEntry.depthBias }),
      ...(matEntry.depthBiasSlopeScale === undefined
        ? {}
        : { depthBiasSlopeScale: matEntry.depthBiasSlopeScale }),
      ...(matEntry.depthBiasClamp === undefined ? {} : { depthBiasClamp: matEntry.depthBiasClamp }),
      ...(matEntry.mirroredFrontFace ? { mirroredFrontFace: true } : {}),
      unlit: matEntry.unlit,
      fog: matEntry.fog,
      toneMapped: matEntry.toneMapped,
      vertexColors: matEntry.vertexColors,
      flipYBaseColor: this.assets.shouldFlipYExternalBaseColor(matEntry.textures.mapTex),
      ...(primitiveTopology === undefined ? {} : { primitiveTopology }),
      baseColor: matEntry.baseColor,
      ...(tint === undefined ? {} : { tint }),
      emissive: matEntry.emissive,
      roughness: matEntry.roughness,
      metallic: matEntry.metallic,
      normalScale: matEntry.normalScale,
      normalScaleY: matEntry.normalScaleY,
      occlusionStrength: matEntry.occlusionStrength,
      envMapIntensity: matEntry.envMapIntensity,
      uvTransform: matEntry.uvTransform,
      worldMatrix: matCopy,
      baseColorTexId: matEntry.textures.mapTex?.textureId,
      normalTexId: matEntry.textures.normTex?.textureId,
      metallicRoughnessTexId: matEntry.textures.mrTex?.textureId,
      emissiveTexId: matEntry.textures.emTex?.textureId,
      occlusionTexId: matEntry.textures.aoTex?.textureId,
      ...(matEntry.samplerId === undefined ? {} : { samplerId: matEntry.samplerId }),
      ...(skinned ? { skinned: true } : {}),
      ...(skinJoints !== undefined ? { skinJoints } : {}),
    });
  }

  /**
   * Releases all retained scene-graph references and despawns tracked GPU scene rows so
   * scene switches (e.g. `locLeave -> trimPoolTextures -> GC`) do not keep the previous
   * scene's `Object3D` / `Mesh` / `BufferGeometry` / `Material` / `Texture` tree pinned
   * in JS heap or Rust `RetainedRenderScene` while the next scene loads.
   * Safe if called mid-session: the next `syncScene()` transparently re-upserts live objects.
   */
  clearRetainedScene(): void {
    this.upserts.length = 0;
    this.removed.length = 0;
    this.params.length = 0;
    this.instancedBatches.length = 0;
    this.fallbackDraws.length = 0;
    this.fallbackMatCursor = 0;
    this.resetTransforms(0);
    this.hasTransparent = false;
    this.hasUnfoggedOpaque = false;
    this.hasCustomBlend = false;
    this.hasAlphaReducingBlend = false;
    this.skinnedObjectCount = 0;
    this.nextSkinSlotOffset = 0;

    for (let i = this.liveStates.length - 1; i >= 0; i--) {
      this.removeTrackedStateAt(i, this.liveStates[i] as TrackedMeshState);
    }
    this.stateById.length = 0;
    this.overflowStates.clear();
    this.liveStates.length = 0;
    this.liveObjectCount = 0;
    this.liveTriangleCount = 0;
    this.live4BglCount = 0;

    if (this.removed.length > 0) {
      if (this.renderer.supportsScene4Bgl) {
        this.commitDeltaIfNeeded([], false);
      } else {
        this.sceneSource.updateSyncMeta({
          hasTransparent: false,
          skinnedObjectCount: 0,
          fallbackDraws: this.fallbackDraws,
        });
      }
      this.removed.length = 0;
    }

    this.transformCache.dispose();
    this.matrices.clear();
    this.dynamicTransformSlab.clear();
    this.slabDirtyTransforms = 0;
    this.retainedSceneRoot = undefined;
    this.lastReflectorScene = undefined;
    this.activeReflectors.clear();
    resetCollectedThreeLights(this.collectedLights);
    this.pendingShadowLights.length = 0;
    this.deferredSkinnedMeshes.length = 0;
    this.deferredSkinnedSkipCmp.length = 0;
    this.deferredSkinnedWorldVer.length = 0;
    this.frameUpdatedSkeletons.clear();
    this.frameSkinSlots.clear();
    this.transparentSort.clear();
    this.activeCameraMatrixWorld = undefined;
    this.activeCameraProjMatrix = undefined;
    this.activeOverrideMaterial = null;
  }

  private buildVelocityCandidate(st: TrackedMeshState): DirectVelocityCandidate | undefined {
    const row = st.rows.find((r) => (r.objFlags & OBJ_FLAG_TRANSPARENT) === 0);
    const rec = st.velocityMeshRec ?? st.lastMeshEntry?.record;
    if (row === undefined || rec === undefined) return undefined;
    const instCount = st.instancedBatchCount ?? 0;
    const boneCount =
      row.skinSlot > 0 ? ((st.sourceObject as SkinnedMesh).skeleton?.bones.length ?? 0) : 0;
    const skinOff = (row.skinSlot - 1) * 16;
    return {
      threeId: st.threeId,
      meshId: rec.meshId,
      vertexCount: rec.vertexCount,
      indexCount: rec.indexCount,
      isUint32: rec.isUint32Index,
      layerMask: row.layerMask,
      worldElements:
        boneCount > 0 && st.lastParamZ !== undefined && st.lastParamZ <= 0
          ? identityElements
          : instCount > 0 || row.slabSlot !== undefined
            ? st.sourceObject.matrixWorld.elements
            : row.world.subarray(row.offset, row.offset + 16),
      ...(st.lastSyncedWorldVer !== undefined ? { worldVersion: st.lastSyncedWorldVer } : {}),
      ...(instCount > 0
        ? {
            instanceMatrices: (st.sourceObject as InstancedMesh).instanceMatrix.array,
            instanceMatrixVersion: (st.sourceObject as InstancedMesh).instanceMatrix.version,
            instanceCount: instCount,
          }
        : {}),
      ...(boneCount > 0
        ? {
            skinJoints: this.frameSkinJoints.subarray(skinOff, skinOff + boneCount * 16),
            jointCount: boneCount,
          }
        : {}),
    };
  }

  collectVelocityCandidates(out: DirectVelocityCandidate[]): void {
    const epoch = this.frameEpoch;
    for (let i = 0; i < this.liveStates.length; i++) {
      const st = this.liveStates[i];
      if (st === undefined || st.rows.length === 0) continue;
      const aliveEpoch = st.staticGroup !== undefined ? st.staticGroup.lastEpoch : st.lastEpoch;
      if (aliveEpoch !== epoch) continue;
      if (st.staticGroup !== undefined && !st.staticGroup.lastVisible) continue;
      const cand = this.buildVelocityCandidate(st);
      if (cand !== undefined) out.push(cand);
    }
  }

  dispose(): void {
    this.staticGroups = new WeakMap<Object3D, StaticGroupState>();
    this.activeStaticCapture = undefined;
    this.staticAuditProgress.cursor = 0;
    this.staticAuditProgress.seen = 0;
    this.staticAuditProgress.checked = 0;
    this.transformCache.dispose();
    this.params.length = 0;
    this.instancedBatches.length = 0;
    if (this.ownsSceneSource) {
      this.sceneSource.dispose();
    }
    for (let i = 0; i < this.liveStates.length; i++) {
      const st = this.liveStates[i];
      if (st === undefined) continue;
      for (let r = 0; r < st.rows.length; r++) {
        const row = st.rows[r];
        if (row?.slabSlot !== undefined) {
          this.dynamicTransformSlab.free(row.slabSlot, row.slabOwner?.matrixWorld);
          row.slabSlot = undefined;
          row.slabOwner = undefined;
        }
      }
    }
    this.dynamicTransformSlab.clear();
    this.slabDirtyTransforms = 0;
    this.stateById.length = 0;
    this.overflowStates.clear();
    this.liveStates.length = 0;
    this.deferredSkinnedMeshes.length = 0;
    this.deferredSkinnedSkipCmp.length = 0;
    this.deferredSkinnedWorldVer.length = 0;
    this.frameUpdatedSkeletons.clear();
    this.frameSkinSlots.clear();
    this.retainedSceneRoot = undefined;
    this.lastReflectorScene = undefined;
    this.activeReflectors.clear();
    resetCollectedThreeLights(this.collectedLights);
    this.pendingShadowLights.length = 0;
    this.matrices.clear();
    this.resetTransforms(0);
    this.upserts.length = 0;
    this.removed.length = 0;
    this.fallbackDraws.length = 0;
    this.fallbackMatPool.length = 0;
    this.fallbackMatCursor = 0;
    this.transparentSort.clear();
    this.batchedColorScratch = new Float32Array(0);
    this.activeCameraMatrixWorld = undefined;
    this.activeCameraProjMatrix = undefined;
    this.activeOverrideMaterial = null;
  }
}
