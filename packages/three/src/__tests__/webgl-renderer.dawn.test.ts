import { buildEngineShaderTemplateManifest } from '@forgeax/engine-vite-plugin-shader';
import { it } from 'vitest';
import { shaderManifestUrl } from '../../../runtime/src/__tests__/shader-manifest-url.fixture';
import { verifyWebGLRenderer } from './webgl-renderer.fixture';

// A Node renderer is headless: it has no canvas, so the canvas alpha mode is covered by the
// browser test of the same fixture.
it('verifyWebGLRenderer on dawn', { timeout: 120000 }, async () => {
  await verifyWebGLRenderer({
    forgeax: {
      headless: true,
      bundler: {
        shaderManifestUrl: shaderManifestUrl(await buildEngineShaderTemplateManifest()),
      },
    },
  });
});
