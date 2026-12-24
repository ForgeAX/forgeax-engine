import { describe, expect, it } from 'vitest';
import { type Model, model, type OpReport } from '../model';
import { sel } from '../selectors';
import type { TrimRegion } from '../uv';
import { bolt } from './fixtures/trim-regions';

type V3 = [number, number, number];

function info(report: OpReport): {
  metrics: Record<string, number>;
  instances: Record<string, number>[];
} {
  const d = report.diagnostics?.find((x) => x.severity === 'info');
  if (d === undefined) throw new Error(`${report.op}: ${report.error?.message}`);
  return d.detail as { metrics: Record<string, number>; instances: Record<string, number>[] };
}

const warnings = (report: OpReport) =>
  (report.diagnostics ?? []).filter((d) => d.severity === 'warn').map((d) => d.message);

function uvs(m: Model, faces = sel.all()): [number, number][] {
  const mesh = m.editMesh;
  return faces
    .evaluate(mesh)
    .flatMap((f) =>
      mesh.faceHalves(f).map((h) => Array.from(mesh.corner('uv0', h) ?? []) as [number, number]),
    );
}

/** A module-size quad in the plane through `origin` spanned by unit s and t (normal s x t). */
function quad(m: Model, origin: V3, s: V3, t: V3, size: [number, number], tag: string): void {
  const at = (a: number, b: number): V3 => [
    origin[0] + s[0] * a + t[0] * b,
    origin[1] + s[1] * a + t[1] * b,
    origin[2] + s[2] * a + t[2] * b,
  ];
  m.polygon({ points: [at(0, 0), at(size[0], 0), at(size[0], size[1]), at(0, size[1])], tag });
}

