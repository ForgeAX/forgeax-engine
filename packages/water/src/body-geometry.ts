import {
  buildMeshCollision,
  meshFromInterleaved,
  prepareMeshData,
  type ReadonlyMeshAttributeWindow,
  withVertexColors,
} from '@forgeax/engine-geometry';
import { halfFloat } from '@forgeax/engine-math';
import type {
  ConvexCompoundShapeInput,
  DerivedPhysicsCandidateInput,
} from '@forgeax/engine-physics';
import {
  AssetError,
  err,
  type MeshAsset,
  ok,
  type Result,
  WATER_BODY_DEFAULT_SHAPE_DILATION_M,
} from '@forgeax/engine-types';
import cdt2d from 'cdt2d';
import { EndType, FillRule, inflatePathsD, JoinType, unionD } from 'clipper2-ts';
import {
  interpolateWaterSplineRotation,
  resolveWaterSplinePoints,
  type WaterSplinePoint,
} from './body-spline.js';
import type { Vec2, Vec3, WaterBodyAsset } from './contracts.js';
import {
  pointBoundsXZ,
  rectRingXZ,
  transformPoint,
  vecAdd,
  vecCross,
  vecDot,
  vecNormalize,
  vecScale,
  vecSub,
} from './mesh-transforms.js';
import {
  orientXZ as cross,
  firstRingCrossing,
  edgesIntersect as intersects,
  ringContainsPoint,
  twiceSignedRingArea as signedArea,
} from './polygon.js';
import { requireWaterValue } from './required-value.js';

export type WaterBoundary = Readonly<{
  outer: readonly Vec2[];
  holes: readonly (readonly Vec2[])[];
}>;

export type WaterBodyCollisionDescriptor = Readonly<{
  footprint: WaterBoundary;
  minimumYM: number;
  maximumYM: number;
  riverSegmentConvexes?: readonly (readonly (readonly Vec3[])[])[];
  riverSegmentConvexTopCapVertexIndices?: readonly (readonly (readonly number[])[])[];
  customMesh?: Readonly<{
    meshGuid: string;
    vertices: readonly number[];
    indices: readonly number[];
  }>;
}>;

export type WaterBodyGeometry = Readonly<{
  visibleMesh?: MeshAsset;
  visibleSegments?: readonly MeshAsset[];
  waterInfoMesh?: MeshAsset;
  dilatedWaterInfoMesh?: MeshAsset;
  brushShapeMesh?: MeshAsset;
  collisionMesh?: MeshAsset;
  riverSegments: readonly RiverSegmentGeometry[];
  queryFootprint: WaterBoundary;
  collisionFootprint: WaterBoundary | null;
  queryExclusions: readonly (readonly Vec2[])[];
  flowByVertex: Float32Array;
  maxWaveHeightM: number;
}>;

export type RiverSegmentGeometry = Readonly<{
  controlPointIndex: number;
  start: WaterSplinePoint;
  end: WaterSplinePoint;
  samples: readonly WaterSplinePoint[];
  forwardAxis: 'x';
  splineUpDir: Vec3;
  smoothInterpRollScale: false;
  startRollRadians: number;
  endRollRadians: number;
  startScaleM: Vec2;
  endScaleM: Vec2;
  visibleMesh: MeshAsset;
  collisionConvexes?: readonly Float32Array[];
}>;

const failure = (expected: string, detail: unknown): Result<never, AssetError> =>
  err(
    new AssetError({
      code: 'asset-parse-failed',
      expected,
      hint: 'repair the water body geometry source and cook it again',
      detail: { field: 'water-body-geometry', got: detail },
    }),
  );
const key = (a: number, b: number) => (a < b ? `${a}:${b}` : `${b}:${a}`);
function orientBoundary(boundary: WaterBoundary): WaterBoundary {
  const outer = signedArea(boundary.outer) > 0 ? [...boundary.outer].reverse() : boundary.outer;
  const holes = boundary.holes.map((ring) => (signedArea(ring) < 0 ? [...ring].reverse() : ring));
  return { outer, holes };
}

type Triangle = readonly [number, number, number];
interface TriangulatedBoundary {
  points: Vec2[];
  triangles: Triangle[];
}

function dilateBoundary(
  boundary: WaterBoundary,
  radius: number,
): Result<TriangulatedBoundary, AssetError> {
  try {
    // Clipper2 expects positive outer rings and negative holes; the public WaterBoundary uses the inverse.
    const input = [boundary.outer, ...boundary.holes].map((ring, index) => {
      const positive = signedArea(ring) > 0;
      const shouldReverse = positive !== (index === 0);
      return (shouldReverse ? [...ring].reverse() : ring).map(([x, y]) => ({ x, y }));
    });
    const paths = inflatePathsD(input, radius, JoinType.Miter, EndType.Polygon, 2, 6);
    const outers: Vec2[][] = [],
      holes: Vec2[][] = [];
    for (const path of paths) {
      const ring = path.map(({ x, y }) => [x, y] satisfies Vec2);
      const area = signedArea(ring);
      if (area > 0) outers.push(ring);
      if (area < 0) holes.push(ring);
    }
    if (outers.length !== 1)
      return failure('Clipper2 offset preserving one WaterBody outer contour', {
        radius,
        outerCount: outers.length,
      });
    const result = orientBoundary({
      outer: requireWaterValue(outers[0]),
      holes,
    });
    return triangulateBoundary(result);
  } catch (detail) {
    return failure('a valid WaterInfo footprint polygon offset', {
      radius,
      detail: String(detail),
    });
  }
}

function validateSimpleWaterRings(rings: readonly (readonly Vec2[])[]): Result<void, AssetError> {
  for (const [ri, ring] of rings.entries()) {
    const ringArea = signedArea(ring);
    if (Math.abs(ringArea) < 1e-10) return failure('non-degenerate polygon rings', { ring: ri });
    const edges = firstRingCrossing(ring);
    if (edges)
      return failure('simple polygon rings without self-intersection', { ring: ri, edges });
  }
  return ok(undefined);
}

function validateWaterRingSeparation(
  rings: readonly (readonly Vec2[])[],
): Result<void, AssetError> {
  for (let a = 0; a < rings.length; a++)
    for (let b = a + 1; b < rings.length; b++) {
      const left = requireWaterValue(rings[a]),
        right = requireWaterValue(rings[b]);
      for (let i = 0; i < left.length; i++)
        for (let j = 0; j < right.length; j++)
          if (
            intersects(
              requireWaterValue(left[i]),
              requireWaterValue(left[(i + 1) % left.length]),
              requireWaterValue(right[j]),
              requireWaterValue(right[(j + 1) % right.length]),
            )
          )
            return failure('separate nested polygon rings without touching boundaries', {
              rings: [a, b],
              edges: [i, j],
            });
      if (a === 0 && !ringContainsPoint(left, requireWaterValue(right[0]), true))
        return failure('holes strictly inside the outer contour', b);
      if (
        a > 0 &&
        (ringContainsPoint(left, requireWaterValue(right[0]), true) ||
          ringContainsPoint(right, requireWaterValue(left[0]), true))
      )
        return failure('non-nested holes', { rings: [a, b] });
    }
  return ok(undefined);
}

function triangulateBoundary(boundary: WaterBoundary): Result<TriangulatedBoundary, AssetError> {
  const rings = [boundary.outer, ...boundary.holes],
    flat: Vec2[] = [];
  if (
    !rings.length ||
    rings.some(
      (ring) =>
        ring.length < 3 ||
        ring.length > 4096 ||
        ring.some((p) => p.length !== 2 || !p.every(Number.isFinite)),
    )
  )
    return failure('finite polygon rings with 3..4096 points', 'invalid ring');
  const simple = validateSimpleWaterRings(rings);
  if (!simple.ok) return simple;
  const separated = validateWaterRingSeparation(rings);
  if (!separated.ok) return separated;
  for (const ring of rings) flat.push(...ring);
  const edges: [number, number][] = [];
  let base = 0;
  for (const ring of rings) {
    for (let i = 0; i < ring.length; i++) edges.push([base + i, base + ((i + 1) % ring.length)]);
    base += ring.length;
  }
  const triangles = cdt2d(flat, edges, { delaunay: true, interior: true, exterior: false });
  if (!triangles.length)
    return failure(
      'constrained Delaunay triangulation covering polygon domain',
      'empty triangulation',
    );
  const area = triangles.reduce(
    (sum, t) =>
      sum +
      Math.abs(
        cross(
          requireWaterValue(flat[t[0]]),
          requireWaterValue(flat[t[1]]),
          requireWaterValue(flat[t[2]]),
        ),
      ) /
        2,
    0,
  );
  const targetArea = rings.reduce(
    (sum, ring, i) => sum + ((i ? -1 : 1) * Math.abs(signedArea(ring))) / 2,
    0,
  );
  if (Math.abs(area - targetArea) > Math.max(1e-7, targetArea * 1e-8))
    return failure('triangles covering the complete polygon domain with holes excluded', {
      area,
      targetArea,
    });
  const seen = new Set<string>();
  for (const tri of triangles)
    for (let i = 0; i < 3; i++)
      seen.add(key(requireWaterValue(tri[i]), requireWaterValue(tri[(i + 1) % 3])));
  for (const edge of edges)
    if (!seen.has(key(edge[0], edge[1])))
      return failure('every contour and hole edge represented in triangulation', edge);
  return ok({ points: flat, triangles });
}

function surfaceMesh(
  points: readonly Vec2[],
  triangles: readonly Triangle[],
  height: number | readonly number[],
): Result<MeshAsset, AssetError> {
  const values = new Float32Array(points.length * 8);
  for (const [i, [x, z]] of points.entries()) {
    const offset = i * 8;
    values[offset] = values[offset + 6] = x;
    values[offset + 1] = typeof height === 'number' ? height : requireWaterValue(height[i]);
    values[offset + 2] = values[offset + 7] = z;
    values[offset + 4] = 1;
  }
  const indices = new Uint32Array(triangles.length * 3);
  let offset = 0;
  for (const [a, b, c] of triangles) {
    indices[offset++] = a;
    indices[offset++] = c;
    indices[offset++] = b;
  }
  return meshFromInterleaved(values, indices);
}

