// Reusable foreground / edge / worst-region parity evaluator (never diluted by background)
// and deterministic 5-workload scene builders for Visibility Buffer Unit 3 & Unit 5 verification.

import type {
  KernelStandardLightInput,
  KernelStandardMaterialInput,
  KernelStandardMeshInput,
  KernelStandardObjectInput,
  KernelStandardTextureInput,
} from '@forgeax/engine-shader/kernel-frame';
import {
  halfToFloat32,
  kernelMat4LookAt,
  kernelMat4Multiply,
  kernelMat4Perspective,
  packKernelMeshChannels,
  packKernelMeshVertices,
} from '@forgeax/engine-shader/kernel-frame';

export interface VisibilityRegionErrorStats {
  readonly pixelCount: number;
  readonly mae: number;
  readonly rmse: number;
  readonly maxAbsDiff: number;
}

export interface VisibilityTileErrorStats {
  readonly tileX: number;
  readonly tileY: number;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly foregroundPixels: number;
  readonly mae: number;
  readonly maxAbsDiff: number;
}

export interface VisibilityParityReport {
  readonly width: number;
  readonly height: number;
  readonly channels: number;
  readonly coverageMismatchPixels: number;
  readonly backgroundPixelCount: number;
  readonly backgroundLeakPixels: number;
  readonly backgroundMaxAbsDiff: number;
  readonly fullFrame: VisibilityRegionErrorStats;
  readonly foreground: VisibilityRegionErrorStats;
  readonly interior: VisibilityRegionErrorStats;
  readonly edge: VisibilityRegionErrorStats;
  readonly worstRegion: VisibilityTileErrorStats;
}

export interface EvaluateVisibilityParityInput {
  readonly width: number;
  readonly height: number;
  readonly channels?: number | undefined;
  readonly reference: Float32Array | Uint8Array | Uint8ClampedArray;
  readonly candidate: Float32Array | Uint8Array | Uint8ClampedArray;
  /** Optional 2-u32-per-pixel Hit buffer (`[drawRowPlus1, triangleInDraw]`); `hit[2*p] > 0` marks foreground. */
  readonly referenceHit?: Uint32Array | undefined;
  readonly candidateHit?: Uint32Array | undefined;
  /** Optional 1-byte-per-pixel foreground mask when `referenceHit` is not supplied. */
  readonly foregroundMask?: Uint8Array | undefined;
  readonly tileSize?: number | undefined;
  readonly minTileForegroundPixels?: number | undefined;
  readonly backgroundLeakEpsilon?: number | undefined;
}

interface RunningErrorAccumulator {
  pixels: number;
  sumAbs: number;
  sumSq: number;
  maxAbs: number;
}

function createAcc(): RunningErrorAccumulator {
  return { pixels: 0, sumAbs: 0, sumSq: 0, maxAbs: 0 };
}

function addPixelDiff(
  acc: RunningErrorAccumulator,
  ref: Float32Array | Uint8Array | Uint8ClampedArray,
  cand: Float32Array | Uint8Array | Uint8ClampedArray,
  baseOffset: number,
  channels: number,
): number {
  acc.pixels += 1;
  let pixelAbsSum = 0;
  for (let c = 0; c < channels; c++) {
    const diff = Math.abs((ref[baseOffset + c] ?? 0) - (cand[baseOffset + c] ?? 0));
    pixelAbsSum += diff;
    acc.sumAbs += diff;
    acc.sumSq += diff * diff;
    if (diff > acc.maxAbs) acc.maxAbs = diff;
  }
  return pixelAbsSum / channels;
}

function finalizeAcc(acc: RunningErrorAccumulator, channels: number): VisibilityRegionErrorStats {
  const denom = acc.pixels * channels;
  if (denom <= 0) {
    return { pixelCount: 0, mae: 0, rmse: 0, maxAbsDiff: 0 };
  }
  return {
    pixelCount: acc.pixels,
    mae: acc.sumAbs / denom,
    rmse: Math.sqrt(acc.sumSq / denom),
    maxAbsDiff: acc.maxAbs,
  };
}

function hitIdentityAt(
  p: number,
  referenceHit: Uint32Array | undefined,
  foregroundMask: Uint8Array | undefined,
): readonly [number, number] {
  if (referenceHit !== undefined) {
    return [referenceHit[p * 2] ?? 0, referenceHit[p * 2 + 1] ?? 0];
  }
  const fg = (foregroundMask?.[p] ?? 0) !== 0 ? 1 : 0;
  return [fg, 0];
}

