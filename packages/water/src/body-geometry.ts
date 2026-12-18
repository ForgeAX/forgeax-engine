// WaterBody derived geometry (visible, WaterInfo, dilated WaterInfo, and collision meshes)
// aligned with UE 5.8 FWaterBodyMeshBuilder & UWaterBody{River,Lake,Ocean,Custom}Component.

import {
  buildMeshCollision,
  meshFromInterleaved,
  prepareMeshData,
  type ReadonlyMeshAttributeWindow,
  withVertexColors,
} from '@forgeax/engine-geometry';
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
  closingWaterSplinePoint,
  evaluateWaterSplinePoint,
  flattenSplineSegments,
  resolveWaterSplinePoints,
  sampleSplineSegments,
  type WaterSplinePoint,
  waterSplineBounds,
} from './body-spline.js';
import type { Vec2, Vec3, WaterBodyAsset } from './contracts.js';
import { requireWaterValue } from './contracts.js';
import {
  pointBoundsXZ,
  rectRingXZ,
  vecAdd,
  vecCross,
  vecDot,
  vecNormalize,
  vecScale,
  vecSub,
} from './mesh-transforms.js';
import {
  edgesIntersect,
  firstRingCrossing,
  orientXZ,
  ringContainsPoint,
  twiceSignedRingArea,
} from './polygon.js';

export { flattenSplineSegments, sampleSplineSegments };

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
  collisionMesh?: MeshAsset;
  riverSegments: readonly RiverSegmentGeometry[];
  queryFootprint: WaterBoundary;
  collisionFootprint: WaterBoundary | null;
  collisionDescriptor: WaterBodyCollisionDescriptor | null;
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

export type WaterBodyRenderBounds = Readonly<{
  componentYM: readonly [number, number];
  rasterYM: readonly [number, number];
  captureYM: readonly [number, number];
}>;

type WaterBodyGeometryOptions = {
  oceanExtentM?: Vec2;
  oceanCenterM?: Vec2;
  bodyWorldMatrixM?: readonly number[];
  customOverride?: MeshAsset;
  customCollisionMesh?: MeshAsset;
  exclusionRingsM?: readonly (readonly Vec2[])[];
};

type Triangle = readonly [number, number, number];

interface TriangulatedBoundary {
  points: Vec2[];
  triangles: Triangle[];
}

const RIVER_CONVEX_TOP_CAP_INDICES = Object.freeze([4, 5, 6, 7] as const);
const RIVER_CONVEX_SLICE_RANGES = [
  [0, 0.25],
  [0.75, 1],
  [0.5, 0.75],
  [0.25, 0.5],
] as const;
const RIVER_CONVEX_LOCAL_CORNERS = [
  [-0.5, -1],
  [0.5, -1],
  [-0.5, 0],
  [0.5, 0],
] as const;
const RIVER_MESH_COLUMNS = [-0.5, -1 / 6, 1 / 6, 0.5] as const;

function geometryFailure(expected: string, detail: unknown): Result<never, AssetError> {
  return err(
    new AssetError({
      code: 'asset-parse-failed',
      expected,
      hint: 'repair the water body geometry source and cook it again',
      detail: { field: 'water-body-geometry', got: detail },
    }),
  );
}

function flatBodySurfaceYM(body: Pick<WaterBodyAsset, 'type' | 'baseHeightM' | 'heightOffsetM'>) {
  return body.baseHeightM + (body.type === 'ocean' ? (body.heightOffsetM ?? 0) : 0);
}

function orientBoundary(boundary: WaterBoundary): WaterBoundary {
  const outer =
    twiceSignedRingArea(boundary.outer) > 0 ? [...boundary.outer].reverse() : boundary.outer;
  const holes = boundary.holes.map((ring) =>
    twiceSignedRingArea(ring) < 0 ? [...ring].reverse() : ring,
  );
  return { outer, holes };
}

function findRingsCrossing(
  leftRing: readonly Vec2[],
  rightRing: readonly Vec2[],
): readonly [number, number] | undefined {
  for (let i = 0; i < leftRing.length; i++) {
    const leftStart = requireWaterValue(leftRing[i]);
    const leftEnd = requireWaterValue(leftRing[(i + 1) % leftRing.length]);
    for (let j = 0; j < rightRing.length; j++) {
      const rightStart = requireWaterValue(rightRing[j]);
      const rightEnd = requireWaterValue(rightRing[(j + 1) % rightRing.length]);
      if (edgesIntersect(leftStart, leftEnd, rightStart, rightEnd)) return [i, j];
    }
  }
  return undefined;
}

function validateRings(rings: readonly (readonly Vec2[])[]): Result<void, AssetError> {
  for (const [ringIndex, ring] of rings.entries()) {
    if (ring.length < 3 || Math.abs(twiceSignedRingArea(ring)) < 1e-10) {
      return geometryFailure('non-degenerate polygon rings', { ring: ringIndex });
    }
    const crossing = firstRingCrossing(ring);
    if (crossing) {
      return geometryFailure('simple polygon rings without self-intersection', {
        ring: ringIndex,
        edges: crossing,
      });
    }
  }
  for (let outerIndex = 0; outerIndex < rings.length; outerIndex++) {
    for (let innerIndex = outerIndex + 1; innerIndex < rings.length; innerIndex++) {
      const leftRing = requireWaterValue(rings[outerIndex]);
      const rightRing = requireWaterValue(rings[innerIndex]);
      const crossing = findRingsCrossing(leftRing, rightRing);
      if (crossing) {
        return geometryFailure('separate nested polygon rings without touching boundaries', {
          rings: [outerIndex, innerIndex],
          edges: crossing,
        });
      }
      if (outerIndex === 0) {
        if (!ringContainsPoint(leftRing, requireWaterValue(rightRing[0]), true)) {
          return geometryFailure('hole rings strictly inside outer contour', {
            rings: [outerIndex, innerIndex],
          });
        }
      } else if (
        ringContainsPoint(leftRing, requireWaterValue(rightRing[0]), true) ||
        ringContainsPoint(rightRing, requireWaterValue(leftRing[0]), true)
      ) {
        return geometryFailure('disjoint hole rings without nesting', {
          rings: [outerIndex, innerIndex],
        });
      }
    }
  }
  return ok(undefined);
}

