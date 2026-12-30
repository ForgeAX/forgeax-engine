import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { WATER_CONTENT_TEXTURE_BINDINGS } from '../../../water/src/content';
import { createWaterMaterialAsset } from '../../../water/src/material-family';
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

it('derives physicalIor from dielectric specular F0, triggers Water_Underside via two-sided sign, and applies depth opacity mask last', async () => {
  const adapter = await navigator.gpu.requestAdapter();
  if (!adapter) throw new Error('Water refraction regression requires a Dawn adapter');
  const device = await adapter.requestDevice();
  const errors: string[] = [];
  device.addEventListener('uncapturederror', (event) => errors.push(event.error.message));
  const source = readFileSync(
    new URL('../../../water/src/shaders/water-surface.wgsl', import.meta.url),
    'utf8',
  );
  expect(source).toContain('let isUnderwaterUnderside = !input.frontFacing;');
  const iorFn = functionSource(source, 'dielectricSpecularToPhysicalIor');
  const coeffStart = source.indexOf('  let safeAbsScale =');
  const coeffEnd = source.indexOf('  let phaseG =', coeffStart);
  expect(coeffStart).toBeGreaterThan(0);
  expect(coeffEnd).toBeGreaterThan(coeffStart);

  // [specular, absorptionDistX, frontFacing(0/1), mappedWaterDepthM]
  const samples = new Float32Array([
    0.25,
    0.1,
    1,
    2.0, // 0: front-facing above water
    0.5,
    0.125,
    1,
    2.0, // 1: front-facing medium specular
    0.8,
    0.25,
    1,
    2.0, // 2: front-facing high specular
    0.225,
    0.1,
    0,
    2.0, // 3: underwater back-face inside Snell window (nDotV=0.8) -> Water_Underside zeroes medium
    0.225,
    0.1,
    0,
    2.0, // 4: underwater back-face outside Snell window (nDotV=0.1, TIR) -> neutral baseColor preserved, opacity = 1, specular = 1
    0.225,
    0.1,
    0,
    0.0, // 5: shallow-shore TIR back-face (depth=0) -> final depth opacity mask zeroes opacity & specular after Water_Underside
  ]);
  const sampleBuffer = device.createBuffer({
    size: samples.byteLength,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
  });
  const output = device.createBuffer({
    size: 6 * 16,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC,
  });
  const readback = device.createBuffer({
    size: 6 * 16,
    usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST,
  });
  try {
    device.queue.writeBuffer(sampleBuffer, 0, samples);
    const module = device.createShaderModule({
      code: `
struct Material {
  absorptionScale: f32,
  absorptionDistanceM: vec3<f32>,
  scatteringColor: vec3<f32>,
  scatteringScalePerM: f32,
  foamScatteringColor: vec3<f32>,
  foamScatteringScalePerM: f32,
  criticalAngleDot: f32,
  criticalAngleWidth: f32,
  criticalAngleBendWidth: f32,
  refractionBottomAmount: f32,
  lipRefraction: f32,
  waterOpacityMaskOffsetM: f32,
}
struct Foam { scatteringMask: f32, albedo: vec3<f32> }
@group(0) @binding(0) var<storage, read> samples: array<vec4<f32>>;
@group(0) @binding(1) var<storage, read_write> result: array<vec4<f32>>;
${iorFn}
@compute @workgroup_size(1) fn main(@builtin(global_invocation_id) id: vec3<u32>) {
  let s = samples[id.x];
  let material = Material(8.0, vec3<f32>(s.y, 1.5, 3.5), vec3<f32>(1.0), 0.05, vec3<f32>(1.0), 0.5, 0.225, 0.01, -0.75, 1.0, 0.95, 0.0);
  let foam = Foam(0.0, vec3<f32>(0.85, 0.85, 0.85));
  let inOpacity = 0.0;
  let inSpecular = s.x;
  let inRefraction = 1.15;
  let mappedWaterDepthM = s.w;
  let fluidDepthM = 0.0;
  let isFarMesh = false;
  let nDotV = select(0.8, 0.1, id.x >= 4u);
  let isUnderwaterUnderside = s.z < 0.5;
${source.slice(coeffStart, coeffEnd)}
  result[id.x] = select(
    vec4<f32>(physicalIor, finalRefraction, finalAbsorption.x, finalScattering.x),
    vec4<f32>(baseColor.x, finalOpacity, finalSpecular, finalRefraction),
    id.x >= 4u,
  );
}`,
    });
    expect(
      (await module.getCompilationInfo()).messages.filter((message) => message.type === 'error'),
    ).toEqual([]);
    const pipeline = await device.createComputePipelineAsync({
      layout: 'auto',
      compute: { module, entryPoint: 'main' },
    });
    const bindings = device.createBindGroup({
      layout: pipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: sampleBuffer } },
        { binding: 1, resource: { buffer: output } },
      ],
    });
    const encoder = device.createCommandEncoder();
    const pass = encoder.beginComputePass();
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, bindings);
    pass.dispatchWorkgroups(6);
    pass.end();
    encoder.copyBufferToBuffer(output, 0, readback, 0, 6 * 16);
    device.queue.submit([encoder.finish()]);
    await readback.mapAsync(GPUMapMode.READ);
    const values = new Float32Array(readback.getMappedRange());
    const iorFromSpecular = (spec: number) => {
      const f0 = Math.min(0.08 * Math.max(spec, 0), 0.99);
      return 2 / (1 - Math.sqrt(f0)) - 1;
    };
    // Sample 3 (underwater underside at nDotV = 0.8 > 0.225 inside Snell's window):
    // backTir = 0, lipAlpha = 1 - clamp((0.225 - 0.8) / -0.75, 0, 1) = 1 - 0.7666667 = 0.2333333
    const lipAlpha = 1 - Math.min(1, Math.max(0, (0.225 - 0.8) / -0.75));
    const underwaterRefr = 1.15 + (0.95 - 1.15) * lipAlpha;
    const expected = [
      [iorFromSpecular(0.25), 1.15, 1 / (0.1 * 8), 0.05],
      [iorFromSpecular(0.5), 1.15, 1 / (0.125 * 8), 0.05],
      [iorFromSpecular(0.8), 1.15, 1 / (0.25 * 8), 0.05],
      [iorFromSpecular(0.225), underwaterRefr, 0, 0],
      // Sample 4 (deep TIR outside Snell's window): neutral baseColor = 0.85, opacity = 1, specular = 1, refraction = lipRefraction (0.95)
      [0.85, 1, 1, 0.95],
      // Sample 5 (shallow-shore TIR at depth = 0): depthOpacityMask = 0 zeroes opacity & specular and relaxes refraction to 1.0
      [0.85, 0, 0, 1.0],
    ];
    for (const [index, row] of expected.entries())
      for (const [axis, value] of row.entries())
        expect(values[index * 4 + axis], `sample ${index}, axis ${axis}`).toBeCloseTo(value, 5);
    expect(errors).toEqual([]);
    readback.unmap();
  } finally {
    sampleBuffer.destroy();
    output.destroy();
    readback.destroy();
    device.destroy();
  }
});

