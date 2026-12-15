// ECS visible-surface row table & per-instance temporal history tracker for RenderKernel.
// Produces detached 64-byte `VisibleSurfaceProjection.records` snapshots alongside
// GPU candidate/temporal upload tables (`KernelVisibleSurfaceData`). History advances
// strictly on committed GPU submission so rejected draws preserve prior-frame state.

import type { EntityHandle, World } from '@forgeax/engine-ecs';
import { Skin } from '@forgeax/engine-geometry/skinning';
import {
  type KernelStandardCameraInput,
  type KernelVisibleSurfaceData,
  VISIBLE_SURFACE_PREV_OBJ_BYTES,
  VISIBLE_SURFACE_PREV_OBJ_FLOATS,
  VISIBLE_SURFACE_TEMPORAL_VIEW_BYTES,
} from '@forgeax/engine-render-kernel';
import { GlobalTransform, MorphWeights, Transform } from '@forgeax/engine-scene';
import { unpackGen, unpackSlot } from '@forgeax/engine-types';
import { Instances } from '../components/instances';
import { MeshFilter } from '../components/mesh-filter';
import { MeshRenderer } from '../components/mesh-renderer';
import { Visibility } from '../components/visibility';
import { resolveVisibility } from '../extract/visibility';
import { VISIBLE_SURFACE_RECORD_WORDS } from '../raytracing/visible-surface';
import { isIdentityMat4At, writePoseMatrixAt } from './ecs-extract';
import type { EcsSceneSource } from './ecs-scene-source';

interface CommittedEntityInstances {
  readonly count: number;
  readonly generations: readonly number[];
}

interface CommittedObjectTemporal {
  readonly world: Float32Array;
  readonly materialHandle: number;
}

interface PendingVisibleSurfaceCommit {
  readonly viewProj: Float32Array;
  readonly entityInstances: Map<EntityHandle, CommittedEntityInstances>;
  readonly objectTemporal: Map<string, CommittedObjectTemporal>;
  readonly nextInstanceGeneration: number;
  readonly lane: 'automatic' | 'direct';
}

export interface PreparedEcsVisibleSurfaceFrame {
  readonly records: Uint32Array;
  readonly kernelData: KernelVisibleSurfaceData;
}

function multiplyMat4(
  a: Float32Array,
  b: Float32Array,
  bOffset: number,
  out: Float32Array,
  outOffset: number,
): void {
  const a00 = a[0] ?? 1;
  const a01 = a[1] ?? 0;
  const a02 = a[2] ?? 0;
  const a03 = a[3] ?? 0;
  const a10 = a[4] ?? 0;
  const a11 = a[5] ?? 1;
  const a12 = a[6] ?? 0;
  const a13 = a[7] ?? 0;
  const a20 = a[8] ?? 0;
  const a21 = a[9] ?? 0;
  const a22 = a[10] ?? 1;
  const a23 = a[11] ?? 0;
  const a30 = a[12] ?? 0;
  const a31 = a[13] ?? 0;
  const a32 = a[14] ?? 0;
  const a33 = a[15] ?? 1;
  for (let col = 0; col < 4; col++) {
    const bo = bOffset + col * 4;
    const b0 = b[bo] ?? 0;
    const b1 = b[bo + 1] ?? 0;
    const b2 = b[bo + 2] ?? 0;
    const b3 = b[bo + 3] ?? 0;
    const oo = outOffset + col * 4;
    out[oo] = a00 * b0 + a10 * b1 + a20 * b2 + a30 * b3;
    out[oo + 1] = a01 * b0 + a11 * b1 + a21 * b2 + a31 * b3;
    out[oo + 2] = a02 * b0 + a12 * b1 + a22 * b2 + a32 * b3;
    out[oo + 3] = a03 * b0 + a13 * b1 + a23 * b2 + a33 * b3;
  }
}

export class EcsVisibleSurfaceTracker {
  private hasCommittedFrame = false;
  private committedViewProj = new Float32Array(16);
  private committedEntityInstances = new Map<EntityHandle, CommittedEntityInstances>();
  private committedObjectTemporal = new Map<string, CommittedObjectTemporal>();
  private committedLane: 'automatic' | 'direct' | undefined;
  private nextInstanceGeneration = 1;
  private pendingCommit: PendingVisibleSurfaceCommit | undefined;

