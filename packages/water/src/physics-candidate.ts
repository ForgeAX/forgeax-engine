import { clampScalar, IDENTITY_MATRIX_M as IDENTITY_WORLD_MATRIX_M } from './internal-math.js';
// ForgeaX TypeScript implementation of physics-safe WaterBody candidate management
// and collision shape generation with 3D WaterBodyExclusionVolume Boolean subtraction
// (SI metric meters, ForgeaX right-handed Y-up basis).
//
//   - Engine/Plugins/Experimental/Water/Source/Runtime/Public/WaterBodyTypes.h:158-211
//   - Engine/Plugins/Experimental/Water/Source/Runtime/Private/WaterBodyTypes.cpp:98-450
//     (FSolverSafeWaterBodyData: physics-thread query with blendLwcTiles = false at lines 395-405)
//   - Engine/Plugins/Experimental/Water/Source/Runtime/Private/WaterBooleanUtils.h:19-201
//   - Engine/Plugins/Experimental/Water/Source/Runtime/Private/WaterBooleanUtils.cpp:260-560,924-1142
//     (WaterBooleanUtils::BuildOceanCollisionComponents: 10.0 m cluster buffer, 0.10 m fill-box
//      overlap, 64-bin vertical histogram BaseY bottom box, upward-facing sweep convexes, and
//      FillEmptySpaceAroundBoxesXZ)
//   - Engine/Plugins/Experimental/Water/Source/Runtime/Private/WaterBodyOceanComponent.cpp:590-724
//   - Engine/Plugins/Experimental/Water/Source/Runtime/Private/WaterBodyLakeComponent.cpp:262-275
//   - Engine/Plugins/Experimental/Water/Source/Runtime/Private/LakeCollisionComponent.cpp:154-443
//   - Engine/Plugins/Experimental/Water/Source/Runtime/Private/WaterBodyRiverComponent.cpp:510-581
//   - Engine/Plugins/Experimental/Water/Source/Runtime/Private/WaterBodyCustomComponent.cpp:31-39,75-125
//   - Engine/Plugins/Experimental/Water/Source/Runtime/Private/WaterBodyActor.cpp:112-128
//   - Engine/Plugins/Experimental/Water/Source/Runtime/Private/BuoyancyComponent.cpp:261-313,609-659
//   - Engine/Plugins/Experimental/Water/Source/Runtime/Private/WaterSubsystem.cpp:860-876

import type {
  ConvexCompoundShapeInput,
  DerivedPhysicsCandidateInput,
  DerivedShapeInput,
  PhysicsQuaternion,
  PhysicsVector,
} from '@forgeax/engine-physics';
import {
  err,
  ok,
  type Result,
  type WaterBodyAsset,
  type WaterBodyCollisionDescriptor,
} from '@forgeax/engine-types';
import cdt2d from 'cdt2d';
import {
  type CompiledWaterSpline,
  compileWaterSpline,
  UE_KINDA_SMALL_NUMBER,
  UE_SMALL_NUMBER,
} from './body-spline.js';
import {
  requireWaterValue,
  type Vec2,
  type Vec3,
  type WaterBodyType,
  type WaterError,
  type WaterExclusionVolumeSnapshot,
  type WaterQueryInput,
} from './contracts.js';
import { inverseTransformPoint, transformPoint } from './mesh-transforms.js';
import { polygonContainsPoint, signedRingArea } from './polygon.js';
import {
  queryWaterBodySnapshot,
  type WaterBodyDetailedQueryResult,
  type WaterQueryBodySnapshot,
} from './query.js';
import { isWaterBodyWaveSupported } from './waves.js';

/**  WaterBooleanUtils.h:43 & WaterBodyOceanComponent.cpp:617 — 1000.0 cm -> 10.0 m. */
export const WATER_OCEAN_COLLISION_MESH_BUFFER_WIDTH_M = 10.0;

/**  WaterBooleanUtils.h:44 & WaterBodyOceanComponent.cpp:618 — 10.0 cm -> 0.10 m. */
export const WATER_OCEAN_COLLISION_BOX_OVERLAP_M = 0.1;

/**  WaterBooleanUtils.cpp:174, 924 — upward-facing triangle Dot(Normal, +Up) > 0.95. */
const UPWARD_FACE_DOT_THRESHOLD = 0.95;

/**  WaterBooleanUtils.cpp:1005 — ZHistogram IntervalSteps = 64. */
const HISTOGRAM_INTERVAL_STEPS = 64;

/**  WaterBooleanUtils.cpp:1041 — 100.0f * FMathf::ZeroTolerance (1e-4 in local meters). */
const CUT_PLANE_EPSILON_M = 1e-4;

/**  WaterQuadTreeBuilder.cpp:52 — OverlapMaterialPriority clamped to [-8192, 8191]. */
const MIN_WATER_OVERLAP_PRIORITY = -8192;
const MAX_WATER_OVERLAP_PRIORITY = 8191;

const POLYHEDRON_PLANE_EPSILON_M = 1e-6;
const MIN_CONVEX_VOLUME_M3 = 1e-7;
const MIN_POLYGON_AREA_M2 = 1e-8;
const IDENTITY_QUAT: PhysicsQuaternion = Object.freeze([0, 0, 0, 1]);
const ZERO_ORIGIN: PhysicsVector = Object.freeze([0, 0, 0]);
export interface BuildWaterPhysicsCandidateOptions {
  readonly entity: number;
  readonly sourceKey: string;
  readonly revision: number;
  readonly body: WaterBodyAsset;
  readonly bodyWorldMatrixM: readonly number[];
  readonly exclusionVolumes?: readonly WaterExclusionVolumeSnapshot[] | undefined;
  readonly oceanMeshBufferWidthM?: number | undefined;
  readonly oceanBoxOverlapM?: number | undefined;
}

export type WaterPhysicsCandidateResult = Omit<DerivedPhysicsCandidateInput, 'bodyType'> & {
  readonly bodyType: WaterBodyType;
};

/**
 * Representation of `FSolverSafeWaterBodyData` (`WaterBodyTypes.h:158-211`,
 * `WaterBodyTypes.cpp:98-149`) enriched with `OverlapMaterialPriority` for deterministic
 * multi-body candidate arbitration.
 */
export interface SolverSafeWaterBodyCandidate {
  readonly bodyGuid: string;
  readonly waterBodyIndex: number;
  readonly bodyType: WaterBodyType;
  readonly overlapMaterialPriority: number;
  readonly hasWaves: boolean;
  readonly waveReferenceTimeSeconds?: number | undefined;
  readonly collisionGroups?: number | undefined;
  readonly baked?: WaterQueryInput['baked'] | undefined;
  readonly compiledSpline?: CompiledWaterSpline | undefined;
  readonly snapshot: WaterQueryBodySnapshot;
}

export interface CreateSolverSafeWaterBodyCandidateInput {
  readonly snapshot: WaterQueryBodySnapshot;
  readonly waterBodyIndex?: number | undefined;
  readonly waveReferenceTimeSeconds?: number | undefined;
  readonly collisionGroups?: number | undefined;
  readonly baked?: WaterQueryInput['baked'] | undefined;
}

interface AxisAlignedBox3D {
  minX: number;
  minY: number;
  minZ: number;
  maxX: number;
  maxY: number;
  maxZ: number;
}

interface HalfSpacePlane3D {
  readonly normal: Vec3;
  readonly distance: number;
}

interface OrientedBoxHalfSpaces {
  readonly bounds: AxisAlignedBox3D;
  /** Outward-pointing half-space planes: interior satisfies dot(normal, p) < distance. */
  readonly planes: readonly HalfSpacePlane3D[];
}

/** Closed 3D convex polyhedron represented by CCW outward-facing polygon faces. */
interface ConvexPolyhedron3D {
  readonly faces: readonly (readonly Vec3[])[];
}

function isValidMatrix16(matrix: readonly number[]): boolean {
  if (matrix.length !== 16) return false;
  for (let i = 0; i < 16; i++) {
    if (!Number.isFinite(matrix[i])) return false;
  }
  return true;
}

function candidateError(
  expected: string,
  hint: string,
  detail?: unknown,
): Result<never, WaterError> {
  return err({
    code: 'invalid-source',
    expected,
    hint,
    ...(detail !== undefined ? { detail } : {}),
  });
}

function vec3Add(left: Vec3, right: Vec3): Vec3 {
  return [left[0] + right[0], left[1] + right[1], left[2] + right[2]];
}

function vec3Sub(left: Vec3, right: Vec3): Vec3 {
  return [left[0] - right[0], left[1] - right[1], left[2] - right[2]];
}

function vec3Scale(vec: Vec3, scale: number): Vec3 {
  return [vec[0] * scale, vec[1] * scale, vec[2] * scale];
}

function vec3Dot(left: Vec3, right: Vec3): number {
  return left[0] * right[0] + left[1] * right[1] + left[2] * right[2];
}

function vec3Cross(left: Vec3, right: Vec3): Vec3 {
  return [
    left[1] * right[2] - left[2] * right[1],
    left[2] * right[0] - left[0] * right[2],
    left[0] * right[1] - left[1] * right[0],
  ];
}

function vec3Normalize(vec: Vec3): Vec3 | undefined {
  const len = Math.hypot(vec[0], vec[1], vec[2]);
  if (!(len > UE_SMALL_NUMBER)) return undefined;
  return [vec[0] / len, vec[1] / len, vec[2] / len];
}

function createEmptyBox3D(): AxisAlignedBox3D {
  return {
    minX: Infinity,
    minY: Infinity,
    minZ: Infinity,
    maxX: -Infinity,
    maxY: -Infinity,
    maxZ: -Infinity,
  };
}

function expandBoxByPoint(box: AxisAlignedBox3D, point: Vec3): void {
  if (point[0] < box.minX) box.minX = point[0];
  if (point[1] < box.minY) box.minY = point[1];
  if (point[2] < box.minZ) box.minZ = point[2];
  if (point[0] > box.maxX) box.maxX = point[0];
  if (point[1] > box.maxY) box.maxY = point[1];
  if (point[2] > box.maxZ) box.maxZ = point[2];
}

function expandBoxByBox(target: AxisAlignedBox3D, other: AxisAlignedBox3D): void {
  if (other.minX < target.minX) target.minX = other.minX;
  if (other.minY < target.minY) target.minY = other.minY;
  if (other.minZ < target.minZ) target.minZ = other.minZ;
  if (other.maxX > target.maxX) target.maxX = other.maxX;
  if (other.maxY > target.maxY) target.maxY = other.maxY;
  if (other.maxZ > target.maxZ) target.maxZ = other.maxZ;
}

function padBox3D(box: AxisAlignedBox3D, amountM: number): AxisAlignedBox3D {
  return {
    minX: box.minX - amountM,
    minY: box.minY - amountM,
    minZ: box.minZ - amountM,
    maxX: box.maxX + amountM,
    maxY: box.maxY + amountM,
    maxZ: box.maxZ + amountM,
  };
}