function isBoundaryForegroundPixel(
  x: number,
  y: number,
  width: number,
  height: number,
  referenceHit: Uint32Array | undefined,
  foregroundMask: Uint8Array | undefined,
): boolean {
  const p = y * width + x;
  const [row0, tri0] = hitIdentityAt(p, referenceHit, foregroundMask);
  if (row0 === 0) return false;
  const neighbors: readonly [number, number][] = [
    [x - 1, y],
    [x + 1, y],
    [x, y - 1],
    [x, y + 1],
  ];
  for (const [nx, ny] of neighbors) {
    if (nx < 0 || nx >= width || ny < 0 || ny >= height) return true;
    const [nr, nt] = hitIdentityAt(ny * width + nx, referenceHit, foregroundMask);
    if (nr !== row0 || nt !== tri0) return true;
  }
  return false;
}

function computeWorstRegionStats(
  width: number,
  height: number,
  tileSize: number,
  minTileFg: number,
  isFg: Uint8Array,
  pixelMeanAbs: Float32Array,
  pixelMaxAbs: Float32Array,
): VisibilityTileErrorStats {
  const tilesX = Math.ceil(width / tileSize);
  const tilesY = Math.ceil(height / tileSize);
  let bestQualifying: VisibilityTileErrorStats | undefined;
  let bestFallback: VisibilityTileErrorStats = {
    tileX: 0,
    tileY: 0,
    x: 0,
    y: 0,
    width: Math.min(tileSize, width),
    height: Math.min(tileSize, height),
    foregroundPixels: 0,
    mae: 0,
    maxAbsDiff: 0,
  };

  for (let ty = 0; ty < tilesY; ty++) {
    for (let tx = 0; tx < tilesX; tx++) {
      const x0 = tx * tileSize;
      const y0 = ty * tileSize;
      const tw = Math.min(tileSize, width - x0);
      const th = Math.min(tileSize, height - y0);
      let fgCount = 0;
      let sumMae = 0;
      let maxDiff = 0;
      for (let dy = 0; dy < th; dy++) {
        for (let dx = 0; dx < tw; dx++) {
          const p = (y0 + dy) * width + (x0 + dx);
          if ((isFg[p] ?? 0) === 0) continue;
          fgCount += 1;
          sumMae += pixelMeanAbs[p] ?? 0;
          const m = pixelMaxAbs[p] ?? 0;
          if (m > maxDiff) maxDiff = m;
        }
      }
      if (fgCount === 0) continue;
      const tileStat: VisibilityTileErrorStats = {
        tileX: tx,
        tileY: ty,
        x: x0,
        y: y0,
        width: tw,
        height: th,
        foregroundPixels: fgCount,
        mae: sumMae / fgCount,
        maxAbsDiff: maxDiff,
      };
      if (tileStat.mae > bestFallback.mae || bestFallback.foregroundPixels === 0) {
        bestFallback = tileStat;
      }
      if (
        fgCount >= minTileFg &&
        (bestQualifying === undefined || tileStat.mae > bestQualifying.mae)
      ) {
        bestQualifying = tileStat;
      }
    }
  }
  return bestQualifying ?? bestFallback;
}

/**
 * Evaluates full-frame, foreground-only, interior-only, 1px silhouette/triangle-edge, background-leak,
 * and worst-tile MAE/RMSE/maxDiff so empty background never dilutes shading parity regressions.
 */
function maxPixelChannelDiff(
  reference: ArrayLike<number>,
  candidate: ArrayLike<number>,
  base: number,
  channels: number,
): number {
  let pxMax = 0;
  for (let c = 0; c < channels; c++) {
    const d = Math.abs((reference[base + c] ?? 0) - (candidate[base + c] ?? 0));
    if (d > pxMax) pxMax = d;
  }
  return pxMax;
}

function hasCandidateHitMismatch(
  pixelIndex: number,
  refRow: number,
  refTri: number,
  referenceHit: Uint32Array | undefined,
  candidateHit: Uint32Array | undefined,
): boolean {
  if (referenceHit === undefined || candidateHit === undefined) return false;
  const candRow = candidateHit[pixelIndex * 2] ?? 0;
  const candTri = candidateHit[pixelIndex * 2 + 1] ?? 0;
  return candRow !== refRow || candTri !== refTri;
}

