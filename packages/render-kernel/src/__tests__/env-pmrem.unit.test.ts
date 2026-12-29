import {
  PMREM_CUBE_UV_MIN_WIDTH_UNIT,
  PMREM_DEFAULT_FACES_PER_STEP,
  pmremCubeUvExtent,
} from '@forgeax/engine-shader/srp-ibl-pmrem';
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

function cubemapFaceDirection(
  face: number,
  u: number,
  v: number,
): readonly [number, number, number] {
  switch (face) {
    case 0:
      return [1, -v, -u];
    case 1:
      return [-1, -v, u];
    case 2:
      return [u, 1, v];
    case 3:
      return [u, -1, -v];
    case 4:
      return [u, -v, 1];
    default:
      return [-u, -v, -1];
  }
}

function makeSunDiscCubemapRgb32f(faceSize: number): Float32Array {
  const baseF32 = new Float32Array(6 * faceSize * faceSize * 3);
  const sunDist = Math.hypot(10, 12, 8);
  const sx = 10 / sunDist;
  const sy = 12 / sunDist;
  const sz = 8 / sunDist;
  const cosSun = Math.sqrt(1 - (1.6 / sunDist) ** 2);
  for (let f = 0; f < 6; f++) {
    for (let y = 0; y < faceSize; y++) {
      const v = ((y + 0.5) * 2) / faceSize - 1;
      for (let x = 0; x < faceSize; x++) {
        const u = ((x + 0.5) * 2) / faceSize - 1;
        const [rx, ry, rz] = cubemapFaceDirection(f, u, v);
        const invL = 1 / Math.hypot(rx, ry, rz);
        const d = (rx * sx + ry * sy + rz * sz) * invL;
        const i = (f * faceSize * faceSize + y * faceSize + x) * 3;
        if (d > cosSun) {
          baseF32[i] = 6.0;
          baseF32[i + 1] = 5.4;
          baseF32[i + 2] = 4.2;
        } else {
          baseF32[i] = 0.068;
          baseF32[i + 1] = 0.223;
          baseF32[i + 2] = 0.687;
        }
      }
    }
  }
  return baseF32;
}

