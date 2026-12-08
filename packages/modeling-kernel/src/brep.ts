import {
  ensureModelingKernelWasm,
  getModelingKernelWasm,
  type ModelingKernelWasmExports,
} from '@forgeax/modeling-kernel-wasm';
import type { RustNurbsCurve, RustNurbsSurface } from './nurbs';
import { err, KernelError, type KernelResult, ok, readKernelError } from './result';

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

// ---- Wire Constants (matched with packages/modeling-kernel-wasm/src/brep.rs) ----

const FXBR_MAGIC = 0x5242_5846;
const FXBR_VERSION = 1;

const MEASURE_MODE_SHAPE = 0;
const MEASURE_MODE_VOLUME = 1;
const MEASURE_MODE_TRIMMED_FACE = 2;
const MEASURE_MODE_TRIMMED_VOLUME = 3;

const SELECT_OP_FACES = 0;
const SELECT_OP_FACE = 1;
const SELECT_OP_REFERENCE = 2;

const SELECT_FLAG_LABEL = 1 << 0;
const SELECT_FLAG_LABEL_PREFIX = 1 << 1;
const SELECT_FLAG_ROLE = 1 << 2;
const SELECT_FLAG_SURFACE = 1 << 3;
const SELECT_FLAG_NORMAL = 1 << 4;
const SELECT_FLAG_NORMAL_ANGLE = 1 << 5;
const SELECT_FLAG_NEAR = 1 << 6;

const BUILD_OP_BOX = 0;
const BUILD_OP_CYLINDER = 1;
const BUILD_OP_CONE = 2;
const BUILD_OP_SPHERE = 3;
const BUILD_OP_TORUS = 4;
const BUILD_OP_EXTRUDE = 5;
const BUILD_OP_REVOLVE = 6;

const BUILD_FLAG_TOL = 1 << 0;
const BUILD_FLAG_MAX_TOL = 1 << 1;
const BUILD_FLAG_FRAME = 1 << 2;
const BUILD_FLAG_LABEL = 1 << 3;
const BUILD_FLAG_ROLE = 1 << 4;

const CONT_FLAG_GAP_TOL = 1 << 0;
const CONT_FLAG_ANGLE_TOL = 1 << 1;
const CONT_FLAG_CURVATURE_TOL = 1 << 2;
const CONT_FLAG_SAMPLES = 1 << 3;

const CONSTRAINT_OP_DERIVE = 0;
const CONSTRAINT_OP_INSPECT = 1;

const EDIT_OP_DELETE_FACES = 0;
const EDIT_OP_MERGE_FACES = 1;
const EDIT_OP_MERGE_EDGES = 2;
const EDIT_OP_SPLIT_EDGE = 3;
const EDIT_OP_SPLIT_FACE = 4;
const EDIT_OP_REPLACE_FACE = 5;
const EDIT_OP_HOLE_LOOPS = 6;
const EDIT_OP_REMOVE_HOLE = 7;
const EDIT_OP_SIMPLIFY = 8;

const HEAL_OP_FIND_DEFECTS = 0;
const HEAL_OP_HEAL = 1;

const SPLIT_OP_EDGE_AT = 0;
const SPLIT_OP_PLANAR_POLYGON = 1;
const SPLIT_OP_BOUNDARY_SITES = 2;
const SPLIT_OP_FACE_ALONG_CHORD = 3;
const SPLIT_OP_FACE_AT_VERTICES = 4;

// ---- Shared Domain Types ----------------------------------------------------

export type RustBrepP2 = readonly [number, number];
export type RustBrepP3 = readonly [number, number, number];

export interface RustBrepFrame {
  readonly o: RustBrepP3;
  readonly x: RustBrepP3;
  readonly y: RustBrepP3;
  readonly z: RustBrepP3;
}

export type RustBrepSurface =
  | { readonly kind: 'plane'; readonly frame: RustBrepFrame }
  | { readonly kind: 'cylinder'; readonly frame: RustBrepFrame; readonly radius: number }
  | { readonly kind: 'sphere'; readonly frame: RustBrepFrame; readonly radius: number }
  | {
      readonly kind: 'cone';
      readonly frame: RustBrepFrame;
      readonly radius: number;
      readonly halfAngle: number;
    }
  | {
      readonly kind: 'torus';
      readonly frame: RustBrepFrame;
      readonly major: number;
      readonly minor: number;
    }
  | { readonly kind: 'nurbs'; readonly surface: RustNurbsSurface };

export type RustBrepSurfaceKind = RustBrepSurface['kind'];

export type RustBrepCurve =
  | { readonly kind: 'line'; readonly o: RustBrepP3; readonly d: RustBrepP3 }
  | { readonly kind: 'circle'; readonly frame: RustBrepFrame; readonly radius: number }
  | {
      readonly kind: 'ellipse';
      readonly frame: RustBrepFrame;
      readonly a: number;
      readonly b: number;
    }
  | { readonly kind: 'nurbs'; readonly curve: RustNurbsCurve };

export type RustBrepPCurve =
  | { readonly kind: 'line'; readonly o: RustBrepP2; readonly d: RustBrepP2 }
  | {
      readonly kind: 'circle';
      readonly c: RustBrepP2;
      readonly r: number;
      readonly phase: number;
      readonly dir: 1 | -1;
    }
  | { readonly kind: 'nurbs'; readonly curve: RustNurbsCurve };

export interface RustBrepVertex {
  readonly p: RustBrepP3;
  readonly tol: number;
}

export interface RustBrepEdge {
  readonly curve: number;
  readonly t0: number;
  readonly t1: number;
  readonly v0: number;
  readonly v1: number;
  readonly tol: number;
}

export interface RustBrepCoedge {
  readonly edge: number;
  readonly reversed: boolean;
  readonly pcurve: RustBrepPCurve;
}

export interface RustBrepLoop {
  readonly coedges: readonly number[];
  readonly outer: boolean;
}

export interface RustBrepFace {
  readonly surface: number;
  readonly loops: readonly number[];
  readonly reversed: boolean;
  readonly label: string;
  readonly role: string;
}

export interface RustBrepShell {
  readonly faces: readonly number[];
}

export interface RustBrepShape {
  readonly tol: number;
  readonly maxTol: number;
  readonly vertices: readonly RustBrepVertex[];
  readonly curves: readonly RustBrepCurve[];
  readonly surfaces: readonly RustBrepSurface[];
  readonly edges: readonly RustBrepEdge[];
  readonly coedges: readonly RustBrepCoedge[];
  readonly loops: readonly RustBrepLoop[];
  readonly faces: readonly RustBrepFace[];
  readonly shells: readonly RustBrepShell[];
}

export interface RustBrepErrorPayload {
  readonly code: string;
  readonly message: string;
  readonly expected: string;
  readonly detail: Record<string, unknown>;
  readonly hint: string | null;
}

export type RustBrepDomainOutcome<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: RustBrepErrorPayload };

export interface RustBrepOpCounts {
  readonly segmentPairs: number;
  readonly segmentGaps: number;
  readonly surfaceEvals: number;
  readonly curveEvals: number;
  readonly quadratureEvals: number;
  readonly triangulations: number;
  readonly triangulationPoints: number;
  readonly vertexCalls: number;
  readonly vertexProbes: number;
  readonly finiteChecks: number;
}

export interface RustBrepIssue {
  readonly code: string;
  readonly message: string;
  readonly ids: Readonly<Record<string, number>>;
}

export interface RustBrepShellTopology {
  readonly vertices: number;
  readonly edges: number;
  readonly faces: number;
  readonly euler: number;
  readonly genus: number;
}

export interface RustBrepSolidReport {
  readonly source: 'exact';
  readonly volume: number;
  readonly mass?: number;
}

export interface RustBrepValidationOptions {
  readonly density?: number;
}

export interface RustBrepValidationReport {
  readonly ok: boolean;
  readonly issues: readonly RustBrepIssue[];
  readonly shells: readonly RustBrepShellTopology[];
  readonly solid?: RustBrepSolidReport;
}

export interface RustBrepFaceMeasure {
  readonly area: number;
  readonly volume: number;
}

export interface RustBrepMeasurement {
  readonly area: number;
  readonly volume: number;
  readonly centroid: RustBrepP3 | null;
  readonly faces: readonly RustBrepFaceMeasure[];
  readonly shells: readonly RustBrepFaceMeasure[];
}

export interface RustBrepVolumeMeasure {
  readonly volume: number;
  readonly shells: readonly number[];
}

export interface RustBrepTrimmedFaceMeasure {
  readonly area: number;
  readonly volume: number;
  readonly moment: RustBrepP3;
}

export interface RustBrepFaceQuery {
  readonly label?: string;
  readonly labelPrefix?: string;
  readonly role?: string;
  readonly surface?: RustBrepSurfaceKind;
  readonly normal?: { readonly dir: RustBrepP3; readonly angle?: number };
  readonly near?: { readonly point: RustBrepP3; readonly radius: number };
}

export interface RustBrepFaceReference {
  readonly point: RustBrepP3;
  readonly normal: RustBrepP3;
}

export interface RustBrepPlacement {
  readonly rot: readonly [RustBrepP3, RustBrepP3, RustBrepP3];
  readonly t: RustBrepP3;
}

