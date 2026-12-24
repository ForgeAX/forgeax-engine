// Derived water sensor collision & query prism builder aligned with UE 5.8 WaterBooleanUtils.
import { mat4, quat, vec3 } from '@forgeax/engine-math';
import type {
  BodyMotion,
  DerivedPhysicsCandidateInput,
  DerivedShapeInput,
} from '@forgeax/engine-physics';
import { AssetError, err, ok, type Result } from '@forgeax/engine-types';
import cdt2d from 'cdt2d';
import {
  requireWaterValue,
  type Vec2,
  type Vec3,
  type WaterBodyAsset,
  type WaterExclusionVolumeSnapshot,
} from './contracts.js';
import {
  pointBoundsXZ,
  transformPoint,
  vecAdd,
  vecCross,
  vecDot,
  vecNormalize,
  vecScale,
  vecSub,
} from './mesh-transforms.js';
import { validateWaterRuntimeBody } from './validate.js';
import { finiteVec } from './validation-schema.js';

type ConvexFaceList = Vec3[][];
interface ClippingPlane {
  readonly normal: Vec3;
  readonly distance: number;
}

export interface WaterPhysicsCandidateInput {
  readonly entity: number;
  readonly sourceKey: string;
  readonly revision: number;
  readonly body: WaterBodyAsset;
  readonly bodyWorldMatrixM: readonly number[];
  readonly exclusionVolumes: readonly WaterExclusionVolumeSnapshot[];
  readonly borrowedBodyPose?: Pick<BodyMotion, 'position' | 'rotation'>;
}

const BOX_QUAD_FACES = [
  [0, 1, 3, 2],
  [4, 6, 7, 5],
  [0, 4, 5, 1],
  [2, 3, 7, 6],
  [0, 2, 6, 4],
  [1, 5, 7, 3],
] as const;
const BOX_CORNER_MASKS = [0, 1, 2, 3, 4, 5, 6, 7] as const;
const ZERO_VEC3: Vec3 = [0, 0, 0];

const scratchPos = vec3.create();
const scratchQuat = quat.create();
const scratchScale = vec3.create();
const scratchShear = vec3.create();
const scratchComposedMat = mat4.create();
const scratchInvertedMat = mat4.create();

function candidateFailure(expected: string, got: unknown): Result<never, AssetError> {
  return err(
    new AssetError({
      code: 'asset-parse-failed',
      expected,
      hint: 'repair or simplify the water collision source and try again',
      detail: { field: 'water-physics-candidate', got },
    }),
  );
}

const vecLength = (v: Vec3): number => Math.hypot(v[0], v[1], v[2]);
const pointsNear = (a: Vec3, b: Vec3): boolean => vecLength(vecSub(a, b)) < 1e-6;

function buildBoxCorners(minCorner: Vec3, maxCorner: Vec3): Vec3[] {
  return BOX_CORNER_MASKS.map(
    (mask): Vec3 => [
      mask & 4 ? maxCorner[0] : minCorner[0],
      mask & 2 ? maxCorner[1] : minCorner[1],
      mask & 1 ? maxCorner[2] : minCorner[2],
    ],
  );
}

function collectUniqueFaceVertices(faces: ConvexFaceList): Vec3[] {
  const unique: Vec3[] = [];
  for (const face of faces) {
    for (const vertex of face) {
      if (!unique.some((existing) => pointsNear(existing, vertex))) unique.push(vertex);
    }
  }
  return unique;
}

function hasPositiveConvexVolume(points: readonly Vec3[]): boolean {
  const origin = points[0];
  if (!origin || points.length < 4) return false;
  for (let i = 1; i < points.length - 2; i++) {
    const edgeA = vecSub(requireWaterValue(points[i]), origin);
    for (let j = i + 1; j < points.length - 1; j++) {
      const edgeB = vecSub(requireWaterValue(points[j]), origin);
      for (let k = j + 1; k < points.length; k++) {
        const edgeC = vecSub(requireWaterValue(points[k]), origin);
        if (Math.abs(vecDot(edgeA, vecCross(edgeB, edgeC))) > 1e-10) return true;
      }
    }
  }
  return false;
}

function computePointBounds(points: readonly Vec3[]): [Vec3, Vec3] {
  let minX = Infinity;
  let minY = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let maxZ = -Infinity;
  for (const [x, y, z] of points) {
    minX = Math.min(minX, x);
    minY = Math.min(minY, y);
    minZ = Math.min(minZ, z);
    maxX = Math.max(maxX, x);
    maxY = Math.max(maxY, y);
    maxZ = Math.max(maxZ, z);
  }
  return [
    [minX, minY, minZ],
    [maxX, maxY, maxZ],
  ];
}

