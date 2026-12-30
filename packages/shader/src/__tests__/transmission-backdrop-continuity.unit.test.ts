import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  STANDARD_TRANSMISSION_WGSL,
  TRANSMISSION_MIP_DOWNSAMPLE_WGSL,
} from '../kernel/wgsl-slices/physical-transmission.js';

function smoothTransmissionUv(screenUv: number, exitUv: number): number {
  const s = Math.min(Math.max(screenUv, 0), 1);
  const d = exitUv - s;
  const margin = 0.08;
  const room = d > 0 ? 1 - s : s;
  const linearRoom = Math.max(room - margin, 0);
  const softRoom = Math.min(room, margin);
  const absDelta = Math.abs(d);
  const excess = Math.max(absDelta - linearRoom, 0);
  const softExcess =
    (excess * softRoom) / Math.sqrt(Math.max(softRoom * softRoom + excess * excess, 1e-12));
  const smoothMag = Math.min(absDelta, linearRoom) + softExcess;
  const smoothDelta = d >= 0 ? smoothMag : -smoothMag;
  return Math.min(Math.max(s + smoothDelta, 0), 1);
}

describe('sampleStandardTransmissionBackdrop screen-edge continuity', () => {
  it('uses interior-linear refraction with 13-tap Gaussian backdrop mip downsample and single trilinear sampling', () => {
    expect(STANDARD_TRANSMISSION_WGSL).toContain('fn sampleStandardTransmissionBackdrop(');
    expect(STANDARD_TRANSMISSION_WGSL).toContain(
      'fn sampleStandardTransmissionDispersiveAttenuated(',
    );
    expect(STANDARD_TRANSMISSION_WGSL).not.toContain('guardBand');
    expect(STANDARD_TRANSMISSION_WGSL).toContain('let margin = vec2<f32>(0.08);');
    expect(STANDARD_TRANSMISSION_WGSL).toContain(
      'let linearRoom = max(room - margin, vec2<f32>(0.0));',
    );
    expect(STANDARD_TRANSMISSION_WGSL).toContain(
      'let exitClip = mix(startClip, rawExitClip, wFrac);',
    );
    expect(STANDARD_TRANSMISSION_WGSL).toContain(
      'return textureSampleLevel(backdrop, backdropSampler, uv, lod).rgb;',
    );
    expect(STANDARD_TRANSMISSION_WGSL).toContain('let beerR = standardBeerAttenuation(');
    expect(STANDARD_TRANSMISSION_WGSL).toContain('let beerB = standardBeerAttenuation(');
    expect(TRANSMISSION_MIP_DOWNSAMPLE_WGSL).toContain('c * 0.125');
    expect(TRANSMISSION_MIP_DOWNSAMPLE_WGSL).toContain('(d0 + d1 + d2 + d3) * 0.125');
    expect(TRANSMISSION_MIP_DOWNSAMPLE_WGSL).toContain('(o1 + o3 + o4 + o6) * 0.0625');
    expect(TRANSMISSION_MIP_DOWNSAMPLE_WGSL).toContain('(o0 + o2 + o5 + o7) * 0.03125');
  });

  it('keeps standard transmission entry Fresnel aligned with specularColor and preserves smooth specular under translucent GI', () => {
    const transWgsl = readFileSync(
      new URL('../kernel/pipeline-assets/material/standard/transmission.wgsl', import.meta.url),
      'utf8',
    );
    expect(transWgsl).toContain('f0_dielectric_ibl');
    expect(transWgsl).toContain('sampleStandardTransmissionDispersiveAttenuated(');

    const envWgsl = readFileSync(
      new URL(
        '../kernel/pipeline-assets/material/standard/env-lookup-planar-refl.wgsl',
        import.meta.url,
      ),
      'utf8',
    );
    expect(envWgsl).toContain('_dynamic_gi_tr_gi.a * roughness * roughness');
    expect(envWgsl).toContain('_dynamic_gi_tr_gi.a * clearcoat_rough * clearcoat_rough');
    expect(envWgsl).toContain('_sky_vis');
  });

  it('preserves exact unit energy for the 13-tap Gaussian/tent downsample weights', () => {
    const total = 0.125 + 4 * 0.125 + 4 * 0.0625 + 4 * 0.03125;
    expect(total).toBeCloseTo(1, 10);
  });

  it('preserves 100% linear interior refraction and stays strictly monotonic across viewport edges', () => {
    const refractionDelta = 0.11; // reproduces close-up refraction crossing y = 0.98..1.10
    let prev = -1;
    let maxStep = 0;
    for (let i = 0; i <= 1000; i++) {
      const s = i / 1000;
      const uv = smoothTransmissionUv(s, s + refractionDelta);
      expect(Number.isFinite(uv)).toBe(true);
      expect(uv).toBeGreaterThanOrEqual(0);
      expect(uv).toBeLessThanOrEqual(1);
      if (i > 0) {
        expect(uv).toBeGreaterThan(prev);
        maxStep = Math.max(maxStep, uv - prev);
      }
      prev = uv;
    }
    // Smooth derivative: no single 0.001 screen step can jump discontinuously
    expect(maxStep).toBeLessThan(0.002);

    // Interior refraction stays 100% exact linear when staying inside [0.08, 0.92]
    expect(smoothTransmissionUv(0.5, 0.75)).toBeCloseTo(0.75, 10);
    expect(smoothTransmissionUv(0.5, 0.2)).toBeCloseTo(0.2, 10);
    expect(smoothTransmissionUv(0.5, 0.54)).toBeCloseTo(0.54, 10);

    // Exact screen edges stay finite with zero offset
    expect(smoothTransmissionUv(0, -0.2)).toBe(0);
    expect(smoothTransmissionUv(1, 1.2)).toBe(1);
  });
});
