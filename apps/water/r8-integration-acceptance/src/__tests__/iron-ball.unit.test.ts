import {
  Collider,
  type PhysicsWorld,
  PhysicsWorldResource,
  RigidBody,
} from '@forgeax/engine/physics';
import { createWorldContext, World } from '@forgeax/engine/ecs';
import { definePackageId } from '@forgeax/engine/pack/source';
import physics3d from '@forgeax/engine/physics-rapier3d';
import {
  scenePlugin,
  Transform,
  WaterContactProbeSet,
  WaterPontoonSet,
  WaterShallowCollider,
} from '@forgeax/engine/scene';
import { buildWaterPackOutputs, WaterSystem } from '@forgeax/engine/water';
import { expect, it, vi } from 'vitest';
import { oceanFoamRecipe } from '../../assets/ocean-foam';
import {
  ironBallPhysics,
  ironBallSubmerged,
  readIronBallParticipation,
  releaseIronBallWaterCollider,
  sampleIronBallEntry,
} from '../iron-ball';

it('spawns an ordinary native iron ball without buoyancy or contact probes', () => {
  const world = new World();
  const ship = world.spawn({ component: WaterPontoonSet, data: {} }).unwrap();
  const entity = world
    .spawn({ component: Transform, data: { scale: [0.5, 0.5, 0.5] } }, ...ironBallPhysics(12, 0.6))
    .unwrap();
  expect(world.hasComponent(entity, RigidBody)).toBe(true);
  expect(world.hasComponent(entity, Collider)).toBe(true);
  expect(world.get(entity, Collider).unwrap().radius).toBeCloseTo(0.6);
  expect(world.hasComponent(entity, WaterShallowCollider)).toBe(true);
  expect(world.hasComponent(entity, WaterPontoonSet)).toBe(false);
  expect(world.hasComponent(entity, WaterContactProbeSet)).toBe(false);
  expect(world.hasComponent(ship, WaterPontoonSet)).toBe(true);
  expect(readIronBallParticipation(world, entity, false)).toEqual({
    buoyancyParticipant: false,
    contactProbeParticipant: false,
    shallowColliderParticipant: true,
    nativeEntryArmed: true,
  });
  world.addComponent(entity, { component: WaterPontoonSet, data: {} }).unwrap();
  expect(readIronBallParticipation(world, entity, true)).toEqual({
    buoyancyParticipant: true,
    contactProbeParticipant: false,
    shallowColliderParticipant: true,
    nativeEntryArmed: false,
  });
});

it('releases water collision participation without retiring an already enqueued wave impulse', () => {
  const world = new World();
  const entity = world.spawn(...ironBallPhysics(100, 0.6)).unwrap();
  const water = new WaterSystem(() => undefined);
  const instanceId = 'iron-ball-entry-fluid';
  water.fluid
    .reconcile([
      {
        instanceId,
        recipeGuid: '019a0000-0000-7000-8000-000000000400',
        recipeVersion: 'iron-ball-entry',
        bodyGuid: '019a0000-0000-7000-8000-000000000401',
        recipe: oceanFoamRecipe(),
        bodyGeneration: 1,
        resetRevision: 0,
        centerM: [0, 0, 0],
        enabled: true,
      },
    ])
    .unwrap();
  const sequence = water.fluid
    .enqueueImpulse(instanceId, {
      kind: 'splash',
      positionM: [1.5, 0, -0.75],
      radiusM: 0.72,
      heightDeltaM: -0.45,
      foamStrength: 0.9,
      lifetimeSeconds: 1.2,
      startOffsetSeconds: 0,
      strengthOverLifePower: 1.5,
    })
    .unwrap();
  expect(sequence).toBe(1);
  expect(water.fluid.inspect()[instanceId]?.queuedImpulses).toBe(1);

  releaseIronBallWaterCollider(world, entity).unwrap();

  expect(world.hasComponent(entity, WaterShallowCollider)).toBe(false);
  expect(world.hasComponent(entity, Collider)).toBe(true);
  expect(world.hasComponent(entity, RigidBody)).toBe(true);
  expect(water.fluid.inspect()[instanceId]?.queuedImpulses).toBe(1);
  expect(water.fluid.takePendingImpulses(instanceId)).toEqual([
    {
      kind: 'splash',
      positionM: [1.5, 0, -0.75],
      radiusM: 0.72,
      heightDeltaM: -0.45,
      foamStrength: 0.9,
      lifetimeSeconds: 1.2,
      startOffsetSeconds: 0,
      strengthOverLifePower: 1.5,
      sequence: 1,
    },
  ]);
  expect(water.fluid.inspect()[instanceId]?.queuedImpulses).toBe(0);
});

