// @forgeax/engine-modeling - Zero-WASM mesh normal, displacement, and box-face UV remap helpers.

import {
  computeTangentVec4,
  copyMeshAttribute,
  copyMeshAttributeStorage,
  geometryError,
  packInterleavedVertexAttributes,
  writeNormalPlaneTangent,
} from '@forgeax/engine-geometry';
import {
  type AssetError,
  err,
  type MeshAsset,
  ok,
  type Result,
  type Submesh,
  type VertexAttributeMap,
} from '@forgeax/engine-types';
import { acos, cos, hypot3 } from '../dmath';
import { computeAabb } from './vec-math';

function copyOptionalMeshAttributes(mesh: MeshAsset, attributes: VertexAttributeMap): void {
  const srcColor = copyMeshAttribute(mesh, 'color');
  if (srcColor !== undefined) attributes.color = srcColor;
  const srcUv1 = copyMeshAttribute(mesh, 'uv1');
  if (srcUv1 !== undefined) attributes.uv1 = srcUv1;
  const srcSkinIndex = copyMeshAttributeStorage(mesh, 'skinIndex');
  if (srcSkinIndex instanceof Uint16Array) attributes.skinIndex = srcSkinIndex;
  const srcSkinWeight = copyMeshAttributeStorage(mesh, 'skinWeight');
  if (
    srcSkinWeight instanceof Float32Array ||
    srcSkinWeight instanceof Uint8Array ||
    srcSkinWeight instanceof Uint16Array
  ) {
    attributes.skinWeight = srcSkinWeight;
  }
}

function copyAndReflectIndices(
  mesh: MeshAsset,
  vertexCount: number,
  reflected: boolean,
): Uint16Array | Uint32Array | undefined {
  if (mesh.indices === undefined) return undefined;
  const indices =
    mesh.indices instanceof Uint16Array
      ? new Uint16Array(mesh.indices)
      : new Uint32Array(mesh.indices);
  if (!reflected) return indices;
  const submeshes = mesh.submeshes ?? [
    {
      indexOffset: 0,
      indexCount: indices.length,
      vertexCount,
      topology: 'triangle-list' as const,
      materialSlot: 0,
    },
  ];
  for (const sm of submeshes) {
    if ((sm.topology ?? 'triangle-list') !== 'triangle-list') continue;
    const start = sm.indexOffset;
    const end = start + sm.indexCount;
    for (let t = start; t + 2 < end; t += 3) {
      const tmp = indices[t + 1] as number;
      indices[t + 1] = indices[t + 2] as number;
      indices[t + 2] = tmp;
    }
  }
  return indices;
}

export interface RecomputeNormalsOptions {
  /**
   * Optional crease threshold in radians (`[0, Math.PI]`).
   * When omitted, computes smooth angle-weighted normals welded across shared positions.
   * When set, preserves crisp edges where adjacent face dihedral angles exceed `creaseAngleRad`
   * (splitting shared indexed vertices only where needed; `0` produces flat face normals).
   */
  readonly creaseAngleRad?: number;
}

export type DisplaceVertexFn = (
  position: [number, number, number],
  normal: readonly [number, number, number],
  uv: readonly [number, number],
  vertexIndex: number,
) => readonly [number, number, number] | void;

export interface DisplaceGeometryOptions extends RecomputeNormalsOptions {}

export type BoxFaceKey = '+x' | '-x' | '+y' | '-y' | '+z' | '-z';
export type BoxFaceUvRect = readonly [number, number, number, number];
export type BoxFaceUvRects = Readonly<Partial<Record<BoxFaceKey, BoxFaceUvRect>>>;

const VALID_BOX_FACES: ReadonlySet<string> = new Set(['+x', '-x', '+y', '-y', '+z', '-z']);

function computeFallbackTangents(normals: Float32Array, vertexCount: number): Float32Array {
  const tangents = new Float32Array(vertexCount * 4);
  for (let i = 0; i < vertexCount; i++) {
    const nx = normals[i * 3] as number;
    const ny = normals[i * 3 + 1] as number;
    const nz = normals[i * 3 + 2] as number;
    if (!writeNormalPlaneTangent(tangents, i * 4, nx, ny, nz)) {
      tangents[i * 4] = 1;
      tangents[i * 4 + 1] = 0;
      tangents[i * 4 + 2] = 0;
    }
    tangents[i * 4 + 3] = 1;
  }
  return tangents;
}

type SkinWeightStorage = Float32Array | Uint16Array | Uint8Array;

interface RecomputedVertexGeometry {
  readonly position: Float32Array;
  readonly normal: Float32Array;
  readonly uv: Float32Array | undefined;
  readonly uv1: Float32Array | undefined;
  readonly color: Float32Array | undefined;
  readonly skinIndex: Uint16Array | undefined;
  readonly skinWeight: SkinWeightStorage | undefined;
  readonly indices: Uint16Array | Uint32Array | undefined;
  readonly vertexCount: number;
}

