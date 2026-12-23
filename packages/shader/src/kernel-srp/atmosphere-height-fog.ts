import type { KernelStandardAtmosphereAerialInput } from './types.js';

const INV_FOUR_PI = 1 / (4 * Math.PI);
const GOLDEN_ANGLE = 2.399963229728653;

interface AtmosphereOpticsKm {
  readonly bottomR: number;
  readonly topR: number;
  readonly rScat: readonly [number, number, number];
  readonly rScale: number;
  readonly mScat: number;
  readonly mExt: number;
  readonly mScale: number;
  readonly ozAbs: readonly [number, number, number];
  readonly ozPeak: number;
  readonly ozHalf: number;
  readonly sx: number;
  readonly sy: number;
  readonly sz: number;
}

function toOpticsKm(aerial: KernelStandardAtmosphereAerialInput): AtmosphereOpticsKm {
  const bottomR = Math.max(aerial.planetRadius * 0.001, 1);
  const atmoH = Math.max(aerial.atmosphereHeight * 0.001, 0.1);
  const len =
    Math.hypot(aerial.sunDirection[0], aerial.sunDirection[1], aerial.sunDirection[2]) || 1;
  return {
    bottomR,
    topR: bottomR + atmoH,
    rScat: [
      aerial.rayleighScattering[0] * 1000,
      aerial.rayleighScattering[1] * 1000,
      aerial.rayleighScattering[2] * 1000,
    ],
    rScale: Math.max(aerial.rayleighScaleHeight * 0.001, 1e-3),
    mScat: aerial.mieScattering * 1000,
    mExt: (aerial.mieScattering + aerial.mieAbsorption) * 1000,
    mScale: Math.max(aerial.mieScaleHeight * 0.001, 1e-3),
    ozAbs: [aerial.absorption[0] * 1000, aerial.absorption[1] * 1000, aerial.absorption[2] * 1000],
    ozPeak: aerial.absorptionPeakHeight * 0.001,
    ozHalf: Math.max(aerial.absorptionHalfWidth * 0.001, 1e-3),
    sx: aerial.sunDirection[0] / len,
    sy: aerial.sunDirection[1] / len,
    sz: aerial.sunDirection[2] / len,
  };
}

function evalSolarTransmittance(
  opt: AtmosphereOpticsKm,
  px: number,
  py: number,
  pz: number,
  steps: number,
  out: [number, number, number],
): void {
  const radial = Math.hypot(px, py, pz);
  const proj = px * opt.sx + py * opt.sy + pz * opt.sz;
  const discG = proj * proj - (radial - opt.bottomR) * (radial + opt.bottomR);
  if (discG > 0 && -proj - Math.sqrt(discG) > 0) {
    out[0] = 0;
    out[1] = 0;
    out[2] = 0;
    return;
  }
  const discT = proj * proj - (radial - opt.topR) * (radial + opt.topR);
  if (!(discT > 0)) {
    out[0] = 1;
    out[1] = 1;
    out[2] = 1;
    return;
  }
  const ds = Math.max(-proj + Math.sqrt(discT), 0) / steps;
  let tr = 0;
  let tg = 0;
  let tb = 0;
  for (let k = 0; k < steps; k++) {
    const t = (k + 0.5) * ds;
    const h = Math.max(
      Math.hypot(px + opt.sx * t, py + opt.sy * t, pz + opt.sz * t) - opt.bottomR,
      0,
    );
    const er = Math.exp(-h / opt.rScale);
    const em = Math.exp(-h / opt.mScale);
    const eo = Math.max(0, 1 - Math.abs(h - opt.ozPeak) / opt.ozHalf);
    tr += (opt.rScat[0] * er + opt.mExt * em + opt.ozAbs[0] * eo) * ds;
    tg += (opt.rScat[1] * er + opt.mExt * em + opt.ozAbs[1] * eo) * ds;
    tb += (opt.rScat[2] * er + opt.mExt * em + opt.ozAbs[2] * eo) * ds;
  }
  out[0] = Math.exp(-tr);
  out[1] = Math.exp(-tg);
  out[2] = Math.exp(-tb);
}

