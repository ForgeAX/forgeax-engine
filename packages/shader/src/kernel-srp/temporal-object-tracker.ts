// Automatic per-object previous-frame world matrix & unjittered view-projection tracker for
// 4-BGL `LAYOUT_FAMILY_DEFERRED_VISIBLE_SURFACE` temporal writers (`WGSL_KERNEL_4BGL_SCENE_DATA_TEMPORAL`
// and `WGSL_KERNEL_DEFERRED_GBUFFER*_TEMPORAL`) when explicit `visibleSurface` data is absent.

import {
  VISIBLE_SURFACE_PREV_OBJ_BYTES,
  VISIBLE_SURFACE_PREV_OBJ_FLOATS,
  VISIBLE_SURFACE_TEMPORAL_VIEW_BYTES,
  VISIBLE_SURFACE_TEMPORAL_VIEW_FLOATS,
} from './deferred-visible-surface.js';
import type { KernelAssetApi } from './kernel-interfaces.js';
import { projectionFar } from './math.js';
import type { KernelStandardCameraInput } from './pipeline-types.js';
import type { KernelSceneObjects } from './scene-objects.js';
import type { KernelSceneSource } from './scene-source.js';

const EMPTY_ROWS = new Uint32Array(1);
const IDENTITY_MAT4 = Float32Array.of(1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1);

interface PrevMatrixEntry {
  readonly prevWorld: Float32Array;
  stamp: number;
}

export class KernelTemporalObjectTracker {
  private readonly prevByObjectId = new Map<number, PrevMatrixEntry>();
  private readonly candidateScratch = new Map<number, number>();
  private prevObjectsF32 = new Float32Array(64 * VISIBLE_SURFACE_PREV_OBJ_FLOATS);
  private prevObjectsU32 = new Uint32Array(this.prevObjectsF32.buffer);
  private prevObjectsBytes = new Uint8Array(this.prevObjectsF32.buffer);
  private readonly temporalViewF32 = new Float32Array(VISIBLE_SURFACE_TEMPORAL_VIEW_FLOATS);
  private readonly temporalViewBytes = new Uint8Array(
    this.temporalViewF32.buffer,
    0,
    VISIBLE_SURFACE_TEMPORAL_VIEW_BYTES,
  );
  private readonly prevUnjitteredVp = new Float32Array(16);
  private hasPrevView = false;
  private lastViewKey = '';
  private lastHistoryVersion = -1;
  private stamp = 0;

  constructor() {
    this.prevObjectsF32.set(IDENTITY_MAT4, 0);
  }

  reset(): void {
    this.prevByObjectId.clear();
    this.hasPrevView = false;
    this.lastViewKey = '';
    this.lastHistoryVersion = -1;
    this.stamp = 0;
  }

  private ensureCapacity(slotCount: number): void {
    const neededFloats = slotCount * VISIBLE_SURFACE_PREV_OBJ_FLOATS;
    if (neededFloats <= this.prevObjectsF32.length) return;
    let nextSlots = Math.max(64, this.prevObjectsF32.length / VISIBLE_SURFACE_PREV_OBJ_FLOATS);
    while (nextSlots < slotCount) nextSlots *= 2;
    this.prevObjectsF32 = new Float32Array(nextSlots * VISIBLE_SURFACE_PREV_OBJ_FLOATS);
    this.prevObjectsF32.set(IDENTITY_MAT4, 0);
    this.prevObjectsU32 = new Uint32Array(this.prevObjectsF32.buffer);
    this.prevObjectsBytes = new Uint8Array(this.prevObjectsF32.buffer);
  }

  private packSlot(
    candIndex: number,
    objectId: number,
    world: Float32Array,
    offset: number,
    boundsMin: readonly [number, number, number],
    boundsMax: readonly [number, number, number],
    invalidMotion: boolean,
  ): void {
    let entry = this.prevByObjectId.get(objectId);
    if (entry === undefined) {
      entry = { prevWorld: new Float32Array(16), stamp: this.stamp };
      for (let k = 0; k < 16; k++) entry.prevWorld[k] = world[offset + k] ?? 0;
      this.prevByObjectId.set(objectId, entry);
    } else {
      entry.stamp = this.stamp;
    }
    const base = candIndex * VISIBLE_SURFACE_PREV_OBJ_FLOATS;
    this.prevObjectsF32.set(entry.prevWorld, base);
    this.prevObjectsF32[base + 16] = boundsMin[0];
    this.prevObjectsF32[base + 17] = boundsMin[1];
    this.prevObjectsF32[base + 18] = boundsMin[2];
    this.prevObjectsF32[base + 19] = 0;
    this.prevObjectsF32[base + 20] = boundsMax[0];
    this.prevObjectsF32[base + 21] = boundsMax[1];
    this.prevObjectsF32[base + 22] = boundsMax[2];
    this.prevObjectsF32[base + 23] = 0;
    this.prevObjectsU32[base + 24] = invalidMotion ? 3 : 0;
    this.prevObjectsF32[base + 25] = 0;
    this.prevObjectsF32[base + 26] = 0;
    this.prevObjectsF32[base + 27] = 0;
    // Commit current world transform as next frame's previous world transform
    for (let k = 0; k < 16; k++) entry.prevWorld[k] = world[offset + k] ?? 0;
  }

