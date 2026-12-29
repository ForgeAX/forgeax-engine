import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { createWorldContext, type EntityHandle, World } from '@forgeax/engine-ecs';
import { worldRead } from '@forgeax/engine-ecs/world-read';
import { ChildOf, Name, Transform } from '@forgeax/engine-scene';
import type {
  AnimationChannel,
  AnimationClip,
  AnimationSampler,
  AnimationTargetIdValue,
  AssetHandle,
} from '@forgeax/engine-types';
import { describe, expect, it } from 'vitest';
import { AnimationPlayer } from '../animation-player';
import { AnimationTargetId, bindAnimationTargets } from '../animation-target';
import { advanceSampleTime, sampleTime } from '../playback-interval';
import { animationPlugin } from '../plugin';
import { bindRig } from '../rig';
import { sampleChannel, sampleChannelAt } from '../sample-channel';
import { advanceAnimationPlayer } from '../systems/advance-animation-player';
import { deriveAnimationTargetId } from '../target-id';

function referenceSlerp(
  p: readonly [number, number, number, number],
  q: readonly [number, number, number, number],
  alpha: number,
): [number, number, number, number] {
  let [nx, ny, nz, nw] = q;
  let dot = p[0] * nx + p[1] * ny + p[2] * nz + p[3] * nw;
  if (dot < 0) {
    nx = -nx;
    ny = -ny;
    nz = -nz;
    nw = -nw;
    dot = -dot;
  }
  if (dot > 0.9995) {
    const lx = p[0] + alpha * (nx - p[0]);
    const ly = p[1] + alpha * (ny - p[1]);
    const lz = p[2] + alpha * (nz - p[2]);
    const lw = p[3] + alpha * (nw - p[3]);
    const len = Math.sqrt(lx * lx + ly * ly + lz * lz + lw * lw);
    return len > 0 ? [lx / len, ly / len, lz / len, lw / len] : [0, 0, 0, 1];
  }
  const theta = Math.acos(dot);
  const sinTheta = Math.sin(theta);
  const sa = Math.sin((1 - alpha) * theta) / sinTheta;
  const sb = Math.sin(alpha * theta) / sinTheta;
  return [p[0] * sa + nx * sb, p[1] * sa + ny * sb, p[2] * sa + nz * sb, p[3] * sa + nw * sb];
}

function axisAngleQuat(
  ax: number,
  ay: number,
  az: number,
  angle: number,
): [number, number, number, number] {
  const len = Math.hypot(ax, ay, az);
  const s = Math.sin(angle * 0.5) / len;
  return [ax * s, ay * s, az * s, Math.cos(angle * 0.5)];
}

function quatOf(values: ArrayLike<number>): [number, number, number, number] {
  if (values.length !== 4) throw new Error(`expected quaternion of length 4, got ${values.length}`);
  const x = values[0];
  const y = values[1];
  const z = values[2];
  const w = values[3];
  if (x === undefined || y === undefined || z === undefined || w === undefined) {
    throw new Error('quaternion element is undefined');
  }
  return [x, y, z, w];
}

async function spawnPlayerWithJoints(
  world: World,
  clips: readonly AssetHandle<'animation-clip'>[],
  weights: readonly number[],
  speeds: readonly number[],
  times: readonly number[],
  jointIds: readonly AnimationTargetIdValue[],
  paused = false,
  initialPos: readonly [number, number, number] = [0, 0, 0],
): Promise<{ player: EntityHandle; joints: EntityHandle[] }> {
  const player = world
    .spawn(
      { component: Transform, data: {} },
      { component: Name, data: { value: 'Root' } },
      {
        component: AnimationPlayer,
        data: {
          clips: [...clips],
          times: [...times],
          weights: [...weights],
          speeds: [...speeds],
          paused,
        },
      },
    )
    .unwrap();
  const joints = jointIds.map((id, i) =>
    world
      .spawn(
        { component: Transform, data: { pos: [...initialPos] } },
        { component: Name, data: { value: `J${i}` } },
        { component: ChildOf, data: { parent: player } },
        { component: AnimationTargetId, data: { value: id } },
      )
      .unwrap(),
  );
  bindAnimationTargets(world, player, joints).unwrap();
  return { player, joints };
}

