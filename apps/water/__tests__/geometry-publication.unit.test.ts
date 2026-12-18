import { createBoxGeometry } from '@forgeax/engine/geometry';
import { AssetGuid } from '@forgeax/engine/pack/guid';
import type { PhysicsSolverOutput } from '@forgeax/engine/physics';
import { encodeTerrainHeight } from '@forgeax/engine/terrain';
import { cookTerrain } from '@forgeax/engine/terrain/cook';
import { ok, type TerrainSource } from '@forgeax/engine/types';
import type { WaterQueryBodySnapshot } from '@forgeax/engine/water';
import { expect, it } from 'vitest';
import { validateAssetReferences } from '../../../packages/assets-runtime/src/prepare-payload';
import {
  createWaterTileConsumerState,
  geometryMeshReferences,
  sampleWaterTileCrossing,
} from '../geometry-publication';

it('retains the generated default material edge for private Pack admission', () => {
  const material = '00000000-0000-7000-8000-000000000001';
  const parsed = AssetGuid.parse(material);
  if (!parsed.ok) throw parsed.error;
  const mesh = {
    ...createBoxGeometry(2, 1, 3).unwrap(),
    materialSlots: [{ slotName: 'Default', defaultMaterial: parsed.value }],
  };
  const kind = (guid: string) => (guid === material ? 'material' : undefined);
  expect(validateAssetReferences(mesh, 'mesh-fixture', [], kind)?.code).toBe('asset-parse-failed');
  expect(
    validateAssetReferences(
      mesh,
      'mesh-fixture',
      geometryMeshReferences(mesh).map((guid) => ({ guid })),
      kind,
    ),
  ).toBeUndefined();
});

