import {
  ensureModelingKernelWasm,
  getModelingKernelWasm,
  type ModelingKernelWasmExports,
} from '@forgeax/modeling-kernel-wasm';
import { RustEditMesh } from './edit-mesh';
import { err, KernelError, type KernelResult, ok, readKernelError } from './result';

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

const CF_FLAG_HAS_SHARP_DEGREES = 1 << 0;
const CF_FLAG_CONSTRAIN = 1 << 1;
const CF_FLAG_HAS_CURVATURE_ALIGNMENT = 1 << 2;
const CF_FLAG_HAS_ZONE_PIN = 1 << 3;
const CF_FLAG_HAS_INPUT_FACE_OF = 1 << 4;
const CF_FLAG_HAS_WORK_BUDGET = 1 << 5;

const MCF_FLAG_HAS_MAX_PHASES = 1 << 0;

const IF_FLAG_FLOW_DISABLED = 1 << 0;
const IF_FLAG_HAS_MAX_CAPACITY = 1 << 1;
const IF_FLAG_HAS_MAX_PHASES = 1 << 2;
const IF_FLAG_SITE_IS_VERTEX = 1 << 3;

const FD_FLAG_HAS_FACES = 1 << 0;
const FD_FLAG_SEGMENTS_MODE = 1 << 1;

const LF_FLAG_PRINCIPAL = 1 << 0;
const LF_FLAG_HAS_TRI_DATA = 1 << 1;

const FLOW_VALUE_LIMIT = 1 << 30;
const DEFAULT_SHARP_DEGREES = 30;
const DEFAULT_MAX_ANGLE = 15;
const DEFAULT_MAX_PLANARITY = 0.02;
const DEFAULT_SUBDIVISION_DEPTH = 64;
const DEFAULT_WORK_BUDGET = 200_000_000;

function align4(n: number): number {
  return (n + 3) & ~3;
}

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

function reviveNumber(_key: string, value: unknown): unknown {
  if (value === 'Infinity') return Number.POSITIVE_INFINITY;
  if (value === '-Infinity') return Number.NEGATIVE_INFINITY;
  if (value === 'NaN') return Number.NaN;
  return value;
}

function readLastBlobBytes(wasm: ModelingKernelWasmExports): Uint8Array {
  const len = wasm.mk_last_blob_len();
  const ptr = wasm.mk_last_blob_ptr();
  return new Uint8Array(wasm.memory.buffer, ptr, len).slice();
}

function readLastBlobError(wasm: ModelingKernelWasmExports): RustQuadErrorPayload {
  const text = textDecoder.decode(readLastBlobBytes(wasm));
  return JSON.parse(text) as RustQuadErrorPayload;
}

function stagePacket(wasm: ModelingKernelWasmExports, packet: Uint8Array): number {
  if (packet.byteLength === 0) return 0;
  const ptr = align8(wasm.mk_scratch_ensure(packet.byteLength + 8));
  new Uint8Array(wasm.memory.buffer, ptr, packet.byteLength).set(packet);
  return ptr;
}

function toArray(values: ArrayLike<number> | Iterable<number>): readonly number[] {
  if (Array.isArray(values)) return values as readonly number[];
  if ('length' in values && typeof values.length === 'number') {
    const arr = new Array<number>(values.length);
    for (let i = 0; i < values.length; i++) arr[i] = values[i] ?? 0;
    return arr;
  }
  return Array.from(values as Iterable<number>);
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

function writeEdgePairs(
  dv: DataView,
  off: number,
  edges: readonly (readonly [number, number])[],
): number {
  for (let i = 0; i < edges.length; i++) {
    const pair = edges[i] as readonly [number, number];
    dv.setUint32(off, pair[0] >>> 0, true);
    dv.setUint32(off + 4, pair[1] >>> 0, true);
    off += 8;
  }
  return off;
}

function encodeFlowInt(v: number, invalidSentinel: number): number {
  if (!Number.isInteger(v) || v < -2_147_483_648 || v > 2_147_483_647) {
    return invalidSentinel;
  }
  return v | 0;
}

function buildPrototypeSafeMap(
  ids: readonly string[],
  distances: Float64Array,
  distanceOffset: number,
): Readonly<Record<string, number>> {
  const map: Record<string, number> = Object.create(null) as Record<string, number>;
  for (let i = 0; i < ids.length; i++) {
    const id = ids[i];
    if (id !== undefined) {
      map[id] = distances[distanceOffset + i] ?? Number.POSITIVE_INFINITY;
    }
  }
  return map;
}

// ---- Shared Error & Domain Types --------------------------------------------

export type RustVec3 = readonly [number, number, number];

export interface RustQuadErrorPayload {
  readonly code: string;
  readonly expected: string;
  readonly detail: Record<string, unknown>;
  readonly hint: string | null;
}

export type RustQuadDomainOutcome<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: RustQuadErrorPayload };

// ---- 1. 4-RoSy Cross Field --------------------------------------------------

export interface RustTriMeshInput {
  readonly positions: Float64Array | ArrayLike<number>;
  readonly triangles: Uint32Array | ArrayLike<number>;
}

export interface RustTriMesh {
  readonly positions: Float64Array;
  readonly triangles: Uint32Array;
}

export interface RustSingularity {
  readonly at: number;
  readonly index: number;
}

export interface RustCrossField {
  readonly site: 'face' | 'vertex';
  readonly mesh: RustTriMesh;
  readonly normal: Float64Array;
  readonly direction: Float64Array;
  readonly fixed: Uint8Array;
  readonly singularities: readonly RustSingularity[];
}

