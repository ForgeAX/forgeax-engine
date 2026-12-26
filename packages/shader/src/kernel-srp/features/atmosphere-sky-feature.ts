import {
  buildPreOpaqueAtmosphereBackgroundWgsl,
  withAtmosphereCloudShadowVisibility,
} from '../../kernel/index.js';
import { packFogExclusion } from '../height-fog-range.js';

export { buildPreOpaqueAtmosphereBackgroundWgsl };

// Single-Authority Physical Spherical Atmosphere Sky KernelRenderFeature on KernelRenderGraph:
//   - Consumes `@forgeax/engine-shader` atmosphere modules directly (zero inline WGSL)
//   - Runs Transmittance (256x64), Multi-Scatter (32x32), Distant Sky Light (1x1),
//     Sky-View (192x208), Aerial Perspective LUTs (3D compute on WebGPU; packed rgba32uint
//     2D raster fallback on WebGL2) and IBL cubemap + SH in `'before-opaque'`
//   - Publishes LUT handles + `atmosphereCloudSources` + `atmosphere` bundle onto `targets.extras`
//   - Uses `rgba16float` (never `rgba32float`) render targets on `!supportsCompute` (CAP-P0-11)
//   - Defaults `atmosphere-background` (depth-tested at Reverse-Z DeviceZ == 0.0) and
//     `atmosphere-opaque-composition` to `'after-opaque'` post-opaque & post-`lumen-hwrt`
//     (UE 5.8.1 DeferredShadingRenderer.cpp:2438, 3784; SkyAtmosphereRendering.cpp:2116-2119).

import {
  ATMOSPHERE_BACKGROUND_MSAA_WGSL,
  ATMOSPHERE_BACKGROUND_WGSL,
  ATMOSPHERE_COMPOSE_MSAA_OCCLUSION_WGSL,
  ATMOSPHERE_COMPOSE_MSAA_WGSL,
  ATMOSPHERE_COMPOSE_OCCLUSION_WGSL,
  ATMOSPHERE_COMPOSE_WGSL,
  ATMOSPHERE_CUBEMAP_WGSL,
  ATMOSPHERE_IBL_PREFILTER_WGSL,
  ATMOSPHERE_LUTS_COMPUTE_WGSL,
  ATMOSPHERE_LUTS_FRAGMENT_WGSL,
  buildSkyViewLutBackgroundWgsl,
} from '../../atmosphere-source.js';
import { SKY_SH_WGSL } from '../../embedded-wgsl.js';
import {
  createAtmosphereCompositionBindings,
  type FastComposition,
  fastCompositionEntry,
} from '../atmosphere-composition-bindings.js';
import { extractProjectionNearFar } from '../depth-pyramid.js';
import { groundSolarTransmittance } from '../ground-solar.js';
import type {
  KernelAssetApi,
  KernelGraphFrameResources,
  KernelGraphTextureHandle,
  KernelOwnedAssetApi,
  KernelPipelineTargets,
  KernelRenderFeature,
  KernelRenderFeatureStage,
  KernelRenderGraphBuilderLike,
} from '../kernel-interfaces.js';
import type { BindingSetId, BufferId, ShaderProgramId, TextureId } from '../kernel-primitives.js';
import {
  type KernelError,
  ok,
  type Result,
  TEXTURE_FORMAT_RGBA16_FLOAT,
  TEXTURE_FORMAT_RGBA32_UINT,
} from '../kernel-primitives.js';
import { kernelMat4Invert } from '../math.js';
import type {
  KernelStandardCloudShadow,
  KernelStandardCloudShadowSource,
  KernelStandardLightInput,
  KernelStandardPipelineFrame,
} from '../types.js';
import { LIGHT_SHAFT_OCCLUSION_EXTRA_KEY } from './light-shafts-feature.js';
import { canUseSkyViewLut } from './sky-view-lut.js';

export const ATMOSPHERE_SKY_FEATURE_NAME = 'kernel.atmosphere-sky';
const ATMOSPHERE_BACKGROUND_STAGE_LABEL = 'atmosphere-background';

export { ATMOSPHERE_BACKGROUND_STAGE_LABEL as ATMOSPHERE_BACKGROUND_PASS_NAME };

const ATMOSPHERE_COMPOSITION_STAGE_LABEL = 'atmosphere-opaque-composition';
const VIEW_FOG_SUN_SCATTER_FLOAT = 324;
const VIEW_PRE_EXPOSURE_FLOAT = 327;

export { ATMOSPHERE_COMPOSITION_STAGE_LABEL as ATMOSPHERE_COMPOSITION_PASS_NAME };

const ATMOSPHERE_EXTRAS_SLOT = 'atmosphere';

export { ATMOSPHERE_EXTRAS_SLOT as ATMOSPHERE_EXTRAS_KEY };

const ATMOSPHERE_CLOUD_SOURCES_EXTRAS_SLOT = 'atmosphereCloudSources';

export { ATMOSPHERE_CLOUD_SOURCES_EXTRAS_SLOT as ATMOSPHERE_CLOUD_SOURCES_EXTRAS_KEY };

const ATMOSPHERE_BACKGROUND_PRE_OPAQUE_EXTRA_SLOT = 'atmosphere-background-pre-opaque';

export {
  ATMOSPHERE_BACKGROUND_PRE_OPAQUE_EXTRA_SLOT as ATMOSPHERE_BACKGROUND_PRE_OPAQUE_EXTRA_KEY,
};

const ATMOSPHERE_OPAQUE_FOG_HANDLED_EXTRA_SLOT = 'opaque-fog-handled';

export { ATMOSPHERE_OPAQUE_FOG_HANDLED_EXTRA_SLOT as ATMOSPHERE_OPAQUE_FOG_HANDLED_EXTRA_KEY };

const ATMOSPHERE_LUT_TRANSMITTANCE_SLOT = 'atmo-lut-transmittance';

export { ATMOSPHERE_LUT_TRANSMITTANCE_SLOT as ATMOSPHERE_LUT_TRANSMITTANCE_KEY };

const ATMOSPHERE_LUT_MULTISCATTER_SLOT = 'atmo-lut-multiscatter';

export { ATMOSPHERE_LUT_MULTISCATTER_SLOT as ATMOSPHERE_LUT_MULTISCATTER_KEY };

const ATMOSPHERE_LUT_SKY_VIEW_SLOT = 'atmo-lut-sky-view';

export { ATMOSPHERE_LUT_SKY_VIEW_SLOT as ATMOSPHERE_LUT_SKY_VIEW_KEY };

const ATMOSPHERE_LUT_DISTANT_SLOT = 'atmo-lut-distant';

export { ATMOSPHERE_LUT_DISTANT_SLOT as ATMOSPHERE_LUT_DISTANT_KEY };

const ATMOSPHERE_LUT_AERIAL_PERSPECTIVE_SLOT = 'atmo-lut-aerial-perspective';

export { ATMOSPHERE_LUT_AERIAL_PERSPECTIVE_SLOT as ATMOSPHERE_LUT_AERIAL_PERSPECTIVE_KEY };

const ATMOSPHERE_LUT_AERIAL_TRANSMITTANCE_SLOT = 'atmo-lut-aerial-transmittance';

export { ATMOSPHERE_LUT_AERIAL_TRANSMITTANCE_SLOT as ATMOSPHERE_LUT_AERIAL_TRANSMITTANCE_KEY };

const ATMOSPHERE_LUT_AERIAL_FAST_SLOT = 'atmo-lut-aerial-fast';

export { ATMOSPHERE_LUT_AERIAL_FAST_SLOT as ATMOSPHERE_LUT_AERIAL_FAST_KEY };

const ATMOSPHERE_LUT_PACKED_MEDIUM_SLOT = 'atmo-lut-packed-medium';

export { ATMOSPHERE_LUT_PACKED_MEDIUM_SLOT as ATMOSPHERE_LUT_PACKED_MEDIUM_KEY };

const ATMOSPHERE_LUT_PACKED_AERIAL_SLOT = 'atmo-lut-packed-aerial';

export { ATMOSPHERE_LUT_PACKED_AERIAL_SLOT as ATMOSPHERE_LUT_PACKED_AERIAL_KEY };

const ATMOSPHERE_LUT_PACKED_AERIAL_FAST_SLOT = 'atmo-lut-packed-aerial-fast';

export { ATMOSPHERE_LUT_PACKED_AERIAL_FAST_SLOT as ATMOSPHERE_LUT_PACKED_AERIAL_FAST_KEY };

const GPU_TEX_USAGE_CUBE_IBL = 0x01 | 0x02 | 0x04 | 0x10;
const GPU_TEX_USAGE_LUT_2D_RASTER = 0x04 | 0x10;
const GPU_TEX_USAGE_LUT_2D_COMPUTE = 0x04 | 0x08 | 0x10;
const GPU_TEX_USAGE_AERIAL_3D = 0x04 | 0x08;
const GPU_BUF_USAGE_SH_STORAGE = 0x04 | 0x08 | 0x80;
const SKY_IBL_CUBE_SIZE = 128;
const SKY_IBL_CUBE_MIPS = 8;

/** Canonical `View` UBO size matching `@forgeax/engine-shader` `common.wgsl` (1408 B). */
const VIEW_UNIFORM_FLOATS = 352;
const VIEW_ATMOSPHERE_OFFSET = 292;
const SKY_SH_PACKED_VECTORS = 7;
const SKY_SH_TILE_COUNT = 6 * 16 * 16;
const SKY_SH_REDUCE_ROWS = Math.ceil(SKY_SH_TILE_COUNT / 32);
const SKY_SH_PARTIALS_BYTES = SKY_SH_PACKED_VECTORS * SKY_SH_TILE_COUNT * 16;
const SKY_SH_COEFFS_BYTES = SKY_SH_PACKED_VECTORS * 16;
const SKY_SH_PARAMS_BYTES = new Uint8Array(new Uint32Array([0, 0, 0, 0]).buffer);
/**
 * Altitude quantization step (meters) for the `192x208` sky-view LUT cache key.
 * `atmosphere_observer` clamps ground altitudes `< 1 m` to `1 m`, and `10 m` is
 * `< 0.8%` of Mie scale height (`1200 m`) / `< 0.13%` of Rayleigh scale height (`8000 m`),
 * so ground-level main cameras, reflection probes, and sky-IBL capture share one LUT
 * without thrashing while elevated/orbital cameras immediately get their own bucket.
 */
const SKY_VIEW_ALTITUDE_BUCKET_METERS = 10;

/** Atmosphere LUT handles consumed by volumetric clouds (`targets.extras['atmosphereCloudSources']`). */
export interface KernelGraphAtmosphereCloudSources {
  readonly transmittance: KernelGraphTextureHandle;
  readonly multipleScattering?: KernelGraphTextureHandle | undefined;
  readonly distantSkyLight?: KernelGraphTextureHandle | undefined;
  /** Returns live physical planet radius and atmosphere thickness in meters for cloud `AtmosphereMedium`. */
  readonly getAtmosphereGeometry?:
    | (() => {
        readonly planetRadiusMeters: number;
        readonly atmosphereHeightMeters: number;
      })
    | undefined;
}

/** Pre-opaque atmosphere LUT bundle published on `targets.extras['atmosphere']`. */
export interface KernelGraphAtmosphereBundle {
  readonly supportsCompute: boolean;
  readonly transmittance: KernelGraphTextureHandle;
  readonly multipleScattering: KernelGraphTextureHandle;
  readonly skyView: KernelGraphTextureHandle;
  readonly distantSkyLight: KernelGraphTextureHandle;
  readonly aerialPerspective?: KernelGraphTextureHandle | undefined;
  readonly aerialTransmittance?: KernelGraphTextureHandle | undefined;
  readonly aerialFast?: KernelGraphTextureHandle | undefined;
  readonly packedMedium?: KernelGraphTextureHandle | undefined;
  readonly packedAerial?: KernelGraphTextureHandle | undefined;
  readonly packedAerialFast?: KernelGraphTextureHandle | undefined;
  readonly cloudSources: KernelGraphAtmosphereCloudSources;
  readonly isBackgroundOnly: () => boolean;
  readonly isFastAerialPerspective: () => boolean;
  readonly hasAerialPerspective: () => boolean;
  readonly packViewUniform: (
    out: Float32Array,
    frame: KernelStandardPipelineFrame,
    options?: { readonly ownsOpaqueFog?: boolean | undefined },
  ) => void;
}

/** Both graph owners use the same compose entry points and binding contract.
 * Height fog always receives solar transmittance, even for scalar AP. */
export function bindAtmosphereTransport(
  res: KernelGraphFrameResources,
  b: ReturnType<KernelGraphFrameResources['beginBindingSet']>,
  frame: KernelStandardPipelineFrame,
  fast: boolean,
  trans: KernelGraphTextureHandle,
  multi: KernelGraphTextureHandle,
  distant: KernelGraphTextureHandle,
  volume: KernelGraphTextureHandle | undefined,
  extinction: KernelGraphTextureHandle | undefined,
  packed: KernelGraphTextureHandle | undefined,
): number {
  res.bindTexture(b, 2, trans);
  if (!fast) res.bindTexture(b, 3, multi);
  if (volume !== undefined) {
    res.bindTexture(b, 4, volume);
    if (!fast && extinction !== undefined) res.bindTexture(b, 5, extinction);
  }
  res.bindTexture(b, 6, distant);
  b.bindSampler(7, frame.postSampler);
  if (packed !== undefined) res.bindTexture(b, 8, packed);
  return b.finish();
}

function writeStructuredExtra(targets: KernelPipelineTargets, key: string, value: unknown): void {
  if (typeof targets.setExtra === 'function') {
    targets.setExtra(key, value as KernelGraphTextureHandle);
    return;
  }
  const bag = targets.extras as Record<string, unknown> | undefined;
  if (bag !== undefined) {
    bag[key] = value;
  }
}

/**
 * Publishes all pre-opaque atmosphere LUT handles, `atmosphereCloudSources`, and the structured
 * `atmosphere` bundle onto `targets.extras` for clouds, opaque solar transmittance,
 * `addOpaqueFogPasses`, volumetric fog, and translucent/water fog.
 */
export function publishGraphAtmosphereExtras(
  targets: KernelPipelineTargets,
  bundle: KernelGraphAtmosphereBundle,
): void {
  targets.setExtra?.(ATMOSPHERE_LUT_TRANSMITTANCE_SLOT, bundle.transmittance);
  targets.setExtra?.(ATMOSPHERE_LUT_MULTISCATTER_SLOT, bundle.multipleScattering);
  targets.setExtra?.(ATMOSPHERE_LUT_SKY_VIEW_SLOT, bundle.skyView);
  targets.setExtra?.(ATMOSPHERE_LUT_DISTANT_SLOT, bundle.distantSkyLight);
  if (bundle.aerialPerspective !== undefined) {
    targets.setExtra?.(ATMOSPHERE_LUT_AERIAL_PERSPECTIVE_SLOT, bundle.aerialPerspective);
  }
  if (bundle.aerialTransmittance !== undefined) {
    targets.setExtra?.(ATMOSPHERE_LUT_AERIAL_TRANSMITTANCE_SLOT, bundle.aerialTransmittance);
  }
  if (bundle.aerialFast !== undefined) {
    targets.setExtra?.(ATMOSPHERE_LUT_AERIAL_FAST_SLOT, bundle.aerialFast);
  }
  if (bundle.packedMedium !== undefined) {
    targets.setExtra?.(ATMOSPHERE_LUT_PACKED_MEDIUM_SLOT, bundle.packedMedium);
  }
  if (bundle.packedAerial !== undefined) {
    targets.setExtra?.(ATMOSPHERE_LUT_PACKED_AERIAL_SLOT, bundle.packedAerial);
  }
  if (bundle.packedAerialFast !== undefined) {
    targets.setExtra?.(ATMOSPHERE_LUT_PACKED_AERIAL_FAST_SLOT, bundle.packedAerialFast);
  }
  writeStructuredExtra(targets, ATMOSPHERE_CLOUD_SOURCES_EXTRAS_SLOT, bundle.cloudSources);
  writeStructuredExtra(targets, ATMOSPHERE_EXTRAS_SLOT, bundle);
}

/** Reads the pre-opaque `KernelGraphAtmosphereBundle` published on `targets.extras['atmosphere']`. */
export function readGraphAtmosphereBundle(
  targets: KernelPipelineTargets,
): KernelGraphAtmosphereBundle | undefined {
  const raw = (targets.extras as Record<string, unknown> | undefined)?.[ATMOSPHERE_EXTRAS_SLOT];
  if (raw === undefined || typeof raw !== 'object' || raw === null) return undefined;
  const candidate = raw as Partial<KernelGraphAtmosphereBundle>;
  if (candidate.transmittance === undefined || candidate.distantSkyLight === undefined) {
    return undefined;
  }
  return candidate as KernelGraphAtmosphereBundle;
}

/**
 * Reads `atmosphereCloudSources` from `targets.extras['atmosphereCloudSources']`, falling back
 * to `targets.extras['atmosphere']` or individual `atmo-lut-*` keys.
 */
export function readGraphAtmosphereCloudSources(
  targets: KernelPipelineTargets,
): KernelGraphAtmosphereCloudSources | undefined {
  const extras = targets.extras as Record<string, unknown> | undefined;
  if (extras === undefined) return undefined;
  const direct = extras[ATMOSPHERE_CLOUD_SOURCES_EXTRAS_SLOT] as
    | Partial<KernelGraphAtmosphereCloudSources>
    | undefined;
  if (direct?.transmittance !== undefined) {
    return direct as KernelGraphAtmosphereCloudSources;
  }
  const bundle = readGraphAtmosphereBundle(targets);
  if (bundle !== undefined) return bundle.cloudSources;
  const transmittance = targets.extras?.[ATMOSPHERE_LUT_TRANSMITTANCE_SLOT];
  if (transmittance === undefined) return undefined;
  return {
    transmittance,
    multipleScattering: targets.extras?.[ATMOSPHERE_LUT_MULTISCATTER_SLOT],
    distantSkyLight: targets.extras?.[ATMOSPHERE_LUT_DISTANT_SLOT],
  };
}

interface AtmosphereBackgroundAwareFeature<Frame> extends KernelRenderFeature<Frame> {
  readonly drawsPreOpaqueBackground?: (() => boolean) | boolean | undefined;
}

/**
 * Returns `true` when an active `kernel.atmosphere-sky` feature is configured to draw
 * `atmosphere-background` pre-opaque (`stage === 'before-opaque'`), so `standard-graph.ts`
 * preserves the painted sky via `loadOp: 'load'` on `main` / `g-buffer`.
 */
export function hasPreOpaqueAtmosphereBackground<Frame>(
  features: readonly KernelRenderFeature<Frame>[],
  name = ATMOSPHERE_SKY_FEATURE_NAME,
): boolean {
  for (let i = 0; i < features.length; i++) {
    const f = features[i] as AtmosphereBackgroundAwareFeature<Frame> | undefined;
    if (f === undefined || f.enabled === false || f.name !== name || f.stage !== 'before-opaque') {
      continue;
    }
    if (typeof f.drawsPreOpaqueBackground === 'function') {
      if (f.drawsPreOpaqueBackground()) return true;
      continue;
    }
    if (f.drawsPreOpaqueBackground === false) continue;
    return true;
  }
  return false;
}

export interface AtmosphereSkyKernelFeatureOptions {
  readonly name?: string | undefined;
  /**
   * Stage override for LUTs and `atmosphere-background`.
   * When omitted (UE 5.8.1 default), LUTs run in `'before-opaque'` and sky background +
   * aerial composition run in `'after-opaque'` (post-opaque & post-`lumen-hwrt`).
   * Pass `'before-opaque'` explicitly to opt into legacy pre-opaque background drawing.
   */
  readonly stage?: KernelRenderFeatureStage | undefined;
  /** Stage for post-opaque sky background & `atmosphere-opaque-composition` (default: `'after-opaque'`). */
  readonly aerialStage?: KernelRenderFeatureStage | undefined;
  readonly hdrFormat?: GPUTextureFormat | undefined;
  readonly supportsCompute?: boolean | undefined;
  /**
   * When `true`, `atmosphere-opaque-composition` also applies analytic height fog to opaque
   * pixels (`fogSky.y = 0`) instead of restricting fog to sky pixels (`fogSky.y = 1`).
   */
  readonly ownsOpaqueFog?: boolean | undefined;
  /** Direction pointing TOWARD the sun. Defaults to the primary directional light in `frame.lights`. */
  readonly sunDirection?: readonly [number, number, number] | undefined;
  /** Outer-space solar RGB color override. Defaults to the primary directional light's `color`. */
  readonly sunColor?: readonly [number, number, number] | undefined;
  /** Outer-space solar illuminance override. Defaults to the primary directional light's `intensity`. */
  readonly sunIntensity?: number | undefined;
  /** UE 5.8.1 `USkyAtmosphereComponent::SkyLuminanceFactor` RGB scale (default `[1, 1, 1]`). */
  readonly skyLuminanceFactor?: readonly [number, number, number] | undefined;
  readonly turbidity?: number | undefined;
  readonly mieAnisotropy?: number | undefined;
  readonly groundColor?: readonly [number, number, number] | undefined;
  readonly exposureScale?: number | undefined;
  readonly sunAngularRadius?: number | undefined;
  readonly physical?: boolean | undefined;
  readonly planetRadius?: number | undefined;
  readonly atmosphereHeight?: number | undefined;
  readonly rayleighScattering?: readonly [number, number, number] | undefined;
  readonly rayleighScaleHeight?: number | undefined;
  readonly mieScattering?: number | undefined;
  readonly mieAbsorption?: number | undefined;
  readonly mieScaleHeight?: number | undefined;
  readonly absorption?: readonly [number, number, number] | undefined;
  readonly absorptionPeakHeight?: number | undefined;
  readonly absorptionHalfWidth?: number | undefined;
  readonly multipleScattering?: number | undefined;
  readonly aerialPerspectiveDistanceScale?: number | undefined;
  readonly aerialPerspectiveStartDepth?: number | undefined;
  readonly aerialPerspectiveQuality?: 'rgb' | 'fast' | undefined;
  /** Fixed at graph resource creation, independent of transitions between RGB and fast. */
  readonly fastAerialDepth?: 4 | 16 | undefined;
  readonly sampleCountMaxPerSlice?: number | undefined;
  readonly skyAtmosphereAffectsHeightFog?: boolean | undefined;
  readonly backgroundOnly?: boolean | undefined;
  readonly enabled?: boolean | undefined;
}

