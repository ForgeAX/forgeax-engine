import { expect, it } from 'vitest';
import {
  buildClusterLodDebugRasterWgsl,
  buildClusterVisibilityViewportWgsl,
} from '../kernel-srp/cluster-lod/cluster-lod-wgsl.js';

const identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];

function fixture(device: GPUDevice) {
  const texture = (format: GPUTextureFormat, scale = 1) =>
    device.createTexture({
      size: [4 * scale, 4 * scale],
      format,
      usage:
        GPUTextureUsage.TEXTURE_BINDING |
        GPUTextureUsage.RENDER_ATTACHMENT |
        GPUTextureUsage.COPY_SRC |
        GPUTextureUsage.COPY_DST,
    });
  const buffer = (data: Uint32Array | Float32Array, uniform = false) => {
    const b = device.createBuffer({
      size: data.byteLength,
      mappedAtCreation: true,
      usage: uniform ? GPUBufferUsage.UNIFORM : GPUBufferUsage.STORAGE,
    });
    new Uint8Array(b.getMappedRange()).set(new Uint8Array(data.buffer));
    b.unmap();
    return { buffer: b };
  };
  const pipeline = (code: string, vertex: string, fragment: string, format: GPUTextureFormat) => {
    const module = device.createShaderModule({ code });
    return device.createRenderPipeline({
      layout: 'auto',
      vertex: { module, entryPoint: vertex },
      fragment: { module, entryPoint: fragment, targets: [{ format }] },
    });
  };
  const raster = pipeline(
    buildClusterLodDebugRasterWgsl(),
    'vs_cluster_lod_debug',
    'fs_cluster_lod_debug',
    'rgba32uint',
  );
  const display = pipeline(
    buildClusterVisibilityViewportWgsl(),
    'vs_main',
    'fs_main',
    'rgba8unorm-srgb',
  );
  const triangles = pipeline(
    buildClusterVisibilityViewportWgsl(true),
    'vs_main',
    'fs_main',
    'rgba8unorm-srgb',
  );
  const view = new Float32Array(2048);
  view.set(identity);
  const objects = new Float32Array(48);
  objects.set(identity);
  objects.set(identity, 24);
  const scene = texture('rgba8unorm');
  const depth = texture('depth32float');
  const hit = texture('rg32uint');
  const mask = texture('r32uint');
  const ids = texture('rgba32uint');
  const samples = [texture('rgba8unorm-srgb'), texture('rgba8unorm-srgb', 2)] as const;
  const read = device.createBuffer({
    size: 256 * 8,
    usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
  });
  const vertices = buffer(new Float32Array([-1, -1, 0, 3, -1, 0, -1, 3, 0]));
  const indices = buffer(new Uint32Array([0, 1, 2]));
  const world = buffer(objects);
  const camera = buffer(view, true);
  return async (mode: number, row: number, scale = 1, offset = 0, cluster = 4, shift = 0) => {
    const encoder = device.createCommandEncoder();
    const start = (target: GPUTexture, program: GPURenderPipeline) => {
      const pass = encoder.beginRenderPass({
        colorAttachments: [{ view: target.createView(), loadOp: 'clear', storeOp: 'store' }],
      });
      pass.setPipeline(program);
      return (resources: GPUBindingResource[]) => {
        pass.setBindGroup(
          0,
          device.createBindGroup({
            layout: program.getBindGroupLayout(0),
            entries: resources.map((resource, binding) => ({ binding, resource })),
          }),
        );
        return pass;
      };
    };
    // Four 2x2 patches. A frame can change the draw row, compact its triangle
    // stream, and move a patch without changing the originating triangle.
    const meta = new Uint32Array(4 * 4);
    const hits = new Uint32Array(32);
    const draw = start(ids, raster);
    for (let i = 0; i < 4; i++) {
      const slot = (i + offset) % 4;
      meta.set([cluster + i, 7 + i, ((11 + i) << 16) | i, 0], slot * 4);
      const x = ((i + shift) % 2) * 2;
      const y = (i >> 1) * 2;
      for (const pixel of [0, 1, 4, 5]) hits.set([row + 1, slot], (4 * y + x + pixel) * 2);
    }
    const records = buffer(meta);
    for (let i = 0; i < 4; i++) {
      const args = buffer(new Uint32Array([row, 3, 0, 4, 0, (i + offset) % 4, 0, 0]), true);
      const pass = draw([camera, args, world, vertices, indices, records]);
      pass.setViewport(((i + shift) % 2) * 2, (i >> 1) * 2, 2, 2, 0, 1);
      pass.draw(3);
      if (i === 3) pass.end();
    }
    device.queue.writeTexture({ texture: hit }, hits, { bytesPerRow: 32 }, [4, 4]);
    const out = scale === 1 ? samples[0] : samples[1];
    const params = buffer(
      new Uint32Array([mode, out.width, out.height, 0, row + 1, 1, 0, 4, 0, 0, 0, 0]),
      true,
    );
    const bindings: GPUBindingResource[] = [
      params,
      ...[scene, depth, hit, mask, ids, ids].map((t) => t.createView()),
    ];
    if (mode === 0) bindings.push(records);
    const beginDisplay = start(out, mode === 0 ? triangles : display);
    const pass = beginDisplay(bindings);
    pass.draw(3);
    pass.end();
    encoder.copyTextureToBuffer({ texture: out }, { buffer: read, bytesPerRow: 256 }, [
      out.width,
      out.height,
    ]);
    device.queue.submit([encoder.finish()]);
    await read.mapAsync(GPUMapMode.READ);
    const bytes = new Uint32Array(read.getMappedRange());
    const pixels = Array.from(
      { length: out.width * out.height },
      (_, n) => bytes[Math.floor(n / out.width) * 64 + (n % out.width)],
    );
    read.unmap();
    return pixels;
  };
}

it('keeps source IDs stable across row and emission changes, while a new cluster changes color', async () => {
  const adapter = await navigator.gpu.requestAdapter();
  if (!adapter) throw new Error('Dawn adapter required');
  const device = await adapter.requestDevice();
  try {
    const render = fixture(device);
    for (const mode of [0, 4, 5, 6]) {
      const initial = await render(mode, 0);
      expect(new Set(initial).size).toBeGreaterThan(1);
      expect
        .soft(await render(mode, 1, 1, 2), `row and output order, mode ${mode}`)
        .toEqual(initial);
      const moved = await render(mode, 1, 1, 3, 4, 1);
      // Compare interiors only: the right/down contours are view dependent.
      for (const p of [0, 2, 8, 10]) expect(moved[p ^ 2]).toBe(initial[p]);
      expect(await render(mode, 0)).toEqual(initial);
      const large = await render(mode, 0, 2);
      const expected = large.map((_, i) => initial[(i >> 4) * 4 + ((i % 8) >> 1)]);
      expect
        .soft(large.filter((v, i) => v !== expected[i]).length, `scaled IDs, mode ${mode}`)
        .toBe(0);
    }
    expect(await render(4, 0, 1, 0, (1 << 20) + 4)).not.toEqual(await render(4, 0));
    expect(await render(4, 0, 1, 0, 5)).not.toEqual(await render(4, 0));
  } finally {
    device.destroy();
  }
});
