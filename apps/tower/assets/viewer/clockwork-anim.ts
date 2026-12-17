import {
  type EntityHandle,
  Time,
  Update,
  type World,
  defineSystem,
} from '@forgeax/engine/ecs';
import {
  Name,
  PropagateTransforms,
  Transform,
  sceneEntity,
  worldResolveSceneEntity,
} from '@forgeax/engine/scene';
import {
  CLOCKWORK_CAPTURE_TIMESTAMPS,
  CLOCKWORK_GEARS,
  type ClockworkCaptureTimestamp,
  type ClockworkState,
  solveClockworkState,
} from '../shared/clockwork-contract.ts';

/** Canonical SceneAsset entity keys expected from `scene.pack.ts` for animated 3D clockwork parts. */
export const CLOCKWORK_ENTITY_KEYS = Object.freeze({
  hourHand: 'clock-hour-hand',
  minuteHand: 'clock-minute-hand',
  innerRing: 'clock-inner-ring',
  gears: Object.freeze([
    CLOCKWORK_GEARS[0]!.id, // 'gear-drive-36'
    CLOCKWORK_GEARS[1]!.id, // 'gear-mid-24'
    CLOCKWORK_GEARS[2]!.id, // 'gear-small-16'
    CLOCKWORK_GEARS[3]!.id, // 'gear-aux-20'
  ] as const),
});

export const CLOCKWORK_SPEED_MIN = 0.0;
export const CLOCKWORK_SPEED_MAX = 8.0;
export const CLOCKWORK_DEFAULT_SPEED = 1.0;
export const CLOCKWORK_SPEED_PRESETS = Object.freeze([0.25, 0.5, 1, 2, 4] as const);

export interface ClockworkAnimOptions {
  /** Scene sourceKey used to resolve entities (defaults to `'scene/sanctuary'`). */
  readonly sceneSourceKey?: string;
  /** Initial simulation clock in seconds (default `0`). */
  readonly initialTimeSec?: number;
  /** Whether animation starts playing (default `true`). */
  readonly initialPlaying?: boolean;
  /** Initial speed multiplier (default `1.0`). */
  readonly initialSpeed?: number;
}

export interface ClockworkAnimController {
  readonly isPlaying: () => boolean;
  readonly setPlaying: (playing: boolean) => void;
  readonly togglePlaying: () => boolean;
  readonly getSpeed: () => number;
  readonly setSpeed: (speed: number) => void;
  readonly getTimeSec: () => number;
  /** Deterministic instant jump to any timestamp `timeSec` (updates `Transform.quat` immediately). */
  readonly setTimeSec: (timeSec: number) => ClockworkState;
  /** Jump to canonical capture timestamps `t0 = 0`, `t1 = 35`, `t2 = 75` (or any custom seconds). */
  readonly jumpToTimestamp: (
    timestampSec: ClockworkCaptureTimestamp | number,
    options?: { readonly pause?: boolean },
  ) => ClockworkState;
  readonly getState: () => ClockworkState;
  readonly getResolvedEntityCount: () => number;
  readonly dispose: () => void;
}

declare module '@forgeax/engine/plugin' {
  interface EngineContextServices {
    clockworkAnim: ClockworkAnimController;
  }
}

export const CLOCKWORK_ANIM_GLOBAL_SYMBOL = Symbol.for('astral-clocktower/clockwork-anim');

let activeClockworkAnimController: ClockworkAnimController | undefined;

export function getActiveClockworkAnimController(): ClockworkAnimController | undefined {
  return (
    activeClockworkAnimController ??
    ((globalThis as Record<symbol, unknown>)[CLOCKWORK_ANIM_GLOBAL_SYMBOL] as
      | ClockworkAnimController
      | undefined)
  );
}

