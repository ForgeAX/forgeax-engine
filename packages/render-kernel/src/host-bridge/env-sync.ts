// Automatic ECS `Skylight.equirect` (PMREM IBL cubemap) and `SkyboxBackground` (cubemap skybox
// KernelRenderFeature) synchronization onto `KernelRenderHost`.

import type { AssetHandle, EquirectAsset } from '@forgeax/engine-types';
import {
  float32ToHalf,
  halfToFloat32,
  type KernelAssetApi,
  type KernelError,
  type KernelOwnedAssetApi,
  type KernelRenderFeature,
  type KernelStandardPipelineFrame,
  type KernelStandardSkylightInput,
  type RenderKernelExecutionTarget,
  type Result,
  TEXTURE_FORMAT_RGBA8_UNORM,
  TEXTURE_FORMAT_RGBA16_FLOAT,
  type TextureId,
} from '../core-index.js';
import { readEnvironmentHandle, resolveEnvironmentHandle } from './environment-handle.js';
import { GeneratedEnvBakeRunner } from './generated-env-bake.js';

type SkyCaptureSettings = NonNullable<
  Parameters<NonNullable<import('../core-index.js').AtmosphereSkyKernelFeatureHandle['syncIbl']>>[3]
>;

export interface EnvWorldRead {
  getFieldValue(entity: unknown, component: unknown, fieldName: string): number | undefined;
  getArrayLength(entity: unknown, component: unknown, fieldName: string): number | undefined;
  getArrayElement(
    entity: unknown,
    component: unknown,
    fieldName: string,
    index: number,
  ): number | undefined;
}

export interface KernelEnvSyncComponents {
  readonly Transform?: unknown;
  readonly GlobalTransform?: unknown;
  readonly Skylight: unknown;
  readonly SkyboxBackground: unknown;
  readonly Atmosphere?: unknown;
  readonly getWorldRead?: ((world: unknown) => EnvWorldRead | undefined) | undefined;
}
interface EnvEquirectRow {
  readonly world?: ArrayLike<number>;
  readonly pos?: ArrayLike<number>;
  readonly realTimeCapture?: boolean;
  readonly timeSlice?: boolean;
  readonly cloudResolutionDivider?: number;
  readonly lowerHemisphereIsSolidColor?: boolean;
  readonly lowerHemisphereColor?: ArrayLike<number>;
  readonly color?: ArrayLike<number>;
  readonly equirect?: number;
  readonly generatedEquirect?: number;
  readonly cubemapResolution?: number;
  readonly intensity?: number;
  readonly sourceCubemapAngle?: number;
  readonly rotation?: ArrayLike<number>;
}
type World = {
  readonly assets?: unknown;
  query(spec: unknown): {
    readonly ok: boolean;
    readonly value: {
      forEach(
        fn: (row: { readonly entity?: unknown; get(c: unknown): EnvEquirectRow }) => void,
      ): void;
    };
  };
};

import {
  GPU_TEXTURE_USAGE_COPY_DST,
  GPU_TEXTURE_USAGE_COPY_SRC,
  GPU_TEXTURE_USAGE_RENDER_ATTACHMENT,
  GPU_TEXTURE_USAGE_TEXTURE_BINDING,
} from './contracts/gpu-texture-usage.js';
import { KernelPmremPrefilterRunner, pmremExtent } from './pmrem.js';

interface AssetSnapshotLike {
  read<T>(handle: number): { readonly ok: true; readonly value: T } | { readonly ok: false };
  dispose(): void;
}

interface AssetRegistryLike {
  revision(
    handle: AssetHandle,
  ): { readonly ok: true; readonly value: number } | { readonly ok: false };
  snapshot(
    handle: AssetHandle,
  ): { readonly ok: true; readonly value: AssetSnapshotLike } | { readonly ok: false };
}

interface CachedEnvCube {
  readonly revision: number;
  readonly textureId: TextureId;
  readonly prefilter2dTextureId: TextureId | undefined;
  readonly skySh: Float32Array | undefined;
  readonly mipCount: number;
  readonly faceSize: number;
  readonly srcTextureId?: TextureId | undefined;
}

export type EcsSkylightSourceKind =
  | 'off'
  | 'specified-equirect'
  | 'physical-atmosphere'
  | 'legacy-hemisphere';

export type EcsSkylightReadinessStatus =
  | 'ready'
  | 'pending'
  | 'failed'
  | 'stale-fallback'
  | 'disabled'
  | 'unbound';

export interface EcsSkylightDiagnostics {
  readonly source: EcsSkylightSourceKind;
  readonly status: EcsSkylightReadinessStatus;
  readonly entityKey: number | undefined;
  readonly assetHandle: number | undefined;
  readonly assetRevision: number | undefined;
  readonly duplicateEntityCount: number;
}

/** One immutable selection per admitted view. Never retain an ECS row across queries. */
export interface EcsSkylightSelection {
  readonly diagnostics: EcsSkylightDiagnostics;
  readonly capture?: SkyCaptureSettings;
  readonly cubemapResolution?: number | undefined;
  readonly intensity: number;
  readonly tint: readonly [number, number, number];
  readonly rotation?: readonly [number, number, number, number] | undefined;
  readonly skylight: KernelStandardSkylightInput;
}

const DEFAULT_SKYLIGHT_CUBEMAP_RESOLUTION = 128;

function normalizeSkylightCubemapResolution(raw: number | undefined): number {
  if (raw === undefined || !Number.isFinite(raw) || raw <= 0) {
    return DEFAULT_SKYLIGHT_CUBEMAP_RESOLUTION;
  }
  const clamped = Math.max(64, Math.min(512, Math.floor(raw)));
  return 1 << Math.round(Math.log2(clamped));
}

/** Convert a horizontal environment yaw angle in degrees to a unit Y-axis quaternion `[x, y, z, w]`. */
export function sourceCubemapAngleToQuat(
  angleDeg: number | undefined,
): readonly [number, number, number, number] {
  const safeDeg = angleDeg !== undefined && Number.isFinite(angleDeg) ? angleDeg : 0;
  if (safeDeg === 0) return [0, 0, 0, 1];
  const half = (safeDeg * Math.PI) / 360;
  return [0, Math.sin(half), 0, Math.cos(half)];
}

const WHITE = [1, 1, 1] as const;
function lightChannel(channel: number | undefined): number {
  return channel === undefined ? 1 : Number.isFinite(channel) ? Math.max(0, channel) : 0;
}
const DARK = { skyColor: [0, 0, 0], groundColor: [0, 0, 0], intensity: 0 } as const;
const OFF: EcsSkylightSelection = {
  diagnostics: {
    source: 'off',
    status: 'disabled',
    entityKey: undefined,
    assetHandle: undefined,
    assetRevision: undefined,
    duplicateEntityCount: 0,
  },
  intensity: 0,
  tint: WHITE,
  skylight: DARK,
};

function resolveSkylightRotation(
  handle: number,
  angleDeg: number | undefined,
): readonly [number, number, number, number] | undefined {
  if (!(handle > 0)) return undefined;
  return sourceCubemapAngleToQuat(angleDeg);
}

function readSkylightRotation(
  read: EnvWorldRead,
  entity: unknown,
  component: unknown,
): EcsSkylightSelection['rotation'] {
  return sourceCubemapAngleToQuat(read.getFieldValue(entity, component, 'sourceCubemapAngle'));
}

function readSkylightPosition(
  read: EnvWorldRead,
  entity: unknown,
  globalTransform: unknown,
  transform: unknown,
): readonly [number, number, number] {
  if (globalTransform && (read.getArrayLength(entity, globalTransform, 'world') ?? 0) >= 15) {
    return [
      read.getArrayElement(entity, globalTransform, 'world', 12) ?? 0,
      read.getArrayElement(entity, globalTransform, 'world', 13) ?? 0,
      read.getArrayElement(entity, globalTransform, 'world', 14) ?? 0,
    ];
  }
  if (transform && (read.getArrayLength(entity, transform, 'pos') ?? 0) >= 3) {
    return [
      read.getArrayElement(entity, transform, 'pos', 0) ?? 0,
      read.getArrayElement(entity, transform, 'pos', 1) ?? 0,
      read.getArrayElement(entity, transform, 'pos', 2) ?? 0,
    ];
  }
  return [0, 0, 0];
}

