// Dynamic per-object, per-instance, and per-skeleton velocity controller for Three.js Direct mode.
// Feeds `SceneVelocityKernelFeature` so moving Three.js `Mesh`, `InstancedMesh`, and `SkinnedMesh`
// objects emit accurate GPU motion vectors for TSR, TAA, and Motion Blur even under a stationary camera.

import {
  type BufferId,
  createSceneVelocityKernelFeature,
  FEATURE_SCENE_VELOCITY,
  type KernelAssetApi,
  type KernelRenderFeature,
  type KernelStandardPipelineFrame,
  type KernelStandardSceneRenderer,
  type MeshId,
  type SceneVelocityDrawItem,
  type SceneVelocityKernelFeatureHandle,
} from '@forgeax/engine-render-kernel';

const GPU_BUF_VERTEX = 0x20;
const GPU_BUF_COPY_DST = 0x08;
const GPU_BUF_UNIFORM = 0x40;
const GPU_BUF_STORAGE = 0x80;
const SKIN_UNIFORM_MAX_JOINTS = 128;
const IDENTITY_MAT4 = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);

export interface DirectVelocityCandidate {
  readonly threeId: number;
  readonly meshId: MeshId;
  readonly vertexCount: number;
  readonly indexCount: number;
  readonly isUint32: boolean;
  readonly layerMask: number;
  readonly worldElements: ArrayLike<number>;
  readonly worldVersion?: number | undefined;
  readonly instanceMatrices?: ArrayLike<number> | undefined;
  readonly instanceMatrixVersion?: number | undefined;
  readonly instanceCount?: number | undefined;
  readonly skinJoints?: Float32Array | undefined;
  readonly jointCount?: number | undefined;
}

interface RigidVelocityHistory {
  readonly currModel: Float32Array;
  readonly prevModel: Float32Array;
  lastWorldVer: number;
  wasMoving: boolean;
  stamp: number;
}

interface InstancedVelocityHistory {
  buffer: BufferId;
  capacity: number;
  prevWorldInstances: Float32Array;
  prevCount: number;
  packedBytes: Uint8Array;
  packedF32: Float32Array;
  lastWorldVer: number;
  lastInstVer: number;
  wasMoving: boolean;
  stamp: number;
}

interface SkinnedVelocityHistory {
  bufs: [BufferId, BufferId];
  capacityJoints: number;
  parity: 0 | 1;
  prevPalette: Float32Array;
  hasPrev: boolean;
  readonly currModel: Float32Array;
  readonly prevModel: Float32Array;
  stamp: number;
}

function matElem(m: ArrayLike<number>, index: number, fallback = 0): number {
  return m[index] ?? fallback;
}

function mulMat4ColMajor(
  out: Float32Array,
  outOff: number,
  a: ArrayLike<number>,
  b: ArrayLike<number>,
  bOff: number,
): void {
  const a00 = matElem(a, 0, 1),
    a01 = matElem(a, 1),
    a02 = matElem(a, 2),
    a03 = matElem(a, 3);
  const a10 = matElem(a, 4),
    a11 = matElem(a, 5, 1),
    a12 = matElem(a, 6),
    a13 = matElem(a, 7);
  const a20 = matElem(a, 8),
    a21 = matElem(a, 9),
    a22 = matElem(a, 10, 1),
    a23 = matElem(a, 11);
  const a30 = matElem(a, 12),
    a31 = matElem(a, 13),
    a32 = matElem(a, 14),
    a33 = matElem(a, 15, 1);
  for (let col = 0; col < 4; col++) {
    const bi = bOff + col * 4;
    const x = matElem(b, bi);
    const y = matElem(b, bi + 1);
    const z = matElem(b, bi + 2);
    const w = matElem(b, bi + 3);
    const oi = outOff + col * 4;
    out[oi] = a00 * x + a10 * y + a20 * z + a30 * w;
    out[oi + 1] = a01 * x + a11 * y + a21 * z + a31 * w;
    out[oi + 2] = a02 * x + a12 * y + a22 * z + a32 * w;
    out[oi + 3] = a03 * x + a13 * y + a23 * z + a33 * w;
  }
}

function matricesDiffer16(
  a: ArrayLike<number>,
  aOff: number,
  b: ArrayLike<number>,
  bOff: number,
): boolean {
  for (let k = 0; k < 16; k++) {
    if (Math.abs((a[aOff + k] ?? 0) - (b[bOff + k] ?? 0)) > 1e-6) return true;
  }
  return false;
}

function floatsDiffer(a: Float32Array, b: Float32Array): boolean {
  for (let k = 0; k < a.length; k++) {
    if (Math.abs((a[k] ?? 0) - (b[k] ?? 0)) > 1e-6) return true;
  }
  return false;
}

