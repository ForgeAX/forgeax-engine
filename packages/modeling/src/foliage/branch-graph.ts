// @forgeax/engine-geometry - Pure deterministic hierarchical branching skeleton
// and anchor stream, plus sweep-based mesh realization.
//
// Zero species presets: consumers compose arbitrary multi-level branching
// structures, anchor attachment frames, and swept geometry cleanly on top.

import { GeometryBatcher, geometryError, type Vec3Point } from '@forgeax/engine-geometry';
import { type AssetError, err, type MeshAsset, ok, type Result } from '@forgeax/engine-types';
import { cos, hypot2, hypot3, pow, sin } from '../dmath';
import {
  basisToQuaternion,
  buildAlignedBasis,
  composeBasisMat4,
  resolveTransformScale,
} from './frame-arrays';
import { displaceGeometry } from './mesh-ops-ext';
import { createSweepGeometry } from './sweep-internal';
import { cross, dot, normalizeVec, sub } from './vec-math';

const GOLDEN_ANGLE_RAD = Math.PI * (3 - Math.sqrt(5));
const EPSILON = 1e-8;

/** Azimuthal distribution mode for sibling branches around their parent tangent. */
export type BranchRollMode = 'phyllotaxis' | 'whorl' | 'random' | 'dichotomous' | 'bilateral';

/** Specification for one hierarchy level of a branching skeleton. */
export interface BranchLevelSpec {
  /** Nominal branch length in meters (finite, `> 0`). */
  readonly length: number;
  /** Optional scale multiplier evaluated at parent spawn ratio `parentT in [0, 1]` (must return finite `> 0`). */
  readonly lengthScaleFn?: (parentT: number) => number;
  /** Optional fractional length variance in `[0, 1)` (default `0`). */
  readonly lengthVariance?: number;
  /** Nominal base radius at `t = 0` in meters (finite, `> 0`). */
  readonly radiusStart: number;
  /** Nominal tip radius at `t = 1` in meters (finite, `>= 0`). */
  readonly radiusEnd: number;
  /** Area-preservation exponent capping child start radius against parent radius at spawn `t` (`> 0`, default `2.5`). */
  readonly daVinciExponent?: number;
  /** Number of branches spawned per parent (or root stems on level 0; integer `>= 1`). */
  readonly count: number;
  /** Pitch angle range `[minRad, maxRad]` relative to parent tangent (or `initialDirection` on level 0). */
  readonly pitchRange: readonly [number, number];
  /** Optional per-`parentT` pitch angle range override returning `[minRad, maxRad]` with `min <= max`. */
  readonly pitchRangeFn?: (parentT: number) => readonly [number, number];
  /** Azimuthal roll distribution around parent tangent (default `'phyllotaxis'`). */
  readonly rollMode?: BranchRollMode;
  /** Optional branches per discrete whorl ring when `rollMode === 'whorl'` (integer `>= 1`). */
  readonly whorlSize?: number;
  /** Optional world-space directional bend vector (e.g. gravity or phototropism). */
  readonly tropism?: readonly [number, number, number];
  /** Multi-segment angular wander strength in radians (`>= 0`, default `0`). */
  readonly gnarl?: number;
  /** Start ratio along parent branch in `[0, 1]` where children begin spawning (default `0.25`). */
  readonly startRatio?: number;
  /** End ratio along parent branch in `[0, 1]` where children stop spawning (default `0.95`). */
  readonly endRatio?: number;
  /** Number of growth segments per branch (control points = `segments + 1`, integer `>= 1`, default `4`). */
  readonly segments?: number;
  /** Whether branches at this level emit anchors (default `true` on deepest level, `false` otherwise). */
  readonly emitAnchors?: boolean;
  /** Number of anchors emitted per branch when `emitAnchors` is active (integer `>= 1`, default `1` at tip). */
  readonly anchorsPerBranch?: number;
  /** Start ratio along branch in `[0, 1]` when `anchorsPerBranch > 1` (default `0.35`). */
  readonly anchorStartRatio?: number;
}

/** Input specification for `generateBranchSkeleton`. */
export interface BranchSkeletonSpec {
  /** Deterministic PRNG seed (default `1`). */
  readonly seed?: number;
  /** World-space origin for root branches (default `[0, 0, 0]`). */
  readonly origin?: readonly [number, number, number];
  /** Initial growth direction for level 0 (default `[0, 1, 0]`). */
  readonly initialDirection?: readonly [number, number, number];
  /** Optional authored control polyline for level 0 instead of growing from `origin + initialDirection`. */
  readonly rootPath?: readonly Vec3Point[];
  /** Optional minimum world-Y floor clamping grown branch points above `minY` (e.g. `0` for weeping/creeping flora). */
  readonly minY?: number;
  /** One or more hierarchical branch level specifications. */
  readonly levels: readonly BranchLevelSpec[];
}

/** One realized branch polyline and radius profile inside a `BranchSkeleton`. */
export interface BranchSegment {
  readonly id: number;
  readonly parentId: number | null;
  readonly level: number;
  readonly points: readonly Vec3Point[];
  readonly radiusStart: number;
  readonly radiusEnd: number;
  readonly radiusFn?: (t: number) => number;
}

/** An orthonormal attachment frame emitted along a branch for consumer geometry or instancing. */
export interface BranchAnchor {
  readonly position: readonly [number, number, number];
  readonly tangent: readonly [number, number, number];
  readonly normal: readonly [number, number, number];
  readonly binormal: readonly [number, number, number];
  readonly level: number;
  readonly radius: number;
  /** Normalized `[-1, 1]` position within the anchor cloud AABB. */
  readonly normalizedCrownPos: readonly [number, number, number];
}

/** Tight spatial envelope of a `BranchSkeleton`. */
export interface BranchSkeletonBounds {
  readonly min: readonly [number, number, number];
  readonly max: readonly [number, number, number];
  readonly center: readonly [number, number, number];
  readonly radius: number;
}