function boxesIntersect3D(left: AxisAlignedBox3D, right: AxisAlignedBox3D): boolean {
  return (
    left.minX <= right.maxX &&
    left.maxX >= right.minX &&
    left.minY <= right.maxY &&
    left.maxY >= right.minY &&
    left.minZ <= right.maxZ &&
    left.maxZ >= right.minZ
  );
}

function boxVolume3D(box: AxisAlignedBox3D): number {
  const dx = box.maxX - box.minX;
  const dy = box.maxY - box.minY;
  const dz = box.maxZ - box.minZ;
  return dx > 0 && dy > 0 && dz > 0 ? dx * dy * dz : 0;
}

function snapshotHasWaves(snapshot: WaterQueryBodySnapshot): boolean {
  if (!isWaterBodyWaveSupported(snapshot.asset.type)) return false;
  if (snapshot.waveSet !== undefined) return snapshot.waveSet.waves.length > 0;
  const waveGuid = snapshot.asset.waveSetGuid;
  if (!waveGuid) return false;
  if (!snapshot.dependencies) return true;
  const target = waveGuid.toLowerCase();
  return snapshot.dependencies.some(
    (dep) => dep.status === 'valid' && dep.guid.toLowerCase() === target,
  );
}

/**
 * Constructs a physics-thread safe `SolverSafeWaterBodyCandidate` (`FSolverSafeWaterBodyData`,
 * `WaterBodyTypes.cpp:98-149`).
 */
export function createSolverSafeWaterBodyCandidate(
  input: CreateSolverSafeWaterBodyCandidateInput,
): SolverSafeWaterBodyCandidate {
  const { snapshot } = input;
  const rawPriority = Math.trunc(Number(snapshot.asset.overlapPriority ?? 0));
  const overlapMaterialPriority = clampScalar(
    Number.isFinite(rawPriority) ? rawPriority : 0,
    MIN_WATER_OVERLAP_PRIORITY,
    MAX_WATER_OVERLAP_PRIORITY,
  );
  const splinePoints = snapshot.asset.spline.points;
  const compiledSpline =
    splinePoints.length > 0 ? compileWaterSpline(snapshot.asset.spline) : undefined;
  const collisionGroups = input.collisionGroups ?? snapshot.asset.collision.collisionGroups;

  return Object.freeze({
    bodyGuid: snapshot.guid,
    waterBodyIndex: input.waterBodyIndex ?? 0,
    bodyType: snapshot.asset.type,
    overlapMaterialPriority,
    hasWaves: snapshotHasWaves(snapshot),
    ...(input.waveReferenceTimeSeconds !== undefined
      ? { waveReferenceTimeSeconds: input.waveReferenceTimeSeconds }
      : {}),
    ...(collisionGroups !== undefined ? { collisionGroups } : {}),
    ...(input.baked !== undefined ? { baked: input.baked } : {}),
    ...(compiledSpline !== undefined ? { compiledSpline } : {}),
    snapshot,
  });
}

/**
 * Bilateral / mask collision filter between a water body's packed `collisionGroups`
 * (`(memberships << 16) | filter`) and `WaterPontoonSet.overlapFilterMask`
 * (`BuoyancyComponent.cpp:261-269`).
 */
export function matchesWaterOverlapFilter(
  candidateCollisionGroups: number | undefined,
  overlapFilterMask: number,
): boolean {
  const mask = overlapFilterMask >>> 0;
  if (mask === 0) return false;
  if (candidateCollisionGroups === undefined) {
    return (0xffff & (mask & 0xffff || mask >>> 16)) !== 0;
  }
  const packed = candidateCollisionGroups >>> 0;
  const highMembership = (packed >>> 16) & 0xffff;
  const membership = highMembership !== 0 ? highMembership : packed & 0xffff;
  const effectiveMask = (mask & 0xffff) !== 0 ? mask & 0xffff : (mask >>> 16) & 0xffff;
  return (membership & effectiveMask) !== 0;
}

/**
 * Deterministic priority ordering for overlapping water body candidates
 * (`WaterSubsystem.cpp:860-876`, `WaterBodyComponent.h:280, 653`):
 * higher `OverlapMaterialPriority` first, then lower `waterBodyIndex`, then `bodyGuid`.
 */
export function sortWaterCandidatesByOverlapPriority(
  candidates: readonly SolverSafeWaterBodyCandidate[],
): readonly SolverSafeWaterBodyCandidate[] {
  if (candidates.length <= 1) return candidates;
  return [...candidates].sort((left, right) => {
    if (left.overlapMaterialPriority !== right.overlapMaterialPriority) {
      return right.overlapMaterialPriority - left.overlapMaterialPriority;
    }
    if (left.waterBodyIndex !== right.waterBodyIndex) {
      return left.waterBodyIndex - right.waterBodyIndex;
    }
    return left.bodyGuid < right.bodyGuid ? -1 : left.bodyGuid > right.bodyGuid ? 1 : 0;
  });
}

/**
 * 1:1 `FSolverSafeWaterBodyData::QueryWaterInfoClosestToWorldLocation` (`WaterBodyTypes.cpp:151-354`).
 * Reuses `S2A` `queryWaterBodySnapshot` with `blendLwcTiles: false` (`WaterBodyTypes.cpp:395-405`).
 */
export function querySolverSafeWaterBody(
  candidate: SolverSafeWaterBodyCandidate,
  query: WaterQueryInput,
  splineSegmentCache?: Map<string, number>,
): Result<WaterBodyDetailedQueryResult, WaterError> {
  const effectiveQuery =
    query.baked === undefined && candidate.baked !== undefined
      ? { ...query, baked: candidate.baked }
      : query;
  return queryWaterBodySnapshot(candidate.snapshot, effectiveQuery, {
    blendLwcTiles: false,
    ...(splineSegmentCache !== undefined ? { splineSegmentCache } : {}),
  });
}

function buildExclusionBoxCorners(
  volume: WaterExclusionVolumeSnapshot,
  targetInverseMatrixM?: readonly number[],
): readonly Vec3[] | undefined {
  if (!isValidMatrix16(volume.worldMatrixM)) return undefined;
  const cx = Number(volume.centerM[0]);
  const cy = Number(volume.centerM[1]);
  const cz = Number(volume.centerM[2]);
  const hx = Math.abs(Number(volume.halfExtentsM[0]));
  const hy = Math.abs(Number(volume.halfExtentsM[1]));
  const hz = Math.abs(Number(volume.halfExtentsM[2]));
  if (
    !Number.isFinite(cx + cy + cz + hx + hy + hz) ||
    hx <= UE_SMALL_NUMBER ||
    hy <= UE_SMALL_NUMBER ||
    hz <= UE_SMALL_NUMBER
  ) {
    return undefined;
  }

  const corners: Vec3[] = [];
  for (const sx of [-1, 1] as const) {
    for (const sy of [-1, 1] as const) {
      for (const sz of [-1, 1] as const) {
        const worldPt = transformPoint(volume.worldMatrixM, [
          cx + sx * hx,
          cy + sy * hy,
          cz + sz * hz,
        ]);
        if (targetInverseMatrixM !== undefined) {
          const localPt = inverseTransformPoint(targetInverseMatrixM, worldPt);
          if (!localPt) return undefined;
          corners.push([localPt[0], localPt[1], localPt[2]]);
        } else {
          corners.push(worldPt);
        }
      }
    }
  }
  return corners;
}

function buildOrientedBoxHalfSpaces(
  volume: WaterExclusionVolumeSnapshot,
  targetBodyWorldMatrixM?: readonly number[],
): OrientedBoxHalfSpaces | undefined {
  const corners = buildExclusionBoxCorners(volume, targetBodyWorldMatrixM);
  if (!corners || corners.length !== 8) return undefined;

  const c000 = requireWaterValue(corners[0]);
  const c001 = requireWaterValue(corners[1]);
  const c010 = requireWaterValue(corners[2]);
  const c100 = requireWaterValue(corners[4]);
  const c111 = requireWaterValue(corners[7]);

  const center = vec3Scale(vec3Add(c000, c111), 0.5);
  const axisX = vec3Scale(vec3Sub(c100, c000), 0.5);
  const axisY = vec3Scale(vec3Sub(c010, c000), 0.5);
  const axisZ = vec3Scale(vec3Sub(c001, c000), 0.5);

  const det = vec3Dot(vec3Cross(axisX, axisY), axisZ);
  if (!Number.isFinite(det) || Math.abs(det) <= 1e-12) return undefined;
  const sign = det >= 0 ? 1.0 : -1.0;

  const nX = vec3Normalize(vec3Scale(vec3Cross(axisY, axisZ), sign));
  const nY = vec3Normalize(vec3Scale(vec3Cross(axisZ, axisX), sign));
  const nZ = vec3Normalize(vec3Scale(vec3Cross(axisX, axisY), sign));
  if (!nX || !nY || !nZ) return undefined;

  const bounds = createEmptyBox3D();
  for (const pt of corners) {
    expandBoxByPoint(bounds, pt);
  }

  const makePair = (
    outward: Vec3,
    halfAxis: Vec3,
  ): readonly [HalfSpacePlane3D, HalfSpacePlane3D] => {
    const posCenter = vec3Add(center, halfAxis);
    const negCenter = vec3Sub(center, halfAxis);
    const negNormal: Vec3 = [-outward[0], -outward[1], -outward[2]];
    return [
      { normal: outward, distance: vec3Dot(outward, posCenter) },
      { normal: negNormal, distance: vec3Dot(negNormal, negCenter) },
    ];
  };

  const [px, nx] = makePair(nX, axisX);
  const [py, ny] = makePair(nY, axisY);
  const [pz, nz] = makePair(nZ, axisZ);
  return { bounds, planes: [px, nx, py, ny, pz, nz] };
}

function boxToConvexPolyhedron(box: AxisAlignedBox3D): ConvexPolyhedron3D {
  const { minX, minY, minZ, maxX, maxY, maxZ } = box;
  const p000: Vec3 = [minX, minY, minZ];
  const p100: Vec3 = [maxX, minY, minZ];
  const p101: Vec3 = [maxX, minY, maxZ];
  const p001: Vec3 = [minX, minY, maxZ];
  const p010: Vec3 = [minX, maxY, minZ];
  const p110: Vec3 = [maxX, maxY, minZ];
  const p111: Vec3 = [maxX, maxY, maxZ];
  const p011: Vec3 = [minX, maxY, maxZ];

  // All 6 faces wound CCW looking from outside (outward right-handed normal).
  return {
    faces: [
      [p010, p011, p111, p110], // +Y top
      [p000, p100, p101, p001], // -Y bottom
      [p100, p110, p111, p101], // +X right
      [p000, p001, p011, p010], // -X left
      [p001, p101, p111, p011], // +Z front-back
      [p000, p010, p110, p100], // -Z
    ],
  };
}

