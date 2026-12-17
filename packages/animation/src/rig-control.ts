// Action control over a rig: play or stop one source on a layer, with priority and an
// inertialized transition. This writes ordinary AnimationPlayer slot columns, so the
// result stays portable World state and game code may write the same columns itself.

import type { EntityHandle, World } from '@forgeax/engine-ecs';
import type { AssetHandle } from '@forgeax/engine-types';
import { err, ok, type Result } from '@forgeax/engine-types';
import { AnimationPlayer } from './animation-player';
import { AnimationBindingError } from './errors';
import type { RigState } from './rig';

/** Options of {@link Rig.play}. */
export interface RigPlayOptions {
  /** Inertialization length in seconds; 0 cuts. Default 0.2. */
  readonly duration?: number;
  /** A request is refused while a higher-priority action plays on the layer. Default 0. */
  readonly priority?: number;
  /** Default true. A one-shot clamps at its end until stopped or replaced. */
  readonly loop?: boolean;
  readonly speed?: number;
  readonly weight?: number;
  /** Start time in seconds. Default 0: retriggering restarts the clip. */
  readonly time?: number;
  /** World-local AnimationMask handle; 0 is unmasked. */
  readonly mask?: number;
}

/** Options of {@link Rig.stop}. */
export interface RigStopOptions {
  /** Inertialization length in seconds; 0 cuts. Default 0.2. */
  readonly duration?: number;
}

type ControlError = AnimationBindingError<'animation-rig-invalid'>;

function invalid(reason: string, entity: EntityHandle): ControlError {
  return new AnimationBindingError('animation-rig-invalid', { reason, entity });
}

/** Layer index for a name: 'base' or omitted is 0, a declared layer is its index + 1. */
export function rigLayerIndex(rig: RigState, layer: string | undefined): number {
  if (layer === undefined || layer === 'base') return 0;
  const index = rig.definition.layers?.findIndex((entry) => entry.name === layer) ?? -1;
  return index < 0 ? -1 : index + 1;
}

interface SlotColumns {
  clips: number[];
  times: number[];
  weights: number[];
  speeds: number[];
  masks: number[];
  layers: number[];
  loops: number[];
}

function readColumns(
  world: World,
  rig: RigState,
): Result<{ columns: SlotColumns; graph: number }, ControlError> {
  const player = world.get(rig.player, AnimationPlayer);
  if (!player.ok) return err(invalid('the rig player has no AnimationPlayer', rig.player));
  const ap = player.value;
  const count = ap.clips.length;
  const column = (values: ArrayLike<number>, fallback: number): number[] =>
    Array.from({ length: count }, (_, i) =>
      values.length === count ? (values[i] ?? fallback) : fallback,
    );
  return ok({
    graph: ap.graph as unknown as number,
    columns: {
      clips: Array.from(ap.clips as ArrayLike<number>),
      times: Array.from(ap.times),
      weights: Array.from(ap.weights),
      speeds: Array.from(ap.speeds),
      masks: column(ap.masks as ArrayLike<number>, 0),
      layers: column(ap.layers, 0),
      loops: column(ap.loops, ap.looping ? 1 : 0),
    },
  });
}

function writeColumns(world: World, player: EntityHandle, columns: SlotColumns): void {
  world
    .set(player, AnimationPlayer, {
      clips: columns.clips as never,
      times: columns.times,
      weights: columns.weights,
      speeds: columns.speeds,
      masks: columns.masks as never,
      layers: columns.layers,
      loops: columns.loops,
    })
    .unwrap();
}

function removeLayer(columns: SlotColumns, layer: number): void {
  for (let slot = columns.clips.length - 1; slot >= 0; slot--) {
    if (columns.layers[slot] !== layer) continue;
    for (const key of Object.keys(columns) as (keyof SlotColumns)[]) columns[key].splice(slot, 1);
  }
}

function checkDuration(rig: RigState, duration: number): ControlError | undefined {
  return Number.isFinite(duration) && duration >= 0
    ? undefined
    : invalid(`transition duration must be finite and non-negative: ${duration}`, rig.player);
}

/** Replace the source of one layer. Returns ok(false) when a higher priority plays. */
export function playOnRig(
  world: World,
  rig: RigState,
  layerName: string | undefined,
  clip: AssetHandle<'animation-clip'>,
  options: RigPlayOptions,
): Result<boolean, ControlError> {
  const layer = rigLayerIndex(rig, layerName);
  if (layer < 0) return err(invalid(`undeclared layer '${layerName}'`, rig.player));
  const duration = options.duration ?? 0.2;
  const durationError = checkDuration(rig, duration);
  if (durationError !== undefined) return err(durationError);
  const priority = options.priority ?? 0;
  if ((rig.layerPriority[layer] as number) > priority) return ok(false);
  const read = readColumns(world, rig);
  if (!read.ok) return read;
  if (read.value.graph !== 0)
    return err(invalid('rig actions drive direct playback; clear the graph first', rig.player));
  const columns = read.value.columns;
  removeLayer(columns, layer);
  columns.clips.push(clip as unknown as number);
  columns.times.push(options.time ?? 0);
  columns.weights.push(options.weight ?? 1);
  columns.speeds.push(options.speed ?? 1);
  columns.masks.push(options.mask ?? 0);
  columns.layers.push(layer);
  columns.loops.push(options.loop === false ? 0 : 1);
  writeColumns(world, rig.player, columns);
  rig.layerPriority[layer] = priority;
  rig.transition(duration);
  return ok(true);
}

/** Remove every slot of one layer and release its priority. */
export function stopOnRig(
  world: World,
  rig: RigState,
  layerName: string | undefined,
  options: RigStopOptions,
): Result<undefined, ControlError> {
  const layer = rigLayerIndex(rig, layerName);
  if (layer < 0) return err(invalid(`undeclared layer '${layerName}'`, rig.player));
  const duration = options.duration ?? 0.2;
  const durationError = checkDuration(rig, duration);
  if (durationError !== undefined) return err(durationError);
  const read = readColumns(world, rig);
  if (!read.ok) return read;
  removeLayer(read.value.columns, layer);
  writeColumns(world, rig.player, read.value.columns);
  rig.layerPriority[layer] = Number.NEGATIVE_INFINITY;
  rig.transition(duration);
  return ok(undefined);
}

/** Playback position of a layer's first slot, for end-of-action checks. */
export function layerClock(
  world: World,
  rig: RigState,
  layerName: string | undefined,
): { readonly time: number; readonly slot: number } | undefined {
  const layer = rigLayerIndex(rig, layerName);
  const player = world.get(rig.player, AnimationPlayer);
  if (layer < 0 || !player.ok) return undefined;
  const ap = player.value;
  for (let slot = 0; slot < ap.clips.length; slot++) {
    const slotLayer = ap.layers.length === ap.clips.length ? (ap.layers[slot] ?? 0) : 0;
    if (slotLayer === layer) return { time: ap.times[slot] ?? 0, slot };
  }
  return undefined;
}
