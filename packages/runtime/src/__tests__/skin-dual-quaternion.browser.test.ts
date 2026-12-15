// Dual-quaternion skinning on browser WebGPU and on the wgpu WebGL2 kernel,
// whose uniform palette path reads the same self-describing joint slots.

import { it } from 'vitest';
import { createKernelCompatRenderer } from '../createKernelCompatRenderer';
import { recordKernelDevice } from './helpers/kernel-device-recording';
import { TWIST_SIZE, verifyTwistSkinning } from './skin-dual-quaternion.fixture';
import { renderValue } from './standard-gbuffer-replay.fixture';

it.each([
  'webgpu',
  'wgpu-webgl2',
] as const)('draws dual-quaternion and linear twist silhouettes that match CPU skinning on %s', {
  timeout: 240_000,
}, async (backend) => {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = TWIST_SIZE;
  document.body.append(canvas);
  const recording = recordKernelDevice(canvas, backend);
  const host = await createKernelCompatRenderer(canvas, recording.options);
  if (!host.ok) throw host.error;
  renderValue(await host.value.initialization);
  const renderer = host.value.renderer;
  try {
    await verifyTwistSkinning(renderer);
  } finally {
    renderer.dispose();
    canvas.remove();
  }
});
