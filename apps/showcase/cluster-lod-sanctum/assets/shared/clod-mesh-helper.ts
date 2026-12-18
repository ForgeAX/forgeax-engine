// Pure helper building a compact coarse-root MeshAsset body (< 160 KiB) with attached
// full ClusterLodBin v1 sidecar bytes, avoiding duplicating hierarchy vertices across
// Pack v2 mesh-bin and cluster-lod.bin artifacts.

import {
  deriveVertexLayoutProjectionFromMask,
  meshAttributeLayout,
} from '@forgeax/engine/geometry';
import { createMeshMaterialSlotTable, type MeshAsset } from '@forgeax/engine/types';
import type { SanctumArchetypeId } from './sanctum-archetypes.ts';

const FXCL_MAGIC = 0x4c43_5846;
const FXCL_VERSION = 1;
const FXCL_HEADER_BYTES = 304;
const FXCL_CLUSTER_STRIDE_BYTES = 32;

export interface ClodHierarchyStats {
  readonly finestTriangles: number;
  readonly coarsestTriangles: number;
  readonly clusterCount: number;
  readonly groupCount: number;
  readonly levelCount: number;
}

interface ParsedClodCoarseRootSlice {
  readonly vertexStrideBytes: number;
  readonly attributeMask: number;
  readonly boundsMin: readonly [number, number, number];
  readonly boundsMax: readonly [number, number, number];
  readonly verticesFloats: Float32Array;
  readonly rootIndices: Uint32Array;
}

function validateClodHeaderView(archetypeId: SanctumArchetypeId, bytes: Uint8Array): DataView {
  if (bytes.byteLength < FXCL_HEADER_BYTES) {
    throw new Error(`[clod-mesh-helper] truncated .clod header for ${archetypeId}`);
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint32(0, true) !== FXCL_MAGIC || view.getUint32(4, true) !== FXCL_VERSION) {
    throw new Error(`[clod-mesh-helper] invalid FXCL magic/version for ${archetypeId}`);
  }
  return view;
}

export function readClodHierarchyStats(
  archetypeId: SanctumArchetypeId,
  bytes: Uint8Array,
): ClodHierarchyStats {
  const view = validateClodHeaderView(archetypeId, bytes);
  const clusterCount = view.getUint32(24, true);
  const groupCount = view.getUint32(28, true);
  const levelCount = view.getUint32(32, true);
  const clustersOffset = view.getUint32(248, true);
  const beyondRoot = groupCount + 1;
  let finestTriangles = 0;
  let coarsestTriangles = 0;
  for (let c = 0; c < clusterCount; c++) {
    const cBase = clustersOffset + c * FXCL_CLUSTER_STRIDE_BYTES;
    const producer = view.getUint32(cBase, true);
    const consumer = view.getUint32(cBase + 4, true);
    const indexCount = view.getUint32(cBase + 12, true);
    if (producer === 0) finestTriangles += indexCount / 3;
    if (consumer === beyondRoot) coarsestTriangles += indexCount / 3;
  }
  return {
    finestTriangles,
    coarsestTriangles,
    clusterCount,
    groupCount,
    levelCount,
  };
}

function readClodCoarseRootSlice(
  archetypeId: SanctumArchetypeId,
  bytes: Uint8Array,
): ParsedClodCoarseRootSlice {
  const view = validateClodHeaderView(archetypeId, bytes);
  const vertexStrideBytes = view.getUint32(12, true);
  const clusterCount = view.getUint32(24, true);
  const groupCount = view.getUint32(28, true);
  const attributeMask = view.getUint32(44, true);
  const boundsMin: [number, number, number] = [
    view.getFloat32(208, true),
    view.getFloat32(212, true),
    view.getFloat32(216, true),
  ];
  const boundsMax: [number, number, number] = [
    view.getFloat32(220, true),
    view.getFloat32(224, true),
    view.getFloat32(228, true),
  ];
  const clustersOffset = view.getUint32(248, true);
  const vertOffset = view.getUint32(264, true);
  const vertLength = view.getUint32(268, true);
  const idxOffset = view.getUint32(272, true);

  const vertSlice = bytes.subarray(vertOffset, vertOffset + vertLength);
  const verticesFloats =
    vertSlice.byteOffset % 4 === 0
      ? new Float32Array(vertSlice.buffer, vertSlice.byteOffset, vertLength >>> 2)
      : new Float32Array(vertSlice.slice().buffer);

  const beyondRoot = groupCount + 1;
  const rootList: number[] = [];
  for (let c = 0; c < clusterCount; c++) {
    const cBase = clustersOffset + c * FXCL_CLUSTER_STRIDE_BYTES;
    const consumer = view.getUint32(cBase + 4, true);
    if (consumer !== beyondRoot) continue;
    const firstIndex = view.getUint32(cBase + 8, true);
    const indexCount = view.getUint32(cBase + 12, true);
    for (let k = 0; k < indexCount; k++) {
      rootList.push(view.getUint32(idxOffset + (firstIndex + k) * 4, true));
    }
  }
  return {
    vertexStrideBytes,
    attributeMask,
    boundsMin,
    boundsMax,
    verticesFloats,
    rootIndices: Uint32Array.from(rootList),
  };
}

export function createCompactMeshAssetFromClod(
  archetypeId: SanctumArchetypeId,
  clodBytes: Uint8Array,
): MeshAsset {
  const slice = readClodCoarseRootSlice(archetypeId, clodBytes);
  const projRes = deriveVertexLayoutProjectionFromMask(slice.attributeMask);
  if (!projRes.ok || projRes.value.arrayStride !== slice.vertexStrideBytes) {
    throw new Error(`[clod-mesh-helper] invalid attributeMask/stride for ${archetypeId}`);
  }
  const strideFloats = slice.vertexStrideBytes >>> 2;

  const remap = new Map<number, number>();
  const compactIndices = new Uint32Array(slice.rootIndices.length);
  const compactVerts: number[] = [];
  for (let i = 0; i < slice.rootIndices.length; i++) {
    const oldIdx = slice.rootIndices[i] as number;
    let newIdx = remap.get(oldIdx);
    if (newIdx === undefined) {
      newIdx = remap.size;
      remap.set(oldIdx, newIdx);
      const base = oldIdx * strideFloats;
      for (let f = 0; f < strideFloats; f++) {
        compactVerts.push(slice.verticesFloats[base + f] as number);
      }
    }
    compactIndices[i] = newIdx;
  }

  const slotTable = createMeshMaterialSlotTable(archetypeId);
  slotTable.slotFor(null);

  return {
    kind: 'mesh',
    attributeStorage: 'interleaved',
    vertices: new Float32Array(compactVerts),
    indices: compactIndices,
    attributes: meshAttributeLayout(projRes.value),
    materialSlots: slotTable.slots,
    aabb: Float32Array.of(
      slice.boundsMin[0],
      slice.boundsMin[1],
      slice.boundsMin[2],
      slice.boundsMax[0],
      slice.boundsMax[1],
      slice.boundsMax[2],
    ),
    submeshes: [
      {
        indexOffset: 0,
        indexCount: compactIndices.length,
        vertexCount: remap.size,
        materialSlot: 0,
        topology: 'triangle-list',
      },
    ],
    clusterLod: clodBytes,
  };
}
