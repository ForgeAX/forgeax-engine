/// <reference types="@webgpu/types" />
import type { KernelPipelineTargets } from '@forgeax/engine-render-kernel';
import { expect, it } from 'vitest';
import { volumeLayer } from '../../__tests__/volume.fixture';
import { cloudMediumModule } from '../../authoring/renderer-program';
import { cloudVolumeWgsl } from '../../kernel-wgsl';
import { CLOUD_FOG_FLOATS, CLOUD_LIGHT_FLOATS } from '../lighting';
import { cloudFogWgsl } from '../wgsl';
import { localProbe } from './cloud-grid.fixture';

const instrumented = `
var<private> secondaryCalls:u32;
var<private> testCase:u32;
fn evaluateConservativeDensity(ctx:VolumeContext,p:VolumeParameters)->vec4f {
  return vec4f(select(1.0,0.0,testCase==4u));
}
fn evaluateVolume(ctx: VolumeContext,p:VolumeParameters,density:vec4f)->VolumeSample {
  if ctx.shadowDistanceMeters>0.0 { secondaryCalls++; }
  let extinction=select(p.extinction,0.0,testCase==1u);
  return VolumeSample(vec3f(extinction),vec3f(select(0.8,0.0,testCase==2u)),vec3f(0.0),1.0);
}`;
const probe = `
@group(0) @binding(30) var<storage,read_write> output:array<vec4f>;
@compute @workgroup_size(1)
fn main(@builtin(global_invocation_id) id:vec3u) {
  testCase = id.x;
  let origin=vec3f(select(0.0,100000.0,testCase==3u),0.0,0.0);
  let ray=CloudRay(origin,vec3f(0,1,0));
  let result=cloud_march(ray,ray,ray,vec2f(10.0,1000.0),0.5,0.0);
  output[id.x*2u]=result.color;
  output[id.x*2u+1u]=vec4f(f32(secondaryCalls),result.depth.x,result.closest.a,result.depth.y);
}`;

