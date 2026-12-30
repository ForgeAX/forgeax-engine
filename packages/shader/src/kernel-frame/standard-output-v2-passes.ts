// Wave C Single-Authority `standard-output-v2` (#5410) Pass Routing,
// Shared `post-scene-color-half` Pyramid Resolution (§2.2), and Quality-Tiered Karis Bloom.
// Deletes separate `standard-bloom-composite` (* 3.0), unconditional `standard-present-copy`,
// dead `standard-ldr-color`, and `_AE_TEX` shader permutations.

import {
  STANDARD_OUTPUT_V2_DITHER_POLICY,
  STANDARD_OUTPUT_V2_ENTRY_POINTS,
  STANDARD_OUTPUT_V2_GAMUT,
  type StandardOutputV2EntryPoint,
} from '../embedded-wgsl.js';
import { TONEMAP_SHADER_MODE } from '../tonemap.js';
import {
  type BloomBlurUboBank,
  bloomDownsamplePassName,
  bloomUpsamplePassName,
  deriveBloomLevelDimensions,
  gaussianBloomKernel,
  packBloomPrefilterUniform,
  resolveBloomQualityLevel,
  updateBloomBlurParams,
} from './bloom-kernels.js';
import type {
  KernelGraphBufferHandle,
  KernelGraphTextureHandle,
  KernelRenderFeature,
  KernelRenderFeatureStage,
  KernelRenderGraphBuilderLike,
  MutableKernelPipelineTargets,
} from './kernel-interfaces.js';
import {
  COLOR_DOMAIN_DISPLAY_ENCODED,
  COLOR_DOMAIN_LINEAR_HDR,
  COLOR_DOMAIN_LINEAR_LDR,
} from './kernel-interfaces.js';
import type { BindingSetId, BufferId, ShaderProgramId, TextureId } from './kernel-primitives.js';
import { type KernelError, ok, type Result } from './kernel-primitives.js';
import {
  addBarrelDistortionPass,
  addLinearFxaaPass,
  addPostSceneColorHalfPass,
  addTonemapGlarePass,
  resolveLensFlareConsumer,
} from './lens-post.js';
import { resolveRenderScaledExtent } from './math.js';
import {
  isUnorm8DisplayFormat,
  packStandardOutputV2Params,
  planStandardOutputV2Route,
  resolveOutputPremultipliedAlpha,
  resolvePostSceneColorHalfSource,
  STANDARD_OUTPUT_V2_UBO_FLOATS,
  type StandardOutputV2ParamsScratch,
  type StandardOutputV2RoutePlan,
} from './output-effects.js';
import {
  addPresentBlitPass,
  type KernelStandardGraphTopology,
  type StandardGraphTargets,
} from './standard-graph-passes.js';
import { isActiveLensFlareInput } from './standard-renderer-helpers.js';
import type { KernelStandardPipelineFrame } from './types.js';

const NEUTRAL_V2_CANDIDATE_BYTES = new Uint8Array(new Float32Array([1, 0, 0.18, 0]).buffer);

import { POST_SCENE_COLOR_HALF_EXTRA_KEY } from './hzb-ssr.js';

export { POST_SCENE_COLOR_HALF_EXTRA_KEY };

const POST_SCENE_COLOR_HALF_EXTRA_SLOT = POST_SCENE_COLOR_HALF_EXTRA_KEY;

const AUTO_EXPOSURE_CANDIDATE_BUFFER_SLOT = 'auto-exposure-candidate' as const;

export { AUTO_EXPOSURE_CANDIDATE_BUFFER_SLOT as AUTO_EXPOSURE_CANDIDATE_BUFFER_KEY };
export const STANDARD_LDR_LINEAR_TARGET = 'standard-ldr-linear' as const;
export const STANDARD_GRADE_OUTPUT_TARGET = 'standard-grade-output' as const;
const STANDARD_GRADE_STAGE_LABEL = 'standard-grade' as const;

export { STANDARD_GRADE_STAGE_LABEL as STANDARD_GRADE_PASS_NAME };

const STANDARD_ENCODE_STAGE_LABEL = 'standard-encode' as const;

export { STANDARD_ENCODE_STAGE_LABEL as STANDARD_ENCODE_PASS_NAME };

const STANDARD_FINAL_STAGE_LABEL = 'standard-final' as const;

export { STANDARD_FINAL_STAGE_LABEL as STANDARD_FINAL_PASS_NAME };

interface AutoExposureCandidateBinding {
  readonly bufferHandle: KernelGraphBufferHandle | undefined;
  readonly resolveBufferId: (() => BufferId) | undefined;
}

export function resolveV2AutoExposureCandidate(
  targets: MutableKernelPipelineTargets,
): AutoExposureCandidateBinding {
  const bufferHandle = targets.extraBuffers[AUTO_EXPOSURE_CANDIDATE_BUFFER_SLOT];
  const resolveBufferId = targets.extraBufferResolvers[AUTO_EXPOSURE_CANDIDATE_BUFFER_SLOT];
  return { bufferHandle, resolveBufferId };
}

function hasNamedFeature(
  features: readonly KernelRenderFeature<KernelStandardPipelineFrame>[],
  predicate: (name: string, stage: KernelRenderFeatureStage) => boolean,
): boolean {
  for (let i = 0; i < features.length; i++) {
    const f = features[i];
    if (f !== undefined && f.enabled !== false && predicate(f.name, f.stage)) return true;
  }
  return false;
}

function resolveAutoExposureHalfRes(
  features: readonly KernelRenderFeature<KernelStandardPipelineFrame>[],
): boolean | undefined {
  let sawExplicitFalse = false;
  for (let i = 0; i < features.length; i++) {
    const f = features[i];
    if (f === undefined || f.enabled === false || !f.name.includes('auto-exposure')) continue;
    const half = (f as { readonly autoExposureHalfRes?: boolean }).autoExposureHalfRes;
    if (half === true) return true;
    if (half === false) sawExplicitFalse = true;
  }
  return sawExplicitFalse ? false : undefined;
}

/**
 * Authoritative §2.2 shared `post-scene-color-half` resolution & emission:
 *   1. Reuse TemporalUpscaler fused half (`temporal-upscaler-half-color`) when available & unmutated.
 *   2. Reuse SSR half (`ssr-half-color`) when available & dimensions match.
 *   3. Emit ONE shared `post-scene-color-half` raster pass (`POST_SCENE_COLOR_HALF_WGSL`).
 */
export function ensureSharedPostSceneColorHalf(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  topology: KernelStandardGraphTopology,
  features: readonly KernelRenderFeature<KernelStandardPipelineFrame>[],
  targets: MutableKernelPipelineTargets,
): Result<KernelGraphTextureHandle | undefined, KernelError> {
  const existing = targets.extras[POST_SCENE_COLOR_HALF_EXTRA_SLOT];
  if (existing !== undefined) return ok(existing);

  const outW = Math.max(1, topology.surfaceWidth ?? 1);
  const outH = Math.max(1, topology.surfaceHeight ?? 1);
  const temporalUpscalerHalf = targets.extras['temporal-upscaler-half-color'];
  const ssrHalf = targets.extras['ssr-half-color'];
  const autoExposureEnabled = hasNamedFeature(features, (n) => n.includes('auto-exposure'));
  const autoExposureHalfRes = resolveAutoExposureHalfRes(features);
  const temporalUpscalerActive = hasNamedFeature(
    features,
    (n) => n.includes('temporalUpscaler') || n.includes('temporal-upscaler'),
  );
  const taaActive = hasNamedFeature(features, (n) => n.includes('taa'));
  const cameraPostActive = hasNamedFeature(
    features,
    (n, s) => s === 'before-post' && n.includes('camera-post'),
  );
  const resolution = resolvePostSceneColorHalfSource({
    outputWidth: outW,
    outputHeight: outH,
    autoExposureEnabled,
    autoExposureHalfRes,
    bloomEnabled: topology.bloomEnabled || topology.localExposure !== undefined,
    lensFlareEnabled: topology.hasLensFlare === true,
    temporalUpscalerActive,
    temporalUpscalerUsingCompute: temporalUpscalerHalf !== undefined,
    taaActive,
    motionBlurActive: topology.hasMotionBlur === true,
    cameraPostEffectsActive: cameraPostActive,
    ssrHalfAvailable: ssrHalf !== undefined,
  });

  if (!resolution.needsPostHalf) return ok(undefined);
  if (resolution.emitTemporalUpscalerHalfOutput && temporalUpscalerHalf !== undefined) {
    targets.setExtra(POST_SCENE_COLOR_HALF_EXTRA_SLOT, temporalUpscalerHalf);
    return ok(temporalUpscalerHalf);
  }
  if (resolution.reuseSsrHalf && ssrHalf !== undefined) {
    targets.setExtra(POST_SCENE_COLOR_HALF_EXTRA_SLOT, ssrHalf);
    return ok(ssrHalf);
  }
  const halfFormat: GPUTextureFormat =
    topology.hdrFormat === 'rg11b10ufloat' ? 'rgba16float' : topology.hdrFormat;
  return addPostSceneColorHalfPass(
    builder,
    targets.currentColor,
    halfFormat,
    outW,
    outH,
    POST_SCENE_COLOR_HALF_EXTRA_SLOT,
    targets,
  );
}

