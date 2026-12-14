import { defineComponent, type EntityHandle, World } from '@forgeax/engine-ecs';
import { describe, expect, it } from 'vitest';
import { createMemoryEndpointPair } from '../src/endpoint/memory';
import { createAuthorityCoordinator } from '../src/replication/authority';
import { defineReplicaInterpolation } from '../src/replication/interpolation';
import { defineReplication } from '../src/replication/profile';
import { createReplicaCoordinator } from '../src/replication/replica';
import { NetSession } from '../src/session/net-session';

const Networked = defineComponent('NetworkedInterpolation', { enabled: 'bool' });
const Pose = defineComponent('PoseInterpolation', {
  x: 'f32',
  pos: 'array<f32, 3>',
  rot: 'array<f32, 4>',
  hits: 'u32',
});
const Tags = defineComponent('TagsInterpolation', { values: 'array<f32>', on: 'bool' });
const Unreplicated = defineComponent('UnreplicatedInterpolation', { x: 'f32' });

const replication = defineReplication({
  name: 'replica-interpolation',
  entities: { with: [Networked] },
  components: [Networked, Pose, Tags],
}).unwrap();

const PUBLISH_SECONDS = 0.1;
const FRAME_SECONDS = 1 / 60;
const FRAMES_PER_PUBLISH = 6;
const SPEED = 3;

const smooth = (snapDistance?: number) =>
  defineReplicaInterpolation(replication, [
    {
      component: Pose,
      fields: { x: 'linear', pos: 'linear', rot: 'rotation' },
      seconds: PUBLISH_SECONDS,
      ...(snapDistance === undefined ? {} : { snapDistance }),
    },
  ]).unwrap();

const pose = (x: number, rot: readonly number[] = [0, 0, 0, 1]) => ({
  x,
  pos: [x, 2 * x, 0],
  rot: [...rot],
  hits: 0,
});

/** One authority World and one replica World; `publish` hands the next packet straight over. */
function pair(interpolation?: ReturnType<typeof smooth>) {
  const authorityWorld = new World();
  const entity = authorityWorld
    .spawn({ component: Networked, data: { enabled: true } }, { component: Pose, data: pose(0) })
    .unwrap();
  const authority = createAuthorityCoordinator(authorityWorld, replication);
  const replica = createReplicaCoordinator(new World(), replication, interpolation);
  const set = (x: number, rot?: readonly number[]) =>
    authorityWorld.set(entity, Pose, pose(x, rot)).unwrap();
  const publish = (full = false) => {
    const packet = (full ? authority.publishFull() : authority.publish()).unwrap();
    expect(replica.apply(packet)).toMatchObject({ ok: true, value: 'accepted' });
    return packet;
  };
  const frames = (count: number) => {
    const shown: number[] = [];
    for (let frame = 0; frame < count; frame++) {
      replica.advance(FRAME_SECONDS);
      shown.push(Number(replica.present(1, Pose)?.x));
    }
    return shown;
  };
  return { authorityWorld, entity, authority, replica, set, publish, frames };
}

