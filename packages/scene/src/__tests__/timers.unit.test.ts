import {
  defineComponent,
  defineSystem,
  type EntityHandle,
  FixedUpdate,
  Update,
  World,
} from '@forgeax/engine-ecs';
import { describe, expect, it } from 'vitest';
import {
  Timer,
  TimerClock,
  TimerFinish,
  TimerMode,
  Tween,
  TweenEase,
  TweenMode,
  timerFinished,
  timerFraction,
} from '../components/timer';
import { GlobalTransform, Transform, TransformTreeChanged } from '../components/transform';
import {
  AdvanceTimers,
  AdvanceTimersFixed,
  registerTimers,
  TimerFixedSet,
} from '../systems/timers';

const Glow = defineComponent('TimerTestGlow', { intensity: { type: 'f32', default: 0 } });
const Counter = defineComponent('TimerTestCounter', { value: { type: 'u32', default: 0 } });

function createWorld(time?: ConstructorParameters<typeof World>[0]) {
  const world = new World(time);
  for (const component of [
    GlobalTransform,
    TransformTreeChanged,
    Transform,
    Timer,
    Tween,
    Glow,
    Counter,
  ])
    world.components.register(component).unwrap();
  world.addSystem(Update, AdvanceTimers).unwrap();
  world.addSystem(FixedUpdate, AdvanceTimersFixed).unwrap();
  return world;
}

function step(world: World, seconds: number): void {
  const result = world.update(seconds);
  if (!result.ok)
    throw (result.error as { detail?: { cause?: unknown } }).detail?.cause ?? result.error;
}

const timerOf = (world: World, entity: EntityHandle) => world.get(entity, Timer).unwrap();
const alive = (world: World, entity: EntityHandle) => world.get(entity, Timer).ok;

