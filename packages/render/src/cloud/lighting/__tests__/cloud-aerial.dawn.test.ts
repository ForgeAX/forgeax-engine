/// <reference types="@webgpu/types" />
import { halfFloat } from '@forgeax/engine-math';
import type { KernelPipelineTargets } from '@forgeax/engine-render-kernel';
import { expect, it } from 'vitest';
import { cloudAerialWgsl } from '../../kernel-wgsl';
import { CLOUD_AERIAL_FLOATS, CLOUD_FOG_FLOATS } from '../lighting';

// SkyAtmosphere.usf: a constant Rayleigh slab of optical thickness one.
// Red and green isolate the two suns. Blue carries only the original
// pre-exposed cloud luminance. Both lanes share depth and differ in coverage.
it('integrates air once for two cloud colors with independent direct shadows and sky occlusion', async () => {
  const adapter = await navigator.gpu.requestAdapter();
  if (!adapter) throw new Error('Dawn adapter unavailable');
  const hardware = process.env.FORGEAX_CLOUD_REQUIRE_HARDWARE === '1';
  if (hardware) expect(adapter.info.isFallbackAdapter).toBe(false);
  const device = await adapter.requestDevice();
  const allocated: (GPUTexture | GPUBuffer)[] = [];
  function texture(size: number[], format: GPUTextureFormat, usage: GPUTextureUsageFlags) {
    const result = device.createTexture({ size, format, usage });
    allocated.push(result);
    return result;
  }
  function buffer(size: number, usage: GPUBufferUsageFlags) {
    const result = device.createBuffer({ size, usage });
    allocated.push(result);
    return result;
  }
  function uniform(binding: number, data: Float32Array): GPUBindGroupEntry {
    const target = buffer(data.byteLength, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
    device.queue.writeBuffer(target, 0, data.slice());
    return { binding, resource: { buffer: target } };
  }
  function sampled(values: number[]) {
    const size = [values.length / 4, 1];
    const input = texture(
      size,
      'rgba16float',
      GPUTextureUsage.COPY_DST | GPUTextureUsage.TEXTURE_BINDING,
    );
    device.queue.writeTexture(
      { texture: input },
      Uint16Array.from(values, (v) => halfFloat.f32ToF16(v)),
      {},
      size,
    );
    return input.createView();
  }
  try {
    const targets = {
      extras: {
        'cloud-shadow-0': {},
        'cloud-shadow-1': {},
        'cloud-sky-ao': {},
        'cloud-opaque-shadow': {},
      },
      extraMeta: { cloudAtmosphereOpaque: true },
    } as unknown as KernelPipelineTargets;
    const module = device.createShaderModule({ code: cloudAerialWgsl(targets, true) });
    const pipeline = await device.createRenderPipelineAsync({
      layout: 'auto',
      vertex: { module, entryPoint: 'vs_main' },
      fragment: {
        module,
        entryPoint: 'fs_main',
        targets: [{ format: 'rgba32float' }, { format: 'rgba32float' }],
      },
    });
    const frame = new Float32Array(124);
    frame[13] = frame[15] = 1; // every ray points toward zenith
    frame.set([2, 1, 0.5, 1], 80);
    frame.set([2, 0.5, 0, 0.1], 120);
    const light = new Float32Array(CLOUD_AERIAL_FLOATS);
    light.set([0, 1, 0, 0, 1, 0, 0, 0], 0);
    light.set([0, 1, 0, 0, 0, 1, 0, 0], 16);
    for (const base of [32, 48, 188]) {
      light.set([0, 30000, 0, 60000, 1, 0, 0, 60000, 0, 0, -1, 1, 0, 1, 0, 0], base);
    }
    light.set(
      [0, 0, 0, 6360, 0.1, 0.1, 0.1, 1e8, 0, 0, 1, 0, 0, 0, 0, 25, 0, 0, 0, 15, 60, 1, 0, 1],
      64,
    );
    light.set([2, 2, 150, 0], 100);
    light[94] = 1;
    light[118] = 0.25;
    light[119] = 1;
    light.set([1, 1, 1, 0], 204);
    const unshadowed = sampled([0, 0, 0, 0]);
    const column = sampled([0, 1, 1, 0]);
    const csm = texture(
      [1, 1, 1],
      'depth32float',
      GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
    );
    const output = [0, 1].map(() =>
      texture([2, 1], 'rgba32float', GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC),
    );
    const staging = buffer(512, GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ);
    const shared: GPUBindGroupEntry[] = [
      uniform(0, frame),
      { binding: 1, resource: sampled([0, 0, 1, 0.25, 1, 1, 1, 1]) },
      { binding: 2, resource: sampled([10, 100, 0, 0, 10, 100, 0, 0]) },
      { binding: 3, resource: sampled([0, 0, 1, 0.75, 1, 1, 1, 1]) },
      { binding: 4, resource: unshadowed },
      { binding: 11, resource: sampled([1, 1, 1, 1]) },
      { binding: 12, resource: unshadowed },
      { binding: 13, resource: device.createSampler({ minFilter: 'linear', magFilter: 'linear' }) },
      uniform(16, new Float32Array(CLOUD_FOG_FLOATS)),
      { binding: 21, resource: csm.createView({ dimension: '2d-array' }) },
      { binding: 22, resource: sampled([0.125, 0.125, 0.125, 0]) },
    ];
    const results: number[][] = [];
    for (const source of ['clear', 'sun', 'moon', 'sky', 'opaque-sun', 'opaque-moon']) {
      light[103] = source === 'opaque-sun' ? 1 : source === 'opaque-moon' ? 2 : 0;
      const group = device.createBindGroup({
        layout: pipeline.getBindGroupLayout(0),
        entries: [
          ...shared,
          uniform(10, light),
          { binding: 14, resource: source === 'sun' ? column : unshadowed },
          { binding: 15, resource: source === 'moon' ? column : unshadowed },
          { binding: 17, resource: source === 'sky' ? column : unshadowed },
        ],
      });
      const encoder = device.createCommandEncoder();
      encoder
        .beginRenderPass({
          colorAttachments: [],
          depthStencilAttachment: {
            view: csm.createView(),
            depthClearValue: 0.5,
            depthLoadOp: 'clear',
            depthStoreOp: 'store',
          },
        })
        .end();
      const pass = encoder.beginRenderPass({
        colorAttachments: output.map((tex) => ({
          view: tex.createView(),
          loadOp: 'clear' as const,
          storeOp: 'store' as const,
          clearValue: [0, 0, 0, 0] as GPUColor,
        })),
      });
      pass.setPipeline(pipeline);
      pass.setBindGroup(0, group);
      pass.draw(3);
      pass.end();
      for (const [i, tex] of output.entries()) {
        encoder.copyTextureToBuffer(
          { texture: tex },
          { buffer: staging, offset: i * 256, bytesPerRow: 256 },
          [2, 1],
        );
      }
      device.queue.submit([encoder.finish()]);
      await staging.mapAsync(GPUMapMode.READ);
      const values = new Float32Array(staging.getMappedRange()).slice();
      staging.unmap();
      const tr = Math.exp(-1);
      for (const [i, alpha] of [0.25, 0.75].entries()) {
        const offset = i * 64;
        const energy = 2 * (1 - alpha) * (1 - tr);
        const direct = 3 / (8 * Math.PI);
        const solar = source === 'sun' ? tr : source === 'opaque-sun' ? 0 : 1;
        const lunar = source === 'moon' ? tr : source === 'opaque-moon' ? 0 : 1;
        const multi = source === 'sky' ? tr : 1;
        expect(values[offset], source).toBeCloseTo(energy * (solar * direct + multi * 0.125), 5);
        expect(values[offset + 1], source).toBeCloseTo(energy * (lunar * direct + 0.125), 5);
        expect(values[offset + 2]).toBeCloseTo(tr, 5);
        expect(values[offset + 3]).toBe(alpha);
        expect(Array.from(values.slice(offset + 4, offset + 8))).toEqual([0, 0, 0, 1]);
      }
      results.push([...values.slice(0, 4), ...values.slice(64, 68)]);
    }
    if (hardware)
      process.stdout.write(
        `cloud-aerial-device ${JSON.stringify({ device: adapter.info.device, results })}\n`,
      );
  } finally {
    for (const resource of allocated) resource.destroy();
    device.destroy();
  }
}, 30000);
