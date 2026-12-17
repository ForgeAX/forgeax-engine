import type { IesProfileAsset, TextureAsset } from '@forgeax/engine/types';
import { IES_PROFILE_HEIGHT, IES_PROFILE_WIDTH } from '@forgeax/engine/types';

// ---------------------------------------------------------------------------
// SpotLight Modifier Sub-Assets for Zone E Orthogonal Showcase (L_E7)
//
// All 7 Light Function material textures (radialFan, clouds, blinds,
// orthogonalGrid, cubeLantern, curveLut, noise3d) are GPU-generated via
// `courtyard::lf_procedural_textures` in `textures.pack.ts`.
//
// Only the two SpotLight modifier assets remain CPU-authored here because:
//   - `iesPedestal` is an `IesProfileAsset` (`kind: 'ies-profile'`), not a texture.
//   - `cookieVignette` binds to `SpotLight.cookie` (`asset<texture>`).
// ---------------------------------------------------------------------------

const TAU = Math.PI * 2;

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function clamp01(v: number): number {
  return clamp(v, 0, 1);
}

function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = clamp01((x - edge0) / Math.max(1e-6, edge1 - edge0));
  return t * t * (3 - 2 * t);
}

function linearToSrgbByte(linear: number): number {
  const c = clamp01(linear);
  const srgb = c <= 0.0031308 ? c * 12.92 : 1.055 * Math.pow(c, 1 / 2.4) - 0.055;
  return Math.round(clamp01(srgb) * 255);
}

const f32Scratch = new Float32Array(1);
const u32Scratch = new Uint32Array(f32Scratch.buffer);

/** Convert IEEE-754 float32 -> float16 (uint16 bits, round-to-nearest-even). */
function float32ToFloat16(value: number): number {
  if (!Number.isFinite(value)) return value > 0 ? 0x7c00 : value < 0 ? 0xfc00 : 0x7e00;
  f32Scratch[0] = value;
  const bits = u32Scratch[0]!;
  const sign = (bits >>> 16) & 0x8000;
  const exp = ((bits >>> 23) & 0xff) - 127 + 15;
  const mant = bits & 0x7fffff;

  if (exp <= 0) {
    if (exp < -10) return sign;
    const shifted = (mant | 0x800000) >>> (1 - exp);
    return sign | ((shifted + 0x1000) >>> 13);
  }
  if (exp >= 31) return sign | 0x7c00;
  return sign | (exp << 10) | ((mant + 0x1000) >>> 13);
}

/**
 * Photometric LM-63 Type C IES profile (256 azimuth x 128 polar float16 LE).
 * Produces an architectural museum spotlight with a tight intense center beam,
 * sculpted secondary caustic halo ring at ~23 deg, and subtle 6-lobe reflector scallops.
 */
export function buildPedestalIesProfile(): IesProfileAsset {
  const bytes = new Uint8Array(IES_PROFILE_WIDTH * IES_PROFILE_HEIGHT * 2);
  const view = new DataView(bytes.buffer);

  for (let y = 0; y < IES_PROFILE_HEIGHT; y += 1) {
    // Polar angle theta in [0..pi], where 0 is straight along outgoing spotlight axis.
    const thetaDeg = (y / (IES_PROFILE_HEIGHT - 1)) * 180;
    const core = Math.exp(-Math.pow(thetaDeg / 11.5, 2));
    const haloRing = Math.exp(-Math.pow((thetaDeg - 23.5) / 4.2, 2)) * 0.68;
    const cutoff = 1 - smoothstep(30, 39, thetaDeg);

    for (let x = 0; x < IES_PROFILE_WIDTH; x += 1) {
      const phi = (x / IES_PROFILE_WIDTH) * TAU;
      const scallop = 0.86 + 0.14 * Math.cos(phi * 6);
      const value = clamp01((core + haloRing * scallop) * cutoff);
      const offset = (y * IES_PROFILE_WIDTH + x) * 2;
      view.setUint16(offset, float32ToFloat16(value), true);
    }
  }

  return {
    kind: 'ies-profile',
    data: bytes,
  };
}

/**
 * Soft octagonal architectural bezel cookie mask (256x256 sRGB) for L_E7 orthogonal showcase.
 */
export function buildCookieVignetteTexture(size = 256): TextureAsset {
  const data = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y += 1) {
    const v = (y + 0.5) / size;
    const dy = v - 0.5;
    for (let x = 0; x < size; x += 1) {
      const u = (x + 0.5) / size;
      const dx = u - 0.5;
      const r = Math.hypot(dx, dy);
      const angle = Math.atan2(dy, dx);

      // Octagonal scalloped aperture radius modulation.
      const octRadius = 0.41 + 0.035 * Math.cos(angle * 8);
      const aperture = 1 - smoothstep(octRadius - 0.06, octRadius + 0.02, r);
      const rimAccent = Math.exp(-Math.pow((r - (octRadius - 0.05)) / 0.025, 2)) * 0.3;

      // Subtle warm-amber optical rim tint vs pure neutral white interior.
      const rLin = clamp01(aperture + rimAccent * 0.9);
      const gLin = clamp01(aperture + rimAccent * 0.45);
      const bLin = clamp01(aperture * 0.94);

      const idx = (y * size + x) * 4;
      data[idx] = linearToSrgbByte(rLin);
      data[idx + 1] = linearToSrgbByte(gLin);
      data[idx + 2] = linearToSrgbByte(bLin);
      data[idx + 3] = 255;
    }
  }

  return {
    kind: 'texture',
    shape: { viewDimension: '2d', extent: { width: size, height: size } },
    format: 'rgba8unorm-srgb',
    colorSpace: 'srgb',
    mips: { kind: 'generate' },
    data,
  };
}
