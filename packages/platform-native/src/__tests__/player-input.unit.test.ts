import { makeCompositeBackend } from '@forgeax/engine-input';
import { expect, test, vi } from 'vitest';
import { createNativeInput } from '../player-input.js';

test('projects standard gamepad axes and edges and suppresses stale presses after focus loss', () => {
  let connected = true;
  let held = false;
  const input = createNativeInput({ pointer: () => false, cancel: () => {} }, undefined, {
    gamepads: () =>
      connected ? [{ index: 0, buttons: [Number(held)], axes: [0.5, -1, 0, 0] }] : [],
  });
  input.setInputAllowed?.(true);
  expect(input.sample().gamepads?.[0]?.axes).toEqual([0.5, -1, 0, 0]);
  held = true;
  expect(input.sample().gamepads?.[0]?.justPressed.has(0)).toBe(true);
  input.accept({ kind: 'focus', focused: false }, 1);
  expect(input.sample().gamepads).toEqual([]);
  input.accept({ kind: 'focus', focused: true }, 1);
  const restored = input.sample().gamepads?.[0];
  expect(restored?.pressed.has(0)).toBe(true);
  expect(restored?.justPressed.size).toBe(0);
  held = false;
  expect(input.sample().gamepads?.[0]?.justReleased.has(0)).toBe(true);
  connected = false;
  expect(input.sample().gamepads).toEqual([]);
  input.detach();
});

test('keeps keyboard gameplay and ordered native IME tied to the active editor', () => {
  let editing = false;
  let focusChanged: (() => void) | undefined;
  let generation = 0;
  const composition = vi.fn();
  const input = createNativeInput(
    {
      pointer: () => false,
      cancel: () => {},
      key: () => editing,
      focusedTextArea: () => (editing ? [10, 20, 100, 30] : null),
      subscribeFocus: (listener) => {
        focusChanged = listener;
        return () => {};
      },
      composition,
    },
    undefined,
    { setImeArea: () => ++generation },
  );
  input.setInputAllowed?.(true);
  input.accept({ kind: 'key-down', key: 'w', code: 'KeyW', repeat: false, text: 'w' }, 1);
  expect(input.sample().downKeys.has('w')).toBe(true);
  editing = true;
  focusChanged?.();
  const previous = generation;
  input.accept({ kind: 'key-down', key: 'a', code: 'KeyA', repeat: false, text: 'a' }, 1);
  expect(input.sample().downCodes?.size).toBe(0);
  focusChanged?.();
  input.accept({ kind: 'ime-commit', generation: previous, text: 'old field' }, 1);
  input.accept({ kind: 'ime-commit', generation, text: '\u4e2d' }, 1);
  expect(composition.mock.calls).toEqual([[{ kind: 'commit', text: '\u4e2d' }]]);
  input.detach();
});

test('preserves captured physical key edges and keeps UI clicks out of gameplay', () => {
  const pointer = vi.fn(() => true);
  const input = createNativeInput({ pointer, cancel: vi.fn() });
  input.setInputAllowed?.(true);
  input.accept({ kind: 'key-down', code: 'KeyW', repeat: false }, 2);
  input.accept({ kind: 'key-up', code: 'KeyW', repeat: false }, 2);
  input.accept({ kind: 'pointer-down', button: 'left', x: 10, y: 20 }, 2);
  const sample = input.sample();
  expect(sample.pressedCodes).toEqual(new Set(['KeyW']));
  expect(sample.upCodes).toEqual(new Set(['KeyW']));
  expect(sample.buttons).toEqual([false, false, false]);
  expect(pointer).toHaveBeenCalledWith(expect.objectContaining({ x: 5, y: 10 }));
  expect(input.sample().pressedCodes?.size).toBe(0);
  input.accept({ kind: 'key-down', code: 'KeyW', repeat: false }, 2);
  input.accept({ kind: 'focus', focused: false }, 2);
  expect(input.sample()).toMatchObject({ focused: false, downCodes: new Set() });
});

test('foreground cursor grab uses relative motion and clears its lease with focus or Escape', () => {
  const pointer = vi.fn(() => false);
  const grab = vi.fn((locked: boolean) => locked);
  const wheel = vi.fn(() => false);
  const input = createNativeInput({ pointer, wheel, cancel: vi.fn() }, grab);
  const observe = vi.fn();
  const stop = input.controlMode.subscribe(observe);
  input.setInputAllowed?.(true);
  input.setPointerLockAllowed?.(true);
  input.accept({ kind: 'pointer-down', button: 'left', x: 10, y: 20 }, 2);
  input.accept({ kind: 'pointer-move', x: 20, y: 30 }, 2);
  input.accept({ kind: 'pointer-relative', dx: 3, dy: -4 }, 2);
  input.accept({ kind: 'pointer-wheel', x: 20, y: 30, dx: 0, dy: -40 }, 2);
  expect(input.sample()).toMatchObject({
    movementX: 3,
    movementY: -4,
    pointerLocked: true,
    wheelDelta: -1,
  });
  expect(pointer).toHaveBeenCalledTimes(1);
  expect(wheel).not.toHaveBeenCalled();
  expect(input.sample().wheelDelta).toBe(0);
  input.accept({ kind: 'key-down', code: 'Escape', repeat: false }, 2);
  expect(input.controlMode.read()).toBe('pointer');
  expect(observe).toHaveBeenCalledTimes(2);
  input.accept({ kind: 'pointer-wheel', x: 20, y: 30, dx: 0, dy: 40 }, 2);
  expect(wheel).toHaveBeenCalledWith({ x: 10, y: 15, deltaX: 0, deltaY: 20 });
  input.accept({ kind: 'pointer-down', button: 'left', x: 10, y: 20 }, 2);
  input.accept({ kind: 'focus', focused: false }, 2);
  expect(input.sample()).toMatchObject({ pointerLocked: false, focused: false, focusReset: true });
  stop();
  expect(grab.mock.calls).toEqual([[true], [false], [true], [false]]);
});