export function evaluateVisibilityParityMetrics(
  input: EvaluateVisibilityParityInput,
): VisibilityParityReport {
  const { width, height, reference, candidate } = input;
  const channels = input.channels ?? 4;
  const tileSize = Math.max(2, input.tileSize ?? 8);
  const minTileFg = Math.max(1, input.minTileForegroundPixels ?? 4);
  const bgEps = input.backgroundLeakEpsilon ?? 0;
  const totalPixels = width * height;

  const fullAcc = createAcc();
  const fgAcc = createAcc();
  const interiorAcc = createAcc();
  const edgeAcc = createAcc();

  let coverageMismatchPixels = 0;
  let backgroundPixelCount = 0;
  let backgroundLeakPixels = 0;
  let backgroundMaxAbsDiff = 0;

  const isFg = new Uint8Array(totalPixels);
  const pixelMeanAbs = new Float32Array(totalPixels);
  const pixelMaxAbs = new Float32Array(totalPixels);

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const p = y * width + x;
      const base = p * channels;
      const [refRow, refTri] = hitIdentityAt(p, input.referenceHit, input.foregroundMask);
      if (hasCandidateHitMismatch(p, refRow, refTri, input.referenceHit, input.candidateHit)) {
        coverageMismatchPixels += 1;
      }

      const pxMax = maxPixelChannelDiff(reference, candidate, base, channels);
      pixelMaxAbs[p] = pxMax;
      pixelMeanAbs[p] = addPixelDiff(fullAcc, reference, candidate, base, channels);

      if (refRow === 0) {
        backgroundPixelCount += 1;
        backgroundMaxAbsDiff = Math.max(backgroundMaxAbsDiff, pxMax);
        if (pxMax > bgEps) backgroundLeakPixels += 1;
        continue;
      }

      isFg[p] = 1;
      addPixelDiff(fgAcc, reference, candidate, base, channels);
      const bucket = isBoundaryForegroundPixel(
        x,
        y,
        width,
        height,
        input.referenceHit,
        input.foregroundMask,
      )
        ? edgeAcc
        : interiorAcc;
      addPixelDiff(bucket, reference, candidate, base, channels);
    }
  }

  const worstRegion = computeWorstRegionStats(
    width,
    height,
    tileSize,
    minTileFg,
    isFg,
    pixelMeanAbs,
    pixelMaxAbs,
  );

  return {
    width,
    height,
    channels,
    coverageMismatchPixels,
    backgroundPixelCount,
    backgroundLeakPixels,
    backgroundMaxAbsDiff,
    fullFrame: finalizeAcc(fullAcc, channels),
    foreground: finalizeAcc(fgAcc, channels),
    interior: finalizeAcc(interiorAcc, channels),
    edge: finalizeAcc(edgeAcc, channels),
    worstRegion,
  };
}

// ---------------------------------------------------------------------------
// 5-Target Compact GBuffer Semantic Decoder & Parity Evaluator
// ---------------------------------------------------------------------------

export interface CompactGbufferTargetBuffers {
  /** Packed `rgba16float` words (`width * height * 4` u16 values) or unpacked `Float32Array`. */
  readonly hdrColor: Uint16Array | Float32Array;
  readonly gbufferA: Uint32Array;
  readonly gbufferB: Uint32Array;
  readonly gbufferC: Uint32Array;
  readonly gbufferD: Uint32Array;
}

export interface CompactGbufferParitySummary {
  readonly hdrParity: VisibilityParityReport;
  readonly backgroundWordLeakPixels: number;
  readonly objectFlagMismatchPixels: number;
  readonly shadingModelMismatchPixels: number;
  readonly normalInteriorMae: number;
  readonly normalInteriorMaxAngleDeg: number;
  readonly normalForegroundMaxAngleDeg: number;
  readonly gbufferBUnormInteriorMae: number;
  readonly gbufferBUnormInteriorMaxStepDiff: number;
  readonly gbufferBUnormEdgeMaxStepDiff: number;
  readonly gbufferCUnormInteriorMae: number;
  readonly gbufferCUnormInteriorMaxStepDiff: number;
  readonly gbufferCUnormEdgeMaxStepDiff: number;
  readonly gbufferDUnormMaxStepDiff: number;
}

export function decodeRgba16FloatToFloat32(src: Uint16Array | Float32Array): Float32Array {
  if (src instanceof Float32Array) return src;
  const out = new Float32Array(src.length);
  for (let i = 0; i < src.length; i++) {
    out[i] = halfToFloat32(src[i] ?? 0);
  }
  return out;
}

export function decodeCompactNormalXyz10(wordA: number): readonly [number, number, number] {
  const x = ((wordA & 1023) * 2) / 1023 - 1;
  const y = (((wordA >>> 10) & 1023) * 2) / 1023 - 1;
  const z = (((wordA >>> 20) & 1023) * 2) / 1023 - 1;
  const len = Math.hypot(x, y, z);
  if (len <= 1e-12) return [0, 0, 1];
  return [x / len, y / len, z / len];
}

