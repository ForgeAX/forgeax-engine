import type { SceneShaderSource } from '../kernel/forward-pass-variant.js';
// Partitioned SceneSource primitive for multi-frontend convergence on KernelStandardSceneRenderer.
// Allows peer frontends (e.g. Native ECS and Three.js Direct) to publish incremental FXK1 SceneDeltas
// into the same Rust RenderKernel 4-BGL scene store without colliding on RenderObjectId, resource keys,
// skin joint palettes, or ScenePublication revisions, and without ever deleting another source's objects.

import type { KernelAssetApi, KernelSamplerDesc } from './kernel-interfaces.js';
import type {
  BufferId,
  MaterialId,
  MeshId,
  RenderObjectId,
  SamplerId,
  ShaderProgramId,
  TextureId,
} from './kernel-primitives.js';
import { type KernelError, kernelErr, ok, type Result } from './kernel-primitives.js';
import type {
  KernelResourceKey,
  KernelStandardCustomShaderOptions,
  KernelStandardLightInput,
  KernelStandardMaterialCustomBinding,
  KernelStandardMaterialInput,
  KernelStandardMeshInput,
  KernelStandardRenderObjectInput,
  KernelStandardSubmeshInput,
  KernelStandardTextureInput,
  KernelTextureRegionUpdateInput,
  KernelUniformFallbackDraw,
} from './pipeline-types.js';
import {
  INSTANCES_FLAG_WRITE_INSTANCE_INDEX,
  type SceneDeltaWriter,
  type SceneInstancedBatchInput,
} from './scene-delta.js';
import {
  KernelSceneObjects,
  type MutableTranslucencyCountAccumulator,
  type SceneObjectRecord,
  sceneObjectFlags,
} from './scene-objects.js';

function encodeIncrementalParamZ(obj: KernelStandardRenderObjectInput): number {
  const skinLocal = obj.skinInLocalSpace === true || obj.skinAffinePoint === true;
  const noRecvShadow = obj.receiveShadow === false;
  const base = noRecvShadow ? (skinLocal ? 2 : -1) : skinLocal ? 1 : 0;
  if (obj.drawParams === undefined || noRecvShadow || skinLocal) return base;
  return obj.drawParams[6] ?? base;
}

interface CachedMaterialBindingInstanceState {
  readonly baseScopedKey: KernelResourceKey;
  readonly baseRevision: number;
  readonly materialId: MaterialId;
  readonly preserveBaseSlots: ReadonlySet<number> | undefined;
  readonly rawBindings: readonly KernelStandardMaterialCustomBinding[];
}

function hasConcreteMaterialCustomBinding(binding: KernelStandardMaterialCustomBinding): boolean {
  if (binding.kind === 'texture') {
    return binding.textureId !== undefined || binding.textureKey !== undefined;
  }
  if (binding.kind === 'sampler') {
    return binding.samplerId !== undefined || binding.samplerKey !== undefined;
  }
  if (binding.kind === 'buffer') {
    return binding.bufferId !== undefined;
  }
  return binding.externalId !== undefined;
}

function sameMaterialCustomBindingEntry(
  left: KernelStandardMaterialCustomBinding,
  right: KernelStandardMaterialCustomBinding,
): boolean {
  if (left.binding !== right.binding || left.kind !== right.kind) return false;
  if (left.kind === 'texture' && right.kind === 'texture') {
    return (
      left.textureId === right.textureId &&
      left.textureKey === right.textureKey &&
      left.cubeView === right.cubeView
    );
  }
  if (left.kind === 'sampler' && right.kind === 'sampler') {
    return left.samplerId === right.samplerId && left.samplerKey === right.samplerKey;
  }
  if (left.kind === 'buffer' && right.kind === 'buffer') {
    return (
      left.bufferId === right.bufferId && left.offset === right.offset && left.size === right.size
    );
  }
  return (
    left.kind === 'external-texture' &&
    right.kind === 'external-texture' &&
    left.externalId === right.externalId
  );
}

function sameMaterialCustomBindings(
  left: readonly KernelStandardMaterialCustomBinding[],
  right: readonly KernelStandardMaterialCustomBinding[],
): boolean {
  if (left === right) return true;
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index++) {
    const leftEntry = left[index];
    const rightEntry = right[index];
    if (
      leftEntry === undefined ||
      rightEntry === undefined ||
      !sameMaterialCustomBindingEntry(leftEntry, rightEntry)
    ) {
      return false;
    }
  }
  return true;
}

function sameSlotSet(
  left: ReadonlySet<number> | undefined,
  right: ReadonlySet<number> | undefined,
): boolean {
  if (left === right) return true;
  if (left === undefined || right === undefined || left.size !== right.size) return false;
  for (const slot of left) {
    if (!right.has(slot)) return false;
  }
  return true;
}

function mergeMaterialCustomBindings(
  baseBindings: readonly KernelStandardMaterialCustomBinding[] | undefined,
  scopedOverrides: readonly KernelStandardMaterialCustomBinding[],
  preserveBaseSlots: ReadonlySet<number> | undefined,
): readonly KernelStandardMaterialCustomBinding[] {
  if (baseBindings === undefined || baseBindings.length === 0) return scopedOverrides;
  const overrideSlotSet = new Set<number>();
  for (const entry of scopedOverrides) overrideSlotSet.add(entry.binding);

  const merged: KernelStandardMaterialCustomBinding[] = [];
  const keptBaseSlots = new Set<number>();
  for (const baseEntry of baseBindings) {
    const keepUnmentioned = !overrideSlotSet.has(baseEntry.binding);
    const keepAuthored =
      preserveBaseSlots?.has(baseEntry.binding) === true &&
      hasConcreteMaterialCustomBinding(baseEntry);
    if (keepUnmentioned || keepAuthored) {
      merged.push(baseEntry);
      keptBaseSlots.add(baseEntry.binding);
    }
  }
  for (const overrideEntry of scopedOverrides) {
    if (!keptBaseSlots.has(overrideEntry.binding)) {
      merged.push(overrideEntry);
    }
  }
  return merged;
}

export interface KernelSceneSourceSyncMeta {
  readonly hasTransparent: boolean;
  readonly skinnedObjectCount?: number | undefined;
  readonly fallbackDraws?: readonly KernelUniformFallbackDraw[] | undefined;
  readonly shadowCastersChanged?: boolean | undefined;
  readonly upserts?: number | undefined;
  readonly dirtyTransforms?: number | undefined;
  readonly removed?: number | undefined;
}

export interface KernelSceneSourceCommitOptions {
  readonly elapsedSeconds?: number | undefined;
  readonly deltaSeconds?: number | undefined;
  readonly sortConfigBits?: number | undefined;
  readonly lights?: readonly KernelStandardLightInput[] | undefined;
  readonly meta?: KernelSceneSourceSyncMeta | undefined;
  /**
   * When true and the backing kernel supports non-blocking pipelined submission, stages the
   * encoded `SceneDelta` in memory for coalescing into the immediately following
   * `submitExternalSceneFrameAsync` call instead of performing a synchronous `commitSceneDelta` RPC.
   */
  readonly deferCommit?: boolean | undefined;
}

