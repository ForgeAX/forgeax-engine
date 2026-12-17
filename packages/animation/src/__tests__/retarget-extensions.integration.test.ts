// Scope K of the character animation design: reference alignment, chains of different
// joint counts, hip-height proportions and foot pinning, on synthetic humanoids whose
// expected results are exact.
import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { runtimeAssetRegistry } from '@forgeax/engine-assets-runtime/internal';
import { createWorldContext, type EntityHandle, World } from '@forgeax/engine-ecs';
import { mat4, quat } from '@forgeax/engine-math';
import { ChildOf, GlobalTransform, Name, scenePlugin, Transform } from '@forgeax/engine-scene';
import type {
  AnimationChannel,
  AnimationClip,
  AnimationTargetIdValue,
} from '@forgeax/engine-types';
import { describe, expect, it } from 'vitest';
import {
  AnimationPlayer,
  AnimationTargetId,
  animationPlugin,
  bindAnimationTargets,
  createSkeletonRetargeter,
  retargetAnimationClip,
  type SkeletonRetargetOptions,
} from '../index';

interface Shape {
  readonly scale: number;
  readonly spine: number;
  /** Rest rotation of the upper arm about -Z, in degrees: 0 is a T-pose. */
  readonly armDown: number;
  readonly thigh: number;
  readonly shin: number;
}

interface Humanoid {
  readonly ground: EntityHandle;
  readonly hips: EntityHandle;
  readonly spine: EntityHandle[];
  readonly arm: [EntityHandle, EntityHandle, EntityHandle];
  readonly legs: [EntityHandle, EntityHandle, EntityHandle][];
  readonly all: EntityHandle[];
}

const SOURCE: Shape = { scale: 1, spine: 3, armDown: 0, thigh: 0.45, shin: 0.45 };

function humanoid(world: World, name: string, x: number, shape: Shape): Humanoid {
  const k = shape.scale;
  const all: EntityHandle[] = [];
  const joint = (label: string, parent: EntityHandle, pos: number[], rotation?: number[]) => {
    const entity = world
      .spawn(
        { component: Transform, data: { pos, ...(rotation ? { quat: rotation } : {}) } },
        { component: Name, data: { value: label } },
        { component: ChildOf, data: { parent } },
      )
      .unwrap() as EntityHandle;
    all.push(entity);
    return entity;
  };
  const ground = world
    .spawn(
      { component: Transform, data: { pos: [x, 0, 0] } },
      { component: Name, data: { value: name } },
      { component: AnimationPlayer, data: {} },
    )
    .unwrap() as EntityHandle;
  const hips = joint('Hips', ground, [0, k, 0]);
  const spine: EntityHandle[] = [];
  let parent = hips;
  for (let i = 0; i < shape.spine; i++) {
    parent = joint(`Spine${i}`, parent, [0, i === 0 ? 0.1 * k : (0.5 * k) / (shape.spine - 1), 0]);
    spine.push(parent);
  }
  const down = quat.fromAxisAngle(quat.create(), [0, 0, -1], (shape.armDown * Math.PI) / 180);
  const upper = joint('UpperArm', parent, [0.2 * k, 0, 0], [...down]);
  const fore = joint('ForeArm', upper, [0.3 * k, 0, 0]);
  const hand = joint('Hand', fore, [0.25 * k, 0, 0]);
  const legs = [-1, 1].map((side) => {
    const thigh = joint(`Thigh${side}`, hips, [0.1 * side * k, -0.05 * k, 0]);
    const knee = joint(`Knee${side}`, thigh, [0, -shape.thigh * k, 0]);
    const foot = joint(`Foot${side}`, knee, [0, -shape.shin * k, 0]);
    return [thigh, knee, foot] as [EntityHandle, EntityHandle, EntityHandle];
  });
  return { ground, hips, spine, arm: [upper, fore, hand], legs, all };
}

async function scene(target: Shape) {
  const world = new World({ assets: new AssetRegistry() });
  await createWorldContext(world, [scenePlugin(), animationPlugin()]);
  const source = humanoid(world, 'Source', -3, SOURCE);
  const goal = humanoid(world, 'Target', 3, target);
  bindAnimationTargets(world, source.ground, source.all).unwrap();
  bindAnimationTargets(world, goal.ground, goal.all).unwrap();
  const options = (extensions: boolean): SkeletonRetargetOptions => ({
    pairs: [
      { source: source.hips, target: goal.hips },
      ...source.arm.map((entity, i) => ({ source: entity, target: goal.arm[i] as EntityHandle })),
      ...source.legs.flatMap((leg, side) =>
        leg.map((entity, i) => ({ source: entity, target: goal.legs[side]?.[i] as EntityHandle })),
      ),
    ],
    chains: [{ source: source.spine, target: goal.spine }],
    rootTranslationScale: 'hip-height',
    ...(extensions
      ? {
          alignReference: true,
          feet: source.legs.map((leg, side) => ({
            source: leg[2],
            target: goal.legs[side]?.[2] as EntityHandle,
          })),
        }
      : {}),
  });
  return { world, source, goal, options };
}

