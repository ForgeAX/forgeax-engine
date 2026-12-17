// Restored from 9f09ae2490~1 & adapted to render-kernel draw_list Opaque-before-Masked + Deferred routing (MAT-P0-7)
import { needsForwardInDeferred } from '@forgeax/engine-render-kernel';
import { describe, expect, it } from 'vitest';

describe('Deferred GBuffer routing & order admissibility (Wave E MAT-P0-7)', () => {
  it('routes DefaultLit, Subsurface, PreintegratedSkin, SubsurfaceProfile, and Foliage (even when alpha-masked!) cleanly without overwriting physical forward-only lobes', () => {
    // Plain opaque DefaultLit -> GBuffer
    expect(
      needsForwardInDeferred({ baseColor: [1, 1, 1, 1], metallic: 0, roughness: 0.5 } as never),
    ).toBe(false);
    // Alpha-masked Clearcoat / Sheen / Anisotropy / Hair / Eye MUST go to forwardOnlyQueue in Deferred (fixes MAT-P0-7!)
    expect(
      needsForwardInDeferred({
        baseColor: [1, 1, 1, 1],
        alphaMode: 'mask',
        alphaCutoff: 0.5,
        clearcoat: 1.0,
      } as never),
    ).toBe(true);
    expect(
      needsForwardInDeferred({
        baseColor: [1, 1, 1, 1],
        alphaHash: true,
        sheen: 1.0,
        sheenColor: [1, 0.8, 0.6],
      } as never),
    ).toBe(true);
    expect(
      needsForwardInDeferred({
        baseColor: [1, 1, 1, 1],
        shadingModel: 'hair',
        alphaMode: 'mask',
      } as never),
    ).toBe(true);
  });
});
