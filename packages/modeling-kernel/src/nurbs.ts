import {
  ensureModelingKernelWasm,
  getModelingKernelWasm,
  type ModelingKernelWasmExports,
} from '@forgeax/modeling-kernel-wasm';
import { err, KernelError, type KernelResult, ok, readKernelError } from './result';

const textDecoder = new TextDecoder();

// ---- Wire Constants (matched with packages/modeling-kernel-wasm/src/nurbs.rs) ----

const CURVE_FLAG_HAS_WEIGHTS = 1 << 0;
const CURVE_FLAG_EXPLICIT_WEIGHTS_LEN = 1 << 1;

const SURFACE_FLAG_HAS_WEIGHTS = 1 << 0;
const SURFACE_FLAG_EXPLICIT_LENGTHS = 1 << 1;

const EVAL_MODE_CURVE_POINT = 0;
const EVAL_MODE_CURVE_DERIVATIVES = 1;
const EVAL_MODE_CURVE_CURVATURE = 2;
const EVAL_MODE_SURFACE_POINT = 3;
const EVAL_MODE_SURFACE_DERIVATIVES = 4;
const EVAL_MODE_SURFACE_CURVATURE = 5;
const EVAL_MODE_SURFACE_NORMAL_CURVATURE = 6;
const EVAL_MODE_BASIS_DERIVATIVES = 7;
const EVAL_FLAG_VALIDATE = 1 << 0;

const CURVE_OP_INSERT_KNOT = 0;
const CURVE_OP_SPLIT = 1;
const CURVE_OP_REFINE = 2;
const CURVE_OP_ELEVATE = 3;
const CURVE_OP_REMOVE_KNOT = 4;
const CURVE_OP_NORMALIZE = 5;
const CURVE_OP_COMPATIBLE = 6;

const SURFACE_OP_INSERT_KNOT = 0;
const SURFACE_OP_REFINE = 1;
const SURFACE_OP_ELEVATE = 2;
const SURFACE_OP_SPLIT = 3;
const SURFACE_OP_REVERSE = 4;
const SURFACE_OP_NORMALIZE = 5;
const SURFACE_OP_COMPATIBLE = 6;
const SURFACE_OP_TRANSPOSE = 7;
const SURFACE_OP_CONFORM = 8;
const SURFACE_OP_FRAME = 9;
const SURFACE_OP_EXTEND = 10;

const CONSTRUCT_OP_INTERPOLATE = 0;
const CONSTRUCT_OP_APPROXIMATE = 1;
const CONSTRUCT_OP_FIT_KNOTS = 2;
const CONSTRUCT_OP_LOFT_SURFACE = 3;
const CONSTRUCT_OP_INTERPOLATE_GRID = 4;
const CONSTRUCT_OP_NETWORK_SURFACE = 5;
const CONSTRUCT_OP_SOLVE_DENSE = 6;

const FIT_FLAG_HAS_DEGREE = 1 << 0;
const FIT_FLAG_NET_AUTO = 1 << 1;
const FIT_FLAG_HAS_MAX_ERROR = 1 << 2;
const FIT_FLAG_HAS_MAX_NET = 1 << 3;
const FIT_FLAG_HAS_FAIR = 1 << 4;
const FIT_FLAG_HAS_PARAM_KIND = 1 << 5;
const FIT_FLAG_HAS_PARAMETERS = 1 << 6;
const FIT_FLAG_HAS_BOUNDARY_U0 = 1 << 7;
const FIT_FLAG_HAS_BOUNDARY_U1 = 1 << 8;
const FIT_FLAG_HAS_BOUNDARY_V0 = 1 << 9;
const FIT_FLAG_HAS_BOUNDARY_V1 = 1 << 10;
const FIT_FLAG_RAGGED_GRID = 1 << 11;

const OFFSET_FLAG_HAS_TOLERANCE = 1 << 0;
const OFFSET_FLAG_HAS_MAX_NET = 1 << 1;

const SWEEP_FLAG_HAS_PARAMETERS = 1 << 0;
const SWEEP_FLAG_FRAME_UP = 1 << 1;
const SWEEP_FLAG_HAS_TOLERANCE = 1 << 2;
const SWEEP_FLAG_HAS_MAX_STATIONS = 1 << 3;
const SWEEP_FLAG_HAS_DEGREE = 1 << 4;

const BIRAIL_FLAG_HAS_PARAMETERS = 1 << 0;
const BIRAIL_FLAG_HAS_TOLERANCE = 1 << 1;
const BIRAIL_FLAG_HAS_MAX_STATIONS = 1 << 2;
const BIRAIL_FLAG_HAS_DEGREE = 1 << 3;

const NONE_U32 = 0xffff_ffff;

// ---- Shared Domain Types ----------------------------------------------------

export type RustNurbsVec3 = [number, number, number];
export type RustNurbsDirection = 'u' | 'v';
export type RustNurbsPatchSide = 'u0' | 'u1' | 'v0' | 'v1';
export type RustNurbsContinuity = 'G0' | 'G1' | 'G2' | 'G3';
export type RustNurbsParametrization = 'uniform' | 'chord' | 'centripetal';

export interface RustNurbsCurve {
  readonly degree: number;
  readonly points: readonly RustNurbsVec3[];
  readonly weights?: readonly number[];
  readonly knots: readonly number[];
}

export interface RustNurbsSurface {
  readonly degreeU: number;
  readonly degreeV: number;
  readonly points: readonly (readonly RustNurbsVec3[])[];
  readonly weights?: readonly (readonly number[])[];
  readonly knotsU: readonly number[];
  readonly knotsV: readonly number[];
}

export interface RustNurbsErrorPayload {
  readonly code: string;
  readonly message: string;
  readonly expected: string;
  readonly detail: Record<string, unknown>;
  readonly hint: string | null;
}

export type RustNurbsDomainOutcome<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: RustNurbsErrorPayload };

export interface RustNurbsCurveCurvature {
  readonly point: RustNurbsVec3;
  readonly tangent: RustNurbsVec3;
  readonly speed: number;
  readonly curvature: number;
  readonly binormal: RustNurbsVec3;
  readonly normal: RustNurbsVec3;
}

export interface RustNurbsSurfaceCurvature {
  readonly point: RustNurbsVec3;
  readonly su: RustNurbsVec3;
  readonly sv: RustNurbsVec3;
  readonly normal: RustNurbsVec3;
  readonly first: RustNurbsVec3;
  readonly second: RustNurbsVec3;
  readonly gaussian: number;
  readonly mean: number;
  readonly k1: number;
  readonly k2: number;
}

export interface RustNurbsBasisSample {
  readonly span: number;
  readonly ders: readonly (readonly number[])[];
}

export interface RustNurbsSurfaceFoot {
  readonly u: number;
  readonly v: number;
  readonly point: RustNurbsVec3;
  readonly distance: number;
}

export interface RustNurbsExtendOptions {
  readonly continuity?: RustNurbsContinuity;
}

export interface RustNurbsInterpolateOptions {
  readonly degree?: number;
  readonly parametrization?: RustNurbsParametrization;
  readonly parameters?: readonly number[];
}

export interface RustNurbsApproximateOptions extends RustNurbsInterpolateOptions {
  readonly controlPoints: number;
}

export interface RustNurbsLoftOptions {
  readonly degree?: number;
  readonly parametrization?: RustNurbsParametrization;
  readonly parameters?: readonly number[];
}

export interface RustNurbsInterpolateGridOptions {
  readonly degreeU?: number;
  readonly degreeV?: number;
  readonly parametrization?: RustNurbsParametrization;
}

export interface RustNurbsNetworkOptions {
  readonly degree?: number;
  readonly samples?: number;
  readonly tolerance?: number;
}

export interface RustNurbsFairing {
  readonly stretch?: number;
  readonly bend?: number;
  readonly rate?: number;
}

export interface RustNurbsFitBoundaries {
  readonly u0?: RustNurbsCurve;
  readonly u1?: RustNurbsCurve;
  readonly v0?: RustNurbsCurve;
  readonly v1?: RustNurbsCurve;
}

export interface RustNurbsFitParameters {
  readonly u: readonly number[];
  readonly v: readonly number[];
}

export interface RustNurbsFitSurfaceOptions {
  readonly degree?: readonly [number, number];
  readonly net: readonly [number, number] | 'auto';
  readonly maxError?: number;
  readonly maxNet?: readonly [number, number];
  readonly fair?: RustNurbsFairing;
  readonly boundaries?: RustNurbsFitBoundaries;
  readonly parametrization?: RustNurbsParametrization;
  readonly parameters?: RustNurbsFitParameters;
}

export interface RustNurbsFitMaxAt {
  readonly i: number;
  readonly j: number;
  readonly point: RustNurbsVec3;
}

export interface RustNurbsFitSurfaceResult {
  readonly surface: RustNurbsSurface;
  readonly rms: number;
  readonly max: number;
  readonly at: RustNurbsFitMaxAt;
  readonly net: readonly [number, number];
  readonly converged: boolean;
}

export interface RustNurbsFairSurfaceOptions {
  readonly fair: RustNurbsFairing;
  readonly keep?: 'boundary' | 'none';
}

export interface RustNurbsMatchOptions {
  readonly level: RustNurbsContinuity;
  readonly modify?: 'a' | 'both';
  readonly lockPosition?: boolean;
  readonly opposite?: RustNurbsContinuity | 'none' | null;
  readonly influence?: number;
  readonly scale?: 'fit' | 'ends';
}

export interface RustNurbsMatchResult {
  readonly a: RustNurbsSurface;
  readonly b: RustNurbsSurface;
  readonly rows: number;
}

export interface RustNurbsOffsetSurfaceOptions {
  readonly tolerance?: number;
  readonly maxNet?: readonly [number, number];
}

export interface RustNurbsOffsetSurfaceResult {
  readonly surface: RustNurbsSurface;
  readonly max: number;
  readonly rms: number;
  readonly net: readonly [number, number];
  readonly converged: boolean;
  readonly minRadius: number;
}

export interface RustNurbsSweepOptions {
  readonly parameters?: readonly number[];
  readonly frame?: 'rmf' | { readonly up: RustNurbsVec3 };
  readonly tolerance?: number;
  readonly maxStations?: number;
  readonly degree?: number;
}

export interface RustNurbsSweepResult {
  readonly surface: RustNurbsSurface;
  readonly stations: number;
  readonly deviation: number;
  readonly converged: boolean;
}

export interface RustNurbsBirailOptions {
  readonly parameters?: readonly number[];
  readonly tolerance?: number;
  readonly maxStations?: number;
  readonly degree?: number;
  readonly scale?: 'uniform' | 'width';
}

export interface RustNurbsBirailResult {
  readonly surface: RustNurbsSurface;
  readonly stations: number;
  readonly deviation: number;
  readonly converged: boolean;
  readonly railGap: readonly [number, number];
}

// ---- Low-Level WASM & Staging Helpers ---------------------------------------

function align8(n: number): number {
  return ((n + 7) & ~7) >>> 0;
}

function requireNurbsWasm(): KernelResult<ModelingKernelWasmExports> {
  try {
    ensureModelingKernelWasm();
  } catch (cause) {
    return err(new KernelError('kernel-capability-unavailable', 'backend', String(cause)));
  }
  const wasm = getModelingKernelWasm();
  if (wasm === undefined) {
    return err(
      new KernelError(
        'kernel-capability-unavailable',
        'backend',
        'Rust WASM modeling kernel is not initialized; call initModelingKernelWasmSync() first',
      ),
    );
  }
  return ok(wasm);
}

function stageBytes(wasm: ModelingKernelWasmExports, data: Uint8Array): number {
  if (data.byteLength === 0) return 0;
  const ptr = align8(wasm.mk_scratch_ensure(data.byteLength + 8));
  new Uint8Array(wasm.memory.buffer, ptr, data.byteLength).set(data);
  return ptr;
}

function readLastBlobBytes(wasm: ModelingKernelWasmExports): Uint8Array {
  const len = wasm.mk_last_blob_len();
  const ptr = wasm.mk_last_blob_ptr();
  return new Uint8Array(wasm.memory.buffer, ptr, len).slice();
}

function readLastBlobDomainError(wasm: ModelingKernelWasmExports): RustNurbsErrorPayload {
  const text = textDecoder.decode(readLastBlobBytes(wasm));
  return JSON.parse(text) as RustNurbsErrorPayload;
}

function invalidArgOutcome<T = never>(
  expected: string,
  detail: Record<string, unknown> = {},
): KernelResult<RustNurbsDomainOutcome<T>> {
  return ok({
    ok: false,
    error: {
      code: 'model-invalid-argument',
      message: expected,
      expected,
      detail,
      hint: null,
    },
  });
}

function isNonNegU32Int(v: number): boolean {
  return Number.isInteger(v) && v >= 0 && v <= 0xffff_ffff;
}

function encodeDir(dir: RustNurbsDirection): number | null {
  if (dir === 'u') return 0;
  if (dir === 'v') return 1;
  return null;
}

function encodeSide(side: RustNurbsPatchSide): number | null {
  if (side === 'u0') return 0;
  if (side === 'u1') return 1;
  if (side === 'v0') return 2;
  if (side === 'v1') return 3;
  return null;
}

function encodeContinuity(c: RustNurbsContinuity): number | null {
  if (c === 'G0') return 0;
  if (c === 'G1') return 1;
  if (c === 'G2') return 2;
  if (c === 'G3') return 3;
  return null;
}

function encodeParametrization(p: RustNurbsParametrization): number | null {
  if (p === 'uniform') return 0;
  if (p === 'chord') return 1;
  if (p === 'centripetal') return 2;
  return null;
}

