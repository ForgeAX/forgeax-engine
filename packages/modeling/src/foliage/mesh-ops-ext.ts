// @forgeax/engine-modeling - Zero-WASM mesh normal, displacement, and box-face UV remap helpers.

import {
  computeTangentVec4,
  copyMeshAttribute,
  copyMeshAttributeStorage,
  deriveVertexLayoutProjection,
  geometryError,
  interleavedMesh,
  meshAttributeChannels,
  meshAttributeLayout,
  packInterleavedVertexAttributes,
  packVertexAttributes,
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

type TypedAttributeArray = Float32Array | Uint8Array | Uint16Array | Uint32Array;

interface PreservedAttribute {
  readonly key: string;
  readonly data: TypedAttributeArray | ArrayBuffer;
  /** Components per vertex when valid for crease splitting; `0` otherwise. */
  readonly stride: number;
}

const RECOMPUTED_NORMALS_EXCLUDE: ReadonlySet<string> = new Set([
  'position',
  'normal',
  'tangent',
  'tangentFrame',
]);
const REMAP_UV_EXCLUDE: ReadonlySet<string> = new Set([
  'position',
  'normal',
  'uv',
  'tangent',
  'tangentFrame',
]);

function isTypedAttributeArray(value: unknown): value is TypedAttributeArray {
  return (
    value instanceof Float32Array ||
    value instanceof Uint8Array ||
    value instanceof Uint16Array ||
    value instanceof Uint32Array
  );
}

function cloneTypedAttribute(src: TypedAttributeArray): TypedAttributeArray {
  if (src instanceof Float32Array) return src.slice();
  if (src instanceof Uint16Array) return src.slice();
  if (src instanceof Uint32Array) return src.slice();
  return src.slice();
}

function copyPreservedAttributes(
  mesh: MeshAsset,
  vertexCount: number,
  exclude: ReadonlySet<string>,
): { readonly entries: readonly PreservedAttribute[]; readonly hasTangent: boolean } {
  const channels = meshAttributeChannels(mesh);
  const projection = deriveVertexLayoutProjection(channels);
  const canonicalByKey = new Map(projection.attributes.map((entry) => [entry.key, entry]));
  const entries: PreservedAttribute[] = [];
  for (const key of Object.keys(channels)) {
    if (exclude.has(key)) continue;
    const canonical = canonicalByKey.get(key as keyof VertexAttributeMap);
    if (canonical !== undefined) {
      const copied = copyMeshAttributeStorage(mesh, canonical.key);
      if (copied !== undefined) {
        entries.push({
          key,
          data: copied,
          stride: canonical.byteLength / copied.BYTES_PER_ELEMENT,
        });
      } else {
        const raw = Reflect.get(channels, key) as TypedAttributeArray | ArrayBuffer | undefined;
        if (raw !== undefined) entries.push({ key, data: raw, stride: 0 });
      }
      continue;
    }
    // Separate meshes may carry non-canonical typed-array attributes that packed layouts omit.
    if (mesh.attributeStorage !== undefined) continue;
    const raw = Reflect.get(channels, key);
    if (isTypedAttributeArray(raw)) {
      const stride =
        vertexCount > 0 && raw.length % vertexCount === 0 ? raw.length / vertexCount : 0;
      entries.push({ key, data: cloneTypedAttribute(raw), stride });
    }
  }
  return { entries, hasTangent: channels.tangent !== undefined };
}

function gatherSplitAttribute(
  origForSplit: readonly number[],
  src: TypedAttributeArray,
  stride: number,
): TypedAttributeArray {
  const Ctor = src.constructor as new (length: number) => TypedAttributeArray;
  const dst = new Ctor(origForSplit.length * stride);
  // Copy raw IEEE bit patterns for Float32Array so signed zero and exact bits survive splits.
  const srcView =
    src instanceof Float32Array ? new Uint32Array(src.buffer, src.byteOffset, src.length) : src;
  const dstView =
    dst instanceof Float32Array ? new Uint32Array(dst.buffer, dst.byteOffset, dst.length) : dst;
  for (let nv = 0; nv < origForSplit.length; nv++) {
    const srcBase = (origForSplit[nv] as number) * stride;
    const dstBase = nv * stride;
    for (let k = 0; k < stride; k++) {
      dstView[dstBase + k] = srcView[srcBase + k] as number;
    }
  }
  return dst;
}

function assignPreservedAttributes(
  target: VertexAttributeMap,
  preserved: readonly PreservedAttribute[],
  origForSplit: readonly number[] | undefined,
  srcVertexCount: number,
  operation: string,
): Result<void, AssetError> {
  for (const entry of preserved) {
    if (origForSplit === undefined) {
      Reflect.set(target, entry.key, entry.data);
      continue;
    }
    if (!isTypedAttributeArray(entry.data) || entry.stride <= 0) {
      return err(
        geometryError(entry.key, 'cannot remap attribute across creased vertex splits', {
          operation,
        }),
      );
    }
    if (entry.data.length !== srcVertexCount * entry.stride) {
      return err(
        geometryError(
          entry.key,
          `expected ${srcVertexCount * entry.stride} elements for ${srcVertexCount} vertices, got ${entry.data.length}`,
          { operation },
        ),
      );
    }
    Reflect.set(target, entry.key, gatherSplitAttribute(origForSplit, entry.data, entry.stride));
  }
  return ok(undefined);
}

/** @internal Pack `attributes` back into `storage`, keeping one binary payload for packed modes. */
export function packMeshAttributesForStorage(
  base: MeshAsset,
  attributes: VertexAttributeMap,
  vertexCount: number,
  storage: MeshAsset['attributeStorage'],
): Result<MeshAsset, AssetError> {
  if (storage === 'static-streams') {
    const packed = packVertexAttributes(attributes, vertexCount, 'static-streams');
    if (!packed.ok) return packed;
    const nextStorage: 'interleaved' | 'static-streams' =
      packed.value.projection.streams !== undefined ? 'static-streams' : 'interleaved';
    return ok({
      ...base,
      attributeStorage: nextStorage,
      vertices: packed.value.vertices,
      attributes: meshAttributeLayout(packed.value.projection),
    });
  }
  const packed = packInterleavedVertexAttributes(attributes, vertexCount);
  if (!packed.ok) return packed;
  const { attributeStorage: _ignored, ...baseWithoutStorage } = base;
  const result: MeshAsset = {
    ...baseWithoutStorage,
    vertices: packed.value.vertices,
    attributes,
  };
  return ok(storage === 'interleaved' ? interleavedMesh(result) : result);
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

interface RecomputedVertexGeometry {
  readonly position: Float32Array;
  readonly normal: Float32Array;
  readonly origForSplit: readonly number[] | undefined;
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

function splitCreasedVertices(
  srcPosition: Float32Array,
  triIdx: Uint32Array,
  cornerNormals: Float32Array,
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

  return {
    position: gatherSplitAttribute(origForSplit, srcPosition, 3) as Float32Array,
    normal: new Float32Array(splitNormalsList),
    origForSplit,
    indices: splitIndices,
    vertexCount: origForSplit.length,
  };
}

function computeFinalTangents(
  hasTangent: boolean,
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
  if (hasTangent) {
    return computeFallbackTangents(normal, vertexCount);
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
      origForSplit: undefined,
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
      origForSplit: undefined,
      indices: clonedIndices,
      vertexCount,
    };
  }
  return splitCreasedVertices(srcPosition, triIdx, crease.cornerNormals);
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

  const preserved = copyPreservedAttributes(mesh, vertexCount, RECOMPUTED_NORMALS_EXCLUDE);
  const attributes: VertexAttributeMap = {
    position: geom.position,
    normal: geom.normal,
  };
  const assignRes = assignPreservedAttributes(
    attributes,
    preserved.entries,
    geom.origForSplit,
    vertexCount,
    operation,
  );
  if (!assignRes.ok) return assignRes;

  const uv =
    attributes.uv instanceof Float32Array && attributes.uv.length === geom.vertexCount * 2
      ? attributes.uv
      : undefined;
  const finalTangent = computeFinalTangents(
    preserved.hasTangent,
    geom.position,
    geom.normal,
    uv,
    geom.indices,
    geom.vertexCount,
  );
  if (finalTangent !== undefined) attributes.tangent = finalTangent;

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

  const baseMesh: MeshAsset = {
    kind: 'mesh',
    vertices: mesh.vertices,
    ...(geom.indices !== undefined ? { indices: geom.indices } : {}),
    attributes,
    submeshes: finalSubmeshes,
    materialSlots: mesh.materialSlots.map((slot) => ({ ...slot })),
    aabb: computeAabb(geom.position),
  };
  return packMeshAttributesForStorage(
    baseMesh,
    attributes,
    geom.vertexCount,
    mesh.attributeStorage,
  );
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
  const preserved = copyPreservedAttributes(mesh, vertexCount, REMAP_UV_EXCLUDE);
  const assignRes = assignPreservedAttributes(
    attributes,
    preserved.entries,
    undefined,
    vertexCount,
    'remapBoxFaceUvs',
  );
  if (!assignRes.ok) return assignRes;

  const indices = copyAndReflectIndices(mesh, vertexCount, false);
  const baseMesh: MeshAsset = {
    kind: 'mesh',
    vertices: mesh.vertices,
    ...(indices !== undefined ? { indices } : {}),
    attributes,
    submeshes: mesh.submeshes.map((sm) => ({ ...sm })),
    materialSlots: mesh.materialSlots.map((slot) => ({ ...slot })),
    aabb: computeAabb(position),
  };
  return packMeshAttributesForStorage(baseMesh, attributes, vertexCount, mesh.attributeStorage);
}

// ---- F08: Generic box UV projection (zero-WASM, right-handed outward basis) ----------------

/** Axis alignment mode for `projectBoxUvs`. */
export type BoxUvAlignAxis = 'none' | 'longest' | 'x' | 'y' | 'z';

/** Coordinate origin mode for `projectBoxUvs`. */
export type BoxUvOrigin = 'origin' | 'aabb-min' | readonly [number, number, number];

/** Options for `projectBoxUvs`. */
export interface ProjectBoxUvsOptions {
  /**
   * Uniform or dual-axis `[uScale, vScale]` positive finite scale (default `[1, 1]`).
   * Interpreted according to `scaleUnit` (default `'metersPerUv'`).
   */
  readonly scale?: number | readonly [number, number];
  /** Explicit unit for `scale` (`'metersPerUv'` default, or `'uvPerMeter'`). */
  readonly scaleUnit?: 'metersPerUv' | 'uvPerMeter';
  /** Optional `[uOffset, vOffset]` added after scaling (default `[0, 0]`). */
  readonly offset?: readonly [number, number];
  /**
   * Align projected V to a preferred local axis on faces parallel to that axis:
   * - `'none'` (default): upright projection (`V` along `+Y` on vertical faces).
   * - `'longest'`: aligns `V` to the longest local AABB axis.
   * - `'x' | 'y' | 'z'`: explicitly aligns `V` to that local axis.
   */
  readonly alignAxis?: BoxUvAlignAxis;
  /**
   * Anchor origin for projected coordinates:
   * - `'aabb-min'` (default): non-negative un-offset UVs anchored to local AABB bounds.
   * - `'origin'`: project relative to local `[0, 0, 0]` for world-continuous tiling.
   * - `[x, y, z]`: project relative to an explicit anchor point.
   */
  readonly origin?: BoxUvOrigin;
  /** Target UV attribute channel (default `'uv'`; recomputes tangents when `'uv'` is written). */
  readonly channel?: 'uv' | 'uv1';
}

type ResolvedAlignAxis = 'x' | 'y' | 'z';
type FaceBasis = readonly [0 | 1 | 2, 1 | -1, 0 | 1 | 2, 1 | -1];

// Matches kernel-core::uv::pipeline::FACE_BASIS_{Y,X,Z} (strictly right-handed: dP/du x dP/dv = +N).
const PROJECT_BOX_FACE_BASIS: Readonly<Record<ResolvedAlignAxis, readonly FaceBasis[]>> = {
  y: [
    [2, -1, 1, 1], // +X: u=-z, v=+y
    [2, 1, 1, 1], // -X: u=+z, v=+y
    [0, 1, 2, -1], // +Y: u=+x, v=-z
    [0, 1, 2, 1], // -Y: u=+x, v=+z
    [0, 1, 1, 1], // +Z: u=+x, v=+y
    [0, -1, 1, 1], // -Z: u=-x, v=+y
  ],
  x: [
    [2, -1, 1, 1], // +X cap: u=-z, v=+y
    [2, 1, 1, 1], // -X cap: u=+z, v=+y
    [2, 1, 0, 1], // +Y: u=+z, v=+x
    [2, -1, 0, 1], // -Y: u=-z, v=+x
    [1, -1, 0, 1], // +Z: u=-y, v=+x
    [1, 1, 0, 1], // -Z: u=+y, v=+x
  ],
  z: [
    [1, 1, 2, 1], // +X: u=+y, v=+z
    [1, -1, 2, 1], // -X: u=-y, v=+z
    [0, -1, 2, 1], // +Y: u=-x, v=+z
    [0, 1, 2, 1], // -Y: u=+x, v=+z
    [0, 1, 1, 1], // +Z cap: u=+x, v=+y
    [0, -1, 1, 1], // -Z cap: u=-x, v=+y
  ],
};

function dominantBoxFaceIndex(nx: number, ny: number, nz: number): number {
  const ax = Math.abs(nx);
  const ay = Math.abs(ny);
  const az = Math.abs(nz);
  if (ax >= ay && ax >= az) return nx >= 0 ? 0 : 1;
  if (ay >= ax && ay >= az) return ny >= 0 ? 2 : 3;
  return nz >= 0 ? 4 : 5;
}

function resolveBoxUvScales(
  rawScale: ProjectBoxUvsOptions['scale'],
  unit: 'metersPerUv' | 'uvPerMeter',
): Result<{ readonly uvPerMeterU: number; readonly uvPerMeterV: number }, AssetError> {
  const s = rawScale ?? 1;
  const su = typeof s === 'number' ? s : s[0];
  const sv = typeof s === 'number' ? s : s[1];
  if (!Number.isFinite(su) || !Number.isFinite(sv) || su <= 0 || sv <= 0) {
    return err(
      geometryError('scale', 'scale must be positive finite number(s)', {
        operation: 'projectBoxUvs',
      }),
    );
  }
  const uvPerMeterU = unit === 'uvPerMeter' ? su : 1 / su;
  const uvPerMeterV = unit === 'uvPerMeter' ? sv : 1 / sv;
  if (
    !Number.isFinite(uvPerMeterU) ||
    !Number.isFinite(uvPerMeterV) ||
    uvPerMeterU <= 0 ||
    uvPerMeterV <= 0
  ) {
    return err(
      geometryError('scale', 'reciprocal scale is out of representable range', {
        operation: 'projectBoxUvs',
      }),
    );
  }
  return ok({ uvPerMeterU, uvPerMeterV });
}

function validateProjectBoxScaleAndOffset(options: ProjectBoxUvsOptions): Result<
  {
    readonly uvPerMeterU: number;
    readonly uvPerMeterV: number;
    readonly offsetU: number;
    readonly offsetV: number;
  },
  AssetError
> {
  const unit = options.scaleUnit ?? 'metersPerUv';
  if (unit !== 'metersPerUv' && unit !== 'uvPerMeter') {
    return err(
      geometryError('scaleUnit', "must be 'metersPerUv' or 'uvPerMeter'", {
        operation: 'projectBoxUvs',
      }),
    );
  }
  const scales = resolveBoxUvScales(options.scale, unit);
  if (!scales.ok) return scales;
  const offset = options.offset ?? [0, 0];
  if (offset.length !== 2 || !Number.isFinite(offset[0]) || !Number.isFinite(offset[1])) {
    return err(
      geometryError('offset', 'offset must be 2 finite numbers [uOffset, vOffset]', {
        operation: 'projectBoxUvs',
      }),
    );
  }
  return ok({ ...scales.value, offsetU: offset[0], offsetV: offset[1] });
}

function validateProjectBoxOptions(options: ProjectBoxUvsOptions): Result<
  {
    readonly uvPerMeterU: number;
    readonly uvPerMeterV: number;
    readonly offsetU: number;
    readonly offsetV: number;
    readonly alignAxis: BoxUvAlignAxis;
    readonly origin: BoxUvOrigin;
    readonly channel: 'uv' | 'uv1';
  },
  AssetError
> {
  const so = validateProjectBoxScaleAndOffset(options);
  if (!so.ok) return so;
  const alignAxis = options.alignAxis ?? 'none';
  if (
    alignAxis !== 'none' &&
    alignAxis !== 'longest' &&
    alignAxis !== 'x' &&
    alignAxis !== 'y' &&
    alignAxis !== 'z'
  ) {
    return err(
      geometryError('alignAxis', "must be 'none', 'longest', 'x', 'y', or 'z'", {
        operation: 'projectBoxUvs',
      }),
    );
  }
  const origin = options.origin ?? 'aabb-min';
  if (
    origin !== 'origin' &&
    origin !== 'aabb-min' &&
    !(
      Array.isArray(origin) &&
      origin.length === 3 &&
      Number.isFinite(origin[0]) &&
      Number.isFinite(origin[1]) &&
      Number.isFinite(origin[2])
    )
  ) {
    return err(
      geometryError('origin', "must be 'origin', 'aabb-min', or a finite [x, y, z] tuple", {
        operation: 'projectBoxUvs',
      }),
    );
  }
  const channel = options.channel ?? 'uv';
  if (channel !== 'uv' && channel !== 'uv1') {
    return err(
      geometryError('channel', "must be 'uv' or 'uv1'", {
        operation: 'projectBoxUvs',
      }),
    );
  }
  return ok({ ...so.value, alignAxis, origin, channel });
}

function resolveProjectBoxAlign(alignAxis: BoxUvAlignAxis, aabb: Float32Array): ResolvedAlignAxis {
  if (alignAxis === 'none') return 'y';
  if (alignAxis !== 'longest') return alignAxis;
  const ex = (aabb[3] as number) - (aabb[0] as number);
  const ey = (aabb[4] as number) - (aabb[1] as number);
  const ez = (aabb[5] as number) - (aabb[2] as number);
  if (ey >= ex && ey >= ez) return 'y';
  return ex >= ez ? 'x' : 'z';
}

function projectBoxAnchor(
  origin: BoxUvOrigin,
  aabb: Float32Array,
  axis: 0 | 1 | 2,
  sign: 1 | -1,
): number {
  if (origin === 'origin') return 0;
  if (origin === 'aabb-min') return (sign > 0 ? aabb[axis] : aabb[axis + 3]) as number;
  return origin[axis];
}

function projectSplitTrianglesByFace(
  srcPosition: Float32Array,
  srcNormal: Float32Array | undefined,
  triIdx: Uint32Array,
  table: readonly FaceBasis[],
  aabb: Float32Array,
  origin: BoxUvOrigin,
  uvPerMeterU: number,
  uvPerMeterV: number,
  offsetU: number,
  offsetV: number,
): {
  readonly origForSplit: readonly number[] | undefined;
  readonly outIndices: Uint32Array;
  readonly outUv: Float32Array;
} {
  const srcVertexCount = srcPosition.length / 3;
  const indexCount = triIdx.length;
  const triFace = new Uint8Array(indexCount / 3);
  const firstFace = new Int8Array(srcVertexCount).fill(-1);
  let needsSplit = false;

  for (let t = 0; t < indexCount; t += 3) {
    const i0 = triIdx[t] as number;
    const i1 = triIdx[t + 1] as number;
    const i2 = triIdx[t + 2] as number;
    const e1x = (srcPosition[i1 * 3] as number) - (srcPosition[i0 * 3] as number);
    const e1y = (srcPosition[i1 * 3 + 1] as number) - (srcPosition[i0 * 3 + 1] as number);
    const e1z = (srcPosition[i1 * 3 + 2] as number) - (srcPosition[i0 * 3 + 2] as number);
    const e2x = (srcPosition[i2 * 3] as number) - (srcPosition[i0 * 3] as number);
    const e2y = (srcPosition[i2 * 3 + 1] as number) - (srcPosition[i0 * 3 + 1] as number);
    const e2z = (srcPosition[i2 * 3 + 2] as number) - (srcPosition[i0 * 3 + 2] as number);
    let nx = e1y * e2z - e1z * e2y;
    let ny = e1z * e2x - e1x * e2z;
    let nz = e1x * e2y - e1y * e2x;
    if (hypot3(nx, ny, nz) <= 1e-12 && srcNormal !== undefined) {
      nx =
        (srcNormal[i0 * 3] as number) +
        (srcNormal[i1 * 3] as number) +
        (srcNormal[i2 * 3] as number);
      ny =
        (srcNormal[i0 * 3 + 1] as number) +
        (srcNormal[i1 * 3 + 1] as number) +
        (srcNormal[i2 * 3 + 1] as number);
      nz =
        (srcNormal[i0 * 3 + 2] as number) +
        (srcNormal[i1 * 3 + 2] as number) +
        (srcNormal[i2 * 3 + 2] as number);
    }
    const faceId = dominantBoxFaceIndex(nx, ny, nz);
    triFace[t / 3] = faceId;
    for (let k = 0; k < 3; k++) {
      const v = triIdx[t + k] as number;
      if (firstFace[v] === -1) firstFace[v] = faceId;
      else if (firstFace[v] !== faceId) needsSplit = true;
    }
  }

  // Fast path: preserve exact original vertex order and index buffer when no vertex spans two faces.
  if (!needsSplit) {
    const outUv = new Float32Array(srcVertexCount * 2);
    for (let v = 0; v < srcVertexCount; v++) {
      const faceId = firstFace[v] as number;
      if (faceId < 0) continue;
      const [ua, us, va, vs] = table[faceId] as FaceBasis;
      const anchorU = projectBoxAnchor(origin, aabb, ua, us);
      const anchorV = projectBoxAnchor(origin, aabb, va, vs);
      outUv[v * 2] = us * ((srcPosition[v * 3 + ua] as number) - anchorU) * uvPerMeterU + offsetU;
      outUv[v * 2 + 1] =
        vs * ((srcPosition[v * 3 + va] as number) - anchorV) * uvPerMeterV + offsetV;
    }
    return { origForSplit: undefined, outIndices: triIdx, outUv };
  }

  const outIndices = new Uint32Array(indexCount);
  const splitMap = new Map<string, number>();
  const origForSplit: number[] = [];
  const uvList: number[] = [];

  for (let t = 0; t < indexCount; t += 3) {
    const faceId = triFace[t / 3] as number;
    const [ua, us, va, vs] = table[faceId] as FaceBasis;
    const anchorU = projectBoxAnchor(origin, aabb, ua, us);
    const anchorV = projectBoxAnchor(origin, aabb, va, vs);

    for (let k = 0; k < 3; k++) {
      const origV = triIdx[t + k] as number;
      const key = `${origV}:${faceId}`;
      let dstV = splitMap.get(key);
      if (dstV === undefined) {
        dstV = origForSplit.length;
        splitMap.set(key, dstV);
        origForSplit.push(origV);
        const pu = srcPosition[origV * 3 + ua] as number;
        const pv = srcPosition[origV * 3 + va] as number;
        uvList.push(
          us * (pu - anchorU) * uvPerMeterU + offsetU,
          vs * (pv - anchorV) * uvPerMeterV + offsetV,
        );
      }
      outIndices[t + k] = dstV;
    }
  }
  return { origForSplit, outIndices, outUv: new Float32Array(uvList) };
}

function readFiniteBoxPositions(mesh: MeshAsset, op: string): Result<Float32Array, AssetError> {
  const srcPosition = copyMeshAttribute(mesh, 'position');
  if (srcPosition === undefined || srcPosition.length < 9 || srcPosition.length % 3 !== 0) {
    return err(
      geometryError('mesh', 'mesh must contain finite 3-component triangle positions', {
        operation: op,
      }),
    );
  }
  for (let i = 0; i < srcPosition.length; i++) {
    if (!Number.isFinite(srcPosition[i])) {
      return err(
        geometryError('position', 'contains non-finite vertex coordinate', { operation: op }),
      );
    }
  }
  for (const sm of mesh.submeshes ?? []) {
    if ((sm.topology ?? 'triangle-list') !== 'triangle-list') {
      return err(geometryError('mesh', `${op} requires triangle-list topology`, { operation: op }));
    }
  }
  return ok(srcPosition);
}

function finalizeBoxProjectedMesh(
  mesh: MeshAsset,
  srcPosition: Float32Array,
  srcNormal: Float32Array | undefined,
  projected: {
    readonly origForSplit: readonly number[] | undefined;
    readonly outIndices: Uint32Array;
    readonly outUv: Float32Array;
  },
  idxCount: number,
  aabb: Float32Array,
  channel: 'uv' | 'uv1',
  op: string,
): Result<MeshAsset, AssetError> {
  const srcVertexCount = srcPosition.length / 3;
  const split = projected.origForSplit;
  const outVertexCount = split !== undefined ? split.length : srcVertexCount;
  const outPosition =
    split !== undefined
      ? (gatherSplitAttribute(split, srcPosition, 3) as Float32Array)
      : srcPosition;
  const outNormal =
    srcNormal === undefined
      ? undefined
      : split !== undefined
        ? (gatherSplitAttribute(split, srcNormal, 3) as Float32Array)
        : srcNormal;
  const outIndices =
    split !== undefined ? projected.outIndices : copyAndReflectIndices(mesh, srcVertexCount, false);
  const exclude = new Set<string>(['position', 'normal', 'tangentFrame', channel]);
  if (channel === 'uv') exclude.add('tangent');
  const preserved = copyPreservedAttributes(mesh, srcVertexCount, exclude);
  const attributes: VertexAttributeMap = {
    position: outPosition,
    ...(outNormal !== undefined ? { normal: outNormal } : {}),
  };
  const assignRes = assignPreservedAttributes(
    attributes,
    preserved.entries,
    split,
    srcVertexCount,
    op,
  );
  if (!assignRes.ok) return assignRes;
  attributes[channel] = projected.outUv;
  if (channel === 'uv' && outNormal !== undefined) {
    const tanRes = computeTangentVec4(outPosition, outNormal, projected.outUv, outIndices);
    attributes.tangent = tanRes.ok
      ? tanRes.value
      : computeFallbackTangents(outNormal, outVertexCount);
  }
  const submeshes = mesh.submeshes ?? [];
  const finalSubmeshes: Submesh[] =
    submeshes.length > 0
      ? submeshes.map((sm) => ({ ...sm, vertexCount: outVertexCount }))
      : [
          {
            indexOffset: 0,
            indexCount: idxCount,
            vertexCount: outVertexCount,
            topology: 'triangle-list',
            materialSlot: 0,
          },
        ];
  const baseMesh: MeshAsset = {
    kind: 'mesh',
    vertices: mesh.vertices,
    ...(outIndices !== undefined ? { indices: outIndices } : {}),
    attributes,
    submeshes: finalSubmeshes,
    materialSlots: mesh.materialSlots.map((slot) => ({ ...slot })),
    aabb,
  };
  return packMeshAttributesForStorage(baseMesh, attributes, outVertexCount, mesh.attributeStorage);
}

/**
 * Project metric box UVs onto any triangle `MeshAsset` using a strictly right-handed
 * outward face basis (`dP/du x dP/dv = +faceNormal`), splitting shared vertices only
 * along 45-degree cube-face seams. Preserves all extra channels (`uv1`/`uv2+`, colors,
 * skin weights, custom attributes) and storage mode (`'interleaved' | 'static-streams' | undefined`),
 * and cleanly recomputes orthogonal `vec4` tangents when `'uv'` changes. Never mutates `mesh`.
 */
export function projectBoxUvs(
  mesh: MeshAsset,
  options: ProjectBoxUvsOptions = {},
): Result<MeshAsset, AssetError> {
  const op = 'projectBoxUvs';
  const valid = validateProjectBoxOptions(options);
  if (!valid.ok) return valid;
  const opts = valid.value;
  const posRes = readFiniteBoxPositions(mesh, op);
  if (!posRes.ok) return posRes;
  const srcPosition = posRes.value;
  const idxRes = buildTriangleIndexBuffer(mesh, srcPosition.length / 3, op);
  if (!idxRes.ok) return idxRes;
  const aabb = computeAabb(srcPosition);
  const table = PROJECT_BOX_FACE_BASIS[resolveProjectBoxAlign(opts.alignAxis, aabb)];
  const srcNormal = copyMeshAttribute(mesh, 'normal');
  const projected = projectSplitTrianglesByFace(
    srcPosition,
    srcNormal,
    idxRes.value.triIdx,
    table,
    aabb,
    opts.origin,
    opts.uvPerMeterU,
    opts.uvPerMeterV,
    opts.offsetU,
    opts.offsetV,
  );
  return finalizeBoxProjectedMesh(
    mesh,
    srcPosition,
    srcNormal,
    projected,
    idxRes.value.indexCount,
    aabb,
    opts.channel,
    op,
  );
}
