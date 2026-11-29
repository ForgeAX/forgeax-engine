import { describe, expect, it } from 'vitest';
import { bakeClothSurface, clothNodeFrame } from '../cloth';
import { createMeshBuilder } from '../mesh-builder';

const guid = '019fb265-1819-7000-8000-00000000c107';
const rest = [0, 0, 0, 2, 0, 0, 0, 1, 0];
const faces = [0, 1, 2];
const mesh = createMeshBuilder({
  attributes: {
    position: Float32Array.of(0.5, 0.25, 0, 2, 0, 0, 0, 1, 0),
    normal: Float32Array.of(0, 0, 1, 0, 0, 1, 0, 0, 1),
    tangent: Float32Array.of(1, 0, 0, 1, 1, 0, 0, 1, 1, 0, 0, 1),
    uv: Float32Array.of(0.25, 0.25, 1, 0, 0, 1),
  },
  indices: Uint16Array.of(0, 1, 2),
})
  .build()
  .unwrap();

describe('cloth surface binding', () => {
  it('bakes position, normal endpoint and tangent endpoint in control coordinates', () => {
    const asset = bakeClothSurface(guid, mesh, rest, faces).unwrap();
    expect(asset.bindings.slice(0, 10)).toEqual([0, 0.25, 0.25, 0, 0.25, 0.25, 1, 0.75, 0.25, 0]);
    const pose = [...rest];
    pose[2] = 0.125;
    const frame = clothNodeFrame(asset, pose).unwrap();
    expect(frame[2]).toBe(0.125);
    expect(frame[5]).toBeGreaterThan(0.98);
    expect(Math.hypot(...frame.subarray(3, 6))).toBeCloseTo(1);
    const uniform = clothNodeFrame(asset, pose, 4).unwrap();
    expect(uniform.length).toBe(24);
    for (let v = 0; v < 3; v++) {
      expect(uniform.slice(v * 8, v * 8 + 3)).toEqual(frame.slice(v * 6, v * 6 + 3));
      expect(uniform.slice(v * 8 + 4, v * 8 + 7)).toEqual(frame.slice(v * 6 + 3, v * 6 + 6));
      expect([uniform[v * 8 + 3], uniform[v * 8 + 7]]).toEqual([0, 0]);
    }
    expect(asset.rest).toEqual(rest);
  });
  it('rejects degenerate topology, outside vertices and malformed poses', () => {
    expect(bakeClothSurface(guid, mesh, rest, [1, 1, 2]).ok).toBe(false);
    expect(bakeClothSurface(guid, mesh, [0, 0, 0, 0.1, 0, 0, 0, 0.1, 0], faces).ok).toBe(false);
    const asset = bakeClothSurface(guid, mesh, rest, faces).unwrap();
    expect(clothNodeFrame(asset, []).ok).toBe(false);
    expect(
      clothNodeFrame(
        asset,
        rest.map(() => NaN),
      ).ok,
    ).toBe(false);
    expect(
      clothNodeFrame(
        asset,
        rest.map(() => 0),
      ).ok,
    ).toBe(false);
  });
});
