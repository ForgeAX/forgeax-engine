import {
  ensureModelingKernelWasm,
  getModelingKernelWasm,
  type ModelingKernelWasmExports,
} from '@forgeax/modeling-kernel-wasm';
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
import type {
  RustComponentSolveReport,
  RustCrossField,
  RustCrossFieldReport,
  RustSingularity,
  RustZonePinReport,
} from './quad';
import type { RustFxemNames } from './query-export';
import { err, KernelError, type KernelResult, ok, readKernelError } from './result';

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

// ---- Wire Constants (matched with packages/modeling-kernel-wasm/src/brep_quad.rs) ----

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

function align8(n: number): number {
  return ((n + 7) & ~7) >>> 0;
}

function reviveNumber(_key: string, value: unknown): unknown {
  if (value === 'Infinity') return Number.POSITIVE_INFINITY;
  if (value === '-Infinity') return Number.NEGATIVE_INFINITY;
  if (value === 'NaN') return Number.NaN;
  return value;
}

function requireBrepQuadWasm(): KernelResult<ModelingKernelWasmExports> {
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

function invokeWithShape<T>(
  shape: RustBrepShape,
  invoke: (wasm: ModelingKernelWasmExports, handle: bigint) => number,
  decode: (blob: Uint8Array, wasm: ModelingKernelWasmExports) => T,
): KernelResult<RustBrepDomainOutcome<T>> {
  const loaded = requireBrepQuadWasm();
  if (!loaded.ok) return loaded;
  const wasm = loaded.value;
  const handle = ensureShapeHandle(wasm, shape);
  if (!handle.ok) return handle;
  const status = invoke(wasm, handle.value);
  if (status < 0) return err(readKernelError(wasm));
  if (status === 1) return ok({ ok: false, error: readLastBlobDomainError(wasm) });
  return ok({ ok: true, value: decode(readLastBlobBytes(wasm), wasm) });
}

class BinWriter {
  private buf: Uint8Array;
  private dv: DataView;
  private pos = 0;

  constructor(initialCapacity = 128) {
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

  p3(p: RustBrepP3): void {
    this.f64(p[0]);
    this.f64(p[1]);
    this.f64(p[2]);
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
    (wasm, h) => wasm.mk_brep_quad_quadrangulate(h, stageBytes(wasm, payload), payload.byteLength),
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
  return invokeWithShape(
    shape,
    (wasm, h) =>
      wasm.mk_brep_quad_quadrangulate_to_mesh(h, stageBytes(wasm, payload), payload.byteLength),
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
  const loaded = requireBrepQuadWasm();
  if (!loaded.ok) return loaded;
  const wasm = loaded.value;
  const status = wasm.mk_brep_quad_matching(stageBytes(wasm, payload), payload.byteLength);
  if (status < 0) return err(readKernelError(wasm));
  if (status === 1) {
    const detail = readLastBlobDomainError(wasm).detail as {
      readonly reason: RustBrepMatchingFailureReason;
    };
    return ok({ ok: false, reason: detail.reason });
  }
  return ok(decodeMatchingOutput(readLastBlobBytes(wasm)));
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
    (wasm, h) =>
      wasm.mk_brep_quad_constrained_field(h, stageBytes(wasm, payload), payload.byteLength),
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
    (wasm, h) =>
      wasm.mk_brep_quad_field_quads(h, face >>> 0, stageBytes(wasm, payload), payload.byteLength),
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
  return invokeWithShape(
    shape,
    (wasm, h) =>
      wasm.mk_brep_quad_field_quads_to_mesh(
        h,
        face >>> 0,
        stageBytes(wasm, payload),
        payload.byteLength,
      ),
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
  const loaded = requireBrepQuadWasm();
  if (!loaded.ok) return loaded;
  const wasm = loaded.value;
  const encoded = encodeRelaxOwnedPayload(quads, owned, positions);
  if (!encoded.ok) return encoded;
  const payload = encoded.value;
  const status = wasm.mk_brep_quad_relax_owned(stageBytes(wasm, payload), payload.byteLength);
  if (status < 0) return err(readKernelError(wasm));
  return ok(decodeRelaxOwnedOutput(readLastBlobBytes(wasm)));
}
