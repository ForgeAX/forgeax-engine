import { err, ok, type Result } from '@forgeax/engine-types';
import {
  type KernelResult,
  type RustFullOpError,
  type RustFxemRemeshDirection,
  type RustFxemRemeshFlow,
  type RustFxemRemeshParams,
  rustMeshEncodeFxem,
  rustMeshRemeshJob,
  rustMeshVoxelJob,
} from '@forgeax/modeling-kernel';
import { fullOpErrorToModelingError } from './bevel';
import {
  type BooleanContext,
  type BooleanOptions,
  booleanFullOnRustStore,
  booleanOp,
} from './boolean';
import { TS_BACKEND_IDENTITY } from './compute/boolean-ts';
import {
  type BooleanOperation,
  type ComputeJobKind,
  type ComputeJobReport,
  type ComputeOptions,
  type ComputePolicy,
  type ConstraintLevel,
  computeCacheKey,
  DEFAULT_WORK_BUDGET,
  type QuadricKind,
  type RemeshConstraints,
  type RemeshDirection,
  type RemeshJobParams,
  type VoxelSign,
  WorkMeter,
} from './compute/job';
import type { Flow, FlowGuide } from './compute/line-field';
import { decodeSdf } from './compute/voxel-ts';
import {
  degenerateGeometry,
  invalidArgument,
  ModelingError,
  modelingError,
  modelingFailure,
} from './errors';
import { checkSnapshotOperand } from './fxem';
import { cross, dot, length, newell, sub, type Tuple3 } from './geom';
import { type EditMesh, NONE } from './mesh';
import type { EditMeshSoaViews } from './mesh-store';
import {
  adoptRustMesh,
  decodeFxemToRustStore,
  kernelErrorToModelingError,
  type RustEditMeshStore,
  resolveAuthorSelector,
  syncTsToRust,
} from './mesh-store-rust';
import { decodeOperand, type OpReport, pickDefined, poisonedOperand } from './model-helpers';
import {
  type Attribution,
  type OpDiagnostic,
  type RoleCounts,
  requireFinite,
  requirePositive,
  requireSegments,
} from './ops';
import type { PreserveOptions, RemeshOptions, SimplifyOptions, TilingOptions } from './remesh';
import { type FaceSelector, Selector } from './selectors';
import { perspectiveFrame } from './views';
import {
  jobDiagnostic,
  type ProcessContext,
  runProcessJob,
  SdfGrid,
  type VoxelFillOptions,
  type VoxelizeOptions,
  type VoxelMeshOptions,
  type VoxelOffsetOptions,
  type VoxelSurfaceOperation,
  type VoxelSurfaceOptions,
  type VoxelUnionOptions,
} from './voxel';

const ALIVE = 0x80000000;
const QUADRICS: readonly QuadricKind[] = ['plane', 'volume', 'attribute'];
const SIGNS: readonly VoxelSign[] = ['winding', 'parity'];
const SIMPLIFY_RELATIVE_DEVIATION = 0.02;
const MAX_SMOOTH = 64;
const FILL_MIN_RATIO = 0.75;

// =========================================================================
// 1. Shared Rust-Store Helpers
// =========================================================================

/** True when a compute job can bypass FXEM/TS routing and run directly on live Rust handles. */
export function canRunDirectRustJob(
  context: Pick<ComputeOptions, 'native' | 'signal'> & { readonly policy: ComputePolicy },
  options: { readonly compute?: ComputePolicy },
): boolean {
  if (context.signal?.aborted === true) return false;
  if (context.native !== undefined) return false;
  return (options.compute ?? context.policy) !== 'native';
}

/** Decode an FXEM operand directly into a live `RustEditMeshStore` (zero JS `EditMesh`). */
export function decodeOperandToRustStore(
  bytes: Uint8Array,
): Result<RustEditMeshStore, ModelingError> {
  const poisoned = checkSnapshotOperand(bytes);
  if (!poisoned.ok) return poisoned;
  return decodeFxemToRustStore(bytes);
}

const NATIVE_HINT =
  "install the native modeling toolchain (forgeax toolchain install modeling), or use compute: 'auto' to fall back to the TypeScript baseline";

type ComputeRoute = 'rust' | 'native';

function resolveComputeRoute(
  kind: 'remesh' | 'voxel',
  context: ProcessContext,
  options: { readonly compute?: ComputePolicy },
): Result<ComputeRoute, ModelingError> {
  const policy = options.compute ?? context.policy;
  if (policy === 'ts') return ok('rust');
  if (context.native?.supports(kind) === true) return ok('native');
  if (policy === 'native') {
    return modelingFailure(
      'model-capability-unavailable',
      `a native compute backend for '${kind}' is installed`,
      { kind, policy, backend: 'native' },
      NATIVE_HINT,
    );
  }
  return ok('rust');
}

function hasAnyHoles(store: RustEditMeshStore): boolean {
  const v = store.views();
  return (
    v.vertexHighWater !== store.vertexCount ||
    v.faceHighWater !== store.faceCount ||
    v.halfHighWater >> 1 !== store.edgeCount
  );
}

function compareStoreVertPos(pos: Float64Array, va: number, vb: number): number {
  const oa = va * 3;
  const ob = vb * 3;
  const dx = (pos[oa] ?? 0) - (pos[ob] ?? 0);
  if (dx !== 0) return dx;
  const dy = (pos[oa + 1] ?? 0) - (pos[ob + 1] ?? 0);
  if (dy !== 0) return dy;
  return (pos[oa + 2] ?? 0) - (pos[ob + 2] ?? 0);
}

function compareStoreFaceOrder(
  v: EditMeshSoaViews,
  aFace: number,
  aStart: number,
  bFace: number,
  bStart: number,
): number {
  let ah = aStart;
  let bh = bStart;
  do {
    const order = compareStoreVertPos(v.pos, v.hVert[ah] ?? 0, v.hVert[bh] ?? 0);
    if (order !== 0) return order;
    ah = v.hNext[ah] ?? NONE;
    bh = v.hNext[bh] ?? NONE;
  } while (ah !== aStart && bh !== bStart && ah !== NONE && bh !== NONE);
  return (v.fLen[aFace] ?? 0) - (v.fLen[bFace] ?? 0);
}

function isCanonicalFaceStart(v: EditMeshSoaViews, start: number): boolean {
  const firstV = v.hVert[start] ?? 0;
  let h = v.hNext[start] ?? NONE;
  while (h !== start && h !== NONE) {
    if (compareStoreVertPos(v.pos, v.hVert[h] ?? 0, firstV) < 0) return false;
    h = v.hNext[h] ?? NONE;
  }
  return true;
}

/**
 * True when `store` has no free-list holes and is already in FXEM canonical order:
 * every face starts at its lexicographically smallest vertex position, faces are sorted
 * by their position sequence, and vertex IDs appear in first-use order.
 */
export function isCanonicalStore(store: RustEditMeshStore): boolean {
  if (hasAnyHoles(store)) return false;
  const v = store.views();
  let nextVert = 0;
  for (let f = 0; f < store.faceCount; f++) {
    const start = v.fHalf[f] ?? NONE;
    if (start === NONE || !isCanonicalFaceStart(v, start)) return false;
    if (f > 0 && compareStoreFaceOrder(v, f - 1, v.fHalf[f - 1] ?? NONE, f, start) > 0) {
      return false;
    }
    let h = start;
    do {
      const vid = v.hVert[h] ?? NONE;
      if (vid > nextVert) return false;
      if (vid === nextVert) nextVert++;
      h = v.hNext[h] ?? NONE;
    } while (h !== start && h !== NONE);
  }
  return nextVert === store.vertexCount;
}

function minFaceHalfStart(v: EditMeshSoaViews, start: number): number {
  let best = start;
  let bestV = v.hVert[start] ?? 0;
  let h = v.hNext[start] ?? NONE;
  while (h !== start && h !== NONE) {
    const vid = v.hVert[h] ?? 0;
    if (compareStoreVertPos(v.pos, vid, bestV) < 0) {
      best = h;
      bestV = vid;
    }
    h = v.hNext[h] ?? NONE;
  }
  return best;
}

function canonicalStoreMaps(store: RustEditMeshStore): {
  readonly faceMap: Int32Array;
  readonly vertexMap: Int32Array;
} {
  const v = store.views();
  const ordered: { readonly f: number; readonly start: number }[] = [];
  for (let f = 0; f < v.faceHighWater; f++) {
    if (((v.fGen[f] ?? 0) & ALIVE) === 0) continue;
    const start = v.fHalf[f] ?? NONE;
    if (start !== NONE) ordered.push({ f, start: minFaceHalfStart(v, start) });
  }
  ordered.sort((a, b) => compareStoreFaceOrder(v, a.f, a.start, b.f, b.start) || a.f - b.f);
  const faceMap = new Int32Array(v.faceHighWater).fill(NONE);
  const vertexMap = new Int32Array(v.vertexHighWater).fill(NONE);
  let nextVert = 0;
  for (let idx = 0; idx < ordered.length; idx++) {
    const item = ordered[idx] as { readonly f: number; readonly start: number };
    faceMap[item.f] = idx;
    let h = item.start;
    do {
      const vid = v.hVert[h] ?? NONE;
      if (vid !== NONE && vertexMap[vid] === NONE) vertexMap[vid] = nextVert++;
      h = v.hNext[h] ?? NONE;
    } while (h !== item.start && h !== NONE);
  }
  return { faceMap, vertexMap };
}

function fxemFaceList(
  faceCount: number,
  faceMap: Int32Array,
  faces: readonly number[],
): number[] | 'all' {
  if (faces.length === faceCount) return 'all';
  return faces.map((f) => faceMap[f] as number).sort((a, b) => a - b);
}

export function liveFaceIds(store: RustEditMeshStore): number[] {
  const v = store.views();
  const out: number[] = [];
  for (let f = 0; f < v.faceHighWater; f++) {
    if (((v.fGen[f] ?? 0) & ALIVE) !== 0) out.push(f);
  }
  return out;
}

export function resolveStoreSelector<D extends 'face' | 'edge' | 'vert'>(
  store: RustEditMeshStore,
  selector: Selector<D>,
): Result<number[], ModelingError> {
  const rustRes = store.resolveSelector(selector);
  if (rustRes.ok) return rustRes;
  if (
    rustRes.error.code === 'model-selection-empty' ||
    rustRes.error.code === 'model-selection-cardinality'
  ) {
    return rustRes;
  }
  return resolveAuthorSelector(store, selector);
}

export function storeHasTag(v: EditMeshSoaViews, face: number, tagIndex: number): boolean {
  if (tagIndex < 0) return false;
  const word = tagIndex >>> 5;
  if (word >= v.tagWords) return false;
  return (((v.fTags[face * v.tagWords + word] ?? 0) >>> (tagIndex & 31)) & 1) !== 0;
}

function mixU32(h: number, x: number): number {
  let k = Math.imul(x ^ h, 0x01000193);
  k = Math.imul(k ^ (k >>> 15), 0x85ebca6b);
  return (k ^ (k >>> 13)) >>> 0;
}

function mixF64(state: Uint32Array, value: number, buf: Float64Array, u32: Uint32Array): void {
  buf[0] = value === 0 ? 0 : value;
  const lo = u32[0] ?? 0;
  const hi = u32[1] ?? 0;
  state[0] = mixU32(state[0] ?? 0, lo);
  state[1] = mixU32(state[1] ?? 0, hi);
  state[2] = mixU32(state[2] ?? 0, (lo ^ (hi << 7)) >>> 0);
  state[3] = mixU32(state[3] ?? 0, (hi ^ (lo >>> 5)) >>> 0);
}

function mixStringTable(state: Uint32Array, list: readonly string[]): void {
  state[0] = mixU32(state[0] ?? 0, list.length);
  for (const s of list) {
    state[1] = mixU32(state[1] ?? 0, s.length);
    for (let i = 0; i < s.length; i++) {
      state[2] = mixU32(state[2] ?? 0, s.charCodeAt(i));
    }
  }
}

