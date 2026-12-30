import { describe, expect, it } from 'vitest';
import {
  createDistantSkyDirections,
  SKY_CAPTURE_STEPS,
  skyCaptureFace,
  skyCaptureMip,
} from '../features/sky-capture.js';
import { groundSolarTransmittance, resolveAtmosphereSunLightIndex } from '../ground-solar.js';

describe('sky illumination', () => {
  it('matches the post-transmittance solar illuminance of a standard ground view', () => {
    const transmittance = groundSolarTransmittance(
      {
        planetRadius: 6360000,
        atmosphereHeight: 60000,
        rayleighScattering: [5.802e-6, 13.558e-6, 33.1e-6],
        rayleighScaleHeight: 8000,
        mieScattering: 3.996e-6,
        mieAbsorption: 0.444e-6,
        mieScaleHeight: 1200,
        absorption: [0.65e-6, 1.881e-6, 0.085e-6],
        absorptionPeakHeight: 25000,
        absorptionHalfWidth: 15000,
      },
      [0.19585958, 0.70228738, 0.68442053],
    );
    expect(transmittance.map((c) => Math.fround(c * 120000))).toEqual([
      107560.8046875, 94341.3984375, 75229.28125,
    ]);
  });

  it('selects the brightest eligible sun in each independent slot', () => {
    const make = (slot: number, intensity: number) => ({
      id: slot + 1,
      kind: 'directional' as const,
      atmosphereSunLightIndex: slot,
      color: [1, 1, 1] as const,
      intensity,
    });
    const lights = [make(-1, 9999), make(0, 1), make(1, 0.4), make(0, 10), make(0, 10)];
    expect(resolveAtmosphereSunLightIndex(lights)).toBe(3);
    expect(resolveAtmosphereSunLightIndex(lights, undefined, 1)).toBe(2);
    expect(resolveAtmosphereSunLightIndex([make(-1, 1)])).toBe(-1);
  });

  it('stratifies 64 normalized directions with the engine random stream', () => {
    const directions = createDistantSkyDirections();
    expect(directions).toEqual(createDistantSkyDirections());
    for (let i = 0; i < 64; i++) {
      const [x = 0, y = 0, z = 0] = directions.subarray(i * 4, i * 4 + 3);
      expect(Math.hypot(x, y, z)).toBeCloseTo(1, 6);
      expect(Math.floor(4 * (1 - y))).toBe(i % 8);
      const azimuth = Math.atan2(z, x) / (2 * Math.PI);
      expect(Math.floor(((azimuth + 1) % 1) * 8)).toBe(i >> 3);
    }
  });

  it('initializes all faces, then refreshes each face and specular mip once in 16 frames', () => {
    const steps = Array.from({ length: SKY_CAPTURE_STEPS }, (_, i) => i);
    expect(steps).toHaveLength(16);
    for (let face = 0; face < 6; face++) {
      for (const clouds of [false, true]) {
        expect(skyCaptureFace(-1, clouds, face)).toBe(true);
        expect(steps.filter((i) => skyCaptureFace(i, clouds, face))).toEqual([
          Math.floor(face / 2) + (clouds ? 3 : 0),
        ]);
      }
      for (let mip = 0; mip < 8; mip++) {
        expect(skyCaptureMip(-1, mip, face)).toBe(true);
        expect(steps.filter((i) => skyCaptureMip(i, mip, face))).toEqual([
          [7 + Math.floor(face / 2), 10, 11, 12, 13, 13, 14, 14][mip],
        ]);
      }
    }
  });
});
