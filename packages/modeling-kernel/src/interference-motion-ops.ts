import type { ModelingKernelWasmExports } from '@forgeax/modeling-kernel-wasm';
import type {
  RustAnalysisVec3,
  RustDesignedContact,
  RustPairInterferenceResult,
  RustPartSet,
  RustPoseOptions,
  RustPoseReport,
} from './analysis';
import {
  align8,
  allocScratch,
  BinReader,
  BinWriter,
  jsonBlobResult,
  readLastBlobBytes,
  readLastBlobJson,
  requireWasm,
  stageBytes,
  stringifyWithNonFinite,
  textEncoder,
  writeBytes,
} from './ffi-codec';
import { err, KernelError, type KernelResult, ok, readKernelError } from './result';

// ---- Constants (matched with query/interference_motion.rs) ------------------

/** Smallest travel guard a thin wall lowers the spacing to (meters). */
export const RUST_MIN_WALL_TRAVEL = 1e-4;

/** Pair flag bit indicating two parts belong to the same joint (`same(a, b)`). */
export const RUST_PAIR_FLAG_SAME = 1 << 0;

/** Pair flag bit indicating two parts may cross a joint via hardware (`crossing(a, b)`). */
export const RUST_PAIR_FLAG_CROSSING = 1 << 1;

// ---- Public Types -----------------------------------------------------------

export interface RustPartRayHit {
  readonly t: number;
  readonly triangle: number;
  readonly face: number;
}

export interface RustJointTurn {
  readonly angle: number;
  readonly origin: RustAnalysisVec3;
  readonly axis?: RustAnalysisVec3;
}

export interface RustMotionBound {
  readonly linear: number;
  readonly turns: readonly RustJointTurn[];
}

export interface RustPosePairOverride {
  readonly a: number;
  readonly b: number;
  readonly relative: ArrayLike<number>;
}

export interface RustApproachTravelOptions {
  readonly reach?: number;
  readonly maxTravel?: number;
  readonly relative?: ArrayLike<number>;
}

export interface RustNearestPartLink {
  readonly part: number;
  readonly distance: number;
}

export interface RustPartGroupsResult {
  readonly group: Int32Array;
  readonly nearest: ReadonlyMap<number, RustNearestPartLink>;
  readonly touching: readonly (readonly [number, number])[];
}

export interface RustScanPairSpec {
  readonly a: number;
  readonly b: number;
  readonly designedTolerance?: number;
}

export interface RustScanPairState {
  readonly firstUnder: number;
  readonly smallest: number;
}

export interface RustScanSampleInput {
  readonly u: number;
  readonly poses: readonly ArrayLike<number>[];
  readonly relatives?: readonly RustPosePairOverride[];
  readonly activePairs?: readonly number[];
  readonly exact?: boolean;
}

export interface RustScanIntervalItem {
  readonly pairIndex: number;
  readonly partA: number;
  readonly partB: number;
  readonly rel: ArrayLike<number>;
  readonly motionA: RustMotionBound;
  readonly motionB: RustMotionBound;
  readonly checkDips?: boolean;
  readonly d0?: number;
  readonly d1?: number;
  readonly samplePair?: readonly [number, number];
}

export interface RustScanIntervalKeepOptions {
  readonly maxTravel: number;
  readonly clearance?: number;
}

export interface RustScanPathSamplesInput {
  readonly pairs: readonly RustScanPairSpec[];
  readonly samples: readonly RustScanSampleInput[];
  readonly tolerance: number;
  readonly clearance?: number;
  readonly maxTravel?: number;
  readonly suggest?: boolean;
  readonly initialStates?: readonly RustScanPairState[];
  readonly intervals?: readonly (readonly RustScanIntervalItem[])[];
}

export interface RustScanSampleEntry {
  readonly sampleIndex: number;
  readonly pairIndex: number;
  readonly u: number;
  readonly hit: RustPairInterferenceResult | null;
  readonly distance: number;
}

export interface RustScanSampleSummary {
  readonly u: number;
  readonly confirmed: number;
  readonly candidates: number;
  readonly designed: number;
  readonly clearances?: number;
}

export interface RustScanPathSamplesResult {
  readonly entries: readonly RustScanSampleEntry[];
  readonly summaries: readonly RustScanSampleSummary[];
  readonly pairStates: readonly RustScanPairState[];
  readonly intervalKeep: readonly (readonly number[])[];
}

// ---- Low-Level Scratch & Encoding Helpers -----------------------------------

