import { ok, type EquirectAsset } from '@forgeax/engine/types';
import { GameConfig, hexToRgb, skyOfDayRows } from '../shared/game-config.ts';

const cfg = GameConfig.proceduralSky;
const clamp = (v: number) => Math.max(0, Math.min(1, v));
const smooth = (v: number) => { const t = clamp(v); return t * t * (3 - 2 * t); };
const linear = (v: number) => v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
const bits = new DataView(new ArrayBuffer(4));
function half(value: number): number {
  bits.setFloat32(0, value);
  const n = bits.getUint32(0), exp = ((n >>> 23) & 255) - 127;
  if (exp < -24) return 0;
  if (exp < -14) return ((n & 0x7fffff) | 0x800000) >>> (-exp - 1);
  return ((exp + 15) << 10) | ((n & 0x7fffff) >>> 13);
}
function hash(x: number, y: number, z: number): number {
  let n = Math.imul(x, 374761393) ^ Math.imul(y, 668265263) ^ Math.imul(z, 2147483647) ^ cfg.seed;
  n = Math.imul(n ^ (n >>> 13), 1274126177);
  return ((n ^ (n >>> 16)) >>> 0) / 4294967295;
}
function noise(x: number, y: number, z: number): number {
  const ix = Math.floor(x), iy = Math.floor(y), iz = Math.floor(z);
  const fx = smooth(x - ix), fy = smooth(y - iy), fz = smooth(z - iz);
  let sum = 0;
  for (let a = 0; a < 2; a++) for (let b = 0; b < 2; b++) for (let c = 0; c < 2; c++) {
    sum += hash(ix + a, iy + b, iz + c) * (a ? fx : 1 - fx) * (b ? fy : 1 - fy) * (c ? fz : 1 - fz);
  }
  return sum;
}
export function cookProceduralSky(phase: typeof skyOfDayRows[number], includeSun = true) {
  const { width, height } = cfg;
  const data = new Uint16Array(width * height * 4);
  const zenith = hexToRgb(phase.sky_zenith).map(linear);
  const horizon = hexToRgb(phase.sky_horizon).map(linear);
  const cloud = cfg.cloud_color.map(linear), ground = cfg.ground_color.map(linear);
  const el = phase.sun_elevation_deg * Math.PI / 180, az = phase.sun_azimuth_deg * Math.PI / 180;
  const sun = [Math.cos(el) * Math.sin(az), Math.sin(el), Math.cos(el) * Math.cos(az)];
  const daylight = clamp((phase.sun_elevation_deg + 5) / 23);
  for (let y = 0; y < height; y++) {
    const theta = (y + 0.5) / height * Math.PI;
    const dy = Math.cos(theta), ring = Math.sin(theta);
    for (let x = 0; x < width; x++) {
      const phi = ((x + 0.5) / width - 0.5) * Math.PI * 2;
      const dx = Math.cos(phi) * ring, dz = Math.sin(phi) * ring;
      let f = cfg.cloud_frequency, a = 1, density = 0, weight = 0;
      for (let o = 0; o < cfg.octaves; o++) {
        density += noise(dx * f, dy * f, dz * f) * a;
        weight += a; f *= 2; a /= 2;
      }
      const cloudMask = smooth((density / weight - cfg.cloud_threshold) / cfg.cloud_softness)
        * smooth(dy / cfg.cloud_horizon_fade) * cfg.cloud_opacity;
      const dot = Math.max(0, dx * sun[0]! + dy * sun[1]! + dz * sun[2]!);
      const sunDisc = smooth((dot - Math.cos(cfg.sun_radius_rad)) / (1 - Math.cos(cfg.sun_radius_rad)));
      const glow = includeSun ? (sunDisc * cfg.sun_energy + dot ** cfg.sun_halo_power * cfg.sun_halo_energy) * smooth((phase.sun_elevation_deg + 5) / 8) : 0;
      const i = (y * width + x) * 4;
      for (let c = 0; c < 3; c++) {
        const base = dy >= 0
          ? horizon[c]! * (1 - Math.sqrt(dy)) + zenith[c]! * Math.sqrt(dy)
          : horizon[c]! * (1 + dy) + ground[c]! * -dy;
        data[i + c] = half((base * (1 - cloudMask) + cloud[c]! * cloudMask * daylight) * cfg.sky_energy
          + cfg.sun_color[c]! * glow * (1 - cloudMask));
      }
      data[i + 3] = half(1);
    }
  }
  return ok<EquirectAsset>({ kind: 'equirect', width, height, format: 'rgba16float', colorSpace: 'linear', data: new Uint8Array(data.buffer) });
}
