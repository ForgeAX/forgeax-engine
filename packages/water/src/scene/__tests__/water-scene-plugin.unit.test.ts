import { bindReceivedAsset } from '@forgeax/engine-assets-runtime/internal';
import { createWorldContext, World } from '@forgeax/engine-ecs';
import { AssetGuid, definePackageId } from '@forgeax/engine-pack/source';
import type { Plugin } from '@forgeax/engine-plugin';
import { Materials } from '@forgeax/engine-render';
import {
  GlobalTransform,
  scenePlugin,
  Transform,
  WaterBodyInstance,
  WaterExclusionMode,
  WaterExclusionVolume,
  WaterFluidImpulseStream,
  WaterFluidSimulation,
  WaterZoneInstance,
} from '@forgeax/engine-scene';
import type {
  WaterBodyAsset,
  WaterFluidSimulationSource,
  WaterZoneAsset,
} from '@forgeax/engine-types';
import { describe, expect, it } from 'vitest';
import { testAssets } from '../../../../runtime/src/__tests__/helpers/runtime-assets.js';
import {
  buildWaterPackOutputs,
  WATER_BUOYANCY_RESOURCE,
  WATER_SYSTEM_RESOURCE,
  WATER_VISUAL_CONTACTS_RESOURCE,
  WaterQueryFlags,
} from '../../index.js';
import {
  installWaterRenderWorld,
  reconcileWaterScene,
  WATER_SCENE_STATUS_RESOURCE,
  type WaterSceneAssetAccess,
  waterScenePlugin,
  waterSceneSnapshot,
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
    rollAngle: 0,
    angleUnit: 'degrees' as const,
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
          maxWaveHeightM: 0,
          surfaceMaterialGuid,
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

async function cookLakeAsset(zoneGuid: string): Promise<WaterBodyAsset> {
  return (await cookLakeOutputs(zoneGuid)).body as WaterBodyAsset;
}

describe('waterScenePlugin single-pass ECS sync & in-place WaterExclusionVolume diffing', () => {
  it('propagates in-place WaterExclusionVolume transform and extents edits while keeping steady frames zero-copy', async () => {
    const world = new World();
    const assets = testAssets(world);
    const installed = installWaterRenderWorld(world, assets);
    try {
      const water = world.getResource(WATER_SYSTEM_RESOURCE);
      const zoneGuid = '00000000-0000-7000-8000-000000000201';
      const bodyAssetGuid = '00000000-0000-7000-8000-000000000202';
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
      const lakeAsset = await cookLakeAsset(zoneGuid);
      const zoneHandle = assets.create(zoneAsset).unwrap();
      const bodyHandle = assets.create(lakeAsset).unwrap();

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

      const access: WaterSceneAssetAccess = {
        sourceGuid: (handle) =>
          handle === zoneHandle ? zoneGuid : handle === bodyHandle ? bodyAssetGuid : undefined,
        version: () => 1,
        read: (handle) => assets.read(handle as typeof zoneHandle).unwrap(),
      };

      reconcileWaterScene(world, access, water);
      const initialSnapshot = waterSceneSnapshot(world, bodyEntity);
      expect(initialSnapshot).toBeDefined();
      expect(initialSnapshot?.exclusionVolumes).toHaveLength(1);
      expect(initialSnapshot?.exclusionVolumes[0]?.worldMatrixM[12]).toBe(5);
      expect(initialSnapshot?.exclusionVolumes[0]?.worldMatrixM[14]).toBe(-4);
      const initialGeneration = water.sceneGeneration;

      // Steady frame: no scene changes -> zero generation bump, exact same cached snapshot object.
      reconcileWaterScene(world, access, water);
      expect(water.sceneGeneration).toBe(initialGeneration);
      expect(waterSceneSnapshot(world, bodyEntity)).toBe(initialSnapshot);

      // In-place translation of existing WaterExclusionVolume (volume count stays 1).
      world
        .set(exclusionEntity, GlobalTransform, {
          world: makeTranslationMatrix(18, 0, 22),
        })
        .unwrap();
      reconcileWaterScene(world, access, water);
      const movedSnapshot = waterSceneSnapshot(world, bodyEntity);
      expect(water.sceneGeneration).toBeGreaterThan(initialGeneration);
      expect(movedSnapshot?.exclusionVolumes).toHaveLength(1);
      expect(movedSnapshot?.exclusionVolumes[0]?.worldMatrixM[12]).toBe(18);
      expect(movedSnapshot?.exclusionVolumes[0]?.worldMatrixM[14]).toBe(22);

      // Query confirms the moved exclusion volume actively excludes water at (18, 0, 22) and restores (5, 0, -4).
      const queryAtNewPos = water
        .queryBody(`scene-entity:${bodyEntity}`, {
          positionM: [18, 0, 22],
          flags: WaterQueryFlags.ComputeLocation,
          timeSeconds: 0,
        })
        .unwrap();
      const queryAtOldPos = water
        .queryBody(`scene-entity:${bodyEntity}`, {
          positionM: [5, 0, -4],
          flags: WaterQueryFlags.ComputeLocation,
          timeSeconds: 0,
        })
        .unwrap();
      expect(queryAtNewPos.excluded).toBe(true);
      expect(queryAtOldPos.excluded).toBe(false);

      // In-place halfExtentsM edit without moving transform.
      const generationBeforeResize = water.sceneGeneration;
      world
        .set(exclusionEntity, WaterExclusionVolume, {
          mode: WaterExclusionMode.addListedBodiesToExclusion,
          waterBodies: [bodyEntity],
          centerM: new Float32Array([1, 0, -1]),
          halfExtentsM: new Float32Array([12, 8, 10]),
        })
        .unwrap();
      reconcileWaterScene(world, access, water);
      const resizedSnapshot = waterSceneSnapshot(world, bodyEntity);
      expect(water.sceneGeneration).toBeGreaterThan(generationBeforeResize);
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
      const target = (channels: string) => ({
        format: 'rgba16float' as const,
        filter: 'linear' as const,
        address: 'clamp-to-edge' as const,
        origin: 'top-left' as const,
        channels,
        clear: [0, 0, 0, 1] as const,
      });
      const recipeSource: WaterFluidSimulationSource & { kind: 'water-simulation-recipe' } = {
        kind: 'water-simulation-recipe',
        system: 'fluid-simulation',
        configurationVersion: 2,
        solverMode: 'ripple',
        terrainMode: 'constant-depth',
        resolution: [64, 64],
        virtualFps: 60,
        maxStepsPerFrame: 4,
        gridExtentM: [24, 24],
        waveFoam: { resolution: 32, gridExtentM: 24 },
        maxImpulses: 16,
        impulseNoiseGuid: '019a0000-0000-7000-8000-000000000804',
        shallowFoamEnabled: false,
        foamEnabled: false,
        materialGuids: [],
        textureGuids: [],
        targets: {
          height: target('ripple-height-m') as never,
          velocity: target('velocity-xz-m/s') as never,
          normalHeight: target('normal-xz-height-m') as never,
          forces: target('height-foam-mask') as never,
          velocityForces: target('velocity-xz-m/s') as never,
          wave: target('wave-foam') as never,
          foam: target('foam') as never,
        },
        injectionLimits: {
          heightDeltaM: { encodedRange: [-2, 2], unit: 'm' },
          foamStrength: { encodedRange: [0, 4], unit: 'unitless' },
        },
        parameters: {
          travelSpeed: 0.9,
          rippleDamping: 0.01,
          rippleFoamDamping: 0.99,
          rippleFoamErasure: 0.1,
          fluidDampingPerSecond: 0.1,
          gravityMPerSecSquared: 9.8,
          shallowEdgeLengthM: 0.001,
          shallowFadingBackPerSecond: 0.25,
          terrainUseWaterDepthOnly: 0,
          shallowFoamFadePerSecond: 2,
          shallowFoamInjection: 0.5,
          shallowVelocityForFoamMPerSecond: 1.28,
          shallowFoamSlopeMinimum: 0.5,
          shallowFoamSlopeRange: 0.05,
          shallowNormalHeightScale: 1,
          constantWaterDepthM: 2,
          evaporationMPerSecond: 0,
          maskThreshold: 0.5,
          normalHeightScale: 1,
          normalDefaultDepthM: 0,
          normalFoamAmount: 0,
          normalFoamHeightScale: 0,
          normalEdgeFalloff: 0.2,
          waveNormalAmount: 1,
          waveNormalBias: 0,
          waveMinimumHeightM: 0.1,
          waveHeightDivisorM: 0.5,
          waveEdgeFalloff: 0.2,
          waveTimeBiasSeconds: 0,
          foamFadePerFrame: 0,
          foamDiffusion: 0.5,
          foamEdgeFalloff: 0.2,
          foamWetPerMeter: 2,
          foamWetFadePerFrame: 0.001,
          foamToneMapDensity: 0.1,
        },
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
              waveFoamCenterM: new Float32Array([0, 0, 0]),
            },
          },
        )
        .unwrap();

      // First update attaches WaterFluidImpulseStream without invalidating active QuerySpan iteration.
      world.update(1 / 60).unwrap();
      expect(world.hasComponent(simEntity, WaterFluidImpulseStream)).toBe(true);
      const water = world.getResource(WATER_SYSTEM_RESOURCE);
      const firstBodyGeneration = waterSceneSnapshot(world, Number(bodyEntity))?.sceneGeneration;
      const firstFluidGeneration =
        water.fluid.inspect()[`scene-entity:${simEntity}`]?.simulationGeneration;
      expect(firstBodyGeneration).toBeDefined();
      expect(firstFluidGeneration).toBe(1);

      // Subsequent steady frames must not hot-reload the body or bump fluid simulationGeneration.
      for (let frame = 0; frame < 5; frame++) {
        world.update(1 / 60).unwrap();
      }
      expect(waterSceneSnapshot(world, Number(bodyEntity))?.sceneGeneration).toBe(
        firstBodyGeneration,
      );
      expect(water.fluid.inspect()[`scene-entity:${simEntity}`]?.simulationGeneration).toBe(1);
    } finally {
      await context.fiber.dispose();
      assets.dispose();
    }
  });

  it('reuses frozen zone, body, ground, contact, and diagnostic array references across steady frames and publishes fresh arrays on the exact mutated frame', async () => {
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
      // Spawn one valid exclusion volume and one exclusion targeting a non-existent entity to exercise steady non-empty diagnostics too.
      const exclusionEntity = world
        .spawn(
          { component: Transform, data: { pos: [4, 0, -2] } },
          {
            component: WaterExclusionVolume,
            data: {
              mode: WaterExclusionMode.addListedBodiesToExclusion,
              waterBodies: [bodyEntity, 999999],
              centerM: new Float32Array([0, 0, 0]),
              halfExtentsM: new Float32Array([5, 4, 5]),
            },
          },
        )
        .unwrap();

      world.update(1 / 60).unwrap();

      const water = world.getResource(WATER_SYSTEM_RESOURCE);
      const status = world.getResource(WATER_SCENE_STATUS_RESOURCE);
      const zonesRef0 = water.zoneSnapshots();
      const bodiesRef0 = water.snapshots();
      const zoneBodiesRef0 = water.snapshots(zonesRef0[0]);
      const groundRef0 = water.zoneGroundSnapshot(zoneGuid);
      const dupZonesRef0 = status.duplicateZoneAssetGuids;
      const badBodiesRef0 = status.invalidBodyTransforms;
      const badExclTargetsRef0 = status.invalidExclusionBodyEntities;
      const contactsStateRef0 = world.getResource(WATER_VISUAL_CONTACTS_RESOURCE);
      const buoyancyStepsRef0 = world.getResource(WATER_BUOYANCY_RESOURCE).steps;

      expect(zonesRef0).toHaveLength(1);
      expect(bodiesRef0).toHaveLength(1);
      expect(badExclTargetsRef0).toHaveLength(1);
      expect(Object.isFrozen(zonesRef0)).toBe(true);
      expect(Object.isFrozen(bodiesRef0)).toBe(true);
      expect(Object.isFrozen(badExclTargetsRef0)).toBe(true);

      // Run 5 consecutive steady frames: every immutable array/receipt reference must stay strictly ===.
      for (let i = 0; i < 5; i++) {
        world.update(1 / 60).unwrap();
        expect(water.zoneSnapshots()).toBe(zonesRef0);
        expect(water.snapshots()).toBe(bodiesRef0);
        expect(water.snapshots(zonesRef0[0])).toBe(zoneBodiesRef0);
        expect(water.zoneGroundSnapshot(zoneGuid)).toBe(groundRef0);
        expect(status.duplicateZoneAssetGuids).toBe(dupZonesRef0);
        expect(status.invalidBodyTransforms).toBe(badBodiesRef0);
        expect(status.invalidExclusionBodyEntities).toBe(badExclTargetsRef0);
        expect(world.getResource(WATER_VISUAL_CONTACTS_RESOURCE)).toBe(contactsStateRef0);
        expect(world.getResource(WATER_BUOYANCY_RESOURCE).steps).toBe(buoyancyStepsRef0);
      }

      // Mutate the exclusion volume & clear the invalid target on the next frame: fresh frozen arrays publish immediately.
      world
        .set(exclusionEntity, WaterExclusionVolume, {
          mode: WaterExclusionMode.addListedBodiesToExclusion,
          waterBodies: [bodyEntity],
          centerM: new Float32Array([2, 0, 3]),
          halfExtentsM: new Float32Array([8, 4, 8]),
        })
        .unwrap();
      world.update(1 / 60).unwrap();

      const bodiesRef1 = water.snapshots();
      const zoneBodiesRef1 = water.snapshots(zonesRef0[0]);
      const badExclTargetsRef1 = status.invalidExclusionBodyEntities;
      expect(bodiesRef1).not.toBe(bodiesRef0);
      expect(zoneBodiesRef1).not.toBe(zoneBodiesRef0);
      expect(badExclTargetsRef1).not.toBe(badExclTargetsRef0);
      expect(badExclTargetsRef1).toEqual([]);
      expect(bodiesRef1[0]?.exclusionVolumes[0]?.halfExtentsM).toEqual([8, 4, 8]);
      // Unchanged zone snapshots still retain their exact prior frozen array reference!
      expect(water.zoneSnapshots()).toBe(zonesRef0);

      // Frame after mutation immediately stabilizes again.
      world.update(1 / 60).unwrap();
      expect(water.snapshots()).toBe(bodiesRef1);
      expect(water.snapshots(zonesRef0[0])).toBe(zoneBodiesRef1);
      expect(status.invalidExclusionBodyEntities).toBe(badExclTargetsRef1);
    } finally {
      await context.fiber.dispose();
      assets.dispose();
    }
  });
});
