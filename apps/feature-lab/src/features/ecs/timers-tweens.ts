import { createWorldContext, World } from '@forgeax/engine/ecs';
import {
  scenePlugin,
  Timer,
  TimerClock,
  TimerFinish,
  TimerMode,
  Transform,
  Tween,
  TweenEase,
  timerFinished,
  timerFraction,
} from '@forgeax/engine/scene';
import { defineFeature } from '../../lab/feature';

export default defineFeature({
  title: 'Timers and tweens on the World clock',
  catalog: 'Timers and tweens',
  kind: 'headless',
  summary:
    'Timer is a countdown component advanced by Scene on the World clock: a cooldown or delay on a gameplay entity, or a lifetime that despawns its entity. Tween writes an eased value to one float field each step and takes its duration, clock and pause from the Timer on the same entity.',
  expect:
    'All checks pass: a once timer reports one completion and rests, a repeat timer reports every completion of a long step, a zero time scale stops update-clock timers while unscaled timers run, a lifetime despawns its entity, and a tween lands exactly on its end value.',
  async run(checks) {
    const world = new World({ time: { maxDeltaSeconds: 10 } });
    const context = await createWorldContext(world, [scenePlugin()]);
    try {
      const cooldown = world.spawn({ component: Timer, data: { seconds: 0.25 } }).unwrap();
      const pulse = world
        .spawn({ component: Timer, data: { seconds: 0.1, mode: TimerMode.repeat } })
        .unwrap();
      world.update(0.1).unwrap();
      checks.near(
        'cooldown fraction',
        timerFraction(world.get(cooldown, Timer).unwrap()),
        0.4,
        1e-5,
      );
      checks.equal('pulse completed once', world.get(pulse, Timer).unwrap().finishedCount, 1);
      world.update(0.35).unwrap();
      checks.equal('cooldown finished', timerFinished(world.get(cooldown, Timer).unwrap()), true);
      checks.equal('cooldown reported once', world.get(cooldown, Timer).unwrap().finishedCount, 1);
      checks.equal(
        'long step reports every pulse',
        world.get(pulse, Timer).unwrap().finishedCount,
        3,
      );
      world.update(0.01).unwrap();
      checks.equal('cooldown rests', world.get(cooldown, Timer).unwrap().finishedCount, 0);

      const menu = world
        .spawn({ component: Timer, data: { seconds: 1, clock: TimerClock.unscaled } })
        .unwrap();
      const paused = world.spawn({ component: Timer, data: { seconds: 1 } }).unwrap();
      const lease = world.acquireTimeScale(0).unwrap();
      world.update(0.2).unwrap();
      checks.equal(
        'zero scale stops the update clock',
        world.get(paused, Timer).unwrap().elapsed,
        0,
      );
      checks.near(
        'unscaled clock keeps running',
        world.get(menu, Timer).unwrap().elapsed,
        0.2,
        1e-5,
      );
      lease.release();

      const popup = world
        .spawn(
          { component: Transform, data: {} },
          { component: Timer, data: { seconds: 0.5, onFinish: TimerFinish.despawn } },
          {
            component: Tween,
            data: {
              component: Transform.name,
              field: 'pos',
              from: [0, 1, 0, 0],
              to: [0, 2, 0, 0],
              ease: TweenEase.cubicOut,
            },
          },
        )
        .unwrap();
      world.update(0.25).unwrap();
      checks.near(
        'cubicOut is past the midpoint at half time',
        world.get(popup, Transform).unwrap().pos[1] as number,
        1.875,
        1e-5,
      );
      world.update(0.3).unwrap();
      checks.equal('lifetime despawns the popup', world.get(popup, Timer).ok, false);
    } finally {
      await context.fiber.dispose();
    }
    checks.ok(
      'plugin disposal removes the timer systems',
      !world.inspect().systems.some((system) => system.name.startsWith('scene/advance-timers')),
    );
  },
});
