import { readFileSync } from 'node:fs';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  createRustEditMesh,
  initModelingKernelWasmSync,
  liveRustMeshCount,
  modelingKernelWasmUrl,
  type RustBakeFullParams,
  type RustBakeSurfaceInput,
  type RustBrepShape,
  type RustDrawingSegment2,
  type RustEditMesh,
  type RustNurbsSurface,
  type RustNurbsVec3,
  type RustSweepVec3,
  registerBakeSessionFinalizer,
  rustBakeAnalyticAttachMesh,
  rustBakeAnalyticSolveSamplesFull,
  rustBakeCagePlanFull,
  rustBakeCagePlanMeshes,
  rustBakeDisposeFull,
  rustBakePrepareFull,
  rustBakePrepareMeshes,
  rustBakeRowsFull,
  rustBrepBooleanSolids,
  rustBrepBuildBox,
  rustBrepBuildCylinder,
  rustBrepFieldQuads,
  rustBrepFieldQuadsToMesh,
  rustBrepLiveCount,
  rustBrepQuadrangulate,
  rustBrepQuadrangulateToMesh,
  rustBrepReleaseShape,
  rustBrepSelectFaces,
  rustBrepTessellateSampledFxem,
  rustBrepTessellateToMesh,
  rustDrawingChainSegments,
  rustDrawingEvenOddFill,
  rustDrawingEvenOddHatch,
  rustFfAppendSurface,
  rustFontGlyphId,
  rustFontGlyphInfo,
  rustFontGlyphRings,
  rustFontParse,
  rustFontRegion,
  rustFreeformAppendSurfaceMesh,
  rustFxemBooleanJob,
  rustFxemCavityFault,
  rustFxemRemeshJob,
  rustLoftPrepareRows,
  rustMeshBooleanJob,
  rustMeshCavityFault,
  rustMeshContactPairs,
  rustMeshDecodeFxem,
  rustMeshEdgeComponents,
  rustMeshEncodeFxem,
  rustMeshExport,
  rustMeshFaceContacts,
  rustMeshHandleContactPairs,
  rustMeshHandleEdgeComponents,
  rustMeshHandleFaceContacts,
  rustMeshRemeshJob,
  rustMeshVoxelJob,
  rustMeshWatertight,
  rustNurbsInterpolateGrid,
  rustSweepOverlapCheck,
  rustTexBoxBlur,
  rustTexCoverage,
  rustTexMipChain,
  rustTexNormalFromHeight,
  rustTexPackFloat32,
  rustTexR16Mips,
  rustTexStudioEnvF16,
  rustUvChartMesh,
  rustUvMeasureFull,
  rustUvMeasureMesh,
  rustUvPackMesh,
  rustUvSelfOverlapsFull,
  rustUvSelfOverlapsMesh,
  rustUvStraightenMesh,
  rustUvUnwrapMesh,
} from '../index';

beforeAll(() => {
  initModelingKernelWasmSync(readFileSync(modelingKernelWasmUrl()));
});

// ---- Shared Domain & Geometry Helpers ---------------------------------------

type DomainOutcome<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: { readonly code: string; readonly message?: string } };

function expectDomainOk<T>(outcome: DomainOutcome<T>): T {
  if (!outcome.ok) {
    throw new Error(
      `Expected domain ok, got [${outcome.error.code}]: ${outcome.error.message ?? ''}`,
    );
  }
  return outcome.value;
}

function makeSurfaceFromFn(
  x0: number,
  x1: number,
  y0: number,
  y1: number,
  nu: number,
  nv: number,
  zFn: (x: number, y: number) => number,
): RustNurbsSurface {
  const rows: RustNurbsVec3[][] = [];
  for (let i = 0; i < nu; i++) {
    const x = x0 + ((x1 - x0) * i) / (nu - 1);
    const row: RustNurbsVec3[] = [];
    for (let j = 0; j < nv; j++) {
      const y = y0 + ((y1 - y0) * j) / (nv - 1);
      row.push([x, y, zFn(x, y)]);
    }
    rows.push(row);
  }
  return expectDomainOk(
    rustNurbsInterpolateGrid(rows, { degreeU: 3, degreeV: 3, parametrization: 'uniform' }).unwrap(),
  );
}

function requireIndex<T>(items: readonly T[], index: number, label: string): T {
  const item = items[index];
  if (item === undefined) throw new Error(`Missing ${label} at index ${index}`);
  return item;
}

function isolateBrepFace(shape: RustBrepShape, faceIndex: number): RustBrepShape {
  const face = requireIndex(shape.faces, faceIndex, 'face');
  const usedLoops = new Map<number, number>();
  const usedCoedges = new Map<number, number>();
  const usedEdges = new Map<number, number>();
  const usedVertices = new Map<number, number>();
  const loops: RustBrepShape['loops'][number][] = [];
  const coedges: RustBrepShape['coedges'][number][] = [];
  const edges: RustBrepShape['edges'][number][] = [];
  const vertices: RustBrepShape['vertices'][number][] = [];
  const remapVertex = (v: number): number => {
    const existing = usedVertices.get(v);
    if (existing !== undefined) return existing;
    const id = vertices.length;
    usedVertices.set(v, id);
    vertices.push(requireIndex(shape.vertices, v, 'vertex'));
    return id;
  };
  const remapEdge = (e: number): number => {
    const existing = usedEdges.get(e);
    if (existing !== undefined) return existing;
    const id = edges.length;
    usedEdges.set(e, id);
    const src = requireIndex(shape.edges, e, 'edge');
    edges.push({ ...src, v0: remapVertex(src.v0), v1: remapVertex(src.v1) });
    return id;
  };
  const remapCoedge = (c: number): number => {
    const existing = usedCoedges.get(c);
    if (existing !== undefined) return existing;
    const id = coedges.length;
    usedCoedges.set(c, id);
    const src = requireIndex(shape.coedges, c, 'coedge');
    coedges.push({ ...src, edge: remapEdge(src.edge) });
    return id;
  };
  const faceLoops = face.loops.map((l) => {
    const id = loops.length;
    usedLoops.set(l, id);
    const src = requireIndex(shape.loops, l, 'loop');
    loops.push({ ...src, coedges: src.coedges.map(remapCoedge) });
    return id;
  });
  return {
    ...shape,
    vertices,
    edges,
    coedges,
    loops,
    faces: [{ ...face, loops: faceLoops }],
    shells: [{ faces: [0], closed: false }],
  };
}

function makeHoledPlateBrep(): RustBrepShape {
  const plate = expectDomainOk(rustBrepBuildBox({ size: [4, 4, 1], label: 'plate' }).unwrap());
  const hole = expectDomainOk(rustBrepBuildCylinder({ radius: 0.6, height: 2 }).unwrap());
  try {
    return expectDomainOk(rustBrepBooleanSolids(plate, hole, 'difference').unwrap());
  } finally {
    rustBrepReleaseShape(plate);
    rustBrepReleaseShape(hole);
  }
}

function makePlanarXzNurbsPatch(y: number): RustNurbsSurface {
  const points: RustNurbsVec3[][] = [];
  for (let i = 0; i < 4; i++) {
    const x = -1 + (2 * i) / 3;
    const row: RustNurbsVec3[] = [];
    for (let j = 0; j < 4; j++) {
      const z = 1 - (2 * j) / 3;
      row.push([x, y, z]);
    }
    points.push(row);
  }
  return {
    degreeU: 3,
    degreeV: 3,
    points,
    knotsU: [0, 0, 0, 0, 1, 1, 1, 1],
    knotsV: [0, 0, 0, 0, 1, 1, 1, 1],
  };
}

function collectFaceHalfEdges(mesh: RustEditMesh, face: number): number[] {
  const v = mesh.views();
  const start = v.fHalf[face] as number;
  const halves: number[] = [];
  let h = start;
  for (let guard = 0; guard < 16; guard++) {
    halves.push(h);
    h = v.hNext[h] as number;
    if (h === start) break;
  }
  return halves;
}

function makeTaggedAnalyticQuadMesh(y: number, tag: string): RustEditMesh {
  const mesh = createRustEditMesh().unwrap();
  const v0 = mesh.addVertex(-1, y, 1).unwrap();
  const v1 = mesh.addVertex(1, y, 1).unwrap();
  const v2 = mesh.addVertex(1, y, -1).unwrap();
  const v3 = mesh.addVertex(-1, y, -1).unwrap();
  const f = mesh.addFace([v0, v1, v2, v3], 0).unwrap();
  mesh.tagFaces([f], tag).unwrap();
  const halves = collectFaceHalfEdges(mesh, f);
  const uv0s: readonly (readonly [number, number])[] = [
    [0.125, 0.125],
    [0.875, 0.125],
    [0.875, 0.875],
    [0.125, 0.875],
  ];
  const uv1s: readonly (readonly [number, number])[] = [
    [0, 0],
    [1, 0],
    [1, 1],
    [0, 1],
  ];
  for (let i = 0; i < halves.length; i++) {
    mesh.setCorner('uv0', halves[i] as number, uv0s[i] as readonly [number, number]);
    mesh.setCorner('uv1', halves[i] as number, uv1s[i] as readonly [number, number]);
  }
  return mesh;
}