it('SLW PNO slwBufferOffsetPx aligns reference normal _slw_ogn across above-water and underwater back-faces', async () => {
  const adapter = await navigator.gpu.requestAdapter();
  if (!adapter) throw new Error('Water refraction regression requires a Dawn adapter');
  const device = await adapter.requestDevice();
  const errors: string[] = [];
  device.addEventListener('uncapturederror', (event) => errors.push(event.error.message));

  const oceanAsset = createWaterMaterialAsset({
    kind: 'ocean',
    textures: WATER_CONTENT_TEXTURE_BINDINGS,
  });
  const slwWgsl = compileSingleLayerWaterProgramSet({ asset: oceanAsset }).forwardWgsl;
  const offsetFn = functionSource(slwWgsl, 'slwBufferOffsetPx');
  const ognFn = functionSource(slwWgsl, 'slwOrientedGeomNormal');
  const shadingFn = functionSource(slwWgsl, 'slwShadingNormal');
  const backStart = slwWgsl.indexOf('let underwaterBack =');
  const backEnd = slwWgsl.indexOf(';', backStart) + 1;
  expect(backStart).toBeGreaterThan(0);
  const backDecl = slwWgsl.slice(backStart, backEnd);
  expect(backDecl).toBe('let underwaterBack = !isFront;');
  const ognStart = slwWgsl.indexOf('let ogn =');
  const ognEnd = slwWgsl.indexOf('let opa =', ognStart);
  expect(ognStart).toBeGreaterThan(0);
  expect(ognEnd).toBeGreaterThan(ognStart);
  const ognExpr = `${backDecl}\n  ${slwWgsl.slice(ognStart, ognEnd)}`;

  const output = device.createBuffer({
    size: 8 * 16,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC,
  });
  const readback = device.createBuffer({
    size: 8 * 16,
    usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST,
  });
  try {
    const module = device.createShaderModule({
      code: `
struct ViewUniform {
  view_mat: mat4x4<f32>,
  view_proj: mat4x4<f32>,
  camera_pos_exposure: vec4<f32>,
}
struct Surf { normalWS: vec3<f32> }
struct In { world_pos: vec3<f32> }
var<private> u_view: ViewUniform;
var<private> slwCausticsWaterLevelY: f32 = 0.0;
@group(0) @binding(0) var<storage, read_write> result: array<vec4<f32>>;
${offsetFn}
${ognFn}
${shadingFn}
@compute @workgroup_size(1) fn main(@builtin(global_invocation_id) id: vec3<u32>) {
  u_view.view_mat = mat4x4<f32>(
    vec4<f32>(1.0, 0.0, 0.0, 0.0),
    vec4<f32>(0.0, 0.6, -0.8, 0.0),
    vec4<f32>(0.0, 0.8, 0.6, 0.0),
    vec4<f32>(0.0, 0.0, 0.0, 1.0),
  );
  u_view.view_proj = mat4x4<f32>(
    vec4<f32>(1.36, 0.66, 0.0, 0.0),
    vec4<f32>(0.0, 1.905255888, 0.0, 0.0),
    vec4<f32>(-1.02, 0.88, 1.0, 0.0),
    vec4<f32>(0.0, 0.0, 0.0, 1.0),
  );
  let isFront = id.x == 0u || id.x >= 3u;
  let camY = select(select(5.0, 0.5, id.x == 1u), -2.0, id.x == 2u);
  u_view.camera_pos_exposure = vec4<f32>(0.0, camY, 0.0, 1.0);
  let in = In(vec3<f32>(0.0, 0.0, 0.0));
  let gn = vec3<f32>(0.0, 1.0, 0.0);
  let flatSurfNormal = select(vec3<f32>(0.0, -1.0, 0.0), vec3<f32>(0.0, 1.0, 0.0), isFront);
  let perturbedNormal = normalize(vec3<f32>(0.2, 1.0, -0.1));
  let surf = Surf(select(flatSurfNormal, perturbedNormal, id.x >= 3u));
  ${ognExpr}
  let n = shadingN;
  let strength = select(1.15, 1.0, id.x == 4u);
  let bDepthM = select(12.0, 4.0, id.x == 5u);
  let sDepthM = 4.0;
  let span = select(
    select(vec2<f32>(1600.0, 900.0), vec2<f32>(1280.0, 720.0), id.x == 6u),
    vec2<f32>(3840.0, 2160.0),
    id.x == 7u,
  );
  let offPx = slwBufferOffsetPx(n, ogn, strength, 0.0, bDepthM, sDepthM, span, span);
  result[id.x] = vec4<f32>(offPx, dot(n, ogn), 1.0);
}`,
    });
    expect(
      (await module.getCompilationInfo()).messages
        .filter((message) => message.type === 'error')
        .map((message) => message.message),
    ).toEqual([]);
    const pipeline = await device.createComputePipelineAsync({
      layout: 'auto',
      compute: { module, entryPoint: 'main' },
    });
    const bindings = device.createBindGroup({
      layout: pipeline.getBindGroupLayout(0),
      entries: [{ binding: 0, resource: { buffer: output } }],
    });
    const encoder = device.createCommandEncoder();
    const pass = encoder.beginComputePass();
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, bindings);
    pass.dispatchWorkgroups(8);
    pass.end();
    encoder.copyBufferToBuffer(output, 0, readback, 0, 8 * 16);
    device.queue.submit([encoder.finish()]);
    await readback.mapAsync(GPUMapMode.READ);
    const values = new Float32Array(readback.getMappedRange());

    // 0: flat front-face -> zero offset, dot(n, _slw_ogn) == 1
    expect(values[0]).toBeCloseTo(0, 6);
    expect(values[1]).toBeCloseTo(0, 6);
    expect(values[2]).toBeCloseTo(1, 6);
    // 1: flat underwater back-face inside elevated wave crest (camY > 0) -> _slw_ogn flips to -_slw_gn, zero offset
    expect(values[4]).toBeCloseTo(0, 6);
    expect(values[5]).toBeCloseTo(0, 6);
    expect(values[6]).toBeCloseTo(1, 6);
    // 2: flat true underwater back-face -> _slw_ogn flips to -_slw_gn, zero spurious offset!
    expect(values[8]).toBeCloseTo(0, 6);
    expect(values[9]).toBeCloseTo(0, 6);
    expect(values[10]).toBeCloseTo(1, 6);
    // 3: perturbed normal front-face with deep backdrop -> non-zero pixel offset
    expect(Math.hypot(values[12] ?? 0, values[13] ?? 0)).toBeGreaterThan(1.0);
    expect(values[12]).toBeLessThan(0); // +X normal tilts vn.x > vgn.x -> negative X offset
    // 4: strength == 1.0 -> zero offset
    expect(values[16]).toBeCloseTo(0, 6);
    expect(values[17]).toBeCloseTo(0, 6);
    // 5: bDepthM == sDepthM -> depth gate zeroes offset
    expect(values[20]).toBeCloseTo(0, 6);
    expect(values[21]).toBeCloseTo(0, 6);
    // 6 vs 7: UV refraction offset (offPx / span) is resolution-independent across 720p and 2160p
    expect((values[24] ?? 0) / 1280).toBeCloseTo((values[28] ?? 0) / 3840, 5);
    expect((values[25] ?? 0) / 720).toBeCloseTo((values[29] ?? 0) / 2160, 5);

    expect(errors).toEqual([]);
    readback.unmap();
  } finally {
    output.destroy();
    readback.destroy();
    device.destroy();
  }
});

