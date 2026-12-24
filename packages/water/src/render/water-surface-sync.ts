// Synchronization of ECS `WaterBodyInstance`, `WaterZoneInstance`, and `WaterExclusionVolume`
// onto `KernelSceneSource` using authoritative Single-Layer Water 4-BGL shaders and GPU WaterInfo.

import { runtimeAssetReference, runtimeAssets } from '@forgeax/engine-assets-runtime/internal';
import type { EntityHandle, World } from '@forgeax/engine-ecs';
import { worldRead } from '@forgeax/engine-ecs/world-read';
import { copyMeshAttribute } from '@forgeax/engine-geometry';
import {
  Camera,
  Layer,
  MeshFilter,
  MeshRenderer,
  Visibility,
  VisibilityStateValue,
} from '@forgeax/engine-render';
import {
  computeInterleavedBounds,
  type KernelAssetApi,
  type KernelSceneSource,
  type KernelStandardRenderObjectInput,
  packKernelMeshChannels,
  setWaterAdvancedSceneExclusions,
  type TextureId,
  type WaterAdvancedBody,
  type WaterAdvancedExclusionVolume,
} from '@forgeax/engine-render-kernel';
import {
  GlobalTransform,
  Transform,
  WaterBodyInstance,
  WaterExclusionVolume,
  WaterZoneInstance,
} from '@forgeax/engine-scene';
import type {
  AssetHandle,
  MaterialAsset,
  MaterialValue,
  MeshAsset,
  TextureAsset,
  WaterBodyAsset,
  WaterWaveSetAsset,
  WaterZoneAsset,
} from '@forgeax/engine-types';
import { WATER_BODY_DEFAULT_FIXED_WATER_DEPTH_M } from '@forgeax/engine-types';
import {
  type CookedGerstnerWave,
  type CookedGerstnerWaveSet,
  cookGerstnerWaveSet,
  WATER_WAVE_LWC_TILE_LENGTH_M,
  type WaterWaveUploadBody,
} from '../index.js';
import type { WaterFluidBed, WaterFluidField } from './fluid-kernel-feature';
import {
  WATER_INFO_MAX_VELOCITY_M_PER_SEC,
  type WaterInfoPublished,
} from './water-info-kernel-feature';
import {
  boundsXZOverlap,
  buildSubdividedOceanGridMesh,
  clipWaterMeshByHigherBodies,
  computeWaterBodyRenderPriority,
  extractBodyWorldFootprint,
  type WaterBodyWorldFootprint,
  type WorldBoundsXZ,
} from './water-overlap-clip.js';
import {
  buildWaterSlw4BglShader,
  WATER_MATERIAL_COMPACT_FALLBACK_LAYOUT,
  WATER_MATERIAL_FRAME_LAYOUT,
  WATER_SLW_EXTRA_VEC4_COUNT,
  WATER_SLW_MAX_EXCLUSION_OBBS,
  type WaterDrawSurfaceTextures,
  type WaterInfoDescriptorInput,
  WaterKernelMaterialFramePool,
} from './wave-material';

export const WATER_DEFAULT_FOAM_TEX_KEY = 'ecs.water:default-porous-foam';
export const WATER_DEFAULT_NORMAL_TEX_KEY = 'ecs.water:default-ripple-normal';
export const WATER_DEFAULT_BATHY_TEX_KEY = 'ecs.water:default-bathymetry';

const WATER_SYNTHETIC_ENTITY_BASE = 0x3400_0000;
const WATER_SHADER_SLOT = 'ecs.water:slw-4bgl';
const WATER_SHADER_COMPACT_SLOT = 'ecs.water:slw-4bgl-compact';
const FLUID_GRID_VEC4_SLOT = 14;
const OCEAN_PARAMS_VEC4_SLOT = 15;
const OCEAN_ORIGIN_VEC4_SLOT = 16;
const EXCLUSION_OBB_FIRST_VEC4_SLOT = 17;
const OCEAN_CLIPMAP_SNAP_VEC4_SLOT = 29;
const OCEAN_CLIPMAP_META_VEC4_SLOT = 30;
const OCEAN_CLIPMAP_HALF_CELLS = 64;
const OCEAN_CLIPMAP_RING_COUNT = 5;
const IDENTITY_MATRIX4 = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
const SCRATCH_OBB_AFFINE = new Float32Array(12);

// Cellular sea-foam Worley ridge octaves [cellCount, seed, weight] (matches UE 5.9 T_Water_Foam
// lacy bubble-web ridges with genuinely open dark water pores inside cells).
const DEFAULT_FOAM_OCTAVES = [
  [8, 17, 0.44],
  [19, 53, 0.34],
  [39, 101, 0.24],
  [73, 193, 0.14],
] as const;

// Periodic isotropic multi-octave FBM octaves [cellCount, seed, amplitude] for broadband capillary ripples.
const DEFAULT_CAPILLARY_OCTAVES = [
  [6, 17, 0.45],
  [12, 43, 0.28],
  [24, 89, 0.16],
  [48, 151, 0.08],
  [96, 227, 0.03],
] as const;

const FALLBACK_GERSTNER_SPECS = [
  [0.88, 0.47, 0.34, 26.0, 0.28],
  [0.95, 0.31, 0.24, 17.5, 0.24],
  [0.76, 0.65, 0.17, 11.2, 0.21],
  [0.98, -0.18, 0.11, 7.1, 0.18],
  [0.58, 0.81, 0.08, 4.3, 0.15],
  [-0.35, 0.94, 0.06, 2.7, 0.12],
] as const;

type ScalarFieldSpec = readonly [name: string, fallback: number, min?: number];

const SLW_SCALAR_QUAD_SLOTS: readonly (readonly [
  slot: number,
  x: ScalarFieldSpec,
  y: ScalarFieldSpec,
  z: ScalarFieldSpec,
  w: ScalarFieldSpec,
])[] = [
  [
    4,
    ['roughness', 0.02],
    ['fresnelRoughness', 0.12],
    ['refractionPixelNormalStrength', 1.15],
    ['normalTilingM', 5.12, 0.5],
  ],
  [
    5,
    ['distantNormalTilingM', 120.0, 1.0],
    ['normalSpeed', 0.75],
    ['normalStrength', 0.25],
    ['distantNormalStrength', 0.06],
  ],
  [
    6,
    ['foamTilingM', 14.0, 1.0],
    ['refractionDepthBias', 0.0],
    ['foamAmount', 0.85],
    ['foamRoughness', 0.42],
  ],
  [
    10,
    ['sceneDepthFoamAmount', 0.35],
    ['sceneDepthFoamWidthM', 0.45, 0.05],
    ['foamHeightBias', 0.0],
    ['foamContrast', 1.15, 0.15],
  ],
  [
    11,
    ['foamPower', 0.85, 0.1],
    ['foamBoost', 1.2, 0.0],
    ['normalFarStartM', 65.0, 4.0],
    ['normalFarRangeM', 200.0, 8.0],
  ],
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
          read<T>(
            handleId: number,
          ): { readonly ok: true; readonly value: T } | { readonly ok: false };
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
  return (
    runtimeAssetReference(
      registry as unknown as Parameters<typeof runtimeAssetReference>[0],
      guid,
    ) ?? registry.findByGuid?.(guid)
  );
}

export function readWaterRegistryAsset<T>(
  registry: WaterRegistryLike,
  handle: AssetHandle,
): T | undefined {
  const direct = runtimeAssets(registry as object, 'direct-snapshot');
  if (direct !== undefined) {
    const resolved = direct.resolveStoredAsset<T>(Number(handle));
    return resolved.ok ? resolved.value : undefined;
  }
  const snapshotResult = registry.snapshot(handle);
  if (!snapshotResult.ok) return undefined;
  try {
    const readResult = snapshotResult.value.read<T>(Number(handle));
    return readResult.ok ? readResult.value : undefined;
  } finally {
    snapshotResult.value.dispose();
  }
}

function hashGridCell2D(cellX: number, cellY: number, seed: number): number {
  let state =
    (Math.imul(cellX, 374761393) + Math.imul(cellY, 668265263) + Math.imul(seed, 1442695041)) | 0;
  state = Math.imul(state ^ (state >>> 13), 1274126177);
  return ((state ^ (state >>> 16)) >>> 0) / 4294967295;
}

function evaluatePeriodicWorleyF1(u: number, v: number, cellCount: number, seed: number): number {
  const sampleX = u * cellCount;
  const sampleY = v * cellCount;
  const baseCellX = Math.floor(sampleX);
  const baseCellY = Math.floor(sampleY);
  let nearestDistance = 8;

  for (let offsetY = -1; offsetY <= 1; offsetY++) {
    const wrappedY = (((baseCellY + offsetY) % cellCount) + cellCount) % cellCount;
    for (let offsetX = -1; offsetX <= 1; offsetX++) {
      const wrappedX = (((baseCellX + offsetX) % cellCount) + cellCount) % cellCount;
      const featureX = baseCellX + offsetX + hashGridCell2D(wrappedX, wrappedY, seed);
      const featureY = baseCellY + offsetY + hashGridCell2D(wrappedX, wrappedY, seed + 97);
      nearestDistance = Math.min(
        nearestDistance,
        Math.hypot(featureX - sampleX, featureY - sampleY),
      );
    }
  }
  return Math.min(1, nearestDistance);
}

export function buildDefaultPorousFoamRgba(size = 256): Uint8Array {
  const rgba = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) {
    const v = (y + 0.5) / size;
    for (let x = 0; x < size; x++) {
      const u = (x + 0.5) / size;
      // Cellular Worley F1 is small at cell centers (dark open-water pores) and peaks along cell
      // boundaries (bright lacy sea-foam filaments), matching UE 5.9 T_Water_Foam porous structure.
      let webSignal = 0;
      for (const [cells, seed, weight] of DEFAULT_FOAM_OCTAVES) {
        const f1 = evaluatePeriodicWorleyF1(u, v, cells, seed);
        const ridge = Math.min(1, Math.max(0, (f1 - 0.18) / 0.58));
        webSignal += ridge * ridge * weight;
      }
      const clampedWeb = Math.min(1, Math.max(0, webSignal));
      const luminanceByte = Math.round(Math.min(1, Math.max(0, clampedWeb ** 1.15)) * 255);
      const offset = (y * size + x) * 4;
      rgba[offset] = luminanceByte;
      rgba[offset + 1] = luminanceByte;
      rgba[offset + 2] = luminanceByte;
      rgba[offset + 3] = 255;
    }
  }
  return rgba;
}

function evaluatePeriodicSmoothNoise(u: number, v: number, cells: number, seed: number): number {
  const x = u * cells;
  const y = v * cells;
  const ix = Math.floor(x);
  const iy = Math.floor(y);
  const fx = x - ix;
  const fy = y - iy;
  const sx = fx * fx * (3 - 2 * fx);
  const sy = fy * fy * (3 - 2 * fy);
  const x0 = ((ix % cells) + cells) % cells;
  const x1 = (x0 + 1) % cells;
  const y0 = ((iy % cells) + cells) % cells;
  const y1 = (y0 + 1) % cells;
  const a = hashGridCell2D(x0, y0, seed);
  const b = hashGridCell2D(x1, y0, seed);
  const c = hashGridCell2D(x0, y1, seed);
  const d = hashGridCell2D(x1, y1, seed);
  return (a + (b - a) * sx) * (1 - sy) + (c + (d - c) * sx) * sy;
}

export function buildDefaultWaterNormalRgba(size = 256): Uint8Array {
  const heights = new Float32Array(size * size);
  for (let y = 0; y < size; y++) {
    const v = y / size;
    for (let x = 0; x < size; x++) {
      const u = x / size;
      let h = 0;
      for (const [cells, seed, amp] of DEFAULT_CAPILLARY_OCTAVES) {
        h += (evaluatePeriodicSmoothNoise(u, v, cells, seed) * 2 - 1) * amp;
      }
      heights[y * size + x] = h;
    }
  }
  const rgba = new Uint8Array(size * size * 4);
  const slopeScale = size * 0.045;
  for (let y = 0; y < size; y++) {
    const ym = (y - 1 + size) % size;
    const yp = (y + 1) % size;
    for (let x = 0; x < size; x++) {
      const xm = (x - 1 + size) % size;
      const xp = (x + 1) % size;
      const slopeX = ((heights[y * size + xp] ?? 0) - (heights[y * size + xm] ?? 0)) * slopeScale;
      const slopeY = ((heights[yp * size + x] ?? 0) - (heights[ym * size + x] ?? 0)) * slopeScale;
      const invLen = 1 / (Math.hypot(slopeX, slopeY, 1) || 1);
      const offset = (y * size + x) * 4;
      rgba[offset] = Math.round((-slopeX * invLen * 0.5 + 0.5) * 255);
      rgba[offset + 1] = Math.round((-slopeY * invLen * 0.5 + 0.5) * 255);
      rgba[offset + 2] = Math.round((invLen * 0.5 + 0.5) * 255);
      rgba[offset + 3] = 255;
    }
  }
  return rgba;
}

interface OceanClipmapSpec {
  readonly centerX: number;
  readonly centerZ: number;
  readonly baseCellM: number;
  readonly maxWaveHalfM: number;
}

function resolveOceanClipmapBaseCellM(targetCellM: number): number {
  const scaled = Math.max(0.5, Math.min(2.0, targetCellM * 0.55));
  return 2 ** Math.floor(Math.log2(scaled));
}

function snapClipmapPerimeterIndex(index: number, onOuterEdge: boolean): number {
  if (!onOuterEdge || (index & 1) === 0) return index;
  return index > 0 ? index - 1 : index + 1;
}

function writeClipmapVertex(
  vertices: Float32Array,
  vertexIndex: number,
  x: number,
  y: number,
  z: number,
  uvX: number,
  uvY: number,
): void {
  const offset = vertexIndex * 12;
  vertices[offset] = x;
  vertices[offset + 1] = y;
  vertices[offset + 2] = z;
  vertices[offset + 4] = 1;
  vertices[offset + 6] = uvX;
  vertices[offset + 7] = uvY;
  vertices[offset + 8] = 1;
  vertices[offset + 11] = 1;
}

function pushNonDegenerateTri(
  indices: number[],
  vertices: Float32Array,
  a: number,
  b: number,
  c: number,
): void {
  const ax = vertices[a * 12];
  const az = vertices[a * 12 + 2];
  const bx = vertices[b * 12];
  const bz = vertices[b * 12 + 2];
  const cx = vertices[c * 12];
  const cz = vertices[c * 12 + 2];
  if ((ax === bx && az === bz) || (bx === cx && bz === cz) || (ax === cx && az === cz)) return;
  indices.push(a, b, c);
}

