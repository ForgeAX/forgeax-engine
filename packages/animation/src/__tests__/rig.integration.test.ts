// biome-ignore-all lint/style/noNonNullAssertion: fixture indices are in range by construction; a missing value must fail the test.
import { runtimeAssetRegistry } from '@forgeax/engine-assets-runtime/internal';
import type { EntityHandle, World } from '@forgeax/engine-ecs';
import { Transform } from '@forgeax/engine-scene';
import { describe, expect, it } from 'vitest';
import { defineAnimationMask } from '../animation-mask';
import { AnimationPlayer } from '../animation-player';
import { defineAnimationGraph } from '../graph/define-animation-graph';
import { bindRig, getRig } from '../rig';
import {
  angleBetween,
  axisAngle,
  conjugate,
  createClip,
  errorCodes,
  jointId,
  modelRotation,
  multiply,
  type Quat,
  readLocal,
  rotate,
  rotationChannel,
  spawnChain,
  translationChannel,
} from './fixtures/synthetic-rig';

const DT = 1 / 60;

function play(
  world: World,
  player: EntityHandle,
  slots: {
    clips: number[];
    times?: number[];
    weights?: number[];
    layers?: number[];
    masks?: number[];
  },
): void {
  const count = slots.clips.length;
  world
    .set(player, AnimationPlayer, {
      clips: slots.clips as never,
      times: slots.times ?? new Array(count).fill(0),
      weights: slots.weights ?? new Array(count).fill(1),
      speeds: new Array(count).fill(0),
      ...(slots.layers === undefined ? {} : { layers: slots.layers }),
      ...(slots.masks === undefined ? {} : { masks: slots.masks as never }),
    })
    .unwrap();
}

function expectQuat(actual: readonly number[], expected: readonly number[], degrees: number): void {
  expect(angleBetween(actual, expected)).toBeLessThan(degrees);
}

describe('rig pose buffer and commit (scope A)', () => {
  it('matches unbound playback when every joint is animated', async () => {
    const results: number[][][] = [];
    for (const bound of [false, true]) {
      const { world, player, joints } = await spawnChain(4);
      if (bound) bindRig(world, player).unwrap();
      const walk = createClip(world, [
        ...[0, 1, 2, 3].map((j) =>
          rotationChannel(j, [0, 1], [axisAngle([1, 0, 0], 0), axisAngle([1, 0.3 * j, 0], 70)]),
        ),
        ...[0, 1, 2, 3].map((j) =>
          translationChannel(
            j,
            [0, 1],
            [
              [0, 1, 0],
              [0.1 * j, 1, 0.2],
            ],
          ),
        ),
      ]);
      const run = createClip(world, [
        ...[0, 1, 2, 3].map((j) =>
          rotationChannel(
            j,
            [0, 1],
            [axisAngle([0, 0, 1], -20), axisAngle([0, 1, 1], 150 - 10 * j)],
          ),
        ),
      ]);
      play(world, player, { clips: [walk, run], times: [0.37, 0.81], weights: [0.6, 0.4] });
      world.update(DT);
      results.push(joints.map((joint) => Object.values(readLocal(world, joint)).flat()));
    }
    const [unbound, bound] = results as [number[][], number[][]];
    for (let j = 0; j < unbound.length; j++)
      for (let k = 0; k < unbound[j]!.length; k++)
        expect(Math.abs(bound[j]![k]! - unbound[j]![k]!)).toBeLessThanOrEqual(1e-6);
  });

  it('returns unanimated joints to the reference pose bit for bit', async () => {
    const rest = (index: number): Quat => axisAngle([0, 1, 0], 13 * (index + 1));
    const { world, player, joints } = await spawnChain(3, rest);
    const rig = bindRig(world, player).unwrap();
    expect(rig.joints).toEqual(joints);
    expect(Array.from(rig.parents)).toEqual([-1, 0, 1]);
    const reference = joints.map((joint) => readLocal(world, joint));
    const clip = createClip(world, [
      rotationChannel(0, [0, 1], [[0, 0, 0, 1], axisAngle([1, 0, 0], 90)]),
    ]);
    play(world, player, { clips: [clip], times: [0.5] });
    // External writes to unanimated joints are replaced by the reference pose.
    world.set(joints[2]!, Transform, { quat: [0, 0, 0, 1], pos: [9, 9, 9] }).unwrap();
    world.update(DT);
    expect(readLocal(world, joints[1]!)).toEqual(reference[1]);
    expect(readLocal(world, joints[2]!)).toEqual(reference[2]);
    expectQuat(readLocal(world, joints[0]!).quat, axisAngle([1, 0, 0], 45), 1e-3);
    // With no active slot every joint returns to the reference.
    play(world, player, { clips: [] });
    world.update(DT);
    for (let j = 0; j < 3; j++) expect(readLocal(world, joints[j]!)).toEqual(reference[j]);
  });

  it('releases the player on dispose', async () => {
    const { world, player, joints } = await spawnChain(2);
    const rig = bindRig(world, player).unwrap();
    expect(bindRig(world, player).ok).toBe(false);
    rig.dispose();
    expect(getRig(world, player)).toBeUndefined();
    world.set(joints[1]!, Transform, { pos: [5, 5, 5] }).unwrap();
    world.update(DT);
    // Unbound playback keeps unanimated joints as they are.
    expect(readLocal(world, joints[1]!).pos).toEqual([5, 5, 5]);
  });
});