function hasAtmosphere(world: World, component: unknown): boolean {
  if (component === undefined) return false;
  const q = world.query({ read: [component] });
  if (!q.ok) return false;
  let present = false;
  q.value.forEach(() => {
    present = true;
  });
  return present;
}

function clampCloudResolutionDivider(raw: number | undefined): number {
  return Math.max(1, Math.min(8, Math.floor(raw ?? 2)));
}

function readRowSkylightColor(c: ArrayLike<number> | undefined): EcsSkylightSelection['tint'] {
  return c !== undefined ? [lightChannel(c[0]), lightChannel(c[1]), lightChannel(c[2])] : WHITE;
}

function readRowLowerHemisphereColor(
  sky: EnvEquirectRow,
): readonly [number, number, number] | undefined {
  if (!sky.lowerHemisphereIsSolidColor) return undefined;
  const lower = sky.lowerHemisphereColor;
  return [lower?.[0] ?? 0, lower?.[1] ?? 0, lower?.[2] ?? 0];
}

function readNarrowSkylightColor(
  read: EnvWorldRead,
  entity: unknown,
  component: unknown,
): EcsSkylightSelection['tint'] {
  if (read.getArrayLength(entity, component, 'color') === undefined) return WHITE;
  return [
    lightChannel(read.getArrayElement(entity, component, 'color', 0)),
    lightChannel(read.getArrayElement(entity, component, 'color', 1)),
    lightChannel(read.getArrayElement(entity, component, 'color', 2)),
  ];
}

function readNarrowLowerHemisphereColor(
  read: EnvWorldRead,
  entity: unknown,
  component: unknown,
): readonly [number, number, number] | undefined {
  if (!read.getFieldValue(entity, component, 'lowerHemisphereIsSolidColor')) return undefined;
  return [
    read.getArrayElement(entity, component, 'lowerHemisphereColor', 0) ?? 0,
    read.getArrayElement(entity, component, 'lowerHemisphereColor', 1) ?? 0,
    read.getArrayElement(entity, component, 'lowerHemisphereColor', 2) ?? 0,
  ];
}

function readRowPosCoord(
  matrix: ArrayLike<number> | undefined,
  pos: ArrayLike<number> | undefined,
  matrixIdx: number,
  posIdx: number,
): number {
  return matrix?.[matrixIdx] ?? pos?.[posIdx] ?? 0;
}

/** Resolve authored intent before touching the registry, device or GI configuration. */
export function selectKernelSkylight(
  rawWorld: unknown,
  comps: Pick<
    KernelEnvSyncComponents,
    'Skylight' | 'Atmosphere' | 'GlobalTransform' | 'Transform' | 'getWorldRead'
  >,
): EcsSkylightSelection {
  const world = rawWorld as World;
  const component = comps.Skylight;
  const q = world.query({
    read: [component],
    ...(comps.GlobalTransform && comps.Transform
      ? { optional: [comps.GlobalTransform, comps.Transform] }
      : {}),
  });
  if (!q.ok) return OFF;
  const read = comps.getWorldRead?.(rawWorld);
  let count = 0;
  let entity: unknown;
  let handle = 0;
  let cubemapResolution = DEFAULT_SKYLIGHT_CUBEMAP_RESOLUTION;
  let rawIntensity = 1;
  let color: EcsSkylightSelection['tint'] = WHITE;
  let rotation: EcsSkylightSelection['rotation'];
  let realTimeCapture = false;
  let timeSlice = true;
  let cloudResolutionDivider = 2;
  let lowerHemisphereColor: readonly [number, number, number] | undefined;
  let posX = 0;
  let posY = 0;
  let posZ = 0;
  q.value.forEach((row) => {
    if (count++ !== 0) return;
    entity = row.entity;
    if (read === undefined) {
      const sky = row.get(component);
      handle = resolveEnvironmentHandle(sky.equirect, sky.generatedEquirect);
      cubemapResolution = normalizeSkylightCubemapResolution(sky.cubemapResolution);
      rawIntensity = Number(sky.intensity ?? 1);
      color = readRowSkylightColor(sky.color);
      rotation = resolveSkylightRotation(handle, sky.sourceCubemapAngle);
      realTimeCapture = sky.realTimeCapture === true;
      timeSlice = sky.timeSlice !== false;
      cloudResolutionDivider = clampCloudResolutionDivider(sky.cloudResolutionDivider);
      lowerHemisphereColor = readRowLowerHemisphereColor(sky);
      if (handle <= 0) {
        const matrix = comps.GlobalTransform ? row.get(comps.GlobalTransform)?.world : undefined;
        const pos = comps.Transform ? row.get(comps.Transform)?.pos : undefined;
        posX = readRowPosCoord(matrix, pos, 12, 0);
        posY = readRowPosCoord(matrix, pos, 13, 1);
        posZ = readRowPosCoord(matrix, pos, 14, 2);
      }
      return;
    }
    handle = readEnvironmentHandle(read, entity, component);
    cubemapResolution = normalizeSkylightCubemapResolution(
      read.getFieldValue(entity, component, 'cubemapResolution'),
    );
    rawIntensity = read.getFieldValue(entity, component, 'intensity') ?? 1;
    color = readNarrowSkylightColor(read, entity, component);
    rotation = handle > 0 ? readSkylightRotation(read, entity, component) : undefined;
    realTimeCapture = read.getFieldValue(entity, component, 'realTimeCapture') === 1;
    timeSlice = read.getFieldValue(entity, component, 'timeSlice') !== 0;
    cloudResolutionDivider = clampCloudResolutionDivider(
      read.getFieldValue(entity, component, 'cloudResolutionDivider'),
    );
    lowerHemisphereColor = readNarrowLowerHemisphereColor(read, entity, component);
    if (handle <= 0) {
      const pos = readSkylightPosition(read, entity, comps.GlobalTransform, comps.Transform);
      posX = pos[0];
      posY = pos[1];
      posZ = pos[2];
    }
  });
  if (count === 0) return OFF;
  const source: EcsSkylightSourceKind =
    handle > 0
      ? 'specified-equirect'
      : hasAtmosphere(world, comps.Atmosphere)
        ? 'physical-atmosphere'
        : 'legacy-hemisphere';
  const intensity = Number.isFinite(rawIntensity) ? Math.max(0, rawIntensity) : 0;
  const solid = source === 'legacy-hemisphere';
  return {
    diagnostics: {
      source,
      entityKey: entity === undefined ? undefined : Number(entity),
      assetHandle: handle > 0 ? handle : undefined,
      assetRevision: undefined,
      duplicateEntityCount: count - 1,
      status: intensity <= 0 ? 'disabled' : solid ? 'ready' : 'unbound',
    },
    ...(cubemapResolution === undefined ? {} : { cubemapResolution }),
    intensity,
    tint: color,
    ...(source === 'physical-atmosphere'
      ? {
          capture: {
            realTimeCapture,
            timeSlice,
            cloudResolutionDivider,
            cubemapResolution,
            lowerHemisphereColor,
            position: [posX, posY, posZ] as const,
          },
        }
      : {}),
    skylight: solid ? { skyColor: color, groundColor: color, intensity } : DARK,
    rotation,
  };
}
export interface EcsEnvFrameBinding {
  readonly skyCapture?: SkyCaptureSettings | undefined;
  readonly envCubeTint?: readonly [number, number, number] | undefined;
  readonly envCubeTextureId?: TextureId | undefined;
  readonly envCubeSource?: 'physical-atmosphere' | 'specified-equirect' | undefined;
  readonly envCubeIntensity?: number | undefined;
  readonly envCubeMipCount?: number | undefined;
  readonly envCubePrefiltered?: boolean | undefined;
  readonly envCubeYInverted?: boolean | undefined;
  readonly envCubeRotation?: readonly [number, number, number, number] | undefined;
  readonly envPrefilter2dTextureId?: TextureId | undefined;
  readonly envSkySh?: Float32Array | undefined;
  readonly skylightDiagnostics?: EcsSkylightDiagnostics | undefined;
  readonly backgroundCubeTextureId?: TextureId | undefined;
  readonly backgroundCubeMipCount?: number | undefined;
  readonly backgroundCubePrefiltered?: boolean | undefined;
  readonly backgroundRotationRows?:
    | readonly [number, number, number, number, number, number, number, number, number]
    | undefined;
}

