import { copyMeshAttribute } from '@forgeax/engine-geometry';
import { describe, expect, it } from 'vitest';
import { createRibbonGeometry } from '../../foliage';

describe('createRibbonGeometry', () => {
  it('creates a default base-pivoted ribbon with +Z normals, valid UVs, tangents, and AABB', () => {
    const mesh = createRibbonGeometry().unwrap();
    const pos = copyMeshAttribute(mesh, 'position') as Float32Array;
    const norm = copyMeshAttribute(mesh, 'normal') as Float32Array;
    const uv = copyMeshAttribute(mesh, 'uv') as Float32Array;
    const tan = copyMeshAttribute(mesh, 'tangent') as Float32Array;

    // Default uSegments=2, vSegments=4 -> (3 * 5) = 15 vertices.
    expect(pos.length).toBe(15 * 3);
    expect(mesh.indices?.length).toBe(2 * 4 * 6);
    expect(copyMeshAttribute(mesh, 'uv1')).toBeUndefined();

    for (let i = 0; i < 15; i++) {
      expect(norm[i * 3]).toBeCloseTo(0, 5);
      expect(norm[i * 3 + 1]).toBeCloseTo(0, 5);
      expect(norm[i * 3 + 2]).toBeCloseTo(1, 5);

      const tx = tan[i * 4] as number;
      const ty = tan[i * 4 + 1] as number;
      const tz = tan[i * 4 + 2] as number;
      expect(Math.hypot(tx, ty, tz)).toBeCloseTo(1, 5);
      expect(Math.abs(tan[i * 4 + 3] as number)).toBe(1);
      expect(
        Math.abs(
          tx * (norm[i * 3] as number) +
            ty * (norm[i * 3 + 1] as number) +
            tz * (norm[i * 3 + 2] as number),
        ),
      ).toBeLessThan(1e-4);

      expect(uv[i * 2]).toBeGreaterThanOrEqual(0);
      expect(uv[i * 2]).toBeLessThanOrEqual(1);
      expect(uv[i * 2 + 1]).toBeGreaterThanOrEqual(0);
      expect(uv[i * 2 + 1]).toBeLessThanOrEqual(1);
    }

    expect(mesh.aabb[0]).toBeCloseTo(-0.075, 5);
    expect(mesh.aabb[1]).toBeCloseTo(0, 5);
    expect(mesh.aabb[3]).toBeCloseTo(0.075, 5);
    expect(mesh.aabb[4]).toBeCloseTo(1, 5);
  });

  it('supports tapering to a pointed tip, arch, droop, twist, center pivot, and uv1 tip weights', () => {
    const mesh = createRibbonGeometry({
      length: 0.8,
      width: 0.2,
      widthFn: (t) => 1 - t,
      arch: 0.03,
      droop: Math.PI / 3,
      twist: Math.PI / 4,
      uSegments: 4,
      vSegments: 6,
      pivot: 'center',
      writeTipWeightUv1: true,
    }).unwrap();

    const pos = copyMeshAttribute(mesh, 'position') as Float32Array;
    const norm = copyMeshAttribute(mesh, 'normal') as Float32Array;
    const tan = copyMeshAttribute(mesh, 'tangent') as Float32Array;
    const uv1 = copyMeshAttribute(mesh, 'uv1') as Float32Array;
    const vCount = pos.length / 3;
    expect(vCount).toBe(5 * 7);
    expect(uv1.length).toBe(vCount * 2);

    // Base row uv1.y === 0, tip row uv1.y === 1.
    expect(uv1[1]).toBeCloseTo(0, 5);
    expect(uv1[(vCount - 1) * 2 + 1]).toBeCloseTo(1, 5);

    // Center pivot spans negative and positive Y.
    expect(mesh.aabb[1]).toBeLessThan(-0.2);
    expect(mesh.aabb[4]).toBeGreaterThan(0.2);

    // All normals and tangents stay finite, unit-length, and orthogonal even at pointed tip.
    for (let i = 0; i < vCount; i++) {
      const nx = norm[i * 3] as number;
      const ny = norm[i * 3 + 1] as number;
      const nz = norm[i * 3 + 2] as number;
      expect(Math.hypot(nx, ny, nz)).toBeCloseTo(1, 5);
      const tx = tan[i * 4] as number;
      const ty = tan[i * 4 + 1] as number;
      const tz = tan[i * 4 + 2] as number;
      expect(Math.hypot(tx, ty, tz)).toBeCloseTo(1, 5);
      expect(Math.abs(nx * tx + ny * ty + nz * tz)).toBeLessThan(1e-4);
    }
  });

  it('builds 2-plane X cards and 3-plane star cards preserving uv1', () => {
    const single = createRibbonGeometry({
      length: 1,
      width: 0.5,
      uSegments: 1,
      vSegments: 2,
      crossCount: 1,
      writeTipWeightUv1: true,
    }).unwrap();
    const xCard = createRibbonGeometry({
      length: 1,
      width: 0.5,
      uSegments: 1,
      vSegments: 2,
      crossCount: 2,
      writeTipWeightUv1: true,
    }).unwrap();
    const starCard = createRibbonGeometry({
      length: 1,
      width: 0.5,
      uSegments: 1,
      vSegments: 2,
      crossCount: 3,
      writeTipWeightUv1: true,
    }).unwrap();

    const v1 = (copyMeshAttribute(single, 'position') as Float32Array).length / 3;
    const v2 = (copyMeshAttribute(xCard, 'position') as Float32Array).length / 3;
    const v3 = (copyMeshAttribute(starCard, 'position') as Float32Array).length / 3;
    expect(v2).toBe(v1 * 2);
    expect(v3).toBe(v1 * 3);
    expect((copyMeshAttribute(xCard, 'uv1') as Float32Array).length).toBe(v2 * 2);
    expect((copyMeshAttribute(starCard, 'uv1') as Float32Array).length).toBe(v3 * 2);

    // 90° X-card spans [-0.25, +0.25] along both X and Z.
    expect(xCard.aabb[0]).toBeCloseTo(-0.25, 5);
    expect(xCard.aabb[2]).toBeCloseTo(-0.25, 5);
    expect(xCard.aabb[3]).toBeCloseTo(0.25, 5);
    expect(xCard.aabb[5]).toBeCloseTo(0.25, 5);
  });

  it('rejects invalid ribbon parameters with AssetError', () => {
    expect(createRibbonGeometry({ length: 0 }).ok).toBe(false);
    expect(createRibbonGeometry({ width: -1 }).ok).toBe(false);
    expect(createRibbonGeometry({ uSegments: 0 }).ok).toBe(false);
    expect(createRibbonGeometry({ vSegments: 1.5 }).ok).toBe(false);
    expect(createRibbonGeometry({ droop: Number.NaN }).ok).toBe(false);
    expect(createRibbonGeometry({ widthFn: () => -0.1 }).ok).toBe(false);
    expect(createRibbonGeometry({ widthFn: () => 0 }).ok).toBe(false);
    expect(createRibbonGeometry({ crossCount: 4 as 1 }).ok).toBe(false);
    expect(createRibbonGeometry({ pivot: 'tip' as 'base' }).ok).toBe(false);
    expect(createRibbonGeometry({ fold: Number.NaN }).ok).toBe(false);
    expect(createRibbonGeometry({ bow: Number.POSITIVE_INFINITY }).ok).toBe(false);
  });

  it('supports linear midrib fold and mid-span S-arch bow alongside droop', () => {
    const folded = createRibbonGeometry({
      length: 1.0,
      width: 0.4,
      fold: 0.08,
      bow: 0.12,
      droop: 0.9,
      uSegments: 2,
      vSegments: 6,
    }).unwrap();
    const pos = copyMeshAttribute(folded, 'position') as Float32Array;
    const norm = copyMeshAttribute(folded, 'normal') as Float32Array;
    // Center column (u = 0.5, idx 1) at base row (v = 0) sits at z = 0, while outer edges (idx 0, 2) sit at z = -0.08.
    expect(pos[1 * 3 + 2]).toBeCloseTo(0, 5);
    expect(pos[0 * 3 + 2]).toBeCloseTo(-0.08, 5);
    expect(pos[2 * 3 + 2]).toBeCloseTo(-0.08, 5);
    // Mid-span spine (row 3, col 1 -> vertex 3*3+1 = 10) is lifted along local normal by bow = 0.12.
    const unbowed = createRibbonGeometry({
      length: 1.0,
      width: 0.4,
      fold: 0.08,
      bow: 0,
      droop: 0.9,
      uSegments: 2,
      vSegments: 6,
    }).unwrap();
    const uPos = copyMeshAttribute(unbowed, 'position') as Float32Array;
    const midIdx = 3 * 3 + 1;
    const dist = Math.hypot(
      (pos[midIdx * 3] as number) - (uPos[midIdx * 3] as number),
      (pos[midIdx * 3 + 1] as number) - (uPos[midIdx * 3 + 1] as number),
      (pos[midIdx * 3 + 2] as number) - (uPos[midIdx * 3 + 2] as number),
    );
    expect(dist).toBeCloseTo(0.12, 4);
    for (let i = 0; i < pos.length / 3; i++) {
      expect(
        Math.hypot(norm[i * 3] as number, norm[i * 3 + 1] as number, norm[i * 3 + 2] as number),
      ).toBeCloseTo(1, 5);
    }
  });

  it('supports top pivot hanging curtains along -Y with +Z front normals, bow, droop, and uv1', () => {
    const straight = createRibbonGeometry({
      length: 2.4,
      width: 0.6,
      uSegments: 2,
      vSegments: 4,
      pivot: 'top',
      writeTipWeightUv1: true,
    }).unwrap();
    const pos = copyMeshAttribute(straight, 'position') as Float32Array;
    const norm = copyMeshAttribute(straight, 'normal') as Float32Array;
    const uv = copyMeshAttribute(straight, 'uv') as Float32Array;
    const uv1 = copyMeshAttribute(straight, 'uv1') as Float32Array;
    const vCount = pos.length / 3;

    // Top row (v = 0) sits at y = 0; bottom tip row (v = 1) hangs down to y = -2.4.
    expect(straight.aabb[0]).toBeCloseTo(-0.3, 5);
    expect(straight.aabb[1]).toBeCloseTo(-2.4, 5);
    expect(straight.aabb[3]).toBeCloseTo(0.3, 5);
    expect(straight.aabb[4]).toBeCloseTo(0, 5);
    expect(pos[1]).toBeCloseTo(0, 5);
    expect(pos[(vCount - 1) * 3 + 1]).toBeCloseTo(-2.4, 5);
    expect(uv[1]).toBeCloseTo(0, 5);
    expect(uv[(vCount - 1) * 2 + 1]).toBeCloseTo(1, 5);
    expect(uv1[1]).toBeCloseTo(0, 5);
    expect(uv1[(vCount - 1) * 2 + 1]).toBeCloseTo(1, 5);

    // Front face points strictly along +Z.
    for (let i = 0; i < vCount; i++) {
      expect(norm[i * 3]).toBeCloseTo(0, 5);
      expect(norm[i * 3 + 1]).toBeCloseTo(0, 5);
      expect(norm[i * 3 + 2]).toBeCloseTo(1, 5);
    }

    // Curved crossed weeping curtain with bow, droop, twist, and width taper stays finite & unit-normal.
    const curtain = createRibbonGeometry({
      length: 3.0,
      width: 0.8,
      widthFn: (t) => 1 - 0.35 * t,
      bow: 0.18,
      droop: 0.4,
      arch: 0.04,
      fold: 0.02,
      twist: 0.3,
      uSegments: 3,
      vSegments: 6,
      crossCount: 2,
      pivot: 'top',
      writeTipWeightUv1: true,
    }).unwrap();
    const cPos = copyMeshAttribute(curtain, 'position') as Float32Array;
    const cNorm = copyMeshAttribute(curtain, 'normal') as Float32Array;
    const cTan = copyMeshAttribute(curtain, 'tangent') as Float32Array;
    expect(curtain.aabb[4]).toBeCloseTo(0, 3);
    expect(curtain.aabb[1]).toBeLessThan(-2.5);
    for (let i = 0; i < cPos.length / 3; i++) {
      const nx = cNorm[i * 3] as number;
      const ny = cNorm[i * 3 + 1] as number;
      const nz = cNorm[i * 3 + 2] as number;
      expect(Math.hypot(nx, ny, nz)).toBeCloseTo(1, 5);
      const tx = cTan[i * 4] as number;
      const ty = cTan[i * 4 + 1] as number;
      const tz = cTan[i * 4 + 2] as number;
      expect(Math.hypot(tx, ty, tz)).toBeCloseTo(1, 5);
      expect(Math.abs(nx * tx + ny * ty + nz * tz)).toBeLessThan(1e-4);
    }
  });
});
