import { mkdirSync, writeFileSync } from 'node:fs';
import { DEFAULT_STANDARD_PROFILE } from '@forgeax/engine-render';
import { kernelDeviceRecorder } from '@forgeax/engine-rhi-debug';
import { buildEngineShaderTemplateManifest } from '@forgeax/engine-vite-plugin-shader';
import { it } from 'vitest';
import { createKernelCompatRenderer } from '../createKernelCompatRenderer';
import { verifyLensEffects } from './lens-effects.fixture';
import { shaderManifestUrl } from './shader-manifest-url.fixture';
import { renderValue } from './standard-gbuffer-replay.fixture';

const manifestUrl = shaderManifestUrl(await buildEngineShaderTemplateManifest());
it('verifies lens effect pixels, live/replay equality and missing-draw falsifiers on Dawn', {
  timeout: 180_000,
}, async () => {
  let target: GPUTexture | undefined;
  const canvas = {
    width: 128,
    height: 96,
    getContext: () => ({
      configure(options: GPUCanvasConfiguration) {
        target?.destroy();
        target = options.device.createTexture({
          size: [canvas.width, canvas.height],
          format: options.format,
          usage: 0x11,
          viewFormats: [options.format === 'bgra8unorm' ? 'bgra8unorm-srgb' : 'rgba8unorm-srgb'],
        });
      },
      unconfigure() {},
      getCurrentTexture: () => target,
    }),
  };
  const recording = kernelDeviceRecorder();
  const host = renderValue(
    await createKernelCompatRenderer(canvas as unknown as HTMLCanvasElement, {
      gpuDeviceObserver: recording.observer,
      surfaceAlphaMode: 'premultiplied',
      // The fixture verifies the V1 FilmShader law and standalone pass bindings.
      standardProfile: { ...DEFAULT_STANDARD_PROFILE, outputContract: 'standard-output-v1' },
      bundler: { shaderManifestUrl: manifestUrl },
    }),
  );
  const directory = 'artifacts/lens-effects/dawn';
  mkdirSync(directory, { recursive: true });
  try {
    await verifyLensEffects(
      host.renderer,
      host.assets,
      recording.recorder,
      (name, bytes) => {
        writeFileSync(`${directory}/${name}`, bytes);
      },
      {
        resize: (width, height) => {
          canvas.width = width;
          canvas.height = height;
        },
      },
    );
  } finally {
    renderValue(await host.renderer.dispose());
    target?.destroy();
    await recording.dispose();
  }
});