function writeF64Array(dv: DataView, off: number, values: ArrayLike<number>): number {
  for (let i = 0; i < values.length; i++) {
    dv.setFloat64(off, values[i] as number, true);
    off += 8;
  }
  return off;
}

function writeP3Array(dv: DataView, off: number, pts: readonly RustNurbsVec3[]): number {
  for (let i = 0; i < pts.length; i++) {
    const p = pts[i] as RustNurbsVec3;
    dv.setFloat64(off, p[0], true);
    dv.setFloat64(off + 8, p[1], true);
    dv.setFloat64(off + 16, p[2], true);
    off += 24;
  }
  return off;
}

function concatPackets(parts: readonly Uint8Array[]): Uint8Array {
  let total = 0;
  for (let i = 0; i < parts.length; i++) {
    total += (parts[i] as Uint8Array).byteLength;
  }
  const out = new Uint8Array(total);
  let off = 0;
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i] as Uint8Array;
    out.set(part, off);
    off += part.byteLength;
  }
  return out;
}

function encodeGridPacket(rows: readonly (readonly RustNurbsVec3[])[]): {
  readonly ragged: boolean;
  readonly nRows: number;
  readonly nCols: number;
  readonly bytes: Uint8Array;
} {
  const nRows = rows.length;
  const nCols = rows[0]?.length ?? 0;
  let ragged = false;
  let totalPts = 0;
  for (let i = 0; i < nRows; i++) {
    const len = (rows[i] as readonly RustNurbsVec3[]).length;
    if (len !== nCols) ragged = true;
    totalPts += len;
  }
  if (!ragged) {
    const bytes = new Uint8Array(totalPts * 24);
    const dv = new DataView(bytes.buffer);
    let off = 0;
    for (let i = 0; i < nRows; i++) {
      off = writeP3Array(dv, off, rows[i] as readonly RustNurbsVec3[]);
    }
    return { ragged: false, nRows, nCols, bytes };
  }
  const headerLen = align8(nRows * 4);
  const bytes = new Uint8Array(headerLen + totalPts * 24);
  const dv = new DataView(bytes.buffer);
  for (let i = 0; i < nRows; i++) {
    dv.setUint32(i * 4, (rows[i] as readonly RustNurbsVec3[]).length >>> 0, true);
  }
  let off = headerLen;
  for (let i = 0; i < nRows; i++) {
    off = writeP3Array(dv, off, rows[i] as readonly RustNurbsVec3[]);
  }
  return { ragged: true, nRows, nCols, bytes };
}

// ---- Shared Compact Binary Curve / Surface Codec ----------------------------

/**
 * Encode a `RustNurbsCurve` into the compact little-endian 8-byte-aligned wire packet:
 * `[u32 degree, u32 nPts, u32 nKnots, u32 flags]` + `f64[3*nPts]` + optional `f64[nPts]` + `f64[nKnots]`.
 */
export function encodeNurbsCurvePacket(curve: RustNurbsCurve): Uint8Array {
  const nPts = curve.points.length;
  const nKnots = curve.knots.length;
  const weights = curve.weights;
  const hasWeights = weights !== undefined;
  const explicitWeightsLen = hasWeights && weights.length !== nPts;
  let flags = 0;
  if (hasWeights) flags |= CURVE_FLAG_HAS_WEIGHTS;
  if (explicitWeightsLen) flags |= CURVE_FLAG_EXPLICIT_WEIGHTS_LEN;

  const degU32 = isNonNegU32Int(curve.degree) ? curve.degree : 0;
  const wBytes = hasWeights ? (explicitWeightsLen ? 8 : 0) + weights.length * 8 : 0;
  const totalBytes = 16 + nPts * 24 + wBytes + nKnots * 8;
  const out = new Uint8Array(totalBytes);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, degU32 >>> 0, true);
  dv.setUint32(4, nPts >>> 0, true);
  dv.setUint32(8, nKnots >>> 0, true);
  dv.setUint32(12, flags >>> 0, true);
  let off = 16;
  off = writeP3Array(dv, off, curve.points);
  if (hasWeights) {
    if (explicitWeightsLen) {
      dv.setUint32(off, weights.length >>> 0, true);
      dv.setUint32(off + 4, 0, true);
      off += 8;
    }
    off = writeF64Array(dv, off, weights);
  }
  writeF64Array(dv, off, curve.knots);
  return out;
}

/** Decode a `RustNurbsCurve` from a compact binary packet starting at `offset` (default `0`). */
export function decodeNurbsCurvePacket(
  bytes: Uint8Array,
  offset = 0,
): { readonly curve: RustNurbsCurve; readonly nextOffset: number } {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const degree = dv.getUint32(offset, true);
  const nPts = dv.getUint32(offset + 4, true);
  const nKnots = dv.getUint32(offset + 8, true);
  const flags = dv.getUint32(offset + 12, true);
  let off = offset + 16;

  const points: RustNurbsVec3[] = new Array(nPts);
  for (let i = 0; i < nPts; i++) {
    points[i] = [
      dv.getFloat64(off, true),
      dv.getFloat64(off + 8, true),
      dv.getFloat64(off + 16, true),
    ];
    off += 24;
  }

  let weights: number[] | undefined;
  if ((flags & CURVE_FLAG_HAS_WEIGHTS) !== 0) {
    let nWeights = nPts;
    if ((flags & CURVE_FLAG_EXPLICIT_WEIGHTS_LEN) !== 0) {
      nWeights = dv.getUint32(off, true);
      off += 8;
    }
    weights = new Array(nWeights);
    for (let i = 0; i < nWeights; i++) {
      weights[i] = dv.getFloat64(off, true);
      off += 8;
    }
  }

  const knots: number[] = new Array(nKnots);
  for (let i = 0; i < nKnots; i++) {
    knots[i] = dv.getFloat64(off, true);
    off += 8;
  }

  const curve: RustNurbsCurve =
    weights !== undefined ? { degree, points, weights, knots } : { degree, points, knots };
  return { curve, nextOffset: off };
}

/**
 * Encode a `RustNurbsSurface` into the compact little-endian 8-byte-aligned wire packet:
 * `[u32 degU, u32 degV, u32 nu, u32 nv, u32 nKu, u32 nKv, u32 flags, u32 pad]`
 * + `f64[3*nu*nv]` + optional `f64[nu*nv]` + `f64[nKu]` + `f64[nKv]`.
 */
export function encodeNurbsSurfacePacket(surface: RustNurbsSurface): Uint8Array {
  const nu = surface.points.length;
  const nv = surface.points[0]?.length ?? 0;
  let totalPts = 0;
  let raggedPts = false;
  for (let i = 0; i < nu; i++) {
    const len = (surface.points[i] as readonly RustNurbsVec3[]).length;
    if (len !== nv) raggedPts = true;
    totalPts += len;
  }

  const weights = surface.weights;
  const hasWeights = weights !== undefined;
  let totalWeights = 0;
  let raggedWeights = false;
  if (hasWeights) {
    if (weights.length !== nu) raggedWeights = true;
    for (let i = 0; i < weights.length; i++) {
      const len = (weights[i] as readonly number[]).length;
      if (len !== nv) raggedWeights = true;
      totalWeights += len;
    }
  }

  const explicit = raggedPts || raggedWeights;
  let flags = 0;
  if (hasWeights) flags |= SURFACE_FLAG_HAS_WEIGHTS;
  if (explicit) flags |= SURFACE_FLAG_EXPLICIT_LENGTHS;

  const degU = isNonNegU32Int(surface.degreeU) ? surface.degreeU : 0;
  const degV = isNonNegU32Int(surface.degreeV) ? surface.degreeV : 0;
  const nKu = surface.knotsU.length;
  const nKv = surface.knotsV.length;

  const totalBytes =
    32 + (explicit ? 8 : 0) + totalPts * 24 + (hasWeights ? totalWeights * 8 : 0) + (nKu + nKv) * 8;
  const out = new Uint8Array(totalBytes);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, degU >>> 0, true);
  dv.setUint32(4, degV >>> 0, true);
  dv.setUint32(8, nu >>> 0, true);
  dv.setUint32(12, nv >>> 0, true);
  dv.setUint32(16, nKu >>> 0, true);
  dv.setUint32(20, nKv >>> 0, true);
  dv.setUint32(24, flags >>> 0, true);
  dv.setUint32(28, 0, true);

  let off = 32;
  if (explicit) {
    dv.setUint32(off, totalPts >>> 0, true);
    dv.setUint32(off + 4, totalWeights >>> 0, true);
    off += 8;
  }
  for (let i = 0; i < nu; i++) {
    off = writeP3Array(dv, off, surface.points[i] as readonly RustNurbsVec3[]);
  }
  if (hasWeights) {
    for (let i = 0; i < weights.length; i++) {
      off = writeF64Array(dv, off, weights[i] as readonly number[]);
    }
  }
  off = writeF64Array(dv, off, surface.knotsU);
  writeF64Array(dv, off, surface.knotsV);
  return out;
}

/** Decode a `RustNurbsSurface` from a compact binary packet starting at `offset` (default `0`). */
export function decodeNurbsSurfacePacket(
  bytes: Uint8Array,
  offset = 0,
): { readonly surface: RustNurbsSurface; readonly nextOffset: number } {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const degreeU = dv.getUint32(offset, true);
  const degreeV = dv.getUint32(offset + 4, true);
  const nu = dv.getUint32(offset + 8, true);
  const nv = dv.getUint32(offset + 12, true);
  const nKu = dv.getUint32(offset + 16, true);
  const nKv = dv.getUint32(offset + 20, true);
  const flags = dv.getUint32(offset + 24, true);
  let off = offset + 32;

  let totalPts = nu * nv;
  let totalWeights = totalPts;
  if ((flags & SURFACE_FLAG_EXPLICIT_LENGTHS) !== 0) {
    totalPts = dv.getUint32(off, true);
    totalWeights = dv.getUint32(off + 4, true);
    off += 8;
  }

  const points: RustNurbsVec3[][] = new Array(nu);
  let consumed = 0;
  for (let i = 0; i < nu; i++) {
    const rowLen = Math.min(nv, Math.max(0, totalPts - consumed));
    const row: RustNurbsVec3[] = new Array(rowLen);
    for (let j = 0; j < rowLen; j++) {
      row[j] = [
        dv.getFloat64(off, true),
        dv.getFloat64(off + 8, true),
        dv.getFloat64(off + 16, true),
      ];
      off += 24;
    }
    consumed += rowLen;
    points[i] = row;
  }
  if (consumed < totalPts) {
    off += (totalPts - consumed) * 24;
  }

  let weights: number[][] | undefined;
  if ((flags & SURFACE_FLAG_HAS_WEIGHTS) !== 0) {
    weights = new Array(nu);
    let wConsumed = 0;
    for (let i = 0; i < nu; i++) {
      const rowLen = Math.min(nv, Math.max(0, totalWeights - wConsumed));
      const row: number[] = new Array(rowLen);
      for (let j = 0; j < rowLen; j++) {
        row[j] = dv.getFloat64(off, true);
        off += 8;
      }
      wConsumed += rowLen;
      weights[i] = row;
    }
    if (wConsumed < totalWeights) {
      off += (totalWeights - wConsumed) * 8;
    }
  }

  const knotsU: number[] = new Array(nKu);
  for (let i = 0; i < nKu; i++) {
    knotsU[i] = dv.getFloat64(off, true);
    off += 8;
  }
  const knotsV: number[] = new Array(nKv);
  for (let i = 0; i < nKv; i++) {
    knotsV[i] = dv.getFloat64(off, true);
    off += 8;
  }

  const surface: RustNurbsSurface =
    weights !== undefined
      ? { degreeU, degreeV, points, weights, knotsU, knotsV }
      : { degreeU, degreeV, points, knotsU, knotsV };
  return { surface, nextOffset: off };
}

function decodeFootArray(raw: Uint8Array, count: number): readonly RustNurbsSurfaceFoot[] {
  const f64 = new Float64Array(raw.buffer, raw.byteOffset, count * 6);
  const out: RustNurbsSurfaceFoot[] = new Array(count);
  for (let i = 0; i < count; i++) {
    const b = i * 6;
    out[i] = {
      u: f64[b] as number,
      v: f64[b + 1] as number,
      point: [f64[b + 2] as number, f64[b + 3] as number, f64[b + 4] as number],
      distance: f64[b + 5] as number,
    };
  }
  return out;
}

// ---- 1. Validation & Batch Evaluation ---------------------------------------

/** Validate a NURBS curve's degree, knots, control points, and weights in Rust/WASM. */
export function rustNurbsCheckCurve(
  curve: RustNurbsCurve,
): KernelResult<RustNurbsDomainOutcome<void>> {
  if (!isNonNegU32Int(curve.degree)) {
    return invalidArgOutcome('curve degree is an integer >= 1', { degree: curve.degree });
  }
  const loaded = requireNurbsWasm();
  if (!loaded.ok) return loaded;
  const wasm = loaded.value;
  const packet = encodeNurbsCurvePacket(curve);
  const ptr = stageBytes(wasm, packet);
  const status = wasm.mk_nurbs_check_curve(ptr, packet.byteLength);
  if (status < 0) return err(readKernelError(wasm));
  if (status === 1) return ok({ ok: false, error: readLastBlobDomainError(wasm) });
  return ok({ ok: true, value: undefined });
}

