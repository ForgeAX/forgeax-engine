// First-principles 2D planar computational geometry in origin-shifted XZ coordinates
// (SI meters): shoelace area, segment intersection, simple-ring validation, winding-number
// containment (Dan Sunday's algorithm), and signed polygon distance with holes.

import { WATER_EPSILON } from './body-spline.js';
import { requireWaterValue, type Vec2 } from './contracts.js';
import { freezeVec2 } from './internal-math.js';

/** Squared length threshold below which a 2D segment is treated as a single point. */
const SEGMENT_ZERO_LENGTH_TOLERANCE_SQ = 1e-16;

/** Relative cross-product tolerance for 2D segment collinearity tests. */
const SEGMENT_COLLINEAR_TOLERANCE = 1e-12;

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
 * Origin-shifted twice signed shoelace area of a closed 2D ring in XZ meters.
 * Shifting by ring[0] preserves floating-point mantissa precision far from world origin.
 */
export function twiceSignedRingArea(ring: readonly Vec2[]): number {
  const count = ring.length;
  if (count < 3) return 0.0;
  const [originX, originZ] = requireWaterValue(ring[0]);
  let twiceArea = 0.0;
  for (let i = 0; i < count; i++) {
    const cur = requireWaterValue(ring[i]);
    const next = requireWaterValue(ring[(i + 1) % count]);
    twiceArea +=
      (cur[0] - originX) * (next[1] - originZ) - (cur[1] - originZ) * (next[0] - originX);
  }
  return Object.is(twiceArea, -0) ? 0.0 : twiceArea;
}

/** Signed area of a closed 2D ring in square meters. */
export function signedRingArea(ring: readonly Vec2[]): number {
  return 0.5 * twiceSignedRingArea(ring);
}

/** Closest point on 2D line segment [startXZ, endXZ] to query pointXZ. */
export function closestPointOnSegmentXZ(
  pointXZ: Vec2,
  startXZ: Vec2,
  endXZ: Vec2,
): SegmentClosestPoint2D {
  const dx = endXZ[0] - startXZ[0];
  const dz = endXZ[1] - startXZ[1];
  const lenSq = dx * dx + dz * dz;
  const relX = pointXZ[0] - startXZ[0];
  const relZ = pointXZ[1] - startXZ[1];

  const alpha =
    lenSq > SEGMENT_ZERO_LENGTH_TOLERANCE_SQ ? clampUnit((relX * dx + relZ * dz) / lenSq) : 0.5;

  const projX = dx * alpha;
  const projZ = dz * alpha;
  const errX = relX - projX;
  const errZ = relZ - projZ;
  const distanceSquaredM2 = errX * errX + errZ * errZ;

  return Object.freeze({
    pointXZ: freezeVec2(startXZ[0] + projX, startXZ[1] + projZ),
    alpha,
    distanceSquaredM2,
    distanceM: Math.sqrt(distanceSquaredM2),
  });
}

/** Returns true when pointXZ lies within toleranceM of segment [startXZ, endXZ]. */
export function pointOnSegmentXZ(
  pointXZ: Vec2,
  startXZ: Vec2,
  endXZ: Vec2,
  toleranceM = WATER_EPSILON,
): boolean {
  const tol = Math.max(0.0, toleranceM);
  return closestPointOnSegmentXZ(pointXZ, startXZ, endXZ).distanceSquaredM2 <= tol * tol;
}

function pointWithinLocalBox(
  px: number,
  pz: number,
  minX: number,
  maxX: number,
  minZ: number,
  maxZ: number,
): boolean {
  return (
    px >= minX - WATER_EPSILON &&
    px <= maxX + WATER_EPSILON &&
    pz >= minZ - WATER_EPSILON &&
    pz <= maxZ + WATER_EPSILON
  );
}

function testDegenerateSegmentOverlap(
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
    return pointOnSegmentXZ(segAStart, segBStart, segBEnd, WATER_EPSILON);
  }
  return pointOnSegmentXZ(segBStart, segAStart, segAEnd, WATER_EPSILON);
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
  o1: number,
  o2: number,
  o3: number,
  o4: number,
  colTol: number,
  b: LocalSegmentsBounds,
): boolean {
  return (
    (Math.abs(o1) <= colTol &&
      pointWithinLocalBox(b.relB0X, b.relB0Z, b.minAX, b.maxAX, b.minAZ, b.maxAZ)) ||
    (Math.abs(o2) <= colTol &&
      pointWithinLocalBox(b.relB1X, b.relB1Z, b.minAX, b.maxAX, b.minAZ, b.maxAZ)) ||
    (Math.abs(o3) <= colTol && pointWithinLocalBox(0.0, 0.0, b.minBX, b.maxBX, b.minBZ, b.maxBZ)) ||
    (Math.abs(o4) <= colTol &&
      pointWithinLocalBox(b.spanAX, b.spanAZ, b.minBX, b.maxBX, b.minBZ, b.maxBZ))
  );
}

