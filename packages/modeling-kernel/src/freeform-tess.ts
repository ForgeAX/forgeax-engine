import {
  ensureModelingKernelWasm,
  getModelingKernelWasm,
  type ModelingKernelWasmExports,
} from '@forgeax/modeling-kernel-wasm';
import type { RustEditMesh } from './edit-mesh';
import type {
  RustFfDomainOutcome,
  RustFfErrorPayload,
  RustFfPatchTransition,
  RustFfSurfaceSeam,
  RustFfVec2,
} from './freeform-eval';
import {
  decodeNurbsSurfacePacket,
  encodeNurbsCurvePacket,
  encodeNurbsSurfacePacket,
  type RustNurbsCurve,
  type RustNurbsDirection,
  type RustNurbsPatchSide,
  type RustNurbsSurface,
} from './nurbs';
import type { RustFxemNames } from './query-export';
import { err, KernelError, type KernelResult, ok, readKernelError } from './result';

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

// ---- Wire Constants (matched with packages/modeling-kernel-wasm/src/freeform_tess.rs) ----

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

const APPEND_FLAG_HAS_CHORD = 1 << 0;
const APPEND_FLAG_HAS_ANGLE = 1 << 1;
const APPEND_FLAG_HAS_MAX_SEGMENTS = 1 << 2;
const APPEND_FLAG_HAS_WELD = 1 << 3;
const APPEND_FLAG_HAS_SNAP = 1 << 4;
const APPEND_FLAG_HAS_SEW = 1 << 5;
const APPEND_FLAG_NON_PLANAR_KEEP = 1 << 6;
const APPEND_FLAG_SPACING_EVEN = 1 << 7;
const APPEND_FLAG_HAS_TRIM_RING = 1 << 8;
const APPEND_FLAG_HAS_NAMES = 1 << 9;
const APPEND_FLAG_REMOVE_SLIVERS = 1 << 10;

const SPLIT_CUT_ISO = 0;
const SPLIT_CUT_CURVE = 1;
const SPLIT_FLAG_HAS_RING = 1 << 0;
const SPLIT_FLAG_HAS_CURVE_TOLERANCE = 1 << 1;

// ---- Public Domain Types ----------------------------------------------------

export type RustFfOrthoView = 'front' | 'back' | 'right' | 'left' | 'top' | 'bottom';

export interface RustFfShape2 {
  readonly outer: readonly RustFfVec2[];
  readonly holes?: readonly (readonly RustFfVec2[])[];
}

export type RustFfRegion2 = readonly RustFfShape2[];

export type RustFfRegionInput = RustFfRegion2 | RustFfShape2 | readonly RustFfVec2[];

export type RustFfDomainRegion = (
  | { readonly uv: RustFfRegionInput }
  | { readonly view: RustFfOrthoView; readonly region: RustFfRegionInput }
) & {
  readonly ring?: number;
};

export interface RustFfSurfaceImprint {
  readonly region: RustFfDomainRegion;
  readonly role?: string;
  readonly tag?: string;
  readonly material?: string;
}

export interface RustFfPatchInflections {
  readonly u?: number;
  readonly v?: number;
}

export interface RustFfPatchSupport {
  readonly sides: readonly RustNurbsPatchSide[];
  readonly offset: number | readonly number[];
}

export interface RustFfSurfacePatch {
  readonly surface: RustNurbsSurface;
  readonly name?: string;
  readonly trims?: readonly RustFfDomainRegion[];
  readonly imprints?: readonly RustFfSurfaceImprint[];
  readonly flip?: boolean;
  readonly inflections?: RustFfPatchInflections;
  readonly transition?: RustFfPatchTransition;
  readonly support?: RustFfPatchSupport;
}

export type RustFfNonPlanarMode = 'split' | 'keep';
export type RustFfSurfaceSpacing = 'adaptive' | 'even';

export interface RustFfAttribution {
  readonly label: number;
  readonly material: number;
  readonly tag: number;
}

export interface RustFfDeclaredSeam {
  readonly a: number;
  readonly sideA: RustNurbsPatchSide;
  readonly b: number;
  readonly sideB: RustNurbsPatchSide;
}