function evalDistantSkyUnit(opt: AtmosphereOpticsKm): readonly [number, number, number] {
  // Matches `atmosphere-compose.wgsl:34` / `atmosphere_ue5_distant_sky_ray`:
  // 16-ray Fibonacci spherical average at 6 km altitude with isotropic phase 1/(4*PI).
  const originY = opt.bottomR + Math.min(6.0, (opt.topR - opt.bottomR) * 0.5);
  const rayCount = 16;
  const stepCount = 6;
  const sol: [number, number, number] = [1, 1, 1];
  let sumR = 0;
  let sumG = 0;
  let sumB = 0;
  for (let i = 0; i < rayCount; i++) {
    const z = 1 - (2 * (i + 0.5)) / rayCount;
    const phi = i * GOLDEN_ANGLE;
    const r = Math.sqrt(Math.max(0, 1 - z * z));
    const dx = r * Math.cos(phi);
    const dy = z;
    const dz = r * Math.sin(phi);
    const proj = originY * dy;
    const discTop = proj * proj - (originY - opt.topR) * (originY + opt.topR);
    if (!(discTop > 0)) continue;
    let segLen = Math.max(-proj + Math.sqrt(discTop), 0);
    const discG = proj * proj - (originY - opt.bottomR) * (originY + opt.bottomR);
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
      const h = Math.max(Math.hypot(px, py, pz) - opt.bottomR, 0);
      const er = Math.exp(-h / opt.rScale);
      const em = Math.exp(-h / opt.mScale);
      const eo = Math.max(0, 1 - Math.abs(h - opt.ozPeak) / opt.ozHalf);
      const scR = opt.rScat[0] * er + opt.mScat * em;
      const scG = opt.rScat[1] * er + opt.mScat * em;
      const scB = opt.rScat[2] * er + opt.mScat * em;
      const exR = opt.rScat[0] * er + opt.mExt * em + opt.ozAbs[0] * eo;
      const exG = opt.rScat[1] * er + opt.mExt * em + opt.ozAbs[1] * eo;
      const exB = opt.rScat[2] * er + opt.mExt * em + opt.ozAbs[2] * eo;
      evalSolarTransmittance(opt, px, py, pz, 4, sol);
      const stR = Math.exp(-exR * ds);
      const stG = Math.exp(-exG * ds);
      const stB = Math.exp(-exB * ds);
      const intR = exR > 1e-12 ? (1 - stR) / exR : ds;
      const intG = exG > 1e-12 ? (1 - stG) / exG : ds;
      const intB = exB > 1e-12 ? (1 - stB) / exB : ds;
      lumR += trR * scR * INV_FOUR_PI * sol[0] * intR;
      lumG += trG * scG * INV_FOUR_PI * sol[1] * intG;
      lumB += trB * scB * INV_FOUR_PI * sol[2] * intB;
      trR *= stR;
      trG *= stG;
      trB *= stB;
    }
    sumR += lumR;
    sumG += lumG;
    sumB += lumB;
  }
  return [sumR / rayCount, sumG / rayCount, sumB / rayCount];
}

const ZERO_RGB: readonly [number, number, number] = Object.freeze([0, 0, 0]);
const cachedKey = new Float64Array(20);
const nextKey = new Float64Array(20);
let hasCache = false;
let cachedResult: readonly [number, number, number] = ZERO_RGB;

const skyMeanCachedKey = new Float64Array(20);
const skyMeanNextKey = new Float64Array(20);
let hasSkyMeanCache = false;
let cachedSkyMeanResult: readonly [number, number, number] = ZERO_RGB;

function fillCacheKey(target: Float64Array, a: KernelStandardAtmosphereAerialInput): void {
  target[0] = a.sunDirection[0];
  target[1] = a.sunDirection[1];
  target[2] = a.sunDirection[2];
  target[3] = a.sunColor[0];
  target[4] = a.sunColor[1];
  target[5] = a.sunColor[2];
  target[6] = a.sunIntensity;
  target[7] = a.exposureScale;
  target[8] = a.planetRadius;
  target[9] = a.atmosphereHeight;
  target[10] = a.rayleighScattering[0];
  target[11] = a.rayleighScattering[1];
  target[12] = a.rayleighScattering[2];
  target[13] = a.rayleighScaleHeight;
  target[14] = a.mieScattering;
  target[15] = a.mieAbsorption;
  target[16] = a.mieScaleHeight;
  target[17] = a.absorption[0];
  target[18] = a.absorption[1];
  target[19] = a.absorption[2];
}