export interface RustComponentSolveReport {
  readonly kind: 'eigen' | 'dirichlet' | 'aligned';
  readonly triangles: number;
  readonly iterations: number;
  readonly residual: number;
}

export interface RustZonePinOptions {
  readonly hardLoopEdges: readonly (readonly [number, number])[];
  readonly zoneWidth?: number;
  readonly maxPinJumpDegrees?: number;
  readonly inputFaceOf?: Uint32Array | ArrayLike<number>;
}

export interface RustZonePinReport {
  readonly zone: Uint8Array;
  readonly added: Uint8Array;
  readonly zoneDistance: number;
  readonly zoneTriangles: number;
  readonly maxPinJumpDegrees: number;
  readonly singularitiesInZone: number;
}

export interface RustQuadCrossFieldOptions {
  readonly sharpDegrees?: number;
  readonly edges?: readonly (readonly [number, number])[];
  readonly constrain?: boolean;
  readonly maxEigenIterations?: number;
  readonly curvatureAlignment?: number;
  readonly pinTriangles?: readonly (readonly [number, RustVec3])[];
  readonly zonePin?: RustZonePinOptions;
  readonly workBudget?: number;
}

export interface RustCrossFieldReport {
  readonly splitTriangles: number;
  readonly splitMap: Uint32Array;
  readonly featureEdges: number;
  readonly constrainedTriangles: number;
  readonly components: number;
  readonly solves: readonly RustComponentSolveReport[];
  readonly energy: number;
  readonly chi: number | null;
  readonly indexSum: number | null;
  readonly indexRounding: number;
  readonly featureAngleError: { readonly max: number; readonly samples: number };
  readonly zonePin?: RustZonePinReport;
}

export interface RustCrossFieldResult {
  readonly field: RustCrossField;
  readonly report: RustCrossFieldReport;
}

interface CrossFieldMetaJson {
  readonly site: 'face' | 'vertex';
  readonly vertexCount: number;
  readonly faceCount: number;
  readonly singularities: readonly RustSingularity[];
  readonly report: {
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
  };
  readonly zonePin: {
    readonly zoneDistance: number;
    readonly zoneTriangles: number;
    readonly maxPinJumpDegrees: number;
    readonly singularitiesInZone: number;
  } | null;
}

function buildQuadCrossFieldFlags(options: RustQuadCrossFieldOptions): number {
  let flags = 0;
  if (options.sharpDegrees !== undefined) flags |= CF_FLAG_HAS_SHARP_DEGREES;
  if (options.constrain ?? true) flags |= CF_FLAG_CONSTRAIN;
  if (options.curvatureAlignment !== undefined) flags |= CF_FLAG_HAS_CURVATURE_ALIGNMENT;
  if (options.zonePin !== undefined) flags |= CF_FLAG_HAS_ZONE_PIN;
  if (options.zonePin?.inputFaceOf !== undefined) flags |= CF_FLAG_HAS_INPUT_FACE_OF;
  if (options.workBudget !== undefined) flags |= CF_FLAG_HAS_WORK_BUDGET;
  return flags;
}

function encodeQuadCrossFieldPacket(
  mesh: RustTriMeshInput,
  options: RustQuadCrossFieldOptions,
): Uint8Array {
  const featureEdges = options.edges ?? [];
  const pinTriangles = options.pinTriangles ?? [];
  const zp = options.zonePin;
  const hardLoopEdges = zp?.hardLoopEdges ?? [];
  const inputFaceOf = zp?.inputFaceOf;
  const posLen = mesh.positions.length;
  const triLen = mesh.triangles.length;
  const inputFaceLen = inputFaceOf?.length ?? 0;
  const pinCount = pinTriangles.length;

  const totalBytes =
    80 +
    posLen * 8 +
    pinCount * 3 * 8 +
    triLen * 4 +
    featureEdges.length * 8 +
    hardLoopEdges.length * 8 +
    inputFaceLen * 4 +
    pinCount * 4;

  const packet = new Uint8Array(totalBytes);
  const dv = new DataView(packet.buffer);
  dv.setUint32(0, buildQuadCrossFieldFlags(options) >>> 0, true);
  dv.setUint32(4, (options.maxEigenIterations ?? 300) >>> 0, true);
  dv.setUint32(8, posLen >>> 0, true);
  dv.setUint32(12, triLen >>> 0, true);
  dv.setUint32(16, featureEdges.length >>> 0, true);
  dv.setUint32(20, hardLoopEdges.length >>> 0, true);
  dv.setUint32(24, inputFaceLen >>> 0, true);
  dv.setUint32(28, pinCount >>> 0, true);
  dv.setFloat64(32, options.sharpDegrees ?? DEFAULT_SHARP_DEGREES, true);
  dv.setFloat64(40, options.curvatureAlignment ?? 0, true);
  dv.setFloat64(48, zp?.zoneWidth ?? 2, true);
  dv.setFloat64(56, zp?.maxPinJumpDegrees ?? 40, true);
  dv.setFloat64(64, options.workBudget ?? DEFAULT_WORK_BUDGET, true);
  dv.setBigUint64(72, 0n, true);

  let off = 80;
  off = writeF64Array(dv, off, mesh.positions);
  for (let i = 0; i < pinCount; i++) {
    const dir = (pinTriangles[i] as readonly [number, RustVec3])[1];
    dv.setFloat64(off, dir[0], true);
    dv.setFloat64(off + 8, dir[1], true);
    dv.setFloat64(off + 16, dir[2], true);
    off += 24;
  }
  off = writeU32Array(dv, off, mesh.triangles);
  off = writeEdgePairs(dv, off, featureEdges);
  off = writeEdgePairs(dv, off, hardLoopEdges);
  if (inputFaceOf !== undefined) {
    off = writeU32Array(dv, off, inputFaceOf);
  }
  for (let i = 0; i < pinCount; i++) {
    const tri = (pinTriangles[i] as readonly [number, RustVec3])[0];
    dv.setUint32(off, tri >>> 0, true);
    off += 4;
  }
  return packet;
}

