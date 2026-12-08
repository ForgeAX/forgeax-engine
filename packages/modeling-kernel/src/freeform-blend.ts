import {
  ensureModelingKernelWasm,
  getModelingKernelWasm,
  type ModelingKernelWasmExports,
} from '@forgeax/modeling-kernel-wasm';
import type {
  RustFfDomainOutcome,
  RustFfErrorPayload,
  RustFfFeatureLine,
  RustFfIssue,
  RustFfPatchTransition,
  RustFfVec2,
} from './freeform-eval';
import type {
  RustFfDomainRegion,
  RustFfOrthoView,
  RustFfPatchInflections,
  RustFfPatchSupport,
  RustFfRegion2,
  RustFfRegionInput,
  RustFfShape2,
  RustFfSurfaceDiagnostic,
  RustFfSurfaceImprint,
  RustFfSurfacePatch,
} from './freeform-tess';
import {
  decodeNurbsSurfacePacket,
  encodeNurbsCurvePacket,
  encodeNurbsSurfacePacket,
  type RustNurbsContinuity,
  type RustNurbsFairing,
  type RustNurbsFitBoundaries,
  type RustNurbsFitParameters,
  type RustNurbsParametrization,
  type RustNurbsPatchSide,
  type RustNurbsSurface,
  type RustNurbsVec3,
} from './nurbs';
import { err, KernelError, type KernelResult, ok, readKernelError } from './result';

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

// ---- Wire Constants (matched with packages/modeling-kernel-wasm/src/freeform_blend.rs) ----

const DOMAIN_REGION_KIND_UV = 0;
const DOMAIN_REGION_KIND_VIEW = 1;
const DOMAIN_REGION_FLAG_HAS_RING = 1 << 0;

const IMPRINT_FLAG_HAS_ROLE = 1 << 0;
const IMPRINT_FLAG_HAS_TAG = 1 << 1;
const IMPRINT_FLAG_HAS_MATERIAL = 1 << 2;

const PATCH_FLAG_HAS_NAME = 1 << 0;
const PATCH_FLAG_FLIP = 1 << 1;
const PATCH_FLAG_HAS_INFLECTIONS = 1 << 2;
const PATCH_FLAG_INFLECTIONS_U = 1 << 3;
const PATCH_FLAG_INFLECTIONS_V = 1 << 4;
const PATCH_FLAG_HAS_TRANSITION = 1 << 5;
const PATCH_FLAG_TRANSITION_GAP = 1 << 6;
const PATCH_FLAG_HAS_SUPPORT = 1 << 7;

const FEATURE_FLAG_HAS_CONTINUITY = 1 << 0;
const FEATURE_FLAG_HAS_INFLECTIONS = 1 << 1;

const BLEND_FLAG_RADIUS_VARIABLE = 1 << 0;
const BLEND_FLAG_HAS_CONTINUITY = 1 << 1;
const BLEND_FLAG_HAS_SIDES = 1 << 2;
const BLEND_FLAG_HAS_STATIONS = 1 << 3;
const BLEND_FLAG_HAS_CONTROL_POINTS = 1 << 4;
const BLEND_FLAG_HAS_TOLERANCE = 1 << 5;

const SURFACE_BLEND_FLAG_HAS_NAME = 1 << 0;

const CORNER_FLAG_HAS_CONTINUITY = 1 << 0;
const CORNER_FLAG_HAS_NAME = 1 << 1;

const LAYOUT_OP_RESOLVE = 0;
const LAYOUT_OP_BUILD = 1;
const LAYOUT_OP_PATCHES = 2;
const LAYOUT_OP_CHECK = 3;

const LSPEC_FLAG_HAS_NAME = 1 << 0;

const LPATCH_FLAG_HAS_DEGREE = 1 << 0;
const LPATCH_FLAG_HAS_NET = 1 << 1;
const LPATCH_FLAG_HAS_PANEL = 1 << 2;
const LPATCH_FLAG_HAS_SURFACE = 1 << 3;
const LPATCH_FLAG_HAS_FIT = 1 << 4;
const LPATCH_FLAG_FLIP = 1 << 5;
const LPATCH_FLAG_HAS_INFLECTIONS = 1 << 6;
const LPATCH_FLAG_INFLECTIONS_U = 1 << 7;
const LPATCH_FLAG_INFLECTIONS_V = 1 << 8;
const LPATCH_FLAG_HAS_TRANSITION = 1 << 9;
const LPATCH_FLAG_TRANSITION_GAP = 1 << 10;
const LPATCH_FLAG_HAS_SUPPORT = 1 << 11;
const LPATCH_FLAG_SIDE_U0 = 1 << 12;
const LPATCH_FLAG_SIDE_U1 = 1 << 13;
const LPATCH_FLAG_SIDE_V0 = 1 << 14;
const LPATCH_FLAG_SIDE_V1 = 1 << 15;

const LAYOUT_SIDE_TO = 0;
const LAYOUT_SIDE_FEATURE = 1;
const LAYOUT_SIDE_MIRROR = 2;
const LAYOUT_SIDE_FREE = 3;
const LAYOUT_SIDE_FLAG_HAS_FEATURE = 1 << 0;
const LAYOUT_SIDE_FLAG_HAS_CONTINUITY = 1 << 1;

const LFIT_FLAG_HAS_MAX_ERROR = 1 << 0;
const LFIT_FLAG_HAS_MAX_NET = 1 << 1;
const LFIT_FLAG_HAS_FAIR = 1 << 2;
const LFIT_FLAG_HAS_PARAM_KIND = 1 << 3;
const LFIT_FLAG_HAS_PARAMETERS = 1 << 4;
const LFIT_FLAG_HAS_BOUNDARY_U0 = 1 << 5;
const LFIT_FLAG_HAS_BOUNDARY_U1 = 1 << 6;
const LFIT_FLAG_HAS_BOUNDARY_V0 = 1 << 7;
const LFIT_FLAG_HAS_BOUNDARY_V1 = 1 << 8;
const LFIT_FLAG_RAGGED_GRID = 1 << 9;

const LCHECK_FLAG_POSITION = 1 << 0;
const LCHECK_FLAG_ANGLE = 1 << 1;
const LCHECK_FLAG_CURVATURE = 1 << 2;
const LCHECK_FLAG_TRANSITION_CURVATURE = 1 << 3;
const LCHECK_FLAG_RATE = 1 << 4;
const LCHECK_FLAG_FEATURE_TOLERANCE = 1 << 5;
const LCHECK_FLAG_FIT_TOLERANCE = 1 << 6;
const LCHECK_FLAG_HIGHLIGHT_PARALLEL = 1 << 7;
const LCHECK_FLAG_HIGHLIGHT_ACROSS = 1 << 8;
const LCHECK_FLAG_CORNER_ANGLE = 1 << 9;
const LCHECK_FLAG_SHORT_SIDE = 1 << 10;

const LSTATE_HAS_BUILT = 1 << 0;
const LSTATE_HAS_FITS = 1 << 1;
const LSTATE_HAS_CORNERS = 1 << 2;

const LFIT_RES_CONVERGED = 1 << 0;
const LFIT_RES_HAS_MAX_ERROR = 1 << 1;

const PATCH_SIDE_ORDER: readonly RustNurbsPatchSide[] = ['u0', 'u1', 'v0', 'v1'];
const PATCH_SIDE_FLAGS: readonly number[] = [
  LPATCH_FLAG_SIDE_U0,
  LPATCH_FLAG_SIDE_U1,
  LPATCH_FLAG_SIDE_V0,
  LPATCH_FLAG_SIDE_V1,
];

// ---- Public Domain Types ----------------------------------------------------

export type RustFfBlendRadius = number | readonly (readonly [number, number])[];

export interface RustFfBlendOptions {
  readonly radius: RustFfBlendRadius;
  readonly continuity?: 'G1' | 'G2';
  readonly sides?: readonly [RustNurbsPatchSide, RustNurbsPatchSide];
  readonly stations?: number;
  readonly controlPoints?: number;
  readonly tolerance?: number;
}

export interface RustFfBlendResult {
  readonly trimA: readonly RustFfVec2[];
  readonly trimB: readonly RustFfVec2[];
  readonly blend: RustNurbsSurface;
  readonly setback: readonly [number, number];
  readonly gap: number;
  readonly sides: readonly [RustNurbsPatchSide, RustNurbsPatchSide];
}

export interface RustFfSurfaceBlend extends RustFfBlendOptions {
  readonly between: readonly [string, string];
  readonly name?: string;
}

export interface RustFfSurfaceCorner {
  readonly blends: readonly string[];
  readonly setback: number;
  readonly continuity?: 'G1' | 'G2';
  readonly name?: string;
}

export interface RustFfBlendReport {
  readonly between: readonly [string, string];
  readonly sides: readonly [RustNurbsPatchSide, RustNurbsPatchSide];
  readonly setback: readonly [number, number];
  readonly gap: number;
}

export interface RustFfCornerResidual {
  readonly sideAngle: number;
  readonly spokeAngle: number;
  readonly gap: number;
  readonly sideCurvatureRatio: number;
  readonly normalSpread: number;
}

export interface RustFfCornerReport {
  readonly corner: string;
  readonly blends: readonly string[];
  readonly faces: readonly string[];
  readonly setback: number;
  readonly split: number;
  readonly kink: number;
  readonly continuity: 'G1' | 'G2';
  readonly residual: RustFfCornerResidual;
}

