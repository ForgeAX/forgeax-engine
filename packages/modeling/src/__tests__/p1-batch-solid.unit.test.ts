import { describe, expect, it } from 'vitest';
import { loadModeling, modelingScope } from '../index';

describe('composable Solid P1 unified C-ABI wiring', () => {
  it('supports torus canonical segments, rejects conflicting aliases, and exposes plane', async () => {
    await loadModeling();
    modelingScope((m) => {
      const plane = m.plane(2, 1, { widthSegments: 2, heightSegments: 3 });
      expect(plane.error).toBeUndefined();
      const pi = m.inspect(plane);
      expect(pi.ok && pi.value.faces).toBe(6);

      const torus = m.torus(0.5, 0.1, { ringSegments: 32, sectionSegments: 16 });
      expect(torus.error).toBeUndefined();
      const ti = m.inspect(torus);
      expect(ti.ok && ti.value.watertight).toBe(true);
      expect(ti.ok && ti.value.faces).toBe(32 * 16);

      const conflict = m.torus(0.5, 0.1, { ringSegments: 32, tubeSegments: 16 });
      expect(conflict.error?.code).toBe('model-invalid-argument');
    });
  });

  it('supports beveled extrude, multi-profile sweep, and centripetal Catmull-Rom paths', async () => {
    await loadModeling();
    modelingScope((m) => {
      const plate = m.poly(
        [
          [-0.5, -0.5],
          [0.5, -0.5],
          [0.5, 0.5],
          [-0.5, 0.5],
        ],
        {
          holes: [
            [
              [-0.15, -0.15],
              [0.15, -0.15],
              [0.15, 0.15],
              [-0.15, 0.15],
            ],
          ],
        },
      );
      const ext = m.extrude(plate, 0.2, { axis: 'y', bevel: 0.02, bevelSegments: 2 });
      expect(ext.error).toBeUndefined();
      const extInsp = m.inspect(ext).unwrap();
      expect(extInsp.watertight).toBe(true);
      expect(extInsp.bounds.min[1]).toBeCloseTo(0, 5);
      expect(extInsp.bounds.max[1]).toBeCloseTo(0.2, 5);
      expect(m.grounded(ext, 0, 1e-4).unwrap().grounded).toBe(true);
      const tooBeveled = m.extrude(plate, 0.2, { axis: 'y', bevel: 0.1 });
      expect(tooBeveled.error?.code).toBe('model-invalid-argument');

      const path = m.path(
        [
          [0, 0, 0],
          [0.1, 0.15, 0.25],
          [0.4, 0.2, 0.8],
        ],
        { smooth: true, segments: 6, parametrization: 'centripetal' },
      );
      expect(path.error).toBeUndefined();
      const swept = m.sweep(m.circle(0.08, { segments: 12 }), path, {
        endProfile: m.rect(0.12, 0.08),
        frameMode: 'rmf',
        checkOverlap: true,
      });
      expect(swept.error).toBeUndefined();
      expect(m.inspect(swept).unwrap().watertight).toBe(true);
    });
  });

  it('supports panelLine diagnostics, planeCut, shell clamp report, and simplify/remesh reports', async () => {
    await loadModeling();
    modelingScope((m) => {
      const body = m.box([1, 0.6, 0.6]);
      const cut = body.planeCut([0, 0, 0], [0, 1, 0], { keep: 'positive', cap: true });
      expect(cut.error).toBeUndefined();
      expect(m.inspect(cut).unwrap().watertight).toBe(true);

      const panel = body.panelLine(
        { point: [0, 0, 0], normal: [0, 1, 0] },
        { width: 0.04, depth: 0.02, profile: 'v' },
      );
      expect(panel.error).toBeUndefined();
      expect(panel.diagnostics?.length ?? 0).toBeGreaterThan(0);

      const shelled = body.shell({ thickness: 0.05, open: 'top', clamp: true });
      expect(shelled.error).toBeUndefined();

      const remeshed = body.remesh({ targetEdgeLength: 0.25, iterations: 2 });
      expect(remeshed.error).toBeUndefined();
      expect(remeshed.diagnostics?.[0]?.detail).toHaveProperty('targetMet');

      const simplified = remeshed.simplify({ targetTriangles: 8 });
      expect(simplified.error).toBeUndefined();
      expect(simplified.diagnostics?.[0]?.detail).toHaveProperty('unmetReason');
    });
  });

  it('supports non-destructive deformers, smooth, subdivide, snapToLimit, and explicit UV ops', async () => {
    await loadModeling();
    modelingScope((m) => {
      const base = m.box([1, 0.4, 0.4], { segments: [4, 2, 2] });
      const baseVerts = m.inspect(base).unwrap().vertices;

      const bent = base.bend({ axis: 'x', toward: 'y', angleDeg: 35 });
      const twisted = base.twist({ axis: 'x', angleDeg: 45 });
      const tapered = base.taper({ axis: 'x', factor: 0.5 });
      const spherized = base.spherize({ factor: 0.4 });
      const smoothed = base.smooth({ mode: 'taubin', iterations: 2 });
      const subdiv = base.subdivide({ levels: 1, scheme: 'catmullClark' });
      const limited = subdiv.snapToLimit();
      for (const s of [bent, twisted, tapered, spherized, smoothed, subdiv, limited]) {
        expect(s.error).toBeUndefined();
        expect(m.inspect(s).unwrap().vertices).toBeGreaterThan(0);
      }
      // Non-destructive guarantee: base untouched.
      expect(m.inspect(base).unwrap().vertices).toBe(baseVerts);

      const boxed = m.box([1, 1, 1]).boxUvs({
        scale: [2, 2],
        unit: 'metersPerUv',
        alignAxis: 'longest',
        origin: 'aabbMin',
      });
      expect(boxed.error).toBeUndefined();
      const packed = boxed.packUvs({ resolution: 256, padding: 2 });
      expect(packed.error).toBeUndefined();
      const lightmapped = packed.lightmapUvs({ resolution: 256, padding: { mips: 1 } });
      expect(lightmapped.error).toBeUndefined();
      const straightened = packed.straightenUvs();
      expect(straightened.error).toBeUndefined();
      const exported = lightmapped.toMeshAsset({ key: 'p1_uv_test' });
      expect(exported.ok).toBe(true);
    });
  });

  it('fails closed on explicit conformal unwrap without silent auto_uv fallback', async () => {
    await loadModeling();
    modelingScope((m) => {
      const closedSmooth = m.sphere(0.5, { segments: 12, heightSegments: 8 });
      const res = closedSmooth.unwrapUvs({
        strategy: 'conformal',
        method: 'lscm',
        seams: 'marked',
      });
      expect(res.error).toBeDefined();
    });
  });

  it('unifies unwrapUvs({ mode: box }) to metersPerUv and names actual torus alias conflicts', async () => {
    await loadModeling();
    modelingScope((m) => {
      const box = m.box(1);
      const viaUnwrap = box
        .unwrapUvs({ mode: 'box', scale: 4 })
        .toMeshAsset({ key: 'u01_unwrap', storage: 'separate' })
        .unwrap();
      const viaBoxUvs = box
        .boxUvs({ scale: 4, unit: 'metersPerUv' })
        .toMeshAsset({ key: 'u01_box', storage: 'separate' })
        .unwrap();
      const peakOf = (uv: Float32Array | undefined) => {
        let peak = 0;
        for (const v of uv ?? []) peak = Math.max(peak, Math.abs(v));
        return peak;
      };
      expect(peakOf(viaUnwrap.attributes.uv)).toBeCloseTo(0.125, 5);
      expect(peakOf(viaBoxUvs.attributes.uv)).toBeCloseTo(0.125, 5);

      const badRing = m.torus(0.2, 0.04, { ringSegments: 24, tubeSegments: 16 });
      expect(badRing.error?.code).toBe('model-invalid-argument');
      expect(badRing.error?.expected).toContain('tubeSegments');
      const badSec = m.torus(0.2, 0.04, { sectionSegments: 16, segments: 24 });
      expect(badSec.error?.code).toBe('model-invalid-argument');
      expect(badSec.error?.expected).toContain('segments');
    });
  });
});
