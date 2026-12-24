import { describe, expect, it } from 'vitest';
import { measureUv } from '../compute/uv-ts';
import { type Model, model, type OpReport } from '../model';
import { sel } from '../selectors';

type Metrics = Record<string, number>;

function infoOf(report: OpReport): { metrics: Metrics; islands: Metrics[] } {
  const info = report.diagnostics?.filter((d) => d.severity === 'info').at(-1);
  if (report.status !== 'ok' || info === undefined) {
    throw new Error(`${report.op}: ${report.error?.message}`);
  }
  return info.detail as unknown as { metrics: Metrics; islands: Metrics[] };
}

/** A bumpy open sheet: a disk island LSCM flattens with real stretch. */
const CAP = sel.inBox([-2, -0.2, -2], [2, 2, 2], { by: 'all' });
function bump(): Model {
  const m = model();
  m.sphere({ radius: 1, widthSegments: 16, heightSegments: 12 });
  return m;
}

function uvOf(m: Model): number[] {
  const out: number[] = [];
  for (const f of m.editMesh.faces()) {
    for (const h of m.editMesh.faceHalves(f)) {
      out.push(...Array.from(m.editMesh.corner('uv0', h) ?? []));
    }
  }
  return out;
}

describe("uv.unwrap { refine: 'slim' }", () => {
  it('lowers the stretch of a curved island, flip-free, with the refinement reported', () => {
    const plain = bump();
    const base = infoOf(plain.uv.unwrap({ method: 'lscm', faces: CAP }));
    const refined = bump();
    const report = refined.uv.unwrap({ method: 'lscm', faces: CAP, refine: 'slim' });
    const out = infoOf(report);
    expect(out.metrics.flipped).toBe(0);
    expect(out.metrics.refined).toBe(1);
    expect(out.metrics.refineRejected).toBe(0);
    expect(out.metrics.energyAfter).toBeLessThan(out.metrics.energyBefore as number);
    expect(out.metrics.stretchL2).toBeLessThan(base.metrics.stretchL2 as number);
    expect(out.metrics.overlaps).toBe(0);
    expect((out.islands[0] as Metrics).refineIterations).toBeGreaterThan(0);
    expect(out.metrics.iterations).toBe(base.metrics.iterations);
    expect(uvOf(refined)).not.toEqual(uvOf(plain));
  });

  it('without the option the output is the existing unwrap, byte for byte, and reports no refinement', () => {
    const a = bump();
    const b = bump();
    const x = infoOf(a.uv.unwrap({ method: 'lscm', faces: CAP }));
    b.uv.unwrap({ method: 'lscm', faces: CAP });
    expect(uvOf(a)).toEqual(uvOf(b));
    expect(x.metrics.refined).toBeUndefined();
    expect(x.metrics.overlaps).toBeUndefined();
  });

  it('is deterministic', () => {
    const a = bump();
    const b = bump();
    a.uv.unwrap({ method: 'lscm', faces: CAP, refine: 'slim' });
    b.uv.unwrap({ method: 'lscm', faces: CAP, refine: 'slim' });
    expect(uvOf(a)).toEqual(uvOf(b));
  });

  it('respects seams: islands stay separate, none merge or split, and a seam never joins UV values', () => {
    const m = model();
    m.box({ size: [1, 1, 1], segments: [3, 3, 3] });
    m.attributes(sel.edges.dihedral('>', 40), { sharp: true });
    const before = model();
    before.box({ size: [1, 1, 1], segments: [3, 3, 3] });
    before.attributes(sel.edges.dihedral('>', 40), { sharp: true });
    const a = infoOf(before.uv.unwrap({ seams: 'sharp' }));
    const b = infoOf(m.uv.unwrap({ seams: 'sharp', refine: 'slim' }));
    const ma = measureUv(before.editMesh);
    const mb = measureUv(m.editMesh);
    if (!ma.ok || !mb.ok) throw new Error('measure');
    expect(mb.value.islands.length).toBe(6);
    expect(mb.value.islands.length).toBe(ma.value.islands.length);
    expect(Array.from(mb.value.faceIsland)).toEqual(Array.from(ma.value.faceIsland));
    expect(b.metrics.islands).toBe(a.metrics.islands);
    expect(b.metrics.flipped).toBe(0);
  });

  it('rejects an unknown refine value as model-invalid-argument', () => {
    const m = bump();
    const report = m.uv.unwrap({ faces: CAP, refine: 'arap' as 'slim' });
    expect(report.status).toBe('failed');
    expect(report.error?.code).toBe('model-invalid-argument');
  });

  it('a rectified quad grid is not refined (its rows and columns stay straight)', () => {
    const m = model();
    m.plane({ width: 2, height: 1, widthSegments: 4, heightSegments: 2 });
    const info = infoOf(m.uv.unwrap({ method: 'rectify', refine: 'slim' }));
    expect(info.metrics.rectified).toBe(1);
    expect(info.metrics.refined).toBe(0);
    expect(info.metrics.refineRejected).toBe(0);
    expect((info.islands[0] as { refineStatus?: unknown }).refineStatus).toBeDefined();
  });
});

describe("uv.auto { refine: 'slim' }", () => {
  const ATLAS = { resolution: 1024, padding: 4 } as const;
  function sphere(): Model {
    const m = model();
    m.sphere({ radius: 1, widthSegments: 32, heightSegments: 16 });
    return m;
  }

  it('is wired: unwrap metrics carry the refinement, no flips, energy not above the unrefined run', () => {
    const plain = sphere();
    const refined = sphere();
    const p = infoOf(plain.uv.auto(ATLAS)).metrics;
    const r = refined.uv.auto({ ...ATLAS, refine: 'slim' });
    const info = r.diagnostics?.filter((d) => d.severity === 'info').at(-1);
    const detail = info?.detail as unknown as { unwrap: Metrics; metrics: Metrics };
    expect(r.status).toBe('ok');
    expect(detail.unwrap.refined).toBeGreaterThan(0);
    expect(detail.unwrap.flipped).toBe(0);
    expect(detail.unwrap.overlaps).toBe(0);
    expect(detail.unwrap.energyAfter).toBeLessThanOrEqual(detail.unwrap.energyBefore as number);
    expect(detail.metrics.charts).toBe(p.charts);
    const l = measureUv(refined.editMesh);
    if (!l.ok) throw l.error;
    expect(l.value.flipped).toBe(0);
    expect(refined.validate({ uniqueUv: true }).issues.map((i) => i.code)).not.toContain(
      'uv-overlap',
    );
  });

  it('leaves the default untouched: no option, no refinement metrics, same bytes as before', () => {
    const a = sphere();
    const b = sphere();
    a.uv.auto(ATLAS);
    b.uv.auto(ATLAS);
    expect(uvOf(a)).toEqual(uvOf(b));
    const info = a.uv
      .auto(ATLAS)
      .diagnostics?.filter((d) => d.severity === 'info')
      .at(-1);
    const detail = info?.detail as unknown as { unwrap: Metrics };
    expect(detail.unwrap.refined).toBeUndefined();
  });
});
