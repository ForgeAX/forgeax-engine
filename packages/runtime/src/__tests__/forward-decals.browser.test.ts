import { encodePng } from '@forgeax/engine-image/png';
import { standard3dBrowserPlugin } from '@forgeax/engine-render-kernel/plugins/standard-3d-browser';
import { expect, it } from 'vitest';
import { commands } from 'vitest/browser';
import { createKernelCompatRenderer } from '../createKernelCompatRenderer';
import { verifyDecals } from './decals.fixture';
import { base64Bytes } from './helpers/forward-gtao-capture';
import { recordKernelDevice } from './helpers/kernel-device-recording';

it.each([
  'webgpu',
  'wgpu-webgl2',
] as const)('projects ordered color, normal and roughness decals before Forward lighting on %s', {
  timeout: 180_000,
}, async (backend) => {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 128;
  document.body.append(canvas);
  const recording = recordKernelDevice(canvas, backend);
  const created = await createKernelCompatRenderer(canvas, {
    renderPlugins: [standard3dBrowserPlugin()],
    ...recording.options,
  });
  if (!created.ok) {
    canvas.remove();
    await recording.dispose();
    throw created.error;
  }
  try {
    const initialized = await created.value.initialization;
    if (!initialized.ok) throw initialized.error;
    expect(created.value.renderer.inspect().capabilities.backendKind).toBe(backend);
    await verifyDecals(
      created.value.renderer,
      recording.recorder,
      async (name, bytes) => {
        const prefix = `artifacts/webgl2-six/decals/${backend}-${name}`;
        await commands.writeFile(prefix, base64Bytes(bytes), 'base64');
        if (name.endsWith('.rgba'))
          await commands.writeFile(
            prefix.replace('.rgba', '.png'),
            base64Bytes(encodePng(128, 128, bytes)),
            'base64',
          );
      },
      60,
      'forward',
    );
  } finally {
    await created.value.renderer.dispose();
    await recording.dispose();
    canvas.remove();
  }
});
