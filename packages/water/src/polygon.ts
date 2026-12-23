// ForgeaX TypeScript implementation of 2D polygon geometry utilities with LWC local origin
// de-centering (SI metric meters, ForgeaX horizontal XZ plane).
//
//   - Engine/Source/Runtime/GeometryCore/Public/Curve/CurveUtil.h:129-299
//     (SignedArea2, ProjectToSegment, ProjectToCurve, Contains2)
//   - Engine/Source/Runtime/GeometryCore/Public/Polygon2.h:267-616
//     (TPolygon2::SignedArea, Contains, Intersects, DistanceSquared)
//   - Engine/Source/Runtime/GeometryCore/Public/Curve/GeneralPolygon2.h:239-335
//     (TGeneralPolygon2::Contains, DistanceSquared)
//   - Engine/Source/Runtime/GeometryCore/Public/SegmentTypes.h:241-338
//     (TSegment2::Intersects, FastDistanceSquared)
//   - Engine/Plugins/Experimental/Water/Source/Runtime/Private/WaterBodyLakeComponent.cpp:63-131
//   - Engine/Plugins/Experimental/Water/Source/Runtime/Private/WaterBodyOceanComponent.cpp:218-380

import { UE_SMALL_NUMBER } from './body-spline.js';
import { requireWaterValue, type Vec2 } from './contracts.js';
import { freezeVec2 } from './internal-math.js';

/** Degenerate segment squared-length threshold from CurveUtil::ProjectToSegment (CurveUtil.h:180). */
const SEGMENT_ZERO_LENGTH_TOLERANCE_SQ = 1e-16;

/** Collinearity relative cross-product epsilon (TMathUtil<double>::Epsilon, SegmentTypes.h:241). */
const SEGMENT_DOT_THRESHOLD = 1e-12;

const ORIGIN_XZ: Vec2 = Object.freeze([0.0, 0.0]);

export interface RingCrossing {
  readonly firstEdgeIndex: number;
  readonly secondEdgeIndex: number;
}

export interface SegmentClosestPoint2D {
  readonly pointXZ: Vec2;
  readonly alpha: number;
  readonly distanceSquaredM2: number;
  readonly distanceM: number;
}

export interface RingClosestPoint2D {
  readonly pointXZ: Vec2;
  readonly segmentIndex: number;
  readonly segmentAlpha: number;
  readonly distanceSquaredM2: number;
  readonly distanceM: number;
}

export interface PolygonClosestPoint2D extends RingClosestPoint2D {
  /** -1 when nearest boundary lies on outer ring; >= 0 when nearest boundary lies on holes[holeIndex]. */
  readonly holeIndex: number;
  readonly inside: boolean;
  /** Negative inside the water polygon, zero on boundary, positive outside. */
  readonly signedDistanceM: number;
}

function clampUnit(value: number): number {
  return value <= 0.0 ? 0.0 : value >= 1.0 ? 1.0 : value;
}

/**
 * LWC-safe twice signed area of a closed 2D ring in XZ meters (CurveUtil::SignedArea2 * 2,
 * CurveUtil.h:133-148). Subtracts `ring[0]` before computing cross terms so rings far from world
 * origin (e.g. LWC tile boundaries >= 10,485.76 m) retain full IEEE-754 mantissa precision.
 */
export function twiceSignedRingArea(ring: readonly Vec2[]): number {
  const count = ring.length;
  if (count < 3) {
    return 0.0;
  }
  const origin = requireWaterValue(ring[0]);
  const originX = origin[0];
  const originZ = origin[1];
  let twiceArea = 0.0;
  for (let index = 0; index < count; index++) {
    const current = requireWaterValue(ring[index]);
    const next = requireWaterValue(ring[(index + 1) % count]);
    const currentLocalX = current[0] - originX;
    const currentLocalZ = current[1] - originZ;
    const nextLocalX = next[0] - originX;
    const nextLocalZ = next[1] - originZ;
    twiceArea += currentLocalX * nextLocalZ - currentLocalZ * nextLocalX;
  }
  return Object.is(twiceArea, -0) ? 0.0 : twiceArea;
}

/**
 * Signed area of a closed 2D ring in square meters (TPolygon2::SignedArea, Polygon2.h:278-281).
 */
export function signedRingArea(ring: readonly Vec2[]): number {
  return 0.5 * twiceSignedRingArea(ring);
}

/**
 * Closest point on 2D segment [startXZ, endXZ] to query `pointXZ`
 * (CurveUtil::ProjectToSegment, CurveUtil.h:180-185; TSegment2::FastDistanceSquared, SegmentTypes.h:314-338).
 */
