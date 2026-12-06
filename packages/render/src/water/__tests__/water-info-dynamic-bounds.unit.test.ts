import { World } from '@forgeax/engine-ecs';
import { AssetGuid, definePackageId } from '@forgeax/engine-pack/source';
import {
  buildWaterPackOutputs,
  WATER_SYSTEM_RESOURCE,
  type WaterBakedQueryLineage,
  type WaterBodyAsset,
  WaterSystem,
  type WaterZoneAsset,
  waterRiverBakeGeometryProjectionHash,
} from '@forgeax/engine-water';
import { describe, expect, it } from 'vitest';
import type { RenderFeatureExtractContext } from '../../features/types';
import { createWaterInfoSourceFeature } from '../water-info-feature';
import { isWaterInfoPublicationInput } from '../water-info-publication-work';

function required<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('missing dynamic bounds fixture value');
  return value;
}

async function fixture(
  localTessellation: boolean,
  bound = true,
  bodyType: 'lake' | 'river' = 'lake',
) {
  const packageId = definePackageId('019a0000-0000-7000-8000-000000000488');
  const zoneGuid = AssetGuid.format(AssetGuid.derive(packageId, 'zone'));
  const zone: WaterZoneAsset = {
    kind: 'water-zone',
    extentM: { spanXM: 16, spanZM: 16 },
    tileSizeM: 4,
    tessellationFactor: 1,
    lodScale: 1,
    waterInfo: {
      resolution: { widthPx: 32, heightPx: 32 },
      format: 'rgba16f',
      blurRadius: 0,
      localTessellation,
    },
  };
  const point = (inputKey: number, x: number, z: number) => ({
    inputKey,
    positionM: [x, 0, z] as const,
    arriveTangentM: [0, 0, 0] as const,
    leaveTangentM: [0, 0, 0] as const,
    up: [0, 1, 0] as const,
    rollAngle: 0,
    angleUnit: 'degrees' as const,
    widthM: 1,
    depthM: 2,
    velocityMPerSec: 0,
    audioIntensity: 0,
  });
  const packed = (
    await buildWaterPackOutputs(
      {
        body: {
          kind: 'water-body',
          type: bodyType,
          ...(bound ? { zoneGuid } : {}),
          spline:
            bodyType === 'river'
              ? {
                  closed: false,
                  points: [
                    {
                      ...point(0, -2, 0),
                      arriveTangentM: [4, 0, 0] as const,
                      leaveTangentM: [4, 0, 0] as const,
                    },
                    {
                      ...point(1, 2, 0),
                      arriveTangentM: [4, 0, 0] as const,
                      leaveTangentM: [4, 0, 0] as const,
                    },
                  ],
                }
              : {
                  closed: true,
                  points: [point(0, -2, -2), point(1, 2, -2), point(2, 2, 2), point(3, -2, 2)],
                },
          baseHeightM: 0,
          overlapPriority: 0,
          maxWaveHeightM: 0,
          surfaceMaterialGuid: AssetGuid.format(AssetGuid.derive(packageId, 'material')),
          flags: { affectsWaterInfo: true, affectsWaterMesh: false, affectsLandscape: false },
          collision: { type: 'none', enabled: false },
          queryFootprint: [
            [-2, -2],
            [2, -2],
            [2, 2],
            [-2, 2],
          ],
        },
      },
      { packageId },
    )
  ).unwrap();
  const liveZone = {
    guid: zoneGuid,
    generation: 3,
    asset: zone,
    worldMatrixM: [2, 0, 0, 0, 0, 1, 0, 0, 0, 0, 3, 0, 13, 0, -9, 1],
  };
  let enumeratedZones = [liveZone];
  const outputByGuid = new Map(
    Object.entries(packed).map(([key, asset]) => [
      AssetGuid.format(AssetGuid.derive(packageId, key)).toLowerCase(),
      asset,
    ]),
  );
  const system = new WaterSystem(
    (guid) => (guid === zoneGuid ? liveZone : undefined),
    (asset) =>
      ['waterInfoMeshGuid', 'dilatedWaterInfoMeshGuid', 'visibleMeshGuid'].flatMap((field) => {
        const guid = asset[field as keyof typeof asset] as string | undefined;
        if (guid === undefined) return [];
        const payload = outputByGuid.get(guid.toLowerCase());
        return payload === undefined
          ? []
          : [
              {
                guid,
                field,
                kind: 'mesh' as const,
                status: 'valid' as const,
                payload: payload as never,
              },
            ];
      }),
    () => enumeratedZones,
  );
  const body = system.mountBody('body', '1', packed.body as WaterBodyAsset).unwrap();
  const world = new World();
  world.insertResource(WATER_SYSTEM_RESOURCE, system);
  world.update(1 / 60).unwrap();
  const context = (
    frameNumber = 1,
    cameraPosition: readonly [number, number, number] = [19, 4, -20],
  ): RenderFeatureExtractContext => ({
    world: world,
    frameNumber,
    caps: {
      compute: true,
      storageBuffer: true,
      rgba16floatRenderable: true,
      rgba16floatStorage: true,
    } as never,
    views: [
      {
        identity: 'bounds-view',
        render: true,
        frame: {
          view: {
            identity: 'bounds-view',
            width: 64,
            height: 64,
            cameraRevision: 0,
            deviceGeneration: 1,
            cameraPosition,
          },
        },
      },
    ],
  });
  return {
    system,
    body,
    zoneGuid,
    context,
    acceptGeometry: () =>
      system
        .acceptOutput('body', 'geometry', body.outputGenerations.geometry, {
          generation: 1,
          digest: 'dynamic-bounds-geometry',
        })
        .unwrap(),
    setEnumeratedZones: (generation?: number) => {
      enumeratedZones = generation === undefined ? [] : [{ ...liveZone, generation }];
    },
  };
}

