import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { composeShader } from '../../../shader-compiler/src/naga/index';
import type { CookedGerstnerWave } from '../../../water/src/contracts';
import {
  buildWaterWaveUploadPlan,
  cookGerstnerWaveSet,
  WATER_BODY_GPU_FLAGS,
  WATER_WAVE_LWC_TILE_LENGTH_M,
  waterWaveDepthAttenuation,
} from '../../../water/src/waves';

const largeHigh = Math.fround(WATER_WAVE_LWC_TILE_LENGTH_M * 4096);
const cases = [
  {
    name: 'captured waterline point',
    viewOrigin: [0, 0.04, 10],
    worldXZ: [0.0001068115234375, 9.9000244140625],
  },
  {
    name: 'independent camera and world position',
    viewOrigin: [12, 5, -40],
    worldXZ: [35.00010681152344, -2.0999755859375],
  },
  {
    name: 'large LWC tile world coordinate',
    viewOrigin: [largeHigh + 16, 2, -largeHigh - 16],
    worldXZ: [largeHigh + 24, -largeHigh - 32],
  },
] as const;

function referenceGpuForwardGerstner(input: {
  readonly waves: readonly CookedGerstnerWave[];
  readonly worldXZ: readonly [number, number];
  readonly timeSeconds: number;
  readonly depthM: number;
  readonly depthMaskM: number;
}) {
  const attenuation =
    input.waves.length === 0 ? 0 : waterWaveDepthAttenuation(input.depthM, input.depthMaskM);
  if (attenuation <= 0) {
    return {
      displacementM: [0, 0, 0] as const,
      normalYUp: [0, 1, 0] as const,
      attenuation: 0,
    };
  }
  const tileF32 = Math.fround(WATER_WAVE_LWC_TILE_LENGTH_M);
  const wxF32 = Math.fround(input.worldXZ[0]);
  const wzF32 = Math.fround(input.worldXZ[1]);
  const lwcOffsetXZ: readonly [number, number] = [
    Math.fround(wxF32 - Math.fround(Math.round(wxF32 / tileF32) * tileF32)),
    Math.fround(wzF32 - Math.fround(Math.round(wzF32 / tileF32) * tileF32)),
  ];
  const halfTile = WATER_WAVE_LWC_TILE_LENGTH_M * 0.5;
  const edgeBlendM = 4;
  let dispX = 0;
  let dispY = 0;
  let dispZ = 0;
  let normX = 0;
  let solveY = 0;
  let normZ = 0;
  for (const wave of input.waves) {
    const [dirX, dirZ] = wave.directionXZ;
    const k = (2 * Math.PI) / wave.wavelengthM;
    const omega = Math.sqrt(k * 9.8);
    const phase = (lwcOffsetXZ[0] * dirX + lwcOffsetXZ[1] * dirZ) * k - omega * input.timeSeconds;
    let sine = Math.sin(phase);
    let cosine = Math.cos(phase);
    const borderDistX = halfTile - Math.abs(lwcOffsetXZ[0]);
    const borderDistZ = halfTile - Math.abs(lwcOffsetXZ[1]);
    if (borderDistX < edgeBlendM || borderDistZ < edgeBlendM) {
      const ax = Math.max(0, Math.min(1, borderDistX / edgeBlendM));
      const az = Math.max(0, Math.min(1, borderDistZ / edgeBlendM));
      const alpha = ax * az;
      const blendPhase = (borderDistX * dirX + borderDistZ * dirZ) * k - omega * input.timeSeconds;
      sine = Math.sin(blendPhase) + (sine - Math.sin(blendPhase)) * alpha;
      cosine = Math.cos(blendPhase) + (cosine - Math.cos(blendPhase)) * alpha;
    }
    const wka = wave.amplitudeM * k;
    const q = wka > 1e-12 ? wave.steepness / wka : 0;
    dispX += -q * sine * dirX * wave.amplitudeM;
    dispY += cosine * wave.amplitudeM;
    dispZ += -q * sine * dirZ * wave.amplitudeM;
    normX += sine * wka * dirX;
    solveY +=
      cosine * wave.steepness * Math.max(0, Math.min(1, (wave.amplitudeM * 50) / wave.wavelengthM));
    normZ += sine * wka * dirZ;
  }
  const normalLen = Math.hypot(normX, 1 - solveY, normZ) || 1;
  const rawNormal: readonly [number, number, number] = [
    normX / normalLen,
    (1 - solveY) / normalLen,
    normZ / normalLen,
  ];
  return {
    displacementM: [dispX * attenuation, dispY * attenuation, dispZ * attenuation] as const,
    normalYUp: [
      rawNormal[0] * attenuation,
      1 + (rawNormal[1] - 1) * attenuation,
      rawNormal[2] * attenuation,
    ] as const,
    attenuation,
  };
}

