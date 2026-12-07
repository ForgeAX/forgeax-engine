import type { ModelingKernelWasmExports } from '@forgeax/modeling-kernel-wasm';
import {
  decodeFxbr,
  encodeFxbr,
  type RustBrepCurve,
  type RustBrepDomainOutcome,
  type RustBrepErrorPayload,
  type RustBrepFrame,
  type RustBrepP2,
  type RustBrepP3,
  type RustBrepShape,
  type RustBrepSurface,
  rustBrepAttachHandle,
  rustBrepGetCachedHandle,
} from './brep';
import { RustEditMesh } from './edit-mesh';
import { BinReader, BinWriter, requireWasm, textDecoder, textEncoder } from './ffi-codec';
import { getNativeModelingExtensionRegistry } from './native-host';
import type { RustNurbsCurve, RustNurbsSurface } from './nurbs';
import {
  invokeModelingRpc,
  invokeModelingRpcRaw,
  MODELING_EXTENSION_NAME,
  prependU32,
  prependU64,
  WireEncoder,
} from './protocol';
import type { RustFxemNames } from './query-export';
import { err, KernelError, type KernelResult, ok } from './result';

// ---- Wire Constants (matched with kernel-protocol/src/rpc/brep_ops.rs) ------

const BOOLEAN_OP_UNION = 0;
const BOOLEAN_OP_DIFFERENCE = 1;
const BOOLEAN_OP_INTERSECT = 2;

const HOUSING_FLAG_LABEL = 1 << 0;

const PATTERN_OP_LINEAR = 0;
const PATTERN_OP_CIRCULAR = 1;
const PATTERN_OP_MIRROR_PAIR = 2;
const PATTERN_OP_APPLY = 3;
const PATTERN_CIRCULAR_FLAG_SWEEP = 1 << 0;

const FILLET_BUILD_OP_BOX = 0;
const FILLET_BUILD_OP_CYLINDER = 1;
const FILLET_BUILD_OP_PRISM = 2;

const COMMON_FLAG_TOL = 1 << 0;
const COMMON_FLAG_MAX_TOL = 1 << 1;
const COMMON_FLAG_LABEL = 1 << 2;

const SHELL_FLAG_TOL = 1 << 0;
const SHELL_FLAG_MAX_TOL = 1 << 1;
const SHELL_FLAG_FRAME = 1 << 2;
const SHELL_FLAG_LABEL = 1 << 3;
const SHELL_FLAG_ROLE = 1 << 4;

const EDGE_BLEND_OP_FILLET_EDGE = 0;
const EDGE_BLEND_OP_CHAMFER_EDGE = 1;
const EDGE_BLEND_OP_FILLET_BETWEEN = 2;
const EDGE_BLEND_OP_CHAMFER_BETWEEN = 3;
const EDGE_BLEND_OP_SECTION_OF = 4;
const EDGE_BLEND_OP_OFFSET_SURFACE = 5;

const SOLID_OP_DRAFTED_PRISM = 0;
const SOLID_OP_REVOLVE_SHELL = 1;
const SOLID_OP_PIPE_ELBOW = 2;
const SOLID_OP_TUB = 3;
const SOLID_OP_LOFT = 4;
const SOLID_OP_SWEEP = 5;
const SOLID_OP_REVOLVE_PROFILE = 6;
const SOLID_OP_RAIL_SHELL = 7;
const SOLID_OP_RING_TRIM_CURVE = 8;
const SOLID_OP_FIT_RING_U_CURVE = 9;

const LOFT_FLAG_TOL = 1 << 0;
const LOFT_FLAG_MAX_TOL = 1 << 1;
const LOFT_FLAG_LABEL = 1 << 2;
const LOFT_FLAG_ROLE = 1 << 3;
const LOFT_FLAG_MODE = 1 << 4;
const LOFT_FLAG_SAMPLES = 1 << 5;

const SWEEP_FLAG_TOL = 1 << 0;
const SWEEP_FLAG_MAX_TOL = 1 << 1;
const SWEEP_FLAG_LABEL = 1 << 2;
const SWEEP_FLAG_ROLE = 1 << 3;
const SWEEP_FLAG_RANGE = 1 << 4;
const SWEEP_FLAG_STATIONS = 1 << 5;
const SWEEP_FLAG_FIT_TOL = 1 << 6;
const SWEEP_FLAG_TWIST = 1 << 7;
const SWEEP_FLAG_X_HINT = 1 << 8;

const REVOLVE_PROF_FLAG_TOL = 1 << 0;
const REVOLVE_PROF_FLAG_MAX_TOL = 1 << 1;
const REVOLVE_PROF_FLAG_FRAME = 1 << 2;
const REVOLVE_PROF_FLAG_LABEL = 1 << 3;
const REVOLVE_PROF_FLAG_ROLE = 1 << 4;
const REVOLVE_PROF_FLAG_ANGLE = 1 << 5;

const RAIL_FLAG_TOL = 1 << 0;
const RAIL_FLAG_MAX_TOL = 1 << 1;
const RAIL_FLAG_ROLE = 1 << 2;
const RAIL_FLAG_CLOSED = 1 << 3;

const TRIMMED_FLAG_CHORD = 1 << 0;
const TRIMMED_FLAG_MIN_ANGLE = 1 << 1;
const TRIMMED_FLAG_SPACING = 1 << 2;

const TESS_FLAG_ANGLE = 1 << 0;
const TESS_FLAG_CHORD = 1 << 1;
const TESS_FLAG_CREASE = 1 << 2;
const TESS_FLAG_UV = 1 << 3;
const TESS_FLAG_UV_GUTTER = 1 << 4;

const COLLIDER_FLAG_ANGLE = 1 << 0;
const COLLIDER_FLAG_CHORD = 1 << 1;

// ---- Shared Domain Types ----------------------------------------------------

export type RustBrepBooleanOp = 'union' | 'difference' | 'intersect';

export interface RustBrepHousingOptions {
  readonly size: RustBrepP3;
  readonly bossX: number;
  readonly bossRadius: number;
  readonly bossHeight: number;
  readonly boreRadius: number;
  readonly label?: string;
}

export interface RustBrepPatternLine {
  readonly origin: RustBrepP3;
  readonly direction: RustBrepP3;
}

export interface RustBrepLinearPatternOptions {
  readonly direction: RustBrepP3;
  readonly spacing: number;
  readonly count: number;
}

export interface RustBrepCircularPatternOptions {
  readonly axis: RustBrepPatternLine;
  readonly count: number;
  readonly sweep?: number;
}

export interface RustBrepCommonTolLabel {
  readonly tol?: number;
  readonly maxTol?: number;
  readonly label?: string;
}

export interface RustBrepFilletBoxOptions extends RustBrepCommonTolLabel {
  readonly size: RustBrepP3;
  readonly radius: number;
}

export interface RustBrepFilletCylinderOptions extends RustBrepCommonTolLabel {
  readonly radius: number;
  readonly height: number;
  readonly fillet: number;
}

export interface RustBrepFilletPrismOptions extends RustBrepCommonTolLabel {
  readonly profile: readonly RustBrepP2[];
  readonly height: number;
  readonly radii: readonly number[];
}

export type RustBrepBlendFamily = 'extrusion' | 'revolution';

export interface RustBrepBlendSide {
  readonly surface: RustBrepSurface;
  readonly reversed: boolean;
  readonly inward: RustBrepP3;
}

export type RustBrepElement2 =
  | { readonly kind: 'line'; readonly p: RustBrepP2; readonly n: RustBrepP2 }
  | { readonly kind: 'arc'; readonly c: RustBrepP2; readonly r: number; readonly sign: 1 | -1 };

export interface RustBrepBlendSection {
  readonly family: RustBrepBlendFamily;
  readonly origin: RustBrepP3;
  readonly axis: RustBrepP3;
  readonly x: RustBrepP3;
  readonly y: RustBrepP3;
  readonly edge: RustBrepCurve;
  readonly a: RustBrepElement2;
  readonly b: RustBrepElement2;
  readonly ta: RustBrepP2;
  readonly tb: RustBrepP2;
  readonly at: RustBrepP2;
}