function buildOceanSurfaceMesh(
  boundary: WaterBoundary,
  height: number,
): Result<MeshAsset, AssetError> {
  const island = boundary.holes[0];
  if (!island) return failure('Ocean island spline boundary', 'missing island ring');
  const [outerLeft, outerBottom, outerRight, outerTop] = pointBoundsXZ(boundary.outer, 1);
  const [islandLeft, islandBottom, islandRight, islandTop] = pointBoundsXZ(island, 1);
  const padding = 0.01;
  const innerLeft = Math.min(0, islandLeft) - padding,
    innerRight = Math.max(0, islandRight) + padding;
  const innerBottom = Math.min(0, islandBottom) - padding,
    innerTop = Math.max(0, islandTop) + padding;
  if (
    !(
      outerLeft < innerLeft &&
      innerLeft < innerRight &&
      innerRight < outerRight &&
      outerBottom < innerBottom &&
      innerBottom < innerTop &&
      innerTop < outerTop
    )
  )
    return failure('Ocean island bounds plus 1 cm margin strictly inside the Ocean bounds', {
      innerBounds: [innerLeft, innerBottom, innerRight, innerTop],
      outerBounds: [outerLeft, outerBottom, outerRight, outerTop],
    });
  const innerBoundary = orientBoundary({
    outer: rectRingXZ(innerLeft, innerBottom, innerRight, innerTop),
    holes: [island],
  });
  const checked = triangulateBoundary(innerBoundary);
  if (!checked.ok) return checked;
  const { points, triangles } = checked.value;
  const quadBoxes: readonly (readonly [number, number, number, number])[] = [
    [innerLeft, innerTop, innerRight, outerTop],
    [innerRight, innerBottom, outerRight, innerTop],
    [innerLeft, innerBottom, innerRight, outerBottom],
    [outerLeft, innerBottom, innerLeft, innerTop],
    [outerLeft, innerTop, innerLeft, outerTop],
    [innerRight, innerTop, outerRight, outerTop],
    [innerRight, outerBottom, outerRight, innerBottom],
    [outerLeft, outerBottom, innerLeft, innerBottom],
  ];
  const vertexIndices = new Map(points.map((point, index) => [`${point[0]},${point[1]}`, index]));
  for (const [x0, z0, x1, z1] of quadBoxes) {
    const quad = rectRingXZ(x0, z0, x1, z1);
    const idx = quad.map((point) => {
      const pointKey = `${point[0]},${point[1]}`;
      const existing = vertexIndices.get(pointKey);
      if (existing !== undefined) return existing;
      const index = points.length;
      points.push(point);
      vertexIndices.set(pointKey, index);
      return index;
    });
    const [i0, i1, i2, i3] = idx as [number, number, number, number];
    if (
      cross(requireWaterValue(quad[0]), requireWaterValue(quad[3]), requireWaterValue(quad[1])) > 0
    )
      triangles.push([i0, i3, i1], [i1, i3, i2]);
    else triangles.push([i0, i1, i3], [i1, i2, i3]);
  }
  return surfaceMesh(points, triangles, height);
}

const atOrConst = (src: number | readonly number[], index: number): number =>
  typeof src === 'number' ? src : requireWaterValue(src[index]);

function prismMesh(
  boundary: WaterBoundary,
  triangles: readonly Triangle[],
  top: number | readonly number[],
  depth: number | readonly number[],
): Result<MeshAsset, AssetError> {
  const points = boundary.outer.concat(...boundary.holes),
    values: number[] = [],
    indices: number[] = [];
  const emit = (a: Vec3, b: Vec3, c: Vec3, expected: Vec3) => {
    let n = vecCross(vecSub(b, a), vecSub(c, a));
    if (vecDot(n, expected) < 0) {
      [b, c] = [c, b];
      n = vecScale(n, -1);
    }
    const size = Math.hypot(...n);
    if (!(size > 0)) return;
    n = vecScale(n, 1 / size);
    for (const p of [a, b, c]) {
      indices.push(values.length / 8);
      values.push(p[0], p[1], p[2], ...n, p[0], p[2]);
    }
  };
  const vertexAt = (index: number, bottom: boolean): Vec3 => {
    const p = requireWaterValue(points[index]);
    return [p[0], atOrConst(top, index) - (bottom ? atOrConst(depth, index) : 0), p[1]];
  };
  for (const [t0, t1, t2] of triangles) {
    emit(vertexAt(t0, false), vertexAt(t1, false), vertexAt(t2, false), [0, 1, 0]);
    emit(vertexAt(t0, true), vertexAt(t2, true), vertexAt(t1, true), [0, -1, 0]);
  }
  let base = 0;
  for (const ring of [boundary.outer, ...boundary.holes]) {
    for (let i = 0; i < ring.length; i++) {
      const next = (i + 1) % ring.length;
      const a = requireWaterValue(ring[i]),
        b = requireWaterValue(ring[next]);
      const normal: Vec3 = [-(b[1] - a[1]), 0, b[0] - a[0]];
      const p0 = vertexAt(base + i, true),
        p1 = vertexAt(base + next, true),
        p2 = vertexAt(base + next, false),
        p3 = vertexAt(base + i, false);
      emit(p0, p1, p2, normal);
      emit(p0, p2, p3, normal);
    }
    base += ring.length;
  }
  return meshFromInterleaved(new Float32Array(values), new Uint32Array(indices));
}

function interpolateSplineUp(start: Vec3, end: Vec3, t: number): Vec3 {
  const a = vecNormalize(start),
    b = vecNormalize(end);
  const angle = Math.acos(Math.max(-1, Math.min(1, vecDot(a, b))));
  if (angle < 1e-5) return vecNormalize(vecAdd(vecScale(a, 1 - t), vecScale(b, t)));
  const s = Math.sin(angle);
  return vecNormalize(
    vecAdd(vecScale(a, Math.sin((1 - t) * angle) / s), vecScale(b, Math.sin(t * angle) / s)),
  );
}

function splinePoint(a: WaterSplinePoint, b: WaterSplinePoint, t: number): WaterSplinePoint {
  const dt = b.inputKey - a.inputKey;
  const h00 = 2 * t ** 3 - 3 * t ** 2 + 1,
    h10 = t ** 3 - 2 * t ** 2 + t,
    h01 = -2 * t ** 3 + 3 * t ** 2,
    h11 = t ** 3 - t ** 2;
  const linear = a.interpolationMode === 'linear';
  const positionM = ([0, 1, 2] as const).map((axis) =>
    linear
      ? a.positionM[axis] * (1 - t) + b.positionM[axis] * t
      : h00 * a.positionM[axis] +
        h10 * dt * a.leaveTangentM[axis] +
        h01 * b.positionM[axis] +
        h11 * dt * b.arriveTangentM[axis],
  ) as [number, number, number];
  const derivative = ([0, 1, 2] as const).map((axis) =>
    linear
      ? (b.positionM[axis] - a.positionM[axis]) / dt
      : ((6 * t ** 2 - 6 * t) * a.positionM[axis]) / dt +
        (3 * t ** 2 - 4 * t + 1) * a.leaveTangentM[axis] +
        ((-6 * t ** 2 + 6 * t) * b.positionM[axis]) / dt +
        (3 * t ** 2 - 2 * t) * b.arriveTangentM[axis],
  ) as [number, number, number];
  const scalar = (x: number, y: number) => x * (1 - t) + y * t;
  const rotationQuat = interpolateWaterSplineRotation(a, b, t);
  const orientationUp = rotationQuat
    ? vecNormalize([
        2 * (rotationQuat[0] * rotationQuat[1] - rotationQuat[3] * rotationQuat[2]),
        1 - 2 * (rotationQuat[0] ** 2 + rotationQuat[2] ** 2),
        2 * (rotationQuat[1] * rotationQuat[2] + rotationQuat[3] * rotationQuat[0]),
      ])
    : interpolateSplineUp(a.up, b.up, t);
  const rollDelta = ((b.rollAngle - a.rollAngle + 540) % 360) - 180;
  return {
    ...a,
    inputKey: a.inputKey + dt * t,
    positionM,
    arriveTangentM: derivative,
    leaveTangentM: derivative,
    ...(rotationQuat ? { rotationQuat } : {}),
    widthM: scalar(a.widthM, b.widthM),
    depthM: scalar(a.depthM, b.depthM),
    velocityMPerSec: scalar(a.velocityMPerSec, b.velocityMPerSec),
    audioIntensity: scalar(a.audioIntensity, b.audioIntensity),
    up: Math.hypot(...orientationUp) > 1e-9 ? orientationUp : a.up,
    rollAngle: rotationQuat ? 0 : a.rollAngle + rollDelta * t,
  };
}

function forEachSplineSegment(
  spline: WaterBodyAsset['spline'],
  visit: (start: WaterSplinePoint, end: WaterSplinePoint) => void,
): void {
  const points = resolveWaterSplinePoints(spline);
  for (let i = 1; i < points.length; i++)
    visit(requireWaterValue(points[i - 1]), requireWaterValue(points[i]));
  if (spline.closed && points.length) {
    const first = requireWaterValue(points[0]);
    const last = requireWaterValue(points.at(-1));
    const step = points.length === 1 ? 1 : requireWaterValue(points[1]).inputKey - first.inputKey;
    visit(last, { ...first, inputKey: last.inputKey + step });
  }
}