function disposedPartSetError(): KernelResult<never> {
  return err(new KernelError('kernel-invalid-handle', 'handle', 'PartSet has been disposed'));
}

function invalidAffineError(field: string): KernelResult<never> {
  return err(new KernelError('kernel-invalid-value', field, 'affine transforms need 12 numbers'));
}

function stagePayloadAndOutF64(
  wasm: ModelingKernelWasmExports,
  payload: Uint8Array,
): readonly [number, number] {
  const payloadAligned = align8(Math.max(8, payload.byteLength));
  const base = align8(wasm.mk_scratch_ensure(payloadAligned + 16));
  if (payload.byteLength > 0) {
    new Uint8Array(wasm.memory.buffer, base, payload.byteLength).set(payload);
  }
  return [base, base + payloadAligned];
}

function allocOutF64(wasm: ModelingKernelWasmExports): number {
  return align8(wasm.mk_scratch_ensure(16));
}

function readOutF64(wasm: ModelingKernelWasmExports, ptr: number): number {
  return new DataView(wasm.memory.buffer, ptr, 8).getFloat64(0, true);
}

function writeAffine(dv: DataView, off: number, tf: ArrayLike<number>): number {
  for (let i = 0; i < 12; i++) {
    dv.setFloat64(off + i * 8, tf[i] ?? 0, true);
  }
  return off + 96;
}

function writeOverrides(
  dv: DataView,
  off: number,
  overrides: readonly RustPosePairOverride[],
): number {
  for (let i = 0; i < overrides.length; i++) {
    const ov = overrides[i] as RustPosePairOverride;
    dv.setUint32(off, ov.a >>> 0, true);
    dv.setUint32(off + 4, ov.b >>> 0, true);
    off = writeAffine(dv, off + 8, ov.relative);
  }
  return off;
}

function motionBoundBytes(motion: RustMotionBound): number {
  return 16 + motion.turns.length * 64;
}

function writeMotionBound(dv: DataView, off: number, motion: RustMotionBound): number {
  dv.setFloat64(off, motion.linear, true);
  dv.setUint32(off + 8, motion.turns.length >>> 0, true);
  dv.setUint32(off + 12, 0, true);
  off += 16;
  for (let i = 0; i < motion.turns.length; i++) {
    const t = motion.turns[i] as RustJointTurn;
    const axis = t.axis;
    dv.setUint32(off, axis !== undefined ? 1 : 0, true);
    dv.setUint32(off + 4, 0, true);
    dv.setFloat64(off + 8, t.angle, true);
    dv.setFloat64(off + 16, t.origin[0], true);
    dv.setFloat64(off + 24, t.origin[1], true);
    dv.setFloat64(off + 32, t.origin[2], true);
    dv.setFloat64(off + 40, axis !== undefined ? axis[0] : 0, true);
    dv.setFloat64(off + 48, axis !== undefined ? axis[1] : 0, true);
    dv.setFloat64(off + 56, axis !== undefined ? axis[2] : 0, true);
    off += 64;
  }
  return off;
}

function validateAffines(poses: readonly ArrayLike<number>[], field: string): KernelResult<void> {
  for (let i = 0; i < poses.length; i++) {
    if ((poses[i]?.length ?? 0) < 12) {
      return invalidAffineError(field);
    }
  }
  return ok(undefined);
}

function validateOverrides(overrides: readonly RustPosePairOverride[]): KernelResult<void> {
  for (let i = 0; i < overrides.length; i++) {
    if ((overrides[i]?.relative.length ?? 0) < 12) {
      return invalidAffineError('relativeOverrides');
    }
  }
  return ok(undefined);
}

// ---- 1. Nearest Distance, Raycast, Exit Distance, Wall Thickness ------------

/** Distance from `point` to the nearest triangle of part `partIdx` in rest space (`Infinity` if empty). */
export function rustPartNearestDistance(
  partSet: RustPartSet,
  partIdx: number,
  point: RustAnalysisVec3,
): KernelResult<number> {
  if (partSet.isDisposed) return disposedPartSetError();
  const wasm = partSet.wasm;
  const outPtr = allocOutF64(wasm);
  const status = wasm.mk_part_set_nearest_distance(
    partSet.rawHandle,
    partIdx >>> 0,
    point[0],
    point[1],
    point[2],
    outPtr,
  );
  if (status < 0) return err(readKernelError(wasm));
  return ok(readOutF64(wasm, outPtr));
}