/** Validate a NURBS surface's dimensions, degrees, knots, points, and weights in Rust/WASM. */
export function rustNurbsCheckSurface(
  surface: RustNurbsSurface,
): KernelResult<RustNurbsDomainOutcome<void>> {
  if (!isNonNegU32Int(surface.degreeU)) {
    return invalidArgOutcome('surface u degree is an integer >= 1', { degree: surface.degreeU });
  }
  if (!isNonNegU32Int(surface.degreeV)) {
    return invalidArgOutcome('surface v degree is an integer >= 1', { degree: surface.degreeV });
  }
  const loaded = requireNurbsWasm();
  if (!loaded.ok) return loaded;
  const wasm = loaded.value;
  const packet = encodeNurbsSurfacePacket(surface);
  const ptr = stageBytes(wasm, packet);
  const status = wasm.mk_nurbs_check_surface(ptr, packet.byteLength);
  if (status < 0) return err(readKernelError(wasm));
  if (status === 1) return ok({ ok: false, error: readLastBlobDomainError(wasm) });
  return ok({ ok: true, value: undefined });
}

function runEvalBatchRaw(
  wasm: ModelingKernelWasmExports,
  mode: number,
  order: number,
  count: number,
  validate: boolean,
  body: Uint8Array,
): KernelResult<RustNurbsDomainOutcome<Float64Array>> {
  const header = new Uint8Array(16);
  const dv = new DataView(header.buffer);
  dv.setUint32(0, mode >>> 0, true);
  dv.setUint32(4, order >>> 0, true);
  dv.setUint32(8, count >>> 0, true);
  dv.setUint32(12, validate ? EVAL_FLAG_VALIDATE : 0, true);
  const packet = concatPackets([header, body]);
  const ptr = stageBytes(wasm, packet);
  const status = wasm.mk_nurbs_eval_batch(ptr, packet.byteLength);
  if (status < 0) return err(readKernelError(wasm));
  if (status === 1) return ok({ ok: false, error: readLastBlobDomainError(wasm) });
  const raw = readLastBlobBytes(wasm);
  return ok({
    ok: true,
    value: new Float64Array(raw.buffer, raw.byteOffset, raw.byteLength >> 3),
  });
}

/** Batch evaluate points on a NURBS curve; returns flat `Float64Array` of length `3 * params.length`. */
export function rustNurbsCurvePoints(
  curve: RustNurbsCurve,
  params: ArrayLike<number>,
  validate = false,
): KernelResult<RustNurbsDomainOutcome<Float64Array>> {
  const loaded = requireNurbsWasm();
  if (!loaded.ok) return loaded;
  const curveBytes = encodeNurbsCurvePacket(curve);
  const pBytes = new Uint8Array(params.length * 8);
  writeF64Array(new DataView(pBytes.buffer), 0, params);
  return runEvalBatchRaw(
    loaded.value,
    EVAL_MODE_CURVE_POINT,
    0,
    params.length,
    validate,
    concatPackets([curveBytes, pBytes]),
  );
}

/** Evaluate a single point on a NURBS curve at parameter `t`. */
export function rustNurbsCurvePoint(
  curve: RustNurbsCurve,
  t: number,
  validate = false,
): KernelResult<RustNurbsDomainOutcome<RustNurbsVec3>> {
  const res = rustNurbsCurvePoints(curve, [t], validate);
  if (!res.ok) return res;
  if (!res.value.ok) return ok(res.value);
  const f = res.value.value;
  return ok({ ok: true, value: [f[0] as number, f[1] as number, f[2] as number] });
}

/** Batch evaluate curve derivatives up to `order`; returns flat `Float64Array` (`count * (order + 1) * 3`). */
export function rustNurbsCurveDerivativesBatch(
  curve: RustNurbsCurve,
  params: ArrayLike<number>,
  order = 1,
  validate = false,
): KernelResult<RustNurbsDomainOutcome<Float64Array>> {
  if (!isNonNegU32Int(order)) {
    return invalidArgOutcome('order is an integer >= 0', { order });
  }
  const loaded = requireNurbsWasm();
  if (!loaded.ok) return loaded;
  const curveBytes = encodeNurbsCurvePacket(curve);
  const pBytes = new Uint8Array(params.length * 8);
  writeF64Array(new DataView(pBytes.buffer), 0, params);
  return runEvalBatchRaw(
    loaded.value,
    EVAL_MODE_CURVE_DERIVATIVES,
    order,
    params.length,
    validate,
    concatPackets([curveBytes, pBytes]),
  );
}

/** Evaluate curve point and derivatives up to `order` at parameter `t`. */
export function rustNurbsCurveDerivatives(
  curve: RustNurbsCurve,
  t: number,
  order = 1,
  validate = false,
): KernelResult<RustNurbsDomainOutcome<readonly RustNurbsVec3[]>> {
  const res = rustNurbsCurveDerivativesBatch(curve, [t], order, validate);
  if (!res.ok) return res;
  if (!res.value.ok) return ok(res.value);
  const f = res.value.value;
  const out: RustNurbsVec3[] = new Array(order + 1);
  for (let k = 0; k <= order; k++) {
    out[k] = [f[3 * k] as number, f[3 * k + 1] as number, f[3 * k + 2] as number];
  }
  return ok({ ok: true, value: out });
}

/** Batch evaluate Frenet curvature quantities along a NURBS curve. */
export function rustNurbsCurveCurvatureBatch(
  curve: RustNurbsCurve,
  params: ArrayLike<number>,
  validate = false,
): KernelResult<RustNurbsDomainOutcome<readonly RustNurbsCurveCurvature[]>> {
  const loaded = requireNurbsWasm();
  if (!loaded.ok) return loaded;
  const curveBytes = encodeNurbsCurvePacket(curve);
  const pBytes = new Uint8Array(params.length * 8);
  writeF64Array(new DataView(pBytes.buffer), 0, params);
  const res = runEvalBatchRaw(
    loaded.value,
    EVAL_MODE_CURVE_CURVATURE,
    2,
    params.length,
    validate,
    concatPackets([curveBytes, pBytes]),
  );
  if (!res.ok) return res;
  if (!res.value.ok) return ok(res.value);
  const f = res.value.value;
  const out: RustNurbsCurveCurvature[] = new Array(params.length);
  for (let i = 0; i < params.length; i++) {
    const b = i * 14;
    out[i] = {
      point: [f[b] as number, f[b + 1] as number, f[b + 2] as number],
      tangent: [f[b + 3] as number, f[b + 4] as number, f[b + 5] as number],
      speed: f[b + 6] as number,
      curvature: f[b + 7] as number,
      binormal: [f[b + 8] as number, f[b + 9] as number, f[b + 10] as number],
      normal: [f[b + 11] as number, f[b + 12] as number, f[b + 13] as number],
    };
  }
  return ok({ ok: true, value: out });
}

/** Evaluate Frenet curvature quantities on a NURBS curve at parameter `t`. */
export function rustNurbsCurveCurvature(
  curve: RustNurbsCurve,
  t: number,
  validate = false,
): KernelResult<RustNurbsDomainOutcome<RustNurbsCurveCurvature>> {
  const res = rustNurbsCurveCurvatureBatch(curve, [t], validate);
  if (!res.ok) return res;
  if (!res.value.ok) return ok(res.value);
  return ok({ ok: true, value: res.value.value[0] as RustNurbsCurveCurvature });
}

/** Batch evaluate points on a NURBS surface (`uvs` is flat `[u0, v0, u1, v1, ...]`). */
export function rustNurbsSurfacePoints(
  surface: RustNurbsSurface,
  uvs: ArrayLike<number>,
  validate = false,
): KernelResult<RustNurbsDomainOutcome<Float64Array>> {
  if (uvs.length % 2 !== 0) {
    return err(new KernelError('kernel-invalid-value', 'uvs', 'uvs length must be even'));
  }
  const loaded = requireNurbsWasm();
  if (!loaded.ok) return loaded;
  const surfBytes = encodeNurbsSurfacePacket(surface);
  const uvBytes = new Uint8Array(uvs.length * 8);
  writeF64Array(new DataView(uvBytes.buffer), 0, uvs);
  return runEvalBatchRaw(
    loaded.value,
    EVAL_MODE_SURFACE_POINT,
    0,
    uvs.length >> 1,
    validate,
    concatPackets([surfBytes, uvBytes]),
  );
}

/** Evaluate a single point on a NURBS surface at `(u, v)`. */
export function rustNurbsSurfacePoint(
  surface: RustNurbsSurface,
  u: number,
  v: number,
  validate = false,
): KernelResult<RustNurbsDomainOutcome<RustNurbsVec3>> {
  const res = rustNurbsSurfacePoints(surface, [u, v], validate);
  if (!res.ok) return res;
  if (!res.value.ok) return ok(res.value);
  const f = res.value.value;
  return ok({ ok: true, value: [f[0] as number, f[1] as number, f[2] as number] });
}

/**
 * Batch evaluate partial surface derivatives `k + l <= order` (`uvs` is flat `[u0, v0, ...]`).
 * Returns flat `Float64Array` with `((order + 1) * (order + 2) / 2) * 3` floats per `(u, v)`.
 */
export function rustNurbsSurfaceDerivativesBatch(
  surface: RustNurbsSurface,
  uvs: ArrayLike<number>,
  order = 1,
  validate = false,
): KernelResult<RustNurbsDomainOutcome<Float64Array>> {
  if (!isNonNegU32Int(order)) {
    return invalidArgOutcome('order is an integer >= 0', { order });
  }
  if (uvs.length % 2 !== 0) {
    return err(new KernelError('kernel-invalid-value', 'uvs', 'uvs length must be even'));
  }
  const loaded = requireNurbsWasm();
  if (!loaded.ok) return loaded;
  const surfBytes = encodeNurbsSurfacePacket(surface);
  const uvBytes = new Uint8Array(uvs.length * 8);
  writeF64Array(new DataView(uvBytes.buffer), 0, uvs);
  return runEvalBatchRaw(
    loaded.value,
    EVAL_MODE_SURFACE_DERIVATIVES,
    order,
    uvs.length >> 1,
    validate,
    concatPackets([surfBytes, uvBytes]),
  );
}

/** Evaluate surface partial derivatives `out[k][l]` (`k + l <= order`) at `(u, v)`. */
export function rustNurbsSurfaceDerivatives(
  surface: RustNurbsSurface,
  u: number,
  v: number,
  order = 1,
  validate = false,
): KernelResult<RustNurbsDomainOutcome<readonly (readonly RustNurbsVec3[])[]>> {
  const res = rustNurbsSurfaceDerivativesBatch(surface, [u, v], order, validate);
  if (!res.ok) return res;
  if (!res.value.ok) return ok(res.value);
  const f = res.value.value;
  const out: RustNurbsVec3[][] = new Array(order + 1);
  let idx = 0;
  for (let k = 0; k <= order; k++) {
    const row: RustNurbsVec3[] = new Array(order - k + 1);
    for (let l = 0; l <= order - k; l++) {
      row[l] = [f[idx] as number, f[idx + 1] as number, f[idx + 2] as number];
      idx += 3;
    }
    out[k] = row;
  }
  return ok({ ok: true, value: out });
}

/** Batch evaluate first/second fundamental forms and curvatures (`null` at singular points). */
export function rustNurbsSurfaceCurvatureBatch(
  surface: RustNurbsSurface,
  uvs: ArrayLike<number>,
  validate = false,
): KernelResult<RustNurbsDomainOutcome<readonly (RustNurbsSurfaceCurvature | null)[]>> {
  if (uvs.length % 2 !== 0) {
    return err(new KernelError('kernel-invalid-value', 'uvs', 'uvs length must be even'));
  }
  const loaded = requireNurbsWasm();
  if (!loaded.ok) return loaded;
  const surfBytes = encodeNurbsSurfacePacket(surface);
  const uvBytes = new Uint8Array(uvs.length * 8);
  writeF64Array(new DataView(uvBytes.buffer), 0, uvs);
  const count = uvs.length >> 1;
  const res = runEvalBatchRaw(
    loaded.value,
    EVAL_MODE_SURFACE_CURVATURE,
    2,
    count,
    validate,
    concatPackets([surfBytes, uvBytes]),
  );
  if (!res.ok) return res;
  if (!res.value.ok) return ok(res.value);
  const f = res.value.value;
  const out: (RustNurbsSurfaceCurvature | null)[] = new Array(count);
  for (let i = 0; i < count; i++) {
    const b = i * 23;
    if ((f[b] as number) === 0) {
      out[i] = null;
    } else {
      out[i] = {
        point: [f[b + 1] as number, f[b + 2] as number, f[b + 3] as number],
        su: [f[b + 4] as number, f[b + 5] as number, f[b + 6] as number],
        sv: [f[b + 7] as number, f[b + 8] as number, f[b + 9] as number],
        normal: [f[b + 10] as number, f[b + 11] as number, f[b + 12] as number],
        first: [f[b + 13] as number, f[b + 14] as number, f[b + 15] as number],
        second: [f[b + 16] as number, f[b + 17] as number, f[b + 18] as number],
        gaussian: f[b + 19] as number,
        mean: f[b + 20] as number,
        k1: f[b + 21] as number,
        k2: f[b + 22] as number,
      };
    }
  }
  return ok({ ok: true, value: out });
}

/** Evaluate surface differential geometry curvature at `(u, v)` (`null` if singular). */
export function rustNurbsSurfaceCurvature(
  surface: RustNurbsSurface,
  u: number,
  v: number,
  validate = false,
): KernelResult<RustNurbsDomainOutcome<RustNurbsSurfaceCurvature | null>> {
  const res = rustNurbsSurfaceCurvatureBatch(surface, [u, v], validate);
  if (!res.ok) return res;
  if (!res.value.ok) return ok(res.value);
  return ok({ ok: true, value: res.value.value[0] ?? null });
}