it('separates CPU tide queries from view-qualified LOD terrain across a seam and rejects late old-identity samples', () => {
  const n = 4;
  const columns = (n - 1) * 2 + 1;
  const heights = Float32Array.from(
    { length: columns * n },
    (_, i) => -2 + Math.sin((i % columns) * 0.7 + Math.floor(i / columns) * 0.5) * 0.5,
  );
  const terrain: TerrainSource = {
    columns,
    rows: n,
    spacing: 2,
    subsectionVertices: n,
    heights,
    weights: new Float32Array(columns * n).fill(1),
    layers: [{ material: 'bed', blend: 'weight' }],
  };
  const cooked = cookTerrain(terrain).unwrap();
  const waterBody = {
    guid: 'estuary-body',
    sceneGeneration: 2,
    binding: { kind: 'bound' as const, zoneGuid: 'zone-1', zoneGeneration: 1 },
    worldMatrixM: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
    exclusionVolumes: [],
    dependencies: [],
    asset: {
      kind: 'water-body' as const,
      type: 'lake' as const,
      baseHeightM: 0,
      maxWaveHeightM: 0,
      overlapPriority: 0,
      shapeDilationM: 0,
      surfaceMaterialGuid: '00000000-0000-7000-8000-000000000001',
      flags: { affectsWaterInfo: false, affectsWaterMesh: false, affectsLandscape: false },
      collision: { type: 'polygon' as const, enabled: false },
      spline: {
        closed: true,
        points: [
          { inputKey: 0, positionM: [-10, 0, -10], arriveTangentM: [0, 0, 0], leaveTangentM: [0, 0, 0], up: [0, 1, 0], rollAngle: 0, angleUnit: 'degrees' as const, widthM: 10, depthM: 2, velocityMPerSec: 0, audioIntensity: 0 },
          { inputKey: 1, positionM: [20, 0, -10], arriveTangentM: [0, 0, 0], leaveTangentM: [0, 0, 0], up: [0, 1, 0], rollAngle: 0, angleUnit: 'degrees' as const, widthM: 10, depthM: 2, velocityMPerSec: 0, audioIntensity: 0 },
          { inputKey: 2, positionM: [20, 0, 20], arriveTangentM: [0, 0, 0], leaveTangentM: [0, 0, 0], up: [0, 1, 0], rollAngle: 0, angleUnit: 'degrees' as const, widthM: 10, depthM: 2, velocityMPerSec: 0, audioIntensity: 0 },
          { inputKey: 3, positionM: [-10, 0, 20], arriveTangentM: [0, 0, 0], leaveTangentM: [0, 0, 0], up: [0, 1, 0], rollAngle: 0, angleUnit: 'degrees' as const, widthM: 10, depthM: 2, velocityMPerSec: 0, audioIntensity: 0 },
        ],
      },
      queryFootprint: [
        [-10, -10],
        [20, -10],
        [20, 20],
        [-10, 20],
      ],
    },
  } as unknown as WaterQueryBodySnapshot;

  const identity = {
    sourceGeneration: 2,
    viewIdentity: 'main-view',
    branch: 'forward-lod',
    sourceTimeSeconds: 0.5,
    simulationStep: 30,
  };
  const section0 = cooked.sections[0]!;
  const section1 = cooked.sections[1]!;
  const surfaceAt = (sectionIndex: number) => ({
    vertices: n,
    width: (n - 1) * terrain.spacing,
    lod: 0.5,
    neighbors: [0.5, 0.5, 0.5, 0.5],
    textureWidth: cooked.height.shape.extent.width,
    textureHeight: cooked.height.shape.extent.height,
    sectionIndex,
    heights: cooked.height.data,
    identity,
  });
  const tide = (_xz: readonly [number, number], t: number) => 0.4 * t;

  const beforeSeam = sampleWaterTileCrossing({
    terrain,
    submittedSurface: surfaceAt(0),
    submittedIdentity: identity,
    sectionOrigin: [section0.x, section0.z],
    waterBody,
    positionXZ: [5.5, 2.5],
    timeSeconds: 1.0,
    tideOffsetM: tide,
  });
  const afterSeam = sampleWaterTileCrossing({
    terrain,
    submittedSurface: surfaceAt(1),
    submittedIdentity: identity,
    sectionOrigin: [section1.x, section1.z],
    waterBody,
    positionXZ: [6.5, 2.5],
    timeSeconds: 2.0,
    tideOffsetM: tide,
  });
  expect(beforeSeam.ok).toBe(true);
  expect(afterSeam.ok).toBe(true);
  if (beforeSeam.ok && afterSeam.ok) {
    expect(beforeSeam.value.cpuWaterHeightM).toBeCloseTo(0.4, 5);
    expect(afterSeam.value.cpuWaterHeightM).toBeCloseTo(0.8, 5);
    expect(afterSeam.value.groundLodErrorM).toBeGreaterThanOrEqual(0);
  }

  // Tile residency + body re-allocation under the same entity ID.
  const state = createWaterTileConsumerState(2, 64);
  const tileBytes = Uint8Array.from(Array.from({ length: 4 }, () => encodeTerrainHeight(-1.5)).flat());
  expect(
    state.publishTiles({
      sourceGeneration: 2,
      sourceTimeSeconds: 1.0,
      simulationStep: 30,
      lastUseFence: 1,
      tiles: [{ sectionIndex: 0, width: 2, height: 2, bytes: tileBytes }],
    }).ok,
  ).toBe(true);

  state.allocateBody(42, 1, 2);
  const lateOldBodyOutput: PhysicsSolverOutput = {
    taskId: 10,
    entity: 42,
    entityGeneration: 1,
    sourceStep: 29,
    solveStep: 30,
    completedStep: 30,
    inputReleased: true,
    referenceTimeSeconds: 1.0,
    snapshotHash: 'old-hash',
    outputTimestampSeconds: 1.0,
    result: ok(new Uint8Array([1])),
  };
  // Body 42 is removed and re-allocated with generation 2 before the late answer arrives.
  state.allocateBody(42, 2, 3);
  expect(state.admitAsyncSample(42, lateOldBodyOutput, 2)).toBe('stale-owner');
  expect(state.selectAsyncSample(42, 2.0)?.current).toBeUndefined();
});
