import {
  type CommandBuffer,
  type Component,
  defineSystem,
  defineSystemSet,
  ENTITY_NULL_RAW,
  type EntityHandle,
  FixedTime,
  FixedUpdate,
  type Query,
  Time,
  Update,
  type World,
} from '@forgeax/engine-ecs';
import { easing } from '@forgeax/engine-math';
import {
  Timer,
  TimerClock,
  TimerFinish,
  TimerMode,
  Tween,
  TweenEase,
  TweenMode,
} from '../components/timer';
import { Transform } from '../components/transform';
import { SceneError } from '../errors';
import { TransformFixedSet, TransformSet } from './propagate-transforms';

/** Order a reader `after: [TimerSet]` to see this frame's `finishedCount` and tween writes. */
export const TimerSet = defineSystemSet({ name: 'timer' });
/** The `FixedUpdate` counterpart of {@link TimerSet}, for `TimerClock.fixed` rows. */
export const TimerFixedSet = defineSystemSet({ name: 'timer-fixed' });

// Direct calls keep each site monomorphic; a function table boxes every result.
function ease(code: number, t: number): number {
  switch (code) {
    case TweenEase.quadIn:
      return easing.quadIn(t);
    case TweenEase.quadOut:
      return easing.quadOut(t);
    case TweenEase.quadInOut:
      return easing.quadInOut(t);
    case TweenEase.cubicIn:
      return easing.cubicIn(t);
    case TweenEase.cubicOut:
      return easing.cubicOut(t);
    case TweenEase.cubicInOut:
      return easing.cubicInOut(t);
    case TweenEase.sineInOut:
      return easing.sineInOut(t);
    case TweenEase.expoOut:
      return easing.expoOut(t);
    case TweenEase.backOut:
      return easing.backOut(t);
    case TweenEase.bounceOut:
      return easing.bounceOut(t);
    case TweenEase.elasticInOut:
      return easing.elasticInOut(t);
    case TweenEase.smoothstep:
      return easing.smoothstep(t);
    default:
      return easing.linear(t);
  }
}

/** One resolved `component.field`, shared by every tween that names it. */
interface TweenBinding {
  readonly component: Component;
  readonly field: string;
  readonly width: number;
  readonly quaternion: boolean;
  /** Reused `World.set` input: `{ [field]: number | Float32Array }`. */
  readonly patch: Record<string, number | Float32Array>;
  readonly lanes: Float32Array | undefined;
}

/**
 * Bindings by name are bounded by the distinct fields a game tweens. The handle
 * index skips string resolution on the per-step path; every tween owns its own
 * string handles, so it is dropped whole at a fixed size and refilled from names.
 */
interface TweenBindings {
  readonly byName: Map<string, TweenBinding>;
  readonly byHandle: Map<number, Map<number, TweenBinding>>;
  handles: number;
}

const MAX_HANDLE_BINDINGS = 4096;
const BINDINGS = new WeakMap<World, TweenBindings>();

function managedString(world: World, handle: number): string {
  const resolved = world.resolveUniqueRef<string>(handle as never);
  return resolved.ok ? resolved.value : '';
}

