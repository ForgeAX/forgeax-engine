import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { mobilePcf3Shader } from '../kernel/forward-pass-variant.js';
import { mobileCsmInvTransition } from '../kernel-frame/standard-renderer-helpers.js';

const mobile = readFileSync(
  new URL('../kernel/pipeline-assets/lighting/ltc-planar/mobile-pcf3.wgsl', import.meta.url),
  'utf8',
);

const gradient = readFileSync(
  new URL(
    '../kernel/pipeline-assets/lighting/ltc-planar/receiver-plane-gradient.wgsl',
    import.meta.url,
  ),
  'utf8',
);

// Nine separate bilinear lookups form a reference independent of the optimized 4x4 weights.
function reference(x: number, y: number, z: number, slope: number): number {
  const depth = (u: number, v: number) => {
    const clamp = (n: number) => Math.max(0, Math.min(7, n));
    return ((clamp(u) + 3 * clamp(v)) % 8) / 8;
  };
  const visibility = (u: number, v: number) => {
    const dx = Math.min(7, Math.max(0, u)) + 0.5 - x;
    const dy = Math.min(7, Math.max(0, v)) + 0.5 - y;
    const tapZ = Math.max(0.00001, z) + Math.max(0, (dx - 0.5 * dy) * slope);
    return Math.max(0, Math.min(1, 1 + (tapZ - depth(u, v)) * 1.6));
  };
  let sum = 0;
  for (let j = -1; j <= 1; j++) {
    for (let i = -1; i <= 1; i++) {
      const u = x + i - 0.5;
      const v = y + j - 0.5;
      const left = Math.floor(u);
      const top = Math.floor(v);
      const a = u - left;
      const b = v - top;
      const row = (t: number) => visibility(left, t) * (1 - a) + visibility(left + 1, t) * a;
      sum += row(top) * (1 - b) + row(top + 1) * b;
    }
  }
  return sum / 9;
}

