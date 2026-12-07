import type { ModelingKernelWasmExports } from '@forgeax/modeling-kernel-wasm';
import {
  encodeFxbr,
  type RustBrepDomainOutcome,
  type RustBrepErrorPayload,
  type RustBrepFeatureConstraintSet,
  type RustBrepP3,
  type RustBrepShape,
  rustBrepAttachHandle,
  rustBrepGetCachedHandle,
} from './brep';
import type { RustBrepTessellateOptions } from './brep-ops';
import { RustEditMesh } from './edit-mesh';
import {
  align8,
  BinWriter,
  requireWasm,
  reviveNumber,
  textDecoder,
  textEncoder,
} from './ffi-codec';
import { getNativeModelingExtensionRegistry } from './native-host';
import {
  invokeModelingRpc,
  invokeModelingRpcRaw,
  MODELING_EXTENSION_NAME,
  prependU64,
  WireEncoder,
} from './protocol';
import type {
  RustComponentSolveReport,
  RustCrossField,
  RustCrossFieldReport,
  RustSingularity,
  RustZonePinReport,
} from './quad';
import type { RustFxemNames } from './query-export';
import { err, KernelError, type KernelResult, ok } from './result';

// ---- Wire Constants (matched with kernel-protocol/src/rpc/brep_quad.rs) -----

const QUAD_FLAG_CREASE = 1 << 0;
const QUAD_FLAG_ISO_QUADRIC = 1 << 1;
const QUAD_FLAG_FALLBACK_SPLIT3 = 1 << 2;
const QUAD_FLAG_DOMINANT_SJ_FLOOR = 1 << 3;

const QUAD_SOURCE_TAGS: Readonly<Record<RustBrepQuadSource, number>> = {
  analytic: 0,
  boolean: 1,
  cut: 2,
  trim: 3,
  merge: 4,
};

const TRIMMED_MODE_TAGS: Readonly<Record<RustBrepTrimmedMode, number>> = {
  blossom: 0,
  'blossom-penalty': 1,
  'quad-dominant': 2,
  'blossom-row': 3,
  reject: 4,
};

const CF_OPT_ANGLE = 1 << 0;
const CF_OPT_CHORD = 1 << 1;
const CF_OPT_CREASE = 1 << 2;
const CF_OPT_UV = 1 << 3;
const CF_OPT_UV_GUTTER = 1 << 4;
const CF_OPT_FACES = 1 << 5;
const CF_OPT_ZONE_WIDTH = 1 << 6;
const CF_OPT_MAX_PIN_JUMP = 1 << 7;

const FQ_OPT_SPACING = 1 << 0;
const FQ_OPT_INTERIOR_SPACING = 1 << 1;
const FQ_OPT_ROWS = 1 << 2;
const FQ_OPT_ALIGNMENT_WEIGHT = 1 << 3;
const FQ_OPT_SJ_FLOOR = 1 << 4;
const FQ_OPT_MAX_TRIANGLES = 1 << 5;
const FQ_OPT_HAS_FIELD = 1 << 6;

const FQ_FALLBACK_NONE = 0;
const FQ_FALLBACK_TRIANGLES = 1;
const FQ_FALLBACK_SPLIT3 = 2;

// ---- Shared Domain Types ----------------------------------------------------

export type RustBrepQuadSource = 'analytic' | 'boolean' | 'cut' | 'trim' | 'merge';

export type RustBrepTrimmedMode =
  | 'blossom'
  | 'blossom-penalty'
  | 'quad-dominant'
  | 'blossom-row'
  | 'reject';

export interface RustBrepQuadOptions {
  readonly size: number;
  readonly crease?: number;
  readonly source?: RustBrepQuadSource;
  readonly trimmed?: RustBrepTrimmedMode;
  readonly isoQuadric?: boolean;
  readonly fallback?: 'split-3';
  readonly dominantSjFloor?: boolean;
}

export interface RustBrepFaceQuality {
  readonly face: number;
  readonly minSj: number;
  readonly foldedPairs: number;
  readonly unresolved: number;
  readonly quads: number;
  readonly triangles: number;
  readonly rowSkipped: number;
  readonly fallback: boolean;
  readonly rowQuads: number;
  readonly split3: boolean;
}

export interface RustBrepQuadReport {
  readonly faces: number;
  readonly quads: number;
  readonly triangles: number;
  readonly degenerate: number;
  readonly scaledJacobian: { readonly min: number; readonly mean: number };
  readonly openEdges: number;
  readonly nonManifoldEdges: number;
  readonly singularities: number;
}

