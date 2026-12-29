import { mat4 } from '@forgeax/engine-math';
import type { MeshAsset } from '@forgeax/engine-types';
import { describe, expect, it } from 'vitest';
import {
  createBoxGeometry,
  createCircleGeometry,
  createMeshBuilder,
  createRingGeometry,
  createSphereGeometry,
  createTorusGeometry,
  interleavedMesh,
  mergeGeometries,
  transformGeometry,
  withVertexColor,
} from '../index';

function expectOutwardWinding(mesh: MeshAsset): void {
  const position = mesh.attributes.position as Float32Array;
  const normal = mesh.attributes.normal as Float32Array;
  const tangent = mesh.attributes.tangent as Float32Array | undefined;
  const indices = mesh.indices;
  expect(position).toBeInstanceOf(Float32Array);
  expect(normal).toBeInstanceOf(Float32Array);
  expect(indices).toBeDefined();
  if (!indices) return;

  const vCount = position.length / 3;
  expect(normal.length).toBe(vCount * 3);
  let badVertices = 0;
  for (let v = 0; v < vCount; v++) {
    const nx = normal[v * 3] as number;
    const ny = normal[v * 3 + 1] as number;
    const nz = normal[v * 3 + 2] as number;
    if (Math.abs(Math.hypot(nx, ny, nz) - 1) >= 1e-4) badVertices++;
    if (tangent) {
      const tx = tangent[v * 4] as number;
      const ty = tangent[v * 4 + 1] as number;
      const tz = tangent[v * 4 + 2] as number;
      const tw = tangent[v * 4 + 3] as number;
      if (
        Math.abs(Math.hypot(tx, ty, tz) - 1) >= 1e-4 ||
        Math.abs(tx * nx + ty * ny + tz * nz) >= 1e-3 ||
        Math.abs(tw) !== 1
      ) {
        badVertices++;
      }
    }
  }
  expect(badVertices).toBe(0);

  let badTriangles = 0;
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
    if (!(Math.hypot(cx, cy, cz) > 1e-10)) {
      badTriangles++;
      continue;
    }
    for (const o of [ia, ib, ic]) {
      const dot =
        cx * (normal[o] as number) +
        cy * (normal[o + 1] as number) +
        cz * (normal[o + 2] as number);
      if (!(dot > 0)) badTriangles++;
    }
  }
  expect(badTriangles).toBe(0);
}

describe('partial-arc torus, partial sphere, ring, and circle primitives', () => {
  it('supports partial arc on createTorusGeometry', () => {
    const half = createTorusGeometry(2, 0.4, 8, 16, Math.PI).unwrap();
    expectOutwardWinding(half);
    const aabb = half.aabb as Float32Array;
    expect(aabb[1]).toBeCloseTo(0, 4);
    expect(aabb[4]).toBeCloseTo(2.4, 4);
    expect(createTorusGeometry(2, 0.4, 8, 16, 0).ok).toBe(false);
    expect(createTorusGeometry(2, 0.4, 8, 16, Math.PI * 3).ok).toBe(false);
  });

  it('supports partial phi/theta arcs on createSphereGeometry without dropping non-pole rims', () => {
    const dome = createSphereGeometry(1, 16, 8, 0, Math.PI * 2, 0, Math.PI / 2).unwrap();
    expectOutwardWinding(dome);
    const aabb = dome.aabb as Float32Array;
    expect(aabb[1]).toBeCloseTo(0, 5);
    expect(aabb[4]).toBeCloseTo(1, 5);
    // North pole omits 1 tri per cell on row 0; equator does NOT omit row hs-1!
    expect(dome.indices?.length).toBe(16 * (8 * 2 - 1) * 3);

    const band = createSphereGeometry(1, 12, 6, 0, Math.PI, Math.PI / 4, Math.PI / 2).unwrap();
    expectOutwardWinding(band);
    // Neither north nor south pole present: every quad emits 2 triangles.
    expect(band.indices?.length).toBe(12 * 6 * 6);

    expect(createSphereGeometry(1, 12, 6, 0, 0).ok).toBe(false);
    expect(createSphereGeometry(1, 12, 6, 0, Math.PI, -0.1, Math.PI).ok).toBe(false);
  });

  it('builds createRingGeometry and createCircleGeometry with +Z normals and sector support', () => {
    const ring = createRingGeometry(0.5, 1.5, 24, 2).unwrap();
    expectOutwardWinding(ring);
    expect(ring.indices?.length).toBe(24 * 2 * 6);
    const ringAabb = ring.aabb as Float32Array;
    expect(ringAabb[0]).toBeCloseTo(-1.5, 4);
    expect(ringAabb[3]).toBeCloseTo(1.5, 4);
    expect(ringAabb[2]).toBe(0);
    expect(ringAabb[5]).toBe(0);

    const discRing = createRingGeometry(0, 1, 16, 1).unwrap();
    expectOutwardWinding(discRing);
    expect(discRing.indices?.length).toBe(16 * 3);

    const sector = createCircleGeometry(2, 16, 0, Math.PI / 2).unwrap();
    expectOutwardWinding(sector);
    expect(sector.indices?.length).toBe(16 * 3);
    const sAabb = sector.aabb as Float32Array;
    expect(sAabb[0]).toBeCloseTo(0, 5);
    expect(sAabb[1]).toBeCloseTo(0, 5);
    expect(sAabb[3]).toBeCloseTo(2, 5);
    expect(sAabb[4]).toBeCloseTo(2, 5);

    expect(createRingGeometry(1, 1).ok).toBe(false);
    expect(createRingGeometry(-0.1, 1).ok).toBe(false);
    expect(createCircleGeometry(0).ok).toBe(false);
    expect(createCircleGeometry(1, 2).ok).toBe(false);
  });
});

