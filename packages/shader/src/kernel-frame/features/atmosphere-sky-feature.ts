import {
  buildPreOpaqueAtmosphereBackgroundWgsl,
  withAtmosphereCloudShadowVisibility,
} from '../../kernel/features-wgsl/atmosphere-sky.js';
import { packFogExclusion } from '../height-fog-range.js';

export { buildPreOpaqueAtmosphereBackgroundWgsl };

// Single-Authority Physical Spherical Atmosphere Sky KernelRenderFeature on KernelRenderGraph:
//   - Consumes `@forgeax/engine-shader` atmosphere modules directly (zero inline WGSL)
//   - Runs Transmittance (256x64), Multi-Scatter (32x32), Distant Sky Light (1x1),
//     Sky-View (192x104), Aerial Perspective LUTs (3D compute or 2D raster
//     with an RGBA16F fast atlas or packed RGBA32Uint RGB transport) and IBL cubemap + SH in `'before-opaque'`
//   - Publishes LUT handles + `atmosphereCloudSources` + `atmosphere` bundle onto `targets.extras`
//   - Uses `rgba16float` (never `rgba32float`) render targets on `!supportsCompute` (CAP-P0-11)
//   - Defaults `atmosphere-background` (depth-tested at Reverse-Z DeviceZ == 0.0) and
//     `atmosphere-opaque-composition` to `'after-opaque'` post-opaque & post-`dynamic-gi`
//.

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
import {
  ATMOSPHERE_BACKGROUND_PRE_OPAQUE_EXTRA_KEY as ATMOSPHERE_BACKGROUND_PRE_OPAQUE_EXTRA_SLOT,
  ATMOSPHERE_BACKGROUND_PASS_NAME as ATMOSPHERE_BACKGROUND_STAGE_LABEL,
  ATMOSPHERE_CLOUD_SOURCES_EXTRAS_KEY as ATMOSPHERE_CLOUD_SOURCES_EXTRAS_SLOT,
  ATMOSPHERE_COMPOSITION_PASS_NAME as ATMOSPHERE_COMPOSITION_STAGE_LABEL,
  ATMOSPHERE_EXTRAS_KEY as ATMOSPHERE_EXTRAS_SLOT,
  ATMOSPHERE_LUT_DISTANT_KEY as ATMOSPHERE_LUT_DISTANT_SLOT,
  ATMOSPHERE_LUT_MULTISCATTER_KEY as ATMOSPHERE_LUT_MULTISCATTER_SLOT,
  ATMOSPHERE_LUT_SKY_VIEW_KEY as ATMOSPHERE_LUT_SKY_VIEW_SLOT,
  ATMOSPHERE_LUT_TRANSMITTANCE_KEY as ATMOSPHERE_LUT_TRANSMITTANCE_SLOT,
  ATMOSPHERE_OPAQUE_FOG_HANDLED_EXTRA_KEY as ATMOSPHERE_OPAQUE_FOG_HANDLED_EXTRA_SLOT,
  ATMOSPHERE_SKY_FEATURE_NAME,
  type AtmosphereBackgroundAwareFeature,
  type KernelGraphAtmosphereBundle,
  type KernelGraphAtmosphereCloudSources,
  LIGHT_SHAFT_OCCLUSION_EXTRA_KEY,
  readGraphAtmosphereBundle,
} from '../feature-keys.js';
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
  kernelErr,
  ok,
  type Result,
  TEXTURE_FORMAT_RGBA8_UNORM,
  TEXTURE_FORMAT_RGBA16_FLOAT,
  TEXTURE_FORMAT_RGBA32_UINT,
} from '../kernel-primitives.js';
import type {
  KernelStandardCloudShadow,
  KernelStandardCloudShadowSource,
  KernelStandardPipelineFrame,
} from '../types.js';
import {
  buildAtmosphereAerialSig,
  buildAtmosphereIblViewSig,
  buildAtmosphereMediumSig,
  buildAtmosphereSkyViewSig,
  buildAtmosphereSunDirSig,
  matchesAtmosphereAerialSig,
  matchesAtmosphereIblViewSig,
  matchesAtmosphereMediumSig,
  matchesAtmosphereSkyViewSig,
  matchesAtmosphereSunDirSig,
} from './atmosphere-sky-sig.js';
import {
  type AtmosphereMutableState,
  type AtmosphereSkyCaptureSettings,
  type AtmosphereSkyKernelFeatureOptions,
  type AtmosphereSkyRuntimeParams,
  applyMediumOpticsParams,
  applySunAndSurfaceParams,
  createInitialAtmosphereState,
  DEFAULT_CAPTURE,
  packAtmosphereCloudShadowUniform,
  packAtmosphereComposeViewUniform,
  packAtmosphereViewUniform,
  SKY_VIEW_HEIGHT,
  TABLE_UNIFORM_FLOATS,
  VIEW_ATMOSPHERE_OFFSET,
} from './atmosphere-sky-view.js';
import {
  createDistantSkyDirections,
  SKY_CAPTURE_STEPS,
  skyCaptureFace,
  skyCaptureMip,
} from './sky-capture.js';
import { canUseSkyViewLut } from './sky-view-lut.js';

export {
  ATMOSPHERE_BACKGROUND_PASS_NAME,
  ATMOSPHERE_BACKGROUND_PRE_OPAQUE_EXTRA_KEY,
  ATMOSPHERE_CLOUD_SOURCES_EXTRAS_KEY,
  ATMOSPHERE_COMPOSITION_PASS_NAME,
  ATMOSPHERE_EXTRAS_KEY,
  ATMOSPHERE_LUT_DISTANT_KEY,
  ATMOSPHERE_LUT_MULTISCATTER_KEY,
  ATMOSPHERE_LUT_SKY_VIEW_KEY,
  ATMOSPHERE_LUT_TRANSMITTANCE_KEY,
  ATMOSPHERE_OPAQUE_FOG_HANDLED_EXTRA_KEY,
  ATMOSPHERE_SKY_FEATURE_NAME,
  bindAtmosphereTransport,
  hasPreOpaqueAtmosphereBackground,
  type KernelGraphAtmosphereBundle,
  type KernelGraphAtmosphereCloudSources,
  readGraphAtmosphereBundle,
} from '../feature-keys.js';
export {
  type AtmosphereSkyCaptureSettings,
  type AtmosphereSkyKernelFeatureOptions,
  type AtmosphereSkyRuntimeParams,
  packAtmosphereViewUniform,
} from './atmosphere-sky-view.js';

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
// SkyAtmosphereRendering.cpp, FastSkyLUT.Width/Height. Both the primary
// and the real-time sky capture use the same angular resolution.
const SKY_VIEW_WIDTH = 192;
const DEFAULT_SKY_IBL_CUBE_SIZE = 128;

function normalizeSkyIblCubeSize(raw: number | undefined): number {
  if (raw === undefined || !Number.isFinite(raw) || raw <= 0) return DEFAULT_SKY_IBL_CUBE_SIZE;
  const clamped = Math.max(64, Math.min(512, Math.floor(raw)));
  return 1 << Math.round(Math.log2(clamped));
}

function skyIblCubeMipCount(size: number): number {
  return Math.round(Math.log2(size)) + 1;
}

const SKY_SH_PACKED_VECTORS = 7;
const SKY_SH_TILE_COUNT = 6 * 16 * 16;
const SKY_SH_REDUCE_ROWS = Math.ceil(SKY_SH_TILE_COUNT / 32);
const SKY_SH_PARTIALS_BYTES = SKY_SH_PACKED_VECTORS * SKY_SH_TILE_COUNT * 16;
const SKY_SH_COEFFS_BYTES = SKY_SH_PACKED_VECTORS * 16;
const SKY_SH_PARAMS_BYTES = new Uint8Array(new Uint32Array([0, 0, 0, 0]).buffer);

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

export interface AtmosphereSkyIblBinding {
  readonly skySh?: Float32Array | undefined;
  readonly textureId: TextureId;
  readonly inverseExposure?: number;
  readonly mipCount: number;
}

