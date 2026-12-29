// Routes one poll of window events to the platform lifecycle and the input
// backend. Frame scheduling is not here: the host's frame request owns it.
import type { DisplayFacts } from '@forgeax/engine-platform';
import type { NativePlatform } from './platform.js';
import type { NativeWindowInputEvent } from './player-input.js';
import type { NativeHostSpi } from './spi.js';

export interface NativeWindowFacts {
  readonly width: number;
  readonly height: number;
  readonly scaleFactor: number;
  readonly visible: boolean;
  readonly fullscreen?: boolean;
  readonly safeAreaTop?: number;
  readonly safeAreaRight?: number;
  readonly safeAreaBottom?: number;
  readonly safeAreaLeft?: number;
}

export interface NativeWindowRouterOptions {
  readonly platform: NativePlatform;
  readonly facts: () => NativeWindowFacts;
  readonly input: (event: NativeWindowInputEvent, pixelRatio: number) => void;
  readonly close: () => void;
  /** Absent on hosts without a fullscreen switch; the shortcut then reaches the game. */
  readonly setFullscreen?: (fullscreen: boolean) => boolean;
}

export interface NativeWindowRouter {
  /** Returns whether the window asked to close and whether a redraw arrived. */
  route(events: readonly NativeWindowInputEvent[]): { closed: boolean; redraw: boolean };
  visible(): boolean;
}

function clampInset(value: number | undefined, limit: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return 0;
  return Math.min(value, limit);
}

function displayOf(facts: NativeWindowFacts): DisplayFacts {
  const scale = facts.scaleFactor > 0 ? facts.scaleFactor : 1;
  const width = facts.width / scale;
  const height = facts.height / scale;
  const left = clampInset(facts.safeAreaLeft, width);
  const right = clampInset(facts.safeAreaRight, Math.max(0, width - left));
  const top = clampInset(facts.safeAreaTop, height);
  const bottom = clampInset(facts.safeAreaBottom, Math.max(0, height - top));
  return {
    width,
    height,
    drawingWidth: facts.width,
    drawingHeight: facts.height,
    pixelRatio: scale,
    safeArea: {
      x: left,
      y: top,
      width: Math.max(0, width - left - right),
      height: Math.max(0, height - top - bottom),
    },
  };
}

/** Display facts for the platform's initial state. */
export function nativeWindowDisplay(facts: NativeWindowFacts): DisplayFacts {
  return displayOf(facts);
}

function isFullscreenToggle(
  event: Extract<NativeWindowInputEvent, { readonly kind: 'key-down' | 'key-up' }>,
): boolean {
  if (event.code === 'F11')
    return !event.ctrlKey && !event.altKey && !event.metaKey && !event.shiftKey;
  return event.code === 'Enter' && Boolean(event.altKey) && !event.ctrlKey && !event.metaKey;
}

function sameDisplayFacts(a: NativeWindowFacts, b: NativeWindowFacts): boolean {
  return (
    a.width === b.width &&
    a.height === b.height &&
    a.scaleFactor === b.scaleFactor &&
    (a.safeAreaTop ?? 0) === (b.safeAreaTop ?? 0) &&
    (a.safeAreaRight ?? 0) === (b.safeAreaRight ?? 0) &&
    (a.safeAreaBottom ?? 0) === (b.safeAreaBottom ?? 0) &&
    (a.safeAreaLeft ?? 0) === (b.safeAreaLeft ?? 0)
  );
}

export function createNativeWindowRouter(options: NativeWindowRouterOptions): NativeWindowRouter {
  const { platform, setFullscreen } = options;
  let facts = options.facts();
  // A minimized window may report a zero extent. Keep its last drawable viewport.
  let shown = facts;
  let fullscreen = facts.fullscreen ?? false;
  const drawable = () => facts.width > 0 && facts.height > 0;
  const visible = () => facts.visible && drawable();
  const syncFacts = () => {
    const wasVisible = visible();
    facts = options.facts();
    const changed = drawable() && !sameDisplayFacts(shown, facts);
    if (changed) shown = facts;
    if (wasVisible !== visible()) platform.pushEvent({ kind: 'visibility', visible: visible() });
    if (changed) platform.pushEvent({ kind: 'display', display: displayOf(shown) });
  };
  return {
    visible,
    route(events) {
      syncFacts();
      let redraw = false;
      for (const event of events) {
        if (event.kind === 'close-requested') {
          options.close();
          return { closed: true, redraw };
        }
        if (event.kind === 'redraw') redraw = true;
        else if (event.kind === 'surface-lost')
          platform.pushEvent({ kind: 'surface-lost', cause: event });
        else if (event.kind === 'key-down' && setFullscreen && isFullscreenToggle(event)) {
          if (!event.repeat) fullscreen = setFullscreen(!fullscreen);
        } else options.input(event, facts.scaleFactor);
      }
      return { closed: false, redraw };
    },
  };
}