/** BVH raycast against part `partIdx` (rest space) beyond `CONTACT_DISTANCE` up to `maxT`. */
export function rustPartRayHit(
  partSet: RustPartSet,
  partIdx: number,
  origin: RustAnalysisVec3,
  dir: RustAnalysisVec3,
  maxT: number = Number.POSITIVE_INFINITY,
): KernelResult<RustPartRayHit | null> {
  if (partSet.isDisposed) return disposedPartSetError();
  const wasm = partSet.wasm;
  const status = wasm.mk_part_set_ray_hit(
    partSet.rawHandle,
    partIdx >>> 0,
    origin[0],
    origin[1],
    origin[2],
    dir[0],
    dir[1],
    dir[2],
    maxT,
  );
  return jsonBlobResult<RustPartRayHit | null>(wasm, status);
}

/** Distance along `dir` from `origin` to part `partIdx`'s surface beyond `CONTACT_DISTANCE`. */
export function rustPartExitDistance(
  partSet: RustPartSet,
  partIdx: number,
  origin: RustAnalysisVec3,
  dir: RustAnalysisVec3,
): KernelResult<number> {
  if (partSet.isDisposed) return disposedPartSetError();
  const wasm = partSet.wasm;
  const outPtr = allocOutF64(wasm);
  const status = wasm.mk_part_set_exit_distance(
    partSet.rawHandle,
    partIdx >>> 0,
    origin[0],
    origin[1],
    origin[2],
    dir[0],
    dir[1],
    dir[2],
    outPtr,
  );
  if (status < 0) return err(readKernelError(wasm));
  return ok(readOutF64(wasm, outPtr));
}

/** Lazy memoized thinnest wall of closed part `partIdx` under BVH node `nodeIdx` (default root `0`). */
export function rustPartWallThickness(
  partSet: RustPartSet,
  partIdx: number,
  nodeIdx?: number,
): KernelResult<number> {
  if (partSet.isDisposed) return disposedPartSetError();
  const wasm = partSet.wasm;
  const outPtr = allocOutF64(wasm);
  const status = wasm.mk_part_set_wall_thickness(
    partSet.rawHandle,
    partIdx >>> 0,
    nodeIdx === undefined ? -1 : nodeIdx | 0,
    outPtr,
  );
  if (status < 0) return err(readKernelError(wasm));
  return ok(readOutF64(wasm, outPtr));
}

// ---- 2. Approach Travel -----------------------------------------------------

/** BVH conservative-advancement approach travel between parts `partA` and `partB`. */
export function rustPartApproachTravel(
  partSet: RustPartSet,
  partA: number,
  poseA: ArrayLike<number>,
  partB: number,
  poseB: ArrayLike<number>,
  motionA: RustMotionBound,
  motionB: RustMotionBound,
  options: RustApproachTravelOptions = {},
): KernelResult<number> {
  if (partSet.isDisposed) return disposedPartSetError();
  if (poseA.length < 12 || poseB.length < 12) return invalidAffineError('pose');
  const hasRelative = options.relative !== undefined;
  if (hasRelative && (options.relative?.length ?? 0) < 12) return invalidAffineError('relative');
  const hasMaxTravel = options.maxTravel !== undefined;

  const totalBytes =
    24 + (hasRelative ? 3 : 2) * 96 + motionBoundBytes(motionA) + motionBoundBytes(motionB);
  const packet = new Uint8Array(totalBytes);
  const dv = new DataView(packet.buffer);
  packet[0] = (hasRelative ? 1 : 0) | (hasMaxTravel ? 2 : 0);
  dv.setFloat64(8, options.reach ?? 0, true);
  dv.setFloat64(16, options.maxTravel ?? 0, true);
  let off = 24;
  off = writeAffine(dv, off, poseA);
  off = writeAffine(dv, off, poseB);
  if (hasRelative && options.relative !== undefined) {
    off = writeAffine(dv, off, options.relative);
  }
  off = writeMotionBound(dv, off, motionA);
  writeMotionBound(dv, off, motionB);

  const wasm = partSet.wasm;
  const [payloadPtr, outPtr] = stagePayloadAndOutF64(wasm, packet);
  const status = wasm.mk_part_set_approach_travel(
    partSet.rawHandle,
    partA >>> 0,
    partB >>> 0,
    payloadPtr,
    packet.byteLength,
    outPtr,
  );
  if (status < 0) return err(readKernelError(wasm));
  return ok(readOutF64(wasm, outPtr));
}

// ---- 3. Broadphase Overlap, Test Pose, Part Groups --------------------------

