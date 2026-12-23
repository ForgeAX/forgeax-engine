// SI-metric (m, m/s, m/s^2) & ForgeaX RH Y-up RenderGraph implementation of OceanFFT:
// - Engine/Plugins/Experimental/WaterAdvanced/Source/WaterAdvanced/Public/FFTOceanPatchSubsystem.h:15-36
// - Engine/Plugins/Experimental/WaterAdvanced/Source/WaterAdvanced/Private/FFTOceanPatchSubsystem.cpp:89-138
//   (V7 binary truth: 512x512, OceanLengthScale = 250 cm -> 2.50 m, OceanDomainSize = 150 cm -> 1.50 m,
//    gravity = 980 cm/s^2 -> 9.80 m/s^2, windSpeed = 55 cm/s -> 0.55 m/s, windAngle = 180 deg,
//    windAlignement = 0 -> clamped 1, TimeScale = 2.5, PhillipsAmplitude = 3.0, Slosh = 1.0,
//    NormalRT = RTF_RGBA16f + PostSimulate MipMapGeneration)

import type * as RK from '@forgeax/engine-render-kernel';
import {
  GPU_BUF_COPY_DST,
  GPU_BUF_STORAGE,
  ok,
  TEXTURE_FORMAT_RGBA8_UNORM,
  TEXTURE_FORMAT_RGBA16_FLOAT,
} from '@forgeax/engine-render-kernel';
import { WATER_RENDER_WGSL_ASSETS } from '../shaders/index.js';

type BindingSetId = RK.BindingSetId;
type BufferId = RK.BufferId;
type KernelAssetApi = RK.KernelAssetApi;
type KernelError = RK.KernelError;
type KernelGraphFrameResources = RK.KernelGraphFrameResources;
type KernelRenderFeature<F> = RK.KernelRenderFeature<F>;
type KernelRenderFeatureStage = RK.KernelRenderFeatureStage;
type KernelRenderGraphBuilderLike<F> = RK.KernelRenderGraphBuilderLike<F>;
type KernelStandardPipelineFrame = RK.KernelStandardPipelineFrame;
type Result<T, E> = RK.Result<T, E>;
type SamplerId = RK.SamplerId;
type ShaderProgramId = RK.ShaderProgramId;
type TextureId = RK.TextureId;

export const WATER_OCEAN_FFT_KERNEL_FEATURE = 'kernel.water-ocean-fft' as const;
export const WATER_OCEAN_FEATURE_IDENTITY = 'water-ocean-fft' as const;

export const MIN_OCEAN_FFT_RESOLUTION = 4;
export const MAX_OCEAN_FFT_RESOLUTION = 2048;
export const DEFAULT_OCEAN_FFT_RESOLUTION = 512;

/**
 * Verbatim SI-metric defaults decoded from Grid2D_OceanPatch (OceanSurfaceEmitter_2):
 * - NumCellsX / NumCellsY = 512 (@ 0x6ae7c, 0x24a902)
 * - OceanLengthScale = 250.0 cm -> 2.50 m (@ 0x24a916, 0x2fdb04)
 * - ScratchModule005.OceanDomainSize = 150.0 cm -> 1.50 m (@ 0x24f6b1, 0x2cbc3d)
 * - gravity = 980.0 cm/s^2 -> 9.80 m/s^2 (@ 0x24a90e, 0x2fdafc)
 * - windSpeed = 55.0 cm/s -> 0.55 m/s (@ 0x24a92a, 0x2fdb18)
 * - windAngle = 180.0 deg (@ 0x24a90a, 0x2fdaf8)
 * - windAlignement = 0 -> shader clamp [1, 20] = 1 (@ 0x24a91a)
 * - TimeScale = 2.5 (@ 0x24a912, 0x2fdb00)
 * - PhillipsAmplitude = 3.0 (@ 0x24a91e, 0x2fdb0c)
 * - Slosh = 1.0 (@ 0x24a926)
 */
export const OCEAN_PATCH_DEFAULTS = Object.freeze({
  fftResolution: DEFAULT_OCEAN_FFT_RESOLUTION,
  domainLengthM: 2.5,
  normalDomainSizeM: 1.5,
  gravityMPerSec2: 9.8,
  phillipsAmplitude: 3.0,
  windAngleDegrees: 180.0,
  windSpeedMPerSec: 0.55,
  windAlignment: 1,
  timeScale: 2.5,
  slosh: 1.0,
} as const);

const PROCEDURAL_NOISE_SIZE_PX = 64;
const FIELD_COMPUTE_WORKGROUP_XY = 8;
const OCEAN_UNIFORM_BYTES = 64;
const DEFAULT_OUTPUT_NAME = 'OceanNormalRT';

