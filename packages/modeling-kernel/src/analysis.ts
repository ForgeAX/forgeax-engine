import { RustEditMesh } from './edit-mesh';
import {
  BinWriter,
  reviveNumber,
  stringifyWithNonFinite,
  textDecoder,
  textEncoder,
} from './ffi-codec';
import {
  createModelingProtocolClient,
  invokeModelingRpc,
  invokeModelingRpcRaw,
  type ModelingProtocolTransport,
  prependU64,
} from './protocol';
import { err, KernelError, type KernelResult, ok } from './result';

const EMPTY_BYTES = new Uint8Array(0);

function parseJson<T>(bytes: Uint8Array): T {
  return JSON.parse(textDecoder.decode(bytes), reviveNumber) as T;
}

function invokeTransportRaw(
  transport: ModelingProtocolTransport,
  method: `rpc.analysis.${string}`,
  payload: Uint8Array,
): KernelResult<Uint8Array> {
  try {
    return ok(transport.invoke(method, payload));
  } catch (cause) {
    if (cause instanceof KernelError) return err(cause);
    return err(new KernelError('kernel-internal', method, String(cause)));
  }
}

function disposedMeshError(): KernelResult<never> {
  return err(new KernelError('kernel-invalid-handle', 'handle', 'EditMesh has been disposed'));
}

