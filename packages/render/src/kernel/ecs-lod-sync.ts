// Per-frame MeshLod & Instances per-row LOD selection and screen-door crossfade sync for EcsSceneSource.

import type { EntityHandle, World } from '@forgeax/engine-ecs';
import type {
  KernelResourceKey,
  KernelStandardRenderObjectInput,
} from '@forgeax/engine-render-kernel';
import { GlobalTransform, Transform } from '@forgeax/engine-scene';
import type { MeshLodLevel } from '@forgeax/engine-types';
import { CAMERA_PROJECTION_ORTHOGRAPHIC, Camera } from '../components/camera';
import { lodDraws, sphereProjectedHeight } from '../scene/visibility/lod-selector';
import type { EcsAssetSync } from './ecs-asset-sync';
import { type KernelObjectTint, writePoseMatrixAt } from './ecs-extract';
import type { KernelObjectIdRanges } from './kernel-object-id-ranges';

export interface MeshLodChainLevel {
  readonly screenSize: number;
  readonly meshRef: MeshLodLevel['mesh'];
  meshKey: number | undefined;
}

export interface MeshLodChainMeta {
  readonly localAabb: Float32Array;
  readonly hysteresis: number;
  readonly levels: readonly MeshLodChainLevel[];
}

export interface EcsLodHistogramRow {
  readonly level: number;
  readonly count: number;
}

export interface EcsLodSyncStats {
  readonly hasActiveTransition: boolean;
  readonly totalLodLevels: number;
  readonly histogram: readonly EcsLodHistogramRow[];
}

export interface TrackedLodMaterialEntry {
  readonly subIdx: number;
  readonly matKey: KernelResourceKey;
}

export interface TrackedLodEntityInput {
  readonly entity: EntityHandle;
  readonly meshKey: number;
  readonly materials: readonly TrackedLodMaterialEntry[];
  readonly worldMatrix: Float32Array;
  readonly instanceTransforms: Float32Array | undefined;
  readonly castShadow: boolean;
  readonly receiveShadow: boolean;
  readonly frustumCulled: boolean;
  readonly layerMask: number;
  readonly lightingChannels: number;
  /** Skin binding every level shares; LOD levels skin with the same joints. */
  readonly skin?: LodSkinBinding | undefined;
  readonly tint: KernelObjectTint | undefined;
}

export interface LodSkinBinding {
  readonly skinKey?: KernelResourceKey | undefined;
  readonly skinSlot?: number | undefined;
  readonly skinInLocalSpace?: boolean | undefined;
}

interface LodCameraParams {
  readonly posX: number;
  readonly posY: number;
  readonly posZ: number;
  readonly projection: 'perspective' | 'orthographic';
  readonly fov: number;
  readonly orthoHeight: number;
}

interface ActiveSlotState {
  meshKey: number;
  fade: number;
  active: boolean;
}

interface TrackedLodRecord {
  readonly entity: EntityHandle;
  readonly baseId: number;
  readonly rowCount: number;
  readonly subCount: number;
  readonly meshKey: number;
  readonly materials: readonly TrackedLodMaterialEntry[];
  readonly worldMatrix: Float32Array;
  readonly instanceTransforms: Float32Array | undefined;
  readonly castShadow: boolean;
  readonly receiveShadow: boolean;
  readonly frustumCulled: boolean;
  readonly layerMask: number;
  readonly lightingChannels: number;
  readonly skin: LodSkinBinding | undefined;
  readonly tint: KernelObjectTint | undefined;
  /** Two slots per instance row (primary + optional crossfade partner). */
  readonly slots: ActiveSlotState[];
  worldDirty: boolean;
}

function isIdentityMat4(m: Float32Array): boolean {
  for (let i = 0; i < 16; i++) {
    if (m[i] !== (i % 5 === 0 ? 1 : 0)) return false;
  }
  return true;
}

function multiplyMat4(a: Float32Array, b: Float32Array, bOffset: number, out: Float32Array): void {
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
    const oi = col * 4;
    out[oi] = a00 * b0 + a10 * b1 + a20 * b2 + a30 * b3;
    out[oi + 1] = a01 * b0 + a11 * b1 + a21 * b2 + a31 * b3;
    out[oi + 2] = a02 * b0 + a12 * b1 + a22 * b2 + a32 * b3;
    out[oi + 3] = a03 * b0 + a13 * b1 + a23 * b2 + a33 * b3;
  }
}

