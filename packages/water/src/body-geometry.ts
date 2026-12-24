// ForgeaX TypeScript implementation of WaterBody geometry generation:
//   - WaterBody (river) (WaterBodyRiverComponent.cpp:93-343, 479-581)
//   - WaterBody (lake) (WaterBodyLakeComponent.cpp:50-176, 262-275)
//   - WaterBody (ocean) (WaterBodyOceanComponent.cpp:66-79, 144-452, 512-521)
//   - WaterBody (custom) (WaterBodyCustomComponent.h:21-25, .cpp:31-140)
//   - WaterUtils::PackFlowData (WaterUtils.cpp:14-18, 171-183)
//   - ULakeCollisionComponent::UpdateBodySetup (LakeCollisionComponent.cpp:358-443)
//   - polygon offset (PolygonOffsetUtils.cpp:90-180)
//
// Coordinate & Unit System:
//   - ForgeaX right-handed Y-up (+X right, +Y up, -Z forward), SI meters (m) and m/s.

import {
  meshAttributeWindow,
  meshFromInterleaved,
  withVertexColors,
} from '@forgeax/engine-geometry';
import {
  err,
  type MeshAsset,
  ok,
  type Result,
  WATER_BODY_DEFAULT_SHAPE_DILATION_M,
  type WaterBodyAsset,
  type WaterBodyCollisionDescriptor,
  type WaterBodySource,
} from '@forgeax/engine-types';
import cdt2d from 'cdt2d';
import {
  Clipper,
  ClipperOffset,
  ClipType,
  EndType,
  FillRule,
  JoinType,
  makePath,
  type Path64,
  type Paths64,
  type PolyPath64,
  PolyTree64,
} from 'clipper2-ts';
import {
  type CompiledWaterSpline,
  compileWaterSpline,
  UE_KINDA_SMALL_NUMBER,
  UE_SMALL_NUMBER,
  vec3SafeNormal,
  WATER_PLANAR_SPLINE_POLYLINE_MAX_ERROR_M,
  WATER_RIVER_SPLINE_POLYLINE_MAX_ERROR_M,
  WATER_SPLINE_RESAMPLE_MAX_DISTANCE_M,
  type WaterSplineInput,
  waterQuaternionForward,
  waterQuaternionRight,
} from './body-spline.js';
import {
  requireWaterValue,
  type Vec2,
  type Vec3,
  type WaterBodyType,
  type WaterError,
} from './contracts.js';
import { freezeVec2, freezeVec3, projectWorldBox8Corners } from './internal-math.js';
import { firstRingCrossing } from './polygon.js';

/** r.Water.MaxFlowVelocity = 1024.0f cm/s -> 10.24 m/s (WaterUtils.cpp:14-18). */
export const WATER_MAX_FLOW_VELOCITY_MPS = 10.24;

/** WaterBody (ocean)::OceanExtents = (51200, 51200) cm -> [512, 512] m (WaterBodyOceanComponent.cpp:42). */
export const WATER_OCEAN_DEFAULT_EXTENT_M: Vec2 = Object.freeze([512.0, 512.0]);

/**
 * WaterBody (ocean)::CollisionExtents = (50000, 50000, 10000) cm -> [500, 100, 500] m
 * in ForgeaX Y-up (X=500 m, Y=100 m vertical half-extent, Z=500 m) (WaterBodyOceanComponent.cpp:41).
 */
export const WATER_OCEAN_DEFAULT_COLLISION_HALF_EXTENTS_M: Vec3 = Object.freeze([
  500.0, 100.0, 500.0,
]);

/** IslandBounds.Expand(1.0 cm) -> 0.01 m (WaterBodyOceanComponent.cpp:231). */
export const WATER_OCEAN_ISLAND_BOUNDS_EXPAND_M = 0.01;

/** PolygonsOffset MiterLimit = 2.0 (WaterBodyLakeComponent.cpp:115, WaterBodyOceanComponent.cpp:405). */
export const WATER_POLYGON_OFFSET_MITER_LIMIT = 2.0;

/** Default longitudinal slice subdivisions per USplineMeshComponent river segment. */
const DEFAULT_RIVER_SEGMENT_SLICES = 16;
const TWO_PI = Math.PI * 2.0;
const CLIPPER_INT_RANGE = 1e9;

export interface WaterBodyBounds3D {
  readonly minM: Vec3;
  readonly maxM: Vec3;
}

export interface GeneralPolygon2D {
  readonly outer: readonly Vec2[];
  readonly holes: readonly (readonly Vec2[])[];
}

export interface WaterRiverSegmentGeometry {
  readonly segmentIndex: number;
  readonly startPointIndex: number;
  readonly endPointIndex: number;
  readonly startKey: number;
  readonly endKey: number;
  readonly visibleMesh: MeshAsset;
  readonly boundsM: WaterBodyBounds3D;
}

export type WaterBodyCollisionGeometry = Omit<WaterBodyCollisionDescriptor, 'version' | 'digest'>;

export interface WaterBodyGeometryOptions {
  readonly maxWaveHeightM?: number;
  readonly oceanCenterM?: Vec2;
  readonly relativeYawRadians?: number;
  readonly customOverride?: MeshAsset;
  readonly customCollisionMesh?: MeshAsset;
  readonly splineToleranceM?: number;
  readonly collisionToleranceM?: number;
  readonly riverSegmentSlices?: number;
  readonly maxFlowVelocityMps?: number;
}

export interface WaterBodyGeometry {
  readonly bodyType: WaterBodyType;
  readonly affectsWaterInfo: boolean;
  readonly affectsWaterMesh: boolean;
  readonly visibleMesh?: MeshAsset;
  readonly riverSegments: readonly WaterRiverSegmentGeometry[];
  readonly waterInfoMesh?: MeshAsset;
  readonly dilatedWaterInfoMesh?: MeshAsset;
  readonly collisionMesh?: MeshAsset;
  readonly localBoundsM: WaterBodyBounds3D;
  readonly queryFootprint: GeneralPolygon2D;
  readonly dilatedPolygons: readonly GeneralPolygon2D[];
  readonly collisionDescriptor: WaterBodyCollisionGeometry | null;
}

interface DynamicMeshAccumulator {
  readonly positions: number[];
  readonly normals: number[];
  readonly uvs: number[];
  readonly colors: number[];
  readonly indices: number[];
}

function createAccumulator(): DynamicMeshAccumulator {
  return { positions: [], normals: [], uvs: [], colors: [], indices: [] };
}

function geometryFailure(expected: string, detail?: unknown): Result<never, WaterError> {
  return err({
    code: 'invalid-source',
    expected,
    hint: 'Ensure WaterBody spline and extent parameters match runtime constraints',
    ...(detail !== undefined ? { detail } : {}),
  });
}

function freezeBounds(minM: Vec3, maxM: Vec3): WaterBodyBounds3D {
  return Object.freeze({ minM, maxM });
}

/**
 * WaterBody (ocean)::SetHeightOffset clamps via FMath::Max(0.0f, InHeightOffset)
 * (WaterBodyOceanComponent.cpp:66-69).
 */
export function clampOceanHeightOffsetM(heightOffsetM: number | undefined): number {
  const value = Number(heightOffsetM ?? 0.0);
  return Number.isFinite(value) ? Math.max(0.0, value) : 0.0;
}

/**
 * WaterUtils::PackFlowData (WaterUtils.cpp:171-183):
 *   Result.X = Clamp(VelocityMagnitude / MaxVelocity, 0, 1)
 *   Result.Y = Clamp(DirectionAngle / TWO_PI, 0, 1)
 */
export function packWaterFlowData(
  velocityMagnitudeMps: number,
  directionAngleRadians: number,
  maxVelocityMps = WATER_MAX_FLOW_VELOCITY_MPS,
): readonly [number, number, number, number] {
  const safeMax = maxVelocityMps > 0.0 ? maxVelocityMps : WATER_MAX_FLOW_VELOCITY_MPS;
  const clampedMag = Math.min(1.0, Math.max(0.0, velocityMagnitudeMps / safeMax));
  const clampedDir = Math.min(1.0, Math.max(0.0, directionAngleRadians / TWO_PI));
  return Object.freeze([clampedMag, clampedDir, 0.0, 0.0]);
}

/**
 * Flow direction & speed packing from AddVerticesForRiverSplineStep (WaterBodyRiverComponent.cpp:112-140).
 * In ForgeaX RH Y-up horizontal (X, Z) plane, heading angle is atan2(tangent.z, tangent.x)
 * so (cos(angle), 0, sin(angle)) reconstructs the horizontal flow direction vector.
 */
export function computeRiverFlowColor(
  tangent: Vec3,
  velocityScalarMps: number,
  relativeYawRadians = 0.0,
  maxVelocityMps = WATER_MAX_FLOW_VELOCITY_MPS,
): readonly [number, number, number, number] {
  let velocity = Number.isFinite(velocityScalarMps) ? velocityScalarMps : 0.0;
  let flowDirection = Math.atan2(tangent[2], tangent[0]) + relativeYawRadians;
  flowDirection = ((flowDirection % TWO_PI) + TWO_PI) % TWO_PI;
  if (velocity < 0.0) {
    velocity = -velocity;
    flowDirection = (Math.PI + flowDirection) % TWO_PI;
  }
  return packWaterFlowData(velocity, flowDirection, maxVelocityMps);
}

/** Centered shoelace signed area in 2D (X, Z): > 0 when x_i*z_{i+1} - x_{i+1}*z_i > 0. */
function centeredSignedArea2D(ring: readonly Vec2[]): number {
  if (ring.length < 3) return 0.0;
  const origin = requireWaterValue(ring[0]);
  const ox = origin[0];
  const oz = origin[1];
  let twiceArea = 0.0;
  for (let i = 0; i < ring.length; i++) {
    const cur = requireWaterValue(ring[i]);
    const next = requireWaterValue(ring[(i + 1) % ring.length]);
    const cx = cur[0] - ox;
    const cz = cur[1] - oz;
    const nx = next[0] - ox;
    const nz = next[1] - oz;
    twiceArea += cx * nz - nx * cz;
  }
  return 0.5 * twiceArea;
}

function stripDuplicateRingVertices(points: readonly Vec2[], eps = 1e-7): readonly Vec2[] {
  const cleaned: Vec2[] = [];
  for (const pt of points) {
    const prev = cleaned[cleaned.length - 1];
    if (!prev || Math.hypot(pt[0] - prev[0], pt[1] - prev[1]) > eps) {
      cleaned.push(freezeVec2(pt[0], pt[1]));
    }
  }
  if (cleaned.length >= 2) {
    const first = requireWaterValue(cleaned[0]);
    const last = requireWaterValue(cleaned[cleaned.length - 1]);
    if (Math.hypot(first[0] - last[0], first[1] - last[1]) <= eps) {
      cleaned.pop();
    }
  }
  return Object.freeze(cleaned);
}

function ensurePositiveRing2D(ring: readonly Vec2[]): readonly Vec2[] {
  return centeredSignedArea2D(ring) >= 0.0 ? ring : Object.freeze([...ring].reverse());
}

function ensureNegativeHoleRing2D(ring: readonly Vec2[]): readonly Vec2[] {
  return centeredSignedArea2D(ring) <= 0.0 ? ring : Object.freeze([...ring].reverse());
}

function appendVertex(
  acc: DynamicMeshAccumulator,
  position: Vec3,
  normal: Vec3,
  uv: Vec2,
  color?: readonly [number, number, number, number],
): number {
  const index = acc.positions.length / 3;
  acc.positions.push(position[0], position[1], position[2]);
  acc.normals.push(normal[0], normal[1], normal[2]);
  acc.uvs.push(uv[0], uv[1]);
  if (color) {
    acc.colors.push(color[0], color[1], color[2], color[3]);
  }
  return index;
}

function buildMeshFromAccumulator(
  acc: DynamicMeshAccumulator,
  includeVertexColors: boolean,
): Result<MeshAsset, WaterError> {
  const vertexCount = acc.positions.length / 3;
  if (vertexCount === 0 || acc.indices.length === 0 || acc.indices.length % 3 !== 0) {
    return geometryFailure('non-empty triangle mesh topology', {
      vertexCount,
      indexCount: acc.indices.length,
    });
  }
  const interleaved8 = new Float32Array(vertexCount * 8);
  for (let i = 0; i < vertexCount; i++) {
    const dst = i * 8;
    const pBase = i * 3;
    const uvBase = i * 2;
    interleaved8[dst] = requireWaterValue(acc.positions[pBase]);
    interleaved8[dst + 1] = requireWaterValue(acc.positions[pBase + 1]);
    interleaved8[dst + 2] = requireWaterValue(acc.positions[pBase + 2]);
    interleaved8[dst + 3] = requireWaterValue(acc.normals[pBase]);
    interleaved8[dst + 4] = requireWaterValue(acc.normals[pBase + 1]);
    interleaved8[dst + 5] = requireWaterValue(acc.normals[pBase + 2]);
    interleaved8[dst + 6] = requireWaterValue(acc.uvs[uvBase]);
    interleaved8[dst + 7] = requireWaterValue(acc.uvs[uvBase + 1]);
  }
  const indexArray =
    vertexCount <= 0xffff ? Uint16Array.from(acc.indices) : Uint32Array.from(acc.indices);
  const baseMesh = meshFromInterleaved(interleaved8, indexArray);
  if (!baseMesh.ok) {
    return geometryFailure(baseMesh.error.expected, baseMesh.error.detail);
  }
  if (!includeVertexColors) {
    return ok(baseMesh.value);
  }
  const coloredMesh = withVertexColors(baseMesh.value, new Float32Array(acc.colors));
  if (!coloredMesh.ok) {
    return geometryFailure(coloredMesh.error.expected, coloredMesh.error.detail);
  }
  return ok(coloredMesh.value);
}

