import { bindReceivedAsset } from '@forgeax/engine-assets-runtime/internal';
import { createWorldContext, defineSystem, FixedUpdate, World } from '@forgeax/engine-ecs';
import { definePackageId } from '@forgeax/engine-pack/source';
import {
  Collider,
  PhysicsSimulation,
  type PhysicsWorld,
  PhysicsWorldResource,
  RigidBody,
} from '@forgeax/engine-physics';
import physics3d from '@forgeax/engine-physics-rapier3d';
import type { Plugin } from '@forgeax/engine-plugin';
import { Materials } from '@forgeax/engine-render';
import { ChildOf, scenePlugin, Transform } from '@forgeax/engine-scene';
import { ok, type WaterBodyAsset, type WaterZoneAsset } from '@forgeax/engine-types';
import { describe, expect, it } from 'vitest';
import { testAssets } from '../../../../runtime/src/__tests__/helpers/runtime-assets.js';
import { WaterBuoyancy } from '../../contracts.js';
import {
  buildWaterPackOutputs,
  buildWaterPhysicsCandidateInput,
  registerWaterSceneComponents,
  sphericalCapVolumeM3,
  WATER_BUOYANCY_RESOURCE,
  WaterBodyInstance,
  type WaterBuoyancyState,
  WaterExclusionMode,
  WaterExclusionVolume,
  WaterPontoonSet,
  WaterSystem,
  WaterZoneInstance,
} from '../../index.js';
import { installWaterBuoyancy } from '../water-buoyancy.js';
import { waterScenePlugin } from '../water-scene-plugin.js';

const state = (world: World) => world.getResource<WaterBuoyancyState>(WATER_BUOYANCY_RESOURCE);
const advance = (world: World, count = 1) => {
  for (let i = 0; i < count; i++) world.update(1 / 60).unwrap();
};
const spawnOverlapSensor = (world: World, pos: [number, number, number] = [10, 20, 30]) =>
  world
    .spawn(
      { component: Transform, data: { pos } },
      { component: Collider, data: { isSensor: true, halfExtents: [100, 100, 100] } },
    )
    .unwrap();

async function createSensorWaterSystem() {
  const water = new WaterSystem();
  const corners: [number, number][] = [
    [-200, -200],
    [200, -200],
    [200, 200],
    [-200, 200],
  ];
  const outputs = (
    await buildWaterPackOutputs(
      {
        lake: {
          kind: 'water-body',
          type: 'lake',
          baseHeightM: 0,
          overlapPriority: 0,
          shapeDilationM: 0,
          surfaceMaterialGuid: '019a0000-0000-7000-8000-000000000501',
          flags: { affectsWaterInfo: false, affectsWaterMesh: false, affectsLandscape: false },
          collision: { type: 'polygon', enabled: true, channelDepthM: 10 },
          queryFootprint: corners,
          spline: {
            closed: true,
            points: corners.map(([x, z], inputKey) => ({
              inputKey,
              positionM: [x, 0, z],
            })),
          },
        },
      },
      { packageId: definePackageId('019a0000-0000-7000-8000-000000000500') },
    )
  ).unwrap();
  if (outputs.lake?.kind !== 'water-body') throw new Error('Missing sensor lake fixture');
  const snapshot = water.upsertBody({
    guid: 'water/sensor',
    sourceVersion: '1',
    asset: outputs.lake,
  });
  return { water, snapshot };
}

function allDynamicBodiesSleeping(physics: PhysicsWorld): boolean {
  const raw = (
    physics as unknown as {
      raw: {
        bodies: {
          forEach(cb: (body: { isDynamic(): boolean; isSleeping(): boolean }) => void): void;
        };
      };
    }
  ).raw;
  let dynamicCount = 0;
  let allSleeping = true;
  raw.bodies.forEach((body) => {
    if (body.isDynamic()) {
      dynamicCount++;
      if (!body.isSleeping()) {
        allSleeping = false;
      }
    }
  });
  return dynamicCount > 0 && allSleeping;
}

