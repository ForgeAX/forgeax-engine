// Pure quadtree WaterMesh builder aligned to UE 5.8 `WaterQuadTree.cpp` & `WaterMeshSceneProxy.cpp`.
import { meshFromInterleaved } from '@forgeax/engine-geometry';
import { AssetError, err, type MeshAsset, ok, type Result } from '@forgeax/engine-types';
import type { Vec2, Vec3, WaterExclusionVolumeSnapshot } from './contracts.js';
import {
  MAX_WATER_MESH_TEMPLATE_INDICES,
  MAX_WATER_MESH_TEMPLATE_VERTICES,
  MAX_WATER_MESH_TESSELLATION_FACTOR,
  MAX_WATER_MESH_TREE_NODES,
  requireWaterValue,
} from './contracts.js';
import { inverseTransformPoint } from './mesh-transforms.js';
import { edgesIntersect, ringContainsPoint } from './polygon.js';
import {
  arr,
  finite,
  finiteVec,
  hasText,
  intRange,
  nonnegative,
  openRecord,
  opt,
  positive,
  positiveVec2,
  safeInt,
  vec,
} from './validation-schema.js';
import { WATER_WAVE_LWC_TILE_LENGTH_M } from './waves.js';

export const WATER_MESH_INSTANCE_SCHEMA_VERSION = 8 as const;
export const WATER_MESH_INSTANCE_STRIDE_BYTES = 96 as const;
export const WATER_MESH_INSTANCE_LAYOUT_HASH = 'eb4baad1' as const;

export const WATER_MESH_INSTANCE_LAYOUT = Object.freeze({
  schemaVersion: WATER_MESH_INSTANCE_SCHEMA_VERSION,
  strideBytes: WATER_MESH_INSTANCE_STRIDE_BYTES,
  offsets: Object.freeze({
    originX: 0,
    originZ: 4,
    extentX: 8,
    extentZ: 12,
    waterYM: 16,
    yMinM: 20,
    yMaxM: 24,
    ownerRenderIndex: 28,
    transitionWaveIndexPlusOne: 32,
    lod0: 36,
    lod1: 40,
    lodScaleM: 44,
    materialBucket: 48,
    densityBucket: 52,
    priorityU16: 56,
    flags: 58,
    quadsPerEdge: 60,
    waveOriginOffsetX: 64,
    waveOriginOffsetZ: 68,
    coverageWordOffset: 72,
    coverageRingCount: 76,
    cameraRelativeX: 80,
    cameraRelativeZ: 84,
    maxMorphLod: 88,
    flatFarBoundaryMask: 92,
  }),
  layoutHash: WATER_MESH_INSTANCE_LAYOUT_HASH,
});

export type WaterMeshLayoutReceipt = typeof WATER_MESH_INSTANCE_LAYOUT &
  Readonly<{ byteLength: number; coverageByteLength: number }>;

const EMPTY_COVERAGE_BYTES = new Uint8Array(0);

export function createWaterMeshLayoutReceipt(
  bytes: Uint8Array,
  coverage: Uint8Array = EMPTY_COVERAGE_BYTES,
): WaterMeshLayoutReceipt {
  return Object.freeze({
    ...WATER_MESH_INSTANCE_LAYOUT,
    byteLength: bytes.byteLength,
    coverageByteLength: coverage.byteLength,
  });
}

export function isWaterMeshLayoutReceiptValid(
  receipt: WaterMeshLayoutReceipt,
  bytes: Uint8Array,
  coverage?: Uint8Array,
): boolean {
  return (
    receipt.schemaVersion === WATER_MESH_INSTANCE_SCHEMA_VERSION &&
    receipt.strideBytes === WATER_MESH_INSTANCE_STRIDE_BYTES &&
    receipt.layoutHash === WATER_MESH_INSTANCE_LAYOUT_HASH &&
    receipt.byteLength === bytes.byteLength &&
    bytes.byteLength % WATER_MESH_INSTANCE_STRIDE_BYTES === 0 &&
    (coverage === undefined || receipt.coverageByteLength === coverage.byteLength)
  );
}

export type WaterMeshPolygon = Readonly<{
  outer: readonly Vec2[];
  holes?: readonly (readonly Vec2[])[];
}>;

export type WaterMeshFrustumPlane = Readonly<{ normal: Vec3; distance: number }>;

export type WaterMeshBodyInput = Readonly<{
  guid: string;
  generation: number;
  type: 'river' | 'lake' | 'ocean' | 'custom';
  visible: boolean;
  affectsWaterMesh: boolean;
  priority: number;
  materialKey: string;
  transitionMaterials?: Readonly<Partial<Record<'lake' | 'ocean', string>>>;
  insertionOrder?: number;
  densityKey?: number;
  waveOriginXZ: Vec2;
  baseHeightM: number;
  maxWaveHeightM: number;
  worldYBounds?: readonly [number, number];
  polygon?: WaterMeshPolygon;
  polygonRings?: readonly (readonly Vec2[])[];
  exclusionVolumes?: readonly WaterExclusionVolumeSnapshot[];
}>;

export type WaterMeshBuildInput = Readonly<{
  zoneGuid: string;
  zoneGeneration: number;
  originXZ: Vec2;
  extentM: Vec2;
  tileSizeM: number;
  tessellationFactor: number;
  lodScale: number;
  far?: Readonly<{
    extentM: Vec2;
    innerBoundsXZ?: Readonly<{ minM: Vec2; maxM: Vec2 }>;
    materialKey?: string;
    ownerGuid?: string;
    waterLevelM?: number;
  }>;
  bodies: readonly WaterMeshBodyInput[];
}>;

export type WaterMeshViewInput = Readonly<{
  viewId: string;
  observerM: Vec3;
  frustumPlanes?: readonly WaterMeshFrustumPlane[];
  waterInfoBoundsXZ?: Readonly<{ minM: Vec2; maxM: Vec2 }>;
  occluded?: (bounds: Readonly<{ minM: Vec3; maxM: Vec3 }>) => boolean;
}>;

export type WaterMeshTileInstance = Readonly<{
  originXZ: Vec2;
  cameraRelativeXZ: Vec2;
  waveOriginOffsetXZ: Vec2;
  sizeM: number;
  extentXZ: Vec2;
  ownerGuid: string;
  ownerGeneration: number;
  ownerRenderIndex: number;
  transitionRenderIndex: number;
  transitionBodyGuid?: string;
  transitionBodyGeneration?: number;
  priorityU16: number;
  yMinM: number;
  yMaxM: number;
  waterYM: number;
  fullyCovered: boolean;
  materialKey: string;
  densityKey: number;
  densityIndex: number;
  lod0: number;
  lod1: number;
  maxMorphLod: number;
  lodScaleM: number;
  heightMorph01: number;
  shouldMorph: boolean;
  canMorphTwice: boolean;
  quadsPerEdge: number;
  far: boolean;
  flatFarBoundaryMask: number;
}>;