export interface RustFfSurfaceOptions {
  readonly patches: readonly RustFfSurfacePatch[];
  readonly chord?: number;
  readonly angle?: number;
  readonly maxSegments?: number;
  readonly weld?: number;
  readonly snap?: number;
  readonly sew?: number;
  readonly nonPlanar?: RustFfNonPlanarMode;
  readonly spacing?: RustFfSurfaceSpacing;
  readonly trimRing?: number;
  readonly tolerance?: number;
  readonly attribution?: RustFfAttribution;
  readonly names?: readonly string[];
  readonly declared?: readonly RustFfDeclaredSeam[];
  readonly removeSlivers?: boolean;
}

export interface RustFfSurfaceDiagnostic {
  readonly severity: 'info' | 'warn';
  readonly message: string;
  readonly detail: Readonly<Record<string, unknown>>;
}

export interface RustFfSeamReportEntry {
  readonly owner: number;
  readonly seam: RustFfSurfaceSeam;
}

export interface RustFfAppendSurfaceResult {
  readonly fxem: Uint8Array;
  readonly counts: Record<string, number>;
  readonly diagnostics: readonly RustFfSurfaceDiagnostic[];
  readonly trimLoops: readonly (readonly (readonly RustFfVec2[])[])[];
  readonly seams: readonly RustFfSeamReportEntry[];
}

export interface RustFfAppendSurfaceMeshResult {
  readonly counts: Record<string, number>;
  readonly diagnostics: readonly RustFfSurfaceDiagnostic[];
  readonly trimLoops: readonly (readonly (readonly RustFfVec2[])[])[];
  readonly seams: readonly RustFfSeamReportEntry[];
  readonly names: RustFxemNames;
}

export type RustFfSplitCut =
  | { readonly iso: RustNurbsDirection; readonly t: number }
  | { readonly curve: RustNurbsCurve; readonly tolerance?: number };

export interface RustFfSplitAlongOptions {
  readonly gap: number;
  readonly names: readonly [string, string];
  readonly ring?: number;
}

export interface RustFfSplitAlongResult {
  readonly a: RustFfSurfacePatch;
  readonly b: RustFfSurfacePatch;
  readonly deviation: number;
}

// ---- Low-Level WASM & Binary Staging Helpers --------------------------------

function align8(n: number): number {
  return ((n + 7) & ~7) >>> 0;
}

function reviveNumber(_key: string, value: unknown): unknown {
  if (value === 'Infinity') return Number.POSITIVE_INFINITY;
  if (value === '-Infinity') return Number.NEGATIVE_INFINITY;
  if (value === 'NaN') return Number.NaN;
  return value;
}

function isNonNegU32Int(v: number): boolean {
  return Number.isInteger(v) && v >= 0 && v <= 0xffff_ffff;
}

function requireFreeformTessWasm(): KernelResult<ModelingKernelWasmExports> {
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
  const loaded = requireFreeformTessWasm();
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

function encodeBytesPadded(bytes: Uint8Array): Uint8Array {
  const paddedLen = align8(bytes.byteLength);
  if (paddedLen === bytes.byteLength) return bytes;
  const out = new Uint8Array(paddedLen);
  out.set(bytes);
  return out;
}

// ---- Enum Encoders ----------------------------------------------------------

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

function encodeOrthoView(view: RustFfOrthoView): number | null {
  if (view === 'front') return 0;
  if (view === 'back') return 1;
  if (view === 'right') return 2;
  if (view === 'left') return 3;
  if (view === 'top') return 4;
  if (view === 'bottom') return 5;
  return null;
}

function encodeTransitionKind(kind: 'blend' | 'corner'): number | null {
  if (kind === 'blend') return 0;
  if (kind === 'corner') return 1;
  return null;
}

function encodeTransitionContinuity(c: 'G1' | 'G2'): number | null {
  if (c === 'G1') return 0;
  if (c === 'G2') return 1;
  return null;
}

// ---- Domain Region, Imprint & SurfacePatch Encoders -------------------------

type EncodeOutcome =
  | { readonly ok: true; readonly bytes: Uint8Array }
  | { readonly ok: false; readonly expected: string; readonly detail: Record<string, unknown> };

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
    const vt = encodeOrthoView(region.view);
    if (vt === null) {
      return {
        ok: false,
        expected: 'view is one of front, back, right, left, top, bottom',
        detail: { view: region.view },
      };
    }
    kindTag = DOMAIN_REGION_KIND_VIEW;
    viewTag = vt;
    rawRegion = region.region;
  }
  const hasRing = region.ring !== undefined;
  const hdr = new Uint8Array(24);
  const dv = new DataView(hdr.buffer);
  dv.setUint32(0, kindTag >>> 0, true);
  dv.setUint32(4, viewTag >>> 0, true);
  dv.setUint32(8, hasRing ? DOMAIN_REGION_FLAG_HAS_RING : 0, true);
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