function triangulateBoundary(boundary: WaterBoundary): Result<TriangulatedBoundary, AssetError> {
  const oriented = orientBoundary(boundary);
  const rings = [oriented.outer, ...oriented.holes];
  const valid = validateRings(rings);
  if (!valid.ok) return valid;

  const points: Vec2[] = [];
  const constrainedEdges: [number, number][] = [];
  let baseVertex = 0;
  for (const ring of rings) {
    for (let i = 0; i < ring.length; i++) {
      points.push(requireWaterValue(ring[i]));
      constrainedEdges.push([baseVertex + i, baseVertex + ((i + 1) % ring.length)]);
    }
    baseVertex += ring.length;
  }

  const triangles = cdt2d(points, constrainedEdges, {
    delaunay: true,
    interior: true,
    exterior: false,
  }) as Triangle[];
  return triangles.length > 0
    ? ok({ points, triangles })
    : geometryFailure(
        'constrained Delaunay triangulation covering polygon domain',
        'empty triangulation',
      );
}

function dilateBoundary(
  boundary: WaterBoundary,
  radiusM: number,
): Result<TriangulatedBoundary, AssetError> {
  try {
    const inputPaths = [boundary.outer, ...boundary.holes].map((ring, ringIndex) => {
      const directed =
        twiceSignedRingArea(ring) > 0 !== (ringIndex === 0) ? [...ring].reverse() : ring;
      return directed.map(([x, y]) => ({ x, y }));
    });
    const dilatedPaths = inflatePathsD(inputPaths, radiusM, JoinType.Miter, EndType.Polygon, 2, 6);
    const outers: Vec2[][] = [];
    const holes: Vec2[][] = [];
    for (const path of dilatedPaths) {
      const ring = path.map(({ x, y }): Vec2 => [x, y]);
      const area = twiceSignedRingArea(ring);
      if (area > 0) outers.push(ring);
      else if (area < 0) holes.push(ring);
    }
    if (outers.length !== 1) {
      return geometryFailure('Clipper2 offset preserving one WaterBody outer contour', {
        radius: radiusM,
        outerCount: outers.length,
      });
    }
    return triangulateBoundary(orientBoundary({ outer: requireWaterValue(outers[0]), holes }));
  } catch (detail) {
    return geometryFailure('a valid WaterInfo footprint polygon offset', {
      radius: radiusM,
      detail: String(detail),
    });
  }
}

function buildFlatSurfaceMesh(
  points: readonly Vec2[],
  triangles: readonly Triangle[],
  heightM: number,
): Result<MeshAsset, AssetError> {
  const vertexValues = new Float32Array(points.length * 8);
  const indices = new Uint32Array(triangles.length * 3);
  for (let i = 0; i < points.length; i++) {
    const [x, z] = requireWaterValue(points[i]);
    const offset = i * 8;
    vertexValues[offset] = x;
    vertexValues[offset + 1] = heightM;
    vertexValues[offset + 2] = z;
    vertexValues[offset + 4] = 1;
    vertexValues[offset + 6] = x;
    vertexValues[offset + 7] = z;
  }
  let indexOffset = 0;
  for (const [a, b, c] of triangles) {
    indices[indexOffset++] = a;
    indices[indexOffset++] = c;
    indices[indexOffset++] = b;
  }
  return meshFromInterleaved(vertexValues, indices);
}

/** UE 5.8 UWaterBodyOceanComponent::GenerateWaterBodyMesh central island CDT + 8-quad outer ring. */
function buildOceanSurfaceMesh(
  boundary: WaterBoundary,
  heightM: number,
): Result<MeshAsset, AssetError> {
  const islandRing = boundary.holes[0];
  if (!islandRing) {
    const triangulated = triangulateBoundary(boundary);
    return triangulated.ok
      ? buildFlatSurfaceMesh(triangulated.value.points, triangulated.value.triangles, heightM)
      : triangulated;
  }
  const [outerLeft, outerBottom, outerRight, outerTop] = pointBoundsXZ(boundary.outer, 1);
  const [rawInnerLeft, rawInnerBottom, rawInnerRight, rawInnerTop] = pointBoundsXZ(islandRing, 1);
  const innerLeft = Math.min(0, rawInnerLeft) - 0.01;
  const innerRight = Math.max(0, rawInnerRight) + 0.01;
  const innerBottom = Math.min(0, rawInnerBottom) - 0.01;
  const innerTop = Math.max(0, rawInnerTop) + 0.01;
  if (
    !(
      outerLeft < innerLeft &&
      innerLeft < innerRight &&
      innerRight < outerRight &&
      outerBottom < innerBottom &&
      innerBottom < innerTop &&
      innerTop < outerTop
    )
  ) {
    return geometryFailure(
      'Ocean island bounds plus 1 cm margin strictly inside the Ocean bounds',
      {
        innerBounds: [innerLeft, innerBottom, innerRight, innerTop],
        outerBounds: [outerLeft, outerBottom, outerRight, outerTop],
      },
    );
  }

  const innerTriangulation = triangulateBoundary(
    orientBoundary({
      outer: rectRingXZ(innerLeft, innerBottom, innerRight, innerTop),
      holes: [islandRing],
    }),
  );
  if (!innerTriangulation.ok) return innerTriangulation;

  const { points, triangles } = innerTriangulation.value;
  const vertexIndexByKey = new Map(points.map((pt, idx) => [`${pt[0]},${pt[1]}`, idx]));
  const surroundingQuads = [
    [innerLeft, innerTop, innerRight, outerTop],
    [innerRight, innerBottom, outerRight, innerTop],
    [innerLeft, innerBottom, innerRight, outerBottom],
    [outerLeft, innerBottom, innerLeft, innerTop],
    [outerLeft, innerTop, innerLeft, outerTop],
    [innerRight, innerTop, outerRight, outerTop],
    [innerRight, outerBottom, outerRight, innerBottom],
    [outerLeft, outerBottom, innerLeft, innerBottom],
  ] as const;

  for (const [x0, z0, x1, z1] of surroundingQuads) {
    const quad = rectRingXZ(x0, z0, x1, z1);
    const [a, b, c, d] = quad.map((point) => {
      const key = `${point[0]},${point[1]}`;
      const existing = vertexIndexByKey.get(key);
      if (existing !== undefined) return existing;
      const addedIndex = points.length;
      vertexIndexByKey.set(key, addedIndex);
      points.push(point);
      return addedIndex;
    }) as [number, number, number, number];
    if (
      orientXZ(requireWaterValue(quad[0]), requireWaterValue(quad[3]), requireWaterValue(quad[1])) >
      0
    ) {
      triangles.push([a, d, b], [b, d, c]);
    } else {
      triangles.push([a, b, d], [b, c, d]);
    }
  }
  return buildFlatSurfaceMesh(points, triangles, heightM);
}

