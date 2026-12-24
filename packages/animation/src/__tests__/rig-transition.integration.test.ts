// biome-ignore-all lint/style/noNonNullAssertion: fixture indices are in range by construction; a missing value must fail the test.
import {
  defineSystem,
  type EntityHandle,
  FixedTime,
  FixedUpdate,
  type World,
} from '@forgeax/engine-ecs';
import {
  GlobalTransform,
  readPresentationWorldMatrix,
  Transform,
  TransformInterpolation,
} from '@forgeax/engine-scene';
import { describe, expect, it } from 'vitest';
import { AnimationPlayer } from '../animation-player';
import { bindRig, type Rig } from '../rig';
import { sampleChannel } from '../sample-channel';
import {
  angleBetween,
  axisAngle,
  createClip,
  jointId,
  multiply,
  readLocal,
  rotate,
  rotationChannel,
  spawnChain,
  translationChannel,
} from './fixtures/synthetic-rig';

const HZ = 240;
const DT = 1 / HZ;

/** Independent float64 reference of the inertialization curve (Bollo, GDC 2018). */
function inertial(x0: number, v0In: number, duration: number, t: number): number {
  const sign = x0 < 0 ? -1 : 1;
  const x = x0 * sign;
  let v = v0In * sign;
  if (v > 0) v = 0;
  const t1 = v < 0 ? Math.min(duration, (-5 * x) / v) : duration;
  if (t >= t1) return 0;
  const a = Math.max(0, (-8 * v * t1 - 20 * x) / (t1 * t1));
  const A = -(a * t1 ** 2 + 6 * v * t1 + 12 * x) / (2 * t1 ** 5);
  const B = (3 * a * t1 ** 2 + 16 * v * t1 + 30 * x) / (2 * t1 ** 4);
  const C = -(3 * a * t1 ** 2 + 12 * v * t1 + 20 * x) / (2 * t1 ** 3);
  return sign * (A * t ** 5 + B * t ** 4 + C * t ** 3 + (a / 2) * t ** 2 + v * t + x);
}

async function slidingRig() {
  const chain = await spawnChain(1);
  const rig = bindRig(chain.world, chain.player).unwrap();
  // Source: x = 2t (2 m/s); target: x = 5 held.
  const slide = createClip(
    chain.world,
    [
      translationChannel(
        0,
        [0, 10],
        [
          [0, 0, 0],
          [20, 0, 0],
        ],
      ),
    ],
    10,
  );
  const hold = createClip(
    chain.world,
    [
      translationChannel(
        0,
        [0, 10],
        [
          [5, 0, 0],
          [5, 0, 0],
        ],
      ),
    ],
    10,
  );
  return { ...chain, rig, slide, hold };
}

function x(world: World, joint: EntityHandle): number {
  return readLocal(world, joint).pos[0]!;
}

