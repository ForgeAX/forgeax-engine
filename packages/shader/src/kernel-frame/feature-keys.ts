// Zero-WGSL, zero-feature-import shared slot keys and tiny pure helpers for `kernel-frame`.
// Decouples core pipeline passes from optional render features so unused features tree-shake to 0 B.

import type {
  KernelGraphFrameResources,
  KernelGraphTextureHandle,
  KernelPipelineTargets,
  KernelRenderFeature,
  KernelRenderGraphBuilderLike,
} from './kernel-interfaces.js';
import type { BufferId, ShaderProgramId } from './kernel-primitives.js';
import { type KernelError, ok, type Result } from './kernel-primitives.js';
import { resolveRenderScaledExtent } from './math.js';
import type {
  KernelStandardCameraInput,
  KernelStandardLightShaftsProfile,
  KernelStandardPipelineFrame,
} from './types.js';

export const ATMOSPHERE_SKY_FEATURE_NAME = 'kernel.atmosphere-sky';
export const ATMOSPHERE_BACKGROUND_PASS_NAME = 'atmosphere-background';
export const ATMOSPHERE_COMPOSITION_PASS_NAME = 'atmosphere-opaque-composition';
export const ATMOSPHERE_EXTRAS_KEY = 'atmosphere';
export const ATMOSPHERE_CLOUD_SOURCES_EXTRAS_KEY = 'atmosphereCloudSources';
export const ATMOSPHERE_BACKGROUND_PRE_OPAQUE_EXTRA_KEY = 'atmosphere-background-pre-opaque';
export const ATMOSPHERE_OPAQUE_FOG_HANDLED_EXTRA_KEY = 'opaque-fog-handled';
export const ATMOSPHERE_LUT_TRANSMITTANCE_KEY = 'atmo-lut-transmittance';
export const ATMOSPHERE_LUT_MULTISCATTER_KEY = 'atmo-lut-multiscatter';
export const ATMOSPHERE_LUT_SKY_VIEW_KEY = 'atmo-lut-sky-view';
export const ATMOSPHERE_LUT_DISTANT_KEY = 'atmo-lut-distant';

export const LIGHT_SHAFT_OCCLUSION_FEATURE_NAME = 'kernel.light-shaft-occlusion';
export const LIGHT_SHAFT_OCCLUSION_EXTRA_KEY = 'light-shaft-occlusion';

export const BLOOM_QUALITY_LOW = 3 as const;
export const BLOOM_QUALITY_MEDIUM = 4 as const;
export const BLOOM_QUALITY_HIGH = 5 as const;

export const DEFAULT_LIGHT_SHAFTS_PROFILE: KernelStandardLightShaftsProfile =
  /*#__PURE__*/ Object.freeze({
    enabled: true,
    downSampleFactor: 2,
    blurPasses: 3,
    numSamples: 12,
    firstPassDistance: 0.1,
  });

export function resolveLightShaftOcclusionFormat(r16floatRenderable: boolean) {
  return r16floatRenderable ? 'r16float' : 'rgba16float';
}

export function resolveLightShaftBloomFormat(rg11b10ufloatRenderable: boolean) {
  return rg11b10ufloatRenderable ? 'rg11b10ufloat' : 'rgba16float';
}

export function resolveDofSceneExtent(
  surfaceWidth: number,
  surfaceHeight: number,
  renderScale: number | undefined,
): { readonly width: number; readonly height: number } {
  return resolveRenderScaledExtent(surfaceWidth, surfaceHeight, renderScale);
}

/** Input contract for determining whether Forward opaque draws split into `main` -> fog -> `main-unfogged`. */
export interface ForwardOpaqueFogSplitInput {
  readonly lane?: 'forward' | 'deferred' | undefined;
  readonly analyticFog: boolean;
  readonly clouds?: boolean | undefined;
  readonly hasUnfoggedOpaque: boolean;
  readonly atmosphere?: boolean | undefined;
  readonly atmosphereBackgroundOnly?: boolean | undefined;
}