function buildTriangleIndexBuffer(
  mesh: MeshAsset,
  vertexCount: number,
  operation: string,
): Result<
  { readonly hasIndices: boolean; readonly indexCount: number; readonly triIdx: Uint32Array },
  AssetError
> {
  const hasIndices = mesh.indices !== undefined;
  const indexCount = hasIndices ? (mesh.indices as Uint16Array | Uint32Array).length : vertexCount;
  if (indexCount < 3 || indexCount % 3 !== 0) {
    return err(
      geometryError('indices', 'triangle count must be positive and divisible by 3', { operation }),
    );
  }
  const triIdx = new Uint32Array(indexCount);
  if (hasIndices) {
    const srcIdx = mesh.indices as Uint16Array | Uint32Array;
    for (let i = 0; i < indexCount; i++) {
      const v = srcIdx[i] as number;
      if (!Number.isInteger(v) || v < 0 || v >= vertexCount) {
        return err(
          geometryError('indices', `index out of range [0, ${vertexCount})`, {
            operation,
            pointIndex: i,
          }),
        );
      }
      triIdx[i] = v;
    }
  } else {
    for (let i = 0; i < indexCount; i++) triIdx[i] = i;
  }
  return ok({ hasIndices, indexCount, triIdx });
}

function validateRecomputeInputs(
  mesh: MeshAsset,
  srcPosition: Float32Array,
  options: RecomputeNormalsOptions,
  operation: string,
): Result<
  {
    readonly creaseAngleRad: number | undefined;
    readonly vertexCount: number;
    readonly hasIndices: boolean;
    readonly indexCount: number;
    readonly triIdx: Uint32Array;
    readonly submeshes: readonly Submesh[];
  },
  AssetError
> {
  const creaseAngleRad = options.creaseAngleRad;
  if (
    creaseAngleRad !== undefined &&
    (!Number.isFinite(creaseAngleRad) || creaseAngleRad < 0 || creaseAngleRad > Math.PI)
  ) {
    return err(
      geometryError('creaseAngleRad', 'must be finite and in [0, Math.PI]', { operation }),
    );
  }
  if (srcPosition.length < 9 || srcPosition.length % 3 !== 0) {
    return err(
      geometryError('mesh', 'mesh must contain finite 3-component triangle positions', {
        operation,
      }),
    );
  }
  const vertexCount = srcPosition.length / 3;
  const submeshes = mesh.submeshes ?? [];
  for (const sm of submeshes) {
    if ((sm.topology ?? 'triangle-list') !== 'triangle-list') {
      return err(
        geometryError('mesh', `${operation} requires triangle-list topology`, { operation }),
      );
    }
  }
  const idxRes = buildTriangleIndexBuffer(mesh, vertexCount, operation);
  if (!idxRes.ok) return idxRes;
  return ok({
    creaseAngleRad,
    vertexCount,
    hasIndices: idxRes.value.hasIndices,
    indexCount: idxRes.value.indexCount,
    triIdx: idxRes.value.triIdx,
    submeshes,
  });
}

function buildPositionWeldIds(
  srcPosition: Float32Array,
  vertexCount: number,
  operation: string,
): Result<{ readonly vertexWeldId: Int32Array; readonly weldCount: number }, AssetError> {
  // Compute position weld keys relative to mesh extent so seam and non-indexed vertices share normals.
  let minX = Infinity,
    minY = Infinity,
    minZ = Infinity;
  let maxX = -Infinity,
    maxY = -Infinity,
    maxZ = -Infinity;
  for (let i = 0; i < vertexCount; i++) {
    const x = srcPosition[i * 3] as number;
    const y = srcPosition[i * 3 + 1] as number;
    const z = srcPosition[i * 3 + 2] as number;
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) {
      return err(
        geometryError('position', 'contains non-finite vertex coordinate', {
          operation,
          pointIndex: i,
        }),
      );
    }
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (z < minZ) minZ = z;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
    if (z > maxZ) maxZ = z;
  }
  const extent = Math.max(maxX - minX, maxY - minY, maxZ - minZ, 1e-6);
  const weldScale = 1e5 / extent;
  const vertexWeldId = new Int32Array(vertexCount);
  const weldMap = new Map<string, number>();
  for (let i = 0; i < vertexCount; i++) {
    const kx = Math.round((srcPosition[i * 3] as number) * weldScale);
    const ky = Math.round((srcPosition[i * 3 + 1] as number) * weldScale);
    const kz = Math.round((srcPosition[i * 3 + 2] as number) * weldScale);
    const key = `${kx},${ky},${kz}`;
    let wid = weldMap.get(key);
    if (wid === undefined) {
      wid = weldMap.size;
      weldMap.set(key, wid);
    }
    vertexWeldId[i] = wid;
  }
  return ok({ vertexWeldId, weldCount: weldMap.size });
}