function exportBakeSurfaceInput(mesh: RustEditMesh): RustBakeSurfaceInput {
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
  return {
    position: p.position,
    normal: p.normal,
    tangent: p.tangent,
    uv: p.uvs.uv0 ?? new Float32Array((p.position.length / 3) * 2),
    indices,
    vertexCorner: p.vertexCorner,
    triangleSlot: new Int32Array(indices.length / 3),
    triangleFace: p.triangleFace,
  };
}

function makeAnalyticBakeParams(width: number, height: number): RustBakeFullParams {
  const slot = {
    baseColor: [1, 1, 1, 1] as const,
    roughness: 0.5,
    metallic: 0,
    emissive: [0, 0, 0] as const,
    materialId: [0.9, 0.12, 0.1] as const,
  };
  return {
    maps: ['normal', 'position', 'height'],
    targetVertex: false,
    width,
    height,
    cage: { offset: 0.5, maxRay: 1.0 },
    direction: 'averaged',
    gutter: 2,
    protectMip: 0,
    samples: 1,
    filterBspline: false,
    rawCage: false,
    ao: {
      rays: 8,
      bias: 0,
      distance: 1.0,
      scope: 'group',
      exclude: [],
      attenuation: 'linear',
      denoise: 0,
    },
    heightRange: [-0.5, 0.5],
    positionBounds: 'box',
    thickness: { rays: 8, distance: 'auto' },
    edgeWear: { range: [0, 1], noise: { scale: 1, amount: 0, seed: 0 } },
    cavity: { range: [0, 1] },
    resolvedSlots: [slot],
    fallbackSlot: slot,
  };
}

function makeBoxMesh(
  size: readonly [number, number, number],
  center: readonly [number, number, number],
): RustEditMesh {
  const mesh = createRustEditMesh().unwrap();
  mesh.box({ size, center }).unwrap();
  return mesh;
}

function makeTwoQuadUvMesh(overlapping: boolean): RustEditMesh {
  const mesh = createRustEditMesh().unwrap();
  const v0 = mesh.addVertex(0, 0, 0).unwrap();
  const v1 = mesh.addVertex(1, 0, 0).unwrap();
  const v2 = mesh.addVertex(1, 1, 0).unwrap();
  const v3 = mesh.addVertex(0, 1, 0).unwrap();
  const v4 = mesh.addVertex(2, 0, 0).unwrap();
  const v5 = mesh.addVertex(2, 1, 0).unwrap();
  const f0 = mesh.addFace([v0, v1, v2, v3], 0).unwrap();
  const f1 = mesh.addFace([v1, v4, v5, v2], 0).unwrap();
  const uvA: readonly (readonly [number, number])[] = [
    [0.05, 0.05],
    [0.5, 0.05],
    [0.5, 0.45],
    [0.05, 0.45],
  ];
  // Share UV coordinates on the seam edge (v1, v2) so both quads belong to the same UV island.
  // When overlapping is true, fold quad 1 back over quad 0 to produce intra-island self-overlaps.
  const uvB: readonly (readonly [number, number])[] = overlapping
    ? [
        [0.5, 0.05],
        [0.05, 0.05],
        [0.05, 0.45],
        [0.5, 0.45],
      ]
    : [
        [0.5, 0.05],
        [0.95, 0.05],
        [0.95, 0.45],
        [0.5, 0.45],
      ];
  const h0 = collectFaceHalfEdges(mesh, f0);
  const h1 = collectFaceHalfEdges(mesh, f1);
  for (let i = 0; i < 4; i++) {
    mesh.setCorner('uv0', h0[i] as number, uvA[i] as readonly [number, number]);
    mesh.setCorner('uv0', h1[i] as number, uvB[i] as readonly [number, number]);
  }
  return mesh;
}

function squareSegments(x0: number, y0: number, x1: number, y1: number): RustDrawingSegment2[] {
  return [
    [
      [x0, y0],
      [x1, y0],
    ],
    [
      [x1, y0],
      [x1, y1],
    ],
    [
      [x1, y1],
      [x0, y1],
    ],
    [
      [x0, y1],
      [x0, y0],
    ],
  ];
}

function totalTriangleArea2d(tris: readonly (readonly [number, number])[]): number {
  let area = 0;
  for (let i = 0; i < tris.length; i += 3) {
    const a = tris[i] as readonly [number, number];
    const b = tris[i + 1] as readonly [number, number];
    const c = tris[i + 2] as readonly [number, number];
    area += 0.5 * ((b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]));
  }
  return area;
}

function ringArea2d(ring: readonly (readonly [number, number])[]): number {
  let sum = 0;
  for (let i = 0; i < ring.length; i++) {
    const a = ring[i] as readonly [number, number];
    const b = ring[(i + 1) % ring.length] as readonly [number, number];
    sum += a[0] * b[1] - b[0] * a[1];
  }
  return sum / 2;
}

function makeSquareRing3d(cx: number, cy: number, z: number, half: number): RustSweepVec3[] {
  return [
    [cx - half, cy - half, z],
    [cx + half, cy - half, z],
    [cx + half, cy + half, z],
    [cx - half, cy + half, z],
  ];
}

// ---- Minimal Synthetic TrueType SFNT Builder --------------------------------

function pad4(n: number): number {
  return (n + 3) & ~3;
}

function writeBytes(size: number, write: (view: DataView) => void): Uint8Array {
  const out = new Uint8Array(size);
  write(new DataView(out.buffer));
  return out;
}

function buildSfnt(tables: Readonly<Record<string, Uint8Array>>): Uint8Array {
  const tags = Object.keys(tables).sort();
  const headerSize = 12 + tags.length * 16;
  let total = headerSize;
  for (const tag of tags) total += pad4((tables[tag] as Uint8Array).length);
  const out = new Uint8Array(total);
  const view = new DataView(out.buffer);
  view.setUint32(0, 0x00010000);
  view.setUint16(4, tags.length);
  let offset = headerSize;
  for (let i = 0; i < tags.length; i++) {
    const tag = tags[i] as string;
    const body = tables[tag] as Uint8Array;
    const base = 12 + i * 16;
    for (let k = 0; k < 4; k++) out[base + k] = tag.charCodeAt(k);
    view.setUint32(base + 8, offset);
    view.setUint32(base + 12, body.length);
    out.set(body, offset);
    offset += pad4(body.length);
  }
  return out;
}

function makeSyntheticGlyphs(pointMatch: boolean): Uint8Array[] {
  const square = writeBytes(34, (v) => {
    v.setInt16(0, 1);
    v.setInt16(2, 0);
    v.setInt16(4, 0);
    v.setInt16(6, 1000);
    v.setInt16(8, 1000);
    v.setUint16(10, 3);
    v.setUint16(12, 0);
    for (let i = 0; i < 4; i++) v.setUint8(14 + i, 1);
    // Clockwise square (0,0) -> (0,1000) -> (1000,1000) -> (1000,0): TrueType exterior fill contour.
    const dx = [0, 0, 1000, 0];
    const dy = [0, 1000, 0, -1000];
    for (let i = 0; i < 4; i++) {
      v.setInt16(18 + i * 2, dx[i] as number);
      v.setInt16(26 + i * 2, dy[i] as number);
    }
  });
  const composite = writeBytes(20, (v) => {
    v.setInt16(0, -1);
    v.setInt16(2, 100);
    v.setInt16(4, 200);
    v.setInt16(6, 600);
    v.setInt16(8, 700);
    v.setUint16(10, pointMatch ? 0x0001 | 0x8 : 0x0001 | 0x2 | 0x8);
    v.setUint16(12, 1);
    v.setInt16(14, 100);
    v.setInt16(16, 200);
    v.setInt16(18, 8192);
  });
  const selfRef = writeBytes(18, (v) => {
    v.setInt16(0, -1);
    v.setUint16(10, 0x0001 | 0x2);
    v.setUint16(12, 3);
  });
  return [new Uint8Array(0), square, composite, selfRef];
}

function makeSyntheticFont(
  options: { variable?: boolean; pointMatch?: boolean; vmtx?: boolean } = {},
): Uint8Array {
  const glyphs = makeSyntheticGlyphs(options.pointMatch === true);
  const glyfParts: number[] = [];
  const offsets: number[] = [];
  for (const g of glyphs) {
    offsets.push(glyfParts.length);
    for (const b of g) glyfParts.push(b);
    if (glyfParts.length % 2 !== 0) glyfParts.push(0);
  }
  offsets.push(glyfParts.length);

  const glyf = Uint8Array.from(glyfParts);
  const loca = writeBytes(offsets.length * 2, (v) => {
    for (let i = 0; i < offsets.length; i++) v.setUint16(i * 2, (offsets[i] as number) / 2);
  });
  const head = writeBytes(54, (v) => {
    v.setUint32(12, 0x5f0f3cf5);
    v.setUint16(18, 1000);
    v.setInt16(50, 0);
  });
  const maxp = writeBytes(6, (v) => {
    v.setUint32(0, 0x00005000);
    v.setUint16(4, glyphs.length);
  });
  const hhea = writeBytes(36, (v) => {
    v.setInt16(4, 800);
    v.setInt16(6, -200);
    v.setUint16(34, glyphs.length);
  });
  const hmtx = writeBytes(glyphs.length * 4, (v) => {
    for (let i = 0; i < glyphs.length; i++) v.setUint16(i * 4, 1000);
  });
  const cmap = writeBytes(44, (v) => {
    v.setUint16(2, 1);
    v.setUint16(4, 3);
    v.setUint16(6, 1);
    v.setUint32(8, 12);
    v.setUint16(12, 4);
    v.setUint16(14, 32);
    v.setUint16(18, 4);
    v.setUint16(26, 0x42);
    v.setUint16(28, 0xffff);
    v.setUint16(32, 0x41);
    v.setUint16(34, 0xffff);
    v.setUint16(36, (1 - 0x41) & 0xffff);
    v.setUint16(38, 1);
  });

  const tables: Record<string, Uint8Array> = { head, maxp, hhea, hmtx, loca, glyf, cmap };
  if (options.vmtx) {
    tables.vhea = writeBytes(36, (v) => {
      v.setUint16(34, glyphs.length);
    });
    tables.vmtx = writeBytes(glyphs.length * 4, (v) => {
      for (let i = 0; i < glyphs.length; i++) {
        v.setUint16(i * 4, 1000);
        v.setInt16(i * 4 + 2, 100);
      }
    });
  }
  if (options.variable) tables.fvar = new Uint8Array(16);
  return buildSfnt(tables);
}