export type RustFfBlendResolveReport = RustFfBlendReport | RustFfCornerReport;

export interface RustFfResolveBlendsResult {
  readonly patches: readonly RustFfSurfacePatch[];
  readonly reports: readonly RustFfBlendResolveReport[];
  readonly diagnostics: readonly RustFfSurfaceDiagnostic[];
}

export type RustFfPatchRole = 'primary' | 'secondary' | 'transition' | 'corner' | 'glass';
export type RustFfSideRef = `${string}:${RustNurbsPatchSide}`;
export type RustFfMirrorAxis = 'x' | 'y' | 'z';

export type RustFfLayoutSide =
  | {
      readonly to: RustFfSideRef | readonly RustFfSideRef[];
      readonly continuity: RustNurbsContinuity;
      readonly feature?: string;
    }
  | { readonly feature: string }
  | { readonly mirror: RustFfMirrorAxis; readonly continuity?: RustNurbsContinuity }
  | { readonly free: true };

export interface RustFfLayoutFitSpec {
  readonly points: readonly (readonly RustNurbsVec3[])[];
  readonly maxError?: number;
  readonly maxNet?: readonly [number, number];
  readonly fair?: RustNurbsFairing;
  readonly boundaries?: RustNurbsFitBoundaries;
  readonly parametrization?: RustNurbsParametrization;
  readonly parameters?: RustNurbsFitParameters;
}

export interface RustFfLayoutPatch extends Omit<RustFfSurfacePatch, 'surface' | 'name'> {
  readonly id: string;
  readonly role: RustFfPatchRole;
  readonly degree?: readonly [number, number];
  readonly net?: readonly [number, number];
  readonly panel?: string;
  readonly surface?: RustNurbsSurface;
  readonly fit?: RustFfLayoutFitSpec;
  readonly sides?: Partial<Readonly<Record<RustNurbsPatchSide, RustFfLayoutSide>>>;
}

export interface RustFfPatchLayoutSpec {
  readonly name?: string;
  readonly patches: readonly RustFfLayoutPatch[];
  readonly featureLines?: readonly string[];
  readonly blends?: readonly RustFfSurfaceBlend[];
  readonly corners?: readonly RustFfSurfaceCorner[];
}

export interface RustFfLayoutEdge {
  readonly a: string;
  readonly sideA: RustNurbsPatchSide;
  readonly b: string;
  readonly sideB: RustNurbsPatchSide;
  readonly continuity: RustNurbsContinuity;
  readonly partial: boolean;
}

export interface RustFfLayoutFit {
  readonly rms: number;
  readonly max: number;
  readonly converged: boolean;
  readonly maxError?: number;
}

export interface RustFfLayoutState {
  readonly built?: ReadonlyMap<string, RustNurbsSurface>;
  readonly fits?: ReadonlyMap<string, RustFfLayoutFit>;
  readonly corners?: ReadonlyMap<string, readonly RustNurbsSurface[]>;
}

export interface RustFfResolvedLayout {
  readonly name: string;
  readonly spec: RustFfPatchLayoutSpec;
  readonly edges: readonly RustFfLayoutEdge[];
}

export type RustFfLayoutCode =
  | 'layout-unbuilt'
  | 'layout-fit'
  | 'layout-rows'
  | 'layout-net'
  | 'layout-degree'
  | 'layout-feature-unplaced'
  | 'layout-continuity'
  | 'layout-highlight'
  | 'layout-degenerate-corner';

export interface RustFfLayoutHighlightOptions {
  readonly parallel?: number;
  readonly across?: number;
}

export interface RustFfLayoutCheckOptions {
  readonly position?: number;
  readonly angle?: number;
  readonly curvature?: number;
  readonly transitionCurvature?: number;
  readonly rate?: number;
  readonly featureTolerance?: number;
  readonly fitTolerance?: number;
  readonly highlight?: RustFfLayoutHighlightOptions;
  readonly cornerAngle?: number;
  readonly shortSide?: number;
}

export interface RustFfLayoutReport {
  readonly pass: boolean;
  readonly issues: readonly RustFfIssue<RustFfLayoutCode>[];
}

export interface RustFfBuildLayoutResult {
  readonly surfaces: Map<string, RustNurbsSurface>;
  readonly fits: Map<string, RustFfLayoutFit>;
}

// ---- Low-Level WASM & Binary Staging Helpers --------------------------------

interface EncodeFailure {
  readonly ok: false;
  readonly expected: string;
  readonly detail: Record<string, unknown>;
}

type EncodeOutcome = { readonly ok: true; readonly bytes: Uint8Array } | EncodeFailure;

function align8(n: number): number {
  return ((n + 7) & ~7) >>> 0;
}

function reviveNumber(_key: string, value: unknown): unknown {
  if (value === 'Infinity') return Number.POSITIVE_INFINITY;
  if (value === '-Infinity') return Number.NEGATIVE_INFINITY;
  if (value === 'NaN') return Number.NaN;
  return value;
}

function isNonNegU32Int(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 0xffff_ffff;
}

function isPosU32Int(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= 0xffff_ffff;
}

