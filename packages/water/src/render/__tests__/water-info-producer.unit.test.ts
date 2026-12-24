import {
  createPlaneGeometry,
  deriveVertexLayoutProjection,
  interleavedMesh,
  packMeshTangentFrame32,
  withVertexColors,
} from '@forgeax/engine-geometry';
import type { MeshAsset } from '@forgeax/engine-types';
import { describe, expect, it } from 'vitest';
import { waterDependencyMeshView } from '../../dependency-mesh.js';
import { appendWaterInfoMeshVertices, waterInfoRasterProjection } from '../water-info-sync';

function snapshot(mesh: MeshAsset) {
  const freeze = (value: unknown): unknown => {
    if (ArrayBuffer.isView(value))
      return Object.freeze(Array.from(value as unknown as ArrayLike<number>));
    if (Array.isArray(value)) return Object.freeze(value.map(freeze));
    if (value && typeof value === 'object')
      return Object.freeze(
        Object.fromEntries(Object.entries(value).map(([k, v]) => [k, freeze(v)])),
      );
    return value;
  };
  return {
    payload: freeze(mesh),
    kinds: {
      vertices: 'float32' as const,
      indices: mesh.indices instanceof Uint16Array ? ('uint16' as const) : ('uint32' as const),
      attributes: Object.fromEntries(
        Object.entries(mesh.attributes).map(([key, value]) => [
          key,
          value instanceof Uint32Array ? ('uint32' as const) : ('float32' as const),
        ]),
      ),
    },
  };
}

const identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];

describe('WaterInfo canonical mesh snapshots', () => {
  it('captures the same triangles from authored, canonical and packed tangent storage', () => {
    const authored = createPlaneGeometry(8, 6).unwrap();
    const rows = [
      authored,
      interleavedMesh(authored),
      packMeshTangentFrame32(authored).unwrap(),
    ].map((mesh) => {
      const source = snapshot(mesh);
      const view = waterDependencyMeshView(source.payload, source.kinds);
      expect(view).toBeDefined();
      if (!view) throw new Error('Valid mesh snapshot was rejected');
      const vertices: number[] = [];
      appendWaterInfoMeshVertices(
        vertices,
        { mesh: view, worldMatrixM: identity, kind: 'water' },
        waterInfoRasterProjection(
          { centerXZ: [0, 0], extentXZ: [8, 6], waterYMinM: 0, groundYMinM: -2 },
          3,
        ),
      );
      return new Float32Array(vertices);
    });
    expect(rows[0]?.length).toBeGreaterThan(0);
    expect(rows[1]).toEqual(rows[0]);
    expect(rows[2]).toEqual(rows[0]);
  });

  it('reads river color and position windows from the same frozen packed backing', () => {
    const authored = withVertexColors(
      createPlaneGeometry(8, 6).unwrap(),
      [0.25, 0, 0, 1, 0.5, 0.25, 0, 1, 0.75, 0.5, 0, 1, 1, 0.75, 0, 1],
    ).unwrap();
    const source = snapshot(interleavedMesh(authored));
    const view = waterDependencyMeshView(source.payload, source.kinds);
    expect(view?.color?.data).toBe(view?.position.data);
    expect(view?.position.count).toBe(4);
    expect(view?.color?.count).toBe(4);
    const color = view?.color;
    if (!color) throw new Error('Missing accepted flow color');
    expect(
      Array.from({ length: color.count }, (_, i) => color.data[color.offset + i * color.stride]),
    ).toEqual([0.25, 0.5, 0.75, 1]);
  });

  it('does not reject packed integer words that spell float NaNs', () => {
    const mesh = packMeshTangentFrame32(createPlaneGeometry(8, 6).unwrap()).unwrap();
    const frame = deriveVertexLayoutProjection(mesh.attributes).attributes.find(
      (a) => a.key === 'tangentFrame',
    );
    if (!frame) throw new Error('Missing packed tangent lane');
    new Uint32Array(mesh.vertices.buffer, mesh.vertices.byteOffset, mesh.vertices.length)[
      frame.offset / 4
    ] = 0xffffffff;
    const source = snapshot(mesh);
    expect(waterDependencyMeshView(source.payload, source.kinds)).toBeDefined();
  });

  it.each([
    'stride',
    'position',
    'index',
    'kind',
  ] as const)('rejects an invalid canonical %s', (failure) => {
    const mesh = interleavedMesh(createPlaneGeometry(8, 6).unwrap());
    if (failure === 'position') mesh.vertices[0] = Number.NaN;
    if (failure === 'index') {
      if (mesh.indices === undefined) throw new Error('Indexed plane fixture requires indices');
      mesh.indices[0] = 4;
    }
    const source = snapshot(
      failure === 'stride' ? { ...mesh, vertices: mesh.vertices.slice(1) } : mesh,
    );
    if (failure === 'kind') source.kinds.attributes.position = 'uint32';
    expect(waterDependencyMeshView(source.payload, source.kinds)).toBeUndefined();
  });
});

