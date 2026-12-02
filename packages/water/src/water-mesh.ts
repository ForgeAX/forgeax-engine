import { meshFromInterleaved } from '@forgeax/engine-geometry';
import { AssetError, err, type MeshAsset, ok, type Result } from '@forgeax/engine-types';
import { differenceD, FillRule, intersectD, type PathsD, unionD } from 'clipper2-ts';
import type { Vec2, Vec3 } from './contracts.js';
import { edgesIntersect, ringContainsPoint as inside } from './polygon.js';
import { requireWaterValue } from './required-value.js';
import {
  finite,
  finiteVec,
  intRange,
  nonnegative,
  positive,
  safeInt,
} from './validation-schema.js';
import type { WaterMeshLayoutReceipt } from './water-mesh-abi.js';
import {
  createWaterMeshLayoutReceipt,
  WATER_MESH_INSTANCE_LAYOUT,
  WATER_MESH_INSTANCE_STRIDE_BYTES,
} from './water-mesh-abi.js';
import {
  MAX_WATER_MESH_TEMPLATE_INDICES,
  MAX_WATER_MESH_TEMPLATE_SET_INDICES,
  MAX_WATER_MESH_TEMPLATE_SET_VERTICES,
  MAX_WATER_MESH_TEMPLATE_VERTICES,
  MAX_WATER_MESH_TESSELLATION_FACTOR,
  MAX_WATER_MESH_TREE_NODES,
} from './water-mesh-budget.js';
import {
  buildWaterMeshContinuity,
  type WaterMeshContinuitySupport,
} from './water-mesh-continuity.js';
import { WATER_WAVE_LWC_TILE_LENGTH_M } from './waves.js';

export type { WaterMeshLayoutReceipt } from './water-mesh-abi.js';
export { WATER_MESH_INSTANCE_LAYOUT_HASH } from './water-mesh-abi.js';

export type WaterMeshPolygon = Readonly<{
  outer: readonly Vec2[];
  holes?: readonly (readonly Vec2[])[];
}>;
export type WaterMeshBodyInput = Readonly<{
  guid: string;
  generation: number;
  type: 'river' | 'lake' | 'ocean' | 'custom';
  visible: boolean;
  affectsWaterMesh: boolean;
  priority: number;
  materialKey: string;
  transitionContinuity?: Readonly<{ centerXZ: Vec2; reachM: number; blendWidthM: number }>;
  transitionTo?: 'lake' | 'ocean';
  transitionMaterialKey?: string;
  transitionMaterials?: Readonly<Partial<Record<'lake' | 'ocean', string>>>;
  insertionOrder?: number;
  densityKey?: number;
  waveOriginXZ: Vec2;
  baseHeightM: number;
  maxWaveHeightM: number;
  worldYBounds?: readonly [number, number];
  polygon?: WaterMeshPolygon;
  polygonRings?: readonly (readonly Vec2[])[];
}>;
export type WaterMeshBuildInput = Readonly<{
  zoneGuid: string;
  zoneGeneration: number;
  originXZ: Vec2;
  extentM: Vec2;
  tileSizeM: number;
  tessellationFactor: number;
  lodScale: number;
  nearMesh?: 'gpu';
  far?: Readonly<{
    extentM: Vec2;
    innerBoundsXZ?: Readonly<{ minM: Vec2; maxM: Vec2 }>;
    materialKey?: string;
    ownerGuid?: string;
    waterLevelM?: number;
  }>;
  bodies: readonly WaterMeshBodyInput[];
}>;
export type WaterMeshFrustumPlane = Readonly<{ normal: Vec3; distance: number }>;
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
  coverageRings?: readonly (readonly Vec2[])[];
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
  continuitySupport?: WaterMeshContinuitySupport;
}>;
export type WaterMeshBucket = Readonly<{
  materialKey: string;
  densityKey: number;
  densityIndex: number;
  instances: readonly WaterMeshTileInstance[];
  mesh: MeshAsset;
  vertexCount: number;
  indexCount: number;
  ownerDraws: readonly WaterMeshOwnerDraw[];
}>;
export type WaterMeshOwnerDraw = Readonly<{
  drawKey: string;
  ownerGuid: string;
  ownerGeneration: number;
  instances: readonly WaterMeshTileInstance[];
  instanceBytes: Uint8Array;
  coverageBytes: Uint8Array;
  layout: WaterMeshLayoutReceipt;
  mesh: MeshAsset;
  vertexCount: number;
  indexCount: number;
}>;
export type WaterMeshViewReceipt = Readonly<{
  zoneGuid: string;
  zoneGeneration: number;
  viewId: string;
  treeDepth: number;
  leafCount: number;
  visibleLeafCount: number;
  selectedTileCount: number;
  farInstanceCount: number;
  buckets: readonly WaterMeshBucket[];
  instances: readonly WaterMeshTileInstance[];
  instanceBytes: Uint8Array;
  coverageBytes: Uint8Array;
  layout: WaterMeshLayoutReceipt;
}>;

type Node = {
  x: number;
  z: number;
  size: number;
  extentXZ: Vec2;
  depth: number;
  children?: Node[];
  owner?: WaterMeshBodyInput;
  transition?: WaterMeshBodyInput;
  transitionMaterialKey?: string;
  layers?: readonly Candidate[];
  full: boolean;
};
type Candidate = {
  owner: WaterMeshBodyInput;
  transition?: WaterMeshBodyInput;
  transitionMaterialKey?: string;
  layers?: readonly Candidate[];
};
type Box2 = Readonly<{ min: Vec2; max: Vec2 }>;
type LodDomain = Readonly<{
  view: WaterMeshViewInput;
  leafSize: number;
  lodScale: number;
  treeDepth: number;
  rootOriginXZ: Vec2;
  maxLod: number;
}>;

const fail = (expected: string, detail: unknown): Result<never, AssetError> =>
  err(
    new AssetError({
      code: 'asset-invalid-value',
      expected,
      hint: 'repair the WaterZone mesh inputs and rebuild the view',
      detail: { field: 'water-mesh', got: detail },
    }),
  );

const finite2 = (v: Vec2) => finiteVec(v, 2);
const finite3 = (v: Vec3) => finiteVec(v, 3);
const boxCorners2 = (x: number, z: number, w: number, d: number): readonly Vec2[] => [
  [x, z],
  [x + w, z],
  [x + w, z + d],
  [x, z + d],
];
const pointInPolygon = (polygon: WaterMeshPolygon, point: Vec2): boolean =>
  inside(polygon.outer, point) && !(polygon.holes ?? []).some((hole) => inside(hole, point));
const ringHitsBoxEdges = (ring: readonly Vec2[], corners: readonly Vec2[]): boolean =>
  ring.some((pt, i) => {
    const next = requireWaterValue(ring[(i + 1) % ring.length]);
    for (let e = 0; e < 4; e++)
      if (
        edgesIntersect(
          pt,
          next,
          requireWaterValue(corners[e]),
          requireWaterValue(corners[(e + 1) % 4]),
          1e-9,
        )
      )
        return true;
    return false;
  });