/**
 * Returns `true` when Forward opaque geometry should split into:
 * `main` (fogged opaque) -> `addOpaqueFogPasses` -> `main-unfogged` (`Material.fog === false`).
 */
export function forwardOpaqueFogSplit(input: ForwardOpaqueFogSplitInput): boolean {
  return (
    input.lane !== 'deferred' &&
    input.atmosphere === true &&
    input.atmosphereBackgroundOnly !== true &&
    input.clouds !== true &&
    input.hasUnfoggedOpaque === true &&
    input.analyticFog === true
  );
}

// PostProcessQuality 0..4. The horizontal pass halves its width at this radius.
export const FAST_BLUR_THRESHOLD = [0, 2, 3, 100, 100] as const;

export function gaussianBlurRadius(width: number, sizePercent: number): number {
  return Math.fround(Math.fround(width * Math.fround(sizePercent)) * Math.fround(0.01)) * 0.5;
}

export const BLOOM_MIP_SCALES = [0.5, 0.25, 0.125, 0.0625, 0.03125] as const;
export const BLOOM_LEVEL_COUNT = BLOOM_MIP_SCALES.length;
const BLOOM_STAGE_UBO_FLOATS = 4;

export type BloomQualityLevel =
  | typeof BLOOM_QUALITY_LOW
  | typeof BLOOM_QUALITY_MEDIUM
  | typeof BLOOM_QUALITY_HIGH;

export interface BloomBlurUboBank {
  /** Horizontal stage UBOs (`level 0..4`): `[level, 0, 0, packed]`. */
  readonly horizF32: readonly Float32Array[];
  readonly horizBytes: readonly Uint8Array[];
  /** Vertical + coarse-to-fine merge UBOs (`level 0..4`): `[level, weight, coarserWeight, packed]`. */
  readonly vertF32: readonly Float32Array[];
  readonly vertBytes: readonly Uint8Array[];
  /** Legacy interleaved view (`[h0, v0, h1, v1, ...]`) kept for frame payload compatibility. */
  readonly f32: readonly Float32Array[];
  readonly bytes: readonly Uint8Array[];
}

/** Clamp/map authored `Camera.bloomQuality` into the closed `[3, 4, 5]` mip-count contract. */
export function resolveBloomQualityLevel(quality: number | undefined): BloomQualityLevel {
  if (quality === undefined || !Number.isFinite(quality)) return BLOOM_QUALITY_HIGH;
  const rounded = Math.trunc(quality);
  if (rounded <= BLOOM_QUALITY_LOW) return BLOOM_QUALITY_LOW;
  if (rounded === BLOOM_QUALITY_MEDIUM) return BLOOM_QUALITY_MEDIUM;
  return BLOOM_QUALITY_HIGH;
}

export function computeBloomStageWeights(
  level: number,
  levelCount: number,
  radius: number,
  packed: boolean,
): { readonly weight: number; readonly coarserWeight: number } {
  const factor = 1 - 0.2 * level;
  const scale = 1 - 2 * radius;
  const first = packed ? level : 0;
  const count = levelCount - first;
  const sum = count * (1 - 0.2 * first - 0.1 * (count - 1));
  const denom = sum * scale + 1.2 * count * radius;
  const weight = denom > 1e-6 ? (factor * scale + 1.2 * radius) / denom : 1 / Math.max(1, count);
  const hasCoarser = level + 1 < levelCount;
  const coarserWeight = hasCoarser ? (packed ? 1 - weight : 1) : 0;
  return { weight, coarserWeight };
}

