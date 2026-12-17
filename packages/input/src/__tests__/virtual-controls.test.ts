// On-screen controls reach actions through the one input sample: the presentation
// realm writes them on the composite backend, and any realm that receives the
// sample (including an Engine Worker, by structured clone) derives the same actions.

import { describe, expect, it } from 'vitest';
import { type ActionConfig, deriveActionStates } from '../action-state';
import { makeCompositeBackend } from '../composite-backend';
import {
  createEmptyInputBackendSample,
  type InputBackend,
  type InputBackendSample,
  snapshotFromSample,
} from '../input-snapshot';

const MAP: readonly ActionConfig[] = [
  { action: 'left', bindings: [{ type: 'virtualAxis', name: 'move', axis: 'x', sign: -1 }] },
  {
    action: 'right',
    bindings: [
      { type: 'virtualAxis', name: 'move', axis: 'x', sign: 1 },
      { type: 'code', code: 'KeyD' },
    ],
  },
  { action: 'down', bindings: [{ type: 'virtualAxis', name: 'move', axis: 'y', sign: -1 }] },
  { action: 'up', bindings: [{ type: 'virtualAxis', name: 'move', axis: 'y', sign: 1 }] },
  {
    action: 'jump',
    bindings: [
      { type: 'virtualButton', name: 'jump' },
      { type: 'code', code: 'Space' },
    ],
  },
];

function innerBackend(patch: () => Partial<InputBackendSample> = () => ({})): InputBackend {
  return { sample: () => ({ ...createEmptyInputBackendSample(), ...patch() }), detach() {} };
}

/** One World frame: sample, derive actions against the previous snapshot. */
function frames(backend: InputBackend, transfer = (sample: InputBackendSample) => sample) {
  let previous: ReturnType<typeof snapshotFromSample> | undefined;
  return () => {
    const sample = transfer(backend.sample());
    const states = deriveActionStates(
      sample,
      MAP,
      (action) => previous?.action(action).isPressed() ?? false,
    );
    previous = snapshotFromSample(sample, states, previous);
    return previous;
  };
}

