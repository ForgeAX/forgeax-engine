import {
  ensureModelingKernelWasm,
  getModelingKernelWasm,
  type ModelingKernelWasmExports,
} from '@forgeax/modeling-kernel-wasm';
import {
  encodeFxbr,
  type RustBrepCurve,
  type RustBrepDomainOutcome,
  type RustBrepErrorPayload,
  type RustBrepFrame,
  type RustBrepP2,
  type RustBrepP3,
  type RustBrepPCurve,
  type RustBrepShape,
  type RustBrepSurface,
  rustBrepAttachHandle,
  rustBrepGetCachedHandle,
} from './brep';
import type { RustNurbsCurve, RustNurbsSurface } from './nurbs';
import { err, KernelError, type KernelResult, ok, readKernelError } from './result';

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

// ---- Wire Constants (matched with packages/modeling-kernel-wasm/src/brep_query.rs) ----

const CLEARANCE_FLAG_TOL = 1 << 0;
const CLEARANCE_FLAG_MAX_ERROR = 1 << 1;
const CLEARANCE_FLAG_STOP_BELOW = 1 << 2;
const CLEARANCE_FLAG_BUDGET = 1 << 3;
const CLEARANCE_FLAG_SAMPLE_DEPTH = 1 << 4;

const SECTION_FLAG_RESOLUTION = 1 << 0;
const SECTION_FLAG_FLAT_TOL = 1 << 1;

const SIL_FLAG_RESOLUTION = 1 << 0;
const SIL_FLAG_EDGE_SAMPLES = 1 << 1;

const CONTOUR_FIELD_PLANE = 0;
const CONTOUR_FIELD_ORTHO_FACING = 1;
const CONTOUR_FIELD_PERSP_FACING = 2;
const CONTOUR_FIELD_LINEAR_UV = 3;
const CONTOUR_FIELD_SPHERE = 4;

const STITCH_OP_STITCH = 0;
const STITCH_OP_JOIN_BRANCHES = 1;

const SSI_FLAG_TOL = 1 << 0;
const SSI_FLAG_MIN_ANGLE = 1 << 1;
const SSI_FLAG_SEED_RESOLUTION = 1 << 2;
const SSI_FLAG_SAG = 1 << 3;
const SSI_FLAG_MAX_STEPS = 1 << 4;

const INTERSECT_FLAG_WINDOW = 1 << 0;
const INTERSECT_FLAG_IDS = 1 << 1;

const CUT_BRANCH_FLAG_SAMPLES = 1 << 0;

// ---- Query, SSI, Surface Intersection & Trim Domain Types -------------------

export type RustBrepFoot =
  | {
      readonly kind: 'face';
      readonly id: number;
      readonly u: number;
      readonly v: number;
      readonly point: RustBrepP3;
    }
  | {
      readonly kind: 'edge';
      readonly id: number;
      readonly t: number;
      readonly point: RustBrepP3;
    }
  | { readonly kind: 'vertex'; readonly id: number; readonly point: RustBrepP3 };

export interface RustBrepSearchOptions {
  readonly tol?: number;
  readonly maxError?: number;
  readonly stopBelow?: number;
  readonly budget?: number;
}

export interface RustBrepClosest {
  readonly distance: number;
  readonly errorBound: number;
  readonly point: RustBrepP3;
  readonly foot: RustBrepFoot;
  readonly work: number;
}

export interface RustBrepSignedDistance {
  readonly value: number;
  readonly errorBound: number;
  readonly point: RustBrepP3;
  readonly foot: RustBrepFoot;
}

export type RustBrepContact =
  | { readonly kind: 'separate' }
  | { readonly kind: 'contact'; readonly gap: number }
  | { readonly kind: 'containment'; readonly inner: 'a' | 'b'; readonly clearance: number };

export interface RustBrepShapeDistance {
  readonly distance: number;
  readonly errorBound: number;
  readonly contact: RustBrepContact;
  readonly pointA: RustBrepP3;
  readonly pointB: RustBrepP3;
  readonly footA: RustBrepFoot;
  readonly footB: RustBrepFoot;
}

export type RustBrepClearanceKind = 'clear' | 'touching' | 'interfering' | 'contained';

export interface RustBrepClearanceOptions extends RustBrepSearchOptions {
  readonly sampleDepth?: number;
}

export interface RustBrepClearance {
  readonly kind: RustBrepClearanceKind;
  readonly gap: number;
  readonly errorBound: number;
  readonly pointA: RustBrepP3;
  readonly pointB: RustBrepP3;
  readonly footA: RustBrepFoot;
  readonly footB: RustBrepFoot;
  readonly depth: number;
  readonly deepest: { readonly point: RustBrepP3; readonly of: 'a' | 'b' } | undefined;
  readonly samples: number;
}

export interface RustBrepPlane {
  readonly origin: RustBrepP3;
  readonly normal: RustBrepP3;
}

export interface RustBrepSectionOptions {
  readonly resolution?: number;
  readonly flatTol?: number;
}

export interface RustBrepJoinedCurve {
  readonly points: readonly RustBrepP3[];
  readonly closed: boolean;
  readonly faces: readonly number[];
}

export interface RustBrepPlaneSection {
  readonly plane: RustBrepPlane;
  readonly curves: readonly RustBrepJoinedCurve[];
  readonly coplanarFaces: readonly number[];
  readonly residual: number;
  readonly chordResidual: number;
}

export type RustBrepCamera =
  | { readonly kind: 'orthographic'; readonly direction: RustBrepP3 }
  | { readonly kind: 'perspective'; readonly eye: RustBrepP3 };

export interface RustBrepSilhouetteOptions {
  readonly resolution?: number;
  readonly edgeSamples?: number;
}

export interface RustBrepSilhouette {
  readonly contours: readonly RustBrepJoinedCurve[];
  readonly edges: readonly (readonly RustBrepP3[])[];
  readonly residual: number;
}

export interface RustBrepFaceCurve {
  readonly face: number;
  readonly uv: readonly RustBrepP2[];
  readonly points: readonly RustBrepP3[];
  readonly closed: boolean;
}

export interface RustBrepFaceContours {
  readonly curves: readonly RustBrepFaceCurve[];
  readonly flat: boolean;
  readonly residual: number;
  readonly chordResidual: number;
}

export type RustBrepContourField =
  | { readonly kind: 'plane'; readonly origin: RustBrepP3; readonly normal: RustBrepP3 }
  | { readonly kind: 'ortho-facing'; readonly direction: RustBrepP3 }
  | { readonly kind: 'perspective-facing'; readonly eye: RustBrepP3 }
  | { readonly kind: 'linear-uv'; readonly a: number; readonly b: number; readonly c: number }
  | { readonly kind: 'sphere'; readonly center: RustBrepP3; readonly radius: number };

export type RustBrepChainEndReason = 'gap-over-tol' | 'junction' | 'boundary' | 'open';

export interface RustBrepChainEnd {
  readonly point: RustBrepP3;
  readonly gap: number | null;
  readonly reason: RustBrepChainEndReason;
}

export interface RustBrepJoinBranch {
  readonly closed: boolean;
  readonly ends: readonly [RustBrepP3, RustBrepP3];
  readonly stops?: readonly [string, string];
}

export interface RustBrepJoinedChain {
  readonly branches: readonly number[];
  readonly closed: boolean;
  readonly ends: readonly RustBrepChainEnd[];
}

