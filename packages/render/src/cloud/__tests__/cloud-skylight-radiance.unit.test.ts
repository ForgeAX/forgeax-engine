import { describe, expect, it } from 'vitest';
import { resolveCloudSkyRadiance } from '../syncer/host-driver';

describe('resolveCloudSkyRadiance (UE 5.9 GetSkySHDiffuseSimple alignment)', () => {
  it('reads isotropic SH DC radiance scaled by cube tint and intensity when Skylight equirect SH is bound', () => {
    const sh = new Float32Array(28);
    sh[3] = 0.08;
    sh[7] = 0.12;
    sh[11] = 0.24;
    const out = resolveCloudSkyRadiance(
      { envSkySh: sh, envCubeIntensity: 0.5, envCubeTint: [0.9, 1.0, 1.1] },
      { skyColor: [1, 1, 1], groundColor: [0.5, 0.5, 0.5], intensity: 1 },
    );
    expect(out?.[0]).toBeCloseTo(0.08 * 0.9 * 0.5, 6);
    expect(out?.[1]).toBeCloseTo(0.12 * 1.0 * 0.5, 6);
    expect(out?.[2]).toBeCloseTo(0.24 * 1.1 * 0.5, 6);
  });

  it('cancels zonal L2 (c3 * L6) in sh[3,7,11] using sh[14,18,22] / 3 for horizon-lit blue-hour equirects', () => {
    // Horizon-concentrated twilight glow along +-Z yields positive c3*L6 > c0*L0 so raw sh[3] < 0.
    // Rotation-invariant L0 DC is sh[c*4+3] + sh[(3+c)*4+2] / 3 = c0*L0.
    const sh = new Float32Array(28);
    sh[3] = 0.12 - 0.22; // -0.10
    sh[7] = 0.18 - 0.25; // -0.07
    sh[11] = 0.36 - 0.15; // +0.21
    sh[14] = 3 * 0.22;
    sh[18] = 3 * 0.25;
    sh[22] = 3 * 0.15;
    const out = resolveCloudSkyRadiance(
      {
        envSkySh: sh,
        envCubeSource: 'specified-equirect',
        envCubeIntensity: 1.85,
      },
      { skyColor: [0, 0, 0], intensity: 0 },
    );
    expect(out?.[0]).toBeCloseTo(0.12 * 1.85, 6);
    expect(out?.[1]).toBeCloseTo(0.18 * 1.85, 6);
    expect(out?.[2]).toBeCloseTo(0.36 * 1.85, 6);
  });

  it('adds additive ambientIrradiance / PI decoded onto skylight for specified-equirect Skylight', () => {
    const sh = new Float32Array(28);
    sh[3] = 0.1;
    sh[7] = 0.2;
    sh[11] = 0.3;
    const out = resolveCloudSkyRadiance(
      {
        envSkySh: sh,
        envCubeSource: 'specified-equirect',
        envCubeIntensity: 1.5,
      },
      { skyColor: [0.05, 0.06, 0.07], groundColor: [0.05, 0.06, 0.07], intensity: 1 },
    );
    expect(out?.[0]).toBeCloseTo(0.1 * 1.5 + 0.05, 6);
    expect(out?.[1]).toBeCloseTo(0.2 * 1.5 + 0.06, 6);
    expect(out?.[2]).toBeCloseTo(0.3 * 1.5 + 0.07, 6);
  });

  it('clamps negative SH DC ringing to zero', () => {
    const sh = new Float32Array(28);
    sh[3] = -0.02;
    sh[7] = 0.04;
    sh[11] = 0.1;
    const out = resolveCloudSkyRadiance({ envSkySh: sh, envCubeIntensity: 1 }, undefined);
    expect(out?.[0]).toBe(0);
    expect(out?.[1]).toBeCloseTo(0.04, 6);
    expect(out?.[2]).toBeCloseTo(0.1, 6);
  });

  it('falls back to hemisphere Skylight average radiance when no cubemap SH is bound', () => {
    const out = resolveCloudSkyRadiance(undefined, {
      skyColor: [0.2, 0.4, 0.8],
      groundColor: [0.0, 0.1, 0.2],
      intensity: 0.5,
    });
    expect(out?.[0]).toBeCloseTo(0.05, 6);
    expect(out?.[1]).toBeCloseTo(0.125, 6);
    expect(out?.[2]).toBeCloseTo(0.25, 6);
  });

  it('returns undefined when neither cubemap SH nor positive hemisphere Skylight is active', () => {
    expect(
      resolveCloudSkyRadiance(undefined, { skyColor: [1, 1, 1], intensity: 0 }),
    ).toBeUndefined();
    expect(resolveCloudSkyRadiance(undefined, undefined)).toBeUndefined();
  });
});