const pointInBox = (pt: Vec2, x: number, z: number, w: number, d: number): boolean =>
  pt[0] >= x && pt[0] <= x + w && pt[1] >= z && pt[1] <= z + d;

function polygonIntersectsBox(
  polygon: WaterMeshPolygon,
  x: number,
  z: number,
  w: number,
  d: number,
): boolean {
  const corners = boxCorners2(x, z, w, d);
  const rings = [polygon.outer, ...(polygon.holes ?? [])];
  return (
    corners.some((pt) => pointInPolygon(polygon, pt)) ||
    rings.some((ring) => ring.some((pt) => pointInBox(pt, x, z, w, d))) ||
    rings.some((ring) => ringHitsBoxEdges(ring, corners))
  );
}

function polygonCoversBox(
  polygon: WaterMeshPolygon,
  x: number,
  z: number,
  w: number,
  d: number,
): boolean {
  const corners = boxCorners2(x, z, w, d);
  const rings = [polygon.outer, ...(polygon.holes ?? [])];
  return (
    corners.every((pt) => pointInPolygon(polygon, pt)) &&
    !(polygon.holes ?? []).some((hole) => hole.some((pt) => pointInBox(pt, x, z, w, d))) &&
    !rings.some((ring) => ringHitsBoxEdges(ring, corners))
  );
}

const bodyIntersects = (b: WaterMeshBodyInput, x: number, z: number, w: number, d: number) =>
  b.polygonRings
    ? b.polygonRings.some((outer) => polygonIntersectsBox({ outer }, x, z, w, d))
    : b.polygon !== undefined && polygonIntersectsBox(b.polygon, x, z, w, d);

const bodyCovers = (b: WaterMeshBodyInput, x: number, z: number, w: number, d: number) =>
  !b.polygonRings && b.polygon !== undefined && polygonCoversBox(b.polygon, x, z, w, d);

const transitionMaterial = (body: WaterMeshBodyInput, target: 'lake' | 'ocean') =>
  body.transitionMaterials?.[target] ??
  (body.transitionTo === target ? body.transitionMaterialKey : undefined);

const effectivePriority = (body: WaterMeshBodyInput): number =>
  body.priority +
  (body.type === 'river' &&
  (transitionMaterial(body, 'lake') !== undefined ||
    transitionMaterial(body, 'ocean') !== undefined)
    ? 16384
    : 0);

function highestPriority(bodies: readonly WaterMeshBodyInput[]): WaterMeshBodyInput | undefined {
  let selected: WaterMeshBodyInput | undefined;
  let selectedOrder = -Infinity;
  for (let i = 0; i < bodies.length; i++) {
    const c = requireWaterValue(bodies[i]);
    const order = c.insertionOrder ?? i;
    if (
      selected === undefined ||
      effectivePriority(c) > effectivePriority(selected) ||
      (effectivePriority(c) === effectivePriority(selected) && order >= selectedOrder)
    ) {
      selected = c;
      selectedOrder = order;
    }
  }
  return selected;
}

function selectCandidate(
  bodies: readonly WaterMeshBodyInput[],
  x: number,
  z: number,
  w: number,
  d: number,
): Candidate | undefined {
  const candidates = bodies.filter(
    (b) => b.visible && b.affectsWaterMesh && bodyIntersects(b, x, z, w, d),
  );
  if (candidates.length === 0) return undefined;
  const tile: Node = { x, z, size: Math.max(w, d), extentXZ: [w, d], depth: 0, full: false };
  const pathsByBody = new Map<WaterMeshBodyInput, PathsD>();
  const pathsFor = (body: WaterMeshBodyInput): PathsD => {
    let paths = pathsByBody.get(body);
    if (paths === undefined) {
      paths = clipBodyToTile(body, tile);
      pathsByBody.set(body, paths);
    }
    return paths;
  };
  const order = (b: WaterMeshBodyInput) => b.insertionOrder ?? bodies.indexOf(b);
  const ordered = [...candidates].sort(
    (a, b) => effectivePriority(b) - effectivePriority(a) || order(b) - order(a),
  );
  const layers = ordered.map((owner): Candidate => {
    if (owner.type !== 'river') return { owner };
    const targets = (['lake', 'ocean'] as const).filter(
      (t) => transitionMaterial(owner, t) !== undefined,
    );
    const ownerPaths = pathsFor(owner);
    const transition = highestPriority(
      candidates.filter(
        (b) =>
          targets.includes(b.type as 'lake' | 'ocean') &&
          intersectD(ownerPaths, pathsFor(b), FillRule.EvenOdd, 6).length > 0,
      ),
    );
    if (transition === undefined) return { owner };
    const key = transitionMaterial(owner, transition.type as 'lake' | 'ocean');
    return { owner, transition, ...(key === undefined ? {} : { transitionMaterialKey: key }) };
  });
  return layers[0] === undefined ? undefined : { ...layers[0], layers: Object.freeze(layers) };
}

function allSameCandidate(children: readonly Node[]): boolean {
  const first = children[0];
  if (!first?.owner) return false;
  const sig = (node: Node) =>
    JSON.stringify(
      (node.layers ?? []).map((l) => [
        l.owner.guid,
        l.owner.generation,
        l.owner.materialKey,
        l.owner.densityKey,
        l.transition?.guid,
        l.transition?.generation,
        l.transitionMaterialKey,
      ]),
    );
  const expected = sig(first);
  return children.every((child) => child.full && sig(child) === expected);
}

function subdivideNode(
  node: Node,
  maxDepth: number,
  bodies: readonly WaterMeshBodyInput[],
  bounds: Box2,
): void {
  if (node.children || node.depth >= maxDepth) return;
  const half = node.size / 2;
  const next = node.depth + 1;
  node.children = [
    createNode(node.x, node.z, half, next, maxDepth, bodies, bounds),
    createNode(node.x + half, node.z, half, next, maxDepth, bodies, bounds),
    createNode(node.x, node.z + half, half, next, maxDepth, bodies, bounds),
    createNode(node.x + half, node.z + half, half, next, maxDepth, bodies, bounds),
  ];
  if (allSameCandidate(node.children)) node.full = true;
}

function createNode(
  x: number,
  z: number,
  size: number,
  depth: number,
  maxDepth: number,
  bodies: readonly WaterMeshBodyInput[],
  bounds: Box2,
): Node {
  const extentXZ: Vec2 = [
    Math.max(0, Math.min(x + size, bounds.max[0]) - x),
    Math.max(0, Math.min(z + size, bounds.max[1]) - z),
  ];
  const node: Node = { x, z, size, extentXZ, depth, full: false };
  if (extentXZ[0] <= 0 || extentXZ[1] <= 0) return node;
  const candidate = selectCandidate(bodies, x, z, extentXZ[0], extentXZ[1]);
  if (!candidate) return node;
  Object.assign(node, {
    owner: candidate.owner,
    ...(candidate.transition === undefined ? {} : { transition: candidate.transition }),
    ...(candidate.transitionMaterialKey === undefined
      ? {}
      : { transitionMaterialKey: candidate.transitionMaterialKey }),
    ...(candidate.layers === undefined ? {} : { layers: candidate.layers }),
  });
  node.full =
    bodyCovers(candidate.owner, x, z, extentXZ[0], extentXZ[1]) &&
    (!candidate.transition || bodyCovers(candidate.transition, x, z, extentXZ[0], extentXZ[1]));
  if (depth < maxDepth && !node.full) subdivideNode(node, maxDepth, bodies, bounds);
  return node;
}