export interface KernelSceneSourceIncrementalInput {
  /** With this offset, supply both upserts and transform batches in absolute
   * coordinates for a single 4BGL view. Publish the full set on entry and
   * exit. The source shifts retained rows before it applies object edits. */
  readonly preViewTranslation?: readonly [number, number, number] | undefined;
  readonly upserts?: readonly KernelStandardRenderObjectInput[] | undefined;
  readonly removedEntityIds?: readonly number[] | undefined;
  readonly dirtyTransformEntityIds?: ArrayLike<number> | undefined;
  readonly dirtyTransformMatrices?: Float32Array | undefined;
  readonly dirtyTransformCount?: number | undefined;
  readonly lights?: readonly KernelStandardLightInput[] | undefined;
  readonly elapsedSeconds?: number | undefined;
  readonly deltaSeconds?: number | undefined;
  readonly sortConfigBits?: number | undefined;
}

export interface KernelSceneSourceHost {
  readonly assetApi: KernelAssetApi;
  readonly supportsScene4Bgl: boolean;
  readonly supportsForwardExtras?: boolean | undefined;
  readonly supportsSplitVertexStreams?: boolean | undefined;
  allocateRenderObjectId(): RenderObjectId;
  allocateSkinRange(jointCount: number): number;
  releaseSkinRange(offset: number, jointCount: number): void;
  getSceneRevision(): number;
  bumpShadowCastersRevision(): void;
  commitPartitionedDelta(
    write: (writer: SceneDeltaWriter) => void,
    options?: {
      readonly elapsedSeconds?: number | undefined;
      readonly deltaSeconds?: number | undefined;
      readonly sortConfigBits?: number | undefined;
      readonly lights?: readonly KernelStandardLightInput[] | undefined;
      readonly shadowCastersChanged?: boolean | undefined;
      readonly deferCommit?: boolean | undefined;
    },
  ): Result<boolean, KernelError>;
  resolveObjectBinding(
    meshKey: KernelResourceKey,
    materialKey: KernelResourceKey,
    skinKey: KernelResourceKey | undefined,
  ):
    | {
        readonly meshId: MeshId;
        readonly materialId: MaterialId;
        readonly skinned: boolean;
        readonly transparent: boolean;
        readonly masked: boolean;
        readonly queue: number;
        readonly hasTransmission?: boolean | undefined;
        readonly hasCustomShadow?: boolean | undefined;
        readonly nonSurfaceTopology?: boolean | undefined;
        readonly boundsMin: readonly [number, number, number];
        readonly boundsMax: readonly [number, number, number];
        readonly skinSlotFromKey: number;
      }
    | undefined;
  collectFallbackDrawForObject(
    obj: KernelStandardRenderObjectInput,
    meshKey: KernelResourceKey,
    materialKey: KernelResourceKey,
    skinKey?: KernelResourceKey | undefined,
  ): KernelUniformFallbackDraw | undefined;
  ensureMesh(input: KernelStandardMeshInput): Result<MeshId, KernelError>;
  setMeshExternalVertexBuffer?(
    key: KernelResourceKey,
    bufferId: BufferId | undefined,
  ): Result<void, KernelError>;
  setMeshBounds?(
    key: KernelResourceKey,
    boundsMin: readonly [number, number, number],
    boundsMax: readonly [number, number, number],
  ): void;
  ensureTexture(input: KernelStandardTextureInput): Result<TextureId, KernelError>;
  updateTextureRegion?(
    key: KernelResourceKey,
    region: KernelTextureRegionUpdateInput,
  ): Result<boolean, KernelError>;
  ensureExternalImageTexture?(input: {
    readonly key: KernelResourceKey;
    readonly source: unknown;
    readonly width: number;
    readonly height: number;
    readonly format?: GPUTextureFormat | undefined;
    readonly mipLevels?: number | undefined;
    readonly flipY?: boolean | undefined;
    readonly premultipliedAlpha?: boolean | undefined;
    readonly label?: string | undefined;
  }): Result<{ readonly textureId: TextureId; readonly recreated: boolean }, KernelError>;
  ensureSampler(key: KernelResourceKey, desc: KernelSamplerDesc): Result<SamplerId, KernelError>;
  ensureMaterial(input: KernelStandardMaterialInput): Result<MaterialId, KernelError>;
  ensureMaterialWithParams(
    input: KernelStandardMaterialInput,
    params: Float32Array,
  ): Result<MaterialId, KernelError>;
  updateMaterialExtraParams?(key: KernelResourceKey, extraParams: Float32Array): boolean;
  getMaterialRecord?(key: KernelResourceKey):
    | {
        readonly queue: number;
        readonly revision?: number | undefined;
        readonly input?: KernelStandardMaterialInput | undefined;
        readonly params?: Float32Array | undefined;
      }
    | undefined;
  registerCustomShader(
    key: KernelResourceKey,
    code: SceneShaderSource,
    options?: KernelStandardCustomShaderOptions,
  ): Result<ShaderProgramId, KernelError>;
  removeCustomShader?(key: KernelResourceKey): boolean;
  getCustomShaderCode?(key: KernelResourceKey): string | undefined;
  setSkinPalette(
    skinKey: KernelResourceKey,
    matrices: Float32Array,
    jointCount?: number,
    encoding?: 'linear',
  ): number;
  registerMeshClusterLod?(
    key: KernelResourceKey,
    tables: import('./cluster-lod/cluster-lod-types.js').ClusterLodAssetTables,
  ): {
    readonly ok: boolean;
    readonly reason?:
      | import('./cluster-lod/cluster-lod-types.js').ClusterLodRejectionReason
      | undefined;
    readonly detail?: string | undefined;
  };
  unregisterMeshClusterLod?(key: KernelResourceKey): void;
  hasMeshClusterLod?(key: KernelResourceKey): boolean;
  removeMesh(key: KernelResourceKey): void;
  /** Rewrite an existing mesh's vertex bytes in place; `ok(false)` when the mesh or backend path is absent. */
  updateMeshVertices(
    key: KernelResourceKey,
    vertices: Float32Array,
    bounds?: {
      readonly boundsMin: readonly [number, number, number];
      readonly boundsMax: readonly [number, number, number];
    },
  ): Result<boolean, KernelError>;
  updateMeshIndices?(
    key: KernelResourceKey,
    indexBytes: Uint8Array,
    byteOffset?: number,
  ): Result<boolean, KernelError>;
  updateMeshSubmeshes?(
    key: KernelResourceKey,
    submeshes: readonly KernelStandardSubmeshInput[],
  ): Result<boolean, KernelError>;
  removeMaterial(key: KernelResourceKey): void;
  removeTexture(key: KernelResourceKey): void;
  removeSampler(key: KernelResourceKey): void;
  unregisterSceneSource(namespace: string): void;
}

/**
 * Isolated scene partition bound to a shared `KernelStandardSceneRenderer`.
 * Owns its own `RenderObjectId` subset, scoped resource keys, and incremental `SceneDelta` commits.
 */
export class KernelSceneSource {
  readonly namespace: string;
  private readonly host: KernelSceneSourceHost;
  private readonly ownedObjectIds = new Set<RenderObjectId>();
  private readonly ownedMeshKeys = new Set<KernelResourceKey>();
  private readonly ownedMaterialKeys = new Set<KernelResourceKey>();
  private readonly bindingInstanceStates = new Map<string, CachedMaterialBindingInstanceState>();
  private readonly ownedTextureKeys = new Set<KernelResourceKey>();
  private readonly ownedSamplerKeys = new Set<KernelResourceKey>();
  private readonly ownedShaderKeys = new Set<KernelResourceKey>();
  private readonly ownedSkinRanges: { readonly offset: number; readonly jointCount: number }[] = [];
  private readonly objects: KernelSceneObjects;
  private readonly translatedModel = new Float32Array(16);
  private readonly translatedShadowBounds = new Float32Array(16);
  private readonly retiredFallbackMeshes = new Set<MeshId>();
  private readonly fallbackDrawsByEntity = new Map<number, KernelUniformFallbackDraw>();
  private isDisposed = false;
  private hasTransparentObjects = false;
  private hasExternalTransparentMeta = false;
  private lodFadeUsed = false;
  private skinnedObjectsCount = 0;
  private currentFallbackDraws: readonly KernelUniformFallbackDraw[] = [];
  private readonly instancedCounts = new Map<number, number>();
  private readonly pendingInstancedBatches: SceneInstancedBatchInput[] = [];
  private identityMatricesCache = new Float32Array(0);