/** Batch evaluate normal curvature (`queries` is flat `[u, v, wx, wy, wz, ...]`). */
export function rustNurbsSurfaceNormalCurvatureBatch(
  surface: RustNurbsSurface,
  queries: ArrayLike<number>,
  validate = false,
): KernelResult<RustNurbsDomainOutcome<readonly (number | null)[]>> {
  if (queries.length % 5 !== 0) {
    return err(
      new KernelError('kernel-invalid-value', 'queries', 'queries length must be a multiple of 5'),
    );
  }
  const loaded = requireNurbsWasm();
  if (!loaded.ok) return loaded;
  const surfBytes = encodeNurbsSurfacePacket(surface);
  const qBytes = new Uint8Array(queries.length * 8);
  writeF64Array(new DataView(qBytes.buffer), 0, queries);
  const count = queries.length / 5;
  const res = runEvalBatchRaw(
    loaded.value,
    EVAL_MODE_SURFACE_NORMAL_CURVATURE,
    2,
    count,
    validate,
    concatPackets([surfBytes, qBytes]),
  );
  if (!res.ok) return res;
  if (!res.value.ok) return ok(res.value);
  const f = res.value.value;
  const out: (number | null)[] = new Array(count);
  for (let i = 0; i < count; i++) {
    out[i] = (f[2 * i] as number) === 0 ? null : (f[2 * i + 1] as number);
  }
  return ok({ ok: true, value: out });
}

/** Batch evaluate knot spans and B-spline basis functions/derivatives up to `order`. */
export function rustNurbsBasisDerivativesBatch(
  controlCount: number,
  degree: number,
  knots: ArrayLike<number>,
  params: ArrayLike<number>,
  order = 0,
  validate = false,
): KernelResult<RustNurbsDomainOutcome<readonly RustNurbsBasisSample[]>> {
  if (!isNonNegU32Int(controlCount) || !isNonNegU32Int(degree) || !isNonNegU32Int(order)) {
    return invalidArgOutcome('controlCount, degree, and order are non-negative integers', {
      controlCount,
      degree,
      order,
    });
  }
  const loaded = requireNurbsWasm();
  if (!loaded.ok) return loaded;
  const body = new Uint8Array(16 + (knots.length + params.length) * 8);
  const dv = new DataView(body.buffer);
  dv.setUint32(0, controlCount >>> 0, true);
  dv.setUint32(4, degree >>> 0, true);
  dv.setUint32(8, knots.length >>> 0, true);
  dv.setUint32(12, 0, true);
  let off = 16;
  off = writeF64Array(dv, off, knots);
  writeF64Array(dv, off, params);

  const res = runEvalBatchRaw(
    loaded.value,
    EVAL_MODE_BASIS_DERIVATIVES,
    order,
    params.length,
    validate,
    body,
  );
  if (!res.ok) return res;
  if (!res.value.ok) return ok(res.value);
  const f = res.value.value;
  const rowLen = degree + 1;
  const per = 1 + (order + 1) * rowLen;
  const out: RustNurbsBasisSample[] = new Array(params.length);
  for (let i = 0; i < params.length; i++) {
    const base = i * per;
    const span = f[base] as number;
    const ders: number[][] = new Array(order + 1);
    for (let d = 0; d <= order; d++) {
      const row: number[] = new Array(rowLen);
      const rOff = base + 1 + d * rowLen;
      for (let j = 0; j < rowLen; j++) {
        row[j] = f[rOff + j] as number;
      }
      ders[d] = row;
    }
    out[i] = { span, ders };
  }
  return ok({ ok: true, value: out });
}

// ---- 2. Arena-Managed SurfaceLocator & One-Shot Closest ---------------------

const locatorLeakRegistry =
  typeof FinalizationRegistry !== 'undefined'
    ? new FinalizationRegistry<{ wasm: ModelingKernelWasmExports; handle: bigint }>((entry) => {
        entry.wasm.mk_nurbs_locator_free(entry.handle);
      })
    : undefined;

function disposedLocatorError(): KernelResult<never> {
  return err(
    new KernelError('kernel-invalid-handle', 'handle', 'RustSurfaceLocator has been disposed'),
  );
}

/** Arena-managed Rust `SurfaceLocator` retaining an owned surface and its pre-sampled grid. */
export class RustSurfaceLocator {
  private handle: bigint;
  private disposed = false;

  constructor(
    private readonly wasm: ModelingKernelWasmExports,
    handle: bigint,
  ) {
    this.handle = handle;
    locatorLeakRegistry?.register(this, { wasm, handle }, this);
  }

  get rawHandle(): bigint {
    return this.handle;
  }

  get isDisposed(): boolean {
    return this.disposed;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    locatorLeakRegistry?.unregister(this);
    this.wasm.mk_nurbs_locator_free(this.handle);
    this.handle = 0n;
  }

  [Symbol.dispose](): void {
    this.dispose();
  }

  /** Locate the closest surface point to a single 3D query point. */
  locate(point: RustNurbsVec3): KernelResult<RustNurbsSurfaceFoot> {
    const res = this.locateBatch([point[0], point[1], point[2]]);
    if (!res.ok) return res;
    return ok(res.value[0] as RustNurbsSurfaceFoot);
  }

  /** Batch locate `points.length / 3` 3D query points (`[x0, y0, z0, ...]`). */
  locateBatch(points: ArrayLike<number>): KernelResult<readonly RustNurbsSurfaceFoot[]> {
    if (this.disposed) return disposedLocatorError();
    if (points.length % 3 !== 0) {
      return err(
        new KernelError('kernel-invalid-value', 'points', 'points length must be a multiple of 3'),
      );
    }
    const count = points.length / 3;
    const pBytes = new Uint8Array(points.length * 8);
    writeF64Array(new DataView(pBytes.buffer), 0, points);
    const ptr = stageBytes(this.wasm, pBytes);
    const status = this.wasm.mk_nurbs_locator_locate(this.handle, ptr, count >>> 0);
    if (status < 0) return err(readKernelError(this.wasm));
    return ok(decodeFootArray(readLastBlobBytes(this.wasm), count));
  }
}

/** Build a retained `RustSurfaceLocator` (`samples = 0` or omitted uses default `24` -> `25 x 25` grid). */
export function createRustSurfaceLocator(
  surface: RustNurbsSurface,
  samples = 0,
): KernelResult<RustNurbsDomainOutcome<RustSurfaceLocator>> {
  if (!isNonNegU32Int(samples)) {
    return invalidArgOutcome('samples is an integer >= 0', { samples });
  }
  const loaded = requireNurbsWasm();
  if (!loaded.ok) return loaded;
  const wasm = loaded.value;
  const packet = encodeNurbsSurfacePacket(surface);
  const ptr = stageBytes(wasm, packet);
  const handle = wasm.mk_nurbs_locator_create(ptr, packet.byteLength, samples >>> 0);
  if (handle === 0n) {
    if (wasm.mk_last_blob_len() > 0) {
      return ok({ ok: false, error: readLastBlobDomainError(wasm) });
    }
    return err(readKernelError(wasm));
  }
  return ok({ ok: true, value: new RustSurfaceLocator(wasm, handle) });
}

/** One-shot batch closest-point query on a NURBS surface (`points` is flat `[x0, y0, z0, ...]`). */
export function rustNurbsSurfaceClosestBatch(
  surface: RustNurbsSurface,
  points: ArrayLike<number>,
  samples = 0,
): KernelResult<RustNurbsDomainOutcome<readonly RustNurbsSurfaceFoot[]>> {
  if (!isNonNegU32Int(samples)) {
    return invalidArgOutcome('samples is an integer >= 0', { samples });
  }
  if (points.length % 3 !== 0) {
    return err(
      new KernelError('kernel-invalid-value', 'points', 'points length must be a multiple of 3'),
    );
  }
  const loaded = requireNurbsWasm();
  if (!loaded.ok) return loaded;
  const wasm = loaded.value;
  const count = points.length / 3;
  const hdr = new Uint8Array(8);
  const dv = new DataView(hdr.buffer);
  dv.setUint32(0, samples >>> 0, true);
  dv.setUint32(4, count >>> 0, true);
  const surfBytes = encodeNurbsSurfacePacket(surface);
  const pBytes = new Uint8Array(points.length * 8);
  writeF64Array(new DataView(pBytes.buffer), 0, points);

  const packet = concatPackets([hdr, surfBytes, pBytes]);
  const ptr = stageBytes(wasm, packet);
  const status = wasm.mk_nurbs_surface_closest(ptr, packet.byteLength);
  if (status < 0) return err(readKernelError(wasm));
  if (status === 1) return ok({ ok: false, error: readLastBlobDomainError(wasm) });
  return ok({ ok: true, value: decodeFootArray(readLastBlobBytes(wasm), count) });
}

/** One-shot closest-point query on a NURBS surface for a single 3D point. */
export function rustNurbsSurfaceClosest(
  surface: RustNurbsSurface,
  point: RustNurbsVec3,
  samples = 0,
): KernelResult<RustNurbsDomainOutcome<RustNurbsSurfaceFoot>> {
  const res = rustNurbsSurfaceClosestBatch(surface, [point[0], point[1], point[2]], samples);
  if (!res.ok) return res;
  if (!res.value.ok) return ok(res.value);
  return ok({ ok: true, value: res.value.value[0] as RustNurbsSurfaceFoot });
}

// ---- 3. Curve Algebra Wrappers ----------------------------------------------

function runCurveOpRaw(
  opId: number,
  packet: Uint8Array,
): KernelResult<RustNurbsDomainOutcome<Uint8Array>> {
  const loaded = requireNurbsWasm();
  if (!loaded.ok) return loaded;
  const wasm = loaded.value;
  const ptr = stageBytes(wasm, packet);
  const status = wasm.mk_nurbs_curve_op(opId >>> 0, ptr, packet.byteLength);
  if (status < 0) return err(readKernelError(wasm));
  if (status === 1) return ok({ ok: false, error: readLastBlobDomainError(wasm) });
  return ok({ ok: true, value: readLastBlobBytes(wasm) });
}

/** Insert knot `t` up to `times` times into `curve` (A5.1). */
export function rustNurbsInsertKnot(
  curve: RustNurbsCurve,
  t: number,
  times = 1,
): KernelResult<RustNurbsDomainOutcome<RustNurbsCurve>> {
  if (!isNonNegU32Int(times)) {
    return invalidArgOutcome('times is an integer >= 0', { times });
  }
  const hdr = new Uint8Array(16);
  const dv = new DataView(hdr.buffer);
  dv.setUint32(0, times >>> 0, true);
  dv.setUint32(4, 0, true);
  dv.setFloat64(8, t, true);
  const res = runCurveOpRaw(
    CURVE_OP_INSERT_KNOT,
    concatPackets([hdr, encodeNurbsCurvePacket(curve)]),
  );
  if (!res.ok) return res;
  if (!res.value.ok) return ok(res.value);
  return ok({ ok: true, value: decodeNurbsCurvePacket(res.value.value).curve });
}

/** Split `curve` at `t` strictly inside its parameter domain into `[before, after]`. */
export function rustNurbsSplitCurve(
  curve: RustNurbsCurve,
  t: number,
): KernelResult<RustNurbsDomainOutcome<readonly [RustNurbsCurve, RustNurbsCurve]>> {
  const hdr = new Uint8Array(8);
  new DataView(hdr.buffer).setFloat64(0, t, true);
  const res = runCurveOpRaw(CURVE_OP_SPLIT, concatPackets([hdr, encodeNurbsCurvePacket(curve)]));
  if (!res.ok) return res;
  if (!res.value.ok) return ok(res.value);
  const raw = res.value.value;
  const first = decodeNurbsCurvePacket(raw, 0);
  const second = decodeNurbsCurvePacket(raw, first.nextOffset);
  return ok({ ok: true, value: [first.curve, second.curve] });
}

/** Refine `curve` by inserting every missing knot of `knots`. */
export function rustNurbsRefineCurve(
  curve: RustNurbsCurve,
  knots: ArrayLike<number>,
): KernelResult<RustNurbsDomainOutcome<RustNurbsCurve>> {
  const hdr = new Uint8Array(8 + knots.length * 8);
  const dv = new DataView(hdr.buffer);
  dv.setUint32(0, knots.length >>> 0, true);
  dv.setUint32(4, 0, true);
  writeF64Array(dv, 8, knots);
  const res = runCurveOpRaw(CURVE_OP_REFINE, concatPackets([hdr, encodeNurbsCurvePacket(curve)]));
  if (!res.ok) return res;
  if (!res.value.ok) return ok(res.value);
  return ok({ ok: true, value: decodeNurbsCurvePacket(res.value.value).curve });
}

/** Elevate the degree of `curve` by `by` exactly (A5.9). */
export function rustNurbsElevateCurve(
  curve: RustNurbsCurve,
  by = 1,
): KernelResult<RustNurbsDomainOutcome<RustNurbsCurve>> {
  if (!isNonNegU32Int(by)) {
    return invalidArgOutcome('by is an integer >= 0', { by });
  }
  const hdr = new Uint8Array(8);
  const dv = new DataView(hdr.buffer);
  dv.setUint32(0, by >>> 0, true);
  dv.setUint32(4, 0, true);
  const res = runCurveOpRaw(CURVE_OP_ELEVATE, concatPackets([hdr, encodeNurbsCurvePacket(curve)]));
  if (!res.ok) return res;
  if (!res.value.ok) return ok(res.value);
  return ok({ ok: true, value: decodeNurbsCurvePacket(res.value.value).curve });
}