function buildPrismCollisionMesh(
  boundary: WaterBoundary,
  triangles: readonly Triangle[],
  topYM: number,
  depthM: number,
): Result<MeshAsset, AssetError> {
  const contourPoints = boundary.outer.concat(...boundary.holes);
  const vertexValues: number[] = [];
  const indices: number[] = [];

  const emitTriangle = (first: Vec3, second: Vec3, third: Vec3, expectedNormal: Vec3) => {
    let v1 = second;
    let v2 = third;
    let normal = vecCross(vecSub(v1, first), vecSub(v2, first));
    if (vecDot(normal, expectedNormal) < 0) {
      [v1, v2] = [v2, v1];
      normal = vecScale(normal, -1);
    }
    const normalLen = Math.hypot(...normal);
    if (!(normalLen > 0)) return;
    const unitNormal = vecScale(normal, 1 / normalLen);
    for (const vertex of [first, v1, v2]) {
      indices.push(vertexValues.length / 8);
      vertexValues.push(vertex[0], vertex[1], vertex[2], ...unitNormal, vertex[0], vertex[2]);
    }
  };

  const prismVertexAt = (pointIndex: number, isBottom: boolean): Vec3 => {
    const point = requireWaterValue(contourPoints[pointIndex]);
    return [point[0], topYM - (isBottom ? depthM : 0), point[1]];
  };

  for (const [t0, t1, t2] of triangles) {
    emitTriangle(
      prismVertexAt(t0, false),
      prismVertexAt(t1, false),
      prismVertexAt(t2, false),
      [0, 1, 0],
    );
    emitTriangle(
      prismVertexAt(t0, true),
      prismVertexAt(t2, true),
      prismVertexAt(t1, true),
      [0, -1, 0],
    );
  }

  let ringBase = 0;
  for (const ring of [boundary.outer, ...boundary.holes]) {
    for (let i = 0; i < ring.length; i++) {
      const next = (i + 1) % ring.length;
      const start = requireWaterValue(ring[i]);
      const end = requireWaterValue(ring[next]);
      const wallNormal: Vec3 = [-(end[1] - start[1]), 0, end[0] - start[0]];
      const bottomStart = prismVertexAt(ringBase + i, true);
      const bottomEnd = prismVertexAt(ringBase + next, true);
      const topEnd = prismVertexAt(ringBase + next, false);
      const topStart = prismVertexAt(ringBase + i, false);
      emitTriangle(bottomStart, bottomEnd, topEnd, wallNormal);
      emitTriangle(bottomStart, topEnd, topStart, wallNormal);
    }
    ringBase += ring.length;
  }
  return meshFromInterleaved(new Float32Array(vertexValues), new Uint32Array(indices));
}

function staticMeshPositionBounds(windows: readonly ReadonlyMeshAttributeWindow[]) {
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  for (const win of windows) {
    for (let vertex = 0; vertex < win.count; vertex++) {
      const base = win.offset + vertex * win.stride;
      for (let axis = 0; axis < 3; axis++) {
        const value = requireWaterValue(win.data[base + axis]);
        min[axis] = Math.min(requireWaterValue(min[axis]), value);
        max[axis] = Math.max(requireWaterValue(max[axis]), value);
      }
    }
  }
  return { min, max };
}

function projectWorldYRange(
  matrix: readonly number[],
  localMin: readonly number[],
  localMax: readonly number[],
): readonly [number, number] {
  let minY = requireWaterValue(matrix[13]);
  let maxY = minY;
  for (let axis = 0; axis < 3; axis++) {
    const colY = requireWaterValue(matrix[axis * 4 + 1]);
    const low = colY * requireWaterValue(localMin[axis]);
    const high = colY * requireWaterValue(localMax[axis]);
    minY += Math.min(low, high);
    maxY += Math.max(low, high);
  }
  return [minY, maxY];
}

export function waterBodyRenderBounds(
  body: WaterBodyAsset,
  matrix: readonly number[],
  staticMeshPositions: readonly ReadonlyMeshAttributeWindow[] = [],
): WaterBodyRenderBounds | undefined {
  const { min: meshMin, max: meshMax } = staticMeshPositionBounds(staticMeshPositions);
  let localMin = [...meshMin];
  let localMax = [...meshMax];

  if (body.type === 'lake') {
    const bounds = waterSplineBounds(body.spline);
    localMin = [...bounds.minM];
    localMax = [...bounds.maxM];
  } else if (body.type === 'ocean') {
    if (!body.oceanExtentM) return undefined;
    const [centerX, centerZ] = body.oceanCenterM ?? [0, 0];
    const [extentX, extentZ] = body.oceanExtentM;
    const channelDepth = body.channelDepthM ?? 0;
    const scaleX = Math.hypot(
      requireWaterValue(matrix[0]),
      requireWaterValue(matrix[1]),
      requireWaterValue(matrix[2]),
    );
    const scaleZ = Math.hypot(
      requireWaterValue(matrix[8]),
      requireWaterValue(matrix[9]),
      requireWaterValue(matrix[10]),
    );
    const halfX = extentX / (2 * scaleX);
    const halfZ = extentZ / (2 * scaleZ);
    localMin = [centerX - halfX, body.baseHeightM - channelDepth, centerZ - halfZ];
    localMax = [centerX + halfX, body.baseHeightM + channelDepth, centerZ + halfZ];
  }

  if (body.type === 'lake' || body.type === 'river') {
    localMin[1] = requireWaterValue(localMin[1]) - (body.channelDepthM ?? 0);
    localMax[1] = requireWaterValue(localMax[1]) + (body.maxWaveHeightOffsetM ?? 0);
  }

  const componentYM = projectWorldYRange(matrix, localMin, localMax);
  if (!componentYM.every(Number.isFinite)) return undefined;

  const waveEnvelopeM = body.maxWaveHeightM;
  const isRiver = body.type === 'river';
  const meshYM = isRiver ? projectWorldYRange(matrix, meshMin, meshMax) : componentYM;
  const rasterYM: readonly [number, number] = isRiver
    ? [meshYM[0] - waveEnvelopeM, meshYM[1] + waveEnvelopeM]
    : [componentYM[0], componentYM[1] + waveEnvelopeM];

  return Object.freeze({
    componentYM,
    rasterYM,
    captureYM: [componentYM[0] - waveEnvelopeM - 0.01, componentYM[1] + waveEnvelopeM + 0.01],
  });
}

