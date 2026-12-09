// Authoritative HDRP Screen SSAO & GTAO pipelines on KernelRenderGraph.
// Consumes the single-authority WGSL from `@forgeax/engine-shader` (`hdrp-ssao.wgsl`),
// shares the per-view HZB Depth Pyramid (`r32float`), consumes GBuffer normals + scene velocity
// in deferred mode, packs half-res visibility + octahedral normal (`rgba8unorm`, #3498) in
// forward mode, preserves `#5763` half-texel-center depth reconstruction, and pools persistent
// GTAO history via `TemporalHistoryPool` (reclaimed by `trimPoolTextures()` / `dispose()`).

import {
  HDRP_AO_MODULATE_WGSL,
  HDRP_SCREEN_GTAO_DEPTH_COMPUTE_WGSL,
  HDRP_SCREEN_GTAO_DEPTH_RASTER_WGSL,
  HDRP_SCREEN_GTAO_NORMAL_COMPUTE_WGSL,
  HDRP_SCREEN_GTAO_NORMAL_RASTER_WGSL,
  HDRP_SCREEN_GTAO_RESOLVE_WGSL,
  HDRP_SCREEN_GTAO_SPATIAL_WGSL,
  HDRP_SCREEN_GTAO_TEMPORAL_SCENE_DATA_WGSL,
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
import { COLOR_DOMAIN_LINEAR_HDR } from '../command-stream.js';
import type { KernelAssetApi } from '../contract.js';
import { TEXTURE_FORMAT_R8_UNORM, TEXTURE_FORMAT_RGBA8_UNORM } from '../dynamic-texture.js';
import { type KernelError, ok, type Result } from '../errors.js';
import type { TemporalHistoryPool, TemporalHistorySlot } from '../graph/temporal-history.js';
import type {
  KernelGraphTextureHandle,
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
import type { KernelDepthPyramidGraphOutput } from './depth-pyramid.js';
import { invertProjectionMat4 } from './features/gtao-feature.js';
import { kernelMat4Invert, kernelMat4Multiply } from './math.js';
import type { KernelStandardPipelineFrame } from './types.js';

const SCREEN_AO_UNIFORM_BYTES = 272; // 3 mat4 (192) + 5 vec4 (80) = 272 B
const SSAO_UNIFORM_BYTES = 256; // 3 mat4 (192) + 4 vec4 (64) = 256 B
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

function buildDeterministicSsaoKernel(): Float32Array {
  const out = new Float32Array(SSAO_KERNEL_SAMPLE_COUNT * 4);
  // Deterministic Halton(2, 3, 5) hemisphere kernel matching `packages/render/src/ssao-buffers.ts`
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
    let x = Math.cos(phi) * sinTheta;
    let y = Math.sin(phi) * sinTheta;
    let z = cosTheta;
    const t = i / SSAO_KERNEL_SAMPLE_COUNT;
    const scale = 0.1 + 0.9 * t * t;
    x *= scale;
    y *= scale;
    z *= scale;
    out[i * 4] = x;
    out[i * 4 + 1] = y;
    out[i * 4 + 2] = z;
    out[i * 4 + 3] = 0;
  }
  return out;
}

function buildDeterministicSsaoNoiseBytes(): Uint8Array {
  // 4x4 RGBA8 rotation noise texture (RG in [0..255] mapping to [-1..1] XY tangent rotations, B=0)
  const out = new Uint8Array(4 * 4 * 4);
  for (let i = 0; i < 16; i++) {
    const angle = ((i * 7 + 3) % 16) * ((2 * Math.PI) / 16);
    const cx = Math.cos(angle) * 0.5 + 0.5;
    const sy = Math.sin(angle) * 0.5 + 0.5;
    out[i * 4] = Math.round(cx * 255);
    out[i * 4 + 1] = Math.round(sy * 255);
    out[i * 4 + 2] = 128;
    out[i * 4 + 3] = 255;
  }
  return out;
}

export interface KernelHdrpAoShaders {
  readonly screenSsaoFullNormal: ShaderProgramId;
  readonly screenSsaoSetup: ShaderProgramId;
  readonly screenSsaoSetupCoarse: ShaderProgramId;
  readonly screenSsaoCoarse: ShaderProgramId;
  readonly screenSsaoCoarseUpsample: ShaderProgramId;
  readonly screenSsaoFullNormalUpsample: ShaderProgramId;
  readonly screenGtaoDepthRaster: ShaderProgramId;
  readonly screenGtaoDepthCompute: ShaderProgramId;
  readonly screenGtaoNormalRaster: ShaderProgramId;
  readonly screenGtaoNormalCompute: ShaderProgramId;
  readonly screenGtaoSpatial: ShaderProgramId;
  readonly screenGtaoTemporal: ShaderProgramId;
  readonly screenGtaoTemporalSceneData: ShaderProgramId;
  readonly screenGtaoResolve: ShaderProgramId;
  readonly forwardDepthCalc: ShaderProgramId;
  readonly forwardDepthCalcMsaa: ShaderProgramId;
  readonly forwardDepthBlur: ShaderProgramId;
  readonly forwardDepthBlurMsaa: ShaderProgramId;
  readonly forwardModulate: ShaderProgramId;
  readonly kernelBytes: Uint8Array;
  readonly noiseTexture: TextureId;
  readonly noiseSampler: SamplerId;
  dispose(): void;
}

/** Registers the authoritative HDRP SSAO & GTAO shader programs from `@forgeax/engine-shader`. */
export function createKernelHdrpAoShaders(
  assets: KernelAssetApi,
  hdrFormat: GPUTextureFormat,
  supportsCompute: boolean,
): Result<KernelHdrpAoShaders, KernelError> {
  const zero = 0 as ShaderProgramId;
  const regFs = (
    code: string,
    fragmentEntryPoint: string,
    colorFormat: GPUTextureFormat,
    label: string,
  ) =>
    assets.registerShaderProgram({
      code,
      vertexEntryPoint: 'vs_ssao',
      fragmentEntryPoint,
      layoutFamilyId: 0,
      colorFormats: [colorFormat],
      label,
    });

  let screenSsaoFullNormal = zero;
  let screenSsaoSetup = zero;
  let screenSsaoSetupCoarse = zero;
  let screenSsaoCoarse = zero;
  let screenSsaoCoarseUpsample = zero;
  let screenSsaoFullNormalUpsample = zero;
  let screenGtaoDepthRaster = zero;
  let screenGtaoDepthCompute = zero;
  let screenGtaoNormalRaster = zero;
  let screenGtaoNormalCompute = zero;
  let screenGtaoSpatial = zero;
  let screenGtaoTemporal = zero;
  let screenGtaoTemporalSceneData = zero;
  let screenGtaoResolve = zero;

  if (supportsCompute) {
    const s1 = regFs(
      HDRP_SCREEN_SSAO_FULL_NORMAL_WGSL,
      'fs_ssao_full_normal',
      'r8unorm',
      'standard.hdrp-ssao-full-normal',
    );
    if (!s1.ok) return s1;
    screenSsaoFullNormal = s1.value;

    const s2 = regFs(
      HDRP_SCREEN_SSAO_SETUP_WGSL,
      'fs_ssao_setup',
      'rgba16float',
      'standard.hdrp-ssao-setup',
    );
    if (!s2.ok) return s2;
    screenSsaoSetup = s2.value;

    const s2c = regFs(
      HDRP_SCREEN_SSAO_SETUP_COARSE_WGSL,
      'fs_ssao_setup_coarse',
      'rgba16float',
      'standard.hdrp-ssao-setup-coarse',
    );
    if (!s2c.ok) return s2c;
    screenSsaoSetupCoarse = s2c.value;

    const s3 = regFs(
      HDRP_SCREEN_SSAO_COARSE_WGSL,
      'fs_ssao_coarse',
      'r8unorm',
      'standard.hdrp-ssao-coarse',
    );
    if (!s3.ok) return s3;
    screenSsaoCoarse = s3.value;

    const s3u = regFs(
      HDRP_SCREEN_SSAO_COARSE_UPSAMPLE_WGSL,
      'fs_ssao_coarse_upsample',
      'r8unorm',
      'standard.hdrp-ssao-coarse-upsample',
    );
    if (!s3u.ok) return s3u;
    screenSsaoCoarseUpsample = s3u.value;

    const s4 = regFs(
      HDRP_SCREEN_SSAO_FULL_NORMAL_UPSAMPLE_WGSL,
      'fs_ssao_full_normal_upsample',
      'r8unorm',
      'standard.hdrp-ssao-full-normal-upsample',
    );
    if (!s4.ok) return s4;
    screenSsaoFullNormalUpsample = s4.value;

    const g0 = regFs(
      HDRP_SCREEN_GTAO_DEPTH_RASTER_WGSL,
      'fs_gtao_depth',
      'r8unorm',
      'standard.hdrp-gtao-depth-raster',
    );
    if (!g0.ok) return g0;
    screenGtaoDepthRaster = g0.value;

    const g0c = assets.registerShaderProgram({
      code: HDRP_SCREEN_GTAO_DEPTH_COMPUTE_WGSL,
      computeEntryPoint: 'cs_gtao_depth',
      layoutFamilyId: 0,
      label: 'standard.hdrp-gtao-depth-compute',
    });
    if (!g0c.ok) return g0c;
    screenGtaoDepthCompute = g0c.value;

    const g1 = regFs(
      HDRP_SCREEN_GTAO_NORMAL_RASTER_WGSL,
      'fs_gtao_normal',
      'r8unorm',
      'standard.hdrp-gtao-normal-raster',
    );
    if (!g1.ok) return g1;
    screenGtaoNormalRaster = g1.value;

    const g1c = assets.registerShaderProgram({
      code: HDRP_SCREEN_GTAO_NORMAL_COMPUTE_WGSL,
      computeEntryPoint: 'cs_gtao_normal',
      layoutFamilyId: 0,
      label: 'standard.hdrp-gtao-normal-compute',
    });
    if (!g1c.ok) return g1c;
    screenGtaoNormalCompute = g1c.value;

    const g2 = regFs(
      HDRP_SCREEN_GTAO_SPATIAL_WGSL,
      'fs_gtao_spatial',
      'r8unorm',
      'standard.hdrp-gtao-spatial',
    );
    if (!g2.ok) return g2;
    screenGtaoSpatial = g2.value;

    const g3 = regFs(
      HDRP_SCREEN_GTAO_TEMPORAL_WGSL,
      'fs_gtao_temporal',
      'r8unorm',
      'standard.hdrp-gtao-temporal',
    );
    if (!g3.ok) return g3;
    screenGtaoTemporal = g3.value;

    const g3sd = regFs(
      HDRP_SCREEN_GTAO_TEMPORAL_SCENE_DATA_WGSL,
      'fs_gtao_temporal_scene_data',
      'r8unorm',
      'standard.hdrp-gtao-temporal-scene-data',
    );
    if (!g3sd.ok) return g3sd;
    screenGtaoTemporalSceneData = g3sd.value;

    const g4 = regFs(
      HDRP_SCREEN_GTAO_RESOLVE_WGSL,
      'fs_gtao_resolve',
      'r8unorm',
      'standard.hdrp-gtao-resolve',
    );
    if (!g4.ok) return g4;
    screenGtaoResolve = g4.value;
  }

  const fCalc = regFs(
    HDRP_SSAO_DEPTH_CALC_WGSL,
    'fs_ssao_calc_depth',
    'rgba8unorm',
    'standard.hdrp-ssao-depth-calc',
  );
  if (!fCalc.ok) return fCalc;

  const fCalcMsaa = regFs(
    HDRP_SSAO_DEPTH_CALC_MSAA_WGSL,
    'fs_ssao_calc_depth',
    'rgba8unorm',
    'standard.hdrp-ssao-depth-calc-msaa',
  );

  const fBlur = regFs(
    HDRP_SSAO_DEPTH_BLUR_WGSL,
    'fs_ssao_blur_depth',
    'r8unorm',
    'standard.hdrp-ssao-depth-blur',
  );
  if (!fBlur.ok) return fBlur;

  const fBlurMsaa = regFs(
    HDRP_SSAO_DEPTH_BLUR_MSAA_WGSL,
    'fs_ssao_blur_depth',
    'r8unorm',
    'standard.hdrp-ssao-depth-blur-msaa',
  );

  const fMod = regFs(
    HDRP_AO_MODULATE_WGSL,
    'fs_ao_modulate',
    hdrFormat,
    'standard.hdrp-ao-modulate',
  );
  if (!fMod.ok) return fMod;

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
    screenSsaoFullNormal,
    screenSsaoSetup,
    screenSsaoSetupCoarse,
    screenSsaoCoarse,
    screenSsaoCoarseUpsample,
    screenSsaoFullNormalUpsample,
    screenGtaoDepthRaster,
    screenGtaoDepthCompute,
    screenGtaoNormalRaster,
    screenGtaoNormalCompute,
    screenGtaoSpatial,
    screenGtaoTemporal,
    screenGtaoTemporalSceneData,
    screenGtaoResolve,
    forwardDepthCalc: fCalc.value,
    forwardDepthCalcMsaa: fCalcMsaa.ok ? fCalcMsaa.value : fCalc.value,
    forwardDepthBlur: fBlur.value,
    forwardDepthBlurMsaa: fBlurMsaa.ok ? fBlurMsaa.value : fBlur.value,
    forwardModulate: fMod.value,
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

function writeScreenAoCameraMatrices(
  out: Float32Array,
  frame: KernelStandardPipelineFrame,
  width: number,
  height: number,
  invProjScratch: Float32Array,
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
    invertProjectionMat4(proj, invProjScratch);
    out.set(invProjScratch, 32);
  } else {
    out.set(IDENTITY_MAT4, 16);
    invertProjectionMat4(undefined, invProjScratch);
    out.set(invProjScratch, 32);
  }
  out[64] = width;
  out[65] = height;
  out[66] = 0;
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
  readonly shaders: KernelHdrpAoShaders;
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
  if (shaders.screenSsaoFullNormal === 0) return ok(undefined);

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

  const writeLevelUniform = (
    frame: KernelStandardPipelineFrame,
    level: number,
    outW: number,
    phase: number,
  ): void => {
    writeScreenAoCameraMatrices(uboF32, frame, w, h, invProjScratch);
    const cfg = frame.deferredAoConfig;
    const intensity = cfg?.intensity ?? 0.5;
    const power = cfg?.power ?? 2.0;
    const fadeDistance = cfg?.fadeDistance ?? 80.0;
    const fadeRadius = cfg?.fadeRadius ?? 50.0;
    const radius = cfg?.radius ?? 2.0;
    const bias = (cfg?.bias ?? 3.0) / 1000.0;
    const permutation = cfg?.qualityPermutation ?? 3;

    uboF32[48] = intensity;
    uboF32[49] = power;
    uboF32[50] = fadeDistance;
    uboF32[51] = fadeRadius;
    uboF32[52] = radius;
    uboF32[53] = 0.0; // screen-space radius by default (SSAO_DEFAULT_RADIUS = 2, radiusInWorldSpace = false)
    uboF32[54] = bias;
    uboF32[55] = permutation;
    uboF32[56] = 0.6; // mipBlend
    uboF32[57] = 1.7; // mipScale
    uboF32[58] = 0.01; // mipThreshold
    uboF32[59] = level;
    uboF32[60] = phase * 2.48;
    uboF32[61] = phase * 7.52;
    uboF32[62] = outW / w;
    uboF32[63] = 0;
  };

  // Use the full 3-level HDRP pyramid matching `9f09ae2490~1` `standard-screen-ssao.ts`
  // when all pyramid shaders are registered and the viewport is large enough.
  const usePyramid =
    shaders.screenSsaoSetup !== 0 &&
    shaders.screenSsaoSetupCoarse !== 0 &&
    shaders.screenSsaoCoarse !== 0 &&
    shaders.screenSsaoCoarseUpsample !== 0 &&
    shaders.screenSsaoFullNormalUpsample !== 0;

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
        writeLevelUniform(frame, 0, w, phase);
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
        pass.drawFullscreen(shaders.screenSsaoFullNormal, bg);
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
      writeLevelUniform(frame, 1, halfW, currentPhase);
      const u = res.writeUniform(uboBytes);
      const b = res.beginBindingSet();
      b.bindUniformSlice(0, u.offset, u.length);
      res.bindTexture(b, 1, depthView);
      res.bindTexture(b, 2, normalPacked);
      setupHalfBg = b.finish();
    },
    encode(pass) {
      if (setupHalfBg === 0) return;
      pass.drawFullscreen(shaders.screenSsaoSetup, setupHalfBg);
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
      writeLevelUniform(frame, 2, quarterW, currentPhase);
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
      writeLevelUniform(frame, 2, quarterW, currentPhase);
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
      writeLevelUniform(frame, 1, halfW, currentPhase);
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
      writeLevelUniform(frame, 0, w, currentPhase);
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
      pass.drawFullscreen(shaders.screenSsaoFullNormalUpsample, fullBg);
    },
  });
}

