import { expect, it } from 'vitest';
import {
  buildScaledForwardSsaoResolveWgsl,
  buildScaledForwardSsaoWgsl,
} from '../kernel/ao-ssr-wgsl.js';

it('specializes reverse-Z pyramid taps for inline SSR while keeping linear surface distances', () => {
  const raw = buildScaledForwardSsaoWgsl('device');
  expect(raw).toContain('let delta = screenSsaoPosition(uv, distance) - center;');
  expect(raw).toContain('let center = screenSsaoPositionAtDistance(in.uv, depth)');
  expect(buildScaledForwardSsaoWgsl()).toContain(
    'let delta = screenSsaoPositionAtDistance(uv, distance) - center;',
  );
});

it('maps odd SSAO grids to scene depth and resolves a near/far edge without bleeding', async () => {
  const adapter = await navigator.gpu.requestAdapter();
  if (!adapter) throw new Error('Forward SSAO requires a Dawn adapter');
  const device = await adapter.requestDevice();
  try {
    device.pushErrorScope('validation');
    const width = 7;
    const height = 5;
    const texture = (w: number, h: number, format: GPUTextureFormat) =>
      device.createTexture({
        size: [w, h],
        format,
        usage:
          GPUTextureUsage.RENDER_ATTACHMENT |
          GPUTextureUsage.TEXTURE_BINDING |
          GPUTextureUsage.COPY_SRC,
      });
    const depth = texture(width, height, 'depth32float');
    const raw = texture(4, 3, 'rgba8unorm');
    const output = texture(width, height, 'r8unorm');
    const hzb = texture(4, 3, 'r32float');
    const u = new Float32Array(68);
    for (const offset of [0, 16, 32]) {
      u[offset] = u[offset + 5] = u[offset + 15] = 1;
      u[offset + 10] = -1;
    }
    u.set([0.5, 2, 80, 50, 2, 0, 0.003, 3, 0.6, 1.7, 0.01, 0, 0, 0, 1, 0, width, height, 1, 0], 48);
    const uniform = device.createBuffer({
      size: u.byteLength,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    device.queue.writeBuffer(uniform, 0, u);
    const read = device.createBuffer({
      size: 256 * 8,
      usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST,
    });
    const encoder = device.createCommandEncoder();
    const seed = device.createShaderModule({
      code: `
      @vertex fn vs(@builtin(vertex_index) i:u32)->@builtin(position) vec4f {
        return vec4f(f32((i<<1u)&2u)*2.0-1.0,f32(i&2u)*2.0-1.0,0,1);
      }
      @fragment fn fs(@builtin(position) p:vec4f)->@builtin(frag_depth) f32 {
        return select(0.25,0.75,p.x>=3.0);
      }`,
    });
    const seedPipeline = await device.createRenderPipelineAsync({
      layout: 'auto',
      vertex: { module: seed, entryPoint: 'vs' },
      fragment: { module: seed, entryPoint: 'fs', targets: [] },
      depthStencil: { format: 'depth32float', depthCompare: 'always', depthWriteEnabled: true },
    });
    const seedPass = encoder.beginRenderPass({
      colorAttachments: [],
      depthStencilAttachment: {
        view: depth.createView(),
        depthLoadOp: 'clear',
        depthClearValue: 0,
        depthStoreOp: 'store',
      },
    });
    seedPass.setPipeline(seedPipeline);
    seedPass.draw(3);
    seedPass.end();
    const draw = async (code: string, entry: string, src: GPUTexture, dst: GPUTexture) => {
      const module = device.createShaderModule({ code });
      const pipeline = await device.createRenderPipelineAsync({
        layout: 'auto',
        vertex: { module, entryPoint: 'vs_ssao' },
        fragment: { module, entryPoint: entry, targets: [{ format: dst.format }] },
      });
      const pass = encoder.beginRenderPass({
        colorAttachments: [
          { view: dst.createView(), loadOp: 'clear', clearValue: [0, 0, 0, 0], storeOp: 'store' },
        ],
      });
      pass.setPipeline(pipeline);
      pass.setBindGroup(
        0,
        device.createBindGroup({
          layout: pipeline.getBindGroupLayout(0),
          entries: [
            { binding: 0, resource: { buffer: uniform } },
            { binding: 1, resource: depth.createView() },
            { binding: 2, resource: src.createView() },
          ],
        }),
      );
      pass.draw(3);
      pass.end();
    };
    // Make the two surfaces maximally different while retaining the real source mapping,
    // view-distance packing and depth-guided reconstruction.
    const code = buildScaledForwardSsaoWgsl().replace(
      'return vec4f(ao, vec3f(bytes)',
      'return vec4f(select(0.0, ao, depth > 0.5), vec3f(bytes)',
    );
    await draw(buildScaledForwardSsaoWgsl('device'), 'fs_ssao_scaled_depth', hzb, raw);
    await draw(code, 'fs_ssao_scaled_depth', hzb, raw);
    await draw(buildScaledForwardSsaoResolveWgsl(), 'fs_ssao_upsample', raw, output);
    encoder.copyTextureToBuffer({ texture: raw }, { buffer: read, bytesPerRow: 256 }, [4, 3]);
    encoder.copyTextureToBuffer(
      { texture: output },
      { buffer: read, offset: 3 * 256, bytesPerRow: 256 },
      [width, height],
    );
    device.queue.submit([encoder.finish()]);
    await read.mapAsync(GPUMapMode.READ);
    expect(await device.popErrorScope()).toBeNull();
    const bytes = new Uint8Array(read.getMappedRange());
    for (let y = 0; y < 3; y++) {
      expect([0, 1, 2, 3].map((x) => bytes[256 * y + 4 * x])).toEqual([0, 0, 255, 255]);
    }
    for (let y = 0; y < height; y++) {
      const start = (3 + y) * 256;
      expect([...bytes.slice(start, start + width)]).toEqual([0, 0, 0, 255, 255, 255, 255]);
    }
    read.unmap();
  } finally {
    device.destroy();
  }
});
