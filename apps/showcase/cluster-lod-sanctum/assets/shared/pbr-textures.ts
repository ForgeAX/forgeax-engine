// Deterministic tileable 512x512 PBR texture generator (albedo sRGB, tangent-space normal,
// glTF metallic-roughness) for the 4 Ancient Canyon Sanctum materials.
// Uses isotropic domain-warped fBm rock & metal fields so cylindrical columns, curved
// arch vaults, and oblique metric UVs stay free of artificial grid stripes.

import type { SanctumMaterialId } from './sanctum-archetypes.ts';
import { SANCTUM_PBR_TEXTURE_SIZE } from './presets.ts';

export interface ProceduralPbrTextureSet {
  readonly size: number;
  readonly albedo: Uint8Array;
  readonly normal: Uint8Array;
  readonly metallicRoughness: Uint8Array;
}

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = clamp01((x - edge0) / (edge1 - edge0 || 1));
  return t * t * (3 - 2 * t);
}

function linearToSrgbByte(v: number): number {
  const c = clamp01(v);
  const s = c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055;
  return Math.round(clamp01(s) * 255);
}

function hashLattice2D(ix: number, iy: number, period: number, seed: number): number {
  const x = ((ix % period) + period) % period;
  const y = ((iy % period) + period) % period;
  let h = (x * 374761393 + y * 668265263 + seed * 1442695041) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  h ^= h >>> 16;
  return (h >>> 0) / 4294967295;
}

function periodicValueNoise(u: number, v: number, freq: number, seed: number): number {
  const gx = u * freq;
  const gy = v * freq;
  const ix = Math.floor(gx);
  const iy = Math.floor(gy);
  const fx = gx - ix;
  const fy = gy - iy;
  const sx = fx * fx * (3 - 2 * fx);
  const sy = fy * fy * (3 - 2 * fy);
  const n00 = hashLattice2D(ix, iy, freq, seed);
  const n10 = hashLattice2D(ix + 1, iy, freq, seed);
  const n01 = hashLattice2D(ix, iy + 1, freq, seed);
  const n11 = hashLattice2D(ix + 1, iy + 1, freq, seed);
  return lerp(lerp(n00, n10, sx), lerp(n01, n11, sx), sy);
}

function periodicFbm(u: number, v: number, baseFreq: number, octaves: number, seed: number): number {
  let sum = 0;
  let amp = 0.5;
  let norm = 0;
  let freq = baseFreq;
  for (let o = 0; o < octaves; o++) {
    sum += amp * periodicValueNoise(u, v, freq, seed + o * 97);
    norm += amp;
    amp *= 0.5;
    freq *= 2;
  }
  return sum / (norm || 1);
}

interface TexelSurfaceSample {
  readonly height: number;
  readonly r: number;
  readonly g: number;
  readonly b: number;
  readonly roughness: number;
  readonly metallic: number;
}

function sampleCanyonSandstone(u: number, v: number): TexelSurfaceSample {
  const wx = periodicFbm(u, v, 4, 4, 11) - 0.5;
  const wy = periodicFbm(u, v, 4, 4, 29) - 0.5;
  const wu = u + wx * 0.22;
  const wv = v + wy * 0.22;
  const macro = periodicFbm(wu, wv, 6, 4, 47);
  const grain = periodicFbm(u, v, 28, 3, 73);
  const fissureRaw = Math.abs(periodicFbm(wu, wv, 10, 3, 101) - 0.5) * 2;
  const fissure = smoothstep(0.0, 0.13, fissureRaw);
  const ridge = 0.5 + 0.5 * Math.sin((macro * 3.6 + grain * 0.5) * Math.PI * 2);

  const height = clamp01((0.48 * macro + 0.24 * ridge + 0.28 * grain) * (0.48 + 0.52 * fissure));
  const tone = clamp01(macro * 0.62 + ridge * 0.23 + grain * 0.15);
  const ao = 0.58 + 0.42 * fissure;

  const r = lerp(0.36, 0.74, tone) * ao;
  const g = lerp(0.17, 0.42, tone) * ao;
  const b = lerp(0.09, 0.23, tone) * ao;
  const roughness = clamp01(0.92 - 0.14 * tone + 0.06 * (1 - fissure));
  return { height, r, g, b, roughness, metallic: 0.0 };
}