// ---------------------------------------------------------------------------
// 2. Deferred HDRP Screen GTAO (consuming GBuffer normal + velocity + shared HZB)
// ---------------------------------------------------------------------------

export interface AddKernelDeferredGtaoOptions {
  readonly mainDepth: KernelGraphTextureHandle;
  readonly normalPacked: KernelGraphTextureHandle;
  readonly sceneTemporal?: KernelGraphTextureHandle | undefined;
  readonly destination: KernelGraphTextureHandle;
  readonly hzb: KernelDepthPyramidGraphOutput;
  readonly width: number;
  readonly height: number;
  readonly spatialFilter?: boolean | undefined;
  readonly temporalFilter?: boolean | undefined;
  readonly downsample?: boolean | undefined;
  readonly useNormals?: boolean | undefined;
  readonly useCompute?: boolean | undefined;
  readonly historyPool: TemporalHistoryPool;
  readonly shaders: KernelHdrpAoShaders;
  readonly onHistoryAdvance?: ((frames: number) => void) | undefined;
}

/**
 * Installs Deferred HDRP Screen GTAO (`gtao-calc` -> optional `gtao-spatial` -> `gtao-temporal`
 * -> `gtao-resolve`) onto `KernelRenderGraph`, consuming GBuffer `normalPacked`, `sceneTemporal`,
 * `mainDepth`, and shared `hzb`, with `TemporalHistoryPool` (`'gtao-history-'`).
 */
