import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { WATER_CONTENT_TEXTURE_BINDINGS } from '../../../water/src/content';
import { createWaterMaterialAsset } from '../../../water/src/material-family';
import { compileSingleLayerWaterProgramSet } from '../../../water/src/render/slw-material-lowering';

const root = new URL('../', import.meta.url);
const underwater = readFileSync(
  new URL('../../../water/src/shaders/water-underwater.wgsl', import.meta.url),
  'utf8',
);
const oceanAsset = createWaterMaterialAsset({
  kind: 'ocean',
  textures: WATER_CONTENT_TEXTURE_BINDINGS,
});
const slwPrograms = compileSingleLayerWaterProgramSet({
  asset: oceanAsset,
  forwardExtras: false,
});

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

async function seedDepthTexture(
  device: GPUDevice,
  width: number,
  height: number,
  depths: Float32Array,
): Promise<GPUTexture> {
  const depthTex = device.createTexture({
    size: [width, height],
    format: 'depth32float',
    usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
  });
  const seedBuf = device.createBuffer({
    size: Math.max(16, depths.byteLength),
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
  });
  device.queue.writeBuffer(seedBuf, 0, depths);
  try {
    const mod = device.createShaderModule({
      code: `
@group(0) @binding(0) var<storage, read> depths: array<f32>;
@vertex fn vs(@builtin(vertex_index) idx: u32) -> @builtin(position) vec4<f32> {
  let p = array<vec2<f32>, 3>(vec2<f32>(-1.0, -1.0), vec2<f32>(3.0, -1.0), vec2<f32>(-1.0, 3.0));
  return vec4<f32>(p[idx], 0.0, 1.0);
}
@fragment fn fs(@builtin(position) pos: vec4<f32>) -> @builtin(frag_depth) f32 {
  let px = u32(pos.y) * ${width}u + u32(pos.x);
  return depths[px];
}`,
    });
    const pipe = await device.createRenderPipelineAsync({
      layout: 'auto',
      vertex: { module: mod, entryPoint: 'vs' },
      fragment: { module: mod, entryPoint: 'fs', targets: [] },
      depthStencil: {
        format: 'depth32float',
        depthWriteEnabled: true,
        depthCompare: 'always',
      },
    });
    const bg = device.createBindGroup({
      layout: pipe.getBindGroupLayout(0),
      entries: [{ binding: 0, resource: { buffer: seedBuf } }],
    });
    const enc = device.createCommandEncoder();
    const pass = enc.beginRenderPass({
      colorAttachments: [],
      depthStencilAttachment: {
        view: depthTex.createView(),
        depthClearValue: 0,
        depthLoadOp: 'clear',
        depthStoreOp: 'store',
      },
    });
    pass.setPipeline(pipe);
    pass.setBindGroup(0, bg);
    pass.draw(3);
    pass.end();
    device.queue.submit([enc.finish()]);
  } finally {
    seedBuf.destroy();
  }
  return depthTex;
}

async function dispatch(
  device: GPUDevice,
  code: string,
  entries: GPUBindGroupEntry[],
  count: number,
  vectors: number,
  constants?: Record<string, number>,
): Promise<Float32Array> {
  const size = count * vectors * 16;
  const output = device.createBuffer({
    size,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC,
  });
  const readback = device.createBuffer({
    size,
    usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST,
  });
  device.pushErrorScope('validation');
  try {
    const module = device.createShaderModule({ code });
    expect(
      (await module.getCompilationInfo()).messages.filter((message) => message.type === 'error'),
    ).toEqual([]);
    const pipeline = await device.createComputePipelineAsync({
      layout: 'auto',
      compute: { module, entryPoint: 'main', ...(constants === undefined ? {} : { constants }) },
    });
    const group = device.createBindGroup({
      layout: pipeline.getBindGroupLayout(0),
      entries: [...entries, { binding: 100, resource: { buffer: output } }],
    });
    const encoder = device.createCommandEncoder();
    const pass = encoder.beginComputePass();
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, group);
    pass.dispatchWorkgroups(count);
    pass.end();
    encoder.copyBufferToBuffer(output, 0, readback, 0, size);
    device.queue.submit([encoder.finish()]);
    await readback.mapAsync(GPUMapMode.READ);
    const values = new Float32Array(readback.getMappedRange()).slice();
    readback.unmap();
    return values;
  } finally {
    output.destroy();
    readback.destroy();
    expect((await device.popErrorScope())?.message).toBeUndefined();
  }
}