function computePositionsBounds(
  positions: ArrayLike<number>,
  stride = 3,
  offset = 0,
): WaterBodyBounds3D {
  if (positions.length < offset + 3) {
    return freezeBounds(freezeVec3(0, 0, 0), freezeVec3(0, 0, 0));
  }
  let minX = Infinity;
  let minY = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let maxZ = -Infinity;
  for (let base = offset; base + 2 < positions.length; base += stride) {
    const x = requireWaterValue(positions[base]);
    const y = requireWaterValue(positions[base + 1]);
    const z = requireWaterValue(positions[base + 2]);
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (z < minZ) minZ = z;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
    if (z > maxZ) maxZ = z;
  }
  return freezeBounds(freezeVec3(minX, minY, minZ), freezeVec3(maxX, maxY, maxZ));
}

function computePolygonsBounds2D(
  polygons: readonly GeneralPolygon2D[],
): Readonly<{ minX: number; minZ: number; maxX: number; maxZ: number }> {
  let minX = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxZ = -Infinity;
  for (const poly of polygons) {
    for (const pt of poly.outer) {
      if (pt[0] < minX) minX = pt[0];
      if (pt[1] < minZ) minZ = pt[1];
      if (pt[0] > maxX) maxX = pt[0];
      if (pt[1] > maxZ) maxZ = pt[1];
    }
    for (const hole of poly.holes) {
      for (const pt of hole) {
        if (pt[0] < minX) minX = pt[0];
        if (pt[1] < minZ) minZ = pt[1];
        if (pt[0] > maxX) maxX = pt[0];
        if (pt[1] > maxZ) maxZ = pt[1];
      }
    }
  }
  return { minX, minZ, maxX, maxZ };
}

function ringToClipperPath64(
  ring: readonly Vec2[],
  minX: number,
  minZ: number,
  invRange: number,
): Path64 {
  const coords: number[] = [];
  for (const pt of ring) {
    coords.push(
      Math.round((pt[0] - minX) * invRange * CLIPPER_INT_RANGE),
      Math.round((pt[1] - minZ) * invRange * CLIPPER_INT_RANGE),
    );
  }
  return makePath(coords);
}

function clipperPath64ToRing(
  path: Path64,
  minX: number,
  minZ: number,
  inputRange: number,
): readonly Vec2[] {
  const invInt = inputRange / CLIPPER_INT_RANGE;
  const raw: Vec2[] = [];
  for (const pt of path) {
    raw.push(freezeVec2(minX + pt.x * invInt, minZ + pt.y * invInt));
  }
  return stripDuplicateRingVertices(raw);
}

function collectPolyTreeGeneralPolygons(
  node: PolyPath64,
  outPolygons: GeneralPolygon2D[],
  minX: number,
  minZ: number,
  inputRange: number,
): void {
  for (let i = 0; i < node.count; i++) {
    const outerNode = node.child(i);
    const outerPoly = outerNode.poly;
    if (!outerPoly || outerPoly.length < 3) {
      continue;
    }
    const outerRing = ensurePositiveRing2D(clipperPath64ToRing(outerPoly, minX, minZ, inputRange));
    if (outerRing.length < 3 || centeredSignedArea2D(outerRing) <= 0.0) {
      continue;
    }
    const holes: (readonly Vec2[])[] = [];
    for (let h = 0; h < outerNode.count; h++) {
      const holeNode = outerNode.child(h);
      if (holeNode.poly && holeNode.poly.length >= 3) {
        const holeRing = ensureNegativeHoleRing2D(
          clipperPath64ToRing(holeNode.poly, minX, minZ, inputRange),
        );
        if (holeRing.length >= 3) {
          holes.push(holeRing);
        }
      }
      // Nested outer islands inside holes become independent positive-area GeneralPolygon2D entries.
      collectPolyTreeGeneralPolygons(holeNode, outPolygons, minX, minZ, inputRange);
    }
    outPolygons.push(Object.freeze({ outer: outerRing, holes: Object.freeze(holes) }));
  }
}

/**
 * Implementation of polygon offset (PolygonOffsetUtils.cpp:90-180):
 *   - Normalizes coordinates against padded bounds to preserve sub-millimeter precision far from origin;
 *   - Runs Clipper2 ClipperOffset with JoinType.Square, EndType.Polygon, and MiterLimit = 2.0;
 *   - Extracts full PolyTree64 hierarchy so multi-component dilated polygons and interior holes are preserved.
 */
export function offsetGeneralPolygons2D(
  offsetM: number,
  polygons: readonly GeneralPolygon2D[],
  miterLimit = WATER_POLYGON_OFFSET_MITER_LIMIT,
): readonly GeneralPolygon2D[] {
  if (polygons.length === 0) return Object.freeze([]);
  const bounds = computePolygonsBounds2D(polygons);
  if (!Number.isFinite(bounds.minX) || !Number.isFinite(bounds.minZ)) {
    return Object.freeze([]);
  }

  const expand = Math.max(0.0, offsetM) + Math.max(2.0, miterLimit);
  const padMinX = bounds.minX - expand;
  const padMinZ = bounds.minZ - expand;
  const spanX = bounds.maxX + expand - padMinX;
  const spanZ = bounds.maxZ + expand - padMinZ;
  const inputRange = Math.max(UE_SMALL_NUMBER, Math.max(spanX, spanZ));
  const invRange = 1.0 / inputRange;

  const paths: Paths64 = [];
  for (const poly of polygons) {
    const posOuter = ensurePositiveRing2D(stripDuplicateRingVertices(poly.outer));
    if (posOuter.length < 3) continue;
    paths.push(ringToClipperPath64(posOuter, padMinX, padMinZ, invRange));
    for (const hole of poly.holes) {
      const negHole = ensureNegativeHoleRing2D(stripDuplicateRingVertices(hole));
      if (negHole.length >= 3) {
        paths.push(ringToClipperPath64(negHole, padMinX, padMinZ, invRange));
      }
    }
  }
  if (paths.length === 0) return Object.freeze([]);

  const clipperOffset = new ClipperOffset(Math.max(2.0, miterLimit));
  clipperOffset.addPaths(paths, JoinType.Square, EndType.Polygon);
  const scaledOffset = Math.floor((offsetM / inputRange) * CLIPPER_INT_RANGE);
  const tree = new PolyTree64();
  clipperOffset.execute(scaledOffset, tree);

  const result: GeneralPolygon2D[] = [];
  collectPolyTreeGeneralPolygons(
    tree as unknown as PolyPath64,
    result,
    padMinX,
    padMinZ,
    inputRange,
  );
  return Object.freeze(result);
}

/**
 * Boolean difference SubjectOuter - Hole in 2D using Clipper2 PolyTree64 (used by Ocean dilation
 * when an Island spline touches or extends outside OceanBounds).
 */
function clipGeneralPolygonDifference2D(
  outerRing: readonly Vec2[],
  holeRings: readonly (readonly Vec2[])[],
): readonly GeneralPolygon2D[] {
  const basePoly: GeneralPolygon2D = { outer: outerRing, holes: holeRings };
  const bounds = computePolygonsBounds2D([basePoly]);
  if (!Number.isFinite(bounds.minX)) return Object.freeze([]);
  const pad = 1.0;
  const minX = bounds.minX - pad;
  const minZ = bounds.minZ - pad;
  const inputRange = Math.max(
    UE_SMALL_NUMBER,
    Math.max(bounds.maxX + pad - minX, bounds.maxZ + pad - minZ),
  );
  const invRange = 1.0 / inputRange;

  const subject: Paths64 = [
    ringToClipperPath64(ensurePositiveRing2D(outerRing), minX, minZ, invRange),
  ];
  const clips: Paths64 = [];
  for (const hole of holeRings) {
    const clean = ensurePositiveRing2D(stripDuplicateRingVertices(hole));
    if (clean.length >= 3) {
      clips.push(ringToClipperPath64(clean, minX, minZ, invRange));
    }
  }
  const tree = new PolyTree64();
  Clipper.booleanOpWithPolyTree(ClipType.Difference, subject, clips, tree, FillRule.NonZero);
  const out: GeneralPolygon2D[] = [];
  collectPolyTreeGeneralPolygons(tree as unknown as PolyPath64, out, minX, minZ, inputRange);
  return Object.freeze(out);
}

/**
 * Constrained Delaunay triangulation of one or more GeneralPolygon2D domains onto y = surfaceYM
 * with guaranteed +Y upward CCW triangle winding in ForgeaX RH Y-up.
 */
export function triangulateGeneralPolygons2D(
  polygons: readonly GeneralPolygon2D[],
  surfaceYM = 0.0,
): Result<MeshAsset, WaterError> {
  const acc = createAccumulator();
  const bounds = computePolygonsBounds2D(polygons);
  const spanX = Math.max(UE_SMALL_NUMBER, bounds.maxX - bounds.minX);
  const spanZ = Math.max(UE_SMALL_NUMBER, bounds.maxZ - bounds.minZ);
  const centerX = 0.5 * (bounds.minX + bounds.maxX);
  const centerZ = 0.5 * (bounds.minZ + bounds.maxZ);

  for (const poly of polygons) {
    const outer = ensurePositiveRing2D(stripDuplicateRingVertices(poly.outer));
    if (outer.length < 3 || centeredSignedArea2D(outer) <= 0.0) {
      continue;
    }
    const localPts: [number, number][] = [];
    const worldPts: Vec2[] = [];
    const edges: [number, number][] = [];

    const addRing = (ring: readonly Vec2[]) => {
      const startIdx = localPts.length;
      for (let i = 0; i < ring.length; i++) {
        const pt = requireWaterValue(ring[i]);
        worldPts.push(pt);
        localPts.push([pt[0] - centerX, pt[1] - centerZ]);
        edges.push([startIdx + i, startIdx + ((i + 1) % ring.length)]);
      }
    };

    addRing(outer);
    for (const rawHole of poly.holes) {
      const hole = ensureNegativeHoleRing2D(stripDuplicateRingVertices(rawHole));
      if (hole.length >= 3) {
        addRing(hole);
      }
    }

    const triangles = cdt2d(localPts, edges, { interior: true, exterior: false });
    if (triangles.length === 0) {
      continue;
    }

    const baseVertex = acc.positions.length / 3;
    const upNormal: Vec3 = [0, 1, 0];
    for (const pt of worldPts) {
      appendVertex(
        acc,
        freezeVec3(pt[0], surfaceYM, pt[1]),
        upNormal,
        freezeVec2((pt[0] - bounds.minX) / spanX, (pt[1] - bounds.minZ) / spanZ),
      );
    }

    for (const tri of triangles) {
      const i0 = tri[0];
      const i1 = tri[1];
      const i2 = tri[2];
      const p0 = requireWaterValue(localPts[i0]);
      const p1 = requireWaterValue(localPts[i1]);
      const p2 = requireWaterValue(localPts[i2]);
      // In 3D RH Y-up, ((V1 - V0) x (V2 - V0)).y = (z1 - z0)*(x2 - x0) - (x1 - x0)*(z2 - z0).
      const crossY = (p1[1] - p0[1]) * (p2[0] - p0[0]) - (p1[0] - p0[0]) * (p2[1] - p0[1]);
      if (Math.abs(crossY) <= 1e-16) {
        continue;
      }
      if (crossY > 0.0) {
        acc.indices.push(baseVertex + i0, baseVertex + i1, baseVertex + i2);
      } else {
        acc.indices.push(baseVertex + i0, baseVertex + i2, baseVertex + i1);
      }
    }
  }

  return buildMeshFromAccumulator(acc, false);
}

type RiverBoundaryEdge = 'start' | 'end';

/**
 * 1:1 translation of AddVerticesForRiverSplineStep (WaterBodyRiverComponent.cpp:93-212):
 *   - Uses quaternion cross-section frame (GetRightVectorAtSplineInputKey / GetUpVectorAtSplineInputKey)
 *     so 90-degree vertical waterfalls never collapse to zero width and banked roll is preserved;
 *   - Projects OutwardDistance.Y = 0 (WaterBodyRiverComponent.cpp:117);
 *   - Appends 2-vertex flow-colored ribbon to OutMesh (WaterInfoMesh);
 *   - Appends hollow 4-vertex left/right exterior dilated border bands (+ center quad at step 0)
 *     to OutDilatedMesh without covering the interior river channel.
 */