export function createBloomBlurUboBank(): BloomBlurUboBank {
  const horizF32: Float32Array[] = [];
  const horizBytes: Uint8Array[] = [];
  const vertF32: Float32Array[] = [];
  const vertBytes: Uint8Array[] = [];
  const f32: Float32Array[] = [];
  const bytes: Uint8Array[] = [];
  for (let level = 0; level < BLOOM_LEVEL_COUNT; level++) {
    const h = new Float32Array(BLOOM_STAGE_UBO_FLOATS);
    const v = new Float32Array(BLOOM_STAGE_UBO_FLOATS);
    h[0] = level;
    v[0] = level;
    const hBytes = new Uint8Array(h.buffer, h.byteOffset, h.byteLength);
    const vBytes = new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
    horizF32.push(h);
    horizBytes.push(hBytes);
    vertF32.push(v);
    vertBytes.push(vBytes);
    f32.push(h, v);
    bytes.push(hBytes, vBytes);
  }
  updateBloomBlurParams({ horizF32, horizBytes, vertF32, vertBytes, f32, bytes }, 0.4, false);
  return { horizF32, horizBytes, vertF32, vertBytes, f32, bytes };
}

export function updateBloomBlurParams(
  bank: BloomBlurUboBank,
  radius: number,
  packed: boolean,
  quality?: number,
): void {
  const packedFlag = packed ? 1 : 0;
  const clampedRadius = Math.max(0, Math.min(1, Number.isFinite(radius) ? radius : 0.4));
  const activeLevelCount = resolveBloomQualityLevel(quality);
  for (let level = 0; level < BLOOM_LEVEL_COUNT; level++) {
    const h = bank.horizF32[level] as Float32Array;
    h[0] = level;
    h[1] = 0;
    h[2] = 0;
    h[3] = packedFlag;
    const v = bank.vertF32[level] as Float32Array;
    const effectiveLevel = Math.min(level, activeLevelCount - 1);
    const { weight, coarserWeight } = computeBloomStageWeights(
      effectiveLevel,
      activeLevelCount,
      clampedRadius,
      packed,
    );
    v[0] = level;
    v[1] = level < activeLevelCount ? weight : 0;
    v[2] = level < activeLevelCount ? coarserWeight : 0;
    v[3] = packedFlag;
  }
}

export const MOTION_BLUR_MAX_OBJECTS = 32;
export const MOTION_BLUR_TILE_GRID_DIM = 16;
export const MOTION_BLUR_TILE_COUNT = MOTION_BLUR_TILE_GRID_DIM * MOTION_BLUR_TILE_GRID_DIM;
const MOTION_BLUR_TILE_MASKS_OFFSET_U32 = 40 + MOTION_BLUR_MAX_OBJECTS * 8;
export const MOTION_BLUR_DEPTH_PARAMS_OFFSET_F32 =
  MOTION_BLUR_TILE_MASKS_OFFSET_U32 + MOTION_BLUR_TILE_COUNT;
export const MOTION_BLUR_UBO_FLOATS = MOTION_BLUR_DEPTH_PARAMS_OFFSET_F32 + 4;
export const MOTION_BLUR_UBO_BYTES = MOTION_BLUR_UBO_FLOATS * 4;

export interface MotionBlurFrameHandles {
  readonly shader: ShaderProgramId | 0;
  readonly msaaShader: ShaderProgramId | 0;
  readonly rasterTileMaxShader: ShaderProgramId | 0;
  readonly rasterTileMaxMsaaShader: ShaderProgramId | 0;
  readonly rasterNeighborMaxShader: ShaderProgramId | 0;
  readonly uboBytes: Uint8Array;
  readonly computeTileShader: ShaderProgramId | 0;
  readonly computeReconstructShader: ShaderProgramId | 0;
  readonly computeTileBuf: BufferId | 0;
  readonly computeParamsBytes: Uint8Array;
  readonly velocityViewBytes: Uint8Array | undefined;
}

const EMPTY_MOTION_BLUR_UBO_BYTES = /*#__PURE__*/ new Uint8Array(MOTION_BLUR_UBO_BYTES);
const EMPTY_MOTION_BLUR_COMPUTE_PARAMS_BYTES = /*#__PURE__*/ new Uint8Array(48);

