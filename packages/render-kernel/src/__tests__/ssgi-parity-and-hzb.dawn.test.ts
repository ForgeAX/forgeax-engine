/// <reference types="@webgpu/types" />
// Real Dawn GPU pixel readback tests for native render-kernel SSGI:
//   1. Standard-Z vs Reverse-Z Cornell-corner AO occlusion + red 1-bounce diffuse GI parity
//   2. HZB linear-view-distance depth pyramid mip-selected sampling vs raw depth
//   3. 4x MSAA scene depth (`texture_depth_multisampled_2d`) parity
//   4. Temporal reprojection + 3x3 variance-clamped accumulation convergence at low ray budget (1x6)

import { decodeImage } from '@forgeax/engine-rhi-debug';
import {
  buildSsgiApplyWgsl,
  buildSsgiTemporalWgsl,
  buildSsgiTraceWgsl,
} from '@forgeax/engine-shader/feature-ssgi';
import {
  kernelMat4Invert,
  kernelMat4LookAt,
  kernelMat4Multiply,
  kernelMat4Perspective,
  kernelMat4PerspectiveStandard,
} from '@forgeax/engine-shader/kernel-frame';
import { describe, expect, it } from 'vitest';
import {
  packSsgiTraceUniforms,
  SSGI_TEMPORAL_UNIFORM_FLOATS,
  SSGI_TRACE_UNIFORM_FLOATS,
  type SsgiPassConfig,
} from '../pipeline/features/ssgi-feature.js';

const SKIP_DAWN = process.env.FORGEAX_SKIP_DAWN === '1';

// Synthetic Cornell-corner + thin-wall baffle scene:
//   - Quad 0 (0..5): back wall z=-2.2, x in [-1.2, 1.8], y in [-1.4, 1.0], normal (0, 0, 1), neutral grey
//   - Quad 1 (6..11): red side wall x=-1.2, z in [-2.2, 0.4], y in [-1.4, 1.0], normal (1, 0, 0), bright red
//   - Quad 2 (12..17, optional thin wall): narrow baffle at z=-1.1, x in [-0.12, -0.02], y in [-1.4, 0.9]
const CORNER_SCENE_WGSL = /* wgsl */ `
struct SceneUniforms {
  view_proj: mat4x4<f32>,
  view: mat4x4<f32>,
};
@group(0) @binding(0) var<uniform> u_scene: SceneUniforms;

struct VsOut {
  @builtin(position) pos: vec4<f32>,
  @location(0) color: vec3<f32>,
  @location(1) normal_vs: vec3<f32>,
};

struct FsOut {
  @location(0) beauty: vec4<f32>,
  @location(1) normal: vec4<f32>,
};

@vertex
fn vs_main(@builtin(vertex_index) idx: u32) -> VsOut {
  var pos_w = array<vec3<f32>, 18>(
    vec3<f32>(-1.2, -1.4, -2.2), vec3<f32>( 1.8, -1.4, -2.2), vec3<f32>( 1.8,  1.0, -2.2),
    vec3<f32>(-1.2, -1.4, -2.2), vec3<f32>( 1.8,  1.0, -2.2), vec3<f32>(-1.2,  1.0, -2.2),
    vec3<f32>(-1.2, -1.4,  0.4), vec3<f32>(-1.2, -1.4, -2.2), vec3<f32>(-1.2,  1.0, -2.2),
    vec3<f32>(-1.2, -1.4,  0.4), vec3<f32>(-1.2,  1.0, -2.2), vec3<f32>(-1.2,  1.0,  0.4),
    vec3<f32>(-0.12, -1.4, -1.1), vec3<f32>(-0.02, -1.4, -1.1), vec3<f32>(-0.02,  0.9, -1.1),
    vec3<f32>(-0.12, -1.4, -1.1), vec3<f32>(-0.02,  0.9, -1.1), vec3<f32>(-0.12,  0.9, -1.1),
  );
  let is_red_wall = idx >= 6u && idx < 12u;
  let wp = pos_w[idx];
  let wn = select(vec3<f32>(0.0, 0.0, 1.0), vec3<f32>(1.0, 0.0, 0.0), is_red_wall);
  let col = select(vec3<f32>(0.22, 0.22, 0.22), vec3<f32>(3.2, 0.06, 0.04), is_red_wall);
  let n_vs = normalize((u_scene.view * vec4<f32>(wn, 0.0)).xyz);
  return VsOut(u_scene.view_proj * vec4<f32>(wp, 1.0), col, n_vs);
}

@fragment
fn fs_main(in: VsOut) -> FsOut {
  return FsOut(
    vec4<f32>(in.color, 1.0),
    vec4<f32>(normalize(in.normal_vs) * 0.5 + vec3<f32>(0.5), 1.0),
  );
}
`;