export function setActiveClockworkAnimController(
  controller: ClockworkAnimController | undefined,
): void {
  activeClockworkAnimController = controller;
  const g = globalThis as Record<symbol, unknown>;
  if (controller === undefined) {
    delete g[CLOCKWORK_ANIM_GLOBAL_SYMBOL];
  } else {
    g[CLOCKWORK_ANIM_GLOBAL_SYMBOL] = controller;
  }
}

function clampSpeed(value: number): number {
  if (!Number.isFinite(value)) return CLOCKWORK_DEFAULT_SPEED;
  return Math.max(CLOCKWORK_SPEED_MIN, Math.min(CLOCKWORK_SPEED_MAX, value));
}

function normalizeTimeSec(value: number): number {
  if (!Number.isFinite(value) || value < 0) return 0;
  return value;
}

/**
 * Pure analytical Z-axis rotation quaternion (`[0, 0, sin(theta/2), cos(theta/2)]`)
 * matching `clockwork-contract.ts` (+Z axis, negative = clockwise from +Z).
 */
export function writeZRotationQuat(out: [number, number, number, number], angleRad: number): void {
  const half = angleRad * 0.5;
  out[0] = 0;
  out[1] = 0;
  out[2] = Math.sin(half);
  out[3] = Math.cos(half);
}

function tryResolveClockworkEntity(
  world: World,
  sceneRoot: EntityHandle | undefined,
  sceneSourceKey: string,
  primaryKey: string,
  fallbackNames: readonly string[],
): EntityHandle | undefined {
  if (sceneRoot !== undefined) {
    const direct = worldResolveSceneEntity(world, sceneRoot, sceneEntity(sceneSourceKey, primaryKey));
    if (direct.ok) return direct.value;
    for (const alt of fallbackNames) {
      const res = worldResolveSceneEntity(world, sceneRoot, sceneEntity(sceneSourceKey, alt));
      if (res.ok) return res.value;
    }
  }

  // Graceful fallback: scan Name component if sceneRoot binding used a nested/renamed key.
  const targets = new Set<string>([
    primaryKey.toLowerCase(),
    ...fallbackNames.map((n) => n.toLowerCase()),
  ]);
  const queryRes = world.query({ read: [Name, Transform] });
  if (!queryRes.ok) return undefined;
  for (const row of queryRes.value) {
    if (targets.has(row.get(Name).value.trim().toLowerCase())) {
      return row.entity;
    }
  }
  return undefined;
}

/**
 * Installs the deterministic 3D clockwork animation system on `world`.
 *
 * Updates `Transform.quat` of:
 * - `clock-hour-hand`
 * - `clock-minute-hand`
 * - `clock-inner-ring`
 * - 4 interlocking gears (`gear-drive-36`, `gear-mid-24`, `gear-small-16`, `gear-aux-20`)
 *
 * All rotations are driven strictly by `solveClockworkState(clockTimeSec)` with zero
 * per-frame allocations, ensuring exact reproducible `SpotShadow` poses at `t0 = 0`,
 * `t1 = 35`, and `t2 = 75` seconds.
 */
