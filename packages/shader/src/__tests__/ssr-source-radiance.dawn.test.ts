import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, expect, it } from 'vitest';
import {
  KERNEL_SSR_VIEW_UBO_BYTES,
  SSR_COMPOSE_WGSL,
  SSR_DEFERRED_HIT_COLOR_DOWNSAMPLE_WGSL,
  SSR_REFLECTION_MIP_COMPUTE_WGSL,
  SSR_TEMPORAL_COMPUTE_WGSL,
  SSR_TRACE_COMPUTE_WGSL,
} from '../ssr-wgsl.js';

const W = 64;
const H = 64;
const HW = W / 2;
const HH = H / 2;
const NEAR = 0.5;
const FAR = 10;

const ORTHO_VP = new Float32Array([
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
  -1 / (FAR - NEAR),
  0,
  0,
  0,
  FAR / (FAR - NEAR),
  1,
]);
const ORTHO_INV_VP = new Float32Array([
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
  -(FAR - NEAR),
  0,
  0,
  0,
  FAR,
  1,
]);

function revZ(z: number): number {
  return (FAR - z) / (FAR - NEAR);
}

function packFullGbufferNormal(
  nx: number,
  ny: number,
  nz: number,
  roughness: number,
): readonly [number, number] {
  const len = Math.hypot(nx, ny, nz);
  const ux = Math.round(Math.min(1, Math.max(0, (nx / len) * 0.5 + 0.5)) * 1023);
  const uy = Math.round(Math.min(1, Math.max(0, (ny / len) * 0.5 + 0.5)) * 1023);
  const uz = Math.round(Math.min(1, Math.max(0, (nz / len) * 0.5 + 0.5)) * 1023);
  const r8 = Math.round(Math.min(1, Math.max(0, roughness)) * 255);
  return [(ux | (uy << 10) | (uz << 20) | 0x40000000) >>> 0, (r8 | (255 << 8)) >>> 0];
}

function encodeF16(value: number): number {
  const f32 = new Float32Array(1);
  const u32 = new Uint32Array(f32.buffer);
  f32[0] = value;
  const x = u32[0] ?? 0;
  const sign = (x >>> 16) & 0x8000;
  const exp = ((x >>> 23) & 0xff) - 127 + 15;
  let mant = x & 0x7fffff;
  if (exp <= 0) {
    if (exp < -10) return sign;
    mant = (mant | 0x800000) >>> (1 - exp);
    return sign | ((mant + 0x1000) >>> 13);
  }
  if (exp >= 31) return sign | 0x7c00;
  return sign | (exp << 10) | ((mant + 0x1000) >>> 13);
}

function decodeF16(bits: number): number {
  const sign = (bits & 0x8000) !== 0 ? -1 : 1;
  const exp = (bits >>> 10) & 0x1f;
  const mant = bits & 0x3ff;
  if (exp === 0) return sign * 2 ** -14 * (mant / 1024);
  if (exp === 31) return mant === 0 ? sign * Number.POSITIVE_INFINITY : Number.NaN;
  return sign * 2 ** (exp - 15) * (1 + mant / 1024);
}

function packRgba16f(
  w: number,
  h: number,
  fill: (x: number, y: number) => readonly [number, number, number, number],
): Uint16Array {
  const out = new Uint16Array(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const [r, g, b, a] = fill(x, y);
      const i = (y * w + x) * 4;
      out[i] = encodeF16(r);
      out[i + 1] = encodeF16(g);
      out[i + 2] = encodeF16(b);
      out[i + 3] = encodeF16(a);
    }
  }
  return out;
}

function buildSsrViewUbo(options: {
  readonly historyValid: boolean;
  readonly preExpCorr?: number;
  readonly phase?: number;
  readonly maxDistance?: number;
  readonly thickness?: number;
  readonly maxRoughness?: number;
  readonly stepCount?: number;
  readonly prevVp?: Float32Array;
}): Float32Array {
  const out = new Float32Array(KERNEL_SSR_VIEW_UBO_BYTES / 4);
  out.set(ORTHO_VP, 0);
  out.set(ORTHO_INV_VP, 16);
  out.set(options.prevVp ?? ORTHO_VP, 32);
  out.set(ORTHO_VP, 48);
  out[64] = NEAR;
  out[65] = FAR;
  out[66] = 1; // ortho
  out[67] = options.preExpCorr ?? 1;
  out[68] = 0;
  out[69] = 0;
  out[70] = 0;
  out[71] = W;
  out[72] = 0;
  out[73] = 0;
  out[74] = 0;
  out[75] = options.historyValid ? 1 : 0;
  out[76] = options.maxDistance ?? 4;
  out[77] = options.thickness ?? 0.3;
  out[78] = options.maxRoughness ?? 0.55;
  out[79] = options.historyValid ? 4 : 1;
  out[80] = 1;
  out[81] = options.stepCount ?? 16;
  out[82] = 1;
  out[83] = options.phase ?? 0;
  out[84] = H;
  return out;
}

