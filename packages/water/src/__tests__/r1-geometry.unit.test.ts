import { readFileSync } from 'node:fs';
import { createBoxGeometry } from '@forgeax/engine-geometry';
import { AssetGuid, definePackageId } from '@forgeax/engine-pack/source';
import {
  type MeshAsset,
  ok,
  type WaterBodyAsset,
  type WaterBodySource,
} from '@forgeax/engine-types';
import { describe, expect, it } from 'vitest';
import {
  buildWaterBodyGeometry,
  clampOceanHeightOffsetM,
  computeRiverFlowColor,
  offsetGeneralPolygons2D,
  packWaterFlowData,
  triangulateGeneralPolygons2D,
  WATER_MAX_FLOW_VELOCITY_MPS,
  WATER_OCEAN_DEFAULT_EXTENT_M,
} from '../body-geometry.js';
import { compileWaterSpline, resolveWaterSplinePoints } from '../body-spline.js';
import { buildWaterPackOutputs } from '../pack-cook.js';
import { buildWaterPhysicsCandidateInput } from '../physics-candidate.js';
import { validateWaterAsset, validateWaterRuntimeAsset } from '../validate.js';

function requiredValue<T>(value: T | null | undefined): T {
  if (value === undefined || value === null) throw new Error('Required value is missing');
  return value;
}

const IDENTITY = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1] as const;

const riverMeshBodySetupEvidence = JSON.parse(
  readFileSync(new URL('./fixtures/river-mesh-bodysetup.json', import.meta.url), 'utf8'),
) as {
  readonly engine: string;
  readonly units: string;
  readonly convexCount: number;
  readonly convexElements: readonly Readonly<{
    index: number;
    identityTransform: boolean;
    localVerticesCm: readonly (readonly [number, number, number])[];
  }>[];
};

const makePoint = (
  inputKey: number,
  x: number,
  z: number,
  patch: Partial<WaterBodySource['spline']['points'][number]> = {},
): WaterBodySource['spline']['points'][number] => ({
  inputKey,
  positionM: [x, 2, z] as const,
  arriveTangentM: [1, 0, 0] as const,
  leaveTangentM: [1, 0, 0] as const,
  up: [0, 1, 0] as const,
  rollAngle: 0,
  angleUnit: 'degrees' as const,
  widthM: 4,
  depthM: 3,
  velocityMPerSec: 1,
  audioIntensity: 0,
  ...patch,
});

const makeBodySource = (
  type: WaterBodySource['type'],
  points: readonly WaterBodySource['spline']['points'][number][],
  closed = type === 'lake' || type === 'ocean',
): WaterBodySource => ({
  kind: 'water-body',
  type,
  spline: { closed, points },
  baseHeightM: 2,
  overlapPriority: 0,
  ...(type === 'ocean' ? { oceanExtentM: [20, 20] as const } : {}),
  surfaceMaterialGuid: '00000000-0000-7000-8000-000000000001',
  flags: {
    affectsWaterInfo: type !== 'custom',
    affectsWaterMesh: type !== 'custom',
    affectsLandscape: true,
  },
  collision: {
    type: type === 'river' ? 'river-prism' : type === 'ocean' ? 'box' : 'polygon',
    enabled: true,
    ...(type === 'lake' ? { channelDepthM: 6 } : {}),
    ...(type === 'ocean'
      ? { collisionHalfHeightM: 20, collisionHalfExtentsM: [20, 20] as const }
      : {}),
  },
  queryFootprint: [
    [-2, -2],
    [2, -2],
    [2, 2],
    [-2, 2],
  ],
});

const makeLoop = (positions: readonly (readonly [number, number])[]) =>
  positions.map(([x, z], inputKey) =>
    makePoint(inputKey, x, z, { arriveTangentM: [0, 0, 0], leaveTangentM: [0, 0, 0] }),
  );