function intersectsAabb(
  bounds: Readonly<{ minM: Vec3; maxM: Vec3 }>,
  plane: WaterMeshFrustumPlane,
) {
  const [nx, ny, nz] = plane.normal;
  const px = nx >= 0 ? bounds.maxM[0] : bounds.minM[0];
  const py = ny >= 0 ? bounds.maxM[1] : bounds.minM[1];
  const pz = nz >= 0 ? bounds.maxM[2] : bounds.minM[2];
  return nx * px + ny * py + nz * pz + plane.distance >= 0;
}

function viewIntersects(
  view: WaterMeshViewInput,
  x: number,
  z: number,
  size: number,
  yMin: number,
  yMax: number,
): boolean {
  const wi = view.waterInfoBoundsXZ;
  if (wi && (x + size < wi.minM[0] || x > wi.maxM[0] || z + size < wi.minM[1] || z > wi.maxM[1]))
    return false;
  const bounds = {
    minM: [x, yMin, z] satisfies Vec3,
    maxM: [x + size, yMax, z + size] satisfies Vec3,
  };
  return (
    !view.frustumPlanes?.some((plane) => !intersectsAabb(bounds, plane)) && !view.occluded?.(bounds)
  );
}

const bodyYBounds = (b: WaterMeshBodyInput): readonly [number, number] =>
  b.worldYBounds ?? [b.baseHeightM - b.maxWaveHeightM, b.baseHeightM + b.maxWaveHeightM];

const layersForNode = (node: Node): readonly Candidate[] =>
  node.layers ??
  (node.owner === undefined
    ? []
    : [
        {
          owner: node.owner,
          ...(node.transition === undefined ? {} : { transition: node.transition }),
          ...(node.transitionMaterialKey === undefined
            ? {}
            : { transitionMaterialKey: node.transitionMaterialKey }),
        },
      ]);

function layerYBounds(layer: Candidate): readonly [number, number] {
  const a = bodyYBounds(layer.owner);
  if (layer.transition === undefined) return a;
  const b = bodyYBounds(layer.transition);
  return [Math.min(a[0], b[0]), Math.max(a[1], b[1])];
}

function nodeViewIntersects(view: WaterMeshViewInput, node: Node): boolean {
  const layers = layersForNode(node);
  if (layers.length === 0) return false;
  let min = Infinity,
    max = -Infinity;
  for (const layer of layers) {
    const [lo, hi] = layerYBounds(layer);
    min = Math.min(min, lo);
    max = Math.max(max, hi);
  }
  return viewIntersects(view, node.x, node.z, node.size, min, max);
}

const layerViewIntersects = (view: WaterMeshViewInput, node: Node, layer: Candidate) =>
  viewIntersects(view, node.x, node.z, node.size, ...layerYBounds(layer));

const heightLod = (observerY: number, waterY: number, scale: number, max: number) => {
  const d = Math.max(Math.abs(observerY - waterY) / scale - 2, 0) * 2;
  return d <= 0 ? 0 : Math.max(0, Math.min(max, Math.log2(d)));
};

const heightMorphForLowestLod = (lod: Readonly<{ logicalLod: number; height: number }>) =>
  lod.logicalLod === Math.floor(lod.height) ? lod.height - Math.floor(lod.height) : 0;

function chooseLod(node: Node, waterY: number, domain: LodDomain) {
  const { view, leafSize, lodScale, treeDepth, rootOriginXZ, maxLod } = domain;
  const scale = leafSize * Math.max(lodScale, 0.5);
  const height = heightLod(view.observerM[1], waterY, scale, maxLod);
  const dx = Math.max(node.x - view.observerM[0], 0, view.observerM[0] - node.x - node.size);
  const dz = Math.max(node.z - view.observerM[2], 0, view.observerM[2] - node.z - node.size);
  const distance = Math.hypot(dx, dz) / scale;
  const distanceLod = distance <= 1 ? 0 : Math.log2(distance);
  let logicalLod = maxLod;
  for (let level = treeDepth - node.depth; level <= maxLod; level++) {
    if (level < Math.floor(height)) continue;
    const size = leafSize * 2 ** level;
    const x = rootOriginXZ[0] + Math.floor((node.x - rootOriginXZ[0]) / size) * size;
    const z = rootOriginXZ[1] + Math.floor((node.z - rootOriginXZ[1]) / size) * size;
    const adx = Math.max(x - view.observerM[0], 0, view.observerM[0] - x - size);
    const adz = Math.max(z - view.observerM[2], 0, view.observerM[2] - z - size);
    if (Math.hypot(adx, adz) <= 2 ** (level + 1) * scale) {
      logicalLod = level;
      break;
    }
  }
  return { lod: Math.min(maxLod, Math.max(height, distanceLod)), logicalLod, height };
}

function chooseLayerLod(node: Node, layer: Candidate, domain: LodDomain) {
  const ownerLod = chooseLod(node, layer.owner.baseHeightM, domain);
  if (layer.transition === undefined) return ownerLod;
  const tLod = chooseLod(node, layer.transition.baseHeightM, domain);
  const finer =
    tLod.logicalLod < ownerLod.logicalLod ||
    (tLod.logicalLod === ownerLod.logicalLod && tLod.lod < ownerLod.lod)
      ? tLod
      : ownerLod;
  return { ...finer, lod: Math.min(ownerLod.lod, tLod.lod) };
}

interface TileInstanceOptions {
  readonly node: Node;
  readonly lod: number;
  readonly treeDepth: number;
  readonly renderIndices: ReadonlyMap<string, number>;
  readonly materialKey: string;
  readonly far: boolean;
  readonly extentXZ: Vec2;
  readonly tessellationFactor: number;
  readonly lodScaleM: number;
  readonly heightMorph01?: number;
  readonly coverageRings?: readonly (readonly Vec2[])[];
  readonly cameraRelativeXZ?: Vec2;
}