export function installClockworkAnimation(
  world: World,
  sceneRoot: EntityHandle | undefined,
  options: ClockworkAnimOptions = {},
): ClockworkAnimController {
  const sceneSourceKey = options.sceneSourceKey ?? 'scene/sanctuary';

  const hourHand = tryResolveClockworkEntity(world, sceneRoot, sceneSourceKey, CLOCKWORK_ENTITY_KEYS.hourHand, [
    'clockwork-hour-hand',
    'Clockwork Hour Hand',
    'clock/hour-hand',
  ]);
  const minuteHand = tryResolveClockworkEntity(world, sceneRoot, sceneSourceKey, CLOCKWORK_ENTITY_KEYS.minuteHand, [
    'clockwork-minute-hand',
    'Clockwork Minute Hand',
    'clock/minute-hand',
  ]);
  const innerRing = tryResolveClockworkEntity(world, sceneRoot, sceneSourceKey, CLOCKWORK_ENTITY_KEYS.innerRing, [
    'clockwork-inner-ring',
    'Clockwork Inner Ring',
    'clock/inner-ring',
  ]);

  const gearEntities: readonly (EntityHandle | undefined)[] = CLOCKWORK_ENTITY_KEYS.gears.map(
    (gearId, idx) =>
      tryResolveClockworkEntity(world, sceneRoot, sceneSourceKey, gearId, [
        `clock-${gearId}`,
        `clockwork-${gearId}`,
        `clock-gear-${idx}`,
      ]),
  );

  const resolvedCount =
    (hourHand !== undefined ? 1 : 0) +
    (minuteHand !== undefined ? 1 : 0) +
    (innerRing !== undefined ? 1 : 0) +
    gearEntities.filter((g) => g !== undefined).length;

  let playing = options.initialPlaying ?? true;
  let speed = clampSpeed(options.initialSpeed ?? CLOCKWORK_DEFAULT_SPEED);
  let clockTimeSec = normalizeTimeSec(options.initialTimeSec ?? 0);
  let latestState: ClockworkState = solveClockworkState(clockTimeSec);

  // Reusable scratch tuple to keep hot Update ticks zero-allocation.
  const qScratch: [number, number, number, number] = [0, 0, 0, 1];

  const writeEntityAngle = (entity: EntityHandle | undefined, angleRad: number): void => {
    if (entity === undefined || !world.hasComponent(entity, Transform)) return;
    writeZRotationQuat(qScratch, angleRad);
    world.set(entity, Transform, { quat: qScratch }).unwrap();
  };

  const applyPose = (): ClockworkState => {
    latestState = solveClockworkState(clockTimeSec);
    writeEntityAngle(hourHand, latestState.hourAngleRad);
    writeEntityAngle(minuteHand, latestState.minuteAngleRad);
    writeEntityAngle(innerRing, latestState.innerRingAngleRad);
    for (let i = 0; i < gearEntities.length; i += 1) {
      writeEntityAngle(gearEntities[i], latestState.gearAnglesRad[i]!);
    }
    return latestState;
  };

  // Apply deterministic frame-0 pose immediately.
  applyPose();

  const system = defineSystem({
    name: 'astral-clocktower/clockwork-anim-update',
    before: [PropagateTransforms],
    queries: [],
    fn: () => {
      if (!playing || speed <= 0) return;
      const dt = world.hasResource(Time) ? Math.min(0.1, Math.max(0, world.getResource(Time).delta)) : 0;
      if (dt <= 0) return;
      clockTimeSec += dt * speed;
      applyPose();
    },
  });

  world.addSystem(Update, system).unwrap();

  let disposed = false;

  const controller: ClockworkAnimController = {
    isPlaying: () => playing,
    setPlaying: (next: boolean) => {
      playing = Boolean(next);
    },
    togglePlaying: () => {
      playing = !playing;
      return playing;
    },
    getSpeed: () => speed,
    setSpeed: (next: number) => {
      speed = clampSpeed(next);
    },
    getTimeSec: () => clockTimeSec,
    setTimeSec: (nextSec: number) => {
      clockTimeSec = normalizeTimeSec(nextSec);
      return applyPose();
    },
    jumpToTimestamp: (
      timestampSec: ClockworkCaptureTimestamp | number,
      jumpOptions?: { readonly pause?: boolean },
    ) => {
      if (jumpOptions?.pause === true) {
        playing = false;
      } else if (jumpOptions?.pause === false) {
        playing = true;
      }
      clockTimeSec = normalizeTimeSec(timestampSec);
      return applyPose();
    },
    getState: () => latestState,
    getResolvedEntityCount: () => resolvedCount,
    dispose: () => {
      if (disposed) return;
      disposed = true;
      world.removeSystem(Update, system).unwrap();
    },
  };

  return controller;
}

export { CLOCKWORK_CAPTURE_TIMESTAMPS };