export interface RustBrepQuadResult {
  readonly fxem: Uint8Array;
  readonly faceRanges: readonly (readonly [number, number])[];
  readonly report: RustBrepQuadReport;
  readonly faceQuality: readonly RustBrepFaceQuality[];
  readonly curvedDensity: number;
}

export interface RustBrepQuadMeshResult {
  readonly mesh: RustEditMesh;
  readonly names: RustFxemNames;
  readonly faceRanges: readonly (readonly [number, number])[];
  readonly report: RustBrepQuadReport;
  readonly faceQuality: readonly RustBrepFaceQuality[];
  readonly curvedDensity: number;
}

export interface RustBrepMatchEdge {
  readonly a: number;
  readonly b: number;
  readonly cost: number;
}

export type RustBrepMatchingFailureReason = 'no-perfect-matching' | 'bad-edge';

export type RustBrepMatchingResult =
  | { readonly ok: true; readonly mate: readonly number[]; readonly total: number }
  | { readonly ok: false; readonly reason: RustBrepMatchingFailureReason };

export interface RustBrepConstrainedFieldOptions {
  readonly tessellate?: RustBrepTessellateOptions;
  readonly faces?: readonly number[];
  readonly zoneWidth?: number;
  readonly maxPinJumpDegrees?: number;
}

export interface RustBrepConstrainedFieldReport {
  readonly cross: RustCrossFieldReport;
  readonly alignedEdges: number;
  readonly hardSegments: number;
  readonly zoneDistance: number;
  readonly zoneTriangles: number;
  readonly maxPinJumpDegrees: number;
  readonly singularities: number;
  readonly singularitiesInZone: number;
}

export interface RustBrepConstrainedField {
  readonly field: RustCrossField;
  readonly faceOf: Uint32Array;
  readonly zone: Uint8Array;
  readonly aligned: readonly (readonly [number, number])[];
  readonly hardLoops: readonly (readonly [number, number])[];
  readonly constraints: RustBrepFeatureConstraintSet;
  readonly report: RustBrepConstrainedFieldReport;
}

export interface RustBrepFieldQuadsOptions {
  readonly field?: Omit<RustBrepConstrainedFieldOptions, 'faces'>;
  readonly spacing?: number;
  readonly interiorSpacing?: number;
  readonly rows?: number;
  readonly alignmentWeight?: number;
  readonly sjFloor?: number;
  readonly maxTriangles?: number;
  readonly fallback?: 'triangles' | 'split-3';
}

export interface RustBrepAlignmentStats {
  readonly edges: number;
  readonly mean: number;
  readonly p95: number;
  readonly max: number;
}

export interface RustBrepAlignmentBreakdown {
  readonly all: RustBrepAlignmentStats;
  readonly rows: RustBrepAlignmentStats;
  readonly loopEdges: RustBrepAlignmentStats;
  readonly rungs: RustBrepAlignmentStats;
  readonly interior: RustBrepAlignmentStats;
}

export interface RustBrepFieldQuadsReport {
  readonly quads: number;
  readonly triangles: number;
  readonly rowQuads: number;
  readonly interiorQuads: number;
  readonly rowsPeeled: number;
  readonly dominantFallback: boolean;
  readonly boundarySamples: number;
  readonly minSj: number;
  readonly meanSj: number;
  readonly irregularVertices: number;
  readonly alignment: RustBrepAlignmentBreakdown;
  readonly field: RustBrepConstrainedFieldReport;
}

export interface RustBrepFieldQuadsResult {
  readonly fxem: Uint8Array;
  readonly field: RustBrepConstrainedField;
  readonly report: RustBrepFieldQuadsReport;
  readonly rowQuadCount: number;
}

export interface RustBrepFieldQuadsMeshResult {
  readonly mesh: RustEditMesh;
  readonly names: RustFxemNames;
  readonly field: RustBrepConstrainedField;
  readonly report: RustBrepFieldQuadsReport;
  readonly rowQuadCount: number;
}

// ---- Low-Level WASM Staging & Binary Helpers --------------------------------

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

function invokeWithShape<T>(
  shape: RustBrepShape,
  method: `rpc.brep_quad.${string}`,
  buildPayload: (handle: bigint) => Uint8Array,
  decode: (blob: Uint8Array) => T,
): KernelResult<RustBrepDomainOutcome<T>> {
  const handle = ensureShapeHandle(shape);
  if (!handle.ok) return handle;
  const res = invokeModelingRpc(method, buildPayload(handle.value));
  if (!res.ok) return res;
  if (res.value.status === 1) return ok({ ok: false, error: decodeDomainError(res.value.bytes) });
  return ok({ ok: true, value: decode(res.value.bytes) });
}