function appendClipmapRingQuads(
  indices: number[],
  vertices: Float32Array,
  baseVertex: number,
  halfCells: number,
  holeHalfCells: number,
): void {
  const side = halfCells * 2 + 1;
  for (let iz = -halfCells; iz < halfCells; iz++) {
    for (let ix = -halfCells; ix < halfCells; ix++) {
      if (
        holeHalfCells > 0 &&
        ix >= -holeHalfCells &&
        ix < holeHalfCells &&
        iz >= -holeHalfCells &&
        iz < holeHalfCells
      ) {
        continue;
      }
      const row0 = baseVertex + (iz + halfCells) * side + (ix + halfCells);
      const tl = row0;
      const tr = row0 + 1;
      const bl = row0 + side;
      const br = bl + 1;
      if (ix >= 0 === iz >= 0) {
        pushNonDegenerateTri(indices, vertices, tl, bl, br);
        pushNonDegenerateTri(indices, vertices, tl, br, tr);
      } else {
        pushNonDegenerateTri(indices, vertices, tl, bl, tr);
        pushNonDegenerateTri(indices, vertices, tr, bl, br);
      }
    }
  }
}

function perimeterLoopCoord(step: number, halfSegments: number): readonly [number, number] {
  const sideLen = halfSegments * 2;
  const edge = Math.floor(step / sideLen);
  const t = (step - edge * sideLen) / halfSegments - 1;
  if (edge === 0) return [t, -1];
  if (edge === 1) return [1, t];
  if (edge === 2) return [-t, 1];
  return [-1, -t];
}

function buildConcentricOceanClipmapMesh(
  waterY: number,
  baseCellM: number,
): {
  readonly vertices: Float32Array;
  readonly indices: Uint32Array;
  readonly maxWaveHalfM: number;
} {
  const halfCells = OCEAN_CLIPMAP_HALF_CELLS;
  const holeHalf = halfCells >> 1;
  const side = halfCells * 2 + 1;
  const ringVertCount = side * side;
  const skirtSteps = holeHalf * 8;
  const totalVerts = OCEAN_CLIPMAP_RING_COUNT * ringVertCount + skirtSteps * 2;
  const vertices = new Float32Array(totalVerts * 12);
  const indexList: number[] = [];

  for (let ring = 0; ring < OCEAN_CLIPMAP_RING_COUNT; ring++) {
    const cellM = baseCellM * (1 << ring);
    const ringKind = ring < OCEAN_CLIPMAP_RING_COUNT - 1 ? 0 : 1;
    const baseVertex = ring * ringVertCount;
    for (let iz = -halfCells; iz <= halfCells; iz++) {
      const onEdgeZ = Math.abs(iz) === halfCells;
      for (let ix = -halfCells; ix <= halfCells; ix++) {
        const sx = snapClipmapPerimeterIndex(ix, onEdgeZ);
        const sz = snapClipmapPerimeterIndex(iz, Math.abs(ix) === halfCells);
        const vIdx = baseVertex + (iz + halfCells) * side + (ix + halfCells);
        writeClipmapVertex(vertices, vIdx, sx * cellM, waterY, sz * cellM, cellM, ringKind);
      }
    }
    appendClipmapRingQuads(indexList, vertices, baseVertex, halfCells, ring === 0 ? 0 : holeHalf);
  }

  const maxCellM = baseCellM * (1 << (OCEAN_CLIPMAP_RING_COUNT - 1));
  const maxWaveHalfM = halfCells * maxCellM;
  const skirtBase = OCEAN_CLIPMAP_RING_COUNT * ringVertCount;
  for (let step = 0; step < skirtSteps; step++) {
    const [nx, nz] = perimeterLoopCoord(step, holeHalf);
    writeClipmapVertex(
      vertices,
      skirtBase + step * 2,
      nx * maxWaveHalfM,
      waterY,
      nz * maxWaveHalfM,
      maxCellM,
      1,
    );
    writeClipmapVertex(vertices, skirtBase + step * 2 + 1, nx, waterY, nz, maxCellM * 4, 2);
  }
  for (let step = 0; step < skirtSteps; step++) {
    const next = (step + 1) % skirtSteps;
    const inner0 = skirtBase + step * 2;
    const outer0 = inner0 + 1;
    const inner1 = skirtBase + next * 2;
    const outer1 = inner1 + 1;
    indexList.push(inner0, inner1, outer0, inner1, outer1, outer0);
  }
  return { vertices, indices: Uint32Array.from(indexList), maxWaveHalfM };
}

function invertWorldPointXZ(
  matrix: ArrayLike<number>,
  worldPos: readonly [number, number, number],
  out: [number, number],
): void {
  const dx = worldPos[0] - Number(matrix[12]);
  const dy = worldPos[1] - Number(matrix[13]);
  const dz = worldPos[2] - Number(matrix[14]);
  const m00 = Number(matrix[0]);
  const m01 = Number(matrix[1]);
  const m02 = Number(matrix[2]);
  const m20 = Number(matrix[8]);
  const m21 = Number(matrix[9]);
  const m22 = Number(matrix[10]);
  const sx2 = m00 * m00 + m01 * m01 + m02 * m02;
  const sz2 = m20 * m20 + m21 * m21 + m22 * m22;
  out[0] = sx2 > 1e-12 ? (dx * m00 + dy * m01 + dz * m02) / sx2 : dx;
  out[1] = sz2 > 1e-12 ? (dx * m20 + dy * m21 + dz * m22) / sz2 : dz;
}

function extractTextureAssetHandle(
  rawValue: MaterialValue | null | undefined,
  registry: WaterRegistryLike,
): AssetHandle | undefined {
  if (typeof rawValue === 'string' && rawValue.length > 0) {
    return resolveWaterRegistryGuid(registry, rawValue);
  }
  if (
    rawValue &&
    typeof rawValue === 'object' &&
    !Array.isArray(rawValue) &&
    'texture' in rawValue
  ) {
    const nested = rawValue.texture;
    if (typeof nested === 'number') return nested > 0 ? nested : undefined;
    if (typeof nested === 'string' && nested.length > 0) {
      return resolveWaterRegistryGuid(registry, nested);
    }
  }
  return undefined;
}

export function ensureWaterTextureRef(
  source: KernelSceneSource,
  registry: WaterRegistryLike,
  rawValue: MaterialValue | null | undefined,
  uploadedRevisions: Map<number, number>,
): string | undefined {
  const handle = extractTextureAssetHandle(rawValue, registry);
  const handleId = handle === undefined ? 0 : Number(handle);
  if (handle === undefined || handleId <= 0) return undefined;
  const revisionResult = registry.revision(handle);
  if (!revisionResult.ok) return undefined;
  const textureKey = `ecs.water.tex:${handleId}`;
  if (uploadedRevisions.get(handleId) === revisionResult.value) return textureKey;

  const textureAsset = readWaterRegistryAsset<TextureAsset>(registry, handle);
  if (textureAsset?.kind !== 'texture' || textureAsset.data.byteLength < 4) return undefined;
  source.removeTexture(textureKey);
  const uploaded = source.ensureTexture({
    key: textureKey,
    width: textureAsset.shape.extent.width,
    height: textureAsset.shape.extent.height,
    data: textureAsset.data,
    srgb: textureAsset.colorSpace === 'srgb',
  });
  if (!uploaded.ok) return undefined;
  uploadedRevisions.set(handleId, revisionResult.value);
  return textureKey;
}

export interface ResolvedBodyCookedWaves {
  readonly waves: readonly CookedGerstnerWave[];
  readonly waveSet: CookedGerstnerWaveSet;
  readonly waveSetGuid: string | undefined;
  readonly supportsWaves: boolean;
  readonly depthMaskM: number;
  readonly rev: number;
}

const fallbackWaveSetCache = new Map<number, CookedGerstnerWaveSet>();
const authoredWaveSetCache = new WeakMap<
  WaterRegistryLike,
  Map<string, { readonly revision: number; readonly result: ResolvedBodyCookedWaves }>
>();

function getCachedFallbackWaveSet(maxWaveHeightM: number): CookedGerstnerWaveSet {
  const heightScale = Math.max(0.02, Math.min(2.5, maxWaveHeightM));
  const cacheKey = Math.round(heightScale * 1e6);
  const cached = fallbackWaveSetCache.get(cacheKey);
  if (cached !== undefined) return cached;

  let boundHeightM = 1e-4;
  const waves = FALLBACK_GERSTNER_SPECS.map(([dirX, dirZ, ampRatio, wavelengthM, steepness]) => {
    const len = Math.hypot(dirX, dirZ) || 1;
    const amplitudeM = ampRatio * heightScale;
    boundHeightM += amplitudeM;
    return {
      directionXZ: [dirX / len, dirZ / len] as const,
      amplitudeM,
      wavelengthM,
      steepness,
    };
  });
  const cooked = cookGerstnerWaveSet({
    kind: 'water-wave-set',
    sourceMode: 'predefined',
    inputDigest: cacheKey.toString(16).padStart(64, '0'),
    maxWaveHeightM: boundHeightM,
    depthMaskM: 4.0,
    timeSource: 'scene-clock',
    waves,
  });
  const resolved: CookedGerstnerWaveSet = cooked.ok
    ? cooked.value
    : Object.freeze({
        inputDigest: '0'.repeat(64),
        waves: Object.freeze([]),
        depthMaskM: 4.0,
        maxWaveHeightM: 0,
        timeSource: 'scene-clock' as const,
      });
  fallbackWaveSetCache.set(cacheKey, resolved);
  return resolved;
}

export function resolveBodyCookedWaves(
  registry: WaterRegistryLike,
  body: WaterBodyAsset,
): ResolvedBodyCookedWaves {
  if (body.type !== 'river' && body.waveSetGuid) {
    const handle = resolveWaterRegistryGuid(registry, body.waveSetGuid);
    if (handle !== undefined) {
      const revisionResult = registry.revision(handle);
      const revision = revisionResult.ok ? revisionResult.value : 1;
      let registryCache = authoredWaveSetCache.get(registry);
      if (!registryCache) {
        registryCache = new Map();
        authoredWaveSetCache.set(registry, registryCache);
      }
      const cached = registryCache.get(body.waveSetGuid);
      if (cached?.revision === revision) return cached.result;

      const waveAsset = readWaterRegistryAsset<WaterWaveSetAsset>(registry, handle);
      const cooked =
        waveAsset?.kind === 'water-wave-set' ? cookGerstnerWaveSet(waveAsset) : undefined;
      if (cooked?.ok) {
        const result: ResolvedBodyCookedWaves = Object.freeze({
          waves: cooked.value.waves,
          waveSet: cooked.value,
          waveSetGuid: body.waveSetGuid,
          supportsWaves: cooked.value.waves.length > 0,
          depthMaskM: cooked.value.depthMaskM,
          rev: revision,
        });
        registryCache.set(body.waveSetGuid, { revision, result });
        return result;
      }
    }
  }

  const fallbackHeightM =
    body.type === 'river'
      ? Math.min(0.06, body.maxWaveHeightM ?? 0.04)
      : (body.maxWaveHeightM ?? 0.28);
  const waveSet = getCachedFallbackWaveSet(fallbackHeightM);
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

export interface WaterSlwExclusionBoxInput {
  readonly worldMatrixM: ArrayLike<number>;
  readonly centerM: readonly [number, number, number];
  readonly halfExtentsM: readonly [number, number, number];
}

export function packExclusionObbAffineRows(
  out: Float32Array,
  floatOffset: number,
  box: WaterSlwExclusionBoxInput,
): boolean {
  const matrix = box.worldMatrixM;
  const [halfX, halfY, halfZ] = box.halfExtentsM;
  if (matrix.length < 16 || !(halfX > 1e-6 && halfY > 1e-6 && halfZ > 1e-6)) return false;

  const a00 = Number(matrix[0]) * halfX;
  const a10 = Number(matrix[1]) * halfX;
  const a20 = Number(matrix[2]) * halfX;
  const a01 = Number(matrix[4]) * halfY;
  const a11 = Number(matrix[5]) * halfY;
  const a21 = Number(matrix[6]) * halfY;
  const a02 = Number(matrix[8]) * halfZ;
  const a12 = Number(matrix[9]) * halfZ;
  const a22 = Number(matrix[10]) * halfZ;

  const c00 = a11 * a22 - a21 * a12;
  const c01 = a21 * a02 - a01 * a22;
  const c02 = a01 * a12 - a11 * a02;
  const det = a00 * c00 + a10 * c01 + a20 * c02;
  if (!Number.isFinite(det) || Math.abs(det) <= 1e-12) return false;

  const invDet = 1 / det;
  const c10 = a20 * a12 - a10 * a22;
  const c11 = a00 * a22 - a20 * a02;
  const c12 = a10 * a02 - a00 * a12;
  const c20 = a10 * a21 - a20 * a11;
  const c21 = a20 * a01 - a00 * a21;
  const c22 = a00 * a11 - a10 * a01;

  const [cx, cy, cz] = box.centerM;
  const ox =
    Number(matrix[0]) * cx + Number(matrix[4]) * cy + Number(matrix[8]) * cz + Number(matrix[12]);
  const oy =
    Number(matrix[1]) * cx + Number(matrix[5]) * cy + Number(matrix[9]) * cz + Number(matrix[13]);
  const oz =
    Number(matrix[2]) * cx + Number(matrix[6]) * cy + Number(matrix[10]) * cz + Number(matrix[14]);
  if (!Number.isFinite(ox) || !Number.isFinite(oy) || !Number.isFinite(oz)) return false;

  out[floatOffset] = c00 * invDet;
  out[floatOffset + 1] = c01 * invDet;
  out[floatOffset + 2] = c02 * invDet;
  out[floatOffset + 3] = -(c00 * ox + c01 * oy + c02 * oz) * invDet;
  out[floatOffset + 4] = c10 * invDet;
  out[floatOffset + 5] = c11 * invDet;
  out[floatOffset + 6] = c12 * invDet;
  out[floatOffset + 7] = -(c10 * ox + c11 * oy + c12 * oz) * invDet;
  out[floatOffset + 8] = c20 * invDet;
  out[floatOffset + 9] = c21 * invDet;
  out[floatOffset + 10] = c22 * invDet;
  out[floatOffset + 11] = -(c20 * ox + c21 * oy + c22 * oz) * invDet;
  return true;
}

export interface PackWaterSlwUniformsInput {
  readonly elapsedSeconds: number;
  readonly previousElapsedSeconds?: number | undefined;
  readonly hasOpaqueDepthSnapshot?: boolean | undefined;
  readonly waterLevelY: number;
  readonly fixedWaterDepthM: number;
  readonly matAsset: MaterialAsset | undefined;
  readonly farMatAsset?: MaterialAsset | undefined;
  readonly zoneBed?: Pick<WaterFluidBed, 'minX' | 'minZ' | 'invSpanX' | 'invSpanZ'> | undefined;
  readonly bedLevelOffsetM?: number | undefined;
  readonly farBounds: readonly [number, number, number, number];
  readonly fluid?:
    | { readonly centerXZ: readonly [number, number]; readonly extentXZ: readonly [number, number] }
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
  readonly exclusionVolumes?: readonly WaterSlwExclusionBoxInput[] | undefined;
  readonly subViewportSizePx?: readonly [number, number] | undefined;
  readonly oceanClipmap?:
    | {
        readonly snapLocalXZ: readonly [number, number];
        readonly cameraLocalXZ: readonly [number, number];
        readonly centerLocalXZ: readonly [number, number];
        readonly maxWaveHalfM: number;
      }
    | undefined;
}

function readMaterialScalar(
  values: Readonly<Record<string, MaterialValue | null>>,
  parameterName: string,
  fallback: number,
  min?: number,
): number {
  const value = values[parameterName];
  const resolved = typeof value === 'number' && Number.isFinite(value) ? value : fallback;
  return min === undefined ? resolved : Math.max(min, resolved);
}

function readMaterialVec3(
  values: Readonly<Record<string, MaterialValue | null>>,
  parameterName: string,
  fallback: readonly [number, number, number],
): readonly [number, number, number] {
  const value = values[parameterName];
  if (Array.isArray(value) && value.length >= 3) {
    const x = Number(value[0]);
    const y = Number(value[1]);
    const z = Number(value[2]);
    if (Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z)) return [x, y, z];
  }
  return fallback;
}

