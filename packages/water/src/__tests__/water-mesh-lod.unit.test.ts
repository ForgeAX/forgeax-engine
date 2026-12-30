import { describe, expect, it } from 'vitest';
import type { Vec2, Vec3 } from '../contracts.js';
import {
  createWaterFrustumFromPlanes,
  traverseWaterTileTreeForView,
  WATER_MESH_INSTANCE_STRIDE_BYTES,
  WATER_TILE_INSTANCE_FLAGS,
  type WaterBounds3D,
  type WaterFrustumPlane,
  WaterSurfaceQuadtree,
  WaterTileTreeBuilder,
  type WaterTileTreeBuilderBody,
} from '../water-mesh.js';

function requiredFixtureValue<T>(value: T | null | undefined): T {
  if (value === undefined || value === null) throw new Error('Required fixture value is missing');
  return value;
}

interface UnpackedTileInstance {
  readonly centerXZ: Vec2;
  readonly originXZ: Vec2;
  readonly extentXZ: Vec2;
  readonly cameraRelativeXZ: Vec2;
  readonly lod0: number;
  readonly maxMorphLod: number;
  readonly densityIndex: number;
  readonly quadsPerEdge: number;
  readonly heightMorph01: number;
  readonly lodScaleM: number;
  readonly shouldMorph: boolean;
  readonly canMorphTwice: boolean;
  readonly far: boolean;
}

interface TestZoneInput {
  readonly originXZ: Vec2;
  readonly extentM: Vec2;
  readonly tileSizeM: number;
  readonly tessellationFactor: number;
  readonly lodScale: number;
  readonly bodies: readonly WaterTileTreeBuilderBody[];
}

interface TestViewInput {
  readonly observerM: Vec3;
  readonly frustumPlanes?: readonly WaterFrustumPlane[];
  readonly occluded?: (bounds: WaterBounds3D) => boolean;
}

const defaultOceanBody: WaterTileTreeBuilderBody = {
  bodyType: 'ocean',
  materialKey: 'water',
  waterBodyIndex: 1,
  overlapMaterialPriority: 0,
  surfaceBaseHeightM: 0,
  maxWaveHeightM: 0,
  boundsM: { minM: [-1024, -16, -1024], maxM: [1024, 0, 1024] },
};

const makeZone = (
  extentM: Vec2,
  tessellationFactor: number,
  bodies: readonly WaterTileTreeBuilderBody[] = [defaultOceanBody],
): TestZoneInput => ({
  originXZ: [0, 0],
  extentM,
  tileSizeM: 8,
  tessellationFactor,
  lodScale: 1,
  bodies,
});

function buildQuadTree(input: TestZoneInput): WaterSurfaceQuadtree {
  const halfX = input.extentM[0] * 0.5;
  const halfZ = input.extentM[1] * 0.5;
  const halfTilesX = Math.max(1, Math.round(halfX / input.tileSizeM));
  const halfTilesZ = Math.max(1, Math.round(halfZ / input.tileSizeM));
  const builder = new WaterTileTreeBuilder();
  builder.init({
    waterZoneBoundsXZ: {
      minM: [input.originXZ[0] - halfX, input.originXZ[1] - halfZ],
      maxM: [input.originXZ[0] + halfX, input.originXZ[1] + halfZ],
    },
    extentInTilesXZ: [halfTilesX, halfTilesZ],
    tileSizeM: input.tileSizeM,
  });
  for (const b of input.bodies) {
    builder.addWaterBody(b);
  }
  const qt = new WaterSurfaceQuadtree();
  builder.buildTileTree(qt, input.originXZ);
  return qt;
}