test('routes multi-touch contacts with distinct pointerIds and switches controlMode to touch', () => {
  const pointer = vi.fn(() => true);
  const cancel = vi.fn();
  const input = createNativeInput({ pointer, cancel }, undefined, { touchCapable: true });
  expect(input.controlMode.read()).toBe('touch');
  const observe = vi.fn();
  const stop = input.controlMode.subscribe(observe);

  input.accept({ kind: 'touch', phase: 'down', pointerId: 1, x: 180, y: 900 }, 3);
  input.accept({ kind: 'touch', phase: 'down', pointerId: 2, x: 2100, y: 750 }, 3);
  input.accept({ kind: 'touch', phase: 'move', pointerId: 1, x: 180, y: 780 }, 3);
  input.accept({ kind: 'touch', phase: 'up', pointerId: 2, x: 2100, y: 750 }, 3);

  expect(pointer.mock.calls).toEqual([
    [{ phase: 'down', pointerId: 1, x: 60, y: 300, pointerType: 'touch' }],
    [{ phase: 'down', pointerId: 2, x: 700, y: 250, pointerType: 'touch' }],
    [{ phase: 'move', pointerId: 1, x: 60, y: 260, pointerType: 'touch' }],
    [{ phase: 'up', pointerId: 2, x: 700, y: 250, pointerType: 'touch' }],
  ]);

  // Desktop mouse input switches controlMode to pointer, and subsequent touch switches back to touch.
  input.accept({ kind: 'pointer-move', x: 30, y: 60 }, 3);
  expect(input.controlMode.read()).toBe('pointer');
  input.accept({ kind: 'touch', phase: 'cancel', pointerId: 1, x: 180, y: 780 }, 3);
  expect(input.controlMode.read()).toBe('touch');
  expect(observe).toHaveBeenCalledTimes(2);
  stop();
  input.detach();
});

test('retains old sample snapshots unchanged, returns unaliased Sets immune to Set.prototype poisoning, and tracks duplicate logical keys', () => {
  const input = createNativeInput({ pointer: () => false, cancel: () => {} });
  const other = createNativeInput({ pointer: () => false, cancel: () => {} });
  input.setInputAllowed?.(true);
  other.setInputAllowed?.(true);

  const poisoned = input.sample();
  const setFields = [
    'downKeys',
    'upKeys',
    'pressedKeys',
    'downCodes',
    'pressedCodes',
    'upCodes',
  ] as const;
  for (const field of setFields) {
    Set.prototype.add.call(poisoned[field], `poison-${field}`);
  }
  const idle0 = input.sample();
  const otherIdle = other.sample();
  for (const field of setFields) {
    expect(poisoned[field]?.size).toBe(1);
    expect(idle0[field]?.size).toBe(0);
    expect(otherIdle[field]?.size).toBe(0);
    expect(idle0[field]).not.toBe(poisoned[field]);
    expect(otherIdle[field]).not.toBe(poisoned[field]);
    expect(otherIdle[field]).not.toBe(idle0[field]);
  }
  other.detach();

  input.accept({ kind: 'key-down', code: 'ShiftLeft', key: 'Shift', repeat: false }, 1);
  input.accept({ kind: 'pointer-down', button: 'left', x: 12, y: 34 }, 1);
  const frame1 = input.sample();
  expect(Array.from(frame1.downKeys)).toEqual(['Shift']);
  expect(Array.from(frame1.downCodes ?? [])).toEqual(['ShiftLeft']);
  expect(Array.from(frame1.pressedKeys ?? [])).toEqual(['Shift']);
  expect(frame1.buttons).toEqual([true, false, false]);
  expect(frame1.pressedButtons).toEqual([true, false, false]);

  // Second physical key mapping to the same logical key must not re-fire pressedKeys or release Shift early.
  input.accept({ kind: 'key-down', code: 'ShiftRight', key: 'Shift', repeat: false }, 1);
  const frame2 = input.sample();
  expect(Array.from(frame2.downCodes ?? []).sort()).toEqual(['ShiftLeft', 'ShiftRight']);
  expect(Array.from(frame2.pressedCodes ?? [])).toEqual(['ShiftRight']);
  expect(frame2.pressedKeys?.size).toBe(0);

  input.accept({ kind: 'key-up', code: 'ShiftLeft', key: 'Shift', repeat: false }, 1);
  input.accept({ kind: 'pointer-up', button: 'left', x: 12, y: 34 }, 1);
  const frame3 = input.sample();
  expect(Array.from(frame3.downKeys)).toEqual(['Shift']);
  expect(frame3.upKeys.size).toBe(0);
  expect(Array.from(frame3.upCodes ?? [])).toEqual(['ShiftLeft']);
  expect(frame3.buttons).toEqual([false, false, false]);
  expect(frame3.releasedButtons).toEqual([true, false, false]);

  input.accept({ kind: 'key-up', code: 'ShiftRight', key: 'Shift', repeat: false }, 1);
  const frame4 = input.sample();
  expect(frame4.downKeys.size).toBe(0);
  expect(Array.from(frame4.upKeys)).toEqual(['Shift']);

  // Earlier retained snapshots remain intact across subsequent frames and focus loss.
  input.accept({ kind: 'focus', focused: false }, 1);
  const frame5 = input.sample();
  expect(frame5.focused).toBe(false);
  expect(idle0.downKeys.size).toBe(0);
  expect(Array.from(frame1.downKeys)).toEqual(['Shift']);
  expect(Array.from(frame1.pressedKeys ?? [])).toEqual(['Shift']);
  expect(frame1.buttons).toEqual([true, false, false]);
  expect(frame1.pressedButtons).toEqual([true, false, false]);
  expect(Array.from(frame2.downCodes ?? []).sort()).toEqual(['ShiftLeft', 'ShiftRight']);
  expect(frame3.releasedButtons).toEqual([true, false, false]);
  expect(Array.from(frame4.upKeys)).toEqual(['Shift']);
  input.detach();
});

