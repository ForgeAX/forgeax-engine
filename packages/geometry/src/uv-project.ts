// @forgeax/engine-geometry - Pure-TS metric box UV projection utility.
//
// Projects physical-scale (meter-based) UVs onto any triangle MeshAsset using
// per-triangle dominant face axes, splitting shared vertices only along 45-degree
// projection seams so beveled/rounded/extruded meshes never smear UVs across edges.

import { box3 } from '@forgeax/engine-math';
import {
  type AssetError,
  err,
  type MeshAsset,
  ok,
  type Result,
  type Submesh,
  type VertexAttributeMap,
} from '@forgeax/engine-types';
import { geometryError } from './contour';
import { copyMeshAttribute, copyMeshAttributeStorage } from './mesh-storage';
import { computeTangentVec4, writeNormalPlaneTangent } from './tangent';
import { packInterleavedVertexAttributes } from './vertex-attribute-layout';

/** Axis alignment mode for `projectBoxUvs`. */
export type BoxUvAlignAxis = 'none' | 'longest' | 'x' | 'y' | 'z';

/** Coordinate origin mode for `projectBoxUvs`. */
export type BoxUvOrigin = 'origin' | 'aabb-min';

/** Options for `projectBoxUvs`. */
export interface ProjectBoxUvsOptions {
  /**
   * UV repeats per unit length (meters). A scalar `s` applies `[s, s]`;
   * a tuple `[uScale, vScale]` scales U and V independently. Default: `1`.
   */
  readonly scale?: number | readonly [number, number];
  /** Optional `[uOffset, vOffset]` added after scaling. Default: `[0, 0]`. */
  readonly offset?: readonly [number, number];
  /**
   * Align the projected V axis to a preferred local axis on all faces parallel
   * to that axis (e.g. wood grain or planks along a beam's length):
   * - `'none'` (default): standard upright box projection (V along Y on vertical faces).
   * - `'longest'`: aligns V to the mesh's longest local AABB axis (`X`, `Y`, or `Z`).
   * - `'x' | 'y' | 'z'`: explicitly aligns V to that local axis.
   */
  readonly alignAxis?: BoxUvAlignAxis;
  /**
   * Anchor origin for projected coordinates:
   * - `'origin'` (default): project from local `(0, 0, 0)` so adjacent aligned meshes tile seamlessly.
   * - `'aabb-min'`: shift coordinates relative to the local AABB minimum so UVs start at `(0, 0)`.
   */
  readonly origin?: BoxUvOrigin;
}

type ResolvedAlignAxis = 'x' | 'y' | 'z';

// Cube face indices: 0=+X, 1=-X, 2=+Y, 3=-Y, 4=+Z, 5=-Z.
// Each table entry gives [uAxis, uSign, vAxis, vSign] with right-handed
// outward basis (dP/du x dP/dv = +faceNormal) so tangent-space normal maps
// stay consistently oriented across every face and alignment mode.
type FaceBasis = readonly [0 | 1 | 2, 1 | -1, 0 | 1 | 2, 1 | -1];

