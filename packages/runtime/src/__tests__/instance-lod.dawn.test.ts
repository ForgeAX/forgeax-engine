import { standard3dBrowserPlugin } from '@forgeax/engine-render-kernel/plugins/standard-3d-browser';
import { buildEngineShaderTemplateManifest } from '@forgeax/engine-vite-plugin-shader';
import { it } from 'vitest';
import { createKernelCompatRenderer } from '../createKernelCompatRenderer';
import { INSTANCE_LOD_SIZE, verifyInstanceLod } from './instance-lod.fixture';
import { value } from './lod-transition.fixture';
import { shaderManifestUrl } from './shader-manifest-url.fixture';

const manifestUrl = shaderManifestUrl(await buildEngineShaderTemplateManifest());

it.each([
  { renderPath: 'forward' as const, scenario: 'straddle' as const },
  { renderPath: 'deferred' as const, scenario: 'straddle' as const },
  { renderPath: 'deferred' as const, scenario: 'large-near' as const },
])('selects each Instances row its own LOD ($scenario) in the GPU cull ($renderPath)', {
  timeout: 180_000,
}, async (options) => {
  let target: GPUTexture | undefined;
  const canvas = {
    width: INSTANCE_LOD_SIZE,
    height: INSTANCE_LOD_SIZE,
    getContext: () => ({
      configure(config: GPUCanvasConfiguration) {
        target?.destroy();
        target = config.device.createTexture({
          size: [INSTANCE_LOD_SIZE, INSTANCE_LOD_SIZE],
          format: config.format,
          usage: 0x11,
          viewFormats: [config.format === 'bgra8unorm' ? 'bgra8unorm-srgb' : 'rgba8unorm-srgb'],
        });
      },
      unconfigure() {},
      getCurrentTexture: () => target,
    }),
  };
  const host = value(
    await createKernelCompatRenderer(canvas as unknown as HTMLCanvasElement, {
      renderPlugins: [standard3dBrowserPlugin()],
      bundler: { shaderManifestUrl: manifestUrl },
    }),
  );
  try {
    await verifyInstanceLod(host as never, options);
  } finally {
    value(await host.renderer.dispose());
    target?.destroy();
  }
});
