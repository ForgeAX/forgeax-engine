import { VARIANT_PERMUTATION_RULES } from '@forgeax/engine-shader';
import { describe, expect, it } from 'vitest';
import type { KernelDeviceCaps } from '../createKernelRenderer';
import { resolveBootMaterialShaderCapValues } from '../kernel-compat-helpers';
import { renderMaterialContext } from '../publication/prepared-mesh-source';

function makeCaps(
  backendKind: 'webgpu' | 'wgpu-webgl2',
  maxSampledTexturesPerShaderStage: number,
): KernelDeviceCaps {
  const storageBuffer = backendKind === 'webgpu';
  return {
    backendKind,
    compute: storageBuffer,
    storageBuffer,
    timestampQuery: false,
    timestampPeriodNanoseconds: null,
    rg11b10ufloatRenderable: storageBuffer,
    limits: { maxSampledTexturesPerShaderStage },
  } as unknown as KernelDeviceCaps;
}

describe('resolveBootMaterialShaderCapValues alignment with variant permutation rules', () => {
  it('stays consistent with VARIANT_PERMUTATION_RULES and renderMaterialContext across all texture limits', () => {
    for (const limit of [16, 19, 20, 21, 22, 23, 24, 27, 28, 32]) {
      const caps = makeCaps('webgpu', limit);
      const defines = resolveBootMaterialShaderCapValues(caps);
      const { materialContext } = renderMaterialContext(
        { backendKind: 'webgpu', storageBuffer: true },
        { maxSampledTexturesPerShaderStage: limit },
      );

      for (const rule of VARIANT_PERMUTATION_RULES) {
        if (!(rule.axis in defines)) continue;
        const allWhenMatch = Object.entries(rule.when).every(
          ([k, expected]) => k in defines && defines[k] === expected,
        );
        if (allWhenMatch) {
          expect(
            defines[rule.axis],
            `limit=${limit} violated rule ${rule.axis}=${rule.value} (${rule.reason})`,
          ).toBe(rule.value);
        }
      }

      if (limit < 21) {
        expect(materialContext?.capability).toBe('storage-buffer-minimum');
        expect(defines.PROJECTOR_AVAILABLE).toBe(false);
        expect(defines.EXTENDED_LIGHTING_AVAILABLE).toBe(false);
        expect(defines.ATMOSPHERE_AVAILABLE).toBe(false);
      } else if (limit < 23) {
        expect(materialContext?.capability).toBe('storage-buffer-projector');
        expect(defines.PROJECTOR_AVAILABLE).toBe(true);
        expect(defines.EXTENDED_LIGHTING_AVAILABLE).toBe(false);
        expect(defines.ATMOSPHERE_AVAILABLE).toBe(false);
      } else if (limit < 24) {
        expect(materialContext?.capability).toBe('storage-buffer');
        expect(defines.PROJECTOR_AVAILABLE).toBe(true);
        expect(defines.EXTENDED_LIGHTING_AVAILABLE).toBe(true);
        expect(defines.ATMOSPHERE_AVAILABLE).toBe(false);
      } else {
        expect(materialContext?.capability).toBe('storage-buffer-atmosphere');
        expect(defines.PROJECTOR_AVAILABLE).toBe(true);
        expect(defines.EXTENDED_LIGHTING_AVAILABLE).toBe(true);
        expect(defines.ATMOSPHERE_AVAILABLE).toBe(true);
      }
    }
  });

  it('disables storage, projector, extended lighting, and atmosphere axes on WebGL2', () => {
    const defines = resolveBootMaterialShaderCapValues(makeCaps('wgpu-webgl2', 16));
    expect(defines.WEBGL2_COMPAT).toBe(true);
    expect(defines.STORAGE_BUFFER_AVAILABLE).toBe(false);
    expect(defines.PROJECTOR_AVAILABLE).toBe(false);
    expect(defines.EXTENDED_LIGHTING_AVAILABLE).toBe(false);
    expect(defines.ATMOSPHERE_AVAILABLE).toBe(false);
  });
});