export interface ResolvedGeneratedEnvTexture {
  readonly textureId: TextureId;
  readonly revision: number;
  readonly width: number;
  readonly height: number;
}

export interface EcsEnvFeatureHostAdapter {
  readonly kernel?: RenderKernelExecutionTarget | undefined;
  readonly rgba16floatRenderable?: boolean | undefined;
  resolveGeneratedTexture?(
    registry: unknown,
    handle: AssetHandle,
  ): ResolvedGeneratedEnvTexture | undefined;
  readonly getIblPmrem?:
    | (() =>
        | {
            readonly prefilterEnvironmentCubemapRgb32f: (
              baseRgb32f: Float32Array,
              faceSize: number,
            ) => {
              readonly faceSize: number;
              readonly mipCount: number;
              readonly data: Uint8Array;
            };
            readonly iblPrefilterPmremWgsl: string;
          }
        | undefined)
    | undefined;
  installKernelFeature(
    feature: KernelRenderFeature<KernelStandardPipelineFrame>,
  ): Result<void, KernelError>;
  uninstallKernelFeature?(name: string): boolean;
  setFeatureEnabled(name: string, enabled: boolean): boolean;
}

const GPU_TEX_USAGE_SAMPLE_COPY_DST =
  GPU_TEXTURE_USAGE_TEXTURE_BINDING | GPU_TEXTURE_USAGE_COPY_DST;
const GPU_TEX_USAGE_PMREM_ATLAS =
  GPU_TEXTURE_USAGE_RENDER_ATTACHMENT |
  GPU_TEXTURE_USAGE_TEXTURE_BINDING |
  GPU_TEXTURE_USAGE_COPY_SRC |
  GPU_TEXTURE_USAGE_COPY_DST;

function getWorldAssetRegistry(world: World): AssetRegistryLike | undefined {
  const reg = (world as { readonly assets?: Partial<AssetRegistryLike> | null }).assets;
  return reg && typeof reg.revision === 'function' && typeof reg.snapshot === 'function'
    ? (reg as AssetRegistryLike)
    : undefined;
}

function readEquirectAsset(
  registry: AssetRegistryLike,
  handle: AssetHandle,
): EquirectAsset | undefined {
  const snap = registry.snapshot(handle);
  if (!snap.ok) return undefined;
  try {
    const readRes = snap.value.read<EquirectAsset>(Number(handle));
    return readRes.ok && readRes.value.kind === 'equirect' ? readRes.value : undefined;
  } finally {
    snap.value.dispose();
  }
}

let srgbToLinearLut: Float32Array | undefined;

function getSrgbToLinearLut(): Float32Array {
  if (srgbToLinearLut !== undefined) return srgbToLinearLut;
  const lut = new Float32Array(256);
  for (let i = 0; i < 256; i++) {
    const c = i / 255;
    lut[i] = c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  }
  srgbToLinearLut = lut;
  return lut;
}

function writeFaceDir(face: number, u: number, v: number, out: Float64Array): void {
  const [x, y, z] =
    face === 0
      ? [1, -v, -u]
      : face === 1
        ? [-1, -v, u]
        : face === 2
          ? [u, 1, v]
          : face === 3
            ? [u, -1, -v]
            : face === 4
              ? [u, -v, 1]
              : [-u, -v, -1];
  out[0] = x;
  out[1] = y;
  out[2] = z;
}

function decodeEquirectPixelsRgb32f(asset: EquirectAsset): Float32Array | undefined {
  const texels = asset.width * asset.height;
  if (texels <= 0 || asset.data.byteLength === 0) return undefined;
  const bytes = asset.data;
  const out = new Float32Array(texels * 3);
  if (asset.format === 'rgba16float' || asset.format === 'rgba32float') {
    const isF16 = asset.format === 'rgba16float';
    const view = isF16
      ? new Uint16Array(bytes.buffer, bytes.byteOffset, bytes.byteLength >>> 1)
      : new Float32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength >>> 2);
    const count = Math.min(texels, view.length >>> 2);
    for (let i = 0; i < count; i++) {
      for (let c = 0; c < 3; c++) {
        const v = view[i * 4 + c] as number;
        out[i * 3 + c] = isF16 ? halfToFloat32(v) : v;
      }
    }
    return out;
  }
  const srgb = asset.colorSpace === 'srgb' || asset.format.endsWith('-srgb');
  const lut = srgb ? getSrgbToLinearLut() : undefined;
  const inv255 = 1 / 255;
  const count = Math.min(texels, bytes.byteLength >>> 2);
  for (let i = 0; i < count; i++) {
    const r8 = (bytes[i * 4] ?? 0) & 0xff;
    const g8 = (bytes[i * 4 + 1] ?? 0) & 0xff;
    const b8 = (bytes[i * 4 + 2] ?? 0) & 0xff;
    out[i * 3] = lut !== undefined ? (lut[r8] as number) : r8 * inv255;
    out[i * 3 + 1] = lut !== undefined ? (lut[g8] as number) : g8 * inv255;
    out[i * 3 + 2] = lut !== undefined ? (lut[b8] as number) : b8 * inv255;
  }
  return out;
}

function pmremMipToRoughness(mip: number, maxMip: number): number {
  if (mip >= maxMip) return 0;
  if (mip <= -1) return Math.min(1, Math.max(0.8, 1 - (mip + 2) / 5));
  if (mip <= 2) return 0.8 - (mip + 1) / 7.5;
  if (mip <= 3) return 0.4 - (mip - 2) * 0.095;
  if (mip <= 4) return 0.305 - (mip - 3) * 0.095;
  return Math.max(0, Math.min(0.21, 2 ** (-mip * 0.5) / 1.16));
}

const cubeTapScratch = new Float64Array(9);

function projectCubeDir(dx: number, dy: number, dz: number, size: number): Float64Array {
  const ax = Math.abs(dx);
  const ay = Math.abs(dy);
  const az = Math.abs(dz);
  const [face, sc, tc, ma] =
    ax >= ay && ax >= az
      ? [dx > 0 ? 0 : 1, dx > 0 ? -dz : dz, -dy, Math.max(ax, 1e-8)]
      : ay >= ax && ay >= az
        ? [dy > 0 ? 2 : 3, dx, dy > 0 ? dz : -dz, Math.max(ay, 1e-8)]
        : [dz > 0 ? 4 : 5, dz > 0 ? dx : -dx, -dy, Math.max(az, 1e-8)];
  const fx = Math.max(0, Math.min(size - 1, 0.5 * (sc / ma + 1) * size - 0.5));
  const fy = Math.max(0, Math.min(size - 1, 0.5 * (tc / ma + 1) * size - 0.5));
  const x0 = fx | 0;
  const y0 = fy | 0;
  const tx = fx - x0;
  const ty = fy - y0;
  const o = cubeTapScratch;
  o[0] = face;
  o[1] = x0;
  o[2] = y0;
  o[3] = Math.min(size - 1, x0 + 1);
  o[4] = Math.min(size - 1, y0 + 1);
  o[5] = (1 - tx) * (1 - ty);
  o[6] = tx * (1 - ty);
  o[7] = (1 - tx) * ty;
  o[8] = tx * ty;
  return o;
}

function samplePmremCubeLevel(
  u16: Uint16Array,
  mipOffset: number,
  size: number,
  dx: number,
  dy: number,
  dz: number,
  out: Float64Array,
): void {
  const t = projectCubeDir(dx, dy, dz, size);
  const fb = mipOffset + (t[0] as number) * size * size * 4;
  const r0 = fb + (t[2] as number) * size * 4;
  const r1 = fb + (t[4] as number) * size * 4;
  const c0 = (t[1] as number) * 4;
  const c1 = (t[3] as number) * 4;
  for (let c = 0; c < 3; c++) {
    out[c] =
      halfToFloat32(u16[r0 + c0 + c] as number) * (t[5] as number) +
      halfToFloat32(u16[r0 + c1 + c] as number) * (t[6] as number) +
      halfToFloat32(u16[r1 + c0 + c] as number) * (t[7] as number) +
      halfToFloat32(u16[r1 + c1 + c] as number) * (t[8] as number);
  }
}