function addVerticesForRiverSplineStep(
  stepIndex: number,
  distanceAlongSplineM: number,
  splineLengthM: number,
  spline: CompiledWaterSpline,
  shapeDilationM: number,
  relativeYawRadians: number,
  maxFlowVelocityMps: number,
  outMesh: DynamicMeshAccumulator,
  outDilatedMesh: DynamicMeshAccumulator | undefined,
): Readonly<{ leftM: Vec3; rightM: Vec3 }> {
  const key = spline.getInputKeyValueAtDistanceAlongSpline(distanceAlongSplineM);
  const rawDir = spline.getDirectionAtSplineInputKey(key);
  const hasDir =
    rawDir[0] * rawDir[0] + rawDir[1] * rawDir[1] + rawDir[2] * rawDir[2] > UE_SMALL_NUMBER;
  const quat = spline.getQuaternionAtSplineInputKey(key);
  const right: Vec3 = hasDir ? waterQuaternionRight(quat) : [0, 0, 0];
  const direction: Vec3 = hasDir ? rawDir : [0, 0, 0];

  const pos = spline.getLocationAtSplineInputKey(key);
  const halfWidthM = Math.max(0.0, spline.getRiverWidthAtSplineInputKey(key) * 0.5);
  const velocityMps = spline.getWaterVelocityScalarAtSplineInputKey(key);

  // WaterBodyRiverComponent.cpp:115-117: OutwardDistance.Z = 0 (Y = 0 in ForgeaX Y-up).
  const outwardX = right[0] * halfWidthM;
  const outwardZ = right[2] * halfWidthM;

  const leftPos = freezeVec3(pos[0] - outwardX, pos[1], pos[2] - outwardZ);
  const rightPos = freezeVec3(pos[0] + outwardX, pos[1], pos[2] + outwardZ);
  const flowColor = computeRiverFlowColor(
    direction,
    velocityMps,
    relativeYawRadians,
    maxFlowVelocityMps,
  );
  const vCoord = splineLengthM > UE_SMALL_NUMBER ? distanceAlongSplineM / splineLengthM : 0.0;
  const upNormal: Vec3 = [0, 1, 0];

  // Non-dilated river segment geometry (WaterBodyRiverComponent.cpp:146-170):
  const baseIndex = outMesh.positions.length / 3;
  appendVertex(outMesh, leftPos, upNormal, freezeVec2(0.0, vCoord), flowColor);
  appendVertex(outMesh, rightPos, upNormal, freezeVec2(1.0, vCoord), flowColor);
  if (baseIndex !== 0) {
    // +Y CCW winding in ForgeaX RH Y-up: (L_prev, R_prev, R_cur) & (L_prev, R_cur, L_cur).
    outMesh.indices.push(baseIndex - 2, baseIndex - 1, baseIndex + 1);
    outMesh.indices.push(baseIndex - 2, baseIndex + 1, baseIndex);
  }

  // Hollow dilated exterior skirt geometry (WaterBodyRiverComponent.cpp:172-211):
  if (shapeDilationM > 0.0 && outDilatedMesh) {
    const dilationX = right[0] * shapeDilationM;
    const dilationZ = right[2] * shapeDilationM;

    const dilatedFarLeft = freezeVec3(
      pos[0] - outwardX - dilationX,
      pos[1],
      pos[2] - outwardZ - dilationZ,
    );
    const dilatedLeft = leftPos;
    const dilatedRight = rightPos;
    const dilatedFarRight = freezeVec3(
      pos[0] + outwardX + dilationX,
      pos[1],
      pos[2] + outwardZ + dilationZ,
    );

    const dilatedBase = outDilatedMesh.positions.length / 3;
    appendVertex(outDilatedMesh, dilatedFarLeft, upNormal, freezeVec2(0.0, vCoord));
    appendVertex(outDilatedMesh, dilatedLeft, upNormal, freezeVec2(0.25, vCoord));
    appendVertex(outDilatedMesh, dilatedRight, upNormal, freezeVec2(0.75, vCoord));
    appendVertex(outDilatedMesh, dilatedFarRight, upNormal, freezeVec2(1.0, vCoord));

    // Starting dilated center cap quad (WaterBodyRiverComponent.cpp:196-200):
    if (stepIndex === 0) {
      outDilatedMesh.indices.push(
        dilatedBase - 3,
        dilatedBase - 2,
        dilatedBase + 2,
        dilatedBase - 3,
        dilatedBase + 2,
        dilatedBase + 1,
      );
    }
    if (dilatedBase !== 0) {
      // Left exterior dilation quad (WaterBodyRiverComponent.cpp:204-206):
      outDilatedMesh.indices.push(
        dilatedBase - 4,
        dilatedBase - 3,
        dilatedBase + 1,
        dilatedBase - 4,
        dilatedBase + 1,
        dilatedBase,
      );
      // Right exterior dilation quad (WaterBodyRiverComponent.cpp:208-210):
      outDilatedMesh.indices.push(
        dilatedBase - 2,
        dilatedBase - 1,
        dilatedBase + 3,
        dilatedBase - 2,
        dilatedBase + 3,
        dilatedBase + 2,
      );
    }
  }

  return { leftM: leftPos, rightM: rightPos };
}

/**
 * 1:1 translation of AddTerminalVerticesForRiverSpline (WaterBodyRiverComponent.cpp:219-285):
 *   - Start edge pushes 4 vertices backward (-TangentialOffset, Y=0);
 *   - End edge pushes 4 vertices forward (+TangentialOffset, Y=0) and emits 3 end-cap quads.
 */
function addTerminalVerticesForRiverSpline(
  edge: RiverBoundaryEdge,
  spline: CompiledWaterSpline,
  shapeDilationM: number,
  outDilatedMesh: DynamicMeshAccumulator,
): void {
  const distanceAlongSplineM = edge === 'start' ? 0.0 : spline.getSplineLength();
  const key = spline.getInputKeyValueAtDistanceAlongSpline(distanceAlongSplineM);
  const rawDir = spline.getDirectionAtSplineInputKey(key);
  const hasDir =
    rawDir[0] * rawDir[0] + rawDir[1] * rawDir[1] + rawDir[2] * rawDir[2] > UE_SMALL_NUMBER;
  const quat = spline.getQuaternionAtSplineInputKey(key);
  const right: Vec3 = hasDir ? waterQuaternionRight(quat) : [0, 0, 0];
  const direction: Vec3 = hasDir ? rawDir : [0, 0, 0];

  const pos = spline.getLocationAtSplineInputKey(key);
  const halfWidthM = Math.max(0.0, spline.getRiverWidthAtSplineInputKey(key) * 0.5);

  const outwardX = right[0] * halfWidthM;
  const outwardZ = right[2] * halfWidthM;
  const dilationX = right[0] * shapeDilationM;
  const dilationZ = right[2] * shapeDilationM;

  const sign = edge === 'start' ? -1.0 : 1.0;
  const tanOffsetX = direction[0] * shapeDilationM * sign;
  const tanOffsetZ = direction[2] * shapeDilationM * sign;

  const backLeft = freezeVec3(
    pos[0] - outwardX + tanOffsetX - dilationX,
    pos[1],
    pos[2] - outwardZ + tanOffsetZ - dilationZ,
  );
  const left = freezeVec3(pos[0] - outwardX + tanOffsetX, pos[1], pos[2] - outwardZ + tanOffsetZ);
  const rightPt = freezeVec3(
    pos[0] + outwardX + tanOffsetX,
    pos[1],
    pos[2] + outwardZ + tanOffsetZ,
  );
  const backRight = freezeVec3(
    pos[0] + outwardX + tanOffsetX + dilationX,
    pos[1],
    pos[2] + outwardZ + tanOffsetZ + dilationZ,
  );

  const baseIndex = outDilatedMesh.positions.length / 3;
  const vCoord = edge === 'start' ? 0.0 : 1.0;
  const upNormal: Vec3 = [0, 1, 0];
  appendVertex(outDilatedMesh, backLeft, upNormal, freezeVec2(0.0, vCoord));
  appendVertex(outDilatedMesh, left, upNormal, freezeVec2(0.25, vCoord));
  appendVertex(outDilatedMesh, rightPt, upNormal, freezeVec2(0.75, vCoord));
  appendVertex(outDilatedMesh, backRight, upNormal, freezeVec2(1.0, vCoord));

  if (edge === 'end') {
    // 3 end-cap quads: left, center, right (WaterBodyRiverComponent.cpp:268-285)
    outDilatedMesh.indices.push(
      baseIndex - 4,
      baseIndex - 3,
      baseIndex + 1,
      baseIndex - 4,
      baseIndex + 1,
      baseIndex,
      baseIndex - 3,
      baseIndex - 2,
      baseIndex + 2,
      baseIndex - 3,
      baseIndex + 2,
      baseIndex + 1,
      baseIndex - 2,
      baseIndex - 1,
      baseIndex + 3,
      baseIndex - 2,
      baseIndex + 3,
      baseIndex + 2,
    );
  }
}

/**
 * 1:1 cubic spline deformation for one visible River USplineMeshComponent segment
 * (WaterBodyRiverComponent.cpp:138-160, 479-581; WaterUtils.cpp:171-183 PackFlowData).
 * Encodes per-vertex polar flow speed & direction into COLOR_0 (ABI-6 tangent.xyz + tangent.w > 1.5)
 * so standalone non-QuadTree Rivers without WaterInfoTexture animate WaterRiverFlowmaps seamlessly.
 */
function buildRiverSplineSegmentGeometry(
  spline: CompiledWaterSpline,
  segmentIndex: number,
  slicesPerSegment: number,
  relativeYawRadians = 0.0,
  maxFlowVelocityMps = WATER_MAX_FLOW_VELOCITY_MPS,
): Result<
  Readonly<{
    segment: WaterRiverSegmentGeometry;
    convexHulls: readonly (readonly Vec3[])[];
    topCapIndices: readonly (readonly number[])[];
  }>,
  WaterError
> {
  const numPoints = spline.getNumberOfSplinePoints();
  const startPointIndex = segmentIndex;
  const isLoopSeg = spline.closed && segmentIndex === numPoints - 1;
  const endPointIndex = isLoopSeg ? 0 : segmentIndex + 1;
  const startKey = requireWaterValue(spline.position.points[startPointIndex]).inVal;
  const endKey = isLoopSeg
    ? startKey + spline.loopKeyOffset
    : requireWaterValue(spline.position.points[endPointIndex]).inVal;
  const keySpan = endKey - startKey;

  const slices = Math.max(2, slicesPerSegment);
  const acc = createAccumulator();
  const sliceFrames: Readonly<{
    leftTop: Vec3;
    rightTop: Vec3;
    leftBottom: Vec3;
    rightBottom: Vec3;
  }>[] = [];

  for (let slice = 0; slice <= slices; slice++) {
    const alpha = slice / slices;
    const key = startKey + alpha * keySpan;
    const evalPt = spline.evaluateAtSplineInputKey(key);
    const halfWidthM = Math.max(UE_KINDA_SMALL_NUMBER * 0.5, evalPt.widthM * 0.5);
    const depthM = Math.max(UE_KINDA_SMALL_NUMBER, evalPt.depthM);

    const hasEvalDir =
      evalPt.direction[0] * evalPt.direction[0] +
        evalPt.direction[1] * evalPt.direction[1] +
        evalPt.direction[2] * evalPt.direction[2] >
      UE_SMALL_NUMBER;
    const rightOffsetX = hasEvalDir ? evalPt.right[0] * halfWidthM : 0.0;
    const rightOffsetY = hasEvalDir ? evalPt.right[1] * halfWidthM : 0.0;
    const rightOffsetZ = hasEvalDir ? evalPt.right[2] * halfWidthM : 0.0;

    const leftTop = freezeVec3(
      evalPt.positionM[0] - rightOffsetX,
      evalPt.positionM[1] - rightOffsetY,
      evalPt.positionM[2] - rightOffsetZ,
    );
    const rightTop = freezeVec3(
      evalPt.positionM[0] + rightOffsetX,
      evalPt.positionM[1] + rightOffsetY,
      evalPt.positionM[2] + rightOffsetZ,
    );
    const surfaceNormal = vec3SafeNormal(evalPt.up);
    const normal: Vec3 =
      surfaceNormal[0] !== 0 || surfaceNormal[1] !== 0 || surfaceNormal[2] !== 0
        ? surfaceNormal
        : [0, 1, 0];
    const leftBottom = freezeVec3(
      leftTop[0] - normal[0] * depthM,
      leftTop[1] - normal[1] * depthM,
      leftTop[2] - normal[2] * depthM,
    );
    const rightBottom = freezeVec3(
      rightTop[0] - normal[0] * depthM,
      rightTop[1] - normal[1] * depthM,
      rightTop[2] - normal[2] * depthM,
    );
    sliceFrames.push({ leftTop, rightTop, leftBottom, rightBottom });

    const forwardHint = waterQuaternionForward(evalPt.rotationQuat);
    const flowDir: Vec3 =
      evalPt.direction[0] * evalPt.direction[0] +
        evalPt.direction[1] * evalPt.direction[1] +
        evalPt.direction[2] * evalPt.direction[2] >
      UE_SMALL_NUMBER
        ? evalPt.direction
        : forwardHint;
    const flowColor = computeRiverFlowColor(
      flowDir,
      evalPt.velocityMPerSec,
      relativeYawRadians,
      maxFlowVelocityMps,
    );

    const baseIndex = acc.positions.length / 3;
    appendVertex(acc, leftTop, normal, freezeVec2(0.0, alpha), flowColor);
    appendVertex(acc, rightTop, normal, freezeVec2(1.0, alpha), flowColor);
    if (slice > 0) {
      acc.indices.push(
        baseIndex - 2,
        baseIndex - 1,
        baseIndex + 1,
        baseIndex - 2,
        baseIndex + 1,
        baseIndex,
      );
    }
  }

  const meshRes = buildMeshFromAccumulator(acc, true);
  if (!meshRes.ok) return meshRes;
  const boundsM = computePositionsBounds(acc.positions);

  const convexHulls: (readonly Vec3[])[] = [];
  const topCapIndices: (readonly number[])[] = [];
  // Group sub-slices into convex frusta (matching Chaos::FConvex per-subsegment hulls, WaterBodyRiverComponent.cpp:563-577).
  const hullSteps = Math.min(slices, 4);
  for (let h = 0; h < hullSteps; h++) {
    const i0 = Math.floor((h * slices) / hullSteps);
    const i1 = Math.floor(((h + 1) * slices) / hullSteps);
    const f0 = requireWaterValue(sliceFrames[i0]);
    const f1 = requireWaterValue(sliceFrames[i1]);
    convexHulls.push(
      Object.freeze([
        f0.leftTop,
        f0.rightTop,
        f1.rightTop,
        f1.leftTop,
        f0.leftBottom,
        f0.rightBottom,
        f1.rightBottom,
        f1.leftBottom,
      ]),
    );
    topCapIndices.push(Object.freeze([0, 1, 2, 3]));
  }

  return ok({
    segment: Object.freeze({
      segmentIndex,
      startPointIndex,
      endPointIndex,
      startKey,
      endKey,
      visibleMesh: meshRes.value,
      boundsM,
    }),
    convexHulls: Object.freeze(convexHulls),
    topCapIndices: Object.freeze(topCapIndices),
  });
}

