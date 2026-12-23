import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { composeShader } from '../../../shader-compiler/src/naga/index';

it('WaterInfo material sampling decodes hardware linear samples and pushes empty Z <= 0 underground by 2.56m', async () => {
  const adapter = await navigator.gpu.requestAdapter();
  if (!adapter) throw new Error('WaterInfo height regression requires a Dawn adapter');
  const useFloat32Filterable = adapter.features.has('float32-filterable');
  const device = await adapter.requestDevice(
    useFloat32Filterable ? { requiredFeatures: ['float32-filterable'] } : undefined,
  );
  const errors: string[] = [];
  device.addEventListener('uncapturederror', (event) => errors.push(event.error.message));
  const positions = new Float32Array([
    -0.5, -0.5, -0.25, -0.5, 0, -0.5, 0.5, -0.5, 0, 0.5, -0.25, 0,
  ]);
  const input = device.createBuffer({
    size: positions.byteLength,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
  });
  const output = device.createBuffer({
    size: positions.length * 16,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC,
  });
  const readback = device.createBuffer({
    size: positions.length * 16,
    usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
  });
  const zone = device.createBuffer({
    size: 48,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  });
  // 2 rows x 64B WaterBodyData: row 0 = null, row 1 = USE_WATER_INFO (flag = 1) bound to zone 0
  const body = device.createBuffer({
    size: 128,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
  });
  const bodyBytes = new ArrayBuffer(128);
  const bodyInts = new Int32Array(bodyBytes);
  const bodyFloats = new Float32Array(bodyBytes);
  bodyInts.set([-1, 0, 0, 0], 0);
  bodyInts.set([0, 0, 0, 1], 16);
  bodyFloats.set([20.48, 100.0, 5.12, 10.24], 20);
  device.queue.writeBuffer(body, 0, bodyBytes);

  const info = device.createTexture({
    size: [2, 2],
    format: useFloat32Filterable ? 'rgba32float' : 'rgba16float',
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
  });
  try {
    const source = readFileSync(
      new URL('../../../water/src/shaders/water-waves.wgsl', import.meta.url),
      'utf8',
    );
    const code = await composeShader(
      `
#import forgeax_material::water_waves::{sampleWaterInfoAtWorldXZ, decodeWaterInfoGroundHeight, decodeWaterInfoZHeight, waterHeightMappingVS, waterWaveDepthAt}
@group(0) @binding(0) var<storage, read> positions: array<vec2<f32>>;
@group(0) @binding(1) var<storage, read_write> result: array<vec4<f32>>;
@compute @workgroup_size(1) fn main(@builtin(global_invocation_id) id: vec3<u32>) {
  if (id.x >= arrayLength(&positions)) { return; }
  let worldXZ = positions[id.x];
  let sample = sampleWaterInfoAtWorldXZ(worldXZ);
  let groundY = decodeWaterInfoGroundHeight(sample);
  let waterY = decodeWaterInfoZHeight(sample);
  let hasWater = select(0.0, 1.0, sample.z > 0.0);
  let mapped = waterHeightMappingVS(1u, vec3<f32>(worldXZ.x, 100.0, worldXZ.y), vec3<f32>(0.0));
  let waveDepth = waterWaveDepthAt(1u, worldXZ, vec3<f32>(0.0));
  result[id.x * 2u] = vec4<f32>(sample.z, waterY, hasWater, sample.x);
  result[id.x * 2u + 1u] = vec4<f32>(mapped.worldPositionM.y, waveDepth.x, mapped.waterDepthM, groundY);
}`,
      { 'forgeax_material::water_waves': source },
      {},
    );
    const module = device.createShaderModule({ code });
    expect(
      (await module.getCompilationInfo()).messages.filter((message) => message.type === 'error'),
    ).toEqual([]);
    const pipeline = await device.createComputePipelineAsync({
      layout: 'auto',
      compute: { module, entryPoint: 'main' },
    });
    // WaterZoneUniform: locationAndExtentXZ = [0, 0, 2, 2], heightExtentAndGroundMin = [-3, 3.3, -33, 1], zoneAxesXZ = [1, 0, 0, 1]
    device.queue.writeBuffer(zone, 0, new Float32Array([0, 0, 2, 2, -3, 3.3, -33, 1, 1, 0, 0, 1]));
    device.queue.writeBuffer(input, 0, positions);
    const texelsF32 = new Float32Array([0, 0, 0, 0, 1, 0, 0.5, 0, 0, 0, 0.4, 0, 1, 0, 0.6, 0]);
    if (useFloat32Filterable) {
      device.queue.writeTexture({ texture: info }, texelsF32, { bytesPerRow: 32 }, [2, 2]);
    } else {
      const f16 = new Uint16Array(texelsF32.length);
      const dv = new DataView(new ArrayBuffer(4));
      for (let i = 0; i < texelsF32.length; i++) {
        const v = texelsF32[i] ?? 0;
        if (v === 0) {
          f16[i] = 0;
        } else {
          dv.setFloat32(0, v, true);
          const bits = dv.getUint32(0, true);
          const sign = (bits >>> 16) & 0x8000;
          const exp = ((bits >>> 23) & 0xff) - 127 + 15;
          const mant = (bits >>> 13) & 0x03ff;
          f16[i] = sign | (exp << 10) | mant;
        }
      }
      device.queue.writeTexture({ texture: info }, f16, { bytesPerRow: 16 }, [2, 2]);
    }
    const sampler = device.createSampler({
      magFilter: 'linear',
      minFilter: 'linear',
      addressModeU: 'clamp-to-edge',
      addressModeV: 'clamp-to-edge',
    });
    const dataGroup = device.createBindGroup({
      layout: pipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: input } },
        { binding: 1, resource: { buffer: output } },
      ],
    });
    const infoGroup = device.createBindGroup({
      layout: pipeline.getBindGroupLayout(1),
      entries: [
        { binding: 1, resource: { buffer: body } },
        { binding: 3, resource: info.createView() },
        { binding: 4, resource: sampler },
        { binding: 5, resource: { buffer: zone } },
      ],
    });
    const encoder = device.createCommandEncoder();
    const pass = encoder.beginComputePass();
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, dataGroup);
    pass.setBindGroup(1, infoGroup);
    pass.dispatchWorkgroups(positions.length / 2);
    pass.end();
    encoder.copyBufferToBuffer(output, 0, readback, 0, positions.length * 16);
    device.queue.submit([encoder.finish()]);
    await readback.mapAsync(GPUMapMode.READ);
    const values = new Float32Array(readback.getMappedRange());
    const sample = (index: number) => Array.from(values.subarray(index * 8, index * 8 + 4));
    const mapping = (index: number) => Array.from(values.subarray(index * 8 + 4, index * 8 + 8));

    // Empty texel (0,0): sample.z == 0 -> groundY = -33, waterY = -33 - 2.56 = -35.56, waveDepth = 0
    expect(sample(0)[0]).toBe(0);
    expect(sample(0)[1]).toBeCloseTo(-35.56, 4);
    expect(sample(0)[2]).toBe(0);
    expect(mapping(0)[0]).toBeCloseTo(-35.56, 4);
    expect(mapping(0)[1]).toBe(0);
    expect(mapping(0)[2]).toBeCloseTo(-2.56, 4);
    expect(mapping(0)[3]).toBeCloseTo(-33, 4);

    // Hardware bilinear taps across valid texels (UE 5.8 WaterDataFunctions.ush:192-207)
    expect(sample(1)[0]).toBeCloseTo(0.125, 3);
    expect(sample(1)[1]).toBeCloseTo(-2.2125, 3);
    expect(sample(1)[2]).toBe(1);
    expect(sample(1)[3]).toBeCloseTo(0.25, 3);
    expect(sample(2)[0]).toBeCloseTo(0.25, 3);
    expect(sample(3)[0]).toBeCloseTo(0.5, 3);
    expect(sample(4)[0]).toBeCloseTo(0.5, 3);
    expect(sample(5)[0]).toBeCloseTo(0.2875, 3);
    expect(mapping(3)[0]).toBeCloseTo(0.15, 3);
    expect(mapping(4)[0]).toBeCloseTo(0.15, 3);

    for (let index = 0; index < positions.length / 2; index++) {
      const expectedWaterY = sample(index)[1] ?? Number.NaN;
      expect(mapping(index)[0]).toBeCloseTo(expectedWaterY, 4);
      expect(mapping(index)[1]).toBeCloseTo(Math.max(expectedWaterY + 33, 0), 4);
      expect(mapping(index)[2]).toBeCloseTo(expectedWaterY + 33, 4);
    }
    expect(errors).toEqual([]);
    readback.unmap();
  } finally {
    info.destroy();
    zone.destroy();
    body.destroy();
    readback.destroy();
    output.destroy();
    input.destroy();
    device.destroy();
  }
});

