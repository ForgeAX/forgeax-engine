import { InstanceBatcher } from '@forgeax/engine-geometry';
import type { TerrainSource } from '@forgeax/engine-types';
import { describe, expect, it } from 'vitest';
import {
  scatterOnTerrain,
  terrainHeight,
  terrainLayerWeights,
  terrainNormal,
  terrainSampleWorld,
  terrainSlope,
  terrainWeightsFromSlopeHeight,
  validateTerrain,
} from '../index.js';

function rotateVecByQuat(
  v: readonly [number, number, number],
  q: readonly [number, number, number, number],
): readonly [number, number, number] {
  const [qx, qy, qz, qw] = q;
  const [vx, vy, vz] = v;
  const tx = 2 * (qy * vz - qz * vy);
  const ty = 2 * (qz * vx - qx * vz);
  const tz = 2 * (qx * vy - qy * vx);
  return [
    vx + qw * tx + (qy * tz - qz * ty),
    vy + qw * ty + (qz * tx - qx * tz),
    vz + qw * tz + (qx * ty - qy * tx),
  ];
}

function makeRampSource(): TerrainSource {
  const columns = 17;
  const rows = 17;
  const spacing = 2;
  const heights = new Float32Array(columns * rows);
  for (let z = 0; z < rows; z++) {
    for (let x = 0; x < columns; x++) {
      // Linear 45-degree ramp for x < 8 (dh/dx = 1), flat plateau h = 16 for x >= 8
      heights[z * columns + x] = Math.min(x, 8) * spacing;
    }
  }
  const weights = terrainWeightsFromSlopeHeight({
    columns,
    rows,
    spacing,
    heights,
    rules: [
      { maxSlope: 0.15, slopeBlend: 0.05 }, // flat plateau (layer 0)
      { minSlope: 0.15, slopeBlend: 0.05 }, // 45-deg ramp (layer 1)
    ],
  }).unwrap();
  return {
    columns,
    rows,
    spacing,
    subsectionVertices: 2,
    heights,
    weights,
    layers: [
      { material: 'mat-flat', blend: 'weight', period: 8, macroPeriod: 32, macroVariation: 0.3 },
      {
        material: 'mat-cliff',
        blend: 'weight',
        period: 6,
        projection: 'triplanar',
        triplanarSharpness: 6,
        macroPeriod: 24,
        macroVariation: 0.4,
      },
    ],
  };
}

describe('terrain projection & macro validation', () => {
  it('accepts valid triplanar and macro layer fields and rejects invalid bounds', () => {
    const valid = makeRampSource();
    expect(validateTerrain(valid).ok).toBe(true);

    const badProj = {
      ...valid,
      layers: [{ material: 'm', blend: 'weight' as const, projection: 'cylindrical' as never }],
      weights: new Float32Array(valid.heights.length).fill(1),
    };
    expect(validateTerrain(badProj)).toMatchObject({
      ok: false,
      error: { code: 'terrain-layer-invalid', detail: { field: 'projection' } },
    });

    for (const badSharp of [0.5, 17, Number.NaN, Infinity]) {
      const s = {
        ...valid,
        layers: [
          {
            material: 'm',
            blend: 'weight' as const,
            projection: 'triplanar' as const,
            triplanarSharpness: badSharp,
          },
        ],
        weights: new Float32Array(valid.heights.length).fill(1),
      };
      expect(validateTerrain(s)).toMatchObject({
        ok: false,
        error: { code: 'terrain-layer-invalid', detail: { field: 'triplanarSharpness' } },
      });
    }

    for (const badMacroPeriod of [0, -4, Number.NaN, Infinity]) {
      const s = {
        ...valid,
        layers: [{ material: 'm', blend: 'weight' as const, macroPeriod: badMacroPeriod }],
        weights: new Float32Array(valid.heights.length).fill(1),
      };
      expect(validateTerrain(s)).toMatchObject({
        ok: false,
        error: { code: 'terrain-layer-invalid', detail: { field: 'macroPeriod' } },
      });
    }

    for (const badMacroVar of [-0.1, 1.1, Number.NaN]) {
      const s = {
        ...valid,
        layers: [{ material: 'm', blend: 'weight' as const, macroVariation: badMacroVar }],
        weights: new Float32Array(valid.heights.length).fill(1),
      };
      expect(validateTerrain(s)).toMatchObject({
        ok: false,
        error: { code: 'terrain-layer-invalid', detail: { field: 'macroVariation' } },
      });
    }
    // Positive macroVariation without macroPeriod fails explicitly instead of silently no-oping
    expect(
      validateTerrain({
        ...valid,
        layers: [{ material: 'm', blend: 'weight' as const, macroVariation: 0.4 }],
        weights: new Float32Array(valid.heights.length).fill(1),
      }),
    ).toMatchObject({
      ok: false,
      error: { code: 'terrain-layer-invalid', detail: { field: 'macroPeriod' } },
    });
  });
});