function resolveBloomHalfSeed(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  _topology: KernelStandardGraphTopology,
  targets: MutableKernelPipelineTargets,
  postHalfColor: KernelGraphTextureHandle | undefined,
  downsampleFormat: GPUTextureFormat,
  surfW: number,
  surfH: number,
): Result<KernelGraphTextureHandle, KernelError> {
  if (postHalfColor !== undefined) return ok(postHalfColor);
  return addPostSceneColorHalfPass(
    builder,
    targets.currentColor,
    downsampleFormat,
    surfW,
    surfH,
    'post-scene-color-half-bloom',
  );
}

function addBloomPrefilterPass(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  seed: KernelGraphTextureHandle,
  format: GPUTextureFormat,
  dim: { readonly width: number; readonly height: number },
): Result<KernelGraphTextureHandle, KernelError> {
  const dstRes = builder.createTexture('bloom-prefilter', {
    format,
    width: dim.width,
    height: dim.height,
    colorDomain: COLOR_DOMAIN_LINEAR_HDR,
  });
  if (!dstRes.ok) return dstRes;
  let preBg = 0;
  const prePass = builder.addRasterPass('bloom-prefilter', {
    when: (frame) => !frame.compositeOnly,
    reads: [seed],
    colorAttachments: [
      { target: dstRes.value, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 1] },
    ],
    prepare(frame, res) {
      const u = res.writeUniform(frame.bloomPrefilterUboBytes ?? frame.bloomUboBytes);
      const b = res.beginBindingSet();
      res.bindTexture(b, 0, seed);
      b.bindSampler(1, frame.postSampler);
      b.bindUniformSlice(2, u.offset, u.length);
      preBg = b.finish();
    },
    encode(pass, frame) {
      const shader = frame.shaders.bloomPrefilter || frame.shaders.bloomExtractH;
      if (preBg !== 0 && shader !== 0) pass.drawFullscreen(shader, preBg as BindingSetId);
    },
  });
  return prePass.ok ? dstRes : prePass;
}

function addBloomComputeDownsamplePass(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  seed: KernelGraphTextureHandle,
  outputs: readonly KernelGraphTextureHandle[],
  quarterWidth: number,
  quarterHeight: number,
  quality: 3 | 4 | 5,
): Result<void, KernelError> {
  const dispatchX = Math.max(1, Math.ceil(quarterWidth / 8));
  const dispatchY = Math.max(1, Math.ceil(quarterHeight / 8));
  let downBg: BindingSetId | 0 = 0;
  return builder.addComputePass('bloom-downsample', {
    when: (frame) => !frame.compositeOnly,
    textureReads: [seed],
    textureWrites: outputs,
    prepare(frame, res) {
      const shader =
        frame.getBloomDownsampleComputeShader?.(quality) ??
        (quality === 5 ? frame.shaders.bloomDownsample4 : 0);
      if (shader === 0) {
        downBg = 0;
        return;
      }
      const b = res.beginBindingSet();
      res.bindTexture(b, 0, seed);
      for (let i = 0; i < outputs.length; i++) {
        res.bindTexture(b, i + 1, outputs[i] as KernelGraphTextureHandle);
      }
      downBg = b.finish();
    },
    encode(pass, frame) {
      const shader =
        frame.getBloomDownsampleComputeShader?.(quality) ??
        (quality === 5 ? frame.shaders.bloomDownsample4 : 0);
      if (downBg === 0 || shader === 0) return;
      pass.dispatch(shader, downBg, 0, 0, dispatchX, dispatchY, 1);
    },
  });
}

function addBloomRasterDownsamplePasses(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  downMips: readonly KernelGraphTextureHandle[],
  highQuality: boolean,
): Result<void, KernelError> {
  for (let i = 1; i < downMips.length; i++) {
    const prev = downMips[i - 1] as KernelGraphTextureHandle;
    const dst = downMips[i] as KernelGraphTextureHandle;
    let downBg = 0;
    let useGroup1Downsample = false;
    const downPass = builder.addRasterPass(bloomDownsamplePassName(i), {
      when: (frame) => !frame.compositeOnly,
      reads: [prev],
      colorAttachments: [
        { target: dst, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 1] },
      ],
      prepare(frame, res) {
        useGroup1Downsample =
          !highQuality &&
          Boolean(frame.lensPost?.halfSceneShader || frame.shaders.bloomDownsampleRaster);
        const b = res.beginBindingSet();
        res.bindTexture(b, 0, prev);
        if (!useGroup1Downsample) {
          b.bindSampler(1, frame.postSampler);
        }
        downBg = b.finish();
      },
      encode(pass, frame) {
        if (downBg === 0) return;
        if (highQuality) {
          const shader = frame.shaders.bloomDownsampleHigh;
          if (shader) pass.drawFullscreen(shader, downBg as BindingSetId);
          return;
        }
        if (useGroup1Downsample) {
          const downShader =
            frame.lensPost?.halfSceneShader || frame.shaders.bloomDownsampleRaster || 0;
          if (downShader === 0) return;
          pass.setShaderPipeline(downShader, 0, 1, 0);
          pass.setBindGroup(1, downBg as BindingSetId);
          pass.draw(3, 1, 0, 0);
          return;
        }
        if (frame.shaders.presentBlitHdr !== 0) {
          pass.drawFullscreen(frame.shaders.presentBlitHdr, downBg as BindingSetId);
        }
      },
    });
    if (!downPass.ok) return downPass;
  }
  return ok(undefined);
}

