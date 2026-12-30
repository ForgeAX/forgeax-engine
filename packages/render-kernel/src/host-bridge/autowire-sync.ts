import { atmosphereLightLuminance } from '@forgeax/engine-shader/kernel-frame';
import { kelvinToLinearRgb } from '@forgeax/engine-types';
import type {
  AtmosphereSkyKernelFeatureHandle,
  AtmosphereSkyKernelFeatureOptions,
  AutoExposureKernelFeatureHandle,
  AutoExposureKernelFeatureOptions,
  DynamicGiKernelFeatureHandle,
  DynamicGiKernelFeatureOptions,
  FroxelVolumetricFogFeatureHandle,
  FroxelVolumetricFogFeatureOptions,
  FroxelVolumetricLightFunctionBindings,
  FroxelVolumetricLightKind,
  FroxelVolumetricMediumInput,
  FroxelVolumetricPunctualLight,
  GtaoKernelFeatureHandle,
  GtaoKernelFeatureOptions,
  KernelError,
  KernelStandardFrameInput,
  LightShaftBloomKernelFeatureHandle,
  LightShaftBloomKernelFeatureOptions,
  LightShaftOcclusionKernelFeatureHandle,
  LightShaftOcclusionKernelFeatureOptions,
  Result,
  SmaaKernelFeatureHandle,
  SmaaKernelFeatureOptions,
  SsrKernelFeatureHandle,
  SsrKernelFeatureOptions,
  TaaKernelFeatureHandle,
  TaaKernelFeatureOptions,
  TemporalUpscalerKernelFeatureHandle,
  TemporalUpscalerKernelFeatureOptions,
  TextureId,
} from '../core-index.js';
import {
  ANTIALIAS_MSAA,
  ANTIALIAS_MSAA_FXAA,
  ANTIALIAS_NONE,
  ANTIALIAS_SMAA,
  cameraTemporalUpscalerPreset,
  type LightShaftsInvalidParameterError,
  resolveCameraAntialias,
  SSAO_DEFAULT_BIAS,
  SSAO_DEFAULT_INTENSITY,
  SSAO_DEFAULT_QUALITY,
  SSAO_DEFAULT_RADIUS,
  VolumetricFogSamplingValue,
} from './contracts/index.js';
import type { EcsDynamicGiAutowireConfig } from './contracts/standard-profile.js';
import { type LightShaftFrameContext, LightShaftSync, type ShaftHost } from './light-shaft-sync.js';
import {
  buildAtmosphereSkyParams,
  resolveDirectionalDirection,
  writeKernelPoseMatrixAt,
} from './scene-helpers.js';

export type KernelAmbientOcclusionInput = Readonly<Record<'radius' | 'intensity', number>> & {
  readonly enabled?: boolean | undefined;
} & Partial<Record<'bias' | 'power' | 'fadeDistance' | 'fadeRadius' | 'quality', number>>;

export interface KernelAutowireHostAdapter<TWorld = unknown> {
  readonly supportsCompute?: boolean;
  readonly outputFormat?: string | undefined;
  enableAtmosphereSky(
    o?: AtmosphereSkyKernelFeatureOptions,
  ): Result<AtmosphereSkyKernelFeatureHandle, KernelError>;
  enableAutoExposure?(
    o?: AutoExposureKernelFeatureOptions,
  ): Result<AutoExposureKernelFeatureHandle, KernelError>;
  enableGtao(o?: GtaoKernelFeatureOptions): Result<GtaoKernelFeatureHandle, KernelError>;
  enableSsr(o?: SsrKernelFeatureOptions): Result<SsrKernelFeatureHandle, KernelError>;
  enableSmaa?(o?: SmaaKernelFeatureOptions): Result<SmaaKernelFeatureHandle, KernelError>;
  enableTaa(o?: TaaKernelFeatureOptions): Result<TaaKernelFeatureHandle, KernelError>;
  enableTemporalUpscaler?(
    o?: Omit<TemporalUpscalerKernelFeatureOptions, 'historyPool'>,
  ): Result<TemporalUpscalerKernelFeatureHandle, KernelError>;
  enableVolumetricFog(
    o?: FroxelVolumetricFogFeatureOptions,
  ): Result<FroxelVolumetricFogFeatureHandle, KernelError>;
  enableLightShaftOcclusion?(
    o?: LightShaftOcclusionKernelFeatureOptions,
  ): Result<LightShaftOcclusionKernelFeatureHandle, KernelError>;
  enableLightShaftBloom?(
    o?: LightShaftBloomKernelFeatureOptions,
  ): Result<LightShaftBloomKernelFeatureHandle, KernelError>;
  enableDynamicGi?(
    o?: Omit<DynamicGiKernelFeatureOptions, 'historyPool'>,
  ): Result<DynamicGiKernelFeatureHandle, KernelError>;
  setPreOpaqueAoConfig?(cfg: KernelAmbientOcclusionInput | undefined): void;
  setFeatureEnabled(name: string, enabled: boolean): boolean;
  invalidateFeatureGraph?(): void;
  setInAutowireSync?(active: boolean): void;
  releaseRetiredCameraHistory?(viewKey: string): void;
  resolveVolumeTextureId?(world: TWorld, handle: number): TextureId | undefined;
}

export interface AutowireWorldRead {
  getFieldValue(entity: unknown, component: unknown, fieldName: string): number | undefined;
  getArrayLength(entity: unknown, component: unknown, fieldName: string): number | undefined;
  getArrayElement(
    entity: unknown,
    component: unknown,
    fieldName: string,
    index: number,
  ): number | undefined;
  copyArray(
    entity: unknown,
    component: unknown,
    fieldName: string,
    target: Float32Array,
  ): number | undefined;
}

export interface KernelAutowireComponents {
  readonly AmbientOcclusion: unknown;
  readonly Atmosphere: { readonly name: string };
  readonly Camera: unknown;
  readonly DirectionalLight: unknown;
  readonly PointLight: unknown;
  readonly SpotLight: unknown;
  readonly Skylight: unknown;
  readonly ScreenSpaceReflection: unknown;
  readonly VolumetricFog: { readonly name: string };
  readonly Transform: unknown;
  readonly GlobalTransform: unknown;
  readonly antialiasTaa: number;
  readonly antialiasTemporalUpscaler: number;
  readonly antialiasSmaa?: number | undefined;
  readonly exposureAuto: number;
  readonly aoInherit: number;
  readonly getActiveCameraEntity: (world: unknown) => unknown;
  readonly onLightShaftError: (world: unknown, error: LightShaftsInvalidParameterError) => void;
  readonly getWorldRead?: ((world: unknown) => AutowireWorldRead | undefined) | undefined;
}

interface WorldRowLike {
  readonly entity: unknown;
  get(comp: unknown): Record<string, unknown>;
}

interface WorldLike {
  readonly components: { resolve(name: string): unknown };
  readonly assets?: {
    readonly read?: (h: unknown) => { readonly ok: boolean; readonly value?: unknown };
  };
  get(
    entity: unknown,
    comp: unknown,
  ): { readonly ok: boolean; readonly value: Record<string, unknown> };
  query(spec: { readonly read: readonly unknown[] }): {
    readonly ok: boolean;
    readonly value: { forEach(cb: (row: WorldRowLike) => void): void };
  };
}

const TAA_DEFAULT_BLEND = 0.85;
const TEMPORAL_UPSCALER_DEFAULT_BLEND = 0.9;
const TEMPORAL_UPSCALER_VARIANCE_GAMMA = 1.35;

interface SunSnapshot {
  readonly entityKey: number;
  readonly castShadow: boolean;
  readonly shadowFilter: number;
  readonly rawDir: readonly [number, number, number];
  readonly towardSun: readonly [number, number, number];
  readonly color: readonly [number, number, number];
  readonly intensity: number;
}

interface VolumeLightEntityKeys {
  readonly primaryEntityKey: number;
  readonly pointEntityKey: number;
  readonly spotEntityKey: number;
}

interface ResolvedVolumeLight extends VolumeLightEntityKeys {
  readonly lightKind: FroxelVolumetricLightKind;
  readonly lightPosition: readonly [number, number, number];
  readonly lightDirection: readonly [number, number, number];
  readonly lightColor: readonly [number, number, number];
  readonly lightIntensity: number;
  readonly lightRange: number;
  readonly lightDecay: number;
  readonly lightOuterCos: number;
  readonly lightInnerCos: number;
  readonly castShadow?: boolean | undefined;
  readonly pointLight?: FroxelVolumetricPunctualLight | undefined;
  readonly spotLight?: FroxelVolumetricPunctualLight | undefined;
}

const NULL_ENTITY_HANDLE = 0xffff_ffff;

function clampNum(v: unknown, min: number, max: number, fallback: number): number {
  return typeof v === 'number' && Number.isFinite(v) ? Math.max(min, Math.min(max, v)) : fallback;
}

function readVec3Clamped(
  arr: ArrayLike<number> | undefined,
  d0: number,
  d1: number,
  d2: number,
  min = 0,
): readonly [number, number, number] {
  const x = arr?.[0];
  const y = arr?.[1];
  const z = arr?.[2];
  return [
    typeof x === 'number' && Number.isFinite(x) ? Math.max(min, x) : d0,
    typeof y === 'number' && Number.isFinite(y) ? Math.max(min, y) : d1,
    typeof z === 'number' && Number.isFinite(z) ? Math.max(min, z) : d2,
  ];
}

function hasRows(q: { forEach(fn: () => void): void }): boolean {
  let any = false;
  q.forEach(() => {
    any = true;
  });
  return any;
}

function isIdentityMat4(out: Float32Array): boolean {
  return (
    out[0] === 1 &&
    out[5] === 1 &&
    out[10] === 1 &&
    out[15] === 1 &&
    out[12] === 0 &&
    out[13] === 0 &&
    out[14] === 0 &&
    out[1] === 0 &&
    out[2] === 0 &&
    out[4] === 0 &&
    out[6] === 0 &&
    out[8] === 0 &&
    out[9] === 0 &&
    out[3] === 0 &&
    out[7] === 0 &&
    out[11] === 0
  );
}