function buildExtrudedPolygonCollisionMesh(
  polygon: GeneralPolygon2D,
  minYM: number,
  maxYM: number,
): Result<MeshAsset, WaterError> {
  if (!(minYM < maxYM)) {
    return geometryFailure('positive collision vertical thickness', { minYM, maxYM });
  }
  const topRes = triangulateGeneralPolygons2D([polygon], maxYM);
  if (!topRes.ok) return topRes;
  const topWin = meshAttributeWindow(topRes.value, 'position');
  const topIndices = topRes.value.indices;
  if (!topWin || topWin.count === 0 || !topIndices || topIndices.length < 3) {
    return geometryFailure('valid triangulated collision cap');
  }

  const acc = createAccumulator();
  const capCount = topWin.count;
  const upNormal: Vec3 = [0, 1, 0];
  const downNormal: Vec3 = [0, -1, 0];
  for (let i = 0; i < capCount; i++) {
    const src = topWin.offset + i * topWin.stride;
    const x = requireWaterValue(topWin.data[src]);
    const z = requireWaterValue(topWin.data[src + 2]);
    appendVertex(acc, freezeVec3(x, maxYM, z), upNormal, freezeVec2(0, 0));
  }
  for (let i = 0; i < capCount; i++) {
    const src = topWin.offset + i * topWin.stride;
    const x = requireWaterValue(topWin.data[src]);
    const z = requireWaterValue(topWin.data[src + 2]);
    appendVertex(acc, freezeVec3(x, minYM, z), downNormal, freezeVec2(0, 0));
  }
  for (let t = 0; t + 2 < topIndices.length; t += 3) {
    const a = requireWaterValue(topIndices[t]);
    const b = requireWaterValue(topIndices[t + 1]);
    const c = requireWaterValue(topIndices[t + 2]);
    acc.indices.push(a, b, c);
    acc.indices.push(capCount + a, capCount + c, capCount + b);
  }

  const appendWallRing = (ring: readonly Vec2[]) => {
    for (let i = 0; i < ring.length; i++) {
      const p0 = requireWaterValue(ring[i]);
      const p1 = requireWaterValue(ring[(i + 1) % ring.length]);
      const dx = p1[0] - p0[0];
      const dz = p1[1] - p0[1];
      const normal = vec3SafeNormal([dz, 0, -dx]);
      const wallNormal: Vec3 = normal[0] !== 0 || normal[2] !== 0 ? normal : [1, 0, 0];
      const base = acc.positions.length / 3;
      appendVertex(acc, freezeVec3(p0[0], maxYM, p0[1]), wallNormal, freezeVec2(0, 1));
      appendVertex(acc, freezeVec3(p1[0], maxYM, p1[1]), wallNormal, freezeVec2(1, 1));
      appendVertex(acc, freezeVec3(p1[0], minYM, p1[1]), wallNormal, freezeVec2(1, 0));
      appendVertex(acc, freezeVec3(p0[0], minYM, p0[1]), wallNormal, freezeVec2(0, 0));
      acc.indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
    }
  };

  appendWallRing(ensurePositiveRing2D(polygon.outer));
  for (const hole of polygon.holes) {
    appendWallRing(ensureNegativeHoleRing2D(hole));
  }
  return buildMeshFromAccumulator(acc, false);
}

function toSplineInput(
  source: WaterBodySource | WaterBodyAsset,
  closedDefault: boolean,
): WaterSplineInput | undefined {
  if (!source.spline) return undefined;
  return {
    points: source.spline.points,
    closed: source.spline.closed ?? closedDefault,
    ...(source.spline.metadataDefaults ? { metadataDefaults: source.spline.metadataDefaults } : {}),
  };
}

function buildRiverInfoMeshesAndOutlines(
  spline: CompiledWaterSpline,
  distancesM: readonly number[],
  affectsWaterInfo: boolean,
  shapeDilationM: number,
  relativeYawRadians: number,
  maxFlowVelocityMps: number,
): Result<
  {
    readonly waterInfoMesh?: MeshAsset;
    readonly dilatedWaterInfoMesh?: MeshAsset;
    readonly leftOutline: readonly Vec2[];
    readonly rightOutline: readonly Vec2[];
  },
  WaterError
> {
  const splineLengthM = spline.getSplineLength();
  const infoAcc = createAccumulator();
  const dilatedAcc = shapeDilationM > 0.0 && affectsWaterInfo ? createAccumulator() : undefined;

  if (dilatedAcc) {
    addTerminalVerticesForRiverSpline('start', spline, shapeDilationM, dilatedAcc);
  }

  const leftOutline: Vec2[] = [];
  const rightOutline: Vec2[] = [];
  for (let stepIdx = 0; stepIdx < distancesM.length; stepIdx++) {
    const distM = requireWaterValue(distancesM[stepIdx]);
    const banks = addVerticesForRiverSplineStep(
      stepIdx,
      distM,
      splineLengthM,
      spline,
      shapeDilationM,
      relativeYawRadians,
      maxFlowVelocityMps,
      infoAcc,
      dilatedAcc,
    );
    leftOutline.push(freezeVec2(banks.leftM[0], banks.leftM[2]));
    rightOutline.push(freezeVec2(banks.rightM[0], banks.rightM[2]));
  }

  if (dilatedAcc) {
    addTerminalVerticesForRiverSpline('end', spline, shapeDilationM, dilatedAcc);
  }

  // WaterInfoMesh carries COLOR_0 flow data (ABI-6); DilatedWaterInfoMesh does NOT.
  let waterInfoMesh: MeshAsset | undefined;
  if (affectsWaterInfo) {
    const infoMeshRes = buildMeshFromAccumulator(infoAcc, true);
    if (!infoMeshRes.ok) return infoMeshRes;
    waterInfoMesh = infoMeshRes.value;
  }

  let dilatedWaterInfoMesh: MeshAsset | undefined;
  if (dilatedAcc && dilatedAcc.indices.length > 0) {
    const dilatedRes = buildMeshFromAccumulator(dilatedAcc, false);
    if (!dilatedRes.ok) return dilatedRes;
    dilatedWaterInfoMesh = dilatedRes.value;
  }

  return ok({
    ...(waterInfoMesh ? { waterInfoMesh } : {}),
    ...(dilatedWaterInfoMesh ? { dilatedWaterInfoMesh } : {}),
    leftOutline,
    rightOutline,
  });
}

function buildRiverSegmentsAndBounds(
  spline: CompiledWaterSpline,
  slicesPerSegment: number,
  relativeYawRadians: number,
  maxFlowVelocityMps: number,
): Result<
  {
    readonly riverSegments: readonly WaterRiverSegmentGeometry[];
    readonly riverSegmentConvexes: readonly (readonly (readonly Vec3[])[])[];
    readonly riverSegmentTopCaps: readonly (readonly (readonly number[])[])[];
    readonly minX: number;
    readonly minY: number;
    readonly minZ: number;
    readonly maxX: number;
    readonly maxY: number;
    readonly maxZ: number;
  },
  WaterError
> {
  const numSegments = spline.getNumberOfSplineSegments();
  const riverSegments: WaterRiverSegmentGeometry[] = [];
  const riverSegmentConvexes: (readonly (readonly Vec3[])[])[] = [];
  const riverSegmentTopCaps: (readonly (readonly number[])[])[] = [];

  let minX = Infinity;
  let minY = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let maxZ = -Infinity;

  for (let segIdx = 0; segIdx < numSegments; segIdx++) {
    const segRes = buildRiverSplineSegmentGeometry(
      spline,
      segIdx,
      slicesPerSegment,
      relativeYawRadians,
      maxFlowVelocityMps,
    );
    if (!segRes.ok) return segRes;
    riverSegments.push(segRes.value.segment);
    riverSegmentConvexes.push(segRes.value.convexHulls);
    riverSegmentTopCaps.push(segRes.value.topCapIndices);
    const b = segRes.value.segment.boundsM;
    minX = Math.min(minX, b.minM[0]);
    minY = Math.min(minY, b.minM[1]);
    minZ = Math.min(minZ, b.minM[2]);
    maxX = Math.max(maxX, b.maxM[0]);
    maxY = Math.max(maxY, b.maxM[1]);
    maxZ = Math.max(maxZ, b.maxM[2]);
  }

  return ok({
    riverSegments,
    riverSegmentConvexes,
    riverSegmentTopCaps,
    minX,
    minY,
    minZ,
    maxX,
    maxY,
    maxZ,
  });
}

function buildRiverCollisionDescriptor(
  queryFootprint: GeneralPolygon2D,
  riverSegmentConvexes: readonly (readonly (readonly Vec3[])[])[],
  riverSegmentTopCaps: readonly (readonly (readonly number[])[])[],
): WaterBodyCollisionGeometry {
  let colMinY = Infinity;
  let colMaxY = -Infinity;
  for (const segHulls of riverSegmentConvexes) {
    for (const hull of segHulls) {
      for (const corner of hull) {
        if (corner[1] < colMinY) colMinY = corner[1];
        if (corner[1] > colMaxY) colMaxY = corner[1];
      }
    }
  }
  return Object.freeze({
    footprint: queryFootprint,
    minimumYM: colMinY,
    maximumYM: colMaxY,
    riverSegmentConvexes: Object.freeze(riverSegmentConvexes),
    riverSegmentConvexTopCapVertexIndices: Object.freeze(riverSegmentTopCaps),
  });
}

function compileAndSampleRiverSpline(
  source: WaterBodySource | WaterBodyAsset,
  options: WaterBodyGeometryOptions,
): Result<
  { readonly spline: CompiledWaterSpline; readonly distancesM: readonly number[] },
  WaterError
> {
  const splineInput = toSplineInput(source, false);
  if (!splineInput || splineInput.points.length < 2) {
    return geometryFailure('River WaterBody spline with at least 2 points');
  }
  const spline = compileWaterSpline(splineInput);
  if (spline.getNumberOfSplinePoints() < 2 || spline.getSplineLength() <= 0.0) {
    return geometryFailure('non-zero River WaterBody spline length');
  }

  const maxErrorM =
    options.splineToleranceM ??
    source.geometryCook?.splineToleranceM ??
    WATER_RIVER_SPLINE_POLYLINE_MAX_ERROR_M;
  const polySample = spline.convertSplineToPolyLineWithDistances(maxErrorM * maxErrorM);
  if (polySample.distancesM.length < 2) {
    return geometryFailure('at least 2 sampled River distances');
  }
  return ok({ spline, distancesM: polySample.distancesM });
}

/**
 * Implementation of WaterBody (river)::GenerateWaterBodyMesh + GenerateMeshes + CalcBounds
 * (WaterBodyRiverComponent.cpp:93-343, 479-581).
 */
