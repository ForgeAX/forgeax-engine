import { expect, it } from 'vitest';
import { CloudGpuFixture } from '../../__tests__/cloud-mode0-kernels.fixture';
import { cloudReconstructWgsl } from '../../kernel-wgsl';

it('reprojects only older pixels and changes only their RGB exposure', async () => {
  const adapter = await navigator.gpu.requestAdapter();
  if (!adapter) throw new Error('Dawn adapter unavailable');
  const device = await adapter.requestDevice();
  const gpu = new CloudGpuFixture(device);
  try {
    const checker = gpu.target(8, 8, 'depth32float');
    const current = gpu.color(2, 2, [0, 1, 0, 0.75]);
    const distance = gpu.color(2, 2, [1, 10, 0, 0]);
    const previous = gpu.color(8, 8, [1, 0, 0, 0.5]);
    const oldDistance = gpu.color(8, 8, [2, 10, 0, 0]);
    const color = gpu.target(8, 8),
      depth = gpu.target(8, 8);
    const inputs = {
      1: checker.createView(),
      2: current.createView(),
      3: distance.createView(),
      4: previous.createView(),
      5: oldDistance.createView(),
      6: device.createSampler({ minFilter: 'linear', magFilter: 'linear' }),
    };
    for (const history of [false, true]) {
      await gpu.draw(cloudReconstructWgsl(false), { 0: gpu.frame(8, 8, 2, history), ...inputs }, [
        color,
        depth,
      ]);
      const values = await gpu.read(color),
        distances = await gpu.read(depth);
      for (let i = 0; i < 64; i++) {
        const fresh = !history || (i % 4 === 0 && Math.floor(i / 8) % 4 === 2);
        expect(Array.from(values.subarray(i * 4, i * 4 + 4))).toEqual(
          fresh ? [0, 1, 0, 0.75] : [0.25, 0, 0, 0.5],
        );
        expect(distances[i * 4]).toBe(fresh ? 1 : 2);
        expect(distances[i * 4 + 1]).toBe(10);
      }
    }
  } finally {
    gpu.dispose();
    device.destroy();
  }
});

it('keeps sky history at infinite reverse Z but rejects an occluding finite depth', async () => {
  const adapter = await navigator.gpu.requestAdapter();
  if (!adapter) throw new Error('Dawn adapter unavailable');
  const device = await adapter.requestDevice();
  const gpu = new CloudGpuFixture(device);
  try {
    const checker = gpu.target(4, 4, 'depth32float');
    const color = gpu.target(4, 4);
    const depth = gpu.target(4, 4);
    const inputs = {
      0: gpu.frame(8, 8, 0, true),
      1: checker.createView(),
      2: gpu.color(2, 2, [0, 1, 0, 0.75]).createView(),
      3: gpu.color(2, 2, [5, 65504, 0, 0]).createView(),
      4: gpu.color(4, 4, [1, 0, 0, 0.5]).createView(),
      5: gpu.color(4, 4, [5, 1677, 0, 0]).createView(),
      6: device.createSampler({ minFilter: 'linear', magFilter: 'linear' }),
    };
    for (const z of [0, 0.01]) {
      const command = device.createCommandEncoder();
      command
        .beginRenderPass({
          colorAttachments: [],
          depthStencilAttachment: {
            view: checker.createView(),
            depthLoadOp: 'clear',
            depthClearValue: z,
            depthStoreOp: 'store',
          },
        })
        .end();
      device.queue.submit([command.finish()]);
      await gpu.draw(cloudReconstructWgsl(false), inputs, [color, depth]);
      const pixels = await gpu.read(color);
      const distances = await gpu.read(depth);
      for (let i = 0; i < 16; i++) {
        const fresh = i % 2 === 0 && Math.floor(i / 4) % 2 === 1;
        const retained = z === 0 && !fresh;
        expect(pixels[i * 4]).toBe(retained ? 0.25 : 0);
        expect(pixels[i * 4 + 1]).toBe(retained ? 0 : 1);
        if (z === 0) expect(distances[i * 4 + 1]).toBe(1677);
      }
    }
  } finally {
    gpu.dispose();
    device.destroy();
  }
});

it('keeps sky history and avoids clamping cloud depth to Camera.far on finite reverse-Z projections', async () => {
  const adapter = await navigator.gpu.requestAdapter();
  if (!adapter) throw new Error('Dawn adapter unavailable');
  const device = await adapter.requestDevice();
  const gpu = new CloudGpuFixture(device);
  try {
    const checker = gpu.target(4, 4, 'depth32float');
    const color = gpu.target(4, 4);
    const depth = gpu.target(4, 4);
    const inputs = {
      0: gpu.frame(8, 8, 0, true, 400),
      1: checker.createView(),
      2: gpu.color(2, 2, [0, 1, 0, 0.75]).createView(),
      3: gpu.color(2, 2, [5, 65504, 0, 0]).createView(),
      4: gpu.color(4, 4, [1, 0, 0, 0.5]).createView(),
      5: gpu.color(4, 4, [5, 65504, 0, 0]).createView(),
      6: device.createSampler({ minFilter: 'linear', magFilter: 'linear' }),
    };
    for (const z of [0, 0.01]) {
      const command = device.createCommandEncoder();
      command
        .beginRenderPass({
          colorAttachments: [],
          depthStencilAttachment: {
            view: checker.createView(),
            depthLoadOp: 'clear',
            depthClearValue: z,
            depthStoreOp: 'store',
          },
        })
        .end();
      device.queue.submit([command.finish()]);
      await gpu.draw(cloudReconstructWgsl(false), inputs, [color, depth]);
      const pixels = await gpu.read(color);
      const distances = await gpu.read(depth);
      for (let i = 0; i < 16; i++) {
        const fresh = i % 2 === 0 && Math.floor(i / 4) % 2 === 1;
        const retained = z === 0 && !fresh;
        expect(pixels[i * 4]).toBe(retained ? 0.25 : 0);
        expect(pixels[i * 4 + 1]).toBe(retained ? 0 : 1);
        if (z === 0) {
          expect(distances[i * 4]).toBe(5);
          expect(distances[i * 4 + 1]).toBe(65504);
        }
      }
    }
  } finally {
    gpu.dispose();
    device.destroy();
  }
});