export type AtmosphereSkyRuntimeParams = Partial<
  Omit<
    AtmosphereSkyKernelFeatureOptions,
    'name' | 'stage' | 'hdrFormat' | 'enabled' | 'fastAerialDepth'
  >
>;

export interface AtmosphereSkyIblBinding {
  readonly skySh?: Float32Array | undefined;
  readonly textureId: TextureId;
  readonly mipCount: number;
}

/** Pre-opaque atmosphere inputs handed to volumetric clouds when capturing into the SkyLight cubemap. */
export interface AtmosphereCloudSkyCaptureInput {
  readonly transmittance: KernelGraphTextureHandle;
  readonly distantSkyLight: KernelGraphTextureHandle;
  readonly planetRadiusMeters: number;
  readonly atmosphereHeightMeters: number;
}

/** Shader and binding set prepared once per SkyLight cubemap capture for all 6 cube faces. */
export interface AtmosphereCloudSkyCapturePrepared {
  readonly shader: ShaderProgramId;
  readonly bindings: BindingSetId;
}

/**
 * Optional volumetric-cloud capture hook consumed by the SkyLight cubemap pass (`ibl-cloud-face-*`),
 * mirroring UE 5.9 `ReflectionEnvironmentRealTimeCapture.cpp` (SkyAtmosphere + VolumetricCloud
 * rendered into the SkyLight cubemap prior to SH projection and specular mip filtering).
 */
export interface AtmosphereCloudSkyCaptureSource {
  getSignature(cameraPosition?: readonly [number, number, number]): string | undefined;
  prepare(
    frame: KernelStandardPipelineFrame,
    resources: KernelGraphFrameResources,
    atmosphere: AtmosphereCloudSkyCaptureInput,
  ): AtmosphereCloudSkyCapturePrepared | undefined;
}

export interface AtmosphereSkyKernelFeatureHandle {
  readonly feature: KernelRenderFeature<KernelStandardPipelineFrame>;
  readonly aerialFeature?: KernelRenderFeature<KernelStandardPipelineFrame> | undefined;
  readonly iblFeature?: KernelRenderFeature<KernelStandardPipelineFrame> | undefined;
  setSunDirection(dir: readonly [number, number, number]): void;
  setParams(params: AtmosphereSkyRuntimeParams): void;
  getSnapshot?(): AtmosphereSkyRuntimeParams;
  syncIbl?(
    active: boolean,
    signature: string | undefined,
    useSh?: boolean,
  ): { readonly binding: AtmosphereSkyIblBinding | undefined; readonly needsEnable: boolean };
  /**
   * The cloud shadow the physical atmosphere's sunlight is attenuated by along each view ray,
   * asked once per frame for the view's camera; undefined for none.
   */
  setCloudShadowSource(source: KernelStandardCloudShadowSource | undefined): void;
  /**
   * Optional volumetric cloud source composited into the real-time SkyLight cubemap right after
   * the physical sky faces and before SH projection and specular mipmap filtering.
   */
  setCloudSkyCaptureSource?(source: AtmosphereCloudSkyCaptureSource | undefined): void;
  /** Re-evaluates the SkyLight IBL cache key after per-frame cloud sync so cloud changes take effect immediately. */
  refreshIblIfCloudChanged?(cameraPosition?: readonly [number, number, number]): void;
  dispose(): void;
}

function findPrimaryDirectionalLight(
  frame: KernelStandardPipelineFrame,
): KernelStandardLightInput | undefined {
  const lights = frame.lights;
  if (lights === undefined) return undefined;
  for (let i = 0; i < lights.length; i++) {
    const l = lights[i];
    if (l?.kind === 'directional') return l;
  }
  return undefined;
}

function resolveSunFromFrame(
  frame: KernelStandardPipelineFrame,
  explicitDir: readonly [number, number, number] | undefined,
  outDir: [number, number, number],
): KernelStandardLightInput | undefined {
  const primaryLight = findPrimaryDirectionalLight(frame);
  if (explicitDir !== undefined) {
    outDir[0] = explicitDir[0];
    outDir[1] = explicitDir[1];
    outDir[2] = explicitDir[2];
    return primaryLight;
  }
  if (primaryLight?.direction !== undefined) {
    outDir[0] = -primaryLight.direction[0];
    outDir[1] = -primaryLight.direction[1];
    outDir[2] = -primaryLight.direction[2];
    return primaryLight;
  }
  outDir[0] = 0.45;
  outDir[1] = 0.65;
  outDir[2] = 0.6;
  return primaryLight;
}

interface AtmosphereMutableState {
  explicitSunDir: readonly [number, number, number] | undefined;
  explicitSunColor: readonly [number, number, number] | undefined;
  explicitSunIntensity: number | undefined;
  sunColor: readonly [number, number, number];
  sunIntensity: number;
  skyLuminanceFactor: readonly [number, number, number];
  turbidity: number;
  mieAnisotropy: number;
  groundColor: readonly [number, number, number];
  exposureScale: number;
  sunAngularRadius: number;
  physical: boolean;
  planetRadius: number;
  atmosphereHeight: number;
  rayleighScattering: readonly [number, number, number];
  rayleighScaleHeight: number;
  mieScattering: number;
  mieAbsorption: number;
  mieScaleHeight: number;
  absorption: readonly [number, number, number];
  absorptionPeakHeight: number;
  absorptionHalfWidth: number;
  multipleScattering: number;
  aerialPerspectiveDistanceScale: number;
  aerialPerspectiveStartDepth: number;
  aerialPerspectiveQuality: 'rgb' | 'fast';
  readonly fastAerialDepth: 4 | 16;
  sampleCountMaxPerSlice: number;
  skyAtmosphereAffectsHeightFog: boolean;
  backgroundOnly: boolean;
}

function createInitialAtmosphereSunState(options: AtmosphereSkyKernelFeatureOptions) {
  return {
    explicitSunDir: options.sunDirection,
    explicitSunColor: options.sunColor,
    explicitSunIntensity: options.sunIntensity,
    sunColor: options.sunColor ?? ([1.0, 1.0, 1.0] as const),
    sunIntensity: options.sunIntensity ?? 1.8,
    skyLuminanceFactor: options.skyLuminanceFactor ?? ([1.0, 1.0, 1.0] as const),
    turbidity: options.turbidity ?? 2.2,
    mieAnisotropy: options.mieAnisotropy ?? 0.8,
    groundColor: options.groundColor ?? ([0.4, 0.4, 0.4] as const),
    exposureScale: options.exposureScale ?? 1.0,
    sunAngularRadius: options.sunAngularRadius ?? 0.004675,
    physical: options.physical !== false,
    backgroundOnly: options.backgroundOnly === true,
  };
}

function createInitialAtmosphereMediumState(options: AtmosphereSkyKernelFeatureOptions) {
  return {
    planetRadius: options.planetRadius ?? 6_360_000,
    atmosphereHeight: options.atmosphereHeight ?? 60_000,
    rayleighScattering: options.rayleighScattering ?? ([5.802e-6, 13.558e-6, 33.1e-6] as const),
    rayleighScaleHeight: options.rayleighScaleHeight ?? 8_000,
    mieScattering: options.mieScattering ?? 3.996e-6,
    mieAbsorption: options.mieAbsorption ?? 0.444e-6,
    mieScaleHeight: options.mieScaleHeight ?? 1_200,
    absorption: options.absorption ?? ([0.65e-6, 1.881e-6, 0.085e-6] as const),
    absorptionPeakHeight: options.absorptionPeakHeight ?? 25_000,
    absorptionHalfWidth: options.absorptionHalfWidth ?? 15_000,
    multipleScattering: options.multipleScattering ?? 1,
    aerialPerspectiveDistanceScale: options.aerialPerspectiveDistanceScale ?? 1,
    // UE 5.8.1 USkyAtmosphereComponent::AerialPerspectiveStartDepth = 0.1 km (100 m).
    aerialPerspectiveStartDepth: options.aerialPerspectiveStartDepth ?? 100,
    aerialPerspectiveQuality: options.aerialPerspectiveQuality ?? ('rgb' as const),
    fastAerialDepth: options.fastAerialDepth ?? (16 as const),
    sampleCountMaxPerSlice: options.sampleCountMaxPerSlice ?? 2,
    skyAtmosphereAffectsHeightFog: options.skyAtmosphereAffectsHeightFog ?? true,
  };
}

function createInitialAtmosphereState(
  options: AtmosphereSkyKernelFeatureOptions,
): AtmosphereMutableState {
  // Defaults aligned to UE 5.8.1 USkyAtmosphereComponent (SkyAtmosphereComponent.cpp:95-137).
  return {
    ...createInitialAtmosphereSunState(options),
    ...createInitialAtmosphereMediumState(options),
  };
}

function applySunAndSurfaceParams(
  state: AtmosphereMutableState,
  p: AtmosphereSkyRuntimeParams,
): void {
  if (p.sunDirection !== undefined) state.explicitSunDir = p.sunDirection;
  if (p.sunColor !== undefined) {
    state.explicitSunColor = p.sunColor;
    state.sunColor = p.sunColor;
  }
  if (p.sunIntensity !== undefined) {
    state.explicitSunIntensity = p.sunIntensity;
    state.sunIntensity = p.sunIntensity;
  }
  if (p.skyLuminanceFactor !== undefined) state.skyLuminanceFactor = p.skyLuminanceFactor;
  if (p.turbidity !== undefined) state.turbidity = p.turbidity;
  if (p.mieAnisotropy !== undefined) state.mieAnisotropy = p.mieAnisotropy;
  if (p.groundColor !== undefined) state.groundColor = p.groundColor;
  if (p.exposureScale !== undefined) state.exposureScale = p.exposureScale;
  if (p.sunAngularRadius !== undefined) state.sunAngularRadius = p.sunAngularRadius;
  if (p.physical !== undefined) state.physical = p.physical;
  if (p.backgroundOnly !== undefined) state.backgroundOnly = p.backgroundOnly;
}

function applyMediumOpticsParams(
  state: AtmosphereMutableState,
  p: AtmosphereSkyRuntimeParams,
): void {
  if (p.planetRadius !== undefined) state.planetRadius = p.planetRadius;
  if (p.atmosphereHeight !== undefined) state.atmosphereHeight = p.atmosphereHeight;
  if (p.rayleighScattering !== undefined) state.rayleighScattering = p.rayleighScattering;
  if (p.rayleighScaleHeight !== undefined) state.rayleighScaleHeight = p.rayleighScaleHeight;
  if (p.mieScattering !== undefined) state.mieScattering = p.mieScattering;
  if (p.mieAbsorption !== undefined) state.mieAbsorption = p.mieAbsorption;
  if (p.mieScaleHeight !== undefined) state.mieScaleHeight = p.mieScaleHeight;
  if (p.absorption !== undefined) state.absorption = p.absorption;
  if (p.absorptionPeakHeight !== undefined) state.absorptionPeakHeight = p.absorptionPeakHeight;
  if (p.absorptionHalfWidth !== undefined) state.absorptionHalfWidth = p.absorptionHalfWidth;
  if (p.multipleScattering !== undefined) state.multipleScattering = p.multipleScattering;
  if (p.aerialPerspectiveDistanceScale !== undefined) {
    state.aerialPerspectiveDistanceScale = p.aerialPerspectiveDistanceScale;
  }
  if (p.aerialPerspectiveStartDepth !== undefined) {
    state.aerialPerspectiveStartDepth = Math.max(0, p.aerialPerspectiveStartDepth);
  }
  if (p.sampleCountMaxPerSlice !== undefined)
    state.sampleCountMaxPerSlice = p.sampleCountMaxPerSlice;
  if (p.skyAtmosphereAffectsHeightFog !== undefined)
    state.skyAtmosphereAffectsHeightFog = p.skyAtmosphereAffectsHeightFog;
  if (p.aerialPerspectiveQuality !== undefined) {
    state.aerialPerspectiveQuality = p.aerialPerspectiveQuality;
  }
}

/**
 * Packs the canonical 1408-byte `@forgeax/engine-shader` `struct View` UBO (including
 * `AtmosphereMedium` at floats `[292..315]` and `atmosphereControl` at `[316..319]`) so every
 * canonical atmosphere WGSL shader executes directly on the single View ABI.
 */
function packAtmosphereCloudShadowUniform(
  out: Float32Array,
  cloudShadow: KernelStandardCloudShadow | undefined,
  captureOriginZero: boolean,
  pvt: readonly [number, number, number] | undefined,
): void {
  if (captureOriginZero || cloudShadow === undefined) return;
  out[240] = cloudShadow.origin[0] + (pvt?.[0] ?? 0);
  out[241] = cloudShadow.origin[1] + (pvt?.[1] ?? 0);
  out[242] = cloudShadow.origin[2] + (pvt?.[2] ?? 0);
  out[243] = cloudShadow.depthMeters;
  out.set(cloudShadow.right, 244);
  out[247] = cloudShadow.strength;
  out.set(cloudShadow.up, 248);
  out[252] = cloudShadow.extentMeters;
  out[253] = cloudShadow.strength;
  out[254] = 0;
  out[255] = 2;
}

function packAtmosphereComposeFogUniform(
  out: Float32Array,
  frame: KernelStandardPipelineFrame,
  captureOriginZero: boolean,
  pvt: readonly [number, number, number] | undefined,
): void {
  const fog = frame.fog;
  if (captureOriginZero || fog === undefined || fog.mode === 'none') {
    out[289] = 0;
    out[320] = 1;
    out[321] = 1;
    return;
  }
  const fogColor = fog.color;
  out[284] = fogColor[0];
  out[285] = fogColor[1];
  out[286] = fogColor[2];
  const maxOp = fog.maxOpacity ?? 1;
  if (fog.mode === 'linear') {
    out[287] = fog.far ?? 100;
    out[288] = fog.near ?? 1;
    out[289] = -maxOp;
  } else if (fog.mode === 'exp2') {
    out[287] = -(fog.density ?? 0);
    out[288] = 0;
    out[289] = maxOp;
  } else {
    const falloff = fog.heightFalloff ?? 0;
    const heightShift =
      pvt !== undefined && falloff !== 0
        ? Math.exp(Math.max(-60, Math.min(60, falloff * pvt[1])))
        : 1;
    out[287] = (fog.density ?? 0) * heightShift;
    out[288] = falloff;
    out[289] = maxOp;
  }
  out[290] = 0;
  out[291] = frame.elapsedSeconds ?? 0;
  out[320] = fog.skyOpacity ?? 1;
  out[VIEW_FOG_SUN_SCATTER_FLOAT] = Math.max(0, fog.sunScatter ?? 0);
  // Standard opaque passes already applied height fog; restrict compose fog to sky (`depth <= 0`).
  out[321] = 1;
}

function isOrthoAtmosphereProjection(
  camera: KernelStandardPipelineFrame['camera'],
  vp: Float32Array,
  isOrthoRange: number,
): boolean {
  if (camera.projection === 'orthographic' || isOrthoRange > 0.5) return true;
  if (vp.length < 16) return false;
  return (
    Math.abs(vp[3] ?? 0) < 1e-6 &&
    Math.abs(vp[7] ?? 0) < 1e-6 &&
    Math.abs(vp[11] ?? 0) < 1e-6 &&
    Math.abs((vp[15] ?? 0) - 1) < 1e-4
  );
}

function packAtmosphereSunAndCamera(
  out: Float32Array,
  frame: KernelStandardPipelineFrame,
  state: AtmosphereMutableState,
  sunDirScratch: [number, number, number],
  captureOriginZero: boolean,
): void {
  const primaryLight = resolveSunFromFrame(frame, state.explicitSunDir, sunDirScratch);
  const sl = Math.hypot(sunDirScratch[0], sunDirScratch[1], sunDirScratch[2]) || 1;
  // View.lightDir points FROM the light TOWARD the scene (`-sunDir`).
  out[16] = -sunDirScratch[0] / sl;
  out[17] = -sunDirScratch[1] / sl;
  out[18] = -sunDirScratch[2] / sl;
  out[19] = 0;

  // Couple outer-space illuminance & RGB color to the scene's primary directional light
  // (UE 5.8.1 GetOuterSpaceIlluminance()) unless explicitly overridden by caller options.
  const sunColor = state.explicitSunColor ?? primaryLight?.color ?? state.sunColor;
  const sunIntensity = state.explicitSunIntensity ?? primaryLight?.intensity ?? state.sunIntensity;
  const lumFactor = state.skyLuminanceFactor;
  const scale = sunIntensity * (captureOriginZero ? 1.0 : state.exposureScale);
  out[20] = sunColor[0] * scale * lumFactor[0];
  out[21] = sunColor[1] * scale * lumFactor[1];
  out[22] = sunColor[2] * scale * lumFactor[2];
  out[23] = frame.width;

  if (!captureOriginZero) {
    out[24] = frame.camera.position[0];
    out[25] = frame.camera.position[1];
    out[26] = frame.camera.position[2];
  }
  out[27] = frame.height;
}

function packAtmosphereMediumAndControl(
  out: Float32Array,
  state: AtmosphereMutableState,
  pvt: readonly [number, number, number] | undefined,
  captureOriginZero: boolean,
): void {
  // Canonical `AtmosphereMedium` at floats `[292..315]` (SI m -> km / m^-1 -> km^-1).
  const off = VIEW_ATMOSPHERE_OFFSET;
  out[off + 0] = (pvt?.[0] ?? 0) * 0.001;
  out[off + 1] = (pvt?.[1] ?? 0) * 0.001;
  out[off + 2] = (pvt?.[2] ?? 0) * 0.001;
  out[off + 3] = state.planetRadius * 0.001;
  out[off + 4] = state.rayleighScattering[0] * 1000;
  out[off + 5] = state.rayleighScattering[1] * 1000;
  out[off + 6] = state.rayleighScattering[2] * 1000;
  out[off + 7] = state.rayleighScaleHeight * 0.001;
  out[off + 8] = state.mieScattering * 1000;
  out[off + 9] = state.mieAbsorption * 1000;
  out[off + 10] = state.mieScaleHeight * 0.001;
  out[off + 11] = state.mieAnisotropy;
  out[off + 12] = state.absorption[0] * 1000;
  out[off + 13] = state.absorption[1] * 1000;
  out[off + 14] = state.absorption[2] * 1000;
  out[off + 15] = state.absorptionPeakHeight * 0.001;
  out[off + 16] = state.groundColor[0];
  out[off + 17] = state.groundColor[1];
  out[off + 18] = state.groundColor[2];
  out[off + 19] = state.absorptionHalfWidth * 0.001;
  out[off + 20] = state.atmosphereHeight * 0.001;
  out[off + 21] = state.multipleScattering;
  out[off + 22] = Math.max(0, state.aerialPerspectiveStartDepth * 0.001);
  out[off + 23] = state.aerialPerspectiveDistanceScale;

  // `atmosphereControl` at floats `[316..319]`.
  const isFast = state.aerialPerspectiveQuality === 'fast';
  const aerialEnabled = !state.backgroundOnly && state.aerialPerspectiveDistanceScale > 0;
  out[316] = isFast ? -state.sampleCountMaxPerSlice : 0.0;
  out[317] = captureOriginZero ? 0.0 : state.sunAngularRadius;
  out[318] = 96.0;
  out[319] =
    (aerialEnabled ? 1 : 0) |
    2 |
    (state.skyAtmosphereAffectsHeightFog ? 0 : 8) |
    (isFast ? 16 | (state.fastAerialDepth << 8) : 0);
}