function invokeWithWasmShape<T>(
  shape: RustBrepShape,
  method: `rpc.brep_quad.${string}`,
  buildPayload: (handle: bigint) => Uint8Array,
  decode: (blob: Uint8Array, wasm: ModelingKernelWasmExports) => T,
): KernelResult<RustBrepDomainOutcome<T>> {
  const wasm = requireWasm();
  if (wasm instanceof KernelError) return err(wasm);
  const handle = ensureWasmShapeHandle(wasm, shape);
  if (!handle.ok) return handle;
  const res = invokeModelingRpc(method, buildPayload(handle.value.handle), wasm);
  if (handle.value.temporary) {
    invokeModelingRpcRaw('rpc.brep.free', prependU64(handle.value.handle), wasm);
  }
  if (!res.ok) return res;
  if (res.value.status === 1) return ok({ ok: false, error: decodeDomainError(res.value.bytes) });
  return ok({ ok: true, value: decode(res.value.bytes, wasm) });
}

// ---- 1. B-Rep Quadrangulation -----------------------------------------------

interface QuadMetaJson {
  readonly faceRanges: readonly (readonly [number, number])[];
  readonly report: RustBrepQuadReport;
  readonly faceQuality: readonly RustBrepFaceQuality[];
  readonly curvedDensity: number;
}

function encodeQuadFlags(options: RustBrepQuadOptions): number {
  let flags = 0;
  if (options.crease !== undefined) flags |= QUAD_FLAG_CREASE;
  if (options.isoQuadric) flags |= QUAD_FLAG_ISO_QUADRIC;
  if (options.fallback === 'split-3') flags |= QUAD_FLAG_FALLBACK_SPLIT3;
  if (options.dominantSjFloor) flags |= QUAD_FLAG_DOMINANT_SJ_FLOOR;
  return flags;
}

function encodeQuadPayload(options: RustBrepQuadOptions): Uint8Array {
  const w = new BinWriter(24);
  w.u32(encodeQuadFlags(options));
  w.u8(QUAD_SOURCE_TAGS[options.source ?? 'analytic']);
  w.u8(TRIMMED_MODE_TAGS[options.trimmed ?? 'blossom']);
  w.u16(0);
  w.f64(options.size);
  w.f64(options.crease ?? 0);
  return w.finish();
}

function decodeQuadOutput(blob: Uint8Array): RustBrepQuadResult {
  const dv = new DataView(blob.buffer, blob.byteOffset, blob.byteLength);
  const fxemLen = dv.getUint32(0, true);
  const jsonLen = dv.getUint32(4, true);
  const fxem = blob.slice(8, 8 + fxemLen);
  const meta = JSON.parse(
    textDecoder.decode(blob.subarray(8 + fxemLen, 8 + fxemLen + jsonLen)),
    reviveNumber,
  ) as QuadMetaJson;
  return {
    fxem,
    faceRanges: meta.faceRanges,
    report: meta.report,
    faceQuality: meta.faceQuality,
    curvedDensity: meta.curvedDensity,
  };
}

/** Quadrangulate a B-Rep shape into canonical FXEM v1 bytes and full topology/SJ reports. */
export function rustBrepQuadrangulate(
  shape: RustBrepShape,
  options: RustBrepQuadOptions,
): KernelResult<RustBrepDomainOutcome<RustBrepQuadResult>> {
  const payload = encodeQuadPayload(options);
  return invokeWithShape(
    shape,
    'rpc.brep_quad.quadrangulate',
    (h) => prependU64(h, payload),
    decodeQuadOutput,
  );
}

interface QuadMeshMetaJson extends QuadMetaJson {
  readonly names: RustFxemNames;
}

function decodeQuadMeshOutput(
  blob: Uint8Array,
  wasm: ModelingKernelWasmExports,
): RustBrepQuadMeshResult {
  const dv = new DataView(blob.buffer, blob.byteOffset, blob.byteLength);
  const meshHandle = dv.getBigUint64(0, true);
  const jsonLen = dv.getUint32(8, true);
  const meta = JSON.parse(
    textDecoder.decode(blob.subarray(12, 12 + jsonLen)),
    reviveNumber,
  ) as QuadMeshMetaJson;
  return {
    mesh: new RustEditMesh(wasm, meshHandle),
    names: meta.names,
    faceRanges: meta.faceRanges,
    report: meta.report,
    faceQuality: meta.faceQuality,
    curvedDensity: meta.curvedDensity,
  };
}

