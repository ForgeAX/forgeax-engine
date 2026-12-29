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

  it('keeps prior snapshots isolated and readonly across reused user-backend Sets and tuples', () => {
    const downKeys = new Set<string>();
    const upKeys = new Set<string>();
    const downCodes = new Set<string>();
    const upCodes = new Set<string>();
    const buttons: [boolean, boolean, boolean] = [false, false, false];
    const capabilities = { gamepad: false, pointer: false };
    const pointerEvents: {
      pointerId: number;
      pointerType: 'touch';
      phase: 'down';
      x: number;
      y: number;
      pressure: number;
    }[] = [];
    const sample = {
      ...createEmptyInputBackendSample(),
      downKeys,
      upKeys,
      downCodes,
      upCodes,
      buttons,
      capabilities,
      pointerEvents,
    };

    const s0 = snapshotFromSample(sample);
    expect(Object.isFrozen(s0.keyboard)).toBe(true);
    expect(Object.isFrozen(s0.pointerEvents)).toBe(true);
    expect(Object.isFrozen(s0.mouse.movementDelta)).toBe(true);
    expect(Object.isFrozen(s0.capabilities)).toBe(true);
    expect(s0.mouse.button(3 as 0)).toBe(false);

    downKeys.add('w');
    downCodes.add('KeyW');
    buttons[0] = true;
    capabilities.pointer = true;
    pointerEvents.push({
      pointerId: 1,
      pointerType: 'touch',
      phase: 'down',
      x: 1,
      y: 2,
      pressure: 0.5,
    });
    const s1 = snapshotFromSample(sample, s0);

    // Mutate again after s1 is built.
    downKeys.clear();
    downKeys.add('s');
    upKeys.add('w');
    downCodes.clear();
    buttons[0] = false;
    buttons[2] = true;
    capabilities.pointer = false;
    pointerEvents.length = 0;
    const s2 = snapshotFromSample(sample, s1);

    expect(s0.keyboard.down('w')).toBe(false);
    expect(s0.mouse.button(0)).toBe(false);
    expect(s0.pointerEvents).toEqual([]);
    expect(s0.capabilities.pointer).toBe(false);

    expect(s1.keyboard.down('w')).toBe(true);
    expect(s1.keyboard.justPressed('w')).toBe(true);
    expect(s1.keyboard.down('s')).toBe(false);
    expect(s1.keyboard.downCode('KeyW')).toBe(true);
    expect(s1.mouse.button(0)).toBe(true);
    expect(s1.mouse.justPressed(0)).toBe(true);
    expect(s1.mouse.button(2)).toBe(false);
    expect(s1.pointerEvents).toHaveLength(1);
    expect(s1.capabilities.pointer).toBe(true);

    expect(s2.keyboard.down('s')).toBe(true);
    expect(s2.keyboard.down('w')).toBe(false);
    expect(s2.keyboard.up('w')).toBe(true);
    expect(s2.mouse.button(0)).toBe(false);
    expect(s2.mouse.justReleased(0)).toBe(true);
    expect(s2.mouse.button(2)).toBe(true);
    expect(s2.pointerEvents).toEqual([]);
    expect(s2.capabilities.pointer).toBe(false);
  });

  it('distinguishes explicit empty edge containers from omitted fields and blocks frozen sentinel mutation', () => {
    const empty = snapshotFromSample({ ...createEmptyInputBackendSample() });
    expect(() => Array.prototype.push.call(empty.pointerEvents, {} as never)).toThrow(TypeError);
    expect(() => Object.defineProperty(empty.keyboard, 'down', { value: () => true })).toThrow(
      TypeError,
    );
    expect(() => Object.defineProperty(empty.capabilities, 'pointer', { value: true })).toThrow(
      TypeError,
    );
    expect(() => Object.defineProperty(empty.mouse.movementDelta, 'x', { value: 9 })).toThrow(
      TypeError,
    );

    const explicitEmptyEdges = snapshotFromSample({
      ...createEmptyInputBackendSample(),
      downKeys: new Set(['w']),
      downCodes: new Set(['KeyW']),
      pressedKeys: new Set(),
      pressedCodes: new Set(),
      buttons: [true, false, false],
      pressedButtons: [false, false, false],
    });
    expect(explicitEmptyEdges.keyboard.down('w')).toBe(true);
    expect(explicitEmptyEdges.keyboard.justPressed('w')).toBe(false);
    expect(explicitEmptyEdges.keyboard.justPressedCode('KeyW')).toBe(false);
    expect(explicitEmptyEdges.mouse.button(0)).toBe(true);
    expect(explicitEmptyEdges.mouse.justPressed(0)).toBe(false);

    const omittedEdges = snapshotFromSample({
      ...createEmptyInputBackendSample(),
      downKeys: new Set(['w']),
      downCodes: new Set(['KeyW']),
      buttons: [true, false, false],
    });
    expect(omittedEdges.keyboard.justPressed('w')).toBe(true);
    expect(omittedEdges.keyboard.justPressedCode('KeyW')).toBe(true);
    expect(omittedEdges.mouse.justPressed(0)).toBe(true);
  });
});