export const EMPTY_MOTION_BLUR_HANDLES: MotionBlurFrameHandles = /*#__PURE__*/ Object.freeze({
  shader: 0,
  msaaShader: 0,
  rasterTileMaxShader: 0,
  rasterTileMaxMsaaShader: 0,
  rasterNeighborMaxShader: 0,
  uboBytes: EMPTY_MOTION_BLUR_UBO_BYTES,
  computeTileShader: 0,
  computeReconstructShader: 0,
  computeTileBuf: 0,
  computeParamsBytes: EMPTY_MOTION_BLUR_COMPUTE_PARAMS_BYTES,
  velocityViewBytes: undefined,
});

export interface LensPostFrameHandles {
  readonly barrelShader: ShaderProgramId | 0;
  readonly barrelBuf: BufferId | 0;
  readonly fxaaHdrShader: ShaderProgramId | 0;
  readonly outputEncodeShader: ShaderProgramId | 0;
  /** Single shared `POST_SCENE_COLOR_HALF_WGSL` (4-texel clamped box filter) shader program. */
  readonly halfSceneShader: ShaderProgramId | 0;
  readonly flarePrefilterShader: ShaderProgramId | 0;
  readonly flareBlurShader: ShaderProgramId | 0;
  readonly flareCompositeShader: ShaderProgramId | 0;
  readonly flareWithBloomShader: ShaderProgramId | 0;
  readonly flareBuf: BufferId | 0;
  readonly tonemapGlareLinearShader: ShaderProgramId | 0;
  readonly tonemapGlareDisplayShader: ShaderProgramId | 0;
}

export const EMPTY_LENS_POST_HANDLES: LensPostFrameHandles = /*#__PURE__*/ Object.freeze({
  barrelShader: 0,
  barrelBuf: 0,
  fxaaHdrShader: 0,
  outputEncodeShader: 0,
  halfSceneShader: 0,
  flarePrefilterShader: 0,
  flareBlurShader: 0,
  flareCompositeShader: 0,
  flareWithBloomShader: 0,
  flareBuf: 0,
  tonemapGlareLinearShader: 0,
  tonemapGlareDisplayShader: 0,
});

export const AUTO_EXPOSURE_MIDDLE_GREY = 0.18;
export const AUTO_EXPOSURE_DEFAULT_BIAS_EV = 1.0;
export const AUTO_EXPOSURE_DEFAULT_MIN_BRIGHTNESS = -8;
export const AUTO_EXPOSURE_DEFAULT_MAX_BRIGHTNESS = 8;
export const DEFAULT_WHITE_TEMPERATURE = 6500;
export const MAX_FROXEL_VOLUMETRIC_OWNERS = 11;

export const FEATURE_SCENE_VELOCITY = 'kernel.scene-velocity';
export const SHARED_VIEW_HZB_EXTRA_KEY = 'hzb' as const;
export const FORWARD_INLINE_SSR_HZB_MIPS = 6;

function mat4At(m: Float32Array, index: number, fallback = 0): number {
  return m[index] ?? fallback;
}

function safeReciprocal(value: number, fallback: number): number {
  return Math.abs(value) > 1e-6 ? 1 / value : fallback;
}

/**
 * Computes the inverse of a column-major 4x4 projection matrix (finite/infinite Reverse-Z,
 * Standard-Z, asymmetric/jittered perspective, or orthographic) into `out` (`DTL-P0-6`).
 */
