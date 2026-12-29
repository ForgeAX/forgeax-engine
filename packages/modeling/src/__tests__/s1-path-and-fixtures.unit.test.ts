import { createHash } from 'node:crypto';
import type { MeshAsset } from '@forgeax/engine-types';
import { describe, expect, it } from 'vitest';
import { pathFrames } from '../curve';
import { type Frame, path, type SampledPath, sel } from '../edit/index';
import type { ExportSidecar } from '../finish';
import type { Tuple3 } from '../index';
import { model } from '../model';
import type { Point2 } from '../primitives';

const PIPE_LEN = 1.6;
const HOSE_RADIUS = 0.042;
const CLAMP_RADIUS = 0.057;
const CLAMP_WIDTH = 0.056;
const CLAMP_COUNT = 8;

function circleProfile(radius: number, sides: number): Point2[] {
  return Array.from({ length: sides }, (_, i) => {
    const a = (2 * Math.PI * i) / sides;
    return [radius * Math.cos(a), radius * Math.sin(a)];
  });
}

function analyticArcPoint(turnDeg: number, t: number): Tuple3 {
  if (turnDeg === 0) return [(t - 0.5) * PIPE_LEN, 0, 0];
  const A = (turnDeg * Math.PI) / 180;
  const a = (t - 0.5) * A;
  return [(PIPE_LEN / A) * Math.sin(a), (PIPE_LEN / A) * (Math.cos(a) - Math.cos(A / 2)), 0];
}

function analyticArcTangent(turnDeg: number, t: number): Tuple3 {
  if (turnDeg === 0) return [1, 0, 0];
  const A = (turnDeg * Math.PI) / 180;
  const a = (t - 0.5) * A;
  return [Math.cos(a), -Math.sin(a), 0];
}

function distMM(a: Tuple3, b: Tuple3): number {
  return 1000 * Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
}

function angleDeg(a: Tuple3, b: Tuple3): number {
  const cx = a[1] * b[2] - a[2] * b[1];
  const cy = a[2] * b[0] - a[0] * b[2];
  const cz = a[0] * b[1] - a[1] * b[0];
  const sin = Math.hypot(cx, cy, cz);
  const cos = a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  return (Math.atan2(sin, cos) * 180) / Math.PI;
}

/**
 * Deterministic digest of the listed `MeshAsset` fields (`position`, `normal`, `uv`,
 * `indices`, `submeshes`, and `materialSlots`; excludes `tangent` and packed `vertices`).
 */
function listedMeshFieldsDigest(mesh: MeshAsset): string {
  const h = createHash('sha256');
  const pos = mesh.attributes.position as Float32Array;
  const nrm = mesh.attributes.normal as Float32Array;
  const uv = mesh.attributes.uv as Float32Array | undefined;
  const idx = mesh.indices as Uint16Array | Uint32Array;
  h.update(Buffer.from(pos.buffer, pos.byteOffset, pos.byteLength));
  h.update(Buffer.from(nrm.buffer, nrm.byteOffset, nrm.byteLength));
  if (uv !== undefined) {
    h.update(Buffer.from(uv.buffer, uv.byteOffset, uv.byteLength));
  }
  h.update(Buffer.from(idx.buffer, idx.byteOffset, idx.byteLength));
  h.update(
    JSON.stringify({
      submeshes: mesh.submeshes ?? [],
      materialSlots: mesh.materialSlots ?? [],
    }),
  );
  return h.digest('hex');
}

function buildPipeCenterline(turnDeg: number) {
  if (turnDeg === 0) {
    return path.polyline([
      [-0.5 * PIPE_LEN, 0, 0],
      [0.5 * PIPE_LEN, 0, 0],
    ]);
  }
  return path.curve((t) => analyticArcPoint(turnDeg, t), { tolerance: 1e-5 });
}

function placeClampModel(pose: Frame, sides: number) {
  const c = model();
  const half = 0.5 * CLAMP_WIDTH;
  const p0: Tuple3 = [
    pose.point[0] - pose.tangent[0] * half,
    pose.point[1] - pose.tangent[1] * half,
    pose.point[2] - pose.tangent[2] * half,
  ];
  const p1: Tuple3 = [
    pose.point[0] + pose.tangent[0] * half,
    pose.point[1] + pose.tangent[1] * half,
    pose.point[2] + pose.tangent[2] * half,
  ];
  c.sweep({
    profile: circleProfile(CLAMP_RADIUS, sides),
    path: [p0, p1],
    frame: 'up',
    up: pose.y,
    caps: true,
    material: 'brass',
  });
  return c;
}

function buildPipeAssembly(turnDeg: number, sides: number, spans: number) {
  const sampledRes = path.sample(buildPipeCenterline(turnDeg), {
    frame: 'up',
    up: [0, 0, 1],
    tolerance: 1e-5,
  });
  if (!sampledRes.ok) throw sampledRes.error;
  const rail = sampledRes.value;
  const m = model();
  const sweepRep = m.sweep({
    profile: circleProfile(HOSE_RADIUS, sides),
    path: rail,
    steps: spans,
    caps: true,
    sharpAngle: 62,
    label: 'hose',
    material: 'rubber',
  });
  if (sweepRep.status !== 'ok') throw sweepRep.error;

  const clampPoses: Frame[] = [];
  for (let i = 0; i < CLAMP_COUNT; i++) {
    const s = 0.1 + 0.2 * i;
    const poseRes = rail.frameAt(s);
    if (!poseRes.ok) throw poseRes.error;
    clampPoses.push(poseRes.value);
    const clamp = placeClampModel(poseRes.value, sides);
    try {
      const app = m.append(clamp, { label: `clamp_${i + 1}`, tag: `clamp_${i + 1}` });
      if (app.status !== 'ok') throw app.error;
    } finally {
      clamp.dispose();
    }
  }
  m.uv.project({ mode: 'box', scale: 1 });
  const out = m.toMesh({ normals: { mode: 'weighted' } });
  m.dispose();
  if (!out.ok) throw out.error;
  return {
    rail,
    clampPoses,
    mesh: out.value.mesh,
    report: out.value.report,
    sidecar: out.value.sidecar,
  };
}

interface ExportedClampGeometry {
  readonly triangles: number;
  readonly center: Tuple3;
  readonly points: readonly Tuple3[];
}