export interface AtmosphereCloudSkyCaptureInput {
  readonly shader?: ShaderProgramId | undefined;
  readonly targets: KernelPipelineTargets;
  readonly position: readonly [number, number, number];
  readonly size: number;
  readonly face: number;
  readonly multipleScattering: KernelGraphTextureHandle;
  readonly aerialPerspective?: KernelGraphTextureHandle | undefined;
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
 * mirroring (SkyAtmosphere + VolumetricCloud
 * rendered into the SkyLight cubemap prior to SH projection and specular mip filtering).
 */
export interface AtmosphereCloudSkyCaptureSource {
  /** A capture-only cloud layer does not receive the main feature's callbacks. */
  settleCapture?(submitted: boolean): void;
  compile?(targets: KernelPipelineTargets): Result<ShaderProgramId, KernelError>;
  needsSeparateScattering?(): boolean;
  /** Visibility and real-time checks need no static content serialization. */
  getSignature(
    cameraPosition?: readonly [number, number, number],
    visibilityOnly?: boolean,
  ): string | undefined;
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
    capture?: AtmosphereSkyCaptureSettings,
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
  dispose(): void;
}

const SKY_SH_CACHE_MAX_ENTRIES = 4;

// At most one outstanding copy per sky. A changing sun never waits for readback.
// Only the exact submitted, currently requested sky can replace the cube fallback.
// A tiny bounded cache (<= 4 signatures, 448 bytes) avoids a 1-frame SH fallback pop
// when toggling back to an already-verified atmosphere signature (A -> B -> A).
export class SubmittedSkyIrradiance {
  private pending: { readonly ticket: number; readonly signature: string } | undefined;
  private readonly cache = new Map<string, Float32Array>();

  getCached(signature: string | undefined): Float32Array | undefined {
    return signature === undefined ? undefined : this.cache.get(signature);
  }

  resolve(
    assets: Pick<KernelAssetApi, 'beginReadBuffer' | 'pollReadBuffer'>,
    buffer: BufferId | undefined,
    stableSignature: string | undefined,
  ): Float32Array | undefined {
    const pending = this.pending;
    if (pending) {
      const bytes = assets.pollReadBuffer?.(pending.ticket);
      if (bytes === undefined) return this.getCached(stableSignature);
      this.pending = undefined;
      if (bytes.byteLength === SKY_SH_COEFFS_BYTES) {
        const values = new Float32Array(new Uint8Array(bytes).buffer);
        if (values.every(Number.isFinite)) {
          if (this.cache.size >= SKY_SH_CACHE_MAX_ENTRIES && !this.cache.has(pending.signature)) {
            const oldest = this.cache.keys().next().value;
            if (oldest !== undefined) this.cache.delete(oldest);
          }
          this.cache.set(pending.signature, values);
        }
      }
      // A malformed completion leaves no owner. Retry on the next frame,
      // while allowing a different submitted sky to begin immediately.
      if (pending.signature === stableSignature) return this.getCached(stableSignature);
    }
    const cached = this.getCached(stableSignature);
    if (
      cached === undefined &&
      stableSignature !== undefined &&
      buffer !== undefined &&
      assets.pollReadBuffer !== undefined
    ) {
      const ticket = assets.beginReadBuffer?.(buffer, SKY_SH_COEFFS_BYTES);
      if (ticket !== undefined) this.pending = { ticket, signature: stableSignature };
    }
    return cached;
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
    readonly transmittance: KernelGraphTextureHandle;
    readonly multipleScattering: KernelGraphTextureHandle;
    readonly distantSkyLight: KernelGraphTextureHandle;
    readonly aerialPerspective?: KernelGraphTextureHandle | undefined;
    readonly compose: ShaderProgramId;
    readonly targets: KernelPipelineTargets;
    readonly size: number;
    readonly cubeSize: number;
    readonly hasClouds: boolean;
    readonly state: AtmosphereMutableState;
    readonly isActive: (face: number) => boolean;
    readonly source: () => AtmosphereCloudSkyCaptureSource | undefined;
  },
): Result<void, KernelError> {
  const composeLabel = input.hasClouds ? 'ibl-cloud-compose' : 'ibl-lower-hemisphere';
  const compiled = input.hasClouds ? input.source()?.compile?.(input.targets) : undefined;
  if (compiled && !compiled.ok) return compiled;
  const params = new Float32Array(12);
  const bytes = new Uint8Array(params.buffer);
  const reads = [input.transmittance, input.multipleScattering, input.distantSkyLight];
  if (input.aerialPerspective !== undefined) reads.push(input.aerialPerspective);
  for (const key of ['cloud-shadow-0', 'cloud-shadow-1']) {
    const texture = input.targets.extras?.[key];
    if (texture !== undefined) reads.push(texture);
  }
  for (let face = 0; face < 6; face++) {
    let low: KernelGraphTextureHandle | undefined;
    let trace: AtmosphereCloudSkyCapturePrepared | undefined;
    if (input.hasClouds) {
      const texture = builder.createTexture(`${input.prefix}.ibl-cloud-low-${face}`, {
        width: input.size,
        height: input.size,
        format: 'rgba16float',
      });
      if (!texture.ok) return texture;
      low = texture.value;
      const pass = builder.addRasterPass(`${input.prefix}.ibl-cloud-face-${face}`, {
        when: () => input.isActive(face),
        reads,
        colorAttachments: [
          { target: low, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 1] },
        ],
        prepare: (frame, res) => {
          trace = input.source()?.prepare(frame, res, {
            shader: compiled?.value,
            targets: input.targets,
            transmittance: input.transmittance,
            multipleScattering: input.multipleScattering,
            distantSkyLight: input.distantSkyLight,
            aerialPerspective: input.aerialPerspective,
            planetRadiusMeters: input.state.planetRadius,
            atmosphereHeightMeters: input.state.atmosphereHeight,
            position: input.state.capture.position,
            size: input.size,
            face,
          });
        },
        encode: (encoder) => {
          if (!trace) return;
          encoder.setShaderPipeline(trace.shader);
          encoder.setBindGroup(0, trace.bindings);
          encoder.draw(3, 1, 0, face);
        },
      });
      if (!pass.ok) return pass;
    }
    let bindings = 0;
    const composite = builder.addRasterPass(`${input.prefix}.${composeLabel}-${face}`, {
      when: () => input.isActive(face),
      reads: low ? [low] : [],
      colorAttachments: [
        {
          target: input.rawCubeHandle,
          arrayLayer: face,
          mipLevel: 0,
          loadOp: 'load',
          storeOp: 'store',
        },
      ],
      prepare: (frame, res) => {
        const lower = input.state.capture.lowerHemisphereColor;
        const exposure = input.state.capture.realTimeCapture ? 1 / 256 : 1;
        params.set(frame.envCubeTint ?? [1, 1, 1]);
        params[3] = low ? 256 * exposure : 0;
        if (lower) params.set(lower, 4);
        params[7] = lower ? exposure : 0;
        params[8] = 1 / input.cubeSize;
        const slice = res.writeUniform(bytes);
        const set = res.beginBindingSet();
        if (low) res.bindTexture(set, 1, low);
        else set.bindTexture(1, frame.defaultWhiteTexture);
        set.bindSampler(3, frame.postSampler);
        bindings = set.bindUniformSlice(4, slice.offset, slice.length).finish();
      },
      encode: (encoder) => {
        if (!bindings) return;
        encoder.setShaderPipeline(input.compose);
        encoder.setBindGroup(0, bindings as BindingSetId);
        encoder.draw(3, 1, 0, face);
      },
    });
    if (!composite.ok) return composite;
  }
  return ok(undefined);
}