test('works cleanly with makeCompositeBackend, empty gamepad polls, and 3-finger touch', () => {
  const pointer = vi.fn(() => true);
  let padList:
    | readonly { index: number; buttons: readonly number[]; axes: readonly number[] }[]
    | null = [];
  const native = createNativeInput({ pointer, cancel: () => {} }, undefined, {
    touchCapable: true,
    gamepads: () => padList,
  });
  native.setInputAllowed?.(true);
  const composite = makeCompositeBackend(native);

  // Empty and null gamepad polls remain valid and produce no spurious slots.
  const c0 = composite.sample();
  expect(c0.downKeys.size).toBe(0);
  expect(c0.gamepads).toEqual([]);
  padList = null;
  expect(composite.sample().gamepads).toEqual([]);

  // Human + synthetic injection merge cleanly while preserving earlier retained samples.
  native.accept({ kind: 'key-down', code: 'KeyW', key: 'w', repeat: false }, 1);
  composite.press('d');
  composite.press('w');
  const c1 = composite.sample();
  expect(Array.from(c1.downKeys).sort()).toEqual(['d', 'w']);
  expect(Array.from(c1.pressedKeys ?? []).sort()).toEqual(['d', 'w']);

  native.accept({ kind: 'touch', phase: 'down', pointerId: 10, x: 100, y: 200 }, 2);
  native.accept({ kind: 'touch', phase: 'down', pointerId: 20, x: 300, y: 400 }, 2);
  native.accept({ kind: 'touch', phase: 'down', pointerId: 30, x: 500, y: 600 }, 2);
  native.accept({ kind: 'touch', phase: 'up', pointerId: 20, x: 300, y: 400 }, 2);
  expect(pointer.mock.calls).toEqual([
    [{ phase: 'down', pointerId: 10, x: 50, y: 100, pointerType: 'touch' }],
    [{ phase: 'down', pointerId: 20, x: 150, y: 200, pointerType: 'touch' }],
    [{ phase: 'down', pointerId: 30, x: 250, y: 300, pointerType: 'touch' }],
    [{ phase: 'up', pointerId: 20, x: 150, y: 200, pointerType: 'touch' }],
  ]);

  // Connect and disconnect gamepad after empty polls.
  padList = [{ index: 0, buttons: [1], axes: [0, 0.5] }];
  const c2 = composite.sample();
  expect(c2.gamepads?.[0]?.justPressed.has(0)).toBe(true);
  padList = [];
  const c3 = composite.sample();
  expect(c3.gamepads).toEqual([]);
  // Releasing only the human KeyW hands 'w' back to the still-held synthetic injection.
  composite.release('d');
  native.accept({ kind: 'key-up', code: 'KeyW', key: 'w', repeat: false }, 1);
  const c4 = composite.sample();
  expect(Array.from(c4.downKeys)).toEqual(['w']);
  expect(Array.from(c4.upKeys).sort()).toEqual(['d', 'w']);
  composite.release('w');
  const c5 = composite.sample();
  expect(c5.downKeys.size).toBe(0);
  expect(Array.from(c5.upKeys)).toEqual(['w']);

  // Earlier composite snapshots remain intact.
  expect(c0.downKeys.size).toBe(0);
  expect(Array.from(c1.downKeys).sort()).toEqual(['d', 'w']);
  expect(c2.gamepads?.[0]?.justPressed.has(0)).toBe(true);
  native.detach();
});
