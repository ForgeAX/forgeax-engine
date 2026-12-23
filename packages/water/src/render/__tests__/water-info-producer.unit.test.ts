import { World } from '@forgeax/engine-ecs';
import {
  createPlaneGeometry,
  deriveVertexLayoutProjection,
  interleavedMesh,
  packMeshTangentFrame32,
  withVertexColors,
} from '@forgeax/engine-geometry';
import { AssetGuid, definePackageId } from '@forgeax/engine-pack/source';
import { type KernelAssetApi, KernelRenderGraphBuilder, ok } from '@forgeax/engine-render-kernel';
import type { MeshAsset, WaterZoneAsset } from '@forgeax/engine-types';
import { describe, expect, it } from 'vitest';
import { waterDependencyMeshView } from '../../dependency-mesh.js';
import { buildWaterPackOutputs, WATER_SYSTEM_RESOURCE, WaterSystem } from '../../index.js';
import {
  createWaterInfoKernelFeature,
  WATER_INFO_KERNEL_FEATURE,
  WATER_INFO_MERGE_RASTER_PASS,
  type WaterInfoCapture,
  type WaterInfoKernelFeatureHandle,
} from '../water-info-kernel-feature.js';
import { EcsWaterInfoSync, packWaterInfoDependencyMesh } from '../water-info-sync.js';
import { WaterRenderWorldCollector } from '../water-render-world-collector.js';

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

describe('WaterInfo canonical mesh snapshots & 48B standard vertex packing', () => {
  it('captures the same 48B vertex payload from authored, canonical and packed tangent storage', () => {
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
      const packed = packWaterInfoDependencyMesh(view, true);
      expect(packed).toBeDefined();
      return packed?.vertices;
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
    if (!view) throw new Error('expected WaterInfo dependency mesh view');
    expect(view.position.count).toBe(4);
    expect(view.color?.count).toBe(4);
    const packed = packWaterInfoDependencyMesh(view, true);
    expect(packed?.vertices[8]).toBeCloseTo(0.25, 6);
    expect(packed?.vertices[11]).toBeCloseTo(4.0, 6);
  });

  it('does not reject packed integer words that spell float NaNs', () => {
    const mesh = packMeshTangentFrame32(createPlaneGeometry(8, 6).unwrap()).unwrap();
    const frame = deriveVertexLayoutProjection(mesh.attributes).attributes.find(
      (a) => a.key === 'tangentFrame',
    );
    expect(frame).toBeDefined();
    if (!frame) return;
    const raw = mesh.attributes.tangentFrame as Uint32Array;
    raw[0] = 0x7fc0_0001;
    const source = snapshot(mesh);
    expect(waterDependencyMeshView(source.payload, source.kinds)).toBeDefined();
  });
});

