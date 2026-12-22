import { describe, expect, it } from 'vitest';
import { model } from '../model';
import { sel } from '../selectors';

function grid(n: number) {
  const m = model();
  m.plane({ width: n, height: n, widthSegments: n, heightSegments: n });
  return m;
}

describe('topology selectors', () => {
  it('loop runs straight through valence-4 vertices; ring crosses opposite edges', () => {
    const m = grid(4);
    const seeds = sel.near([0.5, 0.5, 0], 1).toEdges('touching').and(sel.edges.parallel('x'));
    expect(m.count(seeds)).toBe(2);
    const loop = seeds.loop();
    expect(m.count(loop)).toBe(8);
    expect(m.count(loop.and(sel.edges.parallel('x')))).toBe(8);
    const ring = seeds.ring();
    expect(m.count(ring)).toBe(5);
    expect(m.bounds(ring)).toEqual({ ok: true, value: { min: [0, -2, 0], max: [1, 2, 0] } });
  });

  it('shrink drops faces bordering unselected faces but not the mesh boundary', () => {
    const m = grid(5);
    const block = sel.inBox([-1.6, -1.6, -1], [1.6, 1.6, 1]);
    expect(m.count(block)).toBe(9);
    expect(m.count(block.shrink(1))).toBe(1);
    expect(m.count(sel.all().shrink(1))).toBe(25);
  });

  it('near, toVerts inclusion and perpendicular edges', () => {
    const m = grid(2);
    expect(m.count(sel.near([0.9, 0.9, 0], 2))).toBe(2);
    const corner = sel.near([0.5, 0.5, 0], 1);
    expect(m.count(corner.toVerts('touching'))).toBe(4);
    expect(m.count(corner.toVerts('contained'))).toBe(1);
    const box = model();
    box.box({ size: [1, 1, 1] });
    expect(box.count(sel.edges.perpendicular('y'))).toBe(8);
  });
});

describe('feature selectors', () => {
  it('concave finds the inner corners of a U prism', () => {
    const m = model();
    m.extrudePolygon({
      points: [
        [0, 0],
        [3, 0],
        [3, 2],
        [2, 2],
        [2, 1],
        [1, 1],
        [1, 2],
        [0, 2],
      ],
      depth: 1,
    });
    expect(m.count(sel.edges.concave())).toBe(2);
    expect(m.count(sel.edges.concave().and(sel.edges.parallel('z')))).toBe(2);
    const box = model();
    box.box({ size: [1, 1, 1] });
    expect(box.count(sel.edges.concave())).toBe(0);
  });

  it('thin finds faces whose opposite wall is closer than maxWidth', () => {
    const m = model();
    m.box({ size: [1, 1, 0.05], segments: [2, 2, 1] });
    expect(m.count(sel.thin(0.1))).toBe(8);
    expect(m.count(sel.thin(0.1).and(sel.facing('+z')))).toBe(4);
    expect(m.count(sel.thin(0.01))).toBe(0);
  });

  it('hidden finds faces buried inside or pressed against another part', () => {
    const lone = model();
    lone.box({ size: [1, 1, 1] });
    expect(lone.count(sel.hidden())).toBe(0);
    const nested = model();
    nested.box({ size: [4, 4, 4] });
    nested.box({ size: [1, 1, 1] });
    expect(nested.count(sel.hidden())).toBe(6);
    const pair = model();
    pair.box({ size: [1, 1, 1], center: [-0.5, 0, 0] });
    pair.box({ size: [1, 1, 1], center: [0.5, 0, 0] });
    expect(pair.count(sel.hidden())).toBe(2);
    expect(pair.count(sel.hidden().and(sel.facing('+x')))).toBe(1);
  });

  it('enclosed selects only faces wholly inside another closed part', () => {
    const lone = model();
    lone.box({ size: [1, 1, 1] });
    expect(lone.count(sel.enclosed())).toBe(0);
    const nested = model();
    nested.box({ size: [4, 4, 4] });
    nested.box({ size: [1, 1, 1] });
    expect(nested.count(sel.enclosed())).toBe(6);
    // A knob in front of a panel covers the panel's centre: `hidden()` may take the panel, `enclosed()` must not.
    const covered = model();
    covered.box({ size: [1, 1, 0.1] });
    covered.box({ size: [0.2, 0.2, 0.2], center: [0, 0, 0.1] });
    // Only the knob's back face lies inside the panel.
    expect(covered.count(sel.enclosed())).toBe(1);
    expect(covered.count(sel.enclosed().and(sel.facing('-z')))).toBe(1);
    // A face crossing the other part's surface is partly outside and stays.
    const crossing = model();
    crossing.box({ size: [1, 1, 1] });
    crossing.box({ size: [0.5, 0.5, 2] });
    expect(crossing.count(sel.enclosed())).toBe(0);
    // A part standing in the notch of a concave prism is outside it.
    const notch = model();
    notch.extrudePolygon({
      points: [
        [0, 0],
        [3, 0],
        [3, 1],
        [2, 1],
        [2, 0.2],
        [1, 0.2],
        [1, 1],
        [0, 1],
      ],
      depth: 1,
    });
    notch.box({ size: [0.5, 0.5, 0.5], center: [1.5, 0.6, 0.5] });
    expect(notch.count(sel.enclosed())).toBe(0);
    // Two parts meeting in a shared plane: a ray through that plane crosses both at the same distance.
    const stacked = model();
    stacked.box({ size: [2, 2, 2] });
    stacked.box({ size: [1, 1, 1], center: [0, 1.5, 0] });
    stacked.box({ size: [0.2, 0.2, 0.2], center: [-1.3, 0.2, -0.3] });
    // Only the upper box's underside is enclosed (it lies in the lower box's top); the box beside them is not.
    expect(stacked.count(sel.enclosed())).toBe(1);
    expect(stacked.count(sel.enclosed().and(sel.facing('-y')))).toBe(1);
    // An open part encloses nothing.
    const shell = model();
    shell.box({ size: [4, 4, 4] });
    shell.delete(sel.facing('+y'));
    shell.box({ size: [1, 1, 1] });
    expect(shell.count(sel.enclosed())).toBe(0);
    // A wide ledge whose centre and corners all stand under other parts while the floor between them is in view
    // (a plinth under a house and four piers): sampling points alone deleted its top.
    const ledge = model();
    ledge.box({ size: [4, 0.2, 4] });
    ledge.box({ size: [1, 1, 1], center: [0, 0.55, 0] });
    for (const x of [-1.8, 1.8])
      for (const z of [-1.8, 1.8]) ledge.box({ size: [0.6, 1, 0.6], center: [x, 0.55, z] });
    expect(ledge.count(sel.enclosed().and(sel.facing('+y')))).toBe(0);
    // A bar through three blocks (a pipe run through its clamps): its long sides show between the blocks.
    const run = model();
    run.box({ size: [6, 0.2, 0.2] });
    for (const x of [-2.95, 0, 2.95]) run.box({ size: [0.4, 0.6, 0.6], center: [x, 0, 0] });
    // Only the bar's two end caps are wholly inside a block.
    expect(run.count(sel.enclosed())).toBe(2);
    // Deleting the selection leaves the outer faces untouched.
    nested.delete(sel.enclosed());
    expect(nested.count(sel.all())).toBe(6);
  });
});

