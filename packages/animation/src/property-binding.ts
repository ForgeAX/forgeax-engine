import type { Component, EntityHandle, World } from '@forgeax/engine-ecs';
import { worldRead } from '@forgeax/engine-ecs/world-read';
import {
  type AnimationPropertyChannel,
  type AnimationSampler,
  type AnimationTargetIdValue,
  err,
  ok,
  type Result,
} from '@forgeax/engine-types';
import { emitAnimationDiagnostic } from './animation-diagnostic';
import { AnimationPlayer } from './animation-player';
import { AnimationBindingError, type AnimationError } from './solver-errors';
import { isAnimationTargetId } from './target-id';

type Value = number | boolean | string | number[];
type ValueKind = 'number' | 'vector' | 'quaternion' | 'boolean' | 'string';
type PropertyErrorCode =
  | 'animation-property-binding-invalid'
  | 'animation-property-binding-conflict'
  | 'animation-property-binding-missing'
  | 'animation-property-target-stale'
  | 'animation-property-sampler-invalid';

interface Binding {
  readonly kind: ValueKind;
  readonly width: number;
  readonly write: (value: Value) => void;
}

const bindings = new WeakMap<World, Map<EntityHandle, Map<string, Binding>>>();
const validatedSamplers = new WeakSet<object>();
const FORBIDDEN_KEYS = new Set(['__proto__', 'prototype', 'constructor']);
const key = (target: string, name: string) => `${target}:${name}`;

const propErr = (
  code: PropertyErrorCode,
  player: number,
  target: string,
  name: string,
  extra?: { readonly entity?: number; readonly field?: string; readonly cause?: string },
) => new AnimationBindingError(code, { player, target, name, ...extra });

function kindOf(value: unknown): ValueKind | undefined {
  if (typeof value === 'number' || typeof value === 'string' || typeof value === 'boolean')
    return typeof value as ValueKind;
  if (Array.isArray(value) || (ArrayBuffer.isView(value) && !(value instanceof DataView)))
    return 'vector';
  return undefined;
}

function bind(
  world: World,
  player: EntityHandle,
  target: AnimationTargetIdValue,
  name: string,
  value: unknown,
  write: Binding['write'],
  quaternion = false,
): Result<() => void, AnimationError> {
  const invalid = () => err(propErr('animation-property-binding-invalid', player, target, name));
  const kind = quaternion ? 'quaternion' : kindOf(value);
  if (
    !world.get(player, AnimationPlayer).ok ||
    !isAnimationTargetId(target) ||
    name.length === 0 ||
    kind === undefined ||
    (kind === 'number' && !Number.isFinite(value))
  )
    return invalid();
  const isVec = kind === 'vector' || kind === 'quaternion';
  const width = isVec ? (value as ArrayLike<number>).length : 1;
  if (
    (isVec &&
      Array.from(value as ArrayLike<unknown>).some(
        (entry) => typeof entry !== 'number' || !Number.isFinite(entry),
      )) ||
    !Number.isSafeInteger(width) ||
    width < 1 ||
    (kind === 'quaternion' && width !== 4)
  )
    return invalid();
  let players = bindings.get(world);
  if (players === undefined) {
    players = new Map();
    bindings.set(world, players);
  }
  let properties = players.get(player);
  if (properties === undefined) {
    properties = new Map();
    players.set(player, properties);
  }
  const bindingKey = key(target, name);
  if (properties.has(bindingKey))
    return err(propErr('animation-property-binding-conflict', player, target, name));
  const binding = { kind, width, write };
  properties.set(bindingKey, binding);
  return ok(() => {
    if (properties?.get(bindingKey) === binding) properties.delete(bindingKey);
    if (properties?.size === 0) players?.delete(player);
  });
}