const PROG_PMREM_SIZE = 16;
const PROG_PMREM_DIRS = 6 * PROG_PMREM_SIZE * PROG_PMREM_SIZE;
const PROG_PMREM_SAMPLES = 32;

interface ProgressivePmremTables {
  readonly basis: Float32Array;
  readonly localH: Float32Array;
}

let cachedProgTables: ProgressivePmremTables | undefined;

function radicalInverseVdC(bitsIn: number): number {
  let b = ((bitsIn << 16) | (bitsIn >>> 16)) >>> 0;
  b = (((b & 0x55555555) << 1) | ((b & 0xaaaaaaaa) >>> 1)) >>> 0;
  b = (((b & 0x33333333) << 2) | ((b & 0xcccccccc) >>> 2)) >>> 0;
  b = (((b & 0x0f0f0f0f) << 4) | ((b & 0xf0f0f0f0) >>> 4)) >>> 0;
  b = (((b & 0x00ff00ff) << 8) | ((b & 0xff00ff00) >>> 8)) >>> 0;
  return b * (1 / 0x1_0000_0000);
}

function getProgressivePmremTables(): ProgressivePmremTables {
  if (cachedProgTables !== undefined) return cachedProgTables;
  const basis = new Float32Array(PROG_PMREM_DIRS * 9);
  const dTmp = new Float64Array(3);
  for (let f = 0; f < 6; f++) {
    for (let y = 0; y < PROG_PMREM_SIZE; y++) {
      const v = ((y + 0.5) * 2) / PROG_PMREM_SIZE - 1;
      for (let x = 0; x < PROG_PMREM_SIZE; x++) {
        const u = ((x + 0.5) * 2) / PROG_PMREM_SIZE - 1;
        writeFaceDir(f, u, v, dTmp);
        const len = Math.hypot(dTmp[0] as number, dTmp[1] as number, dTmp[2] as number) || 1;
        const nx = (dTmp[0] as number) / len;
        const ny = (dTmp[1] as number) / len;
        const nz = (dTmp[2] as number) / len;
        const upX = Math.abs(nz) < 0.999 ? 0 : 1;
        const upZ = Math.abs(nz) < 0.999 ? 1 : 0;
        let tx = -upZ * ny;
        let ty = upZ * nx - upX * nz;
        let tz = upX * ny;
        const tl = Math.hypot(tx, ty, tz) || 1;
        tx /= tl;
        ty /= tl;
        tz /= tl;
        const idx = ((f * PROG_PMREM_SIZE + y) * PROG_PMREM_SIZE + x) * 9;
        basis[idx] = nx;
        basis[idx + 1] = ny;
        basis[idx + 2] = nz;
        basis[idx + 3] = tx;
        basis[idx + 4] = ty;
        basis[idx + 5] = tz;
        basis[idx + 6] = ny * tz - nz * ty;
        basis[idx + 7] = nz * tx - nx * tz;
        basis[idx + 8] = nx * ty - ny * tx;
      }
    }
  }
  const localH = new Float32Array(8 * PROG_PMREM_SAMPLES * 3);
  for (let level = 1; level <= 8; level++) {
    const t = level / 8.0;
    const prev = (level - 1) / 8.0;
    const rough = Math.sqrt(t * t - prev * prev) * t * 1.25;
    const a2 = rough ** 4;
    for (let i = 0; i < PROG_PMREM_SAMPLES; i++) {
      const xix = radicalInverseVdC(i);
      const xiy = i / PROG_PMREM_SAMPLES;
      const phi = 2 * Math.PI * xix;
      const cosT = Math.sqrt((1 - xiy) / (1 + (a2 - 1) * xiy));
      const sinT = Math.sqrt(Math.max(0, 1 - cosT * cosT));
      const idx = ((level - 1) * PROG_PMREM_SAMPLES + i) * 3;
      localH[idx] = Math.cos(phi) * sinT;
      localH[idx + 1] = Math.sin(phi) * sinT;
      localH[idx + 2] = cosT;
    }
  }
  cachedProgTables = { basis, localH };
  return cachedProgTables;
}

function sampleFloatCubeDir(
  cubeRgb: Float32Array,
  size: number,
  dx: number,
  dy: number,
  dz: number,
  out: Float64Array,
): void {
  const t = projectCubeDir(dx, dy, dz, size);
  const fb = (t[0] as number) * size * size * 3;
  const r0 = fb + (t[2] as number) * size * 3;
  const r1 = fb + (t[4] as number) * size * 3;
  const c0 = (t[1] as number) * 3;
  const c1 = (t[3] as number) * 3;
  for (let c = 0; c < 3; c++) {
    out[c] =
      (cubeRgb[r0 + c0 + c] as number) * (t[5] as number) +
      (cubeRgb[r0 + c1 + c] as number) * (t[6] as number) +
      (cubeRgb[r1 + c0 + c] as number) * (t[7] as number) +
      (cubeRgb[r1 + c1 + c] as number) * (t[8] as number);
  }
}

function convolveProgressivePmremStep(
  src: Float32Array,
  dst: Float32Array,
  tables: ProgressivePmremTables,
  level: number,
): void {
  const { basis, localH } = tables;
  const hOff = (level - 1) * PROG_PMREM_SAMPLES * 3;
  const sTmp = new Float64Array(3);
  for (let d = 0; d < PROG_PMREM_DIRS; d++) {
    const bOff = d * 9;
    const nx = basis[bOff] as number;
    const ny = basis[bOff + 1] as number;
    const nz = basis[bOff + 2] as number;
    const tx = basis[bOff + 3] as number;
    const ty = basis[bOff + 4] as number;
    const tz = basis[bOff + 5] as number;
    const bx = basis[bOff + 6] as number;
    const by = basis[bOff + 7] as number;
    const bz = basis[bOff + 8] as number;
    let sr = 0;
    let sg = 0;
    let sb = 0;
    let sw = 0;
    for (let i = 0; i < PROG_PMREM_SAMPLES; i++) {
      const hi = hOff + i * 3;
      const hlx = localH[hi] as number;
      const hly = localH[hi + 1] as number;
      const hlz = localH[hi + 2] as number;
      const hx = tx * hlx + bx * hly + nx * hlz;
      const hy = ty * hlx + by * hly + ny * hlz;
      const hz = tz * hlx + bz * hly + nz * hlz;
      const ndoth = nx * hx + ny * hy + nz * hz;
      const lx = 2 * ndoth * hx - nx;
      const ly = 2 * ndoth * hy - ny;
      const lz = 2 * ndoth * hz - nz;
      const ndotl = nx * lx + ny * ly + nz * lz;
      if (ndotl > 0) {
        sampleFloatCubeDir(src, PROG_PMREM_SIZE, lx, ly, lz, sTmp);
        sr += (sTmp[0] as number) * ndotl;
        sg += (sTmp[1] as number) * ndotl;
        sb += (sTmp[2] as number) * ndotl;
        sw += ndotl;
      }
    }
    const invW = sw > 0 ? 1 / sw : 0;
    dst[d * 3] = sr * invW;
    dst[d * 3 + 1] = sg * invW;
    dst[d * 3 + 2] = sb * invW;
  }
}

function pmremRoughnessToCubeUvLevel(roughness: number): number {
  let mip: number;
  if (roughness >= 0.8) mip = (1.0 - roughness) * 5.0 - 2.0;
  else if (roughness >= 0.4) mip = (0.8 - roughness) * 7.5 - 1.0;
  else if (roughness >= 0.305) mip = (0.4 - roughness) / 0.095 + 2.0;
  else if (roughness >= 0.21) mip = (0.305 - roughness) / 0.095 + 3.0;
  else mip = -2.0 * Math.log2(Math.max(1.16 * roughness, 1e-6));
  return 6.0 - Math.max(-2.0, Math.min(6.0, mip));
}