function writeEntityPoseMatrixNarrow(
  read: AutowireWorldRead,
  comps: KernelAutowireComponents,
  entity: unknown,
  out: Float32Array,
): boolean {
  const hasTr = read.getArrayLength(entity, comps.Transform, 'pos') !== undefined;
  if (hasTr) {
    const px = read.getArrayElement(entity, comps.Transform, 'pos', 0) ?? 0;
    const py = read.getArrayElement(entity, comps.Transform, 'pos', 1) ?? 0;
    const pz = read.getArrayElement(entity, comps.Transform, 'pos', 2) ?? 0;
    const x = read.getArrayElement(entity, comps.Transform, 'quat', 0) ?? 0;
    const y = read.getArrayElement(entity, comps.Transform, 'quat', 1) ?? 0;
    const z = read.getArrayElement(entity, comps.Transform, 'quat', 2) ?? 0;
    const w = read.getArrayElement(entity, comps.Transform, 'quat', 3) ?? 1;
    const sx = read.getArrayElement(entity, comps.Transform, 'scale', 0) ?? 1;
    const sy = read.getArrayElement(entity, comps.Transform, 'scale', 1) ?? 1;
    const sz = read.getArrayElement(entity, comps.Transform, 'scale', 2) ?? 1;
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
    out[12] = px;
    out[13] = py;
    out[14] = pz;
    out[15] = 1;
    if (!isIdentityMat4(out)) return true;
  }
  if (read.copyArray(entity, comps.GlobalTransform, 'world', out) === 16) return true;
  if (hasTr) return true;
  return false;
}

function readNarrowVec3Clamped(
  read: AutowireWorldRead,
  entity: unknown,
  comp: unknown,
  field: string,
  d0: number,
  d1: number,
  d2: number,
  min = 0,
): readonly [number, number, number] {
  if (read.getArrayLength(entity, comp, field) === undefined) return [d0, d1, d2];
  const x = read.getArrayElement(entity, comp, field, 0);
  const y = read.getArrayElement(entity, comp, field, 1);
  const z = read.getArrayElement(entity, comp, field, 2);
  return [
    typeof x === 'number' && Number.isFinite(x) ? Math.max(min, x) : d0,
    typeof y === 'number' && Number.isFinite(y) ? Math.max(min, y) : d1,
    typeof z === 'number' && Number.isFinite(z) ? Math.max(min, z) : d2,
  ];
}

function resolveDirectionalDirNarrow(
  read: AutowireWorldRead,
  comps: KernelAutowireComponents,
  entity: unknown,
  comp: unknown,
): readonly [number, number, number] {
  if (read.getArrayLength(entity, comp, 'direction') !== undefined) {
    const dx = read.getArrayElement(entity, comp, 'direction', 0) ?? 0;
    const dy = read.getArrayElement(entity, comp, 'direction', 1) ?? 0;
    const dz = read.getArrayElement(entity, comp, 'direction', 2) ?? 0;
    const dl = Math.hypot(dx, dy, dz);
    if (dl > 1e-6) return [dx / dl, dy / dl, dz / dl];
  }
  const worldMat = writeEntityPoseMatrixNarrow(read, comps, entity, dirWorldMatScratch)
    ? dirWorldMatScratch
    : undefined;
  return resolveDirectionalDirection(undefined, worldMat);
}

function resolveLightColorNarrow(
  read: AutowireWorldRead,
  entity: unknown,
  comp: unknown,
): readonly [number, number, number] {
  const base = readNarrowVec3Clamped(read, entity, comp, 'color', 1, 1, 1, 0);
  if (read.getFieldValue(entity, comp, 'useTemperature') !== 1) return base;
  const rawTemp = read.getFieldValue(entity, comp, 'temperature');
  const kelvin = typeof rawTemp === 'number' && Number.isFinite(rawTemp) ? rawTemp : 6500;
  const k = kelvinToLinearRgb(kelvin);
  return [base[0] * k[0], base[1] * k[1], base[2] * k[2]];
}

function readEntityWorldPos(
  world: WorldLike,
  comps: KernelAutowireComponents,
  entity: unknown,
  scratch: Float32Array,
  read?: AutowireWorldRead,
): readonly [number, number, number] {
  if (read !== undefined) {
    if (!writeEntityPoseMatrixNarrow(read, comps, entity, scratch)) return [0, 0, 0];
    return [scratch[12] ?? 0, scratch[13] ?? 0, scratch[14] ?? 0];
  }
  const gt = world.get(entity, comps.GlobalTransform);
  const tr = world.get(entity, comps.Transform);
  writeKernelPoseMatrixAt(
    (gt.ok ? gt.value : undefined) as never,
    (tr.ok ? tr.value : undefined) as never,
    scratch,
    0,
  );
  return [scratch[12] ?? 0, scratch[13] ?? 0, scratch[14] ?? 0];
}

function resolveVolumeLightColor(
  color: ArrayLike<number> | undefined,
  useTemperature: unknown,
  temperature: unknown,
): readonly [number, number, number] {
  const base = readVec3Clamped(color, 1, 1, 1, 0);
  if (useTemperature !== true) return base;
  const kelvin =
    typeof temperature === 'number' && Number.isFinite(temperature) ? temperature : 6500;
  const k = kelvinToLinearRgb(kelvin);
  return [base[0] * k[0], base[1] * k[1], base[2] * k[2]];
}

const dirWorldMatScratch = new Float32Array(16);

function resolveEntityWorldMatrixIfPresent(
  world: WorldLike,
  comps: KernelAutowireComponents,
  entity: unknown,
  scratch: Float32Array,
): Float32Array | undefined {
  const gt = world.get(entity, comps.GlobalTransform);
  const tr = world.get(entity, comps.Transform);
  if (!gt.ok && !tr.ok) return undefined;
  writeKernelPoseMatrixAt(
    (gt.ok ? gt.value : undefined) as never,
    (tr.ok ? tr.value : undefined) as never,
    scratch,
    0,
  );
  return scratch;
}

function readSun(
  world: WorldLike,
  comps: KernelAutowireComponents,
  read?: AutowireWorldRead,
): SunSnapshot | undefined {
  const q = world.query({ read: [comps.DirectionalLight] });
  if (!q.ok) return undefined;
  let out: SunSnapshot | undefined;
  let brightness = -1;
  q.value.forEach((lr) => {
    if (read !== undefined) {
      if (
        read.getFieldValue(lr.entity, comps.DirectionalLight, 'atmosphereSunLight') === 0 ||
        (read.getFieldValue(lr.entity, comps.DirectionalLight, 'atmosphereSunLightIndex') ?? 0) !==
          0
      )
        return;
      const color = resolveLightColorNarrow(read, lr.entity, comps.DirectionalLight);
      const rawInt = read.getFieldValue(lr.entity, comps.DirectionalLight, 'intensity');
      const intensity =
        typeof rawInt === 'number' && Number.isFinite(rawInt) ? Math.max(0, rawInt) : 1;
      const value = atmosphereLightLuminance(color, intensity);
      if (value <= brightness) return;
      brightness = value;
      const castShadow = read.getFieldValue(lr.entity, comps.DirectionalLight, 'castShadow') === 1;
      const rawDir = resolveDirectionalDirNarrow(read, comps, lr.entity, comps.DirectionalLight);
      const [dx, dy, dz] = [-rawDir[0], -rawDir[1], -rawDir[2]];
      const l = Math.hypot(dx, dy, dz) || 1;
      const sf = read.getFieldValue(lr.entity, comps.DirectionalLight, 'shadowFilter');
      out = {
        entityKey: Number(lr.entity),
        castShadow,
        shadowFilter: typeof sf === 'number' ? Math.round(sf) : 0,
        rawDir,
        towardSun: [dx / l, dy / l, dz / l],
        color,
        intensity,
      };
      return;
    }
    const dl = lr.get(comps.DirectionalLight) as {
      readonly direction: ArrayLike<number>;
      readonly color: ArrayLike<number>;
      readonly useTemperature?: boolean;
      readonly temperature?: number;
      readonly intensity: number;
      readonly castShadow?: boolean;
      readonly shadowFilter?: number;
      readonly atmosphereSunLight?: boolean;
      readonly atmosphereSunLightIndex?: number;
    };
    if (dl.atmosphereSunLight === false || (dl.atmosphereSunLightIndex ?? 0) !== 0) return;
    const color = resolveVolumeLightColor(dl.color, dl.useTemperature, dl.temperature);
    const intensity = Number.isFinite(dl.intensity) ? Math.max(0, dl.intensity) : 1;
    const value = atmosphereLightLuminance(color, intensity);
    if (value <= brightness) return;
    brightness = value;
    const worldMat = resolveEntityWorldMatrixIfPresent(world, comps, lr.entity, dirWorldMatScratch);
    const rawDir = resolveDirectionalDirection(dl.direction, worldMat);
    const [dx, dy, dz] = [-rawDir[0], -rawDir[1], -rawDir[2]];
    const l = Math.hypot(dx, dy, dz) || 1;
    out = {
      entityKey: Number(lr.entity),
      castShadow: dl.castShadow === true,
      shadowFilter: typeof dl.shadowFilter === 'number' ? Math.round(dl.shadowFilter) : 0,
      rawDir,
      towardSun: [dx / l, dy / l, dz / l],
      color,
      intensity,
    };
  });
  return out;
}

