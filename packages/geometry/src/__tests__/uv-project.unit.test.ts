import { mat4 } from '@forgeax/engine-math';
import type { MeshAsset } from '@forgeax/engine-types';
import { describe, expect, it } from 'vitest';
import {
  copyMeshAttribute,
  createBoxGeometry,
  createMeshBuilder,
  createRoundedBoxGeometry,
  mergeGeometries,
  projectBoxUvs,
  transformGeometry,
} from '../index';

function at(arr: ArrayLike<number>, index: number): number {
  const v = arr[index];
  if (v === undefined) throw new Error(`index ${index} out of bounds`);
  return v;
}

function requireAttr(
  mesh: MeshAsset,
  name: 'position' | 'normal' | 'uv' | 'tangent',
): Float32Array {
  const attr = copyMeshAttribute(mesh, name);
  if (attr === undefined) throw new Error(`missing attribute ${name}`);
  return attr;
}

function measureTriangleUvDensity(mesh: MeshAsset): number[] {
  const pos = requireAttr(mesh, 'position');
  const uv = requireAttr(mesh, 'uv');
  const indices = mesh.indices;
  if (indices === undefined) throw new Error('expected indexed mesh');
  const ratios: number[] = [];

  for (let t = 0; t + 2 < indices.length; t += 3) {
    const i0 = at(indices, t);
    const i1 = at(indices, t + 1);
    const i2 = at(indices, t + 2);

    const p0x = at(pos, i0 * 3);
    const p0y = at(pos, i0 * 3 + 1);
    const p0z = at(pos, i0 * 3 + 2);
    const e1x = at(pos, i1 * 3) - p0x;
    const e1y = at(pos, i1 * 3 + 1) - p0y;
    const e1z = at(pos, i1 * 3 + 2) - p0z;
    const e2x = at(pos, i2 * 3) - p0x;
    const e2y = at(pos, i2 * 3 + 1) - p0y;
    const e2z = at(pos, i2 * 3 + 2) - p0z;

    const area3d =
      0.5 * Math.hypot(e1y * e2z - e1z * e2y, e1z * e2x - e1x * e2z, e1x * e2y - e1y * e2x);
    if (area3d < 1e-8) continue;

    const du1 = at(uv, i1 * 2) - at(uv, i0 * 2);
    const dv1 = at(uv, i1 * 2 + 1) - at(uv, i0 * 2 + 1);
    const du2 = at(uv, i2 * 2) - at(uv, i0 * 2);
    const dv2 = at(uv, i2 * 2 + 1) - at(uv, i0 * 2 + 1);
    const areaUv = 0.5 * Math.abs(du1 * dv2 - dv1 * du2);

    ratios.push(areaUv / area3d);
  }
  return ratios;
}

