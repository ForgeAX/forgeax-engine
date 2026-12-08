import {
  ensureModelingKernelWasm,
  getModelingKernelWasm,
  type ModelingKernelWasmExports,
} from '@forgeax/modeling-kernel-wasm';
import {
  decodeNurbsCurvePacket,
  decodeNurbsSurfacePacket,
  encodeNurbsCurvePacket,
  encodeNurbsSurfacePacket,
  type RustNurbsContinuity,
  type RustNurbsCurve,
  type RustNurbsDirection,
  type RustNurbsDomainOutcome,
  type RustNurbsErrorPayload,
  type RustNurbsPatchSide,
  type RustNurbsSurface,
  type RustNurbsVec3,
} from './nurbs';
import { err, KernelError, type KernelResult, ok, readKernelError } from './result';

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

// ---- Wire Constants (matched with packages/modeling-kernel-wasm/src/freeform_eval.rs) ----

const FIELD_FLAG_HAS_NORMALS = 1 << 0;
const FIELD_FLAG_HAS_DOMAIN_UV = 1 << 1;
const FIELD_FLAG_HAS_TOLERANCE = 1 << 2;

const SHADING_FLAG_HAS_RANGE = 1 << 0;

const ZEBRA_FLAG_HAS_EYE = 1 << 0;
const ZEBRA_FLAG_HAS_DIRECTION = 1 << 1;
const ZEBRA_FLAG_HAS_WIDTH = 1 << 2;
const ZEBRA_FLAG_HAS_ORIENTATION = 1 << 3;
const ZEBRA_FLAG_HAS_REFINE = 1 << 4;

const COMB_FLAG_HAS_SAMPLES = 1 << 0;
const COMB_FLAG_HAS_SCALE = 1 << 1;

const HIGHLIGHT_MODE_LINES = 0;
const HIGHLIGHT_MODE_TRACES = 1;

const HIGHLIGHT_FIELD_REFLECTION = 0;
const HIGHLIGHT_FIELD_ISOPHOTE = 1;
const HIGHLIGHT_FIELD_SECTION = 2;

const HIGHLIGHT_FLAG_HAS_WELD = 1 << 0;
const HIGHLIGHT_FLAG_HAS_ORIGIN = 1 << 1;

const DEVIATION_TARGET_POINTS = 0;
const DEVIATION_TARGET_MESH = 1;
const DEVIATION_TARGET_SURFACES = 2;

const DEVIATION_FLAG_HAS_TOLERANCE = 1 << 0;
const DEVIATION_FLAG_HAS_SAMPLES = 1 << 1;
const DEVIATION_FLAG_HAS_BANDS = 1 << 2;

const EDGE_OP_MEASURE_EDGE = 0;
const EDGE_OP_MEASURE_EDGE_TO = 1;
const EDGE_OP_ISOPARM = 2;
const EDGE_OP_CLOSEST_SIDE_POINT = 3;
const EDGE_OP_INFLECTION_RANGES = 4;
const EDGE_OP_CURVE_FAIRNESS = 5;

const EDGE_FLAG_HAS_SAMPLES = 1 << 0;

const FAIRNESS_FLAG_HAS_SAMPLES = 1 << 0;
const FAIRNESS_FLAG_HAS_MAX_INFLECTIONS = 1 << 1;
const FAIRNESS_FLAG_HAS_SPIKE = 1 << 2;
const FAIRNESS_FLAG_HAS_MAX_CURVATURE_RATE = 1 << 3;
const FAIRNESS_FLAG_HAS_MAX_RATE_RATIO = 1 << 4;

const FEATURE_FLAG_HAS_CONTINUITY = 1 << 0;
const FEATURE_FLAG_HAS_INFLECTIONS = 1 << 1;

const QUALITY_FLAG_HAS_POSITION = 1 << 0;
const QUALITY_FLAG_HAS_ANGLE = 1 << 1;
const QUALITY_FLAG_HAS_CURVATURE = 1 << 2;
const QUALITY_FLAG_HAS_CURVATURE_FLOOR = 1 << 3;
const QUALITY_FLAG_HAS_RATE = 1 << 4;
const QUALITY_FLAG_HAS_CONTINUITY = 1 << 5;
const QUALITY_FLAG_HAS_ADJACENCY = 1 << 6;
const QUALITY_FLAG_HAS_REACH = 1 << 7;
const QUALITY_FLAG_HAS_SAMPLES = 1 << 8;
const QUALITY_FLAG_HAS_MAX_NET = 1 << 9;
const QUALITY_FLAG_HAS_ISOPARMS = 1 << 10;
const QUALITY_FLAG_HAS_HIGHLIGHTS = 1 << 11;
const QUALITY_FLAG_HAS_CLASS_PRIMARY = 1 << 12;
const QUALITY_FLAG_HAS_CLASS_BLEND = 1 << 13;
const QUALITY_FLAG_HAS_CLASS_TRIM = 1 << 14;

const EDGE_LIMITS_FLAG_POSITION = 1 << 0;
const EDGE_LIMITS_FLAG_ANGLE = 1 << 1;
const EDGE_LIMITS_FLAG_CURVATURE_RATIO = 1 << 2;
const EDGE_LIMITS_FLAG_RATE_RATIO = 1 << 3;

const NAMED_FLAG_HAS_INFLECTIONS = 1 << 0;
const NAMED_FLAG_HAS_INFLECTIONS_U = 1 << 1;
const NAMED_FLAG_HAS_INFLECTIONS_V = 1 << 2;
const NAMED_FLAG_HAS_TRANSITION = 1 << 3;
const NAMED_FLAG_HAS_TRANSITION_GAP = 1 << 4;
const NAMED_FLAG_HAS_CHORD = 1 << 5;
const NAMED_FLAG_HAS_ANGLE = 1 << 6;

const SEAM_FLAG_HAS_WELD_AT = 1 << 0;

const FILL_OP_FILL_N = 0;
const FILL_OP_FILL_QUADS = 1;

const FILL_FLAG_HAS_CONTINUITY = 1 << 0;
const FILL_FLAG_HAS_TOLERANCE = 1 << 1;
const FILL_FLAG_SPOKES = 1 << 2;

const FILL_BOUNDARY_SURFACE = 0;
const FILL_BOUNDARY_CURVE = 1;
const FILL_BOUNDARY_FLAG_HAS_RANGE = 1 << 0;

// ---- Shared Domain Types ----------------------------------------------------

export type RustFfErrorPayload = RustNurbsErrorPayload;
export type RustFfDomainOutcome<T> = RustNurbsDomainOutcome<T>;
export type RustFfVec2 = readonly [number, number];
export type RustFfSeverity = 'error' | 'warn' | 'info';
export type RustFfUncheckedReason =
  | 'missing-input'
  | 'not-requested'
  | 'unsupported'
  | 'budget'
  | 'session-poisoned';

export interface RustFfIssue<C extends string> {
  readonly code: C;
  readonly severity: RustFfSeverity;
  readonly detail: Readonly<Record<string, unknown>>;
}

export interface RustFfCoverage<C extends string> {
  readonly checked: readonly { readonly code: C; readonly subjects: number }[];
  readonly unchecked: readonly {
    readonly code: C;
    readonly reason: RustFfUncheckedReason;
    readonly subjects: number;
    readonly sample: readonly string[];
  }[];
}

export interface RustFfAnalysisMeshInput {
  readonly positions: ArrayLike<number>;
  readonly normals?: ArrayLike<number>;
  readonly domainUv?: ArrayLike<number>;
  readonly indices: ArrayLike<number>;
}

export interface RustFfSurfaceField {
  readonly positions: Float64Array;
  readonly normals: Float64Array;
  readonly indices: Uint32Array;
  readonly gaussian: Float64Array;
  readonly mean: Float64Array;
  readonly patch: Int32Array;
  readonly parameters: Float64Array;
  readonly exactVertices: number;
}

export interface RustFfSurfaceFieldOptions {
  readonly tolerance?: number;
}

export type RustFfCurvatureKind = 'gaussian' | 'mean';

export interface RustFfCurvatureShadingOptions {
  readonly kind: RustFfCurvatureKind;
  readonly range?: number;
}

export interface RustFfColoredTriangles {
  readonly positions: Float32Array;
  readonly colors: Float32Array;
  readonly triangles: number;
}

export interface RustFfCurvatureShadingResult extends RustFfColoredTriangles {
  readonly range: number;
  readonly kind: RustFfCurvatureKind;
}

export interface RustFfZebraOptions {
  readonly eye?: RustNurbsVec3;
  readonly direction?: RustNurbsVec3;
  readonly right: RustNurbsVec3;
  readonly up: RustNurbsVec3;
  readonly width?: number;
  readonly orientation?: number;
  readonly refine?: number;
}

export interface RustFfCombOptions {
  readonly samples?: number;
  readonly scale?: number;
}

export interface RustFfCurvatureComb {
  readonly positions: Float32Array;
  readonly colors: Float32Array;
  readonly scale: number;
  readonly maxCurvature: number;
}

