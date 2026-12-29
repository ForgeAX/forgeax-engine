import { mkdirSync, writeFileSync } from 'node:fs';
import { DEFAULT_STANDARD_PROFILE } from '@forgeax/engine-render';
import { standard3dBrowserPlugin } from '@forgeax/engine-render-kernel/plugins/standard-3d-browser';
import { kernelDeviceRecorder } from '@forgeax/engine-rhi-debug';
import { buildEngineShaderTemplateManifest } from '@forgeax/engine-vite-plugin-shader';
import { expect, it } from 'vitest';
import { createKernelCompatRenderer } from '../createKernelCompatRenderer';
import { verifyLensFlare } from './lens-flare.fixture';
import { shaderManifestUrl } from './shader-manifest-url.fixture';
import { renderValue } from './standard-gbuffer-replay.fixture';

const manifestUrl = shaderManifestUrl(await buildEngineShaderTemplateManifest());
const profiles = [
  { renderPath: 'forward', portable: false, whiteBalance: false },
  { renderPath: 'deferred', portable: false, whiteBalance: false },
  { renderPath: 'forward', portable: true, whiteBalance: false },
  { renderPath: 'forward', portable: true, whiteBalance: true },
] as const;
const selected =
  process.env.FORGEAX_CI_CORE_VALIDATION === '1'
    ? profiles.filter((profile) => profile.renderPath === 'deferred' || profile.whiteBalance)
    : profiles;
it.each(
  selected,
)('verifies the optical contribution on Dawn ($renderPath, portable=$portable, whiteBalance=$whiteBalance)', {
  timeout: 180_000,
}, async ({ renderPath, portable, whiteBalance }) => {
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
      renderPlugins: [standard3dBrowserPlugin()],
      gpuDeviceObserver: recording.observer,
      standardProfile: {
        ...DEFAULT_STANDARD_PROFILE,
        renderPath,
        outputContract: portable ? 'standard-output-v1' : 'standard-output-v2',
      },
      bundler: { shaderManifestUrl: manifestUrl },
    }),
  );
  const directory = `artifacts/lens-flare/dawn-${renderPath}${portable ? '-portable' : ''}${whiteBalance ? '-wb' : ''}`;
  mkdirSync(directory, { recursive: true });
  try {
    renderValue(await host.initialization);
    expect(host.renderer.inspect().profile).toMatchObject({
      renderPath,
      outputContract: portable ? 'standard-output-v1' : 'standard-output-v2',
    });
    await verifyLensFlare(
      host.renderer,
      recording.recorder,
      (name, bytes) => {
        writeFileSync(`${directory}/${name}`, bytes);
      },
      undefined,
      (width, height) => {
        canvas.width = width;
        canvas.height = height;
      },
      { portable, whiteBalance },
    );
  } finally {
    renderValue(await host.renderer.dispose());
    target?.destroy();
    await recording.dispose();
  }
});