function tileInstance(opts: TileInstanceOptions): WaterMeshTileInstance {
  const { node, lod, treeDepth, renderIndices, materialKey, far, extentXZ, tessellationFactor } =
    opts;
  const owner = requireWaterValue(node.owner);
  const transitionBody = !far && node.transition !== undefined ? node.transition : undefined;
  const surface = transitionBody ?? owner;
  const spatialLod = treeDepth - node.depth;
  const lod0 = far ? treeDepth : Math.max(spatialLod, Math.floor(lod));
  const densityCount = Math.max(1, Math.min(tessellationFactor, treeDepth - spatialLod + 1));
  const densityIndex = far ? 0 : Math.min(lod0 - spatialLod, densityCount - 1);
  const maxMorphLod = Math.max(lod0, Math.min(treeDepth, Math.max(0, tessellationFactor - 1)));
  const ownerBounds = bodyYBounds(owner);
  const surfaceBounds = transitionBody === undefined ? ownerBounds : bodyYBounds(transitionBody);
  const tile = WATER_WAVE_LWC_TILE_LENGTH_M;
  const wrap = (v: number) => v - Math.floor((v + tile * 0.5) / tile) * tile;
  return Object.freeze({
    originXZ: [node.x, node.z] satisfies Vec2,
    cameraRelativeXZ: opts.cameraRelativeXZ ?? ([0, 0] satisfies Vec2),
    waveOriginOffsetXZ: [
      wrap(node.x - surface.waveOriginXZ[0]),
      wrap(node.z - surface.waveOriginXZ[1]),
    ] satisfies Vec2,
    sizeM: Math.max(...extentXZ),
    extentXZ,
    ownerGuid: owner.guid,
    ownerGeneration: owner.generation,
    ownerRenderIndex: renderIndices.get(owner.guid) ?? 0,
    transitionRenderIndex: transitionBody ? (renderIndices.get(transitionBody.guid) ?? 0) : 0,
    ...(transitionBody === undefined
      ? {}
      : {
          transitionBodyGuid: transitionBody.guid,
          transitionBodyGeneration: transitionBody.generation,
        }),
    priorityU16: Math.max(0, Math.min(65535, Math.round(effectivePriority(owner) + 32768))),
    yMinM: Math.min(ownerBounds[0], surfaceBounds[0]),
    yMaxM: Math.max(ownerBounds[1], surfaceBounds[1]),
    waterYM: surface.baseHeightM - (far ? surface.maxWaveHeightM : 0),
    fullyCovered: node.full,
    materialKey,
    ...(opts.coverageRings === undefined ? {} : { coverageRings: opts.coverageRings }),
    densityKey: owner.densityKey ?? 0,
    densityIndex,
    lod0,
    lod1: Math.min(lod0 + 1, treeDepth),
    maxMorphLod,
    lodScaleM: opts.lodScaleM,
    heightMorph01: opts.heightMorph01 ?? 0,
    shouldMorph: !far && lod0 < maxMorphLod,
    canMorphTwice: !far && lod0 + 1 < maxMorphLod,
    quadsPerEdge: far ? 1 : Math.max(2, 2 ** Math.max(0, tessellationFactor - densityIndex)),
    far,
    flatFarBoundaryMask: 0,
  });
}

export function waterMeshFlatFarBoundaryMask(
  instances: readonly WaterMeshTileInstance[],
  ownerGuid: string,
  ownerGeneration: number,
  waterYM: number,
  nearBounds: Readonly<{ minM: Vec2; maxM: Vec2 }>,
): number {
  let mask = 0;
  for (const tile of instances) {
    if (
      !tile.far ||
      tile.ownerGuid !== ownerGuid ||
      tile.ownerGeneration !== ownerGeneration ||
      Math.fround(tile.waterYM) !== Math.fround(waterYM)
    )
      continue;
    for (const axis of [0, 1] as const) {
      const other = axis === 0 ? 1 : 0;
      if (
        tile.originXZ[other] > nearBounds.minM[other] ||
        tile.originXZ[other] + tile.extentXZ[other] < nearBounds.maxM[other]
      )
        continue;
      if (
        Math.fround(tile.originXZ[axis] + tile.extentXZ[axis]) ===
        Math.fround(nearBounds.minM[axis])
      )
        mask |= 1 << (axis * 2);
      if (Math.fround(tile.originXZ[axis]) === Math.fround(nearBounds.maxM[axis]))
        mask |= 2 << (axis * 2);
    }
  }
  return mask;
}

function clipBodyToTile(body: WaterMeshBodyInput, node: Node): PathsD {
  const rings =
    body.polygonRings ?? (body.polygon ? [body.polygon.outer, ...(body.polygon.holes ?? [])] : []);
  if (rings.length === 0) return [];
  const paths: PathsD = rings.map((ring) =>
    ring.map(([x, z]) => ({ x: x - node.x, y: z - node.z })),
  );
  const [w, d] = node.extentXZ;
  return intersectD(
    paths,
    [
      [
        { x: 0, y: 0 },
        { x: w, y: 0 },
        { x: w, y: d },
        { x: 0, y: d },
      ],
    ],
    FillRule.EvenOdd,
    6,
  );
}

const localCoverageRings = (paths: PathsD): readonly (readonly Vec2[])[] =>
  Object.freeze(
    paths
      .filter((p) => p.length >= 3)
      .map((p) => Object.freeze(p.map((pt) => [pt.x, pt.y] satisfies Vec2))),
  );

export function waterMeshGridTemplate(
  tessellationFactor: number,
  densityIndex: number,
  far: boolean,
): Result<Readonly<{ mesh: MeshAsset; vertexCount: number; indexCount: number }>, AssetError> {
  const quadsPerEdge = far ? 1 : Math.max(2, 2 ** Math.max(0, tessellationFactor - densityIndex));
  const vertexCount = (quadsPerEdge + 1) ** 2,
    indexCount = quadsPerEdge ** 2 * 6;
  if (
    !Number.isSafeInteger(vertexCount) ||
    !Number.isSafeInteger(indexCount) ||
    vertexCount > MAX_WATER_MESH_TEMPLATE_VERTICES ||
    indexCount > MAX_WATER_MESH_TEMPLATE_INDICES
  )
    return fail('WaterMesh grid template within the vertex/index allocation budget', {
      tessellationFactor,
      densityIndex,
      quadsPerEdge,
      vertexCount,
      indexCount,
    });
  const floats: number[] = [],
    indices: number[] = [];
  for (let row = 0; row <= quadsPerEdge; row++)
    for (let col = 0; col <= quadsPerEdge; col++)
      floats.push(
        col / quadsPerEdge,
        0,
        row / quadsPerEdge,
        0,
        1,
        0,
        col / quadsPerEdge,
        row / quadsPerEdge,
      );
  for (let row = 0; row < quadsPerEdge; row++)
    for (let col = 0; col < quadsPerEdge; col++) {
      const a = row * (quadsPerEdge + 1) + col,
        c = a + quadsPerEdge + 1;
      indices.push(a, c, a + 1, a + 1, c, c + 1);
    }
  const mesh = meshFromInterleaved(new Float32Array(floats), new Uint32Array(indices));
  return mesh.ok ? ok({ mesh: mesh.value, vertexCount, indexCount }) : mesh;
}

