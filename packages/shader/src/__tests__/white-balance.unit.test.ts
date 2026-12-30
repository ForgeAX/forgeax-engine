import { describe, expect, it } from 'vitest';
import { writeWhiteBalanceRows } from '../kernel-frame/output-effects.js';

function applyWhiteBalance(
  temperature: number,
  tint: number,
  rgb: readonly [number, number, number],
): [number, number, number] {
  const mat = new Float32Array(12);
  writeWhiteBalanceRows(mat, 0, temperature, tint);
  return [
    (mat[0] ?? 0) * rgb[0] + (mat[1] ?? 0) * rgb[1] + (mat[2] ?? 0) * rgb[2],
    (mat[4] ?? 0) * rgb[0] + (mat[5] ?? 0) * rgb[1] + (mat[6] ?? 0) * rgb[2],
    (mat[8] ?? 0) * rgb[0] + (mat[9] ?? 0) * rgb[1] + (mat[10] ?? 0) * rgb[2],
  ];
}

function referenceDaylightXy(temp: number): [number, number] {
  const corrected = temp * (1.4388 / 1.438);
  const inv = 1 / corrected;
  const x =
    corrected <= 7000
      ? 0.244063 + (0.09911e3 + (2.9678e6 - 4.607e9 * inv) * inv) * inv
      : 0.23704 + (0.24748e3 + (1.9018e6 - 2.0064e9 * inv) * inv) * inv;
  return [x, -3 * x * x + 2.87 * x - 0.275];
}

function referenceChromaticAdaptation(
  srcX: number,
  srcY: number,
  dstX: number,
  dstY: number,
): number[] {
  const cone = [0.8951, 0.2664, -0.1614, -0.7502, 1.7135, 0.0367, 0.0389, -0.0685, 1.0296];
  const invCone = [
    0.9869929, -0.1470543, 0.1599627, 0.4323053, 0.5183603, 0.0492912, -0.0085287, 0.0400428,
    0.9684867,
  ];
  const rgbToXyz = [
    0.4124564, 0.3575761, 0.1804375, 0.2126729, 0.7151522, 0.072175, 0.0193339, 0.119192, 0.9503041,
  ];
  const xyzToRgb = [
    3.2404548, -1.5371389, -0.4985315, -0.9692664, 1.8760109, 0.0415561, 0.0556434, -0.2040259,
    1.0572252,
  ];
  const mulVec = (m: number[], v: [number, number, number]): [number, number, number] => [
    (m[0] ?? 0) * v[0] + (m[1] ?? 0) * v[1] + (m[2] ?? 0) * v[2],
    (m[3] ?? 0) * v[0] + (m[4] ?? 0) * v[1] + (m[5] ?? 0) * v[2],
    (m[6] ?? 0) * v[0] + (m[7] ?? 0) * v[1] + (m[8] ?? 0) * v[2],
  ];
  const mulMat = (a: number[], b: number[]): number[] => {
    const out = new Array<number>(9).fill(0);
    for (let r = 0; r < 3; r++) {
      for (let c = 0; c < 3; c++) {
        out[r * 3 + c] =
          (a[r * 3] ?? 0) * (b[c] ?? 0) +
          (a[r * 3 + 1] ?? 0) * (b[3 + c] ?? 0) +
          (a[r * 3 + 2] ?? 0) * (b[6 + c] ?? 0);
      }
    }
    return out;
  };
  const srcLms = mulVec(cone, [srcX / srcY, 1, (1 - srcX - srcY) / srcY]);
  const dstLms = mulVec(cone, [dstX / dstY, 1, (1 - dstX - dstY) / dstY]);
  const diag = [
    dstLms[0] / srcLms[0],
    0,
    0,
    0,
    dstLms[1] / srcLms[1],
    0,
    0,
    0,
    dstLms[2] / srcLms[2],
  ];
  return mulMat(xyzToRgb, mulMat(invCone, mulMat(diag, mulMat(cone, rgbToXyz))));
}

describe('white balance (daylight locus + isothermal normal tint)', () => {
  it('preserves exact identity at neutral 6500 K and 0 tint', () => {
    const mat = new Float32Array(12);
    writeWhiteBalanceRows(mat, 0, 6500, 0);
    expect(Array.from(mat)).toEqual([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0]);
    expect(applyWhiteBalance(6500, 0, [1, 1, 1])).toEqual([1, 1, 1]);
    expect(applyWhiteBalance(6500, 0, [0.3, 0.5, 0.9])).toEqual([0.3, 0.5, 0.9]);
  });

  it('matches CIE Daylight Locus above 4000 K and shifts opposite ways for warm/cool temps', () => {
    const [srcX, srcY] = referenceDaylightXy(5000);
    const ref = referenceChromaticAdaptation(srcX, srcY, 0.3127, 0.329);
    const mat = new Float32Array(12);
    writeWhiteBalanceRows(mat, 0, 5000, 0);
    for (let r = 0; r < 3; r++) {
      for (let c = 0; c < 3; c++) {
        expect(mat[r * 4 + c]).toBeCloseTo(ref[r * 3 + c] ?? 0, 5);
      }
    }

    // Lower WhiteTemp treats warm tungsten as white, cooling neutral gray (blue > red).
    const coolCorrection = applyWhiteBalance(3500, 0, [1, 1, 1]);
    expect(coolCorrection[2]).toBeGreaterThan(coolCorrection[0]);

    // Higher WhiteTemp treats cool daylight/shade as white, warming neutral gray (red > blue).
    const warmCorrection = applyWhiteBalance(9500, 0, [1, 1, 1]);
    expect(warmCorrection[0]).toBeGreaterThan(warmCorrection[2]);
  });

  it('shifts green and magenta oppositely along the +/-0.05 isothermal normal', () => {
    const pos = applyWhiteBalance(6500, 0.5, [1, 1, 1]);
    const neg = applyWhiteBalance(6500, -0.5, [1, 1, 1]);
    const posGreenRatio = pos[1] / ((pos[0] + pos[2]) * 0.5);
    const negGreenRatio = neg[1] / ((neg[0] + neg[2]) * 0.5);
    expect(posGreenRatio).not.toBeCloseTo(1, 2);
    expect(negGreenRatio).not.toBeCloseTo(1, 2);
    expect(Math.sign(posGreenRatio - 1)).toBe(-Math.sign(negGreenRatio - 1));
  });

  it('stays strictly finite without NaN or Infinity across extreme temperatures and tints', () => {
    const temps = [
      1000,
      1500,
      2000,
      3999,
      4000,
      4001,
      5500,
      6500,
      7000,
      7001,
      10000,
      15000,
      40000,
      100,
      100000,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
    ];
    const tints = [-2, -1, -0.5, 0, 0.5, 1, 2, Number.NaN, Number.POSITIVE_INFINITY];
    const mat = new Float32Array(12);
    for (const t of temps) {
      for (const tint of tints) {
        writeWhiteBalanceRows(mat, 0, t, tint);
        for (let i = 0; i < 12; i++) {
          expect(Number.isFinite(mat[i]), `temp=${t} tint=${tint} i=${i}`).toBe(true);
        }
        expect(mat[3]).toBe(0);
        expect(mat[7]).toBe(0);
        expect(mat[11]).toBe(0);
      }
    }
  });
});
