// biome-ignore-all lint/style/noNonNullAssertion: fixture indices are in range by construction; a missing value must fail the test.
// Scope J of the character animation design: visibility tiers gate rig evaluation while
// stage 0 (clocks) keeps running, so a character that returns to view shows the pose it
// would have had.
import type { EntityHandle, World } from '@forgeax/engine-ecs';
import { describe, expect, it } from 'vitest';
import {
  ANIMATION_TIER_HIDDEN,
  ANIMATION_TIER_SHADOW,
  AnimationLod,
  animationLodStats,
  requestAnimationLodRefresh,
  selectAnimationTier,
} from '../animation-lod';
import { AnimationPlayer } from '../animation-player';
import { bindRig, getRig, type Rig } from '../rig';
import {
  axisAngle,
  createClip,
  jointId,
  readLocal,
  rotationChannel,
  spawnChain,
  translationChannel,
} from './fixtures/synthetic-rig';

const DT = 1 / 60;
const JOINTS = 24;
const HAND = Array.from({ length: 4 }, (_, k) => 20 + k);

/** A 24-joint chain with a base and a model-space additive layer; joints 20+ form 'hand'. */
async function character(lod: boolean) {
  const { world, player, joints } = await spawnChain(JOINTS);
  bindRig(world, player, {
    layers: [{ name: 'aim', mode: 'additive', space: 'model' }],
    groups: [{ name: 'hand', roots: [jointId(20)], heldFromTier: 1 }],
  }).unwrap();
  const all = Array.from({ length: JOINTS }, (_, j) => j);
  const base = createClip(
    world,
    all.flatMap((j) => [
      rotationChannel(
        j,
        [0, 1, 2],
        [axisAngle([1, 0, 0], 0), axisAngle([1, 0, 1], 30), axisAngle([0, 1, 0], 10)],
      ),
      translationChannel(
        j,
        [0, 2],
        [
          [0, 1, 0],
          [0.1, 1.1, 0],
        ],
      ),
    ]),
    2,
  );
  const aim = createClip(
    world,
    all
      .slice(12)
      .map((j) => rotationChannel(j, [0, 2], [axisAngle([0, 1, 0], 0), axisAngle([0, 1, 0], 15)])),
    2,
  );
  world
    .set(player, AnimationPlayer, {
      clips: [base, aim] as never,
      times: [0, 0],
      weights: [1, 0.5],
      speeds: [1, 1],
      layers: [0, 1],
    })
    .unwrap();
  if (lod) world.addComponent(player, { component: AnimationLod, data: {} }).unwrap();
  return { world, player, joints, rig: getRig(world, player) as Rig };
}

function see(world: World, player: EntityHandle, screenFraction: number, shadowVisible = false) {
  world.set(player, AnimationLod, { screenFraction, shadowVisible }).unwrap();
}

function pose(rig: Rig): number[] {
  return [...rig.output.t, ...rig.output.r, ...rig.output.s];
}

function locals(world: World, joints: readonly EntityHandle[]) {
  return joints.map((joint) => readLocal(world, joint));
}

function times(world: World, player: EntityHandle): number[] {
  return [...(world.get(player, AnimationPlayer).unwrap().times as Float64Array)];
}

describe('selectAnimationTier', () => {
  it('maps screen fractions to tiers with a band around each threshold', () => {
    expect(selectAnimationTier(0.5, false, 0, [], 0.1)).toBe(0);
    expect(selectAnimationTier(0.1, false, 0, [], 0.1)).toBe(1);
    expect(selectAnimationTier(0.03, false, 0, [], 0.1)).toBe(2);
    expect(selectAnimationTier(0.01, false, 0, [], 0.1)).toBe(3);
    expect(selectAnimationTier(0, true, 0, [], 0.1)).toBe(ANIMATION_TIER_SHADOW);
    expect(selectAnimationTier(0, false, 0, [], 0.1)).toBe(ANIMATION_TIER_HIDDEN);
    // Just under 0.25 keeps tier 0 until it leaves the 10% band, and back.
    expect(selectAnimationTier(0.24, false, 0, [], 0.1)).toBe(0);
    expect(selectAnimationTier(0.22, false, 0, [], 0.1)).toBe(1);
    expect(selectAnimationTier(0.26, false, 1, [], 0.1)).toBe(1);
    expect(selectAnimationTier(0.28, false, 1, [], 0.1)).toBe(0);
    expect(selectAnimationTier(0.5, false, 0, [0.6, 0.4, 0.2], 0)).toBe(1);
  });
});