it('keeps authored waterline meniscus opacity while bounding its sphereMask coverage in water-underwater.wgsl', async () => {
  const meniscusStart = underwater.indexOf('  let bandColor = params.bandColorAndOpacity.xyz;');
  const meniscusEnd = underwater.indexOf('  let effectiveUnderwaterAlpha =', meniscusStart);
  expect(meniscusStart).toBeGreaterThan(0);
  expect(meniscusEnd).toBeGreaterThan(meniscusStart);
  const meniscusBlock = underwater.slice(meniscusStart, meniscusEnd);

  const adapter = await navigator.gpu.requestAdapter();
  if (!adapter) throw new Error('Waterline coverage requires a Dawn adapter');
  const device = await adapter.requestDevice();
  try {
    const samples = await dispatch(
      device,
      `
struct Params { bandColorAndOpacity: vec4f }
struct SurfaceSample { valid: bool }
@group(0) @binding(100) var<storage, read_write> output: array<vec4f>;
fn evalBandAlpha(submergedNearM: f32, wetRadiusM: f32, wetHardness: f32, inBandOpacity: f32, valid: bool) -> f32 {
  let params = Params(vec4f(0.08, 1.6, 2.4, inBandOpacity));
  let nearWorldPos = vec3f(0.0, -submergedNearM, 0.0);
  let waterSurfaceYM = 0.0;
  let bandWidthM = 0.01;
  let bandOffset = 0.5;
  let phase = 1.0;
  let preExposure = 1.0;
  let surfaceSample = SurfaceSample(valid);
${meniscusBlock}
  _ = meniscusColor;
  return bandAlpha;
}
@compute @workgroup_size(1) fn main() {
  output[0] = vec4f(
    evalBandAlpha(0.015, 0.01, 0.25, 1.0, true),
    evalBandAlpha(0.0, 0.01, 0.25, 1.0, true),
    evalBandAlpha(0.0, 0.01, 0.25, 0.0, true),
    evalBandAlpha(0.0, 0.01, 0.25, 0.25, true),
  );
  output[1] = vec4f(
    evalBandAlpha(0.0, 0.01, 0.25, 1.0, false),
    evalBandAlpha(0.005, 0.01, 0.0, 1.0, true),
    0.0,
    0.0,
  );
}`,
      [],
      1,
      2,
    );
    expect(samples[0]).toBe(0);
    expect(samples[1]).toBeCloseTo(1.0, 6);
    expect(samples[2]).toBe(0);
    expect(samples[3]).toBeCloseTo(0.25, 6);
    expect(samples[4]).toBe(0);
    expect(samples[5]).toBeCloseTo(0.5, 6);
  } finally {
    device.destroy();
  }
});

it('keeps Deferred SLW variants separate from Forward inline fog and encodes GBuffer water reflection/SSR flags only in Deferred', () => {
  expect(slwPrograms.forwardWgsl).not.toContain('COMPACT_WATER_FLAG_REFLECTIONS');
  expect(slwPrograms.forwardWgsl).not.toContain('encodeCompactWaterGBuffer');
  expect(slwPrograms.deferredCompactWgsl).toContain('COMPACT_WATER_FLAG_REFLECTIONS');
  expect(slwPrograms.deferredCompactWgsl).toContain('COMPACT_WATER_FLAG_SSR');
  expect(slwPrograms.deferredCompactWgsl).toContain('encodeCompactWaterGBuffer');
  expect(slwPrograms.deferredFullWgsl).toContain('encodeFullWaterGBufferNormal');
  expect(slwPrograms.deferredCompactTemporalWgsl).toContain('packSceneTemporalV1(');
});

