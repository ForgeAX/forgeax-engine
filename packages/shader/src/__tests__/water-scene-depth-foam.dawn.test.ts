import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { WATER_CONTENT_TEXTURE_BINDINGS } from '../../../water/src/content';
import {
  createWaterMaterialAsset,
  WATER_BASE_PARAMETERS,
} from '../../../water/src/material-family';
import { compileSingleLayerWaterProgramSet } from '../../../water/src/render/slw-material-lowering';

function functionSource(source: string, name: string): string {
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

const oceanAsset = createWaterMaterialAsset({
  kind: 'ocean',
  textures: WATER_CONTENT_TEXTURE_BINDINGS,
});
const slwForwardWgsl = compileSingleLayerWaterProgramSet({ asset: oceanAsset }).forwardWgsl;
const waterSurfaceWgsl = readFileSync(
  new URL('../../../water/src/shaders/water-surface.wgsl', import.meta.url),
  'utf8',
);

const beachContactStart = waterSurfaceWgsl.indexOf('    let contactDepthFade = select(');
const beachContactEnd = waterSurfaceWgsl.indexOf('    // BeachFoam Exp[18,', beachContactStart);
const simContactStart = waterSurfaceWgsl.indexOf('    let simContactFade = select(');
const simContactEnd = waterSurfaceWgsl.indexOf('    let simDetect =', simContactStart);
if (beachContactStart < 0 || beachContactEnd < 0 || simContactStart < 0 || simContactEnd < 0) {
  throw new Error('Missing production BeachFoam / SampleFluidSimulation contact depth fade block');
}

it('reconstructs perspective and orthographic scene depth via waterConvertFromDeviceZ and attenuates foam across foreground, contact, and two-sided faces', async () => {
  const adapter = await navigator.gpu.requestAdapter();
  if (!adapter) throw new Error('Scene-depth foam requires a Dawn adapter');
  const device = await adapter.requestDevice();
  const errors: string[] = [];
  device.addEventListener('uncapturederror', (event) => errors.push(event.error.message));
  device.pushErrorScope('validation');

  const simDepthMinM = WATER_BASE_PARAMETERS.simFoamDepthMinM; // 0.08 m
  const beachDepthMinM = WATER_BASE_PARAMETERS.foamDepthMinM; // 0.64 m
  const cases = [
    { scene: 10.25, water: 10, front: true },
    { scene: 0, water: 10, front: true },
    { scene: 9, water: 10, front: true },
    { scene: 10, water: 10, front: true },
    { scene: 15, water: 10, front: true },
    { scene: 1, water: 1, front: true },
    { scene: 50, water: 50, front: true },
    { scene: 10.02, water: 10, front: true },
    { scene: 10.32, water: 10, front: true },
    { scene: 10.25, water: 10, front: false },
    { scene: 9, water: 10, front: false },
  ];
  const samples = new Float32Array(
    [false, true].flatMap((orthographic) =>
      cases.flatMap((sample) => [
        sample.scene === 0
          ? 0
          : orthographic
            ? (100 - sample.scene) / 99
            : (100 / sample.scene - 1) / 99,
        sample.water,
        Number(sample.front),
        Number(orthographic),
      ]),
    ),
  );
  const source = device.createBuffer({
    size: samples.byteLength,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
  });
  const output = device.createBuffer({
    size: samples.byteLength,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC,
  });
  const readback = device.createBuffer({
    size: samples.byteLength,
    usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST,
  });
  try {
    device.queue.writeBuffer(source, 0, samples);
    const module = device.createShaderModule({
      code: `
struct WaterHeightLerpOutput { alpha: f32, alphaNoContrast: f32 }
struct Material { foamDepthMinM: f32, simFoamDepthMinM: f32 }
struct Input { frontFacing: bool, sceneDepthWithoutWaterM: f32, pixelDepthM: f32 }
@group(0) @binding(0) var<storage, read> samples: array<vec4<f32>>;
@group(0) @binding(1) var<storage, read_write> result: array<vec4<f32>>;
${functionSource(slwForwardWgsl, 'waterConvertFromDeviceZ')}
${functionSource(waterSurfaceWgsl, 'evaluateCheapContrast')}
${functionSource(waterSurfaceWgsl, 'evaluateHeightLerp')}
@compute @workgroup_size(1) fn main(@builtin(global_invocation_id) id: vec3<u32>) {
  let sample = samples[id.x];
  let projection = vec4<f32>(1.0, 100.0, sample.w, 0.0);
  let sceneDepthM = waterConvertFromDeviceZ(sample.x, projection);
  let input = Input(sample.z > 0.5, sceneDepthM, sample.y);
  let material = Material(${beachDepthMinM}, ${simDepthMinM});
  let rawThicknessM = input.sceneDepthWithoutWaterM - input.pixelDepthM;
${waterSurfaceWgsl.slice(beachContactStart, beachContactEnd)}
${waterSurfaceWgsl.slice(simContactStart, simContactEnd)}
  let heightLerp = evaluateHeightLerp(0.8, 0.5, 0.0);
  let simFoamOpacity = clamp(heightLerp.alpha * simContactFade, 0.0, 1.0);
  result[id.x] = vec4<f32>(sceneDepthM, simContactFade, contactDepthFade, simFoamOpacity);
}`,
    });
    expect(
      (await module.getCompilationInfo()).messages.filter((message) => message.type === 'error'),
    ).toEqual([]);
    const pipeline = await device.createComputePipelineAsync({
      layout: 'auto',
      compute: { module, entryPoint: 'main' },
    });
    const binding = device.createBindGroup({
      layout: pipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: source } },
        { binding: 1, resource: { buffer: output } },
      ],
    });
    const encoder = device.createCommandEncoder();
    const pass = encoder.beginComputePass();
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, binding);
    pass.dispatchWorkgroups(cases.length * 2);
    pass.end();
    encoder.copyBufferToBuffer(output, 0, readback, 0, samples.byteLength);
    device.queue.submit([encoder.finish()]);
    await readback.mapAsync(GPUMapMode.READ);
    const actual = Array.from(new Float32Array(readback.getMappedRange()));
    readback.unmap();
    const expectedLerpAlpha = Math.max(0, Math.min(1, -1 + 2 * 0.8 + 0.5)); // 1.0
    for (let index = 0; index < cases.length * 2; index++) {
      const sample = requiredFixtureValue(cases[index % cases.length]);
      const expectedSceneDepth = sample.scene === 0 ? 100 : sample.scene;
      const thickness = expectedSceneDepth - sample.water;
      const expectedSimFade = sample.front
        ? Math.max(0, Math.min(1, thickness / simDepthMinM))
        : 1.0;
      const expectedBeachFade = sample.front
        ? Math.max(0, Math.min(1, thickness / beachDepthMinM))
        : 1.0;
      expect(actual[index * 4]).toBeCloseTo(expectedSceneDepth, 4);
      expect(actual[index * 4 + 1]).toBeCloseTo(expectedSimFade, 3);
      expect(actual[index * 4 + 2]).toBeCloseTo(expectedBeachFade, 3);
      expect(actual[index * 4 + 3]).toBeCloseTo(expectedLerpAlpha * expectedSimFade, 3);
    }
  } finally {
    const validation = (await device.popErrorScope())?.message ?? null;
    source.destroy();
    output.destroy();
    readback.destroy();
    device.destroy();
    expect(validation).toBeNull();
    expect(errors).toEqual([]);
  }
});

function requiredFixtureValue<T>(value: T | null | undefined): T {
  if (value === null || value === undefined)
    throw new Error('Required native fixture value is absent');
  return value;
}
