// Automatic ECS component -> RenderKernel SRP feature synchronization.
// Drives already-built RenderKernel features (`atmosphere-sky`, `gtao`, `ssr`, `taa` / TSR,
// `smaa`, canonical 4-pass froxel `volumetric-fog`, and `lumen-hwrt` environment params)
// directly from canonical ECS components without boilerplate in application code.

import type { EntityHandle, World } from '@forgeax/engine-ecs';
import {
  type AtmosphereSkyKernelFeatureHandle,
  type AtmosphereSkyKernelFeatureOptions,
  type AutoExposureKernelFeatureHandle,
  type AutoExposureKernelFeatureOptions,
  type FroxelVolumetricFogFeatureHandle,
  type FroxelVolumetricFogFeatureOptions,
  type FroxelVolumetricLightFunctionBindings,
  type FroxelVolumetricLightKind,
  type FroxelVolumetricMediumInput,
  type FroxelVolumetricPunctualLight,
  type GtaoKernelFeatureHandle,
  type GtaoKernelFeatureOptions,
  type KernelError,
  type KernelStandardAtmosphereAerialInput,
  type LumenHwrtKernelFeatureHandle,
  type LumenHwrtKernelFeatureOptions,
  type LumenHwrtRuntimeParams,
  MAX_FROXEL_VOLUMETRIC_OWNERS,
  type Result,
  type SmaaKernelFeatureHandle,
  type SmaaKernelFeatureOptions,
  type SsrKernelFeatureHandle,
  type SsrKernelFeatureOptions,
  type TaaKernelFeatureHandle,
  type TaaKernelFeatureOptions,
  type TextureId,
  type TsrKernelFeatureHandle,
  type TsrKernelFeatureOptions,
} from '@forgeax/engine-render-kernel';
import { GlobalTransform, Transform } from '@forgeax/engine-scene';
import { AMBIENT_OCCLUSION_INHERIT, AmbientOcclusion } from '../components/ambient-occlusion';
import { Atmosphere } from '../components/atmosphere';
import {
  ANTIALIAS_SMAA,
  ANTIALIAS_TAA,
  ANTIALIAS_TSR,
  CAMERA_EXPOSURE_MODE_AUTO,
  CAMERA_EXPOSURE_MODE_AUTO_UE,
  Camera,
} from '../components/camera';
import { DirectionalLight } from '../components/directional-light';
import { PointLight } from '../components/point-light';
import { ScreenSpaceReflection } from '../components/screen-space-reflection';
import { Skylight } from '../components/skylight';
import { SpotLight } from '../components/spot-light';
import {
  type GiDiagnostics,
  type GiFallbackReason,
  LUMEN_HWRT_FEATURE_IDENTITY,
} from '../inspection-types';
import { getActiveCamera } from '../systems/active-camera';
import { VolumetricFog, VolumetricFogSamplingValue } from '../volume/component';
import { writePoseMatrixAt } from './ecs-extract';

const FEATURE_ATMOSPHERE = 'kernel.atmosphere-sky';
const FEATURE_GTAO = 'kernel.gtao';
const FEATURE_SSR = 'kernel.ssr';
const FEATURE_TAA = 'kernel.taa';
const FEATURE_TSR = 'kernel.tsr';
const FEATURE_AUTO_EXPOSURE = 'kernel.auto-exposure';
const FEATURE_SMAA = 'kernel.smaa';
const FEATURE_VOLUMETRIC_FOG = 'kernel.volumetric-fog';
const FEATURE_LUMEN_HWRT = LUMEN_HWRT_FEATURE_IDENTITY;

function classifyLumenFailureReason(error: KernelError): GiFallbackReason {
  const detail = `${error.hint} ${error.message}`;
  if (detail.includes('backend-has-no-ray-query')) return 'backend-has-no-ray-query';
  if (detail.includes('adapter-lacks-feature')) return 'adapter-lacks-feature';
  if (detail.includes('native-tlas-unavailable')) return 'native-tlas-unavailable';
  if (error.code === 'kernel-capability-unsupported') return 'backend-has-no-ray-query';
  return 'feature-init-failed';
}

const TAA_DEFAULT_BLEND = 0.85;
const TSR_DEFAULT_BLEND = 0.9;
const TSR_VARIANCE_GAMMA = 1.35;

export type EcsLumenAutowireConfig =
  | boolean
  | (Omit<LumenHwrtKernelFeatureOptions, 'historyPool'> & {
      readonly enabled?: boolean | undefined;
    });

/** Pre-opaque / pre-lighting HDRP Ambient Occlusion configuration resolved from ECS `AmbientOcclusion`. */
export interface EcsAmbientOcclusionInput {
  readonly enabled: boolean;
  readonly radius: number;
  readonly intensity: number;
  readonly bias?: number | undefined;
  readonly power?: number | undefined;
  readonly fadeDistance?: number | undefined;
  readonly fadeRadius?: number | undefined;
  readonly quality?: number | undefined;
}

export interface EcsAutowireHostAdapter {
  readonly outputFormat: GPUTextureFormat;
  enableAtmosphereSky(
    options?: AtmosphereSkyKernelFeatureOptions,
  ): Result<AtmosphereSkyKernelFeatureHandle, KernelError>;
  /**
   * Routes ECS `AmbientOcclusion` into the pre-opaque / pre-lighting HDRP AO path
   * (preferred over post-transparent screen-color `kernel.gtao`).
   */
  setPreOpaqueAoConfig?(config: EcsAmbientOcclusionInput | undefined): void;
  enableGtao(options?: GtaoKernelFeatureOptions): Result<GtaoKernelFeatureHandle, KernelError>;
  enableSsr(options?: SsrKernelFeatureOptions): Result<SsrKernelFeatureHandle, KernelError>;
  enableTaa(options?: TaaKernelFeatureOptions): Result<TaaKernelFeatureHandle, KernelError>;
  enableTsr?(
    options?: Omit<TsrKernelFeatureOptions, 'historyPool'>,
  ): Result<TsrKernelFeatureHandle, KernelError>;
  enableAutoExposure?(
    options?: AutoExposureKernelFeatureOptions,
  ): Result<AutoExposureKernelFeatureHandle, KernelError>;
  enableSmaa(options?: SmaaKernelFeatureOptions): Result<SmaaKernelFeatureHandle, KernelError>;
  enableVolumetricFog(
    options?: FroxelVolumetricFogFeatureOptions,
  ): Result<FroxelVolumetricFogFeatureHandle, KernelError>;
  enableLumenHwrt(
    options?: Omit<LumenHwrtKernelFeatureOptions, 'historyPool'>,
  ): Result<LumenHwrtKernelFeatureHandle, KernelError>;
  setFeatureEnabled(name: string, enabled: boolean): boolean;
  invalidateFeatureGraph?(): void;
  resolveVolumeTextureId?(world: World, handle: number): TextureId | undefined;
}

interface PrimarySunState {
  found: boolean;
  entityKey: number;
  castShadow: boolean;
  readonly towardSun: [number, number, number];
  readonly color: [number, number, number];
  intensity: number;
}

interface PrimarySkyState {
  found: boolean;
  readonly color: [number, number, number];
  intensity: number;
}

import type { AtmosphereOptics } from '../environment/ground-solar';