export interface RustBrepEdgeBlend {
  readonly family: RustBrepBlendFamily;
  readonly convex: boolean;
  readonly surface: RustBrepSurface;
  readonly reversed: boolean;
  readonly spine?: RustBrepCurve;
  readonly contactA: RustBrepCurve;
  readonly contactB: RustBrepCurve;
  readonly section: RustBrepBlendSection;
  readonly center: RustBrepP2;
  readonly a: RustBrepP2;
  readonly b: RustBrepP2;
}

export interface RustBrepDraftedPrismOptions extends RustBrepCommonTolLabel {
  readonly profile: readonly RustBrepP2[];
  readonly height: number;
  readonly angle: number;
}

export interface RustBrepRevolveShellOptions extends RustBrepCommonTolLabel {
  readonly profile: readonly RustBrepP2[];
  readonly thickness: number;
  readonly frame?: RustBrepFrame;
  readonly role?: string;
}

export interface RustBrepPipeElbowOptions extends RustBrepCommonTolLabel {
  readonly bend: number;
  readonly outer: number;
  readonly inner: number;
  readonly leg: number;
}

export interface RustBrepTubOptions extends RustBrepCommonTolLabel {
  readonly outer: readonly [number, number, number, number];
  readonly height: number;
  readonly walls: readonly [number, number, number, number];
  readonly floor: number;
}

export type RustBrepLoftMode = 'ruled' | 'smooth';

export interface RustBrepLoftSection {
  readonly profile: readonly RustBrepP2[];
  readonly holes?: readonly (readonly RustBrepP2[])[];
  readonly frame: RustBrepFrame;
}

export interface RustBrepLoftOptions extends RustBrepCommonTolLabel {
  readonly sections: readonly RustBrepLoftSection[];
  readonly mode?: RustBrepLoftMode;
  readonly samples?: number;
  readonly role?: string;
}

export interface RustBrepSweepOptions extends RustBrepCommonTolLabel {
  readonly profile: readonly RustBrepP2[];
  readonly holes?: readonly (readonly RustBrepP2[])[];
  readonly path: RustBrepCurve;
  readonly range?: readonly [number, number];
  readonly stations?: number;
  readonly fitTolerance?: number;
  readonly twist?: number;
  readonly xHint?: RustBrepP3;
  readonly role?: string;
}

export type RustBrepProfileSegment =
  | { readonly kind: 'line'; readonly to: RustBrepP2 }
  | {
      readonly kind: 'arc';
      readonly to: RustBrepP2;
      readonly center: RustBrepP2;
      readonly ccw?: boolean;
    }
  | { readonly kind: 'nurbs'; readonly to: RustBrepP2; readonly curve: RustNurbsCurve };

export interface RustBrepRevolveProfileOptions extends RustBrepCommonTolLabel {
  readonly start: RustBrepP2;
  readonly segments: readonly RustBrepProfileSegment[];
  readonly angle?: number;
  readonly frame?: RustBrepFrame;
  readonly role?: string;
}

export interface RustBrepRailShellOptions {
  readonly size: number;
  readonly tol?: number;
  readonly maxTol?: number;
  readonly stationProfiles: readonly (readonly (readonly RustBrepP3[])[])[];
  readonly startFrame: RustBrepFrame;
  readonly endFrame: RustBrepFrame;
  readonly stationParams: readonly number[];
  readonly pathDegree: number;
  readonly closed: boolean;
  readonly label: string;
  readonly role?: string;
}

export type RustBrepCdtFailure =
  | 'duplicate-point'
  | 'point-outside'
  | 'point-on-constraint'
  | 'vertex-on-segment'
  | 'segments-cross'
  | 'recovery-limit'
  | 'point-cap';

export interface RustBrepCdtError {
  readonly reason: RustBrepCdtFailure;
  readonly at: number;
}

export type RustBrepCdtOutcome =
  | { readonly ok: true; readonly value: readonly (readonly [number, number, number])[] }
  | { readonly ok: false; readonly error: RustBrepCdtError };

export interface RustBrepTrimRing {
  readonly uv: readonly RustBrepP2[];
  readonly ids: readonly number[];
}

export interface RustBrepTrimmedOptions {
  readonly angle: number;
  readonly chord?: number;
  readonly maxPoints: number;
  readonly minAngle?: number;
  readonly spacing?: number;
}

export interface RustBrepTrimmedTriangulation {
  readonly interior: readonly RustBrepP2[];
  readonly triangles: readonly (readonly [number, number, number])[];
}

export type RustBrepTrimmedFailure =
  | { readonly reason: RustBrepCdtFailure; readonly point: number }
  | { readonly reason: 'non-finite-metric' | 'empty-region' };

export type RustBrepTrimmedOutcome =
  | { readonly ok: true; readonly value: RustBrepTrimmedTriangulation }
  | { readonly ok: false; readonly error: RustBrepTrimmedFailure };

export interface RustBrepUvOptions {
  readonly zones?: Readonly<Record<string, readonly [number, number]>>;
  readonly gutter?: number;
}

export interface RustBrepTessellateOptions {
  readonly angle?: number;
  readonly chord?: number;
  readonly crease?: number;
  readonly uv?: RustBrepUvOptions;
}

export interface RustBrepTessellateSampledResult {
  readonly fxem: Uint8Array;
  readonly samples: ReadonlyMap<number, readonly number[]>;
  readonly owner: readonly number[];
}

export interface RustBrepTessellateMeshResult {
  readonly mesh: RustEditMesh;
  readonly names: RustFxemNames;
  readonly samples: ReadonlyMap<number, readonly number[]>;
  readonly owner: readonly number[];
}

export interface RustBrepColliderFitOptions {
  readonly angle?: number;
  readonly chord?: number;
}

export type RustBrepColliderCandidate =
  | {
      readonly kind: 'box';
      readonly center: RustBrepP3;
      readonly half: RustBrepP3;
      readonly volumeRatio: number;
      readonly maxDeviation: number;
    }
  | {
      readonly kind: 'sphere';
      readonly center: RustBrepP3;
      readonly radius: number;
      readonly volumeRatio: number;
      readonly maxDeviation: number;
    }
  | {
      readonly kind: 'capsule';
      readonly center: RustBrepP3;
      readonly axis: 0 | 1 | 2;
      readonly radius: number;
      readonly halfLength: number;
      readonly volumeRatio: number;
      readonly maxDeviation: number;
    }
  | {
      readonly kind: 'convex-hull';
      readonly faces: number;
      readonly volumeRatio: number;
    };

export interface RustBrepColliderFitReport {
  readonly shapeVolume: number;
  readonly sampleCount: number;
  readonly candidates: readonly RustBrepColliderCandidate[];
}

// ---- Low-Level WASM Staging & Binary Writer / Reader ------------------------

function decodeDomainError(bytes: Uint8Array): RustBrepErrorPayload {
  return JSON.parse(textDecoder.decode(bytes)) as RustBrepErrorPayload;
}

function readU64Le(bytes: Uint8Array, offset = 0): bigint {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return dv.getBigUint64(offset, true);
}

function ensureShapeHandle(shape: RustBrepShape): KernelResult<bigint> {
  const cached = rustBrepGetCachedHandle(shape);
  if (cached !== undefined) return ok(cached);
  const res = invokeModelingRpc('rpc.brep.import_fxbr_unchecked', encodeFxbr(shape));
  if (!res.ok) return res;
  const handle = readU64Le(res.value.bytes);
  rustBrepAttachHandle(shape, handle);
  return ok(handle);
}