describe('EcsWaterInfoSync 150m hysteresis window & zero-scan steady-state cache', () => {
  it('skips terrain and water vertex expansion while camera stays inside 150m updateHalfExtentXZ', async () => {
    const { World } = await import('@forgeax/engine-ecs');
    const { AssetGuid, definePackageId } = await import('@forgeax/engine-pack/source');
    const { ok } = await import('@forgeax/engine-render-kernel');
    const { buildWaterPackOutputs, WATER_SYSTEM_RESOURCE, WaterSystem } = await import(
      '../../index.js'
    );
    const { EcsWaterInfoSync } = await import('../water-info-sync.js');
    const typeFeature = await import('../water-info-kernel-feature.js');

    const packageId = definePackageId('019a0000-0000-7000-8000-000000000901');
    const zoneGuid = AssetGuid.format(AssetGuid.derive(packageId, 'zone'));
    const zoneAsset = {
      kind: 'water-zone' as const,
      extentM: { spanXM: 1024, spanZM: 1024 },
      tileSizeM: 16,
      tessellationFactor: 2,
      lodScale: 1,
      waterInfo: {
        resolution: { widthPx: 64, heightPx: 64 },
        format: 'rgba16f' as const,
        blurRadius: 2,
        localTessellation: true,
        localExtentM: [512, 100, 512] as const,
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
      widthM: 2,
      depthM: 4,
      velocityMPerSec: 0,
      audioIntensity: 0,
    });
    const packed = (
      await buildWaterPackOutputs(
        {
          body: {
            kind: 'water-body',
            type: 'lake',
            zoneGuid,
            spline: {
              closed: true,
              points: [point(0, -16, -16), point(1, 16, -16), point(2, 16, 16), point(3, -16, 16)],
            },
            baseHeightM: 0,
            overlapPriority: 0,
            maxWaveHeightM: 0,
            surfaceMaterialGuid: AssetGuid.format(AssetGuid.derive(packageId, 'material')),
            flags: { affectsWaterInfo: true, affectsWaterMesh: true, affectsLandscape: false },
            collision: { type: 'none', enabled: false },
            queryFootprint: [
              [-16, -16],
              [16, -16],
              [16, 16],
              [-16, 16],
            ],
          },
        },
        { packageId },
      )
    ).unwrap();
    const outputByGuid = new Map(
      Object.entries(packed).map(([key, asset]) => [
        AssetGuid.format(AssetGuid.derive(packageId, key)).toLowerCase(),
        asset,
      ]),
    );

    let heightReads = 0;
    const rawHeights = new Float32Array([0, -1, -1, -2]);
    const trackedHeights = new Proxy(rawHeights, {
      get(target, prop, receiver) {
        if (typeof prop === 'string' && /^\d+$/.test(prop)) {
          heightReads++;
        }
        return Reflect.get(target, prop, receiver);
      },
    });

    const liveZone = { guid: zoneGuid, generation: 1, asset: zoneAsset, worldMatrixM: identity };
    const water = new WaterSystem(
      (guid) => (guid === zoneGuid ? liveZone : undefined),
      (asset) =>
        ['waterInfoMeshGuid', 'dilatedWaterInfoMeshGuid'].flatMap((field) => {
          const guid = asset[field as keyof typeof asset] as string | undefined;
          const payload = guid === undefined ? undefined : outputByGuid.get(guid.toLowerCase());
          return guid === undefined || payload === undefined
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
      () => [liveZone],
    );
    water.mountBody('lake-hysteresis', '1', packed.body).unwrap();

    const materialHandle = 1 as never;
    water.observeZoneGroundInputs(zoneGuid, 1, [
      {
        entity: 7,
        terrainGuid: '00000000-0000-7000-8000-000000000904',
        terrainVersion: 1,
        worldMatrixM: identity,
        boundsXZ: { minM: [-32, -32], maxM: [32, 32] },
        terrainAsset: {
          kind: 'terrain',
          columns: 2,
          rows: 2,
          subsectionVertices: 2,
          spacing: 16,
          heights: trackedHeights,
          weights: new Float32Array([1, 1, 1, 1]),
          layers: [{ material: materialHandle, blend: 'weight' }],
          materialEncoding: { kind: 'weights' },
        },
      },
    ]);

    const world = new World();
    world.insertResource(WATER_SYSTEM_RESOURCE, water);
    let recordedCaptures: readonly import('../water-info-kernel-feature.js').WaterInfoCapture[] =
      [];
    const fakeHandle: import('../water-info-kernel-feature.js').WaterInfoKernelFeatureHandle = {
      mode: 'compute',
      feature: {
        name: typeFeature.WATER_INFO_KERNEL_FEATURE,
        stage: 'before-shadow',
        enabled: false,
        install: () => ok(undefined),
      },
      set(captures) {
        recordedCaptures = captures;
        return { accepted: captures.map((capture) => capture.key), refused: [] };
      },
      published: () => undefined,
      frameWork: () => undefined,
      submitted: () => {},
      inspect: () => ({
        mode: 'compute',
        captures: recordedCaptures.length,
        pending: 0,
        bytes: 0,
        rasterised: 0,
      }),
      dispose: () => {},
    };
    const host = {
      enableWaterInfo: () => ok(fakeHandle),
      setFeatureEnabled: () => true,
      supportsCompute: true,
    };

    const sync = new EcsWaterInfoSync();
    sync.sync(world, host, 1, 'camera-main', [0, 12, 0]);
    const firstCapture = recordedCaptures[0];
    expect(firstCapture).toBeDefined();
    expect(firstCapture?.context.centerXZ).toEqual([0, 0]);
    expect(heightReads).toBeGreaterThan(0);

    // Move camera by (+90m, -100m): still inside ±(256 - 150) = ±106m hysteresis window -> 0 terrain/mesh scans!
    heightReads = 0;
    sync.sync(world, host, 2, 'camera-main', [90, 12, -100]);
    const secondCapture = recordedCaptures[0];
    expect(heightReads).toBe(0);
    expect(secondCapture).toBe(firstCapture);
    expect(secondCapture?.groundVertices).toBe(firstCapture?.groundVertices);
    expect(secondCapture?.waterVertices).toBe(firstCapture?.waterVertices);

    // Move camera to x = 140m (outside ±106m hysteresis box) -> snaps window to 144m and rebuilds capture.
    sync.sync(world, host, 3, 'camera-main', [140, 12, 0]);
    const thirdCapture = recordedCaptures[0];
    expect(heightReads).toBeGreaterThan(0);
    expect(thirdCapture).not.toBe(firstCapture);
    expect(thirdCapture?.context.centerXZ).toEqual([144, 0]);
  });
});
