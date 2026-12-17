/**
 * EcsSceneBridge (Stage 4 · Unified `< 3,000`-line ECS Render Bridge over `SceneSlabSet`).
 *
 * Unifies regular ECS renderables onto the exact same universal `SceneSlabSet` and
 * SRP contracts consumed by `@forgeax/engine-three`:
 * - Single `(meshHandle, materialHandle, transformSlot, skinSlot, flags)` registration path.
 * - Zero-copy Local/Global/Hierarchy slab transforms (`SceneSlabSet.propagateHierarchy()`
 *   + `flushDirtyGlobals()`, eliminating per-frame `copyTransformBlock` copying).
 * - O(K) reverse asset index (`assetHandle -> Set<entityId>`) replacing O(N) `queries.all` scans.
 * - Reusable live material parameter scratch buffers (zero per-frame object / Float32Array churn).
 * - Opt-in `EcsFeatureSyncRegistry` for specialized subsystems (Water, Cloud, Terrain, Morph, etc.).
 */

import {
  INVALID_SLAB_SLOT,
  SceneSlabSet,
  type SlabTransformFlushTarget,
} from '@forgeax/engine-render-kernel';
import { type EcsFeatureSyncer, EcsFeatureSyncRegistry } from './feature-syncer.js';

export interface EcsRenderableDesc {
  readonly entityId: number;
  readonly meshHandle: number;
  readonly materialHandles: readonly number[];
  readonly parentEntityId?: number;
  readonly skinSlot?: number;
  readonly flags?: number;
}

export interface EcsRenderableEntry {
  readonly entityId: number;
  readonly objectId: number;
  readonly transformSlot: number;
  meshHandle: number;
  materialHandles: number[];
  skinSlot: number;
  flags: number;
}

export interface EcsBridgeSyncStats {
  readonly liveEntities: number;
  readonly propagatedTransforms: number;
  readonly flushedTransforms: number;
  readonly activeFeatureSyncers: number;
}

export interface EcsLiveMaterialSlot {
  readonly materialHandle: number;
  readonly paramCount: number;
  /** Reusable scratch Float32Array updated in-place (zero per-frame allocation). */
  readonly scratch: Float32Array;
  /** True if this material only depends on GlobalFrameUBO time -> 0 CPU repack needed! */
  readonly timeOnly: boolean;
  lastRevision: number;
}

export class EcsSceneBridge<TWorld = unknown> {
  readonly slabs = new SceneSlabSet();
  readonly features = new EcsFeatureSyncRegistry<TWorld>();

  private readonly entities = new Map<number, EcsRenderableEntry>();
  /** O(K) reverse index: meshHandle -> entityIds using it (replaces O(N) full scans). */
  private readonly meshToEntities = new Map<number, Set<number>>();
  /** O(K) reverse index: materialHandle -> entityIds using it (replaces O(N) full scans). */
  private readonly materialToEntities = new Map<number, Set<number>>();
  private readonly liveMaterialSlots = new Map<number, EcsLiveMaterialSlot>();
  private readonly dirtyEntities = new Set<number>();
  private nextObjectId = 1;
  private frameIndex = 0;

  get entityCount(): number {
    return this.entities.size;
  }

  registerFeature(syncer: EcsFeatureSyncer<TWorld>): this {
    this.features.register(syncer);
    return this;
  }

  upsertEntity(desc: EcsRenderableDesc): EcsRenderableEntry {
    const existing = this.entities.get(desc.entityId);
    const parentSlot =
      desc.parentEntityId !== undefined
        ? (this.entities.get(desc.parentEntityId)?.transformSlot ?? INVALID_SLAB_SLOT)
        : INVALID_SLAB_SLOT;

    if (!existing) {
      const objectId = this.nextObjectId++;
      const transformSlot = this.slabs.allocTransformSlot(objectId, parentSlot);
      const entry: EcsRenderableEntry = {
        entityId: desc.entityId,
        objectId,
        transformSlot,
        meshHandle: desc.meshHandle,
        materialHandles: [...desc.materialHandles],
        skinSlot: desc.skinSlot ?? 0,
        flags: desc.flags ?? 1,
      };
      this.entities.set(desc.entityId, entry);
      this.indexEntityAssets(entry);
      return entry;
    }

    // Update reverse indexes only when asset handles actually change.
    if (existing.meshHandle !== desc.meshHandle) {
      this.unindexAsset(this.meshToEntities, existing.meshHandle, desc.entityId);
      existing.meshHandle = desc.meshHandle;
      this.indexAsset(this.meshToEntities, existing.meshHandle, desc.entityId);
    }
    let matsChanged = existing.materialHandles.length !== desc.materialHandles.length;
    if (!matsChanged) {
      for (let i = 0; i < desc.materialHandles.length; i += 1) {
        if (existing.materialHandles[i] !== desc.materialHandles[i]) {
          matsChanged = true;
          break;
        }
      }
    }
    if (matsChanged) {
      for (const oldMat of existing.materialHandles) {
        this.unindexAsset(this.materialToEntities, oldMat, desc.entityId);
      }
      existing.materialHandles = [...desc.materialHandles];
      for (const newMat of existing.materialHandles) {
        this.indexAsset(this.materialToEntities, newMat, desc.entityId);
      }
    }
    existing.skinSlot = desc.skinSlot ?? existing.skinSlot;
    existing.flags = desc.flags ?? existing.flags;
    this.slabs.setParent(existing.transformSlot, parentSlot);
    return existing;
  }

