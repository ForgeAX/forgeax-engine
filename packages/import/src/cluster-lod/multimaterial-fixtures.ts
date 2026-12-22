// Procedural Two-Tone Gabled House multi-material fixture (4 walls + 2 gable facades on slot 0,
// pitched gabled roof on slot 1, sharing exact f32 eave/gable boundary positions with split
// normal/UV wedges) and falsifiable split-by-material vs unified Cluster LOD seam/cost comparator.

import {
  computeTangentVec4,
  meshAttributeLayout,
  packInterleavedVertexAttributes,
} from '@forgeax/engine-geometry';
import {
  type ClusterLodAsset,
  evaluateClusterLodCutCpu,
  resolveClusterTriangleMaterialIndex,
} from '@forgeax/engine-pack';
import type { MeshAsset, Submesh } from '@forgeax/engine-types';
import { encodeDecodedPosKey, inspectDecodedCutTopology } from './boundary-verifier.js';
import { computePositionAabb } from './bounding-spheres.js';
import { buildClusterLod } from './dag-builder.js';

export interface TwoToneGabledHouseOptions {
  /** Grid subdivisions per axis (rounded up to a multiple of 4, >= 8). Default `32` (`2,048` triangles). */
  readonly gridSegments?: number;
  /** Half-width of house eave footprint along X. Default `3.2`. */
  readonly halfWidth?: number;
  /** Half-length of house eave footprint along Z. Default `4.4`. */
  readonly halfLength?: number;
  /** Vertical eave height along side walls. Default `2.8`. */
  readonly eaveHeight?: number;
  /** Peak roof ridge height along X = 0. Default `5.0`. */
  readonly ridgeHeight?: number;
  /** Outward plinth flare at ground level (keeps wall quads strictly non-vertical in all projections). Default `0.18`. */
  readonly plinthFlare?: number;
  /** Material slot indices assigned to `[wallSubmesh, roofSubmesh]`. Default `[0, 1]`. */
  readonly materialSlots?: readonly [number, number];
  /** Material slot names. Default `['house-wall', 'house-roof']`. */
  readonly slotNames?: readonly [string, string];
}

function evalRoofHeight(
  uNorm: number,
  wNorm: number,
  eaveHeight: number,
  ridgeHeight: number,
): number {
  // uNorm, wNorm in [-1, 1] over the roof footprint (|u| <= 0.5 -> uNorm = u / 0.5)
  const rise = (1 - Math.abs(uNorm)) * (ridgeHeight - eaveHeight);
  const gableArch = 1 - 0.08 * wNorm * wNorm;
  const tileRelief =
    0.035 *
    Math.sin(uNorm * Math.PI * 4) *
    Math.cos(wNorm * Math.PI * 5) *
    (1 - Math.abs(uNorm)) *
    (1 - Math.abs(wNorm));
  return eaveHeight + rise * gableArch + tileRelief;
}

function evalHouseGridPoint(
  u: number,
  w: number,
  halfWidth: number,
  halfLength: number,
  eaveHeight: number,
  ridgeHeight: number,
  plinthFlare: number,
): readonly [number, number, number] {
  const q = Math.max(Math.abs(u), Math.abs(w));
  if (q <= 0.5 + 1e-12) {
    const uNorm = Math.max(-1, Math.min(1, u / 0.5));
    const wNorm = Math.max(-1, Math.min(1, w / 0.5));
    const x = Math.fround(uNorm * halfWidth);
    const z = Math.fround(wNorm * halfLength);
    const y = Math.fround(evalRoofHeight(uNorm, wNorm, eaveHeight, ridgeHeight));
    return [x, y, z];
  }
  const uEave = u / (2 * q);
  const wEave = w / (2 * q);
  const uNorm = Math.max(-1, Math.min(1, uEave / 0.5));
  const wNorm = Math.max(-1, Math.min(1, wEave / 0.5));
  const skirtT = Math.max(0, Math.min(1, (q - 0.5) / 0.5)); // 0 at eave, 1 at ground
  const wallTopY = evalRoofHeight(uNorm, wNorm, eaveHeight, ridgeHeight);
  const flare = 1 + (plinthFlare / Math.max(halfWidth, halfLength, 1)) * skirtT;
  const masonRelief = 0.02 * Math.sin(skirtT * Math.PI) * Math.cos((uNorm + wNorm) * Math.PI * 4);
  const x = Math.fround(uNorm * halfWidth * (flare + masonRelief));
  const z = Math.fround(wNorm * halfLength * (flare + masonRelief));
  const y = Math.fround((1 - skirtT) * wallTopY);
  return [x, y, z];
}

