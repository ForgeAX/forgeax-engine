// biome-ignore-all lint/style/noNonNullAssertion: fixture indices are in range by construction; a missing value must fail the test.
// Steady-state rig stages must not allocate: count minor (scavenge) collections
// observed while each stage runs alone, with an empty-loop control phase.

// @ts-expect-error Node built-in types are provided by the Vitest runner.
import { constants, PerformanceObserver } from 'node:perf_hooks';
import { runtimeAssets } from '@forgeax/engine-assets-runtime/internal';
import type { AnimationClip } from '@forgeax/engine-types';
import { describe, expect, it } from 'vitest';
import { defineAnimationMask, resolveAnimationMask } from '../animation-mask';
import { AnimationPlayer } from '../animation-player';
import { bindRig, getRig, rigState } from '../rig';
import { commitRigPose, evaluateRigPose, type RigSlot } from '../rig-evaluate';
import {
  axisAngle,
  createClip,
  jointId,
  rotationChannel,
  spawnChain,
  translationChannel,
} from './fixtures/synthetic-rig';

const ITERATIONS = 100_000;

/** Minimum over three windows: a real allocation repeats, unrelated worker noise does not. */
async function countScavenges(run: () => void): Promise<number> {
  let least = Number.POSITIVE_INFINITY;
  for (let attempt = 0; attempt < 3 && least > 0; attempt++)
    least = Math.min(least, await countScavengesOnce(run));
  return least;
}

async function countScavengesOnce(run: () => void): Promise<number> {
  let scavenges = 0;
  const observer = new PerformanceObserver((list: { getEntries(): unknown[] }) => {
    for (const entry of list.getEntries()) {
      const detail = (entry as unknown as { detail?: { kind?: number } }).detail;
      if (detail?.kind === constants.NODE_PERFORMANCE_GC_MINOR) scavenges += 1;
    }
  });
  observer.observe({ entryTypes: ['gc'] });
  run();
  await new Promise((resolve) => setTimeout(resolve, 20));
  observer.disconnect();
  return scavenges;
}