/**
 * Quadrangulate a B-Rep shape directly into a retained `RustEditMesh` handle without FXEM
 * encoding/decoding, returning the handle, name tables, and full topology/SJ reports.
 */
export function rustBrepQuadrangulateToMesh(
  shape: RustBrepShape,
  options: RustBrepQuadOptions,
): KernelResult<RustBrepDomainOutcome<RustBrepQuadMeshResult>> {
  const payload = encodeQuadPayload(options);
  return invokeWithWasmShape(
    shape,
    'rpc.brep_quad.quadrangulate_to_mesh',
    (h) => prependU64(h, payload),
    decodeQuadMeshOutput,
  );
}

// ---- 2. Minimum-Cost Perfect Matching (Edmonds' Blossom) --------------------

function isValidMatchVertex(v: number): boolean {
  return Number.isInteger(v) && v >= 0 && v <= 0xffff_ffff;
}

function encodeMatchingPayload(n: number, edges: readonly RustBrepMatchEdge[]): Uint8Array | null {
  const w = new BinWriter(8 + edges.length * 16);
  w.u32(n);
  w.u32(edges.length);
  for (let i = 0; i < edges.length; i++) {
    const e = edges[i] as RustBrepMatchEdge;
    if (!isValidMatchVertex(e.a) || !isValidMatchVertex(e.b)) return null;
    w.u32(e.a);
    w.u32(e.b);
    w.f64(e.cost);
  }
  return w.finish();
}

function decodeMatchingOutput(blob: Uint8Array): RustBrepMatchingResult {
  const dv = new DataView(blob.buffer, blob.byteOffset, blob.byteLength);
  const count = dv.getUint32(0, true);
  const total = dv.getFloat64(8, true);
  const mate: number[] = new Array(count);
  for (let i = 0; i < count; i++) {
    mate[i] = dv.getUint32(16 + i * 4, true);
  }
  return { ok: true, mate, total };
}

/** Solve minimum-cost perfect matching on a general weighted graph via Edmonds' blossom algorithm. */
export function rustBrepMinCostPerfectMatching(
  n: number,
  edges: readonly RustBrepMatchEdge[],
): KernelResult<RustBrepMatchingResult> {
  if (!isValidMatchVertex(n)) return ok({ ok: false, reason: 'bad-edge' });
  const payload = encodeMatchingPayload(n, edges);
  if (payload === null) return ok({ ok: false, reason: 'bad-edge' });
  const res = invokeModelingRpc('rpc.brep_quad.matching', payload);
  if (!res.ok) return res;
  if (res.value.status === 1) {
    const detail = decodeDomainError(res.value.bytes).detail as {
      readonly reason: RustBrepMatchingFailureReason;
    };
    return ok({ ok: false, reason: detail.reason });
  }
  return ok(decodeMatchingOutput(res.value.bytes));
}

// ---- 3. Feature-Constrained 4-RoSy Cross Field ------------------------------

interface ConstrainedFieldMetaJson {
  readonly site: 'face' | 'vertex';
  readonly vertexCount: number;
  readonly faceCount: number;
  readonly siteCount: number;
  readonly alignedCount: number;
  readonly hardLoopCount: number;
  readonly singularities: readonly RustSingularity[];
  readonly constraints: RustBrepFeatureConstraintSet;
  readonly report: {
    readonly cross: {
      readonly splitTriangles: number;
      readonly featureEdges: number;
      readonly constrainedTriangles: number;
      readonly components: number;
      readonly solves: readonly RustComponentSolveReport[];
      readonly energy: number;
      readonly chi: number | null;
      readonly indexSum: number | null;
      readonly indexRounding: number;
      readonly featureAngleError: { readonly max: number; readonly samples: number };
      readonly zonePin: {
        readonly zoneDistance: number;
        readonly zoneTriangles: number;
        readonly maxPinJumpDegrees: number;
        readonly singularitiesInZone: number;
      } | null;
    };
    readonly alignedEdges: number;
    readonly hardSegments: number;
    readonly zoneDistance: number;
    readonly zoneTriangles: number;
    readonly maxPinJumpDegrees: number;
    readonly singularities: number;
    readonly singularitiesInZone: number;
  };
}