function decodeQuadCrossFieldOutput(raw: Uint8Array): RustCrossFieldResult {
  const outDv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  const jsonLen = outDv.getUint32(0, true);
  const meta = JSON.parse(
    textDecoder.decode(raw.subarray(4, 4 + jsonLen)),
    reviveNumber,
  ) as CrossFieldMetaJson;

  let binOff = align8(4 + jsonLen);
  const posCount = meta.vertexCount * 3;
  const faceVecCount = meta.faceCount * 3;

  const positions = new Float64Array(raw.buffer, raw.byteOffset + binOff, posCount).slice();
  binOff += posCount * 8;
  const normal = new Float64Array(raw.buffer, raw.byteOffset + binOff, faceVecCount).slice();
  binOff += faceVecCount * 8;
  const direction = new Float64Array(raw.buffer, raw.byteOffset + binOff, faceVecCount).slice();
  binOff += faceVecCount * 8;
  const triangles = new Uint32Array(raw.buffer, raw.byteOffset + binOff, faceVecCount).slice();
  binOff += faceVecCount * 4;
  const splitMap = new Uint32Array(raw.buffer, raw.byteOffset + binOff, meta.faceCount).slice();
  binOff += meta.faceCount * 4;
  const fixed = raw.slice(binOff, binOff + meta.faceCount);
  binOff += meta.faceCount;

  let zonePin: RustZonePinReport | undefined;
  if (meta.zonePin !== null) {
    const zone = raw.slice(binOff, binOff + meta.faceCount);
    binOff += meta.faceCount;
    const added = raw.slice(binOff, binOff + meta.faceCount);
    zonePin = {
      zone,
      added,
      zoneDistance: meta.zonePin.zoneDistance,
      zoneTriangles: meta.zonePin.zoneTriangles,
      maxPinJumpDegrees: meta.zonePin.maxPinJumpDegrees,
      singularitiesInZone: meta.zonePin.singularitiesInZone,
    };
  }

  return {
    field: {
      site: meta.site,
      mesh: { positions, triangles },
      normal,
      direction,
      fixed,
      singularities: meta.singularities,
    },
    report: {
      ...meta.report,
      splitMap,
      ...(zonePin === undefined ? {} : { zonePin }),
    },
  };
}

/** Compute a feature-aligned 4-RoSy cross field in Rust/WASM. */
export function rustQuadCrossField(
  mesh: RustTriMeshInput,
  options: RustQuadCrossFieldOptions = {},
): KernelResult<RustQuadDomainOutcome<RustCrossFieldResult>> {
  const loaded = requireBundledWasm();
  if (!loaded.ok) return loaded;
  const wasm = loaded.value;
  const packet = encodeQuadCrossFieldPacket(mesh, options);
  const ptr = stagePacket(wasm, packet);
  const status = wasm.mk_quad_cross_field(ptr, packet.byteLength);
  if (status < 0) return err(readKernelError(wasm));
  if (status === 1) return ok({ ok: false, error: readLastBlobError(wasm) });
  return ok({ ok: true, value: decodeQuadCrossFieldOutput(readLastBlobBytes(wasm)) });
}

// ---- 2. Min-Cost Flow -------------------------------------------------------

export interface RustFlowProblem {
  readonly nodeCount: number;
  readonly from: ArrayLike<number>;
  readonly to: ArrayLike<number>;
  readonly capacity: ArrayLike<number>;
  readonly cost: ArrayLike<number>;
  readonly supply: ArrayLike<number>;
}

export interface RustFlowOptions {
  readonly maxPhases?: number;
}

export interface RustFlowSolution {
  readonly feasible: boolean;
  readonly flow: Int32Array;
  readonly cost: number;
  readonly shipped: number;
  readonly required: number;
  readonly dijkstraRounds: number;
}

interface MinCostFlowMetaJson {
  readonly feasible: boolean;
  readonly cost: number;
  readonly shipped: number;
  readonly required: number;
  readonly dijkstraRounds: number;
}

