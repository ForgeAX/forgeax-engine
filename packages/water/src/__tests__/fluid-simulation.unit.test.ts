import { ENTITY_NULL_RAW, World } from '@forgeax/engine-ecs';
import { AssetGuid, definePackageId } from '@forgeax/engine-pack/source';
import { Collider, ColliderShapeValue } from '@forgeax/engine-physics';
import { GlobalTransform } from '@forgeax/engine-scene';
import { ok } from '@forgeax/engine-types';
import { describe, expect, it } from 'vitest';
import {
  computeShallowWaterRiverGridResolution,
  SHALLOW_WATER_BODY_SIM_DEFAULTS,
  SHALLOW_WATER_DEFAULT_IMPACT_TRACKER_ACTIVE_FOR_SECONDS,
  SHALLOW_WATER_DEFAULT_MAX_ACTIVE_PAWN_NUM,
  SHALLOW_WATER_DEFAULT_MAX_IMPULSE_FORCE_NUM,
  SHALLOW_WATER_DEFAULT_REMAIN_ACTIVE_FOR_SECONDS,
  SHALLOW_WATER_DEFAULT_RESOLUTION_MAX_AXIS,
  SHALLOW_WATER_DEFAULT_WORLD_GRID_SIZE_M,
  SHALLOW_WATER_IMPACT_TRACE_HALF_HEIGHT_M,
  SHALLOW_WATER_RIVER_DEFAULTS,
  ShallowWaterSettings,
  ShallowWaterSimParameters,
} from '../fluid-simulation.js';
import { buildWaterPackOutputs } from '../pack-cook.js';
import { createWaterAssetRegistry } from '../render/__tests__/water-registry.fixture.js';
import type {
  WaterFluidFrameInput,
  WaterFluidKernelFeatureHandle,
} from '../render/fluid-kernel-feature.js';
import { EcsWaterFluidSync, type WaterFluidSyncHostAdapter } from '../render/water-fluid-sync.js';
import {
  registerWaterSceneComponents,
  WaterBodyInstance,
  WaterFluidImpulseStream,
  WaterFluidSimulation,
  WaterShallowCollider,
} from '../scene/components.js';
import {
  appendImpulseRows,
  type ShallowWaterStreamImpactInput,
} from '../scene/water-fluid-impulse-stream.js';
import { validShallowWaterSettings, validShallowWaterSimParameters } from '../validate.js';

function makeWorldMatrix(x: number, y: number, z: number): Float32Array {
  return new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x, y, z, 1]);
}

function createFakeFluidHostAdapter() {
  let capturedFrames: readonly WaterFluidFrameInput[] = [];
  let featureEnabled = false;
  const fakeHandle: WaterFluidKernelFeatureHandle = {
    feature: {
      name: 'kernel.water-fluid',
      stage: 'before-main',
      enabled: false,
      install: () => ok(undefined),
    },
    mode: 'compute',
    supported: true,
    disposed: false,
    setFrames: (frames) => {
      capturedFrames = frames;
      return ok(frames.length);
    },
    field: () => undefined,
    bakedRiver: () => undefined,
    hasScheduledSteps: () => capturedFrames.some((f) => f.paused !== true),
    inspect: () => ({
      mode: 'compute',
      supported: true,
      stateFormat: 'rgba32float',
      activeInstances: capturedFrames.length,
      scheduledInstances: capturedFrames.length,
      totalSubstepsDispatched: 0,
      instances: [],
    }),
    clear: () => {
      capturedFrames = [];
    },
    resetForDeviceLoss: () => {
      capturedFrames = [];
    },
    dispose: () => {
      capturedFrames = [];
    },
  };
  const adapter: WaterFluidSyncHostAdapter = {
    fluidCapabilities: {
      supportsCompute: true,
      supportsStorageTexture: true,
      rgba16floatRenderable: true,
      rgba32floatRenderable: true,
    },
    enableWaterFluid: () => ok(fakeHandle),
    setFeatureEnabled: (_name, enabled) => {
      featureEnabled = enabled;
      return true;
    },
    waterFluidInfo: () => undefined,
  };
  return {
    adapter,
    getCapturedFrames: () => capturedFrames,
    isFeatureEnabled: () => featureEnabled,
  };
}