function encodeTessFlags(tess?: RustBrepTessellateOptions): number {
  if (tess === undefined) return 0;
  let flags = 0;
  if (tess.angle !== undefined) flags |= CF_OPT_ANGLE;
  if (tess.chord !== undefined) flags |= CF_OPT_CHORD;
  if (tess.crease !== undefined) flags |= CF_OPT_CREASE;
  if (tess.uv !== undefined) flags |= CF_OPT_UV;
  if (tess.uv?.gutter !== undefined) flags |= CF_OPT_UV_GUTTER;
  return flags;
}

function encodeConstrainedFieldFlags(options: RustBrepConstrainedFieldOptions): number {
  let flags = encodeTessFlags(options.tessellate);
  if (options.faces !== undefined) flags |= CF_OPT_FACES;
  if (options.zoneWidth !== undefined) flags |= CF_OPT_ZONE_WIDTH;
  if (options.maxPinJumpDegrees !== undefined) flags |= CF_OPT_MAX_PIN_JUMP;
  return flags;
}

function writeUvZones(
  w: BinWriter,
  zones: readonly (readonly [string, readonly [number, number]])[],
): void {
  for (let i = 0; i < zones.length; i++) {
    const [role, cell] = zones[i] as [string, readonly [number, number]];
    const roleBytes = textEncoder.encode(role);
    w.u32(roleBytes.byteLength);
    w.i32(cell[0]);
    w.i32(cell[1]);
    w.u32(0);
    w.bytes(roleBytes);
    w.pad8();
  }
}

function writeConstrainedFieldOptions(
  w: BinWriter,
  options: RustBrepConstrainedFieldOptions,
): void {
  const tess = options.tessellate;
  const faces = options.faces ?? [];
  const zones = tess?.uv?.zones !== undefined ? Object.entries(tess.uv.zones) : [];
  w.u32(encodeConstrainedFieldFlags(options));
  w.u32(faces.length);
  w.u32(zones.length);
  w.u32(0);
  w.f64(tess?.angle ?? 0);
  w.f64(tess?.chord ?? 0);
  w.f64(tess?.crease ?? 0);
  w.f64(tess?.uv?.gutter ?? 0);
  w.f64(options.zoneWidth ?? 0);
  w.f64(options.maxPinJumpDegrees ?? 0);
  for (let i = 0; i < faces.length; i++) w.u32(faces[i] as number);
  w.pad8();
  writeUvZones(w, zones);
}

function encodeConstrainedFieldPayload(options?: RustBrepConstrainedFieldOptions): Uint8Array {
  if (options === undefined) return new Uint8Array(0);
  const w = new BinWriter(96);
  writeConstrainedFieldOptions(w, options);
  return w.finish();
}

function readEdgePairs(raw: Uint8Array, offset: number, count: number): [number, number][] {
  const flat = new Uint32Array(raw.buffer, raw.byteOffset + offset, count * 2);
  const pairs: [number, number][] = new Array(count);
  for (let i = 0; i < count; i++) {
    pairs[i] = [flat[2 * i] as number, flat[2 * i + 1] as number];
  }
  return pairs;
}

function buildZonePinReport(
  metaZone: ConstrainedFieldMetaJson['report']['cross']['zonePin'],
  raw: Uint8Array,
  offset: number,
  faceCount: number,
): RustZonePinReport | undefined {
  if (metaZone === null) return undefined;
  return {
    zone: raw.slice(offset, offset + faceCount),
    added: raw.slice(offset + faceCount, offset + 2 * faceCount),
    zoneDistance: metaZone.zoneDistance,
    zoneTriangles: metaZone.zoneTriangles,
    maxPinJumpDegrees: metaZone.maxPinJumpDegrees,
    singularitiesInZone: metaZone.singularitiesInZone,
  };
}

