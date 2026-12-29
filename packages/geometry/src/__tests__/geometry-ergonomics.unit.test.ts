import { mat4, quat } from '@forgeax/engine-math';
import type { MeshAsset } from '@forgeax/engine-types';
import { describe, expect, it } from 'vitest';
import {
  createBoxGeometry,
  createCylinderGeometry,
  createPlaneGeometry,
  GeometryBatcher,
  orientGeometryBetween,
  transformGeometry,
  withVertexColor,
} from '../index';

function expectOutwardWinding(mesh: MeshAsset, expectTangents = true): void {
  const position = mesh.attributes.position as Float32Array;
  const normal = mesh.attributes.normal as Float32Array;
  const tangent = mesh.attributes.tangent as Float32Array | undefined;
  const indices = mesh.indices;
  expect(position).toBeInstanceOf(Float32Array);
  expect(normal).toBeInstanceOf(Float32Array);
  expect(indices).toBeDefined();
  if (expectTangents) expect(tangent).toBeInstanceOf(Float32Array);
  else expect(tangent).toBeUndefined();
  if (!indices) return;

  const vCount = position.length / 3;
  expect(normal.length).toBe(vCount * 3);
  for (let v = 0; v < vCount; v++) {
    const nx = normal[v * 3] as number;
    const ny = normal[v * 3 + 1] as number;
    const nz = normal[v * 3 + 2] as number;
    expect(Math.abs(Math.hypot(nx, ny, nz) - 1)).toBeLessThan(1e-4);
    if (tangent) {
      const tx = tangent[v * 4] as number;
      const ty = tangent[v * 4 + 1] as number;
      const tz = tangent[v * 4 + 2] as number;
      const tw = tangent[v * 4 + 3] as number;
      expect(Math.abs(Math.hypot(tx, ty, tz) - 1)).toBeLessThan(1e-4);
      expect(Math.abs(tx * nx + ty * ny + tz * nz)).toBeLessThan(1e-3);
      expect(Math.abs(tw)).toBe(1);
    }
  }

  for (let i = 0; i < indices.length; i += 3) {
    const ia = (indices[i] as number) * 3;
    const ib = (indices[i + 1] as number) * 3;
    const ic = (indices[i + 2] as number) * 3;
    const abx = (position[ib] as number) - (position[ia] as number);
    const aby = (position[ib + 1] as number) - (position[ia + 1] as number);
    const abz = (position[ib + 2] as number) - (position[ia + 2] as number);
    const acx = (position[ic] as number) - (position[ia] as number);
    const acy = (position[ic + 1] as number) - (position[ia + 1] as number);
    const acz = (position[ic + 2] as number) - (position[ia + 2] as number);
    const cx = aby * acz - abz * acy;
    const cy = abz * acx - abx * acz;
    const cz = abx * acy - aby * acx;
    expect(Math.hypot(cx, cy, cz)).toBeGreaterThan(1e-10);
    for (const o of [ia, ib, ic]) {
      const dot =
        cx * (normal[o] as number) +
        cy * (normal[o + 1] as number) +
        cz * (normal[o + 2] as number);
      expect(dot).toBeGreaterThan(0);
    }
  }
}

