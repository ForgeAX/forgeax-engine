// Preserved D38 texture row-stride & zero-tolerance byte-equality invariants
// (migrated from retired apps/dual-impl-spike/scripts/row-stride-utils.mjs).

import { describe, expect, it } from 'vitest';

const WEBGPU_COPY_BYTES_PER_ROW_ALIGNMENT = 256;

function alignedBytesPerRow(width: number, bytesPerPixel: number): number {
  if (!Number.isInteger(width) || width <= 0) {
    throw new Error(`alignedBytesPerRow: width must be positive integer, got ${width}`);
  }
  if (!Number.isInteger(bytesPerPixel) || bytesPerPixel <= 0) {
    throw new Error(
      `alignedBytesPerRow: bytesPerPixel must be positive integer, got ${bytesPerPixel}`,
    );
  }
  const tight = width * bytesPerPixel;
  return (
    Math.ceil(tight / WEBGPU_COPY_BYTES_PER_ROW_ALIGNMENT) * WEBGPU_COPY_BYTES_PER_ROW_ALIGNMENT
  );
}

function padRowStride(
  tight: Uint8Array,
  width: number,
  height: number,
  bpp: number,
): { readonly padded: Uint8Array; readonly bytesPerRow: number } {
  const bytesPerRow = alignedBytesPerRow(width, bpp);
  const tightRow = width * bpp;
  const expected = tightRow * height;
  if (tight.byteLength !== expected) {
    throw new Error(
      `padRowStride: tight length ${tight.byteLength} !== ${expected} (width=${width} * height=${height} * bpp=${bpp})`,
    );
  }
  const padded = new Uint8Array(bytesPerRow * height);
  for (let r = 0; r < height; r++) {
    padded.set(tight.subarray(r * tightRow, (r + 1) * tightRow), r * bytesPerRow);
  }
  return { padded, bytesPerRow };
}

function unpadRowStride(
  padded: Uint8Array,
  width: number,
  height: number,
  bpp: number,
  bytesPerRow: number,
): Uint8Array {
  if (
    !Number.isInteger(bytesPerRow) ||
    bytesPerRow <= 0 ||
    bytesPerRow % WEBGPU_COPY_BYTES_PER_ROW_ALIGNMENT !== 0
  ) {
    throw new Error(
      `unpadRowStride: bytesPerRow ${bytesPerRow} must be positive multiple of ${WEBGPU_COPY_BYTES_PER_ROW_ALIGNMENT}`,
    );
  }
  const tightRow = width * bpp;
  if (bytesPerRow < tightRow) {
    throw new Error(`unpadRowStride: bytesPerRow ${bytesPerRow} < tightRow ${tightRow}`);
  }
  const expectedPadded = bytesPerRow * height;
  if (padded.byteLength < expectedPadded) {
    throw new Error(`unpadRowStride: padded length ${padded.byteLength} < ${expectedPadded}`);
  }
  const out = new Uint8Array(tightRow * height);
  for (let r = 0; r < height; r++) {
    out.set(padded.subarray(r * bytesPerRow, r * bytesPerRow + tightRow), r * tightRow);
  }
  return out;
}

type BytesEqualResult =
  | { readonly equal: true }
  | {
      readonly equal: false;
      readonly reason: 'length-mismatch';
      readonly aLength: number;
      readonly bLength: number;
    }
  | {
      readonly equal: false;
      readonly reason: 'byte-mismatch';
      readonly firstDiffIndex: number;
      readonly a: number;
      readonly b: number;
    };

function bytesEqual(a: Uint8Array, b: Uint8Array): BytesEqualResult {
  if (a.byteLength !== b.byteLength) {
    return {
      equal: false,
      reason: 'length-mismatch',
      aLength: a.byteLength,
      bLength: b.byteLength,
    };
  }
  for (let i = 0; i < a.byteLength; i++) {
    const av = a[i] ?? 0;
    const bv = b[i] ?? 0;
    if (av !== bv) {
      return { equal: false, reason: 'byte-mismatch', firstDiffIndex: i, a: av, b: bv };
    }
  }
  return { equal: true };
}

describe('256-byte row-stride padding and zero-tolerance byte-equality invariants (D38)', () => {
  it('alignedBytesPerRow rounds up to 256-byte multiples and rejects invalid dimensions', () => {
    expect(alignedBytesPerRow(4, 4)).toBe(256);
    expect(alignedBytesPerRow(64, 4)).toBe(256);
    expect(alignedBytesPerRow(65, 4)).toBe(512);
    expect(alignedBytesPerRow(1, 1)).toBe(256);

    expect(() => alignedBytesPerRow(0, 4)).toThrow(/width must be positive/);
    expect(() => alignedBytesPerRow(4, 0)).toThrow(/bytesPerPixel must be positive/);
    expect(() => alignedBytesPerRow(4.5, 4)).toThrow(/width must be positive integer/);
  });

  it('padRowStride & unpadRowStride round-trip 4x4 RGBA8 with zero-filled tails and reject malformed inputs', () => {
    const width = 4;
    const height = 4;
    const bpp = 4;
    const tight = new Uint8Array(width * height * bpp);
    for (let i = 0; i < tight.length; i++) tight[i] = (i * 7 + 3) & 0xff;

    const { padded, bytesPerRow } = padRowStride(tight, width, height, bpp);
    expect(bytesPerRow).toBe(256);
    expect(padded.byteLength).toBe(256 * height);
    for (let r = 0; r < height; r++) {
      for (let col = 0; col < width * bpp; col++) {
        expect(padded[r * bytesPerRow + col]).toBe(tight[r * width * bpp + col]);
      }
      for (let col = width * bpp; col < bytesPerRow; col++) {
        expect(padded[r * bytesPerRow + col]).toBe(0);
      }
    }

    const roundTrip = unpadRowStride(padded, width, height, bpp, bytesPerRow);
    expect(bytesEqual(tight, roundTrip)).toEqual({ equal: true });

    expect(() => padRowStride(new Uint8Array(10), 4, 4, 4)).toThrow(/tight length/);
    expect(() => unpadRowStride(new Uint8Array(400), 4, 4, 4, 100)).toThrow(
      /must be positive multiple/,
    );
    expect(() => unpadRowStride(new Uint8Array(256 * 4), 128, 4, 4, 256)).toThrow(
      /bytesPerRow.*<.*tightRow/,
    );
  });

  it('bytesEqual reports exact first-byte mismatch and length mismatch diagnostics', () => {
    expect(bytesEqual(new Uint8Array([1, 2, 3, 4]), new Uint8Array([1, 2, 3, 4]))).toEqual({
      equal: true,
    });
    expect(bytesEqual(new Uint8Array([1, 2, 3, 4]), new Uint8Array([1, 2, 9, 4]))).toEqual({
      equal: false,
      reason: 'byte-mismatch',
      firstDiffIndex: 2,
      a: 3,
      b: 9,
    });
    expect(bytesEqual(new Uint8Array([1, 2, 3]), new Uint8Array([1, 2]))).toEqual({
      equal: false,
      reason: 'length-mismatch',
      aLength: 3,
      bLength: 2,
    });
  });
});