function ensureWasmShapeHandle(
  wasm: ModelingKernelWasmExports,
  shape: RustBrepShape,
): KernelResult<{ readonly handle: bigint; readonly temporary: boolean }> {
  const nativeActive = getNativeModelingExtensionRegistry()?.has(MODELING_EXTENSION_NAME) === true;
  if (!nativeActive) {
    const cached = rustBrepGetCachedHandle(shape);
    if (cached !== undefined) return ok({ handle: cached, temporary: false });
  }
  const res = invokeModelingRpc('rpc.brep.import_fxbr_unchecked', encodeFxbr(shape), wasm);
  if (!res.ok) return res;
  const handle = readU64Le(res.value.bytes);
  if (!nativeActive) rustBrepAttachHandle(shape, handle);
  return ok({ handle, temporary: nativeActive });
}

function decodeShapeEnvelope(blob: Uint8Array): RustBrepShape {
  const dv = new DataView(blob.buffer, blob.byteOffset, blob.byteLength);
  const handle = dv.getBigUint64(0, true);
  const fxbrLen = dv.getUint32(8, true);
  const shape = decodeFxbr(blob.subarray(16, 16 + fxbrLen));
  rustBrepAttachHandle(shape, handle);
  return shape;
}

function decodeShapeListEnvelope(blob: Uint8Array): readonly RustBrepShape[] {
  const r = new BinReader(blob);
  const count = r.u32();
  r.skip(4);
  const shapes: RustBrepShape[] = new Array(count);
  for (let i = 0; i < count; i++) {
    const handle = r.u64();
    const fxbrLen = r.u32();
    r.skip(4);
    const fxbr = r.slice(fxbrLen);
    r.skipPad8();
    const shape = decodeFxbr(fxbr);
    rustBrepAttachHandle(shape, handle);
    shapes[i] = shape;
  }
  return shapes;
}

function invokeOp<T>(
  method: `rpc.brep_op.${string}`,
  payload: Uint8Array,
  decode: (blob: Uint8Array) => T,
): KernelResult<RustBrepDomainOutcome<T>> {
  const res = invokeModelingRpc(method, payload);
  if (!res.ok) return res;
  if (res.value.status === 1) return ok({ ok: false, error: decodeDomainError(res.value.bytes) });
  return ok({ ok: true, value: decode(res.value.bytes) });
}

function invokeWithShape<T>(
  shape: RustBrepShape,
  method: `rpc.brep_op.${string}`,
  buildPayload: (handle: bigint) => Uint8Array,
  decode: (blob: Uint8Array) => T,
): KernelResult<RustBrepDomainOutcome<T>> {
  const h = ensureShapeHandle(shape);
  if (!h.ok) return h;
  return invokeOp(method, buildPayload(h.value), decode);
}

// ---- Shared Geometry Record Codecs ------------------------------------------

function writeNurbsCurveBody(w: BinWriter, nc: RustNurbsCurve): void {
  for (let i = 0; i < nc.points.length; i++) w.p3(nc.points[i] as RustBrepP3);
  if (nc.weights !== undefined) {
    for (let i = 0; i < nc.weights.length; i++) w.f64(nc.weights[i] as number);
  }
  for (let i = 0; i < nc.knots.length; i++) w.f64(nc.knots[i] as number);
}

function readNurbsCurveBody(
  r: BinReader,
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

function readStandaloneNurbsCurve(r: BinReader): RustNurbsCurve {
  const degree = r.u32();
  const hasWeights = r.u32() !== 0;
  const pointCount = r.u32();
  const knotCount = r.u32();
  return readNurbsCurveBody(r, degree, hasWeights, pointCount, knotCount);
}

function writeCurveRecord(w: BinWriter, curve: RustBrepCurve): void {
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
      writeNurbsCurveBody(w, nc);
    }
  }
}

function readCurveRecord(r: BinReader): RustBrepCurve {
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
      return { kind: 'nurbs', curve: readNurbsCurveBody(r, aux, flags === 1, nPts, nKnots) };
    }
    default:
      throw new Error(`brep-ops: unknown curve tag ${tag}`);
  }
}

function writeNurbsSurfaceRecord(w: BinWriter, ns: RustNurbsSurface): void {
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

function readNurbsSurfaceGrid(r: BinReader, nu: number, nv: number): [number, number, number][][] {
  const points: [number, number, number][][] = new Array(nu);
  for (let i = 0; i < nu; i++) {
    const row: [number, number, number][] = new Array(nv);
    for (let j = 0; j < nv; j++) row[j] = r.p3();
    points[i] = row;
  }
  return points;
}

function readNurbsWeightsGrid(r: BinReader, nu: number, nv: number): number[][] {
  const weights: number[][] = new Array(nu);
  for (let i = 0; i < nu; i++) {
    const row: number[] = new Array(nv);
    for (let j = 0; j < nv; j++) row[j] = r.f64();
    weights[i] = row;
  }
  return weights;
}

function readNurbsSurfaceRecord(
  r: BinReader,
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

function writeSurfaceRecord(w: BinWriter, surface: RustBrepSurface): void {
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
      writeNurbsSurfaceRecord(w, surface.surface);
  }
}

function readSurfaceRecord(r: BinReader): RustBrepSurface {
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
      return { kind: 'nurbs', surface: readNurbsSurfaceRecord(r, aux, flags === 1) };
    default:
      throw new Error(`brep-ops: unknown surface tag ${tag}`);
  }
}

function writeCommonTolLabel(w: BinWriter, options: RustBrepCommonTolLabel): void {
  let flags = 0;
  const labelBytes =
    options.label !== undefined ? textEncoder.encode(options.label) : new Uint8Array(0);
  if (options.tol !== undefined) flags |= COMMON_FLAG_TOL;
  if (options.maxTol !== undefined) flags |= COMMON_FLAG_MAX_TOL;
  if (options.label !== undefined) flags |= COMMON_FLAG_LABEL;
  w.u32(flags);
  w.u32(labelBytes.byteLength);
  w.f64(options.tol ?? 0);
  w.f64(options.maxTol ?? 0);
  w.bytes(labelBytes);
  w.pad8();
}

function writeHoleRings2d(w: BinWriter, holes: readonly (readonly RustBrepP2[])[]): void {
  for (let h = 0; h < holes.length; h++) {
    const ring = holes[h] as readonly RustBrepP2[];
    w.u32(ring.length);
    w.u32(0);
    for (let i = 0; i < ring.length; i++) w.p2(ring[i] as RustBrepP2);
  }
}

function booleanOpTag(op: RustBrepBooleanOp): number {
  if (op === 'union') return BOOLEAN_OP_UNION;
  if (op === 'difference') return BOOLEAN_OP_DIFFERENCE;
  return BOOLEAN_OP_INTERSECT;
}

// ---- 1. Booleans, Housing & Patterns ----------------------------------------

/** Exact solid boolean (`union`, `difference`, `intersect`) between two retained B-Rep shapes. */
export function rustBrepBooleanSolids(
  a: RustBrepShape,
  b: RustBrepShape,
  op: RustBrepBooleanOp,
): KernelResult<RustBrepDomainOutcome<RustBrepShape>> {
  const ha = ensureShapeHandle(a);
  if (!ha.ok) return ha;
  const hb = ensureShapeHandle(b);
  if (!hb.ok) return hb;
  const payload = new WireEncoder(20).u64(ha.value).u64(hb.value).u32(booleanOpTag(op)).finish();
  return invokeOp('rpc.brep_op.boolean', payload, decodeShapeEnvelope);
}

/** Exact rectangular housing with unioned cylindrical boss and subtracted through-bore. */
export function rustBrepHousing(
  options: RustBrepHousingOptions,
): KernelResult<RustBrepDomainOutcome<RustBrepShape>> {
  const labelBytes =
    options.label !== undefined ? textEncoder.encode(options.label) : new Uint8Array(0);
  const w = new BinWriter(72 + labelBytes.byteLength);
  w.u32(options.label !== undefined ? HOUSING_FLAG_LABEL : 0);
  w.u32(labelBytes.byteLength);
  w.p3(options.size);
  w.f64(options.bossX);
  w.f64(options.bossRadius);
  w.f64(options.bossHeight);
  w.f64(options.boreRadius);
  w.bytes(labelBytes);
  return invokeOp('rpc.brep_op.housing', w.finish(), decodeShapeEnvelope);
}