function writeProgressiveLevelIntoCubemapMip(
  outU16: Uint16Array,
  mipOffset: number,
  mSize: number,
  l0: Float32Array,
  l1: Float32Array,
  lf: number,
): void {
  const dTmp = new Float64Array(3);
  const s0 = new Float64Array(3);
  const s1 = new Float64Array(3);
  const invSize = 2 / mSize;
  for (let f = 0; f < 6; f++) {
    const faceBase = mipOffset + f * mSize * mSize * 4;
    for (let y = 0; y < mSize; y++) {
      const v = (y + 0.5) * invSize - 1;
      for (let x = 0; x < mSize; x++) {
        writeFaceDir(f, (x + 0.5) * invSize - 1, v, dTmp);
        const dx = dTmp[0] as number;
        const dy = dTmp[1] as number;
        const dz = dTmp[2] as number;
        sampleFloatCubeDir(l0, PROG_PMREM_SIZE, dx, dy, dz, s0);
        if (lf > 1e-4) {
          sampleFloatCubeDir(l1, PROG_PMREM_SIZE, dx, dy, dz, s1);
          s0[0] = (s0[0] as number) * (1 - lf) + (s1[0] as number) * lf;
          s0[1] = (s0[1] as number) * (1 - lf) + (s1[1] as number) * lf;
          s0[2] = (s0[2] as number) * (1 - lf) + (s1[2] as number) * lf;
        }
        const di = faceBase + (y * mSize + x) * 4;
        outU16[di] = float32ToHalf(s0[0] as number);
        outU16[di + 1] = float32ToHalf(s0[1] as number);
        outU16[di + 2] = float32ToHalf(s0[2] as number);
        outU16[di + 3] = 0x3c00;
      }
    }
  }
}

function alignCubemapSpecularMipsToProgressivePmrem(
  baseCubeRgb: Float32Array,
  baseSize: number,
  pmremData: Uint8Array,
  faceSize: number,
  mipCount: number,
): void {
  const specMaxMip = Math.max(0, mipCount - 2);
  if (specMaxMip < 2) return;
  const tables = getProgressivePmremTables();
  const levels = Array.from({ length: 9 }, () => new Float32Array(PROG_PMREM_DIRS * 3));
  const sTmp = new Float64Array(3);
  const l0 = levels[0] as Float32Array;
  for (let d = 0; d < PROG_PMREM_DIRS; d++) {
    const bOff = d * 9;
    sampleFloatCubeDir(
      baseCubeRgb,
      baseSize,
      tables.basis[bOff] as number,
      tables.basis[bOff + 1] as number,
      tables.basis[bOff + 2] as number,
      sTmp,
    );
    l0[d * 3] = sTmp[0] as number;
    l0[d * 3 + 1] = sTmp[1] as number;
    l0[d * 3 + 2] = sTmp[2] as number;
  }
  for (let level = 1; level <= 8; level++) {
    convolveProgressivePmremStep(
      levels[level - 1] as Float32Array,
      levels[level] as Float32Array,
      tables,
      level,
    );
  }
  const u16 = new Uint16Array(pmremData.buffer, pmremData.byteOffset, pmremData.byteLength >>> 1);
  let mipOffset = 0;
  for (let m = 0; m <= specMaxMip; m++) {
    const mSize = Math.max(1, faceSize >> m);
    if (m >= 2) {
      const t = m / specMaxMip;
      const r = t >= 1 ? 1 : (1.7 - Math.sqrt(Math.max(2.89 - 2.8 * t, 0))) / 1.4;
      const lvl = pmremRoughnessToCubeUvLevel(r);
      const li0 = Math.max(0, Math.min(8, Math.floor(lvl)));
      const li1 = Math.min(8, li0 + 1);
      writeProgressiveLevelIntoCubemapMip(
        u16,
        mipOffset,
        mSize,
        levels[li0] as Float32Array,
        levels[li1] as Float32Array,
        lvl - li0,
      );
    }
    mipOffset += 6 * mSize * mSize * 4;
  }
}

function computeSkyShFromPmremCube(
  pmremData: Uint8Array,
  faceSize: number,
  mipCount: number,
): Float32Array {
  const u16 = new Uint16Array(pmremData.buffer, pmremData.byteOffset, pmremData.byteLength >>> 1);
  let irrOffset = 0;
  const irrMip = Math.max(0, mipCount - 1);
  let irrSize = Math.max(1, faceSize >> irrMip);
  for (let m = 0; m < mipCount; m++) {
    const s = Math.max(1, faceSize >> m);
    if (m === irrMip) {
      irrSize = s;
      break;
    }
    irrOffset += 6 * s * s * 4;
  }

  // Project cosine-irradiance cubemap (mip = irrMip) onto L2 SkyShPolynomial (28 floats).
  const shL = new Float64Array(9 * 3);
  const c0 = 0.28209479177387814;
  const c1 = 0.4886025119029199;
  const c2 = 1.0925484305920792;
  const c3 = 0.31539156525252005;
  const c4 = 0.5462742152960396;
  const dir = new Float64Array(3);
  const invIrr = 2 / irrSize;
  let totalWeight = 0;
  for (let face = 0; face < 6; face++) {
    const faceBase = irrOffset + face * irrSize * irrSize * 4;
    for (let y = 0; y < irrSize; y++) {
      const v = (y + 0.5) * invIrr - 1;
      for (let x = 0; x < irrSize; x++) {
        const u = (x + 0.5) * invIrr - 1;
        writeFaceDir(face, u, v, dir);
        const dx = dir[0] as number;
        const dy = dir[1] as number;
        const dz = dir[2] as number;
        const r2 = dx * dx + dy * dy + dz * dz;
        const invLen = 1 / Math.sqrt(r2);
        const nx = dx * invLen;
        const ny = dy * invLen;
        const nz = dz * invLen;
        const dw = 4 / (r2 * Math.sqrt(r2) * irrSize * irrSize);
        totalWeight += dw;
        const idx = faceBase + (y * irrSize + x) * 4;
        const r = halfToFloat32(u16[idx] as number) * dw;
        const g = halfToFloat32(u16[idx + 1] as number) * dw;
        const b = halfToFloat32(u16[idx + 2] as number) * dw;
        const basis = [
          c0,
          c1 * ny,
          c1 * nz,
          c1 * nx,
          c2 * nx * ny,
          c2 * ny * nz,
          c3 * (3 * nz * nz - 1),
          c2 * nz * nx,
          c4 * (nx * nx - ny * ny),
        ];
        for (let k = 0; k < 9; k++) {
          const bk = basis[k] as number;
          shL[k * 3] = (shL[k * 3] as number) + r * bk;
          shL[k * 3 + 1] = (shL[k * 3 + 1] as number) + g * bk;
          shL[k * 3 + 2] = (shL[k * 3 + 2] as number) + b * bk;
        }
      }
    }
  }
  const weightScale = totalWeight > 0 ? (4 * Math.PI) / totalWeight : 1;
  const skySh = new Float32Array(28);
  for (let ch = 0; ch < 3; ch++) {
    const l = (k: number) => (shL[k * 3 + ch] as number) * weightScale;
    const l6 = l(6);
    skySh[ch * 4] = c1 * l(3);
    skySh[ch * 4 + 1] = c1 * l(1);
    skySh[ch * 4 + 2] = c1 * l(2);
    skySh[ch * 4 + 3] = c0 * l(0) - c3 * l6;
    skySh[(3 + ch) * 4] = c2 * l(4);
    skySh[(3 + ch) * 4 + 1] = c2 * l(5);
    skySh[(3 + ch) * 4 + 2] = 3 * c3 * l6;
    skySh[(3 + ch) * 4 + 3] = c2 * l(7);
    skySh[24 + ch] = c4 * l(8);
  }
  return skySh;
}

