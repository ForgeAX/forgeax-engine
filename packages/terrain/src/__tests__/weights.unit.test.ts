import { describe, expect, it } from 'vitest';
import { terrainWeightsFromSlopeHeight, validateTerrain } from '../index.js';

describe('terrainWeightsFromSlopeHeight', () => {
  it('assigns height and slope rules deterministically and passes validateTerrain', () => {
    const columns = 5;
    const rows = 5;
    const spacing = 2;
    // Flat low basin on z <= 1 (h = 0), steep cliff at z = 2 (h = 0 -> 10), flat high plateau at z >= 3 (h = 10)
    const heights = new Float32Array(columns * rows);
    for (let z = 0; z < rows; z++) {
      const h = z <= 1 ? 0 : z === 2 ? 5 : 10;
      for (let x = 0; x < columns; x++) heights[z * columns + x] = h;
    }

    const res = terrainWeightsFromSlopeHeight({
      columns,
      rows,
      spacing,
      heights,
      rules: [
        // Layer 0: flat low grass
        { maxHeight: 4, heightBlend: 1, maxSlope: 0.25, slopeBlend: 0.05 },
        // Layer 1: steep cliff rock
        { minSlope: 0.25, slopeBlend: 0.05 },
        // Layer 2: flat high snow
        { minHeight: 6, heightBlend: 1, maxSlope: 0.25, slopeBlend: 0.05 },
      ],
    });
    expect(res.ok).toBe(true);
    const weights = res.unwrap();
    expect(weights.length).toBe(columns * rows * 3);

    // Every sample must sum to 1 within 1e-5
    for (let i = 0; i < columns * rows; i++) {
      const sum = (weights[i * 3] ?? 0) + (weights[i * 3 + 1] ?? 0) + (weights[i * 3 + 2] ?? 0);
      expect(Math.abs(sum - 1)).toBeLessThan(1e-5);
    }

    // Center of flat low basin (x=2, z=0) -> layer 0 (grass)
    const lowIdx = (0 * columns + 2) * 3;
    expect(weights[lowIdx]).toBeGreaterThan(0.99);
    // Center of steep cliff (x=2, z=2, dz = 10 / 4 = 2.5 => slope = 1 - 1/sqrt(7.25) ~= 0.629) -> layer 1 (rock)
    const cliffIdx = (2 * columns + 2) * 3;
    expect(weights[cliffIdx + 1]).toBeGreaterThan(0.99);
    // Center of flat high plateau (x=2, z=4) -> layer 2 (snow)
    const highIdx = (4 * columns + 2) * 3;
    expect(weights[highIdx + 2]).toBeGreaterThan(0.99);

    // Passes validateTerrain directly
    const valid = validateTerrain({
      columns,
      rows,
      subsectionVertices: 2,
      spacing,
      heights,
      weights,
      layers: [
        { material: 'mat-grass', blend: 'weight' },
        { material: 'mat-rock', blend: 'weight' },
        { material: 'mat-snow', blend: 'weight' },
      ],
    });
    expect(valid.ok).toBe(true);
  });

  it('uses fallbackLayer when all rules evaluate to zero and rejects invalid inputs', () => {
    const heights = new Float32Array([0, 0, 0, 0]);
    const res = terrainWeightsFromSlopeHeight({
      columns: 2,
      rows: 2,
      spacing: 1,
      heights,
      rules: [{ minHeight: 50 }, { minHeight: 100 }],
      fallbackLayer: 1,
    });
    expect(res.ok).toBe(true);
    expect(Array.from(res.unwrap())).toEqual([0, 1, 0, 1, 0, 1, 0, 1]);

    expect(
      terrainWeightsFromSlopeHeight({
        columns: 1,
        rows: 2,
        spacing: 1,
        heights: new Float32Array([0, 0]),
        rules: [{}],
      }).ok,
    ).toBe(false);
    expect(
      terrainWeightsFromSlopeHeight({
        columns: 2,
        rows: 2,
        spacing: 1,
        heights: new Float32Array([0, Number.NaN, 0, 0]),
        rules: [{}],
      }).ok,
    ).toBe(false);
    expect(
      terrainWeightsFromSlopeHeight({
        columns: 2,
        rows: 2,
        spacing: 1,
        heights,
        rules: [{}],
        fallbackLayer: 2,
      }).ok,
    ).toBe(false);
  });
});
