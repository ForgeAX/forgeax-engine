import { expect, it } from 'vitest';
import { WATER_CONTENT_TEXTURE_BINDINGS } from '../../../water/src/content';
import { createWaterMaterialAsset } from '../../../water/src/material-family';
import { compileSingleLayerWaterProgramSet } from '../../../water/src/render/slw-material-lowering';
import {
  WATER_REFLECTION_COMPOSITE_WGSL,
  WATER_SSR_TRACE_COMPACT_TILED_WGSL,
  WATER_SSR_TRACE_FULL_TILED_WGSL,
  WATER_TILE_CLASSIFY_WGSL,
} from '../embedded-wgsl.js';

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

it('SLW transports the selected scene through independent view and vertical light paths via slwVolumeLuminance', async () => {
  expect(slwPrograms.forwardWgsl).toContain('const SLW_CAMERA_IS_UNDERWATER: bool = false;');
  const volumeFn = functionSource(slwPrograms.forwardWgsl, 'slwVolumeLuminance');
  const adapter = await navigator.gpu.requestAdapter();
  if (!adapter) throw new Error('Water transport regression requires Dawn');
  const device = await adapter.requestDevice();
  const errors: string[] = [];
  device.addEventListener('uncapturederror', (event) => errors.push(event.error.message));
  const output = device.createBuffer({
    size: 64,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC,
  });
  const readback = device.createBuffer({
    size: 64,
    usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST,
  });
  try {
    const module = device.createShaderModule({
      code: `
struct ViewUniform {
  inv_view_proj: mat4x4<f32>,
  camera_pos_exposure: vec4<f32>,
}
struct SingleLayerWaterSurfaceData {
  scattering: vec3<f32>,
  absorption: vec3<f32>,
  colorScaleBehindWater: vec3<f32>,
}
struct WaterSceneSample {
  color: vec3<f32>,
  rawDepth: f32,
  uv: vec2<f32>,
}
var<private> u_view: ViewUniform;
@group(0) @binding(0) var<storage, read_write> result: array<vec4<f32>>;
${volumeFn}
@compute @workgroup_size(1) fn main(@builtin(global_invocation_id) id: vec3<u32>) {
  let orthographic = id.x >= 2u;
  let exposure = select(1.0, 2.0, id.x % 2u == 1u);
  let a = 0.1 / 99.9;
  let b = 10.0 / 99.9;
  u_view.inv_view_proj = mat4x4<f32>(
    vec4<f32>(1.0, 0.0, 0.0, 0.0),
    vec4<f32>(0.0, 1.0, 0.0, 0.0),
    vec4<f32>(0.0, 5.0 / b, 0.0, 1.0 / b),
    vec4<f32>(0.0, 5.0 * a / b, -1.0, a / b),
  );
  if (orthographic) {
    u_view.inv_view_proj = mat4x4<f32>(
      vec4<f32>(1.0, 0.0, 0.0, 0.0),
      vec4<f32>(0.0, 1.0, 0.0, 0.0),
      vec4<f32>(0.0, 0.0, 99.9, 0.0),
      vec4<f32>(0.0, 5.0, -100.0, 1.0),
    );
  }
  u_view.camera_pos_exposure = vec4<f32>(0.0, 10.0, 0.0, exposure);
  let surf = SingleLayerWaterSurfaceData(
    vec3<f32>(0.05),
    vec3<f32>(1.25, 0.083333, 0.035714),
    vec3<f32>(0.8, 0.9, 1.0),
  );
  let behindDepthM = 8.0;
  let surfaceDepthM = 2.0;
  let vDepthM = behindDepthM - surfaceDepthM;
  let rawDepth = select(
    (100.0 - behindDepthM) / 99.9 * 0.1 / behindDepthM,
    (100.0 - behindDepthM) / 99.9,
    orthographic,
  );
  let refr = WaterSceneSample(vec3<f32>(2.0, 3.0, 4.0) * exposure, rawDepth, vec2<f32>(0.25, 0.625));
  let eBrdf = vec3<f32>(0.15);
  let ambIrr = vec3<f32>(0.4, 0.8, 1.2);
  let vDir = vec3<f32>(0.1, 0.2, 0.3);
  let lum = slwVolumeLuminance(
    surf,
    refr,
    vec3<f32>(0.0, 6.0, 0.0),
    vDepthM,
    vec4<f32>(0.0, 0.0, 8.0, 8.0),
    vec2<f32>(8.0, 8.0),
    ambIrr,
    vDir,
    eBrdf,
  );
  result[id.x] = vec4<f32>(lum, 1.0);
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
      entries: [{ binding: 0, resource: { buffer: output } }],
    });
    const encoder = device.createCommandEncoder();
    const pass = encoder.beginComputePass();
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, bindings);
    pass.dispatchWorkgroups(4);
    pass.end();
    encoder.copyBufferToBuffer(output, 0, readback, 0, 64);
    device.queue.submit([encoder.finish()]);
    await readback.mapAsync(GPUMapMode.READ);
    const actual = new Float32Array(readback.getMappedRange());
    for (let sample = 0; sample < 4; sample++) {
      // Unprojected bw.y = 3.0 in perspective (vertical depth = 6 - 3 = 3m) and 4.75 in orthographic (vertical depth = 6 - 4.75 = 1.25m)
      const verticalDepthM = sample >= 2 ? 1.25 : 3.0;
      const vDepthM = 6.0;
      for (let ch = 0; ch < 3; ch++) {
        const scatt = 0.05;
        const ext = [1.3, 0.133333, 0.085714][ch] ?? 0;
        const trans = Math.exp(-ext * vDepthM);
        const sScatt = Math.min(1, Math.max(0, (scatt * (1 - trans)) / ext));
        const bLum = ([2, 3, 4][ch] ?? 0) * Math.exp(-verticalDepthM * ext);
        const cscale = [0.8, 0.9, 1.0][ch] ?? 1;
        const amb = ([0.4, 0.8, 1.2][ch] ?? 0) * 0.25 + ([0.1, 0.2, 0.3][ch] ?? 0);
        const expected = (amb * sScatt + trans * (bLum * cscale)) * (1 - 0.15);
        expect.soft(actual[sample * 4 + ch], `sample ${sample}/${ch}`).toBeCloseTo(expected, 5);
      }
    }
    expect(errors).toEqual([]);
    readback.unmap();
  } finally {
    output.destroy();
    readback.destroy();
    device.destroy();
  }
});

it('rejects foreground taps in linear scene depth with slope tolerance and falls back when WeightsSum <= 1e-5', async () => {
  const samplingStart = slwPrograms.forwardWgsl.indexOf('struct WaterSceneSample');
  const samplingEnd = slwPrograms.forwardWgsl.indexOf('const SLW_FOUR_PI', samplingStart);
  const sampling = slwPrograms.forwardWgsl.slice(samplingStart, samplingEnd);
  const adapter = await navigator.gpu.requestAdapter();
  if (!adapter) throw new Error('Water refraction regression requires Dawn');
  const device = await adapter.requestDevice();
  const size = [4, 2] as const;
  const nearM = 0.1;
  const farM = 100.0;
  const convertFromDeviceZ = (z: number) => nearM / (z + (1 - z) * (nearM / farM));
  const convertToDeviceZ = (d: number) => (nearM / d - nearM / farM) / (1 - nearM / farM);
  const depthRow = [0, 0.2, 0.26, 0.27];
  const depthData = new Float32Array([...depthRow, ...depthRow]);
  const colorRows = [
    [0, 0, 1],
    [0, 1, 0],
    [1, 0, 0],
    [1, 1, 0],
  ];
  const depth = await seedDepthTexture(device, size[0], size[1], depthData);
  const color = device.createTexture({
    size,
    format: 'rgba8unorm',
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
  });
  const byteLength = 6 * 2 * 4 * Float32Array.BYTES_PER_ELEMENT;
  const output = device.createBuffer({
    size: byteLength,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC,
  });
  const readback = device.createBuffer({
    size: byteLength,
    usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST,
  });
  try {
    const pixels = new Uint8Array([
      0, 0, 255, 255, 0, 255, 0, 255, 255, 0, 0, 255, 255, 255, 0, 255,
    ]);
    device.queue.writeTexture(
      { texture: color },
      new Uint8Array([...pixels, ...pixels]),
      { bytesPerRow: 16 },
      size,
    );
    const module = device.createShaderModule({
      code: `
@group(0) @binding(0) var slwOpaqueRawDepthTexture: texture_depth_2d;
@group(0) @binding(1) var t_scene_backdrop: texture_2d<f32>;
@group(0) @binding(2) var<storage, read_write> results: array<vec4<f32>>;
${sampling}

@compute @workgroup_size(1) fn main(@builtin(global_invocation_id) id: vec3<u32>) {
  let projection = vec4<f32>(${nearM}, ${farM}, 0.0, 0.0);
  let originX = select(1.5, 0.5, id.x == 0u);
  let position = vec2<f32>(originX, 0.5);
  let waterSurfaceDepthM = waterConvertFromDeviceZ(0.24, projection);
  let offsets = array<vec2<f32>, 6>(
    vec2<f32>(-0.25, 0.0), vec2<f32>(1.5, 0.25), vec2<f32>(1.5, 0.25),
    vec2<f32>(-0.25, 0.0), vec2<f32>(2.5, 0.0), vec2<f32>(0.0));
  let slopeToleranceM = select(0.06, 0.01, id.x == 2u);
  let orig = waterSceneSample(position);
  let sample = waterRefractedSceneSampleBilateralInRect(
    orig, position, waterSurfaceDepthM, slopeToleranceM, offsets[id.x],
    projection, vec2<f32>(0.0), vec2<f32>(4.0, 2.0));
  results[id.x * 2u] = vec4<f32>(sample.color, sample.rawDepth);
  results[id.x * 2u + 1u] = vec4<f32>(sample.uv, 0.0, 0.0);
}
`,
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
        { binding: 0, resource: depth.createView() },
        { binding: 1, resource: color.createView() },
        { binding: 2, resource: { buffer: output } },
      ],
    });
    const encoder = device.createCommandEncoder();
    const pass = encoder.beginComputePass();
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, bindings);
    pass.dispatchWorkgroups(6);
    pass.end();
    encoder.copyBufferToBuffer(output, 0, readback, 0, byteLength);
    device.queue.submit([encoder.finish()]);
    await readback.mapAsync(GPUMapMode.READ);
    const actual = new Float32Array(readback.getMappedRange());
    const waterSurfaceDepthM = convertFromDeviceZ(0.24);
    const evaluateRef = (originX: number, ox: number, oy: number, tolM: number) => {
      const origCol = Math.floor(Math.min(3.45, Math.max(0.55, originX)));
      const origColor = colorRows[origCol] ?? [0, 0, 0];
      const origSample = [
        origColor[0] ?? 0,
        origColor[1] ?? 0,
        origColor[2] ?? 0,
        depthRow[origCol] ?? 0,
        (origCol + 0.5) / 4,
        0.25,
      ];
      if (Math.abs(ox) <= 1e-5 && Math.abs(oy) <= 1e-5) return origSample;
      const dx = Math.min(3.45, Math.max(0.55, originX + ox));
      const dy = Math.min(1.45, Math.max(0.55, 0.5 + oy));
      const px = dx + 0.5 / 256 - 0.5;
      const py = dy + 0.5 / 256 - 0.5;
      const fx = Math.floor(px);
      const fy = Math.floor(py);
      const tx = px - fx;
      const ty = py - fy;
      let r = 0;
      let g = 0;
      let b = 0;
      let sceneSum = 0;
      let ux = 0;
      let uy = 0;
      let wSum = 0;
      for (let y = 0; y < 2; y++) {
        for (let x = 0; x < 2; x++) {
          const cx = Math.min(3, Math.max(0, fx + x));
          const cy = Math.min(1, Math.max(0, fy + y));
          const tapZ = depthRow[cx] ?? 0;
          const tapScene = convertFromDeviceZ(tapZ);
          const bw = (x === 1 ? tx : 1 - tx) * (y === 1 ? ty : 1 - ty);
          if (tapScene + tolM >= waterSurfaceDepthM) {
            const c = colorRows[cx] ?? [0, 0, 0];
            wSum += bw;
            sceneSum += tapScene * bw;
            r += (c[0] ?? 0) * bw;
            g += (c[1] ?? 0) * bw;
            b += (c[2] ?? 0) * bw;
            ux += (cx + 0.5) * bw;
            uy += (cy + 0.5) * bw;
          }
        }
      }
      if (wSum <= 1e-5) return origSample;
      return [
        r / wSum,
        g / wSum,
        b / wSum,
        convertToDeviceZ(sceneSum / wSum),
        ux / wSum / 4,
        uy / wSum / 2,
      ];
    };
    const samples = [
      { label: 'clear sky source accepted as far plane', value: evaluateRef(0.5, -0.25, 0, 0.06) },
      {
        label: 'taps within linear slopeToleranceM accepted',
        value: evaluateRef(1.5, 1.5, 0.25, 0.06),
      },
      {
        label: 'foreground hit outside linear slopeToleranceM falls back to original',
        value: evaluateRef(1.5, 1.5, 0.25, 0.01),
      },
      {
        label: 'mixed clear sky and submerged taps integrated in linear depth',
        value: evaluateRef(1.5, -0.25, 0, 0.06),
      },
      {
        label: 'viewport edge 0.55px guard band + 0.5/256 bias',
        value: evaluateRef(1.5, 2.5, 0, 0.06),
      },
      { label: 'zero offset', value: evaluateRef(1.5, 0, 0, 0.06) },
    ];
    for (const [index, sample] of samples.entries()) {
      for (const [channel, expected] of sample.value.entries()) {
        expect.soft(actual[index * 8 + channel], sample.label).toBeCloseTo(expected, 5);
      }
    }
    readback.unmap();
  } finally {
    readback.destroy();
    output.destroy();
    color.destroy();
    depth.destroy();
    device.destroy();
  }
});

it('locks TIR DirLightPhaseValue = 0.0 beyond critical angle (UE 5.8 SingleLayerWaterShading.ush:186-198)', async () => {
  expect(slwPrograms.forwardWgsl).toContain(
    'let _slw_rray = slwWaterRefract(v, n, 1.0 / max(_slw_ior, 1.0001));',
  );
  const schlickFn = functionSource(slwPrograms.forwardWgsl, 'slwSchlickPhase');
  const refractFn = functionSource(slwPrograms.forwardWgsl, 'slwWaterRefract');
  const phaseFn = functionSource(slwPrograms.forwardWgsl, 'slwEvaluateLightPhase');

  const adapter = await navigator.gpu.requestAdapter();
  if (!adapter) throw new Error('TIR verification requires Dawn');
  const device = await adapter.requestDevice();
  const outBuf = device.createBuffer({
    size: 16,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC,
  });
  const readBuf = device.createBuffer({
    size: 16,
    usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST,
  });
  try {
    const module = device.createShaderModule({
      code: `
const SLW_FOUR_PI: f32 = 12.566370614359172;
${schlickFn}
${refractFn}
${phaseFn}
@group(0) @binding(0) var<storage, read_write> outPhase: array<f32>;
@compute @workgroup_size(2) fn main(@builtin(global_invocation_id) id: vec3<u32>) {
  let phaseG = 0.35;
  let toLightDir = vec3<f32>(0.0, 1.0, 0.0); // opposite of downward sun lightDir (0, -1, 0)
  let eta = select(1.0 / 1.333, 1.333, id.x == 1u);
  let normal = select(vec3<f32>(0.0, 1.0, 0.0), vec3<f32>(0.0, -1.0, 0.0), id.x == 1u);
  let viewDir = select(
    vec3<f32>(0.0, 1.0, 0.0),
    normalize(vec3<f32>(0.8660254, -0.5, 0.0)),
    id.x == 1u,
  );
  let rray = slwWaterRefract(viewDir, normal, eta);
  outPhase[id.x] = slwEvaluateLightPhase(rray.w > 0.5, rray.xyz, toLightDir, phaseG);
}
`,
    });
    expect((await module.getCompilationInfo()).messages.filter((m) => m.type === 'error')).toEqual(
      [],
    );
    const pipeline = await device.createComputePipelineAsync({
      layout: 'auto',
      compute: { module, entryPoint: 'main' },
    });
    const bg = device.createBindGroup({
      layout: pipeline.getBindGroupLayout(0),
      entries: [{ binding: 0, resource: { buffer: outBuf } }],
    });
    const enc = device.createCommandEncoder();
    const pass = enc.beginComputePass();
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, bg);
    pass.dispatchWorkgroups(1);
    pass.end();
    enc.copyBufferToBuffer(outBuf, 0, readBuf, 0, 16);
    device.queue.submit([enc.finish()]);
    await readBuf.mapAsync(GPUMapMode.READ);
    const phases = new Float32Array(readBuf.getMappedRange());
    const k = 1.55 * 0.35 - 0.55 * 0.35 ** 3;
    // viewDir = (0,1,0), normal = (0,1,0) -> refracted rayDir = (0,-1,0), dot(-toLightDir, rayDir) = +1.0
    const expectedSubCriticalPhase = (1 - k * k) / (4 * Math.PI * (1 + k) ** 2);
    expect(phases[0]).toBeCloseTo(expectedSubCriticalPhase, 5);
    expect(phases[1]).toBe(0.0);
    readBuf.unmap();
  } finally {
    outBuf.destroy();
    readBuf.destroy();
    device.destroy();
  }
});

it('executes Deferred SLW Water GBuffer -> 8x8 Tile Classify -> Indirect HZB Water SSR -> Reflection Composite (Compact & Full, Above & Underwater) on Dawn GPU', async () => {
  const adapter = await navigator.gpu.requestAdapter();
  if (!adapter) throw new Error('Deferred SLW pipeline test requires Dawn');
  const device = await adapter.requestDevice();
  const errors: string[] = [];
  device.addEventListener('uncapturederror', (event) => errors.push(event.error.message));

  const width = 16;
  const height = 16;
  const nearM = 0.1;
  const farM = 100.0;
  const deviceZFromDepth = (d: number) => (nearM / d - nearM / farM) / (1 - nearM / farM);

  // Compile all authoritative SLW WGSL modules and verify zero WGSL errors.
  const tileMod = device.createShaderModule({ code: WATER_TILE_CLASSIFY_WGSL });
  const traceFullMod = device.createShaderModule({ code: WATER_SSR_TRACE_FULL_TILED_WGSL });
  const traceCompactMod = device.createShaderModule({ code: WATER_SSR_TRACE_COMPACT_TILED_WGSL });
  const compMod = device.createShaderModule({ code: WATER_REFLECTION_COMPOSITE_WGSL });

  for (const mod of [tileMod, traceFullMod, traceCompactMod, compMod]) {
    const info = await mod.getCompilationInfo();
    expect(info.messages.filter((m) => m.type === 'error')).toEqual([]);
  }

  const resetPipe = await device.createComputePipelineAsync({
    layout: 'auto',
    compute: { module: tileMod, entryPoint: 'water_tile_reset' },
  });
  const classifyCompactPipe = await device.createComputePipelineAsync({
    layout: 'auto',
    compute: { module: tileMod, entryPoint: 'water_tile_classify_compact' },
  });
  const classifyFullPipe = await device.createComputePipelineAsync({
    layout: 'auto',
    compute: { module: tileMod, entryPoint: 'water_tile_classify_full' },
  });
  const traceCompactPipe = await device.createComputePipelineAsync({
    layout: 'auto',
    compute: {
      module: traceCompactMod,
      entryPoint: 'ssr_water_trace_gbuffer_compact_tiled_history',
    },
  });
  const traceFullPipe = await device.createComputePipelineAsync({
    layout: 'auto',
    compute: { module: traceFullMod, entryPoint: 'ssr_water_trace_gbuffer_full_tiled_history' },
  });

  // UE 5.8 SingleLayerWaterRendering.cpp:1814, 1842: TStaticBlendState<CW_RGB, BO_Add, BF_One, BF_SourceAlpha>
  const slwBlendTarget: GPUColorTargetState = {
    format: 'rgba32float',
    writeMask: GPUColorWrite.RED | GPUColorWrite.GREEN | GPUColorWrite.BLUE,
    blend: {
      color: { operation: 'add', srcFactor: 'one', dstFactor: 'src-alpha' },
      alpha: { operation: 'add', srcFactor: 'zero', dstFactor: 'one' },
    },
  };
  // Note: rgba16float is always blendable in WebGPU without float32-blendable feature.
  const hdrFormat: GPUTextureFormat = 'rgba16float';
  slwBlendTarget.format = hdrFormat;

  const compCompactPipe = await device.createRenderPipelineAsync({
    layout: 'auto',
    vertex: { module: compMod, entryPoint: 'vs_water_reflection_composite' },
    fragment: {
      module: compMod,
      entryPoint: 'fs_water_reflection_composite_compact',
      targets: [slwBlendTarget],
    },
  });
  const compFullPipe = await device.createRenderPipelineAsync({
    layout: 'auto',
    vertex: { module: compMod, entryPoint: 'vs_water_reflection_composite' },
    fragment: {
      module: compMod,
      entryPoint: 'fs_water_reflection_composite_full',
      targets: [slwBlendTarget],
    },
  });

  // Helper shader to encode real Water GBuffer (Compact or Full) + Water Depth + BasePass Color
  // only in tile (1, 0) (x in [8..15], y in [0..7]):
  // - x in [8..11]: shallow shore water (opaqueDepth = 4.05m, waterDepth = 4.0m -> deltaDepth = 0.05m -> ShoreOpacity = 0.1)
  // - x in [12..15]: deep water (opaqueDepth = 8.0m, waterDepth = 4.0m -> deltaDepth = 4.0m -> ShoreOpacity = 1.0)
  const gbufHelperCode = [
    WATER_TILE_CLASSIFY_WGSL.slice(
      0,
      WATER_TILE_CLASSIFY_WGSL.indexOf('// UE 5.8 SingleLayerWaterComposite'),
    ),
    `
struct VsOut { @builtin(position) pos: vec4<f32> };
@vertex fn vs(@builtin(vertex_index) idx: u32) -> VsOut {
  let x = select(-1.0, 3.0, idx == 1u);
  let y = select(-1.0, 3.0, idx == 2u);
  return VsOut(vec4<f32>(x, y, 0.0, 1.0));
}
@fragment fn fs_opaque_depth(in: VsOut) -> @builtin(frag_depth) f32 {
  let px = i32(in.pos.x);
  let depthM = select(8.0, 4.05, px >= 8 && px < 12);
  return ${nearM} / depthM * (1.0 - ${nearM / farM}) + 0.0;
}
struct CompactOut {
  @builtin(frag_depth) depth: f32,
  @location(0) color: vec4<f32>,
  @location(1) gbA: u32,
  @location(2) gbB: u32,
};
@fragment fn fs_seed_compact(in: VsOut) -> CompactOut {
  let px = i32(in.pos.x);
  let py = i32(in.pos.y);
  let isWater = px >= 8 && py < 8;
  if (!isWater) {
    let lit = encodeCompactGBuffer(vec3<f32>(0.0, 1.0, 0.0), 0.0, 0.04, 0.5, vec3<f32>(0.2), 1.0, 1u, 0u);
    return CompactOut(${deviceZFromDepth(8.0)}, vec4<f32>(0.25, 0.5, 0.75, 1.0), lit.x, lit.y);
  }
  let wb = encodeCompactWaterGBuffer(vec3<f32>(0.0, 1.0, 0.0), 1.0, 0.02, 0.05, COMPACT_WATER_FLAG_REFLECTIONS | COMPACT_WATER_FLAG_SSR);
  return CompactOut(${deviceZFromDepth(4.0)}, vec4<f32>(0.4, 0.6, 0.8, 1.0), wb.x, wb.y);
}
struct FullOut {
  @builtin(frag_depth) depth: f32,
  @location(0) color: vec4<f32>,
  @location(1) gbA: vec2<u32>,
  @location(2) gbB: u32,
};
@fragment fn fs_seed_full(in: VsOut) -> FullOut {
  let px = i32(in.pos.x);
  let py = i32(in.pos.y);
  let isWater = px >= 8 && py < 8;
  if (!isWater) {
    let baseA = encodeStandardGBufferNormal(vec3<f32>(0.0, 1.0, 0.0), 0.5, 1.0, false);
    return FullOut(${deviceZFromDepth(8.0)}, vec4<f32>(0.25, 0.5, 0.75, 1.0), baseA, 0u);
  }
  let gbA = encodeFullWaterGBufferNormal(vec3<f32>(0.0, 1.0, 0.0), 0.05, 1.0, COMPACT_WATER_FLAG_REFLECTIONS | COMPACT_WATER_FLAG_SSR);
  let gbB = encodeFullWaterGBufferSpecular(0.02, 1.0);
  return FullOut(${deviceZFromDepth(4.0)}, vec4<f32>(0.4, 0.6, 0.8, 1.0), gbA, gbB);
}
`,
  ].join('\n');
  const seedMod = device.createShaderModule({ code: gbufHelperCode });
  expect((await seedMod.getCompilationInfo()).messages.filter((m) => m.type === 'error')).toEqual(
    [],
  );

  const opaqueDepthTex = device.createTexture({
    size: [width, height],
    format: 'depth32float',
    usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
  });
  const waterDepthTex = device.createTexture({
    size: [width, height],
    format: 'depth32float',
    usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
  });
  const hdrTex = device.createTexture({
    size: [width, height],
    format: hdrFormat,
    usage:
      GPUTextureUsage.RENDER_ATTACHMENT |
      GPUTextureUsage.TEXTURE_BINDING |
      GPUTextureUsage.COPY_SRC,
  });
  // Readback helper from rgba16float -> rgba32float storage buffer for exact assertion
  const dumpMod = device.createShaderModule({
    code: `
@group(0) @binding(0) var src: texture_2d<f32>;
@group(0) @binding(1) var<storage, read_write> dst: array<vec4<f32>>;
@compute @workgroup_size(8, 8, 1) fn main(@builtin(global_invocation_id) id: vec3<u32>) {
  if (id.x < ${width}u && id.y < ${height}u) {
    dst[id.y * ${width}u + id.x] = textureLoad(src, vec2<i32>(id.xy), 0);
  }
}
`,
  });
  const dumpPipe = await device.createComputePipelineAsync({
    layout: 'auto',
    compute: { module: dumpMod, entryPoint: 'main' },
  });

  const gbCompactA = device.createTexture({
    size: [width, height],
    format: 'r32uint',
    usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
  });
  const gbFullA = device.createTexture({
    size: [width, height],
    format: 'rg32uint',
    usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
  });
  const gbB = device.createTexture({
    size: [width, height],
    format: 'r32uint',
    usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
  });
  const ssrTex = device.createTexture({
    size: [width, height],
    format: 'rgba16float',
    usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING,
  });
  const hzbTex = device.createTexture({
    size: [width, height],
    format: 'r32float',
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
  });
  const hzbData = new Float32Array(width * height).fill(deviceZFromDepth(8.0));
  for (let y = 0; y < height; y++) {
    for (let x = 8; x < 12; x++) hzbData[y * width + x] = deviceZFromDepth(4.05);
  }
  device.queue.writeTexture({ texture: hzbTex }, hzbData, { bytesPerRow: width * 4 }, [
    width,
    height,
  ]);

  const backdropTex = device.createTexture({
    size: [width, height],
    format: 'rgba8unorm',
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
  });
  const backdropBytes = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    backdropBytes[i * 4] = 200;
    backdropBytes[i * 4 + 1] = 100;
    backdropBytes[i * 4 + 2] = 50;
    backdropBytes[i * 4 + 3] = 255;
  }
  device.queue.writeTexture({ texture: backdropTex }, backdropBytes, { bytesPerRow: width * 4 }, [
    width,
    height,
  ]);

  const envCube = device.createTexture({
    size: [1, 1, 6],
    format: 'rgba8unorm',
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
  });
  const cubeBytes = new Uint8Array(6 * 4);
  for (let f = 0; f < 6; f++) {
    cubeBytes[f * 4] = 255;
    cubeBytes[f * 4 + 1] = 200;
    cubeBytes[f * 4 + 2] = 128;
    cubeBytes[f * 4 + 3] = 255;
  }
  device.queue.writeTexture(
    { texture: envCube },
    cubeBytes,
    { bytesPerRow: 4, rowsPerImage: 1 },
    [1, 1, 6],
  );

  const indirectBuf = device.createBuffer({
    size: 16,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_SRC,
  });
  const tileListBuf = device.createBuffer({
    size: 64,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC,
  });
  const indirectRead = device.createBuffer({
    size: 16,
    usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST,
  });
  const tileRead = device.createBuffer({
    size: 16,
    usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST,
  });
  const hdrDumpBuf = device.createBuffer({
    size: width * height * 16,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC,
  });
  const hdrRead = device.createBuffer({
    size: width * height * 16,
    usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST,
  });

  const viewUbo = device.createBuffer({
    size: 352,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  });
  const waterParamsUbo = device.createBuffer({
    size: 80,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  });
  const compParamsUbo = device.createBuffer({
    size: 240,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  });

  // Identity matrices with camera at (0, 10, 0) looking down so V = (0, 1, 0), N = (0, 1, 0) -> NoV = 1.0
  const identityMat = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
  // InverseViewProj mapping clip (x, y, z, 1) -> world (x, z * 10.0, y, 1) while perspective mode (isOrtho=0) uses cameraPos (0, 20, 0) directly!
  // Let us use perspective mode (projection.z = 0) with seedMod (deviceZFromDepth)!
  const opaquePerspMod = device.createShaderModule({
    code: gbufHelperCode.replace(
      `return ${nearM} / depthM * (1.0 - ${nearM / farM}) + 0.0;`,
      `return (${nearM} / depthM - ${nearM / farM}) / (1.0 - ${nearM / farM});`,
    ),
  });
  const opaquePerspPipe = await device.createRenderPipelineAsync({
    layout: 'auto',
    vertex: { module: opaquePerspMod, entryPoint: 'vs' },
    fragment: { module: opaquePerspMod, entryPoint: 'fs_opaque_depth', targets: [] },
    depthStencil: { format: 'depth32float', depthWriteEnabled: true, depthCompare: 'always' },
  });
  const seedPerspCompactPipe = await device.createRenderPipelineAsync({
    layout: 'auto',
    vertex: { module: opaquePerspMod, entryPoint: 'vs' },
    fragment: {
      module: opaquePerspMod,
      entryPoint: 'fs_seed_compact',
      targets: [{ format: hdrFormat }, { format: 'r32uint' }, { format: 'r32uint' }],
    },
    depthStencil: { format: 'depth32float', depthWriteEnabled: true, depthCompare: 'always' },
  });
  const seedPerspFullPipe = await device.createRenderPipelineAsync({
    layout: 'auto',
    vertex: { module: opaquePerspMod, entryPoint: 'vs' },
    fragment: {
      module: opaquePerspMod,
      entryPoint: 'fs_seed_full',
      targets: [{ format: hdrFormat }, { format: 'rg32uint' }, { format: 'r32uint' }],
    },
    depthStencil: { format: 'depth32float', depthWriteEnabled: true, depthCompare: 'always' },
  });

  const viewF32 = new Float32Array(88);
  viewF32.set(identityMat, 0);
  viewF32.set(identityMat, 16);
  viewF32.set(identityMat, 32);
  viewF32.set(identityMat, 48);
  viewF32[64] = nearM;
  viewF32[65] = farM;
  viewF32[66] = 0; // perspective
  viewF32[67] = 1;
  viewF32[68] = 0;
  viewF32[69] = 20; // camera above Y
  viewF32[70] = 0;
  viewF32[71] = width;
  viewF32[76] = 24.0;
  viewF32[77] = 0.15;
  viewF32[78] = 0.55;
  viewF32[79] = 1.0;
  viewF32[80] = 1.0;
  viewF32[81] = 16;
  viewF32[82] = 1;
  viewF32[84] = height;
  device.queue.writeBuffer(viewUbo, 0, viewF32);

  const wpF32 = new Float32Array(20);
  wpF32[0] = 1;
  wpF32[1] = 1;
  wpF32[6] = 1;
  wpF32[7] = 1;
  wpF32[8] = 1;
  wpF32[9] = 1;
  wpF32[14] = 1;
  wpF32[15] = 1;
  wpF32[16] = 0; // current frame hit color
  wpF32[17] = 1;
  wpF32[18] = 1; // intensity = 1
  device.queue.writeBuffer(waterParamsUbo, 0, wpF32);

  const sampler = device.createSampler({ magFilter: 'linear', minFilter: 'linear' });

  const runVariant = async (compact: boolean, underwater: boolean) => {
    const compBuf = new ArrayBuffer(240);
    const cf = new Float32Array(compBuf);
    const cu = new Uint32Array(compBuf);
    cf.set(identityMat, 0);
    cf.set(identityMat, 16);
    cf[32] = nearM;
    cf[33] = farM;
    cf[34] = 0;
    cf[35] = 1.0; // preExposure = 1
    cf[36] = 0;
    cf[37] = 20;
    cf[38] = 0;
    cf[39] = 0; // maxMip = 0
    cf[40] = 0.55 / width;
    cf[41] = 0.55 / height;
    cf[42] = (width - 0.55) / width;
    cf[43] = (height - 0.55) / height;
    cf[44] = 2.0; // envCubeIntensity = 2.0
    cf[45] = 1.0; // skyIntensity = 1.0
    cf[46] = 0.0;
    cf[47] = 1.0; // hasEnvCube = 1.0
    cf[48] = 0.4;
    cf[49] = 0.6;
    cf[50] = 1.0;
    cf[51] = 1.0; // hasSkylight = 1.0
    cf[52] = 0.1;
    cf[53] = 0.1;
    cf[54] = 0.1;
    cu[56] = underwater ? 1 : 0;
    cu[57] = 1; // ssrEnabled = 1
    device.queue.writeBuffer(compParamsUbo, 0, compBuf);

    const enc = device.createCommandEncoder();
    // 1. Seed SceneNoWaterDepth
    {
      const p = enc.beginRenderPass({
        colorAttachments: [],
        depthStencilAttachment: {
          view: opaqueDepthTex.createView(),
          depthClearValue: 0,
          depthLoadOp: 'clear',
          depthStoreOp: 'store',
        },
      });
      p.setPipeline(opaquePerspPipe);
      p.draw(3);
      p.end();
    }
    // 2. Seed Water SLW BasePass (hdrColor + Water GBuffer + WaterDepth)
    {
      const p = enc.beginRenderPass({
        colorAttachments: [
          {
            view: hdrTex.createView(),
            loadOp: 'clear',
            storeOp: 'store',
            clearValue: { r: 0, g: 0, b: 0, a: 1 },
          },
          {
            view: (compact ? gbCompactA : gbFullA).createView(),
            loadOp: 'clear',
            storeOp: 'store',
            clearValue: { r: 0, g: 0, b: 0, a: 0 },
          },
          {
            view: gbB.createView(),
            loadOp: 'clear',
            storeOp: 'store',
            clearValue: { r: 0, g: 0, b: 0, a: 0 },
          },
        ],
        depthStencilAttachment: {
          view: waterDepthTex.createView(),
          depthClearValue: 0,
          depthLoadOp: 'clear',
          depthStoreOp: 'store',
        },
      });
      p.setPipeline(compact ? seedPerspCompactPipe : seedPerspFullPipe);
      p.draw(3);
      p.end();
    }
    // 3. Water Tile Reset
    {
      const p = enc.beginComputePass();
      p.setPipeline(resetPipe);
      p.setBindGroup(
        0,
        device.createBindGroup({
          layout: resetPipe.getBindGroupLayout(0),
          entries: [{ binding: 0, resource: { buffer: indirectBuf } }],
        }),
      );
      p.dispatchWorkgroups(1);
      p.end();
    }
    // 4. Water Tile Classify (2x2 of 8x8 tiles -> only tile (1, 0) has water!)
    {
      const pipe = compact ? classifyCompactPipe : classifyFullPipe;
      const p = enc.beginComputePass();
      p.setPipeline(pipe);
      p.setBindGroup(
        0,
        device.createBindGroup({
          layout: pipe.getBindGroupLayout(0),
          entries: [
            { binding: 0, resource: { buffer: indirectBuf } },
            { binding: 1, resource: { buffer: tileListBuf } },
            { binding: 2, resource: (compact ? gbB : gbFullA).createView() },
          ],
        }),
      );
      p.dispatchWorkgroups(2, 2, 1);
      p.end();
    }
    // 5. Indirect Water HZB SSR Trace
    {
      const pipe = compact ? traceCompactPipe : traceFullPipe;
      const entries: GPUBindGroupEntry[] = [
        { binding: 0, resource: { buffer: viewUbo } },
        { binding: 1, resource: { buffer: waterParamsUbo } },
        { binding: 2, resource: waterDepthTex.createView({ aspect: 'depth-only' }) },
        { binding: 3, resource: opaqueDepthTex.createView({ aspect: 'depth-only' }) },
        { binding: 4, resource: hzbTex.createView() },
        { binding: 5, resource: (compact ? gbCompactA : gbFullA).createView() },
        { binding: 6, resource: backdropTex.createView() },
        { binding: 7, resource: backdropTex.createView() },
        { binding: 8, resource: backdropTex.createView() },
        { binding: 9, resource: { buffer: tileListBuf } },
        { binding: 10, resource: ssrTex.createView() },
      ];
      if (compact) {
        entries.push({ binding: 11, resource: gbB.createView() });
      }
      const p = enc.beginComputePass();
      p.setPipeline(pipe);
      p.setBindGroup(0, device.createBindGroup({ layout: pipe.getBindGroupLayout(0), entries }));
      p.dispatchWorkgroupsIndirect(indirectBuf, 0);
      p.end();
    }
    // 6. Water Reflection Composite
    {
      const pipe = compact ? compCompactPipe : compFullPipe;
      const p = enc.beginRenderPass({
        colorAttachments: [{ view: hdrTex.createView(), loadOp: 'load', storeOp: 'store' }],
      });
      p.setPipeline(pipe);
      p.setBindGroup(
        0,
        device.createBindGroup({
          layout: pipe.getBindGroupLayout(0),
          entries: [
            { binding: 0, resource: { buffer: compParamsUbo } },
            { binding: 1, resource: (compact ? gbCompactA : gbFullA).createView() },
            { binding: 2, resource: gbB.createView() },
            { binding: 3, resource: waterDepthTex.createView({ aspect: 'depth-only' }) },
            { binding: 4, resource: opaqueDepthTex.createView({ aspect: 'depth-only' }) },
            { binding: 5, resource: ssrTex.createView() },
            { binding: 6, resource: envCube.createView({ dimension: 'cube' }) },
            { binding: 7, resource: sampler },
          ],
        }),
      );
      p.draw(3);
      p.end();
    }
    // 7. Dump HDR & indirect buffers
    {
      const p = enc.beginComputePass();
      p.setPipeline(dumpPipe);
      p.setBindGroup(
        0,
        device.createBindGroup({
          layout: dumpPipe.getBindGroupLayout(0),
          entries: [
            { binding: 0, resource: hdrTex.createView() },
            { binding: 1, resource: { buffer: hdrDumpBuf } },
          ],
        }),
      );
      p.dispatchWorkgroups(2, 2, 1);
      p.end();
    }
    enc.copyBufferToBuffer(indirectBuf, 0, indirectRead, 0, 16);
    enc.copyBufferToBuffer(tileListBuf, 0, tileRead, 0, 16);
    enc.copyBufferToBuffer(hdrDumpBuf, 0, hdrRead, 0, width * height * 16);
    device.queue.submit([enc.finish()]);

    await indirectRead.mapAsync(GPUMapMode.READ);
    const ind = Array.from(new Uint32Array(indirectRead.getMappedRange()));
    indirectRead.unmap();

    await tileRead.mapAsync(GPUMapMode.READ);
    const tiles = Array.from(new Uint32Array(tileRead.getMappedRange()));
    tileRead.unmap();

    await hdrRead.mapAsync(GPUMapMode.READ);
    const pixels = Float32Array.from(new Float32Array(hdrRead.getMappedRange()));
    hdrRead.unmap();

    return { ind, tiles, pixels };
  };

  try {
    for (const compact of [true, false]) {
      const above = await runVariant(compact, false);
      // Only tile (1, 0) contains water -> dispatchIndirectArgs == [1, 1, 1] and packed tile == 1.
      expect(above.ind.slice(0, 3)).toEqual([1, 1, 1]);
      expect(above.tiles[0]).toBe(1);

      // Non-water pixel (2, 2) in tile (0, 0) MUST remain untouched at BasePass (0.25, 0.5, 0.75, 1.0)
      const nonWaterIdx = (2 * width + 2) * 4;
      expect(above.pixels[nonWaterIdx]).toBeCloseTo(0.25, 2);
      expect(above.pixels[nonWaterIdx + 1]).toBeCloseTo(0.5, 2);
      expect(above.pixels[nonWaterIdx + 2]).toBeCloseTo(0.75, 2);

      // Shallow water pixel (9, 2) (deltaDepth = 0.05m -> ShoreOpacity = 0.1) vs Deep water pixel (14, 2) (deltaDepth = 4.0m -> ShoreOpacity = 1.0)
      const shallowIdx = (2 * width + 9) * 4;
      const deepIdx = (2 * width + 14) * 4;
      const shallowAddedR = (above.pixels[shallowIdx] ?? 0) - 0.4;
      const deepAddedR = (above.pixels[deepIdx] ?? 0) - 0.4;
      expect(deepAddedR).toBeGreaterThan(0.02);
      expect(shallowAddedR).toBeGreaterThan(0.001);
      // ShoreOpacity ratio (0.1 vs 1.0) makes deep reflection ~10x stronger than 0.05m shore reflection!
      expect(deepAddedR / shallowAddedR).toBeGreaterThan(7.5);
      expect(deepAddedR / shallowAddedR).toBeLessThan(12.5);
      // CW_RGB writeMask preserves destination alpha = 1.0
      expect(above.pixels[deepIdx + 3]).toBeCloseTo(1.0, 3);

      // Underwater composite (UE 5.8 SingleLayerWaterComposite.usf:254-266):
      // BasePass color (0.4, 0.6, 0.8) is attenuated by dot(1/3, (1 - EnvBrdf) * (0.1, 0.1, 0.8)) (~0.326),
      // reducing red channel well below BasePass 0.4 while preserving destination alpha = 1.0!
      const under = await runVariant(compact, true);
      expect(under.pixels[deepIdx] ?? 1).toBeLessThan(0.2);
      expect(under.pixels[deepIdx + 3]).toBeCloseTo(1.0, 3);
    }
    expect(errors).toEqual([]);
  } finally {
    for (const tex of [
      opaqueDepthTex,
      waterDepthTex,
      hdrTex,
      gbCompactA,
      gbFullA,
      gbB,
      ssrTex,
      hzbTex,
      backdropTex,
      envCube,
    ]) {
      tex.destroy();
    }
    for (const buf of [
      indirectBuf,
      tileListBuf,
      indirectRead,
      tileRead,
      hdrDumpBuf,
      hdrRead,
      viewUbo,
      waterParamsUbo,
      compParamsUbo,
    ]) {
      buf.destroy();
    }
    device.destroy();
  }
});

function buildAugmentedMat4(m: Float32Array): Float64Array {
  const aug = new Float64Array(32);
  for (let r = 0; r < 4; r++) {
    for (let c = 0; c < 4; c++) {
      aug[r * 8 + c] = m[c * 4 + r] ?? 0;
    }
    aug[r * 8 + 4 + r] = 1;
  }
  return aug;
}

function selectMat4PivotRow(aug: Float64Array, col: number): number {
  let piv = col;
  for (let r = col + 1; r < 4; r++) {
    if (Math.abs(aug[r * 8 + col] ?? 0) > Math.abs(aug[piv * 8 + col] ?? 0)) piv = r;
  }
  return piv;
}

function swapAugmentedMat4Rows(aug: Float64Array, rowA: number, rowB: number): void {
  for (let c = 0; c < 8; c++) {
    const tmp = aug[rowA * 8 + c] ?? 0;
    aug[rowA * 8 + c] = aug[rowB * 8 + c] ?? 0;
    aug[rowB * 8 + c] = tmp;
  }
}

function eliminateMat4PivotColumn(aug: Float64Array, col: number): void {
  const piv = selectMat4PivotRow(aug, col);
  if (piv !== col) swapAugmentedMat4Rows(aug, col, piv);
  const div = aug[col * 8 + col] ?? 1;
  for (let c = 0; c < 8; c++) aug[col * 8 + c] = (aug[col * 8 + c] ?? 0) / div;
  for (let r = 0; r < 4; r++) {
    if (r === col) continue;
    const factor = aug[r * 8 + col] ?? 0;
    for (let c = 0; c < 8; c++) {
      aug[r * 8 + c] = (aug[r * 8 + c] ?? 0) - factor * (aug[col * 8 + c] ?? 0);
    }
  }
}

it('traces positive HZB Water SSR hit against SceneNoWaterDepth and blends SSR.rgb + Sky * (1 - SSR.a) on Dawn GPU', async () => {
  const adapter = await navigator.gpu.requestAdapter();
  if (!adapter) throw new Error('Dawn required');
  const device = await adapter.requestDevice();

  const width = 32;
  const height = 32;
  const nearM = 0.5;
  const farM = 50.0;
  // Build a real Reverse-Z perspective matrix looking horizontally across y=0 water at z in [-2..-20]
  // with a vertical opaque wall at z = -8m!
  // Camera at (0, 1.5, 0) looking toward (0, 0, -6)
  const eye = [0, 1.5, 0] as const;
  const target = [0, 0.0, -6.0] as const;
  const fz = [eye[0] - target[0], eye[1] - target[1], eye[2] - target[2]];
  const fLen = Math.hypot(fz[0], fz[1], fz[2]);
  const zAxis = [fz[0] / fLen, fz[1] / fLen, fz[2] / fLen]; // forward is -zAxis
  const xAxis = [1, 0, 0];
  const yAxis = [
    zAxis[1] * xAxis[2] - zAxis[2] * xAxis[1],
    zAxis[2] * xAxis[0] - zAxis[0] * xAxis[2],
    zAxis[0] * xAxis[1] - zAxis[1] * xAxis[0],
  ];
  const view = new Float32Array([
    xAxis[0],
    yAxis[0],
    zAxis[0],
    0,
    xAxis[1],
    yAxis[1],
    zAxis[1],
    0,
    xAxis[2],
    yAxis[2],
    zAxis[2],
    0,
    -(xAxis[0] * eye[0] + xAxis[1] * eye[1] + xAxis[2] * eye[2]),
    -(yAxis[0] * eye[0] + yAxis[1] * eye[1] + yAxis[2] * eye[2]),
    -(zAxis[0] * eye[0] + zAxis[1] * eye[1] + zAxis[2] * eye[2]),
    1,
  ]);
  // Reverse-Z perspective: z_ndc = (near * far / (far - near)) / (-z_view) - near / (far - near)
  const f = 1.0 / Math.tan(Math.PI / 6);
  const proj = new Float32Array([
    f,
    0,
    0,
    0,
    0,
    f,
    0,
    0,
    0,
    0,
    nearM / (farM - nearM),
    -1,
    0,
    0,
    (nearM * farM) / (farM - nearM),
    0,
  ]);
  const mul4 = (a: Float32Array, b: Float32Array) => {
    const out = new Float32Array(16);
    for (let c = 0; c < 4; c++) {
      for (let r = 0; r < 4; r++) {
        out[c * 4 + r] =
          (a[r] ?? 0) * (b[c * 4] ?? 0) +
          (a[4 + r] ?? 0) * (b[c * 4 + 1] ?? 0) +
          (a[8 + r] ?? 0) * (b[c * 4 + 2] ?? 0) +
          (a[12 + r] ?? 0) * (b[c * 4 + 3] ?? 0);
      }
    }
    return out;
  };
  const inv4 = (m: Float32Array) => {
    const aug = buildAugmentedMat4(m);
    for (let i = 0; i < 4; i++) eliminateMat4PivotColumn(aug, i);
    const out = new Float32Array(16);
    for (let r = 0; r < 4; r++) {
      for (let c = 0; c < 4; c++) out[c * 4 + r] = aug[r * 8 + 4 + c] ?? 0;
    }
    return out;
  };
  const vp = mul4(proj, view);
  const invVp = inv4(vp);

  const traceMod = device.createShaderModule({ code: WATER_SSR_TRACE_COMPACT_TILED_WGSL });
  const tracePipe = await device.createComputePipelineAsync({
    layout: 'auto',
    compute: { module: traceMod, entryPoint: 'ssr_water_trace_gbuffer_compact_tiled_history' },
  });

  // Render real geometry: opaque wall at z = -7.5m (y in [0..4]) into opaqueDepthTex,
  // and water horizontal plane y = 0 (z in [-2..-7.4]) into waterDepthTex + compact Water GBuffer!
  const gbufPrefix = WATER_TILE_CLASSIFY_WGSL.slice(
    0,
    WATER_TILE_CLASSIFY_WGSL.indexOf('// UE 5.8 SingleLayerWaterComposite'),
  );
  const geomMod = device.createShaderModule({
    code: `
${gbufPrefix}
struct U { vp: mat4x4<f32> };
@group(0) @binding(0) var<uniform> u: U;
@vertex fn vs_wall(@builtin(vertex_index) i: u32) -> @builtin(position) vec4<f32> {
  var p = array<vec3<f32>, 6>(
    vec3<f32>(-6.0, -2.0, -7.5), vec3<f32>(6.0, -2.0, -7.5), vec3<f32>(6.0, 5.0, -7.5),
    vec3<f32>(-6.0, -2.0, -7.5), vec3<f32>(6.0, 5.0, -7.5), vec3<f32>(-6.0, 5.0, -7.5),
  );
  return u.vp * vec4<f32>(p[i], 1.0);
}
@fragment fn fs_wall() {}
struct WOut { @location(0) gbA: u32, @location(1) gbB: u32 };
@vertex fn vs_water(@builtin(vertex_index) i: u32) -> @builtin(position) vec4<f32> {
  var p = array<vec3<f32>, 6>(
    vec3<f32>(-6.0, 0.0, -1.5), vec3<f32>(6.0, 0.0, -1.5), vec3<f32>(6.0, 0.0, -7.4),
    vec3<f32>(-6.0, 0.0, -1.5), vec3<f32>(6.0, 0.0, -7.4), vec3<f32>(-6.0, 0.0, -7.4),
  );
  return u.vp * vec4<f32>(p[i], 1.0);
}
@fragment fn fs_water() -> WOut {
  let wb = encodeCompactWaterGBuffer(vec3<f32>(0.0, 1.0, 0.0), 1.0, 0.02, 0.02, COMPACT_WATER_FLAG_REFLECTIONS | COMPACT_WATER_FLAG_SSR);
  return WOut(wb.x, wb.y);
}
`,
  });
  const wallPipe = await device.createRenderPipelineAsync({
    layout: 'auto',
    vertex: { module: geomMod, entryPoint: 'vs_wall' },
    fragment: { module: geomMod, entryPoint: 'fs_wall', targets: [] },
    depthStencil: { format: 'depth32float', depthWriteEnabled: true, depthCompare: 'greater' },
  });
  const waterPipe = await device.createRenderPipelineAsync({
    layout: 'auto',
    vertex: { module: geomMod, entryPoint: 'vs_water' },
    fragment: {
      module: geomMod,
      entryPoint: 'fs_water',
      targets: [{ format: 'r32uint' }, { format: 'r32uint' }],
    },
    depthStencil: { format: 'depth32float', depthWriteEnabled: true, depthCompare: 'greater' },
  });

  const vpUbo = device.createBuffer({
    size: 64,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  });
  device.queue.writeBuffer(vpUbo, 0, vp);

  const opaqueDepth = device.createTexture({
    size: [width, height],
    format: 'depth32float',
    usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
  });
  const waterDepth = device.createTexture({
    size: [width, height],
    format: 'depth32float',
    usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
  });
  const gbA = device.createTexture({
    size: [width, height],
    format: 'r32uint',
    usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
  });
  const gbB = device.createTexture({
    size: [width, height],
    format: 'r32uint',
    usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
  });
  // 1-level HZB seeded directly from opaqueDepth so traceSsrRayAtDepth traverses exact wall depth!
  const hzb = device.createTexture({
    size: [width, height],
    format: 'r32float',
    usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING,
  });
  const seedHzbMod = device.createShaderModule({
    code: `
@group(0) @binding(0) var d: texture_depth_2d;
@group(0) @binding(1) var outHzb: texture_storage_2d<r32float, write>;
@compute @workgroup_size(8, 8, 1) fn main(@builtin(global_invocation_id) id: vec3<u32>) {
  if (id.x < ${width}u && id.y < ${height}u) {
    textureStore(outHzb, vec2<i32>(id.xy), vec4<f32>(textureLoad(d, vec2<i32>(id.xy), 0), 0.0, 0.0, 1.0));
  }
}
`,
  });
  const seedHzbPipe = await device.createComputePipelineAsync({
    layout: 'auto',
    compute: { module: seedHzbMod, entryPoint: 'main' },
  });

  const backdrop = device.createTexture({
    size: [width, height],
    format: 'rgba8unorm',
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
  });
  const bdBytes = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    bdBytes[i * 4] = 0;
    bdBytes[i * 4 + 1] = 255; // pure emerald green wall!
    bdBytes[i * 4 + 2] = 64;
    bdBytes[i * 4 + 3] = 255;
  }
  device.queue.writeTexture({ texture: backdrop }, bdBytes, { bytesPerRow: width * 4 }, [
    width,
    height,
  ]);

  const ssrOut = device.createTexture({
    size: [width, height],
    format: 'rgba16float',
    usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING,
  });
  const tileMod = device.createShaderModule({ code: WATER_TILE_CLASSIFY_WGSL });
  const resetPipe = await device.createComputePipelineAsync({
    layout: 'auto',
    compute: { module: tileMod, entryPoint: 'water_tile_reset' },
  });
  const classifyPipe = await device.createComputePipelineAsync({
    layout: 'auto',
    compute: { module: tileMod, entryPoint: 'water_tile_classify_compact' },
  });

  const indirectBuf = device.createBuffer({
    size: 16,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT,
  });
  const tileListBuf = device.createBuffer({
    size: 64,
    usage: GPUBufferUsage.STORAGE,
  });
  const viewUbo = device.createBuffer({
    size: 352,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  });
  const vf = new Float32Array(88);
  vf.set(vp, 0);
  vf.set(invVp, 16);
  vf.set(vp, 32);
  vf.set(vp, 48);
  vf[64] = nearM;
  vf[65] = farM;
  vf[66] = 0;
  vf[67] = 1;
  vf[68] = eye[0];
  vf[69] = eye[1];
  vf[70] = eye[2];
  vf[71] = width;
  vf[76] = 30.0;
  vf[77] = 0.5;
  vf[78] = 0.6;
  vf[79] = 1.0;
  vf[80] = 1.0;
  vf[81] = 24;
  vf[82] = 1;
  vf[84] = height;
  device.queue.writeBuffer(viewUbo, 0, vf);

  const wpUbo = device.createBuffer({
    size: 80,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  });
  const wpf = new Float32Array(20);
  wpf[0] = 1;
  wpf[1] = 1;
  wpf[6] = 1;
  wpf[7] = 1;
  wpf[8] = 1;
  wpf[9] = 1;
  wpf[14] = 1;
  wpf[15] = 1;
  wpf[16] = 0;
  wpf[17] = 1;
  wpf[18] = 1;
  device.queue.writeBuffer(wpUbo, 0, wpf);

  const dumpMod = device.createShaderModule({
    code: `
@group(0) @binding(0) var src: texture_2d<f32>;
@group(0) @binding(1) var<storage, read_write> dst: array<vec4<f32>>;
@compute @workgroup_size(8, 8, 1) fn main(@builtin(global_invocation_id) id: vec3<u32>) {
  if (id.x < ${width}u && id.y < ${height}u) {
    dst[id.y * ${width}u + id.x] = textureLoad(src, vec2<i32>(id.xy), 0);
  }
}
`,
  });
  const dumpPipe = await device.createComputePipelineAsync({
    layout: 'auto',
    compute: { module: dumpMod, entryPoint: 'main' },
  });
  const dumpBuf = device.createBuffer({
    size: width * height * 16,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC,
  });
  const readBuf = device.createBuffer({
    size: width * height * 16,
    usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST,
  });

  try {
    const enc = device.createCommandEncoder();
    // 1. Opaque wall depth
    {
      const p = enc.beginRenderPass({
        colorAttachments: [],
        depthStencilAttachment: {
          view: opaqueDepth.createView(),
          depthClearValue: 0,
          depthLoadOp: 'clear',
          depthStoreOp: 'store',
        },
      });
      p.setPipeline(wallPipe);
      p.setBindGroup(
        0,
        device.createBindGroup({
          layout: wallPipe.getBindGroupLayout(0),
          entries: [{ binding: 0, resource: { buffer: vpUbo } }],
        }),
      );
      p.draw(6);
      p.end();
    }
    // 2. Copy wall depth to waterDepth and render water over it
    {
      const p = enc.beginRenderPass({
        colorAttachments: [
          {
            view: gbA.createView(),
            loadOp: 'clear',
            storeOp: 'store',
            clearValue: { r: 0, g: 0, b: 0, a: 0 },
          },
          {
            view: gbB.createView(),
            loadOp: 'clear',
            storeOp: 'store',
            clearValue: { r: 0, g: 0, b: 0, a: 0 },
          },
        ],
        depthStencilAttachment: {
          view: waterDepth.createView(),
          depthClearValue: 0,
          depthLoadOp: 'clear',
          depthStoreOp: 'store',
        },
      });
      p.setPipeline(waterPipe);
      p.setBindGroup(
        0,
        device.createBindGroup({
          layout: waterPipe.getBindGroupLayout(0),
          entries: [{ binding: 0, resource: { buffer: vpUbo } }],
        }),
      );
      p.draw(6);
      p.end();
    }
    // 3. Seed HZB from opaqueDepth
    {
      const p = enc.beginComputePass();
      p.setPipeline(seedHzbPipe);
      p.setBindGroup(
        0,
        device.createBindGroup({
          layout: seedHzbPipe.getBindGroupLayout(0),
          entries: [
            { binding: 0, resource: opaqueDepth.createView({ aspect: 'depth-only' }) },
            { binding: 1, resource: hzb.createView() },
          ],
        }),
      );
      p.dispatchWorkgroups(4, 4, 1);
      p.end();
    }
    // 4. Tile reset + classify + indirect Water SSR trace
    {
      const p = enc.beginComputePass();
      p.setPipeline(resetPipe);
      p.setBindGroup(
        0,
        device.createBindGroup({
          layout: resetPipe.getBindGroupLayout(0),
          entries: [{ binding: 0, resource: { buffer: indirectBuf } }],
        }),
      );
      p.dispatchWorkgroups(1);
      p.setPipeline(classifyPipe);
      p.setBindGroup(
        0,
        device.createBindGroup({
          layout: classifyPipe.getBindGroupLayout(0),
          entries: [
            { binding: 0, resource: { buffer: indirectBuf } },
            { binding: 1, resource: { buffer: tileListBuf } },
            { binding: 2, resource: gbB.createView() },
          ],
        }),
      );
      p.dispatchWorkgroups(4, 4, 1);
      p.setPipeline(tracePipe);
      p.setBindGroup(
        0,
        device.createBindGroup({
          layout: tracePipe.getBindGroupLayout(0),
          entries: [
            { binding: 0, resource: { buffer: viewUbo } },
            { binding: 1, resource: { buffer: wpUbo } },
            { binding: 2, resource: waterDepth.createView({ aspect: 'depth-only' }) },
            { binding: 3, resource: opaqueDepth.createView({ aspect: 'depth-only' }) },
            { binding: 4, resource: hzb.createView() },
            { binding: 5, resource: gbA.createView() },
            { binding: 6, resource: backdrop.createView() },
            { binding: 7, resource: backdrop.createView() },
            { binding: 8, resource: backdrop.createView() },
            { binding: 9, resource: { buffer: tileListBuf } },
            { binding: 10, resource: ssrOut.createView() },
            { binding: 11, resource: gbB.createView() },
          ],
        }),
      );
      p.dispatchWorkgroupsIndirect(indirectBuf, 0);
      p.setPipeline(dumpPipe);
      p.setBindGroup(
        0,
        device.createBindGroup({
          layout: dumpPipe.getBindGroupLayout(0),
          entries: [
            { binding: 0, resource: ssrOut.createView() },
            { binding: 1, resource: { buffer: dumpBuf } },
          ],
        }),
      );
      p.dispatchWorkgroups(4, 4, 1);
      p.end();
    }
    enc.copyBufferToBuffer(dumpBuf, 0, readBuf, 0, width * height * 16);
    device.queue.submit([enc.finish()]);
    await readBuf.mapAsync(GPUMapMode.READ);
    const ssrPixels = new Float32Array(readBuf.getMappedRange());
    let hitCount = 0;
    let maxGreen = 0;
    for (let i = 0; i < width * height; i++) {
      const g = ssrPixels[i * 4 + 1] ?? 0;
      const a = ssrPixels[i * 4 + 3] ?? 0;
      if (a > 0.1 && g > 0.1) {
        hitCount += 1;
        if (g > maxGreen) maxGreen = g;
      }
    }
    readBuf.unmap();
    expect(hitCount).toBeGreaterThan(20);
    expect(maxGreen).toBeGreaterThan(0.4);
  } finally {
    for (const t of [opaqueDepth, waterDepth, gbA, gbB, hzb, backdrop, ssrOut]) t.destroy();
    for (const b of [vpUbo, indirectBuf, tileListBuf, viewUbo, wpUbo, dumpBuf, readBuf])
      b.destroy();
    device.destroy();
  }
});