export function closestPointOnSegmentXZ(
  pointXZ: Vec2,
  startXZ: Vec2,
  endXZ: Vec2,
): SegmentClosestPoint2D {
  const spanX = endXZ[0] - startXZ[0];
  const spanZ = endXZ[1] - startXZ[1];
  const segLenSq = spanX * spanX + spanZ * spanZ;
  const relX = pointXZ[0] - startXZ[0];
  const relZ = pointXZ[1] - startXZ[1];

  const alpha =
    segLenSq > SEGMENT_ZERO_LENGTH_TOLERANCE_SQ
      ? clampUnit((relX * spanX + relZ * spanZ) / segLenSq)
      : 0.5;

  const projOffsetX = spanX * alpha;
  const projOffsetZ = spanZ * alpha;
  const diffX = relX - projOffsetX;
  const diffZ = relZ - projOffsetZ;
  const distanceSquaredM2 = diffX * diffX + diffZ * diffZ;

  return Object.freeze({
    pointXZ: freezeVec2(startXZ[0] + projOffsetX, startXZ[1] + projOffsetZ),
    alpha,
    distanceSquaredM2,
    distanceM: Math.sqrt(distanceSquaredM2),
  });
}

/**
 * Returns true when `pointXZ` lies within `toleranceM` of segment [startXZ, endXZ].
 */
export function pointOnSegmentXZ(
  pointXZ: Vec2,
  startXZ: Vec2,
  endXZ: Vec2,
  toleranceM = UE_SMALL_NUMBER,
): boolean {
  const tol = Math.max(0.0, toleranceM);
  return closestPointOnSegmentXZ(pointXZ, startXZ, endXZ).distanceSquaredM2 <= tol * tol;
}

function pointOnBoxedSegmentLocal(
  pointX: number,
  pointZ: number,
  minX: number,
  maxX: number,
  minZ: number,
  maxZ: number,
): boolean {
  return (
    pointX >= minX - UE_SMALL_NUMBER &&
    pointX <= maxX + UE_SMALL_NUMBER &&
    pointZ >= minZ - UE_SMALL_NUMBER &&
    pointZ <= maxZ + UE_SMALL_NUMBER
  );
}

function testDegenerateSegmentsIntersection(
  segAStart: Vec2,
  segAEnd: Vec2,
  segBStart: Vec2,
  segBEnd: Vec2,
  lenASq: number,
  lenBSq: number,
  relB0X: number,
  relB0Z: number,
): boolean {
  if (lenASq <= SEGMENT_ZERO_LENGTH_TOLERANCE_SQ && lenBSq <= SEGMENT_ZERO_LENGTH_TOLERANCE_SQ) {
    return relB0X * relB0X + relB0Z * relB0Z <= SEGMENT_ZERO_LENGTH_TOLERANCE_SQ;
  }
  if (lenASq <= SEGMENT_ZERO_LENGTH_TOLERANCE_SQ) {
    return pointOnSegmentXZ(segAStart, segBStart, segBEnd, UE_SMALL_NUMBER);
  }
  return pointOnSegmentXZ(segBStart, segAStart, segAEnd, UE_SMALL_NUMBER);
}

interface LocalSegmentsBounds {
  readonly spanAX: number;
  readonly spanAZ: number;
  readonly relB0X: number;
  readonly relB0Z: number;
  readonly relB1X: number;
  readonly relB1Z: number;
  readonly minAX: number;
  readonly maxAX: number;
  readonly minAZ: number;
  readonly maxAZ: number;
  readonly minBX: number;
  readonly maxBX: number;
  readonly minBZ: number;
  readonly maxBZ: number;
}

function hasCollinearEndpointTouch(
  orient1: number,
  orient2: number,
  orient3: number,
  orient4: number,
  colTol: number,
  local: LocalSegmentsBounds,
): boolean {
  const hitB0 =
    Math.abs(orient1) <= colTol &&
    pointOnBoxedSegmentLocal(
      local.relB0X,
      local.relB0Z,
      local.minAX,
      local.maxAX,
      local.minAZ,
      local.maxAZ,
    );
  const hitB1 =
    Math.abs(orient2) <= colTol &&
    pointOnBoxedSegmentLocal(
      local.relB1X,
      local.relB1Z,
      local.minAX,
      local.maxAX,
      local.minAZ,
      local.maxAZ,
    );
  const hitA0 =
    Math.abs(orient3) <= colTol &&
    pointOnBoxedSegmentLocal(0.0, 0.0, local.minBX, local.maxBX, local.minBZ, local.maxBZ);
  const hitA1 =
    Math.abs(orient4) <= colTol &&
    pointOnBoxedSegmentLocal(
      local.spanAX,
      local.spanAZ,
      local.minBX,
      local.maxBX,
      local.minBZ,
      local.maxBZ,
    );
  return hitB0 || hitB1 || hitA0 || hitA1;
}

