import { DEPTH_PYRAMID_SEED_MSAA_COMPUTE_WGSL } from '@forgeax/engine-shader';
import { expect, it } from 'vitest';
import { createShaderModuleImmediate, rhi } from '../../../../scripts/test/webgpu-test-harness';
import { GPU_SHADER_STAGE_COMPUTE } from '../gpu-stage';
import {
  GPU_TEXTURE_USAGE_COPY_SRC,
  GPU_TEXTURE_USAGE_RENDER_ATTACHMENT,
  GPU_TEXTURE_USAGE_STORAGE_BINDING,
  GPU_TEXTURE_USAGE_TEXTURE_BINDING,
} from '../gpu-texture-usage';
import {
  GPU_BUFFER_USAGE_COPY_DST,
  GPU_BUFFER_USAGE_MAP_READ,
  GPU_BUFFER_USAGE_UNIFORM,
} from '../gpu-usage';

const MSAA_DEPTH_WRITER_WGSL = /* wgsl */ `
@vertex fn vs_main(@builtin(vertex_index) i: u32) -> @builtin(position) vec4<f32> {
  // Right half of the 4x4 target at Reverse-Z depth 0.25 (left half stays cleared at 0.0 -> sky).
  let verts = array<vec2<f32>, 6>(
    vec2<f32>(0.0, -1.0), vec2<f32>(1.0, -1.0), vec2<f32>(1.0, 1.0),
    vec2<f32>(0.0, -1.0), vec2<f32>(1.0,  1.0), vec2<f32>(0.0, 1.0),
  );
  return vec4<f32>(verts[i], 0.25, 1.0);
}
@fragment fn fs_main() {}
`;