  prepare(
    world: World,
    ecsSource: EcsSceneSource,
    camera: KernelStandardCameraInput,
    lane: 'automatic' | 'direct',
    forceResetHzb = false,
  ): PreparedEcsVisibleSurfaceFrame {
    const vis = resolveVisibility(world);
    const q = world.query({
      read: [MeshFilter, MeshRenderer],
      optional: [GlobalTransform, Transform, Instances, Visibility, Skin, MorphWeights],
    });

    interface EntityEntry {
      readonly entity: EntityHandle;
      readonly slot: number;
      readonly generation: number;
      readonly assetHandle: number;
      readonly materials: readonly (number | undefined)[];
      readonly worldMat: Float32Array;
      readonly instances: Float32Array | undefined;
      readonly instanceCount: number;
      readonly mapping: NonNullable<ReturnType<EcsSceneSource['getEntityObjectMapping']>>;
      readonly submeshes: readonly {
        readonly indexed: boolean;
        readonly firstElement: number;
        readonly elementCount: number;
        readonly materialSlot: number;
      }[];
      readonly localAabb: Float32Array | undefined;
    }

    const entries: EntityEntry[] = [];
    if (q.ok) {
      q.value.forEach((row) => {
        const entity = row.entity;
        if (vis.effective(entity) === 'hidden') return;
        if (row.get(Skin) !== undefined || row.get(MorphWeights) !== undefined) {
          return;
        }
        const mapping = ecsSource.getEntityObjectMapping(entity);
        if (mapping === undefined) return;
        const filter = row.get(MeshFilter);
        const renderer = row.get(MeshRenderer);
        const meshKey = Number(filter.assetHandle);
        const subMeta = ecsSource.getMeshSubmeshMeta(meshKey);
        if (subMeta === undefined || subMeta.length === 0) return;
        const instComp = row.get(Instances);
        const instCount =
          instComp !== undefined && instComp.transforms.length >= 16
            ? Math.floor(instComp.transforms.length / 16)
            : 1;
        if (mapping.isInstanced && mapping.instanceCount !== instCount) return;
        const worldMat = new Float32Array(16);
        writePoseMatrixAt(row.get(GlobalTransform), row.get(Transform), worldMat, 0);
        const matHandles: (number | undefined)[] = [];
        for (let i = 0; i < renderer.materials.length; i++) {
          const h = renderer.materials[i];
          matHandles.push(h === undefined ? undefined : Number(h));
        }
        entries.push({
          entity,
          slot: unpackSlot(entity as unknown as number),
          generation: unpackGen(entity as unknown as number),
          assetHandle: meshKey >>> 0,
          materials: matHandles,
          worldMat,
          instances:
            instComp !== undefined && instComp.transforms.length >= 16
              ? instComp.transforms
              : undefined,
          instanceCount: instCount,
          mapping,
          submeshes: subMeta,
          localAabb: ecsSource.getMeshLocalAabb(meshKey),
        });
      });
    }

    entries.sort(
      (a, b) =>
        a.slot - b.slot || (a.entity as unknown as number) - (b.entity as unknown as number),
    );

    let totalRows = 0;
    for (const e of entries) {
      const subCount = Math.min(e.submeshes.length, e.mapping.subCount);
      totalRows += subCount * e.instanceCount;
    }

    const records = new Uint32Array(totalRows * VISIBLE_SURFACE_RECORD_WORDS);
    const visibleSurfaceRows = new Uint32Array(Math.max(4, totalRows));
    const prevObjectsBytes = new Uint8Array((totalRows + 1) * VISIBLE_SURFACE_PREV_OBJ_BYTES);
    const prevObjectsF32 = new Float32Array(prevObjectsBytes.buffer);
    const prevObjectsU32 = new Uint32Array(prevObjectsBytes.buffer);
    // Slot 0 = fallback identity matrix & degenerate bounds (conservatively visible, temporalFlags = 0)
    prevObjectsF32[0] = 1;
    prevObjectsF32[5] = 1;
    prevObjectsF32[10] = 1;
    prevObjectsF32[15] = 1;
    prevObjectsF32[16] = 1;
    prevObjectsF32[20] = -1;

    const candidateByObjectId = new Map<number, number>();
    const nextEntityInstances = new Map<EntityHandle, CommittedEntityInstances>();
    const nextObjectTemporal = new Map<string, CommittedObjectTemporal>();
    let genCursor = this.nextInstanceGeneration;

    let nextRow = 1;
    let candIndex = 1;
    const identityEntityScratch = new Float32Array(16);

    for (const e of entries) {
      const subCount = Math.min(e.submeshes.length, e.mapping.subCount);
      const isInstanced = e.instances !== undefined;
      let instGenerations: readonly number[];
      let instancesReseeded = false;
      if (isInstanced) {
        const prior = this.committedEntityInstances.get(e.entity);
        if (prior !== undefined && prior.count === e.instanceCount) {
          instGenerations = prior.generations;
        } else {
          const fresh: number[] = [];
          for (let i = 0; i < e.instanceCount; i++) {
            fresh.push(genCursor++);
          }
          instGenerations = fresh;
          instancesReseeded = true;
        }
        nextEntityInstances.set(e.entity, {
          count: e.instanceCount,
          generations: instGenerations,
        });
      } else {
        instGenerations = [0];
      }

      const baseRow = nextRow;
      nextRow += subCount * e.instanceCount;
      const entityIdentity = isIdentityMat4At(e.worldMat, 0);
      const bMinX = e.localAabb?.[0] ?? 1;
      const bMinY = e.localAabb?.[1] ?? 1;
      const bMinZ = e.localAabb?.[2] ?? 1;
      const bMaxX = e.localAabb?.[3] ?? -1;
      const bMaxY = e.localAabb?.[4] ?? -1;
      const bMaxZ = e.localAabb?.[5] ?? -1;

      let entityMaterialChanged = false;
      if (this.hasCommittedFrame && !instancesReseeded) {
        for (let s = 0; s < subCount; s++) {
          const subCheck = e.submeshes[s] as (typeof e.submeshes)[number];
          const matCheck = (e.materials[subCheck.materialSlot] ?? e.materials[0] ?? 0) >>> 0;
          const priorCheck = this.committedObjectTemporal.get(
            `${e.entity as unknown as number}:${s}:0`,
          );
          if (priorCheck !== undefined && priorCheck.materialHandle !== matCheck) {
            entityMaterialChanged = true;
            break;
          }
        }
      }

      for (let subIdx = 0; subIdx < subCount; subIdx++) {
        const sub = e.submeshes[subIdx] as (typeof e.submeshes)[number];
        const matHandle = (e.materials[sub.materialSlot] ?? e.materials[0] ?? 0) >>> 0;

        for (let instOrd = 0; instOrd < e.instanceCount; instOrd++) {
          const row = baseRow + subIdx * e.instanceCount + instOrd;
          const objectId = e.mapping.isInstanced
            ? e.mapping.baseId + instOrd * e.mapping.subCount + subIdx
            : e.mapping.baseId + subIdx;

          const currWorld = new Float32Array(16);
          if (e.instances !== undefined) {
            if (entityIdentity) {
              currWorld.set(e.instances.subarray(instOrd * 16, instOrd * 16 + 16));
            } else {
              multiplyMat4(e.worldMat, e.instances, instOrd * 16, currWorld, 0);
            }
          } else {
            currWorld.set(e.worldMat);
          }

          const objKey = `${e.entity as unknown as number}:${subIdx}:${instOrd}`;
          const priorObj = this.committedObjectTemporal.get(objKey);

          let prevWorld: Float32Array;
          let temporalFlags: number;
          if (!this.hasCommittedFrame) {
            prevWorld = currWorld;
            temporalFlags = 3; // reactive (1) + motion-invalid (2)
          } else if (instancesReseeded || priorObj === undefined) {
            prevWorld = currWorld;
            temporalFlags = 3;
          } else if (entityMaterialChanged || priorObj.materialHandle !== matHandle) {
            prevWorld = priorObj.world;
            temporalFlags = 3;
          } else {
            prevWorld = priorObj.world;
            temporalFlags = 0;
          }

          nextObjectTemporal.set(objKey, {
            world: currWorld,
            materialHandle: matHandle,
          });

          const recOff = (row - 1) * VISIBLE_SURFACE_RECORD_WORDS;
          records[recOff] = e.slot >>> 0;
          records[recOff + 1] = e.generation >>> 0;
          records[recOff + 2] = 0;
          records[recOff + 3] = (e.entity as unknown as number) >>> 0;
          records[recOff + 4] = instOrd >>> 0;
          records[recOff + 5] = (instGenerations[instOrd] ?? 0) >>> 0;
          records[recOff + 6] = subIdx >>> 0;
          records[recOff + 7] = matHandle;
          records[recOff + 8] = e.assetHandle;
          records[recOff + 9] = sub.firstElement >>> 0;
          records[recOff + 10] = sub.elementCount >>> 0;
          records[recOff + 11] = 0;
          records[recOff + 12] = sub.indexed ? 1 : 0;

          candidateByObjectId.set(objectId, candIndex);
          visibleSurfaceRows[candIndex - 1] = row >>> 0;

          const fBase = candIndex * VISIBLE_SURFACE_PREV_OBJ_FLOATS;
          prevObjectsF32.set(prevWorld, fBase);
          prevObjectsF32[fBase + 16] = bMinX;
          prevObjectsF32[fBase + 17] = bMinY;
          prevObjectsF32[fBase + 18] = bMinZ;
          prevObjectsF32[fBase + 19] = 0;
          prevObjectsF32[fBase + 20] = bMaxX;
          prevObjectsF32[fBase + 21] = bMaxY;
          prevObjectsF32[fBase + 22] = bMaxZ;
          prevObjectsF32[fBase + 23] = 0;
          prevObjectsU32[fBase + 24] = temporalFlags >>> 0;
          prevObjectsU32[fBase + 25] = 0;
          prevObjectsU32[fBase + 26] = 0;
          prevObjectsU32[fBase + 27] = 0;

          candIndex += 1;
        }
      }
    }
    void identityEntityScratch;

    const temporalViewBytes = new Uint8Array(VISIBLE_SURFACE_TEMPORAL_VIEW_BYTES);
    const temporalViewF32 = new Float32Array(temporalViewBytes.buffer);
    const currVpCopy = new Float32Array(16);
    currVpCopy.set(camera.viewProj.subarray(0, 16));
    const prevVp = this.hasCommittedFrame ? this.committedViewProj : currVpCopy;
    temporalViewF32.set(currVpCopy, 0);
    temporalViewF32.set(prevVp, 16);
    const proj = camera.proj;
    const isOrtho =
      proj !== undefined && Math.abs(proj[3] ?? 0) < 1e-6 && Math.abs(proj[11] ?? 0) < 1e-6;
    temporalViewF32[32] = camera.near ?? 0.1;
    temporalViewF32[33] = camera.far ?? 100;
    temporalViewF32[34] = isOrtho ? 1 : 0;
    temporalViewF32[35] = 0;

    const resetHzb =
      forceResetHzb ||
      !this.hasCommittedFrame ||
      (lane === 'automatic' && this.committedLane !== 'automatic');

    this.pendingCommit = {
      viewProj: currVpCopy,
      entityInstances: nextEntityInstances,
      objectTemporal: nextObjectTemporal,
      nextInstanceGeneration: genCursor,
      lane,
    };

    return {
      records,
      kernelData: {
        visibleSurfaceRows,
        prevObjectsBytes,
        temporalViewBytes,
        candidateByObjectId,
        resetHzb,
      },
    };
  }

  commitPreparedFrame(): void {
    const p = this.pendingCommit;
    if (p === undefined) return;
    this.committedViewProj.set(p.viewProj);
    this.committedEntityInstances = p.entityInstances;
    this.committedObjectTemporal = p.objectTemporal;
    this.nextInstanceGeneration = p.nextInstanceGeneration;
    this.committedLane = p.lane;
    this.hasCommittedFrame = true;
    this.pendingCommit = undefined;
  }

  discardPreparedFrame(): void {
    this.pendingCommit = undefined;
  }

  resetHistory(): void {
    this.hasCommittedFrame = false;
    this.committedEntityInstances.clear();
    this.committedObjectTemporal.clear();
    this.committedLane = undefined;
    this.pendingCommit = undefined;
  }
}