function copyElements16(
  dst: Float32Array,
  dstOff: number,
  src: ArrayLike<number>,
  srcOff = 0,
): void {
  for (let k = 0; k < 16; k++) dst[dstOff + k] = src[srcOff + k] ?? 0;
}

export class DirectSceneVelocityController {
  readonly featureName = FEATURE_SCENE_VELOCITY;
  readonly handle: SceneVelocityKernelFeatureHandle;
  private readonly assets: KernelAssetApi;
  private readonly supportsCompute: boolean;
  private readonly rigidById = new Map<number, RigidVelocityHistory>();
  private readonly instancedById = new Map<number, InstancedVelocityHistory>();
  private readonly skinnedById = new Map<number, SkinnedVelocityHistory>();
  private readonly candidatesScratch: DirectVelocityCandidate[] = [];
  private readonly drawsScratch: SceneVelocityDrawItem[] = [];
  private enabled = false;
  private stamp = 0;

  private constructor(
    assets: KernelAssetApi,
    handle: SceneVelocityKernelFeatureHandle,
    supportsCompute: boolean,
  ) {
    this.assets = assets;
    this.handle = handle;
    this.supportsCompute = supportsCompute;
  }

  static create(
    assets: KernelAssetApi,
    supportsCompute: boolean,
  ): DirectSceneVelocityController | undefined {
    const res = createSceneVelocityKernelFeature(assets, { supportsCompute });
    if (!res.ok) return undefined;
    res.value.setActive(false);
    (res.value.feature as { enabled?: boolean }).enabled = false;
    return new DirectSceneVelocityController(assets, res.value, supportsCompute);
  }

  get isEnabled(): boolean {
    return this.enabled;
  }

  get feature(): KernelRenderFeature<KernelStandardPipelineFrame> {
    return this.handle.feature;
  }

  getVelocityViewBytes(): Uint8Array {
    return this.handle.getVelocityViewBytes();
  }

  resetHistory(): void {
    this.handle.resetHistory();
    this.rigidById.clear();
    for (const st of this.instancedById.values()) st.prevCount = 0;
    for (const st of this.skinnedById.values()) st.hasPrev = false;
  }

  sync(
    renderer: KernelStandardSceneRenderer,
    wantActive: boolean,
    emitCoverage: boolean,
    collectCandidates: (out: DirectVelocityCandidate[]) => void,
  ): void {
    if (!wantActive && !this.enabled) return;
    this.handle.setEmitCoverage(emitCoverage);
    if (wantActive !== this.enabled) {
      this.enabled = wantActive;
      const topoChanged = this.handle.setActive(wantActive);
      renderer.setFeatureEnabled(this.featureName, wantActive);
      if (topoChanged) renderer.invalidateFeatureGraph();
      if (!wantActive) {
        this.handle.setDraws([]);
        return;
      }
    }
    if (!wantActive) return;

    this.stamp += 1;
    this.candidatesScratch.length = 0;
    this.drawsScratch.length = 0;
    collectCandidates(this.candidatesScratch);

    for (let i = 0; i < this.candidatesScratch.length; i++) {
      const c = this.candidatesScratch[i];
      if (c === undefined) continue;
      if (c.instanceMatrices !== undefined && (c.instanceCount ?? 0) > 0) {
        const item = this.syncInstancedCandidate(c);
        if (item !== undefined) this.drawsScratch.push(item);
      } else if (c.skinJoints !== undefined && (c.jointCount ?? 0) > 0) {
        const item = this.syncSkinnedCandidate(c);
        if (item !== undefined) this.drawsScratch.push(item);
      } else {
        this.drawsScratch.push(this.syncRigidCandidate(c));
      }
    }

    this.pruneStaleEntries();
    this.handle.setDraws(this.drawsScratch);
  }

  private syncRigidCandidate(c: DirectVelocityCandidate): SceneVelocityDrawItem {
    let st = this.rigidById.get(c.threeId);
    let moved = false;
    const worldVer = c.worldVersion ?? -1;
    if (st === undefined) {
      const curr = new Float32Array(16);
      for (let k = 0; k < 16; k++) curr[k] = c.worldElements[k] ?? 0;
      st = {
        currModel: curr,
        prevModel: new Float32Array(curr),
        lastWorldVer: worldVer,
        wasMoving: false,
        stamp: this.stamp,
      };
      this.rigidById.set(c.threeId, st);
    } else if (worldVer >= 0 && worldVer === st.lastWorldVer) {
      if (st.wasMoving) {
        st.prevModel.set(st.currModel);
        st.wasMoving = false;
      }
      st.stamp = this.stamp;
    } else {
      st.prevModel.set(st.currModel);
      for (let k = 0; k < 16; k++) st.currModel[k] = c.worldElements[k] ?? 0;
      moved = matricesDiffer16(st.currModel, 0, st.prevModel, 0);
      st.lastWorldVer = worldVer;
      st.wasMoving = moved;
      st.stamp = this.stamp;
    }
    return {
      meshId: c.meshId,
      vertexCount: c.vertexCount,
      indexBuf: undefined,
      indexCount: c.indexCount,
      isUint32: c.isUint32,
      currModel: st.currModel,
      prevModel: st.prevModel,
      writeVelocity: moved,
      motionValid: true,
      reactive: 0,
      renderLayers: c.layerMask,
    };
  }

