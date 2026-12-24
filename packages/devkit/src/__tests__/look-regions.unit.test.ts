import { encodePng } from '@forgeax/engine-image/png';
import { describe, expect, it } from 'vitest';
import { parseLookRequest } from '../live-look.js';
import { measurePngRegions } from '../look-regions.js';

describe('dev look PNG regions', () => {
  it('keeps the requested order and interprets RGB in sRGB, independently of alpha', () => {
    const png = encodePng(3, 1, Uint8Array.of(128, 128, 128, 255, 255, 0, 0, 128, 0, 0, 0, 255));
    const [red, gray, black] = measurePngRegions(png, [
      [1, 0, 2, 1],
      [0, 0, 1, 1],
      [2, 0, 3, 1],
    ]);
    expect(red).toMatchObject({
      bounds: [1, 0, 2, 1],
      pixels: 1,
      meanLinearRgb: [1, 0, 0],
      meanY: 0.2126,
      contrast: 0,
      meanAbsLumaResidual8: null,
    });
    expect(red?.meanOklabChroma).toBeCloseTo(0.25768, 5);
    expect(gray?.meanY).toBeCloseTo(0.2158605, 6);
    expect(gray?.meanOklabChroma).toBeCloseTo(0, 6);
    expect(black).toMatchObject({ meanY: 0, contrast: null, p10Y: 0, p90Y: 0 });
  });

  it('uses the lower sample rank and neighbours in the full PNG', () => {
    const bytes = new Uint8Array(3 * 3 * 4);
    for (let i = 3; i < bytes.length; i += 4) bytes[i] = 255;
    bytes.fill(255, 16, 20);
    const [all, center, edge] = measurePngRegions(encodePng(3, 3, bytes), [
      [0, 0, 3, 3],
      [1, 1, 2, 2],
      [0, 0, 1, 3],
    ]);
    expect(all).toMatchObject({ pixels: 9, p10Y: 0, p90Y: 0, contrast: null });
    expect(all?.meanY).toBeCloseTo(1 / 9);
    expect(center?.meanAbsLumaResidual8).toBeCloseTo(255);
    expect(center?.p90Y).toBeCloseTo(1);
    expect(edge?.meanAbsLumaResidual8).toBeNull();
    bytes.fill(255, 0, 4);
    const [mixed] = measurePngRegions(encodePng(3, 3, bytes), [[0, 0, 3, 3]]);
    expect(mixed?.contrast).toBe(1);
  });

  it('accepts only nonempty half-open integer rectangles', () => {
    expect(parseLookRequest({})).not.toHaveProperty('regions');
    const regions = [[0, 1, 3, 4]];
    expect(parseLookRequest({ regions })).toMatchObject({ regions });
    for (const invalid of [
      [],
      [[1, 1]],
      [[1, 1, 1, 4]],
      [[0, 1, 4, 0]],
      [[-1, 0, 2, 2]],
      [[0, 0, 1, 1.5]],
      [[0, 0, 1, 2 ** 54]],
    ])
      expect(() => parseLookRequest({ regions: invalid })).toThrow('live-look-invalid-regions');
    expect(() => parseLookRequest({ regions: Array(33).fill(regions[0]) })).toThrow(
      'live-look-too-many-regions',
    );
  });
});
