// action-state.ts — action mapping pure-function module for forgeax-engine.
//
// Derives per-frame ActionState[] from an InputBackendSample and an InputMap.
// Zero ECS/DOM dependencies; fully node-testable.
//
// charter awareness:
//   P3 explicit failure — unmapped action names return empty signal, never throw
//   P4 consistent abstraction — consumer only sees action name, never device

import type { GamepadAxisIndex, GamepadButtonIndex, InputBackendSample } from './input-snapshot';

// ─── Types ───────────────────────────────────────────────────────

/**
 * Closed discriminant union for mapping raw input sources to actions.
 * The `type` field is the discriminant; consumers switch on it with no `default`
 * branch (AC-08b: TypeScript checks exhaustiveness at compile time).
 */
export type ActionBinding =
  | { readonly type: 'key'; readonly key: string }
  /** Physical key position (`KeyboardEvent.code`), independent of the keyboard layout. */
  | { readonly type: 'code'; readonly code: string }
  | { readonly type: 'mouseButton'; readonly button: 0 | 1 | 2 }
  | { readonly type: 'gamepadButton'; readonly button: GamepadButtonIndex }
  | {
      readonly type: 'gamepadAxis';
      readonly axis: GamepadAxisIndex;
      /**
       * Sign applied to the raw axis value before aggregation.
       * - Omitted: contributes |value| (trigger semantics, e.g. right trigger on axis 2).
       * - `1`: contributes max(0, value) (positive direction).
       * - `-1`: contributes max(0, -value) (negative direction, e.g. left stick).
       */
      readonly sign?: 1 | -1;
    }
  /** One direction of a named virtual axis (on-screen stick or a configured virtual joystick). */
  | {
      readonly type: 'virtualAxis';
      readonly name: string;
      readonly axis: 'x' | 'y';
      readonly sign: 1 | -1;
    }
  /** A named on-screen button written through `VirtualControls.setButton`. */
  | { readonly type: 'virtualButton'; readonly name: string };

/**
 * An action definition in the InputMap: a semantic name + one or more bindings
 * to raw input sources, plus an optional per-action deadzone override.
 */
export interface ActionConfig {
  /** Semantic action name (e.g. 'jump', 'moveRight'). Referenced by snap.action(name). */
  readonly action: string;
  /** Raw input bindings that contribute to this action. Aggregated via OR/MAX. */
  readonly bindings: readonly ActionBinding[];
  /**
   * Per-action deadzone applied to analog strength remapping.
   * Default: 0.2 (Godot prior-art, F2). Analog values with |raw| < deadzone
   * produce strength=0. Values >= deadzone are linearly remapped into [0,1].
   */
  readonly deadzone?: number;
}

/**
 * Per-frame derived action state. Returned by deriveActionStates(); consumed
 * by snap.action(name) readpoints. All fields are frame-frozen (AC-11).
 */
export interface ActionState {
  readonly action: string;
  /** Resolved at frame sampling; radial vector reads use this value. */
  readonly deadzone: number;
  /** true when ANY binding contributes a press (OR aggregation). */
  readonly pressed: boolean;
  /**
   * true only on the frame when pressed transitions false→true.
   * One-frame lifetime; held state does not re-fire (AC-03).
   */
  readonly justPressed: boolean;
  /**
   * true only on the frame when pressed transitions true→false.
   * One-frame lifetime (AC-03).
   */
  readonly justReleased: boolean;
  /**
   * Deadzone-remapped analog strength in [0, 1]. Digital press → 1.0.
   * Analog values < deadzone → 0. Aggregate: MAX across bindings.
   */
  readonly strength: number;
  /**
   * Raw un-deadzoned magnitude in [0, 1]. Used by getVector (which applies its
   * own single radial deadzone to avoid per-axis deadzone stacking, F2).
   * Aggregate: MAX across bindings.
   */
  readonly raw: number;
}

/** Default per-action deadzone (Godot prior-art, F2). */
const DEFAULT_DEADZONE = 0.2;

// ─── Helpers ─────────────────────────────────────────────────────