describe('Timer', () => {
  it('completes a once timer exactly once and then rests', () => {
    const world = createWorld();
    const entity = world.spawn({ component: Timer, data: { seconds: 0.25 } }).unwrap();
    step(world, 0.1);
    expect(timerOf(world, entity).finishedCount).toBe(0);
    expect(timerFraction(timerOf(world, entity))).toBeCloseTo(0.4, 5);
    expect(timerFinished(timerOf(world, entity))).toBe(false);
    step(world, 0.1);
    step(world, 0.1);
    expect(timerOf(world, entity)).toMatchObject({ elapsed: 0.25, finishedCount: 1 });
    expect(timerFinished(timerOf(world, entity))).toBe(true);
    step(world, 0.1);
    expect(timerOf(world, entity)).toMatchObject({ elapsed: 0.25, finishedCount: 0 });
  });

  it('completes when the steps add up to the duration in stored precision', () => {
    const world = createWorld();
    const entity = world
      .spawn({ component: Timer, data: { seconds: 0.1, mode: TimerMode.repeat } })
      .unwrap();
    step(world, 0.1);
    expect(timerOf(world, entity).finishedCount).toBe(1);
  });

  it('restarts when gameplay clears elapsed', () => {
    const world = createWorld();
    const entity = world.spawn({ component: Timer, data: { seconds: 0.05 } }).unwrap();
    step(world, 0.1);
    expect(timerOf(world, entity).finishedCount).toBe(1);
    world.set(entity, Timer, { elapsed: 0 }).unwrap();
    step(world, 0.01);
    expect(timerOf(world, entity).finishedCount).toBe(0);
    step(world, 0.05);
    expect(timerOf(world, entity).finishedCount).toBe(1);
  });

  it('reports every completion of a repeat timer inside one long step', () => {
    const world = createWorld({ time: { maxDeltaSeconds: 10 } });
    const entity = world
      .spawn({ component: Timer, data: { seconds: 0.25, mode: TimerMode.repeat } })
      .unwrap();
    step(world, 0.6);
    expect(timerOf(world, entity).finishedCount).toBe(2);
    expect(timerOf(world, entity).elapsed).toBeCloseTo(0.1, 5);
    step(world, 0.1);
    expect(timerOf(world, entity).finishedCount).toBe(0);
    step(world, 0.1);
    expect(timerOf(world, entity).finishedCount).toBe(1);
  });

  it('completes a zero-length timer on its first step only', () => {
    const world = createWorld();
    const entity = world.spawn({ component: Timer, data: { seconds: 0 } }).unwrap();
    expect(timerFraction(timerOf(world, entity))).toBe(1);
    step(world, 0.016);
    expect(timerOf(world, entity).finishedCount).toBe(1);
    step(world, 0.016);
    expect(timerOf(world, entity).finishedCount).toBe(0);
  });

  it('stops while paused and resumes where it was', () => {
    const world = createWorld();
    const entity = world.spawn({ component: Timer, data: { seconds: 1, paused: true } }).unwrap();
    step(world, 0.1);
    expect(timerOf(world, entity).elapsed).toBe(0);
    world.set(entity, Timer, { paused: false }).unwrap();
    step(world, 0.1);
    expect(timerOf(world, entity).elapsed).toBeCloseTo(0.1, 5);
  });

  it('follows the time scale on the update clock and ignores it on the unscaled clock', () => {
    const world = createWorld();
    const scaled = world.spawn({ component: Timer, data: { seconds: 1 } }).unwrap();
    const raw = world
      .spawn({ component: Timer, data: { seconds: 1, clock: TimerClock.unscaled } })
      .unwrap();
    const lease = world.acquireTimeScale(0).unwrap();
    step(world, 0.05);
    expect(timerOf(world, scaled).elapsed).toBe(0);
    expect(timerOf(world, raw).elapsed).toBeCloseTo(0.05, 5);
    lease.set(0.5).unwrap();
    step(world, 0.05);
    expect(timerOf(world, scaled).elapsed).toBeCloseTo(0.025, 5);
    expect(timerOf(world, raw).elapsed).toBeCloseTo(0.1, 5);
    lease.release();
  });

  it('advances fixed-clock timers once per fixed step, including catch-up', () => {
    const world = createWorld({ time: { fixedDeltaSeconds: 0.02, maxStepsPerUpdate: 4 } });
    const fixed = world
      .spawn({
        component: Timer,
        data: { seconds: 0.02, mode: TimerMode.repeat, clock: TimerClock.fixed },
      })
      .unwrap();
    const frame = world.spawn({ component: Timer, data: { seconds: 10 } }).unwrap();
    let completions = 0;
    world
      .addSystem(
        FixedUpdate,
        defineSystem({
          name: 'count-fixed-completions',
          after: [TimerFixedSet],
          queries: [],
          fn: () => {
            completions += timerOf(world, fixed).finishedCount;
          },
        }),
      )
      .unwrap();
    step(world, 0.06);
    expect(completions).toBe(3);
    expect(timerOf(world, frame).elapsed).toBeCloseTo(0.06, 5);
  });

  it('despawns its entity on completion when asked to', () => {
    const world = createWorld();
    const lifetime = world
      .spawn({ component: Timer, data: { seconds: 0.05, onFinish: TimerFinish.despawn } })
      .unwrap();
    const kept = world.spawn({ component: Timer, data: { seconds: 0.05 } }).unwrap();
    step(world, 0.02);
    expect(alive(world, lifetime)).toBe(true);
    step(world, 0.05);
    expect(alive(world, lifetime)).toBe(false);
    expect(alive(world, kept)).toBe(true);
  });
});

