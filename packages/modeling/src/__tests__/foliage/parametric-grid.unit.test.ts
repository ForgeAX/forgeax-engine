import type { MeshAsset } from '@forgeax/engine-types';
import { describe, expect, it } from 'vitest';
import { createParametricGridGeometry } from '../../foliage';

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