describe('animation playback allocation optimization invariants', () => {
  it('matches reference slerp across dot thresholds, antipodal keys, and short-array fallback', () => {
    const p = axisAngleQuat(0, 1, 0, 0);
    const angles = [0, 0.001, 0.063245, Math.acos(0.9995) * 2, 0.25, Math.PI * 0.5, Math.PI * 0.99];
    const out: number[] = [];
    const clock = new Float64Array(1);
    for (const angle of angles) {
      for (const flip of [1, -1] as const) {
        const qBase = axisAngleQuat(1, 2, 3, angle);
        const q: [number, number, number, number] = [
          qBase[0] * flip,
          qBase[1] * flip,
          qBase[2] * flip,
          qBase[3] * flip,
        ];
        const sampler: AnimationSampler = {
          input: new Float32Array([0, 1]),
          output: new Float32Array([...p, ...q]),
          interpolation: 'LINEAR',
        };
        for (const alpha of [0.1, 0.37, 0.5, 0.83]) {
          clock[0] = alpha;
          const got = sampleChannelAt(sampler, clock, 'rotation', out);
          expect(got).toBe(out);
          expect(out).toHaveLength(4);
          const expected = referenceSlerp(
            [
              sampler.output[0] as number,
              sampler.output[1] as number,
              sampler.output[2] as number,
              sampler.output[3] as number,
            ],
            [
              sampler.output[4] as number,
              sampler.output[5] as number,
              sampler.output[6] as number,
              sampler.output[7] as number,
            ],
            alpha,
          );
          for (let i = 0; i < 4; i++) expect(out[i]).toBeCloseTo(expected[i] as number, 12);
        }
      }
    }

    // Alternating lengths on one caller-owned destination and short-key fallback.
    const posSampler: AnimationSampler = {
      input: new Float32Array([0, 1]),
      output: new Float32Array([1, 2, 3, 5, 6, 7]),
      interpolation: 'LINEAR',
    };
    const shortRot: AnimationSampler = {
      input: new Float32Array([0, 1]),
      output: new Float32Array([0, 0, 0, 0, 1, 0]),
      interpolation: 'LINEAR',
    };
    expect(sampleChannel(posSampler, 0.5, 'translation', out)).toEqual([3, 4, 5]);
    expect(sampleChannel(shortRot, 0.5, 'rotation', out)).toEqual([
      0,
      0.5 / Math.sqrt(1.25),
      0,
      1 / Math.sqrt(1.25),
    ]);
    expect(sampleChannel(posSampler, 0.25, 'scale', out)).toEqual([2, 3, 4]);
  });

  it('handles weight=1, extreme weights, antipodal blend, -0, NaN, and unchanged transforms', async () => {
    const assets = new AssetRegistry();
    const world = new World({ assets });
    const ctx = await createWorldContext(world, [animationPlugin()]);
    try {
      const id = deriveAnimationTargetId(['Root', 'J0']);
      const qA = axisAngleQuat(0, 1, 0, 0.8);
      const qB = axisAngleQuat(0, 1, 0, 0.8);
      const makeClip = (
        pos: [number, number, number],
        quat: [number, number, number, number],
        scale: [number, number, number],
      ): AssetHandle<'animation-clip'> => {
        const clip: AnimationClip = {
          kind: 'animation-clip',
          duration: 1,
          channels: [
            {
              targetId: id,
              property: 'translation',
              sampler: {
                input: new Float32Array([0, 1]),
                output: new Float32Array([...pos, ...pos]),
                interpolation: 'LINEAR',
              },
            },
            {
              targetId: id,
              property: 'rotation',
              sampler: {
                input: new Float32Array([0, 1]),
                output: new Float32Array([...quat, ...quat]),
                interpolation: 'LINEAR',
              },
            },
            {
              targetId: id,
              property: 'scale',
              sampler: {
                input: new Float32Array([0, 1]),
                output: new Float32Array([...scale, ...scale]),
                interpolation: 'LINEAR',
              },
            },
          ],
        };
        return assets.create(clip).unwrap();
      };

      // Stored -0 vs written +0 must be treated as changed and bump Transform's change epoch.
      const posZeroAsset = assets
        .create({
          kind: 'animation-clip',
          duration: 1,
          channels: [
            {
              targetId: id,
              property: 'translation',
              sampler: {
                input: new Float32Array([0, 1]),
                output: new Float32Array([0, 0, 0, 0, 0, 0]),
                interpolation: 'LINEAR',
              },
            },
            {
              targetId: id,
              property: 'rotation',
              sampler: {
                input: new Float32Array([0, 1]),
                output: new Float32Array([...qA, ...qA]),
                interpolation: 'LINEAR',
              },
            },
          ],
        })
        .unwrap();
      const pNeg = await spawnPlayerWithJoints(
        world,
        [posZeroAsset],
        [1],
        [1],
        [0],
        [id],
        false,
        [-0, 0, 0],
      );
      const negJoint = pNeg.joints[0] as EntityHandle;
      expect(Object.is(world.get(negJoint, Transform).unwrap().pos[0], -0)).toBe(true);
      const negEpoch0 = world[worldRead].getChangedEpoch(negJoint, Transform);
      advanceAnimationPlayer(world, 0.1);
      expect(world[worldRead].getChangedEpoch(negJoint, Transform)).toBeGreaterThan(negEpoch0);
      const trNeg = world.get(negJoint, Transform).unwrap();
      expect(Object.is(trNeg.pos[0], 0)).toBe(true);
      expect(trNeg.quat[0]).toBeCloseTo(Math.fround(qA[0]), 6);
      expect(trNeg.quat[3]).toBeCloseTo(Math.fround(qA[3]), 6);

      // Large finite Float32 quaternion components * large Float32 weight (1e30 * 1e35 = 1e65)
      // normalize cleanly to unit length. (Float32 inputs cannot overflow Float64 lenSq.)
      const scaleUp = 1e30;
      const hugeClipA = assets
        .create({
          kind: 'animation-clip',
          duration: 1,
          channels: [
            {
              targetId: id,
              property: 'rotation',
              sampler: {
                input: new Float32Array([0, 1]),
                output: new Float32Array([
                  0,
                  qA[1] * scaleUp,
                  0,
                  qA[3] * scaleUp,
                  0,
                  qA[1] * scaleUp,
                  0,
                  qA[3] * scaleUp,
                ]),
                interpolation: 'STEP',
              },
            },
          ],
        })
        .unwrap();
      const hugeClipB = assets
        .create({
          kind: 'animation-clip',
          duration: 1,
          channels: [
            {
              targetId: id,
              property: 'rotation',
              sampler: {
                input: new Float32Array([0, 1]),
                output: new Float32Array([
                  0,
                  -qB[1] * scaleUp,
                  0,
                  -qB[3] * scaleUp,
                  0,
                  -qB[1] * scaleUp,
                  0,
                  -qB[3] * scaleUp,
                ]),
                interpolation: 'STEP',
              },
            },
          ],
        })
        .unwrap();
      // Check antipodal blend with regular weights AND large-magnitude Float32 normalization.
      const clipA = makeClip([2, 3, 4], qA, [1.5, 2, 2.5]);
      const clipB = makeClip([2, 3, 4], [-qB[0], -qB[1], -qB[2], -qB[3]], [1.5, 2, 2.5]);
      const pBlend = await spawnPlayerWithJoints(
        world,
        [clipA, clipB],
        [0.5, 0.5],
        [1, 1],
        [0, 0],
        [id],
      );
      advanceAnimationPlayer(world, 0.05);
      const blendQuat = quatOf(
        world.get(pBlend.joints[0] as EntityHandle, Transform).unwrap().quat,
      );
      expect(Math.hypot(blendQuat[0], blendQuat[1], blendQuat[2], blendQuat[3])).toBeCloseTo(1, 5);
      expect(Math.abs(blendQuat[1])).toBeCloseTo(Math.abs(qA[1]), 5);
      expect(Math.abs(blendQuat[3])).toBeCloseTo(Math.abs(qA[3]), 5);
      world.despawn(pBlend.joints[0] as EntityHandle);
      world.despawn(pBlend.player);

      const pHuge = await spawnPlayerWithJoints(
        world,
        [hugeClipA, hugeClipB],
        [1e35, 1e35],
        [1, 1],
        [0, 0],
        [id],
      );
      advanceAnimationPlayer(world, 0.05);
      const hugeQuat = quatOf(world.get(pHuge.joints[0] as EntityHandle, Transform).unwrap().quat);
      expect(Number.isFinite(hugeQuat[1])).toBe(true);
      expect(Math.hypot(hugeQuat[0], hugeQuat[1], hugeQuat[2], hugeQuat[3])).toBeCloseTo(1, 5);
      expect(Math.abs(hugeQuat[1])).toBeCloseTo(Math.abs(qA[1]), 5);
      expect(Math.abs(hugeQuat[3])).toBeCloseTo(Math.abs(qA[3]), 5);
      world.despawn(pHuge.joints[0] as EntityHandle);
      world.despawn(pHuge.player);
      // Remove neg-zero player before NaN check.
      world.despawn(pNeg.joints[0] as EntityHandle);
      world.despawn(pNeg.player);

      const nanClip = makeClip([Number.NaN, 1, 2], qA, [1, 1, 1]);
      const pNan = await spawnPlayerWithJoints(world, [nanClip], [1], [1], [0], [id]);
      advanceAnimationPlayer(world, 0.1);
      expect(
        Number.isNaN(world.get(pNan.joints[0] as EntityHandle, Transform).unwrap().pos[0]),
      ).toBe(true);
    } finally {
      await ctx.fiber.dispose();
    }
  });

  it('isolates heterogeneous clip counts, rigs with inactive slots, and error recovery', async () => {
    const assets = new AssetRegistry();
    const world = new World({ assets });
    const ctx = await createWorldContext(world, [animationPlugin()]);
    try {
      const ids = [
        deriveAnimationTargetId(['Root', 'J0']),
        deriveAnimationTargetId(['Root', 'J1']),
      ];
      const makeMoveClip = (x: number, angle: number): AssetHandle<'animation-clip'> => {
        const channels: AnimationChannel[] = ids.flatMap((targetId): AnimationChannel[] => [
          {
            targetId,
            property: 'translation',
            sampler: {
              input: new Float32Array([0, 1]),
              output: new Float32Array([x, 0, 0, x + 1, 0, 0]),
              interpolation: 'LINEAR',
            },
          },
          {
            targetId,
            property: 'rotation',
            sampler: {
              input: new Float32Array([0, 1]),
              output: new Float32Array([
                ...axisAngleQuat(0, 1, 0, angle),
                ...axisAngleQuat(0, 1, 0, angle),
              ]),
              interpolation: 'LINEAR',
            },
          },
        ]);
        return assets.create({ kind: 'animation-clip', duration: 1, channels }).unwrap();
      };

      const c0 = makeMoveClip(10, 0.2);
      const c1 = makeMoveClip(20, 0.4);
      const c2 = makeMoveClip(30, 0.6);

      // Larger player runs first, then smaller player, then rig with zero-weight slots.
      const large = await spawnPlayerWithJoints(
        world,
        [c0, c1, c2],
        [0.5, 0.25, 0.25],
        [1, 1, 1],
        [0, 0, 0],
        ids,
      );
      const small = await spawnPlayerWithJoints(
        world,
        [c0],
        [1],
        [1],
        [0],
        [ids[0] as AnimationTargetIdValue],
      );
      const rigPlayer = await spawnPlayerWithJoints(
        world,
        [c0, c1, c2],
        [1, 0, 0],
        [1, 1, 1],
        [0, 0, 0],
        ids,
      );
      bindRig(world, rigPlayer.player, {}).unwrap();

      advanceAnimationPlayer(world, 0.5);
      // large: (10.5*0.5 + 20.5*0.25 + 30.5*0.25) = 18.0
      expect(world.get(large.joints[0] as EntityHandle, Transform).unwrap().pos[0]).toBeCloseTo(
        18,
        5,
      );
      // small: c0 at t=0.5 -> 10.5 (no bleed from c1/c2)
      expect(world.get(small.joints[0] as EntityHandle, Transform).unwrap().pos[0]).toBeCloseTo(
        10.5,
        5,
      );
      // rigPlayer: only c0 is active (weight=1, c1/c2 weight=0) -> 10.5 (no trailing stale slots)
      expect(world.get(rigPlayer.joints[0] as EntityHandle, Transform).unwrap().pos[0]).toBeCloseTo(
        10.5,
        5,
      );

      // Error on slot 1 after slot 0 populated must still clear scratch for subsequent frames.
      const brokenClip = assets
        .create({ kind: 'animation-clip', duration: -1, channels: [] })
        .unwrap();
      const broken = await spawnPlayerWithJoints(
        world,
        [c0, brokenClip],
        [1, 1],
        [1, 1],
        [0, 0],
        [ids[0] as AnimationTargetIdValue],
      );
      expect(() => advanceAnimationPlayer(world, 0.1)).toThrow();
      world.despawn(broken.joints[0] as EntityHandle);
      world.despawn(broken.player);
      advanceAnimationPlayer(world, 0.25);
      expect(world.get(small.joints[0] as EntityHandle, Transform).unwrap().pos[0]).toBeCloseTo(
        10.85,
        5,
      );
    } finally {
      await ctx.fiber.dispose();
    }
  });

  it('preserves playback-interval boundary clamping and decimal-step wrapping', () => {
    expect(advanceSampleTime(0, 0, 0.25, 1, false)).toBe(0.25);
    expect(advanceSampleTime(0, 0.9, 0.5, 1, false)).toBe(1);
    expect(advanceSampleTime(0, 0.1, -0.5, 1, false)).toBe(0);
    expect(advanceSampleTime(0, 1, 0, 1, true)).toBe(0);
    let t = 0;
    for (let i = 0; i < 10; i++) t = advanceSampleTime(0, t, 0.1, 1, true);
    expect(t).toBe(0);
    expect(sampleTime(1, 1, false)).toBe(1);
    expect(sampleTime(0, 1, true)).toBe(0);
  });

  it('keeps setArrayRange change epochs, Infinity, and tiny Float32 quat normalization exact', async () => {
    const assets = new AssetRegistry();
    const world = new World({ assets });
    const ctx = await createWorldContext(world, [animationPlugin()]);
    try {
      const id = deriveAnimationTargetId(['Root', 'J0']);
      const qA = axisAngleQuat(0, 1, 0, 0.8);
      // Small finite Float32 quaternion components * small Float32 weight (1e-35 * 1e-20 = 1e-55)
      // normalize cleanly to unit length. (Float32 inputs cannot underflow Float64 lenSq to 0.)
      const scaleDown = 1e-35;
      const clip = assets
        .create({
          kind: 'animation-clip',
          duration: 1,
          channels: [
            {
              targetId: id,
              property: 'translation',
              sampler: {
                input: new Float32Array([0, 1]),
                output: new Float32Array([
                  Number.POSITIVE_INFINITY,
                  Number.NEGATIVE_INFINITY,
                  2,
                  Number.POSITIVE_INFINITY,
                  Number.NEGATIVE_INFINITY,
                  2,
                ]),
                interpolation: 'STEP',
              },
            },
            {
              targetId: id,
              property: 'rotation',
              sampler: {
                input: new Float32Array([0, 1]),
                output: new Float32Array([
                  0,
                  qA[1] * scaleDown,
                  0,
                  qA[3] * scaleDown,
                  0,
                  qA[1] * scaleDown,
                  0,
                  qA[3] * scaleDown,
                ]),
                interpolation: 'STEP',
              },
            },
          ],
        })
        .unwrap();
      const { joints } = await spawnPlayerWithJoints(world, [clip], [1e-20], [1], [0], [id]);
      const joint = joints[0] as EntityHandle;
      const epoch0 = world[worldRead].getChangedEpoch(joint, Transform);

      advanceAnimationPlayer(world, 0.1);
      const epoch1 = world[worldRead].getChangedEpoch(joint, Transform);
      expect(epoch1).toBeGreaterThan(epoch0);
      const tr = world.get(joint, Transform).unwrap();
      const trQuat = quatOf(tr.quat);
      expect(tr.pos[0]).toBe(Number.POSITIVE_INFINITY);
      expect(tr.pos[1]).toBe(Number.NEGATIVE_INFINITY);
      expect(tr.pos[2]).toBe(2);
      expect(Math.hypot(trQuat[0], trQuat[1], trQuat[2], trQuat[3])).toBeCloseTo(1, 5);
      expect(Math.abs(trQuat[1])).toBeCloseTo(Math.abs(qA[1]), 5);
      expect(Math.abs(trQuat[3])).toBeCloseTo(Math.abs(qA[3]), 5);

      // Identical pose must not publish a redundant Transform change epoch.
      advanceAnimationPlayer(world, 0);
      expect(world[worldRead].getChangedEpoch(joint, Transform)).toBe(epoch1);

      // NaN must always trigger a write and bump Transform's change epoch.
      const nanClip = assets
        .create({
          kind: 'animation-clip',
          duration: 1,
          channels: [
            {
              targetId: id,
              property: 'translation',
              sampler: {
                input: new Float32Array([0, 1]),
                output: new Float32Array([Number.NaN, 0, 0, Number.NaN, 0, 0]),
                interpolation: 'STEP',
              },
            },
          ],
        })
        .unwrap();
      const pNan = await spawnPlayerWithJoints(world, [nanClip], [1], [1], [0], [id]);
      const nanJoint = pNan.joints[0] as EntityHandle;
      advanceAnimationPlayer(world, 0.1);
      const nanEpoch1 = world[worldRead].getChangedEpoch(nanJoint, Transform);
      advanceAnimationPlayer(world, 0);
      expect(world[worldRead].getChangedEpoch(nanJoint, Transform)).toBeGreaterThan(nanEpoch1);
    } finally {
      await ctx.fiber.dispose();
    }
  });
});
