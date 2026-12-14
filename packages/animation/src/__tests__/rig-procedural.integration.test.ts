// biome-ignore-all lint/style/noNonNullAssertion: fixture indices are in range by construction; a missing value must fail the test.
import type { EntityHandle, World } from '@forgeax/engine-ecs';
import { GlobalTransform } from '@forgeax/engine-scene';
import { describe, expect, it } from 'vitest';
import { createIKSolver } from '../ik';
import { bindRig } from '../rig';
import { angleBetween, errorCodes, jointId, readLocal, spawnChain } from './fixtures/synthetic-rig';

type V3 = [number, number, number];

function position(world: World, entity: EntityHandle): V3 {
  const m = world.get(entity, GlobalTransform).unwrap().world;
  return [m[12]!, m[13]!, m[14]!];
}
const sub = (a: V3, b: V3): V3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const dot = (a: V3, b: V3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const length = (a: V3) => Math.sqrt(dot(a, a));
const cross = (a: V3, b: V3): V3 => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];
const scale = (a: V3, k: number): V3 => [a[0] * k, a[1] * k, a[2] * k];
const normalize = (a: V3): V3 => scale(a, 1 / length(a));

/** Deterministic targets in a shell around the limb root. */
function seededTargets(count: number, minRadius: number, maxRadius: number): V3[] {
  let seed = 0x9e3779b9;
  const next = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 2 ** 32;
  };
  return Array.from({ length: count }, () => {
    const z = 2 * next() - 1;
    const phi = 2 * Math.PI * next();
    const r = minRadius + (maxRadius - minRadius) * next();
    const s = Math.sqrt(1 - z * z);
    return [r * s * Math.cos(phi), r * z, r * s * Math.sin(phi)] as V3;
  });
}

async function limbRig() {
  // J0 → J1 → J2, unit bones along +Y, straight at rest: the hinge comes from the definition.
  const chain = await spawnChain(3);
  const rig = bindRig(chain.world, chain.player, {
    limbs: [
      { name: 'arm', upper: jointId(0), lower: jointId(1), end: jointId(2), hingeAxis: [1, 0, 0] },
    ],
  }).unwrap();
  return { ...chain, rig };
}

describe('two-bone IK (scope E)', () => {
  it('reaches seeded targets within 1e-5 of limb length and keeps bone lengths', async () => {
    const { world, joints, rig } = await limbRig();
    let worstReach = 0;
    let worstBone = 0;
    for (const target of seededTargets(64, 0.2, 1.95)) {
      rig.setLimbTarget('arm', { position: target }).unwrap();
      world.update(1 / 60).unwrap();
      const a = position(world, joints[0]!);
      const b = position(world, joints[1]!);
      const c = position(world, joints[2]!);
      worstReach = Math.max(worstReach, length(sub(c, target)));
      worstBone = Math.max(
        worstBone,
        Math.abs(length(sub(b, a)) - 1),
        Math.abs(length(sub(c, b)) - 1),
      );
    }
    expect(worstReach).toBeLessThan(2e-5);
    expect(worstBone).toBeLessThan(1e-5);
  });

  it('never flips the bend side and turns continuously across the reach limit', async () => {
    const { world, joints, rig } = await limbRig();
    const direction = normalize([0.3, 1, 0.2]);
    // Bend side for hinge +X: direction × X.
    const side = normalize(cross(direction, [1, 0, 0]));
    let previous: [number, number, number, number][] | undefined;
    let largestTurn = 0;
    for (let step = 0; step <= 400; step++) {
      const u = step <= 200 ? step / 200 : (400 - step) / 200;
      const reach = 2 * (0.9 + 0.2 * u);
      rig.setLimbTarget('arm', { position: scale(direction, reach) }).unwrap();
      world.update(1 / 60).unwrap();
      const a = position(world, joints[0]!);
      const b = position(world, joints[1]!);
      const offset = sub(b, a);
      const off = sub(offset, scale(direction, dot(offset, direction)));
      if (length(off) > 1e-4) expect(dot(off, side), `step ${step}`).toBeGreaterThan(0);
      const rotations = [0, 1].map(
        (j) => readLocal(world, joints[j]!).quat as [number, number, number, number],
      );
      if (previous !== undefined)
        for (let j = 0; j < 2; j++)
          largestTurn = Math.max(largestTurn, angleBetween(rotations[j]!, previous[j]!));
      previous = rotations;
    }
    // 0.004 of reach per step: the elbow angle changes by at most a few degrees near the limit.
    expect(largestTurn).toBeLessThan(6); // degrees
  });

  it('agrees with the pole-guided closed form of createIKSolver', async () => {
    const { world, joints, rig } = await limbRig();
    const reference = await spawnChain(3);
    const solver = createIKSolver(reference.world, { joints: reference.joints }).unwrap();
    let worst = 0;
    for (const target of seededTargets(24, 0.4, 1.9)) {
      const pole: V3 = [target[0] + 3, target[1], target[2] - 2];
      rig.setLimbTarget('arm', { position: target, pole }).unwrap();
      world.update(1 / 60).unwrap();
      for (const joint of reference.joints)
        reference.world
          .set(joint, (await import('@forgeax/engine-scene')).Transform, { quat: [0, 0, 0, 1] })
          .unwrap();
      solver.solve(target, { pole }).unwrap();
      reference.world.update(1 / 60).unwrap();
      for (const j of [1, 2])
        worst = Math.max(
          worst,
          length(sub(position(world, joints[j]!), position(reference.world, reference.joints[j]!))),
        );
    }
    expect(worst).toBeLessThan(1e-4);
  });

  it('blends by weight, clears, and rejects bad requests', async () => {
    const { world, joints, rig } = await limbRig();
    rig.setLimbTarget('arm', { position: [1, 1, 0], weight: 0 }).unwrap();
    world.update(1 / 60).unwrap();
    expect(position(world, joints[2]!)[1]).toBeCloseTo(2, 5);
    rig.setLimbTarget('arm', { position: [1, 1, 0] }).unwrap();
    world.update(1 / 60).unwrap();
    expect(length(sub(position(world, joints[2]!), [1, 1, 0]))).toBeLessThan(2e-5);
    rig.setLimbTarget('arm', undefined).unwrap();
    world.update(1 / 60).unwrap();
    expect(position(world, joints[2]!)[1]).toBeCloseTo(2, 5);
    expect(rig.setLimbTarget('leg', { position: [0, 1, 0] }).ok).toBe(false);
    const bad = rig.setLimbTarget('arm', { position: [Number.NaN, 0, 0] });
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(errorCodes(bad.error)).toContain('animation-rig-invalid');
    const chain = await spawnChain(3);
    const skipped = bindRig(chain.world, chain.player, {
      limbs: [{ name: 'arm', upper: jointId(0), lower: jointId(2), end: jointId(1) }],
    });
    expect(skipped.ok).toBe(false);
  });
});