/**
 * Closed 2D segment-segment intersection test (TSegment2::Intersects, SegmentTypes.h:241-302),
 * evaluated in `segAStart`-shifted local coordinates for LWC precision.
 */
export function edgesIntersect(
  segAStart: Vec2,
  segAEnd: Vec2,
  segBStart: Vec2,
  segBEnd: Vec2,
): boolean {
  const spanAX = segAEnd[0] - segAStart[0];
  const spanAZ = segAEnd[1] - segAStart[1];
  const relB0X = segBStart[0] - segAStart[0];
  const relB0Z = segBStart[1] - segAStart[1];
  const relB1X = segBEnd[0] - segAStart[0];
  const relB1Z = segBEnd[1] - segAStart[1];

  const local: LocalSegmentsBounds = {
    spanAX,
    spanAZ,
    relB0X,
    relB0Z,
    relB1X,
    relB1Z,
    minAX: Math.min(0.0, spanAX),
    maxAX: Math.max(0.0, spanAX),
    minAZ: Math.min(0.0, spanAZ),
    maxAZ: Math.max(0.0, spanAZ),
    minBX: Math.min(relB0X, relB1X),
    maxBX: Math.max(relB0X, relB1X),
    minBZ: Math.min(relB0Z, relB1Z),
    maxBZ: Math.max(relB0Z, relB1Z),
  };

  const disjointBoxes =
    local.maxAX < local.minBX ||
    local.maxBX < local.minAX ||
    local.maxAZ < local.minBZ ||
    local.maxBZ < local.minAZ;
  if (disjointBoxes) {
    return false;
  }

  const spanBX = relB1X - relB0X;
  const spanBZ = relB1Z - relB0Z;
  const lenASq = spanAX * spanAX + spanAZ * spanAZ;
  const lenBSq = spanBX * spanBX + spanBZ * spanBZ;

  if (lenASq <= SEGMENT_ZERO_LENGTH_TOLERANCE_SQ || lenBSq <= SEGMENT_ZERO_LENGTH_TOLERANCE_SQ) {
    return testDegenerateSegmentsIntersection(
      segAStart,
      segAEnd,
      segBStart,
      segBEnd,
      lenASq,
      lenBSq,
      relB0X,
      relB0Z,
    );
  }

  const colTol = SEGMENT_DOT_THRESHOLD * Math.sqrt(lenASq * lenBSq);
  const orient1 = spanAX * relB0Z - spanAZ * relB0X;
  const orient2 = spanAX * relB1Z - spanAZ * relB1X;
  const orient3 = spanBX * -relB0Z - spanBZ * -relB0X;
  const orient4 = spanBX * (spanAZ - relB0Z) - spanBZ * (spanAX - relB0X);

  const properStraddleA = orient1 * orient2 < -(colTol * colTol);
  const properStraddleB = orient3 * orient4 < -(colTol * colTol);
  if (properStraddleA && properStraddleB) {
    return true;
  }

  return hasCollinearEndpointTouch(orient1, orient2, orient3, orient4, colTol, local);
}

function isAdjacentEdgeFoldBack(vert0: Vec2, vert1: Vec2, vert2: Vec2): boolean {
  const edge0X = vert1[0] - vert0[0];
  const edge0Z = vert1[1] - vert0[1];
  const edge1X = vert2[0] - vert1[0];
  const edge1Z = vert2[1] - vert1[1];
  const len0Sq = edge0X * edge0X + edge0Z * edge0Z;
  const len1Sq = edge1X * edge1X + edge1Z * edge1Z;
  if (len0Sq <= SEGMENT_ZERO_LENGTH_TOLERANCE_SQ || len1Sq <= SEGMENT_ZERO_LENGTH_TOLERANCE_SQ) {
    return true;
  }
  const cross = edge0X * edge1Z - edge0Z * edge1X;
  const dot = edge0X * edge1X + edge0Z * edge1Z;
  return dot < 0.0 && Math.abs(cross) <= SEGMENT_DOT_THRESHOLD * Math.sqrt(len0Sq * len1Sq);
}

