import { describe, expect, it } from 'vitest';
import type { ColorImage } from '../tools/image-metrics';
import { foregroundMask } from '../tools/visual-mask';

/** A dark body with a detached dark part on a dark backdrop: only alpha can tell them apart. */
function scene(): { image: ColorImage; alpha: Uint8Array } {
  const [width, height] = [64, 64];
  const rgb = new Float32Array(width * height * 3).fill(0.12);
  const alpha = new Uint8Array(width * height);
  const paint = (x0: number, y0: number, x1: number, y1: number, value: number) => {
    for (let y = y0; y < y1; y++)
      for (let x = x0; x < x1; x++) {
        rgb.fill(value, (y * width + x) * 3, (y * width + x) * 3 + 3);
        alpha[y * width + x] = 255;
      }
  };
  paint(10, 10, 50, 30, 0.5);
  paint(16, 36, 28, 48, 0.13);
  return { image: { width, height, rgb }, alpha };
}

describe('foregroundMask', () => {
  it('keeps every part of an alpha mask, detached and background-colored ones included', () => {
    const { image, alpha } = scene();
    const fg = foregroundMask(image, alpha);
    expect(fg.source).toBe('alpha');
    expect(fg.bbox).toEqual({ x0: 10, y0: 10, x1: 50, y1: 48 });
    expect(Math.round(fg.coverage * 64 * 64)).toBe(40 * 20 + 12 * 12);
  });

  it('keeps only the largest part of a color-keyed mask', () => {
    const { image } = scene();
    const fg = foregroundMask(image);
    expect(fg.source).not.toBe('alpha');
    expect(fg.bbox).toEqual({ x0: 10, y0: 10, x1: 50, y1: 30 });
  });

  it('trusts an alpha mask cropped to a subject that fills its frame', () => {
    const [width, height] = [32, 32];
    const image = { width, height, rgb: new Float32Array(width * height * 3).fill(0.4) };
    const alpha = new Uint8Array(width * height).fill(255);
    alpha[0] = 0;
    const fg = foregroundMask(image, alpha);
    expect(fg.reliable).toBe(true);
    expect(foregroundMask(image).reliable).toBe(false);
  });
});
