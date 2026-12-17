import { defineComponent } from '@forgeax/engine-ecs';

/** `once` stops at `seconds`; `repeat` wraps and keeps counting. */
export const TimerMode = { once: 0, repeat: 1 } as const;

/**
 * Which World clock advances the timer. `update` and `fixed` follow pause and
 * time scale; `unscaled` follows raw host time (menus shown while paused).
 */
export const TimerClock = { update: 0, fixed: 1, unscaled: 2 } as const;

/** `despawn` removes the timer's entity when a `once` timer completes. */
export const TimerFinish = { keep: 0, despawn: 1 } as const;

/**
 * Countdown on the World clock: a cooldown or delay on a gameplay entity, or a
 * lifetime with `onFinish: TimerFinish.despawn`. An entity that needs several
 * timers spawns one entity per timer.
 *
 * Written by the Scene timer system only: `elapsed` and `finishedCount`.
 * `finishedCount` is the number of completions in the step that just ran, so a
 * reader ordered after `TimerSet` never misses one. Restart by setting `elapsed: 0`.
 */
export const Timer = defineComponent('Timer', {
  seconds: { type: 'f32', default: 1 },
  elapsed: { type: 'f32', default: 0 },
  mode: { type: 'enum', default: TimerMode.once, labels: TimerMode },
  clock: { type: 'enum', default: TimerClock.update, labels: TimerClock },
  paused: { type: 'bool', default: false },
  onFinish: { type: 'enum', default: TimerFinish.keep, labels: TimerFinish },
  finishedCount: { type: 'u32', default: 0 },
});

/** Progress in [0, 1]. A zero-length timer is complete. */
export function timerFraction(timer: { readonly seconds: number; readonly elapsed: number }) {
  return timer.seconds > 0 ? Math.min(1, Math.max(0, timer.elapsed / timer.seconds)) : 1;
}

/** True once a `once` timer has reached `seconds`; a `repeat` timer never rests here. */
export function timerFinished(timer: { readonly seconds: number; readonly elapsed: number }) {
  return timer.elapsed >= timer.seconds;
}

/** Names accepted by `Tween.ease`; each maps to the same-named `easing` function. */
export const TweenEase = {
  linear: 0,
  quadIn: 1,
  quadOut: 2,
  quadInOut: 3,
  cubicIn: 4,
  cubicOut: 5,
  cubicInOut: 6,
  sineInOut: 7,
  expoOut: 8,
  backOut: 9,
  bounceOut: 10,
  elasticInOut: 11,
  smoothstep: 12,
} as const;

/** `pingPong` runs from, to and back to from within one timer period. */
export const TweenMode = { forward: 0, pingPong: 1 } as const;

const ZERO4 = new Float32Array(4);

/**
 * Writes `lerp(from, to, ease(progress))` to one float field each step. Progress,
 * duration, clock and pause come from the `Timer` on the same entity.
 *
 * `component` is the registered component name and `field` an `f32` or
 * `array<f32, 2..4>` field of it; only the field's lanes of `from` and `to` are
 * read. `target` defaults to the tween's own entity. `Transform.quat` is
 * renormalized after the lerp.
 */
export const Tween = defineComponent(
  'Tween',
  {
    target: { type: 'entity', default: null },
    component: { type: 'string' },
    field: { type: 'string' },
    from: { type: 'array<f32, 4>', default: ZERO4 },
    to: { type: 'array<f32, 4>', default: ZERO4 },
    ease: { type: 'enum', default: TweenEase.linear, labels: TweenEase },
    mode: { type: 'enum', default: TweenMode.forward, labels: TweenMode },
  },
  { requires: [Timer] },
);
