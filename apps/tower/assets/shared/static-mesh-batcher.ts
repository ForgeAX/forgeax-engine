import { createMeshBuilder } from '@forgeax/engine/geometry';
import type { AssetGuid, MeshAsset, Submesh } from '@forgeax/engine/types';
import { guidText } from './asset-refs.ts';
import type { Vec3 } from './hall-layout.ts';

export type BatchQuatTuple = readonly [number, number, number, number];

export interface StaticMeshBatchInstance {
  readonly mesh: MeshAsset;
  readonly pos: Vec3;
  readonly scale?: Vec3;
  readonly quat?: BatchQuatTuple;
  readonly materialOverride?: AssetGuid;
}

interface MaterialBucket {
  readonly slotName: string;
  readonly defaultMaterial: AssetGuid;
  readonly positions: number[];
  readonly normals: number[];
  readonly uvs: number[];
  readonly tangents: number[];
  readonly indices: number[];
  vertexCount: number;
}

function quatToMat3(q: BatchQuatTuple): readonly [
  number, number, number,
  number, number, number,
  number, number, number,
] {
  const [x, y, z, w] = q;
  const x2 = x + x;
  const y2 = y + y;
  const z2 = z + z;
  const xx = x * x2;
  const xy = x * y2;
  const xz = x * z2;
  const yy = y * y2;
  const yz = y * z2;
  const zz = z * z2;
  const wx = w * x2;
  const wy = w * y2;
  const wz = w * z2;
  return [
    1 - (yy + zz), xy - wz, xz + wy,
    xy + wz, 1 - (xx + zz), yz - wx,
    xz - wy, yz + wx, 1 - (xx + yy),
  ];
}

function toFloat32View(
  raw: ArrayBuffer | Float32Array | Uint16Array | undefined,
): Float32Array | undefined {
  if (raw === undefined) return undefined;
  if (raw instanceof Float32Array) return raw;
  if (raw instanceof ArrayBuffer) return new Float32Array(raw);
  return undefined;
}

function appendInstance(
  inst: StaticMeshBatchInstance,
  buckets: Map<string, MaterialBucket>,
  bucketOrder: MaterialBucket[],
  usedSlotNames: Set<string>,
): void {
  const { mesh, pos } = inst;
  const scale: Vec3 = inst.scale ?? [1, 1, 1];
  const quat: BatchQuatTuple = inst.quat ?? [0, 0, 0, 1];

  const sx = scale[0];
  const sy = scale[1];
  const sz = scale[2];
  const invSx = Math.abs(sx) > 1e-6 ? 1 / sx : 1;
  const invSy = Math.abs(sy) > 1e-6 ? 1 / sy : 1;
  const invSz = Math.abs(sz) > 1e-6 ? 1 / sz : 1;
  const flipWinding = sx * sy * sz < 0;

  const [r00, r01, r02, r10, r11, r12, r20, r21, r22] = quatToMat3(quat);
  const [tx, ty, tz] = pos;

  const srcPos = toFloat32View(mesh.attributes?.position);
  const srcNorm = toFloat32View(mesh.attributes?.normal);
  const srcUv = toFloat32View(mesh.attributes?.uv);
  const srcTan = toFloat32View(mesh.attributes?.tangent);
  const srcIdx = mesh.indices;
  if (!srcPos || !srcNorm || !srcIdx || srcIdx.length === 0) return;

  const slots = mesh.materialSlots ?? [];
  const submeshes: readonly Submesh[] =
    mesh.submeshes && mesh.submeshes.length > 0
      ? mesh.submeshes
      : [
          {
            indexOffset: 0,
            indexCount: srcIdx.length,
            vertexCount: Math.floor(srcPos.length / 3),
            topology: 'triangle-list',
            materialSlot: 0,
          },
        ];

  const appendTransformedVertex = (bucket: MaterialBucket, vi: number): void => {
    const p3 = vi * 3;
    const px = srcPos[p3]! * sx;
    const py = srcPos[p3 + 1]! * sy;
    const pz = srcPos[p3 + 2]! * sz;
    bucket.positions.push(
      r00 * px + r01 * py + r02 * pz + tx,
      r10 * px + r11 * py + r12 * pz + ty,
      r20 * px + r21 * py + r22 * pz + tz,
    );

    // Inverse-transpose normal transform for non-uniform scale + rotation.
    const nx0 = srcNorm[p3]! * invSx;
    const ny0 = srcNorm[p3 + 1]! * invSy;
    const nz0 = srcNorm[p3 + 2]! * invSz;
    const nx = r00 * nx0 + r01 * ny0 + r02 * nz0;
    const ny = r10 * nx0 + r11 * ny0 + r12 * nz0;
    const nz = r20 * nx0 + r21 * ny0 + r22 * nz0;
    const nLen = Math.hypot(nx, ny, nz);
    if (nLen > 1e-6) {
      bucket.normals.push(nx / nLen, ny / nLen, nz / nLen);
    } else {
      bucket.normals.push(0, 1, 0);
    }

    if (srcUv) {
      const p2 = vi * 2;
      bucket.uvs.push(srcUv[p2] ?? 0, srcUv[p2 + 1] ?? 0);
    } else {
      bucket.uvs.push(0, 0);
    }

    if (srcTan) {
      const p4 = vi * 4;
      const tx0 = srcTan[p4]! * sx;
      const ty0 = srcTan[p4 + 1]! * sy;
      const tz0 = srcTan[p4 + 2]! * sz;
      const tw0 = srcTan[p4 + 3] ?? 1;
      const twx = r00 * tx0 + r01 * ty0 + r02 * tz0;
      const twy = r10 * tx0 + r11 * ty0 + r12 * tz0;
      const twz = r20 * tx0 + r21 * ty0 + r22 * tz0;
      const tLen = Math.hypot(twx, twy, twz);
      if (tLen > 1e-6) {
        bucket.tangents.push(twx / tLen, twy / tLen, twz / tLen, flipWinding ? -tw0 : tw0);
      } else {
        bucket.tangents.push(1, 0, 0, 1);
      }
    } else {
      bucket.tangents.push(1, 0, 0, 1);
    }
  };

  const appendSubmeshTriangles = (bucket: MaterialBucket, sub: Submesh): void => {
    // Compact only the vertices referenced by this submesh into this material bucket.
    const remap = new Map<number, number>();
    const start = sub.indexOffset;
    const end = Math.min(srcIdx.length, start + sub.indexCount);

    for (let i = start; i + 2 < end; i += 3) {
      const i0 = srcIdx[i]!;
      const i1 = flipWinding ? srcIdx[i + 2]! : srcIdx[i + 1]!;
      const i2 = flipWinding ? srcIdx[i + 1]! : srcIdx[i + 2]!;
      const tri = [i0, i1, i2];

      for (let k = 0; k < 3; k += 1) {
        const vi = tri[k]!;
        let dstIdx = remap.get(vi);
        if (dstIdx === undefined) {
          dstIdx = bucket.vertexCount;
          bucket.vertexCount += 1;
          remap.set(vi, dstIdx);

          appendTransformedVertex(bucket, vi);
        }
        bucket.indices.push(dstIdx);
      }
    }
  };

  for (const sub of submeshes) {
    if (sub.indexCount <= 0) continue;
    const slot = slots[sub.materialSlot ?? 0];
    const defMat = inst.materialOverride ?? slot?.defaultMaterial;
    if (!slot || !(defMat instanceof Uint8Array)) continue;

    const matKey = guidText(defMat as AssetGuid);
    const existing = buckets.get(matKey);
    const bucket: MaterialBucket =
      existing ??
      (() => {
        const baseName = slot.slotName || matKey;
        const uniqueSlotName = usedSlotNames.has(baseName)
          ? `${baseName}-${bucketOrder.length}`
          : baseName;
        usedSlotNames.add(uniqueSlotName);
        const created: MaterialBucket = {
          slotName: uniqueSlotName,
          defaultMaterial: defMat as AssetGuid,
          positions: [],
          normals: [],
          uvs: [],
          tangents: [],
          indices: [],
          vertexCount: 0,
        };
        buckets.set(matKey, created);
        bucketOrder.push(created);
        return created;
      })();

    appendSubmeshTriangles(bucket, sub);
  }
}

