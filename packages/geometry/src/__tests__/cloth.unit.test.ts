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
  it('keeps a folded control surface when crease normals cancel', () => {
    const quadRest = [0, 0, 0, 2, 0, 0, 0, 2, 0, 2, 2, 0];
    const quad = createMeshBuilder({
      attributes: {
        position: Float32Array.from(quadRest),
        normal: Float32Array.of(0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1),
        tangent: Float32Array.of(1, 0, 0, 1, 1, 0, 0, 1, 1, 0, 0, 1, 1, 0, 0, 1),
        uv: Float32Array.of(0, 0, 1, 0, 0, 1, 1, 1),
      },
      indices: Uint16Array.of(0, 1, 2, 1, 3, 2),
    })
      .build()
      .unwrap();
    const asset = bakeClothSurface(guid, quad, quadRest, [0, 1, 2, 1, 3, 2]).unwrap();
    const pose = [...quadRest];
    pose[9] = 2;
    pose[10] = -2;
    const frame = clothNodeFrame(asset, pose).unwrap();
    expect(frame[0]).toBe(0);
    expect(frame[8]).toBe(0);
    expect(Math.hypot(frame[3] ?? 0, frame[4] ?? 0, frame[5] ?? 0)).toBeCloseTo(1);
    expect(Math.hypot(frame[9] ?? 0, frame[10] ?? 0, frame[11] ?? 0)).toBeCloseTo(1);
  });
  it('validates and normalizes pinnedNodes, anchors and cloth physics properties', () => {
    const asset = bakeClothSurface(guid, mesh, rest, faces, {
      pinnedNodes: [2, 0, 2],
      anchors: { hoist: [0, 2, 0] },
      physics: {
        stretch: { naturalFrequency: 10, dampingRatio: 0.35 },
        particleMass: 0.03,
        tensionOnly: true,
      },
    }).unwrap();
    expect(asset.pinnedNodes).toEqual([2, 0]);
    expect(asset.anchors).toEqual({ hoist: [0, 2] });
    expect(asset.physics?.stretch?.naturalFrequency).toBe(10);
    expect(bakeClothSurface(guid, mesh, rest, faces, { pinnedNodes: [3] }).ok).toBe(false);
    expect(bakeClothSurface(guid, mesh, rest, faces, { anchors: { '': [0] } }).ok).toBe(false);
    expect(bakeClothSurface(guid, mesh, rest, faces, { physics: { particleMass: 0 } }).ok).toBe(
      false,
    );
    expect(
      bakeClothSurface(guid, mesh, rest, faces, {
        physics: { stretch: { naturalFrequency: -1, dampingRatio: 0.2 } },
      }).ok,
    ).toBe(false);
  });

  it('binds a fine 32-bit display mesh whose vertices lie on control edges', () => {
    const nu = 65;
    const nv = 33;
    const fine: number[] = [];
    const triangles: number[] = [];
    for (let j = 0; j < nv; j++)
      for (let i = 0; i < nu; i++) {
        fine.push((i / (nu - 1)) * 2, -(j / (nv - 1)) * 1.2, 0);
        if (i < nu - 1 && j < nv - 1) {
          const a = j * nu + i;
          triangles.push(a, a + 1, a + nu + 1, a, a + nu + 1, a + nu);
        }
      }
    const count = nu * nv;
    const display = createMeshBuilder({
      attributes: {
        position: Float32Array.from(fine),
        normal: Float32Array.from({ length: count * 3 }, (_, k) => (k % 3 === 2 ? 1 : 0)),
        tangent: Float32Array.from({ length: count * 4 }, (_, k) =>
          k % 4 === 0 || k % 4 === 3 ? 1 : 0,
        ),
        uv: new Float32Array(count * 2),
      },
      indices: Uint32Array.from(triangles),
    })
      .build()
      .unwrap();
    const baked = bakeClothSurface(guid, display, fine, triangles, {
      physics: { preset: 'denim', arealDensity: 0.4 },
    });
    expect(baked.ok).toBe(true);
    expect(baked.unwrap().physics).toEqual({ preset: 'denim', arealDensity: 0.4 });
    expect(
      bakeClothSurface(guid, display, fine, triangles, { physics: { preset: 'wool' as never } }).ok,
    ).toBe(false);
    expect(
      bakeClothSurface(guid, display, fine, triangles, { physics: { arealDensity: 0 } }).ok,
    ).toBe(false);
  });
});