export function addKernelDeferredGtaoPasses(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  options: AddKernelDeferredGtaoOptions,
): Result<void, KernelError> {
  const { mainDepth, normalPacked, sceneTemporal, destination, hzb, historyPool, shaders } =
    options;
  if (shaders.screenGtaoNormalRaster === 0 || shaders.screenGtaoResolve === 0) {
    return ok(undefined);
  }

  const fullW = Math.max(1, options.width | 0);
  const fullH = Math.max(1, options.height | 0);
  const downsample = options.downsample ?? false;
  const aoW = downsample ? Math.max(1, Math.ceil(fullW / 2)) : fullW;
  const aoH = downsample ? Math.max(1, Math.ceil(fullH / 2)) : fullH;
  const useSpatial = options.spatialFilter !== false;
  const useTemporal = options.temporalFilter !== false;
  const useNormals = options.useNormals !== false;
  const computeShader = useNormals
    ? shaders.screenGtaoNormalCompute
    : shaders.screenGtaoDepthCompute;
  const rasterShader = useNormals ? shaders.screenGtaoNormalRaster : shaders.screenGtaoDepthRaster;
  const useCompute = options.useCompute === true && computeShader !== 0;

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
  const reprojUboF32 = new Float32Array(SCREEN_AO_UNIFORM_BYTES / 4);
  const reprojUboBytes = new Uint8Array(reprojUboF32.buffer);
  const invProjScratch = new Float32Array(16);
  const invViewScratch = new Float32Array(16);
  const prevVp = new Float32Array(16);
  const currVp = new Float32Array(16);
  const reprojMat = new Float32Array(16);
  const prevJitter = new Float32Array(2);
  let historyFrames = 0;

  let historySlot: TemporalHistorySlot | undefined;
  let historyReadHandle: KernelGraphTextureHandle | undefined;
  let historyWriteHandle: KernelGraphTextureHandle | undefined;

  if (useTemporal) {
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
    historyReadHandle = rRes.value;

    const wRes = builder.importTexture(
      'gtao-history-write',
      { format: 'r8unorm', width: aoW, height: aoH },
      () => resolveSlot()?.write ?? (0 as TextureOrTempId),
    );
    if (!wRes.ok) return wRes;
    historyWriteHandle = wRes.value;
  }

  // Pass 1: `gtao-calc` (fragment -> r8unorm) or `gtao-calc-compute` (compute -> rgba8unorm storage)
  const writeCalcUniforms = (frame: KernelStandardPipelineFrame) => {
    writeScreenAoCameraMatrices(paramsUboF32, frame, fullW, fullH, invProjScratch);
    const cfg = frame.deferredAoConfig;
    const perm = Math.max(0, Math.min(4, cfg?.qualityPermutation ?? 3));
    const phase = useTemporal && historyFrames > 0 ? historyFrames : 0;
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
  };
  let calcBg: BindingSetId = 0 as BindingSetId;
  const calcReads = useNormals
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
          if (useNormals) {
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
          pass.dispatch(computeShader, calcBg, 0, 0, Math.ceil(aoW / 8), Math.ceil(aoH / 8), 1);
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
          if (useNormals) {
            res.bindTexture(b, 2, normalPacked);
            res.bindTexture(b, 3, hzb.pyramidView);
          } else {
            res.bindTexture(b, 2, hzb.pyramidView);
          }
          calcBg = b.finish();
        },
        encode(pass) {
          if (calcBg === 0) return;
          pass.drawFullscreen(rasterShader, calcBg);
        },
      });
  if (!calcPass.ok) return calcPass;

  // Pass 2: optional `gtao-spatial` (5x5 / 3x3 depth-plane bilateral filter)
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

  // Pass 3: `gtao-temporal` (reprojects previous history using GBuffer sceneTemporal or camera motion)
  if (useTemporal && historyReadHandle !== undefined && historyWriteHandle !== undefined) {
    const temporalInputAo = currentAo;
    const useSceneData = sceneTemporal !== undefined;
    const temporalShader = useSceneData
      ? shaders.screenGtaoTemporalSceneData
      : shaders.screenGtaoTemporal;
    const tempReads = [depthView, temporalInputAo, historyReadHandle];
    if (sceneTemporal !== undefined) tempReads.push(sceneTemporal);
    let temporalBg: BindingSetId = 0 as BindingSetId;
    const tempPass = builder.addRasterPass('gtao-temporal', {
      when: (frame) => !frame.compositeOnly,
      reads: tempReads,
      colorAttachments: [
        {
          target: historyWriteHandle,
          loadOp: 'clear',
          storeOp: 'store',
          clearColor: [1, 1, 1, 1],
        },
      ],
      prepare(frame, res) {
        reprojUboF32.set(paramsUboF32);
        const histValid = historyFrames > 0 && historySlot?.historyValid === true;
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
        res.bindTexture(b, 3, historyReadHandle);
        if (sceneTemporal !== undefined) {
          res.bindTexture(b, 4, sceneTemporal);
        }
        temporalBg = b.finish();

        prevVp.set(currVp);
        prevJitter[0] = currJitterU;
        prevJitter[1] = currJitterV;
        historyFrames = histValid ? historyFrames + 1 : 1;
        options.onHistoryAdvance?.(historyFrames);
      },
      encode(pass) {
        if (temporalBg === 0) return;
        pass.drawFullscreen(temporalShader, temporalBg);
      },
    });
    if (!tempPass.ok) return tempPass;
    currentAo = historyWriteHandle;
  }

  // Pass 4: `gtao-resolve` (4-tap bilinear min-resolve into full-res `destination`)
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
// 3. Forward HDRP SSAO (UE #3498 half-res rgba8unorm normal+vis -> r8unorm blur -> modulate)
//    Runs at the opaque ambient stage (BEFORE transparents/water/fog/DoF!).
// ---------------------------------------------------------------------------