function mixStoreVertices(
  state: Uint32Array,
  v: EditMeshSoaViews,
  f64: Float64Array,
  u32: Uint32Array,
): void {
  for (let i = 0; i < v.vertexHighWater; i++) {
    if (((v.vGen[i] ?? 0) & ALIVE) === 0) continue;
    mixF64(state, v.pos[i * 3] ?? 0, f64, u32);
    mixF64(state, v.pos[i * 3 + 1] ?? 0, f64, u32);
    mixF64(state, v.pos[i * 3 + 2] ?? 0, f64, u32);
  }
}

function mixFaceLoop(state: Uint32Array, v: EditMeshSoaViews, start: number): void {
  let h = start;
  do {
    state[4] = mixU32(state[4] ?? 0, v.hVert[h] ?? 0);
    h = v.hNext[h] ?? NONE;
  } while (h !== start && h !== NONE);
}

function mixStoreFaces(state: Uint32Array, v: EditMeshSoaViews): void {
  for (let f = 0; f < v.faceHighWater; f++) {
    if (((v.fGen[f] ?? 0) & ALIVE) === 0) continue;
    state[4] = mixU32(state[4] ?? 0, v.fLen[f] ?? 0);
    state[5] = mixU32(state[5] ?? 0, v.fMaterial[f] ?? 0);
    state[6] = mixU32(state[6] ?? 0, v.fLabel[f] ?? 0);
    state[7] = mixU32(state[7] ?? 0, ((v.fRole[f] ?? 0) << 8) ^ (v.fFlags[f] ?? 0));
    const start = v.fHalf[f] ?? NONE;
    if (start !== NONE) mixFaceLoop(state, v, start);
  }
}

function mixStoreEdgesAndUv(
  state: Uint32Array,
  store: RustEditMeshStore,
  v: EditMeshSoaViews,
  f64: Float64Array,
  u32: Uint32Array,
): void {
  const edgeHW = v.halfHighWater >> 1;
  for (let e = 0; e < edgeHW; e++) {
    const fl = v.eFlags[e] ?? 0;
    if (fl !== 0) state[5] = mixU32(state[5] ?? 0, (e << 8) ^ fl);
  }
  const uv0 = store.channelViews('uv0');
  if (uv0 === undefined) return;
  for (let h = 0; h < v.halfHighWater; h++) {
    if ((uv0.set[h] ?? 0) === 0) continue;
    mixF64(state, uv0.values[h * 2] ?? 0, f64, u32);
    mixF64(state, uv0.values[h * 2 + 1] ?? 0, f64, u32);
  }
}

/** Deterministic zero-allocation 32-byte fingerprint of a live `RustEditMeshStore`. */
export function fingerprintRustStore(store: RustEditMeshStore): Uint8Array {
  const v = store.views();
  const state = new Uint32Array([
    0x811c9dc5, 0x9e3779b9, 0x85ebca6b, 0xc2b2ae35, 0x27d4eb2f, 0x165667b1, 0xd3a2646c, 0xfd7046c5,
  ]);
  const f64 = new Float64Array(1);
  const u32 = new Uint32Array(f64.buffer);
  state[0] = mixU32(state[0] ?? 0, store.vertexCount);
  state[1] = mixU32(state[1] ?? 0, store.faceCount);
  state[2] = mixU32(state[2] ?? 0, store.edgeCount);
  mixStoreVertices(state, v, f64, u32);
  mixStoreFaces(state, v);
  mixStoreEdgesAndUv(state, store, v, f64, u32);
  mixStringTable(state, store.labelNames);
  mixStringTable(state, store.roleNames);
  mixStringTable(state, store.materialNames);
  mixStringTable(state, store.tagNames);
  return new Uint8Array(state.buffer.slice(0));
}

export function makeRustJobReport(
  kind: ComputeJobKind,
  inputs: readonly Uint8Array[],
  params: unknown,
  workSpent: number,
  metrics: Readonly<Record<string, number>>,
): ComputeJobReport {
  const cacheKey = computeCacheKey({ kind, inputs, params } as never, TS_BACKEND_IDENTITY);
  return {
    backend: 'ts',
    backendIdentity: TS_BACKEND_IDENTITY,
    quality: 'baseline',
    cacheKey,
    metrics: { ...metrics, work: workSpent },
  };
}

export function effectiveBudget(
  context: { readonly budget?: number },
  options: { readonly budget?: number },
): number {
  return options.budget ?? context.budget ?? DEFAULT_WORK_BUDGET;
}

export function mapRustFullOpError(error: RustFullOpError, budget?: number): ModelingError {
  const mapped = fullOpErrorToModelingError(error);
  if (
    error.code === 'model-work-budget' &&
    budget !== undefined &&
    (error.hint ?? '').length === 0
  ) {
    const meter = new WorkMeter(budget);
    meter.spend(Math.max(1, budget + 1));
    if (meter.failure !== undefined) {
      return modelingError(
        mapped.code,
        mapped.expected,
        { ...meter.failure.detail, ...mapped.detail },
        meter.failure.hint,
      );
    }
  }
  return mapped;
}

export function readRustJob<T>(
  result: KernelResult<
    | { readonly ok: true; readonly value: T }
    | { readonly ok: false; readonly error: RustFullOpError }
  >,
  budget?: number,
): T | ModelingError {
  if (!result.ok) return kernelErrorToModelingError(result.error);
  return result.value.ok ? result.value.value : mapRustFullOpError(result.value.error, budget);
}

// =========================================================================
// 2. Geometry Helpers Directly on Rust SoA Views
// =========================================================================

export function storeFaceHalves(v: EditMeshSoaViews, face: number): number[] {
  const start = v.fHalf[face] ?? NONE;
  if (start === NONE) return [];
  const out: number[] = [];
  let h = start;
  do {
    out.push(h);
    h = v.hNext[h] ?? NONE;
  } while (h !== start && h !== NONE);
  return out;
}

export function storePosition(v: EditMeshSoaViews, vert: number): Tuple3 {
  const o = vert * 3;
  return [v.pos[o] ?? 0, v.pos[o + 1] ?? 0, v.pos[o + 2] ?? 0];
}

function storeFaceArea(v: EditMeshSoaViews, face: number): number {
  const halves = storeFaceHalves(v, face);
  if (halves.length < 3) return 0;
  const pts = halves.map((h) => storePosition(v, v.hVert[h] ?? 0));
  const n = newell(pts);
  return 0.5 * Math.sqrt(dot(n, n));
}

function storeFacesVolume(v: EditMeshSoaViews, faces: readonly number[], apex?: Tuple3): number {
  if (faces.length === 0) return 0;
  const origin: Tuple3 = apex ?? [0, 0, 0];
  let vol = 0;
  for (const f of faces) {
    const halves = storeFaceHalves(v, f);
    if (halves.length < 3) continue;
    const p0 = sub(storePosition(v, v.hVert[halves[0] as number] ?? 0), origin);
    for (let i = 1; i + 1 < halves.length; i++) {
      const p1 = sub(storePosition(v, v.hVert[halves[i] as number] ?? 0), origin);
      const p2 = sub(storePosition(v, v.hVert[halves[i + 1] as number] ?? 0), origin);
      vol += dot(p0, cross(p1, p2)) / 6;
    }
  }
  return vol;
}

function storeIsClosed(v: EditMeshSoaViews): boolean {
  const edgeHW = v.halfHighWater >> 1;
  for (let e = 0; e < edgeHW; e++) {
    const f0 = v.hFace[e * 2] ?? NONE;
    const f1 = v.hFace[e * 2 + 1] ?? NONE;
    if ((f0 === NONE) !== (f1 === NONE)) return false;
  }
  return true;
}

function storeIdentity(store: RustEditMeshStore, v: EditMeshSoaViews, f: number): string {
  const lbl = store.labelNames[v.fLabel[f] ?? 0] ?? '';
  const rol = store.roleNames[v.fRole[f] ?? 0] ?? '';
  return `${lbl}/${rol}`;
}

function traceOpeningLoop(
  v: EditMeshSoaViews,
  byStart: ReadonlyMap<number, readonly number[]>,
  used: Set<number>,
  first: number,
  apex: Tuple3,
): {
  readonly opening: { center: Tuple3; radius: number; edges: number };
  readonly capVolume: number;
} {
  const loop: number[] = [];
  for (let h: number | undefined = first; h !== undefined && !used.has(h); ) {
    used.add(h);
    loop.push(h);
    h = byStart.get(v.hVert[h ^ 1] ?? 0)?.find((next) => !used.has(next));
  }
  const c: Tuple3 = [0, 0, 0];
  for (const h of loop) {
    const p = storePosition(v, v.hVert[h] ?? 0);
    c[0] += p[0] / loop.length;
    c[1] += p[1] / loop.length;
    c[2] += p[2] / loop.length;
  }
  let radius = 0;
  let capVolume = 0;
  for (const h of loop) {
    const a = storePosition(v, v.hVert[h] ?? 0);
    const b = storePosition(v, v.hVert[h ^ 1] ?? 0);
    radius += length(sub(a, c)) / loop.length;
    capVolume += dot(sub(b, apex), cross(sub(a, apex), sub(c, apex))) / 6;
  }
  return { opening: { center: c, radius, edges: loop.length }, capVolume };
}

function storeFaceLoops(
  v: EditMeshSoaViews,
  faces: readonly number[],
): {
  readonly volume: number;
  readonly openings: { center: Tuple3; radius: number; edges: number }[];
} {
  const chosen = new Set(faces);
  const byStart = new Map<number, number[]>();
  for (const f of faces) {
    for (const h of storeFaceHalves(v, f)) {
      if (chosen.has(v.hFace[h ^ 1] ?? NONE)) continue;
      const a = v.hVert[h] ?? 0;
      const list = byStart.get(a);
      if (list === undefined) byStart.set(a, [h]);
      else list.push(h);
    }
  }
  const firstHalf = faces.length === 0 ? NONE : (v.fHalf[faces[0] as number] ?? NONE);
  const apex: Tuple3 = firstHalf === NONE ? [0, 0, 0] : storePosition(v, v.hVert[firstHalf] ?? 0);
  let volume = storeFacesVolume(v, faces, apex);
  const openings: { center: Tuple3; radius: number; edges: number }[] = [];
  const used = new Set<number>();
  for (const list of byStart.values()) {
    for (const first of list) {
      if (used.has(first)) continue;
      const traced = traceOpeningLoop(v, byStart, used, first, apex);
      volume += traced.capVolume;
      openings.push(traced.opening);
    }
  }
  return { volume, openings };
}

// =========================================================================
// 3. Handle-Resident Remesh / Simplify / Tiling
// =========================================================================

function constraintLevel(value: unknown, name: string): Result<ConstraintLevel, ModelingError> {
  if (value === undefined || value === true) return ok('slide');
  if (value === false) return ok('free');
  if (value === 'pin') return ok('pin');
  return err(
    modelingError('model-invalid-argument', `preserve.${name} is true, false or 'pin'`, {
      [name]: value,
    }),
  );
}

function constraintsOf(
  preserve: PreserveOptions | undefined,
): Result<RemeshConstraints, ModelingError> {
  const p = preserve ?? {};
  const boundary = constraintLevel(p.boundaries, 'boundaries');
  if (!boundary.ok) return boundary;
  const sharp = constraintLevel(p.sharp, 'sharp');
  if (!sharp.ok) return sharp;
  const label = constraintLevel(p.labels, 'labels');
  if (!label.ok) return label;
  const seam = constraintLevel(p.uvSeams, 'uvSeams');
  if (!seam.ok) return seam;
  const material = constraintLevel(p.materials, 'materials');
  if (!material.ok) return material;
  return ok({
    boundary: boundary.value,
    sharp: sharp.value,
    label: label.value,
    seam: seam.value,
    material: material.value,
  });
}

const finiteVector = (v: unknown): v is Tuple3 =>
  Array.isArray(v) && v.length === 3 && v.every((x) => typeof x === 'number' && Number.isFinite(x));
const nonZeroVec = (v: Tuple3): boolean => v[0] !== 0 || v[1] !== 0 || v[2] !== 0;

