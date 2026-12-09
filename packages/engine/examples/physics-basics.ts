import { createApp } from '@forgeax/engine/app/browser';
import { defineSystem, FixedTime, FixedUpdate } from '@forgeax/engine/ecs';
import { vec3 } from '@forgeax/engine/math';
import {
  CharacterController,
  Collider,
  ColliderShapeValue,
  PhysicsSimulation,
  PhysicsSync,
  PhysicsWorldResource,
  RigidBody,
  RigidBodyTypeValue,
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

  // Kinematic character driven with moveAndSlide
  const character = world
    .spawn(
      { component: Transform, data: { pos: [0, 1.81, 0] } },
      { component: RigidBody, data: { type: RigidBodyTypeValue.kinematic } },
      {
        component: Collider,
        data: { shape: ColliderShapeValue.capsule, radius: 0.3, halfHeight: 0.5 },
      },
      { component: CharacterController, data: {} },
    )
    .unwrap();

  let verticalVelocity = 0;
  const desiredDelta = vec3.create();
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
          const dt = world.getResource(FixedTime).delta;
          if (world.get(character, CharacterController).unwrap().grounded) verticalVelocity = 0;
          verticalVelocity -= 9.81 * dt;
          vec3.set(desiredDelta, 0, verticalVelocity * dt, 0);
          pw.moveAndSlide(character, desiredDelta);
        },
      }),
    )
    .unwrap();

  app.start().unwrap();
}