/** Solve integer min-cost flow in Rust/WASM via primal-dual successive shortest paths. */
export function rustQuadMinCostFlow(
  problem: RustFlowProblem,
  options: RustFlowOptions = {},
): KernelResult<RustQuadDomainOutcome<RustFlowSolution>> {
  const n = problem.nodeCount;
  if (!Number.isInteger(n) || n < 0 || n > FLOW_VALUE_LIMIT) {
    return ok({
      ok: false,
      error: {
        code: 'model-invalid-argument',
        expected: 'a well-formed flow problem',
        detail: { reason: 'flow-node-count', n },
        hint: null,
      },
    });
  }

  const loaded = requireBundledWasm();
  if (!loaded.ok) return loaded;
  const wasm = loaded.value;

  const fromLen = problem.from.length;
  const toLen = problem.to.length;
  const capLen = problem.capacity.length;
  const costLen = problem.cost.length;
  const supplyLen = problem.supply.length;

  const hasMaxPhases = options.maxPhases !== undefined;
  const maxPhases = hasMaxPhases
    ? Math.max(0, Math.min(0xffff_ffff, Math.floor(options.maxPhases ?? 0)))
    : 0;

  const totalBytes = 32 + (fromLen + toLen + capLen + costLen + supplyLen) * 4;
  const packet = new Uint8Array(totalBytes);
  const dv = new DataView(packet.buffer);
  dv.setUint32(0, n >>> 0, true);
  dv.setUint32(4, fromLen >>> 0, true);
  dv.setUint32(8, toLen >>> 0, true);
  dv.setUint32(12, capLen >>> 0, true);
  dv.setUint32(16, costLen >>> 0, true);
  dv.setUint32(20, supplyLen >>> 0, true);
  dv.setUint32(24, maxPhases >>> 0, true);
  dv.setUint32(28, hasMaxPhases ? MCF_FLAG_HAS_MAX_PHASES : 0, true);

  let off = 32;
  for (let i = 0; i < fromLen; i++) {
    dv.setInt32(off, encodeFlowInt(problem.from[i] ?? Number.NaN, -1), true);
    off += 4;
  }
  for (let i = 0; i < toLen; i++) {
    dv.setInt32(off, encodeFlowInt(problem.to[i] ?? Number.NaN, -1), true);
    off += 4;
  }
  for (let i = 0; i < capLen; i++) {
    dv.setInt32(off, encodeFlowInt(problem.capacity[i] ?? Number.NaN, -1), true);
    off += 4;
  }
  for (let i = 0; i < costLen; i++) {
    dv.setInt32(off, encodeFlowInt(problem.cost[i] ?? Number.NaN, -1), true);
    off += 4;
  }
  for (let i = 0; i < supplyLen; i++) {
    dv.setInt32(off, encodeFlowInt(problem.supply[i] ?? Number.NaN, -2_147_483_648), true);
    off += 4;
  }

  const ptr = stagePacket(wasm, packet);
  const status = wasm.mk_quad_min_cost_flow(ptr, packet.byteLength);
  if (status < 0) return err(readKernelError(wasm));
  if (status === 1) return ok({ ok: false, error: readLastBlobError(wasm) });

  const raw = readLastBlobBytes(wasm);
  const outDv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  const jsonLen = outDv.getUint32(0, true);
  const meta = JSON.parse(textDecoder.decode(raw.subarray(4, 4 + jsonLen))) as MinCostFlowMetaJson;
  const binOff = align4(4 + jsonLen);
  const flow = new Int32Array(
    raw.buffer,
    raw.byteOffset + binOff,
    (raw.byteLength - binOff) >> 2,
  ).slice();

  return ok({
    ok: true,
    value: {
      ...meta,
      flow,
    },
  });
}

// ---- 3. QuadriFlow Integer Flow ---------------------------------------------

export interface RustPositionFieldInput {
  readonly orientation: {
    readonly site?: 'face' | 'vertex';
    readonly mesh: RustTriMeshInput;
    readonly normal: Float64Array | ArrayLike<number>;
    readonly direction: Float64Array | ArrayLike<number>;
  };
  readonly scale: number;
  readonly origin: Float64Array | ArrayLike<number>;
  readonly vertexSource: Uint32Array | ArrayLike<number>;
}

export interface RustIntegerFlowOptions {
  readonly flowDisabled?: boolean;
  readonly maxCapacity?: number;
  readonly maxPhases?: number;
}

export interface RustIntegerEdgeOffset {
  readonly vertices: readonly [number, number];
  readonly offset: readonly [number, number];
}

export interface RustIntegerFlowReport {
  readonly faces: number;
  readonly edges: number;
  readonly boundaryEdges: number;
  readonly initialSingularities: number;
  readonly finalSingularities: number;
  readonly initialChargeL1: number;
  readonly finalChargeL1: number;
  readonly changedEdges: number;
  readonly changeL1: number;
  readonly capacity: number;
  readonly flowDisabled: boolean;
}

export interface RustIntegerFlowResult {
  readonly offsets: readonly RustIntegerEdgeOffset[];
  readonly report: RustIntegerFlowReport;
}

interface IntegerFlowMetaJson {
  readonly edgeCount: number;
  readonly report: RustIntegerFlowReport;
}