it.each([
  false,
  true,
])('keeps both velocity axes and reserves clear velocity (extended=%s)', async (extended) => {
  const adapter = await navigator.gpu.requestAdapter();
  if (adapter === null) throw new Error('Dawn adapter unavailable');
  const device = await adapter.requestDevice();
  const temporal = readFileSync(new URL('scene-temporal.wgsl', root), 'utf8')
    .split('\n')
    .slice(1)
    .join('\n');
  try {
    const result = await dispatch(
      device,
      `
      ${temporal}
      @group(0) @binding(100) var<storage, read_write> output: array<vec4f>;
      @compute @workgroup_size(1) fn main(@builtin(global_invocation_id) id: vec3u) {
        let motion = array<vec2f, 4>(vec2f(0.0), vec2f(0.00013, -0.00035),
          vec2f(0.37, -0.52), vec2f(-8.0, 8.0))[id.x];
        let packed = encodeSceneVelocityWithDepth(vec4f(motion, 0.0, 1.0), vec4f(0.0, 0.0, 0.42, 1.0));
        let fallback = encodeSceneVelocityWithDepth(vec4f(motion, 0.0, 2.0), vec4f(0.0, 0.0, 0.42, 1.0));
        let raster = encodeSceneVelocityRaster(vec4f(motion, 0.0, 2.0), vec4f(0.0, 0.0, 0.42, 1.0));
        let expectedX = select(SCENE_VELOCITY_INVALID_MOTION, packed.x, sceneVelocityWithDepthOutput);
        let saturated = encodeSceneVelocity(vec2f(8.0, -8.0));
        output[id.x * 2u] = vec4f(decodeSceneVelocity(packed.x), f32(packed.x & 65535u), f32(packed.x >> 16u));
        output[id.x * 2u + 1u] = vec4f(f32(packed.x != 0u && packed.x != SCENE_VELOCITY_INVALID_MOTION),
          sceneVelocityPreviousDepth(packed.y), sceneVelocityReactive(packed.y),
          f32(fallback.x == packed.x && fallback.y == SCENE_VELOCITY_INVALID_DEPTH &&
            raster.x == expectedX && saturated != SCENE_VELOCITY_INVALID_MOTION));
      }
    `,
      [],
      4,
      2,
      extended ? { '64009': 1 } : undefined,
    );
    for (const [i, [x, y]] of [
      [0, 0],
      [0.00013, -0.00035],
      [0.37, -0.52],
    ].entries()) {
      expect(result[i * 8]).toBeCloseTo(x, 4);
      expect(result[i * 8 + 1]).toBeCloseTo(y, 4);
    }
    expect(Array.from(result.slice(2, 4))).toEqual([32767, 32767]);
    expect(Array.from(result.slice(26, 28))).toEqual([1, 0]);
    for (let i = 0; i < 4; i++) {
      expect(result[i * 8 + 4]).toBe(1);
      expect(result[i * 8 + 5]).toBeCloseTo(0.42, 6);
      expect(result[i * 8 + 6]).toBe(1);
      expect(result[i * 8 + 7]).toBe(1);
    }
  } finally {
    device.destroy();
  }
});

it('SLW temporal variants pack animated vs frozen clip motion and enforce minimum 0.25 reactive floor', async () => {
  const adapter = await navigator.gpu.requestAdapter();
  if (!adapter) throw new Error('Water temporal packing requires a Dawn adapter');
  const device = await adapter.requestDevice();
  const temporal = readFileSync(new URL('scene-temporal.wgsl', root), 'utf8').replace(
    /^#define_import_path[^\n]*\n/m,
    '',
  );
  expect(slwPrograms.deferredCompactTemporalWgsl).toContain('packSceneTemporalV1(');
  expect(slwPrograms.deferredCompactTemporalWgsl).toContain('in.sm_v3,');
  expect(slwPrograms.deferredCompactTemporalWgsl).toContain('in.sm_v4,');
  expect(slwPrograms.deferredCompactTemporalWgsl).toContain(
    'clamp(max((*sm).opa, 0.25), 0.0, 1.0)',
  );
  try {
    const values = await dispatch(
      device,
      `
${temporal}
@group(0) @binding(100) var<storage, read_write> result: array<vec4<f32>>;
@compute @workgroup_size(1) fn main(@builtin(global_invocation_id) id: vec3<u32>) {
  let proj = vec4<f32>(0.1, 100.0, 0.0, 0.0);
  let currClip = vec4<f32>(0.2, 0.1, 0.5, 1.0);
  let prevClip = select(currClip, vec4<f32>(0.15, 0.08, 0.5, 1.0), id.x == 0u);
  let opa = array<f32, 3>(0.0, 0.0, 0.75)[id.x];
  let reactive = clamp(max(opa, 0.25), 0.0, 1.0);
  result[id.x] = packSceneTemporalV1(currClip, prevClip, proj, reactive);
}`,
      [],
      3,
      1,
    );
    // Animated wave (id=0): non-zero motion vector, reactive floor = 0.25
    expect(Math.hypot(values[0] ?? 0, values[1] ?? 0)).toBeGreaterThan(0.01);
    expect(values[3]).toBeCloseTo(0.25, 6);
    // Frozen wave (id=1): zero motion vector, reactive floor = 0.25
    expect(values[4]).toBeCloseTo(0, 6);
    expect(values[5]).toBeCloseTo(0, 6);
    expect(values[7]).toBeCloseTo(0.25, 6);
    // Foam-covered water (id=2): reactive scales up with foam opacity (0.75)
    expect(values[11]).toBeCloseTo(0.75, 6);
  } finally {
    device.destroy();
  }
});

