// gesture-recognizer.ts -- pure-function gesture state machines for
// forgeax-engine input (M5). Zero DOM / ECS dependencies: node-testable.
//
// charter awareness:
//   C-3 (single legal cross-frame state holder) -- the recognizer owns the
//     only sanctioned cross-frame gesture state. The browser backend stores
//     a `RecognizerState` in its closure (alongside prevGamepadFrame /
//     pointerMap / vjBindState) and threads it through `processGestureFrame`
//     every `sample()`. This module never mutates its inputs; it returns a
//     fresh `newState` the producer must store for the next frame.
//   D-3 clock decoupling -- all timers advance off the injected `now`
//     value, NOT off pointer-event arrival. An idle frame (empty phase
//     queue) still advances long-press timing, so recognition is decoupled
//     from event frequency (AC-16). The F-1 falsification test proves an
//     event-frequency-coupled impl fails.
//   D-4 dual channel -- returns continuous values (`newState.gesture`:
//     pinchScale / rotationAngle) plus a one-frame lifecycle event list
//     (`gestureEvents`). The backend forwards these as the optional
//     `gestures?` / `gestureEvents?` sample fields (D-4 / F1 precedent).
//   D-10 thresholds -- long-press 500ms + slop 10px, double-tap 350ms +
//     10px, swipe 0.5 px/ms over a 100ms window; exported as constants.
//   D-11 pinch/rotate -- lock the earliest two pointers, ignore a third;
//     2->1 emits end + freezes continuous values; a fresh pair emits begin
//     and resets to identity (1.0 / 0).

import type { PointerPhaseEvent, PointerType } from './input-snapshot';

// D-10 threshold defaults (LayaAir + Godot prior-art, plan-strategy section 2).
export const LONG_PRESS_DURATION_MS = 500;
export const LONG_PRESS_SLOP = 10;
export const DOUBLE_TAP_INTERVAL_MS = 350;
export const DOUBLE_TAP_DISTANCE = 10;
export const SWIPE_VELOCITY_THRESHOLD = 0.5;
export const SWIPE_WINDOW_MS = 100;

/** Swipe direction taken from the dominant displacement axis (D-10). */
const SWIPE_DIRECTIONS = ['left', 'right', 'up', 'down'] as const;
export type SwipeDirection = (typeof SWIPE_DIRECTIONS)[number];

/**
 * Continuous gesture values read each frame via `snap.gesture` (D-4).
 * Identity when no gesture is active or after a cancel/reset (AC-12):
 * pinchScale = 1.0, rotationAngle = 0.
 */
export interface GestureState {
  readonly pinchScale: number;
  readonly rotationAngle: number;
}

/**
 * Closed discriminant union of gesture lifecycle + instantaneous events
 * (AC-13). One-frame lifecycle: an event appears in exactly one frame's
 * `gestureEvents`. Every member carries `pointerType` (narrowed union,
 * AC-19) so consumers can exhaustively switch on gesture kind AND device
 * type without a default branch.
 */
export type GestureEvent = {
  readonly pointerType: PointerType;
  readonly timestamp: number;
} & (
  | {
      readonly kind: `${'pinch' | 'rotate'}-${'begin' | 'end' | 'cancel'}`;
      readonly pointerIds: readonly [number, number];
    }
  | { readonly kind: 'swipe'; readonly pointerId: number; readonly direction: SwipeDirection }
  | {
      readonly kind: 'long-press' | 'double-tap';
      readonly pointerId: number;
      readonly x: number;
      readonly y: number;
    }
);

/** Live position + device type for a pointer (subset of the backend pointerMap entry). */
export interface RecognizerPointer {
  readonly x: number;
  readonly y: number;
  readonly pointerType: PointerType;
}

/** Locked dual-finger tracker for pinch + rotate (D-11). */
export interface PinchRotateTracker {
  readonly pointerA: number;
  readonly pointerB: number;
  readonly initialDistance: number;
  /** Previous frame's raw atan2 angle; rotation accumulates frame deltas (D-11). */
  readonly lastAngle: number;
  readonly pointerType: PointerType;
}