function decodeConstrainedFieldOutput(raw: Uint8Array): RustBrepConstrainedField {
  const dv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  const jsonLen = dv.getUint32(0, true);
  const meta = JSON.parse(
    textDecoder.decode(raw.subarray(4, 4 + jsonLen)),
    reviveNumber,
  ) as ConstrainedFieldMetaJson;

  let off = align8(4 + jsonLen);
  const posLen = meta.vertexCount * 3;
  const siteVecLen = meta.siteCount * 3;
  const triLen = meta.faceCount * 3;

  const positions = new Float64Array(raw.buffer, raw.byteOffset + off, posLen).slice();
  off += posLen * 8;
  const normal = new Float64Array(raw.buffer, raw.byteOffset + off, siteVecLen).slice();
  off += siteVecLen * 8;
  const direction = new Float64Array(raw.buffer, raw.byteOffset + off, siteVecLen).slice();
  off += siteVecLen * 8;
  const triangles = new Uint32Array(raw.buffer, raw.byteOffset + off, triLen).slice();
  off += triLen * 4;
  const splitMap = new Uint32Array(raw.buffer, raw.byteOffset + off, meta.faceCount).slice();
  off += meta.faceCount * 4;
  const faceOf = new Uint32Array(raw.buffer, raw.byteOffset + off, meta.faceCount).slice();
  off += meta.faceCount * 4;
  const aligned = readEdgePairs(raw, off, meta.alignedCount);
  off += meta.alignedCount * 8;
  const hardLoops = readEdgePairs(raw, off, meta.hardLoopCount);
  off += meta.hardLoopCount * 8;
  const fixed = raw.slice(off, off + meta.siteCount);
  off += meta.siteCount;
  const zone = raw.slice(off, off + meta.faceCount);
  off += meta.faceCount;

  const zonePin = buildZonePinReport(meta.report.cross.zonePin, raw, off, meta.faceCount);
  const { zonePin: _drop, ...crossBase } = meta.report.cross;
  const crossReport: RustCrossFieldReport = {
    ...crossBase,
    splitMap,
    ...(zonePin === undefined ? {} : { zonePin }),
  };

  return {
    field: {
      site: meta.site,
      mesh: { positions, triangles },
      normal,
      direction,
      fixed,
      singularities: meta.singularities,
    },
    faceOf,
    zone,
    aligned,
    hardLoops,
    constraints: meta.constraints,
    report: {
      ...meta.report,
      cross: crossReport,
    },
  };
}

function validateFaceSelection(
  faces?: readonly number[],
): RustBrepDomainOutcome<never> | undefined {
  if (faces === undefined) return undefined;
  for (let i = 0; i < faces.length; i++) {
    const f = faces[i] as number;
    if (!Number.isInteger(f) || f < 0 || f > 0xffff_ffff) {
      return {
        ok: false,
        error: {
          code: 'model-invalid-argument',
          message: 'faces are B-rep face ids',
          expected: 'faces are B-rep face ids',
          detail: { reason: 'unknown-face', face: f },
          hint: null,
        },
      };
    }
  }
  return undefined;
}

/** Compute a feature-constrained 4-RoSy cross field over selected B-Rep faces. */
export function rustBrepConstrainedFaceField(
  shape: RustBrepShape,
  options?: RustBrepConstrainedFieldOptions,
): KernelResult<RustBrepDomainOutcome<RustBrepConstrainedField>> {
  const invalid = validateFaceSelection(options?.faces);
  if (invalid !== undefined) return ok(invalid);
  const payload = encodeConstrainedFieldPayload(options);
  return invokeWithShape(
    shape,
    'rpc.brep_quad.constrained_field',
    (h) => prependU64(h, payload),
    decodeConstrainedFieldOutput,
  );
}

// ---- 4. Field-Aligned Trimmed Face Quads ------------------------------------

interface FieldQuadsMetaJson {
  readonly rowQuadCount: number;
  readonly report: Omit<RustBrepFieldQuadsReport, 'field'>;
}

function encodeFieldQuadsFlags(options: RustBrepFieldQuadsOptions): number {
  let flags = 0;
  if (options.spacing !== undefined) flags |= FQ_OPT_SPACING;
  if (options.interiorSpacing !== undefined) flags |= FQ_OPT_INTERIOR_SPACING;
  if (options.rows !== undefined) flags |= FQ_OPT_ROWS;
  if (options.alignmentWeight !== undefined) flags |= FQ_OPT_ALIGNMENT_WEIGHT;
  if (options.sjFloor !== undefined) flags |= FQ_OPT_SJ_FLOOR;
  if (options.maxTriangles !== undefined) flags |= FQ_OPT_MAX_TRIANGLES;
  if (options.field !== undefined) flags |= FQ_OPT_HAS_FIELD;
  return flags;
}

function encodeFieldQuadsFallback(fallback?: 'triangles' | 'split-3'): number {
  if (fallback === 'triangles') return FQ_FALLBACK_TRIANGLES;
  if (fallback === 'split-3') return FQ_FALLBACK_SPLIT3;
  return FQ_FALLBACK_NONE;
}