it.each([
  0, 0.03125, -0.03125,
])('SLW hit history uses unjittered coordinates and opaque-layer motion (jitter=%f)', async (jitterUv) => {
  const trace = readFileSync(new URL('ssr-trace.wgsl', root), 'utf8');
  const temporal = readFileSync(new URL('scene-temporal.wgsl', root), 'utf8').replace(
    /^#define_import_path[^\n]*\n/m,
    '',
  );
  const depth = readFileSync(new URL('depth-pyramid-sample.wgsl', root), 'utf8').replace(
    /^#define_import_path[^\n]*\n/m,
    '',
  );
  const adapter = await navigator.gpu.requestAdapter();
  if (!adapter) throw new Error('SLW hit history regression requires a Dawn adapter');
  const device = await adapter.requestDevice();
  const errors: string[] = [];
  device.addEventListener('uncapturederror', (event) => errors.push(event.error.message));
  const cases = [
    { depth: [100, 100, 110, 0], motion: [0.125, -0.0625, 1, 0], acceptsMotion: true },
    { depth: [2, 100, 110, 0], motion: [0.125, -0.0625, 1, 0], acceptsMotion: false },
    { depth: [100, 100, 110, 0], motion: [0.125, -0.0625, 0, 0], acceptsMotion: false },
    { depth: [-1, 100, 110, 0], motion: [0.125, -0.0625, 1, 0], acceptsMotion: false },
    { depth: [0.11, 0.11, 0.13, 0], motion: [0.125, -0.0625, 1, 0], acceptsMotion: true },
    { depth: [333.333, 333.333, 350, 0], motion: [0.125, -0.0625, 1, 0], acceptsMotion: true },
    { depth: [100.5, 100, 110, 0], motion: [0.125, -0.0625, 1, 0], acceptsMotion: false },
    { depth: [100, 0, 110, 0], motion: [0.125, -0.0625, 1, 0], acceptsMotion: false },
    { depth: [100, 100, 110, 0], motion: [Number.NaN, -0.0625, 1, 0], acceptsMotion: false },
  ];
  const samples = new Float32Array(cases.flatMap((sample) => [...sample.depth, ...sample.motion]));
  const sampleBuffer = device.createBuffer({
    size: samples.byteLength,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
  });
  const viewBuffer = device.createBuffer({
    size: 208,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  });
  const declarations = `
struct View {
  inverseViewProj: mat4x4<f32>, temporalCurrentViewProj: mat4x4<f32>,
  temporalPreviousViewProj: mat4x4<f32>, temporalProjection: vec4<f32>,
}
struct Sample { depths: vec4<f32>, motion: vec4<f32> }
@group(0) @binding(0) var<uniform> view: View;
fn rawDepth(distance: f32) -> f32 {
  if (distance <= 0.0) { return 0.0; }
  let near = view.temporalProjection.x;
  let far = view.temporalProjection.y;
  return select(near * (far - distance) / (distance * (far - near)),
    (far - distance) / (far - near), view.temporalProjection.z > 0.5);
}
`;
  try {
    device.queue.writeBuffer(sampleBuffer, 0, samples);
    for (const orthographic of [false, true]) {
      const near = 0.08;
      const far = 400;
      const projection = orthographic
        ? [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1 / (far - near), 0, 0, 0, far / (far - near), 1]
        : [
            1,
            0,
            0,
            0,
            0,
            1,
            0,
            0,
            0,
            0,
            near / (far - near),
            -1,
            0,
            0,
            (near * far) / (far - near),
            0,
          ];
      const inverse = orthographic
        ? [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, far - near, 0, 0, 0, -far, 1]
        : [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, (far - near) / (near * far), 0, 0, -1, 1 / far];
      const previous = [...projection];
      inverse[12] = -2 * jitterUv;
      inverse[13] = 2 * jitterUv;
      if (orthographic) {
        previous[12] = 0.125;
        previous[13] = -0.25;
      } else {
        previous[8] = -0.125;
        previous[9] = 0.25;
      }
      device.queue.writeBuffer(
        viewBuffer,
        0,
        new Float32Array([
          ...inverse,
          ...projection,
          ...previous,
          near,
          far,
          Number(orthographic),
          0,
        ]),
      );
      const sceneTemporal = device.createTexture({
        size: [cases.length, 1],
        format: 'rgba16float',
        usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
      });
      const sceneDepth = device.createTexture({
        size: [cases.length, 1],
        format: 'depth32float',
        usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
      });
      try {
        const module = device.createShaderModule({
          code: `
${declarations}
@group(0) @binding(1) var<storage, read> samples: array<Sample>;
@vertex fn vs_main(@builtin(vertex_index) index: u32) -> @builtin(position) vec4<f32> {
  let positions = array<vec2<f32>, 3>(vec2<f32>(-1.0, -1.0), vec2<f32>(3.0, -1.0), vec2<f32>(-1.0, 3.0));
  return vec4<f32>(positions[index], 0.0, 1.0);
}
struct Seed { @location(0) temporal: vec4<f32>, @builtin(frag_depth) depth: f32 }
@fragment fn fs_main(@builtin(position) pixel: vec4<f32>) -> Seed {
  let sample = samples[u32(pixel.x)];
  let packedDepth = select(log2(1.0 + max(sample.depths.x, 0.0)), -1.0, sample.depths.x < 0.0);
  return Seed(vec4<f32>(sample.motion.xy, packedDepth, select(2.0, 0.0, sample.motion.z > 0.5)), rawDepth(sample.depths.y));
}`,
        });
        const pipeline = await device.createRenderPipelineAsync({
          layout: 'auto',
          vertex: { module, entryPoint: 'vs_main' },
          fragment: { module, entryPoint: 'fs_main', targets: [{ format: 'rgba16float' }] },
          depthStencil: { format: 'depth32float', depthCompare: 'always', depthWriteEnabled: true },
        });
        const bindings = device.createBindGroup({
          layout: pipeline.getBindGroupLayout(0),
          entries: [
            { binding: 0, resource: { buffer: viewBuffer } },
            { binding: 1, resource: { buffer: sampleBuffer } },
          ],
        });
        const encoder = device.createCommandEncoder();
        const pass = encoder.beginRenderPass({
          colorAttachments: [
            {
              view: sceneTemporal.createView(),
              loadOp: 'clear',
              storeOp: 'store',
              clearValue: [0, 0, -1, 1],
            },
          ],
          depthStencilAttachment: {
            view: sceneDepth.createView(),
            depthClearValue: 0,
            depthLoadOp: 'clear',
            depthStoreOp: 'store',
          },
        });
        pass.setPipeline(pipeline);
        pass.setBindGroup(0, bindings);
        pass.draw(3);
        pass.end();
        device.queue.submit([encoder.finish()]);
        const result = await dispatch(
          device,
          `
${declarations}
${temporal}
${depth}
struct SsrRayHit { found: bool, uv: vec2<f32>, depth: f32 }
@group(0) @binding(1) var sceneTemporal: texture_2d<f32>;
@group(0) @binding(2) var sceneDepth: texture_depth_2d;
@group(0) @binding(3) var<storage, read> samples: array<Sample>;
@group(0) @binding(100) var<storage, read_write> result: array<vec4<f32>>;
${functionSource(trace, 'isFinite')}
${functionSource(trace, 'reconstructWorldPosition')}
${functionSource(trace, 'ssrPreviousHitUv')}
fn ssrClipUv(clip: vec4f) -> vec2f {
  return clip.xy / clip.w * vec2f(0.5, -0.5) + 0.5;
}
@compute @workgroup_size(1) fn main(@builtin(global_invocation_id) id: vec3<u32>) {
  let uv = vec2<f32>((f32(id.x) + 0.5) / f32(arrayLength(&samples)), 0.5);
  let hit = SsrRayHit(true, uv, rawDepth(samples[id.x].depths.z));
  result[id.x] = vec4<f32>(ssrPreviousHitUv(hit, vec2<i32>(i32(id.x), 0)), textureLoad(sceneDepth, vec2<i32>(i32(id.x), 0), 0), 1.0);
}`,
          [
            { binding: 0, resource: { buffer: viewBuffer } },
            { binding: 1, resource: sceneTemporal.createView() },
            { binding: 2, resource: sceneDepth.createView() },
            { binding: 3, resource: { buffer: sampleBuffer } },
          ],
          cases.length,
          1,
        );
        for (const [index, sample] of cases.entries()) {
          const uv = (index + 0.5) / cases.length;
          expect(result[index * 4], `orthographic=${orthographic}, case=${index}, x`).toBeCloseTo(
            uv - jitterUv + (sample.acceptsMotion ? -0.125 : 0.0625),
            5,
          );
          expect(
            result[index * 4 + 1],
            `orthographic=${orthographic}, case=${index}, y`,
          ).toBeCloseTo(0.5 - jitterUv + (sample.acceptsMotion ? 0.0625 : 0.125), 5);
        }
      } finally {
        sceneTemporal.destroy();
        sceneDepth.destroy();
      }
    }
    expect(errors).toEqual([]);
  } finally {
    sampleBuffer.destroy();
    viewBuffer.destroy();
    device.destroy();
  }
});

