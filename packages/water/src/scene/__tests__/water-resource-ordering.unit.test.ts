import { createWorldContext, defineResource, World } from '@forgeax/engine-ecs';
import type { Plugin } from '@forgeax/engine-plugin';
import {
  GlobalTransform,
  scenePlugin,
  WaterTerrainProvider,
  WaterZoneInstance,
} from '@forgeax/engine-scene';
import { WaterRenderSource } from '@forgeax/engine-scene/internal';
import type { WaterZoneAsset } from '@forgeax/engine-types';
import { describe, expect, it } from 'vitest';
import { AssetRegistry } from '../../../../assets-runtime/src/asset-registry.js';
import { terrainContribution } from '../../../../assets-runtime/src/terrain.js';
import { testAssets } from '../../../../runtime/src/__tests__/helpers/runtime-assets.js';
import {
  defaultAssetDecoderContributions,
  installAssetDecoderContributions,
} from '../../../../runtime/src/asset-contributions.js';
import {
  WATER_BUOYANCY_RESOURCE,
  WATER_SYSTEM_RESOURCE,
  WATER_VISUAL_CONTACTS_RESOURCE,
  WaterSystem,
} from '../../index.js';
import { createWaterRenderSource } from '../../system.js';
import {
  installWaterRenderWorld,
  intersectWaterTerrainProvidersWithZones,
  reconcileWaterScene,
  WATER_SCENE_STATUS_RESOURCE,
  type WaterSceneAssetAccess,
  waterScenePlugin,
} from '../water-scene-plugin.js';