function extractExportedClamps(
  mesh: MeshAsset,
  sidecar: ExportSidecar,
): Map<number, ExportedClampGeometry> {
  const pos = mesh.attributes.position as Float32Array;
  const indices = mesh.indices as Uint16Array | Uint32Array;
  const byClamp = new Map<number, { tris: number; verts: Map<string, Tuple3> }>();

  for (let t = 0; t < sidecar.triangleFace.length; t++) {
    const f = sidecar.triangleFace[t] as number;
    const lbl = sidecar.labelNames[sidecar.faceLabel[f] as number] ?? '';
    if (!lbl.startsWith('clamp_')) continue;
    const clampIdx = Number.parseInt(lbl.slice(6), 10);
    let entry = byClamp.get(clampIdx);
    if (entry === undefined) {
      entry = { tris: 0, verts: new Map() };
      byClamp.set(clampIdx, entry);
    }
    entry.tris++;
    for (let c = 0; c < 3; c++) {
      const vi = indices[t * 3 + c] as number;
      const pt: Tuple3 = [
        pos[vi * 3] as number,
        pos[vi * 3 + 1] as number,
        pos[vi * 3 + 2] as number,
      ];
      entry.verts.set(`${pt[0].toFixed(7)},${pt[1].toFixed(7)},${pt[2].toFixed(7)}`, pt);
    }
  }

  const out = new Map<number, ExportedClampGeometry>();
  for (const [k, { tris, verts }] of byClamp.entries()) {
    const pts = [...verts.values()];
    const sum: [number, number, number] = [0, 0, 0];
    for (const p of pts) {
      sum[0] += p[0];
      sum[1] += p[1];
      sum[2] += p[2];
    }
    out.set(k, {
      triangles: tris,
      center: [sum[0] / pts.length, sum[1] / pts.length, sum[2] / pts.length],
      points: pts,
    });
  }
  return out;
}