  constructor(namespace: string, host: KernelSceneSourceHost) {
    this.namespace = namespace;
    this.host = host;
    this.objects = new KernelSceneObjects(
      () => this.allocateObjectId(),
      (id) => this.releaseObjectId(id),
    );
  }

  get disposed(): boolean {
    return this.isDisposed;
  }

  get assetApi(): KernelAssetApi {
    return this.host.assetApi;
  }

  get supportsScene4Bgl(): boolean {
    return this.host.supportsScene4Bgl;
  }

  get supportsForwardExtras(): boolean {
    return this.host.supportsForwardExtras ?? this.host.supportsScene4Bgl;
  }

  get ownedObjectCount(): number {
    return this.ownedObjectIds.size;
  }

  getObjectId(entityId: number): number | undefined {
    return this.objects.getObjectId(entityId);
  }

  getEntityIdForObjectId(objectId: number): number | undefined {
    return this.objects.getEntityIdForObjectId(objectId);
  }

  get hasTransparent(): boolean {
    this.pruneRetiredFallbackDraws();
    return this.hasTransparentObjects;
  }

  /**
   * True when this source declared `hasTransparent: true` via raw `commitSceneDelta` / `updateSyncMeta`
   * without populating `KernelSceneObjects` (e.g. `RetainedSceneSync`), so per-view visibility must
   * consult backend `KernelCullSummary` rather than tracked rows alone.
   */
  get hasUntrackedTransparent(): boolean {
    this.pruneRetiredFallbackDraws();
    return this.hasExternalTransparentMeta;
  }

  /** True when this source owns any tracked transparent or SLW rows in `KernelSceneObjects`. */
  get hasTrackedTransparent(): boolean {
    return !this.isDisposed && this.objects.transparent > 0;
  }

  accumulateVisibleTranslucencyCounts(
    planes24: Float32Array,
    layerMask: number,
    out: MutableTranslucencyCountAccumulator,
  ): void {
    if (this.isDisposed || this.objects.transparent === 0) return;
    this.objects.accumulateVisibleTranslucencyCounts(planes24, layerMask, out, (entityId) =>
      this.instancedCounts.has(entityId),
    );
  }

  get hasLodFade(): boolean {
    return this.lodFadeUsed;
  }

  get skinnedObjectCount(): number {
    return this.skinnedObjectsCount;
  }

  /** Resource retirement can precede the entity delta on the uniform path.
   * Batch retirements so a scene teardown does not scan every draw per mesh. */
  retireFallbackMesh(id: MeshId): void {
    if (this.currentFallbackDraws.length || this.fallbackDrawsByEntity.size) {
      this.retiredFallbackMeshes.add(id);
    }
  }

  private pruneRetiredFallbackDraws(): void {
    const retired = this.retiredFallbackMeshes;
    if (!retired.size) return;
    for (const [entity, draw] of this.fallbackDrawsByEntity) {
      if (retired.has(draw.meshId)) this.fallbackDrawsByEntity.delete(entity);
    }
    const kept = this.currentFallbackDraws.filter((draw) => !retired.has(draw.meshId));
    retired.clear();
    if (kept.length === this.currentFallbackDraws.length) return;
    this.currentFallbackDraws = kept;
    this.hasTransparentObjects = kept.some((draw) => draw.transparent);
    this.hasExternalTransparentMeta = false;
    this.host.bumpShadowCastersRevision();
  }

  /** A failed or retired binding still needs a full upsert on the next edit. */
  hasFallbackDraw(rowId: number): boolean {
    const draw = this.fallbackDrawsByEntity.get(rowId);
    return draw !== undefined && !this.retiredFallbackMeshes.has(draw.meshId);
  }

  get fallbackDraws(): readonly KernelUniformFallbackDraw[] {
    this.pruneRetiredFallbackDraws();
    return this.currentFallbackDraws;
  }

  get supportsSplitVertexStreams(): boolean {
    return this.host.supportsSplitVertexStreams === true;
  }

  get sceneRevision(): number {
    return this.host.getSceneRevision();
  }

  private recoveryCount = 0;

  get recoveryRevision(): number {
    return this.recoveryCount;
  }

  get internalObjects(): KernelSceneObjects {
    return this.objects;
  }

  mirrorObjectWorld(objectId: number, matrix: ArrayLike<number>, writer?: SceneDeltaWriter): void {
    this.objects.mirrorWorldByObjectId(objectId, matrix, writer);
  }

  updateRowTint(
    objectId: number,
    r: number,
    g: number,
    b: number,
    a: number,
    writer: SceneDeltaWriter,
  ): boolean {
    return this.objects.updateRowTintByObjectId(objectId, r, g, b, a, writer);
  }

  /** Re-binds mesh/material handles and re-commits all tracked partition rows after device-loss recovery. */
  replayAfterRecovery(): void {
    this.recoveryCount += 1;
    if (this.isDisposed || !this.host.supportsScene4Bgl || this.objects.rows.size === 0) return;
    this.objects.begin();
    for (const row of this.objects.rows.values()) {
      const meshKey = this.resolveResourceKey(row.meshKey, this.ownedMeshKeys);
      const matKey = this.resolveResourceKey(row.materialKey, this.ownedMaterialKeys);
      const binding = this.host.resolveObjectBinding(meshKey, matKey, undefined);
      if (binding !== undefined) {
        row.meshId = binding.meshId;
        row.materialId = binding.materialId;
        row.queue = binding.queue;
      }
      this.objects.upserts.push(row);
    }
    if (this.objects.upserts.length > 0) {
      this.host.commitPartitionedDelta((w) => this.objects.write(w));
    }
  }

  /** Re-resolves material IDs for tracked objects whose materials were rebound on the host. */
  rebindMaterials(keys: ReadonlySet<KernelResourceKey>, writer: SceneDeltaWriter): void {
    if (this.isDisposed || !this.host.supportsScene4Bgl || keys.size === 0) return;
    this.objects.begin();
    for (const row of this.objects.rows.values()) {
      const matKey = this.resolveResourceKey(row.materialKey, this.ownedMaterialKeys);
      if (!keys.has(matKey)) continue;
      const meshKey = this.resolveResourceKey(row.meshKey, this.ownedMeshKeys);
      const binding = this.host.resolveObjectBinding(meshKey, matKey, undefined);
      if (binding === undefined || row.materialId === binding.materialId) continue;
      row.materialId = binding.materialId;
      this.objects.upserts.push(row);
    }
    if (this.objects.upserts.length > 0) this.objects.write(writer);
  }

  /** Resolve the same scoped assets as a visible row, without allocating an object or a skin. */
  prepareSurfacePipelines(
    meshKey: KernelResourceKey,
    primary: KernelResourceKey,
    extra?: readonly KernelResourceKey[],
  ): void {
    if (this.isDisposed || !this.host.supportsScene4Bgl || !this.assetApi.prewarmSurfacePipeline)
      return;
    const mesh = this.resolveResourceKey(meshKey, this.ownedMeshKeys);
    const count = 1 + (extra?.length ?? 0);
    for (let pass = 0; pass < count; pass++) {
      const key = pass === 0 ? primary : extra?.[pass - 1];
      if (!key) continue;
      const material = this.resolveResourceKey(key, this.ownedMaterialKeys);
      const binding = this.host.resolveObjectBinding(mesh, material, undefined);
      if (binding && !binding.nonSurfaceTopology) {
        this.assetApi.prewarmSurfacePipeline(binding.meshId, binding.materialId, binding.queue);
      }
    }
  }