/** Remove one copy of interior knot `u` when homogeneous deviation <= `tol` (A5.8), or `null`. */
export function rustNurbsRemoveKnot(
  curve: RustNurbsCurve,
  u: number,
  tol: number,
): KernelResult<RustNurbsDomainOutcome<RustNurbsCurve | null>> {
  const hdr = new Uint8Array(16);
  const dv = new DataView(hdr.buffer);
  dv.setFloat64(0, u, true);
  dv.setFloat64(8, tol, true);
  const res = runCurveOpRaw(
    CURVE_OP_REMOVE_KNOT,
    concatPackets([hdr, encodeNurbsCurvePacket(curve)]),
  );
  if (!res.ok) return res;
  if (!res.value.ok) return ok(res.value);
  const raw = res.value.value;
  const found = new DataView(raw.buffer, raw.byteOffset, raw.byteLength).getUint32(0, true);
  if (found === 0) return ok({ ok: true, value: null });
  return ok({ ok: true, value: decodeNurbsCurvePacket(raw, 8).curve });
}

/** Reparametrize `curve` to clamped `[0, 1]` domain. */
export function rustNurbsNormalizeCurve(
  curve: RustNurbsCurve,
): KernelResult<RustNurbsDomainOutcome<RustNurbsCurve>> {
  const res = runCurveOpRaw(CURVE_OP_NORMALIZE, encodeNurbsCurvePacket(curve));
  if (!res.ok) return res;
  if (!res.value.ok) return ok(res.value);
  return ok({ ok: true, value: decodeNurbsCurvePacket(res.value.value).curve });
}

/** Make `curves` compatible: common highest degree, clamped `[0, 1]` domain, and union knot vector. */
export function rustNurbsCompatibleCurves(
  curves: readonly RustNurbsCurve[],
): KernelResult<RustNurbsDomainOutcome<readonly RustNurbsCurve[]>> {
  const hdr = new Uint8Array(8);
  const dv = new DataView(hdr.buffer);
  dv.setUint32(0, curves.length >>> 0, true);
  dv.setUint32(4, 0, true);
  const parts: Uint8Array[] = [hdr];
  for (let i = 0; i < curves.length; i++) {
    parts.push(encodeNurbsCurvePacket(curves[i] as RustNurbsCurve));
  }
  const res = runCurveOpRaw(CURVE_OP_COMPATIBLE, concatPackets(parts));
  if (!res.ok) return res;
  if (!res.value.ok) return ok(res.value);
  const raw = res.value.value;
  const count = new DataView(raw.buffer, raw.byteOffset, raw.byteLength).getUint32(0, true);
  const out: RustNurbsCurve[] = new Array(count);
  let off = 8;
  for (let i = 0; i < count; i++) {
    const dec = decodeNurbsCurvePacket(raw, off);
    out[i] = dec.curve;
    off = dec.nextOffset;
  }
  return ok({ ok: true, value: out });
}

// ---- 4. Surface Algebra Wrappers --------------------------------------------

function runSurfaceOpRaw(
  opId: number,
  packet: Uint8Array,
): KernelResult<RustNurbsDomainOutcome<Uint8Array>> {
  const loaded = requireNurbsWasm();
  if (!loaded.ok) return loaded;
  const wasm = loaded.value;
  const ptr = stageBytes(wasm, packet);
  const status = wasm.mk_nurbs_surface_op(opId >>> 0, ptr, packet.byteLength);
  if (status < 0) return err(readKernelError(wasm));
  if (status === 1) return ok({ ok: false, error: readLastBlobDomainError(wasm) });
  return ok({ ok: true, value: readLastBlobBytes(wasm) });
}

/** Insert knot `t` along `dir` up to `times` times into `surface`. */
export function rustNurbsSurfaceInsertKnot(
  surface: RustNurbsSurface,
  dir: RustNurbsDirection,
  t: number,
  times = 1,
): KernelResult<RustNurbsDomainOutcome<RustNurbsSurface>> {
  const dirId = encodeDir(dir);
  if (dirId === null) return invalidArgOutcome("direction is 'u' or 'v'", { dir });
  if (!isNonNegU32Int(times)) return invalidArgOutcome('times is an integer >= 1', { times });
  const hdr = new Uint8Array(16);
  const dv = new DataView(hdr.buffer);
  dv.setUint32(0, dirId, true);
  dv.setUint32(4, times >>> 0, true);
  dv.setFloat64(8, t, true);
  const res = runSurfaceOpRaw(
    SURFACE_OP_INSERT_KNOT,
    concatPackets([hdr, encodeNurbsSurfacePacket(surface)]),
  );
  if (!res.ok) return res;
  if (!res.value.ok) return ok(res.value);
  return ok({ ok: true, value: decodeNurbsSurfacePacket(res.value.value).surface });
}

/** Refine `surface` along `dir` by inserting missing knots from `knots`. */
export function rustNurbsSurfaceRefine(
  surface: RustNurbsSurface,
  dir: RustNurbsDirection,
  knots: ArrayLike<number>,
): KernelResult<RustNurbsDomainOutcome<RustNurbsSurface>> {
  const dirId = encodeDir(dir);
  if (dirId === null) return invalidArgOutcome("direction is 'u' or 'v'", { dir });
  const hdr = new Uint8Array(8 + knots.length * 8);
  const dv = new DataView(hdr.buffer);
  dv.setUint32(0, dirId, true);
  dv.setUint32(4, knots.length >>> 0, true);
  writeF64Array(dv, 8, knots);
  const res = runSurfaceOpRaw(
    SURFACE_OP_REFINE,
    concatPackets([hdr, encodeNurbsSurfacePacket(surface)]),
  );
  if (!res.ok) return res;
  if (!res.value.ok) return ok(res.value);
  return ok({ ok: true, value: decodeNurbsSurfacePacket(res.value.value).surface });
}

/** Elevate `surface` degree along `dir` by `by` exactly. */
export function rustNurbsSurfaceElevate(
  surface: RustNurbsSurface,
  dir: RustNurbsDirection,
  by = 1,
): KernelResult<RustNurbsDomainOutcome<RustNurbsSurface>> {
  const dirId = encodeDir(dir);
  if (dirId === null) return invalidArgOutcome("direction is 'u' or 'v'", { dir });
  if (!isNonNegU32Int(by)) return invalidArgOutcome('by is an integer >= 0', { by });
  const hdr = new Uint8Array(8);
  const dv = new DataView(hdr.buffer);
  dv.setUint32(0, dirId, true);
  dv.setUint32(4, by >>> 0, true);
  const res = runSurfaceOpRaw(
    SURFACE_OP_ELEVATE,
    concatPackets([hdr, encodeNurbsSurfacePacket(surface)]),
  );
  if (!res.ok) return res;
  if (!res.value.ok) return ok(res.value);
  return ok({ ok: true, value: decodeNurbsSurfacePacket(res.value.value).surface });
}

/** Split `surface` at isoparm `dir = t` strictly inside its domain into `[before, after]`. */
export function rustNurbsSurfaceSplit(
  surface: RustNurbsSurface,
  dir: RustNurbsDirection,
  t: number,
): KernelResult<RustNurbsDomainOutcome<readonly [RustNurbsSurface, RustNurbsSurface]>> {
  const dirId = encodeDir(dir);
  if (dirId === null) return invalidArgOutcome("direction is 'u' or 'v'", { dir });
  const hdr = new Uint8Array(16);
  const dv = new DataView(hdr.buffer);
  dv.setUint32(0, dirId, true);
  dv.setUint32(4, 0, true);
  dv.setFloat64(8, t, true);
  const res = runSurfaceOpRaw(
    SURFACE_OP_SPLIT,
    concatPackets([hdr, encodeNurbsSurfacePacket(surface)]),
  );
  if (!res.ok) return res;
  if (!res.value.ok) return ok(res.value);
  const raw = res.value.value;
  const first = decodeNurbsSurfacePacket(raw, 0);
  const second = decodeNurbsSurfacePacket(raw, first.nextOffset);
  return ok({ ok: true, value: [first.surface, second.surface] });
}

/** Reverse `surface` along `dir` while preserving its parameter domain interval. */
export function rustNurbsSurfaceReverse(
  surface: RustNurbsSurface,
  dir: RustNurbsDirection,
): KernelResult<RustNurbsDomainOutcome<RustNurbsSurface>> {
  const dirId = encodeDir(dir);
  if (dirId === null) return invalidArgOutcome("direction is 'u' or 'v'", { dir });
  const hdr = new Uint8Array(8);
  const dv = new DataView(hdr.buffer);
  dv.setUint32(0, dirId, true);
  dv.setUint32(4, 0, true);
  const res = runSurfaceOpRaw(
    SURFACE_OP_REVERSE,
    concatPackets([hdr, encodeNurbsSurfacePacket(surface)]),
  );
  if (!res.ok) return res;
  if (!res.value.ok) return ok(res.value);
  return ok({ ok: true, value: decodeNurbsSurfacePacket(res.value.value).surface });
}

/** Normalize `surface` along `dir` to clamped `[0, 1]` knots. */
export function rustNurbsSurfaceNormalize(
  surface: RustNurbsSurface,
  dir: RustNurbsDirection,
): KernelResult<RustNurbsDomainOutcome<RustNurbsSurface>> {
  const dirId = encodeDir(dir);
  if (dirId === null) return invalidArgOutcome("direction is 'u' or 'v'", { dir });
  const hdr = new Uint8Array(8);
  const dv = new DataView(hdr.buffer);
  dv.setUint32(0, dirId, true);
  dv.setUint32(4, 0, true);
  const res = runSurfaceOpRaw(
    SURFACE_OP_NORMALIZE,
    concatPackets([hdr, encodeNurbsSurfacePacket(surface)]),
  );
  if (!res.ok) return res;
  if (!res.value.ok) return ok(res.value);
  return ok({ ok: true, value: decodeNurbsSurfacePacket(res.value.value).surface });
}

/** Make `surfaces` compatible along `dir` (`[0, 1]` domain, highest degree, union knots). */
export function rustNurbsSurfaceCompatible(
  surfaces: readonly RustNurbsSurface[],
  dir: RustNurbsDirection,
): KernelResult<RustNurbsDomainOutcome<readonly RustNurbsSurface[]>> {
  const dirId = encodeDir(dir);
  if (dirId === null) return invalidArgOutcome("direction is 'u' or 'v'", { dir });
  const hdr = new Uint8Array(8);
  const dv = new DataView(hdr.buffer);
  dv.setUint32(0, dirId, true);
  dv.setUint32(4, surfaces.length >>> 0, true);
  const parts: Uint8Array[] = [hdr];
  for (let i = 0; i < surfaces.length; i++) {
    parts.push(encodeNurbsSurfacePacket(surfaces[i] as RustNurbsSurface));
  }
  const res = runSurfaceOpRaw(SURFACE_OP_COMPATIBLE, concatPackets(parts));
  if (!res.ok) return res;
  if (!res.value.ok) return ok(res.value);
  const raw = res.value.value;
  const count = new DataView(raw.buffer, raw.byteOffset, raw.byteLength).getUint32(0, true);
  const out: RustNurbsSurface[] = new Array(count);
  let off = 8;
  for (let i = 0; i < count; i++) {
    const dec = decodeNurbsSurfacePacket(raw, off);
    out[i] = dec.surface;
    off = dec.nextOffset;
  }
  return ok({ ok: true, value: out });
}

/** Swap the `u` and `v` parametric directions of `surface`. */
export function rustNurbsSurfaceTranspose(
  surface: RustNurbsSurface,
): KernelResult<RustNurbsDomainOutcome<RustNurbsSurface>> {
  const res = runSurfaceOpRaw(SURFACE_OP_TRANSPOSE, encodeNurbsSurfacePacket(surface));
  if (!res.ok) return res;
  if (!res.value.ok) return ok(res.value);
  return ok({ ok: true, value: decodeNurbsSurfacePacket(res.value.value).surface });
}

/** Lift `surface` to degrees `(degreeU, degreeV)` and refine to optional target knot vectors. */
export function rustNurbsSurfaceConform(
  surface: RustNurbsSurface,
  degreeU: number,
  degreeV: number,
  uKnots?: ArrayLike<number>,
  vKnots?: ArrayLike<number>,
): KernelResult<RustNurbsDomainOutcome<RustNurbsSurface>> {
  if (!isNonNegU32Int(degreeU) || !isNonNegU32Int(degreeV)) {
    return invalidArgOutcome('degreeU and degreeV are non-negative integers', { degreeU, degreeV });
  }
  const nUk = uKnots?.length ?? 0;
  const nVk = vKnots?.length ?? 0;
  let flags = 0;
  if (uKnots !== undefined) flags |= 1;
  if (vKnots !== undefined) flags |= 2;
  const hdr = new Uint8Array(24 + (nUk + nVk) * 8);
  const dv = new DataView(hdr.buffer);
  dv.setUint32(0, degreeU >>> 0, true);
  dv.setUint32(4, degreeV >>> 0, true);
  dv.setUint32(8, flags >>> 0, true);
  dv.setUint32(12, 0, true);
  dv.setUint32(16, nUk >>> 0, true);
  dv.setUint32(20, nVk >>> 0, true);
  let off = 24;
  if (uKnots !== undefined) off = writeF64Array(dv, off, uKnots);
  if (vKnots !== undefined) writeF64Array(dv, off, vKnots);
  const res = runSurfaceOpRaw(
    SURFACE_OP_CONFORM,
    concatPackets([hdr, encodeNurbsSurfacePacket(surface)]),
  );
  if (!res.ok) return res;
  if (!res.value.ok) return ok(res.value);
  return ok({ ok: true, value: decodeNurbsSurfacePacket(res.value.value).surface });
}