function resolveSpotForVolume(
  world: WorldLike,
  comps: KernelAutowireComponents,
  entity: unknown,
  scratch: Float32Array,
): ResolvedVolumeLight | undefined {
  const spotRes = world.get(entity, comps.SpotLight);
  if (!spotRes.ok) return undefined;
  const sl = spotRes.value as {
    readonly castShadow?: boolean;
    readonly castVolumetricShadow?: boolean;
    readonly depthBias?: number;
    readonly shadowIntensity?: number;
    readonly pcfKernelSize?: number;
    readonly outerConeDeg: number;
    readonly innerConeDeg: number;
    readonly direction: ArrayLike<number>;
    readonly color: ArrayLike<number>;
    readonly useTemperature?: boolean;
    readonly temperature?: number;
    readonly intensity: number;
    readonly range: number;
    readonly decay: number;
  };
  const outerDeg = Number.isFinite(sl.outerConeDeg) ? sl.outerConeDeg : 45;
  const innerDeg = Number.isFinite(sl.innerConeDeg) ? Math.min(sl.innerConeDeg, outerDeg) : 0;
  const pos = readEntityWorldPos(world, comps, entity, scratch);
  const dir = readVec3Clamped(sl.direction, 0, -1, 0, -1e9);
  const color = resolveVolumeLightColor(sl.color, sl.useTemperature, sl.temperature);
  const intensity = Number.isFinite(sl.intensity) ? Math.max(0, sl.intensity) : 1;
  const range = Number.isFinite(sl.range) && sl.range > 0 ? sl.range : 50;
  const decay = Number.isFinite(sl.decay) ? Math.max(0, sl.decay) : 2;
  const outerCos = Math.cos((outerDeg * Math.PI) / 180);
  const innerCos = Math.cos((innerDeg * Math.PI) / 180);
  const key = Number(entity);
  const shadowed = sl.castShadow === true && sl.castVolumetricShadow === true;
  return {
    castShadow: shadowed,
    lightKind: 'spot',
    primaryEntityKey: key,
    pointEntityKey: -1,
    spotEntityKey: key,
    lightPosition: pos,
    lightDirection: dir,
    lightColor: color,
    lightIntensity: intensity,
    lightRange: range,
    lightDecay: decay,
    lightOuterCos: outerCos,
    lightInnerCos: innerCos,
    spotLight: {
      ...(shadowed
        ? {
            shadowEntity: key,
            shadowBias: sl.depthBias,
            shadowIntensity: sl.shadowIntensity,
            pcfWidth: sl.pcfKernelSize,
          }
        : {}),
      position: pos,
      direction: dir,
      color,
      intensity,
      range,
      decay,
      innerCos,
      outerCos,
    },
  };
}

function resolvePointForVolume(
  world: WorldLike,
  comps: KernelAutowireComponents,
  entity: unknown,
  scratch: Float32Array,
): ResolvedVolumeLight | undefined {
  const ptRes = world.get(entity, comps.PointLight);
  if (!ptRes.ok) return undefined;
  const pl = ptRes.value as {
    readonly castShadow?: boolean;
    readonly castVolumetricShadow?: boolean;
    readonly depthBias?: number;
    readonly shadowIntensity?: number;
    readonly color: ArrayLike<number>;
    readonly useTemperature?: boolean;
    readonly temperature?: number;
    readonly intensity: number;
    readonly range: number;
    readonly decay: number;
  };
  const pos = readEntityWorldPos(world, comps, entity, scratch);
  const color = resolveVolumeLightColor(pl.color, pl.useTemperature, pl.temperature);
  const intensity = Number.isFinite(pl.intensity) ? Math.max(0, pl.intensity) : 1;
  const range = Number.isFinite(pl.range) && pl.range > 0 ? pl.range : 50;
  const decay = Number.isFinite(pl.decay) ? Math.max(0, pl.decay) : 2;
  const key = Number(entity);
  const shadowed = pl.castShadow === true && pl.castVolumetricShadow === true;
  return {
    castShadow: shadowed,
    lightKind: 'point',
    primaryEntityKey: key,
    pointEntityKey: key,
    spotEntityKey: -1,
    lightPosition: pos,
    lightDirection: [0, -1, 0],
    lightColor: color,
    lightIntensity: intensity,
    lightRange: range,
    lightDecay: decay,
    lightOuterCos: 0,
    lightInnerCos: 1,
    pointLight: {
      ...(shadowed
        ? {
            shadowEntity: key,
            shadowBias: pl.depthBias,
            shadowIntensity: pl.shadowIntensity,
          }
        : {}),
      position: pos,
      color,
      intensity,
      range,
      decay,
    },
  };
}

function resolveDirForVolume(
  world: WorldLike,
  comps: KernelAutowireComponents,
  entity: unknown,
  scratch: Float32Array,
): ResolvedVolumeLight | undefined {
  const dirRes = world.get(entity, comps.DirectionalLight);
  if (!dirRes.ok) return undefined;
  const dl = dirRes.value as {
    readonly direction: ArrayLike<number>;
    readonly color: ArrayLike<number>;
    readonly useTemperature?: boolean;
    readonly temperature?: number;
    readonly intensity: number;
    readonly castShadow?: boolean;
  };
  const key = Number(entity);
  const worldMat = resolveEntityWorldMatrixIfPresent(world, comps, entity, scratch);
  return {
    lightKind: 'directional',
    primaryEntityKey: key,
    pointEntityKey: -1,
    spotEntityKey: -1,
    lightPosition: [0, 0, 0],
    lightDirection: resolveDirectionalDirection(dl.direction, worldMat),
    lightColor: resolveVolumeLightColor(dl.color, dl.useTemperature, dl.temperature),
    lightIntensity: Number.isFinite(dl.intensity) ? Math.max(0, dl.intensity) : 1,
    lightRange: 1e6,
    lightDecay: 0,
    lightOuterCos: 0,
    lightInnerCos: 1,
    castShadow: dl.castShadow === true,
  };
}

function resolveLightForVolume(
  world: WorldLike,
  comps: KernelAutowireComponents,
  lightEntity: unknown,
  spotEntity: unknown,
  sun: SunSnapshot | undefined,
  scratch: Float32Array,
): ResolvedVolumeLight {
  const hasSpot =
    spotEntity != null && Number(spotEntity) !== NULL_ENTITY_HANDLE && Number(spotEntity) > 0;
  const hasLight =
    lightEntity != null && Number(lightEntity) !== NULL_ENTITY_HANDLE && Number(lightEntity) > 0;
  const resolvedSpot = hasSpot
    ? resolveSpotForVolume(world, comps, spotEntity, scratch)
    : undefined;
  const resolvedPoint = hasLight
    ? resolvePointForVolume(world, comps, lightEntity, scratch)
    : undefined;
  if (resolvedPoint && resolvedSpot) {
    return {
      ...resolvedSpot,
      lightKind: 'point-spot',
      primaryEntityKey: resolvedPoint.pointEntityKey,
      pointEntityKey: resolvedPoint.pointEntityKey,
      spotEntityKey: resolvedSpot.spotEntityKey,
      pointLight: resolvedPoint.pointLight,
      spotLight: resolvedSpot.spotLight,
    };
  }
  if (resolvedSpot) return resolvedSpot;
  if (hasLight) {
    const chosen =
      resolveDirForVolume(world, comps, lightEntity, scratch) ??
      resolveSpotForVolume(world, comps, lightEntity, scratch) ??
      resolvedPoint;
    if (chosen) return chosen;
  }
  return {
    lightKind: 'directional',
    primaryEntityKey: sun ? sun.entityKey : -1,
    pointEntityKey: -1,
    spotEntityKey: -1,
    lightPosition: [0, 0, 0],
    lightDirection: sun?.rawDir ?? [0, -1, 0],
    lightColor: sun?.color ?? [1, 0.98, 0.95],
    lightIntensity: sun ? sun.intensity : 1,
    lightRange: 1e6,
    lightDecay: 0,
    lightOuterCos: 0,
    lightInnerCos: 1,
    castShadow: sun?.castShadow ?? false,
  };
}

function readVolumeDensityAssetMeta(
  world: WorldLike,
  densityHandle: number,
  sampling: number,
): { readonly scale: number; readonly logicalDepth: number } {
  if (sampling === VolumetricFogSamplingValue.uniform || !(densityHandle > 0)) {
    return { scale: 1, logicalDepth: 64 };
  }
  const readFn = world.assets?.read;
  if (typeof readFn !== 'function') return { scale: 1, logicalDepth: 64 };
  const readRes = readFn.call(world.assets, densityHandle);
  if (!readRes.ok || !readRes.value || typeof readRes.value !== 'object') {
    return { scale: 1, logicalDepth: 64 };
  }
  const asset = readRes.value as {
    readonly kind?: unknown;
    readonly shape?: {
      readonly viewDimension?: unknown;
      readonly extent?: { readonly depth?: number };
    };
    readonly data?: ArrayLike<number> | undefined;
  };
  const rawDepth = asset.shape?.viewDimension === '3d' ? asset.shape.extent?.depth : undefined;
  const logicalDepth =
    typeof rawDepth === 'number' && Number.isFinite(rawDepth) && rawDepth >= 4
      ? Math.trunc(rawDepth)
      : 64;
  if (asset.kind !== 'texture' || !asset.data?.length) return { scale: 1, logicalDepth };
  const data = asset.data;
  const isFloat = data instanceof Float32Array;
  const stride = data.length > 4096 ? Math.max(1, Math.floor(data.length / 256)) : 1;
  let sum = 0;
  let samples = 0;
  for (let i = 0; i < data.length; i += stride) {
    const raw = Math.max(0, data[i] ?? 0);
    sum += isFloat ? raw : raw / 255;
    samples += 1;
  }
  return { scale: samples > 0 ? sum / samples : 1, logicalDepth };
}

function normalizeVolumeSampling(s: number): 0 | 1 | 2 | 3 {
  if (
    s === VolumetricFogSamplingValue.density ||
    s === VolumetricFogSamplingValue.densityAlbedo ||
    s === VolumetricFogSamplingValue.uniform
  ) {
    return s;
  }
  return VolumetricFogSamplingValue.noise;
}

function hasValidBounds3(
  min: ArrayLike<number> | undefined,
  max: ArrayLike<number> | undefined,
): boolean {
  if (!min || !max) return false;
  for (let i = 0; i < 3; i++) {
    const [lo, hi] = [min[i], max[i]];
    if (
      typeof lo !== 'number' ||
      typeof hi !== 'number' ||
      !Number.isFinite(lo) ||
      !Number.isFinite(hi) ||
      hi <= lo
    ) {
      return false;
    }
  }
  return true;
}