  scopeKey(localKey: KernelResourceKey): string {
    return `${this.namespace}:${localKey}`;
  }

  /** Match a CCW prepass to the actual material variant admitted for this scene row. */
  getObjectCullMode(entityId: number): 'back' | 'front' | 'none' | undefined {
    const row = this.objects.rows.get(entityId);
    if (!row || !this.host.getMaterialRecord) return undefined;
    const key = this.resolveResourceKey(row.materialKey, this.ownedMaterialKeys);
    const input = this.host.getMaterialRecord(key)?.input;
    if (!input) return undefined;
    if (input.doubleSided || input.cullMode === 'none') return 'none';
    return (input.cullMode === 'front') !== (input.frontFace === 'cw') ? 'front' : 'back';
  }

  getObjectByObjectId(objectId: number) {
    return this.objects.getByObjectId(objectId);
  }

  allocateObjectId(): RenderObjectId {
    const id = this.host.allocateRenderObjectId();
    this.ownedObjectIds.add(id);
    return id;
  }

  releaseObjectId(id: RenderObjectId): void {
    this.ownedObjectIds.delete(id);
  }

  /**
   * Reserves a non-overlapping joint palette range in the shared kernel skin buffer for this source.
   * Returned value is the 0-based joint offset (pass `offset + 1` as 1-based `skinSlot`).
   */
  allocateSkinRange(jointCount: number): number {
    const count = Math.max(1, jointCount | 0);
    const offset = this.host.allocateSkinRange(count);
    this.ownedSkinRanges.push({ offset, jointCount: count });
    return offset;
  }

  releaseSkinRange(offset: number, jointCount: number): void {
    const count = Math.max(1, jointCount | 0);
    const idx = this.ownedSkinRanges.findIndex(
      (r) => r.offset === offset && r.jointCount === count,
    );
    if (idx >= 0) this.ownedSkinRanges.splice(idx, 1);
    if (!this.isDisposed) this.host.releaseSkinRange(offset, count);
  }

  ensureMesh(input: KernelStandardMeshInput): Result<MeshId, KernelError> {
    if (this.isDisposed) return this.disposedError('ensureMesh');
    const scoped = this.scopeKey(input.key);
    const res = this.host.ensureMesh({ ...input, key: scoped });
    if (res.ok) this.ownedMeshKeys.add(scoped);
    return res;
  }

  setMeshExternalVertexBuffer(
    key: KernelResourceKey,
    bufferId: BufferId | undefined,
  ): Result<void, KernelError> {
    if (this.isDisposed) return this.disposedError('setMeshExternalVertexBuffer');
    const scoped = this.scopeKey(key);
    const resolved = this.ownedMeshKeys.has(scoped) ? scoped : key;
    return this.host.setMeshExternalVertexBuffer?.(resolved, bufferId) ?? ok(undefined);
  }

  setMeshBounds(
    key: KernelResourceKey,
    boundsMin: readonly [number, number, number],
    boundsMax: readonly [number, number, number],
  ): void {
    if (this.isDisposed) return;
    const scoped = this.scopeKey(key);
    const resolved = this.ownedMeshKeys.has(scoped) ? scoped : key;
    this.host.setMeshBounds?.(resolved, boundsMin, boundsMax);
  }

  ensureTexture(input: KernelStandardTextureInput): Result<TextureId, KernelError> {
    if (this.isDisposed) return this.disposedError('ensureTexture');
    const scoped = this.scopeKey(input.key);
    const res = this.host.ensureTexture({ ...input, key: scoped });
    if (res.ok) this.ownedTextureKeys.add(scoped);
    return res;
  }

  updateTextureRegion(
    key: KernelResourceKey,
    region: KernelTextureRegionUpdateInput,
  ): Result<boolean, KernelError> {
    if (this.isDisposed) return this.disposedError('updateTextureRegion');
    if (this.host.updateTextureRegion === undefined) return ok(false);
    const scoped = this.scopeKey(key);
    const resolved = this.ownedTextureKeys.has(scoped) ? scoped : key;
    return this.host.updateTextureRegion(resolved, region);
  }

  ensureExternalImageTexture(input: {
    readonly key: KernelResourceKey;
    readonly source: unknown;
    readonly width: number;
    readonly height: number;
    readonly format?: GPUTextureFormat | undefined;
    readonly mipLevels?: number | undefined;
    readonly flipY?: boolean | undefined;
    readonly premultipliedAlpha?: boolean | undefined;
    readonly label?: string | undefined;
  }): Result<{ readonly textureId: TextureId; readonly recreated: boolean }, KernelError> {
    if (this.isDisposed) return this.disposedError('ensureExternalImageTexture');
    if (this.host.ensureExternalImageTexture === undefined) {
      return kernelErr(
        'kernel-capability-unsupported',
        'KernelSceneSource.ensureExternalImageTexture',
        'external image texture upload support',
        'host does not implement ensureExternalImageTexture',
      );
    }
    const scoped = this.scopeKey(input.key);
    const res = this.host.ensureExternalImageTexture({ ...input, key: scoped });
    if (res.ok) this.ownedTextureKeys.add(scoped);
    return res;
  }

  ensureSampler(key: KernelResourceKey, desc: KernelSamplerDesc): Result<SamplerId, KernelError> {
    if (this.isDisposed) return this.disposedError('ensureSampler');
    const scoped = this.scopeKey(key);
    const res = this.host.ensureSampler(scoped, desc);
    if (res.ok) this.ownedSamplerKeys.add(scoped);
    return res;
  }

  ensureMaterial(input: KernelStandardMaterialInput): Result<MaterialId, KernelError> {
    if (this.isDisposed) return this.disposedError('ensureMaterial');
    const scoped = this.scopeKey(input.key);
    const res = this.host.ensureMaterial(this.scopeMaterialInput(input, scoped));
    if (res.ok) this.ownedMaterialKeys.add(scoped);
    return res;
  }

  ensureMaterialWithParams(
    input: KernelStandardMaterialInput,
    params: Float32Array,
  ): Result<MaterialId, KernelError> {
    if (this.isDisposed) return this.disposedError('ensureMaterialWithParams');
    const scoped = this.scopeKey(input.key);
    const res = this.host.ensureMaterialWithParams(this.scopeMaterialInput(input, scoped), params);
    if (res.ok) this.ownedMaterialKeys.add(scoped);
    return res;
  }

  updateMaterialExtraParams(key: KernelResourceKey, extraParams: Float32Array): boolean {
    if (this.isDisposed || !this.host.updateMaterialExtraParams) return false;
    return this.host.updateMaterialExtraParams(this.scopeKey(key), extraParams);
  }

  getMaterialRecord(key: KernelResourceKey): { readonly queue: number } | undefined {
    if (this.isDisposed || !this.host.getMaterialRecord) return undefined;
    return this.host.getMaterialRecord(this.scopeKey(key));
  }