function countUpwardFacingTriangles(mesh: MeshAsset | undefined): {
  readonly total: number;
  readonly upward: number;
} {
  if (!mesh?.indices) return { total: 0, upward: 0 };
  const positions = mesh.attributes.position as Float32Array;
  let total = 0;
  let upward = 0;
  for (let i = 0; i + 2 < mesh.indices.length; i += 3) {
    const a = requiredValue(mesh.indices[i]) * 3;
    const b = requiredValue(mesh.indices[i + 1]) * 3;
    const c = requiredValue(mesh.indices[i + 2]) * 3;
    const abx = requiredValue(positions[b]) - requiredValue(positions[a]);
    const abz = requiredValue(positions[b + 2]) - requiredValue(positions[a + 2]);
    const acx = requiredValue(positions[c]) - requiredValue(positions[a]);
    const acz = requiredValue(positions[c + 2]) - requiredValue(positions[a + 2]);
    // ForgeaX RH Y-up (+Y CCW): cross(AB, AC).y = abz * acx - abx * acz > 0
    const normalY = abz * acx - abx * acz;
    total += 1;
    if (normalY > 0) upward += 1;
  }
  return { total, upward };
}

describe(' Water R1 Body Geometry, Spline Compilation, Pack Cooking & Physics Candidates', () => {
  it('keeps River spline mesh and Ocean island-cutout stitch triangles +Y CCW front-facing', () => {
    const river = makeBodySource('river', [makePoint(0, 0, 0), makePoint(1, 8, 0)], false);
    const riverGeom = buildWaterBodyGeometry(river).unwrap();
    expect(riverGeom.riverSegments).toHaveLength(1);
    const riverWinding = countUpwardFacingTriangles(riverGeom.riverSegments[0]?.visibleMesh);
    expect(riverWinding.total).toBeGreaterThan(0);
    expect(riverWinding.upward).toBe(riverWinding.total);

    const oceanWithIsland = makeBodySource(
      'ocean',
      makeLoop([
        [-2, -2],
        [2, -2],
        [2, 2],
        [-2, 2],
      ]),
      true,
    );
    const oceanGeom = buildWaterBodyGeometry(oceanWithIsland).unwrap();
    const oceanWinding = countUpwardFacingTriangles(oceanGeom.visibleMesh);
    expect(oceanWinding.total).toBeGreaterThan(0);
    expect(oceanWinding.upward).toBe(oceanWinding.total);
    expect(oceanGeom.queryFootprint.holes).toHaveLength(1);
  });

  it('emits one River spline mesh & BodySetup-compatible convex hull set per control-point segment', () => {
    expect(riverMeshBodySetupEvidence.convexCount).toBeGreaterThan(0);
    const threePointRiver = makeBodySource(
      'river',
      [
        makePoint(0, 0, 0, { arriveTangentM: [8, 0, 0], leaveTangentM: [8, 0, 0], widthM: 4 }),
        makePoint(1, 8, 0, { arriveTangentM: [8, 0, 4], leaveTangentM: [8, 0, 4], widthM: 6 }),
        makePoint(2, 16, 4, { arriveTangentM: [8, 0, 4], leaveTangentM: [8, 0, 4], widthM: 4 }),
      ],
      false,
    );
    const geom = buildWaterBodyGeometry(threePointRiver).unwrap();
    expect(geom.riverSegments).toHaveLength(2);
    expect(geom.riverSegments[0]).toMatchObject({
      segmentIndex: 0,
      startPointIndex: 0,
      endPointIndex: 1,
      startKey: 0,
      endKey: 1,
    });
    expect(geom.riverSegments[1]).toMatchObject({
      segmentIndex: 1,
      startPointIndex: 1,
      endPointIndex: 2,
      startKey: 1,
      endKey: 2,
    });
    expect(geom.collisionDescriptor?.riverSegmentConvexes).toHaveLength(2);
    expect(geom.collisionDescriptor?.riverSegmentConvexes?.[0]?.length).toBe(
      riverMeshBodySetupEvidence.convexCount,
    );
  });

  it('encodes water flow vector magnitude & heading angle including negative velocity reversal', () => {
    expect(packWaterFlowData(0, 0)).toEqual([0, 0, 0, 0]);
    expect(packWaterFlowData(WATER_MAX_FLOW_VELOCITY_MPS * 0.5, Math.PI)).toEqual([0.5, 0.5, 0, 0]);

    // +X tangent -> angle 0; negative velocity flips direction by +PI -> normalized angle 0.5
    const forward = computeRiverFlowColor([1, 0, 0], 2.56);
    expect(forward[0]).toBeCloseTo(2.56 / WATER_MAX_FLOW_VELOCITY_MPS, 6);
    expect(forward[1]).toBeCloseTo(0, 6);

    const reversed = computeRiverFlowColor([1, 0, 0], -2.56);
    expect(reversed[0]).toBeCloseTo(2.56 / WATER_MAX_FLOW_VELOCITY_MPS, 6);
    expect(reversed[1]).toBeCloseTo(0.5, 6);
  });

  it('encloses Hermite spline height/depth extrema, honors linear/clamped modes, and bakes roll into quaternions', () => {
    const archedSpline = compileWaterSpline({
      closed: false,
      points: [
        makePoint(0, 0, 0, {
          positionM: [0, 0, 0],
          interpolationMode: 'curve-custom-tangent',
          leaveTangentM: [4, 12, 0],
          arriveTangentM: [4, 12, 0],
          depthM: 1,
          rollAngle: 30,
        }),
        makePoint(1, 10, 0, {
          positionM: [10, 0, 0],
          interpolationMode: 'curve-custom-tangent',
          arriveTangentM: [4, -12, 0],
          leaveTangentM: [4, -12, 0],
          depthM: 1,
          rollAngle: 0,
        }),
      ],
    });
    const bounds = archedSpline.calcBounds();
    expect(bounds.maxM[1]).toBeGreaterThan(1.0);
    expect(bounds.minFloorYM).toBeLessThan(0.0);

    const resolved = resolveWaterSplinePoints({
      closed: false,
      points: [
        makePoint(0, 0, 0, { up: [0.5, 0.8660254, 0] }),
        makePoint(1, 10, 0, { rollAngle: 0, interpolationMode: 'linear' }),
      ],
    });
    expect(Math.hypot(...requiredValue(resolved[0]?.rotationQuat))).toBeCloseTo(1, 6);
    expect(resolved[0]?.rotationQuat.slice(0, 3).some((c) => Math.abs(c) > 0.1)).toBe(true);
    expect(resolved[1]?.interpolationMode).toBe('linear');
  });

  it('triangulates constrained Lake polygons with holes and offsets ShapeDilation outer contours', () => {
    const squareOuter = [
      [-10, -10],
      [10, -10],
      [10, 10],
      [-10, 10],
    ] as const;
    const innerHole = [
      [-2, -2],
      [2, -2],
      [2, 2],
      [-2, 2],
    ] as const;
    const tris = triangulateGeneralPolygons2D([
      { outer: squareOuter, holes: [innerHole] },
    ]).unwrap();
    expect(tris.indices.length).toBeGreaterThan(0);

    const dilated = offsetGeneralPolygons2D(2.0, [{ outer: squareOuter, holes: [] }]);
    expect(dilated.length).toBeGreaterThan(0);

    const lakeSource: WaterBodySource = {
      ...makeBodySource(
        'lake',
        makeLoop([
          [-10, -10],
          [10, -10],
          [10, 10],
          [2, 10],
          [2, 2],
          [-2, 2],
          [-2, 10],
          [-10, 10],
        ]),
        true,
      ),
      shapeDilationM: 4,
    };
    const lakeGeom = buildWaterBodyGeometry(lakeSource).unwrap();
    expect(lakeGeom.visibleMesh).toBeDefined();
    expect(lakeGeom.waterInfoMesh).toBeDefined();
    expect(lakeGeom.dilatedWaterInfoMesh).toBeDefined();
    // ULakeCollisionComponent encloses the full [-10..10, -10..10] concave spline XZ bounds (expanded by auto-tangent bulge)
    const colXs = requiredValue(lakeGeom.collisionDescriptor).footprint.outer.map((pt) => pt[0]);
    const colZs = requiredValue(lakeGeom.collisionDescriptor).footprint.outer.map((pt) => pt[1]);
    expect(Math.min(...colXs)).toBeLessThanOrEqual(-10);
    expect(Math.max(...colXs)).toBeGreaterThanOrEqual(10);
    expect(Math.min(...colZs)).toBeLessThanOrEqual(-10);
    expect(Math.max(...colZs)).toBeGreaterThanOrEqual(10);
  });

  it('publishes SHA-256 digest-verified geometrySnapshots and rejects tampered runtime digests or self-intersecting rings', async () => {
    const packageId = definePackageId('019a0000-0000-7000-8000-000000000501');
    const lakeSource = makeBodySource(
      'lake',
      makeLoop([
        [-4, -4],
        [4, -4],
        [4, 4],
        [-4, 4],
      ]),
      true,
    );
    const packed = (await buildWaterPackOutputs({ lake: lakeSource }, { packageId })).unwrap();
    const cookedLake = packed.lake as WaterBodyAsset;
    expect(cookedLake.waterGeometryVersion).toBe(2);
    expect(cookedLake.geometrySnapshot?.queryFootprint.digest).toMatch(/^[0-9a-f]{64}$/);
    expect(validateWaterRuntimeAsset(cookedLake).ok).toBe(true);

    // Tampering with queryVolume while keeping the old SHA-256 digest fails runtime verification
    const tampered: WaterBodyAsset = {
      ...cookedLake,
      geometrySnapshot: {
        ...requiredValue(cookedLake.geometrySnapshot),
        queryVolume: {
          ...requiredValue(cookedLake.geometrySnapshot?.queryVolume),
          minimumYM: 999,
        },
      },
    };
    expect(validateWaterRuntimeAsset(tampered).ok).toBe(false);

    // Bow-tie self-intersecting queryFootprint is rejected at pack cook time
    const bowTie: WaterBodySource = {
      ...lakeSource,
      queryFootprint: [
        [-4, -4],
        [4, 4],
        [4, -4],
        [-4, 4],
      ],
    };
    expect((await buildWaterPackOutputs({ bad: bowTie }, { packageId })).ok).toBe(false);
  });

  it('enforces Custom (Transition) body rules: zero WaterInfo/WaterMesh participation and local customOverride mesh', async () => {
    const packageId = definePackageId('019a0000-0000-7000-8000-000000000502');
    const overrideGuid = '00000000-0000-7000-8000-000000000088';
    const boxMesh = createBoxGeometry(2, 1, 2).unwrap();

    const withoutOverride = buildWaterBodyGeometry({
      ...makeBodySource('custom', [makePoint(0, 0, 0), makePoint(1, 4, 0)], false),
      collision: { type: 'none', enabled: false },
    }).unwrap();
    expect(withoutOverride.visibleMesh).toBeUndefined();
    expect(withoutOverride.waterInfoMesh).toBeUndefined();
    expect(withoutOverride.affectsWaterInfo).toBe(false);
    expect(withoutOverride.affectsWaterMesh).toBe(false);

    const withOverride = buildWaterBodyGeometry(
      {
        ...makeBodySource('custom', [makePoint(0, 0, 0), makePoint(1, 4, 0)], false),
        customMeshOverrideGuid: overrideGuid,
        collision: { type: 'custom-mesh', enabled: true, meshGuid: overrideGuid },
      },
      { customOverride: boxMesh },
    ).unwrap();
    expect(withOverride.visibleMesh?.vertices).toBe(boxMesh.vertices);
    expect(withOverride.waterInfoMesh).toBeUndefined();
    expect(withOverride.collisionDescriptor?.customMesh?.meshGuid).toBe(overrideGuid);

    const packedCustom = (
      await buildWaterPackOutputs(
        {
          'custom/body': {
            ...makeBodySource('custom', [makePoint(0, 0, 0), makePoint(1, 4, 0)], false),
            customMeshOverrideGuid: overrideGuid,
            flags: { affectsWaterInfo: true, affectsWaterMesh: true, affectsLandscape: false },
            collision: { type: 'custom-mesh', enabled: true, meshGuid: overrideGuid },
          },
        },
        {
          packageId,
          readByGuid: async (id) =>
            AssetGuid.format(id) === overrideGuid ? ok(boxMesh) : ok(boxMesh),
        },
      )
    ).unwrap()['custom/body'] as WaterBodyAsset;
    expect(packedCustom.flags.affectsWaterInfo).toBe(false);
    expect(packedCustom.flags.affectsWaterMesh).toBe(false);
    expect(packedCustom.waterInfoMeshGuid).toBeUndefined();
    expect(packedCustom.dilatedWaterInfoMeshGuid).toBeUndefined();
  });

  it('aligns Ocean [512, 512]m default extent, heightOffsetM clamp, savedZoneLocationWorldXZ center, and 3D exclusion physics shapes', async () => {
    expect(WATER_OCEAN_DEFAULT_EXTENT_M).toEqual([512, 512]);
    expect(clampOceanHeightOffsetM(-5)).toBe(0);
    expect(clampOceanHeightOffsetM(2.5)).toBe(2.5);

    const packageId = definePackageId('019a0000-0000-7000-8000-000000000503');
    const actorTransform = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 10, 0, -20, 1];
    const oceanSource: WaterBodySource = {
      ...makeBodySource('ocean', [], true),
      savedZoneLocationWorldXZ: [30, 15],
      centerOnWaterZone: true,
    };
    const packed = (
      await buildWaterPackOutputs(
        { ocean: oceanSource },
        { packageId, bodyWorldTransformsM: { ocean: actorTransform } },
      )
    ).unwrap();
    const cookedOcean = packed.ocean as WaterBodyAsset;
    expect(cookedOcean.oceanCenterM).toEqual([20, 35]);

    const { oceanExtentM: _omitted, ...oceanWithoutExtent } = cookedOcean;
    expect(validateWaterAsset(oceanWithoutExtent).ok).toBe(true);
    expect(validateWaterAsset({ ...oceanWithoutExtent, oceanExtentM: [0, 512] }).ok).toBe(false);
    expect(validateWaterAsset({ ...oceanWithoutExtent, heightOffsetM: -1 }).ok).toBe(false);

    // 3D exclusion volume subtracts interior volume from Ocean physics candidate shapes
    const unexcluded = buildWaterPhysicsCandidateInput({
      entity: 1,
      sourceKey: 'ocean:main',
      revision: 1,
      body: cookedOcean,
      bodyWorldMatrixM: IDENTITY,
      exclusionVolumes: [],
    }).unwrap();
    expect(unexcluded.shapes.length).toBeGreaterThan(0);

    const carved = buildWaterPhysicsCandidateInput({
      entity: 1,
      sourceKey: 'ocean:main',
      revision: 2,
      body: cookedOcean,
      bodyWorldMatrixM: IDENTITY,
      exclusionVolumes: [
        {
          entity: 77,
          centerM: [20, 2, 35],
          halfExtentsM: [4, 10, 4],
          worldMatrixM: IDENTITY,
        },
      ],
    }).unwrap();
    expect(carved.shapes.length).toBeGreaterThan(unexcluded.shapes.length);

    // River physics candidate retains full affine sceneMatrix
    const affineMatrix = [0, 1, 0, 0, -2, 0.5, 0, 0, -0.3, 0.25, 3, 0, 4, 5, 6, 1];
    const cookedRiver = (
      await buildWaterPackOutputs(
        { river: makeBodySource('river', [makePoint(0, 0, 0), makePoint(1, 10, 0)], false) },
        { packageId },
      )
    ).unwrap().river as WaterBodyAsset;
    const riverCand = buildWaterPhysicsCandidateInput({
      entity: 2,
      sourceKey: 'river:main',
      revision: 1,
      body: cookedRiver,
      bodyWorldMatrixM: affineMatrix,
      exclusionVolumes: [],
    }).unwrap();
    expect(riverCand.sourceTransform?.sceneMatrix).toEqual(affineMatrix);
  });

  it('resolves limiting tangent at zero-tangent endpoints so +Z rivers preserve width without 180-degree bowtie self-intersection', () => {
    const rawPts = [
      makePoint(0, 0, 0, {
        interpMode: 'curve-clamped',
        arriveTangentM: [0, 0, 0],
        leaveTangentM: [0, 0, 0],
        widthM: 12,
      }),
      makePoint(1, 0, 20, {
        interpMode: 'curve-clamped',
        arriveTangentM: [0, 0, 20],
        leaveTangentM: [0, 0, 20],
        widthM: 12,
      }),
      makePoint(2, 0, 40, {
        interpMode: 'curve-clamped',
        arriveTangentM: [0, 0, 0],
        leaveTangentM: [0, 0, 0],
        widthM: 12,
      }),
    ];
    const resolved = resolveWaterSplinePoints({
      closed: false,
      autoComputeTangents: true,
      stationaryEndpoints: true,
      points: rawPts,
    });
    expect(resolved[0]?.leaveTangentM).toEqual([0, 0, 0]);
    expect(resolved[2]?.arriveTangentM).toEqual([0, 0, 0]);

    const riverSource = makeBodySource('river', resolved, false);
    const geom = buildWaterBodyGeometry(riverSource, { riverStepDistanceM: 5 }).unwrap();
    expect(geom.riverSegments).toHaveLength(2);

    for (const seg of geom.riverSegments) {
      const visWinding = countUpwardFacingTriangles(seg.visibleMesh);
      expect(visWinding.total).toBeGreaterThan(0);
      expect(visWinding.upward).toBe(visWinding.total);
    }
    for (const infoMesh of [geom.waterInfoMesh, geom.dilatedWaterInfoMesh]) {
      const winding = countUpwardFacingTriangles(infoMesh);
      expect(winding.total).toBeGreaterThan(0);
      expect(winding.upward).toBe(winding.total);
    }

    // Start (z=0) and end (z=40) cross-sections keep full 12m width (+6 left, -6 right for +Z flow)
    const firstPos = geom.riverSegments[0]?.visibleMesh.attributes.position as Float32Array;
    expect(firstPos[0]).toBeCloseTo(6, 4);
    expect(firstPos[2]).toBeCloseTo(0, 4);
    expect(firstPos[3]).toBeCloseTo(-6, 4);
    expect(firstPos[5]).toBeCloseTo(0, 4);

    const lastPos = geom.riverSegments[1]?.visibleMesh.attributes.position as Float32Array;
    const nVerts = lastPos.length / 3;
    expect(lastPos[(nVerts - 2) * 3]).toBeCloseTo(6, 4);
    expect(lastPos[(nVerts - 2) * 3 + 2]).toBeCloseTo(40, 4);
    expect(lastPos[(nVerts - 1) * 3]).toBeCloseTo(-6, 4);
    expect(lastPos[(nVerts - 1) * 3 + 2]).toBeCloseTo(40, 4);

    // Fully coincident degenerate spline safely collapses right vector to zero without NaN
    const degenerateSpline = compileWaterSpline({
      closed: false,
      points: [
        makePoint(0, 5, 5, { arriveTangentM: [0, 0, 0], leaveTangentM: [0, 0, 0] }),
        makePoint(1, 5, 5, { arriveTangentM: [0, 0, 0], leaveTangentM: [0, 0, 0] }),
      ],
    });
    expect(degenerateSpline.getDirectionAtSplineInputKey(0)).toEqual([0, 0, 0]);
    const degEval = degenerateSpline.evaluateAtSplineInputKey(0);
    expect(degEval.direction).toEqual([0, 0, 0]);
    expect(Number.isNaN(degEval.right[0])).toBe(false);
  });
});