export function invertKernelProjectionMat4(
  proj: Float32Array | undefined,
  out: Float32Array,
): void {
  out.fill(0);
  if (proj === undefined || proj.length < 16) {
    out[0] = 0.52;
    out[5] = 0.52;
    out[10] = 0;
    out[11] = -10.0;
    out[14] = -1;
    out[15] = 10.0;
    return;
  }
  const isPerspective =
    Math.abs(mat4At(proj, 11, -1)) > 1e-6 && Math.abs(mat4At(proj, 15, 0)) < 1e-6;
  if (isPerspective) {
    const a = mat4At(proj, 0, 1);
    const b = mat4At(proj, 5, 1);
    const g = mat4At(proj, 8, 0);
    const h = mat4At(proj, 9, 0);
    const c = mat4At(proj, 10, -1);
    const e = mat4At(proj, 11, -1);
    const d = mat4At(proj, 14, -0.1);
    const invA = safeReciprocal(a, 1);
    const invB = safeReciprocal(b, 1);
    const invE = 1 / e;
    out[0] = invA;
    out[5] = invB;
    out[11] = safeReciprocal(d, -10);
    out[12] = -g * invA * invE;
    out[13] = -h * invB * invE;
    out[14] = invE;
    out[15] = Math.abs(d) > 1e-6 ? -c / (d * e) : 10;
  } else {
    const invA = safeReciprocal(mat4At(proj, 0, 1), 1);
    const invB = safeReciprocal(mat4At(proj, 5, 1), 1);
    const invC = safeReciprocal(mat4At(proj, 10, -1), -1);
    out[0] = invA;
    out[5] = invB;
    out[10] = invC;
    out[12] = -mat4At(proj, 12, 0) * invA;
    out[13] = -mat4At(proj, 13, 0) * invB;
    out[14] = -mat4At(proj, 14, 0) * invC;
    out[15] = 1;
  }
}
export const SCENE_VELOCITY_EXTRA_KEY = 'sceneVelocity';
export const SCENE_VELOCITY_DEPTH_EXTRA_KEY = 'sceneVelocityDepth';
export const SCENE_COVERAGE_EXTRA_KEY = 'sceneCoverage';
export const TEMPORAL_UPSCALER_MATERIAL_CLASS_EXTRA_KEY = 'temporalUpscalerMaterialClass';
export const SCENE_SECONDARY_REACTIVITY_EXTRA_KEY = 'secondaryReactivity';
export const SCENE_TEMPORAL_MSAA_EXTRA_KEY = 'msaaTemporal';
export const PREPASS_CENTER_DEPTH_EXTRA_KEY = 'prepassCenterDepth';
export const PREPASS_DEPTH_PRIMED_EXTRA_KEY = 'prepassDepthPrimed';
export const PREPASS_DEPTH_SEEDED_PROBE_META_KEY = 'prepassDepthSeededProbe';
export const PREPASS_DISABLED_EXTRA_KEY = 'prepassDisabled';

export type GtaoNormalEncoding = 'view' | 'view-packed' | 'world';

export function gtaoNormalEncodingCode(encoding: GtaoNormalEncoding | undefined): number {
  if (encoding === 'view-packed') return 1;
  if (encoding === 'world') return 2;
  return 0;
}

export interface KernelGraphAtmosphereCloudSources {
  readonly transmittance: KernelGraphTextureHandle;
  readonly multipleScattering?: KernelGraphTextureHandle | undefined;
  readonly distantSkyLight?: KernelGraphTextureHandle | undefined;
  readonly getAtmosphereGeometry?:
    | (() => {
        readonly planetRadiusMeters: number;
        readonly atmosphereHeightMeters: number;
      })
    | undefined;
}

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

export const FAST_ATLAS_BINDING = 10;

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
  if (!fast) res.bindTexture(b, 2, trans);
  if (!fast) res.bindTexture(b, 3, multi);
  if (volume !== undefined) {
    res.bindTexture(b, 4, volume);
    if (!fast && extinction !== undefined) res.bindTexture(b, 5, extinction);
  }
  res.bindTexture(b, 6, distant);
  b.bindSampler(7, frame.postSampler);
  if (packed !== undefined) res.bindTexture(b, fast ? FAST_ATLAS_BINDING : 8, packed);
  return b.finish();
}

