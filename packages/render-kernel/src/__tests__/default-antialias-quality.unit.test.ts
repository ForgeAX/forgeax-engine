import { describe, expect, it } from 'vitest';
import {
  ANTIALIAS_FXAA,
  ANTIALIAS_INHERIT,
  ANTIALIAS_MSAA,
  ANTIALIAS_MSAA_FXAA,
  ANTIALIAS_NONE,
  ANTIALIAS_SMAA,
  ANTIALIAS_TAA,
  ANTIALIAS_TSR,
  DEFAULT_STANDARD_PROFILE,
  type RenderQualityGroups,
  type RenderQualityLevel,
  renderProfileForQuality,
  renderProfileForRequirements,
  resolveCameraAntialias,
  validateRenderProfile,
} from '../index.js';

function groupsForTier(tier: RenderQualityLevel): RenderQualityGroups {
  return {
    resolution: tier,
    shadows: tier,
    ambientOcclusion: tier,
    reflections: tier,
    globalIllumination: tier === 'low' ? 'off' : tier,
    volumetrics: tier,
    textures: tier,
    shading: tier,
  };
}

describe('tier-driven default antialiasing (ANTIALIAS_INHERIT)', () => {
  it('resolves tier defaults across high, medium, and low for Forward, Deferred, and directOutput', () => {
    const forward = renderProfileForRequirements({ renderPath: 'forward' });
    const deferred = renderProfileForRequirements({ renderPath: 'deferred' });
    const forwardDirect = renderProfileForRequirements({
      renderPath: 'forward',
      directOutput: true,
    });

    // High tier
    const highFwd = renderProfileForQuality(forward, groupsForTier('high'));
    const highDef = renderProfileForQuality(deferred, groupsForTier('high'));
    const highDirect = renderProfileForQuality(forwardDirect, groupsForTier('high'));
    expect(highFwd.defaultAntialias).toBe(ANTIALIAS_TSR);
    expect(highDef.defaultAntialias).toBe(ANTIALIAS_TSR);
    expect(highDirect.defaultAntialias).toBe(ANTIALIAS_MSAA);

    // Medium tier
    const medFwd = renderProfileForQuality(forward, groupsForTier('medium'));
    const medDef = renderProfileForQuality(deferred, groupsForTier('medium'));
    const medDirect = renderProfileForQuality(forwardDirect, groupsForTier('medium'));
    expect(medFwd.defaultAntialias).toBe(ANTIALIAS_MSAA_FXAA);
    expect(medDef.defaultAntialias).toBe(ANTIALIAS_FXAA);
    expect(medDirect.defaultAntialias).toBe(ANTIALIAS_MSAA);

    // Low tier
    const lowFwd = renderProfileForQuality(forward, groupsForTier('low'));
    const lowDef = renderProfileForQuality(deferred, groupsForTier('low'));
    const lowDirect = renderProfileForQuality(forwardDirect, groupsForTier('low'));
    expect(lowFwd.defaultAntialias).toBe(ANTIALIAS_NONE);
    expect(lowDef.defaultAntialias).toBe(ANTIALIAS_NONE);
    expect(lowDirect.defaultAntialias).toBe(ANTIALIAS_NONE);

    // Every derived profile passes validateRenderProfile
    for (const profile of [
      highFwd,
      highDef,
      highDirect,
      medFwd,
      medDef,
      medDirect,
      lowFwd,
      lowDef,
      lowDirect,
    ]) {
      expect(validateRenderProfile(profile)).toBeUndefined();
    }
  });

  it('preserves explicit author defaultAntialias overrides across all tiers', () => {
    const authored = renderProfileForRequirements({
      renderPath: 'forward',
      defaultAntialias: ANTIALIAS_SMAA,
    });
    expect(validateRenderProfile(authored)).toBeUndefined();
    for (const tier of ['high', 'medium', 'low'] as const) {
      expect(renderProfileForQuality(authored, groupsForTier(tier)).defaultAntialias).toBe(
        ANTIALIAS_SMAA,
      );
    }
  });

  it('validates RenderProfile.defaultAntialias bounds and keeps DEFAULT_STANDARD_PROFILE unset', () => {
    expect(DEFAULT_STANDARD_PROFILE.defaultAntialias).toBeUndefined();
    expect(validateRenderProfile(DEFAULT_STANDARD_PROFILE)).toBeUndefined();
    expect(
      validateRenderProfile({ ...DEFAULT_STANDARD_PROFILE, defaultAntialias: ANTIALIAS_NONE }),
    ).toBeUndefined();
    expect(
      validateRenderProfile({ ...DEFAULT_STANDARD_PROFILE, defaultAntialias: ANTIALIAS_MSAA_FXAA }),
    ).toBeUndefined();
    expect(
      validateRenderProfile({ ...DEFAULT_STANDARD_PROFILE, defaultAntialias: ANTIALIAS_INHERIT }),
    ).toMatch(/defaultAntialias/);
    expect(validateRenderProfile({ ...DEFAULT_STANDARD_PROFILE, defaultAntialias: 7 })).toMatch(
      /defaultAntialias/,
    );
    expect(validateRenderProfile({ ...DEFAULT_STANDARD_PROFILE, defaultAntialias: 1.5 })).toMatch(
      /defaultAntialias/,
    );
  });

  it('resolves ANTIALIAS_INHERIT via profile default, falls back to NONE when unset, and honors explicit camera overrides', () => {
    expect(ANTIALIAS_INHERIT).toBe(-1);

    // Bare kernel profile (defaultAntialias === undefined) -> ANTIALIAS_NONE
    expect(
      resolveCameraAntialias(ANTIALIAS_INHERIT, DEFAULT_STANDARD_PROFILE.defaultAntialias),
    ).toBe(ANTIALIAS_NONE);
    expect(resolveCameraAntialias(ANTIALIAS_INHERIT)).toBe(ANTIALIAS_NONE);

    // Quality tier resolution
    const highProfile = renderProfileForQuality(undefined, groupsForTier('high'));
    const mediumForward = renderProfileForQuality(
      renderProfileForRequirements({ renderPath: 'forward' }),
      groupsForTier('medium'),
    );
    const mediumDeferred = renderProfileForQuality(
      renderProfileForRequirements({ renderPath: 'deferred' }),
      groupsForTier('medium'),
    );
    const lowProfile = renderProfileForQuality(undefined, groupsForTier('low'));

    expect(resolveCameraAntialias(ANTIALIAS_INHERIT, highProfile.defaultAntialias)).toBe(
      ANTIALIAS_TSR,
    );
    expect(resolveCameraAntialias(ANTIALIAS_INHERIT, mediumForward.defaultAntialias)).toBe(
      ANTIALIAS_MSAA_FXAA,
    );
    expect(resolveCameraAntialias(ANTIALIAS_INHERIT, mediumDeferred.defaultAntialias)).toBe(
      ANTIALIAS_FXAA,
    );
    expect(resolveCameraAntialias(ANTIALIAS_INHERIT, lowProfile.defaultAntialias)).toBe(
      ANTIALIAS_NONE,
    );

    // Explicit Camera.antialias overrides tier default
    expect(resolveCameraAntialias(ANTIALIAS_NONE, highProfile.defaultAntialias)).toBe(
      ANTIALIAS_NONE,
    );
    expect(resolveCameraAntialias(ANTIALIAS_TAA, lowProfile.defaultAntialias)).toBe(ANTIALIAS_TAA);
    expect(resolveCameraAntialias(ANTIALIAS_SMAA, mediumForward.defaultAntialias)).toBe(
      ANTIALIAS_SMAA,
    );
  });
});
