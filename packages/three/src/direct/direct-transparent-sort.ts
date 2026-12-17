import { OBJ_FLAG_TRANSPARENT, type UpsertObjectInput } from '@forgeax/engine-render-kernel';
import type { BufferGeometry, Object3D } from 'three/src/Three.Core.js';
import type { TrackedMeshState, TrackedRow } from './direct-scene-sink';

interface TransparentSortItem {
  row: TrackedRow;
  id: number;
  object: Object3D;
  geometry: BufferGeometry | undefined;
  material: unknown;
  group: null;
  z: number;
  renderOrder: number;
  groupOrder: number;
  passOrder: number;
  transBackTier: number;
}

/** Tracks transparent rows and assigns their ordered draw queues. */
export class DirectTransparentSort {
  private readonly states: TrackedMeshState[] = [];
  private readonly pool: TransparentSortItem[] = [];
  private readonly scratch: TransparentSortItem[] = [];

  track(state: TrackedMeshState, epoch: number): void {
    if (state.lastTransparentEpoch === epoch) return;
    state.lastTransparentEpoch = epoch;
    this.states.push(state);
  }

  beginFrame(): void {
    this.states.length = 0;
  }

  clear(): void {
    this.beginFrame();
    this.pool.length = 0;
    this.scratch.length = 0;
  }

  private projectTransparentRowDepth(
    state: TrackedMeshState,
    row: TrackedRow,
    viewProj: Float32Array,
  ): number {
    // Match Three.js RenderLists / StandardDrawingPipeline:
    // - InstancedMesh sorts by its own matrixWorld origin.
    // - Regular transparent meshes sort by geometry.boundingSphere.center transformed by
    //   matrixWorld and projected to clip-space Z via viewProj (matching Vector4.applyMatrix4(viewProj).z,
    //   which is strictly monotonic with depth in front of the camera so co-located meshes sharing
    //   origin (0,0,0) sort accurately back-to-front while keeping RenderItem.z exact).
    const isInst =
      (state.sourceObject as { readonly isInstancedMesh?: boolean }).isInstancedMesh === true;
    const m = isInst ? state.sourceObject.matrixWorld.elements : row.world;
    const base = isInst ? 0 : row.offset;
    let x = m[base + 12] as number;
    let y = m[base + 13] as number;
    let pz = m[base + 14] as number;
    if (!isInst && state.lastGeometry !== undefined) {
      if (state.lastGeometry.boundingSphere === null) {
        state.lastGeometry.computeBoundingSphere();
      }
      const bs = state.lastGeometry.boundingSphere;
      if (bs !== null) {
        const cx = bs.center.x;
        const cy = bs.center.y;
        const cz = bs.center.z;
        x =
          (m[base] as number) * cx +
          (m[base + 4] as number) * cy +
          (m[base + 8] as number) * cz +
          x;
        y =
          (m[base + 1] as number) * cx +
          (m[base + 5] as number) * cy +
          (m[base + 9] as number) * cz +
          y;
        pz =
          (m[base + 2] as number) * cx +
          (m[base + 6] as number) * cy +
          (m[base + 10] as number) * cz +
          pz;
      }
    }
    const cz =
      (viewProj[2] as number) * x +
      (viewProj[6] as number) * y +
      (viewProj[10] as number) * pz +
      (viewProj[14] as number);
    const cw =
      (viewProj[3] as number) * x +
      (viewProj[7] as number) * y +
      (viewProj[11] as number) * pz +
      (viewProj[15] as number);
    // viewProj is Reverse-Z (cz = cw - z_fwd); recover forward-Z clip-space Z (matching
    // Three.js Vector4.applyMatrix4(projScreenMatrix).z) so RenderItem.z is exact and b.z - a.z
    // sorts back-to-front.
    return cw - cz;
  }

