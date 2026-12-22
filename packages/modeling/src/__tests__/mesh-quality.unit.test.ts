import { describe, expect, it } from 'vitest';
import type { Tuple3 } from '../geom';
import { type Model, model } from '../model';
import { sel } from '../selectors';

function report(
  m: Model,
  faces?: Parameters<Model['meshQuality']>[0],
  limits?: Parameters<Model['meshQuality']>[1],
) {
  const r = m.meshQuality(faces, limits);
  if (!r.ok) throw new Error(r.error.expected);
  return r.value;
}

/** A triangulated grid: right isosceles triangles (aspect 2, angles 45 and 90), valence 6. */
function grid(width: number, height: number, segments: [number, number], label = 'grid'): Model {
  const m = model();
  m.plane({ width, height, widthSegments: segments[0], heightSegments: segments[1], label });
  m.triangulate(sel.all());
  return m;
}

describe('meshQuality: objective triangle tiling metrics and explicit caller limits', () => {
  it('measures an even triangulated grid exactly with zero default failures', () => {
    const q = report(grid(1, 1, [10, 10]));
    expect(q.limits).toEqual({});
    expect(q.failed).toEqual([]);
    expect(q.triangles).toBe(200);
    expect(q.ngons).toBe(0);
    expect(q.area).toBeCloseTo(1, 9);
    expect(q.density).toBeCloseTo(200, 6);
    expect(q.aspect.p50).toBeCloseTo(2, 9);
    expect(q.minAngle.p10).toBeCloseTo(45, 6);
    expect(q.sizeRatio.max).toBeCloseTo(1, 9);
    // Every interior vertex of a consistently split grid has six neighbours.
    expect(q.valence.byValence).toEqual({ 6: q.valence.interior });
  });

  it('reports objective metrics on a 10x1 static flat strip without default failures, and checks explicit limits', () => {
    const strip = grid(10, 1, [1, 1], 'strip');
    const unjudged = report(strip);
    expect(unjudged.triangles).toBe(2);
    expect(unjudged.area).toBeCloseTo(10, 9);
    expect(unjudged.aspect.p90).toBeGreaterThan(6);
    expect(unjudged.limits).toEqual({});
    expect(unjudged.failed).toEqual([]);

    const stretched = grid(10, 1, [10, 10]);
    expect(report(stretched).failed).toEqual([]);
    const explicit = report(stretched, undefined, {
      aspectP50: 2,
      aspectP90: 4,
      over6: 0.02,
      minAngleP10: 20,
    });
    expect(explicit.failed).toEqual(
      expect.arrayContaining(['aspectP50', 'aspectP90', 'over6', 'minAngleP10']),
    );
  });

  it('reports UV sphere pole valence without default failures, and checks explicit badValence', () => {
    const m = model();
    m.sphere({ radius: 1, widthSegments: 16, heightSegments: 8 });
    m.triangulate(sel.all());
    const q = report(m);
    expect(q.valence.byValence[16]).toBe(2);
    expect(q.valence.bad).toBeGreaterThan(0.01);
    expect(q.failed).toEqual([]);
    expect(report(m, undefined, { badValence: 0.01 }).failed).toContain('badValence');
  });

  it('measures abrupt size jumps between neighbours', () => {
    const m = grid(1, 1, [2, 2], 'coarse');
    m.subdivide(sel.all().and(sel.inBox([-0.5, -0.5, -1], [0, 0, 1], { by: 'centroid' })), {
      levels: 2,
      scheme: 'simple',
    });
    m.triangulate(sel.all());
    const q = report(m);
    expect(q.sizeRatio.max).toBeGreaterThan(2);
    expect(q.failed).toEqual([]);
  });

  it('counts n-gons and measures only triangles; rejects bad limits', () => {
    const m = model();
    m.plane({ width: 1, height: 1, widthSegments: 2, heightSegments: 2 });
    const q = report(m);
    expect(q.ngons).toBe(4);
    expect(q.triangles).toBe(0);
    expect(q.failed).toEqual([]);
    const bad = m.meshQuality(undefined, { aspectP90: -1 });
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.error.code).toBe('model-invalid-argument');
  });

  it('evaluates explicit per-part quality limits in validate without firing default limits', () => {
    const m = grid(1, 1, [10, 10], 'even');
    const stretched = grid(10, 1, [10, 10], 'stretched');
    m.append(stretched, { label: 'stretched', translate: [0, 0, 1] });
    // Without explicit limits, only missing part reports unknown-part.
    const unjudged = m
      .validate({ quality: [{ part: 'even' }, { part: 'stretched' }, { part: 'missing' }] })
      .issues.filter((i) => i.code === 'mesh-quality');
    expect(unjudged.map((i) => i.detail.part)).toEqual(['missing']);
    expect(unjudged[0]?.detail.reason).toBe('unknown-part');

    // Explicit caller limits report only parts exceeding those limits.
    const issues = m
      .validate({
        quality: [
          { part: 'even', limits: { aspectP90: 4 } },
          { part: 'stretched', limits: { aspectP90: 4 } },
          { part: 'missing' },
        ],
      })
      .issues.filter((i) => i.code === 'mesh-quality');
    expect(issues.map((i) => i.detail.part)).toEqual(['stretched', 'missing']);
    expect(issues[0]?.detail.failed).toEqual(['aspectP90']);
    expect(issues[1]?.detail.reason).toBe('unknown-part');

    const relaxed = m.validate({
      quality: [
        { part: 'stretched', limits: { aspectP50: 50, aspectP90: 50, over6: 1, minAngleP10: 0 } },
      ],
    });
    expect(relaxed.issues.filter((i) => i.code === 'mesh-quality')).toEqual([]);
  });
});

