// Direct O(dirty) Three.js scene walker writing binary FXK1 SceneDelta straight into RenderKernel.
// Zero ECS World, zero intermediate entity mirror, automatic GPU instancing for THREE.InstancedMesh,
// GPU skinning for THREE.SkinnedMesh, and WebGL2 uniform fallback support.

import { mat4 } from '@forgeax/engine-math';
import {
  type KernelError,
  type KernelPrimitiveTopology,
  KernelSceneMatrixPages,
  type KernelSceneMatrixSlot,
  KernelScenePublication,
  type KernelStandardLightInput,
  type KernelStandardSceneRenderer,
  type KernelUniformFallbackDraw,
  type MaterialId,
  type MeshId,
  OBJ_FLAG_CAST_SHADOW,
  OBJ_FLAG_FRUSTUM_CULLED,
  OBJ_FLAG_MASKED,
  OBJ_FLAG_RECEIVE_SHADOW,
  OBJ_FLAG_TRANSPARENT,
  OBJ_FLAG_VISIBLE,
  ok,
  type RenderKernelExecutionTarget,
  type RenderObjectId,
  type Result,
  SCENE_DELTA_HEADER_BYTES,
  type SceneInstanceParams,
  type UpsertObjectInput,
} from '@forgeax/engine-render-kernel';
import {
  AdditiveBlending,
  type BufferGeometry,
  CustomBlending,
  type InstancedMesh,
  type Material,
  Matrix4,
  type Mesh,
  MeshDepthMaterial,
  MeshNormalMaterial,
  MultiplyBlending,
  type Object3D,
  Scene,
  type SkinnedMesh,
  type Sprite,
  SubtractiveBlending,
} from 'three/src/Three.Core.js';
import { isShaderMaterial } from '../glsl-material';
import { hasDirectCompileHook } from '../glsl-stock';
import type {
  DirectCustomAttrMeshEntry,
  DirectMaterialEntry,
  DirectMeshEntry,
  DirectPointsMeshEntry,
  ThreeDirectAssetCache,
} from './direct-asset-cache';
import {
  type CollectedThreeLights,
  classifyThreeLight,
  createCollectedThreeLights,
  extractDirectLighting,
  resetCollectedThreeLights,
} from './direct-camera-env';
import { hasCustomVertexAttributes } from './direct-points-sprite';
import { DirectTransformCache } from './direct-transform-cache';

function isGlslMaterial(material: Material): boolean {
  return isShaderMaterial(material) || hasDirectCompileHook(material);
}

interface FastObject3D extends Object3D {
  isMesh?: boolean;
  isInstancedMesh?: boolean;
  isSkinnedMesh?: boolean;
  isPoints?: boolean;
  isLine?: boolean;
  isLineSegments?: boolean;
  isLineLoop?: boolean;
  isSprite?: boolean;
  isLight?: boolean;
  isClippingGroup?: boolean;
  enabled?: boolean;
  clippingPlanes?: readonly {
    readonly normal: { readonly x: number; readonly y: number; readonly z: number };
    readonly constant: number;
  }[];
  geometry?: BufferGeometry;
  material?: Material | Material[];
}

export interface DirectGlslDrawCandidate {
  readonly mesh: Object3D;
  readonly geometry: BufferGeometry;
  readonly material: Material;
  readonly meshEntry: DirectMeshEntry;
  readonly submeshIndex: number;
  readonly worldMatrix: ArrayLike<number>;
  readonly transparent: boolean;
  readonly pointsMesh?: DirectPointsMeshEntry | undefined;
  readonly customLayout?: DirectCustomAttrMeshEntry | undefined;
  readonly instancedMesh?: InstancedMesh | undefined;
  readonly castCustomShadow?: boolean | undefined;
}

const MAX_DENSE_OBJECT_ID = 262_144;
const HIBERNATE_GRACE_FRAMES = 16;
const MAX_HIBERNATED_ROWS = 2048;

interface TrackedRow extends KernelSceneMatrixSlot<Float64Array> {
  meshId: MeshId;
  submeshStart: number;
  materialId: MaterialId;
  layerMask: number;
  objFlags: number;
  queue: number;
  skinSlot: number;
  readonly entityOrder: number;
  localBoundsMin: readonly [number, number, number];
  localBoundsMax: readonly [number, number, number];
}

interface TrackedMeshState {
  readonly threeId: number;
  lastEpoch: number;
  hiddenFrames: number;
  rows: TrackedRow[];
  params?: SceneInstanceParams;
  instances?: {
    readonly parentMatrix: Float64Array;
    matrix: InstancedMesh['instanceMatrix'];
    color: InstancedMesh['instanceColor'];
    matrixVersion: number;
    colorVersion: number;
  };
  lastGeometry: BufferGeometry | undefined;
  lastMeshEntry: DirectMeshEntry | undefined;
  lastMaterial: unknown;
  lastMatEntry: DirectMaterialEntry | undefined;
}

export interface DirectSceneSyncOutput {
  readonly hasTransparent: boolean;
  readonly skinnedObjectCount: number;
  readonly shadowCastersRevision: number;
  readonly skipScene4BglDraw: boolean;
  readonly overrideMode?: 'normal' | 'depth' | undefined;
  readonly clippingPlane?: readonly [number, number, number, number] | undefined;
  readonly customGlslDraws: readonly DirectGlslDrawCandidate[];
  readonly lights: readonly KernelStandardLightInput[];
  readonly skylight: ReturnType<typeof extractDirectLighting>['skylight'];
  readonly fallbackDraws: readonly KernelUniformFallbackDraw[];
  readonly stats: {
    readonly objectCount: number;
    readonly triangleCount: number;
    readonly upserts: number;
    readonly dirtyTransforms: number;
    readonly removed: number;
    readonly sceneRevision: number;
  };
}

function matsDiffer16At(buf: Float64Array, off: number, b: ArrayLike<number>, start = 0): boolean {
  return (
    buf[off + 12] !== b[start + 12] ||
    buf[off + 13] !== b[start + 13] ||
    buf[off + 14] !== b[start + 14] ||
    buf[off] !== b[start] ||
    buf[off + 5] !== b[start + 5] ||
    buf[off + 10] !== b[start + 10] ||
    buf[off + 1] !== b[start + 1] ||
    buf[off + 2] !== b[start + 2] ||
    buf[off + 3] !== b[start + 3] ||
    buf[off + 4] !== b[start + 4] ||
    buf[off + 6] !== b[start + 6] ||
    buf[off + 7] !== b[start + 7] ||
    buf[off + 8] !== b[start + 8] ||
    buf[off + 9] !== b[start + 9] ||
    buf[off + 11] !== b[start + 11] ||
    buf[off + 15] !== b[start + 15]
  );
}

