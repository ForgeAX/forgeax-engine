import { describe, expect, it } from 'vitest';
import {
  buildKernel4BglCustomSurfaceWgsl,
  float32ToHalf,
  halfToFloat32,
  prefilterEnvironmentCubemapRgb32f,
  prefilterEnvironmentCubemapRgba16f,
  WGSL_KERNEL_4BGL_PBR,
} from '../index.js';

function makeSolidCubemapU16(
  faceSize: number,
  rgbByFace: (face: number, x: number, y: number) => readonly [number, number, number],
): Uint16Array {
  const out = new Uint16Array(6 * faceSize * faceSize * 4);
  for (let face = 0; face < 6; face++) {
    const fBase = face * faceSize * faceSize * 4;
    for (let y = 0; y < faceSize; y++) {
      for (let x = 0; x < faceSize; x++) {
        const [r, g, b] = rgbByFace(face, x, y);
        const idx = fBase + (y * faceSize + x) * 4;
        out[idx] = float32ToHalf(r);
        out[idx + 1] = float32ToHalf(g);
        out[idx + 2] = float32ToHalf(b);
        out[idx + 3] = 0x3c00;
      }
    }
  }
  return out;
}

function mipHalfOffset(faceSize: number, mip: number): number {
  let off = 0;
  for (let m = 0; m < mip; m++) {
    const s = Math.max(1, faceSize >> m);
    off += 6 * s * s * 4;
  }
  return off;
}