interface AutowireDesiredState {
  hasAtmosphere: boolean;
  atmosphereBackgroundOnly: boolean;
  mieAnisotropy: number;
  turbidity: number;
  sunAngularRadius: number;
  planetRadius: number;
  atmosphereHeight: number;
  readonly rayleighScattering: [number, number, number];
  rayleighScaleHeight: number;
  mieScattering: number;
  mieAbsorption: number;
  mieScaleHeight: number;
  readonly absorption: [number, number, number];
  absorptionPeakHeight: number;
  absorptionHalfWidth: number;
  multipleScattering: number;
  aerialPerspectiveDistanceScale: number;
  readonly groundColor: [number, number, number];
  hasAo: boolean;
  aoRadius: number;
  aoIntensity: number;
  aoBias: number | undefined;
  aoPower: number | undefined;
  aoFadeDistance: number | undefined;
  aoFadeRadius: number | undefined;
  aoQuality: number | undefined;
  hasSsr: boolean;
  ssrMaxDistance: number;
  ssrThickness: number;
  ssrMaxRoughness: number;
  temporalMode: 'none' | 'taa' | 'tsr';
  wantAutoExposure: boolean;
  wantAutoExposureUe: boolean;
  wantSmaa: boolean;
  readonly volumetricMedia: FroxelVolumetricMediumInput[];
  readonly volumetricLightEntities: Array<{
    readonly primaryEntityKey: number;
    readonly pointEntityKey: number;
    readonly spotEntityKey: number;
  }>;
  readonly sun: PrimarySunState;
  readonly sky: PrimarySkyState;
}

function clampNum(v: number, min: number, max: number, fallback: number): number {
  if (!Number.isFinite(v)) return fallback;
  return Math.max(min, Math.min(max, v));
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
    Number.isFinite(x) ? Math.max(min, x as number) : d0,
    Number.isFinite(y) ? Math.max(min, y as number) : d1,
    Number.isFinite(z) ? Math.max(min, z as number) : d2,
  ];
}

function hasValidBounds(min: ArrayLike<number>, max: ArrayLike<number>): boolean {
  for (let i = 0; i < 3; i++) {
    const lo = min[i];
    const hi = max[i];
    if (!Number.isFinite(lo) || !Number.isFinite(hi) || (hi as number) <= (lo as number)) {
      return false;
    }
  }
  return true;
}

function readEntityWorldPos(
  world: World,
  entity: EntityHandle,
  scratch: Float32Array,
): readonly [number, number, number] {
  const gt = world.get(entity, GlobalTransform);
  const tr = world.get(entity, Transform);
  writePoseMatrixAt(gt.ok ? gt.value : undefined, tr.ok ? tr.value : undefined, scratch, 0);
  return [scratch[12] ?? 0, scratch[13] ?? 0, scratch[14] ?? 0];
}

