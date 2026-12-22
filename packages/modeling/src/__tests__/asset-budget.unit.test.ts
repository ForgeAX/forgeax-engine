import type { MeshAsset } from '@forgeax/engine-types';
import { describe, expect, it } from 'vitest';
import { type AssetPart, type AssetStatsOptions, assetStats } from '../asset-budget';
import { model } from '../model';

type Tri = readonly [readonly [number, number, number][], readonly [number, number][]];

/** Non-indexed mesh of whole triangles: positions per corner, uv0 per corner. */
function meshOf(tris: readonly Tri[]): MeshAsset {
  const corners = tris.length * 3;
  const position = new Float32Array(corners * 3);
  const uv = new Float32Array(corners * 2);
  tris.forEach(([ps, us], t) => {
    ps.forEach((p, c) => {
      position.set(p, (t * 3 + c) * 3);
    });
    us.forEach((q, c) => {
      uv.set(q, (t * 3 + c) * 2);
    });
  });
  return {
    kind: 'mesh',
    vertices: new Float32Array(corners * 8),
    attributes: { position, uv },
    submeshes: [
      {
        indexOffset: 0,
        indexCount: 0,
        vertexCount: corners,
        topology: 'triangle-list',
        materialSlot: 0,
      },
    ],
    materialSlots: [{ slotName: 'surface' }],
  };
}

/** The whole unit square, lower-left half: x + y < 1 (texel centres on the diagonal belong to the other half). */
const UNIT_TRI: Tri = [
  [
    [0, 0, 0],
    [1, 0, 0],
    [0, 1, 0],
  ],
  [
    [0, 0],
    [1, 0],
    [0, 1],
  ],
];
/** Upper-right half of the unit square, sharing UNIT_TRI's diagonal. UV area 0.25 vs world area 0.5. */
const HALF_UV_TRI: Tri = [
  [
    [2, 0, 0],
    [3, 0, 0],
    [2, 1, 0],
  ],
  [
    [0.5, 0.5],
    [1, 0.5],
    [0.5, 1],
  ],
];
/** Same UV footprint as the upper-right half but a 100x smaller world triangle: density ratio 10. */
const DENSE_TRI: Tri = [
  [
    [0, 0, 0],
    [0.05, 0, 0],
    [0, 0.05, 0],
  ],
  [
    [0.5, 0.5],
    [1, 0.5],
    [0.5, 1],
  ],
];

/**
 * Texel-centre counts of a 512 x 512 grid (exact rational reference):
 * UNIT_TRI 131328 texels, HALF_UV_TRI 32896, overlap 0, both together 164224 (coverage 0.62646484375).
 */
const TEXEL_UNION_512 = 164224;

function part(id: string, tris: readonly Tri[]): AssetPart {
  return { id, mesh: meshOf(tris) };
}

function statsOf(parts: AssetPart[], options?: AssetStatsOptions) {
  const r = assetStats(parts, options);
  if (!r.ok) throw new Error(`assetStats failed: ${r.error.message}`);
  return r.value;
}