it('WaterInfo waterBodyVelocity masks dry (0,0) shoreline texels so calm water decodes zero velocity', async () => {
  const adapter = await navigator.gpu.requestAdapter();
  if (!adapter) throw new Error('WaterInfo velocity regression requires a Dawn adapter');
  const useFloat32Filterable = adapter.features.has('float32-filterable');
  const device = await adapter.requestDevice(
    useFloat32Filterable ? { requiredFeatures: ['float32-filterable'] } : undefined,
  );
  const errors: string[] = [];
  device.addEventListener('uncapturederror', (event) => errors.push(event.error.message));
  const positions = new Float32Array([-0.5, -0.5, -0.25, -0.5, 0.0, -0.5, 0.5, -0.5]);
  const input = device.createBuffer({
    size: positions.byteLength,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
  });
  const output = device.createBuffer({
    size: 4 * 16,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC,
  });
  const readback = device.createBuffer({
    size: 4 * 16,
    usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
  });
  const zone = device.createBuffer({
    size: 48,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  });
  const body = device.createBuffer({
    size: 128,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
  });
  const bodyBytes = new ArrayBuffer(128);
  new Int32Array(bodyBytes).set([-1, 0, 0, 0], 0);
  new Int32Array(bodyBytes).set([0, 0, 0, 1], 16);
  new Float32Array(bodyBytes).set([20.48, 100.0, 5.12, 10.24], 20);
  device.queue.writeBuffer(body, 0, bodyBytes);
  const info = device.createTexture({
    size: [2, 2],
    format: 'rgba32float',
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
  });
  try {
    const source = readFileSync(
      new URL('../../../water/src/shaders/water-waves.wgsl', import.meta.url),
      'utf8',
    );
    const code = await composeShader(
      `
#import forgeax_material::water_waves::{waterBodyVelocity}
@group(0) @binding(0) var<storage, read> positions: array<vec2<f32>>;
@group(0) @binding(1) var<storage, read_write> result: array<vec4<f32>>;
@compute @workgroup_size(1) fn main(@builtin(global_invocation_id) id: vec3<u32>) {
  if (id.x >= arrayLength(&positions)) { return; }
  let vel = waterBodyVelocity(1u, positions[id.x], vec2<f32>(0.0));
  result[id.x] = vec4<f32>(vel, 0.0, 1.0);
}`,
      { 'forgeax_material::water_waves': source },
      {},
    );
    const module = device.createShaderModule({ code });
    const pipeline = await device.createComputePipelineAsync({
      layout: 'auto',
      compute: { module, entryPoint: 'main' },
    });
    device.queue.writeBuffer(zone, 0, new Float32Array([0, 0, 2, 2, -3, 3.3, -33, 1, 1, 0, 0, 1]));
    device.queue.writeBuffer(input, 0, positions);
    // Left column = dry (0, 0, 0, 0); Right column = calm wet (0.5, 0.5, 0.5, 0)
    const texels = new Float32Array([0, 0, 0, 0, 0.5, 0.5, 0.5, 0, 0, 0, 0, 0, 0.5, 0.5, 0.5, 0]);
    device.queue.writeTexture({ texture: info }, texels, { bytesPerRow: 32 }, [2, 2]);
    const dataGroup = device.createBindGroup({
      layout: pipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: input } },
        { binding: 1, resource: { buffer: output } },
      ],
    });
    const infoGroup = device.createBindGroup({
      layout: pipeline.getBindGroupLayout(1),
      entries: [
        { binding: 1, resource: { buffer: body } },
        { binding: 3, resource: info.createView() },
        { binding: 5, resource: { buffer: zone } },
      ],
    });
    const encoder = device.createCommandEncoder();
    const pass = encoder.beginComputePass();
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, dataGroup);
    pass.setBindGroup(1, infoGroup);
    pass.dispatchWorkgroups(4);
    pass.end();
    encoder.copyBufferToBuffer(output, 0, readback, 0, 4 * 16);
    device.queue.submit([encoder.finish()]);
    await readback.mapAsync(GPUMapMode.READ);
    const values = new Float32Array(readback.getMappedRange());
    for (let i = 0; i < 4; i++) {
      expect(values[i * 4], `vx[${i}]`).toBeCloseTo(0, 4);
      expect(values[i * 4 + 1], `vz[${i}]`).toBeCloseTo(0, 4);
    }
    expect(errors).toEqual([]);
    readback.unmap();
  } finally {
    info.destroy();
    zone.destroy();
    body.destroy();
    readback.destroy();
    output.destroy();
    input.destroy();
    device.destroy();
  }
});