const localDynamicBounds = [20, -20, 1024, 1536] as const;

describe('source-owned Water Body dynamic bounds', () => {
  it.each([
    [false, [13, -9, 32, 48]],
    [true, localDynamicBounds],
  ] as const)('publishes actual Zone/view bounds with localTessellation=%s without an Info target', async (local, expected) => {
    const { context } = await fixture(local);
    const source = createWaterInfoSourceFeature().extract(context()).unwrap();
    expect(source.views[0]?.captures).toEqual([]);
    expect(source.views[0]?.bodies[0]).toMatchObject({
      kind: 'independent',
      waveBody: {
        dynamicBoundsCenterExtentXZ: expected,
        heightSource: { kind: 'fixed' },
      },
    });
  });

  it('leaves an unbound Body without bounds and encodes the bypass', async () => {
    const { context } = await fixture(true, false);
    const source = createWaterInfoSourceFeature().extract(context()).unwrap();
    expect(source.views[0]?.bodies[0]?.waveBody).not.toHaveProperty('dynamicBoundsCenterExtentXZ');
  });

  it.each([
    undefined,
    2,
  ])('rejects a bound Body without its exact accepted Zone generation %s', async (generation) => {
    const { context, setEnumeratedZones } = await fixture(false);
    setEnumeratedZones(generation);
    expect(createWaterInfoSourceFeature().extract(context()).ok).toBe(false);
  });

  it('roundtrips accepted live Bake lineage through a structured clone', async () => {
    const { system, body, context } = await fixture(false, true, 'river');
    const lineage = {
      version: 'water-river-bake/2' as const,
      textureGuid: 'baked-texture',
      textureRevision: 11,
      sourceRecipeGuid: 'bake-recipe',
      sourceRecipeVersion: 'sha256:bake-recipe',
      sourceBodyGuid: body.sourceAssetGuid,
      sourceBodyGeneration: body.sceneGeneration,
      simulationGeneration: 4,
      sequence: 9,
      frameId: 12,
      deviceGeneration: 2,
      graphGeneration: 6,
      normalTextureGuid: 'baked-normal-texture',
      normalTextureRevision: 12,
      normalTextureFormat: 'rgba16float' as const,
      normalBasis: 'lattice-axis0-axis1-up/1' as const,
      sourceWorldMatrixM: [...body.worldMatrixM],
      sourceGeometryProjectionHash: required(waterRiverBakeGeometryProjectionHash(body.asset)),
      sourceFrame: {
        generation: 4,
        sequence: 9,
        step: 1,
        timeSeconds: 0.5,
      },
    };
    const lineageWithExtraMetadata: WaterBakedQueryLineage & { extraMetadata: string } = {
      ...lineage,
      extraMetadata: 'must be projected away',
    };
    const samples = new Float32Array(3 * 3 * 4);
    system
      .publishBakedQueryGrid('body', body.sceneGeneration, {
        kind: 'live-capture',
        enabled: true,
        componentValid: true,
        dataValid: true,
        grid: {
          originXZ: [-1, -1],
          originY: 3,
          spacingXZ: [1, 1],
          width: 3,
          height: 3,
          samples,
          lineage: lineageWithExtraMetadata,
        },
      })
      .unwrap();
    const source = createWaterInfoSourceFeature().extract(context()).unwrap();
    const wire = structuredClone(source);
    const wireGrid = required(required(wire.views[0]).bodies[0]).waveBody.bakedGrid;
    expect(wireGrid?.lineage).toEqual(lineage);
    expect(isWaterInfoPublicationInput(wire)).toBe(true);
  });

  it.each(
    [
      [0, 0, 0, 16],
      [0, 0, 16, -1],
      [NaN, 0, 16, 16],
      [0, 0, 16],
      [0, 0, Number.MIN_VALUE, 16],
    ].map((bounds) => ({ bounds })),
  )('rejects malformed bounds in the cloned wire $bounds', async ({ bounds }) => {
    const { context } = await fixture(false);
    const input = structuredClone(createWaterInfoSourceFeature().extract(context()).unwrap());
    Object.assign(required(required(input.views[0]).bodies[0]).waveBody, {
      dynamicBoundsCenterExtentXZ: bounds,
    });
    expect(isWaterInfoPublicationInput(input)).toBe(false);
  });

  it('keeps actual capture bounds with the candidate and rejects a conflicting wire Body', async () => {
    const { system, zoneGuid, context, acceptGeometry } = await fixture(true);
    acceptGeometry();
    system.observeZoneGroundInputs(zoneGuid, 3, []);
    const input = structuredClone(createWaterInfoSourceFeature().extract(context()).unwrap());
    const view = required(input.views[0]);
    const capture = required(view.captures[0]);
    const body = required(view.bodies[0]);
    expect(capture.context.centerXZ).toEqual(localDynamicBounds.slice(0, 2));
    expect(body.waveBody.dynamicBoundsCenterExtentXZ).toEqual(localDynamicBounds);
    expect(isWaterInfoPublicationInput(input)).toBe(true);
    Object.assign(body.waveBody, { dynamicBoundsCenterExtentXZ: [0, 0, 32, 48] });
    expect(isWaterInfoPublicationInput(input)).toBe(false);
  });
});