function matchesCachedInputs(a: KernelStandardAtmosphereAerialInput): boolean {
  fillCacheKey(nextKey, a);
  if (!hasCache) return false;
  for (let i = 0; i < nextKey.length; i++) {
    if (cachedKey[i] !== nextKey[i]) return false;
  }
  return true;
}

function commitCacheKey(): void {
  cachedKey.set(nextKey);
  hasCache = true;
}

function matchesSkyMeanCachedInputs(a: KernelStandardAtmosphereAerialInput): boolean {
  fillCacheKey(skyMeanNextKey, a);
  if (!hasSkyMeanCache) return false;
  for (let i = 0; i < skyMeanNextKey.length; i++) {
    if (skyMeanCachedKey[i] !== skyMeanNextKey[i]) return false;
  }
  return true;
}

/**
 * Computes spherical-mean distant sky radiance (`1 / (4 * PI) * integral(L_sky dOmega)`) for
 * physical Atmosphere skylight ambient inscattering (UE 5.9 `VolumetricFog.usf:1045-1065` /
 * `SkyAtmosphere` distant sky light) without gating on height-fog aerial flags.
 */
export function computeAtmosphereSkyMeanRadiance(
  aerial: KernelStandardAtmosphereAerialInput | undefined,
): readonly [number, number, number] {
  if (aerial === undefined) return ZERO_RGB;
  const scale = Math.max(aerial.sunIntensity, 0) * Math.max(aerial.exposureScale, 0);
  if (!(scale > 0)) return ZERO_RGB;
  if (matchesSkyMeanCachedInputs(aerial)) return cachedSkyMeanResult;

  const opt = toOpticsKm(aerial);
  const distantUnit = evalDistantSkyUnit(opt);
  const r = Math.max(0, distantUnit[0] * aerial.sunColor[0] * scale);
  const g = Math.max(0, distantUnit[1] * aerial.sunColor[1] * scale);
  const b = Math.max(0, distantUnit[2] * aerial.sunColor[2] * scale);

  skyMeanCachedKey.set(skyMeanNextKey);
  hasSkyMeanCache = true;
  cachedSkyMeanResult = [r, g, b];
  return cachedSkyMeanResult;
}

/**
 * View-constant atmospheric height-fog inscattering matching UE 5.9.0 `HeightFogCommon.ush:191-196`
 * and `atmosphere-compose.wgsl:26-34` (`distantSkyLight * sunLuminance` without isotropic direct sun),
 * so Forward/SLW `apply_view_fog` shares the exact same sky-colored fog inscattering as opaque and sky.
 */
export function computeAtmosphereHeightFogContribution(
  aerial: KernelStandardAtmosphereAerialInput | undefined,
): readonly [number, number, number] {
  if (
    aerial === undefined ||
    aerial.skyAtmosphereAffectsHeightFog === false ||
    !(aerial.aerialPerspectiveDistanceScale > 0)
  )
    return ZERO_RGB;
  if (matchesCachedInputs(aerial)) return cachedResult;

  const opt = toOpticsKm(aerial);
  const scale = Math.max(aerial.sunIntensity, 0) * Math.max(aerial.exposureScale, 0);
  const lr = aerial.sunColor[0] * scale;
  const lg = aerial.sunColor[1] * scale;
  const lb = aerial.sunColor[2] * scale;
  const sunLum =
    lr === lg && lg === lb
      ? ([lr, lg, lb] as const)
      : (() => {
          const lum = lr * 0.2126 + lg * 0.7152 + lb * 0.0722;
          return [lum, lum, lum] as const;
        })();

  const distantUnit = evalDistantSkyUnit(opt);
  const r = distantUnit[0] * sunLum[0];
  const g = distantUnit[1] * sunLum[1];
  const b = distantUnit[2] * sunLum[2];

  commitCacheKey();
  cachedResult = [r, g, b];
  return cachedResult;
}