type GridTemplate = Readonly<{ mesh: MeshAsset; vertexCount: number; indexCount: number }>;

type PackedInstanceStream = Readonly<{
  instances: readonly WaterMeshTileInstance[];
  instanceBytes: Uint8Array;
  coverageBytes: Uint8Array;
  layout: WaterMeshLayoutReceipt;
}>;

export type WaterMeshOwnerDraw = GridTemplate &
  PackedInstanceStream &
  Readonly<{ drawKey: string; ownerGuid: string; ownerGeneration: number }>;

export type WaterMeshBucket = GridTemplate &
  Readonly<{
    materialKey: string;
    densityKey: number;
    densityIndex: number;
    instances: readonly WaterMeshTileInstance[];
    ownerDraws: readonly WaterMeshOwnerDraw[];
  }>;

export type WaterMeshViewReceipt = PackedInstanceStream &
  Readonly<{
    zoneGuid: string;
    zoneGeneration: number;
    viewId: string;
    treeDepth: number;
    leafCount: number;
    visibleLeafCount: number;
    selectedTileCount: number;
    farInstanceCount: number;
    buckets: readonly WaterMeshBucket[];
  }>;

type TileBoundsXZ = readonly [originX: number, originZ: number, spanX: number, spanZ: number];
type AxisAlignedBox2 = Readonly<{ min: Vec2; max: Vec2 }>;
type OverlapCoverage = 0 | 1 | 2;

type QuadTreeCandidate = Readonly<{
  body: WaterMeshBodyInput;
  order: number;
  parentPolygonFull: boolean;
}>;

type QuadTreeNode = {
  x: number;
  z: number;
  size: number;
  extentXZ: Vec2;
  depth: number;
  children?: QuadTreeNode[];
  owner?: WaterMeshBodyInput;
  transition?: WaterMeshBodyInput;
  transitionMaterialKey?: string;
  full: boolean;
};

const UNIT_GRID_TEMPLATE_POOL = new Map<number, GridTemplate>();
const UNIT_QUAD_CORNERS = [
  [0, 0],
  [1, 0],
  [1, 1],
  [0, 1],
] as const;

const meshInvalidError = (expected: string, got: unknown): Result<never, AssetError> =>
  err(
    new AssetError({
      code: 'asset-invalid-value',
      expected,
      hint: 'repair WaterZone mesh inputs',
      detail: { field: 'water-mesh', got },
    }),
  );

const resolveBodyYBounds = (body: WaterMeshBodyInput): readonly [number, number] =>
  body.worldYBounds ?? [
    body.baseHeightM - body.maxWaveHeightM,
    body.baseHeightM + body.maxWaveHeightM,
  ];

const quadsPerEdgeForDensity = (
  tessellationFactor: number,
  densityIndex: number,
  far: boolean,
): number => (far ? 1 : Math.max(2, 2 ** Math.max(0, tessellationFactor - densityIndex)));

const pointInBoundsXZ = (point: Vec2, [originX, originZ, spanX, spanZ]: TileBoundsXZ): boolean =>
  point[0] >= originX &&
  point[0] <= originX + spanX &&
  point[1] >= originZ &&
  point[1] <= originZ + spanZ;

const polygonContainsPoint = (polygon: WaterMeshPolygon, point: Vec2): boolean =>
  ringContainsPoint(polygon.outer, point) &&
  !(polygon.holes ?? []).some((hole) => ringContainsPoint(hole, point));

const tileCornerPoints = ([originX, originZ, spanX, spanZ]: TileBoundsXZ): readonly Vec2[] =>
  UNIT_QUAD_CORNERS.map(([u, v]) => [originX + u * spanX, originZ + v * spanZ]);

const distanceToBox2D = (
  observerX: number,
  observerZ: number,
  originX: number,
  originZ: number,
  spanX: number,
  spanZ: number,
): number =>
  Math.hypot(
    Math.max(originX - observerX, 0, observerX - originX - spanX),
    Math.max(originZ - observerZ, 0, observerZ - originZ - spanZ),
  );

const computeEffectivePriority = (body: WaterMeshBodyInput): number =>
  body.priority +
  (body.type === 'river' && (body.transitionMaterials?.lake || body.transitionMaterials?.ocean)
    ? 16384
    : 0);

const wrapWaveOffsetLwc = (offsetM: number): number =>
  offsetM -
  Math.floor((offsetM + WATER_WAVE_LWC_TILE_LENGTH_M * 0.5) / WATER_WAVE_LWC_TILE_LENGTH_M) *
    WATER_WAVE_LWC_TILE_LENGTH_M;

function groupItemsByKey<T>(items: readonly T[], keyOf: (item: T) => string): T[][] {
  const grouped = new Map<string, T[]>();
  for (const item of items) {
    const key = keyOf(item);
    const bucket = grouped.get(key);
    if (bucket) bucket.push(item);
    else grouped.set(key, [item]);
  }
  return [...grouped.values()];
}

function ringIntersectsTileEdges(ring: readonly Vec2[], corners: readonly Vec2[]): boolean {
  for (let i = 0; i < ring.length; i++) {
    const edgeStart = requireWaterValue(ring[i]);
    const edgeEnd = requireWaterValue(ring[(i + 1) % ring.length]);
    for (let corner = 0; corner < 4; corner++) {
      const boxStart = requireWaterValue(corners[corner]);
      const boxEnd = requireWaterValue(corners[(corner + 1) % 4]);
      if (edgesIntersect(edgeStart, edgeEnd, boxStart, boxEnd, 1e-9)) return true;
    }
  }
  return false;
}

function evaluatePolygonBoxCoverage(
  polygon: WaterMeshPolygon,
  bounds: TileBoundsXZ,
): OverlapCoverage {
  const holes = polygon.holes ?? [];
  const allRings = [polygon.outer, ...holes];
  const outerCorners = tileCornerPoints(bounds);
  const allCornersInside =
    outerCorners.every((corner) => polygonContainsPoint(polygon, corner)) &&
    !holes.some((hole) => hole.some((vertex) => pointInBoundsXZ(vertex, bounds)));
  if (allCornersInside && !allRings.some((ring) => ringIntersectsTileEdges(ring, outerCorners))) {
    return 2;
  }

  const eps = Math.min(1e-7, bounds[2] * 0.01, bounds[3] * 0.01);
  const shrunk: TileBoundsXZ = [
    bounds[0] + eps,
    bounds[1] + eps,
    bounds[2] - 2 * eps,
    bounds[3] - 2 * eps,
  ];
  const shrunkCorners = tileCornerPoints(shrunk);
  const intersects =
    shrunkCorners.some((corner) => polygonContainsPoint(polygon, corner)) ||
    allRings.some(
      (ring) =>
        ring.some((vertex) => pointInBoundsXZ(vertex, shrunk)) ||
        ringIntersectsTileEdges(ring, shrunkCorners),
    );
  return intersects ? 1 : 0;
}