// GPUTextureUsage: COPY_SRC(0x01) | COPY_DST(0x02) | TEXTURE_BINDING(0x04) | STORAGE_BINDING(0x08) | RENDER_ATTACHMENT(0x10)
const OCEAN_NORMAL_RT_USAGE = 0x1f;
// GPUTextureUsage: COPY_DST(0x02) | TEXTURE_BINDING(0x04)
const PROCEDURAL_NOISE_USAGE = 0x06;

export interface WaterOceanFftConfig {
  readonly fftResolution: number;
  readonly domainLengthM: number;
  readonly normalDomainSizeM: number;
  readonly gravityMPerSec2: number;
  readonly phillipsAmplitude: number;
  readonly windAngleDegrees: number;
  readonly windSpeedMPerSec: number;
  readonly windAlignment: number;
  readonly timeScale: number;
  readonly slosh?: number | undefined;
}

export interface WaterOceanFftInput {
  readonly config: WaterOceanFftConfig;
  readonly timeSeconds: number;
  readonly revision?: number | undefined;
  readonly paused?: boolean | undefined;
  readonly noiseTexture?: TextureId | undefined;
  readonly outputNames?: readonly string[] | undefined;
}

export interface WaterOceanFftOutput {
  readonly valid: boolean;
  readonly normalHeight: TextureId;
  readonly fftResolution: number;
  readonly mipLevelCount: number;
  readonly domainLengthM: number;
  readonly normalDomainSizeM: number;
  readonly timeSeconds: number;
  readonly outputs: Readonly<Record<string, TextureId>>;
}

export interface WaterOceanFftInspection {
  readonly supported: boolean;
  readonly active: boolean;
  readonly scheduled: boolean;
  readonly paused: boolean;
  readonly fftResolution: number;
  readonly mipLevelCount: number;
  readonly domainLengthM: number;
  readonly normalDomainSizeM: number;
  readonly timeSeconds: number;
  readonly revision: number;
  readonly stepCount: number;
  readonly usingExternalNoise: boolean;
}

export interface WaterOceanFftKernelFeatureOptions {
  readonly stage?: KernelRenderFeatureStage | undefined;
  readonly before?: readonly string[] | undefined;
  readonly after?: readonly string[] | undefined;
  readonly supportsCompute?: boolean | undefined;
  readonly supportsStorageTexture?: boolean | undefined;
}

export interface WaterOceanFftKernelFeatureHandle {
  readonly feature: KernelRenderFeature<KernelStandardPipelineFrame>;
  readonly supported: boolean;
  readonly disposed: boolean;
  set(input: WaterOceanFftInput | undefined): boolean;
  output(): WaterOceanFftOutput | undefined;
  inspect(): WaterOceanFftInspection;
  clear(): void;
  resetForDeviceLoss(): void;
  dispose(): void;
}

interface CompiledFftResolutionPrograms {
  readonly rowFftShader: ShaderProgramId;
  readonly colFftShader: ShaderProgramId;
}

interface SanitizedOceanConfig {
  readonly fftResolution: number;
  readonly mipLevelCount: number;
  readonly domainLengthM: number;
  readonly normalDomainSizeM: number;
  readonly gravityMPerSec2: number;
  readonly phillipsAmplitude: number;
  readonly windAngleDegrees: number;
  readonly windSpeedMPerSec: number;
  readonly windAlignment: number;
  readonly timeScale: number;
  readonly slosh: number;
}

export function computeOceanFftMipLevelCount(resolution: number): number {
  return Math.max(1, Math.floor(Math.log2(Math.max(1, resolution))) + 1);
}

export function normalizeOceanFftResolution(rawResolution: number): number | undefined {
  if (!Number.isFinite(rawResolution)) return undefined;
  const truncated = Math.trunc(rawResolution);
  if (truncated < MIN_OCEAN_FFT_RESOLUTION) return undefined;
  const clamped = Math.min(MAX_OCEAN_FFT_RESOLUTION, truncated);
  return 1 << Math.floor(Math.log2(clamped));
}

