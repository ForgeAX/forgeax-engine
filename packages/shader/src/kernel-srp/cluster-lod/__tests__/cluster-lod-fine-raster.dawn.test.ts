import { expect, it } from 'vitest';
import type { KernelShaderProgramDesc } from '../../kernel-interfaces.js';
import { planClusterRaster } from '../cluster-lod-fine-raster.js';
import { buildClusterRasterPrograms } from '../cluster-lod-raster-pass.js';
import { packClusterLodSelectUniform } from '../cluster-lod-wgsl.js';

const width = 64;
const worldMatrix = Float32Array.of(1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1);
const viewProj = worldMatrix.slice();
viewProj[14] = 1.25;
const selection = packClusterLodSelectUniform({
  worldMatrix,
  camWorldOrigin: [0, 0, 0],
  camWorldForward: [0, 0, -1],
  uniformScale: 1,
  near: 0.25,
  viewLodScale: 32,
  isOrthographic: true,
  groupCount: 0,
  clusterCount: 3,
  emitDebugMeta: false,
  outputCapacity: 18,
  fallbackIndexCount: 18,
});

// The left and right edges coincide exactly on pixel centers. A third quad
// touches the near plane and occludes both. All vertices use the split stream.
function geometry() {
  const positions: number[] = [],
    indices: number[] = [],
    table: number[] = [],
    visible: number[] = [];
  const bounds = new Float32Array(3 * 7);
  const half = new Uint16Array(bounds.buffer);
  function rect(l: number, t: number, r: number, b: number, z: number, longest: number) {
    const n = visible.length / 4,
      v = positions.length / 3;
    table.push(0, 1, indices.length, 6, 0, 0, z, 1);
    visible.push(n, 0, indices.length, 6);
    for (const [x, y] of [
      [l, t],
      [r, t],
      [r, b],
      [l, b],
    ] as const)
      positions.push(x / 32 - 1, 1 - y / 32, z);
    indices.push(v, v + 1, v + 2, v, v + 2, v + 3);
    bounds.set([(l + r) / 64 - 1, 1 - (t + b) / 64, z, 0, (r - l) / 64, (b - t) / 64, 0], n * 7);
    half[n * 14 + 7] = longest;
  }
  rect(8.5, 20, 26.5, 44, -0.5, 0xbb80); // 30 px
  rect(26.5, 20, 56.5, 44, -1, 0xbccd); // sqrt(30^2 + 24^2) px
  rect(23, 29, 31, 35, -0.25, 0xb500); // 10 px
  return { positions, indices, table, visible, bounds };
}

function pipelines(device: GPUDevice) {
  const programs = buildClusterRasterPrograms('depth');
  function required<T>(v: T | undefined): T {
    if (v === undefined) throw new Error('Missing raster entry or layout');
    return v;
  }
  const shader = (desc: KernelShaderProgramDesc) => device.createShaderModule({ code: desc.code });
  const layout = (desc: KernelShaderProgramDesc) =>
    device.createPipelineLayout({
      bindGroupLayouts: [
        device.createBindGroupLayout({
          entries: required(desc.bindGroupLayouts?.[0]) as GPUBindGroupLayoutEntry[],
        }),
      ],
    });
  const compute = (desc: KernelShaderProgramDesc) =>
    device.createComputePipeline({
      layout: layout(desc),
      compute: { module: shader(desc), entryPoint: required(desc.computeEntryPoint) },
    });
  const desc = programs.hardware,
    module = shader(desc);
  const hardware = device.createRenderPipeline({
    layout: layout(desc),
    vertex: { module, entryPoint: required(desc.vertexEntryPoint) },
    fragment: { module, entryPoint: required(desc.fragmentEntryPoint), targets: [] },
    primitive: { frontFace: 'cw', cullMode: 'back' },
    depthStencil: { format: 'depth32float', depthWriteEnabled: false, depthCompare: 'always' },
  });
  return {
    hardware,
    clear: compute(programs.clear),
    bin: compute(programs.bin),
    publish: compute(programs.publish),
    software: compute(programs.software),
  };
}