/** Solve QuadriFlow minimum-L1 integer edge offset consistency in Rust/WASM. */
export function rustQuadIntegerFlow(
  field: RustPositionFieldInput,
  options: RustIntegerFlowOptions = {},
): KernelResult<RustQuadDomainOutcome<RustIntegerFlowResult>> {
  const loaded = requireBundledWasm();
  if (!loaded.ok) return loaded;
  const wasm = loaded.value;

  const ori = field.orientation;
  let flags = 0;
  if (options.flowDisabled) flags |= IF_FLAG_FLOW_DISABLED;
  if (options.maxCapacity !== undefined) flags |= IF_FLAG_HAS_MAX_CAPACITY;
  if (options.maxPhases !== undefined) flags |= IF_FLAG_HAS_MAX_PHASES;
  if ((ori.site ?? 'vertex') === 'vertex') flags |= IF_FLAG_SITE_IS_VERTEX;

  let maxCapacity = 0;
  if (options.maxCapacity !== undefined) {
    maxCapacity = encodeFlowInt(options.maxCapacity, -1);
  }
  const maxPhases =
    options.maxPhases !== undefined
      ? Math.max(0, Math.min(0xffff_ffff, Math.floor(options.maxPhases)))
      : 0;

  const posLen = ori.mesh.positions.length;
  const triLen = ori.mesh.triangles.length;
  const normalLen = ori.normal.length;
  const directionLen = ori.direction.length;
  const originLen = field.origin.length;
  const vertexSourceLen = field.vertexSource.length;

  const totalBytes =
    48 + (posLen + normalLen + directionLen + originLen) * 8 + (triLen + vertexSourceLen) * 4;

  const packet = new Uint8Array(totalBytes);
  const dv = new DataView(packet.buffer);
  dv.setUint32(0, flags >>> 0, true);
  dv.setInt32(4, maxCapacity, true);
  dv.setUint32(8, maxPhases >>> 0, true);
  dv.setUint32(12, posLen >>> 0, true);
  dv.setUint32(16, triLen >>> 0, true);
  dv.setUint32(20, normalLen >>> 0, true);
  dv.setUint32(24, directionLen >>> 0, true);
  dv.setUint32(28, originLen >>> 0, true);
  dv.setUint32(32, vertexSourceLen >>> 0, true);
  dv.setUint32(36, 0, true);
  dv.setFloat64(40, field.scale, true);

  let off = 48;
  off = writeF64Array(dv, off, ori.mesh.positions);
  off = writeF64Array(dv, off, ori.normal);
  off = writeF64Array(dv, off, ori.direction);
  off = writeF64Array(dv, off, field.origin);
  off = writeU32Array(dv, off, ori.mesh.triangles);
  writeU32Array(dv, off, field.vertexSource);

  const ptr = stagePacket(wasm, packet);
  const status = wasm.mk_quad_integer_flow(ptr, packet.byteLength);
  if (status < 0) return err(readKernelError(wasm));
  if (status === 1) return ok({ ok: false, error: readLastBlobError(wasm) });

  const raw = readLastBlobBytes(wasm);
  const outDv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  const jsonLen = outDv.getUint32(0, true);
  const meta = JSON.parse(textDecoder.decode(raw.subarray(4, 4 + jsonLen))) as IntegerFlowMetaJson;
  const binOff = align4(4 + jsonLen);
  const rawOffsets = new Int32Array(raw.buffer, raw.byteOffset + binOff, meta.edgeCount * 4);
  const offsets: RustIntegerEdgeOffset[] = new Array(meta.edgeCount);
  for (let i = 0; i < meta.edgeCount; i++) {
    const b = i * 4;
    offsets[i] = {
      vertices: [rawOffsets[b] ?? 0, rawOffsets[b + 1] ?? 0],
      offset: [rawOffsets[b + 2] ?? 0, rawOffsets[b + 3] ?? 0],
    };
  }

  return ok({
    ok: true,
    value: {
      offsets,
      report: meta.report,
    },
  });
}

// ---- 4. Quad Quality --------------------------------------------------------

export interface RustQuadQuality {
  readonly quadRatio: number;
  readonly scaledJacobian: { readonly min: number; readonly mean: number };
  readonly interiorNon4Valence: number;
  readonly boundaryEdges: number;
  readonly nonQuadFaces: number;
}

/** Compute quad mesh quality metrics directly on a live Rust EditMesh handle. */
export function rustQuadQualityOf(
  mesh: RustEditMesh,
  faceIds?: ArrayLike<number> | Iterable<number>,
): KernelResult<RustQuadQuality> {
  if (mesh.isDisposed) return disposedMeshError();
  const wasm = mesh.wasm;

  let facesPtr = 0;
  let faceCount = 0;
  const hasFaces = faceIds === undefined ? 0 : 1;
  if (faceIds !== undefined) {
    const list = toArray(faceIds);
    faceCount = list.length;
    if (faceCount > 0) {
      facesPtr = align8(wasm.mk_scratch_ensure(faceCount * 4 + 8));
      const view = new Int32Array(wasm.memory.buffer, facesPtr, faceCount);
      for (let i = 0; i < faceCount; i++) view[i] = (list[i] ?? 0) | 0;
    }
  }

  const status = wasm.mk_quad_quality_of(mesh.rawHandle, facesPtr, faceCount, hasFaces);
  if (status < 0) return err(readKernelError(wasm));
  const text = textDecoder.decode(readLastBlobBytes(wasm));
  return ok(JSON.parse(text, reviveNumber) as RustQuadQuality);
}

// ---- 5. Certified Feature Deviation -----------------------------------------

export interface RustFeatureConstraint {
  readonly id: string;
  readonly polyline: readonly RustVec3[];
  readonly tolerance: number;
}

export interface RustConstraintGroup {
  readonly id: string;
  readonly segments: readonly (readonly [RustVec3, RustVec3])[];
  readonly tolerance: number;
}

export interface RustFeatureDeviationOptions {
  readonly depthLimit?: number;
  readonly faceIds?: ArrayLike<number> | Iterable<number>;
}

export interface RustFeatureDeviation {
  readonly max: number;
  readonly byConstraint: Readonly<Record<string, number>>;
  readonly unresolved: readonly string[];
}

interface FeatureDeviationMetaJson {
  readonly constraintIds: readonly string[];
  readonly constraintUnresolved: readonly boolean[];
  readonly unresolved: readonly string[];
}

interface EncodedConstraintItem {
  readonly idBytes: Uint8Array;
  readonly tolerance: number;
  readonly polyline: readonly RustVec3[];
}