/** Per-pointer long-press arming state (D-10). */
export interface LongPressTracker {
  readonly downTime: number;
  readonly x: number;
  readonly y: number;
  readonly pointerType: PointerType;
  readonly armed: boolean;
}

/** Timestamped position sample for swipe velocity (D-10, 100ms window). */
export interface SwipeSample {
  readonly t: number;
  readonly x: number;
  readonly y: number;
}

/** Last recorded tap for double-tap window matching (D-10). */
export interface TapRecord {
  readonly time: number;
  readonly x: number;
  readonly y: number;
}

interface PointerGestureTracker {
  readonly longPress: LongPressTracker;
  readonly swipeHistory: readonly SwipeSample[];
}

/**
 * The single legal cross-frame gesture state (C-3). Immutable: each
 * `processGestureFrame` returns a fresh copy; the producer stores it for
 * the next frame. `gesture` is the current continuous value read by
 * `snap.gesture` -- live during pinch, frozen after a 2->1 end, identity
 * after cancel/reset or when no gesture ever activated.
 */
export interface RecognizerState {
  readonly pinch: PinchRotateTracker | null;
  readonly gesture: GestureState;
  readonly pointers: ReadonlyMap<number, PointerGestureTracker>;
  readonly lastTap: TapRecord | null;
}

/** Result of processing one frame of phase events (D-4 dual channel). */
export interface GestureFrameResult {
  readonly newState: RecognizerState;
  readonly gestureEvents: readonly GestureEvent[];
}

/** Identity continuous value (AC-12): no scale, no rotation. */
export const IDENTITY_GESTURE: GestureState = Object.freeze({ pinchScale: 1, rotationAngle: 0 });

/** Fresh recognizer state with no active gestures. */
export function createRecognizerState(): RecognizerState {
  return {
    pinch: null,
    gesture: IDENTITY_GESTURE,
    pointers: new Map(),
    lastTap: null,
  };
}

// ─── pure math helpers ───────────────────────────────────────────────

/** Wrap an angle to (-PI, PI] so accumulated rotation never jumps a full turn. */
function normalizeAngle(a: number): number {
  let r = a;
  while (r > Math.PI) r -= 2 * Math.PI;
  while (r <= -Math.PI) r += 2 * Math.PI;
  return r;
}

function dominantDirection(dx: number, dy: number): SwipeDirection {
  return Math.abs(dx) >= Math.abs(dy)
    ? dx >= 0
      ? SWIPE_DIRECTIONS[1]
      : SWIPE_DIRECTIONS[0]
    : dy >= 0
      ? SWIPE_DIRECTIONS[3]
      : SWIPE_DIRECTIONS[2];
}

/**
 * AC-19 real consumption path: exhaustive switch on `PointerType` with no
 * default branch. Every gesture event's `pointerType` flows through here at
 * construction, so adding a 4th `PointerType` member fails to compile
 * (the function would then be able to return `undefined`, violating its
 * `PointerType` return type). This is the sanctioned AC-19 consumption
 * proof required by plan-strategy section 7 (M5 boundary).
 */
function narrowGesturePointerType(pt: PointerType): PointerType {
  switch (pt) {
    case 'mouse':
      return 'mouse';
    case 'pen':
      return 'pen';
    case 'touch':
      return 'touch';
  }
}

// ─── mutable per-frame working context ───────────────────────────────

interface WorkContext {
  pinch: PinchRotateTracker | null;
  gesture: { pinchScale: number; rotationAngle: number };
  pointers: Map<number, { longPress: LongPressTracker; swipeHistory: SwipeSample[] }>;
  lastTap: TapRecord | null;
  events: GestureEvent[];
}

