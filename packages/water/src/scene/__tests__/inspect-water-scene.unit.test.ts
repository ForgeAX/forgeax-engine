import { bindReceivedAsset } from '@forgeax/engine-assets-runtime/internal';
import { createWorldContext, World } from '@forgeax/engine-ecs';
import { definePackageId } from '@forgeax/engine-pack/source';
import { Collider, RigidBody } from '@forgeax/engine-physics';
import physics3d from '@forgeax/engine-physics-rapier3d';
import type { Plugin } from '@forgeax/engine-plugin';
import { Materials } from '@forgeax/engine-render';
import { scenePlugin, Transform } from '@forgeax/engine-scene';
import type { WaterBodyAsset, WaterWaveSetAsset, WaterZoneAsset } from '@forgeax/engine-types';
import { describe, expect, it } from 'vitest';
import { testAssets } from '../../../../runtime/src/__tests__/helpers/runtime-assets.js';
import {
  buildWaterPackOutputs,
  WATER_SYSTEM_RESOURCE,
  WaterBodyInstance,
  WaterExclusionMode,
  WaterExclusionVolume,
  WaterPontoonSet,
  WaterZoneInstance,
} from '../../index.js';
import { inspectWaterScene, waterScenePlugin } from '../../scene.js';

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
  it('returns installed=false with zeroed pure-JSON fields when waterScenePlugin is not installed', () => {
    const world = new World();
    const report = inspectWaterScene(world);
    assertPureJsonSnapshot(report);
    expect(report).toMatchObject({
      installed: false,
      sceneGeneration: 0,
      zones: [],
      bodies: [],
      exclusions: [],
      quadTree: [],
      buoyancy: {
        installed: false,
        stepEntityCount: 0,
        submergedEntityCount: 0,
        pontoonsInWaterCount: 0,
        forceEventCount: 0,
        splashWakeEventCount: 0,
        failureCount: 0,
      },
      underwater: {
        cameraSubmerged: false,
        audioUnderwater: false,
        cameraUnderwaterDepthM: -1,
        activeIntersection: 'above-water',
        views: [],
      },
      issues: [],
    });
  });

  it('captures live zones, bodies, Gerstner wave count, exclusions, quadtree tiles, submersion, and buoyancy', async () => {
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
              overlapPriority: 3,
              surfaceMaterialGuid: surfaceMatGuid,
              waterInfoMaterialGuid: surfaceMatGuid,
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
          { component: Transform, data: { pos: [0, 0.2, 0] } },
          { component: RigidBody, data: { mass: 12 } },
          { component: Collider, data: { halfExtents: [0.5, 0.5, 0.5] } },
          { component: WaterPontoonSet, data: { anchorsM: [0, 0, 0], radiiM: [0.5] } },
        )
        .unwrap();

      for (let i = 0; i < 30; i++) {
        world.update(1 / 60).unwrap();
      }

      const aboveReport = inspectWaterScene(world, {
        viewId: 'main',
        observerPositionM: [0, 8, 24],
      });
      assertPureJsonSnapshot(aboveReport);
      expect(aboveReport.installed).toBe(true);
      expect(aboveReport.zones).toHaveLength(1);
      expect(aboveReport.zones[0]?.guid).toBe(zoneGuid);
      expect(aboveReport.bodies).toHaveLength(1);
      expect(aboveReport.bodies[0]).toMatchObject({
        type: 'lake',
        hasWaves: true,
        waveCount: 2,
        exclusionCount: 1,
      });
      expect(aboveReport.exclusions).toHaveLength(2);
      expect(aboveReport.quadTree[0]?.visibleInstanceCount).toBeGreaterThan(0);
      expect(aboveReport.underwater.cameraSubmerged).toBe(false);

      const water = world.getResource(WATER_SYSTEM_RESOURCE);
      water
        .updateViewState({
          viewId: 'main',
          traceGeneration: 1,
          positionM: [0, -2, 0],
          timeSeconds: 1,
          nearPlaneCornerDistanceM: 0.1,
        })
        .unwrap();
      const submergedReport = inspectWaterScene(world, {
        viewId: 'main',
        observerPositionM: [0, -2, 0],
      });
      assertPureJsonSnapshot(submergedReport);
      expect(submergedReport.cameraSubmerged).toBe(true);
      expect(submergedReport.underwater.cameraSubmerged).toBe(true);

      water
        .updateViewState({
          viewId: 'main',
          traceGeneration: 2,
          positionM: [12, -2, 12],
          timeSeconds: 1,
          nearPlaneCornerDistanceM: 0.1,
        })
        .unwrap();
      const excludedReport = inspectWaterScene(world, { viewId: 'main' });
      assertPureJsonSnapshot(excludedReport);
      expect(excludedReport.cameraSubmerged).toBe(false);
    } finally {
      await context.fiber.dispose();
      assets.dispose();
    }
  });

  it('surfaces live unbound-zone and buoyancy-failed diagnostics directly without a parallel registry', async () => {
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
        [-10, -10],
        [10, -10],
        [10, 10],
        [-10, 10],
      ];
      const packed = (
        await buildWaterPackOutputs(
          {
            lake: {
              kind: 'water-body',
              type: 'lake',
              zoneGuid: missingZoneGuid,
              surfaceMaterialGuid: surfaceMatGuid,
              waterInfoMaterialGuid: surfaceMatGuid,
              underwaterPostProcessMaterialGuid: surfaceMatGuid,
              flags: { affectsWaterInfo: false, affectsWaterMesh: true, affectsLandscape: false },
              collision: { type: 'none', enabled: false },
              spline: {
                closed: true,
                points: corners.map(([x, z], inputKey) => ({
                  inputKey,
                  positionM: [x, 0, z],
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

      world
        .spawn(
          { component: Transform, data: {} },
          { component: WaterBodyInstance, data: { body: bodyHandle } },
        )
        .unwrap();
      world
        .spawn(
          { component: Transform, data: {} },
          { component: WaterPontoonSet, data: { anchorsM: [0, 0, 0], radiiM: [0.5] } },
        )
        .unwrap();

      world.update(3 / 60).unwrap();
      const report = inspectWaterScene(world);
      assertPureJsonSnapshot(report);
      expect(report.issues.map((issue) => issue.code)).toEqual(
        expect.arrayContaining(['zone-unbound', 'buoyancy-failed']),
      );
    } finally {
      await context.fiber.dispose();
      assets.dispose();
    }
  });
});