export function packAtmosphereViewUniform(
  out: Float32Array,
  frame: KernelStandardPipelineFrame,
  state: AtmosphereMutableState,
  invVpScratch: Float32Array,
  sunDirScratch: [number, number, number],
  captureOriginZero = false,
  cloudShadow?: KernelStandardCloudShadow | undefined,
  useJitteredViewProj = false,
): void {
  out.fill(0);
  const vp = useJitteredViewProj
    ? frame.camera.viewProj
    : (frame.camera.unjitteredViewProj ?? frame.camera.viewProj);
  if (vp.length >= 16) {
    out.set(vp.subarray(0, 16), 0);
    kernelMat4Invert(vp, invVpScratch);
    out.set(invVpScratch, 44);
  } else {
    out[0] = out[5] = out[10] = out[15] = 1;
    out[44] = out[49] = out[54] = out[59] = 1;
  }

  packAtmosphereSunAndCamera(out, frame, state, sunDirScratch, captureOriginZero);

  const projRange = extractProjectionNearFar(frame.camera);
  const isOrtho = isOrthoAtmosphereProjection(frame.camera, vp, projRange.isOrtho);
  out[228] = projRange.near;
  out[229] = projRange.far;
  out[230] = captureOriginZero || !isOrtho ? 0 : 1;
  out[231] = 0;

  const pvt = captureOriginZero ? undefined : frame.camera.preViewTranslation;
  packAtmosphereCloudShadowUniform(out, cloudShadow, captureOriginZero, pvt);
  packAtmosphereComposeFogUniform(out, frame, captureOriginZero, pvt);
  packAtmosphereMediumAndControl(out, state, pvt, captureOriginZero);

  out[VIEW_PRE_EXPOSURE_FLOAT] =
    !captureOriginZero &&
    frame.preExposure !== undefined &&
    Number.isFinite(frame.preExposure) &&
    frame.preExposure > 0
      ? frame.preExposure
      : 1.0;
  out[351] = frame.camera.fogStartsAtMirror === true ? 1 : 0;
  if (
    !captureOriginZero &&
    frame.camera.fogStartsAtMirror === true &&
    frame.camera.clippingPlane !== undefined
  ) {
    out[256] = frame.camera.clippingPlane[0];
    out[257] = frame.camera.clippingPlane[1];
    out[258] = frame.camera.clippingPlane[2];
    out[259] = frame.camera.clippingPlane[3];
    out[280] = 1;
  }
}

const SKY_SH_CACHE_MAX_ENTRIES = 4;

// At most one outstanding copy per sky. A changing sun never waits for readback.
// Only the exact submitted, currently requested sky can replace the cube fallback.
// A tiny bounded cache (<= 4 signatures, 448 bytes) avoids a 1-frame SH fallback pop
// when toggling back to an already-verified atmosphere signature (A -> B -> A).
export class SubmittedSkyIrradiance {
  private ticket: number | undefined;
  private owner: string | undefined;
  private terms: Float32Array | undefined;
  private readonly cache = new Map<string, Float32Array>();

  getCached(signature: string | undefined): Float32Array | undefined {
    return signature === undefined ? undefined : this.cache.get(signature);
  }

  resolve(
    assets: Pick<KernelAssetApi, 'beginReadBuffer' | 'pollReadBuffer'>,
    buffer: BufferId | undefined,
    stableSignature: string | undefined,
  ): Float32Array | undefined {
    if (this.ticket !== undefined) {
      const bytes = assets.pollReadBuffer?.(this.ticket);
      if (bytes === undefined) return this.getCached(stableSignature);
      this.ticket = undefined;
      if (this.owner !== undefined && bytes.byteLength === SKY_SH_COEFFS_BYTES) {
        const values = new Float32Array(bytes.slice().buffer);
        if (values.every(Number.isFinite)) {
          if (this.cache.size >= SKY_SH_CACHE_MAX_ENTRIES && !this.cache.has(this.owner)) {
            const oldest = this.cache.keys().next().value;
            if (oldest !== undefined) this.cache.delete(oldest);
          }
          this.cache.set(this.owner, values);
          if (this.owner === stableSignature) this.terms = values;
        }
      }
    }
    if (this.owner !== stableSignature) {
      this.owner = stableSignature;
      this.terms = this.getCached(stableSignature);
      if (
        this.terms === undefined &&
        stableSignature !== undefined &&
        buffer !== undefined &&
        assets.pollReadBuffer !== undefined
      ) {
        this.ticket = assets.beginReadBuffer?.(buffer, SKY_SH_COEFFS_BYTES);
      }
    }
    return this.terms;
  }
}

interface SkyShResources {
  shPartialsBufId?: BufferId | undefined;
  shCoeffsBufId?: BufferId | undefined;
  shPartialsTexId?: TextureId | undefined;
  shReducedTexId?: TextureId | undefined;
  shFinishTexId?: TextureId | undefined;
}

interface SkyShShaderGetters {
  readonly getShComputeProjectShader: () => ShaderProgramId | undefined;
  readonly getShComputeReduceShader: () => ShaderProgramId | undefined;
  readonly getShRasterProjectShader: () => ShaderProgramId | undefined;
  readonly getShRasterReduceShader: () => ShaderProgramId | undefined;
  readonly getShRasterFinishShader: () => ShaderProgramId | undefined;
}

function ensureSkyShComputeResources(
  assets: KernelAssetApi & Partial<KernelOwnedAssetApi>,
  prefix: string,
  resources: SkyShResources,
  shaders: SkyShShaderGetters,
): boolean {
  if (resources.shPartialsBufId !== undefined && resources.shCoeffsBufId !== undefined) {
    return true;
  }
  if (
    shaders.getShComputeProjectShader() === undefined ||
    shaders.getShComputeReduceShader() === undefined ||
    typeof assets.createBuffer !== 'function'
  ) {
    return false;
  }
  if (resources.shPartialsBufId === undefined) {
    const partials = assets.createBuffer({
      size: SKY_SH_PARTIALS_BYTES,
      usage: GPU_BUF_USAGE_SH_STORAGE,
      label: `${prefix}.ibl-sh-partials`,
    });
    if (!partials.ok) return false;
    resources.shPartialsBufId = partials.value;
  }
  if (resources.shCoeffsBufId === undefined) {
    const coeffs = assets.createBuffer({
      size: SKY_SH_COEFFS_BYTES,
      usage: GPU_BUF_USAGE_SH_STORAGE,
      label: `${prefix}.ibl-sh-coeffs`,
    });
    if (!coeffs.ok) return false;
    resources.shCoeffsBufId = coeffs.value;
  }
  return true;
}

function ensureSkyShRasterResources(
  assets: KernelAssetApi & Partial<KernelOwnedAssetApi>,
  prefix: string,
  resources: SkyShResources,
  shaders: SkyShShaderGetters,
): boolean {
  if (
    resources.shPartialsTexId !== undefined &&
    resources.shReducedTexId !== undefined &&
    resources.shFinishTexId !== undefined
  ) {
    return true;
  }
  if (
    shaders.getShRasterProjectShader() === undefined ||
    shaders.getShRasterReduceShader() === undefined ||
    shaders.getShRasterFinishShader() === undefined ||
    typeof assets.createTexture !== 'function'
  ) {
    return false;
  }
  if (resources.shPartialsTexId === undefined) {
    const res = assets.createTexture({
      width: SKY_SH_PACKED_VECTORS,
      height: SKY_SH_TILE_COUNT,
      format: TEXTURE_FORMAT_RGBA16_FLOAT,
      usage: GPU_TEX_USAGE_LUT_2D_RASTER,
      mipLevelCount: 1,
      arrayLayerCount: 1,
      label: `${prefix}.ibl-sh-partials-tex`,
    });
    if (!res.ok) return false;
    resources.shPartialsTexId = res.value;
  }
  if (resources.shReducedTexId === undefined) {
    const res = assets.createTexture({
      width: SKY_SH_PACKED_VECTORS,
      height: SKY_SH_REDUCE_ROWS,
      format: TEXTURE_FORMAT_RGBA16_FLOAT,
      usage: GPU_TEX_USAGE_LUT_2D_RASTER,
      mipLevelCount: 1,
      arrayLayerCount: 1,
      label: `${prefix}.ibl-sh-reduced-tex`,
    });
    if (!res.ok) return false;
    resources.shReducedTexId = res.value;
  }
  if (resources.shFinishTexId === undefined) {
    const res = assets.createTexture({
      width: SKY_SH_PACKED_VECTORS,
      height: 1,
      format: TEXTURE_FORMAT_RGBA16_FLOAT,
      usage: GPU_TEX_USAGE_CUBE_IBL,
      mipLevelCount: 1,
      arrayLayerCount: 1,
      label: `${prefix}.ibl-sh-tex`,
    });
    if (!res.ok) return false;
    resources.shFinishTexId = res.value;
  }
  return true;
}

function ensureSkyShResources(
  assets: KernelAssetApi & Partial<KernelOwnedAssetApi>,
  supportsCompute: boolean,
  prefix: string,
  resources: SkyShResources,
  shaders: SkyShShaderGetters,
): boolean {
  return supportsCompute
    ? ensureSkyShComputeResources(assets, prefix, resources, shaders)
    : ensureSkyShRasterResources(assets, prefix, resources, shaders);
}

function disposeSkyShResources(
  assets: KernelAssetApi & Partial<KernelOwnedAssetApi>,
  resources: SkyShResources,
): void {
  if (resources.shPartialsTexId !== undefined) assets.destroyTexture?.(resources.shPartialsTexId);
  resources.shPartialsTexId = undefined;
  if (resources.shReducedTexId !== undefined) assets.destroyTexture?.(resources.shReducedTexId);
  resources.shReducedTexId = undefined;
  if (resources.shFinishTexId !== undefined) assets.destroyTexture?.(resources.shFinishTexId);
  resources.shFinishTexId = undefined;
  if (resources.shPartialsBufId !== undefined) assets.destroyBuffer?.(resources.shPartialsBufId);
  resources.shPartialsBufId = undefined;
  if (resources.shCoeffsBufId !== undefined) assets.destroyBuffer?.(resources.shCoeffsBufId);
  resources.shCoeffsBufId = undefined;
}

interface InstallSkyShPassesInput {
  readonly prefix: string;
  readonly supportsCompute: boolean;
  readonly cubeHandle: KernelGraphTextureHandle;
  readonly getCubeId: () => TextureId | undefined;
  readonly isDirty: () => boolean;
  readonly resources: SkyShResources;
  readonly shaders: SkyShShaderGetters;
}

function installSkyShComputePasses(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  input: InstallSkyShPassesInput,
): Result<void, KernelError> {
  const projShader = input.shaders.getShComputeProjectShader();
  const redShader = input.shaders.getShComputeReduceShader();
  if (
    projShader === undefined ||
    redShader === undefined ||
    input.resources.shPartialsBufId === undefined ||
    input.resources.shCoeffsBufId === undefined
  ) {
    return ok(undefined);
  }
  let shProjBg = 0;
  const shProjPass = builder.addComputePass(`${input.prefix}.ibl-sh-project`, {
    when: () =>
      input.isDirty() &&
      input.getCubeId() !== undefined &&
      input.resources.shPartialsBufId !== undefined,
    textureReads: [input.cubeHandle],
    prepare: (frame, res) => {
      const cubeId = input.getCubeId();
      const partialsBuf = input.resources.shPartialsBufId;
      if (cubeId === undefined || partialsBuf === undefined) {
        shProjBg = 0;
        return;
      }
      const pSlice = res.writeUniform(SKY_SH_PARAMS_BYTES);
      shProjBg = res
        .beginBindingSet()
        .bindTextureView(0, cubeId, { dimension: 'cube', baseArrayLayer: 0 })
        .bindSampler(1, frame.postSampler)
        .bindUniformSlice(2, pSlice.offset, pSlice.length)
        .bindBuffer(4, partialsBuf)
        .finish();
    },
    encode: (passEnc) => {
      if (shProjBg === 0) return;
      passEnc.dispatch(
        projShader,
        shProjBg as BindingSetId,
        0,
        0,
        Math.ceil((SKY_SH_PACKED_VECTORS * SKY_SH_TILE_COUNT) / 64),
        1,
        1,
      );
    },
  });
  if (!shProjPass.ok) return shProjPass;

  let shRedBg = 0;
  const shRedPass = builder.addComputePass(`${input.prefix}.ibl-sh-reduce`, {
    when: () =>
      input.isDirty() &&
      input.resources.shPartialsBufId !== undefined &&
      input.resources.shCoeffsBufId !== undefined,
    prepare: (_frame, res) => {
      const partialsBuf = input.resources.shPartialsBufId;
      const coeffsBuf = input.resources.shCoeffsBufId;
      if (partialsBuf === undefined || coeffsBuf === undefined) {
        shRedBg = 0;
        return;
      }
      shRedBg = res.beginBindingSet().bindBuffer(4, partialsBuf).bindBuffer(5, coeffsBuf).finish();
    },
    encode: (passEnc) => {
      if (shRedBg === 0) return;
      passEnc.dispatch(redShader, shRedBg as BindingSetId, 0, 0, 1, 1, 1);
    },
  });
  if (!shRedPass.ok) return shRedPass;
  return ok(undefined);
}

function installSkyShRasterPasses(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  input: InstallSkyShPassesInput,
): Result<void, KernelError> {
  const projShader = input.shaders.getShRasterProjectShader();
  const redShader = input.shaders.getShRasterReduceShader();
  const finShader = input.shaders.getShRasterFinishShader();
  if (
    projShader === undefined ||
    redShader === undefined ||
    finShader === undefined ||
    input.resources.shPartialsTexId === undefined ||
    input.resources.shReducedTexId === undefined ||
    input.resources.shFinishTexId === undefined
  ) {
    return ok(undefined);
  }
  const partialsRes = builder.importTexture(
    `${input.prefix}.ibl-sh-partials-tex`,
    { format: 'rgba16float', width: SKY_SH_PACKED_VECTORS, height: SKY_SH_TILE_COUNT },
    () => input.resources.shPartialsTexId as TextureId,
  );
  if (!partialsRes.ok) return partialsRes;
  const reducedRes = builder.importTexture(
    `${input.prefix}.ibl-sh-reduced-tex`,
    { format: 'rgba16float', width: SKY_SH_PACKED_VECTORS, height: SKY_SH_REDUCE_ROWS },
    () => input.resources.shReducedTexId as TextureId,
  );
  if (!reducedRes.ok) return reducedRes;
  const finishRes = builder.importTexture(
    `${input.prefix}.ibl-sh-tex`,
    { format: 'rgba16float', width: SKY_SH_PACKED_VECTORS, height: 1 },
    () => input.resources.shFinishTexId as TextureId,
  );
  if (!finishRes.ok) return finishRes;

  let projBg = 0;
  const projPass = builder.addRasterPass(`${input.prefix}.ibl-sh-project`, {
    when: () => input.isDirty() && input.getCubeId() !== undefined,
    reads: [input.cubeHandle],
    colorAttachments: [
      { target: partialsRes.value, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 0] },
    ],
    prepare: (frame, res) => {
      const cubeId = input.getCubeId();
      if (cubeId === undefined) {
        projBg = 0;
        return;
      }
      const pSlice = res.writeUniform(SKY_SH_PARAMS_BYTES);
      projBg = res
        .beginBindingSet()
        .bindTextureView(0, cubeId, { dimension: 'cube', baseArrayLayer: 0 })
        .bindSampler(1, frame.postSampler)
        .bindUniformSlice(2, pSlice.offset, pSlice.length)
        .finish();
    },
    encode: (passEnc) => {
      if (projBg === 0) return;
      passEnc.drawFullscreen(projShader, projBg as BindingSetId);
    },
  });
  if (!projPass.ok) return projPass;

  let redBg = 0;
  const redPass = builder.addRasterPass(`${input.prefix}.ibl-sh-reduce`, {
    when: () => input.isDirty(),
    reads: [partialsRes.value],
    colorAttachments: [
      { target: reducedRes.value, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 0] },
    ],
    prepare: (_frame, res) => {
      const b = res.beginBindingSet();
      res.bindTexture(b, 3, partialsRes.value);
      redBg = b.finish();
    },
    encode: (passEnc) => {
      if (redBg === 0) return;
      passEnc.drawFullscreen(redShader, redBg as BindingSetId);
    },
  });
  if (!redPass.ok) return redPass;

  let finBg = 0;
  const finPass = builder.addRasterPass(`${input.prefix}.ibl-sh-finish`, {
    when: () => input.isDirty(),
    reads: [reducedRes.value],
    colorAttachments: [
      { target: finishRes.value, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 0] },
    ],
    prepare: (_frame, res) => {
      const b = res.beginBindingSet();
      res.bindTexture(b, 3, reducedRes.value);
      finBg = b.finish();
    },
    encode: (passEnc) => {
      if (finBg === 0) return;
      passEnc.drawFullscreen(finShader, finBg as BindingSetId);
    },
  });
  if (!finPass.ok) return finPass;
  return ok(undefined);
}

function installSkyIblCloudCapturePasses(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  input: {
    readonly prefix: string;
    readonly rawCubeHandle: KernelGraphTextureHandle;
    readonly transHandle: KernelGraphTextureHandle;
    readonly distHandle: KernelGraphTextureHandle;
    readonly isActive: (frame: KernelStandardPipelineFrame) => boolean;
    readonly prepareShared: (
      frame: KernelStandardPipelineFrame,
      res: KernelGraphFrameResources,
    ) => AtmosphereCloudSkyCapturePrepared | undefined;
  },
): Result<void, KernelError> {
  let sharedCloudCapture: AtmosphereCloudSkyCapturePrepared | undefined;
  for (let face = 0; face < 6; face++) {
    const faceIndex = face;
    const pass = builder.addRasterPass(`${input.prefix}.ibl-cloud-face-${faceIndex}`, {
      when: input.isActive,
      reads: [input.transHandle, input.distHandle],
      colorAttachments: [
        {
          target: input.rawCubeHandle,
          arrayLayer: faceIndex,
          mipLevel: 0,
          loadOp: 'load',
          storeOp: 'store',
        },
      ],
      prepare: (frame, res) => {
        if (faceIndex === 0) {
          sharedCloudCapture = input.prepareShared(frame, res);
        }
      },
      encode: (passEnc) => {
        if (sharedCloudCapture === undefined) return;
        passEnc.setShaderPipeline(sharedCloudCapture.shader);
        passEnc.setBindGroup(0, sharedCloudCapture.bindings);
        passEnc.draw(3, 1, 0, faceIndex);
      },
    });
    if (!pass.ok) return pass;
  }
  return ok(undefined);
}

function importSkyIblCubeHandles(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  prefix: string,
  getRawCubeId: () => TextureId | undefined,
  getCubeId: () => TextureId | undefined,
): Result<
  {
    readonly rawCubeHandle: KernelGraphTextureHandle;
    readonly cubeHandle: KernelGraphTextureHandle;
  },
  KernelError
> {
  const desc = {
    format: 'rgba16float' as const,
    width: SKY_IBL_CUBE_SIZE,
    height: SKY_IBL_CUBE_SIZE,
    arrayLayerCount: 6,
    mipLevelCount: SKY_IBL_CUBE_MIPS,
  };
  const rawCubeHandleRes = builder.importTexture(
    `${prefix}.ibl-raw-source`,
    desc,
    () => getRawCubeId() as TextureId,
  );
  if (!rawCubeHandleRes.ok) return rawCubeHandleRes;
  const cubeHandleRes = builder.importTexture(
    `${prefix}.ibl-cube`,
    desc,
    () => getCubeId() as TextureId,
  );
  if (!cubeHandleRes.ok) return cubeHandleRes;
  return ok({ rawCubeHandle: rawCubeHandleRes.value, cubeHandle: cubeHandleRes.value });
}

function skyIblPrefilterModeRoughness(mipLevel: number): number {
  const specMaxMip = SKY_IBL_CUBE_MIPS - 2;
  if (mipLevel === 0) return 0.0;
  if (mipLevel > specMaxMip) return -1.0;
  const t = mipLevel / specMaxMip;
  return t >= 1 ? 1.0 : (1.7 - Math.sqrt(Math.max(2.89 - 2.8 * t, 0))) / 1.4;
}

function installSkyIblPrefilterPasses(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  input: {
    readonly prefix: string;
    readonly prefilterShader: ShaderProgramId;
    readonly rawCubeHandle: KernelGraphTextureHandle;
    readonly cubeHandle: KernelGraphTextureHandle;
    readonly paramsF32: Float32Array;
    readonly paramsBytes: Uint8Array;
    readonly getRawCubeId: () => TextureId | undefined;
    readonly isActive: () => boolean;
    readonly onFinalPassScheduled: () => void;
  },
): Result<void, KernelError> {
  for (let mip = 0; mip < SKY_IBL_CUBE_MIPS; mip++) {
    const mipLevel = mip;
    const modeRoughness = skyIblPrefilterModeRoughness(mipLevel);
    let sharedPrefilterBg = 0;
    for (let face = 0; face < 6; face++) {
      const faceIndex = face;
      const isFinalPass = mipLevel === SKY_IBL_CUBE_MIPS - 1 && faceIndex === 5;
      const prePass = builder.addRasterPass(
        `${input.prefix}.ibl-pmrem-m${mipLevel}-f${faceIndex}`,
        {
          when: () => {
            const run = input.isActive();
            if (run && isFinalPass) input.onFinalPassScheduled();
            return run;
          },
          reads: [input.rawCubeHandle],
          colorAttachments: [
            {
              target: input.cubeHandle,
              arrayLayer: faceIndex,
              mipLevel,
              loadOp: 'clear',
              storeOp: 'store',
              clearColor: [0, 0, 0, 1],
            },
          ],
          prepare: (frame, res) => {
            if (faceIndex !== 0) return;
            const rawId = input.getRawCubeId();
            if (rawId === undefined) {
              sharedPrefilterBg = 0;
              return;
            }
            input.paramsF32[0] = modeRoughness;
            input.paramsF32[1] = SKY_IBL_CUBE_SIZE;
            input.paramsF32[2] = SKY_IBL_CUBE_MIPS - 1;
            input.paramsF32[3] = 0;
            const slice = res.writeUniform(input.paramsBytes);
            sharedPrefilterBg = res
              .beginBindingSet()
              .bindTextureView(0, rawId, { dimension: 'cube', baseArrayLayer: 0 })
              .bindSampler(1, frame.postSampler)
              .bindUniformSlice(2, slice.offset, slice.length)
              .finish();
          },
          encode: (passEnc) => {
            if (sharedPrefilterBg === 0) return;
            passEnc.setShaderPipeline(input.prefilterShader);
            passEnc.setBindGroup(0, sharedPrefilterBg as BindingSetId);
            passEnc.draw(3, 1, 0, faceIndex);
          },
        },
      );
      if (!prePass.ok) return prePass;
    }
  }
  return ok(undefined);
}