function computeTriangleNormalsAndAngles(
  srcPosition: Float32Array,
  triIdx: Uint32Array,
  triCount: number,
): { readonly triNormals: Float64Array; readonly cornerAngles: Float64Array } {
  const triNormals = new Float64Array(triCount * 3);
  const cornerAngles = new Float64Array(triCount * 3);
  for (let t = 0; t < triCount; t++) {
    const i0 = triIdx[t * 3] as number;
    const i1 = triIdx[t * 3 + 1] as number;
    const i2 = triIdx[t * 3 + 2] as number;
    const p0x = srcPosition[i0 * 3] as number;
    const p0y = srcPosition[i0 * 3 + 1] as number;
    const p0z = srcPosition[i0 * 3 + 2] as number;
    const p1x = srcPosition[i1 * 3] as number;
    const p1y = srcPosition[i1 * 3 + 1] as number;
    const p1z = srcPosition[i1 * 3 + 2] as number;
    const p2x = srcPosition[i2 * 3] as number;
    const p2y = srcPosition[i2 * 3 + 1] as number;
    const p2z = srcPosition[i2 * 3 + 2] as number;

    const e01x = p1x - p0x,
      e01y = p1y - p0y,
      e01z = p1z - p0z;
    const e02x = p2x - p0x,
      e02y = p2y - p0y,
      e02z = p2z - p0z;
    const e12x = p2x - p1x,
      e12y = p2y - p1y,
      e12z = p2z - p1z;
    const nx = e01y * e02z - e01z * e02y;
    const ny = e01z * e02x - e01x * e02z;
    const nz = e01x * e02y - e01y * e02x;
    const nLen = hypot3(nx, ny, nz);
    if (nLen <= 1e-12) continue;
    triNormals[t * 3] = nx / nLen;
    triNormals[t * 3 + 1] = ny / nLen;
    triNormals[t * 3 + 2] = nz / nLen;

    const l01 = hypot3(e01x, e01y, e01z);
    const l02 = hypot3(e02x, e02y, e02z);
    const l12 = hypot3(e12x, e12y, e12z);
    if (l01 > 0 && l02 > 0 && l12 > 0) {
      const c0 = Math.max(-1, Math.min(1, (e01x * e02x + e01y * e02y + e01z * e02z) / (l01 * l02)));
      const c1 = Math.max(
        -1,
        Math.min(1, (-e01x * e12x - e01y * e12y - e01z * e12z) / (l01 * l12)),
      );
      const a0 = acos(c0);
      const a1 = acos(c1);
      cornerAngles[t * 3] = a0;
      cornerAngles[t * 3 + 1] = a1;
      cornerAngles[t * 3 + 2] = Math.max(0, Math.PI - a0 - a1);
    }
  }
  return { triNormals, cornerAngles };
}

function computeSmoothWeldedNormals(
  triIdx: Uint32Array,
  triNormals: Float64Array,
  cornerAngles: Float64Array,
  vertexWeldId: Int32Array,
  weldCount: number,
  vertexCount: number,
  srcNormal: Float32Array | undefined,
): Float32Array {
  const accum = new Float64Array(weldCount * 3);
  for (let c = 0; c < triIdx.length; c++) {
    const t = (c / 3) | 0;
    const w = cornerAngles[c] as number;
    if (w <= 0) continue;
    const wid = vertexWeldId[triIdx[c] as number] as number;
    accum[wid * 3] = (accum[wid * 3] as number) + (triNormals[t * 3] as number) * w;
    accum[wid * 3 + 1] = (accum[wid * 3 + 1] as number) + (triNormals[t * 3 + 1] as number) * w;
    accum[wid * 3 + 2] = (accum[wid * 3 + 2] as number) + (triNormals[t * 3 + 2] as number) * w;
  }
  const finalNormal = new Float32Array(vertexCount * 3);
  for (let v = 0; v < vertexCount; v++) {
    const wid = vertexWeldId[v] as number;
    const nx = accum[wid * 3] as number;
    const ny = accum[wid * 3 + 1] as number;
    const nz = accum[wid * 3 + 2] as number;
    const len = hypot3(nx, ny, nz);
    if (len > 1e-12) {
      finalNormal[v * 3] = nx / len;
      finalNormal[v * 3 + 1] = ny / len;
      finalNormal[v * 3 + 2] = nz / len;
    } else if (srcNormal !== undefined) {
      finalNormal[v * 3] = srcNormal[v * 3] as number;
      finalNormal[v * 3 + 1] = srcNormal[v * 3 + 1] as number;
      finalNormal[v * 3 + 2] = srcNormal[v * 3 + 2] as number;
    } else {
      finalNormal[v * 3] = 0;
      finalNormal[v * 3 + 1] = 1;
      finalNormal[v * 3 + 2] = 0;
    }
  }
  return finalNormal;
}

