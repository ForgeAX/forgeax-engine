import { expect, it } from 'vitest';
import { verifyKernelDeviceCapture } from './rhi-debug-kernel-device.fixture';

it('captures a WebGL2 frame through the WebGPU twin and replays it to the WebGL2 pixels', {
  timeout: 120_000,
}, async () => {
  if (!navigator.gpu) throw new Error('WebGPU is required for the twin');
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 96;
  document.body.append(canvas);
  try {
    const facts = await verifyKernelDeviceCapture(canvas, '/shaders/manifest.json', 'webgl2');
    expect(facts.passes).toBeGreaterThanOrEqual(2);
  } finally {
    canvas.remove();
  }
});