async function seedDepthTexture(
  device: GPUDevice,
  depthTex: GPUTexture,
  depthFnWgsl: string,
): Promise<void> {
  const mod = device.createShaderModule({
    code: `
@vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
  let p = array<vec2f, 3>(vec2f(-1.0), vec2f(3.0, -1.0), vec2f(-1.0, 3.0));
  return vec4f(p[i], 0.0, 1.0);
}
@fragment fn fs(@builtin(position) p: vec4f) -> @builtin(frag_depth) f32 {
  ${depthFnWgsl}
}`,
  });
  const pipe = await device.createRenderPipelineAsync({
    layout: 'auto',
    vertex: { module: mod, entryPoint: 'vs' },
    fragment: { module: mod, entryPoint: 'fs', targets: [] },
    depthStencil: { format: 'depth32float', depthWriteEnabled: true, depthCompare: 'always' },
  });
  const enc = device.createCommandEncoder();
  const rp = enc.beginRenderPass({
    colorAttachments: [],
    depthStencilAttachment: {
      view: depthTex.createView(),
      depthClearValue: 0,
      depthLoadOp: 'clear',
      depthStoreOp: 'store',
    },
  });
  rp.setPipeline(pipe);
  rp.draw(3);
  rp.end();
  device.queue.submit([enc.finish()]);
}

function writeFurthestHzb(
  device: GPUDevice,
  pyramid: GPUTexture,
  fullDepth: (x: number, y: number) => number,
): void {
  const mip0 = new Float32Array(HW * HH);
  for (let y = 0; y < HH; y++) {
    for (let x = 0; x < HW; x++) {
      let mx = 0;
      for (let dy = 0; dy < 2; dy++) {
        for (let dx = 0; dx < 2; dx++) {
          const d = fullDepth(x * 2 + dx, y * 2 + dy);
          mx = Math.max(mx, d > 0 ? d : 1e20);
        }
      }
      mip0[y * HW + x] = mx;
    }
  }
  let prev = mip0;
  let pw = HW;
  let ph = HH;
  for (let level = 0; level < pyramid.mipLevelCount; level++) {
    const cw = level === 0 ? HW : Math.max(1, pw >> 1);
    const ch = level === 0 ? HH : Math.max(1, ph >> 1);
    let cur = prev;
    if (level > 0) {
      cur = new Float32Array(cw * ch);
      for (let y = 0; y < ch; y++) {
        for (let x = 0; x < cw; x++) {
          let mx = 0;
          for (let dy = 0; dy < 2; dy++) {
            for (let dx = 0; dx < 2; dx++) {
              const sx = Math.min(pw - 1, x * 2 + dx);
              const sy = Math.min(ph - 1, y * 2 + dy);
              mx = Math.max(mx, prev[sy * pw + sx] ?? 1e20);
            }
          }
          cur[y * cw + x] = mx;
        }
      }
    }
    device.queue.writeTexture(
      { texture: pyramid, mipLevel: level },
      cur,
      { bytesPerRow: cw * 4, rowsPerImage: ch },
      [cw, ch],
    );
    prev = cur;
    pw = cw;
    ph = ch;
  }
}

async function readRgba16fTex(
  device: GPUDevice,
  tex: GPUTexture,
  w: number,
  h: number,
): Promise<Float32Array> {
  const bytesPerRow = Math.ceil((w * 8) / 256) * 256;
  const buf = device.createBuffer({
    size: bytesPerRow * h,
    usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
  });
  const enc = device.createCommandEncoder();
  enc.copyTextureToBuffer({ texture: tex }, { buffer: buf, bytesPerRow }, [w, h]);
  device.queue.submit([enc.finish()]);
  await buf.mapAsync(GPUMapMode.READ);
  const view = new Uint16Array(buf.getMappedRange().slice(0));
  buf.unmap();
  buf.destroy();
  const out = new Float32Array(w * h * 4);
  const strideU16 = bytesPerRow / 2;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      for (let c = 0; c < 4; c++) {
        out[(y * w + x) * 4 + c] = decodeF16(view[y * strideU16 + x * 4 + c] ?? 0);
      }
    }
  }
  return out;
}

function samplePixel(data: Float32Array, w: number, x: number, y: number): number[] {
  const i = (y * w + x) * 4;
  return [data[i] ?? 0, data[i + 1] ?? 0, data[i + 2] ?? 0, data[i + 3] ?? 0];
}

let device: GPUDevice;

beforeAll(async () => {
  const adapter = await navigator.gpu.requestAdapter();
  if (!adapter) throw new Error('SSR Dawn regression test requires a Dawn adapter');
  device = await adapter.requestDevice();
});

afterAll(() => device?.destroy());

