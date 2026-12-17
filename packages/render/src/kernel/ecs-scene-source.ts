import { extractWorldSubsurfaceProfiles, type SubsurfaceProfileEntry } from './ecs-subsystems-sync';
// Incremental, zero-O(N)-allocation ECS SceneSource for KernelStandardSceneRenderer.
// Uses `@forgeax/engine-ecs` chunk-filtered change queries (`changed`) and `getStructureEpoch()`
// to publish only spawned, despawned, metadata-changed, or moved entities as FXK1 SceneDeltas
// into an isolated `KernelSceneSource` partition.

import { runtimeAssetRegistry } from '@forgeax/engine-assets-runtime/internal';
import type { EntityHandle, Query, World } from '@forgeax/engine-ecs';
import { routeWorldError } from '@forgeax/engine-ecs/projection';
import type {
  FrameSubmitReceipt,
  KernelAssetApi,
  KernelError,
  KernelOwnedAssetApi,
  KernelResourceKey,
  KernelSceneSource,
  KernelSceneSourceSyncMeta,
  KernelStandardCustomShaderOptions,
  KernelStandardLightInput,
  KernelStandardMaterialCustomBinding,
  KernelStandardMaterialInput,
  KernelStandardMeshInput,
  KernelStandardRenderObjectInput,
  KernelStandardSceneRenderer,
  KernelStandardTextureInput,
  MorphGeometryKernelFeatureHandle,
  RenderKernelExecutionTarget,
  Result,
  TextureId,
} from '@forgeax/engine-render-kernel';
import { kernelErr, packTransparentSortConfigBits } from '@forgeax/engine-render-kernel';
import { GlobalTransform, propagateTransforms, Transform } from '@forgeax/engine-scene';
import { type AssetHandle, type MaterialTextureValue, ok } from '@forgeax/engine-types';
import type { CapsuleShadowFallbackReason } from '../capsule-shadow/world-capsules';
import { CapsuleShadow } from '../components/capsule-shadow';
import { Instances } from '../components/instances';
import { Layer } from '../components/layer';
import { Lines } from '../components/lines';
import { MeshFilter } from '../components/mesh-filter';
import { MeshRenderer } from '../components/mesh-renderer';
import { Points } from '../components/points';
import { ShadowParticipation } from '../components/shadow-participation';
import { SpriteInstances } from '../components/sprite-instances';
import { SpriteRegionOverride } from '../components/sprite-region-override';
import { Visibility } from '../components/visibility';
import { MaterialDomainMismatchError } from '../errors/render';
import { renderMaterialContext } from '../extract/material-context';
import { resolveVisibility, type VisibilitySnapshot } from '../extract/visibility';
import { getTransparentSortConfig } from '../systems/transparent-sort-config';
import {
  type ActiveMediumSurfaceArtifact,
  EcsAssetSync,
  type PublishedCanvasFrameInput,
} from './ecs-asset-sync';
import type { ShaderSourceProviderLike } from './ecs-custom-surface-sync';
import { EcsDeformationSync } from './ecs-deformation-sync';
import { EcsDerivedGeometrySync } from './ecs-derived-geometry-sync';
import {
  EcsExternalTextureSync,
  type KernelExternalTextureResolver,
} from './ecs-external-texture-sync';
import {
  type ExtractedKernelWorldView,
  type ExtractWorldToKernelOptions,
  extractWorldViewToKernel,
  isIdentityMat4At,
  type KernelObjectTint,
  kernelObjectTint,
  writePoseMatrixAt,
} from './ecs-extract';
import { EcsGpuTextureSync } from './ecs-gpu-texture-sync';
import { EcsGpuVertexSync, type GpuVertexBufferResolver } from './ecs-gpu-vertex-sync';
import { EcsLodSync, type EcsLodSyncStats } from './ecs-lod-sync';
import {
  buildSlotSpecializationDiagnosticError,
  getReplicaMaterialSlotResolver,
  MaterialSlotDiagnosticTracker,
} from './ecs-material-admission';
import { EcsMorphSync } from './ecs-morph-sync';
import { EcsPointsSync } from './ecs-points-sync';
import { EcsSkinSync } from './ecs-skin-sync';
import { EcsTerrainSync } from './ecs-terrain-sync';
import { EntitySlotTable } from './entity-slot-table';
import { KernelObjectIdRanges, objectIdRangeClass } from './kernel-object-id-ranges';
import { resolveKernelCapabilities } from './kernel-render-capabilities';
import type { KernelWater } from './kernel-water';
import { MaterialUseIndex } from './material-use-index';

export interface EcsSceneSourceSkinBinding {
  readonly skinKey?: KernelResourceKey | undefined;
  readonly skinSlot?: number | undefined;
  readonly skinInLocalSpace?: boolean | undefined;
}

export interface EcsSceneSourceOptions {
  readonly namespace?: string | undefined;
  /** Optional hook mapping an ECS entity to its GPU skinning palette slot/key. */
  readonly resolveSkin?:
    | ((entity: EntityHandle, world: World) => EcsSceneSourceSkinBinding | undefined)
    | undefined;
  /** Automatically resolve and upload MeshAsset/MaterialAsset/TextureAsset from `world.assets` (default `true`). */
  readonly autoSyncAssets?: boolean | undefined;
  /** Automatically propagate `Transform` -> `GlobalTransform` hierarchies before extraction (default `true`). */
  readonly autoPropagateTransforms?: boolean | undefined;
}

export interface EcsSceneSourceSyncOptions {
  readonly lights?: readonly KernelStandardLightInput[] | undefined;
  readonly elapsedSeconds?: number | undefined;
  readonly deltaSeconds?: number | undefined;
  /** Optional entity handles suppressed from standard passes (e.g. claimed by WBOIT). */
  readonly excludedEntities?: ReadonlySet<EntityHandle> | undefined;
  /** True when a shadow-casting directional light is active in the current frame. */
  readonly hasDirectionalShadow?: boolean | undefined;
  /** True when the active forward profile explicitly disabled depth prepass. */
  readonly forwardPrepassDisabled?: boolean | undefined;
  /** True to force CPU morph target evaluation (e.g. `'direct'` geometry lane parity). */
  readonly forceCpuMorph?: boolean | undefined;
  /** The camera this draw is for; mesh levels of detail are selected for it. */
  readonly cameraEntity?: EntityHandle | undefined;
  /**
   * Leave mesh levels of detail as the last view selected them. For a submission that only
   * composes already drawn views: it has no camera of its own to select for.
   */
  readonly keepMeshLevels?: boolean | undefined;
  readonly preViewTranslation?: readonly [number, number, number] | undefined;
}

export interface EcsCapsuleShadowFrameState {
  readonly requested: number;
  readonly admitted: number;
  readonly capsules: Float32Array;
  readonly capsuleCount: number;
  readonly fallbacks: Readonly<Partial<Record<CapsuleShadowFallbackReason, number>>>;
  readonly hasShadowReceiver?: boolean | undefined;
}

export interface EcsSceneSourceSyncStats {
  readonly upserts: number;
  readonly dirtyTransforms: number;
  readonly removed: number;
  readonly trackedEntities: number;
  readonly fullScan: boolean;
}

type RenderableQuery = Query<
  readonly [typeof MeshFilter, typeof MeshRenderer, typeof Transform],
  readonly [],
  readonly [
    typeof GlobalTransform,
    typeof Visibility,
    typeof ShadowParticipation,
    typeof Instances,
    typeof SpriteRegionOverride,
    typeof SpriteInstances,
    typeof Layer,
  ]
>;

type GlobalTransformQuery = Query<
  readonly [typeof MeshFilter, typeof MeshRenderer, typeof Transform, typeof GlobalTransform]
>;

interface CompiledWorldQueries {
  readonly world: World;
  readonly all: RenderableQuery;
  readonly metaChanged: readonly RenderableQuery[];
  /** Changed Transform rows; a row already published this frame is skipped by its entity alone. */
  readonly transformChanged: Query<
    readonly [typeof MeshFilter, typeof MeshRenderer, typeof Transform]
  >;
  /** Changed GlobalTransform rows as contiguous column ranges. */
  readonly globalTransformChanged: GlobalTransformQuery;
  /** Cached CapsuleShadow query so steady-state sync avoids per-frame query compilation. */
  readonly capsuleShadow: Query<readonly [typeof MeshFilter, typeof MeshRenderer]> | undefined;
}

const DEFAULT_KERNEL_MATERIAL_KEY = '__forgeax_ecs_default_standard__';
const DEFAULT_KERNEL_MATERIAL_MIRRORED_KEY = '__forgeax_ecs_default_standard_mirrored__';

function isMirroredWorldMatrix(m: ArrayLike<number>, offset = 0): boolean {
  const m0 = m[offset] ?? 1;
  const m1 = m[offset + 1] ?? 0;
  const m2 = m[offset + 2] ?? 0;
  const m4 = m[offset + 4] ?? 0;
  const m5 = m[offset + 5] ?? 1;
  const m6 = m[offset + 6] ?? 0;
  const m8 = m[offset + 8] ?? 0;
  const m9 = m[offset + 9] ?? 0;
  const m10 = m[offset + 10] ?? 1;
  const det = m0 * (m5 * m10 - m6 * m9) - m4 * (m1 * m10 - m2 * m9) + m8 * (m1 * m6 - m2 * m5);
  return det < 0;
}

// Mesh, instance and LOD objects share one id space below the derived-geometry bases.
const OBJECT_ID_LIMIT = 0x2000_0000;
// A mesh entity's range is stored as `base * 64 + sizeClass`.
const MESH_RANGE_CLASS_RADIX = 64;

function isIdentityMat4(m: Float32Array): boolean {
  for (let i = 0; i < 16; i++) {
    const expected = i % 5 === 0 ? 1 : 0;
    if (m[i] !== expected) return false;
  }
  return true;
}

function multiplyMat4Into(
  a: Float32Array,
  b: Float32Array,
  bOffset: number,
  out: Float32Array,
  outOffset: number,
): void {
  const a00 = a[0] as number;
  const a01 = a[1] as number;
  const a02 = a[2] as number;
  const a03 = a[3] as number;
  const a10 = a[4] as number;
  const a11 = a[5] as number;
  const a12 = a[6] as number;
  const a13 = a[7] as number;
  const a20 = a[8] as number;
  const a21 = a[9] as number;
  const a22 = a[10] as number;
  const a23 = a[11] as number;
  const a30 = a[12] as number;
  const a31 = a[13] as number;
  const a32 = a[14] as number;
  const a33 = a[15] as number;
  for (let col = 0; col < 4; col++) {
    const bi = bOffset + col * 4;
    const b0 = b[bi] as number;
    const b1 = b[bi + 1] as number;
    const b2 = b[bi + 2] as number;
    const b3 = b[bi + 3] as number;
    const oi = outOffset + col * 4;
    out[oi] = a00 * b0 + a10 * b1 + a20 * b2 + a30 * b3;
    out[oi + 1] = a01 * b0 + a11 * b1 + a21 * b2 + a31 * b3;
    out[oi + 2] = a02 * b0 + a12 * b1 + a22 * b2 + a32 * b3;
    out[oi + 3] = a03 * b0 + a13 * b1 + a23 * b2 + a33 * b3;
  }
}

function applyLocalPivotOffset(
  matrix: Float32Array,
  offset: number,
  pivotX: number,
  pivotY: number,
): void {
  const dx = 0.5 - pivotX;
  const dy = 0.5 - pivotY;
  if (Math.abs(dx) < 1e-6 && Math.abs(dy) < 1e-6) return;
  const m0 = matrix[offset] as number;
  const m1 = matrix[offset + 1] as number;
  const m2 = matrix[offset + 2] as number;
  const m4 = matrix[offset + 4] as number;
  const m5 = matrix[offset + 5] as number;
  const m6 = matrix[offset + 6] as number;
  matrix[offset + 12] = (matrix[offset + 12] as number) + m0 * dx + m4 * dy;
  matrix[offset + 13] = (matrix[offset + 13] as number) + m1 * dx + m5 * dy;
  matrix[offset + 14] = (matrix[offset + 14] as number) + m2 * dx + m6 * dy;
}

