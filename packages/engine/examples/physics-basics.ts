import { createApp } from '@forgeax/engine/app/browser';
import { defineSystem, FixedTime, FixedUpdate } from '@forgeax/engine/ecs';
import {
  CharacterController,
  CharacterMotor,
  Collider,
  ColliderShapeValue,
  PhysicsSimulation,
  PhysicsSync,
  PhysicsWorldResource,
  RigidBody,
  RigidBodyTypeValue,
  stepCharacterMotor,
} from '@forgeax/engine/physics';
import physics3d from '@forgeax/engine/physics-rapier3d';
import { Transform } from '@forgeax/engine/scene';

export async function runPhysicsBasics(canvas: HTMLCanvasElement) {
  const app = (await createApp(canvas, { plugins: [physics3d] })).unwrap();
  const { world } = app;

  // Dynamic body
  world
    .spawn(
      { component: Transform, data: { pos: [0, 5, 0] } },
      { component: RigidBody, data: { type: RigidBodyTypeValue.dynamic, mass: 1 } },
      { component: Collider, data: { shape: ColliderShapeValue.sphere, radius: 0.5 } },
    )
    .unwrap();

  // Static ground
  world
    .spawn(
      { component: Transform, data: { pos: [0, 0, 0] } },
      { component: RigidBody, data: { type: RigidBodyTypeValue.static } },
      { component: Collider, data: { shape: ColliderShapeValue.cuboid, halfExtents: [5, 1, 5] } },
    )
    .unwrap();

  // Kinematic character driven by the engine character motor
  const character = world
    .spawn(
      { component: Transform, data: { pos: [0, 1.81, 0] } },
      { component: RigidBody, data: { type: RigidBodyTypeValue.kinematic } },
      {
        component: Collider,
        data: { shape: ColliderShapeValue.capsule, radius: 0.3, halfHeight: 0.5 },
      },
      { component: CharacterController, data: {} },
      { component: CharacterMotor, data: {} },
    )
    .unwrap();

  const standStill = { velocityX: 0, velocityZ: 0, jump: false };
  world
    .addSystem(
      FixedUpdate,
      defineSystem({
        name: 'example/move-character',
        after: [PhysicsSync],
        before: [PhysicsSimulation],
        queries: [],
        fn: () => {
          if (!world.hasResource(PhysicsWorldResource)) return;
          const pw = world.getResource(PhysicsWorldResource);
          if (!pw.hasBody(character)) return;
          // Gravity, jump and landing live in the motor; the game supplies intent.
          stepCharacterMotor(world, pw, character, standStill, world.getResource(FixedTime).delta);
        },
      }),
    )
    .unwrap();

  app.start().unwrap();
}
