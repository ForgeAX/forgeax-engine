// SI-metric (m, m/s, m^-1) ForgeaX RH Y-up RenderGraph Underwater Post-Process feature:
// - Engine/Plugins/Experimental/Water/Source/Runtime/Private/WaterSubsystem.cpp (ComputeUnderwaterPostProcess, lines 834-1008)
// - Engine/Plugins/Experimental/Water/Source/Runtime/Private/WaterBodyComponent.cpp (SetDynamicParametersOnUnderwaterPostProcessMID, lines 1068-1079, 1968-1982)

import {
  type BindingSetId,
  type BufferId,
  COLOR_DOMAIN_DISPLAY_ENCODED,
  COLOR_DOMAIN_LINEAR_HDR,
  GPU_BUF_COPY_DST,
  GPU_BUF_STORAGE,
  type KernelAssetApi,
  type KernelError,
  type KernelGraphFrameResources,
  type KernelGraphRasterEncoder,
  type KernelGraphTextureHandle,
  type KernelPipelineTargets,
  type KernelRenderFeature,
  type KernelRenderFeatureStage,
  type KernelRenderGraphBuilderLike,
  type KernelStandardPipelineFrame,
  kernelMat4Invert,
  ok,
  type Result,
  type ShaderProgramId,
  TEXTURE_FORMAT_RGBA16_FLOAT,
  type TextureId,
} from '@forgeax/engine-render-kernel';
import { WATER_UNDERWATER_MSAA_WGSL, WATER_UNDERWATER_WGSL } from '../shaders/embedded.js';
import { WATER_BODY_DATA_STRIDE_BYTES, WATER_GERSTNER_WAVE_STRIDE_BYTES } from '../waves.js';
import { WATER_ZONE_UNIFORM_BYTES } from './wave-material.js';

export const WATER_ADVANCED_KERNEL_FEATURE = 'kernel.water-advanced' as const;
export const WATER_UNDERWATER_PASS_NAME = 'water-underwater-post' as const;
export const WATER_UNDERWATER_SHADER_AUTHORITY = 'forgeax_material::water_underwater' as const;

/** 16 x vec4<f32> = 256 bytes matching UnderwaterPostProcessUniforms (@group(0) @binding(0)). */
export const WATER_UNDERWATER_UNIFORM_BYTES = 256;

/** GPUTextureUsage.COPY_DST (0x02) | GPUTextureUsage.TEXTURE_BINDING (0x04). */
const FALLBACK_INFO_TEXTURE_USAGE = 0x06;
const WATER_BODY_FLAG_USE_FIXED_DEPTH = 2;
const WATER_BODY_FLAG_USE_FIXED_Z = 4;

/**
 *  `underwater post-process volume material` V7 binary byte-truth defaults in SI units (`m`, `m/s`, `m^-1`):
 * - `Absorption` (`@ 0x13567`): `[25, 5, 2, 7500]` -> `(RGB / A) * 100 = [1/3, 1/15, 2/75] m^-1`
 * - `Fog` (`@ 0x122e0`): `0.0002 cm^-1 -> 0.02 m^-1` (independent scalar fog rate)
 * - `Fog Scatter Color` (`@ 0x1393c`): `[0.5, 1.0, 0.75] * 3.0 = [1.5, 3.0, 2.25]`
 * - `Fog Ambient Color` (`@ 0x137f5`): `[0.1, 0.4, 0.75] * 0.25 = [0.025, 0.10, 0.1875]`
 * - `Band Color` (`@ 0x136ae`): `[0.01, 0.2, 0.3] * 8.0 = [0.08, 1.6, 2.4]`
 * - `FixedWaterDepth = 512 cm -> 5.12 m`, `TargetWaveMaskDepth = 2048 cm -> 20.48 m`, `MaxDepth = 250000 cm -> 2500.0 m`
 */
export const UNDERWATER_POST_PROCESS_DEFAULTS = Object.freeze({
  absorptionPerM: Object.freeze([1 / 3, 1 / 15, 2 / 75] as const),
  fogPerM: 0.02,
  fogScatterColor: Object.freeze([1.5, 3.0, 2.25] as const),
  fogAmbientColor: Object.freeze([0.025, 0.1, 0.1875] as const),
  bandColor: Object.freeze([0.08, 1.6, 2.4] as const),
  bandOpacity: 1.0,
  bandWidthM: 0.01,
  bandOffset: 0.5,
  wetAlphaM: 0.002,
  wetRadiusM: 0.01,
  wetHardness: 0.25,
  nearPlaneM: 0.1,
  scatteringAniso: 0.2,
  maxDepthM: 2500.0,
  fixedWaterDepthM: 5.12,
  targetWaveMaskDepthM: 20.48,
  velocityToMaskWavesMps: 1.0,
  blendWeight: 1.0,
  sunDirectionTowardLight: Object.freeze([0.35, 0.8, 0.45] as const),
});

export interface WaterUnderwaterZoneDescriptor {
  readonly sliceIndex?: number | undefined;
  readonly widthPx: number;
  readonly heightPx: number;
  readonly centerX: number;
  readonly centerZ: number;
  readonly extentX: number;
  readonly extentZ: number;
  readonly waterYMinM: number;
  readonly waterYMaxM: number;
  readonly groundYMinM: number;
  /** Optional world-space unit right/forward XZ axes of a rotated WaterZone. */
  readonly rightAxisXZ?: readonly [number, number] | undefined;
  readonly forwardAxisXZ?: readonly [number, number] | undefined;
  /** Optional WaterZone world rotation quaternion `[qx, qy, qz, qw]` (local -> world). */
  readonly zoneRotationQuat?: readonly [number, number, number, number] | undefined;
}