function serialize(
  instances: readonly WaterMeshTileInstance[],
  materialKeys: readonly string[],
  densityKeys: readonly number[],
) {
  let coverageWordCount = 0;
  for (const item of instances) {
    const rings = item.far ? undefined : item.coverageRings;
    if (rings?.length) {
      coverageWordCount += 1 + rings.length;
      for (const ring of rings) coverageWordCount += ring.length * 2;
    }
    if (item.continuitySupport) coverageWordCount += 2 + item.continuitySupport.weights.length;
  }
  if (
    !Number.isSafeInteger(coverageWordCount) ||
    instances.length * 24 + coverageWordCount > 0x0fff_ffff
  )
    throw new RangeError('WaterMesh continuity support exceeds the versioned 28-bit word window');
  const bytes = new Uint8Array(instances.length * WATER_MESH_INSTANCE_STRIDE_BYTES),
    data = new DataView(bytes.buffer),
    coverageBytes = new Uint8Array(coverageWordCount * 4),
    cov = new DataView(coverageBytes.buffer);
  let covWord = 0;
  const o = WATER_MESH_INSTANCE_LAYOUT.offsets;
  const matIdx = new Map(materialKeys.map((k, i) => [k, i])),
    denIdx = new Map(densityKeys.map((k, i) => [k, i]));
  const baseWords = instances.length * (WATER_MESH_INSTANCE_STRIDE_BYTES / 4);
  instances.forEach((item, index) => {
    const base = index * WATER_MESH_INSTANCE_STRIDE_BYTES;
    const f32 = (off: number, val: number) => data.setFloat32(base + off, val, true);
    const u32w = (off: number, val: number) => data.setUint32(base + off, val, true);
    f32(o.originX, item.originXZ[0]);
    f32(o.originZ, item.originXZ[1]);
    f32(o.extentX, item.extentXZ[0]);
    f32(o.extentZ, item.extentXZ[1]);
    f32(o.waterYM, item.waterYM);
    f32(o.yMinM, item.yMinM);
    f32(o.yMaxM, item.yMaxM);
    f32(o.lodScaleM, item.lodScaleM);
    f32(o.waveOriginOffsetX, item.waveOriginOffsetXZ[0]);
    f32(o.waveOriginOffsetZ, item.waveOriginOffsetXZ[1]);
    f32(o.cameraRelativeX, item.cameraRelativeXZ[0]);
    f32(o.cameraRelativeZ, item.cameraRelativeXZ[1]);
    u32w(o.ownerRenderIndex, item.ownerRenderIndex);
    u32w(o.transitionWaveIndexPlusOne, item.transitionRenderIndex);
    u32w(o.lod0, item.lod0);
    u32w(o.lod1, item.lod1);
    u32w(o.maxMorphLod, item.maxMorphLod);
    u32w(o.flatFarBoundaryMask, item.flatFarBoundaryMask);
    u32w(o.materialBucket, matIdx.get(item.materialKey) ?? 0);
    u32w(o.densityBucket, denIdx.get(item.densityKey) ?? 0);
    u32w(o.quadsPerEdge, item.quadsPerEdge);
    data.setUint16(base + o.priorityU16, item.priorityU16, true);
    data.setUint16(
      base + o.flags,
      (item.far ? 1 : 0) |
        (item.shouldMorph ? 2 : 0) |
        (item.canMorphTwice ? 4 : 0) |
        (Math.round(item.heightMorph01 * 8191) << 3),
      true,
    );
    const rings = item.far ? undefined : item.coverageRings;
    if (rings?.length) {
      u32w(o.coverageWordOffset, baseWords + covWord);
      u32w(o.coverageRingCount, rings.length);
      cov.setUint32(covWord++ * 4, rings.length, true);
      for (const ring of rings) cov.setUint32(covWord++ * 4, ring.length, true);
      for (const ring of rings)
        for (const pt of ring) {
          cov.setFloat32(covWord++ * 4, pt[0], true);
          cov.setFloat32(covWord++ * 4, pt[1], true);
        }
    }
    const support = item.continuitySupport;
    if (support) {
      const packedSupport = ((baseWords + covWord) * 16) | item.flatFarBoundaryMask;
      if (packedSupport >>> 0 === 0x57474d31)
        throw new RangeError(
          'WaterMesh support offset collides with the reserved GPU header marker',
        );
      u32w(o.flatFarBoundaryMask, packedSupport);
      cov.setUint32(covWord++ * 4, 0x57434e31, true);
      cov.setUint32(covWord++ * 4, support.weights.length, true);
      for (const w of support.weights) cov.setFloat32(covWord++ * 4, w, true);
    }
  });
  return { bytes, coverageBytes, receipt: createWaterMeshLayoutReceipt(bytes, coverageBytes) };
}

const validRing2 = (ring: readonly Vec2[]) => ring.length >= 3 && ring.every(finite2);
const priorityRule = intRange(-8192, 8191);
const tessRule = intRange(0, MAX_WATER_MESH_TESSELLATION_FACTOR);
const nonNegSafeInt = safeInt(0);

const invalidWaterMeshBodyIdentity = (b: WaterMeshBodyInput): boolean =>
  !b.guid ||
  !Number.isInteger(b.generation) ||
  !priorityRule(b.priority) ||
  (b.insertionOrder !== undefined && !nonNegSafeInt(b.insertionOrder)) ||
  !finite2(b.waveOriginXZ) ||
  !finite(b.baseHeightM) ||
  !nonnegative(b.maxWaveHeightM) ||
  (b.worldYBounds !== undefined &&
    (!finite2(b.worldYBounds) || b.worldYBounds[0] > b.worldYBounds[1])) ||
  !b.materialKey;

const invalidWaterMeshBodyGeometry = (b: WaterMeshBodyInput): boolean =>
  (b.type === 'river' && b.polygon === undefined) ||
  (b.polygon !== undefined &&
    (!validRing2(b.polygon.outer) || (b.polygon.holes?.some((r) => !validRing2(r)) ?? false))) ||
  (b.polygonRings !== undefined &&
    (b.type !== 'custom' ||
      b.polygon !== undefined ||
      b.polygonRings.length === 0 ||
      b.polygonRings.some((r) => !validRing2(r))));

const invalidWaterMeshBody = (b: WaterMeshBodyInput): boolean =>
  invalidWaterMeshBodyIdentity(b) ||
  invalidWaterMeshBodyGeometry(b) ||
  (b.transitionContinuity !== undefined &&
    (b.type !== 'river' ||
      !finite2(b.transitionContinuity.centerXZ) ||
      !finite(b.transitionContinuity.reachM) ||
      !positive(b.transitionContinuity.blendWidthM) ||
      b.transitionContinuity.reachM <= b.transitionContinuity.blendWidthM));

const invalidWaterMeshDimensions = (
  input: WaterMeshBuildInput,
  view: WaterMeshViewInput,
): boolean =>
  !input.zoneGuid ||
  !Number.isInteger(input.zoneGeneration) ||
  input.zoneGeneration < 0 ||
  !finite2(input.originXZ) ||
  !finite2(input.extentM) ||
  input.extentM.some((v) => v <= 0) ||
  !positive(input.tileSizeM) ||
  !tessRule(input.tessellationFactor) ||
  !finite(input.lodScale) ||
  !finite3(view.observerM);