  /**
   * Derives or updates a material instance (`instanceKey`) from an existing material (`baseKey`)
   * on this scene source with per-instance `customBindings`, while preserving `baseKey`'s shader,
   * render state, packed parameters, unmentioned custom binding slots, and any concrete base slots
   * listed in `preserveBaseSlots`.
   */
  ensureMaterialBindingInstance(
    baseKey: KernelResourceKey,
    instanceKey: KernelResourceKey,
    customBindings: readonly KernelStandardMaterialCustomBinding[],
    preserveBaseSlots?: ReadonlySet<number>,
  ): Result<MaterialId, KernelError> {
    if (this.isDisposed) return this.disposedError('ensureMaterialBindingInstance');
    const resolvedBaseKey = this.resolveResourceKey(baseKey, this.ownedMaterialKeys);
    const baseRecord = this.host.getMaterialRecord?.(resolvedBaseKey);
    if (baseRecord?.input === undefined) {
      return kernelErr(
        'kernel-handle-invalid',
        'KernelSceneSource.ensureMaterialBindingInstance',
        'existing material record with input',
        `base material '${String(baseKey)}' is not registered on host`,
      );
    }
    const scopedInstanceKey = this.scopeKey(instanceKey);
    const baseRevision = baseRecord.revision ?? 0;
    const cached = this.bindingInstanceStates.get(scopedInstanceKey);
    if (
      cached !== undefined &&
      cached.baseScopedKey === resolvedBaseKey &&
      cached.baseRevision === baseRevision &&
      sameSlotSet(cached.preserveBaseSlots, preserveBaseSlots) &&
      sameMaterialCustomBindings(cached.rawBindings, customBindings)
    ) {
      return ok(cached.materialId);
    }
    const scopedOverrides = this.scopeCustomBindings(customBindings);
    const mergedBindings = mergeMaterialCustomBindings(
      baseRecord.input.customBindings,
      scopedOverrides,
      preserveBaseSlots,
    );
    const mergedInput: KernelStandardMaterialInput = {
      ...baseRecord.input,
      key: scopedInstanceKey,
      customBindings: mergedBindings,
    };
    const res =
      baseRecord.params !== undefined
        ? this.host.ensureMaterialWithParams(mergedInput, baseRecord.params)
        : this.host.ensureMaterial(mergedInput);
    if (!res.ok) return res;
    this.ownedMaterialKeys.add(scopedInstanceKey);
    const syncedRevision =
      scopedInstanceKey === resolvedBaseKey
        ? (this.host.getMaterialRecord?.(scopedInstanceKey)?.revision ?? baseRevision)
        : baseRevision;
    this.bindingInstanceStates.set(scopedInstanceKey, {
      baseScopedKey: resolvedBaseKey,
      baseRevision: syncedRevision,
      materialId: res.value,
      preserveBaseSlots,
      rawBindings: customBindings,
    });
    return res;
  }

  registerCustomShader(
    key: KernelResourceKey,
    code: SceneShaderSource,
    options?: KernelStandardCustomShaderOptions,
  ): Result<ShaderProgramId, KernelError> {
    if (this.isDisposed) return this.disposedError('registerCustomShader');
    const scoped = this.scopeKey(key);
    const res = this.host.registerCustomShader(scoped, code, options);
    if (res.ok) this.ownedShaderKeys.add(scoped);
    return res;
  }

  removeCustomShader(key: KernelResourceKey): boolean {
    const scoped = this.scopeKey(key);
    if (!this.ownedShaderKeys.has(scoped) || !this.host.removeCustomShader?.(scoped)) return false;
    this.ownedShaderKeys.delete(scoped);
    return true;
  }

  getCustomShaderCode(key: KernelResourceKey): string | undefined {
    if (this.isDisposed) return undefined;
    return this.host.getCustomShaderCode?.(this.scopeKey(key));
  }

  setSkinPalette(
    skinKey: KernelResourceKey,
    matrices: Float32Array,
    jointCount?: number,
    encoding?: 'linear',
  ): number {
    if (this.isDisposed) return 0;
    return this.host.setSkinPalette(this.scopeKey(skinKey), matrices, jointCount, encoding);
  }

  /**
   * Rewrite the vertices of a mesh this source owns without replacing its GPU identity.
   * The byte length must match the mesh created by `ensureMesh`.
   */
  updateMeshVertices(
    key: KernelResourceKey,
    vertices: Float32Array,
    bounds?: {
      readonly boundsMin: readonly [number, number, number];
      readonly boundsMax: readonly [number, number, number];
    },
  ): Result<boolean, KernelError> {
    if (this.isDisposed) return this.disposedError('updateMeshVertices');
    const scoped = this.scopeKey(key);
    if (!this.ownedMeshKeys.has(scoped)) return ok(false);
    return this.host.updateMeshVertices(scoped, vertices, bounds);
  }

  registerMeshClusterLod(
    key: KernelResourceKey,
    tables: import('./cluster-lod/cluster-lod-types.js').ClusterLodAssetTables,
  ): {
    readonly ok: boolean;
    readonly reason?:
      | import('./cluster-lod/cluster-lod-types.js').ClusterLodRejectionReason
      | undefined;
    readonly detail?: string | undefined;
  } {
    if (this.isDisposed) return { ok: false, detail: 'scene source disposed' };
    const scoped = this.scopeKey(key);
    return (
      this.host.registerMeshClusterLod?.(scoped, tables) ?? {
        ok: false,
        detail: 'host does not support Cluster LOD registration',
      }
    );
  }

  unregisterMeshClusterLod(key: KernelResourceKey): void {
    const scoped = this.scopeKey(key);
    this.host.unregisterMeshClusterLod?.(scoped);
  }

  hasMeshClusterLod(key: KernelResourceKey): boolean {
    const scoped = this.scopeKey(key);
    return this.host.hasMeshClusterLod?.(scoped) === true;
  }

  updateMeshIndices(
    key: KernelResourceKey,
    indexBytes: Uint8Array,
    byteOffset = 0,
  ): Result<boolean, KernelError> {
    if (this.isDisposed) return this.disposedError('updateMeshIndices');
    const scoped = this.scopeKey(key);
    if (!this.ownedMeshKeys.has(scoped) || !this.host.updateMeshIndices) return ok(false);
    return this.host.updateMeshIndices(scoped, indexBytes, byteOffset);
  }

  updateMeshSubmeshes(
    key: KernelResourceKey,
    submeshes: readonly KernelStandardSubmeshInput[],
  ): Result<boolean, KernelError> {
    if (this.isDisposed) return this.disposedError('updateMeshSubmeshes');
    const scoped = this.scopeKey(key);
    if (!this.ownedMeshKeys.has(scoped) || !this.host.updateMeshSubmeshes) return ok(false);
    return this.host.updateMeshSubmeshes(scoped, submeshes);
  }

  removeMesh(key: KernelResourceKey): void {
    const scoped = this.scopeKey(key);
    this.ownedMeshKeys.delete(scoped);
    this.host.removeMesh(scoped);
  }

  removeMaterial(key: KernelResourceKey): void {
    const scoped = this.scopeKey(key);
    this.ownedMaterialKeys.delete(scoped);
    this.bindingInstanceStates.delete(scoped);
    this.host.removeMaterial(scoped);
  }

  removeTexture(key: KernelResourceKey): void {
    const scoped = this.scopeKey(key);
    this.ownedTextureKeys.delete(scoped);
    this.host.removeTexture(scoped);
  }

  removeSampler(key: KernelResourceKey): void {
    const scoped = this.scopeKey(key);
    this.ownedSamplerKeys.delete(scoped);
    this.host.removeSampler(scoped);
  }

  updateSyncMeta(meta: KernelSceneSourceSyncMeta): void {
    this.acceptSyncMeta(meta);
    if (meta.shadowCastersChanged === true) {
      this.host.bumpShadowCastersRevision();
    }
  }