describe('Water resource, render source, and zone ground isolation', () => {
  it('installs and releases Water through tokens without taking same-named resources', async () => {
    const world = new World();
    const assets = testAssets(world);
    const namesake = defineResource<string>('WaterSystem');
    world.insertResource(namesake, 'independent owner');
    const provideAssets: Plugin = {
      name: 'test-water-assets',
      provide: 'assets',
      apply(ctx) {
        ctx.provide('assets', assets);
      },
    };
    const context = await createWorldContext(world, [
      provideAssets,
      scenePlugin(),
      waterScenePlugin(),
    ]);
    try {
      expect(world.getResource(WATER_SYSTEM_RESOURCE)).not.toBe('independent owner');
      expect(world.hasResource(WaterRenderSource)).toBe(true);
      expect(world.getResource(WATER_BUOYANCY_RESOURCE).steps).toEqual([]);
      expect(world.getResource(WATER_VISUAL_CONTACTS_RESOURCE).contacts).toEqual([]);
      expect(world.getResource(WATER_SCENE_STATUS_RESOURCE).waterCollisionFailures).toEqual([]);
    } finally {
      await context.fiber.dispose();
      assets.dispose();
    }
    for (const resource of [
      WATER_SYSTEM_RESOURCE,
      WaterRenderSource,
      WATER_BUOYANCY_RESOURCE,
      WATER_VISUAL_CONTACTS_RESOURCE,
      WATER_SCENE_STATUS_RESOURCE,
    ]) {
      expect(world.hasResource(resource)).toBe(false);
    }
    expect(world.getResource(namesake)).toBe('independent owner');
  });

  it('tracks sceneGeneration and dependencyGuids on lean WaterRenderSource with zero CPU mesh serialization', () => {
    const matGuid = '00000000-0000-7000-8000-000000000001';
    const farGuid = '00000000-0000-7000-8000-000000000002';
    const zoneAsset: WaterZoneAsset = {
      kind: 'water-zone',
      extentM: { spanXM: 64, spanZM: 64 },
      tileSizeM: 16,
      tessellationFactor: 2,
      lodScale: 1,
      farMaterialGuid: farGuid,
      waterInfo: {
        resolution: { widthPx: 64, heightPx: 64 },
        format: 'rgba16f',
        blurRadius: 0,
        localTessellation: false,
      },
    };
    const water = new WaterSystem(
      (g) => (g === 'zone-a' ? { generation: 1, asset: zoneAsset } : undefined),
      () => [{ guid: matGuid, kind: 'material', status: 'valid' }],
      () => [{ guid: 'zone-a', generation: 1, asset: zoneAsset }],
    );
    const source = createWaterRenderSource(water);
    expect(source.sceneGeneration).toBe(0);
    expect(source.dependencyGuids()).toEqual([farGuid]);
  });

  it('isolates a pending terrain tile to overlapping WaterZones without freezing distant WaterZones', async () => {
    const world = new World();
    const assets = new AssetRegistry();
    installAssetDecoderContributions(
      assets,
      defaultAssetDecoderContributions.map((entry) =>
        entry.kind.kind === 'terrain' ? terrainContribution : entry,
      ),
    );
    world.bindAssets(assets).unwrap();
    const installed = installWaterRenderWorld(world, assets);
    try {
      const water = world.getResource(WATER_SYSTEM_RESOURCE);
      const zoneNear: WaterZoneAsset = {
        kind: 'water-zone',
        extentM: { spanXM: 20, spanZM: 20 },
        tileSizeM: 10,
        tessellationFactor: 1,
        lodScale: 1,
        waterInfo: {
          resolution: { widthPx: 32, heightPx: 32 },
          format: 'rgba16f',
          blurRadius: 0,
          localTessellation: false,
        },
      };
      const layerMat = assets
        .create({
          kind: 'material',
          passes: [{ name: 'forward', program: { module: 'forgeax_material::standard' } }],
        })
        .unwrap();
      const terrainSource = {
        kind: 'terrain' as const,
        columns: 2,
        rows: 2,
        subsectionVertices: 2 as const,
        spacing: 10,
        heights: new Float32Array([0, 0, 0, 0]),
        weights: new Float32Array([1, 1, 1, 1]),
        layers: [{ material: layerMat, blend: 'weight' as const }],
        materialEncoding: { kind: 'weights' as const },
      };
      const zNear = assets.create(zoneNear).unwrap();
      const zFar = assets.create(zoneNear).unwrap();
      const tFar = assets.create(terrainSource).unwrap();
      const tNear = assets.create(terrainSource).unwrap();

      world
        .spawn(
          {
            component: GlobalTransform,
            data: { world: new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]) },
          },
          { component: WaterZoneInstance, data: { zone: zNear } },
        )
        .unwrap();
      world
        .spawn(
          {
            component: GlobalTransform,
            data: { world: new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 500, 0, 500, 1]) },
          },
          { component: WaterZoneInstance, data: { zone: zFar } },
        )
        .unwrap();
      world
        .spawn(
          {
            component: GlobalTransform,
            data: { world: new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 495, 0, 495, 1]) },
          },
          { component: WaterTerrainProvider, data: { terrain: tFar } },
        )
        .unwrap();
      world
        .spawn(
          {
            component: GlobalTransform,
            data: { world: new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]) },
          },
          { component: WaterTerrainProvider, data: { terrain: tNear } },
        )
        .unwrap();

      let pendingNear = false;
      const mockAccess: WaterSceneAssetAccess = {
        sourceGuid: (h) =>
          h === zNear
            ? 'zone-near'
            : h === zFar
              ? 'zone-far'
              : h === tFar
                ? 'terrain-far'
                : 'terrain-near',
        version: (h) => (h === tNear && pendingNear ? undefined : 1),
        read: (h) =>
          h === tNear && pendingNear ? undefined : assets.read(h as typeof zNear).unwrap(),
      };
      reconcileWaterScene(world, mockAccess, water);
      expect(water.zoneGroundQuerySnapshot('zone-near')?.pending).toBe(false);
      expect(water.zoneGroundQuerySnapshot('zone-far')?.pending).toBe(false);

      pendingNear = true;
      reconcileWaterScene(world, mockAccess, water);
      expect(water.zoneGroundQuerySnapshot('zone-near')?.pending).toBe(true);
      expect(water.zoneGroundQuerySnapshot('zone-far')?.pending).toBe(false);
      expect(intersectWaterTerrainProvidersWithZones([], []).size).toBe(0);
    } finally {
      await installed.dispose();
      assets.dispose();
    }
  });
});