function sampleTempleLimestone(u: number, v: number): TexelSurfaceSample {
  const wx = periodicFbm(u, v, 5, 3, 131) - 0.5;
  const wy = periodicFbm(u, v, 5, 3, 149) - 0.5;
  const veinField = periodicFbm(u + wx * 0.18, v + wy * 0.18, 8, 4, 167);
  const finePores = periodicFbm(u, v, 32, 3, 193);
  const seamRaw = Math.abs(periodicFbm(u + wx * 0.1, v + wy * 0.1, 12, 3, 211) - 0.5) * 2;
  const seam = smoothstep(0.0, 0.09, seamRaw);
  const porePit = smoothstep(0.24, 0.55, finePores);

  const height = clamp01((0.52 * veinField + 0.28 * finePores + 0.2 * porePit) * (0.62 + 0.38 * seam));
  const shade = (0.72 + 0.28 * seam) * (0.86 + 0.14 * porePit);
  const warm = clamp01(veinField * 0.7 + finePores * 0.3);

  const r = lerp(0.54, 0.76, warm) * shade;
  const g = lerp(0.46, 0.66, warm) * shade;
  const b = lerp(0.34, 0.51, warm) * shade;
  const roughness = clamp01(0.84 - 0.22 * warm + 0.09 * (1 - seam));
  return { height, r, g, b, roughness, metallic: 0.0 };
}

function sampleVolcanicBasalt(u: number, v: number): TexelSurfaceSample {
  const coarse = periodicFbm(u, v, 6, 4, 223);
  const micro = periodicFbm(u, v, 28, 3, 251);
  const ridge = 1 - Math.abs(periodicFbm(u, v, 12, 3, 277) - 0.5) * 2;
  const fracture = 1 - smoothstep(0.75, 0.96, ridge) * 0.52;
  const height = clamp01((0.46 * coarse + 0.34 * micro + 0.2 * (1 - ridge)) * fracture);

  const mineral = smoothstep(0.72, 0.94, micro) * 0.07;
  const base = lerp(0.075, 0.19, coarse * 0.62 + micro * 0.38) * fracture;
  const r = clamp01(base * 0.95 + mineral);
  const g = clamp01(base * 1.0 + mineral);
  const b = clamp01(base * 1.14 + mineral * 1.18);
  const roughness = clamp01(0.42 + 0.28 * (1 - micro) + 0.14 * (1 - fracture));
  return { height, r, g, b, roughness, metallic: 0.08 };
}

function sampleWeatheredBronze(u: number, v: number): TexelSurfaceSample {
  const wx = periodicFbm(u, v, 6, 3, 307) - 0.5;
  const wy = periodicFbm(u, v, 6, 3, 331) - 0.5;
  const hammer = periodicFbm(u + wx * 0.14, v + wy * 0.14, 10, 4, 353);
  const micro = periodicFbm(u, v, 32, 3, 379);
  const filigRaw = Math.abs(periodicFbm(u + wx * 0.08, v + wy * 0.08, 16, 3, 401) - 0.5) * 2;
  const relief = smoothstep(0.06, 0.28, filigRaw);
  const height = clamp01(0.5 * hammer + 0.24 * micro + 0.26 * relief);

  const cavity = clamp01(1 - height);
  const patinaMask = smoothstep(0.48, 0.76, cavity * 0.78 + (1 - hammer) * 0.32);
  const bronzeR = lerp(0.56, 0.88, hammer * 0.68 + micro * 0.32);
  const bronzeG = lerp(0.41, 0.66, hammer * 0.68 + micro * 0.32);
  const bronzeB = lerp(0.19, 0.34, hammer * 0.68 + micro * 0.32);

  const r = lerp(bronzeR, 0.14, patinaMask);
  const g = lerp(bronzeG, 0.38, patinaMask);
  const b = lerp(bronzeB, 0.33, patinaMask);
  const metallic = clamp01(lerp(0.9, 0.22, patinaMask));
  const roughness = clamp01(lerp(0.24, 0.74, patinaMask) + 0.07 * (1 - micro));
  return { height, r, g, b, roughness, metallic };
}