function sanitizeOceanConfig(config: WaterOceanFftConfig): SanitizedOceanConfig | undefined {
  const fftResolution = normalizeOceanFftResolution(config.fftResolution);
  if (fftResolution === undefined) return undefined;
  if (!(Number.isFinite(config.domainLengthM) && config.domainLengthM > 0)) return undefined;
  if (!(Number.isFinite(config.normalDomainSizeM) && config.normalDomainSizeM > 0)) {
    return undefined;
  }
  if (!(Number.isFinite(config.gravityMPerSec2) && config.gravityMPerSec2 > 0)) return undefined;
  if (!Number.isFinite(config.phillipsAmplitude) || config.phillipsAmplitude < 0) return undefined;
  if (!Number.isFinite(config.windAngleDegrees)) return undefined;
  if (!Number.isFinite(config.windSpeedMPerSec)) return undefined;
  if (!Number.isFinite(config.windAlignment)) return undefined;
  if (!Number.isFinite(config.timeScale)) return undefined;
  const rawSlosh = config.slosh ?? OCEAN_PATCH_DEFAULTS.slosh;
  if (!Number.isFinite(rawSlosh)) return undefined;

  return {
    fftResolution,
    mipLevelCount: computeOceanFftMipLevelCount(fftResolution),
    domainLengthM: config.domainLengthM,
    normalDomainSizeM: config.normalDomainSizeM,
    gravityMPerSec2: config.gravityMPerSec2,
    phillipsAmplitude: config.phillipsAmplitude,
    windAngleDegrees: config.windAngleDegrees,
    windSpeedMPerSec: config.windSpeedMPerSec,
    windAlignment: Math.min(20, Math.max(1, Math.trunc(config.windAlignment))),
    timeScale: config.timeScale,
    slosh: rawSlosh,
  };
}

/**
 * Specializes the compile-time Stockham workgroup constants in ocean-hash.wgsl / ocean-mul.wgsl
 * for any power-of-two resolution in [4, 2048] while keeping workgroup_size <= 256.
 */
export function specializeOceanFftStageWgsl(baseSource: string, fftResolution: number): string {
  const halfSize = Math.max(1, fftResolution >>> 1);
  const workgroupSize = Math.min(256, halfSize);
  const pairsPerThread = Math.max(1, halfSize / workgroupSize);
  return baseSource
    .replace('const OCEAN_FFT_SIZE: u32 = 512u;', `const OCEAN_FFT_SIZE: u32 = ${fftResolution}u;`)
    .replace(
      'const OCEAN_FFT_WORKGROUP_SIZE: u32 = 256u;',
      `const OCEAN_FFT_WORKGROUP_SIZE: u32 = ${workgroupSize}u;`,
    )
    .replace(
      'const OCEAN_FFT_PAIRS_PER_THREAD: u32 = 1u;',
      `const OCEAN_FFT_PAIRS_PER_THREAD: u32 = ${pairsPerThread}u;`,
    );
}

/**
 * Generates a deterministic 64x64 procedural tiling high-frequency grayscale noise texture
 * using /Engine/EngineMaterials/Good64x64TilingNoiseHighFreq (64x64, TA_Wrap,
 * TC_Grayscale, SRGB=false) with zero external disk binary dependencies.
 */
function buildProceduralTilingNoise64Rgba8(): Uint8Array {
  const pixels = new Uint8Array(PROCEDURAL_NOISE_SIZE_PX * PROCEDURAL_NOISE_SIZE_PX * 4);
  for (let y = 0; y < PROCEDURAL_NOISE_SIZE_PX; y++) {
    for (let x = 0; x < PROCEDURAL_NOISE_SIZE_PX; x++) {
      let state = (Math.imul(x + 1, 0x9e3779b1) ^ Math.imul(y + 1, 0x85ebca77) ^ 0xc2b2ae3d) >>> 0;
      state ^= state >>> 16;
      state = Math.imul(state, 0x7feb352d) >>> 0;
      state ^= state >>> 15;
      state = Math.imul(state, 0x846ca68b) >>> 0;
      state ^= state >>> 16;
      const gray = state & 0xff;
      const base = (y * PROCEDURAL_NOISE_SIZE_PX + x) * 4;
      pixels[base] = gray;
      pixels[base + 1] = gray;
      pixels[base + 2] = gray;
      pixels[base + 3] = 255;
    }
  }
  return pixels;
}

function areConfigsEqual(
  left: SanitizedOceanConfig | undefined,
  right: SanitizedOceanConfig,
): boolean {
  return (
    left !== undefined &&
    left.fftResolution === right.fftResolution &&
    left.domainLengthM === right.domainLengthM &&
    left.normalDomainSizeM === right.normalDomainSizeM &&
    left.gravityMPerSec2 === right.gravityMPerSec2 &&
    left.phillipsAmplitude === right.phillipsAmplitude &&
    left.windAngleDegrees === right.windAngleDegrees &&
    left.windSpeedMPerSec === right.windSpeedMPerSec &&
    left.windAlignment === right.windAlignment &&
    left.timeScale === right.timeScale &&
    left.slosh === right.slosh
  );
}