/**
 * 3D OBB local-space separating-axis & containment check aligned to `AWaterBodyExclusionVolume`:
 * 0 = disjoint, 1 = partial overlap, 2 = tile completely swallowed in 3D.
 */
function evaluateExclusionBoxOverlap(
  volume: WaterExclusionVolumeSnapshot,
  [originX, originZ, spanX, spanZ]: TileBoundsXZ,
  yMinM: number,
  yMaxM: number,
): OverlapCoverage {
  const matrix = volume.worldMatrixM;
  const centerWorld: Vec3 = [originX + spanX * 0.5, (yMinM + yMaxM) * 0.5, originZ + spanZ * 0.5];
  const localCenter = inverseTransformPoint(matrix, centerWorld);
  const localAxisX = inverseTransformPoint(matrix, [
    centerWorld[0] + spanX * 0.5,
    centerWorld[1],
    centerWorld[2],
  ]);
  const localAxisY = inverseTransformPoint(matrix, [
    centerWorld[0],
    centerWorld[1] + (yMaxM - yMinM) * 0.5,
    centerWorld[2],
  ]);
  const localAxisZ = inverseTransformPoint(matrix, [
    centerWorld[0],
    centerWorld[1],
    centerWorld[2] + spanZ * 0.5,
  ]);
  if (!localCenter || !localAxisX || !localAxisY || !localAxisZ) return 0;

  let completelySwallowed = true;
  for (const axis of [0, 1, 2] as const) {
    const centerDistance = Math.abs(localCenter[axis] - volume.centerM[axis]);
    const projectedRadius =
      Math.abs(localAxisX[axis] - localCenter[axis]) +
      Math.abs(localAxisY[axis] - localCenter[axis]) +
      Math.abs(localAxisZ[axis] - localCenter[axis]);
    const halfExtent = volume.halfExtentsM[axis] + 1e-6;
    if (centerDistance - projectedRadius > halfExtent) return 0;
    if (centerDistance + projectedRadius > halfExtent) completelySwallowed = false;
  }
  return completelySwallowed ? 2 : 1;
}

function evaluateCandidateCoverage(
  candidate: QuadTreeCandidate,
  bounds: TileBoundsXZ,
): { readonly coverage: OverlapCoverage; readonly polygonFull: boolean } {
  const { body } = candidate;
  let partiallyExcluded = false;
  if (body.exclusionVolumes && body.exclusionVolumes.length > 0) {
    const [yMinM, yMaxM] = resolveBodyYBounds(body);
    for (const volume of body.exclusionVolumes) {
      const relation = evaluateExclusionBoxOverlap(volume, bounds, yMinM, yMaxM);
      if (relation === 2) return { coverage: 0, polygonFull: false };
      if (relation === 1) partiallyExcluded = true;
    }
  }

  if (body.polygonRings) {
    const hitsAnyRing = body.polygonRings.some(
      (outer) => evaluatePolygonBoxCoverage({ outer }, bounds) > 0,
    );
    return { coverage: hitsAnyRing ? 1 : 0, polygonFull: false };
  }

  let polygonCoverage: OverlapCoverage = 0;
  if (candidate.parentPolygonFull || (!body.polygon && body.type === 'ocean')) {
    polygonCoverage = 2;
  } else if (body.polygon) {
    polygonCoverage = evaluatePolygonBoxCoverage(body.polygon, bounds);
  }

  const polygonFull = polygonCoverage === 2;
  return { coverage: polygonFull && partiallyExcluded ? 1 : polygonCoverage, polygonFull };
}

function collapseOrAssignQuadTreeChildren(
  node: QuadTreeNode,
  childNodes: readonly QuadTreeNode[],
): void {
  const first = childNodes[0];
  if (
    !first?.owner ||
    !childNodes.every(
      (child) =>
        child.full &&
        child.owner === first.owner &&
        child.transition === first.transition &&
        child.transitionMaterialKey === first.transitionMaterialKey,
    )
  ) {
    node.children = [...childNodes];
    return;
  }
  node.owner = first.owner;
  if (first.transition) node.transition = first.transition;
  else delete node.transition;
  if (first.transitionMaterialKey) node.transitionMaterialKey = first.transitionMaterialKey;
  else delete node.transitionMaterialKey;
  node.full = true;
}

function buildQuadTreeNode(
  candidates: readonly QuadTreeCandidate[],
  treeBounds: AxisAlignedBox2,
  maxDepth: number,
  originX: number,
  originZ: number,
  size: number,
  depth: number,
): QuadTreeNode {
  const spanX = Math.max(0, Math.min(originX + size, treeBounds.max[0]) - originX);
  const spanZ = Math.max(0, Math.min(originZ + size, treeBounds.max[1]) - originZ);
  const node: QuadTreeNode = {
    x: originX,
    z: originZ,
    size,
    extentXZ: [spanX, spanZ],
    depth,
    full: false,
  };
  if (spanX <= 0 || spanZ <= 0 || candidates.length === 0) return node;

  const tileBounds: TileBoundsXZ = [originX, originZ, spanX, spanZ];
  const overlapping: {
    body: WaterMeshBodyInput;
    coverage: 1 | 2;
    order: number;
    polygonFull: boolean;
  }[] = [];
  for (const candidate of candidates) {
    const { coverage, polygonFull } = evaluateCandidateCoverage(candidate, tileBounds);
    if (coverage !== 0) {
      overlapping.push({ body: candidate.body, coverage, order: candidate.order, polygonFull });
    }
  }
  if (overlapping.length === 0) return node;

  overlapping.sort(
    (left, right) =>
      computeEffectivePriority(right.body) - computeEffectivePriority(left.body) ||
      right.order - left.order,
  );
  const primary = requireWaterValue(overlapping[0]);
  const transitionKeyFor = (target: WaterMeshBodyInput) =>
    target.type === 'lake' || target.type === 'ocean'
      ? primary.body.transitionMaterials?.[target.type]
      : undefined;
  const transitionCandidate =
    primary.body.type === 'river'
      ? overlapping.find((entry) => transitionKeyFor(entry.body) !== undefined)
      : undefined;

  node.owner = primary.body;
  if (transitionCandidate) {
    node.transition = transitionCandidate.body;
    const transitionKey = transitionKeyFor(transitionCandidate.body);
    if (transitionKey) node.transitionMaterialKey = transitionKey;
  }

  node.full =
    primary.coverage === 2 &&
    (primary.body.type !== 'river' ||
      transitionCandidate?.coverage === 2 ||
      !overlapping.some((entry) => transitionKeyFor(entry.body) !== undefined));

  if (depth < maxDepth && !node.full) {
    const childCandidates: QuadTreeCandidate[] = overlapping.map((entry) => ({
      body: entry.body,
      order: entry.order,
      parentPolygonFull: entry.polygonFull,
    }));
    const halfSize = size * 0.5;
    const childNodes = [0, 1, 2, 3].map((quadrant) =>
      buildQuadTreeNode(
        childCandidates,
        treeBounds,
        maxDepth,
        originX + (quadrant & 1) * halfSize,
        originZ + (quadrant >> 1) * halfSize,
        halfSize,
        depth + 1,
      ),
    );
    collapseOrAssignQuadTreeChildren(node, childNodes);
  }
  return node;
}