function extractFunction(source: string, name: string): string {
  const start = source.indexOf(`fn ${name}(`);
  const open = source.indexOf('{', start);
  let depth = 1;
  let end = open + 1;
  for (; depth > 0 && end < source.length; end++) {
    if (source[end] === '{') depth++;
    if (source[end] === '}') depth--;
  }
  if (start < 0 || depth !== 0) throw new Error(`Missing production function ${name}`);
  return source.slice(start, end);
}

it('uses direct anisotropy Schlick phase function in water-underwater.wgsl', async () => {
  const source = readFileSync(
    new URL('../../../water/src/shaders/water-underwater.wgsl', import.meta.url),
    'utf8',
  );
  const schlickFn = extractFunction(source, 'evaluateSchlickPhase');
  expect(source).toContain(
    'let phase = evaluateSchlickPhase(scatteringAniso, dot(sunTowardLightWS, cameraVectorWS));',
  );
  const samples = [0, 0.2, 0.3, -0.4, 0.8].flatMap((g) =>
    [-0.9, 0, 0.7].map((cosine) => ({ g, cosine })),
  );
  const adapter = await navigator.gpu.requestAdapter();
  if (!adapter) throw new Error('Underwater phase regression requires a Dawn adapter');
  const device = await adapter.requestDevice();
  const errors: string[] = [];
  device.addEventListener('uncapturederror', (event) => errors.push(event.error.message));
  const size = samples.length * 16;
  const output = device.createBuffer({
    size,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC,
  });
  const readback = device.createBuffer({
    size,
    usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST,
  });
  try {
    const module = device.createShaderModule({
      code: `
const UNDERWATER_FOUR_PI: f32 = 12.566370614359172;
${schlickFn}
@group(0) @binding(0) var<storage, read_write> result: array<vec4<f32>>;
@compute @workgroup_size(1) fn main(@builtin(global_invocation_id) id: vec3<u32>) {
  let samples = array<vec2<f32>, ${samples.length}>(${samples.map(({ g, cosine }) => `vec2<f32>(${g}, ${cosine})`).join(', ')});
  let g = clamp(samples[id.x].x, -0.99, 0.99);
  let cosTheta = samples[id.x].y;
  let phase = evaluateSchlickPhase(g, cosTheta);
  result[id.x] = vec4<f32>(phase, 0.0, 0.0, 1.0);
}`,
    });
    expect(
      (await module.getCompilationInfo()).messages.filter((message) => message.type === 'error'),
    ).toEqual([]);
    const pipeline = await device.createComputePipelineAsync({
      layout: 'auto',
      compute: { module, entryPoint: 'main' },
    });
    const group = device.createBindGroup({
      layout: pipeline.getBindGroupLayout(0),
      entries: [{ binding: 0, resource: { buffer: output } }],
    });
    const encoder = device.createCommandEncoder();
    const pass = encoder.beginComputePass();
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, group);
    pass.dispatchWorkgroups(samples.length);
    pass.end();
    encoder.copyBufferToBuffer(output, 0, readback, 0, size);
    device.queue.submit([encoder.finish()]);
    await readback.mapAsync(GPUMapMode.READ);
    const actual = new Float32Array(readback.getMappedRange()).slice();
    readback.unmap();
    expect(errors).toEqual([]);
    for (const [index, { g, cosine }] of samples.entries()) {
      const k = Math.max(-0.99, Math.min(0.99, g));
      const factor = Math.max(1 + k * cosine, 1e-4);
      const expected = (1 - k * k) / (4 * Math.PI * factor * factor);
      expect(actual[index * 4]).toBeCloseTo(expected, 6);
    }
  } finally {
    output.destroy();
    readback.destroy();
    device.destroy();
  }
});