function computeCornerCreaseNormal(
  origV: number,
  t: number,
  triNormals: Float64Array,
  cornerAngles: Float64Array,
  weldCorners: readonly (readonly number[])[],
  vertexWeldId: Int32Array,
  creaseAngleRad: number,
  cosThreshold: number,
  srcNormal: Float32Array | undefined,
): readonly [number, number, number] {
  const fnx = triNormals[t * 3] as number;
  const fny = triNormals[t * 3 + 1] as number;
  const fnz = triNormals[t * 3 + 2] as number;
  let nx = fnx;
  let ny = fny;
  let nz = fnz;

  if (creaseAngleRad > 0 && hypot3(fnx, fny, fnz) > 1e-12) {
    let sx = 0,
      sy = 0,
      sz = 0;
    const group = weldCorners[vertexWeldId[origV] as number] as readonly number[];
    for (let g = 0; g < group.length; g++) {
      const oc = group[g] as number;
      const ot = (oc / 3) | 0;
      const ow = cornerAngles[oc] as number;
      if (ow <= 0) continue;
      const onx = triNormals[ot * 3] as number;
      const ony = triNormals[ot * 3 + 1] as number;
      const onz = triNormals[ot * 3 + 2] as number;
      if (fnx * onx + fny * ony + fnz * onz >= cosThreshold) {
        sx += onx * ow;
        sy += ony * ow;
        sz += onz * ow;
      }
    }
    const slen = hypot3(sx, sy, sz);
    if (slen > 1e-12) {
      nx = sx / slen;
      ny = sy / slen;
      nz = sz / slen;
    }
  }

  if (hypot3(nx, ny, nz) <= 1e-12) {
    if (srcNormal !== undefined) {
      return [
        srcNormal[origV * 3] as number,
        srcNormal[origV * 3 + 1] as number,
        srcNormal[origV * 3 + 2] as number,
      ];
    }
    return [0, 1, 0];
  }
  return [nx, ny, nz];
}

function computeCreaseCornerNormals(
  triIdx: Uint32Array,
  triNormals: Float64Array,
  cornerAngles: Float64Array,
  vertexWeldId: Int32Array,
  weldCount: number,
  vertexCount: number,
  creaseAngleRad: number,
  srcNormal: Float32Array | undefined,
): {
  readonly cornerNormals: Float32Array;
  readonly seenNormal: Float32Array;
  readonly seenFlag: Uint8Array;
  readonly needsSplit: boolean;
} {
  const indexCount = triIdx.length;
  const weldCorners: number[][] = Array.from({ length: weldCount }, () => []);
  for (let c = 0; c < indexCount; c++) {
    const wid = vertexWeldId[triIdx[c] as number] as number;
    (weldCorners[wid] as number[]).push(c);
  }

  const cosThreshold = cos(creaseAngleRad) - 1e-6;
  const cornerNormals = new Float32Array(indexCount * 3);
  const seenNormal = new Float32Array(vertexCount * 3);
  const seenFlag = new Uint8Array(vertexCount);
  let needsSplit = false;

  for (let c = 0; c < indexCount; c++) {
    const origV = triIdx[c] as number;
    const [nx, ny, nz] = computeCornerCreaseNormal(
      origV,
      (c / 3) | 0,
      triNormals,
      cornerAngles,
      weldCorners,
      vertexWeldId,
      creaseAngleRad,
      cosThreshold,
      srcNormal,
    );
    cornerNormals[c * 3] = nx;
    cornerNormals[c * 3 + 1] = ny;
    cornerNormals[c * 3 + 2] = nz;

    if (seenFlag[origV] === 0) {
      seenFlag[origV] = 1;
      seenNormal[origV * 3] = nx;
      seenNormal[origV * 3 + 1] = ny;
      seenNormal[origV * 3 + 2] = nz;
    } else if (
      nx * (seenNormal[origV * 3] as number) +
        ny * (seenNormal[origV * 3 + 1] as number) +
        nz * (seenNormal[origV * 3 + 2] as number) <
      0.9999
    ) {
      needsSplit = true;
    }
  }
  return { cornerNormals, seenNormal, seenFlag, needsSplit };
}