function encodeFieldQuadsPayload(options?: RustBrepFieldQuadsOptions): Uint8Array {
  if (options === undefined) return new Uint8Array(0);
  const w = new BinWriter(128);
  w.u32(encodeFieldQuadsFlags(options));
  w.u32(encodeFieldQuadsFallback(options.fallback));
  w.u32(options.rows ?? 0);
  w.u32(options.maxTriangles ?? 0);
  w.f64(options.spacing ?? 0);
  w.f64(options.interiorSpacing ?? 0);
  w.f64(options.alignmentWeight ?? 0);
  w.f64(options.sjFloor ?? 0);
  if (options.field !== undefined) {
    writeConstrainedFieldOptions(w, options.field);
  }
  return w.finish();
}

function fieldQuadsInvalidArg(
  reason: string,
  detail: Record<string, unknown>,
): RustBrepDomainOutcome<never> {
  return {
    ok: false,
    error: {
      code: 'model-invalid-argument',
      message: 'a field-guided quad network on a trimmed face',
      expected: 'a field-guided quad network on a trimmed face',
      detail: { ...detail, reason },
      hint: null,
    },
  };
}

function validateFieldQuadsArgs(
  face: number,
  options?: RustBrepFieldQuadsOptions,
): RustBrepDomainOutcome<never> | undefined {
  if (options?.rows !== undefined && (!Number.isInteger(options.rows) || options.rows < 1)) {
    return fieldQuadsInvalidArg('bad-rows', { rows: options.rows });
  }
  if (!Number.isInteger(face) || face < 0 || face > 0xffff_ffff) {
    return fieldQuadsInvalidArg('unknown-face', { face });
  }
  return undefined;
}

function decodeFieldQuadsOutput(blob: Uint8Array): RustBrepFieldQuadsResult {
  const dv = new DataView(blob.buffer, blob.byteOffset, blob.byteLength);
  const fxemLen = dv.getUint32(0, true);
  const jsonLen = dv.getUint32(4, true);
  const fieldLen = dv.getUint32(8, true);

  const fxem = blob.slice(16, 16 + fxemLen);
  const jsonOff = align8(16 + fxemLen);
  const meta = JSON.parse(
    textDecoder.decode(blob.subarray(jsonOff, jsonOff + jsonLen)),
    reviveNumber,
  ) as FieldQuadsMetaJson;
  const fieldOff = align8(jsonOff + jsonLen);
  const field = decodeConstrainedFieldOutput(blob.subarray(fieldOff, fieldOff + fieldLen));

  return {
    fxem,
    field,
    rowQuadCount: meta.rowQuadCount,
    report: {
      ...meta.report,
      field: field.report,
    },
  };
}

/** Build a field-aligned quad network on one trimmed NURBS or planar face of a B-Rep shape. */
export function rustBrepFieldQuads(
  shape: RustBrepShape,
  face: number,
  options?: RustBrepFieldQuadsOptions,
): KernelResult<RustBrepDomainOutcome<RustBrepFieldQuadsResult>> {
  const invalid = validateFieldQuadsArgs(face, options);
  if (invalid !== undefined) return ok(invalid);
  const payload = encodeFieldQuadsPayload(options);
  return invokeWithShape(
    shape,
    'rpc.brep_quad.field_quads',
    (h) =>
      new WireEncoder(12 + payload.byteLength)
        .u64(h)
        .u32(face >>> 0)
        .bytes(payload)
        .finish(),
    decodeFieldQuadsOutput,
  );
}

interface FieldQuadsMeshMetaJson extends FieldQuadsMetaJson {
  readonly names: RustFxemNames;
}

function decodeFieldQuadsMeshOutput(
  blob: Uint8Array,
  wasm: ModelingKernelWasmExports,
): RustBrepFieldQuadsMeshResult {
  const dv = new DataView(blob.buffer, blob.byteOffset, blob.byteLength);
  const meshHandle = dv.getBigUint64(0, true);
  const jsonLen = dv.getUint32(8, true);
  const fieldLen = dv.getUint32(12, true);

  const meta = JSON.parse(
    textDecoder.decode(blob.subarray(16, 16 + jsonLen)),
    reviveNumber,
  ) as FieldQuadsMeshMetaJson;
  const fieldOff = align8(16 + jsonLen);
  const field = decodeConstrainedFieldOutput(blob.subarray(fieldOff, fieldOff + fieldLen));

  return {
    mesh: new RustEditMesh(wasm, meshHandle),
    names: meta.names,
    field,
    rowQuadCount: meta.rowQuadCount,
    report: {
      ...meta.report,
      field: field.report,
    },
  };
}

