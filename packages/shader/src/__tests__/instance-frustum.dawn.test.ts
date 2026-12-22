import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

it('compacts retained rows independently for the camera and cascades, preserving indexed draws', async () => {
  const adapter = await navigator.gpu.requestAdapter();
  if (!adapter) throw new Error('Missing adapter');
  const device = await adapter.requestDevice({ requiredFeatures: ['indirect-first-instance'] });
  try {
    const code = readFileSync(new URL('../instance-frustum.wgsl', import.meta.url), 'utf8');
    const pipeline = await device.createComputePipelineAsync({
      layout: 'auto',
      compute: { module: device.createShaderModule({ code }), entryPoint: 'compact' },
    });
    const storage = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST;
    const make = (size: number, usage = storage) => device.createBuffer({ size, usage });
    const count = 67;
    const views = new Uint32Array(3 * 36);
    const f = new Float32Array(views.buffer);
    const objects = new Float32Array((count + 7) * 24);
    const expected: number[][] = [[], [], []];
    for (let i = 0; i < count; i++) {
      // Quarter turn and nonuniform scale. The long axis points along X.
      const x = i % 3 === 0 ? 1.75 : i % 3 === 1 ? 5 : 20;
      objects.set([0, 1, 0, 0, -2, 0, 0, 0, 0, 0, 1, 0, x, 0, 0.5, 1], (7 + i) * 24);
      if (i % 3 !== 2) expected[i % 3]?.push(7 + i);
    }
    for (const [i, x] of [0, 5, 10].entries()) {
      const o = i * 36;
      f.set([1, 0, 0, 1 - x, -1, 0, 0, 1 + x, 0, 1, 0, 1, 0, -1, 0, 1, 0, 0, 1, 0, 0, 0, -1, 1], o);
      f.set([-0.1, -0.5, -0.1, 0, 0.1, 0.5, 0.1, 0], o + 24);
      views[o + 27] = 7;
      views.set([count, 12, 3, 0xffffffff, i * count], o + 31);
    }
    const inputs = make(views.byteLength),
      scene = make(objects.byteLength);
    const rows = make(count * 3 * 4),
      args = make(60, storage | GPUBufferUsage.INDIRECT);
    const target = device.createTexture({
      size: [256, 1],
      format: 'r32uint',
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC,
    });
    const material = device.createShaderModule({
      code: `
      struct Out { @builtin(position) p: vec4f, @location(0) @interpolate(flat) row:u32 }
      @group(0) @binding(0) var<storage,read> visible:array<u32>;
      @vertex fn vs(@builtin(instance_index) i:u32)->Out {
        return Out(vec4f((f32(i)+0.5)/128.0-1.0,0.0,0.5,1.0),visible[i]);
      }
      @fragment fn fs(input:Out)->@location(0) u32 {return input.row;}
    `,
    });
    const raster = await device.createRenderPipelineAsync({
      layout: 'auto',
      vertex: { module: material, entryPoint: 'vs' },
      fragment: { module: material, entryPoint: 'fs', targets: [{ format: 'r32uint' }] },
      primitive: { topology: 'point-list' },
    });
    const visible = device.createBindGroup({
      layout: raster.getBindGroupLayout(0),
      entries: [{ binding: 0, resource: { buffer: rows } }],
    });
    const ib = make(60, GPUBufferUsage.INDEX | GPUBufferUsage.COPY_DST);
    device.queue.writeBuffer(ib, 0, new Uint32Array(15).fill(1));
    const read = make(
      1024 + rows.size + args.size,
      GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST,
    );
    const bg = device.createBindGroup({
      layout: pipeline.getBindGroupLayout(0),
      entries: [inputs, scene, rows, args].map((buffer, binding) => ({
        binding,
        resource: { buffer },
      })),
    });
    device.queue.writeBuffer(inputs, 0, views);
    for (const moving of [false, true]) {
      if (moving) objects[7 * 24 + 12] = 10;
      device.queue.writeBuffer(scene, 0, objects);
      const encoder = device.createCommandEncoder();
      const pass = encoder.beginComputePass();
      pass.setPipeline(pipeline);
      pass.setBindGroup(0, bg);
      pass.dispatchWorkgroups(3);
      pass.end();
      const draw = encoder.beginRenderPass({
        colorAttachments: [
          {
            view: target.createView(),
            loadOp: 'clear',
            storeOp: 'store',
            clearValue: [0, 0, 0, 0],
          },
        ],
      });
      draw.setPipeline(raster);
      draw.setBindGroup(0, visible);
      draw.setIndexBuffer(ib, 'uint32');
      for (let i = 0; i < 3; i++) draw.drawIndexedIndirect(args, 20 * i);
      draw.end();
      encoder.copyTextureToBuffer(
        { texture: target },
        { buffer: read, offset: args.size + rows.size, bytesPerRow: 1024 },
        [256, 1],
      );
      encoder.copyBufferToBuffer(args, 0, read, 0, args.size);
      encoder.copyBufferToBuffer(rows, 0, read, args.size, rows.size);
      device.queue.submit([encoder.finish()]);
      await read.mapAsync(GPUMapMode.READ);
      const data = new Uint32Array(read.getMappedRange());
      if (moving) {
        expected[0]?.shift();
        expected[2]?.push(7);
      }
      for (const [i, ids] of expected.entries()) {
        const start = 15 + count * 3 + i * count;
        expect([...data.slice(start, start + count)]).toEqual([
          ...ids,
          ...new Array(count - ids.length).fill(0),
        ]);
        expect([...data.slice(i * 5, i * 5 + 5)]).toEqual([
          12,
          ids.length,
          3,
          0xffffffff,
          i * count,
        ]);
        expect([...data.slice(15 + i * count, 15 + i * count + ids.length)]).toEqual(ids);
      }
      read.unmap();
    }
  } finally {
    device.destroy();
  }
});
