import { readFileSync } from 'node:fs';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  createRustEditMesh,
  createRustPartSetFromMesh,
  createRustPartSetFromSoups,
  initModelingKernelWasmSync,
  modelingKernelWasmUrl,
  RUST_IDENTITY_AFFINE,
  type RustAffine,
  type RustBakeFullParams,
  type RustBakeSurfaceInput,
  type RustEditMesh,
  rustBakeBaseRaysFull,
  rustBakeDisposeFull,
  rustBakePrepareFull,
  rustBakeRasterActiveFull,
  rustBakeSolidOcclusionBvhFull,
  rustFxemBooleanJob,
  rustFxemCavityFault,
  rustFxemRemeshJob,
  rustFxemSkinBindJob,
  rustFxemSubdivideJob,
  rustFxemVoxelJob,
  rustLineField,
  rustMeshDecodeFxem,
  rustMeshEncodeFxem,
  rustMeshExport,
  rustMeshLowpolyFull,
  rustMeshShutLines,
  rustMeshSurfaceDeviation,
  rustMeshValidateContacts,
  rustMeshWatertight,
  rustQuadCrossField,
  rustQuadFeatureDeviation,
  rustQuadFeatureDeviationGroups,
  rustQuadIntegerFlow,
  rustQuadMinCostFlow,
  rustQuadQualityOf,
  rustQuadRemesh,
  rustRegion2dExec,
  rustSoupSurfaceDeviation,
  rustUvChannelIslandsCompact,
  rustUvOrientation2d,
} from '../index';

beforeAll(() => {
  initModelingKernelWasmSync(readFileSync(modelingKernelWasmUrl()));
});

// ---- Geometry & Codec Helpers -----------------------------------------------

function translateAffine(dx: number, dy: number, dz: number): RustAffine {
  return [1, 0, 0, dx, 0, 1, 0, dy, 0, 0, 1, dz];
}

function makeIcosahedron(): { positions: Float64Array; triangles: Uint32Array } {
  const phi = (1 + Math.sqrt(5)) / 2;
  const raw: [number, number, number][] = [
    [-1, phi, 0],
    [1, phi, 0],
    [-1, -phi, 0],
    [1, -phi, 0],
    [0, -1, phi],
    [0, 1, phi],
    [0, -1, -phi],
    [0, 1, -phi],
    [phi, 0, -1],
    [phi, 0, 1],
    [-phi, 0, -1],
    [-phi, 0, 1],
  ];
  const positions = new Float64Array(raw.length * 3);
  for (let i = 0; i < raw.length; i++) {
    const [x, y, z] = raw[i] as [number, number, number];
    const len = Math.hypot(x, y, z);
    positions[i * 3] = x / len;
    positions[i * 3 + 1] = y / len;
    positions[i * 3 + 2] = z / len;
  }
  const triangles = new Uint32Array([
    0, 11, 5, 0, 5, 1, 0, 1, 7, 0, 7, 10, 0, 10, 11, 1, 5, 9, 5, 11, 4, 11, 10, 2, 10, 7, 6, 7, 1,
    8, 3, 9, 4, 3, 4, 2, 3, 2, 6, 3, 6, 8, 3, 8, 9, 4, 9, 5, 2, 4, 11, 6, 2, 10, 8, 6, 7, 9, 8, 1,
  ]);
  return { positions, triangles };
}

function makeTriangulatedGrid(nx: number, ny: number, step = 0.25) {
  const positions: number[] = [];
  for (let iy = 0; iy <= ny; iy++) {
    for (let ix = 0; ix <= nx; ix++) {
      positions.push(ix * step, iy * step, 0);
    }
  }
  const triangles: number[] = [];
  for (let iy = 0; iy < ny; iy++) {
    for (let ix = 0; ix < nx; ix++) {
      const a = iy * (nx + 1) + ix;
      const b = a + 1;
      const c = (iy + 1) * (nx + 1) + ix + 1;
      const d = c - 1;
      triangles.push(a, b, c, a, c, d);
    }
  }
  return {
    positions: new Float64Array(positions),
    triangles: new Uint32Array(triangles),
  };
}

function makeTriangulatedPlaneEditMesh(nx: number, ny: number): RustEditMesh {
  const mesh = createRustEditMesh().unwrap();
  const verts: number[] = [];
  for (let iy = 0; iy <= ny; iy++) {
    for (let ix = 0; ix <= nx; ix++) {
      verts.push(mesh.addVertex(ix, iy, 0).unwrap());
    }
  }
  for (let iy = 0; iy < ny; iy++) {
    for (let ix = 0; ix < nx; ix++) {
      const a = verts[iy * (nx + 1) + ix] as number;
      const b = verts[iy * (nx + 1) + ix + 1] as number;
      const c = verts[(iy + 1) * (nx + 1) + ix + 1] as number;
      const d = verts[(iy + 1) * (nx + 1) + ix] as number;
      mesh.addFace([a, b, c], 0).unwrap();
      mesh.addFace([a, c, d], 0).unwrap();
    }
  }
  return mesh;
}

function makeBoxSoup(
  cx: number,
  cy: number,
  cz: number,
  sx: number,
  sy: number,
  sz: number,
): { pos: Float64Array; tris: Uint32Array } {
  const hx = sx * 0.5;
  const hy = sy * 0.5;
  const hz = sz * 0.5;
  const pos = new Float64Array([
    cx - hx,
    cy - hy,
    cz - hz,
    cx + hx,
    cy - hy,
    cz - hz,
    cx + hx,
    cy + hy,
    cz - hz,
    cx - hx,
    cy + hy,
    cz - hz,
    cx - hx,
    cy - hy,
    cz + hz,
    cx + hx,
    cy - hy,
    cz + hz,
    cx + hx,
    cy + hy,
    cz + hz,
    cx - hx,
    cy + hy,
    cz + hz,
  ]);
  const tris = new Uint32Array([
    0, 2, 1, 0, 3, 2, 4, 5, 6, 4, 6, 7, 0, 1, 5, 0, 5, 4, 2, 3, 7, 2, 7, 6, 0, 4, 7, 0, 7, 3, 1, 2,
    6, 1, 6, 5,
  ]);
  return { pos, tris };
}

