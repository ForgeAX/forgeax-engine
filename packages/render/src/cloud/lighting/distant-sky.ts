import { type AtmosphereOptics, groundSolarTransmittance } from '../../environment/ground-solar';
import type { CloudSyncSun } from '../../kernel/ecs-cloud-sync';

function evalDistantSkyLightCpu(
  sun: CloudSyncSun,
  planetRadiusMeters: number,
  atmosphereHeightMeters: number,
  rayleighScattering: readonly [number, number, number],
  rayleighScaleHeightMeters: number,
  mieScattering: number,
  mieAbsorption: number,
  mieScaleHeightMeters: number,
  absorption: readonly [number, number, number],
  absorptionPeakHeightMeters: number,
  absorptionHalfWidthMeters: number,
): readonly [number, number, number] {
  // Matches `atmosphere_ue5_distant_sky_ray` in `packages/shader/src/atmosphere-table-kernels.wgsl`:
  // spherical average at 6 km altitude with isotropic phase 1/(4*PI).
  const bottomR = Math.max(planetRadiusMeters * 0.001, 1);
  const atmoH = Math.max(atmosphereHeightMeters * 0.001, 0.1);
  const topR = bottomR + atmoH;
  const originY = bottomR + Math.min(6.0, atmoH * 0.5);
  const rScat0 = rayleighScattering[0] * 1000;
  const rScat1 = rayleighScattering[1] * 1000;
  const rScat2 = rayleighScattering[2] * 1000;
  const rScale = Math.max(rayleighScaleHeightMeters * 0.001, 1e-3);
  const mScat = mieScattering * 1000;
  const mExt = (mieScattering + mieAbsorption) * 1000;
  const mScale = Math.max(mieScaleHeightMeters * 0.001, 1e-3);
  const ozAbs0 = absorption[0] * 1000;
  const ozAbs1 = absorption[1] * 1000;
  const ozAbs2 = absorption[2] * 1000;
  const ozPeak = absorptionPeakHeightMeters * 0.001;
  const ozHalf = Math.max(absorptionHalfWidthMeters * 0.001, 1e-3);
  const isoPhase = 1 / (4 * Math.PI);

  const sx = sun.towardSun[0];
  const sy = sun.towardSun[1];
  const sz = sun.towardSun[2];
  const lightR = sun.color[0] * Math.max(sun.intensity, 0);
  const lightG = sun.color[1] * Math.max(sun.intensity, 0);
  const lightB = sun.color[2] * Math.max(sun.intensity, 0);

  let solR = 1;
  let solG = 1;
  let solB = 1;
  const evalSolar = (px: number, py: number, pz: number): void => {
    const radial = Math.hypot(px, py, pz);
    const proj = px * sx + py * sy + pz * sz;
    const cGround = (radial - bottomR) * (radial + bottomR);
    const discG = proj * proj - cGround;
    if (discG > 0 && -proj - Math.sqrt(discG) > 0) {
      solR = 0;
      solG = 0;
      solB = 0;
      return;
    }
    const cTop = (radial - topR) * (radial + topR);
    const discT = proj * proj - cTop;
    if (!(discT > 0)) {
      solR = 1;
      solG = 1;
      solB = 1;
      return;
    }
    const segLen = Math.max(-proj + Math.sqrt(discT), 0);
    const ds = segLen / 4;
    let tr = 0;
    let tg = 0;
    let tb = 0;
    for (let k = 0; k < 4; k++) {
      const t = (k + 0.5) * ds;
      const h = Math.max(Math.hypot(px + sx * t, py + sy * t, pz + sz * t) - bottomR, 0);
      const er = Math.exp(-h / rScale);
      const em = Math.exp(-h / mScale);
      const eo = Math.max(0, 1 - Math.abs(h - ozPeak) / ozHalf);
      tr += (rScat0 * er + mExt * em + ozAbs0 * eo) * ds;
      tg += (rScat1 * er + mExt * em + ozAbs1 * eo) * ds;
      tb += (rScat2 * er + mExt * em + ozAbs2 * eo) * ds;
    }
    solR = Math.exp(-tr);
    solG = Math.exp(-tg);
    solB = Math.exp(-tb);
  };

  const rayCount = 16;
  const stepCount = 6;
  let sumR = 0;
  let sumG = 0;
  let sumB = 0;
  for (let i = 0; i < rayCount; i++) {
    const z = 1 - (2 * (i + 0.5)) / rayCount;
    const phi = i * 2.39996322973;
    const r = Math.sqrt(Math.max(0, 1 - z * z));
    const dx = r * Math.cos(phi);
    const dy = z;
    const dz = r * Math.sin(phi);
    const proj = originY * dy;
    const cTop = (originY - topR) * (originY + topR);
    const discTop = proj * proj - cTop;
    if (!(discTop > 0)) continue;
    let segLen = Math.max(-proj + Math.sqrt(discTop), 0);
    const cGround = (originY - bottomR) * (originY + bottomR);
    const discG = proj * proj - cGround;
    if (discG > 0) {
      const hitG = -proj - Math.sqrt(discG);
      if (hitG > 0) segLen = Math.min(segLen, hitG);
    }
    if (segLen <= 0) continue;
    const ds = segLen / stepCount;
    let trR = 1;
    let trG = 1;
    let trB = 1;
    let lumR = 0;
    let lumG = 0;
    let lumB = 0;
    for (let s = 0; s < stepCount; s++) {
      const t = (s + 0.5) * ds;
      const px = dx * t;
      const py = originY + dy * t;
      const pz = dz * t;
      const h = Math.max(Math.hypot(px, py, pz) - bottomR, 0);
      const er = Math.exp(-h / rScale);
      const em = Math.exp(-h / mScale);
      const eo = Math.max(0, 1 - Math.abs(h - ozPeak) / ozHalf);
      const scR = rScat0 * er + mScat * em;
      const scG = rScat1 * er + mScat * em;
      const scB = rScat2 * er + mScat * em;
      const exR = rScat0 * er + mExt * em + ozAbs0 * eo;
      const exG = rScat1 * er + mExt * em + ozAbs1 * eo;
      const exB = rScat2 * er + mExt * em + ozAbs2 * eo;
      evalSolar(px, py, pz);
      const intR = exR > 1e-6 ? (1 - Math.exp(-exR * ds)) / exR : ds;
      const intG = exG > 1e-6 ? (1 - Math.exp(-exG * ds)) / exG : ds;
      const intB = exB > 1e-6 ? (1 - Math.exp(-exB * ds)) / exB : ds;
      lumR += trR * scR * isoPhase * lightR * solR * intR;
      lumG += trG * scG * isoPhase * lightG * solG * intG;
      lumB += trB * scB * isoPhase * lightB * solB * intB;
      trR *= Math.exp(-exR * ds);
      trG *= Math.exp(-exG * ds);
      trB *= Math.exp(-exB * ds);
    }
    sumR += lumR;
    sumG += lumG;
    sumB += lumB;
  }
  return [sumR / rayCount, sumG / rayCount, sumB / rayCount];
}

