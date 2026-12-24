import { parseImage } from '@forgeax/engine-image/parse-image';
import { srgbChannelToLinear } from '@forgeax/engine-types';

/** Half-open rectangle in top-left-origin, final PNG pixel coordinates. */
export type LookRegion = readonly [x0: number, y0: number, x1: number, y1: number];

export interface LookRegionData {
  readonly bounds: LookRegion;
  readonly pixels: number;
  readonly meanLinearRgb: readonly [number, number, number];
  readonly meanY: number;
  readonly p10Y: number;
  readonly p90Y: number;
  readonly contrast: number | null;
  readonly meanOklabChroma: number;
  readonly meanAbsLumaResidual8: number | null;
}

const linear = Float64Array.from({ length: 256 }, (_, i) => srgbChannelToLinear(i / 255));

function luma(r: number, g: number, b: number): number {
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

// Linear sRGB to the two opponent axes of OKLab.
function chroma(r: number, g: number, b: number): number {
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  return Math.hypot(
    1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
    0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
  );
}

function encodedY(bytes: Uint8Array, i: number): number {
  return luma(bytes[i] as number, bytes[i + 1] as number, bytes[i + 2] as number);
}

function area([x0, y0, x1, y1]: LookRegion): number {
  return (x1 - x0) * (y1 - y0);
}

function measure(
  { bytes, width, height }: { bytes: Uint8Array; width: number; height: number },
  bounds: LookRegion,
  scratch: Float64Array,
): LookRegionData {
  const [x0, y0, x1, y1] = bounds;
  const pixels = area(bounds);
  const values = scratch.subarray(0, pixels);
  const row = width * 4;
  let red = 0,
    green = 0,
    blue = 0,
    sumY = 0,
    sumC = 0,
    residual = 0,
    interior = 0,
    cursor = 0;
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const i = y * row + x * 4;
      const r = linear[bytes[i] as number] as number;
      const g = linear[bytes[i + 1] as number] as number;
      const b = linear[bytes[i + 2] as number] as number;
      red += r;
      green += g;
      blue += b;
      const luminance = luma(r, g, b);
      sumY += luminance;
      values[cursor++] = luminance;
      sumC += chroma(r, g, b);
      // Neighbours are in the same PNG, including those outside the selected rectangle.
      if (x > 0 && y > 0 && x + 1 < width && y + 1 < height) {
        const adjacent =
          encodedY(bytes, i - 4) +
          encodedY(bytes, i + 4) +
          encodedY(bytes, i - row) +
          encodedY(bytes, i + row);
        residual += Math.abs(encodedY(bytes, i) - 0.25 * adjacent);
        interior++;
      }
    }
  }
  values.sort();
  const p10Y = values[Math.floor((pixels - 1) * 0.1)] as number;
  const p90Y = values[Math.floor((pixels - 1) * 0.9)] as number;
  return {
    bounds,
    pixels,
    meanLinearRgb: [red / pixels, green / pixels, blue / pixels],
    meanY: sumY / pixels,
    p10Y,
    p90Y,
    contrast: p90Y + p10Y === 0 ? null : (p90Y - p10Y) / (p90Y + p10Y),
    meanOklabChroma: sumC / pixels,
    meanAbsLumaResidual8: interior === 0 ? null : residual / interior,
  };
}

/** One decode of the exact captured bytes, one reusable luminance buffer per view. */
export function measurePngRegions(
  png: Uint8Array,
  regions: readonly LookRegion[],
): LookRegionData[] {
  const decoded = parseImage(png, 'image/png', { mipmap: false });
  if (!decoded.ok) throw decoded.error;
  const scratch = new Float64Array(Math.max(...regions.map(area)));
  return regions.map((bounds) => measure(decoded.value, bounds, scratch));
}