export type RustBrepParamBox = readonly [readonly [number, number], readonly [number, number]];

export interface RustBrepSsiFace {
  readonly surface: RustBrepSurface;
  readonly bounds?: RustBrepParamBox;
}

export interface RustBrepSsiOptions {
  readonly tol?: number;
  readonly minAngle?: number;
  readonly seedResolution?: number;
  readonly sag?: number;
  readonly maxSteps?: number;
}

export type RustBrepSsiEnd = 'closed' | 'boundary' | 'near-tangent' | 'singular' | 'step-limit';

export type RustBrepSsiReason =
  | 'ssi-near-tangent'
  | 'ssi-tangent-contact'
  | 'ssi-singular'
  | 'ssi-step-limit'
  | 'ssi-fit-tolerance'
  | 'ssi-pair-unsupported'
  | 'ssi-seed-budget';

export interface RustBrepSsiBranch {
  readonly closed: boolean;
  readonly points: readonly RustBrepP3[];
  readonly uvA: readonly RustBrepP2[];
  readonly uvB: readonly RustBrepP2[];
  readonly curve: RustNurbsCurve;
  readonly onA: RustNurbsCurve;
  readonly onB: RustNurbsCurve;
  readonly bound: number;
  readonly ends: readonly [RustBrepSsiEnd, RustBrepSsiEnd];
}

export interface RustBrepSsiIssue {
  readonly code: 'model-partial';
  readonly reason: RustBrepSsiReason;
  readonly point?: RustBrepP3;
  readonly branch?: number;
}

export interface RustBrepSsiStats {
  readonly leaves: number;
  readonly seeds: number;
  readonly steps: number;
}

export interface RustBrepSsiResult {
  readonly status: 'ok' | 'partial';
  readonly branches: readonly RustBrepSsiBranch[];
  readonly issues: readonly RustBrepSsiIssue[];
  readonly stats: RustBrepSsiStats;
}

export interface RustBrepIntersectionWindow {
  readonly c: RustBrepP3;
  readonly r: number;
}

export interface RustBrepIntersectOptions {
  readonly window?: RustBrepIntersectionWindow;
  readonly ids?: readonly [number, number];
}

export interface RustBrepLiftedPCurve {
  readonly kind: 'lifted';
  readonly t0: number;
  readonly span: number;
  readonly uPeriod: number;
  readonly vPeriod: number;
  readonly us: readonly number[];
  readonly vs: readonly number[];
}

export type RustBrepBranchPCurve = RustBrepPCurve | RustBrepLiftedPCurve;

export type RustBrepIntersectionReceipt = 'closed-form' | { readonly bound: number };

export interface RustBrepIntersectionBranch {
  readonly curve: RustBrepCurve;
  readonly t0: number;
  readonly t1: number;
  readonly closed: boolean;
  readonly onA: RustBrepBranchPCurve;
  readonly onB: RustBrepBranchPCurve;
  readonly receipt: RustBrepIntersectionReceipt;
}

export type RustBrepIntersectionPartialCode =
  | 'brep-ssi-tangent'
  | 'brep-ssi-coincident'
  | 'brep-ssi-unsupported';

export interface RustBrepIntersectionPartial {
  readonly code: RustBrepIntersectionPartialCode;
  readonly surfaces: readonly [number, number];
  readonly gap: number | null;
  readonly contact?: RustBrepP3;
  readonly reason?: RustBrepSsiReason;
}

export interface RustBrepSurfaceIntersection {
  readonly branches: readonly RustBrepIntersectionBranch[];
  readonly partials: readonly RustBrepIntersectionPartial[];
}

export type RustBrepTrimClass = 'in' | 'out' | 'on';

export interface RustBrepClassifyFaceOptions {
  readonly band?: number;
  readonly uv?: RustBrepP2;
}

export type RustBrepSpanCutKind = 'u-seam' | 'v-seam' | 'pole' | 'apex';

export interface RustBrepSpanCut {
  readonly t: number;
  readonly on: 'a' | 'b';
  readonly kind: RustBrepSpanCutKind;
  readonly p: RustBrepP3;
}

export interface RustBrepBranchSpan {
  readonly t0: number;
  readonly t1: number;
  readonly shiftA: RustBrepP2;
  readonly shiftB: RustBrepP2;
}

export interface RustBrepBranchSpans {
  readonly cuts: readonly RustBrepSpanCut[];
  readonly spans: readonly RustBrepBranchSpan[];
}

// ---- Low-Level WASM Staging & Binary Helpers --------------------------------

function align8(n: number): number {
  return ((n + 7) & ~7) >>> 0;
}