it('evaluates unit 3-tap near and distant detail normals without derivative roughness inflation', async () => {
  const adapter = await navigator.gpu.requestAdapter();
  if (!adapter) throw new Error('Detail normal continuity test requires a Dawn adapter');
  const device = await adapter.requestDevice();
  const errors: string[] = [];
  device.addEventListener('uncapturederror', (event) => errors.push(event.error.message));
  const source = readFileSync(
    new URL('../../../water/src/shaders/water-surface.wgsl', import.meta.url),
    'utf8',
  );
  const fresnelFn = functionSource(source, 'evaluateSchlickFresnelPower');
  const waves3TapFn = functionSource(source, 'sampleWaterTextureWaves3Tap');
  const detailFn = functionSource(source, 'evaluateWaterTextureSurfaceNormalYUp');
  const texData = new Uint8Array(4 * 4 * 4);
  for (let i = 0; i < 16; i++) {
    texData[i * 4] = 204; // centered rg - 0.5 slope.x = +0.3
    texData[i * 4 + 1] = 153; // centered rg - 0.5 slope.z = +0.1
    texData[i * 4 + 2] = 255;
    texData[i * 4 + 3] = 255;
  }
  const normalTex = device.createTexture({
    size: [4, 4, 1],
    format: 'rgba8unorm',
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
  });
  device.queue.writeTexture(
    { texture: normalTex },
    texData,
    { bytesPerRow: 16, rowsPerImage: 4 },
    [4, 4, 1],
  );
  const sampler = device.createSampler({
    addressModeU: 'repeat',
    addressModeV: 'repeat',
    magFilter: 'linear',
    minFilter: 'linear',
  });
  const output = device.createBuffer({
    size: 4 * 16,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC,
  });
  const readback = device.createBuffer({
    size: 4 * 16,
    usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST,
  });
  try {
    const module = device.createShaderModule({
      code: `
const WATER_INV_THREE: f32 = 0.33333334;
const WATER_TAP1_DIVISOR: f32 = 1.618;
const WATER_TAP2_DIVISOR: f32 = 1.236094;
const WATER_TAP1_OFFSET: vec2<f32> = vec2<f32>(0.4181, 0.3548);
const WATER_TAP2_OFFSET: vec2<f32> = vec2<f32>(0.864861, 0.148384);
const WATER_FAR_FRESNEL_BASE_REFLECT: f32 = 0.04;
struct WaterScreenDerivatives {
  dPosXzDx: vec2<f32>,
  dPosXzDy: vec2<f32>,
  dOrigXzDx: vec2<f32>,
  dOrigXzDy: vec2<f32>,
};
struct Material {
  waterDistantNormalOffsetM: f32,
  waterDistantNormalLengthM: f32,
  nearWaterScaleM: f32,
  distantWaterScaleM: f32,
  distantWaterSpeed: f32,
  nearNormalStrength: f32,
  distantNormalStrength: f32,
  distantNormalStrengthB: f32,
  farNormalFresnelPower: f32,
};
@group(0) @binding(0) var waterNormalTexture: texture_2d<f32>;
@group(0) @binding(1) var waterNormalTexture_sampler: sampler;
@group(0) @binding(2) var<storage, read_write> result: array<vec4<f32>>;
const material = Material(50.0, 100.0, 5.12, 35.0, 0.5, 0.30, 0.35, 0.25, 5.0);
${fresnelFn}
${waves3TapFn}
${detailFn}
@compute @workgroup_size(1) fn main(@builtin(global_invocation_id) id: vec3<u32>) {
  // 0: near (10 m), 1: transition boundary (50 m), 2: far (200 m), 3: grazing far (300 m)
  let depths = array<f32, 4>(10.0, 50.0, 200.0, 300.0);
  let foots = array<f32, 4>(0.02, 0.05, 0.20, 0.40);
  let f = foots[id.x];
  let derivs = WaterScreenDerivatives(vec2<f32>(f, 0.0), vec2<f32>(0.0, f), vec2<f32>(f, 0.0), vec2<f32>(0.0, f));
  let n = evaluateWaterTextureSurfaceNormalYUp(
    vec2<f32>(12.3, 45.6),
    depths[id.x],
    1.0,
    normalize(vec3<f32>(0.0, 0.5, 0.866)),
    derivs,
  );
  result[id.x] = vec4<f32>(n, length(n));
}`,
    });
    expect(
      (await module.getCompilationInfo()).messages
        .filter((message) => message.type === 'error')
        .map((message) => message.message),
    ).toEqual([]);
    const pipeline = await device.createComputePipelineAsync({
      layout: 'auto',
      compute: { module, entryPoint: 'main' },
    });
    const bindings = device.createBindGroup({
      layout: pipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: normalTex.createView() },
        { binding: 1, resource: sampler },
        { binding: 2, resource: { buffer: output } },
      ],
    });
    const encoder = device.createCommandEncoder();
    const pass = encoder.beginComputePass();
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, bindings);
    pass.dispatchWorkgroups(4);
    pass.end();
    encoder.copyBufferToBuffer(output, 0, readback, 0, 4 * 16);
    device.queue.submit([encoder.finish()]);
    await readback.mapAsync(GPUMapMode.READ);
    const v = new Float32Array(readback.getMappedRange());
    const tilt = (i: number) => Math.hypot(v[i * 4] ?? 0, v[i * 4 + 2] ?? 0);
    // Near (10m), transition boundary (50m, zero dead-flat ring), and far (200m / 300m) follow rg - 0.5 contract.
    const centeredMag = Math.hypot(204 / 255 - 0.5, 153 / 255 - 0.5);
    const expectedTiltFromStrength = (s: number) => {
      const m = centeredMag * s;
      return m / Math.hypot(m, 1);
    };
    const farFresnel = (1 - 0.5) ** 5 * (1 - 0.04) + 0.04;
    const farStrength = 0.25 + (0.35 - 0.25) * farFresnel;
    expect(tilt(0)).toBeCloseTo(expectedTiltFromStrength(0.3 * (1 - 0.35 * (10 / 50))), 4);
    expect(tilt(1)).toBeCloseTo(expectedTiltFromStrength(0.3 * 0.65), 4);
    expect(tilt(2)).toBeCloseTo(expectedTiltFromStrength(farStrength), 4);
    expect(tilt(3)).toBeCloseTo(expectedTiltFromStrength(farStrength), 4);
    for (let i = 0; i < 4; i++) {
      expect(v[i * 4 + 3]).toBeCloseTo(1.0, 4);
      expect(v[i * 4 + 1]).toBeGreaterThan(0.5);
    }
    expect(errors).toEqual([]);
    readback.unmap();
  } finally {
    normalTex.destroy();
    output.destroy();
    readback.destroy();
    device.destroy();
  }
});