function sampleMaterialAt(id: SanctumMaterialId, u: number, v: number): TexelSurfaceSample {
  switch (id) {
    case 'canyon-sandstone':
      return sampleCanyonSandstone(u, v);
    case 'temple-limestone':
      return sampleTempleLimestone(u, v);
    case 'volcanic-basalt':
      return sampleVolcanicBasalt(u, v);
    case 'weathered-bronze':
      return sampleWeatheredBronze(u, v);
  }
}

function normalStrengthForMaterial(id: SanctumMaterialId): number {
  switch (id) {
    case 'canyon-sandstone':
      return 2.4;
    case 'temple-limestone':
      return 2.0;
    case 'volcanic-basalt':
      return 2.2;
    case 'weathered-bronze':
      return 2.1;
  }
}

const cachedSets = new Map<string, ProceduralPbrTextureSet>();

export function generateSanctumProceduralPbrSet(
  materialId: SanctumMaterialId,
  size: number = SANCTUM_PBR_TEXTURE_SIZE,
): ProceduralPbrTextureSet {
  const cacheKey = `${materialId}:${size}`;
  const hit = cachedSets.get(cacheKey);
  if (hit !== undefined) return hit;

  const pixelCount = size * size;
  const heights = new Float32Array(pixelCount);
  const albedo = new Uint8Array(pixelCount * 4);
  const normal = new Uint8Array(pixelCount * 4);
  const metallicRoughness = new Uint8Array(pixelCount * 4);

  for (let y = 0; y < size; y++) {
    const v = (y + 0.5) / size;
    for (let x = 0; x < size; x++) {
      const u = (x + 0.5) / size;
      const idx = y * size + x;
      const s = sampleMaterialAt(materialId, u, v);
      heights[idx] = s.height;
      const o = idx * 4;
      albedo[o] = linearToSrgbByte(s.r);
      albedo[o + 1] = linearToSrgbByte(s.g);
      albedo[o + 2] = linearToSrgbByte(s.b);
      albedo[o + 3] = 255;

      metallicRoughness[o] = 255;
      metallicRoughness[o + 1] = Math.round(clamp01(s.roughness) * 255);
      metallicRoughness[o + 2] = Math.round(clamp01(s.metallic) * 255);
      metallicRoughness[o + 3] = 255;
    }
  }

  const strength = normalStrengthForMaterial(materialId) * (size / 256);
  const mask = size - 1;
  for (let y = 0; y < size; y++) {
    const ym = ((y - 1) & mask) * size;
    const yp = ((y + 1) & mask) * size;
    const yc = y * size;
    for (let x = 0; x < size; x++) {
      const xm = (x - 1) & mask;
      const xp = (x + 1) & mask;
      const dhdx = ((heights[yc + xp] as number) - (heights[yc + xm] as number)) * strength;
      const dhdy = ((heights[yp + x] as number) - (heights[ym + x] as number)) * strength;
      const nx = -dhdx;
      const ny = -dhdy;
      const nz = 1.0;
      const invLen = 1 / Math.hypot(nx, ny, nz);
      const o = (yc + x) * 4;
      normal[o] = Math.round((nx * invLen * 0.5 + 0.5) * 255);
      normal[o + 1] = Math.round((ny * invLen * 0.5 + 0.5) * 255);
      normal[o + 2] = Math.round((nz * invLen * 0.5 + 0.5) * 255);
      normal[o + 3] = 255;
    }
  }

  const set: ProceduralPbrTextureSet = { size, albedo, normal, metallicRoughness };
  cachedSets.set(cacheKey, set);
  return set;
}