function maxPackedByteStepDiff(a: number, b: number, laneMask: number): number {
  let maxStep = 0;
  for (let lane = 0; lane < 4; lane++) {
    if ((laneMask & (1 << lane)) === 0) continue;
    const ba = (a >>> (lane * 8)) & 0xff;
    const bb = (b >>> (lane * 8)) & 0xff;
    const d = Math.abs(ba - bb);
    if (d > maxStep) maxStep = d;
  }
  return maxStep;
}

interface GbufferParityAcc {
  backgroundWordLeakPixels: number;
  objectFlagMismatchPixels: number;
  shadingModelMismatchPixels: number;
  normalInteriorAbsSum: number;
  normalInteriorCount: number;
  normalInteriorMaxAngleDeg: number;
  normalForegroundMaxAngleDeg: number;
  bIntSum: number;
  cIntSum: number;
  bIntMax: number;
  bEdgeMax: number;
  cIntMax: number;
  cEdgeMax: number;
  dMax: number;
}

function accumulateGbufferPixelParity(
  acc: GbufferParityAcc,
  isEdge: boolean,
  ra: number,
  ca: number,
  rb: number,
  cb: number,
  rc: number,
  cc: number,
  rd: number,
  cd: number,
): void {
  if (ra >>> 30 !== ca >>> 30) acc.objectFlagMismatchPixels += 1;
  if (((rb >>> 24) & 0xff) !== ((cb >>> 24) & 0xff)) acc.shadingModelMismatchPixels += 1;

  const rn = decodeCompactNormalXyz10(ra);
  const cn = decodeCompactNormalXyz10(ca);
  const dotVal = Math.max(-1, Math.min(1, rn[0] * cn[0] + rn[1] * cn[1] + rn[2] * cn[2]));
  const angleDeg = (Math.acos(dotVal) * 180) / Math.PI;
  acc.normalForegroundMaxAngleDeg = Math.max(acc.normalForegroundMaxAngleDeg, angleDeg);

  const bStep = maxPackedByteStepDiff(rb, cb, 0b0111);
  const cStep = maxPackedByteStepDiff(rc, cc, 0b1111);
  const dStep = maxPackedByteStepDiff(rd, cd, 0b1111);
  acc.dMax = Math.max(acc.dMax, dStep);

  if (isEdge) {
    acc.bEdgeMax = Math.max(acc.bEdgeMax, bStep);
    acc.cEdgeMax = Math.max(acc.cEdgeMax, cStep);
    return;
  }

  acc.bIntSum += bStep;
  acc.cIntSum += cStep;
  acc.bIntMax = Math.max(acc.bIntMax, bStep);
  acc.cIntMax = Math.max(acc.cIntMax, cStep);
  acc.normalInteriorMaxAngleDeg = Math.max(acc.normalInteriorMaxAngleDeg, angleDeg);
  acc.normalInteriorAbsSum +=
    (Math.abs(rn[0] - cn[0]) + Math.abs(rn[1] - cn[1]) + Math.abs(rn[2] - cn[2])) / 3;
  acc.normalInteriorCount += 1;
}

function hasAnyGbufferWordDiff(
  ra: number,
  ca: number,
  rb: number,
  cb: number,
  rc: number,
  cc: number,
  rd: number,
  cd: number,
): boolean {
  return ra !== ca || rb !== cb || rc !== cc || rd !== cd;
}