type Rgb = readonly [number, number, number];

/** Cache one physical lighting environment per renderer; wind-only edits do not change it. */
export class CloudAtmosphereLighting {
  private readonly previous = new Float64Array(22);
  private readonly current = new Float64Array(22);
  private result?: { readonly skyRadiance: Rgb; readonly sunIlluminance: Rgb };

  sample(a: AtmosphereOptics, sun: CloudSyncSun) {
    const k = this.current;
    k.set(sun.towardSun, 0);
    k.set(sun.color, 3);
    k[6] = sun.intensity;
    k[7] = a.planetRadius;
    k[8] = a.atmosphereHeight;
    k.set(a.rayleighScattering, 9);
    k[12] = a.rayleighScaleHeight;
    k[13] = a.mieScattering;
    k[14] = a.mieAbsorption;
    k[15] = a.mieScaleHeight;
    k.set(a.absorption, 16);
    k[19] = a.absorptionPeakHeight;
    k[20] = a.absorptionHalfWidth;
    k[21] = a.transmittanceMinLightElevationDegrees ?? -90;
    if (this.result !== undefined && k.every((value, i) => value === this.previous[i]))
      return this.result;
    const solar = groundSolarTransmittance(a, sun.towardSun);
    this.previous.set(k);
    this.result = {
      skyRadiance: evalDistantSkyLightCpu(
        sun,
        a.planetRadius,
        a.atmosphereHeight,
        a.rayleighScattering,
        a.rayleighScaleHeight,
        a.mieScattering,
        a.mieAbsorption,
        a.mieScaleHeight,
        a.absorption,
        a.absorptionPeakHeight,
        a.absorptionHalfWidth,
      ),
      sunIlluminance: [
        sun.color[0] * sun.intensity * solar[0],
        sun.color[1] * sun.intensity * solar[1],
        sun.color[2] * sun.intensity * solar[2],
      ],
    };
    return this.result;
  }
}