const invalidWaterMeshFarInput = (input: WaterMeshBuildInput): boolean =>
  Boolean(
    input.far &&
      (!finite2(input.far.extentM) ||
        input.far.extentM.some((v) => v <= 0) ||
        (input.far.ownerGuid === undefined) !== (input.far.waterLevelM === undefined) ||
        (input.far.waterLevelM !== undefined && !finite(input.far.waterLevelM)) ||
        (input.far.ownerGuid !== undefined && input.far.ownerGuid.length === 0)),
  );

function prepareWaterMeshDomain(input: WaterMeshBuildInput, view: WaterMeshViewInput) {
  if (invalidWaterMeshDimensions(input, view))
    return fail(
      'valid WaterMesh Zone and view dimensions in meters with TessellationFactor in [0, 8]',
      { input, view },
    );
  const lodScaleM = input.tileSizeM * Math.max(input.lodScale, 0.5);
  if (!positive(lodScaleM))
    return fail('finite positive WaterMesh LOD scale in meters', {
      tileSizeM: input.tileSizeM,
      lodScale: input.lodScale,
    });
  const requiredTilesX = Math.ceil(input.extentM[0] / input.tileSizeM),
    requiredTilesZ = Math.ceil(input.extentM[1] / input.tileSizeM);
  if (
    !Number.isSafeInteger(requiredTilesX) ||
    !Number.isSafeInteger(requiredTilesZ) ||
    requiredTilesX <= 0 ||
    requiredTilesZ <= 0
  )
    return fail('WaterMesh extent/tile ratios within safe integer tile counts', {
      requiredTilesX,
      requiredTilesZ,
      extentM: input.extentM,
      tileSizeM: input.tileSizeM,
    });
  const halfTilesX = 2 ** Math.ceil(Math.log2(Math.max(1, requiredTilesX / 2)));
  const halfTilesZ = 2 ** Math.ceil(Math.log2(Math.max(1, requiredTilesZ / 2)));
  const dimension = Math.max(halfTilesX, halfTilesZ) * 2;
  const treeDepth = Math.log2(dimension);
  const maximumTreeNodes = (4 ** (treeDepth + 1) - 1) / 3;
  if (
    !Number.isSafeInteger(dimension) ||
    !Number.isSafeInteger(maximumTreeNodes) ||
    maximumTreeNodes > MAX_WATER_MESH_TREE_NODES
  )
    return fail(`WaterMesh quadtree within ${MAX_WATER_MESH_TREE_NODES} worst-case nodes`, {
      requiredTilesX,
      requiredTilesZ,
      tileDimension: dimension,
      treeDepth,
      dimension,
      maximumTreeNodes,
      nodeBudget: MAX_WATER_MESH_TREE_NODES,
    });
  const quads = Math.max(2, 2 ** input.tessellationFactor);
  const verts = (quads + 1) ** 2,
    indices = quads ** 2 * 6;
  if (
    !Number.isSafeInteger(verts) ||
    !Number.isSafeInteger(indices) ||
    verts > MAX_WATER_MESH_TEMPLATE_VERTICES ||
    indices > MAX_WATER_MESH_TEMPLATE_INDICES
  )
    return fail(
      'full-resolution WaterMesh grid template within the vertex/index allocation budget',
      {
        tessellationFactor: input.tessellationFactor,
        quadsPerEdge: quads,
        vertexCount: verts,
        indexCount: indices,
      },
    );
  if (invalidWaterMeshFarInput(input))
    return fail(
      'valid far extents and a paired explicit no-Ocean far owner and water level',
      input.far,
    );
  if (input.bodies.some(invalidWaterMeshBody))
    return fail(
      'generation-bound body geometry, finite WaterMesh rings, waveOriginXZ and integer priority in the WaterBody range [-8192, 8191]',
      input.bodies,
    );
  return ok({ lodScaleM, halfTilesX, halfTilesZ, dimension, treeDepth });
}

type WaterMeshBuildState = {
  root?: Node;
  paths: WeakMap<Node, Map<WaterMeshBodyInput, PathsD>>;
  templates: Map<string, Readonly<{ mesh: MeshAsset; vertexCount: number; indexCount: number }>>;
};
const meshBuildState = (): WaterMeshBuildState => ({ paths: new WeakMap(), templates: new Map() });

