import { kelvinToLinearRgb } from '@forgeax/engine-types';
import { describe, expect, it } from 'vitest';
import {
  buildDirectionalLightKernelInput,
  buildPointLightKernelInput,
  buildSpotLightKernelInput,
  resolveLightLinearColor,
} from '../index.js';

const IDENTITY_MAT = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 2, 0, 1]);

describe('UE 5.9 light color temperature contract', () => {
  it('preserves linear color unchanged when useTemperature is false or omitted', () => {
    expect(resolveLightLinearColor([0.8, 0.5, 0.2], false, 2400)).toEqual([0.8, 0.5, 0.2]);
    expect(resolveLightLinearColor([0.8, 0.5, 0.2], undefined, undefined)).toEqual([0.8, 0.5, 0.2]);
  });

  it('multiplies linear color by UE 5.9 Planckian temperature tint across directional, point, and spot lights', () => {
    const k2400 = kelvinToLinearRgb(2400);
    const dl = buildDirectionalLightKernelInput(1, {
      direction: [0, -1, 0],
      color: [1, 1, 1],
      useTemperature: true,
      temperature: 2400,
    });
    expect(dl.color).toEqual(k2400);

    const pl = buildPointLightKernelInput(2, IDENTITY_MAT, {
      color: [0.5, 1.0, 1.0],
      useTemperature: true,
      temperature: 2400,
      intensity: 10,
      range: 8,
    });
    expect(pl.color?.[0]).toBeCloseTo(0.5 * k2400[0], 6);
    expect(pl.color?.[1]).toBeCloseTo(k2400[1], 6);
    expect(pl.color?.[2]).toBeCloseTo(k2400[2], 6);

    const sl = buildSpotLightKernelInput(3, IDENTITY_MAT, {
      color: [1, 1, 1],
      useTemperature: true,
      temperature: 9000,
    });
    const k9000 = kelvinToLinearRgb(9000);
    expect(sl.color).toEqual(k9000);
    expect(k9000[2]).toBeGreaterThan(k9000[0]);
  });
});