function worldBoundsRadius(aabb: Float32Array, world: Float32Array): number {
  const halfX = Math.abs((aabb[3] ?? 0) - (aabb[0] ?? 0)) * 0.5;
  const halfY = Math.abs((aabb[4] ?? 0) - (aabb[1] ?? 0)) * 0.5;
  const halfZ = Math.abs((aabb[5] ?? 0) - (aabb[2] ?? 0)) * 0.5;
  const wx =
    Math.abs(world[0] ?? 0) * halfX +
    Math.abs(world[4] ?? 0) * halfY +
    Math.abs(world[8] ?? 0) * halfZ;
  const wy =
    Math.abs(world[1] ?? 0) * halfX +
    Math.abs(world[5] ?? 0) * halfY +
    Math.abs(world[9] ?? 0) * halfZ;
  const wz =
    Math.abs(world[2] ?? 0) * halfX +
    Math.abs(world[6] ?? 0) * halfY +
    Math.abs(world[10] ?? 0) * halfZ;
  return Math.hypot(wx, wy, wz);
}

function computeProjectedHeight(
  aabb: Float32Array,
  world: Float32Array,
  cam: LodCameraParams,
): number {
  const cx = ((aabb[0] ?? 0) + (aabb[3] ?? 0)) * 0.5;
  const cy = ((aabb[1] ?? 0) + (aabb[4] ?? 0)) * 0.5;
  const cz = ((aabb[2] ?? 0) + (aabb[5] ?? 0)) * 0.5;
  const dx =
    (world[0] ?? 0) * cx +
    (world[4] ?? 0) * cy +
    (world[8] ?? 0) * cz +
    (world[12] ?? 0) -
    cam.posX;
  const dy =
    (world[1] ?? 0) * cx +
    (world[5] ?? 0) * cy +
    (world[9] ?? 0) * cz +
    (world[13] ?? 0) -
    cam.posY;
  const dz =
    (world[2] ?? 0) * cx +
    (world[6] ?? 0) * cy +
    (world[10] ?? 0) * cz +
    (world[14] ?? 0) -
    cam.posZ;
  return sphereProjectedHeight(
    worldBoundsRadius(aabb, world),
    Math.hypot(dx, dy, dz),
    cam.projection,
    cam.fov,
    cam.orthoHeight,
  );
}

/** The camera a view selects levels for: the given entity, or the first Camera without one. */
function extractCameraLodParams(
  world: World,
  scratch: Float32Array,
  cameraEntity: EntityHandle | undefined,
): LodCameraParams | undefined {
  const q = world.query({ read: [Camera], optional: [Transform, GlobalTransform] });
  if (!q.ok) return undefined;
  let result: LodCameraParams | undefined;
  type Row = Parameters<Parameters<typeof q.value.forEach>[0]>[0];
  const read = (row: Row): void => {
    if (result !== undefined) return;
    const cam = row.get(Camera);
    writePoseMatrixAt(row.get(GlobalTransform), row.get(Transform), scratch, 0);
    const ortho = cam.projection === CAMERA_PROJECTION_ORTHOGRAPHIC;
    result = {
      posX: scratch[12] ?? 0,
      posY: scratch[13] ?? 0,
      posZ: scratch[14] ?? 0,
      projection: ortho ? 'orthographic' : 'perspective',
      fov: cam.fov > 0 ? cam.fov : (60 * Math.PI) / 180,
      orthoHeight: Math.abs(cam.top - cam.bottom),
    };
  };
  const own = cameraEntity === undefined ? undefined : q.value.at(cameraEntity);
  if (own !== undefined) read(own);
  else q.value.forEach(read);
  return result;
}

const EMPTY_LOD_STATS: EcsLodSyncStats = Object.freeze({
  hasActiveTransition: false,
  totalLodLevels: 0,
  histogram: Object.freeze([]),
});

/**
 * Manages per-entity and per-instance-row `MeshLod` selection + screen-door crossfade dithering
 * for `EcsSceneSource`. Zero per-frame cost when no tracked entity has `MeshAsset.lods`.
 */
export class EcsLodSync {
  private readonly records = new Map<EntityHandle, TrackedLodRecord>();
  private readonly camScratch = new Float32Array(16);
  private readonly rowMatScratch = new Float32Array(16);
  private stats: EcsLodSyncStats = EMPTY_LOD_STATS;

  /** Object ids come from the owning scene source, which also clears them with `clear()`/`removeAll()`. */
  constructor(private readonly objectIds: KernelObjectIdRanges) {}

