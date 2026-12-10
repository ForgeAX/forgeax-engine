// Authoritative HDRP Screen SSAO & GTAO pipelines on KernelRenderGraph.
// Consumes the single-authority WGSL from `@forgeax/engine-shader` (`hdrp-ssao.wgsl`),
// shares the per-view HZB Depth Pyramid (`r32float`), runs Deferred GTAO/SSAO pre-lighting
// across both compute and non-compute (WebGL2) raster paths, supports both full (`standard-gbuffer/2`)
// and compact (`standard-gbuffer/4`) GBuffer layouts + motion-vector reprojection (`sceneTemporal`
// and packed `r32uint` velocity), provides pre-opaque single-channel Forward Screen SSAO for
// Route A/B, and retires legacy post-opaque HDR-multiplying Forward SSAO (`E-P0-6`).

import {
  HDRP_SCREEN_GTAO_DEPTH_COMPUTE_WGSL,
  HDRP_SCREEN_GTAO_DEPTH_RASTER_WGSL,
  HDRP_SCREEN_GTAO_NORMAL_COMPUTE_WGSL,
  HDRP_SCREEN_GTAO_NORMAL_RASTER_WGSL,
  HDRP_SCREEN_GTAO_RESOLVE_WGSL,
  HDRP_SCREEN_GTAO_SPATIAL_WGSL,
  HDRP_SCREEN_GTAO_TEMPORAL_SCENE_DATA_WGSL,
  HDRP_SCREEN_GTAO_TEMPORAL_VELOCITY_WGSL,
  HDRP_SCREEN_GTAO_TEMPORAL_WGSL,
  HDRP_SCREEN_SSAO_COARSE_UPSAMPLE_WGSL,
  HDRP_SCREEN_SSAO_COARSE_WGSL,
  HDRP_SCREEN_SSAO_FULL_NORMAL_UPSAMPLE_WGSL,
  HDRP_SCREEN_SSAO_FULL_NORMAL_WGSL,
  HDRP_SCREEN_SSAO_SETUP_COARSE_WGSL,
  HDRP_SCREEN_SSAO_SETUP_WGSL,
  HDRP_SSAO_DEPTH_BLUR_MSAA_WGSL,
  HDRP_SSAO_DEPTH_BLUR_WGSL,
  HDRP_SSAO_DEPTH_CALC_MSAA_WGSL,
  HDRP_SSAO_DEPTH_CALC_WGSL,
} from '@forgeax/engine-shader';
import type { KernelAssetApi } from '../contract.js';
import { TEXTURE_FORMAT_R8_UNORM, TEXTURE_FORMAT_RGBA8_UNORM } from '../dynamic-texture.js';
import { type KernelError, ok, type Result } from '../errors.js';
import type { TemporalHistoryPool, TemporalHistorySlot } from '../graph/temporal-history.js';
import type {
  KernelGraphTextureHandle,
  KernelGraphTextureRef,
  KernelRenderGraphBuilderLike,
  MutableKernelPipelineTargets,
} from '../graph/types.js';
import type {
  BindingSetId,
  SamplerId,
  ShaderProgramId,
  TextureId,
  TextureOrTempId,
} from '../handles.js';
import { invertKernelProjectionMat4, type KernelDepthPyramidGraphOutput } from './depth-pyramid.js';
import { kernelMat4Invert, kernelMat4Multiply } from './math.js';
import type { KernelStandardPipelineFrame } from './types.js';

const SCREEN_AO_UNIFORM_BYTES = 272; // 3 mat4 (192) + 5 vec4 (80) = 272 B
const SSAO_KERNEL_SAMPLE_COUNT = 64;
const SSAO_KERNEL_BYTES = SSAO_KERNEL_SAMPLE_COUNT * 16;

const GTAO_ANGLE_OFFSETS = [60, 300, 180, 240, 120, 0].map((a) => (a * Math.PI) / 360);
const GTAO_TEXEL_OFFSETS = [0.1, 0.6, 0.35, 0.85].map((o) => o * 0.25);
const GTAO_STEP_COUNTS = [4, 6, 8, 12, 20] as const;

const IDENTITY_MAT4 = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);

const GPU_TEX_COPY_SRC = 0x01;
const GPU_TEX_COPY_DST = 0x02;
const GPU_TEX_TEXTURE_BINDING = 0x04;
const GPU_TEX_RENDER_ATTACHMENT = 0x10;
const GTAO_HISTORY_USAGE =
  GPU_TEX_COPY_SRC | GPU_TEX_COPY_DST | GPU_TEX_TEXTURE_BINDING | GPU_TEX_RENDER_ATTACHMENT;

/** Targets extra key publishing pre-opaque single-channel Forward AO (`r8unorm`). */
const FORWARD_SCREEN_AO_EXTRA_SLOT = 'forwardScreenAo' as const;

export { FORWARD_SCREEN_AO_EXTRA_SLOT as FORWARD_SCREEN_AO_EXTRA_KEY };

function toCompactNormalLayoutWgsl(wgsl: string): string {
  return wgsl.replace(
    'const standardSceneNormalLayout : u32 = 1u;',
    'const standardSceneNormalLayout : u32 = 2u;',
  );
}

function toPortableGtaoRasterWgsl(wgsl: string, supportsCompute: boolean): string {
  if (supportsCompute) return wgsl;
  // GLSL ES 3.00 / WebGL2 lacks `textureQueryLevels`; `screenSsao.sourceExtent.z` carries exact HZB mip count.
  return wgsl.replace(
    'textureNumLevels(ssaoFurthestDepth)',
    'max(u32(screenSsao.sourceExtent.z), 1u)',
  );
}

function buildScreenSsaoFullDepthWgsl(): string {
  const withoutNormalBinding = HDRP_SCREEN_SSAO_FULL_NORMAL_WGSL.replace(
    '@group(0) @binding(2) var gbuffer_normal : texture_2d<u32>;\n',
    '',
  ).replace(
    '@group(0) @binding(3) var ssaoFurthestDepth : texture_2d<f32>;',
    '@group(0) @binding(2) var ssaoFurthestDepth : texture_2d<f32>;',
  );
  const withoutNormalData = withoutNormalBinding.replace(
    /fn screenSsaoNormalData\([\s\S]*?\n\}\n/,
    '',
  );
  const entryStart = withoutNormalData.indexOf('@fragment\nfn fs_ssao_full_normal(');
  const body = entryStart >= 0 ? withoutNormalData.slice(0, entryStart) : withoutNormalData;
  return `${body}
fn screenSsaoResolvedDepth(in: SsaoVsOut, surface: vec4f, valid: bool) -> f32 {
  return screenSsaoFinish(in, surface, screenSsaoVisibility(in, surface, false), valid);
}

@fragment
fn fs_ssao_full_depth(in: SsaoVsOut) -> @location(0) f32 {
  let pixel = vec2i(in.position.xy);
  let depth = textureLoad(hdr_depth, pixel, 0);
  let surface = screenSsaoDepthData(pixel, depth);
  return screenSsaoResolvedDepth(in, surface, depth > 0.0);
}
`;
}

/**
 * Authoritative pre-opaque depth-only HDRP Screen SSAO (`vs_ssao`, `fs_ssao_full_depth`),
 * derived directly from `@forgeax/engine-shader` `HDRP_SCREEN_SSAO_FULL_NORMAL_WGSL`.
 * Dense bindings: `0=screenSsao(uniform)`, `1=hdr_depth(depth)`, `2=ssaoFurthestDepth(f32)`.
 */
export const HDRP_SCREEN_SSAO_FULL_DEPTH_WGSL = buildScreenSsaoFullDepthWgsl();