function addBloomBlurLevelPasses(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  idx: number,
  dim: { readonly width: number; readonly height: number },
  bloomFormat: GPUTextureFormat,
  srcMip: KernelGraphTextureHandle,
  prevCoarser: KernelGraphTextureHandle | undefined,
  tier: KernelStandardGraphTopology['bloomGaussianTier'],
): Result<KernelGraphTextureHandle, KernelError> {
  const gaussian = tier === undefined ? undefined : gaussianBloomKernel(dim.width, idx, tier);
  const horizRes = builder.createTexture(`bloom-horizontal-${idx}`, {
    format: bloomFormat,
    width: gaussian?.horizontalWidth ?? dim.width,
    height: dim.height,
    colorDomain: COLOR_DOMAIN_LINEAR_HDR,
  });
  if (!horizRes.ok) return horizRes;
  const vertRes = builder.createTexture(`bloom-vertical-${idx}`, {
    format: bloomFormat,
    width: dim.width,
    height: dim.height,
    colorDomain: COLOR_DOMAIN_LINEAR_HDR,
  });
  if (!vertRes.ok) return vertRes;

  let hBg = 0;
  const hPass = builder.addRasterPass(`bloom-horizontal-${idx}`, {
    when: (frame) => !frame.compositeOnly,
    reads: [srcMip],
    colorAttachments: [
      { target: horizRes.value, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 1] },
    ],
    prepare(frame, res) {
      const uBytes =
        gaussian?.horizontal ??
        frame.bloomBlurHorizUboBytes?.[idx] ??
        frame.bloomBlurUboBytes[idx * 2];
      const u = res.writeUniform(uBytes ?? frame.bloomUboBytes);
      const b = res.beginBindingSet();
      res.bindTexture(b, 0, srcMip);
      b.bindSampler(1, frame.postSampler);
      b.bindUniformSlice(gaussian ? 4 : 2, u.offset, u.length);
      hBg = b.finish();
    },
    encode(pass, frame) {
      const shader = gaussian
        ? frame.shaders.bloomGaussianH
        : frame.shaders.bloomBlurH || frame.shaders.bloomExtractH;
      if (hBg !== 0 && shader) pass.drawFullscreen(shader, hBg as BindingSetId);
    },
  });
  if (!hPass.ok) return hPass;

  let vBg = 0;
  const vReads = prevCoarser !== undefined ? [horizRes.value, prevCoarser] : [horizRes.value];
  const vPass = builder.addRasterPass(bloomUpsamplePassName(idx), {
    when: (frame) => !frame.compositeOnly,
    reads: vReads,
    colorAttachments: [
      { target: vertRes.value, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 1] },
    ],
    prepare(frame, res) {
      gaussian?.setIntensity(frame.camera.bloom?.intensity ?? 0);
      const uBytes =
        gaussian?.vertical ??
        frame.bloomBlurVertUboBytes?.[idx] ??
        frame.bloomBlurUboBytes[idx * 2 + 1];
      const u = res.writeUniform(uBytes ?? frame.bloomUboBytes);
      const b = res.beginBindingSet();
      res.bindTexture(b, 0, horizRes.value);
      res.bindTexture(b, 1, prevCoarser ?? horizRes.value);
      b.bindSampler(2, frame.postSampler);
      b.bindUniformSlice(gaussian ? 4 : 3, u.offset, u.length);
      vBg = b.finish();
    },
    encode(pass, frame) {
      const shader = gaussian ? frame.shaders.bloomGaussianV : frame.shaders.bloomBlurV;
      if (vBg !== 0 && shader) {
        pass.drawFullscreen(shader, vBg as BindingSetId);
      }
    },
  });
  return vPass.ok ? vertRes : vPass;
}

function canComputeBloomDownsample(
  topology: KernelStandardGraphTopology,
  downsampleFormat: GPUTextureFormat,
): boolean {
  const supportsCompute = topology.supportsCompute ?? topology.supportsScene4Bgl;
  return (
    topology.bloomGaussianTier === undefined &&
    supportsCompute &&
    topology.supportsStorageTexture !== false &&
    downsampleFormat === 'rgba16float'
  );
}

/**
 * Quality-tiered Bloom pyramid (`[bloom-prefilter]` -> `bloom-downsample` / `bloom-downsample-1..N-1`
 * -> `bloom-horizontal-(N-1)..0` + `bloom-vertical-(N-1)..0`), consuming shared `post-scene-color-half`
 * directly when `bloomPrefilter === false` and returning the top mip directly to `standard-grade`.
 */
export function addStandardBloomV2Passes(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  topology: KernelStandardGraphTopology,
  targets: MutableKernelPipelineTargets,
  postHalfColor: KernelGraphTextureHandle | undefined,
): Result<KernelGraphTextureHandle, KernelError> {
  const surfW = Math.max(1, topology.surfaceWidth ?? 1);
  const surfH = Math.max(1, topology.surfaceHeight ?? 1);
  const gaussian = topology.bloomGaussianTier;
  const bloomFormat = topology.bloomFormat ?? topology.hdrFormat;
  const downsampleFormat: GPUTextureFormat =
    gaussian !== undefined
      ? bloomFormat
      : topology.hdrFormat === 'rg11b10ufloat'
        ? 'rgba16float'
        : topology.hdrFormat;
  const quality = resolveBloomQualityLevel(topology.bloomQuality);
  const dims = deriveBloomLevelDimensions(surfW, surfH, quality, gaussian);
  const levelCount = dims.length;

  const seedRes = resolveBloomHalfSeed(
    builder,
    topology,
    targets,
    postHalfColor,
    downsampleFormat,
    surfW,
    surfH,
  );
  if (!seedRes.ok) return seedRes;

  const d0Dim = dims[0] as { readonly width: number; readonly height: number };
  const d0Res =
    topology.bloomPrefilter !== false
      ? addBloomPrefilterPass(builder, seedRes.value, bloomFormat, d0Dim)
      : seedRes;
  if (!d0Res.ok) return d0Res;

  const downMips: KernelGraphTextureHandle[] = [d0Res.value];
  const downOutputs: KernelGraphTextureHandle[] = [];
  for (let i = 1; i < levelCount; i++) {
    const d = dims[i] as { readonly width: number; readonly height: number };
    const res = builder.createTexture(bloomDownsamplePassName(i), {
      format: downsampleFormat,
      width: d.width,
      height: d.height,
      colorDomain: COLOR_DOMAIN_LINEAR_HDR,
    });
    if (!res.ok) return res;
    downMips.push(res.value);
    downOutputs.push(res.value);
  }

  const useComputeDownsample = canComputeBloomDownsample(topology, downsampleFormat);
  const quarter = dims[1];
  const downRes =
    useComputeDownsample && quarter !== undefined
      ? addBloomComputeDownsamplePass(
          builder,
          d0Res.value,
          downOutputs,
          quarter.width,
          quarter.height,
          quality,
        )
      : addBloomRasterDownsamplePasses(builder, downMips, gaussian !== undefined);
  if (!downRes.ok) return downRes;

  let coarser: KernelGraphTextureHandle | undefined;
  //Q4 filters levels 6..2, Q5 filters levels 6..1.
  const finest = gaussian !== undefined && gaussian < 2 ? 1 : 0;
  for (let level = levelCount - 1; level >= finest; level--) {
    const d = dims[level] as { readonly width: number; readonly height: number };
    const srcMip = downMips[level] as KernelGraphTextureHandle;
    const blurRes = addBloomBlurLevelPasses(
      builder,
      level,
      d,
      bloomFormat,
      srcMip,
      coarser,
      gaussian,
    );
    if (!blurRes.ok) return blurRes;
    coarser = blurRes.value;
  }

  const topBloom = coarser ?? d0Res.value;
  targets.setExtra('bloom-result', topBloom);
  return ok(topBloom);
}

interface V2PassDescriptor {
  readonly outputContract: KernelStandardGraphTopology['outputContract'];
  readonly passName: string;
  readonly entryPoint: StandardOutputV2EntryPoint;
  readonly source: KernelGraphTextureHandle;
  readonly destination: KernelGraphTextureHandle;
  readonly secondaryImage?: KernelGraphTextureHandle | undefined;
  readonly bindCandidateUbo: boolean;
  readonly bindColorLut: boolean;
  readonly preserveOutsidePixels: boolean;
  readonly uboKind: 'grade' | 'encode' | 'final';
  readonly route: StandardOutputV2RoutePlan;
  readonly ae: AutoExposureCandidateBinding;
}

interface V2PassPolicyWords {
  readonly linearGrade: 0 | 1;
  readonly ditherPolicy: 0 | 1 | 2;
  readonly finishInGrade: 0 | 1;
}