describe('S1 1.1 shared path evaluation & boundary/failure contracts', () => {
  it('evaluates straight lines with exact piecewise-linear chord semantics and requires explicit side at sharp corners', () => {
    const lShape = path.sample([
      [0, 0, 0],
      [1, 0, 0],
      [1, 1, 0],
    ]);
    expect(lShape.ok).toBe(true);
    if (!lShape.ok) return;
    expect(lShape.value.length).toBeCloseTo(2, 12);

    const midFirst = lShape.value.frameAt(0.5);
    expect(midFirst.ok).toBe(true);
    if (midFirst.ok) {
      expect(midFirst.value.point).toEqual([0.5, 0, 0]);
      expect(midFirst.value.tangent).toEqual([1, 0, 0]);
    }

    const ambiguous = lShape.value.frameAt(1.0);
    expect(ambiguous.ok).toBe(false);
    if (!ambiguous.ok) {
      expect(ambiguous.error.code).toBe('model-invalid-argument');
      expect(ambiguous.error.detail).toMatchObject({ reason: 'ambiguous-corner', station: 1 });
    }

    const inFrame = lShape.value.frameAt(1.0, { side: 'in' });
    const outFrame = lShape.value.frameAt(1.0, { side: 'out' });
    expect(inFrame.ok && outFrame.ok).toBe(true);
    if (inFrame.ok && outFrame.ok) {
      expect(inFrame.value.tangent).toEqual([1, 0, 0]);
      expect(outFrame.value.tangent).toEqual([0, 1, 0]);
    }
  });

  it('supports reversed paths and reports structured range + reason errors on degenerate inputs', () => {
    const arc = path.arc({ radius: 0.8, angle: 90, axis: 'z' });
    const fwd = path.sample(arc, { up: [0, 0, 1], frame: 'up', tolerance: 1e-5 });
    const rev = path.sample(path.reverse(arc), { up: [0, 0, 1], frame: 'up', tolerance: 1e-5 });
    expect(fwd.ok && rev.ok).toBe(true);
    if (fwd.ok && rev.ok) {
      expect(rev.value.length).toBeCloseTo(fwd.value.length, 6);
      const a = fwd.value.frameAt(0.3).unwrap();
      const b = rev.value.frameAt(rev.value.length - 0.3).unwrap();
      expect(distMM(a.point, b.point)).toBeLessThan(0.05);
      expect(angleDeg(a.tangent, [-b.tangent[0], -b.tangent[1], -b.tangent[2]])).toBeLessThan(0.05);
    }

    if (fwd.ok) {
      const oob = fwd.value.frameAt(fwd.value.length + 0.05);
      expect(oob.ok).toBe(false);
      if (!oob.ok) {
        expect(oob.error.detail).toMatchObject({ reason: 'distance-out-of-range' });
        expect(Array.isArray(oob.error.detail?.range)).toBe(true);
      }
    }

    const zeroSpan = path.sample([
      [0, 0, 0],
      [0, 0, 0],
      [1, 0, 0],
    ]);
    expect(zeroSpan.ok).toBe(false);
    if (!zeroSpan.ok) {
      expect(zeroSpan.error.detail).toMatchObject({ reason: 'zero-length-span' });
    }

    const reversal = path.sample([
      [0, 0, 0],
      [1, 0, 0],
      [0, 0, 0],
    ]);
    expect(reversal.ok).toBe(false);
    if (!reversal.ok) {
      expect(reversal.error.detail).toMatchObject({ reason: 'tangent-reversal' });
    }

    const parallelUp = path.sample(
      [
        [0, 0, 0],
        [0, 1, 0],
      ],
      { frame: 'up', up: [0, 1, 0] },
    );
    expect(parallelUp.ok).toBe(false);
    if (!parallelUp.ok) {
      expect(parallelUp.error.detail).toMatchObject({ reason: 'parallel-to-up' });
    }
  });

  it('R0-03: reuses the single closed-loop RMF residual twist distribution with uniform per-meter correction', () => {
    for (const count of [31, 63, 127]) {
      const pts: Tuple3[] = Array.from({ length: count }, (_, i) => {
        const t = (2 * Math.PI * i) / count;
        const r = 1 + 0.34 * Math.cos(3 * t);
        return [r * Math.cos(t), r * Math.sin(t), 0.32 * Math.sin(3 * t) + 0.09 * Math.cos(2 * t)];
      });
      const direct = pathFrames(pts, true, 'rmf', [0, 0, 1]).unwrap();
      const sampled = path.sample(pts, { closed: true, frame: 'rmf', up: [0, 0, 1] }).unwrap();
      expect(sampled.frames.map((f) => f.y)).toEqual(direct.map((f) => f.y));

      const startOut = sampled.frameAt(0, { side: 'out' }).unwrap();
      const endOut = sampled.frameAt(sampled.length, { side: 'out' }).unwrap();
      const startIn = sampled.frameAt(0, { side: 'in' }).unwrap();
      const endIn = sampled.frameAt(sampled.length, { side: 'in' }).unwrap();
      expect(angleDeg(startOut.y, endOut.y)).toBeLessThan(1e-5);
      expect(angleDeg(startIn.y, endIn.y)).toBeLessThan(1e-5);
      const placed = sampled.stations({ count: 24, side: 'out' }).unwrap();
      expect(placed.length).toBe(24);
      expect(distMM((placed[0] as Frame).point, (placed[23] as Frame).point)).toBeGreaterThan(50);
    }

    const smoothClosed = path.curve(
      (t) => {
        const a = 2 * Math.PI * t;
        const r = 1 + 0.34 * Math.cos(3 * a);
        return [r * Math.cos(a), r * Math.sin(a), 0.32 * Math.sin(3 * a) + 0.09 * Math.cos(2 * a)];
      },
      { tolerance: 1e-5 },
    );
    const rmfClosed = path
      .sample(smoothClosed, { closed: true, frame: 'rmf', up: [0, 0, 1] })
      .unwrap();
    const upClosed = path
      .sample(smoothClosed, { closed: true, frame: 'up', up: [0, 0, 1] })
      .unwrap();
    const seamMinus = rmfClosed.frameAt(rmfClosed.length - 1e-4).unwrap();
    const seamPlus = rmfClosed.frameAt(1e-4).unwrap();
    expect(angleDeg(seamMinus.y, seamPlus.y)).toBeLessThan(0.05);
    expect(angleDeg(seamMinus.x, seamPlus.x)).toBeLessThan(0.05);
    const midS = 0.37 * rmfClosed.length;
    expect(
      angleDeg(rmfClosed.frameAt(midS).unwrap().y, upClosed.frameAt(midS).unwrap().y),
    ).toBeGreaterThan(2);
  });

  it('R0-01 polyline contract: preserves piecewise-linear chord semantics on ordinary polylines without hallucinating unprovided arcs', () => {
    const radius = 0.8;
    const polyPts: Tuple3[] = Array.from({ length: 5 }, (_, k) => {
      const a = (Math.PI * 0.5 * k) / 4;
      return [radius * Math.cos(a), radius * Math.sin(a), 0];
    });
    const polySampled = path.sample(polyPts, { frame: 'up', up: [0, 0, 1] }).unwrap();
    const chordLen = Math.hypot(
      (polyPts[1] as Tuple3)[0] - (polyPts[0] as Tuple3)[0],
      (polyPts[1] as Tuple3)[1] - (polyPts[0] as Tuple3)[1],
      0,
    );
    const midChord: Tuple3 = [
      0.5 * ((polyPts[0] as Tuple3)[0] + (polyPts[1] as Tuple3)[0]),
      0.5 * ((polyPts[0] as Tuple3)[1] + (polyPts[1] as Tuple3)[1]),
      0,
    ];
    const queriedMid = polySampled.frameAt(0.5 * chordLen).unwrap();
    expect(distMM(queriedMid.point, midChord)).toBeLessThan(1e-6);
    const unprovidedArcMid: Tuple3 = [
      radius * Math.cos(Math.PI / 16),
      radius * Math.sin(Math.PI / 16),
      0,
    ];
    expect(distMM(queriedMid.point, unprovidedArcMid)).toBeGreaterThan(10);
  });

  it('R0-03 frame modes: distinguishes closed-loop RMF, fixed-up, and secondary guide rail without mistaking last point for start', () => {
    const count = 63;
    const loopPts: Tuple3[] = Array.from({ length: count }, (_, i) => {
      const t = (2 * Math.PI * i) / count;
      const r = 1 + 0.25 * Math.cos(3 * t);
      return [r * Math.cos(t), r * Math.sin(t), 0.22 * Math.sin(3 * t) + 0.08 * Math.cos(2 * t)];
    });
    const outerRailPts: Tuple3[] = Array.from({ length: count }, (_, i) => {
      const t = (2 * Math.PI * i) / count;
      const r = 1.25 + 0.25 * Math.cos(3 * t);
      return [r * Math.cos(t), r * Math.sin(t), 0.22 * Math.sin(3 * t) + 0.08 * Math.cos(2 * t)];
    });

    const upClosed = path.sample(loopPts, { closed: true, frame: 'up', up: [0, 0, 1] }).unwrap();
    const upSeamIn = upClosed.frameAt(upClosed.length - 1e-4, { side: 'in' }).unwrap();
    const upSeamOut = upClosed.frameAt(1e-4, { side: 'out' }).unwrap();
    expect(Math.abs(upSeamIn.x[2])).toBeLessThan(1e-9);
    expect(Math.abs(upSeamOut.x[2])).toBeLessThan(1e-9);

    const railClosed = path
      .sample(loopPts, { closed: true, rail: outerRailPts, tolerance: 1e-5 })
      .unwrap();
    const railAt0 = railClosed.frameAt(0, { side: 'out' }).unwrap();
    const railAtEnd = railClosed.frameAt(railClosed.length, { side: 'out' }).unwrap();
    expect(distMM(railAt0.point, railAtEnd.point)).toBeLessThan(1e-6);
    expect(angleDeg(railAt0.x, railAtEnd.x)).toBeLessThan(1e-6);
    expect(railAt0.x[0]).toBeGreaterThan(0.9);
  });

  it('R1-01: unifies rail-steered sweep & frameAt across default/steps/segments and intermediate rail steering', () => {
    const ribbon: Point2[] = [
      [-0.01, -0.001],
      [0.01, -0.001],
      [0.01, 0.001],
      [-0.01, 0.001],
    ];
    const railed = path
      .sample(
        [
          [0, 0, 0],
          [0, 0, 1],
        ],
        {
          rail: [
            [0, 0.2, 0],
            [0, 0.2, 1],
          ],
        },
      )
      .unwrap();

    for (const cfg of [{}, { steps: 1 }, { steps: 3 }, { steps: 17 }, { segments: 4 }]) {
      const m = model();
      expect(m.sweep({ path: railed, profile: ribbon, ...cfg }).status).toBe('ok');
      const { mesh } = m.toMesh().unwrap();
      m.dispose();
      const pos = mesh.attributes.position as Float32Array;
      const idx = mesh.indices as Uint16Array | Uint32Array;
      const xs: number[] = [];
      const ys: number[] = [];
      const zs: number[] = [];
      for (const vi of idx) {
        xs.push(pos[vi * 3] as number);
        ys.push(pos[vi * 3 + 1] as number);
        zs.push(pos[vi * 3 + 2] as number);
      }
      expect(1000 * (Math.max(...xs) - Math.min(...xs))).toBeCloseTo(2, 4);
      expect(1000 * (Math.max(...ys) - Math.min(...ys))).toBeCloseTo(20, 4);
      expect(1000 * (Math.max(...zs) - Math.min(...zs))).toBeCloseTo(1000, 4);
    }

    // Intermediate rail steering along a straight 2-point path (`steeredStraight`)
    const steered = path
      .sample(
        [
          [0, 0, 0],
          [0, 0, 1],
        ],
        {
          rail: [
            [0.2, 0, 0],
            [0, 0.2, 0.5],
            [0.2, 0, 1],
          ],
        },
      )
      .unwrap();
    expect(angleDeg(steered.frameAt(0).unwrap().x, [1, 0, 0])).toBeLessThan(1e-6);
    expect(angleDeg(steered.frameAt(0.5).unwrap().x, [0, 1, 0])).toBeLessThan(1e-6);
    expect(angleDeg(steered.frameAt(1).unwrap().x, [1, 0, 0])).toBeLessThan(1e-6);

    // Verify directly from exported sweep mesh indices at z = 0 vs z = 0.5
    for (const steps of [undefined, 4]) {
      const m = model();
      expect(
        m.sweep({
          path: steered,
          profile: ribbon,
          ...(steps === undefined ? {} : { steps }),
        }).status,
      ).toBe('ok');
      const { mesh } = m.toMesh().unwrap();
      m.dispose();
      const pos = mesh.attributes.position as Float32Array;
      const idx = mesh.indices as Uint16Array | Uint32Array;
      const midPts: Tuple3[] = [];
      const startPts: Tuple3[] = [];
      for (const vi of idx) {
        const pt: Tuple3 = [
          pos[vi * 3] as number,
          pos[vi * 3 + 1] as number,
          pos[vi * 3 + 2] as number,
        ];
        if (Math.abs(pt[2]) < 1e-5) startPts.push(pt);
        if (Math.abs(pt[2] - 0.5) < 1e-5) midPts.push(pt);
      }
      // At z = 0: wide edge (20 mm) along X; at z = 0.5: wide edge (20 mm) rotated to Y!
      expect(
        1000 * (Math.max(...startPts.map((p) => p[0])) - Math.min(...startPts.map((p) => p[0]))),
      ).toBeCloseTo(20, 3);
      expect(
        1000 * (Math.max(...midPts.map((p) => p[1])) - Math.min(...midPts.map((p) => p[1]))),
      ).toBeCloseTo(20, 3);
      expect(
        1000 * (Math.max(...midPts.map((p) => p[0])) - Math.min(...midPts.map((p) => p[0]))),
      ).toBeCloseTo(2, 3);
    }

    // Contrast with plain RMF / fixed-up on the same straight path (no intermediate 90 deg roll)
    const plainUp = path
      .sample(
        [
          [0, 0, 0],
          [0, 0, 1],
        ],
        { frame: 'up', up: [0, 1, 0] },
      )
      .unwrap();
    expect(angleDeg(plainUp.frameAt(0.5).unwrap().x, [1, 0, 0])).toBeLessThan(1e-6);
  });

  it('R1-02: preserves explicit sharp-corner miter rings under steps on equal and unequal elbows and rejects insufficient steps', () => {
    const ribbon: Point2[] = [
      [-0.01, -0.001],
      [0.01, -0.001],
      [0.01, 0.001],
      [-0.01, 0.001],
    ];
    for (const b of [0.23, 1.0]) {
      const elbow = path
        .sample(
          [
            [0, 0, 0],
            [1, 0, 0],
            [1, b, 0],
          ],
          { up: [0, 0, 1] },
        )
        .unwrap();
      const cornerNoSide = elbow.frameAt(1);
      expect(cornerNoSide.ok).toBe(false);
      if (!cornerNoSide.ok) {
        expect(cornerNoSide.error.detail).toMatchObject({ reason: 'ambiguous-corner' });
      }

      // Insufficient steps (< 2 runs) fails closed with locatable corner details
      const tooCoarse = model();
      const failRep = tooCoarse.sweep({ path: elbow, profile: ribbon, steps: 1 });
      tooCoarse.dispose();
      expect(failRep.status).toBe('failed');
      expect(failRep.error?.code).toBe('model-invalid-argument');
      expect(failRep.error?.detail).toMatchObject({
        reason: 'insufficient-steps-for-corners',
        requiredSteps: 2,
      });

      for (const steps of [undefined, 2, 3, 17]) {
        const m = model();
        expect(
          m.sweep({
            path: elbow,
            profile: ribbon,
            ...(steps === undefined ? {} : { steps }),
          }).status,
        ).toBe('ok');
        const { mesh } = m.toMesh().unwrap();
        m.dispose();
        const pos = mesh.attributes.position as Float32Array;
        const idx = mesh.indices as Uint16Array | Uint32Array;
        let nearestCornerMM = Infinity;
        let minSepGapMM = Infinity;
        for (const vi of idx) {
          const x = pos[vi * 3] as number;
          const y = pos[vi * 3 + 1] as number;
          nearestCornerMM = Math.min(nearestCornerMM, 1000 * Math.hypot(x - 1, y));
          minSepGapMM = Math.min(
            minSepGapMM,
            (1000 * (0.23 * (1 - x) + 0.385 * y)) / Math.hypot(0.23, 0.385),
          );
        }
        // Exact 10 * sqrt(2) = 14.1421 mm miter joint width, never diagonally shortcut!
        expect(nearestCornerMM).toBeCloseTo(10 * Math.SQRT2, 3);
        expect(minSepGapMM).toBeLessThan(0);
      }
    }
  });

  it('R1-03 & R1-04: captures multi-wave inflections at segments 2/3/32, fails closed on subdivision cap, and guards stations against float64 underflow', () => {
    const twoWaves = (t: number): Tuple3 => [t, 0.05 * Math.sin(4 * Math.PI * t), 0];
    for (const segs of [2, 3, 32]) {
      const sampled = path
        .sample(path.curve(twoWaves, { segments: segs }), { tolerance: 1e-5 })
        .unwrap();
      expect(sampled.length).toBeCloseTo(1.092382, 4);
      const crest = sampled.frameAt(sampled.length / 8).unwrap();
      expect(distMM(crest.point, [0.125, 0.05, 0])).toBeLessThan(0.05);
    }

    // Discontinuous jump exceeds tolerance even at MAX_ADAPTIVE_DEPTH and fails closed
    const jumpCurve = path.curve((t) => [t, t < 0.5 ? 0 : 0.2, 0], { segments: 2 });
    const jumpRes = path.sample(jumpCurve, { tolerance: 1e-5 });
    expect(jumpRes.ok).toBe(false);
    if (!jumpRes.ok)
      expect(jumpRes.error.detail).toMatchObject({ reason: 'curve-subdivision-limit' });

    // R1-04 zero-span and non-zero underflow / capacity guards
    const line = path
      .sample([
        [0, 0, 0],
        [2, 0, 0],
      ])
      .unwrap();
    expect(line.stations({ start: 1, end: 1, spacing: 0.1 }).unwrap()).toHaveLength(1);
    expect(line.stations({ start: 1, end: 1, spacing: Number.EPSILON / 4 }).unwrap()).toHaveLength(
      1,
    );

    const underflow = line.stations({ start: 1, end: 2, spacing: Number.EPSILON / 4 });
    expect(underflow.ok).toBe(false);
    if (!underflow.ok)
      expect(underflow.error.detail).toMatchObject({ reason: 'spacing-underflow' });

    const tooManySpacing = line.stations({ start: 0, end: 2, spacing: 1e-6 });
    expect(tooManySpacing.ok).toBe(false);
    if (!tooManySpacing.ok)
      expect(tooManySpacing.error.detail).toMatchObject({ reason: 'too-many-stations' });

    const tooManyCount = line.stations({ count: 200_000 });
    expect(tooManyCount.ok).toBe(false);
    if (!tooManyCount.ok)
      expect(tooManyCount.error.detail).toMatchObject({ reason: 'too-many-stations' });

    // Open vs closed boundary stations
    expect(line.stations({ start: 0, end: 1, spacing: 0.25 }).unwrap()).toHaveLength(5);
    const loop = path
      .sample(
        [
          [0, 0, 0],
          [1, 0, 0],
          [1, 1, 0],
          [0, 1, 0],
        ],
        { closed: true },
      )
      .unwrap();
    const loopStations = loop.stations({ spacing: 1.0, side: 'out' }).unwrap();
    expect(loopStations).toHaveLength(4);
  });
});