function buildDeterministicSsaoKernel(): Float32Array {
  const out = new Float32Array(SSAO_KERNEL_SAMPLE_COUNT * 4);
  const halton = (index: number, base: number): number => {
    let f = 1;
    let r = 0;
    let i = index;
    while (i > 0) {
      f /= base;
      r += f * (i % base);
      i = Math.floor(i / base);
    }
    return r;
  };
  for (let i = 0; i < SSAO_KERNEL_SAMPLE_COUNT; i++) {
    const u = halton(i + 1, 2);
    const v = halton(i + 1, 3);
    const phi = 2 * Math.PI * u;
    const cosTheta = Math.max(0.05, v);
    const sinTheta = Math.sqrt(Math.max(0, 1 - cosTheta * cosTheta));
    const t = i / SSAO_KERNEL_SAMPLE_COUNT;
    const scale = 0.1 + 0.9 * t * t;
    out[i * 4] = Math.cos(phi) * sinTheta * scale;
    out[i * 4 + 1] = Math.sin(phi) * sinTheta * scale;
    out[i * 4 + 2] = cosTheta * scale;
    out[i * 4 + 3] = 0;
  }
  return out;
}

function buildDeterministicSsaoNoiseBytes(): Uint8Array {
  const out = new Uint8Array(4 * 4 * 4);
  for (let i = 0; i < 16; i++) {
    const angle = ((i * 7 + 3) % 16) * ((2 * Math.PI) / 16);
    out[i * 4] = Math.round((Math.cos(angle) * 0.5 + 0.5) * 255);
    out[i * 4 + 1] = Math.round((Math.sin(angle) * 0.5 + 0.5) * 255);
    out[i * 4 + 2] = 128;
    out[i * 4 + 3] = 255;
  }
  return out;
}

export interface KernelHdrpAoShaders {
  readonly screenSsaoFullNormal: ShaderProgramId;
  readonly screenSsaoFullNormalCompact?: ShaderProgramId | undefined;
  readonly screenSsaoFullDepth?: ShaderProgramId | undefined;
  readonly screenSsaoSetup: ShaderProgramId;
  readonly screenSsaoSetupCompact?: ShaderProgramId | undefined;
  readonly screenSsaoSetupCoarse: ShaderProgramId;
  readonly screenSsaoCoarse: ShaderProgramId;
  readonly screenSsaoCoarseUpsample: ShaderProgramId;
  readonly screenSsaoFullNormalUpsample: ShaderProgramId;
  readonly screenSsaoFullNormalUpsampleCompact?: ShaderProgramId | undefined;
  readonly screenGtaoDepthRaster: ShaderProgramId;
  readonly screenGtaoDepthCompute: ShaderProgramId;
  readonly screenGtaoNormalRaster: ShaderProgramId;
  readonly screenGtaoNormalRasterCompact?: ShaderProgramId | undefined;
  readonly screenGtaoNormalCompute: ShaderProgramId;
  readonly screenGtaoNormalComputeCompact?: ShaderProgramId | undefined;
  readonly screenGtaoSpatial: ShaderProgramId;
  readonly screenGtaoTemporal: ShaderProgramId;
  readonly screenGtaoTemporalSceneData: ShaderProgramId;
  readonly screenGtaoTemporalVelocity?: ShaderProgramId | undefined;
  readonly screenGtaoResolve: ShaderProgramId;
  readonly forwardDepthCalc: ShaderProgramId;
  readonly forwardDepthCalcMsaa: ShaderProgramId;
  readonly forwardDepthBlur: ShaderProgramId;
  readonly forwardDepthBlurMsaa: ShaderProgramId;
  /** Retired post-opaque HDR modulate shader ID (always `0`; Forward AO runs pre-opaque). */
  readonly forwardModulate: ShaderProgramId;
  readonly kernelBytes: Uint8Array;
  readonly noiseTexture: TextureId;
  readonly noiseSampler: SamplerId;
  dispose(): void;
}

interface RasterScreenAoShaderSet {
  readonly screenSsaoFullNormal: ShaderProgramId;
  readonly screenSsaoFullNormalCompact: ShaderProgramId;
  readonly screenSsaoFullDepth: ShaderProgramId;
  readonly screenSsaoSetup: ShaderProgramId;
  readonly screenSsaoSetupCompact: ShaderProgramId;
  readonly screenSsaoSetupCoarse: ShaderProgramId;
  readonly screenSsaoCoarse: ShaderProgramId;
  readonly screenSsaoCoarseUpsample: ShaderProgramId;
  readonly screenSsaoFullNormalUpsample: ShaderProgramId;
  readonly screenSsaoFullNormalUpsampleCompact: ShaderProgramId;
  readonly screenGtaoDepthRaster: ShaderProgramId;
  readonly screenGtaoNormalRaster: ShaderProgramId;
  readonly screenGtaoNormalRasterCompact: ShaderProgramId;
  readonly screenGtaoSpatial: ShaderProgramId;
  readonly screenGtaoTemporal: ShaderProgramId;
  readonly screenGtaoTemporalSceneData: ShaderProgramId;
  readonly screenGtaoTemporalVelocity: ShaderProgramId;
  readonly screenGtaoResolve: ShaderProgramId;
}

function registerFsAo(
  assets: KernelAssetApi,
  code: string,
  fragmentEntryPoint: string,
  colorFormat: GPUTextureFormat,
  label: string,
): Result<ShaderProgramId, KernelError> {
  return assets.registerShaderProgram({
    code,
    vertexEntryPoint: 'vs_ssao',
    fragmentEntryPoint,
    layoutFamilyId: 0,
    colorFormats: [colorFormat],
    label,
  });
}