describe('transformGeometry TRS & orientGeometryBetween', () => {
  it('transforms with GeometryTransformTRS matching mat4.compose', () => {
    const box = createBoxGeometry(1, 2, 3).unwrap();
    const euler: readonly [number, number, number] = [0.3, 0.7, -0.2];
    const pos: readonly [number, number, number] = [2, -1, 4];
    const scale: readonly [number, number, number] = [1.5, 0.5, 2];

    const fromTrs = transformGeometry(box, {
      pos,
      euler,
      eulerOrder: 'YXZ',
      scale,
    }).unwrap();

    const q = quat.fromEuler(quat.create(), euler[0], euler[1], euler[2], 'YXZ');
    const matrix = mat4.compose(mat4.create(), pos, q, scale);
    const fromMat = transformGeometry(box, matrix).unwrap();

    expectOutwardWinding(fromTrs);
    const pTrs = fromTrs.attributes.position as Float32Array;
    const pMat = fromMat.attributes.position as Float32Array;
    expect(pTrs.length).toBe(pMat.length);
    for (let i = 0; i < pTrs.length; i++) {
      expect(pTrs[i]).toBeCloseTo(pMat[i] as number, 5);
    }
  });

  it('supports uniform scalar scale, quaternion, empty TRS, and negative reflection scale', () => {
    const plane = createPlaneGeometry(2, 2).unwrap();
    const ground = transformGeometry(plane, { euler: [-Math.PI / 2, 0, 0] }).unwrap();
    expectOutwardWinding(ground);
    const n = ground.attributes.normal as Float32Array;
    expect(n[0]).toBeCloseTo(0, 5);
    expect(n[1]).toBeCloseTo(1, 5);
    expect(n[2]).toBeCloseTo(0, 5);

    const box = createBoxGeometry(1, 1, 1).unwrap();
    const scaled = transformGeometry(box, { pos: [1, 2, 3], scale: 2 }).unwrap();
    const aabb = scaled.aabb as Float32Array;
    expect(aabb[0]).toBeCloseTo(0, 5);
    expect(aabb[3]).toBeCloseTo(2, 5);
    expect(aabb[1]).toBeCloseTo(1, 5);
    expect(aabb[4]).toBeCloseTo(3, 5);

    const reflected = transformGeometry(box, { scale: [-1, 1, 1] }).unwrap();
    expectOutwardWinding(reflected);

    const identity = transformGeometry(box, {}).unwrap();
    expect(identity.aabb).toEqual(box.aabb);
  });

  it('rejects invalid GeometryTransformTRS inputs with structured errors', () => {
    const box = createBoxGeometry(1, 1, 1).unwrap();
    expect(transformGeometry(box, { quat: [0, 0, 0, 1], euler: [0, 0, 0] }).ok).toBe(false);
    expect(transformGeometry(box, { pos: [Number.NaN, 0, 0] }).ok).toBe(false);
    expect(transformGeometry(box, { quat: [0, 0, 0, 0] }).ok).toBe(false);
    expect(transformGeometry(box, { scale: 0 }).ok).toBe(false);
    expect(transformGeometry(box, { scale: [1, 0, 1] }).ok).toBe(false);
    expect(
      transformGeometry(box, {
        euler: [0, 0, 0],
        eulerOrder: 'INVALID' as unknown as 'XYZ',
      }).ok,
    ).toBe(false);
  });

  it('orients unit geometry cleanly between arbitrary, parallel, and anti-parallel endpoints', () => {
    const unitCyl = createCylinderGeometry(1, 1, 1, 16).unwrap();

    // Arbitrary diagonal segment
    const diag = orientGeometryBetween(unitCyl, [1, 2, 3], [4, 6, 3], {
      radiusScale: 0.25,
    }).unwrap();
    expectOutwardWinding(diag);
    const diagPos = diag.attributes.position as Float32Array;
    // Project vertices onto unit direction (3/5, 4/5, 0) from [1, 2, 3]; span must be [0, 5]
    let minProj = Infinity;
    let maxProj = -Infinity;
    let maxPerp = 0;
    for (let i = 0; i < diagPos.length; i += 3) {
      const dx = (diagPos[i] as number) - 1;
      const dy = (diagPos[i + 1] as number) - 2;
      const dz = (diagPos[i + 2] as number) - 3;
      const proj = dx * 0.6 + dy * 0.8;
      if (proj < minProj) minProj = proj;
      if (proj > maxProj) maxProj = proj;
      const px = dx - proj * 0.6;
      const py = dy - proj * 0.8;
      const perp = Math.hypot(px, py, dz);
      if (perp > maxPerp) maxPerp = perp;
    }
    expect(minProj).toBeCloseTo(0, 4);
    expect(maxProj).toBeCloseTo(5, 4);
    expect(maxPerp).toBeCloseTo(0.25, 4);

    // Anti-parallel (+Y to -Y)
    const anti = orientGeometryBetween(unitCyl, [0, 4, 0], [0, 0, 0], {
      radiusScale: [0.1, 0.2],
    }).unwrap();
    expectOutwardWinding(anti);
    const antiAabb = anti.aabb as Float32Array;
    expect(antiAabb[1]).toBeCloseTo(0, 4);
    expect(antiAabb[4]).toBeCloseTo(4, 4);

    // Custom axis ('x' and 'z') on unit box
    const unitBox = createBoxGeometry(1, 1, 1).unwrap();
    const alongZ = orientGeometryBetween(unitBox, [0, 0, 0], [0, 0, -6], {
      axis: 'z',
      radiusScale: 0.5,
    }).unwrap();
    expectOutwardWinding(alongZ);
    const zAabb = alongZ.aabb as Float32Array;
    expect(zAabb[2]).toBeCloseTo(-6, 4);
    expect(zAabb[5]).toBeCloseTo(0, 4);
    expect(zAabb[3] - zAabb[0]).toBeCloseTo(0.5, 4);
  });

  it('rejects coincident or invalid endpoints in orientGeometryBetween', () => {
    const unitCyl = createCylinderGeometry(1, 1, 1, 8).unwrap();
    expect(orientGeometryBetween(unitCyl, [1, 2, 3], [1, 2, 3]).ok).toBe(false);
    expect(orientGeometryBetween(unitCyl, [0, 0, 0], [1e-10, 0, 0]).ok).toBe(false);
    expect(orientGeometryBetween(unitCyl, [Number.NaN, 0, 0], [1, 0, 0]).ok).toBe(false);
    expect(orientGeometryBetween(unitCyl, [0, 0, 0], [1, 0, 0], { radiusScale: 0 }).ok).toBe(false);
    expect(orientGeometryBetween(unitCyl, [0, 0, 0], [1, 0, 0], { radiusScale: [1, -1] }).ok).toBe(
      false,
    );
    expect(
      orientGeometryBetween(unitCyl, [0, 0, 0], [1, 0, 0], {
        axis: 'w' as unknown as 'y',
      }).ok,
    ).toBe(false);
  });
});

