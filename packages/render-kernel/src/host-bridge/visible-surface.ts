import { projectionFar } from '@forgeax/engine-shader/kernel-frame';
import { unpackGen, unpackSlot } from '@forgeax/engine-types';
import {
  type KernelStandardCameraInput,
  type KernelVisibleSurfaceData,
  kernelMat4Multiply,
  VISIBLE_SURFACE_PREV_OBJ_BYTES,
  VISIBLE_SURFACE_PREV_OBJ_FLOATS,
  VISIBLE_SURFACE_TEMPORAL_VIEW_BYTES,
} from '../core-index.js';
import { writeKernelPoseMatrixAt } from './scene-helpers.js';

const VISIBLE_SURFACE_RECORD_WORDS = 16;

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
  readonly entityInstances: Map<number, CommittedEntityInstances>;
  readonly objectTemporal: Map<string, CommittedObjectTemporal>;
  readonly nextInstanceGeneration: number;
  readonly lane: 'automatic' | 'direct';
}

export interface PreparedKernelVisibleSurfaceFrame {
  readonly records: Uint32Array;
  readonly kernelData: KernelVisibleSurfaceData;
}

export interface VisibleSurfaceSubmeshMeta {
  readonly indexed: boolean;
  readonly firstElement: number;
  readonly elementCount: number;
  readonly materialSlot: number;
}

export interface VisibleSurfaceSceneSourceLike {
  getTrackedSubmeshCount(entity: unknown): number;
  resolveMemberEntityId(
    entity: unknown,
    drawItemIndex?: number,
    instanceOrdinal?: number,
  ): number | undefined;
  getMeshSubmeshMeta(meshKey: number): readonly VisibleSurfaceSubmeshMeta[] | undefined;
  getMeshLocalAabb(meshKey: number): Float32Array | undefined;
}

export interface VisibleSurfaceHooks {
  readonly comps: {
    readonly MeshFilter: unknown;
    readonly MeshRenderer: unknown;
    readonly GlobalTransform: unknown;
    readonly Transform: unknown;
    readonly Instances: unknown;
    readonly Skin: unknown;
    readonly MorphWeights: unknown;
  };
  readonly isEntityHidden: (world: unknown, entity: unknown) => boolean;
}

interface VisibleSurfaceEntityEntry {
  readonly entity: unknown;
  readonly entityNum: number;
  readonly slot: number;
  readonly generation: number;
  readonly assetHandle: number;
  readonly materials: readonly (number | undefined)[];
  readonly worldMat: Float32Array;
  readonly instances: Float32Array | undefined;
  readonly instanceCount: number;
  readonly trackedSubCount: number;
  readonly submeshes: readonly VisibleSurfaceSubmeshMeta[];
  readonly localAabb: Float32Array | undefined;
}

function computeVisibleInstanceWorldMatrix(
  worldMat: Float32Array,
  instances: Float32Array | undefined,
  entityIdentity: boolean,
  instOrd: number,
): Float32Array {
  const currWorld = new Float32Array(16);
  if (instances !== undefined) {
    if (entityIdentity) currWorld.set(instances.subarray(instOrd * 16, instOrd * 16 + 16));
    else
      kernelMat4Multiply(worldMat, instances.subarray(instOrd * 16, instOrd * 16 + 16), currWorld);
  } else {
    currWorld.set(worldMat);
  }
  return currWorld;
}

function isIdentityMat4(m: Float32Array): boolean {
  for (let i = 0; i < 16; i++) if (m[i] !== (i % 5 === 0 ? 1 : 0)) return false;
  return true;
}

interface WorldQueryRowLike {
  readonly entity: unknown;
  get(comp: unknown): unknown;
}

function visibleMaterialHandle(
  e: VisibleSurfaceEntityEntry,
  sub: VisibleSurfaceSubmeshMeta,
): number {
  return (e.materials[sub.materialSlot] ?? e.materials[0] ?? 0) >>> 0;
}