function resolveBinding(world: World, componentHandle: number, fieldHandle: number): TweenBinding {
  let bindings = BINDINGS.get(world);
  if (bindings === undefined) {
    bindings = { byName: new Map(), byHandle: new Map(), handles: 0 };
    BINDINGS.set(world, bindings);
  }
  const indexed = bindings.byHandle.get(componentHandle)?.get(fieldHandle);
  if (indexed !== undefined) return indexed;
  const componentName = managedString(world, componentHandle);
  const field = managedString(world, fieldHandle);
  const name = `${componentName}\0${field}`;
  let binding = bindings.byName.get(name);
  if (binding === undefined) {
    const component = world.components.resolve(componentName);
    const reflection = component?.fields[field];
    const length = reflection?.arrayMeta?.length;
    const scalar = reflection?.type === 'f32';
    const vector =
      reflection?.arrayMeta?.elementType === 'f32' &&
      length !== undefined &&
      length >= 2 &&
      length <= 4;
    if (component === undefined || (!scalar && !vector))
      throw new SceneError({
        code: 'tween-binding-invalid',
        expected: `Tween.component '${componentName}' registered with an f32 or array<f32, 2..4> field '${field}'`,
        hint: 'Name a registered component and one of its float fields, for example component: Transform.name, field: "pos".',
      });
    const lanes = vector ? new Float32Array(length as number) : undefined;
    binding = {
      component,
      field,
      width: lanes?.length ?? 1,
      quaternion: component === Transform && field === 'quat',
      patch: { [field]: lanes ?? 0 },
      lanes,
    };
    bindings.byName.set(name, binding);
  }
  if (bindings.handles >= MAX_HANDLE_BINDINGS) {
    bindings.byHandle.clear();
    bindings.handles = 0;
  }
  let byField = bindings.byHandle.get(componentHandle);
  if (byField === undefined) {
    byField = new Map();
    bindings.byHandle.set(componentHandle, byField);
  }
  byField.set(fieldHandle, binding);
  bindings.handles += 1;
  return binding;
}

function advance(timers: Query, dt: number, unscaledDt: number, fixed: boolean): void {
  for (const span of timers.spans().unwrap()) {
    const read = span.get(Timer);
    let write: typeof read | undefined;
    for (let row = 0; row < span.length; row += 1) {
      const clock = read.clock[row];
      if ((clock === TimerClock.fixed) !== fixed) continue;
      const step = clock === TimerClock.unscaled ? unscaledDt : dt;
      const seconds = (read.seconds[row] as number) > 0 ? (read.seconds[row] as number) : 0;
      const before = read.elapsed[row] as number;
      const repeat = read.mode[row] === TimerMode.repeat;
      let elapsed = before;
      let count = 0;
      // A zero-length timer keeps its first step in `elapsed`, so rest is observable.
      const resting = !repeat && before >= seconds && before > 0;
      if (read.paused[row] === 0 && step > 0 && !resting) {
        // Compare in the stored precision: 0.1 s stepped by 0.1 s completes.
        elapsed = Math.fround(before + step);
        if (repeat) {
          count = seconds > 0 ? Math.floor(elapsed / seconds) : 1;
          elapsed = seconds > 0 ? Math.max(0, elapsed - count * seconds) : 0;
        } else if (elapsed >= seconds) {
          count = 1;
          if (seconds > 0) elapsed = seconds;
        }
      }
      if (elapsed === before && count === read.finishedCount[row]) continue;
      write ??= span.mut(Timer);
      write.elapsed[row] = elapsed;
      write.finishedCount[row] = count;
    }
  }
}

function despawnFinished(timers: Query, commands: CommandBuffer, fixed: boolean): void {
  for (const span of timers.spans().unwrap()) {
    const timer = span.get(Timer);
    for (let row = 0; row < span.length; row += 1) {
      if (
        timer.finishedCount[row] !== 0 &&
        timer.onFinish[row] === TimerFinish.despawn &&
        timer.mode[row] === TimerMode.once &&
        (timer.clock[row] === TimerClock.fixed) === fixed
      )
        commands.despawn(span.entities[row] as EntityHandle);
    }
  }
}

/** Write the eased value into the binding's reused patch. */
function interpolate(
  binding: TweenBinding,
  from: ArrayLike<number>,
  to: ArrayLike<number>,
  base: number,
  eased: number,
): void {
  if (binding.lanes === undefined) {
    const start = from[base] as number;
    binding.patch[binding.field] = start + ((to[base] as number) - start) * eased;
    return;
  }
  let lengthSquared = 0;
  for (let lane = 0; lane < binding.width; lane += 1) {
    const start = from[base + lane] as number;
    const value = start + ((to[base + lane] as number) - start) * eased;
    binding.lanes[lane] = value;
    lengthSquared += value * value;
  }
  if (binding.quaternion && lengthSquared > 0) {
    const scale = 1 / Math.sqrt(lengthSquared);
    for (let lane = 0; lane < 4; lane += 1)
      binding.lanes[lane] = (binding.lanes[lane] as number) * scale;
  }
}