function encodeLayerRenderOrder(layerValue: number): number {
  return Math.max(0, Math.min(65535, Math.trunc(layerValue) + 32768));
}

function applySpriteLayerZBias(matrix: Float32Array, offset: number, layerValue: number): void {
  if (layerValue === 0) return;
  matrix[offset + 14] = (matrix[offset + 14] as number) + layerValue * 1e-4;
}

interface TrackedInstanceRange {
  readonly baseId: number;
  readonly count: number;
  readonly subCount: number;
  readonly entityMirrored: boolean;
}

/**
 * Incremental ECS frontend backed by an isolated `KernelSceneSource` partition.
 * Steady-state frames touch only chunk-filtered changed entities and reuse flat TypedArray buffers
 * for packed transform publication (zero per-entity JS heap allocations).
 */
/**
 * The material program domain of the renderer's device, from the same kernel capabilities the
 * publisher selects programs with. The HDR format does not enter it.
 */
function deviceMaterialContext(renderer: KernelStandardSceneRenderer) {
  // Like the constructor, tolerate the renderer-less sources that unit tests build.
  const kernel = (renderer as { readonly kernel?: RenderKernelExecutionTarget } | undefined)
    ?.kernel;
  if (kernel === undefined) return undefined;
  const caps = resolveKernelCapabilities(kernel, renderer, 'rgba16float');
  return renderMaterialContext(caps.rhiCaps, caps.deviceLimits).materialContext;
}

export class EcsSceneSource {
  readonly source: KernelSceneSource;
  private readonly resolveSkin: EcsSceneSourceOptions['resolveSkin'];
  private readonly autoSyncAssets: boolean;
  private readonly autoPropagateTransforms: boolean;
  private readonly assetSync: EcsAssetSync;
  private readonly derivedGeometrySync: EcsDerivedGeometrySync;
  private readonly pointsSync: EcsPointsSync;
  private readonly terrainSync: EcsTerrainSync;
  private water: Pick<KernelWater, 'hasSurfaces' | 'syncDraws' | 'clear'> | undefined;
  private readonly gpuTextureSync: EcsGpuTextureSync | undefined;
  private readonly externalTextureSync: EcsExternalTextureSync;
  private readonly objectIds = new KernelObjectIdRanges(1, OBJECT_ID_LIMIT);
  private readonly lodSync = new EcsLodSync(this.objectIds);
  private readonly skinSync = new EcsSkinSync();
  private readonly morphSync = new EcsMorphSync();
  private readonly gpuVertexSync = new EcsGpuVertexSync();
  private readonly deformationSync = new EcsDeformationSync();

  /** Skin palette sync state, for inspection and diagnostics. */
  get skinning(): EcsSkinSync {
    return this.skinSync;
  }

  /** Cloth and flesh pose sync state, for inspection and diagnostics. */
  get deformation(): EcsDeformationSync {
    return this.deformationSync;
  }
  private compiled: CompiledWorldQueries | undefined;
  private lastStructureEpoch = -1;
  private lastSubsystemStructureEpoch = -1;
  private readonly trackedSubmeshCounts = new Map<EntityHandle, number>();
  /** Material slots of every entity this source currently renders. */
  readonly materialUse = new MaterialUseIndex();
  private readonly entityMeshKey = new Map<EntityHandle, number>();
  private readonly meshUseEntities = new Map<number, Set<EntityHandle>>();
  private readonly despawnedScratch: EntityHandle[] = [];
  private readonly meshIdRanges = new Map<EntityHandle, number>();
  private readonly trackedSpriteTransformMeta = new Map<
    EntityHandle,
    {
      readonly pivotX: number;
      readonly pivotY: number;
      readonly layerValue: number;
      readonly bakePivotInMesh: boolean;
    }
  >();
  private readonly hiddenEntities = new Set<EntityHandle>();
  private readonly capsuleSuppressedEntities = new Set<EntityHandle>();
  private capsuleBufferScratch = new Float32Array(64 * 8);
  private lastCapsuleShadowState: EcsCapsuleShadowFrameState = {
    requested: 0,
    admitted: 0,
    capsules: new Float32Array(0),
    capsuleCount: 0,
    fallbacks: {},
  };
  private activeVisibility: VisibilitySnapshot | undefined;
  private activeExcludedEntities: ReadonlySet<EntityHandle> | undefined;
  private readonly trackedInstanceRanges = new Map<EntityHandle, TrackedInstanceRange>();
  private readonly trackedMirroredEntities = new Set<EntityHandle>();
  private defaultMaterialRegistered = false;
  private defaultMirroredMaterialRegistered = false;
  private readonly slotDiagnostics = new MaterialSlotDiagnosticTracker();
  private materialErrorListener: ((error: unknown) => void) | undefined;
  /** Entities that published a row this frame, and the plain meshes whose transform path is direct. */
  private readonly slots = new EntitySlotTable();
  private readonly upsertScratch: KernelStandardRenderObjectInput[] = [];
  private readonly removedScratch: number[] = [];
  private dirtyIds = new Int32Array(256);
  private dirtyMatrices = new Float32Array(256 * 16);
  private dirtyCount = 0;
  private syncStats: EcsSceneSourceSyncStats = {
    upserts: 0,
    dirtyTransforms: 0,
    removed: 0,
    trackedEntities: 0,
    fullScan: false,
  };

  private constructor(
    source: KernelSceneSource,
    renderer: KernelStandardSceneRenderer,
    options?: EcsSceneSourceOptions,
  ) {
    this.source = source;
    this.resolveSkin = options?.resolveSkin;
    this.autoSyncAssets = options?.autoSyncAssets !== false;
    this.autoPropagateTransforms = options?.autoPropagateTransforms !== false;
    const rendererCaps = renderer as
      | {
          readonly kernel?: {
            readonly assets?: unknown;
            readonly supportsCompute?: boolean | (() => boolean);
            readonly capabilities?: { readonly compute?: boolean };
          };
          readonly height?: number;
          readonly supportsCompute?: boolean;
          readonly supportsScene4Bgl?: boolean;
        }
      | undefined;
    const kernelObj = rendererCaps?.kernel;
    const kernelAssets = kernelObj?.assets as (KernelAssetApi & KernelOwnedAssetApi) | undefined;
    const kernelCompute =
      typeof kernelObj?.supportsCompute === 'function'
        ? kernelObj.supportsCompute()
        : typeof kernelObj?.supportsCompute === 'boolean'
          ? kernelObj.supportsCompute
          : kernelObj?.capabilities?.compute;
    const supportsCompute =
      rendererCaps?.supportsCompute ?? kernelCompute ?? rendererCaps?.supportsScene4Bgl;
    this.gpuTextureSync =
      kernelAssets === undefined
        ? undefined
        : new EcsGpuTextureSync({
            assets: kernelAssets,
            supportsCompute,
            registerExternalTexture: (key, textureId) =>
              renderer.registerExternalTexture(key, textureId),
            unregisterExternalTexture: (key) => renderer.unregisterExternalTexture(key),
            installKernelFeature: (feature) => renderer.registerFeature(feature),
            uninstallKernelFeature: (name) => renderer.unregisterFeature(name),
          });
    this.externalTextureSync = new EcsExternalTextureSync(
      source,
      kernelAssets === undefined
        ? undefined
        : {
            assets: kernelAssets,
            registerExternalTexture: (key, textureId) =>
              renderer.registerExternalTexture(key, textureId),
            unregisterExternalTexture: (key) => renderer.unregisterExternalTexture(key),
          },
    );
    this.assetSync = new EcsAssetSync(
      source,
      this.gpuTextureSync,
      this.externalTextureSync,
      deviceMaterialContext(renderer),
    );
    this.derivedGeometrySync = new EcsDerivedGeometrySync(source, this.assetSync);
    this.pointsSync = new EcsPointsSync(source, this.assetSync, () => rendererCaps?.height ?? 600);
    this.terrainSync = new EcsTerrainSync(
      source,
      kernelAssets === undefined
        ? undefined
        : {
            assets: kernelAssets,
            supportsCompute,
            registerExternalTexture: (key, textureId) =>
              renderer.registerExternalTexture(key, textureId),
            unregisterExternalTexture: (key) => renderer.unregisterExternalTexture(key),
            installKernelFeature: (feature) => renderer.registerFeature(feature),
            uninstallKernelFeature: (name) => renderer.unregisterFeature(name),
          },
      rendererCaps?.supportsScene4Bgl,
    );
  }

  static create(
    renderer: KernelStandardSceneRenderer,
    options?: EcsSceneSourceOptions,
  ): Result<EcsSceneSource, KernelError> {
    const res = renderer.createSceneSource(options?.namespace ?? 'ecs');
    if (!res.ok) return res;
    return ok(new EcsSceneSource(res.value, renderer, options));
  }

  prepareTextureBakes(): void {
    this.gpuTextureSync?.prepareFrame();
    this.terrainSync.prepareFrame();
  }

  notifyFrameReceipt(status: FrameSubmitReceipt['status']): void {
    if (status === 'ready') {
      this.gpuTextureSync?.notifyFrameSubmitted();
      this.terrainSync.notifyFrameSubmitted();
    }
  }

  setExternalTextureResolver(resolver: KernelExternalTextureResolver | undefined): void {
    this.externalTextureSync.setResolver(resolver);
  }

  setGpuVertexBufferResolver(resolver: GpuVertexBufferResolver | undefined): void {
    this.gpuVertexSync.setResolver(resolver);
  }

  setMorphGeometryFeature(feature: MorphGeometryKernelFeatureHandle | undefined): void {
    this.morphSync.setMorphFeature(feature);
  }

  get namespace(): string {
    return this.source.namespace;
  }

  get disposed(): boolean {
    return this.source.disposed;
  }

  get hasTransmissiveMaterials(): boolean {
    if (this.water?.hasSurfaces === true) return true;
    for (const matKey of this.materialUse.materials()) {
      if (this.assetSync.isTransmissiveMaterial(matKey)) return true;
    }
    return false;
  }

  get hasRoughTransmissiveMaterials(): boolean {
    for (const matKey of this.materialUse.materials()) {
      if (this.assetSync.isRoughTransmissiveMaterial(matKey)) return true;
    }
    return false;
  }

  get hasTransmissionBackMaterials(): boolean {
    for (const matKey of this.materialUse.materials()) {
      if (this.assetSync.isTransmissionBackMaterial(matKey)) return true;
    }
    return false;
  }

  get hasPreTransmissionTransparentMaterials(): boolean {
    for (const matKey of this.materialUse.materials()) {
      if (this.assetSync.isPreTransmissionTransparentMaterial(matKey)) return true;
    }
    return false;
  }

  get hasUnlitOnlyMaterials(): boolean {
    return this.assetSync.hasUnlitOnlyMaterials();
  }

  get activeStencilRef(): number | undefined {
    return this.assetSync.getActiveStencilRef();
  }

  get lastSyncStats(): EcsSceneSourceSyncStats {
    return this.syncStats;
  }

  get lastLodStats(): EcsLodSyncStats {
    return this.lodSync.lastStats;
  }

  getMeshLocalAabb(meshKey: number): Float32Array | undefined {
    return this.assetSync.getMeshLocalAabb(meshKey);
  }

  registerMesh(input: KernelStandardMeshInput) {
    const res = this.source.ensureMesh(input);
    if (res.ok) this.assetSync.markManualMesh(input.key);
    return res;
  }

  registerTexture(input: KernelStandardTextureInput) {
    const res = this.source.ensureTexture(input);
    if (res.ok) this.assetSync.markManualTexture(input.key);
    return res;
  }

  registerMaterial(input: KernelStandardMaterialInput) {
    const res = this.source.ensureMaterial(input);
    if (res.ok) this.assetSync.markManualMaterial(input.key);
    return res;
  }

  get supportsForwardExtras(): boolean {
    return this.source.supportsForwardExtras;
  }

  get supportsScene4Bgl(): boolean {
    return this.source.supportsScene4Bgl;
  }

