import { bindReceivedAsset } from '@forgeax/engine-assets-runtime/internal';
import { createWorldContext, World } from '@forgeax/engine-ecs';
import { definePackageId } from '@forgeax/engine-pack/source';
import { Collider, RigidBody } from '@forgeax/engine-physics';
import physics3d from '@forgeax/engine-physics-rapier3d';
import type { Plugin } from '@forgeax/engine-plugin';
import { Camera, Materials } from '@forgeax/engine-render';
import {
  scenePlugin,
  Transform,
  WaterBodyInstance,
  WaterExclusionMode,
  WaterExclusionVolume,
  WaterFluidSimulation,
  WaterPontoonSet,
  WaterZoneInstance,
} from '@forgeax/engine-scene';
import type {
  WaterBodyAsset,
  WaterFluidSimulationSource,
  WaterWaveSetAsset,
  WaterZoneAsset,
} from '@forgeax/engine-types';
import { describe, expect, it } from 'vitest';
import { testAssets } from '../../../../runtime/src/__tests__/helpers/runtime-assets.js';
import { buildWaterPackOutputs, WATER_SYSTEM_RESOURCE } from '../../index.js';
import { inspectWaterScene, waterSceneBuildMeshViews, waterScenePlugin } from '../../scene.js';

function assertPureJsonSnapshot(value: unknown): void {
  const ancestors = new Set<object>();
  const walk = (node: unknown, path: string): void => {
    expect(node, path).not.toBeUndefined();
    expect(typeof node, path).not.toBe('function');
    expect(typeof node, path).not.toBe('symbol');
    if (typeof node === 'number') {
      expect(Number.isFinite(node), path).toBe(true);
      return;
    }
    if (node === null || typeof node !== 'object') {
      return;
    }
    expect(ancestors.has(node), path).toBe(false);
    expect(Object.getOwnPropertySymbols(node).length, path).toBe(0);
    expect(node instanceof Map, path).toBe(false);
    expect(node instanceof Set, path).toBe(false);
    expect(ArrayBuffer.isView(node), path).toBe(false);
    const descriptors = Object.getOwnPropertyDescriptors(node);
    ancestors.add(node);
    if (Array.isArray(node)) {
      const keys = Object.keys(node);
      expect(keys.length, path).toBe(node.length);
      for (let index = 0; index < node.length; index++) {
        expect(keys[index], path).toBe(String(index));
        const descriptor = descriptors[String(index)];
        expect(descriptor?.enumerable, `${path}[${index}]`).toBe(true);
        expect(descriptor !== undefined && 'value' in descriptor, `${path}[${index}]`).toBe(true);
        walk(node[index], `${path}[${index}]`);
      }
      ancestors.delete(node);
      return;
    }
    expect(Object.getPrototypeOf(node), path).toBe(Object.prototype);
    for (const [key, descriptor] of Object.entries(descriptors)) {
      expect(descriptor.enumerable, `${path}.${key}`).toBe(true);
      expect('value' in descriptor, `${path}.${key}`).toBe(true);
      walk(descriptor.value, `${path}.${key}`);
    }
    ancestors.delete(node);
  };
  walk(value, '$');
  expect(JSON.parse(JSON.stringify(value))).toEqual(value);
}

