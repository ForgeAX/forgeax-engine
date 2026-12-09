import assert from 'node:assert/strict';
import { test } from 'node:test';
import { boxDownsampleRgba8 } from '../resources.mjs';

test('box filter halves each axis and clamps an odd edge', () => {
  // 3 x 2, single channel pattern in R; G,B zero; alpha 255.
  const px = (r) => [r, 0, 0, 255];
  const bytes = Uint8Array.from([
    ...px(0),
    ...px(100),
    ...px(40),
    ...px(200),
    ...px(100),
    ...px(80),
  ]);
  const out = boxDownsampleRgba8(bytes, 3, 2, false);
  assert.deepEqual([out.width, out.height], [1, 1]);
  assert.deepEqual([...out.bytes], [100, 0, 0, 255]);
});

test('sRGB colour is averaged in linear light, alpha linearly', () => {
  const bytes = Uint8Array.from([0, 0, 0, 0, 255, 255, 255, 255, 0, 0, 0, 0, 255, 255, 255, 255]);
  const linear = boxDownsampleRgba8(bytes, 2, 2, false);
  const srgb = boxDownsampleRgba8(bytes, 2, 2, true);
  assert.deepEqual([...linear.bytes], [128, 128, 128, 128]);
  // Half linear intensity encodes to 188 in sRGB.
  assert.deepEqual([...srgb.bytes], [188, 188, 188, 128]);
});
