import { bindReceivedAsset } from '@forgeax/engine-assets-runtime/internal';
import { createWorldContext, World } from '@forgeax/engine-ecs';
import { AssetGuid, definePackageId } from '@forgeax/engine-pack/source';
import type { Plugin } from '@forgeax/engine-plugin';
import { Camera, Materials } from '@forgeax/engine-render';
import { GlobalTransform, scenePlugin, Transform } from '@forgeax/engine-scene';
import type {
  WaterBodyAsset,
  WaterSimulationRecipeAsset,
  WaterZoneAsset,
} from '@forgeax/engine-types';
import { describe, expect, it } from 'vitest';
import { testAssets } from '../../../../runtime/src/__tests__/helpers/runtime-assets.js';
import {
  buildWaterPackOutputs,
  ShallowWaterSettings,
  WATER_BUOYANCY_RESOURCE,
  WATER_SHALLOW_WATER_SETTINGS_RESOURCE,
  WATER_SYSTEM_RESOURCE,
  WaterBodyInstance,
  WaterExclusionMode,
  WaterExclusionVolume,
  WaterFluidImpulseStream,
  WaterFluidSimulation,
  WaterQueryFlags,
  WaterZoneInstance,
} from '../../index.js';
import { WaterShallowWaterSettingsState } from '../components.js';
import {
  installWaterRenderWorld,
  WATER_SCENE_STATUS_RESOURCE,
  waterScenePlugin,
} from '../water-scene-plugin.js';

function makeTranslationMatrix(tx: number, ty: number, tz: number): Float32Array {
  return new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, tx, ty, tz, 1]);
}

async function cookLakeOutputs(zoneGuid: string, materialGuid?: string) {
  const packageId = definePackageId('019a0000-0000-7000-8000-000000000801');
  const surfaceMaterialGuid =
    materialGuid ?? AssetGuid.format(AssetGuid.derive(packageId, 'material'));
  const point = (inputKey: number, x: number, z: number) => ({
    inputKey,
    positionM: [x, 0, z] as const,
    arriveTangentM: [0, 0, 0] as const,
    leaveTangentM: [0, 0, 0] as const,
    up: [0, 1, 0] as const,
    widthM: 2,
    depthM: 4,
    velocityMPerSec: 0,
    audioIntensity: 0,
  });
  return (
    await buildWaterPackOutputs(
      {
        body: {
          kind: 'water-body',
          type: 'lake',
          zoneGuid,
          spline: {
            closed: true,
            points: [point(0, -50, -50), point(1, 50, -50), point(2, 50, 50), point(3, -50, 50)],
          },
          baseHeightM: 0,
          overlapPriority: 0,
          surfaceMaterialGuid,
          waterInfoMaterialGuid: surfaceMaterialGuid,
          underwaterPostProcessMaterialGuid: surfaceMaterialGuid,
          flags: { affectsWaterInfo: false, affectsWaterMesh: true, affectsLandscape: false },
          collision: { type: 'none', enabled: false },
          queryFootprint: [
            [-50, -50],
            [50, -50],
            [50, 50],
            [-50, 50],
          ],
        },
      },
      { packageId },
    )
  ).unwrap();
}

async function cookLakeAsset(zoneGuid: string, materialGuid?: string): Promise<WaterBodyAsset> {
  return (await cookLakeOutputs(zoneGuid, materialGuid)).body as WaterBodyAsset;
}