function buildCpuCubeUvPrefilter2d(
  pmremData: Uint8Array,
  faceSize: number,
  mipCount: number,
): {
  readonly width: number;
  readonly height: number;
  readonly prefilter2dBytes: Uint8Array;
} {
  const u16 = new Uint16Array(pmremData.buffer, pmremData.byteOffset, pmremData.byteLength >>> 1);
  const mipSizes: number[] = [];
  const mipOffsets: number[] = [];
  let off = 0;
  for (let m = 0; m < mipCount; m++) {
    const s = Math.max(1, faceSize >> m);
    mipSizes.push(s);
    mipOffsets.push(off);
    off += 6 * s * s * 4;
  }
  const specMaxMip = Math.max(0, mipCount - 2);

  // Pack 2D CubeUV PMREM atlas (`width = 3 * max(baseSize, 112)`, `height = 4 * baseSize`) matching ibl-pmrem.wgsl.
  const baseSize = Math.max(64, Math.min(512, faceSize));
  const maxCubeUvMip = Math.round(Math.log2(baseSize));
  const { width, height } = pmremExtent(baseSize);
  const atlasU16 = new Uint16Array(width * height * 4);
  const s0 = new Float64Array(3);
  const s1 = new Float64Array(3);
  for (let mip = maxCubeUvMip; mip >= -2; mip--) {
    const tileSize = Math.round(2 ** Math.max(mip, 4));
    const originX = Math.round(Math.max(4 - mip, 0) * 48);
    const originY = Math.round(4 * (baseSize - tileSize));
    const roughness = pmremMipToRoughness(mip, maxCubeUvMip);
    const specMipF = Math.max(
      0,
      Math.min(specMaxMip, roughness * (1.7 - 0.7 * roughness) * specMaxMip),
    );
    const m0 = Math.floor(specMipF);
    const m1 = Math.min(specMaxMip, m0 + 1);
    const mf = specMipF - m0;
    const m0Size = mipSizes[m0] ?? 1;
    const m0Off = mipOffsets[m0] ?? 0;
    const m1Size = mipSizes[m1] ?? 1;
    const m1Off = mipOffsets[m1] ?? 0;
    for (let face = 0; face < 6; face++) {
      const tileX = originX + (face % 3) * tileSize;
      const tileY = originY + Math.floor(face / 3) * tileSize;
      for (let py = 0; py < tileSize; py++) {
        const fy = Math.max(0, Math.min(1, (py - 0.5) / Math.max(1, tileSize - 2)));
        const pY = fy * 2 - 1;
        for (let px = 0; px < tileSize; px++) {
          const fx = Math.max(0, Math.min(1, (px - 0.5) / Math.max(1, tileSize - 2)));
          const pX = fx * 2 - 1;
          let dx = 0;
          let dy = 0;
          let dz = 0;
          if (face === 0) {
            dx = 1;
            dy = pY;
            dz = pX;
          } else if (face === 1) {
            dx = -pX;
            dy = 1;
            dz = -pY;
          } else if (face === 2) {
            dx = -pX;
            dy = pY;
            dz = 1;
          } else if (face === 3) {
            dx = -1;
            dy = pY;
            dz = -pX;
          } else if (face === 4) {
            dx = -pX;
            dy = -1;
            dz = pY;
          } else {
            dx = pX;
            dy = pY;
            dz = -1;
          }
          // ibl-sampling.wgsl flips Y before calling samplePmrem; unflip back to cubemap convention.
          samplePmremCubeLevel(u16, m0Off, m0Size, dx, -dy, dz, s0);
          if (mf > 1e-4 && m1 !== m0) {
            samplePmremCubeLevel(u16, m1Off, m1Size, dx, -dy, dz, s1);
            s0[0] = (s0[0] as number) * (1 - mf) + (s1[0] as number) * mf;
            s0[1] = (s0[1] as number) * (1 - mf) + (s1[1] as number) * mf;
            s0[2] = (s0[2] as number) * (1 - mf) + (s1[2] as number) * mf;
          }
          const dst = ((tileY + py) * width + (tileX + px)) * 4;
          atlasU16[dst] = float32ToHalf(s0[0] as number);
          atlasU16[dst + 1] = float32ToHalf(s0[1] as number);
          atlasU16[dst + 2] = float32ToHalf(s0[2] as number);
          atlasU16[dst + 3] = 0x3c00;
        }
      }
    }
  }
  return {
    width,
    height,
    prefilter2dBytes: new Uint8Array(atlasU16.buffer, atlasU16.byteOffset, atlasU16.byteLength),
  };
}

function sampleEquirectBilinearRgb32f(
  srcRgb: Float32Array,
  srcW: number,
  srcH: number,
  eu: number,
  ev: number,
  out: Float32Array,
  dIdx: number,
): void {
  const maxY = srcH - 1;
  // Align to texel centers: wrap horizontally across the +-180 deg azimuth seam and clamp at poles.
  const fx = eu * srcW - 0.5;
  const fy = ev * srcH - 0.5;
  const ix0 = Math.floor(fx);
  const iy0 = Math.floor(fy);
  const tx = fx - ix0;
  const ty = Math.max(0, Math.min(1, fy - iy0));
  const x0 = ((ix0 % srcW) + srcW) % srcW;
  const x1 = (x0 + 1) % srcW;
  const y0 = Math.max(0, Math.min(maxY, iy0));
  const y1 = Math.max(0, Math.min(maxY, iy0 + 1));
  const i00 = (y0 * srcW + x0) * 3;
  const i10 = (y0 * srcW + x1) * 3;
  const i01 = (y1 * srcW + x0) * 3;
  const i11 = (y1 * srcW + x1) * 3;
  const w00 = (1 - tx) * (1 - ty);
  const w10 = tx * (1 - ty);
  const w01 = (1 - tx) * ty;
  const w11 = tx * ty;
  out[dIdx] =
    (srcRgb[i00] as number) * w00 +
    (srcRgb[i10] as number) * w10 +
    (srcRgb[i01] as number) * w01 +
    (srcRgb[i11] as number) * w11;
  out[dIdx + 1] =
    (srcRgb[i00 + 1] as number) * w00 +
    (srcRgb[i10 + 1] as number) * w10 +
    (srcRgb[i01 + 1] as number) * w01 +
    (srcRgb[i11 + 1] as number) * w11;
  out[dIdx + 2] =
    (srcRgb[i00 + 2] as number) * w00 +
    (srcRgb[i10 + 2] as number) * w10 +
    (srcRgb[i01 + 2] as number) * w01 +
    (srcRgb[i11 + 2] as number) * w11;
}

function projectEquirectToCubemapRgb32f(
  srcRgb: Float32Array,
  srcW: number,
  srcH: number,
  faceSize: number,
): Float32Array {
  const out = new Float32Array(6 * faceSize * faceSize * 3);
  const invSize = 2 / faceSize;
  const inv2Pi = 1 / (Math.PI * 2);
  const invPi = 1 / Math.PI;
  const dir = new Float64Array(3);
  for (let face = 0; face < 6; face++) {
    const faceBase = face * faceSize * faceSize * 3;
    for (let y = 0; y < faceSize; y++) {
      const v = (y + 0.5) * invSize - 1;
      const rowBase = faceBase + y * faceSize * 3;
      for (let x = 0; x < faceSize; x++) {
        const u = (x + 0.5) * invSize - 1;
        writeFaceDir(face, u, v, dir);
        const dx = dir[0] as number;
        const dy = dir[1] as number;
        const dz = dir[2] as number;
        const invLen = 1 / Math.sqrt(dx * dx + dy * dy + dz * dz);
        const eu = Math.atan2(dz * invLen, dx * invLen) * inv2Pi + 0.5;
        const ny = Math.max(-1, Math.min(1, dy * invLen));
        const ev = Math.acos(ny) * invPi;
        sampleEquirectBilinearRgb32f(srcRgb, srcW, srcH, eu, ev, out, rowBase + x * 3);
      }
    }
  }
  return out;
}

/**
 * Synchronizes ECS `Skylight.equirect` (GGX PMREM + cosine irradiance cubemap IBL) and
 * `SkyboxBackground.equirect` (cubemap skybox pass) onto `KernelRenderHost`.
 */
export class KernelEnvSync {
  constructor(private readonly comps: KernelEnvSyncComponents) {}
  private readonly cubes = new Map<number, CachedEnvCube>();
  private registry: AssetRegistryLike | undefined;
  private gpuPmremRunner: KernelPmremPrefilterRunner | undefined;
  private readonly generatedBakeRunner = new GeneratedEnvBakeRunner();

  prepareGeneratedEnvBakes(
    assets: KernelAssetApi & KernelOwnedAssetApi,
    host: EcsEnvFeatureHostAdapter,
  ): void {
    this.generatedBakeRunner.prepareFrame(assets, host);
  }

  notifyFrameSubmitted(assets: KernelOwnedAssetApi, host: EcsEnvFeatureHostAdapter): void {
    this.generatedBakeRunner.notifyFrameSubmitted(assets, host);
  }

  selectSkylight(world: unknown): EcsSkylightSelection {
    return selectKernelSkylight(world, this.comps);
  }