/** Closed 2D segment-segment intersection test evaluated in segAStart-shifted coordinates. */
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

  if (
    local.maxAX < local.minBX ||
    local.maxBX < local.minAX ||
    local.maxAZ < local.minBZ ||
    local.maxBZ < local.minAZ
  ) {
    return false;
  }

  const spanBX = relB1X - relB0X;
  const spanBZ = relB1Z - relB0Z;
  const lenASq = spanAX * spanAX + spanAZ * spanAZ;
  const lenBSq = spanBX * spanBX + spanBZ * spanBZ;

  if (lenASq <= SEGMENT_ZERO_LENGTH_TOLERANCE_SQ || lenBSq <= SEGMENT_ZERO_LENGTH_TOLERANCE_SQ) {
    return testDegenerateSegmentOverlap(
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

  const colTol = SEGMENT_COLLINEAR_TOLERANCE * Math.sqrt(lenASq * lenBSq);
  const o1 = spanAX * relB0Z - spanAZ * relB0X;
  const o2 = spanAX * relB1Z - spanAZ * relB1X;
  const o3 = spanBX * -relB0Z - spanBZ * -relB0X;
  const o4 = spanBX * (spanAZ - relB0Z) - spanBZ * (spanAX - relB0X);

  if (o1 * o2 < -(colTol * colTol) && o3 * o4 < -(colTol * colTol)) {
    return true;
  }
  return hasCollinearEndpointTouch(o1, o2, o3, o4, colTol, local);
}

function isAdjacentEdgeFoldBack(v0: Vec2, v1: Vec2, v2: Vec2): boolean {
  const e0x = v1[0] - v0[0];
  const e0z = v1[1] - v0[1];
  const e1x = v2[0] - v1[0];
  const e1z = v2[1] - v1[1];
  const len0Sq = e0x * e0x + e0z * e0z;
  const len1Sq = e1x * e1x + e1z * e1z;
  if (len0Sq <= SEGMENT_ZERO_LENGTH_TOLERANCE_SQ || len1Sq <= SEGMENT_ZERO_LENGTH_TOLERANCE_SQ) {
    return true;
  }
  const cross = e0x * e1z - e0z * e1x;
  const dot = e0x * e1x + e0z * e1z;
  return dot < 0.0 && Math.abs(cross) <= SEGMENT_COLLINEAR_TOLERANCE * Math.sqrt(len0Sq * len1Sq);
}

/** Finds the first self-intersecting edge pair in a closed 2D ring, or undefined when simple. */
export function firstRingCrossing(ring: readonly Vec2[]): RingCrossing | undefined {
  const count = ring.length;
  if (count < 3) return undefined;

  for (let i = 0; i < count; i++) {
    const next = (i + 1) % count;
    const afterNext = (i + 2) % count;
    if (
      isAdjacentEdgeFoldBack(
        requireWaterValue(ring[i]),
        requireWaterValue(ring[next]),
        requireWaterValue(ring[afterNext]),
      )
    ) {
      return Object.freeze({
        firstEdgeIndex: Math.min(i, next),
        secondEdgeIndex: Math.max(i, next),
      });
    }
  }

  for (let i = 0; i < count; i++) {
    const a0 = requireWaterValue(ring[i]);
    const a1 = requireWaterValue(ring[(i + 1) % count]);
    for (let j = i + 2; j < count; j++) {
      if (i === 0 && j === count - 1) continue;
      const b0 = requireWaterValue(ring[j]);
      const b1 = requireWaterValue(ring[(j + 1) % count]);
      if (edgesIntersect(a0, a1, b0, b1)) {
        return Object.freeze({ firstEdgeIndex: i, secondEdgeIndex: j });
      }
    }
  }

  return undefined;
}

/** Single edge contribution to the 2D winding number around the query-shifted origin. */
function windingDelta(prevX: number, prevZ: number, curX: number, curZ: number): number {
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
  if (count < 3) return { windingNumber: 0, onBoundary: false };

  const [qx, qz] = pointXZ;
  let windingNumber = 0;
  let prev = requireWaterValue(ring[count - 1]);
  let prevRelX = prev[0] - qx;
  let prevRelZ = prev[1] - qz;

  for (let i = 0; i < count; i++) {
    const cur = requireWaterValue(ring[i]);
    if (pointOnSegmentXZ(pointXZ, prev, cur, WATER_EPSILON)) {
      return { windingNumber, onBoundary: true };
    }
    const curRelX = cur[0] - qx;
    const curRelZ = cur[1] - qz;
    windingNumber += windingDelta(prevRelX, prevRelZ, curRelX, curRelZ);
    prev = cur;
    prevRelX = curRelX;
    prevRelZ = curRelZ;
  }

  return { windingNumber, onBoundary: false };
}

/** Orientation-independent winding-number containment test with boundary inclusion. */
export function ringContainsPoint(ring: readonly Vec2[], pointXZ: Vec2): boolean {
  const { windingNumber, onBoundary } = evaluateRingWindingAndBoundary(ring, pointXZ);
  return onBoundary || windingNumber !== 0;
}

/** Returns true when pointXZ lies inside or on outer and not strictly inside any hole ring. */
export function polygonContainsPoint(
  outer: readonly Vec2[],
  pointXZ: Vec2,
  holes?: readonly (readonly Vec2[])[] | undefined,
): boolean {
  if (!ringContainsPoint(outer, pointXZ)) return false;
  if (holes !== undefined) {
    for (const hole of holes) {
      if (hole.length < 3) continue;
      const state = evaluateRingWindingAndBoundary(hole, pointXZ);
      if (!state.onBoundary && state.windingNumber !== 0) {
        return false;
      }
    }
  }
  return true;
}

/** Closest boundary point and distance from pointXZ to a closed 2D ring. */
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
    const dx = pointXZ[0] - only[0];
    const dz = pointXZ[1] - only[1];
    const distSq = dx * dx + dz * dz;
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
  let bestSegIdx = 0;
  let bestAlpha = 0.0;

  for (let segIdx = 0; segIdx < count; segIdx++) {
    const candidate = closestPointOnSegmentXZ(
      pointXZ,
      requireWaterValue(ring[segIdx]),
      requireWaterValue(ring[(segIdx + 1) % count]),
    );
    if (candidate.distanceSquaredM2 < bestDistSq) {
      bestDistSq = candidate.distanceSquaredM2;
      bestPointXZ = candidate.pointXZ;
      bestSegIdx = segIdx;
      bestAlpha = candidate.alpha;
    }
  }

  return Object.freeze({
    pointXZ: bestPointXZ,
    segmentIndex: bestSegIdx,
    segmentAlpha: bestAlpha,
    distanceSquaredM2: bestDistSq,
    distanceM: Math.sqrt(bestDistSq),
  });
}