function riverTangentFrame(tangent: Vec3, authoredPoint?: WaterSplinePoint) {
  const direction = vecNormalize(tangent);
  const sourceUp = authoredPoint ? authoredPoint.up : ([0, 1, 0] as const);
  const projectedUp = vecNormalize(
    vecSub(sourceUp, vecScale(direction, vecDot(sourceUp, direction))),
  );
  const referenceUp =
    Math.hypot(...projectedUp) > 1e-9
      ? projectedUp
      : vecNormalize(vecCross(vecNormalize(vecCross(direction, [0, 1, 0])), direction));
  let lateral = vecNormalize(vecCross(direction, referenceUp));
  let up = vecNormalize(vecCross(lateral, direction));
  const rollRadians = authoredPoint ? (authoredPoint.rollAngle * Math.PI) / 180 : 0;
  if (rollRadians !== 0) {
    const cosRoll = Math.cos(rollRadians);
    const sinRoll = Math.sin(rollRadians);
    const rolledLateral = vecAdd(vecScale(lateral, cosRoll), vecScale(up, sinRoll));
    up = vecSub(vecScale(up, cosRoll), vecScale(lateral, sinRoll));
    lateral = rolledLateral;
  }
  const lateralXZ: Vec2 =
    Math.hypot(lateral[0], lateral[2]) > 1e-9 ? [lateral[0], lateral[2]] : [0, 0];
  return { direction, lateral, lateralXZ, up };
}

/** UE 5.8 FWaterUtils::PackFlowData normalized magnitude (<= 10.24 m/s) and [0, 1) heading angle. */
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

function evaluateRiverSlice(start: WaterSplinePoint, end: WaterSplinePoint, t: number) {
  const sample = evaluateWaterSplinePoint(start, end, t);
  const frame = riverTangentFrame(sample.leaveTangentM);
  return { sample, frame };
}

function riverSlicePoint(
  sample: WaterSplinePoint,
  frame: ReturnType<typeof riverTangentFrame>,
  lateralFactor: number,
  verticalFactor: number,
): Vec3 {
  const latScale = lateralFactor * sample.widthM;
  const vertScale = verticalFactor * sample.depthM;
  return [
    sample.positionM[0] + frame.lateral[0] * latScale + frame.up[0] * vertScale,
    sample.positionM[1] + frame.lateral[1] * latScale + frame.up[1] * vertScale,
    sample.positionM[2] + frame.lateral[2] * latScale + frame.up[2] * vertScale,
  ];
}

function defaultRiverSplineMesh(
  start: WaterSplinePoint,
  end: WaterSplinePoint,
): Result<MeshAsset, AssetError> {
  const vertexValues = new Float32Array(44 * 8);
  const vertexColors = new Float32Array(44 * 4);
  const indices = new Uint32Array(10 * 3 * 6);

  for (let step = 0; step <= 10; step++) {
    const t = step / 10;
    const { sample, frame } = evaluateRiverSlice(start, end, t);
    const [flowSpeed, flowAngle] = riverVertexFlow(sample.velocityMPerSec, sample.leaveTangentM);
    for (let col = 0; col < 4; col++) {
      const lateralCoord = requireWaterValue(RIVER_MESH_COLUMNS[col]);
      const pos = riverSlicePoint(sample, frame, lateralCoord, 0);
      const vBase = (step * 4 + col) * 8;
      vertexValues[vBase] = pos[0];
      vertexValues[vBase + 1] = pos[1];
      vertexValues[vBase + 2] = pos[2];
      vertexValues[vBase + 3] = frame.up[0];
      vertexValues[vBase + 4] = frame.up[1];
      vertexValues[vBase + 5] = frame.up[2];
      vertexValues[vBase + 6] = 1 - t;
      vertexValues[vBase + 7] = lateralCoord + 0.5;
      const cBase = (step * 4 + col) * 4;
      vertexColors[cBase] = flowSpeed;
      vertexColors[cBase + 1] = flowAngle;
    }
  }

  let idxOffset = 0;
  for (let row = 0; row < 10; row++) {
    for (let col = 0; col < 3; col++) {
      const lower = row * 4 + col;
      const upper = (row + 1) * 4 + col;
      indices[idxOffset++] = upper;
      indices[idxOffset++] = lower;
      indices[idxOffset++] = upper + 1;
      indices[idxOffset++] = lower + 1;
      indices[idxOffset++] = upper + 1;
      indices[idxOffset++] = lower;
    }
  }
  const mesh = meshFromInterleaved(vertexValues, indices);
  return mesh.ok ? withVertexColors(mesh.value, vertexColors) : mesh;
}

/** Unified River ribbon & dilated WaterInfo surface mesh parameterized by `paddingM`. */
function riverRibbonMesh(
  points: readonly WaterSplinePoint[],
  paddingM = 0,
): Result<MeshAsset, AssetError> {
  const vertices = new Float32Array(points.length * 16);
  const indices = new Uint32Array(Math.max(0, points.length - 1) * 6);
  let distanceAlongRiverM = 0;

  for (let i = 0; i < points.length; i++) {
    const point = requireWaterValue(points[i]);
    if (i > 0) {
      const prev = requireWaterValue(points[i - 1]);
      distanceAlongRiverM += Math.hypot(
        point.positionM[0] - prev.positionM[0],
        point.positionM[2] - prev.positionM[2],
      );
    }
    const tangent = i === points.length - 1 ? point.arriveTangentM : point.leaveTangentM;
    const { direction, lateral, lateralXZ, up } = riverTangentFrame(tangent, point);
    const endCapSign = paddingM > 0 ? (i === 0 ? -1 : i === points.length - 1 ? 1 : 0) : 0;
    const extX = direction[0] * endCapSign * paddingM;
    const extZ = direction[2] * endCapSign * paddingM;
    const halfWidthM = point.widthM * 0.5;
    const deltaX = lateralXZ[0] * halfWidthM + lateral[0] * paddingM;
    const deltaY = lateral[1] * paddingM;
    const deltaZ = lateralXZ[1] * halfWidthM + lateral[2] * paddingM;

    const base = i * 16;
    vertices[base] = point.positionM[0] + extX - deltaX;
    vertices[base + 1] = point.positionM[1] - deltaY;
    vertices[base + 2] = point.positionM[2] + extZ - deltaZ;
    vertices[base + 3] = up[0];
    vertices[base + 4] = up[1];
    vertices[base + 5] = up[2];
    vertices[base + 6] = distanceAlongRiverM;
    vertices[base + 7] = 0;
    vertices[base + 8] = point.positionM[0] + extX + deltaX;
    vertices[base + 9] = point.positionM[1] + deltaY;
    vertices[base + 10] = point.positionM[2] + extZ + deltaZ;
    vertices[base + 11] = up[0];
    vertices[base + 12] = up[1];
    vertices[base + 13] = up[2];
    vertices[base + 14] = distanceAlongRiverM;
    vertices[base + 15] = 1;
  }

  for (let row = 0; row < points.length - 1; row++) {
    const left0 = row * 2;
    const base = row * 6;
    indices[base] = left0;
    indices[base + 1] = left0 + 1;
    indices[base + 2] = left0 + 3;
    indices[base + 3] = left0;
    indices[base + 4] = left0 + 3;
    indices[base + 5] = left0 + 2;
  }
  return meshFromInterleaved(vertices, indices);
}