function countProfileDirectionChanges(
  u16: Uint16Array,
  rowBase: number,
  startX: number,
  endX: number,
  eps: number,
): number {
  let directionChanges = 0;
  let prevSign = 0;
  for (let x = startX; x < endX; x++) {
    const a = halfToFloat32(u16[rowBase + x * 4] ?? 0);
    const b = halfToFloat32(u16[rowBase + (x + 1) * 4] ?? 0);
    const diff = b - a;
    if (Math.abs(diff) > eps) {
      const sign = diff > 0 ? 1 : -1;
      if (prevSign !== 0 && sign !== prevSign) directionChanges++;
      prevSign = sign;
    }
  }
  return directionChanges;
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
      'let ibl_scale = u_view.env_meta.x * u_mat.normal_extra.z;',
    );
    expect(WGSL_KERNEL_4BGL_PBR).toContain('sky_light = eval_ibl_multiscatter_dfg(');

    const custom = buildKernel4BglCustomSurfaceWgsl({
      skinned: false,
      extraVec4Count: 1,
      fsSurfaceWgsl: 'base = vec3<f32>(0.5, 0.5, 0.5);',
    });
    expect(custom).toContain('fn env_approximate_dfg(');
    expect(custom).toContain('sky_light = eval_ibl_multiscatter_dfg(');
  });

  it('shares one dielectric response with the sky and passes diffuse-only irradiance to the material hook once', () => {
    const hook = 'indirect_diffuse *= vec3f(0.5);';
    const custom = buildKernel4BglCustomSurfaceWgsl({
      skinned: false,
      extraVec4Count: 0,
      fsSurfaceWgsl: 'base = vec3f(0.5);',
      fsIndirectLightingWgsl: hook,
    });
    for (const source of [WGSL_KERNEL_4BGL_PBR, custom]) {
      expect(source).not.toContain('let hemi_kd = eval_dielectric_diffuse_kd');
      expect(source).not.toContain('ambient = ambient + eval_ibl_multiscatter');
      // Horizon visibility affects reflected radiance, not the two irradiance inputs.
      expect(source).toContain(
        'let _horizon_ao = standardHorizonSpecularOcclusion(r_dir, geom_n);',
      );
      expect(source).toContain(
        'env_rad * _horizon_ao, _spec_irr, env_irr + base_hemi_irr, surface_dfg',
      );
      // Both visibility paths share the same energy split before applying occlusion.
      expect(source).toContain('let diffuse = base_diff * kd * diffuse_irr;');
      expect(source).toContain('let scattered = env_irr * multi;');
      expect(source).toContain('return KernelIblLighting(diffuse, specular + scattered);');
      expect(source).toContain(
        'return KernelIblLighting(diffuse * kernel_ao_multi_bounce(ao, base_diff), specular * spec_ao + scattered * ao);',
      );
    }
    expect(custom.split(hook)).toHaveLength(2);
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

  it('propagates float32ToHalf rounding carry across odd-exponent power-of-two boundaries', () => {
    const boundaries = [0.03125, 0.0625, 0.125, 0.25, 0.5, 1.0, 2.0, 4.0, 8.0, 32.0, 512.0];
    for (const p of boundaries) {
      // Values 1..4 ULPs below a power of two must round UP to p, never collapse to p/2 via bit-OR.
      const justBelow = p * (1 - 1e-6);
      const encoded = float32ToHalf(justBelow);
      const decoded = halfToFloat32(encoded);
      expect(decoded).toBeCloseTo(p, 5);
      expect(Math.abs(decoded - p)).toBeLessThan(p * 0.002);
    }
    // Max finite FP16 boundary must clamp to 65504 (0x7bff), never overflow to Infinity (0x7c00).
    expect(float32ToHalf(65504)).toBe(0x7bff);
    expect(float32ToHalf(65519)).toBe(0x7bff);
    expect(float32ToHalf(1e9)).toBe(0x7bff);
    expect(float32ToHalf(Number.NaN)).toBe(0);
    expect(float32ToHalf(Number.POSITIVE_INFINITY)).toBe(0);

    // Uniform 2.0 radiance face must stay uniformly 2.0 across mip 1 without 1.0 blotches.
    const faceSize = 64;
    const baseF32 = new Float32Array(6 * faceSize * faceSize * 3);
    for (let i = 0; i < 6 * faceSize * faceSize; i++) {
      baseF32[i * 3] = 0.14;
      baseF32[i * 3 + 1] = 2.0;
      baseF32[i * 3 + 2] = 2.2;
    }
    const pm = prefilterEnvironmentCubemapRgb32f(baseF32, faceSize);
    const u16 = new Uint16Array(pm.data.buffer, pm.data.byteOffset, pm.data.byteLength >>> 1);
    const mip1Off = mipHalfOffset(faceSize, 1);
    const s1 = faceSize >> 1;
    let minG = Number.POSITIVE_INFINITY;
    for (let i = 0; i < 6 * s1 * s1; i++) {
      const g = halfToFloat32(u16[mip1Off + i * 4 + 1] ?? 0);
      if (g < minG) minG = g;
    }
    expect(minG).toBeGreaterThan(1.98);
  });

  it('produces smooth monotonic GGX lobes at mid roughness (r=0.34..0.43) without Hammersley cloud ripples', () => {
    const faceSize = 128;
    const baseF32 = makeSunDiscCubemapRgb32f(faceSize);
    const pm = prefilterEnvironmentCubemapRgb32f(baseF32, faceSize);
    const u16 = new Uint16Array(pm.data.buffer, pm.data.byteOffset, pm.data.byteLength >>> 1);
    // mip 2 at dim=128 has r=0.342 (32x32): verify horizontal profile across +Y sun lobe has at most 1 peak (unimodal).
    const mip2Off = mipHalfOffset(faceSize, 2);
    const s2 = faceSize >> 2;
    const f2 = mip2Off + 2 * s2 * s2 * 4;
    const directionChanges = countProfileDirectionChanges(u16, f2 + 25 * s2 * 4, 16, s2 - 1, 0.005);
    expect(directionChanges).toBeLessThanOrEqual(1);
  });

  it('produces smooth monotonic mip-1 GGX transitions across 35:1 HDR cubemap face boundaries via Cauchy-angle polar quadrature', () => {
    const faceSize = 128;
    const baseF32 = new Float32Array(6 * faceSize * faceSize * 3);
    // High-contrast 6-face sky (-X cyan 2.2 vs -Y dark ground 0.06, ~35:1 ratio)
    const faceColors: readonly (readonly [number, number, number])[] = [
      [2.1, 0.3, 0.25], // +X
      [0.14, 2.0, 2.2], // -X
      [2.4, 2.4, 2.2], // +Y
      [0.06, 0.055, 0.05], // -Y
      [0.45, 0.65, 2.2], // +Z
      [1.8, 1.4, 0.25], // -Z
    ];
    for (let f = 0; f < 6; f++) {
      const [r, g, b] = faceColors[f] as readonly [number, number, number];
      for (let i = 0; i < faceSize * faceSize; i++) {
        const off = (f * faceSize * faceSize + i) * 3;
        baseF32[off] = r;
        baseF32[off + 1] = g;
        baseF32[off + 2] = b;
      }
    }
    const pm = prefilterEnvironmentCubemapRgb32f(baseF32, faceSize);
    const u16 = new Uint16Array(pm.data.buffer, pm.data.byteOffset, pm.data.byteLength >>> 1);
    // Mip 1 at dim=128 has r = 1 - sqrt(1 - 0.25) = 0.134 (64x64).
    // Walk inward from the -X/-Y boundary along face -Y (face 3, y=32, x=0..24):
    // Cauchy-angle polar quadrature must decrease monotonically with bounded per-texel steps
    // and retain non-zero GGX heavy-tail sky glow deep inside the dark face.
    const mip1Off = mipHalfOffset(faceSize, 1);
    const s1 = faceSize >> 1;
    const f3 = mip1Off + 3 * s1 * s1 * 4;
    let maxEdgeStep = 0;
    let maxTailStep = 0;
    let prev = halfToFloat32(u16[f3 + (32 * s1 + 0) * 4 + 2] ?? 0);
    for (let x = 1; x <= 20; x++) {
      const cur = halfToFloat32(u16[f3 + (32 * s1 + x) * 4 + 2] ?? 0);
      expect(cur).toBeLessThanOrEqual(prev + 0.01);
      const step = prev - cur;
      maxEdgeStep = Math.max(maxEdgeStep, step);
      if (x >= 4) maxTailStep = Math.max(maxTailStep, step);
      prev = cur;
    }
    // Deep inside -Y (x=16, ~28 deg from edge), GGX heavy tail must still gather bright cyan glow (> 0.055)
    const deepB = halfToFloat32(u16[f3 + (32 * s1 + 16) * 4 + 2] ?? 0);
    expect(deepB).toBeGreaterThan(0.055);
    // Smooth boundary roll-off and smooth tail without Hammersley stairstep cliff
    expect(maxEdgeStep).toBeLessThan(0.5);
    expect(maxTailStep).toBeLessThan(0.15);
    // Shaders match UE 5.8.1 ComputeReflectionCaptureMipFromRoughness curve r * (1.7 - 0.7 * r)
    expect(WGSL_KERNEL_4BGL_PBR).toContain('r_clamped * (1.7 - 0.7 * r_clamped) * spec_max_mip');
  });

  it('delegates env_approximate_dfg to @forgeax/engine-shader approximateDirectDfg across full [0, 1]^2 GGX domain', () => {
    expect(WGSL_KERNEL_4BGL_PBR).toContain('fn approximateDirectDfg(');
    expect(WGSL_KERNEL_4BGL_PBR).toContain('return approximateDirectDfg(roughness, ndotv);');

    const f32 = Math.fround;
    const evalDfg = (roughness: number, ndotv: number): readonly [number, number] => {
      const r = f32(Math.min(Math.max(roughness, 0.0), 1.0));
      const v = f32(Math.min(Math.max(ndotv, 0.0), 1.0));
      const a = f32(r * r);
      const sv = f32(Math.sqrt(v));
      const g = f32(a / Math.max(f32(a + v), 1e-5));
      const g2 = f32(g * g);
      const h = f32(r / Math.max(f32(r + sv), 1e-5));
      const h2 = f32(h * h);
      const h3 = f32(h2 * h);
      const essLoss = f32(
        r * (-0.182316 + 4.964445 * sv - 0.150059 * v) +
          a *
            (-0.15324 +
              3.468873 * r -
              1.526266 * a +
              (-6.173784 + 3.226509 * r) * sv +
              (1.643702 - 0.973284 * a) * v) +
          g * (1.156878 + 1.340418 * r - 1.982679 * a - 1.339244 * sv) +
          g2 * (-0.901699 - 0.49649 * a) +
          h * (-0.086662 - 0.53515 * r + 0.344775 * sv - 4.73017 * v) -
          1.380603 * h2 +
          1.25733 * h3,
      );
      const energy = f32(Math.min(Math.max(1.0 - essLoss, 0.0), 1.0));
      const u = f32(1.0 - v);
      const u2 = f32(u * u);
      const f5 = f32(u2 * u2 * u);
      const biasDelta = f32(
        u *
          (r * (5.422661 - 8.505972 * sv + 3.180477 * v) +
            a * (3.077133 - 3.356553 * r + 0.563756 * a + 4.118037 * sv - 1.485924 * v) +
            g * (-0.625405 + 0.611493 * g - 2.779054 * r + 1.770059 * a) +
            h * (-0.840801 + 2.454665 * h - 0.903527 * h2 - 4.303969 * r - 0.457661 * a)) +
          f5 * (-2.773794 * r + 1.604709 * a + 0.694344 * h - 0.865551 * h2 - 0.253131 * g),
      );
      const bias = f32(Math.min(Math.max(f5 + biasDelta, 0.0), energy));
      return [f32(energy - bias), bias];
    };

    // Exact Fresnel at r = 0
    const [s0, b0] = evalDfg(0, 0.5);
    expect(b0).toBeCloseTo(0.5 ** 5, 5);
    expect(s0 + b0).toBeCloseTo(1.0, 5);
    expect(evalDfg(0, 1.0)).toEqual([1, 0]);

    // Grazing dielectric accuracy vs Monte Carlo Smith Height-Correlated GGX ([0.7150, 0.2759] at r=0.40625, v=0.001)
    const [sg, bg] = evalDfg(0.40625, 0.001);
    expect(Math.abs(0.04 * sg + bg - (0.04 * 0.715 + 0.2759))).toBeLessThan(0.008);

    // Energy conservation & finiteness over full [0, 1]^2
    for (let iv = 0; iv <= 20; iv++) {
      for (let ir = 0; ir <= 20; ir++) {
        const [scale, bias] = evalDfg(ir / 20, iv / 20);
        expect(Number.isFinite(scale)).toBe(true);
        expect(Number.isFinite(bias)).toBe(true);
        expect(scale).toBeGreaterThanOrEqual(0);
        expect(bias).toBeGreaterThanOrEqual(0);
        expect(scale + bias).toBeLessThanOrEqual(1 + 1e-6);
      }
    }
  });

  it('matches canonical CubeUV PMREM dimensions (3 * max(cubeSize, 112) x 4 * cubeSize) and 2-face cadence', () => {
    expect(PMREM_CUBE_UV_MIN_WIDTH_UNIT).toBe(112);
    expect(PMREM_DEFAULT_FACES_PER_STEP).toBe(2);
    expect(pmremCubeUvExtent(64)).toEqual({ width: 336, height: 256 });
    expect(pmremCubeUvExtent(112)).toEqual({ width: 336, height: 448 });
    expect(pmremCubeUvExtent(128)).toEqual({ width: 384, height: 512 });
    expect(pmremCubeUvExtent(256)).toEqual({ width: 768, height: 1024 });
  });
});