function dedupePolygonVertices3D(points: readonly Vec3[], eps = 1e-5): Vec3[] {
  const out: Vec3[] = [];
  for (const pt of points) {
    const prev = out[out.length - 1];
    if (!prev || Math.hypot(pt[0] - prev[0], pt[1] - prev[1], pt[2] - prev[2]) > eps) {
      out.push(pt);
    }
  }
  if (out.length >= 2) {
    const first = requireWaterValue(out[0]);
    const last = requireWaterValue(out[out.length - 1]);
    if (Math.hypot(first[0] - last[0], first[1] - last[1], first[2] - last[2]) <= eps) {
      out.pop();
    }
  }
  return out;
}

function polygonArea3D(face: readonly Vec3[]): number {
  if (face.length < 3) return 0;
  const origin = requireWaterValue(face[0]);
  let sumX = 0;
  let sumY = 0;
  let sumZ = 0;
  for (let i = 1; i + 1 < face.length; i++) {
    const e1 = vec3Sub(requireWaterValue(face[i]), origin);
    const e2 = vec3Sub(requireWaterValue(face[i + 1]), origin);
    const cr = vec3Cross(e1, e2);
    sumX += cr[0];
    sumY += cr[1];
    sumZ += cr[2];
  }
  return 0.5 * Math.hypot(sumX, sumY, sumZ);
}

function polygonNormal3D(face: readonly Vec3[]): Vec3 | undefined {
  if (face.length < 3) return undefined;
  const origin = requireWaterValue(face[0]);
  let sumX = 0;
  let sumY = 0;
  let sumZ = 0;
  for (let i = 1; i + 1 < face.length; i++) {
    const e1 = vec3Sub(requireWaterValue(face[i]), origin);
    const e2 = vec3Sub(requireWaterValue(face[i + 1]), origin);
    const cr = vec3Cross(e1, e2);
    sumX += cr[0];
    sumY += cr[1];
    sumZ += cr[2];
  }
  return vec3Normalize([sumX, sumY, sumZ]);
}

/**
 * Clips a single convex 3D polygon keeping points where `dot(planeNormal, p) >= planeDistance`.
 */
function clipPolygonKeepAbove(
  face: readonly Vec3[],
  planeNormal: Vec3,
  planeDistance: number,
  capPointsOut: Vec3[],
): Vec3[] {
  const count = face.length;
  if (count < 3) return [];
  const out: Vec3[] = [];

  for (let i = 0; i < count; i++) {
    const curr = requireWaterValue(face[i]);
    const next = requireWaterValue(face[(i + 1) % count]);
    const distCurr = vec3Dot(planeNormal, curr) - planeDistance;
    const distNext = vec3Dot(planeNormal, next) - planeDistance;
    const currIn = distCurr >= -POLYHEDRON_PLANE_EPSILON_M;
    const nextIn = distNext >= -POLYHEDRON_PLANE_EPSILON_M;

    if (currIn) {
      out.push(curr);
      if (Math.abs(distCurr) <= POLYHEDRON_PLANE_EPSILON_M) {
        capPointsOut.push(curr);
      }
    }

    if (currIn !== nextIn) {
      const denom = distCurr - distNext;
      if (Math.abs(denom) > 1e-12) {
        const alpha = clampScalar(distCurr / denom, 0.0, 1.0);
        const hit: Vec3 = [
          curr[0] + (next[0] - curr[0]) * alpha,
          curr[1] + (next[1] - curr[1]) * alpha,
          curr[2] + (next[2] - curr[2]) * alpha,
        ];
        out.push(hit);
        capPointsOut.push(hit);
      }
    }
  }
  return dedupePolygonVertices3D(out);
}

function buildOrderedPlanarCapFace(points: readonly Vec3[], outwardNormal: Vec3): Vec3[] {
  const unique: Vec3[] = [];
  for (const pt of points) {
    const dup = unique.some(
      (existing) =>
        Math.hypot(pt[0] - existing[0], pt[1] - existing[1], pt[2] - existing[2]) <= 1e-5,
    );
    if (!dup) unique.push(pt);
  }
  if (unique.length < 3) return [];

  let cx = 0;
  let cy = 0;
  let cz = 0;
  for (const pt of unique) {
    cx += pt[0];
    cy += pt[1];
    cz += pt[2];
  }
  const invN = 1.0 / unique.length;
  const center: Vec3 = [cx * invN, cy * invN, cz * invN];

  const refAxis: Vec3 = Math.abs(outwardNormal[0]) < 0.9 ? [1, 0, 0] : [0, 1, 0];
  const tangentU = vec3Normalize(vec3Cross(refAxis, outwardNormal));
  if (!tangentU) return [];
  const tangentV = vec3Cross(outwardNormal, tangentU);

  const keyed = unique.map((pt) => {
    const rel = vec3Sub(pt, center);
    return {
      pt,
      angle: Math.atan2(vec3Dot(rel, tangentV), vec3Dot(rel, tangentU)),
    };
  });
  keyed.sort((a, b) => a.angle - b.angle);
  const face = keyed.map((entry) => entry.pt);
  return polygonArea3D(face) > MIN_POLYGON_AREA_M2 ? face : [];
}

/**
 * Clips a closed 3D convex polyhedron keeping `dot(planeNormal, p) >= planeDistance`.
 */
function clipConvexPolyhedronKeepAbove(
  poly: ConvexPolyhedron3D,
  planeNormal: Vec3,
  planeDistance: number,
): ConvexPolyhedron3D | undefined {
  const keptFaces: (readonly Vec3[])[] = [];
  const capPoints: Vec3[] = [];

  for (const face of poly.faces) {
    const clipped = clipPolygonKeepAbove(face, planeNormal, planeDistance, capPoints);
    if (clipped.length >= 3 && polygonArea3D(clipped) > MIN_POLYGON_AREA_M2) {
      keptFaces.push(clipped);
    }
  }
  if (keptFaces.length === 0) return undefined;

  const outwardCapNormal: Vec3 = [-planeNormal[0], -planeNormal[1], -planeNormal[2]];
  const capFace = buildOrderedPlanarCapFace(capPoints, outwardCapNormal);
  if (capFace.length >= 3) {
    keptFaces.push(capFace);
  }
  return keptFaces.length >= 4 ? { faces: keptFaces } : undefined;
}

function collectUniquePolyhedronVertices(poly: ConvexPolyhedron3D, eps = 1e-5): Vec3[] {
  const vertices: Vec3[] = [];
  for (const face of poly.faces) {
    for (const pt of face) {
      const exists = vertices.some(
        (v) => Math.hypot(pt[0] - v[0], pt[1] - v[1], pt[2] - v[2]) <= eps,
      );
      if (!exists) vertices.push(pt);
    }
  }
  return vertices;
}

function polyhedronVolume3D(poly: ConvexPolyhedron3D): number {
  if (poly.faces.length < 4) return 0;
  const firstFace = requireWaterValue(poly.faces[0]);
  if (firstFace.length === 0) return 0;
  const ref = requireWaterValue(firstFace[0]);
  let volume6 = 0;
  for (const face of poly.faces) {
    if (face.length < 3) continue;
    const f0 = vec3Sub(requireWaterValue(face[0]), ref);
    for (let i = 1; i + 1 < face.length; i++) {
      const f1 = vec3Sub(requireWaterValue(face[i]), ref);
      const f2 = vec3Sub(requireWaterValue(face[i + 1]), ref);
      volume6 += vec3Dot(f0, vec3Cross(f1, f2));
    }
  }
  return Math.abs(volume6) / 6.0;
}

function polyhedronBounds3D(poly: ConvexPolyhedron3D): AxisAlignedBox3D {
  const bounds = createEmptyBox3D();
  for (const face of poly.faces) {
    for (const pt of face) {
      expandBoxByPoint(bounds, pt);
    }
  }
  return bounds;
}

function polyhedronSeparatedFromObb(poly: ConvexPolyhedron3D, obb: OrientedBoxHalfSpaces): boolean {
  const pBounds = polyhedronBounds3D(poly);
  if (!boxesIntersect3D(pBounds, obb.bounds)) return true;

  const verts = collectUniquePolyhedronVertices(poly);
  if (verts.length === 0) return true;
  for (const plane of obb.planes) {
    const allOutside = verts.every(
      (v) => vec3Dot(plane.normal, v) >= plane.distance - POLYHEDRON_PLANE_EPSILON_M,
    );
    if (allOutside) return true;
  }
  return false;
}

function subtractSingleObbFromPolyhedron(
  poly: ConvexPolyhedron3D,
  obb: OrientedBoxHalfSpaces,
): ConvexPolyhedron3D[] {
  if (polyhedronSeparatedFromObb(poly, obb)) {
    return [poly];
  }

  const pieces: ConvexPolyhedron3D[] = [];
  let remainder: ConvexPolyhedron3D | undefined = poly;

  for (const plane of obb.planes) {
    if (!remainder) break;
    const outside = clipConvexPolyhedronKeepAbove(remainder, plane.normal, plane.distance);
    if (outside && polyhedronVolume3D(outside) > MIN_CONVEX_VOLUME_M3) {
      pieces.push(outside);
    }
    const negNormal: Vec3 = [-plane.normal[0], -plane.normal[1], -plane.normal[2]];
    const inside = clipConvexPolyhedronKeepAbove(remainder, negNormal, -plane.distance);
    if (!inside || polyhedronVolume3D(inside) <= MIN_CONVEX_VOLUME_M3) {
      remainder = undefined;
      break;
    }
    remainder = inside;
  }
  return pieces;
}

function subtractObbsFromPolyhedra(
  initial: readonly ConvexPolyhedron3D[],
  obbs: readonly OrientedBoxHalfSpaces[],
): ConvexPolyhedron3D[] {
  let current = [...initial];
  for (const obb of obbs) {
    if (current.length === 0) break;
    const next: ConvexPolyhedron3D[] = [];
    for (const poly of current) {
      for (const piece of subtractSingleObbFromPolyhedron(poly, obb)) {
        next.push(piece);
      }
    }
    current = next;
  }
  return current;
}

function packPointsToFloat32(points: readonly Vec3[]): Float32Array {
  const arr = new Float32Array(points.length * 3);
  for (let i = 0; i < points.length; i++) {
    const pt = requireWaterValue(points[i]);
    arr[i * 3] = pt[0];
    arr[i * 3 + 1] = pt[1];
    arr[i * 3 + 2] = pt[2];
  }
  return arr;
}