function requireFreeformBlendWasm(): KernelResult<ModelingKernelWasmExports> {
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

function encodeFail(expected: string, detail: Record<string, unknown> = {}): EncodeFailure {
  return { ok: false, expected, detail };
}

function invokeBlob<T>(
  packet: Uint8Array,
  call: (wasm: ModelingKernelWasmExports, ptr: number, len: number) => number,
  decode: (raw: Uint8Array) => T,
): KernelResult<RustFfDomainOutcome<T>> {
  const loaded = requireFreeformBlendWasm();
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

function encodeF64Array(values: readonly number[]): Uint8Array {
  const out = new Uint8Array(values.length * 8);
  const dv = new DataView(out.buffer);
  for (let i = 0; i < values.length; i++) {
    dv.setFloat64(i * 8, values[i] as number, true);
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

function encodeP3Array(points: readonly RustNurbsVec3[]): Uint8Array {
  const out = new Uint8Array(points.length * 24);
  const dv = new DataView(out.buffer);
  for (let i = 0; i < points.length; i++) {
    const p = points[i] as RustNurbsVec3;
    dv.setFloat64(i * 24, p[0], true);
    dv.setFloat64(i * 24 + 8, p[1], true);
    dv.setFloat64(i * 24 + 16, p[2], true);
  }
  return out;
}

// ---- Enum Encoders & Decoders -----------------------------------------------

function encodeSide(side: unknown): number | null {
  if (side === 'u0') return 0;
  if (side === 'u1') return 1;
  if (side === 'v0') return 2;
  if (side === 'v1') return 3;
  return null;
}

function decodeSide(tag: number): RustNurbsPatchSide {
  if (tag === 0) return 'u0';
  if (tag === 1) return 'u1';
  if (tag === 2) return 'v0';
  return 'v1';
}

function encodeContinuity(c: unknown): number | null {
  if (c === 'G0') return 0;
  if (c === 'G1') return 1;
  if (c === 'G2') return 2;
  if (c === 'G3') return 3;
  return null;
}

function encodeTransitionKind(kind: unknown): number | null {
  if (kind === 'blend') return 0;
  if (kind === 'corner') return 1;
  return null;
}

function encodeTransitionContinuity(c: unknown): number | null {
  if (c === 'G1') return 0;
  if (c === 'G2') return 1;
  return null;
}

function encodeOrthoView(view: unknown): number | null {
  if (view === 'front') return 0;
  if (view === 'back') return 1;
  if (view === 'right') return 2;
  if (view === 'left') return 3;
  if (view === 'top') return 4;
  if (view === 'bottom') return 5;
  return null;
}

function encodePatchRole(role: unknown): number | null {
  if (role === 'primary') return 0;
  if (role === 'secondary') return 1;
  if (role === 'glass') return 2;
  if (role === 'transition') return 3;
  if (role === 'corner') return 4;
  return null;
}

function encodeMirrorAxis(axis: unknown): number | null {
  if (axis === 'x') return 0;
  if (axis === 'y') return 1;
  if (axis === 'z') return 2;
  return null;
}

function encodeParametrization(param: unknown): number | null {
  if (param === 'uniform') return 0;
  if (param === 'chord') return 1;
  if (param === 'centripetal') return 2;
  return null;
}

// ---- Shared Domain Region, Imprint, SurfacePatch & FeatureLine Encoders -----

function isPoint2(value: unknown): value is RustFfVec2 {
  return Array.isArray(value) && value.length === 2 && typeof value[0] === 'number';
}

function normalizeRegionInput(input: RustFfRegionInput): RustFfRegion2 {
  if (!Array.isArray(input)) return [input as RustFfShape2];
  const list = input as readonly unknown[];
  if (list.length > 0 && isPoint2(list[0])) {
    return [{ outer: input as readonly RustFfVec2[] }];
  }
  return input as RustFfRegion2;
}

function encodeHole(hole: readonly RustFfVec2[]): Uint8Array {
  const hdr = new Uint8Array(8);
  new DataView(hdr.buffer).setUint32(0, hole.length >>> 0, true);
  return concatPackets([hdr, encodeP2Array(hole)]);
}

function encodeShape2(shape: RustFfShape2): Uint8Array {
  const holes = shape.holes ?? [];
  const hdr = new Uint8Array(8);
  const dv = new DataView(hdr.buffer);
  dv.setUint32(0, shape.outer.length >>> 0, true);
  dv.setUint32(4, holes.length >>> 0, true);
  const parts: Uint8Array[] = [hdr, encodeP2Array(shape.outer)];
  for (let i = 0; i < holes.length; i++) {
    parts.push(encodeHole(holes[i] as readonly RustFfVec2[]));
  }
  return concatPackets(parts);
}

function encodeRegion2(input: RustFfRegionInput): Uint8Array {
  const shapes = normalizeRegionInput(input);
  const hdr = new Uint8Array(8);
  new DataView(hdr.buffer).setUint32(0, shapes.length >>> 0, true);
  const parts: Uint8Array[] = [hdr];
  for (let i = 0; i < shapes.length; i++) {
    parts.push(encodeShape2(shapes[i] as RustFfShape2));
  }
  return concatPackets(parts);
}

function encodeDomainRegion(region: RustFfDomainRegion): EncodeOutcome {
  let kindTag = DOMAIN_REGION_KIND_UV;
  let viewTag = 0;
  let rawRegion: RustFfRegionInput;
  if ('uv' in region) {
    rawRegion = region.uv;
  } else {
    const vt = encodeOrthoView(region.view as RustFfOrthoView);
    if (vt === null) {
      return encodeFail('view is one of front, back, right, left, top, bottom', {
        view: region.view,
      });
    }
    kindTag = DOMAIN_REGION_KIND_VIEW;
    viewTag = vt;
    rawRegion = region.region;
  }
  const hdr = new Uint8Array(24);
  const dv = new DataView(hdr.buffer);
  dv.setUint32(0, kindTag >>> 0, true);
  dv.setUint32(4, viewTag >>> 0, true);
  dv.setUint32(8, region.ring !== undefined ? DOMAIN_REGION_FLAG_HAS_RING : 0, true);
  dv.setUint32(12, 0, true);
  dv.setFloat64(16, region.ring ?? 0, true);
  return { ok: true, bytes: concatPackets([hdr, encodeRegion2(rawRegion)]) };
}

function encodeImprintFlags(imprint: RustFfSurfaceImprint): number {
  let flags = 0;
  if (imprint.role !== undefined) flags |= IMPRINT_FLAG_HAS_ROLE;
  if (imprint.tag !== undefined) flags |= IMPRINT_FLAG_HAS_TAG;
  if (imprint.material !== undefined) flags |= IMPRINT_FLAG_HAS_MATERIAL;
  return flags;
}

function encodeSurfaceImprint(imprint: RustFfSurfaceImprint): EncodeOutcome {
  const reg = encodeDomainRegion(imprint.region);
  if (!reg.ok) return reg;
  const hdr = new Uint8Array(8);
  new DataView(hdr.buffer).setUint32(0, encodeImprintFlags(imprint) >>> 0, true);
  const parts: Uint8Array[] = [hdr, reg.bytes];
  if (imprint.role !== undefined) parts.push(encodeUtf8String(imprint.role));
  if (imprint.tag !== undefined) parts.push(encodeUtf8String(imprint.tag));
  if (imprint.material !== undefined) parts.push(encodeUtf8String(imprint.material));
  return { ok: true, bytes: concatPackets(parts) };
}

function encodePatchInflections(inf: RustFfPatchInflections): EncodeOutcome {
  if (inf.u !== undefined && !isNonNegU32Int(inf.u)) {
    return encodeFail('inflections.u is a non-negative integer', { u: inf.u });
  }
  if (inf.v !== undefined && !isNonNegU32Int(inf.v)) {
    return encodeFail('inflections.v is a non-negative integer', { v: inf.v });
  }
  const out = new Uint8Array(8);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, (inf.u ?? 0) >>> 0, true);
  dv.setUint32(4, (inf.v ?? 0) >>> 0, true);
  return { ok: true, bytes: out };
}

function encodePatchTransition(tr: RustFfPatchTransition): EncodeOutcome {
  const kind = encodeTransitionKind(tr.kind);
  if (kind === null) return encodeFail("transition.kind is 'blend' or 'corner'", { kind: tr.kind });
  const cont = encodeTransitionContinuity(tr.continuity);
  if (cont === null) {
    return encodeFail("transition.continuity is 'G1' or 'G2'", { continuity: tr.continuity });
  }
  const out = new Uint8Array(16);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, kind >>> 0, true);
  dv.setUint32(4, cont >>> 0, true);
  dv.setFloat64(8, tr.gap ?? 0, true);
  return { ok: true, bytes: out };
}

function encodePatchSupport(sup: RustFfPatchSupport, patchIndex: number): EncodeOutcome {
  const offsets = typeof sup.offset === 'number' ? [sup.offset] : sup.offset;
  const sideTags: number[] = [];
  for (let i = 0; i < sup.sides.length; i++) {
    const tag = encodeSide(sup.sides[i]);
    if (tag === null) {
      return encodeFail(
        'support has sides among u0, u1, v0, v1 and one to three positive offsets',
        { patch: patchIndex, support: sup },
      );
    }
    sideTags.push(tag);
  }
  const hdrAndSides = new Uint8Array(8 + align8(sideTags.length * 4));
  const dv = new DataView(hdrAndSides.buffer);
  dv.setUint32(0, sideTags.length >>> 0, true);
  dv.setUint32(4, offsets.length >>> 0, true);
  for (let i = 0; i < sideTags.length; i++) {
    dv.setUint32(8 + i * 4, (sideTags[i] as number) >>> 0, true);
  }
  return { ok: true, bytes: concatPackets([hdrAndSides, encodeF64Array(offsets)]) };
}

function appendPatchRegions(
  parts: Uint8Array[],
  trims: readonly RustFfDomainRegion[],
  imprints: readonly RustFfSurfaceImprint[],
): EncodeOutcome | null {
  for (let i = 0; i < trims.length; i++) {
    const enc = encodeDomainRegion(trims[i] as RustFfDomainRegion);
    if (!enc.ok) return enc;
    parts.push(enc.bytes);
  }
  for (let i = 0; i < imprints.length; i++) {
    const enc = encodeSurfaceImprint(imprints[i] as RustFfSurfaceImprint);
    if (!enc.ok) return enc;
    parts.push(enc.bytes);
  }
  return null;
}

function appendPatchExtras(
  parts: Uint8Array[],
  patch: Pick<RustFfSurfacePatch, 'inflections' | 'transition' | 'support'>,
  patchIndex: number,
): EncodeOutcome | null {
  if (patch.inflections !== undefined) {
    const enc = encodePatchInflections(patch.inflections);
    if (!enc.ok) return enc;
    parts.push(enc.bytes);
  }
  if (patch.transition !== undefined) {
    const enc = encodePatchTransition(patch.transition);
    if (!enc.ok) return enc;
    parts.push(enc.bytes);
  }
  if (patch.support !== undefined) {
    const enc = encodePatchSupport(patch.support, patchIndex);
    if (!enc.ok) return enc;
    parts.push(enc.bytes);
  }
  return null;
}

function computeSurfacePatchFlags(patch: RustFfSurfacePatch): number {
  let flags = 0;
  if (patch.name !== undefined) flags |= PATCH_FLAG_HAS_NAME;
  if (patch.flip === true) flags |= PATCH_FLAG_FLIP;
  if (patch.inflections !== undefined) {
    flags |= PATCH_FLAG_HAS_INFLECTIONS;
    if (patch.inflections.u !== undefined) flags |= PATCH_FLAG_INFLECTIONS_U;
    if (patch.inflections.v !== undefined) flags |= PATCH_FLAG_INFLECTIONS_V;
  }
  if (patch.transition !== undefined) {
    flags |= PATCH_FLAG_HAS_TRANSITION;
    if (patch.transition.gap !== undefined) flags |= PATCH_FLAG_TRANSITION_GAP;
  }
  if (patch.support !== undefined) flags |= PATCH_FLAG_HAS_SUPPORT;
  return flags;
}

function encodeSurfacePatch(patch: RustFfSurfacePatch, patchIndex: number): EncodeOutcome {
  const trims = patch.trims ?? [];
  const imprints = patch.imprints ?? [];
  const hdr = new Uint8Array(16);
  const dv = new DataView(hdr.buffer);
  dv.setUint32(0, computeSurfacePatchFlags(patch) >>> 0, true);
  dv.setUint32(4, trims.length >>> 0, true);
  dv.setUint32(8, imprints.length >>> 0, true);
  dv.setUint32(12, 0, true);

  const parts: Uint8Array[] = [hdr, encodeNurbsSurfacePacket(patch.surface)];
  if (patch.name !== undefined) parts.push(encodeUtf8String(patch.name));
  const regErr = appendPatchRegions(parts, trims, imprints);
  if (regErr !== null) return regErr;
  const extraErr = appendPatchExtras(parts, patch, patchIndex);
  if (extraErr !== null) return extraErr;
  return { ok: true, bytes: concatPackets(parts) };
}

function encodeFeatureLine(line: RustFfFeatureLine): EncodeOutcome {
  let flags = 0;
  let contTag = 0;
  if (line.continuity !== undefined) {
    const c = encodeContinuity(line.continuity);
    if (c === null) {
      return encodeFail("continuity is 'G0' to 'G3'", { continuity: line.continuity });
    }
    flags |= FEATURE_FLAG_HAS_CONTINUITY;
    contTag = c;
  }
  const inflections = line.inflections;
  const rangeCount = inflections?.length ?? 0;
  if (inflections !== undefined) flags |= FEATURE_FLAG_HAS_INFLECTIONS;

  const hdr = new Uint8Array(16);
  const dv = new DataView(hdr.buffer);
  dv.setUint32(0, flags >>> 0, true);
  dv.setUint32(4, contTag >>> 0, true);
  dv.setUint32(8, rangeCount >>> 0, true);
  dv.setUint32(12, 0, true);

  const parts: Uint8Array[] = [hdr, encodeUtf8String(line.name)];
  if (inflections !== undefined) parts.push(encodeP2Array(inflections));
  parts.push(encodeNurbsCurvePacket(line.curve));
  return { ok: true, bytes: concatPackets(parts) };
}

// ---- Blend & Corner Encoders / Decoders -------------------------------------

interface EncodedRadius {
  readonly variable: boolean;
  readonly constant: number;
  readonly stationsBytes: Uint8Array | null;
  readonly stationCount: number;
}

function encodeRadiusSpec(
  radius: unknown,
):
  | { readonly ok: true; readonly value: EncodedRadius }
  | { readonly ok: false; readonly expected: string; readonly detail: Record<string, unknown> } {
  if (typeof radius === 'number') {
    return {
      ok: true,
      value: { variable: false, constant: radius, stationsBytes: null, stationCount: 0 },
    };
  }
  if (!Array.isArray(radius)) {
    return encodeFail('radius is positive, or [t, radius] stations with t rising in [0, 1]', {
      radius,
    });
  }
  const pairs: RustFfVec2[] = [];
  for (let i = 0; i < radius.length; i++) {
    const s = radius[i] as unknown;
    if (!Array.isArray(s) || s.length < 2 || typeof s[0] !== 'number' || typeof s[1] !== 'number') {
      return encodeFail('radius is positive, or [t, radius] stations with t rising in [0, 1]', {
        radius,
      });
    }
    pairs.push([s[0], s[1]]);
  }
  return {
    ok: true,
    value: {
      variable: true,
      constant: 0,
      stationsBytes: encodeP2Array(pairs),
      stationCount: pairs.length,
    },
  };
}

function validateBlendIntegers(options: RustFfBlendOptions): EncodeOutcome | null {
  if (options.stations !== undefined && !isNonNegU32Int(options.stations)) {
    return encodeFail('stations is an integer from 4 to 129', { stations: options.stations });
  }
  if (options.controlPoints !== undefined && !isNonNegU32Int(options.controlPoints)) {
    return encodeFail('controlPoints is an integer from 4 to stations', {
      controlPoints: options.controlPoints,
    });
  }
  return null;
}

function encodeBlendSides(
  sides: RustFfBlendOptions['sides'],
):
  | { readonly ok: true; readonly has: boolean; readonly a: number; readonly b: number }
  | { readonly ok: false; readonly expected: string; readonly detail: Record<string, unknown> } {
  if (sides === undefined) return { ok: true, has: false, a: 0, b: 0 };
  if (!Array.isArray(sides) || sides.length !== 2) {
    return encodeFail('sides holds two patch sides among u0, u1, v0, v1', { sides });
  }
  const a = encodeSide(sides[0]);
  const b = encodeSide(sides[1]);
  if (a === null || b === null) {
    return encodeFail('sides holds two patch sides among u0, u1, v0, v1', { sides });
  }
  return { ok: true, has: true, a, b };
}

function encodeBlendOptions(options: RustFfBlendOptions): EncodeOutcome {
  const intErr = validateBlendIntegers(options);
  if (intErr !== null) return intErr;

  let contTag = 0;
  let flags = 0;
  if (options.continuity !== undefined) {
    const c = encodeTransitionContinuity(options.continuity);
    if (c === null) return encodeFail('continuity is G1 or G2', { continuity: options.continuity });
    flags |= BLEND_FLAG_HAS_CONTINUITY;
    contTag = c;
  }

  const sidesEnc = encodeBlendSides(options.sides);
  if (!sidesEnc.ok) return sidesEnc;
  if (sidesEnc.has) flags |= BLEND_FLAG_HAS_SIDES;

  const radEnc = encodeRadiusSpec(options.radius);
  if (!radEnc.ok) return radEnc;
  if (radEnc.value.variable) flags |= BLEND_FLAG_RADIUS_VARIABLE;
  if (options.stations !== undefined) flags |= BLEND_FLAG_HAS_STATIONS;
  if (options.controlPoints !== undefined) flags |= BLEND_FLAG_HAS_CONTROL_POINTS;
  if (options.tolerance !== undefined) flags |= BLEND_FLAG_HAS_TOLERANCE;

  const hdr = new Uint8Array(48);
  const dv = new DataView(hdr.buffer);
  dv.setUint32(0, flags >>> 0, true);
  dv.setUint32(4, contTag >>> 0, true);
  dv.setUint32(8, sidesEnc.a >>> 0, true);
  dv.setUint32(12, sidesEnc.b >>> 0, true);
  dv.setUint32(16, (options.stations ?? 0) >>> 0, true);
  dv.setUint32(20, (options.controlPoints ?? 0) >>> 0, true);
  dv.setUint32(24, radEnc.value.stationCount >>> 0, true);
  dv.setUint32(28, 0, true);
  dv.setFloat64(32, radEnc.value.constant, true);
  dv.setFloat64(40, options.tolerance ?? 0, true);

  if (radEnc.value.stationsBytes !== null) {
    return { ok: true, bytes: concatPackets([hdr, radEnc.value.stationsBytes]) };
  }
  return { ok: true, bytes: hdr };
}

function encodeSurfaceBlend(blend: RustFfSurfaceBlend, index: number): EncodeOutcome {
  if (
    !Array.isArray(blend?.between) ||
    blend.between.length !== 2 ||
    typeof blend.between[0] !== 'string' ||
    typeof blend.between[1] !== 'string'
  ) {
    return encodeFail('a blend names two distinct patches, each name unique in the call', {
      blend: index,
      between: blend?.between,
    });
  }
  const optsEnc = encodeBlendOptions(blend);
  if (!optsEnc.ok) return optsEnc;

  const hdr = new Uint8Array(8);
  const flags = blend.name !== undefined ? SURFACE_BLEND_FLAG_HAS_NAME : 0;
  new DataView(hdr.buffer).setUint32(0, flags >>> 0, true);
  const parts: Uint8Array[] = [
    hdr,
    encodeUtf8String(blend.between[0]),
    encodeUtf8String(blend.between[1]),
  ];
  if (blend.name !== undefined) parts.push(encodeUtf8String(blend.name));
  parts.push(optsEnc.bytes);
  return { ok: true, bytes: concatPackets(parts) };
}

function encodeSurfaceCorner(corner: RustFfSurfaceCorner, index: number): EncodeOutcome {
  if (!Array.isArray(corner?.blends)) {
    return encodeFail('a corner names at least 3 blends', {
      corner: index,
      blends: corner?.blends,
    });
  }
  let flags = 0;
  let contTag = 0;
  if (corner.continuity !== undefined) {
    const c = encodeTransitionContinuity(corner.continuity);
    if (c === null) {
      return encodeFail("corner continuity is 'G1' or 'G2'", {
        corner: index,
        continuity: corner.continuity,
      });
    }
    flags |= CORNER_FLAG_HAS_CONTINUITY;
    contTag = c;
  }
  if (corner.name !== undefined) flags |= CORNER_FLAG_HAS_NAME;

  const hdr = new Uint8Array(24);
  const dv = new DataView(hdr.buffer);
  dv.setUint32(0, flags >>> 0, true);
  dv.setUint32(4, contTag >>> 0, true);
  dv.setUint32(8, corner.blends.length >>> 0, true);
  dv.setUint32(12, 0, true);
  dv.setFloat64(16, typeof corner.setback === 'number' ? corner.setback : Number.NaN, true);

  const parts: Uint8Array[] = [hdr];
  for (let i = 0; i < corner.blends.length; i++) {
    parts.push(encodeUtf8String(String(corner.blends[i])));
  }
  if (corner.name !== undefined) parts.push(encodeUtf8String(corner.name));
  return { ok: true, bytes: concatPackets(parts) };
}

function readP2Array(dv: DataView, offset: number, count: number): readonly RustFfVec2[] {
  const out: RustFfVec2[] = new Array(count);
  let off = offset;
  for (let i = 0; i < count; i++) {
    out[i] = [dv.getFloat64(off, true), dv.getFloat64(off + 8, true)];
    off += 16;
  }
  return out;
}

function decodeBlendResult(blob: Uint8Array): RustFfBlendResult {
  const dv = new DataView(blob.buffer, blob.byteOffset, blob.byteLength);
  const sideA = decodeSide(dv.getUint32(0, true));
  const sideB = decodeSide(dv.getUint32(4, true));
  const trimALen = dv.getUint32(8, true);
  const trimBLen = dv.getUint32(12, true);
  const setbackMin = dv.getFloat64(16, true);
  const setbackMax = dv.getFloat64(24, true);
  const gap = dv.getFloat64(32, true);

  const trimA = readP2Array(dv, 40, trimALen);
  const trimBOff = 40 + trimALen * 16;
  const trimB = readP2Array(dv, trimBOff, trimBLen);
  const blend = decodeNurbsSurfacePacket(blob, trimBOff + trimBLen * 16).surface;
  return {
    trimA,
    trimB,
    blend,
    setback: [setbackMin, setbackMax],
    gap,
    sides: [sideA, sideB],
  };
}

type PatchMetaJson = Omit<RustFfSurfacePatch, 'surface'>;

interface ResolveBlendsMetaJson {
  readonly patchMetas: readonly PatchMetaJson[];
  readonly reports: readonly RustFfBlendResolveReport[];
  readonly diagnostics: readonly RustFfSurfaceDiagnostic[];
}

function decodeSurfaceArrayAndJson(blob: Uint8Array): {
  readonly surfaces: readonly RustNurbsSurface[];
  readonly jsonBytes: Uint8Array;
} {
  const dv = new DataView(blob.buffer, blob.byteOffset, blob.byteLength);
  const count = dv.getUint32(0, true);
  const jsonLen = dv.getUint32(4, true);
  const surfaces: RustNurbsSurface[] = new Array(count);
  let off = 8;
  for (let i = 0; i < count; i++) {
    const dec = decodeNurbsSurfacePacket(blob, off);
    surfaces[i] = dec.surface;
    off = dec.nextOffset;
  }
  return { surfaces, jsonBytes: blob.subarray(off, off + jsonLen) };
}

function combinePatches(
  surfaces: readonly RustNurbsSurface[],
  metas: readonly PatchMetaJson[],
): readonly RustFfSurfacePatch[] {
  const out: RustFfSurfacePatch[] = new Array(surfaces.length);
  for (let i = 0; i < surfaces.length; i++) {
    out[i] = { ...(metas[i] as PatchMetaJson), surface: surfaces[i] as RustNurbsSurface };
  }
  return out;
}

function decodeResolveBlendsOutput(blob: Uint8Array): RustFfResolveBlendsResult {
  const { surfaces, jsonBytes } = decodeSurfaceArrayAndJson(blob);
  const meta = JSON.parse(textDecoder.decode(jsonBytes), reviveNumber) as ResolveBlendsMetaJson;
  return {
    patches: combinePatches(surfaces, meta.patchMetas),
    reports: meta.reports,
    diagnostics: meta.diagnostics,
  };
}

// ---- 1. blendSurfaces & 2. resolveBlends ------------------------------------

/**
 * Rolling-ball G1/G2 surface blend between two NURBS surfaces sharing a side
 * (`mk_ff_bl_blend_surfaces`).
 */
export function rustFfBlendSurfaces(
  a: RustNurbsSurface,
  b: RustNurbsSurface,
  options: RustFfBlendOptions,
): KernelResult<RustFfDomainOutcome<RustFfBlendResult>> {
  const optsEnc = encodeBlendOptions(options);
  if (!optsEnc.ok) return invalidArgOutcome(optsEnc.expected, optsEnc.detail);
  const packet = concatPackets([
    optsEnc.bytes,
    encodeNurbsSurfacePacket(a),
    encodeNurbsSurfacePacket(b),
  ]);
  return invokeBlob(
    packet,
    (wasm, ptr, len) => wasm.mk_ff_bl_blend_surfaces(ptr, len),
    decodeBlendResult,
  );
}

function encodeResolveBlendsPayload(
  patches: readonly RustFfSurfacePatch[],
  blends: readonly RustFfSurfaceBlend[],
  corners: readonly RustFfSurfaceCorner[],
): EncodeOutcome {
  const hdr = new Uint8Array(16);
  const dv = new DataView(hdr.buffer);
  dv.setUint32(0, patches.length >>> 0, true);
  dv.setUint32(4, blends.length >>> 0, true);
  dv.setUint32(8, corners.length >>> 0, true);
  dv.setUint32(12, 0, true);

  const parts: Uint8Array[] = [hdr];
  for (let i = 0; i < patches.length; i++) {
    const enc = encodeSurfacePatch(patches[i] as RustFfSurfacePatch, i);
    if (!enc.ok) return enc;
    parts.push(enc.bytes);
  }
  for (let i = 0; i < blends.length; i++) {
    const enc = encodeSurfaceBlend(blends[i] as RustFfSurfaceBlend, i);
    if (!enc.ok) return enc;
    parts.push(enc.bytes);
  }
  for (let i = 0; i < corners.length; i++) {
    const enc = encodeSurfaceCorner(corners[i] as RustFfSurfaceCorner, i);
    if (!enc.ok) return enc;
    parts.push(enc.bytes);
  }
  return { ok: true, bytes: concatPackets(parts) };
}

/**
 * Apply setback corners and rolling-ball blends to a patch list (`mk_ff_bl_resolve_blends`).
 */
export function rustFfResolveBlends(
  patches: readonly RustFfSurfacePatch[],
  blends: readonly RustFfSurfaceBlend[],
  corners: readonly RustFfSurfaceCorner[] = [],
): KernelResult<RustFfDomainOutcome<RustFfResolveBlendsResult>> {
  const encoded = encodeResolveBlendsPayload(patches, blends, corners);
  if (!encoded.ok) return invalidArgOutcome(encoded.expected, encoded.detail);
  return invokeBlob(
    encoded.bytes,
    (wasm, ptr, len) => wasm.mk_ff_bl_resolve_blends(ptr, len),
    decodeResolveBlendsOutput,
  );
}

// ---- Layout Encoders --------------------------------------------------------

function encodePointGrid(rows: readonly (readonly RustNurbsVec3[])[]): {
  readonly nRows: number;
  readonly nCols: number;
  readonly ragged: boolean;
  readonly bytes: Uint8Array;
} {
  const nRows = rows.length;
  const nCols = rows[0]?.length ?? 0;
  let ragged = false;
  for (let i = 0; i < nRows; i++) {
    if ((rows[i] as readonly RustNurbsVec3[]).length !== nCols) {
      ragged = true;
      break;
    }
  }
  if (!ragged) {
    const parts: Uint8Array[] = new Array(nRows);
    for (let i = 0; i < nRows; i++) {
      parts[i] = encodeP3Array(rows[i] as readonly RustNurbsVec3[]);
    }
    return { nRows, nCols, ragged: false, bytes: concatPackets(parts) };
  }
  const parts: Uint8Array[] = [];
  for (let i = 0; i < nRows; i++) {
    const row = rows[i] as readonly RustNurbsVec3[];
    const rh = new Uint8Array(8);
    new DataView(rh.buffer).setUint32(0, row.length >>> 0, true);
    parts.push(rh, encodeP3Array(row));
  }
  return { nRows, nCols, ragged: true, bytes: concatPackets(parts) };
}

function encodeFitBoundaryFlags(bnd: RustNurbsFitBoundaries | undefined): number {
  if (bnd === undefined) return 0;
  let flags = 0;
  if (bnd.u0 !== undefined) flags |= LFIT_FLAG_HAS_BOUNDARY_U0;
  if (bnd.u1 !== undefined) flags |= LFIT_FLAG_HAS_BOUNDARY_U1;
  if (bnd.v0 !== undefined) flags |= LFIT_FLAG_HAS_BOUNDARY_V0;
  if (bnd.v1 !== undefined) flags |= LFIT_FLAG_HAS_BOUNDARY_V1;
  return flags;
}

function appendFitBoundaryCurves(
  parts: Uint8Array[],
  bnd: RustNurbsFitBoundaries | undefined,
): void {
  if (bnd === undefined) return;
  if (bnd.u0 !== undefined) parts.push(encodeNurbsCurvePacket(bnd.u0));
  if (bnd.u1 !== undefined) parts.push(encodeNurbsCurvePacket(bnd.u1));
  if (bnd.v0 !== undefined) parts.push(encodeNurbsCurvePacket(bnd.v0));
  if (bnd.v1 !== undefined) parts.push(encodeNurbsCurvePacket(bnd.v1));
}

function encodeLayoutFitHeader(
  fit: RustFfLayoutFitSpec,
  flags: number,
  maxNetU: number,
  maxNetV: number,
  paramKind: number,
  nRows: number,
  nCols: number,
): Uint8Array {
  const hdr = new Uint8Array(64);
  const dv = new DataView(hdr.buffer);
  dv.setUint32(0, flags >>> 0, true);
  dv.setUint32(4, maxNetU >>> 0, true);
  dv.setUint32(8, maxNetV >>> 0, true);
  dv.setUint32(12, paramKind >>> 0, true);
  dv.setUint32(16, nRows >>> 0, true);
  dv.setUint32(20, nCols >>> 0, true);
  dv.setUint32(24, (fit.parameters?.u.length ?? 0) >>> 0, true);
  dv.setUint32(28, (fit.parameters?.v.length ?? 0) >>> 0, true);
  dv.setFloat64(32, fit.maxError ?? 0, true);
  dv.setFloat64(40, fit.fair?.stretch ?? 0, true);
  dv.setFloat64(48, fit.fair?.bend ?? 0, true);
  dv.setFloat64(56, fit.fair?.rate ?? 0, true);
  return hdr;
}

function encodeLayoutFitSpec(fit: RustFfLayoutFitSpec): EncodeOutcome {
  let flags = encodeFitBoundaryFlags(fit.boundaries);
  let maxNetU = 0;
  let maxNetV = 0;
  if (fit.maxNet !== undefined) {
    if (!isNonNegU32Int(fit.maxNet[0]) || !isNonNegU32Int(fit.maxNet[1])) {
      return encodeFail('maxNet holds two integers >= degree + 1', { maxNet: fit.maxNet });
    }
    flags |= LFIT_FLAG_HAS_MAX_NET;
    maxNetU = fit.maxNet[0];
    maxNetV = fit.maxNet[1];
  }
  let paramKind = 0;
  if (fit.parametrization !== undefined) {
    const pk = encodeParametrization(fit.parametrization);
    if (pk === null) {
      return encodeFail("parametrization is 'uniform', 'chord', or 'centripetal'", {
        parametrization: fit.parametrization,
      });
    }
    flags |= LFIT_FLAG_HAS_PARAM_KIND;
    paramKind = pk;
  }
  if (fit.maxError !== undefined) flags |= LFIT_FLAG_HAS_MAX_ERROR;
  if (fit.fair !== undefined) flags |= LFIT_FLAG_HAS_FAIR;
  if (fit.parameters !== undefined) flags |= LFIT_FLAG_HAS_PARAMETERS;

  const grid = encodePointGrid(fit.points);
  if (grid.ragged) flags |= LFIT_FLAG_RAGGED_GRID;

  const hdr = encodeLayoutFitHeader(
    fit,
    flags,
    maxNetU,
    maxNetV,
    paramKind,
    grid.nRows,
    grid.nCols,
  );
  const parts: Uint8Array[] = [hdr, grid.bytes];
  if (fit.parameters !== undefined) {
    parts.push(encodeF64Array(fit.parameters.u), encodeF64Array(fit.parameters.v));
  }
  appendFitBoundaryCurves(parts, fit.boundaries);
  return { ok: true, bytes: concatPackets(parts) };
}

function parseSideRef(raw: unknown): { readonly id: string; readonly sideTag: number } | null {
  if (typeof raw !== 'string') return null;
  const at = raw.lastIndexOf(':');
  if (at <= 0) return null;
  const sideTag = encodeSide(raw.slice(at + 1));
  if (sideTag === null) return null;
  return { id: raw.slice(0, at), sideTag };
}

function encodeLayoutSideTo(
  decl: {
    readonly to: RustFfSideRef | readonly RustFfSideRef[];
    readonly continuity: RustNurbsContinuity;
    readonly feature?: string;
  },
  here: string,
): EncodeOutcome {
  const cont = encodeContinuity(decl.continuity);
  if (cont === null) {
    return encodeFail("continuity is 'G0' to 'G3'", { side: here, continuity: decl.continuity });
  }
  const targets = Array.isArray(decl.to) ? decl.to : [decl.to];
  const flags = decl.feature !== undefined ? LAYOUT_SIDE_FLAG_HAS_FEATURE : 0;
  const hdr = new Uint8Array(16);
  const dv = new DataView(hdr.buffer);
  dv.setUint32(0, LAYOUT_SIDE_TO, true);
  dv.setUint32(4, cont >>> 0, true);
  dv.setUint32(8, targets.length >>> 0, true);
  dv.setUint32(12, flags >>> 0, true);

  const parts: Uint8Array[] = [hdr];
  for (let i = 0; i < targets.length; i++) {
    const parsed = parseSideRef(targets[i]);
    if (parsed === null) {
      return encodeFail("to names another patch side as 'id:side'", {
        side: here,
        to: targets[i],
      });
    }
    const th = new Uint8Array(8);
    new DataView(th.buffer).setUint32(0, parsed.sideTag >>> 0, true);
    parts.push(th, encodeUtf8String(parsed.id));
  }
  if (decl.feature !== undefined) parts.push(encodeUtf8String(decl.feature));
  return { ok: true, bytes: concatPackets(parts) };
}

function encodeLayoutSideMirror(
  decl: { readonly mirror: RustFfMirrorAxis; readonly continuity?: RustNurbsContinuity },
  here: string,
): EncodeOutcome {
  const axis = encodeMirrorAxis(decl.mirror);
  if (axis === null) return encodeFail("mirror is 'x', 'y' or 'z'", { side: here });
  let flags = 0;
  let cont = 0;
  if (decl.continuity !== undefined) {
    const c = encodeContinuity(decl.continuity);
    if (c === null) return encodeFail("continuity is 'G0' to 'G3'", { side: here });
    flags |= LAYOUT_SIDE_FLAG_HAS_CONTINUITY;
    cont = c;
  }
  const hdr = new Uint8Array(16);
  const dv = new DataView(hdr.buffer);
  dv.setUint32(0, LAYOUT_SIDE_MIRROR, true);
  dv.setUint32(4, axis >>> 0, true);
  dv.setUint32(8, cont >>> 0, true);
  dv.setUint32(12, flags >>> 0, true);
  return { ok: true, bytes: hdr };
}

function encodeLayoutSide(decl: unknown, here: string): EncodeOutcome {
  if (decl === null || typeof decl !== 'object') {
    return encodeFail('a side declaration is { to }, { feature }, { mirror } or { free }', {
      side: here,
    });
  }
  if ('to' in decl) {
    return encodeLayoutSideTo(
      decl as {
        readonly to: RustFfSideRef | readonly RustFfSideRef[];
        readonly continuity: RustNurbsContinuity;
        readonly feature?: string;
      },
      here,
    );
  }
  if ('feature' in decl) {
    const feat = (decl as { readonly feature: unknown }).feature;
    if (typeof feat !== 'string') {
      return encodeFail('a feature side names a line listed in featureLines', {
        side: here,
        feature: feat,
      });
    }
    const hdr = new Uint8Array(16);
    new DataView(hdr.buffer).setUint32(0, LAYOUT_SIDE_FEATURE, true);
    return { ok: true, bytes: concatPackets([hdr, encodeUtf8String(feat)]) };
  }
  if ('mirror' in decl) {
    return encodeLayoutSideMirror(
      decl as { readonly mirror: RustFfMirrorAxis; readonly continuity?: RustNurbsContinuity },
      here,
    );
  }
  if ('free' in decl && (decl as { readonly free: unknown }).free === true) {
    const hdr = new Uint8Array(16);
    new DataView(hdr.buffer).setUint32(0, LAYOUT_SIDE_FREE, true);
    return { ok: true, bytes: hdr };
  }
  return encodeFail('a side declaration is { to }, { feature }, { mirror } or { free }', {
    side: here,
  });
}

function validateLayoutPatchPair(
  pair: readonly [number, number] | undefined,
  key: 'degree' | 'net',
  patchId: string,
): EncodeOutcome | null {
  if (pair === undefined) return null;
  if (!Array.isArray(pair) || pair.length !== 2 || !isPosU32Int(pair[0]) || !isPosU32Int(pair[1])) {
    return encodeFail(`${key} holds two integers >= 1`, { patch: patchId, [key]: pair });
  }
  return null;
}

function encodeLayoutPatchSides(
  patch: RustFfLayoutPatch,
):
  | { readonly ok: true; readonly mask: number; readonly parts: readonly Uint8Array[] }
  | { readonly ok: false; readonly expected: string; readonly detail: Record<string, unknown> } {
  const sides = patch.sides;
  if (sides === undefined) return { ok: true, mask: 0, parts: [] };
  const keys = Object.keys(sides);
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i] as string;
    if (encodeSide(k) === null) {
      return encodeFail("sides are keyed by 'u0', 'u1', 'v0' or 'v1'", {
        patch: patch.id,
        side: k,
      });
    }
  }
  let mask = 0;
  const parts: Uint8Array[] = [];
  for (let i = 0; i < PATCH_SIDE_ORDER.length; i++) {
    const side = PATCH_SIDE_ORDER[i] as RustNurbsPatchSide;
    const decl = sides[side];
    if (decl === undefined) continue;
    const enc = encodeLayoutSide(decl, `${patch.id}:${side}`);
    if (!enc.ok) return enc;
    mask |= PATCH_SIDE_FLAGS[i] as number;
    parts.push(enc.bytes);
  }
  return { ok: true, mask, parts };
}

