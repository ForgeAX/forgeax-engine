import {
  ensureModelingKernelWasm,
  getModelingKernelWasm,
  type ModelingKernelWasmExports,
} from '@forgeax/modeling-kernel-wasm';
import { RustEditMesh } from './edit-mesh';
import { err, KernelError, type KernelResult, ok, readKernelError } from './result';

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

function align8(n: number): number {
  return ((n + 7) & ~7) >>> 0;
}

function requireBundledWasm(): KernelResult<ModelingKernelWasmExports> {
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

function disposedMeshError(): KernelResult<never> {
  return err(new KernelError('kernel-invalid-handle', 'handle', 'EditMesh has been disposed'));
}

function disposedPartSetError(): KernelResult<never> {
  return err(new KernelError('kernel-invalid-handle', 'handle', 'PartSet has been disposed'));
}

function reviveNumber(_key: string, value: unknown): unknown {
  if (value === 'Infinity') return Number.POSITIVE_INFINITY;
  if (value === '-Infinity') return Number.NEGATIVE_INFINITY;
  if (value === 'NaN') return Number.NaN;
  return value;
}

function stringifyWithNonFinite(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) => {
    if (typeof v === 'number' && !Number.isFinite(v)) {
      if (Number.isNaN(v)) return 'NaN';
      return v > 0 ? 'Infinity' : '-Infinity';
    }
    return v;
  });
}

function readLastBlobBytes(wasm: ModelingKernelWasmExports): Uint8Array {
  const len = wasm.mk_last_blob_len();
  const ptr = wasm.mk_last_blob_ptr();
  return new Uint8Array(wasm.memory.buffer, ptr, len).slice();
}

function readLastBlobText(wasm: ModelingKernelWasmExports): string {
  return textDecoder.decode(readLastBlobBytes(wasm));
}

function readLastBlobJson<T>(wasm: ModelingKernelWasmExports): T {
  return JSON.parse(readLastBlobText(wasm), reviveNumber) as T;
}

function readLastBlobDomainError(wasm: ModelingKernelWasmExports): RustAnalysisErrorPayload {
  return JSON.parse(readLastBlobText(wasm), reviveNumber) as RustAnalysisErrorPayload;
}

function stageBytes(wasm: ModelingKernelWasmExports, data: Uint8Array): number {
  if (data.byteLength === 0) return 0;
  const ptr = align8(wasm.mk_scratch_ensure(data.byteLength + 8));
  new Uint8Array(wasm.memory.buffer, ptr, data.byteLength).set(data);
  return ptr;
}

function toNumberArray(values: ArrayLike<number> | Iterable<number>): readonly number[] {
  if (Array.isArray(values)) return values as readonly number[];
  if ('length' in values && typeof values.length === 'number') {
    const out = new Array<number>(values.length);
    for (let i = 0; i < values.length; i++) out[i] = values[i] ?? 0;
    return out;
  }
  return Array.from(values as Iterable<number>);
}

function writeAffine(dv: DataView, off: number, tf: ArrayLike<number>): number {
  for (let i = 0; i < 12; i++) {
    dv.setFloat64(off + i * 8, tf[i] ?? 0, true);
  }
  return off + 96;
}

function writeF64Array(dv: DataView, off: number, values: ArrayLike<number>): number {
  for (let i = 0; i < values.length; i++) {
    dv.setFloat64(off, values[i] ?? 0, true);
    off += 8;
  }
  return off;
}

function writeU32Array(dv: DataView, off: number, values: ArrayLike<number>): number {
  for (let i = 0; i < values.length; i++) {
    dv.setUint32(off, (values[i] ?? 0) >>> 0, true);
    off += 4;
  }
  return off;
}

function writeI32Array(dv: DataView, off: number, values: ArrayLike<number>): number {
  for (let i = 0; i < values.length; i++) {
    dv.setInt32(off, (values[i] ?? 0) | 0, true);
    off += 4;
  }
  return off;
}

// ---- Shared Domain Types ----------------------------------------------------

export type RustAnalysisVec2 = readonly [number, number];
export type RustAnalysisVec3 = readonly [number, number, number];
export type RustAffine = readonly [
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
];

export const RUST_IDENTITY_AFFINE: RustAffine = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0];

export interface RustAnalysisErrorPayload {
  readonly code: string;
  readonly message: string;
  readonly expected: string;
  readonly detail: Record<string, unknown>;
  readonly hint: string | null;
}

export type RustAnalysisDomainOutcome<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: RustAnalysisErrorPayload };

// ---- 1. PartSet & Interference Types ----------------------------------------

export interface RustPartSoupInput {
  readonly name: string;
  readonly closed: boolean;
  readonly pos: Float64Array | ArrayLike<number>;
  readonly tris: Uint32Array | ArrayLike<number>;
  readonly triFace?: Int32Array | ArrayLike<number>;
}

export interface RustDesignedContact {
  readonly parts: readonly [string, string];
  readonly kind?: 'seat' | 'fit';
  readonly tolerance?: number;
  readonly gap?: readonly [number, number];
}

export type RustInterferenceStatus = 'confirmed' | 'candidate' | 'designed';
export type RustInterferenceReason = 'penetration' | 'contained' | 'contact' | 'through';
export type RustInterferenceBasis = 'depth' | 'reach';

