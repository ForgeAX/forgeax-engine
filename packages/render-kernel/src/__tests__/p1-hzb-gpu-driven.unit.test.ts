// Unit tests for P1 HZB occlusion pyramid, persistent GPU-driven indirect batch table,
// persistent incremental frustum cull cache, persistent object bounds table, and capability gates.

import type { Buffer, RhiDevice } from '@forgeax/engine-rhi';
import {
  GPU_DRIVEN_OCCLUSION_CULL_WGSL,
  HZB_OCCLUSION_DOWNSAMPLE_WGSL,
  HZB_OCCLUSION_MIP0_WGSL,
} from '@forgeax/engine-shader';
import { describe, expect, it, vi } from 'vitest';
import {
  buildHzbPyramidPlan,
  computeHzbPyramidBytes,
  GpuDrivenIndirectBatchTable,
  kernelMat4LookAt,
  kernelMat4Multiply,
  kernelMat4Perspective,
  OCCLUSION_BOUNDS_ROW_FLOATS,
  PersistentFrustumCullCache,
  PersistentObjectBoundsTable,
  reduceReverseZHzbLevelCpu,
  WGSL_GBUFFER_HZB_DOWNSAMPLE,
  WGSL_GBUFFER_HZB_MIP0,
  WGSL_GBUFFER_OCCLUSION_CULL,
} from '../index.js';

function makeMockDevice(capsOverrides?: Partial<RhiDevice['caps']>) {
  const writes: { bufferOffset: number; dataOffset?: number; size?: number }[] = [];
  let createdBuffers = 0;
  let destroyedBuffers = 0;
  const device = {
    caps: {
      backendKind: 'webgpu',
      compute: true,
      indirectDrawing: true,
      firstInstanceIndirect: true,
      storageBuffer: true,
      storageTexture: true,
      ...capsOverrides,
    },
    createBuffer: vi.fn((desc: { label?: string; size: number; usage: number }) => {
      createdBuffers += 1;
      return {
        ok: true as const,
        value: { id: createdBuffers, size: desc.size } as unknown as Buffer,
      };
    }),
    destroyBuffer: vi.fn(() => {
      destroyedBuffers += 1;
    }),
    queue: {
      writeBuffer: vi.fn(
        (
          _buf: Buffer,
          bufferOffset: number,
          _data: ArrayBufferView | ArrayBuffer,
          dataOffset?: number,
          size?: number,
        ) => {
          writes.push({ bufferOffset, dataOffset, size });
          return { ok: true as const, value: undefined };
        },
      ),
    },
  } as unknown as RhiDevice;
  return {
    device,
    writes,
    get createdBuffers() {
      return createdBuffers;
    },
    get destroyedBuffers() {
      return destroyedBuffers;
    },
  };
}

function makeCameraVp(
  eye: readonly [number, number, number],
  target: readonly [number, number, number],
): Float32Array {
  const view = new Float32Array(16);
  const proj = new Float32Array(16);
  const vp = new Float32Array(16);
  kernelMat4LookAt(eye, target, [0, 1, 0], view);
  kernelMat4Perspective(Math.PI / 3, 1.0, 0.1, 50.0, proj);
  kernelMat4Multiply(proj, view, vp);
  return vp;
}