function validFlow(flow: Flow): boolean {
  if (flow === null || typeof flow !== 'object') return false;
  if ('along' in flow) return finiteVector(flow.along) && nonZeroVec(flow.along);
  if ('around' in flow) {
    return (
      finiteVector(flow.around?.axis) &&
      nonZeroVec(flow.around.axis) &&
      finiteVector(flow.around?.center)
    );
  }
  if ('from' in flow) return finiteVector(flow.from);
  if ('curve' in flow) {
    return Array.isArray(flow.curve) && flow.curve.length >= 2 && flow.curve.every(finiteVector);
  }
  return false;
}

function resolveDirectionGuidesOnStore(
  store: RustEditMeshStore,
  rawGuides: readonly FlowGuide[] | 'principal',
): Result<RemeshDirection['guides'], ModelingError> {
  if (rawGuides === 'principal') return ok('principal');
  if (!Array.isArray(rawGuides) || rawGuides.length === 0) {
    return err(
      modelingError(
        'model-invalid-argument',
        "direction.guides is a non-empty list of { faces?, flow } or 'principal'",
        { guides: rawGuides },
      ),
    );
  }
  const resolved: { faces?: number[]; flow: Flow; anisotropy?: number }[] = [];
  for (const [i, g] of rawGuides.entries()) {
    if (!validFlow(g?.flow)) {
      return err(
        modelingError(
          'model-invalid-argument',
          'a flow: { along } | { around: { axis, center } } | { from } | { curve: at least 2 points }, with finite non-zero vectors',
          { guide: i, flow: g?.flow },
        ),
      );
    }
    if (
      g.anisotropy !== undefined &&
      !(typeof g.anisotropy === 'number' && g.anisotropy >= 1 && g.anisotropy <= 6)
    ) {
      return err(
        modelingError('model-invalid-argument', 'a guide anisotropy is within [1, 6]', {
          guide: i,
          anisotropy: g.anisotropy,
        }),
      );
    }
    const own = g.anisotropy === undefined ? {} : { anisotropy: g.anisotropy };
    if (g.faces === undefined) {
      resolved.push({ flow: g.flow, ...own });
      continue;
    }
    const ids = resolveStoreSelector(store, g.faces);
    if (!ids.ok) return ids;
    resolved.push({ faces: ids.value, flow: g.flow, ...own });
  }
  return ok(resolved);
}

function directionOnRustStore(
  store: RustEditMeshStore,
  direction: RemeshOptions['direction'],
): Result<RemeshDirection | undefined, ModelingError> {
  if (direction === undefined) return ok(undefined);
  const anisotropy = direction.anisotropy ?? 1.5;
  if (!(typeof anisotropy === 'number' && anisotropy >= 1 && anisotropy <= 6)) {
    return err(
      modelingError('model-invalid-argument', 'direction.anisotropy is within [1, 6]', {
        anisotropy,
      }),
    );
  }
  const guides = resolveDirectionGuidesOnStore(store, direction.guides);
  if (!guides.ok) return guides;
  let constrain: number[] | undefined;
  if (direction.constrain !== undefined) {
    const edges = resolveStoreSelector(store, direction.constrain);
    if (!edges.ok) return edges;
    const v = store.views();
    constrain = edges.value.flatMap((e) => [v.hVert[e * 2] ?? 0, v.hVert[e * 2 + 1] ?? 0]);
  }
  return ok({
    guides: guides.value,
    anisotropy,
    ...(constrain === undefined ? {} : { constrain }),
  });
}

function directionReport(
  direction: RemeshDirection | undefined,
  metrics: Readonly<Record<string, number>>,
) {
  if (direction === undefined) return {};
  return {
    direction: {
      guides: direction.guides === 'principal' ? 'principal' : direction.guides.length,
      anisotropy: direction.anisotropy,
      constrained: metrics.fieldConstrained ?? 0,
      roughness: metrics.fieldRoughness ?? 0,
    },
  };
}

function volumeWarning(
  metrics: Readonly<Record<string, number>>,
  op: string,
  diagnostics: OpDiagnostic[],
): void {
  const change = metrics.volumeChange;
  if (change !== undefined && Math.abs(change) > 0.02) {
    diagnostics.push({
      severity: 'warn',
      message: `${op} changed the enclosed volume by ${(change * 100).toFixed(1)}%`,
      detail: { volumeBefore: metrics.volumeBefore, volumeAfter: metrics.volumeAfter },
    });
  }
}

function toRustFlow(flow: Flow): RustFxemRemeshFlow {
  if ('along' in flow) return { kind: 'along', dir: flow.along };
  if ('around' in flow) {
    return { kind: 'around', axis: flow.around.axis, center: flow.around.center };
  }
  if ('from' in flow) return { kind: 'from', origin: flow.from };
  return { kind: 'curve', points: flow.curve };
}

function toRustDirection(dir: RemeshDirection): RustFxemRemeshDirection {
  return {
    guides:
      dir.guides === 'principal'
        ? 'principal'
        : dir.guides.map((g) => ({
            ...(g.faces === undefined ? {} : { faces: g.faces }),
            flow: toRustFlow(g.flow),
            ...(g.anisotropy === undefined ? {} : { anisotropy: g.anisotropy }),
          })),
    anisotropy: dir.anisotropy,
    ...(dir.constrain === undefined ? {} : { constrain: dir.constrain }),
  };
}

function remeshCanCanonicalize(
  all: boolean,
  direction: RustFxemRemeshDirection | undefined,
): boolean {
  if (!all) return false;
  if (direction === undefined) return true;
  if ((direction.constrain?.length ?? 0) > 0) return false;
  if (direction.guides === 'principal') return true;
  return direction.guides.every((g) => g.faces === undefined);
}

function countUnmappedRemeshFaces(
  srcViews: EditMeshSoaViews,
  origin: Int32Array,
  outFaceCount: number,
): number {
  if (origin.length !== outFaceCount) return outFaceCount;
  let unmapped = 0;
  for (let i = 0; i < origin.length; i++) {
    const s = origin[i] ?? -1;
    if (s < 0 || s >= srcViews.faceHighWater || ((srcViews.fGen[s] ?? 0) & ALIVE) === 0) {
      unmapped++;
    }
  }
  return unmapped;
}

function checkRemeshLabelsSurvived(
  inputStore: RustEditMeshStore,
  srcViews: EditMeshSoaViews,
  outStore: RustEditMeshStore,
  outFaces: readonly number[],
  effFaces: readonly number[],
  chosen: ReadonlySet<number>,
  origin: Int32Array,
): Result<void, ModelingError> {
  const outViews = outStore.views();
  const before = new Set(effFaces.map((f) => storeIdentity(inputStore, srcViews, f)));
  const after = new Set<string>();
  for (let i = 0; i < outFaces.length; i++) {
    if (chosen.has(origin[i] ?? -1)) {
      after.add(storeIdentity(outStore, outViews, outFaces[i] as number));
    }
  }
  const lost = [...before].filter((name) => !after.has(name));
  if (lost.length === 0) return ok(undefined);
  return err(
    modelingError(
      'model-op-no-effect',
      'every label and role of the processed faces survives',
      { lost },
      'raise targetFaces / lower targetEdgeLength, or pin the label borders',
    ),
  );
}

function prepareRemeshInputStore(
  store: RustEditMeshStore,
  all: boolean,
  direction: RustFxemRemeshParams['direction'],
): Result<{ readonly inputStore: RustEditMeshStore; readonly ownedInput: boolean }, ModelingError> {
  if (isCanonicalStore(store) || !remeshCanCanonicalize(all, direction)) {
    return ok({ inputStore: store, ownedInput: false });
  }
  const encoded = encodeStoreFxem(store);
  if (!encoded.ok) return encoded;
  const canon = decodeFxemToRustStore(encoded.value);
  if (!canon.ok) return canon;
  return ok({ inputStore: canon.value, ownedInput: true });
}

function mapRemeshDirection(
  dir: RemeshDirection | undefined,
  faceMap: Int32Array,
  vertexMap: Int32Array,
): RemeshDirection | undefined {
  if (dir === undefined) return undefined;
  return {
    ...dir,
    guides:
      dir.guides === 'principal'
        ? 'principal'
        : dir.guides.map((g) =>
            g.faces === undefined ? g : { ...g, faces: g.faces.map((f) => faceMap[f] as number) },
          ),
    ...(dir.constrain === undefined
      ? {}
      : { constrain: dir.constrain.map((v) => vertexMap[v] as number) }),
  };
}

function toRustRemeshParams(
  params: Omit<RemeshJobParams, 'faces'>,
  effFaces: readonly number[] | undefined,
  workBudget: number,
): RustFxemRemeshParams {
  const { silhouette, direction, ...rest } = params;
  return {
    ...rest,
    ...(effFaces === undefined ? {} : { faces: effFaces }),
    ...(silhouette === undefined
      ? {}
      : { silhouetteEyes: silhouette.eyes, silhouetteWeight: silhouette.weight }),
    ...(direction === undefined ? {} : { direction: toRustDirection(direction) }),
    workBudget,
  };
}

function verifyRemeshResult(
  inputStore: RustEditMeshStore,
  outStore: RustEditMeshStore,
  effFaces: readonly number[],
  origin: Int32Array,
  status: 'ok' | 'partial',
  locations: readonly unknown[],
  report: ComputeJobReport,
  preserveLabels: boolean,
): Result<
  {
    readonly outStore: RustEditMeshStore;
    readonly report: ComputeJobReport;
    readonly processed: number;
  },
  ModelingError
> {
  const srcViews = inputStore.views();
  const outFaces = liveFaceIds(outStore);
  const chosen = new Set(effFaces);
  const unmapped = countUnmappedRemeshFaces(srcViews, origin, outFaces.length);
  if (unmapped > 0 || status === 'partial') {
    outStore.dispose();
    return err(
      modelingError(
        'model-op-no-effect',
        'every remeshed face maps back to an input face and the result is manifold',
        {
          backend: report.backend,
          unmappedFaces: unmapped,
          locations: locations.slice(0, 8),
        },
        'the backend broke the remesh contract; rerun with compute: ts to compare',
      ),
    );
  }
  if (preserveLabels) {
    const survived = checkRemeshLabelsSurvived(
      inputStore,
      srcViews,
      outStore,
      outFaces,
      effFaces,
      chosen,
      origin,
    );
    if (!survived.ok) {
      outStore.dispose();
      return survived;
    }
  }
  let processed = 0;
  for (let i = 0; i < outFaces.length; i++) {
    if (chosen.has(origin[i] ?? -1)) processed++;
  }
  return ok({ outStore, report, processed });
}

function runNativeRemeshOnRustStore(
  store: RustEditMeshStore,
  faces: readonly number[],
  params: Omit<RemeshJobParams, 'faces'>,
  context: ProcessContext,
  options: { readonly compute?: ComputePolicy; readonly budget?: number },
): Result<
  {
    readonly outStore: RustEditMeshStore;
    readonly report: ComputeJobReport;
    readonly processed: number;
  },
  ModelingError
> {
  const { faceMap, vertexMap } = canonicalStoreMaps(store);
  const encoded = encodeStoreFxem(store);
  if (!encoded.ok) return encoded;
  const input = encoded.value;
  const mappedFaces = fxemFaceList(store.faceCount, faceMap, faces);
  const mappedDir = mapRemeshDirection(params.direction, faceMap, vertexMap);
  const jobParams: RemeshJobParams = {
    ...params,
    faces: mappedFaces,
    ...(mappedDir === undefined ? {} : { direction: mappedDir }),
  };
  const job = runProcessJob(
    { kind: 'remesh', inputs: [input], params: jobParams },
    context,
    options,
  );
  if (!job.ok) return job;
  const outRes = decodeFxemToRustStore(job.value.outputs[0] ?? new Uint8Array());
  if (!outRes.ok) return outRes;
  const srcRes = decodeFxemToRustStore(input);
  if (!srcRes.ok) {
    outRes.value.dispose();
    return srcRes;
  }
  try {
    const effFaces = mappedFaces === 'all' ? liveFaceIds(srcRes.value) : mappedFaces;
    const origin = job.value.provenance[0]?.face ?? new Int32Array(0);
    return verifyRemeshResult(
      srcRes.value,
      outRes.value,
      effFaces,
      origin,
      job.value.status,
      job.value.locations,
      job.value.report,
      params.constraints.label !== 'free',
    );
  } finally {
    srcRes.value.dispose();
  }
}

