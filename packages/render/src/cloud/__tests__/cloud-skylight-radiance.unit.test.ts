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
