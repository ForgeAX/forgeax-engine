import { expect, it } from 'vitest';
import { STATIC_INSTANCE_DEPTH } from '../static-instance-depth-wgsl.js';

function chunk2DepthZ(lane: number): number {
  // Chunk 2: boundary lanes (0, 1, 30, 31, 32, 33, 62, 63) + mixed pattern
  if (lane === 0 || lane === 31 || lane === 32 || lane === 63) return 0.75;
  if (lane === 1 || lane === 30 || lane === 33 || lane === 62) return 0.35;
  if (lane % 3 === 0) return 0.75;
  return lane % 3 === 1 ? 0.35 : 0.1;
}

function chunk3DepthZ(lane: number): number {
  // Chunk 3: sparse pass-0 and sparse pass-1 survivors
  if (lane === 5 || lane === 31 || lane === 47) return 0.75;
  if (lane === 0 || lane === 19 || lane === 32 || lane === 50 || lane === 63) return 0.35;
  return 0.1;
}

function instanceDepthZ(i: number): number {
  if (i < 64) return 0.75; // Chunk 0: 64/64 dense visible in pass 0
  if (i < 128) return 0.35; // Chunk 1: 0/64 in pass 0 -> 64/64 dense recovery in pass 1
  if (i < 192) return chunk2DepthZ(i - 128);
  if (i < 256) return chunk3DepthZ(i - 192);
  return 0.35; // Chunk 4 (partial tail, i=256): hidden in pass 0 -> recovers in pass 1
}

function buildInstancePairs(n: number) {
  const pairs = new Float32Array(n * 32);
  const pairsU32 = new Uint32Array(pairs.buffer);
  const pass0Ids: number[] = [];
  const pass1Ids: number[] = [];
  for (let i = 0; i < n; i++) {
    const z = instanceDepthZ(i);
    const x = ((i % 7) - 3) * 0.05;
    const y = ((Math.floor(i / 7) % 7) - 3) * 0.05;
    pairs.set([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x, y, z, 1], i * 32);
    for (let w = 0; w < 16; w++) {
      pairsU32[i * 32 + 16 + w] = ((i + 1) << 8) | w;
    }
    if (z > 0.5) pass0Ids.push(i);
    else if (z > 0.2) pass1Ids.push(i);
  }
  return { pairs, pairsU32, pass0Ids, pass1Ids };
}

it('compacts multi-chunk static instances (>64) with parallel ballot scan and coalesced 128B pose copy', async () => {
  const adapter = await navigator.gpu.requestAdapter();
  if (!adapter) throw new Error('Static instance depth needs a GPU adapter');
  const device = await adapter.requestDevice();
  try {
    const pipeline = await device.createComputePipelineAsync({
      layout: 'auto',
      compute: {
        module: device.createShaderModule({ code: STATIC_INSTANCE_DEPTH }),
        entryPoint: 'partitionDepth',
      },
    });
    const n = 257;
    const { pairs, pairsU32, pass0Ids, pass1Ids } = buildInstancePairs(n);
    const outputWords = (9 * n + 4) * 4;
    const storage = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC;
    const upload = (data: Uint32Array | Float32Array, usage = storage) => {
      const b = device.createBuffer({ size: data.byteLength, usage, mappedAtCreation: true });
      new Uint8Array(b.getMappedRange()).set(new Uint8Array(data.buffer));
      b.unmap();
      return b;
    };
    const pairsBuf = upload(pairs);
    const outBuf = upload(new Uint32Array(outputWords).fill(0xdeadbeef));
    const snapBytes = outputWords * 4;
    const read = device.createBuffer({
      size: 2 * snapBytes,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
    });
    const identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
    const encoder = device.createCommandEncoder();
    for (const post of [0, 1]) {
      const cfg = new Uint32Array(32);
      const floats = new Float32Array(cfg.buffer);
      floats.set(identity, 0);
      floats.set([-0.01, -0.01, -0.01, 0], 16);
      floats.set([0.01, 0.01, 0.01, 0], 20);
      cfg.set([16, 16, n, post, 36, 12], 24);
      const buffers = [
        upload(cfg, GPUBufferUsage.UNIFORM),
        upload(new Float32Array(85).fill(post ? 0.2 : 0.5)),
        pairsBuf,
        outBuf,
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
      pass.dispatchWorkgroups(1);
      pass.end();
      encoder.copyBufferToBuffer(outBuf, 0, read, post * snapBytes, snapBytes);
    }
    device.queue.submit([encoder.finish()]);
    await read.mapAsync(GPUMapMode.READ);
    const snap = new Uint32Array(read.getMappedRange().slice(0));
    read.unmap();

    for (const [post, expectedIds] of [pass0Ids, pass1Ids].entries()) {
      const out = snap.subarray(post * outputWords, (post + 1) * outputWords);
      const arg = (9 * n + 2 * post) * 4;
      expect([...out.slice(arg, arg + 8)]).toEqual([36, expectedIds.length, 12, 0, 0, 0, 0, 0]);
      // Pending flags written in pass 0 remain intact across pass 1.
      const pass0Set = new Set(pass0Ids);
      for (let i = 0; i < n; i++) {
        const flagOff = (8 * n + i) * 4;
        expect(out[flagOff]).toBe(pass0Set.has(i) ? 0 : 1);
      }
      // Every compacted 128-byte (32 u32) pose record matches exact source bits in deterministic order.
      for (const [row, srcId] of expectedIds.entries()) {
        const dstOff = row * 32;
        const srcOff = srcId * 32;
        for (let w = 0; w < 32; w++) {
          if (out[dstOff + w] !== pairsU32[srcOff + w]) {
            throw new Error(`Pose mismatch at post=${post} row=${row} srcId=${srcId} word=${w}`);
          }
        }
      }
    }
  } finally {
    device.destroy();
  }
});