// Non-finite inputs retain the IEEE behavior of a full matrix product.
function finiteMatrix(values: ArrayLike<number>, offset: number): boolean {
  let sum = 0;
  for (let k = 0; k < 16; k++) sum += values[offset + k] as number;
  return Number.isFinite(sum);
}

function copyMat16At(buf: Float64Array | Float32Array, off: number, src: ArrayLike<number>): void {
  buf[off] = src[0] as number;
  buf[off + 1] = src[1] as number;
  buf[off + 2] = src[2] as number;
  buf[off + 3] = src[3] as number;
  buf[off + 4] = src[4] as number;
  buf[off + 5] = src[5] as number;
  buf[off + 6] = src[6] as number;
  buf[off + 7] = src[7] as number;
  buf[off + 8] = src[8] as number;
  buf[off + 9] = src[9] as number;
  buf[off + 10] = src[10] as number;
  buf[off + 11] = src[11] as number;
  buf[off + 12] = src[12] as number;
  buf[off + 13] = src[13] as number;
  buf[off + 14] = src[14] as number;
  buf[off + 15] = src[15] as number;
}

function rowMetadataMatches(
  row: TrackedRow,
  meshId: MeshId,
  submeshIndex: number,
  materialId: MaterialId,
  layerMask: number,
  flags: number,
  queue: number,
  skinSlot: number,
): boolean {
  return (
    row.meshId === meshId &&
    row.submeshStart === submeshIndex &&
    row.materialId === materialId &&
    row.layerMask === layerMask &&
    row.objFlags === flags &&
    row.queue === queue &&
    row.skinSlot === skinSlot
  );
}

const identityElements = new Float64Array(new Matrix4().elements);

const INSTANCE_MATRICES = 1;
const INSTANCE_COLORS = 2;

function syncInstanceAttributes(
  state: TrackedMeshState,
  mesh: InstancedMesh,
  newRows: boolean,
): number {
  const parentElems = mesh.matrixWorld.elements;
  state.instances ??= {
    parentMatrix: new Float64Array(16),
    matrix: mesh.instanceMatrix,
    color: mesh.instanceColor,
    matrixVersion: -1,
    colorVersion: -1,
  };
  const instances = state.instances;
  const parentChanged = matsDiffer16At(instances.parentMatrix, 0, parentElems);
  const matricesDirty =
    newRows ||
    parentChanged ||
    instances.matrix !== mesh.instanceMatrix ||
    instances.matrixVersion !== mesh.instanceMatrix.version;
  const colorsDirty =
    (instances.color !== null || mesh.instanceColor !== null) &&
    (newRows ||
      instances.color !== mesh.instanceColor ||
      instances.colorVersion !== (mesh.instanceColor?.version ?? -1));
  if (parentChanged) copyMat16At(instances.parentMatrix, 0, parentElems);
  instances.matrix = mesh.instanceMatrix;
  instances.matrixVersion = mesh.instanceMatrix.version;
  instances.color = mesh.instanceColor;
  instances.colorVersion = mesh.instanceColor?.version ?? -1;
  return (matricesDirty ? INSTANCE_MATRICES : 0) | (colorsDirty ? INSTANCE_COLORS : 0);
}

function computeMeshFlags(obj: Object3D, mat: DirectMaterialEntry): number {
  return (
    OBJ_FLAG_VISIBLE |
    (obj.castShadow ? OBJ_FLAG_CAST_SHADOW : 0) |
    (obj.receiveShadow ? OBJ_FLAG_RECEIVE_SHADOW : 0) |
    (obj.frustumCulled ? OBJ_FLAG_FRUSTUM_CULLED : 0) |
    (mat.transparent ? OBJ_FLAG_TRANSPARENT : 0) |
    (mat.masked ? OBJ_FLAG_MASKED : 0)
  );
}

function buildSpriteBillboardMatrix(
  spriteWorld: ArrayLike<number>,
  cameraWorld: ArrayLike<number> | undefined,
  rotation: number,
  centerX: number,
  centerY: number,
  out: Float64Array,
): void {
  const sx = Math.hypot(
    spriteWorld[0] as number,
    spriteWorld[1] as number,
    spriteWorld[2] as number,
  );
  const sy = Math.hypot(
    spriteWorld[4] as number,
    spriteWorld[5] as number,
    spriteWorld[6] as number,
  );
  const rx0 = cameraWorld !== undefined ? (cameraWorld[0] as number) : 1;
  const rx1 = cameraWorld !== undefined ? (cameraWorld[1] as number) : 0;
  const rx2 = cameraWorld !== undefined ? (cameraWorld[2] as number) : 0;
  const rLen = Math.hypot(rx0, rx1, rx2) || 1;
  const ux0 = cameraWorld !== undefined ? (cameraWorld[4] as number) : 0;
  const ux1 = cameraWorld !== undefined ? (cameraWorld[5] as number) : 1;
  const ux2 = cameraWorld !== undefined ? (cameraWorld[6] as number) : 0;
  const uLen = Math.hypot(ux0, ux1, ux2) || 1;
  const fx0 = cameraWorld !== undefined ? (cameraWorld[8] as number) : 0;
  const fx1 = cameraWorld !== undefined ? (cameraWorld[9] as number) : 0;
  const fx2 = cameraWorld !== undefined ? (cameraWorld[10] as number) : 1;
  const fLen = Math.hypot(fx0, fx1, fx2) || 1;

  const rnx = rx0 / rLen;
  const rny = rx1 / rLen;
  const rnz = rx2 / rLen;
  const unx = ux0 / uLen;
  const uny = ux1 / uLen;
  const unz = ux2 / uLen;
  const cos = rotation === 0 ? 1 : Math.cos(rotation);
  const sin = rotation === 0 ? 0 : Math.sin(rotation);

  const ax = (rnx * cos + unx * sin) * sx;
  const ay = (rny * cos + uny * sin) * sx;
  const az = (rnz * cos + unz * sin) * sx;
  const bx = (-rnx * sin + unx * cos) * sy;
  const by = (-rny * sin + uny * cos) * sy;
  const bz = (-rnz * sin + unz * cos) * sy;
  const ox = (0.5 - centerX) * ax + (0.5 - centerY) * bx;
  const oy = (0.5 - centerX) * ay + (0.5 - centerY) * by;
  const oz = (0.5 - centerX) * az + (0.5 - centerY) * bz;

  out[0] = ax;
  out[1] = ay;
  out[2] = az;
  out[3] = 0;
  out[4] = bx;
  out[5] = by;
  out[6] = bz;
  out[7] = 0;
  out[8] = fx0 / fLen;
  out[9] = fx1 / fLen;
  out[10] = fx2 / fLen;
  out[11] = 0;
  out[12] = (spriteWorld[12] as number) + ox;
  out[13] = (spriteWorld[13] as number) + oy;
  out[14] = (spriteWorld[14] as number) + oz;
  out[15] = 1;
}