describe('S1 Fixture A (1.6 m Pipe + 8 Clamps) & R0-01 non-coincident display density gate', () => {
  it('restores straight -> 100 deg -> straight byte-identically, verifies exported clamp meshes at near & far LODs across 0..100 deg, and reproduces stale/untilted counterexamples', () => {
    const straight0 = buildPipeAssembly(0, 24, 48);
    const bent100 = buildPipeAssembly(100, 24, 48);
    const straight1 = buildPipeAssembly(0, 24, 48);

    const d0 = listedMeshFieldsDigest(straight0.mesh);
    const d1 = listedMeshFieldsDigest(straight1.mesh);
    expect(d1).toBe(d0);
    expect(bent100.report.triangles).toBe(3084);

    const far100 = buildPipeAssembly(100, 8, 16);
    expect(far100.report.triangles).toBe(492);

    const angles = [0, 10, 20, 30, 40, 45, 50, 60, 70, 80, 90, 100];
    for (const deg of angles) {
      const near = buildPipeAssembly(deg, 24, 48);
      const far = buildPipeAssembly(deg, 8, 16);
      const nearClamps = extractExportedClamps(near.mesh, near.sidecar);
      const farClamps = extractExportedClamps(far.mesh, far.sidecar);
      expect(nearClamps.size).toBe(CLAMP_COUNT);
      expect(farClamps.size).toBe(CLAMP_COUNT);

      for (let i = 0; i < CLAMP_COUNT; i++) {
        const t = (0.1 + 0.2 * i) / PIPE_LEN;
        const expectedPos = analyticArcPoint(deg, t);
        const expectedTan = analyticArcTangent(deg, t);

        for (const [sides, exportedMap] of [
          [24, nearClamps],
          [8, farClamps],
        ] as const) {
          const clamp = exportedMap.get(i + 1);
          expect(clamp).toBeDefined();
          if (clamp === undefined) continue;
          expect(clamp.triangles).toBe(4 * sides - 4);
          expect(clamp.points.length).toBe(2 * sides);
          expect(distMM(clamp.center, expectedPos)).toBeLessThan(0.1);

          let minAxial = Infinity;
          let maxAxial = -Infinity;
          for (const pt of clamp.points) {
            const dx = pt[0] - clamp.center[0];
            const dy = pt[1] - clamp.center[1];
            const dz = pt[2] - clamp.center[2];
            const axial = dx * expectedTan[0] + dy * expectedTan[1] + dz * expectedTan[2];
            const rx = dx - axial * expectedTan[0];
            const ry = dy - axial * expectedTan[1];
            const rz = dz - axial * expectedTan[2];
            const radialMM = 1000 * Math.hypot(rx, ry, rz);
            expect(Math.abs(radialMM - CLAMP_RADIUS * 1000)).toBeLessThan(0.08);
            minAxial = Math.min(minAxial, axial);
            maxAxial = Math.max(maxAxial, axial);
          }
          expect(1000 * (maxAxial - minAxial)).toBeCloseTo(CLAMP_WIDTH * 1000, 1);
        }

        const nearCenter = (nearClamps.get(i + 1) as ExportedClampGeometry).center;
        const farCenter = (farClamps.get(i + 1) as ExportedClampGeometry).center;
        expect(distMM(nearCenter, farCenter)).toBeLessThan(0.02);
      }
    }

    let maxStaleMM = 0;
    let maxUntiltedDeg = 0;
    for (let i = 0; i < CLAMP_COUNT; i++) {
      const t = (0.1 + 0.2 * i) / PIPE_LEN;
      maxStaleMM = Math.max(maxStaleMM, distMM(analyticArcPoint(0, t), analyticArcPoint(100, t)));
      maxUntiltedDeg = Math.max(maxUntiltedDeg, angleDeg([1, 0, 0], analyticArcTangent(100, t)));
    }
    expect(maxStaleMM).toBeCloseTo(322.02, 1);
    expect(maxUntiltedDeg).toBeCloseTo(43.75, 4);
  });

  it('R0-01: passes non-coincident display spans [16, 17, 47, 48] x starts [100, 73] mm (< 0.1 mm, < 0.1 deg) while catching nearest-ring snap and display-chord interpolation', () => {
    const curve = buildPipeCenterline(100);
    const sharedPath = path.sample(curve, { frame: 'up', up: [0, 0, 1], tolerance: 1e-5 }).unwrap();
    const radius = PIPE_LEN / ((100 * Math.PI) / 180);

    for (const spans of [16, 17, 47, 48]) {
      const m = model();
      m.sweep({
        profile: circleProfile(HOSE_RADIUS, 8),
        path: sharedPath,
        steps: spans,
        caps: true,
        sharpAngle: 62,
        label: 'hose',
        material: 'rubber',
      });
      m.uv.project({ mode: 'box', scale: 1 });
      const mesh = m.toMesh({ normals: { mode: 'weighted' } }).unwrap().mesh;
      m.dispose();

      const pos = mesh.attributes.position as Float32Array;
      const ringMap = new Map<number, [number, number]>();
      for (const idx of mesh.indices as Uint32Array) {
        if (Math.abs((pos[idx * 3 + 2] as number) - HOSE_RADIUS) < 1e-5) {
          ringMap.set(pos[idx * 3] as number, [pos[idx * 3] as number, pos[idx * 3 + 1] as number]);
        }
      }
      const rings = [...ringMap.values()].sort((a, b) => a[0] - b[0]);
      expect(rings.length).toBe(spans + 1);

      const halfStepAngle = (100 * Math.PI) / 180 / (2 * spans);
      const expectedMeshSagittaMM = 1000 * radius * (1 - Math.cos(halfStepAngle));
      expect(expectedMeshSagittaMM).toBeGreaterThan(0.05);

      for (const startM of [0.1, 0.073]) {
        let worstCurveMM = 0;
        let worstCurveDeg = 0;
        let worstSectionDeg = 0;
        let worstBadSnapMM = 0;
        let worstBadChordMM = 0;

        for (let i = 0; i < CLAMP_COUNT; i++) {
          const dist = startM + 0.2 * i;
          const t = dist / PIPE_LEN;
          const exactP = analyticArcPoint(100, t);
          const exactT = analyticArcTangent(100, t);
          const exactX: Tuple3 = [-exactT[1], exactT[0], 0];

          const queried = sharedPath.frameAt(dist).unwrap();
          worstCurveMM = Math.max(worstCurveMM, distMM(queried.point, exactP));
          worstCurveDeg = Math.max(worstCurveDeg, angleDeg(queried.tangent, exactT));
          worstSectionDeg = Math.max(
            worstSectionDeg,
            angleDeg(queried.x, exactX),
            angleDeg(queried.y, [0, 0, 1]),
          );

          const x = t * spans;
          const snapRing = rings[Math.round(x)] as [number, number];
          worstBadSnapMM = Math.max(worstBadSnapMM, distMM([snapRing[0], snapRing[1], 0], exactP));

          const k = Math.min(spans - 1, Math.floor(x));
          const frac = x - k;
          const r0 = rings[k] as [number, number];
          const r1 = rings[k + 1] as [number, number];
          const chordPt: Tuple3 = [
            r0[0] + (r1[0] - r0[0]) * frac,
            r0[1] + (r1[1] - r0[1]) * frac,
            0,
          ];
          worstBadChordMM = Math.max(worstBadChordMM, distMM(chordPt, exactP));
        }

        expect(worstCurveMM).toBeLessThan(0.1);
        expect(worstCurveDeg).toBeLessThan(0.1);
        expect(worstSectionDeg).toBeLessThan(0.1);

        if (!(startM === 0.1 && spans % 16 === 0)) {
          expect(worstBadSnapMM).toBeGreaterThan(1.0);
        }
        if (
          spans === 17 ||
          (spans === 47 && startM === 0.1) ||
          (spans === 16 && startM === 0.073)
        ) {
          expect(worstBadChordMM).toBeGreaterThan(0.1);
        }
      }
    }
  });
});