function resolveV2PassPolicyWords(
  route: StandardOutputV2RoutePlan,
  uboKind: 'grade' | 'encode' | 'final',
): V2PassPolicyWords {
  if (uboKind === 'grade') {
    return {
      linearGrade: route.linearGrade ? 1 : 0,
      ditherPolicy: route.ditherPolicy,
      finishInGrade: !route.needsLinearLdrSeam && route.finishInGrade ? 1 : 0,
    };
  }
  if (uboKind === 'encode') {
    return {
      linearGrade: 0,
      ditherPolicy: route.ditherPolicy,
      finishInGrade: route.usesFxaa ? 0 : 1,
    };
  }
  return {
    linearGrade: 0,
    ditherPolicy: route.ditherPolicy,
    finishInGrade: 1,
  };
}

function stampV2PassUniformBytes(
  srcUbo: Uint8Array,
  dstBytes: Uint8Array,
  dstU32: Uint32Array,
  policy: V2PassPolicyWords,
): void {
  if (srcUbo.byteLength === dstBytes.byteLength) {
    dstBytes.set(srcUbo);
  } else {
    dstBytes.fill(0);
    const copyLen = Math.min(srcUbo.byteLength, dstBytes.byteLength);
    for (let i = 0; i < copyLen; i++) {
      dstBytes[i] = srcUbo[i] ?? 0;
    }
  }
  // StandardOutputV2Params.policy (`vec4<u32>` at byte 144, words 36..39):
  // x (36) = outputGamut (preserved from frame UBO), y (37) = linearGrade,
  // z (38) = ditherPolicy, w (39) = finishInGrade.
  dstU32[37] = policy.linearGrade;
  dstU32[38] = policy.ditherPolicy;
  dstU32[39] = policy.finishInGrade;
}

function hasIdentityWhiteBalance(f32: Float32Array): boolean {
  return (
    f32[4] === 1 &&
    f32[5] === 0 &&
    f32[6] === 0 &&
    f32[8] === 0 &&
    f32[9] === 1 &&
    f32[10] === 0 &&
    f32[12] === 0 &&
    f32[13] === 0 &&
    f32[14] === 1
  );
}

// Test exactly the pass bytes that feed fs_grade, including the stamped encode policy.
export function selectSrgbGrade(
  f32: Float32Array,
  u32: Uint32Array,
): StandardOutputV2EntryPoint | undefined {
  const neutral =
    u32[36] === STANDARD_OUTPUT_V2_GAMUT.srgb &&
    u32[37] === 0 &&
    f32[16] === 0 &&
    f32[17] === 0 &&
    f32[23] === 0 &&
    f32[24] === 0 &&
    f32[31] === 0 &&
    hasIdentityWhiteBalance(f32);
  if (!neutral) return undefined;
  if (u32[38] === STANDARD_OUTPUT_V2_DITHER_POLICY.atEncoding) {
    return STANDARD_OUTPUT_V2_ENTRY_POINTS.gradeSrgb;
  }
  // Only Filmic's fused UNORM8 store has a positive quantization step.
  if (
    u32[38] === STANDARD_OUTPUT_V2_DITHER_POLICY.atFinish &&
    (f32[22] ?? 0) > 0 &&
    f32[32] === 0
  ) {
    return STANDARD_OUTPUT_V2_ENTRY_POINTS.gradeSrgbFilmic;
  }
  return undefined;
}

function resolveV2ShaderId(
  frame: KernelStandardPipelineFrame,
  entryPoint: StandardOutputV2EntryPoint,
  destFormat: GPUTextureFormat,
  packedToneMode: number | undefined,
  srgbGrade: StandardOutputV2EntryPoint | undefined,
): ShaderProgramId {
  if (frame.getStandardOutputV2Shader !== undefined) {
    if (srgbGrade) {
      const specialized = frame.getStandardOutputV2Shader(srgbGrade, destFormat, packedToneMode);
      if (specialized) return specialized;
    }
    const id = frame.getStandardOutputV2Shader(entryPoint, destFormat, packedToneMode);
    if (id !== 0) return id;
  }
  if (entryPoint === STANDARD_OUTPUT_V2_ENTRY_POINTS.finalFxaa) {
    return frame.shaders.fxaaOutput;
  }
  if (destFormat === 'rgba16float')
    return frame.shaders.tonemapLinearLdr || frame.shaders.tonemapOutput;
  return frame.shaders.tonemapOutput || frame.shaders.tonemapLdr;
}

function resolveV2UboBytes(
  frame: KernelStandardPipelineFrame,
  uboKind: 'grade' | 'encode' | 'final',
): Uint8Array {
  if (uboKind === 'encode') {
    return (
      frame.standardOutputV2EncodeUboBytes ??
      frame.standardOutputV2GradeUboBytes ??
      frame.tonemapUboBytes
    );
  }
  if (uboKind === 'final') {
    return (
      frame.standardOutputV2FinalUboBytes ??
      frame.standardOutputV2GradeUboBytes ??
      frame.tonemapUboBytes
    );
  }
  return frame.standardOutputV2GradeUboBytes ?? frame.tonemapUboBytes;
}

export function bindV2CandidateBuffer(
  b0: ReturnType<import('./kernel-interfaces.js').KernelGraphFrameResources['beginBindingSet']>,
  frame: KernelStandardPipelineFrame,
  res: import('./kernel-interfaces.js').KernelGraphFrameResources,
  ae: AutoExposureCandidateBinding,
): void {
  const aeBufId = ae.resolveBufferId?.() ?? (0 as BufferId);
  const candidateBuf = aeBufId !== 0 ? aeBufId : frame.neutralAutoExposureCandidateBuf;
  if (candidateBuf !== undefined && candidateBuf !== 0) {
    b0.bindBuffer(3, candidateBuf, 0);
    return;
  }
  const neutral = res.writeUniform(NEUTRAL_V2_CANDIDATE_BYTES);
  b0.bindUniformSlice(3, neutral.offset, neutral.length);
}

function canUseFilmicLut(desc: V2PassDescriptor): boolean {
  return (
    desc.outputContract !== 'standard-output-v1' &&
    desc.entryPoint === STANDARD_OUTPUT_V2_ENTRY_POINTS.grade &&
    desc.route.finalEntryPoint === STANDARD_OUTPUT_V2_ENTRY_POINTS.spatialFinish &&
    !desc.bindColorLut &&
    desc.secondaryImage === undefined &&
    isUnorm8DisplayFormat(desc.source.format) &&
    desc.ae.resolveBufferId === undefined &&
    desc.ae.bufferHandle === undefined
  );
}

function usesExplicitFilmicGamma(
  desc: V2PassDescriptor,
  f32: Float32Array,
  u32: Uint32Array,
): boolean {
  return (
    desc.uboKind === 'grade' &&
    !desc.bindColorLut &&
    desc.outputContract !== 'standard-output-v1' &&
    f32[3] === TONEMAP_SHADER_MODE.filmic &&
    f32[31] === Math.fround(2.2) &&
    u32[36] === STANDARD_OUTPUT_V2_GAMUT.srgb &&
    u32[37] === 0 &&
    f32[23] === 0 &&
    (f32[24] === 0 || f32[27] === 1)
  );
}

export function isBoundedFilmic(f: Float32Array): boolean {
  const inversePreExposure = f[0] ?? 0;
  const exposure = f[1] ?? 0;
  return (
    f[3] === TONEMAP_SHADER_MODE.filmic &&
    inversePreExposure > 0 &&
    exposure >= 0 &&
    exposure * inversePreExposure <= 1
  );
}

// The encoded scene has one mip. Its spatial finish is exactly a filtered
// blit only while the current camera needs no display-domain operations.
export function isPlainSpatialFinish(f: Float32Array, u: Uint32Array): boolean {
  const dither = u[38];
  return (
    f[23] === 0 &&
    f[32] === 0 &&
    f[34] === 0 &&
    (dither === STANDARD_OUTPUT_V2_DITHER_POLICY.off ||
      dither === STANDARD_OUTPUT_V2_DITHER_POLICY.atEncoding)
  );
}

