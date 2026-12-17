// Wave C Single-Authority `standard-output-v2` (#5410) Pass Routing,
// Shared `post-scene-color-half` Pyramid Resolution (§2.2), and Quality-Tiered Karis Bloom.
// Deletes separate `standard-bloom-composite` (* 3.0), unconditional `standard-present-copy`,
// dead `standard-ldr-color`, and `_AE_TEX` shader permutations.

import {
  STANDARD_OUTPUT_V2_ENTRY_POINTS,
  type StandardOutputV2EntryPoint,
} from '@forgeax/engine-shader';
import {
  COLOR_DOMAIN_DISPLAY_ENCODED,
  COLOR_DOMAIN_LINEAR_HDR,
  COLOR_DOMAIN_LINEAR_LDR,
} from '../command-stream.js';
import { type KernelError, ok, type Result } from '../errors.js';
import type {
  KernelGraphBufferHandle,
  KernelGraphTextureHandle,
  KernelRenderFeature,
  KernelRenderFeatureStage,
  KernelRenderGraphBuilderLike,
  MutableKernelPipelineTargets,
} from '../graph/types.js';
import type { BindingSetId, BufferId, ShaderProgramId } from '../handles.js';
import {
  type BloomBlurUboBank,
  bloomDownsamplePassName,
  bloomUpsamplePassName,
  deriveBloomLevelDimensions,
  packBloomPrefilterUniform,
  resolveBloomQualityLevel,
  updateBloomBlurParams,
} from './bloom-kernels.js';
import {
  SMAA_DEFER_BLEND_EXTRA_KEY,
  SMAA_FORCE_INLINE_BLEND_EXTRA_KEY,
  SMAA_WEIGHTS_EXTRA_KEY,
} from './features/smaa-feature.js';
import {
  addBarrelDistortionPass,
  addLensEffectsPass,
  addLinearFxaaPass,
  addPostSceneColorHalfPass,
  addTonemapGlarePass,
  resolveLensFlareConsumer,
  V1_CHROMATIC_MARKER_KEY,
} from './lens-post.js';
import {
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

const POST_SCENE_COLOR_HALF_EXTRA_SLOT = 'post-scene-color-half' as const;

export { POST_SCENE_COLOR_HALF_EXTRA_SLOT as POST_SCENE_COLOR_HALF_EXTRA_KEY };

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

const SMAA_BLEND_V2_STAGE_LABEL = 'smaa-blend' as const;

export { SMAA_BLEND_V2_STAGE_LABEL as SMAA_BLEND_V2_PASS_NAME };

interface AutoExposureCandidateBinding {
  readonly bufferHandle: KernelGraphBufferHandle | undefined;
  readonly resolveBufferId: (() => BufferId) | undefined;
}

function resolveV2AutoExposureCandidate(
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
 *   1. Reuse TSR fused half (`tsr-half-color`) when available & unmutated.
 *   2. Reuse SSR half (`ssr-half-color`) when available & dimensions match.
 *   3. Emit ONE shared `post-scene-color-half` raster pass (`POST_SCENE_COLOR_HALF_WGSL`).
 */
export function ensureSharedPostSceneColorHalf(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  topology: KernelStandardGraphTopology,
  features: readonly KernelRenderFeature<KernelStandardPipelineFrame>[],
  targets: MutableKernelPipelineTargets,
): Result<KernelGraphTextureHandle | undefined, KernelError> {
  const isV1 = topology.outputContract === 'standard-output-v1';
  if (isV1 && topology.hasChromaticAberration === true) {
    targets.setExtra(V1_CHROMATIC_MARKER_KEY, targets.currentColor);
  }
  const existing = targets.extras[POST_SCENE_COLOR_HALF_EXTRA_SLOT];
  if (existing !== undefined) return ok(existing);

  const outW = Math.max(1, topology.surfaceWidth ?? 1);
  const outH = Math.max(1, topology.surfaceHeight ?? 1);
  const tsrHalf = targets.extras['tsr-half-color'];
  const ssrHalf = targets.extras['ssr-half-color'];
  const autoExposureEnabled = hasNamedFeature(features, (n) => n.includes('auto-exposure'));
  const autoExposureHalfRes = resolveAutoExposureHalfRes(features);
  const tsrActive = hasNamedFeature(features, (n) => n.includes('tsr'));
  const taaActive = hasNamedFeature(features, (n) => n.includes('taa'));
  const cameraPostActive = hasNamedFeature(
    features,
    (n, s) => s === 'before-post' && n.includes('camera-post'),
  );
  const bloomUsesPreHalf =
    topology.bloomEnabled && !(isV1 && topology.hasChromaticAberration === true);
  const resolution = resolvePostSceneColorHalfSource({
    outputWidth: outW,
    outputHeight: outH,
    autoExposureEnabled,
    autoExposureHalfRes,
    bloomEnabled: bloomUsesPreHalf,
    lensFlareEnabled: topology.hasLensFlare === true,
    tsrActive,
    tsrUsingCompute: tsrHalf !== undefined,
    taaActive,
    motionBlurActive: topology.hasMotionBlur === true,
    cameraPostEffectsActive: cameraPostActive,
    ssrHalfAvailable: ssrHalf !== undefined,
  });

  if (!resolution.needsPostHalf) return ok(undefined);
  if (resolution.emitTsrHalfOutput && tsrHalf !== undefined) {
    targets.setExtra(POST_SCENE_COLOR_HALF_EXTRA_SLOT, tsrHalf);
    return ok(tsrHalf);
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
  topology: KernelStandardGraphTopology,
  targets: MutableKernelPipelineTargets,
  postHalfColor: KernelGraphTextureHandle | undefined,
  downsampleFormat: GPUTextureFormat,
  surfW: number,
  surfH: number,
): Result<KernelGraphTextureHandle, KernelError> {
  const bypassPreHalf =
    targets.extras[V1_CHROMATIC_MARKER_KEY] !== undefined && topology.hasLensFlare !== true;
  if (!bypassPreHalf && postHalfColor !== undefined) return ok(postHalfColor);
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
        const downShader =
          frame.lensPost?.halfSceneShader || frame.shaders.bloomDownsampleRaster || 0;
        useGroup1Downsample = downShader !== 0;
        const b = res.beginBindingSet();
        res.bindTexture(b, 0, prev);
        if (!useGroup1Downsample) {
          b.bindSampler(1, frame.postSampler);
        }
        downBg = b.finish();
      },
      encode(pass, frame) {
        if (downBg === 0) return;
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
): Result<KernelGraphTextureHandle, KernelError> {
  const horizRes = builder.createTexture(`bloom-horizontal-${idx}`, {
    format: bloomFormat,
    width: dim.width,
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
      const uBytes = frame.bloomBlurHorizUboBytes?.[idx] ?? frame.bloomBlurUboBytes[idx * 2];
      const u = res.writeUniform(uBytes ?? frame.bloomUboBytes);
      const b = res.beginBindingSet();
      res.bindTexture(b, 0, srcMip);
      b.bindSampler(1, frame.postSampler);
      b.bindUniformSlice(2, u.offset, u.length);
      hBg = b.finish();
    },
    encode(pass, frame) {
      const shader = frame.shaders.bloomBlurH || frame.shaders.bloomExtractH;
      if (hBg !== 0 && shader !== 0) pass.drawFullscreen(shader, hBg as BindingSetId);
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
      const uBytes = frame.bloomBlurVertUboBytes?.[idx] ?? frame.bloomBlurUboBytes[idx * 2 + 1];
      const u = res.writeUniform(uBytes ?? frame.bloomUboBytes);
      const b = res.beginBindingSet();
      res.bindTexture(b, 0, horizRes.value);
      res.bindTexture(b, 1, prevCoarser ?? horizRes.value);
      b.bindSampler(2, frame.postSampler);
      b.bindUniformSlice(3, u.offset, u.length);
      vBg = b.finish();
    },
    encode(pass, frame) {
      if (vBg !== 0 && frame.shaders.bloomBlurV !== 0) {
        pass.drawFullscreen(frame.shaders.bloomBlurV, vBg as BindingSetId);
      }
    },
  });
  return vPass.ok ? vertRes : vPass;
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
  const downsampleFormat: GPUTextureFormat =
    topology.hdrFormat === 'rg11b10ufloat' ? 'rgba16float' : topology.hdrFormat;
  const bloomFormat = topology.bloomFormat ?? topology.hdrFormat;
  const quality = resolveBloomQualityLevel(topology.bloomQuality);
  const dims = deriveBloomLevelDimensions(surfW, surfH, quality);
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

  const supportsCompute = topology.supportsCompute ?? topology.supportsScene4Bgl;
  const useComputeDownsample =
    supportsCompute &&
    topology.supportsStorageTexture !== false &&
    downsampleFormat === 'rgba16float';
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
      : addBloomRasterDownsamplePasses(builder, downMips);
  if (!downRes.ok) return downRes;

  let coarser: KernelGraphTextureHandle | undefined;
  for (let level = levelCount - 1; level >= 0; level--) {
    const d = dims[level] as { readonly width: number; readonly height: number };
    const srcMip = downMips[level] as KernelGraphTextureHandle;
    const blurRes = addBloomBlurLevelPasses(builder, level, d, bloomFormat, srcMip, coarser);
    if (!blurRes.ok) return blurRes;
    coarser = blurRes.value;
  }

  const topBloom = coarser ?? d0Res.value;
  targets.setExtra('bloom-result', topBloom);
  return ok(topBloom);
}

interface V2PassDescriptor {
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
  readonly stripV1InlineLens?: boolean | undefined;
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
      finishInGrade: !route.needsLinearLdrSeam && !route.usesFxaa ? 1 : 0,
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
  dstF32: Float32Array,
  dstU32: Uint32Array,
  policy: V2PassPolicyWords,
  stripV1InlineLens = false,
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
  if (stripV1InlineLens) {
    dstF32[16] = 0;
    dstF32[17] = 0;
    dstF32[18] = 0;
    dstF32[24] = 0;
    dstF32[25] = 0;
    dstF32[26] = 0;
    dstF32[32] = 0;
  }
}

function resolveV2ShaderId(
  frame: KernelStandardPipelineFrame,
  entryPoint: StandardOutputV2EntryPoint,
  destFormat: GPUTextureFormat,
): ShaderProgramId {
  if (frame.getStandardOutputV2Shader !== undefined) {
    const id = frame.getStandardOutputV2Shader(entryPoint, destFormat);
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

function bindV2CandidateBuffer(
  b0: ReturnType<import('../graph/types.js').KernelGraphFrameResources['beginBindingSet']>,
  frame: KernelStandardPipelineFrame,
  res: import('../graph/types.js').KernelGraphFrameResources,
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
  const passUboF32 = new Float32Array(
    passUboBytes.buffer,
    passUboBytes.byteOffset,
    STANDARD_OUTPUT_V2_UBO_FLOATS,
  );
  const passUboU32 = new Uint32Array(
    passUboBytes.buffer,
    passUboBytes.byteOffset,
    STANDARD_OUTPUT_V2_UBO_FLOATS,
  );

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
        passUboF32,
        passUboU32,
        policyWords,
        desc.stripV1InlineLens === true,
      );
      const u = res.writeUniform(passUboBytes);
      const b0 = res.beginBindingSet();
      res.bindTexture(b0, 0, desc.source);
      if (desc.entryPoint !== STANDARD_OUTPUT_V2_ENTRY_POINTS.smaaEncode) {
        b0.bindSampler(1, frame.postSampler);
      }
      b0.bindUniformSlice(2, u.offset, u.length);
      if (desc.bindCandidateUbo) bindV2CandidateBuffer(b0, frame, res, desc.ae);
      if (desc.secondaryImage !== undefined) res.bindTexture(b0, 4, desc.secondaryImage);
      bg0 = b0.finish();

      if (desc.bindColorLut && frame.colorLutTextureId > 0) {
        const b1 = res.beginBindingSet();
        b1.bindTexture(0, frame.colorLutTextureId);
        b1.bindSampler(1, frame.postSampler);
        bg1 = b1.finish();
      } else {
        bg1 = 0;
      }
    },
    encode(pass, frame) {
      if (bg0 === 0) return;
      const shader = resolveV2ShaderId(frame, desc.entryPoint, desc.destination.format);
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
  readonly smaaFeature: KernelRenderFeature<KernelStandardPipelineFrame> | undefined;
  readonly seamFeatures: readonly KernelRenderFeature<KernelStandardPipelineFrame>[];
  readonly remainingPostFeatures: readonly KernelRenderFeature<KernelStandardPipelineFrame>[];
  readonly hasEditorAssistance: boolean;
  readonly hasEditorOutline: boolean;
  readonly hasSelectionOutline: boolean;
} {
  let smaaFeature: KernelRenderFeature<KernelStandardPipelineFrame> | undefined;
  const seamFeatures: KernelRenderFeature<KernelStandardPipelineFrame>[] = [];
  const remainingPostFeatures: KernelRenderFeature<KernelStandardPipelineFrame>[] = [];
  let hasEditorAssistance = false;
  let hasEditorOutline = false;
  let hasSelectionOutline = false;

  for (let i = 0; i < features.length; i++) {
    const f = features[i];
    if (f === undefined || f.enabled === false) continue;
    const isPost = f.stage === 'after-tonemap' || f.stage === 'post';
    if (f.name === 'kernel.smaa' && isPost) {
      smaaFeature = f;
      seamFeatures.push(f);
      continue;
    }
    if (f.name === 'kernel.editor-assistance' && isPost) {
      hasEditorAssistance = true;
      seamFeatures.push(f);
      continue;
    }
    if (f.name.includes('outline') && isPost) {
      if (f.name.includes('editor')) hasEditorOutline = true;
      else hasSelectionOutline = true;
      seamFeatures.push(f);
      continue;
    }
    if (isPost) remainingPostFeatures.push(f);
  }
  return {
    smaaFeature,
    seamFeatures,
    remainingPostFeatures,
    hasEditorAssistance,
    hasEditorOutline,
    hasSelectionOutline,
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
 *   - Case B (`grade-final-fxaa`): `standard-grade` -> `standard-final` (`fs_final_fxaa`).
 *   - Case C (`linear-ldr-seam`): `standard-grade` -> `standard-ldr-linear` -> seam features
 *     (SMAA edges+weights with `smaa-defer-blend`, outline, editor-assistance, barrel-distortion,
 *     LDR readback) -> `smaa-blend` (`fs_smaa_encode`) OR `standard-encode` (`fs_encode`)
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
  const isV1 = ctx.topology.outputContract === 'standard-output-v1';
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
        stripV1InlineLens: isV1,
        preserveOutsidePixels,
        applyViewportScissor: (pass, frame) => {
          const sc = frame.camera.scissor;
          if (sc !== undefined) pass.setScissor(sc[0], sc[1], sc[2], sc[3]);
        },
      },
    );
  }
  return addStandardOutputV2Pass(builder, {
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
    stripV1InlineLens: isV1,
  });
}

function addStandardOutputV2DirectOrFxaa(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  ctx: V2RouteExecutionContext,
): Result<void, KernelError> {
  const isV1 = ctx.topology.outputContract === 'standard-output-v1';
  const preserveFinalSurface = canPreserveImportedSurfacePixels(ctx, ctx.finalDest);
  if (ctx.route.caseKind === 'direct-grade') {
    return addGradeOrGlarePass(builder, ctx, ctx.finalDest, preserveFinalSurface, false);
  }
  const interRes = builder.createTexture(STANDARD_GRADE_OUTPUT_TARGET, {
    format: ctx.route.fxaaIntermediateFormat ?? ctx.topology.outputFormat,
    colorDomain: COLOR_DOMAIN_DISPLAY_ENCODED,
  });
  if (!interRes.ok) return interRes;
  const gradeRes = addGradeOrGlarePass(builder, ctx, interRes.value, false, false);
  if (!gradeRes.ok) return gradeRes;
  return addStandardOutputV2Pass(builder, {
    passName: STANDARD_FINAL_STAGE_LABEL,
    entryPoint: STANDARD_OUTPUT_V2_ENTRY_POINTS.finalFxaa,
    source: interRes.value,
    destination: ctx.finalDest,
    bindCandidateUbo: false,
    bindColorLut: false,
    preserveOutsidePixels: preserveFinalSurface,
    uboKind: 'final',
    route: ctx.route,
    ae: ctx.ae,
    stripV1InlineLens: isV1,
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

function runLinearSeamFeatures(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  ctx: V2RouteExecutionContext,
  seam: ReturnType<typeof classifySeamFeatures>,
  initialLinear: KernelGraphTextureHandle,
  v1LensEffectsActive: boolean,
): Result<
  { readonly currentLinear: KernelGraphTextureHandle; readonly smaaBlendedInSeam: boolean },
  KernelError
> {
  // Authoritative 9f09ae2490~1:standard-post.ts (`addSpatialOutputStages`):
  // Edges follow pre-tonemap HDR coordinates; SMAA blend may only fuse into `fs_smaa_encode`
  // when neither barrel distortion, V1 standalone lens-effects, nor linear-LDR readback sits
  // between SMAA and encoding.
  const canDeferSmaaBlend =
    seam.smaaFeature !== undefined &&
    ctx.topology.hasBarrelDistortion !== true &&
    ctx.topology.hasLdrReadback !== true &&
    !v1LensEffectsActive;
  let currentLinear = initialLinear;
  ctx.allocated.targets.setCurrentColor(currentLinear);
  ctx.allocated.targets.setExtra(STANDARD_LDR_LINEAR_TARGET, currentLinear);
  ctx.allocated.targets.setExtra('smaa-edge-source', ctx.preTonemapHdr);
  if (canDeferSmaaBlend) {
    ctx.allocated.targets.setExtra(SMAA_DEFER_BLEND_EXTRA_KEY, currentLinear);
  } else if (seam.smaaFeature !== undefined) {
    ctx.allocated.targets.setExtra(SMAA_FORCE_INLINE_BLEND_EXTRA_KEY, currentLinear);
  }

  let smaaBlendedInSeam = false;
  for (let i = 0; i < seam.seamFeatures.length; i++) {
    const f = seam.seamFeatures[i] as KernelRenderFeature<KernelStandardPipelineFrame>;
    const beforeId = ctx.allocated.targets.currentColor.id;
    const res = builder.installFeatures(f.stage, [f], ctx.allocated.targets);
    if (!res.ok) return res;
    currentLinear = ctx.allocated.targets.currentColor;
    if (f === seam.smaaFeature && currentLinear.id !== beforeId) {
      smaaBlendedInSeam = true;
    }
  }
  return ok({ currentLinear, smaaBlendedInSeam });
}

function runLinearSeamPostStages(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  ctx: V2RouteExecutionContext,
  initialLinear: KernelGraphTextureHandle,
  useV1LinearFxaa: boolean,
  v1LensEffectsActive: boolean,
  emitDebugLinesBeforeBarrel?: (target: KernelGraphTextureHandle) => Result<void, KernelError>,
): Result<
  { readonly currentLinear: KernelGraphTextureHandle; readonly debugLinesHandled: boolean },
  KernelError
> {
  let currentLinear = initialLinear;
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
  if (v1LensEffectsActive) {
    const lensRes = addLensEffectsPass(builder, currentLinear, currentLinear.format, true);
    if (!lensRes.ok) return lensRes;
    currentLinear = lensRes.value;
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
  smaaBlendedInSeam: boolean,
  isV1: boolean,
  useV1LinearFxaa: boolean,
  v1LensEffectsActive: boolean,
): Result<void, KernelError> {
  const smaaWeights = ctx.allocated.targets.extras[SMAA_WEIGHTS_EXTRA_KEY];
  const useSmaaEncode =
    ctx.route.usesSmaa &&
    !smaaBlendedInSeam &&
    ctx.topology.hasBarrelDistortion !== true &&
    !v1LensEffectsActive &&
    smaaWeights !== undefined;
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
    passName: useSmaaEncode ? SMAA_BLEND_V2_STAGE_LABEL : STANDARD_ENCODE_STAGE_LABEL,
    entryPoint: useSmaaEncode
      ? STANDARD_OUTPUT_V2_ENTRY_POINTS.smaaEncode
      : STANDARD_OUTPUT_V2_ENTRY_POINTS.encode,
    source: currentLinear,
    destination: encodeDest,
    secondaryImage: useSmaaEncode ? smaaWeights : undefined,
    bindCandidateUbo: false,
    bindColorLut: false,
    preserveOutsidePixels: canPreserveImportedSurfacePixels(ctx, encodeDest),
    uboKind: 'encode',
    route: encodeRoute,
    ae: ctx.ae,
    stripV1InlineLens: isV1,
  });
  if (!encRes.ok) return encRes;
  if (!runFinalFxaa) return ok(undefined);
  return addStandardOutputV2Pass(builder, {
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
    stripV1InlineLens: isV1,
  });
}

function addStandardOutputV2LinearSeam(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  ctx: V2RouteExecutionContext,
  seam: ReturnType<typeof classifySeamFeatures>,
  emitDebugLinesBeforeBarrel?: (target: KernelGraphTextureHandle) => Result<void, KernelError>,
): Result<boolean, KernelError> {
  const isV1 = ctx.topology.outputContract === 'standard-output-v1';
  const v1LensEffectsActive = isV1 && ctx.topology.hasLensEffectsOutput === true;
  const useV1LinearFxaa = isV1 && ctx.route.usesFxaa;

  const seamTexRes = createAndGradeLinearSeamTarget(builder, ctx);
  if (!seamTexRes.ok) return seamTexRes;

  const featuresRes = runLinearSeamFeatures(
    builder,
    ctx,
    seam,
    seamTexRes.value,
    v1LensEffectsActive,
  );
  if (!featuresRes.ok) return featuresRes;

  const postRes = runLinearSeamPostStages(
    builder,
    ctx,
    featuresRes.value.currentLinear,
    useV1LinearFxaa,
    v1LensEffectsActive,
    emitDebugLinesBeforeBarrel,
  );
  if (!postRes.ok) return postRes;

  const encodeRes = addLinearSeamEncodeAndFinalPasses(
    builder,
    ctx,
    postRes.value.currentLinear,
    featuresRes.value.smaaBlendedInSeam,
    isV1,
    useV1LinearFxaa,
    v1LensEffectsActive,
  );
  return encodeRes.ok ? ok(postRes.value.debugLinesHandled) : encodeRes;
}

function planV2RouteFromSeam(
  topology: KernelStandardGraphTopology,
  seam: ReturnType<typeof classifySeamFeatures>,
  allowSecondary: boolean,
): StandardOutputV2RoutePlan {
  const v1NeedsLensSeam =
    topology.outputContract === 'standard-output-v1' && topology.hasLensEffectsOutput === true;
  return planStandardOutputV2Route({
    hasLdrReadback: topology.hasLdrReadback === true || v1NeedsLensSeam,
    editorAssistance: seam.hasEditorAssistance,
    editorOutline: seam.hasEditorOutline,
    selectionOutline: seam.hasSelectionOutline,
    barrelDistortion: topology.hasBarrelDistortion === true,
    smaa: seam.smaaFeature !== undefined,
    fxaa: topology.fxaaEnabled,
    hasBloom: topology.bloomEnabled && allowSecondary,
    hasLensFlare: topology.hasLensFlare === true && allowSecondary,
    hasColorLut: topology.hasColorLut === true,
    hasLensEffects: topology.hasLensEffectsOutput === true,
    outputDither: topology.outputDither !== false,
    surfaceFormat: topology.outputFormat,
    rgba16floatRenderable: topology.rgba16floatRenderable !== false,
    postProcessing: true,
  });
}

/** Single-authority route resolver for `standard-output-v2` topology and active render features. */
export function resolveStandardOutputV2Route(
  topology: KernelStandardGraphTopology,
  features: readonly KernelRenderFeature<KernelStandardPipelineFrame>[],
): StandardOutputV2RoutePlan {
  return planV2RouteFromSeam(topology, classifySeamFeatures(features), true);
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
  const route = planV2RouteFromSeam(topology, seam, glareOrBloomTex !== undefined);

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
    const seamRes = addStandardOutputV2LinearSeam(builder, ctx, seam, emitDebugLinesBeforeBarrel);
    if (!seamRes.ok) return seamRes;
    debugLinesHandled = seamRes.value;
  } else {
    const directRes = addStandardOutputV2DirectOrFxaa(builder, ctx);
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

function resolveV2PackPolicyFlags(
  input: Omit<import('./types.js').KernelStandardFrameInput, 'objects'>,
  route: StandardOutputV2RoutePlan | undefined,
): {
  readonly ditherPolicy: 0 | 1 | 2;
  readonly gradeLinear: boolean;
  readonly gradeFinish: boolean;
  readonly encodeFinish: boolean;
} {
  if (route !== undefined) {
    return {
      ditherPolicy: route.ditherPolicy,
      gradeLinear: route.linearGrade,
      gradeFinish: !route.needsLinearLdrSeam && !route.usesFxaa,
      encodeFinish: !route.usesFxaa,
    };
  }
  const finish = input.camera.fxaa !== true;
  return {
    ditherPolicy: (input.outputDither ?? input.camera.outputDither) === false ? 0 : 1,
    gradeLinear: false,
    gradeFinish: finish,
    encodeFinish: finish,
  };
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
): void {
  const bloom = input.camera.bloom;
  const bloomQuality = resolveBloomQualityLevel(input.camera.bloomQuality ?? bloom?.quality);
  const packedBloom = bloomFormat === 'rg11b10ufloat';
  const hasLensFlare = isActiveLensFlareInput(input.camera.lensFlare);
  if (bloom?.enabled === true) {
    packBloomPrefilterUniform(bloomPrefilterUboF32, {
      outputWidth: Math.max(1, width),
      outputHeight: Math.max(1, height),
      hasPostSceneColorHalf: true,
      threshold: bloom.threshold ?? 1.0,
      smoothWidth: input.camera.bloomSmoothWidth ?? bloom.smoothWidth,
      packed: packedBloom,
      quality: bloomQuality,
    });
    updateBloomBlurParams(bloomBlurBank, bloom.radius ?? 0.4, packedBloom, bloomQuality);
  }
  const bloomIntensity: 0 | 1 | 'camera' = hasLensFlare
    ? 1
    : bloom?.enabled === true
      ? 'camera'
      : 0;
  const outputGamut: 'srgb' | 'display-p3' =
    input.camera.outputColorSpace === 'display-p3' ? 'display-p3' : 'srgb';
  const flags = resolveV2PackPolicyFlags(input, route);
  const basePolicy = {
    bloomIntensity,
    tonemapCode,
    outputGamut,
    ditherPolicy: flags.ditherPolicy,
    premultipliedAlpha: resolveOutputPremultipliedAlpha(input.camera, input.premultipliedAlpha),
    lutStrength: input.camera.outputEffects?.colorLutStrength ?? 1.0,
    sharpen: input.camera.sharpen ?? 0,
    sampleTimeSeconds: input.elapsedSeconds ?? 0,
  };
  packStandardOutputV2Params(v2GradeScratch.f32, v2GradeScratch.u32, input.camera, {
    ...basePolicy,
    linearGrade: flags.gradeLinear,
    finishInGrade: flags.gradeFinish,
  });
  packStandardOutputV2Params(v2EncodeScratch.f32, v2EncodeScratch.u32, input.camera, {
    ...basePolicy,
    bloomIntensity: 0,
    linearGrade: false,
    finishInGrade: flags.encodeFinish,
  });
  packStandardOutputV2Params(v2FinalScratch.f32, v2FinalScratch.u32, input.camera, {
    ...basePolicy,
    bloomIntensity: 0,
    linearGrade: false,
    finishInGrade: true,
  });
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