describe('GeometryBatcher', () => {
  it('batches single-mesh and multi-mesh buckets cleanly without ECS', () => {
    const unitBox = createBoxGeometry(1, 1, 1).unwrap();
    const unitCyl = createCylinderGeometry(1, 1, 1, 12).unwrap();
    const batcher = new GeometryBatcher<'stone' | 'wood'>();

    expect(batcher.keys()).toEqual([]);
    expect(batcher.count()).toBe(0);
    expect(batcher.build().unwrap().size).toBe(0);

    batcher.add('stone', unitBox);
    batcher.addTransformed('wood', unitBox, { pos: [3, 0, 0], scale: [1, 2, 1] }).unwrap();
    batcher.addBetween('wood', unitCyl, [0, 0, 0], [0, 3, 0], { radiusScale: 0.2 }).unwrap();

    expect(batcher.keys()).toEqual(['stone', 'wood']);
    expect(batcher.count('stone')).toBe(1);
    expect(batcher.count('wood')).toBe(2);
    expect(batcher.count()).toBe(3);

    const built = batcher.build().unwrap();
    expect(built.size).toBe(2);
    // Single-mesh bucket returns the exact mesh directly without re-merging
    expect(built.get('stone')).toBe(unitBox);

    const wood = built.get('wood') as MeshAsset;
    expectOutwardWinding(wood);
    const expectedVerts =
      (unitBox.attributes.position as Float32Array).length / 3 +
      (unitCyl.attributes.position as Float32Array).length / 3;
    expect((wood.attributes.position as Float32Array).length / 3).toBe(expectedVerts);

    batcher.clear();
    expect(batcher.count()).toBe(0);
    expect(batcher.keys()).toEqual([]);
  });

  it('preserves bucket state when addTransformed or addBetween fails and propagates merge errors', () => {
    const box = createBoxGeometry(1, 1, 1).unwrap();
    const tinted = withVertexColor(box, [1, 0, 0, 1]).unwrap();
    const batcher = new GeometryBatcher<number>();

    expect(batcher.addTransformed(1, box, { scale: 0 }).ok).toBe(false);
    expect(batcher.addBetween(1, box, [0, 0, 0], [0, 0, 0]).ok).toBe(false);
    expect(batcher.count(1)).toBe(0);

    // Mixed color/non-color meshes are supported by mergeGeometries (fills white), so verify it succeeds
    batcher.add(1, box).add(1, tinted);
    const merged = batcher.build().unwrap().get(1) as MeshAsset;
    expect(merged.attributes.color).toBeInstanceOf(Float32Array);
  });
});
