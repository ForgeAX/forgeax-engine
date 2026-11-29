import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { compileShader } from '../../../../shader-compiler/src/index';
import { packIrradianceFieldFrame } from '../../raytracing/irradiance-field';
import { VIEW_UNIFORM_BYTES } from '../../record/view-ubo';
import { rayShaderTestImports } from './ray-shader-imports.fixture';

it('filters noisy reflections along the surface without borrowing a different depth', async () => {
  const entryPoint = 'filterFieldReflections';
  const source = readFileSync(
    new URL('../../../../shader/src/ray-irradiance-field.wgsl', import.meta.url),
    'utf8',
  );
  const shader = (
    await compileShader(source, {
      id: entryPoint,
      computeEntry: entryPoint,
      defines: { IRRADIANCE_FIELD_VISIBILITY: true },
      imports: await rayShaderTestImports(),
    })
  ).unwrap();
  const adapter = await navigator.gpu.requestAdapter();
  if (!adapter) throw new Error('Reflection filter needs a real GPU adapter');
  const device = await adapter.requestDevice();
  const errors: string[] = [];
  device.addEventListener('uncapturederror', (error) => errors.push(error.error.message));

  const [width, height] = [8, 8];
  const pixelCount = width * height;
  const frameData = packIrradianceFieldFrame({
    worldSource: { traversal: 'unused' },
    probeBudget: 0,
    raysPerProbe: 0,
    frameIndex: 0,
    tileOffset: 0,
    tileBudget: 0,
    tileCount: 0,
    lightCount: 0,
    cardResolution: 1,
    atlasWidth: 1,
    radiosity: false,
    environment: [0, 0, 0],
    hysteresis: 0,
    maxDistance: 10,
    surfaceBias: 0,
    depthClamp: 8,
    cardMargin: 0,
    gather: [width, height, width, height],
    query: new Uint8Array(8),
    reflections: [0.5, 0.1],
  });
  // Left half (x < 4): radiance 1 at z = -3; right half (x >= 4): radiance 101
  // at z = -8 (isolated depth). Bottom-right corner (7, 7) is invalid.
  const history = new Float32Array(pixelCount * 12);
  const moments = new Float32Array(pixelCount);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = y * width + x;
      const base = i * 12;
      const right = x >= 4;
      const invalid = x === 7 && y === 7;
      const rad = right ? 101 : 1;
      history.set(
        [rad, rad, rad, 1, 0, 0, 1, 0.3, x * 0.25, y * 0.25, right ? -8 : -3, invalid ? 0 : 1],
        base,
      );
      moments[i] = rad * rad * 4;
    }
  }
  const lists = new Uint32Array([1, 0, pixelCount, 1, 0]);
  const uploaded = (data: Uint8Array, usage: number) => {
    const buffer = device.createBuffer({
      size: data.byteLength,
      usage: usage | GPUBufferUsage.COPY_DST,
    });
    device.queue.writeBuffer(buffer, 0, data);
    return buffer;
  };
  const frame = uploaded(frameData, GPUBufferUsage.UNIFORM);
  const view = uploaded(new Uint8Array(VIEW_UNIFORM_BYTES), GPUBufferUsage.UNIFORM);
  const input = uploaded(new Uint8Array(history.buffer), GPUBufferUsage.STORAGE);
  const listsBuf = uploaded(new Uint8Array(lists.buffer), GPUBufferUsage.STORAGE);
  const momentsBuf = uploaded(new Uint8Array(moments.buffer), GPUBufferUsage.STORAGE);
  const byteLength = pixelCount * 16;
  const output = device.createBuffer({
    size: byteLength,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC,
  });
  const readback = device.createBuffer({
    size: byteLength,
    usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
  });
  try {
    const pipeline = await device.createComputePipelineAsync({
      layout: 'auto',
      compute: { module: device.createShaderModule({ code: shader.wgsl }), entryPoint },
    });
    const group = device.createBindGroup({
      layout: pipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: frame } },
        { binding: 8, resource: { buffer: view } },
        { binding: 18, resource: { buffer: input } },
        { binding: 19, resource: { buffer: output } },
        { binding: 26, resource: { buffer: listsBuf } },
        { binding: 30, resource: { buffer: momentsBuf } },
      ],
    });
    const filter = async () => {
      const encoder = device.createCommandEncoder();
      const pass = encoder.beginComputePass();
      pass.setPipeline(pipeline);
      pass.setBindGroup(0, group);
      pass.dispatchWorkgroups(1);
      pass.end();
      encoder.copyBufferToBuffer(output, 0, readback, 0, byteLength);
      device.queue.submit([encoder.finish()]);
      await readback.mapAsync(GPUMapMode.READ);
      const pixels = new Float32Array(readback.getMappedRange().slice(0));
      readback.unmap();
      return [...pixels];
    };
    const isolated = await filter();
    // Left half must remain isolated from the z = -8 bright half.
    const leftMeanIsolated =
      Array.from({ length: height }, (_, y) =>
        Array.from({ length: 4 }, (_, x) => isolated[(y * width + x) * 4] ?? 0),
      )
        .flat()
        .reduce((a, b) => a + b, 0) /
      (height * 4);
    expect(leftMeanIsolated).toBeCloseTo(1, 4);
    expect(isolated.slice((pixelCount - 1) * 4)).toEqual([0, 0, 0, 0]);
    // Move the bright right half onto the same z = -3 plane: the bilateral
    // filter must now blend across the seam, falsifying an unwired filter.
    for (let y = 0; y < height; y++) {
      for (let x = 4; x < width; x++) {
        history[(y * width + x) * 12 + 10] = -3;
      }
    }
    device.queue.writeBuffer(input, 0, new Uint8Array(history.buffer));
    const sameSurface = await filter();
    const leftMeanSamePlane =
      Array.from({ length: height }, (_, y) =>
        Array.from({ length: 4 }, (_, x) => sameSurface[(y * width + x) * 4] ?? 0),
      )
        .flat()
        .reduce((a, b) => a + b, 0) /
      (height * 4);
    expect(leftMeanSamePlane).toBeGreaterThan(2.5);
    expect(errors).toEqual([]);
  } finally {
    for (const buffer of [frame, view, input, listsBuf, momentsBuf, output, readback])
      buffer.destroy();
    device.destroy();
  }
});