/**
 * Merges static placed `MeshAsset` instances into a single interleaved `MeshAsset` grouped by
 * `materialSlot.defaultMaterial`, reducing dozens of redundant static draw calls to at most one
 * submesh draw per unique material while preserving exact world-space positions, normals, UVs,
 * and tangent handedness.
 */
export function mergeStaticMeshBatch(instances: readonly StaticMeshBatchInstance[]): MeshAsset {
  const buckets = new Map<string, MaterialBucket>();
  const bucketOrder: MaterialBucket[] = [];
  const usedSlotNames = new Set<string>();

  for (const inst of instances) appendInstance(inst, buckets, bucketOrder, usedSlotNames);

  let totalVertices = 0;
  let totalIndices = 0;
  for (const b of bucketOrder) {
    totalVertices += b.vertexCount;
    totalIndices += b.indices.length;
  }

  const position = new Float32Array(totalVertices * 3);
  const normal = new Float32Array(totalVertices * 3);
  const uv = new Float32Array(totalVertices * 2);
  const tangent = new Float32Array(totalVertices * 4);
  const indices = new Uint32Array(totalIndices);
  const submeshes: Submesh[] = [];
  const materialSlots: { readonly slotName: string; readonly defaultMaterial: AssetGuid }[] = [];

  let vBase = 0;
  let iBase = 0;
  for (let slotIndex = 0; slotIndex < bucketOrder.length; slotIndex += 1) {
    const b = bucketOrder[slotIndex]!;
    position.set(b.positions, vBase * 3);
    normal.set(b.normals, vBase * 3);
    uv.set(b.uvs, vBase * 2);
    tangent.set(b.tangents, vBase * 4);

    for (let i = 0; i < b.indices.length; i += 1) {
      indices[iBase + i] = b.indices[i]! + vBase;
    }

    submeshes.push({
      indexOffset: iBase,
      indexCount: b.indices.length,
      vertexCount: totalVertices,
      topology: 'triangle-list',
      materialSlot: slotIndex,
    });
    materialSlots.push({
      slotName: b.slotName,
      defaultMaterial: b.defaultMaterial,
    });

    vBase += b.vertexCount;
    iBase += b.indices.length;
  }

  return createMeshBuilder({
    attributes: { position, normal, uv, tangent },
    indices,
    submeshes,
    materialSlots,
    attributeStorage: 'interleaved',
  })
    .build()
    .unwrap();
}