  setMaterialErrorListener(listener: ((error: unknown) => void) | undefined): void {
    this.materialErrorListener = listener;
  }

  private emitMaterialAdmissionError(world: World, error: unknown): void {
    this.materialErrorListener?.(error);
    routeWorldError(world, error, { systemName: 'KernelRenderHost.material-admission' });
  }

  registerCustomShader(
    key: KernelResourceKey,
    code: string,
    options?: KernelStandardCustomShaderOptions,
  ) {
    return this.source.registerCustomShader(key, code, options);
  }

  setRenderTargetTextureResolver(
    resolver: ((target: object) => KernelResourceKey | undefined) | undefined,
  ): void {
    this.assetSync.setRenderTargetTextureResolver(resolver);
  }

  syncPublishedCanvasFrames(frames: readonly PublishedCanvasFrameInput[] | undefined): void {
    this.assetSync.syncPublishedCanvasFrames(frames);
  }

  /** Uploads a texture asset when needed and returns its kernel texture. */
  resolveTextureAssetId(
    world: World,
    renderer: KernelStandardSceneRenderer,
    handle: AssetHandle,
  ): TextureId | undefined {
    const key = this.assetSync.ensureTextureHandle(world, handle);
    if (key === undefined) return undefined;
    return renderer.getTextureId(this.source.scopeKey(key)) ?? renderer.getTextureId(key);
  }

  resolveMaterialTextureId(
    world: World,
    renderer: KernelStandardSceneRenderer,
    texture: MaterialTextureValue,
    materialHandle: number,
  ): TextureId | undefined {
    if (world.assets === undefined) return undefined;
    const key = this.assetSync.resolveMaterialTexture(
      runtimeAssetRegistry(world.assets),
      texture,
      materialHandle,
    );
    if (key === undefined) return undefined;
    return renderer.getTextureId(this.source.scopeKey(key)) ?? renderer.getTextureId(key);
  }

  setFallbackShaderRegistry(registry: ShaderSourceProviderLike | undefined): void {
    this.assetSync.setFallbackShaderRegistry(registry);
  }

  setSkinPalette(skinKey: KernelResourceKey, matrices: Float32Array, jointCount?: number): number {
    return this.source.setSkinPalette(skinKey, matrices, jointCount);
  }

  extractView(world: World, options: ExtractWorldToKernelOptions): ExtractedKernelWorldView {
    return extractWorldViewToKernel(world, options);
  }

  /**
   * Synchronizes only dirty/spawned/despawned ECS renderables into the shared Rust `RenderKernel`.
   * Does not trigger presentation; compose with `renderer.renderCompositeFrame(...)` or another host.
   */
  private lastPreViewTranslation: readonly [number, number, number] = [0, 0, 0];

  private updatePreViewTranslationState(next?: readonly [number, number, number]): {
    readonly pvt: readonly [number, number, number];
    readonly pvtChanged: boolean;
  } {
    const pvt = next ?? [0, 0, 0];
    const prev = this.lastPreViewTranslation;
    const pvtChanged = pvt[0] !== prev[0] || pvt[1] !== prev[1] || pvt[2] !== prev[2];
    this.lastPreViewTranslation = [pvt[0], pvt[1], pvt[2]];
    return { pvt, pvtChanged };
  }

  private applyPreViewTranslationToScratch(pvt: readonly [number, number, number]): void {
    if (pvt[0] === 0 && pvt[1] === 0 && pvt[2] === 0) return;
    for (let i = 0; i < this.upsertScratch.length; i++) {
      const u = this.upsertScratch[i];
      if (u?.worldMatrix !== undefined) {
        const m = new Float32Array(u.worldMatrix);
        m[12] = (m[12] ?? 0) + pvt[0];
        m[13] = (m[13] ?? 0) + pvt[1];
        m[14] = (m[14] ?? 0) + pvt[2];
        this.upsertScratch[i] = { ...u, worldMatrix: m };
      }
    }
    for (let i = 0; i < this.dirtyCount; i++) {
      const base = i * 16;
      this.dirtyMatrices[base + 12] = (this.dirtyMatrices[base + 12] ?? 0) + pvt[0];
      this.dirtyMatrices[base + 13] = (this.dirtyMatrices[base + 13] ?? 0) + pvt[1];
      this.dirtyMatrices[base + 14] = (this.dirtyMatrices[base + 14] ?? 0) + pvt[2];
    }
  }

  private syncOptionalGeometrySubsystems(
    world: World,
    queries: CompiledWorldQueries,
    fullScan: boolean,
    options?: EcsSceneSourceSyncOptions,
  ) {
    const currentStructEpoch = world.getStructureEpoch();
    const subsystemStructChanged =
      fullScan || currentStructEpoch !== this.lastSubsystemStructureEpoch;
    this.lastSubsystemStructureEpoch = currentStructEpoch;

    const newlySkinned =
      subsystemStructChanged || this.skinSync.activeCount > 0
        ? this.skinSync.sync(world, this.source)
        : undefined;
    const capsuleChanged =
      subsystemStructChanged ||
      this.lastCapsuleShadowState.requested > 0 ||
      this.capsuleSuppressedEntities.size > 0
        ? this.syncCapsuleShadowState(
            world,
            queries.capsuleShadow,
            options?.hasDirectionalShadow === true,
            options?.forwardPrepassDisabled === true,
          )
        : undefined;
    const morphChanged = this.autoSyncAssets
      ? this.morphSync.sync(world, this.source, this.assetSync, options?.forceCpuMorph === true)
      : undefined;
    const gpuVertexChanged =
      this.autoSyncAssets && (subsystemStructChanged || this.gpuVertexSync.activeCount > 0)
        ? this.gpuVertexSync.sync(world, this.source, this.assetSync)
        : undefined;
    const deformChanged =
      this.autoSyncAssets && (subsystemStructChanged || this.deformationSync.activeCount > 0)
        ? this.deformationSync.sync(world, this.assetSync)
        : undefined;
    return { newlySkinned, capsuleChanged, morphChanged, gpuVertexChanged, deformChanged };
  }

  sync(
    world: World,
    options?: EcsSceneSourceSyncOptions,
  ): Result<KernelSceneSourceSyncMeta, KernelError> {
    if (this.autoPropagateTransforms) {
      propagateTransforms(world);
    }
    this.upsertScratch.length = 0;
    this.removedScratch.length = 0;
    this.slots.beginFrame();
    this.dirtyCount = 0;
    this.objectIds.takeExhausted();

    const sortCfg = getTransparentSortConfig(world);
    const sortConfigBits = packTransparentSortConfigBits(
      sortCfg.mode as 0 | 1 | 2 | 3,
      sortCfg.yzAlpha,
      true,
    );
    const { pvt, pvtChanged } = this.updatePreViewTranslationState(options?.preViewTranslation);

    const fullScan = this.ensureQueriesForWorld(world);
    const queries = this.compiled;
    if (queries === undefined) {
      return this.source.syncIncremental({
        lights: options?.lights,
        elapsedSeconds: options?.elapsedSeconds,
        deltaSeconds: options?.deltaSeconds,
        sortConfigBits,
      });
    }

    this.activeVisibility = resolveVisibility(world);
    this.activeExcludedEntities = options?.excludedEntities;
    const { newlySkinned, capsuleChanged, morphChanged, gpuVertexChanged, deformChanged } =
      this.syncOptionalGeometrySubsystems(world, queries, fullScan, options);
    if (fullScan || pvtChanged) {
      this.syncFullInitial(world, queries);
    } else {
      this.syncIncrementalDelta(world, queries);
      this.syncVisibilityInheritanceChanges(world, queries);
    }
    this.upsertChangedGeometry(
      world,
      queries,
      newlySkinned,
      capsuleChanged,
      morphChanged,
      gpuVertexChanged,
      deformChanged,
    );
    if (this.autoSyncAssets) {
      this.republishReplacedAssets(world, queries, options?.elapsedSeconds);
      this.syncDerivedGeometry(world, options?.elapsedSeconds ?? 0);
      if (options?.keepMeshLevels !== true)
        this.lodSync.syncFrame(
          world,
          this.assetSync,
          this.upsertScratch,
          this.removedScratch,
          options?.cameraEntity,
        );
    }

    this.applyPreViewTranslationToScratch(pvt);
    const res = this.source.syncIncremental({
      upserts: this.upsertScratch.length > 0 ? this.upsertScratch : undefined,
      removedEntityIds: this.removedScratch.length > 0 ? this.removedScratch : undefined,
      dirtyTransformEntityIds: this.dirtyCount > 0 ? this.dirtyIds : undefined,
      dirtyTransformMatrices: this.dirtyCount > 0 ? this.dirtyMatrices : undefined,
      dirtyTransformCount: this.dirtyCount,
      lights: options?.lights,
      elapsedSeconds: options?.elapsedSeconds,
      deltaSeconds: options?.deltaSeconds,
      sortConfigBits,
    });
    if (res.ok && this.objectIds.takeExhausted()) {
      return kernelErr(
        'kernel-budget-exceeded',
        'EcsSceneSource',
        `at most ${OBJECT_ID_LIMIT - 1} live mesh, instance and LOD object ids`,
        'Reduce live instanced or LOD objects; objects without an id were not published this frame.',
      );
    }
    if (res.ok) {
      this.syncStats = {
        upserts: this.upsertScratch.length,
        dirtyTransforms: this.dirtyCount,
        removed: this.removedScratch.length,
        trackedEntities:
          this.trackedSubmeshCounts.size +
          this.trackedInstanceRanges.size +
          this.lodSync.trackedCount,
        fullScan,
      };
    }
    return res;
  }

  /** Re-publishes every entity whose mesh or material asset was replaced since the last sync (O(K), zero full-world scan). */
  private republishReplacedAssets(
    world: World,
    queries: CompiledWorldQueries,
    elapsedSeconds?: number,
  ): void {
    const replacedMeshKeys = this.assetSync.syncTrackedRevisions(world, elapsedSeconds);
    const replacedMatKeys = this.assetSync.consumeReplacedMaterialKeys();
    const meshes = replacedMeshKeys !== undefined && replacedMeshKeys.size > 0;
    const materials = replacedMatKeys !== undefined && replacedMatKeys.size > 0;
    if (!meshes && !materials) return;

    const affected = new Set<EntityHandle>();
    if (meshes && replacedMeshKeys !== undefined) {
      for (const mk of replacedMeshKeys) {
        const users = this.meshUseEntities.get(mk);
        if (users !== undefined) {
          for (const e of users) affected.add(e);
        }
      }
    }
    if (materials && replacedMatKeys !== undefined) {
      for (const matk of replacedMatKeys) {
        for (const e of this.materialUse.usersOfAnySlot(matk)) affected.add(e);
      }
    }
    for (const entity of affected) {
      const row = queries.all.at(entity);
      if (row !== undefined) this.visitUpsertRow(world, row);
    }
  }

  /** Upserts again every row whose skin, capsule shadow, morph, gpu vertex, or deformed mesh changed this frame (O(K), zero full-world scan). */
  private upsertChangedGeometry(
    world: World,
    queries: CompiledWorldQueries,
    newlySkinned: ReadonlySet<EntityHandle> | undefined,
    capsuleChanged: ReadonlySet<EntityHandle> | undefined,
    morphChanged: ReadonlySet<EntityHandle> | undefined,
    gpuVertexChanged: ReadonlySet<EntityHandle> | undefined,
    deformChanged: ReadonlySet<EntityHandle> | undefined,
  ): void {
    const sets = [newlySkinned, capsuleChanged, morphChanged, gpuVertexChanged, deformChanged];
    let any = false;
    for (let i = 0; i < sets.length; i += 1) {
      const set = sets[i];
      if (set && set.size > 0) {
        any = true;
        break;
      }
    }
    if (!any) return;

    const visited = new Set<EntityHandle>();
    for (let i = 0; i < sets.length; i += 1) {
      const set = sets[i];
      if (!set || set.size === 0) continue;
      for (const entity of set) {
        if (visited.has(entity)) continue;
        visited.add(entity);
        const row = queries.all.at(entity);
        if (row !== undefined) this.visitUpsertRow(world, row);
      }
    }
  }

