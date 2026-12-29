import { mkdirSync, writeFileSync } from 'node:fs';
import { standard3dBrowserPlugin } from '@forgeax/engine-render-kernel/plugins/standard-3d-browser';
import { kernelDeviceRecorder } from '@forgeax/engine-rhi-debug';
import { it } from 'vitest';
import { createKernelCompatRenderer } from '../createKernelCompatRenderer';
import { luminancePng } from './hdr-evidence.fixture';
import { CHANNEL_SIZE } from './lighting-channels.fixture';
import { verifyChannelShadows } from './lighting-channels-shadow.fixture';
import { renderValue } from './standard-gbuffer-replay.fixture';

it('keeps direct matching independent of directional, spot and point shadow casters', {
  timeout: 300_000,
}, async () => {
  const recording = kernelDeviceRecorder();
  const host = renderValue(
    await createKernelCompatRenderer(null, {
      renderPlugins: [standard3dBrowserPlugin()],
      width: CHANNEL_SIZE,
      height: CHANNEL_SIZE,
      gpuDeviceObserver: recording.observer,
      outputFormat: 'rgba8unorm',
    }),
  );
  const directory = 'artifacts/lighting-channels/dawn-shadow';
  mkdirSync(directory, { recursive: true });
  try {
    await verifyChannelShadows(
      host.renderer,
      recording.recorder,
      async (name, tape, image, facts) => {
        writeFileSync(`${directory}/${name}.rhitape`, tape.bytes);
        writeFileSync(`${directory}/${name}.png`, luminancePng(image, CHANNEL_SIZE));
        writeFileSync(
          `${directory}/${name}.json`,
          JSON.stringify({ digest: tape.digest, facts }, null, 2),
        );
      },
    );
  } finally {
    renderValue(await host.renderer.dispose());
    await recording.dispose();
  }
});
