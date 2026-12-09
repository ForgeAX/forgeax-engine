// UE5-aligned Single-Layer Water (SLW) shader, Gerstner WaveSet packer, graded WaterZone mesh,
// procedural ripple/porous-foam fallback textures, and Terrain bathymetry (`WaterInfo`) baker
// for `EcsWaterSync` on `KernelStandardSceneRenderer`.

import { runtimeAssetReference } from '@forgeax/engine-assets-runtime/internal';
import type { World } from '@forgeax/engine-ecs';
import {
  buildKernel4BglCustomSurfaceWgsl,
  type KernelCustomMaterialLayoutEntry,
  type KernelSceneSource,
} from '@forgeax/engine-render-kernel';
import { GlobalTransform, Transform } from '@forgeax/engine-scene';
import { Terrain } from '@forgeax/engine-terrain';
import type {
  AssetHandle,
  MaterialAsset,
  MaterialValue,
  TerrainAsset,
  TextureAsset,
  WaterBodyAsset,
  WaterWaveSetAsset,
} from '@forgeax/engine-types';
import { type CookedGerstnerWave, cookGerstnerWaveSet } from '@forgeax/engine-water';
import { writePoseMatrixAt } from './ecs-extract';

export const MAX_KERNEL_GERSTNER_WAVES = 16;
export const WATER_SLW_WAVE_BASE_VEC4 = 14;
/** First of the two fluid-field vectors: grid (centre x, z, 1 / extent x, z), then x = active. */
export const WATER_SLW_FLUID_VEC4 = WATER_SLW_WAVE_BASE_VEC4 + MAX_KERNEL_GERSTNER_WAVES * 2;
/** Ocean patch field: (1 / tile length m, normal strength, active, 0). */
export const WATER_SLW_OCEAN_VEC4 = WATER_SLW_FLUID_VEC4 + 2;
/** Bed: x = the body's level minus the level the bed's depths are measured from, m. */
export const WATER_SLW_BED_VEC4 = WATER_SLW_OCEAN_VEC4 + 1;
/**
 * Ocean patch anchor: xy = where the field's first texel corner lies, in tile lengths; z = 1
 * when the field's height also moves the surface; w = 1 for a field with a place in the world,
 * which is not there outside its domain, and 2 when that field's foam is bound too.
 */
export const WATER_SLW_OCEAN_ORIGIN_VEC4 = WATER_SLW_BED_VEC4 + 1;
/** Tiled normal detail field: (1 / tile length m, normal strength, active, 0). */
export const WATER_SLW_OCEAN_DETAIL_VEC4 = WATER_SLW_OCEAN_ORIGIN_VEC4 + 1;
export const WATER_SLW_EXTRA_VEC4_COUNT = WATER_SLW_OCEAN_DETAIL_VEC4 + 1;
export const WATER_DEFAULT_FOAM_TEX_KEY = 'ecs.water:default-porous-foam';
export const WATER_DEFAULT_NORMAL_TEX_KEY = 'ecs.water:default-ripple-normal';
export const WATER_DEFAULT_BATHY_TEX_KEY = 'ecs.water:default-bathymetry';

export const WATER_BATHYMETRY_LAYOUT: readonly KernelCustomMaterialLayoutEntry[] = [
  { binding: 1, visibility: 'fragment', kind: 'texture-2d' },
  { binding: 2, visibility: 'fragment', kind: 'sampler-filtering' },
  { binding: 3, visibility: 'fragment', kind: 'texture-2d' },
  { binding: 4, visibility: 'fragment', kind: 'texture-2d' },
  { binding: 5, visibility: 'fragment', kind: 'texture-2d' },
  { binding: 6, visibility: 'fragment', kind: 'texture-2d' },
  { binding: 7, visibility: 'vertex-fragment', kind: 'texture-2d' },
  // Fluid simulation field: R height in meters, G foam, BA surface slope.
  { binding: 8, visibility: 'vertex-fragment', kind: 'texture-2d' },
  // World ocean patch field: RGB +Y-up normal, A height in meters.
  { binding: 9, visibility: 'vertex-fragment', kind: 'texture-2d' },
  // Foam of a World ocean patch field that has a place in the world: R in [0, 1].
  { binding: 10, visibility: 'fragment', kind: 'texture-2d' },
  // Tiled normal detail field of a World ocean patch: RGB +Y-up normal.
  { binding: 11, visibility: 'fragment', kind: 'texture-2d' },
];

export interface WaterRegistryLike {
  findByGuid?(guid: string): AssetHandle | undefined;
  revision(
    handle: AssetHandle,
  ): { readonly ok: true; readonly value: number } | { readonly ok: false };
  snapshot(handle: AssetHandle):
    | {
        readonly ok: true;
        readonly value: {
          read<T>(h: number): { readonly ok: true; readonly value: T } | { readonly ok: false };
          dispose(): void;
        };
      }
    | { readonly ok: false };
}

export function resolveWaterRegistryGuid(
  registry: WaterRegistryLike,
  guid: string,
): AssetHandle | undefined {
  if (!guid) return undefined;
  const viaRuntime = runtimeAssetReference(
    registry as unknown as Parameters<typeof runtimeAssetReference>[0],
    guid,
  );
  if (viaRuntime !== undefined) return viaRuntime as AssetHandle;
  return registry.findByGuid?.(guid);
}

export function readWaterRegistryAsset<T>(
  registry: WaterRegistryLike,
  handle: AssetHandle,
): T | undefined {
  const snapRes = registry.snapshot(handle);
  if (!snapRes.ok) return undefined;
  try {
    const readRes = snapRes.value.read<T>(Number(handle));
    return readRes.ok ? readRes.value : undefined;
  } finally {
    snapRes.value.dispose();
  }
}

function hash2d(ix: number, iy: number, seed: number): number {
  let n = (Math.imul(ix, 374761393) + Math.imul(iy, 668265263) + Math.imul(seed, 1442695041)) | 0;
  n = Math.imul(n ^ (n >>> 13), 1274126177);
  return ((n ^ (n >>> 16)) >>> 0) / 4294967295;
}

function periodicWorleyF1(u: number, v: number, cells: number, seed: number): number {
  const px = u * cells;
  const py = v * cells;
  const bx = Math.floor(px);
  const by = Math.floor(py);
  let d1 = 8;
  for (let dy = -1; dy <= 1; dy++) {
    for (let dx = -1; dx <= 1; dx++) {
      const cx = (((bx + dx) % cells) + cells) % cells;
      const cy = (((by + dy) % cells) + cells) % cells;
      const fx = bx + dx + 0.15 + 0.7 * hash2d(cx, cy, seed);
      const fy = by + dy + 0.15 + 0.7 * hash2d(cx, cy, seed + 31);
      const distSq = (px - fx) * (px - fx) + (py - fy) * (py - fy);
      if (distSq < d1) d1 = distSq;
    }
  }
  return Math.sqrt(d1);
}

/** Procedural porous cellular surf foam (webbed bubble rims + dark open pores so foam never forms solid white sheets). */
export function buildDefaultPorousFoamRgba(size = 64): Uint8Array {
  const data = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) {
    const v = y / size;
    for (let x = 0; x < size; x++) {
      const u = x / size;
      const fCoarse = periodicWorleyF1(u, v, 7, 11);
      const fMid = periodicWorleyF1(u, v, 15, 29);
      const fFine = periodicWorleyF1(u, v, 29, 53);
      const web =
        Math.max(0, Math.min(1, (fCoarse - 0.18) / 0.42)) * 0.52 +
        Math.max(0, Math.min(1, (fMid - 0.14) / 0.44)) * 0.31 +
        Math.max(0, Math.min(1, (fFine - 0.1) / 0.46)) * 0.17;
      const byte = Math.round(web ** 1.35 * 255);
      const o = (y * size + x) * 4;
      data[o] = byte;
      data[o + 1] = byte;
      data[o + 2] = byte;
      data[o + 3] = 255;
    }
  }
  return data;
}

