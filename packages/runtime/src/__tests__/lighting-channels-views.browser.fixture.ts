import { commands } from 'vitest/browser';
import { constructRuntimeRendererHost } from '../internal-renderer-host-shim';
import { recordKernelDevice } from './helpers/kernel-device-recording';
import { CHANNEL_SIZE } from './lighting-channels.fixture';
import { verifyChannelViews } from './lighting-channels-views.fixture';
import { renderValue } from './standard-gbuffer-replay.fixture';

export async function runLightingChannelViews(mode: 'world' | 'publication') {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = CHANNEL_SIZE;
  document.body.append(canvas);
  const recording = recordKernelDevice(canvas);
  const identity = { source: 'lighting-channels-browser-views', epoch: 1 };
  const host = renderValue(
    await constructRuntimeRendererHost(canvas, {
      ...recording.options,
      ...(mode === 'publication' ? { publicationSource: identity } : {}),
    }),
  );
  const save = async (name: string, bytes: Uint8Array) => {
    let binary = '';
    for (let i = 0; i < bytes.length; i += 8192)
      binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
    await commands.writeFile(
      `artifacts/lighting-channels/browser-views-${mode}/${name}`,
      btoa(binary),
      'base64',
    );
  };
  try {
    await verifyChannelViews(
      host.renderer,
      recording.recorder,
      save,
      mode === 'publication' ? { assets: host.assets, identity } : undefined,
    );
  } finally {
    renderValue(await host.renderer.dispose());
    canvas.remove();
    await recording.dispose();
  }
}