/** Options for converting a `BranchAnchor` into a 4x4 matrix or TRS transform. */
export interface BranchAnchorTransformOptions {
  /** Uniform or per-axis `[sx, sy, sz]` scale (default `1`). */
  readonly scale?: number | readonly [number, number, number];
  /** Local axis aligned to `anchor.tangent`: `'y'` (default, matches `createRibbonGeometry`) or `'z'`. */
  readonly alignAxis?: 'y' | 'z';
  /** Optional world-space up hint `[x, y, z]` overriding anchor secondary orientation (pole-singularity guarded). */
  readonly upHint?: readonly [number, number, number];
  /** Optional roll angle in radians around the aligned axis (default `0`). */
  readonly rollRad?: number;
}

/** Position, unit quaternion `[x, y, z, w]`, and scale derived from a `BranchAnchor`. */
export interface BranchAnchorTrs {
  readonly position: readonly [number, number, number];
  readonly rotation: readonly [number, number, number, number];
  readonly scale: readonly [number, number, number];
}

/** Pure data output of `generateBranchSkeleton`. */
export interface BranchSkeleton {
  readonly branches: readonly BranchSegment[];
  readonly anchors: readonly BranchAnchor[];
  readonly bounds: BranchSkeletonBounds;
}

/** Options for `buildBranchSkeletonGeometry`. */
export interface BranchSkeletonGeometryOptions {
  /** Radial ring segments per branch (constant `>= 3` or `(level) => number`, default `(level) => Math.max(4, 10 - level * 2)`). */
  readonly radialSegments?: number | ((level: number) => number);
  /** Resample branch control points with Catmull-Rom splines (default `true`). */
  readonly catmullRom?: boolean;
  /** Optional Catmull-Rom tubular segment count (constant `>= 2` or `(level, controlSegments) => number`) forwarded to `createSweepGeometry`. */
  readonly tubularSegments?: number | ((level: number, controlSegments: number) => number);
  /** When `true`, snaps level-0 base-ring vertices dipping below `branch.points[0][1]` flush to that base plane (default `false`). */
  readonly flatBase?: boolean;
  /** Optional base flare multiplier (`>= 1`) applied near `t = 0` of level 0 branches (default `1`). */
  readonly rootFlare?: number;
  /** Optional base collar flare multiplier (`>= 1`) applied near `t = 0` of child branches (`level >= 1`, default `1`). */
  readonly collarFlare?: number;
  /** Optional angular radius multiplier `(t, theta, level) => number` forwarded to `createSweepGeometry`. */
  readonly radialModulation?: (t: number, theta: number, level: number) => number;
  /** Positive UV scale multiplier forwarded to `createSweepGeometry` (default `1`). */
  readonly uvScale?: number;
  /** Whether open branch tube ends are capped (default `true`). */
  readonly capped?: boolean;
}

interface PolylineFrame {
  readonly position: Vec3Point;
  readonly tangent: Vec3Point;
  readonly normal: Vec3Point;
  readonly binormal: Vec3Point;
}

interface RawAnchor {
  readonly position: Vec3Point;
  readonly tangent: Vec3Point;
  readonly normal: Vec3Point;
  readonly binormal: Vec3Point;
  readonly level: number;
  readonly radius: number;
}