describe('transformGeometry and mergeGeometries', () => {
  it('transforms positions, inverse-transpose normals, tangents, reflections, and AABB without mutating source', () => {
    const src = createSphereGeometry(1, 12, 8).unwrap();
    const srcSnapshot = Array.from(src.attributes.position as Float32Array);

    // Non-uniform scale + translation: verify inverse-transpose normal scaling.
    const m = mat4.fromTranslation(mat4.create(), [3, -2, 5]);
    mat4.scale(m, m, [2, 0.5, 1]);
    const transformed = transformGeometry(src, m).unwrap();
    expectOutwardWinding(transformed);
    expect(Array.from(src.attributes.position as Float32Array)).toEqual(srcSnapshot);

    const aabb = transformed.aabb as Float32Array;
    expect(aabb[0]).toBeCloseTo(1, 4);
    expect(aabb[3]).toBeCloseTo(5, 4);
    expect(aabb[1]).toBeCloseTo(-2.5, 4);
    expect(aabb[4]).toBeCloseTo(-1.5, 4);
    expect(aabb[2]).toBeCloseTo(4, 4);
    expect(aabb[5]).toBeCloseTo(6, 4);

    // Reflection (det < 0): winding and tangent handedness must flip to stay outward!
    const mirror = mat4.fromScaling(mat4.create(), [-1, 1, 1]);
    const mirrored = transformGeometry(src, mirror).unwrap();
    expectOutwardWinding(mirrored);

    // Interleaved input also transforms cleanly.
    const packed = interleavedMesh(createBoxGeometry(1, 1, 1).unwrap());
    const shiftedPacked = transformGeometry(
      packed,
      mat4.fromTranslation(mat4.create(), [10, 0, 0]),
    ).unwrap();
    expectOutwardWinding(shiftedPacked);
    expect((shiftedPacked.aabb as Float32Array)[0]).toBeCloseTo(9.5, 5);

    // Singular matrix rejected.
    expect(transformGeometry(src, mat4.fromScaling(mat4.create(), [1, 0, 1])).ok).toBe(false);
  });

  it('merges compatible meshes into a single draw call and handles vertex colors and multi-slot meshes', () => {
    const left = transformGeometry(
      createBoxGeometry(1, 1, 1).unwrap(),
      mat4.fromTranslation(mat4.create(), [-2, 0, 0]),
    ).unwrap();
    const right = transformGeometry(
      withVertexColor(createSphereGeometry(0.5, 12, 8).unwrap(), [1, 0.2, 0.1, 1]).unwrap(),
      mat4.fromTranslation(mat4.create(), [2, 0, 0]),
    ).unwrap();

    const merged = mergeGeometries([left, right]).unwrap();
    expectOutwardWinding(merged);
    expect(merged.submeshes?.length).toBe(1);
    expect(merged.indices?.length).toBe((left.indices?.length ?? 0) + (right.indices?.length ?? 0));
    expect(merged.attributes.color).toBeInstanceOf(Float32Array);
    // Untinted left vertices receive default [1, 1, 1, 1] color.
    const colors = merged.attributes.color as Float32Array;
    expect([colors[0], colors[1], colors[2], colors[3]]).toEqual([1, 1, 1, 1]);
    const aabb = merged.aabb as Float32Array;
    expect(aabb[0]).toBeCloseTo(-2.5, 4);
    expect(aabb[3]).toBeCloseTo(2.5, 4);

    // Multi-material MeshBuilder meshes preserve materialSlot submeshes.
    const builder = createMeshBuilder({
      materialSlots: [{ slotName: 'A' }, { slotName: 'B' }],
    });
    builder
      .appendVertices({
        position: new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1, 1, 0, 1, 0, 1, 1]),
        uv: new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1]),
      })
      .unwrap();
    builder.appendIndices([0, 1, 2, 3, 4, 5]).unwrap();
    builder.addSubmesh({ indexOffset: 0, indexCount: 3, materialSlot: 0 }).unwrap();
    builder.addSubmesh({ indexOffset: 3, indexCount: 3, materialSlot: 1 }).unwrap();
    const multi = builder.build().unwrap();
    const mergedMulti = mergeGeometries([multi, left]).unwrap();
    expect(mergedMulti.submeshes?.length).toBe(3);
    expect(mergedMulti.materialSlots?.length).toBe(2);

    expect(mergeGeometries([]).ok).toBe(false);
  });
});