function registerRasterScreenAoShaders(
  assets: KernelAssetApi,
  supportsCompute: boolean,
): Result<RasterScreenAoShaderSet, KernelError> {
  const specs: readonly (readonly [string, string, GPUTextureFormat, string])[] = [
    [
      HDRP_SCREEN_SSAO_FULL_NORMAL_WGSL,
      'fs_ssao_full_normal',
      'r8unorm',
      'standard.hdrp-ssao-full-normal',
    ],
    [
      toCompactNormalLayoutWgsl(HDRP_SCREEN_SSAO_FULL_NORMAL_WGSL),
      'fs_ssao_full_normal',
      'r8unorm',
      'standard.hdrp-ssao-full-normal-compact',
    ],
    [
      HDRP_SCREEN_SSAO_FULL_DEPTH_WGSL,
      'fs_ssao_full_depth',
      'r8unorm',
      'standard.hdrp-ssao-full-depth',
    ],
    [HDRP_SCREEN_SSAO_SETUP_WGSL, 'fs_ssao_setup', 'rgba16float', 'standard.hdrp-ssao-setup'],
    [
      toCompactNormalLayoutWgsl(HDRP_SCREEN_SSAO_SETUP_WGSL),
      'fs_ssao_setup',
      'rgba16float',
      'standard.hdrp-ssao-setup-compact',
    ],
    [
      HDRP_SCREEN_SSAO_SETUP_COARSE_WGSL,
      'fs_ssao_setup_coarse',
      'rgba16float',
      'standard.hdrp-ssao-setup-coarse',
    ],
    [HDRP_SCREEN_SSAO_COARSE_WGSL, 'fs_ssao_coarse', 'r8unorm', 'standard.hdrp-ssao-coarse'],
    [
      HDRP_SCREEN_SSAO_COARSE_UPSAMPLE_WGSL,
      'fs_ssao_coarse_upsample',
      'r8unorm',
      'standard.hdrp-ssao-coarse-upsample',
    ],
    [
      HDRP_SCREEN_SSAO_FULL_NORMAL_UPSAMPLE_WGSL,
      'fs_ssao_full_normal_upsample',
      'r8unorm',
      'standard.hdrp-ssao-full-normal-upsample',
    ],
    [
      toCompactNormalLayoutWgsl(HDRP_SCREEN_SSAO_FULL_NORMAL_UPSAMPLE_WGSL),
      'fs_ssao_full_normal_upsample',
      'r8unorm',
      'standard.hdrp-ssao-full-normal-upsample-compact',
    ],
    [
      toPortableGtaoRasterWgsl(HDRP_SCREEN_GTAO_DEPTH_RASTER_WGSL, supportsCompute),
      'fs_gtao_depth',
      'r8unorm',
      'standard.hdrp-gtao-depth-raster',
    ],
    [
      toPortableGtaoRasterWgsl(HDRP_SCREEN_GTAO_NORMAL_RASTER_WGSL, supportsCompute),
      'fs_gtao_normal',
      'r8unorm',
      'standard.hdrp-gtao-normal-raster',
    ],
    [
      toPortableGtaoRasterWgsl(
        toCompactNormalLayoutWgsl(HDRP_SCREEN_GTAO_NORMAL_RASTER_WGSL),
        supportsCompute,
      ),
      'fs_gtao_normal',
      'r8unorm',
      'standard.hdrp-gtao-normal-raster-compact',
    ],
    [HDRP_SCREEN_GTAO_SPATIAL_WGSL, 'fs_gtao_spatial', 'r8unorm', 'standard.hdrp-gtao-spatial'],
    [HDRP_SCREEN_GTAO_TEMPORAL_WGSL, 'fs_gtao_temporal', 'r8unorm', 'standard.hdrp-gtao-temporal'],
    [
      HDRP_SCREEN_GTAO_TEMPORAL_SCENE_DATA_WGSL,
      'fs_gtao_temporal_scene_data',
      'r8unorm',
      'standard.hdrp-gtao-temporal-scene-data',
    ],
    [
      HDRP_SCREEN_GTAO_TEMPORAL_VELOCITY_WGSL,
      'fs_gtao_temporal_velocity',
      'r8unorm',
      'standard.hdrp-gtao-temporal-velocity',
    ],
    [HDRP_SCREEN_GTAO_RESOLVE_WGSL, 'fs_gtao_resolve', 'r8unorm', 'standard.hdrp-gtao-resolve'],
  ];
  const ids: ShaderProgramId[] = [];
  for (const [code, entry, format, label] of specs) {
    const res = registerFsAo(assets, code, entry, format, label);
    if (!res.ok) return res;
    ids.push(res.value);
  }
  return ok({
    screenSsaoFullNormal: ids[0] as ShaderProgramId,
    screenSsaoFullNormalCompact: ids[1] as ShaderProgramId,
    screenSsaoFullDepth: ids[2] as ShaderProgramId,
    screenSsaoSetup: ids[3] as ShaderProgramId,
    screenSsaoSetupCompact: ids[4] as ShaderProgramId,
    screenSsaoSetupCoarse: ids[5] as ShaderProgramId,
    screenSsaoCoarse: ids[6] as ShaderProgramId,
    screenSsaoCoarseUpsample: ids[7] as ShaderProgramId,
    screenSsaoFullNormalUpsample: ids[8] as ShaderProgramId,
    screenSsaoFullNormalUpsampleCompact: ids[9] as ShaderProgramId,
    screenGtaoDepthRaster: ids[10] as ShaderProgramId,
    screenGtaoNormalRaster: ids[11] as ShaderProgramId,
    screenGtaoNormalRasterCompact: ids[12] as ShaderProgramId,
    screenGtaoSpatial: ids[13] as ShaderProgramId,
    screenGtaoTemporal: ids[14] as ShaderProgramId,
    screenGtaoTemporalSceneData: ids[15] as ShaderProgramId,
    screenGtaoTemporalVelocity: ids[16] as ShaderProgramId,
    screenGtaoResolve: ids[17] as ShaderProgramId,
  });
}

function registerComputeGtaoShaders(assets: KernelAssetApi): Result<
  {
    readonly screenGtaoDepthCompute: ShaderProgramId;
    readonly screenGtaoNormalCompute: ShaderProgramId;
    readonly screenGtaoNormalComputeCompact: ShaderProgramId;
  },
  KernelError
> {
  const g0c = assets.registerShaderProgram({
    code: HDRP_SCREEN_GTAO_DEPTH_COMPUTE_WGSL,
    computeEntryPoint: 'cs_gtao_depth',
    layoutFamilyId: 0,
    label: 'standard.hdrp-gtao-depth-compute',
  });
  if (!g0c.ok) return g0c;

  const g1c = assets.registerShaderProgram({
    code: HDRP_SCREEN_GTAO_NORMAL_COMPUTE_WGSL,
    computeEntryPoint: 'cs_gtao_normal',
    layoutFamilyId: 0,
    label: 'standard.hdrp-gtao-normal-compute',
  });
  if (!g1c.ok) return g1c;

  const g1cc = assets.registerShaderProgram({
    code: toCompactNormalLayoutWgsl(HDRP_SCREEN_GTAO_NORMAL_COMPUTE_WGSL),
    computeEntryPoint: 'cs_gtao_normal',
    layoutFamilyId: 0,
    label: 'standard.hdrp-gtao-normal-compute-compact',
  });
  if (!g1cc.ok) return g1cc;

  return ok({
    screenGtaoDepthCompute: g0c.value,
    screenGtaoNormalCompute: g1c.value,
    screenGtaoNormalComputeCompact: g1cc.value,
  });
}

/**
 * Registers the authoritative HDRP SSAO & GTAO shader programs from `@forgeax/engine-shader`.
 * Raster Deferred SSAO & GTAO shaders are registered unconditionally (including non-compute WebGL2);
 * compute GTAO shaders are gated strictly by `supportsCompute && supportsStorageTexture`.
 */
export function createKernelHdrpAoShaders(
  assets: KernelAssetApi,
  _hdrFormat: GPUTextureFormat,
  supportsCompute: boolean,
  supportsStorageTexture = supportsCompute,
): Result<KernelHdrpAoShaders, KernelError> {
  const zero = 0 as ShaderProgramId;
  const rasterRes = registerRasterScreenAoShaders(assets, supportsCompute);
  if (!rasterRes.ok) return rasterRes;

  let screenGtaoDepthCompute = zero;
  let screenGtaoNormalCompute = zero;
  let screenGtaoNormalComputeCompact = zero;
  if (supportsCompute && supportsStorageTexture) {
    const compRes = registerComputeGtaoShaders(assets);
    if (!compRes.ok) return compRes;
    screenGtaoDepthCompute = compRes.value.screenGtaoDepthCompute;
    screenGtaoNormalCompute = compRes.value.screenGtaoNormalCompute;
    screenGtaoNormalComputeCompact = compRes.value.screenGtaoNormalComputeCompact;
  }

  const fCalc = registerFsAo(
    assets,
    HDRP_SSAO_DEPTH_CALC_WGSL,
    'fs_ssao_calc_depth',
    'rgba8unorm',
    'standard.hdrp-ssao-depth-calc',
  );
  if (!fCalc.ok) return fCalc;

  const fBlur = registerFsAo(
    assets,
    HDRP_SSAO_DEPTH_BLUR_WGSL,
    'fs_ssao_blur_depth',
    'r8unorm',
    'standard.hdrp-ssao-depth-blur',
  );
  if (!fBlur.ok) return fBlur;

  // Never compile `texture_depth_multisampled_2d` when `!supportsCompute` (WebGL2).
  let forwardDepthCalcMsaa = fCalc.value;
  let forwardDepthBlurMsaa = fBlur.value;
  if (supportsCompute) {
    const fCalcMsaa = registerFsAo(
      assets,
      HDRP_SSAO_DEPTH_CALC_MSAA_WGSL,
      'fs_ssao_calc_depth',
      'rgba8unorm',
      'standard.hdrp-ssao-depth-calc-msaa',
    );
    if (fCalcMsaa.ok) forwardDepthCalcMsaa = fCalcMsaa.value;

    const fBlurMsaa = registerFsAo(
      assets,
      HDRP_SSAO_DEPTH_BLUR_MSAA_WGSL,
      'fs_ssao_blur_depth',
      'r8unorm',
      'standard.hdrp-ssao-depth-blur-msaa',
    );
    if (fBlurMsaa.ok) forwardDepthBlurMsaa = fBlurMsaa.value;
  }

  const noiseBytes = buildDeterministicSsaoNoiseBytes();
  const noiseTexRes = assets.createTexture(
    {
      width: 4,
      height: 4,
      format: TEXTURE_FORMAT_RGBA8_UNORM,
      usage: GPU_TEX_TEXTURE_BINDING | GPU_TEX_COPY_DST,
      label: 'standard.hdrp-ssao-noise',
    },
    noiseBytes,
  );
  if (!noiseTexRes.ok) return noiseTexRes;

  const noiseSmpRes = assets.createSampler({
    magFilter: 'nearest',
    minFilter: 'nearest',
    addressModeU: 'repeat',
    addressModeV: 'repeat',
    label: 'standard.hdrp-ssao-noise-sampler',
  });
  if (!noiseSmpRes.ok) {
    assets.destroyTexture(noiseTexRes.value);
    return noiseSmpRes;
  }

  const kernelF32 = buildDeterministicSsaoKernel();
  const kernelBytes = new Uint8Array(kernelF32.buffer, kernelF32.byteOffset, SSAO_KERNEL_BYTES);
  const noiseTexture = noiseTexRes.value;
  const noiseSampler = noiseSmpRes.value;
  let disposed = false;

  return ok({
    ...rasterRes.value,
    screenGtaoDepthCompute,
    screenGtaoNormalCompute,
    screenGtaoNormalComputeCompact,
    forwardDepthCalc: fCalc.value,
    forwardDepthCalcMsaa,
    forwardDepthBlur: fBlur.value,
    forwardDepthBlurMsaa,
    forwardModulate: zero,
    kernelBytes,
    noiseTexture,
    noiseSampler,
    dispose() {
      if (disposed) return;
      disposed = true;
      assets.destroyTexture(noiseTexture);
      assets.destroySampler(noiseSampler);
    },
  });
}

