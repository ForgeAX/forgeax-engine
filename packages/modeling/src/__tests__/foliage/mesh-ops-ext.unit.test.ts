import {
  createBoxGeometry,
  createCylinderGeometry,
  createSphereGeometry,
  createTorusGeometry,
} from '@forgeax/engine-geometry';
import type { MeshAsset } from '@forgeax/engine-types';
import { describe, expect, it } from 'vitest';
import { displaceGeometry, recomputeNormals, remapBoxFaceUvs } from '../../foliage';

function expectOutwardWinding(mesh: MeshAsset): void {
  const position = mesh.attributes.position as Float32Array;
  const normal = mesh.attributes.normal as Float32Array;
  const tangent = mesh.attributes.tangent as Float32Array | undefined;
  const indices = mesh.indices;
  expect(position).toBeInstanceOf(Float32Array);
  expect(normal).toBeInstanceOf(Float32Array);
  expect(indices).toBeDefined();
  if (!indices) return;
  for (let v = 0; v < position.length / 3; v++) {
    const nx = normal[v * 3] as number;
    const ny = normal[v * 3 + 1] as number;
    const nz = normal[v * 3 + 2] as number;
    expect(Math.abs(Math.hypot(nx, ny, nz) - 1)).toBeLessThan(1e-4);
    if (tangent) {
      const tx = tangent[v * 4] as number;
      const ty = tangent[v * 4 + 1] as number;
      const tz = tangent[v * 4 + 2] as number;
      expect(Math.abs(Math.hypot(tx, ty, tz) - 1)).toBeLessThan(1e-4);
      expect(Math.abs(tx * nx + ty * ny + tz * nz)).toBeLessThan(1e-3);
      expect(Math.abs(tangent[v * 4 + 3] as number)).toBe(1);
    }
  }
}

describe('recomputeNormals and displaceGeometry', () => {
  it('recomputes smooth and crease-angle normals with tangents and AABB without mutating inputs', () => {
    const box = createBoxGeometry(2, 2, 2, 2, 2, 2).unwrap();
    const origPos = Array.from(box.attributes.position as Float32Array);

    // Smooth mode averages normals across the 90-degree box edges.
    const smoothBox = recomputeNormals(box).unwrap();
    expect(Array.from(box.attributes.position as Float32Array)).toEqual(origPos);
    const sNorm = smoothBox.attributes.normal as Float32Array;
    let diagonalCorners = 0;
    for (let v = 0; v < sNorm.length / 3; v++) {
      const nx = Math.abs(sNorm[v * 3] as number);
      const ny = Math.abs(sNorm[v * 3 + 1] as number);
      const nz = Math.abs(sNorm[v * 3 + 2] as number);
      if (nx > 0.4 && ny > 0.4 && nz > 0.4) diagonalCorners++;
    }
    expect(diagonalCorners).toBeGreaterThan(0);

    // Crease mode (45 deg) keeps 90-degree box edges crisp.
    const crispBox = recomputeNormals(box, { creaseAngleRad: Math.PI / 4 }).unwrap();
    expectOutwardWinding(crispBox);
    const cNorm = crispBox.attributes.normal as Float32Array;
    for (let v = 0; v < cNorm.length / 3; v++) {
      const maxAxis = Math.max(
        Math.abs(cNorm[v * 3] as number),
        Math.abs(cNorm[v * 3 + 1] as number),
        Math.abs(cNorm[v * 3 + 2] as number),
      );
      expect(maxAxis).toBeCloseTo(1, 5);
    }

    // Shared indexed sphere split at creaseAngleRad = 0 produces flat facet normals.
    const sphere = createSphereGeometry(1, 8, 6).unwrap();
    const flatSphere = recomputeNormals(sphere, { creaseAngleRad: 0 }).unwrap();
    expectOutwardWinding(flatSphere);
    expect((flatSphere.attributes.position as Float32Array).length).toBeGreaterThan(
      (sphere.attributes.position as Float32Array).length,
    );

    expect(recomputeNormals(box, { creaseAngleRad: -0.1 }).ok).toBe(false);
    expect(recomputeNormals(box, { creaseAngleRad: 4 }).ok).toBe(false);
  });

  it('displaces indexed and non-indexed meshes via return or in-place callback and updates normals/AABB', () => {
    const inputs = [
      createBoxGeometry(2, 2, 2, 4, 4, 4).unwrap(),
      createSphereGeometry(1, 16, 12).unwrap(),
      createCylinderGeometry(0.4, 0.5, 1.2, 16, 4).unwrap(),
      createTorusGeometry(0.8, 0.25, 12, 20).unwrap(),
    ];

    for (const src of inputs) {
      const before = Array.from(src.attributes.position as Float32Array);
      const out = displaceGeometry(src, (p) => {
        const wave = 0.08 * Math.sin(p[0] * 3 + p[1] * 2);
        return [p[0], p[1] + wave, p[2]];
      }).unwrap();
      expectOutwardWinding(out);
      expect(Array.from(src.attributes.position as Float32Array)).toEqual(before);
    }

    // In-place mutation callback updates AABB cleanly.
    const sphere = createSphereGeometry(1, 16, 12).unwrap();
    const stretched = displaceGeometry(sphere, (p) => {
      p[1] *= 2;
    }).unwrap();
    expectOutwardWinding(stretched);
    const aabb = stretched.aabb as Float32Array;
    expect(aabb[1]).toBeCloseTo(-2, 4);
    expect(aabb[4]).toBeCloseTo(2, 4);

    // Non-finite displacement rejected with pointIndex diagnostic.
    const bad = displaceGeometry(sphere, (p, _n, _uv, i) => (i === 5 ? [NaN, p[1], p[2]] : p));
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.error.message).toContain('pointIndex=5');
  });
});