describe('assetStats', () => {
  it('returns lightweight exact mesh facts by default without UV rasterization or triangle scan', () => {
    const stats = statsOf([part('tiny', [UNIT_TRI, HALF_UV_TRI])]);
    expect(stats).toEqual({
      parts: 1,
      triangles: 2,
      vertices: 6,
      materials: 1,
      perMaterial: [{ material: 'tiny/surface', triangles: 2 }],
      rawBytes: 192,
    });
    expect(stats.degenerateTriangles).toBeUndefined();
    expect(stats.uvDegenerateTriangles).toBeUndefined();
    expect(stats.uvCoverage).toBeUndefined();
    expect(stats.uvOverlap).toBeUndefined();
    expect(stats.uvOutOfRange).toBeUndefined();
    expect(stats.texelSpread).toBeUndefined();
    expect('quantizedBytes' in stats).toBe(false);
  });

  it('measures meshes without a uv0 stream in lightweight default mode, and requires uv0 when uvGridSize is requested', () => {
    const mesh = meshOf([UNIT_TRI]);
    const position = mesh.attributes.position as Float32Array;
    const noUv: MeshAsset = { ...mesh, attributes: { position } };
    const light = assetStats([{ id: 'nouv', mesh: noUv }]);
    expect(light.ok).toBe(true);
    if (light.ok) {
      expect(light.value.triangles).toBe(1);
      expect(light.value.vertices).toBe(3);
      expect(light.value.materials).toBe(1);
    }
    const withUv = assetStats([{ id: 'nouv', mesh: noUv }], { uvGridSize: 64 });
    expect(withUv.ok).toBe(false);
    if (!withUv.ok) {
      expect(withUv.error.code).toBe('model-invalid-argument');
      expect(withUv.error.detail?.reason).toBe('uv0-stream');
    }
  });

  it('computes exact UV raster metrics on demand when uvGridSize is passed', () => {
    const stats = statsOf([part('tiny', [UNIT_TRI, HALF_UV_TRI])], { uvGridSize: 512 });
    expect(stats).toEqual({
      parts: 1,
      triangles: 2,
      vertices: 6,
      materials: 1,
      uvCoverage: TEXEL_UNION_512 / (512 * 512),
      uvOverlap: 0,
      uvOutOfRange: 0,
      perMaterial: [
        {
          material: 'tiny/surface',
          triangles: 2,
          uvCoverage: TEXEL_UNION_512 / (512 * 512),
          uvOverlap: 0,
        },
      ],
      texelSpread: 2,
      degenerateTriangles: 0,
      uvDegenerateTriangles: 0,
      rawBytes: 192,
    });
  });

  it('covers the full square with a quad split along its diagonal and no overlap', () => {
    const quadA: Tri = UNIT_TRI;
    const quadB: Tri = [
      [
        [1, 1, 0],
        [0, 1, 0],
        [1, 0, 0],
      ],
      [
        [1, 1],
        [0, 1],
        [1, 0],
      ],
    ];
    const stats = statsOf([part('quad', [quadA, quadB])], { uvGridSize: 512 });
    expect(stats.uvCoverage).toBe(1);
    expect(stats.uvOverlap).toBe(0);
    expect(stats.uvOutOfRange).toBe(0);
  });

  it('reports overlap 1 when the same quad is stacked twice', () => {
    const quadB: Tri = [
      [
        [1, 1, 0],
        [0, 1, 0],
        [1, 0, 0],
      ],
      [
        [1, 1],
        [0, 1],
        [1, 0],
      ],
    ];
    const stats = statsOf([part('stack', [UNIT_TRI, quadB, UNIT_TRI, quadB])], { uvGridSize: 512 });
    expect(stats.uvCoverage).toBe(1);
    expect(stats.uvOverlap).toBe(1);
  });

  it('counts a triple-stacked triangle as full overlap over its own texels', () => {
    const stats = statsOf([part('stack3', [UNIT_TRI, UNIT_TRI, UNIT_TRI])], { uvGridSize: 512 });
    expect(stats.uvCoverage).toBeCloseTo(131328 / (512 * 512), 12);
    expect(stats.uvOverlap).toBe(1);
  });

  it('does not count a shared diagonal edge as overlap', () => {
    const stats = statsOf([part('shared', [UNIT_TRI, HALF_UV_TRI])], { uvGridSize: 512 });
    expect(stats.uvOverlap).toBe(0);
  });

  it('reports a UV triangle outside the unit square as zero coverage and full out-of-range', () => {
    const offsetUv: Tri = [
      UNIT_TRI[0],
      [
        [5, 5],
        [6, 5],
        [5, 6],
      ],
    ];
    const stats = statsOf([part('off', [offsetUv])], { uvGridSize: 64 });
    expect(stats.uvCoverage).toBe(0);
    expect(stats.uvOutOfRange).toBe(1);
  });

  it('measures the outside fraction of a triangle that straddles the unit square', () => {
    const straddle: Tri = [
      UNIT_TRI[0],
      [
        [0, 0],
        [2, 0],
        [0, 2],
      ],
    ];
    const stats = statsOf([part('straddle', [straddle])], { uvGridSize: 64 });
    expect(stats.uvOutOfRange).toBeCloseTo(0.5, 12);
    expect(stats.uvCoverage).toBe(1);
  });

  it('honours a custom uvGridSize', () => {
    const stats = statsOf([part('coarse', [UNIT_TRI])], { uvGridSize: 8 });
    // Texel centres with x + y < 1 on an 8 x 8 grid: 36 of 64.
    expect(stats.uvCoverage).toBe(36 / 64);
  });

  it('reports per-material numbers, namespaced by part, and keeps whole-asset overlap across parts', () => {
    const stats = statsOf([part('a', [UNIT_TRI]), part('b', [UNIT_TRI])], { uvGridSize: 64 });
    expect(stats.perMaterial.map((m) => m.material)).toEqual(['a/surface', 'b/surface']);
    expect(stats.perMaterial.every((m) => m.uvOverlap === 0)).toBe(true);
    expect(stats.uvOverlap).toBe(1);
  });

  it('reports per-material overlap for a slot that overlaps itself', () => {
    const stats = statsOf([part('stack', [UNIT_TRI, UNIT_TRI]), part('clean', [HALF_UV_TRI])], {
      uvGridSize: 64,
    });
    const byMaterial = Object.fromEntries(stats.perMaterial.map((m) => [m.material, m]));
    expect(byMaterial['stack/surface']?.uvOverlap).toBe(1);
    expect(byMaterial['clean/surface']?.uvOverlap).toBe(0);
    expect(byMaterial['clean/surface']?.triangles).toBe(1);
  });

  it('measures texel spread accurately on demand', () => {
    const stats = statsOf([part('spread', [UNIT_TRI, DENSE_TRI])], { uvGridSize: 64 });
    expect(stats.texelSpread).toBeCloseTo(10, 3);
  });

  it('rejects an invalid uvGridSize', () => {
    const r = assetStats([part('x', [UNIT_TRI])], { uvGridSize: 3 });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.detail?.reason).toBe('uv-grid-size');
  });

  it('keeps world degeneracy separate from UV degeneracy and respects running vertex offsets across non-indexed submeshes (R3-04)', () => {
    const collinear: Tri = [
      [
        [0, 0, 0],
        [1, 0, 0],
        [2, 0, 0],
      ],
      [
        [0, 0],
        [1, 0],
        [2, 0],
      ],
    ];
    const collapsedUv: Tri = [
      [
        [0, 0, 0],
        [1, 0, 0],
        [0, 1, 0],
      ],
      [
        [0.5, 0.5],
        [0.5, 0.5],
        [0.5, 0.5],
      ],
    ];
    const degCheck = statsOf([part('line', [UNIT_TRI, collinear])], { checkDegenerate: true });
    expect(degCheck.degenerateTriangles).toBe(1);
    const uvCheck = statsOf([part('line', [UNIT_TRI, collinear])], { uvGridSize: 64 });
    expect(uvCheck.degenerateTriangles).toBe(1);
    expect(uvCheck.uvDegenerateTriangles).toBe(1);
    expect(uvCheck.texelSpread).toBe(1);

    // Valid world triangle with collapsed UV: world degenerateTriangles stays 0, uvDegenerateTriangles is 1.
    const uvOnlyCheck = statsOf([part('uvcol', [collapsedUv])], { uvGridSize: 64 });
    expect(uvOnlyCheck.degenerateTriangles).toBe(0);
    expect(uvOnlyCheck.uvDegenerateTriangles).toBe(1);

    // Two non-indexed submeshes: second submesh starts at vertex 3, not vertex 0.
    const twoSub = meshOf([UNIT_TRI, collinear]);
    const splitMesh: MeshAsset = {
      ...twoSub,
      submeshes: [
        {
          indexOffset: 0,
          indexCount: 0,
          vertexCount: 3,
          topology: 'triangle-list',
          materialSlot: 0,
        },
        {
          indexOffset: 0,
          indexCount: 0,
          vertexCount: 3,
          topology: 'triangle-list',
          materialSlot: 0,
        },
      ],
    };
    const splitStats = statsOf([{ id: 'split', mesh: splitMesh }], { checkDegenerate: true });
    expect(splitStats.degenerateTriangles).toBe(1);
    const splitUv = statsOf([{ id: 'split', mesh: splitMesh }], { uvGridSize: 64 });
    expect(splitUv.degenerateTriangles).toBe(1);
    expect(splitUv.uvOverlap).toBe(0);
  });

  it('fails closed on a non-finite uv0 value when UV analysis is requested', () => {
    const mesh = meshOf([UNIT_TRI]);
    const uv = mesh.attributes.uv as Float32Array;
    uv[0] = Number.NaN;
    const r = assetStats([{ id: 'nan', mesh }], { uvGridSize: 64 });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.detail?.reason).toBe('uv0-stream');
  });

  it('fails closed on an empty part list', () => {
    const r = assetStats([]);
    expect(r.ok).toBe(false);
  });

  it('measures a real kernel box in lightweight and UV modes', () => {
    const m = model();
    m.box({ size: [1, 1, 1] });
    m.uv.auto({ resolution: 64, padding: 2 });
    const built = m.toMesh({ normals: { mode: 'smooth' } });
    if (!built.ok) throw new Error(built.error.message);
    const light = statsOf([{ id: 'box', mesh: built.value.mesh }]);
    expect(light.triangles).toBe(12);
    expect(light.vertices).toBe(24);
    expect(light.degenerateTriangles).toBeUndefined();
    expect(light.uvOutOfRange).toBeUndefined();

    const withDeg = statsOf([{ id: 'box', mesh: built.value.mesh }], { checkDegenerate: true });
    expect(withDeg.degenerateTriangles).toBe(0);

    const withUv = statsOf([{ id: 'box', mesh: built.value.mesh }], { uvGridSize: 64 });
    expect(withUv.uvOutOfRange).toBeLessThanOrEqual(0.01);
    expect(withUv.degenerateTriangles).toBe(0);
    expect(withUv.uvDegenerateTriangles).toBe(0);
  });
});