it.each(
  cases.flatMap((entry) => [0.05, 0.1, 0.5, 4.5].map((depthM) => ({ ...entry, depthM }))),
)('Underwater waves retain depth attenuation and LWC world phase for $name at $depthM m', async ({
  viewOrigin,
  worldXZ,
  depthM,
}) => {
  const cooked = cookGerstnerWaveSet({
    waves: [
      { directionXZ: [0.8, 0.6], amplitudeM: 0.12, wavelengthM: 8, steepness: 0.08 },
      {
        directionXZ: [-0.3, Math.sqrt(0.91)],
        amplitudeM: 0.045,
        wavelengthM: 3.5,
        steepness: 0.06,
      },
    ],
    inputDigest: 'a'.repeat(64),
    maxWaveHeightM: 0.2,
    timeSource: 'scene-clock',
  });
  const currentTime = Math.fround(20.976600646972656);
  const previousTime = Math.fround(20.91);
  const targetWaveMaskDepthM = 2;
  const plan = buildWaterWaveUploadPlan([
    {
      bodyKey: 'body',
      bodyType: 'ocean',
      waterZoneIndex: -1,
      bodyFlags: WATER_BODY_GPU_FLAGS.USE_FIXED_Z | WATER_BODY_GPU_FLAGS.USE_FIXED_DEPTH,
      targetWaveMaskDepthM,
      fixedZHeightM: 0,
      fixedWaterDepthM: depthM,
      fixedVelocityMPerSec: [0, 0, 0],
      timeSeconds: currentTime,
      prevTimeSeconds: previousTime,
      waveSet: cooked,
    },
  ]);
  if (!plan.ok) throw new Error(plan.error.code);
  const code = await composeShader(
    `
#import forgeax_material::water_waves::{waterMaterialDrawData, waterBodyData, waterBodyHeightDepth, evaluateWaterWavesForward}
@group(0) @binding(0) var<uniform> nearPoint: vec4<f32>;
@group(0) @binding(1) var<storage, read_write> result: array<vec4<f32>>;
@compute @workgroup_size(1) fn main() {
  let bodyIndex = waterMaterialDrawData.bodyIndex;
  let body = waterBodyData[bodyIndex];
  let heightDepth = waterBodyHeightDepth(bodyIndex, nearPoint.xz, vec3<f32>(0.0));
  let wave = evaluateWaterWavesForward(bodyIndex, nearPoint.xz, heightDepth.y, body.timeAndMask.x);
  result[0] = vec4<f32>(wave.displacement, wave.attenuation);
  result[1] = vec4<f32>(wave.normal, 1.0);
  {
    let prevWave = evaluateWaterWavesForward(bodyIndex, nearPoint.xz, heightDepth.y, body.timeAndMask.y);
    result[2] = vec4<f32>(prevWave.displacement, prevWave.attenuation);
    result[3] = vec4<f32>(prevWave.normal, 1.0);
  }
}`,
    {
      'forgeax_material::water_waves': readFileSync(
        new URL('../../../water/src/shaders/water-waves.wgsl', import.meta.url),
        'utf8',
      ),
    },
    {},
  );
  const adapter = await navigator.gpu.requestAdapter();
  if (!adapter) throw new Error('Underwater phase regression requires a Dawn adapter');
  const device = await adapter.requestDevice();
  const errors: string[] = [];
  device.addEventListener('uncapturederror', (event) => errors.push(event.error.message));
  const buffers: GPUBuffer[] = [];
  const buffer = (bytes: Uint8Array, usage: GPUBufferUsageFlags) => {
    const created = device.createBuffer({
      size: bytes.byteLength,
      usage: usage | GPUBufferUsage.COPY_DST,
    });
    buffers.push(created);
    device.queue.writeBuffer(created, 0, bytes);
    return created;
  };
  const point = buffer(
    new Uint8Array(new Float32Array([worldXZ[0], 0, worldXZ[1], 0]).buffer),
    GPUBufferUsage.UNIFORM,
  );
  const body = buffer(plan.value.bodyDataBytes, GPUBufferUsage.STORAGE);
  const waves = buffer(plan.value.waveDataBytes, GPUBufferUsage.STORAGE);
  const zoneData = buffer(new Uint8Array(48), GPUBufferUsage.UNIFORM);
  const drawBytes = new ArrayBuffer(64);
  const drawDv = new DataView(drawBytes);
  drawDv.setUint32(0, 1, true); // 1-based bodyIndex = 1u
  drawDv.setFloat32(16, viewOrigin[0], true);
  drawDv.setFloat32(20, viewOrigin[1], true);
  drawDv.setFloat32(24, viewOrigin[2], true);
  const draw = buffer(new Uint8Array(drawBytes), GPUBufferUsage.UNIFORM);
  const infoTexture = device.createTexture({
    size: [1, 1],
    format: 'rgba16float',
    usage: GPUTextureUsage.TEXTURE_BINDING,
  });
  const output = device.createBuffer({
    size: 64,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC,
  });
  const readback = device.createBuffer({
    size: 64,
    usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST,
  });
  buffers.push(output, readback);
  try {
    const module = device.createShaderModule({ code });
    expect(
      (await module.getCompilationInfo()).messages.filter((message) => message.type === 'error'),
    ).toEqual([]);
    const pipeline = await device.createComputePipelineAsync({
      layout: 'auto',
      compute: { module, entryPoint: 'main' },
    });
    const inputs = device.createBindGroup({
      layout: pipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: point } },
        { binding: 1, resource: { buffer: output } },
      ],
    });
    const water = device.createBindGroup({
      layout: pipeline.getBindGroupLayout(1),
      entries: [
        { binding: 1, resource: { buffer: body } },
        { binding: 2, resource: { buffer: waves } },
        { binding: 3, resource: infoTexture.createView() },
        { binding: 4, resource: device.createSampler() },
        { binding: 5, resource: { buffer: zoneData } },
        { binding: 6, resource: { buffer: draw } },
      ],
    });
    const encoder = device.createCommandEncoder();
    const pass = encoder.beginComputePass();
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, inputs);
    pass.setBindGroup(1, water);
    pass.dispatchWorkgroups(1);
    pass.end();
    encoder.copyBufferToBuffer(output, 0, readback, 0, 64);
    device.queue.submit([encoder.finish()]);
    await readback.mapAsync(GPUMapMode.READ);
    const actual = new Float32Array(readback.getMappedRange());
    for (const [index, timeSeconds] of [currentTime, previousTime].entries()) {
      const expected = referenceGpuForwardGerstner({
        waves: cooked.waves,
        worldXZ,
        timeSeconds,
        depthM,
        depthMaskM: targetWaveMaskDepthM,
      });
      for (const [component, vector] of [expected.displacementM, expected.normalYUp].entries()) {
        for (let axis = 0; axis < 3; axis++) {
          expect(actual[index * 8 + component * 4 + axis]).toBeCloseTo(vector[axis], 4);
        }
      }
      expect(actual[index * 8 + 3]).toBeCloseTo(expected.attenuation, 5);
    }
    expect(errors).toEqual([]);
    readback.unmap();
  } finally {
    infoTexture.destroy();
    for (const created of buffers) created.destroy();
    device.destroy();
  }
});