it('seeds conservative furthest HZB from a 4x MSAA depth texture on real Dawn GPU', async () => {
  const adapter = (await rhi.requestAdapter()).unwrap();
  const device = (await adapter.requestDevice()).unwrap();

  const msaaDepth = device
    .createTexture({
      label: 'hzb-msaa-depth',
      format: 'depth32float',
      size: { width: 4, height: 4, depthOrArrayLayers: 1 },
      sampleCount: 4,
      usage: GPU_TEXTURE_USAGE_RENDER_ATTACHMENT | GPU_TEXTURE_USAGE_TEXTURE_BINDING,
    })
    .unwrap();
  const msaaDepthView = device.createTextureView(msaaDepth, { aspect: 'depth-only' }).unwrap();

  const hzbOut = device
    .createTexture({
      label: 'hzb-msaa-out',
      format: 'r32float',
      size: { width: 2, height: 2, depthOrArrayLayers: 1 },
      usage: GPU_TEXTURE_USAGE_STORAGE_BINDING | GPU_TEXTURE_USAGE_COPY_SRC,
    })
    .unwrap();
  const hzbOutView = device.createTextureView(hzbOut, {}).unwrap();

  const viewBuf = device
    .createBuffer({
      label: 'hzb-msaa-view',
      size: 16,
      usage: GPU_BUFFER_USAGE_UNIFORM | GPU_BUFFER_USAGE_COPY_DST,
    })
    .unwrap();
  // Reverse-Z perspective near=0.1, far=100 -> linearize(0.25) = 0.1 / (0.25 + 0.75 * 0.001) = 0.3988
  device.queue.writeBuffer(viewBuf, 0, new Float32Array([0.1, 100.0, 0.0, 0.0])).unwrap();

  const readback = device
    .createBuffer({
      label: 'hzb-msaa-readback',
      size: 256 * 2,
      usage: GPU_BUFFER_USAGE_COPY_DST | GPU_BUFFER_USAGE_MAP_READ,
    })
    .unwrap();

  const writerMod = createShaderModuleImmediate(device, { code: MSAA_DEPTH_WRITER_WGSL }).unwrap();
  const writerPipe = device
    .createRenderPipeline({
      layout: 'auto',
      vertex: { module: writerMod, entryPoint: 'vs_main' },
      fragment: { module: writerMod, entryPoint: 'fs_main', targets: [] },
      depthStencil: { format: 'depth32float', depthWriteEnabled: true, depthCompare: 'greater' },
      multisample: { count: 4 },
    })
    .unwrap();

  const seedMod = createShaderModuleImmediate(device, {
    code: DEPTH_PYRAMID_SEED_MSAA_COMPUTE_WGSL,
  }).unwrap();
  const seedBgl = device
    .createBindGroupLayout({
      entries: [
        {
          binding: 0,
          visibility: GPU_SHADER_STAGE_COMPUTE,
          texture: { sampleType: 'depth', viewDimension: '2d', multisampled: true },
        },
        {
          binding: 1,
          visibility: GPU_SHADER_STAGE_COMPUTE,
          storageTexture: { access: 'write-only', format: 'r32float', viewDimension: '2d' },
        },
        {
          binding: 2,
          visibility: GPU_SHADER_STAGE_COMPUTE,
          buffer: { type: 'uniform' },
        },
      ],
    })
    .unwrap();
  const seedLayout = device.createPipelineLayout({ bindGroupLayouts: [seedBgl] }).unwrap();
  const seedPipe = device
    .createComputePipeline({
      layout: seedLayout,
      compute: { module: seedMod, entryPoint: 'depth_pyramid_seed_furthest_resolve_msaa' },
    })
    .unwrap();
  const seedBg = device
    .createBindGroup({
      layout: seedBgl,
      entries: [
        { binding: 0, resource: { kind: 'textureView', value: msaaDepthView } },
        { binding: 1, resource: { kind: 'textureView', value: hzbOutView } },
        { binding: 2, resource: { kind: 'buffer', value: { buffer: viewBuf, size: 16 } } },
      ],
    })
    .unwrap();

  const enc = device.createCommandEncoder({ label: 'hzb-msaa-test' }).unwrap();
  const rp = enc.beginRenderPass({
    colorAttachments: [],
    depthStencilAttachment: {
      view: msaaDepthView,
      depthLoadOp: 'clear',
      depthStoreOp: 'store',
      depthClearValue: 0.0,
    },
  });
  rp.setPipeline(writerPipe);
  rp.draw(6, 1, 0, 0);
  rp.end();

  const cp = enc.beginComputePass({ label: 'hzb-msaa-seed' });
  cp.setPipeline(seedPipe);
  cp.setBindGroup(0, seedBg);
  cp.dispatchWorkgroups(1, 1, 1);
  cp.end();

  enc.copyTextureToBuffer(
    { texture: hzbOut, mipLevel: 0, origin: { x: 0, y: 0, z: 0 } },
    { buffer: readback, offset: 0, bytesPerRow: 256, rowsPerImage: 2 },
    { width: 2, height: 2, depthOrArrayLayers: 1 },
  );
  device.queue.submit([enc.finish().unwrap()]);
  await device.queue.onSubmittedWorkDone();

  const mapRes = await readback.mapAsync(1);
  expect(mapRes.ok).toBe(true);
  try {
    const mapped = readback.getMappedRange().unwrap();
    const row0 = new Float32Array(mapped, 0, 2);
    const row1 = new Float32Array(mapped, 256, 2);
    const expectedLinear = 0.1 / (0.25 + 0.75 * (0.1 / 100.0));
    // Left half (x=0) was cleared to 0 (sky) -> EMPTY_DEPTH sentinel (> 1e30)
    expect(row0[0]).toBeGreaterThan(1e30);
    expect(row1[0]).toBeGreaterThan(1e30);
    // Right half (x=1) was covered at Reverse-Z 0.25 -> exact linearized distance
    expect(row0[1]).toBeCloseTo(expectedLinear, 3);
    expect(row1[1]).toBeCloseTo(expectedLinear, 3);
  } finally {
    readback.unmap();
    device.destroyBuffer(readback);
    device.destroyBuffer(viewBuf);
    device.destroyTexture(hzbOut);
    device.destroyTexture(msaaDepth);
  }
});