it('eliminates zero-distance and grazing same-surface self-hits while preserving contact and black hits', async () => {
  const shader = (name: string) =>
    readFileSync(new URL(`../${name}.wgsl`, import.meta.url), 'utf8').replace(/^#.*$/gm, '');
  const common = shader('common');
  const viewType = common.slice(
    common.indexOf('struct AtmosphereMedium'),
    common.indexOf('// Direct Mesh draws'),
  );
  const depthTex = device.createTexture({
    size: [W, H],
    format: 'depth32float',
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.RENDER_ATTACHMENT,
  });
  const rawDepthTex = device.createTexture({
    size: [W, H],
    format: 'r32float',
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
  });
  const pyramid = device.createTexture({
    size: [HW, HH],
    mipLevelCount: 6,
    format: 'r32float',
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
  });
  // Scene columns (x in [0..64), y in [0..64)):
  // - Left [0..20): sloping flat metal plinth (z increases away from camera along +y in screen -> slopes behind ray!)
  // - Middle [20..40): convex curved metal dome (z = 2.0 + 0.6 * ((y-32)/32)^2)
  // - Right [40..64): flat floor at z=2.5 (y>=32) with a vertical contact wall at z=2.3 (y<32) standing just in front!
  const sceneDepthAt = (x: number, y: number): number => {
    if (x < 20) {
      // Plinth occupies y in [16..64), slopes from z=2.50 at y=63 to z=2.30 at y=16 (closer as ray walks up)
      if (y < 16) return 0;
      return 2.5 - ((63 - y) / 47) * 0.2;
    }
    if (x < 40) {
      const dy = (y - 32) / 32;
      return 2.0 + 0.6 * dy * dy;
    }
    // Right: floor at z=2.5 on y in [32..64), vertical wall at z=2.2 on y in [8..32)
    if (y >= 32) return 2.5;
    if (y >= 8) return 2.2;
    return 0;
  };
  const depthWgsl = `
    let x = p.x;
    let y = p.y;
    var z = 0.0;
    if (x < 20.0) {
      if (y >= 16.0) { z = (${FAR} - (2.5 - ((63.0 - y) / 47.0) * 0.2)) / ${FAR - NEAR}; }
    } else if (x < 40.0) {
      let dy = (y - 32.0) / 32.0;
      let d = 2.0 + 0.6 * dy * dy;
      z = (${FAR} - d) / ${FAR - NEAR};
    } else {
      if (y >= 32.0) { z = ${revZ(2.5)}; }
      else if (y >= 8.0) { z = ${revZ(2.2)}; }
    }
    return z;`;
  await seedDepthTexture(device, depthTex, depthWgsl);
  const rawDepth = new Float32Array(W * H);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const d = sceneDepthAt(x, y);
      rawDepth[y * W + x] = d > 0 ? revZ(d) : 0;
    }
  }
  device.queue.writeTexture(
    { texture: rawDepthTex },
    rawDepth,
    { bytesPerRow: W * 4, rowsPerImage: H },
    [W, H],
  );
  writeFurthestHzb(device, pyramid, sceneDepthAt);

  const viewBuf = device.createBuffer({
    size: 1424,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  });
  const viewData = new Float32Array(1424 / 4);
  viewData.set(ORTHO_VP, 0);
  viewData.set([NEAR, FAR, 1, 0, 0, 0, 0, 0, 4, 0.25, 0.55, 1], 228);
  viewData.set([1, 16, 1, 0], 324);
  device.queue.writeBuffer(viewBuf, 0, viewData);

  const output = device.createBuffer({
    size: 96,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC,
  });
  const readback = device.createBuffer({
    size: 96,
    usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST,
  });

  const probeMod = device.createShaderModule({
    code: `${viewType}
${shader('depth-pyramid-sample')}
${shader('ssr-ray')}
@group(0) @binding(0) var<uniform> view: View;
@group(0) @binding(1) var pyr: texture_2d<f32>;
@group(0) @binding(2) var depthTex: texture_depth_2d;
@group(0) @binding(3) var rawDepthTex: texture_2d<f32>;
@group(0) @binding(4) var<storage, read_write> output: array<vec4f>;
@compute @workgroup_size(1) fn probe() {
  let sz = vec2u(${W}u, ${H}u);
  // 0: Normal-mapped flat plinth where reflected ray dives immediately behind surface (depth-texture path).
  let p0x = (10.5 / ${W}.0) * 2.0 - 1.0;
  let p0y = 1.0 - (48.5 / ${H}.0) * 2.0;
  let p0z = 2.5 - ((63.0 - 48.5) / 47.0) * 0.2;
  let d0 = normalize(vec3f(0.0, 0.8, 0.1)); // walks up screen while dipping beneath sloping plinth
  let h0 = traceSsrRayAtDepth(pyr, depthTex, view, sz, vec3f(p0x, p0y, p0z), d0, 0.04, 16u, true);
  output[0] = vec4f(h0.uv, h0.depth, f32(h0.found));

  // 1: Same diving ray on raw-depth path.
  let h1 = traceSsrRayAtRawDepth(pyr, rawDepthTex, view, sz, vec3f(p0x, p0y, p0z), d0, 0.04, 16u, true);
  output[1] = vec4f(h1.uv, h1.depth, f32(h1.found));

  // 2: Same diving ray on pyramid-only path.
  let h2 = traceSsrRay(pyr, view, sz, vec3f(p0x, p0y, p0z), d0, 0.04, 16u, true);
  output[2] = vec4f(h2.uv, h2.depth, f32(h2.found));

  // 3: Curved convex dome grazing ray diving under its own curvature.
  let p3x = (30.5 / ${W}.0) * 2.0 - 1.0;
  let p3y = 1.0 - (36.5 / ${H}.0) * 2.0;
  let dy3 = (36.5 - 32.0) / 32.0;
  let p3z = 2.0 + 0.6 * dy3 * dy3;
  let d3 = normalize(vec3f(0.0, 0.8, 0.05));
  let h3 = traceSsrRayAtDepth(pyr, depthTex, view, sz, vec3f(p3x, p3y, p3z), d3, 0.04, 16u, true);
  output[3] = vec4f(h3.uv, h3.depth, f32(h3.found));

  // 4: Real contact wall standing ~3 px ahead of floor receiver (must HIT inside wall y in [8..32), NOT floor!).
  let p4x = (52.5 / ${W}.0) * 2.0 - 1.0;
  let p4y = 1.0 - (35.5 / ${H}.0) * 2.0;
  let d4 = normalize(vec3f(0.0, 0.45, -0.893)); // leaves floor forward toward wall at z=2.2
  let h4 = traceSsrRayAtDepth(pyr, depthTex, view, sz, vec3f(p4x, p4y, 2.5), d4, 0.04, 16u, true);
  output[4] = vec4f(h4.uv, h4.depth, f32(h4.found));

  // 5: Same diving plinth ray with temporal phase > 0 (must not wrap coarse fallback to t<=0).
  var tView = view;
  tView.ssrQuality.w = 1.0;
  let h5 = traceSsrRayAtDepth(pyr, depthTex, tView, sz, vec3f(p0x, p0y, p0z), d0, 0.04, 16u, true);
  output[5] = vec4f(h5.uv, h5.depth, f32(h5.found));
}`,
  });

  try {
    expect(
      (await probeMod.getCompilationInfo()).messages.filter(({ type }) => type === 'error'),
    ).toEqual([]);
    const pipe = await device.createComputePipelineAsync({
      layout: 'auto',
      compute: { module: probeMod, entryPoint: 'probe' },
    });
    const enc = device.createCommandEncoder();
    const pass = enc.beginComputePass();
    pass.setPipeline(pipe);
    pass.setBindGroup(
      0,
      device.createBindGroup({
        layout: pipe.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: { buffer: viewBuf } },
          { binding: 1, resource: pyramid.createView() },
          { binding: 2, resource: depthTex.createView() },
          { binding: 3, resource: rawDepthTex.createView() },
          { binding: 4, resource: { buffer: output } },
        ],
      }),
    );
    pass.dispatchWorkgroups(1);
    pass.end();
    enc.copyBufferToBuffer(output, 0, readback, 0, 96);
    device.queue.submit([enc.finish()]);
    await readback.mapAsync(GPUMapMode.READ);
    const v = [...new Float32Array(readback.getMappedRange())];
    readback.unmap();

    // Diving plinth & curved dome self-hits are rejected on all three trace functions and temporal jitter.
    expect(v[3]).toBe(0);
    expect(v[7]).toBe(0);
    expect(v[11]).toBe(0);
    expect(v[15]).toBe(0);
    expect(v[23]).toBe(0);

    // Nearby contact wall (~3 px away) hits cleanly at the wall/floor contact line (never back on receiver row 35).
    expect(v[19]).toBe(1);
    expect(v[17]).toBeGreaterThanOrEqual(8 / H);
    expect(v[17]).toBeLessThan(33 / H);
  } finally {
    for (const r of [depthTex, rawDepthTex, pyramid, viewBuf, output, readback]) r.destroy();
  }
});