export type RustFfHighlightOptions = (
  | ({ readonly field: 'reflection' } & RustFfZebraOptions)
  | {
      readonly field: 'isophote';
      readonly direction: RustNurbsVec3;
      readonly step: number;
    }
  | {
      readonly field: 'section';
      readonly normal: RustNurbsVec3;
      readonly step: number;
      readonly origin?: number;
    }
) & {
  readonly weld?: number;
};

export interface RustFfHighlightLine {
  readonly curve: RustNurbsCurve;
  readonly level: number;
  readonly patches: readonly number[];
}

export interface RustFfHighlightPoint {
  readonly p: RustNurbsVec3;
  readonly n: RustNurbsVec3;
  readonly patch: number;
  readonly u: number;
  readonly v: number;
  readonly side: boolean;
}

export interface RustFfHighlightTrace {
  readonly level: number;
  readonly points: readonly RustFfHighlightPoint[];
}

export interface RustFfTracedHighlights {
  readonly traces: readonly RustFfHighlightTrace[];
  readonly step: number;
  readonly origin: number;
  readonly diagonal: number;
}

export type RustFfDeviationTarget =
  | { readonly points: readonly RustNurbsVec3[] }
  | {
      readonly mesh: {
        readonly positions: ArrayLike<number>;
        readonly indices: ArrayLike<number>;
      };
    }
  | { readonly surfaces: readonly RustNurbsSurface[] };

export interface RustFfDeviationOptions {
  readonly tolerance?: number;
  readonly samples?: number;
  readonly bands?: readonly number[];
}

export type RustFfDeviationCode = 'deviation-exceeded' | 'nothing-checked';

export interface RustFfDeviationPlace {
  readonly point: RustNurbsVec3;
  readonly onSurface: RustNurbsVec3;
  readonly patch: number;
  readonly u: number;
  readonly v: number;
  readonly distance: number;
}

export interface RustFfDeviationBand {
  readonly limit: number;
  readonly share: number;
}

export interface RustFfDeviationSide {
  readonly count: number;
  readonly max: number;
  readonly mean: number;
  readonly rms: number;
  readonly p95: number;
  readonly signed: readonly [number, number];
  readonly worst: RustFfDeviationPlace;
  readonly bands: readonly RustFfDeviationBand[];
}

export interface RustFfDeviationReport {
  readonly pass: boolean;
  readonly tolerance: number;
  readonly toSurfaces: RustFfDeviationSide;
  readonly toTarget?: RustFfDeviationSide;
  readonly issues: readonly RustFfIssue<RustFfDeviationCode>[];
}

export interface RustFfEdgeResidual {
  readonly gap: number;
  readonly angle: number;
  readonly curvature: number;
  readonly curvatureRatio: number;
  readonly rate: number;
  readonly rateRatio: number;
  readonly samples: number;
}

export interface RustFfEdgeTarget {
  readonly surface: RustNurbsSurface;
  readonly side: RustNurbsPatchSide;
}

export interface RustFfSideHit {
  readonly f: number;
  readonly distance: number;
}

export interface RustFfFeatureLine {
  readonly name: string;
  readonly curve: RustNurbsCurve;
  readonly continuity?: RustNurbsContinuity;
  readonly inflections?: readonly (readonly [number, number])[];
}

export interface RustFfFairnessOptions {
  readonly samples?: number;
  readonly maxInflections?: number;
  readonly spike?: number;
  readonly maxCurvatureRate?: number;
  readonly maxRateRatio?: number;
}

export interface RustFfCurvePlace {
  readonly t: number;
  readonly point: RustNurbsVec3;
}

export interface RustFfCurveSpike extends RustFfCurvePlace {
  readonly curvature: number;
  readonly prominence: number;
}

export interface RustFfCurveFairness {
  readonly name: string;
  readonly length: number;
  readonly maxCurvature: number;
  readonly inflections: readonly RustFfCurvePlace[];
  readonly designed: readonly RustFfCurvePlace[];
  readonly spikes: readonly RustFfCurveSpike[];
  readonly curvatureRate: number;
  readonly rateRatio: number;
  readonly rateAt: RustFfCurvePlace;
  readonly pass: boolean;
}

export interface RustFfPatchTransition {
  readonly kind: 'blend' | 'corner';
  readonly continuity: 'G1' | 'G2';
  readonly gap?: number;
}

export interface RustFfSurfaceSeam {
  readonly a: string;
  readonly sideA: RustNurbsPatchSide;
  readonly b: string;
  readonly sideB: RustNurbsPatchSide | `trim${number}`;
  readonly gap: number;
  readonly weldMove: number;
  readonly weldAt?: RustNurbsVec3;
}

export interface RustFfNamedSurface {
  readonly name: string;
  readonly surface: RustNurbsSurface;
  readonly inflections?: { readonly u?: number; readonly v?: number };
  readonly transition?: RustFfPatchTransition;
  readonly trims?: readonly (readonly RustFfVec2[])[];
  readonly seams?: readonly RustFfSurfaceSeam[];
  readonly chord?: number;
  readonly angle?: number;
}

export type RustFfEdgeClass = 'primary' | 'blend' | 'trim';

export interface RustFfEdgeLimits {
  readonly position?: number;
  readonly angle?: number;
  readonly curvatureRatio?: number;
  readonly rateRatio?: number;
}

export interface RustFfWorst {
  readonly value: number;
  readonly t: number;
  readonly point: RustNurbsVec3;
}

export interface RustFfSurfaceDensity {
  readonly name: string;
  readonly net: readonly [number, number];
  readonly pass: boolean;
}

export interface RustFfContinuityEdge {
  readonly a: string;
  readonly sideA: RustNurbsPatchSide | 'trim';
  readonly trim?: number;
  readonly b: string;
  readonly sideB: RustNurbsPatchSide;
  readonly range: readonly [number, number];
  readonly samples: number;
  readonly skipped: number;
  readonly gap: RustFfWorst;
  readonly angle: RustFfWorst;
  readonly curvature: RustFfWorst;
  readonly rate: RustFfWorst;
  readonly class: RustFfEdgeClass;
  readonly achieved: RustNurbsContinuity | 'none';
  readonly required: RustNurbsContinuity;
  readonly feature?: string;
  readonly designedBreak: boolean;
  readonly pass: boolean;
}

export type RustFfSurfaceQualityCode =
  | 'surface-density'
  | 'surface-continuity'
  | 'curve-inflection'
  | 'curve-spike'
  | 'curve-curvature-rate'
  | 'surface-fairness'
  | 'highlight'
  | 'nothing-checked';

export interface RustFfSurfaceQualityThresholds {
  readonly position: number;
  readonly angle: number;
  readonly curvature?: number;
  readonly rate: number;
  readonly classes: Partial<Readonly<Record<RustFfEdgeClass, RustFfEdgeLimits>>>;
  readonly continuity: RustNurbsContinuity;
  readonly adjacency: number;
  readonly reach: number;
  readonly maxNet: readonly [number, number];
  readonly maxInflections: number;
  readonly spike: number;
  readonly maxCurvatureRate?: number;
  readonly maxRateRatio: number;
}

export interface RustFfSurfaceQualityReport {
  readonly pass: boolean;
  readonly thresholds: RustFfSurfaceQualityThresholds;
  readonly surfaces: readonly RustFfSurfaceDensity[];
  readonly edges: readonly RustFfContinuityEdge[];
  readonly curves: readonly RustFfCurveFairness[];
  readonly issues: readonly RustFfIssue<RustFfSurfaceQualityCode>[];
  readonly coverage: RustFfCoverage<RustFfSurfaceQualityCode>;
}

export interface RustFfSurfaceQualityInput {
  readonly surfaces?: readonly RustFfNamedSurface[];
  readonly curves?: readonly RustFfFeatureLine[];
}

export interface RustFfSurfaceQualityOptions {
  readonly position?: number;
  readonly angle?: number;
  readonly curvature?: number;
  readonly curvatureFloor?: number;
  readonly rate?: number;
  readonly classes?: Partial<Readonly<Record<RustFfEdgeClass, RustFfEdgeLimits>>>;
  readonly continuity?: RustNurbsContinuity;
  readonly adjacency?: number;
  readonly reach?: number;
  readonly samples?: number;
  readonly maxNet?: readonly [number, number];
  readonly fairness?: RustFfFairnessOptions;
  readonly isoparms?: number;
  readonly highlights?: RustFfHighlightOptions;
}

export type RustFfFillBoundary =
  | {
      readonly surface: RustNurbsSurface;
      readonly side: RustNurbsPatchSide;
      readonly range?: readonly [number, number];
    }
  | { readonly curve: RustNurbsCurve };

export interface RustFfFillOptions {
  readonly boundaries: readonly (RustFfFillBoundary | readonly RustFfFillBoundary[])[];
  readonly continuity?: 'G0' | 'G1' | 'G2';
  readonly tolerance?: number;
}

export type RustFfFillEdgeKind = 'side' | 'spoke';

export interface RustFfFillResidual extends RustFfEdgeResidual {
  readonly edge: RustFfFillEdgeKind;
  readonly index: number;
}

export interface RustFfFillResult {
  readonly patches: readonly RustNurbsSurface[];
  readonly residual: readonly RustFfFillResidual[];
  readonly normalSpread: number;
}