/** Closest boundary point and signed distance (< 0 inside, 0 on boundary, > 0 outside) for a polygon with holes. */
export function closestPointOnPolygonXZ(
  outer: readonly Vec2[],
  pointXZ: Vec2,
  holes?: readonly (readonly Vec2[])[] | undefined,
): PolygonClosestPoint2D {
  const outerNearest = closestPointOnRingXZ(outer, pointXZ);
  let bestPointXZ = outerNearest.pointXZ;
  let bestSegIdx = outerNearest.segmentIndex;
  let bestAlpha = outerNearest.segmentAlpha;
  let bestDistSq = outerNearest.distanceSquaredM2;
  let bestDistM = outerNearest.distanceM;
  let bestHoleIndex = -1;

  if (holes !== undefined) {
    for (let holeIdx = 0; holeIdx < holes.length; holeIdx++) {
      const hole = requireWaterValue(holes[holeIdx]);
      if (hole.length === 0) continue;
      const holeNearest = closestPointOnRingXZ(hole, pointXZ);
      if (holeNearest.distanceSquaredM2 < bestDistSq) {
        bestDistSq = holeNearest.distanceSquaredM2;
        bestDistM = holeNearest.distanceM;
        bestPointXZ = holeNearest.pointXZ;
        bestSegIdx = holeNearest.segmentIndex;
        bestAlpha = holeNearest.segmentAlpha;
        bestHoleIndex = holeIdx;
      }
    }
  }

  const inside = polygonContainsPoint(outer, pointXZ, holes);
  const rawSigned = inside ? -bestDistM : bestDistM;
  return Object.freeze({
    pointXZ: bestPointXZ,
    segmentIndex: bestSegIdx,
    segmentAlpha: bestAlpha,
    distanceSquaredM2: bestDistSq,
    distanceM: bestDistM,
    holeIndex: bestHoleIndex,
    inside,
    signedDistanceM: Object.is(rawSigned, -0) ? 0.0 : rawSigned,
  });
}