const FACE_BASIS_BY_ALIGN: Readonly<Record<ResolvedAlignAxis, readonly FaceBasis[]>> = {
  // V = +Y on all 4 vertical faces; top/bottom map (X, -Z) / (X, +Z).
  y: [
    [2, -1, 1, 1], // +X: u=-z, v=+y
    [2, 1, 1, 1], // -X: u=+z, v=+y
    [0, 1, 2, -1], // +Y: u=+x, v=-z
    [0, 1, 2, 1], // -Y: u=+x, v=+z
    [0, 1, 1, 1], // +Z: u=+x, v=+y
    [0, -1, 1, 1], // -Z: u=-x, v=+y
  ],
  // V = +X on all 4 faces parallel to X (+Y, -Y, +Z, -Z); end caps (+/-X) map cross-section.
  x: [
    [2, -1, 1, 1], // +X cap: u=-z, v=+y
    [2, 1, 1, 1], // -X cap: u=+z, v=+y
    [2, 1, 0, 1], // +Y: u=+z, v=+x
    [2, -1, 0, 1], // -Y: u=-z, v=+x
    [1, -1, 0, 1], // +Z: u=-y, v=+x
    [1, 1, 0, 1], // -Z: u=+y, v=+x
  ],
  // V = +Z on all 4 faces parallel to Z (+X, -X, +Y, -Y); end caps (+/-Z) map cross-section.
  z: [
    [1, 1, 2, 1], // +X: u=+y, v=+z
    [1, -1, 2, 1], // -X: u=-y, v=+z
    [0, -1, 2, 1], // +Y: u=-x, v=+z
    [0, 1, 2, 1], // -Y: u=+x, v=+z
    [0, 1, 1, 1], // +Z cap: u=+x, v=+y
    [0, -1, 1, 1], // -Z cap: u=-x, v=+y
  ],
};

function dominantFace(nx: number, ny: number, nz: number): number {
  const ax = Math.abs(nx);
  const ay = Math.abs(ny);
  const az = Math.abs(nz);
  if (ax >= ay && ax >= az) return nx >= 0 ? 0 : 1;
  if (ay >= ax && ay >= az) return ny >= 0 ? 2 : 3;
  return nz >= 0 ? 4 : 5;
}

function resolveScale(
  scale: ProjectBoxUvsOptions['scale'],
): Result<readonly [number, number], AssetError> {
  if (scale === undefined) return ok([1, 1]);
  if (typeof scale === 'number') {
    if (!Number.isFinite(scale) || scale <= 0) {
      return err(
        geometryError('scale', 'scale must be a positive finite number', {
          operation: 'projectBoxUvs',
        }),
      );
    }
    return ok([scale, scale]);
  }
  const [su, sv] = scale;
  if (!Number.isFinite(su) || !Number.isFinite(sv) || su <= 0 || sv <= 0) {
    return err(
      geometryError('scale', 'scale tuple [uScale, vScale] must contain positive finite numbers', {
        operation: 'projectBoxUvs',
      }),
    );
  }
  return ok([su, sv]);
}

function resolveOffset(
  offset: ProjectBoxUvsOptions['offset'],
): Result<readonly [number, number], AssetError> {
  if (offset === undefined) return ok([0, 0]);
  const [ou, ov] = offset;
  if (!Number.isFinite(ou) || !Number.isFinite(ov)) {
    return err(
      geometryError('offset', 'offset tuple [uOffset, vOffset] must contain finite numbers', {
        operation: 'projectBoxUvs',
      }),
    );
  }
  return ok([ou, ov]);
}

function computeFallbackTangents(normal: Float32Array, vertexCount: number): Float32Array {
  const tangent = new Float32Array(vertexCount * 4);
  for (let i = 0; i < vertexCount; i++) {
    writeNormalPlaneTangent(
      tangent,
      i * 4,
      normal[i * 3] as number,
      normal[i * 3 + 1] as number,
      normal[i * 3 + 2] as number,
    );
  }
  return tangent;
}

interface ValidatedBoxUvOptions {
  readonly scaleU: number;
  readonly scaleV: number;
  readonly offsetU: number;
  readonly offsetV: number;
  readonly alignMode: BoxUvAlignAxis;
  readonly originMode: BoxUvOrigin;
}