export function sampleSplineSegments(
  body: WaterBodyAsset,
  toleranceM: number,
  bodyWorldMatrixM?: readonly number[],
): WaterSplinePoint[][] {
  const segments: WaterSplinePoint[][] = [];
  forEachSplineSegment(body.spline, (a, b) => {
    const table = splineDistanceTable(a, b, bodyWorldMatrixM);
    const totalDistanceM = requireWaterValue(table.at(-1));
    const atDistance = (distanceM: number) =>
      splinePoint(a, b, splineParameterAtDistance(table, distanceM));
    const subdivide = (
      out: WaterSplinePoint[],
      startDistanceM: number,
      endDistanceM: number,
      start: WaterSplinePoint,
      end: WaterSplinePoint,
      depth: number,
    ): void => {
      const middleDistanceM = startDistanceM + (endDistanceM - startDistanceM) / 2;
      const middle = atDistance(middleDistanceM);
      if (
        depth < 24 &&
        splineChordErrorSquared(
          start.positionM,
          end.positionM,
          middle.positionM,
          bodyWorldMatrixM,
        ) >
          toleranceM * toleranceM
      ) {
        subdivide(out, startDistanceM, middleDistanceM, start, middle, depth + 1);
        out.pop(); // The right half owns the shared knot, including coincident endpoints.
        subdivide(out, middleDistanceM, endDistanceM, middle, end, depth + 1);
      } else {
        out.push(start);
        if (!start.positionM.every((value, axis) => value === end.positionM[axis])) out.push(end);
      }
    };
    if (totalDistanceM <= 0) {
      segments.push([splinePoint(a, b, 0)]);
      return;
    }
    const half = totalDistanceM / 2;
    const mid = atDistance(half);
    const samples: WaterSplinePoint[] = [],
      right: WaterSplinePoint[] = [];
    subdivide(samples, 0, half, atDistance(0), mid, 0);
    subdivide(right, half, totalDistanceM, mid, atDistance(totalDistanceM), 0);
    for (let i = 1; i < right.length; i++) samples.push(requireWaterValue(right[i]));
    segments.push(samples);
  });
  return segments;
}

function splineChordErrorSquared(
  start: Vec3,
  end: Vec3,
  midpoint: Vec3,
  matrix?: readonly number[],
): number {
  const offset = (p: Vec3) =>
    transformSplineVector(matrix, [p[0] - start[0], p[1] - start[1], p[2] - start[2]]);
  const [dx, dy, dz] = offset(end);
  const [x, y, z] = offset(midpoint);
  const lengthSquared = dx * dx + dy * dy + dz * dz;
  const fraction =
    lengthSquared > 0 ? Math.max(0, Math.min(1, (x * dx + y * dy + z * dz) / lengthSquared)) : 0;
  return (x - dx * fraction) ** 2 + (y - dy * fraction) ** 2 + (z - dz * fraction) ** 2;
}

function transformSplineVector(
  matrix: readonly number[] | undefined,
  vector: [number, number, number],
): [number, number, number] {
  if (!matrix) return vector;
  return [
    requireWaterValue(matrix[0]) * vector[0] +
      requireWaterValue(matrix[4]) * vector[1] +
      requireWaterValue(matrix[8]) * vector[2],
    requireWaterValue(matrix[1]) * vector[0] +
      requireWaterValue(matrix[5]) * vector[1] +
      requireWaterValue(matrix[9]) * vector[2],
    requireWaterValue(matrix[2]) * vector[0] +
      requireWaterValue(matrix[6]) * vector[1] +
      requireWaterValue(matrix[10]) * vector[2],
  ];
}

const splineQuadrature = [
  [0, 0.5688889],
  [-0.5384693, 0.47862867],
  [0.5384693, 0.47862867],
  [-0.90617985, 0.23692688],
  [0.90617985, 0.23692688],
] as const;

/** Ten distance knots from the five-point Legendre-Gauss segment integral. */
function splineDistanceTable(
  a: WaterSplinePoint,
  b: WaterSplinePoint,
  bodyWorldMatrixM?: readonly number[],
): number[] {
  const delta = b.inputKey - a.inputKey;
  const distances = [0];
  if (a.interpolationMode === 'linear') {
    const length = Math.hypot(
      ...transformSplineVector(bodyWorldMatrixM, [
        b.positionM[0] - a.positionM[0],
        b.positionM[1] - a.positionM[1],
        b.positionM[2] - a.positionM[2],
      ]),
    );
    for (let i = 1; i <= 10; i++) distances.push(length * (i / 10));
    return distances;
  }
  const p0 = a.positionM,
    p1 = b.positionM;
  const t0 = a.leaveTangentM.map((value) => value * delta) as [number, number, number],
    t1 = b.arriveTangentM.map((value) => value * delta) as [number, number, number];
  const coefficient1 = ([0, 1, 2] as const).map(
    (axis) => ((p0[axis] - p1[axis]) * 2 + t0[axis] + t1[axis]) * 3,
  ) as [number, number, number];
  const coefficient2 = ([0, 1, 2] as const).map(
    (axis) => (p1[axis] - p0[axis]) * 6 - t0[axis] * 4 - t1[axis] * 2,
  ) as [number, number, number];
  for (let i = 1; i <= 10; i++) {
    const halfParam = (i / 10) * 0.5;
    let length = 0;
    for (const [abscissa, weight] of splineQuadrature) {
      const alpha = halfParam * (1 + abscissa);
      const derivative = transformSplineVector(
        bodyWorldMatrixM,
        ([0, 1, 2] as const).map(
          (axis) => (coefficient1[axis] * alpha + coefficient2[axis]) * alpha + t0[axis],
        ) as [number, number, number],
      );
      length += Math.hypot(...derivative) * weight;
    }
    distances.push(length * halfParam);
  }
  return distances;
}

function splineParameterAtDistance(table: readonly number[], distance: number): number {
  let high = 1;
  while (high < table.length - 1 && requireWaterValue(table[high]) < distance) high++;
  const lo = requireWaterValue(table[high - 1]),
    hi = requireWaterValue(table[high]);
  const fraction = hi === lo ? 0 : (distance - lo) / (hi - lo);
  const start = (high - 1) / 10;
  return start + (high / 10 - start) * Math.max(0, Math.min(1, fraction));
}

/** Spline distance table: ten linear entries over the five-point segment integral. */
export function createWaterSplineDistanceSampler(
  spline: WaterBodyAsset['spline'],
  bodyWorldMatrixM?: readonly number[],
): Readonly<{ lengthM: number; sampleAtDistanceM(distanceM: number): WaterSplinePoint }> {
  const segments: { a: WaterSplinePoint; b: WaterSplinePoint; table: number[]; length: number }[] =
    [];
  let lengthM = 0;
  forEachSplineSegment(spline, (a, b) => {
    const table = splineDistanceTable(a, b, bodyWorldMatrixM);
    const length = requireWaterValue(table.at(-1));
    lengthM += length;
    segments.push({ a, b, table, length });
  });
  const sampleAtDistanceM = (distanceM: number): WaterSplinePoint => {
    if (!Number.isFinite(distanceM)) throw new RangeError('Spline distance must be finite');
    if (segments.length === 0)
      throw new RangeError('Spline distance sampling requires at least two points');
    let remaining =
      spline.closed && lengthM > 0
        ? ((distanceM % lengthM) + lengthM) % lengthM
        : Math.max(0, Math.min(lengthM, distanceM));
    for (let i = 0; i < segments.length - 1; i++) {
      const { a, b, table, length } = requireWaterValue(segments[i]);
      if (remaining <= length)
        return splinePoint(a, b, splineParameterAtDistance(table, remaining));
      remaining -= length;
    }
    const { a, b, table } = requireWaterValue(segments.at(-1));
    return splinePoint(a, b, splineParameterAtDistance(table, remaining));
  };
  return Object.freeze({ lengthM, sampleAtDistanceM });
}

export function flattenSplineSegments(
  segments: readonly (readonly WaterSplinePoint[])[],
  closed: boolean,
): WaterSplinePoint[] {
  const samples = segments.flatMap((segment, index) =>
    index === 0 ? [...segment] : segment.slice(1),
  );
  if (closed && samples.length > 1) {
    const first = requireWaterValue(samples[0]),
      last = requireWaterValue(samples.at(-1));
    if (
      first.positionM.every(
        (value, axis) => Math.abs(value - requireWaterValue(last.positionM[axis])) <= 1e-10,
      )
    )
      samples.pop();
  }
  return samples;
}

function makeRiverSegments(
  body: WaterBodyAsset,
  groups: readonly (readonly WaterSplinePoint[])[],
): Result<readonly RiverSegmentGeometry[], AssetError> {
  const result: RiverSegmentGeometry[] = [];
  const source = resolveWaterSplinePoints(body.spline);
  for (let i = 0; i < groups.length; i++) {
    const samples = requireWaterValue(groups[i]),
      start = requireWaterValue(source[i]),
      end = requireWaterValue(source[(i + 1) % source.length]);
    const geometryEnd =
      body.spline.closed && i === source.length - 1
        ? {
            ...end,
            inputKey:
              start.inputKey +
              requireWaterValue(source[1]).inputKey -
              requireWaterValue(source[0]).inputKey,
          }
        : end;
    const visible = defaultRiverSplineMesh(start, geometryEnd);
    if (!visible.ok) return visible;
    const segment: RiverSegmentGeometry = {
      controlPointIndex: i,
      start,
      end,
      samples,
      forwardAxis: 'x',
      splineUpDir: [0, 1, 0],
      smoothInterpRollScale: false,
      startRollRadians: 0,
      endRollRadians: 0,
      startScaleM: [start.widthM, start.depthM],
      endScaleM: [end.widthM, end.depthM],
      visibleMesh: visible.value,
      ...(body.collision.enabled
        ? { collisionConvexes: riverSplineCollisionConvexes(start, geometryEnd) }
        : {}),
    };
    result.push(Object.freeze(segment));
  }
  return ok(Object.freeze(result));
}