function riverOutline(points: readonly WaterSplinePoint[]): Result<WaterBoundary, AssetError> {
  const leftBank: Vec2[] = [];
  const rightBank: Vec2[] = [];
  for (let i = 0; i < points.length; i++) {
    const point = requireWaterValue(points[i]);
    const tangent = i === points.length - 1 ? point.arriveTangentM : point.leaveTangentM;
    const { lateralXZ } = riverTangentFrame(tangent, point);
    const halfWidthM = point.widthM * 0.5;
    leftBank.push([
      point.positionM[0] - lateralXZ[0] * halfWidthM,
      point.positionM[2] - lateralXZ[1] * halfWidthM,
    ]);
    rightBank.push([
      point.positionM[0] + lateralXZ[0] * halfWidthM,
      point.positionM[2] + lateralXZ[1] * halfWidthM,
    ]);
  }

  const rawBoundary: WaterBoundary = { outer: [...leftBank, ...rightBank.reverse()], holes: [] };
  if (
    rawBoundary.outer.length >= 3 &&
    Math.abs(twiceSignedRingArea(rawBoundary.outer)) > 1e-10 &&
    !firstRingCrossing(rawBoundary.outer)
  ) {
    return ok(rawBoundary);
  }

  try {
    const unionRings = unionD(
      [rawBoundary.outer.map(([x, y]) => ({ x, y }))],
      [],
      FillRule.NonZero,
      6,
    ).map((ring) => ring.map(({ x, y }): Vec2 => [x, y]));
    const outers = unionRings.filter((ring) => twiceSignedRingArea(ring) > 0);
    if (outers.length !== 1) {
      return geometryFailure('one connected River WaterInfo/query footprint after ribbon union', {
        outerCount: outers.length,
      });
    }
    const boundary = orientBoundary({
      outer: requireWaterValue(outers[0]),
      holes: unionRings.filter((ring) => twiceSignedRingArea(ring) < 0),
    });
    const checked = triangulateBoundary(boundary);
    return checked.ok ? ok(boundary) : checked;
  } catch (detail) {
    return geometryFailure('Clipper2 union for overlapping River ribbon edges', String(detail));
  }
}

