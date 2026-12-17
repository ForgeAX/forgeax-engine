import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, it } from 'vitest';
import { createShaderModuleImmediate, rhi } from '../../../../scripts/test/webgpu-test-harness';
import { GPU_SHADER_STAGE_COMPUTE } from '../gpu-stage';
import {
  GPU_TEXTURE_USAGE_COPY_DST,
  GPU_TEXTURE_USAGE_TEXTURE_BINDING,
} from '../gpu-texture-usage';
import {
  GPU_BUFFER_USAGE_COPY_DST,
  GPU_BUFFER_USAGE_COPY_SRC,
  GPU_BUFFER_USAGE_MAP_READ,
  GPU_BUFFER_USAGE_STORAGE,
} from '../gpu-usage';

const FALLBACK_BYTES_PER_ROW = 256;

it('samples the actual renderer fallback payload as an exactly neutral tangent normal', async () => {
  const owner = readFileSync(
    resolve(process.cwd(), 'packages/render-kernel/src/pipeline/standard-renderer-resources.ts'),
    'utf8',
  );
  const payloadStart = owner.indexOf('const defaultFlatNormalTexel =');
  const createEnd = owner.indexOf('standard.default-flat-normal', payloadStart);
  const construction = owner.slice(payloadStart, createEnd);
  const formatMatch = construction.match(/format:\s*TEXTURE_FORMAT_(RGBA8_UNORM|RGBA16_FLOAT)/);
  const format =
    formatMatch?.[1] === 'RGBA16_FLOAT'
      ? ('rgba16float' as const)
      : formatMatch?.[1] === 'RGBA8_UNORM'
        ? ('rgba8unorm' as const)
        : undefined;
  if (format !== 'rgba8unorm' && format !== 'rgba16float')
    throw new Error('Unexpected normal fallback format');
  const payloadSource = construction.slice(
    0,
    construction.indexOf('const defaultFlatNormalTexture ='),
  );
  const texel = new Function(`${payloadSource}; return defaultFlatNormalTexel;`)() as
    | Uint8Array
    | Uint16Array;
  const source = readFileSync(
    resolve(process.cwd(), 'packages/shader/src/tbn.wgsl'),
    'utf8',
  ).replace(/^#define_import_path.*$/gm, '');
  const device = (await (await rhi.requestAdapter()).unwrap().requestDevice()).unwrap();
  const descriptor = {
    label: 'normal-fallback-probe',
    size: { width: 1, height: 1, depthOrArrayLayers: 1 },
    mipLevelCount: 1,
    sampleCount: 1,
    dimension: '2d' as const,
    format,
    usage: GPU_TEXTURE_USAGE_TEXTURE_BINDING | GPU_TEXTURE_USAGE_COPY_DST,
    viewFormats: [],
  };
  const texture = device.createTexture(descriptor).unwrap();
  const view = device.createTextureView(texture, {}).unwrap();
  const sampler = device.createSampler({ minFilter: 'linear', magFilter: 'linear' }).unwrap();
  const output = device
    .createBuffer({ size: 16, usage: GPU_BUFFER_USAGE_STORAGE | GPU_BUFFER_USAGE_COPY_SRC })
    .unwrap();
  const readback = device
    .createBuffer({ size: 16, usage: GPU_BUFFER_USAGE_MAP_READ | GPU_BUFFER_USAGE_COPY_DST })
    .unwrap();
  try {
    const rawBytes = new Uint8Array(texel.buffer, texel.byteOffset, texel.byteLength);
    const padded = new Uint8Array(FALLBACK_BYTES_PER_ROW);
    padded.set(rawBytes, 0);
    device.queue
      .writeTexture(
        { texture, mipLevel: 0, origin: { x: 0, y: 0, z: 0 } },
        padded,
        { offset: 0, bytesPerRow: FALLBACK_BYTES_PER_ROW, rowsPerImage: 1 },
        { width: 1, height: 1, depthOrArrayLayers: 1 },
      )
      .unwrap();
    const module = createShaderModuleImmediate(device, {
      code: `${source}
@group(0) @binding(0) var normalTexture: texture_2d<f32>;
@group(0) @binding(1) var normalSampler: sampler;
@group(0) @binding(2) var<storage, read_write> result: vec4<f32>;
@compute @workgroup_size(1) fn probe() {
  let encoded = textureSampleLevel(normalTexture, normalSampler, vec2<f32>(0.37, 0.61), 0.0);
  result = vec4<f32>(decodeTangentSpaceNormalRg(encoded.rg), encoded.a);
}`,
    }).unwrap();
    const groupLayout = device
      .createBindGroupLayout({
        entries: [
          {
            binding: 0,
            visibility: GPU_SHADER_STAGE_COMPUTE,
            texture: { sampleType: 'float', viewDimension: '2d' },
          },
          { binding: 1, visibility: GPU_SHADER_STAGE_COMPUTE, sampler: { type: 'filtering' } },
          { binding: 2, visibility: GPU_SHADER_STAGE_COMPUTE, buffer: { type: 'storage' } },
        ],
      })
      .unwrap();
    const layout = device.createPipelineLayout({ bindGroupLayouts: [groupLayout] }).unwrap();
    const pipeline = device
      .createComputePipeline({ layout, compute: { module, entryPoint: 'probe' } })
      .unwrap();
    const group = device
      .createBindGroup({
        layout: groupLayout,
        entries: [
          { binding: 0, resource: { kind: 'textureView', value: view } },
          { binding: 1, resource: { kind: 'sampler', value: sampler } },
          { binding: 2, resource: { kind: 'buffer', value: { buffer: output } } },
        ],
      })
      .unwrap();
    const encoder = device.createCommandEncoder().unwrap();
    const pass = encoder.beginComputePass();
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, group);
    pass.dispatchWorkgroups(1);
    pass.end();
    encoder.copyBufferToBuffer(output, 0, readback, 0, 16);
    device.queue.submit([encoder.finish().unwrap()]).unwrap();
    const mapped = (await readback.mapAsync(GPU_BUFFER_USAGE_MAP_READ)).unwrap();
    const result = Array.from(new Float32Array(mapped.getMappedRange().unwrap().slice(0)));
    mapped.unmap();
    expect(result).toEqual([0, 0, 1, 1]);
  } finally {
    device.destroyTexture(texture).unwrap();
    device.destroyBuffer(output).unwrap();
    device.destroyBuffer(readback).unwrap();
  }
});