function requireBrepQueryWasm(): KernelResult<ModelingKernelWasmExports> {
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

function readLastBlobDomainError(wasm: ModelingKernelWasmExports): RustBrepErrorPayload {
  return JSON.parse(textDecoder.decode(readLastBlobBytes(wasm))) as RustBrepErrorPayload;
}

function readU64Le(bytes: Uint8Array): bigint {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getBigUint64(0, true);
}

function ensureShapeHandle(
  wasm: ModelingKernelWasmExports,
  shape: RustBrepShape,
): KernelResult<bigint> {
  const cached = rustBrepGetCachedHandle(shape);
  if (cached !== undefined) return ok(cached);
  const fxbr = encodeFxbr(shape);
  const ptr = stageBytes(wasm, fxbr);
  const status = wasm.mk_brep_import_fxbr_unchecked(ptr, fxbr.byteLength);
  if (status < 0) return err(readKernelError(wasm));
  const handle = readU64Le(readLastBlobBytes(wasm));
  rustBrepAttachHandle(shape, handle);
  return ok(handle);
}

function finishDomain<T>(
  wasm: ModelingKernelWasmExports,
  status: number,
  decode: (blob: Uint8Array) => T,
): KernelResult<RustBrepDomainOutcome<T>> {
  if (status < 0) return err(readKernelError(wasm));
  if (status === 1) return ok({ ok: false, error: readLastBlobDomainError(wasm) });
  return ok({ ok: true, value: decode(readLastBlobBytes(wasm)) });
}

function runWithShape<T>(
  shape: RustBrepShape,
  invoke: (wasm: ModelingKernelWasmExports, handle: bigint) => number,
  decode: (blob: Uint8Array) => T,
): KernelResult<RustBrepDomainOutcome<T>> {
  const loaded = requireBrepQueryWasm();
  if (!loaded.ok) return loaded;
  const wasm = loaded.value;
  const h = ensureShapeHandle(wasm, shape);
  if (!h.ok) return h;
  return finishDomain(wasm, invoke(wasm, h.value), decode);
}

function runWithShapes2<T>(
  a: RustBrepShape,
  b: RustBrepShape,
  invoke: (wasm: ModelingKernelWasmExports, ha: bigint, hb: bigint) => number,
  decode: (blob: Uint8Array) => T,
): KernelResult<RustBrepDomainOutcome<T>> {
  const loaded = requireBrepQueryWasm();
  if (!loaded.ok) return loaded;
  const wasm = loaded.value;
  const ha = ensureShapeHandle(wasm, a);
  if (!ha.ok) return ha;
  const hb = ensureShapeHandle(wasm, b);
  if (!hb.ok) return hb;
  return finishDomain(wasm, invoke(wasm, ha.value, hb.value), decode);
}

function runStateless<T>(
  invoke: (wasm: ModelingKernelWasmExports) => number,
  decode: (blob: Uint8Array) => T,
): KernelResult<RustBrepDomainOutcome<T>> {
  const loaded = requireBrepQueryWasm();
  if (!loaded.ok) return loaded;
  const wasm = loaded.value;
  return finishDomain(wasm, invoke(wasm), decode);
}

class QueryWriter {
  private buf: Uint8Array;
  private dv: DataView;
  private pos = 0;

  constructor(initialCapacity = 256) {
    this.buf = new Uint8Array(initialCapacity);
    this.dv = new DataView(this.buf.buffer);
  }

  private ensure(extra: number): void {
    const needed = this.pos + extra;
    if (needed <= this.buf.byteLength) return;
    let next = this.buf.byteLength;
    while (next < needed) next *= 2;
    const grown = new Uint8Array(next);
    grown.set(this.buf.subarray(0, this.pos));
    this.buf = grown;
    this.dv = new DataView(this.buf.buffer);
  }

  u8(v: number): void {
    this.ensure(1);
    this.buf[this.pos] = v & 0xff;
    this.pos += 1;
  }

  i8(v: number): void {
    this.ensure(1);
    this.dv.setInt8(this.pos, v);
    this.pos += 1;
  }

  u16(v: number): void {
    this.ensure(2);
    this.dv.setUint16(this.pos, v >>> 0, true);
    this.pos += 2;
  }

  u32(v: number): void {
    this.ensure(4);
    this.dv.setUint32(this.pos, v >>> 0, true);
    this.pos += 4;
  }

  f64(v: number): void {
    this.ensure(8);
    this.dv.setFloat64(this.pos, v, true);
    this.pos += 8;
  }

  p2(p: RustBrepP2): void {
    this.f64(p[0]);
    this.f64(p[1]);
  }

  p3(p: RustBrepP3): void {
    this.f64(p[0]);
    this.f64(p[1]);
    this.f64(p[2]);
  }

  frame(f: RustBrepFrame): void {
    this.p3(f.o);
    this.p3(f.x);
    this.p3(f.y);
    this.p3(f.z);
  }

  bytes(data: Uint8Array): void {
    this.ensure(data.byteLength);
    this.buf.set(data, this.pos);
    this.pos += data.byteLength;
  }

  pad8(): void {
    const rem = this.pos & 7;
    if (rem === 0) return;
    const pad = 8 - rem;
    this.ensure(pad);
    this.buf.fill(0, this.pos, this.pos + pad);
    this.pos += pad;
  }

  finish(): Uint8Array {
    return this.buf.slice(0, this.pos);
  }
}

class QueryReader {
  private readonly dv: DataView;
  private pos = 0;

  constructor(bytes: Uint8Array) {
    this.dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }

  u8(): number {
    const v = this.dv.getUint8(this.pos);
    this.pos += 1;
    return v;
  }

  i8(): number {
    const v = this.dv.getInt8(this.pos);
    this.pos += 1;
    return v;
  }

  u32(): number {
    const v = this.dv.getUint32(this.pos, true);
    this.pos += 4;
    return v;
  }

  i32(): number {
    const v = this.dv.getInt32(this.pos, true);
    this.pos += 4;
    return v;
  }

  f64(): number {
    const v = this.dv.getFloat64(this.pos, true);
    this.pos += 8;
    return v;
  }

  p2(): RustBrepP2 {
    return [this.f64(), this.f64()];
  }

  p3(): [number, number, number] {
    return [this.f64(), this.f64(), this.f64()];
  }

  frame(): RustBrepFrame {
    return { o: this.p3(), x: this.p3(), y: this.p3(), z: this.p3() };
  }

  skip(n: number): void {
    this.pos += n;
  }

  skipPad8(): void {
    const rem = this.pos & 7;
    if (rem !== 0) this.pos += 8 - rem;
  }

  p2Array(count: number): RustBrepP2[] {
    const out: RustBrepP2[] = new Array(count);
    for (let i = 0; i < count; i++) out[i] = this.p2();
    return out;
  }

  p3Array(count: number): [number, number, number][] {
    const out: [number, number, number][] = new Array(count);
    for (let i = 0; i < count; i++) out[i] = this.p3();
    return out;
  }

  u32Array(count: number): number[] {
    const out: number[] = new Array(count);
    for (let i = 0; i < count; i++) out[i] = this.u32();
    return out;
  }

  f64Array(count: number): number[] {
    const out: number[] = new Array(count);
    for (let i = 0; i < count; i++) out[i] = this.f64();
    return out;
  }
}

// ---- Shared Geometry Record Codecs (FXBR-compatible) ------------------------

function writeNurbsCurvePayload(w: QueryWriter, nc: RustNurbsCurve): void {
  for (let i = 0; i < nc.points.length; i++) w.p3(nc.points[i] as RustBrepP3);
  if (nc.weights !== undefined) {
    for (let i = 0; i < nc.weights.length; i++) w.f64(nc.weights[i] as number);
  }
  for (let i = 0; i < nc.knots.length; i++) w.f64(nc.knots[i] as number);
}

function readNurbsCurvePayload(
  r: QueryReader,
  degree: number,
  hasWeights: boolean,
  pointCount: number,
  knotCount: number,
): RustNurbsCurve {
  const points = r.p3Array(pointCount);
  const weights = hasWeights ? r.f64Array(pointCount) : undefined;
  const knots = r.f64Array(knotCount);
  return weights !== undefined ? { degree, points, weights, knots } : { degree, points, knots };
}

function readNurbsCurveStandalone(r: QueryReader): RustNurbsCurve {
  const degree = r.u32();
  const hasWeights = r.u32() !== 0;
  const nPts = r.u32();
  const nKnots = r.u32();
  return readNurbsCurvePayload(r, degree, hasWeights, nPts, nKnots);
}

function writeCurveRecord(w: QueryWriter, curve: RustBrepCurve): void {
  switch (curve.kind) {
    case 'line':
      w.u32(0);
      w.u32(0);
      w.p3(curve.o);
      w.p3(curve.d);
      return;
    case 'circle':
      w.u32(1);
      w.u32(0);
      w.frame(curve.frame);
      w.f64(curve.radius);
      return;
    case 'ellipse':
      w.u32(2);
      w.u32(0);
      w.frame(curve.frame);
      w.f64(curve.a);
      w.f64(curve.b);
      return;
    case 'nurbs': {
      const nc = curve.curve;
      w.u8(3);
      w.u8(nc.weights !== undefined ? 1 : 0);
      w.u16(0);
      w.u32(nc.degree);
      w.u32(nc.points.length);
      w.u32(nc.knots.length);
      writeNurbsCurvePayload(w, nc);
    }
  }
}

function readCurveRecord(r: QueryReader): RustBrepCurve {
  const tag = r.u8();
  const flags = r.u8();
  r.skip(2);
  const aux = r.u32();
  switch (tag) {
    case 0:
      return { kind: 'line', o: r.p3(), d: r.p3() };
    case 1:
      return { kind: 'circle', frame: r.frame(), radius: r.f64() };
    case 2:
      return { kind: 'ellipse', frame: r.frame(), a: r.f64(), b: r.f64() };
    case 3: {
      const nPts = r.u32();
      const nKnots = r.u32();
      return { kind: 'nurbs', curve: readNurbsCurvePayload(r, aux, flags === 1, nPts, nKnots) };
    }
    default:
      throw new Error(`brep-query: unknown curve tag ${tag}`);
  }
}

function writeNurbsSurfaceGrid(w: QueryWriter, ns: RustNurbsSurface): void {
  const nu = ns.points.length;
  const nv = ns.points[0]?.length ?? 0;
  for (let i = 0; i < nu; i++) {
    const row = ns.points[i] as readonly RustBrepP3[];
    for (let j = 0; j < nv; j++) w.p3(row[j] as RustBrepP3);
  }
  if (ns.weights !== undefined) {
    for (let i = 0; i < nu; i++) {
      const row = ns.weights[i] as readonly number[];
      for (let j = 0; j < nv; j++) w.f64(row[j] as number);
    }
  }
}

function writeNurbsSurfaceBody(w: QueryWriter, ns: RustNurbsSurface): void {
  const nu = ns.points.length;
  const nv = ns.points[0]?.length ?? 0;
  w.u8(5);
  w.u8(ns.weights !== undefined ? 1 : 0);
  w.u16(0);
  w.u32(ns.degreeU);
  w.u32(ns.degreeV);
  w.u32(nu);
  w.u32(nv);
  w.u32(ns.knotsU.length);
  w.u32(ns.knotsV.length);
  w.u32(0);
  writeNurbsSurfaceGrid(w, ns);
  for (let i = 0; i < ns.knotsU.length; i++) w.f64(ns.knotsU[i] as number);
  for (let i = 0; i < ns.knotsV.length; i++) w.f64(ns.knotsV[i] as number);
}

function writeSurfaceRecord(w: QueryWriter, surface: RustBrepSurface): void {
  switch (surface.kind) {
    case 'plane':
      w.u32(0);
      w.u32(0);
      w.frame(surface.frame);
      return;
    case 'cylinder':
      w.u32(1);
      w.u32(0);
      w.frame(surface.frame);
      w.f64(surface.radius);
      return;
    case 'sphere':
      w.u32(2);
      w.u32(0);
      w.frame(surface.frame);
      w.f64(surface.radius);
      return;
    case 'cone':
      w.u32(3);
      w.u32(0);
      w.frame(surface.frame);
      w.f64(surface.radius);
      w.f64(surface.halfAngle);
      return;
    case 'torus':
      w.u32(4);
      w.u32(0);
      w.frame(surface.frame);
      w.f64(surface.major);
      w.f64(surface.minor);
      return;
    case 'nurbs':
      writeNurbsSurfaceBody(w, surface.surface);
  }
}

function writePCurveStandalone(w: QueryWriter, pc: RustBrepPCurve): void {
  if (pc.kind === 'line') {
    w.u32(0);
    w.u32(0);
    w.p2(pc.o);
    w.p2(pc.d);
  } else if (pc.kind === 'circle') {
    w.u8(1);
    w.u8(0);
    w.i8(pc.dir);
    w.u8(0);
    w.u32(0);
    w.p2(pc.c);
    w.f64(pc.r);
    w.f64(pc.phase);
  } else {
    const nc = pc.curve;
    w.u8(2);
    w.u8(nc.weights !== undefined ? 1 : 0);
    w.u16(0);
    w.u32(0);
    w.u32(nc.degree);
    w.u32(nc.points.length);
    w.u32(nc.knots.length);
    w.u32(0);
    writeNurbsCurvePayload(w, nc);
  }
}

function readPCurveStandalone(r: QueryReader): RustBrepPCurve {
  const tag = r.u8();
  const flags = r.u8();
  const dir = r.i8();
  r.skip(5);
  switch (tag) {
    case 0:
      return { kind: 'line', o: r.p2(), d: r.p2() };
    case 1:
      return {
        kind: 'circle',
        c: r.p2(),
        r: r.f64(),
        phase: r.f64(),
        dir: (dir < 0 ? -1 : 1) as 1 | -1,
      };
    case 2: {
      const degree = r.u32();
      const nPts = r.u32();
      const nKnots = r.u32();
      r.skip(4);
      return { kind: 'nurbs', curve: readNurbsCurvePayload(r, degree, flags === 1, nPts, nKnots) };
    }
    default:
      throw new Error(`brep-query: unknown pcurve tag ${tag}`);
  }
}

function writeBranchPCurve(w: QueryWriter, bp: RustBrepBranchPCurve): void {
  if (bp.kind !== 'lifted') {
    w.u32(0);
    w.u32(0);
    writePCurveStandalone(w, bp);
    return;
  }
  const n = Math.min(bp.us.length, bp.vs.length);
  w.u32(1);
  w.u32(0);
  w.f64(bp.t0);
  w.f64(bp.span);
  w.f64(bp.uPeriod);
  w.f64(bp.vPeriod);
  w.u32(n);
  w.u32(0);
  for (let i = 0; i < n; i++) w.f64(bp.us[i] as number);
  for (let i = 0; i < n; i++) w.f64(bp.vs[i] as number);
}

function readBranchPCurve(r: QueryReader): RustBrepBranchPCurve {
  const kind = r.u32();
  r.skip(4);
  if (kind === 0) return readPCurveStandalone(r);
  const t0 = r.f64();
  const span = r.f64();
  const uPeriod = r.f64();
  const vPeriod = r.f64();
  const n = r.u32();
  r.skip(4);
  const us = r.f64Array(n);
  const vs = r.f64Array(n);
  return { kind: 'lifted', t0, span, uPeriod, vPeriod, us, vs };
}

// ---- Query Result Decoders --------------------------------------------------

function readFoot(r: QueryReader): RustBrepFoot {
  const kind = r.u32();
  const id = r.i32();
  const a = r.f64();
  const b = r.f64();
  const point = r.p3();
  if (kind === 0) return { kind: 'face', id, u: a, v: b, point };
  if (kind === 1) return { kind: 'edge', id, t: a, point };
  return { kind: 'vertex', id, point };
}

function decodeClosest(blob: Uint8Array): RustBrepClosest {
  const r = new QueryReader(blob);
  const distance = r.f64();
  const errorBound = r.f64();
  const point = r.p3();
  const work = r.u32();
  r.skip(4);
  return { distance, errorBound, point, foot: readFoot(r), work };
}

function decodeSignedDistance(blob: Uint8Array): RustBrepSignedDistance {
  const r = new QueryReader(blob);
  const value = r.f64();
  const errorBound = r.f64();
  const point = r.p3();
  return { value, errorBound, point, foot: readFoot(r) };
}

function decodeContact(kind: number, innerId: number, val: number): RustBrepContact {
  if (kind === 1) return { kind: 'contact', gap: val };
  if (kind === 2) {
    return { kind: 'containment', inner: innerId === 0 ? 'a' : 'b', clearance: val };
  }
  return { kind: 'separate' };
}

function decodeShapeDistance(blob: Uint8Array): RustBrepShapeDistance {
  const r = new QueryReader(blob);
  const distance = r.f64();
  const errorBound = r.f64();
  const contactKind = r.u32();
  const innerId = r.u32();
  const contactVal = r.f64();
  const pointA = r.p3();
  const pointB = r.p3();
  const footA = readFoot(r);
  const footB = readFoot(r);
  return {
    distance,
    errorBound,
    contact: decodeContact(contactKind, innerId, contactVal),
    pointA,
    pointB,
    footA,
    footB,
  };
}

const CLEARANCE_KINDS: readonly RustBrepClearanceKind[] = [
  'clear',
  'touching',
  'interfering',
  'contained',
];

function decodeClearance(blob: Uint8Array): RustBrepClearance {
  const r = new QueryReader(blob);
  const kind = CLEARANCE_KINDS[r.u32()] ?? 'clear';
  const samples = r.u32();
  const hasDeepest = r.u32() !== 0;
  const deepestOf: 'a' | 'b' = r.u32() === 0 ? 'a' : 'b';
  const gap = r.f64();
  const errorBound = r.f64();
  const depth = r.f64();
  const deepestPoint = r.p3();
  const pointA = r.p3();
  const pointB = r.p3();
  const footA = readFoot(r);
  const footB = readFoot(r);
  return {
    kind,
    gap,
    errorBound,
    pointA,
    pointB,
    footA,
    footB,
    depth,
    deepest: hasDeepest ? { point: deepestPoint, of: deepestOf } : undefined,
    samples,
  };
}

function readJoinedCurve(r: QueryReader): RustBrepJoinedCurve {
  const closed = r.u32() !== 0;
  const nPts = r.u32();
  const nFaces = r.u32();
  r.skip(4);
  const points = r.p3Array(nPts);
  const faces = r.u32Array(nFaces);
  r.skipPad8();
  return { points, closed, faces };
}

function readFaceCurve(r: QueryReader): RustBrepFaceCurve {
  const face = r.u32();
  const closed = r.u32() !== 0;
  const nUv = r.u32();
  const nPts = r.u32();
  const uv = r.p2Array(nUv);
  const points = r.p3Array(nPts);
  return { face, uv, points, closed };
}

function writeFaceCurve(w: QueryWriter, c: RustBrepFaceCurve): void {
  w.u32(c.face);
  w.u32(c.closed ? 1 : 0);
  w.u32(c.uv.length);
  w.u32(c.points.length);
  for (let i = 0; i < c.uv.length; i++) w.p2(c.uv[i] as RustBrepP2);
  for (let i = 0; i < c.points.length; i++) w.p3(c.points[i] as RustBrepP3);
}

function decodePlaneSection(blob: Uint8Array): RustBrepPlaneSection {
  const r = new QueryReader(blob);
  const origin = r.p3();
  const normal = r.p3();
  const residual = r.f64();
  const chordResidual = r.f64();
  const nCurves = r.u32();
  const nCoplanar = r.u32();
  const coplanarFaces = r.u32Array(nCoplanar);
  r.skipPad8();
  const curves: RustBrepJoinedCurve[] = new Array(nCurves);
  for (let i = 0; i < nCurves; i++) curves[i] = readJoinedCurve(r);
  return { plane: { origin, normal }, curves, coplanarFaces, residual, chordResidual };
}

function decodeSilhouette(blob: Uint8Array): RustBrepSilhouette {
  const r = new QueryReader(blob);
  const residual = r.f64();
  const nContours = r.u32();
  const nEdges = r.u32();
  const contours: RustBrepJoinedCurve[] = new Array(nContours);
  for (let i = 0; i < nContours; i++) contours[i] = readJoinedCurve(r);
  const edges: RustBrepP3[][] = new Array(nEdges);
  for (let i = 0; i < nEdges; i++) {
    const nPts = r.u32();
    r.skip(4);
    edges[i] = r.p3Array(nPts);
  }
  return { contours, edges, residual };
}

function decodeFaceContours(blob: Uint8Array): RustBrepFaceContours {
  const r = new QueryReader(blob);
  const flat = r.u32() !== 0;
  const nCurves = r.u32();
  const residual = r.f64();
  const chordResidual = r.f64();
  const curves: RustBrepFaceCurve[] = new Array(nCurves);
  for (let i = 0; i < nCurves; i++) curves[i] = readFaceCurve(r);
  return { curves, flat, residual, chordResidual };
}

function decodeJoinedCurves(blob: Uint8Array): RustBrepJoinedCurve[] {
  const r = new QueryReader(blob);
  const n = r.u32();
  r.skip(4);
  const out: RustBrepJoinedCurve[] = new Array(n);
  for (let i = 0; i < n; i++) out[i] = readJoinedCurve(r);
  return out;
}

const CHAIN_END_REASONS: readonly RustBrepChainEndReason[] = [
  'gap-over-tol',
  'junction',
  'boundary',
  'open',
];

function readChainEnd(r: QueryReader): RustBrepChainEnd {
  const reason = CHAIN_END_REASONS[r.u32()] ?? 'open';
  const hasGap = r.u32() !== 0;
  const gapVal = r.f64();
  const point = r.p3();
  return { point, gap: hasGap ? gapVal : null, reason };
}

function decodeJoinedChains(blob: Uint8Array): RustBrepJoinedChain[] {
  const r = new QueryReader(blob);
  const n = r.u32();
  r.skip(4);
  const out: RustBrepJoinedChain[] = new Array(n);
  for (let i = 0; i < n; i++) {
    const closed = r.u32() !== 0;
    const nBranches = r.u32();
    const nEnds = r.u32();
    r.skip(4);
    const branches = r.u32Array(nBranches);
    r.skipPad8();
    const ends: RustBrepChainEnd[] = new Array(nEnds);
    for (let j = 0; j < nEnds; j++) ends[j] = readChainEnd(r);
    out[i] = { branches, closed, ends };
  }
  return out;
}

// ---- SSI, Surface Intersection & Trim Span Decoders -------------------------

const SSI_ENDS: readonly RustBrepSsiEnd[] = [
  'closed',
  'boundary',
  'near-tangent',
  'singular',
  'step-limit',
];

const SSI_REASONS: readonly RustBrepSsiReason[] = [
  'ssi-near-tangent',
  'ssi-tangent-contact',
  'ssi-singular',
  'ssi-step-limit',
  'ssi-fit-tolerance',
  'ssi-pair-unsupported',
  'ssi-seed-budget',
];

const PARTIAL_CODES: readonly RustBrepIntersectionPartialCode[] = [
  'brep-ssi-tangent',
  'brep-ssi-coincident',
  'brep-ssi-unsupported',
];

const SPAN_CUT_KINDS: readonly RustBrepSpanCutKind[] = ['u-seam', 'v-seam', 'pole', 'apex'];

const TRIM_CLASSES: readonly RustBrepTrimClass[] = ['in', 'out', 'on'];

function readSsiBranch(r: QueryReader): RustBrepSsiBranch {
  const closed = r.u32() !== 0;
  const end0 = SSI_ENDS[r.u32()] ?? 'boundary';
  const end1 = SSI_ENDS[r.u32()] ?? 'boundary';
  const nPts = r.u32();
  const bound = r.f64();
  const points = r.p3Array(nPts);
  const uvA = r.p2Array(nPts);
  const uvB = r.p2Array(nPts);
  const curve = readNurbsCurveStandalone(r);
  const onA = readNurbsCurveStandalone(r);
  const onB = readNurbsCurveStandalone(r);
  return { closed, points, uvA, uvB, curve, onA, onB, bound, ends: [end0, end1] };
}

function readSsiIssue(r: QueryReader): RustBrepSsiIssue {
  const reason = SSI_REASONS[r.u32()] ?? 'ssi-pair-unsupported';
  const hasPoint = r.u32() !== 0;
  const hasBranch = r.u32() !== 0;
  const branchVal = r.u32();
  const pointVal = r.p3();
  return {
    code: 'model-partial',
    reason,
    ...(hasPoint ? { point: pointVal } : {}),
    ...(hasBranch ? { branch: branchVal } : {}),
  };
}

function decodeSsiResult(blob: Uint8Array): RustBrepSsiResult {
  const r = new QueryReader(blob);
  const status: 'ok' | 'partial' = r.u32() === 0 ? 'ok' : 'partial';
  const nBranches = r.u32();
  const nIssues = r.u32();
  const leaves = r.u32();
  const seeds = r.u32();
  const steps = r.u32();
  const branches: RustBrepSsiBranch[] = new Array(nBranches);
  for (let i = 0; i < nBranches; i++) branches[i] = readSsiBranch(r);
  const issues: RustBrepSsiIssue[] = new Array(nIssues);
  for (let i = 0; i < nIssues; i++) issues[i] = readSsiIssue(r);
  return { status, branches, issues, stats: { leaves, seeds, steps } };
}

function readIntersectionBranch(r: QueryReader): RustBrepIntersectionBranch {
  const closed = r.u32() !== 0;
  const receiptKind = r.u32();
  const t0 = r.f64();
  const t1 = r.f64();
  const receiptBound = r.f64();
  const curve = readCurveRecord(r);
  const onA = readBranchPCurve(r);
  const onB = readBranchPCurve(r);
  const receipt: RustBrepIntersectionReceipt =
    receiptKind === 0 ? 'closed-form' : { bound: receiptBound };
  return { curve, t0, t1, closed, onA, onB, receipt };
}

function readIntersectionPartial(r: QueryReader): RustBrepIntersectionPartial {
  const code = PARTIAL_CODES[r.u32()] ?? 'brep-ssi-unsupported';
  const sa = r.u32();
  const sb = r.u32();
  const pflags = r.u32();
  const reasonId = r.u32();
  r.skip(4);
  const gapVal = r.f64();
  const contactVal = r.p3();
  const hasGap = (pflags & 1) !== 0;
  const hasContact = (pflags & 2) !== 0;
  const hasReason = (pflags & 4) !== 0;
  const reason = SSI_REASONS[reasonId] ?? 'ssi-pair-unsupported';
  return {
    code,
    surfaces: [sa, sb],
    gap: hasGap ? gapVal : null,
    ...(hasContact ? { contact: contactVal } : {}),
    ...(hasReason ? { reason } : {}),
  };
}

function decodeSurfaceIntersection(blob: Uint8Array): RustBrepSurfaceIntersection {
  const r = new QueryReader(blob);
  const nBranches = r.u32();
  const nPartials = r.u32();
  const branches: RustBrepIntersectionBranch[] = new Array(nBranches);
  for (let i = 0; i < nBranches; i++) branches[i] = readIntersectionBranch(r);
  const partials: RustBrepIntersectionPartial[] = new Array(nPartials);
  for (let i = 0; i < nPartials; i++) partials[i] = readIntersectionPartial(r);
  return { branches, partials };
}

function decodeBranchSpans(blob: Uint8Array): RustBrepBranchSpans {
  const r = new QueryReader(blob);
  const nCuts = r.u32();
  const nSpans = r.u32();
  const cuts: RustBrepSpanCut[] = new Array(nCuts);
  for (let i = 0; i < nCuts; i++) {
    const on: 'a' | 'b' = r.u32() === 0 ? 'a' : 'b';
    const kind = SPAN_CUT_KINDS[r.u32()] ?? 'u-seam';
    const t = r.f64();
    const p = r.p3();
    cuts[i] = { t, on, kind, p };
  }
  const spans: RustBrepBranchSpan[] = new Array(nSpans);
  for (let i = 0; i < nSpans; i++) {
    spans[i] = { t0: r.f64(), t1: r.f64(), shiftA: r.p2(), shiftB: r.p2() };
  }
  return { cuts, spans };
}

// ---- Payload Encoders -------------------------------------------------------

function encodeClearanceFlags(options: RustBrepClearanceOptions): number {
  let flags = 0;
  if (options.tol !== undefined) flags |= CLEARANCE_FLAG_TOL;
  if (options.maxError !== undefined) flags |= CLEARANCE_FLAG_MAX_ERROR;
  if (options.stopBelow !== undefined) flags |= CLEARANCE_FLAG_STOP_BELOW;
  if (options.budget !== undefined) flags |= CLEARANCE_FLAG_BUDGET;
  if (options.sampleDepth !== undefined) flags |= CLEARANCE_FLAG_SAMPLE_DEPTH;
  return flags;
}

function encodeClearancePayload(options?: RustBrepClearanceOptions): Uint8Array {
  if (options === undefined) return new Uint8Array(0);
  const w = new QueryWriter(40);
  w.u32(encodeClearanceFlags(options));
  w.u32(options.budget ?? 0);
  w.u32(options.sampleDepth ?? 0);
  w.u32(0);
  w.f64(options.tol ?? 0);
  w.f64(options.maxError ?? 0);
  w.f64(options.stopBelow ?? 0);
  return w.finish();
}

function encodeSectionPayload(plane: RustBrepPlane, options?: RustBrepSectionOptions): Uint8Array {
  let flags = 0;
  if (options?.resolution !== undefined) flags |= SECTION_FLAG_RESOLUTION;
  if (options?.flatTol !== undefined) flags |= SECTION_FLAG_FLAT_TOL;
  const w = new QueryWriter(64);
  w.u32(flags);
  w.u32(options?.resolution ?? 0);
  w.p3(plane.origin);
  w.p3(plane.normal);
  w.f64(options?.flatTol ?? 0);
  return w.finish();
}

function encodeSilhouettePayload(
  camera: RustBrepCamera,
  options?: RustBrepSilhouetteOptions,
): Uint8Array {
  let flags = 0;
  if (options?.resolution !== undefined) flags |= SIL_FLAG_RESOLUTION;
  if (options?.edgeSamples !== undefined) flags |= SIL_FLAG_EDGE_SAMPLES;
  const w = new QueryWriter(40);
  w.u32(camera.kind === 'orthographic' ? 0 : 1);
  w.u32(flags);
  w.u32(options?.resolution ?? 0);
  w.u32(options?.edgeSamples ?? 0);
  w.p3(camera.kind === 'orthographic' ? camera.direction : camera.eye);
  return w.finish();
}

function encodeContourFieldParams(field: RustBrepContourField): {
  readonly kind: number;
  readonly p0: RustBrepP3;
  readonly p1: RustBrepP3;
} {
  switch (field.kind) {
    case 'plane':
      return { kind: CONTOUR_FIELD_PLANE, p0: field.origin, p1: field.normal };
    case 'ortho-facing':
      return { kind: CONTOUR_FIELD_ORTHO_FACING, p0: field.direction, p1: [0, 0, 0] };
    case 'perspective-facing':
      return { kind: CONTOUR_FIELD_PERSP_FACING, p0: field.eye, p1: [0, 0, 0] };
    case 'linear-uv':
      return { kind: CONTOUR_FIELD_LINEAR_UV, p0: [field.a, field.b, field.c], p1: [0, 0, 0] };
    case 'sphere':
      return { kind: CONTOUR_FIELD_SPHERE, p0: field.center, p1: [field.radius, 0, 0] };
  }
}

function encodeContourFacePayload(
  face: number,
  field: RustBrepContourField,
  resolution: number,
  flatTol: number,
): Uint8Array {
  const fp = encodeContourFieldParams(field);
  const w = new QueryWriter(80);
  w.u32(face >>> 0);
  w.u32(resolution >>> 0);
  w.u32(fp.kind);
  w.u32(0);
  w.f64(flatTol);
  w.p3(fp.p0);
  w.p3(fp.p1);
  return w.finish();
}

function writeJoinBranch(w: QueryWriter, b: RustBrepJoinBranch): void {
  const hasStops = b.stops !== undefined;
  const s0 = hasStops ? textEncoder.encode(b.stops[0]) : new Uint8Array(0);
  const s1 = hasStops ? textEncoder.encode(b.stops[1]) : new Uint8Array(0);
  w.u32(b.closed ? 1 : 0);
  w.u32(hasStops ? 1 : 0);
  w.u32(s0.byteLength);
  w.u32(s1.byteLength);
  w.p3(b.ends[0]);
  w.p3(b.ends[1]);
  w.bytes(s0);
  w.bytes(s1);
  w.pad8();
}

function encodeSsiFlags(options?: RustBrepSsiOptions): number {
  if (options === undefined) return 0;
  let flags = 0;
  if (options.tol !== undefined) flags |= SSI_FLAG_TOL;
  if (options.minAngle !== undefined) flags |= SSI_FLAG_MIN_ANGLE;
  if (options.seedResolution !== undefined) flags |= SSI_FLAG_SEED_RESOLUTION;
  if (options.sag !== undefined) flags |= SSI_FLAG_SAG;
  if (options.maxSteps !== undefined) flags |= SSI_FLAG_MAX_STEPS;
  return flags;
}

function writeSsiFace(w: QueryWriter, face: RustBrepSsiFace): void {
  const b = face.bounds;
  w.u32(b !== undefined ? 1 : 0);
  w.u32(0);
  w.f64(b !== undefined ? b[0][0] : 0);
  w.f64(b !== undefined ? b[0][1] : 0);
  w.f64(b !== undefined ? b[1][0] : 0);
  w.f64(b !== undefined ? b[1][1] : 0);
  writeSurfaceRecord(w, face.surface);
}

function encodeSsiPayload(
  a: RustBrepSsiFace,
  b: RustBrepSsiFace,
  options?: RustBrepSsiOptions,
): Uint8Array {
  const w = new QueryWriter(512);
  w.u32(encodeSsiFlags(options));
  w.u32(options?.maxSteps ?? 0);
  w.f64(options?.tol ?? 0);
  w.f64(options?.minAngle ?? 0);
  w.f64(options?.seedResolution ?? 0);
  w.f64(options?.sag ?? 0);
  writeSsiFace(w, a);
  writeSsiFace(w, b);
  return w.finish();
}

function encodeIntersectSurfacesPayload(
  a: RustBrepSurface,
  b: RustBrepSurface,
  tol: number,
  options?: RustBrepIntersectOptions,
): Uint8Array {
  let flags = 0;
  if (options?.window !== undefined) flags |= INTERSECT_FLAG_WINDOW;
  if (options?.ids !== undefined) flags |= INTERSECT_FLAG_IDS;
  const w = new QueryWriter(512);
  w.u32(flags);
  w.u32(options?.ids?.[0] ?? 0);
  w.u32(options?.ids?.[1] ?? 1);
  w.u32(0);
  w.f64(tol);
  w.p3(options?.window?.c ?? [0, 0, 0]);
  w.f64(options?.window?.r ?? 0);
  writeSurfaceRecord(w, a);
  writeSurfaceRecord(w, b);
  return w.finish();
}

function encodeCutBranchPayload(
  a: RustBrepSurface,
  b: RustBrepSurface,
  branch: RustBrepIntersectionBranch,
  tol: number,
  samples?: number,
): Uint8Array {
  const w = new QueryWriter(1024);
  w.u32(samples !== undefined ? CUT_BRANCH_FLAG_SAMPLES : 0);
  w.u32(samples ?? 0);
  w.f64(tol);
  writeSurfaceRecord(w, a);
  writeSurfaceRecord(w, b);
  w.u32(branch.closed ? 1 : 0);
  w.u32(branch.receipt === 'closed-form' ? 0 : 1);
  w.f64(branch.t0);
  w.f64(branch.t1);
  w.f64(branch.receipt === 'closed-form' ? 0 : branch.receipt.bound);
  writeCurveRecord(w, branch.curve);
  writeBranchPCurve(w, branch.onA);
  writeBranchPCurve(w, branch.onB);
  return w.finish();
}

// ---- 1. Exact Queries (12 TS wrappers over 11 C-ABI exports) ----------------

/** Exact closest point of one face (trimmed interior and boundary) to `point` in Rust. */
export function rustBrepClosestOnFace(
  shape: RustBrepShape,
  face: number,
  point: RustBrepP3,
): KernelResult<RustBrepDomainOutcome<RustBrepClosest>> {
  return runWithShape(
    shape,
    (wasm, h) => wasm.mk_brep_q_closest_on_face(h, face >>> 0, point[0], point[1], point[2]),
    decodeClosest,
  );
}

/** Exact closest point of one edge to `point` in Rust. */
export function rustBrepClosestOnEdge(
  shape: RustBrepShape,
  edge: number,
  point: RustBrepP3,
): KernelResult<RustBrepDomainOutcome<RustBrepClosest>> {
  return runWithShape(
    shape,
    (wasm, h) => wasm.mk_brep_q_closest_on_edge(h, edge >>> 0, point[0], point[1], point[2]),
    decodeClosest,
  );
}

/** Exact closest point of the whole shape (using per-handle cached query pieces) to `point` in Rust. */
export function rustBrepClosestOnShape(
  shape: RustBrepShape,
  point: RustBrepP3,
  tol = 0,
): KernelResult<RustBrepDomainOutcome<RustBrepClosest>> {
  return runWithShape(
    shape,
    (wasm, h) => wasm.mk_brep_q_closest_on_shape(h, point[0], point[1], point[2], tol),
    decodeClosest,
  );
}

/** Exact signed distance to a closed shape (`< 0` inside, `0` on surface within `shape.tol`, `> 0` outside). */
export function rustBrepSignedDistance(
  shape: RustBrepShape,
  point: RustBrepP3,
  tol = 0,
): KernelResult<RustBrepDomainOutcome<RustBrepSignedDistance>> {
  return runWithShape(
    shape,
    (wasm, h) => wasm.mk_brep_q_signed_distance(h, point[0], point[1], point[2], tol),
    decodeSignedDistance,
  );
}

/** Rigorous OBB lower bound of the distance between two shapes using cached query pieces. */
export function rustBrepShapeLowerBound(
  a: RustBrepShape,
  b: RustBrepShape,
): KernelResult<RustBrepDomainOutcome<number>> {
  return runWithShapes2(
    a,
    b,
    (wasm, ha, hb) => wasm.mk_brep_q_shape_lower_bound(ha, hb),
    (blob) => new QueryReader(blob).f64(),
  );
}

/** Exact minimum distance and contact classification between two shapes in Rust. */
export function rustBrepShapeDistance(
  a: RustBrepShape,
  b: RustBrepShape,
  tol = 0,
): KernelResult<RustBrepDomainOutcome<RustBrepShapeDistance>> {
  return runWithShapes2(
    a,
    b,
    (wasm, ha, hb) => wasm.mk_brep_q_shape_distance(ha, hb, tol),
    decodeShapeDistance,
  );
}

/** Minimum distance / interference classification (`clear`, `touching`, `interfering`, `contained`) between two closed solids. */
export function rustBrepClearanceBetween(
  a: RustBrepShape,
  b: RustBrepShape,
  options?: RustBrepClearanceOptions,
): KernelResult<RustBrepDomainOutcome<RustBrepClearance>> {
  const payload = encodeClearancePayload(options);
  return runWithShapes2(
    a,
    b,
    (wasm, ha, hb) =>
      wasm.mk_brep_q_clearance(ha, hb, stageBytes(wasm, payload), payload.byteLength),
    decodeClearance,
  );
}

/** Trace the exact plane section of a `RustBrepShape` in Rust. */
export function rustBrepSectionByPlane(
  shape: RustBrepShape,
  plane: RustBrepPlane,
  options?: RustBrepSectionOptions,
): KernelResult<RustBrepDomainOutcome<RustBrepPlaneSection>> {
  const payload = encodeSectionPayload(plane, options);
  return runWithShape(
    shape,
    (wasm, h) => wasm.mk_brep_q_section_by_plane(h, stageBytes(wasm, payload), payload.byteLength),
    decodePlaneSection,
  );
}

/** Extract smooth silhouette contours and sharp/open silhouette edges for a `RustBrepShape` in Rust. */
export function rustBrepSilhouette(
  shape: RustBrepShape,
  camera: RustBrepCamera,
  options?: RustBrepSilhouetteOptions,
): KernelResult<RustBrepDomainOutcome<RustBrepSilhouette>> {
  const payload = encodeSilhouettePayload(camera, options);
  return runWithShape(
    shape,
    (wasm, h) => wasm.mk_brep_q_silhouette(h, stageBytes(wasm, payload), payload.byteLength),
    decodeSilhouette,
  );
}

/** Extract the zero level set of an analytic scalar field on one trimmed face in Rust. */
export function rustBrepContourFace(
  shape: RustBrepShape,
  face: number,
  field: RustBrepContourField,
  resolution = 64,
  flatTol = 0,
): KernelResult<RustBrepDomainOutcome<RustBrepFaceContours>> {
  const payload = encodeContourFacePayload(face, field, resolution, flatTol);
  return runWithShape(
    shape,
    (wasm, h) => wasm.mk_brep_q_contour_face(h, stageBytes(wasm, payload), payload.byteLength),
    decodeFaceContours,
  );
}

/** Stitch open face contour curves whose endpoints lie within `eps` in Rust. */
export function rustBrepStitch(
  curves: readonly RustBrepFaceCurve[],
  eps: number,
): KernelResult<RustBrepDomainOutcome<readonly RustBrepJoinedCurve[]>> {
  const w = new QueryWriter(64 + curves.length * 64);
  w.u32(STITCH_OP_STITCH);
  w.u32(curves.length);
  w.f64(eps);
  for (let i = 0; i < curves.length; i++) writeFaceCurve(w, curves[i] as RustBrepFaceCurve);
  const payload = w.finish();
  return runStateless(
    (wasm) => wasm.mk_brep_q_stitch(stageBytes(wasm, payload), payload.byteLength),
    decodeJoinedCurves,
  );
}

/** Join intersection branch endpoints within `eps` into maximal chains with unmatched-end diagnostics. */
export function rustBrepJoinBranches(
  branches: readonly RustBrepJoinBranch[],
  eps: number,
): KernelResult<RustBrepDomainOutcome<readonly RustBrepJoinedChain[]>> {
  const w = new QueryWriter(64 + branches.length * 80);
  w.u32(STITCH_OP_JOIN_BRANCHES);
  w.u32(branches.length);
  w.f64(eps);
  for (let i = 0; i < branches.length; i++) writeJoinBranch(w, branches[i] as RustBrepJoinBranch);
  const payload = w.finish();
  return runStateless(
    (wasm) => wasm.mk_brep_q_stitch(stageBytes(wasm, payload), payload.byteLength),
    decodeJoinedChains,
  );
}

// ---- 2. SSI, Surface Intersections & Trims (5 C-ABI exports) ----------------

/** Intersect two untrimmed faces (at least one NURBS) by marched SSI with cubic fitting in Rust. */
export function rustBrepSsiFaces(
  a: RustBrepSsiFace,
  b: RustBrepSsiFace,
  options?: RustBrepSsiOptions,
): KernelResult<RustBrepDomainOutcome<RustBrepSsiResult>> {
  const payload = encodeSsiPayload(a, b, options);
  return runStateless(
    (wasm) => wasm.mk_brep_q_ssi_faces(stageBytes(wasm, payload), payload.byteLength),
    decodeSsiResult,
  );
}

/** Unified analytic + NURBS surface-surface intersection router with exact/lifted pcurves and receipts. */
export function rustBrepIntersectSurfaces(
  a: RustBrepSurface,
  b: RustBrepSurface,
  tol: number,
  options?: RustBrepIntersectOptions,
): KernelResult<RustBrepDomainOutcome<RustBrepSurfaceIntersection>> {
  const payload = encodeIntersectSurfacesPayload(a, b, tol, options);
  return runStateless(
    (wasm) => wasm.mk_brep_q_intersect_surfaces(stageBytes(wasm, payload), payload.byteLength),
    decodeSurfaceIntersection,
  );
}

/** Classify a 3D point against the trimmed domain of one face (`'in'`, `'out'`, or `'on'`). */
export function rustBrepClassifyOnFace(
  shape: RustBrepShape,
  face: number,
  point: RustBrepP3,
  options?: RustBrepClassifyFaceOptions,
): KernelResult<RustBrepDomainOutcome<RustBrepTrimClass>> {
  const hasBand = options?.band !== undefined ? 1 : 0;
  const band = options?.band ?? 0;
  const hasUv = options?.uv !== undefined ? 1 : 0;
  const u = options?.uv?.[0] ?? 0;
  const v = options?.uv?.[1] ?? 0;
  return runWithShape(
    shape,
    (wasm, h) =>
      wasm.mk_brep_q_classify_on_face(
        h,
        face >>> 0,
        hasBand,
        band,
        point[0],
        point[1],
        point[2],
        hasUv,
        u,
        v,
      ),
    (blob) => TRIM_CLASSES[new QueryReader(blob).u32()] ?? 'out',
  );
}

/** Exact 3D distance from `point` to the nearest true boundary edge of `face`, clamped to `limit`. */
export function rustBrepBoundaryDistance(
  shape: RustBrepShape,
  face: number,
  point: RustBrepP3,
  limit: number,
  band?: number,
): KernelResult<RustBrepDomainOutcome<number>> {
  const hasBand = band !== undefined ? 1 : 0;
  return runWithShape(
    shape,
    (wasm, h) =>
      wasm.mk_brep_q_boundary_distance(
        h,
        face >>> 0,
        hasBand,
        band ?? 0,
        point[0],
        point[1],
        point[2],
        limit,
      ),
    (blob) => new QueryReader(blob).f64(),
  );
}

/** Cut an intersection branch at every periodic seam crossing, pole, and apex of either surface. */
export function rustBrepCutBranch(
  a: RustBrepSurface,
  b: RustBrepSurface,
  branch: RustBrepIntersectionBranch,
  tol: number,
  samples?: number,
): KernelResult<RustBrepDomainOutcome<RustBrepBranchSpans>> {
  const payload = encodeCutBranchPayload(a, b, branch, tol, samples);
  return runStateless(
    (wasm) => wasm.mk_brep_q_cut_branch(stageBytes(wasm, payload), payload.byteLength),
    decodeBranchSpans,
  );
}
