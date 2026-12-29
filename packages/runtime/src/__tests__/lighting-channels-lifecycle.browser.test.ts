import { standard3dBrowserPlugin } from '@forgeax/engine-render-kernel/plugins/standard-3d-browser';
import { it } from 'vitest';
import { commands, page } from 'vitest/browser';
import { createKernelCompatRenderer } from '../createKernelCompatRenderer';
import { recordKernelDevice } from './helpers/kernel-device-recording';
import { CHANNEL_SIZE } from './lighting-channels.fixture';
import { channelHostLoss, verifyChannelLifecycle } from './lighting-channels-lifecycle.fixture';
import { renderValue } from './standard-gbuffer-replay.fixture';

it('retains browser channel facts across mutations, World replacement and host recovery', {
  timeout: 300_000,
}, async () => {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = CHANNEL_SIZE;
  document.body.append(canvas);
  const recording = recordKernelDevice(canvas);
  const loss = channelHostLoss();
  const host = renderValue(
    await createKernelCompatRenderer(canvas, {
      ...recording.options,
      renderPlugins: [standard3dBrowserPlugin()],
      deviceFaults: loss.deviceFaults,
      outputFormat: 'rgba8unorm',
    }),
  );
  const save = async (name: string, bytes: Uint8Array) => {
    let binary = '';
    for (let i = 0; i < bytes.length; i += 8192)
      binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
    await commands.writeFile(
      `artifacts/lighting-channels/browser-lifecycle/${name}`,
      btoa(binary),
      'base64',
    );
    if (name.endsWith('.rhitape')) {
      const shot = await page.elementLocator(canvas).screenshot({ base64: true });
      await commands.writeFile(
        `artifacts/lighting-channels/browser-lifecycle/${name.replace('.rhitape', '-display.png')}`,
        typeof shot === 'string' ? shot : shot.base64,
        'base64',
      );
    }
  };
  try {
    await verifyChannelLifecycle(host.renderer, () => recording.recorder, loss, save);
  } finally {
    renderValue(await host.renderer.dispose());
    canvas.remove();
    await recording.dispose();
  }
});