/** Bring `side` to the start of `axis`, or undo that framing when `inverse` is `true`. */
export function rustNurbsSurfaceFrame(
  surface: RustNurbsSurface,
  side: RustNurbsPatchSide,
  axis: RustNurbsDirection,
  inverse = false,
): KernelResult<RustNurbsDomainOutcome<RustNurbsSurface>> {
  const sideId = encodeSide(side);
  if (sideId === null) return invalidArgOutcome("side is 'u0', 'u1', 'v0', or 'v1'", { side });
  const axisId = encodeDir(axis);
  if (axisId === null) return invalidArgOutcome("direction is 'u' or 'v'", { axis });
  const hdr = new Uint8Array(16);
  const dv = new DataView(hdr.buffer);
  dv.setUint32(0, sideId, true);
  dv.setUint32(4, axisId, true);
  dv.setUint32(8, inverse ? 1 : 0, true);
  dv.setUint32(12, 0, true);
  const res = runSurfaceOpRaw(
    SURFACE_OP_FRAME,
    concatPackets([hdr, encodeNurbsSurfacePacket(surface)]),
  );
  if (!res.ok) return res;
  if (!res.value.ok) return ok(res.value);
  return ok({ ok: true, value: decodeNurbsSurfacePacket(res.value.value).surface });
}

/** Extend `surface` past `side` by approximately `length` meters (`G1` or `G2`). */
export function rustNurbsSurfaceExtend(
  surface: RustNurbsSurface,
  side: RustNurbsPatchSide,
  length: number,
  options: RustNurbsExtendOptions = {},
): KernelResult<RustNurbsDomainOutcome<RustNurbsSurface>> {
  const sideId = encodeSide(side);
  if (sideId === null) return invalidArgOutcome("side is 'u0', 'u1', 'v0', or 'v1'", { side });
  const continuity = options.continuity ?? 'G2';
  const contId = encodeContinuity(continuity);
  if (contId === null) return invalidArgOutcome("continuity is 'G1' or 'G2'", { continuity });
  const hdr = new Uint8Array(16);
  const dv = new DataView(hdr.buffer);
  dv.setUint32(0, sideId, true);
  dv.setUint32(4, contId, true);
  dv.setFloat64(8, length, true);
  const res = runSurfaceOpRaw(
    SURFACE_OP_EXTEND,
    concatPackets([hdr, encodeNurbsSurfacePacket(surface)]),
  );
  if (!res.ok) return res;
  if (!res.value.ok) return ok(res.value);
  return ok({ ok: true, value: decodeNurbsSurfacePacket(res.value.value).surface });
}

// ---- 5. Construction Wrappers -----------------------------------------------

function runConstructOpRaw(
  opId: number,
  packet: Uint8Array,
): KernelResult<RustNurbsDomainOutcome<Uint8Array>> {
  const loaded = requireNurbsWasm();
  if (!loaded.ok) return loaded;
  const wasm = loaded.value;
  const ptr = stageBytes(wasm, packet);
  const status = wasm.mk_nurbs_construct_op(opId >>> 0, ptr, packet.byteLength);
  if (status < 0) return err(readKernelError(wasm));
  if (status === 1) return ok({ ok: false, error: readLastBlobDomainError(wasm) });
  return ok({ ok: true, value: readLastBlobBytes(wasm) });
}

/** Global B-spline curve interpolation through `points` (A9.1). */
export function rustNurbsInterpolate(
  points: readonly RustNurbsVec3[],
  options: RustNurbsInterpolateOptions = {},
): KernelResult<RustNurbsDomainOutcome<RustNurbsCurve>> {
  let flags = 0;
  let degreeVal = 0;
  if (options.degree !== undefined) {
    if (!isNonNegU32Int(options.degree)) {
      return invalidArgOutcome('degree is an integer >= 1', { degree: options.degree });
    }
    flags |= 1;
    degreeVal = options.degree;
  }
  let paramKind = 0;
  if (options.parametrization !== undefined) {
    const id = encodeParametrization(options.parametrization);
    if (id === null) {
      return invalidArgOutcome("parametrization is 'uniform', 'chord', or 'centripetal'", {
        parametrization: options.parametrization,
      });
    }
    flags |= 2;
    paramKind = id;
  }
  const params = options.parameters;
  const nParams = params?.length ?? 0;
  if (params !== undefined) flags |= 4;

  const packet = new Uint8Array(24 + points.length * 24 + nParams * 8);
  const dv = new DataView(packet.buffer);
  dv.setUint32(0, flags >>> 0, true);
  dv.setUint32(4, degreeVal >>> 0, true);
  dv.setUint32(8, paramKind >>> 0, true);
  dv.setUint32(12, points.length >>> 0, true);
  dv.setUint32(16, nParams >>> 0, true);
  dv.setUint32(20, 0, true);
  let off = 24;
  off = writeP3Array(dv, off, points);
  if (params !== undefined) writeF64Array(dv, off, params);

  const res = runConstructOpRaw(CONSTRUCT_OP_INTERPOLATE, packet);
  if (!res.ok) return res;
  if (!res.value.ok) return ok(res.value);
  return ok({ ok: true, value: decodeNurbsCurvePacket(res.value.value).curve });
}

/** Least-squares curve approximation with pinned endpoints (A9.7). */
export function rustNurbsApproximate(
  points: readonly RustNurbsVec3[],
  options: RustNurbsApproximateOptions,
): KernelResult<RustNurbsDomainOutcome<RustNurbsCurve>> {
  let flags = 0;
  let degreeVal = 0;
  if (options.degree !== undefined) {
    if (!isNonNegU32Int(options.degree)) {
      return invalidArgOutcome('degree is an integer >= 1', { degree: options.degree });
    }
    flags |= 1;
    degreeVal = options.degree;
  }
  let paramKind = 0;
  if (options.parametrization !== undefined) {
    const id = encodeParametrization(options.parametrization);
    if (id === null) {
      return invalidArgOutcome("parametrization is 'uniform', 'chord', or 'centripetal'", {
        parametrization: options.parametrization,
      });
    }
    flags |= 2;
    paramKind = id;
  }
  if (!isNonNegU32Int(options.controlPoints)) {
    return invalidArgOutcome('controlPoints is an integer in [degree + 1, point count]', {
      controlPoints: options.controlPoints,
    });
  }
  const params = options.parameters;
  const nParams = params?.length ?? 0;
  if (params !== undefined) flags |= 4;

  const packet = new Uint8Array(32 + points.length * 24 + nParams * 8);
  const dv = new DataView(packet.buffer);
  dv.setUint32(0, flags >>> 0, true);
  dv.setUint32(4, degreeVal >>> 0, true);
  dv.setUint32(8, paramKind >>> 0, true);
  dv.setUint32(12, options.controlPoints >>> 0, true);
  dv.setUint32(16, points.length >>> 0, true);
  dv.setUint32(20, nParams >>> 0, true);
  dv.setUint32(24, 0, true);
  dv.setUint32(28, 0, true);
  let off = 32;
  off = writeP3Array(dv, off, points);
  if (params !== undefined) writeF64Array(dv, off, params);

  const res = runConstructOpRaw(CONSTRUCT_OP_APPROXIMATE, packet);
  if (!res.ok) return res;
  if (!res.value.ok) return ok(res.value);
  return ok({ ok: true, value: decodeNurbsCurvePacket(res.value.value).curve });
}

/** Least-squares curve fit on a caller-provided clamped knot vector with interpolated endpoints. */
export function rustNurbsFitKnots(
  points: readonly RustNurbsVec3[],
  params: ArrayLike<number>,
  degree: number,
  knots: ArrayLike<number>,
): KernelResult<RustNurbsDomainOutcome<RustNurbsCurve>> {
  if (!isNonNegU32Int(degree)) {
    return invalidArgOutcome('degree is an integer >= 1', { degree });
  }
  const packet = new Uint8Array(16 + points.length * 24 + (params.length + knots.length) * 8);
  const dv = new DataView(packet.buffer);
  dv.setUint32(0, degree >>> 0, true);
  dv.setUint32(4, points.length >>> 0, true);
  dv.setUint32(8, params.length >>> 0, true);
  dv.setUint32(12, knots.length >>> 0, true);
  let off = 16;
  off = writeP3Array(dv, off, points);
  off = writeF64Array(dv, off, params);
  writeF64Array(dv, off, knots);

  const res = runConstructOpRaw(CONSTRUCT_OP_FIT_KNOTS, packet);
  if (!res.ok) return res;
  if (!res.value.ok) return ok(res.value);
  return ok({ ok: true, value: decodeNurbsCurvePacket(res.value.value).curve });
}

/** Skin/loft a NURBS surface through compatible section curves (A10.3). */
export function rustNurbsLoftSurface(
  curves: readonly RustNurbsCurve[],
  options: RustNurbsLoftOptions = {},
): KernelResult<RustNurbsDomainOutcome<RustNurbsSurface>> {
  let flags = 0;
  let degreeVal = 0;
  if (options.degree !== undefined) {
    if (!isNonNegU32Int(options.degree)) {
      return invalidArgOutcome('degree is an integer >= 1', { degree: options.degree });
    }
    flags |= 1;
    degreeVal = options.degree;
  }
  let paramKind = 0;
  if (options.parametrization !== undefined) {
    const id = encodeParametrization(options.parametrization);
    if (id === null) {
      return invalidArgOutcome("parametrization is 'uniform', 'chord', or 'centripetal'", {
        parametrization: options.parametrization,
      });
    }
    flags |= 2;
    paramKind = id;
  }
  const params = options.parameters;
  const nParams = params?.length ?? 0;
  if (params !== undefined) flags |= 4;

  const hdr = new Uint8Array(24 + nParams * 8);
  const dv = new DataView(hdr.buffer);
  dv.setUint32(0, flags >>> 0, true);
  dv.setUint32(4, degreeVal >>> 0, true);
  dv.setUint32(8, paramKind >>> 0, true);
  dv.setUint32(12, curves.length >>> 0, true);
  dv.setUint32(16, nParams >>> 0, true);
  dv.setUint32(20, 0, true);
  if (params !== undefined) writeF64Array(dv, 24, params);

  const parts: Uint8Array[] = [hdr];
  for (let i = 0; i < curves.length; i++) {
    parts.push(encodeNurbsCurvePacket(curves[i] as RustNurbsCurve));
  }
  const res = runConstructOpRaw(CONSTRUCT_OP_LOFT_SURFACE, concatPackets(parts));
  if (!res.ok) return res;
  if (!res.value.ok) return ok(res.value);
  return ok({ ok: true, value: decodeNurbsSurfacePacket(res.value.value).surface });
}

/** Global surface interpolation through a rectangular point grid (A9.4). */
export function rustNurbsInterpolateGrid(
  rows: readonly (readonly RustNurbsVec3[])[],
  options: RustNurbsInterpolateGridOptions = {},
): KernelResult<RustNurbsDomainOutcome<RustNurbsSurface>> {
  let flags = 0;
  let degU = 0;
  let degV = 0;
  if (options.degreeU !== undefined) {
    if (!isNonNegU32Int(options.degreeU)) {
      return invalidArgOutcome('degree is an integer >= 1', { degree: options.degreeU });
    }
    flags |= 1;
    degU = options.degreeU;
  }
  if (options.degreeV !== undefined) {
    if (!isNonNegU32Int(options.degreeV)) {
      return invalidArgOutcome('degree is an integer >= 1', { degree: options.degreeV });
    }
    flags |= 2;
    degV = options.degreeV;
  }
  let paramKind = 0;
  if (options.parametrization !== undefined) {
    const id = encodeParametrization(options.parametrization);
    if (id === null) {
      return invalidArgOutcome("parametrization is 'uniform', 'chord', or 'centripetal'", {
        parametrization: options.parametrization,
      });
    }
    flags |= 4;
    paramKind = id;
  }

  const grid = encodeGridPacket(rows);
  if (grid.ragged) flags |= 8;

  const hdr = new Uint8Array(24);
  const dv = new DataView(hdr.buffer);
  dv.setUint32(0, flags >>> 0, true);
  dv.setUint32(4, degU >>> 0, true);
  dv.setUint32(8, degV >>> 0, true);
  dv.setUint32(12, paramKind >>> 0, true);
  dv.setUint32(16, grid.nRows >>> 0, true);
  dv.setUint32(20, grid.nCols >>> 0, true);

  const res = runConstructOpRaw(CONSTRUCT_OP_INTERPOLATE_GRID, concatPackets([hdr, grid.bytes]));
  if (!res.ok) return res;
  if (!res.value.ok) return ok(res.value);
  return ok({ ok: true, value: decodeNurbsSurfacePacket(res.value.value).surface });
}