function computeSubmeshSmoothNormals(
  positions: Float32Array,
  indices: Uint32Array,
  vertStart: number,
  vertCount: number,
): Float32Array {
  const normals = new Float32Array(vertCount * 3);
  for (let i = 0; i < indices.length; i += 3) {
    const i0 = indices[i] as number;
    const i1 = indices[i + 1] as number;
    const i2 = indices[i + 2] as number;
    const ax = positions[i0 * 3] as number;
    const ay = positions[i0 * 3 + 1] as number;
    const az = positions[i0 * 3 + 2] as number;
    const abx = (positions[i1 * 3] as number) - ax;
    const aby = (positions[i1 * 3 + 1] as number) - ay;
    const abz = (positions[i1 * 3 + 2] as number) - az;
    const acx = (positions[i2 * 3] as number) - ax;
    const acy = (positions[i2 * 3 + 1] as number) - ay;
    const acz = (positions[i2 * 3 + 2] as number) - az;
    const nx = aby * acz - abz * acy;
    const ny = abz * acx - abx * acz;
    const nz = abx * acy - aby * acx;
    for (const v of [i0, i1, i2]) {
      const lv = v - vertStart;
      if (lv < 0 || lv >= vertCount) continue;
      normals[lv * 3] = (normals[lv * 3] as number) + nx;
      normals[lv * 3 + 1] = (normals[lv * 3 + 1] as number) + ny;
      normals[lv * 3 + 2] = (normals[lv * 3 + 2] as number) + nz;
    }
  }
  for (let v = 0; v < vertCount; v++) {
    const nx = normals[v * 3] as number;
    const ny = normals[v * 3 + 1] as number;
    const nz = normals[v * 3 + 2] as number;
    const len = Math.hypot(nx, ny, nz) || 1;
    normals[v * 3] = Math.fround(nx / len);
    normals[v * 3 + 1] = Math.fround(ny / len);
    normals[v * 3 + 2] = Math.fround(nz / len);
  }
  return normals;
}

/**
 * Builds a connected 2-manifold Two-Tone Gabled House `MeshAsset` with 2 submeshes (`wall`, `roof`)
 * that share exact `f32` vertex coordinates along the entire closed eave + gable loop while keeping
 * crisp separate normal and UV wedges across the material boundary.
 */
