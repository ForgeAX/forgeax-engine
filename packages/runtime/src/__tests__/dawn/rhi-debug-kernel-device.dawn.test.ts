import { mkdirSync, writeFileSync } from 'node:fs';
import { buildEngineShaderTemplateManifest } from '@forgeax/engine-vite-plugin-shader';
import { expect, it } from 'vitest';
import { verifyKernelDeviceCapture } from '../rhi-debug-kernel-device.fixture';
import { shaderManifestUrl } from '../shader-manifest-url.fixture';

const manifestUrl = shaderManifestUrl(await buildEngineShaderTemplateManifest());

it('captures a frame from a headless kernel-owned device and replays it to the same pixels', {
  timeout: 120_000,
}, async () => {
  const { tape, ...facts } = await verifyKernelDeviceCapture(null, manifestUrl);
  // Shadow depth, lit scene and tonemap; a device may add a pass of its own.
  expect(facts.passes).toBeGreaterThanOrEqual(3);
  // Set to keep the tape for the `forgeax rhi` commands; the directory is outside the checkout.
  const out = process.env.FORGEAX_RHI_TAPE_OUT;
  if (out !== undefined && out !== '') {
    mkdirSync(out, { recursive: true });
    writeFileSync(`${out}/kernel-device.rhitape`, tape);
    writeFileSync(`${out}/kernel-device.json`, JSON.stringify(facts));
  }
});
