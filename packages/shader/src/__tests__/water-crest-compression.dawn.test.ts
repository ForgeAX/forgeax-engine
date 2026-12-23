import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { composeShader } from '../../../shader-compiler/src/naga/index';

const source = readFileSync(
  new URL('../../../water/src/shaders/water-waves.wgsl', import.meta.url),
  'utf8',
);

it('evaluates UE 5.8 DrawWaveCrests convergence from Gerstner WPO height and overhanging normal at peaks, troughs, and attenuated depths', async () => {
  expect(source).not.toContain('cyclesPerPixel');
  expect(source).not.toContain('slopeVariance');
  expect(source).not.toContain('evaluateWaterWaveSlopeVariance');
  expect(source).not.toContain('waterRoughnessWithSlopeVariance');

  const adapter = await navigator.gpu.requestAdapter();
  if (adapter === null) throw new Error('Crest convergence requires a real Dawn adapter');
  const device = await adapter.requestDevice();
  device.pushErrorScope('validation');

  const wavelengthM = 10;
  const k = (2 * Math.PI) / wavelengthM;
  const omega = Math.sqrt(k * 9.8);
  const periodSec = (2 * Math.PI) / omega;

  // Each sample: [x, z, waterDepthM, bodyIndexAsFloat]
  const samples = new Float32Array([
    0,
    0,
    100,
    1, // 0: peak at t = 0 (WPO.y = +0.72 -> (0.72 - 0.48)/0.48 = 0.5)
    2.5,
    0,
    100,
    1, // 1: quarter-wavelength zero crossing (WPO.y = 0 -> crest = 0)
    5,
    0,
    100,
    1, // 2: trough (WPO.y = -0.72 -> crest = 0)
    0,
    0,
    0,
    1, // 3: zero water depth -> depth attenuation = 0 -> crest = 0
    0,
    0,
    -Math.log(1 - 0.8) * 10.24,
    1, // 4: attenuation = 0.8 -> WPO.y = 0.576 -> (0.576 - 0.48)/0.48 = 0.2
    0,
    0,
    100,
    2, // 5: body 2 with numWaves = 0 -> crest = 0
    0,
    0,
    100,
    3, // 6: body 3 steep overhanging crest (normal.y < 0 -> saturates to 1.0)
  ]);

  const code = await composeShader(
    `
#import forgeax_material::water_waves::{waterBodyData, evaluateWaterWavesForward, evaluateWaterWaveCrestConvergence}
@group(0) @binding(0) var<storage, read> samples: array<vec4<f32>>;
@group(0) @binding(1) var<storage, read_write> results: array<vec4<f32>>;
@compute @workgroup_size(1) fn main(@builtin(global_invocation_id) id: vec3<u32>) {
  let sample = samples[id.x];
  let bodyIndex = u32(sample.w + 0.5);
  let t = waterBodyData[bodyIndex].timeAndMask.x;
  let wave = evaluateWaterWavesForward(bodyIndex, sample.xy, sample.z, t);
  let crest = evaluateWaterWaveCrestConvergence(bodyIndex, sample.xy, sample.z, t);
  results[id.x] = vec4<f32>(wave.displacement.y, crest, wave.normal.x, wave.normal.y);
}`,
    { 'forgeax_material::water_waves': source },
    {},
  );

  const make = (size: number, usage: number) => device.createBuffer({ size, usage });
  const bodies = make(256, 128 | 8);
  const waves = make(64, 128 | 8);
  const input = make(samples.byteLength, 128 | 8);
  const output = make(samples.byteLength, 128 | 4);
  const readback = make(samples.byteLength, 1 | 8);
  try {
    const bodyBuf = new ArrayBuffer(256);
    const bodyInts = new Int32Array(bodyBuf);
    const bodyFloats = new Float32Array(bodyBuf);
    bodyInts.set([-1, 0, 0, 0], 0);
    // Row 1: 1 moderate wave (wave 0), targetWaveMaskDepthM = 20.48 m
    bodyInts.set([-1, 0, 1, 6], 16);
    bodyFloats.set([20.48, 0, 100, 10.24], 20);
    bodyFloats.set([0, 0, 0.72, 0], 28);
    // Row 2: 0 waves
    bodyInts.set([-1, 0, 0, 6], 32);
    bodyFloats.set([20.48, 0, 100, 10.24], 36);
    // Row 3: 1 overhanging steep wave (wave 1), targetWaveMaskDepthM = 0 (unattenuated)
    bodyInts.set([-1, 1, 1, 6], 48);
    bodyFloats.set([0, 0, 100, 10.24], 52);
    bodyFloats.set([0, 0, 0.6, 0], 60);

    device.queue.writeBuffer(bodies, 0, bodyBuf);
    device.queue.writeBuffer(
      waves,
      0,
      new Float32Array([
        // Wave 0: dir=(1,0), wavelength=10m, amplitude=0.72m, steepness=0.2
        1,
        0,
        wavelengthM,
        0.72,
        0.2,
        0,
        0,
        0,
        // Wave 1: dir=(1,0), wavelength=10m, amplitude=0.6m, steepness=1.5 (solveNormalY > 1 -> normal.y < 0)
        1,
        0,
        wavelengthM,
        0.6,
        1.5,
        0,
        0,
        0,
      ]),
    );
    device.queue.writeBuffer(input, 0, samples);

    const module = device.createShaderModule({ code });
    expect(
      (await module.getCompilationInfo()).messages.filter((message) => message.type === 'error'),
    ).toEqual([]);
    const pipeline = await device.createComputePipelineAsync({
      layout: 'auto',
      compute: { module, entryPoint: 'main' },
    });
    const group0 = device.createBindGroup({
      layout: pipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: input } },
        { binding: 1, resource: { buffer: output } },
      ],
    });
    const group1 = device.createBindGroup({
      layout: pipeline.getBindGroupLayout(1),
      entries: [
        { binding: 1, resource: { buffer: bodies } },
        { binding: 2, resource: { buffer: waves } },
      ],
    });
    const run = async () => {
      const encoder = device.createCommandEncoder();
      const pass = encoder.beginComputePass();
      pass.setPipeline(pipeline);
      pass.setBindGroup(0, group0);
      pass.setBindGroup(1, group1);
      pass.dispatchWorkgroups(7);
      pass.end();
      encoder.copyBufferToBuffer(output, 0, readback, 0, samples.byteLength);
      device.queue.submit([encoder.finish()]);
      await readback.mapAsync(1);
      const out = new Float32Array(readback.getMappedRange()).slice();
      readback.unmap();
      return out;
    };

    const values = await run();
    const crest = Array.from({ length: 7 }, (_, index) => values[index * 4 + 1]);
    const fullAtten = 1 - Math.exp(-100 / 10.24);
    const peakWpo = 0.72 * fullAtten;
    const foamDeltaToneMap = (rawCrest: number): number => 1 - Math.exp(-0.1 * rawCrest);
    expect(values[0]).toBeCloseTo(peakWpo, 5);
    expect(crest[0]).toBeCloseTo(foamDeltaToneMap((peakWpo - 0.48) / 0.48), 4);
    expect(crest[1]).toBeCloseTo(0, 5);
    expect(values[2 * 4]).toBeCloseTo(-peakWpo, 5);
    expect(crest[2]).toBe(0);
    expect(crest[3]).toBe(0);
    expect(crest[4]).toBeCloseTo(foamDeltaToneMap((0.72 * 0.8 - 0.48) / 0.48), 4);
    expect(crest[5]).toBe(0);
    expect(values[6 * 4 + 3]).toBeLessThan(0);
    expect(crest[6]).toBeCloseTo(
      foamDeltaToneMap((0.6 - 0.48) / 0.48 + Math.max(-values[6 * 4 + 3], 0) * 10),
      4,
    );

    // Quarter-wavelength positive X slope check
    const rawWka = 0.72 * k;
    const rawNormalX = rawWka / Math.hypot(rawWka, 1);
    expect(values[1 * 4 + 2]).toBeCloseTo(rawNormalX * fullAtten, 4);

    // Advance by one full wave period: crest returns to identical peak value
    bodyFloats[28] = periodSec;
    device.queue.writeBuffer(bodies, 0, bodyBuf);
    const nextPeriodValues = await run();
    expect(nextPeriodValues[1]).toBeCloseTo(requiredFixtureValue(crest[0]), 4);

    expect(await device.popErrorScope()).toBeNull();
  } finally {
    for (const buffer of [bodies, waves, input, output, readback]) buffer.destroy();
    device.destroy();
  }
});

function requiredFixtureValue<T>(value: T | null | undefined): T {
  if (value === null || value === undefined)
    throw new Error('Required native fixture value is absent');
  return value;
}