function riverOutline(points: readonly WaterSplinePoint[]): Result<WaterBoundary, AssetError> {
  const left: Vec2[] = [],
    right: Vec2[] = [];
  for (let i = 0; i < points.length; i++) {
    const p = requireWaterValue(points[i]),
      lateral = riverWaterInfoLateral(
        p,
        i === points.length - 1 ? p.arriveTangentM : p.leaveTangentM,
      ),
      width = p.widthM * 0.5,
      nx = lateral[0] * width,
      nz = lateral[1] * width;
    left.push([p.positionM[0] - nx, p.positionM[2] - nz]);
    right.push([p.positionM[0] + nx, p.positionM[2] + nz]);
  }
  const rawBoundary: WaterBoundary = { outer: [...left, ...right.reverse()], holes: [] };
  if (isSimpleRiverRing(rawBoundary.outer)) return ok(rawBoundary);
  try {
    const paths = unionD([rawBoundary.outer.map(([x, y]) => ({ x, y }))], [], FillRule.NonZero, 6);
    const rings = paths.map((ring) => ring.map(({ x, y }) => [x, y] satisfies Vec2));
    const outers = rings.filter((ring) => signedArea(ring) > 0);
    if (outers.length !== 1)
      return failure('one connected River WaterInfo/query footprint after ribbon union', {
        outerCount: outers.length,
        rings: rings.length,
      });
    const boundary = orientBoundary({
      outer: requireWaterValue(outers[0]),
      holes: rings.filter((ring) => signedArea(ring) < 0),
    });
    const checked = triangulateBoundary(boundary);
    return checked.ok ? ok(boundary) : checked;
  } catch (detail) {
    return failure('Clipper2 union for overlapping River ribbon edges', String(detail));
  }
}

function isSimpleRiverRing(ring: readonly Vec2[]): boolean {
  if (ring.length < 3 || Math.abs(signedArea(ring)) <= 1e-10) return false;
  for (let index = 0; index < ring.length; index++) {
    const next = (index + 1) % ring.length;
    if (
      requireWaterValue(ring[index])[0] === requireWaterValue(ring[next])[0] &&
      requireWaterValue(ring[index])[1] === requireWaterValue(ring[next])[1]
    )
      return false;
    for (let other = index + 1; other < ring.length; other++) {
      if (other === index + 1 || (index === 0 && other === ring.length - 1)) continue;
      if (
        intersects(
          requireWaterValue(ring[index]),
          requireWaterValue(ring[next]),
          requireWaterValue(ring[other]),
          requireWaterValue(ring[(other + 1) % ring.length]),
        )
      )
        return false;
    }
  }
  return true;
}

function splineBounds(body: WaterBodyAsset): Readonly<{ minM: Vec3; maxM: Vec3 }> {
  const min: [number, number, number] = [Infinity, Infinity, Infinity],
    max: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  const include = (point: Vec3) => {
    for (let axis = 0; axis < 3; axis++) {
      const value = requireWaterValue(point[axis]);
      if (value < requireWaterValue(min[axis])) min[axis] = value;
      if (value > requireWaterValue(max[axis])) max[axis] = value;
    }
  };
  forEachSplineSegment(body.spline, (a, b) => {
    include(a.positionM);
    include(b.positionM);
    const keyDelta = b.inputKey - a.inputKey;
    for (let axis = 0; axis < 3; axis++) {
      const p0 = requireWaterValue(a.positionM[axis]),
        p1 = requireWaterValue(b.positionM[axis]);
      const m0 = requireWaterValue(a.leaveTangentM[axis]) * keyDelta,
        m1 = requireWaterValue(b.arriveTangentM[axis]) * keyDelta;
      const cubic = 2 * p0 + m0 - 2 * p1 + m1,
        quadratic = -3 * p0 - 2 * m0 + 3 * p1 - m1,
        linear = m0;
      const roots: number[] = [];
      if (Math.abs(cubic) <= 1e-14) {
        if (Math.abs(quadratic) > 1e-14) roots.push(-linear / (2 * quadratic));
      } else {
        const discriminant = 4 * quadratic * quadratic - 12 * cubic * linear;
        if (discriminant >= 0) {
          const root = Math.sqrt(discriminant);
          roots.push((-2 * quadratic - root) / (6 * cubic), (-2 * quadratic + root) / (6 * cubic));
        }
      }
      for (const t of roots) if (t > 0 && t < 1) include(splinePoint(a, b, t).positionM);
    }
  });
  return { minM: min, maxM: max };
}

function splineBoundsXZ(body: WaterBodyAsset): readonly [number, number, number, number] {
  const bounds = splineBounds(body);
  return [bounds.minM[0], bounds.minM[2], bounds.maxM[0], bounds.maxM[2]];
}

export type WaterBodyRenderBounds = Readonly<{
  componentYM: readonly [number, number];
  rasterYM: readonly [number, number];
  captureYM: readonly [number, number];
}>;

/** Component, raster and aggregate capture ranges have distinct expansion rules. */
export function waterBodyRenderBounds(
  body: WaterBodyAsset,
  matrix: readonly number[],
  staticMeshPositions: readonly ReadonlyMeshAttributeWindow[] = [],
): WaterBodyRenderBounds | undefined {
  const meshMin = [Infinity, Infinity, Infinity],
    meshMax = [-Infinity, -Infinity, -Infinity];
  for (const positions of staticMeshPositions)
    for (let vertex = 0; vertex < positions.count; vertex++)
      for (let axis = 0; axis < 3; axis++) {
        meshMin[axis] = Math.min(
          requireWaterValue(meshMin[axis]),
          requireWaterValue(positions.data[positions.offset + vertex * positions.stride + axis]),
        );
        meshMax[axis] = Math.max(
          requireWaterValue(meshMax[axis]),
          requireWaterValue(positions.data[positions.offset + vertex * positions.stride + axis]),
        );
      }
  let min = [...meshMin],
    max = [...meshMax];
  if (body.type === 'lake') {
    const bounds = splineBounds(body);
    min = [...bounds.minM];
    max = [...bounds.maxM];
  } else if (body.type === 'ocean') {
    const extent = body.oceanExtentM;
    if (!extent) return undefined;
    const center = body.oceanCenterM ?? [0, 0];
    const halfX =
      extent[0] /
      (2 *
        Math.hypot(
          requireWaterValue(matrix[0]),
          requireWaterValue(matrix[1]),
          requireWaterValue(matrix[2]),
        ));
    const halfZ =
      extent[1] /
      (2 *
        Math.hypot(
          requireWaterValue(matrix[8]),
          requireWaterValue(matrix[9]),
          requireWaterValue(matrix[10]),
        ));
    min = [center[0] - halfX, body.baseHeightM - (body.channelDepthM ?? 0), center[1] - halfZ];
    max = [center[0] + halfX, body.baseHeightM + (body.channelDepthM ?? 0), center[1] + halfZ];
  }
  if (body.type === 'lake' || body.type === 'river') {
    min[1] = requireWaterValue(min[1]) - (body.channelDepthM ?? 0);
    max[1] = requireWaterValue(max[1]) + (body.maxWaveHeightOffsetM ?? 0);
  }
  const worldY = (low: readonly number[], high: readonly number[]): readonly [number, number] => {
    let minimum = requireWaterValue(matrix[13]),
      maximum = minimum;
    for (let axis = 0; axis < 3; axis++) {
      const a = requireWaterValue(matrix[axis * 4 + 1]) * requireWaterValue(low[axis]),
        b = requireWaterValue(matrix[axis * 4 + 1]) * requireWaterValue(high[axis]);
      minimum += Math.min(a, b);
      maximum += Math.max(a, b);
    }
    return [minimum, maximum];
  };
  const componentYM = worldY(min, max);
  if (!componentYM.every(Number.isFinite)) return undefined;
  const envelope = body.maxWaveHeightM;
  const meshYM = body.type === 'river' ? worldY(meshMin, meshMax) : componentYM;
  const rasterYM: readonly [number, number] =
    body.type === 'river'
      ? [meshYM[0] - envelope, meshYM[1] + envelope]
      : [componentYM[0], componentYM[1] + envelope];
  const captureYM: readonly [number, number] = [
    componentYM[0] - envelope - 0.01,
    componentYM[1] + envelope + 0.01,
  ];
  return Object.freeze({ componentYM, rasterYM, captureYM });
}

const LAKE_MESH_COLUMNS = 11;
const LAKE_MESH_ROWS = 4;
const lakeMeshUv = (index: number, divisions: number): number =>
  halfFloat.f16ToF32(halfFloat.f32ToF16(1 - index / divisions));

function lakeMeshTriangleIndices(): number[] {
  const indices: number[] = [];
  for (let row = 0; row < LAKE_MESH_ROWS - 1; row++)
    for (let column = 0; column < LAKE_MESH_COLUMNS - 1; column++) {
      const topLeft = row * LAKE_MESH_COLUMNS + column;
      const bottomLeft = (row + 1) * LAKE_MESH_COLUMNS + column;
      indices.push(topLeft, bottomLeft, topLeft + 1, bottomLeft + 1, topLeft + 1, bottomLeft);
    }
  return indices;
}