export interface WaterAdvancedRuntimeParams {
  readonly active: boolean;
  readonly baseWaterLevelM?: number | undefined;
  readonly waterBodyIndex?: number | undefined;
  readonly fixedWaterDepthM?: number | undefined;
  readonly targetWaveMaskDepthM?: number | undefined;
  readonly velocityToMaskWavesMps?: number | undefined;
  readonly nearPlaneM?: number | undefined;
  readonly maxDepthM?: number | undefined;
  readonly timeSeconds?: number | undefined;
  readonly blendWeight?: number | undefined;
  /** Absorption coefficient `sigma_a` in SI `m^-1` (defaults to `[1/3, 1/15, 2/75]`). */
  readonly absorptionRgb?: readonly [number, number, number] | undefined;
  /** Independent scalar fog attenuation rate in SI `m^-1` (defaults to `0.02`). */
  readonly fogPerM?: number | undefined;
  /** Pre-multiplied `FogScatterColor.rgb * FogScatterColor.a` (defaults to `[1.5, 3.0, 2.25]`). */
  readonly fogScatterColor?: readonly [number, number, number] | undefined;
  /** Pre-multiplied `FogAmbientColor.rgb * FogAmbientColor.a` (defaults to `[0.025, 0.10, 0.1875]`). */
  readonly fogAmbientColor?: readonly [number, number, number] | undefined;
  /** Pre-multiplied `BandColor.rgb * BandColor.a` (defaults to `[0.08, 1.6, 2.4]`). */
  readonly bandColor?: readonly [number, number, number] | undefined;
  readonly bandOpacity?: number | undefined;
  readonly bandWidthM?: number | undefined;
  readonly bandOffset?: number | undefined;
  readonly wetAlphaM?: number | undefined;
  readonly wetRadiusM?: number | undefined;
  readonly wetHardness?: number | undefined;
  /** Schlick phase anisotropy `g` (defaults to `0.2`). */
  readonly phaseG?: number | undefined;
  readonly scatteringAniso?: number | undefined;
  readonly sunDirection?: readonly [number, number, number] | undefined;
  readonly sunIlluminance?: readonly [number, number, number] | undefined;
  readonly ambientIlluminance?: readonly [number, number, number] | undefined;
  readonly additiveAmbientIlluminance?: readonly [number, number, number] | undefined;
  readonly skyColorTint?: readonly [number, number, number] | undefined;
  readonly scatteringRgb?: readonly [number, number, number] | undefined;
  readonly colorScaleBehindWater?: readonly [number, number, number] | undefined;
  readonly aboveWaterSurfaceHandled?: boolean | undefined;
  readonly bodyBoundsXZ?: readonly [number, number, number, number] | undefined;
  readonly waterInfoTextureId?: TextureId | undefined;
  readonly waterInfoDescriptor?: WaterUnderwaterZoneDescriptor | undefined;
  readonly waterBodyDataBufferId?: BufferId | undefined;
  readonly waterGerstnerWavesBufferId?: BufferId | undefined;
}

export interface WaterAdvancedKernelFeatureOptions {
  readonly name?: string | undefined;
  readonly stage?: KernelRenderFeatureStage | undefined;
  readonly enabled?: boolean | undefined;
  readonly hdrFormat?: GPUTextureFormat | undefined;
  readonly supportsMsaaDepth?: boolean | undefined;
  readonly isMsaaDepth?: boolean | undefined;
}

export interface WaterAdvancedKernelFeatureHandle {
  readonly featureName: string;
  readonly feature: KernelRenderFeature<KernelStandardPipelineFrame>;
  setParams(params: WaterAdvancedRuntimeParams): void;
  getParams(): Readonly<WaterAdvancedRuntimeParams>;
  clear(): void;
  dispose(): void;
}

/**
 * Rotates a 3D vector by a quaternion `q = [qx, qy, qz, qw]` (`local -> world`).
 */
export function rotateVectorByQuat(
  quat: readonly [number, number, number, number],
  vec: readonly [number, number, number],
): [number, number, number] {
  const qx = Number(quat[0]) || 0;
  const qy = Number(quat[1]) || 0;
  const qz = Number(quat[2]) || 0;
  const qw = Number(quat[3]);
  const normSq = qx * qx + qy * qy + qz * qz + (Number.isFinite(qw) ? qw * qw : 0);
  if (normSq <= 1e-12) {
    return [Number(vec[0]) || 0, Number(vec[1]) || 0, Number(vec[2]) || 0];
  }
  const invNorm = 1 / Math.sqrt(normSq);
  const ux = qx * invNorm;
  const uy = qy * invNorm;
  const uz = qz * invNorm;
  const w = (Number.isFinite(qw) ? qw : 1) * invNorm;

  const vx = Number(vec[0]) || 0;
  const vy = Number(vec[1]) || 0;
  const vz = Number(vec[2]) || 0;

  const tx = 2 * (uy * vz - uz * vy);
  const ty = 2 * (uz * vx - ux * vz);
  const tz = 2 * (ux * vy - uy * vx);

  return [
    vx + w * tx + (uy * tz - uz * ty),
    vy + w * ty + (uz * tx - ux * tz),
    vz + w * tz + (ux * ty - uy * tx),
  ];
}