const DEPTH_TO_HZB_SEED_WGSL = /* wgsl */ `
struct SeedParams {
  near_val: f32,
  far_val: f32,
  src_w: f32,
  src_h: f32,
};
@group(0) @binding(0) var<uniform> u_seed: SeedParams;
@group(0) @binding(1) var t_depth: texture_depth_2d;

@vertex
fn vs_main(@builtin(vertex_index) i: u32) -> @builtin(position) vec4<f32> {
  let p = vec2<f32>(f32((i << 1u) & 2u), f32(i & 2u));
  return vec4<f32>(p * 2.0 - 1.0, 0.0, 1.0);
}

@fragment
fn fs_main(@builtin(position) pos: vec4<f32>) -> @location(0) vec4<f32> {
  let src_dims = vec2<i32>(i32(u_seed.src_w), i32(u_seed.src_h));
  let base = vec2<i32>(pos.xy) * 2;
  var farthest = 1.0;
  for (var dy: i32 = 0; dy < 2; dy = dy + 1) {
    for (var dx: i32 = 0; dx < 2; dx = dx + 1) {
      let c = clamp(base + vec2<i32>(dx, dy), vec2<i32>(0), src_dims - vec2<i32>(1));
      let d = textureLoad(t_depth, c, 0);
      farthest = min(farthest, d);
    }
  }
  if (farthest <= 1e-6) {
    return vec4<f32>(3.402823e+38, 0.0, 0.0, 1.0);
  }
  let linear_dist = u_seed.near_val / (farthest + (1.0 - farthest) * (u_seed.near_val / u_seed.far_val));
  return vec4<f32>(linear_dist, 0.0, 0.0, 1.0);
}
`;

const HZB_REDUCE_WGSL = /* wgsl */ `
@group(0) @binding(0) var t_prev: texture_2d<f32>;

@vertex
fn vs_main(@builtin(vertex_index) i: u32) -> @builtin(position) vec4<f32> {
  let p = vec2<f32>(f32((i << 1u) & 2u), f32(i & 2u));
  return vec4<f32>(p * 2.0 - 1.0, 0.0, 1.0);
}

@fragment
fn fs_main(@builtin(position) pos: vec4<f32>) -> @location(0) vec4<f32> {
  let dims = vec2<i32>(textureDimensions(t_prev, 0));
  let base = vec2<i32>(pos.xy) * 2;
  var farthest = 0.0;
  for (var dy: i32 = 0; dy < 2; dy = dy + 1) {
    for (var dx: i32 = 0; dx < 2; dx = dx + 1) {
      let c = clamp(base + vec2<i32>(dx, dy), vec2<i32>(0), dims - vec2<i32>(1));
      farthest = max(farthest, textureLoad(t_prev, c, 0).r);
    }
  }
  return vec4<f32>(farthest, 0.0, 0.0, 1.0);
}
`;

interface RenderedCornerScene {
  readonly beauty: GPUTexture;
  readonly normal: GPUTexture;
  readonly depth: GPUTexture;
  readonly hzb?: GPUTexture | undefined;
  readonly view: Float32Array;
  readonly proj: Float32Array;
  readonly viewProj: Float32Array;
  dispose(): void;
}

