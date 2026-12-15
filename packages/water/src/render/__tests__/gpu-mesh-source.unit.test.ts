import { World } from '@forgeax/engine-ecs';
import { AssetGuid, definePackageId } from '@forgeax/engine-pack/source';
import { assert, expect, it } from 'vitest';
import { rhi } from '../../../../../scripts/test/structural-rhi-stub';
import {
  buildWaterPackOutputs,
  createWaterZoneViewWindow,
  WATER_SYSTEM_RESOURCE,
  type WaterBodySourceAsset,
  type WaterDependencySnapshot,
  WaterSystem,
  type WaterZoneAsset,
} from '../../index';
import { buildWaterGpuMeshZone, buildWaterZoneMeshViewForRenderer } from '../../internal';
import {
  createWaterInfoFeature,
  createWaterInfoSourceFeature,
  waterInfoFramePublicationForRenderer,
} from '../water-info-feature';

function requiredFixtureValue<T>(value: T | null | undefined): T {
  if (value === undefined || value === null) throw new Error('Required fixture value is missing');
  return value;
}

const zoneGuid = '00000000-0000-7000-8000-000000000006';
const waveGuid = '00000000-0000-7000-8000-000000000007';
const identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
const asset: WaterZoneAsset = {
  kind: 'water-zone',
  extentM: { spanXM: 16, spanZM: 16 },
  tileSizeM: 4,
  tessellationFactor: 3,
  lodScale: 1,
  gpuMesh: { supersampling: 1, msaaSamples: 1, occlusion: 'disabled' },
  waterInfo: {
    resolution: { widthPx: 16, heightPx: 16 },
    format: 'rgba16f',
    blurRadius: 0,
    localTessellation: true,
    localExtentM: [16, 100, 16],
  },
};

async function fixture(
  origin = 0,
  zoneAsset = asset,
  wave?: { dependency?: WaterDependencySnapshot },
) {
  const source: WaterBodySourceAsset = {
    kind: 'water-body',
    type: 'lake',
    zoneGuid,
    surfaceMaterialGuid: '00000000-0000-7000-8000-000000000001',
    baseHeightM: 0,
    overlapPriority: 0,
    maxWaveHeightM: 0.25,
    ...(wave === undefined ? {} : { waveSetGuid: waveGuid }),
    flags: { affectsWaterInfo: false, affectsWaterMesh: true, affectsLandscape: false },
    collision: { type: 'none', enabled: false },
    queryFootprint: [
      [-6, -6],
      [6, -6],
      [6, 6],
      [-6, 6],
    ],
    spline: {
      closed: true,
      points: [
        [-6, -6],
        [6, -6],
        [6, 6],
        [-6, 6],
      ].map(([x, z], inputKey) => ({
        inputKey,
        positionM: [requiredFixtureValue(x), 0, requiredFixtureValue(z)],
        arriveTangentM: [0, 0, 0],
        leaveTangentM: [0, 0, 0],
        up: [0, 1, 0],
        rollAngle: 0,
        angleUnit: 'degrees',
        widthM: 1,
        depthM: 2,
        velocityMPerSec: 0,
        audioIntensity: 0,
      })),
    },
  };
  const packageId = definePackageId('019a0000-0000-7000-8000-000000000699');
  const outputs = (await buildWaterPackOutputs({ lake: source }, { packageId })).unwrap();
  const payloads = new Map(
    Object.entries(outputs).map(([key, value]) => [
      AssetGuid.format(AssetGuid.derive(packageId, key)),
      value,
    ]),
  );
  const matrix = [...identity];
  matrix[12] = origin;
  matrix[14] = origin;
  const zone = { guid: zoneGuid, generation: 1, asset: zoneAsset, worldMatrixM: matrix };
  const water = new WaterSystem(
    () => zone,
    (body) => [
      ...[body.visibleMeshGuid, body.waterInfoMeshGuid].flatMap((guid) => {
        const payload = guid === undefined ? undefined : payloads.get(guid);
        return guid === undefined || payload === undefined
          ? []
          : [{ guid, kind: 'mesh', status: 'valid' as const, payload }];
      }),
      ...(wave?.dependency === undefined ? [] : [wave.dependency]),
    ],
    () => [zone],
  );
  const mount = (guid: string, accepted = true, sourceAssetGuid = 'lake-source') => {
    const body = water.mountBody(guid, '1', outputs.lake, sourceAssetGuid, matrix).unwrap();
    if (accepted)
      water
        .acceptOutput(guid, 'geometry', body.outputGenerations.geometry, {
          generation: 1,
          digest: `accepted-${guid}`,
        })
        .unwrap();
    return requiredFixtureValue(water.snapshot(guid));
  };
  return { water, zone: requiredFixtureValue(water.zoneSnapshots()[0]), mount };
}