function buildUnscaledBodyFrame(worldMatrix: readonly number[]) {
  const readAxis = (offset: number): Vec3 =>
    vecNormalize(
      [
        requireWaterValue(worldMatrix[offset]),
        requireWaterValue(worldMatrix[offset + 1]),
        requireWaterValue(worldMatrix[offset + 2]),
      ],
      1e-9,
    );
  const axisX = readAxis(0);
  const axisY = readAxis(4);
  const axisZ = readAxis(8);
  const origin: Vec3 = [
    requireWaterValue(worldMatrix[12]),
    requireWaterValue(worldMatrix[13]),
    requireWaterValue(worldMatrix[14]),
  ];
  const invertible = vecLength(axisX) > 0.5 && vecLength(axisY) > 0.5 && vecLength(axisZ) > 0.5;
  return {
    toWorld: (localPoint: Vec3): Vec3 =>
      vecAdd(
        origin,
        vecAdd(
          vecScale(axisX, localPoint[0]),
          vecAdd(vecScale(axisY, localPoint[1]), vecScale(axisZ, localPoint[2])),
        ),
      ),
    toLocal: (worldPoint: Vec3): Vec3 | undefined => {
      if (!invertible) return undefined;
      const offset = vecSub(worldPoint, origin);
      return [vecDot(offset, axisX), vecDot(offset, axisY), vecDot(offset, axisZ)];
    },
  };
}

function triangulateRingsToPrisms(
  rings: readonly (readonly Vec2[])[],
  minYM: number,
  maxYM: number,
): Vec3[][] {
  const vertices2d: [number, number][] = [];
  const constraintEdges: [number, number][] = [];
  for (const ring of rings) {
    const baseOffset = vertices2d.length;
    for (let index = 0; index < ring.length; index++) {
      const point = ring[index];
      if (!point) continue;
      vertices2d.push([point[0], point[1]]);
      constraintEdges.push([baseOffset + index, baseOffset + ((index + 1) % ring.length)]);
    }
  }
  const triangles = cdt2d(vertices2d, constraintEdges, {
    delaunay: true,
    interior: true,
    exterior: false,
  });
  return triangles.map((triangle) =>
    triangle.flatMap((vertexIndex): Vec3[] => {
      const [vx, vz] = requireWaterValue(vertices2d[vertexIndex]);
      return [
        [vx, minYM, vz],
        [vx, maxYM, vz],
      ];
    }),
  );
}

function buildLocalBoxConvex(
  minWorld: Vec3,
  maxWorld: Vec3,
  worldMatrix: readonly number[],
  bodyLabel: string,
): Result<Vec3[][], AssetError> {
  const localCorners = buildBoxCorners(minWorld, maxWorld).map(
    buildUnscaledBodyFrame(worldMatrix).toLocal,
  );
  return localCorners.every((point): point is Vec3 => point !== undefined)
    ? ok([localCorners])
    : candidateFailure(`invertible ${bodyLabel} matrix`, worldMatrix);
}

