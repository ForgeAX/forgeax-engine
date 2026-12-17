import { describe, expect, it } from 'vitest';
import { path } from '../curve';
import type { Tuple3 } from '../geom';
import { model } from '../model';
import type { Point2 } from '../primitives';
import { expectContract } from './contract';

/** A flat band section: 0.4 wide along the frame's x axis, 0.04 thick. */
const BAND: Point2[] = [
  [-0.2, -0.02],
  [0.2, -0.02],
  [0.2, 0.02],
  [-0.2, 0.02],
];

function extents(points: readonly Tuple3[], near: (p: Tuple3) => boolean): Tuple3 {
  const hit = points.filter(near);
  const span = (k: number) =>
    Math.max(...hit.map((p) => p[k] as number)) - Math.min(...hit.map((p) => p[k] as number));
  return [span(0), span(1), span(2)];
}

function vertices(m: ReturnType<typeof model>): Tuple3[] {
  const mesh = m.editMesh;
  const ids = new Set<number>();
  for (const f of mesh.faces()) for (const v of mesh.faceVertices(f)) ids.add(v);
  return [...ids].map((v) => mesh.position(v));
}

describe('sweep along a guide rail', () => {
  it('rolls the section from one rail side to another along a straight path', () => {
    const m = model();
    const report = m.sweep({
      profile: BAND,
      path: path.polyline([
        [0, 0, 0],
        [0, 0, 2],
      ]),
      rail: path.polyline([
        [1, 0, 0],
        [0, 1, 2],
      ]),
      segments: 8,
    });
    expect(report.error).toBeUndefined();
    expectContract(m);
    const points = vertices(m);
    const start = extents(points, (p) => Math.abs(p[2]) < 1e-9);
    const end = extents(points, (p) => Math.abs(p[2] - 2) < 1e-9);
    expect(start[0]).toBeCloseTo(0.4, 9);
    expect(start[1]).toBeCloseTo(0.04, 9);
    expect(end[0]).toBeCloseTo(0.04, 9);
    expect(end[1]).toBeCloseTo(0.4, 9);
    m.dispose();
  });

  it('keeps a closed band flat when the rail is the same ring further out', () => {
    const ring = (radius: number, y: number): Tuple3[] =>
      Array.from({ length: 24 }, (_, k) => {
        const a = (2 * Math.PI * k) / 24;
        return [radius * Math.cos(a), y, radius * Math.sin(a)] as Tuple3;
      });
    const flat = model();
    const report = flat.sweep({
      profile: BAND,
      path: path.polyline(ring(1, 0)),
      rail: path.polyline(ring(1.5, 0)),
      closed: true,
    });
    expect(report.error).toBeUndefined();
    expectContract(flat);
    const all = extents(vertices(flat), () => true);
    expect(all[1]).toBeCloseTo(0.04, 9);
    flat.dispose();

    const upright = model();
    upright.sweep({
      profile: BAND,
      path: path.polyline(ring(1, 0)),
      rail: path.polyline(ring(1, 1)),
      closed: true,
    });
    expect(extents(vertices(upright), () => true)[1]).toBeCloseTo(0.4, 9);
    upright.dispose();
  });

  it('reports every folding span when a broad band turns about a ring smaller than its half width', () => {
    // Modeling-rounds case 16 (Porcelain Loop): the band lies flat in the ring's plane, so its
    // inner edge would sit at radius 0.15 - 0.2 < 0 and every span folds, not only the first.
    const ring = (radius: number): Tuple3[] =>
      Array.from({ length: 24 }, (_, k) => {
        const a = (2 * Math.PI * k) / 24;
        return [radius * Math.cos(a), 0, radius * Math.sin(a)] as Tuple3;
      });
    const m = model();
    const report = m.sweep({
      profile: BAND,
      path: path.polyline(ring(0.15)),
      rail: path.polyline(ring(0.6)),
      closed: true,
    });
    expect(report.error?.code).toBe('model-precondition');
    const detail = report.error?.detail as {
      span: number;
      spans: number;
      foldedSpans: number;
      folds: { span: number; profileVertex: number; advance: number }[];
    };
    expect(detail.spans).toBe(24);
    expect(detail.foldedSpans).toBe(24);
    expect(detail.folds).toHaveLength(16);
    expect(detail.folds[0]?.span).toBe(detail.span);
    expect(detail.folds.map((fold) => fold.span)).toEqual(Array.from({ length: 16 }, (_, k) => k));
    for (const fold of detail.folds) expect(fold.advance).toBeLessThanOrEqual(0);
    m.dispose();
  });

  it('rejects a rail that lies on the path', () => {
    const m = model();
    const line = path.polyline([
      [0, 0, 0],
      [0, 0, 2],
    ]);
    const report = m.sweep({ profile: BAND, path: line, rail: line });
    expect(report.error?.code).toBe('model-invalid-argument');
    m.dispose();
  });
});