/** Generate `count` linearly spaced exact copies of `tool` (copy 0 is `tool`). */
export function rustBrepLinearPattern(
  tool: RustBrepShape,
  options: RustBrepLinearPatternOptions,
): KernelResult<RustBrepDomainOutcome<readonly RustBrepShape[]>> {
  const w = new BinWriter(40);
  w.u32(options.count);
  w.u32(0);
  w.p3(options.direction);
  w.f64(options.spacing);
  const payload = w.finish();
  return invokeWithShape(
    tool,
    'rpc.brep_op.pattern',
    (h) => prependU32(PATTERN_OP_LINEAR, prependU64(h, payload)),
    decodeShapeListEnvelope,
  );
}

/** Generate `count` circularly rotated exact copies of `tool` around `axis`. */
export function rustBrepCircularPattern(
  tool: RustBrepShape,
  options: RustBrepCircularPatternOptions,
): KernelResult<RustBrepDomainOutcome<readonly RustBrepShape[]>> {
  const w = new BinWriter(64);
  w.u32(options.sweep !== undefined ? PATTERN_CIRCULAR_FLAG_SWEEP : 0);
  w.u32(options.count);
  w.p3(options.axis.origin);
  w.p3(options.axis.direction);
  w.f64(options.sweep ?? 0);
  const payload = w.finish();
  return invokeWithShape(
    tool,
    'rpc.brep_op.pattern',
    (h) => prependU32(PATTERN_OP_CIRCULAR, prependU64(h, payload)),
    decodeShapeListEnvelope,
  );
}

/** Generate `[tool, halfTurn(tool)]` around `line`. */
export function rustBrepMirrorPair(
  tool: RustBrepShape,
  line: RustBrepPatternLine,
): KernelResult<RustBrepDomainOutcome<readonly RustBrepShape[]>> {
  const w = new BinWriter(48);
  w.p3(line.origin);
  w.p3(line.direction);
  const payload = w.finish();
  return invokeWithShape(
    tool,
    'rpc.brep_op.pattern',
    (h) => prependU32(PATTERN_OP_MIRROR_PAIR, prependU64(h, payload)),
    decodeShapeListEnvelope,
  );
}

/** Apply a sequence of tool copies to `base` using `op` (`union`, `difference`, `intersect`). */
export function rustBrepApplyPattern(
  base: RustBrepShape,
  tools: readonly RustBrepShape[],
  op: RustBrepBooleanOp,
): KernelResult<RustBrepDomainOutcome<RustBrepShape>> {
  const hBase = ensureShapeHandle(base);
  if (!hBase.ok) return hBase;
  const w = new BinWriter(8 + tools.length * 8);
  w.u32(booleanOpTag(op));
  w.u32(tools.length);
  for (let i = 0; i < tools.length; i++) {
    const ht = ensureShapeHandle(tools[i] as RustBrepShape);
    if (!ht.ok) return ht;
    w.u64(ht.value);
  }
  return invokeOp(
    'rpc.brep_op.pattern',
    prependU32(PATTERN_OP_APPLY, prependU64(hBase.value, w.finish())),
    decodeShapeEnvelope,
  );
}

// ---- 2. Filleted Builders, Edge Blends & Surface Offset ---------------------

function runFilletBuild(
  opId: number,
  payload: Uint8Array,
): KernelResult<RustBrepDomainOutcome<RustBrepShape>> {
  return invokeOp('rpc.brep_op.fillet_build', prependU32(opId, payload), decodeShapeEnvelope);
}

/** Build a box with all 12 edges filleted by one constant radius. */
export function rustBrepFilletBox(
  options: RustBrepFilletBoxOptions,
): KernelResult<RustBrepDomainOutcome<RustBrepShape>> {
  const w = new BinWriter(128);
  writeCommonTolLabel(w, options);
  w.p3(options.size);
  w.f64(options.radius);
  return runFilletBuild(FILLET_BUILD_OP_BOX, w.finish());
}

/** Build a solid cylinder with both circular rim edges rounded by `fillet`. */
export function rustBrepFilletCylinder(
  options: RustBrepFilletCylinderOptions,
): KernelResult<RustBrepDomainOutcome<RustBrepShape>> {
  const w = new BinWriter(128);
  writeCommonTolLabel(w, options);
  w.f64(options.radius);
  w.f64(options.height);
  w.f64(options.fillet);
  return runFilletBuild(FILLET_BUILD_OP_CYLINDER, w.finish());
}

/** Build a prism whose selected vertical edges are rounded by per-vertex radii. */
export function rustBrepFilletPrism(
  options: RustBrepFilletPrismOptions,
): KernelResult<RustBrepDomainOutcome<RustBrepShape>> {
  const w = new BinWriter(128 + options.profile.length * 16 + options.radii.length * 8);
  writeCommonTolLabel(w, options);
  w.f64(options.height);
  w.u32(options.profile.length);
  w.u32(options.radii.length);
  for (let i = 0; i < options.profile.length; i++) w.p2(options.profile[i] as RustBrepP2);
  for (let i = 0; i < options.radii.length; i++) w.f64(options.radii[i] as number);
  return runFilletBuild(FILLET_BUILD_OP_PRISM, w.finish());
}

function writeBlendSide(w: BinWriter, side: RustBrepBlendSide): void {
  w.u32(side.reversed ? 1 : 0);
  w.u32(0);
  w.p3(side.inward);
  writeSurfaceRecord(w, side.surface);
}

function readElement2(r: BinReader): RustBrepElement2 {
  const tag = r.u32();
  const aux = r.i32();
  if (tag === 0) {
    return { kind: 'line', p: r.p2(), n: r.p2() };
  }
  return { kind: 'arc', c: r.p2(), r: r.f64(), sign: (aux < 0 ? -1 : 1) as 1 | -1 };
}

function readBlendSection(r: BinReader): RustBrepBlendSection {
  const family: RustBrepBlendFamily = r.u32() === 1 ? 'revolution' : 'extrusion';
  r.skip(4);
  const origin = r.p3();
  const axis = r.p3();
  const x = r.p3();
  const y = r.p3();
  const ta = r.p2();
  const tb = r.p2();
  const at = r.p2();
  const a = readElement2(r);
  const b = readElement2(r);
  const edge = readCurveRecord(r);
  return { family, origin, axis, x, y, edge, a, b, ta, tb, at };
}

function decodeEdgeBlend(blob: Uint8Array): RustBrepEdgeBlend {
  const r = new BinReader(blob);
  const family: RustBrepBlendFamily = r.u32() === 1 ? 'revolution' : 'extrusion';
  const flags = r.u32();
  const convex = (flags & 1) !== 0;
  const reversed = (flags & 2) !== 0;
  const hasSpine = (flags & 4) !== 0;
  const center = r.p2();
  const a = r.p2();
  const b = r.p2();
  const surface = readSurfaceRecord(r);
  const spine = hasSpine ? readCurveRecord(r) : undefined;
  const contactA = readCurveRecord(r);
  const contactB = readCurveRecord(r);
  const section = readBlendSection(r);
  return spine !== undefined
    ? { family, convex, surface, reversed, spine, contactA, contactB, section, center, a, b }
    : { family, convex, surface, reversed, contactA, contactB, section, center, a, b };
}

/** Compute closed-form rolling-ball fillet geometry for edge `edge` of `shape`. */
export function rustBrepFilletEdgeGeometry(
  shape: RustBrepShape,
  edge: number,
  radius: number,
): KernelResult<RustBrepDomainOutcome<RustBrepEdgeBlend>> {
  const w = new BinWriter(16);
  w.u32(edge);
  w.u32(0);
  w.f64(radius);
  const payload = w.finish();
  return invokeWithShape(
    shape,
    'rpc.brep_op.edge_blend',
    (h) => prependU32(EDGE_BLEND_OP_FILLET_EDGE, prependU64(h, payload)),
    decodeEdgeBlend,
  );
}