describe('inspectWaterScene on-demand pure-JSON inspection', () => {
  it('returns admitted=false with zeroed pure-JSON fields when waterScenePlugin is not installed', () => {
    const world = new World();
    const report = inspectWaterScene(world);
    assertPureJsonSnapshot(report);
    expect(report).toEqual({
      admitted: false,
      zones: [],
      bodies: [],
      exclusionVolumes: { totalCount: 0, activeCount: 0 },
      view: {
        activeZoneId: null,
        cameraSubmerged: false,
        cameraExcluded: false,
        visibleTileCount: 0,
        lodCount: 0,
      },
      simulation: {
        fluidEnabled: false,
        activeRippleSourceCount: 0,
        buoyantBodyCount: 0,
        sleepingBuoyantBodyCount: 0,
      },
      issues: [],
    });
  });

  it('captures live zones, bodies, Gerstner wave count, exclusions, view tiles/submersion, fluid, and sleeping buoyancy', async () => {
    const world = new World();
    const assets = testAssets(world);
    const provideAssets: Plugin = {
      name: 'test-inspect-assets',
      provide: 'assets',
      apply(ctx) {
        ctx.provide('assets', assets);
      },
    };
    const context = await createWorldContext(world, [
      provideAssets,
      scenePlugin(),
      physics3d,
      waterScenePlugin({ fluidImpulses: 'publish' }),
    ]);
    try {
      const packageId = definePackageId('019a0000-0000-7000-8000-000000000901');
      const zoneGuid = '019a0000-0000-7000-8000-000000000902';
      const surfaceMatGuid = '019a0000-0000-7000-8000-000000000903';
      const underwaterMatGuid = '019a0000-0000-7000-8000-000000000904';
      const waveSetGuid = '019a0000-0000-7000-8000-000000000905';
      const bodyAssetGuid = '019a0000-0000-7000-8000-000000000906';
      const recipeGuid = '019a0000-0000-7000-8000-000000000907';

      const zoneAsset: WaterZoneAsset = {
        kind: 'water-zone',
        extentM: { spanXM: 128, spanZM: 128 },
        tileSizeM: 16,
        tessellationFactor: 3,
        lodScale: 1,
        waterInfo: {
          resolution: { widthPx: 256, heightPx: 256 },
          format: 'rgba16f',
          blurRadius: 1,
          localTessellation: false,
        },
      };
      const zoneHandle = assets.create(zoneAsset).unwrap();
      bindReceivedAsset(assets, zoneHandle, zoneGuid, 'water-zone');

      const surfaceMatHandle = assets
        .create(Materials.standard({ baseColor: [0.1, 0.4, 0.7, 1] }))
        .unwrap();
      bindReceivedAsset(assets, surfaceMatHandle, surfaceMatGuid, 'material');
      const underwaterMatHandle = assets
        .create(Materials.standard({ baseColor: [0.05, 0.2, 0.4, 1] }))
        .unwrap();
      bindReceivedAsset(assets, underwaterMatHandle, underwaterMatGuid, 'material');

      const waveSetAsset: WaterWaveSetAsset = {
        kind: 'water-wave-set',
        sourceMode: 'predefined',
        inputDigest: 'inspect-wave-set',
        depthMaskM: 0,
        maxWaveHeightM: 0.4,
        timeSource: 'scene-clock',
        waves: [
          { directionXZ: [1, 0], wavelengthM: 16, amplitudeM: 0.15, steepness: 0.15 },
          { directionXZ: [0, 1], wavelengthM: 10, amplitudeM: 0.1, steepness: 0.1 },
        ],
      };
      const waveSetHandle = assets.create(waveSetAsset as never).unwrap();
      bindReceivedAsset(assets, waveSetHandle, waveSetGuid, 'water-wave-set');

      const corners: [number, number][] = [
        [-48, -48],
        [48, -48],
        [48, 48],
        [-48, 48],
      ];
      const packed = (
        await buildWaterPackOutputs(
          {
            lake: {
              kind: 'water-body',
              type: 'lake',
              zoneGuid,
              waveSetGuid,
              baseHeightM: 0,
              maxWaveHeightM: 0.4,
              overlapPriority: 3,
              surfaceMaterialGuid: surfaceMatGuid,
              underwaterPostProcessMaterialGuid: underwaterMatGuid,
              flags: { affectsWaterInfo: false, affectsWaterMesh: true, affectsLandscape: false },
              collision: { type: 'polygon', enabled: true, channelDepthM: 12 },
              queryFootprint: corners,
              spline: {
                closed: true,
                points: corners.map(([x, z], inputKey) => ({
                  inputKey,
                  positionM: [x, 0, z],
                  arriveTangentM: [0, 0, 0],
                  leaveTangentM: [0, 0, 0],
                  up: [0, 1, 0],
                  rollAngle: 0,
                  angleUnit: 'degrees',
                  widthM: 8,
                  depthM: 12,
                  velocityMPerSec: 0,
                  audioIntensity: 0,
                })),
              },
            },
          },
          { packageId },
        )
      ).unwrap();
      const { visibleMeshGuid: _omittedMesh, ...lakeWithoutMesh } = packed.lake as WaterBodyAsset;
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
        impulseNoiseGuid: '019a0000-0000-7000-8000-000000000908',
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
      bindReceivedAsset(assets, recipeHandle, recipeGuid, 'water-simulation-recipe');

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
      // 1 active intersecting exclusion volume + 1 distant non-overlapping exclusion volume
      world
        .spawn(
          { component: Transform, data: { pos: [12, 0, 12] } },
          {
            component: WaterExclusionVolume,
            data: {
              mode: WaterExclusionMode.addListedBodiesToExclusion,
              waterBodies: [bodyEntity],
              centerM: new Float32Array([0, 0, 0]),
              halfExtentsM: new Float32Array([4, 6, 4]),
            },
          },
        )
        .unwrap();
      world
        .spawn(
          { component: Transform, data: { pos: [300, 0, 300] } },
          {
            component: WaterExclusionVolume,
            data: {
              mode: WaterExclusionMode.addListedBodiesToExclusion,
              waterBodies: [bodyEntity],
              centerM: new Float32Array([0, 0, 0]),
              halfExtentsM: new Float32Array([2, 2, 2]),
            },
          },
        )
        .unwrap();

      world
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

      // Dry-land buoyant prop (settles to sleep on dry ground platform) + active floating buoyant prop
      world
        .spawn(
          { component: Transform, data: { pos: [200, -1, 200] } },
          { component: Collider, data: { halfExtents: [10, 1, 10] } },
        )
        .unwrap();
      world
        .spawn(
          { component: Transform, data: { pos: [200, 0.5, 200] } },
          { component: RigidBody, data: { mass: 8 } },
          { component: Collider, data: { halfExtents: [0.5, 0.5, 0.5] } },
          { component: WaterPontoonSet, data: { anchorsM: [0, 0, 0], radiiM: [0.4] } },
        )
        .unwrap();
      world
        .spawn(
          { component: Transform, data: { pos: [0, 0.2, 0] } },
          { component: RigidBody, data: { mass: 12 } },
          { component: Collider, data: { halfExtents: [0.5, 0.5, 0.5] } },
          { component: WaterPontoonSet, data: { anchorsM: [0, 0, 0], radiiM: [0.5] } },
        )
        .unwrap();

      for (let i = 0; i < 180; i++) {
        world.update(1 / 60).unwrap();
      }

      // Live ECS Camera entity auto-populates inspectWaterScene(world).view on demand without manual render sync calls:
      world.components.register(Camera).unwrap();
      const camEntity = world
        .spawn({ component: Transform, data: { pos: [0, 8, 24] } }, { component: Camera, data: {} })
        .unwrap();
      world.update(1 / 60).unwrap();
      const autoCameraReport = inspectWaterScene(world);
      assertPureJsonSnapshot(autoCameraReport);
      expect(autoCameraReport.view.activeZoneId).toBe(zoneGuid);
      expect(autoCameraReport.view.cameraSubmerged).toBe(false);
      expect(autoCameraReport.view.cameraExcluded).toBe(false);
      expect(autoCameraReport.view.visibleTileCount).toBeGreaterThan(0);
      expect(autoCameraReport.view.lodCount).toBeGreaterThan(0);

      world.set(camEntity, Transform, { pos: [12, -2, 12] }).unwrap();
      world.update(1 / 60).unwrap();
      const autoDrydockReport = inspectWaterScene(world);
      expect(autoDrydockReport.view.cameraExcluded).toBe(true);
      expect(autoDrydockReport.view.cameraSubmerged).toBe(false);

      const water = world.getResource(WATER_SYSTEM_RESOURCE);
      waterSceneBuildMeshViews(world, { viewId: 'main', observerM: [0, -2, 0] });
      water
        .updateViewState({
          viewId: 'main',
          traceGeneration: 1,
          positionM: [0, -2, 0],
          timeSeconds: 1,
          nearPlaneCornerDistanceM: 0.1,
        })
        .unwrap();

      const submergedReport = inspectWaterScene(world);
      assertPureJsonSnapshot(submergedReport);
      expect(submergedReport.admitted).toBe(true);
      expect(submergedReport.zones).toEqual([
        {
          zoneId: zoneGuid,
          extentM: [128, 128],
          renderTargetResolution: [256, 256],
          bodyCount: 1,
        },
      ]);
      expect(submergedReport.bodies).toEqual([
        {
          bodyId: `scene-entity:${bodyEntity}`,
          zoneId: zoneGuid,
          bodyType: 'lake',
          overlapPriority: 3,
          waveCount: 2,
          hasMaterialSlots: true,
        },
      ]);
      expect(submergedReport.exclusionVolumes).toEqual({ totalCount: 2, activeCount: 1 });
      expect(submergedReport.view.activeZoneId).toBe(zoneGuid);
      expect(submergedReport.view.cameraSubmerged).toBe(true);
      expect(submergedReport.view.cameraExcluded).toBe(false);
      expect(submergedReport.view.visibleTileCount).toBeGreaterThan(0);
      expect(submergedReport.view.lodCount).toBeGreaterThan(0);
      expect(submergedReport.simulation.fluidEnabled).toBe(true);
      expect(submergedReport.simulation.buoyantBodyCount).toBe(2);
      expect(submergedReport.simulation.sleepingBuoyantBodyCount).toBe(1);
      expect(submergedReport.issues).toEqual([]);

      // Move camera inside the underwater exclusion volume at (12, -2, 12): cameraExcluded=true, cameraSubmerged=false.
      water
        .updateViewState({
          viewId: 'main',
          traceGeneration: 2,
          positionM: [12, -2, 12],
          timeSeconds: 1,
          nearPlaneCornerDistanceM: 0.1,
        })
        .unwrap();
      const excludedViewReport = inspectWaterScene(world);
      assertPureJsonSnapshot(excludedViewReport);
      expect(excludedViewReport.view.cameraExcluded).toBe(true);
      expect(excludedViewReport.view.cameraSubmerged).toBe(false);
    } finally {
      await context.fiber.dispose();
      assets.dispose();
    }
  });

  it('surfaces live unbound-zone, invalid-transform, and invalid-buoyancy diagnostics directly without a parallel registry', async () => {
    const world = new World();
    const assets = testAssets(world);
    const provideAssets: Plugin = {
      name: 'test-broken-water-assets',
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
      const packageId = definePackageId('019a0000-0000-7000-8000-000000000951');
      const missingZoneGuid = '019a0000-0000-7000-8000-000000000952';
      const surfaceMatGuid = '019a0000-0000-7000-8000-000000000953';
      const bodyAssetGuid = '019a0000-0000-7000-8000-000000000954';

      const matHandle = assets
        .create(Materials.standard({ baseColor: [0.2, 0.5, 0.7, 1] }))
        .unwrap();
      bindReceivedAsset(assets, matHandle, surfaceMatGuid, 'material');

      const corners: [number, number][] = [
        [-20, -20],
        [20, -20],
        [20, 20],
        [-20, 20],
      ];
      const packed = (
        await buildWaterPackOutputs(
          {
            lake: {
              kind: 'water-body',
              type: 'lake',
              zoneGuid: missingZoneGuid,
              baseHeightM: 0,
              maxWaveHeightM: 0,
              overlapPriority: 0,
              surfaceMaterialGuid: surfaceMatGuid,
              flags: { affectsWaterInfo: false, affectsWaterMesh: true, affectsLandscape: false },
              collision: { type: 'none', enabled: false },
              queryFootprint: corners,
              spline: {
                closed: true,
                points: corners.map(([x, z], inputKey) => ({
                  inputKey,
                  positionM: [x, 0, z],
                  arriveTangentM: [0, 0, 0],
                  leaveTangentM: [0, 0, 0],
                  up: [0, 1, 0],
                  rollAngle: 0,
                  angleUnit: 'degrees',
                  widthM: 4,
                  depthM: 4,
                  velocityMPerSec: 0,
                  audioIntensity: 0,
                })),
              },
            },
          },
          { packageId },
        )
      ).unwrap();
      const { visibleMeshGuid: _omitted, ...lakeWithoutMesh } = packed.lake as WaterBodyAsset;
      const bodyHandle = assets.create(lakeWithoutMesh as never).unwrap();
      bindReceivedAsset(assets, bodyHandle, bodyAssetGuid, 'water-body');

      // 1) Body referencing missing WaterZone -> zone-unbound error
      const unboundBody = world
        .spawn(
          { component: Transform, data: {} },
          { component: WaterBodyInstance, data: { body: bodyHandle } },
        )
        .unwrap();
      // 2) Body with non-finite GlobalTransform -> invalid-body-transform error
      const badTransformBody = world
        .spawn(
          { component: Transform, data: { pos: [Number.NaN, 0, 0] } },
          { component: WaterBodyInstance, data: { body: bodyHandle } },
        )
        .unwrap();
      // 3) Buoyant entity with physics plugin missing -> buoyancy-physics-unsupported error
      const badBuoyant = world
        .spawn(
          { component: Transform, data: {} },
          { component: WaterPontoonSet, data: { anchorsM: [0, 0, 0], radiiM: [0.5] } },
        )
        .unwrap();

      world.update(1 / 60).unwrap();

      const report = inspectWaterScene(world);
      assertPureJsonSnapshot(report);
      expect(report.admitted).toBe(true);
      expect(report.bodies[0]?.zoneId).toBeNull();
      const issueCodes = report.issues.map((issue) => `${issue.code}:${issue.subjectId}`);
      expect(issueCodes).toContain(`zone-unbound:scene-entity:${unboundBody}`);
      expect(issueCodes).toContain(`invalid-body-transform:scene-entity:${badTransformBody}`);
      expect(issueCodes).toContain(`buoyancy-physics-unsupported:scene-entity:${badBuoyant}`);
    } finally {
      await context.fiber.dispose();
      assets.dispose();
    }
  });
});
