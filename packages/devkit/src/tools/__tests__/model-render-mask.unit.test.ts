import { describe, expect, it } from 'vitest';
import { changedMask } from '../model-render.js';

const px = (...rgb: number[]) => [...rgb, 255];

describe('model render subject mask', () => {
  it('marks pixels that follow the clear color as free and keeps dark surfaces', () => {
    // Clear, a surface as dark as the first clear color, a bright surface, a half-covered edge.
    const first = new Uint8Array([
      ...px(28, 31, 36),
      ...px(28, 31, 36),
      ...px(200, 180, 40),
      ...px(60, 50, 60),
    ]);
    const second = new Uint8Array([
      ...px(230, 26, 230),
      ...px(28, 31, 36),
      ...px(200, 180, 40),
      ...px(120, 48, 118),
    ]);
    expect([...changedMask(first, second)]).toEqual([1, 0, 0, 0]);
  });

  it('counts an edge pixel mostly showing the clear color as free', () => {
    const first = new Uint8Array(px(40, 35, 45));
    const second = new Uint8Array(px(190, 30, 190));
    expect([...changedMask(first, second)]).toEqual([1]);
  });
});
