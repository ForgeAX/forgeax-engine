import { standard3dBrowserPlugin } from '@forgeax/engine-render-kernel/plugins/standard-3d-browser';
import { buildEngineShaderTemplateManifest } from '@forgeax/engine-vite-plugin-shader';
import { expect, it } from 'vitest';
import { createKernelCompatRenderer } from '../createKernelCompatRenderer';
import { CONTACT_SHADOW_SIZE } from './contact-shadow.fixture';
import { verifyForwardContactShadow } from './helpers/forward-contact-shadow';
import { shaderManifestUrl } from './shader-manifest-url.fixture';

it('preserves directional Forward contact shadow receiver and lighting isolation on Dawn', {
  timeout: 180_000,
}, async () => {
  const created = await createKernelCompatRenderer(null, {
    renderPlugins: [standard3dBrowserPlugin()],
    width: CONTACT_SHADOW_SIZE,
    height: CONTACT_SHADOW_SIZE,
    bundler: {
      shaderManifestUrl: shaderManifestUrl(
        await buildEngineShaderTemplateManifest({ pointShadows: true }),
      ),
    },
  });
  if (!created.ok) throw created.error;
  try {
    await verifyForwardContactShadow(created.value.renderer, async () => {});
  } finally {
    expect((await created.value.renderer.dispose()).ok).toBe(true);
  }
});