describe('inertialized transitions (scope C)', () => {
  it('matches a float64 reference of the quintic offset on analytic clips', async () => {
    const { world, joints, rig, slide, hold } = await slidingRig();
    rig.play('base', slide, { duration: 0 }).unwrap();
    for (let i = 0; i < 48; i++) world.update(DT);
    // Committed so far: positions at 47 and 48 steps of the source.
    const last = x(world, joints[0]!);
    const duration = 0.3;
    rig.play('base', hold, { duration }).unwrap();
    const v0 = 2; // source velocity, m/s
    const x0 = last - 5;
    let worst = 0;
    for (let k = 0; k < 90; k++) {
      world.update(DT);
      const expected = 5 + inertial(x0, v0, duration, (k + 1) * DT);
      worst = Math.max(worst, Math.abs(x(world, joints[0]!) - expected));
    }
    expect(worst).toBeLessThan(1e-5);
    expect(x(world, joints[0]!)).toBe(5);
  });

  it('keeps position continuous and bounds the velocity step at a switch; a hard cut does not', async () => {
    const steps: Record<string, number> = {};
    for (const duration of [0.3, 0]) {
      const { world, joints, rig, slide, hold } = await slidingRig();
      rig.play('base', slide, { duration: 0 }).unwrap();
      const p: number[] = [];
      for (let i = 0; i < 48; i++) {
        world.update(DT);
        p.push(x(world, joints[0]!));
      }
      rig.play('base', hold, { duration }).unwrap();
      for (let i = 0; i < 3; i++) {
        world.update(DT);
        p.push(x(world, joints[0]!));
      }
      const before = (p[47]! - p[46]!) / DT;
      const after = (p[48]! - p[47]!) / DT;
      steps[duration === 0 ? 'cut' : 'inertial'] = Math.abs(after - before);
    }
    // Velocity is continuous at t=0 and changes only by acceleration over one sample.
    // With x0 = 1.08 m, v0 = 2 m/s over 0.3 s the curve's |a| stays below 400 m/s².
    expect(steps.inertial).toBeLessThan(400 * DT);
    expect(steps.cut).toBeGreaterThan(100); // negative control: hard cut
  });

  it('samples one source per layer however often it is interrupted', async () => {
    const { world, player, joints, rig, slide, hold } = await slidingRig();
    rig.play('base', slide, { duration: 0 }).unwrap();
    world.update(DT);
    let previous = x(world, joints[0]!);
    let largestStep = 0;
    for (let i = 0; i < 5; i++) {
      rig.play('base', i % 2 === 0 ? hold : slide, { duration: 0.25, time: 2 }).unwrap();
      for (let k = 0; k < 6; k++) {
        world.update(DT);
        const current = x(world, joints[0]!);
        largestStep = Math.max(largestStep, Math.abs(current - previous));
        previous = current;
      }
    }
    expect(world.get(player, AnimationPlayer).unwrap().clips.length).toBe(1);
    // No jump: per-step motion stays near the source speed scale (2 m/s at 240 Hz).
    // A hard cut between these sources moves 1 m in one step.
    expect(largestStep).toBeLessThan(0.1);
  });

  it('inertializes rotation from the last pose toward the new source', async () => {
    const { world, player, joints } = await spawnChain(1);
    const rig = bindRig(world, player).unwrap();
    const spin = createClip(world, [
      rotationChannel(0, [0, 1], [axisAngle([0, 1, 0], 0), axisAngle([0, 1, 0], 90)]),
    ]);
    const held = axisAngle([0, 1, 0], -30);
    const hold = createClip(world, [rotationChannel(0, [0, 1], [held, held])]);
    rig.play('base', spin, { duration: 0 }).unwrap();
    for (let i = 0; i < 60; i++) world.update(DT);
    const last = readLocal(world, joints[0]!).quat;
    rig.play('base', hold, { duration: 0.25 }).unwrap();
    world.update(DT);
    // The request step continues from the last committed pose at the source's
    // angular speed (90°/s, 0.375° per step), not toward the target.
    expect(angleBetween(readLocal(world, joints[0]!).quat, last)).toBeLessThan(0.5);
    for (let i = 0; i < 70; i++) world.update(DT);
    expect(angleBetween(readLocal(world, joints[0]!).quat, held)).toBeLessThan(1e-3);
  });
});

describe('action slots and priority (scope C)', () => {
  it('refuses a lower priority, replaces on equal or higher, and releases on stop', async () => {
    const { world, player, joints } = await spawnChain(3);
    const rig = bindRig(world, player, {
      layers: [{ name: 'action', mode: 'override', space: 'local' }],
    }).unwrap();
    const idle = createClip(world, [
      rotationChannel(
        2,
        [0, 1],
        [
          [0, 0, 0, 1],
          [0, 0, 0, 1],
        ],
      ),
    ]);
    const hit = axisAngle([1, 0, 0], 40);
    const react = createClip(world, [rotationChannel(2, [0, 1], [hit, hit])], 0.5);
    const wave = createClip(world, [
      rotationChannel(2, [0, 1], [axisAngle([0, 0, 1], 20), axisAngle([0, 0, 1], 20)]),
    ]);
    rig.play('base', idle, { duration: 0 }).unwrap();
    expect(rig.play('action', react, { priority: 2, loop: false, duration: 0 }).unwrap()).toBe(
      true,
    );
    expect(rig.play('action', wave, { priority: 1 }).unwrap()).toBe(false);
    for (let i = 0; i < 240; i++) world.update(DT);
    // One-shot clamps at its end and keeps overriding.
    expect(world.get(player, AnimationPlayer).unwrap().times[1]).toBeCloseTo(0.5, 6);
    expect(angleBetween(readLocal(world, joints[2]!).quat, hit)).toBeLessThan(1e-3);
    rig.stop('action', { duration: 0.1 }).unwrap();
    for (let i = 0; i < 48; i++) world.update(DT);
    expect(angleBetween(readLocal(world, joints[2]!).quat, [0, 0, 0, 1])).toBeLessThan(1e-3);
    expect(rig.play('action', wave, { priority: 1 }).unwrap()).toBe(true);
    expect(rig.play('elsewhere', wave).ok).toBe(false);
  });
});