export function evaluateCompactGbufferParity(
  width: number,
  height: number,
  referenceHit: Uint32Array,
  reference: CompactGbufferTargetBuffers,
  candidate: CompactGbufferTargetBuffers,
): CompactGbufferParitySummary {
  const refHdr = decodeRgba16FloatToFloat32(reference.hdrColor);
  const candHdr = decodeRgba16FloatToFloat32(candidate.hdrColor);
  const hdrParity = evaluateVisibilityParityMetrics({
    width,
    height,
    channels: 4,
    reference: refHdr,
    candidate: candHdr,
    referenceHit,
    backgroundLeakEpsilon: 1e-5,
  });

  const acc: GbufferParityAcc = {
    backgroundWordLeakPixels: 0,
    objectFlagMismatchPixels: 0,
    shadingModelMismatchPixels: 0,
    normalInteriorAbsSum: 0,
    normalInteriorCount: 0,
    normalInteriorMaxAngleDeg: 0,
    normalForegroundMaxAngleDeg: 0,
    bIntSum: 0,
    cIntSum: 0,
    bIntMax: 0,
    bEdgeMax: 0,
    cIntMax: 0,
    cEdgeMax: 0,
    dMax: 0,
  };

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const p = y * width + x;
      const ra = reference.gbufferA[p] ?? 0;
      const ca = candidate.gbufferA[p] ?? 0;
      const rb = reference.gbufferB[p] ?? 0;
      const cb = candidate.gbufferB[p] ?? 0;
      const rc = reference.gbufferC[p] ?? 0;
      const cc = candidate.gbufferC[p] ?? 0;
      const rd = reference.gbufferD[p] ?? 0;
      const cd = candidate.gbufferD[p] ?? 0;

      if ((referenceHit[p * 2] ?? 0) === 0) {
        if (hasAnyGbufferWordDiff(ra, ca, rb, cb, rc, cc, rd, cd)) {
          acc.backgroundWordLeakPixels += 1;
        }
        continue;
      }

      const isEdge = isBoundaryForegroundPixel(x, y, width, height, referenceHit, undefined);
      accumulateGbufferPixelParity(acc, isEdge, ra, ca, rb, cb, rc, cc, rd, cd);
    }
  }

  const denom = acc.normalInteriorCount;
  return {
    hdrParity,
    backgroundWordLeakPixels: acc.backgroundWordLeakPixels,
    objectFlagMismatchPixels: acc.objectFlagMismatchPixels,
    shadingModelMismatchPixels: acc.shadingModelMismatchPixels,
    normalInteriorMae: denom > 0 ? acc.normalInteriorAbsSum / denom : 0,
    normalInteriorMaxAngleDeg: acc.normalInteriorMaxAngleDeg,
    normalForegroundMaxAngleDeg: acc.normalForegroundMaxAngleDeg,
    gbufferBUnormInteriorMae: denom > 0 ? acc.bIntSum / denom : 0,
    gbufferBUnormInteriorMaxStepDiff: acc.bIntMax,
    gbufferBUnormEdgeMaxStepDiff: acc.bEdgeMax,
    gbufferCUnormInteriorMae: denom > 0 ? acc.cIntSum / denom : 0,
    gbufferCUnormInteriorMaxStepDiff: acc.cIntMax,
    gbufferCUnormEdgeMaxStepDiff: acc.cEdgeMax,
    gbufferDUnormMaxStepDiff: acc.dMax,
  };
}

// ---------------------------------------------------------------------------
// Deterministic 5-Workload Scene Builders for Unit 5 Benchmarking & Parity
// ---------------------------------------------------------------------------

export const VISIBILITY_BENCHMARK_WORKLOAD_KINDS = [
  'light-low-overdraw',
  'heavy-high-overdraw',
  'dense-small-triangles',
  'fragmented-materials',
  'multi-material-showcase',
] as const;

export type VisibilityBenchmarkWorkloadKind = (typeof VISIBILITY_BENCHMARK_WORKLOAD_KINDS)[number];

export interface VisibilityBenchmarkWorkloadOptions {
  readonly width?: number | undefined;
  readonly height?: number | undefined;
  readonly seed?: number | undefined;
  readonly includeMaskedFallbackProp?: boolean | undefined;
  readonly denseGridCells?: number | undefined;
  readonly fragmentedMaterialCount?: number | undefined;
}

export interface VisibilityBenchmarkWorkloadScene {
  readonly kind: VisibilityBenchmarkWorkloadKind;
  readonly width: number;
  readonly height: number;
  readonly expectedViewEligible: boolean;
  readonly camera: {
    readonly position: readonly [number, number, number];
    readonly target: readonly [number, number, number];
    readonly view: Float32Array;
    readonly proj: Float32Array;
    readonly viewProj: Float32Array;
  };
  readonly lights: readonly KernelStandardLightInput[];
  readonly textures: readonly KernelStandardTextureInput[];
  readonly meshes: readonly KernelStandardMeshInput[];
  readonly materials: readonly KernelStandardMaterialInput[];
  readonly objects: readonly KernelStandardObjectInput[];
}