/** Compile a property path once. Keep the disposer for the object's lifetime. */
export function bindObjectProperty(
  world: World,
  player: EntityHandle,
  target: AnimationTargetIdValue,
  name: string,
  options: {
    readonly object: object;
    readonly path: readonly (string | number)[];
    readonly quaternion?: boolean;
  },
): Result<() => void, AnimationError> {
  const invalid = () => err(propErr('animation-property-binding-invalid', player, target, name));
  let owner = options.object as Record<string | number, unknown>;
  if (options.path.length === 0 || options.path.some((part) => FORBIDDEN_KEYS.has(String(part))))
    return invalid();
  for (let i = 0; i < options.path.length - 1; i++) {
    const part = options.path[i] as string | number;
    if (!Object.hasOwn(owner, part)) return invalid();
    const next = owner[part];
    if (next === null || typeof next !== 'object') return invalid();
    owner = next as typeof owner;
  }
  const field = options.path[options.path.length - 1] as string | number;
  if (!Object.hasOwn(owner, field)) return invalid();
  const value = owner[field];
  const vector = kindOf(value) === 'vector';
  const length = vector ? (value as ArrayLike<number>).length : 0;
  const descriptor = Object.getOwnPropertyDescriptor(owner, field);
  if (
    (vector && Object.isFrozen(value)) ||
    (descriptor?.writable === false && descriptor.set === undefined)
  )
    return invalid();
  return bind(
    world,
    player,
    target,
    name,
    value,
    (next) => {
      try {
        if (vector) {
          if (owner[field] !== value || (value as ArrayLike<number>).length !== length)
            throw propErr('animation-property-target-stale', player, target, name);
          const array = value as { [index: number]: number; length: number };
          for (let i = 0; i < length; i++) array[i] = (next as ArrayLike<number>)[i] as number;
        } else owner[field] = next;
      } catch (failure) {
        if (failure instanceof AnimationBindingError) throw failure;
        throw propErr('animation-property-target-stale', player, target, name, {
          cause: failure instanceof Error ? failure.message : String(failure),
        });
      }
    },
    options.quaternion,
  );
}

/** The schema and World.set own the value and change evidence, never a snapshot mutation. */
export function bindComponentProperty(
  world: World,
  player: EntityHandle,
  target: AnimationTargetIdValue,
  name: string,
  options: {
    readonly entity: EntityHandle;
    readonly component: Component;
    readonly field: string;
    readonly quaternion?: boolean;
  },
): Result<() => void, AnimationError> {
  const { entity, component, field } = options;
  const current = world.get(entity, component);
  const type = component.fields[field]?.type;
  if (
    !current.ok ||
    type === undefined ||
    !(
      type === 'string' ||
      type === 'bool' ||
      /^(?:f32|f64|[iu](?:8|16|32))$/.test(type) ||
      /^array<(?:f32|f64|[iu](?:8|16|32)),?\s*\d*>$/.test(type)
    )
  )
    return err(
      propErr('animation-property-binding-invalid', player, target, name, { entity, field }),
    );
  const length = world[worldRead].getArrayLength(entity, component, field);
  return bind(
    world,
    player,
    target,
    name,
    (current.value as Record<string, unknown>)[field],
    (value) => {
      if (
        length !== undefined &&
        world[worldRead].getArrayLength(entity, component, field) !== length
      )
        throw propErr('animation-property-target-stale', player, target, name, { entity, field });
      const written = world.set(entity, component, { [field]: value });
      if (!written.ok)
        throw propErr('animation-property-target-stale', player, target, name, {
          entity,
          cause: written.error.code,
        });
    },
    options.quaternion,
  );
}

export interface PropertyAccumulator {
  readonly channel: AnimationPropertyChannel;
  readonly clip: number;
  readonly channelIndex: number;
  readonly binding: Binding;
  values: number[];
  weight: number;
  discrete: Value;
  strongest: number;
}

function validatePropertySampler(
  player: EntityHandle,
  channel: AnimationPropertyChannel,
  binding: Binding,
): void {
  const { input, output, interpolation } = channel.sampler;
  const fail = () =>
    propErr('animation-property-sampler-invalid', player, channel.targetId, channel.binding);
  if (!validatedSamplers.has(channel.sampler)) {
    if (
      input.some((v, i) => !Number.isFinite(v) || (i > 0 && v <= (input[i - 1] as number))) ||
      (output instanceof Float32Array
        ? output.some((v) => !Number.isFinite(v))
        : output.some((v) => typeof v !== typeof output[0]))
    )
      throw fail();
    validatedSamplers.add(channel.sampler);
  }
  const discrete = binding.kind === 'string' || binding.kind === 'boolean';
  const isFloat = output instanceof Float32Array;
  if (
    (binding.kind === 'string' && typeof output[0] !== 'string') ||
    (binding.kind === 'boolean' && typeof output[0] !== 'boolean') ||
    (!isFloat && interpolation !== 'STEP') ||
    input.length === 0 ||
    output.length !== input.length * binding.width * (interpolation === 'CUBICSPLINE' ? 3 : 1) ||
    discrete !== !isFloat
  )
    throw fail();
}