function resolveStandardOutputFilmicLut(
  desc: V2PassDescriptor,
  frame: KernelStandardPipelineFrame,
  passUboF32: Float32Array,
  passUboU32: Uint32Array,
  allowFilmicLut: boolean,
  srgbGrade: StandardOutputV2EntryPoint | undefined,
): { readonly shader: ShaderProgramId; readonly texture: TextureId } | undefined {
  const explicitFilmic = usesExplicitFilmicGamma(desc, passUboF32, passUboU32);
  const boundedFilmic =
    allowFilmicLut &&
    srgbGrade === STANDARD_OUTPUT_V2_ENTRY_POINTS.gradeSrgb &&
    isBoundedFilmic(passUboF32);
  if (
    (!explicitFilmic && !boundedFilmic) ||
    frame.camera.postProcessing === false ||
    frame.getStandardOutputV2Shader === undefined
  ) {
    return undefined;
  }
  const texture = frame.getFilmicLut?.(explicitFilmic ? 'gamma22' : 'srgb');
  if (!texture) return undefined;
  const shader = frame.getStandardOutputV2Shader(
    desc.secondaryImage !== undefined
      ? STANDARD_OUTPUT_V2_ENTRY_POINTS.gradeFilmicLutBloom
      : explicitFilmic
        ? STANDARD_OUTPUT_V2_ENTRY_POINTS.gradeFilmicLutGamma
        : STANDARD_OUTPUT_V2_ENTRY_POINTS.gradeFilmicLut,
    desc.destination.format,
  );
  return shader ? { shader, texture } : undefined;
}

function addStandardOutputV2Pass(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  desc: V2PassDescriptor,
): Result<void, KernelError> {
  const reads = [desc.source, ...(desc.secondaryImage !== undefined ? [desc.secondaryImage] : [])];
  const bufferReads =
    desc.bindCandidateUbo && desc.ae.bufferHandle !== undefined
      ? [desc.ae.bufferHandle]
      : undefined;
  const policyWords = resolveV2PassPolicyWords(desc.route, desc.uboKind);
  const passUboBytes = new Uint8Array(STANDARD_OUTPUT_V2_UBO_FLOATS * 4);
  // The attachment owns the quantization step. Do not infer it from the
  // camera or from a linear intermediate that can be shared by multiple passes.
  const quantizationStep =
    desc.outputContract !== 'standard-output-v1' &&
    policyWords.finishInGrade === 1 &&
    policyWords.ditherPolicy === STANDARD_OUTPUT_V2_DITHER_POLICY.atFinish &&
    desc.uboKind !== 'final' &&
    isUnorm8DisplayFormat(desc.destination.format)
      ? 1 / 255
      : 0;
  const passUboF32 = new Float32Array(passUboBytes.buffer);
  const passUboU32 = new Uint32Array(
    passUboBytes.buffer,
    passUboBytes.byteOffset,
    STANDARD_OUTPUT_V2_UBO_FLOATS,
  );

  const allowFilmicLut = canUseFilmicLut(desc);
  const spatial = desc.entryPoint === STANDARD_OUTPUT_V2_ENTRY_POINTS.spatialFinish;
  let srgbGrade: StandardOutputV2EntryPoint | undefined;
  let preparedShader = 0 as ShaderProgramId;
  let bg0 = 0;
  let bg1 = 0;
  return builder.addRasterPass(desc.passName, {
    when: (frame) => !frame.compositeOnly,
    reads,
    ...(bufferReads !== undefined ? { bufferReads } : {}),
    colorAttachments: [
      {
        target: desc.destination,
        loadOp: desc.preserveOutsidePixels
          ? (frame) => (frame.camera.scissor !== undefined ? 'load' : 'clear')
          : 'clear',
        storeOp: 'store',
        clearColor: [0, 0, 0, 1],
      },
    ],
    prepare(frame, res) {
      stampV2PassUniformBytes(
        resolveV2UboBytes(frame, desc.uboKind),
        passUboBytes,
        passUboU32,
        policyWords,
      );
      // Tone mapping can change while this graph is reused.
      passUboF32[22] =
        frame.camera.postProcessing !== false && passUboF32[3] === TONEMAP_SHADER_MODE.filmic
          ? quantizationStep
          : 0;
      preparedShader =
        spatial && isPlainSpatialFinish(passUboF32, passUboU32)
          ? frame.shaders.presentBlitOutput
          : (0 as ShaderProgramId);
      const u = preparedShader ? undefined : res.writeUniform(passUboBytes);
      const b0 = res.beginBindingSet();
      res.bindTexture(b0, 0, desc.source);
      b0.bindSampler(1, frame.postSampler);
      if (u) b0.bindUniformSlice(2, u.offset, u.length);
      if (desc.bindCandidateUbo) bindV2CandidateBuffer(b0, frame, res, desc.ae);
      if (desc.secondaryImage !== undefined) res.bindTexture(b0, 4, desc.secondaryImage);
      bg0 = b0.finish();

      srgbGrade =
        desc.entryPoint === STANDARD_OUTPUT_V2_ENTRY_POINTS.grade
          ? selectSrgbGrade(passUboF32, passUboU32)
          : undefined;
      let lut: TextureId | undefined = desc.bindColorLut ? frame.colorLutTextureId : undefined;
      const filmicLut = resolveStandardOutputFilmicLut(
        desc,
        frame,
        passUboF32,
        passUboU32,
        allowFilmicLut,
        srgbGrade,
      );
      if (filmicLut !== undefined) {
        preparedShader = filmicLut.shader;
        lut = filmicLut.texture;
      }
      if (lut) {
        const b1 = res.beginBindingSet();
        b1.bindTexture(0, lut);
        b1.bindSampler(1, frame.postSampler);
        bg1 = b1.finish();
      } else {
        bg1 = 0;
      }
    },
    encode(pass, frame) {
      if (bg0 === 0) return;
      // The graph can outlive the camera mode. Select from the bytes bound by this prepare.
      const shader =
        preparedShader ||
        resolveV2ShaderId(
          frame,
          desc.entryPoint,
          desc.destination.format,
          desc.uboKind === 'grade' ? passUboF32[3] : undefined,
          srgbGrade,
        );
      if (shader === 0) return;
      if (desc.preserveOutsidePixels && frame.camera.scissor !== undefined) {
        const sc = frame.camera.scissor;
        pass.setScissor(sc[0], sc[1], sc[2], sc[3]);
      }
      if (bg1 !== 0) {
        pass.setShaderPipeline(shader, 0, 1, 0);
        pass.setBindGroup(0, bg0 as BindingSetId);
        pass.setBindGroup(1, bg1 as BindingSetId);
        pass.draw(3, 1, 0, 0);
      } else {
        pass.drawFullscreen(shader, bg0 as BindingSetId);
      }
    },
  });
}

function classifySeamFeatures(
  features: readonly KernelRenderFeature<KernelStandardPipelineFrame>[],
): {
  readonly remainingPostFeatures: readonly KernelRenderFeature<KernelStandardPipelineFrame>[];
} {
  const remainingPostFeatures: KernelRenderFeature<KernelStandardPipelineFrame>[] = [];

  for (let i = 0; i < features.length; i++) {
    const f = features[i];
    if (f === undefined || f.enabled === false) continue;
    const isPost = f.stage === 'after-tonemap' || f.stage === 'post';
    if (isPost) remainingPostFeatures.push(f);
  }
  return {
    remainingPostFeatures,
  };
}

export interface StandardOutputV2PhaseResult {
  readonly route: StandardOutputV2RoutePlan;
  readonly remainingPostFeatures: readonly KernelRenderFeature<KernelStandardPipelineFrame>[];
  readonly debugLinesHandled: boolean;
}