export interface RustPairInterferenceOptions {
  readonly tolerance?: number;
  readonly designedTolerance?: number;
  readonly suggest?: boolean;
  readonly relative?: ArrayLike<number>;
}

export interface RustPairInterferenceResult {
  readonly parts: readonly [string, string];
  readonly status: RustInterferenceStatus;
  readonly reason: RustInterferenceReason;
  readonly basis: RustInterferenceBasis;
  readonly depth: number;
  readonly reach: number;
  readonly triangles: number;
  readonly faces: readonly [readonly number[], readonly number[]];
  readonly at: RustAnalysisVec3;
  readonly suggestedMove?: RustAnalysisVec3;
}

export interface RustFitCheck {
  readonly parts: readonly [string, string];
  readonly gap: readonly [number, number];
  readonly min: number;
  readonly max: number;
  readonly pass: boolean;
}

export interface RustPoseOptions {
  readonly tolerance?: number;
  readonly suggest?: boolean;
  readonly checkFits?: boolean;
}

export interface RustPoseReport {
  readonly pass: boolean;
  readonly confirmed: number;
  readonly candidates: number;
  readonly designed: number;
  readonly tested: number;
  readonly pairs: readonly RustPairInterferenceResult[];
  readonly fits: readonly RustFitCheck[];
}

export interface RustPartDistanceOptions {
  readonly limit: number;
  readonly enough?: number;
  readonly disjoint?: boolean;
  readonly relative?: ArrayLike<number>;
}

export interface RustPartDistanceResult {
  readonly distance: number;
}

export interface RustClosestPointResult {
  readonly point: RustAnalysisVec3;
  readonly normal: RustAnalysisVec3;
  readonly distance: number;
}

export interface RustClosestPairResult {
  readonly onA: RustAnalysisVec3;
  readonly onB: RustAnalysisVec3;
  readonly distance: number;
}

export type RustContactValidationStatus =
  | 'within'
  | 'apart'
  | 'exceeded'
  | 'mismatch'
  | 'unknown-part';

export interface RustContactValidationEntry {
  readonly parts: readonly [string, string];
  readonly status: RustContactValidationStatus;
  readonly depth: number;
  readonly tolerance: number;
  readonly distance?: number;
  readonly gap?: readonly [number, number];
  readonly excusedFaces?: readonly [readonly number[], readonly number[]];
}

export interface RustContactValidationReport {
  readonly exceeded: boolean;
  readonly entries: readonly RustContactValidationEntry[];
}

const partSetLeakRegistry =
  typeof FinalizationRegistry !== 'undefined'
    ? new FinalizationRegistry<{ wasm: ModelingKernelWasmExports; handle: bigint }>((entry) => {
        entry.wasm.mk_part_set_free(entry.handle);
      })
    : undefined;

/** Arena-managed Rust `PartSet` handle for repeated posed interference and clearance queries. */
export class RustPartSet {
  private handle: bigint;
  private disposed = false;

  constructor(
    readonly wasm: ModelingKernelWasmExports,
    handle: bigint,
  ) {
    this.handle = handle;
    partSetLeakRegistry?.register(this, { wasm, handle }, this);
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
    partSetLeakRegistry?.unregister(this);
    this.wasm.mk_part_set_free(this.handle);
    this.handle = 0n;
  }

  [Symbol.dispose](): void {
    this.dispose();
  }

  /** Test every part pair at one rigid pose (`transforms` has one 12-number affine per part). */
  testPose(
    transforms: readonly ArrayLike<number>[],
    contacts: readonly RustDesignedContact[] = [],
    options: RustPoseOptions = {},
  ): KernelResult<RustPoseReport> {
    if (this.disposed) return disposedPartSetError();
    for (let i = 0; i < transforms.length; i++) {
      if ((transforms[i]?.length ?? 0) < 12) {
        return err(
          new KernelError(
            'kernel-invalid-value',
            'transforms',
            `transform ${i} must have 12 numbers`,
          ),
        );
      }
    }
    const jsonBytes = textEncoder.encode(stringifyWithNonFinite({ contacts, options }));
    const totalBytes = 8 + transforms.length * 96 + jsonBytes.byteLength;
    const packet = new Uint8Array(totalBytes);
    const dv = new DataView(packet.buffer);
    dv.setUint32(0, transforms.length >>> 0, true);
    dv.setUint32(4, jsonBytes.byteLength >>> 0, true);
    let off = 8;
    for (let i = 0; i < transforms.length; i++) {
      off = writeAffine(dv, off, transforms[i] as ArrayLike<number>);
    }
    packet.set(jsonBytes, off);

    const ptr = stageBytes(this.wasm, packet);
    const status = this.wasm.mk_interference_test_pose(this.handle, ptr, packet.byteLength);
    if (status < 0) return err(readKernelError(this.wasm));
    return ok(readLastBlobJson<RustPoseReport>(this.wasm));
  }