function resolveBodyConvexes(
  body: WaterBodyAsset,
  worldMatrix: readonly number[],
): Result<Vec3[][], AssetError> {
  if (!body.collision.enabled) return ok([]);
  const descriptor = body.geometrySnapshot?.collisionDescriptor;
  if (body.type === 'river') {
    const segments = descriptor?.riverSegmentConvexes;
    return segments
      ? ok(segments.flatMap((seg) => seg.map((hull) => hull.map((point): Vec3 => [...point]))))
      : candidateFailure('River convexes', body.type);
  }
  if (!descriptor) return candidateFailure('3D water collision descriptor', body.type);

  const [minX, minZ, maxX, maxZ] = pointBoundsXZ(descriptor.footprint.outer, 1);
  const { minimumYM: minY, maximumYM: maxY } = descriptor;
  if (!(maxX > minX && maxZ > minZ && maxY > minY)) {
    return candidateFailure('positive water collision bounds', descriptor);
  }
  if (body.type === 'custom') {
    const polygonPoints = body.collision.points;
    const prisms = polygonPoints ? triangulateRingsToPrisms([polygonPoints], minY, maxY) : [];
    return prisms.length > 0
      ? ok(prisms)
      : candidateFailure('Custom collision polygon prisms', polygonPoints);
  }
  if (body.type === 'ocean') {
    const worldCenter = buildUnscaledBodyFrame(worldMatrix).toWorld([
      (minX + maxX) / 2,
      (minY + maxY) / 2,
      (minZ + maxZ) / 2,
    ]);
    const halfExtents: Vec3 = [(maxX - minX) / 2, (maxY - minY) / 2, (maxZ - minZ) / 2];
    return buildLocalBoxConvex(
      vecSub(worldCenter, halfExtents),
      vecAdd(worldCenter, halfExtents),
      worldMatrix,
      'Ocean',
    );
  }
  if (descriptor.footprint.holes.length > 0) {
    const prisms = triangulateRingsToPrisms(
      [descriptor.footprint.outer, ...descriptor.footprint.holes],
      minY,
      maxY,
    );
    return prisms.length > 0
      ? ok(prisms)
      : candidateFailure('Lake collision footprint prisms', descriptor.footprint);
  }
  const [worldMin, worldMax] = computePointBounds(
    buildBoxCorners([minX, minY, minZ], [maxX, maxY, maxZ]).map((c) =>
      transformPoint(worldMatrix, c),
    ),
  );
  return buildLocalBoxConvex(worldMin, worldMax, worldMatrix, 'Lake');
}

function clipConvexByPlane(
  polyhedron: ConvexFaceList,
  plane: ClippingPlane,
  keepInsideHalfSpace: boolean,
): ConvexFaceList {
  const clippedFaces: ConvexFaceList = [];
  const capVertices: Vec3[] = [];
  const shouldKeep = (d: number): boolean => (keepInsideHalfSpace ? d <= 1e-8 : d >= -1e-8);

  for (const face of polyhedron) {
    const clippedFace: Vec3[] = [];
    for (let index = 0; index < face.length; index++) {
      const start = requireWaterValue(face[index]);
      const end = requireWaterValue(face[(index + 1) % face.length]);
      const startDistance = vecDot(plane.normal, start) - plane.distance;
      const endDistance = vecDot(plane.normal, end) - plane.distance;
      if (shouldKeep(startDistance)) clippedFace.push(start);
      if (shouldKeep(startDistance) !== shouldKeep(endDistance)) {
        const hit = vecAdd(
          start,
          vecScale(vecSub(end, start), startDistance / (startDistance - endDistance)),
        );
        clippedFace.push(hit);
        if (!capVertices.some((existing) => pointsNear(existing, hit))) capVertices.push(hit);
      }
    }
    const deduplicated = clippedFace.filter(
      (point, i) => i === 0 || !pointsNear(point, requireWaterValue(clippedFace[i - 1])),
    );
    if (
      deduplicated.length > 2 &&
      pointsNear(requireWaterValue(deduplicated[0]), requireWaterValue(deduplicated.at(-1)))
    ) {
      deduplicated.pop();
    }
    if (deduplicated.length >= 3) clippedFaces.push(deduplicated);
  }

  if (capVertices.length >= 3) {
    const centroid = vecScale(capVertices.reduce(vecAdd, ZERO_VEC3), 1 / capVertices.length);
    const referenceAxis: Vec3 = Math.abs(plane.normal[0]) < 0.8 ? [1, 0, 0] : [0, 1, 0];
    const tangentU = vecNormalize(vecCross(plane.normal, referenceAxis));
    const tangentV = vecCross(plane.normal, tangentU);
    clippedFaces.push(
      capVertices.sort((left, right) => {
        const leftOffset = vecSub(left, centroid);
        const rightOffset = vecSub(right, centroid);
        return (
          Math.atan2(vecDot(leftOffset, tangentV), vecDot(leftOffset, tangentU)) -
          Math.atan2(vecDot(rightOffset, tangentV), vecDot(rightOffset, tangentU))
        );
      }),
    );
  }
  return clippedFaces;
}

function subtractBoxFromPolyhedron(
  polyhedron: ConvexFaceList,
  exclusionPlanes: readonly ClippingPlane[],
): ConvexFaceList[] {
  let remaining = polyhedron;
  const fragments: ConvexFaceList[] = [];
  for (const plane of exclusionPlanes) {
    const outsidePiece = clipConvexByPlane(remaining, plane, false);
    if (hasPositiveConvexVolume(collectUniqueFaceVertices(outsidePiece))) {
      fragments.push(outsidePiece);
    }
    remaining = clipConvexByPlane(remaining, plane, true);
    if (!hasPositiveConvexVolume(collectUniqueFaceVertices(remaining))) break;
  }
  return fragments;
}