  removeEntity(entityId: number): boolean {
    const existing = this.entities.get(entityId);
    if (!existing) return false;
    this.unindexAsset(this.meshToEntities, existing.meshHandle, entityId);
    for (const mat of existing.materialHandles) {
      this.unindexAsset(this.materialToEntities, mat, entityId);
    }
    this.slabs.freeTransformSlot(existing.transformSlot);
    this.entities.delete(entityId);
    this.dirtyEntities.delete(entityId);
    return true;
  }

  setLocalTrs(
    entityId: number,
    px: number,
    py: number,
    pz: number,
    rx = 0,
    ry = 0,
    rz = 0,
    rw = 1,
    sx = 1,
    sy = 1,
    sz = 1,
  ): boolean {
    const entry = this.entities.get(entityId);
    if (!entry) return false;
    this.slabs.setLocalTrs(entry.transformSlot, px, py, pz, rx, ry, rz, rw, sx, sy, sz);
    return true;
  }

  /** O(K) asset replacement lookup (replaces O(N) `queries.all.forEach`). */
  collectEntitiesUsingMesh(meshHandle: number, out: Set<number>): number {
    const set = this.meshToEntities.get(meshHandle);
    if (!set) return 0;
    for (const eid of set) out.add(eid);
    return set.size;
  }

  /** O(K) material replacement lookup (replaces O(N) `queries.all.forEach`). */
  collectEntitiesUsingMaterial(materialHandle: number, out: Set<number>): number {
    const set = this.materialToEntities.get(materialHandle);
    if (!set) return 0;
    for (const eid of set) out.add(eid);
    return set.size;
  }

  /** Marks specific entities for O(K) re-publish without scanning the whole world. */
  markEntitiesDirty(entityIds: Iterable<number>): void {
    for (const eid of entityIds) {
      if (this.entities.has(eid)) {
        this.dirtyEntities.add(eid);
      }
    }
  }

  drainDirtyEntities(visitor: (entry: EcsRenderableEntry) => void): number {
    const count = this.dirtyEntities.size;
    if (count === 0) return 0;
    for (const eid of this.dirtyEntities) {
      const entry = this.entities.get(eid);
      if (entry) visitor(entry);
    }
    this.dirtyEntities.clear();
    return count;
  }

  /**
   * Registers a live custom-parameter material with a pre-allocated reusable Float32Array scratch.
   * Materials flagged `timeOnly: true` read `elapsedSeconds` straight from `@group(0)` GlobalFrameUBO
   * and are skipped completely on CPU.
   */
  registerLiveMaterial(materialHandle: number, paramCount: number, timeOnly = false): void {
    this.liveMaterialSlots.set(materialHandle, {
      materialHandle,
      paramCount,
      scratch: new Float32Array(paramCount),
      timeOnly,
      lastRevision: -1,
    });
  }

  /**
   * Updates only non-time-only live custom materials whose revision changed, writing directly
   * into their pre-allocated scratch Float32Array (zero object/typed-array allocations per frame).
   */
  syncLiveMaterials(
    readRevision: (materialHandle: number) => number,
    packIntoScratch: (materialHandle: number, dst: Float32Array) => boolean,
    uploadExtraParams: (materialHandle: number, data: Float32Array) => void,
  ): number {
    let uploaded = 0;
    for (const slot of this.liveMaterialSlots.values()) {
      if (slot.timeOnly) continue;
      const rev = readRevision(slot.materialHandle);
      if (rev === slot.lastRevision) continue;
      if (packIntoScratch(slot.materialHandle, slot.scratch)) {
        uploadExtraParams(slot.materialHandle, slot.scratch);
        uploaded += 1;
      }
      slot.lastRevision = rev;
    }
    return uploaded;
  }

  /** Runs one frame of hierarchy propagation, dirty transform flush, and opt-in FeatureSyncers. */
  syncFrame(
    world: TWorld,
    flushTarget: SlabTransformFlushTarget,
    elapsedSeconds: number,
    deltaSeconds: number,
  ): EcsBridgeSyncStats {
    this.frameIndex += 1;
    const propagatedTransforms = this.slabs.propagateHierarchy();
    const flushedTransforms = this.slabs.flushDirtyGlobals(flushTarget);
    const activeFeatureSyncers = this.features.syncFrame({
      world,
      frameIndex: this.frameIndex,
      elapsedSeconds,
      deltaSeconds,
    });
    return {
      liveEntities: this.entities.size,
      propagatedTransforms,
      flushedTransforms,
      activeFeatureSyncers,
    };
  }

  dispose(): void {
    this.features.dispose();
    for (const entry of this.entities.values()) {
      this.slabs.freeTransformSlot(entry.transformSlot);
    }
    this.entities.clear();
    this.meshToEntities.clear();
    this.materialToEntities.clear();
    this.liveMaterialSlots.clear();
    this.dirtyEntities.clear();
  }

  private indexEntityAssets(entry: EcsRenderableEntry): void {
    this.indexAsset(this.meshToEntities, entry.meshHandle, entry.entityId);
    for (const m of entry.materialHandles) {
      this.indexAsset(this.materialToEntities, m, entry.entityId);
    }
  }

  private indexAsset(map: Map<number, Set<number>>, handle: number, entityId: number): void {
    let set = map.get(handle);
    if (!set) {
      set = new Set<number>();
      map.set(handle, set);
    }
    set.add(entityId);
  }

  private unindexAsset(map: Map<number, Set<number>>, handle: number, entityId: number): void {
    const set = map.get(handle);
    if (!set) return;
    set.delete(entityId);
    if (set.size === 0) map.delete(handle);
  }
}