  private ensureInstancedHistory(
    threeId: number,
    count: number,
  ): InstancedVelocityHistory | undefined {
    const existing = this.instancedById.get(threeId);
    if (existing !== undefined && existing.capacity >= count) {
      existing.stamp = this.stamp;
      return existing;
    }
    if (existing !== undefined) this.assets.destroyBuffer(existing.buffer);
    const cap = Math.max(count, 16);
    const bufRes = this.assets.createBuffer({
      size: cap * 128,
      usage: GPU_BUF_VERTEX | GPU_BUF_COPY_DST,
      label: `three.direct.vel.inst.${threeId}`,
    });
    if (!bufRes.ok) return undefined;
    const packedF32 = new Float32Array(cap * 32);
    const prevWorldInstances = new Float32Array(cap * 16);
    const prevCount = existing?.prevCount ?? 0;
    if (existing !== undefined && prevCount > 0) {
      prevWorldInstances.set(existing.prevWorldInstances.subarray(0, prevCount * 16), 0);
    }
    const created: InstancedVelocityHistory = {
      buffer: bufRes.value,
      capacity: cap,
      prevWorldInstances,
      prevCount,
      packedBytes: new Uint8Array(packedF32.buffer),
      packedF32,
      lastWorldVer: -1,
      lastInstVer: -1,
      wasMoving: false,
      stamp: this.stamp,
    };
    this.instancedById.set(threeId, created);
    return created;
  }

  private settleStationaryInstancedHistory(st: InstancedVelocityHistory, count: number): void {
    if (!st.wasMoving) return;
    for (let idx = 0; idx < count; idx++) {
      const dstBase = idx * 32;
      copyElements16(st.packedF32, dstBase + 16, st.packedF32, dstBase);
    }
    this.assets.writeBuffer(st.buffer, 0, st.packedBytes.subarray(0, count * 128));
    st.wasMoving = false;
  }

  private syncInstancedCandidate(c: DirectVelocityCandidate): SceneVelocityDrawItem | undefined {
    const count = c.instanceCount ?? 0;
    const instArr = c.instanceMatrices as ArrayLike<number>;
    const st = this.ensureInstancedHistory(c.threeId, count);
    if (st === undefined) return undefined;
    const worldVer = c.worldVersion ?? -1;
    const instVer = c.instanceMatrixVersion ?? -1;
    let anyMoved = false;
    if (
      st.prevCount === count &&
      worldVer >= 0 &&
      instVer >= 0 &&
      worldVer === st.lastWorldVer &&
      instVer === st.lastInstVer
    ) {
      this.settleStationaryInstancedHistory(st, count);
    } else {
      for (let idx = 0; idx < count; idx++) {
        const dstBase = idx * 32;
        const prevOff = idx * 16;
        mulMat4ColMajor(st.packedF32, dstBase, c.worldElements, instArr, prevOff);
        const hasPrev = idx < st.prevCount;
        copyElements16(
          st.packedF32,
          dstBase + 16,
          hasPrev ? st.prevWorldInstances : st.packedF32,
          hasPrev ? prevOff : dstBase,
        );
        if (hasPrev && !anyMoved) {
          anyMoved = matricesDiffer16(st.packedF32, dstBase, st.packedF32, dstBase + 16);
        }
        copyElements16(st.prevWorldInstances, prevOff, st.packedF32, dstBase);
      }
      st.prevCount = count;
      st.lastWorldVer = worldVer;
      st.lastInstVer = instVer;
      st.wasMoving = anyMoved;
      this.assets.writeBuffer(st.buffer, 0, st.packedBytes.subarray(0, count * 128));
    }
    return {
      meshId: c.meshId,
      vertexCount: c.vertexCount,
      indexBuf: undefined,
      indexCount: c.indexCount,
      isUint32: c.isUint32,
      currModel: IDENTITY_MAT4,
      prevModel: IDENTITY_MAT4,
      writeVelocity: anyMoved,
      motionValid: true,
      reactive: 0,
      instanceCount: count,
      instanceBuf: st.buffer,
      renderLayers: c.layerMask,
    };
  }

