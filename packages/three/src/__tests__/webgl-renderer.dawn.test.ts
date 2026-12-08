import { buildEngineShaderTemplateManifest } from '@forgeax/engine-vite-plugin-shader';
import { it } from 'vitest';
import { offscreenCanvas } from '../../../runtime/src/__tests__/hdr-evidence.fixture';
import { shaderManifestUrl } from '../../../runtime/src/__tests__/shader-manifest-url.fixture';
import { verifyRendererAlphaMode, verifyWebGLRenderer } from './webgl-renderer.fixture';

async function surface() {
  const offscreen = offscreenCanvas(128);
  return {
    shared: {
      canvas: offscreen.canvas as unknown as OffscreenCanvas,
      forgeax: {
        bundler: {
          shaderManifestUrl: shaderManifestUrl(await buildEngineShaderTemplateManifest()),
        },
      },
    },
    alphaMode: () => offscreen.canvas.getContext().getConfiguration()?.alphaMode,
    destroy: offscreen.destroy,
  };
}

it('verifyWebGLRenderer on dawn', { timeout: 120000 }, async () => {
  const s = await surface();
  try {
    await verifyWebGLRenderer(s.shared, s.alphaMode);
  } finally {
    s.destroy();
  }
});

it.each([true, false])('verifyRendererAlphaMode alpha=%s on dawn', {
  timeout: 120000,
}, async (alpha) => {
  const s = await surface();
  try {
    await verifyRendererAlphaMode(s.shared, alpha, s.alphaMode);
  } finally {
    s.destroy();
  }
});