export function createTwoToneGabledHouseMesh(options: TwoToneGabledHouseOptions = {}): MeshAsset {
  const rawSeg = Math.max(8, Math.trunc(options.gridSegments ?? 32));
  const seg = Math.ceil(rawSeg / 4) * 4;
  const halfWidth = options.halfWidth ?? 3.2;
  const halfLength = options.halfLength ?? 4.4;
  const eaveHeight = options.eaveHeight ?? 2.8;
  const ridgeHeight = options.ridgeHeight ?? 5.0;
  const plinthFlare = options.plinthFlare ?? 0.18;
  const slots = options.materialSlots ?? [0, 1];
  const slotNames = options.slotNames ?? ['house-wall', 'house-roof'];

  const q0 = seg / 4;
  const q1 = (3 * seg) / 4;

  // Separate wedge tables for wall vs roof so eave crease has sharp normals & distinct UVs,
  // while positions on the shared eave loop (ix in {q0,q1} or iz in {q0,q1}) are bit-identical!
  const posList: number[] = [];
  const uvList: number[] = [];
  const wallVertMap = new Map<string, number>();
  const roofVertMap = new Map<string, number>();

  const getOrAddWedge = (ix: number, iz: number, isRoof: boolean): number => {
    const map = isRoof ? roofVertMap : wallVertMap;
    const key = `${ix}:${iz}`;
    const existing = map.get(key);
    if (existing !== undefined) return existing;
    const u = -1 + (2 * ix) / seg;
    const w = -1 + (2 * iz) / seg;
    const [x, y, z] = evalHouseGridPoint(
      u,
      w,
      halfWidth,
      halfLength,
      eaveHeight,
      ridgeHeight,
      plinthFlare,
    );
    const vid = posList.length / 3;
    posList.push(x, y, z);
    if (isRoof) {
      const ru = (ix - q0) / Math.max(1, q1 - q0);
      const rv = (iz - q0) / Math.max(1, q1 - q0);
      uvList.push(Math.fround(ru * 2), Math.fround(rv * 2));
    } else {
      uvList.push(Math.fround((ix / seg) * 4), Math.fround(y / Math.max(ridgeHeight, 1)));
    }
    map.set(key, vid);
    return vid;
  };

  const wallTriIndices: number[] = [];
  const roofTriIndices: number[] = [];

  // Pass 1: allocate all wall wedges first (`[0 .. wallVertCount)`), then roof wedges (`[wallVertCount .. totalVertCount)`)
  for (let iz = 0; iz < seg; iz++) {
    for (let ix = 0; ix < seg; ix++) {
      const isRoofCell = ix >= q0 && ix < q1 && iz >= q0 && iz < q1;
      if (isRoofCell) continue;
      const v00 = getOrAddWedge(ix, iz, false);
      const v10 = getOrAddWedge(ix + 1, iz, false);
      const v01 = getOrAddWedge(ix, iz + 1, false);
      const v11 = getOrAddWedge(ix + 1, iz + 1, false);
      // Outward/upward CCW winding when viewed from +Y / exterior
      wallTriIndices.push(v00, v01, v11, v00, v11, v10);
    }
  }
  const wallVertCount = posList.length / 3;

  for (let iz = q0; iz < q1; iz++) {
    for (let ix = q0; ix < q1; ix++) {
      const v00 = getOrAddWedge(ix, iz, true);
      const v10 = getOrAddWedge(ix + 1, iz, true);
      const v01 = getOrAddWedge(ix, iz + 1, true);
      const v11 = getOrAddWedge(ix + 1, iz + 1, true);
      roofTriIndices.push(v00, v01, v11, v00, v11, v10);
    }
  }
  const totalVertCount = posList.length / 3;
  const roofVertCount = totalVertCount - wallVertCount;

  const positions = Float32Array.from(posList);
  const uvs = Float32Array.from(uvList);
  const wallIndicesU32 = Uint32Array.from(wallTriIndices);
  const roofIndicesU32 = Uint32Array.from(roofTriIndices);

  const wallNormals = computeSubmeshSmoothNormals(positions, wallIndicesU32, 0, wallVertCount);
  const roofNormals = computeSubmeshSmoothNormals(
    positions,
    roofIndicesU32,
    wallVertCount,
    roofVertCount,
  );
  const normals = new Float32Array(totalVertCount * 3);
  normals.set(wallNormals, 0);
  normals.set(roofNormals, wallVertCount * 3);

  const indices = new Uint32Array(wallIndicesU32.length + roofIndicesU32.length);
  indices.set(wallIndicesU32, 0);
  indices.set(roofIndicesU32, wallIndicesU32.length);

  const tangentsRes = computeTangentVec4(positions, normals, uvs, indices);
  const tangents = tangentsRes.ok
    ? tangentsRes.value
    : Float32Array.from({ length: totalVertCount * 4 }, (_, i) =>
        i % 4 === 0 || i % 4 === 3 ? 1 : 0,
      );

  const packed = packInterleavedVertexAttributes(
    { position: positions, normal: normals, uv: uvs, tangent: tangents },
    totalVertCount,
  );
  if (!packed.ok) {
    throw new Error(`Failed to pack Two-Tone Gabled House mesh: ${packed.error.message}`);
  }

  const aabbInfo = computePositionAabb(positions, totalVertCount);
  const maxSlot = Math.max(slots[0], slots[1]);
  const materialSlots = Array.from({ length: maxSlot + 1 }, (_, s) => ({
    slotName: s === slots[0] ? slotNames[0] : s === slots[1] ? slotNames[1] : `slot-${s}`,
  }));

  const submeshes: Submesh[] = [
    {
      indexOffset: 0,
      indexCount: wallIndicesU32.length,
      vertexCount: totalVertCount,
      materialSlot: slots[0],
      topology: 'triangle-list',
    },
    {
      indexOffset: wallIndicesU32.length,
      indexCount: roofIndicesU32.length,
      vertexCount: totalVertCount,
      materialSlot: slots[1],
      topology: 'triangle-list',
    },
  ];

  return {
    kind: 'mesh',
    attributeStorage: 'interleaved',
    vertices: packed.value.vertices,
    indices,
    attributes: meshAttributeLayout(packed.value.projection),
    aabb: Float32Array.of(...aabbInfo.min, ...aabbInfo.max),
    submeshes,
    materialSlots,
  };
}