function gatherUnsplitNormals(
  vertexCount: number,
  seenFlag: Uint8Array,
  seenNormal: Float32Array,
  srcNormal: Float32Array | undefined,
): Float32Array {
  const finalNormal = new Float32Array(vertexCount * 3);
  for (let v = 0; v < vertexCount; v++) {
    if (seenFlag[v] === 1) {
      finalNormal[v * 3] = seenNormal[v * 3] as number;
      finalNormal[v * 3 + 1] = seenNormal[v * 3 + 1] as number;
      finalNormal[v * 3 + 2] = seenNormal[v * 3 + 2] as number;
    } else if (srcNormal !== undefined) {
      finalNormal[v * 3] = srcNormal[v * 3] as number;
      finalNormal[v * 3 + 1] = srcNormal[v * 3 + 1] as number;
      finalNormal[v * 3 + 2] = srcNormal[v * 3 + 2] as number;
    } else {
      finalNormal[v * 3] = 0;
      finalNormal[v * 3 + 1] = 1;
      finalNormal[v * 3 + 2] = 0;
    }
  }
  return finalNormal;
}

function allocateSkinWeightForSplit(
  srcSkinWeight: SkinWeightStorage | undefined,
  vertexCount: number,
): SkinWeightStorage | undefined {
  if (srcSkinWeight instanceof Float32Array) return new Float32Array(vertexCount * 4);
  if (srcSkinWeight instanceof Uint16Array) return new Uint16Array(vertexCount * 4);
  if (srcSkinWeight instanceof Uint8Array) return new Uint8Array(vertexCount * 4);
  return undefined;
}

function copySplitFloatAttribute(
  origForSplit: readonly number[],
  src: Float32Array | undefined,
  stride: 2 | 3 | 4,
): Float32Array | undefined {
  if (src === undefined) return undefined;
  const dst = new Float32Array(origForSplit.length * stride);
  for (let nv = 0; nv < origForSplit.length; nv++) {
    const ov = origForSplit[nv] as number;
    const dstBase = nv * stride;
    const srcBase = ov * stride;
    for (let k = 0; k < stride; k++) {
      dst[dstBase + k] = src[srcBase + k] as number;
    }
  }
  return dst;
}

function copySplitSkinAttributes(
  origForSplit: readonly number[],
  srcSkinIndex: Uint16Array | undefined,
  srcSkinWeight: SkinWeightStorage | undefined,
): {
  readonly skinIndex: Uint16Array | undefined;
  readonly skinWeight: SkinWeightStorage | undefined;
} {
  const count = origForSplit.length;
  const skinIndex = srcSkinIndex !== undefined ? new Uint16Array(count * 4) : undefined;
  const skinWeight = allocateSkinWeightForSplit(srcSkinWeight, count);
  for (let nv = 0; nv < count; nv++) {
    const ov = origForSplit[nv] as number;
    if (skinIndex !== undefined && srcSkinIndex !== undefined) {
      skinIndex[nv * 4] = srcSkinIndex[ov * 4] as number;
      skinIndex[nv * 4 + 1] = srcSkinIndex[ov * 4 + 1] as number;
      skinIndex[nv * 4 + 2] = srcSkinIndex[ov * 4 + 2] as number;
      skinIndex[nv * 4 + 3] = srcSkinIndex[ov * 4 + 3] as number;
    }
    if (skinWeight !== undefined && srcSkinWeight !== undefined) {
      skinWeight[nv * 4] = srcSkinWeight[ov * 4] as number;
      skinWeight[nv * 4 + 1] = srcSkinWeight[ov * 4 + 1] as number;
      skinWeight[nv * 4 + 2] = srcSkinWeight[ov * 4 + 2] as number;
      skinWeight[nv * 4 + 3] = srcSkinWeight[ov * 4 + 3] as number;
    }
  }
  return { skinIndex, skinWeight };
}

function splitCreasedVertices(
  srcPosition: Float32Array,
  triIdx: Uint32Array,
  cornerNormals: Float32Array,
  srcUv: Float32Array | undefined,
  srcUv1: Float32Array | undefined,
  srcColor: Float32Array | undefined,
  srcSkinIndex: Uint16Array | undefined,
  srcSkinWeight: SkinWeightStorage | undefined,
): RecomputedVertexGeometry {
  const indexCount = triIdx.length;
  const splitMap = new Map<string, number>();
  const origForSplit: number[] = [];
  const splitNormalsList: number[] = [];
  const splitIndices = new Uint32Array(indexCount);

  for (let c = 0; c < indexCount; c++) {
    const origV = triIdx[c] as number;
    const nx = cornerNormals[c * 3] as number;
    const ny = cornerNormals[c * 3 + 1] as number;
    const nz = cornerNormals[c * 3 + 2] as number;
    const key = `${origV}:${Math.round(nx * 1e4)},${Math.round(ny * 1e4)},${Math.round(nz * 1e4)}`;
    let newV = splitMap.get(key);
    if (newV === undefined) {
      newV = origForSplit.length;
      splitMap.set(key, newV);
      origForSplit.push(origV);
      splitNormalsList.push(nx, ny, nz);
    }
    splitIndices[c] = newV;
  }

  const position = copySplitFloatAttribute(origForSplit, srcPosition, 3) as Float32Array;
  const uv = copySplitFloatAttribute(origForSplit, srcUv, 2);
  const uv1 = copySplitFloatAttribute(origForSplit, srcUv1, 2);
  const color = copySplitFloatAttribute(origForSplit, srcColor, 4);
  const { skinIndex, skinWeight } = copySplitSkinAttributes(
    origForSplit,
    srcSkinIndex,
    srcSkinWeight,
  );

  return {
    position,
    normal: new Float32Array(splitNormalsList),
    uv,
    uv1,
    color,
    skinIndex,
    skinWeight,
    indices: splitIndices,
    vertexCount: origForSplit.length,
  };
}