function transformPolyhedronInverse(
  poly: ConvexPolyhedron3D,
  worldMatrixM: readonly number[],
): ConvexPolyhedron3D | undefined {
  const det3x3 =
    requireWaterValue(worldMatrixM[0]) *
      (requireWaterValue(worldMatrixM[5]) * requireWaterValue(worldMatrixM[10]) -
        requireWaterValue(worldMatrixM[6]) * requireWaterValue(worldMatrixM[9])) -
    requireWaterValue(worldMatrixM[4]) *
      (requireWaterValue(worldMatrixM[1]) * requireWaterValue(worldMatrixM[10]) -
        requireWaterValue(worldMatrixM[2]) * requireWaterValue(worldMatrixM[9])) +
    requireWaterValue(worldMatrixM[8]) *
      (requireWaterValue(worldMatrixM[1]) * requireWaterValue(worldMatrixM[6]) -
        requireWaterValue(worldMatrixM[2]) * requireWaterValue(worldMatrixM[5]));
  if (!Number.isFinite(det3x3) || Math.abs(det3x3) <= 1e-12) return undefined;
  const flipWinding = det3x3 < 0;

  const faces: (readonly Vec3[])[] = [];
  for (const face of poly.faces) {
    const mapped: Vec3[] = [];
    for (const pt of face) {
      const inv = inverseTransformPoint(worldMatrixM, pt);
      if (!inv) return undefined;
      mapped.push([inv[0], inv[1], inv[2]]);
    }
    if (flipWinding) mapped.reverse();
    faces.push(mapped);
  }
  return { faces };
}

/**
 * Implementation of `WaterBooleanUtils::ClusterExclusionVolumes`
 * (`WaterBooleanUtils.cpp:363-438`).
 */
function clusterExclusionVolumes(
  volumes: readonly OrientedBoxHalfSpaces[],
  boxExpandSizeM: number,
): (readonly OrientedBoxHalfSpaces[])[] {
  const numVolumes = volumes.length;
  if (numVolumes === 0) return [];
  if (numVolumes === 1) return [[requireWaterValue(volumes[0])]];

  const clusters: OrientedBoxHalfSpaces[][] = [[requireWaterValue(volumes[0])]];
  const clusterBounds: AxisAlignedBox3D[] = [
    padBox3D(requireWaterValue(volumes[0]).bounds, boxExpandSizeM),
  ];

  for (let k = 1; k < numVolumes; k++) {
    const vol = requireWaterValue(volumes[k]);
    const volBounds = padBox3D(vol.bounds, boxExpandSizeM);
    let intersected = false;
    for (let ci = 0; ci < clusters.length; ci++) {
      const cBounds = requireWaterValue(clusterBounds[ci]);
      if (boxesIntersect3D(cBounds, volBounds)) {
        expandBoxByBox(cBounds, volBounds);
        requireWaterValue(clusters[ci]).push(vol);
        intersected = true;
        break;
      }
    }
    if (!intersected) {
      clusters.push([vol]);
      clusterBounds.push(volBounds);
    }
  }

  let merged = true;
  while (merged) {
    merged = false;
    for (let i = 0; i < clusters.length && !merged; i++) {
      for (let j = i + 1; j < clusters.length; j++) {
        const bi = requireWaterValue(clusterBounds[i]);
        const bj = requireWaterValue(clusterBounds[j]);
        if (boxesIntersect3D(bi, bj)) {
          const targetCluster = requireWaterValue(clusters[i]);
          for (const item of requireWaterValue(clusters[j])) {
            targetCluster.push(item);
          }
          expandBoxByBox(bi, bj);
          clusters.splice(j, 1);
          clusterBounds.splice(j, 1);
          merged = true;
          break;
        }
      }
    }
  }
  return clusters;
}

/**
 * Implementation of `WaterBooleanUtils::FindRemainingBoxSpaceXY` in ForgeaX XZ horizontal plane
 * (`WaterBooleanUtils.cpp:440-475`).
 */
function findRemainingBoxSpaceXZ(
  outerBox: AxisAlignedBox3D,
  removeBox: AxisAlignedBox3D,
  boxesOut: AxisAlignedBox3D[],
): void {
  if (!boxesIntersect3D(outerBox, removeBox)) {
    boxesOut.push({ ...outerBox });
    return;
  }

  const leftBox: AxisAlignedBox3D = {
    ...outerBox,
    maxX: Math.max(removeBox.minX, outerBox.minX),
  };
  const rightBox: AxisAlignedBox3D = {
    ...outerBox,
    minX: Math.min(removeBox.maxX, outerBox.maxX),
  };
  const middleBox: AxisAlignedBox3D = {
    ...outerBox,
    minX: leftBox.maxX,
    maxX: rightBox.minX,
  };
  const topBox: AxisAlignedBox3D = {
    ...middleBox,
    minZ: Math.min(removeBox.maxZ, middleBox.maxZ),
  };
  const bottomBox: AxisAlignedBox3D = {
    ...middleBox,
    maxZ: Math.max(removeBox.minZ, middleBox.minZ),
  };

  for (const candidate of [leftBox, rightBox, topBox, bottomBox]) {
    if (boxVolume3D(candidate) > MIN_CONVEX_VOLUME_M3) {
      boxesOut.push(candidate);
    }
  }
}

/**
 * Implementation of `WaterBooleanUtils::FillEmptySpaceAroundBoxesXY` in ForgeaX XZ plane
 * (`WaterBooleanUtils.cpp:477-507`).
 */
function fillEmptySpaceAroundBoxesXZ(
  outerBox: AxisAlignedBox3D,
  contentBoxes: readonly AxisAlignedBox3D[],
  overlapAmountM: number,
): AxisAlignedBox3D[] {
  let currentSet: AxisAlignedBox3D[] = [{ ...outerBox }];
  for (const contentBox of contentBoxes) {
    const nextSet: AxisAlignedBox3D[] = [];
    for (const currentBox of currentSet) {
      findRemainingBoxSpaceXZ(currentBox, contentBox, nextSet);
    }
    currentSet = nextSet;
  }
  return currentSet.map((box) => ({
    minX: box.minX - overlapAmountM,
    minY: box.minY,
    minZ: box.minZ - overlapAmountM,
    maxX: box.maxX + overlapAmountM,
    maxY: box.maxY,
    maxZ: box.maxZ + overlapAmountM,
  }));
}

/**
 * Implementation of `WaterBooleanUtils::IsConvex` (`WaterBooleanUtils.cpp:509-560`).
 */
function isPolygon2DConvex(vertices: readonly Vec2[]): boolean {
  const n = vertices.length;
  if (n < 3) return false;
  let turningSide = 0;
  for (let i = 0; i < n; i++) {
    const prev = requireWaterValue(vertices[i]);
    const curr = requireWaterValue(vertices[(i + 1) % n]);
    const next = requireWaterValue(vertices[(i + 2) % n]);
    const dx1 = curr[0] - prev[0];
    const dz1 = curr[1] - prev[1];
    const dx2 = next[0] - curr[0];
    const dz2 = next[1] - curr[1];
    const cross = dx1 * dz2 - dz1 * dx2;
    const lenScale = Math.hypot(dx1, dz1) * Math.hypot(dx2, dz2);
    if (lenScale <= 1e-12 || Math.abs(cross) <= 1e-7 * lenScale) continue;
    const side = cross > 0 ? 1 : -1;
    if (turningSide === 0) {
      turningSide = side;
    } else if (side * turningSide < 0) {
      return false;
    }
  }
  return turningSide !== 0;
}

/**
 * Greedy Hertel-Mehlhorn convex polygon merger matching
 * `FGeomTools2D::GenerateConvexPolygonsFromTriangles` (`LakeCollisionComponent.cpp:408`) and
 * `WaterBooleanUtils::FindConvexPairedTrisFromPlanarMesh` (`WaterBooleanUtils.cpp:863-913`).
 */
function mergeTrianglesIntoConvexPolygons2D(
  points: readonly Vec2[],
  triangles: readonly (readonly [number, number, number])[],
): Vec2[][] {
  const polys: number[][] = [];
  for (const tri of triangles) {
    const p0 = requireWaterValue(points[tri[0]]);
    const p1 = requireWaterValue(points[tri[1]]);
    const p2 = requireWaterValue(points[tri[2]]);
    const area2 = (p1[0] - p0[0]) * (p2[1] - p0[1]) - (p1[1] - p0[1]) * (p2[0] - p0[0]);
    if (Math.abs(area2) <= MIN_POLYGON_AREA_M2) continue;
    polys.push(area2 > 0 ? [tri[0], tri[1], tri[2]] : [tri[0], tri[2], tri[1]]);
  }

  let didMerge = true;
  while (didMerge) {
    didMerge = false;
    for (let i = 0; i < polys.length && !didMerge; i++) {
      const polyA = requireWaterValue(polys[i]);
      for (let j = i + 1; j < polys.length && !didMerge; j++) {
        const polyB = requireWaterValue(polys[j]);
        const merged = tryMergeAdjacentConvexIndices(polyA, polyB, points);
        if (merged !== undefined) {
          polys[i] = merged;
          polys.splice(j, 1);
          didMerge = true;
        }
      }
    }
  }

  return polys.map((indices) => indices.map((idx) => requireWaterValue(points[idx])));
}

function tryMergeAdjacentConvexIndices(
  polyA: readonly number[],
  polyB: readonly number[],
  points: readonly Vec2[],
): number[] | undefined {
  for (let edgeA = 0; edgeA < polyA.length; edgeA++) {
    const a0 = requireWaterValue(polyA[edgeA]);
    const a1 = requireWaterValue(polyA[(edgeA + 1) % polyA.length]);
    for (let edgeB = 0; edgeB < polyB.length; edgeB++) {
      const b0 = requireWaterValue(polyB[edgeB]);
      const b1 = requireWaterValue(polyB[(edgeB + 1) % polyB.length]);
      if (a0 === b1 && a1 === b0) {
        const candidate: number[] = [];
        for (let k = 0; k <= edgeA; k++) {
          candidate.push(requireWaterValue(polyA[k]));
        }
        for (let k = 1; k < polyB.length - 1; k++) {
          candidate.push(requireWaterValue(polyB[(edgeB + 1 + k) % polyB.length]));
        }
        for (let k = edgeA + 1; k < polyA.length; k++) {
          candidate.push(requireWaterValue(polyA[k]));
        }
        const coords = candidate.map((idx) => requireWaterValue(points[idx]));
        if (isPolygon2DConvex(coords)) {
          return candidate;
        }
        return undefined;
      }
    }
  }
  return undefined;
}

/**
 * Implementation of `WaterBooleanUtils::GenerateSubtractSweepConvexDecomposition`
 * (`WaterBooleanUtils.cpp:924-1050`):
 *   1. Computes 64-bin vertical vertex histogram across `[minY, maxY]`;
 *   2. Picks `BaseY` from the largest interior bin `1..62` (fallback `0.5 * (minY + maxY)` when empty);
 *   3. Emits `CollisionBaseBox` `[minY, BaseY]` + sweeps upward-facing (`dot(N, +Y) > 0.95`) cut faces
 *      down to `BaseY`.
 */