const MAX_SCENE_LOCAL_VOLUME_LIGHTS = 32;

function collectSceneLocalLightsForVolume(
  world: WorldLike,
  comps: KernelAutowireComponents,
  scratch: Float32Array,
): FroxelVolumetricPunctualLight[] {
  const candidates: FroxelVolumetricPunctualLight[] = [];
  const ptQ = world.query({ read: [comps.PointLight] });
  if (ptQ.ok) {
    ptQ.value.forEach((row) => {
      const resolved = resolvePointForVolume(world, comps, row.entity, scratch);
      if (resolved?.pointLight && resolved.pointLight.intensity > 0) {
        candidates.push({ kind: 'point', ...resolved.pointLight });
      }
    });
  }
  const spQ = world.query({ read: [comps.SpotLight] });
  if (spQ.ok) {
    spQ.value.forEach((row) => {
      const resolved = resolveSpotForVolume(world, comps, row.entity, scratch);
      if (resolved?.spotLight && resolved.spotLight.intensity > 0) {
        candidates.push({ kind: 'spot', ...resolved.spotLight });
      }
    });
  }
  if (candidates.length <= MAX_SCENE_LOCAL_VOLUME_LIGHTS) return candidates;
  candidates.sort((a, b) => b.intensity - a.intensity);
  return candidates.slice(0, MAX_SCENE_LOCAL_VOLUME_LIGHTS);
}

function isValidVolumeEntityRef(ref: unknown): boolean {
  return ref != null && Number(ref) !== NULL_ENTITY_HANDLE && Number(ref) > 0;
}

function buildVolumetricMediumBounds(
  min: ArrayLike<number> | undefined,
  max: ArrayLike<number> | undefined,
):
  | {
      readonly boundsMin: readonly [number, number, number];
      readonly boundsMax: readonly [number, number, number];
    }
  | undefined {
  if (!hasValidBounds3(min, max)) return undefined;
  return {
    boundsMin: [min?.[0] ?? 0, min?.[1] ?? 0, min?.[2] ?? 0] as const,
    boundsMax: [max?.[0] ?? 1, max?.[1] ?? 1, max?.[2] ?? 1] as const,
  };
}

interface RawVolumetricFogRow {
  readonly light?: unknown;
  readonly spotLight?: unknown;
  readonly density?: unknown;
  readonly generatedDensity?: unknown;
  readonly sampling?: unknown;
  readonly heightFalloff?: unknown;
  readonly baseHeight?: unknown;
  readonly boundsMin?: ArrayLike<number>;
  readonly boundsMax?: ArrayLike<number>;
  readonly extinction?: ArrayLike<number>;
  readonly albedo?: ArrayLike<number>;
  readonly emission?: ArrayLike<number>;
  readonly anisotropy?: unknown;
  readonly maxDistance?: unknown;
}

function buildSingleVolumetricMedium<TWorld>(
  rawWorld: TWorld,
  world: WorldLike,
  host: KernelAutowireHostAdapter<TWorld>,
  sourceEntity: number,
  v: RawVolumetricFogRow,
  resolved: ResolvedVolumeLight,
  localLights: readonly FroxelVolumetricPunctualLight[] | undefined,
): FroxelVolumetricMediumInput {
  const rawExt = readVec3Clamped(v.extinction, 0.04, 0.04, 0.04, 0);
  const genH = Number(v.generatedDensity ?? 0);
  const densityHandle = genH > 0 ? genH : Number(v.density ?? 0);
  const samp = normalizeVolumeSampling(Number(v.sampling ?? 0));
  const densityTextureId =
    samp === VolumetricFogSamplingValue.uniform || densityHandle <= 0
      ? undefined
      : host.resolveVolumeTextureId?.(rawWorld, densityHandle);
  const meta = readVolumeDensityAssetMeta(world, densityHandle, samp);
  const scale = densityTextureId !== undefined ? 1 : meta.scale;
  const bounds = buildVolumetricMediumBounds(v.boundsMin, v.boundsMax);
  return {
    ...(bounds ?? {}),
    ...(bounds === undefined && samp === VolumetricFogSamplingValue.uniform
      ? {
          globalFogEntity: sourceEntity,
          heightFalloff: clampNum(v.heightFalloff, 0, Infinity, 0),
          baseHeight: clampNum(v.baseHeight, -Infinity, Infinity, 0),
        }
      : {}),
    extinction: [rawExt[0] * scale, rawExt[1] * scale, rawExt[2] * scale],
    albedo: readVec3Clamped(v.albedo, 0.85, 0.85, 0.85, 0),
    emission: readVec3Clamped(v.emission, 0, 0, 0, 0),
    anisotropy: clampNum(v.anisotropy, -0.95, 0.95, 0),
    maxDistance: clampNum(v.maxDistance, 0.5, 10_000, 100),
    ...(densityTextureId === undefined ? {} : { densityTextureId }),
    densityLogicalDepth: meta.logicalDepth,
    samplingMode: densityTextureId !== undefined ? samp : 3,
    primaryLightUnits: 'photometric',
    lightKind: resolved.lightKind,
    lightPosition: resolved.lightPosition,
    lightDirection: resolved.lightDirection,
    lightColor: resolved.lightColor,
    lightIntensity: resolved.lightIntensity,
    lightRange: resolved.lightRange,
    lightDecay: resolved.lightDecay,
    lightOuterCos: resolved.lightOuterCos,
    lightInnerCos: resolved.lightInnerCos,
    castShadow: resolved.castShadow,
    ...(resolved.pointLight === undefined ? {} : { pointLight: resolved.pointLight }),
    ...(resolved.spotLight === undefined ? {} : { spotLight: resolved.spotLight }),
    ...(localLights === undefined ? {} : { localLights }),
  };
}

function extractVolumetricMediaFromWorld<TWorld>(
  rawWorld: TWorld,
  world: WorldLike,
  comps: KernelAutowireComponents,
  host: KernelAutowireHostAdapter<TWorld>,
  sun: SunSnapshot | undefined,
  scratch: Float32Array,
): {
  readonly media: FroxelVolumetricMediumInput[];
  readonly entities: VolumeLightEntityKeys[];
} {
  const vfC = world.components.resolve(comps.VolumetricFog.name) ?? comps.VolumetricFog;
  const fogQ = world.query({ read: [vfC] });
  if (!fogQ.ok) return { media: [], entities: [] };
  const media: FroxelVolumetricMediumInput[] = [];
  const entities: VolumeLightEntityKeys[] = [];
  let cachedLocalLights: FroxelVolumetricPunctualLight[] | undefined;
  fogQ.value.forEach((row) => {
    if (media.length >= 11) return;
    const v = row.get(vfC) as RawVolumetricFogRow;
    const hasExplicitLight = isValidVolumeEntityRef(v.light) || isValidVolumeEntityRef(v.spotLight);
    if (!hasExplicitLight && cachedLocalLights === undefined) {
      cachedLocalLights = collectSceneLocalLightsForVolume(world, comps, scratch);
    }
    const localLights =
      !hasExplicitLight && cachedLocalLights?.length ? cachedLocalLights : undefined;
    const resolved = resolveLightForVolume(world, comps, v.light, v.spotLight, sun, scratch);
    media.push(
      buildSingleVolumetricMedium(
        rawWorld,
        world,
        host,
        Number(row.entity),
        v,
        resolved,
        localLights,
      ),
    );
    entities.push({
      primaryEntityKey: resolved.primaryEntityKey,
      pointEntityKey: resolved.pointEntityKey,
      spotEntityKey: resolved.spotEntityKey,
    });
  });
  return { media, entities };
}

function numOr(v: number | undefined, fallback: number): number {
  return v ?? fallback;
}

function buildAtmosphereSignature(
  sun: SunSnapshot | undefined,
  a: {
    readonly mieAnisotropy: number;
    readonly planetRadius: number;
    readonly atmosphereHeight: number;
    readonly rayleighScattering?: readonly [number, number, number];
    readonly rayleighScaleHeight: number;
    readonly mieScattering: number;
    readonly mieAbsorption: number;
    readonly mieScaleHeight: number;
    readonly absorption?: readonly [number, number, number];
    readonly absorptionPeakHeight: number;
    readonly absorptionHalfWidth: number;
    readonly multipleScattering: number;
    readonly transmittanceMinLightElevationDegrees?: number;
    readonly aerialPerspectiveDistanceScale: number;
    readonly aerialPerspectiveStartDepth?: number;
    readonly aerialPerspectiveQuality?: 'rgb' | 'fast';
    readonly fastAerialDepth?: 4 | 8 | 16;
    readonly skyViewSampleCountMin?: number;
    readonly skyViewSampleCountMax?: number;
    readonly transmittanceSmallFormat?: boolean;
    readonly sampleCountMaxPerSlice?: number;
    readonly skyAtmosphereAffectsHeightFog?: boolean;
    readonly heightFogContribution?: number;
    readonly skyLuminanceFactor?: readonly [number, number, number];
    readonly groundColor?: readonly [number, number, number];
  },
): string {
  const rs = a.rayleighScattering;
  const ab = a.absorption;
  const gc = a.groundColor;
  const slf = a.skyLuminanceFactor;
  return JSON.stringify([
    sun ? 1 : 0,
    numOr(sun?.entityKey, 0),
    sun?.castShadow ? 1 : 0,
    numOr(sun?.shadowFilter, 0),
    numOr(sun?.rawDir[0], 0),
    numOr(sun?.rawDir[1], 0),
    numOr(sun?.rawDir[2], 0),
    numOr(sun?.towardSun[0], 0),
    numOr(sun?.towardSun[1], 0),
    numOr(sun?.towardSun[2], 0),
    numOr(sun?.color[0], 0),
    numOr(sun?.color[1], 0),
    numOr(sun?.color[2], 0),
    numOr(sun?.intensity, 0),
    a.mieAnisotropy,
    a.planetRadius,
    a.atmosphereHeight,
    numOr(rs?.[0], 0),
    numOr(rs?.[1], 0),
    numOr(rs?.[2], 0),
    a.rayleighScaleHeight,
    a.mieScattering,
    a.mieAbsorption,
    a.mieScaleHeight,
    numOr(ab?.[0], 0),
    numOr(ab?.[1], 0),
    numOr(ab?.[2], 0),
    a.absorptionPeakHeight,
    a.absorptionHalfWidth,
    a.multipleScattering,
    numOr(a.transmittanceMinLightElevationDegrees, -90),
    a.aerialPerspectiveDistanceScale,
    numOr(a.aerialPerspectiveStartDepth, 100),
    a.aerialPerspectiveQuality ?? 'rgb',
    numOr(a.fastAerialDepth, 16),
    numOr(a.skyViewSampleCountMin, 4),
    numOr(a.skyViewSampleCountMax, 32),
    a.transmittanceSmallFormat ? 1 : 0,
    numOr(a.sampleCountMaxPerSlice, 2),
    a.skyAtmosphereAffectsHeightFog === false ? 0 : 1,
    numOr(a.heightFogContribution, 1),
    numOr(slf?.[0], 1),
    numOr(slf?.[1], 1),
    numOr(slf?.[2], 1),
    numOr(gc?.[0], 0),
    numOr(gc?.[1], 0),
    numOr(gc?.[2], 0),
  ]);
}