  private trackMeshUse(entity: EntityHandle, meshKey: number): void {
    const prev = this.entityMeshKey.get(entity);
    if (prev === meshKey) return;
    if (prev !== undefined) {
      const prevSet = this.meshUseEntities.get(prev);
      if (prevSet !== undefined) {
        prevSet.delete(entity);
        if (prevSet.size === 0) this.meshUseEntities.delete(prev);
      }
    }
    this.entityMeshKey.set(entity, meshKey);
    if (meshKey > 0) {
      let set = this.meshUseEntities.get(meshKey);
      if (set === undefined) {
        set = new Set();
        this.meshUseEntities.set(meshKey, set);
      }
      set.add(entity);
    }
  }

  private untrackMeshUse(entity: EntityHandle): void {
    const prev = this.entityMeshKey.get(entity);
    if (prev === undefined) return;
    this.entityMeshKey.delete(entity);
    const prevSet = this.meshUseEntities.get(prev);
    if (prevSet !== undefined) {
      prevSet.delete(entity);
      if (prevSet.size === 0) this.meshUseEntities.delete(prev);
    }
  }

  private syncDerivedGeometry(world: World, elapsedSeconds: number): void {
    const derived = this.derivedGeometrySync.sync(world);
    for (const obj of derived.upserts) this.upsertScratch.push(obj);
    for (const id of derived.removedIds) this.removedScratch.push(id);
    this.terrainSync.sync(world, this.upsertScratch, this.removedScratch);
    this.water?.syncDraws(world, elapsedSeconds, this.upsertScratch, this.removedScratch);
  }

  consumeUnresolvedVideoErrorCount(): number {
    return this.assetSync.consumeUnresolvedVideoErrorCount();
  }

  hasPendingEncodedTextures(): boolean {
    return (
      this.assetSync.hasPendingEncodedTextures() || this.terrainSync.hasPendingEncodedTextures()
    );
  }

  /** The water whose surface draws join this source's derived geometry. */
  setWater(water: Pick<KernelWater, 'hasSurfaces' | 'syncDraws' | 'clear'> | undefined): void {
    this.water = water;
  }

  dispose(): void {
    this.compiled = undefined;
    this.lastStructureEpoch = -1;
    this.lastSubsystemStructureEpoch = -1;
    this.trackedSubmeshCounts.clear();
    this.materialUse.clear();
    this.entityMeshKey.clear();
    this.meshUseEntities.clear();
    this.meshIdRanges.clear();
    this.objectIds.clear();
    this.trackedSpriteTransformMeta.clear();
    this.trackedInstanceRanges.clear();
    this.trackedMirroredEntities.clear();
    this.hiddenEntities.clear();
    this.activeVisibility = undefined;
    this.activeExcludedEntities = undefined;
    this.slots.clear();
    this.upsertScratch.length = 0;
    this.removedScratch.length = 0;
    this.dirtyCount = 0;
    this.derivedGeometrySync.clear();
    this.pointsSync.clear();
    this.terrainSync.clear();
    this.water?.clear();
    this.lodSync.clear();
    this.slotDiagnostics.clear();
    this.assetSync.clear();
    this.skinSync.clear();
    this.morphSync.clear(this.source, this.assetSync);
    this.gpuVertexSync.clear(this.source, this.assetSync);
    this.deformationSync.clear();
    this.defaultMaterialRegistered = false;
    this.defaultMirroredMaterialRegistered = false;
    this.source.dispose();
  }

  private ensureQueriesForWorld(world: World): boolean {
    if (this.compiled !== undefined && this.compiled.world === world) {
      return false;
    }
    for (const entity of [...this.meshIdRanges.keys()]) this.releaseMeshIds(entity);
    for (const range of this.trackedInstanceRanges.values()) {
      for (let i = 0; i < range.count; i++) {
        this.removedScratch.push(range.baseId + i);
      }
    }
    this.lodSync.removeAll(this.removedScratch);
    this.trackedSubmeshCounts.clear();
    this.materialUse.clear();
    this.entityMeshKey.clear();
    this.meshUseEntities.clear();
    this.objectIds.clear();
    this.trackedSpriteTransformMeta.clear();
    this.trackedInstanceRanges.clear();
    this.trackedMirroredEntities.clear();
    this.hiddenEntities.clear();
    this.activeVisibility = undefined;
    this.activeExcludedEntities = undefined;
    const baseRead = [MeshFilter, MeshRenderer, Transform] as const;
    const baseOptional = [
      GlobalTransform,
      Visibility,
      ShadowParticipation,
      Instances,
      SpriteRegionOverride,
      SpriteInstances,
      Layer,
    ] as const;
    const allRes = world.query({ read: baseRead, optional: baseOptional });
    // Each `changed` array in `@forgeax/engine-ecs` is conjunctive and implies component presence,
    // so compile one chunk-filtered single-component query per tracked component.
    const metaSpecs = [
      MeshFilter,
      MeshRenderer,
      Visibility,
      ShadowParticipation,
      Instances,
      SpriteRegionOverride,
      SpriteInstances,
      Layer,
    ] as const;
    const transformRes = world.query({ read: baseRead, changed: [Transform] });
    const metaChanged: RenderableQuery[] = [];
    for (const comp of metaSpecs) {
      const res = world.query({ read: baseRead, optional: baseOptional, changed: [comp] });
      if (!res.ok) {
        this.compiled = undefined;
        return false;
      }
      metaChanged.push(res.value);
    }
    // A changed GlobalTransform implies its presence, so this query needs no optional data
    // and can lend whole column ranges.
    const globalRes = world.query({
      read: [MeshFilter, MeshRenderer, Transform, GlobalTransform],
      changed: [GlobalTransform],
    });
    const capsuleRes = world.query({
      with: [CapsuleShadow],
      read: [MeshFilter, MeshRenderer],
    });
    if (!allRes.ok || !globalRes.ok || !transformRes.ok) {
      this.compiled = undefined;
      return false;
    }
    this.compiled = {
      world,
      all: allRes.value,
      metaChanged,
      transformChanged: transformRes.value,
      globalTransformChanged: globalRes.value,
      capsuleShadow: capsuleRes.ok ? capsuleRes.value : undefined,
    };
    return true;
  }

  private syncFullInitial(world: World, queries: CompiledWorldQueries): void {
    queries.all.forEach((row) => {
      this.visitUpsertRow(world, row);
    });
    for (const q of queries.metaChanged) q.markObserved();
    queries.transformChanged.markObserved();
    queries.globalTransformChanged.markObserved();
    this.lastStructureEpoch = world.getStructureEpoch();
  }

  private syncIncrementalDelta(world: World, queries: CompiledWorldQueries): void {
    const structEpoch = world.getStructureEpoch();
    if (structEpoch !== this.lastStructureEpoch) {
      this.collectDespawnedEntities(queries.all);
      this.collectUntrackedEnabledEntities(world, queries.all);
      this.lastStructureEpoch = structEpoch;
    }
    for (const q of queries.metaChanged) {
      q.forEach((row) => {
        this.visitUpsertRow(world, row);
      });
    }
    this.syncChangedGlobalTransforms(queries);
    this.syncChangedTransforms(queries);
  }

  /** A changed Transform publishes only where no GlobalTransform row already did this frame. */
  private syncChangedTransforms(queries: CompiledWorldQueries): void {
    const spans = queries.transformChanged.spans();
    if (!spans.ok) {
      queries.transformChanged.forEach((row) => {
        this.visitTransformEntity(queries, row.entity);
      });
      return;
    }
    for (const span of spans.value) {
      const entities = span.entities;
      for (let i = 0; i < span.length; i++) {
        const entity = entities[i] as EntityHandle;
        if (!this.slots.isTransformHandled(entity)) this.visitTransformEntity(queries, entity);
      }
    }
  }

  /**
   * Publishes changed world matrices straight from the GlobalTransform column. A remembered plain
   * mesh costs one indexed classification and one matrix copy; every other entity, and any row
   * whose result could differ (hidden intent present, identity world matrix), takes
   * `visitTransformRow`.
   */
  private syncChangedGlobalTransforms(queries: CompiledWorldQueries): void {
    const spans = queries.globalTransformChanged.spans();
    if (!spans.ok) {
      queries.globalTransformChanged.forEach((row) => {
        this.visitTransformEntity(queries, row.entity);
      });
      return;
    }
    const direct = this.activeVisibility === undefined || !this.activeVisibility.hasAnyHiddenIntent;
    for (const span of spans.value) {
      this.publishGlobalTransformSpan(
        queries,
        span.entities,
        span.get(GlobalTransform).world as Float32Array,
        span.length,
        direct,
      );
    }
  }

  /**
   * One column range of changed world matrices. Consecutive single-object plain meshes form a
   * block whose matrices are copied together when the block ends.
   */
  private publishGlobalTransformSpan(
    queries: CompiledWorldQueries,
    entities: Readonly<Uint32Array>,
    worlds: Float32Array,
    length: number,
    direct: boolean,
  ): void {
    let blockStart = -1;
    for (let i = 0; i < length; i++) {
      const entity = entities[i] as EntityHandle;
      const marked = this.slots.isTransformHandled(entity);
      const mirroredChanged =
        !marked &&
        isMirroredWorldMatrix(worlds, i * 16) !== this.trackedMirroredEntities.has(entity);
      const baseId =
        marked || mirroredChanged || !direct || isIdentityMat4At(worlds, i * 16)
          ? 0
          : this.slots.plainBaseId(entity);
      const count = baseId === 0 ? 0 : this.slots.plainSpanOf(entity);
      if (count === 1) {
        if (blockStart < 0) blockStart = i;
        const pending = i - blockStart;
        this.ensureDirtyCapacity(this.dirtyCount + pending + 1);
        this.dirtyIds[this.dirtyCount + pending] = baseId;
        this.slots.markTransform(entity);
        continue;
      }
      if (blockStart >= 0) {
        this.copyTransformBlock(worlds, blockStart, i);
        blockStart = -1;
      }
      if (marked) continue;
      if (baseId === 0) this.visitTransformEntity(queries, entity);
      else this.writeSubmeshTransforms(entity, baseId, count, worlds, i * 16);
    }
    if (blockStart >= 0) this.copyTransformBlock(worlds, blockStart, length);
  }

  /** Rows `[start, end)` already have their ids written from `dirtyCount`. */
  private copyTransformBlock(worlds: Float32Array, start: number, end: number): void {
    this.dirtyMatrices.set(worlds.subarray(start * 16, end * 16), this.dirtyCount * 16);
    this.dirtyCount += end - start;
  }

  private writeSubmeshTransforms(
    entity: EntityHandle,
    baseId: number,
    count: number,
    worlds: Float32Array,
    source: number,
  ): void {
    this.ensureDirtyCapacity(this.dirtyCount + count);
    for (let s = 0; s < count; s++) {
      const target = (this.dirtyCount + s) * 16;
      for (let k = 0; k < 16; k++) this.dirtyMatrices[target + k] = worlds[source + k] as number;
      this.dirtyIds[this.dirtyCount + s] = baseId + s;
    }
    this.dirtyCount += count;
    this.slots.markTransform(entity);
  }

  private visitTransformEntity(queries: CompiledWorldQueries, entity: EntityHandle): void {
    const row = queries.all.at(entity);
    if (row !== undefined) this.visitTransformRow(row);
  }

  private isEntitySuppressed(entity: EntityHandle): boolean {
    return (
      this.activeVisibility?.effective(entity) === 'hidden' ||
      this.activeExcludedEntities?.has(entity) === true
    );
  }

