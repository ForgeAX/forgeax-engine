import { describe, expect, it } from 'vitest';
import { resolveRenderScaledExtent } from '../kernel-frame/math.js';

describe('fixed screen percentages', () => {
  it('retains every active texel of an odd viewport independently of allocation padding', () => {
    expect(resolveRenderScaledExtent(1920, 1080, 0.67, true)).toEqual({ width: 1287, height: 724 });
    expect(resolveRenderScaledExtent(1080, 1920, 0.67, true)).toEqual({ width: 724, height: 1287 });
    expect(resolveRenderScaledExtent(1921, 1081, 0.5, true)).toEqual({ width: 961, height: 541 });
    expect(resolveRenderScaledExtent(1920, 1080, 1, true)).toEqual({ width: 1920, height: 1080 });
  });

  it('keeps exact pixel caps and the separate dynamic resolution grid', () => {
    expect(resolveRenderScaledExtent(64, 64, 25 / 64, true)).toEqual({ width: 25, height: 25 });
    expect(resolveRenderScaledExtent(1920, 1080, 0.67)).toEqual({ width: 1280, height: 720 });
  });
});