function readNarrowVec3(
  read: AutowireWorldRead,
  entity: unknown,
  comp: unknown,
  field: string,
  x: number,
  y: number,
  z: number,
): readonly [number, number, number] {
  return read.getArrayLength(entity, comp, field) !== undefined
    ? [
        read.getArrayElement(entity, comp, field, 0) ?? x,
        read.getArrayElement(entity, comp, field, 1) ?? y,
        read.getArrayElement(entity, comp, field, 2) ?? z,
      ]
    : [x, y, z];
}

function readAtmosphereSnapshotNarrow(read: AutowireWorldRead, entity: unknown, comp: unknown) {
  return {
    planetRadius: read.getFieldValue(entity, comp, 'planetRadius'),
    atmosphereHeight: read.getFieldValue(entity, comp, 'atmosphereHeight'),
    rayleighScattering: readNarrowVec3(
      read,
      entity,
      comp,
      'rayleighScattering',
      5.802e-6,
      13.558e-6,
      33.1e-6,
    ),
    rayleighScaleHeight: read.getFieldValue(entity, comp, 'rayleighScaleHeight'),
    mieScattering: read.getFieldValue(entity, comp, 'mieScattering'),
    mieAbsorption: read.getFieldValue(entity, comp, 'mieAbsorption'),
    mieScaleHeight: read.getFieldValue(entity, comp, 'mieScaleHeight'),
    mieAnisotropy: read.getFieldValue(entity, comp, 'mieAnisotropy'),
    absorption: readNarrowVec3(read, entity, comp, 'absorption', 0.65e-6, 1.881e-6, 0.085e-6),
    absorptionPeakHeight: read.getFieldValue(entity, comp, 'absorptionPeakHeight'),
    absorptionHalfWidth: read.getFieldValue(entity, comp, 'absorptionHalfWidth'),
    groundAlbedo: readNarrowVec3(read, entity, comp, 'groundAlbedo', 0.4, 0.4, 0.4),
    multipleScattering: read.getFieldValue(entity, comp, 'multipleScattering'),
    transmittanceMinLightElevationDegrees: read.getFieldValue(
      entity,
      comp,
      'transmittanceMinLightElevationDegrees',
    ),
    skyLuminanceFactor: readNarrowVec3(read, entity, comp, 'skyLuminanceFactor', 1, 1, 1),
    heightFogContribution: read.getFieldValue(entity, comp, 'heightFogContribution'),
    skyViewSampleCountMin: read.getFieldValue(entity, comp, 'skyViewSampleCountMin'),
    skyViewSampleCountMax: read.getFieldValue(entity, comp, 'skyViewSampleCountMax'),
    rayMarchSampleCountMin: read.getFieldValue(entity, comp, 'rayMarchSampleCountMin'),
    rayMarchSampleCountMax: read.getFieldValue(entity, comp, 'rayMarchSampleCountMax'),
    rayMarchDistanceToMaxSamplesMeters: read.getFieldValue(
      entity,
      comp,
      'rayMarchDistanceToMaxSamplesMeters',
    ),
    transmittanceSmallFormat: read.getFieldValue(entity, comp, 'transmittanceSmallFormat') === 1,
    aerialPerspectiveDepth: read.getFieldValue(entity, comp, 'aerialPerspectiveDepth'),
    aerialPerspectiveStart: read.getFieldValue(entity, comp, 'aerialPerspectiveStart'),
    aerialPerspectiveDistanceScale: read.getFieldValue(
      entity,
      comp,
      'aerialPerspectiveDistanceScale',
    ),
  };
}

function assignOptionalAoClamp(
  target: Record<string, unknown>,
  key: string,
  raw: unknown,
  inh: number,
  min: number,
  max: number,
  fallback: number,
): void {
  if (raw !== inh && raw !== undefined) target[key] = clampNum(raw, min, max, fallback);
}

function buildAoConfigFromRow(
  r: WorldRowLike,
  aoComp: unknown,
  inh: number,
  read?: AutowireWorldRead,
): KernelAmbientOcclusionInput | undefined {
  if (read !== undefined) {
    if (read.getFieldValue(r.entity, aoComp, 'enabled') === 0) return undefined;
    const radiusRaw = read.getFieldValue(r.entity, aoComp, 'radius');
    const intensityRaw = read.getFieldValue(r.entity, aoComp, 'intensity');
    const built: Record<string, unknown> = {
      enabled: true,
      radius:
        radiusRaw === inh
          ? SSAO_DEFAULT_RADIUS
          : clampNum(radiusRaw, 0.05, 32, SSAO_DEFAULT_RADIUS),
      intensity:
        intensityRaw === inh
          ? SSAO_DEFAULT_INTENSITY
          : clampNum(intensityRaw, 0, 1, SSAO_DEFAULT_INTENSITY),
    };
    assignOptionalAoClamp(
      built,
      'bias',
      read.getFieldValue(r.entity, aoComp, 'bias'),
      inh,
      0,
      100,
      SSAO_DEFAULT_BIAS,
    );
    assignOptionalAoClamp(
      built,
      'power',
      read.getFieldValue(r.entity, aoComp, 'power'),
      inh,
      0.1,
      100,
      2,
    );
    assignOptionalAoClamp(
      built,
      'fadeDistance',
      read.getFieldValue(r.entity, aoComp, 'fadeDistance'),
      inh,
      0.01,
      10_000,
      80,
    );
    assignOptionalAoClamp(
      built,
      'fadeRadius',
      read.getFieldValue(r.entity, aoComp, 'fadeRadius'),
      inh,
      0.01,
      10_000,
      50,
    );
    assignOptionalAoClamp(
      built,
      'quality',
      read.getFieldValue(r.entity, aoComp, 'quality'),
      inh,
      0,
      100,
      SSAO_DEFAULT_QUALITY,
    );
    return built as KernelAmbientOcclusionInput;
  }
  const ao = r.get(aoComp) as Record<string, unknown>;
  if (ao.enabled === false) return undefined;
  const built: Record<string, unknown> = {
    enabled: true,
    radius:
      ao.radius === inh ? SSAO_DEFAULT_RADIUS : clampNum(ao.radius, 0.05, 32, SSAO_DEFAULT_RADIUS),
    intensity:
      ao.intensity === inh
        ? SSAO_DEFAULT_INTENSITY
        : clampNum(ao.intensity, 0, 1, SSAO_DEFAULT_INTENSITY),
  };
  assignOptionalAoClamp(built, 'bias', ao.bias, inh, 0, 100, SSAO_DEFAULT_BIAS);
  assignOptionalAoClamp(built, 'power', ao.power, inh, 0.1, 100, 2);
  assignOptionalAoClamp(built, 'fadeDistance', ao.fadeDistance, inh, 0.01, 10_000, 80);
  assignOptionalAoClamp(built, 'fadeRadius', ao.fadeRadius, inh, 0.01, 10_000, 50);
  assignOptionalAoClamp(built, 'quality', ao.quality, inh, 0, 100, SSAO_DEFAULT_QUALITY);
  return built as KernelAmbientOcclusionInput;
}

function readCameraNumericField(
  r: WorldRowLike,
  camComp: unknown,
  read: AutowireWorldRead | undefined,
  raw: Record<string, unknown> | undefined,
  field: string,
): number {
  const val = read !== undefined ? read.getFieldValue(r.entity, camComp, field) : raw?.[field];
  return typeof val === 'number' ? val : 0;
}

function readCameraRowPost(
  r: WorldRowLike,
  camComp: unknown,
  read: AutowireWorldRead | undefined,
  raw: Record<string, unknown> | undefined,
): boolean {
  return read !== undefined
    ? read.getFieldValue(r.entity, camComp, 'postProcessing') !== 0
    : raw?.postProcessing !== false;
}

function isCameraSelectionNeeded(
  isExact: boolean,
  chosenKey: number | null,
  camSel: unknown,
  entity: unknown,
  nonTargetKey: number | null,
  offscreenKey: number | null,
): boolean {
  if (isExact) return true;
  if (chosenKey !== null) return false;
  if (camSel !== undefined && entity !== camSel) return false;
  return nonTargetKey === null || offscreenKey === null;
}