function resolveZoneAxesXZ(desc: WaterUnderwaterZoneDescriptor | undefined): {
  readonly rightX: number;
  readonly rightZ: number;
  readonly forwardX: number;
  readonly forwardZ: number;
} {
  if (desc?.rightAxisXZ !== undefined && desc.forwardAxisXZ !== undefined) {
    const rx = Number(desc.rightAxisXZ[0]) || 0;
    const rz = Number(desc.rightAxisXZ[1]) || 0;
    const fx = Number(desc.forwardAxisXZ[0]) || 0;
    const fz = Number(desc.forwardAxisXZ[1]) || 0;
    const rLen = Math.hypot(rx, rz);
    const fLen = Math.hypot(fx, fz);
    if (rLen > 1e-6 && fLen > 1e-6) {
      return {
        rightX: rx / rLen,
        rightZ: rz / rLen,
        forwardX: fx / fLen,
        forwardZ: fz / fLen,
      };
    }
  }
  if (desc?.zoneRotationQuat !== undefined) {
    // World-space images of local +X and +Z axes; projecting deltaXZ onto them equals R^T * delta = q^-1 * delta * q
    const rightWorld = rotateVectorByQuat(desc.zoneRotationQuat, [1, 0, 0]);
    const forwardWorld = rotateVectorByQuat(desc.zoneRotationQuat, [0, 0, 1]);
    const rLen = Math.hypot(rightWorld[0], rightWorld[2]);
    const fLen = Math.hypot(forwardWorld[0], forwardWorld[2]);
    if (rLen > 1e-6 && fLen > 1e-6) {
      return {
        rightX: rightWorld[0] / rLen,
        rightZ: rightWorld[2] / rLen,
        forwardX: forwardWorld[0] / fLen,
        forwardZ: forwardWorld[2] / fLen,
      };
    }
  }
  return { rightX: 1, rightZ: 0, forwardX: 0, forwardZ: 1 };
}

function finiteOr(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function positiveOr(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback;
}

function resolveVec3Or(
  value: readonly [number, number, number] | undefined,
  fallback: readonly [number, number, number],
): readonly [number, number, number] {
  if (value === undefined) return fallback;
  const x = Number(value[0]);
  const y = Number(value[1]);
  const z = Number(value[2]);
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) {
    return fallback;
  }
  return [x, y, z];
}

function resolveTargetHdrFormat(
  targets: KernelPipelineTargets,
  optionHdrFormat: GPUTextureFormat | undefined,
): GPUTextureFormat {
  return targets.hdrFormat ?? optionHdrFormat ?? targets.sceneColor.format ?? 'rgba16float';
}

function isLinearFloatTargetFormat(format: GPUTextureFormat): boolean {
  return format === 'rgba16float' || format === 'rg11b10ufloat' || format === 'rgba32float';
}

function resolveUnderwaterDepthBinding(
  targets: KernelPipelineTargets,
  configuredMsaa: boolean,
  allowMsaaDepth: boolean,
): {
  readonly depthTarget: KernelGraphTextureHandle | undefined;
  readonly boundDepthIsMsaa: boolean;
} {
  const sceneDepthIsMsaa = isSceneDepthMultisampled(targets, configuredMsaa);
  if (!sceneDepthIsMsaa) {
    return {
      depthTarget: targets.sceneDepth ?? targets.resolvedDepth,
      boundDepthIsMsaa: false,
    };
  }
  if (allowMsaaDepth && targets.sceneDepth !== undefined) {
    return { depthTarget: targets.sceneDepth, boundDepthIsMsaa: true };
  }
  return {
    depthTarget:
      targets.resolvedDepth ?? targets.extras?.resolvedDepth ?? targets.extras?.['opaque-depth'],
    boundDepthIsMsaa: false,
  };
}

function buildUnderwaterOutputTextureDesc(
  targets: KernelPipelineTargets,
  srcColor: KernelGraphTextureHandle | undefined,
  optionHdrFormat: GPUTextureFormat | undefined,
  isPostTonemapStage: boolean,
  useSceneScaledExtent: boolean,
): {
  readonly colorFormat: GPUTextureFormat;
  readonly outDesc: {
    readonly format: GPUTextureFormat;
    readonly colorDomain: number;
    readonly width?: number;
    readonly height?: number;
    readonly scale?: number;
  };
} {
  const colorFormat = isPostTonemapStage
    ? (srcColor?.format ?? resolveTargetHdrFormat(targets, optionHdrFormat))
    : resolveTargetHdrFormat(targets, optionHdrFormat);
  const colorDomain =
    !isPostTonemapStage || isLinearFloatTargetFormat(colorFormat)
      ? COLOR_DOMAIN_LINEAR_HDR
      : COLOR_DOMAIN_DISPLAY_ENCODED;
  if (!useSceneScaledExtent) {
    return { colorFormat, outDesc: { format: colorFormat, colorDomain } };
  }
  if (targets.sceneExtent !== undefined) {
    return {
      colorFormat,
      outDesc: {
        format: colorFormat,
        colorDomain,
        width: Math.max(1, targets.sceneExtent.width | 0),
        height: Math.max(1, targets.sceneExtent.height | 0),
      },
    };
  }
  if (targets.sceneScale !== undefined && targets.sceneScale < 0.999) {
    return {
      colorFormat,
      outDesc: { format: colorFormat, colorDomain, scale: targets.sceneScale },
    };
  }
  return { colorFormat, outDesc: { format: colorFormat, colorDomain } };
}

