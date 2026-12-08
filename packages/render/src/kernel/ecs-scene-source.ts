// Incremental, zero-O(N)-allocation ECS SceneSource for KernelStandardSceneRenderer.
// Uses `@forgeax/engine-ecs` chunk-filtered change queries (`changed`) and `getStructureEpoch()`
// to publish only spawned, despawned, metadata-changed, or moved entities as FXK1 SceneDeltas
// into an isolated `KernelSceneSource` partition.

import type { EntityHandle, Query, World } from '@forgeax/engine-ecs';
import type {
  KernelError,
  KernelResourceKey,
  KernelSceneSource,
  KernelSceneSourceSyncMeta,
  KernelStandardCustomShaderOptions,
  KernelStandardLightInput,
  KernelStandardMaterialInput,
  KernelStandardMeshInput,
  KernelStandardRenderObjectInput,
  KernelStandardSceneRenderer,
  KernelStandardTextureInput,
  Result,
} from '@forgeax/engine-render-kernel';
import { GlobalTransform, Transform } from '@forgeax/engine-scene';
import { ok } from '@forgeax/engine-types';
import { MeshFilter } from '../components/mesh-filter';
import { MeshRenderer } from '../components/mesh-renderer';
import { ShadowParticipation } from '../components/shadow-participation';
import { Visibility, VisibilityStateValue } from '../components/visibility';
import {
  type ExtractedKernelWorldView,
  type ExtractWorldToKernelOptions,
  extractWorldViewToKernel,
  writePoseMatrixAt,
} from './ecs-extract';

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
}

export interface EcsSceneSourceSyncOptions {
  readonly lights?: readonly KernelStandardLightInput[] | undefined;
  readonly elapsedSeconds?: number | undefined;
  readonly deltaSeconds?: number | undefined;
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
  readonly [typeof GlobalTransform, typeof Visibility, typeof ShadowParticipation]
>;

interface CompiledWorldQueries {
  readonly world: World;
  readonly all: RenderableQuery;
  readonly metaChanged: readonly RenderableQuery[];
  readonly transformChanged: readonly RenderableQuery[];
}

function encodeSubmeshEntityId(entity: EntityHandle, subIdx: number): number {
  return ((Number(entity) & 0x00ff_ffff) << 4) | (subIdx & 0xf);
}

/**
 * Incremental ECS frontend backed by an isolated `KernelSceneSource` partition.
 * Steady-state frames touch only chunk-filtered changed entities and reuse flat TypedArray buffers
 * for packed transform publication (zero per-entity JS heap allocations).
 */
export class EcsSceneSource {
  readonly source: KernelSceneSource;
  private readonly resolveSkin: EcsSceneSourceOptions['resolveSkin'];
  private compiled: CompiledWorldQueries | undefined;
  private lastStructureEpoch = -1;
  private readonly trackedSubmeshCounts = new Map<EntityHandle, number>();
  private readonly upsertedThisFrame = new Set<EntityHandle>();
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

  private constructor(source: KernelSceneSource, options?: EcsSceneSourceOptions) {
    this.source = source;
    this.resolveSkin = options?.resolveSkin;
  }

  static create(
    renderer: KernelStandardSceneRenderer,
    options?: EcsSceneSourceOptions,
  ): Result<EcsSceneSource, KernelError> {
    const res = renderer.createSceneSource(options?.namespace ?? 'ecs');
    if (!res.ok) return res;
    return ok(new EcsSceneSource(res.value, options));
  }

  get namespace(): string {
    return this.source.namespace;
  }

  get disposed(): boolean {
    return this.source.disposed;
  }

  get lastSyncStats(): EcsSceneSourceSyncStats {
    return this.syncStats;
  }

  registerMesh(input: KernelStandardMeshInput) {
    return this.source.ensureMesh(input);
  }

  registerTexture(input: KernelStandardTextureInput) {
    return this.source.ensureTexture(input);
  }

  registerMaterial(input: KernelStandardMaterialInput) {
    return this.source.ensureMaterial(input);
  }