describe('waterScenePlugin single-pass ECS sync & in-place WaterExclusionVolume diffing', () => {
  it('propagates in-place WaterExclusionVolume transform and extents edits while keeping steady frames zero-copy', async () => {
    const world = new World();
    const assets = testAssets(world);
    const installed = installWaterRenderWorld(world, assets);
    try {
      const water = world.getResource(WATER_SYSTEM_RESOURCE);
      const zoneGuid = '019a0000-0000-7000-8000-000000000201';
      const bodyAssetGuid = '019a0000-0000-7000-8000-000000000202';
      const matGuid = '019a0000-0000-7000-8000-000000000203';
      const matHandle = assets
        .create(Materials.standard({ baseColor: [0.1, 0.4, 0.6, 1] }))
        .unwrap();
      bindReceivedAsset(assets, matHandle, matGuid, 'material');
      const zoneAsset: WaterZoneAsset = {
        kind: 'water-zone',
        extentM: { spanXM: 200, spanZM: 200 },
        tileSizeM: 10,
        tessellationFactor: 2,
        lodScale: 1,
        waterInfo: {
          resolution: { widthPx: 64, heightPx: 64 },
          format: 'rgba16f',
          blurRadius: 0,
          localTessellation: false,
        },
      };
      const { visibleMeshGuid: _omitted, ...lakeAsset } = await cookLakeAsset(zoneGuid, matGuid);
      const zoneHandle = assets.create(zoneAsset).unwrap();
      const bodyHandle = assets.create(lakeAsset as never).unwrap();
      bindReceivedAsset(assets, zoneHandle, zoneGuid, 'water-zone');
      bindReceivedAsset(assets, bodyHandle, bodyAssetGuid, 'water-body');

      world
        .spawn(
          { component: GlobalTransform, data: { world: makeTranslationMatrix(0, 0, 0) } },
          { component: WaterZoneInstance, data: { zone: zoneHandle } },
        )
        .unwrap();
      const bodyEntity = world
        .spawn(
          { component: GlobalTransform, data: { world: makeTranslationMatrix(0, 0, 0) } },
          { component: WaterBodyInstance, data: { body: bodyHandle } },
        )
        .unwrap();
      const exclusionEntity = world
        .spawn(
          { component: GlobalTransform, data: { world: makeTranslationMatrix(5, 0, -4) } },
          {
            component: WaterExclusionVolume,
            data: {
              mode: WaterExclusionMode.addListedBodiesToExclusion,
              waterBodies: [bodyEntity],
              centerM: new Float32Array([0, 0, 0]),
              halfExtentsM: new Float32Array([6, 4, 6]),
            },
          },
        )
        .unwrap();

      installed.reconcile();
      const initialSnapshot = water.snapshotByEntity(Number(bodyEntity));
      expect(initialSnapshot).toBeDefined();
      expect(initialSnapshot?.exclusionVolumes).toHaveLength(1);
      expect(initialSnapshot?.exclusionVolumes[0]?.worldMatrixM[12]).toBe(5);
      expect(initialSnapshot?.exclusionVolumes[0]?.worldMatrixM[14]).toBe(-4);
      const initialCollisionGen = initialSnapshot?.collisionGeneration ?? 0;

      installed.reconcile();
      expect(water.snapshotByEntity(Number(bodyEntity))?.collisionGeneration).toBe(
        initialCollisionGen,
      );
      expect(water.snapshotByEntity(Number(bodyEntity))).toBe(initialSnapshot);

      world
        .set(exclusionEntity, GlobalTransform, {
          world: makeTranslationMatrix(18, 0, 22),
        })
        .unwrap();
      installed.reconcile();
      const movedSnapshot = water.snapshotByEntity(Number(bodyEntity));
      expect(movedSnapshot?.collisionGeneration).toBeGreaterThan(initialCollisionGen);
      expect(movedSnapshot?.exclusionVolumes).toHaveLength(1);
      expect(movedSnapshot?.exclusionVolumes[0]?.worldMatrixM[12]).toBe(18);
      expect(movedSnapshot?.exclusionVolumes[0]?.worldMatrixM[14]).toBe(22);

      const bodyGuid = movedSnapshot?.guid as string;
      const queryAtNewPos = water
        .queryBody(bodyGuid, {
          positionM: [18, 0, 22],
          flags: WaterQueryFlags.ComputeLocation,
          timeSeconds: 0,
        })
        .unwrap();
      const queryAtOldPos = water
        .queryBody(bodyGuid, {
          positionM: [5, 0, -4],
          flags: WaterQueryFlags.ComputeLocation,
          timeSeconds: 0,
        })
        .unwrap();
      expect(queryAtNewPos.excluded).toBe(true);
      expect(queryAtOldPos.excluded).toBe(false);

      const generationBeforeResize = movedSnapshot?.collisionGeneration ?? 0;
      world
        .set(exclusionEntity, WaterExclusionVolume, {
          mode: WaterExclusionMode.addListedBodiesToExclusion,
          waterBodies: [bodyEntity],
          centerM: new Float32Array([1, 0, -1]),
          halfExtentsM: new Float32Array([12, 8, 10]),
        })
        .unwrap();
      installed.reconcile();
      const resizedSnapshot = water.snapshotByEntity(Number(bodyEntity));
      expect(resizedSnapshot?.collisionGeneration).toBeGreaterThan(generationBeforeResize);
      expect(resizedSnapshot?.exclusionVolumes[0]?.centerM).toEqual([1, 0, -1]);
      expect(resizedSnapshot?.exclusionVolumes[0]?.halfExtentsM).toEqual([12, 8, 10]);
    } finally {
      await installed.dispose();
      assets.dispose();
    }
  });

  it('keeps steady-state sceneGeneration stable across defensive AssetRegistry reads and publishes fluid impulses outside span iteration', async () => {
    const world = new World();
    const assets = testAssets(world);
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
      waterScenePlugin({ fluidImpulses: 'publish' }),
    ]);
    try {
      const zoneGuid = '019a0000-0000-7000-8000-000000000803';
      const surfaceMaterialGuid = '019a0000-0000-7000-8000-000000000805';
      const bodyAssetGuid = '019a0000-0000-7000-8000-000000000806';
      const recipeAssetGuid = '019a0000-0000-7000-8000-000000000807';
      const materialHandle = assets
        .create(Materials.standard({ baseColor: [0.2, 0.5, 0.7, 1] }))
        .unwrap();
      bindReceivedAsset(assets, materialHandle, surfaceMaterialGuid, 'material');
      const packed = await cookLakeOutputs(zoneGuid, surfaceMaterialGuid);
      const { visibleMeshGuid: _omittedMesh, ...lakeWithoutMesh } = packed.body as WaterBodyAsset;
      const bodyHandle = assets.create(lakeWithoutMesh as never).unwrap();
      bindReceivedAsset(assets, bodyHandle, bodyAssetGuid, 'water-body');
      const recipeSource: WaterSimulationRecipeAsset = {
        kind: 'water-simulation-recipe',
        system: 'water-advanced',
        configurationVersion: 1,
        enabledFeatures: [],
        materialGuids: [],
        textureGuids: [],
      };
      const recipeHandle = assets.create(recipeSource as never).unwrap();
      bindReceivedAsset(assets, recipeHandle, recipeAssetGuid, 'water-simulation-recipe');

      const bodyEntity = world
        .spawn(
          { component: Transform, data: {} },
          { component: WaterBodyInstance, data: { body: bodyHandle } },
        )
        .unwrap();
      const simEntity = world
        .spawn(
          { component: Transform, data: {} },
          {
            component: WaterFluidSimulation,
            data: {
              recipe: recipeHandle,
              body: bodyEntity,
            },
          },
        )
        .unwrap();

      world.update(1 / 60).unwrap();
      expect(world.hasComponent(simEntity, WaterFluidImpulseStream)).toBe(true);
      const water = world.getResource(WATER_SYSTEM_RESOURCE);
      const firstBodyGeneration = water.snapshotByEntity(Number(bodyEntity))?.sceneGeneration;
      expect(firstBodyGeneration).toBeDefined();

      for (let frame = 0; frame < 5; frame++) {
        world.update(1 / 60).unwrap();
      }
      expect(water.snapshotByEntity(Number(bodyEntity))?.sceneGeneration).toBe(firstBodyGeneration);
    } finally {
      await context.fiber.dispose();
      assets.dispose();
    }
  });

  it('reuses frozen zone, body, ground, and buoyancy array references across steady frames and publishes fresh arrays on the exact mutated frame', async () => {
    const world = new World();
    const assets = testAssets(world);
    const provideAssets: Plugin = {
      name: 'test-water-steady-assets',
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
      const zoneGuid = '019a0000-0000-7000-8000-000000000851';
      const surfaceMaterialGuid = '019a0000-0000-7000-8000-000000000852';
      const bodyAssetGuid = '019a0000-0000-7000-8000-000000000853';
      const zoneAsset: WaterZoneAsset = {
        kind: 'water-zone',
        extentM: { spanXM: 200, spanZM: 200 },
        tileSizeM: 10,
        tessellationFactor: 2,
        lodScale: 1,
        waterInfo: {
          resolution: { widthPx: 64, heightPx: 64 },
          format: 'rgba16f',
          blurRadius: 0,
          localTessellation: false,
        },
      };
      const zoneHandle = assets.create(zoneAsset).unwrap();
      bindReceivedAsset(assets, zoneHandle, zoneGuid, 'water-zone');

      const matHandle = assets
        .create(Materials.standard({ baseColor: [0.1, 0.4, 0.6, 1] }))
        .unwrap();
      bindReceivedAsset(assets, matHandle, surfaceMaterialGuid, 'material');

      const packed = await cookLakeOutputs(zoneGuid, surfaceMaterialGuid);
      const { visibleMeshGuid: _omitted, ...lakeWithoutMesh } = packed.body as WaterBodyAsset;
      const bodyHandle = assets.create(lakeWithoutMesh as never).unwrap();
      bindReceivedAsset(assets, bodyHandle, bodyAssetGuid, 'water-body');

      world
        .spawn(
          { component: Transform, data: {} },
          { component: WaterZoneInstance, data: { zone: zoneHandle } },
        )
        .unwrap();
      const bodyEntity = world
        .spawn(
          { component: Transform, data: {} },
          { component: WaterBodyInstance, data: { body: bodyHandle } },
        )
        .unwrap();
      const exclusionEntity = world
        .spawn(
          { component: Transform, data: { pos: [4, 0, -2] } },
          {
            component: WaterExclusionVolume,
            data: {
              mode: WaterExclusionMode.addListedBodiesToExclusion,
              waterBodies: [bodyEntity],
              centerM: new Float32Array([0, 0, 0]),
              halfExtentsM: new Float32Array([5, 4, 5]),
            },
          },
        )
        .unwrap();

      world.update(1 / 60).unwrap();

      const water = world.getResource(WATER_SYSTEM_RESOURCE);
      const status0 = world.getResource(WATER_SCENE_STATUS_RESOURCE);
      const zoneSnap0 = water.zoneSnapshot(zoneGuid);
      const bodySnap0 = water.snapshotByEntity(Number(bodyEntity));
      const groundRef0 = water.zoneGroundSnapshot(zoneGuid);
      const buoyancyStepsRef0 = world.getResource(WATER_BUOYANCY_RESOURCE).steps;

      expect(zoneSnap0).toBeDefined();
      expect(bodySnap0).toBeDefined();
      expect(status0.activeExclusionCount).toBe(1);
      expect(Object.isFrozen(zoneSnap0)).toBe(true);
      expect(Object.isFrozen(bodySnap0)).toBe(true);

      for (let i = 0; i < 5; i++) {
        world.update(1 / 60).unwrap();
        expect(water.zoneSnapshot(zoneGuid)).toBe(zoneSnap0);
        expect(water.snapshotByEntity(Number(bodyEntity))).toBe(bodySnap0);
        expect(water.zoneGroundSnapshot(zoneGuid)).toEqual(groundRef0);
        expect(world.getResource(WATER_BUOYANCY_RESOURCE).steps).toEqual(buoyancyStepsRef0);
      }

      world
        .set(exclusionEntity, WaterExclusionVolume, {
          mode: WaterExclusionMode.addListedBodiesToExclusion,
          waterBodies: [bodyEntity],
          centerM: new Float32Array([2, 0, 3]),
          halfExtentsM: new Float32Array([8, 4, 8]),
        })
        .unwrap();
      world.update(1 / 60).unwrap();

      const bodySnap1 = water.snapshotByEntity(Number(bodyEntity));
      expect(bodySnap1).not.toBe(bodySnap0);
      expect(bodySnap1?.exclusionVolumes[0]?.halfExtentsM).toEqual([8, 4, 8]);
      expect(water.zoneSnapshot(zoneGuid)).toBe(zoneSnap0);

      world.update(1 / 60).unwrap();
      expect(water.snapshotByEntity(Number(bodyEntity))).toBe(bodySnap1);
    } finally {
      await context.fiber.dispose();
      assets.dispose();
    }
  });

  it('mirrors WATER_SHALLOW_WATER_SETTINGS_RESOURCE into WaterShallowWaterSettingsState for Split-Worker render worlds', async () => {
    const world = new World();
    const assets = testAssets(world);
    const context = await createWorldContext(world, [scenePlugin(), waterScenePlugin()], assets);
    try {
      world.insertResource(
        WATER_SHALLOW_WATER_SETTINGS_RESOURCE,
        new ShallowWaterSettings({
          shallowWaterSimParameters: { worldGridSizeM: 22, resolutionMaxAxis: 256 },
          outputVelocity: true,
          maxActivePawnNum: 8,
          maxImpulseForceNum: 10,
        }),
      );
      world.update(1 / 60).unwrap();

      const rows: Array<ReturnType<typeof world.get<typeof WaterShallowWaterSettingsState>>> = [];
      const query = world.query({ read: [WaterShallowWaterSettingsState] });
      expect(query.ok).toBe(true);
      if (query.ok) {
        query.value.forEach((row) => {
          rows.push({ ok: true, value: row.get(WaterShallowWaterSettingsState) } as never);
        });
      }
      expect(rows).toHaveLength(1);
      expect((rows[0] as { ok: true; value: unknown }).value).toMatchObject({
        mirroredFromResource: true,
        worldGridSizeM: 22,
        resolutionMaxAxis: 256,
        outputVelocity: true,
        maxActivePawnNum: 8,
        maxImpulseForceNum: 10,
      });

      world.removeResource(WATER_SHALLOW_WATER_SETTINGS_RESOURCE);
      world.update(1 / 60).unwrap();
      let remaining = 0;
      const afterRemove = world.query({ read: [WaterShallowWaterSettingsState] });
      if (afterRemove.ok) {
        afterRemove.value.forEach(() => {
          remaining += 1;
        });
      }
      expect(remaining).toBe(0);
    } finally {
      await context.fiber.dispose();
      assets.dispose();
    }
  });

  it('classifies primary camera intersection using 2D view-space XY nearPlaneCornerDistanceM', async () => {
    const world = new World();
    world.components.register(Camera);
    const assets = testAssets(world);
    const provideAssets: Plugin = {
      name: 'test-water-assets-near-plane',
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
      const water = world.getResource(WATER_SYSTEM_RESOURCE);
      const zoneGuid = '019a0000-0000-7000-8000-000000000901';
      const bodyGuid = '019a0000-0000-7000-8000-000000000902';
      const matGuid = '019a0000-0000-7000-8000-000000000903';
      const matHandle = assets
        .create(Materials.standard({ baseColor: [0.1, 0.4, 0.6, 1] }))
        .unwrap();
      bindReceivedAsset(assets, matHandle, matGuid, 'material');
      const zoneAsset: WaterZoneAsset = {
        kind: 'water-zone',
        extentM: { spanXM: 200, spanZM: 200 },
        tileSizeM: 10,
        tessellationFactor: 2,
        lodScale: 1,
        waterInfo: {
          resolution: { widthPx: 64, heightPx: 64 },
          format: 'rgba16f',
          blurRadius: 0,
          localTessellation: false,
        },
      };
      const point = (inputKey: number, x: number, z: number) => ({
        inputKey,
        positionM: [x, 0, z] as const,
        arriveTangentM: [0, 0, 0] as const,
        leaveTangentM: [0, 0, 0] as const,
        up: [0, 1, 0] as const,
        widthM: 2,
        depthM: 4,
        velocityMPerSec: 0,
        audioIntensity: 0,
      });
      const cookedWithCollision = (
        await buildWaterPackOutputs(
          {
            body: {
              kind: 'water-body',
              type: 'lake',
              zoneGuid,
              spline: {
                closed: true,
                points: [
                  point(0, -50, -50),
                  point(1, 50, -50),
                  point(2, 50, 50),
                  point(3, -50, 50),
                ],
              },
              baseHeightM: 0,
              overlapPriority: 0,
              surfaceMaterialGuid: matGuid,
              waterInfoMaterialGuid: matGuid,
              underwaterPostProcessMaterialGuid: matGuid,
              flags: { affectsWaterInfo: false, affectsWaterMesh: true, affectsLandscape: false },
              collision: { type: 'polygon', enabled: true, channelDepthM: 12 },
              queryFootprint: [
                [-50, -50],
                [50, -50],
                [50, 50],
                [-50, 50],
              ],
            },
          },
          { packageId: definePackageId('019a0000-0000-7000-8000-000000000909') },
        )
      ).unwrap();
      const { visibleMeshGuid: _omitted, ...lakeAsset } =
        cookedWithCollision.body as WaterBodyAsset;
      const zoneHandle = assets.create(zoneAsset).unwrap();
      const bodyHandle = assets.create(lakeAsset as never).unwrap();
      bindReceivedAsset(assets, zoneHandle, zoneGuid, 'water-zone');
      bindReceivedAsset(assets, bodyHandle, bodyGuid, 'water-body');

      world
        .spawn(
          { component: Transform, data: {} },
          { component: WaterZoneInstance, data: { zone: zoneHandle } },
        )
        .unwrap();
      world
        .spawn(
          { component: Transform, data: {} },
          { component: WaterBodyInstance, data: { body: bodyHandle } },
        )
        .unwrap();

      // near=0.4, fov=90deg, aspect=0.75 => halfH=0.4, halfW=0.3 => 2D hypot=0.50m (3D hypot would be ~0.6403m)
      const camEntity = world
        .spawn(
          { component: Transform, data: { pos: new Float32Array([0, 0.55, 0]) } },
          { component: Camera, data: { fov: Math.PI / 2, aspect: 0.75, near: 0.4, far: 500 } },
        )
        .unwrap();

      world.update(1 / 60).unwrap();
      expect(water.viewState('main')?.overlappedBodies).toEqual([bodyGuid]);
      expect(water.viewState('main')?.intersection).toBe('above-water');

      world.set(camEntity, Transform, { pos: new Float32Array([0, 0.48, 0]) }).unwrap();
      world.update(1 / 60).unwrap();
      expect(water.viewState('main')?.intersection).toBe('possibly-intersecting');
    } finally {
      await context.fiber.dispose();
      assets.dispose();
    }
  });
});