it('SLW sky diffuse irradiance and 6-axis distant sky scattered luminance resolve SH/IBL, probe blend, DynamicGi GI, and dark-night zeroing', async () => {
  const adapter = await navigator.gpu.requestAdapter();
  if (!adapter) throw new Error('Water sky irradiance regression requires Dawn');
  const device = await adapter.requestDevice();

  const cube = device.createTexture({
    size: [1, 1, 6],
    format: 'rgba8unorm',
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
  });
  // 6 cubemap faces with distinct RGB values
  const facePixels = new Uint8Array([
    255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 255, 255, 255, 0, 255, 0, 255, 255, 255, 255, 0, 255,
    255,
  ]);
  for (let face = 0; face < 6; face++) {
    device.queue.writeTexture(
      { texture: cube, origin: [0, 0, face] },
      facePixels.subarray(face * 4, face * 4 + 4),
      { bytesPerRow: 4 },
      [1, 1, 1],
    );
  }

  try {
    const code = `
struct ViewUniform {
  env_meta: vec4<f32>,
  env_rotation: vec4<f32>,
  env_sky_sh: array<vec4<f32>, 7>,
}
struct MatUniform { normal_extra: vec4<f32> }
var<private> u_view: ViewUniform;
var<private> u_mat: MatUniform;
@group(0) @binding(1) var t_env_cube: texture_cube<f32>;
@group(0) @binding(2) var s_env_cube: sampler;
@group(0) @binding(100) var<storage, read_write> result: array<vec4<f32>>;
${functionSource(slwPrograms.forwardWgsl, 'slwEvalEnvIrradianceRot')}
${functionSource(slwPrograms.forwardWgsl, 'slwRotateEnvAxis')}
${functionSource(slwPrograms.forwardWgsl, 'slwDistantSkyScatteredLuminance')}
${functionSource(slwPrograms.forwardWgsl, 'slwResolveSkyDiffuseIrradiance')}
@compute @workgroup_size(1) fn main(@builtin(global_invocation_id) id: vec3<u32>) {
  u_mat.normal_extra = vec4<f32>(0.0, 0.0, 1.0, 0.0);
  u_view.env_rotation = vec4<f32>(0.0, 0.0, 0.0, 1.0);
  for (var i = 0u; i < 7u; i++) { u_view.env_sky_sh[i] = vec4<f32>(0.0); }

  if (id.x == 0u) {
    // Pitch-black night: no IBL and no Sky SH -> zero unlit foam luminance & fallback baseHemiRaw
    u_view.env_meta = vec4<f32>(0.0);
    let skyLum = slwDistantSkyScatteredLuminance();
    let diff = slwResolveSkyDiffuseIrradiance(vec3<f32>(0.0, 1.0, 0.0), false, vec3<f32>(0.02, 0.03, 0.04), vec3<f32>(0.5), 0.5, vec4<f32>(0.9, 0.8, 0.7, 1.0));
    result[0] = vec4<f32>(skyLum, 0.0);
    result[1] = vec4<f32>(diff, 0.0);
    return;
  }
  if (id.x == 1u) {
    // Constant SH sky (w_const = [0.6, 0.9, 1.2], flag = 1) with envScale = 2.0
    u_view.env_meta = vec4<f32>(2.0, 0.0, 0.0, 0.0);
    u_view.env_sky_sh[0] = vec4<f32>(0.0, 0.0, 0.0, 0.6);
    u_view.env_sky_sh[1] = vec4<f32>(0.0, 0.0, 0.0, 0.9);
    u_view.env_sky_sh[2] = vec4<f32>(0.0, 0.0, 0.0, 1.2);
    u_view.env_sky_sh[6] = vec4<f32>(0.0, 0.0, 0.0, 1.0);
    let skyLum = slwDistantSkyScatteredLuminance();
    let diff = slwResolveSkyDiffuseIrradiance(vec3<f32>(0.0, 1.0, 0.0), true, vec3<f32>(0.0), vec3<f32>(1.0, 1.0, 1.0), 0.25, vec4<f32>(2.0, 2.0, 2.0, 0.5));
    result[2] = vec4<f32>(skyLum, 0.0);
    result[3] = vec4<f32>(diff, 0.0);
    return;
  }
  // Cubemap IBL fallback (no SH): 6-axis mean * (1.0 / PI)
  u_view.env_meta = vec4<f32>(1.0, 0.0, 0.0, 0.0);
  let skyLum = slwDistantSkyScatteredLuminance();
  let diff = slwResolveSkyDiffuseIrradiance(vec3<f32>(0.0, 1.0, 0.0), true, vec3<f32>(0.0), vec3<f32>(0.0), 0.0, vec4<f32>(0.0));
  result[4] = vec4<f32>(skyLum, 0.0);
  result[5] = vec4<f32>(diff, 0.0);
}`;
    const actual = await dispatch(
      device,
      code,
      [
        { binding: 1, resource: cube.createView({ dimension: 'cube' }) },
        {
          binding: 2,
          resource: device.createSampler({ minFilter: 'linear', magFilter: 'linear' }),
        },
      ],
      3,
      2,
    );
    // id=0: pitch-black night
    expect(Array.from(actual.subarray(0, 3))).toEqual([0, 0, 0]);
    expect(actual[4]).toBeCloseTo(0.02, 6);
    expect(actual[5]).toBeCloseTo(0.03, 6);
    expect(actual[6]).toBeCloseTo(0.04, 6);

    // id=1: constant SH radiance [0.6, 0.9, 1.2], scale = 2.0 -> skyLum = [0.6, 0.9, 1.2] * 2.0 (no double 1/PI)
    expect(actual[8]).toBeCloseTo(0.6 * 2, 5);
    expect(actual[9]).toBeCloseTo(0.9 * 2, 5);
    expect(actual[10]).toBeCloseTo(1.2 * 2, 5);
    // probe blend 0.25 with [1,1,1], then DynamicGi GI blend 0.5 with [2,2,2]
    for (const [axis, shVal] of [0.6, 0.9, 1.2].entries()) {
      const envIrr = shVal * 2 * 0.75 + 1.0 * 0.25;
      const finalIrr = envIrr * 0.5 + 2.0 * 0.5;
      expect(actual[12 + axis]).toBeCloseTo(finalIrr, 5);
    }

    // id=2: 6 cubemap faces sum = [3, 3, 3] -> mean radiance = [0.5, 0.5, 0.5], +Y face = [0, 0, 1]
    expect(actual[16]).toBeCloseTo(0.5, 4);
    expect(actual[17]).toBeCloseTo(0.5, 4);
    expect(actual[18]).toBeCloseTo(0.5, 4);
    expect(actual[20]).toBeCloseTo(0, 4);
    expect(actual[21]).toBeCloseTo(0, 4);
    expect(actual[22]).toBeCloseTo(1, 4);
  } finally {
    cube.destroy();
    device.destroy();
  }
});