/**
 * Authoritative `standard-output-v2` (#5410) output routing:
 *   - Case A (`direct-grade`): 1 pass `standard-grade` directly to output surface.
 *   - Case B: grade, optional scene FXAA, then display finish.
 *   - Case C (`linear-ldr-seam`): `standard-grade` -> `standard-ldr-linear` ->
 *     barrel-distortion / LDR readback -> `standard-encode` (`fs_encode`)
 *     [+ optional `standard-final`].
 */
interface V2RouteExecutionContext {
  readonly topology: KernelStandardGraphTopology;
  readonly allocated: StandardGraphTargets;
  readonly preTonemapHdr: KernelGraphTextureHandle;
  readonly secondaryImage: KernelGraphTextureHandle | undefined;
  readonly finalDest: KernelGraphTextureHandle;
  readonly route: StandardOutputV2RoutePlan;
  readonly usesLut: boolean;
  readonly ae: AutoExposureCandidateBinding;
}

function canPreserveImportedSurfacePixels(
  ctx: V2RouteExecutionContext,
  dest: KernelGraphTextureHandle,
): boolean {
  return (
    dest.id === ctx.allocated.outputTarget.id &&
    (ctx.topology.hasExternalOutputTarget === true ||
      (!ctx.topology.headless && !ctx.topology.hasReadback))
  );
}

function addGradeOrGlarePass(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  ctx: V2RouteExecutionContext,
  destination: KernelGraphTextureHandle,
  preserveOutsidePixels: boolean,
  linearLdr: boolean,
): Result<void, KernelError> {
  const useCustomGlareConsumer =
    ctx.topology.hasLensFlare === true &&
    ctx.secondaryImage !== undefined &&
    (ctx.topology.lensFlarePortable === true ||
      ctx.topology.lensFlareConsumerKind === 'white-balance');
  if (useCustomGlareConsumer && ctx.secondaryImage !== undefined) {
    const consumer = resolveLensFlareConsumer(
      ctx.topology.lensFlareConsumerKind ?? 'portable',
      ctx.topology.lensFlarePortable === true,
    );
    const policy = resolveV2PassPolicyWords(ctx.route, 'grade');
    return addTonemapGlarePass(
      builder,
      consumer.passName,
      ctx.preTonemapHdr,
      ctx.secondaryImage,
      destination,
      consumer.glareBinding,
      linearLdr,
      {
        candidateBuffer: ctx.ae.bufferHandle,
        resolveCandidateBufferId: ctx.ae.resolveBufferId,
      },
      {
        ditherPolicy: policy.ditherPolicy,
        finishInGrade: policy.finishInGrade,
        preserveOutsidePixels,
        applyViewportScissor: (pass, frame) => {
          const sc = frame.camera.scissor;
          if (sc !== undefined) pass.setScissor(sc[0], sc[1], sc[2], sc[3]);
        },
      },
    );
  }
  return addStandardOutputV2Pass(builder, {
    outputContract: ctx.topology.outputContract,
    passName: STANDARD_GRADE_STAGE_LABEL,
    entryPoint: ctx.route.gradeEntryPoint,
    source: ctx.preTonemapHdr,
    destination,
    secondaryImage: ctx.secondaryImage,
    bindCandidateUbo: true,
    bindColorLut: ctx.usesLut,
    preserveOutsidePixels,
    uboKind: 'grade',
    route: ctx.route,
    ae: ctx.ae,
  });
}

function addEncodedOutputPasses(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  ctx: V2RouteExecutionContext,
): Result<void, KernelError> {
  const preserveFinalSurface = canPreserveImportedSurfacePixels(ctx, ctx.finalDest);
  if (ctx.route.caseKind === 'direct-grade') {
    return addGradeOrGlarePass(builder, ctx, ctx.finalDest, preserveFinalSurface, false);
  }
  const { surfaceWidth, surfaceHeight, renderScale } = ctx.topology;
  const upscale = ctx.route.finalEntryPoint === STANDARD_OUTPUT_V2_ENTRY_POINTS.spatialFinish;
  const size = !upscale
    ? {}
    : surfaceWidth !== undefined && surfaceHeight !== undefined
      ? resolveRenderScaledExtent(surfaceWidth, surfaceHeight, renderScale, true)
      : { scale: renderScale ?? 1 };
  const sceneTarget = {
    format:
      ctx.route.gradeTargetKind === 'scene-encoded'
        ? ('rgba8unorm' as const)
        : (ctx.route.fxaaIntermediateFormat ?? ctx.topology.outputFormat),
    colorDomain: COLOR_DOMAIN_DISPLAY_ENCODED,
    ...size,
  };
  const interRes = builder.createTexture(STANDARD_GRADE_OUTPUT_TARGET, sceneTarget);
  if (!interRes.ok) return interRes;
  const gradeRes = addGradeOrGlarePass(builder, ctx, interRes.value, false, false);
  if (!gradeRes.ok) return gradeRes;
  const finish = {
    outputContract: ctx.topology.outputContract,
    bindCandidateUbo: false,
    bindColorLut: false,
    uboKind: 'final' as const,
    route: ctx.route,
    ae: ctx.ae,
  };
  let source = interRes.value;
  if (upscale && ctx.route.usesFxaa) {
    const aa = builder.createTexture('standard-scene-fxaa-output', sceneTarget);
    if (!aa.ok) return aa;
    const filtered = addStandardOutputV2Pass(builder, {
      ...finish,
      passName: 'standard-scene-fxaa',
      entryPoint: STANDARD_OUTPUT_V2_ENTRY_POINTS.sceneFxaa,
      source,
      destination: aa.value,
      preserveOutsidePixels: false,
    });
    if (!filtered.ok) return filtered;
    source = aa.value;
  }
  return addStandardOutputV2Pass(builder, {
    ...finish,
    passName: STANDARD_FINAL_STAGE_LABEL,
    entryPoint: ctx.route.finalEntryPoint ?? STANDARD_OUTPUT_V2_ENTRY_POINTS.finalFxaa,
    source,
    destination: ctx.finalDest,
    preserveOutsidePixels: preserveFinalSurface,
  });
}

function createAndGradeLinearSeamTarget(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  ctx: V2RouteExecutionContext,
): Result<KernelGraphTextureHandle, KernelError> {
  const seamFormat =
    ctx.route.linearSeamFormat ??
    (ctx.topology.rgba16floatRenderable === false ? 'rgba8unorm' : 'rgba16float');
  const seamTexRes = builder.createTexture(STANDARD_LDR_LINEAR_TARGET, {
    format: seamFormat,
    colorDomain: COLOR_DOMAIN_LINEAR_LDR,
  });
  if (!seamTexRes.ok) return seamTexRes;

  const gradeRes = addGradeOrGlarePass(builder, ctx, seamTexRes.value, false, true);
  return gradeRes.ok ? seamTexRes : gradeRes;
}

function runLinearSeamPostStages(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  ctx: V2RouteExecutionContext,
  initialLinear: KernelGraphTextureHandle,
  useV1LinearFxaa: boolean,
  emitDebugLinesBeforeBarrel?: (target: KernelGraphTextureHandle) => Result<void, KernelError>,
): Result<
  { readonly currentLinear: KernelGraphTextureHandle; readonly debugLinesHandled: boolean },
  KernelError
