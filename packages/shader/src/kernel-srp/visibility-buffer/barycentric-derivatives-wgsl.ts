// Analytic perspective barycentrics, screen-space UV/position/normal derivatives,
// homogeneous near-plane clipping handling, and vertex/index buffer surface reconstruction WGSL.

import { TANGENT_FRAME32_WGSL } from '../../embedded-wgsl.js';
import {
  VERTEX_LAYOUT_ID_LEGACY_STATIC_48,
  VERTEX_LAYOUT_ID_STATIC_PACKED_24,
  VERTEX_LAYOUT_ID_STATIC_PACKED_COLOR_40,
} from '../kernel-primitives.js';

export const VISIBILITY_DRAW_ROW_WORDS = 4;
export const VISIBILITY_DRAW_ROW_BYTES = 16;

export const VISIBILITY_MESH_SLICE_WORDS = 8;
export const VISIBILITY_MESH_SLICE_BYTES = 32;

export const VISIBILITY_SHADE_UNIFORM_BYTES = 32;
export const VISIBILITY_BIN_META_BYTES = 16;
export const VISIBILITY_INDIRECT_ARGS_STRIDE_BYTES = 16;

export const VISIBILITY_INDEX_KIND_NONE = 0;
export const VISIBILITY_INDEX_KIND_UINT16 = 1;
export const VISIBILITY_INDEX_KIND_UINT32 = 2;
export type VisibilityIndexKind =
  | typeof VISIBILITY_INDEX_KIND_NONE
  | typeof VISIBILITY_INDEX_KIND_UINT16
  | typeof VISIBILITY_INDEX_KIND_UINT32;

/** Optional bit flags packed above the 8-bit canonical vertex layout ID in `MeshSlice.layoutId`. */
export const VISIBILITY_LAYOUT_BASE_MASK = 0x00ff;
export const VISIBILITY_LAYOUT_FLAG_SEPARATE_COLOR_STREAM = 0x0100;
export const VISIBILITY_LAYOUT_FLAG_LEGACY_SPLIT_STREAMS = 0x0200;
export const VISIBILITY_LAYOUT_EXTRA_UV_MASK_SHIFT = 16;

export interface VisibilityDrawRow {
  readonly bin: number;
  readonly meshSlice: number;
  readonly instanceRow: number;
  readonly materialRow: number;
}

export interface VisibilityMeshSlice {
  readonly vertexByteBase: number;
  readonly vertexStride: number;
  readonly vertexCount: number;
  readonly indexByteBase: number;
  readonly indexCount: number;
  readonly indexKind: VisibilityIndexKind;
  readonly baseVertex: number;
  readonly layoutId: number;
}

export interface VisibilityMeshLayoutPackOptions {
  readonly baseLayoutId: number;
  readonly hasSeparateColorStream?: boolean | undefined;
  readonly legacySplitStreams?: boolean | undefined;
  /** 7-bit mask (`bit 0 = uv1` .. `bit 6 = uv7`) describing extra UV channels appended after base streams. */
  readonly extraUvChannelMask?: number | undefined;
}

export interface VisibilityShadeUniformInput {
  readonly binIndex: number;
  readonly workWidth: number;
  readonly viewportOriginX?: number | undefined;
  readonly viewportOriginY?: number | undefined;
  readonly viewportWidth: number;
  readonly viewportHeight: number;
  readonly frontFace?: 'ccw' | 'cw' | undefined;
  readonly flags?: number | undefined;
}

export interface CpuPerspectiveBarycentricsResult {
  readonly valid: boolean;
  readonly isFrontCcw: boolean;
  readonly barycentrics: readonly [number, number, number];
  readonly dbDx: readonly [number, number, number];
  readonly dbDy: readonly [number, number, number];
  readonly clipW: number;
}

export interface VisibilitySurfaceReconstructionWgslOptions {
  readonly includeIndexBuffer?: boolean | undefined;
  readonly includeTier1UvHelpers?: boolean | undefined;
  readonly includeTriplanarHelpers?: boolean | undefined;
}

export function packVisibilityMeshLayoutId(options: VisibilityMeshLayoutPackOptions): number {
  let id = options.baseLayoutId & VISIBILITY_LAYOUT_BASE_MASK;
  if (options.hasSeparateColorStream === true) {
    id |= VISIBILITY_LAYOUT_FLAG_SEPARATE_COLOR_STREAM;
  }
  if (options.legacySplitStreams === true) {
    id |= VISIBILITY_LAYOUT_FLAG_LEGACY_SPLIT_STREAMS;
  }
  const uvMask = (options.extraUvChannelMask ?? 0) & 0x7f;
  return (id | (uvMask << VISIBILITY_LAYOUT_EXTRA_UV_MASK_SHIFT)) >>> 0;
}

export function packVisibilityDrawRow(
  out: Uint32Array,
  wordOffset: number,
  row: VisibilityDrawRow,
): void {
  out[wordOffset] = row.bin >>> 0;
  out[wordOffset + 1] = row.meshSlice >>> 0;
  out[wordOffset + 2] = row.instanceRow >>> 0;
  out[wordOffset + 3] = row.materialRow >>> 0;
}

export function packVisibilityDrawRows(rows: readonly VisibilityDrawRow[]): Uint32Array {
  const out = new Uint32Array(rows.length * VISIBILITY_DRAW_ROW_WORDS);
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (row !== undefined) {
      packVisibilityDrawRow(out, i * VISIBILITY_DRAW_ROW_WORDS, row);
    }
  }
  return out;
}