describe('layers and the additive rule (scope B)', () => {
  // Joint 0 is the pelvis, joint 1 the spine, joint 2 the chest/head.
  async function layeredChain(space: 'local' | 'model', mode: 'override' | 'additive') {
    const chain = await spawnChain(3);
    bindRig(chain.world, chain.player, {
      layers: [{ name: 'upper', mode, space }],
    }).unwrap();
    return chain;
  }

  for (const yaw of [45, -45]) {
    it(`model-space override keeps the spine's model direction with the pelvis yawed ${yaw}°`, async () => {
      const directions: Record<string, number> = {};
      for (const space of ['model', 'local'] as const) {
        const { world, player, joints } = await layeredChain(space, 'override');
        const base = createClip(world, [
          rotationChannel(0, [0, 1], [axisAngle([0, 1, 0], yaw), axisAngle([0, 1, 0], yaw)]),
        ]);
        const aim = axisAngle([1, 0, 0], 35);
        const upper = createClip(world, [rotationChannel(1, [0, 1], [aim, aim])]);
        const mask = world.allocSharedRef(
          'AnimationMask',
          defineAnimationMask([
            { targetId: jointId(1), weight: 1 },
            { targetId: jointId(2), weight: 1 },
          ]).unwrap(),
        );
        play(world, player, {
          clips: [base, upper],
          layers: [0, 1],
          masks: [0, mask as unknown as number],
        });
        world.update(DT);
        // Direction from spine to chest in model space.
        const actual = rotate(modelRotation(world, joints, 1), [0, 1, 0]);
        const expected = rotate(aim, [0, 1, 0]);
        const cos = actual[0] * expected[0] + actual[1] * expected[1] + actual[2] * expected[2];
        directions[space] = (Math.acos(Math.min(1, cos)) * 180) / Math.PI;
        // The pelvis is outside the mask and keeps the base pose.
        expectQuat(readLocal(world, joints[0]!).quat, axisAngle([0, 1, 0], yaw), 1e-3);
      }
      expect(directions.model).toBeLessThan(0.5);
      expect(directions.local).toBeGreaterThan(0.5); // negative control
    });
  }

  it('model-space additive applies the authored model-space delta', async () => {
    const errors: Record<string, number> = {};
    for (const space of ['model', 'local'] as const) {
      const { world, player, joints } = await layeredChain(space, 'additive');
      const lean = axisAngle([0, 0, 1], 10);
      const base = createClip(world, [
        rotationChannel(0, [0, 1], [axisAngle([0, 1, 0], 45), axisAngle([0, 1, 0], 45)]),
        rotationChannel(1, [0, 1], [lean, lean]),
      ]);
      // Additive source: spine pitches 20° about model X between t=0 and t=1.
      const additive = createClip(world, [
        rotationChannel(1, [0, 0.5], [[0, 0, 0, 1], axisAngle([1, 0, 0], 20)]),
      ]);
      play(world, player, { clips: [base, additive], times: [0, 0.5], layers: [0, 1] });
      world.update(DT);
      const before = multiply(axisAngle([0, 1, 0], 45), lean);
      const after = modelRotation(world, joints, 1);
      errors[space] = angleBetween(multiply(after, conjugate(before)), axisAngle([1, 0, 0], 20));
    }
    expect(errors.model).toBeLessThan(0.5);
    expect(errors.local).toBeGreaterThan(0.5); // negative control
  });

  it('local additive adds the delta from time 0 at its weight', async () => {
    const { world, player, joints } = await layeredChain('local', 'additive');
    const pose = axisAngle([1, 0, 0], 30);
    const base = createClip(world, [rotationChannel(1, [0, 1], [pose, pose])]);
    const additive = createClip(world, [
      rotationChannel(1, [0, 0.5], [axisAngle([0, 0, 1], 10), axisAngle([0, 0, 1], 50)]),
      translationChannel(
        1,
        [0, 0.5],
        [
          [0, 1, 0],
          [0, 1, 2],
        ],
      ),
    ]);
    play(world, player, {
      clips: [base, additive],
      times: [0, 0.5],
      weights: [1, 0.5],
      layers: [0, 1],
    });
    world.update(DT);
    const local = readLocal(world, joints[1]!);
    expectQuat(local.quat, multiply(axisAngle([0, 0, 1], 20), pose), 1e-3);
    expect(local.pos[2]).toBeCloseTo(1, 5);
  });

  it('override weight blends toward the layer pose and leaves unmasked joints bitwise unchanged', async () => {
    const results: number[][][] = [];
    for (const withLayer of [false, true]) {
      const { world, player, joints } = await layeredChain('local', 'override');
      const base = createClip(world, [
        rotationChannel(0, [0, 1], [axisAngle([0, 1, 0], 10), axisAngle([0, 1, 0], 80)]),
        rotationChannel(1, [0, 1], [axisAngle([1, 0, 0], 10), axisAngle([1, 0, 0], 40)]),
      ]);
      const target = axisAngle([0, 0, 1], 60);
      const upper = createClip(world, [rotationChannel(2, [0, 1], [target, target])]);
      const mask = world.allocSharedRef(
        'AnimationMask',
        defineAnimationMask([{ targetId: jointId(2), weight: 1 }]).unwrap(),
      );
      play(world, player, {
        clips: withLayer ? [base, upper] : [base],
        times: withLayer ? [0.4, 0] : [0.4],
        weights: withLayer ? [1, 0.5] : [1],
        layers: withLayer ? [0, 1] : [0],
        masks: withLayer ? [0, mask as unknown as number] : [0],
      });
      world.update(DT);
      results.push(joints.map((joint) => readLocal(world, joint).quat));
      if (withLayer) expectQuat(results[1]![2]!, axisAngle([0, 0, 1], 30), 1e-2);
    }
    expect(results[1]![0]).toEqual(results[0]![0]);
    expect(results[1]![1]).toEqual(results[0]![1]);
  });

  it('rejects layers without a rig and undeclared layer indices', async () => {
    const { world, player } = await spawnChain(2);
    const clip = createClip(world, [
      rotationChannel(
        0,
        [0, 1],
        [
          [0, 0, 0, 1],
          [0, 0, 0, 1],
        ],
      ),
    ]);
    play(world, player, { clips: [clip], layers: [1] });
    const unbound = world.update(DT);
    expect(unbound.ok).toBe(false);
    if (!unbound.ok) expect(errorCodes(unbound.error)).toContain('animation-player-slot-invalid');
    const second = await spawnChain(2);
    bindRig(second.world, second.player, {
      layers: [{ name: 'a', mode: 'override', space: 'local' }],
    }).unwrap();
    const clip2 = createClip(second.world, [
      rotationChannel(
        0,
        [0, 1],
        [
          [0, 0, 0, 1],
          [0, 0, 0, 1],
        ],
      ),
    ]);
    play(second.world, second.player, { clips: [clip2], layers: [2] });
    const undeclared = second.world.update(DT);
    expect(undeclared.ok).toBe(false);
    if (!undeclared.ok)
      expect(errorCodes(undeclared.error)).toContain('animation-player-slot-invalid');
  });
});