function traverseAndUnpack(
  quadTree: WaterSurfaceQuadtree,
  input: TestZoneInput,
  view: TestViewInput,
) {
  const frustum =
    view.frustumPlanes !== undefined ? createWaterFrustumFromPlanes(view.frustumPlanes) : undefined;
  let occlusionCullingResults: boolean[] | undefined;
  let occlusionCullingFarMeshOffset: number | undefined;
  if (view.occluded !== undefined) {
    const computed = quadTree.computeNodeBounds(0, 0, true);
    occlusionCullingResults = computed.bounds.map((b) => view.occluded?.(b) === true);
    occlusionCullingFarMeshOffset = computed.farMeshOffset;
  }

  const traversal = traverseWaterTileTreeForView({
    quadTree,
    observerPositionM: view.observerM,
    tessellationFactor: input.tessellationFactor,
    lodScale: input.lodScale,
    frustum,
    occlusionCullingResults,
    occlusionCullingFarMeshOffset,
  });

  const dv = new DataView(
    traversal.instanceBytes.buffer,
    traversal.instanceBytes.byteOffset,
    traversal.instanceBytes.byteLength,
  );
  const instances: UnpackedTileInstance[] = [];
  for (const bucket of traversal.buckets) {
    for (let i = 0; i < bucket.instanceCount; i++) {
      const base = (bucket.firstInstance + i) * WATER_MESH_INSTANCE_STRIDE_BYTES;
      const centerX = dv.getFloat32(base + 0, true);
      const centerZ = dv.getFloat32(base + 8, true);
      const packedChannel = dv.getUint32(base + 16, true);
      const heightMorph01 = dv.getFloat32(base + 20, true);
      const scaleX = dv.getFloat32(base + 24, true);
      const scaleZ = dv.getFloat32(base + 28, true);

      const lod0 = packedChannel & 0xff;
      const shouldMorph = (packedChannel & WATER_TILE_INSTANCE_FLAGS.SHOULD_MORPH) !== 0;
      const canMorphTwice = (packedChannel & WATER_TILE_INSTANCE_FLAGS.CAN_MORPH_TWICE) !== 0;
      const far = (packedChannel & WATER_TILE_INSTANCE_FLAGS.FAR_MESH) !== 0;
      const originX = centerX - scaleX * 0.5;
      const originZ = centerZ - scaleZ * 0.5;
      instances.push({
        centerXZ: [centerX, centerZ],
        originXZ: [originX, originZ],
        extentXZ: [scaleX, scaleZ],
        cameraRelativeXZ: [view.observerM[0] - originX, view.observerM[2] - originZ],
        lod0,
        maxMorphLod: lod0 + (canMorphTwice ? 2 : shouldMorph ? 1 : 0),
        densityIndex: bucket.densityIndex,
        quadsPerEdge: bucket.numQuadsPerTileSide,
        heightMorph01,
        lodScaleM: traversal.constants.lodScaleM,
        shouldMorph,
        canMorphTwice,
        far,
      });
    }
  }

  return { traversal, instances };
}