export function packVisibilityMeshSlice(
  out: ArrayBufferView,
  byteOffset: number,
  slice: VisibilityMeshSlice,
): void {
  const view = new DataView(out.buffer, out.byteOffset + byteOffset, VISIBILITY_MESH_SLICE_BYTES);
  view.setUint32(0, slice.vertexByteBase >>> 0, true);
  view.setUint32(4, slice.vertexStride >>> 0, true);
  view.setUint32(8, slice.vertexCount >>> 0, true);
  view.setUint32(12, slice.indexByteBase >>> 0, true);
  view.setUint32(16, slice.indexCount >>> 0, true);
  view.setUint32(20, slice.indexKind >>> 0, true);
  view.setInt32(24, slice.baseVertex | 0, true);
  view.setUint32(28, slice.layoutId >>> 0, true);
}

export function packVisibilityMeshSlices(slices: readonly VisibilityMeshSlice[]): Uint8Array {
  const out = new Uint8Array(slices.length * VISIBILITY_MESH_SLICE_BYTES);
  for (let i = 0; i < slices.length; i++) {
    const slice = slices[i];
    if (slice !== undefined) {
      packVisibilityMeshSlice(out, i * VISIBILITY_MESH_SLICE_BYTES, slice);
    }
  }
  return out;
}

export function packVisibilityShadeUniform(input: VisibilityShadeUniformInput): Uint8Array {
  const buf = new ArrayBuffer(VISIBILITY_SHADE_UNIFORM_BYTES);
  const u32 = new Uint32Array(buf, 0, 4);
  const f32 = new Float32Array(buf, 16, 4);
  u32[0] = input.binIndex >>> 0;
  u32[1] = input.frontFace === 'cw' ? 1 : 0;
  u32[2] = Math.max(1, input.workWidth >>> 0);
  u32[3] = (input.flags ?? 0) >>> 0;
  f32[0] = input.viewportOriginX ?? 0;
  f32[1] = input.viewportOriginY ?? 0;
  f32[2] = Math.max(1, input.viewportWidth);
  f32[3] = Math.max(1, input.viewportHeight);
  return new Uint8Array(buf);
}

/**
 * Unpacks a single u16 index from an aligned u32 word slice without crossing slice bounds.
 */
export function unpackVisibilityU16IndexFromWords(
  indexWords: Uint32Array,
  indexByteBase: number,
  corner: number,
  indexCount: number,
): number | undefined {
  if (corner < 0 || corner >= indexCount) return undefined;
  if ((indexByteBase & 1) !== 0 || indexByteBase < 0) return undefined;
  const byteOffset = indexByteBase + corner * 2;
  const wordIndex = byteOffset >>> 2;
  if (wordIndex >= indexWords.length) return undefined;
  const word = indexWords[wordIndex] ?? 0;
  return (byteOffset & 2) !== 0 ? (word >>> 16) & 0xffff : word & 0xffff;
}

function resolveIndexedCornerCpu(
  slice: VisibilityMeshSlice,
  corner: number,
  indexWords: Uint32Array | undefined,
): number | undefined {
  if (indexWords === undefined || corner < 0 || corner >= slice.indexCount) return undefined;
  let rawIndex: number | undefined;
  if (slice.indexKind === VISIBILITY_INDEX_KIND_UINT16) {
    rawIndex = unpackVisibilityU16IndexFromWords(
      indexWords,
      slice.indexByteBase,
      corner,
      slice.indexCount,
    );
  } else if (slice.indexKind === VISIBILITY_INDEX_KIND_UINT32) {
    if ((slice.indexByteBase & 3) !== 0 || slice.indexByteBase < 0) return undefined;
    const wordIdx = (slice.indexByteBase >>> 2) + corner;
    if (wordIdx >= indexWords.length) return undefined;
    rawIndex = indexWords[wordIdx];
  }
  if (rawIndex === undefined || rawIndex > 0x7fff_ffff) return undefined;
  const resolved = rawIndex + (slice.baseVertex | 0);
  if (resolved < 0 || resolved >= slice.vertexCount) return undefined;
  return resolved;
}

/**
 * Resolves and bounds-checks the three vertex indices of `triangleInDraw` on the CPU.
 */
export function resolveVisibilityTriangleIndices(
  slice: VisibilityMeshSlice,
  triangleInDraw: number,
  indexWords?: Uint32Array,
): readonly [number, number, number] | undefined {
  if (!Number.isInteger(triangleInDraw) || triangleInDraw < 0 || slice.vertexCount <= 0) {
    return undefined;
  }
  if ((slice.vertexByteBase & 3) !== 0 || slice.vertexByteBase < 0) return undefined;
  const c0 = triangleInDraw * 3;
  if (slice.indexKind === VISIBILITY_INDEX_KIND_NONE) {
    return c0 + 2 < slice.vertexCount ? [c0, c0 + 1, c0 + 2] : undefined;
  }
  const v0 = resolveIndexedCornerCpu(slice, c0, indexWords);
  const v1 = resolveIndexedCornerCpu(slice, c0 + 1, indexWords);
  const v2 = resolveIndexedCornerCpu(slice, c0 + 2, indexWords);
  if (v0 === undefined || v1 === undefined || v2 === undefined) return undefined;
  return [v0, v1, v2];
}

function invalidCpuBarycentrics(): CpuPerspectiveBarycentricsResult {
  return {
    valid: false,
    isFrontCcw: false,
    barycentrics: [0, 0, 0],
    dbDx: [0, 0, 0],
    dbDy: [0, 0, 0],
    clipW: 0,
  };
}

/**
 * CPU reference mirror of WGSL `evaluatePerspectiveBarycentrics` using homogeneous 2D clip-space
 * edge functions and the quotient rule so near-plane straddling triangles (`w <= 0`) stay exact.
 */