function isSceneDepthMultisampled(
  targets: KernelPipelineTargets,
  configuredMsaa: boolean,
): boolean {
  const explicit = (targets.sceneDepth as { readonly sampleCount?: number } | undefined)
    ?.sampleCount;
  if (typeof explicit === 'number') {
    return explicit > 1;
  }
  if (targets.extras?.msaaColor !== undefined) {
    return true;
  }
  return configuredMsaa;
}

function resolveCameraViewProjMatrix(
  camera: KernelStandardPipelineFrame['camera'],
  useUnjittered: boolean,
  scratch: Float32Array,
): Float32Array {
  if (!useUnjittered) return camera.viewProj;
  const rawUnjittered = (camera as { readonly unjitteredViewProj?: ArrayLike<number> | undefined })
    .unjitteredViewProj;
  if (rawUnjittered === undefined || rawUnjittered.length < 16) {
    return camera.viewProj;
  }
  if (rawUnjittered instanceof Float32Array && rawUnjittered.length === 16) {
    return rawUnjittered;
  }
  for (let i = 0; i < 16; i++) {
    scratch[i] = Number(rawUnjittered[i]) || 0;
  }
  return scratch;
}

function isCubeFaceCaptureFrame(
  frame: KernelStandardPipelineFrame,
  cam:
    | {
        readonly tonemap?: string;
        readonly fxaa?: boolean;
        readonly viewHistoryKey?: string;
      }
    | undefined,
): boolean {
  if ((frame.outputColorLayer ?? 0) > 0) {
    return true;
  }
  return (
    frame.outputTextureId !== undefined &&
    cam?.tonemap === 'none' &&
    cam?.fxaa === false &&
    cam?.viewHistoryKey === undefined
  );
}

function isReflectionOrNoPostCaptureFrame(frame: KernelStandardPipelineFrame): boolean {
  const cam = frame.camera as
    | {
        readonly postProcessing?: boolean;
        readonly fogStartsAtMirror?: boolean;
        readonly planarPrefilter?: unknown;
        readonly tonemap?: string;
        readonly fxaa?: boolean;
        readonly viewHistoryKey?: string;
      }
    | undefined;
  if (
    cam?.postProcessing === false ||
    cam?.fogStartsAtMirror === true ||
    cam?.planarPrefilter !== undefined
  ) {
    return true;
  }
  return isCubeFaceCaptureFrame(frame, cam);
}