describe('meshQuality flow', () => {
  /** A 2 x 1 m plane in XY of 0.5 x 0.125 m cells, triangulated: long edges 14 degrees off X. */
  function strip(label: string, center: [number, number, number] = [0, 0, 0]) {
    const m = model();
    m.plane({ width: 2, height: 1, widthSegments: 4, heightSegments: 8, center, label });
    m.triangulate(sel.all());
    return m;
  }

  it('measures long edges against flow and checks explicit flowP75 limits', () => {
    const m = strip('s');
    const along = m.meshQuality(
      undefined,
      { flowP75: 20 },
      { flow: [{ flow: { along: [1, 0, 0] } }] },
    );
    if (!along.ok) throw along.error;
    expect(along.value.flow?.measured).toBe(64);
    expect(along.value.flow?.skipped).toBe(0);
    expect(along.value.flow?.p75).toBeCloseTo((Math.atan2(0.125, 0.5) * 180) / Math.PI, 6);
    expect(along.value.failed).toEqual([]);
    // Without explicit limits, across still measures >70 deg with zero default failures.
    const acrossUnjudged = m.meshQuality(undefined, {}, { flow: [{ flow: { along: [0, 1, 0] } }] });
    expect(acrossUnjudged.ok && acrossUnjudged.value.flow?.p75).toBeGreaterThan(70);
    expect(acrossUnjudged.ok && acrossUnjudged.value.failed).toEqual([]);
    // With explicit flowP75 limit, across fails flowP75.
    const across = m.meshQuality(
      undefined,
      { flowP75: 20 },
      { flow: [{ flow: { along: [0, 1, 0] } }] },
    );
    expect(across.ok && across.value.failed).toEqual(['flowP75']);
    // Without flow there is no flow report and no flow limit failure.
    const plain = m.meshQuality();
    expect(plain.ok && plain.value.flow).toBeUndefined();
    expect(plain.ok && plain.value.failed).toEqual([]);
  });

  it('scopes guides by faces, first match wins', () => {
    const m = strip('a');
    m.append(strip('b', [0, 3, 0]).snapshot());
    const r = m.meshQuality(
      undefined,
      {},
      {
        flow: [
          { faces: sel.createdBy('b'), flow: { along: [0, 1, 0] } },
          { flow: { along: [1, 0, 0] } },
        ],
      },
    );
    if (!r.ok) throw r.error;
    expect(r.value.flow?.measured).toBe(128);
    expect(r.value.flow?.p50).toBeLessThan(20);
    expect(r.value.flow?.p75).toBeGreaterThan(70);
  });

  it('reports border rows apart and checks explicit flowBorderShare limits', () => {
    const pair = () => {
      const m = strip('left');
      m.append(strip('right', [2, 0, 0]).snapshot());
      m.weld({ distance: 1e-6 });
      return m;
    };
    const m = pair();
    const crossing = (along: Tuple3, limits = {}) => {
      const r = m.meshQuality(sel.all(), limits, {
        flow: [{ flow: { along }, border: { crossing: 45 } }],
      });
      if (!r.ok) throw r.error;
      return r.value;
    };
    const plain = m.meshQuality(sel.all(), {}, { flow: [{ flow: { along: [1, 0, 0] } }] });
    if (!plain.ok) throw plain.error;
    const across = crossing([1, 0, 0], { flowBorderShare: 0.25 });
    expect(across.flow?.p75).toBe(plain.value.flow?.p75);
    expect(across.flow?.measured).toBe(plain.value.flow?.measured);
    const border = across.flow?.border;
    const interior = across.flow?.interior;
    expect(border?.n).toBeGreaterThan(0);
    expect((border?.n ?? 0) + (interior?.n ?? 0)).toBe(across.flow?.measured);
    expect(border?.share).toBeCloseTo((border?.n ?? 0) / (across.flow?.measured ?? 1), 12);
    expect(border?.n).toBe(32);
    expect(border?.share).toBe(0.25);
    expect(across.failed).not.toContain('flowBorderShare');
    expect(crossing([1, 0, 0], { flowBorderShare: 0.2 }).failed).toContain('flowBorderShare');
    const along = crossing([0, 1, 0]);
    const xBorder = along.flow?.border?.n ?? 0;
    expect(xBorder).toBeLessThan(border?.n ?? 0);
    expect(plain.value.flow?.border).toBeUndefined();
    expect(plain.value.flow?.interior).toBeUndefined();
  });

  it('checks interior p75 when border rows are split off and explicit flowP75 is given', () => {
    const m = strip('s');
    const left = sel.inBox([-2, -1, -1], [0, 1, 1], { by: 'centroid' }).toEdges('touching');
    const right = sel.inBox([0, -1, -1], [2, 1, 1], { by: 'centroid' }).toEdges('touching');
    m.attributes(left.and(right).and(sel.edges.parallel('y')), { sharp: true });
    const r = m.meshQuality(
      sel.all(),
      { flowP75: 20, flowBorderShare: 1 },
      {
        flow: [{ flow: { along: [1, 0, 0] }, border: { crossing: 45 } }],
      },
    );
    if (!r.ok) throw r.error;
    expect(r.value.flow?.border?.n).toBeGreaterThan(0);
    expect(r.value.failed).toEqual([]);
    const bad = m.meshQuality(
      sel.all(),
      {},
      {
        flow: [{ flow: { along: [1, 0, 0] }, border: { crossing: 0 } }],
      },
    );
    expect(bad.ok ? undefined : bad.error.code).toBe('model-invalid-argument');
  });

  it('skips triangles too round to have a long edge and checks explicit flowSkipped / flowP75', () => {
    const m = model();
    m.polygon({
      points: [
        [0, 0, 0],
        [1, 0, 0],
        [0.5, Math.sqrt(3) / 2, 0],
      ],
      label: 'equilateral',
    });
    const unjudged = m.meshQuality(undefined, {}, { flow: [{ flow: { along: [1, 0, 0] } }] });
    if (!unjudged.ok) throw unjudged.error;
    expect(unjudged.value.flow).toMatchObject({ measured: 0, skipped: 1 });
    expect(unjudged.value.failed).toEqual([]);

    const gated = m.meshQuality(
      undefined,
      { flowP75: 20, flowSkipped: 0.4 },
      { flow: [{ flow: { along: [1, 0, 0] } }] },
    );
    if (!gated.ok) throw gated.error;
    expect(gated.value.failed).toEqual(expect.arrayContaining(['flowP75', 'flowSkipped']));
  });
});