export function evaluatePerspectiveBarycentricsCpu(
  pixelCenter: readonly [number, number],
  viewportRect: readonly [number, number, number, number],
  clip0: readonly [number, number, number, number],
  clip1: readonly [number, number, number, number],
  clip2: readonly [number, number, number, number],
): CpuPerspectiveBarycentricsResult {
  const vpW = Math.max(1, viewportRect[2]);
  const vpH = Math.max(1, viewportRect[3]);
  const ndcX = ((pixelCenter[0] - viewportRect[0]) / vpW) * 2 - 1;
  const ndcY = 1 - ((pixelCenter[1] - viewportRect[1]) / vpH) * 2;
  const dNdcDx = 2 / vpW;
  const dNdcDy = -2 / vpH;

  const maxCoord = Math.max(
    Math.abs(clip0[0]),
    Math.abs(clip0[1]),
    Math.abs(clip0[3]),
    Math.abs(clip1[0]),
    Math.abs(clip1[1]),
    Math.abs(clip1[3]),
    Math.abs(clip2[0]),
    Math.abs(clip2[1]),
    Math.abs(clip2[3]),
  );
  if (!(maxCoord > 1e-20)) return invalidCpuBarycentrics();
  const s = 1 / maxCoord;
  const c0x = clip0[0] * s;
  const c0y = clip0[1] * s;
  const c0w = clip0[3] * s;
  const c1x = clip1[0] * s;
  const c1y = clip1[1] * s;
  const c1w = clip1[3] * s;
  const c2x = clip2[0] * s;
  const c2y = clip2[1] * s;
  const c2w = clip2[3] * s;

  const u0x = c0x - ndcX * c0w;
  const u0y = c0y - ndcY * c0w;
  const u1x = c1x - ndcX * c1w;
  const u1y = c1y - ndcY * c1w;
  const u2x = c2x - ndcX * c2w;
  const u2y = c2y - ndcY * c2w;

  const g0 = u1x * u2y - u1y * u2x;
  const g1 = u2x * u0y - u2y * u0x;
  const g2 = u0x * u1y - u0y * u1x;
  const sumG = g0 + g1 + g2;
  if (!(Math.abs(sumG) > 1e-18)) return invalidCpuBarycentrics();

  const invSum = 1 / sumG;
  const b0 = g0 * invSum;
  const b1 = g1 * invSum;
  const b2 = g2 * invSum;
  const clipW = b0 * clip0[3] + b1 * clip1[3] + b2 * clip2[3];
  if (!(clipW > 1e-12)) return invalidCpuBarycentrics();

  const dg0Dx = (c2w * u1y - c1w * u2y) * dNdcDx;
  const dg1Dx = (c0w * u2y - c2w * u0y) * dNdcDx;
  const dg2Dx = (c1w * u0y - c0w * u1y) * dNdcDx;
  const dSumDx = dg0Dx + dg1Dx + dg2Dx;

  const dg0Dy = (c1w * u2x - c2w * u1x) * dNdcDy;
  const dg1Dy = (c2w * u0x - c0w * u2x) * dNdcDy;
  const dg2Dy = (c0w * u1x - c1w * u0x) * dNdcDy;
  const dSumDy = dg0Dy + dg1Dy + dg2Dy;

  return {
    valid: true,
    isFrontCcw: sumG > 0,
    barycentrics: [b0, b1, b2],
    dbDx: [
      (dg0Dx - b0 * dSumDx) * invSum,
      (dg1Dx - b1 * dSumDx) * invSum,
      (dg2Dx - b2 * dSumDx) * invSum,
    ],
    dbDy: [
      (dg0Dy - b0 * dSumDy) * invSum,
      (dg1Dy - b1 * dSumDy) * invSum,
      (dg2Dy - b2 * dSumDy) * invSum,
    ],
    clipW,
  };
}