  /** Exact interference between parts `aIdx` and `bIdx` at poses `tfA` and `tfB`. */
  pairInterference(
    aIdx: number,
    bIdx: number,
    tfA: ArrayLike<number>,
    tfB: ArrayLike<number>,
    options: RustPairInterferenceOptions = {},
  ): KernelResult<RustPairInterferenceResult | null> {
    if (this.disposed) return disposedPartSetError();
    if (tfA.length < 12 || tfB.length < 12) {
      return err(
        new KernelError('kernel-invalid-value', 'transform', 'affine transforms need 12 numbers'),
      );
    }
    const hasRel = options.relative !== undefined;
    if (hasRel && (options.relative?.length ?? 0) < 12) {
      return err(
        new KernelError('kernel-invalid-value', 'relative', 'relative transform needs 12 numbers'),
      );
    }
    const jsonPayload: Record<string, unknown> = {};
    if (options.tolerance !== undefined) jsonPayload.tolerance = options.tolerance;
    if (options.designedTolerance !== undefined) {
      jsonPayload.designedTolerance = options.designedTolerance;
    }
    if (options.suggest !== undefined) jsonPayload.suggest = options.suggest;
    const jsonBytes = textEncoder.encode(stringifyWithNonFinite(jsonPayload));

    const totalBytes = 8 + (hasRel ? 3 : 2) * 96 + jsonBytes.byteLength;
    const packet = new Uint8Array(totalBytes);
    const dv = new DataView(packet.buffer);
    dv.setUint32(0, hasRel ? 1 : 0, true);
    dv.setUint32(4, jsonBytes.byteLength >>> 0, true);
    let off = 8;
    off = writeAffine(dv, off, tfA);
    off = writeAffine(dv, off, tfB);
    if (hasRel && options.relative !== undefined) {
      off = writeAffine(dv, off, options.relative);
    }
    packet.set(jsonBytes, off);

    const ptr = stageBytes(this.wasm, packet);
    const status = this.wasm.mk_interference_pair(
      this.handle,
      aIdx >>> 0,
      bIdx >>> 0,
      ptr,
      packet.byteLength,
    );
    if (status < 0) return err(readKernelError(this.wasm));
    return ok(readLastBlobJson<RustPairInterferenceResult | null>(this.wasm));
  }

  /** Smallest surface distance between parts `aIdx` and `bIdx` searched up to `options.limit`. */
  pairDistance(
    aIdx: number,
    bIdx: number,
    tfA: ArrayLike<number>,
    tfB: ArrayLike<number>,
    options: RustPartDistanceOptions,
  ): KernelResult<RustPartDistanceResult | null> {
    if (this.disposed) return disposedPartSetError();
    if (tfA.length < 12 || tfB.length < 12) {
      return err(
        new KernelError('kernel-invalid-value', 'transform', 'affine transforms need 12 numbers'),
      );
    }
    const hasRel = options.relative !== undefined;
    if (hasRel && (options.relative?.length ?? 0) < 12) {
      return err(
        new KernelError('kernel-invalid-value', 'relative', 'relative transform needs 12 numbers'),
      );
    }
    const totalBytes = 8 + 96 + 96 + 16 + (hasRel ? 96 : 0);
    const packet = new Uint8Array(totalBytes);
    const dv = new DataView(packet.buffer);
    packet[0] = hasRel ? 1 : 0;
    packet[1] = options.disjoint ? 1 : 0;
    let off = 8;
    off = writeAffine(dv, off, tfA);
    off = writeAffine(dv, off, tfB);
    dv.setFloat64(off, options.limit, true);
    off += 8;
    dv.setFloat64(off, options.enough ?? 0, true);
    off += 8;
    if (hasRel && options.relative !== undefined) {
      writeAffine(dv, off, options.relative);
    }

    const ptr = stageBytes(this.wasm, packet);
    const status = this.wasm.mk_interference_pair_distance(
      this.handle,
      aIdx >>> 0,
      bIdx >>> 0,
      ptr,
      packet.byteLength,
    );
    if (status < 0) return err(readKernelError(this.wasm));
    return ok(readLastBlobJson<RustPartDistanceResult | null>(this.wasm));
  }

  /** Closest surface point on part `idx` (rest space) to `point`. */
  closestPoint(idx: number, point: RustAnalysisVec3): KernelResult<RustClosestPointResult | null> {
    if (this.disposed) return disposedPartSetError();
    const status = this.wasm.mk_interference_closest_point(
      this.handle,
      idx >>> 0,
      point[0],
      point[1],
      point[2],
    );
    if (status < 0) return err(readKernelError(this.wasm));
    return ok(readLastBlobJson<RustClosestPointResult | null>(this.wasm));
  }

  /** Approximately closest pair of surface points between parts `aIdx` and `bIdx` in rest space. */
  closestPair(aIdx: number, bIdx: number): KernelResult<RustClosestPairResult | null> {
    if (this.disposed) return disposedPartSetError();
    const status = this.wasm.mk_interference_closest_pair(this.handle, aIdx >>> 0, bIdx >>> 0);
    if (status < 0) return err(readKernelError(this.wasm));
    return ok(readLastBlobJson<RustClosestPairResult | null>(this.wasm));
  }
}