function computeHistogramCutBaseY(
  allVertices: readonly Vec3[],
  minY: number,
  maxY: number,
): number {
  const yHeight = maxY - minY;
  const yHistogram = new Int32Array(HISTOGRAM_INTERVAL_STEPS);
  const binMaxY = new Float64Array(HISTOGRAM_INTERVAL_STEPS).fill(-Infinity);

  for (const pos of allVertices) {
    const yt = (pos[1] - minY) / yHeight;
    const bin = clampScalar(
      Math.trunc(yt * HISTOGRAM_INTERVAL_STEPS),
      0,
      HISTOGRAM_INTERVAL_STEPS - 1,
    );
    yHistogram[bin] = (yHistogram[bin] ?? 0) + 1;
    const currentBinMax = binMaxY[bin] ?? -Infinity;
    if (pos[1] > currentBinMax) {
      binMaxY[bin] = pos[1];
    }
  }

  let maxBinIndex = 1;
  for (let binIdx = 2; binIdx < HISTOGRAM_INTERVAL_STEPS - 1; binIdx++) {
    if ((yHistogram[binIdx] ?? 0) > (yHistogram[maxBinIndex] ?? 0)) {
      maxBinIndex = binIdx;
    }
  }

  if (maxBinIndex === 1 && (yHistogram[1] ?? 0) === 0) {
    return 0.5 * (minY + maxY);
  }
  const chosenMax = binMaxY[maxBinIndex];
  return chosenMax !== undefined && Number.isFinite(chosenMax) ? chosenMax : 0.5 * (minY + maxY);
}

interface UpwardPlanarCutMesh {
  readonly planarPoints: readonly Vec2[];
  readonly planarPointTopY: readonly number[];
  readonly planarTris: readonly (readonly [number, number, number])[];
}

function extractUpwardCutPlanarMesh(
  localPolyhedra: readonly ConvexPolyhedron3D[],
  cutY: number,
): UpwardPlanarCutMesh {
  const upNormal: Vec3 = [0, 1, 0];
  const planarPoints: Vec2[] = [];
  const planarPointTopY: number[] = [];
  const planarTris: [number, number, number][] = [];

  const addPlanarVertex = (pt: Vec3): number => {
    for (let idx = 0; idx < planarPoints.length; idx++) {
      const existing = requireWaterValue(planarPoints[idx]);
      const sameXZ = Math.hypot(pt[0] - existing[0], pt[2] - existing[1]) <= 1e-4;
      if (sameXZ && Math.abs(pt[1] - requireWaterValue(planarPointTopY[idx])) <= 1e-4) {
        return idx;
      }
    }
    planarPoints.push([pt[0], pt[2]]);
    planarPointTopY.push(pt[1]);
    return planarPoints.length - 1;
  };

  for (const poly of localPolyhedra) {
    const cutPoly = clipConvexPolyhedronKeepAbove(poly, upNormal, cutY);
    if (!cutPoly) continue;
    appendUpwardFacesFromCutPoly(cutPoly, upNormal, addPlanarVertex, planarTris);
  }

  return { planarPoints, planarPointTopY, planarTris };
}

function appendUpwardFacesFromCutPoly(
  cutPoly: ConvexPolyhedron3D,
  upNormal: Vec3,
  addPlanarVertex: (pt: Vec3) => number,
  planarTris: [number, number, number][],
): void {
  for (const face of cutPoly.faces) {
    const normal = polygonNormal3D(face);
    if (!normal || vec3Dot(normal, upNormal) <= UPWARD_FACE_DOT_THRESHOLD) continue;
    const index0 = addPlanarVertex(requireWaterValue(face[0]));
    for (let corner = 1; corner + 1 < face.length; corner++) {
      const index1 = addPlanarVertex(requireWaterValue(face[corner]));
      const index2 = addPlanarVertex(requireWaterValue(face[corner + 1]));
      if (index0 !== index1 && index1 !== index2 && index2 !== index0) {
        planarTris.push([index0, index1, index2]);
      }
    }
  }
}

function resolvePolygon2DTopY(
  poly2D: readonly Vec2[],
  planarPoints: readonly Vec2[],
  planarPointTopY: readonly number[],
  fallbackMaxY: number,
): number {
  let topYM = -Infinity;
  for (const vertex2D of poly2D) {
    for (let idx = 0; idx < planarPoints.length; idx++) {
      const existing = requireWaterValue(planarPoints[idx]);
      if (Math.hypot(vertex2D[0] - existing[0], vertex2D[1] - existing[1]) <= 1e-4) {
        topYM = Math.max(topYM, requireWaterValue(planarPointTopY[idx]));
      }
    }
  }
  return Number.isFinite(topYM) ? topYM : fallbackMaxY;
}

function generateSubtractSweepConvexDecomposition(
  localPolyhedra: readonly ConvexPolyhedron3D[],
): Readonly<{
  baseBox: AxisAlignedBox3D | undefined;
  convexPieces: readonly Float32Array[];
}> {
  const bounds = createEmptyBox3D();
  const allVertices: Vec3[] = [];
  for (const poly of localPolyhedra) {
    for (const vertex of collectUniquePolyhedronVertices(poly)) {
      allVertices.push(vertex);
      expandBoxByPoint(bounds, vertex);
    }
  }
  if (allVertices.length === 0 || !(bounds.maxY > bounds.minY + UE_SMALL_NUMBER)) {
    return { baseBox: undefined, convexPieces: [] };
  }

  const baseY = computeHistogramCutBaseY(allVertices, bounds.minY, bounds.maxY);
  const baseBox: AxisAlignedBox3D | undefined =
    baseY > bounds.minY + CUT_PLANE_EPSILON_M ? { ...bounds, maxY: baseY } : undefined;

  const { planarPoints, planarPointTopY, planarTris } = extractUpwardCutPlanarMesh(
    localPolyhedra,
    baseY + CUT_PLANE_EPSILON_M,
  );
  const merged2DPolys = mergeTrianglesIntoConvexPolygons2D(planarPoints, planarTris);
  const sweepBottomY = baseBox ? baseY : bounds.minY;
  const convexPieces: Float32Array[] = [];

  for (const poly2D of merged2DPolys) {
    if (poly2D.length < 3) continue;
    const topYM = resolvePolygon2DTopY(poly2D, planarPoints, planarPointTopY, bounds.maxY);
    if (topYM <= sweepBottomY + CUT_PLANE_EPSILON_M) continue;
    const hullPts: Vec3[] = [];
    for (const [coordX, coordZ] of poly2D) {
      hullPts.push([coordX, sweepBottomY, coordZ], [coordX, topYM, coordZ]);
    }
    convexPieces.push(packPointsToFloat32(hullPts));
  }

  return { baseBox, convexPieces };
}

function makeConvexCompoundShape(
  id: string,
  revision: number,
  pieces: readonly Float32Array[],
  collisionGroups: number | undefined,
): ConvexCompoundShapeInput {
  return {
    id,
    revision,
    kind: 'convex-compound',
    origin: ZERO_ORIGIN,
    rotation: IDENTITY_QUAT,
    pieces,
    isSensor: true,
    ...(collisionGroups !== undefined ? { collisionGroups } : {}),
  };
}

/**
 * Implementation of `WaterBody (ocean)::OnUpdateBody` +
 * `WaterBooleanUtils::BuildOceanCollisionComponents`
 * (`WaterBodyOceanComponent.cpp:590-718`, `WaterBooleanUtils.cpp:1052-1142`).
 */
function buildUnscaledBodyWorldMatrix16(m: readonly number[]): readonly number[] | undefined {
  const m00 = requireWaterValue(m[0]);
  const m01 = requireWaterValue(m[1]);
  const m02 = requireWaterValue(m[2]);
  const m10 = requireWaterValue(m[4]);
  const m11 = requireWaterValue(m[5]);
  const m12 = requireWaterValue(m[6]);
  const m20 = requireWaterValue(m[8]);
  const m21 = requireWaterValue(m[9]);
  const m22 = requireWaterValue(m[10]);
  const len0 = Math.hypot(m00, m01, m02);
  const len1 = Math.hypot(m10, m11, m12);
  const len2 = Math.hypot(m20, m21, m22);
  if (!(len0 > 1e-8 && len1 > 1e-8 && len2 > 1e-8)) {
    return undefined;
  }
  const unscaled: readonly number[] = [
    m00 / len0,
    m01 / len0,
    m02 / len0,
    0,
    m10 / len1,
    m11 / len1,
    m12 / len1,
    0,
    m20 / len2,
    m21 / len2,
    m22 / len2,
    0,
    requireWaterValue(m[12]),
    requireWaterValue(m[13]),
    requireWaterValue(m[14]),
    1,
  ];
  return inverseTransformPoint(unscaled, ZERO_ORIGIN) !== undefined ? unscaled : undefined;
}

function boxesStrictlyOverlap3D(left: AxisAlignedBox3D, right: AxisAlignedBox3D): boolean {
  const eps = 1e-6;
  return (
    left.minX < right.maxX - eps &&
    left.maxX > right.minX + eps &&
    left.minY < right.maxY - eps &&
    left.maxY > right.minY + eps &&
    left.minZ < right.maxZ - eps &&
    left.maxZ > right.minZ + eps
  );
}

function packLocalPolyhedronPoints(poly: ConvexPolyhedron3D): Float32Array | undefined {
  const pts = collectUniquePolyhedronVertices(poly);
  return pts.length >= 4 ? packPointsToFloat32(pts) : undefined;
}

function packWorldBoxInUnscaledBodyFrame(
  worldBox: AxisAlignedBox3D,
  unscaledBodyMatrixM: readonly number[],
): Float32Array | undefined {
  const localPoly = transformPolyhedronInverse(
    boxToConvexPolyhedron(worldBox),
    unscaledBodyMatrixM,
  );
  return localPoly !== undefined ? packLocalPolyhedronPoints(localPoly) : undefined;
}

function transformWorldHullToUnscaledBodyFrame(
  worldHull: Float32Array,
  unscaledBodyMatrixM: readonly number[],
): Float32Array | undefined {
  const localVerts = new Float32Array(worldHull.length);
  for (let offset = 0; offset + 2 < worldHull.length; offset += 3) {
    const localPt = inverseTransformPoint(unscaledBodyMatrixM, [
      requireWaterValue(worldHull[offset]),
      requireWaterValue(worldHull[offset + 1]),
      requireWaterValue(worldHull[offset + 2]),
    ]);
    if (!localPt) {
      return undefined;
    }
    localVerts[offset] = localPt[0];
    localVerts[offset + 1] = localPt[1];
    localVerts[offset + 2] = localPt[2];
  }
  return localVerts.length >= 12 ? localVerts : undefined;
}