/**
 * Finds the first self-intersecting edge pair in a closed 2D ring (`TPolygon2` self-intersection
 * check), returning `undefined` when the ring is a valid simple polygon.
 */
export function firstRingCrossing(ring: readonly Vec2[]): RingCrossing | undefined {
  const count = ring.length;
  if (count < 3) {
    return undefined;
  }

  for (let idx = 0; idx < count; idx++) {
    const next = (idx + 1) % count;
    const afterNext = (idx + 2) % count;
    const vert0 = requireWaterValue(ring[idx]);
    const vert1 = requireWaterValue(ring[next]);
    const vert2 = requireWaterValue(ring[afterNext]);
    if (isAdjacentEdgeFoldBack(vert0, vert1, vert2)) {
      return Object.freeze({
        firstEdgeIndex: Math.min(idx, next),
        secondEdgeIndex: Math.max(idx, next),
      });
    }
  }

  for (let firstIdx = 0; firstIdx < count; firstIdx++) {
    const segAStart = requireWaterValue(ring[firstIdx]);
    const segAEnd = requireWaterValue(ring[(firstIdx + 1) % count]);
    for (let secondIdx = firstIdx + 2; secondIdx < count; secondIdx++) {
      if (firstIdx === 0 && secondIdx === count - 1) {
        continue;
      }
      const segBStart = requireWaterValue(ring[secondIdx]);
      const segBEnd = requireWaterValue(ring[(secondIdx + 1) % count]);
      if (edgesIntersect(segAStart, segAEnd, segBStart, segBEnd)) {
        return Object.freeze({ firstEdgeIndex: firstIdx, secondEdgeIndex: secondIdx });
      }
    }
  }

  return undefined;
}

function windingStep(prevX: number, prevZ: number, curX: number, curZ: number): number {
  // CurveUtil::Contains2 (CurveUtil.h:276-295) in query-centered coordinates:
  // Orient(A, B, P) = (B.x - A.x)*(0 - A.z) - (B.z - A.z)*(0 - A.x) = A.x * B.z - A.z * B.x.
  if (prevZ <= 0.0) {
    return curZ > 0.0 && prevX * curZ - prevZ * curX > 0.0 ? 1 : 0;
  }
  return curZ <= 0.0 && prevX * curZ - prevZ * curX < 0.0 ? -1 : 0;
}

function evaluateRingWindingAndBoundary(
  ring: readonly Vec2[],
  pointXZ: Vec2,
): Readonly<{ windingNumber: number; onBoundary: boolean }> {
  const count = ring.length;
  if (count < 3) {
    return { windingNumber: 0, onBoundary: false };
  }

  const queryX = pointXZ[0];
  const queryZ = pointXZ[1];
  let windingNumber = 0;
  let prev = requireWaterValue(ring[count - 1]);
  let prevRelX = prev[0] - queryX;
  let prevRelZ = prev[1] - queryZ;

  for (let index = 0; index < count; index++) {
    const cur = requireWaterValue(ring[index]);
    if (pointOnSegmentXZ(pointXZ, prev, cur, UE_SMALL_NUMBER)) {
      return { windingNumber, onBoundary: true };
    }
    const curRelX = cur[0] - queryX;
    const curRelZ = cur[1] - queryZ;
    windingNumber += windingStep(prevRelX, prevRelZ, curRelX, curRelZ);
    prev = cur;
    prevRelX = curRelX;
    prevRelZ = curRelZ;
  }

  return { windingNumber, onBoundary: false };
}

/**
 * 1:1 translation of CurveUtil::Contains2 (CurveUtil.h:262-299) with boundary inclusion:
 * both positive and negative winding orientations are treated as inside.
 */
export function ringContainsPoint(ring: readonly Vec2[], pointXZ: Vec2): boolean {
  const { windingNumber, onBoundary } = evaluateRingWindingAndBoundary(ring, pointXZ);
  return onBoundary || windingNumber !== 0;
}

/**
 * 1:1 translation of TGeneralPolygon2::Contains (GeneralPolygon2.h:239-253):
 * returns true iff `pointXZ` lies inside/on `outer` and NOT strictly inside any hole in `holes`.
 */
export function polygonContainsPoint(
  outer: readonly Vec2[],
  pointXZ: Vec2,
  holes?: readonly (readonly Vec2[])[] | undefined,
): boolean {
  if (!ringContainsPoint(outer, pointXZ)) {
    return false;
  }
  if (holes !== undefined) {
    for (const hole of holes) {
      if (hole.length < 3) {
        continue;
      }
      const holeState = evaluateRingWindingAndBoundary(hole, pointXZ);
      if (!holeState.onBoundary && holeState.windingNumber !== 0) {
        return false;
      }
    }
  }
  return true;
}