function lakeBoundsMesh(
  body: WaterBodyAsset,
  height: number,
  bodyWorldMatrixM?: readonly number[],
): Result<MeshAsset, AssetError> {
  const [minX, minZ, maxX, maxZ] = splineBoundsXZ(body);
  if (!(maxX > minX && maxZ > minZ))
    return failure('non-degenerate exact Hermite spline XZ bounds for Lake visible mesh', [
      minX,
      minZ,
      maxX,
      maxZ,
    ]);
  let worldBounds: readonly [number, number, number, number] = [minX, minZ, maxX, maxZ];
  let worldY = height;
  let toLocal: ((point: Vec3) => Vec3) | undefined;
  let localNormal: Vec3 = [0, 1, 0];
  let flipWinding = false;
  if (bodyWorldMatrixM) {
    if (bodyWorldMatrixM.length !== 16 || !bodyWorldMatrixM.every(Number.isFinite))
      return failure('finite Body world transform for Lake world-AABB mesh', bodyWorldMatrixM);
    const m = bodyWorldMatrixM;
    const c0: Vec3 = [requireWaterValue(m[0]), requireWaterValue(m[1]), requireWaterValue(m[2])];
    const c1: Vec3 = [requireWaterValue(m[4]), requireWaterValue(m[5]), requireWaterValue(m[6])];
    const c2: Vec3 = [requireWaterValue(m[8]), requireWaterValue(m[9]), requireWaterValue(m[10])];
    const cofactor0 = vecCross(c1, c2),
      cofactor1 = vecCross(c2, c0),
      cofactor2 = vecCross(c0, c1);
    const determinant = vecDot(c0, cofactor0);
    if (!Number.isFinite(determinant) || Math.abs(determinant) < 1e-12)
      return failure('invertible Body transform for Lake world-AABB mesh', bodyWorldMatrixM);
    const transformed = rectRingXZ(minX, minZ, maxX, maxZ).map(([x, z]) =>
      transformPoint(m, [x, height, z]),
    );
    worldBounds = pointBoundsXZ(transformed, 2);
    worldY = transformPoint(m, [0, height, 0])[1];
    const translation: Vec3 = [
      requireWaterValue(m[12]),
      requireWaterValue(m[13]),
      requireWaterValue(m[14]),
    ];
    toLocal = (point) => {
      const relative = vecSub(point, translation);
      return [
        vecDot(relative, cofactor0) / determinant,
        vecDot(relative, cofactor1) / determinant,
        vecDot(relative, cofactor2) / determinant,
      ];
    };
    const up = vecNormalize([
      requireWaterValue(m[1]),
      requireWaterValue(m[5]),
      requireWaterValue(m[9]),
    ]);
    if (up[0] === 0 && up[1] === 0 && up[2] === 0)
      return failure('invertible world-up normal for Lake world-AABB mesh', bodyWorldMatrixM);
    localNormal = up;
    flipWinding = determinant < 0;
  }
  const [worldMinX, worldMinZ, worldMaxX, worldMaxZ] = worldBounds;
  const centerX = (worldMinX + worldMaxX) / 2,
    centerZ = (worldMinZ + worldMaxZ) / 2;
  const extentX = (worldMaxX - worldMinX) / 2,
    extentZ = (worldMaxZ - worldMinZ) / 2;
  const values = new Float32Array(LAKE_MESH_COLUMNS * LAKE_MESH_ROWS * 8);
  for (let row = 0; row < LAKE_MESH_ROWS; row++)
    for (let column = 0; column < LAKE_MESH_COLUMNS; column++) {
      const id = row * LAKE_MESH_COLUMNS + column;
      const x = 1 - (2 * column) / (LAKE_MESH_COLUMNS - 1);
      const z = 1 - (2 * row) / (LAKE_MESH_ROWS - 1);
      const world: Vec3 = [centerX + x * extentX, worldY, centerZ + z * extentZ];
      const position = toLocal?.(world) ?? world;
      values.set(
        [
          position[0],
          position[1],
          position[2],
          localNormal[0],
          localNormal[1],
          localNormal[2],
          lakeMeshUv(column, LAKE_MESH_COLUMNS - 1),
          lakeMeshUv(row, LAKE_MESH_ROWS - 1),
        ],
        id * 8,
      );
    }
  const indices = lakeMeshTriangleIndices();
  if (flipWinding)
    for (let index = 0; index < indices.length; index += 3)
      [indices[index + 1], indices[index + 2]] = [
        requireWaterValue(indices[index + 2]),
        requireWaterValue(indices[index + 1]),
      ];
  return meshFromInterleaved(values, new Uint32Array(indices));
}

function collisionHeightBounds(
  body: WaterBodyAsset,
): { minimumYM: number; maximumYM: number } | null {
  const centerOffset = (body.collision.collisionHeightOffsetM ?? 0) / 2;
  if (body.type === 'lake') {
    const depth = body.collision.channelDepthM;
    if (!depth || !(depth > 0)) return null;
    const half = depth / 2 + centerOffset;
    if (!(half > 0)) return null;
    const center = body.baseHeightM - depth / 2 + centerOffset;
    return { minimumYM: center - half, maximumYM: center + half };
  }
  if (body.type === 'ocean') {
    const halfHeight = body.collision.collisionHalfHeightM;
    if (!halfHeight || !(halfHeight > 0)) return null;
    const half = halfHeight + centerOffset;
    if (!(half > 0)) return null;
    const center = body.baseHeightM + (body.heightOffsetM ?? 0) - halfHeight + centerOffset;
    return { minimumYM: center - half, maximumYM: center + half };
  }
  const top = body.baseHeightM + centerOffset;
  const depth = Math.max(0, ...resolveWaterSplinePoints(body.spline).map((point) => point.depthM));
  return { minimumYM: top - depth, maximumYM: top };
}

function customMeshCollisionDescriptor(
  body: WaterBodyAsset,
  customCollisionMesh?: MeshAsset,
): WaterBodyCollisionDescriptor | null {
  if (
    body.collision.type !== 'custom-mesh' ||
    !(customCollisionMesh?.indices instanceof Uint32Array) ||
    !(customCollisionMesh.attributes.position instanceof Float32Array)
  )
    return null;
  const vertices = customCollisionMesh.attributes.position;
  const indices = customCollisionMesh.indices;
  if (
    vertices.length < 9 ||
    vertices.length % 3 ||
    indices.length < 3 ||
    indices.length % 3 ||
    [...indices].some((index) => index >= vertices.length / 3)
  )
    return null;
  let minX = Infinity,
    maxX = -Infinity,
    minY = Infinity,
    maxY = -Infinity,
    minZ = Infinity,
    maxZ = -Infinity;
  for (let i = 0; i < vertices.length; i += 3) {
    const x = requireWaterValue(vertices[i]),
      y = requireWaterValue(vertices[i + 1]),
      z = requireWaterValue(vertices[i + 2]);
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
    if (z < minZ) minZ = z;
    if (z > maxZ) maxZ = z;
  }
  if (!(maxX > minX && maxZ > minZ)) return null;
  return Object.freeze({
    footprint: { outer: rectRingXZ(minX, minZ, maxX, maxZ), holes: [] },
    minimumYM: minY,
    maximumYM: maxY,
    customMesh: {
      meshGuid: requireWaterValue(body.collision.meshGuid),
      vertices: [...vertices],
      indices: [...indices],
    },
  });
}

function resolveCollisionFootprint(
  body: WaterBodyAsset,
  oceanHalfExtentsM: Vec2 | undefined,
  bodyWorldMatrixM: readonly number[] | undefined,
): WaterBoundary | null {
  if (body.type === 'river') {
    const samples = flattenSplineSegments(
      sampleSplineSegments(
        body,
        body.geometryCook?.splineToleranceM ?? 0.05,
        bodyWorldMatrixM ?? body.geometryAuthoringWorldMatrixM,
      ),
      body.spline.closed,
    );
    const outline = riverOutline(samples);
    return outline.ok ? outline.value : null;
  }
  if (body.type === 'ocean') {
    if (!oceanHalfExtentsM || oceanHalfExtentsM.some((v) => !(v > 0) || !Number.isFinite(v)))
      return null;
    const [w, d] = oceanHalfExtentsM;
    return { outer: rectRingXZ(-w, -d, w, d), holes: [] };
  }
  if (body.type === 'custom')
    return body.collision.type === 'polygon' && body.collision.points
      ? { outer: body.collision.points, holes: [] }
      : null;
  if (body.type === 'lake') {
    const [minX, minZ, maxX, maxZ] = splineBoundsXZ(body);
    return { outer: rectRingXZ(minX, minZ, maxX, maxZ), holes: [] };
  }
  return null;
}

function riverCollisionDescriptor(
  body: WaterBodyAsset,
  footprint: WaterBoundary,
): WaterBodyCollisionDescriptor | null {
  const points = resolveWaterSplinePoints(body.spline);
  const riverSegmentConvexes = points.slice(0, -1).map((start, index) =>
    riverSplineCollisionConvexes(start, requireWaterValue(points[index + 1])).map((hull) => {
      const pts: Vec3[] = [];
      for (let i = 0; i < hull.length; i += 3)
        pts.push([
          requireWaterValue(hull[i]),
          requireWaterValue(hull[i + 1]),
          requireWaterValue(hull[i + 2]),
        ]);
      return pts;
    }),
  );
  if (!riverSegmentConvexes.length) return null;
  let minimumYM = Infinity,
    maximumYM = -Infinity;
  for (const segment of riverSegmentConvexes)
    for (const hull of segment)
      for (const point of hull) {
        if (point[1] < minimumYM) minimumYM = point[1];
        if (point[1] > maximumYM) maximumYM = point[1];
      }
  const topCap = Object.freeze([4, 5, 6, 7]);
  return Object.freeze({
    footprint,
    minimumYM,
    maximumYM,
    riverSegmentConvexes,
    riverSegmentConvexTopCapVertexIndices: Object.freeze(
      riverSegmentConvexes.map((segment) => Object.freeze(segment.map(() => topCap))),
    ),
  });
}

export function waterBodyCollisionDescriptor(
  body: WaterBodyAsset,
  oceanHalfExtentsM: Vec2 | undefined = body.collision.collisionHalfExtentsM,
  customCollisionMesh?: MeshAsset,
  bodyWorldMatrixM?: readonly number[],
): WaterBodyCollisionDescriptor | null {
  if (!body.collision.enabled) return null;
  if (body.geometrySnapshot) return body.geometrySnapshot.collisionDescriptor;
  const heights = collisionHeightBounds(body);
  if (heights === null) return null;
  if (body.type === 'custom' && body.collision.type === 'custom-mesh')
    return customMeshCollisionDescriptor(body, customCollisionMesh);
  const footprint = resolveCollisionFootprint(body, oceanHalfExtentsM, bodyWorldMatrixM);
  if (footprint === null) return null;
  if (body.type === 'river') return riverCollisionDescriptor(body, footprint);
  return Object.freeze({ footprint, ...heights });
}