function finalizeCameraSelection(
  chosenKey: number | null,
  chosenPost: boolean,
  chosenAa: number,
  chosenExp: number,
  chosenTemporalUpscalerQuality: number | undefined,
  nonTargetKey: number | null,
  nonTargetPost: boolean,
  nonTargetAa: number,
  nonTargetExp: number,
  nonTargetTemporalUpscalerQuality: number | undefined,
  offscreenKey: number | null,
  offscreenPost: boolean,
  offscreenAa: number,
  offscreenExp: number,
  offscreenTemporalUpscalerQuality: number | undefined,
  defaultAntialias?: number,
): {
  readonly aa: number;
  readonly expMode: number;
  readonly temporalUpscalerQuality?: number | undefined;
  readonly resolvedCamKey: number | null;
} {
  if (chosenKey !== null) {
    return {
      aa: chosenPost ? resolveCameraAntialias(chosenAa, defaultAntialias) : ANTIALIAS_NONE,
      expMode: chosenExp,
      temporalUpscalerQuality: chosenTemporalUpscalerQuality,
      resolvedCamKey: chosenKey,
    };
  }
  if (nonTargetKey !== null) {
    return {
      aa: nonTargetPost ? resolveCameraAntialias(nonTargetAa, defaultAntialias) : ANTIALIAS_NONE,
      expMode: nonTargetExp,
      temporalUpscalerQuality: nonTargetTemporalUpscalerQuality,
      resolvedCamKey: nonTargetKey,
    };
  }
  if (offscreenKey !== null) {
    return {
      aa: offscreenPost ? resolveCameraAntialias(offscreenAa, defaultAntialias) : ANTIALIAS_NONE,
      expMode: offscreenExp,
      temporalUpscalerQuality: offscreenTemporalUpscalerQuality,
      resolvedCamKey: offscreenKey,
    };
  }
  return { aa: 0, expMode: 0, resolvedCamKey: null };
}

export class KernelAutowireSync<TWorld = unknown> {
  private dynamicGiCfg: EcsDynamicGiAutowireConfig | undefined;
  private readonly comps: KernelAutowireComponents;
  private readonly scratch = new Float32Array(16);
  private h: {
    dynamicGi?: DynamicGiKernelFeatureHandle | undefined;
    atmo?: AtmosphereSkyKernelFeatureHandle | undefined;
    fog?: FroxelVolumetricFogFeatureHandle | undefined;
    fogEnabled?: boolean | undefined;
    ssr?: SsrKernelFeatureHandle | undefined;
    smaa?: SmaaKernelFeatureHandle | undefined;
    smaaEnabled?: boolean | undefined;
    temporalUpscaler?: TemporalUpscalerKernelFeatureHandle | undefined;
    temporalUpscalerEnabled?: boolean | undefined;
    taa?: TaaKernelFeatureHandle | undefined;
    taaEnabled?: boolean | undefined;
    taaBlend?: number | undefined;
    ae?: AutoExposureKernelFeatureHandle | undefined;
    aeEnabled?: boolean;
    aeHalf?: boolean | undefined;
  } = {};
  private pcssActive = false;
  private primarySunEntity: number | undefined;
  private readonly shafts = new LightShaftSync();
  private msaaSampleCount: 1 | 4 = 1;
  private readonly seenCameraKeysByWorld = new WeakMap<object, Set<number>>();
  private volMedia: FroxelVolumetricMediumInput[] = [];
  private volEntities: VolumeLightEntityKeys[] = [];
  private aoInput: KernelAmbientOcclusionInput | undefined;
  private aerialInput: KernelStandardFrameInput['atmosphereAerial'] | undefined;
  private skyIblSig: string | undefined;
  private atmoEnabled: boolean | undefined;
  private atmoAerialEnabled: boolean | undefined;
  private aerialQuality: 'rgb' | 'fast';
  private aerialSamples = 2;
  private atmosphereLightsFog = true;
  private readonly defaultAerialQuality: 'rgb' | 'fast';
  private dynamicGiDiag: {
    requestedMode: 'dynamic-gi' | 'off';
    effectiveMode: 'dynamic-gi' | 'off';
    fallbackReason: string | null;
    active: boolean;
    error?: string | undefined;
  } = {
    requestedMode: 'off',
    effectiveMode: 'off',
    fallbackReason: 'disabled-by-config',
    active: false,
  };

  constructor(
    comps: KernelAutowireComponents,
    cfg?: EcsDynamicGiAutowireConfig,
    defaultAerialQuality: 'rgb' | 'fast' = 'rgb',
  ) {
    this.comps = comps;
    this.dynamicGiCfg = cfg;
    this.defaultAerialQuality = defaultAerialQuality;
    this.aerialQuality = defaultAerialQuality;
  }

  setAtmosphereAerialQuality(
    q: 'rgb' | 'fast' | undefined,
    sampleCountMaxPerSlice = 2,
    skyAtmosphereAffectsHeightFog = true,
  ): void {
    this.atmosphereLightsFog = skyAtmosphereAffectsHeightFog;
    this.aerialSamples = sampleCountMaxPerSlice;
    this.aerialQuality = q ?? this.defaultAerialQuality;
    this.h.atmo?.setParams?.({
      aerialPerspectiveQuality: this.aerialQuality,
      sampleCountMaxPerSlice: this.aerialSamples,
      skyAtmosphereAffectsHeightFog: this.atmosphereLightsFog,
    });
  }
  getAtmosphereAerialQuality(): 'rgb' | 'fast' {
    return this.aerialQuality;
  }
  setDynamicGiConfig = (cfg: EcsDynamicGiAutowireConfig | undefined) => {
    this.dynamicGiCfg = cfg;
  };
  getAmbientOcclusionInput = () => this.aoInput;
  getDynamicGiDiagnostics = () => this.dynamicGiDiag;
  getAtmosphereAerialInput = () => this.aerialInput;
  getVolumetricFogHandle = () => this.h.fog;
  getSubsystemsAutowireFlags = () => ({
    pcssActive: this.pcssActive,
    lightShaftsActive: this.shafts.active,
    msaaSampleCount: this.msaaSampleCount,
  });
  getAtmosphereIblSignature(): string | undefined {
    return this.skyIblSig;
  }
  resetTemporalHistory(): void {
    this.h.temporalUpscaler?.resetHistory();
    this.h.taa?.resetHistory?.();
    this.h.fog?.resetHistory?.();
  }

  syncVolumetricRuntime(
    host: KernelAutowireHostAdapter<TWorld>,
    width: number,
    height: number,
    lfBindings?: FroxelVolumetricLightFunctionBindings & {
      indexForEntity(entityKey: number): number;
    },
  ): void {
    const handle = this.h.fog;
    if (!handle) return;
    let recompile = handle.configureExtent(width, height);
    if (lfBindings !== undefined) {
      handle.setLightFunctionAtlas(lfBindings);
      if (this.volMedia.length > 0 && this.volEntities.length === this.volMedia.length) {
        const patched = this.volMedia.map((m, i) => {
          const e = this.volEntities[i];
          const pIdx =
            e && e.primaryEntityKey >= 0 ? lfBindings.indexForEntity(e.primaryEntityKey) : 0;
          const ptIdx =
            e && e.pointEntityKey >= 0 ? lfBindings.indexForEntity(e.pointEntityKey) : 0;
          const spIdx = e && e.spotEntityKey >= 0 ? lfBindings.indexForEntity(e.spotEntityKey) : 0;
          return {
            ...m,
            lightFunctionIndex: pIdx,
            ...(m.pointLight ? { pointLight: { ...m.pointLight, lightFunctionIndex: ptIdx } } : {}),
            ...(m.spotLight ? { spotLight: { ...m.spotLight, lightFunctionIndex: spIdx } } : {}),
          };
        });
        if (handle.setMedia(patched)) recompile = true;
      }
    }
    if (recompile && this.h.fogEnabled) {
      host.setFeatureEnabled(handle.featureName, false);
      host.setFeatureEnabled(handle.featureName, true);
    }
  }

  private syncDynamicGiAutowire(host: KernelAutowireHostAdapter<TWorld>): void {
    if (this.dynamicGiCfg === undefined || !host.enableDynamicGi) return;
    if (
      this.dynamicGiCfg === false ||
      (typeof this.dynamicGiCfg === 'object' && this.dynamicGiCfg.enabled === false)
    ) {
      if (this.h.dynamicGi) host.setFeatureEnabled(this.h.dynamicGi.feature.name, false);
      this.dynamicGiDiag = {
        requestedMode: 'off',
        effectiveMode: 'off',
        fallbackReason: 'disabled-by-config',
        active: false,
      };
      return;
    }
    if (!this.h.dynamicGi) {
      const r = host.enableDynamicGi(
        typeof this.dynamicGiCfg === 'object' ? this.dynamicGiCfg : {},
      );
      if (r.ok) {
        this.h.dynamicGi = r.value;
      } else {
        const msg = r.error.message ?? String(r.error);
        const reason =
          (r.error as { readonly detail?: string }).detail ??
          (msg.includes('native-tlas-unavailable')
            ? 'native-tlas-unavailable'
            : 'feature-init-failed');
        this.dynamicGiDiag = {
          requestedMode: 'dynamic-gi',
          effectiveMode: 'off',
          fallbackReason: reason,
          active: false,
          error: `${msg} (${reason})`,
        };
      }
    }
    if (this.h.dynamicGi) {
      host.setFeatureEnabled(this.h.dynamicGi.feature.name, true);
      this.dynamicGiDiag = {
        requestedMode: 'dynamic-gi',
        effectiveMode: 'dynamic-gi',
        fallbackReason: null,
        active: true,
      };
    }
  }