function sampleTileBaseHeightAtLocation(
  node: QuadTreeNode | undefined,
  worldX: number,
  worldZ: number,
): number | undefined {
  if (
    !node?.owner ||
    !pointInBoundsXZ([worldX, worldZ], [node.x, node.z, node.extentXZ[0], node.extentXZ[1]])
  ) {
    return undefined;
  }
  if (!node.children) return (node.transition ?? node.owner).baseHeightM;
  for (const child of node.children) {
    const sampled = sampleTileBaseHeightAtLocation(child, worldX, worldZ);
    if (sampled !== undefined) return sampled;
  }
  return undefined;
}

function resolveNodeYBounds(node: QuadTreeNode): readonly [number, number] {
  const ownerBounds = resolveBodyYBounds(requireWaterValue(node.owner));
  if (!node.transition) return ownerBounds;
  const transitionBounds = resolveBodyYBounds(node.transition);
  return [
    Math.min(ownerBounds[0], transitionBounds[0]),
    Math.max(ownerBounds[1], transitionBounds[1]),
  ];
}

function nodeIntersectsView(view: WaterMeshViewInput, node: QuadTreeNode): boolean {
  if (!node.owner) return false;
  const infoBounds = view.waterInfoBoundsXZ;
  if (
    infoBounds &&
    (node.x + node.size < infoBounds.minM[0] ||
      node.x > infoBounds.maxM[0] ||
      node.z + node.size < infoBounds.minM[1] ||
      node.z > infoBounds.maxM[1])
  ) {
    return false;
  }
  const [yMin, yMax] = resolveNodeYBounds(node);
  const worldBounds: { readonly minM: Vec3; readonly maxM: Vec3 } = {
    minM: [node.x, yMin, node.z],
    maxM: [node.x + node.size, yMax, node.z + node.size],
  };
  const frustumCulled = view.frustumPlanes?.some(
    ({ normal: [nx, ny, nz], distance }) =>
      nx * (nx >= 0 ? worldBounds.maxM[0] : worldBounds.minM[0]) +
        ny * (ny >= 0 ? worldBounds.maxM[1] : worldBounds.minM[1]) +
        nz * (nz >= 0 ? worldBounds.maxM[2] : worldBounds.minM[2]) +
        distance <
      0,
  );
  return !frustumCulled && !view.occluded?.(worldBounds);
}

export function waterMeshFlatFarBoundaryMask(
  instances: readonly WaterMeshTileInstance[],
  ownerGuid: string,
  ownerGeneration: number,
  waterYM: number,
  nearBounds: Readonly<{ minM: Vec2; maxM: Vec2 }>,
): number {
  let boundaryMask = 0;
  for (const tile of instances) {
    if (
      !tile.far ||
      tile.ownerGuid !== ownerGuid ||
      tile.ownerGeneration !== ownerGeneration ||
      Math.fround(tile.waterYM) !== Math.fround(waterYM)
    ) {
      continue;
    }
    for (const axis of [0, 1] as const) {
      const ortho = 1 - axis;
      if (
        (tile.originXZ[ortho] ?? 0) > (nearBounds.minM[ortho] ?? 0) ||
        (tile.originXZ[ortho] ?? 0) + (tile.extentXZ[ortho] ?? 0) < (nearBounds.maxM[ortho] ?? 0)
      ) {
        continue;
      }
      if (
        Math.fround(tile.originXZ[axis] + tile.extentXZ[axis]) ===
        Math.fround(nearBounds.minM[axis])
      ) {
        boundaryMask |= 1 << (axis * 2);
      }
      if (Math.fround(tile.originXZ[axis]) === Math.fround(nearBounds.maxM[axis])) {
        boundaryMask |= 2 << (axis * 2);
      }
    }
  }
  return boundaryMask;
}

/**
 * Pool unit `[0, 1]^2` planar grid meshes by `quadsPerEdge` (aligned to UE 5.8 `FWaterMeshSceneProxy`
 * static density buckets in `WaterMeshSceneProxy.cpp:176-255`).
 */
export function waterMeshGridTemplate(
  tessellationFactor: number,
  densityIndex: number,
  far: boolean,
): Result<GridTemplate, AssetError> {
  const quadsPerEdge = quadsPerEdgeForDensity(tessellationFactor, densityIndex, far);
  const cached = UNIT_GRID_TEMPLATE_POOL.get(quadsPerEdge);
  if (cached) return ok(cached);

  const vertexCount = (quadsPerEdge + 1) ** 2;
  const indexCount = quadsPerEdge ** 2 * 6;
  if (
    !safeInt(1, MAX_WATER_MESH_TEMPLATE_VERTICES)(vertexCount) ||
    !safeInt(1, MAX_WATER_MESH_TEMPLATE_INDICES)(indexCount)
  ) {
    return meshInvalidError('WaterMesh grid template within vertex/index budget', { quadsPerEdge });
  }

  const interleavedVertices = new Float32Array(vertexCount * 8);
  const triangleIndices = new Uint32Array(indexCount);
  let floatOffset = 0;
  for (let row = 0; row <= quadsPerEdge; row++) {
    const vCoord = row / quadsPerEdge;
    for (let col = 0; col <= quadsPerEdge; col++) {
      const uCoord = col / quadsPerEdge;
      interleavedVertices.set([uCoord, 0, vCoord, 0, 1, 0, uCoord, vCoord], floatOffset);
      floatOffset += 8;
    }
  }

  let indexOffset = 0;
  for (let row = 0; row < quadsPerEdge; row++) {
    for (let col = 0; col < quadsPerEdge; col++) {
      const topLeft = row * (quadsPerEdge + 1) + col;
      const bottomLeft = topLeft + quadsPerEdge + 1;
      triangleIndices.set(
        [topLeft, bottomLeft, topLeft + 1, topLeft + 1, bottomLeft, bottomLeft + 1],
        indexOffset,
      );
      indexOffset += 6;
    }
  }

  const builtMesh = meshFromInterleaved(interleavedVertices, triangleIndices);
  if (!builtMesh.ok) return builtMesh;
  const template = Object.freeze({ mesh: builtMesh.value, vertexCount, indexCount });
  UNIT_GRID_TEMPLATE_POOL.set(quadsPerEdge, template);
  return ok(template);
}