// =============================================================================
// 1. P2 Freeform Direct-to-Mesh Tessellation (`freeform-tess.ts`)
// =============================================================================

describe('P2 Freeform Direct-to-Mesh Tessellation', () => {
  it('appends NURBS patches directly onto a live RustEditMesh matching FXEM parity', () => {
    const before = liveRustMeshCount();
    const domeA = makeSurfaceFromFn(0, 1, 0, 1, 5, 5, (x, y) => 0.1 * x * x + 0.05 * y);
    const domeB = makeSurfaceFromFn(1, 2, 0, 1, 5, 5, (x, y) => 0.1 * (2 - x) + 0.05 * y);
    const opts = {
      patches: [
        { name: 'patch_a', surface: domeA },
        { name: 'patch_b', surface: domeB },
      ],
      chord: 0.02,
      angle: 15,
    };

    const fxemRes = expectDomainOk(rustFfAppendSurface(undefined, opts).unwrap());
    const refMesh = createRustEditMesh().unwrap();
    const directMesh = createRustEditMesh().unwrap();
    try {
      expect(rustMeshDecodeFxem(refMesh, fxemRes.fxem).unwrap().ok).toBe(true);
      const directRes = expectDomainOk(rustFreeformAppendSurfaceMesh(directMesh, opts).unwrap());

      expect(directMesh.counts().faceCount).toBe(refMesh.counts().faceCount);
      expect(directMesh.counts().vertexCount).toBe(refMesh.counts().vertexCount);
      expect(directRes.counts).toEqual(fxemRes.counts);
      expect(directRes.names.tags.length).toBeGreaterThanOrEqual(0);

      // Appending a second patch onto the same live handle accumulates faces in-place.
      const faceBeforeSecond = directMesh.counts().faceCount;
      expectDomainOk(
        rustFreeformAppendSurfaceMesh(directMesh, {
          patches: [{ name: 'patch_c', surface: makePlanarXzNurbsPatch(0.5) }],
          chord: 0.05,
        }).unwrap(),
      );
      expect(directMesh.counts().faceCount).toBeGreaterThan(faceBeforeSecond);
    } finally {
      refMesh.dispose();
      directMesh.dispose();
    }

    const disposedRes = rustFreeformAppendSurfaceMesh(directMesh, opts);
    expect(disposedRes.ok).toBe(false);
    if (!disposedRes.ok) {
      expect(disposedRes.error.code).toBe('kernel-invalid-handle');
    }
    expect(liveRustMeshCount()).toBe(before);
  });
});

// =============================================================================
// 2. P2 B-Rep Direct-to-Mesh Tessellation & Quadrangulation (`brep-ops.ts`, `brep-quad.ts`)
// =============================================================================

describe('P2 B-Rep Direct-to-Mesh Tessellation & Quadrangulation', () => {
  it('tessellates a boolean B-Rep directly to a watertight RustEditMesh via rustBrepTessellateToMesh', () => {
    const beforeMeshes = liveRustMeshCount();
    const beforeBrep = rustBrepLiveCount().unwrap();
    const holed = makeHoledPlateBrep();
    try {
      const fxemSampled = expectDomainOk(
        rustBrepTessellateSampledFxem(holed, { angle: 0.25 }).unwrap(),
      );
      const direct = expectDomainOk(rustBrepTessellateToMesh(holed, { angle: 0.25 }).unwrap());
      const refMesh = createRustEditMesh().unwrap();
      try {
        expect(rustMeshDecodeFxem(refMesh, fxemSampled.fxem).unwrap().ok).toBe(true);
        expect(direct.mesh.counts().faceCount).toBe(refMesh.counts().faceCount);
        expect(direct.mesh.counts().vertexCount).toBe(refMesh.counts().vertexCount);
        expect(direct.owner.length).toBe(direct.mesh.counts().faceCount);
        expect(direct.samples.size).toBe(fxemSampled.samples.size);
        expect(direct.names.labels.length).toBeGreaterThanOrEqual(0);

        const wt = expectDomainOk(rustMeshWatertight(direct.mesh).unwrap());
        expect(wt.report.chains.length).toBe(0);
        expect(wt.issues.length).toBe(0);
      } finally {
        refMesh.dispose();
        direct.mesh.dispose();
      }
    } finally {
      rustBrepReleaseShape(holed);
    }
    expect(liveRustMeshCount()).toBe(beforeMeshes);
    expect(rustBrepLiveCount().unwrap()).toBe(beforeBrep);
  });

  it('quadrangulates a box and holed plate directly to RustEditMesh via rustBrepQuadrangulateToMesh', () => {
    const beforeMeshes = liveRustMeshCount();
    const beforeBrep = rustBrepLiveCount().unwrap();
    const box = expectDomainOk(rustBrepBuildBox({ size: [2, 2, 2], label: 'qbox' }).unwrap());
    const holed = makeHoledPlateBrep();
    try {
      const fxemBox = expectDomainOk(rustBrepQuadrangulate(box, { size: 0.5 }).unwrap());
      const directBox = expectDomainOk(rustBrepQuadrangulateToMesh(box, { size: 0.5 }).unwrap());
      try {
        expect(directBox.report).toEqual(fxemBox.report);
        expect(directBox.faceRanges).toEqual(fxemBox.faceRanges);
        expect(directBox.faceQuality).toEqual(fxemBox.faceQuality);
        expect(directBox.report.quads).toBeGreaterThanOrEqual(24);
        expect(directBox.report.triangles).toBe(0);
        expect(directBox.report.openEdges).toBe(0);
        expect(directBox.report.scaledJacobian.min).toBeGreaterThan(0.95);
        expect(directBox.mesh.counts().faceCount).toBe(directBox.report.quads);
      } finally {
        directBox.mesh.dispose();
      }

      const directHoled = expectDomainOk(
        rustBrepQuadrangulateToMesh(holed, { size: 0.4, isoQuadric: true }).unwrap(),
      );
      try {
        expect(directHoled.report.quads).toBeGreaterThan(0);
        expect(directHoled.faceQuality.length).toBeGreaterThan(0);
        expect(directHoled.report.openEdges).toBe(0);
        expect(directHoled.report.nonManifoldEdges).toBe(0);
        expect(directHoled.mesh.counts().faceCount).toBe(
          directHoled.report.quads + directHoled.report.triangles,
        );
      } finally {
        directHoled.mesh.dispose();
      }
    } finally {
      rustBrepReleaseShape(box);
      rustBrepReleaseShape(holed);
    }
    expect(liveRustMeshCount()).toBe(beforeMeshes);
    expect(rustBrepLiveCount().unwrap()).toBe(beforeBrep);
  });

  it('builds field-aligned trimmed face quads directly to RustEditMesh via rustBrepFieldQuadsToMesh', () => {
    const beforeMeshes = liveRustMeshCount();
    const beforeBrep = rustBrepLiveCount().unwrap();
    const holed = makeHoledPlateBrep();
    try {
      const topFaces = expectDomainOk(
        rustBrepSelectFaces(holed, { normal: { dir: [0, 0, 1], angle: 0.01 } }).unwrap(),
      );
      const topFace = topFaces[0] as number;
      const isolated = isolateBrepFace(holed, topFace);
      try {
        const fxemFq = expectDomainOk(
          rustBrepFieldQuads(isolated, 0, { spacing: 0.4, fallback: 'triangles' }).unwrap(),
        );
        const directFq = expectDomainOk(
          rustBrepFieldQuadsToMesh(isolated, 0, {
            spacing: 0.4,
            fallback: 'triangles',
          }).unwrap(),
        );
        try {
          expect(directFq.report.quads).toBe(fxemFq.report.quads);
          expect(directFq.report.triangles).toBe(fxemFq.report.triangles);
          expect(directFq.report.minSj).toBeGreaterThan(0);
          expect(directFq.rowQuadCount).toBe(fxemFq.rowQuadCount);
          expect(directFq.field.field.site).toBe('face');
          expect(directFq.mesh.counts().faceCount).toBe(
            directFq.report.quads + directFq.report.triangles,
          );
        } finally {
          directFq.mesh.dispose();
        }

        const badFace = rustBrepFieldQuadsToMesh(isolated, -1).unwrap();
        expect(badFace.ok).toBe(false);
        const badRows = rustBrepFieldQuadsToMesh(isolated, 0, { rows: 0 }).unwrap();
        expect(badRows.ok).toBe(false);
      } finally {
        rustBrepReleaseShape(isolated);
      }
    } finally {
      rustBrepReleaseShape(holed);
    }
    expect(liveRustMeshCount()).toBe(beforeMeshes);
    expect(rustBrepLiveCount().unwrap()).toBe(beforeBrep);
  });
});

