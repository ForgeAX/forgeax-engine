import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

it('marches furthest mip zero, refines on it and retires mirror and glossy SSR at different roughnesses', async () => {
  const adapter = await navigator.gpu.requestAdapter();
  if (!adapter) throw new Error('SSR trace requires a Dawn adapter');
  const device = await adapter.requestDevice();
  const pyramid = device.createTexture({
    size: [8, 8],
    mipLevelCount: 4,
    format: 'r32float',
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
  });
  const view = device.createBuffer({
    size: 1424,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  });
  const output = device.createBuffer({
    size: 80,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC,
  });
  const readback = device.createBuffer({
    size: 80,
    usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST,
  });
  const shader = (name: string) =>
    readFileSync(new URL(`../${name}.wgsl`, import.meta.url), 'utf8').replace(/^#.*$/gm, '');
  const common = shader('common');
  // The function and View layout are the production declarations. The
  // fixture uses distinct depth bounds in each mip to falsify a walk on a coarser mip.
  const viewType = common.slice(
    common.indexOf('struct AtmosphereMedium'),
    common.indexOf('// Direct Mesh draws'),
  );
  const module = device.createShaderModule({
    code: `${viewType}
${shader('depth-pyramid-sample')}
${shader('ssr-ray')}
@group(0) @binding(0) var<uniform> view: View;
@group(0) @binding(1) var depth: texture_2d<f32>;
@group(0) @binding(2) var<storage, read_write> output: array<vec4f>;
@compute @workgroup_size(1) fn probe() {
  let hit = traceSsrRay(depth, view, vec2u(16u), vec3f(-0.55, 0.0, 1.5),
    vec3f(0.8, 0.0, 0.6), 0.0, 16u, true);
  output[0] = vec4f(hit.uv, hit.depth, f32(hit.found));
  output[1] = vec4f(
    screenSpaceReflectionRoughnessFade(0.15, 0.6, false),
    screenSpaceReflectionRoughnessFade(0.225, 0.6, false),
    screenSpaceReflectionRoughnessFade(0.30, 0.6, false),
    screenSpaceReflectionRoughnessFade(0.30, 0.6, true));
  let n = vec3f(0.0, 0.0, 1.0);
  output[2] = vec4f(ssrReflectionDirection(n, n, 0.45, vec2u(11u, 17u), 0u, 0u), ssrCrossingFraction(-0.3, -0.1));
  output[3] = vec4f(ssrReflectionDirection(n, n, 0.45, vec2u(11u, 17u), 1u, 0u), 0.0);
  output[4] = vec4f(ssrReflectionDirection(n, n, 0.45, vec2u(11u, 17u), 2u, 0u), 0.0);
}`,
  });
  try {
    expect(
      (await module.getCompilationInfo()).messages.filter(({ type }) => type === 'error'),
    ).toEqual([]);
    const near = 0.5;
    const far = 10;
    const viewData = new Float32Array(352);
    viewData.set([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, -1 / (far - near), 0, 0, 0, far / (far - near), 1]);
    viewData.set([near, far, 1, 0, 0, 0, 0, 0, 4, 0.1, 0.6, 1], 228);
    device.queue.writeBuffer(view, 0, viewData);
    for (let level = 0; level < 4; level++) {
      const size = 8 >> level;
      const bound = new Float32Array(size * size).fill(level === 0 ? 2 : 4);
      device.queue.writeTexture(
        { texture: pyramid, mipLevel: level },
        bound,
        { bytesPerRow: size * 4, rowsPerImage: size },
        [size, size],
      );
    }
    const pipeline = await device.createComputePipelineAsync({
      layout: 'auto',
      compute: { module, entryPoint: 'probe' },
    });
    const bind = device.createBindGroup({
      layout: pipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: view } },
        { binding: 1, resource: pyramid.createView() },
        { binding: 2, resource: { buffer: output } },
      ],
    });
    const encoder = device.createCommandEncoder();
    const pass = encoder.beginComputePass();
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, bind);
    pass.dispatchWorkgroups(1);
    pass.end();
    encoder.copyBufferToBuffer(output, 0, readback, 0, 80);
    device.queue.submit([encoder.finish()]);
    await readback.mapAsync(GPUMapMode.READ);
    const values = [...new Float32Array(readback.getMappedRange())];
    readback.unmap();
    expect(values[3]).toBe(1);
    expect(values[0]).toBeCloseTo((-0.55 + (2 - 1.5) * (0.8 / 0.6)) * 0.5 + 0.5, 5);
    expect(values[2]).toBeCloseTo((far - 2) / (far - near), 5);
    for (const [i, weight] of [1, 0.5, 0, 1].entries()) {
      expect(values[i + 4]).toBeCloseTo(weight, 5);
    }
    expect(values.slice(8, 12)).toEqual([0, 0, 1, 1]);
    expect(values.slice(12, 15)).not.toEqual(values.slice(16, 19));
    expect(Math.hypot(...values.slice(12, 15))).toBeCloseTo(1, 6);
    expect(Math.hypot(...values.slice(16, 19))).toBeCloseTo(1, 6);
  } finally {
    device.destroy();
  }
});

