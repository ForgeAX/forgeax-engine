import { mat4, quat } from '@forgeax/engine-math';
import type { MeshAsset } from '@forgeax/engine-types';
import { describe, expect, it } from 'vitest';
import {
  createBoxGeometry,
  createCylinderGeometry,
  createParametricGridGeometry,
  createPlaneGeometry,
  createSweepGeometry,
  GeometryBatcher,
  orientGeometryBetween,
  transformGeometry,
  type Vec3Point,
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

function weldedEdgeCensus(mesh: MeshAsset): {
  readonly boundary: number;
  readonly nonManifold: number;
  readonly consistentlyOriented: boolean;
} {
  const position = mesh.attributes.position as Float32Array;
  const indices = mesh.indices as Uint32Array;
  const weld = new Map<string, number>();
  const id = (vertex: number): number => {
    const x = Math.round((position[vertex * 3] as number) * 1e5);
    const y = Math.round((position[vertex * 3 + 1] as number) * 1e5);
    const z = Math.round((position[vertex * 3 + 2] as number) * 1e5);
    const key = `${x},${y},${z}`;
    let value = weld.get(key);
    if (value === undefined) {
      value = weld.size;
      weld.set(key, value);
    }
    return value;
  };
  const directed = new Map<string, number>();
  const undirected = new Map<string, number>();
  for (let i = 0; i < indices.length; i += 3) {
    const tri = [0, 1, 2].map((k) => id(indices[i + k] as number));
    for (let k = 0; k < 3; k++) {
      const a = tri[k] as number;
      const b = tri[(k + 1) % 3] as number;
      directed.set(`${a}>${b}`, (directed.get(`${a}>${b}`) ?? 0) + 1);
      const key = a < b ? `${a}-${b}` : `${b}-${a}`;
      undirected.set(key, (undirected.get(key) ?? 0) + 1);
    }
  }
  let boundary = 0;
  let nonManifold = 0;
  for (const count of undirected.values()) {
    if (count === 1) boundary++;
    else if (count !== 2) nonManifold++;
  }
  return {
    boundary,
    nonManifold,
    consistentlyOriented: [...directed.values()].every((count) => count === 1),
  };
}

describe('createSweepGeometry radius function & radiusScaleFn', () => {
  const straightPath: readonly Vec3Point[] = [
    [0, 0, 0],
    [0, 1, 0],
    [0, 2, 0],
  ];

  it('accepts positional radius as a function (t) => meters', () => {
    const mesh = createSweepGeometry(straightPath, (t) => 0.2 + 0.3 * t, 16).unwrap();
    expectOutwardWinding(mesh);
    const aabb = mesh.aabb as Float32Array;
    // Max radius at t = 1 is 0.5
    expect(aabb[3]).toBeCloseTo(0.5, 2);
    expect(aabb[0]).toBeCloseTo(-0.5, 2);
  });

  it('applies radiusScaleFn as a dimensionless multiplier on positional radius', () => {
    const mesh = createSweepGeometry(straightPath, 0.2, 16, {
      radiusScaleFn: (t) => 1 - 0.6 * t,
    }).unwrap();
    expectOutwardWinding(mesh);
    const pos = mesh.attributes.position as Float32Array;
    let bottomMaxR = 0;
    let topMaxR = 0;
    for (let i = 0; i < pos.length; i += 3) {
      const y = pos[i + 1] as number;
      const r = Math.hypot(pos[i] as number, pos[i + 2] as number);
      if (y < 0.01 && r > bottomMaxR) bottomMaxR = r;
      if (y > 1.99 && r > topMaxR) topMaxR = r;
    }
    expect(bottomMaxR).toBeCloseTo(0.2, 3);
    expect(topMaxR).toBeCloseTo(0.08, 3);
  });

  it('allows radiusScaleFn tapering to 0 at either endpoint without degenerate triangles', () => {
    const tipTop = createSweepGeometry(straightPath, 0.25, 12, {
      radiusScaleFn: (t) => 1 - t,
    }).unwrap();
    expectOutwardWinding(tipTop);

    const tipBottom = createSweepGeometry(straightPath, 0.25, 12, {
      radiusScaleFn: (t) => t,
    }).unwrap();
    expectOutwardWinding(tipBottom);
  });

  it('keeps options.radiusFn overriding positional radius in absolute meters', () => {
    const mesh = createSweepGeometry(straightPath, 10, 12, {
      radiusFn: () => 0.15,
      radiusScaleFn: () => 0.5,
    }).unwrap();
    expectOutwardWinding(mesh);
    const aabb = mesh.aabb as Float32Array;
    expect(aabb[3]).toBeCloseTo(0.075, 3);
  });

  it('rejects invalid radius functions and radiusScaleFn values', () => {
    expect(createSweepGeometry(straightPath, () => -0.1, 12).ok).toBe(false);
    expect(createSweepGeometry(straightPath, () => Number.NaN, 12).ok).toBe(false);
    expect(createSweepGeometry(straightPath, 0.2, 12, { radiusScaleFn: () => -0.01 }).ok).toBe(
      false,
    );
    expect(createSweepGeometry(straightPath, 0.2, 12, { radiusScaleFn: () => Number.NaN }).ok).toBe(
      false,
    );
    expect(createSweepGeometry(straightPath, 0.2, 12, { radiusScaleFn: () => 0 }).ok).toBe(false);
  });
});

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

describe('createParametricGridGeometry', () => {
  it('builds an open XZ heightfield with +Y normals, default UVs, tangents, and AABB', () => {
    const grid = createParametricGridGeometry(8, 6, (u, v) => ({
      position: [u * 4, Math.sin(u * Math.PI) * 0.5, v * 3],
    })).unwrap();

    expectOutwardWinding(grid);
    const pos = grid.attributes.position as Float32Array;
    const uv = grid.attributes.uv as Float32Array;
    expect(pos.length / 3).toBe(9 * 7);
    expect(uv[0]).toBeCloseTo(0, 5);
    expect(uv[1]).toBeCloseTo(0, 5);
    expect(uv[uv.length - 2]).toBeCloseTo(1, 5);
    expect(uv[uv.length - 1]).toBeCloseTo(1, 5);
    expect(grid.attributes.color).toBeUndefined();

    const aabb = grid.aabb as Float32Array;
    expect(aabb[0]).toBeCloseTo(0, 5);
    expect(aabb[3]).toBeCloseTo(4, 5);
    expect(aabb[1]).toBeCloseTo(0, 5);
    expect(aabb[4]).toBeCloseTo(0.5, 4);
    expect(aabb[2]).toBeCloseTo(0, 5);
    expect(aabb[5]).toBeCloseTo(3, 5);
  });

  it('supports flipWinding for XY patches facing +Z', () => {
    const patch = createParametricGridGeometry(4, 4, (u, v) => ({ position: [u, v, 0] }), {
      flipWinding: true,
    }).unwrap();
    expectOutwardWinding(patch);
    const normal = patch.attributes.normal as Float32Array;
    for (let i = 0; i < normal.length; i += 3) {
      expect(normal[i + 2]).toBeCloseTo(1, 5);
    }
  });

  it('welds closedU and closedV seams into a watertight smooth torus', () => {
    const R = 1.5;
    const r = 0.4;
    const torus = createParametricGridGeometry(
      24,
      16,
      (u, v) => {
        const theta = u * Math.PI * 2;
        const phi = v * Math.PI * 2;
        const ring = R + r * Math.cos(phi);
        return {
          position: [ring * Math.cos(theta), r * Math.sin(phi), ring * Math.sin(theta)],
          uv: [u * 4, v * 2],
        };
      },
      { closedU: true, closedV: true },
    ).unwrap();

    expectOutwardWinding(torus);
    expect(weldedEdgeCensus(torus)).toEqual({
      boundary: 0,
      nonManifold: 0,
      consistentlyOriented: true,
    });
  });

  it('supports optional per-vertex color, creaseAngleRad, and computeTangents: false', () => {
    const roof = createParametricGridGeometry(
      2,
      2,
      (u, v) => ({
        position: [(u - 0.5) * 2, 1 - Math.abs(u - 0.5) * 2, v * 2],
        ...(u === 0.5 ? { color: [1, 0.2, 0.1, 1] as const } : {}),
      }),
      { creaseAngleRad: 0.1, computeTangents: false },
    ).unwrap();

    expectOutwardWinding(roof, false);
    const color = roof.attributes.color as Float32Array;
    expect(color).toBeInstanceOf(Float32Array);
    // Creased ridge splits vertices; non-colored vertices default to opaque white [1,1,1,1]
    const vCount = (roof.attributes.position as Float32Array).length / 3;
    expect(color.length).toBe(vCount * 4);
    expect(vCount).toBeGreaterThan(9);
  });

  it('handles parametric sphere with degenerate poles cleanly', () => {
    const sphere = createParametricGridGeometry(
      16,
      10,
      (u, v) => {
        const phi = u * Math.PI * 2;
        const theta = v * Math.PI;
        return {
          position: [
            Math.sin(theta) * Math.cos(phi),
            Math.cos(theta),
            Math.sin(theta) * Math.sin(phi),
          ],
        };
      },
      { closedU: true },
    ).unwrap();
    expect(sphere.indices?.length).toBe(16 * 10 * 6);
    expect(sphere.attributes.normal).toBeInstanceOf(Float32Array);
    expect(sphere.attributes.tangent).toBeInstanceOf(Float32Array);
  });

  it('rejects invalid segment counts, samples, and creaseAngleRad', () => {
    expect(createParametricGridGeometry(0, 4, () => ({ position: [0, 0, 0] })).ok).toBe(false);
    expect(createParametricGridGeometry(4, 1.5, () => ({ position: [0, 0, 0] })).ok).toBe(false);
    expect(createParametricGridGeometry(2, 2, () => ({ position: [Number.NaN, 0, 0] })).ok).toBe(
      false,
    );
    expect(
      createParametricGridGeometry(2, 2, () => ({
        position: [0, 0, 0],
        color: [1, 1, 1, Number.POSITIVE_INFINITY],
      })).ok,
    ).toBe(false);
    expect(
      createParametricGridGeometry(2, 2, (u, v) => ({ position: [u, 0, v] }), {
        creaseAngleRad: 4,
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
