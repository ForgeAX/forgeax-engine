import { expect, it, vi } from 'vitest';
import { dispatchNativeWindowUiInput } from '../desktop/ui-input.js';

it('feeds primary mouse events, wheel and keyboard into the logical UI viewport', () => {
  const input = {
    pointer: vi.fn(() => true),
    wheel: vi.fn(() => true),
    key: vi.fn(() => true),
    cancel: vi.fn(),
    composition: vi.fn(),
  };
  const point = { x: 140, y: 220 };
  expect(
    dispatchNativeWindowUiInput(input, { kind: 'pointer-down', button: 'left', ...point }, 2),
  ).toBe(true);
  expect(
    dispatchNativeWindowUiInput(input, { kind: 'pointer-up', button: 'left', ...point }, 2),
  ).toBe(true);
  expect(
    dispatchNativeWindowUiInput(input, { kind: 'pointer-down', button: 'right', ...point }, 2),
  ).toBe(false);
  expect(input.pointer.mock.calls).toEqual([
    [{ phase: 'down', pointerId: 1, pointerType: 'mouse', x: 70, y: 110 }],
    [{ phase: 'up', pointerId: 1, pointerType: 'mouse', x: 70, y: 110 }],
  ]);
  dispatchNativeWindowUiInput(input, { kind: 'pointer-wheel', dy: -40, ...point }, 2);
  expect(input.wheel).toHaveBeenCalledWith({ x: 70, y: 110, deltaX: -0, deltaY: 20 });
  dispatchNativeWindowUiInput(
    input,
    { kind: 'pointer-wheel', wheelLines: true, dx: 0.5, dy: -1, ...point },
    2,
  );
  expect(input.wheel).toHaveBeenLastCalledWith({ x: 70, y: 110, deltaX: -20, deltaY: 40 });
  dispatchNativeWindowUiInput(input, { kind: 'key-down', code: 'KeyA', key: 'a', text: 'a' }, 2);
  expect(input.key).toHaveBeenCalledWith(
    expect.objectContaining({ key: 'a', nativeText: { text: 'a' } }),
  );
  dispatchNativeWindowUiInput(input, { kind: 'focus', focused: false }, 2);
  expect(input.cancel).toHaveBeenCalledOnce();
});

it('routes trackpad pinch as browser zoom at a scale-independent cursor position', () => {
  const input = {
    pointer: vi.fn(() => true),
    wheel: vi.fn(() => true),
    key: vi.fn(() => true),
    cancel: vi.fn(),
  };
  const pinch = { kind: 'pointer-pinch', magnification: 0.25 };
  expect(dispatchNativeWindowUiInput(input, { ...pinch, x: 70, y: 110 }, 1)).toBe(true);
  expect(dispatchNativeWindowUiInput(input, { ...pinch, x: 140, y: 220 }, 2)).toBe(true);
  expect(input.wheel.mock.calls[0]).toEqual(input.wheel.mock.calls[1]);
  expect(input.wheel).toHaveBeenLastCalledWith({
    x: 70,
    y: 110,
    deltaX: 0,
    deltaY: -100 * Math.log(1.25),
    ctrlKey: true,
  });
  expect(dispatchNativeWindowUiInput(input, { ...pinch, x: 70, y: 110, magnification: 0 }, 1)).toBe(
    false,
  );
});
