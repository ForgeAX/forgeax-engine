import { copyMeshAttribute } from '@forgeax/engine-geometry';
import { describe, expect, it } from 'vitest';
import { createGrassTuftGeometry } from '../index';

describe('createGrassTuftGeometry', () => {
  it('builds a dense deterministic domed 20-blade tussock by default', () => {
    const a = createGrassTuftGeometry().unwrap();
    const b = createGrassTuftGeometry().unwrap();
    const c = createGrassTuftGeometry({ seed: 99 }).unwrap();

    const posA = copyMeshAttribute(a, 'position');
    const posB = copyMeshAttribute(b, 'position');
    const posC = copyMeshAttribute(c, 'position');
    const nrmA = copyMeshAttribute(a, 'normal');
    const uvA = copyMeshAttribute(a, 'uv');
    const tanA = copyMeshAttribute(a, 'tangent');

    expect(posA?.length).toBe(20 * 4 * 2 * 3);
    expect(a.indices?.length).toBe(20 * 3 * 6);
    expect(posA).toEqual(posB);
    expect(posA).not.toEqual(posC);
    expect(nrmA?.length).toBe(20 * 4 * 2 * 3);
    expect(uvA?.length).toBe(20 * 4 * 2 * 2);
    expect(tanA?.length).toBe(20 * 4 * 2 * 4);
    expect(copyMeshAttribute(a, 'color')).toBeUndefined();
    expect(copyMeshAttribute(a, 'uv1')).toBeUndefined();

    // Footprint wide and tall enough to read at mid/far camera distances.
    const widthX = (a.aabb[3] as number) - (a.aabb[0] as number);
    const widthZ = (a.aabb[5] as number) - (a.aabb[2] as number);
    const heightY = (a.aabb[4] as number) - (a.aabb[1] as number);
    expect(widthX).toBeGreaterThan(1.0);
    expect(widthZ).toBeGreaterThan(1.0);
    expect(heightY).toBeGreaterThan(0.28);

    // Default hemispherical normals stay upward-facing and finite.
    for (let i = 0; i < (nrmA?.length ?? 0); i += 3) {
      expect(Number.isFinite(nrmA?.[i])).toBe(true);
      expect(Number.isFinite(nrmA?.[i + 1])).toBe(true);
      expect(Number.isFinite(nrmA?.[i + 2])).toBe(true);
      expect(nrmA?.[i + 1]).toBeGreaterThan(0);
    }
  });

  it('supports blade normals, vertex color ramp, and uv1 tip weights', () => {
    const mesh = createGrassTuftGeometry({
      bladeCount: 12,
      segments: 4,
      normalMode: 'blade',
      baseColor: [0.1, 0.2, 0.05],
      tipColor: [0.7, 0.55, 0.12, 1],
      writeTipWeightUv1: true,
    }).unwrap();

    const color = copyMeshAttribute(mesh, 'color');
    const uv1 = copyMeshAttribute(mesh, 'uv1');
    expect(color?.length).toBe(12 * 5 * 2 * 4);
    expect(uv1?.length).toBe(12 * 5 * 2 * 2);
    // First blade base vertex color matches baseColor, tip matches tipColor.
    expect(color?.[0]).toBeCloseTo(0.1, 5);
    expect(color?.[1]).toBeCloseTo(0.2, 5);
    expect(color?.[4 * 2 * 4]).toBeCloseTo(0.7, 5);
    expect(color?.[4 * 2 * 4 + 1]).toBeCloseTo(0.55, 5);
    // Root-to-tip weight in uv1.y runs from 0 to 1.
    expect(uv1?.[1]).toBeCloseTo(0, 5);
    expect(uv1?.[4 * 2 * 2 + 1]).toBeCloseTo(1, 5);
  });

  it('rejects invalid options with structured AssetError', () => {
    expect(createGrassTuftGeometry({ bladeCount: 2 }).ok).toBe(false);
    expect(createGrassTuftGeometry({ segments: 0 }).ok).toBe(false);
    expect(createGrassTuftGeometry({ heightRange: [0.5, 0.2] }).ok).toBe(false);
    expect(createGrassTuftGeometry({ leanRange: [-0.1, 0.5] }).ok).toBe(false);
    expect(createGrassTuftGeometry({ tipTaper: 1.5 }).ok).toBe(false);
    expect(createGrassTuftGeometry({ innerRadius: Number.NaN }).ok).toBe(false);
    expect(createGrassTuftGeometry({ seed: Number.POSITIVE_INFINITY }).ok).toBe(false);
  });
});
