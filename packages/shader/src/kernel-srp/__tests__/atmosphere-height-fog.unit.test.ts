import { describe, expect, it } from 'vitest';
import { PIPELINE_WGSL_ASSETS } from '../../kernel/pipeline-wgsl-assets.js';
import { computeAtmosphereHeightFogContribution } from '../atmosphere-height-fog.js';
import { writeFogUniform } from '../shared-shaders.js';
import type { KernelStandardAtmosphereAerialInput } from '../types.js';

const EARTH_AERIAL_BASE: KernelStandardAtmosphereAerialInput = {
  sunDirection: [0.0, 0.08715574, -0.9961947], // ~5 deg sunset elevation
  sunColor: [1.0, 0.92, 0.82],
  sunIntensity: 10.0,
  mieAnisotropy: 0.8,
  planetRadius: 6_360_000,
  atmosphereHeight: 60_000,
  rayleighScattering: [5.802e-6, 13.558e-6, 33.1e-6],
  rayleighScaleHeight: 8000,
  mieScattering: 3.996e-6,
  mieAbsorption: 4.4e-7,
  mieScaleHeight: 1200,
  absorption: [6.5e-7, 1.881e-6, 8.5e-8],
  absorptionPeakHeight: 25_000,
  absorptionHalfWidth: 15_000,
  multipleScattering: 1.0,
  exposureScale: 1.0,
  aerialPerspectiveDistanceScale: 1.0,
};

describe('UE 5.8.1 atmospheric height-fog parity & PCSS sub-texel filtering', () => {
  it('returns zero fog inscattering when atmosphere aerial is absent or disabled', () => {
    expect(computeAtmosphereHeightFogContribution(undefined)).toEqual([0, 0, 0]);
    expect(
      computeAtmosphereHeightFogContribution({
        ...EARTH_AERIAL_BASE,
        aerialPerspectiveDistanceScale: 0,
      }),
    ).toEqual([0, 0, 0]);
  });

  it('produces physically warmer sunset fog and brighter daytime fog with fastMode parity', () => {
    const sunset = computeAtmosphereHeightFogContribution(EARTH_AERIAL_BASE);
    const sunsetFast = computeAtmosphereHeightFogContribution({
      ...EARTH_AERIAL_BASE,
      fastMode: true,
    });
    const midday = computeAtmosphereHeightFogContribution({
      ...EARTH_AERIAL_BASE,
      sunDirection: [0.0, Math.SQRT1_2, -Math.SQRT1_2],
    });
    expect(sunset[0]).toBeGreaterThan(0);
    expect(sunset[1]).toBeGreaterThan(0);
    expect(sunset[2]).toBeGreaterThan(0);
    // AP storage precision must not select a different height-fog light source.
    expect(sunsetFast).toEqual(sunset);
    expect(
      computeAtmosphereHeightFogContribution({
        ...EARTH_AERIAL_BASE,
        skyAtmosphereAffectsHeightFog: false,
      }),
    ).toEqual([0, 0, 0]);
    // Midday sun produces cool sky-blue atmospheric height-fog (B > R) matching UE 5.9 HeightFogCommon.ush
    // (GetViewDistanceSkyLightColor only, never an isotropic warm direct-sun term), and stronger blue than sunset.
    expect(midday[2]).toBeGreaterThan(sunset[2]);
    expect(midday[2]).toBeGreaterThan(midday[0]);
    // Repeated identical input hits cache cleanly.
    expect(computeAtmosphereHeightFogContribution(EARTH_AERIAL_BASE)).toEqual(sunset);

    // UE 5.9 HeightFogCommon.ush: writeFogUniform must add atmospheric height-fog inscattering
    // across all active fog modes (`exp`, `exp2`, `linear`) and keep `none` untouched.
    for (const mode of ['exp', 'exp2', 'linear'] as const) {
      const out = new Float32Array(12);
      writeFogUniform(
        out,
        0,
        { mode, color: [0, 0, 0], density: 0.002, maxOpacity: 0.65 },
        undefined,
        EARTH_AERIAL_BASE,
      );
      expect(out[0]).toBeCloseTo(sunset[0], 5);
      expect(out[1]).toBeCloseTo(sunset[1], 5);
      expect(out[2]).toBeCloseTo(sunset[2], 5);
    }
    const disabledOut = new Float32Array(12);
    writeFogUniform(
      disabledOut,
      0,
      { mode: 'none', color: [0, 0, 0], density: 0.002, maxOpacity: 0.65 },
      undefined,
      EARTH_AERIAL_BASE,
    );
    expect([disabledOut[0], disabledOut[1], disabledOut[2]]).toEqual([0, 0, 0]);
  });

  it('uses per-pixel IGN rotation and continuous bilinear plane-compare in all kernel PCSS paths', () => {
    const rawCsm = PIPELINE_WGSL_ASSETS['lighting/ltc-planar/raw-csm-helpers'];
    expect(rawCsm).not.toContain('let base_texel = vec2<i32>(floor(origin_px))');
    expect(rawCsm).toContain(
      'shadow_sample_compare_2d_array(t_shadow_csm, tap_uv, layer, tap_ref)',
    );
    expect(rawCsm).toContain('pixel_xy: vec2<f32>');

    for (const key of [
      'pbr/shared/shadow-dir-point-compare',
      'lighting/ltc-planar/fb-calc-receiver-plane-gradient',
    ] as const) {
      const wgsl = PIPELINE_WGSL_ASSETS[key];
      expect(wgsl).not.toContain('let base_texel = vec2<i32>(floor(origin_px))');
      expect(wgsl).toContain('let phase_p = fract(tap_pos)');
      expect(wgsl).toContain('pixel_xy: vec2<f32>');
    }
  });
});
