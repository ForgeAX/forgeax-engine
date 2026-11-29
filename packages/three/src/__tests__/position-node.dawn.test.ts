import { WebGPURenderer } from '@forgeax/engine/three';
import { cookThreeSurface } from '@forgeax/engine/three/build';
import { buildEngineShaderTemplateManifest } from '@forgeax/engine-vite-plugin-shader';
import { it } from 'vitest';
import { offscreenCanvas } from '../../../runtime/src/__tests__/hdr-evidence.fixture';
import { shaderManifestUrl } from '../../../runtime/src/__tests__/shader-manifest-url.fixture';
import { positionNodeExample, verifyPositionNode } from './position-node.fixture';

it('verifyPositionNode on dawn', { timeout: 120000 }, async () => {
  const authored = positionNodeExample();
  const cooked = await cookThreeSurface(authored.material);
  authored.material.dispose();
  authored.gate.dispose();
  const surface = offscreenCanvas(128);
  const renderer = new WebGPURenderer({
    canvas: surface.canvas as unknown as OffscreenCanvas,
    forgeax: {
      materialPrograms: [cooked.publication],
      bundler: { shaderManifestUrl: shaderManifestUrl(await buildEngineShaderTemplateManifest()) },
    },
  });
  try {
    await verifyPositionNode(renderer, cooked.recipe);
  } finally {
    await renderer.dispose();
    surface.destroy();
  }
});