function installSkyShProjectionPasses(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  input: InstallSkyShPassesInput,
): Result<void, KernelError> {
  return input.supportsCompute
    ? installSkyShComputePasses(builder, input)
    : installSkyShRasterPasses(builder, input);
}

/**
 * Creates a Single-Authority Physical Atmosphere Sky `KernelRenderFeature` over
 * `KernelRenderGraph`, executing `@forgeax/engine-shader` atmosphere LUTs, background sky,
 * aerial perspective + height fog compose, 6-face cubemap capture, and SH projection.
 */
export function createAtmosphereSkyKernelFeature(
  assets: KernelAssetApi & Partial<KernelOwnedAssetApi>,
  options: AtmosphereSkyKernelFeatureOptions = {},
): Result<AtmosphereSkyKernelFeatureHandle, KernelError> {
  const hdrFormat = options.hdrFormat ?? 'rgba16float';
  const prefix = options.name ?? ATMOSPHERE_SKY_FEATURE_NAME;
  const isDefaultPrefix = options.name === undefined;
  const supportsCompute = options.supportsCompute !== false;
  const ownsOpaqueFog = options.ownsOpaqueFog;
  const lut2dUsage = supportsCompute ? GPU_TEX_USAGE_LUT_2D_COMPUTE : GPU_TEX_USAGE_LUT_2D_RASTER;
  const lutPassName = (canonical: string, suffix: string): string =>
    isDefaultPrefix ? canonical : `${prefix}.${suffix}`;

  const allocatedShaders: ShaderProgramId[] = [];
  const trackShader = (id: ShaderProgramId | undefined): ShaderProgramId | undefined => {
    if (id !== undefined) allocatedShaders.push(id);
    return id;
  };
  const lazyShader = (
    factory: () => ShaderProgramId | undefined,
  ): (() => ShaderProgramId | undefined) => {
    let resolved = false;
    let cached: ShaderProgramId | undefined;
    return () => {
      if (!resolved) {
        resolved = true;
        cached = factory();
      }
      return cached;
    };
  };

  const regRaster = (
    code: string,
    vertexEntryPoint: string,
    fragmentEntryPoint: string,
    colorTargets: readonly {
      readonly format: GPUTextureFormat;
      readonly blendState?: {
        readonly color: {
          readonly operation: GPUBlendOperation;
          readonly srcFactor: GPUBlendFactor;
          readonly dstFactor: GPUBlendFactor;
        };
        readonly alpha: {
          readonly operation: GPUBlendOperation;
          readonly srcFactor: GPUBlendFactor;
          readonly dstFactor: GPUBlendFactor;
        };
      };
    }[],
    label: string,
    sampleCount?: 1 | 4,
  ): ShaderProgramId | undefined => {
    const res = assets.registerShaderProgram({
      code,
      vertexEntryPoint,
      fragmentEntryPoint,
      layoutFamilyId: 0,
      colorTargets,
      ...(sampleCount !== undefined ? { sampleCount } : {}),
      label,
    });
    return res.ok ? trackShader(res.value) : undefined;
  };

  const regCompute = (
    code: string,
    computeEntryPoint: string,
    label: string,
  ): ShaderProgramId | undefined => {
    const res = assets.registerShaderProgram({
      code,
      computeEntryPoint,
      layoutFamilyId: 0,
      label,
    });
    return res.ok ? trackShader(res.value) : undefined;
  };

  const preOpaqueSkyCode = buildPreOpaqueAtmosphereBackgroundWgsl(ATMOSPHERE_BACKGROUND_WGSL);
  const preOpaqueSkyCloudShadowCode = withAtmosphereCloudShadowVisibility(
    preOpaqueSkyCode,
    'view',
    5,
  );
  const preOpaqueSkyShaderRes = assets.registerShaderProgram({
    code: preOpaqueSkyCode,
    vertexEntryPoint: 'atmosphere_background_vs',
    fragmentEntryPoint: 'atmosphere_background_fs',
    layoutFamilyId: 0,
    colorTargets: [{ format: hdrFormat }],
    label: `${prefix}.sky-pre-opaque`,
  });
  if (!preOpaqueSkyShaderRes.ok) return preOpaqueSkyShaderRes;
  const preOpaqueSkyShader = preOpaqueSkyShaderRes.value;
  allocatedShaders.push(preOpaqueSkyShader);
  const hdrTargets = [{ format: hdrFormat }] as const;
  const regBgRaster = (code: string, suffix: string, sampleCount?: 4) =>
    regRaster(
      code,
      'atmosphere_background_vs',
      'atmosphere_background_fs',
      hdrTargets,
      `${prefix}.${suffix}`,
      sampleCount,
    );
  const getPreOpaqueSkyMsaaShader = lazyShader(
    () => regBgRaster(preOpaqueSkyCode, 'sky-pre-opaque-msaa', 4) ?? preOpaqueSkyShader,
  );
  const getPreOpaqueSkyCloudShadowShader = lazyShader(() =>
    preOpaqueSkyCloudShadowCode === undefined
      ? undefined
      : regBgRaster(preOpaqueSkyCloudShadowCode, 'sky-pre-opaque-cloud-shadow'),
  );
  const getPreOpaqueSkyMsaaCloudShadowShader = lazyShader(() =>
    preOpaqueSkyCloudShadowCode === undefined
      ? getPreOpaqueSkyCloudShadowShader()
      : (regBgRaster(preOpaqueSkyCloudShadowCode, 'sky-pre-opaque-msaa-cloud-shadow', 4) ??
        getPreOpaqueSkyCloudShadowShader()),
  );

  const lazySampledRaster = (
    code: string | undefined,
    vs: string,
    fs: string,
    colorTargets: Parameters<typeof regRaster>[3],
    label1x: string,
    label4x: string,
    fallback1x?: () => ShaderProgramId | undefined,
    fallback4x?: () => ShaderProgramId | undefined,
  ) => {
    const s1 = lazyShader(() =>
      code === undefined
        ? fallback1x?.()
        : (regRaster(code, vs, fs, colorTargets, label1x) ?? fallback1x?.()),
    );
    const s4 = lazyShader(() =>
      code === undefined
        ? (fallback4x ?? fallback1x)?.()
        : (regRaster(code, vs, fs, colorTargets, label4x, 4) ?? s1()),
    );
    return (sampleCount: 1 | 4 = 1) => (sampleCount === 4 ? s4() : s1());
  };

  // Depth-guarded post-opaque background shaders (used only when options.stage === 'after-opaque').
  const lazyBgRaster = (
    code: string | undefined,
    suffix1x: string,
    suffix4x: string,
    fallback1x?: () => ShaderProgramId | undefined,
    fallback4x?: () => ShaderProgramId | undefined,
  ) =>
    lazySampledRaster(
      code,
      'atmosphere_background_vs',
      'atmosphere_background_fs',
      hdrTargets,
      `${prefix}.${suffix1x}`,
      `${prefix}.${suffix4x}`,
      fallback1x,
      fallback4x,
    );
  const getSkyShader = lazyBgRaster(ATMOSPHERE_BACKGROUND_WGSL, 'sky', 'sky-1xdepth-msaa4');
  const getLutSkyShader = lazyShader(() => regBgRaster(buildSkyViewLutBackgroundWgsl(), 'sky-lut'));
  const getLutSkyMsaaShader = lazyShader(() =>
    regBgRaster(buildSkyViewLutBackgroundWgsl(true), 'sky-lut-msaa4', 4),
  );
  const getSkyMsaaShader = lazyBgRaster(
    ATMOSPHERE_BACKGROUND_MSAA_WGSL,
    'sky-msaa',
    'sky-msaa4',
    () => getSkyShader(1),
  );
  const skyCloudShadowCode = withAtmosphereCloudShadowVisibility(
    ATMOSPHERE_BACKGROUND_WGSL,
    'view',
    6,
  );
  const skyMsaaCloudShadowCode = withAtmosphereCloudShadowVisibility(
    ATMOSPHERE_BACKGROUND_MSAA_WGSL,
    'view',
    6,
  );
  const getSkyCloudShadowShader = lazyBgRaster(
    skyCloudShadowCode,
    'sky-cloud-shadow',
    'sky-1xdepth-msaa4-cloud-shadow',
  );
  const getSkyMsaaCloudShadowShader = lazyBgRaster(
    skyMsaaCloudShadowCode,
    'sky-msaa-cloud-shadow',
    'sky-msaa4-cloud-shadow',
    () => getSkyCloudShadowShader(1),
    () => getSkyCloudShadowShader(4),
  );

  const extinctionBlend = {
    color: {
      operation: 'add' as const,
      srcFactor: 'zero' as const,
      dstFactor: 'src' as const,
    },
    alpha: {
      operation: 'add' as const,
      srcFactor: 'zero' as const,
      dstFactor: 'one' as const,
    },
  };
  const inscatterBlend = {
    color: {
      operation: 'add' as const,
      srcFactor: 'one' as const,
      dstFactor: 'one' as const,
    },
    alpha: {
      operation: 'add' as const,
      srcFactor: 'zero' as const,
      dstFactor: 'one' as const,
    },
  };
  const fastBlend = {
    color: {
      operation: 'add' as const,
      srcFactor: 'one' as const,
      dstFactor: 'src-alpha' as const,
    },
    alpha: {
      operation: 'add' as const,
      srcFactor: 'zero' as const,
      dstFactor: 'one' as const,
    },
  };

  // LUT shaders (`atmosphere-luts-fragment.wgsl` + compute `atmosphere-luts.wgsl`).
  const transmittanceShader = regRaster(
    ATMOSPHERE_LUTS_FRAGMENT_WGSL,
    'atmosphere_tables_vs',
    'atmosphere_transmittance_fragment',
    [{ format: 'rgba16float' }],
    `${prefix}.lut-transmittance`,
  );
  const multiscatterShader = regRaster(
    ATMOSPHERE_LUTS_FRAGMENT_WGSL,
    'atmosphere_tables_vs',
    'atmosphere_multiple_scattering_fragment',
    [{ format: 'rgba16float' }],
    `${prefix}.lut-multiscatter`,
  );
  const skyViewShader = regRaster(
    ATMOSPHERE_LUTS_FRAGMENT_WGSL,
    'atmosphere_tables_vs',
    'atmosphere_sky_view_fragment',
    [{ format: 'rgba16float' }],
    `${prefix}.lut-sky-view`,
  );
  const skyViewCloudShadowCode = withAtmosphereCloudShadowVisibility(
    ATMOSPHERE_LUTS_FRAGMENT_WGSL,
    'parameters',
    5,
  );
  const getSkyViewCloudShadowShader = lazyShader(() =>
    skyViewCloudShadowCode === undefined
      ? undefined
      : regRaster(
          skyViewCloudShadowCode,
          'atmosphere_tables_vs',
          'atmosphere_sky_view_fragment',
          [{ format: 'rgba16float' }],
          `${prefix}.lut-sky-view-cloud-shadow`,
        ),
  );
  const distantShader = regRaster(
    ATMOSPHERE_LUTS_FRAGMENT_WGSL,
    'atmosphere_tables_vs',
    'atmosphere_distant_sky_light_fragment',
    [{ format: 'rgba16float' }],
    `${prefix}.lut-distant`,
  );
  const packedMediumShader = supportsCompute
    ? undefined
    : regRaster(
        ATMOSPHERE_LUTS_FRAGMENT_WGSL,
        'atmosphere_tables_vs',
        'atmosphere_packed_medium_fragment',
        [{ format: 'rgba32uint' }],
        `${prefix}.lut-packed-medium`,
      );
  const packedAerialShader = supportsCompute
    ? undefined
    : regRaster(
        ATMOSPHERE_LUTS_FRAGMENT_WGSL,
        'atmosphere_tables_vs',
        'atmosphere_packed_aerial_fragment',
        [{ format: 'rgba32uint' }],
        `${prefix}.lut-packed-aerial`,
      );
  const getTransmittanceComputeShader = lazyShader(() =>
    supportsCompute
      ? regCompute(
          ATMOSPHERE_LUTS_COMPUTE_WGSL,
          'atmosphere_transmittance',
          `${prefix}.lut-transmittance-compute`,
        )
      : undefined,
  );
  const getMultiscatterComputeShader = lazyShader(() =>
    supportsCompute
      ? regCompute(
          ATMOSPHERE_LUTS_COMPUTE_WGSL,
          'atmosphere_multiple_scattering',
          `${prefix}.lut-multiscatter-compute`,
        )
      : undefined,
  );
  const getDistantComputeShader = lazyShader(() =>
    supportsCompute
      ? regCompute(
          ATMOSPHERE_LUTS_COMPUTE_WGSL,
          'atmosphere_distant_sky_light',
          `${prefix}.lut-distant-compute`,
        )
      : undefined,
  );
  const getSkyViewComputeShader = lazyShader(() =>
    supportsCompute
      ? regCompute(
          ATMOSPHERE_LUTS_COMPUTE_WGSL,
          'atmosphere_sky_view',
          `${prefix}.lut-sky-view-compute`,
        )
      : undefined,
  );
  const skyViewComputeCloudShadowCode = withAtmosphereCloudShadowVisibility(
    ATMOSPHERE_LUTS_COMPUTE_WGSL,
    'parameters',
    8,
  );
  const getSkyViewComputeCloudShadowShader = lazyShader(() =>
    supportsCompute && skyViewComputeCloudShadowCode !== undefined
      ? regCompute(
          skyViewComputeCloudShadowCode,
          'atmosphere_sky_view',
          `${prefix}.lut-sky-view-compute-cloud-shadow`,
        )
      : undefined,
  );
  const getAerialComputeRgbShader = lazyShader(() =>
    supportsCompute
      ? regCompute(
          ATMOSPHERE_LUTS_COMPUTE_WGSL,
          'atmosphere_aerial_perspective',
          `${prefix}.lut-aerial-compute`,
        )
      : undefined,
  );
  const getAerialComputeFastShader = lazyShader(() =>
    supportsCompute
      ? regCompute(
          ATMOSPHERE_LUTS_COMPUTE_WGSL,
          'atmosphere_aerial_perspective_fast',
          `${prefix}.lut-aerial-compute-fast`,
        )
      : undefined,
  );

  // Compose shaders (`atmosphere-compose.wgsl`).
  const composeExtEntry = supportsCompute
    ? 'atmosphere_extinction_fs'
    : 'atmosphere_packed_extinction_fs';
  const composeInscEntry = supportsCompute
    ? 'atmosphere_inscatter_fs'
    : 'atmosphere_packed_inscatter_fs';

  const extTargets = [{ format: hdrFormat, blendState: extinctionBlend }] as const;
  const getComposeExtShader = lazySampledRaster(
    ATMOSPHERE_COMPOSE_WGSL,
    'atmosphere_compose_vs',
    composeExtEntry,
    extTargets,
    `${prefix}.compose-extinction`,
    `${prefix}.compose-extinction-1xdepth-msaa4`,
  );
  const getComposeExtMsaaShader = lazySampledRaster(
    ATMOSPHERE_COMPOSE_MSAA_WGSL,
    'atmosphere_compose_vs',
    composeExtEntry,
    extTargets,
    `${prefix}.compose-extinction-msaa`,
    `${prefix}.compose-extinction-msaa4`,
    () => getComposeExtShader(1),
  );
  const composeVariant = (
    fast: FastComposition | false,
    msaa: boolean,
    occlusion: boolean,
    sampleCount: 1 | 4 = 1,
  ) =>
    lazyShader(() =>
      regRaster(
        occlusion
          ? msaa
            ? ATMOSPHERE_COMPOSE_MSAA_OCCLUSION_WGSL
            : ATMOSPHERE_COMPOSE_OCCLUSION_WGSL
          : msaa
            ? ATMOSPHERE_COMPOSE_MSAA_WGSL
            : ATMOSPHERE_COMPOSE_WGSL,
        'atmosphere_compose_vs',
        fast ? fastCompositionEntry(fast, supportsCompute) : composeInscEntry,
        [{ format: hdrFormat, blendState: fast ? fastBlend : inscatterBlend }],
        `${prefix}.compose-${fast || 'inscatter'}${msaa ? (sampleCount === 4 ? '-msaa4' : '-msaa') : sampleCount === 4 ? '-1xdepth-msaa4' : ''}${occlusion ? '-occlusion' : ''}`,
        sampleCount === 4 ? 4 : undefined,
      ),
    );

  const composeShaders = (fast: FastComposition | false, occlusion: boolean) => {
    const single1 = composeVariant(fast, false, occlusion, 1);
    const single4 = composeVariant(fast, false, occlusion, 4);
    const multi1 = composeVariant(fast, true, occlusion, 1);
    const multi4 = composeVariant(fast, true, occlusion, 4);
    return (msaa: boolean, sampleCount: 1 | 4 = 1) =>
      msaa
        ? ((sampleCount === 4 ? multi4() : multi1()) ?? single1())
        : ((sampleCount === 4 ? single4() : single1()) ?? single1());
  };
  const composePrograms = (occlusion: boolean) => ({
    fast: composeShaders('fast', occlusion),
    'fast-height': composeShaders('fast-height', occlusion),
    inscatter: composeShaders(false, occlusion),
  });
  const plainCompose = composePrograms(false);
  const occludedCompose = composePrograms(true);

  // Sky IBL cubemap + SH projection shaders (`atmosphere-cubemap.wgsl`, `SKY_SH_WGSL`).
  // Registered lazily on first IBL capture so scenes without sky IBL pay zero compilation cost.
  const getCubeShader = lazyShader(() =>
    regRaster(
      ATMOSPHERE_CUBEMAP_WGSL,
      'atmosphere_cubemap_vs',
      'atmosphere_cubemap_fs',
      [{ format: 'rgba16float' }],
      `${prefix}.ibl-cubemap`,
    ),
  );
  const getPrefilterShader = lazyShader(() =>
    regRaster(
      ATMOSPHERE_IBL_PREFILTER_WGSL,
      'atmosphere_ibl_prefilter_vs',
      'atmosphere_ibl_prefilter_fs',
      [{ format: 'rgba16float' }],
      `${prefix}.ibl-prefilter`,
    ),
  );
  const getShComputeProjectShader = lazyShader(() =>
    supportsCompute
      ? regCompute(SKY_SH_WGSL, 'sky_sh_compute_project', `${prefix}.ibl-sh-project`)
      : undefined,
  );
  const getShComputeReduceShader = lazyShader(() =>
    supportsCompute
      ? regCompute(SKY_SH_WGSL, 'sky_sh_compute_reduce', `${prefix}.ibl-sh-reduce`)
      : undefined,
  );
  const getShRasterProjectShader = lazyShader(() =>
    supportsCompute
      ? undefined
      : regRaster(
          SKY_SH_WGSL,
          'sky_sh_fullscreen',
          'sky_sh_project',
          [{ format: 'rgba16float' }],
          `${prefix}.ibl-sh-project`,
        ),
  );
  const getShRasterReduceShader = lazyShader(() =>
    supportsCompute
      ? undefined
      : regRaster(
          SKY_SH_WGSL,
          'sky_sh_fullscreen',
          'sky_sh_reduce',
          [{ format: 'rgba16float' }],
          `${prefix}.ibl-sh-reduce`,
        ),
  );
  const getShRasterFinishShader = lazyShader(() =>
    supportsCompute
      ? undefined
      : regRaster(
          SKY_SH_WGSL,
          'sky_sh_fullscreen',
          'sky_sh_finish',
          [{ format: 'rgba16float' }],
          `${prefix}.ibl-sh-finish`,
        ),
  );

  const viewUboF32 = new Float32Array(VIEW_UNIFORM_FLOATS);
  const viewUboBytes = new Uint8Array(viewUboF32.buffer);
  const cubeViewUboF32 = new Float32Array(VIEW_UNIFORM_FLOATS);
  const cubeViewUboBytes = new Uint8Array(cubeViewUboF32.buffer);
  let cloudShadowSource: KernelStandardCloudShadowSource | undefined;
  let cloudShadow: KernelStandardCloudShadow | undefined;
  let cloudSkyCaptureSource: AtmosphereCloudSkyCaptureSource | undefined;
  let baseIblSignature: string | undefined;
  let iblActive = false;
  let lastCloudCaptureCameraPos: readonly [number, number, number] | undefined;
  let cachedSkyViewHadCloudShadow = false;
  const invVpScratch = new Float32Array(16);
  const sunDirScratch: [number, number, number] = [0.45, 0.65, 0.6];
  const state = createInitialAtmosphereState(options);

  function packAtmosphereComposeViewUniform(
    out: Float32Array,
    frame: KernelStandardPipelineFrame,
    applyOpaqueFog: boolean,
  ): void {
    packAtmosphereViewUniform(
      out,
      frame,
      state,
      invVpScratch,
      sunDirScratch,
      false,
      undefined,
      true,
    );
    if (applyOpaqueFog && frame.fog !== undefined && frame.fog.mode !== 'none') {
      out[321] = 0;
    }
  }

  let transmittanceTexId: TextureId | undefined;
  let multiscatterTexId: TextureId | undefined;
  let skyViewTexId: TextureId | undefined;
  let iblSkyViewTexId: TextureId | undefined;
  let distantTexId: TextureId | undefined;
  let aerialLumRgbTexId: TextureId | undefined;
  let aerialExtRgbTexId: TextureId | undefined;
  let aerialFastTexId: TextureId | undefined;
  let packedMediumTexId: TextureId | undefined;
  let packedAerialRgbTexId: TextureId | undefined;
  let packedAerialFastTexId: TextureId | undefined;

  let cachedTransmittanceSig: string | undefined;
  let cachedMultiscatterSig: string | undefined;
  let cachedSkyViewSig: string | undefined;
  let cachedIblSkyViewSig: string | undefined;
  let cachedDistantSig: string | undefined;
  let cachedPackedMediumSig: string | undefined;
  let cachedAerialRgbSig: string | undefined;
  let cachedAerialFastSig: string | undefined;
  let pendingTransmittanceSig: string | undefined;
  let pendingMultiscatterSig: string | undefined;
  let pendingSkyViewSig: string | undefined;
  let pendingSkyViewHadCloudShadow: boolean | undefined;
  let pendingIblSkyViewSig: string | undefined;
  let pendingDistantSig: string | undefined;
  let pendingIblSignature: string | undefined;
  let requestedIblSignature: string | undefined;

  const commitAtmospherePendingState = (): void => {
    if (pendingTransmittanceSig !== undefined) {
      cachedTransmittanceSig = pendingTransmittanceSig;
      pendingTransmittanceSig = undefined;
    }
    if (pendingMultiscatterSig !== undefined) {
      cachedMultiscatterSig = pendingMultiscatterSig;
      pendingMultiscatterSig = undefined;
    }
    if (pendingSkyViewSig !== undefined) {
      cachedSkyViewSig = pendingSkyViewSig;
      pendingSkyViewSig = undefined;
    }
    if (pendingSkyViewHadCloudShadow !== undefined) {
      cachedSkyViewHadCloudShadow = pendingSkyViewHadCloudShadow;
      pendingSkyViewHadCloudShadow = undefined;
    }
    if (pendingIblSkyViewSig !== undefined) {
      cachedIblSkyViewSig = pendingIblSkyViewSig;
      pendingIblSkyViewSig = undefined;
    }
    if (pendingDistantSig !== undefined) {
      cachedDistantSig = pendingDistantSig;
      pendingDistantSig = undefined;
    }
    if (pendingIblSignature !== undefined) {
      cachedIblSignature = pendingIblSignature;
      if (requestedIblSignature === pendingIblSignature) {
        iblDirty = false;
      }
      pendingIblSignature = undefined;
    }
  };

  const discardAtmospherePendingState = (): void => {
    pendingTransmittanceSig = undefined;
    pendingMultiscatterSig = undefined;
    pendingSkyViewSig = undefined;
    pendingSkyViewHadCloudShadow = undefined;
    pendingIblSkyViewSig = undefined;
    pendingDistantSig = undefined;
    pendingIblSignature = undefined;
  };

  const computeMediumSig = (): string =>
    [
      state.physical ? '1' : '0',
      state.planetRadius.toFixed(2),
      state.atmosphereHeight.toFixed(2),
      state.rayleighScattering[0].toExponential(5),
      state.rayleighScattering[1].toExponential(5),
      state.rayleighScattering[2].toExponential(5),
      state.rayleighScaleHeight.toFixed(2),
      state.mieScattering.toExponential(5),
      state.mieAbsorption.toExponential(5),
      state.mieScaleHeight.toFixed(2),
      state.mieAnisotropy.toFixed(5),
      state.absorption[0].toExponential(5),
      state.absorption[1].toExponential(5),
      state.absorption[2].toExponential(5),
      state.absorptionPeakHeight.toFixed(2),
      state.absorptionHalfWidth.toFixed(2),
      state.multipleScattering.toFixed(4),
      state.groundColor[0].toFixed(5),
      state.groundColor[1].toFixed(5),
      state.groundColor[2].toFixed(5),
    ].join('|');

  // Unit-luminance LUTs (`sky-view`, `distant`, `aerial`, `packed-medium`) depend strictly on
  // medium optics and sun direction, never on `sunColor`, `sunIntensity`, `sunAngularRadius`,
  // or `exposureScale`.
  const computeSunDirSig = (frame: KernelStandardPipelineFrame): string => {
    resolveSunFromFrame(frame, state.explicitSunDir, sunDirScratch);
    return [
      computeMediumSig(),
      sunDirScratch[0].toFixed(6),
      sunDirScratch[1].toFixed(6),
      sunDirScratch[2].toFixed(6),
    ].join('|');
  };

  const computeSkyViewSigAtAlt = (
    frame: KernelStandardPipelineFrame,
    altitudeMeters: number,
  ): string => {
    const bucket = Math.floor(Math.max(0, altitudeMeters) / SKY_VIEW_ALTITUDE_BUCKET_METERS);
    return `${computeSunDirSig(frame)}|alt:${bucket}`;
  };

  const computeSkyViewSig = (frame: KernelStandardPipelineFrame): string =>
    computeSkyViewSigAtAlt(
      frame,
      frame.camera.position[1] - (frame.camera.preViewTranslation?.[1] ?? 0),
    );

  const computeAerialSig = (frame: KernelStandardPipelineFrame): string => {
    const vp = frame.camera.unjitteredViewProj ?? frame.camera.viewProj;
    const pvt = frame.camera.preViewTranslation;
    const wx = frame.camera.position[0] - (pvt?.[0] ?? 0);
    const wy = frame.camera.position[1] - (pvt?.[1] ?? 0);
    const wz = frame.camera.position[2] - (pvt?.[2] ?? 0);
    const vpKey =
      vp.length >= 16
        ? `${(vp[0] ?? 0).toFixed(4)},${(vp[5] ?? 0).toFixed(4)},${(vp[8] ?? 0).toFixed(4)},${(vp[10] ?? 0).toFixed(4)},${(vp[12] ?? 0).toFixed(3)},${(vp[13] ?? 0).toFixed(3)},${(vp[14] ?? 0).toFixed(3)}`
        : 'none';
    return `${computeSunDirSig(frame)}|pos:${wx.toFixed(2)},${wy.toFixed(2)},${wz.toFixed(2)}|vp:${vpKey}|ap:${state.aerialPerspectiveDistanceScale.toFixed(4)}|q:${state.aerialPerspectiveQuality}:${state.sampleCountMaxPerSlice}`;
  };

  const ensureBaseLutResources = (): boolean => {
    if (
      transmittanceTexId !== undefined &&
      multiscatterTexId !== undefined &&
      skyViewTexId !== undefined &&
      distantTexId !== undefined
    ) {
      return true;
    }
    if (
      transmittanceShader === undefined ||
      multiscatterShader === undefined ||
      skyViewShader === undefined ||
      distantShader === undefined ||
      typeof assets.createTexture !== 'function'
    ) {
      return false;
    }
    if (transmittanceTexId === undefined) {
      const res = assets.createTexture({
        width: 256,
        height: 64,
        format: TEXTURE_FORMAT_RGBA16_FLOAT,
        usage: lut2dUsage,
        mipLevelCount: 1,
        arrayLayerCount: 1,
        label: `${prefix}.lut-transmittance`,
      });
      if (!res.ok) return false;
      transmittanceTexId = res.value;
    }
    if (multiscatterTexId === undefined) {
      const res = assets.createTexture({
        width: 32,
        height: 32,
        format: TEXTURE_FORMAT_RGBA16_FLOAT,
        usage: lut2dUsage,
        mipLevelCount: 1,
        arrayLayerCount: 1,
        label: `${prefix}.lut-multiscatter`,
      });
      if (!res.ok) return false;
      multiscatterTexId = res.value;
    }
    if (skyViewTexId === undefined) {
      const res = assets.createTexture({
        width: 192,
        height: 208,
        format: TEXTURE_FORMAT_RGBA16_FLOAT,
        usage: lut2dUsage,
        mipLevelCount: 1,
        arrayLayerCount: 1,
        label: `${prefix}.lut-sky-view`,
      });
      if (!res.ok) return false;
      skyViewTexId = res.value;
    }
    if (distantTexId === undefined) {
      const res = assets.createTexture({
        width: 1,
        height: 1,
        format: TEXTURE_FORMAT_RGBA16_FLOAT,
        usage: lut2dUsage,
        mipLevelCount: 1,
        arrayLayerCount: 1,
        label: `${prefix}.lut-distant`,
      });
      if (!res.ok) return false;
      distantTexId = res.value;
    }
    return true;
  };

  const createAerial3dTex = (layers: number, label: string): TextureId | undefined => {
    const res = assets.createTexture({
      width: 32,
      height: 32,
      arrayLayerCount: layers,
      dimension: '3d',
      format: TEXTURE_FORMAT_RGBA16_FLOAT,
      usage: GPU_TEX_USAGE_AERIAL_3D,
      mipLevelCount: 1,
      label,
    });
    return res.ok ? res.value : undefined;
  };

  const createPackedAerial2dTex = (height: number, label: string): TextureId | undefined => {
    const res = assets.createTexture({
      width: 1024,
      height,
      format: TEXTURE_FORMAT_RGBA32_UINT,
      usage: GPU_TEX_USAGE_LUT_2D_RASTER,
      mipLevelCount: 1,
      arrayLayerCount: 1,
      label,
    });
    return res.ok ? res.value : undefined;
  };

  const ensureAerialComputeLutResources = (): boolean => {
    if (
      aerialLumRgbTexId !== undefined &&
      aerialExtRgbTexId !== undefined &&
      aerialFastTexId !== undefined
    ) {
      return true;
    }
    if (getAerialComputeRgbShader() === undefined) return false;
    aerialLumRgbTexId ??= createAerial3dTex(32, `${prefix}.aerial-lut-lum-3d`);
    aerialExtRgbTexId ??= createAerial3dTex(32, `${prefix}.aerial-lut-ext-3d`);
    aerialFastTexId ??= createAerial3dTex(state.fastAerialDepth, `${prefix}.aerial-lut-fast-3d`);
    return (
      aerialLumRgbTexId !== undefined &&
      aerialExtRgbTexId !== undefined &&
      aerialFastTexId !== undefined
    );
  };

  const ensureAerialLutResources = (): boolean => {
    if (typeof assets.createTexture !== 'function') return false;
    if (supportsCompute) return ensureAerialComputeLutResources();
    if (
      packedMediumTexId !== undefined &&
      packedAerialRgbTexId !== undefined &&
      packedAerialFastTexId !== undefined
    ) {
      return true;
    }
    if (packedMediumShader === undefined || packedAerialShader === undefined) return false;
    packedMediumTexId ??= createPackedAerial2dTex(18, `${prefix}.lut-packed-medium`);
    packedAerialRgbTexId ??= createPackedAerial2dTex(32, `${prefix}.lut-packed-aerial`);
    packedAerialFastTexId ??= createPackedAerial2dTex(
      state.fastAerialDepth,
      `${prefix}.lut-packed-aerial-fast`,
    );
    return (
      packedMediumTexId !== undefined &&
      packedAerialRgbTexId !== undefined &&
      packedAerialFastTexId !== undefined
    );
  };

  let skyRawCubeId: TextureId | undefined;
  let skyCubeId: TextureId | undefined;
  const prefilterParamsF32 = new Float32Array(4);
  const prefilterParamsBytes = new Uint8Array(prefilterParamsF32.buffer);
  const shResources: SkyShResources = {};
  let irradiance: SubmittedSkyIrradiance | undefined;
  let cachedIblSignature: string | undefined;
  let iblDirty = false;
  let iblFeatureEnabled = false;

  const ensureIblResources = (): boolean => {
    if (!ensureBaseLutResources()) return false;
    if (skyRawCubeId === undefined) {
      if (
        getCubeShader() === undefined ||
        getPrefilterShader() === undefined ||
        typeof assets.createTexture !== 'function'
      ) {
        return false;
      }
      const rawTex = assets.createTexture({
        width: SKY_IBL_CUBE_SIZE,
        height: SKY_IBL_CUBE_SIZE,
        format: TEXTURE_FORMAT_RGBA16_FLOAT,
        usage: GPU_TEX_USAGE_CUBE_IBL,
        mipLevelCount: SKY_IBL_CUBE_MIPS,
        arrayLayerCount: 6,
        ...(supportsCompute ? {} : { textureBindingViewDimension: 'cube' as const }),
        label: `${prefix}.ibl-raw-source`,
      });
      if (!rawTex.ok) return false;
      skyRawCubeId = rawTex.value;
    }
    if (skyCubeId === undefined) {
      if (getCubeShader() === undefined || typeof assets.createTexture !== 'function') {
        return false;
      }
      const tex = assets.createTexture({
        width: SKY_IBL_CUBE_SIZE,
        height: SKY_IBL_CUBE_SIZE,
        format: TEXTURE_FORMAT_RGBA16_FLOAT,
        usage: GPU_TEX_USAGE_CUBE_IBL,
        mipLevelCount: SKY_IBL_CUBE_MIPS,
        arrayLayerCount: 6,
        ...(supportsCompute ? {} : { textureBindingViewDimension: 'cube' as const }),
        label: `${prefix}.ibl-cube`,
      });
      if (!tex.ok) return false;
      skyCubeId = tex.value;
    }
    return ensureSkyShResources(assets, supportsCompute, prefix, shResources, {
      getShComputeProjectShader,
      getShComputeReduceShader,
      getShRasterProjectShader,
      getShRasterReduceShader,
      getShRasterFinishShader,
    });
  };

  const resolveSharedLut = (
    builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
    existing: KernelGraphTextureHandle | undefined,
    name: string,
    width: number,
    height: number,
    getId: () => TextureId | undefined,
  ): Result<KernelGraphTextureHandle | undefined, KernelError> => {
    if (existing !== undefined) return ok(existing);
    if (getId() === undefined) return ok(undefined);
    return builder.importTexture(
      name,
      { format: 'rgba16float', width, height },
      () => getId() as TextureId,
    );
  };

  const resolveIblBaseLuts = (
    builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
    targets: KernelPipelineTargets,
  ): Result<
    | {
        readonly transHandle: KernelGraphTextureHandle;
        readonly msHandle: KernelGraphTextureHandle;
        readonly capSvHandle: KernelGraphTextureHandle;
        readonly distHandle: KernelGraphTextureHandle;
      }
    | undefined,
    KernelError
  > => {
    const transRes = resolveSharedLut(
      builder,
      targets.extras?.[ATMOSPHERE_LUT_TRANSMITTANCE_SLOT],
      `${prefix}.ibl-transmittance`,
      256,
      64,
      () => transmittanceTexId,
    );
    if (!transRes.ok) return transRes;
    const msRes = resolveSharedLut(
      builder,
      targets.extras?.[ATMOSPHERE_LUT_MULTISCATTER_SLOT],
      `${prefix}.ibl-multiscatter`,
      32,
      32,
      () => multiscatterTexId,
    );
    if (!msRes.ok) return msRes;
    const distRes = resolveSharedLut(
      builder,
      targets.extras?.[ATMOSPHERE_LUT_DISTANT_SLOT],
      `${prefix}.ibl-distant`,
      1,
      1,
      () => distantTexId,
    );
    if (!distRes.ok) return distRes;
    if (iblSkyViewTexId === undefined && typeof assets.createTexture === 'function') {
      const created = assets.createTexture({
        width: 192,
        height: 208,
        format: TEXTURE_FORMAT_RGBA16_FLOAT,
        usage: lut2dUsage,
        mipLevelCount: 1,
        arrayLayerCount: 1,
        label: `${prefix}.ibl-lut-sky-view`,
      });
      if (created.ok) iblSkyViewTexId = created.value;
    }
    const capSvRes =
      iblSkyViewTexId !== undefined
        ? builder.importTexture(
            `${prefix}.ibl-sky-view`,
            { format: 'rgba16float', width: 192, height: 208 },
            () => iblSkyViewTexId as TextureId,
          )
        : ok(undefined);
    if (!capSvRes.ok) return capSvRes;
    if (
      transRes.value === undefined ||
      msRes.value === undefined ||
      capSvRes.value === undefined ||
      distRes.value === undefined
    ) {
      return ok(undefined);
    }
    return ok({
      transHandle: transRes.value,
      msHandle: msRes.value,
      capSvHandle: capSvRes.value,
      distHandle: distRes.value,
    });
  };

  const resolveIblShaders = () => {
    const cubeShader = getCubeShader();
    const prefilterShader = getPrefilterShader();
    if (
      cubeShader === undefined ||
      prefilterShader === undefined ||
      skyRawCubeId === undefined ||
      skyCubeId === undefined ||
      transmittanceShader === undefined ||
      multiscatterShader === undefined ||
      skyViewShader === undefined
    ) {
      return undefined;
    }
    return { cubeShader, prefilterShader, transmittanceShader, multiscatterShader, skyViewShader };
  };

  const iblFeature: KernelRenderFeature<KernelStandardPipelineFrame> | undefined = {
    name: `${prefix}.ibl`,
    needsResolvedDepth: false,
    stage: 'before-opaque',
    onFrameSubmitted: commitAtmospherePendingState,
    onFrameDiscarded: discardAtmospherePendingState,
    after: [prefix],
    enabled: false,
    install(builder, targets) {
      const iblShaders = resolveIblShaders();
      if (iblShaders === undefined) return ok(undefined);
      const {
        cubeShader,
        prefilterShader,
        transmittanceShader: iblTransShader,
        multiscatterShader: iblMsShader,
        skyViewShader: iblSvShader,
      } = iblShaders;
      const iblLutsRes = resolveIblBaseLuts(builder, targets);
      if (!iblLutsRes.ok || iblLutsRes.value === undefined) {
        return iblLutsRes.ok ? ok(undefined) : iblLutsRes;
      }
      const { transHandle, msHandle, capSvHandle, distHandle } = iblLutsRes.value;
      const cubesRes = importSkyIblCubeHandles(
        builder,
        prefix,
        () => skyRawCubeId,
        () => skyCubeId,
      );
      if (!cubesRes.ok) return cubesRes;
      const { rawCubeHandle, cubeHandle } = cubesRes.value;
      targets.setExtra?.('atmo-ibl-cube', cubeHandle);

      let iblTransBg = 0;
      const iblTransPass = builder.addRasterPass(`${prefix}.ibl-lut-transmittance`, {
        when: () => {
          const cur = computeMediumSig();
          return iblDirty && cur !== cachedTransmittanceSig && cur !== pendingTransmittanceSig;
        },
        colorAttachments: [
          {
            target: transHandle,
            loadOp: 'clear',
            storeOp: 'store',
            clearColor: [0, 0, 0, 1],
          },
        ],
        prepare: (frame, res) => {
          packAtmosphereViewUniform(
            cubeViewUboF32,
            frame,
            state,
            invVpScratch,
            sunDirScratch,
            true,
          );
          const slice = res.writeUniform(cubeViewUboBytes);
          iblTransBg = res
            .beginBindingSet()
            .bindUniformSlice(0, slice.offset, slice.length)
            .finish();
          pendingTransmittanceSig = computeMediumSig();
        },
        encode: (passEnc) => {
          if (iblTransBg === 0) return;
          passEnc.drawFullscreen(iblTransShader, iblTransBg as BindingSetId);
        },
      });
      if (!iblTransPass.ok) return iblTransPass;

      let iblMsBg = 0;
      const iblMsPass = builder.addRasterPass(`${prefix}.ibl-lut-multiscatter`, {
        when: () => {
          const cur = computeMediumSig();
          return iblDirty && cur !== cachedMultiscatterSig && cur !== pendingMultiscatterSig;
        },
        reads: [transHandle],
        colorAttachments: [
          { target: msHandle, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 1] },
        ],
        prepare: (frame, res) => {
          packAtmosphereViewUniform(
            cubeViewUboF32,
            frame,
            state,
            invVpScratch,
            sunDirScratch,
            true,
          );
          const slice = res.writeUniform(cubeViewUboBytes);
          const b = res.beginBindingSet();
          b.bindUniformSlice(0, slice.offset, slice.length);
          res.bindTexture(b, 1, transHandle);
          b.bindSampler(3, frame.postSampler);
          iblMsBg = b.finish();
          pendingMultiscatterSig = computeMediumSig();
        },
        encode: (passEnc) => {
          if (iblMsBg === 0) return;
          passEnc.drawFullscreen(iblMsShader, iblMsBg as BindingSetId);
        },
      });
      if (!iblMsPass.ok) return iblMsPass;

      let capSvBg = 0;
      const capSvPass = builder.addRasterPass(`${prefix}.ibl-lut-sky-view`, {
        when: (frame) => {
          const cur = computeSkyViewSigAtAlt(frame, 0);
          return iblDirty && cur !== cachedIblSkyViewSig && cur !== pendingIblSkyViewSig;
        },
        reads: [transHandle, msHandle],
        colorAttachments: [
          {
            target: capSvHandle,
            loadOp: 'clear',
            storeOp: 'store',
            clearColor: [0, 0, 0, 1],
          },
        ],
        prepare: (frame, res) => {
          packAtmosphereViewUniform(
            cubeViewUboF32,
            frame,
            state,
            invVpScratch,
            sunDirScratch,
            true,
          );
          const slice = res.writeUniform(cubeViewUboBytes);
          const b = res.beginBindingSet();
          b.bindUniformSlice(0, slice.offset, slice.length);
          res.bindTexture(b, 1, transHandle);
          res.bindTexture(b, 2, msHandle);
          b.bindSampler(3, frame.postSampler);
          capSvBg = b.finish();
          pendingIblSkyViewSig = computeSkyViewSigAtAlt(frame, 0);
        },
        encode: (passEnc) => {
          if (capSvBg === 0) return;
          passEnc.drawFullscreen(iblSvShader, capSvBg as BindingSetId);
        },
      });
      if (!capSvPass.ok) return capSvPass;

      let iblDistBg = 0;
      const iblDistPass = builder.addRasterPass(`${prefix}.ibl-lut-distant`, {
        when: (frame) => {
          const cur = computeSunDirSig(frame);
          return (
            iblDirty &&
            distantShader !== undefined &&
            cur !== cachedDistantSig &&
            cur !== pendingDistantSig
          );
        },
        reads: [transHandle, msHandle],
        colorAttachments: [
          {
            target: distHandle,
            loadOp: 'clear',
            storeOp: 'store',
            clearColor: [0, 0, 0, 1],
          },
        ],
        prepare: (frame, res) => {
          packAtmosphereViewUniform(
            cubeViewUboF32,
            frame,
            state,
            invVpScratch,
            sunDirScratch,
            true,
          );
          const slice = res.writeUniform(cubeViewUboBytes);
          const b = res.beginBindingSet();
          b.bindUniformSlice(0, slice.offset, slice.length);
          res.bindTexture(b, 1, transHandle);
          res.bindTexture(b, 2, msHandle);
          b.bindSampler(3, frame.postSampler);
          iblDistBg = b.finish();
          pendingDistantSig = computeSunDirSig(frame);
        },
        encode: (passEnc) => {
          if (iblDistBg === 0 || distantShader === undefined) return;
          passEnc.drawFullscreen(distantShader, iblDistBg as BindingSetId);
        },
      });
      if (!iblDistPass.ok) return iblDistPass;

      let sharedCubeBg = 0;
      for (let face = 0; face < 6; face++) {
        const faceIndex = face;
        const pass = builder.addRasterPass(`${prefix}.ibl-face-${faceIndex}`, {
          when: () => iblDirty && skyRawCubeId !== undefined,
          reads: [capSvHandle],
          colorAttachments: [
            {
              target: rawCubeHandle,
              arrayLayer: faceIndex,
              mipLevel: 0,
              loadOp: 'clear',
              storeOp: 'store',
              clearColor: [0, 0, 0, 1],
            },
          ],
          prepare: (frame, res) => {
            if (faceIndex === 0) {
              packAtmosphereViewUniform(
                cubeViewUboF32,
                frame,
                state,
                invVpScratch,
                sunDirScratch,
                true,
              );
              // Upper-hemisphere Rayleigh sky in `atmosphere-cubemap.wgsl` consumes scalar
              // `atmosphere_sun_luminance(view.lightColor)` (matching `atmosphere-background.wgsl`
              // and `atmosphere-optics.wgsl` so a warm sun does not cancel blue Rayleigh scatter),
              // modulated by `Skylight.color` tint packed in `view.ssrParams` (floats 236..239).
              // Lower-hemisphere sunlit ground bounce preserves full RGB `sunRgb * tint`.
              const tintR = frame.envCubeTint?.[0] ?? 1;
              const tintG = frame.envCubeTint?.[1] ?? 1;
              const tintB = frame.envCubeTint?.[2] ?? 1;
              cubeViewUboF32[236] = tintR;
              cubeViewUboF32[237] = tintG;
              cubeViewUboF32[238] = tintB;
              cubeViewUboF32[239] = 1.0;
              const r = (cubeViewUboF32[20] ?? 0) * tintR;
              const g = (cubeViewUboF32[21] ?? 0) * tintG;
              const bSun = (cubeViewUboF32[22] ?? 0) * tintB;
              // UE 5.9 SkyAtmosphere.usf:818-826: direct sunlit planet ground bounce in the
              // lower hemisphere (`Light0Illuminance * TransmittanceToLight0 * max(sun.y, 0) * GroundAlbedo / PI`),
              // scaled by the same uniform Skylight.color tint so upper and lower hemispheres stay
              // energy-balanced. The atmosphere owns the ground reflectance.
              // Lower-hemisphere ground-albedo bounce (`0.08` direct, `0.28` sky-lit) stays
              // physically subordinate to the upper sky zenith (>= 2x sky-to-ground contrast).
              const directBounceScale = 0.08;
              const skyBounceScale = 0.28;
              cubeViewUboF32[324] = skyBounceScale;
              const groundAlbedo = state.groundColor;
              const sunNdotL = Math.max(0, sunDirScratch[1]);
              if (sunNdotL > 0 && (r > 0 || g > 0 || bSun > 0)) {
                const groundTrans =
                  frame.atmosphereAerial?.groundSolarTransmittance ??
                  groundSolarTransmittance(
                    {
                      planetRadius: state.planetRadius,
                      atmosphereHeight: state.atmosphereHeight,
                      rayleighScattering: state.rayleighScattering,
                      rayleighScaleHeight: state.rayleighScaleHeight,
                      mieScattering: state.mieScattering,
                      mieAbsorption: state.mieAbsorption,
                      mieScaleHeight: state.mieScaleHeight,
                      absorption: state.absorption,
                      absorptionPeakHeight: state.absorptionPeakHeight,
                      absorptionHalfWidth: state.absorptionHalfWidth,
                    },
                    sunDirScratch,
                    false,
                  );
                const factor = (sunNdotL / Math.PI) * directBounceScale;
                cubeViewUboF32[344] = r * groundTrans[0] * factor * groundAlbedo[0];
                cubeViewUboF32[345] = g * groundTrans[1] * factor * groundAlbedo[1];
                cubeViewUboF32[346] = bSun * groundTrans[2] * factor * groundAlbedo[2];
                cubeViewUboF32[347] = 1.0;
              } else {
                cubeViewUboF32[344] = 0;
                cubeViewUboF32[345] = 0;
                cubeViewUboF32[346] = 0;
                cubeViewUboF32[347] = 0;
              }
              const slice = res.writeUniform(cubeViewUboBytes);
              const b = res.beginBindingSet();
              b.bindUniformSlice(0, slice.offset, slice.length);
              res.bindTexture(b, 1, capSvHandle);
              b.bindSampler(3, frame.postSampler);
              sharedCubeBg = b.finish();
            }
          },
          encode: (passEnc) => {
            if (sharedCubeBg === 0) return;
            passEnc.setShaderPipeline(cubeShader);
            passEnc.setBindGroup(0, sharedCubeBg as BindingSetId);
            passEnc.draw(3, 1, 0, faceIndex);
          },
        });
        if (!pass.ok) return pass;
      }

      // UE 5.9 ReflectionEnvironmentRealTimeCapture.cpp: composite VolumetricCloud into the
      // SkyLight cubemap before SH projection and specular mip filtering so glossy surfaces and
      // SingleLayerWater physically reflect both SkyAtmosphere and VolumetricClouds.
      const cloudRes = installSkyIblCloudCapturePasses(builder, {
        prefix,
        rawCubeHandle,
        transHandle,
        distHandle,
        isActive: (frame) =>
          iblDirty &&
          skyRawCubeId !== undefined &&
          cloudSkyCaptureSource?.getSignature(frame.camera.position) !== undefined,
        prepareShared: (frame, res) =>
          cloudSkyCaptureSource?.prepare(frame, res, {
            transmittance: transHandle,
            distantSkyLight: distHandle,
            planetRadiusMeters: state.planetRadius,
            atmosphereHeightMeters: state.atmosphereHeight,
          }),
      });
      if (!cloudRes.ok) return cloudRes;

      const shRes = installSkyShProjectionPasses(builder, {
        prefix,
        supportsCompute,
        cubeHandle: rawCubeHandle,
        getCubeId: () => skyRawCubeId,
        isDirty: () => iblDirty,
        resources: shResources,
        shaders: {
          getShComputeProjectShader,
          getShComputeReduceShader,
          getShRasterProjectShader,
          getShRasterReduceShader,
          getShRasterFinishShader,
        },
      });
      if (!shRes.ok) return shRes;

      // Build box-filtered source mip pyramid on `rawCubeHandle` for GGX Filtered Importance Sampling.
      const mipGenRes = builder.addMipGenPass(
        `${prefix}.ibl-mipgen`,
        rawCubeHandle,
        () => iblDirty && skyRawCubeId !== undefined,
      );
      if (!mipGenRes.ok) return mipGenRes;

      // Convolve `rawCubeHandle` -> `cubeHandle` (`t_env_cube`):
      //   mip 0       : sharp mirror copy
      //   mips 1..6   : GGX FIS specular PMREM matching spec_mip = r * (1.7 - 0.7 * r) * 6
      //   mip 7 (1x1) : cosine-hemisphere diffuse irradiance (E / pi) fallback
      return installSkyIblPrefilterPasses(builder, {
        prefix,
        prefilterShader,
        rawCubeHandle,
        cubeHandle,
        paramsF32: prefilterParamsF32,
        paramsBytes: prefilterParamsBytes,
        getRawCubeId: () => skyRawCubeId,
        isActive: () => iblDirty && skyRawCubeId !== undefined && skyCubeId !== undefined,
        onFinalPassScheduled: () => {
          pendingIblSignature = requestedIblSignature;
        },
      });
    },
  };

  interface BaseLutHandles {
    readonly transHandle: KernelGraphTextureHandle;
    readonly msHandle: KernelGraphTextureHandle;
    readonly svHandle: KernelGraphTextureHandle;
    readonly distHandle: KernelGraphTextureHandle;
  }

  interface AerialLutHandles {
    readonly lumRgbHandle?: KernelGraphTextureHandle | undefined;
    readonly extRgbHandle?: KernelGraphTextureHandle | undefined;
    readonly fast3dHandle?: KernelGraphTextureHandle | undefined;
    readonly pmHandle?: KernelGraphTextureHandle | undefined;
    readonly paRgbHandle?: KernelGraphTextureHandle | undefined;
    readonly paFastHandle?: KernelGraphTextureHandle | undefined;
  }

  const importBaseLuts = (
    builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  ): Result<BaseLutHandles, KernelError> => {
    const transHandleRes = builder.importTexture(
      `${prefix}.lut-transmittance`,
      { format: 'rgba16float', width: 256, height: 64 },
      () => transmittanceTexId as TextureId,
    );
    if (!transHandleRes.ok) return transHandleRes;
    const msHandleRes = builder.importTexture(
      `${prefix}.lut-multiscatter`,
      { format: 'rgba16float', width: 32, height: 32 },
      () => multiscatterTexId as TextureId,
    );
    if (!msHandleRes.ok) return msHandleRes;
    const svHandleRes = builder.importTexture(
      `${prefix}.lut-sky-view`,
      { format: 'rgba16float', width: 192, height: 208 },
      () => skyViewTexId as TextureId,
    );
    if (!svHandleRes.ok) return svHandleRes;
    const distHandleRes = builder.importTexture(
      `${prefix}.lut-distant`,
      { format: 'rgba16float', width: 1, height: 1 },
      () => distantTexId as TextureId,
    );
    if (!distHandleRes.ok) return distHandleRes;
    return ok({
      transHandle: transHandleRes.value,
      msHandle: msHandleRes.value,
      svHandle: svHandleRes.value,
      distHandle: distHandleRes.value,
    });
  };

  const canonicalizeSkyViewCameraAltitude = (frame: KernelStandardPipelineFrame): void => {
    const rawAlt = frame.camera.position[1] ?? 0;
    const bucketAlt =
      Math.floor(Math.max(0, rawAlt) / SKY_VIEW_ALTITUDE_BUCKET_METERS) *
      SKY_VIEW_ALTITUDE_BUCKET_METERS;
    viewUboF32[24] = 0;
    viewUboF32[25] = bucketAlt;
    viewUboF32[26] = 0;
  };

  const installComputeBaseLutPasses = (
    builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
    luts: BaseLutHandles,
    cloudMap: KernelGraphTextureHandle,
  ): Result<boolean, KernelError> => {
    const transComp = getTransmittanceComputeShader();
    const msComp = getMultiscatterComputeShader();
    const distComp = getDistantComputeShader();
    const svComp = getSkyViewComputeShader();
    if (
      transComp === undefined ||
      msComp === undefined ||
      distComp === undefined ||
      svComp === undefined
    ) {
      return ok(false);
    }

    let transBg = 0;
    const transPass = builder.addComputePass(
      lutPassName('atmosphere-transmittance', 'lut-transmittance'),
      {
        when: () => {
          const cur = computeMediumSig();
          return cur !== cachedTransmittanceSig && cur !== pendingTransmittanceSig;
        },
        textureWrites: [luts.transHandle],
        prepare: (frame, res) => {
          packAtmosphereViewUniform(viewUboF32, frame, state, invVpScratch, sunDirScratch);
          const slice = res.writeUniform(viewUboBytes);
          const b = res.beginBindingSet();
          b.bindUniformSlice(0, slice.offset, slice.length);
          res.bindTexture(b, 4, luts.transHandle);
          transBg = b.finish();
          pendingTransmittanceSig = computeMediumSig();
        },
        encode: (pass) => {
          if (transBg !== 0) pass.dispatch(transComp, transBg as BindingSetId, 0, 0, 32, 8, 1);
        },
      },
    );
    if (!transPass.ok) return transPass;

    let msBg = 0;
    const msPass = builder.addComputePass(
      lutPassName('atmosphere-multiple-scattering', 'lut-multiscatter'),
      {
        when: () => {
          const cur = computeMediumSig();
          return cur !== cachedMultiscatterSig && cur !== pendingMultiscatterSig;
        },
        textureReads: [luts.transHandle],
        textureWrites: [luts.msHandle],
        prepare: (frame, res) => {
          packAtmosphereViewUniform(viewUboF32, frame, state, invVpScratch, sunDirScratch);
          const slice = res.writeUniform(viewUboBytes);
          const b = res.beginBindingSet();
          b.bindUniformSlice(0, slice.offset, slice.length);
          res.bindTexture(b, 1, luts.transHandle);
          b.bindSampler(3, frame.postSampler);
          res.bindTexture(b, 4, luts.msHandle);
          msBg = b.finish();
          pendingMultiscatterSig = computeMediumSig();
        },
        encode: (pass) => {
          if (msBg !== 0) pass.dispatch(msComp, msBg as BindingSetId, 0, 0, 4, 4, 1);
        },
      },
    );
    if (!msPass.ok) return msPass;

    let distBg = 0;
    const distPass = builder.addComputePass(
      lutPassName('atmosphere-distant-sky-light', 'lut-distant'),
      {
        when: (frame) => {
          const cur = computeSunDirSig(frame);
          return cur !== cachedDistantSig && cur !== pendingDistantSig;
        },
        textureReads: [luts.transHandle, luts.msHandle],
        textureWrites: [luts.distHandle],
        prepare: (frame, res) => {
          packAtmosphereViewUniform(viewUboF32, frame, state, invVpScratch, sunDirScratch);
          const slice = res.writeUniform(viewUboBytes);
          const b = res.beginBindingSet();
          b.bindUniformSlice(0, slice.offset, slice.length);
          res.bindTexture(b, 1, luts.transHandle);
          res.bindTexture(b, 2, luts.msHandle);
          b.bindSampler(3, frame.postSampler);
          res.bindTexture(b, 4, luts.distHandle);
          distBg = b.finish();
          pendingDistantSig = computeSunDirSig(frame);
        },
        encode: (pass) => {
          if (distBg !== 0) pass.dispatch(distComp, distBg as BindingSetId, 0, 0, 1, 1, 1);
        },
      },
    );
    if (!distPass.ok) return distPass;

    let svBg = 0;
    let svUseCloud = false;
    const svPass = builder.addComputePass(lutPassName('atmosphere-sky-view', 'lut-sky-view'), {
      when: (frame) => {
        const cur = computeSkyViewSig(frame);
        return (
          cloudShadow !== undefined ||
          cachedSkyViewHadCloudShadow ||
          (cur !== cachedSkyViewSig && cur !== pendingSkyViewSig)
        );
      },
      textureReads: [luts.transHandle, luts.msHandle, cloudMap],
      textureWrites: [luts.svHandle],
      prepare: (frame, res) => {
        svUseCloud =
          cloudShadow !== undefined && getSkyViewComputeCloudShadowShader() !== undefined;
        packAtmosphereViewUniform(
          viewUboF32,
          frame,
          state,
          invVpScratch,
          sunDirScratch,
          false,
          svUseCloud ? cloudShadow : undefined,
        );
        if (!svUseCloud) canonicalizeSkyViewCameraAltitude(frame);
        const slice = res.writeUniform(viewUboBytes);
        const b = res.beginBindingSet();
        b.bindUniformSlice(0, slice.offset, slice.length);
        res.bindTexture(b, 1, luts.transHandle);
        res.bindTexture(b, 2, luts.msHandle);
        b.bindSampler(3, frame.postSampler);
        res.bindTexture(b, 4, luts.svHandle);
        if (svUseCloud) res.bindTexture(b, 8, cloudMap);
        svBg = b.finish();
        pendingSkyViewSig = computeSkyViewSig(frame);
        pendingSkyViewHadCloudShadow = svUseCloud;
      },
      encode: (pass) => {
        if (svBg === 0) return;
        const sh = (svUseCloud ? getSkyViewComputeCloudShadowShader() : undefined) ?? svComp;
        pass.dispatch(sh, svBg as BindingSetId, 0, 0, 24, 26, 1);
      },
    });
    if (!svPass.ok) return svPass;
    return ok(true);
  };

  const installRasterBaseLutPasses = (
    builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
    luts: BaseLutHandles,
    cloudMap: KernelGraphTextureHandle,
  ): Result<void, KernelError> => {
    if (
      transmittanceShader === undefined ||
      multiscatterShader === undefined ||
      skyViewShader === undefined ||
      distantShader === undefined
    ) {
      return ok(undefined);
    }
    let transBg = 0;
    const transPass = builder.addRasterPass(
      lutPassName('atmosphere-transmittance-fragment', 'lut-transmittance'),
      {
        when: () => {
          const cur = computeMediumSig();
          return cur !== cachedTransmittanceSig && cur !== pendingTransmittanceSig;
        },
        colorAttachments: [
          { target: luts.transHandle, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 1] },
        ],
        prepare: (frame, res) => {
          packAtmosphereViewUniform(viewUboF32, frame, state, invVpScratch, sunDirScratch);
          const slice = res.writeUniform(viewUboBytes);
          transBg = res.beginBindingSet().bindUniformSlice(0, slice.offset, slice.length).finish();
          pendingTransmittanceSig = computeMediumSig();
        },
        encode: (pass) => {
          if (transBg !== 0) pass.drawFullscreen(transmittanceShader, transBg as BindingSetId);
        },
      },
    );
    if (!transPass.ok) return transPass;

    let msBg = 0;
    const msPass = builder.addRasterPass(
      lutPassName('atmosphere-multiple-scattering-fragment', 'lut-multiscatter'),
      {
        when: () => {
          const cur = computeMediumSig();
          return cur !== cachedMultiscatterSig && cur !== pendingMultiscatterSig;
        },
        reads: [luts.transHandle],
        colorAttachments: [
          { target: luts.msHandle, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 1] },
        ],
        prepare: (frame, res) => {
          packAtmosphereViewUniform(viewUboF32, frame, state, invVpScratch, sunDirScratch);
          const slice = res.writeUniform(viewUboBytes);
          const b = res.beginBindingSet();
          b.bindUniformSlice(0, slice.offset, slice.length);
          res.bindTexture(b, 1, luts.transHandle);
          b.bindSampler(3, frame.postSampler);
          msBg = b.finish();
          pendingMultiscatterSig = computeMediumSig();
        },
        encode: (pass) => {
          if (msBg !== 0) pass.drawFullscreen(multiscatterShader, msBg as BindingSetId);
        },
      },
    );
    if (!msPass.ok) return msPass;

    let distBg = 0;
    const distPass = builder.addRasterPass(
      lutPassName('atmosphere-distant-sky-light-fragment', 'lut-distant'),
      {
        when: (frame) => {
          const cur = computeSunDirSig(frame);
          return cur !== cachedDistantSig && cur !== pendingDistantSig;
        },
        reads: [luts.transHandle, luts.msHandle],
        colorAttachments: [
          { target: luts.distHandle, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 1] },
        ],
        prepare: (frame, res) => {
          packAtmosphereViewUniform(viewUboF32, frame, state, invVpScratch, sunDirScratch);
          const slice = res.writeUniform(viewUboBytes);
          const b = res.beginBindingSet();
          b.bindUniformSlice(0, slice.offset, slice.length);
          res.bindTexture(b, 1, luts.transHandle);
          res.bindTexture(b, 2, luts.msHandle);
          b.bindSampler(3, frame.postSampler);
          distBg = b.finish();
          pendingDistantSig = computeSunDirSig(frame);
        },
        encode: (pass) => {
          if (distBg !== 0) pass.drawFullscreen(distantShader, distBg as BindingSetId);
        },
      },
    );
    if (!distPass.ok) return distPass;

    let svBg = 0;
    let svUseCloud = false;
    const svPass = builder.addRasterPass(
      lutPassName('atmosphere-sky-view-fragment', 'lut-sky-view'),
      {
        when: (frame) => {
          const cur = computeSkyViewSig(frame);
          return (
            cloudShadow !== undefined ||
            cachedSkyViewHadCloudShadow ||
            (cur !== cachedSkyViewSig && cur !== pendingSkyViewSig)
          );
        },
        reads: [luts.transHandle, luts.msHandle, cloudMap],
        colorAttachments: [
          { target: luts.svHandle, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 1] },
        ],
        prepare: (frame, res) => {
          svUseCloud = cloudShadow !== undefined && getSkyViewCloudShadowShader() !== undefined;
          packAtmosphereViewUniform(
            viewUboF32,
            frame,
            state,
            invVpScratch,
            sunDirScratch,
            false,
            svUseCloud ? cloudShadow : undefined,
          );
          if (!svUseCloud) canonicalizeSkyViewCameraAltitude(frame);
          const slice = res.writeUniform(viewUboBytes);
          const b = res.beginBindingSet();
          b.bindUniformSlice(0, slice.offset, slice.length);
          res.bindTexture(b, 1, luts.transHandle);
          res.bindTexture(b, 2, luts.msHandle);
          b.bindSampler(3, frame.postSampler);
          if (svUseCloud) res.bindTexture(b, 5, cloudMap);
          svBg = b.finish();
          pendingSkyViewSig = computeSkyViewSig(frame);
          pendingSkyViewHadCloudShadow = svUseCloud;
        },
        encode: (pass) => {
          if (svBg === 0) return;
          const svCloud = svUseCloud ? getSkyViewCloudShadowShader() : undefined;
          pass.drawFullscreen(svCloud ?? skyViewShader, svBg as BindingSetId);
        },
      },
    );
    return svPass;
  };

  const installComputeAerialLutPasses = (
    builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
    transHandle: KernelGraphTextureHandle,
    msHandle: KernelGraphTextureHandle,
  ): Result<AerialLutHandles | undefined, KernelError> => {
    const aerialComputeRgbShader = getAerialComputeRgbShader();
    if (
      !supportsCompute ||
      aerialLumRgbTexId === undefined ||
      aerialExtRgbTexId === undefined ||
      aerialFastTexId === undefined ||
      aerialComputeRgbShader === undefined
    ) {
      return ok(undefined);
    }
    const lumRgbRes = builder.importTexture(
      `${prefix}.aerial-lut-lum-3d`,
      { format: 'rgba16float', dimension: '3d', width: 32, height: 32, depth: 32 },
      () => aerialLumRgbTexId as TextureId,
    );
    if (!lumRgbRes.ok) return lumRgbRes;
    const extRgbRes = builder.importTexture(
      `${prefix}.aerial-lut-ext-3d`,
      { format: 'rgba16float', dimension: '3d', width: 32, height: 32, depth: 32 },
      () => aerialExtRgbTexId as TextureId,
    );
    if (!extRgbRes.ok) return extRgbRes;
    const fast3dRes = builder.importTexture(
      `${prefix}.aerial-lut-fast-3d`,
      {
        format: 'rgba16float',
        dimension: '3d',
        width: 32,
        height: 32,
        depth: state.fastAerialDepth,
      },
      () => aerialFastTexId as TextureId,
    );
    if (!fast3dRes.ok) return fast3dRes;

    const lumRgbHandle = lumRgbRes.value;
    const extRgbHandle = extRgbRes.value;
    const fast3dHandle = fast3dRes.value;

    let rgbCompBg = 0;
    const rgbCompPass = builder.addComputePass(
      lutPassName('atmosphere-aerial-perspective', 'lut-aerial-compute'),
      {
        when: (frame) =>
          !state.backgroundOnly &&
          state.aerialPerspectiveQuality !== 'fast' &&
          state.aerialPerspectiveDistanceScale > 0 &&
          computeAerialSig(frame) !== cachedAerialRgbSig,
        textureReads: [transHandle, msHandle],
        textureWrites: [lumRgbHandle, extRgbHandle],
        prepare: (frame, res) => {
          if (aerialLumRgbTexId === undefined || aerialExtRgbTexId === undefined) {
            rgbCompBg = 0;
            return;
          }
          packAtmosphereViewUniform(viewUboF32, frame, state, invVpScratch, sunDirScratch);
          const slice = res.writeUniform(viewUboBytes);
          const b = res.beginBindingSet();
          b.bindUniformSlice(0, slice.offset, slice.length);
          res.bindTexture(b, 1, transHandle);
          res.bindTexture(b, 2, msHandle);
          b.bindSampler(3, frame.postSampler);
          b.bindTexture(5, aerialLumRgbTexId);
          b.bindTexture(6, aerialExtRgbTexId);
          rgbCompBg = b.finish();
          cachedAerialRgbSig = computeAerialSig(frame);
        },
        encode: (passEnc) => {
          if (rgbCompBg === 0) return;
          passEnc.dispatch(aerialComputeRgbShader, rgbCompBg as BindingSetId, 0, 0, 8, 8, 8);
        },
      },
    );
    if (!rgbCompPass.ok) return rgbCompPass;

    let fastCompBg = 0;
    const fastCompPass = builder.addComputePass(
      lutPassName('atmosphere-aerial-perspective-fast', 'lut-aerial-compute-fast'),
      {
        when: (frame) =>
          !state.backgroundOnly &&
          state.aerialPerspectiveQuality === 'fast' &&
          state.aerialPerspectiveDistanceScale > 0 &&
          computeAerialSig(frame) !== cachedAerialFastSig,
        textureReads: [transHandle, msHandle],
        textureWrites: [fast3dHandle],
        prepare: (frame, res) => {
          if (aerialFastTexId === undefined) {
            fastCompBg = 0;
            return;
          }
          packAtmosphereViewUniform(viewUboF32, frame, state, invVpScratch, sunDirScratch);
          const slice = res.writeUniform(viewUboBytes);
          const b = res.beginBindingSet();
          b.bindUniformSlice(0, slice.offset, slice.length);
          res.bindTexture(b, 1, transHandle);
          res.bindTexture(b, 2, msHandle);
          b.bindSampler(3, frame.postSampler);
          b.bindTexture(5, aerialFastTexId);
          fastCompBg = b.finish();
          cachedAerialFastSig = computeAerialSig(frame);
        },
        encode: (passEnc) => {
          if (fastCompBg === 0) return;
          const fastShader = getAerialComputeFastShader();
          if (fastShader === undefined) return;
          passEnc.dispatch(
            fastShader,
            fastCompBg as BindingSetId,
            0,
            0,
            8,
            8,
            state.fastAerialDepth / 4,
          );
        },
      },
    );
    if (!fastCompPass.ok) return fastCompPass;
    return ok({ lumRgbHandle, extRgbHandle, fast3dHandle });
  };

  const installRasterAerialLutPasses = (
    builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
    transHandle: KernelGraphTextureHandle,
    msHandle: KernelGraphTextureHandle,
    distHandle: KernelGraphTextureHandle,
  ): Result<AerialLutHandles | undefined, KernelError> => {
    if (
      packedMediumTexId === undefined ||
      packedAerialRgbTexId === undefined ||
      packedAerialFastTexId === undefined ||
      packedMediumShader === undefined ||
      packedAerialShader === undefined
    ) {
      return ok(undefined);
    }
    const pmRes = builder.importTexture(
      `${prefix}.lut-packed-medium`,
      { format: 'rgba32uint', width: 1024, height: 18 },
      () => packedMediumTexId as TextureId,
    );
    if (!pmRes.ok) return pmRes;
    const paRgbRes = builder.importTexture(
      `${prefix}.lut-packed-aerial`,
      { format: 'rgba32uint', width: 1024, height: 32 },
      () => packedAerialRgbTexId as TextureId,
    );
    if (!paRgbRes.ok) return paRgbRes;
    const paFastRes = builder.importTexture(
      `${prefix}.lut-packed-aerial-fast`,
      { format: 'rgba32uint', width: 1024, height: state.fastAerialDepth },
      () => packedAerialFastTexId as TextureId,
    );
    if (!paFastRes.ok) return paFastRes;

    const pmHandle = pmRes.value;
    const paRgbHandle = paRgbRes.value;
    const paFastHandle = paFastRes.value;

    let pmBg = 0;
    const pmPass = builder.addRasterPass(
      lutPassName('atmosphere-packed-medium-fragment', 'lut-packed-medium'),
      {
        when: (frame) => computeSunDirSig(frame) !== cachedPackedMediumSig,
        reads: [transHandle, msHandle, distHandle],
        colorAttachments: [
          { target: pmHandle, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 0] },
        ],
        prepare: (frame, res) => {
          const b = res.beginBindingSet();
          res.bindTexture(b, 1, transHandle);
          res.bindTexture(b, 2, msHandle);
          res.bindTexture(b, 4, distHandle);
          pmBg = b.finish();
          cachedPackedMediumSig = computeSunDirSig(frame);
        },
        encode: (pass) => {
          if (pmBg !== 0) pass.drawFullscreen(packedMediumShader, pmBg as BindingSetId);
        },
      },
    );
    if (!pmPass.ok) return pmPass;

    let paRgbBg = 0;
    const paRgbPass = builder.addRasterPass(
      lutPassName('atmosphere-packed-aerial-fragment', 'lut-packed-aerial'),
      {
        when: (frame) =>
          !state.backgroundOnly &&
          state.aerialPerspectiveQuality !== 'fast' &&
          state.aerialPerspectiveDistanceScale > 0 &&
          computeAerialSig(frame) !== cachedAerialRgbSig,
        reads: [transHandle, msHandle],
        colorAttachments: [
          { target: paRgbHandle, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 0] },
        ],
        prepare: (frame, res) => {
          packAtmosphereViewUniform(viewUboF32, frame, state, invVpScratch, sunDirScratch);
          const slice = res.writeUniform(viewUboBytes);
          const b = res.beginBindingSet();
          b.bindUniformSlice(0, slice.offset, slice.length);
          res.bindTexture(b, 1, transHandle);
          res.bindTexture(b, 2, msHandle);
          b.bindSampler(3, frame.postSampler);
          paRgbBg = b.finish();
          cachedAerialRgbSig = computeAerialSig(frame);
        },
        encode: (pass) => {
          if (paRgbBg !== 0) pass.drawFullscreen(packedAerialShader, paRgbBg as BindingSetId);
        },
      },
    );
    if (!paRgbPass.ok) return paRgbPass;

    let paFastBg = 0;
    const paFastPass = builder.addRasterPass(
      lutPassName('atmosphere-packed-aerial-fast-fragment', 'lut-packed-aerial-fast'),
      {
        when: (frame) =>
          !state.backgroundOnly &&
          state.aerialPerspectiveQuality === 'fast' &&
          state.aerialPerspectiveDistanceScale > 0 &&
          computeAerialSig(frame) !== cachedAerialFastSig,
        reads: [transHandle, msHandle],
        colorAttachments: [
          { target: paFastHandle, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 0] },
        ],
        prepare: (frame, res) => {
          packAtmosphereViewUniform(viewUboF32, frame, state, invVpScratch, sunDirScratch);
          const slice = res.writeUniform(viewUboBytes);
          const b = res.beginBindingSet();
          b.bindUniformSlice(0, slice.offset, slice.length);
          res.bindTexture(b, 1, transHandle);
          res.bindTexture(b, 2, msHandle);
          b.bindSampler(3, frame.postSampler);
          paFastBg = b.finish();
          cachedAerialFastSig = computeAerialSig(frame);
        },
        encode: (pass) => {
          if (paFastBg !== 0) pass.drawFullscreen(packedAerialShader, paFastBg as BindingSetId);
        },
      },
    );
    if (!paFastPass.ok) return paFastPass;
    return ok({ pmHandle, paRgbHandle, paFastHandle });
  };

  const installPreOpaqueBackgroundPass = (
    builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
    targets: KernelPipelineTargets,
    luts: BaseLutHandles,
    cloudMap: KernelGraphTextureHandle,
  ): Result<void, KernelError> => {
    const msaaColor = targets.extras?.msaaColor;
    const bgTarget = msaaColor ?? targets.currentColor ?? targets.sceneColor;
    const targetIsMsaa = msaaColor !== undefined && bgTarget === msaaColor;
    targets.setExtra?.(ATMOSPHERE_BACKGROUND_PRE_OPAQUE_EXTRA_SLOT, bgTarget);

    let bgId = 0;
    let skyUseCloud = false;
    return builder.addRasterPass(lutPassName(ATMOSPHERE_BACKGROUND_STAGE_LABEL, 'sky'), {
      reads: [luts.svHandle, luts.transHandle, luts.msHandle, cloudMap],
      colorAttachments: [
        { target: bgTarget, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 1] },
      ],
      prepare: (frame, res) => {
        skyUseCloud = cloudShadow !== undefined && getPreOpaqueSkyCloudShadowShader() !== undefined;
        packAtmosphereViewUniform(
          viewUboF32,
          frame,
          state,
          invVpScratch,
          sunDirScratch,
          false,
          skyUseCloud ? cloudShadow : undefined,
          true,
        );
        const slice = res.writeUniform(viewUboBytes);
        const b = res.beginBindingSet();
        res.bindTexture(b, 0, luts.svHandle);
        b.bindSampler(1, frame.postSampler);
        b.bindUniformSlice(2, slice.offset, slice.length);
        res.bindTexture(b, 3, luts.transHandle);
        res.bindTexture(b, 4, luts.msHandle);
        if (skyUseCloud) res.bindTexture(b, 5, cloudMap);
        bgId = b.finish();
      },
      encode: (pass) => {
        if (bgId === 0) return;
        const msaa = targetIsMsaa;
        const shader = msaa
          ? ((skyUseCloud ? getPreOpaqueSkyMsaaCloudShadowShader() : undefined) ??
            getPreOpaqueSkyMsaaShader() ??
            preOpaqueSkyShader)
          : ((skyUseCloud ? getPreOpaqueSkyCloudShadowShader() : undefined) ?? preOpaqueSkyShader);
        pass.drawFullscreen(shader, bgId as BindingSetId);
      },
    });
  };

  const resolvePostOpaqueDepthTarget = (
    targets: KernelPipelineTargets,
    colorSamples: 1 | 4,
  ):
    | { readonly depthTarget: KernelGraphTextureHandle; readonly useResolved1xDepth: boolean }
    | undefined => {
    const resolved1x = targets.resolvedDepth;
    // WebGL2 (`!supportsCompute`) cannot sample multisampled textures; read the 1x
    // `msaa-center-only` prepass depth instead of 4x `sceneDepth`.
    const useResolved1xDepth =
      colorSamples === 4 &&
      resolved1x !== undefined &&
      (!supportsCompute || targets.usesMsaaCenterDepthOnly === true);
    if (!supportsCompute && colorSamples === 4 && !useResolved1xDepth) {
      return undefined;
    }
    const depthTarget = useResolved1xDepth ? resolved1x : targets.sceneDepth;
    return depthTarget === undefined ? undefined : { depthTarget, useResolved1xDepth };
  };

  const installPostOpaqueBackgroundPass = (
    builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
    targets: KernelPipelineTargets,
    luts: BaseLutHandles,
    cloudMap: KernelGraphTextureHandle,
  ): Result<void, KernelError> => {
    const dstColor = targets.currentColor ?? targets.sceneColor;
    const msaaColor = targets.msaaColor;
    const colorSamples: 1 | 4 = msaaColor !== undefined ? 4 : 1;
    const resolvedDepth = resolvePostOpaqueDepthTarget(targets, colorSamples);
    if (resolvedDepth === undefined) return ok(undefined);
    const { depthTarget, useResolved1xDepth } = resolvedDepth;
    const depthView = builder.view(depthTarget, { aspect: 'depth-only' });
    let bgId = 0;
    let skyUseCloud = false;
    let lutShader: ShaderProgramId | undefined;
    return builder.addRasterPass(lutPassName(ATMOSPHERE_BACKGROUND_STAGE_LABEL, 'sky'), {
      reads: [luts.svHandle, luts.transHandle, luts.msHandle, depthView, cloudMap],
      colorAttachments: [
        msaaColor !== undefined
          ? {
              target: msaaColor,
              resolveTarget: dstColor,
              loadOp: 'load',
              storeOp: 'auto',
              clearColor: [0, 0, 0, 1],
            }
          : { target: dstColor, loadOp: 'load', storeOp: 'store', clearColor: [0, 0, 0, 1] },
      ],
      prepare: (frame, res) => {
        skyUseCloud =
          cloudShadow !== undefined && getSkyCloudShadowShader(colorSamples) !== undefined;
        packAtmosphereViewUniform(
          viewUboF32,
          frame,
          state,
          invVpScratch,
          sunDirScratch,
          false,
          skyUseCloud ? cloudShadow : undefined,
          true,
        );
        const slice = res.writeUniform(viewUboBytes);
        const b = res.beginBindingSet();
        res.bindTexture(b, 0, luts.svHandle);
        b.bindSampler(1, frame.postSampler);
        b.bindUniformSlice(2, slice.offset, slice.length);
        res.bindTexture(b, 3, luts.transHandle);
        // Select with this draw's packed values, before finalizing the reflected bindings.
        lutShader =
          (frame.sampleCount ?? 1) === colorSamples &&
          !useResolved1xDepth &&
          !skyUseCloud &&
          canUseSkyViewLut(viewUboF32, VIEW_ATMOSPHERE_OFFSET)
            ? colorSamples === 4
              ? getLutSkyMsaaShader()
              : getLutSkyShader()
            : undefined;
        if (!lutShader) res.bindTexture(b, 4, luts.msHandle);
        res.bindTexture(b, 5, depthView);
        if (skyUseCloud) res.bindTexture(b, 6, cloudMap);
        bgId = b.finish();
      },
      encode: (pass, frame) => {
        if (bgId === 0) return;
        if (lutShader) {
          pass.drawFullscreen(lutShader, bgId as BindingSetId);
          return;
        }
        const baseSky = getSkyShader(colorSamples) ?? preOpaqueSkyShader;
        const useMsaaDepth = frame.sampleCount === 4 && !useResolved1xDepth;
        const shader = useMsaaDepth
          ? ((skyUseCloud ? getSkyMsaaCloudShadowShader(colorSamples) : undefined) ??
            getSkyMsaaShader(colorSamples) ??
            baseSky)
          : ((skyUseCloud ? getSkyCloudShadowShader(colorSamples) : undefined) ?? baseSky);
        pass.drawFullscreen(shader, bgId as BindingSetId);
      },
    });
  };

  const installAerialComposePass = (
    builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
    targets: KernelPipelineTargets,
    luts: {
      readonly transHandle: KernelGraphTextureHandle;
      readonly msHandle: KernelGraphTextureHandle;
      readonly distHandle: KernelGraphTextureHandle;
    },
    aerial: AerialLutHandles,
    useCompute3d: boolean,
  ): Result<void, KernelError> => {
    const occ = targets.extras?.[LIGHT_SHAFT_OCCLUSION_EXTRA_KEY];
    const programs = occ ? occludedCompose : plainCompose;
    const dstColor = targets.currentColor ?? targets.sceneColor;
    const msaaColor = targets.msaaColor;
    const colorSamples: 1 | 4 = msaaColor !== undefined ? 4 : 1;
    const resolvedDepth = resolvePostOpaqueDepthTarget(targets, colorSamples);
    if (resolvedDepth === undefined) return ok(undefined);
    const { depthTarget, useResolved1xDepth } = resolvedDepth;
    const depthView = builder.view(depthTarget, { aspect: 'depth-only' });
    const bindings = createAtmosphereCompositionBindings(
      depthView,
      {
        supportsCompute: useCompute3d,
        transmittance: luts.transHandle,
        multipleScattering: luts.msHandle,
        distantSkyLight: luts.distHandle,
        aerialPerspective: aerial.lumRgbHandle,
        aerialTransmittance: aerial.extRgbHandle,
        aerialFast: aerial.fast3dHandle,
        packedMedium: aerial.pmHandle,
        packedAerial: aerial.paRgbHandle,
        packedAerialFast: aerial.paFastHandle,
      },
      occ,
    );
    targets.setExtra?.(ATMOSPHERE_OPAQUE_FOG_HANDLED_EXTRA_SLOT, dstColor);
    return builder.addRasterPass(lutPassName(ATMOSPHERE_COMPOSITION_STAGE_LABEL, 'aerial'), {
      // Only view inputs decide this draw. It may share the sky's HDR attachment lifetime.
      allowEarlyWhen: true,
      when: (frame) =>
        (!state.backgroundOnly && state.aerialPerspectiveDistanceScale > 0) ||
        (frame.fog !== undefined && frame.fog.mode !== 'none'),
      reads: bindings.reads,
      colorAttachments: [
        msaaColor !== undefined
          ? {
              target: msaaColor,
              resolveTarget: dstColor,
              loadOp: 'load',
              storeOp: 'auto',
              clearColor: [0, 0, 0, 1],
            }
          : { target: dstColor, loadOp: 'load', storeOp: 'store', clearColor: [0, 0, 0, 1] },
      ],
      prepare: (frame, res) => {
        packAtmosphereComposeViewUniform(
          viewUboF32,
          frame,
          ownsOpaqueFog ?? frame.externalOpaqueFog === true,
        );
        packFogExclusion(viewUboF32, frame, targets);
        bindings.prepare(
          frame,
          res,
          viewUboF32,
          viewUboBytes,
          state.aerialPerspectiveQuality === 'fast',
        );
      },
      encode: (pass, frame) => {
        if (bindings.scatterBg === 0) return;
        const msaaDepth = frame.sampleCount === 4 && !useResolved1xDepth;
        if (state.aerialPerspectiveQuality === 'fast') {
          const fastShader = programs[bindings.fastKind](msaaDepth, colorSamples);
          if (fastShader !== undefined) {
            pass.drawFullscreen(fastShader, bindings.scatterBg);
          }
          return;
        }
        const ext = msaaDepth
          ? getComposeExtMsaaShader(colorSamples)
          : getComposeExtShader(colorSamples);
        const inscatter = programs.inscatter(msaaDepth, colorSamples);
        if (ext && inscatter) {
          pass.drawFullscreen(ext, bindings.extBg);
          pass.drawFullscreen(inscatter, bindings.scatterBg);
        }
      },
    });
  };

  // UE 5.8.1 (DeferredShadingRenderer.cpp:2438, 3784; SkyAtmosphereRendering.cpp:2116-2119):
  // Atmosphere LUT generation stays in `'before-opaque'`, while sky background draw defaults
  // to `'after-opaque'` (in `aerialFeature`, post-opaque & post-`lumen-hwrt`, depth-tested
  // against Reverse-Z DeviceZ == 0.0) so `main`/`g-buffer` keeps `loadOp: 'clear'`.
  // Explicit `options.stage === 'before-opaque'` preserves legacy pre-opaque sky drawing, and
  // `backgroundOnly === true` (where ECS autowire disables `aerialFeature`) falls back to pre-opaque.
  const featureStage: KernelRenderFeatureStage = options.stage ?? 'before-opaque';
  const drawPostOpaqueBackgroundInAerial = options.stage === undefined;
  const drawPostOpaqueBackgroundInFeature =
    options.stage !== undefined && options.stage !== 'before-opaque';
  const shouldDrawPreOpaqueBackground = (): boolean =>
    options.stage === 'before-opaque' || (options.stage === undefined && state.backgroundOnly);
  const cloudShadowExtraSlot = `${prefix}.cloud-shadow`;

  const feature: AtmosphereBackgroundAwareFeature<KernelStandardPipelineFrame> = {
    name: prefix,
    stage: featureStage,
    drawsPreOpaqueBackground: shouldDrawPreOpaqueBackground,
    needsResolvedDepth: drawPostOpaqueBackgroundInFeature && !supportsCompute,
    onFrameSubmitted: commitAtmospherePendingState,
    onFrameDiscarded: discardAtmospherePendingState,
    ...(featureStage === 'before-opaque'
      ? { before: [`${prefix}.ibl`] }
      : {
          after: [
            'kernel.projected-decals',
            'kernel.capsule-shadow',
            'kernel.pcss-contact',
            'kernel.subsurface-scatter',
            'lumen-hwrt',
            'baked-field',
            'kernel.ssr',
            'kernel.planar-reflection',
          ],
          before: [`${prefix}.aerial`, 'kernel.volumetric-cloud', 'kernel.points-lines'],
        }),
    enabled: options.enabled ?? true,
    install(builder, targets) {
      if (featureStage !== 'before-opaque' && targets.sceneDepth === undefined) {
        return ok(undefined);
      }
      if (!ensureBaseLutResources()) return ok(undefined);
      const lutsRes = importBaseLuts(builder);
      if (!lutsRes.ok) return lutsRes;
      const luts = lutsRes.value;

      // Resolved at the start of every frame: the placement for this view's camera.
      const cloudMap = builder.importTexture(
        `${prefix}.cloud-shadow`,
        { format: 'rgba16float' },
        (frame) => {
          cloudShadow = cloudShadowSource?.(frame.camera.position);
          return cloudShadow?.texture ?? frame.defaultWhiteTexture;
        },
      );
      if (!cloudMap.ok) return cloudMap;
      targets.setExtra?.(cloudShadowExtraSlot, cloudMap.value);

      let ranComputeBase = false;
      if (supportsCompute && !state.backgroundOnly) {
        const compRes = installComputeBaseLutPasses(builder, luts, cloudMap.value);
        if (!compRes.ok) return compRes;
        ranComputeBase = compRes.value;
      }
      if (!ranComputeBase) {
        const rastRes = installRasterBaseLutPasses(builder, luts, cloudMap.value);
        if (!rastRes.ok) return rastRes;
      }

      let aerial: AerialLutHandles = {};
      if (!state.backgroundOnly && ensureAerialLutResources()) {
        const aerialRes = supportsCompute
          ? installComputeAerialLutPasses(builder, luts.transHandle, luts.msHandle)
          : installRasterAerialLutPasses(builder, luts.transHandle, luts.msHandle, luts.distHandle);
        if (!aerialRes.ok) return aerialRes;
        if (aerialRes.value !== undefined) aerial = aerialRes.value;
      }

      const cloudSources: KernelGraphAtmosphereCloudSources = {
        transmittance: luts.transHandle,
        multipleScattering: luts.msHandle,
        distantSkyLight: luts.distHandle,
        getAtmosphereGeometry: () => ({
          planetRadiusMeters: state.planetRadius,
          atmosphereHeightMeters: state.atmosphereHeight,
        }),
      };
      const bundle: KernelGraphAtmosphereBundle = {
        supportsCompute,
        transmittance: luts.transHandle,
        multipleScattering: luts.msHandle,
        skyView: luts.svHandle,
        distantSkyLight: luts.distHandle,
        aerialPerspective: aerial.lumRgbHandle,
        aerialTransmittance: aerial.extRgbHandle,
        aerialFast: aerial.fast3dHandle,
        packedMedium: aerial.pmHandle,
        packedAerial: aerial.paRgbHandle,
        packedAerialFast: aerial.paFastHandle,
        cloudSources,
        isBackgroundOnly: () => state.backgroundOnly,
        isFastAerialPerspective: () => state.aerialPerspectiveQuality === 'fast',
        hasAerialPerspective: () =>
          !state.backgroundOnly && state.aerialPerspectiveDistanceScale > 0,
        packViewUniform: (out, frame, packOpts) =>
          packAtmosphereComposeViewUniform(
            out,
            frame,
            packOpts?.ownsOpaqueFog ?? ownsOpaqueFog ?? frame.externalOpaqueFog === true,
          ),
      };
      publishGraphAtmosphereExtras(targets, bundle);

      if (shouldDrawPreOpaqueBackground()) {
        return installPreOpaqueBackgroundPass(builder, targets, luts, cloudMap.value);
      }
      if (drawPostOpaqueBackgroundInFeature) {
        return installPostOpaqueBackgroundPass(builder, targets, luts, cloudMap.value);
      }
      return ok(undefined);
    },
  };

  const readExistingAerialLuts = (targets: KernelPipelineTargets): AerialLutHandles | undefined => {
    const extras = targets.extras;
    if (extras === undefined) return undefined;
    if (supportsCompute) {
      const lumRgbHandle = extras[ATMOSPHERE_LUT_AERIAL_PERSPECTIVE_SLOT];
      const extRgbHandle = extras[ATMOSPHERE_LUT_AERIAL_TRANSMITTANCE_SLOT];
      const fast3dHandle = extras[ATMOSPHERE_LUT_AERIAL_FAST_SLOT];
      return lumRgbHandle !== undefined && extRgbHandle !== undefined && fast3dHandle !== undefined
        ? { lumRgbHandle, extRgbHandle, fast3dHandle }
        : undefined;
    }
    const pmHandle = extras[ATMOSPHERE_LUT_PACKED_MEDIUM_SLOT];
    const paRgbHandle = extras[ATMOSPHERE_LUT_PACKED_AERIAL_SLOT];
    const paFastHandle = extras[ATMOSPHERE_LUT_PACKED_AERIAL_FAST_SLOT];
    return pmHandle !== undefined && paRgbHandle !== undefined && paFastHandle !== undefined
      ? { pmHandle, paRgbHandle, paFastHandle }
      : undefined;
  };

  const resolveAerialBaseLuts = (
    builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
    targets: KernelPipelineTargets,
  ): Result<
    | {
        readonly transHandle: KernelGraphTextureHandle;
        readonly msHandle: KernelGraphTextureHandle;
        readonly distHandle: KernelGraphTextureHandle;
      }
    | undefined,
    KernelError
  > => {
    const transRes = resolveSharedLut(
      builder,
      targets.extras?.[ATMOSPHERE_LUT_TRANSMITTANCE_SLOT],
      `${prefix}.aerial-ref-transmittance`,
      256,
      64,
      () => transmittanceTexId,
    );
    if (!transRes.ok || transRes.value === undefined) return transRes.ok ? ok(undefined) : transRes;
    const msRes = resolveSharedLut(
      builder,
      targets.extras?.[ATMOSPHERE_LUT_MULTISCATTER_SLOT],
      `${prefix}.aerial-ref-multiscatter`,
      32,
      32,
      () => multiscatterTexId,
    );
    if (!msRes.ok || msRes.value === undefined) return msRes.ok ? ok(undefined) : msRes;
    const distRes = resolveSharedLut(
      builder,
      targets.extras?.[ATMOSPHERE_LUT_DISTANT_SLOT],
      `${prefix}.aerial-ref-distant`,
      1,
      1,
      () => distantTexId,
    );
    if (!distRes.ok || distRes.value === undefined) return distRes.ok ? ok(undefined) : distRes;
    return ok({
      transHandle: transRes.value,
      msHandle: msRes.value,
      distHandle: distRes.value,
    });
  };

  const installPostOpaqueAerialBackground = (
    builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
    targets: KernelPipelineTargets,
    baseLuts: {
      readonly transHandle: KernelGraphTextureHandle;
      readonly msHandle: KernelGraphTextureHandle;
      readonly distHandle: KernelGraphTextureHandle;
    },
  ): Result<void, KernelError> => {
    const svRes = resolveSharedLut(
      builder,
      targets.extras?.[ATMOSPHERE_LUT_SKY_VIEW_SLOT],
      `${prefix}.aerial-ref-sky-view`,
      192,
      208,
      () => skyViewTexId,
    );
    if (!svRes.ok || svRes.value === undefined) return svRes.ok ? ok(undefined) : svRes;
    let cloudMapHandle = targets.extras?.[cloudShadowExtraSlot];
    if (cloudMapHandle === undefined) {
      const cloudMapRes = builder.importTexture(
        `${prefix}.aerial-cloud-shadow`,
        { format: 'rgba16float' },
        (frame) => {
          cloudShadow = cloudShadowSource?.(frame.camera.position);
          return cloudShadow?.texture ?? frame.defaultWhiteTexture;
        },
      );
      if (!cloudMapRes.ok) return cloudMapRes;
      cloudMapHandle = cloudMapRes.value;
    }
    return installPostOpaqueBackgroundPass(
      builder,
      targets,
      { ...baseLuts, svHandle: svRes.value },
      cloudMapHandle,
    );
  };

  const aerialFeature: KernelRenderFeature<KernelStandardPipelineFrame> | undefined = {
    name: `${prefix}.aerial`,
    needsResolvedDepth: !supportsCompute,
    stage: options.aerialStage ?? 'after-opaque',
    after: [
      prefix,
      'kernel.projected-decals',
      'kernel.capsule-shadow',
      'kernel.pcss-contact',
      'kernel.subsurface-scatter',
      'lumen-hwrt',
      'baked-field',
      'kernel.ssr',
      'kernel.planar-reflection',
      'kernel.opaque-fog',
    ],
    before: ['kernel.volumetric-cloud', 'kernel.water-advanced', 'kernel.points-lines'],
    enabled: options.backgroundOnly !== true && (options.enabled ?? true),
    install(builder, targets) {
      if (state.backgroundOnly || targets.sceneDepth === undefined || !ensureBaseLutResources()) {
        return ok(undefined);
      }
      const baseRes = resolveAerialBaseLuts(builder, targets);
      if (!baseRes.ok || baseRes.value === undefined) return baseRes.ok ? ok(undefined) : baseRes;
      const baseLuts = baseRes.value;

      if (drawPostOpaqueBackgroundInAerial) {
        const bgRes = installPostOpaqueAerialBackground(builder, targets, baseLuts);
        if (!bgRes.ok) return bgRes;
      }

      if (
        targets.extras?.[ATMOSPHERE_OPAQUE_FOG_HANDLED_EXTRA_SLOT] !== undefined ||
        !ensureAerialLutResources()
      ) {
        return ok(undefined);
      }

      const existingAerial = readExistingAerialLuts(targets);
      if (existingAerial !== undefined) {
        return installAerialComposePass(
          builder,
          targets,
          baseLuts,
          existingAerial,
          supportsCompute,
        );
      }

      const aerialRes = supportsCompute
        ? installComputeAerialLutPasses(builder, baseLuts.transHandle, baseLuts.msHandle)
        : installRasterAerialLutPasses(
            builder,
            baseLuts.transHandle,
            baseLuts.msHandle,
            baseLuts.distHandle,
          );
      if (!aerialRes.ok || aerialRes.value === undefined) {
        return aerialRes.ok ? ok(undefined) : aerialRes;
      }
      return installAerialComposePass(builder, targets, baseLuts, aerialRes.value, supportsCompute);
    },
  };

  return ok({
    feature,
    aerialFeature,
    iblFeature,
    setSunDirection(dir) {
      state.explicitSunDir = dir;
    },
    setParams(params) {
      applySunAndSurfaceParams(state, params);
      applyMediumOpticsParams(state, params);
    },
    getSnapshot() {
      return {
        ...(state.explicitSunDir === undefined
          ? {}
          : {
              sunDirection: [
                state.explicitSunDir[0],
                state.explicitSunDir[1],
                state.explicitSunDir[2],
              ] as const,
            }),
        sunColor: [state.sunColor[0], state.sunColor[1], state.sunColor[2]] as const,
        sunIntensity: state.sunIntensity,
        skyLuminanceFactor: [
          state.skyLuminanceFactor[0],
          state.skyLuminanceFactor[1],
          state.skyLuminanceFactor[2],
        ] as const,
        turbidity: state.turbidity,
        mieAnisotropy: state.mieAnisotropy,
        groundColor: [state.groundColor[0], state.groundColor[1], state.groundColor[2]] as const,
        exposureScale: state.exposureScale,
        sunAngularRadius: state.sunAngularRadius,
        physical: state.physical,
        planetRadius: state.planetRadius,
        atmosphereHeight: state.atmosphereHeight,
        rayleighScattering: [
          state.rayleighScattering[0],
          state.rayleighScattering[1],
          state.rayleighScattering[2],
        ] as const,
        rayleighScaleHeight: state.rayleighScaleHeight,
        mieScattering: state.mieScattering,
        mieAbsorption: state.mieAbsorption,
        mieScaleHeight: state.mieScaleHeight,
        absorption: [state.absorption[0], state.absorption[1], state.absorption[2]] as const,
        absorptionPeakHeight: state.absorptionPeakHeight,
        absorptionHalfWidth: state.absorptionHalfWidth,
        multipleScattering: state.multipleScattering,
        aerialPerspectiveDistanceScale: state.aerialPerspectiveDistanceScale,
        aerialPerspectiveQuality: state.aerialPerspectiveQuality,
        fastAerialDepth: state.fastAerialDepth,
        sampleCountMaxPerSlice: state.sampleCountMaxPerSlice,
        skyAtmosphereAffectsHeightFog: state.skyAtmosphereAffectsHeightFog,
        backgroundOnly: state.backgroundOnly,
      };
    },
    syncIbl(active, signature, useSh = true) {
      if (signature === undefined) {
        baseIblSignature = undefined;
        iblActive = false;
        cachedIblSignature = undefined;
        requestedIblSignature = undefined;
        pendingIblSignature = undefined;
        iblDirty = false;
        irradiance?.resolve(assets, shResources.shCoeffsBufId, undefined);
        return { binding: undefined, needsEnable: false };
      }
      baseIblSignature = signature;
      iblActive = active;
      if (!active) {
        iblDirty = false;
        irradiance?.resolve(assets, shResources.shCoeffsBufId, undefined);
        return { binding: undefined, needsEnable: false };
      }
      if (!ensureIblResources() || skyCubeId === undefined) {
        return { binding: undefined, needsEnable: false };
      }
      const needsEnable = !iblFeatureEnabled;
      if (needsEnable) iblFeatureEnabled = true;
      const cloudSig = cloudSkyCaptureSource?.getSignature(lastCloudCaptureCameraPos);
      const composedSig = cloudSig !== undefined ? `${signature}|cloud:${cloudSig}` : signature;
      requestedIblSignature = composedSig;
      if (cachedIblSignature !== composedSig) {
        iblDirty = true;
      }
      if (supportsCompute && useSh) irradiance ??= new SubmittedSkyIrradiance();
      const skySh =
        useSh && irradiance !== undefined
          ? (irradiance.resolve(
              assets,
              shResources.shCoeffsBufId,
              !iblDirty && cachedIblSignature === composedSig ? composedSig : undefined,
            ) ?? irradiance.getCached(composedSig))
          : undefined;
      return {
        binding: {
          textureId: skyCubeId,
          mipCount: SKY_IBL_CUBE_MIPS,
          ...(skySh === undefined ? {} : { skySh }),
        },
        needsEnable,
      };
    },
    setCloudShadowSource(source) {
      cloudShadowSource = source;
      if (source === undefined) cloudShadow = undefined;
      cachedSkyViewSig = undefined;
      cachedIblSkyViewSig = undefined;
    },
    setCloudSkyCaptureSource(source) {
      cloudSkyCaptureSource = source;
      cachedIblSignature = undefined;
      if (iblActive && baseIblSignature !== undefined && skyCubeId !== undefined) {
        iblDirty = true;
      }
    },
    refreshIblIfCloudChanged(cameraPosition) {
      if (cameraPosition !== undefined) {
        lastCloudCaptureCameraPos = cameraPosition;
      }
      if (!iblActive || baseIblSignature === undefined || skyCubeId === undefined) return;
      const cloudSig = cloudSkyCaptureSource?.getSignature(lastCloudCaptureCameraPos);
      const composedSig =
        cloudSig !== undefined ? `${baseIblSignature}|cloud:${cloudSig}` : baseIblSignature;
      requestedIblSignature = composedSig;
      if (cachedIblSignature !== composedSig) {
        iblDirty = true;
      }
    },
    dispose() {
      const destroyTex = (id: TextureId | undefined) => {
        if (id !== undefined) assets.destroyTexture?.(id);
      };
      destroyTex(skyRawCubeId);
      skyRawCubeId = undefined;
      destroyTex(skyCubeId);
      skyCubeId = undefined;
      destroyTex(transmittanceTexId);
      transmittanceTexId = undefined;
      destroyTex(multiscatterTexId);
      multiscatterTexId = undefined;
      destroyTex(skyViewTexId);
      skyViewTexId = undefined;
      destroyTex(iblSkyViewTexId);
      iblSkyViewTexId = undefined;
      destroyTex(distantTexId);
      distantTexId = undefined;
      destroyTex(aerialLumRgbTexId);
      aerialLumRgbTexId = undefined;
      destroyTex(aerialExtRgbTexId);
      aerialExtRgbTexId = undefined;
      destroyTex(aerialFastTexId);
      aerialFastTexId = undefined;
      destroyTex(packedMediumTexId);
      packedMediumTexId = undefined;
      destroyTex(packedAerialRgbTexId);
      packedAerialRgbTexId = undefined;
      destroyTex(packedAerialFastTexId);
      packedAerialFastTexId = undefined;
      disposeSkyShResources(assets, shResources);
      for (const shaderId of allocatedShaders.splice(0)) {
        assets.destroyShaderProgram?.(shaderId);
      }
      cachedTransmittanceSig = undefined;
      cachedMultiscatterSig = undefined;
      cachedSkyViewSig = undefined;
      cachedIblSkyViewSig = undefined;
      cachedSkyViewHadCloudShadow = false;
      cachedDistantSig = undefined;
      cachedPackedMediumSig = undefined;
      cachedAerialRgbSig = undefined;
      cachedAerialFastSig = undefined;
      cachedIblSignature = undefined;
      baseIblSignature = undefined;
      iblActive = false;
      lastCloudCaptureCameraPos = undefined;
      cloudSkyCaptureSource = undefined;
      requestedIblSignature = undefined;
      discardAtmospherePendingState();
      iblDirty = false;
      iblFeatureEnabled = false;
    },
  });
}