export interface RustBrepBuildOptions {
  readonly tol?: number;
  readonly maxTol?: number;
  readonly frame?: RustBrepFrame;
  readonly label?: string;
  readonly role?: string;
}

export interface RustBrepBoxOptions extends RustBrepBuildOptions {
  readonly size: RustBrepP3;
}

export interface RustBrepCylinderOptions extends RustBrepBuildOptions {
  readonly radius: number;
  readonly height: number;
}

export interface RustBrepConeOptions extends RustBrepBuildOptions {
  readonly radius: number;
  readonly height: number;
}

export interface RustBrepSphereOptions extends RustBrepBuildOptions {
  readonly radius: number;
}

export interface RustBrepTorusOptions extends RustBrepBuildOptions {
  readonly major: number;
  readonly minor: number;
}

export interface RustBrepExtrudeOptions extends RustBrepBuildOptions {
  readonly profile: readonly RustBrepP2[];
  readonly holes?: readonly (readonly RustBrepP2[])[];
  readonly depth: number;
}

export interface RustBrepRevolveOptions extends RustBrepBuildOptions {
  readonly profile: readonly RustBrepP2[];
}

export type RustBrepContinuity = 'open' | 'G0' | 'G1' | 'G2';

export interface RustBrepContinuityOptions {
  readonly gapTol?: number;
  readonly angleTol?: number;
  readonly curvatureTol?: number;
  readonly samples?: number;
}

export interface RustBrepContinuitySample {
  readonly t: number;
  readonly point: RustBrepP3;
  readonly gap: number;
  readonly angle: number;
  readonly curvature?: readonly [number, number];
  readonly grade: RustBrepContinuity;
}

export interface RustBrepEdgeContinuity {
  readonly edge: number;
  readonly faces: readonly [number, number];
  readonly seam: boolean;
  readonly grade: RustBrepContinuity;
  readonly gap: number;
  readonly angle: number;
  readonly curvatureJump?: number;
  readonly unevaluated: number;
  readonly samples: readonly RustBrepContinuitySample[];
}

export interface RustBrepContinuitySkip {
  readonly edge: number;
  readonly reason: 'boundary' | 'non-manifold' | 'degenerate';
}

export interface RustBrepContinuityCounts {
  readonly open: number;
  readonly G0: number;
  readonly G1: number;
  readonly G2: number;
}

export interface RustBrepContinuityReport {
  readonly edges: readonly RustBrepEdgeContinuity[];
  readonly skipped: readonly RustBrepContinuitySkip[];
  readonly counts: RustBrepContinuityCounts;
}

export type RustBrepConstraintKind = 'align-tangent' | 'even-count' | 'continue-across';
export type RustBrepConstraintOrigin = 'trim-loop' | 'sharp-edge' | 'g1-chain';

export interface RustBrepFeatureConstraint {
  readonly id: string;
  readonly kind: RustBrepConstraintKind;
  readonly origin: RustBrepConstraintOrigin;
  readonly edges: readonly number[];
  readonly faces: readonly number[];
  readonly loop?: number;
  readonly hard: boolean;
}

export interface RustBrepFeatureConstraintSet {
  readonly constraints: readonly RustBrepFeatureConstraint[];
  readonly trimmedFaces: readonly number[];
}

export interface RustBrepConstraintInspection {
  readonly constraints: readonly RustBrepFeatureConstraint[];
  readonly byKind: Readonly<Record<RustBrepConstraintKind, number>>;
  readonly byOrigin: Readonly<Record<RustBrepConstraintOrigin, number>>;
  readonly trimmedFaces: readonly number[];
}

export interface RustBrepShapePatch {
  readonly name: string;
  readonly surface: RustNurbsSurface;
  readonly trims?: readonly (readonly RustBrepP2[])[];
}

export interface RustBrepSkippedFace {
  readonly face: number;
  readonly reason: string;
}

export interface RustBrepShapeSurfaces {
  readonly surfaces: readonly RustBrepShapePatch[];
  readonly faces: readonly number[];
  readonly skipped: readonly RustBrepSkippedFace[];
}

export interface RustBrepShapeSurfacesOptions {
  readonly arcDegrees?: 90 | 120;
}

export interface RustBrepProvenance {
  readonly faces: readonly (readonly number[])[];
  readonly edges: readonly (readonly number[])[];
  readonly vertices: readonly (readonly number[])[];
}

export interface RustBrepEditResult {
  readonly shape: RustBrepShape;
  readonly provenance: RustBrepProvenance;
}

export interface RustBrepSplitFaceOptions {
  readonly axis: 'u' | 'v';
  readonly at: number;
}

export interface RustBrepReplaceFaceOptions {
  readonly surface: RustBrepSurface;
  readonly pcurves?: ReadonlyMap<number, RustBrepPCurve> | Readonly<Record<number, RustBrepPCurve>>;
}

export interface RustBrepHealOptions {
  readonly tol?: number;
}

export type RustBrepDefect =
  | {
      readonly kind: 'duplicate-vertex';
      readonly vertices: readonly [number, number];
      readonly distance: number;
    }
  | {
      readonly kind: 'vertex-gap';
      readonly vertex: number;
      readonly edge: number;
      readonly gap: number;
    }
  | { readonly kind: 'edge-gap'; readonly edge: number; readonly gap: number }
  | { readonly kind: 'free-edge'; readonly edge: number }
  | { readonly kind: 'sliver-edge'; readonly edge: number; readonly length: number }
  | { readonly kind: 'sliver-face'; readonly face: number; readonly width: number };

export interface RustBrepRepair {
  readonly kind:
    | 'merge-vertices'
    | 'raise-edge-tolerance'
    | 'fit-vertex'
    | 'sew-edges'
    | 'merge-sliver-face'
    | 'merge-sliver-edge';
  readonly at: RustBrepP3;
  readonly amount: number;
  readonly vertices: readonly number[];
  readonly edges: readonly number[];
  readonly faces: readonly number[];
}

export interface RustBrepUnrepaired {
  readonly defect: RustBrepDefect;
  readonly reason: string;
}

export interface RustBrepHealReport {
  readonly before: readonly RustBrepDefect[];
  readonly repairs: readonly RustBrepRepair[];
  readonly unrepaired: readonly RustBrepUnrepaired[];
  readonly issuesBefore: readonly RustBrepIssue[];
  readonly issuesAfter: readonly RustBrepIssue[];
  readonly valid: boolean;
  readonly notes: readonly string[];
}

export interface RustBrepHealResult {
  readonly shape: RustBrepShape;
  readonly provenance: RustBrepProvenance;
  readonly report: RustBrepHealReport;
}

export interface RustBrepEdgeSplit {
  readonly shape: RustBrepShape;
  readonly vertex: number;
}

export interface RustBrepPlanarSplit {
  readonly first: readonly RustBrepP3[];
  readonly second: readonly RustBrepP3[];
}

export interface RustBrepEdgeSite {
  readonly edge: number;
  readonly t: number;
}

export interface RustBrepSectionLine {
  readonly o: RustBrepP3;
  readonly d: RustBrepP3;
}

export interface RustBrepFaceChordSplit {
  readonly shape: RustBrepShape;
  readonly faces: readonly [number, number];
}

// ---- Low-Level WASM Staging & Binary Helpers --------------------------------

function align8(n: number): number {
  return ((n + 7) & ~7) >>> 0;
}