function serializeInstances(instances: readonly WaterMeshTileInstance[]): PackedInstanceStream {
  const materialIndexByKey = new Map(
    [...new Set(instances.map((tile) => tile.materialKey))].sort().map((key, i) => [key, i]),
  );
  const densityIndexByKey = new Map(
    [...new Set(instances.map((tile) => tile.densityKey))]
      .sort((left, right) => left - right)
      .map((key, i) => [key, i]),
  );

  const instanceBytes = new Uint8Array(instances.length * WATER_MESH_INSTANCE_STRIDE_BYTES);
  const floatWords = new Float32Array(instanceBytes.buffer);
  const uintWords = new Uint32Array(instanceBytes.buffer);
  const dataView = new DataView(instanceBytes.buffer);

  for (let i = 0; i < instances.length; i++) {
    const tile = requireWaterValue(instances[i]);
    const wordOffset = i * 24;
    const packedFlags =
      (tile.far ? 1 : 0) |
      (tile.shouldMorph ? 2 : 0) |
      (tile.canMorphTwice ? 4 : 0) |
      (Math.round(tile.heightMorph01 * 8191) << 3);

    floatWords.set([...tile.originXZ, ...tile.extentXZ], wordOffset);
    floatWords.set([tile.waterYM, tile.yMinM, tile.yMaxM], wordOffset + 4);
    uintWords.set(
      [tile.ownerRenderIndex, tile.transitionRenderIndex, tile.lod0, tile.lod1],
      wordOffset + 7,
    );
    floatWords[wordOffset + 11] = tile.lodScaleM;
    uintWords.set(
      [materialIndexByKey.get(tile.materialKey) ?? 0, densityIndexByKey.get(tile.densityKey) ?? 0],
      wordOffset + 12,
    );
    dataView.setUint16(wordOffset * 4 + 56, tile.priorityU16, true);
    dataView.setUint16(wordOffset * 4 + 58, packedFlags, true);
    uintWords[wordOffset + 15] = tile.quadsPerEdge;
    floatWords.set(tile.waveOriginOffsetXZ, wordOffset + 16);
    floatWords.set(tile.cameraRelativeXZ, wordOffset + 20);
    uintWords.set([tile.maxMorphLod, tile.flatFarBoundaryMask], wordOffset + 22);
  }

  return {
    instances,
    instanceBytes,
    coverageBytes: EMPTY_COVERAGE_BYTES,
    layout: createWaterMeshLayoutReceipt(instanceBytes),
  };
}

function buildOwnerBuckets(
  selectedTiles: readonly WaterMeshTileInstance[],
  tessellationFactor: number,
): Result<WaterMeshBucket[], AssetError> {
  const buckets: WaterMeshBucket[] = [];
  const groupedBuckets = groupItemsByKey(
    selectedTiles,
    (tile) =>
      `${tile.materialKey}\u0000${tile.densityKey}\u0000${tile.densityIndex}\u0000${tile.far}`,
  );

  for (const bucketTiles of groupedBuckets) {
    const sampleTile = requireWaterValue(bucketTiles[0]);
    const templateRes = waterMeshGridTemplate(
      tessellationFactor,
      sampleTile.densityIndex,
      sampleTile.far,
    );
    if (!templateRes.ok) return templateRes;

    const instances = Object.freeze(bucketTiles);
    const ownerDraws = groupItemsByKey(
      instances,
      (tile) => `${tile.ownerGuid}\u0000${tile.ownerGeneration}`,
    )
      .map((ownerInstances) => {
        const first = requireWaterValue(ownerInstances[0]);
        return Object.freeze({
          drawKey: JSON.stringify([
            first.ownerGuid,
            first.ownerGeneration,
            first.materialKey,
            first.densityKey,
            first.densityIndex,
            first.far,
          ]),
          ownerGuid: first.ownerGuid,
          ownerGeneration: first.ownerGeneration,
          ...serializeInstances(Object.freeze(ownerInstances)),
          ...templateRes.value,
        });
      })
      .sort(
        (left, right) =>
          left.ownerGuid.localeCompare(right.ownerGuid) ||
          left.ownerGeneration - right.ownerGeneration,
      );

    buckets.push(
      Object.freeze({
        materialKey: sampleTile.materialKey,
        densityKey: sampleTile.densityKey,
        densityIndex: sampleTile.densityIndex,
        instances,
        ...templateRes.value,
        ownerDraws: Object.freeze(ownerDraws),
      }),
    );
  }

  buckets.sort(
    (left, right) =>
      left.materialKey.localeCompare(right.materialKey) ||
      left.densityKey - right.densityKey ||
      left.densityIndex - right.densityIndex,
  );
  return ok(buckets);
}

const ring2Schema = arr(vec(2), 3);
const bodyInputSchema = openRecord(
  {
    guid: hasText,
    generation: (value) => typeof value === 'number' && Number.isInteger(value),
    priority: intRange(-8192, 8191),
    insertionOrder: opt(safeInt(0)),
    waveOriginXZ: vec(2),
    baseHeightM: finite,
    maxWaveHeightM: nonnegative,
    materialKey: hasText,
    worldYBounds: opt((value) => finiteVec(value, 2) && (value[0] ?? 0) <= (value[1] ?? 0)),
    polygon: opt(openRecord({ outer: ring2Schema, holes: opt(arr(ring2Schema)) })),
    polygonRings: opt(arr(ring2Schema, 1)),
  },
  (body) =>
    (body.type !== 'river' || body.polygon !== undefined) &&
    (body.polygonRings === undefined || (body.type === 'custom' && body.polygon === undefined)),
);

const farInputSchema = opt(
  openRecord(
    { extentM: positiveVec2, waterLevelM: opt(finite) },
    (far) =>
      (far.ownerGuid === undefined) === (far.waterLevelM === undefined) && far.ownerGuid !== '',
  ),
);

const buildHeaderSchema = openRecord({
  zoneGuid: hasText,
  zoneGeneration: (value) => typeof value === 'number' && Number.isInteger(value) && value >= 0,
  originXZ: vec(2),
  extentM: positiveVec2,
  tileSizeM: positive,
  tessellationFactor: intRange(0, MAX_WATER_MESH_TESSELLATION_FACTOR),
  lodScale: finite,
});

/**
 * 4-neighborhood bilinear water height interpolation at observer XZ, aligned to UE 5.8
 * `FWaterQuadTree::QueryInterpolatedTileBaseHeightAtLocation` (`WaterQuadTree.cpp:826-861`).
 */