// ---- Low-Level WASM & Binary Staging Helpers --------------------------------

function align8(n: number): number {
  return ((n + 7) & ~7) >>> 0;
}

function isNonNegU32Int(v: number): boolean {
  return Number.isInteger(v) && v >= 0 && v <= 0xffff_ffff;
}

function requireFreeformEvalWasm(): KernelResult<ModelingKernelWasmExports> {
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

function readLastBlobDomainError(wasm: ModelingKernelWasmExports): RustFfErrorPayload {
  return JSON.parse(textDecoder.decode(readLastBlobBytes(wasm))) as RustFfErrorPayload;
}

function invalidArgOutcome<T = never>(
  expected: string,
  detail: Record<string, unknown> = {},
): KernelResult<RustFfDomainOutcome<T>> {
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

function invokeBlob<T>(
  packet: Uint8Array,
  call: (wasm: ModelingKernelWasmExports, ptr: number, len: number) => number,
  decode: (raw: Uint8Array) => T,
): KernelResult<RustFfDomainOutcome<T>> {
  const loaded = requireFreeformEvalWasm();
  if (!loaded.ok) return loaded;
  const wasm = loaded.value;
  const ptr = stageBytes(wasm, packet);
  const status = call(wasm, ptr, packet.byteLength);
  if (status < 0) return err(readKernelError(wasm));
  if (status === 1) return ok({ ok: false, error: readLastBlobDomainError(wasm) });
  return ok({ ok: true, value: decode(readLastBlobBytes(wasm)) });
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

function encodeUtf8String(s: string): Uint8Array {
  const bytes = textEncoder.encode(s);
  const out = new Uint8Array(align8(4 + bytes.byteLength));
  new DataView(out.buffer).setUint32(0, bytes.byteLength >>> 0, true);
  out.set(bytes, 4);
  return out;
}

function encodeF32Padded(values: ArrayLike<number>): Uint8Array {
  const out = new Uint8Array(align8(values.length * 4));
  const dv = new DataView(out.buffer);
  for (let i = 0; i < values.length; i++) {
    dv.setFloat32(i * 4, values[i] as number, true);
  }
  return out;
}

function encodeU32Padded(values: ArrayLike<number>): Uint8Array {
  const out = new Uint8Array(align8(values.length * 4));
  const dv = new DataView(out.buffer);
  for (let i = 0; i < values.length; i++) {
    dv.setUint32(i * 4, (values[i] as number) >>> 0, true);
  }
  return out;
}

function encodeI32Padded(values: ArrayLike<number>): Uint8Array {
  const out = new Uint8Array(align8(values.length * 4));
  const dv = new DataView(out.buffer);
  for (let i = 0; i < values.length; i++) {
    dv.setInt32(i * 4, (values[i] as number) | 0, true);
  }
  return out;
}

function encodeF64Array(values: ArrayLike<number>): Uint8Array {
  const out = new Uint8Array(values.length * 8);
  const dv = new DataView(out.buffer);
  for (let i = 0; i < values.length; i++) {
    dv.setFloat64(i * 8, values[i] as number, true);
  }
  return out;
}

function writeP3(dv: DataView, off: number, p: RustNurbsVec3): number {
  dv.setFloat64(off, p[0], true);
  dv.setFloat64(off + 8, p[1], true);
  dv.setFloat64(off + 16, p[2], true);
  return off + 24;
}

function encodeP3Array(points: readonly RustNurbsVec3[]): Uint8Array {
  const out = new Uint8Array(points.length * 24);
  const dv = new DataView(out.buffer);
  let off = 0;
  for (let i = 0; i < points.length; i++) {
    off = writeP3(dv, off, points[i] as RustNurbsVec3);
  }
  return out;
}

function encodeP2Array(points: readonly RustFfVec2[]): Uint8Array {
  const out = new Uint8Array(points.length * 16);
  const dv = new DataView(out.buffer);
  for (let i = 0; i < points.length; i++) {
    const p = points[i] as RustFfVec2;
    dv.setFloat64(i * 16, p[0], true);
    dv.setFloat64(i * 16 + 8, p[1], true);
  }
  return out;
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

function encodeSurfaceList(surfaces: readonly RustNurbsSurface[]): Uint8Array[] {
  const parts: Uint8Array[] = new Array(surfaces.length);
  for (let i = 0; i < surfaces.length; i++) {
    parts[i] = encodeNurbsSurfacePacket(surfaces[i] as RustNurbsSurface);
  }
  return parts;
}

// ---- Shared Domain Packet Encoders & Decoders -------------------------------

/** Encode a `RustFfSurfaceField` into the compact 8-byte-aligned wire packet. */
export function encodeSurfaceFieldPacket(field: RustFfSurfaceField): Uint8Array {
  const vCount = field.gaussian.length;
  const iCount = field.indices.length;
  const header = new Uint8Array(16);
  const dv = new DataView(header.buffer);
  dv.setUint32(0, vCount >>> 0, true);
  dv.setUint32(4, iCount >>> 0, true);
  dv.setUint32(8, field.exactVertices >>> 0, true);
  dv.setUint32(12, 0, true);
  return concatPackets([
    header,
    encodeF64Array(field.positions),
    encodeF64Array(field.normals),
    encodeF64Array(field.gaussian),
    encodeF64Array(field.mean),
    encodeF64Array(field.parameters),
    encodeI32Padded(field.patch),
    encodeU32Padded(field.indices),
  ]);
}

/** Decode a `RustFfSurfaceField` from a compact binary packet. */
export function decodeSurfaceFieldPacket(bytes: Uint8Array, offset = 0): RustFfSurfaceField {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const vCount = dv.getUint32(offset, true);
  const iCount = dv.getUint32(offset + 4, true);
  const exactVertices = dv.getUint32(offset + 8, true);
  let off = offset + 16;

  const takeF64 = (count: number): Float64Array => {
    const slice = new Float64Array(bytes.buffer, bytes.byteOffset + off, count).slice();
    off += count * 8;
    return slice;
  };
  const positions = takeF64(vCount * 3);
  const normals = takeF64(vCount * 3);
  const gaussian = takeF64(vCount);
  const mean = takeF64(vCount);
  const parameters = takeF64(vCount * 2);
  const patch = new Int32Array(bytes.buffer, bytes.byteOffset + off, vCount).slice();
  off += align8(vCount * 4);
  const indices = new Uint32Array(bytes.buffer, bytes.byteOffset + off, iCount).slice();
  return { positions, normals, indices, gaussian, mean, patch, parameters, exactVertices };
}

function encodeZebraOptions(options: RustFfZebraOptions): Uint8Array {
  const out = new Uint8Array(120);
  const dv = new DataView(out.buffer);
  let flags = 0;
  if (options.eye !== undefined) flags |= ZEBRA_FLAG_HAS_EYE;
  if (options.direction !== undefined) flags |= ZEBRA_FLAG_HAS_DIRECTION;
  if (options.width !== undefined) flags |= ZEBRA_FLAG_HAS_WIDTH;
  if (options.orientation !== undefined) flags |= ZEBRA_FLAG_HAS_ORIENTATION;
  if (options.refine !== undefined) flags |= ZEBRA_FLAG_HAS_REFINE;

  dv.setUint32(0, flags >>> 0, true);
  dv.setUint32(4, (options.refine ?? 0) >>> 0, true);
  let off = 8;
  off = writeP3(dv, off, options.eye ?? [0, 0, 0]);
  off = writeP3(dv, off, options.direction ?? [0, 0, 0]);
  off = writeP3(dv, off, options.right);
  off = writeP3(dv, off, options.up);
  dv.setFloat64(off, options.width ?? 0, true);
  dv.setFloat64(off + 8, options.orientation ?? 0, true);
  return out;
}

function encodeHighlightHeader(kind: number, flags: number, weld: number): Uint8Array {
  const hdr = new Uint8Array(16);
  const dv = new DataView(hdr.buffer);
  dv.setUint32(0, kind >>> 0, true);
  dv.setUint32(4, flags >>> 0, true);
  dv.setFloat64(8, weld, true);
  return hdr;
}

function encodeHighlightOptions(options: RustFfHighlightOptions): Uint8Array | null {
  let flags = options.weld !== undefined ? HIGHLIGHT_FLAG_HAS_WELD : 0;
  const weld = options.weld ?? 0;
  if (options.field === 'reflection') {
    return concatPackets([
      encodeHighlightHeader(HIGHLIGHT_FIELD_REFLECTION, flags, weld),
      encodeZebraOptions(options),
    ]);
  }
  if (options.field === 'isophote') {
    const body = new Uint8Array(32);
    const dv = new DataView(body.buffer);
    writeP3(dv, 0, options.direction);
    dv.setFloat64(24, options.step, true);
    return concatPackets([encodeHighlightHeader(HIGHLIGHT_FIELD_ISOPHOTE, flags, weld), body]);
  }
  if (options.field === 'section') {
    if (options.origin !== undefined) flags |= HIGHLIGHT_FLAG_HAS_ORIGIN;
    const body = new Uint8Array(40);
    const dv = new DataView(body.buffer);
    writeP3(dv, 0, options.normal);
    dv.setFloat64(24, options.step, true);
    dv.setFloat64(32, options.origin ?? 0, true);
    return concatPackets([encodeHighlightHeader(HIGHLIGHT_FIELD_SECTION, flags, weld), body]);
  }
  return null;
}

function encodeFairnessOptions(options: RustFfFairnessOptions = {}): Uint8Array {
  const out = new Uint8Array(40);
  const dv = new DataView(out.buffer);
  let flags = 0;
  if (options.samples !== undefined) flags |= FAIRNESS_FLAG_HAS_SAMPLES;
  if (options.maxInflections !== undefined) flags |= FAIRNESS_FLAG_HAS_MAX_INFLECTIONS;
  if (options.spike !== undefined) flags |= FAIRNESS_FLAG_HAS_SPIKE;
  if (options.maxCurvatureRate !== undefined) flags |= FAIRNESS_FLAG_HAS_MAX_CURVATURE_RATE;
  if (options.maxRateRatio !== undefined) flags |= FAIRNESS_FLAG_HAS_MAX_RATE_RATIO;
  dv.setUint32(0, flags >>> 0, true);
  dv.setUint32(4, (options.samples ?? 0) >>> 0, true);
  dv.setUint32(8, (options.maxInflections ?? 0) >>> 0, true);
  dv.setUint32(12, 0, true);
  dv.setFloat64(16, options.spike ?? 0, true);
  dv.setFloat64(24, options.maxCurvatureRate ?? 0, true);
  dv.setFloat64(32, options.maxRateRatio ?? 0, true);
  return out;
}

function encodeInflectionPairs(ranges: readonly (readonly [number, number])[]): Uint8Array {
  const out = new Uint8Array(ranges.length * 16);
  const dv = new DataView(out.buffer);
  for (let i = 0; i < ranges.length; i++) {
    const r = ranges[i] as readonly [number, number];
    dv.setFloat64(i * 16, r[0], true);
    dv.setFloat64(i * 16 + 8, r[1], true);
  }
  return out;
}

function encodeFeatureLine(line: RustFfFeatureLine): Uint8Array | null {
  let flags = 0;
  let contId = 0;
  if (line.continuity !== undefined) {
    const encoded = encodeContinuity(line.continuity);
    if (encoded === null) return null;
    flags |= FEATURE_FLAG_HAS_CONTINUITY;
    contId = encoded;
  }
  const hasInf = line.inflections !== undefined;
  if (hasInf) flags |= FEATURE_FLAG_HAS_INFLECTIONS;
  const hdr = new Uint8Array(16);
  const dv = new DataView(hdr.buffer);
  dv.setUint32(0, flags >>> 0, true);
  dv.setUint32(4, contId >>> 0, true);
  dv.setUint32(8, (line.inflections?.length ?? 0) >>> 0, true);
  dv.setUint32(12, 0, true);
  const parts: Uint8Array[] = [hdr, encodeUtf8String(line.name)];
  if (hasInf) parts.push(encodeInflectionPairs(line.inflections));
  parts.push(encodeNurbsCurvePacket(line.curve));
  return concatPackets(parts);
}

function encodeEdgeLimits(limits: RustFfEdgeLimits): Uint8Array {
  const out = new Uint8Array(40);
  const dv = new DataView(out.buffer);
  let flags = 0;
  if (limits.position !== undefined) flags |= EDGE_LIMITS_FLAG_POSITION;
  if (limits.angle !== undefined) flags |= EDGE_LIMITS_FLAG_ANGLE;
  if (limits.curvatureRatio !== undefined) flags |= EDGE_LIMITS_FLAG_CURVATURE_RATIO;
  if (limits.rateRatio !== undefined) flags |= EDGE_LIMITS_FLAG_RATE_RATIO;
  dv.setUint32(0, flags >>> 0, true);
  dv.setUint32(4, 0, true);
  dv.setFloat64(8, limits.position ?? 0, true);
  dv.setFloat64(16, limits.angle ?? 0, true);
  dv.setFloat64(24, limits.curvatureRatio ?? 0, true);
  dv.setFloat64(32, limits.rateRatio ?? 0, true);
  return out;
}

function encodeSeamSideB(sideB: RustNurbsPatchSide | `trim${number}`): [number, number] | null {
  if (sideB.startsWith('trim')) {
    const idx = Number(sideB.slice(4));
    return isNonNegU32Int(idx) ? [4, idx] : null;
  }
  const id = encodeSide(sideB as RustNurbsPatchSide);
  return id === null ? null : [id, 0];
}

function encodeSeam(seam: RustFfSurfaceSeam): Uint8Array | null {
  const sideA = encodeSide(seam.sideA);
  const sideB = encodeSeamSideB(seam.sideB);
  if (sideA === null || sideB === null) return null;
  const hdr = new Uint8Array(56);
  const dv = new DataView(hdr.buffer);
  dv.setUint32(0, sideA >>> 0, true);
  dv.setUint32(4, sideB[0] >>> 0, true);
  dv.setUint32(8, sideB[1] >>> 0, true);
  dv.setUint32(12, seam.weldAt !== undefined ? SEAM_FLAG_HAS_WELD_AT : 0, true);
  dv.setFloat64(16, seam.gap, true);
  dv.setFloat64(24, seam.weldMove, true);
  writeP3(dv, 32, seam.weldAt ?? [0, 0, 0]);
  return concatPackets([hdr, encodeUtf8String(seam.a), encodeUtf8String(seam.b)]);
}

function encodeTransitionPacked(tr: RustFfPatchTransition): number | null {
  const kind = tr.kind === 'blend' ? 0 : tr.kind === 'corner' ? 1 : -1;
  const cont = tr.continuity === 'G1' ? 0 : tr.continuity === 'G2' ? 1 : -1;
  if (kind < 0 || cont < 0) return null;
  return (cont << 16) | kind;
}

function namedHeaderFlags(entry: RustFfNamedSurface): number {
  let flags = 0;
  if (entry.inflections !== undefined) {
    flags |= NAMED_FLAG_HAS_INFLECTIONS;
    if (entry.inflections.u !== undefined) flags |= NAMED_FLAG_HAS_INFLECTIONS_U;
    if (entry.inflections.v !== undefined) flags |= NAMED_FLAG_HAS_INFLECTIONS_V;
  }
  if (entry.transition !== undefined) {
    flags |= NAMED_FLAG_HAS_TRANSITION;
    if (entry.transition.gap !== undefined) flags |= NAMED_FLAG_HAS_TRANSITION_GAP;
  }
  if (entry.chord !== undefined) flags |= NAMED_FLAG_HAS_CHORD;
  if (entry.angle !== undefined) flags |= NAMED_FLAG_HAS_ANGLE;
  return flags;
}

function encodeNamedHeader(entry: RustFfNamedSurface): Uint8Array | null {
  let trPacked = 0;
  if (entry.transition !== undefined) {
    const packed = encodeTransitionPacked(entry.transition);
    if (packed === null) return null;
    trPacked = packed;
  }
  const hdr = new Uint8Array(48);
  const dv = new DataView(hdr.buffer);
  dv.setUint32(0, namedHeaderFlags(entry) >>> 0, true);
  dv.setUint32(4, (entry.inflections?.u ?? 0) >>> 0, true);
  dv.setUint32(8, (entry.inflections?.v ?? 0) >>> 0, true);
  dv.setUint32(12, trPacked >>> 0, true);
  dv.setUint32(16, (entry.trims?.length ?? 0) >>> 0, true);
  dv.setUint32(20, (entry.seams?.length ?? 0) >>> 0, true);
  dv.setFloat64(24, entry.transition?.gap ?? 0, true);
  dv.setFloat64(32, entry.chord ?? 0, true);
  dv.setFloat64(40, entry.angle ?? 0, true);
  return hdr;
}

function encodeTrimLoop(loop: readonly RustFfVec2[]): Uint8Array {
  const hdr = new Uint8Array(8);
  new DataView(hdr.buffer).setUint32(0, loop.length >>> 0, true);
  return concatPackets([hdr, encodeP2Array(loop)]);
}

function encodeNamedSurface(entry: RustFfNamedSurface): Uint8Array | null {
  const hdr = encodeNamedHeader(entry);
  if (hdr === null) return null;
  const parts: Uint8Array[] = [
    hdr,
    encodeUtf8String(entry.name),
    encodeNurbsSurfacePacket(entry.surface),
  ];
  for (const loop of entry.trims ?? []) {
    parts.push(encodeTrimLoop(loop));
  }
  for (const seam of entry.seams ?? []) {
    const encoded = encodeSeam(seam);
    if (encoded === null) return null;
    parts.push(encoded);
  }
  return concatPackets(parts);
}

function decodeEdgeResidual(raw: Uint8Array): RustFfEdgeResidual {
  const f64 = new Float64Array(raw.buffer, raw.byteOffset, 7);
  return {
    gap: f64[0] as number,
    angle: f64[1] as number,
    curvature: f64[2] as number,
    curvatureRatio: f64[3] as number,
    rate: f64[4] as number,
    rateRatio: f64[5] as number,
    samples: f64[6] as number,
  };
}

function decodeJsonNumber(v: unknown): number | undefined {
  if (typeof v === 'number') return v;
  if (v === 'Infinity') return Number.POSITIVE_INFINITY;
  if (v === '-Infinity') return Number.NEGATIVE_INFINITY;
  return undefined;
}

function normalizeEdgeLimits(raw: Record<string, unknown>): RustFfEdgeLimits {
  const position = decodeJsonNumber(raw.position);
  const angle = decodeJsonNumber(raw.angle);
  const curvatureRatio = decodeJsonNumber(raw.curvatureRatio);
  const rateRatio = decodeJsonNumber(raw.rateRatio);
  return {
    ...(position !== undefined ? { position } : {}),
    ...(angle !== undefined ? { angle } : {}),
    ...(curvatureRatio !== undefined ? { curvatureRatio } : {}),
    ...(rateRatio !== undefined ? { rateRatio } : {}),
  };
}

function normalizeClassesMap(
  raw: Record<string, unknown>,
): Partial<Readonly<Record<RustFfEdgeClass, RustFfEdgeLimits>>> {
  const out: Partial<Record<RustFfEdgeClass, RustFfEdgeLimits>> = {};
  for (const cls of ['primary', 'blend', 'trim'] as const) {
    const entry = raw[cls];
    if (entry !== undefined && entry !== null && typeof entry === 'object') {
      out[cls] = normalizeEdgeLimits(entry as Record<string, unknown>);
    }
  }
  return out;
}

function decodeQualityReport(raw: Uint8Array): RustFfSurfaceQualityReport {
  const parsed = JSON.parse(textDecoder.decode(raw)) as RustFfSurfaceQualityReport & {
    thresholds: RustFfSurfaceQualityThresholds & { classes: Record<string, unknown> };
  };
  return {
    ...parsed,
    thresholds: {
      ...parsed.thresholds,
      classes: normalizeClassesMap(parsed.thresholds.classes),
    },
  };
}

// ---- 1. Surface Field -------------------------------------------------------

/** Compute vertex normals, Gaussian/mean curvatures, and exact patch parameters for a render mesh. */
export function rustFfSurfaceField(
  mesh: RustFfAnalysisMeshInput,
  surfaces: readonly RustNurbsSurface[] = [],
  options: RustFfSurfaceFieldOptions = {},
): KernelResult<RustFfDomainOutcome<RustFfSurfaceField>> {
  let flags = 0;
  if (mesh.normals !== undefined) flags |= FIELD_FLAG_HAS_NORMALS;
  if (mesh.domainUv !== undefined) flags |= FIELD_FLAG_HAS_DOMAIN_UV;
  if (options.tolerance !== undefined) flags |= FIELD_FLAG_HAS_TOLERANCE;

  const hdr = new Uint8Array(32);
  const dv = new DataView(hdr.buffer);
  dv.setUint32(0, mesh.positions.length >>> 0, true);
  dv.setUint32(4, (mesh.normals?.length ?? 0) >>> 0, true);
  dv.setUint32(8, (mesh.domainUv?.length ?? 0) >>> 0, true);
  dv.setUint32(12, mesh.indices.length >>> 0, true);
  dv.setUint32(16, surfaces.length >>> 0, true);
  dv.setUint32(20, flags >>> 0, true);
  dv.setFloat64(24, options.tolerance ?? 0, true);

  const parts: Uint8Array[] = [hdr, encodeF32Padded(mesh.positions)];
  if (mesh.normals !== undefined) parts.push(encodeF32Padded(mesh.normals));
  if (mesh.domainUv !== undefined) parts.push(encodeF32Padded(mesh.domainUv));
  parts.push(encodeU32Padded(mesh.indices), ...encodeSurfaceList(surfaces));

  return invokeBlob(
    concatPackets(parts),
    (w, p, l) => w.mk_ff_surface_field(p, l),
    (raw) => decodeSurfaceFieldPacket(raw),
  );
}

// ---- 2. Curvature Shading ---------------------------------------------------

function decodeCurvatureShading(raw: Uint8Array): RustFfCurvatureShadingResult {
  const dv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  const triangles = dv.getUint32(0, true);
  const kind: RustFfCurvatureKind = dv.getUint32(4, true) === 1 ? 'mean' : 'gaussian';
  const range = dv.getFloat64(8, true);
  const posCount = triangles * 9;
  const colCount = triangles * 12;
  const positions = new Float32Array(raw.buffer, raw.byteOffset + 16, posCount).slice();
  const colors = new Float32Array(raw.buffer, raw.byteOffset + 16 + posCount * 4, colCount).slice();
  return { positions, colors, triangles, range, kind };
}

/** Map a `RustFfSurfaceField`'s Gaussian or mean curvature to diverging vertex-colored triangles. */
export function rustFfCurvatureShading(
  field: RustFfSurfaceField,
  options: RustFfCurvatureShadingOptions,
): KernelResult<RustFfDomainOutcome<RustFfCurvatureShadingResult>> {
  const kindId = options.kind === 'gaussian' ? 0 : options.kind === 'mean' ? 1 : -1;
  if (kindId < 0) return invalidArgOutcome('kind is gaussian or mean', { kind: options.kind });
  const hdr = new Uint8Array(16);
  const dv = new DataView(hdr.buffer);
  dv.setUint32(0, kindId >>> 0, true);
  dv.setUint32(4, options.range !== undefined ? SHADING_FLAG_HAS_RANGE : 0, true);
  dv.setFloat64(8, options.range ?? 0, true);
  const packet = concatPackets([hdr, encodeSurfaceFieldPacket(field)]);
  return invokeBlob(packet, (w, p, l) => w.mk_ff_curvature_shading(p, l), decodeCurvatureShading);
}

// ---- 3. Zebra Stripes -------------------------------------------------------

function decodeColoredTriangles(raw: Uint8Array): RustFfColoredTriangles {
  const dv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  const triangles = dv.getUint32(0, true);
  const posCount = triangles * 9;
  const colCount = triangles * 12;
  const positions = new Float32Array(raw.buffer, raw.byteOffset + 8, posCount).slice();
  const colors = new Float32Array(raw.buffer, raw.byteOffset + 8 + posCount * 4, colCount).slice();
  return { positions, colors, triangles };
}

/** Generate adaptively subdivided zebra-stripe reflection triangles from a `RustFfSurfaceField`. */
export function rustFfZebraStripes(
  field: RustFfSurfaceField,
  surfaces: readonly RustNurbsSurface[],
  options: RustFfZebraOptions,
): KernelResult<RustFfDomainOutcome<RustFfColoredTriangles>> {
  if (options.refine !== undefined && !isNonNegU32Int(options.refine)) {
    return invalidArgOutcome('refine is an integer from 0 to 6', { refine: options.refine });
  }
  const hdr = new Uint8Array(8);
  new DataView(hdr.buffer).setUint32(0, surfaces.length >>> 0, true);
  const packet = concatPackets([
    hdr,
    encodeZebraOptions(options),
    encodeSurfaceFieldPacket(field),
    ...encodeSurfaceList(surfaces),
  ]);
  return invokeBlob(packet, (w, p, l) => w.mk_ff_zebra_stripes(p, l), decodeColoredTriangles);
}

// ---- 4. Curvature Comb ------------------------------------------------------

function decodeCurvatureComb(raw: Uint8Array): RustFfCurvatureComb {
  const dv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  const posLen = dv.getUint32(0, true);
  const colLen = dv.getUint32(4, true);
  const scale = dv.getFloat64(8, true);
  const maxCurvature = dv.getFloat64(16, true);
  const positions = new Float32Array(raw.buffer, raw.byteOffset + 24, posLen).slice();
  const colors = new Float32Array(raw.buffer, raw.byteOffset + 24 + posLen * 4, colLen).slice();
  return { positions, colors, scale, maxCurvature };
}

/** Generate a line-list curvature comb (teeth + tip envelope) for a NURBS curve. */
export function rustFfCurvatureComb(
  curve: RustNurbsCurve,
  options: RustFfCombOptions = {},
): KernelResult<RustFfDomainOutcome<RustFfCurvatureComb>> {
  if (options.samples !== undefined && !isNonNegU32Int(options.samples)) {
    return invalidArgOutcome('comb samples is an integer from 2 to 1024', {
      samples: options.samples,
    });
  }
  let flags = 0;
  if (options.samples !== undefined) flags |= COMB_FLAG_HAS_SAMPLES;
  if (options.scale !== undefined) flags |= COMB_FLAG_HAS_SCALE;
  const hdr = new Uint8Array(16);
  const dv = new DataView(hdr.buffer);
  dv.setUint32(0, flags >>> 0, true);
  dv.setUint32(4, (options.samples ?? 0) >>> 0, true);
  dv.setFloat64(8, options.scale ?? 0, true);
  const packet = concatPackets([hdr, encodeNurbsCurvePacket(curve)]);
  return invokeBlob(packet, (w, p, l) => w.mk_ff_curvature_comb(p, l), decodeCurvatureComb);
}

// ---- 5. Highlight Lines & Traces --------------------------------------------

function decodeHighlightLines(raw: Uint8Array): readonly RustFfHighlightLine[] {
  const dv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  const count = dv.getUint32(0, true);
  let off = 8;
  const out: RustFfHighlightLine[] = new Array(count);
  for (let i = 0; i < count; i++) {
    const level = dv.getFloat64(off, true);
    const patchCount = dv.getUint32(off + 8, true);
    off += 16;
    const patches: number[] = new Array(patchCount);
    for (let j = 0; j < patchCount; j++) {
      patches[j] = dv.getUint32(off + j * 4, true);
    }
    off += align8(patchCount * 4);
    const decoded = decodeNurbsCurvePacket(raw, off);
    off = decoded.nextOffset;
    out[i] = { curve: decoded.curve, level, patches };
  }
  return out;
}

function decodeHighlightPoint(dv: DataView, off: number): RustFfHighlightPoint {
  return {
    p: [dv.getFloat64(off, true), dv.getFloat64(off + 8, true), dv.getFloat64(off + 16, true)],
    n: [
      dv.getFloat64(off + 24, true),
      dv.getFloat64(off + 32, true),
      dv.getFloat64(off + 40, true),
    ],
    u: dv.getFloat64(off + 48, true),
    v: dv.getFloat64(off + 56, true),
    patch: dv.getUint32(off + 64, true),
    side: dv.getUint32(off + 68, true) !== 0,
  };
}

function decodeTracedHighlights(raw: Uint8Array): RustFfTracedHighlights {
  const dv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  const traceCount = dv.getUint32(0, true);
  const step = dv.getFloat64(8, true);
  const origin = dv.getFloat64(16, true);
  const diagonal = dv.getFloat64(24, true);
  let off = 32;
  const traces: RustFfHighlightTrace[] = new Array(traceCount);
  for (let i = 0; i < traceCount; i++) {
    const level = dv.getFloat64(off, true);
    const ptCount = dv.getUint32(off + 8, true);
    off += 16;
    const points: RustFfHighlightPoint[] = new Array(ptCount);
    for (let j = 0; j < ptCount; j++) {
      points[j] = decodeHighlightPoint(dv, off);
      off += 72;
    }
    traces[i] = { level, points };
  }
  return { traces, step, origin, diagonal };
}

function buildHighlightPacket(
  mode: number,
  surfaces: readonly RustNurbsSurface[],
  options: RustFfHighlightOptions,
): Uint8Array | null {
  const optBytes = encodeHighlightOptions(options);
  if (optBytes === null) return null;
  const hdr = new Uint8Array(8);
  const dv = new DataView(hdr.buffer);
  dv.setUint32(0, mode >>> 0, true);
  dv.setUint32(4, surfaces.length >>> 0, true);
  return concatPackets([hdr, optBytes, ...encodeSurfaceList(surfaces)]);
}

/** Extract fitted cubic NURBS highlight lines (reflection, isophote, or plane section). */
export function rustFfHighlightLines(
  surfaces: readonly RustNurbsSurface[],
  options: RustFfHighlightOptions,
): KernelResult<RustFfDomainOutcome<readonly RustFfHighlightLine[]>> {
  const packet = buildHighlightPacket(HIGHLIGHT_MODE_LINES, surfaces, options);
  if (packet === null)
    return invalidArgOutcome('highlight field is reflection, isophote or section');
  return invokeBlob(packet, (w, p, l) => w.mk_ff_highlight_lines(p, l), decodeHighlightLines);
}

/** Trace raw cross-patch highlight polylines (reflection, isophote, or plane section). */
export function rustFfTraceHighlights(
  surfaces: readonly RustNurbsSurface[],
  options: RustFfHighlightOptions,
): KernelResult<RustFfDomainOutcome<RustFfTracedHighlights>> {
  const packet = buildHighlightPacket(HIGHLIGHT_MODE_TRACES, surfaces, options);
  if (packet === null)
    return invalidArgOutcome('highlight field is reflection, isophote or section');
  return invokeBlob(packet, (w, p, l) => w.mk_ff_highlight_lines(p, l), decodeTracedHighlights);
}

// ---- 6. Surface Deviation ---------------------------------------------------

function encodeDeviationTarget(target: RustFfDeviationTarget): {
  readonly kind: number;
  readonly bytes: Uint8Array;
} {
  if ('points' in target) {
    const hdr = new Uint8Array(8);
    new DataView(hdr.buffer).setUint32(0, target.points.length >>> 0, true);
    return {
      kind: DEVIATION_TARGET_POINTS,
      bytes: concatPackets([hdr, encodeP3Array(target.points)]),
    };
  }
  if ('mesh' in target) {
    const hdr = new Uint8Array(8);
    const dv = new DataView(hdr.buffer);
    dv.setUint32(0, target.mesh.positions.length >>> 0, true);
    dv.setUint32(4, target.mesh.indices.length >>> 0, true);
    return {
      kind: DEVIATION_TARGET_MESH,
      bytes: concatPackets([
        hdr,
        encodeF64Array(target.mesh.positions),
        encodeU32Padded(target.mesh.indices),
      ]),
    };
  }
  const hdr = new Uint8Array(8);
  new DataView(hdr.buffer).setUint32(0, target.surfaces.length >>> 0, true);
  return {
    kind: DEVIATION_TARGET_SURFACES,
    bytes: concatPackets([hdr, ...encodeSurfaceList(target.surfaces)]),
  };
}

/** Measure bidirectional sampled deviation between NURBS surfaces and points, meshes, or target surfaces. */
export function rustFfSurfaceDeviation(
  surfaces: readonly RustNurbsSurface[],
  target: RustFfDeviationTarget,
  options: RustFfDeviationOptions = {},
): KernelResult<RustFfDomainOutcome<RustFfDeviationReport>> {
  if (options.samples !== undefined && !isNonNegU32Int(options.samples)) {
    return invalidArgOutcome('samples is an integer >= 2', { samples: options.samples });
  }
  const encodedTarget = encodeDeviationTarget(target);
  let flags = 0;
  if (options.tolerance !== undefined) flags |= DEVIATION_FLAG_HAS_TOLERANCE;
  if (options.samples !== undefined) flags |= DEVIATION_FLAG_HAS_SAMPLES;
  if (options.bands !== undefined) flags |= DEVIATION_FLAG_HAS_BANDS;

  const hdr = new Uint8Array(32);
  const dv = new DataView(hdr.buffer);
  dv.setUint32(0, encodedTarget.kind >>> 0, true);
  dv.setUint32(4, surfaces.length >>> 0, true);
  dv.setUint32(8, flags >>> 0, true);
  dv.setUint32(12, (options.samples ?? 0) >>> 0, true);
  dv.setUint32(16, (options.bands?.length ?? 0) >>> 0, true);
  dv.setUint32(20, 0, true);
  dv.setFloat64(24, options.tolerance ?? 0, true);

  const parts: Uint8Array[] = [hdr];
  if (options.bands !== undefined) parts.push(encodeF64Array(options.bands));
  parts.push(...encodeSurfaceList(surfaces), encodedTarget.bytes);

  return invokeBlob(
    concatPackets(parts),
    (w, p, l) => w.mk_ff_surface_deviation(p, l),
    (raw) => JSON.parse(textDecoder.decode(raw)) as RustFfDeviationReport,
  );
}

// ---- 7. Edge Continuity, Isoparm, Side Inversion & Curve Fairness -----------

/** Measure cross-edge G0/G1/G2/G3 continuity between two patch sides. */
export function rustFfMeasureEdge(
  a: RustNurbsSurface,
  sideA: RustNurbsPatchSide,
  b: RustNurbsSurface,
  sideB: RustNurbsPatchSide,
  samples?: number,
): KernelResult<RustFfDomainOutcome<RustFfEdgeResidual>> {
  const sA = encodeSide(sideA);
  const sB = encodeSide(sideB);
  if (sA === null || sB === null) return invalidArgOutcome('side is u0, u1, v0 or v1');
  if (samples !== undefined && !isNonNegU32Int(samples)) {
    return invalidArgOutcome('samples is an integer from 2 to 1024', { samples });
  }
  const hdr = new Uint8Array(16);
  const dv = new DataView(hdr.buffer);
  dv.setUint32(0, sA >>> 0, true);
  dv.setUint32(4, sB >>> 0, true);
  dv.setUint32(8, samples !== undefined ? EDGE_FLAG_HAS_SAMPLES : 0, true);
  dv.setUint32(12, (samples ?? 0) >>> 0, true);
  const packet = concatPackets([hdr, encodeNurbsSurfacePacket(a), encodeNurbsSurfacePacket(b)]);
  return invokeBlob(
    packet,
    (w, p, l) => w.mk_ff_measure_edge(EDGE_OP_MEASURE_EDGE, p, l),
    decodeEdgeResidual,
  );
}

/** Measure cross-edge G0/G1/G2/G3 continuity from `a`'s side against one or more target patch sides. */
export function rustFfMeasureEdgeTo(
  a: RustNurbsSurface,
  sideA: RustNurbsPatchSide,
  targets: readonly RustFfEdgeTarget[],
  samples?: number,
): KernelResult<RustFfDomainOutcome<RustFfEdgeResidual>> {
  const sA = encodeSide(sideA);
  if (sA === null) return invalidArgOutcome('side is u0, u1, v0 or v1', { side: sideA });
  if (samples !== undefined && !isNonNegU32Int(samples)) {
    return invalidArgOutcome('samples is an integer from 2 to 1024', { samples });
  }
  const targetSideIds: number[] = new Array(targets.length);
  const targetPackets: Uint8Array[] = new Array(targets.length);
  for (let i = 0; i < targets.length; i++) {
    const t = targets[i] as RustFfEdgeTarget;
    const id = encodeSide(t.side);
    if (id === null) return invalidArgOutcome('side is u0, u1, v0 or v1', { side: t.side });
    targetSideIds[i] = id;
    targetPackets[i] = encodeNurbsSurfacePacket(t.surface);
  }
  const hdr = new Uint8Array(16);
  const dv = new DataView(hdr.buffer);
  dv.setUint32(0, sA >>> 0, true);
  dv.setUint32(4, targets.length >>> 0, true);
  dv.setUint32(8, samples !== undefined ? EDGE_FLAG_HAS_SAMPLES : 0, true);
  dv.setUint32(12, (samples ?? 0) >>> 0, true);
  const packet = concatPackets([
    hdr,
    encodeNurbsSurfacePacket(a),
    encodeU32Padded(targetSideIds),
    ...targetPackets,
  ]);
  return invokeBlob(
    packet,
    (w, p, l) => w.mk_ff_measure_edge(EDGE_OP_MEASURE_EDGE_TO, p, l),
    decodeEdgeResidual,
  );
}

/** Extract the exact isoparm of `surface` running along `'u'` or `'v'` at normalized parameter `f`. */
export function rustFfIsoparm(
  surface: RustNurbsSurface,
  along: RustNurbsDirection,
  f: number,
): KernelResult<RustFfDomainOutcome<RustNurbsCurve>> {
  const dirId = encodeDir(along);
  if (dirId === null) return invalidArgOutcome('along is u or v', { along });
  const hdr = new Uint8Array(16);
  const dv = new DataView(hdr.buffer);
  dv.setUint32(0, dirId >>> 0, true);
  dv.setUint32(4, 0, true);
  dv.setFloat64(8, f, true);
  const packet = concatPackets([hdr, encodeNurbsSurfacePacket(surface)]);
  return invokeBlob(
    packet,
    (w, p, l) => w.mk_ff_measure_edge(EDGE_OP_ISOPARM, p, l),
    (raw) => decodeNurbsCurvePacket(raw).curve,
  );
}

/** Find the closest point on one natural side of `surface` to 3D `point`. */
export function rustFfClosestSidePoint(
  surface: RustNurbsSurface,
  side: RustNurbsPatchSide,
  point: RustNurbsVec3,
): KernelResult<RustFfDomainOutcome<RustFfSideHit>> {
  const sideId = encodeSide(side);
  if (sideId === null) return invalidArgOutcome('side is u0, u1, v0 or v1', { side });
  const hdr = new Uint8Array(32);
  const dv = new DataView(hdr.buffer);
  dv.setUint32(0, sideId >>> 0, true);
  dv.setUint32(4, 0, true);
  writeP3(dv, 8, point);
  const packet = concatPackets([hdr, encodeNurbsSurfacePacket(surface)]);
  return invokeBlob(
    packet,
    (w, p, l) => w.mk_ff_measure_edge(EDGE_OP_CLOSEST_SIDE_POINT, p, l),
    (raw) => {
      const f64 = new Float64Array(raw.buffer, raw.byteOffset, 2);
      return { f: f64[0] as number, distance: f64[1] as number };
    },
  );
}

function decodeInflectionRanges(raw: Uint8Array): readonly (readonly [number, number])[] {
  const dv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  const count = dv.getUint32(0, true);
  const out: [number, number][] = new Array(count);
  for (let i = 0; i < count; i++) {
    out[i] = [dv.getFloat64(8 + i * 16, true), dv.getFloat64(16 + i * 16, true)];
  }
  return out;
}

/** Validate a feature line's declared inflection ranges (`0 <= t0 < t1 <= 1`). */
export function rustFfInflectionRanges(
  line: Pick<RustFfFeatureLine, 'name' | 'inflections'>,
): KernelResult<RustFfDomainOutcome<readonly (readonly [number, number])[]>> {
  const hasInf = line.inflections !== undefined;
  const hdr = new Uint8Array(8);
  const dv = new DataView(hdr.buffer);
  dv.setUint32(0, hasInf ? FEATURE_FLAG_HAS_INFLECTIONS : 0, true);
  dv.setUint32(4, (line.inflections?.length ?? 0) >>> 0, true);
  const parts: Uint8Array[] = [hdr, encodeUtf8String(line.name)];
  if (hasInf) parts.push(encodeInflectionPairs(line.inflections));
  return invokeBlob(
    concatPackets(parts),
    (w, p, l) => w.mk_ff_measure_edge(EDGE_OP_INFLECTION_RANGES, p, l),
    decodeInflectionRanges,
  );
}

/** Evaluate curvature, inflections, spikes, and curvature-rate fairness of a NURBS feature line. */
export function rustFfCurveFairness(
  line: RustFfFeatureLine,
  options: RustFfFairnessOptions = {},
): KernelResult<RustFfDomainOutcome<RustFfCurveFairness>> {
  if (options.samples !== undefined && !isNonNegU32Int(options.samples)) {
    return invalidArgOutcome('fairness samples is an integer from 16 to 4096', {
      samples: options.samples,
    });
  }
  if (options.maxInflections !== undefined && !isNonNegU32Int(options.maxInflections)) {
    return invalidArgOutcome('maxInflections is a non-negative integer', {
      maxInflections: options.maxInflections,
    });
  }
  const encodedLine = encodeFeatureLine(line);
  if (encodedLine === null) {
    return invalidArgOutcome('continuity is G0, G1, G2 or G3', { continuity: line.continuity });
  }
  const packet = concatPackets([encodeFairnessOptions(options), encodedLine]);
  return invokeBlob(
    packet,
    (w, p, l) => w.mk_ff_measure_edge(EDGE_OP_CURVE_FAIRNESS, p, l),
    (raw) => JSON.parse(textDecoder.decode(raw)) as RustFfCurveFairness,
  );
}

// ---- 8. Surface Quality Gate ------------------------------------------------

function qualityOptionFlags(options: RustFfSurfaceQualityOptions): number {
  let flags = 0;
  if (options.position !== undefined) flags |= QUALITY_FLAG_HAS_POSITION;
  if (options.angle !== undefined) flags |= QUALITY_FLAG_HAS_ANGLE;
  if (options.curvature !== undefined) flags |= QUALITY_FLAG_HAS_CURVATURE;
  if (options.curvatureFloor !== undefined) flags |= QUALITY_FLAG_HAS_CURVATURE_FLOOR;
  if (options.rate !== undefined) flags |= QUALITY_FLAG_HAS_RATE;
  if (options.continuity !== undefined) flags |= QUALITY_FLAG_HAS_CONTINUITY;
  if (options.adjacency !== undefined) flags |= QUALITY_FLAG_HAS_ADJACENCY;
  if (options.reach !== undefined) flags |= QUALITY_FLAG_HAS_REACH;
  return flags;
}

function qualityExtraFlags(options: RustFfSurfaceQualityOptions): number {
  let flags = 0;
  if (options.samples !== undefined) flags |= QUALITY_FLAG_HAS_SAMPLES;
  if (options.maxNet !== undefined) flags |= QUALITY_FLAG_HAS_MAX_NET;
  if (options.isoparms !== undefined) flags |= QUALITY_FLAG_HAS_ISOPARMS;
  if (options.highlights !== undefined) flags |= QUALITY_FLAG_HAS_HIGHLIGHTS;
  if (options.classes?.primary !== undefined) flags |= QUALITY_FLAG_HAS_CLASS_PRIMARY;
  if (options.classes?.blend !== undefined) flags |= QUALITY_FLAG_HAS_CLASS_BLEND;
  if (options.classes?.trim !== undefined) flags |= QUALITY_FLAG_HAS_CLASS_TRIM;
  return flags;
}

function encodeQualityHeader(
  surfaceCount: number,
  curveCount: number,
  flags: number,
  contId: number,
  options: RustFfSurfaceQualityOptions,
): Uint8Array {
  const buf = new Uint8Array(88);
  const dv = new DataView(buf.buffer);
  dv.setUint32(0, surfaceCount >>> 0, true);
  dv.setUint32(4, curveCount >>> 0, true);
  dv.setUint32(8, flags >>> 0, true);
  dv.setUint32(12, contId >>> 0, true);
  dv.setUint32(16, (options.samples ?? 0) >>> 0, true);
  dv.setUint32(20, (options.isoparms ?? 0) >>> 0, true);
  dv.setUint32(24, (options.maxNet?.[0] ?? 0) >>> 0, true);
  dv.setUint32(28, (options.maxNet?.[1] ?? 0) >>> 0, true);
  dv.setFloat64(32, options.position ?? 0, true);
  dv.setFloat64(40, options.angle ?? 0, true);
  dv.setFloat64(48, options.curvature ?? 0, true);
  dv.setFloat64(56, options.curvatureFloor ?? 0, true);
  dv.setFloat64(64, options.rate ?? 0, true);
  dv.setFloat64(72, options.adjacency ?? 0, true);
  dv.setFloat64(80, options.reach ?? 0, true);
  return buf;
}

function validateQualityInts(
  options: RustFfSurfaceQualityOptions,
): KernelResult<RustFfDomainOutcome<RustFfSurfaceQualityReport>> | null {
  if (options.samples !== undefined && !isNonNegU32Int(options.samples)) {
    return invalidArgOutcome('samples is an integer from 2 to 256', { samples: options.samples });
  }
  if (options.isoparms !== undefined && !isNonNegU32Int(options.isoparms)) {
    return invalidArgOutcome('isoparms is an integer from 0 to 32', {
      isoparms: options.isoparms,
    });
  }
  if (
    options.maxNet !== undefined &&
    (!isNonNegU32Int(options.maxNet[0]) || !isNonNegU32Int(options.maxNet[1]))
  ) {
    return invalidArgOutcome('maxNet holds two integers of at least 2', {
      maxNet: options.maxNet,
    });
  }
  return null;
}

function encodeQualityClassParts(options: RustFfSurfaceQualityOptions): Uint8Array[] {
  const parts: Uint8Array[] = [];
  if (options.classes?.primary !== undefined) parts.push(encodeEdgeLimits(options.classes.primary));
  if (options.classes?.blend !== undefined) parts.push(encodeEdgeLimits(options.classes.blend));
  if (options.classes?.trim !== undefined) parts.push(encodeEdgeLimits(options.classes.trim));
  return parts;
}

function encodeQualityInputs(
  surfaces: readonly RustFfNamedSurface[],
  curves: readonly RustFfFeatureLine[],
): Uint8Array[] | null {
  const parts: Uint8Array[] = [];
  for (const s of surfaces) {
    const encoded = encodeNamedSurface(s);
    if (encoded === null) return null;
    parts.push(encoded);
  }
  for (const c of curves) {
    const encoded = encodeFeatureLine(c);
    if (encoded === null) return null;
    parts.push(encoded);
  }
  return parts;
}

/** Run the full NURBS surface-quality gate (density, edge continuity, fairness, highlights, coverage). */
export function rustFfCheckSurfaceQuality(
  input: RustFfSurfaceQualityInput,
  options: RustFfSurfaceQualityOptions = {},
): KernelResult<RustFfDomainOutcome<RustFfSurfaceQualityReport>> {
  const badInt = validateQualityInts(options);
  if (badInt !== null) return badInt;

  const contId = options.continuity !== undefined ? encodeContinuity(options.continuity) : 0;
  if (contId === null) {
    return invalidArgOutcome('continuity is G0, G1, G2 or G3', { continuity: options.continuity });
  }

  const surfaces = input.surfaces ?? [];
  const curves = input.curves ?? [];
  const flags = qualityOptionFlags(options) | qualityExtraFlags(options);
  const parts: Uint8Array[] = [
    encodeQualityHeader(surfaces.length, curves.length, flags, contId, options),
    encodeFairnessOptions(options.fairness),
    ...encodeQualityClassParts(options),
  ];

  if (options.highlights !== undefined) {
    const hl = encodeHighlightOptions(options.highlights);
    if (hl === null) return invalidArgOutcome('highlight field is reflection, isophote or section');
    parts.push(hl);
  }

  const body = encodeQualityInputs(surfaces, curves);
  if (body === null) return invalidArgOutcome('surface quality input has invalid enum field');
  parts.push(...body);

  return invokeBlob(
    concatPackets(parts),
    (w, p, l) => w.mk_ff_check_surface_quality(p, l),
    decodeQualityReport,
  );
}

// ---- 9. N-Sided Hole Fill ---------------------------------------------------

function encodeFillBoundaryPiece(piece: RustFfFillBoundary): Uint8Array | null {
  if ('curve' in piece) {
    const hdr = new Uint8Array(16);
    new DataView(hdr.buffer).setUint32(0, FILL_BOUNDARY_CURVE, true);
    return concatPackets([hdr, encodeNurbsCurvePacket(piece.curve)]);
  }
  const sideId = encodeSide(piece.side);
  if (sideId === null) return null;
  const hdr = new Uint8Array(32);
  const dv = new DataView(hdr.buffer);
  dv.setUint32(0, FILL_BOUNDARY_SURFACE, true);
  dv.setUint32(4, sideId >>> 0, true);
  dv.setUint32(8, piece.range !== undefined ? FILL_BOUNDARY_FLAG_HAS_RANGE : 0, true);
  dv.setUint32(12, 0, true);
  dv.setFloat64(16, piece.range?.[0] ?? 0, true);
  dv.setFloat64(24, piece.range?.[1] ?? 0, true);
  return concatPackets([hdr, encodeNurbsSurfacePacket(piece.surface)]);
}

function encodeFillSide(
  entry: RustFfFillBoundary | readonly RustFfFillBoundary[],
): Uint8Array | null {
  const pieces: readonly RustFfFillBoundary[] = Array.isArray(entry)
    ? entry
    : [entry as RustFfFillBoundary];
  const hdr = new Uint8Array(8);
  new DataView(hdr.buffer).setUint32(0, pieces.length >>> 0, true);
  const parts: Uint8Array[] = [hdr];
  for (const piece of pieces) {
    const encoded = encodeFillBoundaryPiece(piece);
    if (encoded === null) return null;
    parts.push(encoded);
  }
  return concatPackets(parts);
}

function decodeFillResidual(dv: DataView, off: number): RustFfFillResidual {
  return {
    edge: dv.getUint32(off, true) === 1 ? 'spoke' : 'side',
    index: dv.getUint32(off + 4, true),
    gap: dv.getFloat64(off + 8, true),
    angle: dv.getFloat64(off + 16, true),
    curvature: dv.getFloat64(off + 24, true),
    curvatureRatio: dv.getFloat64(off + 32, true),
    rate: dv.getFloat64(off + 40, true),
    rateRatio: dv.getFloat64(off + 48, true),
    samples: dv.getFloat64(off + 56, true),
  };
}

function decodeFillResult(raw: Uint8Array): RustFfFillResult {
  const dv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  const patchCount = dv.getUint32(0, true);
  const residualCount = dv.getUint32(4, true);
  const normalSpread = dv.getFloat64(8, true);
  let off = 16;

  const residual: RustFfFillResidual[] = new Array(residualCount);
  for (let i = 0; i < residualCount; i++) {
    residual[i] = decodeFillResidual(dv, off);
    off += 64;
  }
  const patches: RustNurbsSurface[] = new Array(patchCount);
  for (let i = 0; i < patchCount; i++) {
    const decoded = decodeNurbsSurfacePacket(raw, off);
    patches[i] = decoded.surface;
    off = decoded.nextOffset;
  }
  return { patches, residual, normalSpread };
}

function runFillOp(
  opId: number,
  options: RustFfFillOptions,
  spokes: boolean,
): KernelResult<RustFfDomainOutcome<RustFfFillResult>> {
  const contId = options.continuity !== undefined ? encodeContinuity(options.continuity) : 0;
  if (contId === null) {
    return invalidArgOutcome("continuity is 'G0', 'G1' or 'G2'", {
      continuity: options.continuity,
    });
  }
  let flags = spokes ? FILL_FLAG_SPOKES : 0;
  if (options.continuity !== undefined) flags |= FILL_FLAG_HAS_CONTINUITY;
  if (options.tolerance !== undefined) flags |= FILL_FLAG_HAS_TOLERANCE;

  const hdr = new Uint8Array(24);
  const dv = new DataView(hdr.buffer);
  dv.setUint32(0, options.boundaries.length >>> 0, true);
  dv.setUint32(4, flags >>> 0, true);
  dv.setUint32(8, contId >>> 0, true);
  dv.setUint32(12, 0, true);
  dv.setFloat64(16, options.tolerance ?? 0, true);

  const parts: Uint8Array[] = [hdr];
  for (const side of options.boundaries) {
    const encoded = encodeFillSide(side);
    if (encoded === null) return invalidArgOutcome('fill boundary side is u0, u1, v0 or v1');
    parts.push(encoded);
  }
  return invokeBlob(concatPackets(parts), (w, p, l) => w.mk_ff_fill(opId, p, l), decodeFillResult);
}

/** Fill an N-sided hole (`3..=8` sides) with coupled faired NURBS quads (spokes G1 active). */
export function rustFfFillN(
  options: RustFfFillOptions,
): KernelResult<RustFfDomainOutcome<RustFfFillResult>> {
  return runFillOp(FILL_OP_FILL_N, options, true);
}

/** Fill an N-sided hole with explicit control over spoke G1 continuity rows (`spokes`). */
export function rustFfFillQuads(
  options: RustFfFillOptions,
  spokes: boolean,
): KernelResult<RustFfDomainOutcome<RustFfFillResult>> {
  return runFillOp(FILL_OP_FILL_QUADS, options, spokes);
}