const tempBindMat = new Matrix4();

export class ThreeDirectSceneSink {
  private readonly kernel: RenderKernelExecutionTarget;
  private readonly renderer: KernelStandardSceneRenderer;
  private readonly assets: ThreeDirectAssetCache;
  private readonly transformCache = new DirectTransformCache();
  private readonly stateById: (TrackedMeshState | undefined)[] = [];
  private readonly overflowStates = new Map<number, TrackedMeshState>();
  private readonly liveStates: TrackedMeshState[] = [];
  private readonly deferredSkinnedMeshes: Mesh[] = [];
  private readonly customGlslDraws: DirectGlslDrawCandidate[] = [];
  private readonly collectedLights: CollectedThreeLights = createCollectedThreeLights();

  private readonly matrices = new KernelSceneMatrixPages<Float64Array>(Float64Array);
  private readonly upserts: UpsertObjectInput[] = [];
  private readonly removed: RenderObjectId[] = [];
  private readonly fallbackDraws: KernelUniformFallbackDraw[] = [];
  private transformCount = 0;
  private lastTransformEpoch = 0;
  private transformIds = new Uint32Array(0);
  private transformMatrices = new Float32Array(0);
  private readonly params: SceneInstanceParams[] = [];
  private readonly instanceMatScratch = new Float64Array(16);
  private readonly spriteMatScratch = new Float64Array(16);
  private frameSkinJoints = new Float32Array(256 * 16);

  private nextObjectId = 1;
  private frameEpoch = 0;
  private readonly publication = new KernelScenePublication();
  private shadowCastersRevision = 0;
  private frameCustomShadowHash = 0;
  private prevCustomShadowHash = 0;
  private activeCameraMatrixWorld: ArrayLike<number> | undefined;
  private activeCameraLayerMask = 0xffff_ffff;
  private activeShadowAutoUpdate = true;
  private activeOverrideMaterial: Material | null = null;
  private activeOverrideMode: 'normal' | 'depth' | undefined;
  private activeClippingPlane: readonly [number, number, number, number] | undefined;
  private hasTransparent = false;
  private skinnedObjectCount = 0;
  private nextSkinSlotOffset = 0;
  private liveObjectCount = 0;
  private liveTriangleCount = 0;
  private live4BglCount = 0;
  private retainedSceneRoot: Object3D | undefined;

  constructor(
    kernel: RenderKernelExecutionTarget,
    renderer: KernelStandardSceneRenderer,
    assets: ThreeDirectAssetCache,
  ) {
    this.kernel = kernel;
    this.renderer = renderer;
    this.assets = assets;
  }

  private freeRow(row: TrackedRow): void {
    if ((row.objFlags & OBJ_FLAG_CAST_SHADOW) !== 0) {
      this.shadowCastersRevision += 1;
    }
    this.removed.push(row.objectId);
    this.matrices.remove(row);
  }

  private publishParams(state: TrackedMeshState, colors?: ArrayLike<number>): void {
    state.params ??= { rows: state.rows, colors };
    state.params.colors = colors;
    if (this.params[this.params.length - 1] !== state.params) this.params.push(state.params);
  }

  private shouldSkipNonCameraLayer(obj: Object3D): boolean {
    if ((obj.layers.mask & this.activeCameraLayerMask) !== 0) return false;
    if (this.activeOverrideMaterial === null && this.activeShadowAutoUpdate) return false;
    const id = obj.id;
    const state =
      id >= 0 && id < MAX_DENSE_OBJECT_ID ? this.stateById[id] : this.overflowStates.get(id);
    if (state !== undefined) {
      state.lastEpoch = this.frameEpoch;
    }
    return true;
  }

  private configureSceneOverride(scene: Object3D): 'normal' | 'depth' | undefined {
    const rawOverride = scene instanceof Scene ? scene.overrideMaterial : null;
    const overrideMode: 'normal' | 'depth' | undefined =
      rawOverride instanceof MeshNormalMaterial
        ? 'normal'
        : rawOverride instanceof MeshDepthMaterial
          ? 'depth'
          : undefined;
    this.activeOverrideMode = overrideMode;
    this.activeOverrideMaterial = overrideMode === undefined ? rawOverride : null;
    return overrideMode;
  }

  private resetSyncScratch(options: {
    readonly shadowMapAutoUpdate?: boolean | undefined;
    readonly cameraMatrixWorld?: ArrayLike<number> | undefined;
    readonly cameraLayerMask?: number | undefined;
  }): void {
    this.frameEpoch += 1;
    this.assets.beginFrameEpoch();
    this.upserts.length = 0;
    this.removed.length = 0;
    this.fallbackDraws.length = 0;
    this.deferredSkinnedMeshes.length = 0;
    this.customGlslDraws.length = 0;
    this.resetTransforms(this.liveObjectCount);
    this.params.length = 0;
    this.hasTransparent = false;
    this.skinnedObjectCount = 0;
    this.nextSkinSlotOffset = 0;
    this.liveObjectCount = 0;
    this.liveTriangleCount = 0;
    this.live4BglCount = 0;
    this.frameCustomShadowHash = 2166136261;
    this.activeCameraMatrixWorld = options.cameraMatrixWorld;
    this.activeCameraLayerMask = options.cameraLayerMask ?? 0xffff_ffff;
    this.activeShadowAutoUpdate = options.shadowMapAutoUpdate !== false;
    this.activeClippingPlane = undefined;
  }