function computeLayoutPatchFlags(patch: RustFfLayoutPatch, sideMask: number): number {
  let flags = sideMask;
  if (patch.degree !== undefined) flags |= LPATCH_FLAG_HAS_DEGREE;
  if (patch.net !== undefined) flags |= LPATCH_FLAG_HAS_NET;
  if (patch.panel !== undefined) flags |= LPATCH_FLAG_HAS_PANEL;
  if (patch.surface !== undefined) flags |= LPATCH_FLAG_HAS_SURFACE;
  if (patch.fit !== undefined) flags |= LPATCH_FLAG_HAS_FIT;
  if (patch.flip === true) flags |= LPATCH_FLAG_FLIP;
  if (patch.inflections !== undefined) {
    flags |= LPATCH_FLAG_HAS_INFLECTIONS;
    if (patch.inflections.u !== undefined) flags |= LPATCH_FLAG_INFLECTIONS_U;
    if (patch.inflections.v !== undefined) flags |= LPATCH_FLAG_INFLECTIONS_V;
  }
  if (patch.transition !== undefined) {
    flags |= LPATCH_FLAG_HAS_TRANSITION;
    if (patch.transition.gap !== undefined) flags |= LPATCH_FLAG_TRANSITION_GAP;
  }
  if (patch.support !== undefined) flags |= LPATCH_FLAG_HAS_SUPPORT;
  return flags;
}