export function generateRiverWaterBodyGeometry(
  source: WaterBodySource | WaterBodyAsset,
  options: WaterBodyGeometryOptions = {},
): Result<WaterBodyGeometry, WaterError> {
  const sampledRes = compileAndSampleRiverSpline(source, options);
  if (!sampledRes.ok) return sampledRes;
  const { spline, distancesM } = sampledRes.value;

  const affectsWaterInfo = source.flags?.affectsWaterInfo !== false;
  const affectsWaterMesh = source.flags?.affectsWaterMesh !== false;
  const shapeDilationM = Math.max(
    0.0,
    source.shapeDilationM ?? WATER_BODY_DEFAULT_SHAPE_DILATION_M,
  );
  const relativeYawRadians = options.relativeYawRadians ?? 0.0;
  const maxFlowVelocityMps = options.maxFlowVelocityMps ?? WATER_MAX_FLOW_VELOCITY_MPS;

  const infoRes = buildRiverInfoMeshesAndOutlines(
    spline,
    distancesM,
    affectsWaterInfo,
    shapeDilationM,
    relativeYawRadians,
    maxFlowVelocityMps,
  );
  if (!infoRes.ok) return infoRes;

  const slicesPerSegment = Math.max(
    2,
    Math.trunc(options.riverSegmentSlices ?? DEFAULT_RIVER_SEGMENT_SLICES),
  );
  const segsRes = buildRiverSegmentsAndBounds(
    spline,
    slicesPerSegment,
    relativeYawRadians,
    maxFlowVelocityMps,
  );
  if (!segsRes.ok) return segsRes;
  const {
    riverSegments,
    riverSegmentConvexes,
    riverSegmentTopCaps,
    minX,
    minY,
    minZ,
    maxX,
    maxY,
    maxZ,
  } = segsRes.value;

  // WaterBody (river)::CalcBounds (WaterBodyRiverComponent.cpp:328-343):
  const maxWaveOffsetM = Math.max(
    0.0,
    options.maxWaveHeightM ?? source.maxWaveHeightOffsetM ?? 0.0,
  );
  const channelDepthM = Math.max(0.0, source.channelDepthM ?? 0.0);
  const splineBounds = spline.calcBounds();
  const localBoundsM = freezeBounds(
    freezeVec3(minX, Math.min(minY - channelDepthM, splineBounds.minFloorYM), minZ),
    freezeVec3(maxX, maxY + maxWaveOffsetM, maxZ),
  );

  const footprintRing = stripDuplicateRingVertices([
    ...infoRes.value.leftOutline,
    ...[...infoRes.value.rightOutline].reverse(),
  ]);
  const queryFootprint: GeneralPolygon2D = Object.freeze({
    outer:
      footprintRing.length >= 3
        ? ensurePositiveRing2D(footprintRing)
        : Object.freeze(infoRes.value.leftOutline),
    holes: Object.freeze([]),
  });

  const collisionEnabled = source.collision?.enabled !== false && source.collision?.type !== 'none';
  const collisionDescriptor = collisionEnabled
    ? buildRiverCollisionDescriptor(queryFootprint, riverSegmentConvexes, riverSegmentTopCaps)
    : null;

  return ok(
    Object.freeze({
      bodyType: 'river',
      affectsWaterInfo,
      affectsWaterMesh,
      riverSegments: Object.freeze(riverSegments),
      ...(infoRes.value.waterInfoMesh ? { waterInfoMesh: infoRes.value.waterInfoMesh } : {}),
      ...(infoRes.value.dilatedWaterInfoMesh
        ? { dilatedWaterInfoMesh: infoRes.value.dilatedWaterInfoMesh }
        : {}),
      localBoundsM,
      queryFootprint,
      dilatedPolygons: Object.freeze([]),
      collisionDescriptor,
    }),
  );
}

function sampleClosedSplineRing2D(
  spline: CompiledWaterSpline,
  toleranceM: number,
): readonly Vec2[] {
  const polyVertices3D = spline.convertSplineToPolyLine(toleranceM * toleranceM);
  const rawRing: Vec2[] = [];
  // Skip final vertex when coincident with vertex 0 (WaterBodyLakeComponent.cpp:67).
  const count = polyVertices3D.length > 1 ? polyVertices3D.length - 1 : polyVertices3D.length;
  for (let i = 0; i < count; i++) {
    const pt = requireWaterValue(polyVertices3D[i]);
    rawRing.push(freezeVec2(pt[0], pt[2]));
  }
  return stripDuplicateRingVertices(rawRing);
}

function buildLakeDilatedInfoMesh(
  lakePoly: GeneralPolygon2D,
  surfaceYM: number,
  affectsWaterInfo: boolean,
  shapeDilationM: number,
): Result<
  {
    readonly dilatedPolygons: readonly GeneralPolygon2D[];
    readonly dilatedWaterInfoMesh?: MeshAsset;
  },
  WaterError
> {
  if (!(affectsWaterInfo && shapeDilationM > 0.0)) {
    return ok({ dilatedPolygons: Object.freeze([]) });
  }
  // WaterBodyLakeComponent.cpp:110-130: PolygonsOffset(ShapeDilation / 2.f, { LakePoly }, ..., 2.0)
  const offsetPolys = offsetGeneralPolygons2D(
    shapeDilationM * 0.5,
    [lakePoly],
    WATER_POLYGON_OFFSET_MITER_LIMIT,
  ).filter((poly) => centeredSignedArea2D(poly.outer) > 0.0);
  if (offsetPolys.length === 0) {
    return geometryFailure('non-empty dilated Lake polygon');
  }
  const dilatedPolygons = Object.freeze(offsetPolys);
  const dilatedRes = triangulateGeneralPolygons2D(dilatedPolygons, surfaceYM);
  if (!dilatedRes.ok) return dilatedRes;
  return ok({ dilatedPolygons, dilatedWaterInfoMesh: dilatedRes.value });
}

function buildLakeCollisionGeometry(
  source: WaterBodySource | WaterBodyAsset,
  options: WaterBodyGeometryOptions,
  spline: CompiledWaterSpline,
  splineMaxDepthM: number,
  lakePoly: GeneralPolygon2D,
  surfaceYM: number,
): Result<
  {
    readonly collisionMesh?: MeshAsset;
    readonly collisionDescriptor: WaterBodyCollisionGeometry | null;
  },
  WaterError
> {
  // ULakeCollisionComponent::UpdateBodySetup (WaterBodyLakeComponent.cpp:262-274, LakeCollisionComponent.cpp:358-443):
  const collisionEnabled =
    source.collision?.enabled === true ||
    (source.collision?.enabled === undefined && (source.collision?.channelDepthM ?? 0) > 0);
  if (!collisionEnabled || source.collision?.type === 'none') {
    return ok({ collisionDescriptor: null });
  }
  const colTolM =
    options.collisionToleranceM ??
    source.geometryCook?.collisionToleranceM ??
    WATER_SPLINE_RESAMPLE_MAX_DISTANCE_M;
  const colClean = sampleClosedSplineRing2D(spline, colTolM);
  const colPoly: GeneralPolygon2D = Object.freeze({
    outer: colClean.length >= 3 ? ensurePositiveRing2D(colClean) : lakePoly.outer,
    holes: Object.freeze([]),
  });
  const depthM = Math.max(
    UE_KINDA_SMALL_NUMBER,
    source.collision?.channelDepthM ??
      source.channelDepthM ??
      Math.max(splineMaxDepthM, UE_KINDA_SMALL_NUMBER),
  );
  const colHeightOffsetM = Number(source.collision?.collisionHeightOffsetM ?? 0.0);
  const minYM = surfaceYM - depthM;
  const maxYM = surfaceYM + colHeightOffsetM;
  if (!(minYM < maxYM)) {
    return ok({ collisionDescriptor: null });
  }
  const colMeshRes = buildExtrudedPolygonCollisionMesh(colPoly, minYM, maxYM);
  if (!colMeshRes.ok) return colMeshRes;
  return ok({
    collisionMesh: colMeshRes.value,
    collisionDescriptor: Object.freeze({
      footprint: colPoly,
      minimumYM: minYM,
      maximumYM: maxYM,
    }),
  });
}

function compileAndSampleLakePolygon(
  source: WaterBodySource | WaterBodyAsset,
  options: WaterBodyGeometryOptions,
): Result<
  { readonly spline: CompiledWaterSpline; readonly lakePoly: GeneralPolygon2D },
  WaterError
> {
  const splineInput = toSplineInput(source, true);
  if (!splineInput || splineInput.points.length < 3) {
    return geometryFailure('closed Lake WaterBody spline with at least 3 segments');
  }
  const spline = compileWaterSpline({ ...splineInput, closed: true });
  if (spline.getNumberOfSplineSegments() < 3) {
    return geometryFailure('closed Lake WaterBody spline with at least 3 segments');
  }

  const maxErrorM =
    options.splineToleranceM ??
    source.geometryCook?.splineToleranceM ??
    WATER_PLANAR_SPLINE_POLYLINE_MAX_ERROR_M;
  const cleanedRing = sampleClosedSplineRing2D(spline, maxErrorM);
  if (cleanedRing.length < 3 || Math.abs(centeredSignedArea2D(cleanedRing)) <= UE_SMALL_NUMBER) {
    return geometryFailure('non-degenerate closed Lake polygon');
  }
  if (firstRingCrossing(cleanedRing) !== undefined) {
    return geometryFailure('non-self-intersecting Lake spline loop');
  }

  return ok({
    spline,
    lakePoly: Object.freeze({
      outer: ensurePositiveRing2D(cleanedRing),
      holes: Object.freeze([]),
    }),
  });
}

/**
 * Implementation of WaterBody (lake)::GenerateWaterBodyMesh + CalcBounds + ULakeCollisionComponent
 * (WaterBodyLakeComponent.cpp:50-176, 262-275; LakeCollisionComponent.cpp:358-443).
 *
 * Strictly triangulates ONLY the Lake's own closed spline polygon (zero ExclusionVolumes / Island holes),
 * and iterates ALL positive-signed-area outer polygons produced by PolygonsOffset(ShapeDilation / 2).
 */
export function generateLakeWaterBodyGeometry(
  source: WaterBodySource | WaterBodyAsset,
  options: WaterBodyGeometryOptions = {},
): Result<WaterBodyGeometry, WaterError> {
  const lakeRes = compileAndSampleLakePolygon(source, options);
  if (!lakeRes.ok) return lakeRes;
  const { spline, lakePoly } = lakeRes.value;
  const surfaceYM = source.baseHeightM ?? 0.0;
  const lakeMeshRes = triangulateGeneralPolygons2D([lakePoly], surfaceYM);
  if (!lakeMeshRes.ok) return lakeMeshRes;

  const affectsWaterInfo = source.flags?.affectsWaterInfo !== false;
  const affectsWaterMesh = source.flags?.affectsWaterMesh !== false;
  const shapeDilationM = Math.max(
    0.0,
    source.shapeDilationM ?? WATER_BODY_DEFAULT_SHAPE_DILATION_M,
  );
  const dilatedRes = buildLakeDilatedInfoMesh(
    lakePoly,
    surfaceYM,
    affectsWaterInfo,
    shapeDilationM,
  );
  if (!dilatedRes.ok) return dilatedRes;

  // WaterBody (lake)::CalcBounds (WaterBodyLakeComponent.cpp:165-176):
  const splineBounds = spline.calcBounds();
  const polyBounds = computePolygonsBounds2D([lakePoly]);
  const maxWaveOffsetM = Math.max(
    0.0,
    options.maxWaveHeightM ?? source.maxWaveHeightOffsetM ?? 0.0,
  );
  const channelDepthM = Math.max(
    0.0,
    source.channelDepthM ?? source.collision?.channelDepthM ?? 0.0,
  );
  const localBoundsM = freezeBounds(
    freezeVec3(
      Math.min(splineBounds.minM[0], polyBounds.minX),
      surfaceYM - channelDepthM,
      Math.min(splineBounds.minM[2], polyBounds.minZ),
    ),
    freezeVec3(
      Math.max(splineBounds.maxM[0], polyBounds.maxX),
      surfaceYM + maxWaveOffsetM,
      Math.max(splineBounds.maxM[2], polyBounds.maxZ),
    ),
  );

  const collisionRes = buildLakeCollisionGeometry(
    source,
    options,
    spline,
    splineBounds.maxDepthM,
    lakePoly,
    surfaceYM,
  );
  if (!collisionRes.ok) return collisionRes;

  return ok(
    Object.freeze({
      bodyType: 'lake',
      affectsWaterInfo,
      affectsWaterMesh,
      visibleMesh: lakeMeshRes.value,
      riverSegments: Object.freeze([]),
      ...(affectsWaterInfo ? { waterInfoMesh: lakeMeshRes.value } : {}),
      ...(dilatedRes.value.dilatedWaterInfoMesh
        ? { dilatedWaterInfoMesh: dilatedRes.value.dilatedWaterInfoMesh }
        : {}),
      ...(collisionRes.value.collisionMesh
        ? { collisionMesh: collisionRes.value.collisionMesh }
        : {}),
      localBoundsM,
      queryFootprint: lakePoly,
      dilatedPolygons: dilatedRes.value.dilatedPolygons,
      collisionDescriptor: collisionRes.value.collisionDescriptor,
    }),
  );
}

/**
 * 1:1 translation of AddAABBQuadToDynamicMesh (WaterBodyOceanComponent.cpp:144-203).
 * Allocates missing corners in [A, B, C, D] and ONLY appends triangles when minX < maxX && minZ < maxZ,
 * smoothly skipping inverted quads when the island spline touches or extends outside OceanBounds.
 */