it('selects either Beer maps or the secondary march, skipping empty and purely absorbing samples', async () => {
  const adapter = await navigator.gpu.requestAdapter();
  if (!adapter) throw new Error('Dawn adapter unavailable');
  if (process.env.FORGEAX_CLOUD_REQUIRE_HARDWARE === '1')
    expect(adapter.info.isFallbackAdapter).toBe(false);
  const device = await adapter.requestDevice();
  const resources: { destroy(): void }[] = [];
  function buffer(size: number, usage: GPUBufferUsageFlags) {
    const result = device.createBuffer({ size, usage });
    resources.push(result);
    return result;
  }
  function uniform(binding: number, words: Float32Array): GPUBindGroupEntry {
    const target = buffer(words.byteLength, GPUBufferUsage.COPY_DST | GPUBufferUsage.UNIFORM);
    device.queue.writeBuffer(target, 0, words);
    return { binding, resource: { buffer: target } };
  }
  try {
    const frame = new Float32Array(124);
    frame.set([0, -6360000, 0, 6360000], 52);
    frame.set([5000, 10000, 350000, 50000], 56);
    frame.set([0, 0, 15000, 0.005], 60);
    frame.set([2, 2, 2, 1 / 15000], 64);
    frame.set([10, 1, 0, 0], 68);
    frame[112] = 1;
    frame[120] = frame[121] = 1;
    const lights = new Float32Array(CLOUD_LIGHT_FLOATS);
    lights.set([0, 1, 0, 0, 1, 1, 1, 0, 1, 1, 1, 0, 1, 1, 1, 0], 0);
    lights.set([0, 10000, 0, 50000, 1, 0, 0, 40000, 0, 0, -1, 0, 0, 1, 0, 0], 32);
    lights[92] = 1;
    const map = device.createTexture({
      format: 'rgba8unorm',
      size: [1, 1, 1],
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
    });
    resources.push(map);
    device.queue.writeTexture({ texture: map }, new Uint8Array([0, 0, 0, 255]), {}, [1, 1, 1]);
    const view = map.createView();
    const output = buffer(160, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC);
    const stage = buffer(160, GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ);
    async function observe(raymarchShadow: boolean) {
      const { material } = volumeLayer({
        raymarchShadow,
        ground: false,
        octaves: 0,
        conservative: true,
      });
      const wgsl = cloudMediumModule(
        instrumented,
        { extinction: { kind: 'scalar', unit: 'm^-1', default: 0.0001 } },
        material.settings,
        {},
      );
      const targets = { extras: { 'cloud-shadow-0': {} } } as unknown as KernelPipelineTargets;
      const source = `${cloudVolumeWgsl({ ...material, wgsl }, 'main', true, targets)}\n${probe}`;
      const module = device.createShaderModule({ code: source });
      expect(
        (await module.getCompilationInfo()).messages.filter((m) => m.type === 'error'),
      ).toEqual([]);
      const pipeline = await device.createComputePipelineAsync({
        layout: 'auto',
        compute: { module, entryPoint: 'main' },
      });
      const entries: GPUBindGroupEntry[] = [
        uniform(0, frame),
        uniform(10, lights),
        { binding: 11, resource: view },
        { binding: 12, resource: view },
        {
          binding: 13,
          resource: device.createSampler({ minFilter: 'linear', magFilter: 'linear' }),
        },
        { binding: 14, resource: view },
        uniform(16, new Float32Array(CLOUD_FOG_FLOATS)),
        { binding: 30, resource: { buffer: output } },
        uniform(32, new Float32Array([0.0001, 0, 0, 0])),
      ];
      const encoder = device.createCommandEncoder();
      const pass = encoder.beginComputePass();
      pass.setPipeline(pipeline);
      pass.setBindGroup(
        0,
        device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries }),
      );
      pass.dispatchWorkgroups(5);
      pass.end();
      encoder.copyBufferToBuffer(output, 0, stage, 0, 160);
      device.queue.submit([encoder.finish()]);
      await stage.mapAsync(GPUMapMode.READ);
      const result = new Float32Array(stage.getMappedRange()).slice();
      stage.unmap();
      return result;
    }
    const mapResult = await observe(false);
    const rayResult = await observe(true);
    for (const row of [0, 1, 2, 3]) expect(mapResult[row * 8 + 4]).toBe(0);
    expect(rayResult[4]).toBeGreaterThan(0);
    expect(rayResult[12]).toBe(0);
    expect(rayResult[20]).toBe(0);
    expect(rayResult[28]).toBeGreaterThan(0);
    expect(mapResult[0]).toBeGreaterThan(rayResult[0] ?? 0);
    // –1403,1435. Evaluated vacuum uses the safe
    // extinction threshold over the 10 km interval. Skipped space is identity.
    expect(Array.from(rayResult.subarray(8, 11))).toEqual([0, 0, 0]);
    expect(rayResult[11]).toBeCloseTo(Math.exp(-1e-6 * 10000), 6);
    expect(Array.from(rayResult.subarray(32, 36))).toEqual([0, 0, 0, 1]);
    expect(rayResult[36]).toBe(0);
    expect(Array.from(rayResult.subarray(16, 19))).toEqual([0, 0, 0]);
    expect(rayResult[19]).toBeGreaterThan(0);
    expect(rayResult[19]).toBeLessThan(1);
    const near = rayResult[6] ?? Number.NaN;
    expect(near).toBeCloseTo(Math.exp(-0.5), 4);
    expect(rayResult[5]).toBeCloseTo((7.5 + 12.5 * near) / (1 + near), 3);
  } finally {
    for (const resource of resources) resource.destroy();
    device.destroy();
  }
}, 30000);