/** Build a retained `RustPartSet` directly from a live `RustEditMesh` by resolving part tags/labels. */
export function createRustPartSetFromMesh(
  mesh: RustEditMesh,
  partTags: readonly string[],
): KernelResult<RustPartSet> {
  if (mesh.isDisposed) return disposedMeshError();
  const wasm = mesh.wasm;
  const tagsBytes = textEncoder.encode(JSON.stringify(partTags));
  const ptr = stageBytes(wasm, tagsBytes);
  const handle = wasm.mk_part_set_create_from_mesh(mesh.rawHandle, ptr, tagsBytes.byteLength);
  if (handle === 0n) return err(readKernelError(wasm));
  return ok(new RustPartSet(wasm, handle));
}

/** Build a retained `RustPartSet` from standalone triangle soups (supporting multi-session `Rig` parts). */
export function createRustPartSetFromSoups(
  parts: readonly RustPartSoupInput[],
): KernelResult<RustPartSet> {
  const loaded = requireBundledWasm();
  if (!loaded.ok) return loaded;
  const wasm = loaded.value;

  const encodedNames = parts.map((p) => textEncoder.encode(p.name));
  let totalBytes = 4;
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i] as RustPartSoupInput;
    const nameBytes = encodedNames[i] as Uint8Array;
    const triFaceLen = p.triFace?.length ?? 0;
    totalBytes +=
      4 +
      nameBytes.byteLength +
      1 +
      4 +
      p.pos.length * 8 +
      4 +
      p.tris.length * 4 +
      4 +
      triFaceLen * 4;
  }

  const packet = new Uint8Array(totalBytes);
  const dv = new DataView(packet.buffer);
  dv.setUint32(0, parts.length >>> 0, true);
  let off = 4;
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i] as RustPartSoupInput;
    const nameBytes = encodedNames[i] as Uint8Array;
    dv.setUint32(off, nameBytes.byteLength >>> 0, true);
    off += 4;
    packet.set(nameBytes, off);
    off += nameBytes.byteLength;
    packet[off++] = p.closed ? 1 : 0;
    dv.setUint32(off, p.pos.length >>> 0, true);
    off += 4;
    off = writeF64Array(dv, off, p.pos);
    dv.setUint32(off, p.tris.length >>> 0, true);
    off += 4;
    off = writeU32Array(dv, off, p.tris);
    const triFace = p.triFace;
    const triFaceLen = triFace?.length ?? 0;
    dv.setUint32(off, triFaceLen >>> 0, true);
    off += 4;
    if (triFace !== undefined && triFaceLen > 0) {
      off = writeI32Array(dv, off, triFace);
    }
  }

  const ptr = stageBytes(wasm, packet);
  const handle = wasm.mk_part_set_create_from_soups(ptr, packet.byteLength);
  if (handle === 0n) return err(readKernelError(wasm));
  return ok(new RustPartSet(wasm, handle));
}

/** Validate declared assembly contacts directly on a live `RustEditMesh`. */
export function rustMeshValidateContacts(
  mesh: RustEditMesh,
  contacts: readonly RustDesignedContact[],
  tolerance?: number,
): KernelResult<RustContactValidationReport> {
  if (mesh.isDisposed) return disposedMeshError();
  const wasm = mesh.wasm;
  const payload = tolerance === undefined ? { contacts } : { contacts, tolerance };
  const bytes = textEncoder.encode(stringifyWithNonFinite(payload));
  const ptr = stageBytes(wasm, bytes);
  const status = wasm.mk_mesh_validate_contacts(mesh.rawHandle, ptr, bytes.byteLength);
  if (status < 0) return err(readKernelError(wasm));
  return ok(readLastBlobJson<RustContactValidationReport>(wasm));
}

// ---- 2. Surface Deviation ---------------------------------------------------

export interface RustSideDeviation {
  readonly max: number;
  readonly p95: number;
}

export interface RustSignedDeviation {
  readonly inside: RustSideDeviation;
  readonly outside: RustSideDeviation;
}

export interface RustDistanceStats {
  readonly max: number;
  readonly mean: number;
  readonly rms: number;
}

export interface RustSurfaceDeviation {
  readonly distance: RustDistanceStats;
  readonly signed: RustSignedDeviation;
}

export interface RustTriSoupInput {
  readonly pos: Float64Array | ArrayLike<number>;
  readonly tris: Uint32Array | ArrayLike<number>;
}

/** Compute two-sided unsigned Hausdorff distance and one-sided signed deviation on two live `RustEditMesh` handles. */
export function rustMeshSurfaceDeviation(
  refMesh: RustEditMesh,
  subjMesh: RustEditMesh,
): KernelResult<RustSurfaceDeviation> {
  if (refMesh.isDisposed || subjMesh.isDisposed) return disposedMeshError();
  if (refMesh.wasm !== subjMesh.wasm) {
    return err(
      new KernelError(
        'kernel-invalid-argument',
        'subjMesh',
        'reference and subject meshes must share the same WASM instance',
      ),
    );
  }
  const wasm = refMesh.wasm;
  const status = wasm.mk_mesh_surface_deviation(refMesh.rawHandle, subjMesh.rawHandle);
  if (status < 0) return err(readKernelError(wasm));
  return ok(readLastBlobJson<RustSurfaceDeviation>(wasm));
}