// =============================================================================
// 3. P2 Mesh Intersect Direct-Handle Ops (`mesh-intersect.ts`)
// =============================================================================

describe('P2 Mesh Intersect Direct-Handle Ops', () => {
  it('computes edge components, face contacts, and contact pairs directly on RustEditMesh handles', () => {
    const before = liveRustMeshCount();
    const mesh = createRustEditMesh().unwrap();
    try {
      mesh.box({ size: [1, 1, 1], center: [0, 0, 0] }).unwrap();
      mesh.box({ size: [1, 1, 1], center: [0.5, 0.25, 0.25] }).unwrap();
      // Add a separate open quad as a 3rd open component.
      const v0 = mesh.addVertex(5, 0, 0).unwrap();
      const v1 = mesh.addVertex(6, 0, 0).unwrap();
      const v2 = mesh.addVertex(6, 1, 0).unwrap();
      const v3 = mesh.addVertex(5, 1, 0).unwrap();
      mesh.addFace([v0, v1, v2, v3], 0).unwrap();

      const fxem = rustMeshEncodeFxem(mesh).unwrap();
      const canonical = createRustEditMesh().unwrap();
      try {
        expect(rustMeshDecodeFxem(canonical, fxem).unwrap().ok).toBe(true);

        const compsHandle = rustMeshHandleEdgeComponents(mesh).unwrap();
        const compsFxem = rustMeshEdgeComponents(fxem).unwrap();
        expect(compsHandle.faces.length).toBe(3);
        expect(compsHandle.closed.filter(Boolean).length).toBe(2);
        expect(compsHandle.closed.filter((c) => !c).length).toBe(1);
        expect(compsHandle.of.size).toBe(compsFxem.of.size);

        const contactsHandle = rustMeshHandleFaceContacts(mesh, {
          tolerance: 1e-6,
          limit: 64,
        }).unwrap();
        const contactsCanon = rustMeshHandleFaceContacts(canonical, {
          tolerance: 1e-6,
          limit: 64,
        }).unwrap();
        const contactsFxem = rustMeshFaceContacts(fxem, { tolerance: 1e-6, limit: 64 }).unwrap();
        expect(contactsHandle.total).toBeGreaterThan(0);
        expect(contactsHandle.total).toBe(contactsFxem.total);
        expect(contactsCanon.contacts).toEqual(contactsFxem.contacts);
        expect(contactsHandle.contacts.some((c) => c.contact === 'cross')).toBe(true);

        const limited = rustMeshHandleFaceContacts(mesh, { tolerance: 1e-6, limit: 2 }).unwrap();
        expect(limited.contacts.length).toBeLessThanOrEqual(2);
        expect(limited.total).toBe(contactsHandle.total);

        const canonComps = rustMeshHandleEdgeComponents(canonical).unwrap();
        const firstBoxFaces = canonComps.faces[0] as number[];
        const pairsHandle = rustMeshHandleContactPairs(canonical, {
          faces: new Set(firstBoxFaces),
          tolerance: 1e-6,
        }).unwrap();
        const pairsFxem = rustMeshContactPairs(fxem, new Set(firstBoxFaces), 1e-6).unwrap();
        expect(pairsHandle.length).toBeGreaterThan(0);
        expect(pairsHandle).toEqual(pairsFxem);

        const rawBoxFaces = compsHandle.faces[0] as number[];
        const rawPairs = rustMeshHandleContactPairs(mesh, {
          faces: rawBoxFaces,
          tolerance: 1e-6,
        }).unwrap();
        expect(rawPairs.length).toBe(pairsHandle.length);

        const emptyPairs = rustMeshHandleContactPairs(mesh, { tolerance: 1e-6 }).unwrap();
        expect(emptyPairs).toEqual([]);
      } finally {
        canonical.dispose();
      }
    } finally {
      mesh.dispose();
    }

    expect(rustMeshHandleEdgeComponents(mesh).ok).toBe(false);
    expect(rustMeshHandleFaceContacts(mesh).ok).toBe(false);
    expect(rustMeshHandleContactPairs(mesh).ok).toBe(false);
    expect(liveRustMeshCount()).toBe(before);
  });
});

// =============================================================================
// 4. P2 Bake Jobs Direct-Handle Ops (`bake-jobs.ts`)
// =============================================================================

describe('P2 Bake Jobs Direct-Handle Ops', () => {
  it('plans cage, prepares session, and attaches analytic NURBS patches directly from RustEditMesh handles', () => {
    const before = liveRustMeshCount();
    const baseMesh = makeTaggedAnalyticQuadMesh(0.0, 'panel');
    const detailMesh = makeTaggedAnalyticQuadMesh(0.1, 'panel');
    try {
      const baseFxem = rustMeshEncodeFxem(baseMesh).unwrap();
      const detailFxem = rustMeshEncodeFxem(detailMesh).unwrap();
      const baseSurface = exportBakeSurfaceInput(baseMesh);
      const detailSurface = exportBakeSurfaceInput(detailMesh);
      const params = makeAnalyticBakeParams(16, 16);

      // 1. rustBakeCagePlanMeshes parity with FXEM path
      const planFxem = expectDomainOk(
        rustBakeCagePlanFull(baseFxem, detailFxem, baseSurface, detailSurface, params).unwrap(),
      );
      const planMeshes = expectDomainOk(
        rustBakeCagePlanMeshes(baseMesh, detailMesh, {
          baseSurface,
          detailSurface,
          params,
        }).unwrap(),
      );
      expect(planMeshes.diagonal).toBeCloseTo(planFxem.diagonal, 10);
      expect(planMeshes.detailTriangles).toBe(planFxem.detailTriangles);
      expect(planMeshes.uvReady).toBe(planFxem.uvReady);
      expect(planMeshes.groups.length).toBe(planFxem.groups.length);

      // 2. rustBakePrepareMeshes parity with FXEM path
      const prepFxem = expectDomainOk(
        rustBakePrepareFull(
          baseFxem,
          detailFxem,
          baseSurface,
          detailSurface,
          params,
          1_000_000,
        ).unwrap(),
      );
      const prepMeshes = expectDomainOk(
        rustBakePrepareMeshes(baseMesh, detailMesh, {
          baseSurface,
          detailSurface,
          params,
          budgetLimit: 1_000_000,
        }).unwrap(),
      );
      try {
        expect(prepMeshes.diagonal).toBeCloseTo(prepFxem.diagonal, 10);
        expect(prepMeshes.detailTriangles).toBe(prepFxem.detailTriangles);
        expect(prepMeshes.ids).toEqual(prepFxem.ids);
        expect(prepMeshes.groups.length).toBe(prepFxem.groups.length);

        // 3. rustBakeAnalyticAttachMesh verified attach + solve + bake rows
        const attachOk = expectDomainOk(
          rustBakeAnalyticAttachMesh(prepMeshes.handle, detailMesh, {
            domain: 'uv1',
            detailDomain: 'uv1',
            patches: [
              {
                name: 'panel',
                surface: makePlanarXzNurbsPatch(0.1),
                chord: 1e-3,
                angle: 12,
              },
            ],
            heightBits: 8,
            verify: 'sample',
            budgetLimit: 1_000_000,
          }).unwrap(),
        );
        expect(attachOk.mismatches.length).toBe(0);
        expect(attachOk.needRay).toBe(false);
        expect(attachOk.groups[0]?.analytic).toBe(true);

        const overrides = expectDomainOk(
          rustBakeAnalyticSolveSamplesFull(prepMeshes.handle, { kind: 'rows', rows: [0] }).unwrap(),
        );
        expect(overrides.length).toBe(144);
        expect(overrides[0]?.height).toBeCloseTo(0.1, 6);
        expect(overrides[0]?.normal[1]).toBeCloseTo(1, 6);

        const baked = expectDomainOk(
          rustBakeRowsFull(prepMeshes.handle, [0], {
            budgetLimit: 1_000_000,
            analyticEnabled: true,
            analyticNeedRay: false,
          }).unwrap(),
        );
        expect(baked.counts[5]).toBe(144);

        // Displaced patch deactivates the analytic group cleanly.
        const attachBad = expectDomainOk(
          rustBakeAnalyticAttachMesh(prepMeshes.handle, detailMesh, {
            domain: 'uv1',
            detailDomain: 'uv1',
            patches: [
              {
                name: 'panel',
                surface: makePlanarXzNurbsPatch(0.25),
                chord: 1e-3,
                angle: 12,
              },
            ],
            heightBits: 8,
            verify: 'sample',
            budgetLimit: 1_000_000,
          }).unwrap(),
        );
        expect(attachBad.groups[0]?.analytic).toBe(false);
      } finally {
        rustBakeDisposeFull(prepFxem.handle);
        rustBakeDisposeFull(prepMeshes.handle);
      }
    } finally {
      baseMesh.dispose();
      detailMesh.dispose();
    }

    const disposedPlan = rustBakeCagePlanMeshes(baseMesh, detailMesh, {
      baseSurface: undefined,
      detailSurface: {
        position: new Float32Array(0),
        normal: new Float32Array(0),
        tangent: new Float32Array(0),
        uv: new Float32Array(0),
        indices: new Uint32Array(0),
        vertexCorner: new Int32Array(0),
        triangleSlot: new Int32Array(0),
        triangleFace: new Int32Array(0),
      },
      params: makeAnalyticBakeParams(8, 8),
    });
    expect(disposedPlan.ok).toBe(false);
    const disposedAttach = rustBakeAnalyticAttachMesh(0n, detailMesh, {
      domain: 'uv1',
      detailDomain: 'uv1',
      patches: [],
      heightBits: 8,
      verify: 'off',
    });
    expect(disposedAttach.ok).toBe(false);
    expect(liveRustMeshCount()).toBe(before);
  });
});

