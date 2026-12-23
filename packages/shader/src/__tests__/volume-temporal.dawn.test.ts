import { expect, it } from 'vitest';
import { VOLUME_TEMPORAL_KERNEL_WGSL } from '../embedded-wgsl.js';

// Reverse-Z with clip.w = view Z, clip.z = 1. Moving the previous eye
// half a metre left at Z=4 projects column 3 halfway between columns 3 and 4.
// A fixed device depth of 0.5 would move it a whole texel instead.
it('filters fog history by the integrated receiver before mixing any bilinear taps', async () => {
  const adapter = await navigator.gpu.requestAdapter();
  if (!adapter) throw new Error('Fog reprojection requires a Dawn adapter');
  const device = await adapter.requestDevice();
  try {
    const size = 8;
    const current = new Uint16Array(size * size * 4).fill(0x3c00);
    const history = new Uint16Array(current.length).fill(0x3800);
    const distances = new Float32Array(size * size);
    const previous = new Float32Array(size * size);
    for (let channel = 3; channel < current.length; channel += 4) current[channel] = 0;
    for (let y = 0; y < size; y++) {
      const p = y * size + 3;
      current.fill(0, p * 4, p * 4 + 4);
      history.fill(0x3c00, p * 4, p * 4 + 4);
      current[p * 4 + 3] = 0x3c00;
      history[p * 4 + 3] = 0;
      distances[p] = Math.hypot(4, y - 3.5, 0.5);
      const matched = Math.hypot(4, y - 3.5);
      // All behind, all in front, left only, right only, both, missing.
      previous[p] = [12, 1, matched, 12, matched, 0][y] ?? 0;
      previous[p + 1] = [12, 1, 1, matched, matched, 0][y] ?? 0;
    }
    const upload = (values: Uint16Array<ArrayBuffer> | Float32Array<ArrayBuffer>) => {
      const f32 = values instanceof Float32Array;
      const texture = device.createTexture({
        size: [size, size],
        format: f32 ? 'r32float' : 'rgba16float',
        usage: GPUTextureUsage.COPY_DST | GPUTextureUsage.TEXTURE_BINDING,
      });
      device.queue.writeTexture({ texture }, values, { bytesPerRow: size * (f32 ? 4 : 8) }, [
        size,
        size,
      ]);
      return texture.createView();
    };
    const output = device.createTexture({
      size: [size, size],
      format: 'rgba16float',
      usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.COPY_SRC,
    });
    const params = new Float32Array(36);
    params[31] = 1;
    const view = new Float32Array(236);
    const vp = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 1, 0, 0, 1, 0];
    for (const offset of [44, 196, 212]) view.set(vp, offset);
    view[224] = 0.5;
    view[232] = -0.5;
    view[235] = 1;
    const uniform = (data: Float32Array<ArrayBuffer>) => {
      const buffer = device.createBuffer({
        size: data.byteLength,
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
      });
      device.queue.writeBuffer(buffer, 0, data);
      return { buffer };
    };
    const pipeline = await device.createComputePipelineAsync({
      layout: 'auto',
      compute: {
        module: device.createShaderModule({ code: VOLUME_TEMPORAL_KERNEL_WGSL }),
        entryPoint: 'volume_temporal',
      },
    });
    const config = uniform(params);
    const matrices = uniform(view);
    const resources = [
      upload(current),
      upload(history),
      output.createView(),
      config,
      matrices,
      upload(distances),
      upload(previous),
    ];
    const group = device.createBindGroup({
      layout: pipeline.getBindGroupLayout(0),
      entries: resources.map((resource, binding) => ({ binding, resource })),
    });
    const staging = device.createBuffer({
      size: 256 * size,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
    });
    const run = async () => {
      const encoder = device.createCommandEncoder();
      const pass = encoder.beginComputePass();
      pass.setPipeline(pipeline);
      pass.setBindGroup(0, group);
      pass.dispatchWorkgroups(1);
      pass.end();
      encoder.copyTextureToBuffer({ texture: output }, { buffer: staging, bytesPerRow: 256 }, [
        size,
        size,
      ]);
      device.queue.submit([encoder.finish()]);
      await staging.mapAsync(GPUMapMode.READ);
      const pixels = new Uint16Array(staging.getMappedRange());
      const column = Array.from({ length: 6 }, (_, y) => [
        pixels[y * 128 + 12],
        pixels[y * 128 + 15],
      ]);
      staging.unmap();
      return column;
    };
    // Independent f16 radiance and transmittance for each visibility case.
    const fresh = [0, 0x3c00];
    expect(await run()).toEqual([
      fresh,
      fresh,
      [0x3b00, 0x3000],
      [0x3700, 0x3880],
      [0x3940, 0x3580],
      fresh,
    ]);
    // Row 1 has no valid history. A tiny vertical reprojection error can give
    // its lower left neighbor the only nonzero weight. A real subpixel shift
    // into the same neighbor should still recover its radiance.
    view[225] = -(2 ** -21);
    device.queue.writeBuffer(matrices.buffer, 0, view);
    expect((await run())[1]).toEqual(fresh);
    view[225] = -1 / 1024;
    device.queue.writeBuffer(matrices.buffer, 0, view);
    expect((await run())[1]).toEqual([0x3b00, 0x3000]);
    params[31] = 0;
    device.queue.writeBuffer(config.buffer, 0, params);
    expect(await run()).toEqual(Array(6).fill(fresh));
  } finally {
    device.destroy();
  }
});