/** Compute two-sided unsigned Hausdorff distance and one-sided signed deviation on standalone triangle soups. */
export function rustSoupSurfaceDeviation(
  refSoup: RustTriSoupInput,
  subjSoup: RustTriSoupInput,
): KernelResult<RustSurfaceDeviation> {
  const loaded = requireBundledWasm();
  if (!loaded.ok) return loaded;
  const wasm = loaded.value;

  const refPosLen = refSoup.pos.length;
  const refTrisLen = refSoup.tris.length;
  const subjPosLen = subjSoup.pos.length;
  const subjTrisLen = subjSoup.tris.length;

  const totalBytes = 16 + (refPosLen + subjPosLen) * 8 + (refTrisLen + subjTrisLen) * 4;
  const packet = new Uint8Array(totalBytes);
  const dv = new DataView(packet.buffer);
  dv.setUint32(0, refPosLen >>> 0, true);
  dv.setUint32(4, refTrisLen >>> 0, true);
  dv.setUint32(8, subjPosLen >>> 0, true);
  dv.setUint32(12, subjTrisLen >>> 0, true);
  let off = 16;
  off = writeF64Array(dv, off, refSoup.pos);
  off = writeF64Array(dv, off, subjSoup.pos);
  off = writeU32Array(dv, off, refSoup.tris);
  writeU32Array(dv, off, subjSoup.tris);

  const ptr = stageBytes(wasm, packet);
  const status = wasm.mk_soup_surface_deviation(ptr, packet.byteLength);
  if (status < 0) return err(readKernelError(wasm));
  return ok(readLastBlobJson<RustSurfaceDeviation>(wasm));
}

// ---- 3. Shut-Lines ----------------------------------------------------------

export type RustShutLineZone = 'A' | 'B' | 'C';

export interface RustShutLineLimits {
  readonly gap: readonly [number, number];
  readonly flush: number;
  readonly parallelism: number;
  readonly symmetry: number;
  readonly visualGap: number;
}

export interface RustShutLineException {
  readonly limits: Partial<RustShutLineLimits>;
  readonly reason: string;
  readonly date: string;
}

export interface RustDtsRow {
  readonly id: string;
  readonly parts: readonly [string, string];
  readonly zone?: RustShutLineZone;
  readonly limits?: Partial<RustShutLineLimits>;
  readonly mirror?: string;
  readonly break?: { readonly drawing: string; readonly item: string };
  readonly exception?: RustShutLineException;
  readonly clearance?: { readonly min: number };
}

export interface RustShutLineOptions {
  readonly table: readonly RustDtsRow[];
  readonly step?: number;
  readonly reach?: number;
  readonly ends?: number;
}

export interface RustViewFrame {
  readonly origin?: RustAnalysisVec3;
  readonly right: RustAnalysisVec3;
  readonly up: RustAnalysisVec3;
  readonly forward?: RustAnalysisVec3;
}

export interface RustPreResolvedBreak {
  readonly id: string;
  readonly viewFrame: RustViewFrame;
  readonly polyline2d: readonly RustAnalysisVec2[];
  readonly inset?: number;
  readonly tolerance?: number;
}

export type RustShutLineCheck =
  | 'unmeasured'
  | 'clearance'
  | 'gap'
  | 'flush'
  | 'parallelism'
  | 'symmetry'
  | 'break'
  | 'coverage'
  | 'visual-gap';

export type RustShutLineStatus = 'pass' | 'fail' | 'excepted' | 'unmeasured';

export interface RustShutLineStats {
  readonly min: number;
  readonly max: number;
  readonly mean: number;
  readonly p10: number;
  readonly median: number;
  readonly p90: number;
}

export interface RustShutLineUncovered {
  readonly from: RustAnalysisVec3;
  readonly to: RustAnalysisVec3;
  readonly length: number;
}

export interface RustShutLineRow {
  readonly id: string;
  readonly parts: readonly [string, string];
  readonly zone: RustShutLineZone;
  readonly limits: RustShutLineLimits;
  readonly samples: number;
  readonly skipped: number;
  readonly coverage: number;
  readonly declaredLength?: number;
  readonly measuredLength?: number;
  readonly uncovered?: readonly RustShutLineUncovered[];
  readonly exception?: RustShutLineException;
  readonly gap?: RustShutLineStats;
  readonly visualGap?: RustShutLineStats;
  readonly flush?: number;
  readonly parallelism?: number;
  readonly symmetryDelta?: number;
  readonly worst?: {
    readonly at: RustAnalysisVec3;
    readonly gap: number;
    readonly flush: number;
  };
  readonly break?: {
    readonly max: number;
    readonly back: number;
    readonly coverage: number;
  };
  readonly clearance?: {
    readonly min: number;
    readonly distance: number;
    readonly at: RustAnalysisVec3;
  };
  readonly failures: readonly RustShutLineCheck[];
  readonly excepted: readonly RustShutLineCheck[];
  readonly status: RustShutLineStatus;
  readonly seamPoints?: readonly RustAnalysisVec3[];
}

export interface RustShutLineReport {
  readonly rows: readonly RustShutLineRow[];
  readonly pass: boolean;
  readonly counts: {
    readonly pass: number;
    readonly fail: number;
    readonly excepted: number;
    readonly unmeasured: number;
  };
}

function reviveZoneCSymmetry(limits: unknown): void {
  if (limits !== null && typeof limits === 'object') {
    const obj = limits as Record<string, unknown>;
    if (obj.symmetry === null) {
      obj.symmetry = Number.POSITIVE_INFINITY;
    }
  }
}