  private acceptSyncMeta(meta: KernelSceneSourceSyncMeta, fromTrackedObjects = false): void {
    this.hasTransparentObjects = meta.hasTransparent;
    this.hasExternalTransparentMeta =
      !fromTrackedObjects &&
      this.host.supportsScene4Bgl &&
      meta.hasTransparent &&
      this.objects.transparent === 0;
    this.skinnedObjectsCount = meta.skinnedObjectCount ?? 0;
    this.currentFallbackDraws = meta.fallbackDraws ?? [];
  }

  commitSceneDelta(
    write: (writer: SceneDeltaWriter) => void,
    options?: KernelSceneSourceCommitOptions,
  ): Result<boolean, KernelError> {
    if (this.isDisposed) return this.disposedError('commitSceneDelta');
    const res = this.host.commitPartitionedDelta(write, {
      elapsedSeconds: options?.elapsedSeconds,
      deltaSeconds: options?.deltaSeconds,
      sortConfigBits: options?.sortConfigBits,
      lights: options?.lights,
      shadowCastersChanged: options?.meta?.shadowCastersChanged,
      deferCommit: options?.deferCommit,
    });
    if (res.ok && options?.meta !== undefined) this.acceptSyncMeta(options.meta);
    return res;
  }

  syncIncremental(
    input: KernelSceneSourceIncrementalInput,
  ): Result<KernelSceneSourceSyncMeta, KernelError> {
    if (this.isDisposed) return this.disposedError('syncIncremental');
    if (!this.host.supportsScene4Bgl) {
      return ok(this.syncIncrementalFallback(input));
    }
    const options = {
      elapsedSeconds: input.elapsedSeconds,
      deltaSeconds: input.deltaSeconds,
      sortConfigBits: input.sortConfigBits,
      lights: input.lights,
      shadowCastersChanged: false,
    };
    let meta: KernelSceneSourceSyncMeta | undefined;
    const result = this.host.commitPartitionedDelta((writer) => {
      // Only consume IDs after older partitions and rejected packets have drained.
      // From here a rejected write is retained by the publication queue with its original IDs.
      meta = this.stageIncremental(input);
      options.shadowCastersChanged = meta.shadowCastersChanged === true;
      this.objects.write(writer);
      for (const batch of this.pendingInstancedBatches) writer.setInstances(batch);
    }, options);
    if (!result.ok) return result;
    // A host without a delta transport may return ok(false) without invoking the writer.
    const accepted = meta ?? this.stageIncremental(input);
    this.acceptSyncMeta(accepted, true);
    return ok(accepted);
  }

  private stageIncremental(input: KernelSceneSourceIncrementalInput): KernelSceneSourceSyncMeta {
    const scene = this.objects;
    scene.begin();
    this.pendingInstancedBatches.length = 0;
    if (input.removedEntityIds !== undefined) {
      for (let i = 0; i < input.removedEntityIds.length; i++) {
        const entityId = input.removedEntityIds[i] as number;
        scene.remove(entityId);
        this.instancedCounts.delete(entityId);
      }
    }
    if (input.preViewTranslation) scene.rebaseView(input.preViewTranslation);
    if (input.upserts !== undefined) {
      for (let i = 0; i < input.upserts.length; i++) {
        this.upsertIncrementalObject(
          input.upserts[i] as KernelStandardRenderObjectInput,
          input.preViewTranslation,
        );
      }
    }
    const ids = input.dirtyTransformEntityIds;
    const mats = input.dirtyTransformMatrices;
    const count = input.dirtyTransformCount ?? 0;
    if (ids !== undefined && mats !== undefined && count > 0) {
      scene.moveBatch(ids, mats, count, input.preViewTranslation !== undefined);
    }
    const shadowCastersChanged =
      scene.upserts.length > 0 ||
      scene.removed.length > 0 ||
      scene.transforms.length > 0 ||
      (scene.drawParams.length > 0 &&
        (scene.staticShadowChanges.hasChanges || scene.dynamicShadowChanges.hasChanges)) ||
      scene.skinned > 0;
    return {
      hasTransparent: scene.transparent > (this.host.supportsScene4Bgl ? scene.waterSlw : 0),
      skinnedObjectCount: scene.skinned,
      shadowCastersChanged,
      upserts: scene.upserts.length,
      dirtyTransforms: scene.transforms.length,
      removed: scene.removed.length,
    };
  }

  dispose(): void {
    if (this.isDisposed) return;
    this.isDisposed = true;
    const toRemove = Array.from(this.ownedObjectIds);
    this.ownedObjectIds.clear();
    this.objects.clear();
    this.instancedCounts.clear();
    this.pendingInstancedBatches.length = 0;
    this.retiredFallbackMeshes.clear();
    this.fallbackDrawsByEntity.clear();
    this.hasTransparentObjects = false;
    this.hasExternalTransparentMeta = false;
    this.skinnedObjectsCount = 0;
    this.currentFallbackDraws = [];
    if (toRemove.length > 0 && this.host.supportsScene4Bgl) {
      this.host.commitPartitionedDelta((writer) => writer.removeObjects(toRemove), {
        shadowCastersChanged: true,
      });
    }
    for (const key of this.ownedMaterialKeys) this.host.removeMaterial(key);
    for (const key of this.ownedMeshKeys) this.host.removeMesh(key);
    for (const key of this.ownedTextureKeys) this.host.removeTexture(key);
    for (const key of this.ownedSamplerKeys) this.host.removeSampler(key);
    for (const key of this.ownedShaderKeys) this.host.removeCustomShader?.(key);
    for (const range of this.ownedSkinRanges) {
      this.host.releaseSkinRange(range.offset, range.jointCount);
    }
    this.ownedSkinRanges.length = 0;
    this.ownedMaterialKeys.clear();
    this.bindingInstanceStates.clear();
    this.ownedMeshKeys.clear();
    this.ownedTextureKeys.clear();
    this.ownedSamplerKeys.clear();
    this.ownedShaderKeys.clear();
    this.host.unregisterSceneSource(this.namespace);
  }

  private resolveResourceKey(
    key: KernelResourceKey,
    ownedSet: ReadonlySet<KernelResourceKey>,
  ): KernelResourceKey {
    if (ownedSet.size === 0) return key;
    const scoped = this.scopeKey(key);
    return ownedSet.has(scoped) ? scoped : key;
  }

  private scopeCustomBindings(
    bindings: readonly KernelStandardMaterialCustomBinding[],
  ): readonly KernelStandardMaterialCustomBinding[] {
    return bindings.map((binding) => {
      if (binding.kind === 'texture' && binding.textureKey !== undefined) {
        return {
          ...binding,
          textureKey: this.resolveResourceKey(binding.textureKey, this.ownedTextureKeys),
        };
      }
      if (binding.kind === 'sampler' && binding.samplerKey !== undefined) {
        return {
          ...binding,
          samplerKey: this.resolveResourceKey(binding.samplerKey, this.ownedSamplerKeys),
        };
      }
      return binding;
    });
  }

  private scopeExtendedMaps(
    extendedMaps: NonNullable<KernelStandardMaterialInput['extendedMaps']>,
  ): NonNullable<KernelStandardMaterialInput['extendedMaps']> {
    return Object.fromEntries(
      Object.entries(extendedMaps).map(([slotName, entry]) => {
        if (entry === undefined || entry === null || typeof entry !== 'object') {
          return [slotName, entry];
        }
        return [
          slotName,
          {
            ...entry,
            ...(entry.textureKey !== undefined
              ? { textureKey: this.resolveResourceKey(entry.textureKey, this.ownedTextureKeys) }
              : {}),
            ...(entry.samplerKey !== undefined
              ? { samplerKey: this.resolveResourceKey(entry.samplerKey, this.ownedSamplerKeys) }
              : {}),
          },
        ];
      }),
    );
  }