function addAabbQuadToOceanAccumulator(
  acc: DynamicMeshAccumulator,
  minX: number,
  minZ: number,
  maxX: number,
  maxZ: number,
  surfaceYM: number,
  oceanMinX: number,
  oceanMinZ: number,
  oceanSpanX: number,
  oceanSpanZ: number,
  inOutVertices: [number, number, number, number],
): void {
  const upNormal: Vec3 = [0, 1, 0];
  const uvOf = (x: number, z: number): Vec2 =>
    freezeVec2((x - oceanMinX) / oceanSpanX, (z - oceanMinZ) / oceanSpanZ);

  if (inOutVertices[0] === -1) {
    inOutVertices[0] = appendVertex(
      acc,
      freezeVec3(minX, surfaceYM, minZ),
      upNormal,
      uvOf(minX, minZ),
    );
  }
  if (inOutVertices[1] === -1) {
    inOutVertices[1] = appendVertex(
      acc,
      freezeVec3(maxX, surfaceYM, minZ),
      upNormal,
      uvOf(maxX, minZ),
    );
  }
  if (inOutVertices[2] === -1) {
    inOutVertices[2] = appendVertex(
      acc,
      freezeVec3(maxX, surfaceYM, maxZ),
      upNormal,
      uvOf(maxX, maxZ),
    );
  }
  if (inOutVertices[3] === -1) {
    inOutVertices[3] = appendVertex(
      acc,
      freezeVec3(minX, surfaceYM, maxZ),
      upNormal,
      uvOf(minX, maxZ),
    );
  }

  // WaterBodyOceanComponent.cpp:194-200: skip triangles if island flipped min/max!
  if (minX < maxX && minZ < maxZ) {
    const vertexA = inOutVertices[0];
    const vertexB = inOutVertices[1];
    const vertexC = inOutVertices[2];
    const vertexD = inOutVertices[3];
    // Both (A, D, B) and (B, D, C) have +Y upward CCW normal in ForgeaX RH Y-up.
    acc.indices.push(vertexA, vertexD, vertexB, vertexB, vertexD, vertexC);
  }
}

interface OceanDomainRect {
  readonly minX: number;
  readonly maxX: number;
  readonly minZ: number;
  readonly maxZ: number;
  readonly spanX: number;
  readonly spanZ: number;
  readonly boundingRing: readonly Vec2[];
}

interface OceanIslandExtraction {
  readonly islandHole: readonly Vec2[];
  readonly islandBoundingOuter: readonly Vec2[];
  readonly islandMinX: number;
  readonly islandMaxX: number;
  readonly islandMinZ: number;
  readonly islandMaxZ: number;
}

interface OceanSurfaceResult {
  readonly oceanSurfaceMesh: MeshAsset;
  readonly queryFootprint: GeneralPolygon2D;
  readonly dilationSourcePolygons: readonly GeneralPolygon2D[];
}

function buildOpenOceanSurface(
  domain: OceanDomainRect,
  surfaceYM: number,
): Result<OceanSurfaceResult, WaterError> {
  const acc = createAccumulator();
  const quadVerts: [number, number, number, number] = [-1, -1, -1, -1];
  addAabbQuadToOceanAccumulator(
    acc,
    domain.minX,
    domain.minZ,
    domain.maxX,
    domain.maxZ,
    surfaceYM,
    domain.minX,
    domain.minZ,
    domain.spanX,
    domain.spanZ,
    quadVerts,
  );
  const meshRes = buildMeshFromAccumulator(acc, false);
  if (!meshRes.ok) return meshRes;
  const queryFootprint: GeneralPolygon2D = Object.freeze({
    outer: domain.boundingRing,
    holes: Object.freeze([]),
  });
  return ok({
    oceanSurfaceMesh: meshRes.value,
    queryFootprint,
    dilationSourcePolygons: Object.freeze([queryFootprint]),
  });
}

function extractOceanIslandPolygon(
  source: WaterBodySource | WaterBodyAsset,
  options: WaterBodyGeometryOptions,
  rawPoints: NonNullable<WaterBodySource['spline']>['points'],
): Result<OceanIslandExtraction, WaterError> {
  if (rawPoints.length < 3) {
    return geometryFailure('Ocean central island spline requires 0 points or >= 3 segments');
  }
  const spline = compileWaterSpline({
    points: rawPoints,
    closed: true,
    ...(source.spline?.metadataDefaults
      ? { metadataDefaults: source.spline.metadataDefaults }
      : {}),
  });
  if (spline.getNumberOfSplineSegments() < 3) {
    return geometryFailure('Ocean central island spline requires >= 3 segments');
  }

  const maxErrorM =
    options.splineToleranceM ??
    source.geometryCook?.splineToleranceM ??
    WATER_PLANAR_SPLINE_POLYLINE_MAX_ERROR_M;
  const polyVerts3D = spline.convertSplineToPolyLine(maxErrorM * maxErrorM);

  // WaterBodyOceanComponent.cpp:223-231: IslandBounds initialized containing (0, 0) and expanded by 1 cm (0.01 m).
  let islandMinX = 0.0;
  let islandMinZ = 0.0;
  let islandMaxX = 0.0;
  let islandMaxZ = 0.0;
  const islandRaw: Vec2[] = [];
  for (let i = polyVerts3D.length - 2; i >= 0; i--) {
    const pt = requireWaterValue(polyVerts3D[i]);
    islandRaw.push(freezeVec2(pt[0], pt[2]));
    if (pt[0] < islandMinX) islandMinX = pt[0];
    if (pt[2] < islandMinZ) islandMinZ = pt[2];
    if (pt[0] > islandMaxX) islandMaxX = pt[0];
    if (pt[2] > islandMaxZ) islandMaxZ = pt[2];
  }
  const cleanedIsland = stripDuplicateRingVertices(islandRaw);
  if (
    cleanedIsland.length < 3 ||
    Math.abs(centeredSignedArea2D(cleanedIsland)) <= UE_SMALL_NUMBER
  ) {
    return geometryFailure('non-degenerate Ocean central island spline');
  }
  if (firstRingCrossing(cleanedIsland) !== undefined) {
    return geometryFailure('non-self-intersecting Ocean central island spline');
  }

  islandMinX -= WATER_OCEAN_ISLAND_BOUNDS_EXPAND_M;
  islandMinZ -= WATER_OCEAN_ISLAND_BOUNDS_EXPAND_M;
  islandMaxX += WATER_OCEAN_ISLAND_BOUNDS_EXPAND_M;
  islandMaxZ += WATER_OCEAN_ISLAND_BOUNDS_EXPAND_M;

  // IslandBoundingPolygon corners at fixed indices 0..3:
  //   0 = IslandBottomLeft, 1 = IslandBottomRight, 2 = IslandTopRight, 3 = IslandTopLeft.
  const islandBoundingOuter: readonly Vec2[] = Object.freeze([
    freezeVec2(islandMinX, islandMinZ),
    freezeVec2(islandMaxX, islandMinZ),
    freezeVec2(islandMaxX, islandMaxZ),
    freezeVec2(islandMinX, islandMaxZ),
  ]);
  return ok({
    islandHole: ensureNegativeHoleRing2D(cleanedIsland),
    islandBoundingOuter,
    islandMinX,
    islandMaxX,
    islandMinZ,
    islandMaxZ,
  });
}

function triangulateOceanIslandDomain(
  island: OceanIslandExtraction,
  domain: OceanDomainRect,
  surfaceYM: number,
): Result<DynamicMeshAccumulator, WaterError> {
  const cdtCenterX = 0.5 * (island.islandMinX + island.islandMaxX);
  const cdtCenterZ = 0.5 * (island.islandMinZ + island.islandMaxZ);
  const localPts: [number, number][] = [];
  const worldPts: Vec2[] = [];
  const edges: [number, number][] = [];

  const addCdtRing = (ring: readonly Vec2[]) => {
    const start = localPts.length;
    for (let i = 0; i < ring.length; i++) {
      const pt = requireWaterValue(ring[i]);
      worldPts.push(pt);
      localPts.push([pt[0] - cdtCenterX, pt[1] - cdtCenterZ]);
      edges.push([start + i, start + ((i + 1) % ring.length)]);
    }
  };
  addCdtRing(island.islandBoundingOuter);
  addCdtRing(island.islandHole);

  const cdtTriangles = cdt2d(localPts, edges, { interior: true, exterior: false });
  if (cdtTriangles.length === 0) {
    return geometryFailure('valid Ocean central island triangulation');
  }

  const acc = createAccumulator();
  const upNormal: Vec3 = [0, 1, 0];
  for (const pt of worldPts) {
    appendVertex(
      acc,
      freezeVec3(pt[0], surfaceYM, pt[1]),
      upNormal,
      freezeVec2((pt[0] - domain.minX) / domain.spanX, (pt[1] - domain.minZ) / domain.spanZ),
    );
  }
  for (const tri of cdtTriangles) {
    const i0 = tri[0];
    const i1 = tri[1];
    const i2 = tri[2];
    const p0 = requireWaterValue(localPts[i0]);
    const p1 = requireWaterValue(localPts[i1]);
    const p2 = requireWaterValue(localPts[i2]);
    const crossY = (p1[1] - p0[1]) * (p2[0] - p0[0]) - (p1[0] - p0[0]) * (p2[1] - p0[1]);
    if (Math.abs(crossY) <= 1e-16) continue;
    if (crossY > 0.0) {
      acc.indices.push(i0, i1, i2);
    } else {
      acc.indices.push(i0, i2, i1);
    }
  }
  return ok(acc);
}

function appendOceanSurroundingQuads(
  acc: DynamicMeshAccumulator,
  island: OceanIslandExtraction,
  domain: OceanDomainRect,
  surfaceYM: number,
): void {
  const islandBottomLeft = 0;
  const islandBottomRight = 1;
  const islandTopRight = 2;
  const islandTopLeft = 3;
  const { minX: oceanMinX, maxX: oceanMaxX, minZ: oceanMinZ, maxZ: oceanMaxZ } = domain;
  const { spanX: oceanSpanX, spanZ: oceanSpanZ } = domain;
  const { islandMinX, islandMaxX, islandMinZ, islandMaxZ } = island;

  // 8 surrounding AABB quads (WaterBodyOceanComponent.cpp:323-380):
  const vertices: [number, number, number, number] = [-1, -1, islandBottomLeft, -1];
  // 1. Bottom-left quad
  addAabbQuadToOceanAccumulator(
    acc,
    oceanMinX,
    oceanMinZ,
    islandMinX,
    islandMinZ,
    surfaceYM,
    oceanMinX,
    oceanMinZ,
    oceanSpanX,
    oceanSpanZ,
    vertices,
  );
  const firstQuadB = vertices[1];
  const firstQuadC = vertices[2];

  // 2. Left-middle quad
  vertices[0] = vertices[3];
  vertices[1] = vertices[2];
  vertices[2] = islandTopLeft;
  vertices[3] = -1;
  addAabbQuadToOceanAccumulator(
    acc,
    oceanMinX,
    islandMinZ,
    islandMinX,
    islandMaxZ,
    surfaceYM,
    oceanMinX,
    oceanMinZ,
    oceanSpanX,
    oceanSpanZ,
    vertices,
  );

  // 3. Top-left quad
  vertices[0] = vertices[3];
  vertices[1] = vertices[2];
  vertices[2] = -1;
  vertices[3] = -1;
  addAabbQuadToOceanAccumulator(
    acc,
    oceanMinX,
    islandMaxZ,
    islandMinX,
    oceanMaxZ,
    surfaceYM,
    oceanMinX,
    oceanMinZ,
    oceanSpanX,
    oceanSpanZ,
    vertices,
  );

  // 4. Top-middle quad
  vertices[0] = vertices[1];
  vertices[3] = vertices[2];
  vertices[1] = islandTopRight;
  vertices[2] = -1;
  addAabbQuadToOceanAccumulator(
    acc,
    islandMinX,
    islandMaxZ,
    islandMaxX,
    oceanMaxZ,
    surfaceYM,
    oceanMinX,
    oceanMinZ,
    oceanSpanX,
    oceanSpanZ,
    vertices,
  );

  // 5. Top-right quad
  vertices[0] = vertices[1];
  vertices[3] = vertices[2];
  vertices[1] = -1;
  vertices[2] = -1;
  addAabbQuadToOceanAccumulator(
    acc,
    islandMaxX,
    islandMaxZ,
    oceanMaxX,
    oceanMaxZ,
    surfaceYM,
    oceanMinX,
    oceanMinZ,
    oceanSpanX,
    oceanSpanZ,
    vertices,
  );

  // 6. Middle-right quad
  vertices[3] = vertices[0];
  vertices[2] = vertices[1];
  vertices[1] = -1;
  vertices[0] = islandBottomRight;
  addAabbQuadToOceanAccumulator(
    acc,
    islandMaxX,
    islandMinZ,
    oceanMaxX,
    islandMaxZ,
    surfaceYM,
    oceanMinX,
    oceanMinZ,
    oceanSpanX,
    oceanSpanZ,
    vertices,
  );

  // 7. Bottom-right quad
  vertices[3] = vertices[0];
  vertices[2] = vertices[1];
  vertices[1] = -1;
  vertices[0] = -1;
  addAabbQuadToOceanAccumulator(
    acc,
    islandMaxX,
    oceanMinZ,
    oceanMaxX,
    islandMinZ,
    surfaceYM,
    oceanMinX,
    oceanMinZ,
    oceanSpanX,
    oceanSpanZ,
    vertices,
  );

  // 8. Middle-bottom quad
  vertices[1] = vertices[0];
  vertices[2] = vertices[3];
  vertices[0] = firstQuadB;
  vertices[3] = firstQuadC;
  addAabbQuadToOceanAccumulator(
    acc,
    islandMinX,
    oceanMinZ,
    islandMaxX,
    islandMinZ,
    surfaceYM,
    oceanMinX,
    oceanMinZ,
    oceanSpanX,
    oceanSpanZ,
    vertices,
  );
}