/** Pairs `[a, b]` (`a < b`) whose transformed root boxes overlap. */
export function rustPartSetOverlappingPairs(
  partSet: RustPartSet,
  poses: readonly ArrayLike<number>[],
  padEach = 0,
  pairPad = 0,
): KernelResult<readonly (readonly [number, number])[]> {
  if (partSet.isDisposed) return disposedPartSetError();
  const valid = validateAffines(poses, 'poses');
  if (!valid.ok) return valid;

  const totalBytes = 24 + poses.length * 96;
  const packet = new Uint8Array(totalBytes);
  const dv = new DataView(packet.buffer);
  dv.setUint32(0, poses.length >>> 0, true);
  dv.setUint32(4, 0, true);
  dv.setFloat64(8, padEach, true);
  dv.setFloat64(16, pairPad, true);
  let off = 24;
  for (let i = 0; i < poses.length; i++) {
    off = writeAffine(dv, off, poses[i] as ArrayLike<number>);
  }

  const wasm = partSet.wasm;
  const ptr = stageBytes(wasm, packet);
  const status = wasm.mk_part_set_overlapping_pairs(partSet.rawHandle, ptr, packet.byteLength);
  if (status < 0) return err(readKernelError(wasm));

  const blob = readLastBlobBytes(wasm);
  const outDv = new DataView(blob.buffer, blob.byteOffset, blob.byteLength);
  const count = outDv.getUint32(0, true);
  const pairs: [number, number][] = new Array(count);
  for (let i = 0; i < count; i++) {
    pairs[i] = [outDv.getUint32(4 + i * 8, true), outDv.getUint32(8 + i * 8, true)];
  }
  return ok(pairs);
}

/** Test every part pair at one rigid pose with optional per-pair relative transform overrides. */
export function rustPartSetTestPose(
  partSet: RustPartSet,
  poses: readonly ArrayLike<number>[],
  contacts: readonly RustDesignedContact[] = [],
  options: RustPoseOptions = {},
  relativeOverrides: readonly RustPosePairOverride[] = [],
): KernelResult<RustPoseReport> {
  if (partSet.isDisposed) return disposedPartSetError();
  const validPoses = validateAffines(poses, 'poses');
  if (!validPoses.ok) return validPoses;
  const validOv = validateOverrides(relativeOverrides);
  if (!validOv.ok) return validOv;

  const jsonBytes = textEncoder.encode(stringifyWithNonFinite({ contacts, options }));
  const totalBytes = 16 + poses.length * 96 + relativeOverrides.length * 104 + jsonBytes.byteLength;
  const packet = new Uint8Array(totalBytes);
  const dv = new DataView(packet.buffer);
  dv.setUint32(0, poses.length >>> 0, true);
  dv.setUint32(4, relativeOverrides.length >>> 0, true);
  dv.setUint32(8, jsonBytes.byteLength >>> 0, true);
  dv.setUint32(12, 0, true);
  let off = 16;
  for (let i = 0; i < poses.length; i++) {
    off = writeAffine(dv, off, poses[i] as ArrayLike<number>);
  }
  off = writeOverrides(dv, off, relativeOverrides);
  packet.set(jsonBytes, off);

  const wasm = partSet.wasm;
  const ptr = stageBytes(wasm, packet);
  const status = wasm.mk_part_set_test_pose(partSet.rawHandle, ptr, packet.byteLength);
  return jsonBlobResult<RustPoseReport>(wasm, status);
}

