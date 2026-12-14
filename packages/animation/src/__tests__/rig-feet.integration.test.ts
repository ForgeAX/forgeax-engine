// biome-ignore-all lint/style/noNonNullAssertion: fixture entities exist by construction; a missing value must fail the test.
import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { runtimeAssetRegistry } from '@forgeax/engine-assets-runtime/internal';
import { createWorldContext, type EntityHandle, World } from '@forgeax/engine-ecs';
import {
  Collider,
  ColliderShapeValue,
  RigidBody,
  RigidBodyTypeValue,
} from '@forgeax/engine-physics';
import physics3d from '@forgeax/engine-physics-rapier3d';
import { ChildOf, GlobalTransform, Name, scenePlugin, Transform } from '@forgeax/engine-scene';
import type { AnimationClip, AssetHandle } from '@forgeax/engine-types';
import { describe, expect, it } from 'vitest';
import { AnimationPlayer } from '../animation-player';
import { AnimationTargetId, bindAnimationTargets } from '../animation-target';
import { physicsGroundQuery } from '../ground-query';
import { animationPlugin } from '../plugin';
import { bindRig, getRig, type Rig } from '../rig';
import type { RigGroundQuery } from '../rig-feet';

type V3 = [number, number, number];
const SOLE = 0.1;
const DT = 1 / 120;

/** Ground height and normal as functions of world x, z; a ray straight down is enough here. */
function analyticGround(
  height: (x: number, z: number) => number,
  normal: (x: number, z: number) => V3,
): RigGroundQuery {
  return {
    cast(ray, hit) {
      // Rays are vertical (the player is upright): intersect at the surface under the origin.
      const x = ray[0]!;
      const z = ray[2]!;
      const distance = ray[1]! - height(x, z);
      if (distance < 0 || distance > ray[6]!) return false;
      const n = normal(x, z);
      hit[0] = distance;
      hit[1] = n[0];
      hit[2] = n[1];
      hit[3] = n[2];
      return true;
    },
  };
}
const slope = (degrees: number) => {
  const t = Math.tan((degrees * Math.PI) / 180);
  const c = Math.cos((degrees * Math.PI) / 180);
  const s = Math.sin((degrees * Math.PI) / 180);
  return {
    height: (_x: number, z: number) => z * t,
    ground: analyticGround(
      (_x, z) => z * t,
      () => [0, c, -s],
    ),
  };
};
const step = (rise: number) => ({
  height: (x: number, _z: number) => (x >= 0 ? rise : 0),
  ground: analyticGround(
    (x) => (x >= 0 ? rise : 0),
    () => [0, 1, 0],
  ),
});

async function legs(physical = false) {
  const world = new World({ assets: new AssetRegistry() });
  await createWorldContext(world, [
    scenePlugin(),
    animationPlugin(),
    ...(physical ? [physics3d] : []),
  ]);
  const spawn = (name: string, pos: V3, parent?: EntityHandle) =>
    world
      .spawn(
        { component: Transform, data: { pos } },
        { component: Name, data: { value: name } },
        ...(parent === undefined ? [] : [{ component: ChildOf, data: { parent } }]),
      )
      .unwrap() as EntityHandle;
  const player = spawn('Root', [0, 0, 0]);
  world.addComponent(player, { component: AnimationPlayer, data: {} }).unwrap();
  const pelvis = spawn('Pelvis', [0, 1, 0], player);
  const leg = (side: string, x: number) => {
    const hip = spawn(`Hip${side}`, [x, 0, 0], pelvis);
    const knee = spawn(`Knee${side}`, [0, -0.45, 0.04], hip);
    const ankle = spawn(`Ankle${side}`, [0, -0.45, -0.04], knee);
    return [hip, knee, ankle] as const;
  };
  const left = leg('L', -0.15);
  const right = leg('R', 0.15);
  const joints = [pelvis, ...left, ...right];
  bindAnimationTargets(world, player, joints).unwrap();
  const id = (entity: EntityHandle) => world.get(entity, AnimationTargetId).unwrap().value;
  const rig = bindRig(world, player, {
    limbs: [
      { name: 'legL', upper: id(left[0]), lower: id(left[1]), end: id(left[2]) },
      { name: 'legR', upper: id(right[0]), lower: id(right[1]), end: id(right[2]) },
    ],
    feet: [
      { name: 'footL', limb: 'legL' },
      { name: 'footR', limb: 'legR' },
    ],
    pelvis: id(pelvis),
  }).unwrap();
  return { world, player, pelvis, left, right, rig, id };
}

function position(world: World, entity: EntityHandle): V3 {
  const m = world.get(entity, GlobalTransform).unwrap().world;
  return [m[12]!, m[13]!, m[14]!];
}

/** Sole error: ankle height minus sole offset against the ground under the ankle. */
function soleError(
  world: World,
  ankle: EntityHandle,
  height: (x: number, z: number) => number,
): number {
  const p = position(world, ankle);
  return Math.abs(p[1] - SOLE - height(p[0], p[2]));
}

