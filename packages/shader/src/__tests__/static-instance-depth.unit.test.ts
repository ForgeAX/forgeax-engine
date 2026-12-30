import { expect, it, vi } from 'vitest';
import {
  eligibleDepthStream,
  type StaticDepthEntry,
  StaticInstanceDepth,
} from '../kernel-frame/cluster-lod/static-instance-depth';
import { STATIC_INSTANCE_DEPTH } from '../kernel-frame/cluster-lod/static-instance-depth-wgsl';
import type { SceneVelocityDrawItem } from '../kernel-frame/features/scene-velocity-feature';
import type { KernelAssetApi, KernelGraphFrameResources } from '../kernel-frame/kernel-interfaces';
import type { BufferId } from '../kernel-frame/kernel-primitives';

function entry(count: number): StaticDepthEntry {
  return {
    item: {
      instanceCount: count,
      instanceBuf: 4,
      instanceDepthBounds: new Float32Array(6),
      indexCount: 36,
      motionValid: true,
      writeVelocity: false,
      reactive: 0,
    } as SceneVelocityDrawItem,
  };
}

it('admits only bounded static depth pairs', () => {
  const it = entry(4096).item;
  expect(eligibleDepthStream(it)).toBe(true);
  for (const diff of [
    { instanceCount: 4097 },
    { instanceCount: 1 },
    { writeVelocity: true },
    { motionValid: false },
    { reactive: 1 },
    { hasPixelAnimation: true },
    { alphaCutoff: 0.5 },
    { forwardOnlyInDeferred: true },
    { externalIndirectBuf: 1 as BufferId },
    { instanceDepthBounds: undefined },
  ])
    expect(eligibleDepthStream({ ...it, ...diff })).toBe(false);
});
function harness(limit: number, fail = false) {
  let id = 4;
  const destroyBuffer = vi.fn();
  const createBuffer = vi.fn(() => ({ ok: !fail, value: ++id }));
  const depth = new StaticInstanceDepth(
    {
      registerShaderProgram: () => ({ ok: true, value: 1 }),
      createBuffer,
      destroyBuffer,
      destroyShaderProgram: vi.fn(),
    } as unknown as KernelAssetApi,
    limit,
  );
  const res = {
    writeUniform: () => ({ offset: 0, length: 128 }),
    beginBindingSet: () => ({ bindUniformSlice: vi.fn(), bindBuffer: vi.fn(), finish: () => 1 }),
  } as unknown as KernelGraphFrameResources;
  const prepare = (n: number) => {
    const draw = entry(n);
    const vp = new Float32Array(16);
    const main: never[] = [],
      post: never[] = [];
    depth.prepare(res, draw, 1 as BufferId, 128, 64, vp, vp, main, post);
    expect([main.length, post.length]).toEqual(draw.depthPartition ? [1, 1] : [0, 0]);
    return draw.depthPartition?.buffer;
  };
  return { depth, createBuffer, destroyBuffer, prepare };
}
it('retains direct draws on allocation failure and a device limit', () => {
  for (const [limit, fail] of [
    [1024, false],
    [65536, true],
  ] as const) {
    const h = harness(limit, fail);
    expect(h.prepare(65)).toBeUndefined();
    expect(h.depth.allocatedBytes).toBe(0);
    h.depth.dispose();
  }
});
it('bounds scratch including growth, reuses smaller slots and retires unused rows', () => {
  const h = harness(1 << 20);
  const id = h.prepare(65);
  expect(id).toBeDefined();
  expect(h.depth.allocatedBytes).toBe(128 * 144 + 64);
  h.depth.beginFrame();
  expect(h.prepare(17)).toBe(id);
  expect(h.createBuffer).toHaveBeenCalledTimes(1);
  h.depth.beginFrame();
  for (let i = 0; i < 7; i++) expect(h.prepare(4096)).toBeDefined();
  expect(h.prepare(4096)).toBeUndefined();
  expect(h.destroyBuffer).toHaveBeenCalledWith(id);
  h.depth.beginFrame();
  h.depth.beginFrame();
  expect(h.depth.allocatedBytes).toBe(0);
  expect(h.destroyBuffer).toHaveBeenCalledTimes(8);
  h.depth.dispose();
});
it('uses workgroup-parallel ballot compaction and coalesced vec4 pose copy in WGSL', () => {
  expect(STATIC_INSTANCE_DEPTH).toContain('atomicOr(&mask[lane >> 5u]');
  expect(STATIC_INSTANCE_DEPTH).toContain('countOneBits(');
  expect(STATIC_INSTANCE_DEPTH).toContain('t < chunkCount * 8u; t += 64u');
  expect(STATIC_INSTANCE_DEPTH).not.toContain('for (var j=0u;j<64u;j++)');
});
