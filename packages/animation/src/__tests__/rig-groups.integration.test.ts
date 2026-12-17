// biome-ignore-all lint/style/noNonNullAssertion: fixture indices are in range by construction; a missing value must fail the test.
import type { World } from '@forgeax/engine-ecs';
import { describe, expect, it } from 'vitest';
import { AnimationPlayer } from '../animation-player';
import { bindRig, getRig, type Rig } from '../rig';
import {
  axisAngle,
  createClip,
  errorCodes,
  jointId,
  readLocal,
  rotationChannel,
  spawnChain,
  translationChannel,
} from './fixtures/synthetic-rig';

const DT = 1 / 60;
const JOINTS = 40;
const TAIL = Array.from({ length: 10 }, (_, k) => 30 + k);

/** A 40-joint chain with base, model-space override and model-space additive layers. */
async function layered(groups: boolean) {
  const { world, player, joints } = await spawnChain(JOINTS);
  bindRig(world, player, {
    layers: [
      { name: 'upper', mode: 'override', space: 'model' },
      { name: 'aim', mode: 'additive', space: 'model' },
    ],
    ...(groups ? { groups: [{ name: 'tail', roots: [jointId(30)] }] } : {}),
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
  const upper = createClip(
    world,
    all
      .slice(20)
      .map((j) => rotationChannel(j, [0, 2], [axisAngle([0, 0, 1], 5), axisAngle([0, 0, 1], 25)])),
    2,
  );
  const aim = createClip(
    world,
    all
      .slice(25)
      .map((j) => rotationChannel(j, [0, 2], [axisAngle([0, 1, 0], 0), axisAngle([0, 1, 0], 15)])),
    2,
  );
  world
    .set(player, AnimationPlayer, {
      clips: [base, upper, aim] as never,
      times: [0, 0, 0],
      weights: [1, 0.6, 0.5],
      speeds: [1, 1, 1],
      layers: [0, 1, 2],
    })
    .unwrap();
  return { world, player, joints, rig: getRig(world, player) as Rig };
}

function snapshot(rig: Rig, indices: readonly number[]): number[] {
  return indices.flatMap((j) => [
    ...rig.output.t.subarray(j * 3, j * 3 + 3),
    ...rig.output.r.subarray(j * 4, j * 4 + 4),
    ...rig.output.s.subarray(j * 3, j * 3 + 3),
  ]);
}

function step(world: World, frames: number): void {
  for (let i = 0; i < frames; i++) world.update(DT).unwrap();
}

describe('rig joint groups (scope G)', () => {
  it('holds a disabled group bitwise under base, override and additive layers', async () => {
    const held = await layered(true);
    const reference = await layered(false);
    step(held.world, 5);
    step(reference.world, 5);
    expect(held.rig.sampledJoints).toBe(JOINTS);
    held.rig.setGroupEnabled('tail', false).unwrap();
    expect(held.rig.sampledJoints).toBe(JOINTS - TAIL.length);
    const frozen = snapshot(held.rig, TAIL);
    const frozenLocal = TAIL.map((j) => readLocal(held.world, held.joints[j]!));
    const rest = Array.from({ length: 30 }, (_, j) => j);
    for (let i = 0; i < 40; i++) {
      step(held.world, 1);
      step(reference.world, 1);
      expect(snapshot(held.rig, TAIL)).toEqual(frozen);
      // Joints outside the group do not depend on it and match the ungrouped rig.
      expect(snapshot(held.rig, rest)).toEqual(snapshot(reference.rig, rest));
    }
    expect(TAIL.map((j) => readLocal(held.world, held.joints[j]!))).toEqual(frozenLocal);
    expect(snapshot(reference.rig, TAIL)).not.toEqual(frozen);

    held.rig.setGroupEnabled('tail', true).unwrap();
    expect(held.rig.sampledJoints).toBe(JOINTS);
    step(held.world, 1);
    step(reference.world, 1);
    expect(snapshot(held.rig, TAIL)).toEqual(snapshot(reference.rig, TAIL));
  });

  it('applies procedural stages to a held group without accumulating them', async () => {
    const { world, player, joints } = await spawnChain(JOINTS);
    bindRig(world, player, {
      groups: [{ name: 'tail', roots: [jointId(30)] }],
      lookAt: {
        chain: [
          { joint: jointId(36), weight: 1 },
          { joint: jointId(39), weight: 1 },
        ],
        forward: [0, 0, 1],
        yawLimit: 1.2,
        pitchLimit: 0.8,
      },
    }).unwrap();
    const rig = getRig(world, player)!;
    // Only the tail animates, so a held tail leaves the gaze a fixed problem to solve.
    const clip = createClip(
      world,
      TAIL.map((j) =>
        rotationChannel(j, [0, 2], [axisAngle([1, 0, 0], 0), axisAngle([1, 0, 0], 2)]),
      ),
      2,
    );
    world
      .set(player, AnimationPlayer, {
        clips: [clip] as never,
        times: [0],
        weights: [1],
        speeds: [1],
      })
      .unwrap();
    rig.setLookAtTarget({ position: [5, 39, 5] }).unwrap();
    step(world, 5);
    rig.setGroupEnabled('tail', false).unwrap();
    // Let the gaze spring settle on the held pose, then it must stay put.
    step(world, 120);
    const head = readLocal(world, joints[39]!).quat;
    const neck = readLocal(world, joints[36]!).quat;
    step(world, 30);
    const drift = (a: readonly number[], b: readonly number[]) =>
      Math.max(...a.map((value, i) => Math.abs(value - (b[i] as number))));
    expect(drift(readLocal(world, joints[39]!).quat, head)).toBeLessThan(1e-6);
    expect(drift(readLocal(world, joints[36]!).quat, neck)).toBeLessThan(1e-6);
    // The gaze still drives the held head: a new target turns it.
    rig.setLookAtTarget({ position: [-5, 39, 5] }).unwrap();
    step(world, 120);
    expect(drift(readLocal(world, joints[39]!).quat, head)).toBeGreaterThan(0.1);
  });

  it('rejects undeclared groups, unknown roots and duplicate names', async () => {
    const { world, player, rig } = await layered(true);
    const result = rig.setGroupEnabled('fingers', false);
    expect(result.ok).toBe(false);
    rig.dispose();
    const unknown = bindRig(world, player, { groups: [{ name: 'g', roots: ['missing'] }] });
    expect(unknown.ok ? [] : errorCodes(unknown.error)).toEqual(['animation-rig-invalid']);
    const twice = bindRig(world, player, {
      groups: [
        { name: 'g', roots: [jointId(1)] },
        { name: 'g', roots: [jointId(2)] },
      ],
    });
    expect(twice.ok ? [] : errorCodes(twice.error)).toEqual(['animation-rig-invalid']);
    const empty = bindRig(world, player, { groups: [{ name: 'g', roots: [] }] });
    expect(empty.ok ? [] : errorCodes(empty.error)).toEqual(['animation-rig-invalid']);
  });
});
