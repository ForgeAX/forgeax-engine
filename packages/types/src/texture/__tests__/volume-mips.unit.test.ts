import { expect, it } from 'vitest';
import { deriveTextureLayout } from '../layout.js';

it('packs 3D BC3 slices in mip-major order including sub-block tails', () => {
  const shape = { viewDimension: '3d', extent: { width: 8, height: 8, depth: 4 } } as const;
  const input = {
    shape,
    format: 'bc3-rgba-unorm',
    mips: { kind: 'packed', levelCount: 4 },
  } as const;
  const layout = deriveTextureLayout({ ...input, actualByteLength: 320 }).unwrap();
  expect(
    layout.levels.map(({ byteOffset, byteLength, imagesPerMip }) => [
      byteOffset,
      byteLength,
      imagesPerMip,
    ]),
  ).toEqual([
    [0, 256, 4],
    [256, 32, 2],
    [288, 16, 1],
    [304, 16, 1],
  ]);
  expect(deriveTextureLayout({ ...input, actualByteLength: 319 }).ok).toBe(false);
  expect(deriveTextureLayout({ ...input, mips: { kind: 'packed', levelCount: 5 } }).ok).toBe(false);
  expect(deriveTextureLayout({ ...input, format: 'bc1-rgba-unorm' }).ok).toBe(false);
});

it('retains all seven uncompressed 64-cubed levels and their true depths', () => {
  const chain = deriveTextureLayout({
    shape: { viewDimension: '3d', extent: { width: 64, height: 64, depth: 64 } },
    format: 'rgba8unorm-srgb',
    mips: { kind: 'packed', levelCount: 7 },
    actualByteLength: 1198372,
  }).unwrap();
  expect(chain.levels.map((m) => m.imagesPerMip)).toEqual([64, 32, 16, 8, 4, 2, 1]);
});
