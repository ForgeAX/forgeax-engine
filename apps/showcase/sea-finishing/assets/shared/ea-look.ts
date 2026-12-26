/** OpusBoat EA `ocean_surface.tscn` + `showcase_waves/*.tres` + `realistic_pipeline.gd`. */

export const EA = {
  windDeg: 20,
  heightScale: 0.7,
  timeSec: 12,
  gravity: 9.81,
  /** EA south_bay Sun: light_color = (0.916805, 0.825805, 0.708805), light_energy = 3.2 */
  sunColorSrgb: [0.916805, 0.825805, 0.708805] as const,
  sunEnergy: 3.2,
  /** EA 正午 HDRI 实测太阳：仰角 47.9°，方位 34.19°。 */
  sunElevationDeg: 47.9,
  sunAzimuthDeg: 34.19,
  waterAlbedoSrgb: [0.027, 0.068, 0.06] as const,
  duskWaterSrgb: [0.015, 0.045, 0.1] as const,
  /** 造化《潮汐假期》港湾正午海水：近岸青绿、远岸略深。 */
  harborNoonWaterSrgb: [0.16, 0.5, 0.56] as const,
  harborNoonFarWaterSrgb: [0.1, 0.38, 0.5] as const,
  farWaterSrgb: [0.012, 0.032, 0.078] as const,
  /** EA extinction = Vector3(0.5, 0.12, 0.1) /m */
  absorptionPerM: [0.5, 0.12, 0.1] as const,
  /** EA scatter_color = Color(0.015, 0.060, 0.054, 1) */
  scatteringPerM: [0.015, 0.06, 0.054] as const,
  foamColorSrgb: [0.9, 0.93, 0.95] as const,
  roughness: 0.15,
  sunSpecular: 0.35,
  /** EA Environment: fog_light_color = (0.46, 0.58, 0.74), fog_density = 0.0007 */
  fogDensity: 0.0007,
  fogSunScatter: 0.08,
  fogLightSrgb: [0.46, 0.58, 0.74] as const,
  duskFogSrgb: [0.66, 0.64, 0.66] as const,
  mieAnisotropy: 0.86,
  clipmapM: 180,
  farM: 24_000,
  depthM: 20,
} as const;

export type EaWave = {
  readonly directionXZ: readonly [number, number];
  readonly wavelengthM: number;
  readonly amplitudeM: number;
  readonly steepness: number;
};

function dirXZ(deg: number): readonly [number, number] {
  const r = (deg * Math.PI) / 180;
  return [Math.sin(r), Math.cos(r)];
}

export function eaCascadeWaves(scale = 1): readonly EaWave[] {
  const wind = EA.windDeg;
  const waves: EaWave[] = [];
  const push = (
    tileM: number,
    amp: number,
    steepness: number,
    spreadDeg: number,
    count: number,
    lengthJitter: number,
  ) => {
    for (let i = 0; i < count; i++) {
      const t = count === 1 ? 0 : (i / (count - 1)) * 2 - 1;
      const heading = wind + spreadDeg * t;
      const length = tileM * (1 + lengthJitter * t);
      const share = 1 / Math.sqrt(count);
      waves.push({
        directionXZ: dirXZ(heading),
        wavelengthM: length,
        amplitudeM: amp * share * scale,
        steepness,
      });
    }
  };
  push(88, 0.22 * EA.heightScale, 0.3, 8, 4, 0.12);
  push(57, 0.12 * EA.heightScale, 0.26, 12, 4, 0.1);
  push(31, 0.08 * EA.heightScale, 0.22, 18, 3, 0.08);
  push(16, 0.055, 0.2, 22, 4, 0.15);
  push(8, 0.032, 0.18, 30, 4, 0.18);
  push(3.6, 0.016, 0.14, 40, 5, 0.22);
  return waves;
}

export function gerstnerPoint(
  x: number,
  z: number,
  timeSec: number,
  waves: readonly EaWave[],
): { readonly p: readonly [number, number, number]; readonly n: readonly [number, number, number] } {
  let px = x;
  let py = 0;
  let pz = z;
  let nx = 0;
  let ny = 1;
  let nz = 0;
  const count = Math.max(1, waves.length);
  for (const wave of waves) {
    const k = (2 * Math.PI) / Math.max(0.5, wave.wavelengthM);
    const omega = Math.sqrt(EA.gravity * k);
    const [dx, dz] = wave.directionXZ;
    const phase = k * (dx * x + dz * z) - omega * timeSec;
    const s = Math.sin(phase);
    const c = Math.cos(phase);
    const q = wave.steepness / (k * Math.max(1e-4, wave.amplitudeM) * count);
    px += dx * q * wave.amplitudeM * c;
    pz += dz * q * wave.amplitudeM * c;
    py += wave.amplitudeM * s;
    const wa = k * wave.amplitudeM;
    nx += dx * wa * c;
    nz += dz * wa * c;
    ny -= q * wa * s;
  }
  const len = Math.hypot(nx, ny, nz) || 1;
  return { p: [px, py, pz], n: [-nx / len, ny / len, -nz / len] };
}
