import { vec3 } from '@forgeax/engine-math';
import { lodScreenSize } from '@forgeax/engine-types';
import { describe, expect, it } from 'vitest';
import { projectedHeightForBounds } from '../gpu-driven/batch-topology';
import { GPU_SCENE_SCHEMAS } from '../gpu-scene-schema';
import {
  buildGpuLodRows,
  encodeGpuLodRows,
  GPU_LOD_ROOT_SCREEN_SIZE,
  GPU_LOD_ROW_LAYOUT,
  selectGpuLod,
} from '../scene/visibility/gpu-lod';

describe('GPU LOD row schema', () => {
  it('projects absolute coverage and stable draw-template ranges into rows', () => {
    const rows = buildGpuLodRows({
      generation: 7,
      hysteresis: 0.1,
      ranges: [
        { firstIndex: 0, indexCount: 120, baseVertex: 0 },
        { firstIndex: 120, indexCount: 60, baseVertex: 0 },
        { firstIndex: 180, indexCount: 24, baseVertex: 0 },
      ],
      screenSizes: [1, 0.5, 0.2],
      ready: [true, true, false],
    });

    expect(rows).toHaveLength(3);
    expect(rows[1]).toMatchObject({
      generation: 7,
      level: 1,
      screenSize: 0.5,
      firstIndex: 120,
      indexCount: 60,
      ready: true,
    });
    expect(rows[2]?.ready).toBe(false);
    expect(GPU_SCENE_SCHEMAS.lod.fields.map((field) => field.name)).toEqual([
      'generation',
      'level',
      'firstIndex',
      'indexCount',
      'baseVertex',
      'screenSize',
      'hysteresis',
      'ready',
    ]);
    expect(GPU_LOD_ROW_LAYOUT.stride).toBe(32);
  });

  it('encodes the same bytes for CPU and GPU consumers', () => {
    const rows = buildGpuLodRows({
      generation: 3,
      hysteresis: 0.05,
      ranges: [
        { firstIndex: 0, indexCount: 36, baseVertex: -2 },
        { firstIndex: 36, indexCount: 12, baseVertex: -2 },
      ],
      screenSizes: [1, 0.25],
      ready: [true, true],
    });
    const bytes = encodeGpuLodRows(rows);
    expect(bytes.byteLength).toBe(GPU_LOD_ROW_LAYOUT.stride * rows.length);
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    expect(view.getUint32(0, true)).toBe(3);
    expect(view.getUint32(4, true)).toBe(0);
    expect(view.getInt32(16, true)).toBe(-2);
    expect(view.getFloat32(20, true)).toBe(1);
    expect(view.getUint32(GPU_LOD_ROW_LAYOUT.stride + 28, true)).toBe(1);
  });

  it('admits lower levels above screen size 1 so a large mesh near the camera can switch', () => {
    const ranges = [0, 1, 2].map((level) => ({
      firstIndex: level * 3,
      indexCount: 3,
      baseVertex: 0,
    }));
    const rows = buildGpuLodRows({
      generation: 1,
      hysteresis: 0,
      ranges,
      screenSizes: [GPU_LOD_ROOT_SCREEN_SIZE, 1.5, 0.2],
      ready: [true, true, true],
    });
    // A 25 m conifer (bounding sphere radius 15 m) under a 37 degree view.
    const aabb = new Float32Array([-6, 0, -6, 6, 25, 6]);
    const fov = (37 * Math.PI) / 180;
    const at = (distance: number) => {
      const world = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, -12.5, -distance, 1]);
      return projectedHeightForBounds(aabb, world, {
        position: vec3.create(0, 0, 0),
        projection: 'perspective',
        fov,
        orthoTop: 1,
        orthoBottom: -1,
      });
    };
    const radius = Math.hypot(6, 12.5, 6);
    expect(at(20)).toBeCloseTo(lodScreenSize({ radius, distance: 20, fovY: fov }), 5);
    expect(at(20)).toBeGreaterThan(1.5);
    const select = (distance: number) =>
      selectGpuLod(rows, { projectedHeight: at(distance), previousLevel: 0, historyValid: false })
        .level;
    expect(select(20)).toBe(0);
    // Above screen size 1 and below 1.5: LOD1 is already selected 35 m out.
    expect(at(35)).toBeGreaterThan(1);
    expect(select(35)).toBe(1);
    expect(select(400)).toBe(2);
    // The root sentinel stays a finite f32 in the encoded row.
    const view = new DataView(encodeGpuLodRows(rows).buffer);
    expect(view.getFloat32(20, true)).toBe(GPU_LOD_ROOT_SCREEN_SIZE);
  });

  it('rejects non-positive and non-decreasing screen sizes', () => {
    const ranges = [0, 1].map((level) => ({ firstIndex: level * 3, indexCount: 3, baseVertex: 0 }));
    const build = (screenSizes: number[]) =>
      buildGpuLodRows({ generation: 1, hysteresis: 0, ranges, screenSizes, ready: [true, true] });
    expect(() => build([GPU_LOD_ROOT_SCREEN_SIZE, 0])).toThrow(/positive/);
    expect(() => build([1, 2])).toThrow(/strictly decreasing/);
    expect(build([GPU_LOD_ROOT_SCREEN_SIZE, 4]).at(1)?.screenSize).toBe(4);
  });
});