  private collectTransparentSortItems(
    epoch: number,
    cameraMask: number,
    viewProj: Float32Array | undefined,
  ): { readonly items: TransparentSortItem[]; readonly hasTransmission: boolean } {
    const items = this.scratch;
    items.length = 0;
    let poolIdx = 0;
    let hasTransmission = false;
    const transStates = this.states;
    for (let i = 0; i < transStates.length; i++) {
      const state = transStates[i] as TrackedMeshState;
      if (state.lastEpoch !== epoch) continue;
      for (let r = 0; r < state.rows.length; r++) {
        const row = state.rows[r] as TrackedRow;
        if ((row.objFlags & OBJ_FLAG_TRANSPARENT) === 0) continue;
        if ((row.layerMask & cameraMask) === 0) continue;
        if (row.isTransmission === true) hasTransmission = true;
        const z =
          viewProj !== undefined ? this.projectTransparentRowDepth(state, row, viewProj) : 0;
        let rec = this.pool[poolIdx];
        if (rec === undefined) {
          rec = {
            row,
            id: state.threeId,
            object: state.sourceObject,
            geometry: state.lastGeometry,
            material: state.lastMaterial,
            group: null,
            z,
            renderOrder: state.renderOrder ?? 0,
            groupOrder: state.groupOrder ?? 0,
            passOrder: row.doubleSidePass ?? 0,
            transBackTier: row.transmissionBack === true ? 0 : 1,
          };
          this.pool.push(rec);
        } else {
          rec.row = row;
          rec.id = state.threeId;
          rec.object = state.sourceObject;
          rec.geometry = state.lastGeometry;
          rec.material = state.lastMaterial;
          rec.z = z;
          rec.renderOrder = state.renderOrder ?? 0;
          rec.groupOrder = state.groupOrder ?? 0;
          rec.passOrder = row.doubleSidePass ?? 0;
          rec.transBackTier = row.transmissionBack === true ? 0 : 1;
        }
        poolIdx += 1;
        items.push(rec);
      }
    }
    return { items, hasTransmission };
  }

  private sortTransparentItems(
    items: TransparentSortItem[],
    sortObjects: boolean,
    transparentSort:
      | ((
          a: { id: number; z: number; renderOrder: number; groupOrder: number },
          b: { id: number; z: number; renderOrder: number; groupOrder: number },
        ) => number)
      | null
      | undefined,
  ): void {
    if (!sortObjects) {
      items.sort((a, b) => a.transBackTier - b.transBackTier || a.passOrder - b.passOrder);
      return;
    }
    if (transparentSort != null) {
      items.sort(
        (a, b) =>
          a.transBackTier - b.transBackTier || transparentSort(a, b) || a.passOrder - b.passOrder,
      );
      return;
    }
    items.sort(
      (a, b) =>
        a.transBackTier - b.transBackTier ||
        a.groupOrder - b.groupOrder ||
        a.renderOrder - b.renderOrder ||
        b.z - a.z ||
        a.id - b.id ||
        a.passOrder - b.passOrder,
    );
  }

  applyBuckets(
    epoch: number,
    cameraMask: number,
    upserts: UpsertObjectInput[],
    transparentSort:
      | ((
          a: { id: number; z: number; renderOrder: number; groupOrder: number },
          b: { id: number; z: number; renderOrder: number; groupOrder: number },
        ) => number)
      | null
      | undefined,
    viewProj: Float32Array | undefined,
    sortObjects = true,
  ):
    | {
        readonly queueCount: number;
        readonly hasTransmission: boolean;
        readonly transmissionPreEnd: number;
        readonly transmissionBackEnd: number;
      }
    | undefined {
    const { items, hasTransmission } = this.collectTransparentSortItems(
      epoch,
      cameraMask,
      viewProj,
    );
    if (items.length === 0 || (items.length <= 1 && !hasTransmission)) {
      return undefined;
    }
    this.sortTransparentItems(items, sortObjects, transparentSort);
    const maxBuckets = Math.min(items.length, 1000);
    let transmissionPreEnd = maxBuckets;
    let transmissionBackEnd = 0;
    let bucketCursor = -1;
    let prevId = -1;
    let prevPass = -1;
    let prevTier = -1;
    for (let i = 0; i < items.length; i++) {
      const item = items[i] as (typeof items)[number];
      const row = item.row;
      if (item.id !== prevId || item.passOrder !== prevPass || item.transBackTier !== prevTier) {
        bucketCursor += 1;
        prevId = item.id;
        prevPass = item.passOrder;
        prevTier = item.transBackTier;
      }
      const bucketIdx = Math.min(bucketCursor, maxBuckets - 1);
      const targetQueue = 3000 + bucketIdx;
      if (row.queue !== targetQueue) {
        row.queue = targetQueue;
        upserts.push(row);
      }
      if (row.isTransmission === true && bucketIdx < transmissionPreEnd) {
        transmissionPreEnd = bucketIdx;
      }
      if (row.transmissionBack === true && bucketIdx + 1 > transmissionBackEnd) {
        transmissionBackEnd = bucketIdx + 1;
      }
    }
    const usedBuckets = Math.min(bucketCursor + 1, maxBuckets);
    if (!hasTransmission) {
      return {
        queueCount: usedBuckets,
        hasTransmission: false,
        transmissionPreEnd: 0,
        transmissionBackEnd: 0,
      };
    }
    return {
      queueCount: usedBuckets,
      hasTransmission: true,
      transmissionPreEnd: Math.min(transmissionPreEnd, usedBuckets),
      transmissionBackEnd: Math.min(Math.max(transmissionBackEnd, transmissionPreEnd), usedBuckets),
    };
  }
}
