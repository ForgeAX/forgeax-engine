import { expect, it } from 'vitest';
import { CLUSTER_DEPTH_PARTITION } from '../cluster-lod-hzb-wgsl.js';

it.each([
  15, 16,
])('predicts offscreen clusters at the previous edge and recovers only current survivors at extent %i', async (extent) => {
  const adapter = await navigator.gpu.requestAdapter();
  if (!adapter) throw new Error('Cluster depth needs a GPU adapter');
  const device = await adapter.requestDevice();
  try {
    const pipeline = await device.createComputePipelineAsync({
      layout: 'auto',
      compute: {
        module: device.createShaderModule({ code: CLUSTER_DEPTH_PARTITION }),
        entryPoint: 'partitionCut',
      },
    });
    const storage = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC;
    const buffer = (data: Uint32Array | Float32Array, usage = storage) => {
      const b = device.createBuffer({ size: data.byteLength, usage, mappedAtCreation: true });
      new Uint8Array(b.getMappedRange()).set(new Uint8Array(data.buffer));
      b.unmap();
      return b;
    };
    // One triangle per slot. The previous camera misses the four edges and
    // corner. The current wider view reveals them. Only the rim has depth.
    const radius = 1 / 32;
    const cases = [
      [-2, 0, 0.25],
      [2, 0, 0.25],
      [0, -2, 0.25],
      [0, 2, 0.25],
      [2, 2, 0.25],
      [2, 0, 0.5 - radius],
      [2, 0, 1 - radius / 2],
      [2, 0, radius / 2],
      [0, 0, 0.25],
      [-2, 2, 0.25],
      // An in-view box next to the rim still reaches uncovered depth with
      // the existing outward footprint. Do not tighten this case.
      [-0.8125, 0, 0.25],
      [2, 0, 0.25],
    ];
    const n = cases.length;
    const identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
    const params = new Float32Array(32 * n);
    const bounds = new Float32Array(8 * n);
    const records = new Uint32Array(4 * n);
    const counts = new Uint32Array(4 * n);
    const draws = new Uint32Array(10 * n);
    const src = new Uint32Array(3 * n);
    for (const [i, center] of cases.entries()) {
      params.set(identity, i * 32);
      bounds.set([...center, radius], i * 8 + 4);
      records.set([i, 1, i * 3, 3], i * 4);
      counts.set([3, 0, 1, 1], i * 4);
      draws.set([3, 1, i * 3], i * 10);
      src.set([3 * i + 1, 3 * i + 2, 3 * i + 3], 3 * i);
    }
    const shared = [params, bounds, records, counts, draws, src, new Uint32Array(src.length)].map(
      (data) => buffer(data),
    );
    const pair = shared[4],
      output = shared[6];
    if (!pair || !output) throw new Error('Missing partition buffers');
    const bytes = draws.byteLength;
    const read = device.createBuffer({
      size: 2 * bytes + src.byteLength,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
    });
    const encoder = device.createCommandEncoder();
    for (const post of [0, 1]) {
      const cfg = new Uint32Array(276);
      const matrix = new Float32Array(cfg.buffer);
      matrix.set(identity);
      if (post) matrix[0] = matrix[5] = 0.25;
      // Slot 11 is moving and must never participate in either partition.
      cfg.set([extent, extent, 1, post, 0x7ff], 16);
      const depth = new Float32Array(85);
      for (let i = 0; i < 64; i++) {
        const x = i % 8,
          y = Math.floor(i / 8);
        if (post ? x < 4 : x === 0 || x === 7 || y === 0 || y === 7) depth[i] = 0.5;
      }
      // The upper-left corner of the old view has no depth.
      if (!post) depth[0] = 0;
      const buffers = [buffer(cfg, GPUBufferUsage.UNIFORM), buffer(depth), ...shared];
      const pass = encoder.beginComputePass();
      pass.setPipeline(pipeline);
      pass.setBindGroup(
        0,
        device.createBindGroup({
          layout: pipeline.getBindGroupLayout(0),
          entries: buffers.map((b, binding) => ({ binding, resource: { buffer: b } })),
        }),
      );
      pass.dispatchWorkgroups(n);
      pass.end();
      encoder.copyBufferToBuffer(pair, 0, read, post * bytes, bytes);
    }
    encoder.copyBufferToBuffer(output, 0, read, 2 * bytes, src.byteLength);
    device.queue.submit([encoder.finish()]);
    await read.mapAsync(GPUMapMode.READ);
    const data = new Uint32Array(read.getMappedRange().slice(0));
    read.unmap();
    const indices = (post: number) => cases.map((_, i) => data[post * 10 * n + i * 10]);
    // Equal reverse Z, near/far clip, uncovered depth and motion stay visible.
    expect(indices(0)).toEqual([0, 0, 0, 0, 0, 3, 3, 3, 3, 3, 3, 3]);
    expect(indices(1)).toEqual([0, 3, 3, 3, 3, 0, 0, 0, 0, 0, 0, 3]);
    expect([...data.slice(20 * n, 20 * n + 6)]).toEqual([0, 0, 0, 4, 5, 6]);
  } finally {
    device.destroy();
  }
});

