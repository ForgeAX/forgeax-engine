// ssao-kernel.test.ts -- M1 / w1: kernel distribution test (TDD red phase).
//
// Asserts:
//  - generateSsaoKernel() returns 64 vec3 samples.
//  - All z >= 0 (tangent-space hemisphere).
//  - Quadratic falloff: first sample magnitude < last sample magnitude.
//  - Same seed produces byte-identical output (deterministic).
//  - generateSsaoNoise() returns 4x4=16 vec3 rotation vectors.
//  - All noise z == 0 (tangent-plane rotation).
//
// AC-03 anchor: kernel length 64 + distribution properties.

import { describe, expect, it } from 'vitest';
import { generateSsaoKernel, generateSsaoNoise } from '../../../render/src/ssao-buffers';

function magnitude(kernel: Float32Array, sample: number): number {
  return Math.hypot(...kernel.subarray(sample * 4, sample * 4 + 3));
}

describe('generateSsaoKernel', () => {
  it('returns 64 vec3 samples with zero alignment padding', () => {
    const kernel = generateSsaoKernel();
    expect(kernel).toHaveLength(64 * 4);
    for (let sample = 0; sample < 64; sample++) expect(kernel[sample * 4 + 3]).toBe(0);
  });

  it('all samples have z >= 0 (tangent-space hemisphere)', () => {
    const kernel = generateSsaoKernel();
    for (let sample = 0; sample < 64; sample++) {
      expect(kernel[sample * 4 + 2]).toBeGreaterThanOrEqual(0);
    }
  });

  it('quadratic falloff: first sample magnitude < last sample magnitude', () => {
    const kernel = generateSsaoKernel();
    expect(magnitude(kernel, 0)).toBeLessThan(magnitude(kernel, 63));
  });

  it('same seed produces byte-identical output', () => {
    const a = generateSsaoKernel(42);
    const b = generateSsaoKernel(42);
    expect(a).toEqual(b);
  });

  it('different seeds produce different output', () => {
    const a = generateSsaoKernel(1);
    const b = generateSsaoKernel(2);
    expect(a).not.toEqual(b);
  });

  it('samples are normalized directions scaled by length <= 1', () => {
    const kernel = generateSsaoKernel();
    for (let sample = 0; sample < 64; sample++) {
      const mag = magnitude(kernel, sample);
      expect(mag).toBeGreaterThan(0);
      expect(mag).toBeLessThanOrEqual(1);
    }
  });
});

describe('generateSsaoNoise', () => {
  it('returns a Float32Array of 64 floats (4*4 rgba32float)', () => {
    const noise = generateSsaoNoise();
    expect(noise).toBeInstanceOf(Float32Array);
    expect(noise).toHaveLength(64);
  });

  it('all noise z-components are 0 (tangent-plane rotation)', () => {
    const noise = generateSsaoNoise();
    for (let i = 0; i < 16; i++) {
      const z = noise[i * 4 + 2];
      expect(z).toBe(0);
      expect(noise[i * 4 + 3]).toBe(1);
    }
  });

  it('each rotation vector is non-zero in xy plane', () => {
    const noise = generateSsaoNoise();
    for (let i = 0; i < 16; i++) {
      const x = noise[i * 4 + 0];
      const y = noise[i * 4 + 1];
      expect(x !== 0 || y !== 0).toBe(true);
    }
  });

  it('same seed produces byte-identical output', () => {
    const a = generateSsaoNoise(7);
    const b = generateSsaoNoise(7);
    expect(a).toEqual(b);
  });
});