function writeOceanUniformBytes(
  u32View: Uint32Array,
  i32View: Int32Array,
  f32View: Float32Array,
  config: SanitizedOceanConfig,
  timeSeconds: number,
): void {
  u32View[0] = config.fftResolution >>> 0;
  u32View[1] = config.fftResolution >>> 0;
  i32View[2] = config.windAlignment | 0;
  u32View[3] = 0;
  f32View[4] = config.domainLengthM;
  f32View[5] = config.normalDomainSizeM;
  f32View[6] = config.gravityMPerSec2;
  f32View[7] = config.phillipsAmplitude;
  f32View[8] = config.windAngleDegrees;
  f32View[9] = config.windSpeedMPerSec;
  f32View[10] = config.timeScale;
  f32View[11] = timeSeconds;
  f32View[12] = config.slosh;
  f32View[13] = 0;
  f32View[14] = 0;
  f32View[15] = 0;
}

function buildNamedOutputsMap(
  normalRt: TextureId,
  outputNames: readonly string[] | undefined,
): Readonly<Record<string, TextureId>> {
  const map: Record<string, TextureId> = {};
  if (outputNames !== undefined && outputNames.length > 0) {
    for (const rawName of outputNames) {
      const trimmed = rawName.trim();
      if (trimmed.length > 0) {
        map[trimmed] = normalRt;
      }
    }
  }
  if (Object.keys(map).length === 0) {
    map[DEFAULT_OUTPUT_NAME] = normalRt;
  }
  return Object.freeze(map);
}