export function waterBodyCollisionBoundary(
  body: WaterBodyAsset,
  oceanHalfExtentsM: Vec2 | undefined = body.collision.collisionHalfExtentsM,
): WaterBoundary | null {
  return waterBodyCollisionDescriptor(body, oceanHalfExtentsM)?.footprint ?? null;
}

function riverSurfaceMesh(points: readonly WaterSplinePoint[]): Result<MeshAsset, AssetError> {
  const vertices: number[] = [],
    indices: number[] = [];
  let distance = 0;
  for (let i = 0; i < points.length; i++) {
    const p = requireWaterValue(points[i]);
    if (i > 0)
      distance += Math.hypot(
        p.positionM[0] - requireWaterValue(points[i - 1]).positionM[0],
        p.positionM[2] - requireWaterValue(points[i - 1]).positionM[2],
      );
    const lateral = riverWaterInfoLateral(
        p,
        i === points.length - 1 ? p.arriveTangentM : p.leaveTangentM,
      ),
      nx = (lateral[0] * p.widthM) / 2,
      nz = (lateral[1] * p.widthM) / 2;
    vertices.push(p.positionM[0] - nx, p.positionM[1], p.positionM[2] - nz, 0, 1, 0, distance, 0);
    vertices.push(p.positionM[0] + nx, p.positionM[1], p.positionM[2] + nz, 0, 1, 0, distance, 1);
  }
  for (let row = 0; row < points.length - 1; row++) {
    const l0 = row * 2,
      r0 = l0 + 1,
      l1 = l0 + 2,
      r1 = l0 + 3;
    indices.push(l0, r0, r1, l0, r1, l1);
  }
  return meshFromInterleaved(new Float32Array(vertices), new Uint32Array(indices));
}

function dilatedRiverSurfaceMesh(
  points: readonly WaterSplinePoint[],
  dilationM: number,
): Result<MeshAsset, AssetError> {
  const vertices: number[] = [],
    indices: number[] = [];
  const rows: {
    point: WaterSplinePoint;
    distance: number;
    tangentSign: number;
    sampleIndex: number;
  }[] = [];
  let distance = 0;
  rows.push({ point: requireWaterValue(points[0]), distance, tangentSign: -1, sampleIndex: 0 });
  for (let index = 0; index < points.length; index++) {
    const point = requireWaterValue(points[index]);
    if (index > 0)
      distance += Math.hypot(
        point.positionM[0] - requireWaterValue(points[index - 1]).positionM[0],
        point.positionM[2] - requireWaterValue(points[index - 1]).positionM[2],
      );
    rows.push({ point, distance, tangentSign: 0, sampleIndex: index });
  }
  rows.push({
    point: requireWaterValue(points.at(-1)),
    distance,
    tangentSign: 1,
    sampleIndex: points.length - 1,
  });
  for (const [rowIndex, row] of rows.entries()) {
    const { point } = row;
    const isTerminal = rowIndex === 0 || rowIndex === rows.length - 1;
    const tangentSource =
      rowIndex === rows.length - 1 ||
      (rowIndex > 0 && rowIndex < rows.length - 1 && row.sampleIndex === points.length - 1)
        ? point.arriveTangentM
        : point.leaveTangentM;
    const frame = riverPointFrame({ ...point, leaveTangentM: tangentSource }, true);
    const extension: Vec3 = isTerminal
      ? [
          frame.direction[0] * row.tangentSign * dilationM,
          0,
          frame.direction[2] * row.tangentSign * dilationM,
        ]
      : [0, 0, 0];
    const halfWidth = point.widthM / 2;
    const innerOffset: Vec3 = [frame.lateral[0] * halfWidth, 0, frame.lateral[2] * halfWidth];
    const dilationOffset = frame.lateral.map((value) => value * dilationM) as [
      number,
      number,
      number,
    ];
    const lateralOffsets: readonly Vec3[] = [
      [
        -innerOffset[0] - dilationOffset[0],
        -dilationOffset[1],
        -innerOffset[2] - dilationOffset[2],
      ],
      [-innerOffset[0], 0, -innerOffset[2]],
      [innerOffset[0], 0, innerOffset[2]],
      [innerOffset[0] + dilationOffset[0], dilationOffset[1], innerOffset[2] + dilationOffset[2]],
    ];
    for (const [column, lateralOffset] of lateralOffsets.entries()) {
      const position: Vec3 = [
        point.positionM[0] + extension[0] + lateralOffset[0],
        point.positionM[1] + lateralOffset[1],
        point.positionM[2] + extension[2] + lateralOffset[2],
      ];
      vertices.push(...position, ...frame.up, row.distance, column / 3);
    }
  }
  for (let row = 0; row < rows.length - 1; row++) {
    const left = row * 4;
    const bands = row === 0 || row === rows.length - 2 ? [0, 1, 2] : [0, 2];
    for (const inner of bands) {
      const a = left + inner,
        b = a + 1,
        c = a + 4,
        d = a + 5;
      indices.push(a, b, d, a, d, c);
    }
  }
  const normalSums = new Float64Array(rows.length * 4 * 3);
  const vertPos = (v: number): Vec3 => [
    requireWaterValue(vertices[v * 8]),
    requireWaterValue(vertices[v * 8 + 1]),
    requireWaterValue(vertices[v * 8 + 2]),
  ];
  for (let index = 0; index < indices.length; index += 3) {
    const a = requireWaterValue(indices[index]),
      b = requireWaterValue(indices[index + 1]),
      c = requireWaterValue(indices[index + 2]);
    const pa = vertPos(a);
    const faceNormal = vecCross(vecSub(vertPos(b), pa), vecSub(vertPos(c), pa));
    for (const vertex of [a, b, c])
      for (let axis = 0; axis < 3; axis++)
        normalSums[vertex * 3 + axis] =
          requireWaterValue(normalSums[vertex * 3 + axis]) + requireWaterValue(faceNormal[axis]);
  }
  for (let vertex = 0; vertex < rows.length * 4; vertex++) {
    const normal = vecNormalize([
      requireWaterValue(normalSums[vertex * 3]),
      requireWaterValue(normalSums[vertex * 3 + 1]),
      requireWaterValue(normalSums[vertex * 3 + 2]),
    ]);
    const resolved = Math.hypot(...normal) > 1e-12 ? normal : ([0, 1, 0] satisfies Vec3);
    vertices[vertex * 8 + 3] = resolved[0];
    vertices[vertex * 8 + 4] = resolved[1];
    vertices[vertex * 8 + 5] = resolved[2];
  }
  return meshFromInterleaved(new Float32Array(vertices), new Uint32Array(indices));
}

const RIVER_MESH_LATERAL = [-0.5, -1 / 6, 1 / 6, 0.5] as const;
const RIVER_COLLISION_HULLS = [
  [0, 0.25],
  [0.75, 1],
  [0.5, 0.75],
  [0.25, 0.5],
] as const;

function riverPointFrame(point: WaterSplinePoint, useAuthoredOrientation: boolean) {
  const direction = vecNormalize(point.leaveTangentM);
  const sourceUp = useAuthoredOrientation ? point.up : ([0, 1, 0] as const);
  const projectedUp = vecNormalize(
    vecSub(sourceUp, vecScale(direction, vecDot(sourceUp, direction))),
  );
  const referenceUp =
    Math.hypot(...projectedUp) > 1e-9
      ? projectedUp
      : vecNormalize(vecCross(vecNormalize(vecCross(direction, [0, 1, 0])), direction));
  let lateral = vecNormalize(vecCross(direction, referenceUp));
  let up = vecNormalize(vecCross(lateral, direction));
  const roll = useAuthoredOrientation ? (point.rollAngle * Math.PI) / 180 : 0;
  if (roll !== 0) {
    const cosine = Math.cos(roll),
      sine = Math.sin(roll);
    const rolledLateral = vecAdd(vecScale(lateral, cosine), vecScale(up, sine));
    up = vecSub(vecScale(up, cosine), vecScale(lateral, sine));
    lateral = rolledLateral;
  }
  return { direction, lateral, up };
}

function riverWaterInfoLateral(point: WaterSplinePoint, tangent = point.leaveTangentM): Vec2 {
  const lateral = riverPointFrame({ ...point, leaveTangentM: tangent }, true).lateral;
  return Math.hypot(lateral[0], lateral[2]) > 1e-9 ? [lateral[0], lateral[2]] : [0, 0];
}

function riverSplineFrame(
  a: WaterSplinePoint,
  b: WaterSplinePoint,
  t: number,
  useAuthoredOrientation: boolean,
) {
  const point = splinePoint(a, b, t),
    frame = riverPointFrame(point, useAuthoredOrientation);
  const scale: Vec2 = [a.widthM + (b.widthM - a.widthM) * t, a.depthM + (b.depthM - a.depthM) * t];
  return { point, ...frame, scale };
}

function riverLocalToWorld(
  a: WaterSplinePoint,
  b: WaterSplinePoint,
  local: Vec3,
): { position: Vec3; up: Vec3 } {
  const frame = riverSplineFrame(a, b, local[0], false);
  const position: Vec3 = [
    frame.point.positionM[0] +
      frame.lateral[0] * local[1] * frame.scale[0] +
      frame.up[0] * local[2] * frame.scale[1],
    frame.point.positionM[1] +
      frame.lateral[1] * local[1] * frame.scale[0] +
      frame.up[1] * local[2] * frame.scale[1],
    frame.point.positionM[2] +
      frame.lateral[2] * local[1] * frame.scale[0] +
      frame.up[2] * local[2] * frame.scale[1],
  ];
  return {
    position,
    up: frame.up,
  };
}