function runRemeshOnRustStore(
  store: RustEditMeshStore,
  faces: readonly number[],
  params: Omit<RemeshJobParams, 'faces'>,
  context: ProcessContext,
  options: { readonly compute?: ComputePolicy; readonly budget?: number },
): Result<
  {
    readonly outStore: RustEditMeshStore;
    readonly report: ComputeJobReport;
    readonly processed: number;
  },
  ModelingError
> {
  const route = resolveComputeRoute('remesh', context, options);
  if (!route.ok) return route;
  if (route.value === 'native') {
    return runNativeRemeshOnRustStore(store, faces, params, context, options);
  }
  const all = faces.length === store.faceCount;
  const budget = effectiveBudget(context, options);
  const rustDir = params.direction === undefined ? undefined : toRustDirection(params.direction);
  const prepared = prepareRemeshInputStore(store, all, rustDir);
  if (!prepared.ok) return prepared;
  const { inputStore, ownedInput } = prepared.value;
  try {
    const effFaces = ownedInput ? liveFaceIds(inputStore) : faces;
    const fullParams = toRustRemeshParams(params, all ? undefined : effFaces, budget);
    const fp = fingerprintRustStore(inputStore);
    const raw = rustMeshRemeshJob(inputStore.rustMesh, fullParams);
    const res = readRustJob(raw, budget);
    if (res instanceof ModelingError) return err(res);
    const outStore = adoptRustMesh(res.output, res.names);
    const report = makeRustJobReport('remesh', [fp], params, res.workSpent, res.metrics);
    return verifyRemeshResult(
      inputStore,
      outStore,
      effFaces,
      res.faceProvenance,
      res.status,
      res.locations,
      report,
      params.constraints.label !== 'free',
    );
  } finally {
    if (ownedInput) inputStore.dispose();
  }
}

function validateSimplifySilhouette(
  silhouette: NonNullable<SimplifyOptions['silhouette']>,
): Result<void, ModelingError> {
  const weight = requirePositive('silhouette.weight', silhouette.weight);
  if (!weight.ok) return weight;
  if (
    !Array.isArray(silhouette.views) ||
    silhouette.views.length === 0 ||
    silhouette.views.some((v) => perspectiveFrame(v) === undefined)
  ) {
    return err(
      modelingError(
        'model-invalid-argument',
        'silhouette.views is a non-empty list of valid perspective views',
        { views: silhouette.views },
      ),
    );
  }
  return ok(undefined);
}

function validateSimplifyOptions(
  options: SimplifyOptions,
): Result<
  { readonly quadric: QuadricKind; readonly constraints: RemeshConstraints },
  ModelingError
> {
  if (options.targetFaces === undefined && options.maxError === undefined) {
    return err(
      modelingError(
        'model-invalid-argument',
        'targetFaces or maxError is given',
        {},
        'pass targetFaces (triangles to keep) or maxError (meters)',
      ),
    );
  }
  if (options.targetFaces !== undefined) {
    const target = requireSegments('targetFaces', options.targetFaces, 1);
    if (!target.ok) return target;
  }
  for (const [name, val] of [
    ['maxError', options.maxError],
    ['clearance', options.clearance],
    ['maxAspect', options.maxAspect],
  ] as const) {
    if (val !== undefined) {
      const checked = requirePositive(name, val);
      if (!checked.ok) return checked;
    }
  }
  if (options.maxValence !== undefined) {
    const maxValence = requireSegments('maxValence', options.maxValence, 3);
    if (!maxValence.ok) return maxValence;
  }
  if (options.silhouette !== undefined) {
    const sil = validateSimplifySilhouette(options.silhouette);
    if (!sil.ok) return sil;
  }
  const quadric = options.quadric ?? 'volume';
  if (!QUADRICS.includes(quadric)) {
    return err(
      modelingError('model-invalid-argument', `quadric is one of ${QUADRICS.join(', ')}`, {
        quadric,
      }),
    );
  }
  const constraints = constraintsOf(options.preserve);
  if (!constraints.ok) return constraints;
  return ok({ quadric, constraints: constraints.value });
}

function emitSimplifyWarnings(
  options: SimplifyOptions,
  metrics: Readonly<Record<string, number>>,
  diagnostics: OpDiagnostic[],
): void {
  if (options.targetFaces !== undefined && (metrics.trianglesAfter ?? 0) > options.targetFaces) {
    const reason =
      metrics.stoppedByMaxError === 1
        ? 'maxError'
        : (metrics.clearanceBlocked ?? 0) > 0
          ? 'constraints, normal-flip and clearance checks'
          : options.maxAspect !== undefined
            ? `constraints, normal-flip and maxAspect ${options.maxAspect} checks`
            : 'constraints and normal-flip checks';
    diagnostics.push({
      severity: 'warn',
      message: `simplify stopped at ${metrics.trianglesAfter} triangles above targetFaces ${options.targetFaces}: ${reason} blocked further collapses`,
      detail: {
        trianglesAfter: metrics.trianglesAfter,
        blockedCollapses: metrics.blockedCollapses,
      },
    });
  }
  if (options.maxError !== undefined && (metrics.hausdorff ?? 0) > 2 * options.maxError) {
    diagnostics.push({
      severity: 'warn',
      message: `the simplified surface deviates ${metrics.hausdorff} m (Hausdorff), more than twice maxError`,
      detail: { hausdorff: metrics.hausdorff, maxError: options.maxError },
    });
  } else if (
    options.maxError === undefined &&
    (metrics.hausdorffRelative ?? 0) > SIMPLIFY_RELATIVE_DEVIATION
  ) {
    diagnostics.push({
      severity: 'warn',
      message: `the simplified surface deviates ${(metrics.hausdorff ?? 0).toPrecision(3)} m (Hausdorff), ${((metrics.hausdorffRelative ?? 0) * 100).toFixed(1)}% of the bounding diagonal: preserved curves (sharp rims, seams) left the target to coarsen the rest. Simplify before uv.auto (its seams pin the surface), relax preserve, raise targetFaces or pass maxError`,
      detail: {
        hausdorff: metrics.hausdorff,
        hausdorffRelative: metrics.hausdorffRelative,
        limit: SIMPLIFY_RELATIVE_DEVIATION,
      },
    });
  }
  volumeWarning(metrics, 'simplify', diagnostics);
}

/** Handle-resident `simplify` directly on a `RustEditMeshStore` (zero FXEM round-trip). */
export function simplifyOnRustStore(
  store: RustEditMeshStore,
  faces: readonly number[],
  options: SimplifyOptions,
  context: ProcessContext,
  diagnostics: OpDiagnostic[],
): Result<{ readonly next: RustEditMeshStore; readonly roles: RoleCounts }, ModelingError> {
  const valid = validateSimplifyOptions(options);
  if (!valid.ok) return valid;
  const { quadric, constraints } = valid.value;
  const silhouette = options.silhouette;
  const run = runRemeshOnRustStore(
    store,
    faces,
    {
      operation: 'simplify',
      constraints,
      quadric,
      ...(options.targetFaces === undefined ? {} : { targetFaces: options.targetFaces }),
      ...(options.maxError === undefined ? {} : { maxError: options.maxError }),
      ...(options.clearance === undefined ? {} : { clearance: options.clearance }),
      ...(options.maxAspect === undefined ? {} : { maxAspect: options.maxAspect }),
      ...(options.maxValence === undefined ? {} : { maxValence: options.maxValence }),
      ...(silhouette === undefined
        ? {}
        : {
            silhouette: {
              eyes: silhouette.views.map((v) => [v.eye[0], v.eye[1], v.eye[2]] as Tuple3),
              weight: silhouette.weight,
            },
          }),
    },
    context,
    options,
  );
  if (!run.ok) return run;
  const { outStore, report, processed } = run.value;
  const metrics = report.metrics;
  if ((metrics.collapses ?? 0) === 0) {
    outStore.dispose();
    return err(
      modelingError(
        'model-op-no-effect',
        'simplify collapses at least one edge',
        {
          triangles: metrics.trianglesBefore,
          targetFaces: options.targetFaces,
          maxError: options.maxError,
          blockedCollapses: metrics.blockedCollapses,
        },
        'lower targetFaces, raise maxError, or relax preserve',
      ),
    );
  }
  emitSimplifyWarnings(options, metrics, diagnostics);
  diagnostics.push(
    jobDiagnostic('simplify', report, {
      quadric,
      constraints,
      ...(options.targetFaces === undefined ? {} : { targetFaces: options.targetFaces }),
      ...(options.maxError === undefined ? {} : { maxError: options.maxError }),
      ...(options.clearance === undefined ? {} : { clearance: options.clearance }),
    }),
  );
  return ok({ next: outStore, roles: { simplified: processed } });
}

function validateRemeshOptions(options: RemeshOptions): Result<
  {
    readonly targetEdgeLength: number;
    readonly iterations: number;
    readonly smoothing: number;
    readonly constraints: RemeshConstraints;
  },
  ModelingError
> {
  const len = requirePositive('targetEdgeLength', options.targetEdgeLength);
  if (!len.ok) return len;
  const iterations = requireSegments('iterations', options.iterations, 1);
  if (!iterations.ok) return iterations;
  if (options.iterations > 100) {
    return err(
      modelingError('model-invalid-argument', 'iterations is at most 100', {
        iterations: options.iterations,
      }),
    );
  }
  const smoothing = options.smoothing ?? 0.1;
  if (!(typeof smoothing === 'number' && smoothing >= 0 && smoothing <= 1)) {
    return err(
      modelingError('model-invalid-argument', 'smoothing is within [0, 1]', { smoothing }),
    );
  }
  if (options.clearance !== undefined) {
    const clearance = requirePositive('clearance', options.clearance);
    if (!clearance.ok) return clearance;
  }
  if (options.adaptive !== undefined) {
    const error = requirePositive('adaptive.error', options.adaptive.error);
    if (!error.ok) return error;
    const minEdge = requirePositive('adaptive.minEdge', options.adaptive.minEdge);
    if (!minEdge.ok) return minEdge;
    if (options.adaptive.minEdge > len.value) {
      return err(
        modelingError('model-invalid-argument', 'adaptive.minEdge is at most targetEdgeLength', {
          minEdge: options.adaptive.minEdge,
          targetEdgeLength: len.value,
        }),
      );
    }
  }
  const constraints = constraintsOf(options.preserve);
  if (!constraints.ok) return constraints;
  return ok({
    targetEdgeLength: len.value,
    iterations: iterations.value,
    smoothing,
    constraints: constraints.value,
  });
}

/** Handle-resident `remesh` directly on a `RustEditMeshStore` (zero FXEM round-trip). */
export function remeshOnRustStore(
  store: RustEditMeshStore,
  faces: readonly number[],
  options: RemeshOptions,
  context: ProcessContext,
  diagnostics: OpDiagnostic[],
): Result<{ readonly next: RustEditMeshStore; readonly roles: RoleCounts }, ModelingError> {
  const valid = validateRemeshOptions(options);
  if (!valid.ok) return valid;
  const { targetEdgeLength, iterations, smoothing, constraints } = valid.value;
  const direction = directionOnRustStore(store, options.direction);
  if (!direction.ok) return direction;
  const v = store.views();
  let area = 0;
  for (const f of faces) area += storeFaceArea(v, f);
  const predicted = Math.ceil(area / ((Math.sqrt(3) / 4) * targetEdgeLength * targetEdgeLength));
  const untouched = store.faceCount - faces.length;
  if (predicted + untouched > context.faceBudget) {
    return err(
      modelingError(
        'model-work-budget',
        `the remeshed mesh stays within ${context.faceBudget} faces`,
        { predicted, targetEdgeLength },
        'raise targetEdgeLength or remesh fewer faces',
      ),
    );
  }
  const run = runRemeshOnRustStore(
    store,
    faces,
    {
      operation: 'isotropic',
      constraints,
      targetEdgeLength,
      iterations,
      smoothing,
      ...(options.clearance === undefined ? {} : { clearance: options.clearance }),
      ...(options.adaptive === undefined ? {} : { adaptive: options.adaptive }),
      ...(direction.value === undefined ? {} : { direction: direction.value }),
    },
    context,
    options,
  );
  if (!run.ok) return run;
  const { outStore, report, processed } = run.value;
  const metrics = report.metrics;
  const mean = metrics.edgeLengthMean ?? 0;
  if (
    options.adaptive === undefined &&
    Math.abs(mean - targetEdgeLength) > 0.25 * targetEdgeLength
  ) {
    diagnostics.push({
      severity: 'warn',
      message: `the mean edge length ${mean} m is more than 25% off targetEdgeLength ${targetEdgeLength} m; constraints or too few iterations hold edges back`,
      detail: { edgeLengthMean: mean, edgesInRange: metrics.edgesInRange },
    });
  }
  volumeWarning(metrics, 'remesh', diagnostics);
  diagnostics.push(
    jobDiagnostic('remesh', report, {
      targetEdgeLength,
      iterations,
      smoothing,
      constraints,
      ...(options.clearance === undefined ? {} : { clearance: options.clearance }),
      ...(options.adaptive === undefined ? {} : { adaptive: options.adaptive }),
      ...directionReport(direction.value, metrics),
    }),
  );
  return ok({ next: outStore, roles: { remeshed: processed } });
}