  private packObjectsRows(
    objects: KernelSceneObjects,
    startCandidate: number,
    invalidMotionObjectIds?: ReadonlySet<number>,
  ): number {
    this.candidateScratch.clear();
    let nextCand = startCandidate;
    for (const [entityId, row] of objects.rows) {
      if (row.skinned || row.skinSlot !== 0) continue;
      const cand = nextCand++;
      this.candidateScratch.set(entityId, cand);
      this.packSlot(
        cand,
        row.objectId,
        row.world,
        row.offset,
        row.localBoundsMin,
        row.localBoundsMax,
        invalidMotionObjectIds?.has(row.objectId) === true,
      );
    }
    return nextCand;
  }

  private pruneStaleEntries(totalObjects: number): void {
    if (this.prevByObjectId.size <= totalObjects) return;
    for (const [objId, entry] of this.prevByObjectId) {
      if (entry.stamp !== this.stamp) this.prevByObjectId.delete(objId);
    }
  }

  private packTemporalViewAndCommitHistory(camera: KernelStandardCameraInput): void {
    const currVp = camera.unjitteredViewProj ?? camera.viewProj;
    const viewKey = camera.viewHistoryKey ?? 'default';
    const histVer = camera.historyVersion ?? 0;
    const viewReset =
      !this.hasPrevView || viewKey !== this.lastViewKey || histVer !== this.lastHistoryVersion;
    const prevVp = viewReset ? currVp : this.prevUnjitteredVp;

    const near = camera.near ?? 0.1;
    const rawFar = projectionFar(camera) ?? 1000;
    const isOrtho = camera.projection === 'orthographic' || (camera.proj?.[15] ?? 0) > 0.5;
    const safeFar = Number.isFinite(rawFar) ? rawFar : isOrtho ? near + 1000 : 0;

    for (let i = 0; i < 16; i++) {
      this.temporalViewF32[i] = currVp[i] as number;
      this.temporalViewF32[16 + i] = prevVp[i] as number;
    }
    this.temporalViewF32[32] = near;
    this.temporalViewF32[33] = safeFar;
    this.temporalViewF32[34] = isOrtho ? 1 : 0;
    this.temporalViewF32[35] = 0;

    for (let i = 0; i < 16; i++) this.prevUnjitteredVp[i] = currVp[i] as number;
    this.hasPrevView = true;
    this.lastViewKey = viewKey;
    this.lastHistoryVersion = histVer;
  }

  sync(
    rootObjects: KernelSceneObjects,
    sceneSources: Iterable<KernelSceneSource>,
    camera: KernelStandardCameraInput | undefined,
    assets: KernelAssetApi,
    commitRootObjectsDelta: () => void,
    invalidMotionObjectIds?: ReadonlySet<number>,
  ): void {
    if (camera === undefined || typeof assets.uploadVisibleSurfaceData !== 'function') return;
    this.stamp += 1;

    let totalObjects = rootObjects.rows.size;
    for (const src of sceneSources) totalObjects += src.internalObjects.rows.size;
    this.ensureCapacity(totalObjects + 1);

    let nextCand = 1;
    if (rootObjects.rows.size > 0) {
      nextCand = this.packObjectsRows(rootObjects, nextCand, invalidMotionObjectIds);
      if (rootObjects.updateVisibleSurfaceCandidates(this.candidateScratch)) {
        commitRootObjectsDelta();
      }
    }

    for (const src of sceneSources) {
      const objs = src.internalObjects;
      if (objs.rows.size === 0) continue;
      nextCand = this.packObjectsRows(objs, nextCand, invalidMotionObjectIds);
      src.syncVisibleSurfaceCandidates(this.candidateScratch);
    }

    this.pruneStaleEntries(totalObjects);
    this.packTemporalViewAndCommitHistory(camera);

    const uploadByteLen = nextCand * VISIBLE_SURFACE_PREV_OBJ_BYTES;
    assets.uploadVisibleSurfaceData(
      EMPTY_ROWS,
      this.prevObjectsBytes.subarray(0, uploadByteLen),
      this.temporalViewBytes,
    );
  }
}