// =============================================================================
// 5. P2 Compute Jobs Direct-Handle Ops (`compute-jobs.ts`)
// =============================================================================

describe('P2 Compute Jobs Direct-Handle Ops', () => {
  it('executes mesh boolean operations and cavity fault checks directly on RustEditMesh handles', () => {
    const before = liveRustMeshCount();
    const boxA = makeBoxMesh([2, 2, 2], [0, 0, 0]);
    const boxB = makeBoxMesh([2, 2, 2], [1, 0, 0]);
    const crossing = createRustEditMesh().unwrap();
    try {
      const fxemA = rustMeshEncodeFxem(boxA).unwrap();
      const fxemB = rustMeshEncodeFxem(boxB).unwrap();

      const diffFxem = expectDomainOk(
        rustFxemBooleanJob(fxemA, fxemB, { operation: 'difference', tolerance: 1e-6 }).unwrap(),
      );
      const diffDirect = expectDomainOk(
        rustMeshBooleanJob(boxA, boxB, { operation: 'difference', tolerance: 1e-6 }).unwrap(),
      );
      try {
        expect(diffDirect.status).toBe('ok');
        expect(diffDirect.outputs.length).toBe(diffFxem.outputs.length);
        expect(diffDirect.outputNames.length).toBe(diffDirect.outputs.length);
        expect(diffDirect.provenance.length).toBe(diffDirect.outputs.length);
        expect((diffDirect.outputs[0] as RustEditMesh).counts().faceCount).toBeGreaterThan(0);
      } finally {
        for (const out of diffDirect.outputs) out.dispose();
      }

      for (const op of ['union', 'intersection', 'split'] as const) {
        const res = expectDomainOk(
          rustMeshBooleanJob(boxA, boxB, { operation: op, tolerance: 1e-6 }).unwrap(),
        );
        try {
          expect(res.status).toBe('ok');
          expect(res.outputs.length).toBeGreaterThanOrEqual(1);
          for (const out of res.outputs) {
            expect(out.counts().faceCount).toBeGreaterThan(0);
          }
        } finally {
          for (const out of res.outputs) out.dispose();
        }
      }

      // Cavity fault: clean closed box has no fault.
      const cleanFault = expectDomainOk(rustMeshCavityFault(boxA, 1e-6).unwrap());
      expect(cleanFault).toBeUndefined();

      // Inverted closed shell with no enclosing outer solid triggers an orphan cavity fault.
      crossing.box({ size: [2, 2, 2], center: [0, 0, 0] }).unwrap();
      crossing.flipFaces([0, 1, 2, 3, 4, 5]).unwrap();
      const crossingFxem = rustMeshEncodeFxem(crossing).unwrap();
      const faultDirect = expectDomainOk(rustMeshCavityFault(crossing, 1e-6).unwrap());
      const faultFxem = expectDomainOk(rustFxemCavityFault(crossingFxem, 1e-6).unwrap());
      expect(faultDirect).toEqual(faultFxem);
      expect(faultDirect?.kind).toBe('orphan');
    } finally {
      boxA.dispose();
      boxB.dispose();
      crossing.dispose();
    }
    expect(liveRustMeshCount()).toBe(before);
  });

  it('executes direct-handle remesh and voxel jobs with zero leaked handles', () => {
    const before = liveRustMeshCount();
    const box = makeBoxMesh([2, 2, 2], [0, 0, 0]);
    try {
      box.subdivide([0, 1, 2, 3, 4, 5], { levels: 2, scheme: 'simple' }).unwrap();
      const boxFxem = rustMeshEncodeFxem(box).unwrap();

      const remeshFxem = expectDomainOk(
        rustFxemRemeshJob(boxFxem, { operation: 'simplify', targetFaces: 48 }).unwrap(),
      );
      const remeshDirect = expectDomainOk(
        rustMeshRemeshJob(box, { operation: 'simplify', targetFaces: 48 }).unwrap(),
      );
      try {
        expect(remeshDirect.status).toBe('ok');
        expect(remeshDirect.output.counts().faceCount).toBeGreaterThan(0);
        expect(remeshDirect.output.counts().faceCount).toBeLessThanOrEqual(box.counts().faceCount);
        expect(remeshDirect.faceProvenance.length).toBe(remeshFxem.faceProvenance.length);
        expect(remeshDirect.names.labels.length).toBeGreaterThanOrEqual(0);
      } finally {
        remeshDirect.output.dispose();
      }

      const isoDirect = expectDomainOk(
        rustMeshRemeshJob(box, {
          operation: 'isotropic',
          targetEdgeLength: 0.75,
          iterations: 2,
        }).unwrap(),
      );
      try {
        expect(isoDirect.status).toBe('ok');
        expect(isoDirect.output.counts().faceCount).toBeGreaterThan(0);
      } finally {
        isoDirect.output.dispose();
      }

      // Voxel pipeline: mesh -> SDF -> meshed surface, plus direct offset.
      const sdfRes = expectDomainOk(
        rustMeshVoxelJob(box, {
          operation: 'sdf',
          voxelSize: 0.25,
          band: 3,
          sign: 'winding',
        }).unwrap(),
      );
      expect(sdfRes.kind).toBe('sdf');
      if (sdfRes.kind !== 'sdf') return;
      expect(sdfRes.sdfBytes.byteLength).toBeGreaterThan(0);

      const meshedRes = expectDomainOk(
        rustMeshVoxelJob(
          undefined,
          { operation: 'mesh', voxelSize: 0.25, band: 3, sign: 'winding', iso: 0 },
          sdfRes.sdfBytes,
        ).unwrap(),
      );
      expect(meshedRes.kind).toBe('mesh');
      if (meshedRes.kind === 'mesh') {
        try {
          expect(meshedRes.output.counts().faceCount).toBeGreaterThan(0);
          expect(meshedRes.faceProvenance.length).toBeGreaterThan(0);
        } finally {
          meshedRes.output.dispose();
        }
      }

      const offsetRes = expectDomainOk(
        rustMeshVoxelJob(box, {
          operation: 'offset',
          voxelSize: 0.25,
          band: 3,
          sign: 'winding',
          distance: 0.1,
        }).unwrap(),
      );
      expect(offsetRes.kind).toBe('mesh');
      if (offsetRes.kind === 'mesh') {
        try {
          expect(offsetRes.output.counts().faceCount).toBeGreaterThan(0);
        } finally {
          offsetRes.output.dispose();
        }
      }
    } finally {
      box.dispose();
    }
    expect(liveRustMeshCount()).toBe(before);
  });
});

// =============================================================================
// 6. P2 UV Jobs Direct-Handle Ops (`uv-jobs.ts`)
// =============================================================================