function buildOceanExclusionClusterShape(
  clusterIdx: number,
  volumeSet: readonly OrientedBoxHalfSpaces[],
  worldBox: AxisAlignedBox3D,
  unscaledBodyMatrixM: readonly number[],
  revision: number,
  collisionGroups: number | undefined,
  meshBufferWidthM: number,
): { readonly clippedWorldBox: AxisAlignedBox3D; readonly shape?: DerivedShapeInput } | undefined {
  const meshBoxBounds = createEmptyBox3D();
  for (const vol of volumeSet) {
    expandBoxByBox(meshBoxBounds, vol.bounds);
  }

  const clippedWorldBox: AxisAlignedBox3D = {
    minX: Math.max(worldBox.minX, meshBoxBounds.minX - meshBufferWidthM),
    minY: worldBox.minY,
    minZ: Math.max(worldBox.minZ, meshBoxBounds.minZ - meshBufferWidthM),
    maxX: Math.min(worldBox.maxX, meshBoxBounds.maxX + meshBufferWidthM),
    maxY: worldBox.maxY,
    maxZ: Math.min(worldBox.maxZ, meshBoxBounds.maxZ + meshBufferWidthM),
  };
  if (boxVolume3D(clippedWorldBox) <= MIN_CONVEX_VOLUME_M3) {
    return undefined;
  }

  const worldSubtractPieces = subtractObbsFromPolyhedra(
    [boxToConvexPolyhedron(clippedWorldBox)],
    volumeSet,
  );
  // Keep subtraction pieces in world space for Y-up histogram sweep decomposition, then project
  // every resulting convex hull into the unscaled rigid-body local frame (OceanCollisionComponent.cpp:77-110).
  const { baseBox, convexPieces } = generateSubtractSweepConvexDecomposition(worldSubtractPieces);
  const clusterLocalPieces: Float32Array[] = [];
  if (baseBox && boxVolume3D(baseBox) > MIN_CONVEX_VOLUME_M3) {
    const baseHull = packWorldBoxInUnscaledBodyFrame(baseBox, unscaledBodyMatrixM);
    if (baseHull) {
      clusterLocalPieces.push(baseHull);
    }
  }
  for (const worldHull of convexPieces) {
    const localVerts = transformWorldHullToUnscaledBodyFrame(worldHull, unscaledBodyMatrixM);
    if (localVerts) {
      clusterLocalPieces.push(localVerts);
    }
  }
  const shape =
    clusterLocalPieces.length > 0
      ? makeConvexCompoundShape(
          `OceanCollisionComponent_${clusterIdx}`,
          revision,
          clusterLocalPieces,
          collisionGroups,
        )
      : undefined;
  return { clippedWorldBox, ...(shape ? { shape } : {}) };
}

function appendOceanFillBoxShapes(
  worldBox: AxisAlignedBox3D,
  meshBoxes: readonly AxisAlignedBox3D[],
  unscaledBodyMatrixM: readonly number[],
  revision: number,
  collisionGroups: number | undefined,
  boxOverlapM: number,
  shapes: DerivedShapeInput[],
): void {
  let boxCounter = 0;
  const fillBoxes = fillEmptySpaceAroundBoxesXZ(worldBox, meshBoxes, boxOverlapM);
  for (const worldFillBox of fillBoxes) {
    if (boxVolume3D(worldFillBox) <= MIN_CONVEX_VOLUME_M3) continue;
    const fillHull = packWorldBoxInUnscaledBodyFrame(worldFillBox, unscaledBodyMatrixM);
    if (!fillHull) continue;
    shapes.push(
      makeConvexCompoundShape(
        `OceanBoxCollisionComponent_${boxCounter++}`,
        revision,
        [fillHull],
        collisionGroups,
      ),
    );
  }
}

function buildOceanCollisionShapes(
  descriptor: WaterBodyCollisionDescriptor,
  bodyWorldMatrixM: readonly number[],
  exclusions: readonly WaterExclusionVolumeSnapshot[],
  revision: number,
  collisionGroups: number | undefined,
  meshBufferWidthM: number,
  boxOverlapM: number,
): Result<readonly DerivedShapeInput[], WaterError> {
  const boxDesc = descriptor.box;
  if (!boxDesc) {
    return ok([]);
  }

  const unscaledBodyMatrixM = buildUnscaledBodyWorldMatrix16(bodyWorldMatrixM);
  if (!unscaledBodyMatrixM) {
    return candidateError(
      'invertible WaterBody worldMatrixM',
      'provide non-singular body transform',
    );
  }

  // WaterBodyOceanComponent.cpp:603-610: TransformPositionNoScale(OceanBoxLocation) + world OceanBoxExtent.
  // OceanCollisionExtents is specified in world-space regardless of actor scale.
  const worldOrigin = transformPoint(unscaledBodyMatrixM, boxDesc.centerM);
  const worldExtent = boxDesc.halfExtentsM;
  const worldBox: AxisAlignedBox3D = {
    minX: worldOrigin[0] - worldExtent[0],
    minY: worldOrigin[1] - worldExtent[1],
    minZ: worldOrigin[2] - worldExtent[2],
    maxX: worldOrigin[0] + worldExtent[0],
    maxY: worldOrigin[1] + worldExtent[1],
    maxZ: worldOrigin[2] + worldExtent[2],
  };

  const intersectingVolumes: OrientedBoxHalfSpaces[] = [];
  for (const volume of exclusions) {
    const worldObb = buildOrientedBoxHalfSpaces(volume);
    if (!worldObb) continue;
    if (boxesStrictlyOverlap3D(worldBox, worldObb.bounds)) {
      intersectingVolumes.push(worldObb);
    }
  }

  // Early-out when no exclusion volumes intersect (WaterBooleanUtils.cpp:1079-1084).
  if (intersectingVolumes.length === 0) {
    const boxHull = packWorldBoxInUnscaledBodyFrame(worldBox, unscaledBodyMatrixM);
    if (!boxHull) {
      return candidateError(
        'invertible WaterBody worldMatrixM',
        'provide non-singular body transform',
      );
    }
    return ok([
      makeConvexCompoundShape('OceanCollisionComponent_0', revision, [boxHull], collisionGroups),
    ]);
  }

  const clusters = clusterExclusionVolumes(intersectingVolumes, meshBufferWidthM);
  const shapes: DerivedShapeInput[] = [];
  const meshBoxes: AxisAlignedBox3D[] = [];

  for (let clusterIdx = 0; clusterIdx < clusters.length; clusterIdx++) {
    const clusterResult = buildOceanExclusionClusterShape(
      clusterIdx,
      requireWaterValue(clusters[clusterIdx]),
      worldBox,
      unscaledBodyMatrixM,
      revision,
      collisionGroups,
      meshBufferWidthM,
    );
    if (!clusterResult) continue;
    if (clusterResult.shape) {
      shapes.push(clusterResult.shape);
    }
    meshBoxes.push(clusterResult.clippedWorldBox);
  }

  appendOceanFillBoxShapes(
    worldBox,
    meshBoxes,
    unscaledBodyMatrixM,
    revision,
    collisionGroups,
    boxOverlapM,
    shapes,
  );

  return ok(shapes);
}

function extrudeConvexPolygon2DToPolyhedron(
  poly2D: readonly Vec2[],
  minYM: number,
  maxYM: number,
): ConvexPolyhedron3D {
  const ccw = signedRingArea(poly2D) >= 0 ? [...poly2D] : [...poly2D].reverse();
  const n = ccw.length;
  const bottomPts: Vec3[] = ccw.map(([x, z]) => [x, minYM, z]);
  const topPts: Vec3[] = ccw.map(([x, z]) => [x, maxYM, z]);

  // ForgeaX RH Y-up: signedArea > 0 in (X, Z) has cross([dx1,0,dz1],[dx2,0,dz2]).y = -(dx1*dz2 - dz1*dx2) < 0 (-Y).
  // So bottom face (-Y normal) uses ccw order, and top face (+Y normal) uses reversed order.
  const faces: (readonly Vec3[])[] = [[...topPts].reverse(), bottomPts];
  for (let i = 0; i < n; i++) {
    const next = (i + 1) % n;
    const b0 = requireWaterValue(bottomPts[i]);
    const b1 = requireWaterValue(bottomPts[next]);
    const t1 = requireWaterValue(topPts[next]);
    const t0 = requireWaterValue(topPts[i]);
    // Side normal check: ensure outward CCW orientation.
    const rawSide = [b0, t0, t1, b1];
    const centroidX = ccw.reduce((acc, p) => acc + p[0], 0) / n;
    const centroidZ = ccw.reduce((acc, p) => acc + p[1], 0) / n;
    const sideNormal = polygonNormal3D(rawSide);
    if (sideNormal && vec3Dot(sideNormal, [b0[0] - centroidX, 0, b0[2] - centroidZ]) < 0) {
      rawSide.reverse();
    }
    faces.push(rawSide);
  }
  return { faces };
}

function triangulateFootprintToConvex2D(
  outer: readonly Vec2[],
  holes: readonly (readonly Vec2[])[],
): Vec2[][] {
  if (outer.length < 3) return [];
  const vertices: [number, number][] = [];
  const edges: [number, number][] = [];

  const appendLoop = (ring: readonly Vec2[]): void => {
    if (ring.length < 3) return;
    const start = vertices.length;
    for (const pt of ring) {
      vertices.push([pt[0], pt[1]]);
    }
    for (let i = 0; i < ring.length; i++) {
      edges.push([start + i, start + ((i + 1) % ring.length)]);
    }
  };

  appendLoop(outer);
  for (const hole of holes) {
    appendLoop(hole);
  }
  if (vertices.length < 3) return [];

  const rawTris = cdt2d(vertices, edges, { exterior: false });
  const interiorTris: [number, number, number][] = [];
  for (const tri of rawTris) {
    const p0 = requireWaterValue(vertices[tri[0]]);
    const p1 = requireWaterValue(vertices[tri[1]]);
    const p2 = requireWaterValue(vertices[tri[2]]);
    const centroid: Vec2 = [(p0[0] + p1[0] + p2[0]) / 3.0, (p0[1] + p1[1] + p2[1]) / 3.0];
    if (polygonContainsPoint(outer, centroid, holes)) {
      interiorTris.push([tri[0], tri[1], tri[2]]);
    }
  }
  return mergeTrianglesIntoConvexPolygons2D(vertices, interiorTris);
}

function collectLocalExclusions(
  exclusions: readonly WaterExclusionVolumeSnapshot[],
  bodyWorldMatrixM: readonly number[],
  localBounds: AxisAlignedBox3D,
): OrientedBoxHalfSpaces[] {
  const result: OrientedBoxHalfSpaces[] = [];
  for (const vol of exclusions) {
    const localObb = buildOrientedBoxHalfSpaces(vol, bodyWorldMatrixM);
    if (localObb && boxesIntersect3D(localBounds, localObb.bounds)) {
      result.push(localObb);
    }
  }
  return result;
}

/**
 * 1:1 translation of `ULakeCollisionComponent::UpdateBodySetup`
 * (`LakeCollisionComponent.cpp:358-443`, `WaterBodyLakeComponent.cpp:262-275`) with 3D exclusion
 * volume subtraction.
 */