/**
 * Inverse lerp: maps a value from [a, b] to [0, 1] linearly.
 * Returns 0 when val <= a, 1 when val >= b.
 */
function inverseLerp(a: number, b: number, val: number): number {
  if (val <= a) return 0;
  if (val >= b) return 1;
  return (val - a) / (b - a);
}

/**
 * Deadzone remap: maps |raw| from [deadzone, 1] to [0, 1].
 * |raw| < deadzone → 0. |raw| >= deadzone → inverse_lerp(deadzone, 1, |raw|).
 */
function applyDeadzone(rawAbs: number, deadzone: number): number {
  return rawAbs < deadzone ? 0 : inverseLerp(deadzone, 1, rawAbs);
}

/**
 * Extract the raw contribution from a single binding against the sample.
 * Returns the raw magnitude before the action-level deadzone.
 *
 * - Digital types (key/code/mouseButton/gamepadButton/virtualButton): 1.0 if pressed, 0 otherwise.
 * - Analog types (gamepadAxis/virtualAxis): the magnitude in the bound direction, in [0, 1].
 */
function gamepadButtonContribution(button: GamepadButtonIndex, sample: InputBackendSample) {
  for (const slot of sample.gamepads ?? []) {
    if (slot.standardMapping && slot.pressed.has(button)) return 1;
  }
  return 0;
}

/** Largest magnitude across all connected standard-mapping slots (D-9). */
function gamepadAxisContribution(
  axis: GamepadAxisIndex,
  sign: 1 | -1 | undefined,
  sample: InputBackendSample,
): number {
  let maxRawAbs = 0;
  for (const slot of sample.gamepads ?? []) {
    if (!slot.standardMapping) continue;
    const rawAxis = slot.axes[axis];
    const v = sign === undefined ? Math.abs(rawAxis) : Math.max(0, rawAxis * sign);
    if (v > maxRawAbs) maxRawAbs = v;
  }
  return maxRawAbs;
}

function virtualAxisContribution(
  name: string,
  axis: 'x' | 'y',
  sign: 1 | -1,
  sample: InputBackendSample,
): number {
  for (const virtual of sample.virtualAxes ?? []) {
    if (virtual.name === name) return Math.min(1, Math.max(0, virtual[axis] * sign));
  }
  return 0;
}

function bindingContribution(binding: ActionBinding, sample: InputBackendSample): number {
  switch (binding.type) {
    case 'key':
      return sample.downKeys.has(binding.key) ? 1 : 0;
    case 'code':
      return sample.downCodes?.has(binding.code) === true ? 1 : 0;
    case 'mouseButton':
      return sample.buttons[binding.button] === true ? 1 : 0;
    case 'virtualButton':
      return sample.virtualButtons?.has(binding.name) === true ? 1 : 0;
    case 'gamepadButton':
      return gamepadButtonContribution(binding.button, sample);
    case 'gamepadAxis':
      return gamepadAxisContribution(binding.axis, binding.sign, sample);
    case 'virtualAxis':
      return virtualAxisContribution(binding.name, binding.axis, binding.sign, sample);
  }
}

// ─── deriveActionStates ──────────────────────────────────────────

/**
 * Derive per-frame action states from a backend sample and an InputMap.
 *
 * Pure function with no side effects. Called once per frame by the
 * frame-start scan system. The result is frozen into the InputSnapshot
 * so all snap.action() calls in the same frame see identical state (AC-11).
 *
 * @param sample - One frame's raw input backend sample (POD).
 * @param inputMap - ActionConfig array; duplicate action names → last-wins (D-8).
 * @param previouslyPressed - Previous snapshot's action readpoint for edge diff.
 *   Omitted on the first frame or when actions are not being tracked.
 * @returns ActionState[] with one entry per action name in inputMap (last-wins dedup).
 */
