import { mat4 } from '@forgeax/engine-math';
import type { MeshAsset } from '@forgeax/engine-types';
import { describe, expect, it } from 'vitest';
import {
  createBoxGeometry,
  createCircleGeometry,
  createExtrusionGeometry,
  createMeshBuilder,
  createProfileSweepGeometry,
  createRingGeometry,
  createRoundedBoxGeometry,
  createShape2D,
  createShapeGeometry,
  createSphereGeometry,
  createSweepGeometry,
  createTorusGeometry,
  displaceGeometry,
  interleavedMesh,
  mergeGeometries,
  PROCEDURAL_FLOATS_PER_VERTEX,
  recomputeNormals,
  remapBoxFaceUvs,
  transformGeometry,
  type Vec2Point,
  type Vec3Point,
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

describe('smooth extrusion normals and bevelMode', () => {
  it('smooths curved wall normals while keeping cap rims crisp', () => {
    const circle = createShape2D()
      .absarc(0, 0, 1, 0, Math.PI * 2)
      .getPoints(32);
    const mesh = createExtrusionGeometry(circle, 2).unwrap();
    expectOutwardWinding(mesh);
    expect(weldedEdgeCensus(mesh)).toEqual({
      boundary: 0,
      nonManifold: 0,
      consistentlyOriented: true,
    });

    const pos = mesh.attributes.position as Float32Array;
    const norm = mesh.attributes.normal as Float32Array;
    let wallCount = 0;
    let capCount = 0;
    for (let v = 0; v < pos.length / 3; v++) {
      const x = pos[v * 3] as number;
      const y = pos[v * 3 + 1] as number;
      const nx = norm[v * 3] as number;
      const ny = norm[v * 3 + 1] as number;
      const nz = norm[v * 3 + 2] as number;
      if (Math.abs(nz) > 0.999) {
        capCount++;
        expect(Math.hypot(nx, ny)).toBeLessThan(1e-5);
      } else {
        wallCount++;
        // Smooth radial normal matches analytical (x, y, 0) / hypot(x, y) to high precision.
        const r = Math.hypot(x, y);
        const dotRadial = (nx * x + ny * y) / r;
        expect(dotRadial).toBeGreaterThan(0.9995);
      }
    }
    expect(wallCount).toBeGreaterThan(0);
    expect(capCount).toBeGreaterThan(0);
  });

  it('keeps 90-degree square corners crisp while smoothing multi-segment bevels', () => {
    const square: Vec2Point[] = [
      { x: -1, y: -1 },
      { x: 1, y: -1 },
      { x: 1, y: 1 },
      { x: -1, y: 1 },
    ];
    const crispBox = createExtrusionGeometry(square, 2).unwrap();
    const crispNorm = crispBox.attributes.normal as Float32Array;
    for (let v = 0; v < crispNorm.length / 3; v++) {
      const maxAxis = Math.max(
        Math.abs(crispNorm[v * 3] as number),
        Math.abs(crispNorm[v * 3 + 1] as number),
        Math.abs(crispNorm[v * 3 + 2] as number),
      );
      expect(maxAxis).toBeCloseTo(1, 5);
    }

    const beveled = createExtrusionGeometry(square, 2, {
      bevelSize: 0.25,
      bevelSegments: 4,
    }).unwrap();
    expectOutwardWinding(beveled);
    expect(weldedEdgeCensus(beveled)).toEqual({
      boundary: 0,
      nonManifold: 0,
      consistentlyOriented: true,
    });
    // Verify intermediate bevel ring normals are smoothly interpolated (not purely axial).
    const bNorm = beveled.attributes.normal as Float32Array;
    let angledCount = 0;
    for (let v = 0; v < bNorm.length / 3; v++) {
      const nz = Math.abs(bNorm[v * 3 + 2] as number);
      if (nz > 0.15 && nz < 0.85) angledCount++;
    }
    expect(angledCount).toBeGreaterThan(16);
  });

  it('supports creaseAngleRad: 0 for flat-shaded walls and bevelMode: outset for tight curves', () => {
    const circle = createShape2D()
      .absarc(0, 0, 1, 0, Math.PI * 2)
      .getPoints(16);
    const flat = createExtrusionGeometry(circle, 1, { creaseAngleRad: 0 }).unwrap();
    const pos = flat.attributes.position as Float32Array;
    const norm = flat.attributes.normal as Float32Array;
    // Flat-shaded 16-gon walls deviate from exact radial direction by cos(PI/16) ~ 0.9808.
    let deviated = 0;
    for (let v = 0; v < pos.length / 3; v++) {
      if (Math.abs(norm[v * 3 + 2] as number) > 0.9) continue;
      const dotRadial =
        ((norm[v * 3] as number) * (pos[v * 3] as number) +
          (norm[v * 3 + 1] as number) * (pos[v * 3 + 1] as number)) /
        Math.hypot(pos[v * 3] as number, pos[v * 3 + 1] as number);
      if (dotRadial < 0.99) deviated++;
    }
    expect(deviated).toBeGreaterThan(0);

    // Tight pill contour where inset bevel > corner radius collapses, but outset succeeds cleanly.
    const pill = createShape2D()
      .absarc(-0.5, 0, 0.08, Math.PI / 2, (Math.PI * 3) / 2)
      .absarc(0.5, 0, 0.08, -Math.PI / 2, Math.PI / 2)
      .closePath()
      .getPoints(16);
    expect(createExtrusionGeometry(pill, 1, { bevelSize: 0.12, bevelSegments: 4 }).ok).toBe(false);
    const outset = createExtrusionGeometry(pill, 1, {
      bevelSize: 0.12,
      bevelSegments: 4,
      bevelMode: 'outset',
    }).unwrap();
    expectOutwardWinding(outset);
    expect(weldedEdgeCensus(outset)).toEqual({
      boundary: 0,
      nonManifold: 0,
      consistentlyOriented: true,
    });
    // Outset expands XY bounds by bevelSize while keeping Z in [-depth/2, depth/2].
    const aabb = outset.aabb as Float32Array;
    expect(aabb[0]).toBeCloseTo(-0.5 - 0.08 - 0.12, 2);
    expect(aabb[3]).toBeCloseTo(0.5 + 0.08 + 0.12, 2);
    expect(aabb[2]).toBeCloseTo(-0.5, 5);
    expect(aabb[5]).toBeCloseTo(0.5, 5);

    expect(createExtrusionGeometry(circle, 1, { creaseAngleRad: -0.1 }).ok).toBe(false);
    expect(createExtrusionGeometry(circle, 1, { creaseAngleRad: 4 }).ok).toBe(false);
  });
});

describe('createRoundedBoxGeometry', () => {
  it('builds a watertight smooth-beveled box with exact bounds and valid tangents', () => {
    const mesh = createRoundedBoxGeometry(2, 1, 0.8, 0.15, 4).unwrap();
    expectOutwardWinding(mesh);
    expect(weldedEdgeCensus(mesh)).toEqual({
      boundary: 0,
      nonManifold: 0,
      consistentlyOriented: true,
    });
    expect(mesh.vertices.length % PROCEDURAL_FLOATS_PER_VERTEX).toBe(0);
    const aabb = mesh.aabb as Float32Array;
    expect(aabb[0]).toBeCloseTo(-1, 5);
    expect(aabb[1]).toBeCloseTo(-0.5, 5);
    expect(aabb[2]).toBeCloseTo(-0.4, 5);
    expect(aabb[3]).toBeCloseTo(1, 5);
    expect(aabb[4]).toBeCloseTo(0.5, 5);
    expect(aabb[5]).toBeCloseTo(0.4, 5);
  });

  it('handles radius = 0 fallback, radius >= minDim / 2 clamping, and invalid inputs', () => {
    const sharp = createRoundedBoxGeometry(1, 2, 3, 0, 2).unwrap();
    expectOutwardWinding(sharp);
    expect(weldedEdgeCensus(sharp).boundary).toBe(0);

    // Clamping radius to minDim / 2 turns a cube into a smooth watertight sphere without collapse.
    const sphereLike = createRoundedBoxGeometry(1, 1, 1, 0.9, 4).unwrap();
    expectOutwardWinding(sphereLike);
    expect(weldedEdgeCensus(sphereLike)).toEqual({
      boundary: 0,
      nonManifold: 0,
      consistentlyOriented: true,
    });

    expect(createRoundedBoxGeometry(0, 1, 1).ok).toBe(false);
    expect(createRoundedBoxGeometry(1, -1, 1).ok).toBe(false);
    expect(createRoundedBoxGeometry(1, 1, 1, -0.1).ok).toBe(false);
    expect(createRoundedBoxGeometry(1, 1, 1, 0.1, 0).ok).toBe(false);
  });
});

describe('createShape2D / Shape2D', () => {
  it('builds line, arc, absarc, quadratic, and cubic bezier contours ready for extrusion and sweep', () => {
    const roundedRect = createShape2D()
      .moveTo(-0.5, -0.5)
      .lineTo(0.5, -0.5)
      .arc(0, 0.2, 0.2, -Math.PI / 2, 0)
      .lineTo(0.7, 0.5)
      .quadraticCurveTo(0.7, 0.8, 0.4, 0.8)
      .bezierCurveTo(0.1, 0.9, -0.2, 0.9, -0.5, 0.6)
      .closePath();

    const pts = roundedRect.getPoints(12);
    const tuples = roundedRect.getTuples(12);
    expect(pts.length).toBeGreaterThan(20);
    expect(tuples.length).toBe(pts.length);
    expect(tuples[0]).toEqual([pts[0]?.x, pts[0]?.y]);

    const extruded = createExtrusionGeometry(pts, 0.5).unwrap();
    expectOutwardWinding(extruded);
    expect(weldedEdgeCensus(extruded)).toEqual({
      boundary: 0,
      nonManifold: 0,
      consistentlyOriented: true,
    });

    const swept = createProfileSweepGeometry({ contour: pts }, [
      [0, 0, 0],
      [0, 0, 1],
      [0.5, 0, 2],
    ]).unwrap();
    expectOutwardWinding(swept);
  });
});

describe('upgraded createSweepGeometry', () => {
  it('supports Catmull-Rom open tubes and seamless closed loops', () => {
    const control: Vec3Point[] = [
      [-1, 0, 0],
      [-0.4, 0.5, 0.3],
      [0.4, 0.5, -0.2],
      [1, 0, 0],
    ];
    const openTube = createSweepGeometry(control, 0.08, 12, {
      catmullRom: true,
      tubularSegments: 24,
    }).unwrap();
    expectOutwardWinding(openTube);
    expect(weldedEdgeCensus(openTube)).toEqual({
      boundary: 0,
      nonManifold: 0,
      consistentlyOriented: true,
    });
    expect(openTube.indices?.length).toBe(24 * 12 * 6 + 2 * 12 * 3);

    const loopPts: Vec3Point[] = [
      [1, 0, 0],
      [0, 0.3, 1],
      [-1, 0, 0],
      [0, -0.3, -1],
    ];
    const closedLoop = createSweepGeometry(loopPts, 0.1, 10, {
      catmullRom: true,
      tubularSegments: 32,
      closed: true,
    }).unwrap();
    expectOutwardWinding(closedLoop);
    expect(weldedEdgeCensus(closedLoop)).toEqual({
      boundary: 0,
      nonManifold: 0,
      consistentlyOriented: true,
    });
    expect(closedLoop.indices?.length).toBe(32 * 10 * 6);
  });

  it('supports variable radiusFn and radialModulation for tapered fluted organic shapes', () => {
    const trunkPath: Vec3Point[] = [
      [0, 0, 0],
      [0.1, 1, 0],
      [-0.05, 2, 0.1],
      [0, 3, 0],
    ];
    const trunk = createSweepGeometry(trunkPath, 0.3, 24, {
      catmullRom: true,
      tubularSegments: 20,
      radiusFn: (t) => 0.35 * (1 - 0.7 * t),
      radialModulation: (t, theta) => 1 + 0.18 * (1 - t) * Math.sin(theta * 5),
    }).unwrap();
    expectOutwardWinding(trunk);
    expect(weldedEdgeCensus(trunk)).toEqual({
      boundary: 0,
      nonManifold: 0,
      consistentlyOriented: true,
    });

    // Bottom is wider than top due to tapering radiusFn.
    const pos = trunk.attributes.position as Float32Array;
    let maxBottomR = 0;
    let maxTopR = 0;
    for (let v = 0; v < pos.length / 3; v++) {
      const x = pos[v * 3] as number;
      const y = pos[v * 3 + 1] as number;
      const z = pos[v * 3 + 2] as number;
      if (y < 0.05) maxBottomR = Math.max(maxBottomR, Math.hypot(x, z));
      if (y > 2.95) maxTopR = Math.max(maxTopR, Math.hypot(x, z));
    }
    expect(maxBottomR).toBeGreaterThan(0.38);
    expect(maxTopR).toBeLessThan(0.13);

    expect(createSweepGeometry(trunkPath, 0.2, 12, { radiusFn: () => 0 }).ok).toBe(false);
    expect(createSweepGeometry(trunkPath, 0.2, 12, { radialModulation: () => -1 }).ok).toBe(false);
    expect(
      createSweepGeometry(trunkPath, 0.2, 12, { catmullRom: true, tubularSegments: 1 }).ok,
    ).toBe(false);
  });
});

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
      createRoundedBoxGeometry(1, 1, 1, 0.1, 2).unwrap(),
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

describe('arc-safe beveled extrusion, Shape2D deduplication, and diagnostics', () => {
  it('auto-deduplicates near-coincident points within 1e-6 and closing vertices in Shape2D', () => {
    const s = createShape2D()
      .moveTo(0, 0)
      .lineTo(1, 0)
      .lineTo(1 + 5e-7, 2e-7)
      .absarc(1, 0.5, 0.5, -Math.PI / 2, Math.PI / 2)
      .absarc(0, 0.5, 0.5, Math.PI / 2, (Math.PI * 3) / 2)
      .lineTo(4e-7, -3e-7)
      .closePath();

    const pts = s.getPoints(16);
    const tuples = s.getTuples(16);
    expect(tuples.length).toBe(pts.length);
    for (let i = 0; i < pts.length; i++) {
      const a = pts[i] as Vec2Point;
      const b = pts[(i + 1) % pts.length] as Vec2Point;
      expect(Math.hypot(b.x - a.x, b.y - a.y)).toBeGreaterThan(1e-6);
    }
    const mesh = createExtrusionGeometry(pts, 0.5, { bevelSize: 0, bevelSegments: 0 }).unwrap();
    expectOutwardWinding(mesh);
    expect(weldedEdgeCensus(mesh)).toEqual({
      boundary: 0,
      nonManifold: 0,
      consistentlyOriented: true,
    });
  });

  it('allows { bevelSize: 0, bevelSegments: 0 } and supports independent bevelThickness', () => {
    const square: Vec2Point[] = [
      { x: -1, y: -1 },
      { x: 1, y: -1 },
      { x: 1, y: 1 },
      { x: -1, y: 1 },
    ];
    const noBevel = createExtrusionGeometry(square, 1.0, {
      bevelSize: 0,
      bevelSegments: 0,
    }).unwrap();
    expectOutwardWinding(noBevel);
    expect(weldedEdgeCensus(noBevel)).toEqual({
      boundary: 0,
      nonManifold: 0,
      consistentlyOriented: true,
    });

    // Reject bevelSize > 0 with bevelSegments: 0, and bevelThickness >= depth / 2.
    expect(createExtrusionGeometry(square, 1.0, { bevelSize: 0.1, bevelSegments: 0 }).ok).toBe(
      false,
    );
    expect(createExtrusionGeometry(square, 1.0, { bevelSize: 0.1, bevelThickness: 0.5 }).ok).toBe(
      false,
    );

    // Distinct bevelSize (XY) vs bevelThickness (Z) keeps exact XY and Z bounds.
    const asymmetric = createExtrusionGeometry(square, 1.0, {
      bevelSize: 0.08,
      bevelThickness: 0.2,
      bevelSegments: 4,
    }).unwrap();
    expectOutwardWinding(asymmetric);
    expect(weldedEdgeCensus(asymmetric)).toEqual({
      boundary: 0,
      nonManifold: 0,
      consistentlyOriented: true,
    });
    const aabb = asymmetric.aabb as Float32Array;
    expect(aabb[0]).toBeCloseTo(-1, 5);
    expect(aabb[3]).toBeCloseTo(1, 5);
    expect(aabb[2]).toBeCloseTo(-0.5, 5);
    expect(aabb[5]).toBeCloseTo(0.5, 5);
    // Cap vertices inset by bevelSize (0.08), NOT bevelThickness (0.2).
    const pos = asymmetric.attributes.position as Float32Array;
    let maxCapX = 0;
    for (let v = 0; v < pos.length / 3; v++) {
      if (Math.abs((pos[v * 3 + 2] as number) - 0.5) < 1e-4) {
        maxCapX = Math.max(maxCapX, Math.abs(pos[v * 3] as number));
      }
    }
    expect(maxCapX).toBeCloseTo(1 - 0.08, 4);
  });

  it('extrudes a 1960s car side silhouette with absarc wheel arches and quadratic tailfin in both inset and outset bevel modes', () => {
    // 1960s coupe side profile: flat sill with two semicircular wheel-arch cutouts + quadratic tailfin.
    const carContour = createShape2D()
      .moveTo(-2.3, 0.0)
      .lineTo(-1.75, 0.0)
      .absarc(-1.4, 0.0, 0.35, Math.PI, 0, true) // front wheel arch cutout
      .lineTo(1.05, 0.0)
      .absarc(1.4, 0.0, 0.35, Math.PI, 0, true) // rear wheel arch cutout
      .lineTo(2.25, 0.0)
      .lineTo(2.35, 0.45)
      .quadraticCurveTo(2.48, 0.92, 2.15, 0.98) // 1960s tailfin
      .quadraticCurveTo(1.65, 0.88, 1.15, 0.85) // rear decklid
      .quadraticCurveTo(0.65, 1.32, 0.05, 1.35) // fastback roofline
      .quadraticCurveTo(-0.55, 1.34, -0.95, 0.88) // windshield
      .lineTo(-2.05, 0.82) // long hood
      .quadraticCurveTo(-2.35, 0.74, -2.35, 0.35) // nose
      .closePath()
      .getPoints(20);

    for (const bevelMode of ['inset', 'outset'] as const) {
      const mesh = createExtrusionGeometry(carContour, 1.8, {
        bevelSize: 0.08,
        bevelThickness: 0.12,
        bevelSegments: 5,
        bevelMode,
      }).unwrap();

      expectOutwardWinding(mesh);
      expect(weldedEdgeCensus(mesh)).toEqual({
        boundary: 0,
        nonManifold: 0,
        consistentlyOriented: true,
      });

      const pos = mesh.attributes.position as Float32Array;
      const norm = mesh.attributes.normal as Float32Array;
      expect(pos.every(Number.isFinite)).toBe(true);
      expect(norm.every(Number.isFinite)).toBe(true);
      const aabb = mesh.aabb as Float32Array;
      expect(aabb[2]).toBeCloseTo(-0.9, 4);
      expect(aabb[5]).toBeCloseTo(0.9, 4);
    }
  });

  it('reports concrete geometric diagnostics on invalid contours and collapsing bevels', () => {
    const figure8 = createExtrusionGeometry(
      [
        { x: 0, y: 0 },
        { x: 2, y: 2 },
        { x: 0, y: 2 },
        { x: 2, y: 0 },
      ],
      1,
    );
    expect(figure8.ok).toBe(false);
    if (!figure8.ok) {
      expect(figure8.error.message).toContain('operation=createExtrusionGeometry');
      expect(figure8.error.message).toContain('contourIndex=0');
      expect(figure8.error.message).toContain('edgeIndex=');
      expect(figure8.error.message).toContain('minEdgeLength=');
    }

    const duplicate = createExtrusionGeometry(
      [
        { x: 0, y: 0 },
        { x: 1, y: 0 },
        { x: 1, y: 0 },
        { x: 0, y: 1 },
      ],
      1,
    );
    expect(duplicate.ok).toBe(false);
    if (!duplicate.ok) {
      expect(duplicate.error.message).toContain('pointIndex=1');
      expect(duplicate.error.message).toContain('edgeIndex=1');
    }

    const collapsed = createExtrusionGeometry(
      [
        { x: -0.1, y: -1 },
        { x: 0.1, y: -1 },
        { x: 0.1, y: 1 },
        { x: -0.1, y: 1 },
      ],
      2,
      { bevelSize: 0.2 },
    );
    expect(collapsed.ok).toBe(false);
    if (!collapsed.ok) {
      expect(collapsed.error.message).toContain('operation=createExtrusionGeometry');
      expect(collapsed.error.message).toContain('bevelSize=0.2');
      expect(collapsed.error.message).toContain('minEdgeLength=');
    }
  });
});

describe('createShapeGeometry', () => {
  it('creates flat +Z triangulated meshes with optional cutout holes and uvScale', () => {
    const arch = createShape2D()
      .moveTo(-0.5, 0)
      .lineTo(0.5, 0)
      .lineTo(0.5, 1.0)
      .absarc(0, 1.0, 0.5, 0, Math.PI)
      .closePath()
      .getPoints(16);
    const hole = createShape2D()
      .absarc(0, 0.9, 0.2, 0, Math.PI * 2)
      .getPoints(12);

    const mesh = createShapeGeometry(arch, { holes: [hole], uvScale: 0.5 }).unwrap();
    expectOutwardWinding(mesh);

    const pos = mesh.attributes.position as Float32Array;
    const norm = mesh.attributes.normal as Float32Array;
    const uv = mesh.attributes.uv as Float32Array;
    for (let v = 0; v < pos.length / 3; v++) {
      expect(pos[v * 3 + 2]).toBe(0);
      expect(norm[v * 3]).toBeCloseTo(0, 5);
      expect(norm[v * 3 + 1]).toBeCloseTo(0, 5);
      expect(norm[v * 3 + 2]).toBeCloseTo(1, 5);
      expect(uv[v * 2]).toBeCloseTo((pos[v * 3] as number) * 0.5, 5);
      expect(uv[v * 2 + 1]).toBeCloseTo((pos[v * 3 + 1] as number) * 0.5, 5);
    }
    const aabb = mesh.aabb as Float32Array;
    expect(aabb[0]).toBeCloseTo(-0.5, 4);
    expect(aabb[1]).toBeCloseTo(0, 4);
    expect(aabb[2]).toBe(0);
    expect(aabb[3]).toBeCloseTo(0.5, 4);
    expect(aabb[4]).toBeCloseTo(1.5, 4);
    expect(aabb[5]).toBe(0);

    expect(createShapeGeometry(arch, { uvScale: 0 }).ok).toBe(false);
    expect(createShapeGeometry(arch, { uvScale: -1 }).ok).toBe(false);
    expect(createShapeGeometry(arch, { maxEdgeLength: 0 }).ok).toBe(false);
    expect(createShapeGeometry(arch, { maxEdgeLength: -0.2 }).ok).toBe(false);
  });

  it('refines contours and holes watertight via maxEdgeLength and supports normalizeUvs for 3D bending', () => {
    const leaf = createShape2D()
      .moveTo(0, 0)
      .lineTo(0.5, 0.3)
      .lineTo(0.4, 1.0)
      .lineTo(0, 1.2)
      .lineTo(-0.4, 1.0)
      .lineTo(-0.5, 0.3)
      .closePath()
      .getPoints();
    const hole = createShape2D()
      .absarc(0, 0.65, 0.12, 0, Math.PI * 2)
      .getPoints(10);

    const coarse = createShapeGeometry(leaf, { holes: [hole] }).unwrap();
    const refined = createShapeGeometry(leaf, {
      holes: [hole],
      maxEdgeLength: 0.25,
      normalizeUvs: true,
    }).unwrap();
    expectOutwardWinding(refined);
    expect(refined.indices?.length ?? 0).toBeGreaterThan((coarse.indices?.length ?? 0) * 2);

    // Every triangle edge in the refined mesh is <= maxEdgeLength + epsilon.
    const pos = refined.attributes.position as Float32Array;
    const idx = refined.indices as Uint32Array;
    for (let t = 0; t < idx.length; t += 3) {
      const tri = [idx[t] as number, idx[t + 1] as number, idx[t + 2] as number] as const;
      for (let e = 0; e < 3; e++) {
        const a = tri[e] as number;
        const b = tri[(e + 1) % 3] as number;
        const len = Math.hypot(
          (pos[a * 3] as number) - (pos[b * 3] as number),
          (pos[a * 3 + 1] as number) - (pos[b * 3 + 1] as number),
        );
        expect(len).toBeLessThanOrEqual(0.2501);
      }
    }

    // Normalized UVs stay strictly inside [0, 1]^2.
    const uv = refined.attributes.uv as Float32Array;
    for (let i = 0; i < uv.length; i++) {
      expect(uv[i]).toBeGreaterThanOrEqual(-1e-6);
      expect(uv[i]).toBeLessThanOrEqual(1 + 1e-6);
    }

    // Smoothly bendable into 3D via displaceGeometry and accepts { position, rotation, scale } TRS directly.
    const bent = displaceGeometry(refined, (p) => [
      p[0],
      p[1],
      0.15 * Math.sin((p[1] / 1.2) * Math.PI) - 0.08 * Math.abs(p[0]),
    ]).unwrap();
    const placed = transformGeometry(bent, {
      position: [1, 2, 3],
      rotation: [0, 0, 0, 1],
      scale: 0.5,
    }).unwrap();
    expect(placed.aabb[0]).toBeGreaterThan(0.7);
    expect(placed.aabb[1]).toBeCloseTo(2, 4);
    expect(placed.aabb[5]).toBeGreaterThan(3.02);
    expect(transformGeometry(bent, { pos: [0, 0, 0], position: [1, 0, 0] }).ok).toBe(false);
    expect(transformGeometry(bent, { quat: [0, 0, 0, 1], rotation: [0, 0, 0, 1] }).ok).toBe(false);
  });
});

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
      createRoundedBoxGeometry(1.5, 1.0, 1.0, 0.15, 3).unwrap(),
      createSphereGeometry(1, 16, 12).unwrap(),
      createSweepGeometry(
        [
          [0, 0, 0],
          [0, 1, 0],
          [0.3, 2, 0],
        ],
        0.2,
        12,
      ).unwrap(),
      createExtrusionGeometry(
        createShape2D()
          .absarc(0, 0, 0.8, 0, Math.PI * 2)
          .getPoints(16),
        1,
      ).unwrap(),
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

describe('createSweepGeometry crossSectionScale and world-length UVs', () => {
  it('supports flattened elliptical cross-sections and isotropic world-length UVs', () => {
    const path: Vec3Point[] = [
      [0, 0, 0],
      [0, 5, 0],
      [0, 10, 0],
    ];
    const root = createSweepGeometry(path, 0.5, 24, {
      crossSectionScale: [1.0, 0.55],
      uvMode: 'world-length',
      uvScale: 0.5,
    }).unwrap();
    expectOutwardWinding(root);
    expect(weldedEdgeCensus(root)).toEqual({
      boundary: 0,
      nonManifold: 0,
      consistentlyOriented: true,
    });

    // Flattened cross-section has major radius 0.5 and minor radius 0.275.
    const aabb = root.aabb as Float32Array;
    const extentX = (aabb[3] as number) - (aabb[0] as number);
    const extentZ = (aabb[5] as number) - (aabb[2] as number);
    expect(Math.max(extentX, extentZ)).toBeCloseTo(1.0, 3);
    expect(Math.min(extentX, extentZ)).toBeCloseTo(0.55, 3);

    // World-length v spans totalLength * uvScale = 10 * 0.5 = 5.0 (no stretching).
    const uv = root.attributes.uv as Float32Array;
    let maxU = 0;
    let maxV = 0;
    // Check tube ring vertices (first 3 * 25 vertices before caps).
    for (let v = 0; v < 3 * 25; v++) {
      maxU = Math.max(maxU, uv[v * 2] as number);
      maxV = Math.max(maxV, uv[v * 2 + 1] as number);
    }
    expect(maxV).toBeCloseTo(5.0, 3);
    expect(maxU).toBeGreaterThan(1.1);
    expect(maxU).toBeLessThan(1.5);

    expect(createSweepGeometry(path, 0.5, 12, { crossSectionScale: [1, 0] }).ok).toBe(false);
    expect(createSweepGeometry(path, 0.5, 12, { uvScale: 0 }).ok).toBe(false);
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