function writeUniformSlot(
  out: Float32Array,
  slot: number,
  x: number,
  y: number,
  z: number,
  w: number,
): void {
  const base = slot * 4;
  out[base] = x;
  out[base + 1] = y;
  out[base + 2] = z;
  out[base + 3] = w;
}

function writeVec3UniformSlot(
  out: Float32Array,
  slot: number,
  rgb: readonly [number, number, number],
  w: number,
): void {
  writeUniformSlot(out, slot, rgb[0], rgb[1], rgb[2], w);
}

function packWaterSlwFieldAndExclusions(out: Float32Array, input: PackWaterSlwUniformsInput): void {
  if (input.fluid !== undefined) {
    writeUniformSlot(
      out,
      FLUID_GRID_VEC4_SLOT,
      input.fluid.centerXZ[0],
      input.fluid.centerXZ[1],
      1 / Math.max(input.fluid.extentXZ[0], 1e-6),
      1 / Math.max(input.fluid.extentXZ[1], 1e-6),
    );
    out[OCEAN_PARAMS_VEC4_SLOT * 4] = 1;
  }
  if (input.ocean !== undefined) {
    const oceanBase = OCEAN_PARAMS_VEC4_SLOT * 4;
    const invTileLength = 1 / Math.max(input.ocean.tileLengthM, 1e-6);
    const origin = input.ocean.originXZ;
    const displacesBit = (input.ocean.displaces ?? origin !== undefined) ? 1 : 0;
    const worldMode = origin === undefined ? 0 : input.ocean.foam === true ? 2 : 1;
    out[oceanBase + 1] = invTileLength;
    out[oceanBase + 2] = input.ocean.normalStrength;
    out[oceanBase + 3] = 1 + displacesBit * 2 + worldMode * 4;
    if (origin !== undefined) {
      out[OCEAN_ORIGIN_VEC4_SLOT * 4] = origin[0] * invTileLength;
      out[OCEAN_ORIGIN_VEC4_SLOT * 4 + 1] = origin[1] * invTileLength;
    }
  }
  if (
    input.subViewportSizePx !== undefined &&
    input.subViewportSizePx[0] > 0 &&
    input.subViewportSizePx[1] > 0
  ) {
    out[OCEAN_ORIGIN_VEC4_SLOT * 4 + 2] = input.subViewportSizePx[0];
    out[OCEAN_ORIGIN_VEC4_SLOT * 4 + 3] = input.subViewportSizePx[1];
  }
  if (input.exclusionVolumes !== undefined) {
    let writtenCount = 0;
    for (const exclusionBox of input.exclusionVolumes) {
      if (writtenCount >= WATER_SLW_MAX_EXCLUSION_OBBS) break;
      const floatOffset = (EXCLUSION_OBB_FIRST_VEC4_SLOT + writtenCount * 3) * 4;
      if (packExclusionObbAffineRows(out, floatOffset, exclusionBox)) writtenCount++;
    }
  }
  if (input.oceanClipmap !== undefined) {
    writeUniformSlot(
      out,
      OCEAN_CLIPMAP_SNAP_VEC4_SLOT,
      input.oceanClipmap.snapLocalXZ[0],
      input.oceanClipmap.snapLocalXZ[1],
      input.oceanClipmap.cameraLocalXZ[0],
      input.oceanClipmap.cameraLocalXZ[1],
    );
    writeUniformSlot(
      out,
      OCEAN_CLIPMAP_META_VEC4_SLOT,
      1,
      input.oceanClipmap.centerLocalXZ[0],
      input.oceanClipmap.centerLocalXZ[1],
      input.oceanClipmap.maxWaveHalfM,
    );
  }
}

export function packWaterSlwUniforms(out: Float32Array, input: PackWaterSlwUniformsInput): void {
  out.fill(0);
  const values = input.matAsset?.values ?? {};
  const specularScale = readMaterialScalar(values, 'specular', 0.25);
  const rootF0 = Math.sqrt(Math.max(0.015, Math.min(0.08, 0.08 * specularScale)));
  const physicalIor = (1 + rootF0) / Math.max(1 - rootF0, 0.1);

  writeUniformSlot(
    out,
    0,
    input.elapsedSeconds,
    input.previousElapsedSeconds ?? input.elapsedSeconds,
    input.hasOpaqueDepthSnapshot === true ? 1 : 0,
    input.waterLevelY,
  );
  writeVec3UniformSlot(
    out,
    1,
    readMaterialVec3(values, 'absorptionPerM', [0.38, 0.085, 0.032]),
    readMaterialScalar(values, 'phaseG', 0.22),
  );
  writeVec3UniformSlot(
    out,
    2,
    readMaterialVec3(values, 'scatteringPerM', [0.025, 0.055, 0.068]),
    physicalIor,
  );
  writeVec3UniformSlot(
    out,
    3,
    readMaterialVec3(values, 'colorScaleBehindWater', [1, 1, 1]),
    readMaterialScalar(values, 'maximumOpticalDistanceM', 200),
  );
  for (const [slot, x, y, z, w] of SLW_SCALAR_QUAD_SLOTS) {
    writeUniformSlot(
      out,
      slot,
      readMaterialScalar(values, x[0], x[1], x[2]),
      readMaterialScalar(values, y[0], y[1], y[2]),
      readMaterialScalar(values, z[0], z[1], z[2]),
      readMaterialScalar(values, w[0], w[1], w[2]),
    );
  }
  writeUniformSlot(
    out,
    7,
    readMaterialScalar(values, 'surfaceCrestFoamAmount', 0.55),
    readMaterialScalar(values, 'surfaceCrestFoamCompressionMinimum', 0.14),
    readMaterialScalar(values, 'surfaceCrestFoamCompressionRange', 0.32, 0.05),
    Math.max(0.25, input.fixedWaterDepthM),
  );
  if (input.zoneBed !== undefined) {
    writeUniformSlot(
      out,
      8,
      input.zoneBed.minX,
      input.zoneBed.minZ,
      input.zoneBed.invSpanX,
      input.zoneBed.invSpanZ,
    );
  }
  writeUniformSlot(
    out,
    9,
    input.farBounds[0],
    input.farBounds[1],
    input.farBounds[2],
    input.farBounds[3],
  );
  writeVec3UniformSlot(
    out,
    12,
    readMaterialVec3(values, 'foamEmissiveColor', [0, 0, 0]),
    readMaterialScalar(values, 'normalFlatness', 0.0),
  );
  writeVec3UniformSlot(
    out,
    13,
    readMaterialVec3(values, 'waterAlbedo', [0.04, 0.14, 0.2]),
    input.bedLevelOffsetM ?? 0,
  );
  const switches = input.matAsset?.staticSwitches;
  const wpoWaveScale =
    switches?.waterWaves === false ? 0 : readMaterialScalar(values, 'WPOWaveScale', 1.0, 0.0);
  const refractionBottom =
    switches?.waterRefraction === false
      ? 0
      : Math.min(1, readMaterialScalar(values, 'refractionBottomAmount', 1.0, 0.0));
  const reflectionScale =
    switches?.waterReflections === false ? 0 : Math.min(1, Math.max(0, specularScale / 0.225));
  const ssrEnabled = switches?.waterSsr === false ? 0 : 1;
  writeUniformSlot(out, 31, wpoWaveScale, refractionBottom, reflectionScale, ssrEnabled);
  const causticsMaxIntensity = readMaterialScalar(values, 'causticsMaxIntensity', 1.0, 0.0);
  if (input.farMatAsset !== undefined) {
    const farValues = input.farMatAsset.values ?? {};
    const farSwitches = input.farMatAsset.staticSwitches;
    const farSpecularScale = readMaterialScalar(farValues, 'specular', specularScale);
    const farRootF0 = Math.sqrt(Math.max(0.015, Math.min(0.08, 0.08 * farSpecularScale)));
    const farPhysicalIor = (1 + farRootF0) / Math.max(1 - farRootF0, 0.1);
    const farReflectionScale =
      farSwitches?.waterReflections === false
        ? 0
        : Math.min(1, Math.max(0, farSpecularScale / 0.225));
    writeVec3UniformSlot(
      out,
      32,
      readMaterialVec3(
        farValues,
        'absorptionPerM',
        readMaterialVec3(values, 'absorptionPerM', [0.38, 0.085, 0.032]),
      ),
      readMaterialScalar(farValues, 'phaseG', readMaterialScalar(values, 'phaseG', 0.22)),
    );
    writeVec3UniformSlot(
      out,
      33,
      readMaterialVec3(
        farValues,
        'scatteringPerM',
        readMaterialVec3(values, 'scatteringPerM', [0.025, 0.055, 0.068]),
      ),
      farPhysicalIor,
    );
    writeVec3UniformSlot(
      out,
      34,
      readMaterialVec3(
        farValues,
        'waterAlbedo',
        readMaterialVec3(values, 'waterAlbedo', [0.04, 0.14, 0.2]),
      ),
      farReflectionScale,
    );
    writeUniformSlot(
      out,
      35,
      readMaterialScalar(farValues, 'roughness', readMaterialScalar(values, 'roughness', 0.02)),
      readMaterialScalar(
        farValues,
        'fresnelRoughness',
        readMaterialScalar(values, 'fresnelRoughness', 0.12),
      ),
      readMaterialScalar(
        farValues,
        'distantNormalStrength',
        readMaterialScalar(values, 'distantNormalStrength', 0.06),
      ),
      readMaterialScalar(
        farValues,
        'distantNormalTilingM',
        readMaterialScalar(values, 'distantNormalTilingM', 120.0, 1.0),
        1.0,
      ),
    );
    writeUniformSlot(
      out,
      36,
      1.0,
      readMaterialScalar(farValues, 'foamAmount', readMaterialScalar(values, 'foamAmount', 0.85)),
      readMaterialScalar(
        farValues,
        'normalStrength',
        readMaterialScalar(values, 'normalStrength', 0.25),
      ),
      causticsMaxIntensity,
    );
  } else {
    writeUniformSlot(out, 36, 0.0, 0.0, 0.0, causticsMaxIntensity);
  }
  packWaterSlwFieldAndExclusions(out, input);
}

type WorldAabb6 = readonly [number, number, number, number, number, number];
type MutableAabb6 = [number, number, number, number, number, number] | Float32Array;

interface BuiltWaterMesh {
  readonly vertices: Float32Array;
  readonly indices: Uint32Array;
  readonly farBounds: readonly [number, number, number, number];
  readonly localAabb: WorldAabb6;
  readonly oceanClipmap?: OceanClipmapSpec | undefined;
}

export type WaterRenderUnreadyReason = 'missing-cooked-mesh-guid' | 'unresolved-cooked-mesh-asset';

export interface WaterRenderUnreadyDiagnostic {
  readonly entity: number;
  readonly bodyType: WaterBodyAsset['type'];
  readonly reason: WaterRenderUnreadyReason;
  readonly missingGuid?: string | undefined;
}

export interface WaterBodyExclusionCandidate extends WaterSlwExclusionBoxInput {
  readonly mode: number;
  readonly targetBodies: readonly number[];
  readonly worldAabb?: WorldAabb6 | undefined;
  readonly affineRows?: Float32Array | undefined;
}

interface TrackedWaterEntry {
  readonly syntheticId: number;
  readonly materialKey: string;
  readonly worldAabb: Float32Array;
  readonly uniformScratch: Float32Array;
  meshKey: string;
  assetHandle: number;
  revision: number;
  zoneRevision: number;
  overlapSignature: string;
  worldMatrix: Float32Array;
  layerMask: number;
  farBounds: readonly [number, number, number, number];
  localAabb: WorldAabb6;
  oceanClipmap: OceanClipmapSpec | undefined;
  zoneGuid: string | undefined;
  waves: readonly CookedGerstnerWave[];
  lastDrawOrdinal: number;
  lastTextures: WaterDrawSurfaceTextures | undefined;
  foamNormalTexKey: string;
}

interface SyncCandidateBody {
  entity: number;
  bodyHandle: AssetHandle;
  asset: WaterBodyAsset;
  revision: number;
  layerMask: number;
  readonly worldMatrix: Float32Array;
  priority: number;
  footprint: WaterBodyWorldFootprint | undefined;
  boundsXZ: WorldBoundsXZ | undefined;
}