function reviveShutLineReport(report: RustShutLineReport): RustShutLineReport {
  for (const row of report.rows) {
    reviveZoneCSymmetry(row.limits);
  }
  return report;
}

function reviveShutLineError(error: RustAnalysisErrorPayload): RustAnalysisErrorPayload {
  reviveZoneCSymmetry(error.detail.limits);
  reviveZoneCSymmetry(error.detail.zoneLimits);
  return error;
}

/** Measure DTS shut-lines and clearance rows directly on a live `RustEditMesh`. */
export function rustMeshShutLines(
  mesh: RustEditMesh,
  options: RustShutLineOptions,
  breaks: readonly RustPreResolvedBreak[] = [],
): KernelResult<RustAnalysisDomainOutcome<RustShutLineReport>> {
  if (mesh.isDisposed) return disposedMeshError();
  const wasm = mesh.wasm;

  const optBytes = textEncoder.encode(stringifyWithNonFinite(options));
  const brkBytes =
    breaks.length === 0 ? new Uint8Array(0) : textEncoder.encode(stringifyWithNonFinite(breaks));

  const optAligned = align8(optBytes.byteLength);
  const totalBytes = optAligned + brkBytes.byteLength;
  const base = totalBytes > 0 ? align8(wasm.mk_scratch_ensure(totalBytes + 8)) : 0;
  const mem = new Uint8Array(wasm.memory.buffer);
  const optPtr = optBytes.byteLength > 0 ? base : 0;
  if (optBytes.byteLength > 0) {
    mem.set(optBytes, optPtr);
  }
  const brkPtr = brkBytes.byteLength > 0 ? base + optAligned : 0;
  if (brkBytes.byteLength > 0) {
    mem.set(brkBytes, brkPtr);
  }

  const status = wasm.mk_mesh_shut_lines(
    mesh.rawHandle,
    optPtr,
    optBytes.byteLength,
    brkPtr,
    brkBytes.byteLength,
  );
  if (status < 0) return err(readKernelError(wasm));
  if (status === 1) {
    return ok({ ok: false, error: reviveShutLineError(readLastBlobDomainError(wasm)) });
  }
  return ok({ ok: true, value: reviveShutLineReport(readLastBlobJson<RustShutLineReport>(wasm)) });
}

// ---- 4. Watertight & Coverage -----------------------------------------------

export type RustDesignedBoundary = 'trim' | 'shut-line' | 'clearance' | 'open';
export type RustChainKind = 'free' | 'rim';

export interface RustCoverageReferenceOptions {
  readonly tolerance: number;
  readonly spacing?: number;
}

export interface RustWatertightOptions {
  readonly tolerance?: number;
  readonly radius?: number;
  readonly shutReach?: number;
  readonly table?: readonly RustDtsRow[];
  readonly tJunctions?: readonly number[];
  readonly reference?: RustCoverageReferenceOptions;
}

export interface RustBoundaryChain {
  readonly id: number;
  readonly kind: RustChainKind;
  readonly part: string;
  readonly edges: number;
  readonly length: number;
  readonly closed: boolean;
  readonly designed?: RustDesignedBoundary;
  readonly gap: number | null;
  readonly partner: { readonly part: string; readonly chain: number } | null;
  readonly at: RustAnalysisVec3;
  readonly bounds: readonly [RustAnalysisVec3, RustAnalysisVec3];
}

export interface RustChainCounts {
  readonly designed: Readonly<Record<RustDesignedBoundary, number>>;
  readonly undesigned: number;
  readonly undesignedLength: number;
  readonly seams: number;
  readonly holes: number;
  readonly longest: number | null;
  readonly widest: number | null;
}

export interface RustWatertightPart {
  readonly part: string;
  readonly free: RustChainCounts;
  readonly rim: RustChainCounts;
  readonly tJunctions: number;
}

export interface RustCrossPart {
  readonly parts: readonly [string, string];
  readonly designed?: 'shut-line' | 'clearance';
  readonly gap: { readonly min: number; readonly median: number; readonly max: number };
  readonly lengths: readonly [number, number];
  readonly worst: RustAnalysisVec3;
}

export interface RustCoverageReport {
  readonly tolerance: number;
  readonly spacing: number;
  readonly samples: number;
  readonly area: number;
  readonly interior: { readonly p50: number; readonly p95: number; readonly max: number };
  readonly covered: {
    readonly p95: number;
    readonly max: number;
    readonly parts: readonly {
      readonly part: string | null;
      readonly p95: number;
      readonly max: number;
    }[];
  };
  readonly uncovered: number;
  readonly excluded: readonly {
    readonly reason: RustDesignedBoundary;
    readonly row?: string;
    readonly area: number;
    readonly share: number;
  }[];
}

export interface RustWatertightReport {
  readonly radius: number;
  readonly chains: readonly RustBoundaryChain[];
  readonly parts: readonly RustWatertightPart[];
  readonly crossPart: readonly RustCrossPart[];
  readonly coverage?: RustCoverageReport;
}

export interface RustValidationIssue {
  readonly code: string;
  readonly severity: 'error' | 'warn' | 'info';
  readonly detail: Record<string, unknown>;
}

