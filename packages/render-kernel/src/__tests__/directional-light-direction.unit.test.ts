import { describe, expect, it } from 'vitest';
import {
  buildDirectionalLightKernelInput,
  resolveDirectionalDirection,
  writeKernelPoseMatrixAt,
} from '../index.js';

const IDENTITY_MAT = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 10, 0, 1]);

function makeRotatedMatrix(pitchRad: number): Float32Array {
  const half = pitchRad * 0.5;
  const out = new Float32Array(16);
  writeKernelPoseMatrixAt(
    undefined,
    {
      pos: [0, 10, 0],
      quat: [Math.sin(half), 0, 0, Math.cos(half)],
      scale: [1, 1, 1],
    },
    out,
    0,
  );
  return out;
}

describe('DirectionalLight direction resolution with optional Transform', () => {
  it('uses explicit non-zero direction regardless of absent, identity, or rotated Transform', () => {
    const raw = [-0.6, -0.8, 0.0];
    const noTransform = resolveDirectionalDirection(raw);
    expect(noTransform[0]).toBeCloseTo(-0.6, 6);
    expect(noTransform[1]).toBeCloseTo(-0.8, 6);
    expect(noTransform[2]).toBeCloseTo(0.0, 6);

    const withIdentity = resolveDirectionalDirection(raw, IDENTITY_MAT);
    expect(withIdentity[0]).toBeCloseTo(-0.6, 6);
    expect(withIdentity[1]).toBeCloseTo(-0.8, 6);
    expect(withIdentity[2]).toBeCloseTo(0.0, 6);

    // glTF KHR_lights_punctual bakes world forward into direction and keeps Transform on the entity.
    const withRotated = resolveDirectionalDirection(raw, makeRotatedMatrix(-Math.PI / 3));
    expect(withRotated[0]).toBeCloseTo(-0.6, 6);
    expect(withRotated[1]).toBeCloseTo(-0.8, 6);
    expect(withRotated[2]).toBeCloseTo(0.0, 6);
  });

  it('falls back to straight down [0, -1, 0] when direction is omitted or zero with no or identity Transform', () => {
    expect(resolveDirectionalDirection(undefined)).toEqual([0, -1, 0]);
    expect(resolveDirectionalDirection([0, 0, 0])).toEqual([0, -1, 0]);
    expect(resolveDirectionalDirection(Float32Array.of(0, 0, 0), IDENTITY_MAT)).toEqual([0, -1, 0]);

    const kernelLight = buildDirectionalLightKernelInput(
      1,
      { direction: Float32Array.of(0, 0, 0), intensity: 3.0, castShadow: true },
      undefined,
      42,
      IDENTITY_MAT,
    );
    expect(kernelLight.direction).toEqual([0, -1, 0]);
  });

  it('derives world -Z forward from a rotated Transform when direction is omitted or zero', () => {
    // Pitching -45 deg around +X tilts local -Z downward to (0, -sin(45), -cos(45)).
    const rotated = makeRotatedMatrix(-Math.PI / 4);
    const dir = resolveDirectionalDirection(Float32Array.of(0, 0, 0), rotated);
    expect(dir[0]).toBeCloseTo(0, 5);
    expect(dir[1]).toBeCloseTo(-Math.SQRT1_2, 5);
    expect(dir[2]).toBeCloseTo(-Math.SQRT1_2, 5);

    const kernelLight = buildDirectionalLightKernelInput(
      2,
      { direction: Float32Array.of(0, 0, 0), intensity: 2.0 },
      undefined,
      43,
      rotated,
    );
    expect(kernelLight.direction?.[0]).toBeCloseTo(0, 5);
    expect(kernelLight.direction?.[1]).toBeCloseTo(-Math.SQRT1_2, 5);
    expect(kernelLight.direction?.[2]).toBeCloseTo(-Math.SQRT1_2, 5);
  });
});