function makeUvBoxMesh(
  size: readonly [number, number, number] = [1, 1, 1],
  center: readonly [number, number, number] = [0, 0, 0],
  segments: readonly [number, number, number] = [1, 1, 1],
): RustEditMesh {
  const mesh = createRustEditMesh().unwrap();
  mesh.box({ size, center, segments }).unwrap();
  const faceCount = mesh.counts().faceCount;
  const faces = Array.from({ length: faceCount }, (_, i) => i);
  mesh.projectUv(faces, { mode: 'box', axis: 'y', channel: 'uv0', scale: 1 }).unwrap();
  return mesh;
}

function allFaceIds(mesh: RustEditMesh): number[] {
  const count = mesh.counts().faceCount;
  return Array.from({ length: count }, (_, i) => i);
}

type Point2 = readonly [number, number];
type Shape2 = {
  readonly outer: readonly Point2[];
  readonly holes?: readonly (readonly Point2[])[];
};

function encodeRegion2d(shapes: readonly Shape2[]): Uint8Array {
  let count = 1;
  for (const s of shapes) {
    count += 1 + 1 + s.outer.length * 2;
    for (const h of s.holes ?? []) count += 1 + h.length * 2;
  }
  const buf = new ArrayBuffer(count * 8);
  const dv = new DataView(buf);
  let off = 0;
  const put = (v: number) => {
    dv.setFloat64(off, v, true);
    off += 8;
  };
  put(shapes.length);
  for (const s of shapes) {
    const holes = s.holes ?? [];
    put(1 + holes.length);
    put(s.outer.length);
    for (const [x, y] of s.outer) {
      put(x);
      put(y);
    }
    for (const h of holes) {
      put(h.length);
      for (const [x, y] of h) {
        put(x);
        put(y);
      }
    }
  }
  return new Uint8Array(buf);
}

function decodeRegion2d(bytes: Uint8Array): Shape2[] {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let off = 0;
  const next = () => {
    const v = dv.getFloat64(off, true);
    off += 8;
    return v;
  };
  const shapeCount = next();
  const shapes: Shape2[] = [];
  for (let s = 0; s < shapeCount; s++) {
    const ringCount = next();
    const rings: Point2[][] = [];
    for (let r = 0; r < ringCount; r++) {
      const n = next();
      const ring: Point2[] = [];
      for (let i = 0; i < n; i++) ring.push([next(), next()]);
      rings.push(ring);
    }
    shapes.push({ outer: rings[0] ?? [], holes: rings.slice(1) });
  }
  return shapes;
}

function signedArea2d(ring: readonly Point2[]): number {
  let sum = 0;
  for (let i = 0; i < ring.length; i++) {
    const a = ring[i] as Point2;
    const b = ring[(i + 1) % ring.length] as Point2;
    sum += a[0] * b[1] - b[0] * a[1];
  }
  return sum * 0.5;
}

function regionArea2d(shapes: readonly Shape2[]): number {
  let total = 0;
  for (const s of shapes) {
    total += signedArea2d(s.outer);
    for (const h of s.holes ?? []) total += signedArea2d(h);
  }
  return total;
}

function addShelledPanel(
  mesh: RustEditMesh,
  tagName: string,
  xLo: number,
  xHi: number,
  yLo: number,
  yHi: number,
  zTop: number,
  thickness: number,
): void {
  const rimRole = mesh.internRole('rim');
  const innerRole = mesh.internRole('inner');
  const zBot = zTop - thickness;
  const pts: [number, number, number][] = [
    [xLo, yLo, zTop],
    [xHi, yLo, zTop],
    [xHi, yHi, zTop],
    [xLo, yHi, zTop],
    [xLo, yLo, zBot],
    [xHi, yLo, zBot],
    [xHi, yHi, zBot],
    [xLo, yHi, zBot],
  ];
  const v = pts.map(([x, y, z]) => mesh.addVertex(x, y, z).unwrap());
  const [v0, v1, v2, v3, v4, v5, v6, v7] = v as [
    number,
    number,
    number,
    number,
    number,
    number,
    number,
    number,
  ];
  const fTop = mesh.addFace([v0, v1, v2, v3], 0).unwrap();
  const fBot = mesh.addFace([v4, v7, v6, v5], 0).unwrap();
  const fWalls = [
    mesh.addFace([v0, v4, v5, v1], 0).unwrap(),
    mesh.addFace([v1, v5, v6, v2], 0).unwrap(),
    mesh.addFace([v2, v6, v7, v3], 0).unwrap(),
    mesh.addFace([v3, v7, v4, v0], 0).unwrap(),
  ];
  const allPanelFaces = [fTop, fBot, ...fWalls];
  mesh.tagFaces(allPanelFaces, tagName).unwrap();
  const views = mesh.views();
  views.fRole[fBot] = innerRole;
  for (const fw of fWalls) {
    views.fRole[fw] = rimRole;
  }
  mesh.syncAfterExternalWrite();
}

function exportSurfaceInput(mesh: RustEditMesh): RustBakeSurfaceInput {
  const exp = rustMeshExport(
    mesh,
    JSON.stringify({
      normals: { mode: 'smooth' },
      checkTopology: false,
      compact: true,
      interleaved: false,
    }),
  ).unwrap();
  if (!exp.ok) throw new Error(`export failed: ${exp.error.message}`);
  const p = exp.packet;
  const indices = p.indices instanceof Uint32Array ? p.indices : Uint32Array.from(p.indices);
  const triCount = indices.length / 3;
  const triangleSlot = new Int32Array(triCount);
  for (let t = 0; t < triCount; t++) {
    const f = p.triangleFace[t] ?? 0;
    triangleSlot[t] = p.fMaterial[f] ?? 0;
  }
  return {
    position: p.position,
    normal: p.normal,
    tangent: p.tangent,
    uv: p.uvs.uv0 ?? new Float32Array((p.position.length / 3) * 2),
    indices,
    vertexCorner: p.vertexCorner,
    triangleSlot,
    triangleFace: p.triangleFace,
  };
}