const WGSL_COMMON_STRUCTS_AND_BARYCENTRICS = /* wgsl */ `
struct VisibilityShadeUniform {
  binMeta: vec4<u32>,
  viewportRect: vec4<f32>,
};

struct VisibilityBinMeta {
  start: u32,
  count: u32,
  gx: u32,
  flags: u32,
};

struct DrawRow {
  bin: u32,
  meshSlice: u32,
  instanceRow: u32,
  materialRow: u32,
};

struct MeshSlice {
  vertexByteBase: u32,
  vertexStride: u32,
  vertexCount: u32,
  indexByteBase: u32,
  indexCount: u32,
  indexKind: u32,
  baseVertex: i32,
  layoutId: u32,
};

struct PerspectiveBarycentrics {
  valid: bool,
  isFrontCcw: bool,
  lambda: vec3<f32>,
  dLambdaDx: vec3<f32>,
  dLambdaDy: vec3<f32>,
  clipW: f32,
};

struct VisibilityVertex {
  valid: bool,
  clipPos: vec4<f32>,
  worldPos: vec3<f32>,
  localPos: vec3<f32>,
  worldNormal: vec3<f32>,
  worldTangent: vec4<f32>,
  colorRgba: vec4<f32>,
  uvs: array<vec2<f32>, 8>,
};

struct ReconstructedVsLike {
  pos: vec4<f32>,
  world_pos: vec3<f32>,
  world_n: vec3<f32>,
  world_t: vec4<f32>,
  v_color_rgba: vec4<f32>,
  local_pos: vec3<f32>,
  tint: vec4<f32>,
  obj_meta: vec4<u32>,
};

struct ReconstructedVisibilitySurface {
  valid: bool,
  is_front: bool,
  in_varyings: ReconstructedVsLike,
  uv_arr: array<vec2<f32>, 8>,
  duv_arr_dx: array<vec2<f32>, 8>,
  duv_arr_dy: array<vec2<f32>, 8>,
  dpos_dx: vec3<f32>,
  dpos_dy: vec3<f32>,
  dlocal_pos_dx: vec3<f32>,
  dlocal_pos_dy: vec3<f32>,
  analytic_geom_spread: f32,
};

fn evaluatePerspectiveBarycentrics(
  pixelCenter: vec2<f32>,
  viewportRect: vec4<f32>,
  clip0: vec4<f32>,
  clip1: vec4<f32>,
  clip2: vec4<f32>,
) -> PerspectiveBarycentrics {
  let vpSize = max(viewportRect.zw, vec2<f32>(1.0));
  let invVp = vec2<f32>(1.0) / vpSize;
  let ndc = vec2<f32>(
    (pixelCenter.x - viewportRect.x) * invVp.x * 2.0 - 1.0,
    1.0 - (pixelCenter.y - viewportRect.y) * invVp.y * 2.0,
  );
  let dNdcDx = 2.0 * invVp.x;
  let dNdcDy = -2.0 * invVp.y;

  let maxAbs0 = max(max(abs(clip0.x), abs(clip0.y)), abs(clip0.w));
  let maxAbs1 = max(max(abs(clip1.x), abs(clip1.y)), abs(clip1.w));
  let maxAbs2 = max(max(abs(clip2.x), abs(clip2.y)), abs(clip2.w));
  let maxCoord = max(max(maxAbs0, maxAbs1), maxAbs2);
  if (!(maxCoord > 1e-20)) {
    return PerspectiveBarycentrics(false, false, vec3<f32>(0.0), vec3<f32>(0.0), vec3<f32>(0.0), 0.0);
  }
  let normScale = 1.0 / maxCoord;
  let c0 = clip0 * normScale;
  let c1 = clip1 * normScale;
  let c2 = clip2 * normScale;

  let u0 = vec2<f32>(c0.x - ndc.x * c0.w, c0.y - ndc.y * c0.w);
  let u1 = vec2<f32>(c1.x - ndc.x * c1.w, c1.y - ndc.y * c1.w);
  let u2 = vec2<f32>(c2.x - ndc.x * c2.w, c2.y - ndc.y * c2.w);

  // Homogeneous 2D clip-space edge functions: g[k] = (w0 * w1 * w2) * (lambdaScreen[k] / w[k]).
  // Avoids dividing vertices by individual w[k], staying continuous and exact across w -> 0.
  let g = vec3<f32>(
    u1.x * u2.y - u1.y * u2.x,
    u2.x * u0.y - u2.y * u0.x,
    u0.x * u1.y - u0.y * u1.x,
  );
  let sumG = g.x + g.y + g.z;
  if (!(abs(sumG) > 1e-18)) {
    return PerspectiveBarycentrics(false, false, vec3<f32>(0.0), vec3<f32>(0.0), vec3<f32>(0.0), 0.0);
  }

  let invSum = 1.0 / sumG;
  let b = g * invSum;
  let clipW = b.x * clip0.w + b.y * clip1.w + b.z * clip2.w;
  if (!(clipW > 1e-12)) {
    return PerspectiveBarycentrics(false, false, vec3<f32>(0.0), vec3<f32>(0.0), vec3<f32>(0.0), 0.0);
  }

  let dgDx = vec3<f32>(
    c2.w * u1.y - c1.w * u2.y,
    c0.w * u2.y - c2.w * u0.y,
    c1.w * u0.y - c0.w * u1.y,
  ) * dNdcDx;
  let dgDy = vec3<f32>(
    c1.w * u2.x - c2.w * u1.x,
    c2.w * u0.x - c0.w * u2.x,
    c0.w * u1.x - c1.w * u0.x,
  ) * dNdcDy;
  let dSumDx = dgDx.x + dgDx.y + dgDx.z;
  let dSumDy = dgDy.x + dgDy.y + dgDy.z;

  // Quotient rule: (dg * S - g * dS) / (S * S) == (dg - b * dS) / S.
  let dbDx = (dgDx - b * dSumDx) * invSum;
  let dbDy = (dgDy - b * dSumDy) * invSum;
  return PerspectiveBarycentrics(true, sumG > 0.0, b, dbDx, dbDy, clipW);
}

fn evalAnalyticNormalizedSpread(rawVec: vec3<f32>, dVecDx: vec3<f32>, dVecDy: vec3<f32>) -> f32 {
  let len2 = dot(rawVec, rawVec);
  if (!(len2 > 1e-12)) {
    return 0.0;
  }
  let invLen = inverseSqrt(len2);
  let unitVec = rawVec * invLen;
  let dnDx = (dVecDx - unitVec * dot(unitVec, dVecDx)) * invLen;
  let dnDy = (dVecDy - unitVec * dot(unitVec, dVecDy)) * invLen;
  let spread = max(abs(dnDx), abs(dnDy));
  return max(max(spread.x, spread.y), spread.z);
}
`;