function validateBoxUvOptions(
  options: ProjectBoxUvsOptions,
): Result<ValidatedBoxUvOptions, AssetError> {
  const scaleRes = resolveScale(options.scale);
  if (!scaleRes.ok) return scaleRes;
  const offsetRes = resolveOffset(options.offset);
  if (!offsetRes.ok) return offsetRes;

  const alignMode = options.alignAxis ?? 'none';
  if (
    alignMode !== 'none' &&
    alignMode !== 'longest' &&
    alignMode !== 'x' &&
    alignMode !== 'y' &&
    alignMode !== 'z'
  ) {
    return err(
      geometryError('alignAxis', "must be 'none', 'longest', 'x', 'y', or 'z'", {
        operation: 'projectBoxUvs',
      }),
    );
  }
  const originMode = options.origin ?? 'origin';
  if (originMode !== 'origin' && originMode !== 'aabb-min') {
    return err(
      geometryError('origin', "must be 'origin' or 'aabb-min'", {
        operation: 'projectBoxUvs',
      }),
    );
  }
  return ok({
    scaleU: scaleRes.value[0],
    scaleV: scaleRes.value[1],
    offsetU: offsetRes.value[0],
    offsetV: offsetRes.value[1],
    alignMode,
    originMode,
  });
}

function resolveAlignAxis(alignMode: BoxUvAlignAxis, aabb: Float32Array): ResolvedAlignAxis {
  if (alignMode === 'none') return 'y';
  if (alignMode !== 'longest') return alignMode;
  const extentX = (aabb[3] as number) - (aabb[0] as number);
  const extentY = (aabb[4] as number) - (aabb[1] as number);
  const extentZ = (aabb[5] as number) - (aabb[2] as number);
  if (extentY >= extentX && extentY >= extentZ) return 'y';
  return extentX >= extentZ ? 'x' : 'z';
}

function resolveTriangleSubmeshes(
  mesh: MeshAsset,
  srcVertexCount: number,
  totalIndexCount: number,
): Result<readonly Submesh[], AssetError> {
  const submeshes: readonly Submesh[] =
    mesh.submeshes.length > 0
      ? mesh.submeshes
      : [
          {
            indexOffset: 0,
            indexCount: totalIndexCount,
            vertexCount: srcVertexCount,
            topology: 'triangle-list',
            materialSlot: 0,
          },
        ];
  for (const sm of submeshes) {
    if ((sm.topology ?? 'triangle-list') !== 'triangle-list') {
      return err(
        geometryError(
          'mesh',
          `projectBoxUvs only supports triangle-list topology, got '${sm.topology}'`,
          { operation: 'projectBoxUvs' },
        ),
      );
    }
    if (
      sm.indexCount % 3 !== 0 ||
      sm.indexOffset < 0 ||
      sm.indexOffset + sm.indexCount > totalIndexCount
    ) {
      return err(
        geometryError('mesh', 'invalid triangle-list submesh index range', {
          operation: 'projectBoxUvs',
        }),
      );
    }
  }
  return ok(submeshes);
}

function computeTriangleFaceNormal(
  srcPosition: Float32Array,
  srcNormal: Float32Array | undefined,
  i0: number,
  i1: number,
  i2: number,
): readonly [number, number, number] {
  const x0 = srcPosition[i0 * 3] as number;
  const y0 = srcPosition[i0 * 3 + 1] as number;
  const z0 = srcPosition[i0 * 3 + 2] as number;
  const e1x = (srcPosition[i1 * 3] as number) - x0;
  const e1y = (srcPosition[i1 * 3 + 1] as number) - y0;
  const e1z = (srcPosition[i1 * 3 + 2] as number) - z0;
  const e2x = (srcPosition[i2 * 3] as number) - x0;
  const e2y = (srcPosition[i2 * 3 + 1] as number) - y0;
  const e2z = (srcPosition[i2 * 3 + 2] as number) - z0;

  let fnx = e1y * e2z - e1z * e2y;
  let fny = e1z * e2x - e1x * e2z;
  let fnz = e1x * e2y - e1y * e2x;
  let fLen = Math.hypot(fnx, fny, fnz);

  if (fLen < 1e-12 && srcNormal !== undefined) {
    fnx =
      (srcNormal[i0 * 3] as number) + (srcNormal[i1 * 3] as number) + (srcNormal[i2 * 3] as number);
    fny =
      (srcNormal[i0 * 3 + 1] as number) +
      (srcNormal[i1 * 3 + 1] as number) +
      (srcNormal[i2 * 3 + 1] as number);
    fnz =
      (srcNormal[i0 * 3 + 2] as number) +
      (srcNormal[i1 * 3 + 2] as number) +
      (srcNormal[i2 * 3 + 2] as number);
    fLen = Math.hypot(fnx, fny, fnz);
  }
  if (fLen > 1e-12) return [fnx / fLen, fny / fLen, fnz / fLen];
  return [0, 1, 0];
}