function makeBakeParams(width: number, height: number): RustBakeFullParams {
  const defaultSlot = {
    baseColor: [0.8, 0.8, 0.8, 1] as const,
    roughness: 0.5,
    metallic: 0,
    emissive: [0, 0, 0] as const,
    materialId: [1, 0, 0] as const,
  };
  return {
    maps: ['normal', 'ao'],
    targetVertex: false,
    width,
    height,
    cage: { offset: 'auto', maxRay: 'auto' },
    direction: 'averaged',
    gutter: 2,
    protectMip: 0,
    samples: 1,
    filterBspline: false,
    rawCage: false,
    ao: {
      rays: 8,
      bias: 1e-4,
      distance: 'auto',
      scope: 'all',
      exclude: [],
      attenuation: 'linear',
      denoise: 0,
    },
    positionBounds: 'box',
    thickness: { rays: 8, distance: 'auto' },
    edgeWear: { range: [0, 1], noise: { scale: 1, amount: 0, seed: 0 } },
    cavity: { range: [0, 1] },
    resolvedSlots: [defaultSlot],
    fallbackSlot: defaultSlot,
  };
}

// =============================================================================
// 1. Quad & LineField (`quad.ts`)
// =============================================================================

describe('Phase 2B Quad & LineField C-ABI wrappers', () => {
  it('computes 4-RoSy cross field on an icosahedron satisfying Poincare-Hopf 4*chi, feature alignment, and rejects bad sharpDegrees', () => {
    const ico = makeIcosahedron();

    const unconstrained = rustQuadCrossField(ico, { constrain: false }).unwrap();
    expect(unconstrained.ok).toBe(true);
    if (!unconstrained.ok) return;
    const { field, report } = unconstrained.value;
    expect(field.site).toBe('face');
    expect(report.chi).toBe(2);
    expect(report.indexSum).toBe(8);
    expect(field.singularities.reduce((acc, s) => acc + s.index, 0)).toBe(4 * (report.chi ?? 0));
    expect(field.direction.length).toBe(field.mesh.triangles.length);
    expect(field.normal.length).toBe(field.mesh.triangles.length);

    // Feature-aligned cross field on a triangulated unit cube (sharp edges at 90 degrees).
    const boxMesh = makeBoxSoup(0, 0, 0, 1, 1, 1);
    const aligned = rustQuadCrossField(
      { positions: boxMesh.pos, triangles: boxMesh.tris },
      { sharpDegrees: 45, constrain: true },
    ).unwrap();
    expect(aligned.ok).toBe(true);
    if (aligned.ok) {
      expect(aligned.value.report.featureEdges).toBe(12);
      expect(aligned.value.report.constrainedTriangles).toBeGreaterThan(0);
      expect(aligned.value.report.featureAngleError.samples).toBeGreaterThan(0);
      expect(aligned.value.report.featureAngleError.max).toBeLessThan(1e-3);
    }

    // Domain error for invalid sharpDegrees.
    const bad = rustQuadCrossField(ico, { sharpDegrees: 200 }).unwrap();
    expect(bad.ok).toBe(false);
    if (!bad.ok) {
      expect(bad.error.code).toBe('model-invalid-argument');
      expect(bad.error.detail.reason).toBe('bad-sharp-degrees');
    }
  });

  it('solves integer min-cost flow for optimal, infeasible, and invalid problems', () => {
    // Optimal 4-node diamond: 0 -> 1 (cap 2, cost 1), 1 -> 3 (cap 2, cost 1), 0 -> 2 (cap 2, cost 5), 2 -> 3 (cap 2, cost 1).
    const optimal = rustQuadMinCostFlow({
      nodeCount: 4,
      from: [0, 1, 0, 2],
      to: [1, 3, 2, 3],
      capacity: [2, 2, 2, 2],
      cost: [1, 1, 5, 1],
      supply: [3, 0, 0, -3],
    }).unwrap();
    expect(optimal.ok).toBe(true);
    if (optimal.ok) {
      expect(optimal.value.feasible).toBe(true);
      expect(optimal.value.required).toBe(3);
      expect(optimal.value.shipped).toBe(3);
      expect(optimal.value.cost).toBe(2 * 2 + 1 * 6);
      expect(Array.from(optimal.value.flow)).toEqual([2, 2, 1, 1]);
    }

    // Infeasible problem: supply 5, max capacity 2.
    const infeasible = rustQuadMinCostFlow({
      nodeCount: 2,
      from: [0],
      to: [1],
      capacity: [2],
      cost: [1],
      supply: [5, -5],
    }).unwrap();
    expect(infeasible.ok).toBe(true);
    if (infeasible.ok) {
      expect(infeasible.value.feasible).toBe(false);
      expect(infeasible.value.shipped).toBe(2);
      expect(infeasible.value.required).toBe(5);
    }

    // Domain error: negative arc capacity caught in Rust.
    const badCap = rustQuadMinCostFlow({
      nodeCount: 2,
      from: [0],
      to: [1],
      capacity: [-1],
      cost: [1],
      supply: [1, -1],
    }).unwrap();
    expect(badCap.ok).toBe(false);
    if (!badCap.ok) {
      expect(badCap.error.code).toBe('model-invalid-argument');
      expect(badCap.error.detail.reason).toBe('flow-arc-capacity');
    }

    // Domain error: negative nodeCount caught before WASM.
    const badNodes = rustQuadMinCostFlow({
      nodeCount: -1,
      from: [],
      to: [],
      capacity: [],
      cost: [],
      supply: [],
    }).unwrap();
    expect(badNodes.ok).toBe(false);
    if (!badNodes.ok) {
      expect(badNodes.error.code).toBe('model-invalid-argument');
      expect(badNodes.error.detail.reason).toBe('flow-node-count');
    }
  });

  it('converges QuadriFlow integer flow to zero charge on a grid and preserves charge when flowDisabled', () => {
    const grid = makeTriangulatedGrid(4, 4, 0.25);
    const vc = grid.positions.length / 3;
    const scale = 0.1;
    const normal = new Float64Array(vc * 3);
    const direction = new Float64Array(vc * 3);
    const origin = new Float64Array(vc * 3);
    const vertexSource = new Uint32Array(vc);
    for (let v = 0; v < vc; v++) {
      normal[v * 3 + 2] = 1;
      direction[v * 3] = 1;
      vertexSource[v] = v;
      for (let axis = 0; axis < 3; axis++) {
        const coord = grid.positions[v * 3 + axis] ?? 0;
        const ripple = 0.041 * Math.sin(1.7 * v + axis);
        origin[v * 3 + axis] = Math.round(coord / scale) * scale + ripple;
      }
    }

    const fieldInput = {
      orientation: { site: 'vertex' as const, mesh: grid, normal, direction },
      scale,
      origin,
      vertexSource,
    };

    const disabled = rustQuadIntegerFlow(fieldInput, { flowDisabled: true }).unwrap();
    expect(disabled.ok).toBe(true);
    if (!disabled.ok) return;
    expect(disabled.value.report.flowDisabled).toBe(true);
    expect(disabled.value.report.initialChargeL1).toBeGreaterThan(0);
    expect(disabled.value.report.finalChargeL1).toBe(disabled.value.report.initialChargeL1);

    const solved = rustQuadIntegerFlow(fieldInput, {
      flowDisabled: false,
      maxCapacity: 32,
    }).unwrap();
    expect(solved.ok).toBe(true);
    if (!solved.ok) return;
    expect(solved.value.report.flowDisabled).toBe(false);
    expect(solved.value.report.boundaryEdges).toBeGreaterThan(0);
    expect(solved.value.report.finalChargeL1).toBe(0);
    expect(solved.value.report.finalSingularities).toBe(0);
    expect(solved.value.offsets.length).toBe(solved.value.report.edges);
  });

  it('pairs triangles into quads via rustQuadRemesh, measures rustQuadQualityOf, and verifies prototype-safe & unresolved rustQuadFeatureDeviation', () => {
    const src = makeTriangulatedPlaneEditMesh(2, 2);
    try {
      const faces = allFaceIds(src);
      expect(faces.length).toBe(8);

      const remeshOutcome = rustQuadRemesh(src, faces, {
        constraints: [
          {
            id: '__proto__',
            polyline: [
              [0, 0, 0],
              [2, 0, 0],
            ],
            tolerance: 1e-3,
          },
        ],
      }).unwrap();
      expect(remeshOutcome.ok).toBe(true);
      if (!remeshOutcome.ok) return;

      const { mesh: outMesh, provenance, report } = remeshOutcome.value;
      try {
        expect(outMesh.counts().faceCount).toBe(4);
        expect(report.quality.quadRatio).toBeCloseTo(1, 6);
        expect(report.quality.nonQuadFaces).toBe(0);
        expect(report.residualTriangles).toBe(0);
        expect(provenance.length).toBe(4);
        expect(provenance.every((p) => p.kind === 'quad' && p.sources.length === 2)).toBe(true);

        // Prototype-safe map for "__proto__" and empty unresolved list.
        expect(Object.getPrototypeOf(report.featureDeviation.byConstraint)).toBeNull();
        expect(report.featureDeviation.byConstraint.__proto__).toBeCloseTo(0, 6);
        expect(report.unresolvedFeatures).toEqual([]);

        // Off-surface constraint returns structured model-partial domain outcome.
        const partialOutcome = rustQuadRemesh(src, faces, {
          constraints: [
            {
              id: 'missing',
              polyline: [
                [10, 10, 10],
                [12, 10, 10],
              ],
              tolerance: 1e-4,
            },
          ],
        }).unwrap();
        expect(partialOutcome.ok).toBe(false);
        if (!partialOutcome.ok) {
          expect(partialOutcome.error.code).toBe('model-partial');
          expect(partialOutcome.error.detail.unresolvedFeatures).toEqual(['missing']);
        }

        // Direct rustQuadQualityOf on the resulting quad mesh.
        const quality = rustQuadQualityOf(outMesh).unwrap();
        expect(quality.quadRatio).toBeCloseTo(1, 6);
        expect(quality.nonQuadFaces).toBe(0);
        expect(quality.scaledJacobian.min).toBeGreaterThan(0.99);
        expect(quality.scaledJacobian.mean).toBeGreaterThan(0.99);

        // Certified feature deviation with "__proto__" and unresolved depthLimit=0 far constraint.
        const dev = rustQuadFeatureDeviation(
          outMesh,
          [
            {
              id: '__proto__',
              polyline: [
                [0, 0, 0],
                [2, 0, 0],
              ],
              tolerance: 1e-3,
            },
            {
              id: 'unresolved-far',
              polyline: [
                [0, 0, 5],
                [2, 0, 5],
              ],
              tolerance: 1e-6,
            },
          ],
          { depthLimit: 0 },
        ).unwrap();
        expect(Object.getPrototypeOf(dev.byConstraint)).toBeNull();
        expect(dev.byConstraint.__proto__).toBeCloseTo(0, 6);
        expect(dev.unresolved).toContain('unresolved-far');
        expect(dev.byConstraint['unresolved-far']).toBe(Number.POSITIVE_INFINITY);
        expect(dev.max).toBe(Number.POSITIVE_INFINITY);

        // Segment-group variant on an exact edge.
        const devGroups = rustQuadFeatureDeviationGroups(outMesh, [
          {
            id: 'edge-top',
            segments: [
              [
                [0, 2, 0],
                [2, 2, 0],
              ],
            ],
            tolerance: 1e-3,
          },
        ]).unwrap();
        expect(devGroups.unresolved).toEqual([]);
        expect(devGroups.max).toBeCloseTo(0, 6);
        expect(devGroups.byConstraint['edge-top']).toBeCloseTo(0, 6);
      } finally {
        outMesh.dispose();
      }
    } finally {
      src.dispose();
    }
  });

  it('solves a smooth 2-RoSy tangent line field on a planar grid with near-zero roughness', () => {
    const grid = makeTriangulatedGrid(3, 3, 0.5);
    const triI32 = Int32Array.from(grid.triangles);
    // Constrain bottom horizontal edges along +X: (0,1), (1,2), (2,3).
    const res = rustLineField(grid.positions, triI32, {
      constraints: [
        [0, 1],
        [1, 2],
        [2, 3],
      ],
      iterations: 40,
    }).unwrap();

    const vc = grid.positions.length / 3;
    expect(res.field.length).toBe(vc * 3);
    expect(res.normals.length).toBe(vc * 3);
    expect(res.constrained).toBeGreaterThanOrEqual(4);
    expect(res.roughness).toBeLessThan(1e-4);

    for (let v = 0; v < vc; v++) {
      const fx = res.field[v * 3] ?? 0;
      const fy = res.field[v * 3 + 1] ?? 0;
      const fz = res.field[v * 3 + 2] ?? 0;
      const nx = res.normals[v * 3] ?? 0;
      const ny = res.normals[v * 3 + 1] ?? 0;
      const nz = res.normals[v * 3 + 2] ?? 0;
      expect(Math.hypot(fx, fy, fz)).toBeCloseTo(1, 5);
      expect(Math.abs(nz)).toBeCloseTo(1, 5);
      expect(Math.abs(fx * nx + fy * ny + fz * nz)).toBeLessThan(1e-5);
      expect(Math.abs(fx)).toBeGreaterThan(0.99);
    }
  });
});