/** Gordon surface through an intersecting curve network (§10.5). */
export function rustNurbsNetworkSurface(
  uCurves: readonly RustNurbsCurve[],
  vCurves: readonly RustNurbsCurve[],
  options: RustNurbsNetworkOptions = {},
): KernelResult<RustNurbsDomainOutcome<RustNurbsSurface>> {
  let flags = 0;
  let degreeVal = 0;
  if (options.degree !== undefined) {
    if (!isNonNegU32Int(options.degree)) {
      return invalidArgOutcome('degree is an integer >= 1', { degree: options.degree });
    }
    flags |= 1;
    degreeVal = options.degree;
  }
  let samplesVal = 0;
  if (options.samples !== undefined) {
    if (!isNonNegU32Int(options.samples)) {
      return invalidArgOutcome('samples is an integer >= 1', { samples: options.samples });
    }
    flags |= 2;
    samplesVal = options.samples;
  }
  let toleranceVal = 0;
  if (options.tolerance !== undefined) {
    flags |= 4;
    toleranceVal = options.tolerance;
  }

  const hdr = new Uint8Array(32);
  const dv = new DataView(hdr.buffer);
  dv.setUint32(0, flags >>> 0, true);
  dv.setUint32(4, degreeVal >>> 0, true);
  dv.setUint32(8, samplesVal >>> 0, true);
  dv.setUint32(12, uCurves.length >>> 0, true);
  dv.setUint32(16, vCurves.length >>> 0, true);
  dv.setUint32(20, 0, true);
  dv.setFloat64(24, toleranceVal, true);

  const parts: Uint8Array[] = [hdr];
  for (let i = 0; i < uCurves.length; i++) {
    parts.push(encodeNurbsCurvePacket(uCurves[i] as RustNurbsCurve));
  }
  for (let i = 0; i < vCurves.length; i++) {
    parts.push(encodeNurbsCurvePacket(vCurves[i] as RustNurbsCurve));
  }
  const res = runConstructOpRaw(CONSTRUCT_OP_NETWORK_SURFACE, concatPackets(parts));
  if (!res.ok) return res;
  if (!res.value.ok) return ok(res.value);
  return ok({ ok: true, value: decodeNurbsSurfacePacket(res.value.value).surface });
}

/** Dense linear solve `A X = B` (`A` is `n x n`, `B` is `n x m`) with partial pivoting. */
export function rustNurbsSolveDense(
  a: ArrayLike<number>,
  b: ArrayLike<number>,
  n: number,
  m?: number,
): KernelResult<RustNurbsDomainOutcome<Float64Array>> {
  if (!isNonNegU32Int(n)) {
    return invalidArgOutcome('n is a non-negative integer', { n });
  }
  const cols = m ?? (n === 0 ? 0 : Math.floor(b.length / n));
  if (!isNonNegU32Int(cols) || a.length < n * n || b.length < n * cols) {
    return err(
      new KernelError(
        'kernel-invalid-value',
        'matrix',
        'A must have n*n entries and B must have n*m entries',
      ),
    );
  }
  const packet = new Uint8Array(16 + (n * n + n * cols) * 8);
  const dv = new DataView(packet.buffer);
  dv.setUint32(0, n >>> 0, true);
  dv.setUint32(4, cols >>> 0, true);
  dv.setUint32(8, 0, true);
  dv.setUint32(12, 0, true);
  let off = 16;
  for (let i = 0; i < n * n; i++) {
    dv.setFloat64(off, a[i] as number, true);
    off += 8;
  }
  for (let i = 0; i < n * cols; i++) {
    dv.setFloat64(off, b[i] as number, true);
    off += 8;
  }
  const res = runConstructOpRaw(CONSTRUCT_OP_SOLVE_DENSE, packet);
  if (!res.ok) return res;
  if (!res.value.ok) return ok(res.value);
  const raw = res.value.value;
  return ok({
    ok: true,
    value: new Float64Array(raw.buffer, raw.byteOffset, raw.byteLength >> 3),
  });
}

// ---- 6. Fit, Fair, Match, Offset, Sweep, Birail Wrappers --------------------

interface ValidatedFitOptions {
  readonly flags: number;
  readonly degU: number;
  readonly degV: number;
  readonly netU: number;
  readonly netV: number;
  readonly maxNetU: number;
  readonly maxNetV: number;
  readonly paramKind: number;
  readonly maxErrorVal: number;
  readonly fairStretch: number;
  readonly fairBend: number;
  readonly fairRate: number;
}

function validateFitGridSizes(
  options: RustNurbsFitSurfaceOptions,
): KernelResult<RustNurbsDomainOutcome<ValidatedFitOptions>> {
  let flags = 0;
  let degU = 0;
  let degV = 0;
  if (options.degree !== undefined) {
    if (!isNonNegU32Int(options.degree[0]) || !isNonNegU32Int(options.degree[1])) {
      return invalidArgOutcome('degree holds two integers >= 1', { degree: options.degree });
    }
    flags |= FIT_FLAG_HAS_DEGREE;
    degU = options.degree[0];
    degV = options.degree[1];
  }
  let netU = 0;
  let netV = 0;
  if (options.net === 'auto') {
    flags |= FIT_FLAG_NET_AUTO;
  } else {
    if (!isNonNegU32Int(options.net[0]) || !isNonNegU32Int(options.net[1])) {
      return invalidArgOutcome(
        'net holds two integers from degree + 1 to the grid size (larger nets need fair weights)',
        { net: options.net },
      );
    }
    netU = options.net[0];
    netV = options.net[1];
  }
  let maxNetU = 0;
  let maxNetV = 0;
  if (options.maxNet !== undefined) {
    if (!isNonNegU32Int(options.maxNet[0]) || !isNonNegU32Int(options.maxNet[1])) {
      return invalidArgOutcome('maxNet holds two integers >= degree + 1', {
        maxNet: options.maxNet,
      });
    }
    flags |= FIT_FLAG_HAS_MAX_NET;
    maxNetU = options.maxNet[0];
    maxNetV = options.maxNet[1];
  }
  return validateFitScalarOptions(options, {
    flags,
    degU,
    degV,
    netU,
    netV,
    maxNetU,
    maxNetV,
    paramKind: 0,
    maxErrorVal: 0,
    fairStretch: 0,
    fairBend: 0,
    fairRate: 0,
  });
}

function validateFitScalarOptions(
  options: RustNurbsFitSurfaceOptions,
  base: ValidatedFitOptions,
): KernelResult<RustNurbsDomainOutcome<ValidatedFitOptions>> {
  let flags = base.flags;
  let maxErrorVal = 0;
  if (options.maxError !== undefined) {
    flags |= FIT_FLAG_HAS_MAX_ERROR;
    maxErrorVal = options.maxError;
  }
  let fairStretch = 0;
  let fairBend = 0;
  let fairRate = 0;
  if (options.fair !== undefined) {
    flags |= FIT_FLAG_HAS_FAIR;
    fairStretch = options.fair.stretch ?? 0;
    fairBend = options.fair.bend ?? 0;
    fairRate = options.fair.rate ?? 0;
  }
  let paramKind = 0;
  if (options.parametrization !== undefined) {
    const id = encodeParametrization(options.parametrization);
    if (id === null) {
      return invalidArgOutcome("parametrization is 'uniform', 'chord', or 'centripetal'", {
        parametrization: options.parametrization,
      });
    }
    flags |= FIT_FLAG_HAS_PARAM_KIND;
    paramKind = id;
  }
  return ok({
    ok: true,
    value: {
      ...base,
      flags,
      paramKind,
      maxErrorVal,
      fairStretch,
      fairBend,
      fairRate,
    },
  });
}

function encodeFitSurfacePacket(
  rows: readonly (readonly RustNurbsVec3[])[],
  options: RustNurbsFitSurfaceOptions,
  cfg: ValidatedFitOptions,
): Uint8Array {
  let flags = cfg.flags;
  const params = options.parameters;
  const nPu = params?.u.length ?? 0;
  const nPv = params?.v.length ?? 0;
  if (params !== undefined) flags |= FIT_FLAG_HAS_PARAMETERS;
  const bnd = options.boundaries;
  if (bnd?.u0 !== undefined) flags |= FIT_FLAG_HAS_BOUNDARY_U0;
  if (bnd?.u1 !== undefined) flags |= FIT_FLAG_HAS_BOUNDARY_U1;
  if (bnd?.v0 !== undefined) flags |= FIT_FLAG_HAS_BOUNDARY_V0;
  if (bnd?.v1 !== undefined) flags |= FIT_FLAG_HAS_BOUNDARY_V1;
  const grid = encodeGridPacket(rows);
  if (grid.ragged) flags |= FIT_FLAG_RAGGED_GRID;

  const hdr = new Uint8Array(96);
  const dv = new DataView(hdr.buffer);
  dv.setUint32(0, flags >>> 0, true);
  dv.setUint32(4, cfg.degU >>> 0, true);
  dv.setUint32(8, cfg.degV >>> 0, true);
  dv.setUint32(12, cfg.netU >>> 0, true);
  dv.setUint32(16, cfg.netV >>> 0, true);
  dv.setUint32(20, cfg.maxNetU >>> 0, true);
  dv.setUint32(24, cfg.maxNetV >>> 0, true);
  dv.setUint32(28, cfg.paramKind >>> 0, true);
  dv.setUint32(32, grid.nRows >>> 0, true);
  dv.setUint32(36, grid.nCols >>> 0, true);
  dv.setUint32(40, nPu >>> 0, true);
  dv.setUint32(44, nPv >>> 0, true);
  dv.setFloat64(64, cfg.maxErrorVal, true);
  dv.setFloat64(72, cfg.fairStretch, true);
  dv.setFloat64(80, cfg.fairBend, true);
  dv.setFloat64(88, cfg.fairRate, true);

  const parts: Uint8Array[] = [hdr, grid.bytes];
  if (params !== undefined) {
    const pBytes = new Uint8Array((nPu + nPv) * 8);
    const pdv = new DataView(pBytes.buffer);
    const off = writeF64Array(pdv, 0, params.u);
    writeF64Array(pdv, off, params.v);
    parts.push(pBytes);
  }
  appendBoundaryPackets(parts, bnd);
  return concatPackets(parts);
}

function appendBoundaryPackets(
  parts: Uint8Array[],
  bnd: RustNurbsFitSurfaceOptions['boundaries'],
): void {
  if (bnd === undefined) return;
  if (bnd.u0 !== undefined) parts.push(encodeNurbsCurvePacket(bnd.u0));
  if (bnd.u1 !== undefined) parts.push(encodeNurbsCurvePacket(bnd.u1));
  if (bnd.v0 !== undefined) parts.push(encodeNurbsCurvePacket(bnd.v0));
  if (bnd.v1 !== undefined) parts.push(encodeNurbsCurvePacket(bnd.v1));
}

function decodeFitSurfaceResult(raw: Uint8Array): RustNurbsFitSurfaceResult {
  const odv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  const atI = odv.getUint32(0, true);
  const atJ = odv.getUint32(4, true);
  const outNetU = odv.getUint32(8, true);
  const outNetV = odv.getUint32(12, true);
  const converged = odv.getUint32(16, true) !== 0;
  const rms = odv.getFloat64(24, true);
  const max = odv.getFloat64(32, true);
  const atPoint: RustNurbsVec3 = [
    odv.getFloat64(40, true),
    odv.getFloat64(48, true),
    odv.getFloat64(56, true),
  ];
  const { surface } = decodeNurbsSurfacePacket(raw, 64);
  return {
    surface,
    rms,
    max,
    at: { i: atI, j: atJ, point: atPoint },
    net: [outNetU, outNetV],
    converged,
  };
}

/** Least-squares NURBS surface fitting with variational fairing and optional fixed boundaries. */
export function rustNurbsFitSurface(
  rows: readonly (readonly RustNurbsVec3[])[],
  options: RustNurbsFitSurfaceOptions,
): KernelResult<RustNurbsDomainOutcome<RustNurbsFitSurfaceResult>> {
  const validated = validateFitGridSizes(options);
  if (!validated.ok) return validated;
  if (!validated.value.ok) return ok(validated.value);
  const loaded = requireNurbsWasm();
  if (!loaded.ok) return loaded;
  const wasm = loaded.value;
  const packet = encodeFitSurfacePacket(rows, options, validated.value.value);
  const ptr = stageBytes(wasm, packet);
  const status = wasm.mk_nurbs_fit_surface(ptr, packet.byteLength);
  if (status < 0) return err(readKernelError(wasm));
  if (status === 1) return ok({ ok: false, error: readLastBlobDomainError(wasm) });
  return ok({ ok: true, value: decodeFitSurfaceResult(readLastBlobBytes(wasm)) });
}

/** Fair a non-rational NURBS surface in place via sparse Jacobi-preconditioned CG. */
export function rustNurbsFairSurface(
  surface: RustNurbsSurface,
  options: RustNurbsFairSurfaceOptions,
): KernelResult<RustNurbsDomainOutcome<RustNurbsSurface>> {
  const keepMode = options.keep ?? 'boundary';
  const keepId = keepMode === 'boundary' ? 0 : keepMode === 'none' ? 1 : -1;
  if (keepId < 0) {
    return invalidArgOutcome("keep is 'boundary' or 'none'", { keep: keepMode });
  }
  const hdr = new Uint8Array(32);
  const dv = new DataView(hdr.buffer);
  dv.setUint32(0, keepId, true);
  dv.setUint32(4, 0, true);
  dv.setFloat64(8, options.fair.stretch ?? 0, true);
  dv.setFloat64(16, options.fair.bend ?? 0, true);
  dv.setFloat64(24, options.fair.rate ?? 0, true);

  const loaded = requireNurbsWasm();
  if (!loaded.ok) return loaded;
  const wasm = loaded.value;
  const packet = concatPackets([hdr, encodeNurbsSurfacePacket(surface)]);
  const ptr = stageBytes(wasm, packet);
  const status = wasm.mk_nurbs_fair_surface(ptr, packet.byteLength);
  if (status < 0) return err(readKernelError(wasm));
  if (status === 1) return ok({ ok: false, error: readLastBlobDomainError(wasm) });
  return ok({ ok: true, value: decodeNurbsSurfacePacket(readLastBlobBytes(wasm)).surface });
}