function buildLakeCollisionShapes(
  descriptor: WaterBodyCollisionDescriptor,
  bodyWorldMatrixM: readonly number[],
  exclusions: readonly WaterExclusionVolumeSnapshot[],
  revision: number,
  collisionGroups: number | undefined,
): Result<readonly DerivedShapeInput[], WaterError> {
  const minYM = descriptor.minimumYM;
  const maxYM = descriptor.maximumYM;
  if (!(maxYM > minYM + UE_KINDA_SMALL_NUMBER) || descriptor.footprint.outer.length < 3) {
    return ok([]);
  }

  const convexPolys2D = triangulateFootprintToConvex2D(
    descriptor.footprint.outer,
    descriptor.footprint.holes,
  );
  if (convexPolys2D.length === 0) return ok([]);

  const initialPrisms: ConvexPolyhedron3D[] = [];
  const lakeBounds = createEmptyBox3D();
  for (const poly2D of convexPolys2D) {
    const prism = extrudeConvexPolygon2DToPolyhedron(poly2D, minYM, maxYM);
    initialPrisms.push(prism);
    expandBoxByBox(lakeBounds, polyhedronBounds3D(prism));
  }

  const localObbs = collectLocalExclusions(exclusions, bodyWorldMatrixM, lakeBounds);
  const finalPrisms =
    localObbs.length > 0 ? subtractObbsFromPolyhedra(initialPrisms, localObbs) : initialPrisms;

  const pieces: Float32Array[] = [];
  for (const prism of finalPrisms) {
    const verts = collectUniquePolyhedronVertices(prism);
    if (verts.length >= 4 && polyhedronVolume3D(prism) > MIN_CONVEX_VOLUME_M3) {
      pieces.push(packPointsToFloat32(verts));
    }
  }
  if (pieces.length === 0) return ok([]);

  return ok([makeConvexCompoundShape('LakeCollisionComponent', revision, pieces, collisionGroups)]);
}

function buildConvexHull3DFaces(points: readonly Vec3[]): ConvexPolyhedron3D | undefined {
  const unique: Vec3[] = [];
  for (const pt of points) {
    if (!unique.some((u) => Math.hypot(pt[0] - u[0], pt[1] - u[1], pt[2] - u[2]) <= 1e-5)) {
      unique.push(pt);
    }
  }
  if (unique.length < 4) return undefined;

  let cx = 0;
  let cy = 0;
  let cz = 0;
  for (const pt of unique) {
    cx += pt[0];
    cy += pt[1];
    cz += pt[2];
  }
  const centroid: Vec3 = [cx / unique.length, cy / unique.length, cz / unique.length];

  const planeGroups: { normal: Vec3; distance: number; pts: Vec3[] }[] = [];
  const n = unique.length;
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      for (let k = j + 1; k < n; k++) {
        const pi = requireWaterValue(unique[i]);
        const pj = requireWaterValue(unique[j]);
        const pk = requireWaterValue(unique[k]);
        let normal = vec3Normalize(vec3Cross(vec3Sub(pj, pi), vec3Sub(pk, pi)));
        if (!normal) continue;
        if (vec3Dot(normal, vec3Sub(pi, centroid)) < 0) {
          normal = [-normal[0], -normal[1], -normal[2]];
        }
        const dist = vec3Dot(normal, pi);
        let isHullPlane = true;
        for (let m = 0; m < n; m++) {
          if (vec3Dot(normal, requireWaterValue(unique[m])) > dist + 1e-4) {
            isHullPlane = false;
            break;
          }
        }
        if (!isHullPlane) continue;

        const already = planeGroups.some(
          (g) => vec3Dot(g.normal, normal) > 0.9999 && Math.abs(g.distance - dist) <= 1e-4,
        );
        if (already) continue;

        const coplanar = unique.filter((pt) => Math.abs(vec3Dot(normal, pt) - dist) <= 1e-4);
        if (coplanar.length >= 3) {
          planeGroups.push({ normal, distance: dist, pts: coplanar });
        }
      }
    }
  }

  const faces: (readonly Vec3[])[] = [];
  for (const group of planeGroups) {
    const ordered = buildOrderedPlanarCapFace(group.pts, group.normal);
    if (ordered.length >= 3) faces.push(ordered);
  }
  return faces.length >= 4 ? { faces } : undefined;
}

/**
 * Implementation of `WaterBody (river)::UpdateSplineMesh`
 * (`WaterBodyRiverComponent.cpp:510-581`) with 3D exclusion volume subtraction.
 */
function buildRiverCollisionShapes(
  descriptor: WaterBodyCollisionDescriptor,
  bodyWorldMatrixM: readonly number[],
  exclusions: readonly WaterExclusionVolumeSnapshot[],
  revision: number,
  collisionGroups: number | undefined,
): Result<readonly DerivedShapeInput[], WaterError> {
  const segmentConvexes = descriptor.riverSegmentConvexes;
  if (!segmentConvexes || segmentConvexes.length === 0) return ok([]);

  const shapes: DerivedShapeInput[] = [];
  for (let segIdx = 0; segIdx < segmentConvexes.length; segIdx++) {
    const segHulls = requireWaterValue(segmentConvexes[segIdx]);
    const segBounds = createEmptyBox3D();
    for (const hull of segHulls) {
      for (const pt of hull) {
        expandBoxByPoint(segBounds, pt);
      }
    }
    const localObbs = collectLocalExclusions(exclusions, bodyWorldMatrixM, segBounds);
    const pieces: Float32Array[] = [];

    if (localObbs.length === 0) {
      for (const hull of segHulls) {
        if (hull.length >= 4) {
          pieces.push(packPointsToFloat32(hull));
        }
      }
    } else {
      for (const hull of segHulls) {
        const poly = buildConvexHull3DFaces(hull);
        if (!poly) continue;
        for (const piece of subtractObbsFromPolyhedra([poly], localObbs)) {
          const verts = collectUniquePolyhedronVertices(piece);
          if (verts.length >= 4 && polyhedronVolume3D(piece) > MIN_CONVEX_VOLUME_M3) {
            pieces.push(packPointsToFloat32(verts));
          }
        }
      }
    }

    if (pieces.length > 0) {
      shapes.push(
        makeConvexCompoundShape(
          `RiverSplineMeshComponent_${segIdx}`,
          revision,
          pieces,
          collisionGroups,
        ),
      );
    }
  }
  return ok(shapes);
}

/**  `S_WaterPlane_256` `BodySetup_0::AggGeom::BoxElems[0]` solid depth = 128 cm = 1.28 m. */
const WATER_CUSTOM_PLANE_DEFAULT_DEPTH_M = 1.28;
const CUSTOM_PLANAR_THICKNESS_EPS_M = 1e-3;
const CUSTOM_DIRECT_HULL_MAX_VERTS = 64;

function resolveCustomPlanarExtrudeDepthM(body: WaterBodyAsset): number {
  const fixedDepth =
    body.fixedWaterDepthM !== undefined && body.fixedWaterDepthM > 0
      ? body.fixedWaterDepthM
      : undefined;
  const channelDepth =
    body.channelDepthM !== undefined && body.channelDepthM > 0 ? body.channelDepthM : undefined;
  return Math.max(
    UE_KINDA_SMALL_NUMBER,
    fixedDepth ?? channelDepth ?? WATER_CUSTOM_PLANE_DEFAULT_DEPTH_M,
  );
}

function extractCustomMeshGeometry(
  customMesh: NonNullable<WaterBodyCollisionDescriptor['customMesh']>,
): {
  readonly verts: readonly Vec3[];
  readonly tris: readonly (readonly [Vec3, Vec3, Vec3])[];
  readonly bounds: AxisAlignedBox3D;
} {
  const verts: Vec3[] = [];
  const bounds = createEmptyBox3D();
  for (let i = 0; i + 2 < customMesh.vertices.length; i += 3) {
    const pt: Vec3 = [
      requireWaterValue(customMesh.vertices[i]),
      requireWaterValue(customMesh.vertices[i + 1]),
      requireWaterValue(customMesh.vertices[i + 2]),
    ];
    verts.push(pt);
    expandBoxByPoint(bounds, pt);
  }
  const tris: (readonly [Vec3, Vec3, Vec3])[] = [];
  const vertCount = verts.length;
  for (let i = 0; i + 2 < customMesh.indices.length; i += 3) {
    const i0 = requireWaterValue(customMesh.indices[i]);
    const i1 = requireWaterValue(customMesh.indices[i + 1]);
    const i2 = requireWaterValue(customMesh.indices[i + 2]);
    if (i0 < 0 || i1 < 0 || i2 < 0 || i0 >= vertCount || i1 >= vertCount || i2 >= vertCount) {
      continue;
    }
    tris.push([
      requireWaterValue(verts[i0]),
      requireWaterValue(verts[i1]),
      requireWaterValue(verts[i2]),
    ]);
  }
  return { verts, tris, bounds };
}

function addUniquePlanarVertexXZ(points: Vec2[], x: number, z: number): number {
  for (let idx = 0; idx < points.length; idx++) {
    const existing = requireWaterValue(points[idx]);
    if (Math.hypot(x - existing[0], z - existing[1]) <= 1e-4) {
      return idx;
    }
  }
  points.push([x, z]);
  return points.length - 1;
}

function extrudeTriangles2DToPrisms(
  tris: readonly (readonly [Vec3, Vec3, Vec3])[],
  minYM: number,
  maxYM: number,
): ConvexPolyhedron3D[] {
  if (!(maxYM > minYM + UE_KINDA_SMALL_NUMBER)) return [];
  const planarPts: Vec2[] = [];
  const planarTris: [number, number, number][] = [];
  for (const [v0, v1, v2] of tris) {
    const p0 = addUniquePlanarVertexXZ(planarPts, v0[0], v0[2]);
    const p1 = addUniquePlanarVertexXZ(planarPts, v1[0], v1[2]);
    const p2 = addUniquePlanarVertexXZ(planarPts, v2[0], v2[2]);
    if (p0 !== p1 && p1 !== p2 && p2 !== p0) {
      planarTris.push([p0, p1, p2]);
    }
  }
  const convexPolys2D = mergeTrianglesIntoConvexPolygons2D(planarPts, planarTris);
  return convexPolys2D.map((poly2D) => extrudeConvexPolygon2DToPolyhedron(poly2D, minYM, maxYM));
}

function triangleLiesOnAnyHullFacePlane(
  tri: readonly [Vec3, Vec3, Vec3],
  planes: readonly HalfSpacePlane3D[],
): boolean {
  const [v0, v1, v2] = tri;
  for (const plane of planes) {
    const d0 = Math.abs(vec3Dot(plane.normal, v0) - plane.distance);
    const d1 = Math.abs(vec3Dot(plane.normal, v1) - plane.distance);
    const d2 = Math.abs(vec3Dot(plane.normal, v2) - plane.distance);
    if (d0 <= 1e-3 && d1 <= 1e-3 && d2 <= 1e-3) {
      return true;
    }
  }
  return false;
}

