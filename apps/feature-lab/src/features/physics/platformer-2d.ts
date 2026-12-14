import {
  Collider,
  ColliderShapeValue,
  Joint,
  JointDriveValue,
  JointKindValue,
  mergeGridRectangles,
  PhysicsWorld2DResource,
  RigidBody,
  RigidBodyTypeValue,
} from '@forgeax/engine/physics';
import physics2d from '@forgeax/engine/physics-rapier2d';
import { Transform } from '@forgeax/engine/scene';
import { CheckList, defineFeature } from '../../lab/feature';
import { spawnCamera } from '../../lab/stage';
import { waitForPhysicsWorld, waitUntil } from './support/live';
import { positionOf } from './support/rapier3d';

// One metre per tile; row 0 is the top line and sits at y = 6.
const LEVEL = [
  '#...........',
  '#...........',
  '#....##.....',
  '#...........',
  '############',
  '############',
];
const TOP = 6;

export default defineFeature({
  title: '2D platformer physics',
  catalog: '2D shape queries and joints',
  kind: 'probe',
  appOptions: {
    plugins: [
      {
        async apply(ctx) {
          await ctx.plugin(physics2d);
        },
      },
    ],
  },
  summary:
    'A tile level becomes a few static boxes through mergeGridRectangles. A shape cast finds the ground under a hero box, an overlap finds a coin sensor, a slider Joint with a position drive carries a platform, and a hinge Joint hangs a swinging bar.',
  expect:
    'All checks pass: three level colliders for 30 solid tiles, the ground probe reports the floor top, the coin overlap appears only with sensors included, the platform reaches its drive target and returns, the bar stays on its hinge, and removing the Joint lets the bar fall.',
  async setup({ world, frames, hud }) {
    const checks = new CheckList();
    spawnCamera(world);
    const { physics, waitedFrames } = await waitForPhysicsWorld(
      world,
      frames,
      PhysicsWorld2DResource,
    );
    checks.ok('PhysicsWorld2D resource inserted', physics !== undefined, `${waitedFrames} frames`);
    if (physics === undefined) return { checks: () => checks.items };

    const spawnBox = (x: number, y: number, hx: number, hy: number, type: number, more = {}) =>
      world
        .spawn(
          { component: Transform, data: { pos: [x, y, 0] } },
          { component: RigidBody, data: { type, ...more } },
          {
            component: Collider,
            data: { shape: ColliderShapeValue.cuboid, halfExtents: [hx, hy, 0.5] },
          },
        )
        .unwrap();

    const columns = LEVEL[0]?.length ?? 0;
    const solid = Uint8Array.from(LEVEL.join(''), (cell) => (cell === '#' ? 1 : 0));
    const rectangles = mergeGridRectangles(columns, LEVEL.length, solid);
    const level = rectangles.map((r) =>
      spawnBox(
        r.column + r.columns / 2,
        TOP - r.row - r.rows / 2,
        r.columns / 2,
        r.rows / 2,
        RigidBodyTypeValue.static,
      ),
    );
    checks.ok(
      'level tiles merge into three colliders',
      rectangles.length === 3,
      `${solid.reduce((n, cell) => n + cell, 0)} tiles -> ${rectangles.length} boxes`,
    );

    const coin = world
      .spawn(
        { component: Transform, data: { pos: [8, 2.5, 0] } },
        { component: RigidBody, data: { type: RigidBodyTypeValue.static } },
        {
          component: Collider,
          data: { shape: ColliderShapeValue.sphere, radius: 0.3, isSensor: true },
        },
      )
      .unwrap();
    // Joints are authored with their bodies; the backend creates them in the same sync.
    const rail = spawnBox(10, 1, 0.1, 0.1, RigidBodyTypeValue.static);
    const platform = spawnBox(10, 2.5, 0.75, 0.15, RigidBodyTypeValue.dynamic, {
      gravityScale: 0,
    });
    world
      .addComponent(platform, {
        component: Joint,
        data: {
          kind: JointKindValue.slider,
          connectedTo: rail,
          axis: [0, 1, 0],
          drive: JointDriveValue.position,
          driveTarget: 2,
          driveStiffness: 400,
          driveDamping: 60,
        },
      })
      .unwrap();
    const hook = spawnBox(3, 5.5, 0.1, 0.1, RigidBodyTypeValue.static);
    const bar = spawnBox(4, 5.5, 0.5, 0.1, RigidBodyTypeValue.dynamic);
    world
      .addComponent(bar, {
        component: Joint,
        data: { kind: JointKindValue.hinge, connectedTo: hook, anchor: [-1, 0, 0] },
      })
      .unwrap();
    const ready = await waitUntil(frames, () =>
      [...level, coin, rail, platform, hook, bar].every((entity) => physics.hasBody(entity)),
    );
    checks.ok('bodies created by the sync phase', ready !== undefined);

    const hero = { kind: 'box', halfExtents: [0.3, 0.45] } as const;
    const ground = physics.castShape(hero, { position: [8, 4] }, [0, -1], 10);
    checks.ok(
      'ground probe hits the floor collider',
      ground.ok && ground.value !== undefined && level.includes(ground.value.entity as never),
    );
    checks.near(
      'ground probe stops with the feet on the floor top (y = 2)',
      ground.ok && ground.value ? 4 - ground.value.distance - 0.45 : Number.NaN,
      2,
      0.01,
    );
    const ledge = physics.castShape(hero, { position: [5.5, 5.5] }, [0, -1], 10);
    checks.near(
      'the same probe lands on the ledge (y = 4)',
      ledge.ok && ledge.value ? 5.5 - ledge.value.distance - 0.45 : Number.NaN,
      4,
      0.01,
    );
    const solidOnly = physics.overlapShape(hero, { position: [8, 2.5] });
    const withSensors = physics.overlapShape(
      hero,
      { position: [8, 2.5] },
      { includeSensors: true },
    );
    checks.ok(
      'overlap reports the coin only when sensors are included',
      solidOnly.ok &&
        solidOnly.value.length === 0 &&
        withSensors.ok &&
        withSensors.value.length === 1 &&
        withSensors.value[0] === coin,
    );

    hud.status('platform rising on its slider; bar swinging on its hinge');
    const risen = await waitUntil(
      frames,
      () => Math.abs(positionOf(world, platform)[1] - 4.5) < 0.05,
      600,
    );
    checks.ok(
      'slider drive lifts the platform two metres',
      risen !== undefined,
      `y=${positionOf(world, platform)[1].toFixed(3)}`,
    );
    checks.near('the platform stays on its rail', positionOf(world, platform)[0], 10, 0.01);
    world.set(platform, Joint, { driveTarget: 0 }).unwrap();
    const returned = await waitUntil(
      frames,
      () => Math.abs(positionOf(world, platform)[1] - 2.5) < 0.05,
      600,
    );
    checks.ok('retargeting the drive brings it back', returned !== undefined);
    const swung = await waitUntil(frames, () => positionOf(world, bar)[1] < 4.7, 300);
    checks.ok('the bar swings down through its arc', swung !== undefined);
    const [bx, by] = positionOf(world, bar);
    checks.near('the bar stays one metre from its hook', Math.hypot(bx - 3, by - 5.5), 1, 0.05);
    checks.ok(
      'both joints report active',
      physics.getJointStatus(platform)?.state === 'active' &&
        physics.getJointStatus(bar)?.state === 'active',
    );
    world.removeComponent(bar, Joint).unwrap();
    const fell = await waitUntil(frames, () => positionOf(world, bar)[1] < 4.4, 300);
    checks.ok('removing the Joint lets the bar fall', fell !== undefined);
    return { checks: () => checks.items };
  },
});