function subtractOceanExclusions(
  input: WaterPhysicsCandidateInput,
  initialConvexes: Vec3[][],
): Result<Vec3[][], AssetError> {
  const oceanCorners = initialConvexes[0];
  if (input.body.type !== 'ocean' || input.exclusionVolumes.length === 0 || !oceanCorners) {
    return ok(initialConvexes);
  }
  let polyhedra: ConvexFaceList[] = [
    BOX_QUAD_FACES.map((indices) => indices.map((idx) => requireWaterValue(oceanCorners[idx]))),
  ];
  const bodyFrame = buildUnscaledBodyFrame(input.bodyWorldMatrixM);
  const [oceanMin, oceanMax] = computePointBounds(oceanCorners.map(bodyFrame.toWorld));

  for (const exclusion of input.exclusionVolumes) {
    const worldExclusionCorners = buildBoxCorners(
      vecSub(exclusion.centerM, exclusion.halfExtentsM),
      vecAdd(exclusion.centerM, exclusion.halfExtentsM),
    ).map((corner) => transformPoint(exclusion.worldMatrixM, corner));
    const [exMin, exMax] = computePointBounds(worldExclusionCorners);
    if (
      oceanMin[0] > exMax[0] ||
      oceanMax[0] < exMin[0] ||
      oceanMin[1] > exMax[1] ||
      oceanMax[1] < exMin[1] ||
      oceanMin[2] > exMax[2] ||
      oceanMax[2] < exMin[2]
    ) {
      continue;
    }
    const localCorners = worldExclusionCorners.map(bodyFrame.toLocal);
    if (!localCorners.every((point): point is Vec3 => point !== undefined)) {
      return candidateFailure('invertible exclusion Body transform', input.bodyWorldMatrixM);
    }
    const center = vecScale(localCorners.reduce(vecAdd, ZERO_VEC3), 1 / localCorners.length);
    const exclusionPlanes = BOX_QUAD_FACES.map(([i0, i1, i2]): ClippingPlane => {
      const p0 = requireWaterValue(localCorners[i0]);
      const p1 = requireWaterValue(localCorners[i1]);
      const p2 = requireWaterValue(localCorners[i2]);
      const rawNormal = vecNormalize(vecCross(vecSub(p1, p0), vecSub(p2, p0)));
      const outwardNormal =
        vecDot(rawNormal, vecSub(p0, center)) < 0 ? vecScale(rawNormal, -1) : rawNormal;
      return { normal: outwardNormal, distance: vecDot(outwardNormal, p0) };
    });
    polyhedra = polyhedra.flatMap((polyhedron) =>
      subtractBoxFromPolyhedron(polyhedron, exclusionPlanes),
    );
    if (polyhedra.length > 512) {
      return candidateFailure('Ocean exclusion decomposition <= 512 pieces', polyhedra.length);
    }
  }
  return ok(polyhedra.map(collectUniqueFaceVertices));
}

function decomposeRiverMatrix(
  matrix: readonly number[],
): Result<{ sceneMatrix: readonly number[] }, AssetError> {
  const rawMatrix = new Float32Array(matrix);
  const invertible = mat4.decomposeAffine(
    scratchPos,
    scratchQuat,
    scratchScale,
    scratchShear,
    rawMatrix,
  );
  return invertible
    ? ok({ sceneMatrix: Object.freeze(Array.from(rawMatrix)) })
    : candidateFailure('finite, invertible affine River Scene matrix', matrix);
}

function resolveBorrowedPoseInverseMatrix(
  input: WaterPhysicsCandidateInput,
): Result<readonly number[] | undefined, AssetError> {
  const pose = input.borrowedBodyPose;
  if (!pose) return ok(undefined);
  if (input.body.type !== 'river') {
    return candidateFailure('borrowed pose requires River', input.body.type);
  }
  if (
    !finiteVec(pose.position, 3) ||
    !finiteVec(pose.rotation, 4) ||
    Math.abs(Math.hypot(...pose.rotation) - 1) > 1e-5
  ) {
    return candidateFailure('unit rigid pose', pose);
  }
  const affine = decomposeRiverMatrix(input.bodyWorldMatrixM);
  if (!affine.ok) return affine;
  mat4.compose(scratchComposedMat, pose.position, pose.rotation, [1, 1, 1]);
  return ok(Array.from(mat4.invert(scratchInvertedMat, scratchComposedMat)));
}