function applyTweens(
  world: World,
  tweens: Query,
  commands: CommandBuffer,
  dt: number,
  unscaledDt: number,
  fixed: boolean,
): void {
  for (const span of tweens.spans().unwrap()) {
    const timer = span.get(Timer);
    const tween = span.get(Tween);
    for (let row = 0; row < span.length; row += 1) {
      const clock = timer.clock[row];
      if ((clock === TimerClock.fixed) !== fixed || timer.paused[row] !== 0) continue;
      if ((clock === TimerClock.unscaled ? unscaledDt : dt) <= 0) continue;
      const seconds = (timer.seconds[row] as number) > 0 ? (timer.seconds[row] as number) : 0;
      const elapsed = timer.elapsed[row] as number;
      // A resting `once` tween has written its final value on the completing step.
      if (
        timer.mode[row] === TimerMode.once &&
        elapsed >= seconds &&
        elapsed > 0 &&
        timer.finishedCount[row] === 0
      )
        continue;
      let progress = seconds > 0 ? Math.min(1, elapsed / seconds) : 1;
      if (tween.mode[row] === TweenMode.pingPong) progress = 1 - Math.abs(2 * progress - 1);
      const eased = ease(tween.ease[row] as number, progress);
      const binding = resolveBinding(world, tween.component.get(row), tween.field.get(row));
      interpolate(binding, tween.from, tween.to, row * 4, eased);
      const self = span.entities[row] as EntityHandle;
      const target = tween.target[row] === ENTITY_NULL_RAW ? self : tween.target[row];
      const written = world.set(target as EntityHandle, binding.component, binding.patch);
      // A tween outlives neither its target nor the component it animates.
      if (!written.ok) commands.despawn(self);
    }
  }
}

function timerSystem(name: string, fixed: boolean) {
  return defineSystem({
    name,
    sets: [fixed ? TimerFixedSet : TimerSet],
    before: [fixed ? TransformFixedSet : TransformSet],
    queries: [{ write: [Timer] }, { read: [Timer, Tween] }],
    fn(world, [timers, tweens], commands) {
      const time = world.getResource(Time);
      const dt = fixed ? world.getResource(FixedTime).delta : time.delta;
      advance(timers, dt, time.unscaledDelta, fixed);
      applyTweens(world, tweens, commands, dt, time.unscaledDelta, fixed);
      despawnFinished(timers, commands, fixed);
    },
  });
}

/** Advances `update` and `unscaled` timers and applies their tweens, once per frame. */
export const AdvanceTimers = timerSystem('scene/advance-timers', false);
/** Advances `fixed` timers and applies their tweens, once per fixed step. */
export const AdvanceTimersFixed = timerSystem('scene/advance-timers-fixed', true);

const REGISTRATIONS = new WeakMap<World, number>();

/** Reference-counted like transform propagation: nested `scenePlugin` owners share one pair. */
export function registerTimers(world: World): () => void {
  const refs = REGISTRATIONS.get(world) ?? 0;
  if (refs === 0) {
    world.addSystem(Update, AdvanceTimers).unwrap();
    world.addSystem(FixedUpdate, AdvanceTimersFixed).unwrap();
  }
  REGISTRATIONS.set(world, refs + 1);
  let active = true;
  return () => {
    if (!active) return;
    active = false;
    const remaining = (REGISTRATIONS.get(world) ?? 1) - 1;
    if (remaining > 0) {
      REGISTRATIONS.set(world, remaining);
      return;
    }
    REGISTRATIONS.delete(world);
    BINDINGS.delete(world);
    world.removeSystem(FixedUpdate, AdvanceTimersFixed);
    world.removeSystem(Update, AdvanceTimers);
  };
}