it.each([
  'unavailable',
  'invalid-kind',
  'failed',
  'missing',
] as const)('refuses %s wave dependencies instead of inventing pending', async (status) => {
  const dependency =
    status === 'missing'
      ? undefined
      : status === 'failed'
        ? {
            guid: waveGuid,
            field: 'waveSetGuid',
            kind: 'water-wave-set',
            status,
            failure: {
              code: 'load-failed',
              expected: 'WaveSet bytes',
              hint: 'retry the source loader',
            },
          }
        : { guid: waveGuid, field: 'waveSetGuid', kind: 'water-wave-set', status };
  const { water, zone, mount } = await fixture(
    0,
    asset,
    dependency === undefined ? {} : { dependency },
  );
  mount('body');
  expect(
    buildWaterGpuMeshZone('world', zone, water.snapshots(), {
      identity: 'main',
      position: [0, 4, 0],
    }),
  ).toMatchObject({ ok: false, error: { code: 'invalid-source' } });
});

it('keeps empty and pending GPU sources quiet, and refuses a 128th intersecting Body', async () => {
  const { water, zone, mount } = await fixture();
  const view = { identity: 'main', position: [0, 4, 0] };
  expect(buildWaterGpuMeshZone('world', zone, [], view).unwrap()).toBeUndefined();
  mount('pending', false);
  expect(buildWaterGpuMeshZone('world', zone, water.snapshots(), view).unwrap()).toBeUndefined();
  water.unmountBody('pending');
  for (let index = 0; index < 127; index++) mount(`body-${index}`);
  expect(
    buildWaterGpuMeshZone('world', zone, water.snapshots(), view).unwrap()?.bodies,
  ).toHaveLength(127);
  mount('overflow');
  expect(buildWaterGpuMeshZone('world', zone, water.snapshots(), view)).toMatchObject({
    ok: false,
    error: { code: 'invalid-source', detail: { count: 128 } },
  });
});

it('subtracts the precise view origin before float storage and moves only at tile snap boundaries', async () => {
  const near = await fixture(0.125);
  near.mount('body');
  const far = await fixture(1_000_000_000.125);
  far.mount('body');
  const build = (source: typeof near, eye: number) =>
    requiredFixtureValue(
      buildWaterGpuMeshZone('world', source.zone, source.water.snapshots(), {
        identity: 'main',
        position: [eye, 4, eye],
      }).unwrap(),
    );
  const a = build(near, 0),
    b = build(far, 1_000_000_000.125);
  expect(
    Math.max(
      ...requiredFixtureValue(b.bodies[0]).vertices.map((value, index) =>
        Math.abs(value - requiredFixtureValue(requiredFixtureValue(a.bodies[0]).vertices[index])),
      ),
    ),
  ).toBeLessThan(0.000001);
  expect(requiredFixtureValue(b.bodies[0]).vertices.some((value) => value % 1 !== 0)).toBe(true);
  expect(build(near, 1.99).originXZ).toEqual(a.originXZ);
  expect(build(near, 2.01).originXZ).toEqual([-4, -4]);
  expect(
    buildWaterGpuMeshZone('world', near.zone, near.water.snapshots(), {
      identity: 'other',
      position: [0, 4, 0],
    }).unwrap()?.key,
  ).not.toBe(a.key);
});