/** Knee offset from the hip-ankle line, along +Z (forward). */
function kneeForward(
  world: World,
  leg: readonly [EntityHandle, EntityHandle, EntityHandle],
): number {
  const [h, k, a] = leg.map((e) => position(world, e)) as [V3, V3, V3];
  const d: V3 = [a[0] - h[0], a[1] - h[1], a[2] - h[2]];
  const len = Math.hypot(...d);
  const u: V3 = [d[0] / len, d[1] / len, d[2] / len];
  const v: V3 = [k[0] - h[0], k[1] - h[1], k[2] - h[2]];
  const along = v[0] * u[0] + v[1] * u[1] + v[2] * u[2];
  return v[2] - along * u[2];
}

describe('foot placement (scope F)', () => {
  for (const [label, surface] of [
    ['15° slope', slope(15)],
    ['25° slope', slope(25)],
    ['step up under the right foot', step(0.15)],
    ['step down under the right foot', step(-0.15)],
  ] as const) {
    it(`plants both soles within 1 cm on a ${label}, knees forward, pelvis continuous`, async () => {
      const { world, player, pelvis, left, right, rig } = await legs();
      // Stand partly up the slope so both feet see different heights.
      world.set(player, Transform, { pos: [0, surface.height(0, 0.3), 0.3] }).unwrap();
      rig.setFootPlacement({ ground: surface.ground, lock: false }).unwrap();
      let previousPelvis = position(world, pelvis)[1];
      let largestPelvisStep = 0;
      let kneeMinimum = Number.POSITIVE_INFINITY;
      for (let i = 0; i < 90; i++) {
        world.update(DT).unwrap();
        const y = position(world, pelvis)[1];
        if (i > 0) largestPelvisStep = Math.max(largestPelvisStep, Math.abs(y - previousPelvis));
        previousPelvis = y;
        kneeMinimum = Math.min(kneeMinimum, kneeForward(world, left), kneeForward(world, right));
      }
      expect(soleError(world, left[2], surface.height)).toBeLessThan(0.01);
      expect(soleError(world, right[2], surface.height)).toBeLessThan(0.01);
      // Knees never fold backward; a leg may straighten while the pelvis lowers.
      expect(kneeMinimum).toBeGreaterThan(-1e-6);
      expect(kneeForward(world, left)).toBeGreaterThan(0.005);
      expect(kneeForward(world, right)).toBeGreaterThan(0.005);
      // Critically damped: no frame moves the pelvis by more than 1 cm at 120 Hz.
      expect(largestPelvisStep).toBeLessThan(0.01);
    });
  }

  it('places feet against the player moved in the same frame, not the previous step', async () => {
    const { world, player, left, right, rig } = await legs();
    // A platform rising at 2 m/s carries the player: 1.7 cm per 120 Hz step. A one-step
    // stale player matrix leaves the soles that far off; on a constant slope it would cancel.
    let platform = 0;
    const height = () => platform;
    rig.setFootPlacement({ ground: analyticGround(height, () => [0, 1, 0]), lock: false }).unwrap();
    let worst = 0;
    for (let i = 0; i < 60; i++) {
      platform = 2 * i * DT;
      world.set(player, Transform, { pos: [0, platform, 0] }).unwrap();
      world.update(DT).unwrap();
      worst = Math.max(
        worst,
        soleError(world, left[2], height),
        soleError(world, right[2], height),
      );
    }
    expect(worst).toBeLessThan(0.001);
  });

  it('places feet for a player parented under a moved, rotated entity', async () => {
    const { world, player, left, right, rig } = await legs();
    const half = Math.SQRT1_2;
    const carrier = world
      .spawn({ component: Transform, data: { pos: [5, 2, -3], quat: [0, half, 0, half] } })
      .unwrap() as EntityHandle;
    world.addComponent(player, { component: ChildOf, data: { parent: carrier } }).unwrap();
    // Ground at the carrier's height. The 90° turn maps the player's local x to world -z,
    // so the left foot (local x = -0.15) sits at world z = -2.85.
    const height = () => 2;
    rig.setFootPlacement({ ground: analyticGround(height, () => [0, 1, 0]), lock: false }).unwrap();
    for (let i = 0; i < 30; i++) world.update(DT).unwrap();
    expect(soleError(world, left[2], height)).toBeLessThan(0.001);
    expect(soleError(world, right[2], height)).toBeLessThan(0.001);
    expect(position(world, left[2])[2]).toBeCloseTo(-3 + 0.15, 3);
  });

  it('tilts a planted foot toward the slope, within the tilt limit', async () => {
    const { world, player, right, rig } = await legs();
    const surface = slope(25);
    world.set(player, Transform, { pos: [0, surface.height(0, 0.3), 0.3] }).unwrap();
    rig.setFootPlacement({ ground: surface.ground, lock: false, tiltLimit: 0.3 }).unwrap();
    for (let i = 0; i < 60; i++) world.update(DT).unwrap();
    const m = world.get(right[2], GlobalTransform).unwrap().world;
    const up: V3 = [m[4]!, m[5]!, m[6]!];
    const tilt = Math.acos(up[1] / Math.hypot(...up));
    expect(tilt).toBeCloseTo(0.3, 2);
  });

  it('holds a planted foot within 1 mm while the body moves; without the lock it slides', async () => {
    const slides: Record<string, number> = {};
    for (const lock of [true, false]) {
      const { world, player, left, rig, id, pelvis } = await legs();
      // The pelvis moves back at 1 m/s in model space while the player walks forward at
      // 0.95 m/s: the animated foot slides 5 cm/s in the world, below the lock speed.
      const clip: AnimationClip = {
        kind: 'animation-clip',
        duration: 1,
        channels: [
          {
            targetId: id(pelvis) as AnimationClip['channels'][number]['targetId'],
            property: 'translation',
            sampler: {
              input: new Float32Array([0, 1]),
              output: new Float32Array([0, 1, 0, 0, 1, -1]),
              interpolation: 'LINEAR',
            },
          },
        ],
      };
      const handle = runtimeAssetRegistry(world.assets)
        .create(clip)
        .unwrap() as AssetHandle<'animation-clip'>;
      (rig as Rig).play('base', handle, { duration: 0, loop: false }).unwrap();
      rig.setFootPlacement({ ground: slope(0).ground, lock }).unwrap();
      world.update(DT).unwrap();
      world.update(DT).unwrap();
      const start = position(world, left[2]);
      let worst = 0;
      for (let i = 0; i < 60; i++) {
        world.set(player, Transform, { pos: [0, 0, 0.95 * (i + 3) * DT] }).unwrap();
        world.update(DT).unwrap();
        const p = position(world, left[2]);
        worst = Math.max(worst, Math.hypot(p[0] - start[0], p[1] - start[1], p[2] - start[2]));
      }
      slides[lock ? 'locked' : 'free'] = worst;
    }
    expect(slides.locked).toBeLessThan(0.001);
    expect(slides.free).toBeGreaterThan(0.01);
  });

  it('rejects a pelvis that does not lead every foot limb', async () => {
    const { world, player, left, right, id } = await legs();
    getRig(world, player)!.dispose();
    const result = bindRig(world, player, {
      limbs: [
        { name: 'legL', upper: id(left[0]), lower: id(left[1]), end: id(left[2]) },
        { name: 'legR', upper: id(right[0]), lower: id(right[1]), end: id(right[2]) },
      ],
      feet: [
        { name: 'footL', limb: 'legL' },
        { name: 'footR', limb: 'legR' },
      ],
      pelvis: id(left[0]),
    });
    expect(result.ok).toBe(false);
  });

  it('rejects bad options and returns the pelvis when placement stops', async () => {
    const { world, player, pelvis, rig } = await legs();
    expect(rig.setFootPlacement({ ground: step(-0.2).ground, weight: 2 }).ok).toBe(false);
    expect(rig.setFootPlacement({ ground: {} as RigGroundQuery }).ok).toBe(false);
    world.set(player, Transform, { pos: [0, 0, 0] }).unwrap();
    rig.setFootPlacement({ ground: step(-0.2).ground, lock: false }).unwrap();
    for (let i = 0; i < 90; i++) world.update(DT).unwrap();
    expect(position(world, pelvis)[1]).toBeLessThan(0.85);
    rig.setFootPlacement(undefined).unwrap();
    for (let i = 0; i < 120; i++) world.update(DT).unwrap();
    expect(position(world, pelvis)[1]).toBeCloseTo(1, 4);
  });
});