it('copies compact main ranges through dense, hidden, mixed and partial rounds without touching fallback', async () => {
  const adapter = await navigator.gpu.requestAdapter();
  if (!adapter) throw new Error('Cluster depth needs a GPU adapter');
  const device = await adapter.requestDevice();
  try {
    const pipeline = await device.createComputePipelineAsync({
      layout: 'auto',
      compute: {
        module: device.createShaderModule({ code: CLUSTER_DEPTH_PARTITION }),
        entryPoint: 'partitionCut',
      },
    });
    const n = 257;
    const identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
    const params = new Float32Array(64);
    params.set(identity);
    params.set(identity, 32);
    const bounds = new Float32Array(n * 8);
    const clusters = new Uint32Array(bounds.buffer);
    const records = new Uint32Array(n * 2);
    const source: number[] = [];
    const visible: number[] = [];
    const recovered: number[] = [];
    const first = 19;
    for (let i = 0; i < n; i++) {
      const hidden = (i >= 64 && i < 128) || (i >= 128 && i < 192 && i % 3 === 1);
      const length = 3 * (1 + ((i * 37 + 127) % 128));
      clusters.set([source.length, length], i * 8 + 2);
      bounds.set([0, 0, hidden ? 0.25 : 0.75, 0.01], i * 8 + 4);
      records[i] = i;
      (hidden ? recovered : visible).push(i);
      for (let j = 0; j < length; j++) source.push((i + 1) * 512 + j);
    }
    const counts = new Uint32Array([source.length, 0, n, source.length / 3, 0, 2, n, 0]);
    const draws = new Uint32Array([
      source.length,
      1,
      first,
      0,
      0,
      0,
      1,
      0,
      0,
      0,
      0,
      1,
      0,
      0,
      0,
      246,
      1,
      0,
      0,
      0,
    ]);
    const dst = new Uint32Array(first + source.length + 7).fill(0xdeadbeef);
    const storage = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC;
    function upload(data: Uint32Array | Float32Array, usage = storage) {
      const b = device.createBuffer({ size: data.byteLength, usage, mappedAtCreation: true });
      new Uint8Array(b.getMappedRange()).set(new Uint8Array(data.buffer));
      b.unmap();
      return b;
    }
    const pair = upload(draws);
    const output = upload(dst);
    const shared = [
      upload(params),
      upload(bounds),
      upload(records),
      upload(counts),
      pair,
      upload(new Uint32Array(source)),
      output,
    ];
    const size = draws.byteLength + dst.byteLength;
    const read = device.createBuffer({
      size: 2 * size,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
    });
    const encoder = device.createCommandEncoder();
    for (const post of [0, 1]) {
      const cfg = new Uint32Array(276);
      new Float32Array(cfg.buffer).set(identity);
      cfg.set([16, 16, n, 2 + post, 3], 16);
      const buffers = [
        upload(cfg, GPUBufferUsage.UNIFORM),
        upload(new Float32Array(85).fill(post ? 0 : 0.5)),
        ...shared,
      ];
      const pass = encoder.beginComputePass();
      pass.setPipeline(pipeline);
      pass.setBindGroup(
        0,
        device.createBindGroup({
          layout: pipeline.getBindGroupLayout(0),
          entries: buffers.map((buffer, binding) => ({ binding, resource: { buffer } })),
        }),
      );
      pass.dispatchWorkgroups(2);
      pass.end();
      encoder.copyBufferToBuffer(pair, 0, read, post * size, draws.byteLength);
      encoder.copyBufferToBuffer(output, 0, read, post * size + draws.byteLength, dst.byteLength);
    }
    device.queue.submit([encoder.finish()]);
    await read.mapAsync(GPUMapMode.READ);
    const data = new Uint32Array(read.getMappedRange().slice(0));
    read.unmap();
    let start = first;
    for (const [post, ids] of [visible, recovered].entries()) {
      const base = (post * size) / 4;
      const out = data.subarray(base + draws.length, base + size / 4);
      const length = ids.reduce((sum, id) => sum + (clusters[id * 8 + 3] ?? 0), 0);
      expect([...data.slice(base, base + 5)]).toEqual([length, 1, start, 0, 0]);
      expect([...data.slice(base + 10, base + 20)]).toEqual([...draws.slice(10)]);
      expect(out.subarray(0, first).every((x) => x === 0xdeadbeef)).toBe(true);
      expect(out.subarray(start + length).every((x) => x === 0xdeadbeef)).toBe(true);
      if (post) expect(out.slice(0, start)).toEqual(data.slice(draws.length, draws.length + start));
      const actual: number[] = [];
      for (let p = start; p < start + length; ) {
        const id = ((out[p] ?? 0) >>> 9) - 1;
        const count = clusters[id * 8 + 3] ?? 0;
        expect(count).toBeGreaterThan(0);
        for (let j = 0; j < count; j++)
          if (out[p + j] !== (id + 1) * 512 + j) throw new Error('Broken cluster range');
        actual.push(id);
        p += count;
      }
      expect(actual.sort((a, b) => a - b)).toEqual(ids);
      start += length;
    }
    expect(start).toBe(first + source.length);
  } finally {
    device.destroy();
  }
});