function encodeConstraintItems(constraints: readonly RustFeatureConstraint[]): {
  readonly items: readonly EncodedConstraintItem[];
  readonly byteLength: number;
} {
  const items: EncodedConstraintItem[] = new Array(constraints.length);
  let byteLength = 0;
  for (let i = 0; i < constraints.length; i++) {
    const c = constraints[i] as RustFeatureConstraint;
    const idBytes = textEncoder.encode(c.id);
    items[i] = { idBytes, tolerance: c.tolerance, polyline: c.polyline };
    byteLength += 4 + idBytes.byteLength + 8 + 4 + c.polyline.length * 24;
  }
  return { items, byteLength };
}

function writeConstraintItems(
  packet: Uint8Array,
  dv: DataView,
  off: number,
  items: readonly EncodedConstraintItem[],
): number {
  for (let i = 0; i < items.length; i++) {
    const item = items[i] as EncodedConstraintItem;
    dv.setUint32(off, item.idBytes.byteLength >>> 0, true);
    off += 4;
    packet.set(item.idBytes, off);
    off += item.idBytes.byteLength;
    dv.setFloat64(off, item.tolerance, true);
    off += 8;
    dv.setUint32(off, item.polyline.length >>> 0, true);
    off += 4;
    for (let j = 0; j < item.polyline.length; j++) {
      const pt = item.polyline[j] as RustVec3;
      dv.setFloat64(off, pt[0], true);
      dv.setFloat64(off + 8, pt[1], true);
      dv.setFloat64(off + 16, pt[2], true);
      off += 24;
    }
  }
  return off;
}

function decodeFeatureDeviationBlob(raw: Uint8Array): RustFeatureDeviation {
  const dv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  const jsonLen = dv.getUint32(0, true);
  // Do NOT use reviveNumber here so constraint IDs like "NaN" or "Infinity" stay strings.
  const meta = JSON.parse(
    textDecoder.decode(raw.subarray(4, 4 + jsonLen)),
  ) as FeatureDeviationMetaJson;
  const binOff = align8(4 + jsonLen);
  const distances = new Float64Array(
    raw.buffer,
    raw.byteOffset + binOff,
    1 + meta.constraintIds.length,
  );
  return {
    max: distances[0] ?? 0,
    byConstraint: buildPrototypeSafeMap(meta.constraintIds, distances, 1),
    unresolved: meta.unresolved,
  };
}

/** Certified feature deviation of polyline `FeatureConstraint[]` against a live Rust EditMesh. */
export function rustQuadFeatureDeviation(
  mesh: RustEditMesh,
  constraints: readonly RustFeatureConstraint[],
  options: RustFeatureDeviationOptions = {},
): KernelResult<RustFeatureDeviation> {
  if (mesh.isDisposed) return disposedMeshError();
  const wasm = mesh.wasm;

  const hasFaces = options.faceIds !== undefined;
  const faces = hasFaces ? toArray(options.faceIds as ArrayLike<number> | Iterable<number>) : [];
  const encoded = encodeConstraintItems(constraints);

  const totalBytes = 16 + faces.length * 4 + encoded.byteLength;
  const packet = new Uint8Array(totalBytes);
  const dv = new DataView(packet.buffer);
  dv.setUint32(0, (options.depthLimit ?? DEFAULT_SUBDIVISION_DEPTH) >>> 0, true);
  dv.setUint32(4, hasFaces ? FD_FLAG_HAS_FACES : 0, true);
  dv.setUint32(8, faces.length >>> 0, true);
  dv.setUint32(12, constraints.length >>> 0, true);

  let off = 16;
  off = writeI32Array(dv, off, faces);
  writeConstraintItems(packet, dv, off, encoded.items);

  const ptr = stagePacket(wasm, packet);
  const status = wasm.mk_quad_feature_deviation(mesh.rawHandle, ptr, packet.byteLength);
  if (status < 0) return err(readKernelError(wasm));
  return ok(decodeFeatureDeviationBlob(readLastBlobBytes(wasm)));
}

/** Certified feature deviation of pre-expanded segment groups against a live Rust EditMesh. */
export function rustQuadFeatureDeviationGroups(
  mesh: RustEditMesh,
  groups: readonly RustConstraintGroup[],
  options: RustFeatureDeviationOptions = {},
): KernelResult<RustFeatureDeviation> {
  if (mesh.isDisposed) return disposedMeshError();
  const wasm = mesh.wasm;

  const hasFaces = options.faceIds !== undefined;
  const faces = hasFaces ? toArray(options.faceIds as ArrayLike<number> | Iterable<number>) : [];
  const encodedIds: Uint8Array[] = new Array(groups.length);
  let groupsBytes = 0;
  for (let i = 0; i < groups.length; i++) {
    const g = groups[i] as RustConstraintGroup;
    const idBytes = textEncoder.encode(g.id);
    encodedIds[i] = idBytes;
    groupsBytes += 4 + idBytes.byteLength + 8 + 4 + g.segments.length * 48;
  }

  const totalBytes = 16 + faces.length * 4 + groupsBytes;
  const packet = new Uint8Array(totalBytes);
  const dv = new DataView(packet.buffer);
  const flags = (hasFaces ? FD_FLAG_HAS_FACES : 0) | FD_FLAG_SEGMENTS_MODE;
  dv.setUint32(0, (options.depthLimit ?? DEFAULT_SUBDIVISION_DEPTH) >>> 0, true);
  dv.setUint32(4, flags >>> 0, true);
  dv.setUint32(8, faces.length >>> 0, true);
  dv.setUint32(12, groups.length >>> 0, true);

  let off = 16;
  off = writeI32Array(dv, off, faces);
  for (let i = 0; i < groups.length; i++) {
    const g = groups[i] as RustConstraintGroup;
    const idBytes = encodedIds[i] as Uint8Array;
    dv.setUint32(off, idBytes.byteLength >>> 0, true);
    off += 4;
    packet.set(idBytes, off);
    off += idBytes.byteLength;
    dv.setFloat64(off, g.tolerance, true);
    off += 8;
    dv.setUint32(off, g.segments.length >>> 0, true);
    off += 4;
    for (let j = 0; j < g.segments.length; j++) {
      const seg = g.segments[j] as readonly [RustVec3, RustVec3];
      const a = seg[0];
      const b = seg[1];
      dv.setFloat64(off, a[0], true);
      dv.setFloat64(off + 8, a[1], true);
      dv.setFloat64(off + 16, a[2], true);
      dv.setFloat64(off + 24, b[0], true);
      dv.setFloat64(off + 32, b[1], true);
      dv.setFloat64(off + 40, b[2], true);
      off += 48;
    }
  }

  const ptr = stagePacket(wasm, packet);
  const status = wasm.mk_quad_feature_deviation(mesh.rawHandle, ptr, packet.byteLength);
  if (status < 0) return err(readKernelError(wasm));
  return ok(decodeFeatureDeviationBlob(readLastBlobBytes(wasm)));
}