export function readGraphAtmosphereBundle(
  targets: KernelPipelineTargets,
): KernelGraphAtmosphereBundle | undefined {
  const raw = (targets.extras as Record<string, unknown> | undefined)?.[ATMOSPHERE_EXTRAS_KEY];
  if (raw === undefined || typeof raw !== 'object' || raw === null) return undefined;
  const candidate = raw as Partial<KernelGraphAtmosphereBundle>;
  if (candidate.transmittance === undefined || candidate.distantSkyLight === undefined) {
    return undefined;
  }
  return candidate as KernelGraphAtmosphereBundle;
}

export interface AtmosphereBackgroundAwareFeature<Frame> extends KernelRenderFeature<Frame> {
  readonly drawsPreOpaqueBackground?: (() => boolean) | boolean | undefined;
}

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

export interface LightShaftViewOwnerFeature<Frame> extends KernelRenderFeature<Frame> {
  readonly consumeOrPrepareView?: (
    camera: KernelStandardCameraInput,
    directOutput: boolean,
  ) => number | undefined;
}

/** Light-shaft view preparation hook invoked without importing `light-shafts-feature.ts`. */
export function invokeLightShaftFeatureView<Frame>(
  feature: KernelRenderFeature<Frame>,
  camera: KernelStandardCameraInput,
  directOutput: boolean,
): number | undefined {
  return (feature as LightShaftViewOwnerFeature<Frame>).consumeOrPrepareView?.(
    camera,
    directOutput,
  );
}

export interface OptionalDynamicGiSecondaryReflResult {
  readonly reflTex: KernelGraphTextureHandle;
  readonly frontDepthTex?: KernelGraphTextureHandle | undefined;
  readonly isActive: () => boolean;
}

export function installOptionalDynamicGiSecondaryRefl<WaterGbuffer = unknown>(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  targets: {
    readonly extraMeta?: Readonly<Record<string, unknown>> | undefined;
    readonly setExtra?: ((key: string, handle: KernelGraphTextureHandle) => void) | undefined;
    readonly setExtraMeta?: ((key: string, value: unknown) => void) | undefined;
  },
  enabled: boolean,
  kind: 'slw' | 'front-layer',
  opaqueDepth: KernelGraphTextureHandle,
  queueRange: readonly [number, number],
  renderScale?: number,
  waterGbuffer?: WaterGbuffer,
): Result<OptionalDynamicGiSecondaryReflResult | undefined, KernelError> {
  if (!enabled) return ok(undefined);
  const installer = targets.extraMeta?.dynamicGiSecondaryReflInstaller as
    | ((
        builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
        kind: 'slw' | 'front-layer',
        opaqueDepth: KernelGraphTextureHandle,
        queueRange: readonly [number, number],
        renderScale?: number,
        waterGbuffer?: WaterGbuffer,
      ) => Result<OptionalDynamicGiSecondaryReflResult, KernelError>)
    | undefined;
  if (installer === undefined) return ok(undefined);
  const res = installer(builder, kind, opaqueDepth, queueRange, renderScale, waterGbuffer);
  if (!res.ok) return res;
  if (kind === 'slw') {
    targets.setExtra?.('dynamicGiSlwRefl', res.value.reflTex);
  } else {
    targets.setExtra?.('dynamicGiFrontLayerRefl', res.value.reflTex);
    if (res.value.frontDepthTex !== undefined) {
      targets.setExtra?.('dynamicGiFrontLayerDepth', res.value.frontDepthTex);
    }
    targets.setExtraMeta?.('dynamicGiFrontLayerReflectionsActive', res.value.isActive);
  }
  return ok(res.value);
}

