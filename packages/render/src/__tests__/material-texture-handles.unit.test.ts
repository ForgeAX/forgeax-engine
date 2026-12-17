// Restored from 9f09ae2490~1 & adapted to surviving texture-residency + Wave E 22-slot sampler deduplication
import { deduplicateMaterialSlotSamplers } from '@forgeax/engine-render-kernel';
import { describe, expect, it } from 'vitest';

describe('material texture & per-slot sampler deduplication handles (Wave E DTL-P1-4)', () => {
  it('deduplicates identical sampler descriptors across active slots while assigning distinct bindings for distinct wrap/filter/anisotropy', () => {
    const repeatAniso4 = {
      addressModeU: 'repeat' as const,
      addressModeV: 'repeat' as const,
      magFilter: 'linear' as const,
      minFilter: 'linear' as const,
      mipmapFilter: 'linear' as const,
      maxAnisotropy: 4,
    };
    const clampLinear = {
      addressModeU: 'clamp-to-edge' as const,
      addressModeV: 'clamp-to-edge' as const,
      magFilter: 'linear' as const,
      minFilter: 'linear' as const,
      mipmapFilter: 'nearest' as const,
      maxAnisotropy: 1,
    };
    const plan = deduplicateMaterialSlotSamplers([
      { slot: 'baseColorTexture', sampler: repeatAniso4 },
      { slot: 'normalTexture', sampler: repeatAniso4 },
      { slot: 'lightMapTexture', sampler: clampLinear },
      { slot: 'clearcoatNormalTexture', sampler: repeatAniso4 },
    ]);
    expect(plan.uniqueSamplers).toHaveLength(2);
    expect(plan.samplerIndexBySlot.get('baseColorTexture')).toBe(0);
    expect(plan.samplerIndexBySlot.get('normalTexture')).toBe(0);
    expect(plan.samplerIndexBySlot.get('clearcoatNormalTexture')).toBe(0);
    expect(plan.samplerIndexBySlot.get('lightMapTexture')).toBe(1);
  });
});