// =============================================================================
// 2. Compute Jobs (`compute-jobs.ts`)
// =============================================================================

describe('Phase 2B Compute Jobs C-ABI wrappers', () => {
  it('executes rustRegion2dExec for union, difference, offset, and stroke with provenance and f64 round-trip', () => {
    const sqA = encodeRegion2d([
      {
        outer: [
          [0, 0],
          [2, 0],
          [2, 2],
          [0, 2],
        ],
      },
    ]);
    const sqB = encodeRegion2d([
      {
        outer: [
          [1, 0],
          [3, 0],
          [3, 2],
          [1, 2],
        ],
      },
    ]);

    const u = rustRegion2dExec([sqA, sqB], { operation: 'union', tolerance: 1e-6 }).unwrap();
    expect(u.ok).toBe(true);
    if (u.ok) {
      const shapes = decodeRegion2d(u.value.outputBytes);
      expect(shapes.length).toBe(1);
      expect(regionArea2d(shapes)).toBeCloseTo(6, 5);
      expect(u.value.provenance.length).toBe(1);
      expect(u.value.provenance[0]?.operand.length).toBe(shapes[0]?.outer.length);
      expect(u.value.metrics.shapes).toBe(1);
    }

    const d = rustRegion2dExec([sqA, sqB], { operation: 'difference', tolerance: 1e-6 }).unwrap();
    expect(d.ok).toBe(true);
    if (d.ok) {
      const shapes = decodeRegion2d(d.value.outputBytes);
      expect(shapes.length).toBe(1);
      expect(regionArea2d(shapes)).toBeCloseTo(2, 5);
      expect(d.value.provenance.length).toBe(1);
    }

    const o = rustRegion2dExec([sqA], {
      operation: 'offset',
      delta: 0.5,
      join: 'miter',
      miterLimit: 4,
      tolerance: 1e-6,
    }).unwrap();
    expect(o.ok).toBe(true);
    if (o.ok) {
      const shapes = decodeRegion2d(o.value.outputBytes);
      expect(shapes.length).toBe(1);
      // 2x2 square offset outward by 0.5 with miter join -> 3x3 square (area = 9).
      expect(regionArea2d(shapes)).toBeCloseTo(9, 4);
      expect(o.value.provenance.length).toBe(1);
    }

    const line = encodeRegion2d([
      {
        outer: [
          [0, 0],
          [2, 0],
        ],
      },
    ]);
    const s = rustRegion2dExec([line], {
      operation: 'stroke',
      delta: 0.25,
      cap: 'butt',
      tolerance: 1e-6,
    }).unwrap();
    expect(s.ok).toBe(true);
    if (s.ok) {
      const shapes = decodeRegion2d(s.value.outputBytes);
      expect(shapes.length).toBe(1);
      // Length 2, half-width 0.25 -> 2 * 0.5 = area 1.0.
      expect(regionArea2d(shapes)).toBeCloseTo(1, 4);
      expect(s.value.provenance.length).toBe(1);
    }
  });

  it('computes compact UV seam islands and 2D UV orientation on a UV-projected box', () => {
    const box = makeUvBoxMesh();
    try {
      const islands = rustUvChannelIslandsCompact(box, 0).unwrap();
      expect(islands.ok).toBe(true);
      if (islands.ok) {
        expect(islands.value.faceCount).toBe(6);
        expect(islands.value.islandCount).toBeGreaterThanOrEqual(1);
        expect(islands.value.faceIsland.length).toBe(6);
        expect(islands.value.islandUvBounds.length).toBe(islands.value.islandCount * 4);
        const totalFaces = islands.value.islandFaceCounts.reduce((a, b) => a + b, 0);
        expect(totalFaces).toBe(6);
        expect(islands.value.boundaryOffsets.length).toBe(islands.value.islandCount + 1);
      }
    } finally {
      box.dispose();
    }

    // Elongated rectangle rotated 45 degrees in UV space.
    const c = Math.SQRT1_2;
    const baseRect: readonly (readonly [number, number])[] = [
      [0, 0],
      [4, 0],
      [4, 1],
      [0, 1],
    ];
    const rectPts = baseRect.flatMap(([x, y]) => [x * c - y * c, x * c + y * c]);
    const ori = rustUvOrientation2d(rectPts).unwrap();
    expect(Math.hypot(ori.dx, ori.dy)).toBeCloseTo(1, 6);
    expect(Math.abs(ori.dx)).toBeCloseTo(Math.SQRT1_2, 4);
    expect(Math.abs(ori.dy)).toBeCloseTo(Math.SQRT1_2, 4);
    expect(Number.isFinite(ori.angle)).toBe(true);
  });

  it('round-trips FXEM-direct boolean, cavityFault, remesh, subdivide, skinBind, and voxel jobs', () => {
    const boxA = makeUvBoxMesh([1, 1, 1], [0, 0, 0]);
    const boxB = makeUvBoxMesh([1, 1, 1], [0.5, 0, 0]);
    const denseBox = makeUvBoxMesh([1, 1, 1], [0, 0, 0], [2, 2, 2]);
    const dst = createRustEditMesh().unwrap();
    try {
      const fxemA = rustMeshEncodeFxem(boxA).unwrap();
      const fxemB = rustMeshEncodeFxem(boxB).unwrap();
      const fxemDense = rustMeshEncodeFxem(denseBox).unwrap();

      // 1. Boolean union + cavity fault check
      const cavity = rustFxemCavityFault(fxemA, 1e-6).unwrap();
      expect(cavity.ok).toBe(true);
      if (cavity.ok) expect(cavity.value).toBeUndefined();

      const boolRes = rustFxemBooleanJob(fxemA, fxemB, {
        operation: 'union',
        tolerance: 1e-5,
      }).unwrap();
      expect(boolRes.ok).toBe(true);
      if (boolRes.ok) {
        expect(boolRes.value.status).toBe('ok');
        expect(boolRes.value.outputs.length).toBe(1);
        expect(boolRes.value.provenance.length).toBe(1);
        const firstOut = boolRes.value.outputs[0];
        expect(firstOut).toBeDefined();
        if (firstOut) {
          const decoded = rustMeshDecodeFxem(dst, firstOut).unwrap();
          expect(decoded.ok).toBe(true);
          expect(dst.counts().faceCount).toBeGreaterThan(6);
        }
      }

      // 2. Remesh (simplify)
      const remeshRes = rustFxemRemeshJob(fxemDense, {
        operation: 'simplify',
        targetFaces: 12,
      }).unwrap();
      expect(remeshRes.ok).toBe(true);
      if (remeshRes.ok) {
        expect(remeshRes.value.status).toBe('ok');
        expect(remeshRes.value.output.byteLength).toBeGreaterThan(0);
        const decoded = rustMeshDecodeFxem(dst, remeshRes.value.output).unwrap();
        expect(decoded.ok).toBe(true);
        expect(dst.counts().faceCount).toBeLessThanOrEqual(denseBox.counts().faceCount * 2);
        expect(remeshRes.value.faceProvenance.length).toBe(dst.counts().faceCount);
      }

      // 3. Subdivide (1 level simple on 6-face box -> 24 faces)
      const subRes = rustFxemSubdivideJob(fxemA, {
        levels: 1,
        scheme: 'simple',
        boundary: 'edge-and-corner',
      }).unwrap();
      expect(subRes.ok).toBe(true);
      if (subRes.ok) {
        expect(subRes.value.status).toBe('ok');
        const decoded = rustMeshDecodeFxem(dst, subRes.value.output).unwrap();
        expect(decoded.ok).toBe(true);
        expect(dst.counts().faceCount).toBe(24);
        expect(subRes.value.faceProvenance.length).toBe(24);
      }

      // 4. Skin bind (2 bones inside box)
      const skinRes = rustFxemSkinBindJob(fxemDense, {
        bones: [
          { root: [0, -0.4, 0], tips: [[0, 0, 0]] },
          { root: [0, 0, 0], tips: [[0, 0.4, 0]] },
        ],
        resolution: 12,
        stiffness: 1,
        smoothing: 2,
        smoothingStrength: 0.5,
        maxInfluences: 4,
        prune: 1e-3,
      }).unwrap();
      expect(skinRes.ok).toBe(true);
      if (skinRes.ok) {
        expect(skinRes.value.status).toBe('ok');
        const vc = denseBox.counts().vertexCount;
        // 4 joints (u16 -> 8 bytes/vertex) and 4 weights (f32 -> 16 bytes/vertex)
        expect(skinRes.value.jointsBytes.byteLength).toBe(vc * 8);
        expect(skinRes.value.weightsBytes.byteLength).toBe(vc * 16);
      }

      // 5. Voxel pipeline: FXEM -> FXSD ('sdf') -> FXEM ('mesh') plus direct FXEM -> FXEM ('offset')
      const sdfRes = rustFxemVoxelJob(fxemA, {
        operation: 'sdf',
        voxelSize: 0.2,
        band: 2,
        sign: 'winding',
      }).unwrap();
      expect(sdfRes.ok).toBe(true);
      if (sdfRes.ok) {
        expect(sdfRes.value.status).toBe('ok');
        expect(sdfRes.value.output.byteLength).toBeGreaterThan(0);
        expect(sdfRes.value.faceProvenance).toBeUndefined();

        const meshRes = rustFxemVoxelJob(
          sdfRes.value.output,
          {
            operation: 'mesh',
            voxelSize: 0.2,
            band: 2,
            sign: 'winding',
            sharp: true,
          },
          fxemA,
        ).unwrap();
        expect(meshRes.ok).toBe(true);
        if (meshRes.ok) {
          expect(meshRes.value.status).toBe('ok');
          const decoded = rustMeshDecodeFxem(dst, meshRes.value.output).unwrap();
          expect(decoded.ok).toBe(true);
          expect(dst.counts().faceCount).toBeGreaterThan(0);
          expect(meshRes.value.faceProvenance?.length).toBe(dst.counts().faceCount);
        }
      }

      const offRes = rustFxemVoxelJob(fxemA, {
        operation: 'offset',
        voxelSize: 0.2,
        band: 2,
        sign: 'winding',
        distance: 0.1,
      }).unwrap();
      expect(offRes.ok).toBe(true);
      if (offRes.ok) {
        expect(offRes.value.status).toBe('ok');
        const decoded = rustMeshDecodeFxem(dst, offRes.value.output).unwrap();
        expect(decoded.ok).toBe(true);
        expect(dst.counts().faceCount).toBeGreaterThan(0);
      }
    } finally {
      boxA.dispose();
      boxB.dispose();
      denseBox.dispose();
      dst.dispose();
    }
  });
});