/**
 * Packs `ScreenSsaoUniform` camera matrices (`view`, `projection`, `inverseProjection`) and
 * `sourceExtent` (`[width, height, hzbMipCount, 0]`) safely for finite and infinite Reverse-Z.
 */
export function writeScreenAoCameraMatrices(
  out: Float32Array,
  frame: KernelStandardPipelineFrame,
  width: number,
  height: number,
  invProjScratch: Float32Array,
  hzbMipLevelCount = 1,
): void {
  const view = frame.camera.view;
  if (view !== undefined && view.length >= 16) {
    out.set(view.subarray(0, 16), 0);
  } else {
    out.set(IDENTITY_MAT4, 0);
  }
  const proj = frame.camera.proj;
  if (proj !== undefined && proj.length >= 16) {
    out.set(proj.subarray(0, 16), 16);
    invertKernelProjectionMat4(proj, invProjScratch);
    out.set(invProjScratch, 32);
  } else {
    out.set(IDENTITY_MAT4, 16);
    invertKernelProjectionMat4(undefined, invProjScratch);
    out.set(invProjScratch, 32);
  }
  out[64] = width;
  out[65] = height;
  out[66] = Math.max(1, hzbMipLevelCount | 0);
  out[67] = 0;
}

// ---------------------------------------------------------------------------
// 1. Deferred HDRP Screen SSAO (consuming GBuffer normal + shared HZB)
// ---------------------------------------------------------------------------

export interface AddKernelDeferredSsaoOptions {
  readonly mainDepth: KernelGraphTextureHandle;
  readonly normalPacked: KernelGraphTextureHandle;
  readonly destination: KernelGraphTextureHandle;
  readonly hzb: KernelDepthPyramidGraphOutput;
  readonly width: number;
  readonly height: number;
  /** True when GBuffer uses 24 B/px compact `standard-gbuffer/4` (`r32uint` `gbuffer-a`). */
  readonly compactGbuffer?: boolean | undefined;
  readonly shaders: KernelHdrpAoShaders;
}

function selectSsaoNormalShaders(shaders: KernelHdrpAoShaders, compact: boolean) {
  return {
    fullNormal:
      compact && shaders.screenSsaoFullNormalCompact && shaders.screenSsaoFullNormalCompact !== 0
        ? shaders.screenSsaoFullNormalCompact
        : shaders.screenSsaoFullNormal,
    setup:
      compact && shaders.screenSsaoSetupCompact && shaders.screenSsaoSetupCompact !== 0
        ? shaders.screenSsaoSetupCompact
        : shaders.screenSsaoSetup,
    fullNormalUpsample:
      compact &&
      shaders.screenSsaoFullNormalUpsampleCompact &&
      shaders.screenSsaoFullNormalUpsampleCompact !== 0
        ? shaders.screenSsaoFullNormalUpsampleCompact
        : shaders.screenSsaoFullNormalUpsample,
  };
}

function writeDeferredSsaoLevelUniform(
  uboF32: Float32Array,
  frame: KernelStandardPipelineFrame,
  w: number,
  h: number,
  invProjScratch: Float32Array,
  hzbMipCount: number,
  level: number,
  outW: number,
  phase: number,
): void {
  writeScreenAoCameraMatrices(uboF32, frame, w, h, invProjScratch, hzbMipCount);
  const cfg = frame.deferredAoConfig;
  uboF32[48] = cfg?.intensity ?? 0.5;
  uboF32[49] = cfg?.power ?? 2.0;
  uboF32[50] = cfg?.fadeDistance ?? 80.0;
  uboF32[51] = cfg?.fadeRadius ?? 50.0;
  uboF32[52] = cfg?.radius ?? 2.0;
  uboF32[53] = 0.0;
  uboF32[54] = (cfg?.bias ?? 3.0) / 1000.0;
  uboF32[55] = cfg?.qualityPermutation ?? 3;
  uboF32[56] = 0.6;
  uboF32[57] = 1.7;
  uboF32[58] = 0.01;
  uboF32[59] = level;
  uboF32[60] = phase * 2.48;
  uboF32[61] = phase * 7.52;
  uboF32[62] = outW / w;
  uboF32[63] = 0;
}

/**
 * Installs multi-mip Deferred HDRP Screen SSAO (`ssao-setup-half` -> `ssao-setup-quarter` ->
 * `ssao-quarter` -> `ssao-half` -> `ssao-calc` consuming GBuffer `normalPacked`, `mainDepth`,
 * and shared `hzb` level 0) onto `KernelRenderGraph`, writing `r8unorm` visibility into `destination`.
 */
