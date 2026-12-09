import { expect, it } from 'vitest';
import { createRenderer } from '../createRenderer';

it('reports the kernel-owned GPUDevice to RendererOptions.gpuDeviceObserver', {
  timeout: 120_000,
}, async () => {
  const devices: GPUDevice[] = [];
  const created = await createRenderer(null as never, {
    gpuDeviceObserver: {
      deviceCreated(device) {
        devices.push(device);
      },
    },
  });
  if (!created.ok) throw created.error;
  try {
    expect(devices).toHaveLength(1);
    expect(typeof devices[0]?.createBuffer).toBe('function');
  } finally {
    await created.value.dispose();
  }
});