function queryInterpolatedBaseWaterY(
  root: QuadTreeNode | undefined,
  treeBounds: AxisAlignedBox2,
  leafSizeM: number,
  observerXZ: Vec2,
  activeBodies: readonly WaterMeshBodyInput[],
): number {
  if (!root?.owner || activeBodies.length === 0) return 0;
  const halfLeafM = leafSizeM * 0.5;
  const clampedX = Math.max(
    treeBounds.min[0] + halfLeafM,
    Math.min(treeBounds.max[0] - halfLeafM, observerXZ[0]),
  );
  const clampedZ = Math.max(
    treeBounds.min[1] + halfLeafM,
    Math.min(treeBounds.max[1] - halfLeafM, observerXZ[1]),
  );
  const gridX = (clampedX - (treeBounds.min[0] - halfLeafM)) / leafSizeM;
  const gridZ = (clampedZ - (treeBounds.min[1] - halfLeafM)) / leafSizeM;
  const indexX = Math.floor(gridX);
  const indexZ = Math.floor(gridZ);
  const fracX = gridX - indexX;
  const fracZ = gridZ - indexZ;

  const baseSampleX = treeBounds.min[0] + (indexX - 0.5) * leafSizeM;
  const baseSampleZ = treeBounds.min[1] + (indexZ - 0.5) * leafSizeM;
  const weights = [
    (1 - fracX) * (1 - fracZ),
    fracX * (1 - fracZ),
    (1 - fracX) * fracZ,
    fracX * fracZ,
  ];

  let weightedHeightSum = 0;
  let weightSum = 0;
  let validHeightSum = 0;
  let validCount = 0;

  for (let i = 0; i < 4; i++) {
    const sampleX = baseSampleX + (i & 1) * leafSizeM;
    const sampleZ = baseSampleZ + (i >> 1) * leafSizeM;
    const height = sampleTileBaseHeightAtLocation(root, sampleX, sampleZ);
    if (height === undefined) continue;
    const weight = weights[i] ?? 0;
    weightSum += weight;
    weightedHeightSum += weight * height;
    validHeightSum += height;
    validCount++;
  }

  if (weightSum > 0) return weightedHeightSum / weightSum;
  if (validCount > 0) return validHeightSum / validCount;
  return activeBodies[0]?.baseHeightM ?? 0;
}

function prepareBuildEnvironment(
  input: WaterMeshBuildInput,
  view: WaterMeshViewInput,
  state: { root?: QuadTreeNode },
) {
  if (
    !buildHeaderSchema(input) ||
    !finiteVec(view.observerM, 3) ||
    !farInputSchema(input.far) ||
    !input.bodies.every(bodyInputSchema)
  ) {
    return meshInvalidError('valid WaterMesh Zone, view, far, and body inputs', {
      zoneGuid: input.zoneGuid,
    });
  }

  const tileSizeM = input.tileSizeM;
  const lodScaleM = tileSizeM * Math.max(input.lodScale, 0.5);
  const requestedTilesX = Math.ceil(input.extentM[0] / tileSizeM);
  const requestedTilesZ = Math.ceil(input.extentM[1] / tileSizeM);
  const atLeastOne = safeInt(1);
  if (!positive(lodScaleM) || !atLeastOne(requestedTilesX) || !atLeastOne(requestedTilesZ)) {
    return meshInvalidError('WaterMesh tile counts within budget', {
      requestedTilesX,
      requestedTilesZ,
    });
  }

  const halfTilesX = 2 ** Math.ceil(Math.log2(Math.max(1, requestedTilesX / 2)));
  const halfTilesZ = 2 ** Math.ceil(Math.log2(Math.max(1, requestedTilesZ / 2)));
  const gridDimension = Math.max(halfTilesX, halfTilesZ) * 2;
  const treeDepth = Math.log2(gridDimension);
  const worldSpanM = gridDimension * tileSizeM;
  const worstCaseNodeCount = (4 ** (treeDepth + 1) - 1) / 3;
  if (
    !atLeastOne(gridDimension) ||
    !safeInt(1, MAX_WATER_MESH_TREE_NODES)(worstCaseNodeCount) ||
    !finite(worldSpanM)
  ) {
    return meshInvalidError(
      `WaterMesh quadtree within ${MAX_WATER_MESH_TREE_NODES} worst-case nodes`,
      { gridDimension, treeDepth },
    );
  }

  const zoneBounds: AxisAlignedBox2 = {
    min: input.originXZ,
    max: [input.originXZ[0] + input.extentM[0], input.originXZ[1] + input.extentM[1]],
  };
  const snappedCenterX =
    Math.round((input.originXZ[0] + input.extentM[0] * 0.5) / tileSizeM) * tileSizeM;
  const snappedCenterZ =
    Math.round((input.originXZ[1] + input.extentM[1] * 0.5) / tileSizeM) * tileSizeM;
  const treeBounds: AxisAlignedBox2 = {
    min: [snappedCenterX - halfTilesX * tileSizeM, snappedCenterZ - halfTilesZ * tileSizeM],
    max: [snappedCenterX + halfTilesX * tileSizeM, snappedCenterZ + halfTilesZ * tileSizeM],
  };
  if (
    !finiteVec(zoneBounds.max, 2) ||
    !finiteVec(treeBounds.min, 2) ||
    !finiteVec(treeBounds.max, 2)
  ) {
    return meshInvalidError('finite WaterMesh quadtree world extent', {
      gridDimension,
      worldSpanM,
    });
  }

  const activeBodies = input.bodies.filter((body) => body.visible && body.affectsWaterMesh);
  const renderIndices = new Map(
    [...new Set(activeBodies.map((body) => body.guid))].sort().map((guid, i) => [guid, i + 1]),
  );

  if (!state.root) {
    const rootCandidates: QuadTreeCandidate[] = activeBodies.map((body, i) => ({
      body,
      order: body.insertionOrder ?? i,
      parentPolygonFull: false,
    }));
    state.root = buildQuadTreeNode(
      rootCandidates,
      treeBounds,
      treeDepth,
      treeBounds.min[0],
      treeBounds.min[1],
      worldSpanM,
      0,
    );
  }

  const baseWaterY = queryInterpolatedBaseWaterY(
    state.root,
    treeBounds,
    tileSizeM,
    [view.observerM[0], view.observerM[2]],
    activeBodies,
  );
  const maxLod = Math.min(treeDepth, Math.max(0, input.tessellationFactor - 1));
  return ok({
    input,
    view,
    activeBodies,
    zoneBounds,
    treeBounds,
    lodScaleM,
    treeDepth,
    maxLod,
    baseWaterY,
    renderIndices,
  });
}

type BuildEnvironment =
  ReturnType<typeof prepareBuildEnvironment> extends Result<infer T, unknown> ? T : never;