  private scopeCustomShaderKeys(
    input: KernelStandardMaterialInput,
  ): Partial<KernelStandardMaterialInput> {
    const resolveShader = (k: KernelResourceKey | undefined): KernelResourceKey | undefined =>
      k === undefined ? undefined : this.resolveResourceKey(k, this.ownedShaderKeys);
    return {
      ...(input.customShaderKey === undefined
        ? {}
        : { customShaderKey: resolveShader(input.customShaderKey) }),
      ...(input.customShadowShaderKey === undefined
        ? {}
        : { customShadowShaderKey: resolveShader(input.customShadowShaderKey) }),
      ...(input.customGBufferShaderKey === undefined
        ? {}
        : { customGBufferShaderKey: resolveShader(input.customGBufferShaderKey) }),
      ...(input.customDepthPrepassShaderKey === undefined
        ? {}
        : { customDepthPrepassShaderKey: resolveShader(input.customDepthPrepassShaderKey) }),
      ...(input.customScreenShadowShaderKey === undefined
        ? {}
        : { customScreenShadowShaderKey: resolveShader(input.customScreenShadowShaderKey) }),
      ...(input.customDeferredGbufferShaderKey === undefined
        ? {}
        : { customDeferredGbufferShaderKey: resolveShader(input.customDeferredGbufferShaderKey) }),
      ...(input.compactDeferredShaderKey === undefined
        ? {}
        : { compactDeferredShaderKey: resolveShader(input.compactDeferredShaderKey) }),
      ...(input.customDeferredGbufferCompactShaderKey === undefined
        ? {}
        : {
            customDeferredGbufferCompactShaderKey: resolveShader(
              input.customDeferredGbufferCompactShaderKey,
            ),
          }),
      ...(input.customCardCaptureShaderKey === undefined
        ? {}
        : { customCardCaptureShaderKey: resolveShader(input.customCardCaptureShaderKey) }),
      ...(input.customRtHitEvalShaderKey === undefined
        ? {}
        : { customRtHitEvalShaderKey: resolveShader(input.customRtHitEvalShaderKey) }),
    };
  }

  private scopeMaterialInput(
    input: KernelStandardMaterialInput,
    scopedKey: string,
  ): KernelStandardMaterialInput {
    const resolveTex = (k: KernelResourceKey | undefined): KernelResourceKey | undefined =>
      k === undefined ? undefined : this.resolveResourceKey(k, this.ownedTextureKeys);
    const resolveSampler = (k: KernelResourceKey | undefined): KernelResourceKey | undefined =>
      k === undefined ? undefined : this.resolveResourceKey(k, this.ownedSamplerKeys);
    const scopedCustomBindings =
      input.customBindings === undefined
        ? undefined
        : this.scopeCustomBindings(input.customBindings);
    const scopedTextureKeyProps: Record<string, KernelResourceKey | undefined> = {};
    for (const [prop, val] of Object.entries(input)) {
      if (
        val !== undefined &&
        (prop.endsWith('TextureKey') || prop === 'gradientMapKey' || prop === 'albedoTextureKey')
      ) {
        scopedTextureKeyProps[prop] = resolveTex(val as KernelResourceKey);
      }
    }
    const scopedExtendedMaps =
      input.extendedMaps === undefined ? undefined : this.scopeExtendedMaps(input.extendedMaps);
    return {
      ...input,
      ...scopedTextureKeyProps,
      ...this.scopeCustomShaderKeys(input),
      key: scopedKey,
      ...(scopedExtendedMaps === undefined ? {} : { extendedMaps: scopedExtendedMaps }),
      ...(scopedCustomBindings === undefined ? {} : { customBindings: scopedCustomBindings }),
      ...(input.samplerKey === undefined ? {} : { samplerKey: resolveSampler(input.samplerKey) }),
      baseColorTextureKey: resolveTex(input.baseColorTextureKey),
      normalTextureKey: resolveTex(input.normalTextureKey),
      metallicRoughnessTextureKey: resolveTex(input.metallicRoughnessTextureKey),
      emissiveTextureKey: resolveTex(input.emissiveTextureKey),
      occlusionTextureKey: resolveTex(input.occlusionTextureKey),
    };
  }

  private resolveIncrementalObjectQueue(
    baseQueue: number,
    skinned: boolean,
    transparent: boolean,
    hasCustomShadow: boolean | undefined,
  ): number {
    if (!skinned || transparent || hasCustomShadow === true) return baseQueue;
    if (baseQueue >= 2451 && baseQueue <= 2490) return baseQueue;
    if (baseQueue === 2450) return 2490;
    if (baseQueue === 2346 || baseQueue === 2347) return 2489;
    if (baseQueue === 2348) return 2488;
    return Math.max(2451, Math.min(2487, baseQueue));
  }

  private updateIncrementalObjectParams(
    row: import('./scene-objects.js').SceneObjectRecord,
    obj: KernelStandardRenderObjectInput,
    skinSlot: number,
    transparent: boolean,
    skinned: boolean,
    paramZ: number,
  ): void {
    const invChannels =
      obj.lightingChannels === undefined ? 0 : ~(obj.lightingChannels >>> 0) >>> 0;
    const paramX = obj.lodFade ?? 0;
    const encodedSlot = skinSlot !== 0 ? skinSlot : transparent && !skinned ? row.objectId : 0;
    if (paramX !== 0) this.lodFadeUsed = true;
    if (obj.drawParams !== undefined) {
      this.objects.updateParams(
        row,
        obj.drawParams,
        paramZ,
        skinSlot || (obj.drawParams[7] ?? encodedSlot),
        invChannels,
        paramX,
      );
    } else {
      this.objects.updateParams(row, obj.tint, paramZ, encodedSlot, invChannels, paramX);
    }
  }

  private syncIncrementalObjectInstances(
    entityId: number,
    objectId: RenderObjectId,
    obj: KernelStandardRenderObjectInput,
    paramZ: number,
  ): void {
    const desiredInstances =
      obj.instanceCount !== undefined && obj.instanceCount > 1 ? obj.instanceCount | 0 : 0;
    const prevInstances = this.instancedCounts.get(entityId) ?? 0;
    if (desiredInstances > 1) {
      this.instancedCounts.set(entityId, desiredInstances);
      this.pendingInstancedBatches.push({
        objectId,
        instanceCount: desiredInstances,
        ...(obj.instanceParamY === undefined ? {} : { paramY: obj.instanceParamY }),
        paramZ,
        flags: INSTANCES_FLAG_WRITE_INSTANCE_INDEX,
        matrices: this.ensureIdentityMatrices(desiredInstances),
      });
    } else if (prevInstances > 1) {
      this.instancedCounts.delete(entityId);
      this.pendingInstancedBatches.push({
        objectId,
        instanceCount: 0,
        paramZ,
        flags: 0,
      });
    }
  }

