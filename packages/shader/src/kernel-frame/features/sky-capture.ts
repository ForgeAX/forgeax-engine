/**
 * Stratified 8x8 uniform-sphere sample directions for distant sky-light irradiance integration
 * (jittered cylindrical equal-area mapping, Y-up world coordinates, deterministic SplitMix32).
 */
export function createDistantSkyDirections(): Float32Array {
  const directions = new Float32Array(64 * 4);
  const f = Math.fround;
  let state = 0x243f6a88;
  function fraction(): number {
    state = (state + 0x9e3779b9) >>> 0;
    let z = state;
    z = Math.imul(z ^ (z >>> 16), 0x85ebca6b) >>> 0;
    z = Math.imul(z ^ (z >>> 13), 0xc2b2ae35) >>> 0;
    z = (z ^ (z >>> 16)) >>> 0;
    return (z >>> 9) / 0x800000;
  }
  for (let i = 0; i < 8; i++) {
    for (let j = 0; j < 8; j++) {
      const z = f(1 - f(i + fraction()) / 4);
      const r = f(Math.sqrt(f(1 - f(z * z))));
      const phi = f((f(2 * Math.PI) * f(j + fraction())) / 8);
      const offset = (j * 8 + i) * 4;
      directions[offset] = r * f(Math.cos(phi));
      directions[offset + 1] = z;
      directions[offset + 2] = r * f(Math.sin(phi));
    }
  }
  return directions;
}

/** Time-sliced real-time sky cubemap capture schedule (16 steps, two faces per frame).
 * A negative step initializes every face and mip before the first observation. */
export const SKY_CAPTURE_STEPS = 16;

export function skyCaptureFace(step: number, clouds: boolean, face: number): boolean {
  return step < 0 || step === (clouds ? 3 : 0) + (face >> 1);
}

export function skyCaptureMip(step: number, mip: number, face: number): boolean {
  if (step < 0) return true;
  if (mip === 0) return step === 7 + (face >> 1);
  if (mip <= 3) return step === 9 + mip;
  return step === (mip <= 5 ? 13 : 14);
}