function selectNodeLod(node: QuadTreeNode, env: BuildEnvironment) {
  const [observerX, observerY, observerZ] = env.view.observerM;
  const { lodScaleM, maxLod, treeDepth, treeBounds } = env;
  const leafSizeM = env.input.tileSizeM;
  const normalizedHeightDist =
    Math.max(Math.abs(observerY - env.baseWaterY) / lodScaleM - 2, 0) * 2;
  const heightLod =
    normalizedHeightDist <= 0 ? 0 : Math.max(0, Math.min(maxLod, Math.log2(normalizedHeightDist)));

  const normalizedDist2D =
    distanceToBox2D(observerX, observerZ, node.x, node.z, node.size, node.size) / lodScaleM;
  let logicalLod = maxLod;
  for (
    let level = Math.max(treeDepth - node.depth, Math.floor(heightLod));
    level <= maxLod;
    level++
  ) {
    const levelSizeM = leafSizeM * 2 ** level;
    const alignedX =
      treeBounds.min[0] + Math.floor((node.x - treeBounds.min[0]) / levelSizeM) * levelSizeM;
    const alignedZ =
      treeBounds.min[1] + Math.floor((node.z - treeBounds.min[1]) / levelSizeM) * levelSizeM;
    if (
      distanceToBox2D(observerX, observerZ, alignedX, alignedZ, levelSizeM, levelSizeM) <=
      2 ** (level + 1) * lodScaleM
    ) {
      logicalLod = level;
      break;
    }
  }

  const continuousDistLod = normalizedDist2D <= 1 ? 0 : Math.log2(normalizedDist2D);
  return {
    continuousLod: Math.min(maxLod, Math.max(heightLod, continuousDistLod)),
    logicalLod,
    heightLod,
  };
}

function createTileInstance(
  env: BuildEnvironment,
  node: QuadTreeNode,
  options: {
    lod: number;
    materialKey: string;
    far: boolean;
    heightMorph01?: number;
    overrideWaterYM?: number | undefined;
  },
): WaterMeshTileInstance {
  const owner = requireWaterValue(node.owner);
  const transitionBody = options.far ? undefined : node.transition;
  const waveSurfaceBody = transitionBody ?? owner;
  const tessellationFactor = env.input.tessellationFactor;
  const spatialLod = env.treeDepth - node.depth;
  const lod0 = options.far ? env.treeDepth : Math.max(spatialLod, Math.floor(options.lod));
  const maxDensitySteps = Math.max(1, Math.min(tessellationFactor, env.treeDepth - spatialLod + 1));
  const densityIndex = options.far ? 0 : Math.min(lod0 - spatialLod, maxDensitySteps - 1);
  const maxMorphLod = Math.max(lod0, env.maxLod);
  const [rawMinY, rawMaxY] = resolveNodeYBounds(node);
  const defaultWaterYM =
    waveSurfaceBody.baseHeightM - (options.far ? waveSurfaceBody.maxWaveHeightM : 0);

  const originXZ: Vec2 = [node.x, node.z];
  const cameraRelativeXZ: Vec2 = options.far
    ? [0, 0]
    : [env.view.observerM[0] - node.x, env.view.observerM[2] - node.z];
  const waveOriginOffsetXZ: Vec2 = [
    wrapWaveOffsetLwc(node.x - waveSurfaceBody.waveOriginXZ[0]),
    wrapWaveOffsetLwc(node.z - waveSurfaceBody.waveOriginXZ[1]),
  ];

  return Object.freeze({
    originXZ,
    cameraRelativeXZ,
    waveOriginOffsetXZ,
    sizeM: Math.max(node.extentXZ[0], node.extentXZ[1]),
    extentXZ: node.extentXZ,
    ownerGuid: owner.guid,
    ownerGeneration: owner.generation,
    ownerRenderIndex: env.renderIndices.get(owner.guid) ?? 0,
    transitionRenderIndex: transitionBody ? (env.renderIndices.get(transitionBody.guid) ?? 0) : 0,
    ...(transitionBody
      ? {
          transitionBodyGuid: transitionBody.guid,
          transitionBodyGeneration: transitionBody.generation,
        }
      : {}),
    priorityU16: Math.max(0, Math.min(65535, Math.round(computeEffectivePriority(owner) + 32768))),
    yMinM: options.overrideWaterYM ?? rawMinY,
    yMaxM: options.overrideWaterYM ?? rawMaxY,
    waterYM: options.overrideWaterYM ?? defaultWaterYM,
    fullyCovered: node.full,
    materialKey: options.materialKey,
    densityKey: owner.densityKey ?? 0,
    densityIndex,
    lod0,
    lod1: Math.min(lod0 + 1, env.treeDepth),
    maxMorphLod,
    lodScaleM: env.lodScaleM,
    heightMorph01: options.heightMorph01 ?? 0,
    shouldMorph: !options.far && lod0 < maxMorphLod,
    canMorphTwice: !options.far && lod0 + 1 < maxMorphLod,
    quadsPerEdge: quadsPerEdgeForDensity(tessellationFactor, densityIndex, options.far),
    far: options.far,
    flatFarBoundaryMask: 0,
  });
}

function emitQuadTreeTiles(
  env: BuildEnvironment,
  node: QuadTreeNode,
  outTiles: WaterMeshTileInstance[],
): void {
  if (!node.owner || !nodeIntersectsView(env.view, node)) return;
  const lodSelection = selectNodeLod(node, env);
  const needsFinerSubdivision = lodSelection.continuousLod < env.treeDepth - node.depth;

  if (node.children && !(node.full && !needsFinerSubdivision)) {
    for (const child of node.children) emitQuadTreeTiles(env, child, outTiles);
    return;
  }

  // Implicit on-stack subdivision of pruned homogeneous full subtrees (`WaterQuadTree.cpp:264-284`).
  if (node.full && needsFinerSubdivision && node.depth < env.treeDepth) {
    const halfSize = node.size * 0.5;
    for (let quadrant = 0; quadrant < 4; quadrant++) {
      const childX = node.x + (quadrant & 1) * halfSize;
      const childZ = node.z + (quadrant >> 1) * halfSize;
      const extentXZ: Vec2 = [
        Math.max(0, Math.min(childX + halfSize, env.treeBounds.max[0]) - childX),
        Math.max(0, Math.min(childZ + halfSize, env.treeBounds.max[1]) - childZ),
      ];
      if (extentXZ[0] > 0 && extentXZ[1] > 0) {
        const syntheticChild: QuadTreeNode = {
          ...node,
          x: childX,
          z: childZ,
          size: halfSize,
          extentXZ,
          depth: node.depth + 1,
        };
        delete syntheticChild.children;
        emitQuadTreeTiles(env, syntheticChild, outTiles);
      }
    }
    return;
  }

  const heightFloor = Math.floor(lodSelection.heightLod);
  const heightMorph01 =
    lodSelection.logicalLod === heightFloor ? lodSelection.heightLod - heightFloor : 0;
  const materialKey = (node.transition && node.transitionMaterialKey) || node.owner.materialKey;

  outTiles.push(
    createTileInstance(env, node, {
      lod: lodSelection.logicalLod,
      materialKey,
      far: false,
      heightMorph01,
    }),
  );
}