function encodeLayoutPatchHeader(
  patch: RustFfLayoutPatch,
  roleTag: number,
  flags: number,
  trimCount: number,
  imprintCount: number,
): Uint8Array {
  const hdr = new Uint8Array(32);
  const dv = new DataView(hdr.buffer);
  dv.setUint32(0, flags >>> 0, true);
  dv.setUint32(4, roleTag >>> 0, true);
  dv.setUint32(8, (patch.degree?.[0] ?? 0) >>> 0, true);
  dv.setUint32(12, (patch.degree?.[1] ?? 0) >>> 0, true);
  dv.setUint32(16, (patch.net?.[0] ?? 0) >>> 0, true);
  dv.setUint32(20, (patch.net?.[1] ?? 0) >>> 0, true);
  dv.setUint32(24, trimCount >>> 0, true);
  dv.setUint32(28, imprintCount >>> 0, true);
  return hdr;
}

function encodeLayoutPatch(patch: RustFfLayoutPatch, index: number): EncodeOutcome {
  if (typeof patch?.id !== 'string') {
    return encodeFail('every layout patch has a unique non-empty id', { index });
  }
  const roleTag = encodePatchRole(patch.role);
  if (roleTag === null) {
    return encodeFail('role is one of primary, secondary, glass, transition, corner', {
      patch: patch.id,
      role: patch.role,
    });
  }
  const degErr = validateLayoutPatchPair(patch.degree, 'degree', patch.id);
  if (degErr !== null) return degErr;
  const netErr = validateLayoutPatchPair(patch.net, 'net', patch.id);
  if (netErr !== null) return netErr;

  const sidesEnc = encodeLayoutPatchSides(patch);
  if (!sidesEnc.ok) return sidesEnc;

  const trims = patch.trims ?? [];
  const imprints = patch.imprints ?? [];
  const flags = computeLayoutPatchFlags(patch, sidesEnc.mask);
  const hdr = encodeLayoutPatchHeader(patch, roleTag, flags, trims.length, imprints.length);

  const parts: Uint8Array[] = [hdr, encodeUtf8String(patch.id)];
  if (patch.panel !== undefined) parts.push(encodeUtf8String(patch.panel));
  if (patch.surface !== undefined) parts.push(encodeNurbsSurfacePacket(patch.surface));
  if (patch.fit !== undefined) {
    const fitEnc = encodeLayoutFitSpec(patch.fit);
    if (!fitEnc.ok) return fitEnc;
    parts.push(fitEnc.bytes);
  }
  for (let i = 0; i < sidesEnc.parts.length; i++) {
    parts.push(sidesEnc.parts[i] as Uint8Array);
  }
  const regErr = appendPatchRegions(parts, trims, imprints);
  if (regErr !== null) return regErr;
  const extraErr = appendPatchExtras(parts, patch, index);
  if (extraErr !== null) return extraErr;
  return { ok: true, bytes: concatPackets(parts) };
}