function emitPinchLifecycle(
  ctx: WorkContext,
  phase: 'begin' | 'end' | 'cancel',
  tracker: PinchRotateTracker,
  now: number,
): void {
  const pointerIds: readonly [number, number] = [tracker.pointerA, tracker.pointerB];
  const pointerType = narrowGesturePointerType(tracker.pointerType);
  ctx.events.push({ kind: `pinch-${phase}`, pointerIds, pointerType, timestamp: now });
  ctx.events.push({ kind: `rotate-${phase}`, pointerIds, pointerType, timestamp: now });
}

function handleDown(ctx: WorkContext, ev: PointerPhaseEvent, now: number): void {
  // Arm a long-press timer + start a swipe velocity window + tap start.
  ctx.pointers.set(ev.pointerId, {
    longPress: {
      downTime: now,
      x: ev.x,
      y: ev.y,
      pointerType: ev.pointerType,
      armed: true,
    },
    swipeHistory: [{ t: now, x: ev.x, y: ev.y }],
  });
}

function handleMove(ctx: WorkContext, ev: PointerPhaseEvent, now: number): void {
  const tracker = ctx.pointers.get(ev.pointerId);
  if (tracker === undefined) return;
  const lp = tracker.longPress;
  if (lp.armed && Math.hypot(ev.x - lp.x, ev.y - lp.y) > LONG_PRESS_SLOP)
    tracker.longPress = { ...lp, armed: false };
  tracker.swipeHistory.push({ t: now, x: ev.x, y: ev.y });
  const cutoff = now - SWIPE_WINDOW_MS;
  while (
    tracker.swipeHistory.length > 1 &&
    tracker.swipeHistory[0] !== undefined &&
    tracker.swipeHistory[0].t < cutoff
  )
    tracker.swipeHistory.shift();
}

function detectSwipe(ctx: WorkContext, ev: PointerPhaseEvent, now: number): void {
  const hist = ctx.pointers.get(ev.pointerId)?.swipeHistory;
  const oldest = hist?.find((s) => s.t >= now - SWIPE_WINDOW_MS) ?? hist?.[0];
  if (!oldest) return;
  const dt = now - oldest.t;
  if (dt <= 0 || Math.hypot(ev.x - oldest.x, ev.y - oldest.y) / dt < SWIPE_VELOCITY_THRESHOLD)
    return;
  ctx.events.push({
    kind: 'swipe',
    pointerId: ev.pointerId,
    direction: dominantDirection(ev.x - oldest.x, ev.y - oldest.y),
    pointerType: narrowGesturePointerType(ev.pointerType),
    timestamp: now,
  });
}

function detectDoubleTap(ctx: WorkContext, ev: PointerPhaseEvent, now: number): void {
  const prev = ctx.lastTap;
  if (
    prev !== null &&
    now - prev.time <= DOUBLE_TAP_INTERVAL_MS &&
    Math.hypot(ev.x - prev.x, ev.y - prev.y) <= DOUBLE_TAP_DISTANCE
  ) {
    ctx.events.push({
      kind: 'double-tap',
      pointerId: ev.pointerId,
      x: ev.x,
      y: ev.y,
      pointerType: narrowGesturePointerType(ev.pointerType),
      timestamp: now,
    });
    ctx.lastTap = null;
    return;
  }
  ctx.lastTap = { time: now, x: ev.x, y: ev.y };
}

function endPinchIfMember(
  ctx: WorkContext,
  pointerId: number,
  phase: 'end' | 'cancel',
  now: number,
): void {
  const pinch = ctx.pinch;
  if (!pinch || (pinch.pointerA !== pointerId && pinch.pointerB !== pointerId)) return;
  emitPinchLifecycle(ctx, phase, pinch, now);
  ctx.pinch = null;
  if (phase === 'cancel') ctx.gesture = { pinchScale: 1, rotationAngle: 0 };
}