function buildIslandOceanSurface(
  source: WaterBodySource | WaterBodyAsset,
  options: WaterBodyGeometryOptions,
  rawPoints: NonNullable<WaterBodySource['spline']>['points'],
  domain: OceanDomainRect,
  surfaceYM: number,
): Result<OceanSurfaceResult, WaterError> {
  const islandRes = extractOceanIslandPolygon(source, options, rawPoints);
  if (!islandRes.ok) return islandRes;
  const island = islandRes.value;

  const accRes = triangulateOceanIslandDomain(island, domain, surfaceYM);
  if (!accRes.ok) return accRes;
  appendOceanSurroundingQuads(accRes.value, island, domain, surfaceYM);

  const meshRes = buildMeshFromAccumulator(accRes.value, false);
  if (!meshRes.ok) return meshRes;

  const clippedOceanDomains = clipGeneralPolygonDifference2D(domain.boundingRing, [
    island.islandHole,
  ]);
  const queryFootprint: GeneralPolygon2D = Object.freeze({
    outer: domain.boundingRing,
    holes: Object.freeze([island.islandHole]),
  });
  return ok({
    oceanSurfaceMesh: meshRes.value,
    queryFootprint,
    dilationSourcePolygons:
      clippedOceanDomains.length > 0 ? clippedOceanDomains : Object.freeze([queryFootprint]),
  });
}

function buildOceanDilatedInfoMesh(
  dilationSourcePolygons: readonly GeneralPolygon2D[],
  surfaceYM: number,
  affectsWaterInfo: boolean,
  shapeDilationM: number,
): {
  readonly dilatedPolygons: readonly GeneralPolygon2D[];
  readonly dilatedWaterInfoMesh?: MeshAsset;
} {
  if (!(affectsWaterInfo && shapeDilationM > 0.0 && dilationSourcePolygons.length > 0)) {
    return { dilatedPolygons: Object.freeze([]) };
  }
  // WaterBodyOceanComponent.cpp:400-419: PolygonsOffset(ShapeDilation / 2.f, { OceanPoly }, ..., 2.0)
  const offsetPolys = offsetGeneralPolygons2D(
    shapeDilationM * 0.5,
    dilationSourcePolygons,
    WATER_POLYGON_OFFSET_MITER_LIMIT,
  ).filter((poly) => centeredSignedArea2D(poly.outer) > 0.0);
  if (offsetPolys.length === 0) {
    return { dilatedPolygons: Object.freeze([]) };
  }
  const dilatedPolygons = Object.freeze(offsetPolys);
  const dilatedRes = triangulateGeneralPolygons2D(dilatedPolygons, surfaceYM);
  return {
    dilatedPolygons,
    ...(dilatedRes.ok ? { dilatedWaterInfoMesh: dilatedRes.value } : {}),
  };
}

function buildOceanCollisionGeometry(
  source: WaterBodySource | WaterBodyAsset,
  centerXZ: Vec2,
  surfaceYM: number,
  queryFootprint: GeneralPolygon2D,
): {
  readonly collisionMesh?: MeshAsset;
  readonly collisionDescriptor: WaterBodyCollisionGeometry | null;
} {
  const collisionEnabled = source.collision?.enabled !== false && source.collision?.type !== 'none';
  if (!collisionEnabled) {
    return { collisionDescriptor: null };
  }
  const colHalfXZ = source.collision?.collisionHalfExtentsM ?? [
    WATER_OCEAN_DEFAULT_COLLISION_HALF_EXTENTS_M[0],
    WATER_OCEAN_DEFAULT_COLLISION_HALF_EXTENTS_M[2],
  ];
  const colHalfHeightM =
    source.collision?.collisionHalfHeightM ?? WATER_OCEAN_DEFAULT_COLLISION_HALF_EXTENTS_M[1];
  const colHeightOffsetM = Number(source.collision?.collisionHeightOffsetM ?? 0.0);
  const minYM = surfaceYM - 2.0 * colHalfHeightM;
  const maxYM = surfaceYM + colHeightOffsetM;
  if (!(colHalfXZ[0] > 0 && colHalfXZ[1] > 0 && minYM < maxYM)) {
    return { collisionDescriptor: null };
  }
  const colOuter: readonly Vec2[] = Object.freeze([
    freezeVec2(centerXZ[0] - colHalfXZ[0], centerXZ[1] - colHalfXZ[1]),
    freezeVec2(centerXZ[0] + colHalfXZ[0], centerXZ[1] - colHalfXZ[1]),
    freezeVec2(centerXZ[0] + colHalfXZ[0], centerXZ[1] + colHalfXZ[1]),
    freezeVec2(centerXZ[0] - colHalfXZ[0], centerXZ[1] + colHalfXZ[1]),
  ]);
  const colFootprint: GeneralPolygon2D = Object.freeze({
    outer: colOuter,
    holes: queryFootprint.holes,
  });
  const colMeshRes = buildExtrudedPolygonCollisionMesh(colFootprint, minYM, maxYM);
  const collisionDescriptor = Object.freeze({
    footprint: colFootprint,
    minimumYM: minYM,
    maximumYM: maxYM,
    box: Object.freeze({
      centerM: freezeVec3(centerXZ[0], 0.5 * (minYM + maxYM), centerXZ[1]),
      halfExtentsM: freezeVec3(colHalfXZ[0], 0.5 * (maxYM - minYM), colHalfXZ[1]),
    }),
  });
  return {
    ...(colMeshRes.ok ? { collisionMesh: colMeshRes.value } : {}),
    collisionDescriptor,
  };
}

function computeOceanLocalBounds(
  oceanSurfaceMesh: MeshAsset,
  domain: OceanDomainRect,
  surfaceYM: number,
  source: WaterBodySource | WaterBodyAsset,
  options: WaterBodyGeometryOptions,
): WaterBodyBounds3D {
  // WaterBody (ocean)::CalcBounds (WaterBodyOceanComponent.cpp:512-521) + OceanHeightOffset:
  const maxWaveOffsetM = Math.max(
    0.0,
    options.maxWaveHeightM ?? source.maxWaveHeightOffsetM ?? 0.0,
  );
  const channelDepthM = Math.max(0.0, source.channelDepthM ?? 0.0);
  const posWin = meshAttributeWindow(oceanSurfaceMesh, 'position');
  const meshBounds = computePositionsBounds(
    posWin?.data ?? [],
    posWin?.stride ?? 3,
    posWin?.offset ?? 0,
  );
  return freezeBounds(
    freezeVec3(
      Math.min(domain.minX, meshBounds.minM[0]),
      surfaceYM - channelDepthM,
      Math.min(domain.minZ, meshBounds.minM[2]),
    ),
    freezeVec3(
      Math.max(domain.maxX, meshBounds.maxM[0]),
      surfaceYM + maxWaveOffsetM,
      Math.max(domain.maxZ, meshBounds.maxM[2]),
    ),
  );
}

/**
 * Implementation of WaterBody (ocean)::GenerateWaterBodyMesh + SetHeightOffset + CalcBounds
 * (WaterBodyOceanComponent.cpp:66-79, 144-452, 512-521).
 */
export function generateOceanWaterBodyGeometry(
  source: WaterBodySource | WaterBodyAsset,
  options: WaterBodyGeometryOptions = {},
): Result<WaterBodyGeometry, WaterError> {
  const oceanExtentM = source.oceanExtentM ?? WATER_OCEAN_DEFAULT_EXTENT_M;
  if (!(oceanExtentM[0] > 0.0 && oceanExtentM[1] > 0.0)) {
    return geometryFailure('positive OceanExtents');
  }

  const centerXZ =
    options.oceanCenterM ??
    ('oceanCenterM' in source && source.oceanCenterM ? source.oceanCenterM : ([0, 0] as const));
  const halfExtentX = oceanExtentM[0] * 0.5;
  const halfExtentZ = oceanExtentM[1] * 0.5;
  const minX = centerXZ[0] - halfExtentX;
  const maxX = centerXZ[0] + halfExtentX;
  const minZ = centerXZ[1] - halfExtentZ;
  const maxZ = centerXZ[1] + halfExtentZ;
  const domain: OceanDomainRect = {
    minX,
    maxX,
    minZ,
    maxZ,
    spanX: Math.max(UE_SMALL_NUMBER, maxX - minX),
    spanZ: Math.max(UE_SMALL_NUMBER, maxZ - minZ),
    boundingRing: Object.freeze([
      freezeVec2(minX, minZ),
      freezeVec2(maxX, minZ),
      freezeVec2(maxX, maxZ),
      freezeVec2(minX, maxZ),
    ]),
  };

  // WaterBodyOceanComponent.cpp:66-69: OceanHeightOffset = FMath::Max(0.0f, InHeightOffset).
  const surfaceYM = (source.baseHeightM ?? 0.0) + clampOceanHeightOffsetM(source.heightOffsetM);
  const affectsWaterInfo = source.flags?.affectsWaterInfo !== false;
  const affectsWaterMesh = source.flags?.affectsWaterMesh !== false;
  const shapeDilationM = Math.max(
    0.0,
    source.shapeDilationM ?? WATER_BODY_DEFAULT_SHAPE_DILATION_M,
  );

  const rawPoints = source.spline?.points ?? [];
  const surfaceRes =
    rawPoints.length === 0
      ? buildOpenOceanSurface(domain, surfaceYM)
      : buildIslandOceanSurface(source, options, rawPoints, domain, surfaceYM);
  if (!surfaceRes.ok) return surfaceRes;
  const { oceanSurfaceMesh, queryFootprint, dilationSourcePolygons } = surfaceRes.value;

  const { dilatedPolygons, dilatedWaterInfoMesh } = buildOceanDilatedInfoMesh(
    dilationSourcePolygons,
    surfaceYM,
    affectsWaterInfo,
    shapeDilationM,
  );
  const localBoundsM = computeOceanLocalBounds(
    oceanSurfaceMesh,
    domain,
    surfaceYM,
    source,
    options,
  );
  const { collisionMesh, collisionDescriptor } = buildOceanCollisionGeometry(
    source,
    centerXZ,
    surfaceYM,
    queryFootprint,
  );

  return ok(
    Object.freeze({
      bodyType: 'ocean',
      affectsWaterInfo,
      affectsWaterMesh,
      visibleMesh: oceanSurfaceMesh,
      riverSegments: Object.freeze([]),
      ...(affectsWaterInfo ? { waterInfoMesh: oceanSurfaceMesh } : {}),
      ...(dilatedWaterInfoMesh ? { dilatedWaterInfoMesh } : {}),
      ...(collisionMesh ? { collisionMesh } : {}),
      localBoundsM,
      queryFootprint,
      dilatedPolygons,
      collisionDescriptor,
    }),
  );
}

function extractLocalMeshPayload(mesh: MeshAsset):
  | Readonly<{
      vertices: readonly number[];
      indices: readonly number[];
      boundsM: WaterBodyBounds3D;
    }>
  | undefined {
  const posWin = meshAttributeWindow(mesh, 'position');
  const meshIndices = mesh.indices;
  if (!posWin || posWin.count === 0 || !meshIndices || meshIndices.length === 0) {
    return undefined;
  }
  const vertices: number[] = [];
  let minX = Infinity;
  let minY = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let maxZ = -Infinity;
  for (let i = 0; i < posWin.count; i++) {
    const src = posWin.offset + i * posWin.stride;
    const x = requireWaterValue(posWin.data[src]);
    const y = requireWaterValue(posWin.data[src + 1]);
    const z = requireWaterValue(posWin.data[src + 2]);
    vertices.push(x, y, z);
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (z < minZ) minZ = z;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
    if (z > maxZ) maxZ = z;
  }
  const indices: number[] = [];
  for (let i = 0; i < meshIndices.length; i++) {
    indices.push(requireWaterValue(meshIndices[i]));
  }
  return {
    vertices: Object.freeze(vertices),
    indices: Object.freeze(indices),
    boundsM: freezeBounds(freezeVec3(minX, minY, minZ), freezeVec3(maxX, maxY, maxZ)),
  };
}

const WATER_CUSTOM_DEFAULT_DEPTH_M = 1.28;