/** Compute closed-form equal-distance chamfer geometry for edge `edge` of `shape`. */
export function rustBrepChamferEdgeGeometry(
  shape: RustBrepShape,
  edge: number,
  distance: number,
): KernelResult<RustBrepDomainOutcome<RustBrepEdgeBlend>> {
  const w = new BinWriter(16);
  w.u32(edge);
  w.u32(0);
  w.f64(distance);
  const payload = w.finish();
  return invokeWithShape(
    shape,
    'rpc.brep_op.edge_blend',
    (h) => prependU32(EDGE_BLEND_OP_CHAMFER_EDGE, prependU64(h, payload)),
    decodeEdgeBlend,
  );
}

function encodeBetweenPayload(
  t: number,
  param: number,
  tol: number,
  edge: RustBrepCurve,
  a: RustBrepBlendSide,
  b: RustBrepBlendSide,
): Uint8Array {
  const w = new BinWriter(384);
  w.f64(t);
  w.f64(param);
  w.f64(tol);
  writeCurveRecord(w, edge);
  writeBlendSide(w, a);
  writeBlendSide(w, b);
  return w.finish();
}

/** Constant-radius rolling-ball fillet between two analytic face sides at edge parameter `t`. */
export function rustBrepFilletBetween(
  edge: RustBrepCurve,
  t: number,
  a: RustBrepBlendSide,
  b: RustBrepBlendSide,
  radius: number,
  tol: number,
): KernelResult<RustBrepDomainOutcome<RustBrepEdgeBlend>> {
  const payload = encodeBetweenPayload(t, radius, tol, edge, a, b);
  return invokeOp(
    'rpc.brep_op.edge_blend',
    prependU32(EDGE_BLEND_OP_FILLET_BETWEEN, prependU64(0n, payload)),
    decodeEdgeBlend,
  );
}

/** Equal-distance chamfer between two analytic face sides at edge parameter `t`. */
export function rustBrepChamferBetween(
  edge: RustBrepCurve,
  t: number,
  a: RustBrepBlendSide,
  b: RustBrepBlendSide,
  distance: number,
  tol: number,
): KernelResult<RustBrepDomainOutcome<RustBrepEdgeBlend>> {
  const payload = encodeBetweenPayload(t, distance, tol, edge, a, b);
  return invokeOp(
    'rpc.brep_op.edge_blend',
    prependU32(EDGE_BLEND_OP_CHAMFER_BETWEEN, prependU64(0n, payload)),
    decodeEdgeBlend,
  );
}

/** Extract closed-form 2D blend section (`extrusion` or `revolution`) for two face sides. */
export function rustBrepSectionOf(
  edge: RustBrepCurve,
  t: number,
  a: RustBrepBlendSide,
  b: RustBrepBlendSide,
): KernelResult<RustBrepDomainOutcome<RustBrepBlendSection>> {
  const w = new BinWriter(384);
  w.f64(t);
  writeCurveRecord(w, edge);
  writeBlendSide(w, a);
  writeBlendSide(w, b);
  const payload = w.finish();
  return invokeOp(
    'rpc.brep_op.edge_blend',
    prependU32(EDGE_BLEND_OP_SECTION_OF, prependU64(0n, payload)),
    (blob) => readBlendSection(new BinReader(blob)),
  );
}

/** Offset an analytic surface by `distance` along its oriented outward normal. */
export function rustBrepOffsetSurface(
  surface: RustBrepSurface,
  distance: number,
  reversed = false,
): KernelResult<RustBrepDomainOutcome<RustBrepSurface>> {
  const w = new BinWriter(160);
  w.u32(reversed ? 1 : 0);
  w.u32(0);
  w.f64(distance);
  writeSurfaceRecord(w, surface);
  const payload = w.finish();
  return invokeOp(
    'rpc.brep_op.edge_blend',
    prependU32(EDGE_BLEND_OP_OFFSET_SURFACE, prependU64(0n, payload)),
    (blob) => readSurfaceRecord(new BinReader(blob)),
  );
}

// ---- 3. Solid Feature Builders & Ring Fit -----------------------------------

function runSolidFeatureShape(
  opId: number,
  payload: Uint8Array,
): KernelResult<RustBrepDomainOutcome<RustBrepShape>> {
  return invokeOp('rpc.brep_op.solid_feature', prependU32(opId, payload), decodeShapeEnvelope);
}

/** Build a convex prism whose side faces lean inward by draft `angle`. */
export function rustBrepDraftedPrism(
  options: RustBrepDraftedPrismOptions,
): KernelResult<RustBrepDomainOutcome<RustBrepShape>> {
  const w = new BinWriter(128 + options.profile.length * 16);
  writeCommonTolLabel(w, options);
  w.f64(options.height);
  w.f64(options.angle);
  w.u32(options.profile.length);
  w.u32(0);
  for (let i = 0; i < options.profile.length; i++) w.p2(options.profile[i] as RustBrepP2);
  return runSolidFeatureShape(SOLID_OP_DRAFTED_PRISM, w.finish());
}

function encodeShellFlags(options: RustBrepRevolveShellOptions): number {
  let flags = 0;
  if (options.tol !== undefined) flags |= SHELL_FLAG_TOL;
  if (options.maxTol !== undefined) flags |= SHELL_FLAG_MAX_TOL;
  if (options.frame !== undefined) flags |= SHELL_FLAG_FRAME;
  if (options.label !== undefined) flags |= SHELL_FLAG_LABEL;
  if (options.role !== undefined) flags |= SHELL_FLAG_ROLE;
  return flags;
}

/** Build a hollow solid of revolution from an outer meridian and wall `thickness`. */
export function rustBrepRevolveShell(
  options: RustBrepRevolveShellOptions,
): KernelResult<RustBrepDomainOutcome<RustBrepShape>> {
  const labelBytes =
    options.label !== undefined ? textEncoder.encode(options.label) : new Uint8Array(0);
  const roleBytes =
    options.role !== undefined ? textEncoder.encode(options.role) : new Uint8Array(0);
  const w = new BinWriter(256 + options.profile.length * 16);
  w.u32(encodeShellFlags(options));
  w.u32(labelBytes.byteLength);
  w.u32(roleBytes.byteLength);
  w.u32(0);
  w.f64(options.tol ?? 0);
  w.f64(options.maxTol ?? 0);
  if (options.frame !== undefined) w.frame(options.frame);
  w.bytes(labelBytes);
  w.bytes(roleBytes);
  w.pad8();
  w.f64(options.thickness);
  w.u32(options.profile.length);
  w.u32(0);
  for (let i = 0; i < options.profile.length; i++) w.p2(options.profile[i] as RustBrepP2);
  return runSolidFeatureShape(SOLID_OP_REVOLVE_SHELL, w.finish());
}

/** Build a hollow 90-degree pipe elbow in the xy plane. */
export function rustBrepPipeElbow(
  options: RustBrepPipeElbowOptions,
): KernelResult<RustBrepDomainOutcome<RustBrepShape>> {
  const w = new BinWriter(128);
  writeCommonTolLabel(w, options);
  w.f64(options.bend);
  w.f64(options.outer);
  w.f64(options.inner);
  w.f64(options.leg);
  return runSolidFeatureShape(SOLID_OP_PIPE_ELBOW, w.finish());
}

/** Build a rectangular open-top tub with independent wall thicknesses and floor thickness. */
export function rustBrepTub(
  options: RustBrepTubOptions,
): KernelResult<RustBrepDomainOutcome<RustBrepShape>> {
  const w = new BinWriter(160);
  writeCommonTolLabel(w, options);
  for (let i = 0; i < 4; i++) w.f64(options.outer[i] as number);
  w.f64(options.height);
  for (let i = 0; i < 4; i++) w.f64(options.walls[i] as number);
  w.f64(options.floor);
  return runSolidFeatureShape(SOLID_OP_TUB, w.finish());
}