  private syncAtmoAndAo(
    world: WorldLike,
    host: KernelAutowireHostAdapter<TWorld>,
    isComp: boolean,
    sun: SunSnapshot | undefined,
    opts?: { readonly [P in 'disablePrepassEffects' | 'disableSsr' | 'disableGtao']?: boolean },
    read?: AutowireWorldRead,
  ): void {
    const atmoC = world.components.resolve(this.comps.Atmosphere.name) ?? this.comps.Atmosphere;
    const atmoQ = world.query({ read: [atmoC] });
    this.aerialInput = undefined;
    this.skyIblSig = undefined;
    let hasAtmo = false;
    let wantAerial = false;
    if (atmoQ?.ok) {
      atmoQ.value.forEach((row) => {
        if (hasAtmo) return;
        hasAtmo = true;
        const a =
          read !== undefined
            ? readAtmosphereSnapshotNarrow(read, row.entity, atmoC)
            : row.get(atmoC);
        wantAerial = true;
        const built = buildAtmosphereSkyParams(a as never, sun);
        const atmoOpts = built.atmoOpts as {
          -readonly [K in keyof typeof built.atmoOpts]: (typeof built.atmoOpts)[K];
        };
        atmoOpts.sunIntensity = sun?.intensity ?? 0;
        atmoOpts.aerialPerspectiveQuality = this.aerialQuality;
        atmoOpts.sampleCountMaxPerSlice = this.aerialSamples;
        atmoOpts.skyAtmosphereAffectsHeightFog = this.atmosphereLightsFog;
        if (!this.h.atmo) {
          const r = host.enableAtmosphereSky(atmoOpts);
          if (r.ok) this.h.atmo = r.value;
        } else this.h.atmo.setParams?.(atmoOpts);
        if (built.aerialInput) {
          const aerial = built.aerialInput as {
            -readonly [K in keyof NonNullable<typeof built.aerialInput>]: NonNullable<
              typeof built.aerialInput
            >[K];
          };
          aerial.fastMode = this.aerialQuality === 'fast';
          aerial.skyAtmosphereAffectsHeightFog = this.atmosphereLightsFog;
          this.aerialInput = aerial;
        } else {
          this.aerialInput = undefined;
        }
        this.skyIblSig = buildAtmosphereSignature(sun, atmoOpts as never);
      });
    }
    if (this.h.atmo && this.atmoEnabled !== hasAtmo) {
      host.setFeatureEnabled('kernel.atmosphere-sky', hasAtmo);
      this.atmoEnabled = hasAtmo;
    }
    if (this.h.atmo && this.atmoAerialEnabled !== wantAerial) {
      host.setFeatureEnabled('kernel.atmosphere-sky.aerial', wantAerial);
      host.invalidateFeatureGraph?.();
      this.atmoAerialEnabled = wantAerial;
    }
    this.syncAoInput(world, host, isComp, opts, read);
  }

  private syncAoInput(
    world: WorldLike,
    host: KernelAutowireHostAdapter<TWorld>,
    isComp: boolean,
    opts?: { readonly [P in 'disablePrepassEffects' | 'disableSsr' | 'disableGtao']?: boolean },
    read?: AutowireWorldRead,
  ): void {
    const aoQ =
      isComp || opts?.disablePrepassEffects || opts?.disableGtao
        ? undefined
        : world.query({ read: [this.comps.AmbientOcclusion] });
    let nextAo: KernelAmbientOcclusionInput | undefined;
    const inh = this.comps.aoInherit;
    const aoComp = this.comps.AmbientOcclusion;
    if (aoQ?.ok) {
      aoQ.value.forEach((r) => {
        if (!nextAo) nextAo = buildAoConfigFromRow(r, aoComp, inh, read);
      });
    }
    this.aoInput = nextAo;
    if (host.setPreOpaqueAoConfig) host.setPreOpaqueAoConfig(nextAo);
    else if (nextAo) {
      const r = host.enableGtao({ radius: nextAo.radius, intensity: nextAo.intensity });
      if (r.ok) host.setFeatureEnabled('kernel.gtao', true);
    } else host.setFeatureEnabled('kernel.gtao', false);
  }

  private applyVolumetricFog(
    rawWorld: TWorld,
    world: WorldLike,
    host: KernelAutowireHostAdapter<TWorld>,
    isComp: boolean,
    sun: SunSnapshot | undefined,
  ): void {
    const extracted =
      isComp || host.supportsCompute === false
        ? { media: [], entities: [] }
        : extractVolumetricMediaFromWorld(rawWorld, world, this.comps, host, sun, this.scratch);
    this.volMedia = extracted.media;
    this.volEntities = extracted.entities;
    const want = this.volMedia.length > 0;
    if (want && !this.h.fog) {
      const r = host.enableVolumetricFog({
        name: 'kernel.volumetric-fog',
        stage: 'after-transparent',
        enabled: true,
        initialMedia: this.volMedia,
      });
      if (r.ok) {
        this.h.fog = r.value;
        this.h.fog.setMedia(this.volMedia);
        host.setFeatureEnabled(this.h.fog.featureName, true);
        this.h.fogEnabled = true;
      }
      return;
    }
    if (this.h.fog) {
      const topoChanged = this.h.fog.setMedia(want ? this.volMedia : []);
      if (Boolean(this.h.fogEnabled) !== want) {
        host.setFeatureEnabled(this.h.fog.featureName, want);
        this.h.fogEnabled = want;
      } else if (topoChanged && want) {
        host.setFeatureEnabled(this.h.fog.featureName, false);
        host.setFeatureEnabled(this.h.fog.featureName, true);
      }
    }
  }

  private syncSsr(
    world: WorldLike,
    host: KernelAutowireHostAdapter<TWorld>,
    isComp: boolean,
    opts?: { readonly [P in 'disablePrepassEffects' | 'disableSsr' | 'disableGtao']?: boolean },
  ): void {
    if (isComp || opts?.disablePrepassEffects || opts?.disableSsr) {
      if (this.h.ssr) host.setFeatureEnabled('kernel.ssr', false);
      return;
    }
    const ssrQ = world.query({ read: [this.comps.ScreenSpaceReflection] });
    if (ssrQ.ok && hasRows(ssrQ.value)) {
      if (!this.h.ssr) {
        const r = host.enableSsr({});
        if (r.ok) this.h.ssr = r.value;
      }
      if (this.h.ssr) host.setFeatureEnabled('kernel.ssr', true);
    } else if (this.h.ssr) host.setFeatureEnabled('kernel.ssr', false);
  }

  detachLightShaftFeature(name: string): void {
    this.shafts.detach(name);
  }

  syncLightShafts(world: TWorld, host: ShaftHost, ctx: LightShaftFrameContext): void {
    host.setInAutowireSync?.(true);
    try {
      const error = this.shafts.sync(
        host,
        {
          fullAtmosphereActive: this.atmoEnabled === true && this.atmoAerialEnabled === true,
          volumetricFogActive: this.h.fogEnabled === true,
          autoExposureActive: this.h.aeEnabled === true,
          ...ctx,
        },
        this.primarySunEntity,
      );
      if (error) this.comps.onLightShaftError(world, error);
    } finally {
      host.setInAutowireSync?.(false);
    }
  }

  private reconcileSeenCameraKeys(
    rawWorld: TWorld,
    host: KernelAutowireHostAdapter<TWorld>,
    prev: Set<number> | undefined,
    matchedPrevCount: number,
    seenCount: number,
    nextLive: Set<number> | undefined,
    seenKeysIfRebuild: number[] | undefined,
  ): void {
    const liveSet =
      nextLive ??
      (prev !== undefined && matchedPrevCount === prev.size && seenCount === prev.size
        ? prev
        : new Set<number>(seenKeysIfRebuild));
    if (liveSet === prev) return;
    if (prev !== undefined) {
      for (const oldKey of prev) {
        if (!liveSet.has(oldKey)) {
          const vk = `camera:${oldKey}`;
          if (host.releaseRetiredCameraHistory) host.releaseRetiredCameraHistory(vk);
          else this.h.temporalUpscaler?.releaseHistory(vk);
        }
      }
    }
    this.seenCameraKeysByWorld.set(rawWorld as object, liveSet);
  }

  private readCameraSelectionAndPrune(
    rawWorld: TWorld,
    world: WorldLike,
    host: KernelAutowireHostAdapter<TWorld>,
    isComp: boolean,
    camSel?: unknown,
    defaultAntialias?: number,
    read?: AutowireWorldRead,
  ): {
    readonly aa: number;
    readonly expMode: number;
    readonly temporalUpscalerQuality?: number | undefined;
    readonly resolvedCamKey: number | null;
  } {
    if (isComp) return { aa: 0, expMode: 0, resolvedCamKey: null };
    const camQ = world.query({ read: [this.comps.Camera] });
    if (!camQ.ok) return { aa: 0, expMode: 0, resolvedCamKey: null };
    const trackRetired = typeof rawWorld === 'object' && rawWorld !== null;
    const prev = trackRetired ? this.seenCameraKeysByWorld.get(rawWorld) : undefined;
    const prevSize = prev?.size ?? 0;
    let matchedPrevCount = 0;
    let firstMatchedKey: number | undefined;
    let seenCount = 0;
    let nextLive: Set<number> | undefined;
    const seenKeysIfRebuild: number[] | undefined =
      trackRetired && prevSize > 1 ? ([] as number[]) : undefined;
    const camComp = this.comps.Camera;
    const targetEnt = camSel !== undefined ? camSel : this.comps.getActiveCameraEntity(rawWorld);
    const targetKey = targetEnt !== undefined ? Number(targetEnt) : undefined;
    let chosenKey: number | null = null;
    let chosenPost = true;
    let chosenAa = 0;
    let chosenExp = 0;
    let chosenTemporalUpscalerQuality: number | undefined;
    let nonTargetKey: number | null = null;
    let nonTargetPost = true;
    let nonTargetAa = 0;
    let nonTargetExp = 0;
    let nonTargetTemporalUpscalerQuality: number | undefined;
    let offscreenKey: number | null = null;
    let offscreenPost = true;
    let offscreenAa = 0;
    let offscreenExp = 0;
    let offscreenTemporalUpscalerQuality: number | undefined;

    camQ.value.forEach((r) => {
      const entityKey = Number(r.entity);
      seenCount += 1;
      if (trackRetired) {
        if (nextLive === undefined && prev !== undefined && prev.has(entityKey)) {
          matchedPrevCount += 1;
          if (seenKeysIfRebuild !== undefined) seenKeysIfRebuild.push(entityKey);
          else firstMatchedKey = entityKey;
        } else {
          if (nextLive === undefined) {
            nextLive = new Set<number>(seenKeysIfRebuild);
            if (firstMatchedKey !== undefined) nextLive.add(firstMatchedKey);
          }
          nextLive.add(entityKey);
        }
      }
      const isExact = targetKey !== undefined && entityKey === targetKey;
      if (
        !isCameraSelectionNeeded(isExact, chosenKey, camSel, r.entity, nonTargetKey, offscreenKey)
      ) {
        return;
      }
      const raw = read === undefined ? r.get(camComp) : undefined;
      const post = readCameraRowPost(r, camComp, read, raw);
      const aa = readCameraNumericField(r, camComp, read, raw, 'antialias');
      const expMode = readCameraNumericField(r, camComp, read, raw, 'exposureMode');
      const temporalUpscalerQuality =
        read !== undefined
          ? read.getFieldValue(r.entity, camComp, 'temporalUpscalerQuality')
          : (raw as { readonly temporalUpscalerQuality?: number } | undefined)
              ?.temporalUpscalerQuality;
      const target = readCameraNumericField(r, camComp, read, raw, 'target');
      if (isExact) {
        chosenKey = entityKey;
        chosenPost = post;
        chosenAa = aa;
        chosenExp = expMode;
        chosenTemporalUpscalerQuality = temporalUpscalerQuality;
      } else if (camSel === undefined && target !== 0) {
        if (offscreenKey === null) {
          offscreenKey = entityKey;
          offscreenPost = post;
          offscreenAa = aa;
          offscreenExp = expMode;
          offscreenTemporalUpscalerQuality = temporalUpscalerQuality;
        }
      } else if (nonTargetKey === null) {
        nonTargetKey = entityKey;
        nonTargetPost = post;
        nonTargetAa = aa;
        nonTargetExp = expMode;
        nonTargetTemporalUpscalerQuality = temporalUpscalerQuality;
      }
    });

    if (trackRetired) {
      this.reconcileSeenCameraKeys(
        rawWorld,
        host,
        prev,
        matchedPrevCount,
        seenCount,
        nextLive,
        seenKeysIfRebuild,
      );
    }
    return finalizeCameraSelection(
      chosenKey,
      chosenPost,
      chosenAa,
      chosenExp,
      chosenTemporalUpscalerQuality,
      nonTargetKey,
      nonTargetPost,
      nonTargetAa,
      nonTargetExp,
      nonTargetTemporalUpscalerQuality,
      offscreenKey,
      offscreenPost,
      offscreenAa,
      offscreenExp,
      offscreenTemporalUpscalerQuality,
      defaultAntialias,
    );
  }