export function createWaterAdvancedKernelFeature(
  assets: KernelAssetApi,
  options: WaterAdvancedKernelFeatureOptions = {},
): Result<WaterAdvancedKernelFeatureHandle, KernelError> {
  const featureName = options.name ?? WATER_ADVANCED_KERNEL_FEATURE;
  const stage: KernelRenderFeatureStage = options.stage ?? 'after-tonemap';
  const isPostTonemapStage =
    stage === 'after-tonemap' ||
    stage === 'post' ||
    stage === 'after-post' ||
    stage === 'before-present';
  const allowMsaaDepth = options.supportsMsaaDepth !== false;
  const configuredMsaa = options.isMsaaDepth === true;

  let currentParams: WaterAdvancedRuntimeParams = { active: options.enabled === true };
  let disposed = false;
  let boundNativeDevice: unknown = assets.nativeGpuDevice?.();

  const singleShaders = new Map<GPUTextureFormat, ShaderProgramId>();
  const msaaShaders = new Map<GPUTextureFormat, ShaderProgramId>();
  let fallbackWaterInfoTexId: TextureId | undefined;
  let fallbackBodyBufferId: BufferId | undefined;
  let fallbackWaveBufferId: BufferId | undefined;

  const invViewProjScratch = new Float32Array(16);
  const unjitteredViewProjScratch = new Float32Array(16);
  const paramsF32 = new Float32Array(WATER_UNDERWATER_UNIFORM_BYTES / 4);
  const paramsBytes = new Uint8Array(paramsF32.buffer);
  const zoneF32 = new Float32Array(WATER_ZONE_UNIFORM_BYTES / 4);
  const zoneBytes = new Uint8Array(zoneF32.buffer);
  const fallbackBodyBytes = new Uint8Array(WATER_BODY_DATA_STRIDE_BYTES);
  const fallbackBodyI32 = new Int32Array(fallbackBodyBytes.buffer);
  const fallbackBodyF32 = new Float32Array(fallbackBodyBytes.buffer);
  const emptyWaveBytes = new Uint8Array(WATER_GERSTNER_WAVE_STRIDE_BYTES);

  const resetOwnedHandlesOnly = (): void => {
    singleShaders.clear();
    msaaShaders.clear();
    fallbackWaterInfoTexId = undefined;
    fallbackBodyBufferId = undefined;
    fallbackWaveBufferId = undefined;
  };

  const destroyOwnedGpuResources = (): void => {
    for (const id of singleShaders.values()) {
      assets.destroyShaderProgram(id);
    }
    for (const id of msaaShaders.values()) {
      assets.destroyShaderProgram(id);
    }
    if (fallbackWaterInfoTexId !== undefined) {
      assets.destroyTexture(fallbackWaterInfoTexId);
    }
    if (fallbackBodyBufferId !== undefined) {
      assets.destroyBuffer(fallbackBodyBufferId);
    }
    if (fallbackWaveBufferId !== undefined) {
      assets.destroyBuffer(fallbackWaveBufferId);
    }
    resetOwnedHandlesOnly();
  };

  const syncDeviceIdentity = (): void => {
    const nextNativeDevice = assets.nativeGpuDevice?.();
    if (nextNativeDevice !== boundNativeDevice) {
      // GPU Device Lost & recreated: drop stale handles from the dead device without double-freeing
      resetOwnedHandlesOnly();
      boundNativeDevice = nextNativeDevice;
    }
  };

  const ensureFallbackResources = (): boolean => {
    syncDeviceIdentity();
    if (fallbackWaterInfoTexId === undefined) {
      const texRes = assets.createTexture(
        {
          width: 1,
          height: 1,
          mipLevelCount: 1,
          format: TEXTURE_FORMAT_RGBA16_FLOAT,
          usage: FALLBACK_INFO_TEXTURE_USAGE,
          label: `${featureName}.fallback-water-info-1x1`,
        },
        new Uint8Array(8),
      );
      if (!texRes.ok) return false;
      fallbackWaterInfoTexId = texRes.value;
    }
    if (fallbackBodyBufferId === undefined) {
      const bodyRes = assets.createBuffer(
        {
          size: WATER_BODY_DATA_STRIDE_BYTES,
          usage: GPU_BUF_STORAGE | GPU_BUF_COPY_DST,
          label: `${featureName}.fallback-body-ssbo`,
        },
        fallbackBodyBytes,
      );
      if (!bodyRes.ok) return false;
      fallbackBodyBufferId = bodyRes.value;
    }
    if (fallbackWaveBufferId === undefined) {
      const waveRes = assets.createBuffer(
        {
          size: WATER_GERSTNER_WAVE_STRIDE_BYTES,
          usage: GPU_BUF_STORAGE | GPU_BUF_COPY_DST,
          label: `${featureName}.fallback-waves-ssbo`,
        },
        emptyWaveBytes,
      );
      if (!waveRes.ok) return false;
      fallbackWaveBufferId = waveRes.value;
    }
    return true;
  };

  const ensureShaderVariant = (
    colorFormat: GPUTextureFormat,
    msaaDepth: boolean,
  ): ShaderProgramId | 0 => {
    syncDeviceIdentity();
    if (msaaDepth && !allowMsaaDepth) return 0;
    const cache = msaaDepth ? msaaShaders : singleShaders;
    const existing = cache.get(colorFormat);
    if (existing !== undefined) return existing;

    const code = msaaDepth ? WATER_UNDERWATER_MSAA_WGSL : WATER_UNDERWATER_WGSL;
    const suffix = msaaDepth ? 'msaa4x' : '1x';
    const created = assets.registerShaderProgram({
      code,
      vertexEntryPoint: 'vs_main',
      fragmentEntryPoint: 'fs_main',
      layoutFamilyId: 0,
      colorFormats: [colorFormat],
      sampleCount: 1,
      cullMode: 'none',
      primitiveTopology: 'triangle-list',
      label: `${featureName}.${suffix}.${colorFormat}`,
    });
    if (!created.ok) return 0;
    cache.set(colorFormat, created.value);
    return created.value;
  };

  const packCameraAndViewportUniforms = (
    frame: KernelStandardPipelineFrame,
    p: WaterAdvancedRuntimeParams,
    renderWidth: number,
    renderHeight: number,
  ): void => {
    const defaults = UNDERWATER_POST_PROCESS_DEFAULTS;
    const activeViewProj = resolveCameraViewProjMatrix(
      frame.camera,
      isPostTonemapStage,
      unjitteredViewProjScratch,
    );
    if (!kernelMat4Invert(activeViewProj, invViewProjScratch)) {
      invViewProjScratch.fill(0);
      invViewProjScratch[0] = 1;
      invViewProjScratch[5] = 1;
      invViewProjScratch[10] = 1;
      invViewProjScratch[15] = 1;
    }
    paramsF32.set(invViewProjScratch, 0);

    const camPos = frame.camera.position;
    paramsF32[16] = Number(camPos[0]) || 0;
    paramsF32[17] = Number(camPos[1]) || 0;
    paramsF32[18] = Number(camPos[2]) || 0;
    paramsF32[19] = positiveOr(p.nearPlaneM, defaults.nearPlaneM);

    const logicalW = Math.max(1, frame.width);
    const logicalH = Math.max(1, frame.height);
    const scaleX = renderWidth / logicalW;
    const scaleY = renderHeight / logicalH;
    const vp = frame.camera.viewport;
    if (vp !== undefined) {
      const vpW = vp[2] > 0 ? vp[2] : logicalW;
      const vpH = vp[3] > 0 ? vp[3] : logicalH;
      paramsF32[20] = (Number(vp[0]) || 0) * scaleX;
      paramsF32[21] = (Number(vp[1]) || 0) * scaleY;
      paramsF32[22] = Math.max(1, vpW * scaleX);
      paramsF32[23] = Math.max(1, vpH * scaleY);
    } else {
      paramsF32[20] = 0;
      paramsF32[21] = 0;
      paramsF32[22] = renderWidth;
      paramsF32[23] = renderHeight;
    }
  };

  const packOpticalAndLightingUniforms = (
    frame: KernelStandardPipelineFrame,
    p: WaterAdvancedRuntimeParams,
    baseWaterLevelM: number,
    fixedWaterDepthM: number,
    targetWaveMaskDepthM: number,
    velocityToMaskWavesMps: number,
    timeSeconds: number,
  ): void => {
    const defaults = UNDERWATER_POST_PROCESS_DEFAULTS;
    paramsF32[24] = baseWaterLevelM;
    paramsF32[25] = fixedWaterDepthM;
    paramsF32[26] = targetWaveMaskDepthM;
    paramsF32[27] = velocityToMaskWavesMps;

    const absorption = resolveVec3Or(p.absorptionRgb, defaults.absorptionPerM);
    const blendWeight = Math.min(1, Math.max(0, finiteOr(p.blendWeight, defaults.blendWeight)));
    paramsF32[28] = Math.max(0, absorption[0]);
    paramsF32[29] = Math.max(0, absorption[1]);
    paramsF32[30] = Math.max(0, absorption[2]);
    paramsF32[31] = blendWeight;

    const fogScatterColor = resolveVec3Or(p.fogScatterColor, defaults.fogScatterColor);
    const fogPerM = Math.max(0, finiteOr(p.fogPerM, defaults.fogPerM));
    paramsF32[32] = Math.max(0, fogScatterColor[0]);
    paramsF32[33] = Math.max(0, fogScatterColor[1]);
    paramsF32[34] = Math.max(0, fogScatterColor[2]);
    paramsF32[35] = fogPerM;

    const fogAmbientColor = resolveVec3Or(p.fogAmbientColor, defaults.fogAmbientColor);
    const maxDepthM = positiveOr(p.maxDepthM, defaults.maxDepthM);
    paramsF32[36] = Math.max(0, fogAmbientColor[0]);
    paramsF32[37] = Math.max(0, fogAmbientColor[1]);
    paramsF32[38] = Math.max(0, fogAmbientColor[2]);
    paramsF32[39] = maxDepthM;

    const bandColor = resolveVec3Or(p.bandColor, defaults.bandColor);
    const bandOpacity = Math.min(1, Math.max(0, finiteOr(p.bandOpacity, defaults.bandOpacity)));
    paramsF32[40] = Math.max(0, bandColor[0]);
    paramsF32[41] = Math.max(0, bandColor[1]);
    paramsF32[42] = Math.max(0, bandColor[2]);
    paramsF32[43] = bandOpacity;

    paramsF32[44] = positiveOr(p.bandWidthM, defaults.bandWidthM);
    paramsF32[45] = finiteOr(p.bandOffset, defaults.bandOffset);
    paramsF32[46] = positiveOr(p.wetAlphaM, defaults.wetAlphaM);
    paramsF32[47] = positiveOr(p.wetRadiusM, defaults.wetRadiusM);

    const sunDir = resolveVec3Or(p.sunDirection, defaults.sunDirectionTowardLight);
    const sunLen = Math.hypot(sunDir[0], sunDir[1], sunDir[2]);
    if (sunLen > 1e-6) {
      paramsF32[48] = sunDir[0] / sunLen;
      paramsF32[49] = sunDir[1] / sunLen;
      paramsF32[50] = sunDir[2] / sunLen;
    } else {
      paramsF32[48] = 0;
      paramsF32[49] = 1;
      paramsF32[50] = 0;
    }
    paramsF32[51] = Math.min(
      0.99,
      Math.max(-0.99, finiteOr(p.scatteringAniso ?? p.phaseG, defaults.scatteringAniso)),
    );

    const wetHardness = Math.min(0.999, Math.max(0, finiteOr(p.wetHardness, defaults.wetHardness)));
    const bodyIndex = Math.max(0, Math.trunc(finiteOr(p.waterBodyIndex, 0)));
    const bounds = p.bodyBoundsXZ;
    const hasBounds =
      bounds !== undefined &&
      Number.isFinite(bounds[0]) &&
      Number.isFinite(bounds[1]) &&
      Number.isFinite(bounds[2]) &&
      Number.isFinite(bounds[3]);
    paramsF32[52] = wetHardness;
    paramsF32[53] = bodyIndex;
    paramsF32[54] = hasBounds ? 1 : 0;
    paramsF32[55] = timeSeconds;

    if (hasBounds && bounds !== undefined) {
      paramsF32[56] = bounds[0];
      paramsF32[57] = bounds[1];
      paramsF32[58] = bounds[2];
      paramsF32[59] = bounds[3];
    } else {
      paramsF32[56] = 0;
      paramsF32[57] = 0;
      paramsF32[58] = 0;
      paramsF32[59] = 0;
    }
    paramsF32[60] = positiveOr(frame.preExposure, 1.0);
    paramsF32[61] = 0;
    paramsF32[62] = 0;
    paramsF32[63] = 0;
  };

  const packWaterZoneUniform = (
    p: WaterAdvancedRuntimeParams,
    baseWaterLevelM: number,
    fixedWaterDepthM: number,
  ): boolean => {
    // Pack 48B WaterZoneUniform (@group(0) @binding(4)) matching water-waves.wgsl 1:1
    const infoDesc = p.waterInfoDescriptor;
    const hasWaterInfo =
      p.waterInfoTextureId !== undefined &&
      infoDesc !== undefined &&
      infoDesc.extentX > 0 &&
      infoDesc.extentZ > 0;
    const axes = resolveZoneAxesXZ(infoDesc);
    if (hasWaterInfo && infoDesc !== undefined) {
      zoneF32[0] = finiteOr(infoDesc.centerX, 0);
      zoneF32[1] = finiteOr(infoDesc.centerZ, 0);
      zoneF32[2] = positiveOr(infoDesc.extentX, 1);
      zoneF32[3] = positiveOr(infoDesc.extentZ, 1);
      zoneF32[4] = finiteOr(infoDesc.waterYMinM, baseWaterLevelM);
      zoneF32[5] = finiteOr(infoDesc.waterYMaxM, baseWaterLevelM + 1);
      zoneF32[6] = finiteOr(infoDesc.groundYMinM, baseWaterLevelM - fixedWaterDepthM);
      zoneF32[7] = 1;
    } else {
      zoneF32[0] = 0;
      zoneF32[1] = 0;
      zoneF32[2] = 1;
      zoneF32[3] = 1;
      zoneF32[4] = baseWaterLevelM;
      zoneF32[5] = baseWaterLevelM + 1;
      zoneF32[6] = baseWaterLevelM - fixedWaterDepthM;
      zoneF32[7] = 0;
    }
    zoneF32[8] = axes.rightX;
    zoneF32[9] = axes.rightZ;
    zoneF32[10] = axes.forwardX;
    zoneF32[11] = axes.forwardZ;
    return hasWaterInfo;
  };

  const writeFallbackWaterBodyData = (
    p: WaterAdvancedRuntimeParams,
    hasWaterInfo: boolean,
    baseWaterLevelM: number,
    fixedWaterDepthM: number,
    targetWaveMaskDepthM: number,
    timeSeconds: number,
  ): void => {
    // Update fallback 64B WaterBodyData SSBO when external surface SSBO is not supplied
    if (p.waterBodyDataBufferId !== undefined || fallbackBodyBufferId === undefined) {
      return;
    }
    fallbackBodyI32[0] = hasWaterInfo ? 0 : -1;
    fallbackBodyI32[1] = 0;
    fallbackBodyI32[2] = 0;
    fallbackBodyI32[3] = WATER_BODY_FLAG_USE_FIXED_DEPTH | WATER_BODY_FLAG_USE_FIXED_Z;
    fallbackBodyF32[4] = targetWaveMaskDepthM;
    fallbackBodyF32[5] = baseWaterLevelM;
    fallbackBodyF32[6] = fixedWaterDepthM;
    fallbackBodyF32[7] = 10.24;
    fallbackBodyF32[8] = 0;
    fallbackBodyF32[9] = 0;
    fallbackBodyF32[10] = 0;
    fallbackBodyF32[11] = 0;
    fallbackBodyF32[12] = timeSeconds;
    fallbackBodyF32[13] = timeSeconds;
    fallbackBodyF32[14] = 0;
    fallbackBodyF32[15] = 0;
    assets.writeBuffer(fallbackBodyBufferId, 0, fallbackBodyBytes);
  };

  const shouldUseSceneScaledColorExtent = (
    targets: KernelPipelineTargets,
    srcColor: KernelGraphTextureHandle | undefined,
  ): boolean => {
    if (!isPostTonemapStage) return true;
    if (
      srcColor !== undefined &&
      targets.sceneColor !== undefined &&
      srcColor !== targets.sceneColor
    ) {
      return false;
    }
    if (
      srcColor !== undefined &&
      targets.outputTarget !== undefined &&
      srcColor.id === targets.outputTarget.id
    ) {
      return false;
    }
    return (
      (srcColor !== undefined &&
        targets.sceneColor !== undefined &&
        srcColor === targets.sceneColor) ||
      (targets.surfaceExtent === undefined && targets.outputTarget === undefined)
    );
  };

  const resolveTargetRenderExtent = (
    frame: KernelStandardPipelineFrame,
    targets: KernelPipelineTargets,
    useSceneScaledExtent: boolean,
  ): { readonly width: number; readonly height: number } => {
    if (useSceneScaledExtent) {
      if (targets.sceneExtent !== undefined) {
        return {
          width: Math.max(1, targets.sceneExtent.width | 0),
          height: Math.max(1, targets.sceneExtent.height | 0),
        };
      }
      if (
        targets.sceneScale !== undefined &&
        targets.sceneScale > 0 &&
        targets.sceneScale < 0.999
      ) {
        return {
          width: Math.max(1, Math.round(frame.width * targets.sceneScale)),
          height: Math.max(1, Math.round(frame.height * targets.sceneScale)),
        };
      }
    } else if (targets.surfaceExtent !== undefined) {
      return {
        width: Math.max(1, targets.surfaceExtent.width | 0),
        height: Math.max(1, targets.surfaceExtent.height | 0),
      };
    }
    return {
      width: Math.max(1, frame.width),
      height: Math.max(1, frame.height),
    };
  };

  const packUniformsForFrame = (
    frame: KernelStandardPipelineFrame,
    renderWidth: number,
    renderHeight: number,
  ): void => {
    const defaults = UNDERWATER_POST_PROCESS_DEFAULTS;
    const p = currentParams;
    const baseWaterLevelM = finiteOr(p.baseWaterLevelM, 0);
    const fixedWaterDepthM = positiveOr(p.fixedWaterDepthM, defaults.fixedWaterDepthM);
    const targetWaveMaskDepthM = positiveOr(p.targetWaveMaskDepthM, defaults.targetWaveMaskDepthM);
    const velocityToMaskWavesMps = positiveOr(
      p.velocityToMaskWavesMps,
      defaults.velocityToMaskWavesMps,
    );
    const timeSeconds = finiteOr(p.timeSeconds, 0);

    packCameraAndViewportUniforms(frame, p, renderWidth, renderHeight);
    packOpticalAndLightingUniforms(
      frame,
      p,
      baseWaterLevelM,
      fixedWaterDepthM,
      targetWaveMaskDepthM,
      velocityToMaskWavesMps,
      timeSeconds,
    );
    const hasWaterInfo = packWaterZoneUniform(p, baseWaterLevelM, fixedWaterDepthM);
    writeFallbackWaterBodyData(
      p,
      hasWaterInfo,
      baseWaterLevelM,
      fixedWaterDepthM,
      targetWaveMaskDepthM,
      timeSeconds,
    );
  };

  const feature: KernelRenderFeature<KernelStandardPipelineFrame> = {
    name: featureName,
    stage,
    samplesSceneColorOnly: true,
    topologyKey: () => (allowMsaaDepth ? 'msaa-depth' : 'resolved-depth'),
    ...(isPostTonemapStage
      ? {
          before: [
            'kernel.smaa',
            'kernel.debug-draw',
            'kernel.editor-assistance',
            'kernel.stereo-composite',
          ],
        }
      : {
          after: ['kernel.oit', 'kernel.vfx'],
          before: [
            'kernel.volumetric-fog',
            'kernel.depth-of-field',
            'standard-light-shafts',
            'kernel.debug-draw',
          ],
        }),
    install(
      builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
      targets: KernelPipelineTargets,
    ): Result<void, KernelError> {
      if (disposed) return ok(undefined);

      const { depthTarget, boundDepthIsMsaa } = resolveUnderwaterDepthBinding(
        targets,
        configuredMsaa,
        allowMsaaDepth,
      );
      if (depthTarget === undefined) return ok(undefined);

      const srcColor = targets.currentColor ?? targets.sceneColor;
      const useSceneScaledExtent = shouldUseSceneScaledColorExtent(targets, srcColor);
      const { colorFormat, outDesc } = buildUnderwaterOutputTextureDesc(
        targets,
        srcColor,
        options.hdrFormat,
        isPostTonemapStage,
        useSceneScaledExtent,
      );

      const outColorRes = builder.createTexture(`${WATER_UNDERWATER_PASS_NAME}-color`, outDesc);
      if (!outColorRes.ok) return outColorRes;
      const outColor = outColorRes.value;
      const depthView = builder.view(depthTarget, { aspect: 'depth-only' });

      let activeShaderId: ShaderProgramId | 0 = 0;
      let activeBindingSet: BindingSetId | 0 = 0;

      const isPassActive = (frame: KernelStandardPipelineFrame): boolean =>
        !disposed &&
        currentParams.active === true &&
        frame.compositeOnly !== true &&
        !isReflectionOrNoPostCaptureFrame(frame) &&
        ensureFallbackResources() &&
        ensureShaderVariant(colorFormat, boundDepthIsMsaa) !== 0;

      const passRes = builder.addRasterPass(WATER_UNDERWATER_PASS_NAME, {
        reads: [srcColor, depthView],
        colorAttachments: [
          {
            target: outColor,
            loadOp: 'clear',
            storeOp: 'store',
            clearColor: [0, 0, 0, 1],
          },
        ],
        when: isPassActive,
        prepare(frame: KernelStandardPipelineFrame, res: KernelGraphFrameResources) {
          activeShaderId = 0;
          activeBindingSet = 0;
          if (!isPassActive(frame)) return;

          const shaderId = ensureShaderVariant(colorFormat, boundDepthIsMsaa);
          if (shaderId === 0) return;

          const infoTexId = currentParams.waterInfoTextureId ?? fallbackWaterInfoTexId;
          const bodyBufId = currentParams.waterBodyDataBufferId ?? fallbackBodyBufferId;
          const waveBufId = currentParams.waterGerstnerWavesBufferId ?? fallbackWaveBufferId;
          if (infoTexId === undefined || bodyBufId === undefined || waveBufId === undefined) {
            return;
          }

          const renderExtent = resolveTargetRenderExtent(frame, targets, useSceneScaledExtent);
          packUniformsForFrame(frame, renderExtent.width, renderExtent.height);
          const paramsSlice = res.writeUniform(paramsBytes);
          const zoneSlice = res.writeUniform(zoneBytes);

          const b = res.beginBindingSet();
          b.bindUniformSlice(0, paramsSlice.offset, paramsSlice.length);
          res.bindTexture(b, 1, srcColor);
          res.bindTexture(b, 2, depthView);
          b.bindTexture(3, infoTexId);
          b.bindUniformSlice(4, zoneSlice.offset, zoneSlice.length);
          b.bindBuffer(5, bodyBufId, 0);
          b.bindBuffer(6, waveBufId, 0);

          activeShaderId = shaderId;
          activeBindingSet = b.finish();
        },
        encode(pass: KernelGraphRasterEncoder, frame: KernelStandardPipelineFrame) {
          if (!isPassActive(frame) || activeShaderId === 0 || activeBindingSet === 0) return;
          pass.drawFullscreen(activeShaderId, activeBindingSet);
        },
      });
      if (!passRes.ok) return passRes;

      targets.setCurrentColor?.(outColor);
      return ok(undefined);
    },
  };

  const clear = (): void => {
    currentParams = { active: false };
    syncDeviceIdentity();
    destroyOwnedGpuResources();
  };

  const dispose = (): void => {
    if (disposed) return;
    clear();
    disposed = true;
  };

  return ok({
    featureName,
    feature,
    setParams(params: WaterAdvancedRuntimeParams): void {
      if (disposed) return;
      currentParams = { ...params };
    },
    getParams(): Readonly<WaterAdvancedRuntimeParams> {
      return currentParams;
    },
    clear,
    dispose,
  });
}