export class WaterMeshViewBuilder {
  readonly #input: WaterMeshBuildInput;
  readonly #state = meshBuildState();
  constructor(input: WaterMeshBuildInput) {
    this.#input = structuredClone(input);
  }
  build(view: WaterMeshViewInput): Result<WaterMeshViewReceipt, AssetError> {
    return buildWaterMeshViewWithState(this.#input, view, this.#state);
  }
}

export function buildWaterMeshView(
  input: WaterMeshBuildInput,
  view: WaterMeshViewInput,
): Result<WaterMeshViewReceipt, AssetError> {
  return buildWaterMeshViewWithState(input, view, meshBuildState());
}

const validOrderedBounds = (inner: Readonly<{ minM: Vec2; maxM: Vec2 }> | undefined): boolean =>
  inner === undefined ||
  (finite2(inner.minM) &&
    finite2(inner.maxM) &&
    inner.minM[0] < inner.maxM[0] &&
    inner.minM[1] < inner.maxM[1]);

function appendFarTiles(
  input: WaterMeshBuildInput,
  active: readonly WaterMeshBodyInput[],
  zoneBounds: Box2,
  maxLod: number,
  lodScaleM: number,
  renderIndices: ReadonlyMap<string, number>,
  selected: WaterMeshTileInstance[],
): Result<number, AssetError> {
  const far = input.far;
  const hasOcean = active.some((b) => b.type === 'ocean');
  if (far?.ownerGuid !== undefined && !hasOcean && !active.some((b) => b.guid === far.ownerGuid))
    return fail('an active WaterMesh body matching the explicit no-Ocean far owner', {
      ownerGuid: far.ownerGuid,
    });
  if (
    !far?.materialKey ||
    !(far.extentM[0] > 0 && far.extentM[1] > 0) ||
    (!hasOcean && (far.ownerGuid === undefined || far.waterLevelM === undefined))
  )
    return ok(0);
  const inner = far.innerBoundsXZ;
  if (!validOrderedBounds(inner))
    return fail('finite ordered far-mesh inner bounds', { innerBoundsXZ: inner });
  const fb = inner ? { min: inner.minM, max: inner.maxM } : zoneBounds;
  const [sx, sz] = far.extentM;
  const x0 = fb.min[0] - sx,
    z0 = fb.min[1] - sz,
    x1 = fb.max[0],
    z1 = fb.max[1],
    ringW = x1 - x0 + sx,
    innerD = fb.max[1] - fb.min[1];
  const sea = active.filter((b) => b.type === 'ocean').sort((a, b) => b.priority - a.priority)[0];
  const owner = sea ?? active.find((b) => b.guid === far.ownerGuid);
  if (!owner) return ok(0);
  const extents: readonly (readonly [number, number, number, number])[] = [
    [x0, z0, ringW, sz / 2],
    [x0, z0 + sz / 2, ringW, sz / 2],
    [x0, z1, ringW, sz / 2],
    [x0, z1 + sz / 2, ringW, sz / 2],
    [x0, z0 + sz, sx / 2, innerD],
    [x0 + sx / 2, z0 + sz, sx / 2, innerD],
    [x1, z0 + sz, sx / 2, innerD],
    [x1 + sx / 2, z0 + sz, sx / 2, innerD],
  ];
  for (const [x, z, width, depth] of extents) {
    const node: Node = {
      x,
      z,
      size: Math.max(width, depth),
      extentXZ: [width, depth],
      depth: 0,
      owner,
      full: true,
    };
    const inst = tileInstance({
      node,
      lod: maxLod,
      treeDepth: maxLod,
      renderIndices,
      materialKey: far.materialKey,
      far: true,
      extentXZ: [width, depth],
      tessellationFactor: input.tessellationFactor,
      lodScaleM,
    });
    selected.push(
      !sea && far.waterLevelM !== undefined
        ? Object.freeze({
            ...inst,
            waterYM: far.waterLevelM,
            yMinM: far.waterLevelM,
            yMaxM: far.waterLevelM,
          })
        : inst,
    );
  }
  return ok(extents.length);
}

function buildOwnerBuckets(
  selected: readonly WaterMeshTileInstance[],
  tessellationFactor: number,
  templateCache: WaterMeshBuildState['templates'],
): Result<WaterMeshBucket[], AssetError> {
  const grouped = new Map<string, WaterMeshTileInstance[]>();
  for (const inst of selected) {
    const key = JSON.stringify([inst.materialKey, inst.densityKey, inst.densityIndex, inst.far]);
    const list = grouped.get(key) ?? [];
    list.push(inst);
    grouped.set(key, list);
  }
  const templateKeys = new Set(
    [...grouped.values()].map((list) => {
      const f = requireWaterValue(list[0]);
      return JSON.stringify([f.densityIndex, f.far]);
    }),
  );
  let vBudget = 0,
    iBudget = 0;
  for (const key of templateKeys) {
    const [densityIndex, far] = JSON.parse(key) as [number, boolean];
    const quads = far ? 1 : Math.max(2, 2 ** Math.max(0, tessellationFactor - densityIndex));
    vBudget += (quads + 1) ** 2;
    iBudget += quads ** 2 * 6;
  }
  if (
    !Number.isSafeInteger(vBudget) ||
    !Number.isSafeInteger(iBudget) ||
    vBudget > MAX_WATER_MESH_TEMPLATE_SET_VERTICES ||
    iBudget > MAX_WATER_MESH_TEMPLATE_SET_INDICES
  )
    return fail('WaterMesh template set within the aggregate vertex/index allocation budget', {
      templateCount: templateKeys.size,
      templateVertexBudget: vBudget,
      templateIndexBudget: iBudget,
      vertexBudget: MAX_WATER_MESH_TEMPLATE_SET_VERTICES,
      indexBudget: MAX_WATER_MESH_TEMPLATE_SET_INDICES,
    });
  const buckets: WaterMeshBucket[] = [];
  for (const instances of grouped.values()) {
    const first = requireWaterValue(instances[0]);
    const templateKey = JSON.stringify([first.densityIndex, first.far]);
    let template = templateCache.get(templateKey);
    if (!template) {
      const built = waterMeshGridTemplate(tessellationFactor, first.densityIndex, first.far);
      if (!built.ok) return built;
      template = built.value;
      templateCache.set(templateKey, template);
    }
    const ownerGroups = new Map<string, WaterMeshTileInstance[]>();
    for (const inst of instances) {
      const key = JSON.stringify([inst.ownerGuid, inst.ownerGeneration]);
      const list = ownerGroups.get(key) ?? [];
      list.push(inst);
      ownerGroups.set(key, list);
    }
    const ownerDraws: WaterMeshOwnerDraw[] = [];
    for (const ownerInstances of ownerGroups.values()) {
      const d = requireWaterValue(ownerInstances[0]);
      const packed = serialize(
        ownerInstances,
        [...new Set(ownerInstances.map((i) => i.materialKey))].sort(),
        [...new Set(ownerInstances.map((i) => i.densityKey))].sort((a, b) => a - b),
      );
      ownerDraws.push(
        Object.freeze({
          drawKey: JSON.stringify([
            d.ownerGuid,
            d.ownerGeneration,
            d.materialKey,
            d.densityKey,
            d.densityIndex,
            d.far,
          ]),
          ownerGuid: d.ownerGuid,
          ownerGeneration: d.ownerGeneration,
          instances: Object.freeze(ownerInstances),
          instanceBytes: packed.bytes,
          coverageBytes: packed.coverageBytes,
          layout: packed.receipt,
          ...template,
        }),
      );
    }
    ownerDraws.sort(
      (a, b) => a.ownerGuid.localeCompare(b.ownerGuid) || a.ownerGeneration - b.ownerGeneration,
    );
    buckets.push(
      Object.freeze({
        materialKey: first.materialKey,
        densityKey: first.densityKey,
        densityIndex: first.densityIndex,
        instances: Object.freeze(instances),
        ...template,
        ownerDraws: Object.freeze(ownerDraws),
      }),
    );
  }
  buckets.sort(
    (a, b) =>
      a.materialKey.localeCompare(b.materialKey) ||
      a.densityKey - b.densityKey ||
      a.densityIndex - b.densityIndex,
  );
  return ok(buckets);
}

function selectNearTiles(
  input: WaterMeshBuildInput,
  view: WaterMeshViewInput,
  state: WaterMeshBuildState,
  active: readonly WaterMeshBodyInput[],
  bounds: Box2,
  worldSize: number,
  treeDepth: number,
  lodScaleM: number,
  renderIndices: ReadonlyMap<string, number>,
) {
  if (input.nearMesh !== 'gpu' && state.root === undefined)
    state.root = createNode(bounds.min[0], bounds.min[1], worldSize, 0, treeDepth, active, bounds);
  const root = state.root;
  const selected: WaterMeshTileInstance[] = [];
  const lodDomain: LodDomain = {
    view,
    leafSize: input.tileSizeM,
    lodScale: input.lodScale,
    treeDepth,
    rootOriginXZ: bounds.min,
    maxLod: Math.min(treeDepth, Math.max(0, input.tessellationFactor - 1)),
  };
  const emit = (
    node: Node,
    layer: Candidate,
    lod: number,
    heightMorph01: number,
    rings: PathsD,
    materialKey: string,
  ) => {
    const coverageRings = localCoverageRings(rings);
    if (coverageRings.length === 0) return;
    const drawNode: Node = { ...node, owner: layer.owner };
    delete drawNode.transition;
    delete drawNode.transitionMaterialKey;
    if (layer.transition !== undefined) drawNode.transition = layer.transition;
    if (layer.transitionMaterialKey !== undefined)
      drawNode.transitionMaterialKey = layer.transitionMaterialKey;
    selected.push(
      tileInstance({
        node: drawNode,
        lod,
        treeDepth,
        renderIndices,
        materialKey,
        far: false,
        extentXZ: node.extentXZ,
        tessellationFactor: input.tessellationFactor,
        lodScaleM,
        heightMorph01,
        coverageRings,
        cameraRelativeXZ: [view.observerM[0] - node.x, view.observerM[2] - node.z],
      }),
    );
  };
  const traverse = (node: Node) => {
    if (!node.owner || !nodeViewIntersects(view, node)) return;
    const layers = layersForNode(node);
    const layerLods = new Map(layers.map((l) => [l, chooseLayerLod(node, l, lodDomain)]));
    const needsFiner = layers.some(
      (l) =>
        layerViewIntersects(view, node, l) &&
        requireWaterValue(layerLods.get(l)).lod < treeDepth - node.depth,
    );
    if (node.full && needsFiner && node.depth < treeDepth)
      subdivideNode(node, treeDepth, active, bounds);
    if (node.children && !(node.full && !needsFiner)) {
      node.children.forEach(traverse);
      return;
    }
    let claimed: PathsD = [];
    let tilePaths = state.paths.get(node);
    if (!tilePaths) {
      tilePaths = new Map();
      state.paths.set(node, tilePaths);
    }
    const pathsFor = (body: WaterMeshBodyInput): PathsD => {
      let paths = tilePaths.get(body);
      if (!paths) {
        paths = clipBodyToTile(body, node);
        tilePaths.set(body, paths);
      }
      return paths;
    };
    for (const layer of layers) {
      if (!layerViewIntersects(view, node, layer)) continue;
      const lod = requireWaterValue(layerLods.get(layer));
      const bodyPaths = pathsFor(layer.owner);
      if (bodyPaths.length === 0) continue;
      const visible = claimed.length
        ? differenceD(bodyPaths, claimed, FillRule.EvenOdd, 6)
        : bodyPaths;
      const morph = heightMorphForLowestLod(lod);
      if (layer.transition && layer.transitionMaterialKey) {
        const tPaths = pathsFor(layer.transition);
        emit(
          node,
          { owner: layer.owner },
          lod.logicalLod,
          morph,
          differenceD(visible, tPaths, FillRule.EvenOdd, 6),
          layer.owner.materialKey,
        );
        emit(
          node,
          layer,
          lod.logicalLod,
          morph,
          intersectD(visible, tPaths, FillRule.EvenOdd, 6),
          layer.transitionMaterialKey,
        );
      } else
        emit(node, { owner: layer.owner }, lod.logicalLod, morph, visible, layer.owner.materialKey);
      claimed = claimed.length ? unionD(claimed, bodyPaths, FillRule.EvenOdd, 6) : bodyPaths;
    }
  };
  if (root) traverse(root);
  const leafNodes: Node[] = [];
  const collect = (node: Node) => {
    if (node.children && !node.full) node.children.forEach(collect);
    else if (node.owner) leafNodes.push(node);
  };
  if (root) collect(root);
  const visible = leafNodes.filter((n) =>
    layersForNode(n).some((l) => layerViewIntersects(view, n, l)),
  );
  return { selected, leafNodes, visible };
}

function buildWaterMeshViewWithState(
  input: WaterMeshBuildInput,
  view: WaterMeshViewInput,
  state: WaterMeshBuildState,
): Result<WaterMeshViewReceipt, AssetError> {
  const domain = prepareWaterMeshDomain(input, view);
  if (!domain.ok) return domain;
  const { lodScaleM, halfTilesX, halfTilesZ, dimension, treeDepth } = domain.value;
  const active = input.bodies.filter((b) => b.visible && b.affectsWaterMesh);
  if (input.nearMesh === 'gpu' && active.some((b) => b.transitionContinuity !== undefined))
    return fail(
      'terminal continuity support from the CPU WaterMesh producer; GPU traversal does not publish this optional payload',
      input.nearMesh,
    );
  const renderIndices = new Map(
    [...new Set(active.map((b) => b.guid))].sort().map((guid, i) => [guid, i + 1]),
  );
  const worldSize = dimension * input.tileSizeM;
  const zoneBounds: Box2 = {
    min: input.originXZ,
    max: [input.originXZ[0] + input.extentM[0], input.originXZ[1] + input.extentM[1]],
  };
  const cx =
    Math.round((input.originXZ[0] + input.extentM[0] * 0.5) / input.tileSizeM) * input.tileSizeM;
  const cz =
    Math.round((input.originXZ[1] + input.extentM[1] * 0.5) / input.tileSizeM) * input.tileSizeM;
  const bounds: Box2 = {
    min: [cx - halfTilesX * input.tileSizeM, cz - halfTilesZ * input.tileSizeM],
    max: [cx + halfTilesX * input.tileSizeM, cz + halfTilesZ * input.tileSizeM],
  };
  if (
    !finite(worldSize) ||
    !finite2(zoneBounds.max) ||
    !finite2(bounds.min) ||
    !finite2(bounds.max)
  )
    return fail('finite WaterMesh quadtree world extent', {
      dimension,
      tileSizeM: input.tileSizeM,
      originXZ: input.originXZ,
      extentM: input.extentM,
    });
  const { selected, leafNodes, visible } = selectNearTiles(
    input,
    view,
    state,
    active,
    bounds,
    worldSize,
    treeDepth,
    lodScaleM,
    renderIndices,
  );
  const farResult = appendFarTiles(
    input,
    active,
    zoneBounds,
    treeDepth,
    lodScaleM,
    renderIndices,
    selected,
  );
  if (!farResult.ok) return farResult;
  const continuity = buildWaterMeshContinuity(selected, active);
  if (!continuity.ok) return continuity;
  for (let i = 0; i < selected.length; i++) selected[i] = requireWaterValue(continuity.value[i]);
  const bucketsRes = buildOwnerBuckets(selected, input.tessellationFactor, state.templates);
  if (!bucketsRes.ok) return bucketsRes;
  const allInstances = Object.freeze(bucketsRes.value.flatMap((b) => b.instances));
  const packed = serialize(
    allInstances,
    [...new Set(allInstances.map((i) => i.materialKey))].sort(),
    [...new Set(allInstances.map((i) => i.densityKey))].sort((a, b) => a - b),
  );
  const selectedTileCount = new Set(
    allInstances.filter((i) => !i.far).map((i) => JSON.stringify([i.originXZ, i.extentXZ, i.lod0])),
  ).size;
  return ok(
    Object.freeze({
      zoneGuid: input.zoneGuid,
      zoneGeneration: input.zoneGeneration,
      viewId: view.viewId,
      treeDepth,
      leafCount: leafNodes.length,
      visibleLeafCount: visible.length,
      selectedTileCount,
      farInstanceCount: farResult.value,
      buckets: Object.freeze(bucketsRes.value),
      instances: allInstances,
      instanceBytes: packed.bytes,
      coverageBytes: packed.coverageBytes,
      layout: packed.receipt,
    }),
  );
}