/** Procedural tileable capillary ripple normal map (`rgba8unorm` tangent-space normal). */
export function buildDefaultWaterNormalRgba(size = 64): Uint8Array {
  const data = new Uint8Array(size * size * 4);
  const tau = Math.PI * 2;
  const hAt = (u: number, v: number): number =>
    0.42 * Math.sin(tau * (u * 3 + v * 2)) +
    0.31 * Math.cos(tau * (u * -4 + v * 5) + 0.7) +
    0.17 * Math.sin(tau * (u * 7 - v * 6) + 1.9) +
    0.1 * Math.cos(tau * (u * 11 + v * 9) - 0.8);
  const step = 1 / size;
  const invTwoStep = 1 / (2 * step);
  const heightScale = 0.055;
  for (let y = 0; y < size; y++) {
    const v = y / size;
    for (let x = 0; x < size; x++) {
      const u = x / size;
      const dx = (hAt(u + step, v) - hAt(u - step, v)) * invTwoStep * heightScale;
      const dy = (hAt(u, v + step) - hAt(u, v - step)) * invTwoStep * heightScale;
      const len = Math.hypot(dx, dy, 1) || 1;
      const o = (y * size + x) * 4;
      data[o] = Math.round(((-dx / len) * 0.5 + 0.5) * 255);
      data[o + 1] = Math.round(((-dy / len) * 0.5 + 0.5) * 255);
      data[o + 2] = Math.round(((1 / len) * 0.5 + 0.5) * 255);
      data[o + 3] = 255;
    }
  }
  return data;
}

/** Builds a crack-free C^infinity graded ocean grid: dense inner resolution over `innerSpan` smoothly expanding to `outerSpan`. */
export function buildGradedOceanGridPositionsAndIndices(
  centerX: number,
  centerZ: number,
  innerSpanX: number,
  innerSpanZ: number,
  outerSpanX: number,
  outerSpanZ: number,
  y: number,
  segs = 96,
): {
  readonly positions: Float32Array;
  readonly normals: Float32Array;
  readonly uvs: Float32Array;
  readonly indices: Uint32Array;
} {
  const vx = segs + 1;
  const count = vx * vx;
  const positions = new Float32Array(count * 3);
  const normals = new Float32Array(count * 3);
  const uvs = new Float32Array(count * 2);
  const indices = new Uint32Array(segs * segs * 6);
  const halfInX = Math.max(8, innerSpanX * 0.5);
  const halfInZ = Math.max(8, innerSpanZ * 0.5);
  const halfOutX = Math.max(halfInX, outerSpanX * 0.5);
  const halfOutZ = Math.max(halfInZ, outerSpanZ * 0.5);
  const knee = 0.75;

  const mapCoord = (t01: number, halfIn: number, halfOut: number): number => {
    const s = t01 * 2 - 1;
    const a = Math.abs(s);
    const sign = s < 0 ? -1 : 1;
    if (a <= knee || halfOut <= halfIn + 1e-3) {
      return sign * (a / knee) * halfIn;
    }
    const u = (a - knee) / (1 - knee);
    const tailSlope = halfIn / knee;
    const extra = Math.max(0, halfOut - halfIn);
    return (
      sign *
      (halfIn +
        tailSlope * (1 - knee) * u +
        Math.max(0, extra - tailSlope * (1 - knee)) * u * u * u)
    );
  };

  for (let gz = 0; gz < vx; gz++) {
    const v = gz / segs;
    const z = centerZ + mapCoord(v, halfInZ, halfOutZ);
    for (let gx = 0; gx < vx; gx++) {
      const u = gx / segs;
      const x = centerX + mapCoord(u, halfInX, halfOutX);
      const i = gz * vx + gx;
      positions[i * 3] = x;
      positions[i * 3 + 1] = y;
      positions[i * 3 + 2] = z;
      normals[i * 3 + 1] = 1;
      uvs[i * 2] = (x - centerX) / Math.max(halfInX * 2, 1);
      uvs[i * 2 + 1] = (z - centerZ) / Math.max(halfInZ * 2, 1);
    }
  }
  let idx = 0;
  for (let gz = 0; gz < segs; gz++) {
    for (let gx = 0; gx < segs; gx++) {
      const a = gz * vx + gx;
      const b = a + 1;
      const c = a + vx;
      const d = c + 1;
      indices[idx++] = a;
      indices[idx++] = c;
      indices[idx++] = b;
      indices[idx++] = b;
      indices[idx++] = c;
      indices[idx++] = d;
    }
  }
  return { positions, normals, uvs, indices };
}

function readNum(
  values: Readonly<Record<string, MaterialValue | null | undefined>>,
  key: string,
  fallback: number,
): number {
  const raw = values[key];
  return typeof raw === 'number' && Number.isFinite(raw) ? raw : fallback;
}

function readVec3(
  values: Readonly<Record<string, MaterialValue | null | undefined>>,
  key: string,
  fallback: readonly [number, number, number],
): readonly [number, number, number] {
  const raw = values[key];
  if (raw !== null && raw !== undefined && typeof raw === 'object' && 'length' in raw) {
    const arr = raw as ArrayLike<number>;
    if (arr.length >= 3) {
      return [
        Number.isFinite(Number(arr[0])) ? Number(arr[0]) : fallback[0],
        Number.isFinite(Number(arr[1])) ? Number(arr[1]) : fallback[1],
        Number.isFinite(Number(arr[2])) ? Number(arr[2]) : fallback[2],
      ];
    }
  }
  return fallback;
}

function extractTexHandle(val: unknown, registry: WaterRegistryLike): AssetHandle | undefined {
  if (typeof val === 'number' && val > 0) return val as unknown as AssetHandle;
  if (typeof val === 'string' && val.length > 0) {
    return resolveWaterRegistryGuid(registry, val);
  }
  if (val !== null && val !== undefined && typeof val === 'object') {
    const rec = val as { readonly texture?: unknown; readonly guid?: unknown };
    if (typeof rec.texture === 'number' && rec.texture > 0) {
      return rec.texture as unknown as AssetHandle;
    }
    if (typeof rec.texture === 'string') {
      return resolveWaterRegistryGuid(registry, rec.texture);
    }
    if (typeof rec.guid === 'string') {
      return resolveWaterRegistryGuid(registry, rec.guid);
    }
  }
  return undefined;
}

export function ensureWaterTextureRef(
  source: KernelSceneSource,
  registry: WaterRegistryLike,
  val: unknown,
  uploadedRevs: Map<number, number>,
): string | undefined {
  const handle = extractTexHandle(val, registry);
  if (handle === undefined) return undefined;
  const num = Number(handle);
  if (num <= 0) return undefined;
  const revRes = registry.revision(handle);
  if (!revRes.ok) return undefined;
  const key = `ecs.water.tex:${num}`;
  if (uploadedRevs.get(num) === revRes.value) return key;
  const tex = readWaterRegistryAsset<TextureAsset>(registry, handle);
  if (tex === undefined || tex.kind !== 'texture' || tex.data.byteLength < 4) return undefined;
  source.removeTexture(key);
  const res = source.ensureTexture({
    key,
    width: tex.shape.extent.width,
    height: tex.shape.extent.height,
    data: tex.data,
    srgb: tex.colorSpace === 'srgb',
  });
  if (!res.ok) return undefined;
  uploadedRevs.set(num, revRes.value);
  return key;
}

