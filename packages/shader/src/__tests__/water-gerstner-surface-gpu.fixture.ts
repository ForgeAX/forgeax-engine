import { readFileSync } from 'node:fs';
import { expect } from 'vitest';
import { projectShaderConditionals } from '../../../shader-compiler/src/conditionals';

const waterSource = readFileSync(
  new URL('../../../water/src/shaders/water-waves.wgsl', import.meta.url),
  'utf8',
);

export async function verifyWaterGerstnerSurface() {
  const adapter = await navigator.gpu.requestAdapter();
  if (adapter === null) throw new Error('Gerstner source conformance requires a real GPU');
  const device = await adapter.requestDevice();
  device.pushErrorScope('validation');
  const bodies = device.createBuffer({ size: 192, usage: 128 | 8 });
  const waves = device.createBuffer({ size: 32, usage: 128 | 8 });
  const zone = device.createBuffer({ size: 48, usage: 64 | 8 });
  const output = device.createBuffer({ size: 128, usage: 128 | 4 });
  const readback = device.createBuffer({ size: 128, usage: 1 | 8 });
  const infoTexture = device.createTexture({
    size: [1, 1],
    format: 'rgba16float',
    usage: GPUTextureUsage.TEXTURE_BINDING,
  });
  try {
    const wavelengthM = 10;
    const k = (2 * Math.PI) / wavelengthM;
    const waveSpeed = Math.sqrt(k * 9.8);
    const amplitude = 0.2;
    const q = 0.7;
    const steepness = q * amplitude * k;

    // 3 x 64B WaterBodyData rows: row 0 = null, row 1 = active Gerstner body, row 2 = zero-wave body
    const bodyBuffer = new ArrayBuffer(192);
    const bodyInts = new Int32Array(bodyBuffer);
    const bodyFloats = new Float32Array(bodyBuffer);
    bodyInts.set([-1, 0, 0, 0], 0);
    // Row 1 (bodyIndex = 1u): USE_FIXED_DEPTH (2) | USE_FIXED_Z (4) = 6, fixedZHeightM = 2, fixedWaterDepthM = 10
    bodyInts.set([-1, 0, 1, 6], 16);
    bodyFloats.set([0, 2, 10, 10.24], 20);
    bodyFloats.set([0.75 / waveSpeed, 0, amplitude, 0], 28);
    // Row 2 (bodyIndex = 2u): numWaves = 0
    bodyInts.set([-1, 0, 0, 6], 32);
    bodyFloats.set([0, 2, 10, 10.24], 36);

    device.queue.writeBuffer(bodies, 0, bodyBuffer);
    device.queue.writeBuffer(
      waves,
      0,
      new Float32Array([1, 0, wavelengthM, amplitude, steepness, 0, 0, 0]),
    );

    const module = device.createShaderModule({
      code: `${projectShaderConditionals(waterSource, {}, 'all').replace(/^#define_import_path.*$/m, '')}
@group(0) @binding(0) var<storage, read_write> result: array<vec4<f32>>;

fn evalDisplacedSurface(bodyIndex: u32, paramXZ: vec2<f32>) -> vec3<f32> {
  let mapped = waterHeightMappingVS(bodyIndex, vec3<f32>(paramXZ.x, 0.0, paramXZ.y), vec3<f32>(0.0));
  let t = readWaterBodyData(bodyIndex).timeAndMask.x;
  let wave = evaluateWaterWavesForward(bodyIndex, paramXZ, mapped.waterDepthM, t);
  return mapped.worldPositionM + wave.displacement;
}

@compute @workgroup_size(1) fn main() {
  let parameter = vec2<f32>(0.7, -0.2);
  let eps = 0.002;
  let centerPos = evalDisplacedSurface(1u, parameter);
  let posPlusX = evalDisplacedSurface(1u, parameter + vec2<f32>(eps, 0.0));
  let posMinusX = evalDisplacedSurface(1u, parameter - vec2<f32>(eps, 0.0));
  let posPlusZ = evalDisplacedSurface(1u, parameter + vec2<f32>(0.0, eps));
  let posMinusZ = evalDisplacedSurface(1u, parameter - vec2<f32>(0.0, eps));
  let tangentU = normalize(posPlusX - posMinusX);
  let tangentV = normalize(posPlusZ - posMinusZ);
  let geomNormal = normalize(cross(tangentV, tangentU));

  let direct = evaluateWaterWavesForward(1u, parameter, 10.0, waterBodyData[1u].timeAndMask.x);
  let zeroWave = evaluateWaterWavesForward(2u, parameter, 10.0, waterBodyData[2u].timeAndMask.x);
  let missingFixed = waterHeightMappingFixed(9u, vec3<f32>(parameter.x, 5.0, parameter.y));

  result[0] = vec4<f32>(centerPos, 1.0);
  result[1] = vec4<f32>(geomNormal, 1.0);
  result[2] = vec4<f32>(vec3<f32>(parameter.x, 2.0, parameter.y) + direct.displacement, 1.0);
  result[3] = vec4<f32>(direct.normal, direct.attenuation);
  result[4] = vec4<f32>(zeroWave.displacement, zeroWave.attenuation);
  result[5] = vec4<f32>(tangentU, 1.0);
  result[6] = vec4<f32>(tangentV, 1.0);
  result[7] = vec4<f32>(missingFixed.worldPositionM, 0.0);
}`,
    });
    expect(
      (await module.getCompilationInfo()).messages
        .filter((m) => m.type === 'error')
        .map((m) => m.message),
    ).toEqual([]);
    const pipeline = await device.createComputePipelineAsync({
      layout: 'auto',
      compute: { module, entryPoint: 'main' },
    });
    const results = device.createBindGroup({
      layout: pipeline.getBindGroupLayout(0),
      entries: [{ binding: 0, resource: { buffer: output } }],
    });
    const source = device.createBindGroup({
      layout: pipeline.getBindGroupLayout(1),
      entries: [
        { binding: 1, resource: { buffer: bodies } },
        { binding: 2, resource: { buffer: waves } },
        { binding: 3, resource: infoTexture.createView() },
        { binding: 4, resource: device.createSampler() },
        { binding: 5, resource: { buffer: zone } },
      ],
    });
    const run = async () => {
      const encoder = device.createCommandEncoder();
      const pass = encoder.beginComputePass();
      pass.setPipeline(pipeline);
      pass.setBindGroup(0, results);
      pass.setBindGroup(1, source);
      pass.dispatchWorkgroups(1);
      pass.end();
      encoder.copyBufferToBuffer(output, 0, readback, 0, 128);
      device.queue.submit([encoder.finish()]);
      await readback.mapAsync(1);
      const values = new Float32Array(readback.getMappedRange()).slice();
      readback.unmap();
      return values;
    };
    const values = await run();
    expect(Array.from(values.subarray(0, 4))).toEqual(Array.from(values.subarray(8, 12)));
    const phase = k * 0.7 - 0.75;
    expect(values[0]).toBeCloseTo(0.7 - q * amplitude * Math.sin(phase), 5);
    expect(values[1]).toBeCloseTo(2 + amplitude * Math.cos(phase), 4);
    expect(values[2]).toBeCloseTo(-0.2, 6);

    const tangentX = 1 - q * amplitude * k * Math.cos(phase);
    const tangentY = -amplitude * k * Math.sin(phase);
    const length = Math.hypot(tangentX, tangentY);
    expect(values[4]).toBeCloseTo(-tangentY / length, 3);
    expect(values[5]).toBeCloseTo(tangentX / length, 3);
    expect(values[6]).toBeCloseTo(0, 4);
    expect(values[15]).toBeCloseTo(1, 5);
    expect(values[19]).toBe(0);
    // Out-of-range bodyIndex = 9u in waterHeightMappingFixed preserves input worldPositionM.y = 5.0
    expect(values[29]).toBeCloseTo(5.0, 5);
    expect(values[31]).toBe(0);

    bodyFloats[28] = 1.25 / waveSpeed;
    device.queue.writeBuffer(bodies, 0, bodyBuffer);
    const advanced = await run();
    expect(advanced[1]).toBeCloseTo(2 + amplitude * Math.cos(k * 0.7 - 1.25), 4);
    expect(advanced[1]).not.toBe(values[1]);
    expect(await device.popErrorScope()).toBeNull();
  } finally {
    infoTexture.destroy();
    for (const buffer of [bodies, waves, zone, output, readback]) buffer.destroy();
    device.destroy();
  }
}