  private translateIncrementalInput(
    obj: KernelStandardRenderObjectInput,
    translation: readonly [number, number, number] | undefined,
  ): KernelStandardRenderObjectInput {
    if (!translation) return obj;
    const model = obj.worldMatrix;
    // update() copies the matrix into its own page before we reuse this scratch.
    this.translatedModel.set(model);
    for (let i = 0; i < 3; ++i)
      this.translatedModel[i + 12] = (model[i + 12] ?? 0) + (translation[i] ?? 0);
    const rawBounds = obj.shadowBoundsMatrix;
    if (rawBounds === undefined) return { ...obj, worldMatrix: this.translatedModel };
    for (let k = 0; k < 16; ++k) this.translatedShadowBounds[k] = rawBounds[k] ?? 0;
    for (let i = 0; i < 3; ++i)
      this.translatedShadowBounds[i + 12] = (rawBounds[i + 12] ?? 0) + (translation[i] ?? 0);
    return {
      ...obj,
      worldMatrix: this.translatedModel,
      shadowBoundsMatrix: this.translatedShadowBounds,
    };
  }

  private syncIncrementalRowOrigins(
    row: SceneObjectRecord,
    obj: KernelStandardRenderObjectInput,
    translation: readonly [number, number, number] | undefined,
  ): void {
    if (!translation) {
      if (row.absoluteOrigin) row.absoluteOrigin = undefined;
      if (row.shadowBoundsOrigin) row.shadowBoundsOrigin = undefined;
      return;
    }
    row.absoluteOrigin ??= [0, 0, 0];
    const model = obj.worldMatrix;
    for (let i = 0; i < 3; i++) row.absoluteOrigin[i] = model[i + 12] ?? 0;
    const rawBounds = obj.shadowBoundsMatrix;
    if (rawBounds !== undefined) {
      row.shadowBoundsOrigin ??= [0, 0, 0];
      for (let i = 0; i < 3; i++) row.shadowBoundsOrigin[i] = rawBounds[i + 12] ?? 0;
    } else if (row.shadowBoundsOrigin) {
      row.shadowBoundsOrigin = undefined;
    }
  }

  private upsertIncrementalObject(
    obj: KernelStandardRenderObjectInput,
    translation?: readonly [number, number, number],
  ): void {
    const meshKey = this.resolveResourceKey(obj.meshKey, this.ownedMeshKeys);
    const matKey = this.resolveResourceKey(obj.materialKey, this.ownedMaterialKeys);
    const skinKey = obj.skinKey !== undefined ? this.scopeKey(obj.skinKey) : undefined;
    const binding =
      this.host.resolveObjectBinding(meshKey, matKey, skinKey) ??
      this.host.resolveObjectBinding(meshKey, matKey, obj.skinKey);
    if (binding === undefined) return;
    const skinSlot = obj.skinSlot ?? binding.skinSlotFromKey;
    const baseQueue = obj.queue ?? binding.queue;
    const transparent = binding.transparent || baseQueue > 2500;
    const queue = this.resolveIncrementalObjectQueue(
      baseQueue,
      binding.skinned,
      transparent,
      binding.hasCustomShadow,
    );
    const row = this.objects.update(
      this.translateIncrementalInput(obj, translation),
      binding.meshId,
      binding.materialId,
      binding,
      sceneObjectFlags(
        obj,
        transparent,
        binding.masked,
        obj.castShadow !== false &&
          (!transparent || binding.hasTransmission === true) &&
          binding.nonSurfaceTopology !== true,
      ),
      queue,
      skinSlot,
      binding.skinned,
    );
    this.syncIncrementalRowOrigins(row, obj, translation);
    const paramZ = encodeIncrementalParamZ(obj);
    this.updateIncrementalObjectParams(row, obj, skinSlot, transparent, binding.skinned, paramZ);
    this.syncIncrementalObjectInstances(obj.entityId, row.objectId, obj, paramZ);
  }

  private ensureIdentityMatrices(count: number): Float32Array {
    const needed = count * 16;
    if (this.identityMatricesCache.length < needed) {
      const next = new Float32Array(needed);
      for (let i = 0; i < count; i++) {
        const base = i * 16;
        next[base] = 1;
        next[base + 5] = 1;
        next[base + 10] = 1;
        next[base + 15] = 1;
      }
      this.identityMatricesCache = next;
    }
    return this.identityMatricesCache.subarray(0, needed);
  }

  private syncIncrementalFallback(
    input: KernelSceneSourceIncrementalInput,
  ): KernelSceneSourceSyncMeta {
    // Apply before replacement upserts, including reuse of the old allocation.
    this.pruneRetiredFallbackDraws();
    if (input.removedEntityIds !== undefined) {
      for (let i = 0; i < input.removedEntityIds.length; i++) {
        this.fallbackDrawsByEntity.delete(input.removedEntityIds[i] as number);
      }
    }
    if (input.upserts !== undefined) {
      for (let i = 0; i < input.upserts.length; i++) {
        const obj = input.upserts[i] as KernelStandardRenderObjectInput;
        const meshKey = this.resolveResourceKey(obj.meshKey, this.ownedMeshKeys);
        const matKey = this.resolveResourceKey(obj.materialKey, this.ownedMaterialKeys);
        const skinKey = obj.skinKey === undefined ? undefined : this.scopeKey(obj.skinKey);
        const draw = this.host.collectFallbackDrawForObject(obj, meshKey, matKey, skinKey);
        if (draw !== undefined) this.fallbackDrawsByEntity.set(obj.entityId, draw);
        else this.fallbackDrawsByEntity.delete(obj.entityId);
      }
    }
    const ids = input.dirtyTransformEntityIds;
    const mats = input.dirtyTransformMatrices;
    const count = input.dirtyTransformCount ?? 0;
    if (ids !== undefined && mats !== undefined && count > 0) {
      for (let i = 0; i < count; i++) {
        const draw = this.fallbackDrawsByEntity.get(ids[i] as number);
        if (draw !== undefined) {
          const offset = i * 16;
          for (let j = 0; j < 16; j++) draw.worldMatrix[j] = mats[offset + j] as number;
        }
      }
    }
    // A matrix edit preserves membership, order and blend classification.
    const changed =
      !!input.upserts?.length ||
      !!input.removedEntityIds?.length ||
      this.currentFallbackDraws.length !== this.fallbackDrawsByEntity.size;
    let draws: readonly KernelUniformFallbackDraw[];
    let hasTransparent = this.hasTransparentObjects;
    if (changed) {
      draws = Array.from(this.fallbackDrawsByEntity.values());
      hasTransparent = false;
      for (let i = 0; i < draws.length; i++) {
        if ((draws[i] as KernelUniformFallbackDraw).transparent) {
          hasTransparent = true;
          break;
        }
      }
    } else {
      draws = this.currentFallbackDraws;
    }
    const meta: KernelSceneSourceSyncMeta = {
      hasTransparent,
      skinnedObjectCount: 0,
      fallbackDraws: draws,
      shadowCastersChanged: true,
    };
    this.updateSyncMeta(meta);
    return meta;
  }

  syncQueueOverrides(
    resolveQueue: (row: import('./scene-objects.js').SceneObjectRecord) => number,
  ): void {
    if (this.disposed || !this.host.supportsScene4Bgl) return;
    if (!this.objects.updateQueueOverrides(resolveQueue)) return;
    this.commitSceneDelta((writer) => this.objects.write(writer));
  }

  syncVisibleSurfaceCandidates(candidateByEntityId: ReadonlyMap<number, number>): void {
    if (this.disposed || !this.host.supportsScene4Bgl) return;
    if (!this.objects.updateVisibleSurfaceCandidates(candidateByEntityId)) return;
    this.commitSceneDelta((writer) => this.objects.write(writer));
  }

  private disposedError(method: string): Result<never, KernelError> {
    return kernelErr(
      'kernel-disposed',
      `KernelSceneSource.${method}`,
      'live scene source',
      `scene source '${this.namespace}' has been disposed`,
    );
  }
}
