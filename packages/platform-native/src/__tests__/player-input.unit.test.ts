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