  private syncVisibilityInheritanceChanges(world: World, queries: CompiledWorldQueries): void {
    const vis = this.activeVisibility;
    if (vis === undefined) return;
    const hasExcluded =
      this.activeExcludedEntities !== undefined && this.activeExcludedEntities.size > 0;
    if (!vis.hasAnyHiddenIntent && !hasExcluded && this.hiddenEntities.size === 0) return;
    for (const entity of this.trackedSubmeshCounts.keys()) {
      if (this.isEntitySuppressed(entity)) {
        this.removeTrackedEntity(entity);
        this.hiddenEntities.add(entity);
      }
    }
    for (const entity of this.trackedInstanceRanges.keys()) {
      if (this.isEntitySuppressed(entity)) {
        this.removeTrackedEntity(entity);
        this.hiddenEntities.add(entity);
      }
    }
    for (const entity of [...this.lodSync.getTrackedEntityKeys()]) {
      if (this.isEntitySuppressed(entity)) {
        this.removeTrackedEntity(entity);
        this.hiddenEntities.add(entity);
      }
    }
    if (this.hiddenEntities.size > 0) {
      for (const entity of [...this.hiddenEntities]) {
        if (this.isEntitySuppressed(entity)) continue;
        this.hiddenEntities.delete(entity);
        const row = queries.all.at(entity);
        if (row !== undefined) {
          this.visitUpsertRow(world, row);
        }
      }
    }
  }

  get hasSingleLayerMediumMaterials(): boolean {
    return this.assetSync.hasSingleLayerMediumMaterials;
  }

  get hasActiveWater(): boolean {
    return this.water?.hasSurfaces === true;
  }

  get singleLayerMediumMaterialCount(): number {
    return this.assetSync.singleLayerMediumMaterialCount;
  }

  getActiveMediumSurfaceArtifact(): ActiveMediumSurfaceArtifact | undefined {
    return this.assetSync.getActiveMediumSurfaceArtifact();
  }

  setMediumCustomBindings(
    bindings: readonly KernelStandardMaterialCustomBinding[] | undefined,
  ): void {
    this.assetSync.setMediumCustomBindings(bindings);
  }

  resolveMemberEntityId(
    entity: EntityHandle,
    drawItemIndex: number,
    instanceOrdinal: number,
  ): number | undefined {
    const inst = this.trackedInstanceRanges.get(entity);
    if (inst !== undefined) {
      const subCount = Math.max(1, inst.subCount || (this.trackedSubmeshCounts.get(entity) ?? 1));
      const offset = instanceOrdinal * subCount + drawItemIndex;
      if (offset >= 0 && offset < inst.count) return inst.baseId + offset;
      return inst.baseId;
    }
    const packed = this.meshIdRanges.get(entity);
    if (packed !== undefined) {
      const base = Math.floor(packed / MESH_RANGE_CLASS_RADIX);
      return base + Math.max(0, drawItemIndex);
    }
    return undefined;
  }

  resolveMemberObjectSlot(
    entity: EntityHandle,
    drawItemIndex: number,
    instanceOrdinal: number,
  ): number | undefined {
    const sceneEntityId = this.resolveMemberEntityId(entity, drawItemIndex, instanceOrdinal);
    if (sceneEntityId === undefined) return undefined;
    return this.source.getObjectId(sceneEntityId);
  }

  /** Resolves a RenderKernel `RenderObjectId` back to its owning ECS `EntityHandle` (for GPU Hit Proxy). */
  resolveEntityForObjectId(objectId: number): EntityHandle | null {
    const sceneEntityId = this.source.getEntityIdForObjectId(objectId);
    if (sceneEntityId === undefined) return null;
    for (const [entity, packed] of this.meshIdRanges) {
      const base = Math.floor(packed / MESH_RANGE_CLASS_RADIX);
      const span = this.trackedSubmeshCounts.get(entity) ?? 0;
      if (sceneEntityId >= base && sceneEntityId < base + span) return entity;
    }
    for (const [entity, range] of this.trackedInstanceRanges) {
      if (sceneEntityId >= range.baseId && sceneEntityId < range.baseId + range.count) {
        return entity;
      }
    }
    const lodEntity = this.lodSync.resolveEntityForSceneId(sceneEntityId);
    if (lodEntity !== undefined) return lodEntity;
    return null;
  }

  /** Queue removal of every object of a mesh entity and return its id range. */
  private releaseMeshIds(entity: EntityHandle): void {
    this.slots.forgetPlain(entity);
    const packed = this.meshIdRanges.get(entity);
    if (packed === undefined) return;
    const base = Math.floor(packed / MESH_RANGE_CLASS_RADIX);
    const span = this.trackedSubmeshCounts.get(entity) ?? 0;
    for (let i = 0; i < span; i++) this.removedScratch.push(base + i);
    this.objectIds.release(base, 2 ** (packed % MESH_RANGE_CLASS_RADIX));
    this.meshIdRanges.delete(entity);
    this.trackedSubmeshCounts.delete(entity);
    this.trackedMirroredEntities.delete(entity);
  }

  /** Base id of a range that holds `span` submesh objects, growing the entity's range if needed. */
  private meshIdBase(entity: EntityHandle, span: number): number | undefined {
    const packed = this.meshIdRanges.get(entity);
    if (packed !== undefined) {
      if (span <= 2 ** (packed % MESH_RANGE_CLASS_RADIX)) {
        return Math.floor(packed / MESH_RANGE_CLASS_RADIX);
      }
      this.releaseMeshIds(entity);
    }
    const base = this.objectIds.allocate(span);
    if (base === undefined) return undefined;
    this.meshIdRanges.set(entity, base * MESH_RANGE_CLASS_RADIX + objectIdRangeClass(span));
    return base;
  }

  private releaseInstanceRange(entity: EntityHandle): void {
    this.slots.forgetPlain(entity);
    const range = this.trackedInstanceRanges.get(entity);
    if (range === undefined) return;
    for (let i = 0; i < range.count; i++) this.removedScratch.push(range.baseId + i);
    this.objectIds.release(range.baseId, range.count);
    this.trackedInstanceRanges.delete(entity);
  }

  private collectUntrackedEnabledEntities(world: World, allQuery: RenderableQuery): void {
    allQuery.forEach((row) => {
      const entity = row.entity;
      if (
        !this.trackedSubmeshCounts.has(entity) &&
        !this.trackedInstanceRanges.has(entity) &&
        !this.lodSync.hasEntity(entity) &&
        !this.hiddenEntities.has(entity)
      ) {
        this.visitUpsertRow(world, row);
      }
    });
  }

  private collectDespawnedEntities(allQuery: RenderableQuery): void {
    for (const entity of [...this.hiddenEntities]) {
      if (allQuery.at(entity) === undefined) this.hiddenEntities.delete(entity);
    }
    for (const entity of this.materialUse.entities()) {
      if (allQuery.at(entity) === undefined) this.despawnedScratch.push(entity);
    }
    for (const entity of this.despawnedScratch) {
      this.materialUse.remove(entity);
      this.untrackMeshUse(entity);
    }
    this.despawnedScratch.length = 0;
    for (const entity of this.trackedSubmeshCounts.keys()) {
      if (allQuery.at(entity) === undefined) {
        this.releaseMeshIds(entity);
        this.trackedSpriteTransformMeta.delete(entity);
      }
    }
    for (const entity of this.trackedInstanceRanges.keys()) {
      if (allQuery.at(entity) === undefined) this.releaseInstanceRange(entity);
    }
    for (const entity of [...this.lodSync.getTrackedEntityKeys()]) {
      if (allQuery.at(entity) === undefined) {
        this.lodSync.removeEntity(entity, this.removedScratch);
      }
    }
  }

  private releaseTrackedRenderObjects(entity: EntityHandle): void {
    this.releaseMeshIds(entity);
    this.trackedSpriteTransformMeta.delete(entity);
    this.releaseInstanceRange(entity);
    this.lodSync.removeEntity(entity, this.removedScratch);
  }

  private removeTrackedEntity(entity: EntityHandle): void {
    this.slotDiagnostics.forgetEntity(entity as number);
    this.materialUse.remove(entity);
    this.untrackMeshUse(entity);
    this.releaseTrackedRenderObjects(entity);
  }

  private tryEmitLodOrInstanced(
    world: World,
    entity: EntityHandle,
    meshKey: number,
    effectiveMeshKey: KernelResourceKey,
    matHandles: readonly (import('@forgeax/engine-types').AssetHandle | undefined)[],
    worldMatrix: Float32Array,
    instances: { readonly transforms: Float32Array } | undefined,
    skin: EcsSceneSourceSkinBinding | undefined,
    castShadow: boolean,
    receiveShadow: boolean,
    frustumCulled: boolean,
    layerMask: number,
    lightingChannels: number,
    tint: KernelObjectTint | undefined,
  ): boolean {
    const instTransforms =
      instances !== undefined && instances.transforms.length >= 16
        ? instances.transforms
        : undefined;
    const hasLodChain =
      this.autoSyncAssets &&
      effectiveMeshKey === meshKey &&
      this.assetSync.getMeshLodChain(meshKey) !== undefined;
    if (hasLodChain) {
      this.emitLodUpsert(
        world,
        entity,
        meshKey,
        matHandles,
        worldMatrix,
        instTransforms,
        castShadow,
        receiveShadow,
        // Bind-pose bounds cannot bound a skinned pose, as for regular skinned draws.
        frustumCulled && skin === undefined,
        layerMask,
        lightingChannels,
        skin,
        tint,
      );
      return true;
    }
    this.lodSync.removeEntity(entity, this.removedScratch);
    if (instTransforms !== undefined) {
      this.emitInstancedUpserts(
        world,
        entity,
        meshKey,
        effectiveMeshKey,
        matHandles,
        worldMatrix,
        instTransforms,
        castShadow,
        receiveShadow,
        frustumCulled,
        layerMask,
        lightingChannels,
        tint,
      );
      return true;
    }
    return false;
  }

  private admitStandardUpsert(world: World, entity: EntityHandle, meshKey: number): boolean {
    if (this.slots.isMarked(entity)) return false;
    if (world.hasComponent(entity, Points) || world.hasComponent(entity, Lines) || meshKey === 0) {
      this.removeTrackedEntity(entity);
      this.slots.mark(entity);
      return false;
    }
    if (this.isEntitySuppressed(entity)) {
      this.removeTrackedEntity(entity);
      this.hiddenEntities.add(entity);
      this.slots.mark(entity);
      return false;
    }
    this.hiddenEntities.delete(entity);
    return true;
  }

  private visitUpsertRow(
    world: World,
    row: Parameters<Parameters<RenderableQuery['forEach']>[0]>[0],
  ): void {
    const entity = row.entity;
    this.slots.forgetPlain(entity);
    const filter = row.get(MeshFilter);
    const meshKey = Number(filter.assetHandle);
    if (!this.admitStandardUpsert(world, entity, meshKey)) return;
    const renderer = row.get(MeshRenderer);
    const matHandles = renderer.materials;
    this.materialUse.set(entity, matHandles);
    this.trackMeshUse(entity, meshKey);
    if (this.autoSyncAssets) {
      this.assetSync.ensureMesh(world, filter.assetHandle);
    }
    const shadowPart = row.get(ShadowParticipation);
    const worldMatrix = new Float32Array(16);
    writePoseMatrixAt(row.get(GlobalTransform), row.get(Transform), worldMatrix, 0);
    const castShadow = shadowPart === undefined ? true : shadowPart.cast !== false;
    const receiveShadow = shadowPart === undefined ? true : shadowPart.receive !== false;
    const layerMask = renderer.renderLayers >>> 0 || 1;
    const lightingChannels =
      renderer.lightingChannels === undefined ? 0xffff_ffff : renderer.lightingChannels >>> 0;
    const tint = kernelObjectTint(renderer.tint);
    const skin =
      this.resolveSkin?.(entity, world) ??
      (this.skinSync.hasActiveSkin(entity)
        ? { skinKey: this.skinSync.skinKeyOf(entity), skinInLocalSpace: false }
        : undefined);
    const spriteInst = row.get(SpriteInstances);
    const layerComp = row.get(Layer);
    const layerValue = layerComp === undefined ? 0 : layerComp.value;
    if (
      spriteInst !== undefined &&
      spriteInst.transforms.length >= 16 &&
      spriteInst.regions.length >= 4
    ) {
      this.emitSpriteInstancedUpserts(
        world,
        entity,
        meshKey,
        matHandles,
        worldMatrix,
        spriteInst.transforms,
        spriteInst.regions,
        layerValue,
        renderer.frustumCulled !== false,
        layerMask,
        lightingChannels,
        tint,
      );
      this.slots.mark(entity);
      return;
    }
    const gpuVertexKey = this.gpuVertexSync.getMeshKey(entity);
    const effectiveMeshKey =
      gpuVertexKey ??
      this.deformationSync.getDeformedMeshKey(entity) ??
      this.morphSync.getMorphedMeshKey(entity) ??
      (this.autoSyncAssets
        ? this.assetSync.resolveUv1MeshKey(world, filter.assetHandle, matHandles[0])
        : undefined) ??
      meshKey;
    if (
      this.tryEmitLodOrInstanced(
        world,
        entity,
        meshKey,
        effectiveMeshKey,
        matHandles,
        worldMatrix,
        row.get(Instances),
        skin,
        castShadow,
        receiveShadow,
        renderer.frustumCulled !== false,
        layerMask,
        lightingChannels,
        tint,
      )
    ) {
      this.slots.mark(entity);
      return;
    }
    // Entity switched from instanced back to regular: clear old synthetic IDs.
    this.releaseInstanceRange(entity);
    const regionOverride = row.get(SpriteRegionOverride)?.region;
    this.emitRegularUpserts(
      world,
      entity,
      meshKey,
      effectiveMeshKey,
      matHandles,
      worldMatrix,
      castShadow,
      receiveShadow,
      renderer.frustumCulled !== false && skin === undefined && gpuVertexKey === undefined,
      layerMask,
      skin,
      regionOverride,
      layerValue,
      lightingChannels,
      tint,
    );
    this.slots.mark(entity);
  }