> {
  let currentLinear = initialLinear;
  ctx.allocated.targets.setCurrentColor(currentLinear);
  ctx.allocated.targets.setExtra(STANDARD_LDR_LINEAR_TARGET, currentLinear);
  let debugLinesHandled = false;
  if (
    ctx.topology.hasBarrelDistortion === true &&
    ctx.topology.hasDebugLines === true &&
    emitDebugLinesBeforeBarrel !== undefined
  ) {
    const dbgRes = emitDebugLinesBeforeBarrel(currentLinear);
    if (!dbgRes.ok) return dbgRes;
    debugLinesHandled = true;
  }
  if (ctx.topology.hasBarrelDistortion === true) {
    const barrelRes = addBarrelDistortionPass(builder, currentLinear, currentLinear.format);
    if (!barrelRes.ok) return barrelRes;
    currentLinear = barrelRes.value;
    ctx.allocated.targets.setCurrentColor(currentLinear);
  }
  if (useV1LinearFxaa) {
    const fxaaLinRes = addLinearFxaaPass(builder, currentLinear, currentLinear.format);
    if (!fxaaLinRes.ok) return fxaaLinRes;
    currentLinear = fxaaLinRes.value;
    ctx.allocated.targets.setCurrentColor(currentLinear);
  }
  if (ctx.topology.hasLdrReadback === true) {
    const ldrRb = builder.addReadbackPass('standard-ldr-readback', {
      source: currentLinear,
      ticketId: (frame) => frame.ldrReadbackTicketId ?? 0,
    });
    if (!ldrRb.ok) return ldrRb;
  }
  return ok({ currentLinear, debugLinesHandled });
}

function addLinearSeamEncodeAndFinalPasses(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  ctx: V2RouteExecutionContext,
  currentLinear: KernelGraphTextureHandle,
  useV1LinearFxaa: boolean,
): Result<void, KernelError> {
  const runFinalFxaa = ctx.route.usesFxaa && !useV1LinearFxaa;
  let encodeDest = ctx.finalDest;
  if (runFinalFxaa) {
    const fxaaInterRes = builder.createTexture(STANDARD_GRADE_OUTPUT_TARGET, {
      format: ctx.route.fxaaIntermediateFormat ?? ctx.topology.outputFormat,
      colorDomain: COLOR_DOMAIN_DISPLAY_ENCODED,
    });
    if (!fxaaInterRes.ok) return fxaaInterRes;
    encodeDest = fxaaInterRes.value;
  }
  const encodeRoute = useV1LinearFxaa ? { ...ctx.route, usesFxaa: false } : ctx.route;
  const encRes = addStandardOutputV2Pass(builder, {
    outputContract: ctx.topology.outputContract,
    passName: STANDARD_ENCODE_STAGE_LABEL,
    entryPoint: STANDARD_OUTPUT_V2_ENTRY_POINTS.encode,
    source: currentLinear,
    destination: encodeDest,
    bindCandidateUbo: false,
    bindColorLut: false,
    preserveOutsidePixels: canPreserveImportedSurfacePixels(ctx, encodeDest),
    uboKind: 'encode',
    route: encodeRoute,
    ae: ctx.ae,
  });
  if (!encRes.ok) return encRes;
  if (!runFinalFxaa) return ok(undefined);
  return addStandardOutputV2Pass(builder, {
    outputContract: ctx.topology.outputContract,
    passName: STANDARD_FINAL_STAGE_LABEL,
    entryPoint: STANDARD_OUTPUT_V2_ENTRY_POINTS.finalFxaa,
    source: encodeDest,
    destination: ctx.finalDest,
    bindCandidateUbo: false,
    bindColorLut: false,
    preserveOutsidePixels: canPreserveImportedSurfacePixels(ctx, ctx.finalDest),
    uboKind: 'final',
    route: ctx.route,
    ae: ctx.ae,
  });
}

function addStandardOutputV2LinearSeam(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  ctx: V2RouteExecutionContext,
  emitDebugLinesBeforeBarrel?: (target: KernelGraphTextureHandle) => Result<void, KernelError>,
): Result<boolean, KernelError> {
  const isV1 = ctx.topology.outputContract === 'standard-output-v1';
  const useV1LinearFxaa = isV1 && ctx.route.usesFxaa;

  const seamTexRes = createAndGradeLinearSeamTarget(builder, ctx);
  if (!seamTexRes.ok) return seamTexRes;

  const postRes = runLinearSeamPostStages(
    builder,
    ctx,
    seamTexRes.value,
    useV1LinearFxaa,
    emitDebugLinesBeforeBarrel,
  );
  if (!postRes.ok) return postRes;

  const encodeRes = addLinearSeamEncodeAndFinalPasses(
    builder,
    ctx,
    postRes.value.currentLinear,
    useV1LinearFxaa,
  );
  return encodeRes.ok ? ok(postRes.value.debugLinesHandled) : encodeRes;
}

function planV2RouteFromSeam(
  topology: KernelStandardGraphTopology,
  allowSecondary: boolean,
  features: readonly KernelRenderFeature<KernelStandardPipelineFrame>[],
): StandardOutputV2RoutePlan {
  return planStandardOutputV2Route({
    spatialUpscale:
      (topology.outputContract !== 'standard-output-v1' || topology.fxaaEnabled === true) &&
      topology.fixedSceneScale === true &&
      (topology.renderScale ?? 1) < 0.999 &&
      topology.hasLensFlare !== true &&
      !features.some(
        (f) =>
          f.enabled !== false &&
          f.stage === 'before-post' &&
          (f.name === 'kernel.temporalUpscaler' || f.name === 'kernel.taa'),
      ),
    hasLdrReadback: topology.hasLdrReadback === true,
    barrelDistortion: topology.hasBarrelDistortion === true,
    fxaa: topology.fxaaEnabled,
    hasBloom: topology.bloomEnabled && allowSecondary,
    hasLensFlare: topology.hasLensFlare === true && allowSecondary,
    hasColorLut: topology.hasColorLut === true,
    outputDither: topology.outputDither !== false,
    surfaceFormat: topology.outputFormat,
    rgba16floatRenderable: topology.rgba16floatRenderable !== false,
    postProcessing: true,
  });
}

/** Single-authority route resolver for `standard-output-v2` topology and active render features. */
export function resolveStandardOutputV2Route(
  topology: KernelStandardGraphTopology,
  _features: readonly KernelRenderFeature<KernelStandardPipelineFrame>[],
): StandardOutputV2RoutePlan {
  return planV2RouteFromSeam(topology, true, _features);
}

export function addStandardOutputV2Phase(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  topology: KernelStandardGraphTopology,
  features: readonly KernelRenderFeature<KernelStandardPipelineFrame>[],
  allocated: StandardGraphTargets,
  preTonemapHdr: KernelGraphTextureHandle,
  glareOrBloomTex: KernelGraphTextureHandle | undefined,
  emitDebugLinesBeforeBarrel?: (target: KernelGraphTextureHandle) => Result<void, KernelError>,
): Result<StandardOutputV2PhaseResult, KernelError> {
  const seam = classifySeamFeatures(features);
  const route = planV2RouteFromSeam(topology, glareOrBloomTex !== undefined, features);

  const finalTargetRes = asyncOrSyncFinalDest(
    builder,
    topology,
    allocated,
    seam.remainingPostFeatures.length > 0 || topology.hasUnderwaterPostProcess === true,
  );
  if (!finalTargetRes.ok) return finalTargetRes;
  const usesLut =
    route.gradeEntryPoint === STANDARD_OUTPUT_V2_ENTRY_POINTS.gradeLut ||
    route.gradeEntryPoint === STANDARD_OUTPUT_V2_ENTRY_POINTS.gradeLutBloom;
  const usesSecondary =
    route.gradeEntryPoint === STANDARD_OUTPUT_V2_ENTRY_POINTS.gradeBloom ||
    route.gradeEntryPoint === STANDARD_OUTPUT_V2_ENTRY_POINTS.gradeLutBloom;
  const ctx: V2RouteExecutionContext = {
    topology,
    allocated,
    preTonemapHdr,
    secondaryImage: usesSecondary ? glareOrBloomTex : undefined,
    finalDest: finalTargetRes.value,
    route,
    usesLut,
    ae: resolveV2AutoExposureCandidate(allocated.targets),
  };

  let debugLinesHandled = false;
  if (route.caseKind === 'linear-ldr-seam') {
    const seamRes = addStandardOutputV2LinearSeam(builder, ctx, emitDebugLinesBeforeBarrel);
    if (!seamRes.ok) return seamRes;
    debugLinesHandled = seamRes.value;
  } else {
    const directRes = addEncodedOutputPasses(builder, ctx);
    if (!directRes.ok) return directRes;
  }

  allocated.targets.setCurrentColor(finalTargetRes.value);
  return ok({ route, remainingPostFeatures: seam.remainingPostFeatures, debugLinesHandled });
}