/** UnionFind contact groups and nearest-part links matching `interference.ts:partGroups`. */
export function rustPartSetPartGroups(
  partSet: RustPartSet,
  poses: readonly ArrayLike<number>[],
  pairFlags: Uint8Array,
  seeds: readonly number[],
  gap: number,
  relativeOverrides: readonly RustPosePairOverride[] = [],
): KernelResult<RustPartGroupsResult> {
  if (partSet.isDisposed) return disposedPartSetError();
  const validPoses = validateAffines(poses, 'poses');
  if (!validPoses.ok) return validPoses;
  const validOv = validateOverrides(relativeOverrides);
  if (!validOv.ok) return validOv;

  const totalBytes =
    24 +
    poses.length * 96 +
    seeds.length * 4 +
    relativeOverrides.length * 104 +
    pairFlags.byteLength;
  const packet = new Uint8Array(totalBytes);
  const dv = new DataView(packet.buffer);
  dv.setUint32(0, poses.length >>> 0, true);
  dv.setUint32(4, seeds.length >>> 0, true);
  dv.setUint32(8, relativeOverrides.length >>> 0, true);
  dv.setUint32(12, pairFlags.byteLength >>> 0, true);
  dv.setFloat64(16, gap, true);
  let off = 24;
  for (let i = 0; i < poses.length; i++) {
    off = writeAffine(dv, off, poses[i] as ArrayLike<number>);
  }
  for (let i = 0; i < seeds.length; i++) {
    dv.setUint32(off, (seeds[i] ?? 0) >>> 0, true);
    off += 4;
  }
  off = writeOverrides(dv, off, relativeOverrides);
  packet.set(pairFlags, off);

  const wasm = partSet.wasm;
  const ptr = stageBytes(wasm, packet);
  const status = wasm.mk_part_set_part_groups(partSet.rawHandle, ptr, packet.byteLength);
  if (status < 0) return err(readKernelError(wasm));

  const raw = readLastBlobJson<{
    readonly group: readonly number[];
    readonly nearest: readonly (readonly [number, RustNearestPartLink])[];
    readonly touching: readonly (readonly [number, number])[];
  }>(wasm);
  const nearest = new Map<number, RustNearestPartLink>();
  for (const [idx, link] of raw.nearest) {
    nearest.set(idx, link);
  }
  return ok({
    group: Int32Array.from(raw.group),
    nearest,
    touching: raw.touching,
  });
}

// ---- 4. Scan Path Helpers ---------------------------------------------------

function intervalKeepItemBytes(item: RustScanIntervalItem): number {
  return 128 + motionBoundBytes(item.motionA) + motionBoundBytes(item.motionB);
}

function writeIntervalKeepItem(dv: DataView, off: number, item: RustScanIntervalItem): number {
  dv.setUint32(off, item.pairIndex >>> 0, true);
  dv.setUint32(off + 4, item.partA >>> 0, true);
  dv.setUint32(off + 8, item.partB >>> 0, true);
  dv.setUint32(off + 12, item.checkDips ? 1 : 0, true);
  dv.setFloat64(off + 16, item.d0 ?? 0, true);
  dv.setFloat64(off + 24, item.d1 ?? 0, true);
  off = writeAffine(dv, off + 32, item.rel);
  off = writeMotionBound(dv, off, item.motionA);
  return writeMotionBound(dv, off, item.motionB);
}

/** Batch interval subdivision filter matching `interference.ts:scanPath`. */
export function rustPartSetScanIntervalKeep(
  partSet: RustPartSet,
  items: readonly RustScanIntervalItem[],
  options: RustScanIntervalKeepOptions,
): KernelResult<readonly number[]> {
  if (partSet.isDisposed) return disposedPartSetError();
  let totalBytes = 32;
  for (let i = 0; i < items.length; i++) {
    const item = items[i] as RustScanIntervalItem;
    if (item.rel.length < 12) return invalidAffineError('items.rel');
    totalBytes += intervalKeepItemBytes(item);
  }

  const packet = new Uint8Array(totalBytes);
  const dv = new DataView(packet.buffer);
  packet[0] = options.clearance !== undefined ? 1 : 0;
  dv.setFloat64(8, options.maxTravel, true);
  dv.setFloat64(16, options.clearance ?? 0, true);
  dv.setUint32(24, items.length >>> 0, true);
  dv.setUint32(28, 0, true);
  let off = 32;
  for (let i = 0; i < items.length; i++) {
    off = writeIntervalKeepItem(dv, off, items[i] as RustScanIntervalItem);
  }

  const wasm = partSet.wasm;
  const ptr = stageBytes(wasm, packet);
  const status = wasm.mk_part_set_scan_interval_keep(partSet.rawHandle, ptr, packet.byteLength);
  if (status < 0) return err(readKernelError(wasm));

  const blob = readLastBlobBytes(wasm);
  const outDv = new DataView(blob.buffer, blob.byteOffset, blob.byteLength);
  const count = outDv.getUint32(0, true);
  const keep: number[] = new Array(count);
  for (let i = 0; i < count; i++) {
    keep[i] = outDv.getUint32(4 + i * 4, true);
  }
  return ok(keep);
}

function scanSampleBytes(sample: RustScanSampleInput): number {
  return (
    24 +
    sample.poses.length * 96 +
    (sample.relatives?.length ?? 0) * 104 +
    (sample.activePairs?.length ?? 0) * 4
  );
}

function scanIntervalItemBytes(item: RustScanIntervalItem): number {
  return 136 + motionBoundBytes(item.motionA) + motionBoundBytes(item.motionB);
}