function encodeLoftFlags(options: RustBrepLoftOptions): number {
  let flags = 0;
  if (options.tol !== undefined) flags |= LOFT_FLAG_TOL;
  if (options.maxTol !== undefined) flags |= LOFT_FLAG_MAX_TOL;
  if (options.label !== undefined) flags |= LOFT_FLAG_LABEL;
  if (options.role !== undefined) flags |= LOFT_FLAG_ROLE;
  if (options.mode !== undefined) flags |= LOFT_FLAG_MODE;
  if (options.samples !== undefined) flags |= LOFT_FLAG_SAMPLES;
  return flags;
}

function writeLoftSection(w: BinWriter, sec: RustBrepLoftSection): void {
  const holes = sec.holes ?? [];
  w.frame(sec.frame);
  w.u32(sec.profile.length);
  w.u32(holes.length);
  for (let i = 0; i < sec.profile.length; i++) w.p2(sec.profile[i] as RustBrepP2);
  writeHoleRings2d(w, holes);
}

/** Multi-section solid loft (`ruled` or `smooth`) with optional matching through-holes. */
export function rustBrepLoft(
  options: RustBrepLoftOptions,
): KernelResult<RustBrepDomainOutcome<RustBrepShape>> {
  const labelBytes =
    options.label !== undefined ? textEncoder.encode(options.label) : new Uint8Array(0);
  const roleBytes =
    options.role !== undefined ? textEncoder.encode(options.role) : new Uint8Array(0);
  const w = new BinWriter(256 + options.sections.length * 192);
  w.u32(encodeLoftFlags(options));
  w.u32(options.mode === 'ruled' ? 0 : 1);
  w.u32(options.samples ?? 0);
  w.u32(options.sections.length);
  w.u32(labelBytes.byteLength);
  w.u32(roleBytes.byteLength);
  w.f64(options.tol ?? 0);
  w.f64(options.maxTol ?? 0);
  w.bytes(labelBytes);
  w.bytes(roleBytes);
  w.pad8();
  for (let i = 0; i < options.sections.length; i++) {
    writeLoftSection(w, options.sections[i] as RustBrepLoftSection);
  }
  return runSolidFeatureShape(SOLID_OP_LOFT, w.finish());
}

function encodeSweepFlags(options: RustBrepSweepOptions): number {
  let flags = 0;
  if (options.tol !== undefined) flags |= SWEEP_FLAG_TOL;
  if (options.maxTol !== undefined) flags |= SWEEP_FLAG_MAX_TOL;
  if (options.label !== undefined) flags |= SWEEP_FLAG_LABEL;
  if (options.role !== undefined) flags |= SWEEP_FLAG_ROLE;
  if (options.range !== undefined) flags |= SWEEP_FLAG_RANGE;
  if (options.stations !== undefined) flags |= SWEEP_FLAG_STATIONS;
  if (options.fitTolerance !== undefined) flags |= SWEEP_FLAG_FIT_TOL;
  if (options.twist !== undefined) flags |= SWEEP_FLAG_TWIST;
  if (options.xHint !== undefined) flags |= SWEEP_FLAG_X_HINT;
  return flags;
}

/** Sweep a closed polygonal profile (with optional holes) along a curve path using RMF frames. */
export function rustBrepSweep(
  options: RustBrepSweepOptions,
): KernelResult<RustBrepDomainOutcome<RustBrepShape>> {
  const labelBytes =
    options.label !== undefined ? textEncoder.encode(options.label) : new Uint8Array(0);
  const roleBytes =
    options.role !== undefined ? textEncoder.encode(options.role) : new Uint8Array(0);
  const holes = options.holes ?? [];
  const w = new BinWriter(320 + options.profile.length * 16);
  w.u32(encodeSweepFlags(options));
  w.u32(options.stations ?? 0);
  w.u32(labelBytes.byteLength);
  w.u32(roleBytes.byteLength);
  w.f64(options.tol ?? 0);
  w.f64(options.maxTol ?? 0);
  w.f64(options.range?.[0] ?? 0);
  w.f64(options.range?.[1] ?? 0);
  w.f64(options.fitTolerance ?? 0);
  w.f64(options.twist ?? 0);
  w.p3(options.xHint ?? [1, 0, 0]);
  w.bytes(labelBytes);
  w.bytes(roleBytes);
  w.pad8();
  writeCurveRecord(w, options.path);
  w.u32(options.profile.length);
  w.u32(holes.length);
  for (let i = 0; i < options.profile.length; i++) w.p2(options.profile[i] as RustBrepP2);
  writeHoleRings2d(w, holes);
  return runSolidFeatureShape(SOLID_OP_SWEEP, w.finish());
}

function encodeRevolveProfileFlags(options: RustBrepRevolveProfileOptions): number {
  let flags = 0;
  if (options.tol !== undefined) flags |= REVOLVE_PROF_FLAG_TOL;
  if (options.maxTol !== undefined) flags |= REVOLVE_PROF_FLAG_MAX_TOL;
  if (options.frame !== undefined) flags |= REVOLVE_PROF_FLAG_FRAME;
  if (options.label !== undefined) flags |= REVOLVE_PROF_FLAG_LABEL;
  if (options.role !== undefined) flags |= REVOLVE_PROF_FLAG_ROLE;
  if (options.angle !== undefined) flags |= REVOLVE_PROF_FLAG_ANGLE;
  return flags;
}

function writeProfileSegment(w: BinWriter, seg: RustBrepProfileSegment): void {
  if (seg.kind === 'line') {
    w.u32(0);
    w.u32(0);
    w.p2(seg.to);
    return;
  }
  if (seg.kind === 'arc') {
    let sflags = 0;
    if (seg.ccw !== undefined) {
      sflags = seg.ccw ? 3 : 1;
    }
    w.u32(1);
    w.u32(sflags);
    w.p2(seg.to);
    w.p2(seg.center);
    return;
  }
  const nc = seg.curve;
  w.u32(2);
  w.u32(nc.weights !== undefined ? 1 : 0);
  w.p2(seg.to);
  w.u32(nc.degree);
  w.u32(nc.points.length);
  w.u32(nc.knots.length);
  w.u32(0);
  writeNurbsCurveBody(w, nc);
}

/** Revolve a mixed line/arc/NURBS profile in `(radius, z)` through a full or partial turn. */
export function rustBrepRevolveProfile(
  options: RustBrepRevolveProfileOptions,
): KernelResult<RustBrepDomainOutcome<RustBrepShape>> {
  const labelBytes =
    options.label !== undefined ? textEncoder.encode(options.label) : new Uint8Array(0);
  const roleBytes =
    options.role !== undefined ? textEncoder.encode(options.role) : new Uint8Array(0);
  const w = new BinWriter(256 + options.segments.length * 48);
  w.u32(encodeRevolveProfileFlags(options));
  w.u32(options.segments.length);
  w.u32(labelBytes.byteLength);
  w.u32(roleBytes.byteLength);
  w.f64(options.tol ?? 0);
  w.f64(options.maxTol ?? 0);
  w.f64(options.angle ?? 0);
  w.p2(options.start);
  if (options.frame !== undefined) w.frame(options.frame);
  w.bytes(labelBytes);
  w.bytes(roleBytes);
  w.pad8();
  for (let i = 0; i < options.segments.length; i++) {
    writeProfileSegment(w, options.segments[i] as RustBrepProfileSegment);
  }
  return runSolidFeatureShape(SOLID_OP_REVOLVE_PROFILE, w.finish());
}

function encodeRailShellFlags(options: RustBrepRailShellOptions): number {
  let flags = 0;
  if (options.tol !== undefined) flags |= RAIL_FLAG_TOL;
  if (options.maxTol !== undefined) flags |= RAIL_FLAG_MAX_TOL;
  if (options.role !== undefined) flags |= RAIL_FLAG_ROLE;
  if (options.closed) flags |= RAIL_FLAG_CLOSED;
  return flags;
}