describe('WaterMesh LOD selection (WaterSurfaceQuadtree)', () => {
  it('retains QuadTree preparation while matching fresh builds for changing views', () => {
    const input = makeZone([256, 256], 4);
    const retainedTree = buildQuadTree(input);
    const views: TestViewInput[] = [
      { observerM: [0, 8, 1000] },
      { observerM: [0, 8, 8] },
      {
        observerM: [32, 8, -32],
        frustumPlanes: [{ normal: [1, 0, 0], distance: 0 }],
        occluded: (bounds) => bounds.minM[2] > 0,
      },
      { observerM: [0, 8, 1000] },
    ];
    for (const view of views) {
      const retained = traverseAndUnpack(retainedTree, input, view);
      const fresh = traverseAndUnpack(buildQuadTree(input), input, view);
      expect(retained.traversal.instanceBytes).toEqual(fresh.traversal.instanceBytes);
      expect(retained.traversal.buckets).toEqual(fresh.traversal.buckets);
    }
    const first = traverseAndUnpack(retainedTree, input, requiredFixtureValue(views[0]));
    const next = traverseAndUnpack(retainedTree, input, requiredFixtureValue(views[0]));
    expect(first.traversal.densityMeshes[0]?.meshAsset).toBe(
      next.traversal.densityMeshes[0]?.meshAsset,
    );
    expect(first.traversal.instanceBytes).not.toBe(next.traversal.instanceBytes);
  });

  it('owns a detached QuadTree snapshot across caller edits', () => {
    const mutableInput = structuredClone(makeZone([256, 256], 4));
    const expected = structuredClone(mutableInput);
    const retainedTree = buildQuadTree(mutableInput);
    Object.assign(mutableInput, { originXZ: [512, 512] as const });
    const view: TestViewInput = { observerM: [0, 8, 8] };
    expect(traverseAndUnpack(retainedTree, expected, view).traversal.instanceBytes).toEqual(
      traverseAndUnpack(buildQuadTree(expected), expected, view).traversal.instanceBytes,
    );
    expect(traverseAndUnpack(retainedTree, expected, view).traversal.instanceBytes).not.toEqual(
      traverseAndUnpack(buildQuadTree(mutableInput), mutableInput, view).traversal.instanceBytes,
    );
  });

  it.each([0, 1])('retains leaf tiles for the two-quad grid budget %s', (tessellationFactor) => {
    const input = makeZone([16, 16], tessellationFactor);
    const { instances } = traverseAndUnpack(buildQuadTree(input), input, {
      observerM: [0, 1000, 0],
    });
    expect(instances).toHaveLength(4);
    for (const tile of instances) {
      expect(tile).toMatchObject({ lod0: 0, maxMorphLod: 0, quadsPerEdge: 2, shouldMorph: false });
    }
  });

  it('selects logical LOD one beyond the two-scale nearest-distance threshold while keeping LowestLOD = treeDepth - 1', () => {
    // treeDepth = 1 (16 / 8 = 2 tiles/edge), observer at x = 25 (inside GetLODDistance(1, 8)=32 so root splits, > GetLODDistance(0, 8)=16 for far tiles)
    const minInput = makeZone([16, 16], 2);
    const minTree = traverseAndUnpack(buildQuadTree(minInput), minInput, {
      observerM: [20, 0, 0],
    });
    expect(minTree.instances).toHaveLength(4);
    expect(minTree.instances.every((t) => t.extentXZ[0] === 8 && t.extentXZ[1] === 8)).toBe(true);
    expect(
      minTree.instances.some((t) => t.lod0 === 1 && t.densityIndex === 0 && t.quadsPerEdge === 4),
    ).toBe(true);

    // treeDepth = 2 (32 / 8 = 4 tiles/edge), observer at Y = 100 -> lowestLod = 1 (4 depth-1 tiles of 16x16)
    const twoLevelInput = makeZone([32, 32], 2);
    const twoLevel = traverseAndUnpack(buildQuadTree(twoLevelInput), twoLevelInput, {
      observerM: [0, 100, 0],
    });
    expect(twoLevel.instances).toHaveLength(4);
    expect(twoLevel.instances[0]).toMatchObject({
      extentXZ: [16, 16],
      lod0: 1,
      densityIndex: 0,
      quadsPerEdge: 4,
      shouldMorph: true,
      canMorphTwice: false,
    });
  });

  it('decouples spatial maxLod (treeDepth - 1) from mesh bucket densityCount', () => {
    const input = makeZone([256, 256], 4);
    const qt = buildQuadTree(input);
    const distant = traverseAndUnpack(qt, input, { observerM: [0, 1000, 0] });
    expect(distant.instances).toHaveLength(4);
    expect(distant.instances[0]).toMatchObject({
      extentXZ: [128, 128],
      lod0: 4,
      densityIndex: 0,
      quadsPerEdge: 16,
      shouldMorph: true,
      canMorphTwice: true,
    });

    const nearby = traverseAndUnpack(qt, input, { observerM: [0, 8, 130] });
    for (const tile of nearby.instances) {
      const spatialLod = Math.log2(tile.extentXZ[0] / input.tileSizeM);
      const densityDelta = tile.lod0 - spatialLod;
      expect(tile.lod0).toBeGreaterThanOrEqual(spatialLod);
      const effectiveDensity = Math.min(densityDelta, input.tessellationFactor - 1);
      expect(tile.densityIndex).toBe(effectiveDensity);
      expect(tile.quadsPerEdge).toBe(
        Math.max(2, 2 ** Math.max(0, input.tessellationFactor - effectiveDensity)),
      );
    }
  });

  type MorphBandScenario = 'minimum-scale' | 'exhausted-density' | 'distant-density';
  type TileEdgeSide = 'left' | 'right' | 'top' | 'bottom';

  function buildMorphBandScenario(scenario: MorphBandScenario): {
    readonly input: TestZoneInput;
    readonly observerM: readonly [number, number, number];
    readonly exhausted: boolean;
  } {
    const exhausted = scenario !== 'minimum-scale';
    if (!exhausted) {
      return {
        input: { ...makeZone([256, 256], 8), lodScale: 0.5 },
        observerM: [3.7, 8, 20.3],
        exhausted: false,
      };
    }
    return {
      input: {
        originXZ: [0, 0],
        extentM: [1024, 1024],
        tileSizeM: 16,
        tessellationFactor: 5,
        lodScale: 2,
        bodies: [
          {
            ...defaultOceanBody,
            polygonBatchesXZ: [
              [
                [-170, -115],
                [170, -100],
                [135, 160],
                [-130, 140],
              ],
            ],
          },
        ],
      },
      observerM: [410, scenario === 'distant-density' ? 4096 : 380, 440],
      exhausted: true,
    };
  }

  function computeMorphedTileEdge(
    tile: UnpackedTileInstance,
    side: TileEdgeSide,
  ): (readonly [number, number])[] {
    const f = Math.fround;
    const fract = (value: number) => value - Math.floor(value);
    const positions: (readonly [number, number])[] = [];
    for (let index = 0; index <= tile.quadsPerEdge; index++) {
      const t = f(index / tile.quadsPerEdge);
      const local =
        side === 'top' ? [t, 0] : side === 'bottom' ? [t, 1] : side === 'left' ? [0, t] : [1, t];
      const position = [f(local[0] * tile.extentXZ[0]), f(local[1] * tile.extentXZ[1])];
      const quadSize = [
        f(tile.extentXZ[0] / tile.quadsPerEdge),
        f(tile.extentXZ[1] / tile.quadsPerEdge),
      ];
      const cappedMaxMorphLod = Math.min(tile.maxMorphLod, tile.lod0 + 2);
      const fitsMorph = (qs: readonly number[]) =>
        requiredFixtureValue(qs[0]) * 4 <= tile.extentXZ[0] + 1e-4 &&
        requiredFixtureValue(qs[1]) * 4 <= tile.extentXZ[1] + 1e-4;
      const applyMorph = (qs: readonly number[], factor: number) => {
        for (const axis of [0, 1] as const) {
          const grid4 = f(requiredFixtureValue(qs[axis]) * 4);
          const offset = f(fract(f(requiredFixtureValue(position[axis]) / grid4)) - 0.5);
          if (Math.abs(offset) < 0.26) {
            position[axis] = f(
              requiredFixtureValue(position[axis]) + f(f(f(offset * factor) * grid4)),
            );
          }
        }
      };
      if (tile.shouldMorph && tile.lod0 < cappedMaxMorphLod && fitsMorph(quadSize)) {
        const dist0 = Math.hypot(
          f(requiredFixtureValue(position[0]) - tile.cameraRelativeXZ[0]),
          f(requiredFixtureValue(position[1]) - tile.cameraRelativeXZ[1]),
        );
        const distFactor0 = Math.min(1, Math.max(0, dist0 / (tile.lodScaleM * 2 ** tile.lod0) - 1));
        const factor0 = Math.min(1, tile.heightMorph01 + distFactor0);
        applyMorph(quadSize, factor0);
        const quadSize1 = [
          f(requiredFixtureValue(quadSize[0]) * 2),
          f(requiredFixtureValue(quadSize[1]) * 2),
        ];
        if (
          tile.canMorphTwice &&
          factor0 >= 1 &&
          tile.lod0 + 1 < cappedMaxMorphLod &&
          fitsMorph(quadSize1)
        ) {
          const dist1 = Math.hypot(
            f(requiredFixtureValue(position[0]) - tile.cameraRelativeXZ[0]),
            f(requiredFixtureValue(position[1]) - tile.cameraRelativeXZ[1]),
          );
          const factor1 = Math.min(
            1,
            Math.max(0, dist1 / (tile.lodScaleM * 2 ** (tile.lod0 + 1)) - 1),
          );
          applyMorph(quadSize1, factor1);
        }
      }
      positions.push([
        f(tile.originXZ[0] + requiredFixtureValue(position[0])),
        f(tile.originXZ[1] + requiredFixtureValue(position[1])),
      ]);
    }
    return positions;
  }

  function verifySharedTileEdgeOnAxis(
    a: UnpackedTileInstance,
    b: UnpackedTileInstance,
    axis: 0 | 1,
    cachedEdge: (tile: UnpackedTileInstance, side: TileEdgeSide) => (readonly [number, number])[],
  ): boolean {
    const along = 1 - axis;
    const lo = Math.max(
      requiredFixtureValue(a.originXZ[along]),
      requiredFixtureValue(b.originXZ[along]),
    );
    const hi = Math.min(
      requiredFixtureValue(a.originXZ[along]) + requiredFixtureValue(a.extentXZ[along]),
      requiredFixtureValue(b.originXZ[along]) + requiredFixtureValue(b.extentXZ[along]),
    );
    if (hi <= lo) return false;
    const aToB =
      requiredFixtureValue(a.originXZ[axis]) + requiredFixtureValue(a.extentXZ[axis]) ===
      b.originXZ[axis];
    const bToA =
      requiredFixtureValue(b.originXZ[axis]) + requiredFixtureValue(b.extentXZ[axis]) ===
      a.originXZ[axis];
    if (!aToB && !bToA) return false;
    const left = aToB ? a : b;
    const right = aToB ? b : a;
    const sideLeft: TileEdgeSide = axis === 0 ? 'right' : 'bottom';
    const sideRight: TileEdgeSide = axis === 0 ? 'left' : 'top';
    const sharedMorphRadiusM = left.lodScaleM * 2 ** Math.min(left.maxMorphLod, right.maxMorphLod);
    const inSharedBand = (point: readonly [number, number]) =>
      Math.hypot(point[0] - 3.7, point[1] - 20.3) <= sharedMorphRadiusM - 0.01;
    const strip = (tile: UnpackedTileInstance, side: TileEdgeSide) =>
      [
        ...new Set(
          cachedEdge(tile, side)
            .filter(inSharedBand)
            .map((point) => requiredFixtureValue(point[along]))
            .filter((value) => value >= lo - 0.0001 && value <= hi + 0.0001),
        ),
      ].sort((x, y) => x - y);
    const first = strip(left, sideLeft);
    const second = strip(right, sideRight);
    expect(first.length).toBe(second.length);
    for (let index = 0; index < first.length; index++) {
      expect(
        Math.abs(requiredFixtureValue(first[index]) - requiredFixtureValue(second[index])),
      ).toBeLessThan(0.0001);
    }
    return true;
  }

  function assertContinuousMorphBands(tiles: readonly UnpackedTileInstance[]): void {
    const cache = new Map<UnpackedTileInstance, Map<string, (readonly [number, number])[]>>();
    const cachedEdge = (tile: UnpackedTileInstance, side: TileEdgeSide) => {
      let sides = cache.get(tile);
      if (!sides) {
        sides = new Map();
        cache.set(tile, sides);
      }
      if (!sides.has(side)) sides.set(side, computeMorphedTileEdge(tile, side));
      return requiredFixtureValue(sides.get(side));
    };
    let segments = 0;
    let crossSize = 0;
    let mixedLod = 0;
    for (let aIndex = 0; aIndex < tiles.length; aIndex++) {
      for (let bIndex = aIndex + 1; bIndex < tiles.length; bIndex++) {
        const a = requiredFixtureValue(tiles[aIndex]);
        const b = requiredFixtureValue(tiles[bIndex]);
        if (Math.abs(a.lod0 - b.lod0) > 1) continue;
        for (const axis of [0, 1] as const) {
          if (!verifySharedTileEdgeOnAxis(a, b, axis, cachedEdge)) continue;
          segments++;
          if (a.extentXZ[axis] !== b.extentXZ[axis]) crossSize++;
          if (a.lod0 !== b.lod0) mixedLod++;
        }
      }
    }
    expect(segments).toBeGreaterThan(80);
    expect(crossSize).toBeGreaterThan(0);
    expect(mixedLod).toBeGreaterThan(0);
  }

  it.each([
    'minimum-scale',
    'exhausted-density',
    'distant-density',
  ] as const)('keeps 1-LOD morph bands continuous and clamps exhausted densities: %s', (scenario) => {
    const { input, observerM, exhausted } = buildMorphBandScenario(scenario);
    const { instances } = traverseAndUnpack(buildQuadTree(input), input, { observerM });
    const tiles = instances.filter((tile) => !tile.far);
    const treeDepth = Math.ceil(
      Math.log2(Math.max(input.extentM[0], input.extentM[1]) / input.tileSizeM),
    );
    const densityCount = Math.max(1, Math.min(treeDepth, input.tessellationFactor));

    for (const tile of tiles) {
      expect(tile.densityIndex).toBeGreaterThanOrEqual(0);
      expect(tile.densityIndex).toBeLessThan(densityCount);
      expect(tile.shouldMorph).toBe(tile.densityIndex !== densityCount - 1);
      expect(tile.canMorphTwice).toBe(tile.densityIndex < densityCount - 2);
      expect(tile.maxMorphLod).toBe(
        tile.lod0 + (tile.canMorphTwice ? 2 : tile.shouldMorph ? 1 : 0),
      );
    }

    if (exhausted) {
      expect(tiles.some((tile) => tile.extentXZ[0] >= 128)).toBe(true);
      if (scenario === 'distant-density') {
        expect(tiles.some((tile) => tile.quadsPerEdge === 2 && !tile.shouldMorph)).toBe(true);
      } else {
        expect(tiles.some((tile) => tile.densityIndex >= 2)).toBe(true);
      }
      return;
    }

    assertContinuousMorphBands(tiles);
  });
});

