// Optional state table over rig transitions. Plain data compiles to a step function
// that calls rig.play / rig.stop; it is a helper, not an execution boundary. Game
// code may drive rig.play directly, and keeps the current state name in its own
// component.

import type { World } from '@forgeax/engine-ecs';
import type { AnimationClip, AssetHandle } from '@forgeax/engine-types';
import { err, ok, type Result } from '@forgeax/engine-types';
import { AnimationBindingError } from './errors';
import { resolveAnimationAsset } from './resolve-animation-asset';
import type { Rig } from './rig';
import { rigState } from './rig';
import { layerClock } from './rig-control';

/** A closed condition vocabulary. Every condition of a transition must hold. */
export type AnimationStateCondition =
  | {
      readonly parameter: string;
      readonly op: '>' | '<' | '==';
      readonly value: number | boolean;
    }
  | { readonly trigger: string }
  /** The current state's clip has at most this many seconds left (one-shot states). */
  | { readonly timeRemaining: number };

export interface AnimationStateDefinition {
  readonly clip: AssetHandle<'animation-clip'>;
  /** 'base' (default) or a rig layer name. */
  readonly layer?: string;
  readonly loop?: boolean;
  readonly speed?: number;
  /** World-local AnimationMask handle. */
  readonly mask?: number;
}

export interface AnimationStateTransition {
  /** A state name, or '*' for any state other than `to`. */
  readonly from: string;
  readonly to: string;
  /** Inertialization seconds. Default 0.2. */
  readonly duration?: number;
  readonly priority?: number;
  readonly when?: readonly AnimationStateCondition[];
}

export interface AnimationStatesDefinition {
  readonly initial: string;
  readonly states: Readonly<Record<string, AnimationStateDefinition>>;
  /** Checked in order; the first transition whose conditions hold fires. */
  readonly transitions: readonly AnimationStateTransition[];
}

export interface AnimationStateInputs {
  readonly parameters?: Readonly<Record<string, number | boolean>>;
  readonly triggers?: readonly string[];
}

/** A compiled, reusable state table. */
export interface AnimationStates {
  readonly definition: AnimationStatesDefinition;
  /** Enter the initial state without a transition. */
  start(world: World, rig: Rig): Result<string, AnimationStatesError>;
  /** Fire at most one transition from `current`; returns the resulting state. */
  step(
    world: World,
    rig: Rig,
    current: string,
    inputs?: AnimationStateInputs,
  ): Result<string, AnimationStatesError>;
}

export type AnimationStatesError = AnimationBindingError<
  'animation-states-invalid' | 'animation-rig-invalid'
>;

function invalid(reason: string): AnimationBindingError<'animation-states-invalid'> {
  return new AnimationBindingError('animation-states-invalid', { reason });
}

function validate(definition: AnimationStatesDefinition, rig: Rig | undefined): string | undefined {
  const names = Object.keys(definition.states);
  if (!names.includes(definition.initial))
    return `initial state '${definition.initial}' is undeclared`;
  for (const transition of definition.transitions) {
    if (transition.from !== '*' && !names.includes(transition.from))
      return `transition from undeclared state '${transition.from}'`;
    if (!names.includes(transition.to)) return `transition to undeclared state '${transition.to}'`;
    const duration = transition.duration ?? 0.2;
    if (!Number.isFinite(duration) || duration < 0)
      return `transition ${transition.from}->${transition.to} needs a finite non-negative duration`;
    for (const condition of transition.when ?? []) {
      const problem = conditionProblem(condition);
      if (problem !== undefined) return problem;
    }
  }
  return rig === undefined ? undefined : layerProblem(definition, rig);
}

function conditionProblem(condition: AnimationStateCondition): string | undefined {
  if ('timeRemaining' in condition && !(condition.timeRemaining >= 0))
    return 'timeRemaining must be non-negative';
  if ('op' in condition && condition.op !== '>' && condition.op !== '<' && condition.op !== '==')
    return `unknown comparison '${String(condition.op)}'`;
  return undefined;
}