// ---- 6. Quad Remesh ---------------------------------------------------------

export interface RustQuadRemeshOptions {
  readonly constraints?: readonly RustFeatureConstraint[];
  readonly sharpDegrees?: number;
  readonly maxAngle?: number;
  readonly maxPlanarity?: number;
}

export interface RustQuadFaceProvenance {
  readonly face: number;
  readonly sources: readonly number[];
  readonly kind: 'quad' | 'residual' | 'passthrough';
}

export interface RustQuadRemeshReport {
  readonly quality: RustQuadQuality;
  readonly featureDeviation: {
    readonly max: number;
    readonly byConstraint: Readonly<Record<string, number>>;
  };
  readonly unresolvedFeatures: readonly string[];
  readonly residualTriangles: number;
  readonly scope: 'selected-faces';
  readonly measuredFaces: number;
}

export interface RustQuadRemeshResult {
  readonly mesh: RustEditMesh;
  readonly provenance: readonly RustQuadFaceProvenance[];
  readonly report: RustQuadRemeshReport;
}

interface QuadRemeshMetaJson {
  readonly provenance: readonly RustQuadFaceProvenance[];
  readonly report: {
    readonly quality: {
      readonly interiorNon4Valence: number;
      readonly boundaryEdges: number;
      readonly nonQuadFaces: number;
    };
    readonly constraintIds: readonly string[];
    readonly constraintUnresolved: readonly boolean[];
    readonly unresolvedFeatures: readonly string[];
    readonly residualTriangles: number;
    readonly scope: 'selected-faces';
    readonly measuredFaces: number;
  };
}

/** Run quad-dominant triangle pairing remeshing directly on a live Rust EditMesh handle. */
export function rustQuadRemesh(
  mesh: RustEditMesh,
  faces: ArrayLike<number> | Iterable<number>,
  options: RustQuadRemeshOptions = {},
): KernelResult<RustQuadDomainOutcome<RustQuadRemeshResult>> {
  if (mesh.isDisposed) return disposedMeshError();
  const wasm = mesh.wasm;

  const faceList = toArray(faces);
  const constraints = options.constraints ?? [];
  const encoded = encodeConstraintItems(constraints);

  const totalBytes = 32 + faceList.length * 4 + encoded.byteLength;
  const packet = new Uint8Array(totalBytes);
  const dv = new DataView(packet.buffer);
  dv.setUint32(0, faceList.length >>> 0, true);
  dv.setUint32(4, constraints.length >>> 0, true);
  dv.setFloat64(8, options.sharpDegrees ?? DEFAULT_SHARP_DEGREES, true);
  dv.setFloat64(16, options.maxAngle ?? DEFAULT_MAX_ANGLE, true);
  dv.setFloat64(24, options.maxPlanarity ?? DEFAULT_MAX_PLANARITY, true);

  let off = 32;
  off = writeI32Array(dv, off, faceList);
  writeConstraintItems(packet, dv, off, encoded.items);

  const ptr = stagePacket(wasm, packet);
  const status = wasm.mk_quad_remesh(mesh.rawHandle, ptr, packet.byteLength);
  if (status < 0) return err(readKernelError(wasm));
  if (status === 1) return ok({ ok: false, error: readLastBlobError(wasm) });

  const raw = readLastBlobBytes(wasm);
  const outDv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  const jsonLen = outDv.getUint32(0, true);
  // Do NOT use reviveNumber here so constraint IDs like "NaN" or "Infinity" stay strings.
  const meta = JSON.parse(textDecoder.decode(raw.subarray(4, 4 + jsonLen))) as QuadRemeshMetaJson;

  const binOff = align8(4 + jsonLen);
  const newHandle = outDv.getBigUint64(binOff, true);
  const floats = new Float64Array(
    raw.buffer,
    raw.byteOffset + binOff + 8,
    4 + meta.report.constraintIds.length,
  );
  const outMesh = new RustEditMesh(wasm, newHandle);

  return ok({
    ok: true,
    value: {
      mesh: outMesh,
      provenance: meta.provenance,
      report: {
        quality: {
          quadRatio: floats[0] ?? 0,
          scaledJacobian: {
            min: floats[1] ?? 0,
            mean: floats[2] ?? 0,
          },
          interiorNon4Valence: meta.report.quality.interiorNon4Valence,
          boundaryEdges: meta.report.quality.boundaryEdges,
          nonQuadFaces: meta.report.quality.nonQuadFaces,
        },
        featureDeviation: {
          max: floats[3] ?? 0,
          byConstraint: buildPrototypeSafeMap(meta.report.constraintIds, floats, 4),
        },
        unresolvedFeatures: meta.report.unresolvedFeatures,
        residualTriangles: meta.report.residualTriangles,
        scope: meta.report.scope,
        measuredFaces: meta.report.measuredFaces,
      },
    },
  });
}