function appendLayoutSpecCollections(
  parts: Uint8Array[],
  featureLines: readonly string[],
  blends: readonly RustFfSurfaceBlend[],
  corners: readonly RustFfSurfaceCorner[],
): EncodeOutcome | null {
  for (let i = 0; i < featureLines.length; i++) {
    const name = featureLines[i];
    if (typeof name !== 'string') return encodeFail('featureLines holds feature line names', {});
    parts.push(encodeUtf8String(name));
  }
  for (let i = 0; i < blends.length; i++) {
    const enc = encodeSurfaceBlend(blends[i] as RustFfSurfaceBlend, i);
    if (!enc.ok) return enc;
    parts.push(enc.bytes);
  }
  for (let i = 0; i < corners.length; i++) {
    const enc = encodeSurfaceCorner(corners[i] as RustFfSurfaceCorner, i);
    if (!enc.ok) return enc;
    parts.push(enc.bytes);
  }
  return null;
}

function encodeLayoutSpec(spec: RustFfPatchLayoutSpec): EncodeOutcome {
  if (spec === null || typeof spec !== 'object' || !Array.isArray(spec.patches)) {
    return encodeFail('a layout has at least one patch', {});
  }
  const featureLines = spec.featureLines ?? [];
  const blends = spec.blends ?? [];
  const corners = spec.corners ?? [];
  const hdr = new Uint8Array(24);
  const dv = new DataView(hdr.buffer);
  dv.setUint32(0, spec.name !== undefined ? LSPEC_FLAG_HAS_NAME : 0, true);
  dv.setUint32(4, spec.patches.length >>> 0, true);
  dv.setUint32(8, featureLines.length >>> 0, true);
  dv.setUint32(12, blends.length >>> 0, true);
  dv.setUint32(16, corners.length >>> 0, true);
  dv.setUint32(20, 0, true);

  const parts: Uint8Array[] = [hdr];
  if (spec.name !== undefined) parts.push(encodeUtf8String(spec.name));
  for (let i = 0; i < spec.patches.length; i++) {
    const enc = encodeLayoutPatch(spec.patches[i] as RustFfLayoutPatch, i);
    if (!enc.ok) return enc;
    parts.push(enc.bytes);
  }
  const colErr = appendLayoutSpecCollections(parts, featureLines, blends, corners);
  if (colErr !== null) return colErr;
  return { ok: true, bytes: concatPackets(parts) };
}