describe('AnimationLod gating (scope J)', () => {
  it('evaluates each tier at its rate over 600 frames', async () => {
    const cases: [number, boolean, number][] = [
      [0.5, false, 600],
      [0.1, false, 300],
      [0.03, false, 150],
      [0.01, false, 75],
      [0, true, 150],
      [0, false, 0],
    ];
    for (const [fraction, shadow, expected] of cases) {
      const { world, player } = await character(true);
      see(world, player, fraction, shadow);
      // The first update moves off tier 0; count the following 600.
      world.update(DT).unwrap();
      let evaluated = 0;
      for (let i = 0; i < 600; i++) {
        world.update(DT).unwrap();
        evaluated += animationLodStats(world).evaluated;
      }
      expect({ fraction, shadow, evaluated }).toEqual({ fraction, shadow, evaluated: expected });
    }
  });

  it('writes no joint while hidden, keeps clocks exact, and re-enters on the reference pose', async () => {
    const lod = await character(true);
    const reference = await character(false);
    for (let i = 0; i < 10; i++) {
      lod.world.update(DT).unwrap();
      reference.world.update(DT).unwrap();
    }
    see(lod.world, lod.player, 0);
    lod.world.update(DT).unwrap();
    reference.world.update(DT).unwrap();
    const frozen = locals(lod.world, lod.joints);
    for (let i = 0; i < 200; i++) {
      lod.world.update(DT).unwrap();
      reference.world.update(DT).unwrap();
      expect(animationLodStats(lod.world).evaluated).toBe(0);
    }
    expect(locals(lod.world, lod.joints)).toEqual(frozen);
    expect(times(lod.world, lod.player)).toEqual(times(reference.world, reference.player));
    expect(lod.world.get(lod.player, AnimationLod).unwrap().tier).toBe(ANIMATION_TIER_HIDDEN);
    // Back in view: the first update evaluates and matches the always-evaluated rig.
    see(lod.world, lod.player, 0.5);
    lod.world.update(DT).unwrap();
    reference.world.update(DT).unwrap();
    expect(animationLodStats(lod.world).evaluated).toBe(1);
    expect(pose(lod.rig)).toEqual(pose(reference.rig));
    expect(locals(lod.world, lod.joints)).toEqual(locals(reference.world, reference.joints));
  });

  it('samples every other frame at tier 1, on the reference pose, and holds detail groups', async () => {
    const lod = await character(true);
    const reference = await character(false);
    see(lod.world, lod.player, 0.1);
    let evaluations = 0;
    for (let i = 0; i < 40; i++) {
      lod.world.update(DT).unwrap();
      reference.world.update(DT).unwrap();
      if (animationLodStats(lod.world).evaluated === 0) continue;
      evaluations += 1;
      const body = Array.from({ length: 20 }, (_, j) => j);
      expect(body.map((j) => readLocal(lod.world, lod.joints[j]!))).toEqual(
        body.map((j) => readLocal(reference.world, reference.joints[j]!)),
      );
    }
    expect(evaluations).toBe(20);
    expect(lod.rig.sampledJoints).toBe(JOINTS - HAND.length);
    const held = HAND.map((j) => readLocal(lod.world, lod.joints[j]!));
    for (let i = 0; i < 6; i++) lod.world.update(DT).unwrap();
    expect(HAND.map((j) => readLocal(lod.world, lod.joints[j]!))).toEqual(held);
    see(lod.world, lod.player, 0.5);
    lod.world.update(DT).unwrap();
    expect(lod.rig.sampledJoints).toBe(JOINTS);
  });

  it('runs the base layer only at tier 3 and for shadow-only characters', async () => {
    for (const [fraction, shadow] of [
      [0.01, false],
      [0, true],
    ] as const) {
      const lod = await character(true);
      const baseOnly = await character(false);
      // The reference plays the same clocks with the additive layer at weight 0.
      baseOnly.world.set(baseOnly.player, AnimationPlayer, { weights: [1, 0] }).unwrap();
      see(lod.world, lod.player, fraction, shadow);
      let compared = 0;
      for (let i = 0; i < 32; i++) {
        lod.world.update(DT).unwrap();
        baseOnly.world.update(DT).unwrap();
        if (i === 0 || animationLodStats(lod.world).evaluated === 0) continue;
        compared += 1;
        // The hand group is held from tier 1, so compare the body joints.
        expect(locals(lod.world, lod.joints.slice(0, 20))).toEqual(
          locals(baseOnly.world, baseOnly.joints.slice(0, 20)),
        );
      }
      expect(compared).toBeGreaterThan(2);
    }
  });

  it('evaluates every gated rig at full detail on the update after a refresh request', async () => {
    const lod = await character(true);
    const reference = await character(false);
    see(lod.world, lod.player, 0);
    for (let i = 0; i < 30; i++) {
      lod.world.update(DT).unwrap();
      reference.world.update(DT).unwrap();
    }
    requestAnimationLodRefresh(lod.world);
    lod.world.update(DT).unwrap();
    reference.world.update(DT).unwrap();
    expect(animationLodStats(lod.world).evaluated).toBe(1);
    expect(locals(lod.world, lod.joints)).toEqual(locals(reference.world, reference.joints));
    lod.world.update(DT).unwrap();
    expect(animationLodStats(lod.world).evaluated).toBe(0);
  });
});