describe('EcsWaterInfoSync 150m hysteresis window & single-RT WaterInfoTexture', () => {
  it('keeps local-tessellation capture center stable inside 150m hysteresis and snaps when camera crosses margin', async () => {
    const packageId = definePackageId('019a0000-0000-7000-8000-000000000900');
    const zoneGuid = '019a0000-0000-7000-8000-000000000901';
    const matGuid = '019a0000-0000-7000-8000-000000000902';
    const zoneAsset: WaterZoneAsset = {
      kind: 'water-zone',
      extentM: { spanXM: 2048, spanZM: 2048 },
      tileSizeM: 16,
      tessellationFactor: 4,
      lodScale: 1,
      waterInfo: {
        resolution: { widthPx: 128, heightPx: 128 },
        format: 'rgba16f',
        blurRadius: 1,
        localTessellation: true,
        localExtentM: [512, 512],
      },
    };
    const corners: [number, number][] = [
      [-400, -400],
      [400, -400],
      [400, 400],
      [-400, 400],
    ];
    const packed = (
      await buildWaterPackOutputs(
        {
          body: {
            kind: 'water-body',
            type: 'lake',
            zoneGuid,
            surfaceMaterialGuid: matGuid,
            waterInfoMaterialGuid: matGuid,
            underwaterPostProcessMaterialGuid: matGuid,
            spline: {
              closed: true,
              points: corners.map(([x, z], inputKey) => ({ inputKey, positionM: [x, 0, z] })),
            },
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

    const water = new WaterSystem({
      dependencyResolver: (guid, kind, field) => {
        const payload = outputByGuid.get(guid.toLowerCase());
        return payload !== undefined
          ? { guid, kind, ...(field !== undefined ? { field } : {}), status: 'valid', payload }
          : { guid, kind, ...(field !== undefined ? { field } : {}), status: 'valid' };
      },
    });
    water.upsertZone({ guid: zoneGuid, asset: zoneAsset, worldMatrixM: identity });
    water.upsertBody({ guid: 'lake-hysteresis', sourceVersion: '1', asset: packed.body });

    const world = new World();
    world.insertResource(WATER_SYSTEM_RESOURCE, water);

    let recordedCaptures: readonly WaterInfoCapture[] = [];
    const fakeHandle: WaterInfoKernelFeatureHandle = {
      mode: 'compute',
      disposed: false,
      feature: {
        name: WATER_INFO_KERNEL_FEATURE,
        stage: 'before-shadow',
        enabled: false,
        install: () => ok(undefined),
      },
      setCaptures(captures) {
        recordedCaptures = captures;
        return ok(captures.length);
      },
      hasScheduledCaptures: () => recordedCaptures.length > 0,
      published: () => undefined,
      inspect: () => ({
        mode: 'compute',
        captureWorkFormat: 'rgba32float',
        activeZones: recordedCaptures.length,
        scheduledZones: recordedCaptures.length,
        retainedMeshes: 0,
        totalRenders: 0,
        zones: [],
      }),
      clear: () => {
        recordedCaptures = [];
      },
      dispose: () => {},
    };
    const adapter = {
      supportsCompute: true,
      supportsStorageTexture: true,
      enableWaterInfo: () => ok(fakeHandle),
      setFeatureEnabled: () => true,
    };

    const sync = new EcsWaterInfoSync();
    sync.sync(world, adapter, 1, 'camera-main', [0, 12, 0]);
    const firstCapture = recordedCaptures[0];
    expect(firstCapture).toBeDefined();
    expect(firstCapture?.context.centerXZ).toEqual([0, 0]);

    sync.sync(world, adapter, 2, 'camera-main', [90, 12, -100]);
    const secondCapture = recordedCaptures[0];
    expect(secondCapture?.context.centerXZ).toEqual([0, 0]);
    expect(secondCapture?.digest).toBe(firstCapture?.digest);

    sync.sync(world, adapter, 3, 'camera-main', [140, 12, 0]);
    const thirdCapture = recordedCaptures[0];
    expect(thirdCapture?.context.centerXZ).toEqual([144, 0]);
  });

  it('allocates only a single published WaterInfoTexture per capture with single-MRT merge', () => {
    const createdLabels: string[] = [];
    const registeredShaders: { label?: string; code: string; colorFormats?: readonly string[] }[] =
      [];
    let nextId = 1;
    const assets: KernelAssetApi = {
      createMesh: () => ok(nextId++ as never),
      destroyMesh: () => ok(undefined),
      createTexture: (desc) => {
        createdLabels.push(desc.label ?? '');
        return ok(nextId++ as never);
      },
      destroyTexture: () => ok(undefined),
      createDynamicTexture: () => ok(nextId++ as never),
      uploadDynamicTexture: () => ok(false),
      destroyDynamicTexture: () => ok(undefined),
      createBuffer: () => ok(nextId++ as never),
      writeBuffer: () => ok(undefined),
      destroyBuffer: () => ok(undefined),
      createSampler: () => ok(nextId++ as never),
      destroySampler: () => ok(undefined),
      registerShaderProgram: (desc) => {
        registeredShaders.push({
          label: desc.label,
          code: desc.code ?? '',
          colorFormats: desc.colorFormats,
        });
        return ok(nextId++ as never);
      },
      destroyShaderProgram: () => ok(undefined),
      createMaterial: () => ok(nextId++ as never),
      destroyMaterial: () => ok(undefined),
    };

    for (const supportsCompute of [true, false]) {
      createdLabels.length = 0;
      registeredShaders.length = 0;
      const handle = createWaterInfoKernelFeature(assets, {
        supportsCompute,
        supportsStorageTexture: supportsCompute,
        rgba32floatRenderable: true,
        rgba16floatRenderable: true,
      }).unwrap();
      try {
        const admission = handle.setCaptures([
          {
            key: 'zone:single-rt',
            digest: 'digest-1',
            context: {
              centerXZ: [0, 0],
              extentXZ: [32, 32],
              widthPx: 32,
              heightPx: 32,
              format: 'rgba32f',
              waterYMinM: 0,
              waterYMaxM: 4,
              groundYMinM: -4,
              captureYM: 12,
              velocityBlurRadius: 1,
              undergroundDilationDepthOffsetM: 0.64,
              dilationOverwriteMinimumDistanceM: 1.28,
            },
            groundDraws: [],
            waterDraws: [],
            dilationDraws: [],
          },
        ]);
        expect(admission).toEqual({ ok: true, value: 1 });
        expect(createdLabels.some((label) => label.includes('.bed'))).toBe(false);

        const graph = new KernelRenderGraphBuilder<never>();
        expect(handle.feature.install(graph, {} as never).ok).toBe(true);
        if (!supportsCompute) {
          expect(WATER_INFO_MERGE_RASTER_PASS).toBe('water-info-merge-raster');
        }
      } finally {
        handle.dispose();
      }
    }
  });

  it('shares a single WaterZoneViewWindow across WaterInfo & Surface and freezes windows on offscreen reflection passes', async () => {
    const packageId = definePackageId('019a0000-0000-7000-8000-000000000909');
    const zoneGuid = '019a0000-0000-7000-8000-000000000910';
    const matGuid = '019a0000-0000-7000-8000-000000000911';
    const zoneAsset: WaterZoneAsset = {
      kind: 'water-zone',
      extentM: { spanXM: 2048, spanZM: 2048 },
      tileSizeM: 16,
      tessellationFactor: 4,
      lodScale: 1,
      waterInfo: {
        resolution: { widthPx: 128, heightPx: 128 },
        format: 'rgba16f',
        blurRadius: 1,
        localTessellation: true,
        localExtentM: [512, 512],
      },
    };
    const packed = (
      await buildWaterPackOutputs(
        {
          body: {
            kind: 'water-body',
            type: 'lake',
            zoneGuid,
            surfaceMaterialGuid: matGuid,
            spline: {
              closed: true,
              points: [
                { positionM: [-100, 0, -100] },
                { positionM: [100, 0, -100] },
                { positionM: [100, 0, 100] },
                { positionM: [-100, 0, 100] },
              ],
            },
          },
        },
        { packageId },
      )
    ).unwrap();
    const water = new WaterSystem();
    water.upsertZone({ guid: zoneGuid, asset: zoneAsset, worldMatrixM: identity });
    water.upsertBody({ guid: 'lake-collector', sourceVersion: '1', asset: packed.body });
    const world = new World();
    world.insertResource(WATER_SYSTEM_RESOURCE, water);

    const collector = new WaterRenderWorldCollector();
    const primarySnap = collector.collect(world, {
      viewId: 'main',
      cameraPosition: [0, 12, 0],
      readOnlyWindows: false,
    });
    expect(primarySnap.zonesByGuid.get(zoneGuid)?.window.centerXZ).toEqual([0, 0]);
    const geom1 = primarySnap.visibleBodies[0]?.getSurfaceGeometry().runtimeGeometry;
    expect(geom1).toBeDefined();

    // Offscreen reflection pass far outside 150m margin must NOT mutate or evict locked primary window
    const offscreenSnap = collector.collect(world, {
      viewId: 'main',
      cameraPosition: [400, 12, 400],
      readOnlyWindows: true,
    });
    expect(offscreenSnap.zonesByGuid.get(zoneGuid)?.window.centerXZ).toEqual([0, 0]);
    expect(offscreenSnap.visibleBodies[0]?.getSurfaceGeometry().runtimeGeometry).toBe(geom1);
  });
});