  registerCustomShader(
    key: KernelResourceKey,
    code: string,
    options?: KernelStandardCustomShaderOptions,
  ) {
    return this.source.registerCustomShader(key, code, options);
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
  sync(
    world: World,
    options?: EcsSceneSourceSyncOptions,
  ): Result<KernelSceneSourceSyncMeta, KernelError> {
    this.upsertScratch.length = 0;
    this.removedScratch.length = 0;
    this.upsertedThisFrame.clear();
    this.dirtyCount = 0;

    const fullScan = this.ensureQueriesForWorld(world);
    const queries = this.compiled;
    if (queries === undefined) {
      return this.source.syncIncremental({
        lights: options?.lights,
        elapsedSeconds: options?.elapsedSeconds,
        deltaSeconds: options?.deltaSeconds,
      });
    }

    if (fullScan) {
      this.syncFullInitial(world, queries);
    } else {
      this.syncIncrementalDelta(world, queries);
    }

    const res = this.source.syncIncremental({
      upserts: this.upsertScratch.length > 0 ? this.upsertScratch : undefined,
      removedEntityIds: this.removedScratch.length > 0 ? this.removedScratch : undefined,
      dirtyTransformEntityIds: this.dirtyCount > 0 ? this.dirtyIds : undefined,
      dirtyTransformMatrices: this.dirtyCount > 0 ? this.dirtyMatrices : undefined,
      dirtyTransformCount: this.dirtyCount,
      lights: options?.lights,
      elapsedSeconds: options?.elapsedSeconds,
      deltaSeconds: options?.deltaSeconds,
    });
    if (res.ok) {
      this.syncStats = {
        upserts: this.upsertScratch.length,
        dirtyTransforms: this.dirtyCount,
        removed: this.removedScratch.length,
        trackedEntities: this.trackedSubmeshCounts.size,
        fullScan,
      };
    }
    return res;
  }

  dispose(): void {
    this.compiled = undefined;
    this.lastStructureEpoch = -1;
    this.trackedSubmeshCounts.clear();
    this.upsertedThisFrame.clear();
    this.upsertScratch.length = 0;
    this.removedScratch.length = 0;
    this.dirtyCount = 0;
    this.source.dispose();
  }

  private ensureQueriesForWorld(world: World): boolean {
    if (this.compiled !== undefined && this.compiled.world === world) {
      return false;
    }
    for (const [entity, prevCount] of this.trackedSubmeshCounts) {
      for (let i = 0; i < prevCount; i++) {
        this.removedScratch.push(encodeSubmeshEntityId(entity, i));
      }
    }
    this.trackedSubmeshCounts.clear();
    const baseRead = [MeshFilter, MeshRenderer, Transform] as const;
    const baseOptional = [GlobalTransform, Visibility, ShadowParticipation] as const;
    const allRes = world.query({ read: baseRead, optional: baseOptional });
    // Each `changed` array in `@forgeax/engine-ecs` is conjunctive and implies component presence,
    // so compile one chunk-filtered single-component query per tracked component.
    const metaSpecs = [MeshFilter, MeshRenderer, Visibility, ShadowParticipation] as const;
    const xformSpecs = [GlobalTransform, Transform] as const;
    const metaChanged: RenderableQuery[] = [];
    for (const comp of metaSpecs) {
      const res = world.query({ read: baseRead, optional: baseOptional, changed: [comp] });
      if (!res.ok) {
        this.compiled = undefined;
        return false;
      }
      metaChanged.push(res.value);
    }
    const transformChanged: RenderableQuery[] = [];
    for (const comp of xformSpecs) {
      const res = world.query({ read: baseRead, optional: baseOptional, changed: [comp] });
      if (!res.ok) {
        this.compiled = undefined;
        return false;
      }
      transformChanged.push(res.value);
    }
    if (!allRes.ok) {
      this.compiled = undefined;
      return false;
    }
    this.compiled = {
      world,
      all: allRes.value,
      metaChanged,
      transformChanged,
    };
    return true;
  }

  private syncFullInitial(world: World, queries: CompiledWorldQueries): void {
    queries.all.forEach((row) => {
      this.visitUpsertRow(world, row);
    });
    for (const q of queries.metaChanged) q.markObserved();
    for (const q of queries.transformChanged) q.markObserved();
    this.lastStructureEpoch = world.getStructureEpoch();
  }

  private syncIncrementalDelta(world: World, queries: CompiledWorldQueries): void {
    const structEpoch = world.getStructureEpoch();
    if (structEpoch !== this.lastStructureEpoch) {
      this.collectDespawnedEntities(queries.all);
      this.lastStructureEpoch = structEpoch;
    }
    for (const q of queries.metaChanged) {
      q.forEach((row) => {
        this.visitUpsertRow(world, row);
      });
    }
    for (const q of queries.transformChanged) {
      q.forEach((row) => {
        this.visitTransformRow(row);
      });
    }
  }

  private collectDespawnedEntities(allQuery: RenderableQuery): void {
    for (const [entity, prevCount] of this.trackedSubmeshCounts) {
      if (allQuery.at(entity) === undefined) {
        for (let i = 0; i < prevCount; i++) {
          this.removedScratch.push(encodeSubmeshEntityId(entity, i));
        }
        this.trackedSubmeshCounts.delete(entity);
      }
    }
  }

  private removeTrackedEntity(entity: EntityHandle): void {
    const prevCount = this.trackedSubmeshCounts.get(entity);
    if (prevCount === undefined) return;
    for (let i = 0; i < prevCount; i++) {
      this.removedScratch.push(encodeSubmeshEntityId(entity, i));
    }
    this.trackedSubmeshCounts.delete(entity);
  }

  private visitUpsertRow(
    world: World,
    row: Parameters<Parameters<RenderableQuery['forEach']>[0]>[0],
  ): void {
    const entity = row.entity;
    if (this.upsertedThisFrame.has(entity)) return;
    const vis = row.get(Visibility);
    if (vis !== undefined && vis.state === VisibilityStateValue.hidden) {
      this.removeTrackedEntity(entity);
      this.upsertedThisFrame.add(entity);
      return;
    }
    const filter = row.get(MeshFilter);
    const renderer = row.get(MeshRenderer);
    const meshKey = Number(filter.assetHandle);
    const matHandles = renderer.materials;
    if (meshKey === 0 || matHandles.length === 0) {
      this.removeTrackedEntity(entity);
      this.upsertedThisFrame.add(entity);
      return;
    }
    const shadowPart = row.get(ShadowParticipation);
    const worldMatrix = new Float32Array(16);
    writePoseMatrixAt(row.get(GlobalTransform), row.get(Transform), worldMatrix, 0);
    const castShadow = shadowPart === undefined ? true : shadowPart.cast !== false;
    const receiveShadow = shadowPart === undefined ? true : shadowPart.receive !== false;
    const layerMask = renderer.renderLayers >>> 0 || 1;
    const skin = this.resolveSkin?.(entity, world);
    const prevCount = this.trackedSubmeshCounts.get(entity) ?? 0;
    let activeCount = 0;
    for (let subIdx = 0; subIdx < matHandles.length; subIdx++) {
      const matKey = Number(matHandles[subIdx]);
      if (matKey === 0) continue;
      this.upsertScratch.push({
        entityId: encodeSubmeshEntityId(entity, subIdx),
        meshKey,
        submeshIndex: subIdx,
        materialKey: matKey,
        worldMatrix,
        visible: true,
        castShadow,
        receiveShadow,
        frustumCulled: renderer.frustumCulled !== false,
        layerMask,
        ...(skin?.skinKey === undefined ? {} : { skinKey: skin.skinKey }),
        ...(skin?.skinSlot === undefined ? {} : { skinSlot: skin.skinSlot }),
        ...(skin?.skinInLocalSpace === undefined
          ? {}
          : { skinInLocalSpace: skin.skinInLocalSpace }),
      });
      activeCount = subIdx + 1;
    }
    for (let i = activeCount; i < prevCount; i++) {
      this.removedScratch.push(encodeSubmeshEntityId(entity, i));
    }
    if (activeCount > 0) this.trackedSubmeshCounts.set(entity, activeCount);
    else this.trackedSubmeshCounts.delete(entity);
    this.upsertedThisFrame.add(entity);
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

  private visitTransformRow(row: Parameters<Parameters<RenderableQuery['forEach']>[0]>[0]): void {
    const entity = row.entity;
    if (this.upsertedThisFrame.has(entity)) return;
    const subCount = this.trackedSubmeshCounts.get(entity);
    if (subCount === undefined || subCount <= 0) return;
    const vis = row.get(Visibility);
    if (vis !== undefined && vis.state === VisibilityStateValue.hidden) return;
    this.ensureDirtyCapacity(this.dirtyCount + subCount);
    const baseOffset = this.dirtyCount * 16;
    writePoseMatrixAt(row.get(GlobalTransform), row.get(Transform), this.dirtyMatrices, baseOffset);
    this.dirtyIds[this.dirtyCount] = encodeSubmeshEntityId(entity, 0);
    for (let s = 1; s < subCount; s++) {
      const dst = (this.dirtyCount + s) * 16;
      this.dirtyMatrices.copyWithin(dst, baseOffset, baseOffset + 16);
      this.dirtyIds[this.dirtyCount + s] = encodeSubmeshEntityId(entity, s);
    }
    this.dirtyCount += subCount;
    this.upsertedThisFrame.add(entity);
  }
}

export function createEcsSceneSource(
  renderer: KernelStandardSceneRenderer,
  options?: EcsSceneSourceOptions,
): Result<EcsSceneSource, KernelError> {
  return EcsSceneSource.create(renderer, options);
}