it('hits foreground geometry over sky on furthest HZB for water rays and rejects cleared sky fallbacks', async () => {
  const adapter = await navigator.gpu.requestAdapter();
  if (!adapter) throw new Error('SSR trace requires a Dawn adapter');
  const device = await adapter.requestDevice();
  const width = 64;
  const height = 16;
  const depthTex = device.createTexture({
    size: [width, height],
    format: 'depth32float',
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.RENDER_ATTACHMENT,
  });
  // Furthest HZB at half-res (32x8): coarser mips touching sky hold empty depth (1e20).
  const pyramid = device.createTexture({
    size: [width / 2, height / 2],
    mipLevelCount: 6,
    format: 'r32float',
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
  });
  const fallbackOneByOne = device.createTexture({
    size: [1, 1],
    format: 'r32float',
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
  });
  const colorOneByOne = device.createTexture({
    size: [1, 1],
    format: 'rgba16float',
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
  });
  const view = device.createBuffer({
    size: 1424,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  });
  const output = device.createBuffer({
    size: 64,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC,
  });
  const readback = device.createBuffer({
    size: 64,
    usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST,
  });
  const shader = (name: string) =>
    readFileSync(new URL(`../${name}.wgsl`, import.meta.url), 'utf8').replace(/^#.*$/gm, '');
  const common = shader('common');
  const viewType = common.slice(
    common.indexOf('struct AtmosphereMedium'),
    common.indexOf('// Direct Mesh draws'),
  );
  // Seed a thin foreground pillar at x in [28, 34) (depth = 2.0) over cleared sky (depth = 0.0).
  const near = 0.5;
  const far = 10;
  const pillarRevZ = (far - 2.0) / (far - near);
  const seedModule = device.createShaderModule({
    code: `
@vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
  let p = array<vec2f, 3>(vec2f(-1.0), vec2f(3.0, -1.0), vec2f(-1.0, 3.0));
  return vec4f(p[i], 0.0, 1.0);
}
@fragment fn fs(@builtin(position) p: vec4f) -> @builtin(frag_depth) f32 {
  return select(0.0, ${pillarRevZ}, p.x >= 28.0 && p.x < 34.0);
}`,
  });
  const probeModule = device.createShaderModule({
    code: `${viewType}
${shader('depth-pyramid-sample')}
${shader('ssr-ray')}
${shader('ssr-forward')}
@group(0) @binding(0) var<uniform> view: View;
@group(0) @binding(1) var pyramidTex: texture_2d<f32>;
@group(0) @binding(2) var depthTex: texture_depth_2d;
@group(0) @binding(3) var oneByOneDepth: texture_2d<f32>;
@group(0) @binding(4) var oneByOneColor: texture_2d<f32>;
@group(0) @binding(5) var<storage, read_write> output: array<vec4f>;
@compute @workgroup_size(1) fn probe() {
  // Water ray (receiverInDepth=false) marching horizontally across sky into the thin pillar at x in [28, 34).
  // Crosses depth=2.0 right inside the pillar around x=29 (ndc.x=-0.09).
  let hit = traceSsrRayAtDepth(pyramidTex, depthTex, view, vec2u(${width}u, ${height}u),
    vec3f(-0.85, 0.0, 1.45), vec3f(0.8, 0.0, 0.6), 0.0, 8u, false);
  output[0] = vec4f(hit.uv, hit.depth, f32(hit.found));
  // Same ray under temporal jitter (phase > 0) must not drop hits when the last step clamps.
  var jitteredView = view;
  jitteredView.ssrQuality.w = 1.0;
  let jitteredHit = traceSsrRayAtDepth(pyramidTex, depthTex, jitteredView, vec2u(${width}u, ${height}u),
    vec3f(-0.85, 0.0, 1.45), vec3f(0.8, 0.0, 0.6), 0.0, 8u, false);
  // Ray flying over sky only must miss even if coarse HZB contains a nearby finite cell.
  let miss = traceSsrRayAtDepth(pyramidTex, depthTex, view, vec2u(${width}u, ${height}u),
    vec3f(0.25, 0.0, 1.6), vec3f(0.95, 0.0, 0.31225), 0.0, 8u, false);
  output[1] = vec4f(miss.uv, f32(jitteredHit.found), f32(miss.found));
  // forwardSsrWater must return zero on Deferred ssrParams.w == 4.0 and 1x1 fallback textures.
  var deferredView = view;
  deferredView.ssrParams.w = 4.0;
  output[2] = forwardSsrWater(pyramidTex, oneByOneColor, deferredView,
    vec3f(-0.85, 0.0, 1.6), vec3f(0.0, 1.0, 0.0), vec3f(-0.95, 0.0, -0.31225), 0.04);
  var inlineView = view;
  inlineView.ssrParams.w = 2.0;
  output[3] = forwardSsrWater(oneByOneDepth, oneByOneColor, inlineView,
    vec3f(-0.85, 0.0, 1.6), vec3f(0.0, 1.0, 0.0), vec3f(-0.95, 0.0, -0.31225), 0.04);
}`,
  });
  try {
    expect(
      (await probeModule.getCompilationInfo()).messages.filter(({ type }) => type === 'error'),
    ).toEqual([]);
    const viewData = new Float32Array(352);
    viewData.set([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, -1 / (far - near), 0, 0, 0, far / (far - near), 1]);
    viewData.set([near, far, 1, 0, 0, 0, 0, 0, 4, 0.25, 0.6, 1], 228);
    viewData.set([width, height], 28);
    viewData.set([1, 8, 1, 0], 324);
    device.queue.writeBuffer(view, 0, viewData);
    device.queue.writeTexture(
      { texture: fallbackOneByOne },
      new Float32Array([1]),
      { bytesPerRow: 4 },
      [1, 1],
    );
    device.queue.writeTexture(
      { texture: colorOneByOne },
      new Uint16Array([0x3c00, 0x3c00, 0x3c00, 0x3c00]),
      { bytesPerRow: 8 },
      [1, 1],
    );
    // Populate furthest HZB: mip 0 has 2.0 inside pillar [14, 17), 1e20 (sky) elsewhere;
    // coarser mips touching sky stay at 1e20 (exact furthest reduction!).
    for (let level = 0; level < 6; level++) {
      const w = Math.max(1, (width / 2) >> level);
      const h = Math.max(1, (height / 2) >> level);
      const data = new Float32Array(w * h).fill(1e20);
      if (level === 0) {
        for (let y = 0; y < h; y++) {
          for (let x = 14; x < 17; x++) data[y * w + x] = 2.0;
        }
      }
      device.queue.writeTexture(
        { texture: pyramid, mipLevel: level },
        data,
        { bytesPerRow: w * 4, rowsPerImage: h },
        [w, h],
      );
    }
    const seedPipeline = await device.createRenderPipelineAsync({
      layout: 'auto',
      vertex: { module: seedModule, entryPoint: 'vs' },
      fragment: { module: seedModule, entryPoint: 'fs', targets: [] },
      depthStencil: { format: 'depth32float', depthWriteEnabled: true, depthCompare: 'always' },
    });
    const probePipeline = await device.createComputePipelineAsync({
      layout: 'auto',
      compute: { module: probeModule, entryPoint: 'probe' },
    });
    const encoder = device.createCommandEncoder();
    const raster = encoder.beginRenderPass({
      colorAttachments: [],
      depthStencilAttachment: {
        view: depthTex.createView(),
        depthClearValue: 0,
        depthLoadOp: 'clear',
        depthStoreOp: 'store',
      },
    });
    raster.setPipeline(seedPipeline);
    raster.draw(3);
    raster.end();
    const pass = encoder.beginComputePass();
    pass.setPipeline(probePipeline);
    pass.setBindGroup(
      0,
      device.createBindGroup({
        layout: probePipeline.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: { buffer: view } },
          { binding: 1, resource: pyramid.createView() },
          { binding: 2, resource: depthTex.createView() },
          { binding: 3, resource: fallbackOneByOne.createView() },
          { binding: 4, resource: colorOneByOne.createView() },
          { binding: 5, resource: { buffer: output } },
        ],
      }),
    );
    pass.dispatchWorkgroups(1);
    pass.end();
    encoder.copyBufferToBuffer(output, 0, readback, 0, 64);
    device.queue.submit([encoder.finish()]);
    await readback.mapAsync(GPUMapMode.READ);
    const values = [...new Float32Array(readback.getMappedRange())];
    readback.unmap();
    // Water ray hits the thin foreground pillar over sky at x in [28/64, 34/64).
    expect(values[3]).toBe(1);
    expect(values[0]).toBeGreaterThanOrEqual(28 / width - 0.02);
    expect(values[0]).toBeLessThanOrEqual(34 / width + 0.02);
    // Jittered ray still hits; sky-only ray misses.
    expect(values[6]).toBe(1);
    expect(values[7]).toBe(0);
    // forwardSsrWater returns zero on Deferred mode and 1x1 fallback textures.
    expect(values.slice(8, 12)).toEqual([0, 0, 0, 0]);
    expect(values.slice(12, 16)).toEqual([0, 0, 0, 0]);
  } finally {
    device.destroy();
  }
});