export function installOptionalDynamicGiTranslucencyRcRefl(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  targets: {
    readonly extras?: Readonly<Record<string, KernelGraphTextureHandle | undefined>> | undefined;
    readonly extraMeta?: Readonly<Record<string, unknown>> | undefined;
    readonly setExtra?: ((key: string, handle: KernelGraphTextureHandle) => void) | undefined;
  },
  enabled: boolean,
): Result<KernelGraphTextureHandle | undefined, KernelError> {
  if (!enabled) return ok(undefined);
  if (targets.extras?.dynamicGiTranslucencyRcAtlas !== undefined) {
    return ok(targets.extras.dynamicGiTranslucencyRcAtlas);
  }
  const installer = targets.extraMeta?.dynamicGiTranslucencyRcReflInstaller as
    | ((
        builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
      ) => Result<KernelGraphTextureHandle, KernelError>)
    | undefined;
  if (installer === undefined) return ok(undefined);
  const res = installer(builder);
  if (!res.ok) return res;
  targets.setExtra?.('dynamicGiTranslucencyRcAtlas', res.value);
  return ok(res.value);
}

/** Hard upper cap on physical VSM page slots (`4,096` pages = `256 MiB`, subject to device limits). */
export const VSM_HARD_MAX_PHYSICAL_PAGES = 4096;

export function isVirtualShadowMapOptionEnabled(
  opt: boolean | import('./virtual-shadow-map/vsm-types.js').VirtualShadowMapOptions | undefined,
): boolean {
  if (typeof opt === 'boolean') return opt;
  if (opt !== undefined && typeof opt === 'object') return opt.enabled !== false;
  return false;
}

const VSM_PROFILE_KEYS = new Set([
  'enabled',
  'clipmapLevels',
  'firstLevelExtent',
  'middleLevelExtent',
  'snapPages',
  'maxPhysicalPages',
  'maxPoolBytes',
  'maxRasterWindows',
  'maxWindowClusterIndices',
  'fineClusterReferences',
  'debugMode',
  'attributionStats',
  'disablePageRectBoundsConvergence',
  'levelSelectionPolicy',
  'dynamicBudget',
  'smrt',
  'separateStaticCache',
]);

const VSM_DEBUG_MODES = new Set([
  'vsm-pages',
  'vsm-slots',
  'vsm-invalidation',
  'vsm-fallback',
  'vsm-wanted-level',
  'vsm-sampled-level',
  'vsm-cross-level-reason',
]);

const VSM_DYNAMIC_BUDGET_KEYS = new Set([
  'enabled',
  'loadLimit',
  'maxLodBias',
  'overBudgetLerp',
  'recoveryLerp',
  'recoveryDelayFrames',
  'maxFeedbackAgeFrames',
]);

const VSM_LEVEL_POLICY_KEYS = new Set([
  'kind',
  'nearRadiusRatio',
  'middleRadiusRatio',
  'resolutionLodBias',
  'distanceMetric',
]);

