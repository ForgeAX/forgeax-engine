import { expect, it } from 'vitest';
import { commands } from 'vitest/browser';
import { createKernelCompatRenderer } from '../createKernelCompatRenderer';
import { recordKernelDevice } from './helpers/kernel-device-recording';
import { verifySmaa } from './smaa.fixture';

it.each([
  { name: 'webgpu' },
  { name: 'wgpu-webgl2' },
] as const)('verifies SMAA blending and stencil on $name', {
  timeout: 180_000,
}, async ({ name }) => {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 128;
  document.body.append(canvas);
  const portable = name === 'wgpu-webgl2';
  const recording = recordKernelDevice(canvas, name);
  try {
    const host = await createKernelCompatRenderer(canvas, {
      ...recording.options,
    });
    if (!host.ok) throw host.error;
    const result = host.value;
    try {
      const initialized = await result.initialization;
      if (!initialized.ok) throw initialized.error;
      expect(result.renderer.inspect().capabilities.backendKind).toBe(name);
      await verifySmaa(
        result.renderer,
        recording.recorder,
        canvas,
        async (filename, bytes) => {
          let binary = '';
          for (let i = 0; i < bytes.length; i += 8192)
            binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
          await commands.writeFile(
            `artifacts/smaa/browser-${name}/${filename}`,
            btoa(binary),
            'base64',
          );
        },
        import.meta.env.FORGEAX_BROWSER_CI_LIGHTWEIGHT === '1' ? 8 : 60,
        !portable,
      );
    } finally {
      await result.renderer.dispose();
    }
  } finally {
    canvas.remove();
    await recording.dispose();
  }
});