describe('session queries, cancellation and budget', () => {
  it('bounds reports touched vertices and refuses poisoned or empty queries', () => {
    const m = model();
    m.box({ size: [2, 2, 2], center: [1, 2, 3] });
    expect(m.bounds(sel.facing('+y'))).toEqual({
      ok: true,
      value: { min: [0, 3, 2], max: [2, 3, 4] },
    });
    const empty = m.bounds(sel.tag('missing'));
    expect(!empty.ok && empty.error.code).toBe('model-selection-empty');
    m.box({ size: [0, 1, 1] });
    const poisoned = m.bounds(sel.all());
    expect(!poisoned.ok && poisoned.error.code).toBe('model-invalid-argument');
    expect(m.count(sel.all())).toBe(0);
  });

  it('a cancelled signal fails the next operation and the build', () => {
    const signal = { aborted: false };
    const m = model({ signal });
    expect(m.box({ size: [1, 1, 1] }).status).toBe('ok');
    signal.aborted = true;
    expect(m.extrude(sel.facing('+y'), { distance: 1, region: 'merged' }).error?.code).toBe(
      'model-cancelled',
    );
    const out = m.finish({ key: 'cancelled' });
    expect(!out.ok && out.error.code).toBe('model-cancelled');
  });

  it('a face budget fails the operation that exceeds it', () => {
    const m = model({ budget: { faces: 10 } });
    expect(m.box({ size: [1, 1, 1] }).status).toBe('ok');
    const op = m.sphere({ radius: 1, widthSegments: 8, heightSegments: 4 });
    expect(op.error?.code).toBe('model-work-budget');
    expect(op.error?.detail?.faces).toBe(38);
  });

  it('selector parameters are validated, also through composition', () => {
    const m = grid(3);
    const invalid = [
      sel.near([0, 0, 0], -1),
      sel.near([0, 0, 0], 1.5),
      sel.near([Number.NaN, 0, 0], 1),
      sel.thin(-1),
      sel.thin(Number.NaN),
      sel.all().shrink(-1),
      sel.all().grow(0.5),
      sel.all().and(sel.near([0, 0, 0], 0)),
      sel.near([0, 0, 0], -1).toEdges('touching').loop(),
    ];
    for (const selector of invalid) {
      const out = m.bounds(selector);
      expect([selector.description, !out.ok && out.error.code]).toEqual([
        selector.description,
        'model-invalid-argument',
      ]);
      expect(m.count(selector)).toBe(0);
    }
    const op = m.attributes(sel.near([0, 0, 0], 0), { tag: 'x' });
    expect(op.error?.code).toBe('model-invalid-argument');
    expect(op.error?.detail?.count).toBe(0);
  });

  it('smallGroupBorder finds sharp edges around small smooth groups', () => {
    const m = grid(4);
    const block = sel.inBox([-1.01, -1.01, -1], [1.01, 1.01, 1]);
    expect(m.count(block)).toBe(4);
    m.attributes(block.toEdges('touching').minus(block.toEdges('contained')), { sharp: true });
    const ring = sel.edges.sharp();
    const fence = m.count(ring);
    expect(fence).toBe(8);
    expect(m.count(sel.edges.smallGroupBorder(3))).toBe(0);
    expect(m.count(sel.edges.smallGroupBorder(4))).toBe(fence);
    expect(m.count(sel.edges.smallGroupBorder(4).minus(ring))).toBe(0);
  });
});