export interface RustWatertightOutcome {
  readonly report: RustWatertightReport;
  readonly issues: readonly RustValidationIssue[];
}

/**
 * Run watertightness classification and optional reference-surface coverage on a live `RustEditMesh`.
 *
 * Pass a `RustEditMesh` as `referenceSurface` to borrow it directly in Rust (zero copy), or pass
 * FXEM snapshot bytes (`Uint8Array`) to decode in Rust.
 */
export function rustMeshWatertight(
  mesh: RustEditMesh,
  openEdges: ArrayLike<number> | Iterable<number> = [],
  options: RustWatertightOptions = {},
  referenceSurface?: RustEditMesh | Uint8Array,
): KernelResult<RustAnalysisDomainOutcome<RustWatertightOutcome>> {
  if (mesh.isDisposed) return disposedMeshError();
  const wasm = mesh.wasm;

  let refMeshHandle = 0n;
  let refFxemBytes: Uint8Array = new Uint8Array(0);
  if (referenceSurface instanceof RustEditMesh) {
    if (referenceSurface.isDisposed) return disposedMeshError();
    if (referenceSurface.wasm !== wasm) {
      return err(
        new KernelError(
          'kernel-invalid-argument',
          'referenceSurface',
          'reference mesh must share the same WASM instance',
        ),
      );
    }
    refMeshHandle = referenceSurface.rawHandle;
  } else if (referenceSurface instanceof Uint8Array) {
    refFxemBytes = referenceSurface;
  }

  const openList = toNumberArray(openEdges);
  const openBytesLen = openList.length * 4;
  const optBytes = textEncoder.encode(stringifyWithNonFinite(options));

  const openAligned = align8(openBytesLen);
  const optAligned = align8(optBytes.byteLength);
  const totalBytes = openAligned + optAligned + refFxemBytes.byteLength;
  const base = totalBytes > 0 ? align8(wasm.mk_scratch_ensure(totalBytes + 8)) : 0;

  const openPtr = openList.length > 0 ? base : 0;
  if (openList.length > 0) {
    const view = new Int32Array(wasm.memory.buffer, openPtr, openList.length);
    for (let i = 0; i < openList.length; i++) view[i] = (openList[i] ?? 0) | 0;
  }
  const mem = new Uint8Array(wasm.memory.buffer);
  const optPtr = optBytes.byteLength > 0 ? base + openAligned : 0;
  if (optBytes.byteLength > 0) {
    mem.set(optBytes, optPtr);
  }
  const fxemPtr = refFxemBytes.byteLength > 0 ? base + openAligned + optAligned : 0;
  if (refFxemBytes.byteLength > 0) {
    mem.set(refFxemBytes, fxemPtr);
  }

  const status = wasm.mk_mesh_watertight(
    mesh.rawHandle,
    openPtr,
    openList.length,
    optPtr,
    optBytes.byteLength,
    refMeshHandle,
    fxemPtr,
    refFxemBytes.byteLength,
  );
  if (status < 0) return err(readKernelError(wasm));
  if (status === 1) return ok({ ok: false, error: readLastBlobDomainError(wasm) });
  return ok({ ok: true, value: readLastBlobJson<RustWatertightOutcome>(wasm) });
}

// ---- 5. Full Lowpoly --------------------------------------------------------

export interface RustLowpolyUvPackOptions {
  readonly rotate?: boolean | { readonly step: 90 | 45 };
  readonly rotateStep?: number;
  readonly normalize?: boolean;
  readonly method?: 'skyline' | 'raster';
  readonly stack?: boolean | 'none' | 'congruent' | 'mirrored';
  readonly mirrorTolerance?: number;
  readonly orient?: 'minimal' | 'straight' | 'worldUp' | 'world-up';
  readonly snap?: boolean;
  readonly groups?: readonly string[];
  readonly fill?: 'proportional' | 'tight';
  readonly tiles?: {
    readonly across: number;
    readonly down?: number;
    readonly by?: 'group' | 'zone' | 'fit';
    readonly zones?: Readonly<Record<string, readonly [number, number]>>;
  };
  readonly priority?: Readonly<Record<string, number>>;
  readonly density?: {
    readonly target?: number;
    readonly tolerance?: number;
    readonly parts?: Readonly<Record<string, number>>;
  };
}

export interface RustLowpolyUvOptions {
  readonly channel?: 'uv0' | 'uv1' | 'uv2' | 'uv3' | 'uv4' | 'uv5' | 'uv6' | 'uv7' | 'color';
  readonly resolution?: number;
  readonly padding?: number | { readonly mips: number };
  readonly maxCharts?: number;
  readonly maxDistortion?: number;
  readonly maxNormalDeviation?: number;
  readonly method?: 'lscm' | 'expmap' | 'rectify';
  readonly refine?: 'slim' | boolean;
  readonly refineSlim?: boolean;
  readonly pack?: RustLowpolyUvPackOptions;
}