function tryLockPair(
  ctx: WorkContext,
  pointerMap: ReadonlyMap<number, RecognizerPointer>,
  now: number,
): void {
  if (ctx.pinch !== null || pointerMap.size < 2) return;
  const [idA, idB] = [...pointerMap.keys()].sort((a, b) => a - b);
  if (idA === undefined || idB === undefined) return;
  const a = pointerMap.get(idA);
  const b = pointerMap.get(idB);
  if (!a || !b) return;
  ctx.pinch = {
    pointerA: idA,
    pointerB: idB,
    initialDistance: Math.hypot(b.x - a.x, b.y - a.y) || 1,
    lastAngle: Math.atan2(b.y - a.y, b.x - a.x),
    pointerType: a.pointerType,
  };
  ctx.gesture = { pinchScale: 1, rotationAngle: 0 };
  emitPinchLifecycle(ctx, 'begin', ctx.pinch, now);
}

function updatePinchContinuous(
  ctx: WorkContext,
  pointerMap: ReadonlyMap<number, RecognizerPointer>,
): void {
  const pinch = ctx.pinch;
  if (!pinch) return;
  const a = pointerMap.get(pinch.pointerA);
  const b = pointerMap.get(pinch.pointerB);
  if (!a || !b) return;
  const curAngle = Math.atan2(b.y - a.y, b.x - a.x);
  ctx.gesture = {
    pinchScale: Math.hypot(b.x - a.x, b.y - a.y) / pinch.initialDistance,
    rotationAngle: ctx.gesture.rotationAngle + normalizeAngle(curAngle - pinch.lastAngle),
  };
  ctx.pinch = { ...pinch, lastAngle: curAngle };
}

function fireLongPresses(
  ctx: WorkContext,
  pointerMap: ReadonlyMap<number, RecognizerPointer>,
  now: number,
): void {
  const pinch = ctx.pinch;
  for (const [id, tracker] of ctx.pointers) {
    const lp = tracker.longPress;
    if (
      !lp.armed ||
      now - lp.downTime < LONG_PRESS_DURATION_MS ||
      !pointerMap.has(id) ||
      (pinch && (pinch.pointerA === id || pinch.pointerB === id))
    )
      continue;
    ctx.events.push({
      kind: 'long-press',
      pointerId: id,
      x: lp.x,
      y: lp.y,
      pointerType: narrowGesturePointerType(lp.pointerType),
      timestamp: now,
    });
    tracker.longPress = { ...lp, armed: false };
  }
}

export function processGestureFrame(
  phaseQueue: readonly PointerPhaseEvent[],
  pointerMap: ReadonlyMap<number, RecognizerPointer>,
  prevState: RecognizerState,
  now: number,
): GestureFrameResult {
  const ctx: WorkContext = {
    pinch: prevState.pinch,
    gesture: { ...prevState.gesture },
    pointers: new Map(
      [...prevState.pointers].map(([id, t]) => [
        id,
        { longPress: t.longPress, swipeHistory: [...t.swipeHistory] },
      ]),
    ),
    lastTap: prevState.lastTap,
    events: [],
  };
  for (const ev of phaseQueue) {
    if (ev.phase === 'down') handleDown(ctx, ev, now);
    else if (ev.phase === 'move') handleMove(ctx, ev, now);
    else {
      if (ev.phase === 'up') {
        detectSwipe(ctx, ev, now);
        detectDoubleTap(ctx, ev, now);
      }
      ctx.pointers.delete(ev.pointerId);
      endPinchIfMember(ctx, ev.pointerId, ev.phase === 'up' ? 'end' : 'cancel', now);
    }
  }
  tryLockPair(ctx, pointerMap, now);
  updatePinchContinuous(ctx, pointerMap);
  fireLongPresses(ctx, pointerMap, now);
  return {
    newState: {
      pinch: ctx.pinch,
      gesture: Object.freeze({ ...ctx.gesture }),
      pointers: ctx.pointers,
      lastTap: ctx.lastTap,
    },
    gestureEvents: ctx.events,
  };
}