function buildFallbackGerstnerSpectrum(maxWaveHeightM: number): readonly CookedGerstnerWave[] {
  const scale = Math.max(0.02, Math.min(2.5, maxWaveHeightM));
  const specs: readonly [number, number, number, number, number][] = [
    [0.88, 0.47, 0.34 * scale, 26.0, 0.28],
    [0.95, 0.31, 0.24 * scale, 17.5, 0.24],
    [0.76, 0.65, 0.17 * scale, 11.2, 0.21],
    [0.98, -0.18, 0.11 * scale, 7.1, 0.18],
    [0.58, 0.81, 0.08 * scale, 4.3, 0.15],
    [-0.35, 0.94, 0.06 * scale, 2.7, 0.12],
  ];
  return specs.map(([dx, dz, amp, wl, steep]) => {
    const len = Math.hypot(dx, dz) || 1;
    const k = (Math.PI * 2) / wl;
    const omega = Math.sqrt(9.8 * k);
    const gpuQ = amp > 1e-5 ? steep / (k * amp) : 0;
    return {
      directionXZ: [dx / len, dz / len] as const,
      amplitudeM: amp,
      wavelengthM: wl,
      steepness: steep,
      kPerM: k,
      omegaPerSec: omega,
      gpuQ,
      cpuQM: steep / k,
      maxHeightM: amp,
    };
  });
}

export function resolveBodyCookedWaves(
  registry: WaterRegistryLike,
  body: WaterBodyAsset,
): {
  readonly waves: readonly CookedGerstnerWave[];
  readonly depthMaskM: number;
  readonly rev: number;
} {
  if (body.type !== 'river' && body.waveSetGuid) {
    const handle = resolveWaterRegistryGuid(registry, body.waveSetGuid);
    if (handle !== undefined) {
      const revRes = registry.revision(handle);
      const waveAsset = readWaterRegistryAsset<WaterWaveSetAsset>(registry, handle);
      if (waveAsset !== undefined && waveAsset.kind === 'water-wave-set') {
        const cooked = cookGerstnerWaveSet(waveAsset);
        if (cooked.ok) {
          return {
            waves: cooked.value.waves.slice(0, MAX_KERNEL_GERSTNER_WAVES),
            depthMaskM: cooked.value.depthMaskM,
            rev: revRes.ok ? revRes.value : 1,
          };
        }
      }
    }
  }
  const amp =
    body.type === 'river'
      ? Math.min(0.06, body.maxWaveHeightM ?? 0.04)
      : (body.maxWaveHeightM ?? 0.28);
  return { waves: buildFallbackGerstnerSpectrum(amp), depthMaskM: 4.0, rev: 0 };
}

function sampleTerrainBilinear(
  asset: TerrainAsset,
  mat: Float32Array,
  wx: number,
  wz: number,
): number | undefined {
  const cols = asset.columns | 0;
  const rows = asset.rows | 0;
  const heights = asset.heights;
  if (cols < 2 || rows < 2 || asset.spacing <= 0 || heights.length < cols * rows) {
    return undefined;
  }
  const sx = Math.max(1e-6, Math.hypot(Number(mat[0]), Number(mat[1]), Number(mat[2])));
  const sy = Math.max(1e-6, Math.hypot(Number(mat[4]), Number(mat[5]), Number(mat[6])));
  const sz = Math.max(1e-6, Math.hypot(Number(mat[8]), Number(mat[9]), Number(mat[10])));
  const gx = (wx - Number(mat[12])) / (sx * asset.spacing);
  const gz = (wz - Number(mat[14])) / (sz * asset.spacing);
  if (gx < 0 || gz < 0 || gx > cols - 1 || gz > rows - 1) return undefined;
  const x0 = Math.min(cols - 2, Math.max(0, Math.floor(gx)));
  const z0 = Math.min(rows - 2, Math.max(0, Math.floor(gz)));
  const fx = gx - x0;
  const fz = gz - z0;
  const row0 = z0 * cols + x0;
  const row1 = row0 + cols;
  const localY =
    (Number(heights[row0]) * (1 - fx) + Number(heights[row0 + 1]) * fx) * (1 - fz) +
    (Number(heights[row1]) * (1 - fx) + Number(heights[row1 + 1]) * fx) * fz;
  return Number(mat[13]) + localY * sy;
}

export interface BakedWaterBathymetry {
  readonly textureKey: string;
  readonly minX: number;
  readonly minZ: number;
  readonly invSpanX: number;
  readonly invSpanZ: number;
  readonly signature: string;
}

export function bakeTerrainBathymetryIfNeeded(
  world: World,
  registry: WaterRegistryLike,
  source: KernelSceneSource,
  bathyKey: string,
  waterY: number,
  fixedDepthM: number,
  prev: BakedWaterBathymetry | undefined,
): BakedWaterBathymetry | undefined {
  const q = world.query({ read: [Terrain, Transform], optional: [GlobalTransform] });
  if (!q.ok) return undefined;
  const terrains: {
    readonly asset: TerrainAsset;
    readonly mat: Float32Array;
    readonly sig: string;
  }[] = [];
  let minX = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxZ = -Infinity;

  q.value.forEach((row) => {
    const handle = row.get(Terrain).asset;
    const revRes = registry.revision(handle);
    if (!revRes.ok) return;
    const asset = readWaterRegistryAsset<TerrainAsset>(registry, handle);
    if (asset === undefined || asset.kind !== 'terrain') return;
    const mat = new Float32Array(16);
    writePoseMatrixAt(row.get(GlobalTransform), row.get(Transform), mat, 0);
    const sx = Math.hypot(mat[0] ?? 1, mat[1] ?? 0, mat[2] ?? 0) || 1;
    const sz = Math.hypot(mat[8] ?? 0, mat[9] ?? 0, mat[10] ?? 1) || 1;
    const x0 = mat[12] ?? 0;
    const z0 = mat[14] ?? 0;
    const x1 = x0 + (asset.columns - 1) * asset.spacing * sx;
    const z1 = z0 + (asset.rows - 1) * asset.spacing * sz;
    minX = Math.min(minX, x0);
    minZ = Math.min(minZ, z0);
    maxX = Math.max(maxX, x1);
    maxZ = Math.max(maxZ, z1);
    terrains.push({
      asset,
      mat,
      sig: `${Number(handle)}:${revRes.value}:${x0.toFixed(2)},${(mat[13] ?? 0).toFixed(2)},${z0.toFixed(2)}`,
    });
  });

  if (terrains.length === 0 || !(maxX > minX && maxZ > minZ)) return undefined;
  const fullSig = `${waterY.toFixed(3)}|${fixedDepthM.toFixed(2)}|${terrains.map((t) => t.sig).join(';')}`;
  if (prev !== undefined && prev.signature === fullSig) return prev;

  const res = 512;
  const data = new Uint8Array(res * res * 4);
  const spanX = maxX - minX;
  const spanZ = maxZ - minZ;
  for (let py = 0; py < res; py++) {
    const wz = minZ + ((py + 0.5) / res) * spanZ;
    for (let px = 0; px < res; px++) {
      const wx = minX + ((px + 0.5) / res) * spanX;
      let groundY: number | undefined;
      for (let i = 0; i < terrains.length; i++) {
        const entry = terrains[i];
        if (entry === undefined) continue;
        const g = sampleTerrainBilinear(entry.asset, entry.mat, wx, wz);
        if (g !== undefined && (groundY === undefined || g > groundY)) groundY = g;
      }
      const signedDepth = groundY !== undefined ? waterY - groundY : fixedDepthM;
      const macro01 = Math.max(0, Math.min(1, (signedDepth + 4.0) / 64.0));
      const shore01 = Math.max(0, Math.min(1, (signedDepth + 1.0) / 6.0));
      const o = (py * res + px) * 4;
      data[o] = Math.round(macro01 * 255);
      data[o + 1] = Math.round(shore01 * 255);
      data[o + 2] = groundY !== undefined ? 255 : 0;
      data[o + 3] = 255;
    }
  }
  source.removeTexture(bathyKey);
  const uploaded = source.ensureTexture({
    key: bathyKey,
    width: res,
    height: res,
    data,
    srgb: false,
  });
  if (!uploaded.ok) return undefined;
  return {
    textureKey: bathyKey,
    minX,
    minZ,
    invSpanX: 1 / spanX,
    invSpanZ: 1 / spanZ,
    signature: fullSig,
  };
}