function computeFinalTangents(
  mesh: MeshAsset,
  position: Float32Array,
  normal: Float32Array,
  uv: Float32Array | undefined,
  indices: Uint16Array | Uint32Array | undefined,
  vertexCount: number,
): Float32Array | undefined {
  if (uv !== undefined) {
    const tanRes = computeTangentVec4(position, normal, uv, indices);
    return tanRes.ok ? tanRes.value : computeFallbackTangents(normal, vertexCount);
  }
  if (mesh.attributes.tangent !== undefined) {
    return computeFallbackTangents(normal, vertexCount);
  }
  return undefined;
}

function extractSkinWeightStorage(mesh: MeshAsset): SkinWeightStorage | undefined {
  const storage = copyMeshAttributeStorage(mesh, 'skinWeight');
  if (
    storage instanceof Float32Array ||
    storage instanceof Uint8Array ||
    storage instanceof Uint16Array
  ) {
    return storage;
  }
  return undefined;
}

function resolveRecomputedGeometry(
  mesh: MeshAsset,
  srcPosition: Float32Array,
  hasIndices: boolean,
  triIdx: Uint32Array,
  triNormals: Float64Array,
  cornerAngles: Float64Array,
  vertexWeldId: Int32Array,
  weldCount: number,
  vertexCount: number,
  creaseAngleRad: number | undefined,
): RecomputedVertexGeometry {
  const srcNormal = copyMeshAttribute(mesh, 'normal');
  const srcUv = copyMeshAttribute(mesh, 'uv');
  const srcUv1 = copyMeshAttribute(mesh, 'uv1');
  const srcColor = copyMeshAttribute(mesh, 'color');
  const rawSkinIndex = copyMeshAttributeStorage(mesh, 'skinIndex');
  const srcSkinIndex = rawSkinIndex instanceof Uint16Array ? rawSkinIndex : undefined;
  const srcSkinWeight = extractSkinWeightStorage(mesh);
  const clonedIndices: Uint16Array | Uint32Array | undefined = hasIndices
    ? mesh.indices instanceof Uint16Array
      ? new Uint16Array(mesh.indices)
      : new Uint32Array(mesh.indices as Uint32Array)
    : undefined;

  if (creaseAngleRad === undefined) {
    return {
      position: srcPosition,
      normal: computeSmoothWeldedNormals(
        triIdx,
        triNormals,
        cornerAngles,
        vertexWeldId,
        weldCount,
        vertexCount,
        srcNormal,
      ),
      uv: srcUv,
      uv1: srcUv1,
      color: srcColor,
      skinIndex: srcSkinIndex,
      skinWeight: srcSkinWeight,
      indices: clonedIndices,
      vertexCount,
    };
  }

  const crease = computeCreaseCornerNormals(
    triIdx,
    triNormals,
    cornerAngles,
    vertexWeldId,
    weldCount,
    vertexCount,
    creaseAngleRad,
    srcNormal,
  );
  if (!crease.needsSplit) {
    return {
      position: srcPosition,
      normal: gatherUnsplitNormals(vertexCount, crease.seenFlag, crease.seenNormal, srcNormal),
      uv: srcUv,
      uv1: srcUv1,
      color: srcColor,
      skinIndex: srcSkinIndex,
      skinWeight: srcSkinWeight,
      indices: clonedIndices,
      vertexCount,
    };
  }
  return splitCreasedVertices(
    srcPosition,
    triIdx,
    crease.cornerNormals,
    srcUv,
    srcUv1,
    srcColor,
    srcSkinIndex,
    srcSkinWeight,
  );
}