function layerProblem(definition: AnimationStatesDefinition, rig: Rig): string | undefined {
  for (const [name, state] of Object.entries(definition.states)) {
    const layer = state.layer ?? 'base';
    if (layer !== 'base' && !rig.definition.layers?.some((entry) => entry.name === layer))
      return `state '${name}' names undeclared layer '${layer}'`;
  }
  return undefined;
}

function conditionHolds(
  world: World,
  rig: Rig,
  state: AnimationStateDefinition,
  condition: AnimationStateCondition,
  inputs: AnimationStateInputs,
): boolean {
  if ('trigger' in condition) return inputs.triggers?.includes(condition.trigger) === true;
  if ('timeRemaining' in condition) {
    const live = rigState(world, rig.player);
    if (live === undefined) return false;
    const clock = layerClock(world, live, state.layer);
    const clip = resolveAnimationAsset<AnimationClip>(world, state.clip, 'animation-clip');
    if (clock === undefined || !clip.ok) return false;
    return clip.value.asset.duration - clock.time <= condition.timeRemaining;
  }
  const value = inputs.parameters?.[condition.parameter];
  if (value === undefined) return false;
  if (condition.op === '==') return value === condition.value;
  if (typeof value !== 'number' || typeof condition.value !== 'number') return false;
  return condition.op === '>' ? value > condition.value : value < condition.value;
}

function enter(
  rig: Rig,
  from: AnimationStateDefinition | undefined,
  to: AnimationStateDefinition,
  duration: number,
  priority: number,
): Result<boolean, AnimationStatesError> {
  const played = rig.play(to.layer, to.clip, {
    duration,
    priority,
    ...(to.loop === undefined ? {} : { loop: to.loop }),
    ...(to.speed === undefined ? {} : { speed: to.speed }),
    ...(to.mask === undefined ? {} : { mask: to.mask }),
  });
  if (!played.ok || !played.value) return played;
  // Leaving an upper layer releases it; the base layer always keeps a source.
  if (
    from !== undefined &&
    (from.layer ?? 'base') !== (to.layer ?? 'base') &&
    (from.layer ?? 'base') !== 'base'
  ) {
    const stopped = rig.stop(from.layer, { duration });
    if (!stopped.ok) return stopped;
  }
  return ok(true);
}

/** Validate and compile a state table. */
export function defineAnimationStates(
  definition: AnimationStatesDefinition,
): Result<AnimationStates, AnimationStatesError> {
  const reason = validate(definition, undefined);
  if (reason !== undefined) return err(invalid(reason));
  const states = definition.states;
  return ok({
    definition,
    start(world, rig) {
      const checked = validate(definition, rig);
      if (checked !== undefined) return err(invalid(checked));
      if (rigState(world, rig.player) === undefined) return err(invalid('the rig is disposed'));
      const initial = states[definition.initial] as AnimationStateDefinition;
      const entered = enter(rig, undefined, initial, 0, 0);
      return entered.ok ? ok(definition.initial) : entered;
    },
    step(world, rig, current, inputs = {}) {
      const state = states[current];
      if (state === undefined) return err(invalid(`unknown current state '${current}'`));
      for (const transition of definition.transitions) {
        if (transition.from !== current && (transition.from !== '*' || transition.to === current))
          continue;
        if (
          !(transition.when ?? []).every((condition) =>
            conditionHolds(world, rig, state, condition, inputs),
          )
        )
          continue;
        const target = states[transition.to] as AnimationStateDefinition;
        const entered = enter(
          rig,
          state,
          target,
          transition.duration ?? 0.2,
          transition.priority ?? 0,
        );
        if (!entered.ok) return entered;
        if (entered.value) return ok(transition.to);
      }
      return ok(current);
    },
  });
}