describe('S1 Fixture B (3D Space Curve Flat LED Strip) & R0-02 roll/seam/invariance verification', () => {
  const FLAT_STRIP_PROFILE: Point2[] = [
    [-0.006, -0.0012],
    [0.006, -0.0012],
    [0.006, 0.0012],
    [-0.006, 0.0012],
  ];

  function closedSpaceLoopPoint(t: number): Tuple3 {
    const phi = 2 * Math.PI * t;
    const r = 0.42 + 0.09 * Math.cos(3 * phi);
    return [r * Math.cos(phi), r * Math.sin(phi), 0.11 * Math.sin(2 * phi)];
  }

  function openSpaceWavePoint(t: number): Tuple3 {
    return [1.2 * t, 0.18 * Math.sin(2 * Math.PI * t), 0.14 * Math.cos(1.5 * Math.PI * t)];
  }

  function buildLedStripProject(
    sampled: SampledPath,
    stripSteps: number,
    beadSpacingOrCount: { readonly count: number } | { readonly spacing: number },
    beadSize: Tuple3 = [0.008, 0.0025, 0.005],
  ) {
    const m = model();
    expect(
      m.sweep({
        profile: FLAT_STRIP_PROFILE,
        path: sampled,
        steps: stripSteps,
        caps: !sampled.closed,
        label: 'strip',
        material: 'silicone',
      }).status,
    ).toBe('ok');

    const poses = sampled.stations(beadSpacingOrCount).unwrap();
    for (const [idx, pose] of poses.entries()) {
      const bead = model();
      // Asymmetric flat LED bead: wide in X, thin in Y (+Y is front lens), short along tangent Z
      bead.box({ size: beadSize, tag: 'led_body', material: 'emitter' });
      bead.attributes(sel.facing('+y').one(), { tag: 'led_lens' });
      const v = bead.store.views();
      for (let k = 0; k < v.vertexHighWater; k++) {
        if (((v.vGen[k] ?? 0) & 0x80000000) === 0) continue;
        const lx = v.pos[k * 3] as number;
        const ly = (v.pos[k * 3 + 1] as number) + 0.0012 + 0.5 * beadSize[1];
        const lz = v.pos[k * 3 + 2] as number;
        const wx = pose.point[0] + pose.x[0] * lx + pose.y[0] * ly + pose.tangent[0] * lz;
        const wy = pose.point[1] + pose.x[1] * lx + pose.y[1] * ly + pose.tangent[1] * lz;
        const wz = pose.point[2] + pose.x[2] * lx + pose.y[2] * ly + pose.tangent[2] * lz;
        bead.store.setPosition(k, wx, wy, wz);
      }
      expect(m.append(bead, { label: `led_${idx}` }).status).toBe('ok');
      bead.dispose();
    }
    return { model: m, poses };
  }

  interface ExportedBeadGeometry {
    readonly bodyTriangles: number;
    readonly lensTriangles: number;
    readonly bodyCenter: Tuple3;
    readonly lensCenter: Tuple3;
    readonly lensNormal: Tuple3;
    readonly lensCorners: readonly Tuple3[];
  }

  function extractExportedBeads(m: ReturnType<typeof model>): Map<number, ExportedBeadGeometry> {
    m.uv.project({ mode: 'box', scale: 1 });
    const exported = m.toMesh({ normals: { mode: 'flat' } }).unwrap();
    const { mesh, sidecar } = exported;
    const pos = mesh.attributes.position as Float32Array;
    const nrm = mesh.attributes.normal as Float32Array;
    const indices = mesh.indices as Uint16Array | Uint32Array;
    const lensTag = sidecar.tagNames.indexOf('led_lens');

    const acc = new Map<
      number,
      {
        bodyTris: number;
        lensTris: number;
        bodyPts: Map<string, Tuple3>;
        lensPts: Map<string, Tuple3>;
        lensNrmSum: [number, number, number];
      }
    >();

    for (let t = 0; t < sidecar.triangleFace.length; t++) {
      const f = sidecar.triangleFace[t] as number;
      const lbl = sidecar.labelNames[sidecar.faceLabel[f] as number] ?? '';
      if (!lbl.startsWith('led_')) continue;
      const beadIdx = Number.parseInt(lbl.slice(4), 10);
      let entry = acc.get(beadIdx);
      if (entry === undefined) {
        entry = {
          bodyTris: 0,
          lensTris: 0,
          bodyPts: new Map(),
          lensPts: new Map(),
          lensNrmSum: [0, 0, 0],
        };
        acc.set(beadIdx, entry);
      }
      entry.bodyTris++;
      const isLens =
        lensTag >= 0 &&
        (((sidecar.faceTags[f * sidecar.tagWords + (lensTag >>> 5)] ?? 0) >>> (lensTag & 31)) &
          1) !==
          0;
      if (isLens) entry.lensTris++;

      for (let c = 0; c < 3; c++) {
        const vi = indices[t * 3 + c] as number;
        const pt: Tuple3 = [
          pos[vi * 3] as number,
          pos[vi * 3 + 1] as number,
          pos[vi * 3 + 2] as number,
        ];
        const key = `${pt[0].toFixed(7)},${pt[1].toFixed(7)},${pt[2].toFixed(7)}`;
        entry.bodyPts.set(key, pt);
        if (isLens) {
          entry.lensPts.set(key, pt);
          entry.lensNrmSum[0] += nrm[vi * 3] as number;
          entry.lensNrmSum[1] += nrm[vi * 3 + 1] as number;
          entry.lensNrmSum[2] += nrm[vi * 3 + 2] as number;
        }
      }
    }

    const meanPoint = (pts: readonly Tuple3[]): Tuple3 => {
      let sx = 0;
      let sy = 0;
      let sz = 0;
      for (const p of pts) {
        sx += p[0];
        sy += p[1];
        sz += p[2];
      }
      return [sx / pts.length, sy / pts.length, sz / pts.length];
    };

    const out = new Map<number, ExportedBeadGeometry>();
    for (const [k, e] of acc.entries()) {
      const bPts = [...e.bodyPts.values()];
      const lPts = [...e.lensPts.values()];
      const nl = Math.hypot(e.lensNrmSum[0], e.lensNrmSum[1], e.lensNrmSum[2]) || 1;
      out.set(k, {
        bodyTriangles: e.bodyTris,
        lensTriangles: e.lensTris,
        bodyCenter: meanPoint(bPts),
        lensCenter: meanPoint(lPts),
        lensNormal: [e.lensNrmSum[0] / nl, e.lensNrmSum[1] / nl, e.lensNrmSum[2] / nl],
        lensCorners: lPts,
      });
    }
    return out;
  }

  function buildIndependentRmfReference(
    pointFn: (t: number) => Tuple3,
    closed: boolean,
    refN = 2400,
  ) {
    const norm3 = (v: Tuple3): Tuple3 => {
      const l = Math.hypot(v[0], v[1], v[2]);
      return [v[0] / l, v[1] / l, v[2] / l];
    };
    const cross3 = (a: Tuple3, b: Tuple3): Tuple3 => [
      a[1] * b[2] - a[2] * b[1],
      a[2] * b[0] - a[0] * b[2],
      a[0] * b[1] - a[1] * b[0],
    ];
    const dot3 = (a: Tuple3, b: Tuple3): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
    const rot3 = (v: Tuple3, axis: Tuple3, ang: number): Tuple3 => {
      const c = Math.cos(ang);
      const s = Math.sin(ang);
      const k = cross3(axis, v);
      const d = dot3(axis, v) * (1 - c);
      return [
        v[0] * c + k[0] * s + axis[0] * d,
        v[1] * c + k[1] * s + axis[1] * d,
        v[2] * c + k[2] * s + axis[2] * d,
      ];
    };
    const transport = (yPrev: Tuple3, p0: Tuple3, t0: Tuple3, p1: Tuple3, t1: Tuple3): Tuple3 => {
      const v1: Tuple3 = [p1[0] - p0[0], p1[1] - p0[1], p1[2] - p0[2]];
      const c1 = dot3(v1, v1);
      const rL: Tuple3 = [
        yPrev[0] - (2 / c1) * dot3(v1, yPrev) * v1[0],
        yPrev[1] - (2 / c1) * dot3(v1, yPrev) * v1[1],
        yPrev[2] - (2 / c1) * dot3(v1, yPrev) * v1[2],
      ];
      const tL: Tuple3 = [
        t0[0] - (2 / c1) * dot3(v1, t0) * v1[0],
        t0[1] - (2 / c1) * dot3(v1, t0) * v1[1],
        t0[2] - (2 / c1) * dot3(v1, t0) * v1[2],
      ];
      const v2: Tuple3 = [t1[0] - tL[0], t1[1] - tL[1], t1[2] - tL[2]];
      const c2 = dot3(v2, v2);
      const yn: Tuple3 =
        c2 > 1e-18
          ? [
              rL[0] - (2 / c2) * dot3(v2, rL) * v2[0],
              rL[1] - (2 / c2) * dot3(v2, rL) * v2[1],
              rL[2] - (2 / c2) * dot3(v2, rL) * v2[2],
            ]
          : rL;
      const d = dot3(yn, t1);
      return norm3([yn[0] - t1[0] * d, yn[1] - t1[1] * d, yn[2] - t1[2] * d]);
    };

    const count = closed ? refN : refN + 1;
    const pts: Tuple3[] = Array.from({ length: count }, (_, k) => pointFn(k / refN));
    const sArr: number[] = [0];
    for (let k = 0; k < refN; k++) {
      const a = pts[k] as Tuple3;
      const b = pts[(k + 1) % count] as Tuple3;
      sArr.push((sArr[k] as number) + Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]));
    }
    const totalLength = sArr[refN] as number;

    const tan: Tuple3[] = Array.from({ length: count }, (_, k) => {
      const a = closed
        ? (pts[(k - 1 + count) % count] as Tuple3)
        : (pts[Math.max(0, k - 1)] as Tuple3);
      const b = closed ? (pts[(k + 1) % count] as Tuple3) : (pts[Math.min(refN, k + 1)] as Tuple3);
      return norm3([b[0] - a[0], b[1] - a[1], b[2] - a[2]]);
    });

    const x0 = norm3(cross3([0, 0, 1], tan[0] as Tuple3));
    const rawY: Tuple3[] = [norm3(cross3(tan[0] as Tuple3, x0))];
    const steps = closed ? count - 1 : refN;
    for (let k = 0; k < steps; k++) {
      rawY.push(
        transport(
          rawY[k] as Tuple3,
          pts[k] as Tuple3,
          tan[k] as Tuple3,
          pts[k + 1] as Tuple3,
          tan[k + 1] as Tuple3,
        ),
      );
    }

    let twistAdjust = 0;
    if (closed) {
      const yEndAtStart = transport(
        rawY[count - 1] as Tuple3,
        pts[count - 1] as Tuple3,
        tan[count - 1] as Tuple3,
        pts[0] as Tuple3,
        tan[0] as Tuple3,
      );
      twistAdjust = Math.atan2(
        dot3(tan[0] as Tuple3, cross3(yEndAtStart, rawY[0] as Tuple3)),
        dot3(yEndAtStart, rawY[0] as Tuple3),
      );
    }

    const adjY: Tuple3[] = rawY.map((yk, k) =>
      closed
        ? norm3(rot3(yk, tan[k] as Tuple3, twistAdjust * ((sArr[k] as number) / totalLength)))
        : yk,
    );

    const atDistance = (dist: number) => {
      const d = closed ? ((dist % totalLength) + totalLength) % totalLength : dist;
      let rk = 0;
      while (rk + 1 < refN && (sArr[rk + 1] as number) < d) rk++;
      const nextK = (rk + 1) % count;
      const ds = Math.max(1e-12, (sArr[rk + 1] as number) - (sArr[rk] as number));
      const alpha = (d - (sArr[rk] as number)) / ds;
      const pA = pts[rk] as Tuple3;
      const pB = pts[nextK] as Tuple3;
      const tA = tan[rk] as Tuple3;
      const tB = tan[nextK] as Tuple3;
      const yA = adjY[rk] as Tuple3;
      const yB = adjY[nextK] as Tuple3;
      const point: Tuple3 = [
        pA[0] * (1 - alpha) + pB[0] * alpha,
        pA[1] * (1 - alpha) + pB[1] * alpha,
        pA[2] * (1 - alpha) + pB[2] * alpha,
      ];
      const tangent = norm3([
        tA[0] * (1 - alpha) + tB[0] * alpha,
        tA[1] * (1 - alpha) + tB[1] * alpha,
        tA[2] * (1 - alpha) + tB[2] * alpha,
      ]);
      const rawInterpY: Tuple3 = [
        yA[0] * (1 - alpha) + yB[0] * alpha,
        yA[1] * (1 - alpha) + yB[1] * alpha,
        yA[2] * (1 - alpha) + yB[2] * alpha,
      ];
      const proj = dot3(rawInterpY, tangent);
      const y = norm3([
        rawInterpY[0] - tangent[0] * proj,
        rawInterpY[1] - tangent[1] * proj,
        rawInterpY[2] - tangent[2] * proj,
      ]);
      const x = norm3(cross3(y, tangent));
      return { point, tangent, x, y };
    };

    return { totalLength, atDistance };
  }

  function verifyBeadSpansAgainstIndependentAxes(
    bead: ExportedBeadGeometry,
    indep: {
      readonly point: Tuple3;
      readonly tangent: Tuple3;
      readonly x: Tuple3;
      readonly y: Tuple3;
    },
    beadSize: Tuple3,
  ) {
    const lensOffset = 0.0012 + beadSize[1];
    const bodyOffset = 0.0012 + 0.5 * beadSize[1];
    const expectedLens: Tuple3 = [
      indep.point[0] + indep.y[0] * lensOffset,
      indep.point[1] + indep.y[1] * lensOffset,
      indep.point[2] + indep.y[2] * lensOffset,
    ];
    const expectedBody: Tuple3 = [
      indep.point[0] + indep.y[0] * bodyOffset,
      indep.point[1] + indep.y[1] * bodyOffset,
      indep.point[2] + indep.y[2] * bodyOffset,
    ];
    expect(bead.bodyTriangles).toBe(12);
    expect(bead.lensTriangles).toBe(2);
    expect(bead.lensCorners.length).toBe(4);
    expect(distMM(bead.lensCenter, expectedLens)).toBeLessThan(0.18);
    expect(distMM(bead.bodyCenter, expectedBody)).toBeLessThan(0.18);
    expect(angleDeg(bead.lensNormal, indep.y)).toBeLessThan(0.2);

    const projX: number[] = [];
    const projY: number[] = [];
    const projZ: number[] = [];
    for (const c of bead.lensCorners) {
      const dx = c[0] - expectedLens[0];
      const dy = c[1] - expectedLens[1];
      const dz = c[2] - expectedLens[2];
      projX.push(1000 * (dx * indep.x[0] + dy * indep.x[1] + dz * indep.x[2]));
      projY.push(1000 * (dx * indep.y[0] + dy * indep.y[1] + dz * indep.y[2]));
      projZ.push(1000 * (dx * indep.tangent[0] + dy * indep.tangent[1] + dz * indep.tangent[2]));
    }
    expect(Math.max(...projX) - Math.min(...projX)).toBeCloseTo(beadSize[0] * 1000, 1);
    expect(Math.max(...projZ) - Math.min(...projZ)).toBeCloseTo(beadSize[2] * 1000, 1);
    expect(Math.max(...projY) - Math.min(...projY)).toBeLessThan(0.05);
  }

  it('places flat LED beads on open & closed 3D space curves with continuous outward normals, zero seam flip/duplication, and display-mesh invariance', () => {
    const beadSize: Tuple3 = [0.008, 0.0025, 0.005];
    const closedCurve = path.curve(closedSpaceLoopPoint, { tolerance: 1e-5 });
    const closedSampled = path
      .sample(closedCurve, { closed: true, frame: 'rmf', up: [0, 0, 1], tolerance: 1e-5 })
      .unwrap();
    const closedRef = buildIndependentRmfReference(closedSpaceLoopPoint, true, 2400);

    const coarse = buildLedStripProject(closedSampled, 24, { count: 20 }, beadSize);
    const fine = buildLedStripProject(closedSampled, 96, { count: 20 }, beadSize);
    try {
      const coarseExported = extractExportedBeads(coarse.model);
      const fineExported = extractExportedBeads(fine.model);

      // Exact N=20 exported 3D bead parts in the finished mesh (never 0, never N+1 seam duplicate!)
      expect(coarseExported.size).toBe(20);
      expect(fineExported.size).toBe(20);
      expect(
        distMM(
          (fineExported.get(0) as ExportedBeadGeometry).lensCenter,
          (fineExported.get(19) as ExportedBeadGeometry).lensCenter,
        ),
      ).toBeGreaterThan(40);

      for (let i = 0; i < 20; i++) {
        const cBead = coarseExported.get(i);
        const fBead = fineExported.get(i);
        expect(cBead).toBeDefined();
        expect(fBead).toBeDefined();
        if (cBead === undefined || fBead === undefined) continue;

        const indep = closedRef.atDistance((closedRef.totalLength * i) / 20);
        verifyBeadSpansAgainstIndependentAxes(cBead, indep, beadSize);
        verifyBeadSpansAgainstIndependentAxes(fBead, indep, beadSize);

        // Display-mesh step invariance verified directly on exported 3D bead vertices & normals
        expect(distMM(cBead.lensCenter, fBead.lensCenter)).toBeLessThan(0.01);
        expect(angleDeg(cBead.lensNormal, fBead.lensNormal)).toBeLessThan(0.01);

        // Seam & loop continuity around all 20 exported beads including 19 -> 0
        const nextBead = fineExported.get((i + 1) % 20) as ExportedBeadGeometry;
        expect(angleDeg(fBead.lensNormal, nextBead.lensNormal)).toBeLessThan(45);
      }

      // Changing spacing & swapping bead size verified directly on exported mesh parts
      const swappedSize: Tuple3 = [0.01, 0.003, 0.006];
      const denserReplaced = buildLedStripProject(
        closedSampled,
        48,
        { spacing: 0.08 },
        swappedSize,
      );
      try {
        const denserExported = extractExportedBeads(denserReplaced.model);
        expect(denserExported.size).toBe(denserReplaced.poses.length);
        expect(denserExported.size).toBeGreaterThan(25);
        for (let i = 0; i < denserExported.size; i++) {
          const b = denserExported.get(i) as ExportedBeadGeometry;
          const indep = closedRef.atDistance(i * 0.08);
          verifyBeadSpansAgainstIndependentAxes(b, indep, swappedSize);
        }
      } finally {
        denserReplaced.model.dispose();
      }
    } finally {
      coarse.model.dispose();
      fine.model.dispose();
    }

    const openCurve = path.curve(openSpaceWavePoint, { tolerance: 1e-5 });
    const openSampled = path
      .sample(openCurve, { closed: false, frame: 'rmf', up: [0, 0, 1], tolerance: 1e-5 })
      .unwrap();
    const openRef = buildIndependentRmfReference(openSpaceWavePoint, false, 2400);
    const openCoarse = buildLedStripProject(openSampled, 24, { count: 12 }, beadSize);
    const openFine = buildLedStripProject(openSampled, 96, { count: 12 }, beadSize);
    try {
      const openCoarseExported = extractExportedBeads(openCoarse.model);
      const openFineExported = extractExportedBeads(openFine.model);
      expect(openCoarseExported.size).toBe(12);
      expect(openFineExported.size).toBe(12);

      for (let i = 0; i < 12; i++) {
        const cBead = openCoarseExported.get(i);
        const fBead = openFineExported.get(i);
        expect(cBead).toBeDefined();
        expect(fBead).toBeDefined();
        if (cBead === undefined || fBead === undefined) continue;

        const indep = openRef.atDistance((openRef.totalLength * i) / 11);
        verifyBeadSpansAgainstIndependentAxes(cBead, indep, beadSize);
        verifyBeadSpansAgainstIndependentAxes(fBead, indep, beadSize);

        expect(distMM(cBead.lensCenter, fBead.lensCenter)).toBeLessThan(0.01);
        expect(angleDeg(cBead.lensNormal, fBead.lensNormal)).toBeLessThan(0.01);
        if (i + 1 < 12) {
          const nextBead = openFineExported.get(i + 1) as ExportedBeadGeometry;
          expect(angleDeg(fBead.lensNormal, nextBead.lensNormal)).toBeLessThan(30);
        }
      }
    } finally {
      openCoarse.model.dispose();
      openFine.model.dispose();
    }
  });
});