function encodeLayoutEdge(edge: RustFfLayoutEdge): EncodeOutcome {
  const sa = encodeSide(edge.sideA);
  const sb = encodeSide(edge.sideB);
  const cont = encodeContinuity(edge.continuity);
  if (sa === null || sb === null || cont === null) {
    return encodeFail('layout edge has valid sides and continuity', { edge });
  }
  const hdr = new Uint8Array(16);
  const dv = new DataView(hdr.buffer);
  dv.setUint32(0, sa >>> 0, true);
  dv.setUint32(4, sb >>> 0, true);
  dv.setUint32(8, cont >>> 0, true);
  dv.setUint32(12, edge.partial ? 1 : 0, true);
  return {
    ok: true,
    bytes: concatPackets([hdr, encodeUtf8String(edge.a), encodeUtf8String(edge.b)]),
  };
}

function encodeResolvedLayout(layout: RustFfResolvedLayout): EncodeOutcome {
  const specEnc = encodeLayoutSpec(layout.spec);
  if (!specEnc.ok) return specEnc;
  const hdr = new Uint8Array(8);
  new DataView(hdr.buffer).setUint32(0, layout.edges.length >>> 0, true);
  const parts: Uint8Array[] = [hdr, encodeUtf8String(layout.name), specEnc.bytes];
  for (let i = 0; i < layout.edges.length; i++) {
    const enc = encodeLayoutEdge(layout.edges[i] as RustFfLayoutEdge);
    if (!enc.ok) return enc;
    parts.push(enc.bytes);
  }
  return { ok: true, bytes: concatPackets(parts) };
}

function appendNamedSurfaceMap(
  parts: Uint8Array[],
  map: ReadonlyMap<string, RustNurbsSurface>,
): void {
  for (const [id, surface] of map) {
    parts.push(encodeUtf8String(id), encodeNurbsSurfacePacket(surface));
  }
}

// ---- 3. resolveLayout, 4. buildLayout, 5. layoutPatches, 6. checkLayout -----

interface ResolvedLayoutJson {
  readonly name: string;
  readonly edges: readonly RustFfLayoutEdge[];
}

/**
 * Validate a patch layout's structure, roles, side declarations, and references
 * (`mk_ff_bl_layout_op`, op `0`).
 */
export function rustFfResolveLayout(
  spec: RustFfPatchLayoutSpec,
): KernelResult<RustFfDomainOutcome<RustFfResolvedLayout>> {
  const encoded = encodeLayoutSpec(spec);
  if (!encoded.ok) return invalidArgOutcome(encoded.expected, encoded.detail);
  return invokeBlob(
    encoded.bytes,
    (wasm, ptr, len) => wasm.mk_ff_bl_layout_op(LAYOUT_OP_RESOLVE, ptr, len),
    (blob) => {
      const parsed = JSON.parse(textDecoder.decode(blob), reviveNumber) as ResolvedLayoutJson;
      return { name: parsed.name, spec, edges: parsed.edges };
    },
  );
}

interface BuildLayoutFitJson {
  readonly id: string;
  readonly rms: number;
  readonly max: number;
  readonly converged: boolean;
  readonly maxError?: number;
}

interface BuildLayoutMetaJson {
  readonly surfaceIds: readonly string[];
  readonly fits: readonly BuildLayoutFitJson[];
}