describe(' ShallowWaterSettings, Defaults & EcsWaterFluidSync Runtime Invariants', () => {
  it('exposes exact SI-metric defaults and validates decoupled ShallowWaterSettings / SimParameters', () => {
    expect(SHALLOW_WATER_DEFAULT_WORLD_GRID_SIZE_M).toBe(20.0);
    expect(SHALLOW_WATER_DEFAULT_RESOLUTION_MAX_AXIS).toBe(512);
    expect(SHALLOW_WATER_DEFAULT_MAX_ACTIVE_PAWN_NUM).toBe(6);
    expect(SHALLOW_WATER_DEFAULT_MAX_IMPULSE_FORCE_NUM).toBe(6);
    expect(SHALLOW_WATER_DEFAULT_REMAIN_ACTIVE_FOR_SECONDS).toBe(15.0);
    expect(SHALLOW_WATER_DEFAULT_IMPACT_TRACKER_ACTIVE_FOR_SECONDS).toBe(5.0);
    expect(SHALLOW_WATER_IMPACT_TRACE_HALF_HEIGHT_M).toBe(0.1);
    expect(SHALLOW_WATER_BODY_SIM_DEFAULTS.gravityMps2).toBeCloseTo(9.8, 5);
    expect(SHALLOW_WATER_RIVER_DEFAULTS.numSteps).toBeGreaterThan(0);

    expect(computeShallowWaterRiverGridResolution({ x: 40, y: 20 }, 512)).toEqual({
      x: 512,
      y: 256,
    });

    const defaultSettings = new ShallowWaterSettings();
    expect(defaultSettings.shallowWaterSimParameters).toBeInstanceOf(ShallowWaterSimParameters);
    expect(defaultSettings.defaultShallowWaterCollisionNdc).toBeNull();
    expect(defaultSettings.waterMpc).toBeNull();
    expect(defaultSettings.maxActivePawnNum).toBe(6);
    expect(defaultSettings.maxImpulseForceNum).toBe(6);
    expect(defaultSettings.getCategoryName()).toBe('Plugins');
    expect(validShallowWaterSettings(defaultSettings)).toBe(true);

    expect(validShallowWaterSimParameters({ worldGridSizeM: 24, resolutionMaxAxis: 256 })).toBe(
      true,
    );
    expect(validShallowWaterSimParameters({ worldGridSizeM: -1 })).toBe(false);
    expect(validShallowWaterSimParameters({ resolutionMaxAxis: 0 })).toBe(false);

    expect(
      validShallowWaterSettings({
        useDefaultShallowWaterSubsystem: true,
        shallowWaterSimParameters: { worldGridSizeM: 32, resolutionMaxAxis: 512 },
        maxActivePawnNum: 4,
        maxImpulseForceNum: 8,
      }),
    ).toBe(true);
    expect(validShallowWaterSettings({ maxActivePawnNum: -1 })).toBe(false);
  });

  it('enforces 15s idle auto-sleep (paused), default budget 6, sticky UpdateActivePawns + 3D sort, and vertical RegisterImpact wake gating', async () => {
    const assets = createWaterAssetRegistry();
    const world = new World({ assets });
    const disposeWater = registerWaterSceneComponents(world);
    world.components.register(Collider).unwrap();
    world.components.register(GlobalTransform).unwrap();
    const sync = new EcsWaterFluidSync();
    const { adapter, getCapturedFrames, isFeatureEnabled } = createFakeFluidHostAdapter();

    try {
      const packageId = definePackageId('019a0000-0000-7000-8000-000000000899');
      const matGuid = AssetGuid.format(AssetGuid.derive(packageId, 'material'));
      const cooked = (
        await buildWaterPackOutputs(
          {
            body: {
              kind: 'water-body',
              type: 'lake',
              baseHeightM: 0.0,
              surfaceMaterialGuid: matGuid,
              spline: {
                closed: true,
                points: [
                  { positionM: [-20, 0, -20] },
                  { positionM: [20, 0, -20] },
                  { positionM: [20, 0, 20] },
                  { positionM: [-20, 0, 20] },
                ],
              },
            },
          },
          { packageId },
        )
      ).unwrap();
      const bodyHandle = assets.create(cooked.body).unwrap();
      const recipeHandle = assets
        .create({
          kind: 'water-simulation-recipe',
          system: 'water-advanced',
          configurationVersion: 1,
          enabledFeatures: [],
          materialGuids: [],
          textureGuids: [],
        } as never)
        .unwrap();

      const bodyEntity = world
        .spawn(
          { component: WaterBodyInstance, data: { body: bodyHandle } },
          { component: GlobalTransform, data: { world: makeWorldMatrix(0, 2.0, 0) } },
        )
        .unwrap();
      const simEntity = world
        .spawn(
          {
            component: WaterFluidSimulation,
            data: { recipe: recipeHandle, body: bodyEntity, enabled: true, resetRevision: 0 },
          },
          {
            component: WaterFluidImpulseStream,
            data: { sequence: 0, rows: new Float32Array(0) },
          },
          { component: GlobalTransform, data: { world: makeWorldMatrix(0, 2.0, 0) } },
        )
        .unwrap();

      // 1. Spawned idle without overlap -> paused = true immediately
      sync.sync(world, adapter, 1, 1.0, 1 / 60);
      expect(getCapturedFrames()[0]?.paused).toBe(true);
      expect(isFeatureEnabled()).toBe(false);

      // 2. High-altitude out-of-range impact (y = 20m vs water y = 2.0m, radius = 0.5m) -> rejected by vertical trace, stays paused
      const highImpact: ShallowWaterStreamImpactInput = {
        kind: 'direct',
        positionM: { x: 0, y: 20.0, z: 0 },
        velocityMps: { x: 0, y: -5, z: 0 },
        radiusM: 0.5,
        lifetimeSeconds: 5.0,
      };
      world
        .set(simEntity, WaterFluidImpulseStream, {
          sequence: 1,
          rows: Array.from(appendImpulseRows(new Float32Array(0), [highImpact])),
        })
        .unwrap();
      sync.sync(world, adapter, 2, 2.0, 1 / 60);
      expect(getCapturedFrames()[0]?.impacts).toHaveLength(0);
      expect(getCapturedFrames()[0]?.paused).toBe(true);

      // 3. Valid surface impact (y = 2.05m within 2.0m +- (0.5 + 0.1)m) + 8 impacts capped to default budget 6
      const surfaceImpacts: ShallowWaterStreamImpactInput[] = Array.from({ length: 8 }, (_, i) => ({
        kind: 'direct',
        positionM: { x: i * 0.2, y: 2.05, z: 0 },
        velocityMps: { x: 0, y: -4, z: 0 },
        radiusM: 0.5,
        lifetimeSeconds: 1.0,
      }));
      world
        .set(simEntity, WaterFluidImpulseStream, {
          sequence: 1 + surfaceImpacts.length,
          rows: Array.from(appendImpulseRows(new Float32Array(0), surfaceImpacts)),
        })
        .unwrap();
      sync.sync(world, adapter, 3, 10.0, 1 / 60);
      expect(getCapturedFrames()[0]?.impacts).toHaveLength(6);
      expect(getCapturedFrames()[0]?.paused).toBe(false);
      expect(isFeatureEnabled()).toBe(true);

      // Tracker expires at t = 11.0s; still awake at t = 25.5s (14.5s after last overlap at t = 11s), sleeps at t = 26.5s (> 15s)
      sync.sync(world, adapter, 4, 10.5, 1 / 60);
      expect(getCapturedFrames()[0]?.paused).toBe(false);
      sync.sync(world, adapter, 5, 25.2, 1 / 60);
      expect(getCapturedFrames()[0]?.paused).toBe(false);
      sync.sync(world, adapter, 6, 26.0, 1 / 60);
      expect(getCapturedFrames()[0]?.paused).toBe(true);

      // 4. Default collider budget = 6, 3D distance sort, and sticky active slot retention across frames
      const colliderEntities = Array.from({ length: 6 }, (_, i) =>
        world
          .spawn(
            { component: WaterShallowCollider, data: { enabled: true } },
            { component: Collider, data: { shape: ColliderShapeValue.sphere, radius: 0.5 } },
            { component: GlobalTransform, data: { world: makeWorldMatrix(2.0 + i * 0.5, 2.0, 0) } },
          )
          .unwrap(),
      );
      // Mid-air collider (y=10.0m, radius=0.5m > waterTopYM=2.0m) is gated out by vertical water-volume overlap,
      // while among overlapping colliders (water volume [-2.0m, 2.0m]), one deeper underwater (x=5.0, y=-0.5 -> 3D distSq = 25 + 6.25 = 31.25)
      // loses 3D distance sort to one near the waterline (x=5.5, y=2.2, bottom=1.7 <= 2.0 -> 3D distSq = 30.25 + 0.04 = 30.29)
      world
        .spawn(
          { component: WaterShallowCollider, data: { enabled: true } },
          { component: Collider, data: { shape: ColliderShapeValue.sphere, radius: 0.5 } },
          { component: GlobalTransform, data: { world: makeWorldMatrix(1.0, 10.0, 0) } },
        )
        .unwrap();
      world
        .spawn(
          { component: WaterShallowCollider, data: { enabled: true } },
          { component: Collider, data: { shape: ColliderShapeValue.sphere, radius: 0.5 } },
          { component: GlobalTransform, data: { world: makeWorldMatrix(5.0, -0.5, 0) } },
        )
        .unwrap();
      const overheadCloser3D = world
        .spawn(
          { component: WaterShallowCollider, data: { enabled: true } },
          { component: Collider, data: { shape: ColliderShapeValue.sphere, radius: 0.5 } },
          { component: GlobalTransform, data: { world: makeWorldMatrix(5.5, 2.2, 0) } },
        )
        .unwrap();

      sync.sync(world, adapter, 7, 30.0, 1 / 60);
      expect(getCapturedFrames()[0]?.colliders).toHaveLength(6);
      expect(getCapturedFrames()[0]?.paused).toBe(false);

      // Move sticky collider #0 to x = 8.0m (still inside 10m half-span, farther than x = 5.5m),
      // verify sticky retention keeps all 6 original colliders without thrashing
      const firstSticky = colliderEntities[0];
      expect(firstSticky).toBeDefined();
      if (firstSticky !== undefined && Number(firstSticky) !== ENTITY_NULL_RAW) {
        world.set(firstSticky, GlobalTransform, { world: makeWorldMatrix(8.0, 2.0, 0) }).unwrap();
      }
      sync.sync(world, adapter, 8, 30.1, 1 / 60);
      const stickyPositionsX = getCapturedFrames()[0]?.colliders?.map((c) => c.positionM[0]) ?? [];
      expect(stickyPositionsX).toHaveLength(6);
      expect(stickyPositionsX).toContain(8.0);
      expect(stickyPositionsX).not.toContain(5.5);

      // Move sticky collider #0 outside the 10m grid half-span (x = 50m) -> frees 1 slot,
      // which 3D distance sort fills with overheadCloser3D (x = 5.5, y = 3.0) over (x = 5.0, y = 10.0)!
      if (firstSticky !== undefined) {
        world.set(firstSticky, GlobalTransform, { world: makeWorldMatrix(50.0, 2.0, 0) }).unwrap();
      }
      expect(Number(overheadCloser3D)).toBeGreaterThan(0);
      sync.sync(world, adapter, 9, 30.2, 1 / 60);
      const refilledPositionsX =
        getCapturedFrames()[0]?.colliders?.map((c) => c.positionM[0]) ?? [];
      expect(refilledPositionsX).toHaveLength(6);
      expect(refilledPositionsX).toContain(5.5);
      expect(refilledPositionsX).not.toContain(5.0);
    } finally {
      sync.dispose();
      disposeWater();
    }
  });
});