export function createWaterOceanFftKernelFeature(
  assets: KernelAssetApi,
  name: string = WATER_OCEAN_FFT_KERNEL_FEATURE,
  options: WaterOceanFftKernelFeatureOptions = {},
): Result<WaterOceanFftKernelFeatureHandle, KernelError> {
  const stage: KernelRenderFeatureStage = options.stage ?? 'before-shadow';
  const supported = options.supportsCompute !== false && options.supportsStorageTexture !== false;

  let disposed = false;
  let boundNativeDevice: unknown = assets.nativeGpuDevice?.();

  const fftProgramsByResolution = new Map<number, CompiledFftResolutionPrograms>();
  let fieldShaderId: ShaderProgramId | undefined;
  let proceduralNoiseTexId: TextureId | undefined;
  let noiseSamplerId: SamplerId | undefined;

  let allocatedResolution = 0;
  let allocatedMipLevelCount = 0;
  let rowSpectrumBufferId: BufferId | undefined;
  let spatialFieldBufferId: BufferId | undefined;
  let oceanNormalRtId: TextureId | undefined;

  let activeConfig: SanitizedOceanConfig | undefined;
  let activeTimeSeconds = 0;
  let activeRevision = 0;
  let activePaused = false;
  let activeExternalNoiseTexId: TextureId | undefined;
  let activeOutputNamesKey = '';
  let activeNamedOutputs: Readonly<Record<string, TextureId>> | undefined;
  let hasCompletedInitialStep = false;
  let needsDispatch = false;
  let pendingMipGen = false;
  let stepCount = 0;

  const uniformBuffer = new ArrayBuffer(OCEAN_UNIFORM_BYTES);
  const uniformU32 = new Uint32Array(uniformBuffer);
  const uniformI32 = new Int32Array(uniformBuffer);
  const uniformF32 = new Float32Array(uniformBuffer);
  const uniformBytes = new Uint8Array(uniformBuffer);

  const dropHandlesWithoutDestroy = (): void => {
    fftProgramsByResolution.clear();
    fieldShaderId = undefined;
    proceduralNoiseTexId = undefined;
    noiseSamplerId = undefined;
    allocatedResolution = 0;
    allocatedMipLevelCount = 0;
    rowSpectrumBufferId = undefined;
    spatialFieldBufferId = undefined;
    oceanNormalRtId = undefined;
    activeConfig = undefined;
    activeExternalNoiseTexId = undefined;
    activeOutputNamesKey = '';
    activeNamedOutputs = undefined;
    hasCompletedInitialStep = false;
    needsDispatch = false;
  };

  const destroyDynamicSimulationResources = (): void => {
    if (rowSpectrumBufferId !== undefined) {
      assets.destroyBuffer(rowSpectrumBufferId);
      rowSpectrumBufferId = undefined;
    }
    if (spatialFieldBufferId !== undefined) {
      assets.destroyBuffer(spatialFieldBufferId);
      spatialFieldBufferId = undefined;
    }
    if (oceanNormalRtId !== undefined) {
      assets.destroyTexture(oceanNormalRtId);
      oceanNormalRtId = undefined;
    }
    allocatedResolution = 0;
    allocatedMipLevelCount = 0;
    activeConfig = undefined;
    activeExternalNoiseTexId = undefined;
    activeOutputNamesKey = '';
    activeNamedOutputs = undefined;
    hasCompletedInitialStep = false;
    needsDispatch = false;
  };

  const destroyStaticResources = (): void => {
    for (const prog of fftProgramsByResolution.values()) {
      assets.destroyShaderProgram(prog.rowFftShader);
      assets.destroyShaderProgram(prog.colFftShader);
    }
    fftProgramsByResolution.clear();
    if (fieldShaderId !== undefined) {
      assets.destroyShaderProgram(fieldShaderId);
      fieldShaderId = undefined;
    }
    if (proceduralNoiseTexId !== undefined) {
      assets.destroyTexture(proceduralNoiseTexId);
      proceduralNoiseTexId = undefined;
    }
    if (noiseSamplerId !== undefined) {
      assets.destroySampler(noiseSamplerId);
      noiseSamplerId = undefined;
    }
  };

  const syncDeviceIdentity = (): void => {
    const currentDevice = assets.nativeGpuDevice?.();
    if (currentDevice === boundNativeDevice) return;
    boundNativeDevice = currentDevice;
    dropHandlesWithoutDestroy();
  };

  const ensureSharedStaticResources = (): boolean => {
    if (noiseSamplerId === undefined) {
      const samplerRes = assets.createSampler({
        magFilter: 'linear',
        minFilter: 'linear',
        mipmapFilter: 'nearest',
        addressModeU: 'repeat',
        addressModeV: 'repeat',
        label: `${name}.noise-sampler`,
      });
      if (!samplerRes.ok) return false;
      noiseSamplerId = samplerRes.value;
    }
    if (proceduralNoiseTexId === undefined) {
      const noiseBytes = buildProceduralTilingNoise64Rgba8();
      const texRes = assets.createTexture(
        {
          width: PROCEDURAL_NOISE_SIZE_PX,
          height: PROCEDURAL_NOISE_SIZE_PX,
          format: TEXTURE_FORMAT_RGBA8_UNORM,
          mipLevelCount: 1,
          usage: PROCEDURAL_NOISE_USAGE,
          label: `${name}.procedural-noise-64`,
        },
        noiseBytes,
      );
      if (!texRes.ok) return false;
      proceduralNoiseTexId = texRes.value;
    }
    if (fieldShaderId === undefined) {
      const fieldRes = assets.registerShaderProgram({
        code: WATER_RENDER_WGSL_ASSETS['ocean-fft/ocean-field'],
        computeEntryPoint: 'cs_main',
        layoutFamilyId: 0,
        label: `${name}.normal-field`,
      });
      if (!fieldRes.ok) return false;
      fieldShaderId = fieldRes.value;
    }
    return true;
  };

  const ensureResolutionPrograms = (
    fftResolution: number,
  ): CompiledFftResolutionPrograms | undefined => {
    const cached = fftProgramsByResolution.get(fftResolution);
    if (cached !== undefined) return cached;

    const rowCode = specializeOceanFftStageWgsl(
      WATER_RENDER_WGSL_ASSETS['ocean-fft/ocean-hash'],
      fftResolution,
    );
    const rowRes = assets.registerShaderProgram({
      code: rowCode,
      computeEntryPoint: 'cs_main',
      layoutFamilyId: 0,
      label: `${name}.row-fft.${fftResolution}`,
    });
    if (!rowRes.ok) return undefined;

    const colCode = specializeOceanFftStageWgsl(
      WATER_RENDER_WGSL_ASSETS['ocean-fft/ocean-mul'],
      fftResolution,
    );
    const colRes = assets.registerShaderProgram({
      code: colCode,
      computeEntryPoint: 'cs_main',
      layoutFamilyId: 0,
      label: `${name}.col-fft.${fftResolution}`,
    });
    if (!colRes.ok) {
      assets.destroyShaderProgram(rowRes.value);
      return undefined;
    }

    const pair: CompiledFftResolutionPrograms = {
      rowFftShader: rowRes.value,
      colFftShader: colRes.value,
    };
    fftProgramsByResolution.set(fftResolution, pair);
    return pair;
  };

  const ensureDynamicBuffersAndTarget = (fftResolution: number, mipLevelCount: number): boolean => {
    if (
      allocatedResolution === fftResolution &&
      rowSpectrumBufferId !== undefined &&
      spatialFieldBufferId !== undefined &&
      oceanNormalRtId !== undefined
    ) {
      return true;
    }

    destroyDynamicSimulationResources();

    const complexGridByteLength = fftResolution * fftResolution * 8;
    const bufferUsage = GPU_BUF_STORAGE | GPU_BUF_COPY_DST;

    const rowBufRes = assets.createBuffer({
      size: complexGridByteLength,
      usage: bufferUsage,
      label: `${name}.row-spectrum.${fftResolution}`,
    });
    if (!rowBufRes.ok) return false;

    const spatialBufRes = assets.createBuffer({
      size: complexGridByteLength,
      usage: bufferUsage,
      label: `${name}.spatial-field.${fftResolution}`,
    });
    if (!spatialBufRes.ok) {
      assets.destroyBuffer(rowBufRes.value);
      return false;
    }

    const normalRtRes = assets.createTexture({
      width: fftResolution,
      height: fftResolution,
      format: TEXTURE_FORMAT_RGBA16_FLOAT,
      mipLevelCount,
      usage: OCEAN_NORMAL_RT_USAGE,
      label: `${name}.ocean-normal-rt.${fftResolution}`,
    });
    if (!normalRtRes.ok) {
      assets.destroyBuffer(rowBufRes.value);
      assets.destroyBuffer(spatialBufRes.value);
      return false;
    }

    rowSpectrumBufferId = rowBufRes.value;
    spatialFieldBufferId = spatialBufRes.value;
    oceanNormalRtId = normalRtRes.value;
    allocatedResolution = fftResolution;
    allocatedMipLevelCount = mipLevelCount;
    hasCompletedInitialStep = false;
    return true;
  };

  const isPassReady = (): boolean =>
    supported &&
    !disposed &&
    needsDispatch &&
    activeConfig !== undefined &&
    oceanNormalRtId !== undefined &&
    rowSpectrumBufferId !== undefined &&
    spatialFieldBufferId !== undefined &&
    noiseSamplerId !== undefined &&
    fieldShaderId !== undefined;

  const feature: KernelRenderFeature<KernelStandardPipelineFrame> = {
    name,
    stage,
    ...(options.before !== undefined ? { before: options.before } : {}),
    ...(options.after !== undefined ? { after: options.after } : {}),
    install(
      builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
    ): Result<void, KernelError> {
      if (!supported) return ok(undefined);

      const noiseTexRes = builder.importTexture(
        `${name}.noise-tex`,
        { format: 'rgba8unorm' },
        () => activeExternalNoiseTexId ?? proceduralNoiseTexId ?? (0 as TextureId),
      );
      if (!noiseTexRes.ok) return noiseTexRes;

      const rowSpectrumRes = builder.importBuffer(
        `${name}.row-spectrum-buf`,
        () => rowSpectrumBufferId ?? (0 as BufferId),
      );
      if (!rowSpectrumRes.ok) return rowSpectrumRes;

      const spatialFieldRes = builder.importBuffer(
        `${name}.spatial-field-buf`,
        () => spatialFieldBufferId ?? (0 as BufferId),
      );
      if (!spatialFieldRes.ok) return spatialFieldRes;

      const normalRtRes = builder.importTexture(
        `${name}.ocean-normal-rt`,
        { format: 'rgba16float' },
        () => oceanNormalRtId ?? (0 as TextureId),
      );
      if (!normalRtRes.ok) return normalRtRes;

      const noiseTex = noiseTexRes.value;
      const rowSpectrumBuf = rowSpectrumRes.value;
      const spatialFieldBuf = spatialFieldRes.value;
      const normalRt = normalRtRes.value;
      const normalRtMip0 = builder.view(normalRt, { baseMipLevel: 0, mipLevelCount: 1 });

      let uniformSlice = { offset: 0, length: 0 };
      let rowBindingSet: BindingSetId = 0 as BindingSetId;
      let colBindingSet: BindingSetId = 0 as BindingSetId;
      let fieldBindingSet: BindingSetId = 0 as BindingSetId;
      let framePrograms: CompiledFftResolutionPrograms | undefined;

      const rowPassRes = builder.addComputePass(`${name}.spectrum-row-fft`, {
        textureReads: [noiseTex],
        bufferWrites: [rowSpectrumBuf],
        when: isPassReady,
        prepare: (_frame, res: KernelGraphFrameResources) => {
          rowBindingSet = 0 as BindingSetId;
          framePrograms =
            activeConfig !== undefined
              ? fftProgramsByResolution.get(activeConfig.fftResolution)
              : undefined;
          if (!isPassReady() || framePrograms === undefined || noiseSamplerId === undefined) return;
          uniformSlice = res.writeUniform(uniformBytes);
          const setBuilder = res
            .beginBindingSet()
            .bindUniformSlice(0, uniformSlice.offset, uniformSlice.length);
          res.bindTexture(setBuilder, 1, noiseTex);
          setBuilder.bindSampler(2, noiseSamplerId);
          setBuilder.bindBuffer(3, res.buffer(rowSpectrumBuf));
          rowBindingSet = setBuilder.finish();
        },
        encode: (pass) => {
          if (!isPassReady() || framePrograms === undefined || !rowBindingSet || !activeConfig) {
            return;
          }
          pass.dispatch(
            framePrograms.rowFftShader,
            rowBindingSet,
            uniformSlice.offset,
            uniformSlice.length,
            activeConfig.fftResolution,
            1,
            1,
          );
        },
      });
      if (!rowPassRes.ok) return rowPassRes;

      const colPassRes = builder.addComputePass(`${name}.column-fft`, {
        bufferReads: [rowSpectrumBuf],
        bufferWrites: [spatialFieldBuf],
        when: isPassReady,
        prepare: (_frame, res: KernelGraphFrameResources) => {
          colBindingSet = 0 as BindingSetId;
          if (!isPassReady() || framePrograms === undefined) return;
          const setBuilder = res
            .beginBindingSet()
            .bindUniformSlice(0, uniformSlice.offset, uniformSlice.length)
            .bindBuffer(1, res.buffer(rowSpectrumBuf))
            .bindBuffer(2, res.buffer(spatialFieldBuf));
          colBindingSet = setBuilder.finish();
        },
        encode: (pass) => {
          if (!isPassReady() || framePrograms === undefined || !colBindingSet || !activeConfig) {
            return;
          }
          pass.dispatch(
            framePrograms.colFftShader,
            colBindingSet,
            uniformSlice.offset,
            uniformSlice.length,
            activeConfig.fftResolution,
            1,
            1,
          );
        },
      });
      if (!colPassRes.ok) return colPassRes;

      const fieldPassRes = builder.addComputePass(`${name}.normal-field`, {
        bufferReads: [spatialFieldBuf],
        textureWrites: [normalRtMip0],
        when: isPassReady,
        prepare: (_frame, res: KernelGraphFrameResources) => {
          fieldBindingSet = 0 as BindingSetId;
          if (!isPassReady() || fieldShaderId === undefined) return;
          const setBuilder = res
            .beginBindingSet()
            .bindUniformSlice(0, uniformSlice.offset, uniformSlice.length)
            .bindBuffer(1, res.buffer(spatialFieldBuf));
          res.bindTexture(setBuilder, 2, normalRtMip0);
          fieldBindingSet = setBuilder.finish();
        },
        encode: (pass) => {
          if (!isPassReady() || fieldShaderId === undefined || !fieldBindingSet || !activeConfig) {
            return;
          }
          const groups = Math.ceil(activeConfig.fftResolution / FIELD_COMPUTE_WORKGROUP_XY);
          pass.dispatch(
            fieldShaderId,
            fieldBindingSet,
            uniformSlice.offset,
            uniformSlice.length,
            groups,
            groups,
            1,
          );
          needsDispatch = false;
          hasCompletedInitialStep = true;
          stepCount += 1;
          pendingMipGen = allocatedMipLevelCount > 1;
        },
      });
      if (!fieldPassRes.ok) return fieldPassRes;

      //  Grid2D_OceanPatch Exp[122] (@ 0x69eca): post-simulate mipmap generation
      return builder.addMipGenPass(`${name}.normal-mipgen`, normalRt, () => {
        if (!pendingMipGen || allocatedMipLevelCount <= 1 || disposed || !supported) return false;
        pendingMipGen = false;
        return true;
      });
    },
  };

  const prepareResourcesForInput = (
    input: WaterOceanFftInput | undefined,
  ): SanitizedOceanConfig | undefined => {
    if (input === undefined) {
      destroyDynamicSimulationResources();
      return undefined;
    }

    const sanitized = sanitizeOceanConfig(input.config);
    if (sanitized === undefined) {
      destroyDynamicSimulationResources();
      return undefined;
    }

    if (!ensureSharedStaticResources()) {
      destroyDynamicSimulationResources();
      return undefined;
    }
    if (ensureResolutionPrograms(sanitized.fftResolution) === undefined) {
      destroyDynamicSimulationResources();
      return undefined;
    }
    if (!ensureDynamicBuffersAndTarget(sanitized.fftResolution, sanitized.mipLevelCount)) {
      destroyDynamicSimulationResources();
      return undefined;
    }

    return sanitized;
  };

  const syncNamedOutputs = (outputNames: readonly string[] | undefined): void => {
    const nextOutputNamesKey = outputNames ? outputNames.join('\u0000') : '';
    if (
      oceanNormalRtId !== undefined &&
      (activeNamedOutputs === undefined || activeOutputNamesKey !== nextOutputNamesKey)
    ) {
      activeOutputNamesKey = nextOutputNamesKey;
      activeNamedOutputs = buildNamedOutputsMap(oceanNormalRtId, outputNames);
    }
  };

  const set = (input: WaterOceanFftInput | undefined): boolean => {
    if (disposed || !supported) return false;
    syncDeviceIdentity();

    const sanitized = prepareResourcesForInput(input);
    if (sanitized === undefined || input === undefined) {
      return false;
    }

    const nextTimeSeconds = Number.isFinite(input.timeSeconds) ? input.timeSeconds : 0;
    const nextRevision = (input.revision ?? 1) >>> 0;
    const nextPaused = input.paused === true;
    const nextExternalNoise =
      input.noiseTexture !== undefined && input.noiseTexture > 0 ? input.noiseTexture : undefined;

    const configChanged = !areConfigsEqual(activeConfig, sanitized);
    const revisionChanged = activeRevision !== nextRevision;
    const noiseChanged = activeExternalNoiseTexId !== nextExternalNoise;
    const timeChanged = activeTimeSeconds !== nextTimeSeconds;
    const structuralDirty = configChanged || revisionChanged || noiseChanged;

    activeConfig = sanitized;
    activeRevision = nextRevision;
    activePaused = nextPaused;
    activeExternalNoiseTexId = nextExternalNoise;

    syncNamedOutputs(input.outputNames);

    if (!hasCompletedInitialStep || structuralDirty || (!nextPaused && timeChanged)) {
      activeTimeSeconds = nextTimeSeconds;
      writeOceanUniformBytes(uniformU32, uniformI32, uniformF32, sanitized, nextTimeSeconds);
      needsDispatch = true;
    } else if (!nextPaused) {
      activeTimeSeconds = nextTimeSeconds;
    }

    return true;
  };

  const output = (): WaterOceanFftOutput | undefined => {
    if (
      disposed ||
      !supported ||
      activeConfig === undefined ||
      oceanNormalRtId === undefined ||
      (!hasCompletedInitialStep && !needsDispatch)
    ) {
      return undefined;
    }
    const namedOutputs = activeNamedOutputs ?? buildNamedOutputsMap(oceanNormalRtId, undefined);
    return {
      valid: true,
      normalHeight: oceanNormalRtId,
      fftResolution: activeConfig.fftResolution,
      mipLevelCount: allocatedMipLevelCount,
      domainLengthM: activeConfig.domainLengthM,
      normalDomainSizeM: activeConfig.normalDomainSizeM,
      timeSeconds: activeTimeSeconds,
      outputs: namedOutputs,
    };
  };

  const inspect = (): WaterOceanFftInspection => ({
    supported,
    active:
      !disposed &&
      supported &&
      activeConfig !== undefined &&
      oceanNormalRtId !== undefined &&
      (hasCompletedInitialStep || needsDispatch),
    scheduled: !disposed && supported && needsDispatch,
    paused: activePaused,
    fftResolution: activeConfig?.fftResolution ?? 0,
    mipLevelCount: allocatedMipLevelCount,
    domainLengthM: activeConfig?.domainLengthM ?? 0,
    normalDomainSizeM: activeConfig?.normalDomainSizeM ?? 0,
    timeSeconds: activeTimeSeconds,
    revision: activeRevision,
    stepCount,
    usingExternalNoise: activeExternalNoiseTexId !== undefined,
  });

  const clear = (): void => {
    if (disposed) return;
    syncDeviceIdentity();
    destroyDynamicSimulationResources();
  };

  const resetForDeviceLoss = (): void => {
    if (disposed) return;
    boundNativeDevice = assets.nativeGpuDevice?.();
    dropHandlesWithoutDestroy();
  };

  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    const currentDevice = assets.nativeGpuDevice?.();
    if (currentDevice === boundNativeDevice) {
      destroyDynamicSimulationResources();
      destroyStaticResources();
    } else {
      dropHandlesWithoutDestroy();
    }
  };

  return ok({
    feature,
    supported,
    get disposed(): boolean {
      return disposed;
    },
    set,
    output,
    inspect,
    clear,
    resetForDeviceLoss,
    dispose,
  });
}