/** Handle-resident `cleanup.tiling` directly on a `RustEditMeshStore` (zero FXEM round-trip). */
export function cleanupTilingOnRustStore(
  store: RustEditMeshStore,
  faces: readonly number[],
  options: TilingOptions,
  context: ProcessContext,
  diagnostics: OpDiagnostic[],
): Result<{ readonly next: RustEditMeshStore; readonly roles: RoleCounts }, ModelingError> {
  const maxError = requirePositive('maxError', options.maxError);
  if (!maxError.ok) return maxError;
  const maxAspect = requirePositive('maxAspect', options.maxAspect ?? 5);
  if (!maxAspect.ok) return maxAspect;
  const iterations = requireSegments('iterations', options.iterations ?? 10, 1);
  if (!iterations.ok) return iterations;
  if ((options.iterations ?? 10) > 100) {
    return err(
      modelingError('model-invalid-argument', 'iterations is at most 100', {
        iterations: options.iterations,
      }),
    );
  }
  if (options.clearance !== undefined) {
    const clearance = requirePositive('clearance', options.clearance);
    if (!clearance.ok) return clearance;
  }
  const constraints = constraintsOf(options.preserve);
  if (!constraints.ok) return constraints;
  const direction = directionOnRustStore(store, options.direction);
  if (!direction.ok) return direction;
  const params = {
    maxError: maxError.value,
    maxAspect: maxAspect.value,
    iterations: iterations.value,
    ...(options.clearance === undefined ? {} : { clearance: options.clearance }),
  };
  const run = runRemeshOnRustStore(
    store,
    faces,
    {
      operation: 'tiling',
      constraints: constraints.value,
      ...params,
      ...(direction.value === undefined ? {} : { direction: direction.value }),
    },
    context,
    options,
  );
  if (!run.ok) return run;
  const { outStore, report, processed } = run.value;
  const metrics = report.metrics;
  if ((metrics.flips ?? 0) + (metrics.collapses ?? 0) === 0) {
    outStore.dispose();
    return err(
      modelingError(
        'model-op-no-effect',
        'cleanup.tiling flips or collapses at least one edge',
        { prevented: metrics.prevented, maxAspect: maxAspect.value, maxError: maxError.value },
        'the tiling has nothing to flip or collapse within reach: raise maxError, relax preserve, or skip the cleanup',
      ),
    );
  }
  volumeWarning(metrics, 'cleanup.tiling', diagnostics);
  diagnostics.push(
    jobDiagnostic('cleanup.tiling', report, {
      constraints: constraints.value,
      ...params,
      ...directionReport(direction.value, metrics),
    }),
  );
  return ok({ next: outStore, roles: { cleaned: processed } });
}

// =========================================================================
// 4. Handle-Resident Voxel Operations
// =========================================================================

function checkVoxelSurface(options: VoxelSurfaceOptions): Result<void, ModelingError> {
  if (options.smooth !== undefined) {
    const smooth = requireSegments('smooth', options.smooth, 0);
    if (!smooth.ok) return smooth;
    if (options.smooth > MAX_SMOOTH) {
      return invalidArgument(`smooth is at most ${MAX_SMOOTH}`, { smooth: options.smooth });
    }
  }
  if (options.sharp !== undefined && typeof options.sharp !== 'boolean') {
    return invalidArgument('sharp is a boolean', { sharp: options.sharp });
  }
  return ok(undefined);
}

function checkVoxelSign(sign: unknown): Result<VoxelSign, ModelingError> {
  const value = sign ?? 'winding';
  if (!SIGNS.includes(value as VoxelSign)) {
    return invalidArgument(`sign is one of ${SIGNS.join(', ')}`, { sign });
  }
  return ok(value as VoxelSign);
}

function encodeStoreFxem(store: RustEditMeshStore): Result<Uint8Array, ModelingError> {
  const res = rustMeshEncodeFxem(store.rustMesh, {
    tags: store.tagNames,
    labels: store.labelNames,
    roles: store.roleNames,
    materials: store.materialNames,
    tagWords: store.views().tagWords,
  });
  return res.ok ? ok(res.value) : err(kernelErrorToModelingError(res.error));
}

function runNativeVoxelizeOnRustStore(
  store: RustEditMeshStore,
  faces: readonly number[],
  voxelSize: number,
  band: number,
  sign: VoxelSign,
  options: VoxelizeOptions,
  context: ProcessContext,
): Result<
  {
    readonly bytes: Uint8Array;
    readonly sourceFxem: Uint8Array;
    readonly report: ComputeJobReport;
  },
  ModelingError
> {
  const { faceMap } = canonicalStoreMaps(store);
  const sourceFxem = encodeStoreFxem(store);
  if (!sourceFxem.ok) return sourceFxem;
  const job = runProcessJob(
    {
      kind: 'voxel',
      inputs: [sourceFxem.value],
      params: {
        operation: 'sdf',
        faces: fxemFaceList(store.faceCount, faceMap, faces),
        voxelSize,
        band,
        sign,
      },
    },
    context,
    options,
  );
  if (!job.ok) return job;
  return ok({
    bytes: job.value.outputs[0] ?? new Uint8Array(),
    sourceFxem: sourceFxem.value,
    report: job.value.report,
  });
}

function executeVoxelizeJob(
  route: ComputeRoute,
  store: RustEditMeshStore,
  faces: readonly number[],
  voxelSize: number,
  band: number,
  sign: VoxelSign,
  options: VoxelizeOptions,
  context: ProcessContext,
): Result<
  {
    readonly bytes: Uint8Array;
    readonly sourceFxem: Uint8Array;
    readonly report: ComputeJobReport;
  },
  ModelingError
> {
  if (route === 'native') {
    return runNativeVoxelizeOnRustStore(store, faces, voxelSize, band, sign, options, context);
  }
  const all = faces.length === store.faceCount;
  const budget = effectiveBudget(context, options);
  const fp = fingerprintRustStore(store);
  const raw = rustMeshVoxelJob(store.rustMesh, {
    operation: 'sdf',
    ...(all ? {} : { faces }),
    voxelSize,
    band,
    sign,
    workBudget: budget,
  });
  const result = readRustJob(raw, budget);
  if (result instanceof ModelingError) return err(result);
  if (result.kind !== 'sdf') {
    return err(modelingError('model-internal', 'voxel sdf job returns an FXSD grid', {}));
  }
  const sourceFxem = encodeStoreFxem(store);
  if (!sourceFxem.ok) return sourceFxem;
  const report = makeRustJobReport(
    'voxel',
    [fp],
    {
      operation: 'sdf',
      faces: all ? 'all' : faces,
      voxelSize,
      band,
      sign,
    },
    result.workSpent,
    result.metrics,
  );
  return ok({ bytes: result.sdfBytes, sourceFxem: sourceFxem.value, report });
}

/** Handle-resident `voxel.fromMesh` directly on a `RustEditMeshStore` (zero JS `EditMesh`). */
export function voxelizeOnRustStore(
  store: RustEditMeshStore,
  faces: readonly number[],
  options: VoxelizeOptions,
  context: ProcessContext,
  diagnostics: OpDiagnostic[],
): Result<SdfGrid, ModelingError> {
  const h = requirePositive('voxelSize', options.voxelSize);
  if (!h.ok) return h;
  const band = requireSegments('band', options.band, 1);
  if (!band.ok) return band;
  const sign = checkVoxelSign(options.sign);
  if (!sign.ok) return sign;
  const route = resolveComputeRoute('voxel', context, options);
  if (!route.ok) return route;
  const ran = executeVoxelizeJob(
    route.value,
    store,
    faces,
    h.value,
    band.value,
    sign.value,
    options,
    context,
  );
  if (!ran.ok) return ran;
  const { bytes, sourceFxem, report } = ran.value;
  const data = decodeSdf(bytes);
  if (!data.ok) return data;
  const metrics = report.metrics;
  if ((metrics.insideSamples ?? 0) === 0) {
    diagnostics.push({
      severity: 'warn',
      message:
        "no grid sample is inside the faces: an open sheet or inverted faces bound no volume ('parity' needs closed input; 'winding' tolerates holes)",
      detail: { sign: sign.value, samples: metrics.samples },
    });
  }
  diagnostics.push(
    jobDiagnostic('voxel.fromMesh', report, {
      voxelSize: h.value,
      band: band.value,
      sign: sign.value,
      dims: data.value.dims,
      origin: data.value.origin,
    }),
  );
  return ok(new SdfGrid(data.value, bytes, sourceFxem));
}

function copySourceFaceTagsToDst(
  srcV: EditMeshSoaViews,
  srcTagCount: number,
  from: number,
  srcTagToDst: readonly number[],
  dstV: EditMeshSoaViews,
  dstFace: number,
): void {
  const srcTw = srcV.tagWords;
  const dstTw = dstV.tagWords;
  for (let t = 0; t < srcTagCount; t++) {
    const w = t >>> 5;
    if (w < srcTw && (((srcV.fTags[from * srcTw + w] ?? 0) >>> (t & 31)) & 1) !== 0) {
      const dt = srcTagToDst[t] as number;
      dstV.fTags[dstFace * dstTw + (dt >>> 5)] =
        (dstV.fTags[dstFace * dstTw + (dt >>> 5)] ?? 0) | (1 << (dt & 31));
    }
  }
}

function setDstFaceTag(dstV: EditMeshSoaViews, dstFace: number, tagIdx: number): void {
  if (tagIdx < 0) return;
  const idx = dstFace * dstV.tagWords + (tagIdx >>> 5);
  dstV.fTags[idx] = (dstV.fTags[idx] ?? 0) | (1 << (tagIdx & 31));
}

function isLiveSourceFace(srcV: EditMeshSoaViews, face: number): boolean {
  return face >= 0 && face < srcV.faceHighWater && ((srcV.fGen[face] ?? 0) & ALIVE) !== 0;
}

function resolveVoxelFaceMaterial(
  explicitMaterial: boolean,
  explicitMatId: number,
  known: boolean,
  srcV: EditMeshSoaViews,
  from: number,
  srcMatToDst: readonly number[],
): number {
  if (explicitMaterial) return explicitMatId;
  if (!known) return 0;
  return srcMatToDst[srcV.fMaterial[from] ?? 0] ?? 0;
}