function collectVisibleSurfaceEntries(
  world: unknown,
  ecsSource: VisibleSurfaceSceneSourceLike,
  hooks: VisibleSurfaceHooks,
): VisibleSurfaceEntityEntry[] {
  const { MeshFilter, MeshRenderer, GlobalTransform, Transform, Instances, Skin, MorphWeights } =
    hooks.comps;
  const q = (
    world as {
      query(s: unknown): {
        readonly ok: boolean;
        readonly value: { forEach(cb: (r: WorldQueryRowLike) => void): void };
      };
    }
  ).query({
    read: [MeshFilter, MeshRenderer],
    optional: [GlobalTransform, Transform, Instances, Skin, MorphWeights],
  });
  const entries: VisibleSurfaceEntityEntry[] = [];
  if (!q.ok) return entries;
  q.value.forEach((row) => {
    const entity = row.entity;
    if (hooks.isEntityHidden(world, entity)) return;
    if (row.get(Skin) !== undefined || row.get(MorphWeights) !== undefined) return;
    const trackedSubCount = ecsSource.getTrackedSubmeshCount(entity);
    if (trackedSubCount <= 0) return;
    const filter = row.get(MeshFilter) as { readonly assetHandle: unknown };
    const renderer = row.get(MeshRenderer) as { readonly materials: readonly unknown[] };
    const meshKey = Number(filter.assetHandle);
    const subMeta = ecsSource.getMeshSubmeshMeta(meshKey);
    if (!subMeta?.length) return;
    const instComp = row.get(Instances) as { readonly transforms: Float32Array } | undefined;
    const hasInst = instComp !== undefined && instComp.transforms.length >= 16;
    const instCount = hasInst ? Math.floor(instComp.transforms.length / 16) : 1;
    const worldMat = new Float32Array(16);
    writeKernelPoseMatrixAt(
      row.get(GlobalTransform) as never,
      row.get(Transform) as never,
      worldMat,
      0,
    );
    const entityNum = Number(entity);
    entries.push({
      entity,
      entityNum,
      slot: unpackSlot(entityNum),
      generation: unpackGen(entityNum),
      assetHandle: meshKey >>> 0,
      materials: Array.from(renderer.materials, (h) => (h === undefined ? undefined : Number(h))),
      worldMat,
      instances: hasInst ? instComp.transforms : undefined,
      instanceCount: instCount,
      trackedSubCount,
      submeshes: subMeta,
      localAabb: ecsSource.getMeshLocalAabb(meshKey),
    });
  });
  entries.sort((a, b) => a.slot - b.slot || a.entityNum - b.entityNum);
  return entries;
}

function writeVisibleSurfaceRecord(
  records: Uint32Array,
  row: number,
  e: VisibleSurfaceEntityEntry,
  instOrd: number,
  instGen: number,
  subIdx: number,
  matHandle: number,
  sub: VisibleSurfaceSubmeshMeta,
): void {
  const recOff = (row - 1) * VISIBLE_SURFACE_RECORD_WORDS;
  records[recOff] = e.slot >>> 0;
  records[recOff + 1] = e.generation >>> 0;
  records[recOff + 2] = 0;
  records[recOff + 3] = e.entityNum >>> 0;
  records[recOff + 4] = instOrd >>> 0;
  records[recOff + 5] = instGen >>> 0;
  records[recOff + 6] = subIdx >>> 0;
  records[recOff + 7] = matHandle;
  records[recOff + 8] = e.assetHandle;
  records[recOff + 9] = sub.firstElement >>> 0;
  records[recOff + 10] = sub.elementCount >>> 0;
  records[recOff + 11] = 0;
  records[recOff + 12] = sub.indexed ? 1 : 0;
}