function isPlainVsmRecord(v: unknown): v is Record<string, unknown> {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

function isFiniteInRange(v: unknown, lo: number, hi: number): boolean {
  return typeof v === 'number' && Number.isFinite(v) && v >= lo && v <= hi;
}

function isOptionalIntInRange(v: unknown, lo: number, hi: number): boolean {
  return v === undefined || (Number.isInteger(v) && isFiniteInRange(v, lo, hi));
}

function validateVirtualShadowMapBudgets(vsm: Record<string, unknown>): string | undefined {
  if (!isOptionalIntInRange(vsm.maxPhysicalPages, 1, VSM_HARD_MAX_PHYSICAL_PAGES))
    return `RenderProfile.virtualShadowMap.maxPhysicalPages must be an integer in [1, ${VSM_HARD_MAX_PHYSICAL_PAGES}]`;
  if (
    vsm.maxPoolBytes !== undefined &&
    (!Number.isInteger(vsm.maxPoolBytes) || (vsm.maxPoolBytes as number) < 65536)
  )
    return 'RenderProfile.virtualShadowMap.maxPoolBytes must be an integer >= 65536';
  if (vsm.fineClusterReferences !== undefined && typeof vsm.fineClusterReferences !== 'boolean')
    return 'RenderProfile.virtualShadowMap.fineClusterReferences must be boolean';
  if (!isOptionalIntInRange(vsm.maxRasterWindows, 1, 256))
    return 'RenderProfile.virtualShadowMap.maxRasterWindows must be an integer in [1, 256]';
  if (
    vsm.maxWindowClusterIndices !== undefined &&
    (!Number.isInteger(vsm.maxWindowClusterIndices) || (vsm.maxWindowClusterIndices as number) < 12)
  )
    return 'RenderProfile.virtualShadowMap.maxWindowClusterIndices must be an integer >= 12';
  return undefined;
}

function validateVirtualShadowMapPolicyAndDynamicBudget(
  vsm: Record<string, unknown>,
): string | undefined {
  if (vsm.clipmapLevels !== undefined && vsm.clipmapLevels !== 2 && vsm.clipmapLevels !== 3)
    return 'RenderProfile.virtualShadowMap.clipmapLevels must be 2 or 3';
  if (vsm.middleLevelExtent !== undefined && !isFiniteInRange(vsm.middleLevelExtent, 1, 8192))
    return 'RenderProfile.virtualShadowMap.middleLevelExtent must be in [1, 8192]';
  if (vsm.attributionStats !== undefined && typeof vsm.attributionStats !== 'boolean')
    return 'RenderProfile.virtualShadowMap.attributionStats must be boolean';
  if (
    vsm.disablePageRectBoundsConvergence !== undefined &&
    typeof vsm.disablePageRectBoundsConvergence !== 'boolean'
  )
    return 'RenderProfile.virtualShadowMap.disablePageRectBoundsConvergence must be boolean';
  const pol = vsm.levelSelectionPolicy;
  if (pol !== undefined && typeof pol !== 'function') {
    if (!isPlainVsmRecord(pol) || Object.keys(pol).some((k) => !VSM_LEVEL_POLICY_KEYS.has(k)))
      return 'RenderProfile.virtualShadowMap.levelSelectionPolicy is invalid';
  }
  const dyn = vsm.dynamicBudget;
  if (dyn !== undefined && typeof dyn !== 'boolean') {
    if (!isPlainVsmRecord(dyn) || Object.keys(dyn).some((k) => !VSM_DYNAMIC_BUDGET_KEYS.has(k)))
      return 'RenderProfile.virtualShadowMap.dynamicBudget is invalid';
  }
  return undefined;
}

export function validateVirtualShadowMapProfile(vsm: unknown): string | undefined {
  if (vsm === undefined || typeof vsm === 'boolean') return undefined;
  if (!isPlainVsmRecord(vsm) || Object.keys(vsm).some((key) => !VSM_PROFILE_KEYS.has(key)))
    return 'RenderProfile.virtualShadowMap must be a boolean or valid VirtualShadowMap options object';
  if (vsm.enabled !== undefined && typeof vsm.enabled !== 'boolean')
    return 'RenderProfile.virtualShadowMap.enabled must be boolean';
  if (vsm.firstLevelExtent !== undefined && !isFiniteInRange(vsm.firstLevelExtent, 1, 8192))
    return 'RenderProfile.virtualShadowMap.firstLevelExtent must be in [1, 8192]';
  if (!isOptionalIntInRange(vsm.snapPages, 1, 64))
    return 'RenderProfile.virtualShadowMap.snapPages must be an integer in [1, 64]';
  if (
    vsm.debugMode !== undefined &&
    (typeof vsm.debugMode !== 'string' || !VSM_DEBUG_MODES.has(vsm.debugMode))
  )
    return 'RenderProfile.virtualShadowMap.debugMode must be a valid VSM debug mode';
  return (
    validateVirtualShadowMapPolicyAndDynamicBudget(vsm) ?? validateVirtualShadowMapBudgets(vsm)
  );
}