  /**
   * Uploads what one MeshRenderer entity draws with (its mesh, LOD chain, materials and their
   * textures) through the owners its first drawn row uses, without emitting a row. A Level
   * prepares its Disabled members this way, so activation selects resident resources.
   */
  prepareEntityResources(world: World, entity: EntityHandle): boolean {
    if (!this.autoSyncAssets) return false;
    const filter = world.get(entity, MeshFilter);
    const renderer = world.get(entity, MeshRenderer);
    if (!filter.ok || !renderer.ok) return false;
    const meshHandle = filter.value.assetHandle;
    const meshKey = Number(meshHandle);
    if (meshKey <= 0) return false;
    this.assetSync.ensureMesh(world, meshHandle);
    this.assetSync.resolveMeshLodChain(world, meshKey);
    const materials = renderer.value.materials;
    this.assetSync.resolveUv1MeshKey(world, meshHandle, materials[0]);
    const region = world.hasComponent(entity, SpriteRegionOverride)
      ? world.get(entity, SpriteRegionOverride)
      : undefined;
    this.resolveSubmeshMaterials(
      world,
      entity,
      meshKey,
      materials,
      region?.ok === true ? region.value.region : undefined,
      true,
    );
    return true;
  }

  getCapsuleShadowState(): EcsCapsuleShadowFrameState {
    return this.lastCapsuleShadowState;
  }

  getEntityObjectMapping(entity: EntityHandle):
    | {
        readonly baseId: number;
        readonly subCount: number;
        readonly instanceCount: number;
        readonly isInstanced: boolean;
      }
    | undefined {
    const instRange = this.trackedInstanceRanges.get(entity);
    if (instRange !== undefined && instRange.subCount > 0) {
      return {
        baseId: instRange.baseId,
        subCount: instRange.subCount,
        instanceCount: Math.floor(instRange.count / instRange.subCount),
        isInstanced: true,
      };
    }
    const packed = this.meshIdRanges.get(entity);
    if (packed !== undefined) {
      const subCount = this.trackedSubmeshCounts.get(entity) ?? 0;
      if (subCount > 0) {
        return {
          baseId: Math.floor(packed / MESH_RANGE_CLASS_RADIX),
          subCount,
          instanceCount: 1,
          isInstanced: false,
        };
      }
    }
    return undefined;
  }

  getMeshSubmeshMeta(meshKey: number) {
    return this.assetSync.getMeshSubmeshMeta(meshKey);
  }

  private syncCapsuleShadowState(
    world: World,
    capsuleQuery: Query<readonly [typeof MeshFilter, typeof MeshRenderer]> | undefined,
    hasDirectionalShadow: boolean,
    forwardPrepassDisabled: boolean,
  ): ReadonlySet<EntityHandle> | undefined {
    let nextSuppressed: Set<EntityHandle> | undefined;
    let fallbacks: Partial<Record<CapsuleShadowFallbackReason, number>> | undefined;
    const addFallback = (reason: CapsuleShadowFallbackReason): void => {
      fallbacks ??= {};
      fallbacks[reason] = (fallbacks[reason] ?? 0) + 1;
    };
    let requested = 0;
    let admitted = 0;
    let totalCapsules = 0;

    if (capsuleQuery !== undefined) {
      capsuleQuery.forEach((row) => {
        const entity = row.entity;
        if (this.activeExcludedEntities?.has(entity) === true) return;
        if (this.activeVisibility?.effective(entity) === 'hidden') return;
        const shadowPart = world.get(entity, ShadowParticipation);
        if (shadowPart.ok && shadowPart.value.cast === false) return;
        const renderer = row.get(MeshRenderer);
        let hasCasterMat = renderer.materials.length === 0;
        for (let i = 0; i < renderer.materials.length; i++) {
          const handle = renderer.materials[i];
          if (handle === undefined || Number(handle) <= 0) {
            hasCasterMat = true;
            continue;
          }
          if (this.autoSyncAssets) this.assetSync.ensureMaterial(world, handle);
          if (this.assetSync.materialHasShadowCasterPass(Number(handle))) {
            hasCasterMat = true;
          }
        }
        requested += 1;
        if (forwardPrepassDisabled) {
          addFallback('forward-prepass-disabled');
          return;
        }
        if (!hasCasterMat) {
          addFallback('no-shadow-caster-pass');
          return;
        }
        if (!hasDirectionalShadow) {
          addFallback('no-directional-shadow');
          return;
        }
        if (!this.skinSync.hasActiveSkin(entity)) {
          addFallback('not-skinned');
          return;
        }
        const caps = this.skinSync.getWorldCapsules(entity);
        if (caps === undefined || caps.length < 8) {
          addFallback('no-shadow-capsules');
          return;
        }
        const count = Math.floor(caps.length / 8);
        const needed = (totalCapsules + count) * 8;
        if (this.capsuleBufferScratch.length < needed) {
          const grown = new Float32Array(Math.max(needed, this.capsuleBufferScratch.length * 2));
          grown.set(this.capsuleBufferScratch.subarray(0, totalCapsules * 8));
          this.capsuleBufferScratch = grown;
        }
        this.capsuleBufferScratch.set(caps.subarray(0, count * 8), totalCapsules * 8);
        totalCapsules += count;
        admitted += 1;
        nextSuppressed ??= new Set<EntityHandle>();
        nextSuppressed.add(entity);
      });
    }

    if (requested === 0 && this.capsuleSuppressedEntities.size === 0) {
      if (
        this.lastCapsuleShadowState.requested !== 0 ||
        this.lastCapsuleShadowState.admitted !== 0
      ) {
        this.lastCapsuleShadowState = {
          requested: 0,
          admitted: 0,
          capsules: this.capsuleBufferScratch.subarray(0, 0),
          capsuleCount: 0,
          fallbacks: {},
        };
      }
      return undefined;
    }

    let changed: Set<EntityHandle> | undefined;
    for (const prev of this.capsuleSuppressedEntities) {
      if (nextSuppressed === undefined || !nextSuppressed.has(prev)) {
        changed ??= new Set<EntityHandle>();
        changed.add(prev);
      }
    }
    if (nextSuppressed !== undefined) {
      for (const curr of nextSuppressed) {
        if (!this.capsuleSuppressedEntities.has(curr)) {
          changed ??= new Set<EntityHandle>();
          changed.add(curr);
        }
      }
    }
    this.capsuleSuppressedEntities.clear();
    if (nextSuppressed !== undefined) {
      for (const e of nextSuppressed) this.capsuleSuppressedEntities.add(e);
    }

    let hasShadowReceiver = true;
    if (admitted > 0) {
      hasShadowReceiver = false;
      const recvQ = world.query({
        read: [MeshFilter, MeshRenderer],
        optional: [ShadowParticipation],
      });
      if (recvQ.ok) {
        recvQ.value.forEach((row) => {
          if (hasShadowReceiver) return;
          if (this.activeExcludedEntities?.has(row.entity) === true) return;
          if (this.activeVisibility?.effective(row.entity) === 'hidden') return;
          const sp = row.get(ShadowParticipation);
          if (sp === undefined || sp.receive !== false) {
            hasShadowReceiver = true;
          }
        });
      }
    }

    this.lastCapsuleShadowState = {
      requested,
      admitted,
      capsules: this.capsuleBufferScratch.subarray(0, totalCapsules * 8),
      capsuleCount: totalCapsules,
      fallbacks: fallbacks ?? {},
      hasShadowReceiver,
    };
    return changed;
  }

  private resolveReplicaDeferredSlot(
    world: World,
    reportedEntity: number,
    slotIdx: number,
    replicaSlot: import('./ecs-material-admission').ReplicaMaterialSlotStatus | undefined,
    preparing: boolean,
  ): boolean {
    if (replicaSlot?.unresolvedSourceHandle === undefined) return false;
    if (!preparing && replicaSlot.refused?.code === 'material-specialization-not-cooked') {
      const srcHandle = replicaSlot.refused.sourceHandle;
      if (this.slotDiagnostics.shouldEmit(reportedEntity, slotIdx, srcHandle, 0, 'refused')) {
        const devCtx = this.assetSync.getDeviceContext();
        const diag = buildSlotSpecializationDiagnosticError(
          {
            revision: 0,
            error: Object.assign(
              new Error(
                `Material ${replicaSlot.refused.guid ?? srcHandle} specialization is not cooked`,
              ),
              { code: 'material-specialization-not-cooked' },
            ),
            materialGuid: replicaSlot.refused.guid,
            context: devCtx,
          },
          {
            entity: reportedEntity,
            slot: slotIdx,
            materialHandle: srcHandle,
            materialGuid: replicaSlot.refused.guid,
            context: devCtx,
          },
        );
        this.emitMaterialAdmissionError(world, diag);
      }
    }
    return true;
  }

  private resolveAdmittedSubmeshSlot(
    world: World,
    reportedEntity: number,
    slotIdx: number,
    subIdx: number,
    meshKey: number,
    fallbackHandle: import('@forgeax/engine-types').AssetHandle | undefined,
    rawKey: number,
    reportedMatHandle: number,
    regionOverride: ArrayLike<number> | undefined,
    preparing: boolean,
    isSkinned: boolean,
    isInterleavedDynamic: boolean,
    mirrored: boolean,
  ):
    | { readonly subIdx: number; readonly matKey: KernelResourceKey; readonly rawMatKey: number }
    | undefined {
    if (this.autoSyncAssets && fallbackHandle !== undefined) {
      this.assetSync.ensureMaterial(world, fallbackHandle);
    }
    if (this.assetSync.isLightFunctionMaterial(rawKey)) {
      if (!preparing) {
        this.emitMaterialAdmissionError(
          world,
          new MaterialDomainMismatchError({
            entity: reportedEntity as EntityHandle,
            materialHandle: reportedMatHandle,
            consumer: 'MeshRenderer',
            expectedDomains: ['surface'],
            actualDomain: 'light-function',
          }),
        );
      }
      return undefined;
    }
    const slotFailure = this.assetSync.getMaterialSlotFailure(world, rawKey, meshKey, isSkinned);
    if (slotFailure !== undefined) {
      if (!preparing) {
        const extraSig = `${slotFailure.context?.geometry ?? 'mesh'}:${this.assetSync.meshHasVertexColors(meshKey) ? 1 : 0}`;
        if (
          this.slotDiagnostics.shouldEmit(
            reportedEntity,
            slotIdx,
            rawKey,
            slotFailure.revision,
            extraSig,
          )
        ) {
          this.emitMaterialAdmissionError(
            world,
            buildSlotSpecializationDiagnosticError(slotFailure, {
              entity: reportedEntity,
              slot: slotIdx,
              materialHandle: reportedMatHandle,
              context: slotFailure.context,
            }),
          );
        }
      }
      return undefined;
    }
    if (this.assetSync.isMissingMaterialAsset(rawKey)) return undefined;
    if (!preparing) this.slotDiagnostics.clearSlot(reportedEntity, slotIdx);
    const overridden =
      regionOverride !== undefined
        ? this.assetSync.ensureSpriteRegionMaterial(rawKey, regionOverride)
        : this.assetSync.ensureMeshCompatibleMaterial(
            rawKey,
            meshKey,
            isInterleavedDynamic,
            mirrored,
          );
    return { subIdx, matKey: overridden ?? rawKey, rawMatKey: rawKey };
  }

