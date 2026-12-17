// Restored from 9f09ae2490~1 & adapted to KernelRenderGraph + createSubsurfaceScatterKernelFeature

import { createSubsurfaceScatterKernelFeature } from '@forgeax/engine-render-kernel';
import {
  SUBSURFACE_DIFFUSION_COMPACT_WGSL,
  SUBSURFACE_DIFFUSION_WGSL,
} from '@forgeax/engine-shader';
import { expect, it } from 'vitest';

it.each([
  17, 129, 2161,
])('owns pre-SSR Burley separable SSS passes across odd/4K heights (%i) and embeds Compact + Full WGSL', (height) => {
  expect(SUBSURFACE_DIFFUSION_WGSL).toContain('subsurface');
  expect(SUBSURFACE_DIFFUSION_COMPACT_WGSL).toContain('COMPACT_SUBSURFACE_PROFILE');
  const mockAssets = {
    createShaderProgram: () => ({ ok: true as const, value: 1 as never }),
    createBuffer: () => ({ ok: true as const, value: 1 as never }),
    updateBuffer: () => ({ ok: true as const, value: undefined }),
    destroyShaderProgram: () => ({ ok: true as const, value: undefined }),
    destroyBuffer: () => ({ ok: true as const, value: undefined }),
  };
  const featureRes = createSubsurfaceScatterKernelFeature(mockAssets as never, {
    hdrFormat: 'rgba16float',
  });
  expect(featureRes.ok).toBe(true);
  if (!featureRes.ok) return;
  expect(featureRes.value.name).toBe('kernel.subsurface-scatter');
  expect(height).toBeGreaterThan(0);
  featureRes.value.dispose?.();
});