describe('WaterMesh pooling, bilinear base-height interpolation & subtree/occlusion pruning', () => {
  it('pools unit grid MeshAsset instances statically across independent zone traversals', () => {
    const firstInput = makeZone([64, 64], 3);
    const secondInput = makeZone([128, 128], 3);
    const first = traverseAndUnpack(buildQuadTree(firstInput), firstInput, {
      observerM: [0, 8, 0],
    });
    const second = traverseAndUnpack(buildQuadTree(secondInput), secondInput, {
      observerM: [16, 8, 16],
    });
    const firstDense = first.traversal.densityMeshes[0];
    const secondDense = second.traversal.densityMeshes[0];
    expect(firstDense).toBeDefined();
    expect(firstDense).toBe(secondDense);
    expect(firstDense?.meshAsset).toBe(secondDense?.meshAsset);
    expect(firstDense?.positions).toBe(secondDense?.positions);
    expect(firstDense?.indices).toBe(secondDense?.indices);
  });

  it('interpolates observer waterHeightForLodM bilinearly across adjacent water bodies of different heights', () => {
    const dualHeightInput: TestZoneInput = {
      originXZ: [0, 0],
      extentM: [64, 64],
      tileSizeM: 16,
      tessellationFactor: 4,
      lodScale: 1,
      bodies: [
        {
          bodyType: 'lake',
          materialKey: 'water',
          waterBodyIndex: 1,
          overlapMaterialPriority: 0,
          surfaceBaseHeightM: 0,
          boundsM: { minM: [-32, -8, -32], maxM: [0, 0, 32] },
          polygonBatchesXZ: [
            [
              [-32, -32],
              [0, -32],
              [0, 32],
              [-32, 32],
            ],
          ],
        },
        {
          bodyType: 'lake',
          materialKey: 'water',
          waterBodyIndex: 2,
          overlapMaterialPriority: 1,
          surfaceBaseHeightM: 32,
          boundsM: { minM: [0, 24, -32], maxM: [32, 32, 32] },
          polygonBatchesXZ: [
            [
              [0.01, -32],
              [32, -32],
              [32, 32],
              [0.01, 32],
            ],
          ],
        },
      ],
    };
    const qt = buildQuadTree(dualHeightInput);
    const heightAt = (observerX: number) =>
      traverseAndUnpack(qt, dualHeightInput, { observerM: [observerX, 60, 0] }).traversal.lodParams
        .waterHeightForLodM;

    const hLeft = heightAt(-6);
    const hCenter = heightAt(0);
    const hRight = heightAt(6);
    expect(hLeft).toBeLessThan(hCenter);
    expect(hCenter).toBeLessThan(hRight);
  });

  it('prunes homogeneous full subtrees into 1 root node and culls occluded quadrant tiles', () => {
    const prunedInput = makeZone([64, 64], 3);
    const prunedTree = buildQuadTree(prunedInput);
    expect(prunedTree.getNodeCount()).toBe(1);

    // Heterogeneous lake + island hole prevents collapsing around [0..16, 0..16] and occlusion culls that quadrant.
    const holeInput: TestZoneInput = {
      originXZ: [16, 16],
      extentM: [32, 32],
      tileSizeM: 8,
      tessellationFactor: 2,
      lodScale: 1,
      bodies: [
        {
          ...defaultOceanBody,
          boundsM: { minM: [0, -16, 0], maxM: [32, 0, 32] },
          polygonBatchesXZ: [
            [
              [23, 23],
              [33, 23],
              [33, 33],
              [23, 33],
            ],
          ],
        },
      ],
    };
    // Root splits into 4 explicit depth-1 nodes because of the island hole in [16..32, 16..32];
    // occluding the explicit [0..16, 0..16] depth-1 node suppresses all tiles in that quadrant.
    const holeTree = buildQuadTree(holeInput);
    const { instances } = traverseAndUnpack(holeTree, holeInput, {
      observerM: [16, 4, 16],
      occluded: (bounds) => bounds.maxM[0] <= 16 && bounds.maxM[2] <= 16,
    });

    const occludedQuadrant = instances.filter(
      (tile) =>
        tile.originXZ[0] >= 0 &&
        tile.originXZ[0] + tile.extentXZ[0] <= 16 &&
        tile.originXZ[1] >= 0 &&
        tile.originXZ[1] + tile.extentXZ[1] <= 16,
    );
    expect(occludedQuadrant).toHaveLength(0);
    expect(instances.length).toBeGreaterThan(0);
  });

  it('prevents double maxWaveHeightM bounds expansion when boundsAreWaveExpanded is set', () => {
    const wavePad = 3.5;
    const expanded = buildQuadTree({
      originXZ: [0, 0],
      extentM: [32, 32],
      tileSizeM: 16,
      tessellationFactor: 2,
      lodScale: 1,
      bodies: [
        {
          ...defaultOceanBody,
          boundsM: { minM: [0, -16, 0], maxM: [32, wavePad, 32] },
          maxWaveHeightM: wavePad,
          boundsAreWaveExpanded: true,
        },
      ],
    });
    const unexpanded = buildQuadTree({
      originXZ: [0, 0],
      extentM: [32, 32],
      tileSizeM: 16,
      tessellationFactor: 2,
      lodScale: 1,
      bodies: [
        {
          ...defaultOceanBody,
          boundsM: { minM: [0, -16, 0], maxM: [32, 0, 32] },
          maxWaveHeightM: wavePad,
        },
      ],
    });
    expect(expanded.getBoundsM().maxM[1]).toBeCloseTo(wavePad, 5);
    expect(unexpanded.getBoundsM().maxM[1]).toBeCloseTo(wavePad, 5);
  });

  it('retains both half-spaces when a lake polygon has vertices directly on QuadTree split lines', () => {
    // Mirrors R3 lake spline sampled with midpoints at x=0 and z=0 (exact QuadTree root split planes).
    const polyWithSplitLineVertices: readonly (readonly [number, number])[] = [
      [-22, -22],
      [0, -22],
      [22, -22],
      [22, 0],
      [22, 22],
      [0, 22],
      [-22, 22],
      [-22, 0],
    ];
    const lakeInput = {
      originXZ: [0, 0] as readonly [number, number],
      extentM: [64, 64] as readonly [number, number],
      tileSizeM: 4,
      tessellationFactor: 7,
      lodScale: 1.6,
      bodies: [
        {
          bodyType: 'lake' as const,
          waterBodyIndex: 1,
          overlapMaterialPriority: 1,
          materialKey: 'mat-lake',
          boundsM: {
            minM: [-22, -10, -22] as const,
            maxM: [22, 0.2, 22] as const,
          },
          boundsAreWaveExpanded: true,
          surfaceBaseHeightM: 0,
          maxWaveHeightM: 0.2,
          polygonBatchesXZ: [polyWithSplitLineVertices],
        },
      ],
    };
    const quadTree = buildQuadTree(lakeInput);
    const { instances } = traverseAndUnpack(quadTree, lakeInput, {
      observerM: [20, 10, 27],
    });
    const hasNegZ = instances.some((t) => t.originXZ[1] + t.extentXZ[1] * 0.5 < -4);
    const hasPosZ = instances.some((t) => t.originXZ[1] + t.extentXZ[1] * 0.5 > 4);
    const hasNegX = instances.some((t) => t.originXZ[0] + t.extentXZ[0] * 0.5 < -4);
    const hasPosX = instances.some((t) => t.originXZ[0] + t.extentXZ[0] * 0.5 > 4);
    expect(hasNegZ).toBe(true);
    expect(hasPosZ).toBe(true);
    expect(hasNegX).toBe(true);
    expect(hasPosX).toBe(true);
  });
});