function resolveDerivedShapes(
  input: WaterPhysicsCandidateInput,
  borrowedInverseMatrix?: readonly number[],
): Result<DerivedShapeInput[], AssetError> {
  const collisionGroups = input.body.collision.collisionGroups ?? 0xffffffff;
  if (input.body.type === 'custom' && input.body.collision.type === 'custom-mesh') {
    const descriptor = input.body.geometrySnapshot?.collisionDescriptor;
    const customMesh = descriptor && 'customMesh' in descriptor ? descriptor.customMesh : undefined;
    if (!customMesh || customMesh.meshGuid !== input.body.collision.meshGuid) {
      return candidateFailure('Custom trimesh payload', input.body.collision.meshGuid);
    }
    return ok(
      input.body.collision.enabled
        ? [
            {
              kind: 'trimesh',
              id: 'water-custom-trimesh-v1',
              revision: input.revision,
              isSensor: true,
              collisionGroups,
              vertices: new Float32Array(customMesh.vertices),
              indices: new Uint32Array(customMesh.indices),
            },
          ]
        : [],
    );
  }
  const rawConvexes = resolveBodyConvexes(input.body, input.bodyWorldMatrixM);
  if (!rawConvexes.ok) return rawConvexes;
  const subtracted = subtractOceanExclusions(input, rawConvexes.value);
  if (!subtracted.ok) return subtracted;
  const validHulls = subtracted.value.filter(hasPositiveConvexVolume);
  if (validHulls.length > 512) {
    return candidateFailure('water convex collision <= 512 pieces', validHulls.length);
  }
  if (validHulls.length === 0) return ok([]);
  const projectVertex = (point: Vec3): Vec3 =>
    borrowedInverseMatrix
      ? transformPoint(borrowedInverseMatrix, transformPoint(input.bodyWorldMatrixM, point))
      : point;
  return ok([
    {
      kind: 'convex-compound',
      id: 'water-collision-v1',
      revision: input.revision,
      isSensor: true,
      collisionGroups,
      pieces: validHulls.map((hull) => new Float32Array(hull.flatMap(projectVertex))),
    },
  ]);
}

export function buildWaterPhysicsCandidateInput(
  input: WaterPhysicsCandidateInput,
): Result<DerivedPhysicsCandidateInput, AssetError> {
  const validated = validateWaterRuntimeBody(input.body);
  if (!validated.ok) {
    return candidateFailure(
      'cooked WaterBody before collision candidate generation',
      validated.error,
    );
  }
  const borrowedMatrix = resolveBorrowedPoseInverseMatrix(input);
  if (!borrowedMatrix.ok) return borrowedMatrix;
  const shapes = resolveDerivedShapes(input, borrowedMatrix.value);
  if (!shapes.ok) return shapes;
  const needsSourceTransform =
    input.body.type === 'river' && input.body.collision.enabled && !input.borrowedBodyPose;
  const sourceTransform = needsSourceTransform
    ? decomposeRiverMatrix(input.bodyWorldMatrixM)
    : ok(undefined);
  if (!sourceTransform.ok) return sourceTransform;
  return ok({
    entity: input.entity,
    sourceKey: input.sourceKey,
    revision: input.revision,
    ...(input.borrowedBodyPose ? {} : { bodyType: 'static' as const }),
    shapes: shapes.value,
    ...(sourceTransform.value ? { sourceTransform: sourceTransform.value } : {}),
  });
}

export function waterBodyQueryPrismParts(
  body: WaterBodyAsset,
): Result<readonly Float32Array[], AssetError> {
  const validated = validateWaterRuntimeBody(body);
  if (!validated.ok) {
    return candidateFailure('cooked WaterBody before query generation', validated.error);
  }
  const snapshot = body.geometrySnapshot;
  const queryFootprint = snapshot?.queryFootprint;
  if (!snapshot || !queryFootprint) return candidateFailure('Pack query footprint', body.type);
  const { minimumYM, maximumYM } = snapshot.queryVolume;
  const prisms = triangulateRingsToPrisms(
    [queryFootprint.outer, ...queryFootprint.holes],
    minimumYM,
    maximumYM,
  );
  return prisms.length > 0
    ? ok(Object.freeze(prisms.map((prism) => new Float32Array(prism.flat()))))
    : candidateFailure('non-empty query prisms', queryFootprint);
}