describe('Water buoyancy fixed Runtime assembly', () => {
  it('resolves the translated root itself as a valid socket at root world origin with zero extra offset', async () => {
    const world = new World();
    const context = await createWorldContext(world, [scenePlugin(), physics3d]);
    const { water, snapshot } = await createSensorWaterSystem();
    const releaseComponents = registerWaterSceneComponents(world);
    let sensorEntity = -1;
    const releaseBuoyancy = installWaterBuoyancy(world, water, (entity) =>
      entity === sensorEntity ? snapshot : undefined,
    );
    try {
      sensorEntity = Number(spawnOverlapSensor(world));
      const root = world
        .spawn(
          { component: Transform, data: { pos: [10, 20, 30] } },
          { component: RigidBody, data: { mass: 10, gravityScale: 0 } },
          { component: Collider },
        )
        .unwrap();
      world
        .addComponent(root, {
          component: WaterPontoonSet,
          data: { anchorMode: 1, socketEntities: [root], anchorsM: [5, 5, 5], radiiM: [0.5] },
        })
        .unwrap();
      advance(world, 3);
      const step = state(world)
        .steps.find((row) => row.entity === root)
        ?.result.unwrap();
      expect(step?.pontoons[0]?.useCenterSocket).toBe(true);
      expect(step?.pontoons[0]?.centerLocationM).toEqual([10, 20, 30]);
    } finally {
      releaseBuoyancy();
      releaseComponents();
      await context.fiber.dispose();
    }
  });

  it.each([
    false,
    true,
  ])('assembles Water without pontoons with Physics=%s', async (withPhysics) => {
    const world = new World();
    const assets = testAssets(world);
    const provideAssets: Plugin = {
      name: 'test-assets',
      provide: 'assets',
      apply(ctx) {
        ctx.provide('assets', assets);
      },
    };
    const context = await createWorldContext(world, [
      provideAssets,
      scenePlugin(),
      ...(withPhysics ? [physics3d] : []),
      waterScenePlugin(),
    ]);
    try {
      advance(world, 3);
      expect(state(world)).toMatchObject({
        steps: [],
        forceEvents: [],
        splashWakeEvents: [],
      });
      expect(world.hasResource(PhysicsWorldResource)).toBe(withPhysics);
    } finally {
      await context.fiber.dispose();
      assets.dispose();
    }
  });

  it('reports unsupported enabled pontoons when ordinary Physics is absent', async () => {
    const world = new World();
    const assets = testAssets(world);
    const provideAssets: Plugin = {
      name: 'test-assets',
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
      const root = world
        .spawn(
          { component: Transform },
          { component: WaterPontoonSet, data: { anchorsM: [0, 0, 0], radiiM: [1] } },
        )
        .unwrap();
      advance(world, 3);
      expect(state(world)).toMatchObject({
        steps: [
          { entity: root, result: { ok: false, error: { code: 'buoyancy-physics-unsupported' } } },
        ],
        forceEvents: [],
        splashWakeEvents: [],
      });
    } finally {
      await context.fiber.dispose();
      assets.dispose();
    }
  });

  it('short-circuits dry-land WaterPontoonSet bodies with 0 force calls so Rapier enters sleep', async () => {
    const world = new World();
    const context = await createWorldContext(world, [scenePlugin(), physics3d]);
    const releaseComponents = registerWaterSceneComponents(world);
    const releaseBuoyancy = installWaterBuoyancy(world, new WaterSystem(), () => undefined);
    try {
      world
        .spawn(
          { component: Transform, data: { pos: [0, -1, 0] } },
          { component: Collider, data: { halfExtents: [20, 1, 20] } },
        )
        .unwrap();
      world
        .spawn(
          { component: Transform, data: { pos: [0, 0.5, 0] } },
          { component: RigidBody, data: { mass: 10 } },
          { component: Collider, data: { halfExtents: [0.5, 0.5, 0.5] } },
          { component: WaterPontoonSet, data: { anchorsM: [0, 0, 0], radiiM: [0.5] } },
        )
        .unwrap();
      advance(world, 200);
      expect(state(world).steps).toEqual([]);
      expect(state(world).forceEvents).toEqual([]);
      const physics = world.getResource<PhysicsWorld>(PhysicsWorldResource);
      expect(allDynamicBodiesSleeping(physics)).toBe(true);
    } finally {
      releaseBuoyancy();
      releaseComponents();
      await context.fiber.dispose();
    }
  });

  it('allows calm-water floating bodies to settle and enter Rapier sleep via wakeUp=false', async () => {
    const world = new World();
    const context = await createWorldContext(world, [scenePlugin(), physics3d]);
    const water = new WaterSystem();
    const corners: [number, number][] = [
      [-30, -30],
      [30, -30],
      [30, 30],
      [-30, 30],
    ];
    const outputs = (
      await buildWaterPackOutputs(
        {
          lake: {
            kind: 'water-body',
            type: 'lake',
            baseHeightM: 0,
            overlapPriority: 0,
            shapeDilationM: 0,
            surfaceMaterialGuid: '019a0000-0000-7000-8000-000000000572',
            flags: { affectsWaterInfo: false, affectsWaterMesh: false, affectsLandscape: false },
            collision: { type: 'polygon', enabled: true, channelDepthM: 10 },
            queryFootprint: corners,
            spline: {
              closed: true,
              points: corners.map(([x, z], inputKey) => ({
                inputKey,
                positionM: [x, 0, z],
                arriveTangentM: [0, 0, 0],
                leaveTangentM: [0, 0, 0],
                up: [0, 1, 0],
                widthM: 10,
                depthM: 10,
                velocityMPerSec: 0,
                audioIntensity: 0,
              })),
            },
          },
        },
        {
          packageId: definePackageId('019a0000-0000-7000-8000-000000000599'),
          readByGuid: async () => ok({ kind: 'unused' }),
        },
      )
    ).unwrap();
    if (outputs.lake?.kind !== 'water-body') {
      throw new Error('Missing cooked lake body');
    }
    water.upsertBody({ guid: 'water/calm', sourceVersion: '1', asset: outputs.lake });
    const waterEntity = world
      .spawn({ component: Transform }, { component: RigidBody, data: { type: 0 } })
      .unwrap();
    advance(world, 1);
    const releaseComponents = registerWaterSceneComponents(world);
    const releaseBuoyancy = installWaterBuoyancy(world, water, (entity) =>
      entity === waterEntity ? water.snapshot('water/calm') : undefined,
    );
    try {
      const physics = world.getResource<PhysicsWorld>(PhysicsWorldResource);
      const snapshot = water.snapshot('water/calm');
      if (
        !snapshot ||
        !physics.prepareDerivedShapeCandidate ||
        !physics.admitDerivedShapeCandidate
      ) {
        throw new Error('Missing derived physics admission capability');
      }
      const candidateInput = buildWaterPhysicsCandidateInput({
        entity: waterEntity,
        sourceKey: 'water/calm',
        revision: snapshot.sceneGeneration,
        body: outputs.lake,
        bodyWorldMatrixM: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
        exclusionVolumes: [],
      }).unwrap();
      const prepared = physics
        .prepareDerivedShapeCandidate({ ...candidateInput, bodyType: 'static' })
        .unwrap();
      physics.admitDerivedShapeCandidate(prepared).unwrap();

      world
        .spawn(
          { component: Transform, data: { pos: [0, 0.1, 0] } },
          { component: RigidBody, data: { mass: 10, linearDamping: 8, angularDamping: 8 } },
          { component: Collider, data: { halfExtents: [0.5, 0.5, 0.5] } },
          {
            component: WaterPontoonSet,
            data: {
              anchorsM: [-0.6, 0, -0.6, 0.6, 0, -0.6, -0.6, 0, 0.6, 0.6, 0, 0.6],
              radiiM: [0.4, 0.4, 0.4, 0.4],
              dampingNPerMps: 100,
            },
          },
        )
        .unwrap();
      advance(world, 360);
      expect(allDynamicBodiesSleeping(physics)).toBe(true);
    } finally {
      releaseBuoyancy();
      releaseComponents();
      await context.fiber.dispose();
    }
  });

  it.each([
    {
      scale: [-1, 1, 1],
      rotation: [0, 0, 0, 1],
      anchor: [1, 0, 0],
      expected: [11, 20, 30],
    },
    {
      scale: [-2, 3, 4],
      rotation: [0, Math.SQRT1_2, 0, Math.SQRT1_2],
      anchor: [1, 2, 3],
      expected: [22, 26, 28],
    },
  ])('preserves reflected and affine relative anchors for $scale', async ({
    scale,
    rotation,
    anchor,
    expected,
  }) => {
    const world = new World();
    const context = await createWorldContext(world, [scenePlugin(), physics3d]);
    const { water, snapshot } = await createSensorWaterSystem();
    const releaseComponents = registerWaterSceneComponents(world);
    let sensorEntity = -1;
    const releaseBuoyancy = installWaterBuoyancy(world, water, (entity) =>
      entity === sensorEntity ? snapshot : undefined,
    );
    try {
      sensorEntity = Number(spawnOverlapSensor(world));
      const root = world
        .spawn(
          { component: Transform, data: { pos: [10, 20, 30], scale } },
          { component: RigidBody, data: { mass: 10, gravityScale: 0 } },
          { component: Collider },
          { component: WaterPontoonSet, data: { anchorsM: anchor, radiiM: [0.5] } },
        )
        .unwrap();
      advance(world, 3);
      const physics = world.getResource<PhysicsWorld>(PhysicsWorldResource);
      if (!physics.setBodyMotion) throw new Error('Native body motion is required');
      physics
        .setBodyMotion(root, {
          position: [10, 20, 30],
          rotation: rotation as [number, number, number, number],
          linearVelocity: [0, 0, 0],
          angularVelocity: [0, 0, 0],
        })
        .unwrap();
      advance(world);
      const row = state(world).steps.find((row) => row.entity === root);
      if (!row) throw new Error('Missing completed buoyancy step');
      const trace = row.result.unwrap().pontoons[0];
      expected.forEach((value, axis) => {
        expect(trace?.centerLocationM[axis]).toBeCloseTo(value, 4);
      });
    } finally {
      releaseBuoyancy();
      releaseComponents();
      await context.fiber.dispose();
    }
  });

  it('resolves direct and nested local sockets against root pose and falls back to anchorsM when a socket despawns', async () => {
    const world = new World();
    const context = await createWorldContext(world, [scenePlugin(), physics3d]);
    const { water, snapshot } = await createSensorWaterSystem();
    const releaseComponents = registerWaterSceneComponents(world);
    let sensorEntity = -1;
    const releaseBuoyancy = installWaterBuoyancy(world, water, (entity) =>
      entity === sensorEntity ? snapshot : undefined,
    );
    try {
      sensorEntity = Number(spawnOverlapSensor(world));
      const root = world
        .spawn(
          { component: Transform, data: { pos: [10, 20, 30], scale: [2, 3, 4] } },
          { component: RigidBody, data: { mass: 10, gravityScale: 0 } },
          { component: Collider },
        )
        .unwrap();
      const direct = world
        .spawn(
          { component: Transform, data: { pos: [-2, 1, 0] } },
          { component: ChildOf, data: { parent: root } },
        )
        .unwrap();
      const parent = world
        .spawn(
          {
            component: Transform,
            data: { pos: [1, 2, 3], quat: [0, Math.SQRT1_2, 0, Math.SQRT1_2], scale: [2, 1, 1] },
          },
          { component: ChildOf, data: { parent: root } },
        )
        .unwrap();
      const nested = world
        .spawn(
          { component: Transform, data: { pos: [0, 1, 3] } },
          { component: ChildOf, data: { parent } },
        )
        .unwrap();
      world
        .addComponent(root, {
          component: WaterPontoonSet,
          data: {
            anchorMode: 1,
            socketEntities: [direct, nested],
            anchorsM: [0.25, -0.5, 1, -0.75, 0.5, -1],
            radiiM: [0.5, 0.5],
          },
        })
        .unwrap();
      advance(world, 3);
      const physics = world.getResource<PhysicsWorld>(PhysicsWorldResource);
      if (!physics.setBodyMotion) throw new Error('Native body motion is required');
      physics
        .setBodyMotion(root, {
          position: [10, 20, 30],
          rotation: [0, Math.SQRT1_2, 0, Math.SQRT1_2],
          linearVelocity: [0, 0, 0],
          angularVelocity: [0, 0, 0],
        })
        .unwrap();
      advance(world);
      const row = state(world).steps.find((row) => row.entity === root);
      if (!row) throw new Error('Missing completed buoyancy step');
      const step = row.result.unwrap();
      const [a, b] = step.pontoons;
      expect(a?.useCenterSocket).toBe(true);
      expect(b?.useCenterSocket).toBe(true);
      [10, 23, 34].forEach((value, axis) => {
        expect(a?.centerLocationM[axis]).toBeCloseTo(value, 4);
      });
      [22, 29, 22].forEach((value, axis) => {
        expect(b?.centerLocationM[axis]).toBeCloseTo(value, 4);
      });
      world.despawn(nested).unwrap();
      advance(world);
      const fallbackStep = state(world)
        .steps.find((r) => r.entity === root)
        ?.result.unwrap();
      expect(fallbackStep?.pontoons[1]?.useCenterSocket).toBe(false);
    } finally {
      releaseBuoyancy();
      releaseComponents();
      await context.fiber.dispose();
    }
  });

  it('computes balanced coefficients across hierarchy sockets and places force centers at socket world locations', async () => {
    const world = new World();
    const context = await createWorldContext(world, [scenePlugin(), physics3d]);
    const { water, snapshot } = await createSensorWaterSystem();
    const releaseComponents = registerWaterSceneComponents(world);
    let sensorEntity = -1;
    const releaseBuoyancy = installWaterBuoyancy(world, water, (entity) =>
      entity === sensorEntity ? snapshot : undefined,
    );
    try {
      sensorEntity = Number(spawnOverlapSensor(world, [0, 0, 0]));
      const root = world
        .spawn(
          { component: Transform },
          { component: RigidBody, data: { mass: 10, gravityScale: 0 } },
          { component: Collider },
        )
        .unwrap();
      const parent = world
        .spawn(
          {
            component: Transform,
            data: { pos: [0, 0, 0], quat: [0, Math.SQRT1_2, 0, Math.SQRT1_2] },
          },
          { component: ChildOf, data: { parent: root } },
        )
        .unwrap();
      const sockets = [-1, 1].map((z) =>
        world
          .spawn(
            { component: Transform, data: { pos: [0, 0, z] } },
            { component: ChildOf, data: { parent } },
          )
          .unwrap(),
      );
      world
        .addComponent(root, {
          component: WaterPontoonSet,
          data: {
            anchorMode: 1,
            socketEntities: sockets,
            anchorsM: [0, 0, 0, 0, 0, 0],
            radiiM: [0.5, 0.5],
          },
        })
        .unwrap();
      advance(world, 3);
      const row = state(world).steps.find((row) => row.entity === root);
      if (!row) throw new Error('Missing completed buoyancy step');
      const step = row.result.unwrap();
      expect(step.pontoons[0]?.coefficient).toBeCloseTo(0.5, 6);
      expect(step.pontoons[1]?.coefficient).toBeCloseTo(0.5, 6);
      expect(step.pontoons[0]?.centerLocationM[0]).toBeCloseTo(-1, 5);
      expect(step.pontoons[1]?.centerLocationM[0]).toBeCloseTo(1, 5);
    } finally {
      releaseBuoyancy();
      releaseComponents();
      await context.fiber.dispose();
    }
  });

  it('retains first-seen configuration masks across catch-up ticks and rebuilds on configurationVersion bump', async () => {
    const world = new World();
    const context = await createWorldContext(world, [scenePlugin(), physics3d]);
    const { water, snapshot } = await createSensorWaterSystem();
    const releaseComponents = registerWaterSceneComponents(world);
    let sensorEntity = -1;
    const releaseBuoyancy = installWaterBuoyancy(world, water, (entity) =>
      entity === sensorEntity ? snapshot : undefined,
    );
    try {
      sensorEntity = Number(spawnOverlapSensor(world, [0, 0, 0]));
      const root = world
        .spawn(
          { component: Transform },
          { component: RigidBody, data: { mass: 10, gravityScale: 0 } },
          { component: Collider },
        )
        .unwrap();
      const sockets = [-1, 1].map((z) =>
        world
          .spawn(
            { component: Transform, data: { pos: [0, 0, z] } },
            { component: ChildOf, data: { parent: root } },
          )
          .unwrap(),
      );
      const config = {
        anchorMode: 1,
        socketEntities: sockets,
        anchorsM: [0, 0, 0, 0, 0, 0],
        radiiM: [0.5, 0.5],
      };
      advance(world, 2);
      world.addComponent(root, { component: WaterPontoonSet, data: config }).unwrap();
      const masks: number[] = [];
      world
        .addSystem(
          FixedUpdate,
          defineSystem({
            name: 'observeWaterCoefficientCache',
            after: [WaterBuoyancy],
            before: [PhysicsSimulation],
            queries: [],
            fn: () => {
              const result = state(world).steps.find((row) => row.entity === root)?.result;
              if (result?.ok) masks.push(result.value.coefficients.configurationMask);
            },
          }),
        )
        .unwrap();
      world.update(3.1 / 60).unwrap();
      expect(masks).toEqual([3, 3, 3]);
      world.set(sockets[0] as never, Transform, { pos: [0, 0, -3] }).unwrap();
      world.set(root, WaterPontoonSet, { maxBuoyantForceN: 200 }).unwrap();
      advance(world);
      const read = () => {
        const result = state(world).steps.find((row) => row.entity === root)?.result;
        if (!result?.ok) throw new Error('Missing admitted coefficient state');
        return result.value;
      };
      expect(read().pontoons.map((p) => p.coefficient)).toEqual([0.75, 0.25]);
      world.set(root, WaterPontoonSet, { enabledPontoons: [1, 0] }).unwrap();
      advance(world);
      expect(read().coefficients.configurationMask).toBe(1);
      world.set(root, WaterPontoonSet, { enabledPontoons: [1, 1] }).unwrap();
      advance(world);
      expect(read().coefficients.configurationMask).toBe(3);
      expect(read().pontoons.map((p) => p.coefficient)).toEqual([0.75, 0.25]);
      world.set(root, WaterPontoonSet, { configurationVersion: 2 }).unwrap();
      advance(world);
      expect(read().coefficients.configurationMask).toBe(3);
      expect(read().pontoons.map((p) => p.coefficient)).toEqual([0.75, 0.25]);
    } finally {
      releaseBuoyancy();
      releaseComponents();
      await context.fiber.dispose();
    }
  });

  it('never reverses Rapier 3D velocity sign and monotonically decays kinetic energy under large dt=0.1', async () => {
    const world = new World({
      time: {
        fixedDeltaSeconds: 0.1,
        maxStepsPerUpdate: 2,
        maxDeltaSeconds: 0.5,
      },
    });
    const context = await createWorldContext(world, [scenePlugin(), physics3d]);
    const water = new WaterSystem();
    const corners: [number, number][] = [
      [-100, -100],
      [100, -100],
      [100, 100],
      [-100, 100],
    ];
    const outputs = (
      await buildWaterPackOutputs(
        {
          lake: {
            kind: 'water-body',
            type: 'lake',
            baseHeightM: 0,
            overlapPriority: 0,
            shapeDilationM: 0,
            surfaceMaterialGuid: '019a0000-0000-7000-8000-000000000671',
            flags: { affectsWaterInfo: false, affectsWaterMesh: false, affectsLandscape: false },
            collision: { type: 'polygon', enabled: true, channelDepthM: 20 },
            queryFootprint: corners,
            spline: {
              closed: true,
              points: corners.map(([x, z], inputKey) => ({
                inputKey,
                positionM: [x, 0, z],
                arriveTangentM: [0, 0, 0],
                leaveTangentM: [0, 0, 0],
                up: [0, 1, 0],
                widthM: 10,
                depthM: 20,
                velocityMPerSec: 0,
                audioIntensity: 0,
              })),
            },
          },
        },
        { packageId: definePackageId('019a0000-0000-7000-8000-000000000699') },
      )
    ).unwrap();
    if (outputs.lake?.kind !== 'water-body') throw new Error('Missing cooked lake body');
    water.upsertBody({ guid: 'water/large-dt', sourceVersion: '1', asset: outputs.lake });
    const waterEntity = world
      .spawn({ component: Transform }, { component: RigidBody, data: { type: 0 } })
      .unwrap();
    world.update(0.1).unwrap();
    const releaseComponents = registerWaterSceneComponents(world);
    const releaseBuoyancy = installWaterBuoyancy(world, water, (entity) =>
      entity === waterEntity ? water.snapshot('water/large-dt') : undefined,
    );
    try {
      const physics = world.getResource<PhysicsWorld>(PhysicsWorldResource);
      const snapshot = water.snapshot('water/large-dt');
      if (
        !snapshot ||
        !physics.prepareDerivedShapeCandidate ||
        !physics.admitDerivedShapeCandidate
      ) {
        throw new Error('Missing derived physics admission capability');
      }
      const candidateInput = buildWaterPhysicsCandidateInput({
        entity: waterEntity,
        sourceKey: 'water/large-dt',
        revision: snapshot.sceneGeneration,
        body: outputs.lake,
        bodyWorldMatrixM: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
        exclusionVolumes: [],
      }).unwrap();
      physics
        .admitDerivedShapeCandidate(
          physics.prepareDerivedShapeCandidate({ ...candidateInput, bodyType: 'static' }).unwrap(),
        )
        .unwrap();

      // Zero gravity so pure drag deceleration and rotational drag are isolated cleanly in Rapier 3D f32 WASM.
      const crate = world
        .spawn(
          { component: Transform, data: { pos: [0, 0, 0] } },
          {
            component: RigidBody,
            data: { mass: 5, gravityScale: 0, linearDamping: 0, angularDamping: 0 },
          },
          { component: Collider, data: { halfExtents: [0.5, 0.5, 0.5] } },
          {
            component: WaterPontoonSet,
            data: {
              anchorsM: [0, 0, 0],
              radiiM: [0.5],
              buoyancyCoefficientNPerM3: 0,
              dampingNPerMps: 0,
              dampingNPerMpsSquared: 0,
              applyRiverForces: false,
              applyDrag: true,
              linearDragCoefficient: 80,
              quadraticDragCoefficient: 2,
              maxDragSpeedMps: 50,
              angularDragPerSecond: 6,
            },
          },
        )
        .unwrap();
      world.update(0.1).unwrap();
      if (!physics.setBodyMotion || !physics.getBodyMotion) {
        throw new Error('Missing body motion APIs');
      }
      physics
        .setBodyMotion(crate, {
          position: [0, 0, 0],
          rotation: [0, 0, 0, 1],
          linearVelocity: [14, 0, -9],
          angularVelocity: [6, -5, 4],
        })
        .unwrap();

      let prevMotion = physics.getBodyMotion(crate).unwrap();
      let prevKineticProxy =
        prevMotion.linearVelocity[0] ** 2 +
        prevMotion.linearVelocity[2] ** 2 +
        prevMotion.angularVelocity[0] ** 2 +
        prevMotion.angularVelocity[1] ** 2 +
        prevMotion.angularVelocity[2] ** 2;

      for (let tick = 0; tick < 24; tick++) {
        world.update(0.1).unwrap();
        const current = physics.getBodyMotion(crate).unwrap();
        expect(current.linearVelocity[0]).toBeGreaterThanOrEqual(0);
        expect(current.linearVelocity[2]).toBeLessThanOrEqual(0);
        expect(current.angularVelocity[0]).toBeGreaterThanOrEqual(0);
        expect(current.angularVelocity[1]).toBeLessThanOrEqual(0);
        expect(current.angularVelocity[2]).toBeGreaterThanOrEqual(0);

        const nextKineticProxy =
          current.linearVelocity[0] ** 2 +
          current.linearVelocity[2] ** 2 +
          current.angularVelocity[0] ** 2 +
          current.angularVelocity[1] ** 2 +
          current.angularVelocity[2] ** 2;
        expect(nextKineticProxy).toBeLessThanOrEqual(prevKineticProxy + 1e-12);
        prevKineticProxy = nextKineticProxy;
        prevMotion = current;
      }
      expect(prevKineticProxy).toBeLessThan(1e-3);
    } finally {
      releaseBuoyancy();
      releaseComponents();
      await context.fiber.dispose();
    }
  });

  it('settles to hydrostatic equilibrium draft on calm lake, sleeps at zero force cost, and wakes on waves or water-level shift', async () => {
    const world = new World();
    const context = await createWorldContext(world, [scenePlugin(), physics3d]);
    const waveSetGuid = '019a0000-0000-7000-8000-000000000773';
    let wavesActive = false;
    const waveAsset = {
      kind: 'water-wave-set' as const,
      sourceMode: 'predefined' as const,
      inputDigest: 'calm-to-wave-test',
      maxWaveHeightM: 0.5,
      timeSource: 'scene-clock' as const,
      waves: [
        {
          directionXZ: [1, 0] as const,
          wavelengthM: 12,
          amplitudeM: 0.35,
          steepness: 0.2,
        },
      ],
    };
    const water = new WaterSystem({
      dependencyResolver: (guid, kind, field) =>
        wavesActive && guid === waveSetGuid
          ? {
              guid,
              kind,
              ...(field !== undefined ? { field } : {}),
              status: 'valid',
              payload: waveAsset,
            }
          : {
              guid,
              kind,
              ...(field !== undefined ? { field } : {}),
              status: 'pending',
            },
    });
    const corners: [number, number][] = [
      [-40, -40],
      [40, -40],
      [40, 40],
      [-40, 40],
    ];
    const makeLakeSource = (withWaves: boolean) => ({
      kind: 'water-body' as const,
      type: 'lake' as const,
      baseHeightM: 0,
      ...(withWaves ? { waveSetGuid } : {}),
      overlapPriority: 0,
      shapeDilationM: 0,
      surfaceMaterialGuid: '019a0000-0000-7000-8000-000000000772',
      flags: { affectsWaterInfo: false, affectsWaterMesh: false, affectsLandscape: false },
      collision: { type: 'polygon' as const, enabled: true, channelDepthM: 12 },
      queryFootprint: corners,
      spline: {
        closed: true,
        points: corners.map(([x, z], inputKey) => ({
          inputKey,
          positionM: [x, 0, z] as const,
          arriveTangentM: [0, 0, 0] as const,
          leaveTangentM: [0, 0, 0] as const,
          up: [0, 1, 0] as const,
          rollAngle: 0,
          angleUnit: 'degrees' as const,
          widthM: 10,
          depthM: 12,
          velocityMPerSec: 0,
          audioIntensity: 0,
        })),
      },
    });
    const packageId = definePackageId('019a0000-0000-7000-8000-000000000799');
    const calmOutputs = (
      await buildWaterPackOutputs(
        { lake: makeLakeSource(false) },
        { packageId, readByGuid: async () => ok(waveAsset) },
      )
    ).unwrap();
    const wavedOutputs = (
      await buildWaterPackOutputs(
        { lake: makeLakeSource(true) },
        { packageId, readByGuid: async () => ok(waveAsset) },
      )
    ).unwrap();
    if (calmOutputs.lake?.kind !== 'water-body' || wavedOutputs.lake?.kind !== 'water-body') {
      throw new Error('Missing cooked lake fixtures');
    }

    water.upsertBody({ guid: 'water/equilibrium', sourceVersion: '1', asset: calmOutputs.lake });
    const waterEntity = world
      .spawn({ component: Transform }, { component: RigidBody, data: { type: 0 } })
      .unwrap();
    advance(world, 1);
    const releaseComponents = registerWaterSceneComponents(world);
    const releaseBuoyancy = installWaterBuoyancy(world, water, (entity) =>
      entity === waterEntity ? water.snapshot('water/equilibrium') : undefined,
    );
    try {
      const physics = world.getResource<PhysicsWorld>(PhysicsWorldResource);
      const admitWaterCollider = () => {
        const snap = water.snapshot('water/equilibrium');
        if (!snap || !physics.prepareDerivedShapeCandidate || !physics.admitDerivedShapeCandidate) {
          throw new Error('Missing derived physics admission capability');
        }
        const candidate = buildWaterPhysicsCandidateInput({
          entity: waterEntity,
          sourceKey: 'water/equilibrium',
          revision: snap.sceneGeneration,
          body: snap.asset,
          bodyWorldMatrixM: snap.worldMatrixM,
          exclusionVolumes: [],
        }).unwrap();
        physics
          .admitDerivedShapeCandidate(
            physics.prepareDerivedShapeCandidate({ ...candidate, bodyType: 'static' }).unwrap(),
          )
          .unwrap();
      };
      admitWaterCollider();

      // Pure water damping & drag (zero artificial RigidBody linearDamping/angularDamping!).
      const massKg = 10;
      const radiusM = 0.4;
      const buoyancyCoeff = 1000;
      const crate = world
        .spawn(
          { component: Transform, data: { pos: [0, 0.35, 0] } },
          { component: RigidBody, data: { mass: massKg, linearDamping: 0, angularDamping: 0 } },
          { component: Collider, data: { halfExtents: [0.5, 0.5, 0.5] } },
          {
            component: WaterPontoonSet,
            data: {
              anchorsM: [-0.6, 0, -0.6, 0.6, 0, -0.6, -0.6, 0, 0.6, 0.6, 0, 0.6],
              radiiM: [radiusM, radiusM, radiusM, radiusM],
              buoyancyCoefficientNPerM3: buoyancyCoeff,
              dampingNPerMps: 180,
              dampingNPerMpsSquared: 40,
              applyRiverForces: false,
              applyDrag: true,
              linearDragCoefficient: 40,
              angularDragPerSecond: 6,
            },
          },
        )
        .unwrap();

      advance(world, 420);
      const settledMotion = physics.getBodyMotion?.(crate).unwrap();
      expect(settledMotion?.sleeping).toBe(true);
      // Verify Archimedes hydrostatic equilibrium: displaced spherical-cap buoyant force balances committed massKg * g.
      const committedMassKg = physics.getCommittedBodyDynamics?.(crate).unwrap().massKg ?? massKg;
      const settledY = settledMotion?.position[1] ?? 999;
      const immersionM = 0 - (settledY - radiusM);
      const totalHydrostaticForceN = sphericalCapVolumeM3(radiusM, immersionM) * buoyancyCoeff;
      expect(Math.abs(totalHydrostaticForceN - committedMassKg * 9.81)).toBeLessThan(3.5);

      // While sleeping on calm water, zero buoyant force calls are queued and body stays asleep without jitter.
      for (let i = 0; i < 30; i++) {
        advance(world, 1);
        expect(physics.getBodyMotion?.(crate).unwrap().sleeping).toBe(true);
        expect(state(world).forceEvents).toEqual([]);
      }

      // Trigger 1: Raising water level by +0.30 m immediately wakes the sleeping body.
      water.upsertBody({
        guid: 'water/equilibrium',
        sourceVersion: '1',
        asset: calmOutputs.lake,
        worldMatrixM: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0.3, 0, 1],
      });
      admitWaterCollider();
      advance(world, 2);
      expect(physics.getBodyMotion?.(crate).unwrap().sleeping).toBe(false);

      // Let crate re-settle and re-enter sleep at the new +0.30 m water level.
      advance(world, 420);
      const resettledMotion = physics.getBodyMotion?.(crate).unwrap();
      expect(resettledMotion?.sleeping).toBe(true);
      expect(resettledMotion?.position[1]).toBeCloseTo(settledY + 0.3, 2);

      // Trigger 2: Enabling Gerstner waves on the lake immediately wakes the sleeping body.
      wavesActive = true;
      water.upsertBody({
        guid: 'water/equilibrium',
        sourceVersion: '2',
        asset: wavedOutputs.lake,
        worldMatrixM: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0.3, 0, 1],
      });
      admitWaterCollider();
      advance(world, 3);
      expect(physics.getBodyMotion?.(crate).unwrap().sleeping).toBe(false);
    } finally {
      releaseBuoyancy();
      releaseComponents();
      await context.fiber.dispose();
    }
  });

  it('wakes a sleeping floating body immediately when an exclusion volume carves out the water beneath it', async () => {
    const world = new World();
    const assets = testAssets(world);
    const provideAssets: Plugin = {
      name: 'test-drydock-assets',
      provide: 'assets',
      apply(ctx) {
        ctx.provide('assets', assets);
      },
    };
    const context = await createWorldContext(world, [
      provideAssets,
      scenePlugin(),
      physics3d,
      waterScenePlugin(),
    ]);
    try {
      const packageId = definePackageId('019a0000-0000-7000-8000-000000000981');
      const zoneGuid = '019a0000-0000-7000-8000-000000000982';
      const surfaceMatGuid = '019a0000-0000-7000-8000-000000000983';
      const bodyAssetGuid = '019a0000-0000-7000-8000-000000000984';

      const zoneAsset: WaterZoneAsset = {
        kind: 'water-zone',
        extentM: { spanXM: 128, spanZM: 128 },
        tileSizeM: 16,
        tessellationFactor: 2,
        lodScale: 1,
        waterInfo: {
          resolution: { widthPx: 128, heightPx: 128 },
          format: 'rgba16f',
          blurRadius: 0,
          localTessellation: false,
        },
      };
      const zoneHandle = assets.create(zoneAsset).unwrap();
      bindReceivedAsset(assets, zoneHandle, zoneGuid, 'water-zone');

      const matHandle = assets
        .create(Materials.standard({ baseColor: [0.1, 0.4, 0.7, 1] }))
        .unwrap();
      bindReceivedAsset(assets, matHandle, surfaceMatGuid, 'material');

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
              baseHeightM: 0,
              overlapPriority: 0,
              surfaceMaterialGuid: surfaceMatGuid,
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
      const { visibleMeshGuid: _omitted, ...lakeWithoutMesh } = packed.lake as WaterBodyAsset;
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
      // Solid drydock floor at y = -4 (top surface at y = -3.5) beneath the lake surface.
      world
        .spawn(
          { component: Transform, data: { pos: [0, -4, 0] } },
          { component: Collider, data: { halfExtents: [40, 0.5, 40] } },
        )
        .unwrap();

      const spawnFloatingCrate = (pos: [number, number, number]) =>
        world
          .spawn(
            { component: Transform, data: { pos } },
            { component: RigidBody, data: { mass: 10, linearDamping: 0, angularDamping: 0 } },
            { component: Collider, data: { halfExtents: [0.5, 0.5, 0.5] } },
            {
              component: WaterPontoonSet,
              data: {
                anchorsM: [-0.6, 0, -0.6, 0.6, 0, -0.6, -0.6, 0, 0.6, 0.6, 0, 0.6],
                radiiM: [0.4, 0.4, 0.4, 0.4],
                buoyancyCoefficientNPerM3: 1000,
                dampingNPerMps: 180,
                dampingNPerMpsSquared: 40,
                applyRiverForces: false,
                applyDrag: true,
                linearDragCoefficient: 40,
                angularDragPerSecond: 6,
              },
            },
          )
          .unwrap();

      const drydockCrate = spawnFloatingCrate([0, 0.35, 0]);
      const openWaterCrate = spawnFloatingCrate([-24, 0.35, -24]);

      advance(world, 420);
      const physics = world.getResource<PhysicsWorld>(PhysicsWorldResource);
      const settledDrydock = physics.getBodyMotion?.(drydockCrate).unwrap();
      const settledOpenWater = physics.getBodyMotion?.(openWaterCrate).unwrap();
      expect(settledDrydock?.sleeping).toBe(true);
      expect(settledOpenWater?.sleeping).toBe(true);
      const floatingY = settledDrydock?.position[1] ?? -999;
      expect(floatingY).toBeGreaterThan(-0.5);

      // Spawn an active WaterExclusionVolume carving out the drydock water around (0, 0, 0).
      world
        .spawn(
          { component: Transform, data: { pos: [0, 0, 0] } },
          {
            component: WaterExclusionVolume,
            data: {
              mode: WaterExclusionMode.addListedBodiesToExclusion,
              waterBodies: [bodyEntity],
              centerM: new Float32Array([0, 0, 0]),
              halfExtentsM: new Float32Array([6, 6, 6]),
            },
          },
        )
        .unwrap();

      // Frame 1 Update reconciles exclusion volume; Frame 2 commits carved sensor collider; Frame 3 wakes drydockCrate!
      advance(world, 3);
      const wokenMotion = physics.getBodyMotion?.(drydockCrate).unwrap();
      expect(wokenMotion?.sleeping).toBe(false);
      expect(wokenMotion?.linearVelocity[1]).toBeLessThan(0);
      // Distant floating crate outside the exclusion volume stays supported near its equilibrium draft (and re-sleeps once settled).
      expect(
        Math.abs(
          (physics.getBodyMotion?.(openWaterCrate).unwrap().position[1] ?? 0) -
            (settledOpenWater?.position[1] ?? 0),
        ),
      ).toBeLessThan(0.05);

      // Gravity pulls the drained crate down onto the drydock floor instead of levitating at y ~ 0.
      advance(world, 240);
      const droppedMotion = physics.getBodyMotion?.(drydockCrate).unwrap();
      expect(droppedMotion?.position[1]).toBeLessThan(-2.5);
      expect(physics.getBodyMotion?.(openWaterCrate).unwrap().sleeping).toBe(true);
      expect(physics.getBodyMotion?.(openWaterCrate).unwrap().position[1]).toBeCloseTo(
        settledOpenWater?.position[1] ?? 0,
        2,
      );
    } finally {
      await context.fiber.dispose();
      assets.dispose();
    }
  });

  it('keeps relative pontoon world centers free of LocalCOM offset and forwards WaterPontoonSet downstream rotation fields', async () => {
    const world = new World();
    const context = await createWorldContext(world, [scenePlugin(), physics3d]);
    const water = new WaterSystem();
    const packageId = definePackageId('019a0000-0000-7000-8000-000000000991');
    const packed = (
      await buildWaterPackOutputs(
        {
          river: {
            kind: 'water-body',
            type: 'river',
            baseHeightM: 0,
            overlapPriority: 0,
            shapeDilationM: 0,
            surfaceMaterialGuid: '019a0000-0000-7000-8000-000000000992',
            flags: { affectsWaterInfo: false, affectsWaterMesh: false, affectsLandscape: false },
            collision: { type: 'river-prism', enabled: true },
            queryFootprint: [
              [-20, -20],
              [20, -20],
              [20, 20],
              [-20, 20],
            ],
            spline: {
              closed: false,
              points: [
                {
                  inputKey: 0,
                  positionM: [-20, 0, 0],
                  arriveTangentM: [20, 0, 0],
                  leaveTangentM: [20, 0, 0],
                  up: [0, 1, 0],
                  widthM: 20,
                  depthM: 8,
                  velocityMPerSec: 4,
                  audioIntensity: 0,
                },
                {
                  inputKey: 1,
                  positionM: [20, 0, 0],
                  arriveTangentM: [20, 0, 0],
                  leaveTangentM: [20, 0, 0],
                  up: [0, 1, 0],
                  widthM: 20,
                  depthM: 8,
                  velocityMPerSec: 4,
                  audioIntensity: 0,
                },
              ],
            },
          },
        },
        { packageId },
      )
    ).unwrap();
    if (packed.river?.kind !== 'water-body') throw new Error('Missing cooked river fixture');
    water.upsertBody({ guid: 'water/u13-river', sourceVersion: '1', asset: packed.river });
    const waterEntity = world
      .spawn({ component: Transform }, { component: RigidBody, data: { type: 0 } })
      .unwrap();
    advance(world, 1);
    const releaseComponents = registerWaterSceneComponents(world);
    const releaseBuoyancy = installWaterBuoyancy(world, water, (entity) =>
      entity === waterEntity ? water.snapshot('water/u13-river') : undefined,
    );
    try {
      const physics = world.getResource<PhysicsWorld>(PhysicsWorldResource);
      const snap = water.snapshot('water/u13-river');
      if (!snap || !physics.prepareDerivedShapeCandidate || !physics.admitDerivedShapeCandidate) {
        throw new Error('Missing derived physics admission capability');
      }
      physics
        .admitDerivedShapeCandidate(
          physics
            .prepareDerivedShapeCandidate({
              ...buildWaterPhysicsCandidateInput({
                entity: waterEntity,
                sourceKey: 'water/u13-river',
                revision: snap.sceneGeneration,
                body: snap.asset,
                bodyWorldMatrixM: snap.worldMatrixM,
                exclusionVolumes: [],
              }).unwrap(),
              bodyType: 'static',
            })
            .unwrap(),
        )
        .unwrap();

      const root = world
        .spawn(
          { component: Transform, data: { pos: [0, 0, 0] } },
          { component: RigidBody, data: { gravityScale: 0 } },
        )
        .unwrap();
      advance(world, 1);
      physics
        .admitDerivedShapeCandidate(
          physics
            .prepareDerivedShapeCandidate({
              entity: root,
              revision: 1,
              sourceKey: 'u13-com-body',
              bodyType: 'dynamic',
              worldIdentity: world,
              shapes: [
                {
                  id: 'box',
                  revision: 1,
                  kind: 'cuboid',
                  halfExtents: [0.5, 0.5, 0.5],
                  density: 0,
                },
              ],
              massProperties: {
                mode: 'explicit',
                mass: 10,
                centerOfMass: [0.5, 0, 0],
                principalInertia: [2, 3, 4],
              },
            })
            .unwrap(),
        )
        .unwrap();
      world
        .addComponent(root, {
          component: WaterPontoonSet,
          data: {
            anchorsM: [-2, 0, 0, 4, 0, 0],
            radiiM: [0.5, 0.5],
            centerPontoonsOnCOM: true,
            applyRiverForces: true,
            applyDownstreamAngularRotation: true,
            downstreamAxisOfRotation: new Float32Array([0, 0, 1]),
            downstreamRotationStrength: 0.1,
            downstreamRotationStiffness: 25,
            downstreamRotationAngularDamping: 4,
            downstreamMaxAcceleration: 12,
          },
        })
        .unwrap();

      // Advance 3 ticks so hierarchy collider + sensor overlap commit, then inspect before PhysicsSimulation rotates.
      advance(world, 3);
      const row = state(world).steps.find((item) => item.entity === root);
      if (!row) throw new Error('Missing buoyancy step');
      const step = row.result.unwrap();
      const rootDyn = physics.getCommittedBodyDynamics?.(root).unwrap();
      expect(rootDyn?.localCenterOfMassM[0]).toBeCloseTo(0.5, 4);
      // BuoyancyComponent.cpp:454: world centerLocationM is strictly TransformPosition(RelativeLocation), never +LocalCOM.
      expect(
        (step.pontoons[0]?.centerLocationM[0] ?? 0) - (rootDyn?.positionM[0] ?? 0),
      ).toBeCloseTo(-2, 2);
      expect(
        (step.pontoons[1]?.centerLocationM[0] ?? 0) - (rootDyn?.positionM[0] ?? 0),
      ).toBeCloseTo(4, 2);
      // BuoyancyComponent.cpp:406-418: bCenterPontoonsOnCOM shifts coefficient solve only.
      expect(step.pontoons.map((p) => p.coefficient)).toEqual([0.5, 0.5]);
      // WaterPontoonSet downstream rotation fields are forwarded and produce alignment torque.
      expect(Math.hypot(...step.downstreamTorqueNm)).toBeGreaterThan(0);
    } finally {
      releaseBuoyancy();
      releaseComponents();
      await context.fiber.dispose();
    }
  });

  it('honors WaterPontoonSet.anchorMode=relative even when socketEntities are populated', async () => {
    const world = new World();
    const context = await createWorldContext(world, [scenePlugin(), physics3d]);
    const water = new WaterSystem();
    const cooked = (
      await buildWaterPackOutputs(
        {
          river: {
            kind: 'water-body',
            type: 'river',
            baseHeightM: 0,
            overlapPriority: 0,
            shapeDilationM: 0,
            surfaceMaterialGuid: '019a0000-0000-7000-8000-000000000998',
            flags: { affectsWaterInfo: false, affectsWaterMesh: false, affectsLandscape: false },
            collision: { type: 'river-prism', enabled: true },
            queryFootprint: [
              [-20, -20],
              [20, -20],
              [20, 20],
              [-20, 20],
            ],
            spline: {
              closed: false,
              points: [
                {
                  inputKey: 0,
                  positionM: [-20, 0, 0],
                  arriveTangentM: [20, 0, 0],
                  leaveTangentM: [20, 0, 0],
                  up: [0, 1, 0],
                  widthM: 20,
                  depthM: 8,
                  velocityMPerSec: 0,
                  audioIntensity: 0,
                },
                {
                  inputKey: 1,
                  positionM: [20, 0, 0],
                  arriveTangentM: [20, 0, 0],
                  leaveTangentM: [20, 0, 0],
                  up: [0, 1, 0],
                  widthM: 20,
                  depthM: 8,
                  velocityMPerSec: 0,
                  audioIntensity: 0,
                },
              ],
            },
          },
        },
        { packageId: definePackageId('019a0000-0000-7000-8000-000000000997') },
      )
    ).unwrap();
    if (cooked.river?.kind !== 'water-body') throw new Error('Missing cooked river fixture');
    water.upsertBody({
      guid: '019a0000-0000-7000-8000-000000000999',
      sourceVersion: '1',
      asset: cooked.river,
    });
    const waterEntity = world
      .spawn({ component: Transform }, { component: RigidBody, data: { type: 0 } })
      .unwrap();
    advance(world, 1);
    const releaseComponents = registerWaterSceneComponents(world);
    const releaseBuoyancy = installWaterBuoyancy(world, water, (entity) =>
      entity === waterEntity ? water.snapshot('019a0000-0000-7000-8000-000000000999') : undefined,
    );

    try {
      const physics = world.getResource<PhysicsWorld>(PhysicsWorldResource);
      const snap = water.snapshot('019a0000-0000-7000-8000-000000000999');
      if (!snap || !physics.prepareDerivedShapeCandidate || !physics.admitDerivedShapeCandidate) {
        throw new Error('Missing derived physics admission capability');
      }
      physics
        .admitDerivedShapeCandidate(
          physics
            .prepareDerivedShapeCandidate({
              ...buildWaterPhysicsCandidateInput({
                entity: waterEntity,
                sourceKey: '019a0000-0000-7000-8000-000000000999',
                revision: snap.sceneGeneration,
                body: snap.asset,
                bodyWorldMatrixM: snap.worldMatrixM,
                exclusionVolumes: [],
              }).unwrap(),
              bodyType: 'static',
            })
            .unwrap(),
        )
        .unwrap();

      const socket = world.spawn({ component: Transform, data: { pos: [10, 0, 10] } }).unwrap();
      const root = world
        .spawn(
          { component: Transform, data: { pos: [0, 0, 0] } },
          { component: RigidBody, data: { gravityScale: 0 } },
        )
        .unwrap();
      advance(world, 1);
      physics
        .admitDerivedShapeCandidate(
          physics
            .prepareDerivedShapeCandidate({
              entity: root,
              revision: 1,
              sourceKey: 'anchor-mode-relative-body',
              bodyType: 'dynamic',
              worldIdentity: world,
              shapes: [
                {
                  id: 'box',
                  revision: 1,
                  kind: 'cuboid',
                  halfExtents: [1, 1, 1],
                  density: 0,
                },
              ],
              massProperties: {
                mode: 'explicit',
                mass: 10,
                centerOfMass: [0, 0, 0],
                principalInertia: [2, 2, 2],
              },
            })
            .unwrap(),
        )
        .unwrap();
      world
        .addComponent(root, {
          component: WaterPontoonSet,
          data: {
            anchorMode: 0, // WaterPontoonAnchorMode.relative
            anchorsM: [2, 0, -3],
            socketEntities: [socket],
            radiiM: [0.5],
          },
        })
        .unwrap();

      advance(world, 3);
      const row = state(world).steps.find((item) => item.entity === root);
      if (!row) throw new Error('Missing buoyancy step');
      const step = row.result.unwrap();
      // Must evaluate at relative anchor (2, 0, -3), NOT socket entity position (10, 0, 10).
      expect(step.pontoons[0]?.useCenterSocket).toBe(false);
      expect(step.pontoons[0]?.centerLocationM[0]).toBeCloseTo(2, 1);
      expect(step.pontoons[0]?.centerLocationM[2]).toBeCloseTo(-3, 1);
    } finally {
      releaseBuoyancy();
      releaseComponents();
      await context.fiber.dispose();
    }
  });
});