// =============================================================================
// 3. Analysis & Lowpoly (`analysis.ts`)
// =============================================================================

describe('Phase 2B Analysis & Lowpoly C-ABI wrappers', () => {
  it('queries interference, distance, closestPoint, closestPair, and contact validation on PartSets', () => {
    // 1. Live EditMesh-backed PartSet with two tagged parts (touching / slightly overlapping at x = 0).
    const asm = createRustEditMesh().unwrap();
    try {
      const tagA = asm.internTag('partA', true);
      const tagB = asm.internTag('partB', true);
      asm.box({ size: [1, 1, 1], center: [-0.45, 0, 0], tag: tagA }).unwrap();
      asm.box({ size: [1, 1, 1], center: [0.45, 0, 0], tag: tagB }).unwrap();

      const ps = createRustPartSetFromMesh(asm, ['partA', 'partB']).unwrap();
      try {
        // Overlapping at identity pose (0.1 X overlap -> interior midpoint depth = 0.05).
        const overlapPose = ps.testPose([RUST_IDENTITY_AFFINE, RUST_IDENTITY_AFFINE]).unwrap();
        expect(overlapPose.pass).toBe(false);
        expect(overlapPose.confirmed).toBe(1);
        expect(overlapPose.pairs.length).toBe(1);
        expect(overlapPose.pairs[0]?.depth).toBeCloseTo(0.05, 3);

        // Separated by translating partB +0.5 along X (gap = 0.4).
        const sepPose = ps.testPose([RUST_IDENTITY_AFFINE, translateAffine(0.5, 0, 0)]).unwrap();
        expect(sepPose.pass).toBe(true);
        expect(sepPose.confirmed).toBe(0);

        const pairHit = ps
          .pairInterference(0, 1, RUST_IDENTITY_AFFINE, RUST_IDENTITY_AFFINE, { suggest: true })
          .unwrap();
        expect(pairHit).not.toBeNull();
        expect(pairHit?.status).toBe('confirmed');
        expect(pairHit?.suggestedMove).toBeDefined();

        const pairDist = ps
          .pairDistance(0, 1, RUST_IDENTITY_AFFINE, translateAffine(0.5, 0, 0), { limit: 1.0 })
          .unwrap();
        expect(pairDist).not.toBeNull();
        expect(pairDist?.distance).toBeCloseTo(0.4, 3);

        const cp = ps.closestPoint(0, [1.05, 0, 0]).unwrap();
        expect(cp).not.toBeNull();
        expect(cp?.point[0]).toBeCloseTo(0.05, 4);
        expect(cp?.distance).toBeCloseTo(1.0, 4);
      } finally {
        ps.dispose();
      }

      // Validate contacts on live EditMesh.
      const within = rustMeshValidateContacts(asm, [
        { parts: ['partA', 'partB'], kind: 'seat', tolerance: 0.2 },
      ]).unwrap();
      expect(within.exceeded).toBe(false);
      expect(within.entries[0]?.status).toBe('within');

      const exceeded = rustMeshValidateContacts(asm, [
        { parts: ['partA', 'partB'], kind: 'seat', tolerance: 0.01 },
      ]).unwrap();
      expect(exceeded.exceeded).toBe(true);
      expect(exceeded.entries[0]?.status).toBe('exceeded');
    } finally {
      asm.dispose();
    }

    // 2. Soup-backed PartSet for closestPair & separated distance.
    const soupA = makeBoxSoup(-1, 0, 0, 1, 1, 1);
    const soupB = makeBoxSoup(1, 0, 0, 1, 1, 1);
    const soupSet = createRustPartSetFromSoups([
      { name: 'left', closed: true, pos: soupA.pos, tris: soupA.tris },
      { name: 'right', closed: true, pos: soupB.pos, tris: soupB.tris },
    ]).unwrap();
    try {
      const pair = soupSet.closestPair(0, 1).unwrap();
      expect(pair).not.toBeNull();
      expect(pair?.distance).toBeCloseTo(1.0, 4);
      expect(pair?.onA[0]).toBeCloseTo(-0.5, 4);
      expect(pair?.onB[0]).toBeCloseTo(0.5, 4);
    } finally {
      soupSet.dispose();
    }
  });

  it('computes unsigned and signed surface deviation on both RustEditMesh handles and triangle soups', () => {
    const refMesh = makeUvBoxMesh([1, 1, 1]);
    const sameMesh = makeUvBoxMesh([1, 1, 1]);
    const biggerMesh = makeUvBoxMesh([1.2, 1.2, 1.2]);
    const smallerMesh = makeUvBoxMesh([0.8, 0.8, 0.8]);
    try {
      const zero = rustMeshSurfaceDeviation(refMesh, sameMesh).unwrap();
      expect(zero.distance.max).toBeLessThan(1e-6);
      expect(zero.signed.inside.max).toBeLessThan(1e-6);
      expect(zero.signed.outside.max).toBeLessThan(1e-6);

      const out = rustMeshSurfaceDeviation(refMesh, biggerMesh).unwrap();
      expect(out.distance.max).toBeGreaterThan(0.09);
      expect(out.signed.outside.max).toBeGreaterThan(0.09);
      expect(out.signed.inside.max).toBeLessThan(1e-5);

      const inside = rustMeshSurfaceDeviation(refMesh, smallerMesh).unwrap();
      expect(inside.distance.max).toBeGreaterThan(0.09);
      expect(inside.signed.inside.max).toBeGreaterThan(0.09);
      expect(inside.signed.outside.max).toBeLessThan(1e-5);
    } finally {
      refMesh.dispose();
      sameMesh.dispose();
      biggerMesh.dispose();
      smallerMesh.dispose();
    }

    const refSoup = makeBoxSoup(0, 0, 0, 1, 1, 1);
    const shiftedSoup = makeBoxSoup(0.2, 0, 0, 1, 1, 1);
    const soupSame = rustSoupSurfaceDeviation(refSoup, refSoup).unwrap();
    expect(soupSame.distance.max).toBeLessThan(1e-6);

    const soupShift = rustSoupSurfaceDeviation(refSoup, shiftedSoup).unwrap();
    expect(soupShift.distance.max).toBeCloseTo(0.2, 2);
    expect(soupShift.signed.outside.max).toBeGreaterThan(0.15);
    expect(soupShift.signed.inside.max).toBeGreaterThan(0.15);
  });

  it('measures shut-lines on two adjacent shelled panels and rejects invalid DTS tables', () => {
    const mesh = createRustEditMesh().unwrap();
    try {
      const gap = 0.0035;
      addShelledPanel(mesh, 'a', -0.3, -gap * 0.5, -0.2, 0.2, 0, 0.003);
      addShelledPanel(mesh, 'b', gap * 0.5, 0.3, -0.2, 0.2, 0, 0.003);

      const valid = rustMeshShutLines(mesh, {
        table: [{ id: 'seam-ab', parts: ['a', 'b'], zone: 'A' }],
      }).unwrap();
      expect(valid.ok).toBe(true);
      if (valid.ok) {
        expect(valid.value.rows.length).toBe(1);
        const row = valid.value.rows[0];
        expect(row).toBeDefined();
        if (row) {
          expect(row.id).toBe('seam-ab');
          expect(row.samples).toBeGreaterThan(0);
          expect(row.gap?.median).toBeCloseTo(gap, 3);
          expect(row.flush ?? 0).toBeLessThan(1e-3);
          expect(row.status).toBe('pass');
        }
        expect(valid.value.pass).toBe(true);
      }

      // Invalid DTS: duplicate row IDs.
      const invalid = rustMeshShutLines(mesh, {
        table: [
          { id: 'dup', parts: ['a', 'b'], zone: 'A' },
          { id: 'dup', parts: ['a', 'b'], zone: 'B' },
        ],
      }).unwrap();
      expect(invalid.ok).toBe(false);
      if (!invalid.ok) {
        expect(invalid.error.code).toBe('model-invalid-argument');
      }
    } finally {
      mesh.dispose();
    }
  });

  it('checks watertightness on closed vs open boxes and reference coverage via a second RustEditMesh', () => {
    const closedBox = makeUvBoxMesh([1, 1, 1]);
    const refBox = makeUvBoxMesh([1, 1, 1]);
    const openBox = makeUvBoxMesh([1, 1, 1]);
    try {
      // Closed box passes with no issues, and 100% coverage against identical reference mesh.
      const closedRes = rustMeshWatertight(
        closedBox,
        [],
        { reference: { tolerance: 0.02, spacing: 0.2 } },
        refBox,
      ).unwrap();
      expect(closedRes.ok).toBe(true);
      if (closedRes.ok) {
        expect(closedRes.value.report.chains.length).toBe(0);
        expect(closedRes.value.issues.filter((i) => i.severity === 'error')).toEqual([]);
        expect(closedRes.value.report.coverage).toBeDefined();
        expect(closedRes.value.report.coverage?.samples).toBeGreaterThan(0);
        expect(closedRes.value.report.coverage?.uncovered).toBeCloseTo(0, 4);
      }

      // Remove one face from openBox -> mesh-open error issue.
      openBox.removeFace(0);
      const openRes = rustMeshWatertight(openBox, []).unwrap();
      expect(openRes.ok).toBe(true);
      if (openRes.ok) {
        expect(openRes.value.report.chains.length).toBeGreaterThan(0);
        const openIssues = openRes.value.issues.filter(
          (i) => i.code === 'mesh-open' && i.severity === 'error',
        );
        expect(openIssues.length).toBeGreaterThan(0);
      }
    } finally {
      closedBox.dispose();
      refBox.dispose();
      openBox.dispose();
    }
  });

  it('runs rustMeshLowpolyFull in-place on a closed box and fails closed precondition on an open box', () => {
    const closedBox = makeUvBoxMesh([1, 1, 1], [0, 0, 0], [3, 3, 3]);
    const openBox = makeUvBoxMesh([1, 1, 1], [0, 0, 0], [2, 2, 2]);
    try {
      const beforeFaces = closedBox.counts().faceCount;
      expect(beforeFaces).toBe(54);

      const res = rustMeshLowpolyFull(closedBox, allFaceIds(closedBox), {
        targetFaces: 12,
        union: { mode: 'none' },
      }).unwrap();
      expect(res.ok).toBe(true);
      if (res.ok) {
        expect(closedBox.counts().faceCount).toBeLessThan(beforeFaces);
        expect(res.value.detail.tris).toBeGreaterThan(0);
        expect(res.value.detail.hausdorff).toBeLessThan(0.05);
        expect(Array.isArray(res.value.diagnostics)).toBe(true);
      }

      // Remove a face -> closed precondition failure.
      openBox.removeFace(0);
      const openFaces: number[] = [];
      const views = openBox.views();
      for (let f = 0; f < views.faceHighWater; f++) {
        if ((views.fHalf[f] ?? -1) >= 0) openFaces.push(f);
      }
      const openRes = rustMeshLowpolyFull(openBox, openFaces, {
        targetFaces: 12,
        union: { mode: 'none' },
      }).unwrap();
      expect(openRes.ok).toBe(false);
      if (!openRes.ok) {
        expect(openRes.error.code).toBe('model-precondition');
      }
    } finally {
      closedBox.dispose();
      openBox.dispose();
    }
  });
});

