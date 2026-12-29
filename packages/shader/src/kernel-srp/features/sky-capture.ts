/** FUniformSphereSamplesBuffer, SkyAtmosphereRendering.cpp. FX axes are UE X,Z,Y. */
export function createDistantSkyDirections(): Float32Array {
  const directions = new Float32Array(64 * 4);
  const f = Math.fround;
  let seed = 0xde4dc0de;
  function fraction(): number {
    seed = (Math.imul(seed, 196314165) + 907633515) >>> 0;
    return (seed >>> 9) / 0x800000;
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

/** ReflectionEnvironmentRealTimeCapture.cpp, 12 states, two faces per frame.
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