function importSkyIblCubeHandles(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  prefix: string,
  cubeSize: number,
  cubeMips: number,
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
    width: cubeSize,
    height: cubeSize,
    arrayLayerCount: 6,
    mipLevelCount: cubeMips,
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

function skyIblPrefilterModeRoughness(mipLevel: number, cubeMips: number): number {
  const specMaxMip = cubeMips - 2;
  if (mipLevel === 0) return 0.0;
  if (mipLevel > specMaxMip) return -1.0;
  const t = mipLevel / specMaxMip;
  return t >= 1 ? 1.0 : (1.7 - Math.sqrt(Math.max(2.89 - 2.8 * t, 0))) / 1.4;
}

function installSkyIblPrefilterPasses(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  input: {
    readonly prefix: string;
    readonly cubeSize: number;
    readonly cubeMips: number;
    readonly prefilterShader: ShaderProgramId;
    readonly rawCubeHandle: KernelGraphTextureHandle;
    readonly cubeHandle: KernelGraphTextureHandle;
    readonly paramsF32: Float32Array;
    readonly paramsBytes: Uint8Array;
    readonly getRawCubeId: () => TextureId | undefined;
    readonly isActive: (mip: number, face: number) => boolean;
  },
): Result<void, KernelError> {
  for (let mip = 0; mip < input.cubeMips; mip++) {
    const mipLevel = mip;
    const modeRoughness = skyIblPrefilterModeRoughness(mipLevel, input.cubeMips);
    let sharedPrefilterBg = 0;
    for (let face = 0; face < 6; face++) {
      const faceIndex = face;
      const prePass = builder.addRasterPass(
        `${input.prefix}.ibl-pmrem-m${mipLevel}-f${faceIndex}`,
        {
          when: () => input.isActive(mipLevel, faceIndex),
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
            if (faceIndex !== 0 && input.isActive(mipLevel, faceIndex - 1)) return;
            const rawId = input.getRawCubeId();
            if (rawId === undefined) {
              sharedPrefilterBg = 0;
              return;
            }
            input.paramsF32[0] = modeRoughness;
            input.paramsF32[1] = input.cubeSize;
            input.paramsF32[2] = input.cubeMips - 1;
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
  const state = createInitialAtmosphereState(options);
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

  const preOpaqueSkyCode = buildPreOpaqueAtmosphereBackgroundWgsl();
  const preOpaqueSkyCloudShadowCode = withAtmosphereCloudShadowVisibility('pre-opaque');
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
  const skyCloudShadowCode = withAtmosphereCloudShadowVisibility('background');
  const skyMsaaCloudShadowCode = withAtmosphereCloudShadowVisibility('background-msaa');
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
  const getLargeTransmittanceShader = lazyShader(() =>
    regRaster(
      ATMOSPHERE_LUTS_FRAGMENT_WGSL,
      'atmosphere_tables_vs',
      'atmosphere_transmittance_fragment',
      [{ format: 'rgba16float' }],
      `${prefix}.lut-transmittance`,
    ),
  );
  const getSmallTransmittanceShader = lazyShader(() =>
    regRaster(
      ATMOSPHERE_LUTS_FRAGMENT_WGSL,
      'atmosphere_tables_vs',
      'atmosphere_transmittance_fragment',
      [{ format: 'rgba8unorm' }],
      `${prefix}.lut-transmittance-small`,
    ),
  );
  const transmittanceRaster = () =>
    state.transmittanceSmallFormat ? getSmallTransmittanceShader() : getLargeTransmittanceShader();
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
  const skyViewCloudShadowCode = withAtmosphereCloudShadowVisibility('lut-fragment');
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
  const createRasterTables = () => {
    const rasterLut = (
      entry: string,
      suffix: string,
      layout: {
        readonly format: 'rgba16float' | 'rgba32uint';
        readonly width: number;
        readonly height: number;
      },
    ) => {
      const label = `${prefix}.lut-packed-${suffix}`;
      const shader = regRaster(
        ATMOSPHERE_LUTS_FRAGMENT_WGSL,
        'atmosphere_tables_vs',
        entry,
        [{ format: layout.format }],
        label,
      );
      const allocate = () => {
        const res = assets.createTexture({
          width: layout.width,
          height: layout.height,
          format:
            layout.format === 'rgba16float'
              ? TEXTURE_FORMAT_RGBA16_FLOAT
              : TEXTURE_FORMAT_RGBA32_UINT,
          usage: GPU_TEX_USAGE_LUT_2D_RASTER,
          mipLevelCount: 1,
          arrayLayerCount: 1,
          label,
        });
        return res.ok ? res.value : undefined;
      };
      return { shader, label, layout, allocate };
    };
    return {
      mediumTable: rasterLut('atmosphere_packed_medium_fragment', 'medium', {
        format: 'rgba32uint',
        width: 1024,
        height: 18,
      }),
      rgbTable: rasterLut('atmosphere_packed_aerial_fragment', 'aerial', {
        format: 'rgba32uint',
        width: 1024,
        height: 32,
      }),
      fastTable: rasterLut('atmosphere_fast_atlas_fragment', 'aerial-fast', {
        format: 'rgba16float',
        width: 32,
        height: 32 * state.fastAerialDepth,
      }),
    };
  };
  let tables: ReturnType<typeof createRasterTables> | undefined;
  const getTransmittanceComputeShader = lazyShader(() =>
    supportsCompute
      ? regCompute(
          ATMOSPHERE_LUTS_COMPUTE_WGSL,
          'atmosphere_transmittance',
          `${prefix}.lut-transmittance-compute`,
        )
      : undefined,
  );
  const getSmallTransmittanceComputeShader = lazyShader(() =>
    regCompute(
      ATMOSPHERE_LUTS_COMPUTE_WGSL,
      'atmosphere_transmittance_small',
      `${prefix}.lut-transmittance-small-compute`,
    ),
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
  const skyViewComputeCloudShadowCode = withAtmosphereCloudShadowVisibility('lut-compute');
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

  const aerialShadowPrograms = new Map<string, ShaderProgramId>();
  function aerialWithShadows(fast: boolean, split: boolean): ShaderProgramId | undefined {
    const entry = split
      ? fast
        ? 'atmosphere_aerial_split'
        : 'atmosphere_aerial_split_rgb'
      : fast
        ? 'atmosphere_aerial_perspective_fast'
        : 'atmosphere_aerial_perspective';
    const previous = aerialShadowPrograms.get(entry);
    if (previous !== undefined) return previous;
    const program = regCompute(skyViewComputeCloudShadowCode, entry, `${prefix}.${entry}-shadows`);
    if (program !== undefined) aerialShadowPrograms.set(entry, program);
    return program;
  }

  const getAerialSplitShader = lazyShader(() =>
    regCompute(
      ATMOSPHERE_LUTS_COMPUTE_WGSL,
      'atmosphere_aerial_split',
      `${prefix}.lut-aerial-split`,
    ),
  );
  const getAerialSplitRgbShader = lazyShader(() =>
    regCompute(
      ATMOSPHERE_LUTS_COMPUTE_WGSL,
      'atmosphere_aerial_split_rgb',
      `${prefix}.lut-aerial-split-rgb`,
    ),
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
  const getCubeComposeShader = lazyShader(() =>
    regRaster(
      ATMOSPHERE_CUBEMAP_WGSL,
      'atmosphere_cubemap_vs',
      'atmosphere_cubemap_compose',
      [
        {
          format: 'rgba16float',
          blendState: {
            color: { operation: 'add', srcFactor: 'one', dstFactor: 'src-alpha' },
            alpha: { operation: 'add', srcFactor: 'zero', dstFactor: 'one' },
          },
        },
      ],
      `${prefix}.ibl-sky-compose`,
    ),
  );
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

  const sphereDirections = new Uint8Array(createDistantSkyDirections().buffer);
  const bindDistantDirections = (
    res: KernelGraphFrameResources,
    set: ReturnType<KernelGraphFrameResources['beginBindingSet']>,
  ) => {
    const slice = res.writeUniform(sphereDirections);
    set.bindUniformSlice(9, slice.offset, slice.length);
  };
  const viewUboF32 = new Float32Array(TABLE_UNIFORM_FLOATS);
  const viewUboBytes = new Uint8Array(viewUboF32.buffer);
  const cubeViewUboF32 = new Float32Array(TABLE_UNIFORM_FLOATS);
  const cubeViewUboBytes = new Uint8Array(cubeViewUboF32.buffer);
  let cloudShadowSource: KernelStandardCloudShadowSource | undefined;
  let cloudShadow: KernelStandardCloudShadow | undefined;

  function shadowFor(
    frame: KernelStandardPipelineFrame,
    index: 0 | 1 | 2,
  ): KernelStandardCloudShadow | undefined {
    const { position, preViewTranslation: t } = frame.camera;
    return cloudShadowSource?.(
      t ? [position[0] - t[0], position[1] - t[1], position[2] - t[2]] : position,
      index,
    );
  }

  function skyShadowInputs(targets: KernelPipelineTargets) {
    const handles = [targets.extras?.['cloud-shadow-1'], targets.extras?.['cloud-sky-ao']];
    const reads = handles.filter((t): t is KernelGraphTextureHandle => t !== undefined);
    const primary = targets.extras?.['cloud-shadow-0'];
    function prepare(out: Float32Array, frame: KernelStandardPipelineFrame, capture: boolean) {
      if (primary)
        packAtmosphereCloudShadowUniform(
          out,
          shadowFor(frame, 0),
          false,
          capture ? undefined : frame.camera.preViewTranslation,
        );
    }
    return {
      reads,
      all: primary ? [...reads, primary] : reads,
      bindPrimary(
        res: KernelGraphFrameResources,
        set: ReturnType<KernelGraphFrameResources['beginBindingSet']>,
        frame: KernelStandardPipelineFrame,
        slot: number,
      ) {
        if (primary) res.bindTexture(set, slot, primary);
        else set.bindTexture(slot, frame.defaultWhiteTexture);
      },
      pack(out: Float32Array, frame: KernelStandardPipelineFrame, capture = false) {
        prepare(out, frame, capture);
        const trans = capture ? undefined : frame.camera.preViewTranslation;
        for (let i = 0; i < 2; i++) {
          if (!handles[i]) continue;
          const map = shadowFor(frame, i === 0 ? 1 : 2);
          if (!map) continue;
          const offset = 368 + i * 12;
          out[offset] = map.origin[0] + (trans?.[0] ?? 0);
          out[offset + 1] = map.origin[1] + (trans?.[1] ?? 0);
          out[offset + 2] = map.origin[2] + (trans?.[2] ?? 0);
          out[offset + 3] = map.depthMeters;
          out.set(map.right, offset + 4);
          out[offset + 7] = map.strength;
          out.set(map.up, offset + 8);
          out[offset + 11] = map.extentMeters;
        }
      },
      bind(
        res: KernelGraphFrameResources,
        b: ReturnType<KernelGraphFrameResources['beginBindingSet']>,
        frame: KernelStandardPipelineFrame,
      ) {
        for (let i = 0; i < 2; i++) {
          const handle = handles[i];
          if (handle) res.bindTexture(b, 12 + i, handle);
          else b.bindTexture(12 + i, frame.defaultWhiteTexture);
        }
      },
    };
  }
  let cloudSkyCaptureSource: AtmosphereCloudSkyCaptureSource | undefined;
  let baseIblSignature: string | undefined;
  let iblActive = false;
  let cachedSkyViewHadCloudShadow = false;
  const invVpScratch = new Float32Array(16);
  const sunDirScratch: [number, number, number] = [0.45, 0.65, 0.6];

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
  let pendingAerialRgbSig: string | undefined;
  let pendingAerialFastSig: string | undefined;
  let pendingTransmittanceSig: string | undefined;
  let pendingMultiscatterSig: string | undefined;
  let pendingSkyViewSig: string | undefined;
  let pendingSkyViewHadCloudShadow: boolean | undefined;
  let pendingIblSkyViewSig: string | undefined;
  let pendingDistantSig: string | undefined;
  let pendingIblSignature: string | undefined;
  const completeCapture = (): void => {
    if (!captureScheduled || !iblActive) return;
    captureScheduled = false;
    if (captureStep === SKY_CAPTURE_STEPS - 1) {
      const completed = workingCubeId;
      workingCubeId = skyCubeId;
      skyCubeId = completed;
    }
    if (captureStep < 0 || captureStep === SKY_CAPTURE_STEPS - 1) {
      completedCaptures++;
      pendingIblSignature = requestedIblSignature;
    }
    captureStep = sliced() ? (captureStep + 1) % SKY_CAPTURE_STEPS : -1;
  };
  let requestedIblSignature: string | undefined;

  const commitAtmospherePendingState = (): void => {
    if (pendingAerialFastSig !== undefined) {
      cachedAerialFastSig = pendingAerialFastSig;
      pendingAerialFastSig = undefined;
    }
    if (pendingAerialRgbSig !== undefined) {
      cachedAerialRgbSig = pendingAerialRgbSig;
      pendingAerialRgbSig = undefined;
    }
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
    pendingAerialFastSig = pendingAerialRgbSig = undefined;
    pendingTransmittanceSig = undefined;
    pendingMultiscatterSig = undefined;
    pendingSkyViewSig = undefined;
    pendingSkyViewHadCloudShadow = undefined;
    pendingIblSkyViewSig = undefined;
    pendingDistantSig = undefined;
    pendingIblSignature = undefined;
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
    if (typeof assets.createTexture !== 'function') {
      return false;
    }
    if (transmittanceTexId === undefined) {
      const res = assets.createTexture({
        width: 256,
        height: 64,
        format: state.transmittanceSmallFormat
          ? TEXTURE_FORMAT_RGBA8_UNORM
          : TEXTURE_FORMAT_RGBA16_FLOAT,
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
        width: SKY_VIEW_WIDTH,
        height: SKY_VIEW_HEIGHT,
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
    tables ??= createRasterTables();
    const { mediumTable, rgbTable, fastTable } = tables;
    if (
      mediumTable.shader === undefined ||
      rgbTable.shader === undefined ||
      fastTable.shader === undefined
    )
      return false;
    packedMediumTexId ??= mediumTable.allocate();
    packedAerialRgbTexId ??= rgbTable.allocate();
    packedAerialFastTexId ??= fastTable.allocate();
    return (
      packedMediumTexId !== undefined &&
      packedAerialRgbTexId !== undefined &&
      packedAerialFastTexId !== undefined
    );
  };

  let iblCubeSize = DEFAULT_SKY_IBL_CUBE_SIZE;
  let iblCubeMips = skyIblCubeMipCount(iblCubeSize);
  let skyRawCubeId: TextureId | undefined;
  let skyCubeId: TextureId | undefined;
  let workingCubeId: TextureId | undefined;
  let captureStep = -1;
  let completedCaptures = 0;
  let captureScheduled = false;
  const sliced = () => state.capture.realTimeCapture && state.capture.timeSlice;
  const destinationCube = () => (captureStep < 0 ? skyCubeId : workingCubeId);
  const captureSize = () =>
    Math.max(1, Math.floor(iblCubeSize / state.capture.cloudResolutionDivider));
  const prefilterParamsF32 = new Float32Array(4);
  const prefilterParamsBytes = new Uint8Array(prefilterParamsF32.buffer);
  const shResources: SkyShResources = {};
  let irradiance: SubmittedSkyIrradiance | undefined;
  let cachedIblSignature: string | undefined;
  let iblDirty = false;
  let iblFeatureEnabled = false;

  function resolveSkyIrradiance(signature: string): Float32Array | undefined {
    if (supportsCompute) irradiance ??= new SubmittedSkyIrradiance();
    if (irradiance === undefined) return undefined;
    if (state.capture.realTimeCapture) {
      const submitted = completedCaptures > 0 ? String(completedCaptures) : undefined;
      return (
        irradiance.resolve(assets, shResources.shCoeffsBufId, submitted) ??
        (completedCaptures > 1 ? irradiance.getCached(String(completedCaptures - 1)) : undefined)
      );
    }
    const submitted = cachedIblSignature === signature ? signature : undefined;
    return (
      irradiance.resolve(assets, shResources.shCoeffsBufId, submitted) ??
      irradiance.getCached(signature)
    );
  }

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
        width: iblCubeSize,
        height: iblCubeSize,
        format: TEXTURE_FORMAT_RGBA16_FLOAT,
        usage: GPU_TEX_USAGE_CUBE_IBL,
        mipLevelCount: iblCubeMips,
        arrayLayerCount: 6,
        ...(supportsCompute ? {} : { textureBindingViewDimension: 'cube' as const }),
        label: `${prefix}.ibl-raw-source`,
      });
      if (!rawTex.ok) return false;
      skyRawCubeId = rawTex.value;
    }
    const allocateCube = (label: string): TextureId | undefined => {
      if (getCubeShader() === undefined || typeof assets.createTexture !== 'function') {
        return undefined;
      }
      const tex = assets.createTexture({
        width: iblCubeSize,
        height: iblCubeSize,
        format: TEXTURE_FORMAT_RGBA16_FLOAT,
        usage: GPU_TEX_USAGE_CUBE_IBL,
        mipLevelCount: iblCubeMips,
        arrayLayerCount: 6,
        ...(supportsCompute ? {} : { textureBindingViewDimension: 'cube' as const }),
        label: `${prefix}.${label}`,
      });
      return tex.ok ? tex.value : undefined;
    };
    skyCubeId ??= allocateCube('ibl-cube');
    if (sliced()) workingCubeId ??= allocateCube('ibl-working');
    if (skyCubeId === undefined || (sliced() && workingCubeId === undefined)) return false;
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
      {
        format: width === 256 && state.transmittanceSmallFormat ? 'rgba8unorm' : 'rgba16float',
        width,
        height,
      },
      () => getId() as TextureId,
    );
  };

  interface IblBaseLuts {
    readonly transHandle: KernelGraphTextureHandle;
    readonly msHandle: KernelGraphTextureHandle;
    readonly capSvHandle: KernelGraphTextureHandle;
    readonly distHandle: KernelGraphTextureHandle;
  }

  const resolveIblBaseLuts = (
    builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
    targets: KernelPipelineTargets,
  ): Result<IblBaseLuts | undefined, KernelError> => {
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
        width: SKY_VIEW_WIDTH,
        height: SKY_VIEW_HEIGHT,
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
            { format: 'rgba16float', width: SKY_VIEW_WIDTH, height: SKY_VIEW_HEIGHT },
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
    const transmittanceShader = transmittanceRaster();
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

  function installIblClouds(
    builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
    targets: KernelPipelineTargets,
    luts: IblBaseLuts,
    rawCubeHandle: KernelGraphTextureHandle,
    skies: ReturnType<typeof skyShadowInputs>,
    hasClouds: boolean,
  ): Result<void, KernelError> {
    const { transHandle, msHandle, distHandle } = luts;
    const shadowed = skies.all.length > 0;
    const compose = getCubeComposeShader();
    if (compose === undefined)
      return kernelErr(
        'kernel-shader-compile-failed',
        `${prefix}.ibl-sky-compose`,
        'a valid sky capture shader',
        'check the sky composition program',
      );
    let aerialPerspective: KernelGraphTextureHandle | undefined;
    if (
      supportsCompute &&
      hasClouds &&
      !state.backgroundOnly &&
      state.aerialPerspectiveDistanceScale > 0
    ) {
      const shader = shadowed ? aerialWithShadows(true, false) : getAerialComputeFastShader();
      if (shader !== undefined) {
        const depth = state.fastAerialDepth;
        const result = builder.createTexture(`${prefix}.ibl-aerial-360`, {
          format: 'rgba16float',
          dimension: '3d',
          width: 32,
          height: 32,
          depth,
        });
        if (!result.ok) return result;
        const output = result.value;
        aerialPerspective = output;
        targets.setExtra?.('atmo-ibl-aerial', output);
        let bindings: BindingSetId;
        const pass = builder.addComputePass(`${prefix}.ibl-cloud-lut-aerial-360`, {
          when: () => iblDirty && (captureStep < 0 || (captureStep >= 3 && captureStep <= 5)),
          textureReads: [transHandle, msHandle, ...skies.all],
          textureWrites: [output],
          prepare: (frame, res) => {
            packAtmosphereViewUniform(
              cubeViewUboF32,
              frame,
              state,
              invVpScratch,
              sunDirScratch,
              true,
            );
            if (shadowed) skies.pack(cubeViewUboF32, frame, true);
            cubeViewUboF32[316] = -state.sampleCountMaxPerSlice;
            const slice = res.writeUniform(cubeViewUboBytes);
            const set = res.beginBindingSet();
            set.bindUniformSlice(0, slice.offset, slice.length);
            res.bindTexture(set, 1, transHandle);
            res.bindTexture(set, 2, msHandle);
            set.bindSampler(3, frame.postSampler);
            res.bindTexture(set, 5, output);
            if (shadowed) {
              skies.bindPrimary(res, set, frame, 8);
              skies.bind(res, set, frame);
            }
            bindings = set.finish();
          },
          encode: (encoder) => encoder.dispatch(shader, bindings, 0, 0, 8, 8, depth / 4),
        });
        if (!pass.ok) return pass;
      }
    }
    return installSkyIblCloudCapturePasses(builder, {
      prefix,
      rawCubeHandle,
      state,
      compose,
      hasClouds,
      targets,
      transmittance: transHandle,
      multipleScattering: msHandle,
      distantSkyLight: distHandle,
      size: captureSize(),
      cubeSize: iblCubeSize,
      aerialPerspective,
      isActive: (face) => iblDirty && skyCaptureFace(captureStep, true, face),
      source: () => cloudSkyCaptureSource,
    });
  }

  const iblFeature: KernelRenderFeature<KernelStandardPipelineFrame> | undefined = {
    name: `${prefix}.ibl`,
    needsResolvedDepth: false,
    stage: 'before-opaque',
    onFrameSubmitted() {
      cloudSkyCaptureSource?.settleCapture?.(true);
      completeCapture();
      commitAtmospherePendingState();
    },
    onFrameDiscarded() {
      cloudSkyCaptureSource?.settleCapture?.(false);
      captureScheduled = false;
      discardAtmospherePendingState();
    },
    topologyKey: () =>
      `${iblCubeSize}:${captureSize()}:${cloudSkyCaptureSource?.getSignature(undefined, true) !== undefined}:${state.capture.lowerHemisphereColor !== undefined}`,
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
        iblCubeSize,
        iblCubeMips,
        () => skyRawCubeId,
        destinationCube,
      );
      if (!cubesRes.ok) return cubesRes;
      const { rawCubeHandle, cubeHandle } = cubesRes.value;
      targets.setExtra?.('atmo-ibl-cube', cubeHandle);

      let iblTransBg = 0;
      const iblTransPass = builder.addRasterPass(`${prefix}.ibl-lut-transmittance`, {
        when: () =>
          iblDirty &&
          !matchesAtmosphereMediumSig(cachedTransmittanceSig, state) &&
          !matchesAtmosphereMediumSig(pendingTransmittanceSig, state),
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
          pendingTransmittanceSig = buildAtmosphereMediumSig(state);
        },
        encode: (passEnc) => {
          if (iblTransBg === 0) return;
          passEnc.drawFullscreen(iblTransShader, iblTransBg as BindingSetId);
        },
      });
      if (!iblTransPass.ok) return iblTransPass;

      let iblMsBg = 0;
      const iblMsPass = builder.addRasterPass(`${prefix}.ibl-lut-multiscatter`, {
        when: () =>
          iblDirty &&
          !matchesAtmosphereMediumSig(cachedMultiscatterSig, state) &&
          !matchesAtmosphereMediumSig(pendingMultiscatterSig, state),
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
          pendingMultiscatterSig = buildAtmosphereMediumSig(state);
        },
        encode: (passEnc) => {
          if (iblMsBg === 0) return;
          passEnc.drawFullscreen(iblMsShader, iblMsBg as BindingSetId);
        },
      });
      if (!iblMsPass.ok) return iblMsPass;

      const skies = skyShadowInputs(targets);
      const shadowed = skies.all.length > 0;
      const skyShader = shadowed ? getSkyViewCloudShadowShader() : iblSvShader;
      if (skyShader === undefined) return ok(undefined);
      let capSvBg = 0;
      const capSvPass = builder.addRasterPass(`${prefix}.ibl-lut-sky-view`, {
        when: (frame) =>
          iblDirty &&
          captureStep < 3 &&
          (shadowed ||
            (!matchesAtmosphereIblViewSig(cachedIblSkyViewSig, frame, state, sunDirScratch) &&
              !matchesAtmosphereIblViewSig(pendingIblSkyViewSig, frame, state, sunDirScratch))),
        reads: [transHandle, msHandle, ...skies.all],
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
          if (shadowed) skies.pack(cubeViewUboF32, frame, true);
          const slice = res.writeUniform(cubeViewUboBytes);
          const b = res.beginBindingSet();
          b.bindUniformSlice(0, slice.offset, slice.length);
          res.bindTexture(b, 1, transHandle);
          res.bindTexture(b, 2, msHandle);
          b.bindSampler(3, frame.postSampler);
          if (shadowed) {
            skies.bindPrimary(res, b, frame, 5);
            skies.bind(res, b, frame);
          }
          capSvBg = b.finish();
          pendingIblSkyViewSig = buildAtmosphereIblViewSig(frame, state, sunDirScratch);
        },
        encode: (passEnc) => {
          if (capSvBg === 0) return;
          passEnc.drawFullscreen(skyShader, capSvBg as BindingSetId);
        },
      });
      if (!capSvPass.ok) return capSvPass;

      let iblDistBg = 0;
      const iblDistPass = builder.addRasterPass(`${prefix}.ibl-lut-distant`, {
        when: (frame) =>
          iblDirty &&
          distantShader !== undefined &&
          !matchesAtmosphereSunDirSig(cachedDistantSig, frame, state, sunDirScratch) &&
          !matchesAtmosphereSunDirSig(pendingDistantSig, frame, state, sunDirScratch),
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
          bindDistantDirections(res, b);
          iblDistBg = b.finish();
          pendingDistantSig = buildAtmosphereSunDirSig(frame, state, sunDirScratch);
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
          when: () =>
            iblDirty && skyRawCubeId !== undefined && skyCaptureFace(captureStep, false, faceIndex),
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
            if (faceIndex === 0 || (captureStep >= 0 && faceIndex % 2 === 0)) {
              packAtmosphereViewUniform(
                cubeViewUboF32,
                frame,
                state,
                invVpScratch,
                sunDirScratch,
                true,
              );
              cubeViewUboF32.set(frame.envCubeTint ?? [1, 1, 1], 236);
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

      const hasClouds = cloudSkyCaptureSource?.getSignature(undefined, true) !== undefined;
      if (hasClouds || state.capture.lowerHemisphereColor !== undefined) {
        const cloudRes = installIblClouds(
          builder,
          targets,
          iblLutsRes.value,
          rawCubeHandle,
          skies,
          hasClouds,
        );
        if (!cloudRes.ok) return cloudRes;
      }

      const mipGenRes = builder.addMipGenPass(
        `${prefix}.ibl-mipgen`,
        rawCubeHandle,
        () => iblDirty && (captureStep < 0 || captureStep === 6),
      );
      if (!mipGenRes.ok) return mipGenRes;
      const convolution = installSkyIblPrefilterPasses(builder, {
        prefix,
        cubeSize: iblCubeSize,
        cubeMips: iblCubeMips,
        prefilterShader,
        rawCubeHandle,
        cubeHandle,
        paramsF32: prefilterParamsF32,
        paramsBytes: prefilterParamsBytes,
        getRawCubeId: () => skyRawCubeId,
        isActive: (mip, face) => iblDirty && skyCaptureMip(captureStep, mip, face),
      });
      if (!convolution.ok) return convolution;
      return installSkyShProjectionPasses(builder, {
        prefix,
        supportsCompute,
        cubeHandle,
        getCubeId: destinationCube,
        isDirty: () => iblDirty && (captureStep < 0 || captureStep === SKY_CAPTURE_STEPS - 1),
        resources: shResources,
        shaders: {
          getShComputeProjectShader,
          getShComputeReduceShader,
          getShRasterProjectShader,
          getShRasterReduceShader,
          getShRasterFinishShader,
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
      {
        format: state.transmittanceSmallFormat ? 'rgba8unorm' : 'rgba16float',
        width: 256,
        height: 64,
      },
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
      { format: 'rgba16float', width: SKY_VIEW_WIDTH, height: SKY_VIEW_HEIGHT },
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

  const installComputeBaseLutPasses = (
    builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
    targets: KernelPipelineTargets,
    luts: BaseLutHandles,
    cloudMap: KernelGraphTextureHandle,
  ): Result<boolean, KernelError> => {
    const small = state.transmittanceSmallFormat;
    const transComp = small
      ? getSmallTransmittanceComputeShader()
      : getTransmittanceComputeShader();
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
        when: () =>
          !matchesAtmosphereMediumSig(cachedTransmittanceSig, state) &&
          !matchesAtmosphereMediumSig(pendingTransmittanceSig, state),
        textureWrites: [luts.transHandle],
        prepare: (frame, res) => {
          packAtmosphereViewUniform(viewUboF32, frame, state, invVpScratch, sunDirScratch);
          const slice = res.writeUniform(viewUboBytes);
          const b = res.beginBindingSet();
          b.bindUniformSlice(0, slice.offset, slice.length);
          res.bindTexture(b, small ? 7 : 4, luts.transHandle);
          transBg = b.finish();
          pendingTransmittanceSig = buildAtmosphereMediumSig(state);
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
        when: () =>
          !matchesAtmosphereMediumSig(cachedMultiscatterSig, state) &&
          !matchesAtmosphereMediumSig(pendingMultiscatterSig, state),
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
          pendingMultiscatterSig = buildAtmosphereMediumSig(state);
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
        when: (frame) =>
          !matchesAtmosphereSunDirSig(cachedDistantSig, frame, state, sunDirScratch) &&
          !matchesAtmosphereSunDirSig(pendingDistantSig, frame, state, sunDirScratch),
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
          bindDistantDirections(res, b);
          distBg = b.finish();
          pendingDistantSig = buildAtmosphereSunDirSig(frame, state, sunDirScratch);
        },
        encode: (pass) => {
          if (distBg !== 0) pass.dispatch(distComp, distBg as BindingSetId, 0, 0, 1, 1, 1);
        },
      },
    );
    if (!distPass.ok) return distPass;

    let svBg = 0;
    const skies = skyShadowInputs(targets);
    let svUseCloud = false;
    const svPass = builder.addComputePass(lutPassName('atmosphere-sky-view', 'lut-sky-view'), {
      when: (frame) =>
        skies.reads.length > 0 ||
        cloudShadow !== undefined ||
        cachedSkyViewHadCloudShadow ||
        (!matchesAtmosphereSkyViewSig(cachedSkyViewSig, frame, state, sunDirScratch) &&
          !matchesAtmosphereSkyViewSig(pendingSkyViewSig, frame, state, sunDirScratch)),
      textureReads: [luts.transHandle, luts.msHandle, cloudMap, ...skies.reads],
      textureWrites: [luts.svHandle],
      prepare: (frame, res) => {
        svUseCloud =
          (skies.reads.length > 0 || cloudShadow !== undefined) &&
          getSkyViewComputeCloudShadowShader() !== undefined;
        packAtmosphereViewUniform(
          viewUboF32,
          frame,
          state,
          invVpScratch,
          sunDirScratch,
          false,
          svUseCloud ? cloudShadow : undefined,
        );
        if (svUseCloud) skies.pack(viewUboF32, frame);
        const slice = res.writeUniform(viewUboBytes);
        const b = res.beginBindingSet();
        b.bindUniformSlice(0, slice.offset, slice.length);
        res.bindTexture(b, 1, luts.transHandle);
        res.bindTexture(b, 2, luts.msHandle);
        b.bindSampler(3, frame.postSampler);
        res.bindTexture(b, 4, luts.svHandle);
        if (svUseCloud) {
          res.bindTexture(b, 8, cloudMap);
          skies.bind(res, b, frame);
        }
        svBg = b.finish();
        pendingSkyViewSig = buildAtmosphereSkyViewSig(frame, state, sunDirScratch);
        pendingSkyViewHadCloudShadow = svUseCloud;
      },
      encode: (pass) => {
        if (svBg === 0) return;
        const sh = (svUseCloud ? getSkyViewComputeCloudShadowShader() : undefined) ?? svComp;
        pass.dispatch(sh, svBg as BindingSetId, 0, 0, SKY_VIEW_WIDTH / 8, SKY_VIEW_HEIGHT / 8, 1);
      },
    });
    if (!svPass.ok) return svPass;
    return ok(true);
  };

  const installRasterBaseLutPasses = (
    builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
    targets: KernelPipelineTargets,
    luts: BaseLutHandles,
    cloudMap: KernelGraphTextureHandle,
  ): Result<void, KernelError> => {
    const transmittanceShader = transmittanceRaster();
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
        when: () =>
          !matchesAtmosphereMediumSig(cachedTransmittanceSig, state) &&
          !matchesAtmosphereMediumSig(pendingTransmittanceSig, state),
        colorAttachments: [
          { target: luts.transHandle, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 1] },
        ],
        prepare: (frame, res) => {
          packAtmosphereViewUniform(viewUboF32, frame, state, invVpScratch, sunDirScratch);
          const slice = res.writeUniform(viewUboBytes);
          transBg = res.beginBindingSet().bindUniformSlice(0, slice.offset, slice.length).finish();
          pendingTransmittanceSig = buildAtmosphereMediumSig(state);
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
        when: () =>
          !matchesAtmosphereMediumSig(cachedMultiscatterSig, state) &&
          !matchesAtmosphereMediumSig(pendingMultiscatterSig, state),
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
          pendingMultiscatterSig = buildAtmosphereMediumSig(state);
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
        when: (frame) =>
          !matchesAtmosphereSunDirSig(cachedDistantSig, frame, state, sunDirScratch) &&
          !matchesAtmosphereSunDirSig(pendingDistantSig, frame, state, sunDirScratch),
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
          bindDistantDirections(res, b);
          distBg = b.finish();
          pendingDistantSig = buildAtmosphereSunDirSig(frame, state, sunDirScratch);
        },
        encode: (pass) => {
          if (distBg !== 0) pass.drawFullscreen(distantShader, distBg as BindingSetId);
        },
      },
    );
    if (!distPass.ok) return distPass;

    let svBg = 0;
    const skies = skyShadowInputs(targets);
    let svUseCloud = false;
    const svPass = builder.addRasterPass(
      lutPassName('atmosphere-sky-view-fragment', 'lut-sky-view'),
      {
        when: (frame) =>
          skies.reads.length > 0 ||
          cloudShadow !== undefined ||
          cachedSkyViewHadCloudShadow ||
          (!matchesAtmosphereSkyViewSig(cachedSkyViewSig, frame, state, sunDirScratch) &&
            !matchesAtmosphereSkyViewSig(pendingSkyViewSig, frame, state, sunDirScratch)),
        reads: [luts.transHandle, luts.msHandle, cloudMap, ...skies.reads],
        colorAttachments: [
          { target: luts.svHandle, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 1] },
        ],
        prepare: (frame, res) => {
          svUseCloud =
            (skies.reads.length > 0 || cloudShadow !== undefined) &&
            getSkyViewCloudShadowShader() !== undefined;
          packAtmosphereViewUniform(
            viewUboF32,
            frame,
            state,
            invVpScratch,
            sunDirScratch,
            false,
            svUseCloud ? cloudShadow : undefined,
          );
          if (svUseCloud) skies.pack(viewUboF32, frame);
          const slice = res.writeUniform(viewUboBytes);
          const b = res.beginBindingSet();
          b.bindUniformSlice(0, slice.offset, slice.length);
          res.bindTexture(b, 1, luts.transHandle);
          res.bindTexture(b, 2, luts.msHandle);
          b.bindSampler(3, frame.postSampler);
          if (svUseCloud) {
            res.bindTexture(b, 5, cloudMap);
            skies.bind(res, b, frame);
          }
          svBg = b.finish();
          pendingSkyViewSig = buildAtmosphereSkyViewSig(frame, state, sunDirScratch);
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

  function resolveComputeAerialShader(
    shadowed: boolean,
    fast: boolean,
    split: boolean,
    rgb: ShaderProgramId,
  ): ShaderProgramId | undefined {
    if (shadowed) return aerialWithShadows(fast, split);
    if (!fast) return rgb;
    return split ? getAerialSplitShader() : getAerialComputeFastShader();
  }

  const installComputeAerialLutPasses = (
    builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
    targets: KernelPipelineTargets,
    transHandle: KernelGraphTextureHandle,
    msHandle: KernelGraphTextureHandle,
  ): Result<AerialLutHandles | undefined, KernelError> => {
    const split = cloudSkyCaptureSource?.needsSeparateScattering?.() === true;
    const aerialComputeRgbShader = split ? getAerialSplitRgbShader() : getAerialComputeRgbShader();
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

    const fast = state.aerialPerspectiveQuality === 'fast';
    const skies = skyShadowInputs(targets);
    const shadowed = skies.all.length > 0;
    const shader = resolveComputeAerialShader(shadowed, fast, split, aerialComputeRgbShader);
    if (shader === undefined) return ok(undefined);
    const depth = fast ? state.fastAerialDepth : 32;
    const volume = fast ? fast3dHandle : lumRgbHandle;
    const writes = fast ? [volume] : [volume, extRgbHandle];
    let ray: KernelGraphTextureHandle | undefined;
    let mie: KernelGraphTextureHandle | undefined;
    if (split) {
      const descriptor = {
        format: 'rgba16float' as const,
        dimension: '3d' as const,
        width: 32,
        height: 32,
        depth,
      };
      const r = builder.createTexture(`${prefix}.aerial-ray`, descriptor);
      if (!r.ok) return r;
      const m = builder.createTexture(`${prefix}.aerial-mie`, descriptor);
      if (!m.ok) return m;
      ray = r.value;
      mie = m.value;
      writes.push(ray, mie);
      targets.setExtra?.('atmo-aerial-ray', ray);
      targets.setExtra?.('atmo-aerial-mie', mie);
    }
    let bindings: BindingSetId;
    const label = fast
      ? lutPassName('atmosphere-aerial-perspective-fast', 'lut-aerial-compute-fast')
      : lutPassName('atmosphere-aerial-perspective', 'lut-aerial-compute');
    const generated = builder.addComputePass(label, {
      when: (frame) =>
        !state.backgroundOnly &&
        state.aerialPerspectiveDistanceScale > 0 &&
        (shadowed ||
          split ||
          !matchesAtmosphereAerialSig(
            fast ? cachedAerialFastSig : cachedAerialRgbSig,
            frame,
            state,
            sunDirScratch,
          )),
      textureReads: [transHandle, msHandle, ...skies.all],
      textureWrites: writes,
      prepare: (frame, res) => {
        packAtmosphereViewUniform(viewUboF32, frame, state, invVpScratch, sunDirScratch);
        if (shadowed) skies.pack(viewUboF32, frame);
        const slice = res.writeUniform(viewUboBytes);
        const set = res.beginBindingSet();
        set.bindUniformSlice(0, slice.offset, slice.length);
        res.bindTexture(set, 1, transHandle);
        res.bindTexture(set, 2, msHandle);
        set.bindSampler(3, frame.postSampler);
        res.bindTexture(set, 5, volume);
        if (shadowed) {
          skies.bindPrimary(res, set, frame, 8);
          skies.bind(res, set, frame);
        }
        if (!fast) res.bindTexture(set, 6, extRgbHandle);
        if (ray && mie) {
          res.bindTexture(set, 10, ray);
          res.bindTexture(set, 11, mie);
        }
        bindings = set.finish();
        const sig = buildAtmosphereAerialSig(frame, state, sunDirScratch);
        if (fast) pendingAerialFastSig = sig;
        else pendingAerialRgbSig = sig;
      },
      encode: (pass) => pass.dispatch(shader, bindings, 0, 0, 8, 8, depth / 4),
    });
    if (!generated.ok) return generated;
    return ok({ lumRgbHandle, extRgbHandle, fast3dHandle });
  };

  const installRasterAerialLutPasses = (
    builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
    transHandle: KernelGraphTextureHandle,
    msHandle: KernelGraphTextureHandle,
    distHandle: KernelGraphTextureHandle,
  ): Result<AerialLutHandles | undefined, KernelError> => {
    if (!tables) return ok(undefined);
    const { mediumTable, rgbTable, fastTable } = tables;
    const { shader: packedMediumShader } = mediumTable;
    const { shader: packedAerialShader } = rgbTable;
    const { shader: fastAtlasShader } = fastTable;
    if (
      packedMediumTexId === undefined ||
      packedAerialRgbTexId === undefined ||
      packedAerialFastTexId === undefined ||
      packedMediumShader === undefined ||
      packedAerialShader === undefined ||
      fastAtlasShader === undefined
    ) {
      return ok(undefined);
    }
    const pmRes = builder.importTexture(
      mediumTable.label,
      mediumTable.layout,
      () => packedMediumTexId as TextureId,
    );
    if (!pmRes.ok) return pmRes;
    const paRgbRes = builder.importTexture(
      rgbTable.label,
      rgbTable.layout,
      () => packedAerialRgbTexId as TextureId,
    );
    if (!paRgbRes.ok) return paRgbRes;
    const paFastRes = builder.importTexture(
      fastTable.label,
      fastTable.layout,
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
        when: (frame) =>
          !matchesAtmosphereSunDirSig(cachedPackedMediumSig, frame, state, sunDirScratch),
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
          cachedPackedMediumSig = buildAtmosphereSunDirSig(frame, state, sunDirScratch);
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
          !matchesAtmosphereAerialSig(cachedAerialRgbSig, frame, state, sunDirScratch),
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
          pendingAerialRgbSig = buildAtmosphereAerialSig(frame, state, sunDirScratch);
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
          !matchesAtmosphereAerialSig(cachedAerialFastSig, frame, state, sunDirScratch),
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
          pendingAerialFastSig = buildAtmosphereAerialSig(frame, state, sunDirScratch);
        },
        encode: (pass) => {
          if (paFastBg !== 0) pass.drawFullscreen(fastAtlasShader, paFastBg as BindingSetId);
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
          state,
          invVpScratch,
          sunDirScratch,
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

  //:
  // Atmosphere LUT generation stays in `'before-opaque'`, while sky background draw defaults
  // to `'after-opaque'` (in `aerialFeature`, post-opaque & post-`dynamic-gi`, depth-tested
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
    topologyKey: () =>
      `${state.fastAerialDepth}:${state.transmittanceSmallFormat}:${state.backgroundOnly}:${state.aerialPerspectiveQuality}:${cloudSkyCaptureSource?.needsSeparateScattering?.()}`,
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
            'dynamic-gi',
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
          cloudShadow = shadowFor(frame, 0);
          return cloudShadow?.texture ?? frame.defaultWhiteTexture;
        },
      );
      if (!cloudMap.ok) return cloudMap;
      targets.setExtra?.(cloudShadowExtraSlot, cloudMap.value);

      let ranComputeBase = false;
      if (supportsCompute && !state.backgroundOnly) {
        const compRes = installComputeBaseLutPasses(builder, targets, luts, cloudMap.value);
        if (!compRes.ok) return compRes;
        ranComputeBase = compRes.value;
      }
      if (!ranComputeBase) {
        const rastRes = installRasterBaseLutPasses(builder, targets, luts, cloudMap.value);
        if (!rastRes.ok) return rastRes;
      }

      let aerial: AerialLutHandles = {};
      if (!state.backgroundOnly && ensureAerialLutResources()) {
        const aerialRes = supportsCompute
          ? installComputeAerialLutPasses(builder, targets, luts.transHandle, luts.msHandle)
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
            state,
            invVpScratch,
            sunDirScratch,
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
      SKY_VIEW_WIDTH,
      SKY_VIEW_HEIGHT,
      () => skyViewTexId,
    );
    if (!svRes.ok || svRes.value === undefined) return svRes.ok ? ok(undefined) : svRes;
    let cloudMapHandle = targets.extras?.[cloudShadowExtraSlot];
    if (cloudMapHandle === undefined) {
      const cloudMapRes = builder.importTexture(
        `${prefix}.aerial-cloud-shadow`,
        { format: 'rgba16float' },
        (frame) => {
          cloudShadow = shadowFor(frame, 0);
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
      'dynamic-gi',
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
        ? installComputeAerialLutPasses(builder, targets, baseLuts.transHandle, baseLuts.msHandle)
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
      if (
        params.fastAerialDepth !== undefined &&
        params.fastAerialDepth !== state.fastAerialDepth
      ) {
        if (aerialFastTexId !== undefined) assets.destroyTexture?.(aerialFastTexId);
        if (packedAerialFastTexId !== undefined) assets.destroyTexture?.(packedAerialFastTexId);
        aerialFastTexId = packedAerialFastTexId = undefined;
        state.fastAerialDepth = params.fastAerialDepth;
      }
      if (
        params.transmittanceSmallFormat !== undefined &&
        params.transmittanceSmallFormat !== state.transmittanceSmallFormat
      ) {
        if (transmittanceTexId !== undefined) assets.destroyTexture?.(transmittanceTexId);
        transmittanceTexId = undefined;
        state.transmittanceSmallFormat = params.transmittanceSmallFormat;
      }
      state.skyViewSampleCountMin = params.skyViewSampleCountMin ?? state.skyViewSampleCountMin;
      state.skyViewSampleCountMax = params.skyViewSampleCountMax ?? state.skyViewSampleCountMax;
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
        aerialPerspectiveStartDepth: state.aerialPerspectiveStartDepth,
        aerialPerspectiveQuality: state.aerialPerspectiveQuality,
        fastAerialDepth: state.fastAerialDepth,
        skyViewSampleCountMin: state.skyViewSampleCountMin,
        skyViewSampleCountMax: state.skyViewSampleCountMax,
        transmittanceSmallFormat: state.transmittanceSmallFormat,
        sampleCountMaxPerSlice: state.sampleCountMaxPerSlice,
        skyAtmosphereAffectsHeightFog: state.skyAtmosphereAffectsHeightFog,
        heightFogContribution: state.heightFogContribution,
        backgroundOnly: state.backgroundOnly,
      };
    },
    syncIbl(active, signature, useSh = true, capture = DEFAULT_CAPTURE) {
      const nextCubeSize = normalizeSkyIblCubeSize(capture.cubemapResolution);
      const resetIblCubes = () => {
        for (const id of [skyRawCubeId, workingCubeId, skyCubeId]) {
          if (id !== undefined) assets.destroyTexture?.(id);
        }
        skyRawCubeId = undefined;
        workingCubeId = undefined;
        skyCubeId = undefined;
        iblCubeSize = nextCubeSize;
        iblCubeMips = skyIblCubeMipCount(nextCubeSize);
        captureStep = -1;
        cachedIblSignature = undefined;
        pendingIblSignature = undefined;
      };
      if (nextCubeSize !== iblCubeSize) resetIblCubes();
      if (
        capture.realTimeCapture !== state.capture.realTimeCapture ||
        (capture.realTimeCapture && capture.timeSlice !== state.capture.timeSlice) ||
        capture.cloudResolutionDivider !== state.capture.cloudResolutionDivider
      ) {
        captureStep = -1;
        cachedIblSignature = undefined;
      }
      state.capture = capture;
      captureScheduled = false;
      if (!sliced() && workingCubeId !== undefined) {
        assets.destroyTexture?.(workingCubeId);
        workingCubeId = undefined;
      }
      if (signature === undefined) {
        captureStep = -1;
        baseIblSignature = undefined;
        iblActive = false;
        cachedIblSignature = undefined;
        requestedIblSignature = undefined;
        pendingIblSignature = undefined;
        iblDirty = false;
        irradiance?.resolve(assets, shResources.shCoeffsBufId, undefined);
        return { binding: undefined, needsEnable: false };
      }
      // The cube and its SH projection share one content key. Position, bottom
      // hemisphere, resolution and cloud sampling change the capture even for a fixed sky.
      baseIblSignature = `${signature}|capture:${capture.position}|${capture.lowerHemisphereColor ?? 'sky'}|${capture.cloudResolutionDivider}|res:${iblCubeSize}`;
      iblActive = active;
      if (!active) {
        captureStep = -1;
        iblDirty = false;
        irradiance?.resolve(assets, shResources.shCoeffsBufId, undefined);
        return { binding: undefined, needsEnable: false };
      }
      if (!ensureIblResources() || skyCubeId === undefined) {
        return { binding: undefined, needsEnable: false };
      }
      const needsEnable = !iblFeatureEnabled;
      if (needsEnable) iblFeatureEnabled = true;
      const cloudSig = cloudSkyCaptureSource?.getSignature(
        state.capture.position,
        state.capture.realTimeCapture,
      );
      const composedSig =
        cloudSig !== undefined ? `${baseIblSignature}|cloud:${cloudSig}` : baseIblSignature;
      requestedIblSignature = composedSig;
      iblDirty = state.capture.realTimeCapture || cachedIblSignature !== composedSig;
      captureScheduled = iblDirty;
      const skySh = useSh ? resolveSkyIrradiance(composedSig) : undefined;
      return {
        binding: {
          textureId: skyCubeId,
          inverseExposure: state.capture.realTimeCapture ? 256 : 1,
          mipCount: iblCubeMips,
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
    dispose() {
      const destroyTex = (id: TextureId | undefined) => {
        if (id !== undefined) assets.destroyTexture?.(id);
      };
      destroyTex(skyRawCubeId);
      skyRawCubeId = undefined;
      destroyTex(workingCubeId);
      workingCubeId = undefined;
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
      tables = undefined;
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
      cloudSkyCaptureSource = undefined;
      requestedIblSignature = undefined;
      discardAtmospherePendingState();
      iblDirty = false;
      iblFeatureEnabled = false;
    },
  });
}
