import { describe, expect, it } from 'vitest';
import { type Model, model, type OpReport } from '../model';
import { sel } from '../selectors';
import type { TrimRegion } from '../uv';
import { bolt } from './fixtures/trim-regions';

function info(report: OpReport): {
  metrics: Record<string, number>;
  instances: { region: string; deviation: number; mirrored: boolean; turn: number }[];
} {
  const d = report.diagnostics?.find((x) => x.severity === 'info');
  if (d === undefined) throw new Error(`${report.op}: ${report.error?.message}`);
  return d.detail as never;
}

const warnings = (report: OpReport) =>
  (report.diagnostics ?? []).filter((d) => d.severity === 'warn').map((d) => d.message);

/** A w x h quad in the plane z = 0 with its lower-left corner at (x, y), facing +z. */
function quad(m: Model, x: number, y: number, w: number, h: number, tag: string): void {
  m.polygon({
    points: [
      [x, y, 0],
      [x + w, y, 0],
      [x + w, y + h, 0],
      [x, y + h, 0],
    ],
    tag,
  });
}

describe('uv.trim with multiple scales and variants', () => {
  const members = [Math.SQRT1_2, 1, Math.SQRT2].flatMap((scale, i) =>
    [0, 1].map((variant): TrimRegion => {
      const side = Math.round(32 * scale) + 1;
      const x = 64 * variant;
      const y = i * 64;
      const size = 0.125 * scale;
      const density = (side - 1) / size;
      return {
        ...bolt,
        id: `bolt.s${i}v${variant}`,
        scale,
        variant,
        size: [size, size],
        rect: [x, y, side, side],
        uv: [x / 512, y / 512, (x + side) / 512, (y + side) / 512],
        density: [density, density],
      };
    }),
  );

  it('maps every instance to its nearest bucket: density stays within 19 % from 0.6x to 1.7x (falsifier: one bucket)', () => {
    const m = model();
    const sizes = [0.6, 0.7, 0.85, 1, 1.2, 1.41, 1.7];
    for (const [i, k] of sizes.entries()) quad(m, i * 0.5, 0, 0.125 * k, 0.125 * k, `q${i}`);
    const r = m.uv.trim({ faces: sel.all(), region: members });
    expect(r.status).toBe('ok');
    const { metrics, instances } = info(r);
    expect(metrics.instances).toBe(7);
    expect(metrics.densityDeviation).toBeLessThanOrEqual(2 ** 0.25 - 1 + 0.03);
    expect(new Set(instances.map((x) => x.region.split('.')[0]))).toEqual(new Set(['bolt']));
    const single = model();
    for (const [i, k] of sizes.entries()) quad(single, i * 0.5, 0, 0.125 * k, 0.125 * k, `q${i}`);
    const one = single.uv.trim({
      faces: sel.all(),
      region: members.filter((x) => x.scale === 1),
      fit: { u: 'fit', v: 'fit' },
    });
    expect(info(one).metrics.densityDeviation).toBeGreaterThan(0.6);
    expect(warnings(one)).toEqual([]);
  });

  it('picks variants, turns, mirrors and hash colors per instance deterministically', () => {
    const build = (seed: number) => {
      const m = model();
      for (let i = 0; i < 24; i++)
        quad(m, (i % 6) * 0.3, Math.floor(i / 6) * 0.3, 0.125, 0.125, `q${i}`);
      const r = m.uv.trim({
        faces: sel.all(),
        region: members.filter((x) => x.scale === 1),
        variation: {
          rotate: 'hash',
          mirror: 'hash',
          seed,
          hashTo: true,
        },
      });
      return { m, r };
    };
    const { m, r } = build(0);
    expect(r.status).toBe('ok');
    expect(warnings(r)).toEqual([]);
    const { metrics, instances } = info(r);
    expect(metrics.regionsUsed).toBe(2);
    expect(metrics.mirrored).toBeGreaterThan(3);
    expect(metrics.mirrored).toBeLessThan(21);
    expect(metrics.turned).toBeGreaterThan(3);
    expect(metrics.densityDeviation).toBeLessThan(1e-9);
    const again = build(0);
    expect(info(again.r).instances).toEqual(instances);
    expect(info(build(7).r).instances).not.toEqual(instances);
    const alphas = new Set<number>();
    const mesh = m.editMesh;
    for (const f of sel.tag('q3').evaluate(mesh)) {
      for (const h of mesh.faceHalves(f)) alphas.add(mesh.corner('color', h)?.[3] as number);
    }
    expect(alphas.size).toBe(1);
    const all = new Set(
      sel
        .all()
        .evaluate(mesh)
        .map((f) => mesh.corner('color', mesh.faceHalves(f)[0] as number)?.[3]),
    );
    expect(all.size).toBeGreaterThan(20);
    const bad = model();
    quad(bad, 0, 0, 0.125, 0.125, 'a');
    bad.uv.trim({ faces: sel.all(), region: members, variation: { variant: 5 } });
    expect(bad.poisoned?.code).toBe('model-invalid-argument');
    const mixed = model();
    quad(mixed, 0, 0, 0.125, 0.125, 'a');
    mixed.uv.trim({
      faces: sel.all(),
      region: [members[0] as TrimRegion, { ...bolt, family: 'other', id: 'other' }],
    });
    expect(mixed.poisoned?.code).toBe('model-invalid-argument');
  });
});
