import { describe, expect, it } from 'vitest';
import { createEmptyInputBackendSample, snapshotFromSample } from '../input-snapshot';

describe('frame snapshot ownership', () => {
  it('owns device collections at construction', () => {
    const pressed = new Set([0]);
    const buttonValues = new Map([[0, 0.75]]);
    const axes: [number, number, number, number] = [0.4, 0, 0, 0];
    const gamepad = {
      index: 0,
      standardMapping: true,
      pressed,
      justPressed: pressed,
      justReleased: new Set<number>(),
      buttonValues,
      axes,
    };
    const pointer = {
      pointerId: 2,
      pointerType: 'touch' as const,
      x: 5,
      y: 6,
      pressure: 1,
      active: true,
      delta: { x: 1, y: 2 },
    };
    const pointerEvent = {
      pointerId: 2,
      pointerType: 'touch' as const,
      phase: 'down' as const,
      x: 5,
      y: 6,
      pressure: 1,
    };
    const sample = {
      ...createEmptyInputBackendSample(),
      gamepads: [gamepad],
      pointers: [pointer],
      pointerEvents: [pointerEvent],
      capabilities: { gamepad: true, pointer: true },
    };
    const snapshot = snapshotFromSample(sample);
    const before = snapshot.gamepad(0);
    pressed.clear();
    buttonValues.clear();
    axes.fill(0);
    pointer.x = 99;
    pointer.delta.x = 99;
    sample.pointers.length = 0;
    pointerEvent.x = 99;
    sample.pointerEvents.length = 0;
    sample.capabilities.gamepad = false;
    expect([before.button(0), snapshot.gamepad(0).button(0)]).toEqual([true, true]);
    expect(snapshot.gamepad(0).buttonValue(0)).toBe(0.75);
    expect(snapshot.gamepad(0).axis(0)).toBe(0.4);
    expect(snapshot.pointer(2)).toMatchObject({ x: 5, delta: { x: 1 } });
    expect(snapshot.pointerEvents).toMatchObject([{ x: 5 }]);
    expect(snapshot.capabilities.gamepad).toBe(true);
  });
});
