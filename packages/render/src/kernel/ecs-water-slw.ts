// Single-Layer Water (SLW) 4-BGL surface & Deferred GBuffer shader assembly, procedural fallback
// textures, graded WaterZone mesh builder, and Terrain bathymetry baker for `EcsWaterSync`.
// Directly composes `@forgeax/engine-shader` single-source authoritative modules
// (`SINGLE_LAYER_WATER_WGSL`, `SINGLE_LAYER_WATER_WAVES_KERNEL_WGSL`,
// `SINGLE_LAYER_WATER_OPTICS_KERNEL_WGSL`, `SINGLE_LAYER_WATER_GBUFFER_KERNEL_WGSL`) with
// structured `WATER_MATERIAL_FRAME_BINDINGS` (`0..8`, schema v3) from `../water/wave-material`.

import { runtimeAssetReference } from '@forgeax/engine-assets-runtime/internal';
import type { World } from '@forgeax/engine-ecs';
import {
  buildKernel4BglCustomSurfaceWgsl,
  type KernelSceneSource,
} from '@forgeax/engine-render-kernel';
import { GlobalTransform, Transform } from '@forgeax/engine-scene';
import {
  SINGLE_LAYER_WATER_GBUFFER_KERNEL_WGSL,
  SINGLE_LAYER_WATER_OPTICS_KERNEL_WGSL,
  SINGLE_LAYER_WATER_WAVES_KERNEL_WGSL,
  SINGLE_LAYER_WATER_WGSL,
} from '@forgeax/engine-shader';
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
import {
  type CookedGerstnerWave,
  type CookedGerstnerWaveSet,
  cookGerstnerWaveSet,
} from '@forgeax/engine-water';
import { WATER_MATERIAL_GROUP1_SLOTS } from '../water/wave-material';
import { writePoseMatrixAt } from './ecs-extract';

export {
  buildWaterMeshInstanceUpload,
  WATER_BODY_ONLY_BINDING_KEY,
  WATER_INFO_DESCRIPTOR_BYTES,
  WATER_MATERIAL_COMPACT_FALLBACK_LAYOUT,
  WATER_MATERIAL_DRAW_DATA_BYTES,
  WATER_MATERIAL_DRAW_DATA_STRIDE_BYTES,
  WATER_MATERIAL_FRAME_BINDINGS,
  WATER_MATERIAL_FRAME_LAYOUT,
  WATER_MATERIAL_FRAME_LAYOUT_SCHEMA_VERSION,
  WATER_MATERIAL_GROUP1_OFFSET,
  WATER_MATERIAL_GROUP1_SLOTS,
  WATER_MESH_INSTANCE_SCHEMA_VERSION,
  WATER_MESH_INSTANCE_STRIDE_BYTES,
  type WaterDrawSurfaceTextures,
  type WaterInfoDescriptorInput,
  WaterKernelMaterialFramePool,
  type WaterMeshInstanceDrawUpload,
  type WaterMeshInstanceUpload,
  type WaterMeshTransitionTarget,
  writeWaterInfoDescriptorBytes,
  writeWaterMaterialDrawDataBytes,
} from '../water/wave-material';

/** Canonical WGSL module path in `@forgeax/engine-shader` serving as single SLW shader authority. */
export const WATER_SLW_SHADER_AUTHORITY = 'forgeax::single-layer-water' as const;
/** Re-exported authoritative Single-Layer Water WGSL module (`single-layer-water.wgsl`). */
export const WATER_SINGLE_LAYER_AUTHORITATIVE_WGSL = SINGLE_LAYER_WATER_WGSL;

export const MAX_KERNEL_GERSTNER_WAVES = 16;
export const WATER_SLW_FLUID_VEC4 = 14;
export const WATER_SLW_OCEAN_VEC4 = 15;
export const WATER_SLW_OCEAN_ORIGIN_VEC4 = 16;
export const WATER_SLW_EXTRA_VEC4_COUNT = 17;

export const WATER_DEFAULT_FOAM_TEX_KEY = 'ecs.water:default-porous-foam';
export const WATER_DEFAULT_NORMAL_TEX_KEY = 'ecs.water:default-ripple-normal';
export const WATER_DEFAULT_BATHY_TEX_KEY = 'ecs.water:default-bathymetry';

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
      const fx = bx + dx + hash2d(cx, cy, seed) - px;
      const fy = by + dy + hash2d(cx, cy, seed + 97) - py;
      const dist = Math.hypot(fx, fy);
      if (dist < d1) d1 = dist;
    }
  }
  return Math.min(1, d1);
}

/** Tileable porous cellular bubble foam texture (`rgba8unorm`, linear). */
export function buildDefaultPorousFoamRgba(size = 64): Uint8Array {
  const out = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) {
    const v = (y + 0.5) / size;
    for (let x = 0; x < size; x++) {
      const u = (x + 0.5) / size;
      const c1 = 1 - periodicWorleyF1(u, v, 6, 17);
      const c2 = 1 - periodicWorleyF1(u, v, 13, 53);
      const c3 = 1 - periodicWorleyF1(u, v, 24, 101);
      const web = Math.min(1, Math.max(0, c1 * 0.48 + c2 * 0.34 + c3 * 0.26));
      const porous = web ** 1.35;
      const byte = Math.round(Math.min(1, Math.max(0, porous)) * 255);
      const o = (y * size + x) * 4;
      out[o] = byte;
      out[o + 1] = byte;
      out[o + 2] = byte;
      out[o + 3] = 255;
    }
  }
  return out;
}