export function addKernelDeferredSsaoPasses(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  options: AddKernelDeferredSsaoOptions,
): Result<void, KernelError> {
  const { mainDepth, normalPacked, destination, hzb, shaders } = options;
  const compact = options.compactGbuffer === true;
  const ssaoSh = selectSsaoNormalShaders(shaders, compact);
  if (ssaoSh.fullNormal === 0) return ok(undefined);

  const w = Math.max(1, options.width | 0);
  const h = Math.max(1, options.height | 0);
  const halfW = Math.max(1, Math.ceil(w / 2));
  const halfH = Math.max(1, Math.ceil(h / 2));
  const quarterW = Math.max(1, Math.ceil(w / 4));
  const quarterH = Math.max(1, Math.ceil(h / 4));

  const depthView = builder.view(mainDepth, { aspect: 'depth-only' });
  const hzbLevel0 = hzb.levelViews[0];
  if (hzbLevel0 === undefined) return ok(undefined);
  const uboF32 = new Float32Array(SCREEN_AO_UNIFORM_BYTES / 4);
  const uboBytes = new Uint8Array(uboF32.buffer);
  const invProjScratch = new Float32Array(16);
  const hzbMips = hzb.plan.mipLevelCount;

  const writeLevel = (
    frame: KernelStandardPipelineFrame,
    level: number,
    outW: number,
    phase: number,
  ): void => {
    writeDeferredSsaoLevelUniform(uboF32, frame, w, h, invProjScratch, hzbMips, level, outW, phase);
  };

  const usePyramid =
    ssaoSh.setup !== 0 &&
    shaders.screenSsaoSetupCoarse !== 0 &&
    shaders.screenSsaoCoarse !== 0 &&
    shaders.screenSsaoCoarseUpsample !== 0 &&
    ssaoSh.fullNormalUpsample !== 0;

  if (!usePyramid) {
    let bg: BindingSetId = 0 as BindingSetId;
    return builder.addRasterPass('ssao-calc', {
      when: (frame) => !frame.compositeOnly,
      reads: [depthView, normalPacked, hzbLevel0],
      colorAttachments: [
        { target: destination, loadOp: 'clear', storeOp: 'store', clearColor: [1, 1, 1, 1] },
      ],
      prepare(frame, res) {
        const phase = frame.temporalActive === true ? (frame.temporalFrameIndex ?? 0) & 7 : 0;
        writeLevel(frame, 0, w, phase);
        const u = res.writeUniform(uboBytes);
        const b = res.beginBindingSet();
        b.bindUniformSlice(0, u.offset, u.length);
        res.bindTexture(b, 1, depthView);
        res.bindTexture(b, 2, normalPacked);
        res.bindTexture(b, 3, hzbLevel0);
        bg = b.finish();
      },
      encode(pass) {
        if (bg === 0) return;
        pass.drawFullscreen(ssaoSh.fullNormal, bg);
      },
    });
  }

  const halfSetupRes = builder.createTexture('ssao-setup-half', {
    format: 'rgba16float',
    width: halfW,
    height: halfH,
  });
  if (!halfSetupRes.ok) return halfSetupRes;
  const halfSetup = halfSetupRes.value;

  const quarterSetupRes = builder.createTexture('ssao-setup-quarter', {
    format: 'rgba16float',
    width: quarterW,
    height: quarterH,
  });
  if (!quarterSetupRes.ok) return quarterSetupRes;
  const quarterSetup = quarterSetupRes.value;

  const quarterAoRes = builder.createTexture('ssao-quarter', {
    format: 'r8unorm',
    width: quarterW,
    height: quarterH,
  });
  if (!quarterAoRes.ok) return quarterAoRes;
  const quarterAo = quarterAoRes.value;

  const halfAoRes = builder.createTexture('ssao-half', {
    format: 'r8unorm',
    width: halfW,
    height: halfH,
  });
  if (!halfAoRes.ok) return halfAoRes;
  const halfAo = halfAoRes.value;

  let currentPhase = 0;
  let setupHalfBg: BindingSetId = 0 as BindingSetId;
  const p1 = builder.addRasterPass('ssao-setup-half', {
    when: (frame) => !frame.compositeOnly,
    reads: [depthView, normalPacked],
    colorAttachments: [
      { target: halfSetup, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 1, 0] },
    ],
    prepare(frame, res) {
      currentPhase = frame.temporalActive === true ? (frame.temporalFrameIndex ?? 0) & 7 : 0;
      writeLevel(frame, 1, halfW, currentPhase);
      const u = res.writeUniform(uboBytes);
      const b = res.beginBindingSet();
      b.bindUniformSlice(0, u.offset, u.length);
      res.bindTexture(b, 1, depthView);
      res.bindTexture(b, 2, normalPacked);
      setupHalfBg = b.finish();
    },
    encode(pass) {
      if (setupHalfBg === 0) return;
      pass.drawFullscreen(ssaoSh.setup, setupHalfBg);
    },
  });
  if (!p1.ok) return p1;

  let setupQuarterBg: BindingSetId = 0 as BindingSetId;
  const p2 = builder.addRasterPass('ssao-setup-quarter', {
    when: (frame) => !frame.compositeOnly,
    reads: [halfSetup],
    colorAttachments: [
      { target: quarterSetup, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 1, 0] },
    ],
    prepare(frame, res) {
      writeLevel(frame, 2, quarterW, currentPhase);
      const u = res.writeUniform(uboBytes);
      const b = res.beginBindingSet();
      b.bindUniformSlice(0, u.offset, u.length);
      res.bindTexture(b, 1, halfSetup);
      setupQuarterBg = b.finish();
    },
    encode(pass) {
      if (setupQuarterBg === 0) return;
      pass.drawFullscreen(shaders.screenSsaoSetupCoarse, setupQuarterBg);
    },
  });
  if (!p2.ok) return p2;

  let quarterBg: BindingSetId = 0 as BindingSetId;
  const p3 = builder.addRasterPass('ssao-quarter', {
    when: (frame) => !frame.compositeOnly,
    reads: [quarterSetup, hzbLevel0],
    colorAttachments: [
      { target: quarterAo, loadOp: 'clear', storeOp: 'store', clearColor: [1, 1, 1, 1] },
    ],
    prepare(frame, res) {
      writeLevel(frame, 2, quarterW, currentPhase);
      const u = res.writeUniform(uboBytes);
      const b = res.beginBindingSet();
      b.bindUniformSlice(0, u.offset, u.length);
      res.bindTexture(b, 1, quarterSetup);
      res.bindTexture(b, 2, hzbLevel0);
      quarterBg = b.finish();
    },
    encode(pass) {
      if (quarterBg === 0) return;
      pass.drawFullscreen(shaders.screenSsaoCoarse, quarterBg);
    },
  });
  if (!p3.ok) return p3;

  let halfBg: BindingSetId = 0 as BindingSetId;
  const p4 = builder.addRasterPass('ssao-half', {
    when: (frame) => !frame.compositeOnly,
    reads: [halfSetup, hzbLevel0, quarterSetup, quarterAo],
    colorAttachments: [
      { target: halfAo, loadOp: 'clear', storeOp: 'store', clearColor: [1, 1, 1, 1] },
    ],
    prepare(frame, res) {
      writeLevel(frame, 1, halfW, currentPhase);
      const u = res.writeUniform(uboBytes);
      const b = res.beginBindingSet();
      b.bindUniformSlice(0, u.offset, u.length);
      res.bindTexture(b, 1, halfSetup);
      res.bindTexture(b, 2, hzbLevel0);
      res.bindTexture(b, 3, quarterSetup);
      res.bindTexture(b, 4, quarterAo);
      halfBg = b.finish();
    },
    encode(pass) {
      if (halfBg === 0) return;
      pass.drawFullscreen(shaders.screenSsaoCoarseUpsample, halfBg);
    },
  });
  if (!p4.ok) return p4;

  let fullBg: BindingSetId = 0 as BindingSetId;
  return builder.addRasterPass('ssao-calc', {
    when: (frame) => !frame.compositeOnly,
    reads: [depthView, normalPacked, hzbLevel0, halfSetup, halfAo],
    colorAttachments: [
      { target: destination, loadOp: 'clear', storeOp: 'store', clearColor: [1, 1, 1, 1] },
    ],
    prepare(frame, res) {
      writeLevel(frame, 0, w, currentPhase);
      const u = res.writeUniform(uboBytes);
      const b = res.beginBindingSet();
      b.bindUniformSlice(0, u.offset, u.length);
      res.bindTexture(b, 1, depthView);
      res.bindTexture(b, 2, normalPacked);
      res.bindTexture(b, 3, hzbLevel0);
      res.bindTexture(b, 4, halfSetup);
      res.bindTexture(b, 5, halfAo);
      fullBg = b.finish();
    },
    encode(pass) {
      if (fullBg === 0) return;
      pass.drawFullscreen(ssaoSh.fullNormalUpsample, fullBg);
    },
  });
}

