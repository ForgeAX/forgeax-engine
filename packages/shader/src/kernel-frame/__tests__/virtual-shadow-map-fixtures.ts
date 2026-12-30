import { CLUSTER_LOD_OPAQUE_QUEUE } from '../cluster-lod/index.js';
import type {
  DirectRowIndirectMaterialMeta,
  DirectRowIndirectObjectInfo,
} from '../direct-row-indirect.js';
import type { KernelAssetApi, RenderKernelExecutionTarget } from '../kernel-interfaces.js';
import type { BufferId, MaterialId, MeshId, ShaderProgramId } from '../kernel-primitives.js';
import { OBJ_FLAG_CAST_SHADOW, OBJ_FLAG_VISIBLE } from '../scene-delta.js';
import type { CachedMaterialRecord, CachedMeshRecord } from '../standard-renderer-resources.js';

export function createMockVsmAssetEnv(
  maxStorageBindingBytes = 134_217_728,
  maxBufferBytes = maxStorageBindingBytes * 2,
) {
  let nextBuf = 1;
  let nextProg = 1;
  const liveBuffers = new Map<number, { readonly size: number; readonly label: string }>();
  const writes = new Map<number, Uint8Array>();
  const lastWriteBytes = new Map<number, number>();
  const destroyed: number[] = [];
  const kernel: RenderKernelExecutionTarget = {
    supportsCompute: () => true,
    supportsStorageTexture: () => true,
    deviceLimits: () => ({
      maxStorageBuffersPerShaderStage: 8,
      maxStorageBufferBindingSize: maxStorageBindingBytes,
      maxBufferSize: maxBufferBytes,
    }),
  } as unknown as RenderKernelExecutionTarget;
  const assets: KernelAssetApi = {
    createBuffer(desc: Parameters<KernelAssetApi['createBuffer']>[0]) {
      const id = nextBuf++ as BufferId;
      liveBuffers.set(id, { size: desc.size, label: desc.label ?? '' });
      return { ok: true as const, value: id };
    },
    writeBuffer(id: BufferId, offset: number, data: Uint8Array) {
      const bytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
      let dst = writes.get(id);
      if (!dst || dst.byteLength < offset + bytes.byteLength) {
        const next = new Uint8Array(
          Math.max(liveBuffers.get(id)?.size ?? 0, offset + bytes.byteLength),
        );
        if (dst) next.set(dst);
        dst = next;
        writes.set(id, dst);
      }
      dst.set(bytes, offset);
      lastWriteBytes.set(id, bytes.byteLength);
      return { ok: true as const, value: undefined };
    },
    destroyBuffer(id: BufferId) {
      liveBuffers.delete(id);
      destroyed.push(id);
    },
    registerShaderProgram() {
      return { ok: true as const, value: nextProg++ as unknown as ShaderProgramId };
    },
    destroyShaderProgram() {},
  } as unknown as KernelAssetApi;
  return { kernel, assets, liveBuffers, writes, lastWriteBytes, destroyed };
}

export function makeMockCamera() {
  return {
    position: [0, 4, 6] as const,
    forward: [0, -0.4, -0.9165] as const,
    up: [0, 1, 0] as const,
    near: 0.1,
    far: 100,
    fovYRadians: Math.PI / 3,
    aspect: 1,
    view: new Float32Array(16),
    proj: new Float32Array(16),
    viewProj: new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]),
  };
}

export function makeMockCasterFixtures(regularCount: number) {
  const meshId = 10 as MeshId;
  const matId = 20 as MaterialId;
  const meshesById = new Map<MeshId, CachedMeshRecord>([
    [
      meshId,
      {
        meshId,
        indexCount: 36,
        vertexCount: 24,
        isUint32Index: false,
        vertexStrideBytes: 48,
        boundsMin: [-0.5, -0.5, -0.5],
        boundsMax: [0.5, 0.5, 0.5],
        submeshes: [
          { firstIndex: 0, indexCount: 36, baseVertex: 0, firstVertex: 0, vertexCount: 24 },
        ],
      } as unknown as CachedMeshRecord,
    ],
  ]);
  const matRec = {
    materialId: matId,
    input: { key: 'm0', baseColor: [1, 1, 1, 1] as const },
    baseColor: [1, 1, 1, 1] as const,
    params: new Float32Array(16),
    masked: false,
    transparent: false,
    canDiscard: false,
  } as unknown as CachedMaterialRecord;
  const materialsByKey = new Map([['m0', matRec]]);
  const materialsById = new Map([[matId, matRec]]);
  const materialMetaById = new Map<MaterialId, DirectRowIndirectMaterialMeta>([
    [matId, { renderStateBits: 0 } as DirectRowIndirectMaterialMeta],
  ]);
  const world = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 1, -2, 1]);
  const objects = new Map<number, DirectRowIndirectObjectInfo>();
  const rowToObjectId = new Uint32Array(regularCount);
  for (let i = 0; i < regularCount; i++) {
    const objId = i + 1;
    rowToObjectId[i] = objId;
    objects.set(objId, {
      objectId: objId,
      meshKey: 'mesh0',
      materialKey: 'm0',
      meshId,
      materialId: matId,
      submeshStart: 0,
      layerMask: 0xffff_ffff,
      objFlags: OBJ_FLAG_VISIBLE | OBJ_FLAG_CAST_SHADOW,
      queue: CLUSTER_LOD_OPAQUE_QUEUE,
      baseQueue: 2000,
      skinned: false,
      skinSlot: 0,
      localBoundsMin: [-0.5, -0.5, -0.5],
      localBoundsMax: [0.5, 0.5, 0.5],
      world,
      offset: 0,
    } as unknown as DirectRowIndirectObjectInfo);
  }
  return { meshesById, materialsByKey, materialsById, materialMetaById, rowToObjectId, objects };
}