export function accumulateProperty(
  world: World,
  player: EntityHandle,
  channel: AnimationPropertyChannel,
  time: number,
  weight: number,
  accumulators: Map<string, PropertyAccumulator>,
  clip: number,
  channelIndex: number,
  sample: (
    sampler: AnimationSampler,
    time: number,
    property: 'rotation' | 'weights',
  ) => number[] | undefined,
): void {
  const bindingKey = key(channel.targetId, channel.binding);
  const binding = bindings.get(world)?.get(player)?.get(bindingKey);
  if (binding === undefined)
    throw propErr('animation-property-binding-missing', player, channel.targetId, channel.binding);
  validatePropertySampler(player, channel, binding);
  const { input, output, interpolation } = channel.sampler;
  let acc = accumulators.get(bindingKey);
  if (acc === undefined) {
    acc = {
      channel,
      clip,
      channelIndex,
      binding,
      values: new Array<number>(binding.width).fill(0),
      weight: 0,
      discrete: 0,
      strongest: -1,
    };
    accumulators.set(bindingKey, acc);
  }
  if (!(output instanceof Float32Array)) {
    let low = 0;
    let high = input.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if ((input[mid] as number) <= time) low = mid + 1;
      else high = mid;
    }
    if (weight > acc.strongest) {
      acc.discrete = output[Math.max(0, low - 1)] as string | boolean;
      acc.strongest = weight;
    }
    return;
  }
  const values = sample(
    { input, output, interpolation },
    time,
    binding.kind === 'quaternion' ? 'rotation' : 'weights',
  );
  if (values === undefined || values.some((value) => !Number.isFinite(value)))
    throw propErr('animation-property-sampler-invalid', player, channel.targetId, channel.binding);
  const sign =
    binding.kind === 'quaternion' &&
    acc.weight > 0 &&
    values.reduce((dot, value, i) => dot + value * (acc?.values[i] ?? 0), 0) < 0
      ? -1
      : 1;
  for (let i = 0; i < values.length; i++)
    acc.values[i] = (acc.values[i] ?? 0) + weight * sign * (values[i] ?? 0);
  acc.weight += weight;
}

export function writeProperties(
  world: World,
  player: EntityHandle,
  accumulators: Map<string, PropertyAccumulator>,
): void {
  for (const {
    binding,
    values,
    weight,
    discrete,
    channel,
    clip,
    channelIndex,
  } of accumulators.values()) {
    try {
      if (binding.kind === 'string' || binding.kind === 'boolean') {
        binding.write(discrete);
        continue;
      }
      const divisor = binding.kind === 'quaternion' ? Math.hypot(...values) : weight;
      if (divisor <= 0) continue;
      for (let i = 0; i < values.length; i++) values[i] = (values[i] ?? 0) / divisor;
      binding.write(binding.kind === 'number' ? (values[0] as number) : values);
    } catch (failure) {
      reportPropertyFailure(world, player, channel, clip, channelIndex, failure);
    }
  }
}

export function clearPropertyBindings(world: World): void {
  bindings.delete(world);
}

export function reportPropertyFailure(
  world: World,
  player: EntityHandle,
  channel: AnimationPropertyChannel,
  clip: number,
  channelIndex: number,
  failure: unknown,
): void {
  if (!(failure instanceof AnimationBindingError)) throw failure;
  emitAnimationDiagnostic(
    world,
    {
      player,
      clip,
      channel: channelIndex,
      targetId: channel.targetId,
      binding: channel.binding,
      property: 'property',
      reason: 'property-invalid',
      cause: failure.code,
    },
    failure.hint,
  );
}