// ---------------------------------------------------------------------------
// 2. Deferred / Pre-Opaque HDRP Screen GTAO (compute + non-compute raster)
// ---------------------------------------------------------------------------

export interface AddKernelDeferredGtaoOptions {
  readonly mainDepth: KernelGraphTextureHandle;
  /** Optional when `useNormals === false` (pre-opaque depth-only GTAO). */
  readonly normalPacked?: KernelGraphTextureHandle | undefined;
  /** Scene temporal (`rgba16float`) OR packed velocity (`r32uint`) for motion-vector reprojection. */
  readonly sceneTemporal?: KernelGraphTextureHandle | undefined;
  readonly destination: KernelGraphTextureHandle;
  readonly hzb: KernelDepthPyramidGraphOutput;
  readonly width: number;
  readonly height: number;
  /** True when GBuffer uses 24 B/px compact `standard-gbuffer/4` (`r32uint` `gbuffer-a`). */
  readonly compactGbuffer?: boolean | undefined;
  readonly spatialFilter?: boolean | undefined;
  readonly temporalFilter?: boolean | undefined;
  readonly downsample?: boolean | undefined;
  readonly useNormals?: boolean | undefined;
  readonly useCompute?: boolean | undefined;
  readonly historyPool?: TemporalHistoryPool | undefined;
  readonly shaders: KernelHdrpAoShaders;
  readonly onHistoryAdvance?: ((frames: number) => void) | undefined;
}

function selectGtaoCalcShaders(
  shaders: KernelHdrpAoShaders,
  useNormals: boolean,
  compact: boolean,
): { readonly compute: ShaderProgramId; readonly raster: ShaderProgramId } {
  if (!useNormals) {
    return {
      compute: shaders.screenGtaoDepthCompute,
      raster: shaders.screenGtaoDepthRaster,
    };
  }
  const compute =
    compact &&
    shaders.screenGtaoNormalComputeCompact &&
    shaders.screenGtaoNormalComputeCompact !== 0
      ? shaders.screenGtaoNormalComputeCompact
      : shaders.screenGtaoNormalCompute;
  const raster =
    compact && shaders.screenGtaoNormalRasterCompact && shaders.screenGtaoNormalRasterCompact !== 0
      ? shaders.screenGtaoNormalRasterCompact
      : shaders.screenGtaoNormalRaster;
  return { compute, raster };
}

function selectGtaoTemporalShader(
  shaders: KernelHdrpAoShaders,
  sceneTemporal: KernelGraphTextureHandle | undefined,
): ShaderProgramId {
  if (sceneTemporal === undefined) return shaders.screenGtaoTemporal;
  if (
    sceneTemporal.format === 'r32uint' &&
    shaders.screenGtaoTemporalVelocity !== undefined &&
    shaders.screenGtaoTemporalVelocity !== 0
  ) {
    return shaders.screenGtaoTemporalVelocity;
  }
  return shaders.screenGtaoTemporalSceneData !== 0
    ? shaders.screenGtaoTemporalSceneData
    : shaders.screenGtaoTemporal;
}

function writeGtaoCalcParams(
  paramsUboF32: Float32Array,
  frame: KernelStandardPipelineFrame,
  fullW: number,
  fullH: number,
  invProjScratch: Float32Array,
  hzbMips: number,
  useSpatial: boolean,
  phase: number,
): void {
  writeScreenAoCameraMatrices(paramsUboF32, frame, fullW, fullH, invProjScratch, hzbMips);
  const cfg = frame.deferredAoConfig;
  const perm = Math.max(0, Math.min(4, cfg?.qualityPermutation ?? 3));
  const thicknessBlend = cfg?.thicknessBlend ?? 0.5;
  paramsUboF32[48] = cfg?.intensity ?? 0.5;
  paramsUboF32[49] = cfg?.power ?? 2.0;
  paramsUboF32[50] = cfg?.fadeDistance ?? 80.0;
  paramsUboF32[51] = cfg?.fadeRadius ?? 50.0;
  paramsUboF32[52] = cfg?.falloffEnd ?? cfg?.radius ?? 2.0;
  paramsUboF32[53] = Math.min(0.99, 1 - thicknessBlend * thicknessBlend);
  paramsUboF32[54] = GTAO_STEP_COUNTS[perm] ?? 8;
  paramsUboF32[55] = Math.max(0, 2 - perm);
  paramsUboF32[56] = useSpatial ? 1.0 : 0.0;
  paramsUboF32[57] = 0;
  paramsUboF32[58] = 0;
  paramsUboF32[59] = 0;
  paramsUboF32[60] = GTAO_ANGLE_OFFSETS[phase % 6] ?? 0;
  paramsUboF32[61] = GTAO_TEXEL_OFFSETS[Math.floor(phase / 6) % 4] ?? 0.025;
  paramsUboF32[62] = cfg?.numAngles ?? 2;
  paramsUboF32[63] = cfg?.filterWidth ?? 5;
}

interface GtaoTemporalPassContext {
  readonly depthView: KernelGraphTextureRef;
  readonly temporalInputAo: KernelGraphTextureHandle;
  readonly sceneTemporal: KernelGraphTextureHandle | undefined;
  readonly aoW: number;
  readonly aoH: number;
  readonly paramsUboF32: Float32Array;
  readonly historyPool: TemporalHistoryPool;
  readonly shaders: KernelHdrpAoShaders;
  readonly getHistoryFrames: () => number;
  readonly setHistoryFrames: (next: number) => void;
  readonly onHistoryAdvance?: ((frames: number) => void) | undefined;
}

function addGtaoTemporalPass(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  ctx: GtaoTemporalPassContext,
): Result<KernelGraphTextureHandle, KernelError> {
  const { depthView, temporalInputAo, sceneTemporal, aoW, aoH, historyPool, shaders } = ctx;
  let historySlot: TemporalHistorySlot | undefined;
  const resolveSlot = (): TemporalHistorySlot | undefined => {
    const r = historyPool.acquire('gtao-history', {
      width: aoW,
      height: aoH,
      format: TEXTURE_FORMAT_R8_UNORM,
      usage: GTAO_HISTORY_USAGE,
      labelPrefix: 'gtao-history-',
      seedZeros: false,
    });
    historySlot = r.ok ? r.value : undefined;
    return historySlot;
  };

  const rRes = builder.importTexture(
    'gtao-history-read',
    { format: 'r8unorm', width: aoW, height: aoH },
    () => resolveSlot()?.read ?? (0 as TextureOrTempId),
  );
  if (!rRes.ok) return rRes;

  const wRes = builder.importTexture(
    'gtao-history-write',
    { format: 'r8unorm', width: aoW, height: aoH },
    () => resolveSlot()?.write ?? (0 as TextureOrTempId),
  );
  if (!wRes.ok) return wRes;

  const temporalShader = selectGtaoTemporalShader(shaders, sceneTemporal);
  const tempReads: KernelGraphTextureRef[] = [depthView, temporalInputAo, rRes.value];
  if (sceneTemporal !== undefined) tempReads.push(sceneTemporal);

  const reprojUboF32 = new Float32Array(SCREEN_AO_UNIFORM_BYTES / 4);
  const reprojUboBytes = new Uint8Array(reprojUboF32.buffer);
  const invViewScratch = new Float32Array(16);
  const prevVp = new Float32Array(16);
  const currVp = new Float32Array(16);
  const reprojMat = new Float32Array(16);
  const prevJitter = new Float32Array(2);

  let temporalBg: BindingSetId = 0 as BindingSetId;
  const tempPass = builder.addRasterPass('gtao-temporal', {
    when: (frame) => !frame.compositeOnly,
    reads: tempReads,
    colorAttachments: [
      { target: wRes.value, loadOp: 'clear', storeOp: 'store', clearColor: [1, 1, 1, 1] },
    ],
    prepare(frame, res) {
      reprojUboF32.set(ctx.paramsUboF32);
      const prevCount = ctx.getHistoryFrames();
      const histValid = prevCount > 0 && historySlot?.historyValid === true;
      const viewMat = frame.camera.view ?? IDENTITY_MAT4;
      const projMat = frame.camera.proj ?? IDENTITY_MAT4;
      kernelMat4Multiply(projMat, viewMat, currVp);
      if (histValid) {
        kernelMat4Invert(viewMat, invViewScratch);
        kernelMat4Multiply(prevVp, invViewScratch, reprojMat);
        reprojUboF32.set(reprojMat, 0);
      }
      const jitter = frame.camera.jitterNdc;
      const currJitterU = jitter !== undefined ? jitter[0] * 0.5 : 0;
      const currJitterV = jitter !== undefined ? -jitter[1] * 0.5 : 0;
      reprojUboF32[60] = histValid ? 1.0 : 0.0;
      reprojUboF32[61] = frame.deferredAoConfig?.temporalBlendWeight ?? 0.1;
      reprojUboF32[62] = currJitterU - (prevJitter[0] ?? 0);
      reprojUboF32[63] = currJitterV - (prevJitter[1] ?? 0);

      const u = res.writeUniform(reprojUboBytes);
      const b = res.beginBindingSet();
      b.bindUniformSlice(0, u.offset, u.length);
      res.bindTexture(b, 1, depthView);
      res.bindTexture(b, 2, temporalInputAo);
      res.bindTexture(b, 3, rRes.value);
      if (sceneTemporal !== undefined) {
        res.bindTexture(b, 4, sceneTemporal);
      }
      temporalBg = b.finish();

      prevVp.set(currVp);
      prevJitter[0] = currJitterU;
      prevJitter[1] = currJitterV;
      const nextCount = histValid ? prevCount + 1 : 1;
      ctx.setHistoryFrames(nextCount);
      ctx.onHistoryAdvance?.(nextCount);
    },
    encode(pass) {
      if (temporalBg === 0) return;
      pass.drawFullscreen(temporalShader, temporalBg);
    },
  });
  if (!tempPass.ok) return tempPass;
  return ok(wRes.value);
}

