import { standard3dBrowserPlugin } from '@forgeax/engine-render-kernel/plugins/standard-3d-browser';
import { expect, it } from 'vitest';
import { commands } from 'vitest/browser';
import { createKernelCompatRenderer } from '../createKernelCompatRenderer';
import { base64Bytes } from './helpers/forward-gtao-capture';
import { recordKernelDevice } from './helpers/kernel-device-recording';
import { PCSS_SIZE, verifyPortablePcss } from './helpers/portable-pcss';

it.each(['webgpu', 'wgpu-webgl2'] as const)('qualifies PCSS blocker-distance penumbra on %s', {
  timeout: 180_000,
}, async (backend) => {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = PCSS_SIZE;
  document.body.append(canvas);
  const recording = recordKernelDevice(canvas, backend);
  const created = await createKernelCompatRenderer(canvas, {
    ...recording.options,
    renderPlugins: [standard3dBrowserPlugin()],
  });
  if (!created.ok) {
    canvas.remove();
    await recording.dispose();
    throw created.error;
  }
  try {
    expect(created.value.renderer.inspect().capabilities.backendKind).toBe(backend);
    await verifyPortablePcss(created.value.renderer, recording.recorder, (name, bytes) =>
      commands.writeFile(
        `artifacts/webgl2-six/pcss/${backend}-${name}`,
        base64Bytes(bytes),
        'base64',
      ),
    );
  } finally {
    expect((await created.value.renderer.dispose()).ok).toBe(true);
    await recording.dispose();
    canvas.remove();
  }
});