describe('replica presentation interpolation', () => {
  it('shows motion on every 60 Hz frame between 10 Hz samples, exactly one sample late', () => {
    const [authorityEndpoint, replicaEndpoint] = createMemoryEndpointPair();
    const authorityWorld = new World();
    const entity = authorityWorld
      .spawn({ component: Networked, data: { enabled: true } }, { component: Pose, data: pose(0) })
      .unwrap();
    const authoritySession = new NetSession({ endpoint: authorityEndpoint, maxRawMessages: 8 });
    const replicaSession = new NetSession({ endpoint: replicaEndpoint, maxRawMessages: 8 });
    const replicaWorld = new World();
    const replica = createReplicaCoordinator(replicaWorld, replication, smooth());
    authoritySession.attachAuthority(createAuthorityCoordinator(authorityWorld, replication));
    replicaSession.attachReplica(replica, replication.limits);
    authoritySession.receiveEvents();
    replicaSession.receiveEvents();
    authoritySession.receiveEvents();

    const shown: number[] = [];
    const stepped: number[] = [];
    let worstError = 0;
    for (let sample = 0; sample <= 12; sample++) {
      authorityWorld.set(entity, Pose, pose(SPEED * PUBLISH_SECONDS * sample)).unwrap();
      expect(authoritySession.publish().ok).toBe(true);
      expect(replicaSession.receiveEvents()).toEqual([]);
      authoritySession.receiveEvents();
      for (let frame = 1; frame <= FRAMES_PER_PUBLISH; frame++) {
        replica.advance(FRAME_SECONDS);
        const presented = Number(replica.present(1, Pose)?.x);
        shown.push(presented);
        stepped.push(Number(replica.readComponent(1, Pose)?.x));
        // The authority's position one publish interval before this frame.
        const delayed = SPEED * Math.max(0, (sample - 1) * PUBLISH_SECONDS + frame * FRAME_SECONDS);
        worstError = Math.max(worstError, Math.abs(presented - delayed));
      }
    }
    const moving = (values: number[]) =>
      values.slice(FRAMES_PER_PUBLISH + 1).filter((value, at, all) => value !== all[at - 1]).length;
    // Control: the World holds each sample for six frames.
    expect(moving(stepped)).toBe(12);
    // Presented: every frame after the first sample moves.
    expect(moving(shown)).toBe(12 * FRAMES_PER_PUBLISH - 1);
    expect(worstError).toBeLessThan(1e-5);
    // The World still holds what the authority sent.
    expect(replica.readComponent(1, Pose)?.x).toBeCloseTo(SPEED * PUBLISH_SECONDS * 12, 5);
  });

  it('never jumps or reverses when packets arrive late or early, and holds the last value', () => {
    const f = pair(smooth());
    f.publish();
    const shown: number[] = [];
    let x = 0;
    for (const gap of [6, 9, 3, 7, 4, 11, 2, 6]) {
      x += SPEED * PUBLISH_SECONDS;
      f.set(x);
      f.publish();
      shown.push(...f.frames(gap));
    }
    shown.push(...f.frames(12));
    const steps = shown.map((value, at) => value - (shown[at - 1] ?? 0));
    expect(Math.min(...steps)).toBeGreaterThanOrEqual(0);
    // An on-time frame moves SPEED / 60; catching up after a late packet at most doubles it.
    expect(Math.max(...steps)).toBeLessThanOrEqual(2 * SPEED * FRAME_SECONDS + 1e-6);
    expect(shown.at(-1)).toBeCloseTo(x, 5);
    expect(new Set(shown.slice(-6)).size).toBe(1);
  });

  it('ignores a duplicate packet without restarting the blend', () => {
    const f = pair(smooth());
    f.publish();
    f.set(1);
    const packet = f.publish();
    const [, , third] = f.frames(3);
    expect(f.replica.apply(packet)).toMatchObject({ ok: true, value: 'duplicate' });
    f.replica.advance(0);
    expect(f.replica.present(1, Pose)?.x).toBe(third);
    expect(f.frames(3)[2]).toBeCloseTo(1, 6);
  });

  it('blends array fields and takes the shorter arc for a rotation', () => {
    const f = pair(smooth());
    f.publish();
    // A quarter turn about z, sent as the negated quaternion of the same rotation.
    const quarter = [0, 0, -Math.SQRT1_2, -Math.SQRT1_2];
    f.set(1, quarter);
    f.publish();
    f.frames(3);
    const half = f.replica.present(1, Pose);
    expect(half?.pos).toEqual([expect.closeTo(0.5, 6), expect.closeTo(1, 6), 0]);
    const eighth = [0, 0, Math.sin(Math.PI / 8), Math.cos(Math.PI / 8)];
    expect(half?.rot).toEqual(eighth.map((value) => expect.closeTo(value, 6)));
    f.frames(3);
    expect(f.replica.present(1, Pose)?.rot).toEqual(
      quarter.map((value) => expect.closeTo(-value, 6)),
    );
    // Reads reuse the row's record and arrays.
    expect(f.replica.present(1, Pose)).toBe(half);
    expect(f.replica.present(1, Pose)?.pos).toBe(half?.pos);
  });

  it('shows a first value, a change past snapDistance and a new epoch at once', () => {
    const f = pair(smooth(5));
    f.set(40);
    f.publish();
    expect(f.replica.present(1, Pose)?.x).toBe(40);
    f.set(41);
    f.publish();
    expect(f.frames(3)[2]).toBeCloseTo(40.5, 5);
    // 41 -> 46 is five apart although the shown value is still 40.5: it blends.
    f.set(46);
    f.publish();
    expect(f.frames(6)[5]).toBeCloseTo(46, 5);
    f.set(100);
    f.publish();
    expect(f.replica.present(1, Pose)?.x).toBe(100);
    f.set(101);
    f.publish();
    f.frames(3);
    f.set(103);
    expect(f.publish(true)).toMatchObject({ kind: 'baseline', epoch: 1 });
    expect(f.replica.present(1, Pose)?.x).toBe(103);
  });

  it('drops the track on component removal, despawn and clear', () => {
    const f = pair(smooth());
    const second = f.authorityWorld
      .spawn({ component: Networked, data: { enabled: true } }, { component: Pose, data: pose(7) })
      .unwrap();
    f.publish();
    expect(f.replica.present(2, Pose)?.x).toBe(7);
    f.authorityWorld.removeComponent(second, Pose).unwrap();
    f.publish();
    expect(f.replica.present(2, Pose)).toBeUndefined();
    f.authorityWorld.addComponent(second, { component: Pose, data: pose(9) }).unwrap();
    f.publish();
    expect(f.replica.present(2, Pose)?.x).toBe(9);
    f.authorityWorld.despawn(second as EntityHandle).unwrap();
    f.publish();
    expect(f.replica.present(2, Pose)).toBeUndefined();
    expect(f.replica.present(1, Pose)?.x).toBe(0);
    f.replica.clear();
    expect(f.replica.present(1, Pose)).toBeUndefined();
  });

  it('presents nothing for a component or replica that is not interpolated', () => {
    const plain = pair();
    plain.publish();
    plain.replica.advance(1);
    expect(plain.replica.present(1, Pose)).toBeUndefined();
    const f = pair(smooth());
    f.publish();
    expect(f.replica.present(1, Networked)).toBeUndefined();
    expect(f.replica.present(9, Pose)).toBeUndefined();
  });

  it.each([
    ['a component outside the profile', { component: Unreplicated, fields: { x: 'linear' } }],
    ['an unknown field', { component: Pose, fields: { y: 'linear' } }],
    ['a boolean field', { component: Tags, fields: { on: 'linear' } }],
    ['a variable-length array', { component: Tags, fields: { values: 'linear' } }],
    ['a rotation that is not four elements', { component: Pose, fields: { pos: 'rotation' } }],
    ['no fields', { component: Pose, fields: {} }],
    ['a zero duration', { component: Pose, fields: { x: 'linear' }, seconds: 0 }],
    ['a zero snap distance', { component: Pose, fields: { x: 'linear' }, snapDistance: 0 }],
  ] as const)('rejects %s', (_name, spec) => {
    expect(
      defineReplicaInterpolation(replication, [{ seconds: PUBLISH_SECONDS, ...spec }]),
    ).toMatchObject({ ok: false, error: { code: 'schema-invalid' } });
  });

  it('rejects a component listed twice', () => {
    const spec = { component: Pose, fields: { x: 'linear' }, seconds: PUBLISH_SECONDS } as const;
    expect(defineReplicaInterpolation(replication, [spec, spec])).toMatchObject({
      ok: false,
      error: { code: 'schema-invalid', detail: { component: Pose.name } },
    });
  });
});