describe('uv.trim', () => {
  const louvre: TrimRegion = {
    ...bolt,
    id: 'louvre',
    family: 'louvre',
    tiling: 'u',
    period: 0.25,
    rect: [0, 0, 512, 65],
    uv: [0, 0, 1, 65 / 512],
    size: [1, 0.25],
    density: [512, 256],
  };
  const panel: TrimRegion = {
    ...bolt,
    id: 'panel',
    family: 'panel',
    rect: [64, 96, 129, 65],
    uv: [64 / 512, 96 / 512, 193 / 512, 161 / 512],
    size: [0.5, 0.25],
  };

  it('maps module-size quads exactly onto the region, whatever their placement (stacked instances)', () => {
    const m = model();
    const placements: [V3, V3, V3][] = [
      [
        [0, 0, 0],
        [1, 0, 0],
        [0, 1, 0],
      ],
      [
        [3, 1, 2],
        [0, 0, -1],
        [0, 1, 0],
      ],
      [
        [-2, 4, 1],
        [0.6, 0.8, 0],
        [0, 0, 1],
      ],
      [
        [5, -1, 0],
        [-1, 0, 0],
        [0, -1, 0],
      ],
    ];
    for (const [i, [o, s, t]] of placements.entries()) quad(m, o, s, t, [0.125, 0.125], `bolt${i}`);
    const r = m.uv.trim({ faces: sel.all(), region: bolt });
    expect(r.status).toBe('ok');
    expect(r.roles).toEqual({ trimmed: 4 });
    expect(warnings(r)).toEqual([]);
    const { metrics } = info(r);
    expect(metrics.instances).toBe(4);
    expect(metrics.densityDeviation).toBeLessThan(1e-9);
    expect(metrics.projectionError).toBeLessThan(1e-6);
    const [x, y, w, h] = bolt.rect;
    const [u0, v0, u1, v1] = [
      (x + 0.5) / 512,
      (y + 0.5) / 512,
      (x + w - 0.5) / 512,
      (y + h - 0.5) / 512,
    ];
    for (const [u, v] of uvs(m)) {
      // Region mapping exactness: every corner on a corner of the region inside its inset.
      expect(Math.min(Math.abs(u - u0), Math.abs(u - u1))).toBeLessThan(1e-6);
      expect(Math.min(Math.abs(v - v0), Math.abs(v - v1))).toBeLessThan(1e-6);
    }
  });

  it('tiles along a strip in meters and keeps v in the strip band; world anchoring continues across instances', () => {
    const m = model();
    quad(m, [0, 0, 0], [0, 1, 0], [1, 0, 0], [3.5, 0.25], 'a');
    const r = m.uv.trim({
      faces: sel.tag('a'),
      region: louvre,
      axis: [0, 1, 0],
    });
    expect(r.status).toBe('ok');
    const us = uvs(m).map((p) => p[0]);
    const vs = uvs(m).map((p) => p[1]);
    expect(Math.min(...us)).toBeCloseTo(0, 9);
    expect(Math.max(...us)).toBeCloseTo(3.5, 6);
    for (const v of vs) expect(v).toBeGreaterThanOrEqual(louvre.uv[1] - 1e-9);
    for (const v of vs) expect(v).toBeLessThanOrEqual(louvre.uv[3] + 1e-9);
    const { instances, metrics } = info(r);
    expect(instances[0]).toMatchObject({
      densityU: 512,
      densityV: 256,
      targetDensityU: 512,
      targetDensityV: 256,
    });
    expect(metrics.densityDeviation).toBeLessThan(1e-9);
    expect(warnings(r)).toEqual([]);
    // Swapping the targets keeps their mean identical but doubles the U density.
    const swapped = m.uv.trim({
      faces: sel.tag('a'),
      region: { ...louvre, density: [256, 512] },
      axis: [0, 1, 0],
    });
    expect(info(swapped).metrics.densityDeviation).toBeCloseTo(1, 9);
    const w = model();
    quad(w, [0, 0, 0], [1, 0, 0], [0, 1, 0], [1.3, 0.25], 'a');
    quad(w, [1.3, 0, 0], [1, 0, 0], [0, 1, 0], [0.7, 0.25], 'b');
    w.uv.trim({ faces: sel.all(), region: louvre, axis: [1, 0, 0], anchor: 'world' });
    const second = uvs(w, sel.tag('b')).map((p) => p[0]);
    expect(Math.min(...second)).toBeCloseTo(1.3, 6);
  });

  it('measures fit stretch, warns only at a requested limit and rejects metric overflow', () => {
    const m = model();
    quad(m, [0, 0, 0], [1, 0, 0], [0, 1, 0], [0.25, 0.25], 'big');
    const fitted = m.uv.trim({ faces: sel.all(), region: bolt, fit: { u: 'fit', v: 'fit' } });
    expect(fitted.status).toBe('ok');
    expect(info(fitted).metrics.densityDeviation).toBeCloseTo(0.5, 9);
    expect(warnings(fitted)).toEqual([]);
    const limits = (tolerance: number) =>
      m.uv.trim({ faces: sel.all(), region: bolt, fit: { u: 'fit', v: 'fit' }, tolerance });
    expect(warnings(limits(0.5))).toEqual([]);
    const strict = limits(0.1);
    expect(warnings(strict)).toHaveLength(1);
    expect(info(strict).metrics.densityDeviation).toBeCloseTo(0.5, 9);
    const near = model();
    quad(near, [0, 0, 0], [1, 0, 0], [0, 1, 0], [0.13, 0.12], 'near');
    const close = near.uv.trim({ faces: sel.all(), region: bolt, fit: { u: 'fit', v: 'fit' } });
    expect(info(close).metrics.densityDeviation).toBeLessThan(0.1);
    expect(warnings(close)).toEqual([]);
    const over = model();
    quad(over, [0, 0, 0], [1, 0, 0], [0, 1, 0], [0.25, 0.25], 'big');
    expect(over.uv.trim({ faces: sel.all(), region: bolt }).status).toBe('failed');
    expect(over.poisoned?.code).toBe('model-precondition');
  });

  it('splits instances at hard edges, measures non-planar runs and rejects bad options', () => {
    const box = model();
    box.box({ size: [0.125, 0.125, 0.125] });
    const r = box.uv.trim({ faces: sel.all(), region: bolt });
    expect(r.status).toBe('ok');
    expect(info(r).metrics.instances).toBe(6);
    expect(warnings(r)).toEqual([]);
    const bent = model();
    quad(bent, [0, 0, 0], [1, 0, 0], [0, 1, 0], [0.06, 0.12], 'a');
    quad(bent, [0.06, 0, 0], [0.5, 0, -Math.sqrt(0.75)], [0, 1, 0], [0.06, 0.12], 'b');
    bent.weld({ distance: 1e-6 });
    const folded = bent.uv.trim({ faces: sel.all(), region: bolt, split: 90 });
    expect(info(folded).metrics.instances).toBe(1);
    expect(info(folded).metrics.projectionError).toBeGreaterThan(0.02);
    expect(warnings(folded)).toEqual([]);
    const fail = (options: Record<string, unknown>) => {
      const m = model();
      quad(m, [0, 0, 0], [1, 0, 0], [0, 1, 0], [0.1, 0.1], 'a');
      m.uv.trim({ faces: sel.all(), region: bolt, ...options });
      return m.poisoned?.code;
    };
    expect(fail({})).toBeUndefined();
    expect(fail({ fit: { u: 'tile' } })).toBe('model-invalid-argument');
    expect(fail({ axis: [0, 0, 1] })).toBe('model-invalid-argument');
    expect(fail({ axis: 'up' })).toBe('model-invalid-argument');
    expect(fail({ offset: [Number.NaN, 0] })).toBe('model-invalid-argument');
    expect(fail({ anchor: 'sheet' })).toBe('model-invalid-argument');
    expect(fail({ tolerance: -1 })).toBe('model-invalid-argument');
    expect(fail({ tolerance: Number.NaN })).toBe('model-invalid-argument');
    expect(fail({ split: -1 })).toBe('model-invalid-argument');
    expect(fail({ region: { id: 'x' } })).toBe('model-invalid-argument');
  });

  it('uv.swatch maps every face inside the region interior', () => {
    const m = model();
    m.box({ size: [1, 2, 3] });
    const r = m.uv.swatch({ faces: sel.all(), region: panel });
    expect(r.status).toBe('ok');
    expect(r.roles).toEqual({ swatched: 6 });
    expect(warnings(r)).toEqual([]);
    const [x, y, w, h] = panel.rect;
    for (const [u, v] of uvs(m)) {
      // Every texel a bilinear tap reads lies in the region: the face samples one color.
      expect(u * 512).toBeGreaterThanOrEqual(x + 0.5 - 1e-6);
      expect(u * 512).toBeLessThanOrEqual(x + w - 0.5 + 1e-6);
      expect(v * 512).toBeGreaterThanOrEqual(y + 0.5 - 1e-6);
      expect(v * 512).toBeLessThanOrEqual(y + h - 0.5 + 1e-6);
    }
    const bad = model();
    bad.box({ size: [1, 1, 1] });
    bad.uv.swatch({ faces: sel.all(), region: { ...panel, inset: -1 } });
    expect(bad.poisoned?.code).toBe('model-invalid-argument');
  });
});
