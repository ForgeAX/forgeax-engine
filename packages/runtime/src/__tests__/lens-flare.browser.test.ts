import { standard3dBrowserPlugin } from '@forgeax/engine-render-kernel/plugins/standard-3d-browser';
import { expect, it } from 'vitest';
import { commands } from 'vitest/browser';
import { createKernelCompatRenderer } from '../createKernelCompatRenderer';
import { recordKernelDevice } from './helpers/kernel-device-recording';
import { verifyLensFlare } from './lens-flare.fixture';
import { renderValue } from './standard-gbuffer-replay.fixture';

it.each([
  { name: 'webgpu', webgl2: false },
  { name: 'webgl2', webgl2: true },
] as const)('verifies the same Bloom and Lens Flare pixels on $name', {
  timeout: 240_000,
}, async ({ name, webgl2 }) => {
  const canvas = document.createElement('canvas');
  canvas.width = 128;
  canvas.height = 96;
  document.body.append(canvas);
  const recording = recordKernelDevice(canvas, webgl2 ? 'wgpu-webgl2' : 'webgpu');
  try {
    const { renderer, initialization } = renderValue(
      await createKernelCompatRenderer(canvas, {
        renderPlugins: [standard3dBrowserPlugin()],
        ...recording.options,
      }),
    );
    try {
      renderValue(await initialization);
      expect(renderer.inspect().capabilities.compute).toBe(!webgl2);
      await verifyLensFlare(
        renderer,
        recording.recorder,
        async (filename, bytes) => {
          let binary = '';
          for (let start = 0; start < bytes.length; start += 8192)
            binary += String.fromCharCode(...bytes.subarray(start, start + 8192));
          await commands.writeFile(
            `artifacts/lens-flare/browser-${name}/${filename}`,
            btoa(binary),
            'base64',
          );
        },
        undefined,
        (width, height) => {
          canvas.width = width;
          canvas.height = height;
        },
      );
    } finally {
      renderValue(await renderer.dispose());
    }
  } finally {
    await recording.dispose();
    canvas.remove();
  }
});