interface ResolvedVolumeLight {
  readonly lightKind: FroxelVolumetricLightKind;
  readonly primaryEntityKey: number;
  readonly pointEntityKey: number;
  readonly spotEntityKey: number;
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

function resolveSpotLightForVolume(
  world: World,
  entity: EntityHandle,
  scratch: Float32Array,
): ResolvedVolumeLight | undefined {
  const spotRes = world.get(entity, SpotLight);
  if (!spotRes.ok) return undefined;
  const sl = spotRes.value;
  const outerDeg = Number.isFinite(sl.outerConeDeg) ? sl.outerConeDeg : 45;
  const innerDeg = Number.isFinite(sl.innerConeDeg) ? Math.min(sl.innerConeDeg, outerDeg) : 0;
  const pos = readEntityWorldPos(world, entity, scratch);
  const dir: readonly [number, number, number] = [
    sl.direction[0] ?? 0,
    sl.direction[1] ?? -1,
    sl.direction[2] ?? 0,
  ];
  const color = readVec3Clamped(sl.color, 1, 1, 1, 0);
  const intensity = Number.isFinite(sl.intensity) ? Math.max(0, sl.intensity) : 1;
  const range = Number.isFinite(sl.range) && sl.range > 0 ? sl.range : 50;
  const decay = Number.isFinite(sl.decay) ? Math.max(0, sl.decay) : 2;
  const outerCos = Math.cos((outerDeg * Math.PI) / 180);
  const innerCos = Math.cos((innerDeg * Math.PI) / 180);
  const key = Number(entity);
  return {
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

const NULL_ENTITY_HANDLE = 0xffff_ffff;

function resolveDirectionalLightForVolume(
  world: World,
  entity: EntityHandle,
): ResolvedVolumeLight | undefined {
  const dirRes = world.get(entity, DirectionalLight);
  if (!dirRes.ok) return undefined;
  const dl = dirRes.value;
  const key = Number(entity);
  return {
    lightKind: 'directional',
    primaryEntityKey: key,
    pointEntityKey: -1,
    spotEntityKey: -1,
    lightPosition: [0, 0, 0],
    lightDirection: [dl.direction[0] ?? 0, dl.direction[1] ?? -1, dl.direction[2] ?? 0],
    lightColor: readVec3Clamped(dl.color, 1, 1, 1, 0),
    lightIntensity: Number.isFinite(dl.intensity) ? Math.max(0, dl.intensity) : 1,
    lightRange: 1e6,
    lightDecay: 0,
    lightOuterCos: 0,
    lightInnerCos: 1,
    castShadow: dl.castShadow === true,
  };
}

function resolvePointLightForVolume(
  world: World,
  entity: EntityHandle,
  scratch: Float32Array,
): ResolvedVolumeLight | undefined {
  const ptRes = world.get(entity, PointLight);
  if (!ptRes.ok) return undefined;
  const pl = ptRes.value;
  const pos = readEntityWorldPos(world, entity, scratch);
  const color = readVec3Clamped(pl.color, 1, 1, 1, 0);
  const intensity = Number.isFinite(pl.intensity) ? Math.max(0, pl.intensity) : 1;
  const range = Number.isFinite(pl.range) && pl.range > 0 ? pl.range : 50;
  const decay = Number.isFinite(pl.decay) ? Math.max(0, pl.decay) : 2;
  const key = Number(entity);
  return {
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
      position: pos,
      color,
      intensity,
      range,
      decay,
    },
  };
}

function readVolumeDensityAssetMeta(
  world: World,
  densityHandle: number,
  sampling: number,
): { readonly scale: number; readonly logicalDepth: number } {
  if (sampling === VolumetricFogSamplingValue.uniform || !(densityHandle > 0)) {
    return { scale: 1, logicalDepth: 64 };
  }
  const registry = (
    world as World & {
      readonly assets?: { readonly read?: (handle: unknown) => { ok: boolean; value?: unknown } };
    }
  ).assets;
  if (typeof registry?.read !== 'function') return { scale: 1, logicalDepth: 64 };
  const readRes = registry.read(densityHandle);
  if (!readRes.ok || readRes.value === null || typeof readRes.value !== 'object') {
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
  if (asset.kind !== 'texture' || asset.data === undefined || asset.data.length === 0) {
    return { scale: 1, logicalDepth };
  }
  const data = asset.data;
  const isFloat = data instanceof Float32Array;
  const stride = data.length > 4096 ? Math.max(1, Math.floor(data.length / 256)) : 1;
  let sum = 0;
  let samples = 0;
  for (let i = 0; i < data.length; i += stride) {
    const raw = data[i] ?? 0;
    sum += isFloat ? Math.max(0, raw) : Math.max(0, raw) / 255;
    samples += 1;
  }
  return { scale: samples > 0 ? sum / samples : 1, logicalDepth };
}

function resolveLightForVolume(
  world: World,
  lightEntity: EntityHandle | null,
  spotEntity: EntityHandle | null,
  fallbackSun: PrimarySunState,
  scratch: Float32Array,
): ResolvedVolumeLight {
  const hasSpot = spotEntity !== null && Number(spotEntity) !== NULL_ENTITY_HANDLE;
  const hasLight = lightEntity !== null && Number(lightEntity) !== NULL_ENTITY_HANDLE;
  const resolvedSpot = hasSpot ? resolveSpotLightForVolume(world, spotEntity, scratch) : undefined;
  const resolvedPoint = hasLight
    ? resolvePointLightForVolume(world, lightEntity, scratch)
    : undefined;
  if (resolvedPoint !== undefined && resolvedSpot !== undefined) {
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
  if (resolvedSpot !== undefined) return resolvedSpot;
  if (hasLight) {
    const dir = resolveDirectionalLightForVolume(world, lightEntity);
    if (dir !== undefined) return dir;
    const spot = resolveSpotLightForVolume(world, lightEntity, scratch);
    if (spot !== undefined) return spot;
    if (resolvedPoint !== undefined) return resolvedPoint;
  }
  return {
    lightKind: 'directional',
    primaryEntityKey: fallbackSun.found ? fallbackSun.entityKey : -1,
    pointEntityKey: -1,
    spotEntityKey: -1,
    lightPosition: [0, 0, 0],
    lightDirection: [
      -fallbackSun.towardSun[0] || 0,
      -fallbackSun.towardSun[1] || 0,
      -fallbackSun.towardSun[2] || 0,
    ],
    lightColor: [fallbackSun.color[0], fallbackSun.color[1], fallbackSun.color[2]],
    lightIntensity: fallbackSun.found ? fallbackSun.intensity : 1,
    lightRange: 1e6,
    lightDecay: 0,
    lightOuterCos: 0,
    lightInnerCos: 1,
    castShadow: fallbackSun.castShadow,
  };
}

function normalizeVolumeSamplingLane(sampling: number): 0 | 1 | 2 | 3 {
  if (
    sampling === VolumetricFogSamplingValue.density ||
    sampling === VolumetricFogSamplingValue.densityAlbedo ||
    sampling === VolumetricFogSamplingValue.uniform
  ) {
    return sampling;
  }
  return VolumetricFogSamplingValue.noise;
}

function buildFroxelVolumetricMedium(
  world: World,
  host: EcsAutowireHostAdapter,
  v: {
    readonly light: EntityHandle | null;
    readonly spotLight: EntityHandle | null;
    readonly density?: unknown;
    readonly generatedDensity?: unknown;
    readonly sampling: number;
    readonly boundsMin: ArrayLike<number>;
    readonly boundsMax: ArrayLike<number>;
    readonly extinction: ArrayLike<number>;
    readonly albedo: ArrayLike<number>;
    readonly emission: ArrayLike<number>;
    readonly anisotropy: number;
    readonly maxDistance: number;
  },
  fallbackSun: PrimarySunState,
  scratch: Float32Array,
): {
  readonly medium: FroxelVolumetricMediumInput;
  readonly lightEntities: {
    readonly primaryEntityKey: number;
    readonly pointEntityKey: number;
    readonly spotEntityKey: number;
  };
} {
  const resolved = resolveLightForVolume(world, v.light, v.spotLight, fallbackSun, scratch);
  const rawExt = readVec3Clamped(v.extinction, 0.04, 0.04, 0.04, 0);
  const genH = Number(v.generatedDensity ?? 0);
  const densityHandle = genH > 0 ? genH : Number(v.density ?? 0);
  const samp = normalizeVolumeSamplingLane(v.sampling);
  const densityTextureId =
    samp === VolumetricFogSamplingValue.uniform || densityHandle <= 0
      ? undefined
      : host.resolveVolumeTextureId?.(world, densityHandle);
  const meta = readVolumeDensityAssetMeta(world, densityHandle, samp);
  const densityScale = densityTextureId !== undefined ? 1 : meta.scale;
  const bounded = hasValidBounds(v.boundsMin, v.boundsMax);
  const medium: FroxelVolumetricMediumInput = {
    ...(bounded
      ? {
          boundsMin: [v.boundsMin[0] ?? 0, v.boundsMin[1] ?? 0, v.boundsMin[2] ?? 0] as const,
          boundsMax: [v.boundsMax[0] ?? 1, v.boundsMax[1] ?? 1, v.boundsMax[2] ?? 1] as const,
        }
      : {}),
    extinction: [rawExt[0] * densityScale, rawExt[1] * densityScale, rawExt[2] * densityScale],
    albedo: readVec3Clamped(v.albedo, 0.85, 0.85, 0.85, 0),
    emission: readVec3Clamped(v.emission, 0, 0, 0, 0),
    anisotropy: clampNum(v.anisotropy, -0.95, 0.95, 0),
    maxDistance: clampNum(v.maxDistance, 0.5, 10_000, 100),
    ...(densityTextureId === undefined ? {} : { densityTextureId }),
    densityLogicalDepth: meta.logicalDepth,
    samplingMode: densityTextureId !== undefined ? samp : 3,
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
  };
  return {
    medium,
    lightEntities: {
      primaryEntityKey: resolved.primaryEntityKey,
      pointEntityKey: resolved.pointEntityKey,
      spotEntityKey: resolved.spotEntityKey,
    },
  };
}

/**
 * Inspects canonical ECS rendering components on a `World` and automatically installs,
 * toggles, and updates the matching built-in `render-kernel` SRP features on `KernelRenderHost`.
 */
export class EcsAutowireSync {
  private atmosphereHandle: AtmosphereSkyKernelFeatureHandle | undefined;
  private atmosphereEnabled = false;
  private atmosphereAerialEnabled = false;
  private aerialPerspectiveQuality: 'rgb' | 'fast' = 'rgb';
  private gtaoInstalled = false;
  private gtaoEnabled = false;
  private ssrInstalled = false;
  private ssrEnabled = false;
  private taaHandle: TaaKernelFeatureHandle | undefined;
  private taaEnabled = false;
  private taaBlend = TAA_DEFAULT_BLEND;
  private tsrHandle: TsrKernelFeatureHandle | undefined;
  private tsrEnabled = false;
  private autoExposureHandle: AutoExposureKernelFeatureHandle | undefined;
  private autoExposureEnabled = false;
  private autoExposureHalfEnabled = false;
  private smaaInstalled = false;
  private smaaEnabled = false;
  private volFogHandle: FroxelVolumetricFogFeatureHandle | undefined;
  private volFogEnabled = false;
  private lumenHandle: LumenHwrtKernelFeatureHandle | undefined;
  private lumenEnabled = false;
  private lumenAttempted = false;
  private lumenConfig: EcsLumenAutowireConfig | undefined;
  private lumenFallbackReason: GiFallbackReason | null = 'disabled-by-config';
  private lumenLastError: string | undefined;

  private readonly matScratch = new Float32Array(16);
  private readonly state: AutowireDesiredState = {
    hasAtmosphere: false,
    atmosphereBackgroundOnly: false,
    mieAnisotropy: 0.76,
    turbidity: 2.2,
    sunAngularRadius: 0.004675,
    planetRadius: 6_360_000,
    atmosphereHeight: 60_000,
    rayleighScattering: [5.802e-6, 13.558e-6, 33.1e-6],
    rayleighScaleHeight: 8_000,
    mieScattering: 3.996e-6,
    mieAbsorption: 0.444e-6,
    mieScaleHeight: 1_200,
    absorption: [0.65e-6, 1.881e-6, 0.085e-6],
    absorptionPeakHeight: 25_000,
    absorptionHalfWidth: 15_000,
    multipleScattering: 1,
    aerialPerspectiveDistanceScale: 1,
    groundColor: [0.4, 0.4, 0.4],
    hasAo: false,
    aoRadius: 0.75,
    aoIntensity: 1.25,
    aoBias: undefined,
    aoPower: undefined,
    aoFadeDistance: undefined,
    aoFadeRadius: undefined,
    aoQuality: undefined,
    hasSsr: false,
    ssrMaxDistance: 16,
    ssrThickness: 0.1,
    ssrMaxRoughness: 0.6,
    temporalMode: 'none',
    wantAutoExposure: false,
    wantAutoExposureUe: false,
    wantSmaa: false,
    volumetricMedia: [],
    volumetricLightEntities: [],
    sun: {
      found: false,
      entityKey: -1,
      castShadow: false,
      towardSun: [0.4, 0.75, -0.5],
      color: [1, 0.98, 0.95],
      intensity: 1,
    },
    sky: {
      found: false,
      color: [0.5, 0.65, 0.85],
      intensity: 1,
    },
  };

  constructor(lumenConfig?: EcsLumenAutowireConfig) {
    this.lumenConfig = lumenConfig;
  }

  /** Attaches an externally created `LumenHwrtKernelFeatureHandle` for dynamic ECS Skylight sync. */
  attachLumenHandle(handle: LumenHwrtKernelFeatureHandle, enabled = true): void {
    this.lumenHandle = handle;
    this.lumenEnabled = enabled;
    this.lumenAttempted = true;
    this.lumenFallbackReason = enabled ? null : 'disabled-by-config';
    this.lumenLastError = undefined;
  }

  /** Detaches any externally attached Lumen handle (e.g. after feature uninstall). */
  detachLumenHandle(): void {
    this.lumenHandle = undefined;
    this.lumenEnabled = false;
  }

  /** Updates declarative Lumen HWRT auto-wire configuration. */
  setLumenConfig(config: EcsLumenAutowireConfig | undefined): void {
    this.lumenConfig = config;
    if (config !== undefined && config !== false) {
      this.lumenAttempted = false;
      this.lumenLastError = undefined;
    } else {
      this.lumenFallbackReason = 'disabled-by-config';
      this.lumenLastError = undefined;
    }
  }

  /** Sets the active profile aerial-perspective quality mode (`'rgb'` or `'fast'`). */
  setAtmosphereAerialQuality(quality: 'rgb' | 'fast'): void {
    this.aerialPerspectiveQuality = quality;
    this.atmosphereHandle?.setParams({ aerialPerspectiveQuality: quality });
  }

  /** Returns active physical atmosphere aerial-perspective parameters for transparent draws. */
  getAtmosphereAerialInput(): KernelStandardAtmosphereAerialInput | undefined {
    const s = this.state;
    if (!s.hasAtmosphere || s.atmosphereBackgroundOnly || !(s.aerialPerspectiveDistanceScale > 0)) {
      return undefined;
    }
    return {
      sunDirection: [s.sun.towardSun[0], s.sun.towardSun[1], s.sun.towardSun[2]],
      sunColor: [s.sun.color[0], s.sun.color[1], s.sun.color[2]],
      sunIntensity: s.sun.found ? s.sun.intensity : 1,
      mieAnisotropy: s.mieAnisotropy,
      planetRadius: s.planetRadius,
      atmosphereHeight: s.atmosphereHeight,
      rayleighScattering: [
        s.rayleighScattering[0],
        s.rayleighScattering[1],
        s.rayleighScattering[2],
      ],
      rayleighScaleHeight: s.rayleighScaleHeight,
      mieScattering: s.mieScattering,
      mieAbsorption: s.mieAbsorption,
      mieScaleHeight: s.mieScaleHeight,
      absorption: [s.absorption[0], s.absorption[1], s.absorption[2]],
      absorptionPeakHeight: s.absorptionPeakHeight,
      absorptionHalfWidth: s.absorptionHalfWidth,
      multipleScattering: s.multipleScattering,
      exposureScale: 1,
      aerialPerspectiveDistanceScale: s.aerialPerspectiveDistanceScale,
      fastMode: this.aerialPerspectiveQuality === 'fast',
    };
  }

  /**
   * Returns active pre-opaque / pre-lighting HDRP Ambient Occlusion parameters resolved from
   * ECS `AmbientOcclusion`, or `undefined` when AO is absent or disabled.
   */
  getAmbientOcclusionInput(): EcsAmbientOcclusionInput | undefined {
    const s = this.state;
    if (!s.hasAo) return undefined;
    return {
      enabled: true,
      radius: s.aoRadius,
      intensity: s.aoIntensity,
      ...(s.aoBias === undefined ? {} : { bias: s.aoBias }),
      ...(s.aoPower === undefined ? {} : { power: s.aoPower }),
      ...(s.aoFadeDistance === undefined ? {} : { fadeDistance: s.aoFadeDistance }),
      ...(s.aoFadeRadius === undefined ? {} : { fadeRadius: s.aoFadeRadius }),
      ...(s.aoQuality === undefined ? {} : { quality: s.aoQuality }),
    };
  }

  /** Borrow the optical inputs already collected for this frame's physical sky. */
  get atmosphereOptics(): AtmosphereOptics | undefined {
    return this.state.hasAtmosphere ? this.state : undefined;
  }

  /** Returns structured GI autowire diagnostics without swallowing `enableLumenHwrt` failures. */
  getLumenDiagnostics(): GiDiagnostics {
    const cfg = this.lumenConfig;
    const wantConfigured =
      cfg === true || (typeof cfg === 'object' && cfg !== null && cfg.enabled !== false);
    const requestedMode = wantConfigured || this.lumenEnabled ? 'lumen-hwrt' : 'off';
    const gather =
      requestedMode === 'off'
        ? null
        : typeof cfg === 'object' && cfg !== null && cfg.mode === 'irradiance-field'
          ? 'irradiance-field'
          : 'screen-probe';
    const active = this.lumenHandle !== undefined && this.lumenEnabled;
    return Object.freeze({
      requestedMode,
      effectiveMode: active ? 'lumen-hwrt' : 'off',
      gather,
      fallbackReason: active ? null : (this.lumenFallbackReason ?? 'disabled-by-config'),
      active,
      activePasses: Object.freeze([]),
      ...(this.lumenLastError === undefined ? {} : { error: this.lumenLastError }),
    });
  }

  sync(
    world: World,
    host: EcsAutowireHostAdapter,
    cameraSelection?: import('@forgeax/engine-ecs').EntityHandle | 'composite-only',
    options?: {
      readonly disablePrepassEffects?: boolean | undefined;
      readonly disableGtao?: boolean | undefined;
      readonly disableSsr?: boolean | undefined;
      readonly preferPreOpaqueAo?: boolean | undefined;
    },
  ): void {
    this.collectLightAndSkyState(world);
    this.collectSurfaceEffectState(world);
    this.collectCameraAndVolumeState(world, host, cameraSelection);
    if (options?.disablePrepassEffects === true || options?.disableGtao === true) {
      this.state.hasAo = false;
    }
    if (options?.disablePrepassEffects === true || options?.disableSsr === true) {
      this.state.hasSsr = false;
    }
    this.applyAtmosphere(host);
    this.applyGtao(host, options?.preferPreOpaqueAo === true);
    this.applySsr(host);
    this.applyTemporalAndSmaa(host, cameraSelection);
    this.applyVolumetrics(host);
    this.applyLumenHwrt(host);
  }

  private collectLightAndSkyState(world: World): void {
    const sun = this.state.sun;
    sun.found = false;
    sun.entityKey = -1;
    sun.castShadow = false;
    const dirQ = world.query({ read: [DirectionalLight] });
    if (dirQ.ok) {
      dirQ.value.forEach((row) => {
        const dl = row.get(DirectionalLight);
        if (sun.found && (sun.castShadow || !dl.castShadow)) return;
        const dx = dl.direction[0] ?? 0;
        const dy = dl.direction[1] ?? -1;
        const dz = dl.direction[2] ?? 0;
        const len = Math.hypot(dx, dy, dz) || 1;
        sun.found = true;
        sun.entityKey = Number(row.entity);
        sun.castShadow = dl.castShadow === true;
        sun.towardSun[0] = -dx / len || 0;
        sun.towardSun[1] = -dy / len || 0;
        sun.towardSun[2] = -dz / len || 0;
        sun.color[0] = dl.color[0] ?? 1;
        sun.color[1] = dl.color[1] ?? 1;
        sun.color[2] = dl.color[2] ?? 1;
        sun.intensity = Number.isFinite(dl.intensity) ? Math.max(0, dl.intensity) : 1;
      });
    }

    const sky = this.state.sky;
    sky.found = false;
    const skyQ = world.query({ read: [Skylight] });
    if (skyQ.ok) {
      skyQ.value.forEach((row) => {
        if (sky.found) return;
        const s = row.get(Skylight);
        sky.found = true;
        sky.color[0] = s.color[0] ?? 0.5;
        sky.color[1] = s.color[1] ?? 0.65;
        sky.color[2] = s.color[2] ?? 0.85;
        sky.intensity = Number.isFinite(s.intensity) ? Math.max(0, s.intensity) : 1;
      });
    }
  }

  private collectSurfaceEffectState(world: World): void {
    const s = this.state;
    s.hasAtmosphere = false;
    s.atmosphereBackgroundOnly = false;
    s.hasAo = false;
    s.hasSsr = false;

    const atmoQ = world.query({ read: [Atmosphere] });
    if (atmoQ.ok) {
      atmoQ.value.forEach((row) => {
        if (s.hasAtmosphere) return;
        const a = row.get(Atmosphere);
        s.hasAtmosphere = true;
        s.atmosphereBackgroundOnly = a.backgroundOnly === true;
        s.mieAnisotropy = clampNum(a.mieAnisotropy, -0.95, 0.99, 0.76);
        s.turbidity = clampNum(1 + (a.mieScattering / 3.996e-6) * 1.2, 1, 10, 2.2);
        s.sunAngularRadius = Number.isFinite(a.sunAngularRadius)
          ? Math.max(0, a.sunAngularRadius)
          : 0.004675;
        s.planetRadius = clampNum(a.planetRadius, 1_000, 1e9, 6_360_000);
        s.atmosphereHeight = clampNum(a.atmosphereHeight, 100, 1e7, 60_000);
        s.rayleighScattering[0] = clampNum(a.rayleighScattering[0] ?? 5.802e-6, 0, 1, 5.802e-6);
        s.rayleighScattering[1] = clampNum(a.rayleighScattering[1] ?? 13.558e-6, 0, 1, 13.558e-6);
        s.rayleighScattering[2] = clampNum(a.rayleighScattering[2] ?? 33.1e-6, 0, 1, 33.1e-6);
        s.rayleighScaleHeight = clampNum(a.rayleighScaleHeight, 1, 1e6, 8_000);
        s.mieScattering = clampNum(a.mieScattering, 0, 1, 3.996e-6);
        s.mieAbsorption = clampNum(a.mieAbsorption, 0, 1, 0.444e-6);
        s.mieScaleHeight = clampNum(a.mieScaleHeight, 1, 1e6, 1_200);
        s.absorption[0] = clampNum(a.absorption[0] ?? 0.65e-6, 0, 1, 0.65e-6);
        s.absorption[1] = clampNum(a.absorption[1] ?? 1.881e-6, 0, 1, 1.881e-6);
        s.absorption[2] = clampNum(a.absorption[2] ?? 0.085e-6, 0, 1, 0.085e-6);
        s.absorptionPeakHeight = clampNum(a.absorptionPeakHeight, 0, 1e6, 25_000);
        s.absorptionHalfWidth = clampNum(a.absorptionHalfWidth, 1, 1e6, 15_000);
        s.multipleScattering = clampNum(a.multipleScattering, 0, 10, 1);
        s.aerialPerspectiveDistanceScale = clampNum(a.aerialPerspectiveDistanceScale, 0, 10, 1);
        s.groundColor[0] = clampNum(a.groundAlbedo[0] ?? 0.4, 0, 1, 0.4);
        s.groundColor[1] = clampNum(a.groundAlbedo[1] ?? 0.4, 0, 1, 0.4);
        s.groundColor[2] = clampNum(a.groundAlbedo[2] ?? 0.4, 0, 1, 0.4);
      });
    }

    this.collectAmbientOcclusionState(world);

    const ssrQ = world.query({ read: [ScreenSpaceReflection] });
    if (ssrQ.ok) {
      ssrQ.value.forEach((row) => {
        if (s.hasSsr) return;
        const ssr = row.get(ScreenSpaceReflection);
        s.hasSsr = true;
        s.ssrMaxDistance = clampNum(ssr.maxDistance, 0.5, 500, 16);
        s.ssrThickness = clampNum(ssr.thickness, 0.005, 10, 0.1);
        s.ssrMaxRoughness = clampNum(ssr.maxRoughness, 0.05, 1, 0.6);
      });
    }
  }

  private collectCameraAndVolumeState(
    world: World,
    host: EcsAutowireHostAdapter,
    cameraSelection?: import('@forgeax/engine-ecs').EntityHandle | 'composite-only',
  ): void {
    const s = this.state;
    s.temporalMode = 'none';
    s.wantAutoExposure = false;
    s.wantAutoExposureUe = false;
    s.wantSmaa = false;
    s.volumetricMedia.length = 0;
    s.volumetricLightEntities.length = 0;

    if (cameraSelection !== 'composite-only') {
      const activeEntity =
        cameraSelection ?? (getActiveCamera(world)?.entity as EntityHandle | undefined);
      const camQ = world.query({ read: [Camera] });
      if (camQ.ok) {
        let matched = false;
        const applyCam = (cam: {
          readonly postProcessing?: boolean;
          readonly antialias: number;
          readonly exposureMode: number;
        }) => {
          if (cam.postProcessing === false) return;
          if (cam.antialias === ANTIALIAS_TSR) s.temporalMode = 'tsr';
          else if (cam.antialias === ANTIALIAS_TAA && s.temporalMode === 'none') {
            s.temporalMode = 'taa';
          }
          if (cam.antialias === ANTIALIAS_SMAA) s.wantSmaa = true;
          if (
            cam.exposureMode === CAMERA_EXPOSURE_MODE_AUTO ||
            cam.exposureMode === CAMERA_EXPOSURE_MODE_AUTO_UE
          ) {
            s.wantAutoExposure = true;
            if (cam.exposureMode === CAMERA_EXPOSURE_MODE_AUTO_UE) {
              s.wantAutoExposureUe = true;
            }
          }
        };
        camQ.value.forEach((row) => {
          if (activeEntity !== undefined && Number(row.entity) === Number(activeEntity)) {
            matched = true;
            applyCam(row.get(Camera));
          }
        });
        if (!matched) {
          camQ.value.forEach((row) => {
            if (cameraSelection !== undefined && row.entity !== cameraSelection) return;
            const cam = row.get(Camera);
            if (cameraSelection === undefined && (cam.target ?? 0) !== 0) return;
            applyCam(cam);
          });
        }
      }
    }

    const volQ = world.query({ read: [VolumetricFog] });
    if (!volQ.ok) return;
    volQ.value.forEach((row) => {
      if (s.volumetricMedia.length >= MAX_FROXEL_VOLUMETRIC_OWNERS) return;
      const v = row.get(VolumetricFog);
      const built = buildFroxelVolumetricMedium(world, host, v, s.sun, this.matScratch);
      s.volumetricMedia.push(built.medium);
      s.volumetricLightEntities.push(built.lightEntities);
    });
  }

  getPhysicalSkyIblInput(hasEquirect: boolean): {
    readonly active: boolean;
    readonly signature: string | undefined;
    readonly intensity: number;
  } {
    const s = this.state;
    if (!s.hasAtmosphere) {
      return { active: false, signature: undefined, intensity: 0 };
    }
    const sunPart = s.sun.found
      ? `${s.sun.towardSun[0].toFixed(6)},${s.sun.towardSun[1].toFixed(6)},${s.sun.towardSun[2].toFixed(6)},${s.sun.color[0].toFixed(5)},${s.sun.color[1].toFixed(5)},${s.sun.color[2].toFixed(5)},${s.sun.intensity.toFixed(4)}`
      : 'no-sun';
    const signature = [
      sunPart,
      s.planetRadius.toFixed(2),
      s.atmosphereHeight.toFixed(2),
      s.rayleighScattering[0].toExponential(5),
      s.rayleighScattering[1].toExponential(5),
      s.rayleighScattering[2].toExponential(5),
      s.rayleighScaleHeight.toFixed(2),
      s.mieScattering.toExponential(5),
      s.mieAbsorption.toExponential(5),
      s.mieScaleHeight.toFixed(2),
      s.mieAnisotropy.toFixed(5),
      s.absorption[0].toExponential(5),
      s.absorption[1].toExponential(5),
      s.absorption[2].toExponential(5),
      s.absorptionPeakHeight.toFixed(2),
      s.absorptionHalfWidth.toFixed(2),
      s.multipleScattering.toFixed(4),
      s.groundColor[0].toFixed(5),
      s.groundColor[1].toFixed(5),
      s.groundColor[2].toFixed(5),
    ].join('|');
    const active = s.sky.found && !hasEquirect && s.sky.intensity > 0;
    return { active, signature, intensity: s.sky.intensity };
  }

  private applyAtmosphere(host: EcsAutowireHostAdapter): void {
    const s = this.state;
    if (s.hasAtmosphere && this.atmosphereHandle === undefined) {
      const res = host.enableAtmosphereSky({
        physical: true,
        backgroundOnly: s.atmosphereBackgroundOnly,
        mieAnisotropy: s.mieAnisotropy,
        turbidity: s.turbidity,
        sunAngularRadius: s.sunAngularRadius,
        planetRadius: s.planetRadius,
        atmosphereHeight: s.atmosphereHeight,
        rayleighScattering: [
          s.rayleighScattering[0],
          s.rayleighScattering[1],
          s.rayleighScattering[2],
        ],
        rayleighScaleHeight: s.rayleighScaleHeight,
        mieScattering: s.mieScattering,
        mieAbsorption: s.mieAbsorption,
        mieScaleHeight: s.mieScaleHeight,
        absorption: [s.absorption[0], s.absorption[1], s.absorption[2]],
        absorptionPeakHeight: s.absorptionPeakHeight,
        absorptionHalfWidth: s.absorptionHalfWidth,
        multipleScattering: s.multipleScattering,
        aerialPerspectiveDistanceScale: s.aerialPerspectiveDistanceScale,
        aerialPerspectiveQuality: this.aerialPerspectiveQuality,
        groundColor: [s.groundColor[0], s.groundColor[1], s.groundColor[2]],
        ...(s.sun.found
          ? {
              sunDirection: [s.sun.towardSun[0], s.sun.towardSun[1], s.sun.towardSun[2]],
              sunColor: [s.sun.color[0], s.sun.color[1], s.sun.color[2]],
              sunIntensity: s.sun.intensity,
            }
          : {}),
      });
      if (res.ok) {
        this.atmosphereHandle = res.value;
        this.atmosphereEnabled = true;
        this.atmosphereAerialEnabled = !s.atmosphereBackgroundOnly;
      }
      return;
    }
    if (this.atmosphereHandle === undefined) return;
    if (s.hasAtmosphere) {
      if (typeof this.atmosphereHandle.setParams === 'function') {
        this.atmosphereHandle.setParams({
          physical: true,
          backgroundOnly: s.atmosphereBackgroundOnly,
          mieAnisotropy: s.mieAnisotropy,
          turbidity: s.turbidity,
          sunAngularRadius: s.sunAngularRadius,
          planetRadius: s.planetRadius,
          atmosphereHeight: s.atmosphereHeight,
          rayleighScattering: [
            s.rayleighScattering[0],
            s.rayleighScattering[1],
            s.rayleighScattering[2],
          ],
          rayleighScaleHeight: s.rayleighScaleHeight,
          mieScattering: s.mieScattering,
          mieAbsorption: s.mieAbsorption,
          mieScaleHeight: s.mieScaleHeight,
          absorption: [s.absorption[0], s.absorption[1], s.absorption[2]],
          absorptionPeakHeight: s.absorptionPeakHeight,
          absorptionHalfWidth: s.absorptionHalfWidth,
          multipleScattering: s.multipleScattering,
          aerialPerspectiveDistanceScale: s.aerialPerspectiveDistanceScale,
          aerialPerspectiveQuality: this.aerialPerspectiveQuality,
          groundColor: [s.groundColor[0], s.groundColor[1], s.groundColor[2]],
          ...(s.sun.found
            ? {
                sunDirection: [s.sun.towardSun[0], s.sun.towardSun[1], s.sun.towardSun[2]],
                sunColor: [s.sun.color[0], s.sun.color[1], s.sun.color[2]],
                sunIntensity: s.sun.intensity,
              }
            : {}),
        });
      } else if (s.sun.found) {
        this.atmosphereHandle.setSunDirection([
          s.sun.towardSun[0],
          s.sun.towardSun[1],
          s.sun.towardSun[2],
        ]);
      }
    }
    if (this.atmosphereEnabled !== s.hasAtmosphere) {
      host.setFeatureEnabled(FEATURE_ATMOSPHERE, s.hasAtmosphere);
      this.atmosphereEnabled = s.hasAtmosphere;
    }
    const wantAerial = s.hasAtmosphere && !s.atmosphereBackgroundOnly;
    if (this.atmosphereAerialEnabled !== wantAerial) {
      host.setFeatureEnabled(`${FEATURE_ATMOSPHERE}.aerial`, wantAerial);
      host.invalidateFeatureGraph?.();
      this.atmosphereAerialEnabled = wantAerial;
    }
  }

  private collectAmbientOcclusionState(world: World): void {
    const s = this.state;
    s.aoBias = undefined;
    s.aoPower = undefined;
    s.aoFadeDistance = undefined;
    s.aoFadeRadius = undefined;
    s.aoQuality = undefined;
    const aoQ = world.query({ read: [AmbientOcclusion] });
    if (!aoQ.ok) return;
    aoQ.value.forEach((row) => {
      if (s.hasAo) return;
      const ao = row.get(AmbientOcclusion);
      if (!ao.enabled) return;
      s.hasAo = true;
      s.aoRadius =
        ao.radius === AMBIENT_OCCLUSION_INHERIT ? 0.75 : clampNum(ao.radius, 0.05, 32, 0.75);
      s.aoIntensity =
        ao.intensity === AMBIENT_OCCLUSION_INHERIT ? 1.25 : clampNum(ao.intensity, 0, 8, 1.25);
      s.aoBias = ao.bias === AMBIENT_OCCLUSION_INHERIT ? undefined : clampNum(ao.bias, 0, 1, 0.025);
      s.aoPower =
        ao.power === AMBIENT_OCCLUSION_INHERIT ? undefined : clampNum(ao.power, 0.1, 8, 1);
      s.aoFadeDistance =
        ao.fadeDistance === AMBIENT_OCCLUSION_INHERIT
          ? undefined
          : clampNum(ao.fadeDistance, 0, 10_000, 0);
      s.aoFadeRadius =
        ao.fadeRadius === AMBIENT_OCCLUSION_INHERIT
          ? undefined
          : clampNum(ao.fadeRadius, 0, 10_000, 0);
      s.aoQuality =
        ao.quality === AMBIENT_OCCLUSION_INHERIT ? undefined : clampNum(ao.quality, 0, 100, 50);
    });
  }

  private applyGtao(host: EcsAutowireHostAdapter, preferPreOpaqueAo: boolean): void {
    const aoInput = this.getAmbientOcclusionInput();
    if (typeof host.setPreOpaqueAoConfig === 'function') {
      host.setPreOpaqueAoConfig(aoInput);
    }
    if (typeof host.setPreOpaqueAoConfig === 'function' || preferPreOpaqueAo) {
      if (this.gtaoInstalled && this.gtaoEnabled) {
        host.setFeatureEnabled(FEATURE_GTAO, false);
        this.gtaoEnabled = false;
      }
      return;
    }
    const want = this.state.hasAo;
    if (want && !this.gtaoInstalled) {
      const res = host.enableGtao({
        radius: this.state.aoRadius,
        intensity: this.state.aoIntensity,
      });
      if (res.ok) {
        this.gtaoInstalled = true;
        this.gtaoEnabled = true;
      }
      return;
    }
    if (this.gtaoInstalled && this.gtaoEnabled !== want) {
      host.setFeatureEnabled(FEATURE_GTAO, want);
      this.gtaoEnabled = want;
    }
  }

  private applySsr(host: EcsAutowireHostAdapter): void {
    const want = this.state.hasSsr;
    if (want && !this.ssrInstalled) {
      const res = host.enableSsr({
        maxDistance: this.state.ssrMaxDistance,
        thickness: this.state.ssrThickness,
        maxRoughness: this.state.ssrMaxRoughness,
      });
      if (res.ok) {
        this.ssrInstalled = true;
        this.ssrEnabled = true;
      }
      return;
    }
    if (this.ssrInstalled && this.ssrEnabled !== want) {
      host.setFeatureEnabled(FEATURE_SSR, want);
      this.ssrEnabled = want;
    }
  }

  private applyTemporalAndSmaa(
    host: EcsAutowireHostAdapter,
    cameraSelection?: import('@forgeax/engine-ecs').EntityHandle | 'composite-only',
  ): void {
    const mode = this.state.temporalMode;
    const canUseTsr = typeof host.enableTsr === 'function';
    const wantTsr = mode === 'tsr' && canUseTsr;
    const wantTaa = mode === 'taa' || (mode === 'tsr' && !canUseTsr);

    if (wantTsr && this.tsrHandle === undefined && host.enableTsr !== undefined) {
      const res = host.enableTsr({});
      if (res.ok) {
        this.tsrHandle = res.value;
        this.tsrEnabled = true;
      }
    } else if (this.tsrHandle !== undefined && this.tsrEnabled !== wantTsr) {
      if (wantTsr && cameraSelection === undefined) this.tsrHandle.resetHistory();
      host.setFeatureEnabled(FEATURE_TSR, wantTsr);
      this.tsrEnabled = wantTsr;
    }

    const targetBlend = mode === 'tsr' ? TSR_DEFAULT_BLEND : TAA_DEFAULT_BLEND;
    if (wantTaa && this.taaHandle === undefined) {
      const res = host.enableTaa({
        blendFactor: targetBlend,
        ...(mode === 'tsr' ? { varianceClipGamma: TSR_VARIANCE_GAMMA } : {}),
      });
      if (res.ok) {
        this.taaHandle = res.value;
        this.taaEnabled = true;
        this.taaBlend = targetBlend;
      }
    } else if (this.taaHandle !== undefined) {
      if (wantTaa && Math.abs(this.taaBlend - targetBlend) > 1e-4) {
        this.taaHandle.setBlendFactor(targetBlend);
        this.taaBlend = targetBlend;
      }
      if (this.taaEnabled !== wantTaa) {
        if (wantTaa && cameraSelection === undefined) this.taaHandle.resetHistory();
        host.setFeatureEnabled(FEATURE_TAA, wantTaa);
        this.taaEnabled = wantTaa;
      }
    }

    const wantAe = this.state.wantAutoExposure;
    const wantAeHalf = wantAe && this.state.wantAutoExposureUe;
    if (wantAe && this.autoExposureHandle === undefined && host.enableAutoExposure !== undefined) {
      const res = host.enableAutoExposure({});
      if (res.ok) {
        this.autoExposureHandle = res.value;
        this.autoExposureEnabled = true;
        if (wantAeHalf) {
          host.setFeatureEnabled(`${FEATURE_AUTO_EXPOSURE}.half`, true);
        }
        this.autoExposureHalfEnabled = wantAeHalf;
      }
    } else if (this.autoExposureHandle !== undefined) {
      if (this.autoExposureEnabled !== wantAe) {
        host.setFeatureEnabled(FEATURE_AUTO_EXPOSURE, wantAe);
        this.autoExposureEnabled = wantAe;
      }
      if (this.autoExposureHalfEnabled !== wantAeHalf) {
        host.setFeatureEnabled(`${FEATURE_AUTO_EXPOSURE}.half`, wantAeHalf);
        this.autoExposureHalfEnabled = wantAeHalf;
      }
    }

    const wantSmaa = this.state.wantSmaa;
    if (wantSmaa && !this.smaaInstalled) {
      const res = host.enableSmaa({ outputFormat: host.outputFormat });
      if (res.ok) {
        this.smaaInstalled = true;
        this.smaaEnabled = true;
      }
    } else if (this.smaaInstalled && this.smaaEnabled !== wantSmaa) {
      host.setFeatureEnabled(FEATURE_SMAA, wantSmaa);
      this.smaaEnabled = wantSmaa;
    }
  }

  getVolumetricFogHandle(): FroxelVolumetricFogFeatureHandle | undefined {
    return this.volFogHandle;
  }

  /** Syncs current render extent and live Light Function Atlas bindings onto the canonical volumetric fog feature. */
  syncVolumetricRuntime(
    host: EcsAutowireHostAdapter,
    width: number,
    height: number,
    lfBindings?: FroxelVolumetricLightFunctionBindings & {
      indexForEntity(entityKey: number): number;
    },
  ): void {
    const handle = this.volFogHandle;
    if (handle === undefined) return;
    let recompileNeeded = handle.configureExtent(width, height);
    if (lfBindings !== undefined) {
      handle.setLightFunctionAtlas(lfBindings);
      const media = this.state.volumetricMedia;
      const entities = this.state.volumetricLightEntities;
      if (media.length > 0 && entities.length === media.length) {
        const patched: FroxelVolumetricMediumInput[] = new Array(media.length);
        for (let i = 0; i < media.length; i++) {
          const m = media[i] as FroxelVolumetricMediumInput;
          const e = entities[i];
          const primaryIdx =
            e !== undefined && e.primaryEntityKey >= 0
              ? lfBindings.indexForEntity(e.primaryEntityKey)
              : 0;
          const pointIdx =
            e !== undefined && e.pointEntityKey >= 0
              ? lfBindings.indexForEntity(e.pointEntityKey)
              : 0;
          const spotIdx =
            e !== undefined && e.spotEntityKey >= 0
              ? lfBindings.indexForEntity(e.spotEntityKey)
              : 0;
          patched[i] = {
            ...m,
            lightFunctionIndex: primaryIdx,
            ...(m.pointLight === undefined
              ? {}
              : { pointLight: { ...m.pointLight, lightFunctionIndex: pointIdx } }),
            ...(m.spotLight === undefined
              ? {}
              : { spotLight: { ...m.spotLight, lightFunctionIndex: spotIdx } }),
          };
        }
        if (handle.setMedia(patched)) recompileNeeded = true;
      }
    }
    if (recompileNeeded && this.volFogEnabled) {
      host.setFeatureEnabled(handle.featureName, false);
      host.setFeatureEnabled(handle.featureName, true);
    }
  }

  private applyVolumetrics(host: EcsAutowireHostAdapter): void {
    const media = this.state.volumetricMedia;
    const wantVolume = media.length > 0;
    if (wantVolume && this.volFogHandle === undefined) {
      const res = host.enableVolumetricFog({
        name: FEATURE_VOLUMETRIC_FOG,
        stage: 'after-transparent',
        enabled: true,
        initialMedia: media,
      });
      if (res.ok) {
        this.volFogHandle = res.value;
        this.volFogHandle.setMedia(media);
        host.setFeatureEnabled(this.volFogHandle.featureName, true);
        this.volFogEnabled = true;
      }
      return;
    }
    if (this.volFogHandle !== undefined) {
      const topologyChanged = this.volFogHandle.setMedia(wantVolume ? media : []);
      if (this.volFogEnabled !== wantVolume) {
        host.setFeatureEnabled(this.volFogHandle.featureName, wantVolume);
        this.volFogEnabled = wantVolume;
      } else if (topologyChanged && wantVolume) {
        host.setFeatureEnabled(this.volFogHandle.featureName, false);
        host.setFeatureEnabled(this.volFogHandle.featureName, true);
      }
    }
  }

  private installLumenHwrt(host: EcsAutowireHostAdapter, cfg: EcsLumenAutowireConfig): void {
    this.lumenAttempted = true;
    const opts = typeof cfg === 'object' && cfg !== null ? cfg : {};
    const sky = this.state.sky;
    const res = host.enableLumenHwrt({
      ...opts,
      ...(sky.found && opts.skyColor === undefined
        ? {
            skyColor: [sky.color[0], sky.color[1], sky.color[2]],
            skyIntensity: opts.skyIntensity ?? sky.intensity,
          }
        : {}),
    });
    if (res.ok) {
      this.lumenHandle = res.value;
      this.lumenEnabled = true;
      this.lumenFallbackReason = null;
      this.lumenLastError = undefined;
      return;
    }
    this.lumenEnabled = false;
    this.lumenFallbackReason = classifyLumenFailureReason(res.error);
    this.lumenLastError = res.error.message;
  }

  private applyLumenHwrt(host: EcsAutowireHostAdapter): void {
    const cfg = this.lumenConfig;
    const wantConfigured =
      cfg === true || (typeof cfg === 'object' && cfg !== null && cfg.enabled !== false);
    if (!wantConfigured && cfg !== undefined && this.lumenHandle === undefined) {
      this.lumenFallbackReason = 'disabled-by-config';
      this.lumenLastError = undefined;
    }
    if (
      wantConfigured &&
      cfg !== undefined &&
      this.lumenHandle === undefined &&
      !this.lumenAttempted
    ) {
      this.installLumenHwrt(host, cfg);
    }
    if (this.lumenHandle === undefined) return;
    if (cfg !== undefined && this.lumenEnabled !== wantConfigured) {
      host.setFeatureEnabled(FEATURE_LUMEN_HWRT, wantConfigured);
      this.lumenEnabled = wantConfigured;
      this.lumenFallbackReason = wantConfigured ? null : 'disabled-by-config';
    }
    if (this.lumenEnabled && this.state.sky.found) {
      const params: LumenHwrtRuntimeParams = {
        skyColor: [this.state.sky.color[0], this.state.sky.color[1], this.state.sky.color[2]],
        skyIntensity: this.state.sky.intensity,
      };
      this.lumenHandle.setParams(params);
    }
  }

  notifyTopologyChanged(): void {
    this.taaHandle?.resetHistory();
  }

  resetTemporalHistory(): void {
    this.taaHandle?.resetHistory();
    this.tsrHandle?.resetHistory();
    this.volFogHandle?.resetHistory();
  }

  reset(): void {
    this.atmosphereHandle = undefined;
    this.atmosphereEnabled = false;
    this.gtaoInstalled = false;
    this.gtaoEnabled = false;
    this.ssrInstalled = false;
    this.ssrEnabled = false;
    this.taaHandle = undefined;
    this.taaEnabled = false;
    this.taaBlend = TAA_DEFAULT_BLEND;
    this.smaaInstalled = false;
    this.smaaEnabled = false;
    this.volFogHandle = undefined;
    this.volFogEnabled = false;
    this.lumenHandle = undefined;
    this.lumenEnabled = false;
    this.lumenAttempted = false;
    this.lumenFallbackReason = 'disabled-by-config';
    this.lumenLastError = undefined;
  }
}