function disposedPartSetError(): KernelResult<never> {
  return err(new KernelError('kernel-invalid-handle', 'handle', 'PartSet has been disposed'));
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
    ? new FinalizationRegistry<{ transport: ModelingProtocolTransport; handle: bigint }>(
        (entry) => {
          try {
            entry.transport.invoke('rpc.analysis.part_set_free', prependU64(entry.handle));
          } catch {
            // Ignore finalization errors after host runtime teardown.
          }
        },
      )
    : undefined;

/** Arena-managed Rust `PartSet` handle for repeated posed interference and clearance queries. */
export class RustPartSet {
  private handle: bigint;
  private disposed = false;

  constructor(
    readonly transport: ModelingProtocolTransport,
    handle: bigint,
  ) {
    this.handle = handle;
    partSetLeakRegistry?.register(this, { transport, handle }, this);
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
    try {
      this.transport.invoke('rpc.analysis.part_set_free', prependU64(this.handle));
    } catch {
      // Ignore dispose errors if host runtime was already reset.
    }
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

    const res = invokeTransportRaw(
      this.transport,
      'rpc.analysis.interference_test_pose',
      prependU64(this.handle, packet),
    );
    if (!res.ok) return res;
    return ok(parseJson<RustPoseReport>(res.value));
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

    const totalBytes = 16 + 8 + (hasRel ? 3 : 2) * 96 + jsonBytes.byteLength;
    const packet = new Uint8Array(totalBytes);
    const dv = new DataView(packet.buffer);
    dv.setBigUint64(0, this.handle, true);
    dv.setUint32(8, aIdx >>> 0, true);
    dv.setUint32(12, bIdx >>> 0, true);
    dv.setUint32(16, hasRel ? 1 : 0, true);
    dv.setUint32(20, jsonBytes.byteLength >>> 0, true);
    let off = 24;
    off = writeAffine(dv, off, tfA);
    off = writeAffine(dv, off, tfB);
    if (hasRel && options.relative !== undefined) {
      off = writeAffine(dv, off, options.relative);
    }
    packet.set(jsonBytes, off);

    const res = invokeTransportRaw(this.transport, 'rpc.analysis.interference_pair', packet);
    if (!res.ok) return res;
    return ok(parseJson<RustPairInterferenceResult | null>(res.value));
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
    const totalBytes = 16 + 8 + 96 + 96 + 16 + (hasRel ? 96 : 0);
    const packet = new Uint8Array(totalBytes);
    const dv = new DataView(packet.buffer);
    dv.setBigUint64(0, this.handle, true);
    dv.setUint32(8, aIdx >>> 0, true);
    dv.setUint32(12, bIdx >>> 0, true);
    packet[16] = hasRel ? 1 : 0;
    packet[17] = options.disjoint ? 1 : 0;
    let off = 24;
    off = writeAffine(dv, off, tfA);
    off = writeAffine(dv, off, tfB);
    dv.setFloat64(off, options.limit, true);
    off += 8;
    dv.setFloat64(off, options.enough ?? 0, true);
    off += 8;
    if (hasRel && options.relative !== undefined) {
      writeAffine(dv, off, options.relative);
    }

    const res = invokeTransportRaw(
      this.transport,
      'rpc.analysis.interference_pair_distance',
      packet,
    );
    if (!res.ok) return res;
    return ok(parseJson<RustPartDistanceResult | null>(res.value));
  }

  /** Closest surface point on part `idx` (rest space) to `point`. */
  closestPoint(idx: number, point: RustAnalysisVec3): KernelResult<RustClosestPointResult | null> {
    if (this.disposed) return disposedPartSetError();
    const w = new BinWriter(36);
    w.u64(this.handle);
    w.u32(idx >>> 0);
    w.p3(point);
    const res = invokeTransportRaw(
      this.transport,
      'rpc.analysis.interference_closest_point',
      w.finish(),
    );
    if (!res.ok) return res;
    return ok(parseJson<RustClosestPointResult | null>(res.value));
  }

  /** Approximately closest pair of surface points between parts `aIdx` and `bIdx` in rest space. */
  closestPair(aIdx: number, bIdx: number): KernelResult<RustClosestPairResult | null> {
    if (this.disposed) return disposedPartSetError();
    const w = new BinWriter(16);
    w.u64(this.handle);
    w.u32(aIdx >>> 0);
    w.u32(bIdx >>> 0);
    const res = invokeTransportRaw(
      this.transport,
      'rpc.analysis.interference_closest_pair',
      w.finish(),
    );
    if (!res.ok) return res;
    return ok(parseJson<RustClosestPairResult | null>(res.value));
  }
}

/** Build a retained `RustPartSet` directly from a live `RustEditMesh` by resolving part tags/labels. */
export function createRustPartSetFromMesh(
  mesh: RustEditMesh,
  partTags: readonly string[],
): KernelResult<RustPartSet> {
  if (mesh.isDisposed) return disposedMeshError();
  const tagsBytes = textEncoder.encode(JSON.stringify(partTags));
  try {
    const transport = createModelingProtocolClient({ wasm: mesh.wasm }).transport;
    const raw = transport.invoke(
      'rpc.analysis.part_set_from_mesh',
      prependU64(mesh.rawHandle, tagsBytes),
    );
    const handle = new DataView(raw.buffer, raw.byteOffset, raw.byteLength).getBigUint64(0, true);
    return ok(new RustPartSet(transport, handle));
  } catch (cause) {
    if (cause instanceof KernelError) return err(cause);
    return err(
      new KernelError('kernel-internal', 'rpc.analysis.part_set_from_mesh', String(cause)),
    );
  }
}

/** Build a retained `RustPartSet` from standalone triangle soups (supporting multi-session `Rig` parts). */
export function createRustPartSetFromSoups(
  parts: readonly RustPartSoupInput[],
): KernelResult<RustPartSet> {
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

  try {
    const transport = createModelingProtocolClient().transport;
    const raw = transport.invoke('rpc.analysis.part_set_from_soups', packet);
    const handle = new DataView(raw.buffer, raw.byteOffset, raw.byteLength).getBigUint64(0, true);
    return ok(new RustPartSet(transport, handle));
  } catch (cause) {
    if (cause instanceof KernelError) return err(cause);
    return err(
      new KernelError('kernel-internal', 'rpc.analysis.part_set_from_soups', String(cause)),
    );
  }
}

/** Validate declared assembly contacts directly on a live `RustEditMesh`. */
export function rustMeshValidateContacts(
  mesh: RustEditMesh,
  contacts: readonly RustDesignedContact[],
  tolerance?: number,
): KernelResult<RustContactValidationReport> {
  if (mesh.isDisposed) return disposedMeshError();
  const payload = tolerance === undefined ? { contacts } : { contacts, tolerance };
  const bytes = textEncoder.encode(stringifyWithNonFinite(payload));
  const res = invokeModelingRpcRaw(
    'rpc.analysis.mesh_validate_contacts',
    prependU64(mesh.rawHandle, bytes),
    mesh.wasm,
  );
  if (!res.ok) return res;
  return ok(parseJson<RustContactValidationReport>(res.value));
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
  const w = new BinWriter(16);
  w.u64(refMesh.rawHandle);
  w.u64(subjMesh.rawHandle);
  const res = invokeModelingRpcRaw('rpc.analysis.mesh_surface_deviation', w.finish(), refMesh.wasm);
  if (!res.ok) return res;
  return ok(parseJson<RustSurfaceDeviation>(res.value));
}

/** Compute two-sided unsigned Hausdorff distance and one-sided signed deviation on standalone triangle soups. */
export function rustSoupSurfaceDeviation(
  refSoup: RustTriSoupInput,
  subjSoup: RustTriSoupInput,
): KernelResult<RustSurfaceDeviation> {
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

  const res = invokeModelingRpcRaw('rpc.analysis.soup_surface_deviation', packet);
  if (!res.ok) return res;
  return ok(parseJson<RustSurfaceDeviation>(res.value));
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
  const optBytes = textEncoder.encode(stringifyWithNonFinite(options));
  const brkBytes =
    breaks.length === 0 ? EMPTY_BYTES : textEncoder.encode(stringifyWithNonFinite(breaks));
  const w = new BinWriter(16 + optBytes.byteLength + brkBytes.byteLength);
  w.u64(mesh.rawHandle);
  w.bytesWithU32Len(optBytes);
  w.bytesWithU32Len(brkBytes);

  const res = invokeModelingRpc('rpc.analysis.mesh_shut_lines', w.finish(), mesh.wasm);
  if (!res.ok) return res;
  if (res.value.status === 1) {
    return ok({
      ok: false,
      error: reviveShutLineError(parseJson<RustAnalysisErrorPayload>(res.value.bytes)),
    });
  }
  return ok({
    ok: true,
    value: reviveShutLineReport(parseJson<RustShutLineReport>(res.value.bytes)),
  });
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

  let refMeshHandle = 0n;
  let refFxemBytes: Uint8Array = EMPTY_BYTES;
  if (referenceSurface instanceof RustEditMesh) {
    if (referenceSurface.isDisposed) return disposedMeshError();
    if (referenceSurface.wasm !== mesh.wasm) {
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
  const optBytes = textEncoder.encode(stringifyWithNonFinite(options));
  const w = new BinWriter(28 + openList.length * 4 + optBytes.byteLength + refFxemBytes.byteLength);
  w.u64(mesh.rawHandle);
  w.u64(refMeshHandle);
  w.u32(openList.length >>> 0);
  w.i32Array(openList);
  w.bytesWithU32Len(optBytes);
  w.bytesWithU32Len(refFxemBytes);

  const res = invokeModelingRpc('rpc.analysis.mesh_watertight', w.finish(), mesh.wasm);
  if (!res.ok) return res;
  if (res.value.status === 1) {
    return ok({ ok: false, error: parseJson<RustAnalysisErrorPayload>(res.value.bytes) });
  }
  return ok({ ok: true, value: parseJson<RustWatertightOutcome>(res.value.bytes) });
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

  const faceList = toNumberArray(faces);
  const optBytes = textEncoder.encode(stringifyWithNonFinite(options));
  const w = new BinWriter(16 + faceList.length * 4 + optBytes.byteLength);
  w.u64(mesh.rawHandle);
  w.u32(faceList.length >>> 0);
  w.i32Array(faceList);
  w.bytesWithU32Len(optBytes);

  const res = invokeModelingRpc('rpc.analysis.mesh_lowpoly_full', w.finish(), mesh.wasm);
  mesh.syncAfterExternalWrite();
  if (!res.ok) return res;
  if (res.value.status === 1) {
    return ok({ ok: false, error: parseJson<RustAnalysisErrorPayload>(res.value.bytes) });
  }
  return ok({ ok: true, value: parseJson<RustLowpolyFullReport>(res.value.bytes) });
}
