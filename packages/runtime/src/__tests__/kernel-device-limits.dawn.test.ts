import { buildEngineShaderTemplateManifest } from '@forgeax/engine-vite-plugin-shader';
import { expect, it } from 'vitest';
import { createKernelCompatRenderer } from '../createKernelCompatRenderer';
import { shaderManifestUrl } from './shader-manifest-url.fixture';

it('reports the limits of the kernel-owned device in renderer inspection', {
  timeout: 180_000,
}, async () => {
  let device: GPUDevice | undefined;
  const created = await createKernelCompatRenderer(null, {
    width: 64,
    height: 64,
    bundler: { shaderManifestUrl: shaderManifestUrl(await buildEngineShaderTemplateManifest()) },
    gpuDeviceObserver: {
      deviceCreated(created) {
        device = created;
      },
    },
  });
  if (!created.ok) throw created.error;
  const host = created.value;
  (await host.initialization).unwrap();
  try {
    if (device === undefined) throw new Error('the kernel reported no device');
    const inspection = host.renderer.inspect();
    // The inspection carries the device's own numbers, not a fixed table.
    expect(inspection.limits).toMatchObject({
      maxTextureDimension2D: device.limits.maxTextureDimension2D,
      maxTextureArrayLayers: device.limits.maxTextureArrayLayers,
      maxSampledTexturesPerShaderStage: device.limits.maxSampledTexturesPerShaderStage,
      maxUniformBuffersPerShaderStage: device.limits.maxUniformBuffersPerShaderStage,
      maxStorageBuffersPerShaderStage: device.limits.maxStorageBuffersPerShaderStage,
    });
    expect(inspection.capabilities).toMatchObject({
      storageBuffer: true,
      rgba16floatRenderable: true,
      samplerAliasing: true,
    });
  } finally {
    await host.renderer.dispose();
  }
});