function writePrevObjectSlot(
  prevObjectsF32: Float32Array,
  prevObjectsU32: Uint32Array,
  candIndex: number,
  prevWorld: Float32Array,
  localAabb: Float32Array | undefined,
  temporalFlags: number,
): void {
  const fBase = candIndex * VISIBLE_SURFACE_PREV_OBJ_FLOATS;
  prevObjectsF32.set(prevWorld, fBase);
  prevObjectsF32[fBase + 16] = localAabb?.[0] ?? 1;
  prevObjectsF32[fBase + 17] = localAabb?.[1] ?? 1;
  prevObjectsF32[fBase + 18] = localAabb?.[2] ?? 1;
  prevObjectsF32[fBase + 19] = 0;
  prevObjectsF32[fBase + 20] = localAabb?.[3] ?? -1;
  prevObjectsF32[fBase + 21] = localAabb?.[4] ?? -1;
  prevObjectsF32[fBase + 22] = localAabb?.[5] ?? -1;
  prevObjectsF32[fBase + 23] = 0;
  prevObjectsU32[fBase + 24] = temporalFlags >>> 0;
  prevObjectsU32[fBase + 25] = 0;
  prevObjectsU32[fBase + 26] = 0;
  prevObjectsU32[fBase + 27] = 0;
}

export class KernelVisibleSurfaceTracker {
  private hasCommittedFrame = false;
  private readonly committedViewProj = new Float32Array(16);
  private committedEntityInstances = new Map<number, CommittedEntityInstances>();
  private committedObjectTemporal = new Map<string, CommittedObjectTemporal>();
  private committedLane: 'automatic' | 'direct' | undefined;
  private nextInstanceGeneration = 1;
  private pendingCommit: PendingVisibleSurfaceCommit | undefined;

  private resolveInstanceGenerations(
    e: VisibleSurfaceEntityEntry,
    nextEntityInstances: Map<number, CommittedEntityInstances>,
    genRef: { value: number },
  ): { readonly generations: readonly number[]; readonly reseeded: boolean } {
    if (e.instances === undefined) return { generations: [0], reseeded: false };
    const prior = this.committedEntityInstances.get(e.entityNum);
    if (prior !== undefined && prior.count === e.instanceCount) {
      nextEntityInstances.set(e.entityNum, prior);
      return { generations: prior.generations, reseeded: false };
    }
    const fresh = Array.from({ length: e.instanceCount }, () => genRef.value++);
    nextEntityInstances.set(e.entityNum, { count: e.instanceCount, generations: fresh });
    return { generations: fresh, reseeded: true };
  }

  private didEntityMaterialChange(
    e: VisibleSurfaceEntityEntry,
    subCount: number,
    reseeded: boolean,
  ): boolean {
    if (!this.hasCommittedFrame || reseeded) return false;
    for (let s = 0; s < subCount; s++) {
      const subCheck = e.submeshes[s] as VisibleSurfaceSubmeshMeta;
      const matCheck = visibleMaterialHandle(e, subCheck);
      const priorCheck = this.committedObjectTemporal.get(`${e.entityNum}:${s}:0`);
      if (priorCheck !== undefined && priorCheck.materialHandle !== matCheck) return true;
    }
    return false;
  }

  private resolveTemporalState(
    currWorld: Float32Array,
    priorObj: CommittedObjectTemporal | undefined,
    reseeded: boolean,
    entityMatChanged: boolean,
    matHandle: number,
  ): { readonly prevWorld: Float32Array; readonly flags: number } {
    if (!this.hasCommittedFrame || reseeded || priorObj === undefined) {
      return { prevWorld: currWorld, flags: 3 };
    }
    if (entityMatChanged || priorObj.materialHandle !== matHandle) {
      return { prevWorld: priorObj.world, flags: 3 };
    }
    return { prevWorld: priorObj.world, flags: 0 };
  }

