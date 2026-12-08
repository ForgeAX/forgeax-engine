import { readFileSync } from 'node:fs';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  createRustEditMesh,
  createRustSurfaceLocator,
  decodeFxbr,
  encodeFxbr,
  initModelingKernelWasmSync,
  modelingKernelWasmUrl,
  type RustBakeFullParams,
  type RustBakeSurfaceInput,
  type RustBrepFrame,
  type RustBrepP2,
  type RustBrepP3,
  type RustBrepPlacement,
  type RustBrepShape,
  type RustBrepSurface,
  type RustEditMesh,
  type RustFfPatchLayoutSpec,
  type RustNurbsCurve,
  type RustNurbsSurface,
  type RustNurbsVec3,
  rustBakeAnalyticAttachFull,
  rustBakeAnalyticSolveSamplesFull,
  rustBakeDisposeFull,
  rustBakePrepareFull,
  rustBakeRasterAnalyticFull,
  rustBakeRowsFull,
  rustBrepApplyPattern,
  rustBrepBooleanSolids,
  rustBrepBuildBox,
  rustBrepBuildCylinder,
  rustBrepBuildExtrude,
  rustBrepBuildRevolve,
  rustBrepBuildSphere,
  rustBrepBuildTorus,
  rustBrepClearanceBetween,
  rustBrepClosestOnShape,
  rustBrepColliderFit,
  rustBrepConstrainedFaceField,
  rustBrepDeleteFaces,
  rustBrepDeriveFeatureConstraints,
  rustBrepDeserializeJson,
  rustBrepDraftedPrism,
  rustBrepExportFxbr,
  rustBrepFieldQuads,
  rustBrepFilletBox,
  rustBrepFindDefects,
  rustBrepGetCachedHandle,
  rustBrepHeal,
  rustBrepHousing,
  rustBrepImportFxbr,
  rustBrepInspectConstraints,
  rustBrepIntersectSurfaces,
  rustBrepLinearPattern,
  rustBrepLiveCount,
  rustBrepLoft,
  rustBrepMeasure,
  rustBrepMeasureContinuity,
  rustBrepMergeFaces,
  rustBrepMinCostPerfectMatching,
  rustBrepOpsSnapshot,
  rustBrepQuadrangulate,
  rustBrepRelaxOwned,
  rustBrepReleaseShape,
  rustBrepRevolveProfile,
  rustBrepSectionByPlane,
  rustBrepSelectFaces,
  rustBrepSerializeJson,
  rustBrepShapeDistance,
  rustBrepShapeSurfaces,
  rustBrepSignedDistance,
  rustBrepSilhouette,
  rustBrepSplitFace,
  rustBrepSsiFaces,
  rustBrepSweep,
  rustBrepTessellateFxem,
  rustBrepTransformShape,
  rustBrepValidate,
  rustFfAppendSurface,
  rustFfBlendSurfaces,
  rustFfBuildLayout,
  rustFfCheckLayout,
  rustFfCheckSurfaceQuality,
  rustFfCurvatureShading,
  rustFfFillN,
  rustFfHighlightLines,
  rustFfLayoutPatches,
  rustFfMeasureEdge,
  rustFfResolveBlends,
  rustFfResolveLayout,
  rustFfSplitAlong,
  rustFfSurfaceDeviation,
  rustFfSurfaceField,
  rustFfZebraStripes,
  rustMeshDecodeFxem,
  rustMeshEncodeFxem,
  rustMeshExport,
  rustMeshFaceContacts,
  rustMeshWatertight,
  rustNurbsBasisDerivativesBatch,
  rustNurbsBirailSurface,
  rustNurbsCheckCurve,
  rustNurbsCheckSurface,
  rustNurbsCurveCurvature,
  rustNurbsCurveCurvatureBatch,
  rustNurbsCurveDerivatives,
  rustNurbsCurveDerivativesBatch,
  rustNurbsCurvePoint,
  rustNurbsCurvePoints,
  rustNurbsElevateCurve,
  rustNurbsFairSurface,
  rustNurbsFitSurface,
  rustNurbsInsertKnot,
  rustNurbsInterpolate,
  rustNurbsInterpolateGrid,
  rustNurbsLoftSurface,
  rustNurbsMatchSurfaces,
  rustNurbsNetworkSurface,
  rustNurbsNormalizeCurve,
  rustNurbsOffsetSurface,
  rustNurbsSplitCurve,
  rustNurbsSurfaceClosest,
  rustNurbsSurfaceCurvature,
  rustNurbsSurfaceCurvatureBatch,
  rustNurbsSurfaceDerivatives,
  rustNurbsSurfaceDerivativesBatch,
  rustNurbsSurfaceElevate,
  rustNurbsSurfaceInsertKnot,
  rustNurbsSurfaceNormalCurvatureBatch,
  rustNurbsSurfaceNormalize,
  rustNurbsSurfacePoint,
  rustNurbsSurfacePoints,
  rustNurbsSurfaceSplit,
  rustNurbsSweepSurface,
  rustTriangleContact,
} from '../index';

beforeAll(() => {
  initModelingKernelWasmSync(readFileSync(modelingKernelWasmUrl()));
});

// ---- Shared Domain & Geometry Helpers ---------------------------------------

type DomainOutcome<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: { readonly code: string; readonly message: string } };

function expectDomainOk<T>(outcome: DomainOutcome<T>): T {
  if (!outcome.ok) {
    throw new Error(`Expected domain ok, got [${outcome.error.code}]: ${outcome.error.message}`);
  }
  return outcome.value;
}

function decodeFxemToMesh(bytes: Uint8Array): RustEditMesh {
  const mesh = createRustEditMesh().unwrap();
  const res = rustMeshDecodeFxem(mesh, bytes).unwrap();
  if (!res.ok) {
    mesh.dispose();
    throw new Error(`FXEM decode failed: ${res.error.message}`);
  }
  return mesh;
}

function makeIdentityFrame(o: RustBrepP3 = [0, 0, 0]): RustBrepFrame {
  return { o, x: [1, 0, 0], y: [0, 1, 0], z: [0, 0, 1] };
}

function makeQuarterCircleCurve(radius = 1): RustNurbsCurve {
  const w = Math.SQRT1_2;
  return {
    degree: 2,
    points: [
      [radius, 0, 0],
      [radius, radius, 0],
      [0, radius, 0],
    ],
    weights: [1, w, 1],
    knots: [0, 0, 0, 1, 1, 1],
  };
}

function makeCubicLineCurve(a: RustNurbsVec3, b: RustNurbsVec3): RustNurbsCurve {
  const lerp = (t: number): RustNurbsVec3 => [
    a[0] + (b[0] - a[0]) * t,
    a[1] + (b[1] - a[1]) * t,
    a[2] + (b[2] - a[2]) * t,
  ];
  return {
    degree: 3,
    points: [lerp(0), lerp(1 / 3), lerp(2 / 3), lerp(1)],
    knots: [0, 0, 0, 0, 1, 1, 1, 1],
  };
}

function makeBilinearPatch(
  x0: number,
  x1: number,
  y0: number,
  y1: number,
  z = 0,
): RustNurbsSurface {
  return {
    degreeU: 1,
    degreeV: 1,
    points: [
      [
        [x0, y0, z],
        [x0, y1, z],
      ],
      [
        [x1, y0, z],
        [x1, y1, z],
      ],
    ],
    knotsU: [0, 0, 1, 1],
    knotsV: [0, 0, 1, 1],
  };
}