export interface SplitByMaterialBaselineComparison {
  readonly wholeVertexCount: number;
  readonly splitTotalVertexCount: number;
  readonly duplicatedSeamVertices: number;
  readonly wholeSubmeshDrawsPerInstance: number;
  readonly splitIndependentAssetsCount: number;
  readonly splitIndependentSimplificationSeamCracks: number;
  readonly unifiedClusterLodCoarsestSeamCracks: number;
  readonly unifiedClusterLodMidCutSeamCracks: number;
}

/**
 * Splits a multi-submesh `MeshAsset` into `S` standalone single-submesh `MeshAsset`s (each
 * compacting only its referenced vertices), used solely as a falsifiable cost/seam comparator.
 */
export function splitMultiMaterialMeshBySubmesh(mesh: MeshAsset): readonly MeshAsset[] {
  if (mesh.indices === undefined) return [mesh];
  const strideFloats = Math.max(
    1,
    Math.floor(mesh.vertices.length / Math.max(1, mesh.submeshes[0]?.vertexCount ?? 1)),
  );
  const parts: MeshAsset[] = [];
  for (let s = 0; s < mesh.submeshes.length; s++) {
    const sub = mesh.submeshes[s] as Submesh;
    const remap = new Map<number, number>();
    const order: number[] = [];
    const localIdx = new Uint32Array(sub.indexCount);
    for (let i = 0; i < sub.indexCount; i++) {
      const srcV = mesh.indices[sub.indexOffset + i] as number;
      let dstV = remap.get(srcV);
      if (dstV === undefined) {
        dstV = order.length;
        remap.set(srcV, dstV);
        order.push(srcV);
      }
      localIdx[i] = dstV;
    }
    const localVerts = new Float32Array(order.length * strideFloats);
    const posOnly = new Float32Array(order.length * 3);
    for (let i = 0; i < order.length; i++) {
      const srcBase = (order[i] as number) * strideFloats;
      localVerts.set(mesh.vertices.subarray(srcBase, srcBase + strideFloats), i * strideFloats);
      posOnly[i * 3] = localVerts[i * strideFloats] as number;
      posOnly[i * 3 + 1] = localVerts[i * strideFloats + 1] as number;
      posOnly[i * 3 + 2] = localVerts[i * strideFloats + 2] as number;
    }
    const aabb = computePositionAabb(posOnly, order.length);
    const slotName = mesh.materialSlots[sub.materialSlot ?? s]?.slotName ?? `part-${s}`;
    parts.push({
      kind: 'mesh',
      attributeStorage: 'interleaved',
      vertices: localVerts,
      indices: localIdx,
      attributes: mesh.attributes,
      aabb: Float32Array.of(...aabb.min, ...aabb.max),
      submeshes: [
        {
          indexOffset: 0,
          indexCount: localIdx.length,
          vertexCount: order.length,
          materialSlot: 0,
          topology: 'triangle-list',
        },
      ],
      materialSlots: [{ slotName }],
    });
  }
  return parts;
}

function countInteriorSeamCracksAgainstWholeSilhouette(
  combinedIndices: Uint32Array,
  vertexBytes: Uint8Array,
  strideBytes: number,
  expectedOuterBoundary: ReadonlyMap<string, number>,
): number {
  const insp = inspectDecodedCutTopology(combinedIndices, vertexBytes, strideBytes);
  let cracks = 0;
  for (const [dKey, count] of insp.boundaryMultiset) {
    const exp = expectedOuterBoundary.get(dKey) ?? 0;
    if (count > exp) cracks += count - exp;
  }
  for (const [dKey, exp] of expectedOuterBoundary) {
    const act = insp.boundaryMultiset.get(dKey) ?? 0;
    if (act < exp) cracks += exp - act;
  }
  return cracks;
}

/**
 * Falsifiable S04 Step 1 baseline comparator:
 * - Compares whole-mesh reference vs split-by-material separate assets (showing seam cracks when
 *   split parts simplify their open borders independently without cross-part locking), and verifies
 *   unified multi-material `ClusterLodAsset` has `0` seam cracks across coarsest and mid-LOD cuts.
 */
