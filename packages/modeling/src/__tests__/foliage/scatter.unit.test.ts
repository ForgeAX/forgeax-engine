import {
  createPlaneGeometry,
  createSphereGeometry,
  transformGeometry,
} from '@forgeax/engine-geometry';
import { describe, expect, it } from 'vitest';
import {
  type EllipsoidLobe,
  samplePoissonDisk2D,
  scatterOnLobeField,
  scatterOnMesh,
  surfaceFrameToMat4,
  surfaceFrameToTrs,
} from '../../foliage';

describe('scatter distribution primitives', () => {
  describe('samplePoissonDisk2D', () => {
    it('generates deterministic blue-noise samples respecting minDistance and rectangular bounds', () => {
      const a = samplePoissonDisk2D({
        width: 10,
        depth: 6,
        minDistance: 1.0,
        seed: 123,
      }).unwrap();
      const b = samplePoissonDisk2D({
        width: 10,
        depth: 6,
        minDistance: 1.0,
        seed: 123,
      }).unwrap();
      expect(a).toEqual(b);
      expect(a.length).toBeGreaterThan(20);

      for (let i = 0; i < a.length; i++) {
        const [x, z] = a[i] as readonly [number, number];
        expect(x).toBeGreaterThanOrEqual(-5);
        expect(x).toBeLessThanOrEqual(5);
        expect(z).toBeGreaterThanOrEqual(-3);
        expect(z).toBeLessThanOrEqual(3);
        for (let j = i + 1; j < a.length; j++) {
          const [ox, oz] = a[j] as readonly [number, number];
          expect(Math.hypot(x - ox, z - oz)).toBeGreaterThanOrEqual(1.0 - 1e-6);
        }
      }
    });

    it('supports circular disk domain, accept predicate, and maxPoints cap', () => {
      const pts = samplePoissonDisk2D({
        radius: 4,
        minDistance: 0.5,
        seed: 9,
        maxPoints: 25,
        accept: (x, z) => x * x + z * z >= 1,
      }).unwrap();
      expect(pts.length).toBe(25);
      for (const [x, z] of pts) {
        const r = Math.hypot(x, z);
        expect(r).toBeGreaterThanOrEqual(1 - 1e-6);
        expect(r).toBeLessThanOrEqual(4 + 1e-6);
      }

      const empty = samplePoissonDisk2D({
        radius: 2,
        minDistance: 0.5,
        accept: () => false,
      }).unwrap();
      expect(empty).toEqual([]);
    });

    it('rejects invalid options', () => {
      expect(samplePoissonDisk2D({ minDistance: 1 }).ok).toBe(false);
      expect(samplePoissonDisk2D({ width: 10, minDistance: 1 }).ok).toBe(false);
      expect(samplePoissonDisk2D({ radius: 0, minDistance: 1 }).ok).toBe(false);
      expect(samplePoissonDisk2D({ radius: 5, minDistance: -1 }).ok).toBe(false);
      expect(samplePoissonDisk2D({ radius: 5, minDistance: 1, maxPoints: 0 }).ok).toBe(false);
    });
  });

  describe('scatterOnMesh', () => {
    it('scatters deterministic area-weighted points with slope, height, accept, and minDistance filters', () => {
      const sphere = createSphereGeometry(2, 24, 16).unwrap();
      const opts = {
        count: 40,
        minDistance: 0.35,
        seed: 77,
        minUpDot: 0.5,
        minY: 0.2,
        maxY: 2.0,
      };
      const a = scatterOnMesh(sphere, opts).unwrap();
      const b = scatterOnMesh(sphere, opts).unwrap();
      expect(a).toEqual(b);
      expect(a.length).toBeGreaterThan(10);
      expect(a.length).toBeLessThanOrEqual(40);

      for (let i = 0; i < a.length; i++) {
        const pt = a[i];
        if (pt === undefined) continue;
        expect(Math.hypot(...pt.position)).toBeCloseTo(2, 1);
        expect(Math.hypot(...pt.normal)).toBeCloseTo(1, 5);
        expect(pt.position[1]).toBeGreaterThanOrEqual(0.2);
        expect(pt.position[1]).toBeLessThanOrEqual(2.0);
        expect(pt.normal[1]).toBeGreaterThanOrEqual(0.5 - 1e-6);
        for (let j = i + 1; j < a.length; j++) {
          const other = a[j];
          if (other === undefined) continue;
          expect(
            Math.hypot(
              pt.position[0] - other.position[0],
              pt.position[1] - other.position[1],
              pt.position[2] - other.position[2],
            ),
          ).toBeGreaterThanOrEqual(0.35 - 1e-6);
        }
      }
    });

    it('interpolates UVs and normals accurately on an XZ ground plane', () => {
      const ground = transformGeometry(createPlaneGeometry(10, 10, 2, 2).unwrap(), {
        euler: [-Math.PI / 2, 0, 0],
      }).unwrap();
      const pts = scatterOnMesh(ground, {
        count: 30,
        seed: 5,
        accept: (p) => p.position[0] >= 0,
      }).unwrap();
      expect(pts.length).toBe(30);
      for (const pt of pts) {
        expect(pt.position[0]).toBeGreaterThanOrEqual(0);
        expect(pt.position[1]).toBeCloseTo(0, 5);
        expect(pt.normal[1]).toBeCloseTo(1, 5);
        expect(pt.uv[0]).toBeGreaterThanOrEqual(0.49);
        expect(pt.uv[0]).toBeLessThanOrEqual(1.01);
      }

      expect(scatterOnMesh(ground, { count: 0 }).unwrap()).toEqual([]);
    });

    it('supports normalOffset along interpolated surface normals', () => {
      const ground = transformGeometry(createPlaneGeometry(4, 4, 1, 1).unwrap(), {
        euler: [-Math.PI / 2, 0, 0],
      }).unwrap();
      const pts = scatterOnMesh(ground, {
        count: 10,
        seed: 3,
        normalOffset: 0.25,
      }).unwrap();
      expect(pts).toHaveLength(10);
      for (const pt of pts) {
        expect(pt.position[1]).toBeCloseTo(0.25, 5);
      }
      expect(scatterOnMesh(ground, { count: 4, normalOffset: Number.NaN }).ok).toBe(false);
    });

    it('rejects invalid scatter options', () => {
      const ground = createPlaneGeometry(2, 2, 1, 1).unwrap();
      expect(scatterOnMesh(ground, { count: -1 }).ok).toBe(false);
      expect(scatterOnMesh(ground, { count: 10, minDistance: 0 }).ok).toBe(false);
      expect(scatterOnMesh(ground, { count: 10, minUpDot: 2 }).ok).toBe(false);
      expect(scatterOnMesh(ground, { count: 10, minY: 5, maxY: 1 }).ok).toBe(false);
    });
  });

  describe('scatterOnLobeField', () => {
    it('samples deterministically on the outer visible hull and rejects buried interior regions', () => {
      // Lobe 1 is strictly buried inside Lobe 0 -> zero points should lie inside Lobe 0!
      const nestedLobes: readonly EllipsoidLobe[] = [
        { center: [0, 0, 0], radii: [2, 2, 2] },
        { center: [0, 0, 0], radii: [0.5, 0.5, 0.5] },
      ];
      const a = scatterOnLobeField(nestedLobes, {
        count: 35,
        smoothness: 0.1,
        minDistance: 0.4,
        seed: 42,
      }).unwrap();
      const b = scatterOnLobeField(nestedLobes, {
        count: 35,
        smoothness: 0.1,
        minDistance: 0.4,
        seed: 42,
      }).unwrap();
      expect(a).toEqual(b);
      expect(a.length).toBeGreaterThan(20);
      for (const pt of a) {
        expect(Math.hypot(...pt.position)).toBeCloseTo(2, 2);
        expect(Math.hypot(...pt.normal)).toBeCloseTo(1, 5);
        expect(pt.lobeIndex).toBe(0);
      }

      // Two overlapping smooth-union lobes with filters and normalOffset.
      const pairLobes: readonly EllipsoidLobe[] = [
        { center: [-1, 0, 0], radii: [1.5, 1.2, 1.2] },
        { center: [1, 0, 0], radii: [1.5, 1.2, 1.2] },
      ];
      const filtered = scatterOnLobeField(pairLobes, {
        count: 30,
        smoothness: 0.3,
        minDistance: 0.25,
        minUpDot: 0.2,
        minY: 0,
        maxY: 2,
        normalOffset: 0.1,
        accept: (pt) => pt.position[2] >= -1.5,
        seed: 13,
      }).unwrap();
      expect(filtered.length).toBeGreaterThan(10);
      for (let i = 0; i < filtered.length; i++) {
        const pt = filtered[i];
        if (pt === undefined) continue;
        expect(pt.position[1]).toBeGreaterThanOrEqual(0);
        expect(pt.position[1]).toBeLessThanOrEqual(2);
        expect(pt.normal[1]).toBeGreaterThanOrEqual(0.2 - 1e-6);
        expect(pt.lobeIndex === 0 || pt.lobeIndex === 1).toBe(true);
        for (let j = i + 1; j < filtered.length; j++) {
          const other = filtered[j];
          if (other === undefined) continue;
          expect(
            Math.hypot(
              pt.position[0] - other.position[0],
              pt.position[1] - other.position[1],
              pt.position[2] - other.position[2],
            ),
          ).toBeGreaterThanOrEqual(0.25 - 1e-6);
        }
      }
      expect(scatterOnLobeField(pairLobes, { count: 0 }).unwrap()).toEqual([]);
    });

    it('rejects invalid lobes and options', () => {
      const lobe: readonly EllipsoidLobe[] = [{ center: [0, 0, 0], radii: [1, 1, 1] }];
      expect(scatterOnLobeField([], { count: 10 }).ok).toBe(false);
      expect(scatterOnLobeField(lobe, { count: -1 }).ok).toBe(false);
      expect(scatterOnLobeField(lobe, { count: 10, smoothness: -0.2 }).ok).toBe(false);
      expect(scatterOnLobeField(lobe, { count: 10, minDistance: 0 }).ok).toBe(false);
    });
  });

  describe('surfaceFrameToMat4 & surfaceFrameToTrs', () => {
    it('builds right-handed transforms (det > 0) including pole-singularity normals', () => {
      const samples = [
        { position: [1, 2, 3] as const, normal: [0, 0, 1] as const },
        { position: [0, 5, 0] as const, normal: [0, 1, 0] as const },
        { position: [0, -2, 0] as const, normal: [0, -1, 0] as const },
        { position: [-1, 0, 2] as const, normal: [0.6, 0.8, 0] as const },
      ];
      for (const pt of samples) {
        for (const alignAxis of ['z', 'y'] as const) {
          const m = surfaceFrameToMat4(pt, {
            scale: [1, 2, 1.5],
            alignAxis,
            rollRad: 0.7,
            upHint: [0, 1, 0],
          });
          expect(m).toHaveLength(16);
          const at = (i: number) => m[i] ?? 0;
          const det =
            at(0) * (at(5) * at(10) - at(6) * at(9)) -
            at(4) * (at(1) * at(10) - at(2) * at(9)) +
            at(8) * (at(1) * at(6) - at(2) * at(5));
          expect(det).toBeCloseTo(3, 4);
          expect(m[12]).toBeCloseTo(pt.position[0], 5);
          expect(m[13]).toBeCloseTo(pt.position[1], 5);
          expect(m[14]).toBeCloseTo(pt.position[2], 5);

          const trs = surfaceFrameToTrs(pt, { scale: 2, alignAxis, rollRad: 0.7 });
          expect(trs.scale).toEqual([2, 2, 2]);
          expect(Math.hypot(...trs.rotation)).toBeCloseTo(1, 5);
        }
      }
    });
  });
});
