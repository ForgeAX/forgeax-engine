import { describe, expect, it } from 'vitest';
import type { CloudRgb } from '../../contracts';
import {
  CLOUD_UNTRACED_DEPTH_METERS,
  type CloudRay,
  type CloudTraceClip,
  cloudShellInterval,
} from '../../lighting/shadow';
import {
  cloudSampleBudget,
  cloudShadowMapSize,
  cloudShouldStop,
  cloudViewSampling,
} from '../policy';

const planetRadiusMeters = 6_360_000;
const shell = { planetRadiusMeters, bottomMeters: 5_000, thicknessMeters: 10_000 };
const eyeHeightMeters = 0.5;
const ray = (direction: CloudRgb, heightMeters = eyeHeightMeters): CloudRay => ({
  cameraRelativeToPlanetMeters: [0, planetRadiusMeters + heightMeters, 0],
  direction,
});
const clip: CloudTraceClip = {
  tracingStartMaxDistanceMeters: 350_000,
  tracingMaxDistanceMeters: 50_000,
  tracingMaxDistanceMode: 'from-layer-entry',
  tracingStartDistanceFromCameraMeters: 0,
  sceneDistanceMeters: CLOUD_UNTRACED_DEPTH_METERS,
};

describe('meter-scale spherical shell', () => {
  it('finds radial and horizon distances without confusing thickness and altitude', () => {
    expect(cloudShellInterval(ray([0, 1, 0]), shell, clip)).toEqual({
      entryMeters: 4999.5,
      exitMeters: 14999.5,
    });
    const horizon = cloudShellInterval(ray([1, 0, 0]), shell, clip);
    const expected = Math.sqrt((planetRadiusMeters + 5000) ** 2 - (planetRadiusMeters + 0.5) ** 2);
    expect(horizon?.entryMeters).toBeCloseTo(expected, 8);
    expect(horizon?.exitMeters).toBeCloseTo(expected + 50_000, 8);
    expect(cloudShellInterval(ray([1, 0, 0], 15000), shell, clip)).toBeUndefined();
    expect(cloudShellInterval(ray([1, 0, 0], 16000), shell, clip)).toBeUndefined();
  });

  it('rejects through-planet and fully occluded rays but keeps a clipped segment', () => {
    expect(cloudShellInterval(ray([0, -1, 0]), shell, clip)).toBeUndefined();
    expect(cloudShellInterval(ray([0, -1, 0], 0), shell, clip)).toBeUndefined();
    expect(
      cloudShellInterval(ray([0, 1, 0]), shell, { ...clip, sceneDistanceMeters: 4000 }),
    ).toBeUndefined();
    expect(
      cloudShellInterval(ray([0, 1, 0]), shell, { ...clip, sceneDistanceMeters: 6000 }),
    ).toEqual({ entryMeters: 4999.5, exitMeters: 6000 });
    expect(cloudShellInterval(ray([0, -1, 0], 20000), shell, clip)).toEqual({
      entryMeters: 5000,
      exitMeters: 15000,
    });
  });

  it('distinguishes near exclusion, entry rejection, and both trace origins', () => {
    const up = ray([0, 1, 0]);
    expect(
      cloudShellInterval(up, shell, { ...clip, tracingStartMaxDistanceMeters: 4999 }),
    ).toBeUndefined();
    const limited = {
      ...clip,
      tracingMaxDistanceMeters: 7000,
      tracingStartDistanceFromCameraMeters: 6000,
    };
    expect(cloudShellInterval(up, shell, limited)).toEqual({
      entryMeters: 6000,
      exitMeters: 11999.5,
    });
    expect(
      cloudShellInterval(up, shell, { ...limited, tracingMaxDistanceMode: 'from-camera' }),
    ).toEqual({ entryMeters: 6000, exitMeters: 7000 });
  });
});

describe('cloud ray sampling policy', () => {
  it('preserves distinct budgets, device caps, and pre-clamp step lengths', () => {
    const budget = { scale: 1, rendererCap: 128, deviceCap: 128 };
    expect(cloudSampleBudget('view', budget)).toBe(96);
    expect(cloudSampleBudget('sun', budget)).toBe(10);
    expect(cloudSampleBudget('shadowMap', budget)).toBe(16);
    expect(cloudSampleBudget('shadowMap', { ...budget, scale: 0 })).toBe(4);
    expect(cloudSampleBudget('view', { ...budget, rendererCap: 40, deviceCap: 24 })).toBe(24);
    expect(cloudShadowMapSize(10000, 4, 1024, 512)).toBe(512);
    expect(cloudShadowMapSize(0, 1, 1024, 512)).toBe(0);
    expect(cloudViewSampling(25000, 2, 96, 50000, 8)).toEqual({
      evaluatedCount: 48,
      count: 8,
      stepMeters: 25000 / 48,
    });
    expect(cloudShouldStop(0.01, 0.001, 0.02, 0.03)).toBe(true);
    expect(cloudShouldStop(0.01, 0.001, 0.02, 0.02)).toBe(false);
    expect(cloudShouldStop(0, 0, 0, 0)).toBe(false);
  });
});