function applyVoxelAttributesInPlace(
  target: RustEditMeshStore,
  source: RustEditMeshStore,
  provenance: Int32Array,
  attribution: Attribution,
  explicitMaterial: boolean,
  sourceLabelNames: readonly string[],
  sourceRoleNames: readonly string[],
  sourceMaterialNames: readonly string[],
  sourceTagNames: readonly string[],
): { readonly faces: number; readonly unmapped: number } {
  const roleName = attribution.label === 0 ? '' : 'surface';
  const labelName = attribution.label === 0 ? '' : (sourceLabelNames[attribution.label] ?? '');
  const attrMatName =
    attribution.material === 0
      ? 'Default'
      : (sourceMaterialNames[attribution.material] ?? 'Default');
  const attrTagName =
    attribution.tag >= 0 ? (sourceTagNames[attribution.tag] ?? undefined) : undefined;
  const dstLabel = labelName.length > 0 ? target.internLabel(labelName) : 0;
  const dstRole = roleName.length > 0 ? target.internRole(roleName) : 0;
  const dstExplicitMat = explicitMaterial ? target.internMaterial(attrMatName) : 0;
  const dstAttrTag = attrTagName !== undefined ? target.internTag(attrTagName, true) : -1;
  const srcTagToDst = source.tagNames.map((name) => target.internTag(name, true));
  const srcMatToDst = source.materialNames.map((name) => target.internMaterial(name));
  void sourceRoleNames;

  const srcV = source.views();
  const dstV = target.views();
  const dstTw = dstV.tagWords;
  let unmapped = 0;
  const faceCount = target.faceCount;
  for (let f = 0; f < faceCount; f++) {
    const from = provenance[f] ?? -1;
    const known = isLiveSourceFace(srcV, from);
    if (!known) unmapped++;
    dstV.fMaterial[f] = resolveVoxelFaceMaterial(
      explicitMaterial,
      dstExplicitMat,
      known,
      srcV,
      from,
      srcMatToDst,
    );
    dstV.fLabel[f] = dstLabel;
    dstV.fRole[f] = dstRole;
    dstV.fFlags[f] = 0;
    for (let w = 0; w < dstTw; w++) dstV.fTags[f * dstTw + w] = 0;
    if (known) copySourceFaceTagsToDst(srcV, source.tagNames.length, from, srcTagToDst, dstV, f);
    setDstFaceTag(dstV, f, dstAttrTag);
  }
  return { faces: faceCount, unmapped };
}

function appendVoxelSurfaceToRustStore(
  target: RustEditMeshStore,
  surface: RustEditMeshStore,
  provenance: Int32Array,
  source: RustEditMeshStore,
  attribution: Attribution,
  explicitMaterial: boolean,
): Result<{ readonly faces: number; readonly unmapped: number }, ModelingError> {
  const surfV = surface.views();
  const srcV = source.views();
  const vMap = new Int32Array(surfV.vertexHighWater).fill(NONE);
  for (let v = 0; v < surfV.vertexHighWater; v++) {
    if (((surfV.vGen[v] ?? 0) & ALIVE) === 0) continue;
    vMap[v] = target.addVertex(
      surfV.pos[v * 3] ?? 0,
      surfV.pos[v * 3 + 1] ?? 0,
      surfV.pos[v * 3 + 2] ?? 0,
    );
  }
  const role = attribution.label === 0 ? 0 : target.internRole('surface');
  const srcTagToDst = source.tagNames.map((name) => target.internTag(name, true));
  const srcMatToDst = source.materialNames.map((name) => target.internMaterial(name));
  const newFaces: [number, number][] = [];
  let unmapped = 0;
  let idx = 0;
  for (let f = 0; f < surfV.faceHighWater; f++) {
    if (((surfV.fGen[f] ?? 0) & ALIVE) === 0) continue;
    const from = provenance[idx++] ?? -1;
    const known = isLiveSourceFace(srcV, from);
    if (!known) unmapped++;
    const mat = resolveVoxelFaceMaterial(
      explicitMaterial,
      attribution.material,
      known,
      srcV,
      from,
      srcMatToDst,
    );
    const loop = storeFaceHalves(surfV, f).map((h) => vMap[surfV.hVert[h] ?? 0] ?? NONE);
    const added = target.addFace(loop, mat);
    if (!added.ok) return added;
    newFaces.push([added.value, known ? from : -1]);
  }
  const dstV = target.views();
  for (const [g, from] of newFaces) {
    dstV.fLabel[g] = attribution.label;
    dstV.fRole[g] = role;
    if (from >= 0) {
      copySourceFaceTagsToDst(srcV, source.tagNames.length, from, srcTagToDst, dstV, g);
    }
    setDstFaceTag(dstV, g, attribution.tag);
  }
  return ok({ faces: newFaces.length, unmapped });
}

function validateVoxelRebuildOptions(
  operation: VoxelSurfaceOperation,
  options: VoxelUnionOptions | VoxelOffsetOptions | VoxelFillOptions,
): Result<
  {
    readonly voxelSize: number;
    readonly band: number;
    readonly sign: VoxelSign;
    readonly radius: number;
    readonly distance: number;
  },
  ModelingError
> {
  const h = requirePositive('voxelSize', options.voxelSize);
  if (!h.ok) return h;
  const sign = checkVoxelSign(options.sign);
  if (!sign.ok) return sign;
  const surfaceOptions = checkVoxelSurface(options);
  if (!surfaceOptions.ok) return surfaceOptions;
  let reach = 0;
  let radius = 0;
  let distance = 0;
  if (operation === 'union') {
    const r = requireFinite('radius', (options as VoxelUnionOptions).radius);
    if (!r.ok) return r;
    if (r.value < 0) return invalidArgument('radius is >= 0', { radius: r.value });
    radius = r.value;
    reach = radius;
  } else if (operation === 'offset') {
    const d = requireFinite('distance', (options as VoxelOffsetOptions).distance);
    if (!d.ok) return d;
    if (d.value === 0) return invalidArgument('distance is non-zero', { distance: d.value });
    distance = d.value;
    reach = Math.abs(distance);
  }
  const needed = Math.max(2, Math.ceil(reach / h.value) + 2);
  let band = needed;
  if (options.band !== undefined) {
    const b = requireSegments('band', options.band, 1);
    if (!b.ok) return b;
    if (b.value < needed) {
      return invalidArgument(
        `band is at least ${needed} voxels (the ${operation === 'union' ? 'radius' : 'distance'} plus two voxels)`,
        { band: b.value, needed },
        'omit band to use the minimum',
      );
    }
    band = b.value;
  }
  return ok({ voxelSize: h.value, band, sign: sign.value, radius, distance });
}

function checkVoxelSurfaceStore(
  op: string,
  surface: RustEditMeshStore,
  provenance: Int32Array,
  report: ComputeJobReport,
): Result<void, ModelingError> {
  if (surface.faceCount === 0) {
    return modelingFailure(
      'model-op-no-effect',
      `${op} extracts a non-empty iso surface`,
      { metrics: report.metrics },
      'no grid sample lies inside at this level: check the sign mode (open input needs winding), lower voxelSize, or adjust iso / distance',
    );
  }
  if (provenance.length !== surface.faceCount) {
    return modelingFailure(
      'model-op-no-effect',
      'the voxel job maps every surface face to a source face or -1',
      { backend: report.backend, faces: surface.faceCount },
      'the backend broke the voxel contract; rerun with compute: ts to compare',
    );
  }
  if (!storeIsClosed(surface.views())) {
    return degenerateGeometry(
      `${op} returns a closed surface`,
      { backend: report.backend },
      'the backend broke the voxel contract; rerun with compute: ts to compare',
    );
  }
  return ok(undefined);
}

function executeVoxelToMeshJob(
  route: ComputeRoute,
  grid: SdfGrid,
  sourceStore: RustEditMeshStore,
  iso: number,
  options: VoxelMeshOptions,
  context: ProcessContext,
): Result<
  {
    readonly surfStore: RustEditMeshStore;
    readonly provenance: Int32Array;
    readonly report: ComputeJobReport;
  },
  ModelingError
> {
  const jobParams = {
    operation: 'mesh' as const,
    faces: 'all' as const,
    voxelSize: grid.voxelSize,
    band: grid.band,
    sign: 'winding' as const,
    iso,
    ...pickDefined(options, ['smooth', 'sharp']),
  };
  const inputs = options.sharp === true ? [grid._bytes, grid._source] : [grid._bytes];
  if (route === 'native') {
    const job = runProcessJob({ kind: 'voxel', inputs, params: jobParams }, context, options);
    if (!job.ok) return job;
    const surf = decodeFxemToRustStore(job.value.outputs[0] ?? new Uint8Array());
    if (!surf.ok) return surf;
    return ok({
      surfStore: surf.value,
      provenance: job.value.provenance[0]?.face ?? new Int32Array(0),
      report: job.value.report,
    });
  }
  const budget = effectiveBudget(context, options);
  const raw = rustMeshVoxelJob(
    options.sharp === true ? sourceStore.rustMesh : undefined,
    {
      operation: 'mesh',
      voxelSize: grid.voxelSize,
      band: grid.band,
      sign: 'winding',
      iso,
      ...pickDefined(options, ['smooth', 'sharp']),
      workBudget: budget,
    },
    grid._bytes,
  );
  const result = readRustJob(raw, budget);
  if (result instanceof ModelingError) return err(result);
  if (result.kind !== 'mesh') {
    return err(modelingError('model-internal', 'voxel mesh job returns a surface mesh', {}));
  }
  const surfStore = adoptRustMesh(result.output, result.names);
  const report = makeRustJobReport('voxel', inputs, jobParams, result.workSpent, result.metrics);
  return ok({ surfStore, provenance: result.faceProvenance, report });
}

/** Handle-resident `voxel.toMesh` directly onto a `RustEditMeshStore`. */
export function voxelToMeshOnRustStore(
  store: RustEditMeshStore,
  grid: SdfGrid,
  options: VoxelMeshOptions,
  attribution: Attribution,
  explicitMaterial: boolean,
  context: ProcessContext,
  diagnostics: OpDiagnostic[],
): Result<RoleCounts, ModelingError> {
  if (!(grid instanceof SdfGrid) || grid.isEmpty) {
    return invalidArgument(
      'grid is a non-empty SdfGrid from m.voxel.fromMesh',
      {},
      'the fromMesh that produced it failed or was skipped; fix that call first',
    );
  }
  const surfaceOptions = checkVoxelSurface(options);
  if (!surfaceOptions.ok) return surfaceOptions;
  const iso = requireFinite('iso', options.iso ?? 0);
  if (!iso.ok) return iso;
  const reach = grid.band * grid.voxelSize;
  if (Math.abs(iso.value) >= reach) {
    return invalidArgument(
      `|iso| is below the grid's band (${reach} m)`,
      { iso: iso.value, band: grid.band, voxelSize: grid.voxelSize },
      'rebuild the grid with a wider band',
    );
  }
  const route = resolveComputeRoute('voxel', context, options);
  if (!route.ok) return route;
  const sourceRes = decodeFxemToRustStore(grid._source);
  if (!sourceRes.ok) return sourceRes;
  const sourceStore = sourceRes.value;
  try {
    const ran = executeVoxelToMeshJob(route.value, grid, sourceStore, iso.value, options, context);
    if (!ran.ok) return ran;
    const { surfStore, provenance, report } = ran.value;
    try {
      const checked = checkVoxelSurfaceStore('voxel.toMesh', surfStore, provenance, report);
      if (!checked.ok) return checked;
      const placed = appendVoxelSurfaceToRustStore(
        store,
        surfStore,
        provenance,
        sourceStore,
        attribution,
        explicitMaterial,
      );
      if (!placed.ok) return placed;
      diagnostics.push(
        jobDiagnostic('voxel.toMesh', report, {
          iso: iso.value,
          smooth: options.smooth ?? 0,
          sharp: options.sharp ?? false,
          unmappedFaces: placed.value.unmapped,
          lost: 'corner values (UVs, colors), edge intent and source labels; tags and material come from the nearest source face',
        }),
      );
      return ok({ surface: placed.value.faces });
    } finally {
      surfStore.dispose();
    }
  } finally {
    sourceStore.dispose();
  }
}

function countOpenEdgesTouchingFaces(srcV: EditMeshSoaViews, faces: readonly number[]): number {
  let openEdges = 0;
  const chosen = new Set(faces);
  const edgeHW = srcV.halfHighWater >> 1;
  for (let e = 0; e < edgeHW; e++) {
    const f1 = srcV.hFace[e * 2] ?? NONE;
    const f2 = srcV.hFace[e * 2 + 1] ?? NONE;
    if ((chosen.has(f1) || chosen.has(f2)) && (f1 < 0 || f2 < 0)) openEdges++;
  }
  return openEdges;
}

