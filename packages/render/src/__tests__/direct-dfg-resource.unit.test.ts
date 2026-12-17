// Restored from 9f09ae2490~1 & adapted to @forgeax/engine-shader directDfgLutBytes + Wave E LUT binding
import { createHash } from 'node:crypto';
import { buildStandardMaterial4BglWgsl } from '@forgeax/engine-render-kernel';
import {
  DIRECT_DFG_LUT_SIZE,
  directDfgLutBytes,
  STANDARD_ENV_BRDF_LUT_WGSL,
} from '@forgeax/engine-shader';
import { describe, expect, it } from 'vitest';
import { Materials } from '../materials';

describe('direct DFG LUT & environment BRDF LUT ownership (Wave E)', () => {
  it('preserves the exact 1024-byte RG16F direct DFG table SHA-256 digest', () => {
    const bytes = directDfgLutBytes();
    expect(bytes.byteLength).toBe(1024);
    expect(DIRECT_DFG_LUT_SIZE).toBe(16);
    expect(createHash('sha256').update(bytes).digest('hex')).toBe(
      [
        'b41ba8e2',
        'bd29fa00',
        '7dfbf034',
        'd4d58b85',
        '3f378062',
        '18384784',
        '6b1f6d22',
        '8f2c7e79',
      ].join(''),
    );
  });

  it('binds DIRECT_DFG_LUT and ENV_BRDF_LUT into Tier-1 @group(1) only when opted in via staticSwitches / directMultiscattering', () => {
    expect(STANDARD_ENV_BRDF_LUT_WGSL.length).toBeGreaterThan(32);
    const analytical = buildStandardMaterial4BglWgsl({
      pass: 'forward',
      shadingModel: 'default-lit',
      directMultiscattering: 'approx',
      environmentBrdfApprox: true,
    });
    expect(analytical.tier).toBe(0);

    const lutBacked = buildStandardMaterial4BglWgsl({
      pass: 'forward',
      shadingModel: 'default-lit',
      directMultiscattering: 'lut',
      environmentBrdfApprox: false,
    });
    expect(lutBacked.tier).toBe(1);
    expect(lutBacked.fragmentTextureCount).toBe(analytical.fragmentTextureCount + 2);
  });

  it('refuses an opted-in LUT material before pipeline creation when total textures exceed the device budget', () => {
    const mat = Materials.standard({
      staticSwitches: { environmentBrdfApprox: false },
      baseColor: [1, 1, 1, 1],
    });
    expect(mat.staticSwitches?.environmentBrdfApprox).toBe(false);
    expect(() =>
      buildStandardMaterial4BglWgsl({
        pass: 'forward',
        shadingModel: 'default-lit',
        directMultiscattering: 'lut',
        environmentBrdfApprox: false,
        extendedMapSlots: [
          'metallicTexture',
          'roughnessTexture',
          'alphaTexture',
          'lightMapTexture',
        ],
        maxSampledTexturesPerShaderStage: 16,
        group2SceneTextureCount: 8,
      }),
    ).toThrow(/material-resource-budget-exceeded|budget/i);
  });
});
