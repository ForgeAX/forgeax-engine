import { describe, expect, it } from 'vitest';
import { resolveNativeViewport } from '../desktop/viewport.js';

describe('resolveNativeViewport', () => {
  const fallback = { width: 1280, height: 720, scaleFactor: 1 };

  it('preserves the logical layout and uses the full Retina drawable', () => {
    expect(resolveNativeViewport({ width: 2560, height: 1440, scaleFactor: 2 }, fallback)).toEqual({
      pixelWidth: 2560,
      pixelHeight: 1440,
      logicalWidth: 1280,
      logicalHeight: 720,
      pixelRatio: 2,
    });
  });

  it('keeps the host scale override when the OS drawable is detached', () => {
    const viewport = resolveNativeViewport({ width: 0, height: 0, scaleFactor: 0 }, fallback, 1.5);
    expect(viewport.pixelWidth).toBe(1280);
    expect(viewport.logicalWidth).toBe(1280 / 1.5);
    expect(() => resolveNativeViewport(undefined, fallback, 0)).toThrow(RangeError);
  });
});