it('preserves the high ray denominator and separates directional fog from ambient opacity', async () => {
  const adapter = await navigator.gpu.requestAdapter();
  if (!adapter) throw new Error('Dawn adapter unavailable');
  if (process.env.FORGEAX_CLOUD_REQUIRE_HARDWARE === '1')
    expect(adapter.info.isFallbackAdapter).toBe(false);
  const device = await adapter.requestDevice();
  const uniform = device.createBuffer({
    size: CLOUD_FOG_FLOATS * Float32Array.BYTES_PER_ELEMENT,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  });
  const dst = device.createBuffer({
    size: 80,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC,
  });
  const stage = device.createBuffer({
    size: 80,
    usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
  });
  const sky = device.createTexture({
    size: [1, 1],
    format: 'rgba8unorm',
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
  });
  try {
    const source =
      cloudFogWgsl({ extras: {} } as unknown as KernelPipelineTargets) +
      `
@group(0) @binding(30) var<storage,read_write> readings:array<vec4f>;
@compute @workgroup_size(1) fn test_fog(){
  let ray=vec3f(sqrt(1.0-0.5631*0.5631),0.5631,0.0);
  let p=24682.6*ray;
  readings[0]=cloud_fog_transport(p,vec4f(0));
  readings[1]=cloud_fog_transport(p,vec4f(1,1,1,0));
  readings[2]=cloud_fog_transport(vec3f(10000,0,0),vec4f(0));
  readings[3]=cloud_fog_transport(vec3f(50,0,0),vec4f(0));
  readings[4]=cloud_fog_transport(vec3f(201000,0,0),vec4f(0.2,0.3,0.4,0.5));
}`;
    const module = device.createShaderModule({ code: source });
    const pipeline = await device.createComputePipelineAsync({
      layout: 'auto',
      compute: { module, entryPoint: 'test_fog' },
    });
    const words = new Float32Array(CLOUD_FOG_FLOATS);
    words[19] = 0.002026226371526718;
    words[20] = 0.2 * 0.1 * Math.LN2;
    words[21] = 0.616;
    words[24] = 200000;
    words[28] = 1; // direction along +X
    words[31] = 1; // hasPrimary
    words[32] = 4 * Math.PI; // unit red isotropic source
    words[35] = 1; // physical atmosphere, directionalInscatteringLuminance stays zero
    words[39] = 4;
    words[43] = 100;
    words[48] = 1;
    device.queue.writeBuffer(uniform, 0, words);
    device.queue.writeTexture({ texture: sky }, new Uint8Array([0, 255, 0, 255]), {}, [1, 1]);
    const encoder = device.createCommandEncoder();
    const pass = encoder.beginComputePass();
    pass.setPipeline(pipeline);
    pass.setBindGroup(
      0,
      device.createBindGroup({
        layout: pipeline.getBindGroupLayout(0),
        entries: [
          { binding: 12, resource: sky.createView() },
          { binding: 16, resource: { buffer: uniform } },
          { binding: 30, resource: { buffer: dst } },
        ],
      }),
    );
    pass.dispatchWorkgroups(1);
    pass.end();
    encoder.copyBufferToBuffer(dst, 0, stage, 0, 80);
    device.queue.submit([encoder.finish()]);
    await stage.mapAsync(GPUMapMode.READ);
    const data = new Float32Array(stage.getMappedRange()).slice();
    stage.unmap();
    // Independent reference in cm and base 2.
    const d = 24682.6;
    const falloff = (0.2 / 1000) * d * 100 * 0.5631;
    const shared = ((0.0436 / 1000) * 2 ** ((-0.2 / 1000) * 240) * (1 - 2 ** -falloff)) / falloff;
    const transmission = 2 ** (-shared * d * 100);
    expect(data[6]).toBeCloseTo(transmission, 5);
    expect(data[1]).toBeCloseTo(1 - transmission, 5);
    expect(data[0]).toBeCloseTo((1 - 0.5631 ** 2) ** 2 * (1 - 2 ** (-shared * (d - 100) * 100)), 5);
    expect(data[8]).toBeCloseTo(1, 5);
    expect(data[9]).toBeCloseTo(0.616, 5);
    expect(data[12]).toBe(0);
    expect(Array.from(data.slice(16))).toEqual(Array.from(new Float32Array([0.2, 0.3, 0.4, 0.5])));
  } finally {
    uniform.destroy();
    dst.destroy();
    stage.destroy();
    sky.destroy();
    device.destroy();
  }
}, 30000);