  prepare(
    world: unknown,
    ecsSource: VisibleSurfaceSceneSourceLike,
    hooks: VisibleSurfaceHooks,
    camera: KernelStandardCameraInput,
    lane: 'automatic' | 'direct',
    forceResetHzb = false,
  ): PreparedKernelVisibleSurfaceFrame {
    const entries = collectVisibleSurfaceEntries(world, ecsSource, hooks);
    let totalRows = 0;
    for (const e of entries) {
      totalRows += Math.min(e.submeshes.length, e.trackedSubCount) * e.instanceCount;
    }
    const records = new Uint32Array(totalRows * VISIBLE_SURFACE_RECORD_WORDS);
    const visibleSurfaceRows = new Uint32Array(Math.max(4, totalRows));
    const prevObjectsBytes = new Uint8Array((totalRows + 1) * VISIBLE_SURFACE_PREV_OBJ_BYTES);
    const prevObjectsF32 = new Float32Array(prevObjectsBytes.buffer);
    const prevObjectsU32 = new Uint32Array(prevObjectsBytes.buffer);
    prevObjectsF32[0] = 1;
    prevObjectsF32[5] = 1;
    prevObjectsF32[10] = 1;
    prevObjectsF32[15] = 1;
    prevObjectsF32[16] = 1;
    prevObjectsF32[20] = -1;

    const candidateByObjectId = new Map<number, number>();
    const nextEntityInstances = new Map<number, CommittedEntityInstances>();
    const nextObjectTemporal = new Map<string, CommittedObjectTemporal>();
    const genRef = { value: this.nextInstanceGeneration };
    let nextRow = 1;
    let candIndex = 1;

    for (const e of entries) {
      const subCount = Math.min(e.submeshes.length, e.trackedSubCount);
      const { generations, reseeded } = this.resolveInstanceGenerations(
        e,
        nextEntityInstances,
        genRef,
      );
      const baseRow = nextRow;
      nextRow += subCount * e.instanceCount;
      const entityIdentity = isIdentityMat4(e.worldMat);
      const entityMatChanged = this.didEntityMaterialChange(e, subCount, reseeded);

      for (let subIdx = 0; subIdx < subCount; subIdx++) {
        const sub = e.submeshes[subIdx] as VisibleSurfaceSubmeshMeta;
        const matHandle = visibleMaterialHandle(e, sub);
        for (let instOrd = 0; instOrd < e.instanceCount; instOrd++) {
          const row = baseRow + subIdx * e.instanceCount + instOrd;
          const sceneEntityId = ecsSource.resolveMemberEntityId(e.entity, subIdx, instOrd);
          const currWorld = computeVisibleInstanceWorldMatrix(
            e.worldMat,
            e.instances,
            entityIdentity,
            instOrd,
          );
          const objKey = `${e.entityNum}:${subIdx}:${instOrd}`;
          const { prevWorld, flags } = this.resolveTemporalState(
            currWorld,
            this.committedObjectTemporal.get(objKey),
            reseeded,
            entityMatChanged,
            matHandle,
          );
          nextObjectTemporal.set(objKey, { world: currWorld, materialHandle: matHandle });
          writeVisibleSurfaceRecord(
            records,
            row,
            e,
            instOrd,
            generations[instOrd] ?? 0,
            subIdx,
            matHandle,
            sub,
          );
          if (sceneEntityId !== undefined) candidateByObjectId.set(sceneEntityId, candIndex);
          visibleSurfaceRows[candIndex - 1] = row >>> 0;
          writePrevObjectSlot(
            prevObjectsF32,
            prevObjectsU32,
            candIndex,
            prevWorld,
            e.localAabb,
            flags,
          );
          candIndex += 1;
        }
      }
    }

    const temporalViewBytes = new Uint8Array(VISIBLE_SURFACE_TEMPORAL_VIEW_BYTES);
    const temporalViewF32 = new Float32Array(temporalViewBytes.buffer);
    const currVpCopy = new Float32Array(16);
    currVpCopy.set(camera.viewProj.subarray(0, 16));
    temporalViewF32.set(currVpCopy, 0);
    temporalViewF32.set(this.hasCommittedFrame ? this.committedViewProj : currVpCopy, 16);
    const proj = camera.proj;
    const isOrtho =
      proj !== undefined && Math.abs(proj[3] ?? 0) < 1e-6 && Math.abs(proj[11] ?? 0) < 1e-6;
    temporalViewF32[32] = camera.near ?? 0.1;
    const depthFar = projectionFar(camera) ?? 100;
    temporalViewF32[33] = Number.isFinite(depthFar) ? depthFar : 0;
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
      nextInstanceGeneration: genRef.value,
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