export function riverSplineCollisionConvexes(
  start: WaterSplinePoint,
  end: WaterSplinePoint,
): readonly Float32Array[] {
  return Object.freeze(
    RIVER_CONVEX_SLICE_RANGES.map(([x0, x1]) => {
      const slice0 = evaluateRiverSlice(start, end, x0);
      const slice1 = evaluateRiverSlice(start, end, x1);
      const vertices = new Float32Array(24);
      let cursor = 0;
      for (const [lateral, vertical] of RIVER_CONVEX_LOCAL_CORNERS) {
        const p0 = riverSlicePoint(slice0.sample, slice0.frame, lateral, vertical);
        const p1 = riverSlicePoint(slice1.sample, slice1.frame, lateral, vertical);
        vertices[cursor++] = p0[0];
        vertices[cursor++] = p0[1];
        vertices[cursor++] = p0[2];
        vertices[cursor++] = p1[0];
        vertices[cursor++] = p1[1];
        vertices[cursor++] = p1[2];
      }
      return vertices;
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
  if (pieces.length === 0) {
    return geometryFailure(
      'River collision enabled and source convex groups available',
      input.segments.length,
    );
  }
  return ok({
    entity: input.entity,
    sourceKey: input.sourceKey,
    revision: input.revision,
    bodyType: 'static',
    shapes: [
      {
        kind: 'convex-compound',
        id: 'water-river',
        revision: input.revision,
        pieces,
      } satisfies ConvexCompoundShapeInput,
    ],
  });
}

function makeRiverSegments(
  body: WaterBodyAsset,
  segmentSampleGroups: readonly (readonly WaterSplinePoint[])[],
): Result<readonly RiverSegmentGeometry[], AssetError> {
  const segments: RiverSegmentGeometry[] = [];
  const splinePoints = resolveWaterSplinePoints(body.spline);
  for (let i = 0; i < segmentSampleGroups.length; i++) {
    const start = requireWaterValue(splinePoints[i]);
    const end = requireWaterValue(splinePoints[(i + 1) % splinePoints.length]);
    const geometryEnd =
      body.spline.closed && i === splinePoints.length - 1
        ? closingWaterSplinePoint(splinePoints)
        : end;
    const visibleMesh = defaultRiverSplineMesh(start, geometryEnd);
    if (!visibleMesh.ok) return visibleMesh;
    segments.push(
      Object.freeze({
        controlPointIndex: i,
        start,
        end,
        samples: requireWaterValue(segmentSampleGroups[i]),
        forwardAxis: 'x',
        splineUpDir: [0, 1, 0] as const,
        smoothInterpRollScale: false,
        startRollRadians: 0,
        endRollRadians: 0,
        startScaleM: [start.widthM, start.depthM] as const,
        endScaleM: [end.widthM, end.depthM] as const,
        visibleMesh: visibleMesh.value,
        ...(body.collision.enabled
          ? { collisionConvexes: riverSplineCollisionConvexes(start, geometryEnd) }
          : {}),
      }),
    );
  }
  return ok(Object.freeze(segments));
}

function collisionHeightBounds(
  body: WaterBodyAsset,
): { minimumYM: number; maximumYM: number } | null {
  const halfHeightOffset = (body.collision.collisionHeightOffsetM ?? 0) / 2;
  if (body.type === 'lake' || body.type === 'ocean') {
    const isLake = body.type === 'lake';
    const rawHeight = isLake ? body.collision.channelDepthM : body.collision.collisionHalfHeightM;
    if (!(rawHeight !== undefined && rawHeight > 0)) return null;
    const baseHalfHeight = isLake ? rawHeight / 2 : rawHeight;
    const effectiveHalfHeight = baseHalfHeight + halfHeightOffset;
    if (!(effectiveHalfHeight > 0)) return null;
    const centerYM = flatBodySurfaceYM(body) - baseHalfHeight + halfHeightOffset;
    return {
      minimumYM: centerYM - effectiveHalfHeight,
      maximumYM: centerYM + effectiveHalfHeight,
    };
  }
  const topYM = body.baseHeightM + halfHeightOffset;
  let maxDepthM = 0;
  for (const point of resolveWaterSplinePoints(body.spline)) {
    if (point.depthM > maxDepthM) maxDepthM = point.depthM;
  }
  return { minimumYM: topYM - maxDepthM, maximumYM: topYM };
}

function customMeshCollisionDescriptor(
  body: WaterBodyAsset,
  mesh?: MeshAsset,
): WaterBodyCollisionDescriptor | null {
  if (
    body.collision.type !== 'custom-mesh' ||
    !(mesh?.indices instanceof Uint32Array) ||
    !(mesh.attributes.position instanceof Float32Array)
  ) {
    return null;
  }
  const vertices = mesh.attributes.position;
  const { indices } = mesh;
  const vertexCount = vertices.length / 3;
  if (
    vertices.length < 9 ||
    vertices.length % 3 !== 0 ||
    indices.length < 3 ||
    indices.length % 3 !== 0
  ) {
    return null;
  }
  for (let i = 0; i < indices.length; i++) {
    if ((indices[i] as number) >= vertexCount) return null;
  }

  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  let minZ = Infinity;
  let maxZ = -Infinity;
  for (let i = 0; i < vertices.length; i += 3) {
    const x = requireWaterValue(vertices[i]);
    const y = requireWaterValue(vertices[i + 1]);
    const z = requireWaterValue(vertices[i + 2]);
    minX = Math.min(minX, x);
    maxX = Math.max(maxX, x);
    minY = Math.min(minY, y);
    maxY = Math.max(maxY, y);
    minZ = Math.min(minZ, z);
    maxZ = Math.max(maxZ, z);
  }
  if (!(maxX > minX && maxZ > minZ)) return null;
  return Object.freeze({
    footprint: { outer: rectRingXZ(minX, minZ, maxX, maxZ), holes: [] },
    minimumYM: minY,
    maximumYM: maxY,
    customMesh: {
      meshGuid: requireWaterValue(body.collision.meshGuid),
      vertices: Array.from(vertices),
      indices: Array.from(indices),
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
    if (!oceanHalfExtentsM?.every((extent) => extent > 0 && Number.isFinite(extent))) return null;
    return {
      outer: rectRingXZ(
        -oceanHalfExtentsM[0],
        -oceanHalfExtentsM[1],
        oceanHalfExtentsM[0],
        oceanHalfExtentsM[1],
      ),
      holes: [],
    };
  }
  if (body.type === 'custom') {
    return body.collision.type === 'polygon' && body.collision.points
      ? { outer: body.collision.points, holes: [] }
      : null;
  }
  const bounds = waterSplineBounds(body.spline);
  return {
    outer: rectRingXZ(bounds.minM[0], bounds.minM[2], bounds.maxM[0], bounds.maxM[2]),
    holes: [],
  };
}

function buildRiverConvexDescriptor(
  body: WaterBodyAsset,
  footprint: WaterBoundary,
  riverSegments?: readonly RiverSegmentGeometry[],
): WaterBodyCollisionDescriptor | null {
  let rawHullGroups: readonly (readonly Float32Array[])[];
  if (riverSegments && riverSegments.length > 0) {
    rawHullGroups = riverSegments.map(
      (seg) => seg.collisionConvexes ?? riverSplineCollisionConvexes(seg.start, seg.end),
    );
  } else {
    const points = resolveWaterSplinePoints(body.spline);
    rawHullGroups = points
      .slice(0, -1)
      .map((start, index) =>
        riverSplineCollisionConvexes(start, requireWaterValue(points[index + 1])),
      );
  }
  if (rawHullGroups.length === 0) return null;

  let minimumYM = Infinity;
  let maximumYM = -Infinity;
  const riverSegmentConvexes = rawHullGroups.map((hulls) =>
    hulls.map((hull) => {
      const corners: Vec3[] = [];
      for (let i = 0; i < hull.length; i += 3) {
        const y = requireWaterValue(hull[i + 1]);
        if (y < minimumYM) minimumYM = y;
        if (y > maximumYM) maximumYM = y;
        corners.push([requireWaterValue(hull[i]), y, requireWaterValue(hull[i + 2])]);
      }
      return corners;
    }),
  );
  return Object.freeze({
    footprint,
    minimumYM,
    maximumYM,
    riverSegmentConvexes,
    riverSegmentConvexTopCapVertexIndices: Object.freeze(
      riverSegmentConvexes.map((hulls) =>
        Object.freeze(hulls.map(() => RIVER_CONVEX_TOP_CAP_INDICES)),
      ),
    ),
  });
}

function buildCollisionDescriptor(
  body: WaterBodyAsset,
  oceanHalfExtentsM: Vec2 | undefined,
  customCollisionMesh: MeshAsset | undefined,
  bodyWorldMatrixM: readonly number[] | undefined,
  riverFootprint?: WaterBoundary,
  riverSegments?: readonly RiverSegmentGeometry[],
): WaterBodyCollisionDescriptor | null {
  if (!body.collision.enabled) return null;
  if (body.geometrySnapshot) return body.geometrySnapshot.collisionDescriptor;
  const heights = collisionHeightBounds(body);
  if (!heights) return null;
  if (body.type === 'custom' && body.collision.type === 'custom-mesh') {
    return customMeshCollisionDescriptor(body, customCollisionMesh);
  }
  const footprint =
    riverFootprint ?? resolveCollisionFootprint(body, oceanHalfExtentsM, bodyWorldMatrixM);
  if (!footprint) return null;
  return body.type === 'river'
    ? buildRiverConvexDescriptor(body, footprint, riverSegments)
    : Object.freeze({ footprint, ...heights });
}

export function waterBodyCollisionDescriptor(
  body: WaterBodyAsset,
  oceanHalfExtentsM: Vec2 | undefined = body.collision.collisionHalfExtentsM,
  customCollisionMesh?: MeshAsset,
  bodyWorldMatrixM?: readonly number[],
): WaterBodyCollisionDescriptor | null {
  return buildCollisionDescriptor(body, oceanHalfExtentsM, customCollisionMesh, bodyWorldMatrixM);
}

function validateCollisionDimensions(
  body: WaterBodyAsset,
  maxSplineDepthM: number,
): Result<void, AssetError> {
  if (!body.collision.enabled) return ok(undefined);
  if (body.type === 'lake' && !(Number(body.collision.channelDepthM) > 0)) {
    return geometryFailure(
      'positive Lake collision channelDepthM in meters',
      body.collision.channelDepthM,
    );
  }
  if (body.type === 'ocean' && !(Number(body.collision.collisionHalfHeightM) > 0)) {
    return geometryFailure(
      'positive Ocean collisionHalfHeightM in meters',
      body.collision.collisionHalfHeightM,
    );
  }
  if (body.type === 'ocean' && !body.collision.collisionHalfExtentsM?.every((v) => v > 0)) {
    return geometryFailure(
      'positive Ocean collision XZ world half extents in meters',
      body.collision.collisionHalfExtentsM,
    );
  }
  if (
    (body.type === 'river' || body.type === 'custom') &&
    body.collision.type !== 'custom-mesh' &&
    maxSplineDepthM <= 0
  ) {
    return geometryFailure(
      'positive point depth in meters for River or Custom collision',
      maxSplineDepthM,
    );
  }
  return ok(undefined);
}

function buildCollisionMesh(
  body: WaterBodyAsset,
  collisionBoundary: WaterBoundary | null,
  descriptor: WaterBodyCollisionDescriptor | null,
  maxSplineDepthM: number,
  customMesh?: MeshAsset,
): Result<MeshAsset | undefined, AssetError> {
  if (!body.collision.enabled) return ok(undefined);
  if (body.type === 'custom' && body.collision.type === 'river-prism') {
    return geometryFailure(
      'Custom collision type none, polygon or custom-mesh',
      body.collision.type,
    );
  }
  if (body.collision.type === 'custom-mesh') {
    if (!customMesh) {
      return geometryFailure('resolved Custom collision MeshAsset', body.collision.meshGuid);
    }
    const collision = buildMeshCollision(customMesh);
    return collision.ok ? ok({ ...customMesh, collision: collision.value }) : collision;
  }
  if (body.type === 'river' || !collisionBoundary) return ok(undefined);

  const triangulated = triangulateBoundary(collisionBoundary);
  if (!triangulated.ok) return triangulated;
  const topYM = descriptor ? descriptor.maximumYM : body.baseHeightM;
  const prismDepthM = descriptor ? descriptor.maximumYM - descriptor.minimumYM : maxSplineDepthM;
  const prism = buildPrismCollisionMesh(
    collisionBoundary,
    triangulated.value.triangles,
    topYM,
    prismDepthM,
  );
  if (!prism.ok) return prism;
  const collision = buildMeshCollision(prism.value);
  return collision.ok ? ok({ ...prism.value, collision: collision.value }) : collision;
}

interface TypedSurfaceOutput {
  boundary: WaterBoundary;
  flowByVertex: Float32Array;
  riverFootprint?: WaterBoundary;
  visibleMesh?: MeshAsset;
  waterInfoMesh?: MeshAsset;
}

function buildRiverTypedSurface(
  body: WaterBodyAsset,
  samples: readonly WaterSplinePoint[],
): Result<TypedSurfaceOutput, AssetError> {
  const outline = riverOutline(samples);
  if (!outline.ok) return outline;
  const ribbon = riverRibbonMesh(samples, 0);
  if (!ribbon.ok) return ribbon;

  const vertexCount = ribbon.value.vertices.length / 12;
  const flowByVertex = new Float32Array(vertexCount * 2);
  const colors = new Float32Array(vertexCount * 4);
  for (let vertex = 0; vertex < vertexCount; vertex++) {
    const sampleIndex = vertex >>> 1;
    const point = requireWaterValue(samples[sampleIndex]);
    const tangent =
      !body.spline.closed && sampleIndex === samples.length - 1
        ? point.arriveTangentM
        : point.leaveTangentM;
    const [flowSpeed, flowAngle] = riverVertexFlow(point.velocityMPerSec, tangent);
    flowByVertex[vertex * 2] = flowSpeed;
    flowByVertex[vertex * 2 + 1] = flowAngle;
    colors[vertex * 4] = flowSpeed;
    colors[vertex * 4 + 1] = flowAngle;
  }
  const colored = withVertexColors(ribbon.value, colors);
  if (!colored.ok) return colored;
  return ok({
    boundary: orientBoundary(outline.value),
    flowByVertex,
    riverFootprint: outline.value,
    visibleMesh: colored.value,
    ...(body.flags.affectsWaterInfo ? { waterInfoMesh: colored.value } : {}),
  });
}

function buildCustomSurface(
  body: WaterBodyAsset,
  customOverride: MeshAsset | undefined,
): Result<TypedSurfaceOutput, AssetError> {
  const boundary = orientBoundary({ outer: body.queryFootprint, holes: [] });
  const flowByVertex = new Float32Array(0);
  if (body.customMeshOverrideGuid && !customOverride) {
    return geometryFailure('resolved Custom override MeshAsset', body.customMeshOverrideGuid);
  }
  if (!customOverride) return ok({ boundary, flowByVertex });

  const prepared = prepareMeshData(customOverride, 'custom override');
  if (!prepared.ok) return geometryFailure('valid Custom override MeshAsset', prepared.error);
  if (!body.flags.affectsWaterInfo) {
    return ok({ boundary, flowByVertex, visibleMesh: customOverride });
  }

  const positions = customOverride.attributes.position;
  if (!(positions instanceof Float32Array)) {
    return geometryFailure(
      'Float32Array positions for Custom water flow colour projection',
      positions,
    );
  }
  const colored = withVertexColors(customOverride, new Float32Array((positions.length / 3) * 4));
  return colored.ok
    ? ok({
        boundary,
        flowByVertex,
        visibleMesh: customOverride,
        waterInfoMesh: colored.value,
      })
    : colored;
}

function buildTypedSurface(
  body: WaterBodyAsset,
  samples: readonly WaterSplinePoint[],
  options: WaterBodyGeometryOptions,
): Result<TypedSurfaceOutput, AssetError> {
  if (body.type === 'river') return buildRiverTypedSurface(body, samples);
  if (body.type === 'custom') return buildCustomSurface(body, options.customOverride);

  const flowByVertex = new Float32Array(0);
  const attachMesh = (boundary: WaterBoundary, mesh: MeshAsset): TypedSurfaceOutput => ({
    boundary,
    flowByVertex,
    visibleMesh: mesh,
    ...(body.flags.affectsWaterInfo ? { waterInfoMesh: mesh } : {}),
  });

  if (body.type === 'lake') {
    const boundary = orientBoundary({
      outer: samples.map((point): Vec2 => [point.positionM[0], point.positionM[2]]),
      holes: options.exclusionRingsM ?? [],
    });
    const triangulated = triangulateBoundary(boundary);
    if (!triangulated.ok) return triangulated;
    const surface = buildFlatSurfaceMesh(
      triangulated.value.points,
      triangulated.value.triangles,
      body.baseHeightM,
    );
    return surface.ok ? ok(attachMesh(boundary, surface.value)) : surface;
  }

  const oceanExtentM = options.oceanExtentM ?? body.oceanExtentM;
  if (!oceanExtentM?.every((extent) => extent > 0 && Number.isFinite(extent))) {
    return geometryFailure('positive Ocean body extent in meters', oceanExtentM);
  }
  const [centerX, centerZ] = options.oceanCenterM ?? body.oceanCenterM ?? [0, 0];
  const boundary = orientBoundary({
    outer: rectRingXZ(
      centerX - oceanExtentM[0] / 2,
      centerZ - oceanExtentM[1] / 2,
      centerX + oceanExtentM[0] / 2,
      centerZ + oceanExtentM[1] / 2,
    ),
    holes:
      samples.length >= 3
        ? [samples.map((point): Vec2 => [point.positionM[0], point.positionM[2]])]
        : [],
  });
  const surface = buildOceanSurfaceMesh(boundary, flatBodySurfaceYM(body));
  return surface.ok ? ok(attachMesh(boundary, surface.value)) : surface;
}

function buildDilatedSurface(
  body: WaterBodyAsset,
  boundary: WaterBoundary,
  samples: readonly WaterSplinePoint[],
): Result<MeshAsset | undefined, AssetError> {
  const dilationM = body.shapeDilationM ?? WATER_BODY_DEFAULT_SHAPE_DILATION_M;
  if (body.type === 'custom' || !body.flags.affectsWaterInfo || !(dilationM > 0)) {
    return ok(undefined);
  }
  if (body.type === 'river') return riverRibbonMesh(samples, dilationM);
  const dilated = dilateBoundary(boundary, dilationM / 2);
  return dilated.ok
    ? buildFlatSurfaceMesh(dilated.value.points, dilated.value.triangles, flatBodySurfaceYM(body))
    : dilated;
}

function resolveBodyCollision(
  body: WaterBodyAsset,
  samples: readonly WaterSplinePoint[],
  options: WaterBodyGeometryOptions,
  samplingMatrix: readonly number[] | undefined,
  riverFootprint: WaterBoundary | undefined,
  riverSegments: readonly RiverSegmentGeometry[],
) {
  let maxSplineDepthM = 0;
  for (const sample of samples) {
    if (sample.depthM > maxSplineDepthM) maxSplineDepthM = sample.depthM;
  }
  const dimensionsOk = validateCollisionDimensions(body, maxSplineDepthM);
  if (!dimensionsOk.ok) return dimensionsOk;

  const collisionDescriptor = buildCollisionDescriptor(
    body,
    body.collision.collisionHalfExtentsM,
    options.customCollisionMesh,
    samplingMatrix,
    riverFootprint,
    riverSegments,
  );
  const collisionBoundary = collisionDescriptor
    ? orientBoundary(
        body.type === 'ocean'
          ? { outer: collisionDescriptor.footprint.outer, holes: options.exclusionRingsM ?? [] }
          : collisionDescriptor.footprint,
      )
    : null;
  const collisionMesh = buildCollisionMesh(
    body,
    collisionBoundary,
    collisionDescriptor,
    maxSplineDepthM,
    options.customCollisionMesh,
  );
  return collisionMesh.ok
    ? ok({ collisionBoundary, collisionDescriptor, collisionMesh: collisionMesh.value })
    : collisionMesh;
}

export function buildWaterBodyGeometry(
  body: WaterBodyAsset,
  options: WaterBodyGeometryOptions = {},
): Result<WaterBodyGeometry, AssetError> {
  const isRiver = body.type === 'river';
  const samplingMatrix = options.bodyWorldMatrixM ?? body.geometryAuthoringWorldMatrixM;
  const segmentGroups = sampleSplineSegments(
    body,
    body.geometryCook?.splineToleranceM ?? (isRiver ? 0.05 : 0.1),
    samplingMatrix,
  );
  const samples = flattenSplineSegments(segmentGroups, body.spline.closed);
  const riverSegments = isRiver
    ? makeRiverSegments(body, segmentGroups)
    : ok([] as readonly RiverSegmentGeometry[]);
  if (!riverSegments.ok) return riverSegments;

  const typedSurface = buildTypedSurface(body, samples, options);
  if (!typedSurface.ok) return typedSurface;
  const surface = typedSurface.value;

  const dilatedSurface = buildDilatedSurface(body, surface.boundary, samples);
  if (!dilatedSurface.ok) return dilatedSurface;

  const collision = resolveBodyCollision(
    body,
    samples,
    options,
    samplingMatrix,
    surface.riverFootprint,
    riverSegments.value,
  );
  if (!collision.ok) return collision;

  const showSegments = isRiver && body.renderOptions?.visible !== false;
  return ok(
    Object.freeze({
      ...(!isRiver && surface.visibleMesh ? { visibleMesh: surface.visibleMesh } : {}),
      ...(showSegments
        ? { visibleSegments: Object.freeze(riverSegments.value.map((seg) => seg.visibleMesh)) }
        : {}),
      ...(surface.waterInfoMesh ? { waterInfoMesh: surface.waterInfoMesh } : {}),
      ...(dilatedSurface.value ? { dilatedWaterInfoMesh: dilatedSurface.value } : {}),
      ...(collision.value.collisionMesh ? { collisionMesh: collision.value.collisionMesh } : {}),
      riverSegments: riverSegments.value,
      queryFootprint: body.geometrySnapshot
        ? body.geometrySnapshot.queryFootprint
        : surface.boundary,
      collisionFootprint:
        body.collision.enabled && !isRiver ? collision.value.collisionBoundary : null,
      collisionDescriptor: collision.value.collisionDescriptor,
      flowByVertex: surface.flowByVertex,
      maxWaveHeightM: body.maxWaveHeightM,
    }),
  );
}
