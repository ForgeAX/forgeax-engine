import { defineSystem, FixedTime, FixedUpdate, World } from '@forgeax/engine-ecs';
import {
  CharacterController,
  CharacterMotor,
  type CharacterMotorIntent,
  Collider,
  ColliderShapeValue,
  PhysicsWorldResource,
  RigidBody,
  RigidBodyTypeValue,
  registerPhysicsComponents,
  stepCharacterMotor,
} from '@forgeax/engine-physics';
import { GlobalTransform, registerPropagateTransforms, Transform } from '@forgeax/engine-scene';
import { afterEach, expect, it } from 'vitest';
import { PhysicsStepSimulation, PhysicsSyncBackend, registerPhysicsSystems } from '../physics-sync';
import { createRapier3DPhysicsWorld } from '../rapier-physics-world-3d.js';
import { loadRapier3D } from '../wasm-loader.js';

const STAND = 0.81; // capsule half-height 0.5 + radius 0.3 + controller offset
const releases: (() => void)[] = [];
afterEach(() => {
  for (const release of releases.splice(0).reverse()) release();
});

type Box = { pos: [number, number, number]; half: [number, number, number] };

/** A character on a floor, driven by one motor call per fixed tick. */
async function stage(
  options: { boxes?: Box[]; fixedDeltaSeconds?: number; start?: [number, number, number] } = {},
) {
  const rapier = await loadRapier3D();
  if ('code' in rapier) throw rapier;
  const world = new World(
    options.fixedDeltaSeconds === undefined
      ? {}
      : { time: { fixedDeltaSeconds: options.fixedDeltaSeconds } },
  );
  world.components.register(Transform).unwrap();
  world.components.register(GlobalTransform).unwrap();
  registerPhysicsComponents(world);
  const physics = createRapier3DPhysicsWorld(rapier);
  world.insertResource(PhysicsWorldResource, physics);
  const releaseScene = registerPropagateTransforms(world);
  const releasePhysics = registerPhysicsSystems(world);
  const box = ({ pos, half }: Box) =>
    world
      .spawn(
        { component: Transform, data: { pos } },
        { component: RigidBody, data: { type: RigidBodyTypeValue.static } },
        { component: Collider, data: { shape: ColliderShapeValue.cuboid, halfExtents: half } },
      )
      .unwrap();
  box({ pos: [0, -0.5, 0], half: [4, 0.5, 4] });
  for (const extra of options.boxes ?? []) box(extra);
  const character = world
    .spawn(
      { component: Transform, data: { pos: options.start ?? [0, STAND, 0] } },
      { component: RigidBody, data: { type: RigidBodyTypeValue.kinematic } },
      {
        component: Collider,
        data: { shape: ColliderShapeValue.capsule, radius: 0.3, halfHeight: 0.5 },
      },
      { component: CharacterController, data: {} },
      { component: CharacterMotor, data: { jumpSpeed: 5 } },
    )
    .unwrap();
  const intent = { velocityX: 0, velocityZ: 0, jump: false };
  let ticks = 0;
  const drive = defineSystem({
    name: 'test-character-motor',
    after: [PhysicsSyncBackend],
    before: [PhysicsStepSimulation],
    queries: [],
    fn() {
      ticks++;
      stepCharacterMotor(world, physics, character, intent, world.getResource(FixedTime).delta);
      intent.jump = false;
    },
  });
  world.addSystem(FixedUpdate, drive).unwrap();
  releases.push(() => {
    world.removeSystem(FixedUpdate, drive).unwrap();
    releasePhysics();
    releaseScene();
    physics.dispose();
  });
  const step = options.fixedDeltaSeconds ?? 1 / 60;
  return {
    world,
    physics,
    character,
    intent: intent as { -readonly [K in keyof CharacterMotorIntent]: CharacterMotorIntent[K] },
    ticks: () => ticks,
    run(seconds: number) {
      for (let elapsed = 0; elapsed < seconds - 1e-9; elapsed += step) world.update(step).unwrap();
    },
    pos: () => world.get(character, Transform).unwrap().pos,
    motor: () => world.get(character, CharacterMotor).unwrap(),
    grounded: () => world.get(character, CharacterController).unwrap().grounded,
  };
}

it('does nothing before the body exists', async () => {
  const s = await stage();
  const applied = stepCharacterMotor(s.world, s.physics, s.character, s.intent, 1 / 60);
  expect(Array.from(applied)).toEqual([0, 0, 0]);
  expect(s.motor().verticalVelocity).toBe(0);
});