describe('projectBoxUvs', () => {
  it('projects uniform physical-meter UV density on elongated boxes without splitting flat faces', () => {
    const beam = createBoxGeometry(0.22, 7.5, 0.22).unwrap();
    const projected = projectBoxUvs(beam, { scale: 0.5 }).unwrap();

    // Flat box faces already have unshared vertices across faces -> zero extra vertices.
    expect(requireAttr(projected, 'position').length).toBe(requireAttr(beam, 'position').length);

    const ratios = measureTriangleUvDensity(projected);
    expect(ratios.length).toBe(12);
    for (const r of ratios) {
      // UV area / 3D area should equal scale^2 = 0.25 on every face regardless of aspect ratio.
      expect(r).toBeCloseTo(0.25, 5);
    }

    // Tangents must be finite unit vectors orthogonal to normals.
    const tangent = requireAttr(projected, 'tangent');
    const normal = requireAttr(projected, 'normal');
    const vCount = normal.length / 3;
    for (let i = 0; i < vCount; i++) {
      const tx = at(tangent, i * 4);
      const ty = at(tangent, i * 4 + 1);
      const tz = at(tangent, i * 4 + 2);
      const tw = at(tangent, i * 4 + 3);
      expect(Math.hypot(tx, ty, tz)).toBeCloseTo(1, 4);
      expect(Math.abs(tw)).toBe(1);
      const dot = tx * at(normal, i * 3) + ty * at(normal, i * 3 + 1) + tz * at(normal, i * 3 + 2);
      expect(Math.abs(dot)).toBeLessThan(1e-4);
    }
  });

  it('aligns V along the longest local axis for horizontal X and Z beams', () => {
    // Horizontal beam along X (4.0m long, 0.2m cross section).
    const beamX = createBoxGeometry(4.0, 0.2, 0.2).unwrap();
    const projX = projectBoxUvs(beamX, { scale: [2.0, 0.5], alignAxis: 'longest' }).unwrap();
    const normX = requireAttr(projX, 'normal');
    const uvX = requireAttr(projX, 'uv');
    const countX = normX.length / 3;

    let minV = Number.POSITIVE_INFINITY;
    let maxV = Number.NEGATIVE_INFINITY;
    let minU = Number.POSITIVE_INFINITY;
    let maxU = Number.NEGATIVE_INFINITY;
    for (let i = 0; i < countX; i++) {
      // Inspect +Z side face (parallel to X beam axis).
      if (at(normX, i * 3 + 2) > 0.9) {
        minU = Math.min(minU, at(uvX, i * 2));
        maxU = Math.max(maxU, at(uvX, i * 2));
        minV = Math.min(minV, at(uvX, i * 2 + 1));
        maxV = Math.max(maxV, at(uvX, i * 2 + 1));
      }
    }
    // V spans 4.0m * 0.5 = 2.0 along beam length; U spans 0.2m * 2.0 = 0.4 across beam thickness.
    expect(maxV - minV).toBeCloseTo(2.0, 5);
    expect(maxU - minU).toBeCloseTo(0.4, 5);

    // Horizontal beam along Z (6.0m long, 0.3m cross section).
    const beamZ = createBoxGeometry(0.3, 0.3, 6.0).unwrap();
    const projZ = projectBoxUvs(beamZ, { scale: 1.0, alignAxis: 'longest' }).unwrap();
    const normZ = requireAttr(projZ, 'normal');
    const uvZ = requireAttr(projZ, 'uv');
    const countZ = normZ.length / 3;
    let minVz = Number.POSITIVE_INFINITY;
    let maxVz = Number.NEGATIVE_INFINITY;
    for (let i = 0; i < countZ; i++) {
      if (at(normZ, i * 3 + 1) > 0.9) {
        minVz = Math.min(minVz, at(uvZ, i * 2 + 1));
        maxVz = Math.max(maxVz, at(uvZ, i * 2 + 1));
      }
    }
    expect(maxVz - minVz).toBeCloseTo(6.0, 5);
  });

  it('prevents bevel seam smearing on non-uniformly scaled rounded boxes', () => {
    const unit = createRoundedBoxGeometry(1, 1, 1, 0.08, 2).unwrap();
    const scaled = transformGeometry(
      unit,
      mat4.fromScaling(mat4.create(), [0.22, 6.0, 0.22]),
    ).unwrap();
    const projected = projectBoxUvs(scaled, { scale: 1.0, alignAxis: 'longest' }).unwrap();

    const ratios = measureTriangleUvDensity(projected);
    expect(ratios.length).toBeGreaterThan(100);
    // Every projected triangle lies in a single cube-face projection plane, so
    // area_uv / area_3d = cos(theta_to_axis) in [1/sqrt(3), 1.0] (never > 1.0 or smeared!).
    for (const r of ratios) {
      expect(r).toBeGreaterThan(0.5);
      expect(r).toBeLessThanOrEqual(1.0001);
    }
  });

  it('supports origin aabb-min, offset, non-indexed meshes, and multi-submesh merges', () => {
    const a = transformGeometry(
      createBoxGeometry(1, 2, 1).unwrap(),
      mat4.fromTranslation(mat4.create(), [3, 4, 5]),
    ).unwrap();
    const b = transformGeometry(
      createBoxGeometry(2, 1, 1).unwrap(),
      mat4.fromTranslation(mat4.create(), [6, 4, 5]),
    ).unwrap();
    const merged = mergeGeometries([a, b]).unwrap();
    const proj = projectBoxUvs(merged, {
      scale: 0.5,
      offset: [0.25, -0.5],
      origin: 'aabb-min',
    }).unwrap();
    expect(proj.submeshes.length).toBe(merged.submeshes.length);
    expect(requireAttr(proj, 'uv').length).toBeGreaterThan(0);

    // Non-indexed mesh (no indices array, no normals) should also succeed.
    const builder = createMeshBuilder();
    builder
      .appendVertices({
        position: new Float32Array([0, 0, 0, 2, 0, 0, 2, 3, 0]),
      })
      .unwrap();
    builder.appendIndices([0, 1, 2]).unwrap();
    const tri = builder.build().unwrap();
    const nonIndexed: MeshAsset = { ...tri, indices: undefined };
    const projTri = projectBoxUvs(nonIndexed, { scale: 1, origin: 'aabb-min' }).unwrap();
    const triUv = requireAttr(projTri, 'uv');
    expect(at(triUv, 0)).toBeCloseTo(0, 5);
    expect(at(triUv, 1)).toBeCloseTo(0, 5);
    expect(at(triUv, 2)).toBeCloseTo(2, 5);
    expect(at(triUv, 5)).toBeCloseTo(3, 5);
  });

  it('rejects invalid scale, offset, alignAxis, or origin with structured AssetError', () => {
    const box = createBoxGeometry(1, 1, 1).unwrap();
    expect(projectBoxUvs(box, { scale: 0 }).ok).toBe(false);
    expect(projectBoxUvs(box, { scale: -1 }).ok).toBe(false);
    expect(projectBoxUvs(box, { scale: [1, Number.NaN] }).ok).toBe(false);
    expect(projectBoxUvs(box, { offset: [Number.POSITIVE_INFINITY, 0] }).ok).toBe(false);
    expect(projectBoxUvs(box, { alignAxis: 'diagonal' as 'none' }).ok).toBe(false);
    expect(projectBoxUvs(box, { origin: 'center' as 'origin' }).ok).toBe(false);
  });
});