export function packWaterSlwUniforms(
  out: Float32Array,
  input: {
    readonly elapsedSeconds: number;
    readonly waterLevelY: number;
    readonly fixedWaterDepthM: number;
    readonly waves: readonly CookedGerstnerWave[];
    readonly depthMaskM: number;
    readonly matAsset: MaterialAsset | undefined;
    /** Where the bed texture lies in the world. */
    readonly bathy:
      | Pick<BakedWaterBathymetry, 'minX' | 'minZ' | 'invSpanX' | 'invSpanZ'>
      | undefined;
    /** The body's level minus the level the bed's depths are measured from, m. */
    readonly bedLevelOffsetM?: number | undefined;
    readonly farBounds: readonly [number, number, number, number];
    /** The body's fluid simulation field, when one is running. */
    readonly fluid?:
      | {
          readonly centerXZ: readonly [number, number];
          readonly extentXZ: readonly [number, number];
        }
      | undefined;
    /** The World ocean patch field, when the body's material reads it. */
    readonly ocean?:
      | {
          readonly tileLengthM: number;
          readonly normalStrength: number;
          /** World position of the corner of the field's first texel. Omitted: the world origin. */
          readonly originXZ?: readonly [number, number] | undefined;
          /** The field's height raises the surface. Omitted: only a field with an origin does. */
          readonly displaces?: boolean | undefined;
          /** The patch's foam texture is bound. */
          readonly foam?: boolean | undefined;
        }
      | undefined;
    /** A tiled normal detail field beside it, when the material's `NormalDetailTex` names one. */
    readonly oceanDetail?:
      | { readonly tileLengthM: number; readonly normalStrength: number }
      | undefined;
  },
): void {
  out.fill(0);
  out[WATER_SLW_BED_VEC4 * 4] = input.bedLevelOffsetM ?? 0;
  if (input.ocean !== undefined) {
    const at = WATER_SLW_OCEAN_VEC4 * 4;
    out[at] = 1 / Math.max(input.ocean.tileLengthM, 1e-6);
    out[at + 1] = input.ocean.normalStrength;
    out[at + 2] = 1;
    const origin = input.ocean.originXZ;
    if (origin !== undefined) {
      // Not wrapped: the shader also tells from it where the field ends.
      out[WATER_SLW_OCEAN_ORIGIN_VEC4 * 4] = origin[0] * (out[at] as number);
      out[WATER_SLW_OCEAN_ORIGIN_VEC4 * 4 + 1] = origin[1] * (out[at] as number);
    }
    if (input.ocean.displaces ?? origin !== undefined) {
      out[WATER_SLW_OCEAN_ORIGIN_VEC4 * 4 + 2] = 1;
    }
    if (origin !== undefined)
      out[WATER_SLW_OCEAN_ORIGIN_VEC4 * 4 + 3] = input.ocean.foam === true ? 2 : 1;
  }
  if (input.oceanDetail !== undefined) {
    const at = WATER_SLW_OCEAN_DETAIL_VEC4 * 4;
    out[at] = 1 / Math.max(input.oceanDetail.tileLengthM, 1e-6);
    out[at + 1] = input.oceanDetail.normalStrength;
    out[at + 2] = 1;
  }
  if (input.fluid !== undefined) {
    const at = WATER_SLW_FLUID_VEC4 * 4;
    out[at] = input.fluid.centerXZ[0];
    out[at + 1] = input.fluid.centerXZ[1];
    out[at + 2] = 1 / Math.max(input.fluid.extentXZ[0], 1e-6);
    out[at + 3] = 1 / Math.max(input.fluid.extentXZ[1], 1e-6);
    out[at + 4] = 1;
  }
  const v = input.matAsset?.values ?? {};
  const abs = readVec3(v, 'absorptionPerM', [0.38, 0.085, 0.032]);
  const scat = readVec3(v, 'scatteringPerM', [0.025, 0.055, 0.068]);
  const colorScale = readVec3(v, 'colorScaleBehindWater', [1, 1, 1]);
  const spec = readNum(v, 'specular', 0.25);
  // UE5 specular [0..1] maps dielectric F0 = 0.08 * specular -> IOR = (1 + sqrt(F0)) / (1 - sqrt(F0))
  const f0 = Math.max(0.015, Math.min(0.08, 0.08 * spec));
  const rootF0 = Math.sqrt(f0);
  const ior = (1 + rootF0) / Math.max(1 - rootF0, 0.1);

  const count = Math.min(MAX_KERNEL_GERSTNER_WAVES, input.waves.length);
  out[0] = input.elapsedSeconds;
  out[1] = count;
  out[2] = input.depthMaskM;
  out[3] = input.waterLevelY;

  out[4] = abs[0];
  out[5] = abs[1];
  out[6] = abs[2];
  out[7] = readNum(v, 'phaseG', 0.22);

  out[8] = scat[0];
  out[9] = scat[1];
  out[10] = scat[2];
  out[11] = ior;

  out[12] = colorScale[0];
  out[13] = colorScale[1];
  out[14] = colorScale[2];
  out[15] = readNum(v, 'maximumOpticalDistanceM', 200);

  out[16] = readNum(v, 'roughness', 0.035);
  out[17] = readNum(v, 'fresnelRoughness', 0.1);
  out[18] = readNum(v, 'refractionPixelNormalStrength', 1.15);
  out[19] = Math.max(0.5, readNum(v, 'normalTilingM', 6.0));

  out[20] = Math.max(1.0, readNum(v, 'distantNormalTilingM', 35.0));
  out[21] = readNum(v, 'normalSpeed', 0.75);
  out[22] = readNum(v, 'normalStrength', 0.28);
  out[23] = readNum(v, 'distantNormalStrength', 0.22);

  out[24] = Math.max(1.0, readNum(v, 'foamTilingM', 14.0));
  out[25] = Math.max(0.05, readNum(v, 'foamDepthMinimumM', 0.75));
  out[26] = readNum(v, 'foamAmount', 0.85);
  out[27] = readNum(v, 'foamRoughness', 0.42);

  out[28] = readNum(v, 'surfaceCrestFoamAmount', 0.55);
  out[29] = readNum(v, 'surfaceCrestFoamCompressionMinimum', 0.14);
  out[30] = Math.max(0.05, readNum(v, 'surfaceCrestFoamCompressionRange', 0.32));
  out[31] = Math.max(0.25, input.fixedWaterDepthM);

  if (input.bathy !== undefined) {
    out[32] = input.bathy.minX;
    out[33] = input.bathy.minZ;
    out[34] = input.bathy.invSpanX;
    out[35] = input.bathy.invSpanZ;
  }

  out[36] = input.farBounds[0];
  out[37] = input.farBounds[1];
  out[38] = input.farBounds[2];
  out[39] = input.farBounds[3];

  // extra[10]: sceneDepthFoamAmount, sceneDepthFoamWidthM, foamHeightBias, foamContrast
  out[40] = readNum(v, 'sceneDepthFoamAmount', 0.35);
  out[41] = Math.max(0.05, readNum(v, 'sceneDepthFoamWidthM', 0.45));
  out[42] = readNum(v, 'foamHeightBias', -0.25);
  out[43] = Math.max(0.05, readNum(v, 'foamContrast', 1.0));

  // extra[11]: foamPower, foamBoost, normalFarStartM, normalFarRangeM
  out[44] = Math.max(0.05, readNum(v, 'foamPower', 0.65));
  out[45] = Math.max(0.0, readNum(v, 'foamBoost', 1.0));
  out[46] = Math.max(1.0, readNum(v, 'normalFarStartM', 50.0));
  out[47] = Math.max(1.0, readNum(v, 'normalFarRangeM', 100.0));

  // extra[12]: foamEmissiveColor.rgb, normalFlatness
  const foamEmissive = readVec3(v, 'foamEmissiveColor', [0.0, 0.0, 0.0]);
  out[48] = foamEmissive[0];
  out[49] = foamEmissive[1];
  out[50] = foamEmissive[2];
  out[51] = Math.max(0.0, Math.min(1.0, readNum(v, 'normalFlatness', 0.5)));

  // extra[13]: waterAlbedo.rgb, reserved
  const waterAlbedo = readVec3(v, 'waterAlbedo', [0.85, 0.85, 0.85]);
  out[52] = waterAlbedo[0];
  out[53] = waterAlbedo[1];
  out[54] = waterAlbedo[2];
  out[55] = 0;

  for (let i = 0; i < count; i++) {
    const w = input.waves[i];
    if (w === undefined) continue;
    const b0 = (WATER_SLW_WAVE_BASE_VEC4 + i * 2) * 4;
    out[b0] = w.directionXZ[0];
    out[b0 + 1] = w.directionXZ[1];
    out[b0 + 2] = w.amplitudeM;
    out[b0 + 3] = w.kPerM;
    out[b0 + 4] = w.omegaPerSec;
    out[b0 + 5] = w.gpuQ;
    out[b0 + 6] = w.steepness;
    out[b0 + 7] = w.wavelengthM;
  }
}

