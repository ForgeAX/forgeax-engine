import { readFileSync } from 'node:fs';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  createRustEditMesh,
  createRustPartSetFromMesh,
  createRustPartSetFromSoups,
  createRustTriangleBvh,
  createRustTriangleBvhFromFlat,
  initModelingKernelWasmSync,
  liveRustMeshCount,
  liveRustTriangleBvhCount,
  modelingKernelWasmUrl,
  RUST_IDENTITY_AFFINE,
  RUST_MIN_WALL_TRAVEL,
  RUST_PAIR_FLAG_CROSSING,
  RUST_PAIR_FLAG_SAME,
  type RustAffine,
  type RustEditMesh,
  type RustMotionBound,
  type RustNurbsSurface,
  type RustViewFrame,
  rustDrawingHlrMeshViewLines,
  rustDrawingHlrWithoutCovered,
  rustDrawingMaskFill,
  rustDrawingMaskIoU,
  rustDrawingPerspectiveIoU,
  rustDrawingSilhouetteIoU,
  rustFreeformAppendSurfaceMesh,
  rustMeshBooleanOpFull,
  rustMeshEdgeConnectedFaceGroups,
  rustMeshEdgeConnectedFaces,
  rustMeshEdgeKinds,
  rustMeshExportWithSurface,
  rustMeshExtractFaces,
  rustMeshShells,
  rustMeshVertexComponents,
  rustMeshWindingNumber,
  rustPartApproachTravel,
  rustPartExitDistance,
  rustPartNearestDistance,
  rustPartRayHit,
  rustPartSetOverlappingPairs,
  rustPartSetPartGroups,
  rustPartSetScanIntervalKeep,
  rustPartSetScanPathSamples,
  rustPartSetTestPose,
  rustPartWallThickness,
  rustRaster2dDownsample,
  rustRaster2dFillDisk,
  rustRaster2dFillRings,
  rustRaster2dStrokePolyline,
  rustRaster2dStrokeRing,
  rustTrimCopyBaked,
  rustTrimHeightfieldMaps,
  rustTrimNormalizeCurvature,
  rustTrimPadRegionFloat32,
  rustTrimPadRegionRgba8,
  rustTrimRasterizeUv,
  rustUvCheckerRgba8,
  rustUvFaceOwners,
  rustUvHeatmapRgba8,
} from '../index';

const EDGE_SHARP = 1;
const EDGE_SEAM = 2;
const FACE_ROLE_DETAIL = 1 << 2;
const FACE_FLOAT = 16;
const EDGE_KIND_HARD = 4;
const EDGE_KIND_SMOOTH = 16;

beforeAll(() => {
  initModelingKernelWasmSync(readFileSync(modelingKernelWasmUrl()));
});

// ---- Shared Geometry & Domain Helpers ---------------------------------------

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

function aliveFaces(mesh: RustEditMesh): number[] {
  const v = mesh.views();
  const out: number[] = [];
  for (let f = 0; f < v.faceHighWater; f++) {
    if (((v.fGen[f] as number) & 0x8000_0000) !== 0) out.push(f);
  }
  return out;
}

function collectFaceHalves(mesh: RustEditMesh, face: number): number[] {
  const v = mesh.views();
  const start = v.fHalf[face] as number;
  const halves: number[] = [];
  let h = start;
  for (let guard = 0; guard < 32; guard++) {
    halves.push(h);
    h = v.hNext[h] as number;
    if (h === start) break;
  }
  return halves;
}

function makeBoxMesh(
  size: readonly [number, number, number],
  center: readonly [number, number, number] = [0, 0, 0],
): RustEditMesh {
  const mesh = createRustEditMesh().unwrap();
  mesh.box({ size, center }).unwrap();
  return mesh;
}

function makeUvBoxMesh(
  size: readonly [number, number, number],
  center: readonly [number, number, number] = [0, 0, 0],
): RustEditMesh {
  const mesh = makeBoxMesh(size, center);
  mesh.projectUv(aliveFaces(mesh), { mode: 'box', axis: 'y', scale: 1 }).unwrap();
  return mesh;
}

function translateAffine(tx: number, ty: number, tz: number): RustAffine {
  return [1, 0, 0, tx, 0, 1, 0, ty, 0, 0, 1, tz];
}

function makeQuarterCylinderPatch(radius: number, z0: number, z1: number): RustNurbsSurface {
  const w = Math.SQRT1_2;
  return {
    degreeU: 2,
    degreeV: 1,
    points: [
      [
        [radius, 0, z0],
        [radius, 0, z1],
      ],
      [
        [radius, radius, z0],
        [radius, radius, z1],
      ],
      [
        [0, radius, z0],
        [0, radius, z1],
      ],
    ],
    weights: [
      [1, 1],
      [w, w],
      [1, 1],
    ],
    knotsU: [0, 0, 0, 1, 1, 1],
    knotsV: [0, 0, 1, 1],
  };
}

function maxRadialNormalErrorDeg(position: Float32Array, normal: Float32Array): number {
  let worst = 0;
  for (let i = 0; i < position.length / 3; i++) {
    const rx = position[3 * i] as number;
    const ry = position[3 * i + 1] as number;
    const len = Math.hypot(rx, ry);
    if (len < 1e-8) continue;
    const nx = normal[3 * i] as number;
    const ny = normal[3 * i + 1] as number;
    const dot = Math.min(1, Math.abs((rx * nx + ry * ny) / len));
    const deg = (Math.acos(dot) * 180) / Math.PI;
    if (deg > worst) worst = deg;
  }
  return worst;
}

function setFaceFlagBits(mesh: RustEditMesh, faces: readonly number[], bits: number): void {
  const v = mesh.views();
  for (const f of faces) {
    v.fFlags[f] = (v.fFlags[f] as number) | bits;
  }
}

function countFloatingFaces(mesh: RustEditMesh): number {
  const v = mesh.views();
  let count = 0;
  for (const f of aliveFaces(mesh)) {
    if (((v.fFlags[f] as number) & FACE_FLOAT) !== 0) count++;
  }
  return count;
}

