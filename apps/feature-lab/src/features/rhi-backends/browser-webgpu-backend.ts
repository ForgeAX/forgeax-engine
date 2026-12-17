import { CheckList, defineFeature } from '../../lab/feature';
import { readBack, webgpuDevice } from './support/gpu';

export default defineFeature({
  title: 'Browser WebGPU backend',
  catalog: 'Browser WebGPU backend',
  kind: 'probe',
  summary:
    'The lab App renders on the browser WebGPU backend, and a standalone GPUDevice records, submits, and reads back real GPU work.',
  expect:
    "All checks pass: the lab renderer reports backendKind 'webgpu', and a queue.writeBuffer -> copyBufferToBuffer -> mapAsync round trip returns the written words.",
  setup({ app }) {
    return {
      async checks() {
        const checks = new CheckList();
        checks.equal(
          'lab renderer backendKind',
          app.renderer.inspect().capabilities.backendKind,
          'webgpu',
        );
        const gpu = await webgpuDevice(checks);
        if (gpu === undefined) return checks.items;
        const { device } = gpu;
        try {
          const src = device.createBuffer({
            size: 16,
            usage: GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST,
          });
          const dst = device.createBuffer({
            size: 16,
            usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST,
          });
          device.queue.writeBuffer(src, 0, new Uint32Array([7, 11, 13, 17]));
          const encoder = device.createCommandEncoder({ label: 'lab-webgpu-roundtrip' });
          encoder.copyBufferToBuffer(src, 0, dst, 0, 16);
          device.queue.submit([encoder.finish()]);
          const bytes = await readBack(device, dst, 16);
          checks.equal(
            'GPU readback words',
            typeof bytes === 'string' ? bytes : Array.from(new Uint32Array(bytes)),
            [7, 11, 13, 17],
          );
          src.destroy();
          dst.destroy();
        } finally {
          device.destroy();
        }
        return checks.items;
      },
    };
  },
});