  private resolveSubmeshMaterials(
    world: World,
    entity: EntityHandle,
    meshKey: number,
    matHandles: readonly (import('@forgeax/engine-types').AssetHandle | undefined)[],
    regionOverride?: ArrayLike<number> | undefined,
    preparing = false,
    hasActiveSkin = false,
    mirrored = false,
  ): readonly {
    readonly subIdx: number;
    readonly matKey: KernelResourceKey;
    readonly rawMatKey: number;
  }[] {
    const meshDefaults = this.assetSync.getMeshDefaultMaterials(meshKey);
    const subMeta = this.assetSync.getMeshSubmeshMeta(meshKey);
    const subCount = Math.max(
      1,
      subMeta !== undefined && subMeta.length > 0 ? subMeta.length : matHandles.length,
      this.assetSync.getMeshSubmeshCount(meshKey),
      meshDefaults?.length ?? 0,
    );
    const replicaResolver = getReplicaMaterialSlotResolver(world);
    const isSkinned = hasActiveSkin || this.skinSync.hasActiveSkin(entity);
    const isInterleavedDynamic = this.deformationSync.getDeformedMeshKey(entity) !== undefined;
    const resolved: {
      readonly subIdx: number;
      readonly matKey: KernelResourceKey;
      readonly rawMatKey: number;
    }[] = [];
    for (let subIdx = 0; subIdx < subCount; subIdx++) {
      const slotIdx = subMeta?.[subIdx]?.materialSlot ?? subIdx;
      const replicaSlot = replicaResolver?.(entity as number, slotIdx);
      const reportedEntity = replicaSlot?.sourceEntity ?? (entity as number);
      const explicitHandle = matHandles[slotIdx];
      const explicitKey = explicitHandle === undefined ? 0 : Number(explicitHandle);
      if (
        explicitKey === 0 &&
        this.resolveReplicaDeferredSlot(world, reportedEntity, slotIdx, replicaSlot, preparing)
      ) {
        continue;
      }
      const fallbackHandle = explicitKey > 0 ? explicitHandle : meshDefaults?.[subIdx];
      const rawKey = fallbackHandle === undefined ? 0 : Number(fallbackHandle);
      if (rawKey > 0 && Number.isFinite(rawKey)) {
        const entry = this.resolveAdmittedSubmeshSlot(
          world,
          reportedEntity,
          slotIdx,
          subIdx,
          meshKey,
          fallbackHandle,
          rawKey,
          replicaSlot?.resolveSourceHandle?.(rawKey) ?? rawKey,
          regionOverride,
          preparing,
          isSkinned,
          isInterleavedDynamic,
          mirrored,
        );
        if (entry !== undefined) resolved.push(entry);
      } else if (!preparing) {
        this.slotDiagnostics.clearSlot(reportedEntity, slotIdx);
        const defaultKey = this.ensureDefaultMaterial(mirrored);
        resolved.push({ subIdx, matKey: defaultKey, rawMatKey: 0 });
      }
    }
    return resolved;
  }

  private trackEntityMirroredState(
    entity: EntityHandle,
    meshKey: number,
    worldMatrix: Float32Array,
  ): boolean {
    const mirrored =
      !this.assetSync.isNonSurfaceMeshTopology(meshKey) && isMirroredWorldMatrix(worldMatrix);
    if (mirrored) this.trackedMirroredEntities.add(entity);
    else this.trackedMirroredEntities.delete(entity);
    return mirrored;
  }

  private emitLodUpsert(
    world: World,
    entity: EntityHandle,
    meshKey: number,
    matHandles: readonly (import('@forgeax/engine-types').AssetHandle | undefined)[],
    worldMatrix: Float32Array,
    instanceTransforms: Float32Array | undefined,
    castShadow: boolean,
    receiveShadow: boolean,
    frustumCulled: boolean,
    layerMask: number,
    lightingChannels: number,
    skin: EcsSceneSourceSkinBinding | undefined,
    tint: KernelObjectTint | undefined,
  ): void {
    this.releaseTrackedRenderObjects(entity);
    const mirrored = this.trackEntityMirroredState(entity, meshKey, worldMatrix);
    const resolved = this.resolveSubmeshMaterials(
      world,
      entity,
      meshKey,
      matHandles,
      undefined,
      false,
      skin !== undefined,
      mirrored,
    );
    if (resolved.length === 0) return;
    this.lodSync.upsertEntity(
      {
        entity,
        meshKey,
        materials: resolved,
        worldMatrix,
        instanceTransforms,
        castShadow,
        receiveShadow,
        frustumCulled,
        layerMask,
        lightingChannels,
        skin,
        tint,
      },
      this.removedScratch,
    );
  }

  private emitRegularUpserts(
    world: World,
    entity: EntityHandle,
    meshKey: number,
    renderMeshKey: KernelResourceKey,
    matHandles: readonly (import('@forgeax/engine-types').AssetHandle | undefined)[],
    worldMatrix: Float32Array,
    castShadow: boolean,
    receiveShadow: boolean,
    frustumCulled: boolean,
    layerMask: number,
    skin: EcsSceneSourceSkinBinding | undefined,
    regionOverride: ArrayLike<number> | undefined,
    layerValue: number,
    lightingChannels: number,
    tint: KernelObjectTint | undefined,
  ): void {
    const prevCount = this.trackedSubmeshCounts.get(entity) ?? 0;
    const skinFields =
      skin === undefined
        ? {}
        : {
            skinKey: skin.skinKey,
            skinSlot: skin.skinSlot,
            skinInLocalSpace: skin.skinInLocalSpace,
          };
    const mirrored = this.trackEntityMirroredState(entity, meshKey, worldMatrix);
    const resolved = this.resolveSubmeshMaterials(
      world,
      entity,
      meshKey,
      matHandles,
      regionOverride,
      false,
      skin !== undefined,
      mirrored,
    );
    const firstRawKey = resolved[0]?.rawMatKey ?? 0;
    const spritePivot = firstRawKey > 0 ? this.assetSync.getSpritePivot(firstRawKey) : undefined;
    const nineSliceMeshKey =
      firstRawKey > 0 ? this.assetSync.getSpriteNineSliceMeshKey(firstRawKey) : undefined;
    const effectiveMeshKey: KernelResourceKey = nineSliceMeshKey ?? renderMeshKey;
    if (spritePivot !== undefined) {
      if (nineSliceMeshKey === undefined) {
        applyLocalPivotOffset(worldMatrix, 0, spritePivot[0], spritePivot[1]);
      }
      applySpriteLayerZBias(worldMatrix, 0, layerValue);
      this.trackedSpriteTransformMeta.set(entity, {
        pivotX: spritePivot[0],
        pivotY: spritePivot[1],
        layerValue,
        bakePivotInMesh: nineSliceMeshKey !== undefined,
      });
    } else {
      this.trackedSpriteTransformMeta.delete(entity);
    }
    const isSprite = spritePivot !== undefined;
    const drawEntries: {
      readonly slotOffset: number;
      readonly subIdx: number;
      readonly matKey: KernelResourceKey;
      readonly rawMatKey: number;
      readonly isPrimaryPass: boolean;
    }[] = [];
    let hasExtraPasses = false;
    for (let i = 0; i < resolved.length; i++) {
      const entry = resolved[i] as { readonly rawMatKey: number };
      const extraKeys =
        entry.rawMatKey > 0 ? this.assetSync.getExtraPassMaterialKeys(entry.rawMatKey) : undefined;
      if (extraKeys !== undefined && extraKeys.length > 0) {
        hasExtraPasses = true;
        break;
      }
    }
    if (!hasExtraPasses) {
      for (let i = 0; i < resolved.length; i++) {
        const entry = resolved[i] as {
          readonly subIdx: number;
          readonly matKey: KernelResourceKey;
          readonly rawMatKey: number;
        };
        drawEntries.push({
          slotOffset: entry.subIdx,
          subIdx: entry.subIdx,
          matKey: entry.matKey,
          rawMatKey: entry.rawMatKey,
          isPrimaryPass: true,
        });
      }
    } else {
      let slotOffset = 0;
      for (let i = 0; i < resolved.length; i++) {
        const entry = resolved[i] as {
          readonly subIdx: number;
          readonly matKey: KernelResourceKey;
          readonly rawMatKey: number;
        };
        drawEntries.push({
          slotOffset: slotOffset++,
          subIdx: entry.subIdx,
          matKey: entry.matKey,
          rawMatKey: entry.rawMatKey,
          isPrimaryPass: true,
        });
        const extraKeys =
          entry.rawMatKey > 0
            ? this.assetSync.getExtraPassMaterialKeys(entry.rawMatKey)
            : undefined;
        if (extraKeys !== undefined) {
          for (let p = 0; p < extraKeys.length; p++) {
            const extraKey = extraKeys[p];
            if (extraKey === undefined) continue;
            drawEntries.push({
              slotOffset: slotOffset++,
              subIdx: entry.subIdx,
              matKey: extraKey,
              rawMatKey: entry.rawMatKey,
              isPrimaryPass: false,
            });
          }
        }
      }
    }
    const span =
      drawEntries.length === 0 ? 0 : (drawEntries[drawEntries.length - 1]?.slotOffset ?? 0) + 1;
    if (span === 0) {
      this.releaseMeshIds(entity);
      return;
    }
    const previousPacked = this.meshIdRanges.get(entity);
    const baseId = this.meshIdBase(entity, span);
    if (baseId === undefined) return;
    // A grown range was released as a whole; a kept range retires the slots no longer published.
    if (previousPacked !== undefined && this.meshIdRanges.get(entity) === previousPacked) {
      let next = 0;
      for (let i = 0; i < prevCount; i++) {
        if (drawEntries[next]?.slotOffset === i) next += 1;
        else this.removedScratch.push(baseId + i);
      }
    }
    this.trackedSubmeshCounts.set(entity, span);
    const suppressedByCapsule = this.capsuleSuppressedEntities.has(entity);
    for (let i = 0; i < drawEntries.length; i++) {
      const entry = drawEntries[i] as {
        readonly slotOffset: number;
        readonly subIdx: number;
        readonly matKey: KernelResourceKey;
        readonly rawMatKey: number;
        readonly isPrimaryPass: boolean;
      };
      const matCastsShadow =
        entry.rawMatKey === 0 || this.assetSync.materialHasShadowCasterPass(entry.rawMatKey);
      const nonSurfaceMesh = this.assetSync.isNonSurfaceMeshTopology(meshKey);
      this.upsertScratch.push({
        entityId: baseId + entry.slotOffset,
        meshKey: this.assetSync.resolveDrawMeshKey(meshKey, effectiveMeshKey, entry.rawMatKey),
        submeshIndex: entry.subIdx,
        materialKey: entry.matKey,
        worldMatrix,
        visible: true,
        castShadow:
          !entry.isPrimaryPass ||
          isSprite ||
          !matCastsShadow ||
          suppressedByCapsule ||
          nonSurfaceMesh
            ? false
            : castShadow,
        receiveShadow: isSprite ? false : receiveShadow,
        frustumCulled,
        layerMask,
        lightingChannels,
        tint,
        renderOrder: encodeLayerRenderOrder(layerValue),
        ...skinFields,
      });
    }
  }

