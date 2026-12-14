// Restored from 9f09ae2490~1 & adapted to Wave E Tier-0 / Tier-1 @group(1) sparse binding budget
import { buildStandardMaterial4BglWgsl } from '@forgeax/engine-render-kernel';
import { describe, expect, it } from 'vitest';
import { STANDARD_PBR_REQUIRED_SAMPLED_TEXTURES } from '../assembly/device-feature-admission';
import { WEBGPU_MIN_SAMPLED_TEXTURES_PER_SHADER_STAGE } from '../material-sampled-texture-budget';
import { Materials } from '../materials';

describe('opaque Standard material layout & sampled-texture budget (Wave E)', () => {
  it('omits dedicated transmission maps on Tier-0 opaque Standard materials and stays within 16-texture WebGPU floor', () => {
    const tier0 = buildStandardMaterial4BglWgsl({
      pass: 'forward',
      shadingModel: 'default-lit',
      extendedMapSlots: [],
    });
    expect(tier0.tier).toBe(0);
    // Tier-0 uses 5 material textures + <= 8 Tier-0 Group 2 scene textures = 13 <= 16
    expect(tier0.fragmentTextureCount + 8).toBeLessThanOrEqual(
      WEBGPU_MIN_SAMPLED_TEXTURES_PER_SHADER_STAGE,
    );
  });

  it('allocates dedicated transmission & thickness slots in Tier-1 only when authored and checks 21-texture budget', () => {
    const withTrans = buildStandardMaterial4BglWgsl({
      pass: 'forward',
      shadingModel: 'default-lit',
      transmission: 1,
      extendedMapSlots: ['transmissionTexture', 'thicknessTexture'],
    });
    expect(withTrans.tier).toBe(1);
    expect(STANDARD_PBR_REQUIRED_SAMPLED_TEXTURES).toBe(21);
    // No CPU (0,0) pixel hack: WGSL must sample real GPU transmission & thickness textures
    expect(withTrans.wgsl).toContain('t_transmission');
    expect(withTrans.wgsl).toContain('t_thickness');
  });

  it('reuses metallicRoughnessTexture binding when occlusionTexture shares the same texture, UV, and sampler (ORM dedup)', () => {
    const dedup = buildStandardMaterial4BglWgsl({
      pass: 'forward',
      shadingModel: 'default-lit',
      extendedMapSlots: ['clearcoatTexture'],
      standardReusesOcclusionFromMR: true,
    });
    const separate = buildStandardMaterial4BglWgsl({
      pass: 'forward',
      shadingModel: 'default-lit',
      extendedMapSlots: ['clearcoatTexture'],
      standardReusesOcclusionFromMR: false,
    });
    expect(dedup.fragmentTextureCount).toBe(separate.fragmentTextureCount - 1);
  });

  it('rejects Tier-1 material pipeline compilation with structured budget error when exceeding maxSampledTexturesPerShaderStage', () => {
    const mat = Materials.standard({ baseColor: [1, 1, 1, 1] });
    expect(mat.kind).toBe('material');
    expect(() =>
      buildStandardMaterial4BglWgsl({
        pass: 'forward',
        shadingModel: 'clear-coat',
        extendedMapSlots: [
          'metallicTexture',
          'roughnessTexture',
          'alphaTexture',
          'bumpTexture',
          'lightMapTexture',
          'clearcoatTexture',
          'clearcoatRoughnessTexture',
          'clearcoatNormalTexture',
          'sheenColorTexture',
          'sheenRoughnessTexture',
        ],
        maxSampledTexturesPerShaderStage: 16,
        group2SceneTextureCount: 8,
      }),
    ).toThrow(/material-resource-budget-exceeded|budget/i);
  });
});
