import type { PlatformEvent } from '@forgeax/engine-platform';
import { expect, test, vi } from 'vitest';
import { createNativePlatform } from '../platform.js';
import {
  createNativeFramePump,
  createNativeWindowRouter,
  type NativeWindowFacts,
  nativeWindowDisplay,
} from '../player-window.js';
import type { NativeHostSpi } from '../spi.js';

function setup(overrides: { setFullscreen?: (value: boolean) => boolean } = {}) {
  let facts: NativeWindowFacts = { width: 800, height: 600, scaleFactor: 2, visible: true };
  const platform = createNativePlatform({
    spi: { nowMs: () => 0 } as NativeHostSpi,
    initialDisplay: nativeWindowDisplay(facts),
  });
  const seen: PlatformEvent[] = [];
  platform.subscribe((event) => seen.push(event)).unwrap();
  const input = vi.fn();
  const close = vi.fn();
  const router = createNativeWindowRouter({
    platform,
    facts: () => facts,
    input,
    close,
    ...overrides,
  });
  return { platform, seen, input, close, router, set: (next: NativeWindowFacts) => (facts = next) };
}

test('publishes display changes in logical units and keeps the viewport while minimized', () => {
  const { platform, seen, router, set } = setup();
  set({ width: 1000, height: 500, scaleFactor: 2, visible: true });
  expect(router.route([{ kind: 'redraw' }])).toEqual({ closed: false, redraw: true });
  expect(seen).toEqual([
    {
      kind: 'display',
      display: {
        width: 500,
        height: 250,
        drawingWidth: 1000,
        drawingHeight: 500,
        pixelRatio: 2,
        safeArea: { x: 0, y: 0, width: 500, height: 250 },
      },
    },
  ]);
  set({ width: 0, height: 0, scaleFactor: 2, visible: true });
  router.route([]);
  expect(seen.at(-1)).toEqual({ kind: 'visibility', visible: false });
  expect(platform.visible()).toBe(false);
  expect(platform.display().unwrap().drawingWidth).toBe(1000);
  set({ width: 1000, height: 500, scaleFactor: 2, visible: true });
  router.route([]);
  expect(seen.at(-1)).toEqual({ kind: 'visibility', visible: true });
  expect(seen.filter((event) => event.kind === 'display')).toHaveLength(1);
});

test('stops at a close request and forwards surface loss and input', () => {
  const { seen, input, close, router } = setup();
  const move = { kind: 'pointer-move', x: 4, y: 6 } as const;
  router.route([move, { kind: 'surface-lost' }]);
  expect(input).toHaveBeenCalledWith(move, 2);
  expect(seen.map((event) => event.kind)).toEqual(['surface-lost']);
  expect(router.route([{ kind: 'close-requested' }, move])).toEqual({
    closed: true,
    redraw: false,
  });
  expect(close).toHaveBeenCalledTimes(1);
  expect(input).toHaveBeenCalledTimes(1);
});

test('toggles fullscreen on F11 and Alt+Enter without passing the shortcut to the game', () => {
  const setFullscreen = vi.fn((value: boolean) => value);
  const { input, router } = setup({ setFullscreen });
  router.route([
    { kind: 'key-down', code: 'F11', repeat: false },
    { kind: 'key-down', code: 'F11', repeat: true },
    { kind: 'key-down', code: 'Enter', altKey: true, repeat: false },
    { kind: 'key-down', code: 'Enter', repeat: false },
  ]);
  expect(setFullscreen.mock.calls).toEqual([[true], [false]]);
  expect(input).toHaveBeenCalledTimes(1);
  const plain = setup();
  plain.router.route([{ kind: 'key-down', code: 'F11', repeat: false }]);
  expect(plain.input).toHaveBeenCalledTimes(1);
});