describe('remapBoxFaceUvs', () => {
  it('remaps selected box faces to atlas sub-rects and recomputes tangents without mutating input', () => {
    const box = createBoxGeometry(1, 2, 0.4, 2, 3, 1).unwrap();
    const origUv = Array.from(box.attributes.uv as Float32Array);

    const book = remapBoxFaceUvs(box, {
      '+z': [0.0, 0.0, 0.5, 1.0], // front cover
      '-x': [0.5, 0.0, 0.65, 1.0], // book spine
      '-z': [1.0, 0.0, 0.65, 1.0], // horizontally flipped back cover
    }).unwrap();
    expectOutwardWinding(book);
    expect(Array.from(box.attributes.uv as Float32Array)).toEqual(origUv);

    const norm = book.attributes.normal as Float32Array;
    const uv = book.attributes.uv as Float32Array;
    let sawSpine = false;
    let sawTop = false;
    for (let v = 0; v < norm.length / 3; v++) {
      const nx = norm[v * 3] as number;
      const ny = norm[v * 3 + 1] as number;
      const nz = norm[v * 3 + 2] as number;
      const u = uv[v * 2] as number;
      const w = uv[v * 2 + 1] as number;
      if (nz > 0.9) {
        expect(u).toBeGreaterThanOrEqual(-1e-5);
        expect(u).toBeLessThanOrEqual(0.5 + 1e-5);
      } else if (nx < -0.9) {
        sawSpine = true;
        expect(u).toBeGreaterThanOrEqual(0.5 - 1e-5);
        expect(u).toBeLessThanOrEqual(0.65 + 1e-5);
      } else if (ny > 0.9) {
        sawTop = true;
        expect(u).toBeGreaterThanOrEqual(-1e-5);
        expect(u).toBeLessThanOrEqual(1 + 1e-5);
        expect(w).toBeGreaterThanOrEqual(-1e-5);
        expect(w).toBeLessThanOrEqual(1 + 1e-5);
      }
    }
    expect(sawSpine).toBe(true);
    expect(sawTop).toBe(true);

    // Rejects degenerate zero-width/zero-height rects.
    expect(remapBoxFaceUvs(box, { '+x': [0.5, 0, 0.5, 1] }).ok).toBe(false);
    expect(remapBoxFaceUvs(box, { '+y': [0, 0.2, 1, 0.2] }).ok).toBe(false);
  });
});