function finalizeRecomputedNormals(
  mesh: MeshAsset,
  srcPosition: Float32Array,
  options: RecomputeNormalsOptions,
  operation: string,
): Result<MeshAsset, AssetError> {
  const valid = validateRecomputeInputs(mesh, srcPosition, options, operation);
  if (!valid.ok) return valid;
  const { creaseAngleRad, vertexCount, hasIndices, indexCount, triIdx, submeshes } = valid.value;

  const weldRes = buildPositionWeldIds(srcPosition, vertexCount, operation);
  if (!weldRes.ok) return weldRes;
  const { vertexWeldId, weldCount } = weldRes.value;

  const { triNormals, cornerAngles } = computeTriangleNormalsAndAngles(
    srcPosition,
    triIdx,
    indexCount / 3,
  );

  const geom = resolveRecomputedGeometry(
    mesh,
    srcPosition,
    hasIndices,
    triIdx,
    triNormals,
    cornerAngles,
    vertexWeldId,
    weldCount,
    vertexCount,
    creaseAngleRad,
  );

  const finalTangent = computeFinalTangents(
    mesh,
    geom.position,
    geom.normal,
    geom.uv,
    geom.indices,
    geom.vertexCount,
  );

  const attributes: VertexAttributeMap = {
    position: geom.position,
    normal: geom.normal,
    ...(geom.uv !== undefined ? { uv: geom.uv } : {}),
    ...(finalTangent !== undefined ? { tangent: finalTangent } : {}),
    ...(geom.color !== undefined ? { color: geom.color } : {}),
    ...(geom.uv1 !== undefined ? { uv1: geom.uv1 } : {}),
    ...(geom.skinIndex !== undefined ? { skinIndex: geom.skinIndex } : {}),
    ...(geom.skinWeight !== undefined ? { skinWeight: geom.skinWeight } : {}),
  };

  const packed = packInterleavedVertexAttributes(attributes, geom.vertexCount);
  if (!packed.ok) return packed;

  const finalSubmeshes: Submesh[] =
    submeshes.length > 0
      ? submeshes.map((sm) => ({ ...sm, vertexCount: geom.vertexCount }))
      : [
          {
            indexOffset: 0,
            indexCount,
            vertexCount: geom.vertexCount,
            topology: 'triangle-list',
            materialSlot: 0,
          },
        ];

  return ok({
    kind: 'mesh',
    vertices: packed.value.vertices,
    ...(geom.indices !== undefined ? { indices: geom.indices } : {}),
    attributes,
    submeshes: finalSubmeshes,
    materialSlots: mesh.materialSlots.map((slot) => ({ ...slot })),
    aabb: computeAabb(geom.position),
  });
}

/**
 * Recompute smooth angle-weighted (or crease-angle-preserving) vertex normals,
 * tangents, and local AABB for a triangle `MeshAsset`. Never mutates `mesh`.
 */
export function recomputeNormals(
  mesh: MeshAsset,
  options: RecomputeNormalsOptions = {},
): Result<MeshAsset, AssetError> {
  const srcPosition = copyMeshAttribute(mesh, 'position');
  if (srcPosition === undefined) {
    return err(
      geometryError('mesh', 'mesh must contain finite 3-component positions', {
        operation: 'recomputeNormals',
      }),
    );
  }
  return finalizeRecomputedNormals(mesh, srcPosition, options, 'recomputeNormals');
}

/**
 * Displace every vertex of a `MeshAsset` using a pure callback `fn(position, normal, uv, vertexIndex)`
 * (returning a new `[x, y, z]` or mutating `position` in place), then automatically recompute
 * smooth or crease-preserving normals, tangents, and AABB. Never mutates `mesh`.
 */
export function displaceGeometry(
  mesh: MeshAsset,
  fn: DisplaceVertexFn,
  options: DisplaceGeometryOptions = {},
): Result<MeshAsset, AssetError> {
  const srcPosition = copyMeshAttribute(mesh, 'position');
  if (srcPosition === undefined || srcPosition.length < 9 || srcPosition.length % 3 !== 0) {
    return err(
      geometryError('mesh', 'mesh must contain finite 3-component positions', {
        operation: 'displaceGeometry',
      }),
    );
  }
  const vertexCount = srcPosition.length / 3;
  const srcNormal = copyMeshAttribute(mesh, 'normal');
  const srcUv = copyMeshAttribute(mesh, 'uv');

  const displaced = new Float32Array(srcPosition.length);
  for (let i = 0; i < vertexCount; i++) {
    const pos: [number, number, number] = [
      srcPosition[i * 3] as number,
      srcPosition[i * 3 + 1] as number,
      srcPosition[i * 3 + 2] as number,
    ];
    const norm: readonly [number, number, number] =
      srcNormal !== undefined
        ? [
            srcNormal[i * 3] as number,
            srcNormal[i * 3 + 1] as number,
            srcNormal[i * 3 + 2] as number,
          ]
        : [0, 1, 0];
    const uv: readonly [number, number] =
      srcUv !== undefined ? [srcUv[i * 2] as number, srcUv[i * 2 + 1] as number] : [0, 0];

    const returned = fn(pos, norm, uv, i);
    const out = returned ?? pos;
    const x = out[0];
    const y = out[1];
    const z = out[2];
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) {
      return err(
        geometryError('position', 'displacement callback returned non-finite coordinates', {
          operation: 'displaceGeometry',
          pointIndex: i,
        }),
      );
    }
    displaced[i * 3] = x;
    displaced[i * 3 + 1] = y;
    displaced[i * 3 + 2] = z;
  }

  return finalizeRecomputedNormals(mesh, displaced, options, 'displaceGeometry');
}

