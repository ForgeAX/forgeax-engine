// Restored from 9f09ae2490~1 & adapted to Wave E CLIPPING_WGSL + 6-plane ViewUniform + pure-opaque local clip routing (MAT-P0-9)

import {
  buildStandardMaterial4BglWgsl,
  KernelViewUniform,
  VIEW_UNIFORM_BYTES,
} from '@forgeax/engine-render-kernel';
import { CLIPPING_WGSL } from '@forgeax/engine-shader';
import { expect, it } from 'vitest';

it('packs all 6 camera/view clipping planes into 2048B ViewUniform and routes pure-opaque local clippingPlanes to discard-capable WGSL (MAT-P0-9)', () => {
  expect(CLIPPING_WGSL).toContain('applyViewClipping');
  expect(CLIPPING_WGSL).toContain('applyLocalClipping');
  expect(VIEW_UNIFORM_BYTES).toBe(2048);

  const vu = new KernelViewUniform();
  expect(vu.f32.byteLength).toBe(2048);

  const pureOpaqueClipped = buildStandardMaterial4BglWgsl({
    pass: 'forward',
    shadingModel: 'default-lit',
    hasLocalClippingPlanes: true,
  });
  expect(pureOpaqueClipped.wgsl).toContain('applyLocalClipping');
  expect(pureOpaqueClipped.wgsl).toContain('applyViewClipping');
  // Pure-opaque material with local clipping planes MUST NOT use EZPMM no-discard variant unless masked prepass also ran local clip
  expect(pureOpaqueClipped.requiresMaskedPrepass).toBe(true);
});
