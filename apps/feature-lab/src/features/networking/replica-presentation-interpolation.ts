import { defineComponent, World } from '@forgeax/engine/ecs';
import {
  createAuthorityCoordinator,
  createReplicaCoordinator,
  defineReplicaInterpolation,
  defineReplication,
} from '@forgeax/engine/net';
import { defineFeature } from '../../lab/feature';

const NetPose = defineComponent('FeatureLabNetPose', {
  pos: 'array<f32, 3>',
  rot: 'array<f32, 4>',
  hp: 'u32',
});

const PUBLISH_SECONDS = 0.1;
const FRAMES_PER_PUBLISH = 6;

export default defineFeature({
  title: 'Replica presentation interpolation',
  catalog: 'Replica presentation interpolation',
  kind: 'headless',
  summary:
    'A replica can present selected numeric fields between accepted packets. The World keeps what the authority sent; replica.present() blends from the value last shown to the accepted one over a fixed time, quaternions along the shorter arc. An authority at 10 Hz then moves on every 60 Hz frame, one publish interval late.',
  expect:
    'All checks pass: the World value changes once per packet while the presented value changes every frame and equals the authority position one interval earlier; the rotation stays unit length; a jump past snapDistance, a new epoch and a first value are shown at once; a field that is not numeric is refused with schema-invalid.',
  run(checks) {
    const profile = defineReplication({
      name: 'feature-lab-pose',
      entities: { with: [NetPose] },
      components: [NetPose],
    });
    if (!profile.ok) {
      checks.ok('replication profile defined', false, profile.error.hint);
      return;
    }
    const refused = defineReplicaInterpolation(profile.value, [
      { component: NetPose, fields: { missing: 'linear' }, seconds: PUBLISH_SECONDS },
    ]);
    checks.ok(
      'unknown field refused with schema-invalid',
      !refused.ok && refused.error.code === 'schema-invalid',
    );
    const interpolation = defineReplicaInterpolation(profile.value, [
      {
        component: NetPose,
        fields: { pos: 'linear', rot: 'rotation' },
        seconds: PUBLISH_SECONDS,
        snapDistance: 10,
      },
    ]);
    if (!interpolation.ok) {
      checks.ok('interpolation defined', false, interpolation.error.hint);
      return;
    }
    const authorityWorld = new World();
    authorityWorld.components.register(NetPose).unwrap();
    const turn = (angle: number) => [0, 0, Math.sin(angle / 2), Math.cos(angle / 2)];
    const entity = authorityWorld
      .spawn({ component: NetPose, data: { pos: [0, 0, 0], rot: turn(0), hp: 3 } })
      .unwrap();
    const authority = createAuthorityCoordinator(authorityWorld, profile.value);
    const replicaWorld = new World();
    replicaWorld.components.register(NetPose).unwrap();
    const replica = createReplicaCoordinator(replicaWorld, profile.value, interpolation.value);
    const publish = (x: number, full = false) => {
      authorityWorld.set(entity, NetPose, { pos: [x, 0, 0], rot: turn(x), hp: 3 }).unwrap();
      const packet = full ? authority.publishFull() : authority.publish();
      return packet.ok && replica.apply(packet.value).ok;
    };
    const shownX = () => Number((replica.present(1, NetPose)?.pos as readonly number[])[0]);
    const worldX = () => Number((replica.readComponent(1, NetPose)?.pos as ArrayLike<number>)[0]);

    let delivered = true;
    let shownMoves = 0;
    let worldMoves = 0;
    let worstError = 0;
    let worstNorm = 0;
    let lastShown = 0;
    let lastWorld = 0;
    const samples = 10;
    for (let sample = 0; sample <= samples; sample++) {
      delivered &&= publish(sample * PUBLISH_SECONDS);
      for (let frame = 1; frame <= FRAMES_PER_PUBLISH; frame++) {
        replica.advance(PUBLISH_SECONDS / FRAMES_PER_PUBLISH);
        const shown = shownX();
        if (shown !== lastShown) shownMoves += 1;
        if (worldX() !== lastWorld) worldMoves += 1;
        lastShown = shown;
        lastWorld = worldX();
        const delayed = Math.max(0, (sample - 1 + frame / FRAMES_PER_PUBLISH) * PUBLISH_SECONDS);
        worstError = Math.max(worstError, Math.abs(shown - delayed));
        const rot = replica.present(1, NetPose)?.rot as readonly number[];
        worstNorm = Math.max(worstNorm, Math.abs(Math.hypot(...rot) - 1));
      }
    }
    checks.ok('every packet accepted', delivered);
    checks.equal('World value changes once per packet', worldMoves, samples);
    checks.equal('presented value changes every frame', shownMoves, samples * FRAMES_PER_PUBLISH);
    checks.near('presented position is the authority one interval earlier', worstError, 0, 1e-5);
    checks.near('presented rotation stays unit length', worstNorm, 0, 1e-6);
    checks.equal('other fields are untouched', replica.readComponent(1, NetPose)?.hp, 3);
    publish(100);
    checks.equal('a jump past snapDistance is shown at once', shownX(), 100);
    publish(101);
    replica.advance(PUBLISH_SECONDS / 2);
    checks.near('a step within snapDistance blends', shownX(), 100.5, 1e-5);
    publish(104, true);
    checks.equal('a new epoch is shown at once', shownX(), 104);
    replica.clear();
    checks.ok('clear drops the presentation', replica.present(1, NetPose) === undefined);
  },
});
