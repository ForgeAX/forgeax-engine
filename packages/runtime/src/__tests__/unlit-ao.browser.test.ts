import { standard3dBrowserPlugin } from '@forgeax/engine-render-kernel/plugins/standard-3d-browser';
import { expect, it } from 'vitest';
import { commands } from 'vitest/browser';
import { createKernelCompatRenderer } from '../createKernelCompatRenderer';
import { base64Bytes } from './helpers/forward-gtao-capture';
import { createForwardGtaoSceneDataConsumer } from './helpers/forward-gtao-scene-data';
import { recordKernelDevice } from './helpers/kernel-device-recording';
import { UNLIT_AO_SIZE, verifyUnlitAo } from './helpers/unlit-ao';

it.each([
  'webgpu',
  'wgpu-webgl2',
] as const)('renders Unlit and PBR-Skin AO with rigid, masked and posed depth coverage on %s', {
  timeout: 180_000,
}, async (backend) => {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = UNLIT_AO_SIZE;
  document.body.append(canvas);
  const surface =
    backend === 'webgpu'
      ? createForwardGtaoSceneDataConsumer(UNLIT_AO_SIZE, UNLIT_AO_SIZE)
      : undefined;
  const recording = recordKernelDevice(canvas, backend);
  let host: Awaited<ReturnType<typeof createKernelCompatRenderer>> | undefined;
  try {
    host = await createKernelCompatRenderer(canvas, {
      renderPlugins: [standard3dBrowserPlugin()],
      ...recording.options,
      features: surface === undefined ? [] : [surface.feature],
    });
    if (!host.ok) throw host.error;
    const initialized = await host.value.initialization;
    if (!initialized.ok) throw initialized.error;
    expect(host.value.renderer.inspect().capabilities.backendKind).toBe(backend);
    await verifyUnlitAo(
      host.value as unknown as Parameters<typeof verifyUnlitAo>[0],
      recording.recorder,
      async (lane, tape) => {
        await commands.writeFile(
          `artifacts/ao-validation/${backend}-skin-${lane}.json`,
          JSON.stringify({ digest: tape.digest, bytesBase64: base64Bytes(tape.bytes) }),
        );
      },
      surface,
    );
  } finally {
    if (host?.ok) expect((await host.value.renderer.dispose()).ok).toBe(true);
    await recording.dispose();
    canvas.remove();
  }
});