  sync(
    rawWorld: unknown,
    assets: KernelAssetApi & KernelOwnedAssetApi,
    host: EcsEnvFeatureHostAdapter,
    selection = this.selectSkylight(rawWorld),
  ): EcsEnvFrameBinding {
    const world = rawWorld as World;
    const registry = getWorldAssetRegistry(world);
    // A handle and revision are local to their registry, including across world switches.
    if (this.registry !== registry) {
      if (this.registry !== undefined) this.releaseCubes(assets);
      this.registry = registry;
    }
    const skylightEnv = this.syncSkylightEquirect(selection, registry, assets, host);
    this.syncSkyboxBackgroundInto(skylightEnv, world, registry, assets, host);
    return skylightEnv;
  }

  private syncSkylightEquirect(
    selection: EcsSkylightSelection,
    registry: AssetRegistryLike | undefined,
    assets: KernelAssetApi & KernelOwnedAssetApi,
    host: EcsEnvFeatureHostAdapter,
  ): { -readonly [P in keyof EcsEnvFrameBinding]: EcsEnvFrameBinding[P] } {
    const { diagnostics: diag, intensity, rotation, tint } = selection;
    if (diag.source === 'physical-atmosphere') {
      return {
        envCubeSource: diag.source,
        skyCapture: selection.capture,
        envCubeIntensity: intensity,
        envCubeTint: tint,
        skylightDiagnostics: diag,
      };
    }
    if (diag.source !== 'specified-equirect' || diag.assetHandle === undefined)
      return { skylightDiagnostics: diag };
    const envCubeSource = diag.source;
    if (intensity <= 0) return { envCubeSource, skylightDiagnostics: diag };
    const handle = diag.assetHandle as unknown as AssetHandle;
    const revision = registry?.revision(handle);
    if (!registry || !revision?.ok)
      return { envCubeSource, skylightDiagnostics: { ...diag, status: 'failed' } };
    const cube = this.ensureEquirectCube(
      registry,
      assets,
      host,
      handle,
      revision,
      selection.cubemapResolution,
      false,
    );
    if (!cube) return { envCubeSource, skylightDiagnostics: { ...diag, status: 'pending' } };
    const expectedRev = cube.srcTextureId !== undefined ? cube.revision : revision.value;
    return {
      envCubeSource,
      envCubeTextureId: cube.textureId,
      envCubeIntensity: intensity,
      envCubeTint: tint,
      envCubeMipCount: cube.mipCount,
      envCubePrefiltered: true,
      ...(rotation === undefined ? {} : { envCubeRotation: rotation }),
      ...(cube.prefilter2dTextureId === undefined
        ? {}
        : { envPrefilter2dTextureId: cube.prefilter2dTextureId }),
      ...(cube.skySh === undefined ? {} : { envSkySh: cube.skySh }),
      skylightDiagnostics: {
        ...diag,
        assetRevision: cube.revision,
        status: cube.revision === expectedRev ? 'ready' : 'stale-fallback',
      },
    };
  }

  private syncSkyboxBackgroundInto(
    out: { -readonly [P in keyof EcsEnvFrameBinding]: EcsEnvFrameBinding[P] },
    world: World,
    registry: AssetRegistryLike | undefined,
    assets: KernelAssetApi & KernelOwnedAssetApi,
    host: EcsEnvFeatureHostAdapter,
  ): void {
    let handleVal = 0;
    let rot: ArrayLike<number> | undefined;
    let qx = 0;
    let qy = 0;
    let qz = 0;
    let qw = 1;
    const read = this.comps.getWorldRead?.(world);
    const q = world.query({ read: [this.comps.SkyboxBackground] });
    if (q.ok) {
      q.value.forEach((row) => {
        if (handleVal > 0) return;
        if (read !== undefined) {
          const h = readEnvironmentHandle(read, row.entity, this.comps.SkyboxBackground);
          if (h > 0) {
            handleVal = h;
            const rotLen = read.getArrayLength(row.entity, this.comps.SkyboxBackground, 'rotation');
            if (rotLen !== undefined && rotLen >= 4) {
              qx =
                read.getArrayElement(row.entity, this.comps.SkyboxBackground, 'rotation', 0) ?? 0;
              qy =
                read.getArrayElement(row.entity, this.comps.SkyboxBackground, 'rotation', 1) ?? 0;
              qz =
                read.getArrayElement(row.entity, this.comps.SkyboxBackground, 'rotation', 2) ?? 0;
              qw =
                read.getArrayElement(row.entity, this.comps.SkyboxBackground, 'rotation', 3) ?? 1;
            }
          }
          return;
        }
        const sb = row.get(this.comps.SkyboxBackground);
        const h = resolveEnvironmentHandle(sb.equirect, sb.generatedEquirect);
        if (h > 0) {
          handleVal = h;
          rot = sb.rotation;
        }
      });
    }
    if (handleVal <= 0 || registry === undefined) return;
    const cube = this.ensureEquirectCube(
      registry,
      assets,
      host,
      handleVal as unknown as AssetHandle,
      undefined,
      undefined,
      true,
    );
    if (cube === undefined) return;
    if (read === undefined && rot !== undefined && rot.length >= 4) {
      qx = rot[0] ?? 0;
      qy = rot[1] ?? 0;
      qz = rot[2] ?? 0;
      qw = rot[3] ?? 1;
    }
    // Rows of R^T for quaternion (qx, qy, qz, qw), matching inverse_rotate_env(rd, q).
    out.backgroundCubeTextureId = cube.textureId;
    out.backgroundCubeMipCount = cube.mipCount;
    out.backgroundCubePrefiltered = true;
    out.backgroundRotationRows = [
      1 - 2 * (qy * qy + qz * qz),
      2 * (qx * qy + qz * qw),
      2 * (qx * qz - qy * qw),
      2 * (qx * qy - qz * qw),
      1 - 2 * (qx * qx + qz * qz),
      2 * (qy * qz + qx * qw),
      2 * (qx * qz + qy * qw),
      2 * (qy * qz - qx * qw),
      1 - 2 * (qx * qx + qy * qy),
    ];
  }

  private buildGpuPrefilter2dAtlas(
    assets: KernelAssetApi & KernelOwnedAssetApi,
    host: EcsEnvFeatureHostAdapter,
    rawCubeTextureId: TextureId,
    cubeSize: number,
    key: number,
  ): TextureId | undefined {
    if (host.kernel === undefined || host.rgba16floatRenderable === false) return undefined;
    if (this.gpuPmremRunner === undefined) {
      const iblWgsl = host.getIblPmrem?.()?.iblPrefilterPmremWgsl;
      if (iblWgsl === undefined) return undefined;
      this.gpuPmremRunner = new KernelPmremPrefilterRunner(
        host.kernel,
        assets,
        'rgba16float',
        'ecs.env-pmrem.gpu',
        iblWgsl,
      );
    }
    if (!this.gpuPmremRunner.ready) return undefined;
    const ext = pmremExtent(cubeSize);
    const atlasRes = assets.createTexture({
      width: ext.width,
      height: ext.height,
      format: TEXTURE_FORMAT_RGBA16_FLOAT,
      usage: GPU_TEX_USAGE_PMREM_ATLAS,
      label: `ecs.env-pmrem-2d.gpu.${key}`,
    });
    if (!atlasRes.ok) return undefined;
    const prevRes = assets.createTexture({
      width: ext.width,
      height: ext.height,
      format: TEXTURE_FORMAT_RGBA16_FLOAT,
      usage: GPU_TEX_USAGE_SAMPLE_COPY_DST,
      label: `ecs.env-prefilter-prev.${key}`,
    });
    if (!prevRes.ok) {
      assets.destroyTexture(atlasRes.value);
      return undefined;
    }
    const run = this.gpuPmremRunner.runImmediate({
      rawCubeTextureId,
      targetTextureId: atlasRes.value,
      previousLevelsTextureId: prevRes.value,
      cubeSize,
      sourceIsCameraCube: false,
      flipY: true,
    });
    assets.destroyTexture(prevRes.value);
    if (run.status !== 'complete') {
      assets.destroyTexture(atlasRes.value);
      return undefined;
    }
    return atlasRes.value;
  }

