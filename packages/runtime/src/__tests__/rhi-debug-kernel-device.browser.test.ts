import { expect, it } from 'vitest';
import { verifyKernelDeviceCapture } from './rhi-debug-kernel-device.fixture';

it('captures a frame from a kernel-owned canvas device, surface pass included, and replays it', {
  timeout: 120_000,
}, async () => {
  if (!navigator.gpu) throw new Error('WebGPU is required');
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 96;
  document.body.append(canvas);
  try {
    const facts = await verifyKernelDeviceCapture(canvas, '/shaders/manifest.json');
    expect(facts.passes).toBeGreaterThanOrEqual(3);
  } finally {
    canvas.remove();
  }
});