it('observes native entry without buoyancy and stops water queries after capture while physics continues', async () => {
  const world = new World();
  const context = await createWorldContext(world, [scenePlugin(), physics3d]);
  const water = new WaterSystem(() => undefined);
  const packed = (
    await buildWaterPackOutputs(
      {
        body: {
          kind: 'water-body',
          type: 'lake',
          baseHeightM: 0,
          maxWaveHeightM: 0,
          overlapPriority: 0,
          shapeDilationM: 0,
          surfaceMaterialGuid: '00000000-0000-7000-8000-000000000001',
          flags: { affectsWaterInfo: false, affectsWaterMesh: false, affectsLandscape: false },
          collision: { type: 'polygon', enabled: false, channelDepthM: 20 },
          spline: {
            closed: true,
            points: [
              [-20, -20],
              [20, -20],
              [20, 20],
              [-20, 20],
            ].map(([x, z], inputKey) => ({
              inputKey,
              positionM: [x ?? 0, 0, z ?? 0],
              arriveTangentM: [0, 0, 0],
              leaveTangentM: [0, 0, 0],
              up: [0, 1, 0],
              rollAngle: 0,
              angleUnit: 'degrees',
              widthM: 20,
              depthM: 20,
              velocityMPerSec: 0,
              audioIntensity: 0,
            })),
          },
          queryFootprint: [
            [-20, -20],
            [20, -20],
            [20, 20],
            [-20, 20],
          ],
        },
      },
      { packageId: definePackageId('019a0000-0000-7000-8000-000000000399') },
    )
  ).unwrap().body;
  if (packed?.kind !== 'water-body') throw new Error('Expected cooked Water body');
  water.mountBody('entry-water', '1', packed).unwrap();
  const body = water.snapshot('entry-water');
  if (!body) throw new Error('Expected mounted Water body');
  const ball = world
    .spawn({ component: Transform, data: { pos: [0, 2, 0] } }, ...ironBallPhysics(100, 0.6))
    .unwrap();
  const physics = world.getResource<PhysicsWorld>(PhysicsWorldResource);
  const query = vi.spyOn(water, 'queryBody');
  let entryRecorded = false,
    surfaceY = 0,
    entryStep = 0,
    hidden = false,
    queriesAtEntry = 0,
    entryCount = 0;
  try {
    for (let step = 0; step < 100; step++) {
      world.update(1 / 60).unwrap();
      const dynamics = physics.getCommittedBodyDynamics?.(ball);
      const clock = physics.getSolverClock?.();
      if (!dynamics?.ok || !clock) throw new Error('Expected completed native dynamics');
      const sample = sampleIronBallEntry(water, body, dynamics.value, clock, entryRecorded);
      if (
        sample?.ok &&
        sample.value.surfaceM &&
        dynamics.value.positionM[1] - 0.6 <= sample.value.surfaceM[1]
      ) {
        entryRecorded = true;
        releaseIronBallWaterCollider(world, ball).unwrap();
        surfaceY = sample.value.surfaceM[1];
        entryStep = dynamics.value.completedStep;
        queriesAtEntry = query.mock.calls.length;
        entryCount++;
      }
      if (entryRecorded) {
        hidden ||= ironBallSubmerged(dynamics.value.positionM, 0.6, surfaceY);
        expect(readIronBallParticipation(world, ball, true)).toEqual({
          buoyancyParticipant: false,
          contactProbeParticipant: false,
          shallowColliderParticipant: false,
          nativeEntryArmed: false,
        });
        expect(query.mock.calls.length).toBe(queriesAtEntry);
      }
    }
    expect(entryRecorded).toBe(true);
    expect(entryCount).toBe(1);
    expect(hidden).toBe(true);
    expect(query.mock.calls.length).toBeLessThan(60);
    const dynamics = physics.getCommittedBodyDynamics?.(ball);
    if (!dynamics?.ok) throw new Error('Expected surviving native ball');
    expect(dynamics.value.completedStep).toBeGreaterThan(entryStep);
    expect(dynamics.value.positionM[1]).toBeLessThan(-2);
    expect(world.hasComponent(ball, Collider)).toBe(true);
    expect(world.hasComponent(ball, WaterShallowCollider)).toBe(false);
    expect(world.hasComponent(ball, RigidBody)).toBe(true);
    // Rising above the captured surface cannot reveal an already hidden ball.
    hidden ||= ironBallSubmerged([0, 3, 0], 0.6, surfaceY);
    expect(hidden).toBe(true);
  } finally {
    query.mockRestore();
    await context.fiber.dispose();
  }
});
