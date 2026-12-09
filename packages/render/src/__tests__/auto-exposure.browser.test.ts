import { AUTO_EXPOSURE_FRAGMENT_WGSL } from '@forgeax/engine-shader';
import { describe, expect, it } from 'vitest';
import {
  AUTO_EXPOSURE_GPU_EXPECTED_CANDIDATE,
  AUTO_EXPOSURE_GPU_ORACLE_HISTOGRAM,
  AUTO_EXPOSURE_GPU_RESOLUTION,
  runAutoExposureGpuEvidence,
} from './auto-exposure-gpu-evidence';

describe('auto exposure real Browser WebGPU fixture', () => {
  it('records backend, resolution, raw readback, and the fused meter graph', async () => {
    const evidence = await runAutoExposureGpuEvidence('browser-vitest');
    expect(evidence.fixtureId).toBe('auto-exposure-uniform-outlier-v1');
    expect(evidence.runner).toBe('browser-vitest');
    expect(evidence.resolution).toEqual(AUTO_EXPOSURE_GPU_RESOLUTION);
    expect(evidence.backend).toBe('webgpu');
    expect(evidence.status).toBe('available');
    expect(evidence.graph.physicalPass).toBe('auto-exposure-meter');
    expect(evidence.graph.physicalPassCount).toBe(1);
    expect(evidence.graph.passes).toEqual([
      'auto-exposure-clear',
      'auto-exposure-histogram',
      'auto-exposure-adapt',
    ]);
    expect(evidence.stateReadback).toHaveLength(32);
    expect(evidence.candidateValues).toHaveLength(4);
    expect(Number.isFinite(evidence.candidateValues[0])).toBe(true);
    expect(evidence.candidateValues[0]).toBeGreaterThan(0);
    expect(evidence.candidateValues[0]).toBeCloseTo(AUTO_EXPOSURE_GPU_EXPECTED_CANDIDATE, 6);
    expect(evidence.candidateValues.slice(1)).toEqual([1, 1, 1]);
    expect(evidence.readback).toHaveLength(16);
    expect(evidence.histogramReadback).toEqual(AUTO_EXPOSURE_GPU_ORACLE_HISTOGRAM);
  });
});

it('expands legacy tile pairs and preserves all physical histogram bins at odd extents', async () => {
  const adapter = await navigator.gpu.requestAdapter();
  if (!adapter) throw new Error('WebGPU adapter unavailable');
  const device = await adapter.requestDevice();
  try {
    const module = device.createShaderModule({ code: AUTO_EXPOSURE_FRAGMENT_WGSL });
    const pipeline = (entryPoint: string) =>
      device.createRenderPipeline({
        layout: 'auto',
        vertex: { module, entryPoint: 'auto_exposure_fullscreen' },
        fragment: { module, entryPoint, targets: [{ format: 'rgba32uint' }] },
      });
    const histogram = pipeline('auto_exposure_tile_histogram');
    const reduce = pipeline('auto_exposure_reduce_tiles');
    const width = 33,
      height = 17;
    const texture = (w: number, h: number) =>
      device.createTexture({
        size: [w, h],
        format: 'rgba32uint',
        usage:
          GPUTextureUsage.TEXTURE_BINDING |
          GPUTextureUsage.RENDER_ATTACHMENT |
          GPUTextureUsage.COPY_SRC |
          GPUTextureUsage.COPY_DST,
      });
    const classified = texture(width, height);
    const tiles = texture(64, Math.ceil(width / 16) * Math.ceil(height / 16));
    const result = texture(64, 1);
    const uniforms = device.createBuffer({
      size: 48,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    const readback = device.createBuffer({
      size: 1024,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
    });
    const scale = Math.min(524288, Math.floor(0xffffffff / 4 / width / height));
    for (const physical of [false, true]) {
      const records = new Uint32Array(width * height * 4);
      const expected = new Uint32Array(256);
      for (let pixel = 0; pixel < width * height; pixel++) {
        if (physical) {
          for (let lane = 0; lane < 4; lane++) {
            const bin = (pixel + lane) % 64;
            const high = bin === 63 ? 0 : (pixel * 13 + lane) % scale;
            records[pixel * 4 + lane] = 0x80000000 | (high << 8) | bin;
            if (bin !== 0) expected[bin] = (expected[bin] ?? 0) + scale - high;
            if (high > 0) expected[bin + 1] = (expected[bin + 1] ?? 0) + high;
          }
        } else {
          const bin = pixel % 256;
          const weight = (pixel % 3) + 1;
          records[pixel * 4] = (weight << 8) | bin;
          expected[bin] = (expected[bin] ?? 0) + weight;
        }
      }
      device.queue.writeTexture({ texture: classified }, records, { bytesPerRow: width * 16 }, [
        width,
        height,
      ]);
      const params = new Float32Array(12);
      params[8] = Number(physical);
      device.queue.writeBuffer(uniforms, 0, params);
      const encoder = device.createCommandEncoder();
      for (const [program, source, binding, target] of [
        [histogram, classified, 1, tiles],
        [reduce, tiles, 2, result],
      ] as const) {
        const pass = encoder.beginRenderPass({
          colorAttachments: [
            {
              view: target.createView(),
              clearValue: [0, 0, 0, 0],
              loadOp: 'clear',
              storeOp: 'store',
            },
          ],
        });
        pass.setPipeline(program);
        pass.setBindGroup(
          0,
          device.createBindGroup({
            layout: program.getBindGroupLayout(0),
            entries: [
              { binding, resource: source.createView() },
              { binding: 4, resource: { buffer: uniforms } },
            ],
          }),
        );
        pass.draw(3);
        pass.end();
      }
      encoder.copyTextureToBuffer(
        { texture: result },
        { buffer: readback, bytesPerRow: 1024 },
        [64, 1],
      );
      device.queue.submit([encoder.finish()]);
      await readback.mapAsync(GPUMapMode.READ);
      const actual = new Uint32Array(readback.getMappedRange().slice(0));
      readback.unmap();
      expect(actual).toEqual(expected);
    }
  } finally {
    device.destroy();
  }
});