describe('P1 HZB Occlusion Pyramid & GPU-Driven Culling (Unit)', () => {
  it('enforces single WGSL authority in @forgeax/engine-shader', () => {
    expect(HZB_OCCLUSION_MIP0_WGSL).toContain('fn cs_hzb_mip0');
    expect(HZB_OCCLUSION_DOWNSAMPLE_WGSL).toContain('fn cs_hzb_downsample');
    expect(GPU_DRIVEN_OCCLUSION_CULL_WGSL).toContain('fn cs_gbuffer_cull');
    expect(GPU_DRIVEN_OCCLUSION_CULL_WGSL).toContain('fn aabb_intersects_frustum');
    expect(GPU_DRIVEN_OCCLUSION_CULL_WGSL).toContain('fn hzb_box_visible');

    // Re-exports in render-kernel must reference the exact canonical shader strings.
    expect(WGSL_GBUFFER_HZB_MIP0).toBe(HZB_OCCLUSION_MIP0_WGSL);
    expect(WGSL_GBUFFER_HZB_DOWNSAMPLE).toBe(HZB_OCCLUSION_DOWNSAMPLE_WGSL);
    expect(WGSL_GBUFFER_OCCLUSION_CULL).toBe(GPU_DRIVEN_OCCLUSION_CULL_WGSL);
  });

  it('plans POT and odd NPOT HZB pyramids with exact byte budgets and conservative Reverse-Z reduction', () => {
    const pot = buildHzbPyramidPlan(96, 96);
    expect(pot.mipCount).toBe(7); // 96, 48, 24, 12, 6, 3, 1
    expect(pot.levels.map((l) => `${l.width}x${l.height}`)).toEqual([
      '96x96',
      '48x48',
      '24x24',
      '12x12',
      '6x6',
      '3x3',
      '1x1',
    ]);
    expect(pot.totalBytes).toBe(computeHzbPyramidBytes(96, 96));

    const npot = buildHzbPyramidPlan(95, 63);
    expect(npot.levels[0]).toEqual({ level: 0, width: 95, height: 63 });
    expect(npot.levels[npot.mipCount - 1]).toEqual({
      level: npot.mipCount - 1,
      width: 1,
      height: 1,
    });
    expect(npot.totalBytes).toBe(computeHzbPyramidBytes(95, 63));

    // Odd 5x1 reduction -> 2x1: overlapping conservative footprint covers [0,3) and [2,5).
    // A single sky hole (0.0) at x=2 must conservatively pull BOTH output texels to 0.0.
    const oddSrc = new Float32Array([0.8, 0.7, 0.0, 0.9, 0.6]);
    const oddDst = reduceReverseZHzbLevelCpu(oddSrc, 5, 1, 2, 1);
    expect(oddDst[0]).toBe(0.0);
    expect(oddDst[1]).toBe(0.0);

    // Non-finite and out-of-range depths sanitize to 0.0 (farthest in Reverse-Z).
    const badSrc = new Float32Array([0.5, Number.NaN, 0.8, 0.9]);
    const badDst = reduceReverseZHzbLevelCpu(badSrc, 2, 2, 1, 1);
    expect(badDst[0]).toBe(0.0);
  });

  it('GpuDrivenIndirectBatchTable deduplicates per frame, uploads only dirty ranges, and trims cleanly', () => {
    const mock = makeMockDevice();
    const table = new GpuDrivenIndirectBatchTable(64);
    expect(table.ensureBuffer(mock.device)).toBeDefined();
    expect(table.bufferBytes).toBe(64 * 20);

    // Frame 1: 3 draws (2 distinct + 1 duplicate) -> 2 slots uploaded (40 bytes).
    table.beginFrame();
    const off0 = table.record(36, 1, 0, 0, 0);
    const off1 = table.record(36, 1, 0, 0, 0); // duplicate
    const off2 = table.record(72, 2, 36, 8, 1);
    expect(off0).toBe(0);
    expect(off1).toBe(0);
    expect(off2).toBe(20);
    expect(table.count).toBe(2);
    expect(table.uploadBeforeSubmit(mock.device)).toBe(40);
    expect(mock.writes).toHaveLength(1);
    expect(mock.writes[0]).toEqual({ bufferOffset: 0, dataOffset: 0, size: 40 });

    // Frame 2: identical draws -> zero GPU upload!
    table.record(36, 1, 0, 0, 0);
    table.record(72, 2, 36, 8, 1);
    expect(table.uploadBeforeSubmit(mock.device)).toBe(0);
    expect(mock.writes).toHaveLength(1);

    // Frame 3: only slot 1 changes -> uploads ONLY 20 bytes at offset 20!
    table.record(36, 1, 0, 0, 0);
    table.record(72, 3, 36, 8, 1);
    expect(table.uploadBeforeSubmit(mock.device)).toBe(20);
    expect(mock.writes[1]).toEqual({ bufferOffset: 20, dataOffset: 20, size: 20 });

    // Trim destroys GPU buffer and returns exact reclaimed bytes; next frame re-uploads cleanly.
    const freed = table.trim(mock.device);
    expect(freed).toBe(64 * 20);
    expect(table.bufferBytes).toBe(0);
    expect(mock.destroyedBuffers).toBe(1);
    expect(table.ensureBuffer(mock.device)).toBeDefined();
    table.record(36, 1, 0, 0, 0);
    expect(table.uploadBeforeSubmit(mock.device)).toBe(20);
  });

  it('PersistentFrustumCullCache reuses unchanged camera and re-tests only dirty rows', () => {
    const cache = new PersistentFrustumCullCache();
    const vp0 = makeCameraVp([0, 0, 5], [0, 0, 0]);
    // 4 world AABBs: 0 & 1 inside frustum, 2 & 3 far outside frustum.
    const bounds = new Float32Array([
      -0.5, -0.5, -0.5, 0.5, 0.5, 0.5, -0.5, -0.5, -3.5, 0.5, 0.5, -2.5, 40, -1, -1, 42, 1, 1, -42,
      -1, -1, -40, 1, 1,
    ]);

    const s0 = cache.update(vp0, bounds, 4);
    expect(s0.reusedCamera).toBe(false);
    expect(s0.testedRows).toBe(4);
    expect(s0.visibleRows).toBe(2);
    expect(cache.isRowVisible(0)).toBe(true);
    expect(cache.isRowVisible(1)).toBe(true);
    expect(cache.isRowVisible(2)).toBe(false);
    expect(cache.isRowVisible(3)).toBe(false);

    // Same camera, zero dirty rows -> zero rows tested!
    const s1 = cache.update(vp0, bounds, 4);
    expect(s1.reusedCamera).toBe(true);
    expect(s1.testedRows).toBe(0);
    expect(s1.visibleRows).toBe(2);

    // Move row 2 into frustum and mark ONLY row 2 dirty -> tests exactly 1 row!
    bounds.set([-0.5, 0.5, -1.5, 0.5, 1.5, -0.5], 2 * 6);
    cache.invalidateRow(2);
    const s2 = cache.update(vp0, bounds, 4);
    expect(s2.reusedCamera).toBe(true);
    expect(s2.testedRows).toBe(1);
    expect(s2.visibleRows).toBe(3);
    expect(cache.isRowVisible(2)).toBe(true);

    // Rotate camera far away -> invalidates camera, tests all 4 rows, all culled.
    const vpAway = makeCameraVp([0, 0, 5], [0, 0, 20]);
    const s3 = cache.update(vpAway, bounds, 4);
    expect(s3.reusedCamera).toBe(false);
    expect(s3.testedRows).toBe(4);
    expect(s3.visibleRows).toBe(0);
  });

  it('PersistentObjectBoundsTable advances history strictly on commitFrame() and preserves history on discard', () => {
    const table = new PersistentObjectBoundsTable();
    const vp1 = makeCameraVp([0, 0, 5], [0, 0, 0]);
    const vp2 = makeCameraVp([2, 0, 5], [0, 0, 0]);
    const worldA = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 1, 2, 3, 1]);
    const worldB = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 4, 5, 6, 1]);

    // Cold frame -> resetHzb = true, prevWorld == currWorld.
    const p1 = table.prepare(
      [10],
      () => ({
        world: worldA,
        worldOffset: 0,
        boundsMin: [-1, -1, -1],
        boundsMax: [1, 1, 1],
        frustumCulled: true,
      }),
      vp1,
    );
    expect(p1.resetHzb).toBe(true);
    const f32_1 = new Float32Array(p1.bytes.buffer, 0, OCCLUSION_BOUNDS_ROW_FLOATS);
    expect(f32_1[12]).toBe(1);
    table.commitFrame();
    expect(table.historyValid).toBe(true);

    // Frame 2 prepared with worldB, then discarded -> committed history must stay worldA!
    const p2 = table.prepare(
      [10],
      () => ({
        world: worldB,
        worldOffset: 0,
        boundsMin: [-1, -1, -1],
        boundsMax: [1, 1, 1],
        frustumCulled: true,
      }),
      vp2,
    );
    expect(p2.resetHzb).toBe(false);
    const f32_2 = new Float32Array(p2.bytes.buffer, 0, OCCLUSION_BOUNDS_ROW_FLOATS);
    expect(f32_2[12]).toBe(1); // prevWorld from committed frame 1
    table.discardPreparedFrame();

    // Frame 3 prepared after discard -> still sees worldA as prevWorld!
    const p3 = table.prepare(
      [10],
      () => ({
        world: worldB,
        worldOffset: 0,
        boundsMin: [-1, -1, -1],
        boundsMax: [1, 1, 1],
        frustumCulled: true,
      }),
      vp2,
    );
    const f32_3 = new Float32Array(p3.bytes.buffer, 0, OCCLUSION_BOUNDS_ROW_FLOATS);
    expect(f32_3[12]).toBe(1);
    table.commitFrame();

    // Reset history forces resetHzb = true.
    table.resetHistory();
    expect(table.historyValid).toBe(false);
  });
});