describe('P2 UV Jobs Direct-Handle Ops', () => {
  it('measures UVs and detects UV self-overlaps directly on RustEditMesh handles matching FXEM parity', () => {
    const before = liveRustMeshCount();
    const clean = makeTwoQuadUvMesh(false);
    const overlap = makeTwoQuadUvMesh(true);
    try {
      const cleanFxem = rustMeshEncodeFxem(clean).unwrap();
      const overlapFxem = rustMeshEncodeFxem(overlap).unwrap();

      const measDirect = expectDomainOk(rustUvMeasureMesh(clean, 0).unwrap());
      const measFxem = expectDomainOk(rustUvMeasureFull(cleanFxem, 0).unwrap());
      expect(measDirect.flipped).toBe(0);
      expect(measDirect.zeroArea).toBe(0);
      expect(measDirect.stretchL2).toBeCloseTo(measFxem.stretchL2, 6);
      expect(measDirect.islands.length).toBe(measFxem.islands.length);

      const cleanOvDirect = expectDomainOk(rustUvSelfOverlapsMesh(clean, 0).unwrap());
      const cleanOvFxem = expectDomainOk(rustUvSelfOverlapsFull(cleanFxem, 0).unwrap());
      expect(cleanOvDirect.length).toBe(1);
      expect(cleanOvDirect.every((n) => n === 0)).toBe(true);
      expect(cleanOvDirect).toEqual(cleanOvFxem);

      const badOvDirect = expectDomainOk(rustUvSelfOverlapsMesh(overlap, 0).unwrap());
      const badOvFxem = expectDomainOk(rustUvSelfOverlapsFull(overlapFxem, 0).unwrap());
      expect(badOvDirect.some((n) => n > 0)).toBe(true);
      expect(badOvDirect).toEqual(badOvFxem);
    } finally {
      clean.dispose();
      overlap.dispose();
    }
    expect(liveRustMeshCount()).toBe(before);
  });

  it('runs the full direct-handle UV pipeline (chart -> unwrap -> straighten -> pack) on a live RustEditMesh', () => {
    const before = liveRustMeshCount();
    const box = makeBoxMesh([2, 1.5, 1], [0, 0, 0]);
    try {
      const charted = expectDomainOk(
        rustUvChartMesh(box, {
          maxCharts: 6,
          maxDistortion: 1.5,
          maxNormalDeviation: 60,
          applySeams: true,
        }).unwrap(),
      );
      expect(charted.charts.length).toBeGreaterThanOrEqual(2);
      expect(charted.faceChart.length).toBe(box.counts().faceCount);
      expect(charted.cuts.byteLength).toBeGreaterThan(0);

      const unwrapped = expectDomainOk(
        rustUvUnwrapMesh(box, {
          method: 'lscm',
          pins: 'boundary',
          tolerance: 1e-6,
          channelId: 0,
        }).unwrap(),
      );
      expect(unwrapped.cornerUvs.byteLength).toBeGreaterThan(0);
      expect(unwrapped.islands.length).toBeGreaterThanOrEqual(2);

      const measuredAfterUnwrap = expectDomainOk(rustUvMeasureMesh(box, 0).unwrap());
      expect(measuredAfterUnwrap.flipped).toBe(0);
      expect(Number.isFinite(measuredAfterUnwrap.stretchL2)).toBe(true);

      const straightened = expectDomainOk(
        rustUvStraightenMesh(box, {
          maxAngle: 35,
          maxStretch: 1.5,
        }).unwrap(),
      );
      expect(straightened.islands.length).toBeGreaterThanOrEqual(1);
      expect(straightened.cornerUvs.byteLength).toBeGreaterThan(0);

      const packed = expectDomainOk(
        rustUvPackMesh(box, {
          resolution: 256,
          padding: 2,
          rotate: true,
          normalize: true,
        }).unwrap(),
      );
      expect(packed.outputs.length).toBe(1);
      expect(packed.placements.length).toBeGreaterThanOrEqual(2);
      expect(packed.faceIsland.length).toBe(box.counts().faceCount);

      const overlapsAfterPack = expectDomainOk(rustUvSelfOverlapsMesh(box, 0).unwrap());
      expect(overlapsAfterPack.length).toBeGreaterThanOrEqual(2);
      expect(overlapsAfterPack.every((n) => n === 0)).toBe(true);
    } finally {
      box.dispose();
    }
    expect(liveRustMeshCount()).toBe(before);
  });
});

// =============================================================================
// 7. P3 Texture Ops (`texture-ops.ts`)
// =============================================================================

describe('P3 Texture Ops', () => {
  it('packs Float32 RGBA texels with linear, sRGB, normal, id modes and mips via rustTexPackFloat32', () => {
    const linear = new Float32Array([
      0, 0.5, 1, 1, 1, 0, 0.5, 0.5, 0.25, 0.75, 0.25, 1, 0.5, 0.5, 0.5, 1,
    ]);
    const packedNoMip = rustTexPackFloat32(2, 2, linear, {
      srgb: false,
      wantMips: false,
      content: 'color',
    }).unwrap();
    expect(packedNoMip.levelCount).toBe(1);
    expect(packedNoMip.data.byteLength).toBe(16);
    expect(packedNoMip.data[0]).toBe(0);
    expect(packedNoMip.data[1]).toBe(128);
    expect(packedNoMip.data[2]).toBe(255);
    expect(packedNoMip.data[3]).toBe(255);

    // sRGB with mips on 4x4 -> 3 levels: 16 + 4 + 1 = 21 texels = 84 bytes.
    const solid = new Float32Array(4 * 4 * 4);
    for (let i = 0; i < 16; i++) {
      solid[i * 4] = 0.21404114;
      solid[i * 4 + 1] = 0.5;
      solid[i * 4 + 2] = 0.0;
      solid[i * 4 + 3] = 0.5;
    }
    const packedSrgb = rustTexPackFloat32(4, 4, solid, {
      srgb: true,
      wantMips: true,
      content: 'color',
    }).unwrap();
    expect(packedSrgb.levelCount).toBe(3);
    expect(packedSrgb.data.byteLength).toBe(84);
    // ~0.214 linear encodes to ~0.5 sRGB (~127..128); alpha stays linear (~128).
    expect(Math.abs((packedSrgb.data[0] as number) - 127.5)).toBeLessThanOrEqual(1);
    expect(packedSrgb.data[3]).toBe(128);

    const packedNormal = rustTexPackFloat32(4, 4, solid, {
      wantMips: true,
      content: 'normal',
    }).unwrap();
    expect(packedNormal.levelCount).toBe(3);
    expect(packedNormal.data.byteLength).toBe(84);

    const packedId = rustTexPackFloat32(4, 4, solid, { wantMips: true, content: 'id' }).unwrap();
    expect(packedId.levelCount).toBe(3);
    expect(packedId.data.byteLength).toBe(84);
  });

  it('builds delivery mip chains for color, normal, ormh, and mask layouts via rustTexMipChain', () => {
    const level0 = new Uint8Array(4 * 4 * 4);
    for (let i = 0; i < 16; i++) {
      level0[i * 4] = 200;
      level0[i * 4 + 1] = 100;
      level0[i * 4 + 2] = 50;
      level0[i * 4 + 3] = i % 2 === 0 ? 255 : 0;
    }

    const colorChain = rustTexMipChain(4, 4, level0, { layout: 'color', srgb: true }).unwrap();
    expect(colorChain.sizes).toEqual([
      [4, 4],
      [2, 2],
      [1, 1],
    ]);
    expect(colorChain.levels.length).toBe(3);
    expect(colorChain.data.byteLength).toBe(84);

    // Normal map with alternating tilts along X.
    const normalL0 = new Uint8Array(4 * 4 * 4);
    for (let i = 0; i < 16; i++) {
      normalL0[i * 4] = i % 2 === 0 ? 200 : 56;
      normalL0[i * 4 + 1] = 128;
      normalL0[i * 4 + 2] = 220;
      normalL0[i * 4 + 3] = 255;
    }
    const normalChain = rustTexMipChain(4, 4, normalL0, { layout: 'normal' }).unwrap();
    expect(normalChain.levels.length).toBe(3);
    const mip1 = normalChain.levels[1] as Uint8Array;
    // Averaged tilted normals straighten toward +Z (x ~ 128, z ~ 255).
    expect(Math.abs((mip1[0] as number) - 128)).toBeLessThanOrEqual(2);
    expect(mip1[2] as number).toBeGreaterThan(240);

    // ORMH with varying normalLevel0 increases roughness at coarser mips (Toksvig).
    const ormhL0 = new Uint8Array(4 * 4 * 4);
    for (let i = 0; i < 16; i++) {
      ormhL0[i * 4] = 255;
      ormhL0[i * 4 + 1] = 51; // roughness ~0.2
      ormhL0[i * 4 + 2] = 0;
      ormhL0[i * 4 + 3] = 128;
    }
    const ormhChain = rustTexMipChain(4, 4, ormhL0, {
      layout: 'ormh',
      normalLevel0: normalL0,
    }).unwrap();
    expect(ormhChain.levels.length).toBe(3);
    expect((ormhChain.levels[1] as Uint8Array)[1] as number).toBeGreaterThan(51);

    const maskChain = rustTexMipChain(4, 4, level0, { layout: 'mask', alphaCutoff: 0.5 }).unwrap();
    expect(maskChain.levels.length).toBe(3);
    expect(maskChain.data.byteLength).toBe(84);
  });

  it('generates r16unorm mips, height-to-normal maps, and HDR studio env f16 textures', () => {
    const r16Vals = new Float32Array(16);
    r16Vals.fill(0.5);
    r16Vals[0] = 0.0;
    r16Vals[1] = 1.0;

    const r16NoMip = rustTexR16Mips(4, 4, r16Vals, false).unwrap();
    expect(r16NoMip.levelCount).toBe(1);
    expect(r16NoMip.data.byteLength).toBe(32);
    const r16View = new DataView(r16NoMip.data.buffer, r16NoMip.data.byteOffset);
    expect(r16View.getUint16(0, true)).toBe(0);
    expect(r16View.getUint16(2, true)).toBe(65535);

    const r16WithMip = rustTexR16Mips(4, 4, r16Vals, true).unwrap();
    expect(r16WithMip.levelCount).toBe(3);
    expect(r16WithMip.data.byteLength).toBe(42);

    const flatHeight = new Float64Array(16).fill(0.5);
    const flatNormal = rustTexNormalFromHeight(4, 4, flatHeight, 2.0, false).unwrap();
    expect(flatNormal.levelCount).toBe(1);
    expect(flatNormal.data.byteLength).toBe(64);
    expect(flatNormal.data[0]).toBe(128);
    expect(flatNormal.data[1]).toBe(128);
    expect(flatNormal.data[2]).toBe(255);

    const waveHeight = new Float64Array(64);
    for (let y = 0; y < 8; y++) {
      for (let x = 0; x < 8; x++) {
        waveHeight[y * 8 + x] = Math.sin((2 * Math.PI * x) / 8);
      }
    }
    const waveNormal = rustTexNormalFromHeight(8, 8, waveHeight, 2.0, true).unwrap();
    expect(waveNormal.levelCount).toBe(4);
    expect(waveNormal.data.some((v, idx) => idx % 4 === 0 && v !== 128)).toBe(true);

    const envA = rustTexStudioEnvF16({ width: 32 }).unwrap();
    const envB = rustTexStudioEnvF16({ width: 32 }).unwrap();
    const envBright = rustTexStudioEnvF16({
      width: 32,
      softbox: 12,
      wall: 0.6,
      floor: 0.2,
    }).unwrap();
    expect(envA.width).toBe(32);
    expect(envA.height).toBe(16);
    expect(envA.data.byteLength).toBe(32 * 16 * 8);
    expect(envA.data).toEqual(envB.data);
    expect(envA.data).not.toEqual(envBright.data);
  });

  it('rasterizes even-odd polygon coverage and runs separable box blur', () => {
    // Full square covering [0,1]x[0,1] -> all texels = 1.
    const fullCov = rustTexCoverage(8, 8, {
      ringOffsets: [0, 4],
      pointsXy: [0, 0, 1, 0, 1, 1, 0, 1],
      rect: [0, 0, 1, 1],
      supersample: 4,
    }).unwrap();
    expect(fullCov.length).toBe(64);
    for (let i = 0; i < fullCov.length; i++) {
      expect(fullCov[i]).toBeCloseTo(1, 5);
    }

    // Outer square [0,1]x[0,1] with centered hole [0.25,0.75]^2 -> center is 0, corners are 1.
    const holeCov = rustTexCoverage(8, 8, {
      ringOffsets: [0, 4, 8],
      pointsXy: [0, 0, 1, 0, 1, 1, 0, 1, 0.25, 0.25, 0.75, 0.25, 0.75, 0.75, 0.25, 0.75],
      rect: [0, 0, 1, 1],
      supersample: 4,
    }).unwrap();
    expect(holeCov[0]).toBeCloseTo(1, 5);
    expect(holeCov[3 * 8 + 3]).toBeCloseTo(0, 5);

    // Box blur: window=0 is rejected; window=1 is identity; window=3 spreads center impulse to 1/9.
    const impulse = new Float32Array(25);
    impulse[12] = 1;
    const badBlur = rustTexBoxBlur(5, 5, 0, impulse);
    expect(badBlur.ok).toBe(false);
    if (!badBlur.ok) expect(badBlur.error.code).toBe('kernel-invalid-value');

    const identity = rustTexBoxBlur(5, 5, 1, impulse).unwrap();
    expect(identity).toEqual(impulse);

    const blurred = rustTexBoxBlur(5, 5, 3, impulse).unwrap();
    expect(blurred[12]).toBeCloseTo(1 / 9, 5);
    expect(blurred[6]).toBeCloseTo(1 / 9, 5);
    expect(blurred[0]).toBeCloseTo(0, 6);
    let total = 0;
    for (let i = 0; i < blurred.length; i++) total += blurred[i] as number;
    expect(total).toBeCloseTo(1, 5);
  });
});