it('falls, lands and rests without accumulating fall speed', async () => {
  const s = await stage({ start: [0, 3, 0] });
  s.run(0.25);
  expect(s.grounded()).toBe(false);
  expect(s.motor().verticalVelocity).toBeLessThan(-1);
  expect(s.motor().velocityY).toBeLessThan(-1);
  s.run(2);
  expect(s.grounded()).toBe(true);
  expect(s.pos()[1]).toBeCloseTo(STAND, 1);
  expect(s.motor().verticalVelocity).toBe(0);
  expect(s.motor().airSeconds).toBe(0);
}, 20_000);

it('jumps to the height its tuning predicts and lands', async () => {
  const s = await stage();
  s.run(0.5);
  const ground = s.pos()[1] ?? 0;
  s.intent.jump = true;
  let apex = ground;
  for (let frame = 0; frame < 90; frame++) {
    s.run(1 / 60);
    apex = Math.max(apex, s.pos()[1] ?? 0);
  }
  // v^2 / 2g = 25 / 19.62 = 1.27 m
  expect(apex - ground).toBeGreaterThan(1.15);
  expect(apex - ground).toBeLessThan(1.35);
  expect(s.grounded()).toBe(true);
  expect(s.pos()[1]).toBeCloseTo(ground, 1);
}, 20_000);

it('reaches the same jump height at a different fixed rate', async () => {
  const apex = async (fixedDeltaSeconds: number) => {
    const s = await stage({ fixedDeltaSeconds });
    s.run(0.5);
    const ground = s.pos()[1] ?? 0;
    s.intent.jump = true;
    let top = ground;
    for (let elapsed = 0; elapsed < 1.2; elapsed += fixedDeltaSeconds) {
      s.run(fixedDeltaSeconds);
      top = Math.max(top, s.pos()[1] ?? 0);
    }
    return top - ground;
  };
  expect(Math.abs((await apex(1 / 60)) - (await apex(1 / 120)))).toBeLessThan(0.15);
}, 30_000);

it('ignores a jump in mid-air once the coyote window has passed', async () => {
  const s = await stage({ start: [0, 4, 0] });
  s.run(0.3);
  expect(s.grounded()).toBe(false);
  s.intent.jump = true;
  s.run(1 / 60);
  expect(s.motor().verticalVelocity).toBeLessThan(0);
}, 20_000);

it('accepts a jump just after walking off a ledge, once', async () => {
  // A 1 m high platform ending at x = 1.
  const s = await stage({
    boxes: [{ pos: [0, 0.5, 0], half: [1, 0.5, 1] }],
    start: [0.5, 1 + STAND, 0],
  });
  s.run(0.5);
  expect(s.grounded()).toBe(true);
  s.intent.velocityX = 4;
  let left = false;
  for (let frame = 0; frame < 60 && !left; frame++) {
    s.run(1 / 60);
    left = !s.grounded();
  }
  expect(left).toBe(true);
  s.run(2 / 60);
  expect(s.motor().airSeconds).toBeLessThanOrEqual(0.1);
  s.intent.jump = true;
  s.run(1 / 60);
  expect(s.motor().verticalVelocity).toBeGreaterThan(4);
  // The window is spent: a second request in the air changes nothing.
  s.intent.jump = true;
  s.run(1 / 60);
  expect(s.motor().verticalVelocity).toBeLessThan(5 - 9.81 / 60);
}, 20_000);

it('stops rising when it hits a ceiling', async () => {
  // Ceiling underside 0.3 m above the capsule top.
  const s = await stage({ boxes: [{ pos: [0, 2 * STAND + 0.3 + 0.25, 0], half: [2, 0.25, 2] }] });
  s.run(0.5);
  s.intent.jump = true;
  s.run(0.2);
  expect(s.motor().verticalVelocity).toBeLessThanOrEqual(0);
  s.run(0.6);
  expect(s.grounded()).toBe(true);
}, 20_000);

it('reports the velocity the collision solve produced', async () => {
  const s = await stage({ boxes: [{ pos: [2, 1, 0], half: [0.25, 1, 4] }] });
  s.run(0.5);
  s.intent.velocityX = 3;
  s.run(0.2);
  expect(s.motor().velocityX).toBeCloseTo(3, 1);
  s.run(2);
  // Pressed against the wall: intent is still 3 m/s, resolved speed is not.
  expect(Math.abs(s.motor().velocityX)).toBeLessThan(0.05);
  expect(s.pos()[0]).toBeLessThan(1.5);
}, 20_000);