function buildIndexLoadWgsl(includeIndexBuffer: boolean): string {
  if (!includeIndexBuffer) {
    return /* wgsl */ `
fn loadVisibilityTriangleVertices(slice: MeshSlice, triangleInDraw: u32) -> vec4<u32> {
  if (slice.indexKind != ${VISIBILITY_INDEX_KIND_NONE}u || (slice.vertexByteBase & 3u) != 0u) {
    return vec4<u32>(0u, 0u, 0u, 0u);
  }
  if (triangleInDraw > 0x55555554u) {
    return vec4<u32>(0u, 0u, 0u, 0u);
  }
  let c0 = triangleInDraw * 3u;
  if (c0 + 2u >= slice.vertexCount) {
    return vec4<u32>(0u, 0u, 0u, 0u);
  }
  return vec4<u32>(c0, c0 + 1u, c0 + 2u, 1u);
}
`;
  }
  return /* wgsl */ `
fn loadVisibilityIndexedCorner(slice: MeshSlice, corner: u32) -> vec2<u32> {
  if (corner >= slice.indexCount) {
    return vec2<u32>(0u, 0u);
  }
  let totalIndexWords = arrayLength(&s_index_words);
  var rawIndex = 0u;
  if (slice.indexKind == ${VISIBILITY_INDEX_KIND_UINT16}u) {
    if ((slice.indexByteBase & 1u) != 0u) {
      return vec2<u32>(0u, 0u);
    }
    let byteOff = slice.indexByteBase + corner * 2u;
    let wordIdx = byteOff >> 2u;
    if (wordIdx >= totalIndexWords) {
      return vec2<u32>(0u, 0u);
    }
    let packedWord = s_index_words[wordIdx];
    rawIndex = select(packedWord & 0xffffu, (packedWord >> 16u) & 0xffffu, (byteOff & 2u) != 0u);
  } else if (slice.indexKind == ${VISIBILITY_INDEX_KIND_UINT32}u) {
    if ((slice.indexByteBase & 3u) != 0u) {
      return vec2<u32>(0u, 0u);
    }
    let wordIdx = (slice.indexByteBase >> 2u) + corner;
    if (wordIdx >= totalIndexWords) {
      return vec2<u32>(0u, 0u);
    }
    rawIndex = s_index_words[wordIdx];
    if (rawIndex > 0x7fffffffu) {
      return vec2<u32>(0u, 0u);
    }
  } else {
    return vec2<u32>(0u, 0u);
  }
  let signedVertex = i32(rawIndex) + slice.baseVertex;
  if (signedVertex < 0) {
    return vec2<u32>(0u, 0u);
  }
  let resolved = u32(signedVertex);
  if (resolved >= slice.vertexCount) {
    return vec2<u32>(0u, 0u);
  }
  return vec2<u32>(resolved, 1u);
}

fn loadVisibilityTriangleVertices(slice: MeshSlice, triangleInDraw: u32) -> vec4<u32> {
  if ((slice.vertexByteBase & 3u) != 0u || triangleInDraw > 0x55555554u) {
    return vec4<u32>(0u, 0u, 0u, 0u);
  }
  let c0 = triangleInDraw * 3u;
  if (slice.indexKind == ${VISIBILITY_INDEX_KIND_NONE}u) {
    if (c0 + 2u >= slice.vertexCount) {
      return vec4<u32>(0u, 0u, 0u, 0u);
    }
    return vec4<u32>(c0, c0 + 1u, c0 + 2u, 1u);
  }
  let i0 = loadVisibilityIndexedCorner(slice, c0);
  let i1 = loadVisibilityIndexedCorner(slice, c0 + 1u);
  let i2 = loadVisibilityIndexedCorner(slice, c0 + 2u);
  if (i0.y == 0u || i1.y == 0u || i2.y == 0u) {
    return vec4<u32>(0u, 0u, 0u, 0u);
  }
  return vec4<u32>(i0.x, i1.x, i2.x, 1u);
}
`;
}