// =============================================================================
// 8. P3 Sweep & Drawing 2D Ops (`sweep-drawing-ops.ts`)
// =============================================================================

describe('P3 Sweep & Drawing 2D Ops', () => {
  it('checks sweep tube self-overlaps via rustSweepOverlapCheck', () => {
    const straight: RustSweepVec3[][] = [
      makeSquareRing3d(0, 0, 0, 0.2),
      makeSquareRing3d(0, 0, 1, 0.2),
      makeSquareRing3d(0, 0, 2, 0.2),
      makeSquareRing3d(0, 0, 3, 0.2),
    ];
    const cleanHit = rustSweepOverlapCheck(straight, {
      closed: false,
      tolerance: 1e-6,
      stationS: [0, 1, 2, 3],
      totalLength: 3,
      radius: 0.3,
    }).unwrap();
    expect(cleanHit).toBeNull();

    // Folded U-turn tube whose last span passes back through the first span.
    const folded: RustSweepVec3[][] = [
      makeSquareRing3d(0, 0, 0, 0.25),
      makeSquareRing3d(0, 0, 2, 0.25),
      makeSquareRing3d(0.6, 0, 2, 0.25),
      makeSquareRing3d(0.6, 0, 0.5, 0.25),
      makeSquareRing3d(-0.6, 0, 0.5, 0.25),
    ];
    const hit = rustSweepOverlapCheck(folded, {
      closed: false,
      tolerance: 1e-6,
      maxHits: 4,
    }).unwrap();
    expect(hit).not.toBeNull();
    expect(hit?.spans.length).toBeGreaterThan(0);
    expect(hit?.at.length).toBeGreaterThan(0);

    // Mismatched row lengths fail with kernel-invalid-value.
    const bad = rustSweepOverlapCheck([straight[0] as RustSweepVec3[], [[0, 0, 1]]], {
      closed: false,
      tolerance: 1e-6,
    });
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.error.code).toBe('kernel-invalid-value');
  });

  it('prepares loft rows for open and closed profiles via rustLoftPrepareRows', () => {
    const profiles: RustSweepVec3[][] = [
      makeSquareRing3d(0, 0, 0, 1.0),
      makeSquareRing3d(0, 0, 1, 0.8),
      makeSquareRing3d(0, 0, 2, 0.5),
    ];
    const open = expectDomainOk(
      rustLoftPrepareRows(profiles, {
        closed: false,
        caps: true,
        match: 'arclength',
        segments: 2,
        sharpAngle: 40,
        tolerance: 1e-6,
      }).unwrap(),
    );
    expect(open.rows.length).toBe(5);
    expect(open.rowOf.length).toBe(5);
    expect(open.closed).toBe(false);
    expect(open.caps).toBe(true);
    expect(open.u.length).toBe(5);
    expect(open.v.length).toBe(5);
    expect(open.turns.length).toBe(3);
    expect(open.sharpColumns.length).toBe(4);
    expect(open.startFrame.centroid[2]).toBeCloseTo(0, 6);
    expect(open.endFrame.centroid[2]).toBeCloseTo(2, 6);

    // Torus-like closed loft: 4 cross-sections oriented in radial planes around Z axis.
    const closedLoop: RustSweepVec3[][] = [0, Math.PI / 2, Math.PI, (3 * Math.PI) / 2].map(
      (theta) => {
        const c = Math.cos(theta);
        const s = Math.sin(theta);
        const r = 2.0;
        const h = 0.3;
        return [
          [(r - h) * c, (r - h) * s, -h],
          [(r + h) * c, (r + h) * s, -h],
          [(r + h) * c, (r + h) * s, h],
          [(r - h) * c, (r - h) * s, h],
        ];
      },
    );
    const closed = expectDomainOk(
      rustLoftPrepareRows(closedLoop, {
        closed: true,
        caps: false,
        match: 'index',
        segments: 1,
        tolerance: 1e-6,
      }).unwrap(),
    );
    expect(closed.closed).toBe(true);
    expect(closed.caps).toBe(false);
    expect(closed.rows.length).toBe(4);

    // Fewer than 2 profiles fails with a domain error.
    const invalid = rustLoftPrepareRows([profiles[0] as RustSweepVec3[]], {
      tolerance: 1e-6,
    }).unwrap();
    expect(invalid.ok).toBe(false);
  });

  it('triangulates, hatches, and chains 2D drawing segments via evenOddFill, evenOddHatch, and chainSegments', () => {
    const outer = squareSegments(0, 0, 1, 1);
    const hole = squareSegments(0.25, 0.25, 0.75, 0.75);

    const filledSquare = expectDomainOk(rustDrawingEvenOddFill(outer).unwrap());
    expect(filledSquare.length % 3).toBe(0);
    expect(totalTriangleArea2d(filledSquare)).toBeCloseTo(1.0, 9);

    const flatWithHole = Float64Array.from(
      [...outer, ...hole].flatMap(([a, b]) => [a[0], a[1], b[0], b[1]]),
    );
    const filledHole = expectDomainOk(rustDrawingEvenOddFill(flatWithHole).unwrap());
    expect(totalTriangleArea2d(filledHole)).toBeCloseTo(0.75, 9);

    const badFlat = rustDrawingEvenOddFill(new Float64Array([0, 0, 1]));
    expect(badFlat.ok).toBe(false);
    if (!badFlat.ok) expect(badFlat.error.code).toBe('kernel-invalid-value');

    const hatchHoriz = expectDomainOk(rustDrawingEvenOddHatch(outer, 0.25, 0).unwrap());
    expect(hatchHoriz.length).toBeGreaterThanOrEqual(3);
    for (const [a, b] of hatchHoriz) {
      expect(Math.hypot(b[0] - a[0], b[1] - a[1])).toBeCloseTo(1.0, 6);
    }

    const hatchDiag = expectDomainOk(rustDrawingEvenOddHatch(outer, 0.25, 45).unwrap());
    expect(hatchDiag.length).toBeGreaterThan(0);

    const hatchHole = expectDomainOk(
      rustDrawingEvenOddHatch([...outer, ...hole], 0.25, 0).unwrap(),
    );
    // Centerline y=0.5 splits into two 0.25-length spans around the hole.
    const shortSpans = hatchHole.filter(
      ([a, b]) => Math.abs(Math.hypot(b[0] - a[0], b[1] - a[1]) - 0.25) < 1e-4,
    );
    expect(shortSpans.length).toBeGreaterThanOrEqual(2);

    // Unordered segments: closed unit square + open 2-segment L-path.
    const mixed: RustDrawingSegment2[] = [
      outer[2] as RustDrawingSegment2,
      [
        [3, 0],
        [4, 0],
      ],
      outer[0] as RustDrawingSegment2,
      [
        [4, 0],
        [4, 1],
      ],
      outer[3] as RustDrawingSegment2,
      outer[1] as RustDrawingSegment2,
    ];
    const chains = rustDrawingChainSegments(mixed, 1e-6).unwrap();
    expect(chains.length).toBe(2);
    const lengths = chains.map((c) => c.length).sort((a, b) => a - b);
    expect(lengths).toEqual([3, 5]);
  });
});