describe('virtual controls', () => {
  it('leaves the sample untouched while no control is active', () => {
    const backend = makeCompositeBackend(innerBackend());
    const sample = backend.sample();
    expect(sample.virtualAxes).toBeUndefined();
    expect(sample.virtualButtons).toBeUndefined();
  });

  it('holds a stick across frames and releases it at the origin', () => {
    const backend = makeCompositeBackend(innerBackend());
    const frame = frames(backend);
    backend.virtualControls.setAxis('move', 0.5, -3);
    for (let index = 0; index < 2; index++) {
      const snap = frame();
      expect(snap.virtualAxis('move')).toEqual({ x: 0.5, y: -1 });
      expect(snap.action('right').isPressed()).toBe(true);
      expect(snap.action('left').isPressed()).toBe(false);
      expect(snap.action('down').strength).toBe(1);
    }
    backend.virtualControls.setAxis('move', 0, 0);
    const released = frame();
    expect(released.virtualAxis('move')).toEqual({ x: 0, y: 0 });
    expect(released.action('right').justReleased()).toBe(true);
  });

  it('delivers a drag delta in exactly one sample', () => {
    const backend = makeCompositeBackend(innerBackend());
    backend.virtualControls.addAxis('look', 0.02, 0.01);
    backend.virtualControls.addAxis('look', 0.03, -0.01);
    const first = backend.sample().virtualAxes?.find((axis) => axis.name === 'look');
    expect(first?.x).toBeCloseTo(0.05);
    expect(first?.y).toBeCloseTo(0);
    expect(backend.sample().virtualAxes).toBeUndefined();
  });

  it('fires one justPressed for a tap shorter than a frame', () => {
    const backend = makeCompositeBackend(innerBackend());
    const frame = frames(backend);
    backend.virtualControls.setButton('jump', true);
    backend.virtualControls.setButton('jump', false);
    const tapped = frame();
    expect(tapped.action('jump').justPressed()).toBe(true);
    const after = frame();
    expect(after.action('jump').isPressed()).toBe(false);
    expect(after.action('jump').justReleased()).toBe(true);
    expect(frame().action('jump').justReleased()).toBe(false);
  });

  it('keeps a held button pressed without repeating the press edge', () => {
    const backend = makeCompositeBackend(innerBackend());
    const frame = frames(backend);
    backend.virtualControls.setButton('jump', true);
    expect(frame().action('jump').justPressed()).toBe(true);
    const held = frame();
    expect(held.action('jump').isPressed()).toBe(true);
    expect(held.action('jump').justPressed()).toBe(false);
  });

  it('adds to a configured virtual joystick of the same name', () => {
    const backend = makeCompositeBackend(
      innerBackend(() => ({ virtualAxes: [{ name: 'move', x: 0.25, y: 0 }] })),
    );
    expect(backend.sample().virtualAxes).toEqual([{ name: 'move', x: 0.25, y: 0 }]);
    backend.virtualControls.setAxis('move', 0.5, 0);
    expect(backend.sample().virtualAxes).toEqual([{ name: 'move', x: 0.75, y: 0 }]);
  });

  it('ignores empty names and non-finite values', () => {
    const backend = makeCompositeBackend(innerBackend());
    backend.virtualControls.setAxis('', 1, 1);
    backend.virtualControls.setAxis('move', Number.NaN, 0);
    backend.virtualControls.addAxis('look', Number.POSITIVE_INFINITY, 0);
    backend.virtualControls.setButton('', true);
    const sample = backend.sample();
    expect(sample.virtualAxes).toBeUndefined();
    expect(sample.virtualButtons).toBeUndefined();
  });

  it.each([
    [
      'reset',
      (backend: ReturnType<typeof makeCompositeBackend>) => backend.virtualControls.reset(),
    ],
    ['clear', (backend: ReturnType<typeof makeCompositeBackend>) => backend.clear?.()],
    [
      'a closed input gate',
      (backend: ReturnType<typeof makeCompositeBackend>) => backend.setInputAllowed?.(false),
    ],
  ])('releases every control on %s', (_name, release) => {
    const backend = makeCompositeBackend(innerBackend());
    backend.virtualControls.setAxis('move', 1, 0);
    backend.virtualControls.addAxis('look', 0.1, 0);
    backend.virtualControls.setButton('jump', true);
    release(backend);
    const sample = backend.sample();
    expect(sample.virtualAxes).toBeUndefined();
    expect(sample.virtualButtons).toBeUndefined();
  });

  it('refuses writes while the input gate is closed', () => {
    const backend = makeCompositeBackend(innerBackend());
    backend.setInputAllowed?.(false);
    backend.virtualControls.setButton('jump', true);
    backend.setInputAllowed?.(true);
    expect(backend.sample().virtualButtons).toBeUndefined();
  });

  it('is not gated by the synthetic injection lease', () => {
    const backend = makeCompositeBackend(innerBackend());
    backend.revokeInjectedLease();
    backend.virtualControls.setButton('jump', true);
    expect(backend.sample().virtualButtons?.has('jump')).toBe(true);
  });

  it('derives the same actions after the sample crosses a realm boundary', () => {
    const backend = makeCompositeBackend(innerBackend(() => ({ downCodes: new Set(['KeyD']) })));
    const frame = frames(backend, (sample) => structuredClone(sample));
    backend.virtualControls.setAxis('move', 0, 1);
    backend.virtualControls.setButton('jump', true);
    const snap = frame();
    expect(snap.action('jump').justPressed()).toBe(true);
    expect(snap.action('right').isPressed()).toBe(true);
    expect(snap.getVector('left', 'right', 'down', 'up')).toEqual({
      x: expect.any(Number),
      y: expect.any(Number),
    });
    expect(snap.getVector('left', 'right', 'down', 'up').y).toBeGreaterThan(0);
  });
});

describe('physical key code bindings', () => {
  it('reads the key position and stays released without code data', () => {
    const pressed = deriveActionStates(
      { ...createEmptyInputBackendSample(), downCodes: new Set(['Space']) },
      MAP,
    );
    expect(pressed.find((state) => state.action === 'jump')?.pressed).toBe(true);
    const absent = deriveActionStates(createEmptyInputBackendSample(), MAP);
    expect(absent.find((state) => state.action === 'jump')?.pressed).toBe(false);
  });
});
