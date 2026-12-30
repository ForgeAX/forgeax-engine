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

it('culls offscreen overhang in post pass while preserving previous-view offscreen and near/far/behind-eye cases', async () => {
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
    const upload = (data: Uint32Array | Float32Array, usage = storage) => {
      const b = device.createBuffer({ size: data.byteLength, usage, mappedAtCreation: true });
      new Uint8Array(b.getMappedRange()).set(new Uint8Array(data.buffer));
      b.unmap();
      return b;
    };
    // Reverse-Z perspective: near=0.5, far=10, fov=90 deg, aspect=1 (w = -z).
    const vp = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0.5 / 9.5, -1, 0, 0, 5 / 9.5, 0];
    const identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
    const radius = 0.1;
    // Slots 0..3: offscreen +x/-x/+y/-y (occluded in pass 0 -> culled in pass 1 even with zero depth).
    // Slot 4: offscreen upper-left with empty edge depth[0]=0 -> stays visible in pass 0!
    // Slot 5: straddles right edge -> occluded in pass 0 -> recovered in pass 1.
    // Slots 6..8: pre-queued directly for pass 1 with near-clip (p.z>=p.w), far-clip (p.z<0), behind-eye (p.w<=0).
    const centers: readonly [number, number, number][] = [
      [4, 0, -2],
      [-4, 0, -2],
      [0, 4, -2],
      [0, -4, -2],
      [-4, 4, -2],
      [2, 0, -2],
      [4, 0, -0.55],
      [4, 0, -10.05],
      [4, 0, 0.5],
    ];
    const n = centers.length;
    const params = new Float32Array(32 * n);
    const bounds = new Float32Array(8 * n);
    const records = new Uint32Array(n);
    const counts = new Uint32Array(4 * n);
    const draws = new Uint32Array(10 * n);
    const src = new Uint32Array(3 * n);
    const clustersU32 = new Uint32Array(bounds.buffer);
    for (const [i, center] of centers.entries()) {
      params.set(identity, i * 32);
      clustersU32.set([i * 3, 3], i * 8 + 2);
      bounds.set([...center, radius], i * 8 + 4);
      // Slots 6..8 skip pass 0 (not in eligible mask for pass 0) and start queued for pass 1.
      records[i] = i >= 6 ? (0x80000000 | i) >>> 0 : i;
      counts.set(i >= 6 ? [0, 0, 0, 1] : [3, 0, 1, 1], i * 4);
      draws.set([3, 1, i * 3], i * 10);
      src.set([3 * i + 1, 3 * i + 2, 3 * i + 3], 3 * i);
    }
    const pair = upload(draws);
    const shared = [
      upload(params),
      upload(bounds),
      upload(records),
      upload(counts),
      pair,
      upload(src),
      upload(new Uint32Array(src.length)),
    ];
    const bytes = draws.byteLength;
    const read = device.createBuffer({
      size: 2 * bytes,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
    });
    const encoder = device.createCommandEncoder();
    for (const post of [0, 1]) {
      const cfg = new Uint32Array(276);
      new Float32Array(cfg.buffer).set(vp);
      // Pass 0 tests slots 0..5 (0x3f); Pass 1 tests all 9 slots (0x1ff).
      cfg.set([16, 16, 1, 2 | post, post ? 0x1ff : 0x3f], 16);
      const depth = new Float32Array(85).fill(post ? 0 : 0.5);
      // Upper-left corner of previous HZB has no depth so slot 4 must stay visible in pass 0.
      if (!post) depth[0] = 0;
      const buffers = [upload(cfg, GPUBufferUsage.UNIFORM), upload(depth), ...shared];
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
    device.queue.submit([encoder.finish()]);
    await read.mapAsync(GPUMapMode.READ);
    const data = new Uint32Array(read.getMappedRange().slice(0));
    read.unmap();
    const emitted = (post: number) => centers.map((_, i) => data[post * 10 * n + i * 10]);
    expect(emitted(0).slice(0, 6)).toEqual([0, 0, 0, 0, 3, 0]);
    expect(emitted(1)).toEqual([0, 0, 0, 0, 0, 3, 3, 3, 3]);
  } finally {
    device.destroy();
  }
});

function retestClusterZ(i: number): number {
  if (i < 64) return i % 2 === 0 ? 0.75 : 0.35;
  if (i < 192) return i % 7 === 0 ? 0.1 : 0.35;
  if (i < 256) return i % 3 === 0 ? 0.75 : 0.35;
  return 0.35;
}

function buildRetestFixture(n: number, compact: boolean) {
  const bounds = new Float32Array(n * 8);
  const clusters = new Uint32Array(bounds.buffer);
  const records = new Uint32Array(compact ? n * 2 : n * 8);
  const source: number[] = [];
  const visible: number[] = [];
  const recovered: number[] = [];
  for (let i = 0; i < n; i++) {
    // >140 clusters deferred in pass 0 (z=0.35 < 0.5) and recovered in pass 1 (0.35 > 0.2),
    // plus permanently occluded (z=0.1 < 0.2) and pass-0 visible (z=0.75 > 0.5).
    const z = retestClusterZ(i);
    const length = 3 * (1 + ((i * 29 + 17) % 128));
    const srcOffset = source.length;
    clusters.set([srcOffset, length], i * 8 + 2);
    bounds.set([0, 0, z, 0.01], i * 8 + 4);
    if (compact) records[i] = i;
    else records.set([i, 1, srcOffset, length], i * 4);
    if (z > 0.5) visible.push(i);
    else if (z > 0.2) recovered.push(i);
    for (let j = 0; j < length; j++) source.push((i + 1) * 512 + j);
  }
  return { bounds, clusters, records, source, visible, recovered };
}

