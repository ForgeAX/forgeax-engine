import { mkdirSync, writeFileSync } from 'node:fs';
import { standard3dBrowserPlugin } from '@forgeax/engine-render-kernel/plugins/standard-3d-browser';
import { kernelDeviceRecorder } from '@forgeax/engine-rhi-debug';
import { buildEngineShaderTemplateManifest } from '@forgeax/engine-vite-plugin-shader';
import { expect, it } from 'vitest';
import { createKernelCompatRenderer } from '../createKernelCompatRenderer';
import { PCSS_SIZE, verifyPortablePcss } from './helpers/portable-pcss';
import { shaderManifestUrl } from './shader-manifest-url.fixture';

it('qualifies PCSS blocker-distance penumbra on Dawn', { timeout: 180_000 }, async () => {
  const recording = kernelDeviceRecorder();
  const created = await createKernelCompatRenderer(null, {
    renderPlugins: [standard3dBrowserPlugin()],
    width: PCSS_SIZE,
    height: PCSS_SIZE,
    gpuDeviceObserver: recording.observer,
    bundler: {
      shaderManifestUrl: shaderManifestUrl(
        await buildEngineShaderTemplateManifest({ pointShadows: true }),
      ),
    },
  });
  if (!created.ok) {
    await recording.dispose();
    throw created.error;
  }
  const directory = 'artifacts/webgl2-six/pcss/dawn';
  mkdirSync(directory, { recursive: true });
  try {
    await verifyPortablePcss(created.value.renderer, recording.recorder, async (name, bytes) => {
      writeFileSync(`${directory}/${name}`, bytes);
    });
  } finally {
    expect((await created.value.renderer.dispose()).ok).toBe(true);
    await recording.dispose();
  }
});