const WGSL_VERTEX_DECODE_AND_RECONSTRUCT = /* wgsl */ `
fn readVertexF32(wordIdx: u32) -> f32 {
  return bitcast<f32>(s_vertex_words[wordIdx]);
}

fn readVertexVec2(wordIdx: u32) -> vec2<f32> {
  return vec2<f32>(bitcast<f32>(s_vertex_words[wordIdx]), bitcast<f32>(s_vertex_words[wordIdx + 1u]));
}

fn readVertexVec3(wordIdx: u32) -> vec3<f32> {
  return vec3<f32>(
    bitcast<f32>(s_vertex_words[wordIdx]),
    bitcast<f32>(s_vertex_words[wordIdx + 1u]),
    bitcast<f32>(s_vertex_words[wordIdx + 2u]),
  );
}

fn readVertexVec4(wordIdx: u32) -> vec4<f32> {
  return vec4<f32>(
    bitcast<f32>(s_vertex_words[wordIdx]),
    bitcast<f32>(s_vertex_words[wordIdx + 1u]),
    bitcast<f32>(s_vertex_words[wordIdx + 2u]),
    bitcast<f32>(s_vertex_words[wordIdx + 3u]),
  );
}

fn loadVisibilityVertexAttributes(
  slice: MeshSlice,
  vertexIdx: u32,
  modelMat: mat4x4<f32>,
) -> VisibilityVertex {
  var emptyUvs: array<vec2<f32>, 8>;
  let invalidVert = VisibilityVertex(
    false, vec4<f32>(0.0), vec3<f32>(0.0), vec3<f32>(0.0),
    vec3<f32>(0.0), vec4<f32>(0.0), vec4<f32>(1.0), emptyUvs,
  );
  let totalWords = arrayLength(&s_vertex_words);
  let baseWord = slice.vertexByteBase >> 2u;
  let nVerts = slice.vertexCount;
  let baseLayout = slice.layoutId & ${VISIBILITY_LAYOUT_BASE_MASK}u;
  let hasColorStream =
    baseLayout == ${VERTEX_LAYOUT_ID_STATIC_PACKED_COLOR_40}u ||
    (slice.layoutId & ${VISIBILITY_LAYOUT_FLAG_SEPARATE_COLOR_STREAM}u) != 0u;
  let isLegacySplit = (slice.layoutId & ${VISIBILITY_LAYOUT_FLAG_LEGACY_SPLIT_STREAMS}u) != 0u;
  let isTf32Split =
    !isLegacySplit &&
    (baseLayout == ${VERTEX_LAYOUT_ID_STATIC_PACKED_24}u ||
      baseLayout == ${VERTEX_LAYOUT_ID_STATIC_PACKED_COLOR_40}u);

  var localPos = vec3<f32>(0.0);
  var localNormal = vec3<f32>(0.0, 1.0, 0.0);
  var rawTangent = vec4<f32>(1.0, 0.0, 0.0, 1.0);
  var uv0 = vec2<f32>(0.0);
  var colorRgba = vec4<f32>(1.0);
  var hasLegacyPackedColor = false;
  var extraUvBaseWord = 0u;

  if (isTf32Split) {
    let posWord = baseWord + vertexIdx * 3u;
    let uvWord = baseWord + nVerts * 3u + vertexIdx * 2u;
    let tfWord = baseWord + nVerts * 5u + vertexIdx;
    if (tfWord >= totalWords) {
      return invalidVert;
    }
    localPos = readVertexVec3(posWord);
    uv0 = readVertexVec2(uvWord);
    let tf = decodeTangentFrame32(s_vertex_words[tfWord]);
    localNormal = tf.normal;
    rawTangent = tf.tangent;
    extraUvBaseWord = baseWord + nVerts * 6u;
    if (hasColorStream) {
      let colWord = extraUvBaseWord + vertexIdx * 4u;
      if (colWord + 3u >= totalWords) {
        return invalidVert;
      }
      colorRgba = readVertexVec4(colWord);
      extraUvBaseWord = extraUvBaseWord + nVerts * 4u;
    }
  } else if (isLegacySplit) {
    let posWord = baseWord + vertexIdx * 3u;
    let ntWord = baseWord + nVerts * 3u + vertexIdx * 7u;
    let uvWord = baseWord + nVerts * 10u + vertexIdx * 2u;
    if (uvWord + 1u >= totalWords) {
      return invalidVert;
    }
    localPos = readVertexVec3(posWord);
    localNormal = readVertexVec3(ntWord);
    rawTangent = readVertexVec4(ntWord + 3u);
    uv0 = readVertexVec2(uvWord);
    extraUvBaseWord = baseWord + nVerts * 12u;
    if (hasColorStream) {
      let colWord = extraUvBaseWord + vertexIdx * 4u;
      if (colWord + 3u >= totalWords) {
        return invalidVert;
      }
      colorRgba = readVertexVec4(colWord);
      extraUvBaseWord = extraUvBaseWord + nVerts * 4u;
    }
  } else {
    let strideBytes = select(slice.vertexStride, 48u, slice.vertexStride == 0u);
    if (strideBytes < 48u || (strideBytes & 3u) != 0u || baseLayout != ${VERTEX_LAYOUT_ID_LEGACY_STATIC_48}u) {
      return invalidVert;
    }
    let strideWords = strideBytes >> 2u;
    let vWord = baseWord + vertexIdx * strideWords;
    if (vWord + 11u >= totalWords) {
      return invalidVert;
    }
    localPos = readVertexVec3(vWord);
    localNormal = readVertexVec3(vWord + 3u);
    uv0 = readVertexVec2(vWord + 6u);
    rawTangent = readVertexVec4(vWord + 8u);
    hasLegacyPackedColor = rawTangent.w > 1.5;
    if (hasLegacyPackedColor) {
      let vAlpha = select(1.0, clamp(rawTangent.w - 3.0, 0.0, 1.0), rawTangent.w >= 2.5);
      colorRgba = vec4<f32>(rawTangent.xyz, vAlpha);
    }
  }

  var uvs = array<vec2<f32>, 8>(uv0, uv0, uv0, uv0, uv0, uv0, uv0, uv0);
  let extraUvMask = (slice.layoutId >> ${VISIBILITY_LAYOUT_EXTRA_UV_MASK_SHIFT}u) & 0x7fu;
  if (extraUvMask != 0u && extraUvBaseWord > 0u) {
    let activeExtraCount = countOneBits(extraUvMask);
    let vertexExtraWord = extraUvBaseWord + vertexIdx * activeExtraCount * 2u;
    if (vertexExtraWord + activeExtraCount * 2u > totalWords) {
      return invalidVert;
    }
    var pairSlot = 0u;
    for (var ch = 1u; ch <= 7u; ch = ch + 1u) {
      if ((extraUvMask & (1u << (ch - 1u))) != 0u) {
        uvs[ch] = readVertexVec2(vertexExtraWord + pairSlot * 2u);
        pairSlot = pairSlot + 1u;
      }
    }
  }

  let wp = modelMat * vec4<f32>(localPos, 1.0);
  let clipPos = u_view.view_proj * wp;
  let col0 = modelMat[0].xyz;
  let col1 = modelMat[1].xyz;
  let col2 = modelMat[2].xyz;
  let detSign = select(1.0, -1.0, dot(col0, cross(col1, col2)) < 0.0);
  let wnRaw = (cross(col1, col2) * localNormal.x + cross(col2, col0) * localNormal.y + cross(col0, col1) * localNormal.z) * detSign;
  let wnLen = length(wnRaw);
  let worldNormal = select(vec3<f32>(0.0), wnRaw / wnLen, wnLen > 1e-6);

  var worldTangent = vec4<f32>(0.0);
  let hasTangent = !hasLegacyPackedColor && abs(rawTangent.w) > 0.5;
  if (hasTangent) {
    let wtRaw = (modelMat * vec4<f32>(rawTangent.xyz, 0.0)).xyz;
    let wtLen = length(wtRaw);
    let wtNorm = select(vec3<f32>(1.0, 0.0, 0.0), wtRaw / wtLen, wtLen > 1e-6);
    worldTangent = vec4<f32>(wtNorm, rawTangent.w * detSign);
  }

  return VisibilityVertex(true, clipPos, wp.xyz, localPos, worldNormal, worldTangent, colorRgba, uvs);
}

fn reconstructVisibilitySurface(hit: vec2<u32>, pixel: vec2<u32>) -> ReconstructedVisibilitySurface {
  var emptyUvs: array<vec2<f32>, 8>;
  let emptyIn = ReconstructedVsLike(
    vec4<f32>(0.0), vec3<f32>(0.0), vec3<f32>(0.0), vec4<f32>(0.0),
    vec4<f32>(1.0), vec3<f32>(0.0), vec4<f32>(1.0), vec4<u32>(0u),
  );
  let invalidSurf = ReconstructedVisibilitySurface(
    false, true, emptyIn, emptyUvs, emptyUvs, emptyUvs,
    vec3<f32>(0.0), vec3<f32>(0.0), vec3<f32>(0.0), vec3<f32>(0.0), 0.0,
  );
  if (hit.x == 0u) {
    return invalidSurf;
  }
  let drawRowIdx = hit.x - 1u;
  if (drawRowIdx >= arrayLength(&s_draw_rows)) {
    return invalidSurf;
  }
  let row = s_draw_rows[drawRowIdx];
  if (row.meshSlice >= arrayLength(&s_mesh_slices) || row.instanceRow >= arrayLength(&s_objects)) {
    return invalidSurf;
  }
  let slice = s_mesh_slices[row.meshSlice];
  let triVerts = loadVisibilityTriangleVertices(slice, hit.y);
  if (triVerts.w == 0u) {
    return invalidSurf;
  }

  let objIdx = row.instanceRow;
  let obj = s_objects[objIdx];
  let v0 = loadVisibilityVertexAttributes(slice, triVerts.x, obj.world);
  let v1 = loadVisibilityVertexAttributes(slice, triVerts.y, obj.world);
  let v2 = loadVisibilityVertexAttributes(slice, triVerts.z, obj.world);
  if (!v0.valid || !v1.valid || !v2.valid) {
    return invalidSurf;
  }

  let pixelCenter = vec2<f32>(f32(pixel.x) + 0.5, f32(pixel.y) + 0.5);
  let bary = evaluatePerspectiveBarycentrics(
    pixelCenter,
    u_shade.viewportRect,
    v0.clipPos,
    v1.clipPos,
    v2.clipPos,
  );
  if (!bary.valid) {
    return invalidSurf;
  }

  let b = bary.lambda;
  let dbDx = bary.dLambdaDx;
  let dbDy = bary.dLambdaDy;

  let worldPos = v0.worldPos * b.x + v1.worldPos * b.y + v2.worldPos * b.z;
  let dposDx = v0.worldPos * dbDx.x + v1.worldPos * dbDx.y + v2.worldPos * dbDx.z;
  let dposDy = v0.worldPos * dbDy.x + v1.worldPos * dbDy.y + v2.worldPos * dbDy.z;

  let localPos = v0.localPos * b.x + v1.localPos * b.y + v2.localPos * b.z;
  let dlocalDx = v0.localPos * dbDx.x + v1.localPos * dbDx.y + v2.localPos * dbDx.z;
  let dlocalDy = v0.localPos * dbDy.x + v1.localPos * dbDy.y + v2.localPos * dbDy.z;

  let worldNormal = v0.worldNormal * b.x + v1.worldNormal * b.y + v2.worldNormal * b.z;
  let dNormalDx = v0.worldNormal * dbDx.x + v1.worldNormal * dbDx.y + v2.worldNormal * dbDx.z;
  let dNormalDy = v0.worldNormal * dbDy.x + v1.worldNormal * dbDy.y + v2.worldNormal * dbDy.z;
  let geomSpread = evalAnalyticNormalizedSpread(worldNormal, dNormalDx, dNormalDy);

  let worldTangent = v0.worldTangent * b.x + v1.worldTangent * b.y + v2.worldTangent * b.z;
  let colorRgba = v0.colorRgba * b.x + v1.colorRgba * b.y + v2.colorRgba * b.z;
  let clipInterp = v0.clipPos * b.x + v1.clipPos * b.y + v2.clipPos * b.z;
  let clipDepth = clipInterp.z / bary.clipW;

  var uvArr: array<vec2<f32>, 8>;
  var duvDx: array<vec2<f32>, 8>;
  var duvDy: array<vec2<f32>, 8>;
  for (var ch = 0u; ch < 8u; ch = ch + 1u) {
    uvArr[ch] = v0.uvs[ch] * b.x + v1.uvs[ch] * b.y + v2.uvs[ch] * b.z;
    duvDx[ch] = v0.uvs[ch] * dbDx.x + v1.uvs[ch] * dbDx.y + v2.uvs[ch] * dbDx.z;
    duvDy[ch] = v0.uvs[ch] * dbDy.x + v1.uvs[ch] * dbDy.y + v2.uvs[ch] * dbDy.z;
  }

  let tint = select(vec4<f32>(1.0), obj.params0, obj.params0.w > 0.0);
  let objMeta = vec4<u32>(
    select(0u, 1u, obj.params1.z > -0.5 && obj.params1.z < 1.5),
    ~bitcast<u32>(obj.params1.y),
    bitcast<u32>(obj.params1.x),
    objIdx,
  );
  let isFront = select(bary.isFrontCcw, !bary.isFrontCcw, u_shade.binMeta.y != 0u);
  let vsLike = ReconstructedVsLike(
    vec4<f32>(pixelCenter, clipDepth, 1.0 / bary.clipW),
    worldPos,
    worldNormal,
    worldTangent,
    colorRgba,
    localPos,
    tint,
    objMeta,
  );
  return ReconstructedVisibilitySurface(
    true, isFront, vsLike, uvArr, duvDx, duvDy, dposDx, dposDy, dlocalDx, dlocalDy, geomSpread,
  );
}
`;