function requireBrepWasm(): KernelResult<ModelingKernelWasmExports> {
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

function readU64Le(bytes: Uint8Array, offset = 0): bigint {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return dv.getBigUint64(offset, true);
}

class FxbrWriter {
  private buf: Uint8Array;
  private dv: DataView;
  private pos = 0;

  constructor(initialCapacity = 512) {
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

  i32(v: number): void {
    this.ensure(4);
    this.dv.setInt32(this.pos, v | 0, true);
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

class FxbrReader {
  private readonly bytes: Uint8Array;
  private readonly dv: DataView;
  private pos = 0;

  constructor(bytes: Uint8Array, offset = 0) {
    this.bytes = bytes;
    this.dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    this.pos = offset;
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

  u16(): number {
    const v = this.dv.getUint16(this.pos, true);
    this.pos += 2;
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

  boolByte(): boolean {
    return this.u8() !== 0;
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

  utf8(len: number): string {
    const slice = this.bytes.subarray(this.pos, this.pos + len);
    this.pos += len;
    return textDecoder.decode(slice);
  }
}

// ---- FXBR v1 Codec (Bit-for-Bit Parity with brep/wire.rs) -------------------

function writeNurbsCurvePayload(w: FxbrWriter, nc: RustNurbsCurve): void {
  for (let i = 0; i < nc.points.length; i++) {
    w.p3(nc.points[i] as RustBrepP3);
  }
  if (nc.weights !== undefined) {
    for (let i = 0; i < nc.weights.length; i++) {
      w.f64(nc.weights[i] as number);
    }
  }
  for (let i = 0; i < nc.knots.length; i++) {
    w.f64(nc.knots[i] as number);
  }
}

function readNurbsCurvePayload(
  r: FxbrReader,
  degree: number,
  hasWeights: boolean,
  pointCount: number,
  knotCount: number,
): RustNurbsCurve {
  const points: [number, number, number][] = new Array(pointCount);
  for (let i = 0; i < pointCount; i++) points[i] = r.p3();
  let weights: number[] | undefined;
  if (hasWeights) {
    weights = new Array(pointCount);
    for (let i = 0; i < pointCount; i++) weights[i] = r.f64();
  }
  const knots: number[] = new Array(knotCount);
  for (let i = 0; i < knotCount; i++) knots[i] = r.f64();
  return weights !== undefined ? { degree, points, weights, knots } : { degree, points, knots };
}

function writeCurveRecord(w: FxbrWriter, curve: RustBrepCurve): void {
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

function readCurveRecord(r: FxbrReader): RustBrepCurve {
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
      throw new Error(`FXBR: unknown curve tag ${tag}`);
  }
}

function writeNurbsSurfaceBody(w: FxbrWriter, ns: RustNurbsSurface): void {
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
  for (let i = 0; i < ns.knotsU.length; i++) w.f64(ns.knotsU[i] as number);
  for (let i = 0; i < ns.knotsV.length; i++) w.f64(ns.knotsV[i] as number);
}

function readNurbsSurfaceGrid(r: FxbrReader, nu: number, nv: number): [number, number, number][][] {
  const points: [number, number, number][][] = new Array(nu);
  for (let i = 0; i < nu; i++) {
    const row: [number, number, number][] = new Array(nv);
    for (let j = 0; j < nv; j++) row[j] = r.p3();
    points[i] = row;
  }
  return points;
}

function readNurbsWeightsGrid(r: FxbrReader, nu: number, nv: number): number[][] {
  const weights: number[][] = new Array(nu);
  for (let i = 0; i < nu; i++) {
    const row: number[] = new Array(nv);
    for (let j = 0; j < nv; j++) row[j] = r.f64();
    weights[i] = row;
  }
  return weights;
}

function readNurbsSurfaceBody(
  r: FxbrReader,
  degreeU: number,
  hasWeights: boolean,
): RustNurbsSurface {
  const degreeV = r.u32();
  const nu = r.u32();
  const nv = r.u32();
  const kuLen = r.u32();
  const kvLen = r.u32();
  r.skip(4);
  const points = readNurbsSurfaceGrid(r, nu, nv);
  const weights = hasWeights ? readNurbsWeightsGrid(r, nu, nv) : undefined;
  const knotsU: number[] = new Array(kuLen);
  for (let i = 0; i < kuLen; i++) knotsU[i] = r.f64();
  const knotsV: number[] = new Array(kvLen);
  for (let i = 0; i < kvLen; i++) knotsV[i] = r.f64();
  return weights !== undefined
    ? { degreeU, degreeV, points, weights, knotsU, knotsV }
    : { degreeU, degreeV, points, knotsU, knotsV };
}

function writeSurfaceRecord(w: FxbrWriter, surface: RustBrepSurface): void {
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

function readSurfaceRecord(r: FxbrReader): RustBrepSurface {
  const tag = r.u8();
  const flags = r.u8();
  r.skip(2);
  const aux = r.u32();
  switch (tag) {
    case 0:
      return { kind: 'plane', frame: r.frame() };
    case 1:
      return { kind: 'cylinder', frame: r.frame(), radius: r.f64() };
    case 2:
      return { kind: 'sphere', frame: r.frame(), radius: r.f64() };
    case 3:
      return { kind: 'cone', frame: r.frame(), radius: r.f64(), halfAngle: r.f64() };
    case 4:
      return { kind: 'torus', frame: r.frame(), major: r.f64(), minor: r.f64() };
    case 5:
      return { kind: 'nurbs', surface: readNurbsSurfaceBody(r, aux, flags === 1) };
    default:
      throw new Error(`FXBR: unknown surface tag ${tag}`);
  }
}

function writePCurveTail(w: FxbrWriter, revByte: number, pc: RustBrepPCurve): void {
  switch (pc.kind) {
    case 'line':
      w.u8(revByte);
      w.u8(0);
      w.u8(0);
      w.u8(0);
      w.p2(pc.o);
      w.p2(pc.d);
      return;
    case 'circle':
      w.u8(revByte);
      w.u8(1);
      w.u8(0);
      w.i8(pc.dir);
      w.p2(pc.c);
      w.f64(pc.r);
      w.f64(pc.phase);
      return;
    case 'nurbs': {
      const nc = pc.curve;
      w.u8(revByte);
      w.u8(2);
      w.u8(nc.weights !== undefined ? 1 : 0);
      w.u8(0);
      w.u32(nc.degree);
      w.u32(nc.points.length);
      w.u32(nc.knots.length);
      w.u32(0);
      writeNurbsCurvePayload(w, nc);
    }
  }
}

function readPCurveBody(
  r: FxbrReader,
  ptag: number,
  pflags: number,
  dirByte: number,
): RustBrepPCurve {
  switch (ptag) {
    case 0:
      return { kind: 'line', o: r.p2(), d: r.p2() };
    case 1:
      return {
        kind: 'circle',
        c: r.p2(),
        r: r.f64(),
        phase: r.f64(),
        dir: (dirByte < 0 ? -1 : 1) as 1 | -1,
      };
    case 2: {
      const degree = r.u32();
      const nPts = r.u32();
      const nKnots = r.u32();
      r.skip(4);
      return { kind: 'nurbs', curve: readNurbsCurvePayload(r, degree, pflags === 1, nPts, nKnots) };
    }
    default:
      throw new Error(`FXBR: unknown pcurve tag ${ptag}`);
  }
}

function internFaceStrings(faces: readonly RustBrepFace[]): {
  readonly strings: readonly Uint8Array[];
  readonly faceIds: readonly (readonly [number, number])[];
} {
  const ids = new Map<string, number>();
  const strings: Uint8Array[] = [];
  const intern = (s: string): number => {
    const existing = ids.get(s);
    if (existing !== undefined) return existing;
    const id = strings.length;
    ids.set(s, id);
    strings.push(textEncoder.encode(s));
    return id;
  };
  const faceIds: [number, number][] = new Array(faces.length);
  for (let i = 0; i < faces.length; i++) {
    const f = faces[i] as RustBrepFace;
    faceIds[i] = [intern(f.label), intern(f.role)];
  }
  return { strings, faceIds };
}

function writeFxbrTopology(
  w: FxbrWriter,
  shape: RustBrepShape,
  faceIds: readonly (readonly [number, number])[],
): void {
  for (let i = 0; i < shape.edges.length; i++) {
    const e = shape.edges[i] as RustBrepEdge;
    w.i32(e.curve);
    w.u32(e.v0);
    w.u32(e.v1);
    w.u32(0);
    w.f64(e.t0);
    w.f64(e.t1);
    w.f64(e.tol);
  }
  for (let i = 0; i < shape.coedges.length; i++) {
    const co = shape.coedges[i] as RustBrepCoedge;
    w.u32(co.edge);
    writePCurveTail(w, co.reversed ? 1 : 0, co.pcurve);
  }
  for (let i = 0; i < shape.loops.length; i++) {
    const lp = shape.loops[i] as RustBrepLoop;
    w.u8(lp.outer ? 1 : 0);
    w.u8(0);
    w.u16(0);
    w.u32(lp.coedges.length);
    for (let j = 0; j < lp.coedges.length; j++) w.u32(lp.coedges[j] as number);
  }
  for (let i = 0; i < shape.faces.length; i++) {
    const f = shape.faces[i] as RustBrepFace;
    const pair = faceIds[i] as readonly [number, number];
    w.u32(f.surface);
    w.u8(f.reversed ? 1 : 0);
    w.u8(0);
    w.u16(0);
    w.u32(pair[0]);
    w.u32(pair[1]);
    w.u32(f.loops.length);
    for (let j = 0; j < f.loops.length; j++) w.u32(f.loops[j] as number);
  }
  for (let i = 0; i < shape.shells.length; i++) {
    const sh = shape.shells[i] as RustBrepShell;
    w.u32(sh.faces.length);
    for (let j = 0; j < sh.faces.length; j++) w.u32(sh.faces[j] as number);
  }
}

/** Encode a `RustBrepShape` into compact little-endian FXBR v1 bytes matching `brep/wire.rs` bit-for-bit. */
export function encodeFxbr(shape: RustBrepShape): Uint8Array {
  const { strings, faceIds } = internFaceStrings(shape.faces);
  const w = new FxbrWriter(512);
  w.u32(FXBR_MAGIC);
  w.u16(FXBR_VERSION);
  w.u16(0);
  w.f64(shape.tol);
  w.f64(shape.maxTol);
  w.u32(shape.vertices.length);
  w.u32(shape.curves.length);
  w.u32(shape.surfaces.length);
  w.u32(shape.edges.length);
  w.u32(shape.coedges.length);
  w.u32(shape.loops.length);
  w.u32(shape.faces.length);
  w.u32(shape.shells.length);
  w.u32(strings.length);
  w.u32(0);

  for (let i = 0; i < strings.length; i++) {
    const s = strings[i] as Uint8Array;
    w.u32(s.byteLength);
    w.bytes(s);
  }
  w.pad8();

  for (let i = 0; i < shape.vertices.length; i++) {
    const v = shape.vertices[i] as RustBrepVertex;
    w.p3(v.p);
    w.f64(v.tol);
  }
  for (let i = 0; i < shape.curves.length; i++) {
    writeCurveRecord(w, shape.curves[i] as RustBrepCurve);
  }
  for (let i = 0; i < shape.surfaces.length; i++) {
    writeSurfaceRecord(w, shape.surfaces[i] as RustBrepSurface);
  }
  writeFxbrTopology(w, shape, faceIds);
  w.pad8();
  return w.finish();
}

function readFxbrEdges(r: FxbrReader, count: number): RustBrepEdge[] {
  const edges: RustBrepEdge[] = new Array(count);
  for (let i = 0; i < count; i++) {
    const curve = r.i32();
    const v0 = r.u32();
    const v1 = r.u32();
    r.skip(4);
    edges[i] = { curve, t0: r.f64(), t1: r.f64(), v0, v1, tol: r.f64() };
  }
  return edges;
}

function readFxbrCoedges(r: FxbrReader, count: number): RustBrepCoedge[] {
  const coedges: RustBrepCoedge[] = new Array(count);
  for (let i = 0; i < count; i++) {
    const edge = r.u32();
    const reversed = r.boolByte();
    const ptag = r.u8();
    const pflags = r.u8();
    const dir = r.i8();
    coedges[i] = { edge, reversed, pcurve: readPCurveBody(r, ptag, pflags, dir) };
  }
  return coedges;
}

function readFxbrLoops(r: FxbrReader, count: number): RustBrepLoop[] {
  const loops: RustBrepLoop[] = new Array(count);
  for (let i = 0; i < count; i++) {
    const outer = r.boolByte();
    r.skip(3);
    const n = r.u32();
    const coedges: number[] = new Array(n);
    for (let j = 0; j < n; j++) coedges[j] = r.u32();
    loops[i] = { coedges, outer };
  }
  return loops;
}

function readFxbrFaces(r: FxbrReader, count: number, strings: readonly string[]): RustBrepFace[] {
  const faces: RustBrepFace[] = new Array(count);
  for (let i = 0; i < count; i++) {
    const surface = r.u32();
    const reversed = r.boolByte();
    r.skip(3);
    const label = strings[r.u32()] ?? '';
    const role = strings[r.u32()] ?? '';
    const n = r.u32();
    const loops: number[] = new Array(n);
    for (let j = 0; j < n; j++) loops[j] = r.u32();
    faces[i] = { surface, loops, reversed, label, role };
  }
  return faces;
}

function readFxbrShells(r: FxbrReader, count: number): RustBrepShell[] {
  const shells: RustBrepShell[] = new Array(count);
  for (let i = 0; i < count; i++) {
    const n = r.u32();
    const faces: number[] = new Array(n);
    for (let j = 0; j < n; j++) faces[j] = r.u32();
    shells[i] = { faces };
  }
  return shells;
}

/** Decode compact little-endian FXBR v1 bytes into a plain `RustBrepShape`. */
export function decodeFxbr(bytes: Uint8Array): RustBrepShape {
  const r = new FxbrReader(bytes);
  const magic = r.u32();
  const version = r.u16();
  r.skip(2);
  if (magic !== FXBR_MAGIC || version !== FXBR_VERSION) {
    throw new Error(`FXBR: invalid header (magic=0x${magic.toString(16)}, version=${version})`);
  }
  const tol = r.f64();
  const maxTol = r.f64();
  const vCount = r.u32();
  const cCount = r.u32();
  const sCount = r.u32();
  const eCount = r.u32();
  const coCount = r.u32();
  const lCount = r.u32();
  const fCount = r.u32();
  const shCount = r.u32();
  const strCount = r.u32();
  r.skip(4);

  const strings: string[] = new Array(strCount);
  for (let i = 0; i < strCount; i++) strings[i] = r.utf8(r.u32());
  r.skipPad8();

  const vertices: RustBrepVertex[] = new Array(vCount);
  for (let i = 0; i < vCount; i++) vertices[i] = { p: r.p3(), tol: r.f64() };
  const curves: RustBrepCurve[] = new Array(cCount);
  for (let i = 0; i < cCount; i++) curves[i] = readCurveRecord(r);
  const surfaces: RustBrepSurface[] = new Array(sCount);
  for (let i = 0; i < sCount; i++) surfaces[i] = readSurfaceRecord(r);

  return {
    tol,
    maxTol,
    vertices,
    curves,
    surfaces,
    edges: readFxbrEdges(r, eCount),
    coedges: readFxbrCoedges(r, coCount),
    loops: readFxbrLoops(r, lCount),
    faces: readFxbrFaces(r, fCount, strings),
    shells: readFxbrShells(r, shCount),
  };
}

// ---- WeakMap + FinalizationRegistry Sidecar Arena Handle Cache --------------

function releaseLeakedBrepHandle(handle: bigint): void {
  const wasm = getModelingKernelWasm();
  if (wasm !== undefined && typeof wasm.mk_brep_free === 'function') {
    wasm.mk_brep_free(handle);
  }
}

const brepHandleRegistry: FinalizationRegistry<bigint> | undefined =
  typeof FinalizationRegistry === 'function'
    ? new FinalizationRegistry<bigint>(releaseLeakedBrepHandle)
    : undefined;

/** Managed reference to a generational Rust `BrepShape` handle inside the WASM arena. */
export class RustBrepHandle {
  readonly handle: bigint;
  private disposed = false;

  constructor(handle: bigint) {
    this.handle = handle;
    brepHandleRegistry?.register(this, handle, this);
  }

  get isDisposed(): boolean {
    return this.disposed;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    brepHandleRegistry?.unregister(this);
    const wasm = getModelingKernelWasm();
    wasm?.mk_brep_free(this.handle);
  }

  [Symbol.dispose](): void {
    this.dispose();
  }
}

const shapeHandleCache = new WeakMap<object, RustBrepHandle>();

/** Attach an existing Rust arena handle to a JS `Shape` object so subsequent calls skip FXBR encoding. */
export function rustBrepAttachHandle(shape: object, handle: bigint): RustBrepHandle {
  const prev = shapeHandleCache.get(shape);
  if (prev !== undefined && !prev.isDisposed && prev.handle === handle) {
    return prev;
  }
  const ref = new RustBrepHandle(handle);
  shapeHandleCache.set(shape, ref);
  return ref;
}

/** Return the cached live Rust handle for `shape`, if any. */
export function rustBrepGetCachedHandle(shape: object): bigint | undefined {
  const entry = shapeHandleCache.get(shape);
  return entry !== undefined && !entry.isDisposed ? entry.handle : undefined;
}

/** Explicitly release any cached Rust handle attached to `shape`. */
export function rustBrepReleaseShape(shape: object): boolean {
  const entry = shapeHandleCache.get(shape);
  if (entry === undefined) return false;
  shapeHandleCache.delete(shape);
  entry.dispose();
  return true;
}

/** Explicitly release a raw Rust B-Rep handle from the WASM arena. */
export function rustBrepFreeHandle(handle: bigint): KernelResult<boolean> {
  const loaded = requireBrepWasm();
  if (!loaded.ok) return loaded;
  return ok(loaded.value.mk_brep_free(handle) === 0);
}

/** Number of live retained B-Rep shapes currently in the WASM arena. */
export function rustBrepLiveCount(): KernelResult<number> {
  const loaded = requireBrepWasm();
  if (!loaded.ok) return loaded;
  return ok(loaded.value.mk_brep_live_count());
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

function decodeShapeEnvelope(blob: Uint8Array): RustBrepShape {
  const dv = new DataView(blob.buffer, blob.byteOffset, blob.byteLength);
  const handle = dv.getBigUint64(0, true);
  const fxbrLen = dv.getUint32(8, true);
  const shape = decodeFxbr(blob.subarray(16, 16 + fxbrLen));
  rustBrepAttachHandle(shape, handle);
  return shape;
}

function decodeEditEnvelope(blob: Uint8Array): RustBrepEditResult {
  const dv = new DataView(blob.buffer, blob.byteOffset, blob.byteLength);
  const handle = dv.getBigUint64(0, true);
  const fxbrLen = dv.getUint32(8, true);
  const provLen = dv.getUint32(12, true);
  const shape = decodeFxbr(blob.subarray(16, 16 + fxbrLen));
  rustBrepAttachHandle(shape, handle);
  const provText = textDecoder.decode(blob.subarray(16 + fxbrLen, 16 + fxbrLen + provLen));
  return { shape, provenance: JSON.parse(provText) as RustBrepProvenance };
}

function decodeChordEnvelope(blob: Uint8Array): RustBrepFaceChordSplit {
  const dv = new DataView(blob.buffer, blob.byteOffset, blob.byteLength);
  const handle = dv.getBigUint64(0, true);
  const fxbrLen = dv.getUint32(8, true);
  const f0 = dv.getUint32(12, true);
  const f1 = dv.getUint32(16, true);
  const shape = decodeFxbr(blob.subarray(24, 24 + fxbrLen));
  rustBrepAttachHandle(shape, handle);
  return { shape, faces: [f0, f1] };
}

function runWithShape<T>(
  shape: RustBrepShape,
  invoke: (wasm: ModelingKernelWasmExports, handle: bigint) => number,
  decode: (blob: Uint8Array) => T,
): KernelResult<RustBrepDomainOutcome<T>> {
  const loaded = requireBrepWasm();
  if (!loaded.ok) return loaded;
  const wasm = loaded.value;
  const h = ensureShapeHandle(wasm, shape);
  if (!h.ok) return h;
  const status = invoke(wasm, h.value);
  if (status < 0) return err(readKernelError(wasm));
  if (status === 1) return ok({ ok: false, error: readLastBlobDomainError(wasm) });
  return ok({ ok: true, value: decode(readLastBlobBytes(wasm)) });
}

// ---- 1. Wire, JSON & Operation Counters -------------------------------------

/** Strictly import FXBR v1 bytes into the Rust arena and return the decoded cached `RustBrepShape`. */
export function rustBrepImportFxbr(
  bytes: Uint8Array,
): KernelResult<RustBrepDomainOutcome<{ readonly handle: bigint; readonly shape: RustBrepShape }>> {
  const loaded = requireBrepWasm();
  if (!loaded.ok) return loaded;
  const wasm = loaded.value;
  const ptr = stageBytes(wasm, bytes);
  const status = wasm.mk_brep_import_fxbr(ptr, bytes.byteLength);
  if (status < 0) return err(readKernelError(wasm));
  if (status === 1) return ok({ ok: false, error: readLastBlobDomainError(wasm) });
  const handle = readU64Le(readLastBlobBytes(wasm));
  const shape = decodeFxbr(bytes);
  rustBrepAttachHandle(shape, handle);
  return ok({ ok: true, value: { handle, shape } });
}

/** Export a `RustBrepShape` from Rust as FXBR v1 bytes. */
export function rustBrepExportFxbr(shape: RustBrepShape): KernelResult<Uint8Array> {
  const loaded = requireBrepWasm();
  if (!loaded.ok) return loaded;
  const wasm = loaded.value;
  const h = ensureShapeHandle(wasm, shape);
  if (!h.ok) return h;
  const status = wasm.mk_brep_export_fxbr(h.value);
  if (status < 0) return err(readKernelError(wasm));
  return ok(readLastBlobBytes(wasm));
}

/** Strictly deserialize a canonical `forgeax-brep` v1 JSON document in Rust and cache its handle. */
export function rustBrepDeserializeJson(
  json: string,
): KernelResult<RustBrepDomainOutcome<RustBrepShape>> {
  const loaded = requireBrepWasm();
  if (!loaded.ok) return loaded;
  const wasm = loaded.value;
  const bytes = textEncoder.encode(json);
  const ptr = stageBytes(wasm, bytes);
  const status = wasm.mk_brep_deserialize_json(ptr, bytes.byteLength);
  if (status < 0) return err(readKernelError(wasm));
  if (status === 1) return ok({ ok: false, error: readLastBlobDomainError(wasm) });
  return ok({ ok: true, value: decodeShapeEnvelope(readLastBlobBytes(wasm)) });
}

/** Strictly serialize a `RustBrepShape` to canonical `-0`-preserving `forgeax-brep` v1 JSON in Rust. */
export function rustBrepSerializeJson(
  shape: RustBrepShape,
): KernelResult<RustBrepDomainOutcome<string>> {
  return runWithShape(
    shape,
    (wasm, h) => wasm.mk_brep_serialize_json(h),
    (blob) => textDecoder.decode(blob),
  );
}

/** Snapshot (and optionally reset) the 10 deterministic Rust B-Rep operation counters. */
export function rustBrepOpsSnapshot(reset = false): KernelResult<RustBrepOpCounts> {
  const loaded = requireBrepWasm();
  if (!loaded.ok) return loaded;
  const wasm = loaded.value;
  const status = wasm.mk_brep_ops_snapshot(reset ? 1 : 0);
  if (status < 0) return err(readKernelError(wasm));
  const raw = readLastBlobBytes(wasm);
  const f = new Float64Array(raw.buffer, raw.byteOffset, 10);
  return ok({
    segmentPairs: f[0] as number,
    segmentGaps: f[1] as number,
    surfaceEvals: f[2] as number,
    curveEvals: f[3] as number,
    quadratureEvals: f[4] as number,
    triangulations: f[5] as number,
    triangulationPoints: f[6] as number,
    vertexCalls: f[7] as number,
    vertexProbes: f[8] as number,
    finiteChecks: f[9] as number,
  });
}

// ---- 2. Structure, Validation & Measurement ---------------------------------

/** Check structural validity of a `RustBrepShape` in Rust. */
export function rustBrepStructureError(
  shape: RustBrepShape,
): KernelResult<RustBrepDomainOutcome<void>> {
  return runWithShape(
    shape,
    (wasm, h) => wasm.mk_brep_structure_error(h),
    () => undefined,
  );
}

/** Full structural, topological, and geometric validation of a `RustBrepShape` in Rust. */
export function rustBrepValidate(
  shape: RustBrepShape,
  options?: RustBrepValidationOptions,
): KernelResult<RustBrepValidationReport> {
  const loaded = requireBrepWasm();
  if (!loaded.ok) return loaded;
  const wasm = loaded.value;
  const h = ensureShapeHandle(wasm, shape);
  if (!h.ok) return h;
  const hasDensity = options?.density !== undefined ? 1 : 0;
  const density = options?.density ?? 0;
  const status = wasm.mk_brep_validate(h.value, hasDensity, density);
  if (status < 0) return err(readKernelError(wasm));
  return ok(JSON.parse(textDecoder.decode(readLastBlobBytes(wasm))) as RustBrepValidationReport);
}

function decodeShapeMeasurement(blob: Uint8Array): RustBrepMeasurement {
  const r = new FxbrReader(blob);
  const area = r.f64();
  const volume = r.f64();
  const hasCentroid = r.u32() !== 0;
  const nFaces = r.u32();
  const nShells = r.u32();
  r.skip(4);
  const rawCentroid = r.p3();
  const faces: RustBrepFaceMeasure[] = new Array(nFaces);
  for (let i = 0; i < nFaces; i++) faces[i] = { area: r.f64(), volume: r.f64() };
  const shells: RustBrepFaceMeasure[] = new Array(nShells);
  for (let i = 0; i < nShells; i++) shells[i] = { area: r.f64(), volume: r.f64() };
  return { area, volume, centroid: hasCentroid ? rawCentroid : null, faces, shells };
}

/** Exact closed-form area, divergence-theorem volume, and volume centroid in Rust. */
export function rustBrepMeasure(
  shape: RustBrepShape,
): KernelResult<RustBrepDomainOutcome<RustBrepMeasurement>> {
  return runWithShape(
    shape,
    (wasm, h) => wasm.mk_brep_measure(h, MEASURE_MODE_SHAPE, 0),
    decodeShapeMeasurement,
  );
}

/** Exact volume-only measurement (bit-equal to `rustBrepMeasure().volume`). */
export function rustBrepMeasureVolume(
  shape: RustBrepShape,
): KernelResult<RustBrepDomainOutcome<RustBrepVolumeMeasure>> {
  return runWithShape(
    shape,
    (wasm, h) => wasm.mk_brep_measure(h, MEASURE_MODE_VOLUME, 0),
    (blob) => {
      const r = new FxbrReader(blob);
      const volume = r.f64();
      const nShells = r.u32();
      r.skip(4);
      const shells: number[] = new Array(nShells);
      for (let i = 0; i < nShells; i++) shells[i] = r.f64();
      return { volume, shells };
    },
  );
}

/** Green-boundary exact measurement of a single trimmed face. */
export function rustBrepMeasureTrimmedFace(
  shape: RustBrepShape,
  faceIndex: number,
): KernelResult<RustBrepDomainOutcome<RustBrepTrimmedFaceMeasure>> {
  return runWithShape(
    shape,
    (wasm, h) => wasm.mk_brep_measure(h, MEASURE_MODE_TRIMMED_FACE, faceIndex >>> 0),
    (blob) => {
      const r = new FxbrReader(blob);
      return { area: r.f64(), volume: r.f64(), moment: r.p3() };
    },
  );
}

/** Oriented volume contribution of a single trimmed face. */
export function rustBrepMeasureTrimmedVolume(
  shape: RustBrepShape,
  faceIndex: number,
): KernelResult<RustBrepDomainOutcome<number>> {
  return runWithShape(
    shape,
    (wasm, h) => wasm.mk_brep_measure(h, MEASURE_MODE_TRIMMED_VOLUME, faceIndex >>> 0),
    (blob) => new FxbrReader(blob).f64(),
  );
}

// ---- 3. Select & Transform --------------------------------------------------

const SURFACE_KIND_IDS: Readonly<Record<RustBrepSurfaceKind, number>> = {
  plane: 0,
  cylinder: 1,
  sphere: 2,
  cone: 3,
  torus: 4,
  nurbs: 5,
};

function encodeSelectFlags(query: RustBrepFaceQuery): number {
  let flags = 0;
  if (query.label !== undefined) flags |= SELECT_FLAG_LABEL;
  if (query.labelPrefix !== undefined) flags |= SELECT_FLAG_LABEL_PREFIX;
  if (query.role !== undefined) flags |= SELECT_FLAG_ROLE;
  if (query.surface !== undefined) flags |= SELECT_FLAG_SURFACE;
  if (query.normal !== undefined) flags |= SELECT_FLAG_NORMAL;
  if (query.normal?.angle !== undefined) flags |= SELECT_FLAG_NORMAL_ANGLE;
  if (query.near !== undefined) flags |= SELECT_FLAG_NEAR;
  return flags;
}

function encodeSelectPayload(opId: number, query: RustBrepFaceQuery): Uint8Array {
  const labelBytes =
    query.label !== undefined ? textEncoder.encode(query.label) : new Uint8Array(0);
  const prefixBytes =
    query.labelPrefix !== undefined ? textEncoder.encode(query.labelPrefix) : new Uint8Array(0);
  const roleBytes = query.role !== undefined ? textEncoder.encode(query.role) : new Uint8Array(0);

  const w = new FxbrWriter(
    128 + labelBytes.byteLength + prefixBytes.byteLength + roleBytes.byteLength,
  );
  w.u32(opId);
  w.u32(encodeSelectFlags(query));
  w.u32(query.surface !== undefined ? SURFACE_KIND_IDS[query.surface] : 0);
  w.u32(labelBytes.byteLength);
  w.u32(prefixBytes.byteLength);
  w.u32(roleBytes.byteLength);
  w.p3(query.normal?.dir ?? [0, 0, 0]);
  w.f64(query.normal?.angle ?? 0);
  w.p3(query.near?.point ?? [0, 0, 0]);
  w.f64(query.near?.radius ?? 0);
  w.bytes(labelBytes);
  w.bytes(prefixBytes);
  w.bytes(roleBytes);
  return w.finish();
}

/** Select ascending face indices matching `query` in Rust. */
export function rustBrepSelectFaces(
  shape: RustBrepShape,
  query: RustBrepFaceQuery,
): KernelResult<RustBrepDomainOutcome<readonly number[]>> {
  const payload = encodeSelectPayload(SELECT_OP_FACES, query);
  return runWithShape(
    shape,
    (wasm, h) => wasm.mk_brep_select(h, stageBytes(wasm, payload), payload.byteLength),
    (blob) => {
      const u32 = new Uint32Array(blob.buffer, blob.byteOffset, blob.byteLength >> 2);
      return Array.from(u32);
    },
  );
}

/** Select a single unique face matching `query` in Rust. */
export function rustBrepSelectFace(
  shape: RustBrepShape,
  query: RustBrepFaceQuery,
): KernelResult<RustBrepDomainOutcome<number>> {
  const payload = encodeSelectPayload(SELECT_OP_FACE, query);
  return runWithShape(
    shape,
    (wasm, h) => wasm.mk_brep_select(h, stageBytes(wasm, payload), payload.byteLength),
    (blob) => new FxbrReader(blob).u32(),
  );
}

/** Evaluate a face's representative interior point and outward unit normal in Rust. */
export function rustBrepFaceReference(
  shape: RustBrepShape,
  faceIndex: number,
): KernelResult<RustBrepDomainOutcome<RustBrepFaceReference>> {
  const w = new FxbrWriter(8);
  w.u32(SELECT_OP_REFERENCE);
  w.u32(faceIndex >>> 0);
  const payload = w.finish();
  return runWithShape(
    shape,
    (wasm, h) => wasm.mk_brep_select(h, stageBytes(wasm, payload), payload.byteLength),
    (blob) => {
      const r = new FxbrReader(blob);
      return { point: r.p3(), normal: r.p3() };
    },
  );
}

/** Apply an exact rigid-body placement to a `RustBrepShape` in Rust. */
export function rustBrepTransformShape(
  shape: RustBrepShape,
  placement: RustBrepPlacement,
): KernelResult<RustBrepDomainOutcome<RustBrepShape>> {
  const w = new FxbrWriter(96);
  w.p3(placement.rot[0]);
  w.p3(placement.rot[1]);
  w.p3(placement.rot[2]);
  w.p3(placement.t);
  const payload = w.finish();
  return runWithShape(
    shape,
    (wasm, h) => wasm.mk_brep_transform(h, stageBytes(wasm, payload), payload.byteLength),
    decodeShapeEnvelope,
  );
}

// ---- 4. Exact Primitive Builders --------------------------------------------

function writeBuildHeader(w: FxbrWriter, options: RustBrepBuildOptions): void {
  let flags = 0;
  const labelBytes =
    options.label !== undefined ? textEncoder.encode(options.label) : new Uint8Array(0);
  const roleBytes =
    options.role !== undefined ? textEncoder.encode(options.role) : new Uint8Array(0);
  if (options.tol !== undefined) flags |= BUILD_FLAG_TOL;
  if (options.maxTol !== undefined) flags |= BUILD_FLAG_MAX_TOL;
  if (options.frame !== undefined) flags |= BUILD_FLAG_FRAME;
  if (options.label !== undefined) flags |= BUILD_FLAG_LABEL;
  if (options.role !== undefined) flags |= BUILD_FLAG_ROLE;

  w.u32(flags);
  w.u32(labelBytes.byteLength);
  w.u32(roleBytes.byteLength);
  w.u32(0);
  w.f64(options.tol ?? 0);
  w.f64(options.maxTol ?? 0);
  if (options.frame !== undefined) w.frame(options.frame);
  w.bytes(labelBytes);
  w.bytes(roleBytes);
  w.pad8();
}

function runBuild(
  opId: number,
  payload: Uint8Array,
): KernelResult<RustBrepDomainOutcome<RustBrepShape>> {
  const loaded = requireBrepWasm();
  if (!loaded.ok) return loaded;
  const wasm = loaded.value;
  const ptr = stageBytes(wasm, payload);
  const status = wasm.mk_brep_build(opId, ptr, payload.byteLength);
  if (status < 0) return err(readKernelError(wasm));
  if (status === 1) return ok({ ok: false, error: readLastBlobDomainError(wasm) });
  return ok({ ok: true, value: decodeShapeEnvelope(readLastBlobBytes(wasm)) });
}

export function rustBrepBuildBox(
  options: RustBrepBoxOptions,
): KernelResult<RustBrepDomainOutcome<RustBrepShape>> {
  const w = new FxbrWriter(192);
  writeBuildHeader(w, options);
  w.p3(options.size);
  return runBuild(BUILD_OP_BOX, w.finish());
}

export function rustBrepBuildCylinder(
  options: RustBrepCylinderOptions,
): KernelResult<RustBrepDomainOutcome<RustBrepShape>> {
  const w = new FxbrWriter(192);
  writeBuildHeader(w, options);
  w.f64(options.radius);
  w.f64(options.height);
  return runBuild(BUILD_OP_CYLINDER, w.finish());
}

export function rustBrepBuildCone(
  options: RustBrepConeOptions,
): KernelResult<RustBrepDomainOutcome<RustBrepShape>> {
  const w = new FxbrWriter(192);
  writeBuildHeader(w, options);
  w.f64(options.radius);
  w.f64(options.height);
  return runBuild(BUILD_OP_CONE, w.finish());
}

export function rustBrepBuildSphere(
  options: RustBrepSphereOptions,
): KernelResult<RustBrepDomainOutcome<RustBrepShape>> {
  const w = new FxbrWriter(192);
  writeBuildHeader(w, options);
  w.f64(options.radius);
  return runBuild(BUILD_OP_SPHERE, w.finish());
}

export function rustBrepBuildTorus(
  options: RustBrepTorusOptions,
): KernelResult<RustBrepDomainOutcome<RustBrepShape>> {
  const w = new FxbrWriter(192);
  writeBuildHeader(w, options);
  w.f64(options.major);
  w.f64(options.minor);
  return runBuild(BUILD_OP_TORUS, w.finish());
}

export function rustBrepBuildExtrude(
  options: RustBrepExtrudeOptions,
): KernelResult<RustBrepDomainOutcome<RustBrepShape>> {
  const holes = options.holes ?? [];
  const w = new FxbrWriter(256);
  writeBuildHeader(w, options);
  w.f64(options.depth);
  w.u32(options.profile.length);
  w.u32(holes.length);
  for (let i = 0; i < options.profile.length; i++) w.p2(options.profile[i] as RustBrepP2);
  for (let h = 0; h < holes.length; h++) {
    const hole = holes[h] as readonly RustBrepP2[];
    w.u32(hole.length);
    w.u32(0);
    for (let i = 0; i < hole.length; i++) w.p2(hole[i] as RustBrepP2);
  }
  return runBuild(BUILD_OP_EXTRUDE, w.finish());
}

export function rustBrepBuildRevolve(
  options: RustBrepRevolveOptions,
): KernelResult<RustBrepDomainOutcome<RustBrepShape>> {
  const w = new FxbrWriter(256);
  writeBuildHeader(w, options);
  w.u32(options.profile.length);
  w.u32(0);
  for (let i = 0; i < options.profile.length; i++) w.p2(options.profile[i] as RustBrepP2);
  return runBuild(BUILD_OP_REVOLVE, w.finish());
}

// ---- 5. Continuity, Feature Constraints & Diagnostic NURBS Patches ----------

function encodeContinuityFlags(options: RustBrepContinuityOptions | undefined): number {
  if (options === undefined) return 0;
  let flags = 0;
  if (options.gapTol !== undefined) flags |= CONT_FLAG_GAP_TOL;
  if (options.angleTol !== undefined) flags |= CONT_FLAG_ANGLE_TOL;
  if (options.curvatureTol !== undefined) flags |= CONT_FLAG_CURVATURE_TOL;
  if (options.samples !== undefined) flags |= CONT_FLAG_SAMPLES;
  return flags;
}

/** Measure exact cross-edge G0/G1/G2 continuity on a `RustBrepShape` in Rust. */
export function rustBrepMeasureContinuity(
  shape: RustBrepShape,
  options?: RustBrepContinuityOptions,
): KernelResult<RustBrepDomainOutcome<RustBrepContinuityReport>> {
  const w = new FxbrWriter(32);
  w.u32(encodeContinuityFlags(options));
  w.u32(options?.samples ?? 0);
  w.f64(options?.gapTol ?? 0);
  w.f64(options?.angleTol ?? 0);
  w.f64(options?.curvatureTol ?? 0);
  const payload = options === undefined ? new Uint8Array(0) : w.finish();
  return runWithShape(
    shape,
    (wasm, h) => wasm.mk_brep_continuity(h, stageBytes(wasm, payload), payload.byteLength),
    (blob) => JSON.parse(textDecoder.decode(blob)) as RustBrepContinuityReport,
  );
}

/** Derive feature constraints for a `RustBrepShape` in Rust. */
export function rustBrepDeriveFeatureConstraints(
  shape: RustBrepShape,
  options?: RustBrepContinuityOptions,
): KernelResult<RustBrepDomainOutcome<RustBrepFeatureConstraintSet>> {
  const w = new FxbrWriter(40);
  w.u32(CONSTRAINT_OP_DERIVE);
  w.u32(encodeContinuityFlags(options));
  w.u32(options?.samples ?? 0);
  w.u32(0);
  w.f64(options?.gapTol ?? 0);
  w.f64(options?.angleTol ?? 0);
  w.f64(options?.curvatureTol ?? 0);
  const payload = options === undefined ? new Uint8Array(0) : w.finish();
  return runWithShape(
    shape,
    (wasm, h) => wasm.mk_brep_feature_constraints(h, stageBytes(wasm, payload), payload.byteLength),
    (blob) => JSON.parse(textDecoder.decode(blob)) as RustBrepFeatureConstraintSet,
  );
}

/** Inspect feature constraints with counts by kind and origin in Rust. */
export function rustBrepInspectConstraints(
  shape: RustBrepShape,
): KernelResult<RustBrepDomainOutcome<RustBrepConstraintInspection>> {
  const w = new FxbrWriter(40);
  w.u32(CONSTRAINT_OP_INSPECT);
  w.u32(0);
  w.u32(0);
  w.u32(0);
  w.f64(0);
  w.f64(0);
  w.f64(0);
  const payload = w.finish();
  return runWithShape(
    shape,
    (wasm, h) => wasm.mk_brep_feature_constraints(h, stageBytes(wasm, payload), payload.byteLength),
    (blob) => JSON.parse(textDecoder.decode(blob)) as RustBrepConstraintInspection,
  );
}

function decodeShapeSurfacePatch(r: FxbrReader): {
  readonly face: number;
  readonly patch: RustBrepShapePatch;
} {
  const face = r.u32();
  const nameLen = r.u32();
  const nTrims = r.u32();
  r.skip(4);
  const name = r.utf8(nameLen);
  r.skipPad8();

  const degreeU = r.u32();
  const degreeV = r.u32();
  const nu = r.u32();
  const nv = r.u32();
  const kuLen = r.u32();
  const kvLen = r.u32();
  const hasWeights = r.u32() !== 0;
  r.skip(4);
  const points = readNurbsSurfaceGrid(r, nu, nv);
  const weights = hasWeights ? readNurbsWeightsGrid(r, nu, nv) : undefined;
  const knotsU: number[] = new Array(kuLen);
  for (let i = 0; i < kuLen; i++) knotsU[i] = r.f64();
  const knotsV: number[] = new Array(kvLen);
  for (let i = 0; i < kvLen; i++) knotsV[i] = r.f64();
  const surface: RustNurbsSurface =
    weights !== undefined
      ? { degreeU, degreeV, points, weights, knotsU, knotsV }
      : { degreeU, degreeV, points, knotsU, knotsV };

  const trims: RustBrepP2[][] = new Array(nTrims);
  for (let t = 0; t < nTrims; t++) {
    const nPts = r.u32();
    r.skip(4);
    const loop: RustBrepP2[] = new Array(nPts);
    for (let k = 0; k < nPts; k++) loop[k] = r.p2();
    trims[t] = loop;
  }
  const patch: RustBrepShapePatch = nTrims === 0 ? { name, surface } : { name, surface, trims };
  return { face, patch };
}

function decodeShapeSurfaces(blob: Uint8Array): RustBrepShapeSurfaces {
  const r = new FxbrReader(blob);
  const nPatches = r.u32();
  const nSkipped = r.u32();
  const surfaces: RustBrepShapePatch[] = new Array(nPatches);
  const faces: number[] = new Array(nPatches);
  for (let i = 0; i < nPatches; i++) {
    const item = decodeShapeSurfacePatch(r);
    surfaces[i] = item.patch;
    faces[i] = item.face;
  }
  const skipped: RustBrepSkippedFace[] = new Array(nSkipped);
  for (let i = 0; i < nSkipped; i++) {
    const face = r.u32();
    const reason = r.utf8(r.u32());
    r.skipPad8();
    skipped[i] = { face, reason };
  }
  return { surfaces, faces, skipped };
}

/** Convert analytic/NURBS faces of a `RustBrepShape` into normalized NURBS diagnostic patches in Rust. */
export function rustBrepShapeSurfaces(
  shape: RustBrepShape,
  options?: RustBrepShapeSurfacesOptions,
): KernelResult<RustBrepDomainOutcome<RustBrepShapeSurfaces>> {
  const arcDegrees = options?.arcDegrees ?? 0;
  return runWithShape(
    shape,
    (wasm, h) => wasm.mk_brep_shape_surfaces(h, arcDegrees >>> 0),
    decodeShapeSurfaces,
  );
}

// ---- 6. Direct B-Rep Edits --------------------------------------------------

function runEditOp(
  shape: RustBrepShape,
  opId: number,
  payload: Uint8Array,
): KernelResult<RustBrepDomainOutcome<RustBrepEditResult>> {
  return runWithShape(
    shape,
    (wasm, h) => wasm.mk_brep_edit(opId, h, stageBytes(wasm, payload), payload.byteLength),
    decodeEditEnvelope,
  );
}

export function rustBrepDeleteFaces(
  shape: RustBrepShape,
  faces: readonly number[],
): KernelResult<RustBrepDomainOutcome<RustBrepEditResult>> {
  const w = new FxbrWriter(4 + faces.length * 4);
  w.u32(faces.length);
  for (let i = 0; i < faces.length; i++) w.u32(faces[i] as number);
  return runEditOp(shape, EDIT_OP_DELETE_FACES, w.finish());
}

export function rustBrepMergeFaces(
  shape: RustBrepShape,
  faceA: number,
  faceB: number,
): KernelResult<RustBrepDomainOutcome<RustBrepEditResult>> {
  const w = new FxbrWriter(8);
  w.u32(faceA);
  w.u32(faceB);
  return runEditOp(shape, EDIT_OP_MERGE_FACES, w.finish());
}

export function rustBrepMergeEdges(
  shape: RustBrepShape,
  edgeA: number,
  edgeB: number,
): KernelResult<RustBrepDomainOutcome<RustBrepEditResult>> {
  const w = new FxbrWriter(8);
  w.u32(edgeA);
  w.u32(edgeB);
  return runEditOp(shape, EDIT_OP_MERGE_EDGES, w.finish());
}

export function rustBrepSplitEdge(
  shape: RustBrepShape,
  edge: number,
  t: number,
): KernelResult<RustBrepDomainOutcome<RustBrepEditResult>> {
  const w = new FxbrWriter(16);
  w.u32(edge);
  w.u32(0);
  w.f64(t);
  return runEditOp(shape, EDIT_OP_SPLIT_EDGE, w.finish());
}

export function rustBrepSplitFace(
  shape: RustBrepShape,
  face: number,
  options: RustBrepSplitFaceOptions,
): KernelResult<RustBrepDomainOutcome<RustBrepEditResult>> {
  const w = new FxbrWriter(16);
  w.u32(face);
  w.u32(options.axis === 'v' ? 1 : 0);
  w.f64(options.at);
  return runEditOp(shape, EDIT_OP_SPLIT_FACE, w.finish());
}

function collectReplacePCurves(
  pcurves: RustBrepReplaceFaceOptions['pcurves'],
): readonly (readonly [number, RustBrepPCurve])[] {
  if (pcurves === undefined) return [];
  if (pcurves instanceof Map) return Array.from(pcurves.entries());
  const entries = Object.entries(pcurves);
  return entries.map(([k, v]) => [Number(k), v as RustBrepPCurve] as const);
}

function writeReplacePCurveEntry(w: FxbrWriter, coedgeIdx: number, pc: RustBrepPCurve): void {
  w.u32(coedgeIdx);
  if (pc.kind === 'line') {
    w.u8(0);
    w.u8(0);
    w.i8(0);
    w.u8(0);
    w.p2(pc.o);
    w.p2(pc.d);
  } else if (pc.kind === 'circle') {
    w.u8(1);
    w.u8(0);
    w.i8(pc.dir);
    w.u8(0);
    w.p2(pc.c);
    w.f64(pc.r);
    w.f64(pc.phase);
  } else {
    const nc = pc.curve;
    w.u8(2);
    w.u8(nc.weights !== undefined ? 1 : 0);
    w.i8(0);
    w.u8(0);
    w.u32(nc.degree);
    w.u32(nc.points.length);
    w.u32(nc.knots.length);
    w.u32(0);
    writeNurbsCurvePayload(w, nc);
  }
}

export function rustBrepReplaceFace(
  shape: RustBrepShape,
  face: number,
  options: RustBrepReplaceFaceOptions,
): KernelResult<RustBrepDomainOutcome<RustBrepEditResult>> {
  const entries = collectReplacePCurves(options.pcurves);
  const w = new FxbrWriter(256);
  w.u32(face);
  w.u32(entries.length);
  writeSurfaceRecord(w, options.surface);
  for (let i = 0; i < entries.length; i++) {
    const pair = entries[i] as readonly [number, RustBrepPCurve];
    writeReplacePCurveEntry(w, pair[0], pair[1]);
  }
  return runEditOp(shape, EDIT_OP_REPLACE_FACE, w.finish());
}

export function rustBrepHoleLoops(
  shape: RustBrepShape,
  face: number,
): KernelResult<RustBrepDomainOutcome<readonly number[]>> {
  const w = new FxbrWriter(4);
  w.u32(face);
  const payload = w.finish();
  return runWithShape(
    shape,
    (wasm, h) =>
      wasm.mk_brep_edit(EDIT_OP_HOLE_LOOPS, h, stageBytes(wasm, payload), payload.byteLength),
    (blob) => Array.from(new Uint32Array(blob.buffer, blob.byteOffset, blob.byteLength >> 2)),
  );
}

export function rustBrepRemoveHole(
  shape: RustBrepShape,
  face: number,
  loopIndex: number,
): KernelResult<RustBrepDomainOutcome<RustBrepEditResult>> {
  const w = new FxbrWriter(8);
  w.u32(face);
  w.u32(loopIndex);
  return runEditOp(shape, EDIT_OP_REMOVE_HOLE, w.finish());
}

export function rustBrepSimplify(
  shape: RustBrepShape,
): KernelResult<RustBrepDomainOutcome<RustBrepEditResult>> {
  return runEditOp(shape, EDIT_OP_SIMPLIFY, new Uint8Array(0));
}

// ---- 7. Defect Detection & Healing ------------------------------------------

function encodeHealPayload(options?: RustBrepHealOptions): Uint8Array {
  if (options?.tol === undefined) return new Uint8Array(0);
  const w = new FxbrWriter(16);
  w.u32(1);
  w.u32(0);
  w.f64(options.tol);
  return w.finish();
}

export function rustBrepFindDefects(
  shape: RustBrepShape,
  options?: RustBrepHealOptions,
): KernelResult<RustBrepDomainOutcome<readonly RustBrepDefect[]>> {
  const payload = encodeHealPayload(options);
  return runWithShape(
    shape,
    (wasm, h) =>
      wasm.mk_brep_heal(HEAL_OP_FIND_DEFECTS, h, stageBytes(wasm, payload), payload.byteLength),
    (blob) => JSON.parse(textDecoder.decode(blob)) as RustBrepDefect[],
  );
}

export function rustBrepHeal(
  shape: RustBrepShape,
  options?: RustBrepHealOptions,
): KernelResult<RustBrepDomainOutcome<RustBrepHealResult>> {
  const payload = encodeHealPayload(options);
  return runWithShape(
    shape,
    (wasm, h) => wasm.mk_brep_heal(HEAL_OP_HEAL, h, stageBytes(wasm, payload), payload.byteLength),
    (blob) => {
      const dv = new DataView(blob.buffer, blob.byteOffset, blob.byteLength);
      const handle = dv.getBigUint64(0, true);
      const fxbrLen = dv.getUint32(8, true);
      const provLen = dv.getUint32(12, true);
      const reportLen = dv.getUint32(16, true);
      const shapeOut = decodeFxbr(blob.subarray(24, 24 + fxbrLen));
      rustBrepAttachHandle(shapeOut, handle);
      const provStart = 24 + fxbrLen;
      const reportStart = provStart + provLen;
      const provenance = JSON.parse(
        textDecoder.decode(blob.subarray(provStart, reportStart)),
      ) as RustBrepProvenance;
      const report = JSON.parse(
        textDecoder.decode(blob.subarray(reportStart, reportStart + reportLen)),
      ) as RustBrepHealReport;
      return { shape: shapeOut, provenance, report };
    },
  );
}

// ---- 8. Edge, Planar Polygon & Face-Chord Splits ----------------------------

export function rustBrepSplitEdgeAt(
  shape: RustBrepShape,
  edge: number,
  t: number,
): KernelResult<RustBrepDomainOutcome<RustBrepEdgeSplit>> {
  const w = new FxbrWriter(16);
  w.u32(edge);
  w.u32(0);
  w.f64(t);
  const payload = w.finish();
  return runWithShape(
    shape,
    (wasm, h) =>
      wasm.mk_brep_split(SPLIT_OP_EDGE_AT, h, stageBytes(wasm, payload), payload.byteLength),
    (blob) => {
      const dv = new DataView(blob.buffer, blob.byteOffset, blob.byteLength);
      const handle = dv.getBigUint64(0, true);
      const fxbrLen = dv.getUint32(8, true);
      const vertex = dv.getUint32(12, true);
      const out = decodeFxbr(blob.subarray(16, 16 + fxbrLen));
      rustBrepAttachHandle(out, handle);
      return { shape: out, vertex };
    },
  );
}

export function rustBrepSplitPlanarPolygon(
  poly: readonly RustBrepP3[],
  i: number,
  j: number,
  tol: number,
): KernelResult<RustBrepDomainOutcome<RustBrepPlanarSplit>> {
  const loaded = requireBrepWasm();
  if (!loaded.ok) return loaded;
  const wasm = loaded.value;
  const w = new FxbrWriter(24 + poly.length * 24);
  w.u32(poly.length);
  w.u32(i);
  w.u32(j);
  w.u32(0);
  w.f64(tol);
  for (let k = 0; k < poly.length; k++) w.p3(poly[k] as RustBrepP3);
  const payload = w.finish();
  const status = wasm.mk_brep_split(
    SPLIT_OP_PLANAR_POLYGON,
    0n,
    stageBytes(wasm, payload),
    payload.byteLength,
  );
  if (status < 0) return err(readKernelError(wasm));
  if (status === 1) return ok({ ok: false, error: readLastBlobDomainError(wasm) });
  const r = new FxbrReader(readLastBlobBytes(wasm));
  const nFirst = r.u32();
  const nSecond = r.u32();
  const first: RustBrepP3[] = new Array(nFirst);
  for (let k = 0; k < nFirst; k++) first[k] = r.p3();
  const second: RustBrepP3[] = new Array(nSecond);
  for (let k = 0; k < nSecond; k++) second[k] = r.p3();
  return ok({ ok: true, value: { first, second } });
}

export function rustBrepBoundarySites(
  shape: RustBrepShape,
  faceIndex: number,
  section: RustBrepSectionLine,
): KernelResult<RustBrepDomainOutcome<readonly [RustBrepEdgeSite, RustBrepEdgeSite]>> {
  const w = new FxbrWriter(56);
  w.u32(faceIndex);
  w.u32(0);
  w.p3(section.o);
  w.p3(section.d);
  const payload = w.finish();
  return runWithShape(
    shape,
    (wasm, h) =>
      wasm.mk_brep_split(SPLIT_OP_BOUNDARY_SITES, h, stageBytes(wasm, payload), payload.byteLength),
    (blob) => {
      const r = new FxbrReader(blob);
      const edge0 = r.u32();
      const edge1 = r.u32();
      const t0 = r.f64();
      const t1 = r.f64();
      return [
        { edge: edge0, t: t0 },
        { edge: edge1, t: t1 },
      ];
    },
  );
}

export function rustBrepSplitFaceAlongChord(
  shape: RustBrepShape,
  faceIndex: number,
  a: RustBrepEdgeSite,
  c: RustBrepEdgeSite,
): KernelResult<RustBrepDomainOutcome<RustBrepFaceChordSplit>> {
  const w = new FxbrWriter(32);
  w.u32(faceIndex);
  w.u32(a.edge);
  w.u32(c.edge);
  w.u32(0);
  w.f64(a.t);
  w.f64(c.t);
  const payload = w.finish();
  return runWithShape(
    shape,
    (wasm, h) =>
      wasm.mk_brep_split(
        SPLIT_OP_FACE_ALONG_CHORD,
        h,
        stageBytes(wasm, payload),
        payload.byteLength,
      ),
    decodeChordEnvelope,
  );
}

export function rustBrepSplitFaceAtVertices(
  shape: RustBrepShape,
  faceIndex: number,
  va: number,
  vb: number,
): KernelResult<RustBrepDomainOutcome<RustBrepFaceChordSplit>> {
  const w = new FxbrWriter(16);
  w.u32(faceIndex);
  w.u32(va);
  w.u32(vb);
  w.u32(0);
  const payload = w.finish();
  return runWithShape(
    shape,
    (wasm, h) =>
      wasm.mk_brep_split(
        SPLIT_OP_FACE_AT_VERTICES,
        h,
        stageBytes(wasm, payload),
        payload.byteLength,
      ),
    decodeChordEnvelope,
  );
}