  private emitSpriteInstancedUpserts(
    world: World,
    entity: EntityHandle,
    meshKey: number,
    matHandles: readonly (import('@forgeax/engine-types').AssetHandle | undefined)[],
    entityWorld: Float32Array,
    transforms: Float32Array,
    regions: Float32Array,
    layerValue: number,
    frustumCulled: boolean,
    layerMask: number,
    lightingChannels: number,
    tint: KernelObjectTint | undefined,
  ): void {
    this.releaseTrackedRenderObjects(entity);
    const tCount = Math.floor(transforms.length / 16);
    const rCount = Math.floor(regions.length / 4);
    const instanceCount = Math.min(tCount, rCount);
    if (instanceCount <= 0) return;
    const baseMats = this.resolveSubmeshMaterials(world, entity, meshKey, matHandles);
    const primary = baseMats[0];
    if (primary === undefined) return;
    const pivot = this.assetSync.getSpritePivot(primary.rawMatKey);
    const baseId = this.objectIds.allocate(instanceCount);
    if (baseId === undefined) return;
    const identityEntity = isIdentityMat4(entityWorld);
    const regionScratch = new Float32Array(4);
    for (let i = 0; i < instanceCount; i++) {
      const mat = new Float32Array(16);
      if (identityEntity) {
        mat.set(transforms.subarray(i * 16, i * 16 + 16));
      } else {
        multiplyMat4Into(entityWorld, transforms, i * 16, mat, 0);
      }
      if (pivot !== undefined) {
        applyLocalPivotOffset(mat, 0, pivot[0], pivot[1]);
      }
      applySpriteLayerZBias(mat, 0, layerValue);
      regionScratch[0] = regions[i * 4] ?? 0;
      regionScratch[1] = regions[i * 4 + 1] ?? 0;
      regionScratch[2] = regions[i * 4 + 2] ?? 1;
      regionScratch[3] = regions[i * 4 + 3] ?? 1;
      const matKey =
        this.assetSync.ensureSpriteRegionMaterial(primary.rawMatKey, regionScratch) ??
        primary.matKey;
      this.upsertScratch.push({
        entityId: baseId + i,
        meshKey,
        submeshIndex: primary.subIdx,
        materialKey: matKey,
        worldMatrix: mat,
        visible: true,
        castShadow: false,
        receiveShadow: false,
        frustumCulled,
        layerMask,
        lightingChannels,
        tint,
        renderOrder: encodeLayerRenderOrder(layerValue),
      });
    }
    this.trackedInstanceRanges.set(entity, {
      baseId,
      count: instanceCount,
      subCount: 1,
      entityMirrored: isMirroredWorldMatrix(entityWorld),
    });
  }

  private ensureDefaultMaterial(mirrored = false): KernelResourceKey {
    if (mirrored) {
      if (!this.defaultMirroredMaterialRegistered) {
        const res = this.source.ensureMaterial({
          key: DEFAULT_KERNEL_MATERIAL_MIRRORED_KEY,
          baseColor: [0.5, 0.5, 0.5, 1],
          metallic: 0,
          roughness: 1,
          unlit: true,
          cullMode: 'front',
          mirroredFrontFace: true,
        });
        if (res.ok) this.defaultMirroredMaterialRegistered = true;
      }
      return DEFAULT_KERNEL_MATERIAL_MIRRORED_KEY;
    }
    if (!this.defaultMaterialRegistered) {
      const res = this.source.ensureMaterial({
        key: DEFAULT_KERNEL_MATERIAL_KEY,
        baseColor: [0.5, 0.5, 0.5, 1],
        metallic: 0,
        roughness: 1,
        unlit: true,
      });
      if (res.ok) this.defaultMaterialRegistered = true;
    }
    return DEFAULT_KERNEL_MATERIAL_KEY;
  }

  private emitInstancedUpserts(
    world: World,
    entity: EntityHandle,
    meshKey: number,
    renderMeshKey: KernelResourceKey,
    matHandles: readonly (import('@forgeax/engine-types').AssetHandle | undefined)[],
    entityWorld: Float32Array,
    transforms: Float32Array,
    castShadow: boolean,
    receiveShadow: boolean,
    frustumCulled: boolean,
    layerMask: number,
    lightingChannels: number,
    tint: KernelObjectTint | undefined,
  ): void {
    this.releaseTrackedRenderObjects(entity);
    const instanceCount = Math.floor(transforms.length / 16);
    if (instanceCount <= 0) return;
    const validMats = this.resolveSubmeshMaterials(world, entity, meshKey, matHandles);
    if (validMats.length === 0) return;
    const totalObjects = instanceCount * validMats.length;
    const baseId = this.objectIds.allocate(totalObjects);
    if (baseId === undefined) return;
    const identityEntity = isIdentityMat4(entityWorld);
    const nonSurface = this.assetSync.isNonSurfaceMeshTopology(meshKey);
    let mirroredMats: typeof validMats | undefined;
    let cursor = 0;
    for (let i = 0; i < instanceCount; i++) {
      let mat: Float32Array;
      if (identityEntity) {
        mat = transforms.subarray(i * 16, i * 16 + 16);
      } else {
        mat = new Float32Array(16);
        multiplyMat4Into(entityWorld, transforms, i * 16, mat, 0);
      }
      const instMirrored = !nonSurface && isMirroredWorldMatrix(mat);
      let activeMats = validMats;
      if (instMirrored) {
        mirroredMats ??= this.resolveSubmeshMaterials(
          world,
          entity,
          meshKey,
          matHandles,
          undefined,
          false,
          false,
          true,
        );
        if (mirroredMats.length === validMats.length) activeMats = mirroredMats;
      }
      for (let m = 0; m < activeMats.length; m++) {
        const entry = activeMats[m] as {
          readonly subIdx: number;
          readonly matKey: KernelResourceKey;
          readonly rawMatKey: number;
        };
        this.upsertScratch.push({
          entityId: baseId + cursor,
          meshKey: this.assetSync.resolveDrawMeshKey(meshKey, renderMeshKey, entry.rawMatKey),
          submeshIndex: entry.subIdx,
          materialKey: entry.matKey,
          worldMatrix: mat,
          visible: true,
          castShadow,
          receiveShadow,
          frustumCulled,
          layerMask,
          lightingChannels,
          tint,
        });
        cursor += 1;
      }
    }
    this.trackedInstanceRanges.set(entity, {
      baseId,
      count: totalObjects,
      subCount: validMats.length,
      entityMirrored: isMirroredWorldMatrix(entityWorld),
    });
  }

  private ensureDirtyCapacity(needed: number): void {
    if (needed <= this.dirtyIds.length) return;
    let cap = this.dirtyIds.length;
    while (cap < needed) cap *= 2;
    const nextIds = new Int32Array(cap);
    nextIds.set(this.dirtyIds);
    this.dirtyIds = nextIds;
    const nextMats = new Float32Array(cap * 16);
    nextMats.set(this.dirtyMatrices);
    this.dirtyMatrices = nextMats;
  }

  private updateInstanceTransforms(
    row: Parameters<Parameters<RenderableQuery['forEach']>[0]>[0],
    instRange: TrackedInstanceRange,
  ): void {
    const entity = row.entity;
    const instances = row.get(Instances);
    if (instances !== undefined && instances.transforms.length >= 16) {
      const entityWorld = new Float32Array(16);
      writePoseMatrixAt(row.get(GlobalTransform), row.get(Transform), entityWorld, 0);
      if (
        isMirroredWorldMatrix(entityWorld) !== instRange.entityMirrored &&
        this.compiled !== undefined
      ) {
        this.visitUpsertRow(this.compiled.world, row);
        return;
      }
      this.ensureDirtyCapacity(this.dirtyCount + instRange.count);
      const instanceCount = Math.floor(instRange.count / instRange.subCount);
      for (let i = 0; i < instanceCount; i++) {
        const baseOffset = (this.dirtyCount + i * instRange.subCount) * 16;
        multiplyMat4Into(entityWorld, instances.transforms, i * 16, this.dirtyMatrices, baseOffset);
        this.dirtyIds[this.dirtyCount + i * instRange.subCount] =
          instRange.baseId + i * instRange.subCount;
        for (let s = 1; s < instRange.subCount; s++) {
          const dst = (this.dirtyCount + i * instRange.subCount + s) * 16;
          this.dirtyMatrices.copyWithin(dst, baseOffset, baseOffset + 16);
          this.dirtyIds[this.dirtyCount + i * instRange.subCount + s] =
            instRange.baseId + i * instRange.subCount + s;
        }
      }
      this.dirtyCount += instRange.count;
      this.slots.markTransform(entity);
    }
  }

  private updateLodTransform(row: Parameters<Parameters<RenderableQuery['forEach']>[0]>[0]): void {
    const entity = row.entity;
    const entityWorld = new Float32Array(16);
    writePoseMatrixAt(row.get(GlobalTransform), row.get(Transform), entityWorld, 0);
    if (
      this.compiled !== undefined &&
      isMirroredWorldMatrix(entityWorld) !== this.trackedMirroredEntities.has(entity)
    ) {
      this.visitUpsertRow(this.compiled.world, row);
      return;
    }
    this.lodSync.updateEntityWorld(entity, entityWorld);
    this.slots.markTransform(entity);
  }

  private visitTransformRow(row: Parameters<Parameters<RenderableQuery['forEach']>[0]>[0]): void {
    const entity = row.entity;
    if (this.slots.isTransformHandled(entity)) return;
    if (
      this.activeVisibility !== undefined &&
      this.activeVisibility.effective(entity) === 'hidden'
    ) {
      return;
    }
    if (this.lodSync.hasEntity(entity)) {
      this.updateLodTransform(row);
      return;
    }
    const instRange = this.trackedInstanceRanges.get(entity);
    if (instRange !== undefined) {
      this.updateInstanceTransforms(row, instRange);
      return;
    }
    const subCount = this.trackedSubmeshCounts.get(entity);
    if (subCount === undefined || subCount <= 0) return;
    this.ensureDirtyCapacity(this.dirtyCount + subCount);
    const baseOffset = this.dirtyCount * 16;
    writePoseMatrixAt(row.get(GlobalTransform), row.get(Transform), this.dirtyMatrices, baseOffset);
    if (
      isMirroredWorldMatrix(this.dirtyMatrices, baseOffset) !==
        this.trackedMirroredEntities.has(entity) &&
      this.compiled !== undefined
    ) {
      this.visitUpsertRow(this.compiled.world, row);
      return;
    }
    const spriteMeta = this.trackedSpriteTransformMeta.get(entity);
    if (spriteMeta !== undefined) {
      if (!spriteMeta.bakePivotInMesh) {
        applyLocalPivotOffset(this.dirtyMatrices, baseOffset, spriteMeta.pivotX, spriteMeta.pivotY);
      }
      applySpriteLayerZBias(this.dirtyMatrices, baseOffset, spriteMeta.layerValue);
    }
    const packed = this.meshIdRanges.get(entity);
    if (packed === undefined) return;
    const baseId = Math.floor(packed / MESH_RANGE_CLASS_RADIX);
    this.dirtyIds[this.dirtyCount] = baseId;
    for (let s = 1; s < subCount; s++) {
      const dst = (this.dirtyCount + s) * 16;
      this.dirtyMatrices.copyWithin(dst, baseOffset, baseOffset + 16);
      this.dirtyIds[this.dirtyCount + s] = baseId + s;
    }
    this.dirtyCount += subCount;
    this.slots.markTransform(entity);
    if (spriteMeta === undefined) this.slots.rememberPlain(entity, baseId, subCount);
  }

  extractSubsurfaceProfiles(world: World): readonly SubsurfaceProfileEntry[] {
    return extractWorldSubsurfaceProfiles(world);
  }
}

export function createEcsSceneSource(
  renderer: KernelStandardSceneRenderer,
  options?: EcsSceneSourceOptions,
): Result<EcsSceneSource, KernelError> {
  return EcsSceneSource.create(renderer, options);
}