/**
 * Build a field-aligned quad network on one trimmed NURBS or planar face directly into a retained
 * `RustEditMesh` handle without FXEM encoding/decoding.
 */
export function rustBrepFieldQuadsToMesh(
  shape: RustBrepShape,
  face: number,
  options?: RustBrepFieldQuadsOptions,
): KernelResult<RustBrepDomainOutcome<RustBrepFieldQuadsMeshResult>> {
  const invalid = validateFieldQuadsArgs(face, options);
  if (invalid !== undefined) return ok(invalid);
  const payload = encodeFieldQuadsPayload(options);
  return invokeWithWasmShape(
    shape,
    'rpc.brep_quad.field_quads_to_mesh',
    (h) =>
      new WireEncoder(12 + payload.byteLength)
        .u64(h)
        .u32(face >>> 0)
        .bytes(payload)
        .finish(),
    decodeFieldQuadsMeshOutput,
  );
}

// ---- 5. Fail-Closed Owned-Vertex Laplacian Relaxation -----------------------

function collectQuadVertexIds(
  quads: readonly (readonly [number, number, number, number])[],
): number[] {
  const unique = new Set<number>();
  for (let i = 0; i < quads.length; i++) {
    const q = quads[i] as readonly [number, number, number, number];
    unique.add(q[0]);
    unique.add(q[1]);
    unique.add(q[2]);
    unique.add(q[3]);
  }
  return [...unique].sort((a, b) => a - b);
}

function resolveVertexPosition(
  id: number,
  positions: ReadonlyMap<number, RustBrepP3> | ((id: number) => RustBrepP3),
): RustBrepP3 | undefined {
  return typeof positions === 'function' ? positions(id) : positions.get(id);
}

function encodeRelaxOwnedPayload(
  quads: readonly (readonly [number, number, number, number])[],
  owned: readonly number[],
  positions: ReadonlyMap<number, RustBrepP3> | ((id: number) => RustBrepP3),
): KernelResult<Uint8Array> {
  const vertIds = collectQuadVertexIds(quads);
  const w = new BinWriter(16 + quads.length * 16 + owned.length * 4 + 8 + vertIds.length * 32);
  w.u32(quads.length);
  w.u32(owned.length);
  w.u32(vertIds.length);
  w.u32(0);
  for (let i = 0; i < quads.length; i++) {
    const q = quads[i] as readonly [number, number, number, number];
    w.i32(q[0]);
    w.i32(q[1]);
    w.i32(q[2]);
    w.i32(q[3]);
  }
  for (let i = 0; i < owned.length; i++) w.i32(owned[i] as number);
  w.pad8();
  for (let i = 0; i < vertIds.length; i++) {
    const id = vertIds[i] as number;
    const p = resolveVertexPosition(id, positions);
    if (p === undefined) {
      return err(
        new KernelError('kernel-invalid-value', 'positions', `missing position for vertex ${id}`),
      );
    }
    w.i32(id);
    w.u32(0);
    w.p3(p);
  }
  return ok(w.finish());
}

function decodeRelaxOwnedOutput(blob: Uint8Array): Map<number, RustBrepP3> {
  const dv = new DataView(blob.buffer, blob.byteOffset, blob.byteLength);
  const count = dv.getUint32(0, true);
  const moved = new Map<number, RustBrepP3>();
  for (let i = 0; i < count; i++) {
    const base = 8 + i * 32;
    const id = dv.getInt32(base, true);
    const x = dv.getFloat64(base + 8, true);
    const y = dv.getFloat64(base + 16, true);
    const z = dv.getFloat64(base + 24, true);
    moved.set(id, [x, y, z]);
  }
  return moved;
}

/** Fail-closed Laplacian relaxation of interior quad vertices owned by a single source face. */
export function rustBrepRelaxOwned(
  quads: readonly (readonly [number, number, number, number])[],
  owned: readonly number[],
  positions: ReadonlyMap<number, RustBrepP3> | ((id: number) => RustBrepP3),
): KernelResult<Map<number, RustBrepP3>> {
  const encoded = encodeRelaxOwnedPayload(quads, owned, positions);
  if (!encoded.ok) return encoded;
  const res = invokeModelingRpc('rpc.brep_quad.relax_owned', encoded.value);
  if (!res.ok) return res;
  return ok(decodeRelaxOwnedOutput(res.value.bytes));
}