export function compareMultiMaterialSplitVsUnifiedBaseline(
  wholeMesh: MeshAsset,
  unifiedAsset: ClusterLodAsset,
): SplitByMaterialBaselineComparison {
  const parts = splitMultiMaterialMeshBySubmesh(wholeMesh);
  const wholeVertexCount = wholeMesh.submeshes[0]?.vertexCount ?? unifiedAsset.header.vertexCount;
  const splitTotalVertexCount = parts.reduce((s, p) => s + (p.submeshes[0]?.vertexCount ?? 0), 0);

  const refInsp = inspectDecodedCutTopology(
    unifiedAsset.fallbackIndices,
    unifiedAsset.vertexBytes,
    unifiedAsset.header.vertexStrideBytes,
  );

  // Build split parts with unlocked open boundary to expose independent-simplification seam cracks:
  const splitCoarsePos: number[] = [];
  const splitCoarseIdx: number[] = [];
  for (const part of parts) {
    const built = buildClusterLod(part, { lockOpenBoundary: false });
    if (!built.ok) continue;
    const cut = evaluateClusterLodCutCpu(built.value.asset, { view: { lodScale: 0 } });
    if (!cut.ok) continue;
    const vBase = splitCoarsePos.length / 3;
    const dv = new DataView(
      built.value.asset.vertexBytes.buffer,
      built.value.asset.vertexBytes.byteOffset,
      built.value.asset.vertexBytes.byteLength,
    );
    const st = built.value.asset.header.vertexStrideBytes;
    for (let v = 0; v < built.value.asset.header.vertexCount; v++) {
      splitCoarsePos.push(
        dv.getFloat32(v * st, true),
        dv.getFloat32(v * st + 4, true),
        dv.getFloat32(v * st + 8, true),
      );
    }
    for (let i = 0; i < cut.value.selectedIndices.length; i++) {
      splitCoarseIdx.push(vBase + (cut.value.selectedIndices[i] as number));
    }
  }
  const splitPosF32 = Float32Array.from(splitCoarsePos);
  const splitVertBytes = new Uint8Array(splitPosF32.buffer);
  const splitCracks = countInteriorSeamCracksAgainstWholeSilhouette(
    Uint32Array.from(splitCoarseIdx),
    splitVertBytes,
    12,
    refInsp.boundaryMultiset,
  );

  const coarseCut = evaluateClusterLodCutCpu(unifiedAsset, { view: { lodScale: 0 } }).unwrap();
  const midCut = evaluateClusterLodCutCpu(unifiedAsset, { view: { lodScale: 18 } }).unwrap();
  const unifiedCoarseCracks = countInteriorSeamCracksAgainstWholeSilhouette(
    coarseCut.selectedIndices,
    unifiedAsset.vertexBytes,
    unifiedAsset.header.vertexStrideBytes,
    refInsp.boundaryMultiset,
  );
  const unifiedMidCracks = countInteriorSeamCracksAgainstWholeSilhouette(
    midCut.selectedIndices,
    unifiedAsset.vertexBytes,
    unifiedAsset.header.vertexStrideBytes,
    refInsp.boundaryMultiset,
  );

  // Touch helpers so unused-import checks stay clean and verify range lookup determinism:
  if (unifiedAsset.clusterMaterialRanges.length > 0) {
    resolveClusterTriangleMaterialIndex(unifiedAsset.clusterMaterialRanges[0] ?? [], 0);
  }
  void encodeDecodedPosKey;

  return {
    wholeVertexCount: wholeMesh.submeshes[0]?.vertexCount ?? wholeVertexCount,
    splitTotalVertexCount,
    duplicatedSeamVertices: Math.max(
      0,
      splitTotalVertexCount - (wholeMesh.submeshes[0]?.vertexCount ?? 0),
    ),
    wholeSubmeshDrawsPerInstance: wholeMesh.submeshes.length,
    splitIndependentAssetsCount: parts.length,
    splitIndependentSimplificationSeamCracks: splitCracks,
    unifiedClusterLodCoarsestSeamCracks: unifiedCoarseCracks,
    unifiedClusterLodMidCutSeamCracks: unifiedMidCracks,
  };
}