const WGSL_EXPLICIT_GRAD_SAMPLING_HELPERS = /* wgsl */ `
fn sample_material_tex_grad_biased(
  tex: texture_2d<f32>,
  samp: sampler,
  uv: vec2<f32>,
  duv_dx: vec2<f32>,
  duv_dy: vec2<f32>,
  mip_bias: f32,
) -> vec4<f32> {
  let mip_scale = exp2(clamp(mip_bias, -16.0, 15.99));
  return textureSampleGrad(tex, samp, uv, duv_dx * mip_scale, duv_dy * mip_scale);
}

fn eval_tier0_uv_grad(duv: vec2<f32>, flip_y: bool) -> vec2<f32> {
  // Linear 2x2 Jacobian only; translation offset uv_xform1.xy has zero screen derivative.
  let dm = vec2<f32>(
    u_mat.uv_xform0.x * duv.x + u_mat.uv_xform0.z * duv.y,
    u_mat.uv_xform0.y * duv.x + u_mat.uv_xform0.w * duv.y,
  );
  return select(dm, vec2<f32>(dm.x, -dm.y), flip_y);
}

fn perturbBumpNormalAnalytic(
  dx: vec3<f32>,
  dy: vec3<f32>,
  normalWS: vec3<f32>,
  heightGradient: vec2<f32>,
  faceDirection: f32,
) -> vec3<f32> {
  let sx = dx * inverseSqrt(max(dot(dx, dx), 1e-20));
  let sy = dy * inverseSqrt(max(dot(dy, dy), 1e-20));
  let r1 = cross(sy, normalWS);
  let r2 = cross(normalWS, sx);
  let determinant = dot(sx, r1) * faceDirection;
  let gradient = sign(determinant) * (heightGradient.x * r1 + heightGradient.y * r2);
  let perturbed = abs(determinant) * normalWS - gradient;
  if (dot(perturbed, perturbed) < 1e-20) {
    return normalWS;
  }
  return normalize(perturbed);
}
`;