  private ensureSkinnedHistory(
    threeId: number,
    jointCap: number,
    world: ArrayLike<number>,
  ): SkinnedVelocityHistory | undefined {
    const existing = this.skinnedById.get(threeId);
    if (existing !== undefined && existing.capacityJoints >= jointCap) {
      existing.prevModel.set(existing.currModel);
      copyElements16(existing.currModel, 0, world);
      existing.stamp = this.stamp;
      return existing;
    }
    if (existing !== undefined) {
      this.assets.destroyBuffer(existing.bufs[0]);
      this.assets.destroyBuffer(existing.bufs[1]);
    }
    const usage = (this.supportsCompute ? GPU_BUF_STORAGE : GPU_BUF_UNIFORM) | GPU_BUF_COPY_DST;
    const b0 = this.assets.createBuffer({
      size: jointCap * 64,
      usage,
      label: `three.vel.skin0.${threeId}`,
    });
    const b1 = this.assets.createBuffer({
      size: jointCap * 64,
      usage,
      label: `three.vel.skin1.${threeId}`,
    });
    if (!b0.ok || !b1.ok) {
      if (b0.ok) this.assets.destroyBuffer(b0.value);
      if (b1.ok) this.assets.destroyBuffer(b1.value);
      return undefined;
    }
    const currM = new Float32Array(16);
    copyElements16(currM, 0, world);
    const created: SkinnedVelocityHistory = {
      bufs: [b0.value, b1.value],
      capacityJoints: jointCap,
      parity: 0,
      prevPalette: new Float32Array(jointCap * 16),
      hasPrev: false,
      currModel: currM,
      prevModel: new Float32Array(currM),
      stamp: this.stamp,
    };
    this.skinnedById.set(threeId, created);
    return created;
  }

  private syncSkinnedCandidate(c: DirectVelocityCandidate): SceneVelocityDrawItem | undefined {
    const rawJoints = c.jointCount ?? 0;
    const jointCap = this.supportsCompute ? Math.max(rawJoints, 1) : SKIN_UNIFORM_MAX_JOINTS;
    const effectiveJoints = Math.min(rawJoints, jointCap);
    const st = this.ensureSkinnedHistory(c.threeId, jointCap, c.worldElements);
    if (st === undefined) return undefined;
    const sliceF32 = (c.skinJoints as Float32Array).subarray(0, effectiveJoints * 16);
    const currBytes = new Uint8Array(sliceF32.buffer, sliceF32.byteOffset, sliceF32.byteLength);
    const currBuf = st.bufs[st.parity];
    const prevBuf = st.bufs[(st.parity ^ 1) as 0 | 1];
    this.assets.writeBuffer(currBuf, 0, currBytes);
    let moved = matricesDiffer16(st.currModel, 0, st.prevModel, 0);
    if (!st.hasPrev) {
      this.assets.writeBuffer(prevBuf, 0, currBytes);
      st.hasPrev = true;
    } else if (!moved) {
      moved = floatsDiffer(sliceF32, st.prevPalette.subarray(0, sliceF32.length));
    }
    st.prevPalette.set(sliceF32, 0);
    st.parity = (st.parity ^ 1) as 0 | 1;
    return {
      meshId: c.meshId,
      vertexCount: c.vertexCount,
      indexBuf: undefined,
      indexCount: c.indexCount,
      isUint32: c.isUint32,
      currModel: st.currModel,
      prevModel: st.prevModel,
      writeVelocity: moved,
      motionValid: true,
      reactive: 0,
      currJointsBuf: currBuf,
      prevJointsBuf: prevBuf,
      jointCount: effectiveJoints,
      renderLayers: c.layerMask,
    };
  }

  private pruneStaleEntries(): void {
    for (const [id, st] of this.rigidById) {
      if (st.stamp !== this.stamp) this.rigidById.delete(id);
    }
    for (const [id, st] of this.instancedById) {
      if (st.stamp !== this.stamp) {
        this.assets.destroyBuffer(st.buffer);
        this.instancedById.delete(id);
      }
    }
    for (const [id, st] of this.skinnedById) {
      if (st.stamp !== this.stamp) {
        this.assets.destroyBuffer(st.bufs[0]);
        this.assets.destroyBuffer(st.bufs[1]);
        this.skinnedById.delete(id);
      }
    }
  }

  dispose(): void {
    for (const st of this.instancedById.values()) this.assets.destroyBuffer(st.buffer);
    this.instancedById.clear();
    for (const st of this.skinnedById.values()) {
      this.assets.destroyBuffer(st.bufs[0]);
      this.assets.destroyBuffer(st.bufs[1]);
    }
    this.skinnedById.clear();
    this.rigidById.clear();
    this.handle.dispose();
  }
}