interface FaceSplitTopology {
  readonly outIndices: Uint32Array;
  readonly emittedOrig: readonly number[];
  readonly emittedFace: readonly number[];
  readonly emittedFallbackNormal: readonly number[] | undefined;
}

function splitVerticesByDominantFace(
  submeshes: readonly Submesh[],
  srcIndices: Uint16Array | Uint32Array | undefined,
  srcPosition: Float32Array,
  srcNormal: Float32Array | undefined,
  totalIndexCount: number,
): FaceSplitTopology {
  const outIndices = new Uint32Array(totalIndexCount);
  const vertMap = new Map<number, number>();
  const emittedOrig: number[] = [];
  const emittedFace: number[] = [];
  const emittedFallbackNormal: number[] | undefined = srcNormal === undefined ? [] : undefined;

  const emitVertex = (
    orig: number,
    face: number,
    fnx: number,
    fny: number,
    fnz: number,
  ): number => {
    const key = orig * 6 + face;
    const existing = vertMap.get(key);
    if (existing !== undefined) return existing;
    const nextIdx = emittedOrig.length;
    vertMap.set(key, nextIdx);
    emittedOrig.push(orig);
    emittedFace.push(face);
    if (emittedFallbackNormal !== undefined) emittedFallbackNormal.push(fnx, fny, fnz);
    return nextIdx;
  };

  for (const sm of submeshes) {
    const end = sm.indexOffset + sm.indexCount;
    for (let t = sm.indexOffset; t + 2 < end; t += 3) {
      const i0 = srcIndices !== undefined ? (srcIndices[t] as number) : t;
      const i1 = srcIndices !== undefined ? (srcIndices[t + 1] as number) : t + 1;
      const i2 = srcIndices !== undefined ? (srcIndices[t + 2] as number) : t + 2;
      const [fnx, fny, fnz] = computeTriangleFaceNormal(srcPosition, srcNormal, i0, i1, i2);
      const face = dominantFace(fnx, fny, fnz);
      outIndices[t] = emitVertex(i0, face, fnx, fny, fnz);
      outIndices[t + 1] = emitVertex(i1, face, fnx, fny, fnz);
      outIndices[t + 2] = emitVertex(i2, face, fnx, fny, fnz);
    }
  }
  return { outIndices, emittedOrig, emittedFace, emittedFallbackNormal };
}

function copyRemappedComponents<T extends Float32Array | Uint16Array | Uint8Array>(
  src: T,
  dst: T,
  emittedOrig: readonly number[],
  stride: number,
): T {
  for (let nv = 0; nv < emittedOrig.length; nv++) {
    const srcOff = (emittedOrig[nv] as number) * stride;
    const dstOff = nv * stride;
    for (let c = 0; c < stride; c++) {
      dst[dstOff + c] = src[srcOff + c] as number;
    }
  }
  return dst;
}

function remapSkinWeight(
  src: Float32Array | Uint16Array | Uint8Array | undefined,
  emittedOrig: readonly number[],
): Float32Array | Uint16Array | Uint8Array | undefined {
  const n = emittedOrig.length * 4;
  if (src instanceof Float32Array) {
    return copyRemappedComponents(src, new Float32Array(n), emittedOrig, 4);
  }
  if (src instanceof Uint16Array) {
    return copyRemappedComponents(src, new Uint16Array(n), emittedOrig, 4);
  }
  if (src instanceof Uint8Array) {
    return copyRemappedComponents(src, new Uint8Array(n), emittedOrig, 4);
  }
  return undefined;
}