it.each([
  false,
  true,
])('gather=%s matches a soft reverse-Z 3x3 PCF reference at texel centers, subpixels and both borders', async (gather) => {
  const adapter = await navigator.gpu.requestAdapter();
  if (!adapter) throw new Error('Mobile CSM requires a Dawn adapter');
  const device = await adapter.requestDevice();
  const points = [0.5, 0.98, 2.5, 3.241, 5, 7.5].flatMap((x) =>
    [0.5, 1.15, 5.5, 7.5].flatMap((y) =>
      [0, 0.3, 0.75, 1].flatMap((z) => [0, 0.2, -0.1].map((slope) => [x, y, z, slope] as const)),
    ),
  );
  const size = points.length * 4 * Float32Array.BYTES_PER_ELEMENT;
  const texture = device.createTexture({
    size: [8, 8, 2],
    format: 'depth32float',
    usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
  });
  const inputs = device.createBuffer({
    size,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
  });
  const results = device.createBuffer({
    size,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC,
  });
  const read = device.createBuffer({
    size,
    usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
  });
  try {
    device.pushErrorScope('validation');
    const shader = device.createShaderModule({
      code: `
@group(0) @binding(0) var t_shadow_csm: texture_depth_2d_array;
@group(0) @binding(1) var<storage, read> points: array<vec4<f32>>;
@group(0) @binding(2) var<storage, read_write> result: array<vec4<f32>>;
${gradient}
${mobilePcf3Shader(mobile, gather, 0, 3)}
@vertex fn vs(@builtin(vertex_index) i:u32) -> @builtin(position) vec4<f32> {
  return vec4<f32>(f32((i << 1u) & 2u)*2.0-1.0,f32(i & 2u)*2.0-1.0,0.0,1.0);
}
@fragment fn fs(@builtin(position) p:vec4<f32>) -> @builtin(frag_depth) f32 {
  return f32((u32(p.x) + 3u*u32(p.y)) % 8u) / 8.0;
}
@compute @workgroup_size(1) fn check(@builtin(global_invocation_id) id:vec3<u32>) {
  let p=points[id.x];
  let inv_transition = ${mobileCsmInvTransition(new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]), 0, 8)};
  let visibility=mobile_csm_pcf3(p.xy,vec2<f32>(8.0),1,p.z,inv_transition,vec2<f32>(p.w,-0.5*p.w));
  let normal = vec3<f32>(p.z, 0.5 * p.z, p.w);
  let scale = select(1.0, 0.0, p.x < 0.75);
  let grad = directionalReceiverGradient(vec3<f32>(1,0,0), vec3<f32>(0,1,0), normal, p.w, vec3<f32>(scale));
  result[id.x]=vec4<f32>(visibility, grad, 0.0);
}`,
    });
    const draw = await device.createRenderPipelineAsync({
      layout: 'auto',
      vertex: { module: shader, entryPoint: 'vs' },
      fragment: { module: shader, entryPoint: 'fs', targets: [] },
      depthStencil: { format: 'depth32float', depthCompare: 'always', depthWriteEnabled: true },
    });
    const sample = await device.createComputePipelineAsync({
      layout: gather
        ? device.createPipelineLayout({
            bindGroupLayouts: [
              device.createBindGroupLayout({
                entries: [
                  {
                    binding: 0,
                    visibility: GPUShaderStage.COMPUTE,
                    texture: { sampleType: 'depth', viewDimension: '2d-array' },
                  },
                  {
                    binding: 1,
                    visibility: GPUShaderStage.COMPUTE,
                    buffer: { type: 'read-only-storage' },
                  },
                  { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
                  {
                    binding: 3,
                    visibility: GPUShaderStage.COMPUTE,
                    sampler: { type: 'non-filtering' },
                  },
                ],
              }),
            ],
          })
        : 'auto',
      compute: { module: shader, entryPoint: 'check' },
    });
    device.queue.writeBuffer(inputs, 0, new Float32Array(points.flat()));
    const encoder = device.createCommandEncoder();
    const pass = encoder.beginRenderPass({
      colorAttachments: [],
      depthStencilAttachment: {
        view: texture.createView({ dimension: '2d', baseArrayLayer: 1, arrayLayerCount: 1 }),
        depthLoadOp: 'clear',
        depthClearValue: 0,
        depthStoreOp: 'store',
      },
    });
    pass.setPipeline(draw);
    pass.draw(3);
    pass.end();
    const compute = encoder.beginComputePass();
    compute.setPipeline(sample);
    compute.setBindGroup(
      0,
      device.createBindGroup({
        layout: sample.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: texture.createView({ dimension: '2d-array' }) },
          { binding: 1, resource: { buffer: inputs } },
          { binding: 2, resource: { buffer: results } },
          ...(gather ? [{ binding: 3, resource: device.createSampler() }] : []),
        ],
      }),
    );
    compute.dispatchWorkgroups(points.length);
    compute.end();
    encoder.copyBufferToBuffer(results, 0, read, 0, size);
    device.queue.submit([encoder.finish()]);
    await read.mapAsync(GPUMapMode.READ);
    expect(await device.popErrorScope()).toBeNull();
    const values = new Float32Array(read.getMappedRange());
    for (const [i, [x, y, z, slope]] of points.entries()) {
      expect(values[4 * i], JSON.stringify([x, y, z, slope])).toBeCloseTo(
        reference(x, y, z, slope),
        5,
      );
      // Scalar reference retains the original length and division, including
      // grazing directions, opposite faces and degenerate projection scales.
      const denom = Math.max(Math.abs(slope), Math.hypot(-2 * z, z, slope) * 0.0872665);
      const inv = x < 0.75 || denom <= 1e-6 ? 0 : (slope < 0 ? -1 : 1) / denom;
      expect(values[4 * i + 1]).toBeCloseTo(-2 * z * inv, 5);
      expect(values[4 * i + 2]).toBeCloseTo(z * inv, 5);
    }
    read.unmap();
  } finally {
    read.destroy();
    results.destroy();
    inputs.destroy();
    texture.destroy();
    device.destroy();
  }
});
