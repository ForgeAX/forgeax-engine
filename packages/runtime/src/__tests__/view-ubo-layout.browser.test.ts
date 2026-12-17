import { describe, expect, it } from 'vitest';
import {
  KERNEL_STANDARD_VIEW_UNIFORM,
  KernelViewUniform,
} from '../../../render-kernel/src/pipeline/shared-shaders';

const VIEW_UBO_BYTES = 4096;

const KERNEL_VIEW_OFFSETS = {
  viewProj: 0,
  cascadeVp: 64,
  cascadeSplits: 320,
  cascadeAtlasRect: 336,
  cameraPosExposure: 400,
  skyColorIntensity: 416,
  groundColorBias: 432,
  lightMeta: 448,
  shadowAtlasMeta: 464,
  fogParams0: 480,
  fogParams1: 496,
  fogParams2: 512,
} as const;

describe('render-kernel ViewUniform std140 ABI lock (browser WebGPU)', () => {
  it('packs canonical KernelViewUniform fields at exact std140 byte offsets', () => {
    const view = new KernelViewUniform(VIEW_UBO_BYTES);
    expect(view.bytes.byteLength).toBe(VIEW_UBO_BYTES);
    expect(view.f32.length).toBe(VIEW_UBO_BYTES / 4);

    const viewProj = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, -5, 1]);
    view.begin({ viewProj, position: [1.5, 2.5, 5.0], exposure: 1.25 });
    view.skylight([0.2, 0.4, 0.8], 1.5, [0.1, 0.08, 0.06], 0.35);
    view.lights(3, true, 1, 4);
    view.atlas(true, 1 / 2048, 2, 2);
    view.fog({
      mode: 'linear',
      color: [0.6, 0.7, 0.8],
      density: 0.05,
      heightFalloff: 0.2,
      near: 12,
      far: 120,
      maxOpacity: 0.9,
    });

    const f32 = view.f32;
    const u32 = new Uint32Array(view.bytes.buffer);
    expect(f32[KERNEL_VIEW_OFFSETS.viewProj / 4 + 14]).toBeCloseTo(-5, 6);
    expect(f32[KERNEL_VIEW_OFFSETS.cameraPosExposure / 4 + 0]).toBeCloseTo(1.5, 6);
    expect(f32[KERNEL_VIEW_OFFSETS.cameraPosExposure / 4 + 1]).toBeCloseTo(2.5, 6);
    expect(f32[KERNEL_VIEW_OFFSETS.cameraPosExposure / 4 + 2]).toBeCloseTo(5.0, 6);
    expect(f32[KERNEL_VIEW_OFFSETS.cameraPosExposure / 4 + 3]).toBeCloseTo(1.25, 6);
    expect(f32[KERNEL_VIEW_OFFSETS.skyColorIntensity / 4 + 0]).toBeCloseTo(0.2, 6);
    expect(f32[KERNEL_VIEW_OFFSETS.skyColorIntensity / 4 + 3]).toBeCloseTo(1.5, 6);
    expect(f32[KERNEL_VIEW_OFFSETS.groundColorBias / 4 + 3]).toBeCloseTo(0.35, 6);
    expect(u32[KERNEL_VIEW_OFFSETS.lightMeta / 4 + 0]).toBe(3);
    expect(u32[KERNEL_VIEW_OFFSETS.lightMeta / 4 + 1]).toBe(1);
    expect(u32[KERNEL_VIEW_OFFSETS.lightMeta / 4 + 2]).toBe(1);
    expect(u32[KERNEL_VIEW_OFFSETS.lightMeta / 4 + 3]).toBe(4);
    expect(f32[KERNEL_VIEW_OFFSETS.shadowAtlasMeta / 4 + 0]).toBeCloseTo(1 / 2048, 6);
    expect(f32[KERNEL_VIEW_OFFSETS.fogParams0 / 4 + 3]).toBe(3); // linear mode code
  });

  it('matches WGSL ViewUniform on Chromium WebGPU and enforces minBindingSize validation', async () => {
    if (typeof navigator === 'undefined' || navigator.gpu === undefined) {
      throw new Error('Browser WebGPU is required for view-ubo-layout ABI verification');
    }
    const adapter = await navigator.gpu.requestAdapter();
    if (adapter === null) throw new Error('Missing WebGPU adapter');
    const device = await adapter.requestDevice();
    try {
      const view = new KernelViewUniform(VIEW_UBO_BYTES);
      const viewProj = new Float32Array([2, 0, 0, 0, 0, 3, 0, 0, 0, 0, 4, 0, 0, 0, -7, 1]);
      view.begin({ viewProj, position: [1.5, -2.25, 5.5], exposure: 1.75 });
      view.skylight([0.25, 0.5, 0.75], 2.0, [0.1, 0.2, 0.3], 0.4);
      view.lights(7, true, 2, 4);
      view.fog({
        mode: 'exp2',
        color: [0.3, 0.6, 0.9],
        density: 0.125,
        heightFalloff: 0.5,
        near: 5,
        far: 80,
        maxOpacity: 0.75,
      });

      const ubo = device.createBuffer({
        size: VIEW_UBO_BYTES,
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
      });
      device.queue.writeBuffer(ubo, 0, view.bytes);

      const undersized = device.createBuffer({
        size: 256,
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
      });
      const outBuf = device.createBuffer({
        size: 64,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC,
      });
      const readBuf = device.createBuffer({
        size: 64,
        usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST,
      });

      const bgl = device.createBindGroupLayout({
        entries: [
          {
            binding: 0,
            visibility: GPUShaderStage.COMPUTE,
            buffer: { type: 'uniform', minBindingSize: VIEW_UBO_BYTES },
          },
          {
            binding: 1,
            visibility: GPUShaderStage.COMPUTE,
            buffer: { type: 'storage' },
          },
        ],
      });

      // Undersized uniform buffer must fail-fast with a WebGPU validation error.
      device.pushErrorScope('validation');
      device.createBindGroup({
        layout: bgl,
        entries: [
          { binding: 0, resource: { buffer: undersized } },
          { binding: 1, resource: { buffer: outBuf } },
        ],
      });
      const validationError = await device.popErrorScope();
      expect(validationError).not.toBeNull();

      // Exact VIEW_UBO_BYTES buffer must bind cleanly and round-trip every WGSL field.
      device.pushErrorScope('validation');
      const module = device.createShaderModule({
        code: `${KERNEL_STANDARD_VIEW_UNIFORM}
@group(0) @binding(0) var<uniform> view: ViewUniform;
@group(0) @binding(1) var<storage, read_write> out: array<vec4<f32>, 4>;
@compute @workgroup_size(1)
fn main() {
  out[0] = view.camera_pos_exposure;
  out[1] = view.sky_color_intensity;
  out[2] = vec4<f32>(f32(view.light_meta.x), f32(view.light_meta.y), f32(view.light_meta.z), f32(view.light_meta.w));
  out[3] = vec4<f32>(view.view_proj[3].z, view.fog_params0.w, view.fog_params1.x, view.ground_color_bias.w);
}`,
      });
      const pipeline = device.createComputePipeline({
        layout: device.createPipelineLayout({ bindGroupLayouts: [bgl] }),
        compute: { module, entryPoint: 'main' },
      });
      const bg = device.createBindGroup({
        layout: bgl,
        entries: [
          { binding: 0, resource: { buffer: ubo } },
          { binding: 1, resource: { buffer: outBuf } },
        ],
      });
      const encoder = device.createCommandEncoder();
      const pass = encoder.beginComputePass();
      pass.setPipeline(pipeline);
      pass.setBindGroup(0, bg);
      pass.dispatchWorkgroups(1);
      pass.end();
      encoder.copyBufferToBuffer(outBuf, 0, readBuf, 0, 64);
      device.queue.submit([encoder.finish()]);
      const validError = await device.popErrorScope();
      expect(validError).toBeNull();

      await readBuf.mapAsync(GPUMapMode.READ);
      const readback = new Float32Array(readBuf.getMappedRange().slice(0));
      readBuf.unmap();

      expect(Array.from(readback.subarray(0, 4))).toEqual([1.5, -2.25, 5.5, 1.75]);
      expect(Array.from(readback.subarray(4, 8))).toEqual([0.25, 0.5, 0.75, 2.0]);
      expect(Array.from(readback.subarray(8, 12))).toEqual([7, 1, 2, 4]);
      expect(readback[12]).toBeCloseTo(-7, 5);
      expect(readback[13]).toBe(2); // exp2 fog mode code
      expect(readback[14]).toBeCloseTo(0.125, 5);
      expect(readback[15]).toBeCloseTo(0.4, 5);

      ubo.destroy();
      undersized.destroy();
      outBuf.destroy();
      readBuf.destroy();
    } finally {
      device.destroy();
    }
  });
});