it('aligns ComputeWaveDepthAttenuationFactorNew saturate(NumWaves) and removes fictional vertex Nyquist wave filter', async () => {
  const expectedBase = 1 - Math.exp(-4 / 10.24);
  expect(waterWaveDepthAttenuation(4, 20.48)).toBeCloseTo(expectedBase, 6);

  const waterWavesSource = readFileSync(
    new URL('../../../water/src/shaders/water-waves.wgsl', import.meta.url),
    'utf8',
  );
  expect(waterWavesSource).not.toContain('nyquistWeight');

  const cooked = cookGerstnerWaveSet({
    waves: [{ directionXZ: [1, 0], amplitudeM: 0.25, wavelengthM: 3.5, steepness: 0.2 }],
    inputDigest: 'b'.repeat(64),
    maxWaveHeightM: 0.25,
    timeSource: 'scene-clock',
  });
  const plan = buildWaterWaveUploadPlan([
    {
      bodyKey: 'wave-body',
      bodyType: 'ocean',
      waterZoneIndex: -1,
      bodyFlags: WATER_BODY_GPU_FLAGS.USE_FIXED_Z | WATER_BODY_GPU_FLAGS.USE_FIXED_DEPTH,
      targetWaveMaskDepthM: 20.48,
      fixedZHeightM: 0,
      fixedWaterDepthM: 4,
      fixedVelocityMPerSec: [0, 0, 0],
      timeSeconds: 1.5,
      prevTimeSeconds: 1.48,
      waveSet: cooked,
    },
  ]);
  if (!plan.ok) throw new Error(plan.error.code);

  const code = await composeShader(
    `
#import forgeax_material::water_waves::{waterBodyData, computeWaveDepthAttenuationFactor, evaluateWaterWavesForward}
@group(0) @binding(0) var<storage, read_write> outValues: array<vec4<f32>>;
@compute @workgroup_size(1) fn main() {
  let body = waterBodyData[1u];
  let attenActive = computeWaveDepthAttenuationFactor(1u, 4.0);
  let attenZeroWaves = computeWaveDepthAttenuationFactor(0u, 4.0);
  let phase = vec2<f32>(1.25, -0.75);
  let exactWave = evaluateWaterWavesForward(1u, phase, 4.0, body.timeAndMask.x);
  outValues[0] = vec4<f32>(attenActive, attenZeroWaves, 0.0, 0.0);
  outValues[1] = vec4<f32>(exactWave.displacement, exactWave.attenuation);
}`,
    { 'forgeax_material::water_waves': waterWavesSource },
    {},
  );

  const adapter = await navigator.gpu.requestAdapter();
  if (!adapter) throw new Error('RT-U10 Dawn verification requires a WebGPU adapter');
  const device = await adapter.requestDevice();
  const bodyBuf = device.createBuffer({
    size: plan.value.bodyDataBytes.byteLength,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
  });
  device.queue.writeBuffer(bodyBuf, 0, plan.value.bodyDataBytes);
  const waveBuf = device.createBuffer({
    size: plan.value.waveDataBytes.byteLength,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
  });
  device.queue.writeBuffer(waveBuf, 0, plan.value.waveDataBytes);
  const outBuf = device.createBuffer({
    size: 32,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC,
  });
  const readBuf = device.createBuffer({
    size: 32,
    usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST,
  });
  try {
    const module = device.createShaderModule({ code });
    const pipeline = await device.createComputePipelineAsync({
      layout: 'auto',
      compute: { module, entryPoint: 'main' },
    });
    const group0 = device.createBindGroup({
      layout: pipeline.getBindGroupLayout(0),
      entries: [{ binding: 0, resource: { buffer: outBuf } }],
    });
    const group1 = device.createBindGroup({
      layout: pipeline.getBindGroupLayout(1),
      entries: [
        { binding: 1, resource: { buffer: bodyBuf } },
        { binding: 2, resource: { buffer: waveBuf } },
      ],
    });
    const encoder = device.createCommandEncoder();
    const pass = encoder.beginComputePass();
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, group0);
    pass.setBindGroup(1, group1);
    pass.dispatchWorkgroups(1);
    pass.end();
    encoder.copyBufferToBuffer(outBuf, 0, readBuf, 0, 32);
    device.queue.submit([encoder.finish()]);
    await readBuf.mapAsync(GPUMapMode.READ);
    const actual = new Float32Array(readBuf.getMappedRange());
    expect(actual[0]).toBeCloseTo(expectedBase, 5);
    expect(actual[1]).toBe(0);
    expect(actual[7]).toBeCloseTo(expectedBase, 5);
    expect(Math.hypot(actual[4] ?? 0, actual[5] ?? 0)).toBeGreaterThan(0.01);
    readBuf.unmap();
  } finally {
    bodyBuf.destroy();
    waveBuf.destroy();
    outBuf.destroy();
    readBuf.destroy();
    device.destroy();
  }
});