  private ensureGeneratedEquirectCube(
    registry: AssetRegistryLike,
    assets: KernelAssetApi & KernelOwnedAssetApi,
    host: EcsEnvFeatureHostAdapter,
    handle: AssetHandle,
    requestedFaceSize?: number | undefined,
    reuseAnyFaceSize = false,
  ): CachedEnvCube | undefined {
    const resolved = host.resolveGeneratedTexture?.(registry, handle);
    if (resolved === undefined) return undefined;
    const key = Number(handle);
    const existing = this.cubes.get(key);
    const faceSize = requestedFaceSize ?? 128;
    if (
      existing !== undefined &&
      existing.srcTextureId === resolved.textureId &&
      existing.revision === resolved.revision &&
      (reuseAnyFaceSize || existing.faceSize === faceSize)
    ) {
      return existing;
    }
    const mipCount = Math.max(2, Math.round(Math.log2(faceSize)) - 1);
    const formatCode =
      host.rgba16floatRenderable === false
        ? TEXTURE_FORMAT_RGBA8_UNORM
        : TEXTURE_FORMAT_RGBA16_FLOAT;
    const sameSize = existing?.faceSize === faceSize;
    let cubeTextureId =
      existing?.srcTextureId !== undefined && sameSize ? existing.textureId : undefined;
    let pf2dTextureId =
      existing?.srcTextureId !== undefined && sameSize ? existing.prefilter2dTextureId : undefined;
    if (cubeTextureId === undefined) {
      const cubeRes = assets.createTexture({
        width: faceSize,
        height: faceSize,
        format: formatCode,
        usage: GPU_TEX_USAGE_PMREM_ATLAS,
        mipLevelCount: mipCount,
        arrayLayerCount: 6,
        textureBindingViewDimension: 'cube',
        label: `ecs.env-gen-pmrem.${key}`,
      });
      if (!cubeRes.ok) return existing;
      cubeTextureId = cubeRes.value;
      const ext = pmremExtent(Math.max(64, Math.min(512, faceSize)));
      const pfRes = assets.createTexture({
        width: ext.width,
        height: ext.height,
        format: formatCode,
        usage: GPU_TEX_USAGE_PMREM_ATLAS,
        label: `ecs.env-gen-pmrem-2d.${key}`,
      });
      pf2dTextureId = pfRes.ok ? pfRes.value : undefined;
      if (existing !== undefined) {
        assets.destroyTexture(existing.textureId);
        if (existing.prefilter2dTextureId !== undefined) {
          assets.destroyTexture(existing.prefilter2dTextureId);
        }
      }
    }
    this.generatedBakeRunner.enqueue({
      key,
      srcTextureId: resolved.textureId,
      srcWidth: resolved.width,
      srcHeight: resolved.height,
      cubeTextureId,
      prefilter2dTextureId: pf2dTextureId,
      faceSize,
      mipCount,
    });
    const entry: CachedEnvCube = {
      revision: resolved.revision,
      textureId: cubeTextureId,
      prefilter2dTextureId: pf2dTextureId,
      skySh: undefined,
      mipCount,
      faceSize,
      srcTextureId: resolved.textureId,
    };
    this.cubes.set(key, entry);
    return entry;
  }

  private uploadPrefilter2dAtlas(
    assets: KernelAssetApi & KernelOwnedAssetApi,
    host: EcsEnvFeatureHostAdapter,
    cubeTextureId: TextureId,
    pmrem: { readonly data: Uint8Array; readonly faceSize: number; readonly mipCount: number },
    key: number,
  ): TextureId | undefined {
    const pf2dBaseSize = Math.max(64, Math.min(512, pmrem.faceSize));
    const gpuAtlasId = this.buildGpuPrefilter2dAtlas(
      assets,
      host,
      cubeTextureId,
      pf2dBaseSize,
      key,
    );
    if (gpuAtlasId !== undefined) return gpuAtlasId;
    const cpuAtlas = buildCpuCubeUvPrefilter2d(pmrem.data, pmrem.faceSize, pmrem.mipCount);
    const pf2dRes = assets.createTexture(
      {
        width: cpuAtlas.width,
        height: cpuAtlas.height,
        format: TEXTURE_FORMAT_RGBA16_FLOAT,
        usage: GPU_TEX_USAGE_SAMPLE_COPY_DST,
        label: `ecs.env-pmrem-2d.${key}`,
      },
      cpuAtlas.prefilter2dBytes,
    );
    return pf2dRes.ok ? pf2dRes.value : undefined;
  }

  private destroyCachedEnvCube(
    assets: KernelOwnedAssetApi,
    entry: CachedEnvCube | undefined,
  ): void {
    if (entry === undefined) return;
    assets.destroyTexture(entry.textureId);
    if (entry.prefilter2dTextureId !== undefined) {
      assets.destroyTexture(entry.prefilter2dTextureId);
    }
  }

  private ensureEquirectCube(
    registry: AssetRegistryLike,
    assets: KernelAssetApi & KernelOwnedAssetApi,
    host: EcsEnvFeatureHostAdapter,
    handle: AssetHandle,
    revision = registry.revision(handle),
    requestedFaceSize?: number | undefined,
    reuseAnyFaceSize = false,
  ): CachedEnvCube | undefined {
    const key = Number(handle);
    if (key <= 0 || !revision.ok) return undefined;
    const existing = this.cubes.get(key);
    const eq = readEquirectAsset(registry, handle);
    if (eq === undefined) {
      return (
        this.ensureGeneratedEquirectCube(
          registry,
          assets,
          host,
          handle,
          requestedFaceSize,
          reuseAnyFaceSize,
        ) ?? existing
      );
    }
    const isFloat = eq.format === 'rgba16float' || eq.format === 'rgba32float';
    const faceSize = requestedFaceSize ?? (isFloat ? 128 : 64);
    const matchesExisting =
      existing !== undefined &&
      existing.srcTextureId === undefined &&
      existing.revision === revision.value &&
      (reuseAnyFaceSize || existing.faceSize === faceSize);
    if (matchesExisting) return existing;
    const srcRgb = decodeEquirectPixelsRgb32f(eq);
    const iblPmrem = host.getIblPmrem?.();
    if (srcRgb === undefined || iblPmrem === undefined) return existing;

    const baseCube = projectEquirectToCubemapRgb32f(srcRgb, eq.width, eq.height, faceSize);
    const pmrem = iblPmrem.prefilterEnvironmentCubemapRgb32f(baseCube, faceSize);
    if (host.kernel !== undefined && host.rgba16floatRenderable !== false) {
      alignCubemapSpecularMipsToProgressivePmrem(
        baseCube,
        faceSize,
        pmrem.data,
        pmrem.faceSize,
        pmrem.mipCount,
      );
    }
    const texRes = assets.createTexture(
      {
        width: pmrem.faceSize,
        height: pmrem.faceSize,
        format: TEXTURE_FORMAT_RGBA16_FLOAT,
        usage: GPU_TEX_USAGE_SAMPLE_COPY_DST,
        mipLevelCount: pmrem.mipCount,
        arrayLayerCount: 6,
        textureBindingViewDimension: 'cube',
        label: `ecs.env-pmrem.${key}`,
      },
      pmrem.data,
    );
    if (!texRes.ok) return existing;
    const skySh = computeSkyShFromPmremCube(pmrem.data, pmrem.faceSize, pmrem.mipCount);
    const pf2dTextureId = this.uploadPrefilter2dAtlas(assets, host, texRes.value, pmrem, key);
    this.destroyCachedEnvCube(assets, existing);
    const entry: CachedEnvCube = {
      revision: revision.value,
      textureId: texRes.value,
      prefilter2dTextureId: pf2dTextureId,
      skySh,
      mipCount: pmrem.mipCount,
      faceSize: pmrem.faceSize,
    };
    this.cubes.set(key, entry);
    return entry;
  }

  dispose(assets: KernelAssetApi & KernelOwnedAssetApi, host?: EcsEnvFeatureHostAdapter): void {
    this.generatedBakeRunner.dispose(assets, host);
    this.gpuPmremRunner?.dispose();
    this.gpuPmremRunner = undefined;
    this.releaseCubes(assets);
    this.registry = undefined;
  }
  private releaseCubes(assets: KernelAssetApi & KernelOwnedAssetApi) {
    for (const entry of this.cubes.values()) {
      assets.destroyTexture(entry.textureId);
      if (entry.prefilter2dTextureId !== undefined) {
        assets.destroyTexture(entry.prefilter2dTextureId);
      }
    }
    this.cubes.clear();
  }
}

export { KernelEnvSync as EcsEnvSync };