function validateScanInput(input: RustScanPathSamplesInput): KernelResult<number> {
  const hasStates =
    input.initialStates !== undefined && input.initialStates.length === input.pairs.length;
  let total = 40 + input.pairs.length * 24 + (hasStates ? input.pairs.length * 16 : 0);
  for (const sample of input.samples) {
    const vp = validateAffines(sample.poses, 'samples.poses');
    if (!vp.ok) return vp;
    if (sample.relatives !== undefined) {
      const vo = validateOverrides(sample.relatives);
      if (!vo.ok) return vo;
    }
    total += scanSampleBytes(sample);
  }
  for (const group of input.intervals ?? []) {
    total += 8;
    for (const item of group) {
      if (item.rel.length < 12) return invalidAffineError('intervals.rel');
      total += scanIntervalItemBytes(item);
    }
  }
  return ok(total);
}

function writeScanSample(dv: DataView, off: number, sample: RustScanSampleInput): number {
  const relatives = sample.relatives ?? [];
  const active = sample.activePairs ?? [];
  dv.setFloat64(off, sample.u, true);
  dv.setUint32(off + 8, sample.poses.length >>> 0, true);
  dv.setUint32(off + 12, relatives.length >>> 0, true);
  dv.setUint32(off + 16, active.length >>> 0, true);
  dv.setUint32(off + 20, sample.exact ? 1 : 0, true);
  off += 24;
  for (const pose of sample.poses) {
    off = writeAffine(dv, off, pose);
  }
  off = writeOverrides(dv, off, relatives);
  for (const idx of active) {
    dv.setUint32(off, idx >>> 0, true);
    off += 4;
  }
  return off;
}

function writeScanIntervalItem(dv: DataView, off: number, item: RustScanIntervalItem): number {
  const hasSamplePair = item.samplePair !== undefined;
  const flags = (item.checkDips ? 1 : 0) | (hasSamplePair ? 2 : 0);
  dv.setUint32(off, item.pairIndex >>> 0, true);
  dv.setUint32(off + 4, item.partA >>> 0, true);
  dv.setUint32(off + 8, item.partB >>> 0, true);
  dv.setUint32(off + 12, flags, true);
  dv.setUint32(off + 16, hasSamplePair ? item.samplePair[0] >>> 0 : 0, true);
  dv.setUint32(off + 20, hasSamplePair ? item.samplePair[1] >>> 0 : 0, true);
  dv.setFloat64(off + 24, item.d0 ?? 0, true);
  dv.setFloat64(off + 32, item.d1 ?? 0, true);
  off = writeAffine(dv, off + 40, item.rel);
  off = writeMotionBound(dv, off, item.motionA);
  return writeMotionBound(dv, off, item.motionB);
}

function writeScanPairs(
  packet: Uint8Array,
  dv: DataView,
  startOff: number,
  pairs: readonly RustScanPairSpec[],
): number {
  let off = startOff;
  for (const pair of pairs) {
    dv.setUint32(off, pair.a >>> 0, true);
    dv.setUint32(off + 4, pair.b >>> 0, true);
    packet[off + 8] = pair.designedTolerance !== undefined ? 1 : 0;
    dv.setFloat64(off + 16, pair.designedTolerance ?? 0, true);
    off += 24;
  }
  return off;
}

function writeScanIntervalGroups(
  dv: DataView,
  startOff: number,
  intervals: readonly (readonly RustScanIntervalItem[])[],
): number {
  let off = startOff;
  for (const group of intervals) {
    dv.setUint32(off, group.length >>> 0, true);
    dv.setUint32(off + 4, 0, true);
    off += 8;
    for (const item of group) {
      off = writeScanIntervalItem(dv, off, item);
    }
  }
  return off;
}

function encodeScanPathPacket(input: RustScanPathSamplesInput, byteLength: number): Uint8Array {
  const intervals = input.intervals ?? [];
  const hasClearance = input.clearance !== undefined;
  const hasMaxTravel = input.maxTravel !== undefined;
  const suggest = input.suggest ?? true;
  const initialStates =
    input.initialStates !== undefined && input.initialStates.length === input.pairs.length
      ? input.initialStates
      : undefined;

  const packet = new Uint8Array(byteLength);
  const dv = new DataView(packet.buffer);
  packet[0] =
    (hasClearance ? 1 : 0) |
    (hasMaxTravel ? 2 : 0) |
    (suggest ? 4 : 0) |
    (initialStates !== undefined ? 8 : 0);
  dv.setUint32(4, input.pairs.length >>> 0, true);
  dv.setUint32(8, input.samples.length >>> 0, true);
  dv.setUint32(12, intervals.length >>> 0, true);
  dv.setFloat64(16, input.tolerance, true);
  dv.setFloat64(24, input.clearance ?? 0, true);
  dv.setFloat64(32, input.maxTravel ?? 0, true);

  let off = writeScanPairs(packet, dv, 40, input.pairs);
  if (initialStates !== undefined) {
    for (const st of initialStates) {
      dv.setFloat64(off, st.firstUnder, true);
      dv.setFloat64(off + 8, st.smallest, true);
      off += 16;
    }
  }
  for (const sample of input.samples) {
    off = writeScanSample(dv, off, sample);
  }
  writeScanIntervalGroups(dv, off, intervals);
  return packet;
}