function writeRailStationRings(w: BinWriter, rings: readonly (readonly RustBrepP3[])[]): void {
  for (let ri = 0; ri < rings.length; ri++) {
    const ring = rings[ri] as readonly RustBrepP3[];
    w.u32(ring.length);
    w.u32(0);
    for (let pi = 0; pi < ring.length; pi++) w.p3(ring[pi] as RustBrepP3);
  }
}

/** Assemble a rail-shell solid from station polygon rings, rail parameters, and end frames. */
export function rustBrepBuildRailShell(
  options: RustBrepRailShellOptions,
): KernelResult<RustBrepDomainOutcome<RustBrepShape>> {
  const labelBytes = textEncoder.encode(options.label);
  const roleBytes =
    options.role !== undefined ? textEncoder.encode(options.role) : new Uint8Array(0);
  const stationCount = options.stationProfiles.length;
  const ringCount = options.stationProfiles[0]?.length ?? 0;
  const w = new BinWriter(384 + stationCount * 128);
  w.u32(encodeRailShellFlags(options));
  w.u32(options.pathDegree);
  w.u32(stationCount);
  w.u32(ringCount);
  w.u32(labelBytes.byteLength);
  w.u32(roleBytes.byteLength);
  w.f64(options.size);
  w.f64(options.tol ?? 0);
  w.f64(options.maxTol ?? 0);
  w.frame(options.startFrame);
  w.frame(options.endFrame);
  w.bytes(labelBytes);
  w.bytes(roleBytes);
  w.pad8();
  for (let i = 0; i < stationCount; i++) w.f64(options.stationParams[i] as number);
  for (let s = 0; s < stationCount; s++) {
    writeRailStationRings(w, options.stationProfiles[s] as readonly (readonly RustBrepP3[])[]);
  }
  return runSolidFeatureShape(SOLID_OP_RAIL_SHELL, w.finish());
}

/** Build the Chebyshev-Lobatto spline ring trim curve `[u(theta), v, 0]` for a revolved NURBS face. */
export function rustBrepRingTrimCurve(
  radius: number,
  tol: number,
  v: number,
): KernelResult<RustBrepDomainOutcome<RustNurbsCurve>> {
  const w = new BinWriter(24);
  w.f64(radius);
  w.f64(tol);
  w.f64(v);
  const payload = w.finish();
  return invokeOp(
    'rpc.brep_op.solid_feature',
    prependU32(SOLID_OP_RING_TRIM_CURVE, payload),
    (blob) => readStandaloneNurbsCurve(new BinReader(blob)),
  );
}

/** Collocation fit of `theta -> u` over `[0, 2*pi]` for `subdivisions` sub-intervals per quarter. */
export function rustBrepFitRingUCurve(
  subdivisions: number,
): KernelResult<RustNurbsCurve | undefined> {
  const w = new BinWriter(8);
  w.u32(subdivisions);
  w.u32(0);
  const res = invokeModelingRpc(
    'rpc.brep_op.solid_feature',
    prependU32(SOLID_OP_FIT_RING_U_CURVE, w.finish()),
  );
  if (!res.ok) return res;
  const r = new BinReader(res.value.bytes);
  const present = r.u32();
  r.skip(4);
  if (present === 0) return ok(undefined);
  return ok(readStandaloneNurbsCurve(r));
}

// ---- 4. CDT, Trimmed Triangulation, Tessellation & Collider Fit -------------

function decodeTriangles(r: BinReader, count: number): [number, number, number][] {
  const tris: [number, number, number][] = new Array(count);
  for (let i = 0; i < count; i++) {
    tris[i] = [r.u32(), r.u32(), r.u32()];
  }
  return tris;
}

/** Build the Constrained Delaunay Triangulation of closed 2D vertex rings. */
export function rustBrepTriangulateRings(
  points: readonly RustBrepP2[],
  rings: readonly (readonly number[])[],
): KernelResult<RustBrepCdtOutcome> {
  const w = new BinWriter(16 + points.length * 16 + rings.length * 32);
  w.u32(points.length);
  w.u32(rings.length);
  for (let i = 0; i < points.length; i++) w.p2(points[i] as RustBrepP2);
  for (let ri = 0; ri < rings.length; ri++) {
    const ring = rings[ri] as readonly number[];
    w.u32(ring.length);
    for (let j = 0; j < ring.length; j++) w.u32(ring[j] as number);
  }
  const res = invokeModelingRpc('rpc.brep_op.cdt', w.finish());
  if (!res.ok) return res;
  if (res.value.status === 1) {
    const parsed = decodeDomainError(res.value.bytes);
    const detail = parsed.detail as { readonly reason: RustBrepCdtFailure; readonly at: number };
    return ok({ ok: false, error: { reason: detail.reason, at: detail.at } });
  }
  const r = new BinReader(res.value.bytes);
  const triCount = r.u32();
  r.skip(4);
  return ok({ ok: true, value: decodeTriangles(r, triCount) });
}

function encodeTrimmedFlags(options: RustBrepTrimmedOptions): number {
  let flags = 0;
  if (options.chord !== undefined) flags |= TRIMMED_FLAG_CHORD;
  if (options.minAngle !== undefined) flags |= TRIMMED_FLAG_MIN_ANGLE;
  if (options.spacing !== undefined) flags |= TRIMMED_FLAG_SPACING;
  return flags;
}

function writeTrimRing(w: BinWriter, ring: RustBrepTrimRing): void {
  w.u32(ring.uv.length);
  w.u32(ring.ids.length);
  for (let i = 0; i < ring.uv.length; i++) w.p2(ring.uv[i] as RustBrepP2);
  for (let i = 0; i < ring.ids.length; i++) w.i32(ring.ids[i] as number);
  w.pad8();
}

function decodeTrimmedFailure(payload: RustBrepErrorPayload): RustBrepTrimmedFailure {
  const detail = payload.detail as { readonly reason: string; readonly point?: number };
  if (detail.reason === 'non-finite-metric' || detail.reason === 'empty-region') {
    return { reason: detail.reason };
  }
  return { reason: detail.reason as RustBrepCdtFailure, point: detail.point ?? 0 };
}

/** Anisotropic metric CDT refinement of a trimmed curved face. */
export function rustBrepTriangulateTrimmed(
  surface: RustBrepSurface,
  rings: readonly RustBrepTrimRing[],
  options: RustBrepTrimmedOptions,
): KernelResult<RustBrepTrimmedOutcome> {
  const w = new BinWriter(256 + rings.length * 128);
  w.u32(encodeTrimmedFlags(options));
  w.u32(options.maxPoints);
  w.u32(rings.length);
  w.u32(0);
  w.f64(options.angle);
  w.f64(options.chord ?? 0);
  w.f64(options.minAngle ?? 0);
  w.f64(options.spacing ?? 0);
  writeSurfaceRecord(w, surface);
  for (let i = 0; i < rings.length; i++) writeTrimRing(w, rings[i] as RustBrepTrimRing);
  const res = invokeModelingRpc('rpc.brep_op.triangulate_trimmed', w.finish());
  if (!res.ok) return res;
  if (res.value.status === 1) {
    return ok({ ok: false, error: decodeTrimmedFailure(decodeDomainError(res.value.bytes)) });
  }
  const r = new BinReader(res.value.bytes);
  const interiorLen = r.u32();
  const triLen = r.u32();
  const interior: RustBrepP2[] = new Array(interiorLen);
  for (let i = 0; i < interiorLen; i++) interior[i] = r.p2();
  const triangles = decodeTriangles(r, triLen);
  return ok({ ok: true, value: { interior, triangles } });
}

