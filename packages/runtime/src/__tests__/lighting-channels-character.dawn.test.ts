import { mkdirSync, writeFileSync } from 'node:fs';
import { standard3dBrowserPlugin } from '@forgeax/engine-render-kernel/plugins/standard-3d-browser';
import { kernelDeviceRecorder } from '@forgeax/engine-rhi-debug';
import { it } from 'vitest';
import { createKernelCompatRenderer } from '../createKernelCompatRenderer';
import { CHANNEL_CHARACTER_SIZE, verifyCharacterFill } from './lighting-channels-character.fixture';
import { renderValue } from './standard-gbuffer-replay.fixture';

it('keeps character fill while removing it from the visible environment in both paths', {
  timeout: 300_000,
}, async () => {
  const recording = kernelDeviceRecorder();
  const host = renderValue(
    await createKernelCompatRenderer(null, {
      renderPlugins: [standard3dBrowserPlugin()],
      width: CHANNEL_CHARACTER_SIZE,
      height: CHANNEL_CHARACTER_SIZE,
      gpuDeviceObserver: recording.observer,
      outputFormat: 'rgba8unorm',
    }),
  );
  const directory = 'artifacts/lighting-channels/dawn-character';
  mkdirSync(directory, { recursive: true });
  try {
    await verifyCharacterFill(host.renderer, recording.recorder, (name, bytes) =>
      writeFileSync(`${directory}/${name}`, bytes),
    );
  } finally {
    renderValue(await host.renderer.dispose());
    await recording.dispose();
  }
});