test('runs a pending frame on redraw, retries a missed redraw and stops cleanly', () => {
  vi.useFakeTimers();
  try {
    let now = 0;
    let events: { kind: 'redraw' }[] = [];
    const requestRedraw = vi.fn();
    const pump = createNativeFramePump({
      poll: () => events.splice(0),
      requestRedraw,
      now: () => now,
      fail: (error) => {
        throw error;
      },
    });
    const { router } = setup();
    const stop = pump.start(router);
    const frame = vi.fn();
    pump.requestHostFrame(frame);
    expect(requestRedraw).toHaveBeenCalledTimes(1);
    expect(() => pump.requestHostFrame(frame)).toThrow('already pending');
    now = 10;
    vi.advanceTimersByTime(4);
    expect(frame).not.toHaveBeenCalled();
    expect(requestRedraw).toHaveBeenCalledTimes(1);
    now = 40;
    vi.advanceTimersByTime(4);
    expect(requestRedraw).toHaveBeenCalledTimes(2);
    events = [{ kind: 'redraw' }];
    vi.advanceTimersByTime(4);
    expect(frame).toHaveBeenCalledTimes(1);
    const cancelled = vi.fn();
    pump.requestHostFrame(cancelled)();
    events = [{ kind: 'redraw' }];
    vi.advanceTimersByTime(4);
    expect(cancelled).not.toHaveBeenCalled();
    pump.requestHostFrame(cancelled);
    stop();
    events = [{ kind: 'redraw' }];
    vi.advanceTimersByTime(40);
    expect(cancelled).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
});

test('projects mobile safe-area insets in logical units and emits display updates on inset changes', () => {
  let facts: NativeWindowFacts = {
    width: 2532,
    height: 1170,
    scaleFactor: 3,
    visible: true,
    safeAreaTop: 0,
    safeAreaRight: 47,
    safeAreaBottom: 21,
    safeAreaLeft: 47,
  };
  const initial = nativeWindowDisplay(facts);
  expect(initial).toEqual({
    width: 844,
    height: 390,
    drawingWidth: 2532,
    drawingHeight: 1170,
    pixelRatio: 3,
    safeArea: { x: 47, y: 0, width: 750, height: 369 },
  });

  const platform = createNativePlatform({
    spi: { nowMs: () => 0 } as NativeHostSpi,
    initialDisplay: initial,
  });
  const seen: PlatformEvent[] = [];
  platform.subscribe((event) => seen.push(event)).unwrap();
  const router = createNativeWindowRouter({
    platform,
    facts: () => facts,
    input: () => {},
    close: () => {},
  });

  facts = { ...facts, safeAreaLeft: 0, safeAreaRight: 0, safeAreaTop: 47, safeAreaBottom: 34 };
  router.route([{ kind: 'redraw' }]);
  expect(seen).toEqual([
    {
      kind: 'display',
      display: {
        width: 844,
        height: 390,
        drawingWidth: 2532,
        drawingHeight: 1170,
        pixelRatio: 3,
        safeArea: { x: 0, y: 47, width: 844, height: 309 },
      },
    },
  ]);
  platform.dispose();
});

test('continuous redraws share a single poll timer and resume through hidden polls', () => {
  vi.useFakeTimers();
  try {
    let visible = true;
    const now = vi.fn(() => 0);
    const poll = vi.fn(() => [{ kind: 'redraw' as const }]);
    const pump = createNativeFramePump({
      poll,
      now,
      fail: (error) => {
        throw error;
      },
    });
    const stop = pump.start({
      visible: () => visible,
      route: (events) => ({ closed: false, redraw: events[0]?.kind === 'redraw' }),
    });
    const next = vi.fn();
    pump.requestHostFrame(() => pump.requestHostFrame(next));
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersToNextTimer();
    expect(vi.getTimerCount()).toBe(1);
    visible = false;
    vi.advanceTimersToNextTimer();
    expect(next).not.toHaveBeenCalled();
    visible = true;
    vi.advanceTimersByTime(4);
    expect(next).toHaveBeenCalledTimes(1);
    expect(poll).toHaveBeenCalledTimes(3);
    expect(now).not.toHaveBeenCalled();
    stop();
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

function clockedWindow() {
  let visible = true;
  let nextId = 0;
  const ticks = new Map<number, () => void>();
  const displayClock = {
    requestAnimationFrame(callback: () => void) {
      const id = nextId++;
      ticks.set(id, callback);
      return id;
    },
    cancelAnimationFrame(id: number) {
      ticks.delete(id);
    },
  };
  const poll = vi.fn(() => [{ kind: 'redraw' as const }]);
  const fail = vi.fn();
  const pump = createNativeFramePump({ poll, displayClock, now: () => 0, fail });
  const stop = pump.start({
    visible: () => visible,
    route: (events) => ({ closed: false, redraw: events[0]?.kind === 'redraw' }),
  });
  return {
    pump,
    ticks,
    poll,
    fail,
    stop,
    setVisible(value: boolean) {
      visible = value;
    },
    tick() {
      const callbacks = [...ticks.values()];
      ticks.clear();
      for (const callback of callbacks) callback();
    },
  };
}

test('a visible frame follows the display tick and an in-frame request waits for the next tick', () => {
  vi.useFakeTimers();
  try {
    const host = clockedWindow();
    const next = vi.fn();
    host.pump.requestHostFrame(() => host.pump.requestHostFrame(next));
    vi.advanceTimersByTime(12);
    expect(host.poll).not.toHaveBeenCalled();
    expect(host.ticks.size).toBe(1);
    host.tick();
    expect(host.poll).toHaveBeenCalledTimes(1);
    expect(next).not.toHaveBeenCalled();
    expect(host.ticks.size).toBe(1);
    vi.advanceTimersByTime(12);
    host.tick();
    expect(next).toHaveBeenCalledTimes(1);
    expect(host.poll).toHaveBeenCalledTimes(2);
    host.stop();
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

test('silent display callbacks stay bounded and hidden windows resume through event polling', () => {
  vi.useFakeTimers();
  try {
    const host = clockedWindow();
    const next = vi.fn();
    host.pump.requestHostFrame(() => host.pump.requestHostFrame(next));
    vi.advanceTimersToNextTimer();
    expect(host.poll).toHaveBeenCalledTimes(1);
    expect(host.ticks.size).toBe(1);
    host.setVisible(false);
    vi.advanceTimersToNextTimer();
    expect(next).not.toHaveBeenCalled();
    host.tick();
    expect(host.poll).toHaveBeenCalledTimes(2);
    host.setVisible(true);
    vi.advanceTimersByTime(4);
    expect(next).toHaveBeenCalledTimes(1);
    host.pump.requestHostFrame(next)();
    host.tick();
    expect(next).toHaveBeenCalledTimes(1);
    host.pump.requestHostFrame(next);
    expect(host.ticks.size).toBe(1);
    host.stop();
    expect(host.ticks.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

test('a display tick without a redraw keeps the frame pending until a window redraw', () => {
  vi.useFakeTimers();
  try {
    const host = clockedWindow();
    host.poll.mockReturnValueOnce([]);
    const frame = vi.fn();
    host.pump.requestHostFrame(frame);
    host.tick();
    expect(frame).not.toHaveBeenCalled();
    expect(host.ticks.size).toBe(0);
    vi.advanceTimersByTime(4);
    expect(frame).toHaveBeenCalledTimes(1);
    host.stop();
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

test('failure during display-driven polling releases outstanding work', () => {
  vi.useFakeTimers();
  try {
    const host = clockedWindow();
    const error = new Error('poll failed');
    host.poll.mockImplementationOnce(() => {
      throw error;
    });
    host.pump.requestHostFrame(vi.fn());
    vi.advanceTimersToNextTimer();
    expect(host.fail).toHaveBeenCalledWith(error);
    expect(host.ticks.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    host.stop();
  } finally {
    vi.useRealTimers();
  }
});