function decodeBuildLayoutOutput(blob: Uint8Array): RustFfBuildLayoutResult {
  const { surfaces: surfList, jsonBytes } = decodeSurfaceArrayAndJson(blob);
  const meta = JSON.parse(textDecoder.decode(jsonBytes), reviveNumber) as BuildLayoutMetaJson;
  const surfaces = new Map<string, RustNurbsSurface>();
  for (let i = 0; i < surfList.length; i++) {
    surfaces.set(meta.surfaceIds[i] as string, surfList[i] as RustNurbsSurface);
  }
  const fits = new Map<string, RustFfLayoutFit>();
  for (let i = 0; i < meta.fits.length; i++) {
    const f = meta.fits[i] as BuildLayoutFitJson;
    const entry: RustFfLayoutFit =
      f.maxError !== undefined
        ? { rms: f.rms, max: f.max, converged: f.converged, maxError: f.maxError }
        : { rms: f.rms, max: f.max, converged: f.converged };
    fits.set(f.id, entry);
  }
  return { surfaces, fits };
}

/**
 * Fit point-grid patches and match mirror/shared sides in role order
 * (`mk_ff_bl_layout_op`, op `1`).
 */
export function rustFfBuildLayout(
  layout: RustFfResolvedLayout,
): KernelResult<RustFfDomainOutcome<RustFfBuildLayoutResult>> {
  const encoded = encodeResolvedLayout(layout);
  if (!encoded.ok) return invalidArgOutcome(encoded.expected, encoded.detail);
  return invokeBlob(
    encoded.bytes,
    (wasm, ptr, len) => wasm.mk_ff_bl_layout_op(LAYOUT_OP_BUILD, ptr, len),
    decodeBuildLayoutOutput,
  );
}

function decodeLayoutPatchesOutput(blob: Uint8Array): readonly RustFfSurfacePatch[] {
  const { surfaces, jsonBytes } = decodeSurfaceArrayAndJson(blob);
  const metas = JSON.parse(textDecoder.decode(jsonBytes), reviveNumber) as readonly PatchMetaJson[];
  return combinePatches(surfaces, metas);
}

/**
 * Convert built layout surfaces into a `SurfacePatch` list ready for tessellation
 * (`mk_ff_bl_layout_op`, op `2`).
 */
export function rustFfLayoutPatches(
  layout: RustFfResolvedLayout,
  built: ReadonlyMap<string, RustNurbsSurface>,
): KernelResult<RustFfDomainOutcome<readonly RustFfSurfacePatch[]>> {
  const layoutEnc = encodeResolvedLayout(layout);
  if (!layoutEnc.ok) return invalidArgOutcome(layoutEnc.expected, layoutEnc.detail);
  const hdr = new Uint8Array(8);
  new DataView(hdr.buffer).setUint32(0, built.size >>> 0, true);
  const parts: Uint8Array[] = [hdr, layoutEnc.bytes];
  appendNamedSurfaceMap(parts, built);
  return invokeBlob(
    concatPackets(parts),
    (wasm, ptr, len) => wasm.mk_ff_bl_layout_op(LAYOUT_OP_PATCHES, ptr, len),
    decodeLayoutPatchesOutput,
  );
}

function computeCheckOptFlagsA(options: RustFfLayoutCheckOptions): number {
  let flags = 0;
  if (options.position !== undefined) flags |= LCHECK_FLAG_POSITION;
  if (options.angle !== undefined) flags |= LCHECK_FLAG_ANGLE;
  if (options.curvature !== undefined) flags |= LCHECK_FLAG_CURVATURE;
  if (options.transitionCurvature !== undefined) flags |= LCHECK_FLAG_TRANSITION_CURVATURE;
  if (options.rate !== undefined) flags |= LCHECK_FLAG_RATE;
  if (options.featureTolerance !== undefined) flags |= LCHECK_FLAG_FEATURE_TOLERANCE;
  return flags;
}

function computeCheckOptFlagsB(options: RustFfLayoutCheckOptions): number {
  let flags = 0;
  if (options.fitTolerance !== undefined) flags |= LCHECK_FLAG_FIT_TOLERANCE;
  if (options.highlight?.parallel !== undefined) flags |= LCHECK_FLAG_HIGHLIGHT_PARALLEL;
  if (options.highlight?.across !== undefined) flags |= LCHECK_FLAG_HIGHLIGHT_ACROSS;
  if (options.cornerAngle !== undefined) flags |= LCHECK_FLAG_CORNER_ANGLE;
  if (options.shortSide !== undefined) flags |= LCHECK_FLAG_SHORT_SIDE;
  return flags;
}

function computeStateFlags(state: RustFfLayoutState): number {
  let flags = 0;
  if (state.built !== undefined) flags |= LSTATE_HAS_BUILT;
  if (state.fits !== undefined) flags |= LSTATE_HAS_FITS;
  if (state.corners !== undefined) flags |= LSTATE_HAS_CORNERS;
  return flags;
}

function encodeCheckLayoutHeader(
  lineCount: number,
  options: RustFfLayoutCheckOptions,
  state: RustFfLayoutState,
): Uint8Array {
  const hdr = new Uint8Array(112);
  const dv = new DataView(hdr.buffer);
  dv.setUint32(0, (computeCheckOptFlagsA(options) | computeCheckOptFlagsB(options)) >>> 0, true);
  dv.setUint32(4, computeStateFlags(state) >>> 0, true);
  dv.setUint32(8, lineCount >>> 0, true);
  dv.setUint32(12, (state.built?.size ?? 0) >>> 0, true);
  dv.setUint32(16, (state.fits?.size ?? 0) >>> 0, true);
  dv.setUint32(20, (state.corners?.size ?? 0) >>> 0, true);
  dv.setFloat64(24, options.position ?? 0, true);
  dv.setFloat64(32, options.angle ?? 0, true);
  dv.setFloat64(40, options.curvature ?? 0, true);
  dv.setFloat64(48, options.transitionCurvature ?? 0, true);
  dv.setFloat64(56, options.rate ?? 0, true);
  dv.setFloat64(64, options.featureTolerance ?? 0, true);
  dv.setFloat64(72, options.fitTolerance ?? 0, true);
  dv.setFloat64(80, options.highlight?.parallel ?? 0, true);
  dv.setFloat64(88, options.highlight?.across ?? 0, true);
  dv.setFloat64(96, options.cornerAngle ?? 0, true);
  dv.setFloat64(104, options.shortSide ?? 0, true);
  return hdr;
}

function appendLayoutFitsMap(
  parts: Uint8Array[],
  fits: ReadonlyMap<string, RustFfLayoutFit>,
): void {
  for (const [id, fit] of fits) {
    let flags = fit.converged ? LFIT_RES_CONVERGED : 0;
    if (fit.maxError !== undefined) flags |= LFIT_RES_HAS_MAX_ERROR;
    const hdr = new Uint8Array(32);
    const dv = new DataView(hdr.buffer);
    dv.setUint32(0, flags >>> 0, true);
    dv.setUint32(4, 0, true);
    dv.setFloat64(8, fit.rms, true);
    dv.setFloat64(16, fit.max, true);
    dv.setFloat64(24, fit.maxError ?? 0, true);
    parts.push(hdr, encodeUtf8String(id));
  }
}

function appendLayoutCornersMap(
  parts: Uint8Array[],
  corners: ReadonlyMap<string, readonly RustNurbsSurface[]>,
): void {
  for (const [name, quads] of corners) {
    const hdr = new Uint8Array(8);
    new DataView(hdr.buffer).setUint32(0, quads.length >>> 0, true);
    parts.push(hdr, encodeUtf8String(name));
    for (let i = 0; i < quads.length; i++) {
      parts.push(encodeNurbsSurfacePacket(quads[i] as RustNurbsSurface));
    }
  }
}

function encodeCheckLayoutPayload(
  layout: RustFfResolvedLayout,
  lines: readonly RustFfFeatureLine[],
  options: RustFfLayoutCheckOptions,
  state: RustFfLayoutState,
): EncodeOutcome {
  const layoutEnc = encodeResolvedLayout(layout);
  if (!layoutEnc.ok) return layoutEnc;

  const parts: Uint8Array[] = [
    encodeCheckLayoutHeader(lines.length, options, state),
    layoutEnc.bytes,
  ];
  for (let i = 0; i < lines.length; i++) {
    const enc = encodeFeatureLine(lines[i] as RustFfFeatureLine);
    if (!enc.ok) return enc;
    parts.push(enc.bytes);
  }
  if (state.built !== undefined) appendNamedSurfaceMap(parts, state.built);
  if (state.fits !== undefined) appendLayoutFitsMap(parts, state.fits);
  if (state.corners !== undefined) appendLayoutCornersMap(parts, state.corners);
  return { ok: true, bytes: concatPackets(parts) };
}

/**
 * Audit a resolved layout's plan and (when built) its measured edges, mirror planes, feature
 * lines, fit residuals, highlight-band crossings, and primary corner proportions
 * (`mk_ff_bl_layout_op`, op `3`).
 */
export function rustFfCheckLayout(
  layout: RustFfResolvedLayout,
  lines: readonly RustFfFeatureLine[],
  options: RustFfLayoutCheckOptions = {},
  state: RustFfLayoutState = {},
): KernelResult<RustFfDomainOutcome<RustFfLayoutReport>> {
  const encoded = encodeCheckLayoutPayload(layout, lines, options, state);
  if (!encoded.ok) return invalidArgOutcome(encoded.expected, encoded.detail);
  return invokeBlob(
    encoded.bytes,
    (wasm, ptr, len) => wasm.mk_ff_bl_layout_op(LAYOUT_OP_CHECK, ptr, len),
    (blob) => JSON.parse(textDecoder.decode(blob), reviveNumber) as RustFfLayoutReport,
  );
}