function encodeTessellateFlags(options: RustBrepTessellateOptions): number {
  let flags = 0;
  if (options.angle !== undefined) flags |= TESS_FLAG_ANGLE;
  if (options.chord !== undefined) flags |= TESS_FLAG_CHORD;
  if (options.crease !== undefined) flags |= TESS_FLAG_CREASE;
  if (options.uv !== undefined) flags |= TESS_FLAG_UV;
  if (options.uv?.gutter !== undefined) flags |= TESS_FLAG_UV_GUTTER;
  return flags;
}

function encodeTessellatePayload(options?: RustBrepTessellateOptions): Uint8Array {
  if (options === undefined) return new Uint8Array(0);
  const zoneEntries = options.uv?.zones !== undefined ? Object.entries(options.uv.zones) : [];
  const w = new BinWriter(64 + zoneEntries.length * 32);
  w.u32(encodeTessellateFlags(options));
  w.u32(zoneEntries.length);
  w.f64(options.angle ?? 0);
  w.f64(options.chord ?? 0);
  w.f64(options.crease ?? 0);
  w.f64(options.uv?.gutter ?? 0);
  for (let i = 0; i < zoneEntries.length; i++) {
    const [role, cell] = zoneEntries[i] as [string, readonly [number, number]];
    const roleBytes = textEncoder.encode(role);
    w.u32(roleBytes.byteLength);
    w.i32(cell[0]);
    w.i32(cell[1]);
    w.u32(0);
    w.bytes(roleBytes);
    w.pad8();
  }
  return w.finish();
}

function decodeSampledTessellate(blob: Uint8Array): RustBrepTessellateSampledResult {
  const r = new BinReader(blob);
  const fxemLen = r.u32();
  const sampleEntries = r.u32();
  const ownerLen = r.u32();
  r.skip(4);
  const fxem = r.slice(fxemLen).slice();
  r.skipPad8();
  const samples = new Map<number, readonly number[]>();
  for (let i = 0; i < sampleEntries; i++) {
    const edgeId = r.u32();
    const vLen = r.u32();
    const vids: number[] = new Array(vLen);
    for (let j = 0; j < vLen; j++) vids[j] = r.i32();
    samples.set(edgeId, vids);
  }
  const owner: number[] = new Array(ownerLen);
  for (let i = 0; i < ownerLen; i++) owner[i] = r.u32();
  return { fxem, samples, owner };
}

/** Tessellate a retained B-Rep shape directly into canonical FXEM v1 bytes. */
export function rustBrepTessellateFxem(
  shape: RustBrepShape,
  options?: RustBrepTessellateOptions,
): KernelResult<RustBrepDomainOutcome<Uint8Array>> {
  const payload = encodeTessellatePayload(options);
  return invokeWithShape(
    shape,
    'rpc.brep_op.tessellate',
    (h) => new WireEncoder(12 + payload.byteLength).u64(h).u32(0).bytes(payload).finish(),
    (blob) => {
      const fxemLen = new BinReader(blob).u32();
      return blob.slice(16, 16 + fxemLen);
    },
  );
}

/** Tessellate a retained B-Rep shape into FXEM v1 bytes plus compacted-ID edge samples and face owners. */
export function rustBrepTessellateSampledFxem(
  shape: RustBrepShape,
  options?: RustBrepTessellateOptions,
): KernelResult<RustBrepDomainOutcome<RustBrepTessellateSampledResult>> {
  const payload = encodeTessellatePayload(options);
  return invokeWithShape(
    shape,
    'rpc.brep_op.tessellate',
    (h) => new WireEncoder(12 + payload.byteLength).u64(h).u32(1).bytes(payload).finish(),
    decodeSampledTessellate,
  );
}

interface TessellateToMeshMetaJson {
  readonly samples: readonly (readonly [number, readonly number[]])[];
  readonly owner: readonly number[];
  readonly names: RustFxemNames;
}

function decodeTessellateToMesh(
  wasm: ModelingKernelWasmExports,
  blob: Uint8Array,
): RustBrepTessellateMeshResult {
  const dv = new DataView(blob.buffer, blob.byteOffset, blob.byteLength);
  const meshHandle = dv.getBigUint64(0, true);
  const jsonLen = dv.getUint32(8, true);
  const meta = JSON.parse(
    textDecoder.decode(blob.subarray(12, 12 + jsonLen)),
  ) as TessellateToMeshMetaJson;
  const mesh = new RustEditMesh(wasm, meshHandle);
  const samples = new Map<number, readonly number[]>(meta.samples);
  return { mesh, names: meta.names, samples, owner: meta.owner };
}

/**
 * Tessellate a retained B-Rep shape directly into a retained `RustEditMesh` handle without
 * FXEM encoding/decoding, returning the handle, name tables, edge samples, and face owners.
 */
export function rustBrepTessellateToMesh(
  shape: RustBrepShape,
  options?: RustBrepTessellateOptions,
): KernelResult<RustBrepDomainOutcome<RustBrepTessellateMeshResult>> {
  const wasm = requireWasm();
  if (wasm instanceof KernelError) return err(wasm);
  const shapeHandle = ensureWasmShapeHandle(wasm, shape);
  if (!shapeHandle.ok) return shapeHandle;
  const payload = encodeTessellatePayload(options);
  const res = invokeModelingRpc(
    'rpc.brep_op.tessellate_to_mesh',
    prependU64(shapeHandle.value.handle, payload),
    wasm,
  );
  if (shapeHandle.value.temporary) {
    invokeModelingRpcRaw('rpc.brep.free', prependU64(shapeHandle.value.handle), wasm);
  }
  if (!res.ok) return res;
  if (res.value.status === 1) return ok({ ok: false, error: decodeDomainError(res.value.bytes) });
  return ok({ ok: true, value: decodeTessellateToMesh(wasm, res.value.bytes) });
}

function readColliderCandidate(r: BinReader): RustBrepColliderCandidate {
  const kind = r.u32();
  const aux = r.u32();
  if (kind === 0) {
    return {
      kind: 'box',
      center: r.p3(),
      half: r.p3(),
      volumeRatio: r.f64(),
      maxDeviation: r.f64(),
    };
  }
  if (kind === 1) {
    return {
      kind: 'sphere',
      center: r.p3(),
      radius: r.f64(),
      volumeRatio: r.f64(),
      maxDeviation: r.f64(),
    };
  }
  if (kind === 2) {
    return {
      kind: 'capsule',
      center: r.p3(),
      axis: aux as 0 | 1 | 2,
      radius: r.f64(),
      halfLength: r.f64(),
      volumeRatio: r.f64(),
      maxDeviation: r.f64(),
    };
  }
  return { kind: 'convex-hull', faces: aux, volumeRatio: r.f64() };
}

function decodeColliderFitReport(blob: Uint8Array): RustBrepColliderFitReport {
  const r = new BinReader(blob);
  const shapeVolume = r.f64();
  const sampleCount = r.u32();
  const candCount = r.u32();
  const candidates: RustBrepColliderCandidate[] = new Array(candCount);
  for (let i = 0; i < candCount; i++) candidates[i] = readColliderCandidate(r);
  return { shapeVolume, sampleCount, candidates };
}

/** Fit box, sphere, capsule, and convex-hull collider candidates to a B-Rep shape. */
export function rustBrepColliderFit(
  shape: RustBrepShape,
  options?: RustBrepColliderFitOptions,
): KernelResult<RustBrepDomainOutcome<RustBrepColliderFitReport>> {
  let payload: Uint8Array;
  if (options === undefined) {
    payload = new Uint8Array(0);
  } else {
    let flags = 0;
    if (options.angle !== undefined) flags |= COLLIDER_FLAG_ANGLE;
    if (options.chord !== undefined) flags |= COLLIDER_FLAG_CHORD;
    const w = new BinWriter(24);
    w.u32(flags);
    w.u32(0);
    w.f64(options.angle ?? 0);
    w.f64(options.chord ?? 0);
    payload = w.finish();
  }
  return invokeWithShape(
    shape,
    'rpc.brep_op.collider_fit',
    (h) => prependU64(h, payload),
    decodeColliderFitReport,
  );
}
