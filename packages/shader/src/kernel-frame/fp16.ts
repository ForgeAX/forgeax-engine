// Standalone IEEE-754 binary16 (FP16) conversion helpers.
// Kept separate from `env-pmrem.ts` so target-pool / buffer consumers never pull PMREM convolution.

const FP16_MAX = 65504;
const f32Scratch = new Float32Array(1);
const u32Scratch = new Uint32Array(f32Scratch.buffer);

let halfToF32Lut: Float32Array | undefined;

export function getHalfToFloat32Lut(): Float32Array {
  if (halfToF32Lut !== undefined) return halfToF32Lut;
  const lut = new Float32Array(65536);
  for (let h = 0; h < 65536; h++) {
    const s = (h & 0x8000) !== 0 ? -1 : 1;
    const e = (h >> 10) & 0x1f;
    const m = h & 0x03ff;
    if (e === 0) {
      lut[h] = m === 0 ? 0 : s * 2 ** -14 * (m / 1024);
    } else if (e === 31) {
      lut[h] = 0;
    } else {
      lut[h] = s * 2 ** (e - 15) * (1 + m / 1024);
    }
  }
  halfToF32Lut = lut;
  return lut;
}

export function halfToFloat32(h: number): number {
  return getHalfToFloat32Lut()[h & 0xffff] as number;
}

export function float32ToHalf(val: number): number {
  if (!Number.isFinite(val)) return 0;
  const clamped = val < -FP16_MAX ? -FP16_MAX : val > FP16_MAX ? FP16_MAX : val;
  f32Scratch[0] = clamped;
  const bits = u32Scratch[0] as number;
  const sign = (bits >>> 16) & 0x8000;
  let exp = ((bits >>> 23) & 0xff) - 127 + 15;
  let mant = bits & 0x007fffff;
  if (exp <= 0) {
    if (exp < -10) return sign;
    mant = (mant | 0x00800000) >>> (1 - exp);
    return sign | ((mant + 0x00001000) >>> 13);
  }
  mant += 0x00001000;
  if ((mant & 0x00800000) !== 0) {
    mant = 0;
    exp += 1;
  }
  if (exp >= 31) return sign | 0x7bff;
  return sign | (exp << 10) | (mant >>> 13);
}