export function buildWaterSlw4BglShader(): string {
  const helperWgsl = /* wgsl */ `
// Height (m), foam and slope (x, z) of the body's fluid simulation at a world position, faded to
// nothing at the edge of its grid. Zero when the body has no simulation.
fn _slw_fluid(world_xz: vec2<f32>) -> vec4<f32> {
  let grid = u_mat.extra[${WATER_SLW_FLUID_VEC4}u];
  if (u_mat.extra[${WATER_SLW_FLUID_VEC4 + 1}u].x < 0.5) {
    return vec4<f32>(0.0);
  }
  let uv = (world_xz - grid.xy) * grid.zw + vec2<f32>(0.5);
  if (uv.x <= 0.0 || uv.x >= 1.0 || uv.y <= 0.0 || uv.y >= 1.0) {
    return vec4<f32>(0.0);
  }
  let dims = vec2<i32>(textureDimensions(t_water_fluid, 0));
  let last = dims - vec2<i32>(1);
  let pos = uv * vec2<f32>(dims) - vec2<f32>(0.5);
  let base = vec2<i32>(floor(pos));
  let fr = pos - floor(pos);
  let a = textureLoad(t_water_fluid, clamp(base, vec2<i32>(0), last), 0);
  let b = textureLoad(t_water_fluid, clamp(base + vec2<i32>(1, 0), vec2<i32>(0), last), 0);
  let c = textureLoad(t_water_fluid, clamp(base + vec2<i32>(0, 1), vec2<i32>(0), last), 0);
  let d = textureLoad(t_water_fluid, clamp(base + vec2<i32>(1, 1), vec2<i32>(0), last), 0);
  let edge = min(min(uv.x, 1.0 - uv.x), min(uv.y, 1.0 - uv.y));
  return mix(mix(a, b, fr.x), mix(c, d, fr.x), fr.y) * smoothstep(0.0, 0.05, edge);
}

// Slope contribution (x, z) of the World ocean patch at a world position: the field tiles, so
// its texels wrap. Zero when the body's material does not read the patch.
// A field with a place in the world is not there outside its domain.
fn _slw_ocean_outside(world_xz: vec2<f32>) -> bool {
  let origin = u_mat.extra[${WATER_SLW_OCEAN_ORIGIN_VEC4}u];
  let at = world_xz * u_mat.extra[${WATER_SLW_OCEAN_VEC4}u].x - origin.xy;
  return origin.w > 0.5 && (any(at < vec2<f32>(0.0)) || any(at > vec2<f32>(1.0)));
}

fn _slw_ocean(world_xz: vec2<f32>) -> vec2<f32> {
  let field = u_mat.extra[${WATER_SLW_OCEAN_VEC4}u];
  if (field.z < 0.5 || _slw_ocean_outside(world_xz)) {
    return vec2<f32>(0.0);
  }
  let dims = vec2<i32>(textureDimensions(t_water_ocean, 0));
  let origin = u_mat.extra[${WATER_SLW_OCEAN_ORIGIN_VEC4}u].xy;
  let pos = fract(world_xz * field.x - origin) * vec2<f32>(dims) - vec2<f32>(0.5);
  let fr = pos - floor(pos);
  let a = ((vec2<i32>(floor(pos)) % dims) + dims) % dims;
  let b = (a + vec2<i32>(1)) % dims;
  let n = normalize(mix(
    mix(textureLoad(t_water_ocean, a, 0).xyz, textureLoad(t_water_ocean, vec2<i32>(b.x, a.y), 0).xyz, fr.x),
    mix(textureLoad(t_water_ocean, vec2<i32>(a.x, b.y), 0).xyz, textureLoad(t_water_ocean, b, 0).xyz, fr.x),
    fr.y,
  ));
  return n.xz / max(n.y, 0.05) * field.y;
}

// What the tiled normal detail field adds to the normal at a world position, as the authored
// water surface composes it (base + detail - up); zero when none is bound.
fn _slw_ocean_detail(world_xz: vec2<f32>) -> vec2<f32> {
  let field = u_mat.extra[${WATER_SLW_OCEAN_DETAIL_VEC4}u];
  if (field.z < 0.5) {
    return vec2<f32>(0.0);
  }
  let dims = vec2<i32>(textureDimensions(t_water_ocean_detail, 0));
  let pos = fract(world_xz * field.x) * vec2<f32>(dims) - vec2<f32>(0.5);
  let fr = pos - floor(pos);
  let a = ((vec2<i32>(floor(pos)) % dims) + dims) % dims;
  let b = (a + vec2<i32>(1)) % dims;
  let n = normalize(mix(
    mix(textureLoad(t_water_ocean_detail, a, 0).xyz, textureLoad(t_water_ocean_detail, vec2<i32>(b.x, a.y), 0).xyz, fr.x),
    mix(textureLoad(t_water_ocean_detail, vec2<i32>(a.x, b.y), 0).xyz, textureLoad(t_water_ocean_detail, b, 0).xyz, fr.x),
    fr.y,
  ));
  return n.xz * field.y;
}

// Foam in [0, 1] of a World ocean patch at a world position; zero when none is bound.
fn _slw_ocean_foam(world_xz: vec2<f32>) -> f32 {
  let field = u_mat.extra[${WATER_SLW_OCEAN_VEC4}u];
  let origin = u_mat.extra[${WATER_SLW_OCEAN_ORIGIN_VEC4}u];
  if (field.z < 0.5 || origin.w < 1.5 || _slw_ocean_outside(world_xz)) {
    return 0.0;
  }
  let dims = vec2<i32>(textureDimensions(t_water_ocean_foam, 0));
  let pos = fract(world_xz * field.x - origin.xy) * vec2<f32>(dims) - vec2<f32>(0.5);
  let fr = pos - floor(pos);
  let a = ((vec2<i32>(floor(pos)) % dims) + dims) % dims;
  let b = (a + vec2<i32>(1)) % dims;
  return mix(
    mix(textureLoad(t_water_ocean_foam, a, 0).x, textureLoad(t_water_ocean_foam, vec2<i32>(b.x, a.y), 0).x, fr.x),
    mix(textureLoad(t_water_ocean_foam, vec2<i32>(a.x, b.y), 0).x, textureLoad(t_water_ocean_foam, b, 0).x, fr.x),
    fr.y,
  );
}

// Height in meters of a World ocean patch field that raises the surface: a field with a place
// in the world, or a tiled one whose material asks for displacement. Zero otherwise.
fn _slw_ocean_height(world_xz: vec2<f32>) -> f32 {
  let field = u_mat.extra[${WATER_SLW_OCEAN_VEC4}u];
  let origin = u_mat.extra[${WATER_SLW_OCEAN_ORIGIN_VEC4}u];
  if (field.z < 0.5 || origin.z < 0.5 || _slw_ocean_outside(world_xz)) {
    return 0.0;
  }
  let dims = vec2<i32>(textureDimensions(t_water_ocean, 0));
  let pos = fract(world_xz * field.x - origin.xy) * vec2<f32>(dims) - vec2<f32>(0.5);
  let fr = pos - floor(pos);
  let a = ((vec2<i32>(floor(pos)) % dims) + dims) % dims;
  let b = (a + vec2<i32>(1)) % dims;
  return mix(
    mix(textureLoad(t_water_ocean, a, 0).w, textureLoad(t_water_ocean, vec2<i32>(b.x, a.y), 0).w, fr.x),
    mix(textureLoad(t_water_ocean, vec2<i32>(a.x, b.y), 0).w, textureLoad(t_water_ocean, b, 0).w, fr.x),
    fr.y,
  );
}

fn _slw_decode_bathy(s: vec4<f32>, fallback_depth: f32) -> f32 {
  if (s.b < 0.5) {
    return fallback_depth;
  }
  let macro_d = s.r * 64.0 - 4.0;
  let shore_d = s.g * 6.0 - 1.0;
  let use_shore = smoothstep(4.5, 3.0, macro_d);
  return mix(macro_d, shore_d, use_shore) + u_mat.extra[${WATER_SLW_BED_VEC4}u].x;
}

fn _slw_sample_signed_depth_vs(world_xz: vec2<f32>, fallback_depth: f32) -> f32 {
  let inv_span = u_mat.extra[8].zw;
  if (inv_span.x <= 0.0 || inv_span.y <= 0.0) {
    return fallback_depth;
  }
  let uv = (world_xz - u_mat.extra[8].xy) * inv_span;
  if (uv.x < 0.0 || uv.x > 1.0 || uv.y < 0.0 || uv.y > 1.0) {
    return fallback_depth;
  }
  let dims = max(vec2<i32>(textureDimensions(t_water_bathy, 0)), vec2<i32>(1));
  let max_c = dims - vec2<i32>(1);
  let tc = uv * vec2<f32>(dims) - vec2<f32>(0.5);
  let p0 = vec2<i32>(floor(tc));
  let f = fract(tc);
  let s00 = textureLoad(t_water_bathy, clamp(p0, vec2<i32>(0), max_c), 0);
  let s10 = textureLoad(t_water_bathy, clamp(p0 + vec2<i32>(1, 0), vec2<i32>(0), max_c), 0);
  let s01 = textureLoad(t_water_bathy, clamp(p0 + vec2<i32>(0, 1), vec2<i32>(0), max_c), 0);
  let s11 = textureLoad(t_water_bathy, clamp(p0 + vec2<i32>(1, 1), vec2<i32>(0), max_c), 0);
  let s = mix(mix(s00, s10, f.x), mix(s01, s11, f.x), f.y);
  return _slw_decode_bathy(s, fallback_depth);
}

fn _slw_sample_bathy_fs(world_xz: vec2<f32>, fallback_depth: f32) -> vec2<f32> {
  let inv_span = u_mat.extra[8].zw;
  if (inv_span.x <= 0.0 || inv_span.y <= 0.0) {
    return vec2<f32>(fallback_depth, 1.0);
  }
  let uv = (world_xz - u_mat.extra[8].xy) * inv_span;
  if (uv.x < 0.0 || uv.x > 1.0 || uv.y < 0.0 || uv.y > 1.0) {
    let edge_d = max(max(0.0 - uv.x, uv.x - 1.0), max(0.0 - uv.y, uv.y - 1.0));
    let bed_vis = 1.0 - smoothstep(0.0, 0.08, edge_d);
    return vec2<f32>(mix(max(fallback_depth, 36.0), fallback_depth, bed_vis), bed_vis);
  }
  let s = textureSampleLevel(t_water_bathy, s_albedo, uv, 0.0);
  if (s.b < 0.5) {
    return vec2<f32>(max(fallback_depth, 36.0), 0.0);
  }
  return vec2<f32>(_slw_decode_bathy(s, fallback_depth), 1.0);
}

fn _slw_far_wave_weight(local_xz: vec2<f32>) -> f32 {
  let inner_r = u_mat.extra[9].xy;
  let outer_r = u_mat.extra[9].zw;
  if (outer_r.x <= inner_r.x + 1.0 && outer_r.y <= inner_r.y + 1.0) {
    return 1.0;
  }
  let ax = abs(local_xz.x);
  let az = abs(local_xz.y);
  let wx = 1.0 - smoothstep(inner_r.x, max(inner_r.x + 1.0, outer_r.x), ax);
  let wz = 1.0 - smoothstep(inner_r.y, max(inner_r.y + 1.0, outer_r.y), az);
  return wx * wz;
}
`;

  // UE5 GerstnerWaterWaves.ush vertex displacement + analytic normal + Jacobian crest compression
  const vsDeformWgsl = /* wgsl */ `
  let _w_time = u_mat.extra[0].x;
  let _w_count = min(u32(u_mat.extra[0].y + 0.5), 16u);
  let _w_depth_mask = u_mat.extra[0].z;
  let _w_fixed_d = u_mat.extra[7].w;
  let _w_world_base = (obj.world * vec4<f32>(local_pos, 1.0)).xyz;
  let _w_signed_d = _slw_sample_signed_depth_vs(_w_world_base.xz, _w_fixed_d);
  let _w_d_atten = select(
    1.0 - exp(-max(_w_signed_d, 0.0) / max(_w_depth_mask * 0.5, 0.05)),
    1.0,
    _w_depth_mask <= 0.0,
  );
  let _w_far_w = _slw_far_wave_weight(local_pos.xz);
  let _w_atten = clamp(_w_d_atten * _w_far_w, 0.0, 1.0);
  var _w_disp = vec3<f32>(0.0);
  var _w_wn = vec3<f32>(0.0);
  var _w_hgrad = vec3<f32>(0.0);
  var _w_slope_var = 0.0;
  for (var _wi: u32 = 0u; _wi < _w_count; _wi = _wi + 1u) {
    let _wa = u_mat.extra[${WATER_SLW_WAVE_BASE_VEC4}u + _wi * 2u];
    let _wb = u_mat.extra[${WATER_SLW_WAVE_BASE_VEC4 + 1}u + _wi * 2u];
    let _dir = _wa.xy;
    let _amp = _wa.z * _w_atten;
    let _k = _wa.w;
    let _omega = _wb.x;
    let _q = _wb.y;
    let _steep = _wb.z;
    let _wl = max(_wb.w, 1e-4);
    let _phase = dot(_w_world_base.xz, _dir) * _k - _omega * _w_time;
    let _s = sin(_phase);
    let _c = cos(_phase);
    let _horiz = -_q * _amp * _s;
    _w_disp = _w_disp + vec3<f32>(_dir.x * _horiz, _amp * _c, _dir.y * _horiz);
    let _wka = _amp * _k;
    _w_hgrad = _w_hgrad + (_q * _wka * _c) * vec3<f32>(_dir.x * _dir.x, _dir.x * _dir.y, _dir.y * _dir.y);
    let _solve_ny = _c * _steep * clamp((_wa.z * 50.0) / _wl, 0.0, 1.0) * _w_atten;
    _w_wn = _w_wn + vec3<f32>(_s * _wka * _dir.x, _solve_ny, _s * _wka * _dir.y);
    _w_slope_var = _w_slope_var + 0.5 * _wka * _wka;
  }
  let _w_comp = max(
    0.0,
    0.5 * (_w_hgrad.x + _w_hgrad.z + length(vec2<f32>(_w_hgrad.x - _w_hgrad.z, 2.0 * _w_hgrad.y))),
  );
  local_pos = local_pos + _w_disp;
  local_pos.y = local_pos.y + _slw_fluid(_w_world_base.xz).x + _slw_ocean_height(_w_world_base.xz);
  local_n = normalize(vec3<f32>(_w_wn.x, max(1.0 - _w_wn.y, 0.15), _w_wn.z));
`;

  const vsExtraVaryingsWgsl = /* wgsl */ `  out.water_meta = vec4<f32>(_w_comp, _w_slope_var, _w_disp.y, _w_far_w);`;

  // UE5 SingleLayerWaterShading.ush optical integration + dual-cascade normals + porous surf/crest foam
  const fsSurfaceWgsl = /* wgsl */ `
  let _slw_t = u_mat.extra[0].x;
  let _slw_view_vec = u_view.camera_pos_exposure.xyz - in.world_pos;
  let _slw_cam_dist = length(_slw_view_vec);
  let _slw_v = _slw_view_vec / max(_slw_cam_dist, 1e-4);

  let _slw_bathy = _slw_sample_bathy_fs(in.world_pos.xz, u_mat.extra[7].w);
  let _slw_signed_d = _slw_bathy.x;
  let _slw_bed_vis = _slw_bathy.y;
  let _slw_h_inst = _slw_signed_d + in.water_meta.z;
  let _slw_meniscus = select(1.0, smoothstep(-0.04, 0.08, _slw_h_inst), u_mat.extra[8].z > 0.0);
  let _slw_depth = max(_slw_h_inst, 0.0);

  let _slw_near_tile = max(u_mat.extra[4].w, 0.5);
  let _slw_far_tile = max(u_mat.extra[5].x, 1.0);
  let _slw_n_speed = u_mat.extra[5].y;
  let _slw_far_start = u_mat.extra[11].z;
  let _slw_far_range = u_mat.extra[11].w;
  let _slw_far_blend = smoothstep(_slw_far_start, _slw_far_start + _slw_far_range, _slw_cam_dist);
  let _slw_uv1 = in.world_pos.xz / _slw_near_tile + vec2<f32>(_slw_t * 0.045, _slw_t * -0.032) * _slw_n_speed;
  let _slw_uv2 = in.world_pos.xz / (_slw_near_tile * 2.17) + vec2<f32>(_slw_t * -0.031, _slw_t * 0.041) * _slw_n_speed;
  let _slw_uv_far = in.world_pos.xz / _slw_far_tile + vec2<f32>(_slw_t * 0.014, _slw_t * -0.011) * _slw_n_speed;
  let _slw_n1 = textureSample(t_normal, s_albedo, _slw_uv1).xyz * 2.0 - vec3<f32>(1.0);
  let _slw_n2 = textureSample(t_normal, s_albedo, _slw_uv2).xyz * 2.0 - vec3<f32>(1.0);
  let _slw_nf = textureSample(t_normal, s_albedo, _slw_uv_far).xyz * 2.0 - vec3<f32>(1.0);
  let _slw_flatness = clamp(u_mat.extra[12].w, 0.0, 1.0);
  let _slw_n_str = mix(u_mat.extra[5].z, u_mat.extra[5].w, _slw_far_blend) * (1.0 - _slw_flatness * 0.5) * smoothstep(0.0, 0.35, _slw_depth + 0.05);
  let _slw_rip_xy = mix((_slw_n1.xy + _slw_n2.xy) * 0.5, _slw_nf.xy, _slw_far_blend) * _slw_n_str;
  let _slw_macro_n = select(-raw_n, raw_n, is_front);
  let _slw_fluid_s = _slw_fluid(in.world_pos.xz);
  let _slw_ocean_s = _slw_ocean(in.world_pos.xz) + _slw_ocean_detail(in.world_pos.xz);
  n = normalize(vec3<f32>(
    _slw_macro_n.x + _slw_rip_xy.x - _slw_fluid_s.z + _slw_ocean_s.x,
    _slw_macro_n.y,
    _slw_macro_n.z + _slw_rip_xy.y - _slw_fluid_s.w + _slw_ocean_s.y,
  ));

  let _slw_ndotv = clamp(dot(n, _slw_v), 0.02, 1.0);
  let _slw_ior = max(u_mat.extra[2].w, 1.01);
  let _slw_fr = (_slw_ior - 1.0) / (_slw_ior + 1.0);
  let _slw_f0 = _slw_fr * _slw_fr;
  let _slw_fresnel = _slw_f0 + (1.0 - _slw_f0) * pow(1.0 - _slw_ndotv, 5.0);

  // Grazing-angle slope-variance roughness anti-aliasing (UE5 / LEADR)
  let _slw_base_rough = u_mat.extra[4].x;
  let _slw_fres_rough = u_mat.extra[4].y;
  let _slw_slope_aa = sqrt(clamp(in.water_meta.y * (1.0 - _slw_ndotv) * 0.35, 0.0, 0.09));
  let _slw_water_rough = clamp(
    mix(_slw_base_rough, max(_slw_base_rough, _slw_fres_rough), pow(1.0 - _slw_ndotv, 4.0)) + _slw_slope_aa,
    0.03,
    1.0,
  );

  // Porous cellular shoreline + Jacobian crest foam (aligned to water-surface.wgsl & EngineContent.water.materials)
  let _slw_foam_tile = max(u_mat.extra[6].x, 1.0);
  let _slw_fuv1 = in.world_pos.xz / _slw_foam_tile + vec2<f32>(_slw_t * 0.018, _slw_t * -0.014);
  let _slw_fuv2 = in.world_pos.xz / (_slw_foam_tile * 0.53) + vec2<f32>(_slw_t * -0.012, _slw_t * 0.016);
  let _slw_f_tex1 = textureSample(t_albedo, s_albedo, _slw_fuv1).r;
  let _slw_f_tex2 = textureSample(t_albedo, s_albedo, _slw_fuv2).r;
  let _slw_porous_raw = clamp(_slw_f_tex1 * 0.62 + _slw_f_tex2 * 0.52, 0.0, 1.0);
  let _slw_foam_pow = u_mat.extra[11].x;
  let _slw_foam_boost = u_mat.extra[11].y;
  let _slw_foam_contrast = u_mat.extra[10].w;
  let _slw_foam_bias = u_mat.extra[10].z;
  let _slw_porous = clamp(pow(max(_slw_porous_raw, 1e-4), max(1.0 / max(_slw_foam_pow * 2.5, 0.25), 0.35)) * _slw_foam_boost, 0.0, 1.0);

  let _slw_shore_width = max(u_mat.extra[10].y, 0.05);
  let _slw_shore_amount = u_mat.extra[10].x * u_mat.extra[6].z;
  let _slw_shore_mask = select(
    0.0,
    clamp((1.0 - smoothstep(0.0, _slw_shore_width, _slw_depth)) * _slw_shore_amount, 0.0, 1.0),
    u_mat.extra[8].z > 0.0,
  );
  let _slw_crest_min = u_mat.extra[7].y;
  let _slw_crest_rng = max(u_mat.extra[7].z, 0.05);
  let _slw_crest_mask = smoothstep(_slw_crest_min, _slw_crest_min + _slw_crest_rng, in.water_meta.x) * u_mat.extra[7].x * u_mat.extra[6].z;
  let _slw_foam_drive = clamp(
    max(max(max(_slw_shore_mask, _slw_crest_mask), _slw_fluid_s.y), _slw_ocean_foam(in.world_pos.xz)),
    0.0,
    1.0,
  );
  let _slw_height_lerp = clamp(_slw_porous - 1.0 + 2.0 * _slw_foam_drive + _slw_foam_bias * 0.12, 0.0, 1.0);
  let _slw_foam_cov = clamp(pow(_slw_height_lerp, _slw_foam_contrast) * _slw_foam_drive, 0.0, 0.92) * _slw_meniscus;

  let _slw_fn_raw = textureSample(t_emissive, s_albedo, _slw_fuv1 * 1.5).xyz * 2.0 - vec3<f32>(1.0);
  n = normalize(mix(n, normalize(vec3<f32>(n.x + _slw_fn_raw.x * 0.35, n.y, n.z + _slw_fn_raw.y * 0.35)), _slw_foam_cov));
  roughness = clamp(mix(_slw_water_rough, u_mat.extra[6].w, _slw_foam_cov), 0.045, 1.0);
  metallic = 0.0;

  // UE5 SingleLayerWaterShading.ush Beer-Lambert optical path + screen-space refraction
  let _slw_max_opt = max(u_mat.extra[3].w, 1.0);
  let _slw_d_view = min(_slw_max_opt, _slw_depth / max(_slw_ndotv, 0.18));
  let _slw_d_sun = min(_slw_max_opt, _slw_depth * 0.85);
  let _slw_sigma_s = max(u_mat.extra[2].xyz, vec3<f32>(0.0));
  let _slw_sigma_t = max(u_mat.extra[1].xyz, vec3<f32>(0.0)) + _slw_sigma_s;
  let _slw_trans_v = exp(-_slw_sigma_t * _slw_d_view);
  let _slw_trans_l = exp(-_slw_sigma_t * _slw_d_sun);
  let _slw_scatter_int = clamp(
    _slw_sigma_s * (vec3<f32>(1.0) - _slw_trans_v) / max(_slw_sigma_t, vec3<f32>(1e-4)),
    vec3<f32>(0.0),
    vec3<f32>(1.0),
  );
  let _slw_phase_g = clamp(u_mat.extra[1].w, -0.95, 0.95);
  let _slw_col_scale = mix(vec3<f32>(1.0), max(u_mat.extra[3].xyz, vec3<f32>(0.0)), clamp(_slw_depth * 1.5, 0.0, 1.0));

  let _slw_bg_dim = max(vec2<f32>(textureDimensions(t_scene_backdrop)), vec2<f32>(1.0, 1.0));
  let _slw_bg_uv = clamp(in.pos.xy / _slw_bg_dim, vec2<f32>(0.001), vec2<f32>(0.999));
  let _slw_refr_str = (u_mat.extra[4].z - 1.0) * smoothstep(0.0, 0.45, _slw_depth);
  let _slw_n_delta = n - vec3<f32>(0.0, 1.0, 0.0);
  let _slw_refr_uv = clamp(_slw_bg_uv + _slw_n_delta.xz * 0.12 * _slw_refr_str, vec2<f32>(0.001), vec2<f32>(0.999));
  let _slw_bg_rgb = textureSampleLevel(t_scene_backdrop, s_env_cube, _slw_refr_uv, 0.0).rgb;
  let _slw_inv_exp = 1.0 / max(u_view.camera_pos_exposure.w, 1e-4);
  let _slw_transmitted = _slw_bg_rgb * _slw_bed_vis * _slw_inv_exp * _slw_trans_v * _slw_trans_l * _slw_col_scale * (1.0 - _slw_fresnel) * (1.0 - _slw_foam_cov);
  let _slw_no_ibl = select(0.0, 1.0, u_view.env_meta.x <= 0.0);
  let _slw_sky_i = max(u_view.sky_color_intensity.w, 0.0) * _slw_no_ibl;
  let _slw_refl_dir = reflect(-_slw_v, n);
  let _slw_sky_refl = mix(
    u_view.ground_color_bias.rgb * 0.35,
    u_view.sky_color_intensity.rgb,
    smoothstep(-0.08, 0.45, _slw_refl_dir.y),
  ) * _slw_sky_i * _slw_fresnel * (1.0 - _slw_foam_cov);
  let _slw_sky_scat = _slw_scatter_int * (u_view.sky_color_intensity.rgb * _slw_sky_i * 0.42) * (1.0 - _slw_fresnel) * (1.0 - _slw_foam_cov);

  let _slw_albedo = max(u_mat.extra[13].xyz, vec3<f32>(0.0));
  let _slw_foam_emissive = max(u_mat.extra[12].xyz, vec3<f32>(0.0)) * _slw_foam_cov * 0.15;
  base = vec3<f32>(0.93, 0.96, 0.99) * _slw_foam_cov + _slw_albedo * (1.0 - _slw_foam_cov) * 0.02;
  emissive = _slw_transmitted + _slw_sky_refl + _slw_sky_scat + _slw_foam_emissive;
  alpha = _slw_meniscus;
`;

  const fsSpecularOverrideWgsl = /* wgsl */ `  f0_dielectric = vec3<f32>(_slw_f0);
  spec_f90 = 1.0;
  f0 = mix(f0_dielectric, vec3<f32>(0.04), _slw_foam_cov);`;

  // UE5 Schlick phase single-scattering + subsurface wave-crest forward scatter
  const fsDirectLightingDeltaWgsl = /* wgsl */ `      let _slw_refr = refract(-v, n, 1.0 / _slw_ior);
      let _slw_k = 1.55 * _slw_phase_g - 0.55 * _slw_phase_g * _slw_phase_g * _slw_phase_g;
      let _slw_cos = dot(l, _slw_refr);
      let _slw_den = max(1.0 + _slw_k * _slw_cos, 1e-4);
      let _slw_ph = select(0.0, (1.0 - _slw_k * _slw_k) / (4.0 * PI * _slw_den * _slw_den), dot(_slw_refr, _slw_refr) > 0.0);
      let _slw_crest_sss = max(0.0, in.water_meta.z) * pow(clamp(dot(v, -l + n * 0.65), 0.0, 1.0), 3.0) * _slw_sigma_s * 2.2;
      direct = direct + (_slw_scatter_int * _slw_ph + _slw_crest_sss) * radiance * (1.0 - _slw_fresnel) * (1.0 - _slw_foam_cov);`;

  const fsIndirectLightingWgsl = /* wgsl */ `    indirect_diffuse = indirect_diffuse + _slw_scatter_int * (env_irr_out * 0.25) * (1.0 - _slw_fresnel) * (1.0 - _slw_foam_cov);`;

  return buildKernel4BglCustomSurfaceWgsl({
    skinned: false,
    extraVec4Count: WATER_SLW_EXTRA_VEC4_COUNT,
    extraGroup1BindingsWgsl:
      '@group(1) @binding(7) var t_water_bathy: texture_2d<f32>;\n@group(1) @binding(8) var t_water_fluid: texture_2d<f32>;\n@group(1) @binding(9) var t_water_ocean: texture_2d<f32>;\n@group(1) @binding(10) var t_water_ocean_foam: texture_2d<f32>;\n@group(1) @binding(11) var t_water_ocean_detail: texture_2d<f32>;',
    helperWgsl,
    vsDeformWgsl,
    extraVaryings: [{ name: 'water_meta', type: 'vec4<f32>' }],
    vsExtraVaryingsWgsl,
    fsSurfaceWgsl,
    fsSpecularOverrideWgsl,
    fsDirectLightingDeltaWgsl,
    fsIndirectLightingWgsl,
  });
}