function projectBaseAttributes(
  srcPosition: Float32Array,
  srcNormal: Float32Array | undefined,
  split: FaceSplitTopology,
  basisTable: readonly FaceBasis[],
  origin: readonly [number, number, number],
  validated: ValidatedBoxUvOptions,
): {
  readonly outPosition: Float32Array;
  readonly outNormal: Float32Array;
  readonly outUv: Float32Array;
} {
  const outVertexCount = split.emittedOrig.length;
  const outPosition = new Float32Array(outVertexCount * 3);
  const outNormal = new Float32Array(outVertexCount * 3);
  const outUv = new Float32Array(outVertexCount * 2);
  const rel = [0, 0, 0];
  for (let nv = 0; nv < outVertexCount; nv++) {
    const ov = split.emittedOrig[nv] as number;
    const face = split.emittedFace[nv] as number;
    const px = srcPosition[ov * 3] as number;
    const py = srcPosition[ov * 3 + 1] as number;
    const pz = srcPosition[ov * 3 + 2] as number;
    outPosition[nv * 3] = px;
    outPosition[nv * 3 + 1] = py;
    outPosition[nv * 3 + 2] = pz;

    if (srcNormal !== undefined) {
      outNormal[nv * 3] = srcNormal[ov * 3] as number;
      outNormal[nv * 3 + 1] = srcNormal[ov * 3 + 1] as number;
      outNormal[nv * 3 + 2] = srcNormal[ov * 3 + 2] as number;
    } else if (split.emittedFallbackNormal !== undefined) {
      outNormal[nv * 3] = split.emittedFallbackNormal[nv * 3] as number;
      outNormal[nv * 3 + 1] = split.emittedFallbackNormal[nv * 3 + 1] as number;
      outNormal[nv * 3 + 2] = split.emittedFallbackNormal[nv * 3 + 2] as number;
    }

    rel[0] = px - origin[0];
    rel[1] = py - origin[1];
    rel[2] = pz - origin[2];
    const [uAxis, uSign, vAxis, vSign] = basisTable[face] as FaceBasis;
    outUv[nv * 2] = (rel[uAxis] as number) * uSign * validated.scaleU + validated.offsetU;
    outUv[nv * 2 + 1] = (rel[vAxis] as number) * vSign * validated.scaleV + validated.offsetV;
  }
  return { outPosition, outNormal, outUv };
}

function remapOptionalMeshAttributes(
  mesh: MeshAsset,
  emittedOrig: readonly number[],
): Partial<VertexAttributeMap> {
  const outVertexCount = emittedOrig.length;
  const srcColor = copyMeshAttribute(mesh, 'color');
  const srcUv1 = copyMeshAttribute(mesh, 'uv1');
  const srcSkinIndex = copyMeshAttributeStorage(mesh, 'skinIndex');
  const srcSkinWeight = copyMeshAttributeStorage(mesh, 'skinWeight');

  const outColor =
    srcColor !== undefined
      ? copyRemappedComponents(srcColor, new Float32Array(outVertexCount * 4), emittedOrig, 4)
      : undefined;
  const outUv1 =
    srcUv1 !== undefined
      ? copyRemappedComponents(srcUv1, new Float32Array(outVertexCount * 2), emittedOrig, 2)
      : undefined;
  const outSkinIndex =
    srcSkinIndex instanceof Uint16Array
      ? copyRemappedComponents(srcSkinIndex, new Uint16Array(outVertexCount * 4), emittedOrig, 4)
      : undefined;
  const skinWeightTyped =
    srcSkinWeight instanceof Float32Array ||
    srcSkinWeight instanceof Uint16Array ||
    srcSkinWeight instanceof Uint8Array
      ? srcSkinWeight
      : undefined;
  const outSkinWeight = remapSkinWeight(skinWeightTyped, emittedOrig);

  return {
    ...(outColor !== undefined ? { color: outColor } : {}),
    ...(outUv1 !== undefined ? { uv1: outUv1 } : {}),
    ...(outSkinIndex !== undefined ? { skinIndex: outSkinIndex } : {}),
    ...(outSkinWeight !== undefined ? { skinWeight: outSkinWeight } : {}),
  };
}