function resolveCustomPolygonDepthM(source: WaterBodySource | WaterBodyAsset): number {
  const channelDepth =
    source.channelDepthM !== undefined && source.channelDepthM > 0
      ? source.channelDepthM
      : undefined;
  const fixedDepth =
    source.fixedWaterDepthM !== undefined && source.fixedWaterDepthM > 0
      ? source.fixedWaterDepthM
      : undefined;
  return Math.max(
    UE_KINDA_SMALL_NUMBER,
    channelDepth ?? fixedDepth ?? WATER_CUSTOM_DEFAULT_DEPTH_M,
  );
}

function buildCustomPolygonCollisionFootprint(
  points: readonly (readonly [number, number])[] | undefined,
): GeneralPolygon2D | undefined {
  if (!points || points.length < 3) return undefined;
  const rawRing: Vec2[] = [];
  for (const pt of points) {
    rawRing.push(freezeVec2(requireWaterValue(pt[0]), requireWaterValue(pt[1])));
  }
  const cleanRing = stripDuplicateRingVertices(rawRing);
  if (cleanRing.length < 3) return undefined;
  return Object.freeze({
    outer: ensurePositiveRing2D(cleanRing),
    holes: Object.freeze([]),
  });
}

/**
 * Implementation of WaterBody (custom) (WaterBodyCustomComponent.h:21-25, .cpp:31-140):
 *   - EWaterBodyType::Transition: CanEverAffectWaterMesh() == false, CanEverAffectWaterInfo() == false;
 *   - NEVER fabricates waterInfoMesh or dilatedWaterInfoMesh;
 *   - Supports both WaterMeshOverride static mesh collision and authored 2D 'polygon' prism collision.
 */
export function generateCustomWaterBodyGeometry(
  source: WaterBodySource | WaterBodyAsset,
  options: WaterBodyGeometryOptions = {},
): Result<WaterBodyGeometry, WaterError> {
  const overrideMesh = options.customOverride;
  const overridePayload = overrideMesh ? extractLocalMeshPayload(overrideMesh) : undefined;
  const baseYM = source.baseHeightM ?? 0.0;
  const collisionEnabled = source.collision?.enabled !== false && source.collision?.type !== 'none';
  const isPolygonCollision = source.collision?.type === 'polygon';
  const polygonFootprint = isPolygonCollision
    ? buildCustomPolygonCollisionFootprint(source.collision?.points)
    : undefined;
  const polygonDepthM = resolveCustomPolygonDepthM(source);

  let localBoundsM: WaterBodyBounds3D;
  let queryFootprint: GeneralPolygon2D;
  if (overridePayload) {
    localBoundsM = overridePayload.boundsM;
    queryFootprint = Object.freeze({
      outer: Object.freeze([
        freezeVec2(localBoundsM.minM[0], localBoundsM.minM[2]),
        freezeVec2(localBoundsM.maxM[0], localBoundsM.minM[2]),
        freezeVec2(localBoundsM.maxM[0], localBoundsM.maxM[2]),
        freezeVec2(localBoundsM.minM[0], localBoundsM.maxM[2]),
      ]),
      holes: Object.freeze([]),
    });
  } else if (polygonFootprint) {
    const polyBounds = computePolygonsBounds2D([polygonFootprint]);
    localBoundsM = freezeBounds(
      freezeVec3(polyBounds.minX, baseYM - polygonDepthM, polyBounds.minZ),
      freezeVec3(polyBounds.maxX, baseYM, polyBounds.maxZ),
    );
    queryFootprint = polygonFootprint;
  } else {
    localBoundsM = freezeBounds(freezeVec3(0, baseYM, 0), freezeVec3(0, baseYM, 0));
    queryFootprint = Object.freeze({ outer: Object.freeze([]), holes: Object.freeze([]) });
  }

  const collisionSourceMesh = options.customCollisionMesh ?? overrideMesh;
  const collisionGuid = source.collision?.meshGuid ?? source.customMeshOverrideGuid;
  let collisionDescriptor: WaterBodyCollisionGeometry | null = null;
  if (collisionEnabled && isPolygonCollision && polygonFootprint) {
    collisionDescriptor = Object.freeze({
      footprint: polygonFootprint,
      minimumYM: baseYM - polygonDepthM,
      maximumYM: baseYM,
    });
  } else if (collisionEnabled && !isPolygonCollision && collisionSourceMesh && collisionGuid) {
    const colPayload = extractLocalMeshPayload(collisionSourceMesh);
    if (colPayload) {
      collisionDescriptor = Object.freeze({
        footprint: queryFootprint,
        minimumYM: colPayload.boundsM.minM[1],
        maximumYM: colPayload.boundsM.maxM[1],
        customMesh: Object.freeze({
          meshGuid: collisionGuid,
          vertices: colPayload.vertices,
          indices: colPayload.indices,
        }),
      });
    }
  }

  return ok(
    Object.freeze({
      bodyType: 'custom',
      affectsWaterInfo: false,
      affectsWaterMesh: false,
      ...(overrideMesh ? { visibleMesh: overrideMesh } : {}),
      riverSegments: Object.freeze([]),
      localBoundsM,
      queryFootprint,
      dilatedPolygons: Object.freeze([]),
      collisionDescriptor,
    }),
  );
}

/**
 * Dispatcher for WaterBody::GenerateWaterBodyMesh across River, Lake, Ocean, and Custom.
 */
export function buildWaterBodyGeometry(
  source: WaterBodySource | WaterBodyAsset,
  options: WaterBodyGeometryOptions = {},
): Result<WaterBodyGeometry, WaterError> {
  switch (source.type) {
    case 'river':
      return generateRiverWaterBodyGeometry(source, options);
    case 'lake':
      return generateLakeWaterBodyGeometry(source, options);
    case 'ocean':
      return generateOceanWaterBodyGeometry(source, options);
    case 'custom':
      return generateCustomWaterBodyGeometry(source, options);
  }
}

function transformBoundsByMatrix(
  localBounds: WaterBodyBounds3D,
  worldMatrixM?: readonly number[],
): WaterBodyBounds3D {
  if (!worldMatrixM || worldMatrixM.length !== 16) return localBounds;
  const [minX, minY, minZ] = localBounds.minM;
  const [maxX, maxY, maxZ] = localBounds.maxM;
  const p = projectWorldBox8Corners(worldMatrixM, minX, minY, minZ, maxX, maxY, maxZ);
  return p
    ? freezeBounds(freezeVec3(p.minX, p.minY, p.minZ), freezeVec3(p.maxX, p.maxY, p.maxZ))
    : localBounds;
}

export interface ReadonlyPositionWindow {
  readonly data: ArrayLike<number>;
  readonly offset: number;
  readonly stride: number;
  readonly count: number;
}

interface MutableBounds3D {
  minX: number;
  minY: number;
  minZ: number;
  maxX: number;
  maxY: number;
  maxZ: number;
}

function expandBoundsFromPositionWindows(
  bounds: MutableBounds3D,
  meshPositionWindows: readonly ReadonlyPositionWindow[],
): void {
  for (const win of meshPositionWindows) {
    for (let i = 0; i < win.count; i++) {
      const base = win.offset + i * win.stride;
      const x = requireWaterValue(win.data[base]);
      const y = requireWaterValue(win.data[base + 1]);
      const z = requireWaterValue(win.data[base + 2]);
      if (x < bounds.minX) bounds.minX = x;
      if (y < bounds.minY) bounds.minY = y;
      if (z < bounds.minZ) bounds.minZ = z;
      if (x > bounds.maxX) bounds.maxX = x;
      if (y > bounds.maxY) bounds.maxY = y;
      if (z > bounds.maxZ) bounds.maxZ = z;
    }
  }
}

function expandBoundsForOceanAsset(
  bounds: MutableBounds3D,
  asset: WaterBodySource | WaterBodyAsset,
  channelDepthM: number,
  wavePadM: number,
): void {
  const extentM = asset.oceanExtentM ?? WATER_OCEAN_DEFAULT_EXTENT_M;
  const centerXZ =
    'oceanCenterM' in asset && asset.oceanCenterM ? asset.oceanCenterM : ([0, 0] as const);
  const surfaceYM = (asset.baseHeightM ?? 0.0) + clampOceanHeightOffsetM(asset.heightOffsetM);
  bounds.minX = Math.min(bounds.minX, centerXZ[0] - extentM[0] * 0.5);
  bounds.maxX = Math.max(bounds.maxX, centerXZ[0] + extentM[0] * 0.5);
  bounds.minZ = Math.min(bounds.minZ, centerXZ[1] - extentM[1] * 0.5);
  bounds.maxZ = Math.max(bounds.maxZ, centerXZ[1] + extentM[1] * 0.5);
  bounds.minY = Math.min(bounds.minY, surfaceYM - channelDepthM);
  bounds.maxY = Math.max(bounds.maxY, surfaceYM + wavePadM);
}

function expandBoundsForLakeAsset(
  bounds: MutableBounds3D,
  asset: WaterBodySource | WaterBodyAsset,
  channelDepthM: number,
  wavePadM: number,
): void {
  const surfaceYM = asset.baseHeightM ?? 0.0;
  if (asset.spline && asset.spline.points.length > 0) {
    const sb = compileWaterSpline({
      points: asset.spline.points,
      closed: true,
      ...(asset.spline.metadataDefaults ? { metadataDefaults: asset.spline.metadataDefaults } : {}),
    }).calcBounds();
    bounds.minX = Math.min(bounds.minX, sb.minM[0]);
    bounds.maxX = Math.max(bounds.maxX, sb.maxM[0]);
    bounds.minZ = Math.min(bounds.minZ, sb.minM[2]);
    bounds.maxZ = Math.max(bounds.maxZ, sb.maxM[2]);
  }
  bounds.minY = Math.min(bounds.minY, surfaceYM - channelDepthM);
  bounds.maxY = Math.max(bounds.maxY, surfaceYM + wavePadM);
}

function expandBoundsForRiverAsset(
  bounds: MutableBounds3D,
  asset: WaterBodySource | WaterBodyAsset,
  channelDepthM: number,
  wavePadM: number,
): void {
  if (asset.spline && asset.spline.points.length > 0) {
    const sb = compileWaterSpline({
      points: asset.spline.points,
      closed: asset.spline.closed === true,
      ...(asset.spline.metadataDefaults ? { metadataDefaults: asset.spline.metadataDefaults } : {}),
    }).calcBounds();
    bounds.minX = Math.min(bounds.minX, sb.minM[0]);
    bounds.maxX = Math.max(bounds.maxX, sb.maxM[0]);
    bounds.minZ = Math.min(bounds.minZ, sb.minM[2]);
    bounds.maxZ = Math.max(bounds.maxZ, sb.maxM[2]);
    bounds.minY = Math.min(bounds.minY, sb.minM[1] - channelDepthM, sb.minFloorYM);
    bounds.maxY = Math.max(bounds.maxY, sb.maxM[1] + wavePadM);
  }
}

/**
 * Implementation of WaterBody::CalcBounds(LocalToWorld)
 * (WaterBodyRiverComponent.cpp:328-343, WaterBodyLakeComponent.cpp:165-176,
 *  WaterBodyOceanComponent.cpp:512-521 + SetHeightOffset:66-69, WaterBodyCustomComponent.cpp:51-58).
 */
export function waterBodyRenderBounds(
  asset: WaterBodySource | WaterBodyAsset,
  worldMatrixM?: readonly number[],
  meshPositionWindows: readonly ReadonlyPositionWindow[] = [],
  maxWaveHeightM = 0.0,
): WaterBodyBounds3D {
  const wavePadM = Math.max(0.0, maxWaveHeightM, asset.maxWaveHeightOffsetM ?? 0.0);
  const channelDepthM = Math.max(0.0, asset.channelDepthM ?? asset.collision?.channelDepthM ?? 0.0);

  const bounds: MutableBounds3D = {
    minX: Infinity,
    minY: Infinity,
    minZ: Infinity,
    maxX: -Infinity,
    maxY: -Infinity,
    maxZ: -Infinity,
  };

  expandBoundsFromPositionWindows(bounds, meshPositionWindows);

  if (asset.type === 'ocean') {
    expandBoundsForOceanAsset(bounds, asset, channelDepthM, wavePadM);
  } else if (asset.type === 'lake') {
    expandBoundsForLakeAsset(bounds, asset, channelDepthM, wavePadM);
  } else if (asset.type === 'river') {
    expandBoundsForRiverAsset(bounds, asset, channelDepthM, wavePadM);
  }

  if (!Number.isFinite(bounds.minX)) {
    const fallbackY =
      (asset.baseHeightM ?? 0.0) +
      (asset.type === 'ocean' ? clampOceanHeightOffsetM(asset.heightOffsetM) : 0.0);
    bounds.minX = 0.0;
    bounds.maxX = 0.0;
    bounds.minZ = 0.0;
    bounds.maxZ = 0.0;
    bounds.minY = fallbackY - channelDepthM;
    bounds.maxY = fallbackY + wavePadM;
  }

  return transformBoundsByMatrix(
    freezeBounds(
      freezeVec3(bounds.minX, bounds.minY, bounds.minZ),
      freezeVec3(bounds.maxX, bounds.maxY, bounds.maxZ),
    ),
    worldMatrixM,
  );
}