function renderCornerScene(
  device: GPUDevice,
  opts: {
    readonly width: number;
    readonly height: number;
    readonly reverseZ: boolean;
    readonly sampleCount: 1 | 4;
    readonly buildHzb?: boolean | undefined;
    readonly includeThinWall?: boolean | undefined;
  },
): RenderedCornerScene {
  const { width, height, reverseZ, sampleCount } = opts;
  const near = 0.1;
  const far = 50.0;
  const view = kernelMat4LookAt(
    [0.2, -0.1, 1.4],
    [-0.35, -0.2, -2.2],
    [0, 1, 0],
    new Float32Array(16),
  );
  const proj = reverseZ
    ? kernelMat4Perspective(Math.PI / 3, width / height, near, far, new Float32Array(16))
    : kernelMat4PerspectiveStandard(Math.PI / 3, width / height, near, far, new Float32Array(16));
  const viewProj = kernelMat4Multiply(proj, view, new Float32Array(16));

  const beauty = device.createTexture({
    size: [width, height],
    format: 'rgba16float',
    usage:
      GPUTextureUsage.RENDER_ATTACHMENT |
      GPUTextureUsage.TEXTURE_BINDING |
      GPUTextureUsage.COPY_SRC,
  });
  const normal = device.createTexture({
    size: [width, height],
    format: 'rgba8unorm',
    usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
  });
  const depth = device.createTexture({
    size: [width, height],
    sampleCount,
    format: 'depth32float',
    usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
  });
  const msaaBeauty =
    sampleCount === 4
      ? device.createTexture({
          size: [width, height],
          sampleCount: 4,
          format: 'rgba16float',
          usage: GPUTextureUsage.RENDER_ATTACHMENT,
        })
      : undefined;
  const msaaNormal =
    sampleCount === 4
      ? device.createTexture({
          size: [width, height],
          sampleCount: 4,
          format: 'rgba8unorm',
          usage: GPUTextureUsage.RENDER_ATTACHMENT,
        })
      : undefined;

  const uboData = new Float32Array(32);
  uboData.set(viewProj, 0);
  uboData.set(view, 16);
  const ubo = device.createBuffer({
    size: uboData.byteLength,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  });
  device.queue.writeBuffer(ubo, 0, uboData);

  const mod = device.createShaderModule({ code: CORNER_SCENE_WGSL });
  const pip = device.createRenderPipeline({
    layout: 'auto',
    vertex: { module: mod, entryPoint: 'vs_main' },
    fragment: {
      module: mod,
      entryPoint: 'fs_main',
      targets: [{ format: 'rgba16float' }, { format: 'rgba8unorm' }],
    },
    primitive: { topology: 'triangle-list', cullMode: 'none' },
    depthStencil: {
      format: 'depth32float',
      depthWriteEnabled: true,
      depthCompare: reverseZ ? 'greater' : 'less',
    },
    multisample: { count: sampleCount },
  });
  const bg = device.createBindGroup({
    layout: pip.getBindGroupLayout(0),
    entries: [{ binding: 0, resource: { buffer: ubo } }],
  });

  const enc = device.createCommandEncoder();
  const pass = enc.beginRenderPass({
    colorAttachments: [
      {
        view: (msaaBeauty ?? beauty).createView(),
        resolveTarget: msaaBeauty !== undefined ? beauty.createView() : undefined,
        loadOp: 'clear',
        storeOp: 'store',
        clearValue: { r: 0, g: 0, b: 0, a: 1 },
      },
      {
        view: (msaaNormal ?? normal).createView(),
        resolveTarget: msaaNormal !== undefined ? normal.createView() : undefined,
        loadOp: 'clear',
        storeOp: 'store',
        clearValue: { r: 0, g: 0, b: 0, a: 0 },
      },
    ],
    depthStencilAttachment: {
      view: depth.createView(),
      depthLoadOp: 'clear',
      depthStoreOp: 'store',
      depthClearValue: reverseZ ? 0.0 : 1.0,
    },
  });
  pass.setPipeline(pip);
  pass.setBindGroup(0, bg);
  pass.draw(opts.includeThinWall === true ? 18 : 12);
  pass.end();

  let hzb: GPUTexture | undefined;
  const extraBufs: GPUBuffer[] = [ubo];
  if (opts.buildHzb === true && reverseZ && sampleCount === 1) {
    const halfW = Math.max(1, Math.floor(width / 2));
    const halfH = Math.max(1, Math.floor(height / 2));
    const mipCount = Math.max(1, Math.floor(Math.log2(Math.max(halfW, halfH))) + 1);
    hzb = device.createTexture({
      size: [halfW, halfH],
      mipLevelCount: mipCount,
      format: 'r32float',
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
    });
    const seedUboData = new Float32Array([near, far, width, height]);
    const seedUbo = device.createBuffer({
      size: 16,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    device.queue.writeBuffer(seedUbo, 0, seedUboData);
    extraBufs.push(seedUbo);

    const seedMod = device.createShaderModule({ code: DEPTH_TO_HZB_SEED_WGSL });
    const seedPip = device.createRenderPipeline({
      layout: 'auto',
      vertex: { module: seedMod, entryPoint: 'vs_main' },
      fragment: { module: seedMod, entryPoint: 'fs_main', targets: [{ format: 'r32float' }] },
    });
    const seedBg = device.createBindGroup({
      layout: seedPip.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: seedUbo } },
        { binding: 1, resource: depth.createView() },
      ],
    });
    const sp = enc.beginRenderPass({
      colorAttachments: [
        {
          view: hzb.createView({ baseMipLevel: 0, mipLevelCount: 1 }),
          loadOp: 'clear',
          storeOp: 'store',
          clearValue: { r: 3.4e38, g: 0, b: 0, a: 1 },
        },
      ],
    });
    sp.setPipeline(seedPip);
    sp.setBindGroup(0, seedBg);
    sp.draw(3);
    sp.end();

    const redMod = device.createShaderModule({ code: HZB_REDUCE_WGSL });
    const redPip = device.createRenderPipeline({
      layout: 'auto',
      vertex: { module: redMod, entryPoint: 'vs_main' },
      fragment: { module: redMod, entryPoint: 'fs_main', targets: [{ format: 'r32float' }] },
    });
    for (let m = 1; m < mipCount; m++) {
      const rBg = device.createBindGroup({
        layout: redPip.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: hzb.createView({ baseMipLevel: m - 1, mipLevelCount: 1 }) },
        ],
      });
      const rp = enc.beginRenderPass({
        colorAttachments: [
          {
            view: hzb.createView({ baseMipLevel: m, mipLevelCount: 1 }),
            loadOp: 'clear',
            storeOp: 'store',
            clearValue: { r: 3.4e38, g: 0, b: 0, a: 1 },
          },
        ],
      });
      rp.setPipeline(redPip);
      rp.setBindGroup(0, rBg);
      rp.draw(3);
      rp.end();
    }
  }

  device.queue.submit([enc.finish()]);
  return {
    beauty,
    normal,
    depth,
    hzb,
    view,
    proj,
    viewProj,
    dispose() {
      beauty.destroy();
      normal.destroy();
      depth.destroy();
      msaaBeauty?.destroy();
      msaaNormal?.destroy();
      hzb?.destroy();
      for (const b of extraBufs) b.destroy();
    },
  };
}