describe('terrain surface queries', () => {
  it('computes accurate smooth/triangle normals, slopes, layer weights, and world samples', () => {
    const src = makeRampSource();
    // On the flat plateau (x = 24m, z = 16m): normal is +Y, slope is 0, layer 0 dominates
    const flatN = terrainNormal(src, 24, 16);
    expect(flatN).toBeDefined();
    expect(flatN?.[0]).toBeCloseTo(0, 5);
    expect(flatN?.[1]).toBeCloseTo(1, 5);
    expect(flatN?.[2]).toBeCloseTo(0, 5);
    expect(terrainSlope(src, 24, 16)).toBeCloseTo(0, 5);

    // On the 45-degree ramp (x = 8m, z = 16m): dh/dx = 1 -> normal = (-1/sqrt2, 1/sqrt2, 0)
    const rampSmooth = terrainNormal(src, 8, 16, 'smooth');
    const rampTri = terrainNormal(src, 8, 16, 'triangle');
    expect(rampSmooth?.[0]).toBeCloseTo(-Math.SQRT1_2, 5);
    expect(rampSmooth?.[1]).toBeCloseTo(Math.SQRT1_2, 5);
    expect(rampSmooth?.[2]).toBeCloseTo(0, 5);
    expect(rampTri?.[0]).toBeCloseTo(-Math.SQRT1_2, 5);
    expect(rampTri?.[1]).toBeCloseTo(Math.SQRT1_2, 5);
    expect(terrainSlope(src, 8, 16)).toBeCloseTo(1 - Math.SQRT1_2, 5);

    // Bilinear layer weights sum to 1 and separate plateau vs ramp
    const wFlat = terrainLayerWeights(src, 24, 16);
    const wRamp = terrainLayerWeights(src, 8, 16);
    expect(wFlat?.length).toBe(2);
    expect((wFlat?.[0] ?? 0) + (wFlat?.[1] ?? 0)).toBeCloseTo(1, 5);
    expect(wFlat?.[0] ?? 0).toBeGreaterThan(0.95);
    expect(wRamp?.[1] ?? 0).toBeGreaterThan(0.95);

    // World query with non-zero terrain Transform origin
    const origin = [-16, 10, -16] as const;
    const sample = terrainSampleWorld(src, -8, 0, origin);
    expect(sample).toBeDefined();
    expect(sample?.height).toBeCloseTo(10 + (terrainHeight(src, 8, 16) ?? 0), 5);
    expect(sample?.normal[0]).toBeCloseTo(-Math.SQRT1_2, 5);
    expect(sample?.slope).toBeCloseTo(1 - Math.SQRT1_2, 5);
    expect(sample?.weights[1] ?? 0).toBeGreaterThan(0.95);

    // Out-of-bounds & non-finite inputs return undefined
    expect(terrainNormal(src, -1, 5)).toBeUndefined();
    expect(terrainSlope(src, 100, 5)).toBeUndefined();
    expect(terrainLayerWeights(src, Number.NaN, 5)).toBeUndefined();
    expect(terrainSampleWorld(src, 100, 0, origin)).toBeUndefined();

    // Non-planar saddle cell falsifies 10->01 triangle split normal on both halves
    const saddle = {
      columns: 2,
      rows: 2,
      subsectionVertices: 2,
      spacing: 2,
      heights: new Float32Array([0, 0, 0, 10]),
      weights: new Float32Array(4).fill(1),
      layers: [{ material: 'm', blend: 'weight' as const }],
    };
    const lowTri = terrainNormal(saddle, 0.4, 0.4, 'triangle');
    const highTri = terrainNormal(saddle, 1.6, 1.6, 'triangle');
    expect(lowTri?.[0]).toBeCloseTo(0, 5);
    expect(lowTri?.[1]).toBeCloseTo(1, 5);
    expect(lowTri?.[2]).toBeCloseTo(0, 5);
    const invLen = 1 / Math.hypot(5, 1, 5);
    expect(highTri?.[0]).toBeCloseTo(-5 * invLen, 5);
    expect(highTri?.[1]).toBeCloseTo(invLen, 5);
    expect(highTri?.[2]).toBeCloseTo(-5 * invLen, 5);
  });
});