function createDeterministicPrng(seed: number): () => number {
  let state = seed >>> 0 || 0x5642_3236;
  return () => {
    state = (state + 0x6d2b_79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function makeTransformMatrix(
  tx: number,
  ty: number,
  tz: number,
  sx: number,
  sy: number,
  sz: number,
  rotZ = 0,
): Float32Array {
  const c = Math.cos(rotZ);
  const s = Math.sin(rotZ);
  return new Float32Array([
    c * sx,
    s * sx,
    0,
    0,
    -s * sy,
    c * sy,
    0,
    0,
    0,
    0,
    sz,
    0,
    tx,
    ty,
    tz,
    1,
  ]);
}

function buildCheckerRgbaTexture(
  key: string,
  size: number,
  colorA: readonly [number, number, number],
  colorB: readonly [number, number, number],
  cells: number,
  srgb: boolean,
): KernelStandardTextureInput {
  const data = new Uint8Array(size * size * 4);
  const cellSize = Math.max(1, Math.floor(size / cells));
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const parity = ((Math.floor(x / cellSize) + Math.floor(y / cellSize)) & 1) === 0;
      const col = parity ? colorA : colorB;
      const off = (y * size + x) * 4;
      data[off] = col[0];
      data[off + 1] = col[1];
      data[off + 2] = col[2];
      data[off + 3] = 255;
    }
  }
  return { key, width: size, height: size, data, srgb, generateMips: true };
}

function buildSubdividedPlaneMesh(
  key: string,
  segsX: number,
  segsY: number,
  extent: number,
): KernelStandardMeshInput {
  const cols = segsX + 1;
  const rows = segsY + 1;
  const vCount = cols * rows;
  const pos = new Float32Array(vCount * 3);
  const norm = new Float32Array(vCount * 3);
  const uv = new Float32Array(vCount * 2);
  const tan = new Float32Array(vCount * 4);
  for (let y = 0; y < rows; y++) {
    const ty = y / segsY;
    for (let x = 0; x < cols; x++) {
      const tx = x / segsX;
      const idx = y * cols + x;
      pos[idx * 3] = (tx * 2 - 1) * extent;
      pos[idx * 3 + 1] = (ty * 2 - 1) * extent;
      pos[idx * 3 + 2] = 0;
      norm[idx * 3 + 2] = 1;
      uv[idx * 2] = tx * 4;
      uv[idx * 2 + 1] = ty * 4;
      tan[idx * 4] = 1;
      tan[idx * 4 + 3] = 1;
    }
  }
  const triCount = segsX * segsY * 2;
  const indices = vCount > 65535 ? new Uint32Array(triCount * 3) : new Uint16Array(triCount * 3);
  let ptr = 0;
  for (let y = 0; y < segsY; y++) {
    for (let x = 0; x < segsX; x++) {
      const i0 = y * cols + x;
      const i1 = i0 + 1;
      const i2 = i0 + cols;
      const i3 = i2 + 1;
      indices[ptr++] = i0;
      indices[ptr++] = i1;
      indices[ptr++] = i3;
      indices[ptr++] = i0;
      indices[ptr++] = i3;
      indices[ptr++] = i2;
    }
  }
  const packed = packKernelMeshChannels(pos, norm, uv, tan);
  return { key, vertices: packed.vertices, indices };
}

function buildDefaultQuadMesh(key: string): KernelStandardMeshInput {
  const vertices = packKernelMeshVertices(
    [-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0],
    [0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1],
    [0, 0, 1, 0, 1, 1, 0, 1],
  );
  return { key, vertices, indices: new Uint16Array([0, 1, 2, 0, 2, 3]) };
}

function populateWorkloadContent(
  kind: VisibilityBenchmarkWorkloadKind,
  rand: () => number,
  options: VisibilityBenchmarkWorkloadOptions,
  textures: KernelStandardTextureInput[],
  meshes: KernelStandardMeshInput[],
  materials: KernelStandardMaterialInput[],
  objects: KernelStandardObjectInput[],
): void {
  const includeMaskedFallbackProp = options.includeMaskedFallbackProp === true;
  meshes.push(buildDefaultQuadMesh('mesh:quad'));
  textures.push(
    buildCheckerRgbaTexture('tex:albedo-a', 64, [220, 90, 60], [245, 225, 195], 8, true),
    buildCheckerRgbaTexture('tex:albedo-b', 64, [60, 145, 225], [200, 235, 250], 8, true),
    buildCheckerRgbaTexture('tex:normal-wave', 64, [155, 110, 245], [105, 150, 245], 16, false),
    buildCheckerRgbaTexture('tex:orm-var', 64, [255, 90, 30], [210, 195, 220], 8, false),
  );

  if (kind === 'light-low-overdraw') {
    materials.push(
      { key: 'mat:light-0', baseColor: [0.9, 0.85, 0.8, 1], roughness: 0.55, metallic: 0.05 },
      {
        key: 'mat:light-1',
        baseColor: [1, 1, 1, 1],
        roughness: 0.35,
        metallic: 0.2,
        baseColorTextureKey: 'tex:albedo-a',
      },
    );
    for (let gy = 0; gy < 4; gy++) {
      for (let gx = 0; gx < 4; gx++) {
        const id = gy * 4 + gx + 1;
        objects.push({
          entityId: id,
          meshKey: 'mesh:quad',
          materialKey: (gx + gy) % 2 === 0 ? 'mat:light-0' : 'mat:light-1',
          worldMatrix: makeTransformMatrix((gx - 1.5) * 1.15, (gy - 1.5) * 1.15, 0, 0.48, 0.48, 1),
        });
      }
    }
    return;
  }

  if (kind === 'heavy-high-overdraw') {
    for (let m = 0; m < 4; m++) {
      materials.push({
        key: `mat:heavy-${m}`,
        shadingModel: m % 2 === 0 ? 'standard' : 'subsurface-profile',
        baseColor: [0.85 + 0.03 * m, 0.9 - 0.05 * m, 0.95, 1],
        roughness: 0.25 + m * 0.12,
        metallic: m === 2 ? 0.85 : 0.1,
        emissive: [0.04 * m, 0.02, 0.05],
        subsurfaceOpacity: 0.65,
        baseColorTextureKey: m % 2 === 0 ? 'tex:albedo-a' : 'tex:albedo-b',
        normalTextureKey: 'tex:normal-wave',
        metallicRoughnessTextureKey: 'tex:orm-var',
        occlusionTextureKey: 'tex:orm-var',
        parallax: { scale: 0.03, bias: -0.01 },
        displacementMode: 1,
        extendedMapSlots: ['bumpTexture'],
        bumpTextureKey: 'tex:orm-var',
      });
    }
    // Back-to-front layers (-2.7 to +0.9) force full raster shading overdraw when unculled,
    // whereas Visibility Buffer shades only the front-most survivor once per pixel.
    for (let layer = 0; layer < 10; layer++) {
      const z = -2.7 + layer * 0.38;
      const jitterX = (rand() - 0.5) * 0.18;
      const jitterY = (rand() - 0.5) * 0.18;
      objects.push({
        entityId: layer + 1,
        meshKey: 'mesh:quad',
        materialKey: `mat:heavy-${layer % 4}`,
        worldMatrix: makeTransformMatrix(jitterX, jitterY, z, 2.35, 2.35, 1, layer * 0.07),
      });
    }
    return;
  }

  if (kind === 'dense-small-triangles') {
    const cells = Math.max(2, options.denseGridCells ?? 48);
    meshes.push(buildSubdividedPlaneMesh('mesh:micro-grid', cells, cells, 2.4));
    materials.push({
      key: 'mat:micro',
      baseColor: [1, 1, 1, 1],
      roughness: 0.4,
      metallic: 0.15,
      baseColorTextureKey: 'tex:albedo-b',
      normalTextureKey: 'tex:normal-wave',
    });
    objects.push({
      entityId: 1,
      meshKey: 'mesh:micro-grid',
      materialKey: 'mat:micro',
      worldMatrix: makeTransformMatrix(0, 0, 0, 1, 1, 1, 0.15),
    });
    return;
  }

  if (kind === 'fragmented-materials') {
    const fragCount = Math.max(2, options.fragmentedMaterialCount ?? 24);
    for (let b = 0; b < fragCount; b++) {
      const t = b / fragCount;
      textures.push(
        buildCheckerRgbaTexture(
          `tex:frag-${b}`,
          16,
          [Math.round(60 + 180 * t), Math.round(180 - 100 * t), 140],
          [230, 230, 235],
          4,
          true,
        ),
      );
      materials.push({
        key: `mat:frag-${b}`,
        baseColor: [1, 1, 1, 1],
        roughness: 0.2 + 0.6 * t,
        metallic: b % 3 === 0 ? 0.8 : 0.05,
        baseColorTextureKey: `tex:frag-${b}`,
        normalTextureKey: 'tex:normal-wave',
      });
    }
    for (let gy = 0; gy < 8; gy++) {
      for (let gx = 0; gx < 12; gx++) {
        const idx = gy * 12 + gx;
        objects.push({
          entityId: idx + 1,
          meshKey: 'mesh:quad',
          materialKey: `mat:frag-${idx % fragCount}`,
          worldMatrix: makeTransformMatrix(
            (gx - 5.5) * 0.42,
            (gy - 3.5) * 0.56,
            (rand() - 0.5) * 0.2,
            0.22,
            0.28,
            1,
          ),
        });
      }
    }
    return;
  }

  // multi-material-showcase
  meshes.push(buildSubdividedPlaneMesh('mesh:showcase-floor', 16, 16, 2.5));
  materials.push(
    {
      key: 'mat:show-standard',
      baseColor: [1, 1, 1, 1],
      roughness: 0.35,
      metallic: 0.25,
      baseColorTextureKey: 'tex:albedo-a',
      normalTextureKey: 'tex:normal-wave',
    },
    {
      key: 'mat:show-custom-surface',
      shadingModel: 'standard',
      baseColor: [1, 1, 1, 1],
      roughness: 0.3,
      metallic: 0.1,
      baseColorTextureKey: 'tex:albedo-b',
      surfaceModuleWgsl: /* wgsl */ `
        fn evaluate_surface(input: SurfaceInput) -> SurfaceData {
          var d = default_surface_data(input);
          let stripe = 0.5 + 0.5 * cos((input.uv0.x + input.uv0.y) * 18.849556);
          d.baseColor = mix(vec3<f32>(0.15, 0.45, 0.85), vec3<f32>(0.92, 0.78, 0.32), stripe);
          d.emissive = vec3<f32>(0.05, 0.08, 0.12) * stripe;
          return d;
        }
      `,
    },
  );
  objects.push(
    {
      entityId: 1,
      meshKey: 'mesh:showcase-floor',
      materialKey: 'mat:show-standard',
      worldMatrix: makeTransformMatrix(0, 0, -0.8, 1, 1, 1, 0.1),
    },
    {
      entityId: 2,
      meshKey: 'mesh:quad',
      materialKey: 'mat:show-standard',
      // Mirrored negative-determinant transform (-0.85 on X)
      worldMatrix: makeTransformMatrix(-0.9, 0.2, 0.15, -0.85, 0.85, 1, 0.25),
    },
    {
      entityId: 3,
      meshKey: 'mesh:quad',
      materialKey: 'mat:show-custom-surface',
      worldMatrix: makeTransformMatrix(0.85, -0.15, 0.25, 0.9, 0.9, 1, -0.2),
    },
  );
  if (includeMaskedFallbackProp) {
    materials.push({
      key: 'mat:show-masked-prop',
      baseColor: [0.9, 0.3, 0.2, 1],
      alphaMode: 'mask',
      alphaCutoff: 0.5,
      baseColorTextureKey: 'tex:albedo-a',
    });
    objects.push({
      entityId: 4,
      meshKey: 'mesh:quad',
      materialKey: 'mat:show-masked-prop',
      worldMatrix: makeTransformMatrix(0, 0.6, 0.4, 0.45, 0.45, 1),
    });
  }
}

/**
 * Builds one of the 5 deterministic Unit 5 benchmark & parity scene descriptions.
 */
export function buildVisibilityBenchmarkWorkload(
  kind: VisibilityBenchmarkWorkloadKind,
  options: VisibilityBenchmarkWorkloadOptions = {},
): VisibilityBenchmarkWorkloadScene {
  const width = options.width ?? 128;
  const height = options.height ?? 128;
  const rand = createDeterministicPrng(options.seed ?? 0x5642_3236);
  const includeMasked = options.includeMaskedFallbackProp === true;

  const camPos: readonly [number, number, number] = [0, -0.45, 4.2];
  const camTarget: readonly [number, number, number] = [0, 0, 0];
  const view = new Float32Array(16);
  const proj = new Float32Array(16);
  const viewProj = new Float32Array(16);
  kernelMat4LookAt(camPos, camTarget, [0, 1, 0], view);
  kernelMat4Perspective((52 * Math.PI) / 180, width / Math.max(1, height), 0.1, 40, proj);
  kernelMat4Multiply(proj, view, viewProj);

  const lights: KernelStandardLightInput[] = [
    {
      kind: 'directional',
      direction: [0.32, -0.44, -0.84],
      color: [1.0, 0.96, 0.9],
      intensity: 2.6,
    },
    {
      kind: 'point',
      position: [-1.4, 1.2, 2.0],
      range: 9.0,
      color: [0.45, 0.72, 1.0],
      intensity: 3.2,
    },
  ];

  const textures: KernelStandardTextureInput[] = [];
  const meshes: KernelStandardMeshInput[] = [];
  const materials: KernelStandardMaterialInput[] = [];
  const objects: KernelStandardObjectInput[] = [];

  populateWorkloadContent(kind, rand, options, textures, meshes, materials, objects);

  return {
    kind,
    width,
    height,
    expectedViewEligible: !(kind === 'multi-material-showcase' && includeMasked),
    camera: { position: camPos, target: camTarget, view, proj, viewProj },
    lights,
    textures,
    meshes,
    materials,
    objects,
  };
}

/**
 * Builds all 5 deterministic Unit 5 benchmark & parity workload descriptions.
 */
export function buildVisibilityBenchmarkWorkloads(
  options: VisibilityBenchmarkWorkloadOptions = {},
): readonly VisibilityBenchmarkWorkloadScene[] {
  return VISIBILITY_BENCHMARK_WORKLOAD_KINDS.map((kind) =>
    buildVisibilityBenchmarkWorkload(kind, options),
  );
}