/** Batch scan-path sample evaluation (interference, clearance distance, and optional interval keep). */
export function rustPartSetScanPathSamples(
  partSet: RustPartSet,
  input: RustScanPathSamplesInput,
): KernelResult<RustScanPathSamplesResult> {
  if (partSet.isDisposed) return disposedPartSetError();
  const sizeRes = validateScanInput(input);
  if (!sizeRes.ok) return sizeRes;

  const packet = encodeScanPathPacket(input, sizeRes.value);
  const wasm = partSet.wasm;
  const ptr = stageBytes(wasm, packet);
  const status = wasm.mk_part_set_scan_path_samples(partSet.rawHandle, ptr, packet.byteLength);
  return jsonBlobResult<RustScanPathSamplesResult>(wasm, status);
}

// ---- 5. Motion-Space Occupancy, Sorted Overlap & FXEM Directed Hausdorff ----

export type RustMotionOccupyOutcome =
  | { readonly ok: true; readonly keys: Float64Array }
  | { readonly ok: false; readonly outOfRangeCell: readonly [number, number, number] };

export interface RustMotionOverlapResult {
  readonly count: number;
  readonly volume: number;
  readonly bounds: readonly [[number, number, number], [number, number, number]] | null;
  readonly centroid: [number, number, number] | null;
  readonly keys?: Float64Array;
}

export interface RustFxemDirectedHausdorffResult {
  readonly ab: number;
  readonly ba: number;
  readonly sampledAb: boolean;
  readonly sampledBa: boolean;
}

function missingMotionExportError(name: string): KernelResult<never> {
  return err(
    new KernelError(
      'kernel-capability-unavailable',
      name,
      `bundled WASM does not export ${name}; rebuild WASM first`,
    ),
  );
}

function encodeF64KeysBytes(keys: Float64Array | readonly number[]): Uint8Array {
  if (keys instanceof Float64Array) {
    return new Uint8Array(keys.buffer, keys.byteOffset, keys.byteLength);
  }
  const f64 = Float64Array.from(keys);
  return new Uint8Array(f64.buffer);
}

/**
 * Mark every lattice cell occupied by an FXSD signed distance grid across rigid `poses`.
 * Returns sorted cell keys (exact 51-bit integers in `Float64Array`) or the out-of-range cell.
 */
export function rustMotionOccupyPoses(
  fxsdBytes: Uint8Array,
  boxMin: RustAnalysisVec3,
  boxMax: RustAnalysisVec3,
  voxel: number,
  reach: number,
  closed: boolean,
  poses: readonly ArrayLike<number>[],
): KernelResult<RustMotionOccupyOutcome> {
  const valid = validateAffines(poses, 'poses');
  if (!valid.ok) return valid;
  const wasm = requireWasm();
  if (wasm instanceof KernelError) return err(wasm);
  const fn = wasm.mk_motion_occupy_poses;
  if (typeof fn !== 'function') return missingMotionExportError('mk_motion_occupy_poses');

  const w = new BinWriter(80 + poses.length * 96 + fxsdBytes.byteLength);
  w.u32(fxsdBytes.byteLength >>> 0);
  w.u32(poses.length >>> 0);
  w.u32(closed ? 1 : 0);
  w.u32(0);
  w.p3(boxMin);
  w.p3(boxMax);
  w.f64(voxel);
  w.f64(reach);
  for (let i = 0; i < poses.length; i++) {
    const pose = poses[i] as ArrayLike<number>;
    for (let k = 0; k < 12; k++) w.f64(pose[k] ?? 0);
  }
  w.bytes(fxsdBytes);
  const packet = w.finish();
  const ptr = stageBytes(wasm, packet);
  const status = fn(ptr, packet.byteLength);
  if (status < 0) return err(readKernelError(wasm));
  const r = new BinReader(readLastBlobBytes(wasm));
  if (status === 1) {
    return ok({ ok: false, outOfRangeCell: [r.i32(), r.i32(), r.i32()] });
  }
  const count = r.u32();
  r.skip(4);
  const keys = new Float64Array(count);
  for (let i = 0; i < count; i++) keys[i] = r.f64();
  return ok({ ok: true, keys });
}