it('restores deferred indirect specular in SSR source color and conserves energy across cold, history, cut, motion, roughness, and exposure', async () => {
  const depthTex = device.createTexture({
    size: [W, H],
    format: 'depth32float',
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.RENDER_ATTACHMENT,
  });
  const pyramid = device.createTexture({
    size: [HW, HH],
    mipLevelCount: 6,
    format: 'r32float',
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
  });
  const normalTex = device.createTexture({
    size: [W, H],
    format: 'rg32uint',
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
  });
  const hdrTex = device.createTexture({
    size: [W, H],
    format: 'rgba16float',
    usage:
      GPUTextureUsage.TEXTURE_BINDING |
      GPUTextureUsage.RENDER_ATTACHMENT |
      GPUTextureUsage.COPY_SRC |
      GPUTextureUsage.COPY_DST,
  });
  const fallbackTex = device.createTexture({
    size: [W, H],
    format: 'rgba16float',
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
  });
  const responseTex = device.createTexture({
    size: [W, H],
    format: 'rgba16float',
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
  });
  const temporalTex = device.createTexture({
    size: [W, H],
    format: 'rgba16float',
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
  });
  const hitColorTex = device.createTexture({
    size: [HW, HH],
    format: 'rgba16float',
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.RENDER_ATTACHMENT,
  });
  const colorHistoryTex = device.createTexture({
    size: [HW, HH],
    format: 'rgba16float',
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
  });
  const traceTex = device.createTexture({
    size: [W, H],
    format: 'rgba16float',
    usage:
      GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.COPY_SRC,
  });
  const reactivityTex = device.createTexture({
    size: [W, H],
    format: 'r32float',
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING,
  });
  const reflHistRead = device.createTexture({
    size: [W, H],
    format: 'rgba16float',
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
  });
  const reflHistWrite = device.createTexture({
    size: [W, H],
    format: 'rgba16float',
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING,
  });
  const surfHistRead = device.createTexture({
    size: [W, H],
    format: 'rgba8unorm',
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
  });
  const surfHistWrite = device.createTexture({
    size: [W, H],
    format: 'rgba8unorm',
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING,
  });
  const resolvedTex = device.createTexture({
    size: [W, H],
    mipLevelCount: 4,
    format: 'rgba16float',
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING,
  });

  // Geometry: wall at y in [8..32) z=2.4; floor receiver at y in [32..64) z=2.0.
  // Floor normal (0, 0.85, -0.5268) reflects (0,0,+1) to (0, +0.8956, +0.4450),
  // crossing the wall front face cleanly around y=22 (y=17 for mid-rough row 43).
  const depthAt = (_x: number, y: number): number => {
    if (y >= 8 && y < 32) return 2.4;
    if (y >= 32) return 2.0;
    return 0;
  };
  await seedDepthTexture(
    device,
    depthTex,
    `if (p.y >= 8.0 && p.y < 32.0) { return ${revZ(2.4)}; }
     if (p.y >= 32.0) { return ${revZ(2.0)}; }
     return 0.0;`,
  );
  writeFurthestHzb(device, pyramid, depthAt);

  const normalData = new Uint32Array(W * H * 2);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      let packed: readonly [number, number] = [0, 0];
      if (y >= 8 && y < 32) {
        packed = packFullGbufferNormal(0, -0.2, -0.98, 0.22);
      } else if (y >= 32) {
        // Rough strip on y>=56 (beyond maxRoughness=0.55), mid-rough on x in [20..32) y in [40..46), mirror elsewhere.
        const r = y >= 56 ? 0.6 : x >= 20 && x < 32 && y >= 40 && y < 46 ? 0.2 : 0.04;
        packed = packFullGbufferNormal(0, 0.85, -0.5268, r);
      }
      normalData[(y * W + x) * 2] = packed[0];
      normalData[(y * W + x) * 2 + 1] = packed[1];
    }
  }
  device.queue.writeTexture(
    { texture: normalTex },
    normalData,
    { bytesPerRow: W * 8, rowsPerImage: H },
    [W, H],
  );

  const COPPER: readonly [number, number, number] = [0.388, 0.094, 0.036];
  const FLOOR_FB: readonly [number, number, number] = [0.04, 0.05, 0.08];
  const FLOOR_F0: readonly [number, number, number] = [0.95, 0.64, 0.54];
  device.queue.writeTexture(
    { texture: responseTex },
    packRgba16f(W, H, (_x, y) =>
      y >= 32 ? [FLOOR_F0[0], FLOOR_F0[1], FLOOR_F0[2], 0.04] : [0.5, 0.5, 0.5, 0.22],
    ),
    { bytesPerRow: W * 8, rowsPerImage: H },
    [W, H],
  );
  device.queue.writeTexture(
    { texture: reflHistRead },
    new Uint16Array(W * H * 4),
    { bytesPerRow: W * 8, rowsPerImage: H },
    [W, H],
  );
  device.queue.writeTexture(
    { texture: surfHistRead },
    new Uint8Array(W * H * 4),
    { bytesPerRow: W * 4, rowsPerImage: H },
    [W, H],
  );

  const sampler = device.createSampler({ magFilter: 'linear', minFilter: 'linear' });
  const downPipe = await device.createRenderPipelineAsync({
    layout: 'auto',
    vertex: {
      module: device.createShaderModule({ code: SSR_DEFERRED_HIT_COLOR_DOWNSAMPLE_WGSL }),
      entryPoint: 'vs_main',
    },
    fragment: {
      module: device.createShaderModule({ code: SSR_DEFERRED_HIT_COLOR_DOWNSAMPLE_WGSL }),
      entryPoint: 'fs_main',
      targets: [{ format: 'rgba16float' }],
    },
  });
  const tracePipe = await device.createComputePipelineAsync({
    layout: 'auto',
    compute: {
      module: device.createShaderModule({ code: SSR_TRACE_COMPUTE_WGSL }),
      entryPoint: 'ssr_trace',
    },
  });
  const tempPipe = await device.createComputePipelineAsync({
    layout: 'auto',
    compute: {
      module: device.createShaderModule({ code: SSR_TEMPORAL_COMPUTE_WGSL }),
      entryPoint: 'ssr_temporal',
    },
  });
  const mipPipe = await device.createComputePipelineAsync({
    layout: 'auto',
    compute: {
      module: device.createShaderModule({ code: SSR_REFLECTION_MIP_COMPUTE_WGSL }),
      entryPoint: 'ssr_reflection_mip',
    },
  });
  const composePipe = await device.createRenderPipelineAsync({
    layout: 'auto',
    vertex: {
      module: device.createShaderModule({ code: SSR_COMPOSE_WGSL }),
      entryPoint: 'vs_ssr_compose',
    },
    fragment: {
      module: device.createShaderModule({ code: SSR_COMPOSE_WGSL }),
      entryPoint: 'fs_ssr_compose',
      targets: [
        {
          format: 'rgba16float',
          blend: {
            color: { operation: 'add', srcFactor: 'one', dstFactor: 'one' },
            alpha: { operation: 'add', srcFactor: 'zero', dstFactor: 'one' },
          },
        },
      ],
    },
  });

  const viewBuf = device.createBuffer({
    size: KERNEL_SSR_VIEW_UBO_BYTES,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  });
  const tempBuf = device.createBuffer({
    size: 32,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  });
  const tempData = new ArrayBuffer(32);
  new Uint32Array(tempData, 0, 1).set([0]);
  new Float32Array(tempData, 4, 3).set([0.9, 0.1, 0.9]);
  device.queue.writeBuffer(tempBuf, 0, tempData);

  async function runDeferredSsr(cfg: {
    readonly exposure: number;
    readonly historyValid: boolean;
    readonly preExpCorr?: number;
    readonly historyColor?: (x: number, y: number) => readonly [number, number, number, number];
    readonly motionUv?: readonly [number, number];
    readonly prevVp?: Float32Array;
  }): Promise<{ readonly trace: Float32Array; readonly hdr: Float32Array }> {
    const s = cfg.exposure;
    // Pure metallic surfaces hold (0, 0, 0) in MRT0 hdrColor before ssr-compose.
    device.queue.writeTexture(
      { texture: hdrTex },
      new Uint16Array(W * H * 4),
      { bytesPerRow: W * 8, rowsPerImage: H },
      [W, H],
    );
    device.queue.writeTexture(
      { texture: fallbackTex },
      packRgba16f(W, H, (x, y) => {
        if (y >= 8 && y < 32) {
          // Left half is warm copper metal; right half is legitimate matte black wall.
          return x < 32 ? [COPPER[0] * s, COPPER[1] * s, COPPER[2] * s, 1] : [0, 0, 0, 1];
        }
        if (y >= 32) return [FLOOR_FB[0] * s, FLOOR_FB[1] * s, FLOOR_FB[2] * s, 1];
        return [0, 0, 0, 0];
      }),
      { bytesPerRow: W * 8, rowsPerImage: H },
      [W, H],
    );
    const [mvx, mvy] = cfg.motionUv ?? [0, 0];
    device.queue.writeTexture(
      { texture: temporalTex },
      packRgba16f(W, H, () => [mvx, mvy, 0, 0]),
      { bytesPerRow: W * 8, rowsPerImage: H },
      [W, H],
    );
    device.queue.writeTexture(
      { texture: colorHistoryTex },
      packRgba16f(HW, HH, cfg.historyColor ?? (() => [0, 0, 0, 1])),
      { bytesPerRow: HW * 8, rowsPerImage: HH },
      [HW, HH],
    );
    device.queue.writeBuffer(
      viewBuf,
      0,
      buildSsrViewUbo({
        historyValid: cfg.historyValid,
        preExpCorr: cfg.preExpCorr ?? 1,
        phase: 0,
        ...(cfg.prevVp !== undefined ? { prevVp: cfg.prevVp } : {}),
      }),
    );

    const enc = device.createCommandEncoder();
    // 1. Deferred hit-color downsample (hdrColor + reflectionFallback)
    const downPass = enc.beginRenderPass({
      colorAttachments: [
        {
          view: hitColorTex.createView(),
          loadOp: 'clear',
          storeOp: 'store',
          clearValue: [0, 0, 0, 1],
        },
      ],
    });
    downPass.setPipeline(downPipe);
    downPass.setBindGroup(
      0,
      device.createBindGroup({
        layout: downPipe.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: hdrTex.createView() },
          { binding: 1, resource: fallbackTex.createView() },
          { binding: 2, resource: sampler },
        ],
      }),
    );
    downPass.draw(3);
    downPass.end();

    // 2. Trace
    const tracePass = enc.beginComputePass();
    tracePass.setPipeline(tracePipe);
    tracePass.setBindGroup(
      0,
      device.createBindGroup({
        layout: tracePipe.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: { buffer: viewBuf } },
          { binding: 1, resource: depthTex.createView({ aspect: 'depth-only' }) },
          { binding: 2, resource: normalTex.createView() },
          { binding: 3, resource: hitColorTex.createView() },
          { binding: 4, resource: pyramid.createView() },
          { binding: 5, resource: fallbackTex.createView() },
          { binding: 6, resource: temporalTex.createView() },
          { binding: 7, resource: colorHistoryTex.createView() },
          { binding: 8, resource: traceTex.createView() },
          { binding: 9, resource: reactivityTex.createView() },
        ],
      }),
    );
    tracePass.dispatchWorkgroups(W / 8, H / 8);
    tracePass.end();

    // 3. Temporal (historyValid=0 so each sub-case isolates trace+compose cleanly)
    const resolvedMip0 = resolvedTex.createView({ baseMipLevel: 0, mipLevelCount: 1 });
    const tempPass = enc.beginComputePass();
    tempPass.setPipeline(tempPipe);
    tempPass.setBindGroup(
      0,
      device.createBindGroup({
        layout: tempPipe.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: traceTex.createView() },
          { binding: 1, resource: depthTex.createView({ aspect: 'depth-only' }) },
          { binding: 2, resource: normalTex.createView() },
          { binding: 3, resource: reflHistRead.createView() },
          { binding: 4, resource: temporalTex.createView() },
          { binding: 5, resource: { buffer: tempBuf } },
          { binding: 6, resource: { buffer: viewBuf } },
          { binding: 7, resource: surfHistRead.createView() },
          { binding: 8, resource: reactivityTex.createView() },
          { binding: 9, resource: reflHistWrite.createView() },
          { binding: 10, resource: resolvedMip0 },
          { binding: 11, resource: surfHistWrite.createView() },
        ],
      }),
    );
    tempPass.dispatchWorkgroups(W / 8, H / 8);
    tempPass.end();

    // 4. Reflection mip chain
    for (let m = 1; m < 4; m++) {
      const mp = enc.beginComputePass();
      mp.setPipeline(mipPipe);
      mp.setBindGroup(
        0,
        device.createBindGroup({
          layout: mipPipe.getBindGroupLayout(0),
          entries: [
            {
              binding: 0,
              resource: resolvedTex.createView({ baseMipLevel: m - 1, mipLevelCount: 1 }),
            },
            { binding: 1, resource: resolvedTex.createView({ baseMipLevel: m, mipLevelCount: 1 }) },
          ],
        }),
      );
      mp.dispatchWorkgroups(Math.ceil((W >> m) / 8), Math.ceil((H >> m) / 8));
      mp.end();
    }

    // 5. Additive compose onto hdrTex
    const compPass = enc.beginRenderPass({
      colorAttachments: [{ view: hdrTex.createView(), loadOp: 'load', storeOp: 'store' }],
    });
    compPass.setPipeline(composePipe);
    compPass.setBindGroup(
      0,
      device.createBindGroup({
        layout: composePipe.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: resolvedTex.createView() },
          { binding: 1, resource: fallbackTex.createView() },
          { binding: 2, resource: responseTex.createView() },
          { binding: 3, resource: normalTex.createView() },
          { binding: 4, resource: sampler },
          { binding: 5, resource: { buffer: viewBuf } },
        ],
      }),
    );
    compPass.draw(3);
    compPass.end();

    device.queue.submit([enc.finish()]);
    return {
      trace: await readRgba16fTex(device, traceTex, W, H),
      hdr: await readRgba16fTex(device, hdrTex, W, H),
    };
  }

  try {
    // 1. Cold first frame (phase=0, non-jittered): pure metal floor hitting pure metal copper wall
    // must recover warm copper radiance (not (0,0,0)), while black wall stays a valid alpha=1 hit,
    // and rough pixels fall back to exact reflectionFallback with zero double-counting.
    const cold = await runDeferredSsr({ exposure: 1.0, historyValid: false });
    const copperTrace = samplePixel(cold.trace, W, 16, 48);
    const copperHdr = samplePixel(cold.hdr, W, 16, 48);
    expect(copperTrace[3]).toBeCloseTo(1.0, 2);
    expect(copperHdr[0]).toBeCloseTo(COPPER[0] * FLOOR_F0[0], 2);
    expect(copperHdr[1]).toBeCloseTo(COPPER[1] * FLOOR_F0[1], 2);
    expect(copperHdr[2]).toBeCloseTo(COPPER[2] * FLOOR_F0[2], 2);

    const blackTrace = samplePixel(cold.trace, W, 48, 48);
    const blackHdr = samplePixel(cold.hdr, W, 48, 48);
    expect(blackTrace[3]).toBeCloseTo(1.0, 2);
    expect(blackHdr[0]).toBeCloseTo(0, 3);
    expect(blackHdr[1]).toBeCloseTo(0, 3);
    expect(blackHdr[2]).toBeCloseTo(0, 3);

    const roughHdr = samplePixel(cold.hdr, W, 16, 60);
    expect(roughHdr[0]).toBeCloseTo(FLOOR_FB[0], 3);
    expect(roughHdr[1]).toBeCloseTo(FLOOR_FB[1], 3);
    expect(roughHdr[2]).toBeCloseTo(FLOOR_FB[2], 3);

    // Mid-roughness pixel (roughness=0.20, maxRoughness=0.55) blends strictly between fallback and copper specular.
    const midHdr = samplePixel(cold.hdr, W, 24, 43);
    expect(midHdr[0]).toBeGreaterThan(FLOOR_FB[0]);
    expect(midHdr[0]).toBeLessThanOrEqual(COPPER[0] * FLOOR_F0[0] + 0.01);

    // 2. Second frame with valid history (still phase=0 non-jittered) and doubled pre-exposure (preExpCorr=2.0).
    const exposed = await runDeferredSsr({
      exposure: 2.0,
      historyValid: true,
      preExpCorr: 2.0,
      historyColor: (x, y) =>
        x < 16 && y >= 4 && y < 16 ? [COPPER[0], COPPER[1], COPPER[2], 1] : [0, 0, 0, 1],
    });
    const expHdr = samplePixel(exposed.hdr, W, 16, 48);
    expect(expHdr[0]).toBeCloseTo(2.0 * COPPER[0] * FLOOR_F0[0], 2);
    expect(expHdr[1]).toBeCloseTo(2.0 * COPPER[1] * FLOOR_F0[1], 2);
    expect(expHdr[2]).toBeCloseTo(2.0 * COPPER[2] * FLOOR_F0[2], 2);

    // 3. Camera cut (historyValid=false) ignores stale cyan history and falls back to current warm copper.
    const cut = await runDeferredSsr({
      exposure: 1.0,
      historyValid: false,
      historyColor: () => [0, 1.0, 1.0, 1],
    });
    const cutHdr = samplePixel(cut.hdr, W, 16, 48);
    expect(cutHdr[0]).toBeCloseTo(COPPER[0] * FLOOR_F0[0], 2);
    expect(cutHdr[2]).toBeLessThan(0.05);

    // 4a. In-bounds camera motion (previous view shifted +0.05 in NDC X): reprojects onto copper wall in history.
    const inBoundsPrevVp = new Float32Array(ORTHO_VP);
    inBoundsPrevVp[12] = 0.05;
    const moving = await runDeferredSsr({
      exposure: 1.0,
      historyValid: true,
      prevVp: inBoundsPrevVp,
      historyColor: (x, y) =>
        x < 16 && y >= 4 && y < 16 ? [COPPER[0], COPPER[1], COPPER[2], 1] : [0, 0, 0, 1],
    });
    const movHdr = samplePixel(moving.hdr, W, 16, 48);
    expect(movHdr[0]).toBeCloseTo(COPPER[0] * FLOOR_F0[0], 2);
    expect(movHdr[1]).toBeCloseTo(COPPER[1] * FLOOR_F0[1], 2);
    expect(movHdr[2]).toBeCloseTo(COPPER[2] * FLOOR_F0[2], 2);

    // 4b. Off-screen camera motion (previous view shifted +2.0 in NDC X): previousUv exits [0,1],
    // vignette fades to 0, and compose cleanly restores reflectionFallback once.
    const offscreenPrevVp = new Float32Array(ORTHO_VP);
    offscreenPrevVp[12] = 2.0;
    const offscreen = await runDeferredSsr({
      exposure: 1.0,
      historyValid: true,
      prevVp: offscreenPrevVp,
      historyColor: () => [0, 1.0, 1.0, 1],
    });
    const offHdr = samplePixel(offscreen.hdr, W, 16, 48);
    expect(offHdr[0]).toBeCloseTo(FLOOR_FB[0], 3);
    expect(offHdr[1]).toBeCloseTo(FLOOR_FB[1], 3);
    expect(offHdr[2]).toBeCloseTo(FLOOR_FB[2], 3);
  } finally {
    for (const r of [
      depthTex,
      pyramid,
      normalTex,
      hdrTex,
      fallbackTex,
      responseTex,
      temporalTex,
      hitColorTex,
      colorHistoryTex,
      traceTex,
      reactivityTex,
      reflHistRead,
      reflHistWrite,
      surfHistRead,
      surfHistWrite,
      resolvedTex,
      viewBuf,
      tempBuf,
    ]) {
      r.destroy();
    }
  }
});