  syncScene(
    scene: Object3D,
    options: {
      readonly shadowMapEnabled: boolean;
      readonly shadowMapAutoUpdate?: boolean | undefined;
      readonly updateMatrices: boolean;
      readonly cameraMatrixWorld?: ArrayLike<number> | undefined;
      readonly cameraLayerMask?: number | undefined;
    },
  ): Result<DirectSceneSyncOutput, KernelError> {
    const retry = this.publication.retry(this.kernel);
    if (retry && !retry.ok) return retry;
    const fuseMatrices =
      options.updateMatrices && (scene as FastObject3D).matrixWorldAutoUpdate !== false;

    this.resetSyncScratch(options);
    const overrideMode = this.configureSceneOverride(scene);

    resetCollectedThreeLights(this.collectedLights);

    const supports4Bgl = this.renderer.supportsScene4Bgl;
    if (fuseMatrices) {
      this.walkObjectFused(scene, null, 0, supports4Bgl, this.assets.currentEpoch);
    } else {
      this.walkObject(scene, supports4Bgl, this.assets.currentEpoch);
    }

    // Sync deferred SkinnedMeshes AFTER the full scene walk so all sibling/descendant
    // bone world matrices are guaranteed up-to-date before skeleton.update().
    for (let i = 0; i < this.deferredSkinnedMeshes.length; i++) {
      this.syncMesh(this.deferredSkinnedMeshes[i] as Mesh, true);
    }

    // Auxiliary custom-GLSL-only scenes (such as EffectComposer's FullScreenQuad) produce
    // zero 4-BGL rows; skip despawning & committing so the main scene's retained GPU rows,
    // transform cache, and shadow cache survive intact across post-processing passes.
    const preserveRetainedScene =
      supports4Bgl &&
      this.live4BglCount === 0 &&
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
    );
    if (!preserveRetainedScene) {
      this.retainedSceneRoot = scene;
      this.despawnUnvisitedStates();
      if (this.activeShadowAutoUpdate && this.frameCustomShadowHash !== this.prevCustomShadowHash) {
        this.prevCustomShadowHash = this.frameCustomShadowHash;
        this.shadowCastersRevision += 1;
      }
      if (supports4Bgl) {
        const commitErr = this.commitDeltaIfNeeded(lighting.lights);
        if (commitErr !== undefined) return commitErr;
      }
    }