function validateBoxFaceRects(faceRects: BoxFaceUvRects): Result<void, AssetError> {
  for (const [face, rect] of Object.entries(faceRects)) {
    if (!VALID_BOX_FACES.has(face)) {
      return err(
        geometryError('faceRects', `unknown box face key '${face}'`, {
          operation: 'remapBoxFaceUvs',
        }),
      );
    }
    if (rect === undefined) continue;
    if (
      rect.length !== 4 ||
      !Number.isFinite(rect[0]) ||
      !Number.isFinite(rect[1]) ||
      !Number.isFinite(rect[2]) ||
      !Number.isFinite(rect[3]) ||
      rect[0] === rect[2] ||
      rect[1] === rect[3]
    ) {
      return err(
        geometryError(
          `faceRects['${face}']`,
          'rect must be 4 finite numbers [u0, v0, u1, v1] with u0 !== u1 and v0 !== v1',
          { operation: 'remapBoxFaceUvs' },
        ),
      );
    }
  }
  return ok(undefined);
}

function dominantBoxFace(nx: number, ny: number, nz: number): BoxFaceKey {
  const ax = Math.abs(nx);
  const ay = Math.abs(ny);
  const az = Math.abs(nz);
  if (ax >= ay && ax >= az) {
    return nx >= 0 ? '+x' : '-x';
  }
  if (ay >= ax && ay >= az) {
    return ny >= 0 ? '+y' : '-y';
  }
  return nz >= 0 ? '+z' : '-z';
}

function remapVertexUvs(
  normal: Float32Array,
  srcUv: Float32Array,
  vertexCount: number,
  faceRects: BoxFaceUvRects,
): Float32Array {
  const uv = new Float32Array(srcUv.length);
  for (let i = 0; i < vertexCount; i++) {
    const face = dominantBoxFace(
      normal[i * 3] as number,
      normal[i * 3 + 1] as number,
      normal[i * 3 + 2] as number,
    );
    const oldU = srcUv[i * 2] as number;
    const oldV = srcUv[i * 2 + 1] as number;
    const rect = faceRects[face];
    if (rect !== undefined) {
      uv[i * 2] = rect[0] + oldU * (rect[2] - rect[0]);
      uv[i * 2 + 1] = rect[1] + oldV * (rect[3] - rect[1]);
    } else {
      uv[i * 2] = oldU;
      uv[i * 2 + 1] = oldV;
    }
  }
  return uv;
}

/**
 * Remap per-face UVs on a box-like `MeshAsset` (`'+x' | '-x' | '+y' | '-y' | '+z' | '-z'`)
 * to `[u0, v0, u1, v1]` atlas sub-rectangles based on each vertex's dominant normal axis.
 * Recomputes tangents to preserve handedness and never mutates `mesh`.
 */
export function remapBoxFaceUvs(
  mesh: MeshAsset,
  faceRects: BoxFaceUvRects,
): Result<MeshAsset, AssetError> {
  const rectCheck = validateBoxFaceRects(faceRects);
  if (!rectCheck.ok) return rectCheck;

  const position = copyMeshAttribute(mesh, 'position');
  const normal = copyMeshAttribute(mesh, 'normal');
  const srcUv = copyMeshAttribute(mesh, 'uv');
  if (position === undefined || normal === undefined || srcUv === undefined) {
    return err(
      geometryError('mesh', 'mesh must contain position, normal, and uv attributes', {
        operation: 'remapBoxFaceUvs',
      }),
    );
  }
  const vertexCount = position.length / 3;
  const uv = remapVertexUvs(normal, srcUv, vertexCount, faceRects);

  const tangentRes = computeTangentVec4(position, normal, uv, mesh.indices);
  if (!tangentRes.ok) return tangentRes;

  const attributes: VertexAttributeMap = {
    position,
    normal,
    uv,
    tangent: tangentRes.value,
  };
  copyOptionalMeshAttributes(mesh, attributes);

  const packed = packInterleavedVertexAttributes(attributes, vertexCount);
  if (!packed.ok) return packed;

  const indices = copyAndReflectIndices(mesh, vertexCount, false);
  return ok({
    kind: 'mesh',
    vertices: packed.value.vertices,
    ...(indices !== undefined ? { indices } : {}),
    attributes,
    submeshes: mesh.submeshes.map((sm) => ({ ...sm })),
    materialSlots: mesh.materialSlots.map((slot) => ({ ...slot })),
    aabb: computeAabb(position),
  });
}