describe('LookAt (scope E)', () => {
  const yawLimit = (60 * Math.PI) / 180;
  const pitchLimit = (40 * Math.PI) / 180;
  const rate = Math.PI; // 180°/s

  async function lookRig() {
    // Chain J0..J3 along +Y; gaze chain J1, J2, J3 with forward +Z.
    const chain = await spawnChain(4);
    const rig = bindRig(chain.world, chain.player, {
      lookAt: {
        chain: [
          { joint: jointId(1), weight: 0.2 },
          { joint: jointId(2), weight: 0.3 },
          { joint: jointId(3), weight: 0.5 },
        ],
        forward: [0, 0, 1],
        yawLimit,
        pitchLimit,
        halflife: 0.05,
        rate,
      },
    }).unwrap();
    return { ...chain, rig };
  }

  function headForward(world: World, head: EntityHandle): V3 {
    const m = world.get(head, GlobalTransform).unwrap().world;
    return normalize([m[8]!, m[9]!, m[10]!]);
  }
  const yawPitch = (v: V3): [number, number] => [
    Math.atan2(v[0], v[2]),
    Math.atan2(v[1], Math.hypot(v[0], v[2])),
  ];

  it('faces a target inside the cone within 0.5°', async () => {
    const { world, joints, rig } = await lookRig();
    const head = joints[3]!;
    const target: V3 = [6, 5, 8];
    rig.setLookAtTarget({ position: target }).unwrap();
    for (let i = 0; i < 240; i++) world.update(1 / 120).unwrap();
    const toTarget = normalize(sub(target, position(world, head)));
    const [yaw, pitch] = yawPitch(toTarget);
    expect(Math.abs(yaw)).toBeLessThan(yawLimit);
    expect(Math.abs(pitch)).toBeLessThan(pitchLimit);
    const error = Math.acos(Math.min(1, dot(headForward(world, head), toTarget)));
    expect((error * 180) / Math.PI).toBeLessThan(0.5);
  });

  it('never exceeds the cone, bounds angular speed on teleports, and releases behind', async () => {
    const { world, joints, rig } = await lookRig();
    const head = joints[3]!;
    const dt = 1 / 120;
    const targets: V3[] = [
      [20, 0, 1],
      [-20, 0, 1],
      [0, 30, 2],
      [3, 1, 10],
      [0, 0, -10],
    ];
    let previous = headForward(world, head);
    let fastest = 0;
    let widest = 0;
    let highest = 0;
    for (const target of targets) {
      rig.setLookAtTarget({ position: target }).unwrap();
      for (let i = 0; i < 120; i++) {
        world.update(dt).unwrap();
        const forward = headForward(world, head);
        const [yaw, pitch] = yawPitch(forward);
        widest = Math.max(widest, Math.abs(yaw));
        highest = Math.max(highest, Math.abs(pitch));
        fastest = Math.max(fastest, Math.acos(Math.min(1, dot(forward, previous))) / dt);
        previous = forward;
      }
    }
    expect(widest).toBeLessThanOrEqual(yawLimit + 1e-4);
    expect(highest).toBeLessThanOrEqual(pitchLimit + 1e-4);
    expect(fastest).toBeLessThanOrEqual(rate * 1.001);
    // The last target is behind: the gaze returned to the animated forward.
    expect(angleBetween(readLocal(world, joints[3]!).quat, [0, 0, 0, 1])).toBeLessThan(1e-3);
  });

  it('distributes the turn by weight along the chain', async () => {
    const { world, joints, rig } = await lookRig();
    rig.setLookAtTarget({ position: [Math.tan((40 * Math.PI) / 180) * 50, 3, 50] }).unwrap();
    for (let i = 0; i < 240; i++) world.update(1 / 120).unwrap();
    const yaw = (j: number) => {
      const q = readLocal(world, joints[j]!).quat;
      return 2 * Math.atan2(q[1]!, q[3]!);
    };
    expect(yaw(1) / (yaw(1) + yaw(2) + yaw(3))).toBeCloseTo(0.2, 2);
    expect(yaw(2) / (yaw(1) + yaw(2) + yaw(3))).toBeCloseTo(0.3, 2);
  });
});