    return ok({
      hasTransparent: this.hasTransparent,
      skinnedObjectCount: this.skinnedObjectCount,
      shadowCastersRevision: this.shadowCastersRevision,
      skipScene4BglDraw: preserveRetainedScene,
      ...(overrideMode === undefined ? {} : { overrideMode }),
      ...(this.activeClippingPlane === undefined
        ? {}
        : { clippingPlane: this.activeClippingPlane }),
      customGlslDraws: this.customGlslDraws,
      lights: lighting.lights,
      skylight: lighting.skylight,
      fallbackDraws: this.fallbackDraws,
      stats: {
        objectCount: this.liveObjectCount,
        triangleCount: this.liveTriangleCount,
        upserts: this.upserts.length,
        dirtyTransforms: this.transformCount,
        removed: this.removed.length,
        sceneRevision: this.publication.revision,
      },
    });
  }

  private commitDeltaIfNeeded(
    lights: readonly KernelStandardLightInput[],
  ): Result<DirectSceneSyncOutput, KernelError> | undefined {
    if (!this.kernel.beginSceneDelta || !this.kernel.commitSceneDelta) return undefined;
    const writer = this.kernel.beginSceneDelta();
    this.publication.begin(writer);
    if (this.removed.length > 0) writer.removeObjects(this.removed);
    if (this.upserts.length > 0) writer.upsertObjects(this.upserts);
    writer.setTransforms(this.transformIds, this.transformMatrices, this.transformCount);
    writer.setInstanceParams(this.params);
    if (this.nextSkinSlotOffset > 0) {
      writer.setSkinJoints(0, this.frameSkinJoints, this.nextSkinSlotOffset);
    }
    this.publication.lights(writer, lights);
    if (writer.byteLength === SCENE_DELTA_HEADER_BYTES) return undefined;
    const commit = this.kernel.commitSceneDelta(writer);
    if (!commit.ok) {
      this.publication.reject(writer);
      return commit;
    }
    this.publication.accept(writer);
    return undefined;
  }

  private hideTrackedStateRows(state: TrackedMeshState): void {
    const rows = state.rows;
    for (let r = 0; r < rows.length; r++) {
      const row = rows[r] as TrackedRow;
      if (row.objFlags === 0 && row.layerMask === 0) continue;
      if ((row.objFlags & OBJ_FLAG_CAST_SHADOW) !== 0 && this.activeShadowAutoUpdate) {
        this.shadowCastersRevision += 1;
      }
      row.objFlags = 0;
      row.layerMask = 0;
      this.upserts.push(row);
      this.stageTransform(row);
    }
  }

  private removeTrackedStateAt(index: number, state: TrackedMeshState): void {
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

  private despawnUnvisitedStates(): void {
    const live = this.liveStates;
    const epoch = this.frameEpoch;
    const isSecondaryPass = this.activeOverrideMaterial === null && !this.activeShadowAutoUpdate;
    let hibernatedRows = 0;
    let i = live.length;
    while (i > 0) {
      i -= 1;
      const state = live[i] as TrackedMeshState;
      if (state.lastEpoch === epoch) {
        state.hiddenFrames = 0;
        continue;
      }
      const rows = state.rows;
      const firstRow = rows[0];
      if (
        isSecondaryPass &&
        firstRow !== undefined &&
        (firstRow.layerMask & this.activeCameraLayerMask) === 0
      ) {
        continue;
      }
      if (
        state.instances !== undefined &&
        rows.length > 1 &&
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

  private dispatchSceneObject(
    obj: Object3D,
    rec: FastObject3D,
    supports4Bgl: boolean,
    assetEpoch: number,
    skipMatrixCompare: boolean,
  ): void {
    if (rec.isMesh === true) {
      if (rec.isInstancedMesh === true) {
        this.syncInstancedMesh(obj as InstancedMesh);
      } else if (rec.isSkinnedMesh === true) {
        this.deferredSkinnedMeshes.push(obj as Mesh);
      } else if (supports4Bgl && !Array.isArray((obj as Mesh).material)) {
        this.syncSingleMaterialMeshFast(obj as Mesh, assetEpoch, skipMatrixCompare);
      } else {
        this.syncMesh(obj as Mesh, false);
      }
      return;
    }
    if (rec.isLight === true) {
      classifyThreeLight(obj, this.collectedLights);
      return;
    }
    if (rec.isPoints === true) {
      this.syncPointsObject(rec);
      return;
    }
    if (rec.isLine === true) {
      if (rec.isLineSegments === true) {
        this.syncPrimitiveObject(rec, 'line-list', false);
      } else if (rec.isLineLoop === true) {
        this.syncPrimitiveObject(rec, 'line-list', true);
      } else {
        this.syncPrimitiveObject(rec, 'line-strip', false);
      }
      return;
    }
    if (rec.isSprite === true) {
      this.syncSprite(obj as Sprite);
      return;
    }
    if (
      this.activeClippingPlane === undefined &&
      rec.isClippingGroup === true &&
      rec.enabled !== false &&
      rec.clippingPlanes !== undefined &&
      rec.clippingPlanes.length > 0
    ) {
      const p = rec.clippingPlanes[0];
      if (p !== undefined) {
        this.activeClippingPlane = [p.normal.x, p.normal.y, p.normal.z, p.constant];
      }
    }
  }

  private walkObjectFused(
    obj: Object3D,
    parent: Object3D | null,
    parentWorldVer: number,
    supports4Bgl: boolean,
    assetEpoch: number,
  ): void {
    if (!obj.visible) return;
    const worldChanged = this.transformCache.syncNode(obj, parent, parentWorldVer, this.frameEpoch);
    const myWorldVer = this.transformCache.lastWorldVer;
    const skipMatrixCompare = !worldChanged && obj.matrixAutoUpdate;
    this.dispatchSceneObject(obj, obj as FastObject3D, supports4Bgl, assetEpoch, skipMatrixCompare);

    const children = obj.children;
    const childCount = children.length;
    for (let i = 0; i < childCount; i++) {
      this.walkObjectFused(children[i] as Object3D, obj, myWorldVer, supports4Bgl, assetEpoch);
    }
  }

  private walkObject(obj: Object3D, supports4Bgl: boolean, assetEpoch: number): void {
    if (!obj.visible) return;
    this.dispatchSceneObject(obj, obj as FastObject3D, supports4Bgl, assetEpoch, false);

    const children = obj.children;
    const childCount = children.length;
    for (let i = 0; i < childCount; i++) {
      this.walkObject(children[i] as Object3D, supports4Bgl, assetEpoch);
    }
  }

  private syncPointsObject(obj: FastObject3D): void {
    const rawMat =
      this.activeOverrideMaterial ?? (Array.isArray(obj.material) ? obj.material[0] : obj.material);
    if (this.activeOverrideMode === undefined && rawMat !== undefined && isGlslMaterial(rawMat)) {
      this.syncCustomPoints(obj, rawMat);
      return;
    }
    this.syncPrimitiveObject(obj, 'point-list', false);
  }

  private syncCustomPoints(obj: FastObject3D, threeMat: Material): void {
    const geometry = obj.geometry;
    if (geometry === undefined) return;
    const pointsMesh = this.assets.ensureCustomPointsMesh(geometry);
    if (pointsMesh === undefined || pointsMesh.pointCount <= 0) return;
    const transparent =
      threeMat.transparent === true ||
      threeMat.blending === AdditiveBlending ||
      threeMat.blending === MultiplyBlending ||
      threeMat.blending === SubtractiveBlending ||
      threeMat.blending === CustomBlending;
    if (transparent) this.hasTransparent = true;
    this.liveObjectCount += 1;
    this.customGlslDraws.push({
      mesh: obj,
      geometry,
      material: threeMat,
      meshEntry: pointsMesh.meshEntry,
      submeshIndex: 0,
      worldMatrix: obj.matrixWorld.elements,
      transparent,
      pointsMesh,
    });
  }

  private syncPrimitiveObject(
    obj: FastObject3D,
    topology: KernelPrimitiveTopology,
    closeLineLoop: boolean,
  ): void {
    const geometry = obj.geometry;
    const rawMat =
      this.activeOverrideMaterial ?? (Array.isArray(obj.material) ? obj.material[0] : obj.material);
    if (geometry === undefined || rawMat === undefined) return;
    if (geometry.drawRange.count <= 0) return;
    const meshEntry = this.assets.ensureMesh(geometry, false, false, topology, closeLineLoop);
    if (meshEntry === undefined) return;
    if (meshEntry.record.indexCount === 0 && meshEntry.record.vertexCount === 0) return;
    const matEntry = this.assets.ensureMaterial(rawMat, false, topology);
    if (matEntry === undefined) return;
    if (matEntry.transparent) this.hasTransparent = true;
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
      );
      return;
    }
    const state = this.getOrCreateState(obj);
    this.trimTrackedRows(state, 1);
    const layerMask = obj.layers.mask >>> 0;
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
    if (matEntry.transparent) this.hasTransparent = true;
    this.liveObjectCount += 1;
    this.live4BglCount += 1;

    const rot = (rawMat as { rotation?: number }).rotation ?? 0;
    buildSpriteBillboardMatrix(
      sprite.matrixWorld.elements,
      this.activeCameraMatrixWorld,
      rot,
      sprite.center?.x ?? 0.5,
      sprite.center?.y ?? 0.5,
      this.spriteMatScratch,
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
    const layerMask = sprite.layers.mask >>> 0;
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

  private getOrCreateState(obj: Object3D): TrackedMeshState {
    const threeId = obj.id;
    const useDense = threeId >= 0 && threeId < MAX_DENSE_OBJECT_ID;
    let state = useDense ? this.stateById[threeId] : this.overflowStates.get(threeId);
    if (state === undefined) {
      state = {
        threeId,
        lastEpoch: this.frameEpoch,
        hiddenFrames: 0,
        rows: [],
        lastGeometry: undefined,
        lastMeshEntry: undefined,
        lastMaterial: undefined,
        lastMatEntry: undefined,
      };
      if (useDense) {
        this.stateById[threeId] = state;
      } else {
        this.overflowStates.set(threeId, state);
      }
      this.liveStates.push(state);
      return state;
    }
    state.lastEpoch = this.frameEpoch;
    return state;
  }

  private resolveCachedSingleMesh(
    state: TrackedMeshState,
    geometry: BufferGeometry,
    assetEpoch: number,
  ): DirectMeshEntry | undefined {
    const cached = state.lastMeshEntry;
    if (state.lastGeometry === geometry && cached?.lastCheckedEpoch === assetEpoch) return cached;
    const entry = this.assets.ensureMesh(geometry, false, false);
    if (entry !== undefined) {
      state.lastGeometry = geometry;
      state.lastMeshEntry = entry;
    }
    return entry;
  }

  private resolveCachedSingleMaterial(
    state: TrackedMeshState,
    threeMat: Exclude<Mesh['material'], unknown[]>,
    assetEpoch: number,
  ): DirectMaterialEntry | undefined {
    const cached = state.lastMatEntry;
    if (state.lastMaterial === threeMat && cached?.lastCheckedEpoch === assetEpoch) return cached;
    const entry = this.assets.ensureMaterial(threeMat, false);
    if (entry !== undefined) {
      state.lastMaterial = threeMat;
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

  private pushCustomGlslDraw(
    mesh: Mesh,
    geometry: BufferGeometry,
    threeMat: Material,
    meshEntry: DirectMeshEntry,
    submeshIndex: number,
    worldMatrix: readonly number[],
    customLayout?: DirectCustomAttrMeshEntry,
  ): void {
    const transparent =
      threeMat.transparent === true ||
      threeMat.blending === AdditiveBlending ||
      threeMat.blending === MultiplyBlending ||
      threeMat.blending === SubtractiveBlending ||
      threeMat.blending === CustomBlending;
    if (transparent) this.hasTransparent = true;
    this.liveObjectCount += 1;
    this.customGlslDraws.push({
      mesh,
      geometry,
      material: threeMat,
      meshEntry: customLayout !== undefined ? customLayout.meshEntry : meshEntry,
      submeshIndex,
      worldMatrix,
      transparent,
      ...(customLayout !== undefined ? { customLayout } : {}),
    });
    if (this.renderer.supportsScene4Bgl && !transparent && mesh.castShadow) {
      const dummyMat = this.assets.ensureShadowCasterDummyMaterial();
      if (dummyMat !== undefined) {
        this.live4BglCount += 1;
        const state = this.getOrCreateState(mesh);
        const layerMask = mesh.layers.mask >>> 0;
        const flags =
          OBJ_FLAG_VISIBLE |
          OBJ_FLAG_CAST_SHADOW |
          (mesh.frustumCulled ? OBJ_FLAG_FRUSTUM_CULLED : 0);
        this.syncTrackedRow(
          state,
          submeshIndex,
          meshEntry,
          dummyMat,
          submeshIndex,
          layerMask,
          flags,
          5050,
          0,
          worldMatrix,
        );
      }
    }
  }

  private addSubmeshTriangles(meshEntry: DirectMeshEntry, submeshIndex: number): void {
    const sub = meshEntry.record.submeshes[submeshIndex];
    const indexCount = sub?.indexCount ?? meshEntry.record.indexCount;
    const count = indexCount > 0 ? indexCount : (sub?.vertexCount ?? meshEntry.record.vertexCount);
    this.liveTriangleCount += Math.floor(count / 3);
  }

  private syncSingleMaterialMeshFast(
    mesh: Mesh,
    assetEpoch: number,
    skipMatrixCompare: boolean,
  ): void {
    if (this.shouldSkipNonCameraLayer(mesh)) return;
    const geometry = mesh.geometry as BufferGeometry | undefined;
    const rawMat = mesh.material;
    if (geometry === undefined || rawMat === undefined || Array.isArray(rawMat)) return;
    const threeMat = this.activeOverrideMaterial ?? rawMat;
    const hasMorph = this.meshHasMorphTargets(mesh, geometry);

    if (this.activeOverrideMode === undefined && isGlslMaterial(threeMat)) {
      const customLayout =
        !hasMorph && hasCustomVertexAttributes(geometry)
          ? this.assets.ensureCustomAttributeMesh(geometry, false)
          : undefined;
      const meshEntry = hasMorph
        ? this.assets.ensureMorphTargetMesh(mesh, geometry, false, false)
        : this.assets.ensureMesh(geometry, false, false);
      if (meshEntry !== undefined) {
        this.pushCustomGlslDraw(
          mesh,
          geometry,
          threeMat,
          meshEntry,
          0,
          mesh.matrixWorld.elements,
          customLayout,
        );
      }
      return;
    }

    const state = this.getOrCreateState(mesh);
    const meshEntry = hasMorph
      ? this.assets.ensureMorphTargetMesh(mesh, geometry, false, false)
      : this.resolveCachedSingleMesh(state, geometry, assetEpoch);
    if (meshEntry === undefined) return;
    const matEntry = this.resolveCachedSingleMaterial(state, threeMat, assetEpoch);
    if (matEntry === undefined) return;

    if (matEntry.transparent) this.hasTransparent = true;
    this.liveObjectCount += 1;
    this.live4BglCount += 1;
    this.addSubmeshTriangles(meshEntry, 0);

    const rows = state.rows;
    if (rows.length > 1) {
      this.trimTrackedRows(state, 1);
    }

    const layerMask = mesh.layers.mask >>> 0;
    const flags = computeMeshFlags(mesh, matEntry);
    const queue = matEntry.queue;
    this.syncTrackedRow(
      state,
      0,
      meshEntry,
      matEntry,
      0,
      layerMask,
      flags,
      queue,
      0,
      skipMatrixCompare && rows[0] !== undefined ? undefined : mesh.matrixWorld.elements,
    );
  }

  private uploadSkinnedJoints(mesh: SkinnedMesh): number {
    const skeleton = mesh.skeleton;
    if (skeleton === undefined || skeleton.bones.length === 0) return 0;
    skeleton.update();
    const boneCount = skeleton.bones.length;
    const boneMats = skeleton.boneMatrices;
    if (boneMats === null) return 0;
    const slotOffset = this.nextSkinSlotOffset;
    const baseFloat = slotOffset * 16;
    const needed = baseFloat + boneCount * 16;
    if (this.frameSkinJoints.length < needed) {
      let nextLen = Math.max(256 * 16, this.frameSkinJoints.length);
      while (nextLen < needed) nextLen *= 2;
      const nextBuf = new Float32Array(nextLen);
      nextBuf.set(this.frameSkinJoints.subarray(0, baseFloat), 0);
      this.frameSkinJoints = nextBuf;
    }
    const bindElems = mesh.bindMatrix.elements;
    const isIdentityBind =
      bindElems[0] === 1 &&
      bindElems[5] === 1 &&
      bindElems[10] === 1 &&
      bindElems[15] === 1 &&
      bindElems[12] === 0 &&
      bindElems[13] === 0 &&
      bindElems[14] === 0;
    if (isIdentityBind) {
      this.frameSkinJoints.set(boneMats.subarray(0, boneCount * 16), baseFloat);
    } else {
      for (let b = 0; b < boneCount; b++) {
        tempBindMat.fromArray(boneMats, b * 16).multiply(mesh.bindMatrix);
        this.frameSkinJoints.set(tempBindMat.elements, baseFloat + b * 16);
      }
    }
    this.nextSkinSlotOffset += boneCount;
    this.renderer.setSkinJoints(slotOffset, this.frameSkinJoints.subarray(baseFloat, needed));
    this.skinnedObjectCount += 1;
    if (mesh.castShadow) {
      this.shadowCastersRevision += 1;
    }
    return slotOffset + 1;
  }

  private tryPushCustomSubmesh(
    mesh: Mesh,
    geometry: BufferGeometry,
    threeMat: Material,
    meshEntry: DirectMeshEntry,
    submeshIdx: number,
    worldElems: readonly number[],
    isSkinned: boolean,
    isMultiMat: boolean,
  ): boolean {
    if (isSkinned || this.activeOverrideMode !== undefined || !isGlslMaterial(threeMat)) {
      return false;
    }
    const customLayout = hasCustomVertexAttributes(geometry)
      ? this.assets.ensureCustomAttributeMesh(geometry, isMultiMat)
      : undefined;
    this.pushCustomGlslDraw(
      mesh,
      geometry,
      threeMat,
      meshEntry,
      submeshIdx,
      worldElems,
      customLayout,
    );
    return true;
  }

  private syncMesh(mesh: Mesh, isSkinned: boolean): void {
    if (this.shouldSkipNonCameraLayer(mesh)) return;
    const geometry = mesh.geometry as BufferGeometry | undefined;
    if (geometry === undefined) return;
    const isMultiMat = Array.isArray(mesh.material);
    const meshEntry = this.meshHasMorphTargets(mesh, geometry)
      ? this.assets.ensureMorphTargetMesh(mesh, geometry, isSkinned, isMultiMat)
      : this.assets.ensureMesh(geometry, isSkinned, isMultiMat);
    if (meshEntry === undefined) return;

    const skinSlot = isSkinned ? this.uploadSkinnedJoints(mesh as SkinnedMesh) : 0;
    const mats = isMultiMat ? (mesh.material as Material[]) : [mesh.material as Material];
    const subCount = Math.max(1, meshEntry.record.submeshes.length);
    const state = this.getOrCreateState(mesh);
    if (state.rows.length > subCount) {
      this.trimTrackedRows(state, subCount);
    }

    const worldElems = mesh.matrixWorld.elements;
    for (let s = 0; s < subCount; s++) {
      const matIdx = geometry.groups[s]?.materialIndex ?? 0;
      const threeMat = this.activeOverrideMaterial ?? mats[matIdx] ?? mats[0];
      if (threeMat === undefined) continue;
      if (
        this.tryPushCustomSubmesh(
          mesh,
          geometry,
          threeMat,
          meshEntry,
          s,
          worldElems,
          isSkinned,
          isMultiMat,
        )
      ) {
        continue;
      }
      const matEntry = this.assets.ensureMaterial(threeMat, isSkinned);
      if (matEntry === undefined) continue;
      if (matEntry.transparent) this.hasTransparent = true;
      this.liveObjectCount += 1;
      this.live4BglCount += 1;
      this.addSubmeshTriangles(meshEntry, s);

      if (!this.renderer.supportsScene4Bgl) {
        this.pushFallbackDraw(meshEntry, s, matEntry, worldElems, mesh.layers.mask, mesh.id + s);
        continue;
      }

      const layerMask = mesh.layers.mask >>> 0;
      const flags = computeMeshFlags(mesh, matEntry);
      const queue = isSkinned ? Math.max(2451, Math.min(2490, matEntry.queue)) : matEntry.queue;
      this.syncTrackedRow(
        state,
        s,
        meshEntry,
        matEntry,
        s,
        layerMask,
        flags,
        queue,
        skinSlot,
        worldElems,
      );
    }
  }

  private trimTrackedRows(state: TrackedMeshState, count: number): void {
    if (state.rows.length <= count) return;
    for (let i = count; i < state.rows.length; i++) {
      this.freeRow(state.rows[i] as TrackedRow);
    }
    state.rows.length = count;
  }

  private syncInstancedGlslMesh(
    mesh: InstancedMesh,
    geometry: BufferGeometry,
    threeMat: Material,
    count: number,
  ): void {
    const customLayout = hasCustomVertexAttributes(geometry)
      ? this.assets.ensureCustomAttributeMesh(geometry, false)
      : undefined;
    const meshEntry =
      customLayout !== undefined
        ? customLayout.meshEntry
        : this.assets.ensureMesh(geometry, false, false);
    if (meshEntry === undefined) return;
    const transparent =
      threeMat.transparent === true ||
      threeMat.blending === AdditiveBlending ||
      threeMat.blending === MultiplyBlending ||
      threeMat.blending === SubtractiveBlending ||
      threeMat.blending === CustomBlending;
    if (transparent) this.hasTransparent = true;
    this.liveObjectCount += 1;
    const sub = meshEntry.record.submeshes[0];
    const vertsOrIdx =
      (sub?.indexCount ?? meshEntry.record.indexCount) ||
      (sub?.vertexCount ?? meshEntry.record.vertexCount);
    this.liveTriangleCount += Math.floor(vertsOrIdx / 3) * count;
    const castCustomShadow = !transparent && mesh.castShadow;
    const world = mesh.matrixWorld.elements;
    if (castCustomShadow) {
      let h = this.frameCustomShadowHash;
      h = Math.imul(h ^ mesh.id, 16777619);
      h = Math.imul(h ^ count, 16777619);
      h = Math.imul(h ^ (mesh.instanceMatrix.version | 0), 16777619);
      h = Math.imul(h ^ Math.round((world[12] as number) * 10), 16777619);
      h = Math.imul(h ^ Math.round((world[13] as number) * 10), 16777619);
      h = Math.imul(h ^ Math.round((world[14] as number) * 10), 16777619);
      this.frameCustomShadowHash = h >>> 0;
    }
    this.customGlslDraws.push({
      mesh,
      geometry,
      material: threeMat,
      meshEntry,
      submeshIndex: 0,
      worldMatrix: world,
      transparent,
      ...(customLayout !== undefined ? { customLayout } : {}),
      instancedMesh: mesh,
      ...(castCustomShadow ? { castCustomShadow: true } : {}),
    });
  }

  private syncInstancedMesh(mesh: InstancedMesh): void {
    if (this.shouldSkipNonCameraLayer(mesh)) return;
    const geometry = mesh.geometry as BufferGeometry | undefined;
    const count = Math.max(0, mesh.count | 0);
    if (geometry === undefined || count === 0) return;
    const rawMat = Array.isArray(mesh.material) ? mesh.material[0] : mesh.material;
    const threeMat = this.activeOverrideMaterial ?? rawMat;
    if (threeMat === undefined) return;
    if (this.activeOverrideMode === undefined && isGlslMaterial(threeMat)) {
      this.syncInstancedGlslMesh(mesh, geometry, threeMat, count);
      return;
    }
    const meshEntry = this.assets.ensureMesh(geometry, false);
    const matEntry = this.assets.ensureMaterial(threeMat, false);
    if (meshEntry === undefined || matEntry === undefined) return;
    if (matEntry.transparent) this.hasTransparent = true;

    const state = this.getOrCreateState(mesh);
    this.trimTrackedRows(state, count);

    const parentElems = mesh.matrixWorld.elements;
    const instArr = mesh.instanceMatrix.array;
    this.liveObjectCount += count;
    this.live4BglCount += count;
    if (!this.renderer.supportsScene4Bgl) {
      for (let i = 0; i < count; i++)
        this.pushFallbackDraw(
          meshEntry,
          0,
          matEntry,
          parentElems,
          mesh.layers.mask >>> 0,
          mesh.id + i,
          instArr,
          i * 16,
        );
      return;
    }
    const newRows = state.rows.length !== count;
    const changes = syncInstanceAttributes(state, mesh, newRows);
    const layerMask = mesh.layers.mask >>> 0;
    const flags = computeMeshFlags(mesh, matEntry);
    const first = state.rows[0];
    const metadataMatches =
      !newRows &&
      first !== undefined &&
      rowMetadataMatches(
        first,
        meshEntry.record.meshId,
        0,
        matEntry.materialId,
        layerMask,
        flags,
        matEntry.queue,
        0,
      );
    if (metadataMatches && changes === 0) return;
    this.syncInstancedRows(
      mesh,
      state,
      meshEntry,
      matEntry,
      count,
      layerMask,
      flags,
      (changes & INSTANCE_MATRICES) !== 0,
      (changes & INSTANCE_COLORS) !== 0,
      metadataMatches,
    );
  }

  private syncInstancedRows(
    mesh: InstancedMesh,
    state: TrackedMeshState,
    meshEntry: DirectMeshEntry,
    matEntry: DirectMaterialEntry,
    count: number,
    layerMask: number,
    flags: number,
    matricesDirty: boolean,
    colorsDirty: boolean,
    metadataMatches: boolean,
  ): void {
    const parentElems = mesh.matrixWorld.elements;
    const instArr = mesh.instanceMatrix.array;
    const colArr = mesh.instanceColor?.array;
    if (colorsDirty || (!metadataMatches && colArr !== undefined))
      this.publishParams(state, colArr);

    if (metadataMatches) {
      if (matricesDirty) this.syncInstanceTransforms(mesh, state.rows);
      return;
    }

    for (let i = 0; i < count; i++) {
      const prevRow = state.rows[i];
      const needsMat = prevRow === undefined || matricesDirty;
      if (needsMat) {
        mat4.multiply(this.instanceMatScratch, parentElems, instArr, i * 16, 0, 0);
      }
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
        needsMat ? this.instanceMatScratch : undefined,
      );
    }
  }

  private syncInstanceTransforms(mesh: InstancedMesh, rows: readonly TrackedRow[]): void {
    const local = mesh.instanceMatrix.array;
    const parent = mesh.matrixWorld.elements;
    const direct = !matsDiffer16At(identityElements, 0, parent);
    for (let i = 0; i < rows.length; i++) {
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
  ): void {
    let row = state.rows[rowIdx];
    if (
      row !== undefined &&
      rowMetadataMatches(
        row,
        mesh.record.meshId,
        submeshStart,
        mat.materialId,
        layerMask,
        flags,
        queue,
        skinSlot,
      )
    ) {
      if (world !== undefined) this.syncRowTransform(row, world);
      return;
    }
    if (skinSlot !== (row?.skinSlot ?? 0)) this.publishParams(state);
    if (((flags | (row?.objFlags ?? 0)) & OBJ_FLAG_CAST_SHADOW) !== 0) this.shadowCastersRevision++;
    if (row === undefined) {
      row = this.matrices.add({
        world: this.matrices.empty,
        offset: 0,
        slot: 0,
        objectId: this.nextObjectId++ as RenderObjectId,
        meshId: mesh.record.meshId,
        materialId: mat.materialId,
        submeshStart,
        layerMask,
        objFlags: flags,
        queue,
        skinSlot,
        entityOrder: (state.threeId + rowIdx) & 0xffff,
        localBoundsMin: mesh.record.boundsMin,
        localBoundsMax: mesh.record.boundsMax,
      });
      state.rows[rowIdx] = row;
    } else {
      row.meshId = mesh.record.meshId;
      row.materialId = mat.materialId;
      row.submeshStart = submeshStart;
      row.layerMask = layerMask;
      row.objFlags = flags;
      row.queue = queue;
      row.skinSlot = skinSlot;
      row.localBoundsMin = mesh.record.boundsMin;
      row.localBoundsMax = mesh.record.boundsMax;
    }
    this.upserts.push(row);
    this.stageTransform(row, world);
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
  ): void {
    const sub = meshEntry.record.submeshes[submeshIndex] ?? meshEntry.record.submeshes[0];
    if (sub === undefined) return;
    const matCopy = new Float32Array(16);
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
      unlit: matEntry.unlit,
      baseColor: matEntry.baseColor,
      emissive: matEntry.emissive,
      roughness: matEntry.roughness,
      metallic: matEntry.metallic,
      worldMatrix: matCopy,
      baseColorTexId: matEntry.textures.mapTex?.textureId,
    });
  }

  dispose(): void {
    this.transformCache.dispose();
    this.params.length = 0;
    this.publication.clear();
    this.stateById.length = 0;
    this.overflowStates.clear();
    this.liveStates.length = 0;
    this.deferredSkinnedMeshes.length = 0;
    this.customGlslDraws.length = 0;
    this.matrices.clear();
    this.resetTransforms(0);
    this.upserts.length = 0;
    this.removed.length = 0;
    this.fallbackDraws.length = 0;
    this.activeCameraMatrixWorld = undefined;
    this.activeOverrideMaterial = null;
  }
}