async function readbackGpuTextureBytes(
  device: GPUDevice,
  tex: GPUTexture,
  width: number,
  height: number,
  bytesPerTexel: number,
): Promise<Uint8Array> {
  const rowBytes = width * bytesPerTexel;
  const bytesPerRow = Math.ceil(rowBytes / 256) * 256;
  const staging = device.createBuffer({
    size: bytesPerRow * height,
    usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
  });
  const enc = device.createCommandEncoder();
  enc.copyTextureToBuffer(
    { texture: tex },
    { buffer: staging, bytesPerRow, rowsPerImage: height },
    { width, height, depthOrArrayLayers: 1 },
  );
  device.queue.submit([enc.finish()]);
  await staging.mapAsync(GPUMapMode.READ);
  const mapped = new Uint8Array(staging.getMappedRange());
  const out = new Uint8Array(rowBytes * height);
  for (let y = 0; y < height; y++) {
    out.set(mapped.subarray(y * bytesPerRow, y * bytesPerRow + rowBytes), y * rowBytes);
  }
  staging.unmap();
  staging.destroy();
  return out;
}

async function acquireGpuDevice(): Promise<GPUDevice | undefined> {
  const adapter = await navigator.gpu?.requestAdapter();
  if (!adapter) return undefined;
  return adapter.requestDevice();
}

async function readbackRgbaFloat(
  device: GPUDevice,
  tex: GPUTexture,
  width: number,
  height: number,
  format: 'rgba8unorm' | 'rgba16float',
): Promise<Float32Array> {
  const bytes = await readbackGpuTextureBytes(
    device,
    tex,
    width,
    height,
    format === 'rgba16float' ? 8 : 4,
  );
  const img = decodeImage(bytes, { format, width, height });
  if (!img.ok) throw new Error(`decodeImage failed: ${img.error.message}`);
  return img.value.data;
}

function sampleRegionMean(
  rgba: Float32Array,
  width: number,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
): readonly [number, number, number] {
  let r = 0;
  let g = 0;
  let b = 0;
  let n = 0;
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const i = (y * width + x) * 4;
      r += rgba[i] ?? 0;
      g += rgba[i + 1] ?? 0;
      b += rgba[i + 2] ?? 0;
      n++;
    }
  }
  const inv = n > 0 ? 1 / n : 0;
  return [r * inv, g * inv, b * inv];
}

function sampleRegionVariance(
  rgba: Float32Array,
  width: number,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  channel: number,
): number {
  let sum = 0;
  let sum2 = 0;
  let n = 0;
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const v = rgba[(y * width + x) * 4 + channel] ?? 0;
      sum += v;
      sum2 += v * v;
      n++;
    }
  }
  if (n === 0) return 0;
  const mean = sum / n;
  return Math.max(0, sum2 / n - mean * mean);
}

async function runSsgiTracePass(
  device: GPUDevice,
  scene: RenderedCornerScene,
  opts: {
    readonly width: number;
    readonly height: number;
    readonly msaaDepth: boolean;
    readonly useHzb: boolean;
    readonly config?: SsgiPassConfig | undefined;
    readonly frameIndex?: number | undefined;
  },
): Promise<{ readonly ao: Float32Array; readonly gi: Float32Array }> {
  const { width, height, msaaDepth, useHzb } = opts;
  const aoTex = device.createTexture({
    size: [width, height],
    format: 'rgba8unorm',
    usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC,
  });
  const giTex = device.createTexture({
    size: [width, height],
    format: 'rgba16float',
    usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC,
  });
  const sampler = device.createSampler({
    magFilter: 'linear',
    minFilter: 'linear',
    addressModeU: 'clamp-to-edge',
    addressModeV: 'clamp-to-edge',
  });
  const uboData = packSsgiTraceUniforms(
    {
      proj: scene.proj,
      view: scene.view,
      width,
      height,
      useGBufferNormal: true,
      useHzb,
      frameIndex: opts.frameIndex ?? 0,
      config: {
        sliceCount: 2,
        stepCount: 12,
        radius: 14,
        thickness: 1.0,
        aoIntensity: 1.0,
        giIntensity: 10.0,
        normalEncoding: 'view-packed',
        ...opts.config,
      },
    },
    new Float32Array(SSGI_TRACE_UNIFORM_FLOATS),
  );
  const ubo = device.createBuffer({
    size: uboData.byteLength,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  });
  device.queue.writeBuffer(ubo, 0, uboData);

  const mod = device.createShaderModule({
    code: buildSsgiTraceWgsl({ msaaDepth, hasHzb: useHzb }),
  });
  const pip = device.createRenderPipeline({
    layout: 'auto',
    vertex: { module: mod, entryPoint: 'vs_main' },
    fragment: {
      module: mod,
      entryPoint: 'fs_main',
      targets: [{ format: 'rgba8unorm' }, { format: 'rgba16float' }],
    },
  });

  const entries: GPUBindGroupEntry[] = [
    { binding: 0, resource: { buffer: ubo } },
    { binding: 1, resource: sampler },
    { binding: 2, resource: scene.beauty.createView() },
    { binding: 3, resource: scene.depth.createView() },
    { binding: 4, resource: scene.normal.createView() },
  ];
  if (useHzb && scene.hzb !== undefined) {
    entries.push({ binding: 5, resource: scene.hzb.createView() });
  }
  const bg = device.createBindGroup({ layout: pip.getBindGroupLayout(0), entries });

  const enc = device.createCommandEncoder();
  const pass = enc.beginRenderPass({
    colorAttachments: [
      {
        view: aoTex.createView(),
        loadOp: 'clear',
        storeOp: 'store',
        clearValue: { r: 1, g: 1, b: 1, a: 1 },
      },
      {
        view: giTex.createView(),
        loadOp: 'clear',
        storeOp: 'store',
        clearValue: { r: 0, g: 0, b: 0, a: 1 },
      },
    ],
  });
  pass.setPipeline(pip);
  pass.setBindGroup(0, bg);
  pass.draw(3);
  pass.end();
  device.queue.submit([enc.finish()]);

  const ao = await readbackRgbaFloat(device, aoTex, width, height, 'rgba8unorm');
  const gi = await readbackRgbaFloat(device, giTex, width, height, 'rgba16float');
  aoTex.destroy();
  giTex.destroy();
  ubo.destroy();
  return { ao, gi };
}

