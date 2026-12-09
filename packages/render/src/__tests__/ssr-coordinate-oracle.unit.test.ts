import { expect, it } from 'vitest';

const SSR_GPU_PROBE_WIDTH = 64;
const SSR_GPU_PROBE_HEIGHT = 32;

function decodeSsrHalf(value: number): number {
  const exponent = (value >> 10) & 31;
  return (
    (value & 0x8000 ? -1 : 1) *
    (exponent === 0
      ? (value & 1023) * 2 ** -24
      : (1 + (value & 1023) / 1024) * 2 ** (exponent - 15))
  );
}

function ssrHitUnweight(words: readonly number[], p: number, half: (value: number) => number) {
  const luma =
    0.2126 * half(words[p] ?? 0) +
    0.7152 * half(words[p + 1] ?? 0) +
    0.0722 * half(words[p + 2] ?? 0);
  return 1 / Math.max(1 - Math.max(0, luma), 2 ** -11);
}

function ssrCoordinateErrors(words: readonly number[], recessedSource = false) {
  const half = decodeSsrHalf;
  const errors: number[] = [];
  for (let y = 0; y < SSR_GPU_PROBE_HEIGHT; y++) {
    for (let x = 0; x < SSR_GPU_PROBE_WIDTH; x++) {
      const p = (y * SSR_GPU_PROBE_WIDTH + x) * 4;
      if (half(words[p + 3] ?? 0) <= 0.2) continue;
      const dx = ((((x + 0.5) / SSR_GPU_PROBE_WIDTH) * 2 - 1) * 2) / Math.sqrt(3);
      const dy = (1 - ((y + 0.5) / SSR_GPU_PROBE_HEIGHT) * 2) / Math.sqrt(3);
      const z = 6 / (1 - dx);
      const wallX = recessedSource && Math.abs(dy * 8) < 0.5 ? 2.12 : 2;
      const targetDepth = z + dx * (wallX - dx * z);
      const u = 0.5 + (wallX * Math.sqrt(3)) / targetDepth / 4;
      const v = 0.5 - (((dy * (6 + wallX)) / targetDepth) * Math.sqrt(3)) / 2;
      if (u < 0.15 || u > 0.85 || v < 0.15 || v > 0.85) continue;
      const px = u * SSR_GPU_PROBE_WIDTH - 0.5;
      const py = v * SSR_GPU_PROBE_HEIGHT - 0.5;
      const fx = px - Math.floor(px);
      const fy = py - Math.floor(py);
      let expectedU = 0;
      let expectedV = 0;
      let coverage = 0;
      for (let sy = 0; sy < 2; sy++) {
        for (let sx = 0; sx < 2; sx++) {
          const su = (Math.floor(px) + sx + 0.5) / SSR_GPU_PROBE_WIDTH;
          const sv = (Math.floor(py) + sy + 0.5) / SSR_GPU_PROBE_HEIGHT;
          const sdx = ((su * 2 - 1) * 2) / Math.sqrt(3);
          const sdy = (1 - sv * 2) / Math.sqrt(3);
          const front = sdx > 0 ? 2 / sdx : 20;
          const sourceWall = recessedSource && Math.abs(sdy * front) < 0.5 ? 2.12 / sdx : front;
          const sourceReceiver = sdx < 1 ? 6 / (1 - sdx) : 20;
          if (sourceWall >= Math.min(sourceReceiver, 20)) continue;
          const weight = (sx ? fx : 1 - fx) * (sy ? fy : 1 - fy);
          expectedU += su * weight;
          expectedV += sv * weight;
          coverage += weight;
        }
      }
      if (coverage <= 0) {
        errors.push(Number.POSITIVE_INFINITY);
        continue;
      }
      const unweight = ssrHitUnweight(words, p, half);
      errors.push(
        Math.max(
          Math.abs(half(words[p] ?? 0) * unweight - expectedU / coverage),
          Math.abs(half(words[p + 1] ?? 0) * unweight - expectedV / coverage),
        ),
      );
    }
  }
  return errors;
}

it('checks continuous mirror-hit UVs and rejects nearest-texel quantization', () => {
  const words = Array<number>(64 * 32 * 4).fill(0);
  const offset = (16 * 64 + 32) * 4;
  words.splice(offset, 4, 14029, 13701, 0, 0x3c00);
  const continuous = ssrCoordinateErrors(words);
  expect(continuous).toHaveLength(1);
  expect(continuous[0]).toBeLessThan(0.0003);

  words.splice(offset, 4, 14051, 13690, 0, 0x3c00);
  expect(ssrCoordinateErrors(words)[0]).toBeGreaterThan(0.007);
});

it('retains partial wall footprints and rejects back-facing receiver contamination', () => {
  const words = Array<number>(64 * 32 * 4).fill(0);
  const offset = (16 * 64 + 38) * 4;
  words.splice(offset, 4, 13973, 13697, 0, 0x3800);
  expect(ssrCoordinateErrors(words)).toHaveLength(1);
  expect(ssrCoordinateErrors(words)[0]).toBeLessThan(0.0003);
  words.splice(offset, 4, 13397, 13195, 0, 0x3800);
  expect(ssrCoordinateErrors(words)[0]).toBeGreaterThan(0.25);
});
