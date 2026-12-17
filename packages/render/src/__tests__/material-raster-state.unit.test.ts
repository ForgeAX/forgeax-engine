// Restored from 9f09ae2490~1 & adapted to surviving material-render-state + render-kernel computeMaterialRenderStateBits
import {
  computeMaterialRenderStateBits,
  RENDER_STATE_ALPHA_TO_COVERAGE,
  RENDER_STATE_FRONT_FACE_CW,
  RENDER_STATE_MULTIPLICATIVE_BLEND,
  RENDER_STATE_PREMULTIPLIED_BLEND,
  RENDER_STATE_SEEDED_EQUAL,
} from '@forgeax/engine-render-kernel';
import { describe, expect, it } from 'vitest';
import { supportsGpuShadowRenderState } from '../material-render-state';

describe('material raster state & PSO bit encoding (Wave E)', () => {
  it('admits generated shadow raster state without admitting unsupported pass state', () => {
    expect(supportsGpuShadowRenderState()).toBe(true);
    expect(supportsGpuShadowRenderState({ cullMode: 'none', frontFace: 'cw', depthBias: 2 })).toBe(
      true,
    );
    expect(supportsGpuShadowRenderState({ fog: false })).toBe(true);
    for (const bad of [
      { depthWriteEnabled: false },
      { colorWriteMask: 0 },
      { stencilWriteMask: 1 },
    ]) {
      expect(supportsGpuShadowRenderState(bad)).toBe(false);
    }
  });

  it('encodes premultiplied, multiplicative (thin-translucent), alphaToCoverage, frontFace:cw, and seeded EZPMM bits distinctly', () => {
    const premul = computeMaterialRenderStateBits(
      { baseColor: [1, 1, 1, 0.5], transparent: true, premultipliedAlpha: true } as never,
      false,
      false,
      true,
    );
    expect((premul & RENDER_STATE_PREMULTIPLIED_BLEND) !== 0).toBe(true);

    const thinFilter = computeMaterialRenderStateBits(
      { baseColor: [1, 0.5, 0.2, 1], transparent: true, multiplicativeBlend: true } as never,
      false,
      false,
      true,
    );
    expect((thinFilter & RENDER_STATE_MULTIPLICATIVE_BLEND) !== 0).toBe(true);

    const a2cMasked = computeMaterialRenderStateBits(
      {
        baseColor: [1, 1, 1, 1],
        alphaMode: 'mask',
        alphaToCoverage: true,
        frontFace: 'cw',
      } as never,
      false,
      false,
      false,
    );
    expect((a2cMasked & RENDER_STATE_ALPHA_TO_COVERAGE) !== 0).toBe(true);
    expect((a2cMasked & RENDER_STATE_FRONT_FACE_CW) !== 0).toBe(true);
    expect((a2cMasked & RENDER_STATE_SEEDED_EQUAL) !== 0).toBe(true);
  });
});