export function deriveActionStates(
  sample: InputBackendSample,
  inputMap: readonly ActionConfig[],
  previouslyPressed?: (action: string) => boolean,
): ActionState[] {
  // D-8: last-wins dedup — later configs overwrite earlier for same action name.
  const deduped = new Map<string, ActionConfig>();
  for (const config of inputMap) {
    deduped.set(config.action, config);
  }

  const results: ActionState[] = [];

  for (const config of deduped.values()) {
    const deadzone = config.deadzone ?? DEFAULT_DEADZONE;

    // Aggregate across all bindings: OR for pressed, MAX for strength/raw.
    let aggregatedPressed = false;
    let aggregatedStrength = 0;
    let aggregatedRaw = 0;

    for (const binding of config.bindings) {
      const rawAbs = bindingContribution(binding, sample);

      // Update raw: MAX aggregation.
      if (rawAbs > aggregatedRaw) aggregatedRaw = rawAbs;

      // Update pressed: need to consider analog deadzone threshold.
      if (rawAbs >= deadzone) {
        aggregatedPressed = true;
        const str = applyDeadzone(rawAbs, deadzone);
        if (str > aggregatedStrength) aggregatedStrength = str;
      }

      // Digital sources already contribute 1.0/0 rawAbs.
      // For digital, rawAbs=1.0 >= deadzone(0.2) → pressed=true, strength=applyDeadzone(1.0,0.2)=1.0.
    }

    // Edge detection: justPressed / justReleased from prev frame's pressed state.
    const prevPressed = previouslyPressed?.(config.action) ?? false;
    const justPressed = aggregatedPressed && !prevPressed;
    const justReleased = sample.focusReset !== true && !aggregatedPressed && prevPressed;

    results.push({
      action: config.action,
      deadzone,
      pressed: aggregatedPressed,
      justPressed,
      justReleased,
      strength: aggregatedStrength,
      raw: aggregatedRaw,
    });
  }

  return results;
}

// ─── getAxis / getVector ───────────────────────────────────────────

/**
 * Options for getVector deadzone override.
 */
export interface GetVectorOptions {
  /**
   * Override the default radial deadzone. When omitted, the deadzone is
   * computed as the average of the 4 per-action deadzones.
   */
  readonly deadzone?: number;
}

/**
 * Compose a 1D axis value from two opposing actions.
 *
 * Returns `strength(pos) - strength(neg)`, range [-1, 1].
 *
 * - Both registered: combines normally.
 * - One unregistered (E-3): contributes 0.
 * - Neither registered: returns 0.
 * - Same action for both ends (E-12): always 0.
 *
 * @param actionStates - Derived action states (from deriveActionStates).
 * @param neg - Action name for the negative direction (e.g. 'moveLeft').
 * @param pos - Action name for the positive direction (e.g. 'moveRight').
 */
export function getAxis(actionStates: readonly ActionState[], neg: string, pos: string): number {
  if (neg === pos) return 0;
  const find = (name: string) => actionStates.find((s) => s.action === name)?.strength ?? 0;
  return find(pos) - find(neg);
}

export function getVector(
  actionStates: readonly ActionState[],
  negX: string,
  posX: string,
  negY: string,
  posY: string,
  opts?: GetVectorOptions,
): { readonly x: number; readonly y: number } {
  const find = (name: string) => actionStates.find((s) => s.action === name);
  const posXState = find(posX);
  const negXState = find(negX);
  const posYState = find(posY);
  const negYState = find(negY);

  const x = (posXState?.raw ?? 0) - (negXState?.raw ?? 0);
  const y = (posYState?.raw ?? 0) - (negYState?.raw ?? 0);
  const deadzone =
    opts?.deadzone ??
    ((negXState?.deadzone ?? DEFAULT_DEADZONE) +
      (posXState?.deadzone ?? DEFAULT_DEADZONE) +
      (negYState?.deadzone ?? DEFAULT_DEADZONE) +
      (posYState?.deadzone ?? DEFAULT_DEADZONE)) /
      4;

  const length = Math.hypot(x, y);
  if (length <= deadzone) return { x: 0, y: 0 };
  const factor = length > 1 ? 1 / length : inverseLerp(deadzone, 1, length) / length;
  return { x: x * factor, y: y * factor };
}
