/// <reference types="@webgpu/types" />
import {
  KernelRenderGraphBuilder,
  type KernelStandardPipelineFrame,
} from '@forgeax/engine-render-kernel';
import { expect, it } from 'vitest';
import { compileShader } from '../../../shader-compiler/src/compile';
import { loadEngineShaderEntries } from '../../../vite-plugin-shader/src/engine-inputs/load-engine-shader-entries';
import { createOwnedHeadlessKernel } from '../kernel/__tests__/owned-kernel.fixture';
import {
  addCloudSceneDepthMinMax,
  registerCloudSceneDepthMinMaxPrograms,
} from '../pipeline/cloud-scene-depth-minmax';

const SEED_DEPTH_WGSL = /* wgsl */ `
@vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
  let position = vec2f(f32((i << 1u) & 2u), f32(i & 2u));
  return vec4f(position * 2.0 - 1.0, 0.0, 1.0);
}
@fragment fn fs(@builtin(position) position: vec4f) -> @builtin(frag_depth) f32 {
  let p = vec2i(position.xy);
  if p.x == 4 { return select(0.0, 1.0, p.y == 2); }
  if p.x == 0 { return 0.0; }
  if p.x == 1 { return 0.25; }
  return select(0.5, 0.75, p.y == 2);
}
`;

it('reduces real reverse-Z scene depth through two RG16F attachments including odd edges', async () => {
  const kernel = await createOwnedHeadlessKernel();
  const assets = kernel.assets;
  if (assets === undefined) throw new Error('missing kernel.assets');

  try {
    const size = { width: 5, height: 3 };
    const seed = assets
      .registerShaderProgram({
        code: SEED_DEPTH_WGSL,
        vertexEntryPoint: 'vs',
        fragmentEntryPoint: 'fs',
        layoutFamilyId: 0,
        colorFormats: [],
        depthFormat: 'depth32float',
        depthWrite: true,
        depthCompare: 'always',
        label: 'test.cloud-depth-seed',
      })
      .unwrap();
    const programs = registerCloudSceneDepthMinMaxPrograms(assets).unwrap();

    const graph = new KernelRenderGraphBuilder<KernelStandardPipelineFrame>();
    const depth = graph
      .createTexture('scene-depth', {
        format: 'depth32float',
        width: size.width,
        height: size.height,
      })
      .unwrap();
    graph
      .addRasterPass('opaque-depth', {
        colorAttachments: [],
        depthAttachment: {
          target: depth,
          clearDepth: 0,
          loadOp: 'clear',
          storeOp: 'store',
        },
        encode(pass) {
          pass.setShaderPipeline(seed, 0, 0, 0);
          pass.draw(3, 1, 0, 0);
        },
      })
      .unwrap();
    const { half, quarter } = addCloudSceneDepthMinMax(graph, depth, programs, size).unwrap();
    graph.addReadbackPass('readback-half', { source: half, ticketId: 101 }).unwrap();
    graph.addReadbackPass('readback-quarter', { source: quarter, ticketId: 102 }).unwrap();

    const compiled = graph.compile({ surfaceSize: size }).unwrap();
    expect(compiled.inspect().passes.map(({ name }) => name)).toEqual([
      'opaque-depth',
      'cloud-scene-depth-minmax-half',
      'cloud-scene-depth-minmax-quarter',
      'readback-half',
      'readback-quarter',
    ]);

    const frame = {
      width: size.width,
      height: size.height,
      sampleCount: 1,
      compositeOnly: false,
    } as unknown as KernelStandardPipelineFrame;
    compiled.execute(kernel, frame).unwrap();

    const halfReadback = (await kernel.readbackTicket(101)).unwrap();
    const quarterReadback = (await kernel.readbackTicket(102)).unwrap();
    expect({ width: halfReadback.width, height: halfReadback.height }).toEqual({
      width: 3,
      height: 2,
    });
    expect({ width: quarterReadback.width, height: quarterReadback.height }).toEqual({
      width: 2,
      height: 1,
    });

    const halfWords = new Uint16Array(
      halfReadback.pixels.buffer,
      halfReadback.pixels.byteOffset,
      halfReadback.pixels.byteLength / 2,
    );
    const quarterWords = new Uint16Array(
      quarterReadback.pixels.buffer,
      quarterReadback.pixels.byteOffset,
      quarterReadback.pixels.byteLength / 2,
    );
    // Compare exact FP16 bits. Both stages must keep R = far, G = near.
    expect([...halfWords.subarray(0, 6)]).toEqual([0, 0x3400, 0x3800, 0x3800, 0, 0]);
    expect([...halfWords.subarray(6, 12)]).toEqual([0, 0x3400, 0x3a00, 0x3a00, 0x3c00, 0x3c00]);
    expect([...quarterWords.subarray(0, 4)]).toEqual([0, 0x3a00, 0, 0x3c00]);
  } finally {
    kernel.dispose();
  }
});

it('back-projects both reverse-Z endpoints on the selected off-center ray in meters', async () => {
  const { imports } = await loadEngineShaderEntries();
  const compiled = await compileShader(
    `
#import forgeax_cloud::depth_minmax::cloud_mode0_depth_range_meters
@group(0) @binding(0) var<storage, read_write> output: array<vec2f>;
@compute @workgroup_size(1) fn distances() {
  // Homogeneous (1000 x, 1000 y, 1000, Z), giving 1250 / Z along this ray.
  let inverseViewProjection = mat4x4f(vec4f(1000, 0, 0, 0), vec4f(0, 1000, 0, 0),
    vec4f(0, 0, 0, 1), vec4f(0, 0, 1000, 0));
  let uv = vec2f(0.875, 0.5);
  output[0] = cloud_mode0_depth_range_meters(vec2f(0.25, 0.5), uv, inverseViewProjection, vec3f(0));
  output[1] = cloud_mode0_depth_range_meters(vec2f(0, 0.5), uv, inverseViewProjection, vec3f(0));
}
`,
    { id: 'cloud-depth-range-meter-witness.wgsl', imports },
  );
  if (!compiled.ok) throw compiled.error;
  const adapter = await navigator.gpu.requestAdapter();
  if (!adapter) throw new Error('No WebGPU adapter');
  const device = await adapter.requestDevice();
  const output = device.createBuffer({
    size: 16,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC,
  });
  const readback = device.createBuffer({
    size: 16,
    usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
  });
  try {
    const module = device.createShaderModule({ code: compiled.value.wgsl });
    const pipeline = await device.createComputePipelineAsync({
      layout: 'auto',
      compute: { module, entryPoint: 'distances' },
    });
    const bindings = device.createBindGroup({
      layout: pipeline.getBindGroupLayout(0),
      entries: [{ binding: 0, resource: { buffer: output } }],
    });
    const encoder = device.createCommandEncoder();
    const pass = encoder.beginComputePass();
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, bindings);
    pass.dispatchWorkgroups(1);
    pass.end();
    encoder.copyBufferToBuffer(output, 0, readback, 0, 16);
    device.queue.submit([encoder.finish()]);
    await readback.mapAsync(GPUMapMode.READ);
    const [near, far, nearWithSky, sky] = new Float32Array(readback.getMappedRange());
    expect(near).toBeCloseTo(2500, 2);
    expect(far).toBeCloseTo(5000, 2);
    expect(nearWithSky).toBe(near);
    expect(sky).toBe(65_504_000);
    readback.unmap();
  } finally {
    output.destroy();
    readback.destroy();
    device.destroy();
  }
});
