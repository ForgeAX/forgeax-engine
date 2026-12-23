import { expect, it } from 'vitest';
import { buildOcclusionCullWgsl } from '../kernel/post-and-features-wgsl.js';

it('submits rows beyond the verdict texture once to their original indirect draws', async () => {
  const adapter = await navigator.gpu.requestAdapter();
  if (!adapter) throw new Error('The instance occlusion test requires a Dawn adapter');
  const device = await adapter.requestDevice();
  try {
    const pipeline = await device.createComputePipelineAsync({
      layout: 'auto',
      compute: {
        module: device.createShaderModule({ code: buildOcclusionCullWgsl('draw') }),
        entryPoint: 'cs_main',
      },
    });
    const buffer = (data: Uint32Array | Float32Array, usage: number = GPUBufferUsage.STORAGE) => {
      const b = device.createBuffer({
        size: data.byteLength,
        usage: usage | GPUBufferUsage.COPY_SRC,
        mappedAtCreation: true,
      });
      new Uint8Array(b.getMappedRange()).set(new Uint8Array(data.buffer));
      b.unmap();
      return { buffer: b };
    };
    const uniforms = new Float32Array(20);
    uniforms.set([256, 256], 16);
    // Zero bounds rows forces a visible verdict. Use a nonzero list offset and two overflow strides.
    const slots = 514;
    const rows = Uint32Array.from({ length: slots + 1 }, (_, i) => i);
    const draws = new Uint32Array(slots);
    draws.fill(1, 300);
    draws[512] = 0xffffffff;
    const args = buffer(Uint32Array.of(3, 0, 0, 0, 0, 6, 0, 0, 0, 300));
    const visible = buffer(new Uint32Array(slots));
    const resources = [
      buffer(uniforms, GPUBufferUsage.UNIFORM),
      device
        .createTexture({
          size: [1, 1],
          format: 'rgba8unorm',
          usage: GPUTextureUsage.TEXTURE_BINDING,
        })
        .createView(),
      buffer(Uint32Array.of(1, slots, 0, 0xffffffff, 0, 0, 0, 0, 0, 0, 0, 0)),
      buffer(rows),
      device
        .createTexture({
          size: [256, 1],
          format: 'rgba8unorm',
          usage: GPUTextureUsage.STORAGE_BINDING,
        })
        .createView(),
      args,
      buffer(draws),
      visible,
    ];
    const encoder = device.createCommandEncoder();
    const pass = encoder.beginComputePass();
    pass.setPipeline(pipeline);
    pass.setBindGroup(
      0,
      device.createBindGroup({
        layout: pipeline.getBindGroupLayout(0),
        entries: resources.map((resource, binding) => ({ binding, resource })),
      }),
    );
    pass.dispatchWorkgroups(4);
    pass.end();
    const out = device.createBuffer({
      size: args.buffer.size + visible.buffer.size,
      usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST,
    });
    encoder.copyBufferToBuffer(args.buffer, 0, out, 0, args.buffer.size);
    encoder.copyBufferToBuffer(visible.buffer, 0, out, args.buffer.size, visible.buffer.size);
    device.queue.submit([encoder.finish()]);
    await out.mapAsync(GPUMapMode.READ);
    const words = new Uint32Array(out.getMappedRange()).slice();
    out.unmap();
    expect(words[1]).toBe(300);
    expect(words[6]).toBe(213);
    expect(words.slice(10, 310).sort()).toEqual(rows.slice(1, 301));
    expect(words.slice(310, 523).sort()).toEqual(rows.slice(301).filter((row) => row !== 513));
  } finally {
    device.destroy();
  }
});