/**
 * Installs Deferred / Pre-Opaque HDRP Screen GTAO (`gtao-calc-compute` or raster `gtao-calc`
 * -> optional `gtao-spatial` -> optional `gtao-temporal` with motion-vector reprojection
 * -> `gtao-resolve`) onto `KernelRenderGraph`.
 * Runs pre-lighting on both compute (WebGPU/Native) and non-compute raster (WebGL2) backends.
 */
export function addKernelDeferredGtaoPasses(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  options: AddKernelDeferredGtaoOptions,
): Result<void, KernelError> {
  const { mainDepth, normalPacked, sceneTemporal, destination, hzb, historyPool, shaders } =
    options;
  const useNormals = options.useNormals !== false && normalPacked !== undefined;
  const compact = options.compactGbuffer === true;
  const calcShaders = selectGtaoCalcShaders(shaders, useNormals, compact);
  if (calcShaders.raster === 0 || shaders.screenGtaoResolve === 0) {
    return ok(undefined);
  }

  const fullW = Math.max(1, options.width | 0);
  const fullH = Math.max(1, options.height | 0);
  const downsample = options.downsample ?? false;
  const aoW = downsample ? Math.max(1, Math.ceil(fullW / 2)) : fullW;
  const aoH = downsample ? Math.max(1, Math.ceil(fullH / 2)) : fullH;
  const useSpatial = options.spatialFilter !== false;
  const useTemporal = options.temporalFilter !== false && historyPool !== undefined;
  const useCompute = options.useCompute === true && calcShaders.compute !== 0;

  const depthView = builder.view(mainDepth, { aspect: 'depth-only' });
  const rawTargetRes = builder.createTexture('gtao-calc', {
    format: useCompute ? 'rgba8unorm' : 'r8unorm',
    width: aoW,
    height: aoH,
  });
  if (!rawTargetRes.ok) return rawTargetRes;
  const rawTarget = rawTargetRes.value;

  const paramsUboF32 = new Float32Array(SCREEN_AO_UNIFORM_BYTES / 4);
  const paramsUboBytes = new Uint8Array(paramsUboF32.buffer);
  const invProjScratch = new Float32Array(16);
  const hzbMips = hzb.plan.mipLevelCount;
  let historyFrames = 0;

  const writeCalcUniforms = (frame: KernelStandardPipelineFrame) => {
    const phase = useTemporal && historyFrames > 0 ? historyFrames : 0;
    writeGtaoCalcParams(
      paramsUboF32,
      frame,
      fullW,
      fullH,
      invProjScratch,
      hzbMips,
      useSpatial,
      phase,
    );
  };

  let calcBg: BindingSetId = 0 as BindingSetId;
  const calcReads: KernelGraphTextureRef[] =
    useNormals && normalPacked !== undefined
      ? [depthView, normalPacked, hzb.pyramidView]
      : [depthView, hzb.pyramidView];

  const calcPass = useCompute
    ? builder.addComputePass('gtao-calc-compute', {
        when: (frame) => !frame.compositeOnly,
        textureReads: calcReads,
        textureWrites: [rawTarget],
        prepare(frame, res) {
          writeCalcUniforms(frame);
          const u = res.writeUniform(paramsUboBytes);
          const b = res.beginBindingSet();
          b.bindUniformSlice(0, u.offset, u.length);
          res.bindTexture(b, 1, depthView);
          if (useNormals && normalPacked !== undefined) {
            res.bindTexture(b, 2, normalPacked);
            res.bindTexture(b, 3, hzb.pyramidView);
            res.bindTexture(b, 4, rawTarget);
          } else {
            res.bindTexture(b, 2, hzb.pyramidView);
            res.bindTexture(b, 3, rawTarget);
          }
          calcBg = b.finish();
        },
        encode(pass) {
          if (calcBg === 0) return;
          pass.dispatch(
            calcShaders.compute,
            calcBg,
            0,
            0,
            Math.ceil(aoW / 8),
            Math.ceil(aoH / 8),
            1,
          );
        },
      })
    : builder.addRasterPass('gtao-calc', {
        when: (frame) => !frame.compositeOnly,
        reads: calcReads,
        colorAttachments: [
          { target: rawTarget, loadOp: 'clear', storeOp: 'store', clearColor: [1, 1, 1, 1] },
        ],
        prepare(frame, res) {
          writeCalcUniforms(frame);
          const u = res.writeUniform(paramsUboBytes);
          const b = res.beginBindingSet();
          b.bindUniformSlice(0, u.offset, u.length);
          res.bindTexture(b, 1, depthView);
          if (useNormals && normalPacked !== undefined) {
            res.bindTexture(b, 2, normalPacked);
            res.bindTexture(b, 3, hzb.pyramidView);
          } else {
            res.bindTexture(b, 2, hzb.pyramidView);
          }
          calcBg = b.finish();
        },
        encode(pass) {
          if (calcBg === 0) return;
          pass.drawFullscreen(calcShaders.raster, calcBg);
        },
      });
  if (!calcPass.ok) return calcPass;

  let currentAo: KernelGraphTextureHandle = rawTarget;
  if (useSpatial) {
    const spatialRes = builder.createTexture('gtao-spatial', {
      format: 'r8unorm',
      width: aoW,
      height: aoH,
    });
    if (!spatialRes.ok) return spatialRes;
    let spatialBg: BindingSetId = 0 as BindingSetId;
    const spatialPass = builder.addRasterPass('gtao-spatial', {
      when: (frame) => !frame.compositeOnly,
      reads: [depthView, rawTarget],
      colorAttachments: [
        { target: spatialRes.value, loadOp: 'clear', storeOp: 'store', clearColor: [1, 1, 1, 1] },
      ],
      prepare(_frame, res) {
        const u = res.writeUniform(paramsUboBytes);
        const b = res.beginBindingSet();
        b.bindUniformSlice(0, u.offset, u.length);
        res.bindTexture(b, 1, depthView);
        res.bindTexture(b, 2, rawTarget);
        spatialBg = b.finish();
      },
      encode(pass) {
        if (spatialBg === 0) return;
        pass.drawFullscreen(shaders.screenGtaoSpatial, spatialBg);
      },
    });
    if (!spatialPass.ok) return spatialPass;
    currentAo = spatialRes.value;
  }

  if (useTemporal && historyPool !== undefined) {
    const tempOut = addGtaoTemporalPass(builder, {
      depthView,
      temporalInputAo: currentAo,
      sceneTemporal,
      aoW,
      aoH,
      paramsUboF32,
      historyPool,
      shaders,
      getHistoryFrames: () => historyFrames,
      setHistoryFrames: (n) => {
        historyFrames = n;
      },
      onHistoryAdvance: options.onHistoryAdvance,
    });
    if (!tempOut.ok) return tempOut;
    currentAo = tempOut.value;
  }

  let resolveBg: BindingSetId = 0 as BindingSetId;
  return builder.addRasterPass('gtao-resolve', {
    when: (frame) => !frame.compositeOnly,
    reads: [currentAo],
    colorAttachments: [
      { target: destination, loadOp: 'clear', storeOp: 'store', clearColor: [1, 1, 1, 1] },
    ],
    prepare(_frame, res) {
      const b = res.beginBindingSet();
      res.bindTexture(b, 0, currentAo);
      resolveBg = b.finish();
    },
    encode(pass) {
      if (resolveBg === 0) return;
      pass.drawFullscreen(shaders.screenGtaoResolve, resolveBg);
    },
  });
}