  private applyTemporalUpscalerAutowire(
    host: KernelAutowireHostAdapter<TWorld>,
    aa: number,
    isComp: boolean,
    camSel: unknown,
    resolvedCamKey: number | null,
  ): boolean {
    const enTemporalUpscaler = host.enableTemporalUpscaler;
    const reqTemporalUpscaler =
      aa === this.comps.antialiasTemporalUpscaler && typeof enTemporalUpscaler === 'function';
    if (reqTemporalUpscaler && !this.h.temporalUpscaler && enTemporalUpscaler) {
      const r = enTemporalUpscaler.call(host, { varianceGamma: TEMPORAL_UPSCALER_VARIANCE_GAMMA });
      if (r.ok) {
        this.h.temporalUpscaler = r.value;
        this.h.temporalUpscalerEnabled = true;
        host.setFeatureEnabled('kernel.temporalUpscaler', true);
      }
    } else if (
      this.h.temporalUpscaler &&
      Boolean(this.h.temporalUpscalerEnabled) !== reqTemporalUpscaler
    ) {
      if (reqTemporalUpscaler && camSel === undefined && resolvedCamKey === null)
        this.h.temporalUpscaler.resetHistory();
      host.setFeatureEnabled('kernel.temporalUpscaler', reqTemporalUpscaler);
      this.h.temporalUpscalerEnabled = reqTemporalUpscaler;
    }
    const actualTemporalUpscaler = reqTemporalUpscaler && Boolean(this.h.temporalUpscaler);
    if (!actualTemporalUpscaler && this.h.temporalUpscaler && !isComp) {
      const entityKey = camSel !== undefined ? Number(camSel) : resolvedCamKey;
      this.h.temporalUpscaler.releaseHistory(
        entityKey !== null ? `camera:${entityKey}` : 'default',
      );
    }
    return actualTemporalUpscaler;
  }

  private applyTaaAutowire(
    host: KernelAutowireHostAdapter<TWorld>,
    aa: number,
    actualTemporalUpscaler: boolean,
    camSel: unknown,
  ): void {
    const isTemporalUpscalerFallback =
      aa === this.comps.antialiasTemporalUpscaler && !actualTemporalUpscaler;
    const wantTaa = aa === this.comps.antialiasTaa || isTemporalUpscalerFallback;
    const targetBlend =
      aa === this.comps.antialiasTemporalUpscaler
        ? TEMPORAL_UPSCALER_DEFAULT_BLEND
        : TAA_DEFAULT_BLEND;
    if (wantTaa && !this.h.taa) {
      const r = host.enableTaa({
        blendFactor: targetBlend,
        ...(isTemporalUpscalerFallback
          ? { varianceClipGamma: TEMPORAL_UPSCALER_VARIANCE_GAMMA }
          : {}),
      });
      if (r.ok) {
        this.h.taa = r.value;
        this.h.taaEnabled = true;
        this.h.taaBlend = targetBlend;
        host.setFeatureEnabled('kernel.taa', true);
      }
    } else if (this.h.taa) {
      if (wantTaa && Math.abs((this.h.taaBlend ?? 0) - targetBlend) > 1e-4) {
        this.h.taa.setBlendFactor(targetBlend);
        this.h.taaBlend = targetBlend;
      }
      if (Boolean(this.h.taaEnabled) !== wantTaa) {
        if (wantTaa && camSel === undefined) this.h.taa.resetHistory?.();
        host.setFeatureEnabled('kernel.taa', wantTaa);
        this.h.taaEnabled = wantTaa;
      }
    }
  }

  private applySmaaAutowire(host: KernelAutowireHostAdapter<TWorld>, aa: number): void {
    const smaaCode = this.comps.antialiasSmaa ?? ANTIALIAS_SMAA;
    const enSmaa = host.enableSmaa;
    const wantSmaa = aa === smaaCode && typeof enSmaa === 'function';
    if (wantSmaa && !this.h.smaa && enSmaa) {
      const r = enSmaa.call(host, {});
      if (r.ok) {
        this.h.smaa = r.value;
        this.h.smaaEnabled = true;
        host.setFeatureEnabled(r.value.feature.name, true);
      }
    } else if (this.h.smaa && Boolean(this.h.smaaEnabled) !== wantSmaa) {
      host.setFeatureEnabled(this.h.smaa.feature.name, wantSmaa);
      this.h.smaaEnabled = wantSmaa;
    }
  }

  private syncTemporalAndAe(
    rawWorld: TWorld,
    world: WorldLike,
    host: KernelAutowireHostAdapter<TWorld>,
    isComp: boolean,
    camSel?: unknown,
    defaultAntialias?: number,
    read?: AutowireWorldRead,
  ): void {
    const { aa, expMode, temporalUpscalerQuality, resolvedCamKey } =
      this.readCameraSelectionAndPrune(
        rawWorld,
        world,
        host,
        isComp,
        camSel,
        defaultAntialias,
        read,
      );
    this.msaaSampleCount = aa === ANTIALIAS_MSAA || aa === ANTIALIAS_MSAA_FXAA ? 4 : 1;
    const actualTemporalUpscaler = this.applyTemporalUpscalerAutowire(
      host,
      aa,
      isComp,
      camSel,
      resolvedCamKey,
    );
    if (actualTemporalUpscaler)
      this.h.temporalUpscaler?.setCameraQuality(
        cameraTemporalUpscalerPreset(temporalUpscalerQuality),
      );
    this.applyTaaAutowire(host, aa, actualTemporalUpscaler, camSel);
    this.applySmaaAutowire(host, aa);
    const enAe = host.enableAutoExposure;
    const wantAe = expMode === this.comps.exposureAuto && typeof enAe === 'function';
    const wantAeHalf = wantAe;
    if (wantAe && !this.h.ae && enAe) {
      const r = enAe.call(host, {});
      if (r.ok) {
        this.h.ae = r.value;
        host.setFeatureEnabled('kernel.auto-exposure', true);
      }
    } else if (this.h.ae) {
      host.setFeatureEnabled('kernel.auto-exposure', wantAe);
    }
    this.h.aeEnabled = this.h.ae !== undefined && wantAe;
    if (this.h.ae && Boolean(this.h.aeHalf) !== wantAeHalf) {
      host.setFeatureEnabled('kernel.auto-exposure.half', wantAeHalf);
      this.h.aeHalf = wantAeHalf;
    }
  }

  sync(
    rawWorld: TWorld,
    host: KernelAutowireHostAdapter<TWorld>,
    camSel?: unknown,
    opts?: {
      readonly [P in 'disablePrepassEffects' | 'disableSsr' | 'disableGtao']?: boolean;
    } & { readonly defaultAntialias?: number | undefined },
  ): void {
    host.setInAutowireSync?.(true);
    try {
      const world = rawWorld as unknown as WorldLike;
      const read = this.comps.getWorldRead?.(rawWorld);
      this.syncDynamicGiAutowire(host);
      const isComp = camSel === 'composite-only';
      const sun = isComp ? undefined : readSun(world, this.comps, read);
      if (!isComp) {
        this.pcssActive =
          sun?.castShadow === true && (sun.shadowFilter === 4 || sun.shadowFilter === 5);
      }
      this.syncAtmoAndAo(world, host, isComp, sun, opts, read);
      this.applyVolumetricFog(rawWorld, world, host, isComp, sun);
      this.primarySunEntity = sun?.entityKey;
      this.syncSsr(world, host, isComp, opts);
      this.syncTemporalAndAe(rawWorld, world, host, isComp, camSel, opts?.defaultAntialias, read);
    } finally {
      host.setInAutowireSync?.(false);
    }
  }
}
