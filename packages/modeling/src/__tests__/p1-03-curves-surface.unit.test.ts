import { describe, expect, it } from 'vitest';
import {
  absarc,
  absellipse,
  arc,
  bezierCurveTo,
  closePath,
  createStroke2D,
  evalCatmullRomPoint,
  lineTo,
  moveTo,
  path,
  quadraticCurveTo,
  resolveTorusSegments,
  sampleCatmullRomPoints,
  samplePathWithFrames,
  sampleRevolutionModulationTable,
  sampleStroke2D,
  sampleSweepModulationTable,
  segmentsFor,
  triangulateStrokeRegion,
} from '../composable/curves';
import { length, sub, type Tuple3 } from '../geom';

describe('P1-03 curve, torus naming, stroke2D, and modulation tables (zero-WASM)', () => {
  it('resolves canonical torus ringSegments/sectionSegments without swapping or aliasing conflicts', () => {
    const canon = resolveTorusSegments({ ringSegments: 10, sectionSegments: 28 });
    expect(canon.ok).toBe(true);
    if (canon.ok) expect(canon.value).toEqual({ ringSegments: 10, sectionSegments: 28 });

    const legacy = resolveTorusSegments({ tubularSegments: 12, radialSegments: 20 });
    expect(legacy.ok).toBe(true);
    if (legacy.ok) expect(legacy.value).toEqual({ ringSegments: 12, sectionSegments: 20 });

    expect(resolveTorusSegments({ ringSegments: 12, tubularSegments: 12 }).ok).toBe(false);
    expect(resolveTorusSegments({ sectionSegments: 12, radialSegments: 12 }).ok).toBe(false);
    expect(resolveTorusSegments({ ringSegments: 2 }).ok).toBe(false);
  });

  it('bounds chord sagitta with segmentsFor', () => {
    const r = 2.0;
    const tol = 0.005;
    const res = segmentsFor(r, tol, 3);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    const sagitta = r * (1 - Math.cos(Math.PI / res.value));
    expect(sagitta).toBeLessThanOrEqual(tol + 1e-12);
    expect(r * (1 - Math.cos(Math.PI / (res.value - 1)))).toBeGreaterThan(tol);
  });

  it('unifies uniform vs centripetal Catmull-Rom as explicit strategies on non-uniform control points', () => {
    const pts: Tuple3[] = [
      [0, 0, 0],
      [0.1, 0, 0],
      [0.15, 0.5, 0],
      [5, 0, 0],
    ];
    const uRes = sampleCatmullRomPoints(pts, false, 8, 'uniform');
    const cRes = sampleCatmullRomPoints(pts, false, 8, 'centripetal');
    expect(uRes.ok).toBe(true);
    expect(cRes.ok).toBe(true);
    if (!uRes.ok || !cRes.ok) return;
    expect(uRes.value.length).toBe(cRes.value.length);
    const maxDiff = Math.max(...uRes.value.map((p, i) => length(sub(p, cRes.value[i] as Tuple3))));
    expect(maxDiff).toBeGreaterThan(0.1);

    // Explicit path.catmullRom parametrization matches sampleCatmullRomPoints.
    const uSpec = path.catmullRom(pts, { segments: 8, parametrization: 'uniform' });
    const cSpec = path.catmullRom(pts, { segments: 8, parametrization: 'centripetal' });
    const uSampled = samplePathWithFrames(uSpec);
    const cSampled = samplePathWithFrames(cSpec);
    expect(uSampled.ok).toBe(true);
    expect(cSampled.ok).toBe(true);
    if (!uSampled.ok || !cSampled.ok) return;
    const p0 = pts[0] as Tuple3;
    const p1 = pts[1] as Tuple3;
    const p2 = pts[2] as Tuple3;
    const p3 = pts[3] as Tuple3;
    const uMid = evalCatmullRomPoint(p0, p1, p2, p3, 0.5, 'uniform');
    const cMid = evalCatmullRomPoint(p0, p1, p2, p3, 0.5, 'centripetal');
    expect(uMid.ok && cMid.ok).toBe(true);
    if (uMid.ok && cMid.ok) expect(length(sub(uMid.value, cMid.value))).toBeGreaterThan(0.05);
    expect(uSampled.value.frames.length).toBe(uRes.value.length);
    expect(cSampled.value.frames.length).toBe(cRes.value.length);
  });

  it('supports arc, helix, curve, and reverse paths with non-coplanar closed RMF continuity', () => {
    const arcPath = samplePathWithFrames(
      path.arc({ radius: 2, angle: 90, axis: 'y', tolerance: 1e-3 }),
    );
    expect(arcPath.ok).toBe(true);
    if (arcPath.ok) {
      expect(arcPath.value.length).toBeCloseTo(Math.PI, 2);
      for (const f of arcPath.value.frames) {
        expect(Math.hypot(f.point[0], f.point[2])).toBeCloseTo(2, 6);
      }
    }
    const revArc = samplePathWithFrames(path.reverse(path.arc({ radius: 2, angle: 90 })));
    expect(revArc.ok).toBe(true);

    const helix = samplePathWithFrames(
      path.helix({ radius: 1, pitch: 1, turns: 1.5, segments: 16 }),
    );
    expect(helix.ok).toBe(true);
    if (helix.ok) expect(helix.value.frames.at(-1)?.point[1]).toBeCloseTo(1.5, 6);

    const fnCurve = samplePathWithFrames(
      path.curve((t) => [t * 2, Math.sin(t * Math.PI), 0], { domain: [0, 1], tolerance: 1e-3 }),
    );
    expect(fnCurve.ok).toBe(true);

    const knotPts: Tuple3[] = Array.from({ length: 32 }, (_, i) => {
      const t = (2 * Math.PI * i) / 32;
      return [
        Math.sin(t) + 2 * Math.sin(2 * t),
        Math.cos(t) - 2 * Math.cos(2 * t),
        -Math.sin(3 * t),
      ];
    });
    const knot = samplePathWithFrames(path.catmullRom(knotPts, { segments: 2 }), {
      closed: true,
      frame: 'rmf',
    });
    expect(knot.ok).toBe(true);
    if (knot.ok) {
      const f0 = knot.value.frameAt(0);
      const fEnd = knot.value.frameAt(knot.value.length);
      expect(f0.ok && fEnd.ok).toBe(true);
      if (f0.ok && fEnd.ok) {
        const dotX =
          f0.value.x[0] * fEnd.value.x[0] +
          f0.value.x[1] * fEnd.value.x[1] +
          f0.value.x[2] * fEnd.value.x[2];
        expect(dotX).toBeGreaterThan(0.99);
      }
    }
  });

  it('builds immutable Stroke2D contours, samples curves within tolerance, fills holes, and subdivides long edges', () => {
    const s0 = createStroke2D();
    const s1 = moveTo(s0, 0, 0);
    const s2 = lineTo(s1, 2, 0);
    const s3 = quadraticCurveTo(s2, 2.5, 0, 2.5, 0.5);
    const s4 = bezierCurveTo(s3, 2.5, 1.5, 1.5, 2, 0.5, 2);
    const s5 = arc(s4, 0, -0.5, 0.5, Math.PI / 2, Math.PI, false);
    const s6 = closePath(s5);
    // Original immutable strokes remain unchanged.
    expect(s0.commands.length).toBe(0);
    expect(s1.commands.length).toBe(1);
    expect(s6.commands.length).toBe(6);

    const sampled = sampleStroke2D(s6, { tolerance: 1e-3 });
    expect(sampled.ok).toBe(true);
    if (sampled.ok) {
      expect(sampled.value.length).toBe(1);
      expect(sampled.value[0]?.closed).toBe(true);
      expect((sampled.value[0]?.points.length ?? 0) > 10).toBe(true);
    }

    const circleStroke = closePath(absarc(createStroke2D(), 0, 0, 1.5, 0, 2 * Math.PI));
    const sampledCircle = sampleStroke2D(circleStroke, { tolerance: 0.005 });
    expect(sampledCircle.ok).toBe(true);
    if (sampledCircle.ok) {
      const pts = sampledCircle.value[0]?.points ?? [];
      for (const p of pts) {
        expect(Math.abs(Math.hypot(p[0], p[1]) - 1.5)).toBeLessThan(1e-9);
      }
    }

    const ellipseStroke = closePath(
      absellipse(createStroke2D(), 1, 2, 2, 1, 0, 2 * Math.PI, false, Math.PI / 4),
    );
    expect(sampleStroke2D(ellipseStroke, { tolerance: 0.01 }).ok).toBe(true);

    // Triangulate square with hole, maxEdgeLength subdivision, and normalized UVs.
    const outer = [
      [-2, -2],
      [2, -2],
      [2, 2],
      [-2, 2],
    ] as const;
    const hole = [
      [-0.5, -0.5],
      [0.5, -0.5],
      [0.5, 0.5],
      [-0.5, 0.5],
    ] as const;
    const region = triangulateStrokeRegion(outer, {
      holes: [hole],
      maxEdgeLength: 1.0,
      uvScale: [2, 3],
      normalizeUvs: true,
    });
    expect(region.ok).toBe(true);
    if (!region.ok) return;
    const { positions, indices, uvs } = region.value;
    for (let t = 0; t < indices.length; t += 3) {
      const i0 = (indices[t] as number) * 3;
      const i1 = (indices[t + 1] as number) * 3;
      const i2 = (indices[t + 2] as number) * 3;
      const e = (a: number, b: number) =>
        Math.hypot(
          (positions[a] as number) - (positions[b] as number),
          (positions[a + 1] as number) - (positions[b + 1] as number),
        );
      expect(Math.max(e(i0, i1), e(i1, i2), e(i2, i0))).toBeLessThanOrEqual(1.0 + 1e-9);
    }
    let minU = Number.POSITIVE_INFINITY;
    let maxU = Number.NEGATIVE_INFINITY;
    let minV = Number.POSITIVE_INFINITY;
    let maxV = Number.NEGATIVE_INFINITY;
    for (let i = 0; i < uvs.length; i += 2) {
      minU = Math.min(minU, uvs[i] as number);
      maxU = Math.max(maxU, uvs[i] as number);
      minV = Math.min(minV, uvs[i + 1] as number);
      maxV = Math.max(maxV, uvs[i + 1] as number);
    }
    expect(minU).toBeCloseTo(0, 5);
    expect(maxU).toBeCloseTo(2, 5);
    expect(minV).toBeCloseTo(0, 5);
    expect(maxV).toBeCloseTo(3, 5);
  });

  it('samples revolution and sweep modulation callbacks into flat typed tables', () => {
    const rev = sampleRevolutionModulationTable(4, 12, 360, (theta, v) => ({
      radiusScale: 1 + 0.1 * Math.sin(theta * 3),
      heightOffset: 0.05 * v,
    }));
    expect(rev.ok).toBe(true);
    if (rev.ok) expect(rev.value.length).toBe(4 * 12 * 2);

    const badRev = sampleRevolutionModulationTable(4, 12, 360, () => ({
      radiusScale: -0.5,
      heightOffset: 0,
    }));
    expect(badRev.ok).toBe(false);

    const sw = sampleSweepModulationTable([0, 0.25, 0.5, 0.75, 1], 8, {
      radiusFn: (t) => 0.5 + t,
      radiusScaleFn: () => 2,
      crossSectionScale: (t) => [1 + 0.2 * t, 1 - 0.1 * t],
      radialModulation: (_t, theta) => 1 + 0.1 * Math.cos(theta * 2),
    });
    expect(sw.ok).toBe(true);
    if (sw.ok) {
      expect(sw.value.stationScale?.length).toBe(5);
      expect(sw.value.stationScale?.[0]).toBeCloseTo(1.0, 9);
      expect(sw.value.stationScale?.[4]).toBeCloseTo(3.0, 9);
      expect(sw.value.stationCrossScale?.length).toBe(10);
      expect(sw.value.radialModulation?.length).toBe(40);
    }
  });
});
