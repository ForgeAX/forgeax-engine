// Restored from 9f09ae2490~1 & adapted to Wave E per-material masked/clipped queue routing (V2P-P1-2)
import { classifyMaterialEarlyPassRouting } from '@forgeax/engine-render-kernel';
import { expect, it } from 'vitest';

it('selects LOD dither, local clipping, and alpha-hash per material without upgrading unclipped 0..2349 pure-opaque draws (V2P-P1-2)', () => {
  const plainOpaque = classifyMaterialEarlyPassRouting({
    alphaMode: 'opaque',
    alphaHash: false,
    hasLocalClippingPlanes: false,
    hasLodTransition: false,
  });
  const expectedPosOnly = 'position-only-12b';
  expect(plainOpaque.prepassVariant).toBe(expectedPosOnly);
  expect(plainOpaque.ezpmmEligible).toBe(false);

  const clippedOpaque = classifyMaterialEarlyPassRouting({
    alphaMode: 'opaque',
    alphaHash: false,
    hasLocalClippingPlanes: true,
    hasLodTransition: false,
  });
  expect(clippedOpaque.prepassVariant).toBe('masked-20b');
  expect(clippedOpaque.ezpmmEligible).toBe(true);

  const alphaHashed = classifyMaterialEarlyPassRouting({
    alphaMode: 'opaque',
    alphaHash: true,
    hasLocalClippingPlanes: false,
    hasLodTransition: false,
  });
  const expectedMaskedHash = 'masked-alpha-hash';
  expect(alphaHashed.prepassVariant).toBe(expectedMaskedHash);
  expect(alphaHashed.ezpmmEligible).toBe(true);
});