/**
 * Project uniform physical-scale (meter-based) box UVs onto any triangle `MeshAsset`
 * and recompute canonical `vec4` tangents.
 *
 * Uses per-triangle dominant face projection and splits shared vertices only along
 * 45-degree face-axis transitions so rounded boxes, beveled extrusions, cylinders,
 * and merged meshes maintain uniform texel density without bevel UV smearing.
 * Never mutates `mesh`.
 */
export function projectBoxUvs(
  mesh: MeshAsset,
  options: ProjectBoxUvsOptions = {},
): Result<MeshAsset, AssetError> {
  const optRes = validateBoxUvOptions(options);
  if (!optRes.ok) return optRes;
  const validated = optRes.value;

  const srcPosition = copyMeshAttribute(mesh, 'position');
  if (srcPosition === undefined || srcPosition.length < 9 || srcPosition.length % 3 !== 0) {
    return err(
      geometryError('mesh', 'mesh must contain finite 3-component positions', {
        operation: 'projectBoxUvs',
      }),
    );
  }
  const srcVertexCount = srcPosition.length / 3;
  const totalIndexCount = mesh.indices !== undefined ? mesh.indices.length : srcVertexCount;
  const submeshRes = resolveTriangleSubmeshes(mesh, srcVertexCount, totalIndexCount);
  if (!submeshRes.ok) return submeshRes;
  const submeshes = submeshRes.value;

  const srcNormal = copyMeshAttribute(mesh, 'normal');
  const aabb = box3.fromPositions(box3.create(), srcPosition);
  const basisTable = FACE_BASIS_BY_ALIGN[resolveAlignAxis(validated.alignMode, aabb)];
  const origin: readonly [number, number, number] =
    validated.originMode === 'aabb-min'
      ? [aabb[0] as number, aabb[1] as number, aabb[2] as number]
      : [0, 0, 0];

  const split = splitVerticesByDominantFace(
    submeshes,
    mesh.indices,
    srcPosition,
    srcNormal,
    totalIndexCount,
  );
  const outVertexCount = split.emittedOrig.length;
  const { outPosition, outNormal, outUv } = projectBaseAttributes(
    srcPosition,
    srcNormal,
    split,
    basisTable,
    origin,
    validated,
  );

  const finalIndices: Uint16Array | Uint32Array =
    outVertexCount <= 0xffff ? new Uint16Array(split.outIndices) : split.outIndices;
  const tanRes = computeTangentVec4(outPosition, outNormal, outUv, finalIndices);
  const outTangent = tanRes.ok ? tanRes.value : computeFallbackTangents(outNormal, outVertexCount);

  const attributes: VertexAttributeMap = {
    position: outPosition,
    normal: outNormal,
    uv: outUv,
    tangent: outTangent,
    ...remapOptionalMeshAttributes(mesh, split.emittedOrig),
  };

  const packed = packInterleavedVertexAttributes(attributes, outVertexCount);
  if (!packed.ok) return packed;

  return ok({
    kind: 'mesh',
    vertices: packed.value.vertices,
    indices: finalIndices,
    attributes,
    submeshes: submeshes.map((sm) => ({ ...sm, vertexCount: outVertexCount })),
    materialSlots: mesh.materialSlots.map((slot) => ({ ...slot })),
    aabb,
  });
}
