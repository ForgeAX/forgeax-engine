import { buildEngineShaderTemplateManifest } from '@forgeax/engine-vite-plugin-shader';
import { expect, it } from 'vitest';
import { verifyKernelDeviceCapture } from './rhi-debug-kernel-device.fixture';
import { shaderManifestUrl } from './shader-manifest-url.fixture';

it('turns a kernel call journal into a tape that replays to the journaled frame', {
  timeout: 180_000,
}, async () => {
  const manifest = shaderManifestUrl(await buildEngineShaderTemplateManifest());
  const facts = await verifyKernelDeviceCapture(null, manifest, 'webgpu', 'journal');
  expect(facts.passes).toBeGreaterThanOrEqual(2);
});