describe('Tween', () => {
  it('moves a Transform field of its own entity and lands exactly on the end value', () => {
    const world = createWorld();
    const entity = world
      .spawn(
        { component: Transform, data: {} },
        { component: Timer, data: { seconds: 0.2 } },
        {
          component: Tween,
          data: { component: Transform.name, field: 'pos', from: [0, 1, 0, 0], to: [4, 1, 2, 0] },
        },
      )
      .unwrap();
    step(world, 0.05);
    expect(Array.from(world.get(entity, Transform).unwrap().pos)).toEqual([1, 1, 0.5]);
    step(world, 0.1);
    step(world, 0.1);
    expect(Array.from(world.get(entity, Transform).unwrap().pos)).toEqual([4, 1, 2]);
    world.set(entity, Transform, { pos: [9, 9, 9] }).unwrap();
    step(world, 0.1);
    expect(Array.from(world.get(entity, Transform).unwrap().pos)).toEqual([9, 9, 9]);
  });

  it('eases a scalar field on another entity and returns with pingPong', () => {
    const world = createWorld({ time: { maxDeltaSeconds: 10 } });
    const light = world.spawn({ component: Glow, data: {} }).unwrap();
    world
      .spawn(
        { component: Timer, data: { seconds: 1, mode: TimerMode.repeat } },
        {
          component: Tween,
          data: {
            target: light,
            component: Glow.name,
            field: 'intensity',
            from: [0, 0, 0, 0],
            to: [8, 0, 0, 0],
            ease: TweenEase.quadIn,
            mode: TweenMode.pingPong,
          },
        },
      )
      .unwrap();
    step(world, 0.25);
    expect(world.get(light, Glow).unwrap().intensity).toBeCloseTo(8 * 0.25, 5);
    step(world, 0.25);
    expect(world.get(light, Glow).unwrap().intensity).toBeCloseTo(8, 5);
    step(world, 0.25);
    expect(world.get(light, Glow).unwrap().intensity).toBeCloseTo(8 * 0.25, 5);
  });

  it('keeps a rotation tween on the unit sphere', () => {
    const world = createWorld();
    const entity = world
      .spawn(
        { component: Transform, data: {} },
        { component: Timer, data: { seconds: 1 } },
        {
          component: Tween,
          data: { component: Transform.name, field: 'quat', from: [0, 0, 0, 1], to: [0, 1, 0, 0] },
        },
      )
      .unwrap();
    step(world, 0.05);
    const quat = world.get(entity, Transform).unwrap().quat;
    expect(Math.hypot(quat[0] ?? 0, quat[1] ?? 0, quat[2] ?? 0, quat[3] ?? 0)).toBeCloseTo(1, 5);
  });

  it('does not write while the clock is stopped', () => {
    const world = createWorld();
    const entity = world
      .spawn(
        { component: Glow, data: {} },
        { component: Timer, data: { seconds: 1 } },
        {
          component: Tween,
          data: { component: Glow.name, field: 'intensity', to: [1, 0, 0, 0] },
        },
      )
      .unwrap();
    step(world, 0.05);
    const lease = world.acquireTimeScale(0).unwrap();
    step(world, 0.05);
    world.set(entity, Glow, { intensity: 7 }).unwrap();
    step(world, 0.05);
    expect(world.get(entity, Glow).unwrap().intensity).toBe(7);
    lease.release();
  });

  it('ends a tween whose target is gone', () => {
    const world = createWorld();
    const target = world.spawn({ component: Glow, data: {} }).unwrap();
    const tween = world
      .spawn(
        { component: Timer, data: { seconds: 1, mode: TimerMode.repeat } },
        {
          component: Tween,
          data: { target, component: Glow.name, field: 'intensity', to: [1, 0, 0, 0] },
        },
      )
      .unwrap();
    step(world, 0.016);
    world.despawn(target).unwrap();
    step(world, 0.016);
    expect(alive(world, tween)).toBe(false);
  });

  it('reports a field that cannot be tweened', () => {
    const world = createWorld();
    world
      .spawn(
        { component: Counter, data: {} },
        { component: Timer, data: {} },
        { component: Tween, data: { component: Counter.name, field: 'value' } },
      )
      .unwrap();
    const result = world.update(0.016);
    expect(result.ok).toBe(false);
    if (!result.ok)
      expect((result.error as { detail: { cause: { code: string } } }).detail.cause.code).toBe(
        'tween-binding-invalid',
      );
  });
});

describe('registerTimers', () => {
  it('shares one system pair between nested owners', () => {
    const world = new World();
    world.components.register(Timer).unwrap();
    world.components.register(Tween).unwrap();
    const first = registerTimers(world);
    const second = registerTimers(world);
    const entity = world.spawn({ component: Timer, data: { seconds: 1 } }).unwrap();
    first();
    step(world, 0.1);
    expect(timerOf(world, entity).elapsed).toBeCloseTo(0.1, 5);
    second();
    step(world, 0.1);
    expect(timerOf(world, entity).elapsed).toBeCloseTo(0.1, 5);
  });
});