/**
 * 1:1 translation of CurveUtil::ProjectToCurve with bLoop = true (CurveUtil.h:201-255)
 * and TPolygon2::DistanceSquared (Polygon2.h:595-616).
 */
export function closestPointOnRingXZ(ring: readonly Vec2[], pointXZ: Vec2): RingClosestPoint2D {
  const count = ring.length;
  if (count === 0) {
    return Object.freeze({
      pointXZ: ORIGIN_XZ,
      segmentIndex: -1,
      segmentAlpha: 0.0,
      distanceSquaredM2: Number.POSITIVE_INFINITY,
      distanceM: Number.POSITIVE_INFINITY,
    });
  }
  if (count === 1) {
    const only = requireWaterValue(ring[0]);
    const diffX = pointXZ[0] - only[0];
    const diffZ = pointXZ[1] - only[1];
    const distSq = diffX * diffX + diffZ * diffZ;
    return Object.freeze({
      pointXZ: freezeVec2(only[0], only[1]),
      segmentIndex: -1,
      segmentAlpha: 0.0,
      distanceSquaredM2: distSq,
      distanceM: Math.sqrt(distSq),
    });
  }

  let bestDistSq = Number.POSITIVE_INFINITY;
  let bestPointXZ: Vec2 = ORIGIN_XZ;
  let bestSegIndex = 0;
  let bestAlpha = 0.0;

  for (let segIdx = 0; segIdx < count; segIdx++) {
    const segStart = requireWaterValue(ring[segIdx]);
    const segEnd = requireWaterValue(ring[(segIdx + 1) % count]);
    const candidate = closestPointOnSegmentXZ(pointXZ, segStart, segEnd);
    if (candidate.distanceSquaredM2 < bestDistSq) {
      bestDistSq = candidate.distanceSquaredM2;
      bestPointXZ = candidate.pointXZ;
      bestSegIndex = segIdx;
      bestAlpha = candidate.alpha;
    }
  }

  return Object.freeze({
    pointXZ: bestPointXZ,
    segmentIndex: bestSegIndex,
    segmentAlpha: bestAlpha,
    distanceSquaredM2: bestDistSq,
    distanceM: Math.sqrt(bestDistSq),
  });
}

/**
 * 1:1 translation of TGeneralPolygon2::DistanceSquared (GeneralPolygon2.h:316-334) paired with
 * signed boundary distance (`< 0` inside water polygon, `0` on boundary, `> 0` outside).
 */
export function closestPointOnPolygonXZ(
  outer: readonly Vec2[],
  pointXZ: Vec2,
  holes?: readonly (readonly Vec2[])[] | undefined,
): PolygonClosestPoint2D {
  const outerNearest = closestPointOnRingXZ(outer, pointXZ);
  let bestPointXZ = outerNearest.pointXZ;
  let bestSegIndex = outerNearest.segmentIndex;
  let bestAlpha = outerNearest.segmentAlpha;
  let bestDistSq = outerNearest.distanceSquaredM2;
  let bestDistM = outerNearest.distanceM;
  let bestHoleIndex = -1;

  if (holes !== undefined) {
    for (let holeIdx = 0; holeIdx < holes.length; holeIdx++) {
      const hole = requireWaterValue(holes[holeIdx]);
      if (hole.length === 0) {
        continue;
      }
      const holeNearest = closestPointOnRingXZ(hole, pointXZ);
      if (holeNearest.distanceSquaredM2 < bestDistSq) {
        bestDistSq = holeNearest.distanceSquaredM2;
        bestDistM = holeNearest.distanceM;
        bestPointXZ = holeNearest.pointXZ;
        bestSegIndex = holeNearest.segmentIndex;
        bestAlpha = holeNearest.segmentAlpha;
        bestHoleIndex = holeIdx;
      }
    }
  }

  const inside = polygonContainsPoint(outer, pointXZ, holes);
  const rawSigned = inside ? -bestDistM : bestDistM;
  const signedDistanceM = Object.is(rawSigned, -0) ? 0.0 : rawSigned;

  return Object.freeze({
    pointXZ: bestPointXZ,
    segmentIndex: bestSegIndex,
    segmentAlpha: bestAlpha,
    distanceSquaredM2: bestDistSq,
    distanceM: bestDistM,
    holeIndex: bestHoleIndex,
    inside,
    signedDistanceM,
  });
}