function tryBuildExactConvexCustomPolyhedron(
  verts: readonly Vec3[],
  tris: readonly (readonly [Vec3, Vec3, Vec3])[],
): ConvexPolyhedron3D | undefined {
  if (verts.length > CUSTOM_DIRECT_HULL_MAX_VERTS || tris.length === 0) return undefined;
  const hull = buildConvexHull3DFaces(verts);
  if (!hull || polyhedronVolume3D(hull) <= MIN_CONVEX_VOLUME_M3) return undefined;

  const hullPlanes: HalfSpacePlane3D[] = [];
  for (const face of hull.faces) {
    const normal = polygonNormal3D(face);
    if (!normal || face.length < 3) continue;
    hullPlanes.push({ normal, distance: vec3Dot(normal, requireWaterValue(face[0])) });
  }
  if (hullPlanes.length < 4) return undefined;

  for (const tri of tris) {
    if (polygonArea3D(tri) <= MIN_POLYGON_AREA_M2) continue;
    if (!triangleLiesOnAnyHullFacePlane(tri, hullPlanes)) {
      return undefined;
    }
  }
  return hull;
}

function orientClosedTrianglesOutward(
  tris: readonly (readonly [Vec3, Vec3, Vec3])[],
): (readonly [Vec3, Vec3, Vec3])[] {
  let signedVol6 = 0;
  for (const [v0, v1, v2] of tris) {
    signedVol6 += vec3Dot(v0, vec3Cross(v1, v2));
  }
  if (signedVol6 >= -1e-6) return [...tris];
  return tris.map(([v0, v1, v2]) => [v0, v2, v1] as const);
}

function extrudeTriangleElevationBuckets(
  tris: readonly (readonly [Vec3, Vec3, Vec3])[],
  anchorYM: number,
  extrudeUpwardToAnchor: boolean,
): ConvexPolyhedron3D[] {
  const flatBuckets = new Map<number, (readonly [Vec3, Vec3, Vec3])[]>();
  const out: ConvexPolyhedron3D[] = [];

  for (const tri of tris) {
    const [v0, v1, v2] = tri;
    const triMinY = Math.min(v0[1], v1[1], v2[1]);
    const triMaxY = Math.max(v0[1], v1[1], v2[1]);
    if (triMaxY - triMinY <= CUSTOM_PLANAR_THICKNESS_EPS_M) {
      const keyY = Math.round(0.5 * (triMinY + triMaxY) * 1e4) / 1e4;
      const bucket = flatBuckets.get(keyY);
      if (bucket) {
        bucket.push(tri);
      } else {
        flatBuckets.set(keyY, [tri]);
      }
      continue;
    }
    const hull = buildConvexHull3DFaces([
      v0,
      v1,
      v2,
      [v0[0], anchorYM, v0[2]],
      [v1[0], anchorYM, v1[2]],
      [v2[0], anchorYM, v2[2]],
    ]);
    if (hull && polyhedronVolume3D(hull) > MIN_CONVEX_VOLUME_M3) {
      out.push(hull);
    }
  }

  for (const [levelYM, bucketTris] of flatBuckets) {
    const minYM = extrudeUpwardToAnchor ? levelYM : anchorYM;
    const maxYM = extrudeUpwardToAnchor ? anchorYM : levelYM;
    for (const prism of extrudeTriangles2DToPrisms(bucketTris, minYM, maxYM)) {
      out.push(prism);
    }
  }
  return out;
}

function triangleProjectedAreaXZ(tri: readonly [Vec3, Vec3, Vec3]): number {
  const [a, b, c] = tri;
  return 0.5 * Math.abs((b[0] - a[0]) * (c[2] - a[2]) - (b[2] - a[2]) * (c[0] - a[0]));
}

function decomposeConcaveCustomMeshToPolyhedra(
  rawTris: readonly (readonly [Vec3, Vec3, Vec3])[],
  meshBounds: AxisAlignedBox3D,
): ConvexPolyhedron3D[] {
  const oriented = orientClosedTrianglesOutward(rawTris);
  const upwardTris: (readonly [Vec3, Vec3, Vec3])[] = [];
  const downwardTris: (readonly [Vec3, Vec3, Vec3])[] = [];
  let upAreaXZ = 0;
  let downAreaXZ = 0;
  let flatTopSurface = true;

  for (const tri of oriented) {
    const normal = polygonNormal3D(tri);
    if (!normal) continue;
    const areaXZ = triangleProjectedAreaXZ(tri);
    if (normal[1] > 1e-3 && areaXZ > MIN_POLYGON_AREA_M2) {
      upwardTris.push(tri);
      upAreaXZ += areaXZ;
      if (
        meshBounds.maxY - Math.min(tri[0][1], tri[1][1], tri[2][1]) >
        CUSTOM_PLANAR_THICKNESS_EPS_M
      ) {
        flatTopSurface = false;
      }
    } else if (normal[1] < -1e-3 && areaXZ > MIN_POLYGON_AREA_M2) {
      downwardTris.push(tri);
      downAreaXZ += areaXZ;
    }
  }

  if (flatTopSurface && upAreaXZ > MIN_POLYGON_AREA_M2 && downAreaXZ >= 0.98 * upAreaXZ) {
    const floorPrisms = extrudeTriangleElevationBuckets(downwardTris, meshBounds.maxY, true);
    if (floorPrisms.length > 0) return floorPrisms;
  }
  if (upwardTris.length > 0) {
    const topPrisms = extrudeTriangleElevationBuckets(upwardTris, meshBounds.minY, false);
    if (topPrisms.length > 0) return topPrisms;
  }
  return [boxToConvexPolyhedron(meshBounds)];
}

function buildSolidCustomMeshPolyhedra(
  customMesh: NonNullable<WaterBodyCollisionDescriptor['customMesh']>,
  planarDepthM: number,
): ConvexPolyhedron3D[] {
  const { verts, tris, bounds } = extractCustomMeshGeometry(customMesh);
  if (verts.length < 3 || tris.length === 0) return [];

  if (bounds.maxY - bounds.minY <= CUSTOM_PLANAR_THICKNESS_EPS_M) {
    const topYM = bounds.maxY;
    const minYM = topYM - planarDepthM;
    const prisms = extrudeTriangles2DToPrisms(tris, minYM, topYM);
    if (prisms.length > 0) return prisms;
    return [boxToConvexPolyhedron({ ...bounds, minY: minYM, maxY: topYM })];
  }

  const exactHull = tryBuildExactConvexCustomPolyhedron(verts, tris);
  if (exactHull) return [exactHull];
  return decomposeConcaveCustomMeshToPolyhedra(tris, bounds);
}

/**
 * Implementation of `WaterBody (custom)::GetCollisionComponents` / `OnUpdateBody`
 * (`WaterBodyCustomComponent.cpp:31-39, 75-125` & `S_WaterPlane_256` solid `AggGeom`)
 * producing solid 3D `'convex-compound'` volumes with 3D `WaterExclusionVolume` subtraction.
 */
function buildCustomCollisionShapes(
  descriptor: WaterBodyCollisionDescriptor,
  body: WaterBodyAsset,
  bodyWorldMatrixM: readonly number[],
  exclusions: readonly WaterExclusionVolumeSnapshot[],
  revision: number,
  collisionGroups: number | undefined,
): Result<readonly DerivedShapeInput[], WaterError> {
  const customMesh = descriptor.customMesh;
  if (!customMesh) {
    return buildLakeCollisionShapes(
      descriptor,
      bodyWorldMatrixM,
      exclusions,
      revision,
      collisionGroups,
    );
  }
  if (customMesh.vertices.length < 9 || customMesh.indices.length < 3) {
    return ok([]);
  }

  const planarDepthM = resolveCustomPlanarExtrudeDepthM(body);
  const initialPolys = buildSolidCustomMeshPolyhedra(customMesh, planarDepthM);
  if (initialPolys.length === 0) return ok([]);

  const solidBounds = createEmptyBox3D();
  for (const poly of initialPolys) {
    expandBoxByBox(solidBounds, polyhedronBounds3D(poly));
  }

  const localObbs = collectLocalExclusions(exclusions, bodyWorldMatrixM, solidBounds);
  const finalPolys =
    localObbs.length > 0 ? subtractObbsFromPolyhedra(initialPolys, localObbs) : initialPolys;

  const pieces: Float32Array[] = [];
  for (const poly of finalPolys) {
    const verts = collectUniquePolyhedronVertices(poly);
    if (verts.length >= 4 && polyhedronVolume3D(poly) > MIN_CONVEX_VOLUME_M3) {
      pieces.push(packPointsToFloat32(verts));
    }
  }
  if (pieces.length === 0) return ok([]);

  return ok([makeConvexCompoundShape('CustomMeshComponent', revision, pieces, collisionGroups)]);
}

/**
 * Builds the ForgeaX derived physics collision candidate for a `WaterBodyAsset`.
 */
export function buildWaterPhysicsCandidateInput(
  input: BuildWaterPhysicsCandidateOptions,
): Result<WaterPhysicsCandidateResult, WaterError> {
  const { entity, sourceKey, revision, body, bodyWorldMatrixM } = input;
  const worldMatrixM = isValidMatrix16(bodyWorldMatrixM)
    ? bodyWorldMatrixM
    : IDENTITY_WORLD_MATRIX_M;
  if (!isValidMatrix16(bodyWorldMatrixM)) {
    return candidateError('16-element finite bodyWorldMatrixM', 'supply a valid 4x4 affine matrix');
  }

  const exclusions = input.exclusionVolumes ?? [];
  const descriptor = body.geometrySnapshot?.collisionDescriptor ?? null;
  if (!body.collision.enabled || body.collision.type === 'none' || descriptor === null) {
    return ok({
      entity,
      revision,
      sourceKey,
      bodyType: body.type,
      shapes: [],
      ...(body.type === 'ocean' ? {} : { sourceTransform: { sceneMatrix: worldMatrixM } }),
    });
  }

  const collisionGroups = body.collision.collisionGroups;
  let shapesRes: Result<readonly DerivedShapeInput[], WaterError>;
  switch (body.type) {
    case 'ocean':
      shapesRes = buildOceanCollisionShapes(
        descriptor,
        worldMatrixM,
        exclusions,
        revision,
        collisionGroups,
        input.oceanMeshBufferWidthM ?? WATER_OCEAN_COLLISION_MESH_BUFFER_WIDTH_M,
        input.oceanBoxOverlapM ?? WATER_OCEAN_COLLISION_BOX_OVERLAP_M,
      );
      break;
    case 'lake':
      shapesRes = buildLakeCollisionShapes(
        descriptor,
        worldMatrixM,
        exclusions,
        revision,
        collisionGroups,
      );
      break;
    case 'river':
      shapesRes = buildRiverCollisionShapes(
        descriptor,
        worldMatrixM,
        exclusions,
        revision,
        collisionGroups,
      );
      break;
    case 'custom':
      shapesRes = buildCustomCollisionShapes(
        descriptor,
        body,
        worldMatrixM,
        exclusions,
        revision,
        collisionGroups,
      );
      break;
  }

  if (!shapesRes.ok) return shapesRes;
  return ok({
    entity,
    revision,
    sourceKey,
    inputDigest: descriptor.digest,
    bodyType: body.type,
    shapes: shapesRes.value,
    ...(body.type === 'ocean' ? {} : { sourceTransform: { sceneMatrix: worldMatrixM } }),
  });
}