export interface AddKernelForwardSsaoOptions {
  readonly targets: MutableKernelPipelineTargets;
  readonly mainDepth: KernelGraphTextureHandle;
  readonly hdrFormat: GPUTextureFormat;
  readonly isMsaaDepth: boolean;
  readonly shaders: KernelHdrpAoShaders;
}

/**
 * Installs Forward HDRP SSAO right after opaque geometry (BEFORE transparents/fog/DoF):
 *   1. `ssao-calc` (half-res `rgba8unorm`: R=visibility, GB=octahedral world normal per `#3498`,
 *      exact `#5763` half-texel-center depth reconstruction)
 *   2. `ssao-blur` (half-res `r8unorm` 5x5 depth-plane bilateral filter)
 *   3. `ssao-modulate` (applies `r8unorm` AO onto opaque `targets.currentColor`)
 */
export function addKernelForwardSsaoPasses(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  options: AddKernelForwardSsaoOptions,
): Result<void, KernelError> {
  const { targets, mainDepth, hdrFormat, isMsaaDepth, shaders } = options;
  const rawRes = builder.createTexture('standard-ssao-raw', {
    format: 'rgba8unorm',
    scale: 0.5,
  });
  if (!rawRes.ok) return rawRes;

  const blurRes = builder.createTexture('standard-ssao-blur', {
    format: 'r8unorm',
    scale: 0.5,
  });
  if (!blurRes.ok) return blurRes;

  const aoOut = builder.createTexture('standard-hdr-ao', {
    format: hdrFormat,
    colorDomain: COLOR_DOMAIN_LINEAR_HDR,
  });
  if (!aoOut.ok) return aoOut;

  const hdrIn = targets.currentColor;
  const depthView = builder.view(mainDepth, { aspect: 'depth-only' });

  const ssaoUboF32 = new Float32Array(SSAO_UNIFORM_BYTES / 4);
  const ssaoUboBytes = new Uint8Array(ssaoUboF32.buffer);
  const invProjScratch = new Float32Array(16);

  let calcBg: BindingSetId = 0 as BindingSetId;
  const calcPass = builder.addRasterPass('standard-ssao-calc', {
    when: (frame) => !frame.compositeOnly,
    reads: [depthView],
    colorAttachments: [
      { target: rawRes.value, loadOp: 'clear', storeOp: 'store', clearColor: [1, 0.5, 0.5, 1] },
    ],
    prepare(frame, res) {
      const view = frame.camera.view;
      if (view !== undefined && view.length >= 16) {
        ssaoUboF32.set(view.subarray(0, 16), 0);
      } else {
        ssaoUboF32.set(IDENTITY_MAT4, 0);
      }
      const proj = frame.camera.proj;
      if (proj !== undefined && proj.length >= 16) {
        ssaoUboF32.set(proj.subarray(0, 16), 16);
        invertProjectionMat4(proj, invProjScratch);
        ssaoUboF32.set(invProjScratch, 32);
      } else {
        ssaoUboF32.set(IDENTITY_MAT4, 16);
        invertProjectionMat4(undefined, invProjScratch);
        ssaoUboF32.set(invProjScratch, 32);
      }
      const cfg = frame.forwardAoConfig;
      ssaoUboF32[48] = cfg?.intensity ?? 0.5;
      ssaoUboF32[49] = cfg?.radius ?? 0.5;
      ssaoUboF32[50] = cfg?.bias ?? 0.025;
      ssaoUboF32[51] = cfg?.sampleCount ?? 16;
      ssaoUboF32[52] = cfg?.method === 'gtao' ? 1.0 : 0.0;
      ssaoUboF32[53] = cfg?.thickness ?? 0.5;
      ssaoUboF32[54] = 1.0; // distanceExponent
      ssaoUboF32[55] = 1.0; // distanceFallOff

      const uSsao = res.writeUniform(ssaoUboBytes);
      const uKernel = res.writeUniform(shaders.kernelBytes);
      const b = res.beginBindingSet();
      b.bindUniformSlice(0, uSsao.offset, uSsao.length);
      b.bindUniformSlice(1, uKernel.offset, uKernel.length);
      b.bindTexture(2, shaders.noiseTexture);
      b.bindSampler(3, shaders.noiseSampler);
      res.bindTexture(b, 4, depthView);
      calcBg = b.finish();
    },
    encode(pass) {
      if (calcBg === 0) return;
      pass.drawFullscreen(
        isMsaaDepth ? shaders.forwardDepthCalcMsaa : shaders.forwardDepthCalc,
        calcBg,
      );
    },
  });
  if (!calcPass.ok) return calcPass;

  let blurBg: BindingSetId = 0 as BindingSetId;
  const blurPass = builder.addRasterPass('standard-ssao-blur', {
    when: (frame) => !frame.compositeOnly,
    reads: [depthView, rawRes.value],
    colorAttachments: [
      { target: blurRes.value, loadOp: 'clear', storeOp: 'store', clearColor: [1, 1, 1, 1] },
    ],
    prepare(_frame, res) {
      const uSsao = res.writeUniform(ssaoUboBytes);
      const b = res.beginBindingSet();
      b.bindUniformSlice(0, uSsao.offset, uSsao.length);
      res.bindTexture(b, 1, depthView);
      res.bindTexture(b, 2, rawRes.value);
      blurBg = b.finish();
    },
    encode(pass) {
      if (blurBg === 0) return;
      pass.drawFullscreen(
        isMsaaDepth ? shaders.forwardDepthBlurMsaa : shaders.forwardDepthBlur,
        blurBg,
      );
    },
  });
  if (!blurPass.ok) return blurPass;

  let modBg: BindingSetId = 0 as BindingSetId;
  const modPass = builder.addRasterPass('standard-ssao', {
    when: (frame) => !frame.compositeOnly,
    reads: [hdrIn, blurRes.value],
    colorAttachments: [
      { target: aoOut.value, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 1] },
    ],
    prepare(frame, res) {
      const b = res.beginBindingSet();
      res.bindTexture(b, 0, hdrIn);
      res.bindTexture(b, 1, blurRes.value);
      b.bindSampler(2, frame.postSampler);
      modBg = b.finish();
    },
    encode(pass) {
      if (modBg === 0) return;
      pass.drawFullscreen(shaders.forwardModulate, modBg);
    },
  });
  if (!modPass.ok) return modPass;

  targets.setCurrentColor(aoOut.value);
  return ok(undefined);
}