/** Pose the source: bent knees, a bent spine, a raised arm and a hip shift. */
function poseSource(world: World, source: Humanoid, phase: number): void {
  const turn = (entity: EntityHandle, axis: number[], degrees: number) =>
    world
      .set(entity, Transform, {
        quat: [...quat.fromAxisAngle(quat.create(), axis, (degrees * Math.PI) / 180)],
      })
      .unwrap();
  for (const [i, entity] of source.spine.entries())
    turn(entity, [1 / Math.hypot(1, 0.3), 0, 0.3 / Math.hypot(1, 0.3)], 8 * Math.sin(phase + i));
  turn(source.arm[0], [0, 0, 1], 50 * Math.sin(phase));
  turn(source.arm[1], [0, 1, 0], 40 * Math.sin(phase * 1.3));
  source.legs.forEach((leg, side) => {
    turn(leg[0], [1, 0, 0], 35 * Math.sin(phase + side * Math.PI));
    turn(leg[1], [1, 0, 0], -50 * (1 + Math.sin(phase * 0.7 + side)) * 0.5);
  });
  world
    .set(source.hips, Transform, {
      pos: [0.1 * Math.sin(phase), 1 - 0.08 * (1 + Math.cos(phase)), 0.2 * phase],
    })
    .unwrap();
}

/** Model-space matrix of `entity` relative to its character's ground. */
function model(world: World, character: Humanoid, entity: EntityHandle): Float32Array {
  const ground = mat4.invert(
    mat4.create(),
    world.get(character.ground, GlobalTransform).unwrap().world as never,
  );
  return mat4.multiply(
    mat4.create(),
    ground,
    world.get(entity, GlobalTransform).unwrap().world as never,
  ) as Float32Array;
}

function rotationOf(m: Float32Array): number[] {
  const length = Math.hypot(m[0] as number, m[1] as number, m[2] as number);
  const r = mat4.create();
  for (let i = 0; i < 12; i++) r[i] = (m[i] as number) / (i % 4 === 3 ? 1 : length);
  return [
    ...quat.fromRotationMatrix(quat.create(), [
      r[0],
      r[1],
      r[2],
      r[4],
      r[5],
      r[6],
      r[8],
      r[9],
      r[10],
    ] as never),
  ];
}

function angleBetween(a: number[], b: number[]): number {
  const d = Math.abs(a.reduce((sum, v, i) => sum + v * (b[i] as number), 0));
  return 2 * Math.acos(Math.min(1, d));
}