  get hasTrackedEntities(): boolean {
    return this.records.size > 0;
  }

  get trackedCount(): number {
    return this.records.size;
  }

  resolveEntityForSceneId(sceneId: number): EntityHandle | undefined {
    for (const rec of this.records.values()) {
      const span = rec.rowCount * 2 * rec.subCount;
      if (sceneId >= rec.baseId && sceneId < rec.baseId + span) {
        return rec.entity;
      }
    }
    return undefined;
  }

  get lastStats(): EcsLodSyncStats {
    return this.stats;
  }

  hasEntity(entity: EntityHandle): boolean {
    return this.records.has(entity);
  }

  upsertEntity(input: TrackedLodEntityInput, removedOut: number[]): void {
    this.removeEntity(input.entity, removedOut);
    const rowCount =
      input.instanceTransforms !== undefined ? Math.floor(input.instanceTransforms.length / 16) : 1;
    const subCount = input.materials.length;
    if (rowCount <= 0 || subCount <= 0) return;
    const slotCount = rowCount * 2;
    const baseId = this.objectIds.allocate(slotCount * subCount);
    if (baseId === undefined) return;
    const slots: ActiveSlotState[] = new Array(slotCount);
    for (let i = 0; i < slotCount; i++) {
      slots[i] = { meshKey: 0, fade: 0, active: false };
    }
    this.records.set(input.entity, {
      entity: input.entity,
      baseId,
      rowCount,
      subCount,
      meshKey: input.meshKey,
      materials: input.materials,
      worldMatrix: input.worldMatrix.slice(),
      instanceTransforms: input.instanceTransforms?.slice(),
      castShadow: input.castShadow,
      receiveShadow: input.receiveShadow,
      frustumCulled: input.frustumCulled,
      layerMask: input.layerMask,
      lightingChannels: input.lightingChannels,
      skin: input.skin,
      tint: input.tint,
      slots,
      worldDirty: true,
    });
  }

  updateEntityWorld(entity: EntityHandle, worldMatrix: Float32Array): boolean {
    const rec = this.records.get(entity);
    if (rec === undefined) return false;
    rec.worldMatrix.set(worldMatrix.subarray(0, 16));
    rec.worldDirty = true;
    return true;
  }

  removeEntity(entity: EntityHandle, removedOut: number[]): boolean {
    const rec = this.records.get(entity);
    if (rec === undefined) return false;
    this.emitRemovals(rec, removedOut);
    this.objectIds.release(rec.baseId, rec.rowCount * 2 * rec.subCount);
    this.records.delete(entity);
    return true;
  }

  removeAll(removedOut: number[]): void {
    for (const rec of this.records.values()) {
      this.emitRemovals(rec, removedOut);
    }
    this.records.clear();
    this.stats = EMPTY_LOD_STATS;
  }

  clear(): void {
    this.records.clear();
    this.stats = EMPTY_LOD_STATS;
  }

  getTrackedEntityKeys(): IterableIterator<EntityHandle> {
    return this.records.keys();
  }

  syncFrame(
    world: World,
    assetSync: EcsAssetSync,
    upsertsOut: KernelStandardRenderObjectInput[],
    removedOut: number[],
    cameraEntity?: EntityHandle,
  ): void {
    if (this.records.size === 0) {
      this.stats = EMPTY_LOD_STATS;
      return;
    }
    const cam = extractCameraLodParams(world, this.camScratch, cameraEntity);
    if (cam === undefined) {
      this.stats = EMPTY_LOD_STATS;
      return;
    }
    const levelCounts = new Map<number, number>();
    let hasActiveTransition = false;
    let totalLodLevels = 0;
    for (const rec of this.records.values()) {
      const chain = assetSync.resolveMeshLodChain(world, rec.meshKey);
      if (chain === undefined) continue;
      totalLodLevels += 1 + chain.levels.length;
      if (this.syncRecord(rec, chain, cam, levelCounts, upsertsOut, removedOut)) {
        hasActiveTransition = true;
      }
      rec.worldDirty = false;
    }
    const histogram: EcsLodHistogramRow[] = [];
    for (const [level, count] of levelCounts) {
      histogram.push({ level, count });
    }
    histogram.sort((a, b) => a.level - b.level);
    this.stats = { hasActiveTransition, totalLodLevels, histogram };
  }