function makeSurfaceFromFn(
  x0: number,
  x1: number,
  y0: number,
  y1: number,
  nu: number,
  nv: number,
  zFn: (x: number, y: number) => number,
  degreeU = 3,
  degreeV = 3,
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
    rustNurbsInterpolateGrid(rows, { degreeU, degreeV, parametrization: 'uniform' }).unwrap(),
  );
}

function makePointGrid(
  x0: number,
  x1: number,
  y0: number,
  y1: number,
  nu: number,
  nv: number,
  zFn: (x: number, y: number) => number,
): RustNurbsVec3[][] {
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
  return rows;
}

function sampleSurfaceMesh(
  surface: RustNurbsSurface,
  nu: number,
  nv: number,
): { positions: Float32Array; domainUv: Float32Array; indices: Uint32Array } {
  const uvs: number[] = [];
  for (let i = 0; i <= nu; i++) {
    for (let j = 0; j <= nv; j++) {
      uvs.push(i / nu, j / nv);
    }
  }
  const pts = expectDomainOk(rustNurbsSurfacePoints(surface, uvs).unwrap());
  const positions = Float32Array.from(pts);
  const domainUv = Float32Array.from(uvs);
  const indices: number[] = [];
  const stride = nv + 1;
  for (let i = 0; i < nu; i++) {
    for (let j = 0; j < nv; j++) {
      const a = i * stride + j;
      const b = (i + 1) * stride + j;
      const c = (i + 1) * stride + j + 1;
      const d = i * stride + j + 1;
      indices.push(a, b, c, a, c, d);
    }
  }
  return { positions, domainUv, indices: Uint32Array.from(indices) };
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
  const triCount = indices.length / 3;
  const triangleSlot = new Int32Array(triCount);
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

function makeHoodPatch(): RustNurbsSurface {
  return makeSurfaceFromFn(-0.4, 0.0, -0.5, 0.5, 5, 5, (x, y) => 0.06 * (1 - y * y) + 0.05 * x);
}

function makeFenderPatch(): RustNurbsSurface {
  return makeSurfaceFromFn(
    0.0,
    0.4,
    -0.5,
    0.5,
    5,
    5,
    (x, y) => 0.06 * (1 - y * y) - 0.4 * x - 0.3 * x * x,
  );
}

function makeQuadPatch(
  a: RustNurbsVec3,
  b: RustNurbsVec3,
  c: RustNurbsVec3,
  d: RustNurbsVec3,
): RustNurbsSurface {
  return {
    degreeU: 1,
    degreeV: 1,
    points: [
      [a, b],
      [d, c],
    ],
    knotsU: [0, 0, 1, 1],
    knotsV: [0, 0, 1, 1],
  };
}

function makePlanarHexFillBoundaries(): readonly {
  readonly surface: RustNurbsSurface;
  readonly side: 'v1';
}[] {
  const n = 6;
  const rInner = 1.0;
  const rOuter = 2.0;
  const ring: { readonly surface: RustNurbsSurface; readonly side: 'v1' }[] = [];
  for (let i = 0; i < n; i++) {
    const a0 = (2 * Math.PI * i) / n;
    const a1 = (2 * Math.PI * ((i + 1) % n)) / n;
    const p0: RustNurbsVec3 = [rOuter * Math.cos(a0), rOuter * Math.sin(a0), 0];
    const p1: RustNurbsVec3 = [rOuter * Math.cos(a1), rOuter * Math.sin(a1), 0];
    const q1: RustNurbsVec3 = [rInner * Math.cos(a1), rInner * Math.sin(a1), 0];
    const q0: RustNurbsVec3 = [rInner * Math.cos(a0), rInner * Math.sin(a0), 0];
    ring.push({ surface: makeQuadPatch(p0, q0, q1, p1), side: 'v1' });
  }
  return ring;
}

// =============================================================================
// 1. NURBS (`nurbs.ts`)
// =============================================================================

describe('Phase 3 NURBS C-ABI wrappers', () => {
  it('validates NURBS curves and surfaces and rejects malformed definitions with structured errors', () => {
    const arc = makeQuarterCircleCurve(2);
    const patch = makeBilinearPatch(0, 2, 0, 3, 0.5);

    expectDomainOk(rustNurbsCheckCurve(arc).unwrap());
    expectDomainOk(rustNurbsCheckSurface(patch).unwrap());

    const badCurve = rustNurbsCheckCurve({
      degree: 2,
      points: [
        [0, 0, 0],
        [1, 0, 0],
      ],
      knots: [0, 0, 0, 1, 1, 1],
    }).unwrap();
    expect(badCurve.ok).toBe(false);

    const badSurf = rustNurbsCheckSurface({
      degreeU: 2,
      degreeV: 1,
      points: [
        [
          [0, 0, 0],
          [0, 1, 0],
        ],
        [
          [1, 0, 0],
          [1, 1, 0],
        ],
      ],
      knotsU: [0, 0, 0, 1, 1, 1],
      knotsV: [0, 0, 1, 1],
    }).unwrap();
    expect(badSurf.ok).toBe(false);
  });

  it('evaluates curve & surface points, derivatives, curvatures, normal curvatures, and basis functions in batch', () => {
    const radius = 2;
    const arc = makeQuarterCircleCurve(radius);
    const pts = expectDomainOk(rustNurbsCurvePoints(arc, [0, 0.5, 1], true).unwrap());
    expect(pts.length).toBe(9);
    expect(Math.hypot(pts[3] ?? 0, pts[4] ?? 0)).toBeCloseTo(radius, 9);

    const midPt = expectDomainOk(rustNurbsCurvePoint(arc, 0.5).unwrap());
    expect(midPt[0]).toBeCloseTo(radius * Math.SQRT1_2, 9);
    expect(midPt[1]).toBeCloseTo(radius * Math.SQRT1_2, 9);

    const cDerivs = expectDomainOk(rustNurbsCurveDerivatives(arc, 0.5, 2).unwrap());
    expect(cDerivs.length).toBe(3);
    const cDerivsBatch = expectDomainOk(
      rustNurbsCurveDerivativesBatch(arc, [0.25, 0.75], 1).unwrap(),
    );
    expect(cDerivsBatch.length).toBe(12);

    const curv = expectDomainOk(rustNurbsCurveCurvature(arc, 0.5).unwrap());
    expect(curv.curvature).toBeCloseTo(1 / radius, 7);
    const curvBatch = expectDomainOk(rustNurbsCurveCurvatureBatch(arc, [0.25, 0.5, 0.75]).unwrap());
    expect(curvBatch.length).toBe(3);
    expect(curvBatch[1]?.curvature).toBeCloseTo(1 / radius, 7);

    // Paraboloid z = 0.5*(x^2 + y^2): at (0,0), k1 = k2 = 1, Gaussian = 1, Mean = 1.
    const paraboloid = makeSurfaceFromFn(-1, 1, -1, 1, 5, 5, (x, y) => 0.5 * (x * x + y * y), 2, 2);
    const sPt = expectDomainOk(rustNurbsSurfacePoint(paraboloid, 0.5, 0.5).unwrap());
    expect(sPt[2]).toBeCloseTo(0, 9);

    const sDerivs = expectDomainOk(rustNurbsSurfaceDerivatives(paraboloid, 0.5, 0.5, 2).unwrap());
    expect(sDerivs.length).toBe(3);
    const sDerivsBatch = expectDomainOk(
      rustNurbsSurfaceDerivativesBatch(paraboloid, [0.5, 0.5, 0.25, 0.75], 1).unwrap(),
    );
    expect(sDerivsBatch.length).toBe(18);

    const sCurv = expectDomainOk(rustNurbsSurfaceCurvature(paraboloid, 0.5, 0.5).unwrap());
    expect(sCurv).not.toBeNull();
    expect(sCurv?.gaussian).toBeCloseTo(1, 5);
    expect(sCurv?.mean).toBeCloseTo(1, 5);

    const sCurvBatch = expectDomainOk(
      rustNurbsSurfaceCurvatureBatch(paraboloid, [0.5, 0.5]).unwrap(),
    );
    expect(sCurvBatch[0]?.k1).toBeCloseTo(1, 5);

    const kn = expectDomainOk(
      rustNurbsSurfaceNormalCurvatureBatch(paraboloid, [0.5, 0.5, 1, 0, 0]).unwrap(),
    );
    expect(kn[0]).toBeCloseTo(1, 5);

    const basis = expectDomainOk(
      rustNurbsBasisDerivativesBatch(4, 3, [0, 0, 0, 0, 1, 1, 1, 1], [0.5], 1).unwrap(),
    );
    expect(basis.length).toBe(1);
    const sum = basis[0]?.ders[0]?.reduce((a, b) => a + b, 0) ?? 0;
    expect(sum).toBeCloseTo(1, 12);
  });

  it('preserves geometry under curve and surface knot insertion, splitting, degree elevation, and normalization', () => {
    const arc = makeQuarterCircleCurve(1.5);
    const inserted = expectDomainOk(rustNurbsInsertKnot(arc, 0.5, 1).unwrap());
    expect(inserted.knots.length).toBe(arc.knots.length + 1);
    const origMid = expectDomainOk(rustNurbsCurvePoint(arc, 0.37).unwrap());
    const insMid = expectDomainOk(rustNurbsCurvePoint(inserted, 0.37).unwrap());
    expect(insMid[0]).toBeCloseTo(origMid[0], 10);
    expect(insMid[1]).toBeCloseTo(origMid[1], 10);

    const [leftC, rightC] = expectDomainOk(rustNurbsSplitCurve(arc, 0.5).unwrap());
    const leftEnd = expectDomainOk(rustNurbsCurvePoint(leftC, 0.5).unwrap());
    const rightStart = expectDomainOk(rustNurbsCurvePoint(rightC, 0.5).unwrap());
    expect(leftEnd[0]).toBeCloseTo(rightStart[0], 10);
    expect(leftEnd[1]).toBeCloseTo(rightStart[1], 10);

    const elevatedC = expectDomainOk(rustNurbsElevateCurve(arc, 1).unwrap());
    expect(elevatedC.degree).toBe(3);
    const normC = expectDomainOk(rustNurbsNormalizeCurve(leftC).unwrap());
    expect(normC.knots[0]).toBeCloseTo(0, 12);
    expect(normC.knots[normC.knots.length - 1]).toBeCloseTo(1, 12);

    const surf = makeBilinearPatch(0, 2, 0, 3, 1);
    const sIns = expectDomainOk(rustNurbsSurfaceInsertKnot(surf, 'u', 0.5, 1).unwrap());
    expect(sIns.knotsU.length).toBe(surf.knotsU.length + 1);
    const [sLeft, sRight] = expectDomainOk(rustNurbsSurfaceSplit(surf, 'u', 0.5).unwrap());
    const sElev = expectDomainOk(rustNurbsSurfaceElevate(sLeft, 'v', 1).unwrap());
    expect(sElev.degreeV).toBe(2);
    const sNorm = expectDomainOk(rustNurbsSurfaceNormalize(sRight, 'u').unwrap());
    expect(sNorm.knotsU[0]).toBeCloseTo(0, 12);
    expect(sNorm.knotsU[sNorm.knotsU.length - 1]).toBeCloseTo(1, 12);
  });

  it('constructs NURBS curves and surfaces via interpolate, loftSurface, and networkSurface', () => {
    const samples: RustNurbsVec3[] = [
      [0, 0, 0],
      [1, 0.5, 0.2],
      [2, 0.2, 0.5],
      [3, 0, 0],
    ];
    const interp = expectDomainOk(
      rustNurbsInterpolate(samples, { degree: 3, parametrization: 'chord' }).unwrap(),
    );
    expect(interp.degree).toBe(3);
    const startPt = expectDomainOk(rustNurbsCurvePoint(interp, 0).unwrap());
    const endPt = expectDomainOk(rustNurbsCurvePoint(interp, 1).unwrap());
    expect(startPt[0]).toBeCloseTo(0, 9);
    expect(endPt[0]).toBeCloseTo(3, 9);

    const c0 = makeCubicLineCurve([0, 0, 0], [2, 0, 0]);
    const c1 = makeCubicLineCurve([0, 1, 0.4], [2, 1, 0.4]);
    const c2 = makeCubicLineCurve([0, 2, 0], [2, 2, 0]);
    const loft = expectDomainOk(rustNurbsLoftSurface([c0, c1, c2], { degree: 2 }).unwrap());
    const loftMid = expectDomainOk(rustNurbsSurfacePoint(loft, 0.5, 0.5).unwrap());
    expect(loftMid[0]).toBeCloseTo(1, 5);
    expect(loftMid[1]).toBeCloseTo(1, 5);
    expect(loftMid[2]).toBeCloseTo(0.4, 5);

    const u0 = makeCubicLineCurve([0, 0, 0], [2, 0, 0]);
    const u1 = makeCubicLineCurve([0, 2, 0], [2, 2, 0]);
    const v0 = makeCubicLineCurve([0, 0, 0], [0, 2, 0]);
    const v1 = makeCubicLineCurve([2, 0, 0], [2, 2, 0]);
    const net = expectDomainOk(rustNurbsNetworkSurface([u0, u1], [v0, v1]).unwrap());
    const netMid = expectDomainOk(rustNurbsSurfacePoint(net, 0.5, 0.5).unwrap());
    expect(netMid[0]).toBeCloseTo(1, 6);
    expect(netMid[1]).toBeCloseTo(1, 6);
    expect(netMid[2]).toBeCloseTo(0, 6);
  });

  it('executes fit, fair, match, offset, sweep, and birail NURBS surface operations', () => {
    const grid = makePointGrid(0, 2, 0, 2, 7, 7, (x, y) => 0.1 * x * x - 0.05 * y * y);
    const fitted = expectDomainOk(
      rustNurbsFitSurface(grid, {
        degree: [3, 3],
        net: [5, 5],
        fair: { bend: 1e-4 },
      }).unwrap(),
    );
    expect(fitted.max).toBeLessThan(1e-2);
    expect(fitted.net).toEqual([5, 5]);

    const faired = expectDomainOk(
      rustNurbsFairSurface(fitted.surface, { fair: { bend: 0.05 }, keep: 'boundary' }).unwrap(),
    );
    expect(faired.points.length).toBe(5);

    const patchA = makeSurfaceFromFn(0, 1, 0, 1, 5, 5, (x, y) => 0.1 * x * x + 0.02 * y);
    const patchB = makeSurfaceFromFn(1, 2, 0, 1, 5, 5, (x, y) => 0.1 * (2 - x) + 0.02 * y);
    const matched = expectDomainOk(
      rustNurbsMatchSurfaces(patchB, 'u0', patchA, 'u1', { level: 'G2', modify: 'a' }).unwrap(),
    );
    const edgeRes = expectDomainOk(
      rustFfMeasureEdge(matched.a, 'u0', matched.b, 'u1', 16).unwrap(),
    );
    expect(edgeRes.gap).toBeLessThan(1e-5);
    expect(edgeRes.angle).toBeLessThan(0.1);

    const plane = makeBilinearPatch(0, 2, 0, 2, 0);
    const offset = expectDomainOk(
      rustNurbsOffsetSurface(plane, 0.25, { tolerance: 1e-4 }).unwrap(),
    );
    expect(offset.converged).toBe(true);
    expect(offset.minRadius).toBe(Number.POSITIVE_INFINITY);
    const offMid = expectDomainOk(rustNurbsSurfacePoint(offset.surface, 0.5, 0.5).unwrap());
    expect(Math.abs(offMid[2])).toBeCloseTo(0.25, 5);

    const rail = makeCubicLineCurve([0, 0, 0], [0, 0, 2]);
    const sec = makeCubicLineCurve([-0.5, 0, 0], [0.5, 0, 0]);
    const swept = expectDomainOk(rustNurbsSweepSurface(rail, [sec], { frame: 'rmf' }).unwrap());
    expect(swept.converged).toBe(true);
    expect(swept.stations).toBeGreaterThanOrEqual(2);

    const railA = makeCubicLineCurve([0, 0, 0], [0, 2, 0]);
    const railB = makeCubicLineCurve([1, 0, 0], [1, 2, 0]);
    const bSec = makeCubicLineCurve([0, 0, 0], [1, 0, 0]);
    const birail = expectDomainOk(rustNurbsBirailSurface(railA, railB, [bSec]).unwrap());
    expect(birail.converged).toBe(true);
    expect(birail.railGap[0]).toBeLessThan(1e-4);
    expect(birail.railGap[1]).toBeLessThan(1e-4);
  });

  it('manages RustSurfaceLocator arena lifecycle and matches one-shot closest-point queries', () => {
    const patch = makeBilinearPatch(0, 2, 0, 2, 0);
    const loc = expectDomainOk(createRustSurfaceLocator(patch, 16).unwrap());
    try {
      expect(loc.rawHandle).not.toBe(0n);
      expect(loc.isDisposed).toBe(false);

      const single = loc.locate([1.0, 0.5, 0.75]).unwrap();
      expect(single.distance).toBeCloseTo(0.75, 7);
      expect(single.point[0]).toBeCloseTo(1.0, 7);
      expect(single.point[1]).toBeCloseTo(0.5, 7);
      expect(single.point[2]).toBeCloseTo(0, 7);

      const batch = loc.locateBatch([0.5, 1.5, -0.4, 2.0, 2.0, 1.0]).unwrap();
      expect(batch.length).toBe(2);
      expect(batch[0]?.distance).toBeCloseTo(0.4, 7);
      expect(batch[1]?.distance).toBeCloseTo(1.0, 7);

      const oneShot = expectDomainOk(rustNurbsSurfaceClosest(patch, [1.0, 0.5, 0.75], 16).unwrap());
      expect(oneShot.distance).toBeCloseTo(single.distance, 10);
    } finally {
      loc.dispose();
    }

    expect(loc.isDisposed).toBe(true);
    expect(loc.rawHandle).toBe(0n);
    const afterDispose = loc.locate([0, 0, 1]);
    expect(afterDispose.ok).toBe(false);
    if (!afterDispose.ok) {
      expect(afterDispose.error.code).toBe('kernel-invalid-handle');
    }
  });
});

// =============================================================================
// 2. B-Rep Phase 3A (`brep.ts`)
// =============================================================================

describe('Phase 3A B-Rep Core, Wire, Validation, Edits & Healing', () => {
  it('builds exact analytic primitives (box, cylinder, sphere, torus, extrude, revolve) with exact volumes', () => {
    const box = expectDomainOk(rustBrepBuildBox({ size: [2, 3, 4], label: 'box' }).unwrap());
    const cyl = expectDomainOk(rustBrepBuildCylinder({ radius: 1, height: 3 }).unwrap());
    const sph = expectDomainOk(rustBrepBuildSphere({ radius: 1.5 }).unwrap());
    const tor = expectDomainOk(rustBrepBuildTorus({ major: 2, minor: 0.5 }).unwrap());
    const ext = expectDomainOk(
      rustBrepBuildExtrude({
        profile: [
          [0, 0],
          [2, 0],
          [2, 1],
          [0, 1],
        ],
        depth: 3,
      }).unwrap(),
    );
    const rev = expectDomainOk(
      rustBrepBuildRevolve({
        profile: [
          [0, 0],
          [1, 0],
          [1, 2],
          [0, 2],
        ],
      }).unwrap(),
    );
    try {
      expect(expectDomainOk(rustBrepMeasure(box).unwrap()).volume).toBeCloseTo(24, 9);
      expect(expectDomainOk(rustBrepMeasure(cyl).unwrap()).volume).toBeCloseTo(3 * Math.PI, 8);
      expect(expectDomainOk(rustBrepMeasure(sph).unwrap()).volume).toBeCloseTo(
        (4 / 3) * Math.PI * 1.5 ** 3,
        8,
      );
      expect(expectDomainOk(rustBrepMeasure(tor).unwrap()).volume).toBeCloseTo(
        2 * Math.PI * Math.PI * 2 * 0.5 * 0.5,
        7,
      );
      expect(expectDomainOk(rustBrepMeasure(ext).unwrap()).volume).toBeCloseTo(6, 9);
      expect(expectDomainOk(rustBrepMeasure(rev).unwrap()).volume).toBeCloseTo(2 * Math.PI, 8);
    } finally {
      for (const s of [box, cyl, sph, tor, ext, rev]) rustBrepReleaseShape(s);
    }
  });

  it('roundtrips FXBR v1 binary & canonical JSON and tracks WeakMap handle caching lifecycle', () => {
    const before = rustBrepLiveCount().unwrap();
    const box = expectDomainOk(rustBrepBuildBox({ size: [2, 2, 2], label: 'wire' }).unwrap());
    expect(rustBrepGetCachedHandle(box)).toBeDefined();
    expect(rustBrepLiveCount().unwrap()).toBeGreaterThanOrEqual(before + 1);

    const fxbrLocal = encodeFxbr(box);
    const fxbrRust = rustBrepExportFxbr(box).unwrap();
    const decodedLocal = decodeFxbr(fxbrLocal);
    expect(decodedLocal.faces.length).toBe(6);

    const imported = expectDomainOk(rustBrepImportFxbr(fxbrRust).unwrap());
    const json = expectDomainOk(rustBrepSerializeJson(box).unwrap());
    const fromJson = expectDomainOk(rustBrepDeserializeJson(json).unwrap());

    try {
      expect(expectDomainOk(rustBrepMeasure(imported.shape).unwrap()).volume).toBeCloseTo(8, 9);
      expect(expectDomainOk(rustBrepMeasure(fromJson).unwrap()).volume).toBeCloseTo(8, 9);
    } finally {
      expect(rustBrepReleaseShape(fromJson)).toBe(true);
      expect(rustBrepReleaseShape(imported.shape)).toBe(true);
      expect(rustBrepReleaseShape(box)).toBe(true);
      expect(rustBrepReleaseShape(box)).toBe(false);
    }
    expect(rustBrepLiveCount().unwrap()).toBe(before);
  });

  it('validates, selects, transforms, inspects continuity/constraints/NURBS patches, edits, heals, and snapshots counters', () => {
    rustBrepOpsSnapshot(true).unwrap();
    const box = expectDomainOk(
      rustBrepBuildBox({ size: [2, 2, 2], label: 'cube', role: 'body' }).unwrap(),
    );
    try {
      const val = rustBrepValidate(box, { density: 2.5 }).unwrap();
      expect(val.ok).toBe(true);
      expect(val.solid?.volume).toBeCloseTo(8, 9);
      expect(val.solid?.mass).toBeCloseTo(20, 9);

      const topFaces = expectDomainOk(
        rustBrepSelectFaces(box, { normal: { dir: [0, 0, 1], angle: 0.01 } }).unwrap(),
      );
      expect(topFaces.length).toBe(1);

      const placement: RustBrepPlacement = {
        rot: [
          [0, -1, 0],
          [1, 0, 0],
          [0, 0, 1],
        ],
        t: [5, -2, 3],
      };
      const moved = expectDomainOk(rustBrepTransformShape(box, placement).unwrap());
      const movedMeas = expectDomainOk(rustBrepMeasure(moved).unwrap());
      expect(movedMeas.volume).toBeCloseTo(8, 9);
      expect(movedMeas.centroid?.[0]).toBeCloseTo(5, 9);
      expect(movedMeas.centroid?.[1]).toBeCloseTo(-2, 9);
      expect(movedMeas.centroid?.[2]).toBeCloseTo(3, 9);
      rustBrepReleaseShape(moved);

      const cont = expectDomainOk(rustBrepMeasureContinuity(box).unwrap());
      expect(cont.counts.G0).toBe(12);
      const fc = expectDomainOk(rustBrepDeriveFeatureConstraints(box).unwrap());
      expect(fc.constraints.length).toBeGreaterThan(0);
      const insp = expectDomainOk(rustBrepInspectConstraints(box).unwrap());
      expect(insp.byOrigin['sharp-edge']).toBeGreaterThan(0);

      const patches = expectDomainOk(rustBrepShapeSurfaces(box).unwrap());
      expect(patches.surfaces.length).toBe(6);
      expect(patches.skipped.length).toBe(0);

      // Direct edit: split top face then merge the two coplanar halves back.
      const topFaceId = topFaces[0] as number;
      const splitRes = expectDomainOk(
        rustBrepSplitFace(box, topFaceId, { axis: 'u', at: 0 }).unwrap(),
      );
      expect(splitRes.shape.faces.length).toBe(7);
      const splitChildren = splitRes.provenance.faces
        .map((parents, idx) => (parents.includes(topFaceId) ? idx : -1))
        .filter((idx) => idx >= 0);
      expect(splitChildren.length).toBe(2);
      const mergedRes = expectDomainOk(
        rustBrepMergeFaces(
          splitRes.shape,
          splitChildren[0] as number,
          splitChildren[1] as number,
        ).unwrap(),
      );
      expect(mergedRes.shape.faces.length).toBe(6);
      expect(expectDomainOk(rustBrepMeasure(mergedRes.shape).unwrap()).volume).toBeCloseTo(8, 9);
      rustBrepReleaseShape(splitRes.shape);
      rustBrepReleaseShape(mergedRes.shape);

      // Defect check + heal on clean box.
      const defects = expectDomainOk(rustBrepFindDefects(box).unwrap());
      expect(defects.length).toBe(0);
      const healed = expectDomainOk(rustBrepHeal(box).unwrap());
      expect(healed.report.valid).toBe(true);
      rustBrepReleaseShape(healed.shape);

      const counts = rustBrepOpsSnapshot(false).unwrap();
      expect(counts.surfaceEvals + counts.curveEvals).toBeGreaterThan(0);
    } finally {
      rustBrepReleaseShape(box);
    }
  });
});

// =============================================================================
// 3. B-Rep Phase 3B (`brep-query.ts` & `brep-ops.ts`)
// =============================================================================

describe('Phase 3B B-Rep Queries, SSI, Booleans, Features & Tessellation', () => {
  it('computes closest point, signed distance, shape distance, clearance, plane section, and silhouette', () => {
    const boxA = expectDomainOk(rustBrepBuildBox({ size: [2, 2, 2] }).unwrap());
    const boxB = expectDomainOk(
      rustBrepBuildBox({ size: [2, 2, 2], frame: makeIdentityFrame([3.5, 0, 0]) }).unwrap(),
    );
    const sphere = expectDomainOk(rustBrepBuildSphere({ radius: 1 }).unwrap());
    try {
      const closest = expectDomainOk(rustBrepClosestOnShape(boxA, [3, 0, 0]).unwrap());
      expect(closest.distance).toBeCloseTo(2, 7);
      expect(closest.point[0]).toBeCloseTo(1, 7);

      expect(expectDomainOk(rustBrepSignedDistance(boxA, [0, 0, 0]).unwrap()).value).toBeCloseTo(
        -1,
        7,
      );
      expect(expectDomainOk(rustBrepSignedDistance(boxA, [1, 0, 0]).unwrap()).value).toBeCloseTo(
        0,
        7,
      );
      expect(expectDomainOk(rustBrepSignedDistance(boxA, [2.5, 0, 0]).unwrap()).value).toBeCloseTo(
        1.5,
        7,
      );

      const sdist = expectDomainOk(rustBrepShapeDistance(boxA, boxB).unwrap());
      expect(sdist.distance).toBeCloseTo(1.5, 6);
      expect(sdist.contact.kind).toBe('separate');

      const clr = expectDomainOk(rustBrepClearanceBetween(boxA, boxB).unwrap());
      expect(clr.kind).toBe('clear');
      expect(clr.gap).toBeCloseTo(1.5, 6);

      const section = expectDomainOk(
        rustBrepSectionByPlane(boxA, { origin: [0, 0, 0], normal: [0, 0, 1] }).unwrap(),
      );
      expect(section.curves.length).toBe(1);
      expect(section.curves[0]?.closed).toBe(true);

      const sil = expectDomainOk(
        rustBrepSilhouette(sphere, { kind: 'orthographic', direction: [0, 0, 1] }).unwrap(),
      );
      expect(sil.contours.length).toBeGreaterThanOrEqual(1);
      expect(sil.contours[0]?.closed).toBe(true);
    } finally {
      rustBrepReleaseShape(boxA);
      rustBrepReleaseShape(boxB);
      rustBrepReleaseShape(sphere);
    }
  });

  it('intersects analytic and NURBS surfaces via rustBrepIntersectSurfaces and rustBrepSsiFaces', () => {
    const cylSurf: RustBrepSurface = { kind: 'cylinder', frame: makeIdentityFrame(), radius: 1 };
    const plnSurf: RustBrepSurface = { kind: 'plane', frame: makeIdentityFrame([0, 0, 0.5]) };
    const analytic = expectDomainOk(rustBrepIntersectSurfaces(cylSurf, plnSurf, 1e-6).unwrap());
    expect(analytic.branches.length).toBe(1);
    expect(analytic.branches[0]?.closed).toBe(true);
    expect(analytic.branches[0]?.receipt).toBe('closed-form');

    const dome = makeSurfaceFromFn(-1, 1, -1, 1, 5, 5, (x, y) => 0.5 - 0.25 * (x * x + y * y));
    const nurbsSurf: RustBrepSurface = { kind: 'nurbs', surface: dome };
    const cutPlane: RustBrepSurface = { kind: 'plane', frame: makeIdentityFrame([0, 0, 0.3]) };
    const ssi = expectDomainOk(
      rustBrepSsiFaces(
        { surface: nurbsSurf },
        {
          surface: cutPlane,
          bounds: [
            [-2, 2],
            [-2, 2],
          ],
        },
        { tol: 1e-4 },
      ).unwrap(),
    );
    expect(ssi.status).toBe('ok');
    expect(ssi.branches.length).toBeGreaterThanOrEqual(1);
  });

  it('executes solid boolean difference (box minus cylinder), housing, and linear pattern with exact volumes', () => {
    const box = expectDomainOk(rustBrepBuildBox({ size: [4, 4, 2] }).unwrap());
    const cyl = expectDomainOk(rustBrepBuildCylinder({ radius: 0.5, height: 4 }).unwrap());
    const diff = expectDomainOk(rustBrepBooleanSolids(box, cyl, 'difference').unwrap());

    const housing = expectDomainOk(
      rustBrepHousing({
        size: [4, 2, 1],
        bossX: 1.0,
        bossRadius: 0.3,
        bossHeight: 3.0,
        boreRadius: 0.2,
        label: 'housing',
      }).unwrap(),
    );

    const plate = expectDomainOk(rustBrepBuildBox({ size: [6, 2, 1] }).unwrap());
    const seedHole = expectDomainOk(
      rustBrepBuildCylinder({
        radius: 0.3,
        height: 2,
        frame: makeIdentityFrame([-1.5, 0, 0]),
      }).unwrap(),
    );
    const patternTools = expectDomainOk(
      rustBrepLinearPattern(seedHole, { direction: [1, 0, 0], spacing: 1.5, count: 3 }).unwrap(),
    );
    const drilled = expectDomainOk(
      rustBrepApplyPattern(plate, patternTools, 'difference').unwrap(),
    );

    try {
      const diffVol = expectDomainOk(rustBrepMeasure(diff).unwrap()).volume;
      expect(diffVol).toBeCloseTo(32 - Math.PI * 0.25 * 2, 6);

      const expectedHousing =
        4 * 2 * 1 + Math.PI * 0.3 * 0.3 * (3.0 - 1.0) - Math.PI * 0.2 * 0.2 * 3.0;
      expect(expectDomainOk(rustBrepMeasure(housing).unwrap()).volume).toBeCloseTo(
        expectedHousing,
        6,
      );

      expect(patternTools.length).toBe(3);
      const expectedDrilled = 6 * 2 * 1 - 3 * Math.PI * 0.3 * 0.3 * 1;
      expect(expectDomainOk(rustBrepMeasure(drilled).unwrap()).volume).toBeCloseTo(
        expectedDrilled,
        6,
      );
    } finally {
      for (const s of [box, cyl, diff, housing, plate, seedHole, drilled, ...patternTools]) {
        rustBrepReleaseShape(s);
      }
    }
  });

  it('builds filletBox, draftedPrism, loft, sweep, revolveProfile, tessellates to FXEM, and fits colliders', () => {
    const fbox = expectDomainOk(rustBrepFilletBox({ size: [2, 2, 2], radius: 0.2 }).unwrap());
    const square: readonly RustBrepP2[] = [
      [-1, -1],
      [1, -1],
      [1, 1],
      [-1, 1],
    ];
    const drafted = expectDomainOk(
      rustBrepDraftedPrism({ profile: square, height: 2, angle: 0.15 }).unwrap(),
    );
    const lofted = expectDomainOk(
      rustBrepLoft({
        sections: [
          { profile: square, frame: makeIdentityFrame([0, 0, 0]) },
          {
            profile: [
              [-0.5, -0.5],
              [0.5, -0.5],
              [0.5, 0.5],
              [-0.5, 0.5],
            ],
            frame: makeIdentityFrame([0, 0, 2]),
          },
        ],
        mode: 'ruled',
      }).unwrap(),
    );
    const swept = expectDomainOk(
      rustBrepSweep({
        profile: [
          [-0.25, -0.25],
          [0.25, -0.25],
          [0.25, 0.25],
          [-0.25, 0.25],
        ],
        path: { kind: 'line', o: [0, 0, 0], d: [0, 0, 1] },
        range: [0, 3],
      }).unwrap(),
    );
    const revProf = expectDomainOk(
      rustBrepRevolveProfile({
        start: [1, 0],
        segments: [
          { kind: 'line', to: [2, 0] },
          { kind: 'line', to: [2, 1] },
          { kind: 'line', to: [1, 1] },
          { kind: 'line', to: [1, 0] },
        ],
      }).unwrap(),
    );

    try {
      expect(rustBrepValidate(fbox).unwrap().ok).toBe(true);
      const fboxVol = expectDomainOk(rustBrepMeasure(fbox).unwrap()).volume;
      expect(fboxVol).toBeGreaterThan(7.0);
      expect(fboxVol).toBeLessThan(8.0);

      expect(rustBrepValidate(drafted).unwrap().ok).toBe(true);
      // Frustum of 2x2 base to 1x1 top of height 2 -> V = (2/3)*(4 + 2 + 1) = 14/3.
      expect(expectDomainOk(rustBrepMeasure(lofted).unwrap()).volume).toBeCloseTo(14 / 3, 6);
      expect(expectDomainOk(rustBrepMeasure(swept).unwrap()).volume).toBeCloseTo(0.25 * 3, 6);
      expect(expectDomainOk(rustBrepMeasure(revProf).unwrap()).volume).toBeCloseTo(3 * Math.PI, 6);

      const fxem = expectDomainOk(rustBrepTessellateFxem(fbox, { angle: 0.25 }).unwrap());
      const decoded = decodeFxemToMesh(fxem);
      try {
        expect(decoded.counts().faceCount).toBeGreaterThan(20);
        const wt = expectDomainOk(rustMeshWatertight(decoded).unwrap());
        expect(wt.report.chains.length).toBe(0);
        expect(wt.issues.length).toBe(0);
      } finally {
        decoded.dispose();
      }

      const fit = expectDomainOk(rustBrepColliderFit(fbox).unwrap());
      expect(fit.shapeVolume).toBeCloseTo(fboxVol, 5);
      expect(fit.candidates.some((c) => c.kind === 'box')).toBe(true);
      expect(fit.candidates.some((c) => c.kind === 'sphere')).toBe(true);
    } finally {
      for (const s of [fbox, drafted, lofted, swept, revProf]) rustBrepReleaseShape(s);
    }
  }, 15_000);
});

// =============================================================================
// 4. B-Rep Phase 3C (`brep-quad.ts`)
// =============================================================================

describe('Phase 3C B-Rep Quadrangulation, Blossom Matching & Field Quads', () => {
  it('quadrangulates a box and a holed plate with isoQuadric into valid quad FXEM meshes', () => {
    const box = expectDomainOk(rustBrepBuildBox({ size: [2, 2, 2] }).unwrap());
    const holed = makeHoledPlateBrep();
    try {
      const qBox = expectDomainOk(rustBrepQuadrangulate(box, { size: 0.5 }).unwrap());
      expect(qBox.report.quads).toBeGreaterThanOrEqual(24);
      expect(qBox.report.triangles).toBe(0);
      expect(qBox.report.openEdges).toBe(0);
      expect(qBox.report.scaledJacobian.min).toBeGreaterThan(0.95);
      const boxMesh = decodeFxemToMesh(qBox.fxem);
      boxMesh.dispose();

      const qHoled = expectDomainOk(
        rustBrepQuadrangulate(holed, { size: 0.4, isoQuadric: true }).unwrap(),
      );
      expect(qHoled.report.quads).toBeGreaterThan(0);
      expect(qHoled.report.openEdges).toBe(0);
      expect(qHoled.report.nonManifoldEdges).toBe(0);
      expect(qHoled.report.scaledJacobian.min).toBeGreaterThan(0);
    } finally {
      rustBrepReleaseShape(box);
      rustBrepReleaseShape(holed);
    }
  });

  it('solves minimum-cost perfect matching via Edmonds blossom and rejects impossible odd graphs', () => {
    const res = rustBrepMinCostPerfectMatching(4, [
      { a: 0, b: 1, cost: 1 },
      { a: 2, b: 3, cost: 2 },
      { a: 0, b: 2, cost: 10 },
      { a: 1, b: 3, cost: 10 },
    ]).unwrap();
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.total).toBeCloseTo(3, 9);
      expect(res.mate).toEqual([1, 0, 3, 2]);
    }

    const odd = rustBrepMinCostPerfectMatching(3, [
      { a: 0, b: 1, cost: 1 },
      { a: 1, b: 2, cost: 1 },
      { a: 2, b: 0, cost: 1 },
    ]).unwrap();
    expect(odd.ok).toBe(false);
    if (!odd.ok) {
      expect(odd.reason).toBe('no-perfect-matching');
    }
  });

  it('computes constrained face field, field-aligned trimmed face quads, and fail-closed owned-vertex relaxation', () => {
    const holed = makeHoledPlateBrep();
    try {
      const topFaces = expectDomainOk(
        rustBrepSelectFaces(holed, { normal: { dir: [0, 0, 1], angle: 0.01 } }).unwrap(),
      );
      const topFace = topFaces[0] as number;

      const cf = expectDomainOk(rustBrepConstrainedFaceField(holed, { faces: [topFace] }).unwrap());
      expect(cf.field.site).toBe('face');
      expect(cf.report.alignedEdges).toBeGreaterThan(0);
      expect(cf.faceOf.length).toBeGreaterThan(0);

      const otherFaces = holed.faces.map((_, idx) => idx).filter((idx) => idx !== topFace);
      const isolated = expectDomainOk(rustBrepDeleteFaces(holed, otherFaces).unwrap());
      try {
        const fq = expectDomainOk(
          rustBrepFieldQuads(isolated.shape, 0, {
            spacing: 0.4,
            fallback: 'triangles',
          }).unwrap(),
        );
        expect(fq.report.quads).toBeGreaterThan(0);
        expect(fq.report.minSj).toBeGreaterThan(0);
        expect(fq.fxem.byteLength).toBeGreaterThan(0);
      } finally {
        rustBrepReleaseShape(isolated.shape);
      }
    } finally {
      rustBrepReleaseShape(holed);
    }

    // 2x2 quad grid with perturbed center vertex 4 -> relaxation moves vertex 4 toward (1, 1, 0).
    const quads: readonly (readonly [number, number, number, number])[] = [
      [0, 1, 4, 3],
      [1, 2, 5, 4],
      [3, 4, 7, 6],
      [4, 5, 8, 7],
    ];
    const pos = new Map<number, RustBrepP3>([
      [0, [0, 0, 0]],
      [1, [1, 0, 0]],
      [2, [2, 0, 0]],
      [3, [0, 1, 0]],
      [4, [1.35, 0.7, 0]],
      [5, [2, 1, 0]],
      [6, [0, 2, 0]],
      [7, [1, 2, 0]],
      [8, [2, 2, 0]],
    ]);
    const moved = rustBrepRelaxOwned(quads, [4], pos).unwrap();
    const p4 = moved.get(4);
    expect(p4).toBeDefined();
    expect(p4?.[0]).toBeCloseTo(1, 5);
    expect(p4?.[1]).toBeCloseTo(1, 5);
    expect(p4?.[2]).toBeCloseTo(0, 9);
  });
});