function appendFarDistanceTiles(
  env: BuildEnvironment,
  outTiles: WaterMeshTileInstance[],
): Result<number, AssetError> {
  const far = env.input.far;
  if (!far) return ok(0);

  const primaryOcean = env.activeBodies
    .filter((body) => body.type === 'ocean')
    .sort((left, right) => right.priority - left.priority)[0];
  if (
    !primaryOcean &&
    far.ownerGuid !== undefined &&
    !env.activeBodies.some((body) => body.guid === far.ownerGuid)
  ) {
    return meshInvalidError('an active WaterMesh body matching explicit no-Ocean far owner', {
      ownerGuid: far.ownerGuid,
    });
  }

  const hasValidOwnerConfig =
    Boolean(far.materialKey) &&
    (primaryOcean !== undefined || (far.ownerGuid !== undefined && far.waterLevelM !== undefined));
  const farOwner = hasValidOwnerConfig
    ? (primaryOcean ?? env.activeBodies.find((body) => body.guid === far.ownerGuid))
    : undefined;
  if (!farOwner || !far.materialKey) return ok(0);

  const innerBounds = far.innerBoundsXZ;
  if (
    innerBounds &&
    !(
      finiteVec(innerBounds.minM, 2) &&
      finiteVec(innerBounds.maxM, 2) &&
      innerBounds.minM[0] < innerBounds.maxM[0] &&
      innerBounds.minM[1] < innerBounds.maxM[1]
    )
  ) {
    return meshInvalidError('finite ordered far-mesh inner bounds', { innerBoundsXZ: innerBounds });
  }

  const farInner: AxisAlignedBox2 = innerBounds
    ? { min: innerBounds.minM, max: innerBounds.maxM }
    : env.zoneBounds;
  const [farExtentX, farExtentZ] = far.extentM;
  const outerMinX = farInner.min[0] - farExtentX;
  const outerMinZ = farInner.min[1] - farExtentZ;
  const innerMaxX = farInner.max[0];
  const innerMaxZ = farInner.max[1];
  const rowSpanX = innerMaxX - outerMinX + farExtentX;
  const columnSpanZ = innerMaxZ - farInner.min[1];
  const overrideWaterYM = primaryOcean ? undefined : far.waterLevelM;

  const horizontalStrips = [
    outerMinZ,
    outerMinZ + farExtentZ / 2,
    innerMaxZ,
    innerMaxZ + farExtentZ / 2,
  ].map((originZ) => [outerMinX, originZ, rowSpanX, farExtentZ / 2] as const);
  const verticalStrips = [
    outerMinX,
    outerMinX + farExtentX / 2,
    innerMaxX,
    innerMaxX + farExtentX / 2,
  ].map((originX) => [originX, outerMinZ + farExtentZ, farExtentX / 2, columnSpanZ] as const);

  const ringBoxes = [...horizontalStrips, ...verticalStrips];
  for (const [originX, originZ, spanX, spanZ] of ringBoxes) {
    outTiles.push(
      createTileInstance(
        env,
        {
          x: originX,
          z: originZ,
          size: Math.max(spanX, spanZ),
          extentXZ: [spanX, spanZ],
          depth: 0,
          owner: farOwner,
          full: true,
        },
        { lod: env.treeDepth, materialKey: far.materialKey, far: true, overrideWaterYM },
      ),
    );
  }
  return ok(ringBoxes.length);
}

function collectRetainedLeaves(node: QuadTreeNode, outLeaves: QuadTreeNode[]): void {
  if (node.children && !node.full) {
    for (const child of node.children) collectRetainedLeaves(child, outLeaves);
    return;
  }
  if (node.owner) outLeaves.push(node);
}

function buildMeshView(
  input: WaterMeshBuildInput,
  view: WaterMeshViewInput,
  state: { root?: QuadTreeNode },
): Result<WaterMeshViewReceipt, AssetError> {
  const envResult = prepareBuildEnvironment(input, view, state);
  if (!envResult.ok) return envResult;
  const env = envResult.value;
  const selectedTiles: WaterMeshTileInstance[] = [];
  const retainedLeaves: QuadTreeNode[] = [];
  if (state.root) {
    emitQuadTreeTiles(env, state.root, selectedTiles);
    collectRetainedLeaves(state.root, retainedLeaves);
  }

  const farResult = appendFarDistanceTiles(env, selectedTiles);
  if (!farResult.ok) return farResult;
  if (farResult.value > 0) {
    const nearBounds = view.waterInfoBoundsXZ ?? {
      minM: env.zoneBounds.min,
      maxM: env.zoneBounds.max,
    };
    for (let i = 0; i < selectedTiles.length; i++) {
      const tile = requireWaterValue(selectedTiles[i]);
      const mask = tile.far
        ? 0
        : waterMeshFlatFarBoundaryMask(
            selectedTiles,
            tile.ownerGuid,
            tile.ownerGeneration,
            tile.waterYM,
            nearBounds,
          );
      if (mask !== 0) selectedTiles[i] = Object.freeze({ ...tile, flatFarBoundaryMask: mask });
    }
  }

  const bucketsResult = buildOwnerBuckets(selectedTiles, input.tessellationFactor);
  if (!bucketsResult.ok) return bucketsResult;
  const packed = serializeInstances(
    Object.freeze(bucketsResult.value.flatMap((bucket) => bucket.instances)),
  );

  return ok(
    Object.freeze({
      zoneGuid: input.zoneGuid,
      zoneGeneration: input.zoneGeneration,
      viewId: view.viewId,
      treeDepth: env.treeDepth,
      leafCount: retainedLeaves.length,
      visibleLeafCount: retainedLeaves.filter((leaf) => nodeIntersectsView(view, leaf)).length,
      selectedTileCount: packed.instances.filter((tile) => !tile.far).length,
      farInstanceCount: farResult.value,
      buckets: Object.freeze(bucketsResult.value),
      ...packed,
    }),
  );
}

export class WaterMeshViewBuilder {
  readonly #input: WaterMeshBuildInput;
  readonly #state: { root?: QuadTreeNode } = {};

  constructor(input: WaterMeshBuildInput) {
    this.#input = structuredClone(input);
  }

  build(view: WaterMeshViewInput): Result<WaterMeshViewReceipt, AssetError> {
    return buildMeshView(this.#input, view, this.#state);
  }
}

export function buildWaterMeshView(
  input: WaterMeshBuildInput,
  view: WaterMeshViewInput,
): Result<WaterMeshViewReceipt, AssetError> {
  return buildMeshView(input, view, {});
}