function verifyRetestOutput(
  out: Uint32Array,
  clusters: Uint32Array,
  first: number,
  start: number,
  length: number,
  expectedIds: readonly number[],
) {
  expect(out.subarray(0, first).every((x) => x === 0xdeadbeef)).toBe(true);
  expect(out.subarray(start + length).every((x) => x === 0xdeadbeef)).toBe(true);
  const actual: number[] = [];
  for (let p = start; p < start + length; ) {
    const id = ((out[p] ?? 0) >>> 9) - 1;
    const count = clusters[id * 8 + 3] ?? 0;
    expect(count).toBeGreaterThan(0);
    for (let j = 0; j < count; j++) {
      if (out[p + j] !== (id + 1) * 512 + j) throw new Error('Broken cluster range');
    }
    actual.push(id);
    p += count;
  }
  expect(actual.sort((a, b) => a - b)).toEqual(expectedIds);
}

it.each([
  true,
  false,
])('copies >64 retest survivors cooperatively across rounds with exact counts (compact=%s)', async (compact) => {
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
    const first = 23;
    const identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
    const params = new Float32Array(64);
    params.set(identity);
    params.set(identity, 32);
    const { bounds, clusters, records, source, visible, recovered } = buildRetestFixture(
      n,
      compact,
    );
    expect(recovered.length).toBeGreaterThan(140);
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
    const upload = (data: Uint32Array | Float32Array, usage = storage) => {
      const b = device.createBuffer({ size: data.byteLength, usage, mappedAtCreation: true });
      new Uint8Array(b.getMappedRange()).set(new Uint8Array(data.buffer));
      b.unmap();
      return b;
    };
    const countsBuf = upload(counts);
    const pair = upload(draws);
    const output = upload(dst);
    const shared = [
      upload(params),
      upload(bounds),
      upload(records),
      countsBuf,
      pair,
      upload(new Uint32Array(source)),
      output,
    ];
    const snapBytes = counts.byteLength + draws.byteLength + dst.byteLength;
    const read = device.createBuffer({
      size: 2 * snapBytes,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
    });
    const encoder = device.createCommandEncoder();
    for (const post of [0, 1]) {
      const cfg = new Uint32Array(276);
      new Float32Array(cfg.buffer).set(identity);
      cfg.set([16, 16, n, (compact ? 2 : 0) | post, 3], 16);
      const buffers = [
        upload(cfg, GPUBufferUsage.UNIFORM),
        upload(new Float32Array(85).fill(post ? 0.2 : 0.5)),
        ...shared,
      ];
      const pass = encoder.beginComputePass();
      pass.setPipeline(pipeline);
      pass.setBindGroup(
        0,
        device.createBindGroup({
          layout: pipeline.getBindGroupLayout(0),
          entries: buffers.map((b, binding) => ({ binding, resource: { buffer: b } })),
        }),
      );
      pass.dispatchWorkgroups(2);
      pass.end();
      const baseOff = post * snapBytes;
      encoder.copyBufferToBuffer(countsBuf, 0, read, baseOff, counts.byteLength);
      encoder.copyBufferToBuffer(pair, 0, read, baseOff + counts.byteLength, draws.byteLength);
      encoder.copyBufferToBuffer(
        output,
        0,
        read,
        baseOff + counts.byteLength + draws.byteLength,
        dst.byteLength,
      );
    }
    device.queue.submit([encoder.finish()]);
    await read.mapAsync(GPUMapMode.READ);
    const data = new Uint32Array(read.getMappedRange().slice(0));
    read.unmap();
    let start = first;
    let totalIndices = 0;
    let totalClusters = 0;
    for (const [post, ids] of [visible, recovered].entries()) {
      const base = (post * snapBytes) / 4;
      const cnt = data.subarray(base, base + 4);
      const drw = data.subarray(base + counts.length, base + counts.length + draws.length);
      const out = data.subarray(base + counts.length + draws.length, base + snapBytes / 4);
      const length = ids.reduce((sum, id) => sum + (clusters[id * 8 + 3] ?? 0), 0);
      totalIndices += length;
      totalClusters += ids.length;
      expect([...cnt]).toEqual([totalIndices, 0, totalClusters, post ? totalIndices / 3 : n]);
      expect([...drw.slice(0, 5)]).toEqual([length, 1, start, 0, 0]);
      expect([...drw.slice(10, 20)]).toEqual([...draws.slice(10)]);
      verifyRetestOutput(out, clusters, first, start, length, ids);
      start += length;
    }
  } finally {
    device.destroy();
  }
});