// =============================================================================
// 5. Phase 4 Freeform + Mesh Intersect + Analytic Bake
// =============================================================================

describe('Phase 4 Freeform, Mesh Intersect & Analytic Bake C-ABI wrappers', () => {
  it('computes freeform surfaceField, curvatureShading, zebraStripes, highlightLines, surfaceDeviation, measureEdge, and checkSurfaceQuality', () => {
    const dome = makeSurfaceFromFn(-1, 1, -1, 1, 5, 5, (x, y) => 0.3 * (x * x + y * y), 3, 3);
    const sampled = sampleSurfaceMesh(dome, 6, 6);

    const field = expectDomainOk(rustFfSurfaceField(sampled, [dome]).unwrap());
    expect(field.exactVertices).toBe(49);
    expect(field.gaussian.length).toBe(49);

    const shading = expectDomainOk(rustFfCurvatureShading(field, { kind: 'gaussian' }).unwrap());
    expect(shading.triangles).toBe(72);
    expect(shading.colors.length).toBe(72 * 12);

    const zebra = expectDomainOk(
      rustFfZebraStripes(field, [dome], {
        direction: [0, 0, -1],
        right: [1, 0, 0],
        up: [0, 1, 0],
        width: 0.2,
        refine: 1,
      }).unwrap(),
    );
    expect(zebra.triangles).toBeGreaterThanOrEqual(72);

    const highlights = expectDomainOk(
      rustFfHighlightLines([dome], {
        field: 'section',
        normal: [0, 0, 1],
        step: 0.15,
      }).unwrap(),
    );
    expect(highlights.length).toBeGreaterThan(0);

    const pOn = expectDomainOk(rustNurbsSurfacePoint(dome, 0.5, 0.5).unwrap());
    const devZero = expectDomainOk(
      rustFfSurfaceDeviation([dome], { points: [pOn] }, { tolerance: 1e-3 }).unwrap(),
    );
    expect(devZero.pass).toBe(true);
    expect(devZero.toSurfaces.max).toBeLessThan(1e-6);

    const devFar = expectDomainOk(
      rustFfSurfaceDeviation(
        [dome],
        { points: [[pOn[0], pOn[1], pOn[2] + 0.1]] },
        { tolerance: 1e-3 },
      ).unwrap(),
    );
    expect(devFar.pass).toBe(false);
    expect(devFar.toSurfaces.max).toBeCloseTo(0.1, 3);

    const [leftP, rightP] = expectDomainOk(rustNurbsSurfaceSplit(dome, 'u', 0.5).unwrap());
    const edge = expectDomainOk(rustFfMeasureEdge(leftP, 'u1', rightP, 'u0', 16).unwrap());
    expect(edge.gap).toBeLessThan(1e-9);
    expect(edge.angle).toBeLessThan(1e-5);

    const quality = expectDomainOk(
      rustFfCheckSurfaceQuality({
        surfaces: [
          { name: 'left', surface: leftP },
          { name: 'right', surface: rightP },
        ],
      }).unwrap(),
    );
    expect(quality.pass).toBe(true);
    expect(quality.edges.length).toBe(1);
    expect(quality.edges[0]?.achieved).toBe('G3');
  });

  it('fills an N-sided hole via rustFfFillN and blends/resolves surfaces via rustFfBlendSurfaces and rustFfResolveBlends', () => {
    const fill = expectDomainOk(
      rustFfFillN({ boundaries: makePlanarHexFillBoundaries(), continuity: 'G1' }).unwrap(),
    );
    expect(fill.patches.length).toBe(6);
    expect(fill.residual.length).toBe(12);
    for (const r of fill.residual) {
      expect(r.gap).toBeLessThan(1e-9);
      expect(r.angle).toBeLessThan(1e-4);
    }

    const hood = makeHoodPatch();
    const fender = makeFenderPatch();
    const blend = expectDomainOk(rustFfBlendSurfaces(hood, fender, { radius: 0.004 }).unwrap());
    expect(blend.sides).toEqual(['u1', 'u0']);
    expect(blend.gap).toBeLessThan(5e-5);
    expect(blend.trimA.length).toBeGreaterThanOrEqual(3);
    expect(blend.trimB.length).toBeGreaterThanOrEqual(3);

    const resolved = expectDomainOk(
      rustFfResolveBlends(
        [
          { name: 'hood', surface: hood },
          { name: 'fender', surface: fender },
        ],
        [{ between: ['hood', 'fender'], radius: 0.004, name: 'fillet' }],
      ).unwrap(),
    );
    expect(resolved.patches.length).toBe(3);
    expect(resolved.reports.length).toBe(1);
  });

  it('runs the full patch layout pipeline (resolve -> build -> patches -> check) and freeform splitAlong + appendSurface', () => {
    const roof = makeSurfaceFromFn(
      0,
      1,
      0,
      1,
      6,
      6,
      (x, y) => 0.1 * Math.sin(1.2 * x) + 0.05 * y * y,
      5,
      5,
    );
    const side = makeSurfaceFromFn(
      1.02,
      2,
      0,
      1,
      6,
      6,
      (x, y) => 0.13 + 0.06 * Math.cos(1.5 * x) - 0.02 * y,
      5,
      5,
    );
    const spec: RustFfPatchLayoutSpec = {
      name: 'two-patch',
      patches: [
        {
          id: 'S',
          role: 'secondary',
          degree: [5, 5],
          net: [6, 6],
          surface: side,
          sides: {
            u0: { to: 'P:u1', continuity: 'G2' },
            u1: { free: true },
            v0: { free: true },
            v1: { free: true },
          },
        },
        {
          id: 'P',
          role: 'primary',
          degree: [5, 5],
          net: [6, 6],
          surface: roof,
          sides: {
            v0: { mirror: 'y', continuity: 'G2' },
            u0: { free: true },
          },
        },
      ],
    };

    const resolved = expectDomainOk(rustFfResolveLayout(spec).unwrap());
    expect(resolved.name).toBe('two-patch');
    expect(resolved.edges.length).toBe(1);

    const unbuilt = expectDomainOk(rustFfCheckLayout(resolved, []).unwrap());
    expect(unbuilt.pass).toBe(false);
    expect(unbuilt.issues.some((i) => i.code === 'layout-unbuilt')).toBe(true);

    const built = expectDomainOk(rustFfBuildLayout(resolved).unwrap());
    expect(built.surfaces.size).toBe(2);

    const patches = expectDomainOk(rustFfLayoutPatches(resolved, built.surfaces).unwrap());
    expect(patches.length).toBe(2);

    const checked = expectDomainOk(
      rustFfCheckLayout(resolved, [], {}, { built: built.surfaces, fits: built.fits }).unwrap(),
    );
    expect(checked.pass).toBe(true);

    const split = expectDomainOk(
      rustFfSplitAlong(
        { name: 'hood', surface: roof },
        { iso: 'u', t: 0.5 },
        { gap: 0.01, names: ['hood_left', 'hood_right'] },
      ).unwrap(),
    );
    expect(split.a.name).toBe('hood_left');
    expect(split.b.name).toBe('hood_right');

    const tess = expectDomainOk(
      rustFfAppendSurface(undefined, {
        patches: [split.a, split.b],
        chord: 0.01,
        angle: 15,
      }).unwrap(),
    );
    const decoded = decodeFxemToMesh(tess.fxem);
    try {
      expect(decoded.counts().faceCount).toBeGreaterThan(0);
    } finally {
      decoded.dispose();
    }
  });

  it('detects exact triangle contacts and intersecting FXEM mesh face contacts', () => {
    const triA: readonly RustNurbsVec3[] = [
      [0, 0, 0],
      [2, 0, 0],
      [0, 2, 0],
    ];
    const triCross: readonly RustNurbsVec3[] = [
      [0.5, 0.5, -1],
      [0.5, 0.5, 1],
      [1.5, 0.5, 0],
    ];
    const triTouch: readonly RustNurbsVec3[] = [
      [0.5, 0.5, 0],
      [0.5, 0.5, 1],
      [1.5, 0.5, 1],
    ];
    const triFar: readonly RustNurbsVec3[] = [
      [0, 0, 3],
      [2, 0, 3],
      [0, 2, 3],
    ];

    expect(rustTriangleContact(triA, triCross).unwrap()).toBe('cross');
    expect(rustTriangleContact(triA, triTouch).unwrap()).toBe('touch');
    expect(rustTriangleContact(triA, triFar).unwrap()).toBe('none');

    const mesh = createRustEditMesh().unwrap();
    try {
      mesh.box({ size: [1, 1, 1], center: [0, 0, 0] }).unwrap();
      mesh.box({ size: [1, 1, 1], center: [0.5, 0.25, 0.25] }).unwrap();
      const fxem = rustMeshEncodeFxem(mesh).unwrap();
      const contacts = rustMeshFaceContacts(fxem, { tolerance: 1e-6, limit: 64 }).unwrap();
      expect(contacts.total).toBeGreaterThan(0);
      expect(contacts.contacts.some((c) => c.contact === 'cross')).toBe(true);
    } finally {
      mesh.dispose();
    }
  });

  it('attaches verified analytic NURBS patches to a full bake session, solves overrides, and deactivates on mismatch', () => {
    const baseMesh = makeTaggedAnalyticQuadMesh(0.0, 'panel');
    const detailMesh = makeTaggedAnalyticQuadMesh(0.1, 'panel');
    try {
      const baseFxem = rustMeshEncodeFxem(baseMesh).unwrap();
      const detailFxem = rustMeshEncodeFxem(detailMesh).unwrap();
      const baseSurf = exportBakeSurfaceInput(baseMesh);
      const detailSurf = exportBakeSurfaceInput(detailMesh);
      const params = makeAnalyticBakeParams(16, 16);

      const prep = rustBakePrepareFull(
        baseFxem,
        detailFxem,
        baseSurf,
        detailSurf,
        params,
        1_000_000,
      ).unwrap();
      expect(prep.ok).toBe(true);
      if (!prep.ok) return;
      const handle = prep.value.handle;
      try {
        const attach = rustBakeAnalyticAttachFull(handle, {
          detailFxem,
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
        }).unwrap();
        expect(attach.ok).toBe(true);
        if (!attach.ok) return;
        expect(attach.value.mismatches.length).toBe(0);
        expect(attach.value.needRay).toBe(false);
        expect(attach.value.groups[0]?.analytic).toBe(true);

        const rowOverrides = rustBakeAnalyticSolveSamplesFull(handle, {
          kind: 'rows',
          rows: [0],
        }).unwrap();
        expect(rowOverrides.ok).toBe(true);
        if (rowOverrides.ok) {
          expect(rowOverrides.value.length).toBe(144);
          expect(rowOverrides.value[0]?.height).toBeCloseTo(0.1, 6);
          expect(rowOverrides.value[0]?.normal[1]).toBeCloseTo(1, 6);
        }

        const subsamples = rustBakeRasterAnalyticFull(handle, [0], new Uint8Array([1])).unwrap();
        const sampleOverrides = rustBakeAnalyticSolveSamplesFull(handle, {
          kind: 'samples',
          samples: subsamples,
        }).unwrap();
        expect(sampleOverrides.ok).toBe(true);
        if (sampleOverrides.ok) {
          expect(sampleOverrides.value.length).toBe(144);
        }

        const baked = rustBakeRowsFull(handle, [0], {
          budgetLimit: 1_000_000,
          analyticEnabled: true,
          analyticNeedRay: false,
        }).unwrap();
        expect(baked.ok).toBe(true);
        if (baked.ok) {
          expect(baked.value.counts[5]).toBe(144);
        }

        // Re-attaching with a displaced patch descriptor deactivates the analytic group.
        const badAttach = rustBakeAnalyticAttachFull(handle, {
          detailFxem,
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
        }).unwrap();
        expect(badAttach.ok).toBe(true);
        if (badAttach.ok) {
          expect(badAttach.value.groups[0]?.analytic).toBe(false);
        }
      } finally {
        rustBakeDisposeFull(handle);
      }
    } finally {
      baseMesh.dispose();
      detailMesh.dispose();
    }
  });
});
