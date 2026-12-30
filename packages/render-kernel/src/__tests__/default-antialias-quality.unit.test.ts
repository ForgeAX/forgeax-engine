import { describe, expect, it } from 'vitest';
import {
  ANTIALIAS_FXAA,
  ANTIALIAS_INHERIT,
  ANTIALIAS_MSAA,
  ANTIALIAS_MSAA_FXAA,
  ANTIALIAS_NONE,
  ANTIALIAS_SMAA,
  ANTIALIAS_TAA,
  ANTIALIAS_TEMPORAL_UPSCALER,
  applyAmbientOcclusionQuality,
  applyPostProcessQualityBudget,
  CAMERA_EXPOSURE_MODE_AUTO,
  CLOUD_SCALABILITY_TIERS,
  cameraExposureColumns,
  clampAmbientOcclusionIntensity,
  DEFAULT_STANDARD_PROFILE,
  POST_PROCESS_SCALABILITY_TIERS,
  qualityAllowsAmbientOcclusion,
  type RenderQualityGroups,
  type RenderQualityLevel,
  renderProfileForQuality,
  renderProfileForRequirements,
  resolveAmbientOcclusionEffectiveQuality,
  resolveAmbientOcclusionPassCount,
  resolveAmbientOcclusionShaderLevel,
  resolveCameraAntialias,
  resolvePostProcessScalabilityBudgets,
  resolvePostProcessScalabilityTier,
  resolveRenderQualityBudgets,
  validateRenderProfile,
  validateRenderQualityBudgets,
  validateRenderQualityLimits,
} from '../index.js';
import {
  AUTO_EXPOSURE_DEFAULT_BIAS_EV,
  AUTO_EXPOSURE_MIDDLE_GREY,
} from '../pipeline/features/auto-exposure-feature.js';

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
    expect(highFwd.defaultAntialias).toBe(ANTIALIAS_TEMPORAL_UPSCALER);
    expect(highDef.defaultAntialias).toBe(ANTIALIAS_TEMPORAL_UPSCALER);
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

    expect(renderProfileForQuality(deferred, groupsForTier('epic')).defaultAntialias).toBe(
      ANTIALIAS_TEMPORAL_UPSCALER,
    );
    expect(renderProfileForQuality(deferred, groupsForTier('cinematic')).defaultAntialias).toBe(
      ANTIALIAS_TEMPORAL_UPSCALER,
    );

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
    for (const tier of ['cinematic', 'epic', 'high', 'medium', 'low'] as const) {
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
      ANTIALIAS_TEMPORAL_UPSCALER,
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

describe('5-tier PostProcessQuality scalability & unified auto-exposure calibration', () => {
  it('exposes the 13-field 5-tier PostProcessQuality table (tiers 0..4)', () => {
    expect(POST_PROCESS_SCALABILITY_TIERS).toEqual({
      0: {
        tier: 0,
        eyeAdaptationQuality: 2,
        bloomQuality: 4,
        bloomScreenPercentage: 25,
        tonemapperQuality: 0,
        lutSize: 32,
        lutShaper: false,
        lightShaftQuality: 0,
        motionBlurQuality: 0,
        ambientOcclusionLevels: 0,
        ambientOcclusionMaxQuality: 0,
        ambientOcclusionMipLevelFactor: 1.0,
        ambientOcclusionRadiusScale: 1.2,
        gtaoNumAngles: 2,
      },
      1: {
        tier: 1,
        eyeAdaptationQuality: 2,
        bloomQuality: 4,
        bloomScreenPercentage: 35.355,
        tonemapperQuality: 2,
        lutSize: 32,
        lutShaper: false,
        lightShaftQuality: 0,
        motionBlurQuality: 3,
        ambientOcclusionLevels: -1,
        ambientOcclusionMaxQuality: 60,
        ambientOcclusionMipLevelFactor: 1.0,
        ambientOcclusionRadiusScale: 1.5,
        gtaoNumAngles: 2,
      },
      2: {
        tier: 2,
        eyeAdaptationQuality: 2,
        bloomQuality: 5,
        bloomScreenPercentage: 50,
        tonemapperQuality: 5,
        lutSize: 32,
        lutShaper: false,
        lightShaftQuality: 1,
        motionBlurQuality: 3,
        ambientOcclusionLevels: -1,
        ambientOcclusionMaxQuality: 100,
        ambientOcclusionMipLevelFactor: 0.6,
        ambientOcclusionRadiusScale: 1.5,
        gtaoNumAngles: 2,
      },
      3: {
        tier: 3,
        eyeAdaptationQuality: 2,
        bloomQuality: 5,
        bloomScreenPercentage: 50,
        tonemapperQuality: 5,
        lutSize: 32,
        lutShaper: false,
        lightShaftQuality: 1,
        motionBlurQuality: 4,
        ambientOcclusionLevels: -1,
        ambientOcclusionMaxQuality: 100,
        ambientOcclusionMipLevelFactor: 0.4,
        ambientOcclusionRadiusScale: 1.0,
        gtaoNumAngles: 2,
      },
      4: {
        tier: 4,
        eyeAdaptationQuality: 2,
        bloomQuality: 5,
        bloomScreenPercentage: 100,
        tonemapperQuality: 5,
        lutSize: 64,
        lutShaper: true,
        lightShaftQuality: 1,
        motionBlurQuality: 4,
        ambientOcclusionLevels: -1,
        ambientOcclusionMaxQuality: 100,
        ambientOcclusionMipLevelFactor: 0.4,
        ambientOcclusionRadiusScale: 1.0,
        gtaoNumAngles: 4,
      },
    });

    for (const tier of [0, 1, 2, 3, 4] as const) {
      expect(resolvePostProcessScalabilityTier(tier)).toBe(POST_PROCESS_SCALABILITY_TIERS[tier]);
      expect(resolvePostProcessScalabilityTier(tier, 'windows')).toBe(
        POST_PROCESS_SCALABILITY_TIERS[tier],
      );
      expect(resolvePostProcessScalabilityTier(tier, 'macos')).toBe(
        POST_PROCESS_SCALABILITY_TIERS[tier],
      );
      expect(resolvePostProcessScalabilityTier(tier).eyeAdaptationQuality).toBe(2);
    }

    // Mobile platform overlays (AndroidScalability.ini / IOSScalability.ini)
    expect(resolvePostProcessScalabilityTier(0, 'android')).toMatchObject({
      eyeAdaptationQuality: 1,
      bloomQuality: 0,
      tonemapperQuality: 1,
      lightShaftQuality: 0,
      ambientOcclusionLevels: 0,
    });
    expect(resolvePostProcessScalabilityTier(1, 'android')).toMatchObject({
      eyeAdaptationQuality: 1,
      bloomQuality: 1,
      tonemapperQuality: 2,
      lightShaftQuality: 1,
      ambientOcclusionLevels: 0,
    });
    expect(resolvePostProcessScalabilityTier(2, 'android')).toMatchObject({
      eyeAdaptationQuality: 1,
      bloomQuality: 2,
      tonemapperQuality: 3,
      lightShaftQuality: 1,
      ambientOcclusionLevels: 1,
    });
    expect(resolvePostProcessScalabilityTier(3, 'android')).toMatchObject({
      eyeAdaptationQuality: 1,
      bloomQuality: 3,
      tonemapperQuality: 3,
      lightShaftQuality: 1,
      ambientOcclusionLevels: 1,
    });
    // iOS inherits Android mobile delta and overrides LightShaftQuality to 0 at tiers 1 and 2
    expect(resolvePostProcessScalabilityTier(1, 'ios').lightShaftQuality).toBe(0);
    expect(resolvePostProcessScalabilityTier(2, 'ios').lightShaftQuality).toBe(0);
    expect(resolvePostProcessScalabilityTier(3, 'ios').lightShaftQuality).toBe(1);
  });

  it('derives AO scalability ceilings, shader permutations, pass counts, and intensity clamping cleanly', () => {
    const low = resolveRenderQualityBudgets(groupsForTier('low'));
    const medium = resolveRenderQualityBudgets(groupsForTier('medium'));
    const high = resolveRenderQualityBudgets(groupsForTier('high'));
    const mobileHigh = resolveRenderQualityBudgets(groupsForTier('high'), undefined, 'android');

    expect(
      applyAmbientOcclusionQuality(
        { method: 'ssao', quality: 80 },
        low.ambientOcclusion,
        low.postProcess,
      ),
    ).toEqual({
      method: 'ssao',
      quality: 80,
      maxQuality: 0,
      levels: 0,
    });
    expect(
      applyAmbientOcclusionQuality(
        { method: 'ssao', quality: 80 },
        medium.ambientOcclusion,
        medium.postProcess,
      ),
    ).toEqual({
      method: 'ssao',
      quality: 80,
      maxQuality: 60,
    });
    expect(
      applyAmbientOcclusionQuality(
        { method: 'gtao', quality: 80 },
        medium.ambientOcclusion,
        medium.postProcess,
      ),
    ).toEqual({
      method: 'gtao',
      quality: 80,
      maxQuality: 60,
      gtao: { downsample: true },
    });
    expect(
      applyAmbientOcclusionQuality(
        { method: 'ssao', quality: 80 },
        high.ambientOcclusion,
        high.postProcess,
      ),
    ).toEqual({
      method: 'ssao',
      quality: 80,
      maxQuality: 100,
    });
    expect(
      applyAmbientOcclusionQuality(
        { method: 'ssao', quality: 80, levels: 3 },
        mobileHigh.ambientOcclusion,
        mobileHigh.postProcess,
      ),
    ).toEqual({
      method: 'ssao',
      quality: 80,
      maxQuality: 100,
      levels: 1,
    });

    expect(resolveAmbientOcclusionEffectiveQuality(undefined, 100)).toBe(50);
    expect(resolveAmbientOcclusionEffectiveQuality(80, 60)).toBe(60);
    expect(resolveAmbientOcclusionEffectiveQuality(80, 0)).toBe(0);
    expect(resolveAmbientOcclusionEffectiveQuality(20, -75)).toBe(75);

    expect(resolveAmbientOcclusionShaderLevel(0)).toBe(0);
    expect(resolveAmbientOcclusionShaderLevel(25)).toBe(1);
    expect(resolveAmbientOcclusionShaderLevel(50)).toBe(2);
    expect(resolveAmbientOcclusionShaderLevel(60)).toBe(3);
    expect(resolveAmbientOcclusionShaderLevel(80)).toBe(4);

    expect(resolveAmbientOcclusionPassCount(0)).toBe(0);
    expect(resolveAmbientOcclusionPassCount(50, 0)).toBe(0);
    expect(resolveAmbientOcclusionPassCount(25)).toBe(1);
    expect(resolveAmbientOcclusionPassCount(50)).toBe(2);
    expect(resolveAmbientOcclusionPassCount(80)).toBe(3);
    expect(resolveAmbientOcclusionPassCount(80, 2)).toBe(2);
    expect(resolveAmbientOcclusionPassCount(80, undefined, true)).toBe(1);

    expect(clampAmbientOcclusionIntensity(1.25)).toBe(1);
    expect(clampAmbientOcclusionIntensity(-0.2)).toBe(0);
    expect(clampAmbientOcclusionIntensity(0.5)).toBe(0.5);

    const mixed = resolvePostProcessScalabilityBudgets('high', 'low');
    expect(mixed.defaultLocalExposureContrastScale).toBe(0.8);
    expect(mixed.aoMultiBounce).toBe(false);
    expect(mixed.ambientOcclusionMaxQuality).toBe(0);
    expect(mixed.ambientOcclusionLevels).toBe(0);
    expect(mixed.ambientOcclusionRadiusScale).toBe(1.2);
    expect(mixed.bloomQuality).toBe(5);
  });

  it('maps low/medium/high/epic/cinematic 1:1 onto tiers 0..4, separates mobile vs desktop High/Epic, and does not hard-gate LocalExposure', () => {
    const low = resolveRenderQualityBudgets(groupsForTier('low'));
    const medium = resolveRenderQualityBudgets(groupsForTier('medium'));
    const high = resolveRenderQualityBudgets(groupsForTier('high'));
    const epic = resolveRenderQualityBudgets(groupsForTier('epic'));
    const cinematic = resolveRenderQualityBudgets(groupsForTier('cinematic'));

    expect(low.postProcess).toEqual({
      ...POST_PROCESS_SCALABILITY_TIERS[0],
      aoMultiBounce: false,
    });
    expect(medium.postProcess).toEqual({
      ...POST_PROCESS_SCALABILITY_TIERS[1],
      aoMultiBounce: true,
    });
    expect(high.postProcess).toEqual({
      ...POST_PROCESS_SCALABILITY_TIERS[2],
      defaultLocalExposureContrastScale: 0.8,
      aoMultiBounce: true,
    });
    expect(epic.postProcess).toEqual({
      ...POST_PROCESS_SCALABILITY_TIERS[3],
      defaultLocalExposureContrastScale: 0.8,
      aoMultiBounce: true,
    });
    expect(cinematic.postProcess).toEqual({
      ...POST_PROCESS_SCALABILITY_TIERS[4],
      defaultLocalExposureContrastScale: 0.8,
      aoMultiBounce: true,
    });
    expect(cinematic.shadowMapSize).toBe(4096);
    for (const scale of [-0.1, 1.1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(
        validateRenderQualityBudgets({
          ...high,
          postProcess: {
            ...resolvePostProcessScalabilityBudgets('high'),
            defaultLocalExposureContrastScale: scale,
          },
        }),
      ).toMatch(/post-process/);
    }

    expect(qualityAllowsAmbientOcclusion(low)).toBe(false);
    expect(qualityAllowsAmbientOcclusion(medium)).toBe(true);
    expect(qualityAllowsAmbientOcclusion(high)).toBe(true);
    expect(qualityAllowsAmbientOcclusion(epic)).toBe(true);
    expect(qualityAllowsAmbientOcclusion(cinematic)).toBe(true);

    // Mobile High / Epic use platform deltas and never alias PC High / Epic budgets
    const mobileLow = resolveRenderQualityBudgets(groupsForTier('low'), undefined, 'android');
    const mobileMed = resolveRenderQualityBudgets(groupsForTier('medium'), undefined, 'android');
    const mobileHigh = resolveRenderQualityBudgets(groupsForTier('high'), undefined, 'android');
    const mobileEpic = resolveRenderQualityBudgets(groupsForTier('epic'), undefined, 'ios');
    expect(qualityAllowsAmbientOcclusion(mobileLow)).toBe(false);
    expect(qualityAllowsAmbientOcclusion(mobileMed)).toBe(false);
    expect(qualityAllowsAmbientOcclusion(mobileHigh)).toBe(true);
    expect(qualityAllowsAmbientOcclusion(mobileEpic)).toBe(true);
    expect(mobileHigh.shadowCascades).toBe(2);
    expect(mobileEpic.shadowCascades).toBe(3);
    expect(mobileHigh.ambientOcclusion.resolutionScale).toBe(0.5);
    expect(mobileEpic.ambientOcclusion.resolutionScale).toBe(1);
    expect(mobileHigh.postProcess?.ambientOcclusionLevels).toBe(1);
    expect(mobileHigh.postProcess?.bloomQuality).toBe(2);
    expect(mobileEpic.postProcess?.bloomQuality).toBe(3);
    expect(mobileHigh.ssr.resolutionScale).toBe(0.5);
    expect(mobileEpic.ssr.resolutionScale).toBe(0.5);

    const cam = {
      localExposure: { highlightContrastScale: 0.8, shadowContrastScale: 0.8 },
      bloom: { enabled: true, quality: 5, intensity: 0.5 },
    };
    const lowCam = applyPostProcessQualityBudget(cam, low);
    expect(lowCam.localExposure).toBe(cam.localExposure);
    expect(lowCam.bloom?.quality).toBe(4);

    const medCam = applyPostProcessQualityBudget(cam, medium);
    expect(medCam.localExposure).toBe(cam.localExposure);
    expect(medCam.bloom?.quality).toBe(4);

    const highCam = applyPostProcessQualityBudget(cam, high);
    expect(highCam).toBe(cam);

    const mobileLowCam = applyPostProcessQualityBudget(cam, mobileLow);
    expect(mobileLowCam.bloom?.enabled).toBe(false);
    const mobileHighCam = applyPostProcessQualityBudget(cam, mobileHigh);
    expect(mobileHighCam.bloom?.quality).toBe(3);

    for (const b of [
      low,
      medium,
      high,
      epic,
      cinematic,
      mobileLow,
      mobileMed,
      mobileHigh,
      mobileEpic,
    ]) {
      expect(validateRenderQualityBudgets(b)).toBeUndefined();
    }
    expect(resolvePostProcessScalabilityBudgets('high', 'low').aoMultiBounce).toBe(false);
    expect(
      validateRenderQualityBudgets({
        ...high,
        postProcess: {
          ...POST_PROCESS_SCALABILITY_TIERS[3],
          bloomQuality: 9 as never,
          aoMultiBounce: true,
        },
      }),
    ).toMatch(/post-process/);
  });

  it('aligns unified auto-exposure middle grey (0.18) and +1.0 EV default bias in cameraExposureColumns', () => {
    expect(AUTO_EXPOSURE_MIDDLE_GREY).toBe(0.18);
    expect(AUTO_EXPOSURE_DEFAULT_BIAS_EV).toBe(1.0);

    const autoDefault = cameraExposureColumns({
      kind: 'auto',
      fallback: 1,
      minBrightness: -8,
      maxBrightness: 8,
      rates: [3, 1],
    });
    expect(autoDefault.exposureMode).toBe(CAMERA_EXPOSURE_MODE_AUTO);
    expect(autoDefault.compensationEv).toBe(1.0);

    const autoExplicitZero = cameraExposureColumns({
      kind: 'auto',
      fallback: 1,
      compensationEv: 0,
      minBrightness: -8,
      maxBrightness: 8,
      rates: [3, 1],
    });
    expect(autoExplicitZero.exposureMode).toBe(CAMERA_EXPOSURE_MODE_AUTO);
    expect(autoExplicitZero.compensationEv).toBe(0);

    const equalBounds = cameraExposureColumns({
      kind: 'auto',
      fallback: 1,
      minBrightness: 2,
      maxBrightness: 2,
      rates: [3, 1],
    });
    expect(equalBounds.minBrightness).toBe(2);
    expect(equalBounds.maxBrightness).toBe(2);

    expect(() =>
      cameraExposureColumns({
        kind: 'auto',
        fallback: 1,
        minBrightness: 5,
        maxBrightness: -5,
        rates: [3, 1],
      }),
    ).toThrow(/camera-exposure-invalid/);
  });
});

describe('cloud scalability', () => {
  it('uses EffectsQuality rows independently of shading, resolution and shadows', () => {
    expect(
      Object.values(CLOUD_SCALABILITY_TIERS).map((row) => [
        row.enabled,
        row.distanceToMaxSamplesMeters,
      ]),
    ).toEqual([
      [false, 25000],
      [true, 25000],
      [true, 15000],
      [true, 15000],
      [true, 15000],
    ]);
    for (const [volumetrics, cloudTier] of [
      ['low', 0],
      ['medium', 1],
      ['high', 2],
      ['epic', 3],
      ['cinematic', 4],
    ] as const) {
      const groups = { ...groupsForTier('high'), shading: 'low' as const, volumetrics };
      expect(resolveRenderQualityBudgets(groups)).toMatchObject({
        cloudTier,
        cloudSampleScale: 1,
        cloudShadowSamples: 0,
      });
      const limited = resolveRenderQualityBudgets(groups, {
        cloudSampleScale: 0.5,
        cloudShadowSamples: 6,
      });
      expect(limited).toMatchObject({ cloudTier, cloudSampleScale: 0.5, cloudShadowSamples: 6 });
      expect(validateRenderQualityBudgets(limited)).toBeUndefined();
    }
  });
  it('accepts all five source rows and rejects invalid tier data and tier injection via limits', () => {
    const src = resolveRenderQualityBudgets(groupsForTier('high'));
    for (const cloudTier of [0, 1, 2, 3, 4] as const) {
      expect(validateRenderQualityBudgets({ ...src, cloudTier })).toBeUndefined();
    }
    for (const cloudTier of [-1, 0.5, 5, NaN, 'low', null]) {
      expect(validateRenderQualityBudgets({ ...src, cloudTier } as never)).toBeDefined();
    }
    expect(validateRenderQualityLimits({ cloudTier: 1 } as never)).toBeDefined();
  });
});