function defaultRiverSplineMesh(
  a: WaterSplinePoint,
  b: WaterSplinePoint,
): Result<MeshAsset, AssetError> {
  // Audited /Water/Meshes/RiverMesh: 11 longitudinal rows by 4 width samples; 44 vertices and 60 triangles.
  const values = new Float32Array(44 * 8),
    colors = new Float32Array(44 * 4),
    indices: number[] = [];
  for (let xIndex = 0; xIndex <= 10; xIndex++) {
    const x = xIndex / 10;
    const point = splinePoint(a, b, x);
    const flow = riverVertexFlow(point.velocityMPerSec, point.leaveTangentM);
    for (let lateralIndex = 0; lateralIndex < RIVER_MESH_LATERAL.length; lateralIndex++) {
      const lateral = requireWaterValue(RIVER_MESH_LATERAL[lateralIndex]),
        vertex = xIndex * 4 + lateralIndex;
      const transformed = riverLocalToWorld(a, b, [x, lateral, 0]);
      values.set([...transformed.position, ...transformed.up, 1 - x, lateral + 0.5], vertex * 8);
      colors.set([...flow, 0, 0], vertex * 4);
    }
  }
  for (let x = 0; x < 10; x++)
    for (let y = 0; y < 3; y++) {
      const lowerStart = x * 4 + y,
        upperStart = (x + 1) * 4 + y;
      // The local X/Z/Y basis conversion is mirrored, so reverse each face for +Y normals.
      indices.push(
        upperStart,
        lowerStart,
        upperStart + 1,
        lowerStart + 1,
        upperStart + 1,
        lowerStart,
      );
    }
  const mesh = meshFromInterleaved(values, new Uint32Array(indices));
  return mesh.ok ? withVertexColors(mesh.value, colors) : mesh;
}

function riverVertexFlow(velocityMPerSec: number, tangent: Vec3): Vec2 {
  let speed = velocityMPerSec;
  let angle = Math.atan2(tangent[2], tangent[0]);
  if (angle < 0) angle += Math.PI * 2;
  if (speed < 0) {
    speed = -speed;
    angle = (angle + Math.PI) % (Math.PI * 2);
  }
  return [Math.min(speed / 10.24, 1), angle / (Math.PI * 2)];
}

export function riverSplineCollisionConvexes(
  a: WaterSplinePoint,
  b: WaterSplinePoint,
): readonly Float32Array[] {
  return Object.freeze(
    RIVER_COLLISION_HULLS.map(([minX, maxX]) => {
      const vertices: number[] = [];
      for (const local of [
        [minX, -0.5, -1],
        [maxX, -0.5, -1],
        [minX, 0.5, -1],
        [maxX, 0.5, -1],
        [minX, -0.5, 0],
        [maxX, -0.5, 0],
        [minX, 0.5, 0],
        [maxX, 0.5, 0],
      ] as const)
        vertices.push(...riverLocalToWorld(a, b, local).position);
      return new Float32Array(vertices);
    }),
  );
}

export function buildRiverPhysicsCandidateInput(input: {
  entity: number;
  sourceKey: string;
  revision: number;
  segments: readonly RiverSegmentGeometry[];
}): Result<DerivedPhysicsCandidateInput, AssetError> {
  const pieces = input.segments.flatMap((segment) => segment.collisionConvexes ?? []);
  if (!pieces.length)
    return failure(
      'River collision enabled and source convex groups available',
      input.segments.length,
    );
  const shape: ConvexCompoundShapeInput = {
    kind: 'convex-compound',
    id: 'water-river',
    revision: input.revision,
    pieces,
  };
  return ok({
    entity: input.entity,
    sourceKey: input.sourceKey,
    revision: input.revision,
    bodyType: 'static',
    shapes: [shape],
  });
}

type WaterBodyGeometryOptions = {
  oceanExtentM?: Vec2;
  oceanCenterM?: Vec2;
  bodyWorldMatrixM?: readonly number[];
  customOverride?: MeshAsset;
  customCollisionMesh?: MeshAsset;
  exclusionRingsM?: readonly (readonly Vec2[])[];
};

function prepareBodyBoundary(
  body: WaterBodyAsset,
  samples: readonly WaterSplinePoint[],
  options: WaterBodyGeometryOptions,
): Result<{ boundary: WaterBoundary; visibleMesh?: MeshAsset }, AssetError> {
  if (body.type === 'river') {
    const outline = riverOutline(samples);
    return outline.ok ? ok({ boundary: orientBoundary(outline.value) }) : outline;
  }
  if (body.type === 'lake')
    return ok({
      boundary: orientBoundary({
        outer: samples.map((p) => [p.positionM[0], p.positionM[2]]),
        holes: [],
      }),
    });
  if (body.type === 'ocean') {
    const oceanExtentM = options.oceanExtentM ?? body.oceanExtentM;
    if (!oceanExtentM || oceanExtentM.some((v) => !(v > 0) || !Number.isFinite(v)))
      return failure('positive Ocean body extent in meters', oceanExtentM);
    const [x, z] = options.oceanCenterM ?? body.oceanCenterM ?? [0, 0],
      [sx, sz] = oceanExtentM;
    return ok({
      boundary: orientBoundary({
        outer: rectRingXZ(x - sx / 2, z - sz / 2, x + sx / 2, z + sz / 2),
        holes: [samples.map((p) => [p.positionM[0], p.positionM[2]] satisfies Vec2)],
      }),
    });
  }
  if (body.customMeshOverrideGuid && !options.customOverride)
    return failure('resolved Custom override MeshAsset', body.customMeshOverrideGuid);
  if (options.customOverride) {
    const validated = prepareMeshData(options.customOverride, 'custom override');
    if (!validated.ok) return failure('valid Custom override MeshAsset', validated.error);
  }
  return ok({
    boundary: orientBoundary({ outer: body.queryFootprint, holes: [] }),
    ...(options.customOverride === undefined ? {} : { visibleMesh: options.customOverride }),
  });
}

function validateBodyCollisionDimensions(
  body: WaterBodyAsset,
  depth: number,
): Result<void, AssetError> {
  if (!body.collision.enabled) return ok(undefined);
  if (body.type === 'lake' && !(Number(body.collision.channelDepthM) > 0))
    return failure('positive Lake collision channelDepthM in meters', body.collision.channelDepthM);
  if (body.type === 'ocean' && !(Number(body.collision.collisionHalfHeightM) > 0))
    return failure(
      'positive Ocean collisionHalfHeightM in meters',
      body.collision.collisionHalfHeightM,
    );
  if (
    body.type === 'ocean' &&
    (!body.collision.collisionHalfExtentsM ||
      body.collision.collisionHalfExtentsM.some((v) => !(v > 0)))
  )
    return failure(
      'positive Ocean collision XZ world half extents in meters',
      body.collision.collisionHalfExtentsM,
    );
  if (
    (body.type === 'river' || body.type === 'custom') &&
    body.collision.type !== 'custom-mesh' &&
    depth <= 0
  )
    return failure('positive point depth in meters for River or Custom collision', depth);
  return ok(undefined);
}

function buildBodyCollisionMesh(
  body: WaterBodyAsset,
  collisionBoundary: WaterBoundary | null,
  collisionDescriptor: WaterBodyCollisionDescriptor | null,
  depth: number,
  customCollisionMesh?: MeshAsset,
): Result<MeshAsset | undefined, AssetError> {
  if (!body.collision.enabled) return ok(undefined);
  if (body.type === 'custom' && body.collision.type === 'river-prism')
    return failure('Custom collision type none, polygon or custom-mesh', body.collision.type);
  if (body.collision.type === 'custom-mesh' && !customCollisionMesh)
    return failure('resolved Custom collision MeshAsset', body.collision.meshGuid);
  if (body.type === 'river') return ok(undefined);
  let collision: Result<MeshAsset, AssetError> | undefined;
  if (body.collision.type === 'custom-mesh') collision = ok(requireWaterValue(customCollisionMesh));
  else if (collisionBoundary) {
    const checked = triangulateBoundary(collisionBoundary);
    if (!checked.ok) return checked;
    const top = collisionDescriptor?.maximumYM ?? body.baseHeightM;
    const colDepth = collisionDescriptor
      ? collisionDescriptor.maximumYM - collisionDescriptor.minimumYM
      : depth;
    collision = prismMesh(collisionBoundary, checked.value.triangles, top, colDepth);
  }
  if (!collision) return ok(undefined);
  if (!collision.ok) return collision;
  const built = buildMeshCollision(collision.value);
  return built.ok ? ok({ ...collision.value, collision: built.value }) : built;
}

function buildBodyDerivedSurfaces(
  body: WaterBodyAsset,
  boundary: WaterBoundary,
  triangles: readonly Triangle[],
  samples: readonly WaterSplinePoint[],
  oceanSurface?: MeshAsset,
): Result<
  { waterInfo?: MeshAsset; brushShape?: MeshAsset; dilatedWaterInfo?: MeshAsset },
  AssetError
> {
  if (body.type === 'custom') return ok({});
  const makeSurface = () =>
    body.type === 'river'
      ? riverSurfaceMesh(samples)
      : body.type === 'ocean'
        ? ok(requireWaterValue(oceanSurface))
        : surfaceMesh(boundary.outer.concat(...boundary.holes), triangles, body.baseHeightM);
  const waterInfo = body.flags.affectsWaterInfo ? makeSurface() : undefined;
  if (waterInfo && !waterInfo.ok) return waterInfo;
  const brushShape = body.flags.affectsLandscape ? makeSurface() : undefined;
  if (brushShape && !brushShape.ok) return brushShape;
  const shapeDilationM = body.shapeDilationM ?? WATER_BODY_DEFAULT_SHAPE_DILATION_M;
  let dilatedWaterInfo: Result<MeshAsset, AssetError> | undefined;
  if (body.flags.affectsWaterInfo && shapeDilationM > 0) {
    if (body.type === 'river') dilatedWaterInfo = dilatedRiverSurfaceMesh(samples, shapeDilationM);
    else {
      const dilated = dilateBoundary(boundary, shapeDilationM / 2);
      if (!dilated.ok) return dilated;
      dilatedWaterInfo = surfaceMesh(
        dilated.value.points,
        dilated.value.triangles,
        body.type === 'ocean' ? body.baseHeightM + (body.heightOffsetM ?? 0) : body.baseHeightM,
      );
    }
  }
  if (dilatedWaterInfo && !dilatedWaterInfo.ok) return dilatedWaterInfo;
  return ok({
    ...(waterInfo === undefined ? {} : { waterInfo: waterInfo.value }),
    ...(brushShape === undefined ? {} : { brushShape: brushShape.value }),
    ...(dilatedWaterInfo === undefined ? {} : { dilatedWaterInfo: dilatedWaterInfo.value }),
  });
}

