import { describe, expect, it } from 'vitest';
import type { MeshId } from '../kernel-frame/kernel-primitives.js';
import {
  groupBatchableFallbackDraws,
  usesOpaqueInstancePage,
} from '../kernel-frame/standard-fallback-batches.js';
import {
  clearFallbackSkinSliceCache,
  createFallbackSkinSliceCache,
  resolveFallbackSkinUniformSlice,
} from '../kernel-frame/standard-fallback-depth-passes.js';
import type { KernelUniformFallbackDraw as Draw } from '../kernel-frame/types.js';

function draw(overrides: Partial<Draw> = {}): Draw {
  return {
    meshId: 1 as MeshId,
    indexCount: 36,
    vertexCount: 24,
    isUint32Index: false,
    firstIndex: 0,
    firstVertex: 0,
    baseVertex: 0,
    transparent: false,
    baseColor: [1, 1, 1, 1],
    emissive: [0, 0, 0],
    roughness: 0.6,
    metallic: 0,
    worldMatrix: new Float32Array(16),
    baseColorTexId: undefined,
    ...overrides,
  };
}

const barrier = draw({ skinned: true });
function plan(draws: Draw[], start: number, end: number) {
  return groupBatchableFallbackDraws(draws.slice(start, end)).map((group) => [
    group.length,
    usesOpaqueInstancePage(group, draws, start, end),
  ]);
}

describe('opaque instance page selection across depth ordering changes', () => {
  it('keeps a split singleton on the same instance program on either side of a skin', () => {
    const x = draw(),
      y = draw(),
      z = draw();
    x.worldMatrix[12] = 4;
    expect(plan([x, y, z, barrier], 0, 3)).toEqual([[3, true]]);
    const ordered = [x, barrier, barrier, y, z];
    expect(plan(ordered, 0, 1)).toEqual([[1, true]]);
    expect(plan(ordered, 3, 5)).toEqual([[2, true]]);
    expect(plan([y, z, barrier, x], 3, 4)).toEqual([[1, true]]);
    expect(ordered).toEqual([x, barrier, barrier, y, z]);
    expect(plan([x, barrier], 0, 1)).toEqual([[1, false]]);
  });
  it('preserves other material groups and leaves unrelated draws on the plain layout', () => {
    const x = draw(),
      y = draw(),
      z = draw(),
      u = draw({ metallic: 0.6 });
    expect(plan([u, x, barrier, y, z], 0, 2)).toEqual([
      [1, false],
      [1, true],
    ]);
    for (const change of [
      { meshId: 2 as MeshId },
      { mirroredFrontFace: true },
      { roughness: 0.3 },
      { transparent: true },
      { fog: false },
      { skinned: true },
      { masked: true },
      { clearcoat: 0.8 },
    ]) {
      expect(plan([x, barrier, draw(change), draw(change)], 0, 1)).toEqual([[1, false]]);
    }
    expect(plan([x, barrier, y], 0, 1)).toEqual([[1, false]]);
    expect(plan([x, barrier, y, u], 0, 1)).toEqual([[1, false]]);
  });
});

it('reuses skin upload storage without reusing previous frame data', () => {
  const uploads: ArrayBufferView[] = [];
  const values: number[] = [];
  const resources = {
    writeUniform(bytes: ArrayBufferView) {
      const offset = uploads.length * bytes.byteLength;
      uploads.push(bytes);
      values.push(new DataView(bytes.buffer, bytes.byteOffset).getFloat32(0, true));
      return { offset, length: bytes.byteLength };
    },
  };
  const slices = createFallbackSkinSliceCache();
  const write = (item: Draw) => resolveFallbackSkinUniformSlice(resources, item, slices);
  expect(write(draw())).toBeUndefined();
  expect(uploads).toHaveLength(0);
  const joints = new Float32Array(16);
  joints[0] = 2;
  const item = draw({ skinned: true, skinJoints: joints });
  const first = write(item);
  expect(write(item)).toEqual(first);
  const local = write(draw({ ...item, skinInLocalSpace: true }));
  expect(local).not.toEqual(first);
  clearFallbackSkinSliceCache(slices);
  joints[0] = 3;
  expect(write(item)).not.toEqual(first);
  expect(values).toEqual([2, 2, 3]);
  expect(uploads[1]).toBe(uploads[0]);
  expect(uploads[2]).toBe(uploads[0]);
});