function asyncOrSyncFinalDest(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  topology: KernelStandardGraphTopology,
  allocated: StandardGraphTargets,
  hasRemainingPost: boolean,
): Result<KernelGraphTextureHandle, KernelError> {
  if (!hasRemainingPost) return ok(allocated.outputTarget);
  return builder.createTexture('standard-post-encoded-ldr', {
    format: topology.outputFormat,
    colorDomain: COLOR_DOMAIN_DISPLAY_ENCODED,
  });
}

function resolveV2RouteFinish(
  input: Omit<import('./types.js').KernelStandardFrameInput, 'objects'>,
  route: StandardOutputV2RoutePlan | undefined,
  policy: {
    ditherPolicy: 0 | 1 | 2;
    linearGrade: boolean;
    finishInGrade: boolean;
  },
): boolean {
  if (route !== undefined) {
    policy.ditherPolicy = route.ditherPolicy;
    policy.linearGrade = route.linearGrade;
    policy.finishInGrade = !route.needsLinearLdrSeam && route.finishInGrade;
    return !route.usesFxaa;
  }
  const finish = input.camera.fxaa !== true;
  policy.ditherPolicy = (input.outputDither ?? input.camera.outputDither) === false ? 0 : 1;
  policy.linearGrade = false;
  policy.finishInGrade = finish;
  return finish;
}

function positiveExposureOrOne(exposure: number | undefined): number {
  return exposure !== undefined && Number.isFinite(exposure) && exposure > 0 ? exposure : 1.0;
}

/** Packs Bloom V2 prefilter/blur UBOs and the 3 StandardOutputV2 UBOs (grade/encode/final). */
export function packStandardOutputV2FrameUniforms(
  input: Omit<import('./types.js').KernelStandardFrameInput, 'objects'>,
  width: number,
  height: number,
  bloomFormat: GPUTextureFormat,
  tonemapCode: number,
  bloomPrefilterUboF32: Float32Array,
  bloomBlurBank: BloomBlurUboBank,
  v2GradeScratch: StandardOutputV2ParamsScratch,
  v2EncodeScratch: StandardOutputV2ParamsScratch,
  v2FinalScratch: StandardOutputV2ParamsScratch,
  route?: StandardOutputV2RoutePlan,
  preExposure = 1.0,
): void {
  const safePreExp = positiveExposureOrOne(preExposure);
  const oneOverPreExposure = 1.0 / safePreExp;
  const bloom = input.camera.bloom;
  const bloomQuality = resolveBloomQualityLevel(input.camera.bloomQuality ?? bloom?.quality);
  const packedBloom = bloomFormat === 'rg11b10ufloat';
  const hasLensFlare = isActiveLensFlareInput(input.camera.lensFlare);
  if (bloom?.enabled === true) {
    const rawThreshold = bloom.threshold ?? 1.0;
    const rawSmoothWidth = input.camera.bloomSmoothWidth ?? bloom.smoothWidth;
    // Match (`TotalLuminance = Luminance(LinearColor) * ExposureScale`):
    // sceneColor is stored in `L * preExposure` while `gradeScene` applies `camera.exposure`, so
    // an explicit threshold >= 0 converts into pre-exposed scene space via `safePreExp / manualExp`.
    const thresholdScale = safePreExp / positiveExposureOrOne(input.camera.exposure);
    packBloomPrefilterUniform(bloomPrefilterUboF32, {
      outputWidth: Math.max(1, width),
      outputHeight: Math.max(1, height),
      hasPostSceneColorHalf: true,
      threshold: rawThreshold >= 0 ? rawThreshold * thresholdScale : rawThreshold,
      smoothWidth:
        rawSmoothWidth !== undefined ? rawSmoothWidth * thresholdScale : 0.01 * thresholdScale,
      packed: packedBloom,
      quality: bloomQuality,
    });
    if (bloom.gaussianTier === undefined)
      updateBloomBlurParams(bloomBlurBank, bloom.radius ?? 0.4, packedBloom, bloomQuality);
  }
  const bloomIntensity: 0 | 1 | 'camera' =
    hasLensFlare || (bloom?.enabled === true && bloom.gaussianTier !== undefined)
      ? 1
      : bloom?.enabled === true
        ? 'camera'
        : 0;
  const outputGamut: 'srgb' | 'display-p3' =
    input.camera.outputColorSpace === 'display-p3' ? 'display-p3' : 'srgb';
  const policy: {
    bloomIntensity: 0 | 1 | 'camera';
    tonemapCode: number;
    outputGamut: 'srgb' | 'display-p3';
    ditherPolicy: 0 | 1 | 2;
    premultipliedAlpha: boolean;
    lutStrength: number;
    sharpen: number;
    sampleTimeSeconds: number;
    oneOverPreExposure: number;
    linearGrade: boolean;
    finishInGrade: boolean;
  } = {
    bloomIntensity,
    tonemapCode,
    outputGamut,
    ditherPolicy: 1,
    premultipliedAlpha: resolveOutputPremultipliedAlpha(input.camera, input.premultipliedAlpha),
    lutStrength: input.camera.outputEffects?.colorLutStrength ?? 1.0,
    sharpen: input.camera.sharpen ?? 0,
    sampleTimeSeconds: input.elapsedSeconds ?? 0,
    oneOverPreExposure,
    linearGrade: false,
    finishInGrade: false,
  };
  const encodeFinish = resolveV2RouteFinish(input, route, policy);
  packStandardOutputV2Params(v2GradeScratch.f32, v2GradeScratch.u32, input.camera, policy);
  policy.oneOverPreExposure = 1.0;
  policy.bloomIntensity = 0;
  policy.linearGrade = false;
  policy.finishInGrade = encodeFinish;
  packStandardOutputV2Params(v2EncodeScratch.f32, v2EncodeScratch.u32, input.camera, policy);
  policy.finishInGrade = true;
  packStandardOutputV2Params(v2FinalScratch.f32, v2FinalScratch.u32, input.camera, policy);
}

/** Returns true when a `before-present` feature directly consumes an unblitted scene color target. */
export function hasFusedBeforePresentFeature(
  features: readonly KernelRenderFeature<KernelStandardPipelineFrame>[],
  topology: KernelStandardGraphTopology,
): boolean {
  if (topology.hasExternalOutputTarget || topology.hasDebugLines || topology.hasUiOverlay) {
    return false;
  }
  for (let i = 0; i < features.length; i++) {
    const f = features[i];
    if (
      f !== undefined &&
      f.enabled !== false &&
      f.stage === 'before-present' &&
      f.consumesUnblittedSceneColor === true
    ) {
      return true;
    }
  }
  return false;
}

/** Emits a conditional blit ONLY if a custom post feature wrote to a non-surface texture. */
export function finishRemainingPostAndBlit(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  topology: KernelStandardGraphTopology,
  allocated: StandardGraphTargets,
  features?: readonly KernelRenderFeature<KernelStandardPipelineFrame>[],
): Result<void, KernelError> {
  if (allocated.targets.currentColor.id === allocated.outputTarget.id) return ok(undefined);
  if (features !== undefined && hasFusedBeforePresentFeature(features, topology)) {
    return ok(undefined);
  }
  const blit = addPresentBlitPass(
    builder,
    allocated.targets.currentColor,
    allocated.outputTarget,
    topology.hasUnderwaterPostProcess === true
      ? 'standard-current-output-present'
      : 'standard-present-copy',
  );
  if (!blit.ok) return blit;
  allocated.targets.setCurrentColor(allocated.outputTarget);
  return ok(undefined);
}