// =============================================================================
// 4. Bake GPU Helpers (`bake-jobs.ts`)
// =============================================================================

describe('Phase 2B Bake GPU Helpers C-ABI wrappers', () => {
  it('produces active raster texels, base rays, and solid occlusion BVH from a prepared FullBakeSession', () => {
    const baseMesh = makeUvBoxMesh([1, 1, 1]);
    const detailMesh = makeUvBoxMesh([1.02, 1.02, 1.02], [0, 0, 0], [2, 2, 2]);
    try {
      const baseFxem = rustMeshEncodeFxem(baseMesh).unwrap();
      const detailFxem = rustMeshEncodeFxem(detailMesh).unwrap();
      const baseSurface = exportSurfaceInput(baseMesh);
      const detailSurface = exportSurfaceInput(detailMesh);
      const width = 16;
      const height = 16;
      const params = makeBakeParams(width, height);

      const prep = rustBakePrepareFull(
        baseFxem,
        detailFxem,
        baseSurface,
        detailSurface,
        params,
      ).unwrap();
      expect(prep.ok).toBe(true);
      if (!prep.ok) return;

      const session = prep.value;
      try {
        // 1. Active texel rasterization
        const raster = rustBakeRasterActiveFull(session.handle).unwrap();
        expect(raster.ok).toBe(true);
        if (raster.ok) {
          expect(raster.value.activeCount).toBeGreaterThan(0);
          expect(raster.value.activeWords.length).toBe(raster.value.activeCount * 20);
          expect(raster.value.weight.length).toBe(width * height);
          expect(raster.value.island.length).toBe(width * height);
        }

        // 2. Base ray evaluation at barycentric triangle centroids
        const rays = rustBakeBaseRaysFull(session.handle, [
          { tri: 0, u: 1 / 3, v: 1 / 3 },
          { tri: 1, u: 0.25, v: 0.25 },
        ]).unwrap();
        expect(rays.ok).toBe(true);
        if (rays.ok) {
          expect(rays.value.length).toBe(2);
          for (const sample of rays.value) {
            expect(Math.hypot(...sample.nrm)).toBeCloseTo(1, 5);
            expect(Math.hypot(...sample.ray)).toBeCloseTo(1, 5);
            expect(Math.hypot(...sample.faceNormal)).toBeCloseTo(1, 5);
            expect(Math.abs(sample.hand)).toBeCloseTo(1, 5);
          }
        }

        // 3. Solid occlusion BVH packing
        const bvh = rustBakeSolidOcclusionBvhFull(session.handle).unwrap();
        expect(bvh.ok).toBe(true);
        if (bvh.ok) {
          expect(bvh.value.nodes.length).toBeGreaterThan(0);
          expect(bvh.value.triangles.length).toBeGreaterThan(0);
          expect(bvh.value.roots.length).toBeGreaterThan(0);
          expect(bvh.value.roots[0]).toBeGreaterThanOrEqual(0);
        }
      } finally {
        rustBakeDisposeFull(session.handle);
      }
    } finally {
      baseMesh.dispose();
      detailMesh.dispose();
    }
  });
});