  private emitRemovals(rec: TrackedLodRecord, removedOut: number[]): void {
    for (let s = 0; s < rec.slots.length; s++) {
      if (!rec.slots[s]?.active) continue;
      const slotBase = rec.baseId + s * rec.subCount;
      for (let m = 0; m < rec.subCount; m++) {
        removedOut.push(slotBase + m);
      }
    }
  }

  private syncRecord(
    rec: TrackedLodRecord,
    chain: MeshLodChainMeta,
    cam: LodCameraParams,
    levelCounts: Map<number, number>,
    upsertsOut: KernelStandardRenderObjectInput[],
    removedOut: number[],
  ): boolean {
    const ready: boolean[] = [true];
    for (let i = 0; i < chain.levels.length; i++) {
      ready.push(chain.levels[i]?.meshKey !== undefined);
    }
    const identityRoot = isIdentityMat4(rec.worldMatrix);
    let transitioning = false;
    for (let rowIdx = 0; rowIdx < rec.rowCount; rowIdx++) {
      const rowWorld = this.resolveRowWorld(rec, rowIdx, identityRoot);
      const height = computeProjectedHeight(chain.localAabb, rowWorld, cam);
      const draws = lodDraws({
        levels: chain.levels,
        projectedHeight: height,
        // Skinned programs have no screen-door coverage: switch at the threshold.
        hysteresis: rec.skin === undefined ? chain.hysteresis : 0,
        ready,
      });
      for (let slotOffset = 0; slotOffset < 2; slotOffset++) {
        const slotIdx = rowIdx * 2 + slotOffset;
        const state = rec.slots[slotIdx] as ActiveSlotState;
        const draw = draws[slotOffset];
        if (draw === undefined) {
          this.deactivateSlot(rec, slotIdx, state, removedOut);
          continue;
        }
        levelCounts.set(draw.level, (levelCounts.get(draw.level) ?? 0) + 1);
        if (draw.fade !== 0) transitioning = true;
        const lodMeshKey =
          draw.level === 0 ? rec.meshKey : (chain.levels[draw.level - 1]?.meshKey ?? rec.meshKey);
        this.activateSlot(rec, slotIdx, state, lodMeshKey, draw.fade, rowWorld, upsertsOut);
      }
    }
    return transitioning;
  }

  private resolveRowWorld(
    rec: TrackedLodRecord,
    rowIdx: number,
    identityRoot: boolean,
  ): Float32Array {
    if (rec.instanceTransforms === undefined) return rec.worldMatrix;
    const offset = rowIdx * 16;
    if (identityRoot) {
      return rec.instanceTransforms.subarray(offset, offset + 16);
    }
    multiplyMat4(rec.worldMatrix, rec.instanceTransforms, offset, this.rowMatScratch);
    return this.rowMatScratch;
  }

  private deactivateSlot(
    rec: TrackedLodRecord,
    slotIdx: number,
    state: ActiveSlotState,
    removedOut: number[],
  ): void {
    if (!state.active) return;
    const slotBase = rec.baseId + slotIdx * rec.subCount;
    for (let m = 0; m < rec.subCount; m++) {
      removedOut.push(slotBase + m);
    }
    state.active = false;
    state.meshKey = 0;
    state.fade = 0;
  }

  private activateSlot(
    rec: TrackedLodRecord,
    slotIdx: number,
    state: ActiveSlotState,
    meshKey: number,
    fade: number,
    rowWorld: Float32Array,
    upsertsOut: KernelStandardRenderObjectInput[],
  ): void {
    const unchanged =
      state.active && !rec.worldDirty && state.meshKey === meshKey && state.fade === fade;
    if (unchanged) return;
    state.active = true;
    state.meshKey = meshKey;
    state.fade = fade;
    const matCopy = rowWorld.slice();
    const slotBase = rec.baseId + slotIdx * rec.subCount;
    for (let m = 0; m < rec.subCount; m++) {
      const entry = rec.materials[m] as TrackedLodMaterialEntry;
      upsertsOut.push({
        entityId: slotBase + m,
        meshKey,
        submeshIndex: entry.subIdx,
        materialKey: entry.matKey,
        worldMatrix: matCopy,
        visible: true,
        castShadow: rec.castShadow,
        receiveShadow: rec.receiveShadow,
        frustumCulled: rec.frustumCulled,
        layerMask: rec.layerMask,
        lightingChannels: rec.lightingChannels,
        ...rec.skin,
        tint: rec.tint,
        ...(fade !== 0 ? { lodFade: fade } : {}),
      });
    }
  }
}