export interface NativeFramePumpOptions {
  readonly poll: () => readonly NativeWindowInputEvent[];
  /** Omit on hosts that already deliver redraws on every visible poll. */
  readonly requestRedraw?: () => void;
  readonly displayClock?: NativeHostSpi['displayClock'];
  readonly now: () => number;
  readonly fail: (error: unknown) => void;
}

export interface NativeFramePump {
  /** The platform's host frame request: one pending frame, run when the window redraws. */
  readonly requestHostFrame: (callback: () => void) => () => void;
  /** Starts polling; returns the stop function. */
  start(router: NativeWindowRouter): () => void;
}

/**
 * The clock only wakes the poll. Visibility and redraw events still admit frames.
 * Hidden windows keep polling even when the OS suspends display callbacks.
 */
export function createNativeFramePump(options: NativeFramePumpOptions): NativeFramePump {
  let router: NativeWindowRouter | undefined;
  let pending: (() => void) | undefined;
  let retryRedrawAt = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let frameWake = false;
  let inPump = false;
  let stopped = false;
  const clock = options.displayClock;
  let tick: number | undefined;
  const stop = () => {
    stopped = true;
    if (timer !== undefined) clearTimeout(timer);
    if (tick !== undefined) clock?.cancelAnimationFrame(tick);
    timer = undefined;
    tick = undefined;
    pending = undefined;
  };
  const onDisplay = () => {
    tick = undefined;
    if (!frameWake || stopped) return;
    clearTimeout(timer);
    pumpOnce();
  };
  const schedule = (forFrame: boolean) => {
    if (stopped || (timer !== undefined && (!forFrame || frameWake))) return;
    if (timer !== undefined) clearTimeout(timer);
    frameWake = forFrame;
    if (forFrame && clock) {
      // A pause may suppress the next display signal before we observe visibility.
      // Keep one request across watchdog polls, even if signals stop indefinitely.
      tick ??= clock.requestAnimationFrame(onDisplay);
      timer = setTimeout(pumpOnce, 64);
    } else {
      timer = setTimeout(pumpOnce, forFrame ? 0 : 4);
    }
  };
  const requestRedraw = () => {
    if (!options.requestRedraw) return true;
    const now = options.now();
    if (now < retryRedrawAt) return false;
    options.requestRedraw();
    retryRedrawAt = now + 32;
    return true;
  };
  const pumpOnce = () => {
    timer = undefined;
    if (stopped || inPump || router === undefined) return;
    inPump = true;
    try {
      const { closed, redraw } = router.route(options.poll());
      if (closed) return stop();
      const visible = router.visible();
      if (redraw || !visible) retryRedrawAt = 0;
      if (redraw && visible && pending !== undefined) {
        const frame = pending;
        pending = undefined;
        frame();
      }
      // A compositor can coalesce a request without delivering another redraw event.
      schedule(visible && pending !== undefined && requestRedraw() && redraw);
    } catch (error) {
      stop();
      options.fail(error);
    } finally {
      inPump = false;
    }
  };
  return {
    requestHostFrame(callback) {
      if (pending !== undefined) throw new Error('A native frame is already pending');
      pending = callback;
      if (!inPump && router?.visible()) {
        try {
          requestRedraw();
          schedule(true);
        } catch (error) {
          stop();
          options.fail(error);
        }
      }
      return () => {
        if (pending === callback) pending = undefined;
      };
    },
    start(target) {
      router = target;
      schedule(false);
      return stop;
    },
  };
}