function hashOverlapSignature(sig: string): string {
  let h = 2166136261;
  for (let i = 0; i < sig.length; i++) {
    h ^= sig.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(16);
}

function resolveCandidateBoundsXZ(
  asset: WaterBodyAsset,
  worldMatrix: Float32Array,
  zone: ResolvedZoneExtents,
  footprint: WaterBodyWorldFootprint | undefined,
): WorldBoundsXZ | undefined {
  if (asset.type !== 'ocean') return footprint?.boundsXZ;
  const cx = (asset.oceanCenterM ? asset.oceanCenterM[0] : 0) + Number(worldMatrix[12] ?? 0);
  const cz = (asset.oceanCenterM ? asset.oceanCenterM[1] : 0) + Number(worldMatrix[14] ?? 0);
  const halfX = Math.max(8, (asset.oceanExtentM ? asset.oceanExtentM[0] : zone.innerSpanX) * 0.5);
  const halfZ = Math.max(8, (asset.oceanExtentM ? asset.oceanExtentM[1] : zone.innerSpanZ) * 0.5);
  const base: WorldBoundsXZ = [cx - halfX, cz - halfZ, cx + halfX, cz + halfZ];
  if (!footprint) return base;
  return [
    Math.min(base[0], footprint.boundsXZ[0]),
    Math.min(base[1], footprint.boundsXZ[1]),
    Math.max(base[2], footprint.boundsXZ[2]),
    Math.max(base[3], footprint.boundsXZ[3]),
  ];
}

function buildOverlappedOceanMesh(
  asset: WaterBodyAsset,
  zone: ResolvedZoneExtents,
  worldMatrix: Float32Array,
  higherFootprints: readonly WaterBodyWorldFootprint[],
): BuiltWaterMesh {
  const waterY = asset.baseHeightM + (asset.heightOffsetM ?? 0);
  const cx = asset.oceanCenterM ? asset.oceanCenterM[0] : 0;
  const cz = asset.oceanCenterM ? asset.oceanCenterM[1] : 0;
  const innerSpanX = Math.max(
    16,
    Math.min(16384, asset.oceanExtentM ? asset.oceanExtentM[0] : zone.innerSpanX),
  );
  const innerSpanZ = Math.max(
    16,
    Math.min(16384, asset.oceanExtentM ? asset.oceanExtentM[1] : zone.innerSpanZ),
  );
  const grid = buildSubdividedOceanGridMesh(cx, cz, innerSpanX, innerSpanZ, waterY);
  const clipped = clipWaterMeshByHigherBodies(grid, worldMatrix, higherFootprints);
  const inner: BuiltWaterMesh = {
    vertices: clipped.vertices,
    indices: clipped.indices,
    farBounds: [innerSpanX * 0.5, innerSpanZ * 0.5, innerSpanX * 0.5, innerSpanZ * 0.5],
    localAabb: [
      cx - innerSpanX * 0.5,
      waterY,
      cz - innerSpanZ * 0.5,
      cx + innerSpanX * 0.5,
      waterY,
      cz + innerSpanZ * 0.5,
    ],
  };
  return appendOceanFarSkirtMesh(inner, asset, zone);
}

function resolveWaterBodyMeshWithOverlap(
  world: World,
  registry: WaterRegistryLike,
  asset: WaterBodyAsset,
  zone: ResolvedZoneExtents,
  worldMatrix: Float32Array,
  higherFootprints: readonly WaterBodyWorldFootprint[],
): ResolvedWaterBodyMeshResult {
  if (higherFootprints.length === 0) return resolveWaterBodyMesh(world, registry, asset, zone);
  if (asset.type === 'ocean' && (asset.geometrySnapshot?.queryFootprint.holes.length ?? 0) === 0) {
    return {
      ok: true,
      mesh: buildOverlappedOceanMesh(asset, zone, worldMatrix, higherFootprints),
    };
  }
  const resolved = resolveWaterBodyMesh(world, registry, asset, zone);
  if (!resolved.ok) return resolved;
  const clipped = clipWaterMeshByHigherBodies(resolved.mesh, worldMatrix, higherFootprints);
  return {
    ok: true,
    mesh: {
      ...resolved.mesh,
      vertices: clipped.vertices,
      indices: clipped.indices,
    },
  };
}

interface PreparedLiveBody {
  readonly entry: TrackedWaterEntry;
  readonly materialAsset: MaterialAsset | undefined;
  readonly normalTexKey: string;
  readonly textures: WaterDrawSurfaceTextures;
  readonly uploadBody: WaterWaveUploadBody;
  readonly infoDescriptor: WaterInfoDescriptorInput | undefined;
}

interface EcsBodyUnderwaterSummary {
  entity: number;
  levelY: number;
  minX: number;
  minZ: number;
  maxX: number;
  maxZ: number;
}

interface PooledExclusionRecord extends WaterBodyExclusionCandidate, WaterAdvancedExclusionVolume {
  mode: number;
  readonly targetBodies: number[];
  readonly worldMatrixM: Float32Array;
  readonly centerM: [number, number, number];
  readonly halfExtentsM: [number, number, number];
  readonly worldAabb: [number, number, number, number, number, number];
  readonly affineRows: Float32Array;
  readonly excludesBody: (advBody: WaterAdvancedBody) => boolean;
}

export interface EcsWaterSyncOptions {
  readonly supportsScene4Bgl?: boolean | undefined;
  readonly assets?: KernelAssetApi | undefined;
  readonly maxStorageBuffersPerShaderStage?: number | undefined;
  readonly ensureOpaqueDepthTexture?:
    | ((width: number, height: number) => TextureId | undefined)
    | undefined;
}

/** Single center-extents `|M| * halfExtents` AABB transform shared by water meshes and 3D OBB exclusions. */
function writeTransformedBoxAabb(
  out: MutableAabb6,
  matrix: ArrayLike<number>,
  cx: number,
  cy: number,
  cz: number,
  hx: number,
  hy: number,
  hz: number,
): void {
  const m0 = Number(matrix[0]);
  const m1 = Number(matrix[1]);
  const m2 = Number(matrix[2]);
  const m4 = Number(matrix[4]);
  const m5 = Number(matrix[5]);
  const m6 = Number(matrix[6]);
  const m8 = Number(matrix[8]);
  const m9 = Number(matrix[9]);
  const m10 = Number(matrix[10]);
  const wx = m0 * cx + m4 * cy + m8 * cz + Number(matrix[12]);
  const wy = m1 * cx + m5 * cy + m9 * cz + Number(matrix[13]);
  const wz = m2 * cx + m6 * cy + m10 * cz + Number(matrix[14]);
  const ex = Math.abs(m0) * hx + Math.abs(m4) * hy + Math.abs(m8) * hz;
  const ey = Math.abs(m1) * hx + Math.abs(m5) * hy + Math.abs(m9) * hz;
  const ez = Math.abs(m2) * hx + Math.abs(m6) * hy + Math.abs(m10) * hz;
  out[0] = wx - ex;
  out[1] = wy - ey;
  out[2] = wz - ez;
  out[3] = wx + ex;
  out[4] = wy + ey;
  out[5] = wz + ez;
}

function writeWorldAabbFromLocal(
  out: Float32Array,
  localAabb: WorldAabb6,
  matrix: ArrayLike<number>,
  verticalPadM: number,
): void {
  writeTransformedBoxAabb(
    out,
    matrix,
    (localAabb[0] + localAabb[3]) * 0.5,
    (localAabb[1] + localAabb[4]) * 0.5,
    (localAabb[2] + localAabb[5]) * 0.5,
    Math.max(0, (localAabb[3] - localAabb[0]) * 0.5),
    Math.max(0, (localAabb[4] - localAabb[1]) * 0.5) + verticalPadM,
    Math.max(0, (localAabb[5] - localAabb[2]) * 0.5),
  );
}

export function computeExclusionObbWorldAabb(box: WaterSlwExclusionBoxInput): WorldAabb6 {
  const out: [number, number, number, number, number, number] = [0, 0, 0, 0, 0, 0];
  writeTransformedBoxAabb(out, box.worldMatrixM, ...box.centerM, ...box.halfExtentsM);
  return out;
}

function aabbIntersects3D(a: ArrayLike<number>, b: ArrayLike<number>): boolean {
  return (
    Number(a[0]) <= Number(b[3]) &&
    Number(a[3]) >= Number(b[0]) &&
    Number(a[1]) <= Number(b[4]) &&
    Number(a[4]) >= Number(b[1]) &&
    Number(a[2]) <= Number(b[5]) &&
    Number(a[5]) >= Number(b[2])
  );
}

function computeCameraObbDistanceMetric(
  candidate: WaterBodyExclusionCandidate,
  cameraPosition: readonly [number, number, number],
): number | undefined {
  let rows = candidate.affineRows;
  if (!rows) {
    if (!packExclusionObbAffineRows(SCRATCH_OBB_AFFINE, 0, candidate)) return undefined;
    rows = SCRATCH_OBB_AFFINE;
  }
  const [camX, camY, camZ] = cameraPosition;
  const evalAxis = (base: number) =>
    Math.abs(
      Number(rows[base]) * camX +
        Number(rows[base + 1]) * camY +
        Number(rows[base + 2]) * camZ +
        Number(rows[base + 3]),
    );
  const q0 = evalAxis(0);
  const q1 = evalAxis(4);
  const q2 = evalAxis(8);
  const maxAbsQ = Math.max(q0, q1, q2);
  if (maxAbsQ <= 1) return maxAbsQ - 1;

  const axisDistance = (q: number, base: number) =>
    Math.max(0, q - 1) /
    (Math.hypot(Number(rows[base]), Number(rows[base + 1]), Number(rows[base + 2])) || 1);
  const dx = axisDistance(q0, 0);
  const dy = axisDistance(q1, 4);
  const dz = axisDistance(q2, 8);
  return dx * dx + dy * dy + dz * dz;
}

/**
 * Selects up to 4 (WATER_SLW_MAX_EXCLUSION_OBBS) active exclusion OBBs for a water body draw:
 *   1. Filters by mode / targetBodies applicability matching query.ts (0 = addListed, 1 = removeListed).
 *   2. Filters by 3D world AABB overlap against bodyWorldAabb.
 *   3. Ranks by signed/squared distance from cameraPosition to each OBB (zero per-draw heap allocations).
 */
export function selectWaterBodyExclusionVolumes<T extends WaterBodyExclusionCandidate>(
  exclusions: readonly T[],
  bodyEntity: number,
  bodyWorldAabb: ArrayLike<number>,
  cameraPosition: readonly [number, number, number],
  outBuffer?: T[],
  distancesScratch?: Float64Array,
): readonly T[] {
  const out = outBuffer ?? [];
  out.length = 0;
  if (exclusions.length === 0) return out;
  const distances = distancesScratch ?? new Float64Array(WATER_SLW_MAX_EXCLUSION_OBBS);

  for (let i = 0; i < exclusions.length; i++) {
    const candidate = exclusions[i] as T;
    const listsBody = candidate.targetBodies.includes(bodyEntity);
    if (!(candidate.mode === 0 ? listsBody : !listsBody)) continue;
    const candidateAabb = candidate.worldAabb ?? computeExclusionObbWorldAabb(candidate);
    if (!aabbIntersects3D(candidateAabb, bodyWorldAabb)) continue;
    const distMetric = computeCameraObbDistanceMetric(candidate, cameraPosition);
    if (distMetric === undefined) continue;

    let insertAt = out.length;
    if (out.length === WATER_SLW_MAX_EXCLUSION_OBBS) {
      if (distMetric >= (distances[WATER_SLW_MAX_EXCLUSION_OBBS - 1] as number)) continue;
      insertAt = WATER_SLW_MAX_EXCLUSION_OBBS - 1;
    } else {
      out.push(candidate);
    }
    while (insertAt > 0 && distMetric < (distances[insertAt - 1] as number)) {
      distances[insertAt] = distances[insertAt - 1] as number;
      out[insertAt] = out[insertAt - 1] as T;
      insertAt--;
    }
    distances[insertAt] = distMetric;
    out[insertAt] = candidate;
  }
  return out;
}

function interleavedVertexBounds(vertices: Float32Array): WorldAabb6 {
  if (vertices.length < 12) return [0, 0, 0, 0, 0, 0];
  const bounds = computeInterleavedBounds(vertices, 12);
  return [...bounds.min, ...bounds.max];
}

function convertMeshAssetToBuilt(mesh: MeshAsset): BuiltWaterMesh | undefined {
  if (!mesh.indices || mesh.indices.length < 3) return undefined;
  const indices =
    mesh.indices instanceof Uint32Array ? mesh.indices : Uint32Array.from(mesh.indices);
  const positions = copyMeshAttribute(mesh, 'position');
  if (positions instanceof Float32Array && positions.length >= 9) {
    const packed = packKernelMeshChannels(
      positions,
      copyMeshAttribute(mesh, 'normal'),
      copyMeshAttribute(mesh, 'uv'),
      copyMeshAttribute(mesh, 'tangent'),
    );
    return {
      vertices: packed.vertices,
      indices,
      farBounds: [0, 0, 0, 0],
      localAabb: [...packed.boundsMin, ...packed.boundsMax],
    };
  }
  if (
    mesh.vertices instanceof Float32Array &&
    mesh.vertices.length >= 36 &&
    mesh.vertices.length % 12 === 0
  ) {
    return {
      vertices: mesh.vertices,
      indices,
      farBounds: [0, 0, 0, 0],
      localAabb: interleavedVertexBounds(mesh.vertices),
    };
  }
  return undefined;
}

function mergeBuiltWaterMeshes(segments: readonly BuiltWaterMesh[]): BuiltWaterMesh | undefined {
  if (segments.length === 0) return undefined;
  if (segments.length === 1) return segments[0];
  let totalVertexFloats = 0;
  let totalIndices = 0;
  for (const seg of segments) {
    totalVertexFloats += seg.vertices.length;
    totalIndices += seg.indices.length;
  }
  const vertices = new Float32Array(totalVertexFloats);
  const indices = new Uint32Array(totalIndices);
  let vertexFloatOffset = 0;
  let vertexBase = 0;
  let indexOffset = 0;
  for (const seg of segments) {
    vertices.set(seg.vertices, vertexFloatOffset);
    for (let i = 0; i < seg.indices.length; i++) {
      indices[indexOffset + i] = (seg.indices[i] ?? 0) + vertexBase;
    }
    vertexFloatOffset += seg.vertices.length;
    vertexBase += Math.floor(seg.vertices.length / 12);
    indexOffset += seg.indices.length;
  }
  return {
    vertices,
    indices,
    farBounds: [0, 0, 0, 0],
    localAabb: interleavedVertexBounds(vertices),
  };
}

interface TransformSpanColumns {
  readonly pos: Float32Array;
  readonly quat: Float32Array;
  readonly scale: Float32Array;
}

function isIdentityMatrix4(matrix: Float32Array): boolean {
  for (let i = 0; i < 16; i++) {
    if (matrix[i] !== IDENTITY_MATRIX4[i]) return false;
  }
  return true;
}

function writeSpanEntityWorldMatrix(
  world: World,
  entity: EntityHandle,
  transforms: TransformSpanColumns,
  rowIndex: number,
  out: Float32Array,
): void {
  const copied = world[worldRead].copyArray(entity, GlobalTransform, 'world', out);
  if (copied === 16 && !isIdentityMatrix4(out)) return;

  const posBase = rowIndex * 3;
  const quatBase = rowIndex * 4;
  const x = Number(transforms.quat[quatBase]);
  const y = Number(transforms.quat[quatBase + 1]);
  const z = Number(transforms.quat[quatBase + 2]);
  const w = Number(transforms.quat[quatBase + 3]);
  const sx = Number(transforms.scale[posBase]);
  const sy = Number(transforms.scale[posBase + 1]);
  const sz = Number(transforms.scale[posBase + 2]);
  const x2 = x + x;
  const y2 = y + y;
  const z2 = z + z;
  const xx = x * x2;
  const xy = x * y2;
  const xz = x * z2;
  const yy = y * y2;
  const yz = y * z2;
  const zz = z * z2;
  const wx = w * x2;
  const wy = w * y2;
  const wz = w * z2;
  out[0] = (1 - (yy + zz)) * sx;
  out[1] = (xy + wz) * sx;
  out[2] = (xz - wy) * sx;
  out[3] = 0;
  out[4] = (xy - wz) * sy;
  out[5] = (1 - (xx + zz)) * sy;
  out[6] = (yz + wx) * sy;
  out[7] = 0;
  out[8] = (xz + wy) * sz;
  out[9] = (yz - wx) * sz;
  out[10] = (1 - (xx + yy)) * sz;
  out[11] = 0;
  out[12] = Number(transforms.pos[posBase]);
  out[13] = Number(transforms.pos[posBase + 1]);
  out[14] = Number(transforms.pos[posBase + 2]);
  out[15] = 1;
}

interface ResolvedZoneExtents {
  readonly innerSpanX: number;
  readonly innerSpanZ: number;
  readonly farSpanX: number;
  readonly farSpanZ: number;
  readonly targetCellM: number;
  readonly revision: number;
  readonly farMaterialGuid: string | undefined;
}

function resolveZoneExtents(world: World, registry: WaterRegistryLike): ResolvedZoneExtents {
  const queryResult = world.query({ read: [WaterZoneInstance] });
  let innerSpanX = 256;
  let innerSpanZ = 256;
  let farSpanX = 256;
  let farSpanZ = 256;
  let targetCellM = 2.0;
  let revision = 0;
  let farMaterialGuid: string | undefined;

  const spans = queryResult.ok ? queryResult.value.spans() : undefined;
  if (spans?.ok) {
    for (const span of spans.value) {
      for (let i = 0; i < span.length; i++) {
        const zoneInstance = world.get(span.entities[i] as EntityHandle, WaterZoneInstance);
        if (!zoneInstance.ok) continue;
        const handle = zoneInstance.value.zone;
        const revisionResult = registry.revision(handle);
        if (revisionResult.ok) revision = (revision * 31 + revisionResult.value) | 0;
        const zoneAsset = readWaterRegistryAsset<WaterZoneAsset>(registry, handle);
        if (!zoneAsset) continue;
        if (farMaterialGuid === undefined && zoneAsset.farMaterialGuid) {
          farMaterialGuid = zoneAsset.farMaterialGuid;
        }
        const zoneSpanX = Math.min(32768, Math.max(16, zoneAsset.extentM.spanXM));
        const zoneSpanZ = Math.min(32768, Math.max(16, zoneAsset.extentM.spanZM));
        innerSpanX = Math.max(innerSpanX, zoneSpanX);
        innerSpanZ = Math.max(innerSpanZ, zoneSpanZ);
        farSpanX = Math.max(
          farSpanX,
          zoneAsset.farExtentM
            ? Math.min(262144, Math.max(zoneSpanX, zoneAsset.farExtentM.spanXM))
            : zoneSpanX,
        );
        farSpanZ = Math.max(
          farSpanZ,
          zoneAsset.farExtentM
            ? Math.min(262144, Math.max(zoneSpanZ, zoneAsset.farExtentM.spanZM))
            : zoneSpanZ,
        );
        const cellLengthM =
          (Math.max(1, zoneAsset.tileSizeM || 16) /
            Math.max(1, zoneAsset.tessellationFactor || 8)) *
          Math.max(0.25, zoneAsset.lodScale || 1);
        targetCellM = Math.min(targetCellM, Math.max(0.5, cellLengthM));
      }
    }
  }
  return { innerSpanX, innerSpanZ, farSpanX, farSpanZ, targetCellM, revision, farMaterialGuid };
}

function matchesBodyUnderwaterSummary(
  ex: PooledExclusionRecord,
  ecsBodies: readonly EcsBodyUnderwaterSummary[],
  advBody: WaterAdvancedBody,
): boolean {
  if (ex.mode !== 0 && ex.targetBodies.length === 0) return true;
  for (let i = 0; i < ecsBodies.length; i++) {
    const body = ecsBodies[i] as EcsBodyUnderwaterSummary;
    if (Math.abs(body.levelY - advBody.level) > 1e-2) continue;
    if (
      body.maxX < advBody.boundsMinXZ[0] ||
      body.minX > advBody.boundsMaxXZ[0] ||
      body.maxZ < advBody.boundsMinXZ[1] ||
      body.minZ > advBody.boundsMaxXZ[1]
    ) {
      continue;
    }
    const listed = ex.targetBodies.includes(body.entity);
    if (ex.mode === 0 ? listed : !listed) return true;
  }
  return false;
}

function createPooledExclusionRecord(
  ecsBodies: readonly EcsBodyUnderwaterSummary[],
): PooledExclusionRecord {
  const record: PooledExclusionRecord = {
    mode: 0,
    targetBodies: [],
    worldMatrixM: new Float32Array(16),
    centerM: [0, 0, 0],
    halfExtentsM: [0, 0, 0],
    worldAabb: [0, 0, 0, 0, 0, 0],
    affineRows: new Float32Array(12),
    excludesBody: (advBody: WaterAdvancedBody) =>
      matchesBodyUnderwaterSummary(record, ecsBodies, advBody),
  };
  return record;
}

function resolveWorldCameraPosition(
  world: World,
  matrixScratch: Float32Array,
  out: [number, number, number],
): readonly [number, number, number] {
  out[0] = 0;
  out[1] = 0;
  out[2] = 0;
  const queryResult = world.query({ read: [Camera, Transform] });
  const spans = queryResult.ok ? queryResult.value.spans() : undefined;
  if (!spans?.ok) return out;
  for (const span of spans.value) {
    if (span.length === 0) continue;
    writeSpanEntityWorldMatrix(
      world,
      span.entities[0] as EntityHandle,
      span.get(Transform),
      0,
      matrixScratch,
    );
    out[0] = Number(matrixScratch[12]);
    out[1] = Number(matrixScratch[13]);
    out[2] = Number(matrixScratch[14]);
    break;
  }
  return out;
}

function readWorldAssetByGuid<T extends { readonly kind: string }>(
  world: World,
  registry: WaterRegistryLike,
  guid: string,
  expectedKind: T['kind'],
): T | undefined {
  const runtimeOwner = (world as { readonly assets?: Parameters<typeof runtimeAssetReference>[0] })
    .assets;
  const handle =
    resolveWaterRegistryGuid(registry, guid) ??
    (runtimeOwner ? runtimeAssetReference(runtimeOwner, guid) : undefined);
  if (handle === undefined) return undefined;
  const asset = readWaterRegistryAsset<T>(registry, handle);
  return asset?.kind === expectedKind ? asset : undefined;
}

function resolveCookedMeshByGuid(
  world: World,
  registry: WaterRegistryLike,
  guid: string,
): BuiltWaterMesh | undefined {
  const meshAsset = readWorldAssetByGuid<MeshAsset>(world, registry, guid, 'mesh');
  return meshAsset ? convertMeshAssetToBuilt(meshAsset) : undefined;
}

type ResolvedWaterBodyMeshResult =
  | { readonly ok: true; readonly mesh: BuiltWaterMesh }
  | {
      readonly ok: false;
      readonly reason: WaterRenderUnreadyReason;
      readonly missingGuid?: string | undefined;
    };

function resolveSingleCookedMesh(
  world: World,
  registry: WaterRegistryLike,
  guid: string | undefined,
): ResolvedWaterBodyMeshResult {
  if (!guid) return { ok: false, reason: 'missing-cooked-mesh-guid' };
  const built = resolveCookedMeshByGuid(world, registry, guid);
  return built
    ? { ok: true, mesh: built }
    : { ok: false, reason: 'unresolved-cooked-mesh-asset', missingGuid: guid };
}

function buildOceanZoneWaterMesh(asset: WaterBodyAsset, zone: ResolvedZoneExtents): BuiltWaterMesh {
  const waterY = asset.baseHeightM + (asset.heightOffsetM ?? 0);
  const cx = asset.oceanCenterM ? asset.oceanCenterM[0] : 0;
  const cz = asset.oceanCenterM ? asset.oceanCenterM[1] : 0;
  const innerSpanX = Math.max(
    16,
    Math.min(16384, asset.oceanExtentM ? asset.oceanExtentM[0] : zone.innerSpanX),
  );
  const innerSpanZ = Math.max(
    16,
    Math.min(16384, asset.oceanExtentM ? asset.oceanExtentM[1] : zone.innerSpanZ),
  );
  const outerSpanX = Math.max(innerSpanX, zone.farSpanX);
  const outerSpanZ = Math.max(innerSpanZ, zone.farSpanZ);
  const baseCellM = resolveOceanClipmapBaseCellM(zone.targetCellM);
  const clipmap = buildConcentricOceanClipmapMesh(waterY, baseCellM);
  const reachHalfX = Math.max(outerSpanX * 0.5, clipmap.maxWaveHalfM + 2048);
  const reachHalfZ = Math.max(outerSpanZ * 0.5, clipmap.maxWaveHalfM + 2048);
  return {
    vertices: clipmap.vertices,
    indices: clipmap.indices,
    farBounds: [innerSpanX * 0.5, innerSpanZ * 0.5, outerSpanX * 0.5, outerSpanZ * 0.5],
    localAabb: [cx - reachHalfX, waterY, cz - reachHalfZ, cx + reachHalfX, waterY, cz + reachHalfZ],
    oceanClipmap: {
      centerX: cx,
      centerZ: cz,
      baseCellM,
      maxWaveHalfM: clipmap.maxWaveHalfM,
    },
  };
}

/**
 * Appends a UE 5.9.0 `FWaterMeshSceneProxy` FarDistanceMesh ocean skirt ring around a cooked
 * inner ocean mesh (e.g. one with island cutouts) so `WaterZone.farExtentM` reaches the planet
 * horizon instead of terminating at the inner zone boundary.
 */
function appendOceanFarSkirtMesh(
  inner: BuiltWaterMesh,
  asset: WaterBodyAsset,
  zone: ResolvedZoneExtents,
): BuiltWaterMesh {
  const [minX, minY, minZ, maxX, maxY, maxZ] = inner.localAabb;
  const cx = (minX + maxX) * 0.5;
  const cz = (minZ + maxZ) * 0.5;
  const innerHalfX = Math.max(8, (maxX - minX) * 0.5);
  const innerHalfZ = Math.max(8, (maxZ - minZ) * 0.5);
  const outerHalfX = Math.max(innerHalfX, zone.farSpanX * 0.5);
  const outerHalfZ = Math.max(innerHalfZ, zone.farSpanZ * 0.5);
  if (outerHalfX <= innerHalfX + 1 && outerHalfZ <= innerHalfZ + 1) return inner;

  const waterY = asset.baseHeightM + (asset.heightOffsetM ?? 0);
  const halfSegments = 8;
  const skirtSteps = halfSegments * 8;
  const baseVertex = inner.vertices.length / 12;
  const skirtVerts = new Float32Array(skirtSteps * 2 * 12);
  const skirtIndices = new Uint32Array(skirtSteps * 6);
  for (let step = 0; step < skirtSteps; step++) {
    const [nx, nz] = perimeterLoopCoord(step, halfSegments);
    writeClipmapVertex(
      skirtVerts,
      step * 2,
      cx + nx * innerHalfX,
      waterY,
      cz + nz * innerHalfZ,
      0,
      0,
    );
    writeClipmapVertex(
      skirtVerts,
      step * 2 + 1,
      cx + nx * outerHalfX,
      waterY,
      cz + nz * outerHalfZ,
      0,
      0,
    );
    const next = (step + 1) % skirtSteps;
    const inner0 = baseVertex + step * 2;
    const outer0 = inner0 + 1;
    const inner1 = baseVertex + next * 2;
    const outer1 = inner1 + 1;
    const iBase = step * 6;
    skirtIndices[iBase] = inner0;
    skirtIndices[iBase + 1] = inner1;
    skirtIndices[iBase + 2] = outer0;
    skirtIndices[iBase + 3] = inner1;
    skirtIndices[iBase + 4] = outer1;
    skirtIndices[iBase + 5] = outer0;
  }
  const vertices = new Float32Array(inner.vertices.length + skirtVerts.length);
  vertices.set(inner.vertices, 0);
  vertices.set(skirtVerts, inner.vertices.length);
  const indices = new Uint32Array(inner.indices.length + skirtIndices.length);
  indices.set(inner.indices, 0);
  indices.set(skirtIndices, inner.indices.length);
  return {
    vertices,
    indices,
    farBounds: [innerHalfX, innerHalfZ, outerHalfX, outerHalfZ],
    localAabb: [
      cx - outerHalfX,
      Math.min(minY, waterY),
      cz - outerHalfZ,
      cx + outerHalfX,
      Math.max(maxY, waterY),
      cz + outerHalfZ,
    ],
  };
}

function isWaterBodyMeshReady(
  world: World,
  registry: WaterRegistryLike,
  asset: WaterBodyAsset,
): boolean {
  if (asset.type === 'ocean') {
    const hasIslandCutout = (asset.geometrySnapshot?.queryFootprint.holes.length ?? 0) > 0;
    if (!hasIslandCutout || !asset.visibleMeshGuid) return true;
    return (
      readWorldAssetByGuid<MeshAsset>(world, registry, asset.visibleMeshGuid, 'mesh') !== undefined
    );
  }
  if (asset.type === 'river') {
    if (!asset.riverSegmentMeshGuids?.length) return false;
    for (const segGuid of asset.riverSegmentMeshGuids) {
      if (readWorldAssetByGuid<MeshAsset>(world, registry, segGuid, 'mesh') === undefined) {
        return false;
      }
    }
    return true;
  }
  const targetGuid =
    asset.type === 'custom'
      ? (asset.customMeshOverrideGuid ?? asset.visibleMeshGuid)
      : asset.visibleMeshGuid;
  return (
    targetGuid !== undefined &&
    readWorldAssetByGuid<MeshAsset>(world, registry, targetGuid, 'mesh') !== undefined
  );
}

/**
 * Strictly consumes pre-cooked/registered MeshAsset handles from WaterRegistryLike
 * (or WaterZone-coupled ocean grid tiles) aligned with UE 5.9.0 FWaterMeshSceneProxy.
 * Never runs authoring-time spline/polygon triangulation or fake grid synthesis at render sync time.
 */
function resolveWaterBodyMesh(
  world: World,
  registry: WaterRegistryLike,
  asset: WaterBodyAsset,
  zone: ResolvedZoneExtents,
): ResolvedWaterBodyMeshResult {
  if (asset.type === 'ocean') {
    const hasIslandCutout = (asset.geometrySnapshot?.queryFootprint.holes.length ?? 0) > 0;
    if (hasIslandCutout && asset.visibleMeshGuid) {
      const cooked = resolveSingleCookedMesh(world, registry, asset.visibleMeshGuid);
      return cooked.ok
        ? { ok: true, mesh: appendOceanFarSkirtMesh(cooked.mesh, asset, zone) }
        : cooked;
    }
    return { ok: true, mesh: buildOceanZoneWaterMesh(asset, zone) };
  }
  if (asset.type === 'river' && asset.riverSegmentMeshGuids?.length) {
    const segments: BuiltWaterMesh[] = [];
    for (const segGuid of asset.riverSegmentMeshGuids) {
      const built = resolveCookedMeshByGuid(world, registry, segGuid);
      if (!built) {
        return { ok: false, reason: 'unresolved-cooked-mesh-asset', missingGuid: segGuid };
      }
      segments.push(built);
    }
    const merged = mergeBuiltWaterMeshes(segments);
    return merged ? { ok: true, mesh: merged } : { ok: false, reason: 'missing-cooked-mesh-guid' };
  }
  const targetGuid =
    asset.type === 'custom'
      ? (asset.customMeshOverrideGuid ?? asset.visibleMeshGuid)
      : asset.visibleMeshGuid;
  return resolveSingleCookedMesh(world, registry, targetGuid);
}

function getWorldAssetRegistry(world: World): WaterRegistryLike | undefined {
  const candidate = (world as unknown as { readonly assets?: unknown }).assets;
  return candidate && typeof (candidate as WaterRegistryLike).snapshot === 'function'
    ? (candidate as WaterRegistryLike)
    : undefined;
}

function areMatricesEqual(left: Float32Array, right: Float32Array): boolean {
  for (let i = 0; i < 16; i++) {
    if (Math.abs((left[i] ?? 0) - (right[i] ?? 0)) > 1e-6) return false;
  }
  return true;
}

function extractFeatureTextureName(rawValue: unknown): string | undefined {
  const sourceRecord = (
    rawValue as
      | {
          readonly source?: {
            readonly source?: unknown;
            readonly name?: unknown;
            readonly owner?: unknown;
          };
        }
      | null
      | undefined
  )?.source;
  const featureName =
    sourceRecord?.source === 'feature' ? (sourceRecord.name ?? sourceRecord.owner) : undefined;
  return typeof featureName === 'string' ? featureName : undefined;
}

function buildUniformFallbackMaterial(materialAsset: MaterialAsset | undefined) {
  const values = materialAsset?.values ?? {};
  const absorption = readMaterialVec3(values, 'absorptionPerM', [0.38, 0.085, 0.032]);
  const scattering = readMaterialVec3(values, 'scatteringPerM', [0.025, 0.055, 0.068]);
  const estimate = (min: number, max: number, weight: number, ch: 0 | 1 | 2) =>
    Math.max(min, Math.min(max, Math.exp(-absorption[ch] * 1.6) * weight + scattering[ch] * 2.0));
  return {
    baseColor: [
      estimate(0.04, 0.85, 0.45, 0),
      estimate(0.08, 0.92, 0.52, 1),
      estimate(0.12, 0.96, 0.62, 2),
      0.82,
    ] as const,
    roughness: Math.min(1, readMaterialScalar(values, 'roughness', 0.06, 0.03)),
  };
}

function buildWaterInfoDescriptor(
  published: WaterInfoPublished | undefined,
): WaterInfoDescriptorInput | undefined {
  if (!published) return undefined;
  const extentX = published.bed.invSpanX > 0 ? 1 / published.bed.invSpanX : 0;
  const extentZ = published.bed.invSpanZ > 0 ? 1 / published.bed.invSpanZ : 0;
  if (!(extentX > 0 && extentZ > 0)) return undefined;
  return {
    sliceIndex: 0,
    widthPx: published.context.widthPx,
    heightPx: published.context.heightPx,
    waterYMinM: published.context.waterYMinM,
    waterYMaxM: published.context.waterYMaxM,
    groundYMinM: published.context.groundYMinM,
    maxVelocityMPerSec: WATER_INFO_MAX_VELOCITY_M_PER_SEC,
    centerX: published.bed.minX + extentX * 0.5,
    centerZ: published.bed.minZ + extentZ * 0.5,
    extentX,
    extentZ,
  };
}

function materializeSurfaceDefaults(material: MaterialAsset): MaterialAsset {
  const mergedValues: Record<string, MaterialValue | null> = {};
  for (const parameter of material.parameters ?? []) {
    if (parameter.default !== undefined && parameter.name !== 'foamEmissiveColor') {
      mergedValues[parameter.name] = parameter.default as MaterialValue;
    }
  }
  for (const [key, value] of Object.entries(material.values ?? {})) {
    if (value !== undefined) mergedValues[key] = value;
  }
  return { ...material, values: mergedValues };
}

export class EcsWaterSync {
  private readonly source: KernelSceneSource;
  private readonly supportsScene4Bgl: boolean;
  private readonly assets: KernelAssetApi | undefined;
  private readonly compactFallback: boolean;
  private readonly ensureOpaqueDepthTexture:
    | ((width: number, height: number) => TextureId | undefined)
    | undefined;
  private readonly framePool = new WaterKernelMaterialFramePool();
  private readonly tracked = new Map<number, TrackedWaterEntry>();
  private readonly uploadedTextureRevisions = new Map<number, number>();
  private readonly unreadyDiagnostics: WaterRenderUnreadyDiagnostic[] = [];
  private readonly exclusionPool: PooledExclusionRecord[] = [];
  private readonly activeExclusionsScratch: PooledExclusionRecord[] = [];
  private readonly selectedExclusionsScratch: PooledExclusionRecord[] = [];
  private readonly exclusionDistancesScratch = new Float64Array(WATER_SLW_MAX_EXCLUSION_OBBS);
  private readonly underwaterSummariesPool: EcsBodyUnderwaterSummary[] = [];
  private readonly underwaterSummariesScratch: EcsBodyUnderwaterSummary[] = [];
  private readonly liveEntitiesScratch = new Set<number>();
  private readonly liveBodiesScratch: PreparedLiveBody[] = [];
  private readonly candidatePool: SyncCandidateBody[] = [];
  private readonly candidatesScratch: SyncCandidateBody[] = [];
  private readonly higherFootprintsScratch: WaterBodyWorldFootprint[] = [];
  private readonly uploadBodiesScratch: WaterWaveUploadBody[] = [];
  private readonly infoDescriptorsScratch: (WaterInfoDescriptorInput | undefined)[] = [];
  private readonly worldMatrixScratch = new Float32Array(16);
  private readonly cameraPosScratch: [number, number, number] = [0, 0, 0];
  private readonly cameraLocalXZScratch: [number, number] = [0, 0];
  private cameraPositionOverride: readonly [number, number, number] | undefined;
  private shaderRegistered = false;
  private customShaderAvailable = false;
  private previousElapsedSeconds: number | undefined;
  private opaqueDepthTextureId: TextureId | undefined;
  fluidField: ((bodyEntity: number) => WaterFluidField | undefined) | undefined;
  zoneBed: ((zoneGuid: string) => WaterFluidBed | undefined) | undefined;
  zoneWaterInfo: ((zoneGuid: string) => WaterInfoPublished | undefined) | undefined;
  oceanField:
    | ((name: string) =>
        | {
            readonly texture: TextureId;
            readonly domainLengthM: number;
            readonly originXZ?: readonly [number, number] | undefined;
          }
        | undefined)
    | undefined;

  constructor(source: KernelSceneSource, supportsOrOptions?: boolean | EcsWaterSyncOptions) {
    this.source = source;
    const options: EcsWaterSyncOptions =
      typeof supportsOrOptions === 'boolean'
        ? { supportsScene4Bgl: supportsOrOptions }
        : (supportsOrOptions ?? {});
    const hostSupports4Bgl =
      (source as unknown as { readonly host?: { readonly supportsScene4Bgl?: boolean } })?.host
        ?.supportsScene4Bgl !== false;
    this.supportsScene4Bgl = options.supportsScene4Bgl ?? hostSupports4Bgl;
    this.assets = options.assets;
    this.ensureOpaqueDepthTexture = options.ensureOpaqueDepthTexture;
    const forwardExtras =
      (this.source as { readonly supportsForwardExtras?: boolean }).supportsForwardExtras !== false;
    const minRequiredStageSsbos = forwardExtras ? 9 : 8;
    this.compactFallback =
      this.assets === undefined ||
      (options.maxStorageBuffersPerShaderStage !== undefined &&
        options.maxStorageBuffersPerShaderStage < minRequiredStageSsbos);
  }

  /** Supplies the authoritative frame camera position before sync() runs. */
  setCameraPosition(position: readonly [number, number, number] | undefined): void {
    this.cameraPositionOverride = position;
  }

  /** Structured diagnostics for unready/uncooked water bodies skipped during the last sync(). */
  getUnreadyDiagnostics(): readonly WaterRenderUnreadyDiagnostic[] {
    return this.unreadyDiagnostics;
  }

  bodyWaves(bodyEntity: number): readonly CookedGerstnerWave[] | undefined {
    return this.tracked.get(bodyEntity)?.waves;
  }

  get hasActiveWater(): boolean {
    return this.tracked.size > 0;
  }

  bathymetry(bodyEntity: number): WaterFluidBed | undefined {
    const zoneGuid = this.tracked.get(bodyEntity)?.zoneGuid;
    return zoneGuid === undefined ? undefined : this.zoneBed?.(zoneGuid);
  }

  private emitSlwMaterial(
    entry: TrackedWaterEntry,
    drawOrdinal: number,
    textures: WaterDrawSurfaceTextures,
  ): void {
    this.source.ensureMaterial({
      key: entry.materialKey,
      baseColor: [1, 1, 1, 1],
      roughness: 0.04,
      metallic: 0.0,
      ior: 1.333,
      transparent: true,
      depthWrite: true,
      alphaMode: 'blend',
      queue: 2550,
      doubleSided: true,
      baseColorTextureKey: textures.foamTextureKey,
      normalTextureKey: textures.normalTextureKey,
      emissiveTextureKey: entry.foamNormalTexKey,
      customShaderKey: this.compactFallback ? WATER_SHADER_COMPACT_SLOT : WATER_SHADER_SLOT,
      extraParams: entry.uniformScratch,
      customBindings: this.framePool.buildMaterialBindings(
        drawOrdinal,
        textures,
        WATER_DEFAULT_NORMAL_TEX_KEY,
        WATER_DEFAULT_BATHY_TEX_KEY,
        this.compactFallback,
      ),
    });
  }

  syncOpaqueDepthTexture(width: number, height: number): void {
    if (!this.supportsScene4Bgl || !this.ensureOpaqueDepthTexture) return;
    const nextTextureId = this.ensureOpaqueDepthTexture(Math.max(1, width), Math.max(1, height));
    if (nextTextureId === this.opaqueDepthTextureId) return;
    this.opaqueDepthTextureId = nextTextureId;
    if (!this.customShaderAvailable || this.tracked.size === 0) return;

    for (const entry of this.tracked.values()) {
      if (!entry.lastTextures) continue;
      entry.uniformScratch[2] = nextTextureId !== undefined ? 1 : 0;
      entry.lastTextures = { ...entry.lastTextures, opaqueRawDepthTextureId: nextTextureId };
      this.emitSlwMaterial(entry, entry.lastDrawOrdinal, entry.lastTextures);
    }
  }

  private ensureShaderAndDefaults(): boolean {
    if (this.shaderRegistered) return true;
    const defaultTextures = [
      [WATER_DEFAULT_FOAM_TEX_KEY, 256, buildDefaultPorousFoamRgba(256)],
      [WATER_DEFAULT_NORMAL_TEX_KEY, 256, buildDefaultWaterNormalRgba(256)],
      [WATER_DEFAULT_BATHY_TEX_KEY, 1, new Uint8Array([128, 128, 0, 255])],
    ] as const;
    for (const [key, size, data] of defaultTextures) {
      if (!this.source.ensureTexture({ key, width: size, height: size, data, srgb: false }).ok) {
        return false;
      }
    }

    if (this.supportsScene4Bgl) {
      const forwardExtras =
        (this.source as { readonly supportsForwardExtras?: boolean }).supportsForwardExtras !==
        false;
      this.customShaderAvailable = this.source.registerCustomShader(
        this.compactFallback ? WATER_SHADER_COMPACT_SLOT : WATER_SHADER_SLOT,
        buildWaterSlw4BglShader({ compactFallback: this.compactFallback, forwardExtras }),
        {
          vertexEntryPoint: 'vs_main',
          fragmentEntryPoint: 'fs_main',
          blendMode: 'alpha',
          customMaterialLayout: this.compactFallback
            ? WATER_MATERIAL_COMPACT_FALLBACK_LAYOUT
            : WATER_MATERIAL_FRAME_LAYOUT,
        },
      ).ok;
    } else {
      this.customShaderAvailable = false;
    }
    this.shaderRegistered = true;
    return true;
  }

  private resolveOceanFields(materialAsset: MaterialAsset | undefined) {
    const values = materialAsset?.values ?? {};
    const tiledName = extractFeatureTextureName(values.waterOceanPatchTexture);
    const normalFieldName =
      tiledName ?? extractFeatureTextureName(values.waterShallowNormalTexture);
    const oceanField =
      normalFieldName && this.oceanField ? this.oceanField(normalFieldName) : undefined;
    const foamFieldName = oceanField
      ? extractFeatureTextureName(values.waterShallowFoamTexture)
      : undefined;
    const oceanFoam = foamFieldName && this.oceanField ? this.oceanField(foamFieldName) : undefined;
    const ocean = oceanField
      ? {
          tileLengthM:
            tiledName !== undefined && typeof values.oceanPatchDomainM === 'number'
              ? values.oceanPatchDomainM
              : oceanField.domainLengthM,
          originXZ: tiledName !== undefined ? undefined : oceanField.originXZ,
          foam: Boolean(oceanFoam),
          displaces:
            tiledName !== undefined
              ? materialAsset?.staticSwitches?.waterOceanDisplacement === true
              : true,
          normalStrength:
            tiledName !== undefined && typeof values.oceanPatchNormalStrength === 'number'
              ? values.oceanPatchNormalStrength
              : 1,
        }
      : undefined;
    return { ocean, oceanField, oceanFoam };
  }

  private resolveZoneWaterInfoAndBed(entry: TrackedWaterEntry, asset: WaterBodyAsset) {
    entry.zoneGuid = asset.zoneGuid;
    const publishedInfo =
      asset.zoneGuid && this.zoneWaterInfo ? this.zoneWaterInfo(asset.zoneGuid) : undefined;
    if (publishedInfo?.context.format === 'rgba16f') {
      return {
        bed: undefined,
        infoDescriptor: buildWaterInfoDescriptor(publishedInfo),
        waterInfoTexture: { textureId: publishedInfo.texture },
      };
    }
    const bed =
      (asset.zoneGuid && this.zoneBed ? this.zoneBed(asset.zoneGuid) : undefined) ??
      publishedInfo?.bed;
    return {
      bed,
      infoDescriptor: undefined,
      waterInfoTexture: bed
        ? { textureId: bed.texture }
        : { textureKey: WATER_DEFAULT_BATHY_TEX_KEY },
    };
  }

  private prepareLiveBody(
    world: World,
    registry: WaterRegistryLike,
    entry: TrackedWaterEntry,
    asset: WaterBodyAsset,
    zoneExtents: ResolvedZoneExtents,
    elapsedSeconds: number,
    previousElapsedSeconds: number,
    entity: number,
    exclusions: readonly PooledExclusionRecord[],
    cameraPosition: readonly [number, number, number],
  ): PreparedLiveBody {
    const rawMaterial = asset.surfaceMaterialGuid
      ? readWorldAssetByGuid<MaterialAsset>(world, registry, asset.surfaceMaterialGuid, 'material')
      : undefined;
    const materialAsset = rawMaterial ? materializeSurfaceDefaults(rawMaterial) : undefined;
    let farMaterialAsset: MaterialAsset | undefined;
    if (asset.type === 'ocean') {
      const ownedZoneFarGuid = asset.zoneGuid
        ? readWorldAssetByGuid<WaterZoneAsset>(world, registry, asset.zoneGuid, 'water-zone')
            ?.farMaterialGuid
        : undefined;
      const farMatGuid = ownedZoneFarGuid ?? zoneExtents.farMaterialGuid;
      const rawFarMaterial = farMatGuid
        ? readWorldAssetByGuid<MaterialAsset>(world, registry, farMatGuid, 'material')
        : undefined;
      farMaterialAsset = rawFarMaterial ? materializeSurfaceDefaults(rawFarMaterial) : undefined;
    }
    const values = materialAsset?.values ?? {};
    const resolveTextureKey = (rawValue: MaterialValue | null | undefined, fallbackKey: string) =>
      ensureWaterTextureRef(this.source, registry, rawValue, this.uploadedTextureRevisions) ??
      fallbackKey;
    const foamTexKey = resolveTextureKey(values.waterFoamTexture, WATER_DEFAULT_FOAM_TEX_KEY);
    const normalTexKey = resolveTextureKey(values.waterNormalTexture, WATER_DEFAULT_NORMAL_TEX_KEY);
    entry.foamNormalTexKey = resolveTextureKey(values.waterFoamNormalTexture, normalTexKey);

    const waterLevelY =
      asset.baseHeightM + (asset.heightOffsetM ?? 0) + Number(entry.worldMatrix[13]);
    const firstSplineDepthM = asset.spline.points[0]?.depthM ?? 0;
    const fixedWaterDepthM =
      firstSplineDepthM > 0
        ? firstSplineDepthM
        : (asset.fixedWaterDepthM ?? WATER_BODY_DEFAULT_FIXED_WATER_DEPTH_M);
    const { bed, infoDescriptor, waterInfoTexture } = this.resolveZoneWaterInfoAndBed(entry, asset);
    const cookedWaveInfo = resolveBodyCookedWaves(registry, asset);
    const oceanFields = this.resolveOceanFields(materialAsset);
    entry.waves = cookedWaveInfo.waves;

    const fluid = this.fluidField?.(entity);
    const textures: WaterDrawSurfaceTextures = {
      waterInfoTexture,
      opaqueRawDepthTextureId: this.opaqueDepthTextureId,
      foamTextureKey: foamTexKey,
      normalTextureKey: normalTexKey,
      ...(fluid ? { fluidTexture: { textureId: fluid.texture } } : {}),
      ...(oceanFields.oceanField
        ? { oceanTexture: { textureId: oceanFields.oceanField.texture } }
        : {}),
      ...(oceanFields.oceanFoam
        ? { oceanFoamTexture: { textureId: oceanFields.oceanFoam.texture } }
        : {}),
    };

    const selectedExclusions = selectWaterBodyExclusionVolumes(
      exclusions,
      entity,
      entry.worldAabb,
      cameraPosition,
      this.selectedExclusionsScratch,
      this.exclusionDistancesScratch,
    );

    let oceanClipmapInput: PackWaterSlwUniformsInput['oceanClipmap'];
    if (entry.oceanClipmap !== undefined) {
      const spec = entry.oceanClipmap;
      invertWorldPointXZ(entry.worldMatrix, cameraPosition, this.cameraLocalXZScratch);
      const snapStepM = spec.baseCellM * 16;
      const snapX =
        spec.centerX +
        Math.round((this.cameraLocalXZScratch[0] - spec.centerX) / snapStepM) * snapStepM;
      const snapZ =
        spec.centerZ +
        Math.round((this.cameraLocalXZScratch[1] - spec.centerZ) / snapStepM) * snapStepM;
      oceanClipmapInput = {
        snapLocalXZ: [snapX, snapZ],
        cameraLocalXZ: [this.cameraLocalXZScratch[0], this.cameraLocalXZScratch[1]],
        centerLocalXZ: [spec.centerX, spec.centerZ],
        maxWaveHalfM: spec.maxWaveHalfM,
      };
    }

    packWaterSlwUniforms(entry.uniformScratch, {
      elapsedSeconds,
      previousElapsedSeconds,
      hasOpaqueDepthSnapshot: this.opaqueDepthTextureId !== undefined,
      waterLevelY,
      fixedWaterDepthM,
      matAsset: materialAsset,
      farMatAsset: farMaterialAsset,
      zoneBed: bed,
      bedLevelOffsetM: bed ? waterLevelY - bed.levelY : 0,
      farBounds: entry.farBounds,
      fluid,
      ocean: oceanFields.ocean,
      exclusionVolumes: selectedExclusions,
      oceanClipmap: oceanClipmapInput,
    });

    const uploadBody: WaterWaveUploadBody = {
      worldId: 1,
      worldIdentity: 'ecs-water-world',
      bodyGuid: `ecs-water-body-${entity}`,
      ...(cookedWaveInfo.waveSetGuid ? { waveSetGuid: cookedWaveInfo.waveSetGuid } : {}),
      bodyGeneration: Math.max(0, entry.revision | 0),
      zoneGeneration: Math.max(0, entry.zoneRevision | 0),
      waveSet: cookedWaveInfo.waveSet,
      timeSeconds: elapsedSeconds,
      previousTimeSeconds: previousElapsedSeconds,
      baseHeightM: waterLevelY,
      tileOriginWorldXZ: [0, 0],
      tileLengthM: WATER_WAVE_LWC_TILE_LENGTH_M,
      supportsWaves: cookedWaveInfo.supportsWaves,
      usesFlatSurfaceHeight: asset.type !== 'river',
      meshEdgeOverlayEnabled: false,
      heightSource: infoDescriptor
        ? {
            kind: 'water-info',
            zoneIndex: 0,
            slice: 0,
            fixedHeightM: waterLevelY,
            fixedDepthM: fixedWaterDepthM,
            fixedVelocityXZ: [0, 0],
          }
        : {
            kind: 'fixed',
            fixedHeightM: waterLevelY,
            fixedDepthM: fixedWaterDepthM,
            fixedVelocityXZ: [0, 0],
          },
    };

    return {
      entry,
      materialAsset,
      normalTexKey,
      textures,
      uploadBody,
      infoDescriptor,
    };
  }

  private collectWorldExclusions(world: World): readonly PooledExclusionRecord[] {
    this.activeExclusionsScratch.length = 0;
    const queryResult = world.query({ read: [WaterExclusionVolume, Transform] });
    const spans = queryResult.ok ? queryResult.value.spans() : undefined;
    if (!spans?.ok) return this.activeExclusionsScratch;

    const reader = world[worldRead];
    let poolIndex = 0;
    for (const span of spans.value) {
      const entities = span.entities;
      const exclusionCols = span.get(WaterExclusionVolume);
      const transformCols = span.get(Transform);
      for (let i = 0; i < span.length; i++) {
        const vecBase = i * 3;
        const halfX = Number(exclusionCols.halfExtentsM[vecBase]);
        const halfY = Number(exclusionCols.halfExtentsM[vecBase + 1]);
        const halfZ = Number(exclusionCols.halfExtentsM[vecBase + 2]);
        if (!(halfX > 1e-6 && halfY > 1e-6 && halfZ > 1e-6)) continue;

        let record = this.exclusionPool[poolIndex];
        if (!record) {
          record = createPooledExclusionRecord(this.underwaterSummariesScratch);
          this.exclusionPool.push(record);
        }
        const entity = entities[i] as EntityHandle;
        writeSpanEntityWorldMatrix(world, entity, transformCols, i, record.worldMatrixM);
        const cx = Number(exclusionCols.centerM[vecBase]);
        const cy = Number(exclusionCols.centerM[vecBase + 1]);
        const cz = Number(exclusionCols.centerM[vecBase + 2]);
        record.centerM[0] = cx;
        record.centerM[1] = cy;
        record.centerM[2] = cz;
        record.halfExtentsM[0] = halfX;
        record.halfExtentsM[1] = halfY;
        record.halfExtentsM[2] = halfZ;
        if (!packExclusionObbAffineRows(record.affineRows, 0, record)) continue;

        record.mode = Number(exclusionCols.mode[i]);
        const targetCount = reader.getArrayLength(entity, WaterExclusionVolume, 'waterBodies') ?? 0;
        record.targetBodies.length = targetCount;
        for (let k = 0; k < targetCount; k++) {
          record.targetBodies[k] = Number(
            reader.getArrayElement(entity, WaterExclusionVolume, 'waterBodies', k),
          );
        }
        writeTransformedBoxAabb(
          record.worldAabb,
          record.worldMatrixM,
          cx,
          cy,
          cz,
          halfX,
          halfY,
          halfZ,
        );
        this.activeExclusionsScratch.push(record);
        poolIndex++;
      }
    }
    return this.activeExclusionsScratch;
  }

  private recordUnderwaterSummary(entity: number, levelY: number, worldAabb: Float32Array): void {
    const index = this.underwaterSummariesScratch.length;
    let summary = this.underwaterSummariesPool[index];
    if (!summary) {
      summary = { entity, levelY, minX: 0, minZ: 0, maxX: 0, maxZ: 0 };
      this.underwaterSummariesPool.push(summary);
    }
    summary.entity = entity;
    summary.levelY = levelY;
    summary.minX = worldAabb[0] ?? -1e6;
    summary.minZ = worldAabb[2] ?? -1e6;
    summary.maxX = worldAabb[3] ?? 1e6;
    summary.maxZ = worldAabb[5] ?? 1e6;
    this.underwaterSummariesScratch.push(summary);
  }

  private uploadTrackedMesh(
    world: World,
    registry: WaterRegistryLike,
    entity: number,
    asset: WaterBodyAsset,
    zone: ResolvedZoneExtents,
    worldMatrixScratch: Float32Array,
    higherFootprints: readonly WaterBodyWorldFootprint[],
    existing: TrackedWaterEntry | undefined,
    meshKey: string,
  ):
    | {
        readonly farBounds: readonly [number, number, number, number];
        readonly localAabb: WorldAabb6;
        readonly oceanClipmap: OceanClipmapSpec | undefined;
      }
    | undefined {
    const resolvedMesh = resolveWaterBodyMeshWithOverlap(
      world,
      registry,
      asset,
      zone,
      worldMatrixScratch,
      higherFootprints,
    );
    if (!resolvedMesh.ok) {
      this.unreadyDiagnostics.push({
        entity,
        bodyType: asset.type,
        reason: resolvedMesh.reason,
        ...(resolvedMesh.missingGuid ? { missingGuid: resolvedMesh.missingGuid } : {}),
      });
      return undefined;
    }
    if (resolvedMesh.mesh.indices.length < 3) return undefined;
    if (existing && existing.meshKey !== meshKey) {
      this.source.removeMesh(existing.meshKey);
    }
    this.source.ensureMesh({
      key: meshKey,
      vertices: resolvedMesh.mesh.vertices,
      indices: resolvedMesh.mesh.indices,
    });
    return {
      farBounds: resolvedMesh.mesh.farBounds,
      localAabb: resolvedMesh.mesh.localAabb,
      oceanClipmap: resolvedMesh.mesh.oceanClipmap,
    };
  }

  private ensureTrackedEntry(
    world: World,
    registry: WaterRegistryLike,
    entity: number,
    assetHandle: number,
    revision: number,
    zone: ResolvedZoneExtents,
    asset: WaterBodyAsset,
    layerMask: number,
    worldMatrixScratch: Float32Array,
    higherFootprints: readonly WaterBodyWorldFootprint[],
    overlapSignature: string,
    upsertsOut: KernelStandardRenderObjectInput[],
  ): TrackedWaterEntry | undefined {
    const existing = this.tracked.get(entity);
    const assetChanged =
      !existing ||
      existing.assetHandle !== assetHandle ||
      existing.revision !== revision ||
      existing.overlapSignature !== overlapSignature ||
      (asset.type === 'ocean' && existing.zoneRevision !== zone.revision);

    if (
      existing &&
      !assetChanged &&
      areMatricesEqual(existing.worldMatrix, worldMatrixScratch) &&
      existing.layerMask === layerMask
    ) {
      return existing;
    }

    const overlapTag =
      overlapSignature.length > 0 ? `:ov${hashOverlapSignature(overlapSignature)}` : '';
    const meshKey = `ecs:water-mesh:${entity}:${assetHandle}:${revision}:${zone.revision}${overlapTag}`;
    let farBounds = existing?.farBounds ?? ([0, 0, 0, 0] as const);
    let localAabb = existing?.localAabb ?? ([0, 0, 0, 0, 0, 0] as const);
    let oceanClipmap = existing?.oceanClipmap;
    if (assetChanged || !existing) {
      const uploaded = this.uploadTrackedMesh(
        world,
        registry,
        entity,
        asset,
        zone,
        worldMatrixScratch,
        higherFootprints,
        existing,
        meshKey,
      );
      if (!uploaded) return undefined;
      farBounds = uploaded.farBounds;
      localAabb = uploaded.localAabb;
      oceanClipmap = uploaded.oceanClipmap;
    }

    const verticalPadM = Math.max(1.5, (asset.maxWaveHeightM ?? 0.5) * 2.0 + 1.0);
    const worldMatrix = new Float32Array(worldMatrixScratch);
    let entry = existing;
    if (entry) {
      entry.meshKey = meshKey;
      entry.assetHandle = assetHandle;
      entry.revision = revision;
      entry.zoneRevision = zone.revision;
      entry.overlapSignature = overlapSignature;
      entry.worldMatrix = worldMatrix;
      entry.layerMask = layerMask;
      entry.farBounds = farBounds;
      entry.localAabb = localAabb;
      entry.oceanClipmap = oceanClipmap;
    } else {
      entry = {
        syntheticId: WATER_SYNTHETIC_ENTITY_BASE + (entity & 0x00ff_ffff),
        meshKey,
        materialKey: `ecs:water-mat:${entity}`,
        assetHandle,
        revision,
        zoneRevision: zone.revision,
        overlapSignature,
        worldMatrix,
        layerMask,
        farBounds,
        localAabb,
        oceanClipmap,
        worldAabb: new Float32Array(6),
        uniformScratch: new Float32Array(WATER_SLW_EXTRA_VEC4_COUNT * 4),
        zoneGuid: undefined,
        waves: [],
        lastDrawOrdinal: 0,
        lastTextures: undefined,
        foamNormalTexKey: WATER_DEFAULT_NORMAL_TEX_KEY,
      };
      this.tracked.set(entity, entry);
    }
    writeWorldAabbFromLocal(entry.worldAabb, localAabb, worldMatrix, verticalPadM);
    upsertsOut.push({
      entityId: entry.syntheticId,
      meshKey,
      materialKey: entry.materialKey,
      worldMatrix,
      visible: true,
      castShadow: false,
      receiveShadow: true,
      frustumCulled: false,
      layerMask,
    });
    return entry;
  }

  private emitLiveMaterialsAndUploads(liveBodies: readonly PreparedLiveBody[]): void {
    if (liveBodies.length > 0 && this.customShaderAvailable && this.assets) {
      this.uploadBodiesScratch.length = liveBodies.length;
      this.infoDescriptorsScratch.length = liveBodies.length;
      for (let i = 0; i < liveBodies.length; i++) {
        const body = liveBodies[i] as PreparedLiveBody;
        this.uploadBodiesScratch[i] = body.uploadBody;
        this.infoDescriptorsScratch[i] = body.infoDescriptor;
      }
      this.framePool.uploadFrame(
        this.assets,
        this.uploadBodiesScratch,
        this.infoDescriptorsScratch,
      );
    }

    for (let ordinal = 0; ordinal < liveBodies.length; ordinal++) {
      const { entry, materialAsset, normalTexKey, textures } = liveBodies[
        ordinal
      ] as PreparedLiveBody;
      entry.lastDrawOrdinal = ordinal;
      entry.lastTextures = textures;
      if (this.customShaderAvailable) {
        this.emitSlwMaterial(entry, ordinal, textures);
        continue;
      }
      const fallback = buildUniformFallbackMaterial(materialAsset);
      this.source.ensureMaterial({
        key: entry.materialKey,
        baseColor: fallback.baseColor,
        roughness: fallback.roughness,
        metallic: 0.0,
        ior: 1.333,
        transparent: true,
        depthWrite: true,
        alphaMode: 'blend',
        queue: 2550,
        doubleSided: true,
        normalTextureKey: normalTexKey,
      });
    }
  }

  private collectCandidateSpan(
    world: World,
    registry: WaterRegistryLike,
    entities: Readonly<Uint32Array>,
    transformCols: TransformSpanColumns,
    spanLength: number,
    zoneExtents: ResolvedZoneExtents,
  ): void {
    const reader = world[worldRead];
    for (let i = 0; i < spanLength; i++) {
      const entityHandle = entities[i] as EntityHandle;
      if (
        (world.hasComponent(entityHandle, MeshFilter) &&
          world.hasComponent(entityHandle, MeshRenderer)) ||
        reader.getFieldValue(entityHandle, Visibility, 'state') === VisibilityStateValue.hidden
      ) {
        continue;
      }
      const bodyInstance = world.get(entityHandle, WaterBodyInstance);
      if (!bodyInstance.ok) continue;
      const bodyHandle = bodyInstance.value.body;
      const asset = readWaterRegistryAsset<WaterBodyAsset>(registry, bodyHandle);
      if (!asset || asset.renderOptions?.visible === false || !this.ensureShaderAndDefaults()) {
        continue;
      }
      const entity = Number(entityHandle);
      const revisionResult = registry.revision(bodyHandle);
      const revision = revisionResult.ok ? revisionResult.value : 0;
      const layerValue = reader.getFieldValue(entityHandle, Layer, 'value');
      const layerMask = layerValue !== undefined ? 1 << ((layerValue >>> 0) & 31) : 1;

      const idx = this.candidatesScratch.length;
      let candidate = this.candidatePool[idx];
      if (!candidate) {
        candidate = {
          entity: 0,
          bodyHandle,
          asset,
          revision: 0,
          layerMask: 1,
          worldMatrix: new Float32Array(16),
          priority: 0,
          footprint: undefined,
          boundsXZ: undefined,
        };
        this.candidatePool.push(candidate);
      }
      writeSpanEntityWorldMatrix(world, entityHandle, transformCols, i, candidate.worldMatrix);
      const readyForOverlap = isWaterBodyMeshReady(world, registry, asset);
      const footprint = readyForOverlap
        ? extractBodyWorldFootprint(asset, candidate.worldMatrix)
        : undefined;
      candidate.entity = entity;
      candidate.bodyHandle = bodyHandle;
      candidate.asset = asset;
      candidate.revision = revision;
      candidate.layerMask = layerMask;
      candidate.priority = computeWaterBodyRenderPriority(asset);
      candidate.footprint = footprint;
      candidate.boundsXZ = readyForOverlap
        ? resolveCandidateBoundsXZ(asset, candidate.worldMatrix, zoneExtents, footprint)
        : undefined;
      this.candidatesScratch.push(candidate);
    }
  }

  private collectHigherOverlaps(target: SyncCandidateBody): string {
    this.higherFootprintsScratch.length = 0;
    const targetBounds = target.boundsXZ;
    if (!targetBounds || this.candidatesScratch.length <= 1) return '';
    let sig = '';
    for (let j = 0; j < this.candidatesScratch.length; j++) {
      const other = this.candidatesScratch[j] as SyncCandidateBody;
      if (other.entity === target.entity || !other.footprint) continue;
      const higher =
        other.priority > target.priority ||
        (other.priority === target.priority && other.entity > target.entity);
      if (!higher || !boundsXZOverlap(targetBounds, other.footprint.boundsXZ)) continue;
      this.higherFootprintsScratch.push(other.footprint);
      const m = other.worldMatrix;
      sig += `${other.entity}:${Number(other.bodyHandle)}:${other.revision}:${Math.round((m[0] ?? 1) * 1e3)},${Math.round((m[2] ?? 0) * 1e3)},${Math.round((m[12] ?? 0) * 1e3)},${Math.round((m[14] ?? 0) * 1e3)};`;
    }
    if (sig.length > 0) {
      const tm = target.worldMatrix;
      sig += `@${Math.round((tm[0] ?? 1) * 1e3)},${Math.round((tm[2] ?? 0) * 1e3)},${Math.round((tm[12] ?? 0) * 1e3)},${Math.round((tm[14] ?? 0) * 1e3)}`;
    }
    return sig;
  }

  private syncCollectedCandidates(
    world: World,
    registry: WaterRegistryLike,
    zoneExtents: ResolvedZoneExtents,
    exclusions: readonly PooledExclusionRecord[],
    activeCamPos: readonly [number, number, number],
    elapsedSeconds: number,
    previousElapsedSeconds: number,
    upsertsOut: KernelStandardRenderObjectInput[],
  ): void {
    for (let i = 0; i < this.candidatesScratch.length; i++) {
      const c = this.candidatesScratch[i] as SyncCandidateBody;
      const overlapSignature = this.collectHigherOverlaps(c);
      const entry = this.ensureTrackedEntry(
        world,
        registry,
        c.entity,
        Number(c.bodyHandle),
        c.revision,
        zoneExtents,
        c.asset,
        c.layerMask,
        c.worldMatrix,
        this.higherFootprintsScratch,
        overlapSignature,
        upsertsOut,
      );
      if (!entry) continue;
      const waterLevelY =
        c.asset.baseHeightM + (c.asset.heightOffsetM ?? 0) + Number(c.worldMatrix[13]);
      this.liveEntitiesScratch.add(c.entity);
      this.recordUnderwaterSummary(c.entity, waterLevelY, entry.worldAabb);
      this.liveBodiesScratch.push(
        this.prepareLiveBody(
          world,
          registry,
          entry,
          c.asset,
          zoneExtents,
          elapsedSeconds,
          previousElapsedSeconds,
          c.entity,
          exclusions,
          activeCamPos,
        ),
      );
    }
  }

  private removeStaleTrackedEntries(removedOut: number[], removeAll: boolean): void {
    for (const [entity, entry] of this.tracked) {
      if (removeAll || !this.liveEntitiesScratch.has(entity)) {
        removedOut.push(entry.syntheticId);
        this.source.removeMesh(entry.meshKey);
        this.source.removeMaterial(entry.materialKey);
        this.tracked.delete(entity);
      }
    }
  }

  sync(
    world: World,
    elapsedSeconds: number,
    upsertsOut: KernelStandardRenderObjectInput[],
    removedOut: number[],
    cameraPosition?: readonly [number, number, number],
  ): void {
    this.unreadyDiagnostics.length = 0;
    const registry = getWorldAssetRegistry(world);
    if (!registry) {
      if (this.assets !== undefined) setWaterAdvancedSceneExclusions(this.assets, []);
      this.removeStaleTrackedEntries(removedOut, true);
      return;
    }
    const queryResult = world.query({ read: [WaterBodyInstance, Transform] });
    const spans = queryResult.ok ? queryResult.value.spans() : undefined;
    if (!spans?.ok) {
      if (this.assets !== undefined) setWaterAdvancedSceneExclusions(this.assets, []);
      return;
    }

    const previousElapsedSeconds = this.previousElapsedSeconds ?? elapsedSeconds;
    const zoneExtents = resolveZoneExtents(world, registry);
    const exclusions = this.collectWorldExclusions(world);
    const activeCamPos =
      cameraPosition ??
      this.cameraPositionOverride ??
      resolveWorldCameraPosition(world, this.worldMatrixScratch, this.cameraPosScratch);
    this.liveEntitiesScratch.clear();
    this.liveBodiesScratch.length = 0;
    this.candidatesScratch.length = 0;
    this.underwaterSummariesScratch.length = 0;

    for (const span of spans.value) {
      this.collectCandidateSpan(
        world,
        registry,
        span.entities,
        span.get(Transform),
        span.length,
        zoneExtents,
      );
    }
    this.syncCollectedCandidates(
      world,
      registry,
      zoneExtents,
      exclusions,
      activeCamPos,
      elapsedSeconds,
      previousElapsedSeconds,
      upsertsOut,
    );

    if (this.assets !== undefined) {
      setWaterAdvancedSceneExclusions(this.assets, exclusions);
    }

    this.emitLiveMaterialsAndUploads(this.liveBodiesScratch);
    this.previousElapsedSeconds = elapsedSeconds;
    this.removeStaleTrackedEntries(removedOut, false);
  }

  clear(): void {
    this.tracked.clear();
    this.uploadedTextureRevisions.clear();
    this.unreadyDiagnostics.length = 0;
    this.activeExclusionsScratch.length = 0;
    this.selectedExclusionsScratch.length = 0;
    this.underwaterSummariesScratch.length = 0;
    this.liveEntitiesScratch.clear();
    this.liveBodiesScratch.length = 0;
    this.candidatesScratch.length = 0;
    this.higherFootprintsScratch.length = 0;
    this.cameraPositionOverride = undefined;
    this.shaderRegistered = false;
    this.customShaderAvailable = false;
    this.previousElapsedSeconds = undefined;
    this.opaqueDepthTextureId = undefined;
    if (this.assets !== undefined) {
      setWaterAdvancedSceneExclusions(this.assets, []);
    }
    this.framePool.dispose(this.assets);
  }

  dispose(): void {
    this.clear();
  }
}