describe('code-driven state transitions, layers, interruptions and save recovery (D13/D44)', () => {
  it('drives idle -> walk -> jump -> idle with first-match order, interruptions, upper-layer release and save recovery', async () => {
    const { world, player, joints } = await spawnChain(3);
    const rig: Rig = bindRig(world, player, {
      layers: [{ name: 'upper', mode: 'override', space: 'local' }],
    }).unwrap();
    const duration = 0.5;
    const pose = (joint: number, degrees: number) =>
      createClip(
        world,
        [
          rotationChannel(
            joint,
            [0, 1],
            [axisAngle([1, 0, 0], degrees), axisAngle([1, 0, 0], degrees)],
          ),
        ],
        duration,
      );
    const clips = {
      idle: pose(1, 0),
      walk: pose(1, 10),
      jump: pose(1, 30),
      wave: pose(2, 45),
      block: pose(2, -45),
    };
    type BaseState = 'idle' | 'walk' | 'jump';
    let state: BaseState = 'idle';
    expect(rig.play('base', clips.idle, { duration: 0 }).unwrap()).toBe(true);
    const baseClock = () => world.get(player, AnimationPlayer).unwrap().times[0]!;
    const stepState = (speed: number, jump: boolean) => {
      let target: BaseState = state;
      if (state === 'idle' && speed > 0.1) target = 'walk';
      else if (state === 'walk' && speed < 0.1) target = 'idle';
      else if (state !== 'jump' && jump) target = 'jump';
      else if (state === 'jump' && duration - baseClock() <= 0.05) target = 'idle';
      if (target === state) return;
      const options = target === 'jump' ? { duration: 0.1, loop: false } : { duration: 0.2 };
      if (rig.play('base', clips[target], options).unwrap()) state = target;
    };

    // Threshold equality (speed === 0.1 stays idle), then walk, then jump interruption.
    stepState(0.1, false);
    expect(state).toBe('idle');
    stepState(1, false);
    expect(state).toBe('walk');
    stepState(1, true);
    expect(state).toBe('jump');
    for (let i = 0; i < 12; i++) world.update(1 / 60);
    // Repeated jump trigger while already jumping does not restart.
    stepState(1, true);
    expect(state).toBe('jump');

    // Upper-layer action with priority rejection, higher-priority interruption, and release.
    expect(rig.play('upper', clips.wave, { duration: 0, priority: 2 }).unwrap()).toBe(true);
    expect(rig.play('upper', clips.block, { duration: 0, priority: 1 }).unwrap()).toBe(false);
    expect(rig.play('upper', clips.block, { duration: 0, priority: 3 }).unwrap()).toBe(true);
    world.update(1 / 60);
    expect(angleBetween(readLocal(world, joints[2]!).quat, axisAngle([1, 0, 0], -45))).toBeLessThan(
      1e-3,
    );

    // Save state & player clock, stop upper layer, then restore saved state.
    const savedState = state;
    const savedTime = baseClock();
    rig.stop('upper', { duration: 0 }).unwrap();
    for (let i = 0; i < 18; i++) world.update(1 / 60);
    stepState(1, false);
    expect(state).toBe('idle');
    expect(world.get(player, AnimationPlayer).unwrap().clips.length).toBe(1);

    // Restore saved jump state at savedTime and verify completion reaches idle cleanly.
    state = savedState;
    expect(
      rig.play('base', clips[savedState], { duration: 0, loop: false, time: savedTime }).unwrap(),
    ).toBe(true);
    expect(baseClock()).toBeCloseTo(savedTime, 5);
    for (let i = 0; i < 20; i++) world.update(1 / 60);
    stepState(1, false);
    expect(state).toBe('idle');
  });

  it('lets games sample imported tracks explicitly with sampleChannel and write owned state (D44)', () => {
    const sampler = {
      input: new Float32Array([0, 1]),
      output: new Float32Array([0, 10]),
      interpolation: 'LINEAR' as const,
    };
    const gameOwned = { intensity: 0 };
    const out: number[] = [];
    const sampled = sampleChannel(sampler, 0.25, 'weights', out);
    expect(sampled).toBeDefined();
    gameOwned.intensity = sampled![0]!;
    expect(gameOwned.intensity).toBeCloseTo(2.5, 5);
  });
});