it('SLW applies 0.5/256 Gather UV bias and linear scene-depth bilateral weights to color and depth', async () => {
  const samplingStart = slwPrograms.forwardWgsl.indexOf('struct WaterSceneSample');
  const samplingEnd = slwPrograms.forwardWgsl.indexOf('const SLW_FOUR_PI', samplingStart);
  expect(samplingStart).toBeGreaterThan(0);
  expect(samplingEnd).toBeGreaterThan(samplingStart);
  const sampling = slwPrograms.forwardWgsl.slice(samplingStart, samplingEnd);

  const nearM = 0.1;
  const farM = 100.0;
  const code = `
@group(0) @binding(1) var slwOpaqueRawDepthTexture: texture_depth_2d;
@group(0) @binding(2) var t_scene_backdrop: texture_2d<f32>;
@group(0) @binding(100) var<storage, read_write> result: array<vec4<f32>>;
${sampling}
@compute @workgroup_size(1) fn main(@builtin(global_invocation_id) id: vec3<u32>) {
  let projection = vec4<f32>(${nearM}, ${farM}, 0.0, 0.0);
  let position = vec2<f32>(1.5, 1.5);
  let waterSurfaceDepthM = waterConvertFromDeviceZ(0.7, projection);
  let original = waterSceneSample(position);
  let offsets = array<vec2<f32>, 4>(
    vec2<f32>(0.0), vec2<f32>(0.25, 0.75), vec2<f32>(1.25, 0.75), vec2<f32>(1.0, 0.0));
  let behind = waterRefractedSceneSampleBilateralInRect(
    original, position, waterSurfaceDepthM, 0.0, offsets[id.x],
    projection, vec2<f32>(0.0), vec2<f32>(4.0, 4.0));
  result[id.x * 2u] = vec4<f32>(behind.color, behind.rawDepth);
  result[id.x * 2u + 1u] = vec4<f32>(behind.uv, 0.0, 0.0);
}`;
  const adapter = await navigator.gpu.requestAdapter();
  if (!adapter) throw new Error('Water gather regression requires Dawn');
  const device = await adapter.requestDevice();
  const depths = new Float32Array(16);
  const pixels = new Float32Array(64);
  for (let y = 0; y < 4; y++)
    for (let x = 0; x < 4; x++) {
      depths[y * 4 + x] = x === 3 ? 0.9 : 0.18 + x * 0.04 + y * 0.08;
      pixels.set([x, y, x + y, 1], (y * 4 + x) * 4);
    }
  const depth = await seedDepthTexture(device, 4, 4, depths);
  const backdrop = device.createTexture({
    size: [4, 4],
    format: 'rgba32float',
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
  });
  device.queue.writeTexture({ texture: backdrop }, pixels, { bytesPerRow: 64 }, [4, 4]);
  const convertFromDeviceZ = (z: number) => nearM / (z + (1 - z) * (nearM / farM));
  const convertToDeviceZ = (d: number) => (nearM / d - nearM / farM) / (1 - nearM / farM);
  const waterSurfaceDepthM = convertFromDeviceZ(0.7);
  const evaluateExpected = (ox: number, oy: number) => {
    if (Math.abs(ox) <= 1e-5 && Math.abs(oy) <= 1e-5) {
      return [1, 1, 2, depths[5] ?? 0, 0.375, 0.375];
    }
    const dx = Math.min(3.45, Math.max(0.55, 1.5 + ox));
    const dy = Math.min(3.45, Math.max(0.55, 1.5 + oy));
    const px = dx + 0.5 / 256 - 0.5;
    const py = dy + 0.5 / 256 - 0.5;
    const fx = Math.floor(px);
    const fy = Math.floor(py);
    const tx = px - fx;
    const ty = py - fy;
    let r = 0;
    let g = 0;
    let b = 0;
    let sceneDepthSum = 0;
    let ux = 0;
    let uy = 0;
    let wSum = 0;
    for (let y = 0; y < 2; y++) {
      for (let x = 0; x < 2; x++) {
        const cx = Math.min(3, Math.max(0, fx + x));
        const cy = Math.min(3, Math.max(0, fy + y));
        const tapZ = depths[cy * 4 + cx] ?? 0;
        const tapSceneDepth = convertFromDeviceZ(tapZ);
        const bw = (x === 1 ? tx : 1 - tx) * (y === 1 ? ty : 1 - ty);
        if (tapSceneDepth >= waterSurfaceDepthM) {
          wSum += bw;
          sceneDepthSum += tapSceneDepth * bw;
          r += cx * bw;
          g += cy * bw;
          b += (cx + cy) * bw;
          ux += (cx + 0.5) * bw;
          uy += (cy + 0.5) * bw;
        }
      }
    }
    return [
      r / wSum,
      g / wSum,
      b / wSum,
      convertToDeviceZ(sceneDepthSum / wSum),
      ux / wSum / 4,
      uy / wSum / 4,
    ];
  };
  try {
    const actual = await dispatch(
      device,
      code,
      [
        { binding: 1, resource: depth.createView() },
        { binding: 2, resource: backdrop.createView() },
      ],
      4,
      2,
    );
    const expected = [
      { label: 'zero offset', values: evaluateExpected(0, 0) },
      { label: 'four submerged taps', values: evaluateExpected(0.25, 0.75) },
      {
        label: 'foreground tap bilaterally culled and normalized',
        values: evaluateExpected(1.25, 0.75),
      },
      {
        label: 'Gather boundary biased by 0.5/256 with foreground tap culled',
        values: evaluateExpected(1.0, 0.0),
      },
    ];
    for (const [sample, { label, values }] of expected.entries())
      for (const [lane, value] of values.entries())
        expect.soft(actual[sample * 8 + lane], `${label}/${lane}`).toBeCloseTo(value, 5);
  } finally {
    depth.destroy();
    backdrop.destroy();
    device.destroy();
  }
});
