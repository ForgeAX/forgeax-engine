import { WebGPURenderer } from '@forgeax/engine/three';
import { buildEngineShaderTemplateManifest } from '@forgeax/engine-vite-plugin-shader';
import { it } from 'vitest';
import { offscreenCanvas } from '../../../runtime/src/__tests__/hdr-evidence.fixture';
import { shaderManifestUrl } from '../../../runtime/src/__tests__/shader-manifest-url.fixture';
import { verifyTargetFormats, verifyTargetViewports } from './target-formats.fixture';

it('verifyTargetFormats on dawn', { timeout: 120000 }, async () => {
  const surface = offscreenCanvas(64);
  const renderer = new WebGPURenderer({
    canvas: surface.canvas as unknown as OffscreenCanvas,
    forgeax: {
      headless: true,
      bundler: { shaderManifestUrl: shaderManifestUrl(await buildEngineShaderTemplateManifest()) },
    },
  });
  try {
    await verifyTargetFormats(renderer);
    await verifyTargetViewports(renderer);
  } finally {
    await renderer.dispose();
    surface.destroy();
  }
});