describe('foot placement through Rapier (scope F)', () => {
  it('plants both soles within 1 cm on a 15° static slope', async () => {
    const { world, player, left, right, rig } = await legs(true);
    const angle = (15 * Math.PI) / 180;
    // A thin box rotated about X: its top surface is the plane y = z·tan(15°) through the origin.
    const half = 0.05;
    world
      .spawn(
        {
          component: Transform,
          data: {
            pos: [0, -half / Math.cos(angle), 0],
            quat: [-Math.sin(angle / 2), 0, 0, Math.cos(angle / 2)],
          },
        },
        { component: RigidBody, data: { type: RigidBodyTypeValue.static } },
        {
          component: Collider,
          data: { shape: ColliderShapeValue.cuboid, halfExtents: [5, half, 5] },
        },
      )
      .unwrap();
    const height = (_x: number, z: number) => z * Math.tan(angle);
    world.set(player, Transform, { pos: [0, height(0, 0.3), 0.3] }).unwrap();
    world.update(DT).unwrap();
    rig.setFootPlacement({ ground: physicsGroundQuery(world), lock: false }).unwrap();
    for (let i = 0; i < 90; i++) world.update(DT).unwrap();
    expect(soleError(world, left[2], height)).toBeLessThan(0.01);
    expect(soleError(world, right[2], height)).toBeLessThan(0.01);
  });
});