/** Tileable multi-directional capillary ripple tangent-space normal map (`rgba8unorm`, linear). */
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
    const z = centerZ + mapCoord(gz / segs, halfInZ, halfOutZ);
    for (let gx = 0; gx < vx; gx++) {
      const x = centerX + mapCoord(gx / segs, halfInX, halfOutX);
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

function buildFallbackGerstnerWaveSet(maxWaveHeightM: number): CookedGerstnerWaveSet {
  const scale = Math.max(0.02, Math.min(2.5, maxWaveHeightM));
  const specs: readonly [number, number, number, number, number][] = [
    [0.88, 0.47, 0.34 * scale, 26.0, 0.28],
    [0.95, 0.31, 0.24 * scale, 17.5, 0.24],
    [0.76, 0.65, 0.17 * scale, 11.2, 0.21],
    [0.98, -0.18, 0.11 * scale, 7.1, 0.18],
    [0.58, 0.81, 0.08 * scale, 4.3, 0.15],
    [-0.35, 0.94, 0.06 * scale, 2.7, 0.12],
  ];
  const waves = specs.map(([dx, dz, amplitudeM, wavelengthM, steepness]) => {
    const len = Math.hypot(dx, dz) || 1;
    return {
      directionXZ: [dx / len, dz / len] as const,
      amplitudeM,
      wavelengthM,
      steepness,
    };
  });
  const boundHeightM = waves.reduce((sum, w) => sum + w.amplitudeM, 0) + 1e-4;
  const inputDigest = Math.round(scale * 1e6)
    .toString(16)
    .padStart(64, '0');
  const cooked = cookGerstnerWaveSet({
    kind: 'water-wave-set',
    sourceMode: 'predefined',
    inputDigest,
    maxWaveHeightM: boundHeightM,
    depthMaskM: 4.0,
    timeSource: 'scene-clock',
    waves,
  });
  if (cooked.ok) return cooked.value;
  return Object.freeze({
    inputDigest: '0'.repeat(64),
    waves: Object.freeze([]),
    depthMaskM: 4.0,
    maxWaveHeightM: 0,
    timeSource: 'scene-clock',
  });
}

export function resolveBodyCookedWaves(
  registry: WaterRegistryLike,
  body: WaterBodyAsset,
): {
  readonly waves: readonly CookedGerstnerWave[];
  readonly waveSet: CookedGerstnerWaveSet;
  readonly waveSetGuid: string | undefined;
  readonly supportsWaves: boolean;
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
            waves: cooked.value.waves,
            waveSet: cooked.value,
            waveSetGuid: body.waveSetGuid,
            supportsWaves: cooked.value.waves.length > 0,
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
  const waveSet = buildFallbackGerstnerWaveSet(amp);
  const supportsWaves = waveSet.waves.length > 0;
  return {
    waves: waveSet.waves,
    waveSet,
    waveSetGuid: supportsWaves ? `fallback-waveset:${waveSet.inputDigest}` : undefined,
    supportsWaves,
    depthMaskM: waveSet.depthMaskM,
    rev: 0,
  };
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
  const h00 = heights[z0 * cols + x0] ?? 0;
  const h10 = heights[z0 * cols + x0 + 1] ?? 0;
  const h01 = heights[(z0 + 1) * cols + x0] ?? 0;
  const h11 = heights[(z0 + 1) * cols + x0 + 1] ?? 0;
  const h = (h00 * (1 - fx) + h10 * fx) * (1 - fz) + (h01 * (1 - fx) + h11 * fx) * fz;
  return Number(mat[13]) + h * sy;
}

export interface BakedWaterBathymetry {
  readonly textureKey: string;
  readonly minX: number;
  readonly minZ: number;
  readonly invSpanX: number;
  readonly invSpanZ: number;
  readonly signature: string;
}

interface TerrainBakeEntry {
  readonly asset: TerrainAsset;
  readonly mat: Float32Array;
  readonly sig: string;
}

function rasterizeBathymetryRgba(
  terrains: readonly TerrainBakeEntry[],
  minX: number,
  minZ: number,
  spanX: number,
  spanZ: number,
  waterY: number,
  fixedDepthM: number,
  res: number,
): Uint8Array {
  const data = new Uint8Array(res * res * 4);
  for (let py = 0; py < res; py++) {
    const wz = minZ + ((py + 0.5) / res) * spanZ;
    for (let px = 0; px < res; px++) {
      const wx = minX + ((px + 0.5) / res) * spanX;
      let groundY: number | undefined;
      for (const entry of terrains) {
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
  return data;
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
  const terrains: TerrainBakeEntry[] = [];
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
  const spanX = maxX - minX;
  const spanZ = maxZ - minZ;
  const data = rasterizeBathymetryRgba(
    terrains,
    minX,
    minZ,
    spanX,
    spanZ,
    waterY,
    fixedDepthM,
    res,
  );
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

export interface PackWaterSlwUniformsInput {
  readonly elapsedSeconds: number;
  readonly previousElapsedSeconds?: number | undefined;
  readonly hasOpaqueDepthSnapshot?: boolean | undefined;
  readonly waterLevelY: number;
  readonly fixedWaterDepthM: number;
  readonly matAsset: MaterialAsset | undefined;
  readonly bathy?:
    | Pick<BakedWaterBathymetry, 'minX' | 'minZ' | 'invSpanX' | 'invSpanZ'>
    | undefined;
  readonly bedLevelOffsetM?: number | undefined;
  readonly farBounds: readonly [number, number, number, number];
  readonly fluid?:
    | {
        readonly centerXZ: readonly [number, number];
        readonly extentXZ: readonly [number, number];
      }
    | undefined;
  readonly ocean?:
    | {
        readonly tileLengthM: number;
        readonly normalStrength: number;
        readonly originXZ?: readonly [number, number] | undefined;
        readonly displaces?: boolean | undefined;
        readonly foam?: boolean | undefined;
      }
    | undefined;
  readonly oceanDetail?:
    | { readonly tileLengthM: number; readonly normalStrength: number }
    | undefined;
}

function packWaterSlwFieldUniforms(out: Float32Array, input: PackWaterSlwUniformsInput): void {
  if (input.fluid !== undefined) {
    const fAt = WATER_SLW_FLUID_VEC4 * 4;
    out[fAt] = input.fluid.centerXZ[0];
    out[fAt + 1] = input.fluid.centerXZ[1];
    out[fAt + 2] = 1 / Math.max(input.fluid.extentXZ[0], 1e-6);
    out[fAt + 3] = 1 / Math.max(input.fluid.extentXZ[1], 1e-6);
    out[WATER_SLW_OCEAN_VEC4 * 4] = 1;
  }
  if (input.ocean !== undefined) {
    const oAt = WATER_SLW_OCEAN_VEC4 * 4;
    const invTile = 1 / Math.max(input.ocean.tileLengthM, 1e-6);
    out[oAt + 1] = invTile;
    out[oAt + 2] = input.ocean.normalStrength;
    const origin = input.ocean.originXZ;
    const displaces = (input.ocean.displaces ?? origin !== undefined) ? 1 : 0;
    const worldMode = origin === undefined ? 0 : input.ocean.foam === true ? 2 : 1;
    out[oAt + 3] = 1 + displaces * 2 + worldMode * 4;
    if (origin !== undefined) {
      out[WATER_SLW_OCEAN_ORIGIN_VEC4 * 4] = origin[0] * invTile;
      out[WATER_SLW_OCEAN_ORIGIN_VEC4 * 4 + 1] = origin[1] * invTile;
    }
  }
  if (input.oceanDetail !== undefined) {
    out[WATER_SLW_OCEAN_ORIGIN_VEC4 * 4 + 2] = 1 / Math.max(input.oceanDetail.tileLengthM, 1e-6);
    out[WATER_SLW_OCEAN_ORIGIN_VEC4 * 4 + 3] = input.oceanDetail.normalStrength;
  }
}

export function packWaterSlwUniforms(out: Float32Array, input: PackWaterSlwUniformsInput): void {
  out.fill(0);
  const v = input.matAsset?.values ?? {};
  const abs = readVec3(v, 'absorptionPerM', [0.38, 0.085, 0.032]);
  const scat = readVec3(v, 'scatteringPerM', [0.025, 0.055, 0.068]);
  const colorScale = readVec3(v, 'colorScaleBehindWater', [1, 1, 1]);
  const foamEmissive = readVec3(v, 'foamEmissive', [0, 0, 0]);
  const baseColor = readVec3(v, 'baseColor', [0.04, 0.14, 0.2]);
  const spec = readNum(v, 'specular', 0.25);
  const f0 = Math.max(0.015, Math.min(0.08, 0.08 * spec));
  const rootF0 = Math.sqrt(f0);
  const ior = (1 + rootF0) / Math.max(1 - rootF0, 0.1);

  out[0] = input.elapsedSeconds;
  out[1] = input.previousElapsedSeconds ?? input.elapsedSeconds;
  out[2] = input.hasOpaqueDepthSnapshot === true ? 1 : 0;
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
  out[25] = readNum(v, 'refractionDepthBias', 0.0);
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

  out[40] = readNum(v, 'sceneDepthFoamAmount', 0.35);
  out[41] = Math.max(0.05, readNum(v, 'sceneDepthFoamWidthM', 0.45));
  out[42] = readNum(v, 'foamHeightBias', 0.0);
  out[43] = Math.max(0.15, readNum(v, 'foamContrast', 1.15));

  out[44] = Math.max(0.1, readNum(v, 'foamPower', 0.85));
  out[45] = Math.max(0.0, readNum(v, 'foamBoost', 1.2));
  out[46] = Math.max(4.0, readNum(v, 'distantNormalStartM', 42.0));
  out[47] = Math.max(8.0, readNum(v, 'distantNormalLengthM', 95.0));

  out[48] = foamEmissive[0];
  out[49] = foamEmissive[1];
  out[50] = foamEmissive[2];
  out[51] = readNum(v, 'surfaceFlatness', 0.0);

  out[52] = baseColor[0];
  out[53] = baseColor[1];
  out[54] = baseColor[2];
  out[55] = input.bedLevelOffsetM ?? 0;

  packWaterSlwFieldUniforms(out, input);
}

export type WaterSlwMotionOutputMode = 'none' | 'velocity' | 'temporal';

export interface WaterSlwShaderOptions {
  readonly motionOutput?: WaterSlwMotionOutputMode | undefined;
  readonly compactFallback?: boolean | undefined;
  readonly forwardExtras?: boolean | undefined;
}

function buildGroup1DeclarationsWgsl(compactFallback: boolean): string {
  const s = WATER_MATERIAL_GROUP1_SLOTS;
  const storagePart = compactFallback
    ? ''
    : `@group(1) @binding(${s.bodyData}) var<storage, read> waterBodyData: array<WaterBodyData>;
@group(1) @binding(${s.waves}) var<storage, read> waterGerstnerWaves: array<WaterGerstnerWave>;
@group(1) @binding(${s.waterMeshInstances}) var<storage, read> waterMeshTileWords: array<u32>;
@group(1) @binding(${s.bakedDescriptors}) var<storage, read> waterBakedDescriptors: array<WaterBakedDescriptor>;
@group(1) @binding(${s.bakedSamples}) var<storage, read> waterBakedSamples: array<vec4<f32>>;
`;
  return `${storagePart}@group(1) @binding(${s.waterInfo}) var waterInfoTexture: texture_2d<f32>;
@group(1) @binding(${s.waterInfoSampler}) var waterInfoSampler: sampler;
@group(1) @binding(${s.waterInfoDescriptor}) var<uniform> waterInfoDescriptor: WaterInfoDescriptor;
@group(1) @binding(${s.drawData}) var<uniform> waterMaterialDrawData: WaterMaterialDrawData;
@group(1) @binding(${s.opaqueRawDepth}) var surfaceRawDepthTexture: texture_depth_2d;
@group(1) @binding(${s.foamTexture}) var waterFoamTexture: texture_2d<f32>;
@group(1) @binding(${s.normalTexture}) var waterNormalTexture: texture_2d<f32>;
@group(1) @binding(${s.fluidTexture}) var waterFluidTexture: texture_2d<f32>;
@group(1) @binding(${s.oceanTexture}) var waterOceanTexture: texture_2d<f32>;
@group(1) @binding(${s.oceanFoamTexture}) var waterOceanFoamTexture: texture_2d<f32>;
@group(1) @binding(${s.normalDetailTexture}) var NormalDetailTex: texture_2d<f32>;`;
}

function buildCompactFallbackWaveStubsWgsl(): string {
  return `
struct WaterInfoDescriptor { sliceAndSize: vec4<u32>, heightRange: vec4<f32>, centerAndExtent: vec4<f32> };
struct WaterMaterialDrawData { bodyIndex: u32, viewOriginX: f32, viewOriginY: f32, viewOriginZ: f32 };
struct WaterWaveResult { displacement: vec3<f32>, normal: vec3<f32>, velocity: vec3<f32>, compression: f32 };
struct WaterWaveShading { wave: WaterWaveResult, slopeVariance: f32 };
struct WaterMeshTileVertex {
  position: vec3<f32>, waveRelativeXZ: vec2<f32>, coverageXZ: vec2<f32>, gridXZ: vec2<f32>,
  bodyIndex: u32, waveBodyIndex: u32, far: bool,
};
fn waterMeshTileVertex(localPosition: vec3<f32>, _inst: u32) -> WaterMeshTileVertex {
  return WaterMeshTileVertex(localPosition, localPosition.xz, localPosition.xz, vec2<f32>(0.0), 0u, 0u, false);
}
fn waterDynamicBoundsContains(_b: u32, _p: vec3<f32>) -> bool { return true; }
fn waterMeshCoverageContains(_i: u32, _p: vec2<f32>) -> bool { return true; }
fn waterRoughnessWithSlopeVariance(roughness: f32, slopeVariance: f32) -> f32 {
  let a = roughness * roughness;
  return sqrt(sqrt(min(1.0, a * a + max(slopeVariance, 0.0))));
}
fn waterInfoHeightDepth(worldXZ: vec2<f32>) -> vec3<f32> {
  if (waterInfoDescriptor.centerAndExtent.z <= 0.0) { return vec3<f32>(0.0); }
  let dims = max(vec2<i32>(waterInfoDescriptor.sliceAndSize.yz), vec2<i32>(1));
  let uv = clamp((worldXZ - waterInfoDescriptor.centerAndExtent.xy) / max(waterInfoDescriptor.centerAndExtent.zw, vec2<f32>(1e-6)) + vec2<f32>(0.5), vec2<f32>(0.0), vec2<f32>(1.0));
  let p = clamp(vec2<i32>(uv * vec2<f32>(dims)), vec2<i32>(0), dims - vec2<i32>(1));
  let info = textureLoad(waterInfoTexture, p, 0);
  let groundY = mix(waterInfoDescriptor.heightRange.z, waterInfoDescriptor.heightRange.y, clamp(info.w, 0.0, 1.0));
  let waterY = mix(waterInfoDescriptor.heightRange.x, waterInfoDescriptor.heightRange.y, clamp(info.z, 0.0, 1.0));
  return vec3<f32>(waterY, max(waterY - groundY, 0.0), select(0.0, 1.0, info.z > 0.0 || info.w > 0.0));
}
fn waterBodyHeightDepth(_b: u32, worldXZ: vec2<f32>, _fb: vec3<f32>) -> vec3<f32> {
  let info = waterInfoHeightDepth(worldXZ);
  if (info.z > 0.5) { return info; }
  return vec3<f32>(u_mat.extra[0].w, u_mat.extra[7].w, 1.0);
}
fn waterBodyVelocity(_b: u32, worldXZ: vec2<f32>, fallback: vec2<f32>) -> vec2<f32> {
  if (waterInfoDescriptor.centerAndExtent.z <= 0.0) { return fallback; }
  let dims = max(vec2<i32>(waterInfoDescriptor.sliceAndSize.yz), vec2<i32>(1));
  let uv = clamp((worldXZ - waterInfoDescriptor.centerAndExtent.xy) / max(waterInfoDescriptor.centerAndExtent.zw, vec2<f32>(1e-6)) + vec2<f32>(0.5), vec2<f32>(0.0), vec2<f32>(1.0));
  let p = clamp(vec2<i32>(uv * vec2<f32>(dims)), vec2<i32>(0), dims - vec2<i32>(1));
  return textureLoad(waterInfoTexture, p, 0).xy * 20.48 - vec2<f32>(10.24);
}
`;
}

function buildFieldSamplingHelpersWgsl(): string {
  return /* wgsl */ `
fn slwWorldDeltaToLocal(m: mat4x4<f32>, deltaWorld: vec3<f32>) -> vec3<f32> {
  let c0 = m[0].xyz;
  let c1 = m[1].xyz;
  let c2 = m[2].xyz;
  let adj0 = cross(c1, c2);
  let adj1 = cross(c2, c0);
  let adj2 = cross(c0, c1);
  let det = dot(c0, adj0);
  let invDet = select(1.0 / det, 0.0, abs(det) < 1e-12);
  return vec3<f32>(dot(adj0, deltaWorld), dot(adj1, deltaWorld), dot(adj2, deltaWorld)) * invDet;
}

fn slwWorldNormalToLocal(m: mat4x4<f32>, normalWorld: vec3<f32>) -> vec3<f32> {
  let c0 = m[0].xyz;
  let c1 = m[1].xyz;
  let c2 = m[2].xyz;
  let detSign = select(1.0, -1.0, dot(c0, cross(c1, c2)) < 0.0);
  return vec3<f32>(dot(c0, normalWorld), dot(c1, normalWorld), dot(c2, normalWorld)) * detSign;
}

fn slwSampleFluidField(worldXZ: vec2<f32>) -> vec4<f32> {
  if (u_mat.extra[${WATER_SLW_OCEAN_VEC4}u].x < 0.5) { return vec4<f32>(0.0); }
  let grid = u_mat.extra[${WATER_SLW_FLUID_VEC4}u];
  let uv = (worldXZ - grid.xy) * grid.zw + vec2<f32>(0.5);
  if (any(uv <= vec2<f32>(0.0)) || any(uv >= vec2<f32>(1.0))) { return vec4<f32>(0.0); }
  let dims = vec2<i32>(textureDimensions(waterFluidTexture, 0));
  let pos = uv * vec2<f32>(dims) - vec2<f32>(0.5);
  let base = vec2<i32>(floor(pos));
  let fr = pos - vec2<f32>(base);
  let last = max(dims - vec2<i32>(1), vec2<i32>(0));
  let a = textureLoad(waterFluidTexture, clamp(base, vec2<i32>(0), last), 0);
  let b = textureLoad(waterFluidTexture, clamp(base + vec2<i32>(1, 0), vec2<i32>(0), last), 0);
  let c = textureLoad(waterFluidTexture, clamp(base + vec2<i32>(0, 1), vec2<i32>(0), last), 0);
  let d = textureLoad(waterFluidTexture, clamp(base + vec2<i32>(1, 1), vec2<i32>(0), last), 0);
  let edge = min(min(uv.x, 1.0 - uv.x), min(uv.y, 1.0 - uv.y));
  return mix(mix(a, b, fr.x), mix(c, d, fr.x), fr.y) * smoothstep(0.0, 0.05, edge);
}

fn slwOceanModeFlags() -> u32 {
  return u32(max(u_mat.extra[${WATER_SLW_OCEAN_VEC4}u].w, 0.0) + 0.5);
}

fn slwOceanOutside(worldXZ: vec2<f32>) -> bool {
  let flags = slwOceanModeFlags();
  let worldMode = (flags >> 2u) & 3u;
  if (worldMode == 0u) { return false; }
  let at = worldXZ * u_mat.extra[${WATER_SLW_OCEAN_VEC4}u].y - u_mat.extra[${WATER_SLW_OCEAN_ORIGIN_VEC4}u].xy;
  return any(at < vec2<f32>(0.0)) || any(at > vec2<f32>(1.0));
}

fn slwSampleBilinearPeriodic(tex: texture_2d<f32>, uv: vec2<f32>) -> vec4<f32> {
  let dims = max(vec2<i32>(textureDimensions(tex, 0)), vec2<i32>(1));
  let pos = fract(uv) * vec2<f32>(dims) - vec2<f32>(0.5);
  let fr = pos - floor(pos);
  let a = ((vec2<i32>(floor(pos)) % dims) + dims) % dims;
  let b = (a + vec2<i32>(1)) % dims;
  return mix(
    mix(textureLoad(tex, a, 0), textureLoad(tex, vec2<i32>(b.x, a.y), 0), fr.x),
    mix(textureLoad(tex, vec2<i32>(a.x, b.y), 0), textureLoad(tex, b, 0), fr.x),
    fr.y,
  );
}

fn slwOceanHeight(worldXZ: vec2<f32>) -> f32 {
  let flags = slwOceanModeFlags();
  if ((flags & 1u) == 0u || (flags & 2u) == 0u || slwOceanOutside(worldXZ)) { return 0.0; }
  let uv = worldXZ * u_mat.extra[${WATER_SLW_OCEAN_VEC4}u].y - u_mat.extra[${WATER_SLW_OCEAN_ORIGIN_VEC4}u].xy;
  return slwSampleBilinearPeriodic(waterOceanTexture, uv).w;
}

fn slwOceanSlope(worldXZ: vec2<f32>) -> vec2<f32> {
  let flags = slwOceanModeFlags();
  var slope = vec2<f32>(0.0);
  if ((flags & 1u) != 0u && !slwOceanOutside(worldXZ)) {
    let uv = worldXZ * u_mat.extra[${WATER_SLW_OCEAN_VEC4}u].y - u_mat.extra[${WATER_SLW_OCEAN_ORIGIN_VEC4}u].xy;
    let n = normalize(slwSampleBilinearPeriodic(waterOceanTexture, uv).xyz);
    slope = slope + (n.xz / max(n.y, 0.05)) * u_mat.extra[${WATER_SLW_OCEAN_VEC4}u].z;
  }
  let detailInv = u_mat.extra[${WATER_SLW_OCEAN_ORIGIN_VEC4}u].z;
  if (detailInv > 0.0) {
    let dn = normalize(slwSampleBilinearPeriodic(NormalDetailTex, worldXZ * detailInv).xyz);
    slope = slope + dn.xz * u_mat.extra[${WATER_SLW_OCEAN_ORIGIN_VEC4}u].w;
  }
  return slope;
}

fn slwOceanFoam(worldXZ: vec2<f32>) -> f32 {
  let flags = slwOceanModeFlags();
  if ((flags & 1u) == 0u || ((flags >> 2u) & 3u) < 2u || slwOceanOutside(worldXZ)) { return 0.0; }
  let uv = worldXZ * u_mat.extra[${WATER_SLW_OCEAN_VEC4}u].y - u_mat.extra[${WATER_SLW_OCEAN_ORIGIN_VEC4}u].xy;
  return slwSampleBilinearPeriodic(waterOceanFoamTexture, uv).x;
}

fn slwDecodeFallbackBathy(s: vec4<f32>, fallbackDepth: f32) -> f32 {
  if (s.b < 0.5) { return fallbackDepth; }
  let macroD = s.r * 64.0 - 4.0;
  let shoreD = s.g * 6.0 - 1.0;
  return mix(macroD, shoreD, smoothstep(4.5, 3.0, macroD)) + u_mat.extra[13].w;
}

fn slwSampleFallbackBathy(worldXZ: vec2<f32>, fallbackDepth: f32) -> vec2<f32> {
  let invSpan = u_mat.extra[8].zw;
  if (invSpan.x <= 0.0 || invSpan.y <= 0.0 || waterInfoDescriptor.centerAndExtent.z > 0.0) {
    return vec2<f32>(fallbackDepth, 1.0);
  }
  let uv = (worldXZ - u_mat.extra[8].xy) * invSpan;
  if (uv.x < 0.0 || uv.x > 1.0 || uv.y < 0.0 || uv.y > 1.0) {
    let edgeD = max(max(0.0 - uv.x, uv.x - 1.0), max(0.0 - uv.y, uv.y - 1.0));
    let bedVis = 1.0 - smoothstep(0.0, 0.08, edgeD);
    return vec2<f32>(mix(max(fallbackDepth, 36.0), fallbackDepth, bedVis), bedVis);
  }
  let dims = max(vec2<i32>(textureDimensions(waterInfoTexture, 0)), vec2<i32>(1));
  let maxC = dims - vec2<i32>(1);
  let tc = uv * vec2<f32>(dims) - vec2<f32>(0.5);
  let p0 = vec2<i32>(floor(tc));
  let f = fract(tc);
  let s = mix(
    mix(
      textureLoad(waterInfoTexture, clamp(p0, vec2<i32>(0), maxC), 0),
      textureLoad(waterInfoTexture, clamp(p0 + vec2<i32>(1, 0), vec2<i32>(0), maxC), 0),
      f.x,
    ),
    mix(
      textureLoad(waterInfoTexture, clamp(p0 + vec2<i32>(0, 1), vec2<i32>(0), maxC), 0),
      textureLoad(waterInfoTexture, clamp(p0 + vec2<i32>(1, 1), vec2<i32>(0), maxC), 0),
      f.x,
    ),
    f.y,
  );
  if (s.b < 0.5) { return vec2<f32>(max(fallbackDepth, 36.0), 0.0); }
  return vec2<f32>(slwDecodeFallbackBathy(s, fallbackDepth), 1.0);
}

fn slwFarZoneWaveWeight(localXZ: vec2<f32>) -> f32 {
  let innerR = u_mat.extra[9].xy;
  let outerR = u_mat.extra[9].zw;
  if (outerR.x <= innerR.x + 1.0 && outerR.y <= innerR.y + 1.0) { return 1.0; }
  let wx = 1.0 - smoothstep(innerR.x, max(innerR.x + 1.0, outerR.x), abs(localXZ.x));
  let wz = 1.0 - smoothstep(innerR.y, max(innerR.y + 1.0, outerR.y), abs(localXZ.y));
  return wx * wz;
}

fn slwResolveBodyDepthAndVis(bodyIdx: u32, worldXZ: vec2<f32>) -> vec2<f32> {
  let hd = waterBodyHeightDepth(bodyIdx, worldXZ, vec3<f32>(0.0));
  if (waterInfoDescriptor.centerAndExtent.z > 0.0) {
    return vec2<f32>(hd.y, select(0.0, 1.0, hd.z > 0.5));
  }
  if (u_mat.extra[8].z > 0.0) {
    return slwSampleFallbackBathy(worldXZ, hd.y);
  }
  return vec2<f32>(hd.y, 1.0);
}

fn slwFragmentDepthAndVis(worldXZ: vec2<f32>, vsDepthAndVis: vec2<f32>) -> vec2<f32> {
  if (waterInfoDescriptor.centerAndExtent.z > 0.0) {
    let info = waterInfoHeightDepth(worldXZ);
    if (info.z > 0.5) { return vec2<f32>(info.y, 1.0); }
    return vec2<f32>(vsDepthAndVis.x, 0.0);
  }
  if (u_mat.extra[8].z > 0.0) {
    return slwSampleFallbackBathy(worldXZ, vsDepthAndVis.x);
  }
  return vsDepthAndVis;
}

fn slwFragmentVelocity(worldXZ: vec2<f32>, vsFlow: vec2<f32>) -> vec2<f32> {
  if (waterInfoDescriptor.centerAndExtent.z > 0.0) {
    let dims = max(vec2<i32>(waterInfoDescriptor.sliceAndSize.yz), vec2<i32>(1));
    let uv = clamp((worldXZ - waterInfoDescriptor.centerAndExtent.xy) / max(waterInfoDescriptor.centerAndExtent.zw, vec2<f32>(1e-6)) + vec2<f32>(0.5), vec2<f32>(0.0), vec2<f32>(1.0));
    let p = clamp(vec2<i32>(uv * vec2<f32>(dims)), vec2<i32>(0), dims - vec2<i32>(1));
    let info = textureLoad(waterInfoTexture, p, 0);
    if (info.z > 0.0 || info.w > 0.0) {
      return info.xy * (2.0 * max(waterInfoDescriptor.heightRange.w, 10.24)) - vec2<f32>(max(waterInfoDescriptor.heightRange.w, 10.24));
    }
  }
  return vsFlow;
}
`;
}

const STRIP_STANDARD_PBR_READS: readonly (readonly [string, string])[] = [
  [
    '  let tex = sample_material_tex_biased(t_albedo, s_albedo, sample_uv, surface_mip_bias);',
    '  let tex = vec4<f32>(1.0);',
  ],
  [
    '  let n_sample_raw = sample_material_tex_biased(t_normal, s_albedo, sample_uv, surface_mip_bias).xyz;',
    '  let n_sample_raw = vec3<f32>(0.5, 0.5, 1.0);',
  ],
  [
    '  let mr_tex = sample_material_tex_biased(t_metallic_roughness, s_albedo, sample_uv, surface_mip_bias);',
    '  let mr_tex = vec4<f32>(1.0);',
  ],
  [
    '  let occ_tex_raw = sample_material_tex_biased(t_occlusion, s_albedo, sample_uv, surface_mip_bias);',
    '  let occ_tex_raw = vec4<f32>(1.0);',
  ],
  [
    '  let emissive_tex = sample_material_tex_biased(t_emissive, s_albedo, sample_uv, surface_mip_bias).rgb;',
    '  let emissive_tex = vec3<f32>(0.0);',
  ],
  [
    '    lit_air = apply_transparent_aerial(lit_raw, in.world_pos, is_additive);',
    '    lit_air = lit_raw;',
  ],
  [
    '  let _bump_h0 = textureSampleGrad(t_normal, s_albedo, sample_uv, sample_duv_dx, sample_duv_dy).r;',
    '  let _bump_h0 = 0.0;',
  ],
  [
    '  let _bump_hx = textureSampleGrad(t_normal, s_albedo, sample_uv + sample_duv_dx, sample_duv_dx, sample_duv_dy).r;',
    '  let _bump_hx = 0.0;',
  ],
  [
    '  let _bump_hy = textureSampleGrad(t_normal, s_albedo, sample_uv + sample_duv_dy, sample_duv_dx, sample_duv_dy).r;',
    '  let _bump_hy = 0.0;',
  ],
];

/**
 * Builds the 4-BGL Single-Layer Water surface shader consuming `@forgeax/engine-shader`
 * authoritative `SINGLE_LAYER_WATER_WAVES_KERNEL_WGSL` + `SINGLE_LAYER_WATER_OPTICS_KERNEL_WGSL`
 * and structured `WATER_MATERIAL_FRAME_BINDINGS` (`0..8`, schema v3).
 */
export function buildWaterSlw4BglShader(options: WaterSlwShaderOptions = {}): string {
  const compactFallback = options.compactFallback === true;
  const motionOutput = options.motionOutput ?? 'none';

  const helperWgsl = [
    compactFallback ? buildCompactFallbackWaveStubsWgsl() : SINGLE_LAYER_WATER_WAVES_KERNEL_WGSL,
    SINGLE_LAYER_WATER_OPTICS_KERNEL_WGSL,
    buildFieldSamplingHelpersWgsl(),
  ].join('\n');

  const vsDeformWgsl = compactFallback
    ? /* wgsl */ `
  let _w_tile = waterMeshTileVertex(local_pos, inst);
  let _w_orig_world = (obj.world * vec4<f32>(_w_tile.position, 1.0)).xyz;
  let _w_lift = slwSampleFluidField(_w_orig_world.xz).x + slwOceanHeight(_w_orig_world.xz);
  local_pos = _w_tile.position + slwWorldDeltaToLocal(obj.world, vec3<f32>(0.0, _w_lift, 0.0));
  let _w_curr_world = _w_orig_world + vec3<f32>(0.0, _w_lift, 0.0);
  let _w_prev_world = _w_curr_world;
  let _w_bathy = slwResolveBodyDepthAndVis(0u, _w_orig_world.xz);
  let _w_flow_vs = waterBodyVelocity(0u, _w_orig_world.xz, vec2<f32>(0.0));
  let _w_comp = 0.0;
  let _w_slope_var = 0.0;
  let _w_disp_y = _w_lift;
  let _w_mask = 1.0;
  let _w_body_idx = 0u;
`
    : /* wgsl */ `
  let _w_tile = waterMeshTileVertex(local_pos, inst);
  let _w_max_bodies = max(arrayLength(&waterBodyData), 1u);
  let _w_body_idx = min(_w_tile.bodyIndex, _w_max_bodies - 1u);
  let _w_wave_body_idx = min(_w_tile.waveBodyIndex, _w_max_bodies - 1u);
  let _w_orig_world = (obj.world * vec4<f32>(_w_tile.position, 1.0)).xyz;
  let _w_mapped = waterHeightMappingVS(_w_body_idx, _w_orig_world, vec3<f32>(0.0));
  let _w_bathy = slwResolveBodyDepthAndVis(_w_body_idx, _w_orig_world.xz);
  let _w_body = waterBodyData[_w_wave_body_idx];
  let _w_far_w = select(slwFarZoneWaveWeight(local_pos.xz) * waterMeshFarBoundaryWeight(inst, _w_body_idx, _w_wave_body_idx, _w_orig_world.xz), 0.0, _w_tile.far);
  let _w_phase_xz = select(_w_tile.waveRelativeXZ, waterBodyPhaseAtWorldPosition(_w_wave_body_idx, _w_orig_world.xz), waterMeshTileWords[15u] == 0u);
  let _w_depth_m = max(_w_bathy.x, 0.0);
  let _w_atten = waterWaveDepthAttenuation(_w_depth_m, _w_body.timeAndMask.z) * _w_far_w;
  let _w_shading = evaluateWaterWaveShading(_w_wave_body_idx, _w_phase_xz, _w_atten, _w_body.timeAndMask.x, vec2<f32>(0.0), vec2<f32>(0.0));
  let _w_prev_wave = evaluateWaterWavesAtAttenuation(_w_wave_body_idx, _w_phase_xz, _w_atten, _w_body.timeAndMask.y);
  let _w_def_in = WaterDeformationInput(
    _w_mapped.worldPositionM, _w_mapped.worldPositionM, vec3<f32>(0.0, 1.0, 0.0),
    vec3<f32>(waterMaterialDrawData.viewOriginX, waterMaterialDrawData.viewOriginY, waterMaterialDrawData.viewOriginZ),
    _w_phase_xz, vec2<f32>(0.0), _w_body.timeAndMask.x, _w_body.timeAndMask.y,
    _w_body_idx, _w_wave_body_idx, _w_body.modeZoneSlice.z, _w_body.modeZoneSlice.w,
    _w_body.waveRange.x, _w_body.waveRange.y, select(0u, 1u, _w_tile.far),
  );
  let _w_def_raw = WaterDeformationOutput(
    _w_mapped.worldPositionM + _w_shading.wave.displacement,
    _w_mapped.worldPositionM + _w_prev_wave.displacement,
    _w_shading.wave.normal,
    _w_prev_wave.normal,
    1.0,
    _w_body_idx,
  );
  let _w_def = waterMeshTransitionContinuity(_w_def_in, _w_def_raw, inst, local_pos.xz);
  let _w_extra_y = slwSampleFluidField(_w_orig_world.xz).x + slwOceanHeight(_w_orig_world.xz);
  let _w_delta_world = (_w_def.currentPositionM - _w_orig_world) + vec3<f32>(0.0, _w_extra_y, 0.0);
  let _w_prev_delta = (_w_def.previousPositionM - _w_orig_world) + vec3<f32>(0.0, _w_extra_y, 0.0);
  local_pos = _w_tile.position + slwWorldDeltaToLocal(obj.world, _w_delta_world);
  local_n = slwWorldNormalToLocal(obj.world, _w_def.currentNormalYUp);
  let _w_curr_world = _w_orig_world + _w_delta_world;
  let _w_prev_world = _w_orig_world + _w_prev_delta;
  let _w_flow_vs = waterBodyVelocity(_w_body_idx, _w_orig_world.xz, vec2<f32>(0.0));
  let _w_comp = _w_shading.wave.compression;
  let _w_slope_var = _w_shading.slopeVariance;
  let _w_disp_y = _w_delta_world.y;
  let _w_mask = _w_def.waterMask;
`;

  const vsExtraVaryingsWgsl = /* wgsl */ `  out.water_meta = vec4<f32>(_w_bathy.x, _w_bathy.y, _w_disp_y, _w_mask);
  out.water_orig = vec4<f32>(_w_orig_world.xz, _w_tile.coverageXZ);
  out.water_curr_clip = u_view.view_proj * vec4<f32>(_w_curr_world, 1.0);
  out.water_prev_clip = u_view.ssr_prev_view_proj * vec4<f32>(_w_prev_world, 1.0);
  out.water_ids = vec4<u32>(inst, _w_body_idx, pack2x16float(vec2<f32>(_w_comp, _w_slope_var)), pack2x16float(_w_flow_vs));`;

  const fsWaveShadingSnippet = compactFallback
    ? /* wgsl */ `
  let _slw_vs_cs = unpack2x16float(in.water_ids.z);
  let _slw_ps_wave_n = select(-raw_n, raw_n, is_front);
  let _slw_ps_comp = _slw_vs_cs.x;
  let _slw_ps_slope_var = _slw_vs_cs.y;
`
    : /* wgsl */ `
  let _slw_vs_cs = unpack2x16float(in.water_ids.z);
  let _slw_wave_body = min(waterMeshWaveBodyIndex(in.water_ids.x), max(arrayLength(&waterBodyData), 1u) - 1u);
  let _slw_clock = waterBodyData[_slw_wave_body].timeAndMask;
  let _slw_phase_fs = waterMeshWavePhaseAt(in.water_ids.x, in.water_orig.zw, in.water_orig.xy);
  let _slw_atten_fs = waterWaveDepthAttenuation(max(_slw_signed_d, 0.0), _slw_clock.z) * select(1.0, 0.0, waterMeshTileIsFar(in.water_ids.x)) * slwFarZoneWaveWeight(in.local_pos.xz);
  let _slw_ps_wave = evaluateWaterWaveShading(_slw_wave_body, _slw_phase_fs, _slw_atten_fs, _slw_clock.x, _slw_dx_xz, _slw_dy_xz);
  let _slw_join_w = waterMeshContinuityWeight(in.water_ids.x, in.local_pos.xz);
  let _slw_macro_base = mix(_slw_ps_wave.wave.normal, raw_n, _slw_join_w);
  let _slw_ps_wave_n = select(-_slw_macro_base, _slw_macro_base, is_front);
  let _slw_ps_comp = max(_slw_vs_cs.x, _slw_ps_wave.wave.compression);
  let _slw_ps_slope_var = max(_slw_vs_cs.y, _slw_ps_wave.slopeVariance);
`;

  const fsSurfaceWgsl = /* wgsl */ `
  let _slw_dx_xz = dpdx(in.water_orig.xy);
  let _slw_dy_xz = dpdy(in.water_orig.xy);
  let _slw_dz_dx = dpdx(in.pos.z);
  let _slw_dz_dy = dpdy(in.pos.z);

  let _slw_body_idx = in.water_ids.y;
  let _slw_in_bounds =
    waterDynamicBoundsContains(_slw_body_idx, in.world_pos) &&
    in.water_meta.w > 0.0 &&
    waterMeshCoverageContains(in.water_ids.x, in.water_orig.zw);
  let _slw_vis_mask = select(0.0, 1.0, _slw_in_bounds);

  let _slw_t = u_mat.extra[0].x;
  let _slw_view_vec = u_view.camera_pos_exposure.xyz - in.world_pos;
  let _slw_cam_dist = length(_slw_view_vec);
  let _slw_v = _slw_view_vec / max(_slw_cam_dist, 1e-4);

  let _slw_bathy = slwFragmentDepthAndVis(in.world_pos.xz, in.water_meta.xy);
  let _slw_signed_d = _slw_bathy.x;
  let _slw_bed_vis = _slw_bathy.y;
  let _slw_h_inst = _slw_signed_d + in.water_meta.z;
  let _slw_has_shore_bed = u_mat.extra[8].z > 0.0 || waterInfoDescriptor.centerAndExtent.z > 0.0;
  let _slw_meniscus = select(1.0, smoothstep(-0.04, 0.08, _slw_h_inst), _slw_has_shore_bed);
  let _slw_bathy_depth = max(_slw_h_inst, 0.0);

  ${fsWaveShadingSnippet}

  let _slw_near_tile = max(u_mat.extra[4].w, 0.5);
  let _slw_far_tile = max(u_mat.extra[5].x, 1.0);
  let _slw_n_speed = u_mat.extra[5].y;
  let _slw_far_start = u_mat.extra[11].z;
  let _slw_far_range = u_mat.extra[11].w;
  let _slw_far_blend = smoothstep(_slw_far_start, _slw_far_start + _slw_far_range, _slw_cam_dist);
  let _slw_flow = slwFragmentVelocity(in.world_pos.xz, unpack2x16float(in.water_ids.w));
  let _slw_flow_adv = _slw_flow * (_slw_t * 0.06);
  let _slw_uv1 = (in.world_pos.xz - _slw_flow_adv) / _slw_near_tile + vec2<f32>(_slw_t * 0.045, _slw_t * -0.032) * _slw_n_speed;
  let _slw_uv2 = (in.world_pos.xz - _slw_flow_adv) / (_slw_near_tile * 2.17) + vec2<f32>(_slw_t * -0.031, _slw_t * 0.041) * _slw_n_speed;
  let _slw_uv_far = (in.world_pos.xz - _slw_flow_adv * 0.5) / _slw_far_tile + vec2<f32>(_slw_t * 0.014, _slw_t * -0.011) * _slw_n_speed;
  let _slw_n1 = textureSample(waterNormalTexture, waterInfoSampler, _slw_uv1).xyz * 2.0 - vec3<f32>(1.0);
  let _slw_n2 = textureSample(waterNormalTexture, waterInfoSampler, _slw_uv2).xyz * 2.0 - vec3<f32>(1.0);
  let _slw_nf = textureSample(waterNormalTexture, waterInfoSampler, _slw_uv_far).xyz * 2.0 - vec3<f32>(1.0);
  let _slw_flatness = clamp(u_mat.extra[12].w, 0.0, 1.0);
  let _slw_n_str = mix(u_mat.extra[5].z, u_mat.extra[5].w, _slw_far_blend) * (1.0 - _slw_flatness * 0.5) * smoothstep(0.0, 0.35, _slw_bathy_depth + 0.05);
  let _slw_rip_xy = mix((_slw_n1.xy + _slw_n2.xy) * 0.5, _slw_nf.xy, _slw_far_blend) * _slw_n_str;
  let _slw_fluid_s = slwSampleFluidField(in.world_pos.xz);
  let _slw_ocean_s = slwOceanSlope(in.world_pos.xz);
  let _slw_orig_n = normalize(select(-raw_n, raw_n, is_front));
  n = normalize(vec3<f32>(
    _slw_ps_wave_n.x + _slw_rip_xy.x - _slw_fluid_s.z + _slw_ocean_s.x,
    _slw_ps_wave_n.y,
    _slw_ps_wave_n.z + _slw_rip_xy.y - _slw_fluid_s.w + _slw_ocean_s.y,
  ));

  let _slw_ndotv = clamp(dot(n, _slw_v), 0.02, 1.0);
  let _slw_ior = max(u_mat.extra[2].w, 1.01);
  let _slw_fr = (_slw_ior - 1.0) / (_slw_ior + 1.0);
  let _slw_f0 = _slw_fr * _slw_fr;
  let _slw_fresnel = _slw_f0 + (1.0 - _slw_f0) * pow(1.0 - _slw_ndotv, 5.0);

  let _slw_base_rough = mix(u_mat.extra[4].x, max(u_mat.extra[4].x, u_mat.extra[4].y), pow(1.0 - _slw_ndotv, 4.0));
  let _slw_water_rough = clamp(waterRoughnessWithSlopeVariance(_slw_base_rough, _slw_ps_slope_var), 0.03, 1.0);

  // Hardware opaque-depth reconstruction & strict above-water refraction rejection (single-layer-water.wgsl)
  let _slw_near = max(u_view.ssr_proj_meta.x, 1e-4);
  let _slw_far = max(u_view.ssr_proj_meta.y, _slw_near + 0.1);
  let _slw_is_ortho = u_view.ssr_proj_meta.z > 0.5;
  let _slw_surf_depth_m = kernel_ssr_linear_depth(clamp(in.pos.z, 1e-7, 1.0), _slw_near, _slw_far, _slw_is_ortho);
  let _slw_has_depth_snap = u_mat.extra[0].z > 0.5;
  let _slw_orig_sample = waterSceneSample(in.pos.xy);
  let _slw_orig_hit = _slw_has_depth_snap && _slw_orig_sample.rawDepth > 0.0 && _slw_orig_sample.rawDepth < in.pos.z;
  let _slw_orig_depth_m = select(
    _slw_surf_depth_m + _slw_bathy_depth / max(_slw_ndotv, 0.18),
    kernel_ssr_linear_depth(_slw_orig_sample.rawDepth, _slw_near, _slw_far, _slw_is_ortho),
    _slw_orig_hit,
  );
  let _slw_thickness_m = max(0.0, _slw_orig_depth_m - _slw_surf_depth_m);

  let _slw_right_row = vec3<f32>(u_view.view_proj[0].x, u_view.view_proj[1].x, u_view.view_proj[2].x);
  let _slw_up_row = vec3<f32>(u_view.view_proj[0].y, u_view.view_proj[1].y, u_view.view_proj[2].y);
  let _slw_proj_scale = vec2<f32>(max(length(_slw_right_row), 1e-4), max(length(_slw_up_row), 1e-4));
  let _slw_n_delta = _slw_orig_n - n;
  let _slw_iface = clamp((_slw_ior - 1.0) / (1.31 - 1.0), 0.0, 1.0);
  let _slw_vp_off = vec2<f32>(
    dot(_slw_n_delta, _slw_right_row / _slw_proj_scale.x),
    dot(_slw_n_delta, _slw_up_row / _slw_proj_scale.y),
  ) * (u_mat.extra[4].z - 1.0) * _slw_iface;
  let _slw_bg_dim = max(vec2<f32>(textureDimensions(t_scene_backdrop)), vec2<f32>(1.0));
  let _slw_buf_off = _slw_vp_off * _slw_bg_dim * vec2<f32>(0.00023, -0.00023) * _slw_proj_scale * _slw_bg_dim;
  let _slw_refr_bias = u_mat.extra[6].y;
  let _slw_bias_range = clamp(abs(_slw_refr_bias) * 0.005, 0.0, 0.50);
  let _slw_bias_fade = clamp(_slw_thickness_m / max(0.01, _slw_bias_range) - _slw_refr_bias, 0.0, 1.0);
  let _slw_shallow_fade = clamp(_slw_thickness_m / 0.30, 0.0, 1.0);
  let _slw_offset_px = 4.0 * _slw_buf_off * _slw_bias_fade * _slw_shallow_fade;

  var _slw_behind = _slw_orig_sample;
  if (_slw_has_depth_snap) {
    _slw_behind = waterRefractedSceneSample(
      _slw_orig_sample,
      in.pos.xyz,
      vec2<f32>(_slw_dz_dx, _slw_dz_dy),
      _slw_offset_px,
    );
  } else {
    let _slw_fb_uv = clamp((in.pos.xy + _slw_offset_px) / _slw_bg_dim, vec2<f32>(0.001), vec2<f32>(0.999));
    _slw_behind.color = textureSampleLevel(t_scene_backdrop, s_env_cube, _slw_fb_uv, 0.0).rgb;
  }

  let _slw_behind_hit = _slw_has_depth_snap && _slw_behind.rawDepth > 0.0 && _slw_behind.rawDepth < in.pos.z;
  let _slw_behind_h = u_view.inv_view_proj * vec4<f32>(_slw_behind.uv * vec2<f32>(2.0, -2.0) + vec2<f32>(-1.0, 1.0), max(_slw_behind.rawDepth, 1e-6), 1.0);
  let _slw_behind_world = _slw_behind_h.xyz / select(1.0, _slw_behind_h.w, abs(_slw_behind_h.w) > 1e-7);
  let _slw_behind_depth_m = select(
    _slw_surf_depth_m + _slw_bathy_depth / max(_slw_ndotv, 0.18),
    kernel_ssr_linear_depth(_slw_behind.rawDepth, _slw_near, _slw_far, _slw_is_ortho),
    _slw_behind_hit,
  );
  let _slw_max_opt = max(u_mat.extra[3].w, 1.0);
  let _slw_dist_m = clamp(max(0.0, _slw_behind_depth_m - _slw_surf_depth_m), 0.0, _slw_max_opt);
  let _slw_light_dist_m = clamp(
    select(_slw_bathy_depth, max(0.0, in.world_pos.y - _slw_behind_world.y), _slw_behind_hit),
    0.0,
    _slw_max_opt,
  );

  // Porous shoreline + scene-depth contact + Gerstner Jacobian crest foam
  let _slw_foam_tile = max(u_mat.extra[6].x, 1.0);
  let _slw_fuv1 = in.world_pos.xz / _slw_foam_tile + vec2<f32>(_slw_t * 0.018, _slw_t * -0.014);
  let _slw_fuv2 = in.world_pos.xz / (_slw_foam_tile * 0.53) + vec2<f32>(_slw_t * -0.012, _slw_t * 0.016);
  let _slw_f_tex1 = textureSample(waterFoamTexture, waterInfoSampler, _slw_fuv1).r;
  let _slw_f_tex2 = textureSample(waterFoamTexture, waterInfoSampler, _slw_fuv2).r;
  let _slw_porous_raw = clamp(_slw_f_tex1 * 0.62 + _slw_f_tex2 * 0.52, 0.0, 1.0);
  let _slw_foam_pow = u_mat.extra[11].x;
  let _slw_foam_boost = u_mat.extra[11].y;
  let _slw_foam_contrast = u_mat.extra[10].w;
  let _slw_foam_bias = u_mat.extra[10].z;
  let _slw_porous = clamp(pow(max(_slw_porous_raw, 1e-4), max(1.0 / max(_slw_foam_pow * 2.5, 0.25), 0.35)) * _slw_foam_boost, 0.0, 1.0);

  let _slw_shore_width = max(u_mat.extra[10].y, 0.05);
  let _slw_shore_amount = u_mat.extra[10].x * u_mat.extra[6].z;
  let _slw_bathy_shore = select(0.0, (1.0 - smoothstep(0.0, _slw_shore_width, _slw_bathy_depth)) * _slw_shore_amount, _slw_has_shore_bed);
  let _slw_depth_shore = select(0.0, (1.0 - smoothstep(0.0, _slw_shore_width, _slw_dist_m)) * _slw_shore_amount, _slw_behind_hit && is_front);
  let _slw_shore_mask = clamp(max(_slw_bathy_shore, _slw_depth_shore), 0.0, 1.0);
  let _slw_crest_min = u_mat.extra[7].y;
  let _slw_crest_rng = max(u_mat.extra[7].z, 0.05);
  let _slw_crest_mask = smoothstep(_slw_crest_min, _slw_crest_min + _slw_crest_rng, _slw_ps_comp) * u_mat.extra[7].x * u_mat.extra[6].z;
  let _slw_foam_drive = clamp(
    max(max(max(_slw_shore_mask, _slw_crest_mask), _slw_fluid_s.y), slwOceanFoam(in.world_pos.xz)),
    0.0,
    1.0,
  );
  let _slw_height_lerp = clamp(_slw_porous - 1.0 + 2.0 * _slw_foam_drive + _slw_foam_bias * 0.12, 0.0, 1.0);
  let _slw_foam_cov = clamp(pow(_slw_height_lerp, _slw_foam_contrast) * _slw_foam_drive, 0.0, 0.92) * _slw_meniscus;

  let _slw_fn_raw = textureSample(waterNormalTexture, waterInfoSampler, _slw_fuv1 * 1.5).xyz * 2.0 - vec3<f32>(1.0);
  n = normalize(mix(n, normalize(vec3<f32>(n.x + _slw_fn_raw.x * 0.35, n.y, n.z + _slw_fn_raw.y * 0.35)), _slw_foam_cov));
  roughness = clamp(mix(_slw_water_rough, u_mat.extra[6].w, _slw_foam_cov), 0.045, 1.0);
  metallic = 0.0;

  // Authoritative UE5 Single-Layer Water Beer-Lambert dual view & light path transmittance (single-layer-water.wgsl)
  let _slw_sigma_s = max(u_mat.extra[2].xyz, vec3<f32>(0.0));
  let _slw_sigma_t = max(u_mat.extra[1].xyz, vec3<f32>(0.0)) + _slw_sigma_s;
  let _slw_trans_v = exp(-_slw_sigma_t * _slw_dist_m);
  let _slw_trans_l = exp(-_slw_sigma_t * _slw_light_dist_m);
  let _slw_scatter_int = clamp(
    _slw_sigma_s * (vec3<f32>(1.0) - _slw_trans_v) / max(_slw_sigma_t, vec3<f32>(0.001)),
    vec3<f32>(0.0),
    vec3<f32>(1.0),
  );
  let _slw_phase_g = clamp(u_mat.extra[1].w, -0.95, 0.95);
  let _slw_col_scale = mix(vec3<f32>(1.0), max(u_mat.extra[3].xyz, vec3<f32>(0.0)), clamp(_slw_dist_m * 2.0, 0.0, 1.0));

  let _slw_inv_exp = 1.0 / max(u_view.camera_pos_exposure.w, 1e-4);
  let _slw_transmitted = _slw_behind.color * _slw_bed_vis * _slw_inv_exp * _slw_trans_v * _slw_trans_l * _slw_col_scale * (1.0 - _slw_fresnel) * (1.0 - _slw_foam_cov);
  let _slw_no_ibl = select(0.0, 1.0, u_view.env_meta.x <= 0.0);
  let _slw_sky_i = max(u_view.sky_color_intensity.w, 0.0) * _slw_no_ibl;
  let _slw_refl_dir = reflect(-_slw_v, n);
  let _slw_sky_refl = mix(
    u_view.ground_color_bias.rgb * 0.35,
    u_view.sky_color_intensity.rgb,
    smoothstep(-0.08, 0.45, _slw_refl_dir.y),
  ) * _slw_sky_i * _slw_fresnel * (1.0 - _slw_foam_cov);
  let _slw_sky_scat = _slw_scatter_int * (u_view.sky_color_intensity.rgb * _slw_sky_i * 0.25) * (1.0 - _slw_fresnel) * (1.0 - _slw_foam_cov);

  let _slw_albedo = max(u_mat.extra[13].xyz, vec3<f32>(0.0));
  let _slw_foam_emissive = max(u_mat.extra[12].xyz, vec3<f32>(0.0)) * _slw_foam_cov * 0.15;
  base = (vec3<f32>(0.93, 0.96, 0.99) * _slw_foam_cov + _slw_albedo * (1.0 - _slw_foam_cov) * 0.02) * _slw_vis_mask;
  emissive = (_slw_transmitted + _slw_sky_refl + _slw_sky_scat + _slw_foam_emissive) * _slw_vis_mask;
  alpha = clamp(_slw_meniscus * in.water_meta.w * _slw_vis_mask, 0.0, 1.0);
`;

  const fsSpecularOverrideWgsl = /* wgsl */ `  f0_dielectric = vec3<f32>(_slw_f0);
  spec_f90 = 1.0;
  f0 = mix(f0_dielectric, vec3<f32>(0.04), _slw_foam_cov);`;

  // Authoritative Schlick phase single-scattering (`single-layer-water.wgsl:441-447`) + crest forward scatter
  const fsDirectLightingDeltaWgsl = /* wgsl */ `      let _slw_refr = refract(-v, n, 1.0 / _slw_ior);
      let _slw_k = 1.55 * _slw_phase_g - 0.55 * _slw_phase_g * _slw_phase_g * _slw_phase_g;
      let _slw_cos = dot(l, _slw_refr);
      let _slw_den = max(1.0 + _slw_k * _slw_cos, 1e-4);
      let _slw_ph = select(0.0, (1.0 - _slw_k * _slw_k) / (12.5663706144 * _slw_den * _slw_den), dot(_slw_refr, _slw_refr) > 0.0);
      let _slw_crest_sss = max(0.0, in.water_meta.z) * pow(clamp(dot(v, -l + n * 0.65), 0.0, 1.0), 3.0) * _slw_sigma_s * 2.2;
      direct = direct + (_slw_scatter_int * _slw_ph + _slw_crest_sss) * radiance * (1.0 - _slw_fresnel) * (1.0 - _slw_foam_cov);`;

  const fsIndirectLightingWgsl = /* wgsl */ `    indirect_diffuse = indirect_diffuse + _slw_scatter_int * (env_irr_out * 0.25) * (1.0 - _slw_fresnel) * (1.0 - _slw_foam_cov);`;

  let wgsl = buildKernel4BglCustomSurfaceWgsl({
    skinned: false,
    forwardExtras: options.forwardExtras !== false,
    extraVec4Count: WATER_SLW_EXTRA_VEC4_COUNT,
    customGroup1BindingsWgsl: buildGroup1DeclarationsWgsl(compactFallback),
    helperWgsl,
    vsDeformWgsl,
    extraVaryings: [
      { name: 'water_meta', type: 'vec4<f32>' },
      { name: 'water_orig', type: 'vec4<f32>' },
      { name: 'water_curr_clip', type: 'vec4<f32>' },
      { name: 'water_prev_clip', type: 'vec4<f32>' },
      { name: 'water_ids', type: 'vec4<u32>', interpolate: 'flat' },
    ],
    vsExtraVaryingsWgsl,
    fsSurfaceWgsl,
    fsSpecularOverrideWgsl,
    fsDirectLightingDeltaWgsl,
    fsIndirectLightingWgsl,
  });

  for (const [needle, replacement] of STRIP_STANDARD_PBR_READS) {
    if (!wgsl.includes(needle)) {
      throw new Error(`SLW 4-BGL shader missing expected PBR template line: ${needle}`);
    }
    wgsl = wgsl.replace(needle, replacement);
  }

  // Forward SLW is always alpha-blended with depthWriteEnabled=false. Replacing template
  // discard statements with zeroed alpha avoids Tint's full-module DemoteToHelper transform
  // across the 5k-line PBR body (which crashes Apple AGXMetalG16X on Chromium WebGPU).
  wgsl = wgsl.replaceAll('{ discard; }', '{}').replace(/\bdiscard\s*;/g, 'alpha = 0.0;');

  if (motionOutput !== 'none') {
    wgsl = injectForwardMotionOutput(wgsl, motionOutput);
  } else {
    const fsRet = '  return vec4<f32>(lit_out, direct_out.a);';
    if (!wgsl.includes(fsRet)) {
      throw new Error('SLW 4-BGL shader missing expected final return');
    }
    wgsl = wgsl.replace(
      fsRet,
      '  let _slw_keep_mask = select(0.0, 1.0, direct_out.a > 1e-5);\n  return vec4<f32>(lit_out * _slw_keep_mask, direct_out.a * _slw_keep_mask);',
    );
  }
  return wgsl;
}

function injectForwardMotionOutput(wgsl: string, mode: 'velocity' | 'temporal'): string {
  const fsHeader =
    '@fragment\nfn fs_main(in: VsOut, @builtin(front_facing) is_front: bool) -> @location(0) vec4<f32> {';
  const fsReturn = '  return vec4<f32>(lit_out, direct_out.a);';
  if (!wgsl.includes(fsHeader) || !wgsl.includes(fsReturn)) {
    throw new Error('SLW Forward motion shader failed to match fs_main signature');
  }
  if (mode === 'velocity') {
    const outStruct = `struct WaterForwardVelocityOut {
  @location(0) color: vec4<f32>,
  @location(1) velocity: u32,
};`;
    const ret = `  let _slw_keep_mask = select(0.0, 1.0, direct_out.a > 1e-5);
  let _slw_vel = select(0u, encodeSceneVelocity(sceneTemporalUv(in.water_curr_clip) - sceneTemporalUv(in.water_prev_clip)), direct_out.a > 1e-4);
  return WaterForwardVelocityOut(vec4<f32>(lit_out * _slw_keep_mask, direct_out.a * _slw_keep_mask), _slw_vel);`;
    return wgsl
      .replace(
        fsHeader,
        `${outStruct}\n@fragment\nfn fs_main(in: VsOut, @builtin(front_facing) is_front: bool) -> WaterForwardVelocityOut {`,
      )
      .replace(fsReturn, ret);
  }
  const outStruct = `struct WaterForwardTemporalOut {
  @location(0) color: vec4<f32>,
  @location(1) temporal: vec4<f32>,
};`;
  const ret = `  let _slw_keep_mask = select(0.0, 1.0, direct_out.a > 1e-5);
  let _slw_reactive = clamp(1.0 - direct_out.a, 0.05, 0.85) * _slw_keep_mask;
  let _slw_temp = select(vec4<f32>(0.0), packSceneTemporalV1(in.water_curr_clip, in.water_prev_clip, u_view.ssr_proj_meta, _slw_reactive), direct_out.a > 1e-4);
  return WaterForwardTemporalOut(vec4<f32>(lit_out * _slw_keep_mask, direct_out.a * _slw_keep_mask), _slw_temp);`;
  return wgsl
    .replace(
      fsHeader,
      `${outStruct}\n@fragment\nfn fs_main(in: VsOut, @builtin(front_facing) is_front: bool) -> WaterForwardTemporalOut {`,
    )
    .replace(fsReturn, ret);
}

/**
 * Builds the Deferred Single-Layer Water GBuffer surface shader consuming `@forgeax/engine-shader`
 * `SINGLE_LAYER_WATER_GBUFFER_KERNEL_WGSL` (`COMPACT_SINGLE_LAYER_WATER = 10u` and Full bit-20
 * `STANDARD_GBUFFER_SINGLE_LAYER_WATER_BIT`), with optional surface motion-vector / temporal MRT.
 */
export function buildWaterSlwDeferredGbufferShader(
  compact: boolean,
  options?: {
    readonly ssrAdmitted?: boolean | undefined;
    readonly motionOutput?: WaterSlwMotionOutputMode | undefined;
    readonly compactFallback?: boolean | undefined;
  },
): string {
  const baseWgsl = buildWaterSlw4BglShader({ compactFallback: options?.compactFallback });
  const motion = options?.motionOutput ?? 'none';
  const ssrFlagExpr =
    options?.ssrAdmitted === true
      ? 'COMPACT_WATER_FLAG_REFLECTIONS | COMPACT_WATER_FLAG_SSR'
      : 'COMPACT_WATER_FLAG_REFLECTIONS';
  const gbufAType = compact ? 'u32' : 'vec2<u32>';
  const motionField =
    motion === 'velocity'
      ? '\n  @location(3) velocity: u32,'
      : motion === 'temporal'
        ? '\n  @location(3) temporal: vec4<f32>,'
        : '';
  const outStruct = `
struct WaterDeferredSlwOutput {
  @location(0) color: vec4<f32>,
  @location(1) gbufferA: ${gbufAType},
  @location(2) gbufferB: u32,${motionField}
};`;

  const motionArg =
    motion === 'velocity'
      ? ', encodeSceneVelocity(sceneTemporalUv(in.water_curr_clip) - sceneTemporalUv(in.water_prev_clip))'
      : motion === 'temporal'
        ? ', packSceneTemporalV1(in.water_curr_clip, in.water_prev_clip, u_view.ssr_proj_meta, clamp(length(_slw_n_delta) * 4.0, 0.0, 1.0))'
        : '';

  const returnBlock = compact
    ? `  let _slw_gb_flags = ${ssrFlagExpr};
  let _slw_gb = encodeCompactWaterGBuffer(n, alpha, _slw_f0, roughness, _slw_gb_flags);
  return WaterDeferredSlwOutput(vec4<f32>(lit_out, direct_out.a), _slw_gb.x, _slw_gb.y${motionArg});`
    : `  let _slw_gb_flags = ${ssrFlagExpr};
  let _slw_gb_a = encodeFullWaterGBufferNormal(n, roughness, alpha, _slw_gb_flags);
  let _slw_gb_b = encodeFullWaterGBufferSpecular(_slw_f0, alpha);
  return WaterDeferredSlwOutput(vec4<f32>(lit_out, direct_out.a), _slw_gb_a, _slw_gb_b${motionArg});`;

  const fsHeaderTarget =
    '@fragment\nfn fs_main(in: VsOut, @builtin(front_facing) is_front: bool) -> @location(0) vec4<f32> {';
  const fsReturnTarget =
    '  let _slw_keep_mask = select(0.0, 1.0, direct_out.a > 1e-5);\n  return vec4<f32>(lit_out * _slw_keep_mask, direct_out.a * _slw_keep_mask);';
  if (!baseWgsl.includes(fsHeaderTarget) || !baseWgsl.includes(fsReturnTarget)) {
    throw new Error('SLW Deferred GBuffer shader failed to match fs_main signature in base WGSL');
  }
  return baseWgsl
    .replace(
      fsHeaderTarget,
      `${SINGLE_LAYER_WATER_GBUFFER_KERNEL_WGSL}\n${outStruct}\n@fragment\nfn fs_main(in: VsOut, @builtin(front_facing) is_front: bool) -> WaterDeferredSlwOutput {`,
    )
    .replace(fsReturnTarget, returnBlock);
}