function createMulberry32(seed: number): () => number {
  let state = Math.trunc(seed) >>> 0 || 1;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function isFiniteTriple(
  value: readonly number[] | undefined,
): value is readonly [number, number, number] {
  return (
    value !== undefined &&
    value.length === 3 &&
    Number.isFinite(value[0]) &&
    Number.isFinite(value[1]) &&
    Number.isFinite(value[2])
  );
}

function orthonormalFrame(
  tangent: Vec3Point,
  prevNormal?: Vec3Point,
): {
  readonly normal: Vec3Point;
  readonly binormal: Vec3Point;
} {
  if (prevNormal !== undefined) {
    const d = dot(prevNormal, tangent);
    const px = prevNormal[0] - d * tangent[0];
    const py = prevNormal[1] - d * tangent[1];
    const pz = prevNormal[2] - d * tangent[2];
    const pLen = hypot3(px, py, pz);
    if (pLen > 1e-6) {
      const normal: Vec3Point = [px / pLen, py / pLen, pz / pLen];
      return { normal, binormal: normalizeVec(cross(tangent, normal)) };
    }
  }
  const ref: Vec3Point = Math.abs(tangent[1]) < 0.95 ? [0, 1, 0] : [1, 0, 0];
  const normal = normalizeVec(cross(tangent, ref));
  const binormal = normalizeVec(cross(tangent, normal));
  return { normal, binormal };
}

function isFinitePositive(value: number): boolean {
  return Number.isFinite(value) && value > 0;
}

function isFiniteRange(value: number, min: number, max: number): boolean {
  return Number.isFinite(value) && value >= min && value <= max;
}

function isPositiveInt(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 1;
}

function validateLevelOrientation(
  level: BranchLevelSpec,
  fieldPrefix: string,
): Result<void, AssetError> {
  const op = 'generateBranchSkeleton';
  if (
    level.pitchRange.length !== 2 ||
    !Number.isFinite(level.pitchRange[0]) ||
    !Number.isFinite(level.pitchRange[1]) ||
    level.pitchRange[0] > level.pitchRange[1]
  ) {
    return err(
      geometryError(`${fieldPrefix}.pitchRange`, 'must be [minRad, maxRad] with min <= max', {
        operation: op,
      }),
    );
  }
  const rollMode = level.rollMode ?? 'phyllotaxis';
  if (
    rollMode !== 'phyllotaxis' &&
    rollMode !== 'whorl' &&
    rollMode !== 'random' &&
    rollMode !== 'dichotomous' &&
    rollMode !== 'bilateral'
  ) {
    return err(
      geometryError(
        `${fieldPrefix}.rollMode`,
        "must be 'phyllotaxis', 'whorl', 'random', 'dichotomous', or 'bilateral'",
        { operation: op },
      ),
    );
  }
  if (level.pitchRangeFn !== undefined && typeof level.pitchRangeFn !== 'function') {
    return err(
      geometryError(`${fieldPrefix}.pitchRangeFn`, 'must be a function', { operation: op }),
    );
  }
  if (level.whorlSize !== undefined && !isPositiveInt(level.whorlSize)) {
    return err(
      geometryError(`${fieldPrefix}.whorlSize`, 'must be an integer >= 1', { operation: op }),
    );
  }
  if (level.lengthScaleFn !== undefined && typeof level.lengthScaleFn !== 'function') {
    return err(
      geometryError(`${fieldPrefix}.lengthScaleFn`, 'must be a function', { operation: op }),
    );
  }
  if (level.tropism !== undefined && !isFiniteTriple(level.tropism)) {
    return err(
      geometryError(`${fieldPrefix}.tropism`, 'must be 3 finite numbers', { operation: op }),
    );
  }
  return ok(undefined);
}

function validateLevelRatios(
  level: BranchLevelSpec,
  fieldPrefix: string,
): Result<void, AssetError> {
  const op = 'generateBranchSkeleton';
  const gnarl = level.gnarl ?? 0;
  if (!Number.isFinite(gnarl) || gnarl < 0) {
    return err(geometryError(`${fieldPrefix}.gnarl`, 'must be finite and >= 0', { operation: op }));
  }
  const startRatio = level.startRatio ?? 0.25;
  const endRatio = level.endRatio ?? 0.95;
  if (!isFiniteRange(startRatio, 0, 1) || !isFiniteRange(endRatio, startRatio, 1)) {
    return err(
      geometryError(
        `${fieldPrefix}.startRatio`,
        'startRatio and endRatio must lie in [0, 1] with startRatio <= endRatio',
        { operation: op },
      ),
    );
  }
  if (!isFiniteRange(level.anchorStartRatio ?? 0.35, 0, 1)) {
    return err(
      geometryError(`${fieldPrefix}.anchorStartRatio`, 'must be finite and in [0, 1]', {
        operation: op,
      }),
    );
  }
  return ok(undefined);
}

function validateLevelSpec(level: BranchLevelSpec, index: number): Result<void, AssetError> {
  const op = 'generateBranchSkeleton';
  const fieldPrefix = `levels[${index}]`;
  if (!isFinitePositive(level.length)) {
    return err(
      geometryError(`${fieldPrefix}.length`, 'must be finite and positive', { operation: op }),
    );
  }
  const lengthVar = level.lengthVariance ?? 0;
  if (!Number.isFinite(lengthVar) || lengthVar < 0 || lengthVar >= 1) {
    return err(
      geometryError(`${fieldPrefix}.lengthVariance`, 'must be finite and in [0, 1)', {
        operation: op,
      }),
    );
  }
  if (!isFinitePositive(level.radiusStart)) {
    return err(
      geometryError(`${fieldPrefix}.radiusStart`, 'must be finite and positive', { operation: op }),
    );
  }
  if (!Number.isFinite(level.radiusEnd) || level.radiusEnd < 0) {
    return err(
      geometryError(`${fieldPrefix}.radiusEnd`, 'must be finite and >= 0', { operation: op }),
    );
  }
  if (!isFinitePositive(level.daVinciExponent ?? 2.5)) {
    return err(
      geometryError(`${fieldPrefix}.daVinciExponent`, 'must be finite and positive', {
        operation: op,
      }),
    );
  }
  if (!isPositiveInt(level.count)) {
    return err(geometryError(`${fieldPrefix}.count`, 'must be an integer >= 1', { operation: op }));
  }
  if (!isPositiveInt(level.segments ?? 4)) {
    return err(
      geometryError(`${fieldPrefix}.segments`, 'must be an integer >= 1', { operation: op }),
    );
  }
  if (!isPositiveInt(level.anchorsPerBranch ?? 1)) {
    return err(
      geometryError(`${fieldPrefix}.anchorsPerBranch`, 'must be an integer >= 1', {
        operation: op,
      }),
    );
  }
  const orientRes = validateLevelOrientation(level, fieldPrefix);
  if (!orientRes.ok) return orientRes;
  return validateLevelRatios(level, fieldPrefix);
}

function validateRootPath(rootPath: readonly Vec3Point[] | undefined): Result<void, AssetError> {
  if (rootPath === undefined) return ok(undefined);
  const op = 'generateBranchSkeleton';
  if (rootPath.length < 2 || rootPath.some((p) => !isFiniteTriple(p))) {
    return err(geometryError('rootPath', 'needs at least two finite 3D points', { operation: op }));
  }
  let totalLen = 0;
  for (let i = 1; i < rootPath.length; i++) {
    const a = rootPath[i - 1] as Vec3Point;
    const b = rootPath[i] as Vec3Point;
    totalLen += hypot3(b[0] - a[0], b[1] - a[1], b[2] - a[2]);
  }
  if (!(totalLen > EPSILON)) {
    return err(geometryError('rootPath', 'must have positive arc length', { operation: op }));
  }
  return ok(undefined);
}

function validateSkeletonSpec(spec: BranchSkeletonSpec): Result<Vec3Point, AssetError> {
  const op = 'generateBranchSkeleton';
  if (spec.seed !== undefined && !Number.isFinite(spec.seed)) {
    return err(geometryError('seed', 'must be finite', { operation: op }));
  }
  if (spec.origin !== undefined && !isFiniteTriple(spec.origin)) {
    return err(geometryError('origin', 'must be 3 finite numbers', { operation: op }));
  }
  if (spec.minY !== undefined && !Number.isFinite(spec.minY)) {
    return err(geometryError('minY', 'must be finite', { operation: op }));
  }
  const rootPathRes = validateRootPath(spec.rootPath);
  if (!rootPathRes.ok) return rootPathRes;
  const dir = spec.initialDirection ?? [0, 1, 0];
  if (!isFiniteTriple(dir)) {
    return err(geometryError('initialDirection', 'must be 3 finite numbers', { operation: op }));
  }
  const dirLen = hypot3(dir[0], dir[1], dir[2]);
  if (!(dirLen > EPSILON)) {
    return err(geometryError('initialDirection', 'must have non-zero length', { operation: op }));
  }
  if (spec.levels.length < 1) {
    return err(geometryError('levels', 'must contain at least one level', { operation: op }));
  }
  for (let i = 0; i < spec.levels.length; i++) {
    const res = validateLevelSpec(spec.levels[i] as BranchLevelSpec, i);
    if (!res.ok) return res;
  }
  return ok([dir[0] / dirLen, dir[1] / dirLen, dir[2] / dirLen]);
}

function branchRadiusAt(branch: BranchSegment, t: number): number {
  const clamped = Math.max(0, Math.min(1, t));
  if (branch.radiusFn !== undefined) return branch.radiusFn(clamped);
  return branch.radiusStart + (branch.radiusEnd - branch.radiusStart) * clamped;
}

function samplePolylineFrame(points: readonly Vec3Point[], t: number): PolylineFrame {
  const clampedT = Math.max(0, Math.min(1, t));
  const segLengths = new Float64Array(points.length - 1);
  let totalLen = 0;
  for (let i = 0; i < points.length - 1; i++) {
    const a = points[i] as Vec3Point;
    const b = points[i + 1] as Vec3Point;
    const len = hypot3(b[0] - a[0], b[1] - a[1], b[2] - a[2]);
    segLengths[i] = len;
    totalLen += len;
  }

  const targetDist = clampedT * totalLen;
  let accum = 0;
  let carriedNormal: Vec3Point | undefined;
  for (let i = 0; i < points.length - 1; i++) {
    const a = points[i] as Vec3Point;
    const b = points[i + 1] as Vec3Point;
    const segLen = segLengths[i] as number;
    const tangent = segLen > EPSILON ? normalizeVec(sub(b, a)) : ([0, 1, 0] as const);
    const frame = orthonormalFrame(tangent, carriedNormal);
    carriedNormal = frame.normal;

    if (accum + segLen >= targetDist || i === points.length - 2) {
      const localT = segLen > EPSILON ? Math.max(0, Math.min(1, (targetDist - accum) / segLen)) : 0;
      const position: Vec3Point = [
        a[0] + (b[0] - a[0]) * localT,
        a[1] + (b[1] - a[1]) * localT,
        a[2] + (b[2] - a[2]) * localT,
      ];
      return { position, tangent, normal: frame.normal, binormal: frame.binormal };
    }
    accum += segLen;
  }
  const fallbackPos = points[points.length - 1] as Vec3Point;
  const fallbackFrame = orthonormalFrame([0, 1, 0]);
  return {
    position: fallbackPos,
    tangent: [0, 1, 0],
    normal: fallbackFrame.normal,
    binormal: fallbackFrame.binormal,
  };
}

function clampStepToMinY(
  cursor: Vec3Point,
  dir: Vec3Point,
  minY: number | undefined,
): { readonly cursor: Vec3Point; readonly dir: Vec3Point } {
  if (minY === undefined || cursor[1] >= minY) return { cursor, dir };
  const clampedCursor: Vec3Point = [cursor[0], minY, cursor[2]];
  if (dir[1] >= 0) return { cursor: clampedCursor, dir };
  const hLen = hypot2(dir[0], dir[2]);
  const flatDir: Vec3Point = hLen > EPSILON ? [dir[0] / hLen, 0, dir[2] / hLen] : [0, 1, 0];
  return { cursor: clampedCursor, dir: flatDir };
}

function growBranchPoints(
  startPos: Vec3Point,
  startDir: Vec3Point,
  length: number,
  segments: number,
  gnarl: number,
  tropism: Vec3Point | undefined,
  rng: () => number,
  minY: number | undefined,
): Vec3Point[] {
  const points: Vec3Point[] = [startPos];
  const stepLen = length / segments;
  let cursor = startPos;
  let dir = startDir;
  let carriedNormal: Vec3Point | undefined;
  const gnarlStep = gnarl / Math.sqrt(segments);

  for (let s = 0; s < segments; s++) {
    const frame = orthonormalFrame(dir, carriedNormal);
    carriedNormal = frame.normal;

    let dx = dir[0];
    let dy = dir[1];
    let dz = dir[2];
    if (gnarl > 0) {
      const a1 = (rng() * 2 - 1) * gnarlStep;
      const a2 = (rng() * 2 - 1) * gnarlStep;
      dx += frame.normal[0] * a1 + frame.binormal[0] * a2;
      dy += frame.normal[1] * a1 + frame.binormal[1] * a2;
      dz += frame.normal[2] * a1 + frame.binormal[2] * a2;
    }
    if (tropism !== undefined) {
      dx += tropism[0] / segments;
      dy += tropism[1] / segments;
      dz += tropism[2] / segments;
    }
    const dLen = hypot3(dx, dy, dz);
    if (dLen > EPSILON) {
      dir = [dx / dLen, dy / dLen, dz / dLen];
    }
    const nextCursor: Vec3Point = [
      cursor[0] + dir[0] * stepLen,
      cursor[1] + dir[1] * stepLen,
      cursor[2] + dir[2] * stepLen,
    ];
    const clamped = clampStepToMinY(nextCursor, dir, minY);
    cursor = clamped.cursor;
    dir = clamped.dir;
    points.push(cursor);
  }
  return points;
}

function computeRollAngle(
  mode: BranchRollMode,
  baseRoll: number,
  index: number,
  count: number,
  rng: () => number,
): number {
  if (mode === 'whorl') return baseRoll + (index / count) * Math.PI * 2;
  if (mode === 'random') return rng() * Math.PI * 2;
  if (mode === 'dichotomous') {
    const pairIndex = Math.floor(index / 2);
    const inPair = index % 2;
    return pairIndex * (Math.PI * 0.5) + inPair * Math.PI;
  }
  if (mode === 'bilateral') return index % 2 === 0 ? 0 : Math.PI;
  return baseRoll + index * GOLDEN_ANGLE_RAD;
}

function resolveBranchDirection(
  frame: PolylineFrame,
  pitch: number,
  roll: number,
  rollMode: BranchRollMode,
): Vec3Point {
  if (rollMode === 'bilateral') {
    const refUp: Vec3Point = Math.abs(frame.tangent[1]) < 0.95 ? [0, 1, 0] : [1, 0, 0];
    const lateral = normalizeVec(cross(frame.tangent, refUp));
    const side = cos(roll) >= 0 ? 1 : -1;
    const cosP = cos(pitch);
    const sinP = sin(pitch) * side;
    return normalizeVec([
      frame.tangent[0] * cosP + lateral[0] * sinP,
      frame.tangent[1] * cosP + lateral[1] * sinP,
      frame.tangent[2] * cosP + lateral[2] * sinP,
    ]);
  }
  const cosP = cos(pitch);
  const sinP = sin(pitch);
  const cosR = cos(roll);
  const sinR = sin(roll);
  const rx = frame.normal[0] * cosR + frame.binormal[0] * sinR;
  const ry = frame.normal[1] * cosR + frame.binormal[1] * sinR;
  const rz = frame.normal[2] * cosR + frame.binormal[2] * sinR;
  return normalizeVec([
    frame.tangent[0] * cosP + rx * sinP,
    frame.tangent[1] * cosP + ry * sinP,
    frame.tangent[2] * cosP + rz * sinP,
  ]);
}

function collectAnchorsForBranch(
  branch: BranchSegment,
  levelSpec: BranchLevelSpec,
  out: RawAnchor[],
): void {
  const count = levelSpec.anchorsPerBranch ?? 1;
  const startRatio = levelSpec.anchorStartRatio ?? 0.35;
  for (let i = 0; i < count; i++) {
    const t = count === 1 ? 1 : startRatio + (1 - startRatio) * (i / (count - 1));
    const frame = samplePolylineFrame(branch.points, t);
    out.push({
      position: frame.position,
      tangent: frame.tangent,
      normal: frame.normal,
      binormal: frame.binormal,
      level: branch.level,
      radius: branchRadiusAt(branch, t),
    });
  }
}

function finalizeAnchors(rawAnchors: readonly RawAnchor[]): BranchAnchor[] {
  if (rawAnchors.length === 0) return [];
  const first = (rawAnchors[0] as RawAnchor).position;
  let minX = first[0];
  let minY = first[1];
  let minZ = first[2];
  let maxX = first[0];
  let maxY = first[1];
  let maxZ = first[2];
  for (let i = 1; i < rawAnchors.length; i++) {
    const p = (rawAnchors[i] as RawAnchor).position;
    if (p[0] < minX) minX = p[0];
    if (p[1] < minY) minY = p[1];
    if (p[2] < minZ) minZ = p[2];
    if (p[0] > maxX) maxX = p[0];
    if (p[1] > maxY) maxY = p[1];
    if (p[2] > maxZ) maxZ = p[2];
  }
  const cx = (minX + maxX) * 0.5;
  const cy = (minY + maxY) * 0.5;
  const cz = (minZ + maxZ) * 0.5;
  const hx = (maxX - minX) * 0.5;
  const hy = (maxY - minY) * 0.5;
  const hz = (maxZ - minZ) * 0.5;

  return rawAnchors.map((a) => ({
    position: a.position,
    tangent: a.tangent,
    normal: a.normal,
    binormal: a.binormal,
    level: a.level,
    radius: a.radius,
    normalizedCrownPos: [
      hx > 1e-6 ? Math.max(-1, Math.min(1, (a.position[0] - cx) / hx)) : 0,
      hy > 1e-6 ? Math.max(-1, Math.min(1, (a.position[1] - cy) / hy)) : 0,
      hz > 1e-6 ? Math.max(-1, Math.min(1, (a.position[2] - cz) / hz)) : 0,
    ],
  }));
}

function computeSkeletonBounds(branches: readonly BranchSegment[]): BranchSkeletonBounds {
  const first = (branches[0] as BranchSegment).points[0] as Vec3Point;
  let minX = first[0];
  let minY = first[1];
  let minZ = first[2];
  let maxX = first[0];
  let maxY = first[1];
  let maxZ = first[2];
  for (const branch of branches) {
    for (const p of branch.points) {
      if (p[0] < minX) minX = p[0];
      if (p[1] < minY) minY = p[1];
      if (p[2] < minZ) minZ = p[2];
      if (p[0] > maxX) maxX = p[0];
      if (p[1] > maxY) maxY = p[1];
      if (p[2] > maxZ) maxZ = p[2];
    }
  }
  const cx = (minX + maxX) * 0.5;
  const cy = (minY + maxY) * 0.5;
  const cz = (minZ + maxZ) * 0.5;
  let maxDistSq = 0;
  for (const branch of branches) {
    for (const p of branch.points) {
      const dx = p[0] - cx;
      const dy = p[1] - cy;
      const dz = p[2] - cz;
      const d2 = dx * dx + dy * dy + dz * dz;
      if (d2 > maxDistSq) maxDistSq = d2;
    }
  }
  return {
    min: [minX, minY, minZ],
    max: [maxX, maxY, maxZ],
    center: [cx, cy, cz],
    radius: Math.sqrt(maxDistSq),
  };
}

function spawnRootBranches(
  levelSpec: BranchLevelSpec,
  origin: Vec3Point,
  initialDir: Vec3Point,
  rng: () => number,
  nextId: () => number,
  minY: number | undefined,
): BranchSegment[] {
  const rootFrame = orthonormalFrame(initialDir);
  const frame: PolylineFrame = {
    position: origin,
    tangent: initialDir,
    normal: rootFrame.normal,
    binormal: rootFrame.binormal,
  };
  const rollMode = levelSpec.rollMode ?? 'phyllotaxis';
  const lengthVar = levelSpec.lengthVariance ?? 0;
  const segments = levelSpec.segments ?? 4;
  const gnarl = levelSpec.gnarl ?? 0;
  const baseRoll = rng() * Math.PI * 2;
  const result: BranchSegment[] = [];

  for (let k = 0; k < levelSpec.count; k++) {
    const roll = computeRollAngle(rollMode, baseRoll, k, levelSpec.count, rng);
    const pitch =
      levelSpec.pitchRange[0] + rng() * (levelSpec.pitchRange[1] - levelSpec.pitchRange[0]);
    const dir = resolveBranchDirection(frame, pitch, roll, rollMode);
    const len = levelSpec.length * (1 + (rng() * 2 - 1) * lengthVar);
    const points = growBranchPoints(
      origin,
      dir,
      len,
      segments,
      gnarl,
      levelSpec.tropism,
      rng,
      minY,
    );
    result.push({
      id: nextId(),
      parentId: null,
      level: 0,
      points,
      radiusStart: levelSpec.radiusStart,
      radiusEnd: levelSpec.radiusEnd,
    });
  }
  return result;
}

function resolveWhorlPlacement(
  levelSpec: BranchLevelSpec,
  levelIndex: number,
  k: number,
  startRatio: number,
  endRatio: number,
  baseRoll: number,
  rng: () => number,
): { readonly spawnT: number; readonly roll: number } {
  const rollMode = levelSpec.rollMode ?? 'phyllotaxis';
  if (rollMode === 'dichotomous') {
    const pairCount = Math.ceil(levelSpec.count / 2);
    const pairIndex = Math.floor(k / 2);
    const inPair = k % 2;
    const spawnT =
      pairCount === 1
        ? (startRatio + endRatio) * 0.5
        : startRatio + (endRatio - startRatio) * (pairIndex / (pairCount - 1));
    const roll = ((levelIndex % 2) + pairIndex) * (Math.PI * 0.5) + inPair * Math.PI;
    return { spawnT, roll };
  }
  const whorlSize = levelSpec.whorlSize;
  if (rollMode === 'whorl' && whorlSize !== undefined && whorlSize >= 1) {
    const totalRings = Math.ceil(levelSpec.count / whorlSize);
    const ringIndex = Math.floor(k / whorlSize);
    const inRing = k % whorlSize;
    const ringCount = Math.min(whorlSize, levelSpec.count - ringIndex * whorlSize);
    const spawnT =
      totalRings === 1
        ? (startRatio + endRatio) * 0.5
        : startRatio + (endRatio - startRatio) * (ringIndex / (totalRings - 1));
    const ringBase = baseRoll + ringIndex * GOLDEN_ANGLE_RAD;
    const roll = ringBase + (inRing / ringCount) * Math.PI * 2;
    return { spawnT, roll };
  }
  const spawnT =
    levelSpec.count === 1
      ? (startRatio + endRatio) * 0.5
      : startRatio + (endRatio - startRatio) * (k / (levelSpec.count - 1));
  const roll = computeRollAngle(rollMode, baseRoll, k, levelSpec.count, rng);
  return { spawnT, roll };
}

function resolveChildPitchRange(
  levelSpec: BranchLevelSpec,
  spawnT: number,
  levelIndex: number,
): Result<readonly [number, number], AssetError> {
  if (levelSpec.pitchRangeFn === undefined) return ok(levelSpec.pitchRange);
  const range = levelSpec.pitchRangeFn(spawnT);
  if (
    range.length !== 2 ||
    !Number.isFinite(range[0]) ||
    !Number.isFinite(range[1]) ||
    range[0] > range[1]
  ) {
    return err(
      geometryError(
        `levels[${levelIndex}].pitchRangeFn`,
        'must return [minRad, maxRad] with finite min <= max',
        { operation: 'generateBranchSkeleton' },
      ),
    );
  }
  return ok(range);
}

function resolveChildLengthScale(
  levelSpec: BranchLevelSpec,
  spawnT: number,
  levelIndex: number,
): Result<number, AssetError> {
  if (levelSpec.lengthScaleFn === undefined) return ok(1);
  const scale = levelSpec.lengthScaleFn(spawnT);
  if (!isFinitePositive(scale)) {
    return err(
      geometryError(`levels[${levelIndex}].lengthScaleFn`, 'must return a finite positive number', {
        operation: 'generateBranchSkeleton',
      }),
    );
  }
  return ok(scale);
}

function spawnChildBranches(
  parents: readonly BranchSegment[],
  levelSpec: BranchLevelSpec,
  levelIndex: number,
  rng: () => number,
  nextId: () => number,
  minY: number | undefined,
): Result<BranchSegment[], AssetError> {
  const rollMode = levelSpec.rollMode ?? 'phyllotaxis';
  const lengthVar = levelSpec.lengthVariance ?? 0;
  const segments = levelSpec.segments ?? 4;
  const gnarl = levelSpec.gnarl ?? 0;
  const startRatio = levelSpec.startRatio ?? 0.25;
  const endRatio = levelSpec.endRatio ?? 0.95;
  const daVinci = levelSpec.daVinciExponent ?? 2.5;
  const daVinciFactor = levelSpec.count > 1 ? pow(levelSpec.count, -1 / daVinci) : 1;
  const result: BranchSegment[] = [];

  for (const parent of parents) {
    const baseRoll = rng() * Math.PI * 2;
    for (let k = 0; k < levelSpec.count; k++) {
      const { spawnT, roll } = resolveWhorlPlacement(
        levelSpec,
        levelIndex,
        k,
        startRatio,
        endRatio,
        baseRoll,
        rng,
      );
      const lengthScaleRes = resolveChildLengthScale(levelSpec, spawnT, levelIndex);
      if (!lengthScaleRes.ok) return lengthScaleRes;
      const pitchRangeRes = resolveChildPitchRange(levelSpec, spawnT, levelIndex);
      if (!pitchRangeRes.ok) return pitchRangeRes;
      const [pitchMin, pitchMax] = pitchRangeRes.value;
      const parentFrame = samplePolylineFrame(parent.points, spawnT);
      const pitch = pitchMin + rng() * (pitchMax - pitchMin);
      const dir = resolveBranchDirection(parentFrame, pitch, roll, rollMode);
      const len = levelSpec.length * lengthScaleRes.value * (1 + (rng() * 2 - 1) * lengthVar);

      const parentR = branchRadiusAt(parent, spawnT);
      const maxChildStart = Math.max(1e-5, parentR * daVinciFactor);
      const radiusStart = Math.min(levelSpec.radiusStart, maxChildStart);
      const scaleRatio = levelSpec.radiusStart > 0 ? radiusStart / levelSpec.radiusStart : 1;
      const radiusEnd = Math.min(levelSpec.radiusEnd * scaleRatio, radiusStart);

      const points = growBranchPoints(
        parentFrame.position,
        dir,
        len,
        segments,
        gnarl,
        levelSpec.tropism,
        rng,
        minY,
      );
      result.push({
        id: nextId(),
        parentId: parent.id,
        level: levelIndex,
        points,
        radiusStart,
        radiusEnd,
      });
    }
  }
  return ok(result);
}

/**
 * Generate a deterministic hierarchical branching skeleton and orthonormal anchor
 * stream from pure geometric parameters.
 */
export function generateBranchSkeleton(
  spec: BranchSkeletonSpec,
): Result<BranchSkeleton, AssetError> {
  const validDir = validateSkeletonSpec(spec);
  if (!validDir.ok) return validDir;

  const initialDir = validDir.value;
  const origin: Vec3Point = spec.origin ?? [0, 0, 0];
  const rng = createMulberry32(spec.seed ?? 1);
  let idCounter = 0;
  const nextId = () => idCounter++;

  const allBranches: BranchSegment[] = [];
  const rawAnchors: RawAnchor[] = [];
  const deepestLevel = spec.levels.length - 1;
  const level0Spec = spec.levels[0] as BranchLevelSpec;

  let currentLevel: BranchSegment[] =
    spec.rootPath !== undefined
      ? [
          {
            id: nextId(),
            parentId: null,
            level: 0,
            points: spec.rootPath.map((p): Vec3Point => [p[0], p[1], p[2]]),
            radiusStart: level0Spec.radiusStart,
            radiusEnd: level0Spec.radiusEnd,
          },
        ]
      : spawnRootBranches(level0Spec, origin, initialDir, rng, nextId, spec.minY);
  for (const branch of currentLevel) allBranches.push(branch);
  if (level0Spec.emitAnchors ?? deepestLevel === 0) {
    for (const branch of currentLevel) collectAnchorsForBranch(branch, level0Spec, rawAnchors);
  }

  for (let levelIndex = 1; levelIndex < spec.levels.length; levelIndex++) {
    const levelSpec = spec.levels[levelIndex] as BranchLevelSpec;
    const childRes = spawnChildBranches(
      currentLevel,
      levelSpec,
      levelIndex,
      rng,
      nextId,
      spec.minY,
    );
    if (!childRes.ok) return childRes;
    currentLevel = childRes.value;
    for (const branch of currentLevel) allBranches.push(branch);
    if (levelSpec.emitAnchors ?? levelIndex === deepestLevel) {
      for (const branch of currentLevel) collectAnchorsForBranch(branch, levelSpec, rawAnchors);
    }
  }

  return ok({
    branches: allBranches,
    anchors: finalizeAnchors(rawAnchors),
    bounds: computeSkeletonBounds(allBranches),
  });
}

function validateRadialSegmentsSpec(
  radialSpec: number | ((level: number) => number),
  op: string,
): Result<(level: number) => number, AssetError> {
  if (typeof radialSpec === 'number') {
    if (!Number.isSafeInteger(radialSpec) || radialSpec < 3) {
      return err(geometryError('radialSegments', 'must be an integer >= 3', { operation: op }));
    }
    return ok(() => radialSpec);
  }
  if (typeof radialSpec === 'function') return ok(radialSpec);
  return err(
    geometryError('radialSegments', 'must be an integer >= 3 or a function', { operation: op }),
  );
}

function validateTubularSegmentsSpec(
  tubularSpec: number | ((level: number, controlSegments: number) => number) | undefined,
  op: string,
): Result<((level: number, controlSegments: number) => number) | undefined, AssetError> {
  if (tubularSpec === undefined) return ok(undefined);
  if (typeof tubularSpec === 'number') {
    if (!Number.isSafeInteger(tubularSpec) || tubularSpec < 2) {
      return err(geometryError('tubularSegments', 'must be an integer >= 2', { operation: op }));
    }
    return ok(() => tubularSpec);
  }
  if (typeof tubularSpec === 'function') return ok(tubularSpec);
  return err(
    geometryError('tubularSegments', 'must be an integer >= 2 or a function', { operation: op }),
  );
}

function validateBuildGeometryOptions(
  skeleton: BranchSkeleton,
  options: BranchSkeletonGeometryOptions,
): Result<
  {
    readonly resolveRadialSegments: (level: number) => number;
    readonly resolveTubularSegments:
      | ((level: number, controlSegments: number) => number)
      | undefined;
    readonly catmullRom: boolean;
    readonly flatBase: boolean;
    readonly rootFlare: number;
    readonly collarFlare: number;
    readonly radialModulation: ((t: number, theta: number, level: number) => number) | undefined;
    readonly uvScale: number;
    readonly capped: boolean;
  },
  AssetError
> {
  const op = 'buildBranchSkeletonGeometry';
  if (skeleton.branches.length < 1) {
    return err(
      geometryError('skeleton', 'skeleton must contain at least one branch', { operation: op }),
    );
  }
  const radialRes = validateRadialSegmentsSpec(
    options.radialSegments ?? ((level: number) => Math.max(4, 10 - level * 2)),
    op,
  );
  if (!radialRes.ok) return radialRes;

  const tubularRes = validateTubularSegmentsSpec(options.tubularSegments, op);
  if (!tubularRes.ok) return tubularRes;

  const rootFlare = options.rootFlare ?? 1;
  if (!Number.isFinite(rootFlare) || rootFlare < 1) {
    return err(geometryError('rootFlare', 'must be finite and >= 1', { operation: op }));
  }
  const collarFlare = options.collarFlare ?? 1;
  if (!Number.isFinite(collarFlare) || collarFlare < 1) {
    return err(geometryError('collarFlare', 'must be finite and >= 1', { operation: op }));
  }
  if (options.radialModulation !== undefined && typeof options.radialModulation !== 'function') {
    return err(geometryError('radialModulation', 'must be a function', { operation: op }));
  }
  const uvScale = options.uvScale ?? 1;
  if (!Number.isFinite(uvScale) || uvScale <= 0) {
    return err(geometryError('uvScale', 'must be finite and positive', { operation: op }));
  }
  return ok({
    resolveRadialSegments: radialRes.value,
    resolveTubularSegments: tubularRes.value,
    catmullRom: options.catmullRom ?? true,
    flatBase: options.flatBase ?? false,
    rootFlare,
    collarFlare,
    radialModulation: options.radialModulation,
    uvScale,
    capped: options.capped ?? true,
  });
}

function flattenBranchBase(
  mesh: MeshAsset,
  startPoint: Vec3Point,
  baseExtent: number,
): Result<MeshAsset, AssetError> {
  const baseY = startPoint[1];
  const rLimitSq = baseExtent * baseExtent;
  return displaceGeometry(mesh, (p) => {
    if (p[1] >= baseY || p[1] < baseY - baseExtent) return p;
    const dx = p[0] - startPoint[0];
    const dz = p[2] - startPoint[2];
    if (dx * dx + dz * dz > rLimitSq) return p;
    return [p[0], baseY, p[2]];
  });
}

function resolveBranchTubularSegments(
  resolveFn: ((level: number, controlSegments: number) => number) | undefined,
  level: number,
  controlSegments: number,
  pointIndex: number,
  op: string,
): Result<number | undefined, AssetError> {
  if (resolveFn === undefined) return ok(undefined);
  const resolved = resolveFn(level, controlSegments);
  if (!Number.isSafeInteger(resolved) || resolved < 2) {
    return err(
      geometryError('tubularSegments', 'resolved tubularSegments must be an integer >= 2', {
        operation: op,
        pointIndex,
      }),
    );
  }
  return ok(resolved);
}

/**
 * Realize a `BranchSkeleton` into one merged, UV-mapped `MeshAsset` by sweeping
 * each branch via `createSweepGeometry` and batching via `GeometryBatcher`.
 */
export function buildBranchSkeletonGeometry(
  skeleton: BranchSkeleton,
  options: BranchSkeletonGeometryOptions = {},
): Result<MeshAsset, AssetError> {
  const op = 'buildBranchSkeletonGeometry';
  const cfgRes = validateBuildGeometryOptions(skeleton, options);
  if (!cfgRes.ok) return cfgRes;
  const cfg = cfgRes.value;

  const batcher = new GeometryBatcher<'branches'>();
  for (let i = 0; i < skeleton.branches.length; i++) {
    const branch = skeleton.branches[i] as BranchSegment;
    const radialSegments = cfg.resolveRadialSegments(branch.level);
    if (!Number.isSafeInteger(radialSegments) || radialSegments < 3) {
      return err(
        geometryError('radialSegments', 'resolved radialSegments must be an integer >= 3', {
          operation: op,
          pointIndex: i,
        }),
      );
    }
    const controlSegments = Math.max(1, branch.points.length - 1);
    const tubularRes = resolveBranchTubularSegments(
      cfg.resolveTubularSegments,
      branch.level,
      controlSegments,
      i,
      op,
    );
    if (!tubularRes.ok) return tubularRes;

    const baseRadius = Math.max(branch.radiusStart, 1e-5);
    const applyRootFlare = branch.level === 0 && cfg.rootFlare > 1;
    const applyCollarFlare = branch.level >= 1 && cfg.collarFlare > 1;
    const modFn = cfg.radialModulation;
    const sweepRes = createSweepGeometry(branch.points, baseRadius, radialSegments, {
      catmullRom: cfg.catmullRom,
      ...(tubularRes.value !== undefined ? { tubularSegments: tubularRes.value } : {}),
      radiusScaleFn: (t) => {
        let r = Math.max(0, branchRadiusAt(branch, t));
        if (applyRootFlare && t < 0.25) {
          const u = 1 - t / 0.25;
          r *= 1 + (cfg.rootFlare - 1) * u * u;
        } else if (applyCollarFlare && t < 0.2) {
          const u = 1 - t / 0.2;
          r *= 1 + (cfg.collarFlare - 1) * u * u;
        }
        return r / baseRadius;
      },
      ...(modFn !== undefined
        ? { radialModulation: (t: number, theta: number) => modFn(t, theta, branch.level) }
        : {}),
      uvMode: 'world-length',
      uvScale: cfg.uvScale,
      capped: cfg.capped,
    });
    if (!sweepRes.ok) return sweepRes;
    let branchMesh = sweepRes.value;
    if (cfg.flatBase && branch.level === 0 && branch.points.length >= 2) {
      const flatRes = flattenBranchBase(
        branchMesh,
        branch.points[0] as Vec3Point,
        baseRadius * cfg.rootFlare * 1.6,
      );
      if (!flatRes.ok) return flatRes;
      branchMesh = flatRes.value;
    }
    batcher.add('branches', branchMesh);
  }

  const built = batcher.build();
  if (!built.ok) return built;
  const mesh = built.value.get('branches');
  if (mesh === undefined) {
    return err(geometryError('skeleton', 'no branch geometry produced', { operation: op }));
  }
  return ok(mesh);
}

/**
 * Convert a `BranchAnchor` orthonormal frame into a right-handed column-major 4x4 matrix
 * aligning local `+Y` (default, matching `createRibbonGeometry`) or `+Z` along `anchor.tangent`.
 */
export function branchAnchorToMat4(
  anchor: BranchAnchor,
  options: BranchAnchorTransformOptions = {},
): Float32Array {
  const alignAxis = options.alignAxis ?? 'y';
  const basis = buildAlignedBasis(
    anchor.tangent,
    anchor.normal,
    alignAxis,
    options.upHint,
    options.rollRad,
  );
  const scale = resolveTransformScale(options.scale);
  return composeBasisMat4(anchor.position, basis, scale);
}

/**
 * Convert a `BranchAnchor` orthonormal frame into `{ position, rotation, scale }` with a unit
 * quaternion `[x, y, z, w]` suitable for `GeometryBatcher.addTransformed` or `InstanceBatcher.add`.
 */
export function branchAnchorToTrs(
  anchor: BranchAnchor,
  options: BranchAnchorTransformOptions = {},
): BranchAnchorTrs {
  const alignAxis = options.alignAxis ?? 'y';
  const basis = buildAlignedBasis(
    anchor.tangent,
    anchor.normal,
    alignAxis,
    options.upHint,
    options.rollRad,
  );
  return {
    position: [anchor.position[0], anchor.position[1], anchor.position[2]],
    rotation: basisToQuaternion(basis.x, basis.y, basis.z),
    scale: resolveTransformScale(options.scale),
  };
}