function replaceVoxelPartialFaces(
  store: RustEditMeshStore,
  surfStore: RustEditMeshStore,
  sourceStore: RustEditMeshStore,
  faces: readonly number[],
  provenance: Int32Array,
  attribution: Attribution,
  explicitMaterial: boolean,
): Result<
  {
    readonly next: RustEditMeshStore;
    readonly placed: { readonly faces: number; readonly unmapped: number };
  },
  ModelingError
> {
  const cloned = store.rustMesh.clone();
  if (!cloned.ok) {
    surfStore.dispose();
    return err(kernelErrorToModelingError(cloned.error));
  }
  const nextStore = adoptRustMesh(cloned.value, {
    tags: store.tagNames,
    labels: store.labelNames,
    roles: store.roleNames,
    materials: store.materialNames,
  });
  const del = nextStore.rustMesh.deleteFaces(faces);
  if (!del.ok) {
    surfStore.dispose();
    nextStore.dispose();
    return err(kernelErrorToModelingError(del.error));
  }
  const app = appendVoxelSurfaceToRustStore(
    nextStore,
    surfStore,
    provenance,
    sourceStore,
    attribution,
    explicitMaterial,
  );
  surfStore.dispose();
  if (!app.ok) {
    nextStore.dispose();
    return app;
  }
  return ok({ next: nextStore, placed: app.value });
}

function executeVoxelRebuildJob(
  route: ComputeRoute,
  op: string,
  store: RustEditMeshStore,
  faces: readonly number[],
  operation: VoxelSurfaceOperation,
  cfg: {
    readonly voxelSize: number;
    readonly band: number;
    readonly sign: VoxelSign;
    readonly radius: number;
    readonly distance: number;
    readonly options: VoxelUnionOptions | VoxelOffsetOptions | VoxelFillOptions;
  },
  context: ProcessContext,
): Result<
  {
    readonly surfStore: RustEditMeshStore;
    readonly sourceStore: RustEditMeshStore;
    readonly ownsSource: boolean;
    readonly provenance: Int32Array;
    readonly report: ComputeJobReport;
  },
  ModelingError
> {
  const extraParams = {
    ...(operation === 'union' ? { radius: cfg.radius } : {}),
    ...(operation === 'offset' ? { distance: cfg.distance } : {}),
    ...pickDefined(cfg.options, ['smooth', 'sharp']),
  };
  if (route === 'native') {
    const { faceMap } = canonicalStoreMaps(store);
    const encoded = encodeStoreFxem(store);
    if (!encoded.ok) return encoded;
    const job = runProcessJob(
      {
        kind: 'voxel',
        inputs: [encoded.value],
        params: {
          operation,
          faces: fxemFaceList(store.faceCount, faceMap, faces),
          voxelSize: cfg.voxelSize,
          band: cfg.band,
          sign: cfg.sign,
          ...extraParams,
        },
      },
      context,
      cfg.options,
    );
    if (!job.ok) return job;
    const surf = decodeFxemToRustStore(job.value.outputs[0] ?? new Uint8Array());
    if (!surf.ok) return surf;
    const src = decodeFxemToRustStore(encoded.value);
    if (!src.ok) {
      surf.value.dispose();
      return src;
    }
    return ok({
      surfStore: surf.value,
      sourceStore: src.value,
      ownsSource: true,
      provenance: job.value.provenance[0]?.face ?? new Int32Array(0),
      report: job.value.report,
    });
  }
  const all = faces.length === store.faceCount;
  const rustOp = operation === 'fill' ? 'fill-holes' : operation;
  const budget = effectiveBudget(context, cfg.options);
  const fp = fingerprintRustStore(store);
  const raw = rustMeshVoxelJob(store.rustMesh, {
    operation: rustOp,
    ...(all ? {} : { faces }),
    voxelSize: cfg.voxelSize,
    band: cfg.band,
    sign: cfg.sign,
    ...extraParams,
    workBudget: budget,
  });
  const result = readRustJob(raw, budget);
  if (result instanceof ModelingError) return err(result);
  if (result.kind !== 'mesh') {
    return err(modelingError('model-internal', `${op} returns a surface mesh`, {}));
  }
  const surfStore = adoptRustMesh(result.output, result.names);
  const report = makeRustJobReport(
    'voxel',
    [fp],
    {
      operation,
      faces: all ? 'all' : faces,
      voxelSize: cfg.voxelSize,
      band: cfg.band,
      sign: cfg.sign,
      ...extraParams,
    },
    result.workSpent,
    result.metrics,
  );
  return ok({
    surfStore,
    sourceStore: store,
    ownsSource: false,
    provenance: result.faceProvenance,
    report,
  });
}

/** Handle-resident `voxel.union / offset / fillHoles` directly on a `RustEditMeshStore`. */
export function voxelRebuildOnRustStore(
  store: RustEditMeshStore,
  faces: readonly number[],
  operation: VoxelSurfaceOperation,
  options: VoxelUnionOptions | VoxelOffsetOptions | VoxelFillOptions,
  attribution: Attribution,
  explicitMaterial: boolean,
  context: ProcessContext,
  diagnostics: OpDiagnostic[],
): Result<{ readonly next: RustEditMeshStore; readonly roles: RoleCounts }, ModelingError> {
  const op = operation === 'fill' ? 'voxel.fillHoles' : `voxel.${operation}`;
  const valid = validateVoxelRebuildOptions(operation, options);
  if (!valid.ok) return valid;
  const route = resolveComputeRoute('voxel', context, options);
  if (!route.ok) return route;
  const { voxelSize, band, sign, radius, distance } = valid.value;
  const srcV = store.views();
  const closedBefore = storeIsClosed(srcV);
  const volumeBefore = closedBefore ? storeFacesVolume(srcV, faces) : 0;
  const openEdges = countOpenEdgesTouchingFaces(srcV, faces);
  const all = faces.length === store.faceCount;
  const cfg = { voxelSize, band, sign, radius, distance, options };
  const ran = executeVoxelRebuildJob(route.value, op, store, faces, operation, cfg, context);
  if (!ran.ok) return ran;
  const { surfStore, sourceStore, ownsSource, provenance, report } = ran.value;
  try {
    const checked = checkVoxelSurfaceStore(op, surfStore, provenance, report);
    if (!checked.ok) {
      surfStore.dispose();
      return checked;
    }
    const volumeAfter = storeFacesVolume(surfStore.views(), liveFaceIds(surfStore));
    let nextStore: RustEditMeshStore;
    let placed: { readonly faces: number; readonly unmapped: number };
    if (all) {
      placed = applyVoxelAttributesInPlace(
        surfStore,
        sourceStore,
        provenance,
        attribution,
        explicitMaterial,
        store.labelNames,
        store.roleNames,
        store.materialNames,
        store.tagNames,
      );
      nextStore = surfStore;
    } else {
      const replaced = replaceVoxelPartialFaces(
        store,
        surfStore,
        sourceStore,
        faces,
        provenance,
        attribution,
        explicitMaterial,
      );
      if (!replaced.ok) return replaced;
      nextStore = replaced.value.next;
      placed = replaced.value.placed;
    }
    emitVoxelRebuildDiagnostics(
      op,
      operation,
      store,
      faces,
      cfg,
      { closedBefore, volumeBefore, volumeAfter, openEdges, unmapped: placed.unmapped },
      report,
      diagnostics,
    );
    return ok({ next: nextStore, roles: { surface: placed.faces } });
  } finally {
    if (ownsSource) sourceStore.dispose();
  }
}

function emitVoxelRebuildDiagnostics(
  op: string,
  operation: VoxelSurfaceOperation,
  store: RustEditMeshStore,
  faces: readonly number[],
  cfg: {
    readonly voxelSize: number;
    readonly band: number;
    readonly sign: VoxelSign;
    readonly radius: number;
    readonly distance: number;
    readonly options: VoxelUnionOptions | VoxelOffsetOptions | VoxelFillOptions;
  },
  stats: {
    readonly closedBefore: boolean;
    readonly volumeBefore: number;
    readonly volumeAfter: number;
    readonly openEdges: number;
    readonly unmapped: number;
  },
  report: ComputeJobReport,
  diagnostics: OpDiagnostic[],
): void {
  if (
    operation === 'offset' &&
    stats.closedBefore &&
    Math.sign(stats.volumeAfter - stats.volumeBefore) !== Math.sign(cfg.distance)
  ) {
    diagnostics.push({
      severity: 'warn',
      message: `the offset surface ${cfg.distance > 0 ? 'lost' : 'gained'} volume against distance ${cfg.distance}: the offset is below the voxel resolution`,
      detail: {
        volumeBefore: stats.volumeBefore,
        volumeAfter: stats.volumeAfter,
        voxelSize: cfg.voxelSize,
      },
    });
  }
  if (operation === 'fill' && stats.openEdges === 0) {
    diagnostics.push({
      severity: 'info',
      message: 'the faces had no open edges; fillHoles only rebuilt them as a voxel surface',
      detail: {},
    });
  } else if (operation === 'fill') {
    const capped = storeFaceLoops(store.views(), faces);
    if (capped.volume > 0 && stats.volumeAfter < FILL_MIN_RATIO * capped.volume) {
      const at = capped.openings
        .map(
          (o) =>
            `[${o.center.map((x) => Number(x.toFixed(4))).join(', ')}] r ${o.radius.toPrecision(3)}`,
        )
        .join('; ');
      diagnostics.push({
        severity: 'warn',
        message: `voxel.fillHoles enclosed ${((stats.volumeAfter / capped.volume) * 100).toFixed(0)}% of the volume its openings would close: openings this wide (${at}) leave the interior's winding number below 1/2, so the fill is a ring or shell. Close them first (fillHoles or planeCut fillHoles) or fill a narrower part`,
        detail: {
          volumeAfter: stats.volumeAfter,
          cappedVolume: capped.volume,
          openings: capped.openings,
        },
      });
    }
  }
  diagnostics.push(
    jobDiagnostic(
      op,
      report,
      {
        voxelSize: cfg.voxelSize,
        band: cfg.band,
        sign: cfg.sign,
        ...(operation === 'union' ? { radius: cfg.radius } : {}),
        ...(operation === 'offset' ? { distance: cfg.distance } : {}),
        smooth: cfg.options.smooth ?? 0,
        sharp: cfg.options.sharp ?? false,
        sourceFaces: faces.length,
        sourceOpenEdges: stats.openEdges,
        unmappedFaces: stats.unmapped,
        lost: 'corner values (UVs, colors), edge intent and source labels; tags and material come from the nearest source face',
      },
      stats.closedBefore
        ? { volumeBefore: stats.volumeBefore, volumeAfter: stats.volumeAfter }
        : { volumeAfter: stats.volumeAfter },
    ),
  );
}

// =========================================================================
// 6. Handle-Resident Boolean (Full-Contract Live Rust Handle Execution)
// =========================================================================

function booleanCacheKeyForStores(
  targetStore: RustEditMeshStore,
  operandStore: RustEditMeshStore | undefined,
  operandFaces: readonly number[] | undefined,
  operation: BooleanOperation,
  tolerance: number,
): string {
  const fpA = fingerprintRustStore(targetStore);
  const fpB =
    operandStore !== undefined
      ? fingerprintRustStore(operandStore)
      : new Uint8Array(Uint32Array.from(operandFaces ?? []).buffer);
  return computeCacheKey(
    { kind: 'boolean', inputs: [fpA, fpB], params: { operation, tolerance } } as never,
    TS_BACKEND_IDENTITY,
  );
}

/** True when a boolean can run directly on live Rust handles without an injected JS native backend. */
export function canRunBooleanOnRust(
  _targetStore: RustEditMeshStore,
  _operandStore: RustEditMeshStore | undefined,
  _operation: BooleanOperation,
  options: BooleanOptions,
  context: BooleanContext,
): boolean {
  const effectivePolicy = options.compute ?? context.policy;
  if (effectivePolicy === 'native') return false;
  if (context.native !== undefined && effectivePolicy !== 'ts') return false;
  return true;
}