describe('rig stage allocation (scope A acceptance)', () => {
  it('evaluates base, layers and an unchanged commit without scavenges', async () => {
    const joints = 65;
    const { world, player } = await spawnChain(joints);
    bindRig(world, player, {
      layers: [
        { name: 'upper', mode: 'override', space: 'model' },
        { name: 'aim', mode: 'additive', space: 'model' },
      ],
      limbs: [
        {
          name: 'arm',
          upper: jointId(40),
          lower: jointId(41),
          end: jointId(42),
          hingeAxis: [1, 0, 0],
        },
      ],
      feet: [{ name: 'foot', limb: 'arm' }],
      groups: [{ name: 'tip', roots: [jointId(55)] }],
      pelvis: jointId(39),
      lookAt: {
        chain: [
          { joint: jointId(58), weight: 1 },
          { joint: jointId(61), weight: 1 },
          { joint: jointId(64), weight: 2 },
        ],
        forward: [0, 0, 1],
        yawLimit: 1,
        pitchLimit: 0.6,
      },
    }).unwrap();
    world.update(1 / 60);
    const rig = rigState(world, player)!;
    const channels = Array.from({ length: joints }, (_, j) => [
      rotationChannel(
        j,
        [0, 0.5, 1],
        [axisAngle([1, 0, 0], 0), axisAngle([1, 0, 1], 40), axisAngle([0, 1, 0], 10)],
      ),
      translationChannel(
        j,
        [0, 1],
        [
          [0, 1, 0],
          [0, 1.1, 0],
        ],
      ),
    ]).flat();
    const resolve = (handle: number) =>
      runtimeAssets(world.assets).resolveAsset<AnimationClip>(handle).unwrap() as AnimationClip;
    const walk = resolve(createClip(world, channels));
    const upper = resolve(createClip(world, channels.slice(0, 40)));
    const aim = resolve(createClip(world, channels.slice(20, 60)));
    const maskHandle = world.allocSharedRef(
      'AnimationMask',
      defineAnimationMask(
        Array.from({ length: 30 }, (_, j) => ({ targetId: jointId(j + 20), weight: 1 })),
      ).unwrap(),
    );
    const mask = resolveAnimationMask(world, maskHandle as unknown as number);
    const slots: { -readonly [K in keyof RigSlot]: RigSlot[K] }[] = [
      {
        clip: walk,
        clipHandleRaw: 1,
        time: 0.1,
        weight: 1,
        mask: undefined,
        layer: 0,
        additive: false,
      },
      { clip: upper, clipHandleRaw: 2, time: 0.2, weight: 0.7, mask, layer: 1, additive: false },
      {
        clip: aim,
        clipHandleRaw: 3,
        time: 0.3,
        weight: 0.5,
        mask: undefined,
        layer: 2,
        additive: false,
      },
    ];
    const missing = () => {};
    const time = new Float64Array(1);
    const step = () => {
      time[0] = ((time[0] as number) + 0.0007) % 1;
      for (const slot of slots) slot.time = time[0] as number;
    };
    // Warm caches and type feedback.
    for (let i = 0; i < 2000; i++) {
      step();
      evaluateRigPose(world, rig, slots, undefined, missing, 1 / 60);
    }
    commitRigPose(world, rig);

    const sink = new Float64Array(1);
    const control = await countScavenges(() => {
      for (let i = 0; i < ITERATIONS; i++) sink[0] = (sink[0] as number) + i;
    });
    const evaluate = await countScavenges(() => {
      for (let i = 0; i < ITERATIONS; i++) {
        step();
        evaluateRigPose(world, rig, slots, undefined, missing, 1 / 60);
      }
    });
    // A new transition every 90 steps keeps one always starting or decaying.
    const transition = await countScavenges(() => {
      for (let i = 0; i < ITERATIONS; i++) {
        step();
        if (i % 90 === 0) rig.transitionState.pending = 0.5;
        evaluateRigPose(world, rig, slots, undefined, missing, 1 / 60);
      }
    });
    // Moving IK and gaze targets: the procedural stage runs and its spring never settles.
    const handle = getRig(world, player)!;
    const ikTarget: [number, number, number] = [0.5, 41, 0.5];
    const gazeTarget: [number, number, number] = [3, 64, 10];
    const limbRequest = { position: ikTarget, weight: 0.8 };
    const gazeRequest = { position: gazeTarget };
    const procedural = await countScavenges(() => {
      for (let i = 0; i < ITERATIONS; i++) {
        step();
        if (i % 50 === 0) {
          ikTarget[0] = Math.sin(i) * 0.8;
          gazeTarget[0] = Math.cos(i) * 8;
          handle.setLimbTarget('arm', limbRequest);
          handle.setLookAtTarget(gazeRequest);
        }
        evaluateRigPose(world, rig, slots, undefined, missing, 1 / 60);
      }
    });
    // Foot placement with the lock on. An unbounded lock speed plants the foot whenever
    // it is low; overextension then releases it within a few steps, so plant, hold and
    // release (each release starts a transition) cycle while the pelvis spring moves.
    handle.setLimbTarget('arm', undefined);
    const ground = {
      cast(ray: Float64Array, hit: Float64Array): boolean {
        hit[0] = (ray[6] as number) * (0.45 + 0.1 * Math.sin(ray[0] as number));
        hit[1] = 0;
        hit[2] = 1;
        hit[3] = 0;
        return true;
      },
    };
    handle.setFootPlacement({ ground, lockSpeed: 1e6 }).unwrap();
    for (let i = 0; i < 2000; i++) {
      step();
      evaluateRigPose(world, rig, slots, undefined, missing, 1 / 60);
    }
    let toggles = 0;
    const feet = await countScavenges(() => {
      for (let i = 0; i < ITERATIONS; i++) {
        step();
        const locked = rig.feetState[0];
        evaluateRigPose(world, rig, slots, undefined, missing, 1 / 60);
        if (rig.feetState[0] !== locked) toggles += 1;
      }
    });
    expect(toggles).toBeGreaterThan(ITERATIONS / 10);
    // A held group: its joints skip sampling and replay their recorded pose.
    handle.setGroupEnabled('tip', false).unwrap();
    const held = await countScavenges(() => {
      for (let i = 0; i < ITERATIONS; i++) {
        step();
        evaluateRigPose(world, rig, slots, undefined, missing, 1 / 60);
      }
    });
    expect(handle.sampledJoints).toBe(55);
    const commit = await countScavenges(() => {
      for (let i = 0; i < ITERATIONS / 10; i++)
        sink[0] = (sink[0] as number) + commitRigPose(world, rig);
    });
    expect({ control, evaluate, transition, procedural, feet, held, commit }).toEqual({
      control: 0,
      evaluate: 0,
      transition: 0,
      procedural: 0,
      feet: 0,
      held: 0,
      commit: 0,
    });
    expect(world.hasComponent(player, AnimationPlayer)).toBe(true);
  }, 60_000);
});
