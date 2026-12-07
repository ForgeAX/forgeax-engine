import type { RhiDevice } from '@forgeax/engine-rhi';
import { expect, it } from 'vitest';
import { supportsSceneLightFunctionAtlas } from '../rhi-scene-4bgl';

const device = (storageBuffers: number) =>
  ({
    caps: { backendKind: 'webgpu' },
    limits: {
      maxSampledTexturesPerShaderStage: 64,
      maxStorageBuffersPerShaderStage: storageBuffers,
      maxTextureArrayLayers: 256,
    },
  }) as unknown as RhiDevice;

// With the light modifiers bound, a fragment shader reads six storage buffers: object rows, light
// rows, the light tree, two light-modifier tables and the instance rows.
it('enables the light function atlas only when six storage buffers fit one stage', () => {
  expect(supportsSceneLightFunctionAtlas(device(5))).toBe(false);
  expect(supportsSceneLightFunctionAtlas(device(6))).toBe(true);
});