describe('graph add node uses the one additive rule', () => {
  for (const bound of [false, true]) {
    it(`adds the branch delta from time 0 (${bound ? 'rig' : 'unbound'} player)`, async () => {
      const { world, player, joints } = await spawnChain(2);
      if (bound) bindRig(world, player).unwrap();
      const pose = axisAngle([1, 0, 0], 30);
      const base = createClip(world, [
        rotationChannel(1, [0, 1], [pose, pose]),
        translationChannel(
          1,
          [0, 1],
          [
            [0, 1, 0],
            [0, 1, 0],
          ],
        ),
      ]);
      const additive = createClip(world, [
        rotationChannel(1, [0, 0.5], [axisAngle([0, 0, 1], 10), axisAngle([0, 0, 1], 50)]),
        translationChannel(
          1,
          [0, 0.5],
          [
            [0, 1, 0],
            [0, 1, 2],
          ],
        ),
      ]);
      const graph = defineAnimationGraph((b) => b.add(b.clip(base), [b.clip(additive, 0.5)]));
      if (!graph.ok) throw graph.error;
      const handle = runtimeAssetRegistry(world.assets).create(graph.value).unwrap();
      world
        .set(player, AnimationPlayer, {
          graph: handle,
          nodeTimes: [0, 0.5, 0],
          nodeSpeeds: [0, 0, 0],
          nodeWeights: [1, 1, 1],
        })
        .unwrap();
      world.update(DT);
      const local = readLocal(world, joints[1]!);
      // Averaging would give a 1/3 blend toward the additive clip; the additive rule
      // gives the base pose rotated by half the 40° delta.
      expectQuat(local.quat, multiply(axisAngle([0, 0, 1], 20), pose), 1e-3);
      expect(local.pos[2]).toBeCloseTo(1, 5);
    });
  }
});