/**
 * Handle-resident full-contract boolean (`union`, `difference`, `intersection`, `splitBy`):
 * executes preconditions, `details` (`weld`/`float`/`omit`), floating passenger preservation,
 * covered-cavity elision, BSP, provenance, n-gon merging, sliver collapse, and guards directly
 * in Rust (`rustMeshBooleanOpFull`) on live `RustEditMeshStore` handles.
 */
export function booleanOnRustStore(
  targetStore: RustEditMeshStore,
  operandStore: RustEditMeshStore | undefined,
  operation: BooleanOperation,
  options: BooleanOptions,
  attribution: Attribution,
  context: BooleanContext,
  diagnostics: OpDiagnostic[],
  operandFaces?: readonly number[],
): Result<RoleCounts, ModelingError> {
  const cacheKey = booleanCacheKeyForStores(
    targetStore,
    operandStore,
    operandFaces,
    operation,
    context.tolerance,
  );
  return booleanFullOnRustStore(
    targetStore,
    operandStore,
    operation,
    options,
    attribution,
    context,
    diagnostics,
    operandFaces,
    cacheKey,
  );
}

// =========================================================================
// 8. Model Session Facades (Voxel + Boolean Orchestration)
// =========================================================================

export interface ModelVoxelHost {
  processContext(): ProcessContext;
  runRust(
    op: string,
    args: unknown,
    placement: object,
    body: (
      store: RustEditMeshStore,
      attribution: Attribution,
      diagnostics: OpDiagnostic[],
    ) => Result<RoleCounts, ModelingError>,
  ): OpReport;
  runRustSelected(
    op: string,
    faces: FaceSelector,
    args: object,
    body: (
      store: RustEditMeshStore,
      ids: number[],
      diagnostics: OpDiagnostic[],
      attribution: Attribution,
    ) => Result<RoleCounts, ModelingError>,
  ): OpReport;
  runRustSwap(
    op: string,
    faces: FaceSelector | undefined,
    options: object,
    body: (
      store: RustEditMeshStore,
      ids: number[],
      diagnostics: OpDiagnostic[],
      attribution: Attribution,
    ) => Result<{ readonly next: RustEditMeshStore; readonly roles: RoleCounts }, ModelingError>,
  ): OpReport;
}

/** Construct the `model.voxel` operator facade bound to a `Model` session host. */
export function createModelVoxelOps(host: ModelVoxelHost) {
  const rebuild = (
    op: string,
    operation: VoxelSurfaceOperation,
    faces: FaceSelector | undefined,
    options: (VoxelUnionOptions | VoxelOffsetOptions | VoxelFillOptions) & {
      readonly label?: string;
      readonly tag?: string;
      readonly material?: string;
    },
  ): OpReport => {
    const ctx = host.processContext();
    return host.runRustSwap(op, faces, options, (store, ids, diagnostics, attribution) =>
      voxelRebuildOnRustStore(
        store,
        ids,
        operation,
        options,
        attribution,
        options.material !== undefined,
        ctx,
        diagnostics,
      ),
    );
  };
  return {
    /** Narrow-band signed distance grid of faces (default all); the mesh is unchanged. */
    fromMesh: (faces: FaceSelector | undefined, options: VoxelizeOptions): SdfGrid => {
      let grid = SdfGrid.empty;
      const ctx = host.processContext();
      const body = (store: RustEditMeshStore, ids: number[], diagnostics: OpDiagnostic[]) => {
        const built = voxelizeOnRustStore(store, ids, options, ctx, diagnostics);
        if (!built.ok) return built;
        grid = built.value;
        return ok({});
      };
      if (faces === undefined) {
        host.runRust('voxel.fromMesh', options, {}, (store, _a, diagnostics) =>
          body(store, liveFaceIds(store), diagnostics),
        );
      } else {
        host.runRustSelected('voxel.fromMesh', faces, options, body);
      }
      return grid;
    },
    /** Append the iso surface of a grid (Surface Nets), role `surface`. */
    toMesh: (
      grid: SdfGrid,
      options: VoxelMeshOptions & {
        readonly label?: string;
        readonly tag?: string;
        readonly material?: string;
      } = {},
    ): OpReport => {
      const summary = { grid: { dims: grid?.dims, voxelSize: grid?.voxelSize }, ...options };
      const ctx = host.processContext();
      return host.runRust('voxel.toMesh', summary, options, (store, attribution, diagnostics) =>
        voxelToMeshOnRustStore(
          store,
          grid,
          options,
          attribution,
          options.material !== undefined,
          ctx,
          diagnostics,
        ),
      );
    },
    /** Replace faces (default all) by the smooth union of their parts (blend `radius`, 0 is hard). */
    union: (
      faces: FaceSelector | undefined,
      options: VoxelUnionOptions & {
        readonly label?: string;
        readonly tag?: string;
        readonly material?: string;
      },
    ): OpReport => rebuild('voxel.union', 'union', faces, options),
    /** Replace faces (default all) by their offset surface at `distance` (outward > 0). */
    offset: (
      faces: FaceSelector | undefined,
      options: VoxelOffsetOptions & {
        readonly label?: string;
        readonly tag?: string;
        readonly material?: string;
      },
    ): OpReport => rebuild('voxel.offset', 'offset', faces, options),
    /** Replace open faces (default all) by the closed voxel surface their winding number bounds. */
    fillHoles: (
      faces: FaceSelector | undefined,
      options: VoxelFillOptions & {
        readonly label?: string;
        readonly tag?: string;
        readonly material?: string;
      },
    ): OpReport => rebuild('voxel.fillHoles', 'fill', faces, options),
  };
}

export interface ModelBooleanPeer {
  readonly poisoned: ModelingError | undefined;
  readonly editMesh: EditMesh;
  /** @internal */
  _liveRustStore(): RustEditMeshStore | undefined;
}

export interface ModelBooleanHost<P extends ModelBooleanPeer> {
  readonly failed: boolean;
  readonly context: BooleanContext;
  isSelf(peer: P): boolean;
  isPeer(operand: unknown): operand is P;
  liveRustStore(): RustEditMeshStore | undefined;
  swapRustStore(next: RustEditMeshStore): void;
  joinCarrier(
    part: P | Uint8Array,
    mesh: EditMesh | RustEditMeshStore | undefined,
  ): Result<() => void, ModelingError>;
  runRust(
    op: string,
    args: unknown,
    placement: object,
    body: (
      store: RustEditMeshStore,
      attribution: Attribution,
      diagnostics: OpDiagnostic[],
    ) => Result<RoleCounts, ModelingError>,
  ): OpReport;
  runBridge(
    op: string,
    faces: FaceSelector | undefined,
    args: object,
    placement: object,
    body: (
      mesh: EditMesh,
      ids: number[],
      attribution: Attribution,
      diagnostics: OpDiagnostic[],
    ) => Result<RoleCounts, ModelingError>,
  ): OpReport;
}

function executeBooleanBodyOnRust<P extends ModelBooleanPeer>(
  host: ModelBooleanHost<P>,
  store: RustEditMeshStore,
  operation: BooleanOperation,
  operand: P | Uint8Array | FaceSelector,
  options: BooleanOptions,
  attr: Attribution,
  diagnostics: OpDiagnostic[],
): Result<RoleCounts, ModelingError> {
  const ctx = host.context;
  if (operand instanceof Selector) {
    const ids = resolveStoreSelector(store, operand);
    if (!ids.ok) return ids;
    return booleanOnRustStore(
      store,
      undefined,
      operation,
      options,
      attr,
      ctx,
      diagnostics,
      ids.value,
    );
  }
  if (host.isPeer(operand)) {
    if (host.isSelf(operand)) {
      return err(
        modelingError(
          'model-invalid-argument',
          'the operand is another session, an FXEM snapshot or a selection',
          {},
        ),
      );
    }
    if (operand.poisoned !== undefined) return err(poisonedOperand(operand.poisoned));
    const joined = host.joinCarrier(operand, undefined);
    if (!joined.ok) return joined;
    const liveOperand = operand._liveRustStore();
    if (liveOperand !== undefined) {
      const res = booleanOnRustStore(
        store,
        liveOperand,
        operation,
        options,
        attr,
        ctx,
        diagnostics,
      );
      if (res.ok) joined.value();
      return res;
    }
    const synced = syncTsToRust(operand.editMesh);
    if (!synced.ok) return synced;
    try {
      const res = booleanOnRustStore(
        store,
        synced.value,
        operation,
        options,
        attr,
        ctx,
        diagnostics,
      );
      if (res.ok) joined.value();
      return res;
    } finally {
      synced.value.dispose();
    }
  }
  const decoded = decodeOperandToRustStore(operand);
  if (!decoded.ok) return decoded;
  try {
    const joined = host.joinCarrier(operand, decoded.value);
    if (!joined.ok) return joined;
    const res = booleanOnRustStore(
      store,
      decoded.value,
      operation,
      options,
      attr,
      ctx,
      diagnostics,
    );
    if (res.ok) joined.value();
    return res;
  } finally {
    decoded.value.dispose();
  }
}

function executeInjectedNativeBoolean<P extends ModelBooleanPeer>(
  host: ModelBooleanHost<P>,
  op: string,
  described: Record<string, unknown>,
  operation: BooleanOperation,
  operand: P | Uint8Array | FaceSelector,
  options: BooleanOptions,
): OpReport {
  return host.runBridge(
    op,
    undefined,
    { ...described, ...options },
    options,
    (mesh, _ids, attribution, diagnostics) => {
      let target: { readonly mesh: EditMesh } | { readonly faces: readonly number[] };
      let adopt = () => {};
      if (operand instanceof Selector) {
        const ids = (operand as FaceSelector).resolve(mesh);
        if (!ids.ok) return ids;
        target = { faces: ids.value };
      } else if (host.isPeer(operand)) {
        if (host.isSelf(operand)) {
          return err(
            modelingError(
              'model-invalid-argument',
              'the operand is another session, an FXEM snapshot or a selection',
              {},
            ),
          );
        }
        if (operand.poisoned !== undefined) return err(poisonedOperand(operand.poisoned));
        const joined = host.joinCarrier(operand, undefined);
        if (!joined.ok) return joined;
        adopt = joined.value;
        target = { mesh: operand.editMesh };
      } else {
        const decoded = decodeOperand(operand);
        if (!decoded.ok) return decoded;
        const joined = host.joinCarrier(operand, decoded.value);
        if (!joined.ok) return joined;
        adopt = joined.value;
        target = { mesh: decoded.value };
      }
      const combined = booleanOp(
        mesh,
        operation,
        target,
        options,
        attribution,
        host.context,
        diagnostics,
      );
      if (combined.ok) adopt();
      return combined;
    },
  );
}

/** Execute `Model.{union,difference,intersection,splitBy}` directly on live Rust handles. */
export function executeModelBoolean<P extends ModelBooleanPeer>(
  host: ModelBooleanHost<P>,
  operation: BooleanOperation,
  operand: P | Uint8Array | FaceSelector,
  options: BooleanOptions,
): OpReport {
  const op = operation === 'split' ? 'splitBy' : operation;
  const described =
    operand instanceof Selector
      ? { selector: operand.description }
      : host.isPeer(operand)
        ? { operand: 'session' }
        : { operand: `fxem(${operand.length} bytes)` };
  const effectivePolicy = options.compute ?? host.context.policy;
  if (effectivePolicy === 'native' && host.context.native === undefined) {
    return host.runRust(op, { ...described, ...options }, options, () =>
      err(
        modelingError(
          'model-capability-unavailable',
          "a native backend for 'boolean' jobs is installed",
          { kind: 'boolean', policy: 'native' },
          'install the modeling toolchain (forgeax toolchain install modeling), or omit compute / use compute: auto',
        ),
      ),
    );
  }
  if (host.context.native !== undefined && effectivePolicy !== 'ts') {
    return executeInjectedNativeBoolean(host, op, described, operation, operand, options);
  }
  return host.runRust(op, { ...described, ...options }, options, (s, attr, diagnostics) =>
    executeBooleanBodyOnRust(host, s, operation, operand, options, attr, diagnostics),
  );
}