describe('scatterOnTerrain', () => {
  it('places deterministic grounded props filtered by layer, height, slope, bounds, and exclusions, and plugs into InstanceBatcher', () => {
    const src = makeRampSource();
    const origin = [-16, 5, -16] as const;

    const a = scatterOnTerrain(src, {
      spacing: 3,
      seed: 1337,
      origin,
      layerIndex: 0,
      minLayerWeight: 0.5,
      maxSlope: 0.1,
      alignToNormal: 0.5,
      scaleRange: [0.8, 1.4],
      yOffset: -0.05,
    }).unwrap();
    const b = scatterOnTerrain(src, {
      spacing: 3,
      seed: 1337,
      origin,
      layerIndex: 0,
      minLayerWeight: 0.5,
      maxSlope: 0.1,
      alignToNormal: 0.5,
      scaleRange: [0.8, 1.4],
      yOffset: -0.05,
    }).unwrap();

    expect(a.length).toBeGreaterThan(10);
    expect(a).toEqual(b);

    // Plug directly into InstanceBatcher without adapter glue
    const batch = new InstanceBatcher();
    for (const p of a) {
      const worldSample = terrainSampleWorld(src, p.pos[0], p.pos[2], origin);
      expect(worldSample).toBeDefined();
      expect(p.pos[1]).toBeCloseTo((worldSample?.height ?? 0) - 0.05, 4);
      expect(p.slope).toBeLessThanOrEqual(0.1);
      expect(p.layerWeight).toBeGreaterThanOrEqual(0.5);
      expect(p.scale[0]).toBeGreaterThanOrEqual(0.8);
      expect(p.scale[0]).toBeLessThanOrEqual(1.4);
      batch.add(p).unwrap();
    }
    const built = batch.build();
    expect(built.transforms.length).toBe(a.length * 16);
    expect(built.transforms[12]).toBeCloseTo(a[0]?.pos[0] ?? 0, 5);
    expect(built.transforms[13]).toBeCloseTo(a[0]?.pos[1] ?? 0, 5);
    expect(built.transforms[14]).toBeCloseTo(a[0]?.pos[2] ?? 0, 5);

    // Coordinate-indexed stability: excluding a clearing removes only inside points, leaving others identical
    const exclCenter = [8, 0] as const;
    const exclRadius = 6;
    const withExcl = scatterOnTerrain(src, {
      spacing: 3,
      seed: 1337,
      origin,
      layerIndex: 0,
      minLayerWeight: 0.5,
      maxSlope: 0.1,
      alignToNormal: 0.5,
      scaleRange: [0.8, 1.4],
      yOffset: -0.05,
      exclude: [{ center: exclCenter, radius: exclRadius }],
    }).unwrap();
    const expectedRemaining = a.filter(
      (p) => Math.hypot(p.pos[0] - exclCenter[0], p.pos[2] - exclCenter[1]) > exclRadius,
    );
    expect(withExcl).toEqual(expectedRemaining);
  });

  it('aligns local +Y quaternion accurately to terrain normal and respects maxInstances and error validation', () => {
    const src = makeRampSource();
    const aligned = scatterOnTerrain(src, {
      spacing: 4,
      seed: 7,
      layerIndex: 1,
      minLayerWeight: 0.5,
      minSlope: 0.2,
      alignToNormal: 1,
      randomYaw: true,
    }).unwrap();
    expect(aligned.length).toBeGreaterThan(4);
    for (const p of aligned) {
      const upAfter = rotateVecByQuat([0, 1, 0], p.quat);
      expect(upAfter[0]).toBeCloseTo(p.normal[0], 4);
      expect(upAfter[1]).toBeCloseTo(p.normal[1], 4);
      expect(upAfter[2]).toBeCloseTo(p.normal[2], 4);
    }

    const capped = scatterOnTerrain(src, { spacing: 1, maxInstances: 5 }).unwrap();
    expect(capped).toHaveLength(5);

    expect(scatterOnTerrain(src, { spacing: 0 })).toMatchObject({
      ok: false,
      error: { code: 'terrain-input-invalid', detail: { field: 'spacing' } },
    });
    expect(scatterOnTerrain(src, { spacing: 2, layerIndex: 99 })).toMatchObject({
      ok: false,
      error: { code: 'terrain-layer-invalid', detail: { field: 'layerIndex' } },
    });
    expect(scatterOnTerrain(src, { spacing: 2, minSlope: 0.8, maxSlope: 0.2 })).toMatchObject({
      ok: false,
      error: { code: 'terrain-input-invalid', detail: { field: 'slope' } },
    });
    expect(scatterOnTerrain(src, { spacing: 2, minHeight: Number.NaN })).toMatchObject({
      ok: false,
      error: { code: 'terrain-input-invalid', detail: { field: 'height' } },
    });
    expect(scatterOnTerrain(src, { spacing: 2, minHeight: 20, maxHeight: 5 })).toMatchObject({
      ok: false,
      error: { code: 'terrain-input-invalid', detail: { field: 'height' } },
    });
    expect(scatterOnTerrain(src, { spacing: 2, seed: Number.NaN })).toMatchObject({
      ok: false,
      error: { code: 'terrain-input-invalid', detail: { field: 'seed' } },
    });
    expect(scatterOnTerrain(src, { spacing: 0.0001, maxInstances: 10 })).toMatchObject({
      ok: false,
      error: { code: 'terrain-input-invalid', detail: { field: 'spacing' } },
    });

    // weightAttenuatesScale reduces upper scale bound smoothly as layer weight approaches minLayerWeight
    const attenuated = scatterOnTerrain(src, {
      spacing: 2,
      seed: 19,
      layerIndex: 0,
      minLayerWeight: 0.05,
      scaleRange: [0.2, 2.0],
      weightAttenuatesScale: true,
    }).unwrap();
    const edgeLow = attenuated.filter((p) => p.layerWeight < 0.35);
    const coreHigh = attenuated.filter((p) => p.layerWeight > 0.85);
    expect(edgeLow.length).toBeGreaterThan(0);
    expect(coreHigh.length).toBeGreaterThan(0);
    const avgScale = (arr: readonly { readonly scale: readonly [number, number, number] }[]) =>
      arr.reduce((sum, p) => sum + p.scale[0], 0) / arr.length;
    expect(avgScale(coreHigh)).toBeGreaterThan(avgScale(edgeLow));
  });

  it('supports scaleYRange, spatially varying densityFn, and custom accept predicates deterministically', () => {
    const src = makeRampSource();
    const base = scatterOnTerrain(src, {
      spacing: 2,
      seed: 91,
      scaleRange: [0.8, 1.2],
    }).unwrap();
    expect(base.length).toBeGreaterThan(20);

    // scaleYRange scales Y independently while leaving X/Z and coordinates bit-identical
    const stretched = scatterOnTerrain(src, {
      spacing: 2,
      seed: 91,
      scaleRange: [0.8, 1.2],
      scaleYRange: [1.5, 2.5],
    }).unwrap();
    expect(stretched).toHaveLength(base.length);
    for (let i = 0; i < base.length; i++) {
      expect(stretched[i]?.pos).toEqual(base[i]?.pos);
      expect(stretched[i]?.scale[0]).toBe(base[i]?.scale[0]);
      expect(stretched[i]?.scale[2]).toBe(base[i]?.scale[2]);
      const ratio = (stretched[i]?.scale[1] ?? 0) / (base[i]?.scale[0] ?? 1);
      expect(ratio).toBeGreaterThanOrEqual(1.5 - 1e-6);
      expect(ratio).toBeLessThanOrEqual(2.5 + 1e-6);
    }

    // densityFn: 0 / NaN reject cleanly, 1 matches base, spatial field filters deterministically
    expect(scatterOnTerrain(src, { spacing: 2, seed: 91, densityFn: () => 0 }).unwrap()).toEqual(
      [],
    );
    expect(
      scatterOnTerrain(src, { spacing: 2, seed: 91, densityFn: () => Number.NaN }).unwrap(),
    ).toEqual([]);
    expect(
      scatterOnTerrain(src, {
        spacing: 2,
        seed: 91,
        scaleRange: [0.8, 1.2],
        densityFn: () => 1,
      }).unwrap(),
    ).toEqual(base);
    const patchyA = scatterOnTerrain(src, {
      spacing: 2,
      seed: 91,
      scaleRange: [0.8, 1.2],
      densityFn: (x) => (x > 16 ? 0.85 : 0.15),
    }).unwrap();
    const patchyB = scatterOnTerrain(src, {
      spacing: 2,
      seed: 91,
      scaleRange: [0.8, 1.2],
      densityFn: (x) => (x > 16 ? 0.85 : 0.15),
    }).unwrap();
    expect(patchyA).toEqual(patchyB);
    const rightCount = patchyA.filter((p) => p.pos[0] > 16).length;
    const leftCount = patchyA.filter((p) => p.pos[0] <= 16).length;
    expect(rightCount).toBeGreaterThan(leftCount * 2);

    // accept predicate removes arbitrary non-circular regions (e.g. a straight path corridor)
    const corridor = scatterOnTerrain(src, {
      spacing: 2,
      seed: 91,
      scaleRange: [0.8, 1.2],
      accept: (p) => Math.abs(p.pos[2] - 16) > 4,
    }).unwrap();
    expect(corridor).toEqual(base.filter((p) => Math.abs(p.pos[2] - 16) > 4));

    expect(scatterOnTerrain(src, { spacing: 2, scaleYRange: [0, 1] })).toMatchObject({
      ok: false,
      error: { code: 'terrain-input-invalid', detail: { field: 'scaleYRange' } },
    });
    expect(scatterOnTerrain(src, { spacing: 2, scaleYRange: [2, 1] })).toMatchObject({
      ok: false,
      error: { code: 'terrain-input-invalid', detail: { field: 'scaleYRange' } },
    });
  });
});
