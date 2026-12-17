// @ts-nocheck — remaining legacy assertions are migrated separately.
// biome-ignore-all lint/complexity/noUselessLoneBlockStatements: source test block isolation
import { numMipLevels } from '@forgeax/engine-types';
import { describe, expect, it } from 'vitest';

{
  // --- from mipmap-formula.test.ts ---
  describe('T-M3-01 (b) numMipLevels formula floor(log2(max(w,h))) + 1', () => {
    it('1x1 -> 1 mip level', () => {
      expect(numMipLevels({ width: 1, height: 1 })).toBe(1);
    });

    it('2x2 -> 2 mip levels', () => {
      expect(numMipLevels({ width: 2, height: 2 })).toBe(2);
    });

    it('4x4 -> 3 mip levels', () => {
      expect(numMipLevels({ width: 4, height: 4 })).toBe(3);
    });

    it('256x256 -> 9 mip levels (log2 256 = 8 + 1)', () => {
      expect(numMipLevels({ width: 256, height: 256 })).toBe(9);
    });

    it('1024x512 -> 11 mip levels (max dimension drives count)', () => {
      expect(numMipLevels({ width: 1024, height: 512 })).toBe(11);
    });

    it('non-power-of-2 (300x200) -> floor(log2(300)) + 1 = 9', () => {
      expect(numMipLevels({ width: 300, height: 200 })).toBe(9);
    });

    it('non-square 17x5 -> floor(log2(17)) + 1 = 5', () => {
      expect(numMipLevels({ width: 17, height: 5 })).toBe(5);
    });
  });
}