function fixture(device: GPUDevice) {
  const data = geometry(),
    p = pipelines(device);
  const storage = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST;
  const buffer = (v: ArrayBufferView, usage = storage) => {
    const gpu = device.createBuffer({ size: v.byteLength, usage, mappedAtCreation: true });
    new Uint8Array(gpu.getMappedRange()).set(new Uint8Array(v.buffer, v.byteOffset, v.byteLength));
    gpu.unmap();
    return gpu;
  };
  const bind = (pipeline: GPUComputePipeline | GPURenderPipeline, buffers: GPUBuffer[], base = 0) =>
    device.createBindGroup({
      layout: pipeline.getBindGroupLayout(0),
      entries: buffers.map((b, i) => ({
        binding: i + base,
        resource: { buffer: b },
      })),
    });
  const instances = buffer(selection),
    vertices = buffer(Float32Array.from(data.positions));
  const indices = buffer(Uint32Array.from(data.indices)),
    visible = buffer(Uint32Array.from(data.visible));
  const clusters = buffer(Uint32Array.from(data.table)),
    bounds = buffer(data.bounds);
  const counts = buffer(Uint32Array.of(18, 0, 3, 6)),
    groups = buffer(new Uint32Array(8));
  const draws = buffer(Uint32Array.of(18, 1, 0, 0, 0, 0, 1, 0, 0, 0));
  const args = buffer(new Uint32Array(8), storage | GPUBufferUsage.INDIRECT);
  const bin = buffer(new Uint32Array(11)),
    depth = buffer(new Uint32Array(width * width));
  const extent = device.createTexture({
    format: 'depth32float',
    usage: GPUTextureUsage.RENDER_ATTACHMENT,
    size: [width, width],
  });
  const read = device.createBuffer({
    size: 64 + depth.size,
    usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST,
  });
  return async (mixed: boolean, reverse = false, fallback = false) => {
    const compiled = { program: 9, deviceGeneration: 2, derivatives: 'none' } as const;
    const plan = planClusterRaster({
      output: 'depth',
      textureAtomic64: false,
      softwareProgram: 9,
      deviceGeneration: 2,
      compiled: mixed ? compiled : undefined,
      width,
      height: width,
      viewProj,
      projectionY: 1,
      far: 1.25,
      firstVisible: 17,
      twoSided: false,
      frontFace: 'cw',
      vertexStrideBytes: 12,
      batchSize: 1,
      clusterCount: 3,
      visibleRecordStride: 3,
      sectionCount: 1,
      rasterBoundsBytes: new Uint8Array(data.bounds.buffer),
    });
    if (!plan) throw new Error('Expected valid depth-only batch');
    expect(plan.binBytes).toBe(bin.size);
    const view = buffer(plan.uniforms, GPUBufferUsage.UNIFORM);
    device.queue.writeBuffer(draws, 20, Uint32Array.of(fallback ? 18 : 0));
    const enc = device.createCommandEncoder();
    enc.clearBuffer(depth);
    const route = enc.beginComputePass();
    const step = (pipeline: GPUComputePipeline, b: GPUBuffer[], base = 0) => {
      route.setPipeline(pipeline);
      route.setBindGroup(0, bind(pipeline, b, base));
      route.dispatchWorkgroups(1);
    };
    step(p.clear, [bin], 7);
    step(p.bin, [view, instances, visible, counts, groups, clusters, bounds, bin, draws]);
    step(p.publish, [bin, args]);
    route.end();
    const inputs = [view, instances, visible, bin, indices, vertices, depth];
    const hw = () => {
      const pass = enc.beginRenderPass({
        colorAttachments: [],
        depthStencilAttachment: {
          view: extent.createView(),
          depthLoadOp: 'clear',
          depthClearValue: 0,
          depthStoreOp: 'discard',
        },
      });
      pass.setPipeline(p.hardware);
      pass.setBindGroup(0, bind(p.hardware, inputs));
      pass.drawIndirect(args, 16);
      pass.end();
    };
    const sw = () => {
      const pass = enc.beginComputePass();
      pass.setPipeline(p.software);
      pass.setBindGroup(0, bind(p.software, inputs));
      pass.dispatchWorkgroupsIndirect(args, 0);
      pass.end();
    };
    if (reverse) sw();
    hw();
    if (!reverse && plan.software) sw();
    enc.copyBufferToBuffer(bin, 0, read, 0, 32);
    enc.copyBufferToBuffer(args, 0, read, 32, 32);
    enc.copyBufferToBuffer(depth, 0, read, 64, depth.size);
    device.queue.submit([enc.finish()]);
    await read.mapAsync(GPUMapMode.READ);
    const bytes = read.getMappedRange().slice(0);
    read.unmap();
    return {
      stats: Array.from(new Uint32Array(bytes, 0, 8)),
      args: Array.from(new Uint32Array(bytes, 32, 8)),
      pixels: new Float32Array(bytes, 64),
    };
  };
}

it('shares reversed depth across a half-sample seam, near clip, both orders and fallback recovery', async () => {
  const adapter = await navigator.gpu.requestAdapter();
  if (!adapter) throw new Error('Cluster raster needs an adapter');
  const device = await adapter.requestDevice();
  try {
    const run = fixture(device);
    const reference = await run(false);
    expect(reference.stats).toEqual([0, 3, 1, 0, 0, 6, 1, 0]);
    const expected = new Float32Array(width * width);
    for (let y = 20; y < 44; y++) {
      expected.fill(0.75, 64 * y + 8, 64 * y + 26);
      expected.fill(0.25, 64 * y + 26, 64 * y + 56);
      if (y >= 29 && y < 35) expected.fill(1, 64 * y + 23, 64 * y + 31);
    }
    expect(reference.pixels).toEqual(expected);
    for (const reverse of [false, true]) {
      const result = await run(true, reverse);
      expect(result.stats).toEqual([1, 2, 1, 0, 2, 4, 1, 0]);
      expect(result.args).toEqual([1, 1, 1, 0, 384, 2, 0, 0]);
      expect(result.pixels).toEqual(expected);
    }
    const rejected = await run(true, false, true);
    expect(rejected.stats[3]).toBe(1);
    expect(rejected.args.every((v) => v === 0)).toBe(true);
    expect(rejected.pixels.some((v) => v !== 0)).toBe(false);
    expect((await run(true)).pixels).toEqual(expected);
  } finally {
    device.destroy();
  }
});