const WGSL_TIER1_UV_GRAD_HELPER = /* wgsl */ `
fn eval_tier1_slot_uv_grad(rec_idx: u32, duvs: array<vec2<f32>, 8>) -> vec2<f32> {
  let base_i = 10u + rec_idx * 3u;
  let rec0 = u_mat.extra[base_i];
  let rec1 = u_mat.extra[base_i + 1u];
  let rec2 = u_mat.extra[base_i + 2u];
  let ch = min(u32(max(rec1.x, 0.0) + 0.5), 7u);
  let duv01 = select(duvs[0], duvs[1], (ch & 1u) != 0u);
  let duv23 = select(duvs[2], duvs[3], (ch & 1u) != 0u);
  let duv45 = select(duvs[4], duvs[5], (ch & 1u) != 0u);
  let duv67 = select(duvs[6], duvs[7], (ch & 1u) != 0u);
  let duv03 = select(duv01, duv23, (ch & 2u) != 0u);
  let duv47 = select(duv45, duv67, (ch & 2u) != 0u);
  let raw_duv = select(duv03, duv47, (ch & 4u) != 0u);
  // Linear transform + uvScale only; static and scrolled offsets drop out of dUV.
  let d_transformed = materialUvLinear(raw_duv, rec0, rec2) * rec1.zw;
  return select(d_transformed, vec2<f32>(d_transformed.x, -d_transformed.y), rec1.y > 0.5);
}
`;

const WGSL_TRIPLANAR_GRAD_HELPER = /* wgsl */ `
fn sample_triplanar_grad_biased(
  tex: texture_2d<f32>,
  smp: sampler,
  pos_space: vec3<f32>,
  dpos_dx_space: vec3<f32>,
  dpos_dy_space: vec3<f32>,
  norm_space: vec3<f32>,
  scale: f32,
  sharpness: f32,
  mip_bias: f32,
) -> vec4<f32> {
  let w_raw = pow(max(abs(norm_space), vec3<f32>(1e-4)), vec3<f32>(clamp(sharpness, 0.5, 32.0)));
  let w = w_raw / max(w_raw.x + w_raw.y + w_raw.z, 1e-5);
  let p = pos_space * scale;
  let dp_dx = dpos_dx_space * scale;
  let dp_dy = dpos_dy_space * scale;
  let sx = sample_material_tex_grad_biased(tex, smp, p.zy, dp_dx.zy, dp_dy.zy, mip_bias);
  let sy = sample_material_tex_grad_biased(tex, smp, p.xz, dp_dx.xz, dp_dy.xz, mip_bias);
  let sz = sample_material_tex_grad_biased(tex, smp, p.xy, dp_dx.xy, dp_dy.xy, mip_bias);
  return sx * w.x + sy * w.y + sz * w.z;
}
`;

/**
 * Emits the complete WGSL surface reconstruction, perspective barycentric quotient-rule
 * differentiation, and explicit-gradient sampling helper library for compute shading.
 */
export function buildVisibilityBarycentricDerivativesWgsl(
  options: VisibilitySurfaceReconstructionWgslOptions = {},
): string {
  const includeIndexBuffer = options.includeIndexBuffer !== false;
  const chunks: string[] = [
    TANGENT_FRAME32_WGSL,
    WGSL_COMMON_STRUCTS_AND_BARYCENTRICS,
    buildIndexLoadWgsl(includeIndexBuffer),
    WGSL_VERTEX_DECODE_AND_RECONSTRUCT,
    WGSL_EXPLICIT_GRAD_SAMPLING_HELPERS,
  ];
  if (options.includeTier1UvHelpers === true) {
    chunks.push(WGSL_TIER1_UV_GRAD_HELPER);
  }
  if (options.includeTriplanarHelpers === true) {
    chunks.push(WGSL_TRIPLANAR_GRAD_HELPER);
  }
  return chunks.join('\n');
}
