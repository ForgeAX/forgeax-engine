import { AssetGuid, definePack, definePackageId } from '@forgeax/engine/pack/source';
import type { EquirectAsset } from '@forgeax/engine/types';
import { ok } from '@forgeax/engine/types';
import { fbm2, smoothstep } from '../env/noise.ts';
import { LIGHTINGS } from '../shared/time-of-day.ts';

// The blue-hour sky of shot 2, painted as a linear HDR panorama: one asset is both the
// background and the image-based light. The analytic Atmosphere gives a flat lavender dome
// for a sun at or below the horizon, with no gradient and no lit cloud, so the dawn is
// authored instead: a deep blue zenith, a rose band where the sun will rise and thin
// streaks of cloud catching it.
export const DAWN_SKY_PACKAGE = definePackageId('019fb7ce-4700-7000-8000-000000000000');
export const DAWN_SKY = AssetGuid.format(AssetGuid.derive(DAWN_SKY_PACKAGE, 'equirect/dawn'));

type Rgb = [number, number, number];
const mix3 = (a: Rgb, b: Rgb, t: number): Rgb => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];

/** IEEE half float bits of a non-negative finite number. */
function half(value: number): number {
  const f = new Float32Array([Math.min(65000, Math.max(0, value))]);
  const x = new Uint32Array(f.buffer)[0] ?? 0;
  const exp = ((x >> 23) & 0xff) - 112;
  const mant = x & 0x7fffff;
  if (exp <= 0) return exp < -10 ? 0 : (mant | 0x800000) >> (14 - exp);
  return (exp << 10) | (mant >> 13);
}

/** Radiance of the dawn sky toward the unit direction (x, y, z). */
/** Horizontal direction of the upper-left sky in shot 2 (yaw 41 degrees, 0.4 of the half width left). */
const SHOT2_SKY = [0.455, -0.89] as const;

export function dawnRadiance(x: number, y: number, z: number): Rgb {
  const sun = LIGHTINGS.dawn.sunDirection;
  const sl = Math.hypot(sun[0], sun[2]) || 1;
  const hl = Math.hypot(x, z) || 1e-6;
  // 1 toward the azimuth of the coming sun, -1 opposite.
  const toward = (x * -sun[0] + z * -sun[2]) / (sl * hl);
  const up = Math.max(0, y);
  const glow = smoothstep(0.1, 1, toward) ** 1.6;
  let c = mix3([0.3, 0.37, 0.56], [0.035, 0.065, 0.17], smoothstep(0, 0.75, up) ** 0.62);
  // The rose band low over the sunrise, a paler apricot core right on the horizon.
  // Round 39: hugging the horizon (was 0.3 wide): from shot 2's new site the sky over the
  // vista at 6 to 12 degrees read flat salmon (rgb 233/206/201); the concept's runs from pink
  // over the peaks up into lavender-blue (184/183/210, then 158/184/227).
  const band = Math.exp(-((up / 0.11) ** 2));
  c = mix3(c, [1.05, 0.52, 0.5], band * glow * 0.85);
  c = mix3(c, [1.5, 0.95, 0.62], Math.exp(-((up / 0.06) ** 2)) * glow ** 2 * 0.8);
  // The afterglow over the mountains shot 2 frames at its upper left (concept: a pink-orange
  // band behind the peaks). The ridges there stand 10 to 15 degrees high, so the band sits
  // above them, toward the shot's left side, away from the coming sun.
  const left = (x * SHOT2_SKY[0] + z * SHOT2_SKY[1]) / hl;
  // Round 37: lower and narrower (was 0.23 / 0.09), so the band hugs the ridges and the sky
  // above it runs from pink up into blue (the round 36 frame read flat pink there).
  // Round 39: lower and weaker again (was 0.15 / 0.06 at 0.75): pitched 4.3 degrees down from
  // the new site, the band filled the frame's top-left (rgb 231/205/200; concept 159/180/219),
  // whose pink lies only just over the peaks.
  // Round 42: blue over shot 2's vista above the afterglow (concept: blue at the top of the
  // frame down to pink over the peaks; ours read flat lavender, rgb 204/187/200 against
  // 157/184/228). A narrow wedge of the panorama, so the image light barely moves.
  const vista = smoothstep(0.3, 0.75, left) * smoothstep(0.035, 0.13, up);
  c = mix3(c, [0.22, 0.35, 0.76], vista);
  const afterglow = smoothstep(0.78, 0.97, left) * Math.exp(-(((up - 0.1) / 0.04) ** 2));
  c = mix3(c, [0.95, 0.45, 0.36], afterglow * 0.6);
  c = mix3(c, [1.1, 0.62, 0.38], afterglow * Math.exp(-(((up - 0.09) / 0.025) ** 2)) * 0.45);
  // Streaks of cloud on a plane overhead: long along one axis, lit from below near the sun.
  if (y > 0.02) {
    const px = (x / (y + 0.12)) * 1.1;
    const pz = (z / (y + 0.12)) * 1.1;
    const a = px * 0.83 + pz * 0.55;
    const b = -px * 0.55 + pz * 0.83;
    const cover = fbm2(a * 0.28 + 3, b * 1.5 + 7, 5, 811) * 0.5 + 0.5;
    const wisps = fbm2(a * 1.1, b * 5, 4, 823) * 0.5 + 0.5;
    const density = smoothstep(0.44, 0.66, cover * 0.75 + wisps * 0.25) * smoothstep(0.02, 0.12, y);
    // Round 37: the streaks over the afterglow catch its pink too.
    const lit = Math.max(glow * Math.exp(-((up / 0.55) ** 2)), 0.7 * smoothstep(0.7, 0.95, left) * Math.exp(-(((up - 0.25) / 0.15) ** 2)));
    const cloud = mix3([0.12, 0.14, 0.23], [1.5, 0.68, 0.58], lit);
    // Round 42: thinner streaks over shot 2's vista so its blue reads (concept: clear blue
    // with a few pink wisps there).
    c = mix3(c, cloud, density * 0.85 * (1 - 0.65 * vista));
  }
  if (y < 0) c = mix3(c, [0.07, 0.085, 0.12], smoothstep(0, -0.12, y));
  return c;
}

function dawnSky(width: number): EquirectAsset {
  const height = width / 2;
  const data = new Uint8Array(width * height * 8);
  const view = new DataView(data.buffer);
  for (let j = 0; j < height; j++) {
    const polar = ((j + 0.5) / height) * Math.PI;
    for (let i = 0; i < width; i++) {
      const az = ((i + 0.5) / width) * Math.PI * 2 - Math.PI;
      const c = dawnRadiance(Math.sin(polar) * Math.cos(az), Math.cos(polar), Math.sin(polar) * Math.sin(az));
      const o = (j * width + i) * 8;
      view.setUint16(o, half(c[0]), true);
      view.setUint16(o + 2, half(c[1]), true);
      view.setUint16(o + 4, half(c[2]), true);
      view.setUint16(o + 6, half(1), true);
    }
  }
  return { kind: 'equirect', width, height, format: 'rgba16float', colorSpace: 'linear', data };
}

export default definePack({
  schemaVersion: '2.0.0',
  packageId: DAWN_SKY_PACKAGE,
  name: 'Highlands / Dawn sky',
  build: () => ok({ 'equirect/dawn': dawnSky(2048) }),
});