// ---------------------------------------------------------------------------
// 3. Pre-Opaque Forward Screen SSAO (Route A / Route B single-channel AO)
//    Post-opaque HDR multiplication is RETIRED (`E-P0-6`).
// ---------------------------------------------------------------------------

export interface AddKernelPreOpaqueScreenSsaoOptions {
  readonly mainDepth: KernelGraphTextureHandle;
  readonly hzb: KernelDepthPyramidGraphOutput;
  readonly destination: KernelGraphTextureHandle;
  readonly width: number;
  readonly height: number;
  readonly shaders: KernelHdrpAoShaders;
  readonly targets?: MutableKernelPipelineTargets | undefined;
}

/**
 * Installs pre-opaque single-channel Forward Screen SSAO (`ssao-calc`, `fs_ssao_full_depth`)
 * reading single-sample/resolved `mainDepth` + shared HZB mip 0 and writing `r8unorm` visibility
 * into `destination` for Route A (`forward-directional-shadow` channel A) or Route B
 * (`forward-screen-data` tile 0). Never touches or multiplies post-opaque HDR color.
 */
export function addKernelPreOpaqueScreenSsaoPass(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  options: AddKernelPreOpaqueScreenSsaoOptions,
): Result<void, KernelError> {
  const { mainDepth, hzb, destination, shaders } = options;
  const shader = shaders.screenSsaoFullDepth ?? (0 as ShaderProgramId);
  const hzbLevel0 = hzb.levelViews[0];
  if (shader === 0 || hzbLevel0 === undefined) return ok(undefined);

  const w = Math.max(1, options.width | 0);
  const h = Math.max(1, options.height | 0);
  const depthView = builder.view(mainDepth, { aspect: 'depth-only' });
  const uboF32 = new Float32Array(SCREEN_AO_UNIFORM_BYTES / 4);
  const uboBytes = new Uint8Array(uboF32.buffer);
  const invProjScratch = new Float32Array(16);

  let bg: BindingSetId = 0 as BindingSetId;
  const passRes = builder.addRasterPass('ssao-calc', {
    when: (frame) => !frame.compositeOnly,
    reads: [depthView, hzbLevel0],
    colorAttachments: [
      { target: destination, loadOp: 'clear', storeOp: 'store', clearColor: [1, 1, 1, 1] },
    ],
    prepare(frame, res) {
      const phase = frame.temporalActive === true ? (frame.temporalFrameIndex ?? 0) & 7 : 0;
      writeScreenAoCameraMatrices(uboF32, frame, w, h, invProjScratch, hzb.plan.mipLevelCount);
      const fwd = frame.forwardAoConfig;
      const def = frame.deferredAoConfig;
      uboF32[48] = fwd?.intensity ?? def?.intensity ?? 0.5;
      uboF32[49] = def?.power ?? 2.0;
      uboF32[50] = def?.fadeDistance ?? 80.0;
      uboF32[51] = def?.fadeRadius ?? 50.0;
      uboF32[52] = fwd?.radius ?? def?.radius ?? 2.0;
      uboF32[53] = 0.0;
      uboF32[54] = (fwd?.bias ?? def?.bias ?? 3.0) / 1000.0;
      uboF32[55] = def?.qualityPermutation ?? 3;
      uboF32[56] = 0.6;
      uboF32[57] = 1.7;
      uboF32[58] = 0.01;
      uboF32[59] = 0;
      uboF32[60] = phase * 2.48;
      uboF32[61] = phase * 7.52;
      uboF32[62] = 1.0;
      uboF32[63] = 0;

      const u = res.writeUniform(uboBytes);
      const b = res.beginBindingSet();
      b.bindUniformSlice(0, u.offset, u.length);
      res.bindTexture(b, 1, depthView);
      res.bindTexture(b, 2, hzbLevel0);
      bg = b.finish();
    },
    encode(pass) {
      if (bg === 0) return;
      pass.drawFullscreen(shader, bg);
    },
  });
  if (!passRes.ok) return passRes;

  options.targets?.setExtra?.(FORWARD_SCREEN_AO_EXTRA_SLOT, destination);
  return ok(undefined);
}

export interface AddKernelForwardSsaoOptions {
  readonly targets: MutableKernelPipelineTargets;
  readonly mainDepth: KernelGraphTextureHandle;
  readonly hdrFormat: GPUTextureFormat;
  readonly isMsaaDepth: boolean;
  readonly shaders: KernelHdrpAoShaders;
  /** Optional pre-opaque `r8unorm` destination target (Route A / Route B). */
  readonly destination?: KernelGraphTextureHandle | undefined;
  /** Optional shared per-view HZB for pre-opaque `ssao-calc` (`fs_ssao_full_depth`). */
  readonly hzb?: KernelDepthPyramidGraphOutput | undefined;
  readonly width?: number | undefined;
  readonly height?: number | undefined;
}

/**
 * Retired post-opaque Forward SSAO compatibility guard (`E-P0-6`).
 * Forward AO MUST NEVER multiply post-opaque HDR color (which would wrongly darken direct
 * sunlight, specular highlights, and emissives).
 * - When called with pre-opaque `destination` + shared `hzb`, delegates to `addKernelPreOpaqueScreenSsaoPass`
 *   to populate the single-channel `r8unorm` AO target for Route A/B.
 * - When called without `destination` (legacy post-opaque hook), acts as a clean no-op without
 *   allocating HDR targets or calling `targets.setCurrentColor`.
 */
export function addKernelForwardSsaoPasses(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  options: AddKernelForwardSsaoOptions,
): Result<void, KernelError> {
  if (options.destination !== undefined && options.hzb !== undefined) {
    return addKernelPreOpaqueScreenSsaoPass(builder, {
      mainDepth: options.mainDepth,
      hzb: options.hzb,
      destination: options.destination,
      width: options.width ?? options.targets.sceneExtent?.width ?? 1,
      height: options.height ?? options.targets.sceneExtent?.height ?? 1,
      shaders: options.shaders,
      targets: options.targets,
    });
  }
  return ok(undefined);
}