export interface RustLowpolyFullOptions {
  readonly union?: {
    readonly mode?: 'auto' | 'exact' | 'voxel' | 'none';
    readonly voxelSize?: number;
  };
  readonly targetFaces: number;
  readonly hardAngle?: number;
  readonly maxError?: number;
  readonly silhouette?: {
    readonly eyes?: readonly RustAnalysisVec3[];
    readonly weight?: number;
  };
  readonly silhouetteEyes?: readonly RustAnalysisVec3[];
  readonly silhouetteWeight?: number;
  readonly slivers?: number;
  readonly quads?:
    | false
    | {
        readonly maxAngle?: number;
        readonly maxPlanarity?: number;
      };
  readonly uv?: RustLowpolyUvOptions | boolean;
  readonly tags?: {
    readonly groupPrefix: string;
    readonly preserveGroups?: boolean;
  };
  readonly roles?: 'form';
  readonly rolesFormOnly?: boolean;
  readonly tolerance?: number;
  readonly workBudget?: number;
}

export type RustLowpolyUnionKind = 'none' | 'exact' | 'voxel' | 'mixed';

export type RustLowpolyIssueCode =
  | 'not-closed'
  | 'deviation'
  | 'silhouette'
  | 'quad-ratio'
  | 'valence'
  | 'planarity'
  | 'over-budget';

export interface RustLowpolyIssue {
  readonly code: RustLowpolyIssueCode;
  readonly severity: 'warn';
  readonly detail: Record<string, unknown>;
}

export interface RustLowpolyLost {
  readonly labels: Readonly<Record<string, number>>;
  readonly materials: Readonly<Record<string, number>>;
  readonly corners: Readonly<Record<string, number>>;
  readonly roles: Readonly<Record<string, number>>;
  readonly seams: number;
  readonly bySource: Readonly<
    Record<
      string,
      { readonly labels: number; readonly materials: number; readonly corners: number }
    >
  >;
}

export interface RustLowpolySlivers {
  readonly width: number;
  readonly found: number;
  readonly removed: number;
  readonly kept: number;
  readonly maxMove: number;
  readonly volumeChange: number;
}

export interface RustLowpolyGroupInfo {
  readonly tag?: string;
  readonly faces: number;
  readonly closed: boolean;
  readonly volume: number;
  readonly sources: readonly string[];
}

export interface RustLowpolyDiagnostic {
  readonly severity: 'info' | 'warn' | 'error';
  readonly message: string;
  readonly detail: Record<string, unknown>;
}

export interface RustLowpolyReportDetail {
  readonly pass: boolean;
  readonly issues: readonly RustLowpolyIssue[];
  readonly union: RustLowpolyUnionKind;
  readonly fallback: boolean;
  readonly exactError?: string;
  readonly voxelSize?: number;
  readonly clusters?: number;
  readonly lost?: RustLowpolyLost;
  readonly parts: number;
  readonly partVolumes: readonly number[];
  readonly components: readonly RustLowpolyGroupInfo[];
  readonly tris: number;
  readonly quadAreaRatio: number;
  readonly regularValence: number;
  readonly highValence: number;
  readonly planarityP99: number;
  readonly hausdorff: number;
  readonly hausdorffMean: number;
  readonly signed: RustSignedDeviation;
  readonly simplify: Record<string, unknown>;
  readonly slivers?: RustLowpolySlivers;
}

export interface RustLowpolyFullReport {
  readonly lowpoly: number;
  readonly scale: number;
  readonly detail: RustLowpolyReportDetail;
  readonly diagnostics: readonly RustLowpolyDiagnostic[];
}

/**
 * Run the full-contract `lowpoly` pipeline in-place on a live `RustEditMesh` handle.
 * Synchronizes SoA views automatically after the Rust mutation.
 */
export function rustMeshLowpolyFull(
  mesh: RustEditMesh,
  faces: ArrayLike<number> | Iterable<number>,
  options: RustLowpolyFullOptions,
): KernelResult<RustAnalysisDomainOutcome<RustLowpolyFullReport>> {
  if (mesh.isDisposed) return disposedMeshError();
  const wasm = mesh.wasm;

  const faceList = toNumberArray(faces);
  const facesBytesLen = faceList.length * 4;
  const optBytes = textEncoder.encode(stringifyWithNonFinite(options));

  const facesAligned = align8(facesBytesLen);
  const totalBytes = facesAligned + optBytes.byteLength;
  const base = totalBytes > 0 ? align8(wasm.mk_scratch_ensure(totalBytes + 8)) : 0;

  const facesPtr = faceList.length > 0 ? base : 0;
  if (faceList.length > 0) {
    const view = new Int32Array(wasm.memory.buffer, facesPtr, faceList.length);
    for (let i = 0; i < faceList.length; i++) view[i] = (faceList[i] ?? 0) | 0;
  }
  const optPtr = optBytes.byteLength > 0 ? base + facesAligned : 0;
  if (optBytes.byteLength > 0) {
    new Uint8Array(wasm.memory.buffer, optPtr, optBytes.byteLength).set(optBytes);
  }

  const status = wasm.mk_mesh_lowpoly_full(
    mesh.rawHandle,
    facesPtr,
    faceList.length,
    optPtr,
    optBytes.byteLength,
  );
  mesh.syncAfterExternalWrite();
  if (status < 0) return err(readKernelError(wasm));
  if (status === 1) return ok({ ok: false, error: readLastBlobDomainError(wasm) });
  return ok({ ok: true, value: readLastBlobJson<RustLowpolyFullReport>(wasm) });
}