it('shares one four-sample shadow ray across three scattering orders, even at light 513', async () => {
  const adapter = await navigator.gpu.requestAdapter();
  if (!adapter) throw new Error('Dawn adapter unavailable');
  if (process.env.FORGEAX_CLOUD_REQUIRE_HARDWARE === '1')
    expect(adapter.info.isFallbackAdapter).toBe(false);
  const device = await adapter.requestDevice();
  const buffers: GPUBuffer[] = [];
  const textures: GPUTexture[] = [];
  function allocate(size: number, usage: GPUBufferUsageFlags) {
    const buffer = device.createBuffer({ size, usage });
    buffers.push(buffer);
    return buffer;
  }
  function uniform(binding: number, data: Float32Array): GPUBindGroupEntry {
    const buffer = allocate(data.byteLength, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
    device.queue.writeBuffer(buffer, 0, data.slice());
    return { binding, resource: { buffer } };
  }
  try {
    const frame = new Float32Array(124);
    frame.set([0, -6360000, 0, 6360000], 52);
    frame.set([5000, 10000, 350000, 50000], 56);
    const output = allocate(16, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC);
    const readback = allocate(16, GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ);
    for (const clustered of [false, true]) {
      const { table, source, uniforms, bytes } = localProbe(clustered);
      const size = [table.width, table.height];
      const texture = device.createTexture({
        size,
        format: 'rgba32uint',
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
      });
      textures.push(texture);
      device.queue.writeTexture(
        { texture },
        bytes.slice(),
        { bytesPerRow: table.width * 16 },
        size,
      );
      const pipeline = await device.createComputePipelineAsync({
        layout: 'auto',
        compute: { module: device.createShaderModule({ code: source }), entryPoint: 'main' },
      });
      const group = device.createBindGroup({
        layout: pipeline.getBindGroupLayout(0),
        entries: [
          uniform(0, frame),
          uniform(10, uniforms.get(10) as Float32Array),
          uniform(16, uniforms.get(16) as Float32Array),
          { binding: 23, resource: texture.createView() },
          { binding: 30, resource: { buffer: output } },
          uniform(32, new Float32Array([0.01, 0, 0, 0])),
        ],
      });
      const encoder = device.createCommandEncoder();
      const pass = encoder.beginComputePass();
      pass.setPipeline(pipeline);
      pass.setBindGroup(0, group);
      pass.dispatchWorkgroups(1);
      pass.end();
      encoder.copyBufferToBuffer(output, 0, readback, 0, 16);
      device.queue.submit([encoder.finish()]);
      await readback.mapAsync(GPUMapMode.READ);
      const data = new Float32Array(readback.getMappedRange()).slice();
      readback.unmap();
      if (process.env.FORGEAX_CLOUD_REQUIRE_HARDWARE === '1') {
        const { device, vendor, isFallbackAdapter } = adapter.info;
        process.stdout.write(
          `cloud-grid-readback ${JSON.stringify({ device, vendor, isFallbackAdapter, clustered, table, observed: Array.from(data) })}\n`,
        );
      }
      expect(data[3]).toBe(4);
      expect(data[0]).toBeCloseTo(Math.exp(-1), 5);
      expect(data[1]).toBeCloseTo(Math.exp(-0.5), 5);
      expect(data[2]).toBeCloseTo(Math.exp(-0.125), 5);
    }
  } finally {
    for (const resource of [...buffers, ...textures]) resource.destroy();
    device.destroy();
  }
}, 30000);
