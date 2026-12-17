// Restored from 9f09ae2490~1 & adapted to surviving packages/render & render-kernel buffer usage constants
import {
  GPU_BUF_COPY_DST,
  GPU_BUF_COPY_SRC,
  GPU_BUF_INDEX,
  GPU_BUF_INDIRECT,
  GPU_BUF_STORAGE,
  GPU_BUF_UNIFORM,
  GPU_BUF_VERTEX,
} from '@forgeax/engine-render-kernel';
import { describe, expect, it } from 'vitest';

describe('render buffer usage owner (Wave E)', () => {
  it('keeps canonical WebGPU buffer usage bitflags single-sourced and non-overlapping', () => {
    expect(GPU_BUF_COPY_SRC).toBe(0x0004);
    expect(GPU_BUF_COPY_DST).toBe(0x0008);
    expect(GPU_BUF_INDEX).toBe(0x0010);
    expect(GPU_BUF_VERTEX).toBe(0x0020);
    expect(GPU_BUF_UNIFORM).toBe(0x0040);
    expect(GPU_BUF_STORAGE).toBe(0x0080);
    expect(GPU_BUF_INDIRECT).toBe(0x0100);
  });
});
