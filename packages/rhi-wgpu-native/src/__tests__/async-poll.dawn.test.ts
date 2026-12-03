import { describe, expect, it } from 'vitest';
import { createGpu } from '../index';

async function requestNativeDevice(): Promise<GPUDevice | null> {
  const gpu = createGpu();
  if (!gpu.ok) return null;
  const adapter = await gpu.value.requestAdapter({ powerPreference: 'high-performance' });
  if (!adapter) return null;
  return (await adapter.requestDevice()) as unknown as GPUDevice;
}

describe('rhi-wgpu-native non-blocking async poll driver', () => {
  it('resolves onSubmittedWorkDone and mapAsync without blocking the JS thread and preserves submission order', async () => {
    const device = await requestNativeDevice();
    if (!device) return;
    const errors: string[] = [];
    device.addEventListener('uncapturederror', (event) => errors.push(event.error.message));

    try {
      const module = device.createShaderModule({
        code: `
          @group(0) @binding(0) var<storage, read_write> outData: array<u32>;
          @compute @workgroup_size(64)
          fn main(@builtin(global_invocation_id) gid: vec3u) {
            var acc: u32 = gid.x + 1u;
            for (var i: u32 = 0u; i < 4000u; i = i + 1u) {
              acc = (acc * 1664525u + 1013904223u) ^ (i + gid.x);
            }
            if (gid.x < 64u) {
              outData[gid.x] = acc;
            }
          }
        `,
      });
      const pipeline = device.createComputePipeline({
        layout: 'auto',
        compute: { module, entryPoint: 'main' },
      });
      const storage = device.createBuffer({
        size: 256,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC,
      });
      const stagingA = device.createBuffer({
        size: 256,
        usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
      });
      const stagingB = device.createBuffer({
        size: 256,
        usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
      });
      const bg = device.createBindGroup({
        layout: pipeline.getBindGroupLayout(0),
        entries: [{ binding: 0, resource: { buffer: storage } }],
      });

      const submitHeavy = (staging: GPUBuffer, groups: number) => {
        const enc = device.createCommandEncoder();
        const pass = enc.beginComputePass();
        pass.setPipeline(pipeline);
        pass.setBindGroup(0, bg);
        pass.dispatchWorkgroups(groups);
        pass.end();
        enc.copyBufferToBuffer(storage, 0, staging, 0, 256);
        device.queue.submit([enc.finish()]);
      };

      // Submit frame 1 and register 6 concurrent waiters (> default UV_THREADPOOL_SIZE=4)
      submitHeavy(stagingA, 256);
      const order: string[] = [];
      const w1 = device.queue.onSubmittedWorkDone().then(() => order.push('sub1'));
      const extraWaiters = Array.from({ length: 5 }, () => device.queue.onSubmittedWorkDone());
      const mapA = stagingA.mapAsync(GPUMapMode.READ);

      // Submit frame 2 immediately on the JS thread while frame 1 is still in flight
      const beforeSubmit2 = performance.now();
      submitHeavy(stagingB, 256);
      const submit2Ms = performance.now() - beforeSubmit2;
      const w2 = device.queue.onSubmittedWorkDone().then(() => order.push('sub2'));
      const mapB = stagingB.mapAsync(GPUMapMode.READ);
      const w3 = device.queue.onSubmittedWorkDone().then(() => order.push('sub3'));

      // An event-loop turn (setImmediate) must execute without blocking synchronously in queueWait()
      const beforeImmediate = performance.now();
      await new Promise<void>((resolve) => setImmediate(resolve));
      const immediateMs = performance.now() - beforeImmediate;

      await Promise.all([w1, w2, w3, ...extraWaiters, mapA, mapB]);
      const dataA = new Uint32Array(stagingA.getMappedRange().slice(0));
      const dataB = new Uint32Array(stagingB.getMappedRange().slice(0));
      stagingA.unmap();
      stagingB.unmap();

      expect(order).toEqual(['sub1', 'sub2', 'sub3']);
      expect(dataA[0]).toBeGreaterThan(0);
      expect(dataB[0]).toBe(dataA[0]);
      // Sanity check that registering/submitting frame 2 was not blocked by a sync poll
      expect(submit2Ms).toBeLessThan(1000);
      expect(immediateMs).toBeLessThan(1000);
      expect(errors).toEqual([]);

      storage.destroy();
      stagingA.destroy();
      stagingB.destroy();
    } finally {
      device.destroy();
    }
  });

  it('aborts pending mapAsync cleanly on unmap() and allows subsequent mapAsync', async () => {
    const device = await requestNativeDevice();
    if (!device) return;
    const errors: string[] = [];
    device.addEventListener('uncapturederror', (event) => errors.push(event.error.message));

    try {
      const src = device.createBuffer({
        size: 16,
        usage: GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST,
      });
      const staging = device.createBuffer({
        size: 16,
        usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
      });
      device.queue.writeBuffer(src, 0, new Uint32Array([42, 99, 7, 13]));
      const enc1 = device.createCommandEncoder();
      enc1.copyBufferToBuffer(src, 0, staging, 0, 16);
      device.queue.submit([enc1.finish()]);

      const aborted = staging.mapAsync(GPUMapMode.READ);
      staging.unmap();
      await expect(aborted).rejects.toThrow(/AbortError|unmapped|destroyed/i);

      // Re-map the same staging buffer after abort to prove native state stayed consistent
      await staging.mapAsync(GPUMapMode.READ);
      const out = new Uint32Array(staging.getMappedRange().slice(0));
      staging.unmap();
      expect(Array.from(out)).toEqual([42, 99, 7, 13]);
      expect(errors).toEqual([]);

      src.destroy();
      staging.destroy();
    } finally {
      device.destroy();
    }
  });

  it('settles pending waiters cleanly when device.destroy() is called', async () => {
    const device = await requestNativeDevice();
    if (!device) return;

    const enc = device.createCommandEncoder();
    device.queue.submit([enc.finish()]);
    const done = device.queue.onSubmittedWorkDone();
    device.destroy();
    await expect(done).resolves.toBeUndefined();
  });
});