describe.skipIf(SKIP_DAWN)('render-kernel native SSGI (Dawn GPU pixel readback)', () => {
  it('achieves Standard-Z & Reverse-Z parity for corner AO occlusion, red 1-bounce GI, and sky preservation', async () => {
    const device = await acquireGpuDevice();
    expect(device).toBeTruthy();
    if (!device) return;
    const W = 128;
    const H = 128;

    const stdScene = renderCornerScene(device, {
      width: W,
      height: H,
      reverseZ: false,
      sampleCount: 1,
    });
    const revScene = renderCornerScene(device, {
      width: W,
      height: H,
      reverseZ: true,
      sampleCount: 1,
    });

    try {
      const stdOut = await runSsgiTracePass(device, stdScene, {
        width: W,
        height: H,
        msaaDepth: false,
        useHzb: false,
      });
      const revOut = await runSsgiTracePass(device, revScene, {
        width: W,
        height: H,
        msaaDepth: false,
        useHzb: false,
      });

      // Sky strip at top rows (y in [2, 10])
      const stdSkyAo = sampleRegionMean(stdOut.ao, W, 20, 2, 108, 10)[0];
      const revSkyAo = sampleRegionMean(revOut.ao, W, 20, 2, 108, 10)[0];
      const stdSkyGi = sampleRegionMean(stdOut.gi, W, 20, 2, 108, 10);
      const revSkyGi = sampleRegionMean(revOut.gi, W, 20, 2, 108, 10);
      expect(stdSkyAo).toBeGreaterThan(0.99);
      expect(revSkyAo).toBeGreaterThan(0.99);
      expect(stdSkyGi[0]).toBeLessThan(0.001);
      expect(revSkyGi[0]).toBeLessThan(0.001);

      // Corner receiver region on neutral back wall right next to red side wall
      const stdCornerAo = sampleRegionMean(stdOut.ao, W, 38, 56, 62, 84)[0];
      const revCornerAo = sampleRegionMean(revOut.ao, W, 38, 56, 62, 84)[0];
      const stdCornerGi = sampleRegionMean(stdOut.gi, W, 38, 56, 62, 84);
      const revCornerGi = sampleRegionMean(revOut.gi, W, 38, 56, 62, 84);

      expect(stdCornerAo).toBeLessThan(0.88);
      expect(revCornerAo).toBeLessThan(0.88);
      expect(Math.abs(stdCornerAo - revCornerAo)).toBeLessThan(0.03);

      // Strong red 1-bounce GI onto neutral wall, strictly red-dominant
      expect(stdCornerGi[0]).toBeGreaterThan(0.15);
      expect(revCornerGi[0]).toBeGreaterThan(0.15);
      expect(stdCornerGi[0]).toBeGreaterThan(stdCornerGi[1] * 3.0);
      expect(revCornerGi[0]).toBeGreaterThan(revCornerGi[1] * 3.0);
      expect(Math.abs(stdCornerGi[0] - revCornerGi[0])).toBeLessThan(0.08);
    } finally {
      stdScene.dispose();
      revScene.dispose();
      device.destroy();
    }
  });

  it('reuses linear-view HZB depth pyramid mips on Reverse-Z and supports 4x MSAA scene depth', async () => {
    const device = await acquireGpuDevice();
    expect(device).toBeTruthy();
    if (!device) return;
    const W = 128;
    const H = 128;

    const hzbScene = renderCornerScene(device, {
      width: W,
      height: H,
      reverseZ: true,
      sampleCount: 1,
      buildHzb: true,
    });
    const msaaScene = renderCornerScene(device, {
      width: W,
      height: H,
      reverseZ: true,
      sampleCount: 4,
    });

    try {
      const rawRef = await runSsgiTracePass(device, hzbScene, {
        width: W,
        height: H,
        msaaDepth: false,
        useHzb: false,
      });
      const hzbOut = await runSsgiTracePass(device, hzbScene, {
        width: W,
        height: H,
        msaaDepth: false,
        useHzb: true,
        config: { hzbMode: 'linear-view' },
      });
      const msaaOut = await runSsgiTracePass(device, msaaScene, {
        width: W,
        height: H,
        msaaDepth: true,
        useHzb: false,
      });

      const refAo = sampleRegionMean(rawRef.ao, W, 38, 56, 62, 84)[0];
      const hzbAo = sampleRegionMean(hzbOut.ao, W, 38, 56, 62, 84)[0];
      const hzbGi = sampleRegionMean(hzbOut.gi, W, 38, 56, 62, 84);
      const msaaAo = sampleRegionMean(msaaOut.ao, W, 38, 56, 62, 84)[0];
      const msaaGi = sampleRegionMean(msaaOut.gi, W, 38, 56, 62, 84);

      expect(hzbAo).toBeLessThan(0.88);
      expect(Math.abs(hzbAo - refAo)).toBeLessThan(0.1);
      expect(hzbGi[0]).toBeGreaterThan(0.12);
      expect(hzbGi[0]).toBeGreaterThan(hzbGi[1] * 3.0);
      expect(sampleRegionMean(hzbOut.ao, W, 20, 2, 108, 10)[0]).toBeGreaterThan(0.99);

      expect(msaaAo).toBeLessThan(0.88);
      expect(Math.abs(msaaAo - refAo)).toBeLessThan(0.05);
      expect(msaaGi[0]).toBeGreaterThan(0.15);
      expect(msaaGi[0]).toBeGreaterThan(msaaGi[1] * 3.0);
    } finally {
      hzbScene.dispose();
      msaaScene.dispose();
      device.destroy();
    }
  });

  it('compares hasHzb=true vs hasHzb=false on thin-wall + corner scene without dark halos or light-leak bias', async () => {
    const device = await acquireGpuDevice();
    expect(device).toBeTruthy();
    if (!device) return;
    const W = 128;
    const H = 128;
    const thinScene = renderCornerScene(device, {
      width: W,
      height: H,
      reverseZ: true,
      sampleCount: 1,
      buildHzb: true,
      includeThinWall: true,
    });

    try {
      const rawOut = await runSsgiTracePass(device, thinScene, {
        width: W,
        height: H,
        msaaDepth: false,
        useHzb: false,
      });
      const hzbOut = await runSsgiTracePass(device, thinScene, {
        width: W,
        height: H,
        msaaDepth: false,
        useHzb: true,
        config: { hzbMode: 'linear-view' },
      });

      // 1. Corner region (left of thin baffle): AO and red 1-bounce GI stay accurate
      const rawCornerAo = sampleRegionMean(rawOut.ao, W, 38, 56, 56, 84)[0];
      const hzbCornerAo = sampleRegionMean(hzbOut.ao, W, 38, 56, 56, 84)[0];
      const hzbCornerGi = sampleRegionMean(hzbOut.gi, W, 38, 56, 56, 84);
      expect(hzbCornerAo).toBeLessThan(0.88);
      expect(Math.abs(hzbCornerAo - rawCornerAo)).toBeLessThan(0.08);
      expect(hzbCornerGi[0]).toBeGreaterThan(0.12);

      // 2. Back wall right of thin foreground baffle: furthest-depth HZB must NOT cause dark
      // over-occlusion halos or false light-leak bias relative to raw-depth reference.
      const rawBehindAo = sampleRegionMean(rawOut.ao, W, 78, 56, 108, 84)[0];
      const hzbBehindAo = sampleRegionMean(hzbOut.ao, W, 78, 56, 108, 84)[0];
      const rawBehindGi = sampleRegionMean(rawOut.gi, W, 78, 56, 108, 84);
      const hzbBehindGi = sampleRegionMean(hzbOut.gi, W, 78, 56, 108, 84);

      expect(hzbBehindAo).toBeGreaterThanOrEqual(rawBehindAo - 0.02);
      expect(Math.abs(hzbBehindAo - rawBehindAo)).toBeLessThan(0.1);
      expect(Math.abs(hzbBehindGi[0] - rawBehindGi[0])).toBeLessThan(0.08);
      expect(hzbBehindGi[0]).toBeLessThan(hzbCornerGi[0] * 0.75);
    } finally {
      thinScene.dispose();
      device.destroy();
    }
  });

  it('converges low-budget 1x6 SSGI temporally and composites AO + GI into HDR via buildSsgiApplyWgsl', async () => {
    const device = await acquireGpuDevice();
    expect(device).toBeTruthy();
    if (!device) return;
    const W = 128;
    const H = 128;
    const scene = renderCornerScene(device, {
      width: W,
      height: H,
      reverseZ: true,
      sampleCount: 1,
    });

    const sampler = device.createSampler({
      magFilter: 'linear',
      minFilter: 'linear',
      addressModeU: 'clamp-to-edge',
      addressModeV: 'clamp-to-edge',
    });
    const rawAo = device.createTexture({
      size: [W, H],
      format: 'rgba8unorm',
      usage:
        GPUTextureUsage.RENDER_ATTACHMENT |
        GPUTextureUsage.TEXTURE_BINDING |
        GPUTextureUsage.COPY_SRC,
    });
    const rawGi = device.createTexture({
      size: [W, H],
      format: 'rgba16float',
      usage:
        GPUTextureUsage.RENDER_ATTACHMENT |
        GPUTextureUsage.TEXTURE_BINDING |
        GPUTextureUsage.COPY_SRC,
    });
    const histAo = [0, 1].map(() =>
      device.createTexture({
        size: [W, H],
        format: 'rgba8unorm',
        usage:
          GPUTextureUsage.RENDER_ATTACHMENT |
          GPUTextureUsage.TEXTURE_BINDING |
          GPUTextureUsage.COPY_SRC,
      }),
    );
    const histGi = [0, 1].map(() =>
      device.createTexture({
        size: [W, H],
        format: 'rgba16float',
        usage:
          GPUTextureUsage.RENDER_ATTACHMENT |
          GPUTextureUsage.TEXTURE_BINDING |
          GPUTextureUsage.COPY_SRC,
      }),
    );
    const litHdr = device.createTexture({
      size: [W, H],
      format: 'rgba16float',
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC,
    });

    const traceMod = device.createShaderModule({
      code: buildSsgiTraceWgsl({ msaaDepth: false, hasHzb: false }),
    });
    const tracePip = device.createRenderPipeline({
      layout: 'auto',
      vertex: { module: traceMod, entryPoint: 'vs_main' },
      fragment: {
        module: traceMod,
        entryPoint: 'fs_main',
        targets: [{ format: 'rgba8unorm' }, { format: 'rgba16float' }],
      },
    });
    const tempMod = device.createShaderModule({ code: buildSsgiTemporalWgsl(false) });
    const tempPip = device.createRenderPipeline({
      layout: 'auto',
      vertex: { module: tempMod, entryPoint: 'vs_main' },
      fragment: {
        module: tempMod,
        entryPoint: 'fs_main',
        targets: [{ format: 'rgba8unorm' }, { format: 'rgba16float' }],
      },
    });
    const applyMod = device.createShaderModule({ code: buildSsgiApplyWgsl() });
    const applyPip = device.createRenderPipeline({
      layout: 'auto',
      vertex: { module: applyMod, entryPoint: 'vs_main' },
      fragment: {
        module: applyMod,
        entryPoint: 'fs_main',
        targets: [{ format: 'rgba16float' }],
      },
    });

    const traceUbo = device.createBuffer({
      size: SSGI_TRACE_UNIFORM_FLOATS * 4,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    const tempUbo = device.createBuffer({
      size: SSGI_TEMPORAL_UNIFORM_FLOATS * 4,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    const applyUbo = device.createBuffer({
      size: 16,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    device.queue.writeBuffer(applyUbo, 0, new Float32Array([1.0, 1.0, 1.0, 0.0]));

    const invVp = kernelMat4Invert(scene.viewProj, new Float32Array(16));
    let frame0GiVar = 0;
    let frame5GiVar = 0;

    try {
      for (let f = 0; f < 6; f++) {
        const readIdx = f & 1;
        const writeIdx = (f + 1) & 1;
        const traceData = packSsgiTraceUniforms(
          {
            proj: scene.proj,
            view: scene.view,
            width: W,
            height: H,
            useGBufferNormal: true,
            useHzb: false,
            frameIndex: f,
            config: {
              sliceCount: 1,
              stepCount: 6,
              radius: 14,
              thickness: 1.0,
              aoIntensity: 1.0,
              giIntensity: 10.0,
              useTemporalFiltering: true,
              normalEncoding: 'view-packed',
            },
          },
          new Float32Array(SSGI_TRACE_UNIFORM_FLOATS),
        );
        device.queue.writeBuffer(traceUbo, 0, traceData);

        const tempData = new Float32Array(SSGI_TEMPORAL_UNIFORM_FLOATS);
        tempData.set(invVp, 0);
        tempData.set(scene.viewProj, 16);
        tempData[32] = f === 0 ? 0 : 0.85;
        tempData[33] = 0;
        tempData[34] = 1;
        tempData[35] = 1.5;
        tempData[36] = W;
        tempData[37] = H;
        tempData[38] = 1 / W;
        tempData[39] = 1 / H;
        device.queue.writeBuffer(tempUbo, 0, tempData);

        const enc = device.createCommandEncoder();
        const tp = enc.beginRenderPass({
          colorAttachments: [
            {
              view: rawAo.createView(),
              loadOp: 'clear',
              storeOp: 'store',
              clearValue: { r: 1, g: 1, b: 1, a: 1 },
            },
            {
              view: rawGi.createView(),
              loadOp: 'clear',
              storeOp: 'store',
              clearValue: { r: 0, g: 0, b: 0, a: 1 },
            },
          ],
        });
        tp.setPipeline(tracePip);
        tp.setBindGroup(
          0,
          device.createBindGroup({
            layout: tracePip.getBindGroupLayout(0),
            entries: [
              { binding: 0, resource: { buffer: traceUbo } },
              { binding: 1, resource: sampler },
              { binding: 2, resource: scene.beauty.createView() },
              { binding: 3, resource: scene.depth.createView() },
              { binding: 4, resource: scene.normal.createView() },
            ],
          }),
        );
        tp.draw(3);
        tp.end();

        const readAo = histAo[readIdx];
        const writeAo = histAo[writeIdx];
        const readGi = histGi[readIdx];
        const writeGi = histGi[writeIdx];
        if (!readAo || !writeAo || !readGi || !writeGi) throw new Error('missing history textures');
        const fp = enc.beginRenderPass({
          colorAttachments: [
            {
              view: writeAo.createView(),
              loadOp: 'clear',
              storeOp: 'store',
              clearValue: { r: 1, g: 1, b: 1, a: 1 },
            },
            {
              view: writeGi.createView(),
              loadOp: 'clear',
              storeOp: 'store',
              clearValue: { r: 0, g: 0, b: 0, a: 1 },
            },
          ],
        });
        fp.setPipeline(tempPip);
        fp.setBindGroup(
          0,
          device.createBindGroup({
            layout: tempPip.getBindGroupLayout(0),
            entries: [
              { binding: 0, resource: { buffer: tempUbo } },
              { binding: 1, resource: sampler },
              { binding: 2, resource: rawAo.createView() },
              { binding: 3, resource: rawGi.createView() },
              { binding: 4, resource: readAo.createView() },
              { binding: 5, resource: readGi.createView() },
              { binding: 6, resource: scene.depth.createView() },
              { binding: 7, resource: rawAo.createView() },
            ],
          }),
        );
        fp.draw(3);
        fp.end();
        device.queue.submit([enc.finish()]);

        if (f === 0 || f === 5) {
          const giPixels = await readbackRgbaFloat(device, writeGi, W, H, 'rgba16float');
          const v = sampleRegionVariance(giPixels, W, 38, 56, 62, 84, 0);
          if (f === 0) frame0GiVar = v;
          else frame5GiVar = v;
        }
      }

      // Composite final accumulated AO + GI into HDR scene color
      const finalWriteIdx = 6 & 1; // f=5 wrote to (5+1)&1 = 0
      const finalAo = histAo[finalWriteIdx];
      const finalGi = histGi[finalWriteIdx];
      if (!finalAo || !finalGi) throw new Error('missing final history textures');
      const encApply = device.createCommandEncoder();
      const ap = encApply.beginRenderPass({
        colorAttachments: [
          {
            view: litHdr.createView(),
            loadOp: 'clear',
            storeOp: 'store',
            clearValue: { r: 0, g: 0, b: 0, a: 1 },
          },
        ],
      });
      ap.setPipeline(applyPip);
      ap.setBindGroup(
        0,
        device.createBindGroup({
          layout: applyPip.getBindGroupLayout(0),
          entries: [
            { binding: 0, resource: { buffer: applyUbo } },
            { binding: 1, resource: sampler },
            { binding: 2, resource: scene.beauty.createView() },
            { binding: 3, resource: finalAo.createView() },
            { binding: 4, resource: finalGi.createView() },
            { binding: 5, resource: scene.beauty.createView() },
          ],
        }),
      );
      ap.draw(3);
      ap.end();
      device.queue.submit([encApply.finish()]);

      const basePixels = await readbackRgbaFloat(device, scene.beauty, W, H, 'rgba16float');
      const litPixels = await readbackRgbaFloat(device, litHdr, W, H, 'rgba16float');
      const baseMean = sampleRegionMean(basePixels, W, 38, 56, 62, 84);
      const litMean = sampleRegionMean(litPixels, W, 38, 56, 62, 84);

      expect(frame5GiVar).toBeLessThan(frame0GiVar);
      // Red indirect bounce lifts the neutral back wall's red channel above base beauty
      expect(litMean[0]).toBeGreaterThan(baseMean[0] + 0.08);
      expect(litMean[0]).toBeGreaterThan(litMean[1] * 1.4);
    } finally {
      scene.dispose();
      rawAo.destroy();
      rawGi.destroy();
      for (const t of histAo) t.destroy();
      for (const t of histGi) t.destroy();
      litHdr.destroy();
      traceUbo.destroy();
      tempUbo.destroy();
      applyUbo.destroy();
      device.destroy();
    }
  });
});