describe('retarget extensions (scope K)', () => {
  it('reproduces a 1.5x scaled A-pose rig with a shorter spine: rotations equal, feet scaled exactly', async () => {
    const { world, source, goal, options } = await scene({
      ...SOURCE,
      scale: 1.5,
      spine: 2,
      armDown: 45,
    });
    const retargeter = createSkeletonRetargeter(world, options(true)).unwrap();
    const plain = createSkeletonRetargeter(world, options(false)).unwrap();
    let worstRotation = 0;
    let worstFoot = 0;
    let plainArm = 0;
    for (let frame = 0; frame < 24; frame++) {
      poseSource(world, source, frame * 0.37);
      world.update(0).unwrap();
      plain.retarget().unwrap();
      world.update(0).unwrap();
      plainArm = Math.max(
        plainArm,
        angleBetween(
          rotationOf(model(world, source, source.arm[0])),
          rotationOf(model(world, goal, goal.arm[0])),
        ),
      );
      retargeter.retarget().unwrap();
      world.update(0).unwrap();
      const pairs: [EntityHandle, EntityHandle][] = [
        [source.hips, goal.hips],
        [source.spine[2] as EntityHandle, goal.spine[1] as EntityHandle],
        ...source.arm.map((entity, i): [EntityHandle, EntityHandle] => [
          entity,
          goal.arm[i] as EntityHandle,
        ]),
        ...source.legs.flatMap((leg, side) =>
          leg.map((entity, i): [EntityHandle, EntityHandle] => [
            entity,
            goal.legs[side]?.[i] as EntityHandle,
          ]),
        ),
      ];
      for (const [from, to] of pairs)
        worstRotation = Math.max(
          worstRotation,
          angleBetween(rotationOf(model(world, source, from)), rotationOf(model(world, goal, to))),
        );
      for (let side = 0; side < 2; side++) {
        const s = model(world, source, source.legs[side]?.[2] as EntityHandle);
        const t = model(world, goal, goal.legs[side]?.[2] as EntityHandle);
        for (const axis of [12, 13, 14])
          worstFoot = Math.max(
            worstFoot,
            Math.abs((t[axis] as number) - 1.5 * (s[axis] as number)),
          );
      }
    }
    expect(worstRotation).toBeLessThan(1e-3);
    expect(worstFoot).toBeLessThan(1e-5);
    // Without reference alignment the A-pose arm stays 45 degrees off.
    expect(plainArm).toBeGreaterThan((40 * Math.PI) / 180);
  });

  it('pins feet on a rig with other leg proportions; without pinning they miss', async () => {
    const { world, source, goal, options } = await scene({
      ...SOURCE,
      scale: 1.5,
      thigh: 0.5,
      shin: 0.4,
    });
    const pinned = createSkeletonRetargeter(world, options(true)).unwrap();
    const { feet: _, ...rest } = options(true);
    const free = createSkeletonRetargeter(world, rest).unwrap();
    const error = (retargeter: typeof pinned) => {
      let worst = 0;
      for (let frame = 0; frame < 24; frame++) {
        poseSource(world, source, frame * 0.37);
        world.update(0).unwrap();
        retargeter.retarget().unwrap();
        world.update(0).unwrap();
        for (let side = 0; side < 2; side++) {
          const s = model(world, source, source.legs[side]?.[2] as EntityHandle);
          const t = model(world, goal, goal.legs[side]?.[2] as EntityHandle);
          worst = Math.max(
            worst,
            Math.hypot(
              ...[12, 13, 14].map((axis) => (t[axis] as number) - 1.5 * (s[axis] as number)),
            ),
          );
        }
      }
      return worst;
    };
    expect(error(free)).toBeGreaterThan(0.01);
    expect(error(pinned)).toBeLessThan(1e-5);
  });

  it('bakes the same result into an ordinary clip', async () => {
    const { world, source, goal, options } = await scene({
      ...SOURCE,
      scale: 1.5,
      spine: 2,
      armDown: 45,
    });
    const id = (entity: EntityHandle) =>
      world.get(entity, AnimationTargetId).unwrap().value as AnimationTargetIdValue;
    const times = Float32Array.from([0, 0.5, 1]);
    const rotation = (
      entity: EntityHandle,
      axis: number[],
      degrees: number[],
    ): AnimationChannel => ({
      targetId: id(entity),
      property: 'rotation',
      sampler: {
        input: times,
        output: Float32Array.from(
          degrees.flatMap((d) => [...quat.fromAxisAngle(quat.create(), axis, (d * Math.PI) / 180)]),
        ),
        interpolation: 'LINEAR',
      },
    });
    const clip: AnimationClip = {
      kind: 'animation-clip',
      duration: 1,
      channels: [
        rotation(source.legs[0]?.[0] as EntityHandle, [1, 0, 0], [0, 30, -20]),
        rotation(source.legs[0]?.[1] as EntityHandle, [1, 0, 0], [0, -60, -10]),
        rotation(source.spine[1] as EntityHandle, [1, 0, 0], [0, 10, 5]),
        rotation(source.arm[0], [0, 0, 1], [0, 40, -30]),
        {
          targetId: id(source.hips),
          property: 'translation',
          sampler: {
            input: times,
            output: Float32Array.from([0, 1, 0, 0, 0.9, 0.3, 0, 1, 0.6]),
            interpolation: 'LINEAR',
          },
        },
      ],
    };
    const baked = retargetAnimationClip(world, { ...options(true), clip, fps: 30 }).unwrap();
    const assets = runtimeAssetRegistry(world.assets);
    const play = (player: EntityHandle, value: AnimationClip) =>
      world
        .set(player, AnimationPlayer, {
          clips: [assets.create(value).unwrap()] as never,
          times: [0],
          weights: [1],
          speeds: [1],
        })
        .unwrap();
    play(source.ground, clip);
    play(goal.ground, baked);
    let worstFoot = 0;
    let worstArm = 0;
    for (let frame = 0; frame < 30; frame++) {
      world.update(1 / 30).unwrap();
      const s = model(world, source, source.legs[0]?.[2] as EntityHandle);
      const t = model(world, goal, goal.legs[0]?.[2] as EntityHandle);
      for (const axis of [12, 13, 14])
        worstFoot = Math.max(worstFoot, Math.abs((t[axis] as number) - 1.5 * (s[axis] as number)));
      worstArm = Math.max(
        worstArm,
        angleBetween(
          rotationOf(model(world, source, source.arm[0])),
          rotationOf(model(world, goal, goal.arm[0])),
        ),
      );
    }
    expect(worstFoot).toBeLessThan(1e-5);
    expect(worstArm).toBeLessThan(1e-3);
  });
});
