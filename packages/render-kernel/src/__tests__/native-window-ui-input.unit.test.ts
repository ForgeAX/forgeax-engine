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
  dispatchNativeWindowUiInput(input, { kind: 'key-down', code: 'KeyA', key: 'a', text: 'a' }, 2);
  expect(input.key).toHaveBeenCalledWith(
    expect.objectContaining({ key: 'a', nativeText: { text: 'a' } }),
  );
  dispatchNativeWindowUiInput(input, { kind: 'focus', focused: false }, 2);
  expect(input.cancel).toHaveBeenCalledOnce();
});