it('rejects nonfinite and overflowing GPU counts before deriving mip descriptors or allocating arrays', async () => {
  const { water, zone, mount } = await fixture();
  mount('body');
  const view = { identity: 'main', position: [0, 4, 0] };
  const window = createWaterZoneViewWindow(zone, view.identity, view.position, 0);
  for (const resolution of [
    [Infinity, 2],
    [2 ** 32, 2],
    [1.5, 2],
    [65536, 65536],
  ] as const) {
    expect(
      buildWaterGpuMeshZone('world', zone, water.snapshots(), {
        ...view,
        window: { ...window, resolution },
      }),
    ).toMatchObject({ ok: false, error: { code: 'invalid-source' } });
  }
});

it('transfers boundary masks derived from the selected far receipt with the GPU source', async () => {
  const bodyGuid = '00000000-0000-7000-8000-000000000008';
  const { water, zone, mount } = await fixture(0, {
    ...asset,
    farExtentM: { spanXM: 32, spanZM: 32 },
    farMaterialGuid: '00000000-0000-7000-8000-000000000009',
    farOwnerBodyGuid: bodyGuid,
    farWaterLevelM: 0,
  });
  const body = mount(bodyGuid, true, bodyGuid);
  const selected = buildWaterZoneMeshViewForRenderer(
    water,
    zone.guid,
    zone.generation,
    zone.asset,
    { viewId: 'main', observerM: [0, 4, 0] },
  ).unwrap();
  expect(selected.receipt.instances).toHaveLength(8);
  expect(selected.receipt.instances.every((tile) => tile.far && tile.ownerGuid === bodyGuid)).toBe(
    true,
  );
  const direct = buildWaterGpuMeshZone('world', zone, [body], {
    identity: 'main',
    position: [0, 4, 0],
    farTiles: selected.receipt.instances,
  }).unwrap();
  assert(direct?.bodies[0]);
  expect(direct.bodies[0].flatFarBoundaryMask).toBe(15);
  const world = new World();
  world.insertResource(WATER_SYSTEM_RESOURCE, water);
  const view = {
    identity: 'main',
    render: true,
    frame: {
      view: {
        identity: 'main',
        deviceGeneration: 4,
        cameraPosition: [0, 4, 0],
      },
    },
  };
  const source = createWaterInfoSourceFeature();
  const input = structuredClone(
    source
      .extract({
        world: world,
        frameNumber: 1,
        views: [view],
      } as never)
      .unwrap(),
  );
  const inputBody = input.views[0]?.gpuMeshes[0]?.bodies[0];
  assert(inputBody);
  expect(inputBody.flatFarBoundaryMask).toBe(15);
  const receiver = createWaterInfoFeature();
  receiver
    .plan(
      input as never,
      {
        generation: 1,
        frame: { frameNumber: 10 },
        caps: (await (await rhi.requestAdapter()).unwrap().requestDevice()).unwrap().caps,
        views: [
          { identity: 'main', render: true, targets: [], sceneData: { deviceGeneration: 4 } },
        ],
      } as never,
    )
    .unwrap();
  const publishedBody = waterInfoFramePublicationForRenderer(receiver, 'main', 10, 4)
    ?.gpuMeshes?.[0]?.bodies[0];
  assert(publishedBody);
  expect(publishedBody.flatFarBoundaryMask).toBe(15);
  Object.assign(inputBody, { flatFarBoundaryMask: 0 });
  expect(publishedBody.flatFarBoundaryMask).toBe(15);
  world.removeResource(WATER_SYSTEM_RESOURCE);
});