function makeBoxSoup(
  cx: number,
  cy: number,
  cz: number,
  sx: number,
  sy: number,
  sz: number,
): { readonly pos: Float64Array; readonly tris: Uint32Array } {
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

function computeSignedVolume(mesh: RustEditMesh): number {
  const v = mesh.views();
  let sum = 0;
  for (const f of aliveFaces(mesh)) {
    const halves = collectFaceHalves(mesh, f);
    if (halves.length < 3) continue;
    const v0 = v.hVert[halves[0] as number] as number;
    const x0 = v.pos[v0 * 3] as number;
    const y0 = v.pos[v0 * 3 + 1] as number;
    const z0 = v.pos[v0 * 3 + 2] as number;
    for (let i = 1; i + 1 < halves.length; i++) {
      const va = v.hVert[halves[i] as number] as number;
      const vb = v.hVert[halves[i + 1] as number] as number;
      const ax = v.pos[va * 3] as number;
      const ay = v.pos[va * 3 + 1] as number;
      const az = v.pos[va * 3 + 2] as number;
      const bx = v.pos[vb * 3] as number;
      const by = v.pos[vb * 3 + 1] as number;
      const bz = v.pos[vb * 3 + 2] as number;
      sum += x0 * (ay * bz - az * by) + y0 * (az * bx - ax * bz) + z0 * (ax * by - ay * bx);
    }
  }
  return sum / 6;
}

// =============================================================================
// W1.1 Export Surface Normals & Edge Kinds
// =============================================================================

describe('W1.1 rustMeshExportWithSurface and rustMeshEdgeKinds', () => {
  it('evaluates exact NURBS surface normals via surfacesJson and live transferMesh handle', () => {
    const startMeshes = liveRustMeshCount();
    const cylPatch = makeQuarterCylinderPatch(0.3, 0, 0.2);
    const cylMesh = createRustEditMesh().unwrap();
    const dome = createRustEditMesh().unwrap();
    const grid = createRustEditMesh().unwrap();

    try {
      expectDomainOk(
        rustFreeformAppendSurfaceMesh(cylMesh, {
          patches: [{ name: 'barrel', surface: cylPatch }],
          chord: 0.002,
        }).unwrap(),
      );
      cylMesh.projectUv(aliveFaces(cylMesh), { mode: 'box', axis: 'y', scale: 1 }).unwrap();

      const surfacesJson = JSON.stringify([{ name: 'barrel', surface: cylPatch }]);
      const surfaceOut = rustMeshExportWithSurface(
        cylMesh,
        JSON.stringify({ normals: { mode: 'surface' }, compact: true }),
        { surfacesJson },
      ).unwrap();
      expect(surfaceOut.ok).toBe(true);
      if (!surfaceOut.ok) throw new Error('expected surface export ok');
      expect(surfaceOut.packet.vertexCount).toBeGreaterThan(0);
      expect(
        maxRadialNormalErrorDeg(surfaceOut.packet.position, surfaceOut.packet.normal),
      ).toBeLessThan(0.1);

      // Live transferMesh handle (bypasses FXEM decode) and produces deterministic packets.
      dome.sphere({ radius: 2, widthSegments: 24, heightSegments: 12, center: [0, -1.9, 0] });
      dome.projectUv(aliveFaces(dome), { mode: 'box', axis: 'y', scale: 1 }).unwrap();
      grid.plane({
        width: 1,
        height: 1,
        widthSegments: 4,
        heightSegments: 4,
        center: [0, 0.05, 0],
      });
      grid.projectUv(aliveFaces(grid), { mode: 'box', axis: 'y', scale: 1 }).unwrap();

      const transferOpts = JSON.stringify({
        normals: { mode: 'transfer', sourceNormals: { mode: 'surface' } },
      });
      const transferA = rustMeshExportWithSurface(grid, transferOpts, {
        transferMesh: dome,
      }).unwrap();
      const transferB = rustMeshExportWithSurface(grid, transferOpts, {
        transferMesh: dome,
      }).unwrap();
      expect(transferA.ok).toBe(true);
      expect(transferB.ok).toBe(true);
      if (!transferA.ok || !transferB.ok) throw new Error('expected transfer export ok');
      expect(Array.from(transferA.packet.normal)).toEqual(Array.from(transferB.packet.normal));
      // Transferred normals on grid above the sphere pole point mostly along +Y.
      expect(transferA.packet.normal[1] as number).toBeGreaterThan(0.8);
    } finally {
      cylMesh.dispose();
      dome.dispose();
      grid.dispose();
    }
    expect(liveRustMeshCount()).toBe(startMeshes);
  });

  it('reports surface contract diagnostics and classifies edge kinds under normal modes', () => {
    const startMeshes = liveRustMeshCount();
    const asset = createRustEditMesh().unwrap();
    const cube = makeBoxMesh([1, 1, 1]);

    try {
      // Build a 1-face XY plane with uv0, uv1 in zone [0, 0], and valid vertex color.
      asset.plane({ width: 1, height: 1, widthSegments: 1, heightSegments: 1 }).unwrap();
      const faces = aliveFaces(asset);
      asset.tagFaces(faces, 'hull').unwrap();
      const halves = collectFaceHalves(asset, faces[0] as number);
      const uvs: readonly (readonly [number, number])[] = [
        [0.1, 0.1],
        [0.9, 0.1],
        [0.9, 0.9],
        [0.1, 0.9],
      ];
      for (let i = 0; i < halves.length; i++) {
        const h = halves[i] as number;
        const uv = uvs[i % 4] as readonly [number, number];
        asset.setCorner('uv0', h, uv);
        asset.setCorner('uv1', h, uv);
        asset.setCorner('color', h, [0.5, 0.5, 0.5, 1.0]);
      }

      const contractOpts = JSON.stringify({
        compact: true,
        surface: { zones: { hull: [0, 0] } },
      });
      const cleanExp = rustMeshExportWithSurface(asset, contractOpts).unwrap();
      expect(cleanExp.ok).toBe(true);
      if (!cleanExp.ok) {
        throw new Error(`expected clean contract export ok: ${cleanExp.error.message}`);
      }
      expect(cleanExp.packet.reportJson).not.toContain('color-range');

      // Introduce an out-of-range vertex color value (> 1.0).
      asset.setCorner('color', halves[0] as number, [1.5, 0, 0, 1]);
      const badExp = rustMeshExportWithSurface(asset, contractOpts).unwrap();
      expect(badExp.ok).toBe(true);
      if (!badExp.ok) throw new Error('expected diagnostic contract export ok');
      expect(badExp.packet.reportJson).toContain('"check":"color-range"');

      // Classify edges on a planar-UV box under default autoSmooth vs seam-bounded split.
      cube.projectUv(aliveFaces(cube), { mode: 'planar', axis: 'z', scale: 1 }).unwrap();
      cube.markEdges([0], EDGE_SHARP, true).unwrap();

      const hardRes = rustMeshEdgeKinds(
        cube,
        JSON.stringify({ mode: 'autoSmooth', angle: 45 }),
      ).unwrap();
      const seamRes = rustMeshEdgeKinds(
        cube,
        JSON.stringify({ mode: 'autoSmooth', angle: 45, split: 'seams' }),
      ).unwrap();
      expect(hardRes.ok).toBe(true);
      expect(seamRes.ok).toBe(true);
      if (!hardRes.ok || !seamRes.ok) throw new Error('expected edgeKinds ok');

      const hardCount = Array.from(hardRes.kinds).filter((k) => (k & EDGE_KIND_HARD) !== 0).length;
      const seamHardCount = Array.from(seamRes.kinds).filter(
        (k) => (k & EDGE_KIND_HARD) !== 0,
      ).length;
      const seamSmoothCount = Array.from(seamRes.kinds).filter(
        (k) => (k & EDGE_KIND_SMOOTH) !== 0,
      ).length;
      expect(hardCount).toBe(12);
      expect(seamHardCount).toBe(0);
      expect(seamSmoothCount).toBe(12);

      // Malformed normal mode JSON returns structured domain error.
      const invalidKinds = rustMeshEdgeKinds(cube, '{"mode":"invalidMode"}').unwrap();
      expect(invalidKinds.ok).toBe(false);
    } finally {
      asset.dispose();
      cube.dispose();
    }
    expect(liveRustMeshCount()).toBe(startMeshes);
  });
});

// =============================================================================
// W1.2 Full Boolean & Extract Faces
// =============================================================================

describe('W1.2 rustMeshBooleanOpFull and rustMeshExtractFaces', () => {
  it('runs union, difference with hole, details omit/float/weld, and error contracts', () => {
    const startMeshes = liveRustMeshCount();
    const unionHost = makeBoxMesh([1, 1, 1], [0, 0, 0]);
    const unionTool = makeBoxMesh([1, 1, 1], [0.5, 0, 0]);
    const diffHost = makeBoxMesh([2, 1, 2], [0, 0, 0]);
    const holeTool = createRustEditMesh().unwrap();
    const detailHost = makeBoxMesh([1, 1, 1], [0, 0, 0]);
    const detailBolt = makeBoxMesh([0.2, 0.2, 0.2], [0.5, 0.5, 0]);
    const boltCutter = makeBoxMesh([0.3, 0.3, 0.3], [0.5, 0.5, 0]);
    const weldHost = makeBoxMesh([1, 1, 1], [0, 0, 0]);
    const floatOnly = makeBoxMesh([1, 1, 1], [0, 0, 0]);
    const smallTool = makeBoxMesh([0.5, 0.5, 0.5], [0.2, 0, 0]);

    try {
      // 1. Union of two overlapping unit cubes -> volume 1.5.
      const unionRes = expectDomainOk(
        rustMeshBooleanOpFull(unionHost, unionTool, { operation: 'union' }).unwrap(),
      );
      expect(unionRes.status).toBe('ok');
      expect(computeSignedVolume(unionHost)).toBeCloseTo(1.5, 5);

      // 2. Difference with a vertical through-hole cylinder.
      holeTool
        .cylinder({ radiusTop: 0.3, radiusBottom: 0.3, height: 2, radialSegments: 16 })
        .unwrap();
      const cylVol = computeSignedVolume(holeTool);
      const diffRes = expectDomainOk(
        rustMeshBooleanOpFull(diffHost, holeTool, {
          operation: 'difference',
          label: 'bore',
        }).unwrap(),
      );
      expect(diffRes.status).toBe('ok');
      expect(diffRes.names.labels).toContain('bore');
      expect(computeSignedVolume(diffHost)).toBeCloseTo(4 - cylVol * 0.5, 4);

      // 3. PartRole::Detail modes: 'omit', 'float', and 'weld'.
      setFaceFlagBits(detailBolt, aliveFaces(detailBolt), FACE_ROLE_DETAIL);

      const omitRes = expectDomainOk(
        rustMeshBooleanOpFull(detailHost, detailBolt, {
          operation: 'union',
          details: 'omit',
        }).unwrap(),
      );
      expect(omitRes.roles.omitted).toBe(6);
      expect(detailHost.counts().faceCount).toBe(6);

      const floatRes = expectDomainOk(
        rustMeshBooleanOpFull(detailHost, detailBolt, {
          operation: 'union',
          details: 'float',
          label: 'bolt',
          material: 'steel',
        }).unwrap(),
      );
      expect(floatRes.roles.float).toBe(6);
      expect(detailHost.counts().faceCount).toBe(12);
      expect(countFloatingFaces(detailHost)).toBe(6);

      // Floated passengers survive a subsequent difference cut through them.
      const cutRes = expectDomainOk(
        rustMeshBooleanOpFull(detailHost, boltCutter, { operation: 'difference' }).unwrap(),
      );
      expect(cutRes.status).toBe('ok');
      expect(countFloatingFaces(detailHost)).toBe(6);

      // Explicit details: 'weld' merges the detail solid instead of floating/omitting it.
      const weldRes = expectDomainOk(
        rustMeshBooleanOpFull(weldHost, detailBolt, {
          operation: 'union',
          details: 'weld',
        }).unwrap(),
      );
      expect(weldRes.status).toBe('ok');
      expect(countFloatingFaces(weldHost)).toBe(0);
      expect(computeSignedVolume(weldHost)).toBeGreaterThan(1.0);

      // 4. Error contract: floating-only target fails with model-precondition and leaves target intact.
      setFaceFlagBits(floatOnly, aliveFaces(floatOnly), FACE_FLOAT);
      const preFaces = floatOnly.counts().faceCount;
      const errOutcome = rustMeshBooleanOpFull(floatOnly, smallTool, {
        operation: 'union',
      }).unwrap();
      expect(errOutcome.ok).toBe(false);
      if (errOutcome.ok) throw new Error('expected floating-only boolean error');
      expect(errOutcome.error.code).toBe('model-precondition');
      expect(errOutcome.error.hint ?? '').toContain('markFloat');
      expect(floatOnly.counts().faceCount).toBe(preFaces);
    } finally {
      unionHost.dispose();
      unionTool.dispose();
      diffHost.dispose();
      holeTool.dispose();
      detailHost.dispose();
      detailBolt.dispose();
      boltCutter.dispose();
      weldHost.dispose();
      floatOnly.dispose();
      smallTool.dispose();
    }
    expect(liveRustMeshCount()).toBe(startMeshes);
  });

  it('supports operandFaces FaceSelector subset and rustMeshExtractFaces', () => {
    const startMeshes = liveRustMeshCount();
    const combined = makeBoxMesh([0.4, 0.04, 0.25], [0, 0, 0]);
    const source = makeUvBoxMesh([1, 1, 1], [0, 0, 0]);
    let extracted: RustEditMesh | undefined;

    try {
      const beforeCount = aliveFaces(combined).length;
      const toolTag = combined.internTag('tool', true);
      combined
        .cylinder({
          radiusTop: 0.02,
          radiusBottom: 0.02,
          height: 0.1,
          radialSegments: 12,
          tag: toolTag,
        })
        .unwrap();
      const toolFaces = aliveFaces(combined).slice(beforeCount);

      const subsetRes = expectDomainOk(
        rustMeshBooleanOpFull(combined, undefined, {
          operation: 'difference',
          label: 'bore',
          operandFaces: toolFaces,
        }).unwrap(),
      );
      expect(subsetRes.status).toBe('ok');
      const prismArea = 6 * 0.02 * 0.02 * Math.sin((2 * Math.PI) / 12);
      const expectedVol = 0.4 * 0.04 * 0.25 - prismArea * 0.04;
      expect(computeSignedVolume(combined)).toBeCloseTo(expectedVol, 7);

      // Extract 2 tagged faces with attributes into a fresh RustEditMesh handle.
      const srcFaces = aliveFaces(source);
      source.tagFaces([srcFaces[0] as number, srcFaces[1] as number], 'panel').unwrap();
      source.setMaterial([srcFaces[0] as number, srcFaces[1] as number], 'metal').unwrap();

      const extractRes = rustMeshExtractFaces(source, [
        srcFaces[0] as number,
        srcFaces[1] as number,
      ]).unwrap();
      extracted = extractRes.mesh;
      expect(extracted.counts().faceCount).toBe(2);
      expect(extractRes.names.tags).toContain('panel');
      expect(extractRes.names.materials).toContain('metal');
    } finally {
      extracted?.dispose();
      combined.dispose();
      source.dispose();
    }
    expect(liveRustMeshCount()).toBe(startMeshes);
  });
});

// =============================================================================
// W1.3 Interference Motion Queries
// =============================================================================

describe('W1.3 Interference Motion PartSet WASM exports', () => {
  it('evaluates nearestDistance, rayHit, exitDistance, wallThickness, and approachTravel', () => {
    const soupA = makeBoxSoup(0, 0, 0, 1, 1, 1);
    const soupB = makeBoxSoup(1.4, 0, 0, 1, 1, 1);
    const partSet = createRustPartSetFromSoups([
      { name: 'a', closed: true, pos: soupA.pos, tris: soupA.tris },
      { name: 'b', closed: true, pos: soupB.pos, tris: soupB.tris },
    ]).unwrap();

    try {
      expect(rustPartNearestDistance(partSet, 0, [1.5, 0, 0]).unwrap()).toBeCloseTo(1.0, 5);
      expect(rustPartNearestDistance(partSet, 0, [0.5, 0, 0]).unwrap()).toBeCloseTo(0.0, 5);

      const hit = rustPartRayHit(partSet, 0, [-2, 0, 0], [1, 0, 0], 10).unwrap();
      expect(hit).not.toBeNull();
      expect(hit?.t).toBeCloseTo(1.5, 5);

      const miss = rustPartRayHit(partSet, 0, [-2, 5, 0], [1, 0, 0], 10).unwrap();
      expect(miss).toBeNull();

      // From center of unit cube along +X -> exits at x = 0.5.
      expect(rustPartExitDistance(partSet, 0, [0, 0, 0], [1, 0, 0]).unwrap()).toBeCloseTo(0.5, 5);

      // Unit cube wall thickness is 1.0 (well above RUST_MIN_WALL_TRAVEL).
      const wall = rustPartWallThickness(partSet, 0).unwrap();
      expect(wall).toBeGreaterThan(RUST_MIN_WALL_TRAVEL);
      expect(wall).toBeCloseTo(1.0, 4);

      // Approach travel between part A at x=0 and part B at x=1.4 (gap = 0.4).
      const motionA: RustMotionBound = { linear: 0.4, turns: [] };
      const motionB: RustMotionBound = {
        linear: 0.2,
        turns: [{ angle: 0.1, origin: [1.4, 0, 0], axis: [0, 1, 0] }],
      };
      const travel = rustPartApproachTravel(
        partSet,
        0,
        RUST_IDENTITY_AFFINE,
        1,
        RUST_IDENTITY_AFFINE,
        motionA,
        motionB,
        { reach: 0.01 },
      ).unwrap();
      expect(travel).toBeGreaterThan(0.5);
      expect(Number.isFinite(travel)).toBe(true);

      // Exceeding maxTravel returns Infinity; tiny motion that cannot close the gap returns 0.
      const exceeded = rustPartApproachTravel(
        partSet,
        0,
        RUST_IDENTITY_AFFINE,
        1,
        RUST_IDENTITY_AFFINE,
        motionA,
        motionB,
        { reach: 0.01, maxTravel: 0.1 },
      ).unwrap();
      expect(exceeded).toBe(Number.POSITIVE_INFINITY);

      const safe = rustPartApproachTravel(
        partSet,
        0,
        RUST_IDENTITY_AFFINE,
        1,
        RUST_IDENTITY_AFFINE,
        { linear: 0.05, turns: [] },
        { linear: 0.05, turns: [] },
        { reach: 0.01 },
      ).unwrap();
      expect(safe).toBe(0);
    } finally {
      partSet.dispose();
    }
  });

  it('evaluates overlappingPairs, testPose, partGroups, scanIntervalKeep, and scanPathSamples', () => {
    const startMeshes = liveRustMeshCount();
    const asm = createRustEditMesh().unwrap();

    try {
      const tagA = asm.internTag('partA', true);
      const tagB = asm.internTag('partB', true);
      const tagC = asm.internTag('partC', true);
      asm.box({ size: [1, 1, 1], center: [0, 0, 0], tag: tagA }).unwrap();
      asm.box({ size: [1, 1, 1], center: [1.0, 0, 0], tag: tagB }).unwrap();
      asm.box({ size: [1, 1, 1], center: [4.0, 0, 0], tag: tagC }).unwrap();

      const partSet = createRustPartSetFromMesh(asm, ['partA', 'partB', 'partC']).unwrap();
      try {
        const restPoses = [RUST_IDENTITY_AFFINE, RUST_IDENTITY_AFFINE, RUST_IDENTITY_AFFINE];

        // partA [-0.5, 0.5] touches partB [0.5, 1.5]; partC [3.5, 4.5] is far away.
        const overlap = rustPartSetOverlappingPairs(partSet, restPoses, 0.01, 0).unwrap();
        expect(overlap).toEqual([[0, 1]]);

        // testPose with relative override pushing partB into partA by -0.2 along X -> confirmed hit.
        const poseRep = rustPartSetTestPose(
          partSet,
          restPoses,
          [],
          { tolerance: 1e-4, suggest: true },
          [{ a: 0, b: 1, relative: translateAffine(-0.2, 0, 0) }],
        ).unwrap();
        expect(poseRep.pass).toBe(false);
        expect(poseRep.confirmed).toBe(1);
        expect(poseRep.pairs[0]?.parts).toEqual(['partA', 'partB']);

        // partGroups: 3 parts, pairFlags 3x3 matrix (9 bytes); crossing pair (0,1) records touching.
        const pairFlags = new Uint8Array(9);
        pairFlags[0 * 3 + 1] = RUST_PAIR_FLAG_SAME | RUST_PAIR_FLAG_CROSSING;
        pairFlags[1 * 3 + 0] = RUST_PAIR_FLAG_SAME | RUST_PAIR_FLAG_CROSSING;
        pairFlags[1 * 3 + 2] = RUST_PAIR_FLAG_CROSSING;
        pairFlags[2 * 3 + 1] = RUST_PAIR_FLAG_CROSSING;
        const groups = rustPartSetPartGroups(partSet, restPoses, pairFlags, [0], 0.05).unwrap();
        expect(groups.group.length).toBe(3);
        expect(groups.group[0]).toBe(groups.group[1]);
        expect(groups.group[2]).not.toBe(groups.group[0]);
        expect(groups.touching).toEqual([[0, 1]]);

        // scanIntervalKeep: pair 0 (gap 0.05, travel 0.5 > maxTravel 0.2) kept; pair 1 (gap 3.0) culled.
        const keep = rustPartSetScanIntervalKeep(
          partSet,
          [
            {
              pairIndex: 0,
              partA: 0,
              partB: 1,
              rel: translateAffine(0.05, 0, 0),
              motionA: { linear: 0.25, turns: [] },
              motionB: { linear: 0.25, turns: [] },
            },
            {
              pairIndex: 1,
              partA: 0,
              partB: 2,
              rel: RUST_IDENTITY_AFFINE,
              motionA: { linear: 0.25, turns: [] },
              motionB: { linear: 0.25, turns: [] },
            },
          ],
          { maxTravel: 0.2, clearance: 0.1 },
        ).unwrap();
        expect(keep).toEqual([0]);

        // scanPathSamples across two samples: u=0 separated, u=1 overlapping partA/partB.
        const scan = rustPartSetScanPathSamples(partSet, {
          pairs: [
            { a: 0, b: 1 },
            { a: 0, b: 2 },
          ],
          samples: [
            {
              u: 0,
              poses: [RUST_IDENTITY_AFFINE, translateAffine(0.2, 0, 0), RUST_IDENTITY_AFFINE],
              activePairs: [0, 1],
              exact: true,
            },
            {
              u: 1,
              poses: [RUST_IDENTITY_AFFINE, translateAffine(-0.2, 0, 0), RUST_IDENTITY_AFFINE],
              activePairs: [0, 1],
              exact: true,
            },
          ],
          tolerance: 1e-4,
          clearance: 0.5,
          maxTravel: 1.0,
          suggest: true,
          intervals: [
            [
              {
                pairIndex: 0,
                partA: 0,
                partB: 1,
                rel: RUST_IDENTITY_AFFINE,
                motionA: { linear: 0.2, turns: [] },
                motionB: { linear: 0.2, turns: [] },
                checkDips: true,
                samplePair: [0, 1],
              },
            ],
          ],
        }).unwrap();
        expect(scan.summaries.length).toBe(2);
        expect(scan.summaries[0]?.confirmed).toBe(0);
        expect(scan.summaries[1]?.confirmed).toBe(1);
        expect(scan.entries.length).toBeGreaterThanOrEqual(2);
        expect(scan.pairStates.length).toBe(2);
        expect(scan.intervalKeep.length).toBe(1);
      } finally {
        partSet.dispose();
      }
    } finally {
      asm.dispose();
    }
    expect(liveRustMeshCount()).toBe(startMeshes);
  });
});

// =============================================================================
// W2.1 TriangleBvh Handle
// =============================================================================

describe('W2.1 RustTriangleBvh handle lifecycle and queries', () => {
  it('builds indexed and flat BVHs, runs raycast/nearest single & batch, and leaks zero handles', () => {
    const startCount = liveRustTriangleBvhCount().unwrap();
    const box = makeBoxSoup(0, 0, 0, 2, 2, 2);
    const flatQuad = new Float32Array([-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, -1, 0, 1, 1, 0, -1, 1, 0]);

    const indexedBvh = createRustTriangleBvh(box.pos, box.tris).unwrap();
    const flatBvh = createRustTriangleBvhFromFlat(flatQuad, { median: true }).unwrap();

    try {
      expect(liveRustTriangleBvhCount().unwrap()).toBe(startCount + 2);

      const info0 = indexedBvh.info().unwrap();
      expect(info0.triangles).toBe(12);
      expect(info0.nodes).toBeGreaterThan(0);

      // Single raycast hitting strictly inside one triangle of -X face at x = -1 -> t = 4.
      const rayOrigin = [-5, 0.25, -0.25] as const;
      const hit = indexedBvh.raycast(rayOrigin, [1, 0, 0], 20, { minT: 1e-4 }).unwrap();
      expect(hit).toBeDefined();
      expect(hit?.t).toBeCloseTo(4, 5);
      expect(hit?.point[0]).toBeCloseTo(-1, 5);

      const anyHit = indexedBvh
        .raycast(rayOrigin, [1, 0, 0], 20, { anyHit: true, cullBackface: true })
        .unwrap();
      expect(anyHit).toBeDefined();

      const miss = indexedBvh.raycast([-5, 5, 0], [1, 0, 0], 20).unwrap();
      expect(miss).toBeUndefined();

      expect(indexedBvh.info().unwrap().visits).toBeGreaterThan(0);
      indexedBvh.resetVisits().unwrap();
      expect(indexedBvh.info().unwrap().visits).toBe(0);

      // Batch raycast with triangle group exclusions.
      const triGroups = new Int32Array(12);
      triGroups.fill(1);
      if (hit !== undefined) triGroups[hit.triIndex] = 7;
      const batchRays = indexedBvh
        .raycastBatch(
          [
            { origin: rayOrigin, dir: [1, 0, 0], maxT: 20 },
            { origin: rayOrigin, dir: [1, 0, 0], maxT: 20, excludeA: 7 },
            { origin: [-5, 5, 0], dir: [1, 0, 0], maxT: 20 },
          ],
          { minT: 1e-4 },
          triGroups,
        )
        .unwrap();
      expect(batchRays[0]?.t).toBeCloseTo(4, 5);
      // Excluding the front triangle's group lets the ray hit the opposite +X face at t = 6.
      expect(batchRays[1]?.t).toBeCloseTo(6, 5);
      expect(batchRays[2]).toBeUndefined();

      // Nearest query on flat quad at z = 0 from (0, 0, 3) -> dist2 = 9.
      const near = flatBvh.nearest([0, 0, 3]).unwrap();
      expect(near).toBeDefined();
      expect(near?.dist2).toBeCloseTo(9, 5);
      expect(near?.point[2]).toBeCloseTo(0, 5);

      // Tight maxDist2 cutoff returns undefined.
      expect(flatBvh.nearest([0, 0, 3], 1.0).unwrap()).toBeUndefined();

      // Batch nearest with reference normals.
      const nearBatch = flatBvh
        .nearestBatch(
          [
            [0, 0, 2],
            [0, 0, -2],
          ],
          100,
          [
            [0, 0, 1],
            [0, 0, 1],
          ],
        )
        .unwrap();
      expect(nearBatch[0]?.dist2).toBeCloseTo(4, 5);
      expect(nearBatch[1]?.dist2).toBeCloseTo(4, 5);
    } finally {
      indexedBvh.dispose();
      flatBvh.dispose();
    }

    // Verify disposed handle rejects further calls and zero handle leaks remain.
    expect(indexedBvh.isDisposed).toBe(true);
    expect(indexedBvh.info().ok).toBe(false);
    expect(liveRustTriangleBvhCount().unwrap()).toBe(startCount);
  });
});

// =============================================================================
// W2.2 Drawing HLR & Raster / IoU
// =============================================================================

describe('W2.2 Drawing HLR, Raster2D, and Silhouette/Perspective IoU', () => {
  it('computes orthographic HLR mesh view lines and subtracts covered segments', () => {
    const startMeshes = liveRustMeshCount();
    const mesh = createRustEditMesh().unwrap();

    try {
      // Large front box occluding half of a rear box -> produces both visible and hidden lines.
      mesh.box({ size: [2, 2, 1], center: [0, 0, 1] }).unwrap();
      mesh.box({ size: [1.5, 1, 1], center: [1.0, 0, -1] }).unwrap();

      const frontFrame: RustViewFrame = {
        right: [1, 0, 0],
        up: [0, 1, 0],
        toward: [0, 0, 1],
      };
      const lines = expectDomainOk(
        rustDrawingHlrMeshViewLines(mesh, frontFrame, {
          id: 'front',
          creaseAngle: 30,
          sharp: true,
        }).unwrap(),
      );
      expect(lines.length).toBeGreaterThan(0);
      expect(lines.some((l) => l.role === 'visible')).toBe(true);
      expect(lines.some((l) => l.role === 'hidden')).toBe(true);
      expect(lines.every((l) => l.view === 'front' && l.points.length >= 2)).toBe(true);

      // Subtract middle visible segment [2, 6] from hidden segment [0, 10] -> [0, 2] and [6, 10].
      const rem = rustDrawingHlrWithoutCovered(
        [
          [0, 0],
          [10, 0],
        ],
        [
          [
            [2, 0],
            [6, 0],
          ],
        ],
        1e-4,
      ).unwrap();
      expect(rem.length).toBe(2);
      expect(rem[0]?.[0][0]).toBeCloseTo(0, 5);
      expect(rem[0]?.[1][0]).toBeCloseTo(2, 5);
      expect(rem[1]?.[0][0]).toBeCloseTo(6, 5);
      expect(rem[1]?.[1][0]).toBeCloseTo(10, 5);

      // Flat Float64Array overload matches tuple overload.
      const remFlat = rustDrawingHlrWithoutCovered(
        [
          [0, 0],
          [10, 0],
        ],
        new Float64Array([0, 0, 10, 0]),
        1e-4,
      ).unwrap();
      expect(remFlat.length).toBe(0);
    } finally {
      mesh.dispose();
    }
    expect(liveRustMeshCount()).toBe(startMeshes);
  });

  it('rasterizes rings, polylines, disks, rings, and box-downsamples RGBA8 buffers', () => {
    const w = 32;
    const h = 32;
    const rgba = new Uint8ClampedArray(w * h * 4);
    for (let i = 3; i < rgba.length; i += 4) rgba[i] = 255;

    // Even-odd square [4, 28] with hole [12, 20] (Rgba alpha is in [0, 1]).
    rustRaster2dFillRings(
      rgba,
      w,
      h,
      [
        [
          [4, 4],
          [28, 4],
          [28, 28],
          [4, 28],
        ],
        [
          [12, 12],
          [20, 12],
          [20, 20],
          [12, 20],
        ],
      ],
      { r: 255, g: 0, b: 0, a: 1 },
    ).unwrap();
    // Pixel (8, 8) is inside outer ring and outside hole -> red.
    const idxFill = (8 * w + 8) * 4;
    expect(rgba[idxFill]).toBeGreaterThan(200);
    // Center pixel (16, 16) is inside the hole -> untouched black background.
    const idxHole = (16 * w + 16) * 4;
    expect(rgba[idxHole]).toBe(0);

    // Stroke a dashed green polyline across the middle.
    rustRaster2dStrokePolyline(
      rgba,
      w,
      h,
      [
        [2, 16],
        [30, 16],
      ],
      2,
      { r: 0, g: 255, b: 0, a: 1 },
      [4, 2],
      false,
    ).unwrap();
    const idxStroke = (16 * w + 4) * 4;
    expect(rgba[idxStroke + 1]).toBeGreaterThan(150);

    // Fill a blue disk at center (16, 16) radius 3.
    rustRaster2dFillDisk(rgba, w, h, 16, 16, 3, { r: 0, g: 0, b: 255, a: 1 }).unwrap();
    expect(rgba[idxHole + 2]).toBeGreaterThan(200);

    // Stroke a white ring at (16, 16) radius 10.
    rustRaster2dStrokeRing(rgba, w, h, 16, 16, 10, 2, { r: 255, g: 255, b: 255, a: 1 }).unwrap();
    const idxRing = (16 * w + 26) * 4;
    expect(rgba[idxRing]).toBeGreaterThan(150);
    expect(rgba[idxRing + 1]).toBeGreaterThan(150);
    expect(rgba[idxRing + 2]).toBeGreaterThan(150);

    // Downsample 32x32 by factor 2 -> 16x16 RGBA8 buffer.
    const down = rustRaster2dDownsample(rgba, w, 16, 16, 2).unwrap();
    expect(down.byteLength).toBe(16 * 16 * 4);
    expect(down.some((byte) => byte > 0)).toBe(true);
  });

  it('computes mask fill, mask IoU, orthographic silhouette IoU, and perspective IoU', () => {
    const startMeshes = liveRustMeshCount();
    const boxA = makeBoxMesh([2, 2, 2], [0, 0, 0]);
    const boxB = makeBoxMesh([2, 2, 2], [0, 0, 0]);
    const boxShifted = makeBoxMesh([2, 2, 2], [0.5, 0, 0]);

    try {
      // Mask fill and mask IoU.
      const maskA = new Uint8Array(16 * 16);
      const maskB = new Uint8Array(16 * 16);
      rustDrawingMaskFill(maskA, 16, 16, 0, 0, 1, [
        [2, 2],
        [10, 2],
        [10, 10],
        [2, 10],
      ]).unwrap();
      rustDrawingMaskFill(maskB, 16, 16, 0, 0, 1, [
        [6, 2],
        [14, 2],
        [14, 10],
        [6, 10],
      ]).unwrap();

      const selfIou = expectDomainOk(rustDrawingMaskIoU(maskA, maskA).unwrap());
      expect(selfIou.iou).toBeCloseTo(1.0, 6);
      expect(selfIou.onlyA).toBe(0);
      expect(selfIou.onlyB).toBe(0);

      const partialIou = expectDomainOk(rustDrawingMaskIoU(maskA, maskB).unwrap());
      // Half overlap of two equal 8x8 squares -> intersection 32, union 96 -> IoU = 1/3.
      expect(partialIou.iou).toBeCloseTo(1 / 3, 2);

      // Mismatched mask lengths return domain error.
      const mismatchIou = rustDrawingMaskIoU(maskA, new Uint8Array(4)).unwrap();
      expect(mismatchIou.ok).toBe(false);

      // Orthographic silhouette IoU against matching 2x2 drawn outline and against otherMesh.
      const frame: RustViewFrame = { right: [1, 0, 0], up: [0, 1, 0], toward: [0, 0, 1] };
      const outlineIou = expectDomainOk(
        rustDrawingSilhouetteIoU(
          boxA,
          frame,
          [
            [
              [-1, -1],
              [1, -1],
              [1, 1],
              [-1, 1],
            ],
          ],
          0.05,
        ).unwrap(),
      );
      expect(outlineIou.iou).toBeGreaterThan(0.95);

      const meshIou = expectDomainOk(
        rustDrawingSilhouetteIoU(boxA, frame, [], 0.05, boxShifted).unwrap(),
      );
      expect(meshIou.iou).toBeGreaterThan(0.5);
      expect(meshIou.iou).toBeLessThan(0.8);

      // Perspective silhouette IoU: identical meshes = 1.0, shifted mesh < 1.0.
      const perspSame = expectDomainOk(
        rustDrawingPerspectiveIoU(boxA, boxB, {
          eye: [0, 0, 5],
          target: [0, 0, 0],
          fovY: 50,
          pixels: 64,
        }).unwrap(),
      );
      expect(perspSame.iou).toBeCloseTo(1.0, 4);

      const perspDiff = expectDomainOk(
        rustDrawingPerspectiveIoU(boxA, boxShifted, {
          eye: [0, 0, 5],
          target: [0, 0, 0],
          fovY: 50,
          pixels: 64,
        }).unwrap(),
      );
      expect(perspDiff.iou).toBeGreaterThan(0.4);
      expect(perspDiff.iou).toBeLessThan(0.95);
    } finally {
      boxA.dispose();
      boxB.dispose();
      boxShifted.dispose();
    }
    expect(liveRustMeshCount()).toBe(startMeshes);
  });
});

// =============================================================================
// W2.3 UV Textures, Trim Ops & Mesh Topology Queries
// =============================================================================

describe('W2.3 UV textures, trim-sheet kernels, and live-store topology queries', () => {
  it('generates UV checker, face owners, and density/stretch heatmaps', () => {
    const checker = rustUvCheckerRgba8(32, 4).unwrap();
    expect(checker.byteLength).toBe(32 * 32 * 4);
    expect(checker[3]).toBe(255);

    // Two UV triangles covering left half (face 0) and right half (face 1).
    const uvTris = new Float32Array([0.0, 0.0, 0.5, 0.0, 0.5, 1.0, 0.5, 0.0, 1.0, 0.0, 1.0, 1.0]);
    const owners = rustUvFaceOwners(16, uvTris, [0, 1]).unwrap();
    expect(owners.length).toBe(16 * 16);
    expect(owners.some((id) => id === 0)).toBe(true);
    expect(owners.some((id) => id === 1)).toBe(true);

    const densityMap = rustUvHeatmapRgba8(16, owners, [0.5, 2.0], {
      metric: 'density',
      limit: 2,
    }).unwrap();
    expect(densityMap.byteLength).toBe(16 * 16 * 4);

    const stretchMap = rustUvHeatmapRgba8(16, owners, [1.0, 3.0], {
      metric: 'stretch',
      limit: 2,
      colors: {
        blue: [0, 0, 255],
        white: [255, 255, 255],
        red: [255, 0, 0],
        green: [0, 255, 0],
        yellow: [255, 255, 0],
        magenta: [255, 0, 255],
      },
    }).unwrap();
    expect(stretchMap.byteLength).toBe(16 * 16 * 4);
    expect(Array.from(stretchMap)).not.toEqual(Array.from(densityMap));
  });

  it('runs trim copyBaked, padRegionRgba8/Float32, rasterizeUv, heightfieldMaps, and normalizeCurvature', () => {
    // 1. rustTrimCopyBaked in linear, baseColor, and materialId modes on a 4x4 RGBA8 sheet.
    const sheet = new Uint8Array(4 * 4 * 4);
    for (let i = 0; i < 16; i++) {
      sheet[i * 4] = 128;
      sheet[i * 4 + 1] = 64;
      sheet[i * 4 + 2] = 255;
      sheet[i * 4 + 3] = 255;
    }
    const lin = rustTrimCopyBaked(4, 'linear', sheet, [1, 1, 2, 2]).unwrap();
    expect(lin.length).toBe(2 * 2 * 4);
    expect(lin[0]).toBeCloseTo(128 / 255, 4);

    const srgb = rustTrimCopyBaked(4, 'baseColor', sheet, [1, 1, 2, 2]).unwrap();
    expect(srgb[0]).toBeLessThan(lin[0] as number); // sRGB decode darkens mid-tones

    const matId = rustTrimCopyBaked(
      4,
      'materialId',
      sheet,
      [1, 1, 2, 2],
      [{ bytes: [128, 64, 255], color: [0.2, 0.4, 0.8] }],
    ).unwrap();
    expect(matId[0]).toBeCloseTo(0.2, 5);
    expect(matId[1]).toBeCloseTo(0.4, 5);
    expect(matId[2]).toBeCloseTo(0.8, 5);

    // 2. rustTrimPadRegionRgba8 and rustTrimPadRegionFloat32.
    const rgbaAtlas = new Uint8Array(8 * 8 * 4);
    const f32Atlas = new Float32Array(8 * 8 * 4);
    for (let y = 2; y < 6; y++) {
      for (let x = 2; x < 6; x++) {
        const off = (y * 8 + x) * 4;
        rgbaAtlas[off] = 200;
        rgbaAtlas[off + 3] = 255;
        f32Atlas[off] = 0.75;
        f32Atlas[off + 3] = 1.0;
      }
    }
    const paddedRgba = rustTrimPadRegionRgba8(8, rgbaAtlas, [
      { x0: 2, y0: 2, w: 4, h: 4, padding: 2, tileU: false },
    ]).unwrap();
    expect(paddedRgba[(1 * 8 + 3) * 4]).toBe(200);
    expect(paddedRgba[(3 * 8 + 1) * 4]).toBe(200);

    const paddedF32 = rustTrimPadRegionFloat32(8, f32Atlas, [
      { x0: 2, y0: 2, w: 4, h: 4, padding: 2, tileU: true },
    ]).unwrap();
    expect(paddedF32[(1 * 8 + 3) * 4]).toBeCloseTo(0.75, 5);
    expect(paddedF32[(3 * 8 + 0) * 4]).toBeCloseTo(0.75, 5);

    // 3. rustTrimRasterizeUv on a single full-rect UV triangle.
    const cov = rustTrimRasterizeUv(16, [0, 0, 16, 16], false, [0, 0, 1, 0, 1, 1]).unwrap();
    expect(cov.byteLength).toBe(16 * 16);
    const coveredCount = cov.reduce((acc, v) => acc + (v > 0 ? 1 : 0), 0);
    expect(coveredCount).toBeGreaterThan(80);
    expect(coveredCount).toBeLessThan(180);

    // 4. rustTrimHeightfieldMaps on a smooth dome height grid.
    const gw = 16;
    const gh = 16;
    const heights = new Float32Array(gw * gh);
    for (let y = 0; y < gh; y++) {
      for (let x = 0; x < gw; x++) {
        const dx = (x - 7.5) / 7.5;
        const dy = (y - 7.5) / 7.5;
        heights[y * gw + x] = Math.max(0, 1 - (dx * dx + dy * dy)) * 0.1;
      }
    }
    const maps = rustTrimHeightfieldMaps(gw, gh, heights, {
      ds: 0.05,
      dt: 0.05,
      heightRange: 0.1,
      aoDistance: 0.2,
      aoBiasDeg: 15,
      tileU: false,
    }).unwrap();
    expect(maps.normalsRgb.length).toBe(gw * gh * 3);
    expect(maps.ao.length).toBe(gw * gh);
    expect(maps.heightNorm.length).toBe(gw * gh);
    expect(maps.curvatureNorm.length).toBe(gw * gh);
    expect(maps.curvatureRaw.length).toBe(gw * gh);
    expect(maps.curvatureRange).toBeGreaterThan(0);

    // 5. rustTrimNormalizeCurvature (explicit range and auto 95th percentile).
    const normExplicit = rustTrimNormalizeCurvature([-2, -1, 0, 1, 2], 2).unwrap();
    expect(normExplicit.range).toBeCloseTo(2, 6);
    expect(normExplicit.values[0]).toBeCloseTo(0, 5);
    expect(normExplicit.values[2]).toBeCloseTo(0.5, 5);
    expect(normExplicit.values[4]).toBeCloseTo(1, 5);

    const normAuto = rustTrimNormalizeCurvature(maps.curvatureRaw, 0).unwrap();
    expect(normAuto.range).toBeGreaterThan(0);
    expect(normAuto.values.length).toBe(maps.curvatureRaw.length);
  });

  it('evaluates windingNumber, shells, vertexComponents, edgeConnectedFaces, and edgeConnectedFaceGroups', () => {
    const startMeshes = liveRustMeshCount();
    const twoBoxes = createRustEditMesh().unwrap();
    const openPlane = createRustEditMesh().unwrap();

    try {
      twoBoxes.box({ size: [1, 1, 1], center: [-2, 0, 0] }).unwrap();
      twoBoxes.box({ size: [1, 1, 1], center: [2, 0, 0] }).unwrap();
      const allFaces = aliveFaces(twoBoxes);
      twoBoxes.projectUv(allFaces, { mode: 'box', axis: 'y', scale: 1 }).unwrap();

      // Winding number: inside left box ~1, outside ~0.
      expect(rustMeshWindingNumber(twoBoxes, [-2, 0, 0]).unwrap()).toBeCloseTo(1.0, 5);
      expect(rustMeshWindingNumber(twoBoxes, [0, 0, 0]).unwrap()).toBeCloseTo(0.0, 5);
      // Subset of only right box faces gives ~0 at left box center.
      expect(rustMeshWindingNumber(twoBoxes, [-2, 0, 0], allFaces.slice(6)).unwrap()).toBeCloseTo(
        0.0,
        5,
      );

      // Shells: two closed boxes -> 2 closed shells; open plane -> 1 open shell.
      const boxShells = rustMeshShells(twoBoxes).unwrap();
      expect(boxShells.shells.length).toBe(2);
      expect(boxShells.closed).toEqual([true, true]);

      openPlane.plane({ width: 2, height: 2, widthSegments: 2, heightSegments: 1 }).unwrap();
      const planeShells = rustMeshShells(openPlane).unwrap();
      expect(planeShells.shells.length).toBe(1);
      expect(planeShells.closed).toEqual([false]);

      // Vertex components: 2 disjoint 6-face boxes.
      const comps = rustMeshVertexComponents(twoBoxes, { order: 'ascending' }).unwrap();
      expect(comps.length).toBe(2);
      expect(comps[0]?.length).toBe(6);
      expect(comps[1]?.length).toBe(6);

      // Edge-connected flood fill from face 0 reaches only the 6 faces of the first box.
      const flooded = rustMeshEdgeConnectedFaces(twoBoxes, [allFaces[0] as number]).unwrap();
      expect(flooded.length).toBe(6);

      // Edge-connected face groups under all 5 join rules:
      const anyShared = rustMeshEdgeConnectedFaceGroups(twoBoxes, {
        rule: { kind: 'any-shared' },
        order: 'ascending',
      }).unwrap();
      expect(anyShared.length).toBe(2);

      // Marking all edges of the mesh as seams splits into 12 single-face groups under 'no-seam'.
      const edgeIds: number[] = [];
      for (let e = 0; e < twoBoxes.counts().edgeCount; e++) edgeIds.push(e);
      twoBoxes.markEdges(edgeIds, EDGE_SEAM, true).unwrap();
      const noSeam = rustMeshEdgeConnectedFaceGroups(twoBoxes, {
        rule: { kind: 'no-seam' },
      }).unwrap();
      expect(noSeam.length).toBe(12);

      // Sharp edges split under 'no-sharp'.
      twoBoxes.markEdges(edgeIds, EDGE_SHARP, true).unwrap();
      const noSharp = rustMeshEdgeConnectedFaceGroups(twoBoxes, {
        rule: { kind: 'no-sharp' },
      }).unwrap();
      expect(noSharp.length).toBe(12);

      // Normal-angle rule with cosLimit = cos(45 deg) separates orthogonal cube faces -> 12 groups.
      const normalAngle = rustMeshEdgeConnectedFaceGroups(twoBoxes, {
        rule: {
          kind: 'normal-angle',
          cosLimit: Math.cos(Math.PI / 4),
          respectSeam: false,
          respectSharp: false,
        },
      }).unwrap();
      expect(normalAngle.length).toBe(12);

      // Joined-corner rule on uv0 (channelId = 0) of a box-projected 2-face plane with continuous UVs.
      const planeFaces = aliveFaces(openPlane);
      openPlane.projectUv(planeFaces, { mode: 'planar', axis: 'y', scale: 1 }).unwrap();
      const joinedUv = rustMeshEdgeConnectedFaceGroups(openPlane, {
        faces: planeFaces,
        rule: { kind: 'joined-corner', channelId: 0, coordinates: 2 },
      }).unwrap();
      expect(joinedUv.length).toBe(1);
      expect(joinedUv[0]?.length).toBe(2);
    } finally {
      twoBoxes.dispose();
      openPlane.dispose();
    }
    expect(liveRustMeshCount()).toBe(startMeshes);
  });
});