/**
 * Linear two-pointer overlap between two sorted cell-key arrays (`Float64Array` or number array).
 */
export function rustMotionOverlapSorted(
  a: Float64Array | readonly number[],
  b: Float64Array | readonly number[],
  voxel: number,
  includeKeys = false,
): KernelResult<RustMotionOverlapResult> {
  const wasm = requireWasm();
  if (wasm instanceof KernelError) return err(wasm);
  const fn = wasm.mk_motion_overlap_sorted;
  if (typeof fn !== 'function') return missingMotionExportError('mk_motion_overlap_sorted');

  const rawA = encodeF64KeysBytes(a);
  const rawB = encodeF64KeysBytes(b);
  const bytesA = rawA.buffer === wasm.memory.buffer ? rawA.slice() : rawA;
  const bytesB = rawB.buffer === wasm.memory.buffer ? rawB.slice() : rawB;
  const alignedA = align8(Math.max(8, bytesA.byteLength));
  const base = allocScratch(wasm, alignedA + Math.max(8, bytesB.byteLength));
  const ptrA = bytesA.byteLength > 0 ? base : 0;
  const ptrB = bytesB.byteLength > 0 ? base + alignedA : 0;
  writeBytes(wasm, ptrA, bytesA);
  writeBytes(wasm, ptrB, bytesB);

  const status = fn(ptrA, a.length >>> 0, ptrB, b.length >>> 0, voxel, includeKeys ? 1 : 0);
  if (status < 0) return err(readKernelError(wasm));
  const r = new BinReader(readLastBlobBytes(wasm));
  const count = r.u32();
  const hasBounds = r.u32() !== 0;
  const volume = r.f64();
  const minB = r.p3();
  const maxB = r.p3();
  const centroidVal = r.p3();
  const bounds: readonly [[number, number, number], [number, number, number]] | null = hasBounds
    ? [minB, maxB]
    : null;
  const centroid: [number, number, number] | null = hasBounds ? centroidVal : null;
  if (!includeKeys) {
    return ok({ count, volume, bounds, centroid });
  }
  const keys = new Float64Array(count);
  for (let i = 0; i < count; i++) keys[i] = r.f64();
  return ok({ count, volume, bounds, centroid, keys });
}

/**
 * Compute directed Hausdorff distances `(ab, ba)` between two FXEM snapshots using `TriangleBvh`.
 */
export function rustFxemDirectedHausdorff(
  fxemA: Uint8Array,
  fxemB: Uint8Array,
  work: number,
): KernelResult<RustFxemDirectedHausdorffResult> {
  const wasm = requireWasm();
  if (wasm instanceof KernelError) return err(wasm);
  const fn = wasm.mk_fxem_directed_hausdorff;
  if (typeof fn !== 'function') return missingMotionExportError('mk_fxem_directed_hausdorff');

  const srcA = fxemA.buffer === wasm.memory.buffer ? fxemA.slice() : fxemA;
  const srcB = fxemB.buffer === wasm.memory.buffer ? fxemB.slice() : fxemB;
  const alignedA = align8(Math.max(8, srcA.byteLength));
  const alignedB = align8(Math.max(8, srcB.byteLength));
  const base = allocScratch(wasm, alignedA + alignedB + 24);
  const ptrA = srcA.byteLength > 0 ? base : 0;
  const ptrB = srcB.byteLength > 0 ? base + alignedA : 0;
  const outPtr = base + alignedA + alignedB;
  writeBytes(wasm, ptrA, srcA);
  writeBytes(wasm, ptrB, srcB);

  const status = fn(ptrA, fxemA.byteLength >>> 0, ptrB, fxemB.byteLength >>> 0, work, outPtr);
  if (status < 0) return err(readKernelError(wasm));
  const dv = new DataView(wasm.memory.buffer, outPtr, 24);
  return ok({
    ab: dv.getFloat64(0, true),
    ba: dv.getFloat64(8, true),
    sampledAb: dv.getUint32(16, true) !== 0,
    sampledBa: dv.getUint32(20, true) !== 0,
  });
}