describe('sockets (scope D)', () => {
  it('follows its joint in the same step with the declared offset', async () => {
    const { world, player, joints } = await spawnChain(3);
    const offset = axisAngle([0, 0, 1], 90);
    const rig = bindRig(world, player, {
      sockets: [{ name: 'hand', joint: jointId(2), translation: [0.5, 0, 0], rotation: offset }],
    }).unwrap();
    const socket = rig.socket('hand')!;
    expect(rig.socket('missing')).toBeUndefined();
    // 720°/s about Y on the root joint.
    const spin = createClip(
      world,
      [
        rotationChannel(
          0,
          [0, 0.25, 0.5],
          [axisAngle([0, 1, 0], 0), axisAngle([0, 1, 0], 180), axisAngle([0, 1, 0], 360)],
        ),
      ],
      0.5,
    );
    rig.play('base', spin, { duration: 0 }).unwrap();
    let worst = 0;
    for (let i = 0; i < 30; i++) {
      world.update(1 / 60);
      const jointWorld = world.get(joints[2]!, GlobalTransform).unwrap().world;
      const socketWorld = world.get(socket, GlobalTransform).unwrap().world;
      // Expected socket position: joint world transform applied to the offset.
      const ex = jointWorld[0]! * 0.5 + jointWorld[12]!;
      const ey = jointWorld[1]! * 0.5 + jointWorld[13]!;
      const ez = jointWorld[2]! * 0.5 + jointWorld[14]!;
      worst = Math.max(
        worst,
        Math.hypot(socketWorld[12]! - ex, socketWorld[13]! - ey, socketWorld[14]! - ez),
      );
      // Socket X axis is the joint's Y axis after a 90° offset about Z.
      const expectedX = rotate(multiply([0, 0, 0, 1], offset), [1, 0, 0]);
      expect(expectedX[1]).toBeCloseTo(1, 6);
      worst = Math.max(
        worst,
        Math.hypot(
          socketWorld[0]! - jointWorld[4]!,
          socketWorld[1]! - jointWorld[5]!,
          socketWorld[2]! - jointWorld[6]!,
        ),
      );
    }
    expect(worst).toBeLessThan(1e-6);
    rig.dispose();
    expect(world.hasComponent(socket, GlobalTransform)).toBe(false);
  });
});

/** Distance between socket and joint·offset, for translation and the X axis. */
function socketError(joint: ArrayLike<number>, socket: ArrayLike<number>): number {
  // Offset: +0.5 X, rotated 90° about Z, so the socket X axis is the joint Y axis.
  const ex = joint[0]! * 0.5 + joint[12]!;
  const ey = joint[1]! * 0.5 + joint[13]!;
  const ez = joint[2]! * 0.5 + joint[14]!;
  return Math.max(
    Math.hypot(socket[12]! - ex, socket[13]! - ey, socket[14]! - ez),
    Math.hypot(socket[0]! - joint[4]!, socket[1]! - joint[5]!, socket[2]! - joint[6]!),
  );
}

describe('sockets under fixed cadence (scope D)', () => {
  it('present with their joint every display frame; a one-frame-late socket fails', async () => {
    const { world, player, joints } = await spawnChain(3);
    world.addComponent(player, { component: TransformInterpolation, data: {} }).unwrap();
    world
      .addSystem(
        FixedUpdate,
        defineSystem({
          name: 'move-player-on-fixed-ticks',
          queries: [],
          fn: () => {
            world
              .set(player, Transform, { pos: [world.getResource(FixedTime).tick / 10, 0, 0] })
              .unwrap();
          },
        }),
      )
      .unwrap();
    const rig = bindRig(world, player, {
      sockets: [
        {
          name: 'hand',
          joint: jointId(2),
          translation: [0.5, 0, 0],
          rotation: axisAngle([0, 0, 1], 90),
        },
      ],
    }).unwrap();
    const socket = rig.socket('hand')!;
    const spin = createClip(
      world,
      [
        rotationChannel(
          0,
          [0, 0.25, 0.5],
          [axisAngle([0, 1, 0], 0), axisAngle([0, 1, 0], 180), axisAngle([0, 1, 0], 360)],
        ),
      ],
      0.5,
    );
    rig.play('base', spin, { duration: 0 }).unwrap();
    world.update(2 / 60).unwrap();
    let worst = 0;
    let lateBest = Number.POSITIVE_INFINITY;
    let previousJoint: number[] | undefined;
    for (let frame = 0; frame < 60; frame++) {
      world.update(1 / 120).unwrap();
      const joint = Array.from(readPresentationWorldMatrix(world, joints[2]!)!);
      const presented = Array.from(readPresentationWorldMatrix(world, socket)!);
      worst = Math.max(worst, socketError(joint, presented));
      if (previousJoint !== undefined)
        lateBest = Math.min(lateBest, socketError(previousJoint, presented));
      previousJoint = joint;
    }
    expect(worst).toBeLessThan(1e-5);
    // Negative control: placed from the previous display frame's joint (6° of spin and
    // 5 cm of fixed-tick travel), the socket misses by more than 100x the tolerance
    // in every frame, even where travel and spin partly cancel.
    expect(lateBest).toBeGreaterThan(1e-3);
  });
});