function buildRiverFlowBuffers(
  body: WaterBodyAsset,
  samples: readonly WaterSplinePoint[],
  visibleMesh?: MeshAsset,
): { flowByVertex: Float32Array; colors: Float32Array } {
  const count = body.type === 'river' ? (visibleMesh?.vertices.length ?? 0) / 12 : 0;
  const flowByVertex = new Float32Array(count * 2);
  const colors = new Float32Array(count * 4);
  if (body.type === 'river' && visibleMesh) {
    for (let vertex = 0; vertex < count; vertex++) {
      const sampleIndex = Math.floor(vertex / 2);
      const point = requireWaterValue(samples[sampleIndex]);
      const tangent =
        !body.spline.closed && sampleIndex === samples.length - 1
          ? point.arriveTangentM
          : point.leaveTangentM;
      const flow = riverVertexFlow(point.velocityMPerSec, tangent);
      flowByVertex.set(flow, vertex * 2);
      colors.set([flow[0], flow[1], 0, 0], vertex * 4);
    }
  }
  return { flowByVertex, colors };
}

function applyFlowColor(
  body: WaterBodyAsset,
  mesh: MeshAsset | undefined,
  colors: Float32Array,
): Result<MeshAsset | undefined, AssetError> {
  if (!mesh || (body.type !== 'river' && body.type !== 'custom')) return ok(mesh);
  const position = mesh.attributes.position;
  if (body.type === 'custom' && !(position instanceof Float32Array))
    return failure('Float32Array positions for Custom water flow colour projection', position);
  const meshColors =
    body.type === 'river' ? colors : new Float32Array(((position as Float32Array).length / 3) * 4);
  return withVertexColors(mesh, meshColors);
}

function buildBodyVisibleSurface(
  body: WaterBodyAsset,
  boundary: WaterBoundary,
  samples: readonly WaterSplinePoint[],
  options: WaterBodyGeometryOptions,
  initialVisible?: MeshAsset,
): Result<
  { visibleMesh?: MeshAsset; triangles: Triangle[]; oceanSurface?: MeshAsset },
  AssetError
> {
  if (body.type === 'custom')
    return ok({
      ...(initialVisible === undefined ? {} : { visibleMesh: initialVisible }),
      triangles: [],
    });
  if (body.type === 'ocean') {
    const made = buildOceanSurfaceMesh(boundary, body.baseHeightM + (body.heightOffsetM ?? 0));
    return made.ok
      ? ok({ visibleMesh: made.value, triangles: [], oceanSurface: made.value })
      : made;
  }
  if (body.type === 'river') {
    const made = riverSurfaceMesh(samples);
    return made.ok ? ok({ visibleMesh: made.value, triangles: [] }) : made;
  }
  const validated = triangulateBoundary(boundary);
  if (!validated.ok) return validated;
  const made =
    body.type === 'lake'
      ? lakeBoundsMesh(body, body.baseHeightM, options.bodyWorldMatrixM)
      : surfaceMesh(validated.value.points, validated.value.triangles, body.baseHeightM);
  return made.ok ? ok({ visibleMesh: made.value, triangles: validated.value.triangles }) : made;
}

function applyBodyFlowSurfaces(
  body: WaterBodyAsset,
  samples: readonly WaterSplinePoint[],
  options: WaterBodyGeometryOptions,
  visibleMesh: MeshAsset | undefined,
  derived: { waterInfo?: MeshAsset; brushShape?: MeshAsset; dilatedWaterInfo?: MeshAsset },
): Result<
  {
    flowByVertex: Float32Array;
    visibleMesh?: MeshAsset;
    waterInfoMesh?: MeshAsset;
    brushShapeMesh?: MeshAsset;
    dilatedWaterInfoMesh?: MeshAsset;
  },
  AssetError
> {
  const { flowByVertex, colors } = buildRiverFlowBuffers(body, samples, visibleMesh);
  const target = (enabled: boolean, mesh?: MeshAsset) =>
    enabled ? (mesh ?? (body.type === 'custom' ? options.customOverride : undefined)) : undefined;
  const vis = body.type === 'custom' ? ok(visibleMesh) : applyFlowColor(body, visibleMesh, colors);
  if (!vis.ok) return vis;
  const wi = applyFlowColor(body, target(body.flags.affectsWaterInfo, derived.waterInfo), colors);
  if (!wi.ok) return wi;
  const br = applyFlowColor(body, target(body.flags.affectsLandscape, derived.brushShape), colors);
  if (!br.ok) return br;
  return ok({
    flowByVertex,
    ...(vis.value === undefined ? {} : { visibleMesh: vis.value }),
    ...(wi.value === undefined ? {} : { waterInfoMesh: wi.value }),
    ...(br.value === undefined ? {} : { brushShapeMesh: br.value }),
    ...(derived.dilatedWaterInfo === undefined
      ? {}
      : { dilatedWaterInfoMesh: derived.dilatedWaterInfo }),
  });
}

function buildBodyGeometryResult(
  body: WaterBodyAsset,
  boundary: WaterBoundary,
  collisionBoundary: WaterBoundary | null,
  riverSegments: readonly RiverSegmentGeometry[],
  flow: {
    flowByVertex: Float32Array;
    visibleMesh?: MeshAsset;
    waterInfoMesh?: MeshAsset;
    brushShapeMesh?: MeshAsset;
    dilatedWaterInfoMesh?: MeshAsset;
  },
  collisionMesh: MeshAsset | undefined,
  exclusionRingsM: readonly (readonly Vec2[])[],
): WaterBodyGeometry {
  const { visibleMesh, waterInfoMesh, brushShapeMesh, dilatedWaterInfoMesh, flowByVertex } = flow;
  return Object.freeze({
    ...(body.type !== 'river' && visibleMesh !== undefined ? { visibleMesh } : {}),
    ...(body.type === 'river' && body.renderOptions?.visible !== false
      ? { visibleSegments: Object.freeze(riverSegments.map((s) => s.visibleMesh)) }
      : {}),
    ...(waterInfoMesh === undefined ? {} : { waterInfoMesh }),
    ...(dilatedWaterInfoMesh === undefined ? {} : { dilatedWaterInfoMesh }),
    ...(brushShapeMesh === undefined ? {} : { brushShapeMesh }),
    ...(collisionMesh === undefined ? {} : { collisionMesh }),
    riverSegments,
    queryFootprint: body.geometrySnapshot?.queryFootprint ?? boundary,
    collisionFootprint: body.collision.enabled && body.type !== 'river' ? collisionBoundary : null,
    queryExclusions: exclusionRingsM,
    flowByVertex,
    maxWaveHeightM: body.maxWaveHeightM,
  });
}

export function buildWaterBodyGeometry(
  body: WaterBodyAsset,
  options: WaterBodyGeometryOptions = {},
): Result<WaterBodyGeometry, AssetError> {
  const samplingMatrix = options.bodyWorldMatrixM ?? body.geometryAuthoringWorldMatrixM;
  const tolerance = body.geometryCook?.splineToleranceM ?? (body.type === 'river' ? 0.05 : 0.1);
  const sampledSegments = sampleSplineSegments(body, tolerance, samplingMatrix);
  const samples = flattenSplineSegments(sampledSegments, body.spline.closed);
  const riverSegments =
    body.type === 'river'
      ? makeRiverSegments(body, sampledSegments)
      : ok([] as readonly RiverSegmentGeometry[]);
  if (!riverSegments.ok) return riverSegments;
  const prepared = prepareBodyBoundary(body, samples, options);
  if (!prepared.ok) return prepared;
  const { boundary } = prepared.value;
  const vis = buildBodyVisibleSurface(body, boundary, samples, options, prepared.value.visibleMesh);
  if (!vis.ok) return vis;
  const depth = Math.max(0, ...samples.map((point) => point.depthM));
  const dims = validateBodyCollisionDimensions(body, depth);
  if (!dims.ok) return dims;
  const collisionDescriptor = waterBodyCollisionDescriptor(
    body,
    body.collision.collisionHalfExtentsM,
    options.customCollisionMesh,
    samplingMatrix,
  );
  const baseCollision = collisionDescriptor?.footprint ?? null;
  const collisionBoundary = baseCollision
    ? orientBoundary(
        body.type === 'ocean'
          ? { outer: baseCollision.outer, holes: options.exclusionRingsM ?? [] }
          : baseCollision,
      )
    : null;
  const collisionSurface = buildBodyCollisionMesh(
    body,
    collisionBoundary,
    collisionDescriptor,
    depth,
    options.customCollisionMesh,
  );
  if (!collisionSurface.ok) return collisionSurface;
  const derived = buildBodyDerivedSurfaces(
    body,
    boundary,
    vis.value.triangles,
    samples,
    vis.value.oceanSurface,
  );
  if (!derived.ok) return derived;
  const flow = applyBodyFlowSurfaces(body, samples, options, vis.value.visibleMesh, derived.value);
  if (!flow.ok) return flow;
  return ok(
    buildBodyGeometryResult(
      body,
      boundary,
      collisionBoundary,
      riverSegments.value,
      flow.value,
      collisionSurface.value,
      options.exclusionRingsM ?? [],
    ),
  );
}