function computePatchFlags(patch: RustFfSurfacePatch): number {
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

function encodePatchInflections(inf: RustFfPatchInflections): EncodeOutcome {
  if (inf.u !== undefined && !isNonNegU32Int(inf.u)) {
    return {
      ok: false,
      expected: 'inflections.u is a non-negative integer',
      detail: { u: inf.u },
    };
  }
  if (inf.v !== undefined && !isNonNegU32Int(inf.v)) {
    return {
      ok: false,
      expected: 'inflections.v is a non-negative integer',
      detail: { v: inf.v },
    };
  }
  const out = new Uint8Array(8);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, (inf.u ?? 0) >>> 0, true);
  dv.setUint32(4, (inf.v ?? 0) >>> 0, true);
  return { ok: true, bytes: out };
}

function encodePatchTransition(tr: RustFfPatchTransition): EncodeOutcome {
  const kind = encodeTransitionKind(tr.kind);
  if (kind === null) {
    return {
      ok: false,
      expected: "transition.kind is 'blend' or 'corner'",
      detail: { kind: tr.kind },
    };
  }
  const cont = encodeTransitionContinuity(tr.continuity);
  if (cont === null) {
    return {
      ok: false,
      expected: "transition.continuity is 'G1' or 'G2'",
      detail: { continuity: tr.continuity },
    };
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
    const tag = encodeSide(sup.sides[i] as RustNurbsPatchSide);
    if (tag === null) {
      return {
        ok: false,
        expected: 'support has sides among u0, u1, v0, v1 and one to three positive offsets',
        detail: { patch: patchIndex, support: sup },
      };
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
  patch: RustFfSurfacePatch,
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

function encodeSurfacePatch(patch: RustFfSurfacePatch, patchIndex: number): EncodeOutcome {
  const trims = patch.trims ?? [];
  const imprints = patch.imprints ?? [];
  const hdr = new Uint8Array(16);
  const dv = new DataView(hdr.buffer);
  dv.setUint32(0, computePatchFlags(patch) >>> 0, true);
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

// ---- 1. appendSurface -------------------------------------------------------

function validateAppendOptions(options: RustFfSurfaceOptions): EncodeOutcome | null {
  if (
    options.maxSegments !== undefined &&
    (!isNonNegU32Int(options.maxSegments) || options.maxSegments < 1)
  ) {
    return {
      ok: false,
      expected: 'maxSegments is an integer >= 1',
      detail: { maxSegments: options.maxSegments },
    };
  }
  if (
    options.spacing !== undefined &&
    options.spacing !== 'adaptive' &&
    options.spacing !== 'even'
  ) {
    return {
      ok: false,
      expected: "spacing is 'adaptive' or 'even'",
      detail: { spacing: options.spacing },
    };
  }
  if (
    options.nonPlanar !== undefined &&
    options.nonPlanar !== 'split' &&
    options.nonPlanar !== 'keep'
  ) {
    return {
      ok: false,
      expected: "nonPlanar is 'split' or 'keep'",
      detail: { nonPlanar: options.nonPlanar },
    };
  }
  return null;
}

function encodeAppendFlagsNumeric(options: RustFfSurfaceOptions): number {
  let flags = 0;
  if (options.chord !== undefined) flags |= APPEND_FLAG_HAS_CHORD;
  if (options.angle !== undefined) flags |= APPEND_FLAG_HAS_ANGLE;
  if (options.maxSegments !== undefined) flags |= APPEND_FLAG_HAS_MAX_SEGMENTS;
  if (options.weld !== undefined) flags |= APPEND_FLAG_HAS_WELD;
  if (options.snap !== undefined) flags |= APPEND_FLAG_HAS_SNAP;
  if (options.sew !== undefined) flags |= APPEND_FLAG_HAS_SEW;
  return flags;
}

function encodeAppendFlagsModes(options: RustFfSurfaceOptions): number {
  let flags = 0;
  if (options.nonPlanar === 'keep') flags |= APPEND_FLAG_NON_PLANAR_KEEP;
  if (options.spacing === 'even') flags |= APPEND_FLAG_SPACING_EVEN;
  if (options.trimRing !== undefined) flags |= APPEND_FLAG_HAS_TRIM_RING;
  if (options.names !== undefined) flags |= APPEND_FLAG_HAS_NAMES;
  if (options.removeSlivers !== false) flags |= APPEND_FLAG_REMOVE_SLIVERS;
  return flags;
}

function encodeAppendHeader(options: RustFfSurfaceOptions, fxemLen: number): Uint8Array {
  const hdr = new Uint8Array(96);
  const dv = new DataView(hdr.buffer);
  const flags = encodeAppendFlagsNumeric(options) | encodeAppendFlagsModes(options);
  const attr = options.attribution ?? { label: 0, material: 0, tag: -1 };
  const declaredLen = options.declared?.length ?? 0;
  const nameCount = options.names?.length ?? 0;

  dv.setUint32(0, flags >>> 0, true);
  dv.setUint32(4, options.patches.length >>> 0, true);
  dv.setUint32(8, (options.maxSegments ?? 0) >>> 0, true);
  dv.setUint32(12, declaredLen >>> 0, true);
  dv.setInt32(16, attr.label | 0, true);
  dv.setInt32(20, attr.material | 0, true);
  dv.setInt32(24, attr.tag | 0, true);
  dv.setUint32(28, fxemLen >>> 0, true);
  dv.setFloat64(32, options.chord ?? 0, true);
  dv.setFloat64(40, options.angle ?? 0, true);
  dv.setFloat64(48, options.weld ?? 0, true);
  dv.setFloat64(56, options.snap ?? 0, true);
  dv.setFloat64(64, options.sew ?? 0, true);
  dv.setFloat64(72, options.trimRing ?? 0, true);
  dv.setFloat64(80, options.tolerance ?? 1e-5, true);
  dv.setUint32(88, nameCount >>> 0, true);
  dv.setUint32(92, 0, true);
  return hdr;
}

function encodeDeclaredSeam(seam: RustFfDeclaredSeam): EncodeOutcome {
  const sa = encodeSide(seam.sideA);
  const sb = encodeSide(seam.sideB);
  if (sa === null || sb === null) {
    return {
      ok: false,
      expected: 'declared seam sides are among u0, u1, v0, v1',
      detail: { sideA: seam.sideA, sideB: seam.sideB },
    };
  }
  const out = new Uint8Array(16);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, seam.a >>> 0, true);
  dv.setUint32(4, sa >>> 0, true);
  dv.setUint32(8, seam.b >>> 0, true);
  dv.setUint32(12, sb >>> 0, true);
  return { ok: true, bytes: out };
}

function appendDeclaredSeams(
  parts: Uint8Array[],
  declared: readonly RustFfDeclaredSeam[],
): EncodeOutcome | null {
  for (let i = 0; i < declared.length; i++) {
    const enc = encodeDeclaredSeam(declared[i] as RustFfDeclaredSeam);
    if (!enc.ok) return enc;
    parts.push(enc.bytes);
  }
  return null;
}

function encodeAppendSurfacePayload(
  inputFxem: Uint8Array,
  options: RustFfSurfaceOptions,
): EncodeOutcome {
  const optErr = validateAppendOptions(options);
  if (optErr !== null) return optErr;

  const parts: Uint8Array[] = [encodeAppendHeader(options, inputFxem.byteLength)];
  if (inputFxem.byteLength > 0) {
    parts.push(encodeBytesPadded(inputFxem));
  }
  for (let i = 0; i < options.patches.length; i++) {
    const enc = encodeSurfacePatch(options.patches[i] as RustFfSurfacePatch, i);
    if (!enc.ok) return enc;
    parts.push(enc.bytes);
  }
  if (options.names !== undefined) {
    for (let i = 0; i < options.names.length; i++) {
      parts.push(encodeUtf8String(options.names[i] as string));
    }
  }
  const declErr = appendDeclaredSeams(parts, options.declared ?? []);
  if (declErr !== null) return declErr;
  return { ok: true, bytes: concatPackets(parts) };
}

interface AppendSurfaceMetaJson {
  readonly counts: Record<string, number>;
  readonly diagnostics: readonly RustFfSurfaceDiagnostic[];
  readonly trimLoops: readonly (readonly (readonly RustFfVec2[])[])[];
  readonly seams: readonly RustFfSeamReportEntry[];
}

function decodeAppendSurfaceOutput(blob: Uint8Array): RustFfAppendSurfaceResult {
  const dv = new DataView(blob.buffer, blob.byteOffset, blob.byteLength);
  const fxemLen = dv.getUint32(0, true);
  const jsonLen = dv.getUint32(4, true);
  const fxem = blob.slice(8, 8 + fxemLen);
  const jsonBytes = blob.subarray(8 + fxemLen, 8 + fxemLen + jsonLen);
  const meta = JSON.parse(textDecoder.decode(jsonBytes), reviveNumber) as AppendSurfaceMetaJson;
  return {
    fxem,
    counts: meta.counts,
    diagnostics: meta.diagnostics,
    trimLoops: meta.trimLoops,
    seams: meta.seams,
  };
}

/**
 * Tessellate freeform NURBS patches into `inputFxem` (or an empty mesh when `undefined`/empty)
 * using the Rust WASM kernel (`mk_ff_tess_append_surface`).
 */
export function rustFfAppendSurface(
  inputFxem: Uint8Array | undefined,
  options: RustFfSurfaceOptions,
): KernelResult<RustFfDomainOutcome<RustFfAppendSurfaceResult>> {
  const encoded = encodeAppendSurfacePayload(inputFxem ?? new Uint8Array(0), options);
  if (!encoded.ok) return invalidArgOutcome(encoded.expected, encoded.detail);
  return invokeBlob(
    encoded.bytes,
    (wasm, ptr, len) => wasm.mk_ff_tess_append_surface(ptr, len),
    decodeAppendSurfaceOutput,
  );
}

/**
 * Tessellate freeform NURBS patches directly in-place onto a retained `RustEditMesh` handle
 * using the Rust WASM kernel (`mk_ff_tess_append_surface_mesh`), avoiding FXEM roundtrips.
 */
export function rustFreeformAppendSurfaceMesh(
  mesh: RustEditMesh,
  options: RustFfSurfaceOptions,
): KernelResult<RustFfDomainOutcome<RustFfAppendSurfaceMeshResult>> {
  if (mesh.isDisposed) {
    return err(new KernelError('kernel-invalid-handle', 'handle', 'EditMesh has been disposed'));
  }
  const encoded = encodeAppendSurfacePayload(new Uint8Array(0), options);
  if (!encoded.ok) return invalidArgOutcome(encoded.expected, encoded.detail);
  const wasm = mesh.wasm;
  const ptr = stageBytes(wasm, encoded.bytes);
  const status = wasm.mk_ff_tess_append_surface_mesh(mesh.rawHandle, ptr, encoded.bytes.byteLength);
  if (status < 0) return err(readKernelError(wasm));
  if (status === 1) return ok({ ok: false, error: readLastBlobDomainError(wasm) });
  mesh.syncAfterExternalWrite();
  const meta = JSON.parse(
    textDecoder.decode(readLastBlobBytes(wasm)),
    reviveNumber,
  ) as RustFfAppendSurfaceMeshResult;
  return ok({ ok: true, value: meta });
}

// ---- 2. splitAlong ----------------------------------------------------------

function encodeSplitHeader(
  cutKind: number,
  flags: number,
  isoAxis: number,
  gap: number,
  ring: number,
  cutScalar: number,
): Uint8Array {
  const hdr = new Uint8Array(40);
  const dv = new DataView(hdr.buffer);
  dv.setUint32(0, cutKind >>> 0, true);
  dv.setUint32(4, flags >>> 0, true);
  dv.setUint32(8, isoAxis >>> 0, true);
  dv.setUint32(12, 0, true);
  dv.setFloat64(16, gap, true);
  dv.setFloat64(24, ring, true);
  dv.setFloat64(32, cutScalar, true);
  return hdr;
}

function encodeSplitAlongPayload(
  patch: RustFfSurfacePatch,
  cut: RustFfSplitCut,
  options: RustFfSplitAlongOptions,
): EncodeOutcome {
  if (!Array.isArray(options.names) || options.names.length !== 2) {
    return {
      ok: false,
      expected: 'names are two distinct non-empty strings',
      detail: { names: options.names },
    };
  }
  let flags = options.ring !== undefined ? SPLIT_FLAG_HAS_RING : 0;
  let cutKind = SPLIT_CUT_ISO;
  let isoAxis = 0;
  let cutScalar = 0;
  let curveBytes: Uint8Array | null = null;

  if ('iso' in cut) {
    const dir = encodeDir(cut.iso);
    if (dir === null) {
      return { ok: false, expected: "iso is 'u' or 'v'", detail: { iso: cut.iso } };
    }
    isoAxis = dir;
    cutScalar = cut.t;
  } else {
    cutKind = SPLIT_CUT_CURVE;
    if (cut.tolerance !== undefined) {
      flags |= SPLIT_FLAG_HAS_CURVE_TOLERANCE;
      cutScalar = cut.tolerance;
    }
    curveBytes = encodeNurbsCurvePacket(cut.curve);
  }

  const patchEnc = encodeSurfacePatch(patch, 0);
  if (!patchEnc.ok) return patchEnc;

  const hdr = encodeSplitHeader(cutKind, flags, isoAxis, options.gap, options.ring ?? 0, cutScalar);
  const parts: Uint8Array[] = [
    hdr,
    encodeUtf8String(options.names[0]),
    encodeUtf8String(options.names[1]),
    patchEnc.bytes,
  ];
  if (curveBytes !== null) parts.push(curveBytes);
  return { ok: true, bytes: concatPackets(parts) };
}

type SplitPatchMetaJson = Omit<RustFfSurfacePatch, 'surface'>;

interface SplitAlongMetaJson {
  readonly deviation: number;
  readonly a: SplitPatchMetaJson;
  readonly b: SplitPatchMetaJson;
}

function decodeSplitAlongOutput(blob: Uint8Array): RustFfSplitAlongResult {
  const dv = new DataView(blob.buffer, blob.byteOffset, blob.byteLength);
  const surfALen = dv.getUint32(0, true);
  const surfBLen = dv.getUint32(4, true);
  const jsonLen = dv.getUint32(8, true);
  const surfA = decodeNurbsSurfacePacket(blob, 16).surface;
  const surfB = decodeNurbsSurfacePacket(blob, 16 + surfALen).surface;
  const jsonStart = 16 + surfALen + surfBLen;
  const meta = JSON.parse(
    textDecoder.decode(blob.subarray(jsonStart, jsonStart + jsonLen)),
    reviveNumber,
  ) as SplitAlongMetaJson;
  return {
    a: { ...meta.a, surface: surfA },
    b: { ...meta.b, surface: surfB },
    deviation: meta.deviation,
  };
}

/**
 * Split a freeform `SurfacePatch` along an isoparm or 3D surface curve into two named halves
 * separated by a constant shut-line gap (`mk_ff_tess_split_along`).
 */
export function rustFfSplitAlong(
  patch: RustFfSurfacePatch,
  cut: RustFfSplitCut,
  options: RustFfSplitAlongOptions,
): KernelResult<RustFfDomainOutcome<RustFfSplitAlongResult>> {
  const encoded = encodeSplitAlongPayload(patch, cut, options);
  if (!encoded.ok) return invalidArgOutcome(encoded.expected, encoded.detail);
  return invokeBlob(
    encoded.bytes,
    (wasm, ptr, len) => wasm.mk_ff_tess_split_along(ptr, len),
    decodeSplitAlongOutput,
  );
}