describe('prefilterEnvironmentCubemapRgba16f (GGX PMREM + cosine irradiance)', () => {
  it('preserves exact white-furnace energy across all GGX specular mips and the diffuse irradiance mip', () => {
    const faceSize = 32;
    const base = makeSolidCubemapU16(faceSize, () => [1.0, 0.8, 0.5]);
    const res = prefilterEnvironmentCubemapRgba16f(base, faceSize);
    expect(res.faceSize).toBe(32);
    expect(res.mipCount).toBe(4); // 32, 16, 8 (GGX), 4 (irradiance)
    const outU16 = new Uint16Array(res.data.buffer, res.data.byteOffset, res.data.byteLength >>> 1);

    for (let mip = 0; mip < res.mipCount; mip++) {
      const s = faceSize >> mip;
      const baseOff = mipHalfOffset(faceSize, mip);
      for (let face = 0; face < 6; face++) {
        const center = baseOff + (face * s * s + (s >> 1) * s + (s >> 1)) * 4;
        expect(halfToFloat32(outU16[center] ?? 0)).toBeCloseTo(1.0, 2);
        expect(halfToFloat32(outU16[center + 1] ?? 0)).toBeCloseTo(0.8, 2);
        expect(halfToFloat32(outU16[center + 2] ?? 0)).toBeCloseTo(0.5, 2);
      }
    }
  });

  it('produces directional cosine irradiance and sanitizes non-finite input texels', () => {
    const faceSize = 32;
    const base = makeSolidCubemapU16(faceSize, (face) => {
      if (face === 2) return [0.2, 0.6, 2.0]; // +Y sky
      if (face === 3) return [0.05, 0.04, 0.03]; // -Y ground
      return [0.3, 0.4, 0.6]; // horizon
    });
    // Inject a NaN and +Inf texel on +X face to verify sanitization
    base[0] = 0x7e00;
    base[1] = 0x7c00;

    const res = prefilterEnvironmentCubemapRgba16f(base, faceSize);
    const outU16 = new Uint16Array(res.data.buffer, res.data.byteOffset, res.data.byteLength >>> 1);
    const irrMip = res.mipCount - 1;
    const irrSize = faceSize >> irrMip;
    const irrOff = mipHalfOffset(faceSize, irrMip);
    const upCenter =
      irrOff + (2 * irrSize * irrSize + (irrSize >> 1) * irrSize + (irrSize >> 1)) * 4;
    const downCenter =
      irrOff + (3 * irrSize * irrSize + (irrSize >> 1) * irrSize + (irrSize >> 1)) * 4;

    const upB = halfToFloat32(outU16[upCenter + 2] ?? 0);
    const downB = halfToFloat32(outU16[downCenter + 2] ?? 0);
    expect(Number.isFinite(upB)).toBe(true);
    expect(Number.isFinite(downB)).toBe(true);
    expect(upB).toBeGreaterThan(downB * 3);
    expect(upB).toBeGreaterThan(1.0);
  });

  it('embeds shared analytic DFG and multiscatter IBL in standard and custom 4-BGL shaders', () => {
    expect(WGSL_KERNEL_4BGL_PBR).toContain('fn env_approximate_dfg(');
    expect(WGSL_KERNEL_4BGL_PBR).toContain(
      'let ibl_scale = u_view.env_meta.x * max(u_mat.normal_extra.z, 0.0);',
    );
    expect(WGSL_KERNEL_4BGL_PBR).toContain('eval_ibl_multiscatter(');

    const custom = buildKernel4BglCustomSurfaceWgsl({
      skinned: false,
      extraVec4Count: 1,
      fsSurfaceWgsl: 'base = vec3<f32>(0.5, 0.5, 0.5);',
    });
    expect(custom).toContain('fn env_approximate_dfg(');
    expect(custom).toContain('eval_ibl_multiscatter(');
  });

  it('matches prefilterEnvironmentCubemapRgb32f and prefilterEnvironmentCubemapRgba16f within FP16 precision across all mips', () => {
    const faceSize = 32;
    const baseF32 = new Float32Array(6 * faceSize * faceSize * 3);
    const baseU16 = new Uint16Array(6 * faceSize * faceSize * 4);
    for (let face = 0; face < 6; face++) {
      for (let y = 0; y < faceSize; y++) {
        for (let x = 0; x < faceSize; x++) {
          const u = (x + 0.5) / faceSize;
          const v = (y + 0.5) / faceSize;
          const r = face === 2 ? 2.5 + u : 0.15 + 0.4 * u;
          const g = face === 2 ? 1.8 + 0.5 * v : 0.2 + 0.3 * v;
          const b = face === 3 ? 0.05 : 0.35 + 0.8 * (1 - v);
          const idx3 = (face * faceSize * faceSize + y * faceSize + x) * 3;
          const idx4 = (face * faceSize * faceSize + y * faceSize + x) * 4;
          const hr = float32ToHalf(r);
          const hg = float32ToHalf(g);
          const hb = float32ToHalf(b);
          // Feed exact FP16-quantized values into both inputs so both paths compare identical radiance.
          baseF32[idx3] = halfToFloat32(hr);
          baseF32[idx3 + 1] = halfToFloat32(hg);
          baseF32[idx3 + 2] = halfToFloat32(hb);
          baseU16[idx4] = hr;
          baseU16[idx4 + 1] = hg;
          baseU16[idx4 + 2] = hb;
          baseU16[idx4 + 3] = 0x3c00;
        }
      }
    }
    const res32 = prefilterEnvironmentCubemapRgb32f(baseF32, faceSize);
    const res16 = prefilterEnvironmentCubemapRgba16f(baseU16, faceSize);
    expect(res32.faceSize).toBe(res16.faceSize);
    expect(res32.mipCount).toBe(res16.mipCount);
    expect(res32.data.byteLength).toBe(res16.data.byteLength);
    const out32 = new Uint16Array(
      res32.data.buffer,
      res32.data.byteOffset,
      res32.data.byteLength >>> 1,
    );
    const out16 = new Uint16Array(
      res16.data.buffer,
      res16.data.byteOffset,
      res16.data.byteLength >>> 1,
    );
    let maxDiff = 0;
    for (let i = 0; i < out32.length; i++) {
      const d = Math.abs(halfToFloat32(out32[i] ?? 0) - halfToFloat32(out16[i] ?? 0));
      if (d > maxDiff) maxDiff = d;
    }
    expect(maxDiff).toBeLessThanOrEqual(1e-3);

    // Non-finite and negative Float32 inputs are sanitized identically.
    baseF32[0] = Number.NaN;
    baseF32[1] = Number.POSITIVE_INFINITY;
    baseF32[2] = -5.0;
    const sanitized = prefilterEnvironmentCubemapRgb32f(baseF32, faceSize);
    const sOut = new Uint16Array(
      sanitized.data.buffer,
      sanitized.data.byteOffset,
      sanitized.data.byteLength >>> 1,
    );
    expect(halfToFloat32(sOut[0] ?? 0)).toBe(0);
    expect(halfToFloat32(sOut[1] ?? 0)).toBe(0);
    expect(halfToFloat32(sOut[2] ?? 0)).toBe(0);
  });
});