// ---- 7. 2-RoSy Tangent Line Field -------------------------------------------

export interface RustLineFieldOptions {
  readonly principal?: boolean;
  readonly constraints?: readonly (readonly [number, number])[];
  readonly triData?: Float64Array | ArrayLike<number>;
  readonly triDataMask?: Uint8Array | ArrayLike<number>;
  readonly iterations?: number;
  readonly dataWeight?: number;
}

export interface RustLineFieldResult {
  readonly field: Float64Array;
  readonly normals: Float64Array;
  readonly constrained: number;
  readonly roughness: number;
}

interface LineFieldMetaJson {
  readonly vertexCount: number;
  readonly constrained: number;
  readonly roughness: number;
}

function validateLineFieldTriData(
  triCount: number,
  options: RustLineFieldOptions,
): KernelError | null {
  if (options.triData === undefined) return null;
  if (options.triData.length !== triCount * 3) {
    return new KernelError(
      'kernel-invalid-value',
      'triData',
      `expected ${triCount * 3} floats, got ${options.triData.length}`,
    );
  }
  if (options.triDataMask !== undefined && options.triDataMask.length !== triCount) {
    return new KernelError(
      'kernel-invalid-value',
      'triDataMask',
      `expected ${triCount} mask bytes, got ${options.triDataMask.length}`,
    );
  }
  return null;
}

function encodeLineFieldPacket(
  positions: Float64Array | ArrayLike<number>,
  triangles: Int32Array | ArrayLike<number>,
  options: RustLineFieldOptions,
): Uint8Array {
  const posLen = positions.length;
  const triLen = triangles.length;
  const triCount = Math.floor(triLen / 3);
  const constraints = options.constraints ?? [];
  const hasTriData = options.triData !== undefined;

  let flags = 0;
  if (options.principal) flags |= LF_FLAG_PRINCIPAL;
  if (hasTriData) flags |= LF_FLAG_HAS_TRI_DATA;

  const totalBytes =
    32 +
    posLen * 8 +
    (hasTriData ? triLen * 8 : 0) +
    triLen * 4 +
    constraints.length * 8 +
    (hasTriData ? triCount : 0);

  const packet = new Uint8Array(totalBytes);
  const dv = new DataView(packet.buffer);
  dv.setUint32(0, flags >>> 0, true);
  dv.setUint32(4, (options.iterations ?? 30) >>> 0, true);
  dv.setFloat64(8, options.dataWeight ?? 4, true);
  dv.setUint32(16, posLen >>> 0, true);
  dv.setUint32(20, triLen >>> 0, true);
  dv.setUint32(24, constraints.length >>> 0, true);
  dv.setUint32(28, 0, true);

  let off = 32;
  off = writeF64Array(dv, off, positions);
  if (options.triData !== undefined) {
    off = writeF64Array(dv, off, options.triData);
  }
  off = writeI32Array(dv, off, triangles);
  off = writeEdgePairs(dv, off, constraints);
  if (hasTriData) {
    const mask = options.triDataMask;
    if (mask !== undefined) {
      for (let i = 0; i < triCount; i++) {
        packet[off + i] = (mask[i] ?? 0) !== 0 ? 1 : 0;
      }
    } else {
      packet.fill(1, off, off + triCount);
    }
  }
  return packet;
}

/** Build a smooth 2-RoSy tangent line field (`solve::line_field`) in Rust/WASM. */
export function rustLineField(
  positions: Float64Array | ArrayLike<number>,
  triangles: Int32Array | ArrayLike<number>,
  options: RustLineFieldOptions = {},
): KernelResult<RustLineFieldResult> {
  const loaded = requireBundledWasm();
  if (!loaded.ok) return loaded;
  const wasm = loaded.value;

  const validationError = validateLineFieldTriData(Math.floor(triangles.length / 3), options);
  if (validationError !== null) return err(validationError);

  const packet = encodeLineFieldPacket(positions, triangles, options);
  const ptr = stagePacket(wasm, packet);
  const status = wasm.mk_line_field(ptr, packet.byteLength);
  if (status < 0) return err(readKernelError(wasm));

  const raw = readLastBlobBytes(wasm);
  const outDv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  const jsonLen = outDv.getUint32(0, true);
  const meta = JSON.parse(
    textDecoder.decode(raw.subarray(4, 4 + jsonLen)),
    reviveNumber,
  ) as LineFieldMetaJson;

  const binOff = align8(4 + jsonLen);
  const vecLen = meta.vertexCount * 3;
  const field = new Float64Array(raw.buffer, raw.byteOffset + binOff, vecLen).slice();
  const normals = new Float64Array(
    raw.buffer,
    raw.byteOffset + binOff + vecLen * 8,
    vecLen,
  ).slice();

  return ok({
    field,
    normals,
    constrained: meta.constrained,
    roughness: meta.roughness,
  });
}
