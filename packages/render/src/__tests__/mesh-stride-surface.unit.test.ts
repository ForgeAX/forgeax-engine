// Restored from 9f09ae2490~1 & adapted to Wave E ViewUniform 2048B & object row stride contracts
import { VIEW_UNIFORM_BYTES, VIEW_UNIFORM_SLOT_STRIDE } from '@forgeax/engine-render-kernel';
import { describe, expect, it } from 'vitest';

describe('mesh & view dynamic-offset stride surface (Wave E)', () => {
  it('keeps ViewUniform 2048-byte layout aligned to the 256-byte WebGPU dynamic uniform offset stride', () => {
    expect(VIEW_UNIFORM_SLOT_STRIDE).toBe(2048);
    expect(VIEW_UNIFORM_BYTES).toBe(2048);
    expect(VIEW_UNIFORM_SLOT_STRIDE % 256).toBe(0);
  });
});