function encodeMatchHeader(
  sideA: RustNurbsPatchSide,
  sideB: RustNurbsPatchSide,
  options: RustNurbsMatchOptions,
): KernelResult<RustNurbsDomainOutcome<Uint8Array>> {
  const sideAId = encodeSide(sideA);
  if (sideAId === null) {
    return invalidArgOutcome("side is 'u0', 'u1', 'v0', or 'v1'", { side: sideA });
  }
  const sideBId = encodeSide(sideB);
  if (sideBId === null) {
    return invalidArgOutcome("side is 'u0', 'u1', 'v0', or 'v1'", { side: sideB });
  }
  const levelId = encodeContinuity(options.level);
  if (levelId === null) {
    return invalidArgOutcome("level is 'G0', 'G1', 'G2', or 'G3'", { level: options.level });
  }
  const modifyMode = options.modify ?? 'a';
  const modifyId = modifyMode === 'a' ? 0 : modifyMode === 'both' ? 1 : -1;
  if (modifyId < 0) {
    return invalidArgOutcome("modify is 'a' or 'both'", { modify: modifyMode });
  }
  const oppositeId = encodeOppositeContinuity(options.opposite);
  if (oppositeId === null) {
    return invalidArgOutcome("opposite is 'none', 'G0', 'G1', 'G2', or 'G3'", {
      opposite: options.opposite,
    });
  }
  const scaleMode = options.scale ?? 'fit';
  const scaleId = scaleMode === 'fit' ? 0 : scaleMode === 'ends' ? 1 : -1;
  if (scaleId < 0) {
    return invalidArgOutcome("scale is 'fit' or 'ends'", { scale: scaleMode });
  }
  const hdr = new Uint8Array(40);
  const dv = new DataView(hdr.buffer);
  dv.setUint32(0, sideAId, true);
  dv.setUint32(4, sideBId, true);
  dv.setUint32(8, levelId, true);
  dv.setUint32(12, modifyId, true);
  dv.setUint32(16, options.lockPosition ? 1 : 0, true);
  dv.setUint32(20, oppositeId >>> 0, true);
  dv.setUint32(24, scaleId, true);
  dv.setUint32(28, 0, true);
  dv.setFloat64(32, options.influence ?? 0, true);
  return ok({ ok: true, value: hdr });
}

function encodeOppositeContinuity(opposite: RustNurbsMatchOptions['opposite']): number | null {
  if (opposite === undefined) return 0;
  if (opposite === 'none' || opposite === null) return NONE_U32;
  return encodeContinuity(opposite);
}

/** Match patch `a`'s `sideA` to patch `b`'s `sideB` with `G0..G3` continuity. */
export function rustNurbsMatchSurfaces(
  a: RustNurbsSurface,
  sideA: RustNurbsPatchSide,
  b: RustNurbsSurface,
  sideB: RustNurbsPatchSide,
  options: RustNurbsMatchOptions,
): KernelResult<RustNurbsDomainOutcome<RustNurbsMatchResult>> {
  const hdrRes = encodeMatchHeader(sideA, sideB, options);
  if (!hdrRes.ok) return hdrRes;
  if (!hdrRes.value.ok) return ok(hdrRes.value);

  const loaded = requireNurbsWasm();
  if (!loaded.ok) return loaded;
  const wasm = loaded.value;
  const packet = concatPackets([
    hdrRes.value.value,
    encodeNurbsSurfacePacket(a),
    encodeNurbsSurfacePacket(b),
  ]);
  const ptr = stageBytes(wasm, packet);
  const status = wasm.mk_nurbs_match_surfaces(ptr, packet.byteLength);
  if (status < 0) return err(readKernelError(wasm));
  if (status === 1) return ok({ ok: false, error: readLastBlobDomainError(wasm) });

  const raw = readLastBlobBytes(wasm);
  const rows = new DataView(raw.buffer, raw.byteOffset, raw.byteLength).getUint32(0, true);
  const decA = decodeNurbsSurfacePacket(raw, 8);
  const decB = decodeNurbsSurfacePacket(raw, decA.nextOffset);
  return ok({ ok: true, value: { a: decA.surface, b: decB.surface, rows } });
}

/** Adaptive normal offset of a NURBS surface (preserves exact `minRadius = Infinity` via `f64`). */
export function rustNurbsOffsetSurface(
  surface: RustNurbsSurface,
  distance: number,
  options: RustNurbsOffsetSurfaceOptions = {},
): KernelResult<RustNurbsDomainOutcome<RustNurbsOffsetSurfaceResult>> {
  let flags = 0;
  let tolVal = 0;
  if (options.tolerance !== undefined) {
    flags |= OFFSET_FLAG_HAS_TOLERANCE;
    tolVal = options.tolerance;
  }
  let maxNetU = 0;
  let maxNetV = 0;
  if (options.maxNet !== undefined) {
    if (!isNonNegU32Int(options.maxNet[0]) || !isNonNegU32Int(options.maxNet[1])) {
      return invalidArgOutcome('maxNet holds two integers >= the surface degrees + 1', {
        maxNet: options.maxNet,
      });
    }
    flags |= OFFSET_FLAG_HAS_MAX_NET;
    maxNetU = options.maxNet[0];
    maxNetV = options.maxNet[1];
  }

  const hdr = new Uint8Array(32);
  const dv = new DataView(hdr.buffer);
  dv.setUint32(0, flags >>> 0, true);
  dv.setUint32(4, maxNetU >>> 0, true);
  dv.setUint32(8, maxNetV >>> 0, true);
  dv.setUint32(12, 0, true);
  dv.setFloat64(16, distance, true);
  dv.setFloat64(24, tolVal, true);

  const loaded = requireNurbsWasm();
  if (!loaded.ok) return loaded;
  const wasm = loaded.value;
  const packet = concatPackets([hdr, encodeNurbsSurfacePacket(surface)]);
  const ptr = stageBytes(wasm, packet);
  const status = wasm.mk_nurbs_offset_surface(ptr, packet.byteLength);
  if (status < 0) return err(readKernelError(wasm));
  if (status === 1) return ok({ ok: false, error: readLastBlobDomainError(wasm) });

  const raw = readLastBlobBytes(wasm);
  const odv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  const netU = odv.getUint32(0, true);
  const netV = odv.getUint32(4, true);
  const converged = odv.getUint32(8, true) !== 0;
  const max = odv.getFloat64(16, true);
  const rms = odv.getFloat64(24, true);
  const minRadius = odv.getFloat64(32, true);
  const { surface: outSurface } = decodeNurbsSurfacePacket(raw, 40);
  return ok({
    ok: true,
    value: {
      surface: outSurface,
      max,
      rms,
      net: [netU, netV],
      converged,
      minRadius,
    },
  });
}

/** Single-rail RMF or fixed-up NURBS surface sweep. */
export function rustNurbsSweepSurface(
  rail: RustNurbsCurve,
  sections: readonly RustNurbsCurve[],
  options: RustNurbsSweepOptions = {},
): KernelResult<RustNurbsDomainOutcome<RustNurbsSweepResult>> {
  let flags = 0;
  const params = options.parameters;
  const nParams = params?.length ?? 0;
  if (params !== undefined) flags |= SWEEP_FLAG_HAS_PARAMETERS;

  let upX = 0;
  let upY = 0;
  let upZ = 0;
  if (options.frame !== undefined && options.frame !== 'rmf') {
    flags |= SWEEP_FLAG_FRAME_UP;
    upX = options.frame.up[0];
    upY = options.frame.up[1];
    upZ = options.frame.up[2];
  }

  let tolVal = 0;
  if (options.tolerance !== undefined) {
    flags |= SWEEP_FLAG_HAS_TOLERANCE;
    tolVal = options.tolerance;
  }

  let maxStationsVal = 0;
  if (options.maxStations !== undefined) {
    if (!isNonNegU32Int(options.maxStations)) {
      return invalidArgOutcome('maxStations is an integer >= 2', {
        maxStations: options.maxStations,
      });
    }
    flags |= SWEEP_FLAG_HAS_MAX_STATIONS;
    maxStationsVal = options.maxStations;
  }

  let degreeVal = 0;
  if (options.degree !== undefined) {
    if (!isNonNegU32Int(options.degree)) {
      return invalidArgOutcome('degree is an integer >= 1', { degree: options.degree });
    }
    flags |= SWEEP_FLAG_HAS_DEGREE;
    degreeVal = options.degree;
  }

  const hdr = new Uint8Array(64 + nParams * 8);
  const dv = new DataView(hdr.buffer);
  dv.setUint32(0, flags >>> 0, true);
  dv.setUint32(4, maxStationsVal >>> 0, true);
  dv.setUint32(8, degreeVal >>> 0, true);
  dv.setUint32(12, sections.length >>> 0, true);
  dv.setUint32(16, nParams >>> 0, true);
  dv.setUint32(20, 0, true);
  dv.setFloat64(24, tolVal, true);
  dv.setFloat64(32, upX, true);
  dv.setFloat64(40, upY, true);
  dv.setFloat64(48, upZ, true);
  dv.setFloat64(56, 0, true);
  if (params !== undefined) writeF64Array(dv, 64, params);

  const parts: Uint8Array[] = [hdr, encodeNurbsCurvePacket(rail)];
  for (let i = 0; i < sections.length; i++) {
    parts.push(encodeNurbsCurvePacket(sections[i] as RustNurbsCurve));
  }

  const loaded = requireNurbsWasm();
  if (!loaded.ok) return loaded;
  const wasm = loaded.value;
  const packet = concatPackets(parts);
  const ptr = stageBytes(wasm, packet);
  const status = wasm.mk_nurbs_sweep_surface(ptr, packet.byteLength);
  if (status < 0) return err(readKernelError(wasm));
  if (status === 1) return ok({ ok: false, error: readLastBlobDomainError(wasm) });

  const raw = readLastBlobBytes(wasm);
  const odv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  const stations = odv.getUint32(0, true);
  const converged = odv.getUint32(4, true) !== 0;
  const deviation = odv.getFloat64(8, true);
  const { surface } = decodeNurbsSurfacePacket(raw, 16);
  return ok({ ok: true, value: { surface, stations, deviation, converged } });
}

/** Two-rail (birail) NURBS surface sweep with sections spanning `railA` to `railB`. */
export function rustNurbsBirailSurface(
  railA: RustNurbsCurve,
  railB: RustNurbsCurve,
  sections: readonly RustNurbsCurve[],
  options: RustNurbsBirailOptions = {},
): KernelResult<RustNurbsDomainOutcome<RustNurbsBirailResult>> {
  let flags = 0;
  const params = options.parameters;
  const nParams = params?.length ?? 0;
  if (params !== undefined) flags |= BIRAIL_FLAG_HAS_PARAMETERS;

  let tolVal = 0;
  if (options.tolerance !== undefined) {
    flags |= BIRAIL_FLAG_HAS_TOLERANCE;
    tolVal = options.tolerance;
  }

  let maxStationsVal = 0;
  if (options.maxStations !== undefined) {
    if (!isNonNegU32Int(options.maxStations)) {
      return invalidArgOutcome('maxStations is an integer >= 2', {
        maxStations: options.maxStations,
      });
    }
    flags |= BIRAIL_FLAG_HAS_MAX_STATIONS;
    maxStationsVal = options.maxStations;
  }

  let degreeVal = 0;
  if (options.degree !== undefined) {
    if (!isNonNegU32Int(options.degree)) {
      return invalidArgOutcome('degree is an integer >= 1', { degree: options.degree });
    }
    flags |= BIRAIL_FLAG_HAS_DEGREE;
    degreeVal = options.degree;
  }

  const scaleMode = options.scale ?? 'uniform';
  const scaleId = scaleMode === 'uniform' ? 0 : scaleMode === 'width' ? 1 : -1;
  if (scaleId < 0) {
    return invalidArgOutcome("scale is 'uniform' or 'width'", { scale: scaleMode });
  }

  const hdr = new Uint8Array(40 + nParams * 8);
  const dv = new DataView(hdr.buffer);
  dv.setUint32(0, flags >>> 0, true);
  dv.setUint32(4, maxStationsVal >>> 0, true);
  dv.setUint32(8, degreeVal >>> 0, true);
  dv.setUint32(12, scaleId, true);
  dv.setUint32(16, sections.length >>> 0, true);
  dv.setUint32(20, nParams >>> 0, true);
  dv.setUint32(24, 0, true);
  dv.setUint32(28, 0, true);
  dv.setFloat64(32, tolVal, true);
  if (params !== undefined) writeF64Array(dv, 40, params);

  const parts: Uint8Array[] = [hdr, encodeNurbsCurvePacket(railA), encodeNurbsCurvePacket(railB)];
  for (let i = 0; i < sections.length; i++) {
    parts.push(encodeNurbsCurvePacket(sections[i] as RustNurbsCurve));
  }

  const loaded = requireNurbsWasm();
  if (!loaded.ok) return loaded;
  const wasm = loaded.value;
  const packet = concatPackets(parts);
  const ptr = stageBytes(wasm, packet);
  const status = wasm.mk_nurbs_birail_surface(ptr, packet.byteLength);
  if (status < 0) return err(readKernelError(wasm));
  if (status === 1) return ok({ ok: false, error: readLastBlobDomainError(wasm) });

  const raw = readLastBlobBytes(wasm);
  const odv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  const stations = odv.getUint32(0, true);
  const converged = odv.getUint32(4, true) !== 0;
  const deviation = odv.getFloat64(8, true);
  const railGap: readonly [number, number] = [odv.getFloat64(16, true), odv.getFloat64(24, true)];
  const { surface } = decodeNurbsSurfacePacket(raw, 32);
  return ok({ ok: true, value: { surface, stations, deviation, converged, railGap } });
}