// =============================================================================
// 9. P3 Font Ops (`font-ops.ts`)
// =============================================================================

describe('P3 TrueType Font Ops', () => {
  it('parses metadata and rejects invalid/collection/CFF SFNT payloads via rustFontParse', () => {
    const basic = makeSyntheticFont();
    const meta = expectDomainOk(rustFontParse(basic).unwrap());
    expect(meta.unitsPerEm).toBe(1000);
    expect(meta.glyphCount).toBe(4);
    expect(meta.variable).toBe(false);
    expect(meta.hasVerticalMetrics).toBe(false);
    expect(meta.ascender).toBe(800);
    expect(meta.descender).toBe(-200);

    const withVmtx = expectDomainOk(rustFontParse(makeSyntheticFont({ vmtx: true })).unwrap());
    expect(withVmtx.hasVerticalMetrics).toBe(true);

    const varMeta = expectDomainOk(rustFontParse(makeSyntheticFont({ variable: true })).unwrap());
    expect(varMeta.variable).toBe(true);

    const notSfnt = rustFontParse(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12])).unwrap();
    expect(notSfnt.ok).toBe(false);
    if (!notSfnt.ok) expect(notSfnt.error.reason).toBe('not-sfnt');

    const ttc = new Uint8Array(16);
    ttc.set([0x74, 0x74, 0x63, 0x66]); // 'ttcf'
    const collRes = rustFontParse(ttc).unwrap();
    expect(collRes.ok).toBe(false);
    if (!collRes.ok) expect(collRes.error.reason).toBe('collection');

    const otto = new Uint8Array(16);
    otto.set([0x4f, 0x54, 0x54, 0x4f]); // 'OTTO'
    const cffRes = rustFontParse(otto).unwrap();
    expect(cffRes.ok).toBe(false);
    if (!cffRes.ok) expect(cffRes.error.reason).toBe('cff-outlines');

    const shortHeader = rustFontParse(new Uint8Array([0, 1, 0, 0])).unwrap();
    expect(shortHeader.ok).toBe(false);
    if (!shortHeader.ok) expect(shortHeader.error.reason).toBe('malformed-table');

    const truncRes = rustFontParse(basic.slice(0, basic.length - 10)).unwrap();
    expect(truncRes.ok).toBe(false);
    if (!truncRes.ok) expect(truncRes.error.reason).toBe('truncated');
  });

  it('resolves glyph IDs, metrics, and flattened contour rings via rustFontGlyphId, rustFontGlyphInfo, and rustFontGlyphRings', () => {
    const font = makeSyntheticFont({ vmtx: true });

    expect(expectDomainOk(rustFontGlyphId(font, 0x41).unwrap())).toBe(1);
    expect(expectDomainOk(rustFontGlyphId(font, 0x42).unwrap())).toBe(2);
    expect(expectDomainOk(rustFontGlyphId(font, 0x5a).unwrap())).toBe(0);

    const infoA = expectDomainOk(rustFontGlyphInfo(font, 1).unwrap());
    expect(infoA.advance).toBe(1000);
    expect(infoA.verticalAdvance).toBe(1000);
    expect(infoA.bounds).toEqual([0, 0, 1000, 1000]);

    const infoEmpty = expectDomainOk(rustFontGlyphInfo(font, 0).unwrap());
    expect(infoEmpty.bounds).toBeUndefined();

    const outOfRange = rustFontGlyphInfo(font, 99).unwrap();
    expect(outOfRange.ok).toBe(false);
    if (!outOfRange.ok) expect(outOfRange.error.reason).toBe('glyph-out-of-range');

    const ringsA = expectDomainOk(rustFontGlyphRings(font, 1, 0.5).unwrap());
    expect(ringsA.length).toBe(1);
    expect(Math.abs(ringArea2d(ringsA[0] as readonly [number, number][]))).toBeCloseTo(1e6, 3);

    // Composite glyph 2 is glyph 1 scaled by 0.5 and offset by (100, 200) -> area 250,000.
    const ringsB = expectDomainOk(rustFontGlyphRings(font, 2, 0.5).unwrap());
    expect(ringsB.length).toBe(1);
    expect(Math.abs(ringArea2d(ringsB[0] as readonly [number, number][]))).toBeCloseTo(250_000, 3);

    const ringsEmpty = expectDomainOk(rustFontGlyphRings(font, 0, 0.5).unwrap());
    expect(ringsEmpty.length).toBe(0);

    const recErr = rustFontGlyphRings(font, 3, 0.5).unwrap();
    expect(recErr.ok).toBe(false);
    if (!recErr.ok) expect(recErr.error.reason).toBe('recursion-limit');

    const pmFont = makeSyntheticFont({ pointMatch: true });
    const pmErr = rustFontGlyphRings(pmFont, 2, 0.5).unwrap();
    expect(pmErr.ok).toBe(false);
    if (!pmErr.ok) expect(pmErr.error.reason).toBe('point-matching-composite');
  });

  it('lays out horizontal, centered multiline, vertical, and error cases via rustFontRegion', () => {
    const basic = makeSyntheticFont();
    const withVmtx = makeSyntheticFont({ vmtx: true });
    const varFont = makeSyntheticFont({ variable: true });

    const horiz = expectDomainOk(
      rustFontRegion(basic, 'AB', {
        size: 1,
        direction: 'horizontal',
        tracking: 0.1,
        align: 'start',
        tolerance: 0.01,
      }).unwrap(),
    );
    expect(horiz.shapeCount).toBe(2);
    expect(horiz.missing).toEqual([]);
    expect(horiz.regionBytes.byteLength).toBeGreaterThan(0);
    expect(horiz.bounds).toBeDefined();

    const centered = expectDomainOk(
      rustFontRegion(basic, 'A\nB', {
        size: 1,
        align: 'center',
        lineSpacing: 1.2,
      }).unwrap(),
    );
    expect(centered.shapeCount).toBe(2);
    expect(centered.bounds).toBeDefined();

    const partial = expectDomainOk(rustFontRegion(basic, 'AZ', { size: 1 }).unwrap());
    expect(partial.shapeCount).toBe(1);
    expect(partial.missing).toEqual(['Z']);

    const noVert = rustFontRegion(basic, 'AB', { direction: 'vertical' }).unwrap();
    expect(noVert.ok).toBe(false);
    if (!noVert.ok) expect(noVert.error.reason).toBe('missing-vertical-metrics');

    const vertOk = expectDomainOk(
      rustFontRegion(withVmtx, 'AB', { direction: 'vertical', size: 1 }).unwrap(),
    );
    expect(vertOk.shapeCount).toBe(2);
    expect(vertOk.missing).toEqual([]);

    const varErr = rustFontRegion(varFont, 'A', { size: 1 }).unwrap();
    expect(varErr.ok).toBe(false);
    if (!varErr.ok) expect(varErr.error.reason).toBe('variable-font');
  });
});

// =============================================================================
// 9. Finalizers across kernel re-initialization
// =============================================================================

describe('Bake session finalizer across kernel re-initialization', () => {
  it('leaves the same-numbered session of the replacing instance alive', async () => {
    const bytes = readFileSync(modelingKernelWasmUrl());
    const prepare = (): bigint => {
      const base = makeTaggedAnalyticQuadMesh(0.0, 'panel');
      const detail = makeTaggedAnalyticQuadMesh(0.1, 'panel');
      return expectDomainOk(
        rustBakePrepareMeshes(base, detail, {
          baseSurface: exportBakeSurfaceInput(base),
          detailSurface: exportBakeSurfaceInput(detail),
          params: makeAnalyticBakeParams(16, 16),
          budgetLimit: 1_000_000,
        }).unwrap(),
      ).handle;
    };
    initModelingKernelWasmSync(bytes);
    const stale = prepare();
    // The owner of `stale` is dropped without dispose(), as a forgotten Baker would be.
    (() => registerBakeSessionFinalizer({}, stale))();
    initModelingKernelWasmSync(bytes);
    const live = prepare();
    expect(live).toBe(stale);

    const v8 = await import('node:v8');
    const vm = await import('node:vm');
    v8.setFlagsFromString('--expose-gc');
    const collect = vm.runInNewContext('gc') as () => void;
    for (let round = 0; round < 8; round++) {
      collect();
      await new Promise((resolve) => setTimeout(resolve, 25));
    }

    const rows = rustBakeRowsFull(live, [0], { budgetLimit: 1_000_000 }).unwrap();
    expect(rows.ok ? 'live' : JSON.stringify(rows.error)).toBe('live');
    rustBakeDisposeFull(live);
  });
});
