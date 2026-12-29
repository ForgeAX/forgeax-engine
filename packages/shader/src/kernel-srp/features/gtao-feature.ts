// Horizon-Based Ground-Truth Ambient Occlusion (GTAO, Jimenez 2016 / UE 5.8.1) KernelRenderFeature:
//   Pass 1: Multi-slice cosine-weighted horizon integration with 4x4 spatial-temporal noise & smooth thickness attenuation
//   Pass 2a: Horizontal 5-tap plane-aware bilateral spatial filter (rg16float AO + view_z)
//   Pass 2b: Vertical 5-tap plane-aware bilateral spatial filter + optional TemporalHistoryPool neighborhood-clamped accumulation
//   Pass 3: Plane-aware 2x2 bilateral upsample + UE 5.x MultiBounceAO scene color modulation (in `createGtaoKernelFeature`)
// Single authority consumed by both `KernelStandardSceneRenderer` and Three.js Direct `GTAONode`.

import {
  buildGtaoApplyWgsl,
  buildGtaoDenoiseWgsl,
  buildGtaoHorizonWgsl,
  GTAO_DENOISE_H_WGSL,
  GTAO_DENOISE_V_WGSL,
} from '../../kernel/features-wgsl/gtao.js';
import {
  buildCoarseForwardSsaoWgsl,
  buildFullDepthForwardSsaoUpsampleWgsl,
  buildFullDepthForwardSsaoWgsl,
  buildScaledForwardSsaoResolveWgsl,
  buildScaledForwardSsaoWgsl,
  type ForwardSsaoHzbEncoding,
  HDRP_SCREEN_SSAO_FULL_DEPTH_WGSL,
  toCompactAoNormalLayoutWgsl,
  toPortableGtaoRasterWgsl,
} from '../../kernel/features-wgsl/ssao.js';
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
  HDRP_SCREEN_SSAO_FULL_DEPTH_UPSAMPLE_WGSL,
  HDRP_SCREEN_SSAO_FULL_NORMAL_UPSAMPLE_WGSL,
  HDRP_SCREEN_SSAO_FULL_NORMAL_WGSL,
  HDRP_SCREEN_SSAO_SETUP_COARSE_WGSL,
  HDRP_SCREEN_SSAO_SETUP_DEPTH_WGSL,
  HDRP_SCREEN_SSAO_SETUP_WGSL,
  HDRP_SCREEN_SSAO_SMOOTH_WGSL,
} from '../../ssao-gtao-wgsl.js';
import {
  addKernelDepthPyramidPasses,
  buildKernelDepthPyramidPlan,
  createKernelDepthPyramidShaders,
  destroyKernelDepthPyramidShaders,
  invertKernelProjectionMat4,
  type KernelDepthPyramidGraphOutput,
  type KernelDepthPyramidShaders,
  readKernelDepthPyramidPlan,
  SHARED_VIEW_HZB_EXTRA_KEY,
  standardAoHzbLevels,
} from '../depth-pyramid.js';
import { type GtaoNormalEncoding, gtaoNormalEncodingCode } from '../feature-keys.js';
import {
  FORWARD_SCREEN_DATA_EXTRA_KEY,
  FORWARD_SCREEN_SURFACE_EXTRA_KEY,
} from '../forward-screen-data.js';
import type {
  KernelAssetApi,
  KernelGraphTextureHandle,
  KernelGraphTextureRef,
  KernelRenderFeature,
  KernelRenderFeatureStage,
  KernelRenderGraphBuilderLike,
  MutableKernelPipelineTargets,
} from '../kernel-interfaces.js';
import type { BindingSetId, ShaderProgramId, TextureOrTempId } from '../kernel-primitives.js';
import {
  type KernelError,
  ok,
  type Result,
  TEXTURE_FORMAT_R8_UNORM,
} from '../kernel-primitives.js';
import { kernelMat4Invert, kernelMat4Multiply, packViewUnprojectParams } from '../math.js';
import type { TemporalHistoryPool, TemporalHistorySlot } from '../temporal-history.js';
import type { KernelStandardFrameInput, KernelStandardPipelineFrame } from '../types.js';

export {
  buildGtaoApplyWgsl,
  buildGtaoDenoiseWgsl,
  buildGtaoHorizonWgsl,
  type GtaoNormalEncoding,
  gtaoNormalEncodingCode,
  HDRP_SCREEN_SSAO_FULL_DEPTH_WGSL,
};

export const FORWARD_SCREEN_AO_EXTRA_KEY = 'forwardScreenAo' as const;
const IDENTITY_MAT4 = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);

/** Computes inverse of a column-major 4x4 projection matrix (finite/infinite Reverse-Z, jittered perspective, or ortho). */
export function invertProjectionMat4(proj: Float32Array | undefined, out: Float32Array): void {
  invertKernelProjectionMat4(proj, out);
}

export interface GtaoGpuResources {
  readonly horizonShader: ShaderProgramId;
  readonly horizonMsaaShader: ShaderProgramId;
  readonly denoiseHShader: ShaderProgramId;
  readonly denoiseShader: ShaderProgramId;
  readonly applyShader: ShaderProgramId;
  readonly applyMsaaShader: ShaderProgramId;
  readonly outputFormat: GPUTextureFormat;
  readonly applyFormat: GPUTextureFormat;
  dispose(): void;
}

export function createGtaoGpuResources(
  assets: KernelAssetApi,
  outputFormat: GPUTextureFormat = 'rgba16float',
  applyFormat: GPUTextureFormat = 'rgba16float',
  supportsMsaaDepth = true,
): Result<GtaoGpuResources, KernelError> {
  const horizonRes = assets.registerShaderProgram({
    code: buildGtaoHorizonWgsl(false),
    vertexEntryPoint: 'vs_main',
    fragmentEntryPoint: 'fs_main',
    layoutFamilyId: 0,
    colorFormats: ['rg16float'],
    label: 'kernel.gtao.horizon',
  });
  if (!horizonRes.ok) return horizonRes;

  const denoiseHRes = assets.registerShaderProgram({
    code: GTAO_DENOISE_H_WGSL,
    vertexEntryPoint: 'vs_main',
    fragmentEntryPoint: 'fs_main',
    layoutFamilyId: 0,
    colorFormats: ['rg16float'],
    label: 'kernel.gtao.denoise-h',
  });
  if (!denoiseHRes.ok) return denoiseHRes;

  const denoiseRes = assets.registerShaderProgram({
    code: GTAO_DENOISE_V_WGSL,
    vertexEntryPoint: 'vs_main',
    fragmentEntryPoint: 'fs_main',
    layoutFamilyId: 0,
    colorFormats: [outputFormat],
    label: 'kernel.gtao.denoise-v',
  });
  if (!denoiseRes.ok) return denoiseRes;

  const applyRes = assets.registerShaderProgram({
    code: buildGtaoApplyWgsl(false),
    vertexEntryPoint: 'vs_main',
    fragmentEntryPoint: 'fs_main',
    layoutFamilyId: 0,
    colorFormats: [applyFormat],
    label: 'kernel.gtao.apply',
  });
  if (!applyRes.ok) return applyRes;

  // Register MSAA (`texture_depth_multisampled_2d`) variants lazily so WebGL2 init never fails.
  let horizonMsaaId: ShaderProgramId | undefined;
  let horizonMsaaAttempted = false;
  let applyMsaaId: ShaderProgramId | undefined;
  let applyMsaaAttempted = false;

  const resolveHorizonMsaa = (): ShaderProgramId => {
    if (!supportsMsaaDepth) return horizonRes.value;
    if (!horizonMsaaAttempted) {
      horizonMsaaAttempted = true;
      const res = assets.registerShaderProgram({
        code: buildGtaoHorizonWgsl(true),
        vertexEntryPoint: 'vs_main',
        fragmentEntryPoint: 'fs_main',
        layoutFamilyId: 0,
        colorFormats: ['rg16float'],
        label: 'kernel.gtao.horizon.msaa',
      });
      if (res.ok) horizonMsaaId = res.value;
    }
    return horizonMsaaId ?? horizonRes.value;
  };

  const resolveApplyMsaa = (): ShaderProgramId => {
    if (!supportsMsaaDepth) return applyRes.value;
    if (!applyMsaaAttempted) {
      applyMsaaAttempted = true;
      const res = assets.registerShaderProgram({
        code: buildGtaoApplyWgsl(true),
        vertexEntryPoint: 'vs_main',
        fragmentEntryPoint: 'fs_main',
        layoutFamilyId: 0,
        colorFormats: [applyFormat],
        label: 'kernel.gtao.apply.msaa',
      });
      if (res.ok) applyMsaaId = res.value;
    }
    return applyMsaaId ?? applyRes.value;
  };

  return ok({
    horizonShader: horizonRes.value,
    get horizonMsaaShader(): ShaderProgramId {
      return resolveHorizonMsaa();
    },
    denoiseHShader: denoiseHRes.value,
    denoiseShader: denoiseRes.value,
    applyShader: applyRes.value,
    get applyMsaaShader(): ShaderProgramId {
      return resolveApplyMsaa();
    },
    outputFormat,
    applyFormat,
    dispose() {
      // Shader programs are owned by the kernel asset table and destroyed on kernel dispose.
    },
  });
}

export interface GtaoPassConfig {
  readonly radius?: number | undefined;
  readonly thickness?: number | undefined;
  readonly intensity?: number | undefined;
  readonly fadeDistance?: number | undefined;
  readonly fadeRadius?: number | undefined;
  readonly sliceCount?: number | undefined;
  readonly stepsPerSide?: number | undefined;
  readonly temporalBlend?: number | undefined;
  readonly depthSensitivity?: number | undefined;
  readonly spatialFilter?: boolean | undefined;
  readonly scale?: number | undefined;
  readonly normalEncoding?: GtaoNormalEncoding | undefined;
  readonly useGBufferNormal?: boolean | undefined;
}

export interface GtaoRuntimeParams {
  readonly radius?: number | undefined;
  readonly thickness?: number | undefined;
  readonly intensity?: number | undefined;
  readonly strength?: number | undefined;
  readonly temporalBlend?: number | undefined;
  readonly spatialFilter?: boolean | undefined;
  readonly sliceCount?: number | undefined;
  readonly stepsPerSide?: number | undefined;
  readonly useGBufferNormal?: boolean | undefined;
}

export const GTAO_HORIZON_UNIFORM_FLOATS = 40;

export interface PackGtaoHorizonUniformsInput {
  readonly proj?: Float32Array | undefined;
  readonly view?: Float32Array | undefined;
  readonly width: number;
  readonly height: number;
  readonly radius?: number | undefined;
  readonly thickness?: number | undefined;
  readonly intensity?: number | undefined;
  readonly fadeDistance?: number | undefined;
  readonly fadeRadius?: number | undefined;
  readonly frameIndex?: number | undefined;
  readonly useGBufferNormal: boolean;
  readonly sliceCount?: number | undefined;
  readonly stepsPerSide?: number | undefined;
  readonly normalEncodingCode?: number | undefined;
}

/** Single-authority packer for `GtaoUniforms` (40 floats = 160 bytes). */
export function packGtaoHorizonUniforms(
  input: PackGtaoHorizonUniformsInput,
  out: Float32Array,
): Float32Array {
  packViewUnprojectParams(input.proj, out, 0);
  out[8] = input.fadeDistance !== undefined && input.fadeDistance > 0 ? input.fadeDistance : 0;
  out[9] =
    input.fadeRadius !== undefined && input.fadeRadius > 0
      ? input.fadeRadius
      : Math.max((input.fadeDistance ?? 0) * 0.25, 1e-4);
  out[10] = 0;
  out[11] = 0;
  out[12] = input.radius ?? 0.65;
  out[13] = input.thickness ?? 1.5;
  out[14] = input.intensity ?? 1.25;
  out[15] = input.frameIndex ?? 0;
  const w = Math.max(1, input.width);
  const h = Math.max(1, input.height);
  out[16] = w;
  out[17] = h;
  out[18] = 1 / w;
  out[19] = 1 / h;
  out[20] = input.useGBufferNormal ? 1 : 0;
  out[21] = input.sliceCount ?? 3;
  out[22] = input.stepsPerSide ?? 4;
  out[23] = input.normalEncodingCode ?? 0;
  if (input.view !== undefined && input.view.length >= 16) {
    out.set(input.view.subarray(0, 16), 24);
  } else {
    out.set(IDENTITY_MAT4, 24);
  }
  return out;
}

export interface InstallGtaoPassesOptions<TFrame> {
  readonly prefix: string;
  readonly depthView: KernelGraphTextureRef;
  readonly normalTexture?: KernelGraphTextureHandle | undefined;
  readonly fallbackTexture: KernelGraphTextureHandle;
  readonly destination: KernelGraphTextureHandle;
  readonly resources: GtaoGpuResources;
  readonly config?: GtaoPassConfig | undefined;
  readonly getProjection?: (frame: TFrame) => Float32Array | undefined;
  readonly getView?: (frame: TFrame) => Float32Array | undefined;
  readonly getScreenSize: (frame: TFrame) => readonly [number, number];
  readonly isMsaaDepth?: (frame: TFrame) => boolean;
  readonly isTemporalJitterActive?: (frame: TFrame) => boolean;
  readonly historyPool?: TemporalHistoryPool | undefined;
  readonly historyKey?: string | undefined;
  /** Optional callback receiving the half-res `rg16float` raw AO + view_z handle for bilateral upsampling. */
  readonly onRawAo?: (handle: KernelGraphTextureHandle) => void;
}

function installGtaoTemporalDenoise<TFrame>(
  builder: KernelRenderGraphBuilderLike<TFrame>,
  options: InstallGtaoPassesOptions<TFrame>,
  rawAo: KernelGraphTextureHandle,
  scale: number,
): Result<void, KernelError> {
  const {
    prefix,
    destination,
    resources,
    config,
    getScreenSize,
    isTemporalJitterActive,
    historyPool,
    historyKey,
  } = options;
  const scaleOpt = scale !== 1 ? { scale } : {};
  const denoiseHRes = builder.createTexture(`${prefix}.denoise-h`, {
    format: 'rg16float',
    ...scaleOpt,
  });
  if (!denoiseHRes.ok) return denoiseHRes;
  const tempAo = denoiseHRes.value;

  const denoiseHUboF32 = new Float32Array(4);
  const denoiseHUboBytes = new Uint8Array(denoiseHUboF32.buffer);
  let denoiseHBg = 0;
  const denoiseHPass = builder.addRasterPass(`${prefix}.denoise-h`, {
    reads: [rawAo],
    colorAttachments: [
      { target: tempAo, loadOp: 'clear', storeOp: 'store', clearColor: [1, 10000, 0, 1] },
    ],
    prepare: (_frame, res) => {
      denoiseHUboF32[0] = 0;
      denoiseHUboF32[1] = config?.depthSensitivity ?? 12.0;
      denoiseHUboF32[2] = config?.spatialFilter === false ? 0 : 1;
      denoiseHUboF32[3] = 0;
      const uboSlice = res.writeUniform(denoiseHUboBytes);
      const b = res.beginBindingSet();
      b.bindUniformSlice(0, uboSlice.offset, uboSlice.length);
      res.bindTexture(b, 1, rawAo);
      denoiseHBg = b.finish();
    },
    encode: (pass) => {
      pass.drawFullscreen(resources.denoiseHShader, denoiseHBg as BindingSetId);
    },
  });
  if (!denoiseHPass.ok) return denoiseHPass;
  const denoiseUboF32 = new Float32Array(4);
  const denoiseUboBytes = new Uint8Array(denoiseUboF32.buffer);

  if (historyPool !== undefined) {
    const hKey = historyKey ?? `${prefix}.history`;
    let activeSlot: TemporalHistorySlot | undefined;
    const resolveSlot = (frame: TFrame): TemporalHistorySlot | undefined => {
      const [w, h] = getScreenSize(frame);
      const slotRes = historyPool.acquire(hKey, {
        width: Math.max(1, Math.round(w * scale)),
        height: Math.max(1, Math.round(h * scale)),
        format: resources.outputFormat,
        labelPrefix: 'gtao-history-',
      });
      activeSlot = slotRes.ok ? slotRes.value : undefined;
      return activeSlot;
    };

    const rRes = builder.importTexture(
      `${prefix}.history-read`,
      { format: resources.outputFormat },
      (frame) => resolveSlot(frame)?.read ?? (0 as never),
    );
    if (!rRes.ok) return rRes;
    const historyReadHandle = rRes.value;

    const wRes = builder.importTexture(
      `${prefix}.history-write`,
      { format: resources.outputFormat },
      (frame) => resolveSlot(frame)?.write ?? (0 as never),
    );
    if (!wRes.ok) return wRes;
    const historyWriteHandle = wRes.value;

    let denoiseBg = 0;
    const storeHistoryDepth =
      resources.outputFormat === 'rgba16float' || resources.outputFormat === 'rgba32float';
    const denoisePass = builder.addRasterPass(`${prefix}.denoise`, {
      reads: [tempAo, historyReadHandle],
      colorAttachments: [
        {
          target: historyWriteHandle,
          loadOp: 'clear',
          storeOp: 'store',
          clearColor: [1, 1, 1, storeHistoryDepth ? 10000 : 1],
        },
      ],
      prepare: (frame, res) => {
        const temporalActive =
          isTemporalJitterActive === undefined ? true : isTemporalJitterActive(frame);
        const canBlend = activeSlot?.historyValid === true && temporalActive;
        denoiseUboF32[0] = canBlend ? (config?.temporalBlend ?? 0.25) : 0;
        denoiseUboF32[1] = config?.depthSensitivity ?? 12.0;
        denoiseUboF32[2] = storeHistoryDepth ? 1 : 0;
        denoiseUboF32[3] = 0;
        const uboSlice = res.writeUniform(denoiseUboBytes);
        const b = res.beginBindingSet();
        b.bindUniformSlice(0, uboSlice.offset, uboSlice.length);
        res.bindTexture(b, 1, tempAo);
        res.bindTexture(b, 2, historyReadHandle);
        denoiseBg = b.finish();
      },
      encode: (pass) => {
        pass.drawFullscreen(resources.denoiseShader, denoiseBg as BindingSetId);
      },
    });
    if (!denoisePass.ok) return denoisePass;

    return builder.addCopyTexturePass(`${prefix}.history-out`, {
      source: historyWriteHandle,
      destination,
      width: (frame) => Math.max(1, Math.round(getScreenSize(frame)[0] * scale)),
      height: (frame) => Math.max(1, Math.round(getScreenSize(frame)[1] * scale)),
    });
  }

  let denoiseBg = 0;
  return builder.addRasterPass(`${prefix}.denoise`, {
    reads: [tempAo],
    colorAttachments: [
      { target: destination, loadOp: 'clear', storeOp: 'store', clearColor: [1, 1, 1, 1] },
    ],
    prepare: (_frame, res) => {
      denoiseUboF32[0] = 0;
      denoiseUboF32[1] = config?.depthSensitivity ?? 12.0;
      denoiseUboF32[2] = config?.spatialFilter === false ? 0 : 1;
      denoiseUboF32[3] = 0;
      const uboSlice = res.writeUniform(denoiseUboBytes);
      const b = res.beginBindingSet();
      b.bindUniformSlice(0, uboSlice.offset, uboSlice.length);
      res.bindTexture(b, 1, tempAo);
      res.bindTexture(b, 2, tempAo);
      denoiseBg = b.finish();
    },
    encode: (pass) => {
      pass.drawFullscreen(resources.denoiseShader, denoiseBg as BindingSetId);
    },
  });
}

/**
 * Installs the 2-pass horizon-based GTAO (`horizon` -> `bilateral + temporal denoise`)
 * into any `KernelRenderGraphBuilderLike`, writing the denoised AO texture into `destination`.
 */
export function installGtaoPasses<TFrame>(
  builder: KernelRenderGraphBuilderLike<TFrame>,
  options: InstallGtaoPassesOptions<TFrame>,
): Result<void, KernelError> {
  const {
    prefix,
    depthView,
    normalTexture,
    fallbackTexture,
    resources,
    config,
    getProjection,
    getView,
    getScreenSize,
    isMsaaDepth,
    isTemporalJitterActive,
  } = options;
  const scale = config?.scale ?? 1;
  const scaleOpt = scale !== 1 ? { scale } : {};

  const rawAoRes = builder.createTexture(`${prefix}.raw`, {
    format: 'rg16float',
    ...scaleOpt,
  });
  if (!rawAoRes.ok) return rawAoRes;
  const rawAo = rawAoRes.value;
  options.onRawAo?.(rawAo);

  const horizonUboF32 = new Float32Array(GTAO_HORIZON_UNIFORM_FLOATS);
  const horizonUboBytes = new Uint8Array(horizonUboF32.buffer);
  let frameCounter = 0;
  let lastProjJitterX = Number.NaN;
  let lastProjJitterY = Number.NaN;

  let horizonBg = 0;
  const horizonReads: KernelGraphTextureRef[] = [depthView];
  if (normalTexture !== undefined) horizonReads.push(normalTexture);
  else horizonReads.push(fallbackTexture);

  const horizonPass = builder.addRasterPass(`${prefix}.horizon`, {
    reads: horizonReads,
    colorAttachments: [
      { target: rawAo, loadOp: 'clear', storeOp: 'store', clearColor: [1, 10000, 0, 1] },
    ],
    prepare: (frame, res) => {
      const [w, h] = getScreenSize(frame);
      const proj = getProjection?.(frame);
      const jx = proj?.[8] ?? 0;
      const jy = proj?.[9] ?? 0;
      const jitterChanged =
        Number.isFinite(lastProjJitterX) &&
        (Math.abs(jx - lastProjJitterX) > 1e-7 || Math.abs(jy - lastProjJitterY) > 1e-7);
      lastProjJitterX = jx;
      lastProjJitterY = jy;
      const temporalJitter =
        options.historyPool !== undefined &&
        (config?.temporalBlend ?? 0.25) > 0 &&
        (isTemporalJitterActive === undefined ? jitterChanged : isTemporalJitterActive(frame));
      if (temporalJitter) {
        frameCounter = (frameCounter + 1) % 6;
      } else {
        frameCounter = 0;
      }
      const normalEncodingCode = gtaoNormalEncodingCode(config?.normalEncoding);
      packGtaoHorizonUniforms(
        {
          proj,
          view: getView?.(frame),
          width: Math.max(1, Math.round(w * scale)),
          height: Math.max(1, Math.round(h * scale)),
          radius: config?.radius,
          thickness: config?.thickness,
          intensity: config?.intensity,
          fadeDistance: config?.fadeDistance,
          fadeRadius: config?.fadeRadius,
          frameIndex: temporalJitter ? frameCounter : 0,
          useGBufferNormal: normalTexture !== undefined && config?.useGBufferNormal !== false,
          sliceCount: config?.sliceCount,
          stepsPerSide: config?.stepsPerSide,
          normalEncodingCode,
        },
        horizonUboF32,
      );

      const uboSlice = res.writeUniform(horizonUboBytes);
      const b = res.beginBindingSet();
      b.bindUniformSlice(0, uboSlice.offset, uboSlice.length);
      res.bindTexture(b, 1, depthView);
      res.bindTexture(b, 2, normalTexture ?? fallbackTexture);
      horizonBg = b.finish();
    },
    encode: (pass, frame) => {
      const shader =
        isMsaaDepth?.(frame) === true ? resources.horizonMsaaShader : resources.horizonShader;
      pass.drawFullscreen(shader, horizonBg as BindingSetId);
    },
  });
  if (!horizonPass.ok) return horizonPass;

  return installGtaoTemporalDenoise(builder, options, rawAo, scale);
}

export type GtaoKernelFeatureMode = 'bridge' | 'hdrp-prelighting' | 'legacy-after-opaque';

export interface GtaoKernelFeatureOptions extends GtaoPassConfig {
  readonly name?: string | undefined;
  readonly stage?: KernelRenderFeatureStage | undefined;
  /**
   * Execution mode for `createGtaoKernelFeature`:
   * - `'bridge'` (forced automatically whenever `stage` is `'before-post' | 'after-transparent' | 'post'`):
   *   retires post-transparent hand-written GTAO into a zero-pass config carrier feeding pre-lighting / pre-opaque HDRP GTAO.
   * - `'hdrp-prelighting'`: bridges pre-lighting `deferredAo` directly into `addKernelDeferredGtaoPasses`.
   * - `'legacy-after-opaque'`: standalone `after-opaque` fallback when unified HDRP AO is absent.
   */
  readonly mode?: GtaoKernelFeatureMode | undefined;
  readonly hdrFormat?: GPUTextureFormat | undefined;
  readonly strength?: number | undefined;
  /** Enable UE 5.x / Jimenez 2016 MultiBounceAO colored crevice lift (default: true). */
  readonly multiBounce?: boolean | undefined;
  readonly historyPool?: TemporalHistoryPool | undefined;
  /** Whether backend supports `texture_depth_multisampled_2d` (false on WebGL2). */
  readonly supportsMsaaDepth?: boolean | undefined;
  /** Whether backend supports compute shaders when bridging into unified HDRP GTAO. */
  readonly supportsCompute?: boolean | undefined;
  /** True when Deferred GBuffer uses compact `standard-gbuffer/4` (`r32uint` `gbuffer-a`). */
  readonly compactGbuffer?: boolean | undefined;
  /** Optional pre-registered HDRP AO shaders for direct pre-lighting HDRP GTAO bridging. */
  readonly hdrpAoShaders?: KernelHdrpAoShaders | undefined;
  /** Optional pre-registered HZB shaders for direct pre-lighting HDRP GTAO bridging. */
  readonly hzbShaders?: KernelDepthPyramidShaders | undefined;
  readonly enabled?: boolean | undefined;
}

export type GtaoDynamicConfig = Pick<
  GtaoKernelFeatureOptions,
  | 'radius'
  | 'thickness'
  | 'intensity'
  | 'fadeDistance'
  | 'fadeRadius'
  | 'sliceCount'
  | 'stepsPerSide'
  | 'temporalBlend'
  | 'depthSensitivity'
  | 'normalEncoding'
  | 'strength'
  | 'multiBounce'
>;

export interface GtaoKernelFeatureHandle {
  readonly feature: KernelRenderFeature<KernelStandardPipelineFrame>;
  /** True when post-transparent GTAO was retired into a config bridge / no-op. */
  readonly isRetiredPostTransparent?: boolean | undefined;
  setParams(params: GtaoRuntimeParams): void;
  setConfig?(next: GtaoDynamicConfig): void;
  /** Translates live GTAO config into unified pre-lighting HDRP Deferred GTAO settings. */
  toHdrpDeferredAoConfig?(): NonNullable<KernelStandardFrameInput['deferredAo']>;
  /** Translates live GTAO config into unified pre-opaque Forward AO settings. */
  toForwardAoConfig?(): NonNullable<KernelStandardPipelineFrame['forwardAoConfig']>;
  dispose(): void;
}

// Four-channel half-float stores denoised visibility in .rgb and linear view_z in .a for
// relative depth-disocclusion rejection while keeping temporal rounding well below 1/255.
const GTAO_VISIBILITY_FORMAT: GPUTextureFormat = 'rgba16float';

function isRetiredPostTransparentStage(stage: KernelRenderFeatureStage | undefined): boolean {
  return stage === 'before-post' || stage === 'after-transparent' || stage === 'post';
}

function isUnifiedAoAlreadyOwned(
  extras: Readonly<Record<string, KernelGraphTextureHandle>> | undefined,
): boolean {
  if (extras === undefined) return false;
  return (
    extras.deferredAoWritten !== undefined ||
    extras[FORWARD_SCREEN_AO_EXTRA_KEY] !== undefined ||
    extras[FORWARD_SCREEN_DATA_EXTRA_KEY] !== undefined ||
    extras[FORWARD_SCREEN_SURFACE_EXTRA_KEY] !== undefined ||
    extras['forward-screen-data'] !== undefined ||
    extras['forward-directional-shadow'] !== undefined
  );
}

/** Translates a `GtaoKernelFeatureOptions` config into unified pre-lighting HDRP Deferred GTAO settings. */
export function toHdrpDeferredAoConfig(
  config: GtaoKernelFeatureOptions,
): NonNullable<KernelStandardFrameInput['deferredAo']> {
  const radius = config.radius ?? 0.65;
  const thickness = config.thickness ?? 1.5;
  const temporalBlend = config.temporalBlend ?? 0.25;
  return {
    enabled: config.enabled !== false,
    method: 'gtao',
    radius,
    falloffEnd: radius,
    intensity: config.intensity ?? 1.25,
    fadeDistance: config.fadeDistance ?? 80.0,
    fadeRadius: config.fadeRadius ?? 50.0,
    thicknessBlend: Math.max(0, Math.min(1, thickness * 0.35)),
    spatialFilter: config.spatialFilter !== false,
    temporalFilter: temporalBlend > 0,
    temporalBlendWeight: Math.max(0.02, Math.min(1, 1 - temporalBlend)),
    downsample: (config.scale ?? 1) <= 0.55,
    useNormals: config.useGBufferNormal !== false,
    execution: config.supportsCompute === false ? 'fragment' : 'compute',
  };
}

/** Translates a `GtaoKernelFeatureOptions` config into pre-opaque Forward AO settings. */
export function toForwardAoConfig(
  config: GtaoKernelFeatureOptions,
): NonNullable<KernelStandardPipelineFrame['forwardAoConfig']> {
  return {
    radius: config.radius ?? 0.65,
    intensity: config.intensity ?? 1.25,
    thickness: config.thickness ?? 1.5,
    method: 'gtao',
  };
}

function applyGtaoRuntimeParams(
  liveConfig: { -readonly [K in keyof GtaoKernelFeatureOptions]: GtaoKernelFeatureOptions[K] },
  params: GtaoRuntimeParams,
): void {
  if (params.radius !== undefined) liveConfig.radius = params.radius;
  if (params.thickness !== undefined) liveConfig.thickness = params.thickness;
  if (params.intensity !== undefined) liveConfig.intensity = params.intensity;
  if (params.strength !== undefined) liveConfig.strength = params.strength;
  if (params.temporalBlend !== undefined) liveConfig.temporalBlend = params.temporalBlend;
  if (params.spatialFilter !== undefined) liveConfig.spatialFilter = params.spatialFilter;
  if (params.sliceCount !== undefined) liveConfig.sliceCount = params.sliceCount;
  if (params.stepsPerSide !== undefined) liveConfig.stepsPerSide = params.stepsPerSide;
  if (params.useGBufferNormal !== undefined) liveConfig.useGBufferNormal = params.useGBufferNormal;
}

function installUnifiedDeferredGtaoBridge(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  targets: Parameters<KernelRenderFeature<KernelStandardPipelineFrame>['install']>[1],
  ensureHzbShaders: () => Result<KernelDepthPyramidShaders, KernelError>,
  liveConfig: GtaoKernelFeatureOptions,
  deferredAo: KernelGraphTextureHandle,
  sourceDepth: KernelGraphTextureHandle,
  normalPacked: KernelGraphTextureHandle,
  hdrpAoShaders: KernelHdrpAoShaders,
): Result<void, KernelError> {
  const supportsCompute = liveConfig.supportsCompute ?? false;
  const extent = targets.sceneExtent;
  const width = extent?.width ?? 64;
  const height = extent?.height ?? 64;
  const existingHzbTex = targets.extras?.[SHARED_VIEW_HZB_EXTRA_KEY];
  let hzb: KernelDepthPyramidGraphOutput;
  if (existingHzbTex !== undefined) {
    const plan =
      readKernelDepthPyramidPlan(targets) ??
      buildKernelDepthPyramidPlan(width, height, {
        paddedView: true,
        mipLevelLimit: standardAoHzbLevels({ renderPath: 'deferred', aoMethod: 'gtao' }),
      });
    const levelViews = plan.levels.map((l) =>
      builder.view(existingHzbTex, { baseMipLevel: l.level, mipLevelCount: 1 }),
    );
    hzb = {
      texture: existingHzbTex,
      pyramidView: builder.view(existingHzbTex, {
        baseMipLevel: 0,
        mipLevelCount: plan.mipLevelCount,
      }),
      levelViews,
      plan,
      reduction: 'furthest',
      execution: supportsCompute ? 'compute' : 'fragment',
    };
  } else {
    const hzbShadersRes = ensureHzbShaders();
    if (!hzbShadersRes.ok) return hzbShadersRes;
    const hzbRes = addKernelDepthPyramidPasses(builder, {
      label: SHARED_VIEW_HZB_EXTRA_KEY,
      depth: sourceDepth,
      width,
      height,
      paddedView: true,
      mipLevelLimit: standardAoHzbLevels({ renderPath: 'deferred', aoMethod: 'gtao' }),
      supportsCompute,
      shaders: hzbShadersRes.value,
      targets: targets as MutableKernelPipelineTargets,
    });
    if (!hzbRes.ok) return hzbRes;
    hzb = hzbRes.value;
    targets.setExtra?.(SHARED_VIEW_HZB_EXTRA_KEY, hzb.texture);
  }

  const sceneTemporal =
    targets.extras?.deferredGbufTemporal ??
    targets.extras?.deferredTemporal ??
    targets.extras?.sceneTemporal ??
    targets.extras?.sceneVelocity;
  const gtaoRes = addKernelDeferredGtaoPasses(builder, {
    mainDepth: sourceDepth,
    normalPacked,
    sceneTemporal,
    destination: deferredAo,
    hzb,
    width,
    height,
    compactGbuffer: liveConfig.compactGbuffer,
    spatialFilter: liveConfig.spatialFilter,
    temporalFilter: (liveConfig.temporalBlend ?? 0.25) > 0 && liveConfig.historyPool !== undefined,
    downsample: (liveConfig.scale ?? 1) <= 0.55,
    useNormals: liveConfig.useGBufferNormal !== false,
    useCompute: supportsCompute,
    historyPool: liveConfig.historyPool,
    shaders: hdrpAoShaders,
  });
  if (!gtaoRes.ok) return gtaoRes;
  targets.setExtra?.('deferredAoWritten', deferredAo);
  return ok(undefined);
}

/**
 * Creates a GTAO `KernelRenderFeature` bridging into unified pre-lighting / pre-opaque HDRP GTAO.
 * Post-transparent (`stage: 'before-post' | 'after-transparent' | 'post'`) and `'bridge'` modes
 * are retired into a zero-pass config carrier (`E-P0-6`); when unified HDRP GTAO or Forward Screen
 * AO already owns AO, installation is a clean no-op.
 */
export function createGtaoKernelFeature(
  assets: KernelAssetApi,
  options: GtaoKernelFeatureOptions = {},
): Result<GtaoKernelFeatureHandle, KernelError> {
  const prefix = options.name ?? 'kernel.gtao';
  const stage = options.stage ?? 'after-opaque';
  const retiredPostTransparent =
    options.mode === 'bridge' || isRetiredPostTransparentStage(options.stage);
  const liveConfig: {
    -readonly [K in keyof GtaoKernelFeatureOptions]: GtaoKernelFeatureOptions[K];
  } = {
    ...options,
  };

  if (retiredPostTransparent) {
    const bridgeFeature: KernelRenderFeature<KernelStandardPipelineFrame> & {
      readonly isZeroPassBridge: true;
    } = {
      name: prefix,
      stage,
      enabled: options.enabled ?? true,
      samplesSceneColorOnly: true,
      isZeroPassBridge: true,
      install() {
        // Post-transparent hand-written GTAO is retired (`E-P0-6`): unified pre-lighting /
        // pre-opaque HDRP GTAO consumes `toHdrpDeferredAoConfig()` / `toForwardAoConfig()`.
        return ok(undefined);
      },
    };
    return ok({
      feature: bridgeFeature,
      isRetiredPostTransparent: true,
      setParams(params) {
        applyGtaoRuntimeParams(liveConfig, params);
      },
      setConfig(next: GtaoDynamicConfig) {
        Object.assign(liveConfig, next);
      },
      toHdrpDeferredAoConfig: () => toHdrpDeferredAoConfig(liveConfig),
      toForwardAoConfig: () => toForwardAoConfig(liveConfig),
      dispose() {
        // Bridge mode allocates zero GPU resources.
      },
    });
  }

  const hdrFormat = options.hdrFormat ?? 'rgba16float';
  const gpuRes = createGtaoGpuResources(
    assets,
    GTAO_VISIBILITY_FORMAT,
    hdrFormat,
    options.supportsMsaaDepth !== false,
  );
  if (!gpuRes.ok) return gpuRes;
  const resources = gpuRes.value;
  let ownedHzbShaders: KernelDepthPyramidShaders | undefined;
  const ensureHzbShaders = (): Result<KernelDepthPyramidShaders, KernelError> => {
    if (liveConfig.hzbShaders !== undefined) return ok(liveConfig.hzbShaders);
    if (ownedHzbShaders !== undefined) return ok(ownedHzbShaders);
    const created = createKernelDepthPyramidShaders(
      assets,
      liveConfig.supportsCompute ?? false,
      liveConfig.supportsCompute ?? false,
      liveConfig.supportsMsaaDepth !== false,
    );
    if (!created.ok) return created;
    ownedHzbShaders = created.value;
    return created;
  };
  const applyUboF32 = new Float32Array(20); // inv_proj(16) + params(4) = 80 bytes
  const applyUboBytes = new Uint8Array(applyUboF32.buffer);

  const resolveGtaoEffectiveScale = (
    sceneScaleInput: number | undefined,
  ): {
    readonly sceneScale: number;
    readonly aoScale: number;
    readonly gtaoConfig: GtaoKernelFeatureOptions;
  } => {
    const sceneScale =
      sceneScaleInput !== undefined && sceneScaleInput < 0.999
        ? Math.max(0.5, Math.min(1, sceneScaleInput))
        : 1;
    const aoScale = (liveConfig.scale ?? 1) * sceneScale;
    const gtaoConfig = sceneScale < 0.999 ? { ...liveConfig, scale: aoScale } : liveConfig;
    return { sceneScale, aoScale, gtaoConfig };
  };

  const installGtaoApplyPass = (
    builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
    targets: Parameters<KernelRenderFeature<KernelStandardPipelineFrame>['install']>[1],
    colorIn: KernelGraphTextureHandle,
    aoOut: KernelGraphTextureHandle,
    rawAoForApply: KernelGraphTextureHandle,
    depthView: KernelGraphTextureRef,
    opaqueDepth: KernelGraphTextureHandle | undefined,
    sceneScale: number,
  ): Result<void, KernelError> => {
    const colorOutRes = builder.createTexture(`${prefix}.lit`, {
      format: hdrFormat,
      ...(sceneScale < 0.999 ? { scale: sceneScale } : {}),
    });
    if (!colorOutRes.ok) return colorOutRes;

    const gbufDiffuse = targets.extras?.gbufDiffuse;
    const diffuseForApply = gbufDiffuse ?? colorIn;
    const applyReads: KernelGraphTextureRef[] = [colorIn, aoOut, rawAoForApply, depthView];
    if (gbufDiffuse !== undefined) applyReads.push(gbufDiffuse);
    let applyBg = 0;
    const applyPass = builder.addRasterPass(`${prefix}.apply`, {
      reads: applyReads,
      colorAttachments: [
        {
          target: colorOutRes.value,
          loadOp: 'clear',
          storeOp: 'store',
          clearColor: [0, 0, 0, 1],
        },
      ],
      prepare: (frame, res) => {
        invertProjectionMat4(frame.camera.proj, applyUboF32);
        applyUboF32[16] =
          frame.camera.skipAmbientOcclusion === true ? 0 : (liveConfig.strength ?? 1.0);
        applyUboF32[17] = liveConfig.depthSensitivity ?? 12.0;
        applyUboF32[18] = liveConfig.multiBounce !== false ? 1 : 0;
        applyUboF32[19] = gbufDiffuse !== undefined ? 1 : 0;
        const uboSlice = res.writeUniform(applyUboBytes);
        const b = res.beginBindingSet();
        b.bindUniformSlice(0, uboSlice.offset, uboSlice.length);
        res.bindTexture(b, 1, colorIn);
        res.bindTexture(b, 2, aoOut);
        res.bindTexture(b, 3, rawAoForApply);
        res.bindTexture(b, 4, depthView);
        res.bindTexture(b, 5, diffuseForApply);
        applyBg = b.finish();
      },
      encode: (pass, frame) => {
        const shader =
          opaqueDepth === undefined && frame.sampleCount === 4 && frame.supportsScene4Bgl
            ? resources.applyMsaaShader
            : resources.applyShader;
        pass.drawFullscreen(shader, applyBg as BindingSetId);
      },
    });
    if (!applyPass.ok) return applyPass;

    targets.setCurrentColor?.(colorOutRes.value);
    return ok(undefined);
  };

  const feature: KernelRenderFeature<KernelStandardPipelineFrame> = {
    name: prefix,
    stage,
    ...(stage === 'after-opaque'
      ? {
          after: ['kernel.projected-decals'],
          before: ['kernel.ssr', 'kernel.opaque-fog', 'kernel.volumetric-cloud'],
        }
      : {}),
    enabled: options.enabled ?? true,
    install(builder, targets) {
      if (isUnifiedAoAlreadyOwned(targets.extras)) {
        return ok(undefined);
      }
      const opaqueDepth =
        targets.extras?.['opaque-depth'] ?? targets.resolvedDepth ?? targets.extras?.resolvedDepth;
      const sourceDepth = opaqueDepth ?? targets.sceneDepth;
      if (sourceDepth === undefined) {
        return ok(undefined);
      }
      const depthView = builder.view(sourceDepth, { aspect: 'depth-only' });
      const { sceneScale, aoScale, gtaoConfig } = resolveGtaoEffectiveScale(targets.sceneScale);
      const isMsaaDepth = (frame: KernelStandardPipelineFrame) =>
        opaqueDepth === undefined && frame.sampleCount === 4 && frame.supportsScene4Bgl;

      const deferredAo = targets.extras?.deferredAo;
      if (deferredAo !== undefined) {
        const packedNormal = targets.extras?.deferredGbufNormalPacked;
        if (options.hdrpAoShaders !== undefined && packedNormal !== undefined) {
          return installUnifiedDeferredGtaoBridge(
            builder,
            targets,
            ensureHzbShaders,
            liveConfig,
            deferredAo,
            sourceDepth,
            packedNormal,
            options.hdrpAoShaders,
          );
        }
        const gtaoRes = installGtaoPasses<KernelStandardPipelineFrame>(builder, {
          prefix,
          depthView,
          normalTexture: targets.extras?.gbufNormal,
          fallbackTexture: targets.sceneColor,
          destination: deferredAo,
          resources,
          config: gtaoConfig,
          getProjection: (frame) => frame.camera.proj,
          getView: (frame) => frame.camera.view,
          getScreenSize: (frame) => [frame.width, frame.height],
          isMsaaDepth,
          isTemporalJitterActive: (frame) => frame.camera.jitterNdc !== undefined,
          historyPool: options.historyPool,
          historyKey: `${prefix}.history`,
        });
        if (!gtaoRes.ok) return gtaoRes;
        targets.setExtra?.('deferredAoWritten', deferredAo);
        return ok(undefined);
      }

      if (options.mode === 'hdrp-prelighting') {
        return ok(undefined);
      }

      const aoOutRes = builder.createTexture(`${prefix}.ao`, {
        format: GTAO_VISIBILITY_FORMAT,
        ...(aoScale < 0.999 ? { scale: aoScale } : {}),
      });
      if (!aoOutRes.ok) return aoOutRes;

      const colorIn = targets.currentColor ?? targets.sceneColor;
      let rawAoHandle: KernelGraphTextureHandle | undefined;
      const gtaoRes = installGtaoPasses<KernelStandardPipelineFrame>(builder, {
        prefix,
        depthView,
        normalTexture: targets.extras?.gbufNormal,
        fallbackTexture: colorIn,
        destination: aoOutRes.value,
        resources,
        config: gtaoConfig,
        getProjection: (frame) => frame.camera.proj,
        getView: (frame) => frame.camera.view,
        getScreenSize: (frame) => [frame.width, frame.height],
        isMsaaDepth,
        isTemporalJitterActive: (frame) => frame.camera.jitterNdc !== undefined,
        historyPool: options.historyPool,
        historyKey: `${prefix}.history`,
        onRawAo: (h) => {
          rawAoHandle = h;
        },
      });
      if (!gtaoRes.ok) return gtaoRes;
      const rawAoForApply = rawAoHandle ?? aoOutRes.value;

      return installGtaoApplyPass(
        builder,
        targets,
        colorIn,
        aoOutRes.value,
        rawAoForApply,
        depthView,
        opaqueDepth,
        sceneScale,
      );
    },
  };

  return ok({
    feature,
    isRetiredPostTransparent: false,
    setParams(params) {
      applyGtaoRuntimeParams(liveConfig, params);
    },
    setConfig(next: GtaoDynamicConfig) {
      Object.assign(liveConfig, next);
    },
    toHdrpDeferredAoConfig: () => toHdrpDeferredAoConfig(liveConfig),
    toForwardAoConfig: () => toForwardAoConfig(liveConfig),
    dispose() {
      if (ownedHzbShaders !== undefined) {
        destroyKernelDepthPyramidShaders(assets, ownedHzbShaders);
        ownedHzbShaders = undefined;
      }
      resources.dispose();
    },
  });
}

// ---------------------------------------------------------------------------
// Unified HDRP Screen SSAO & GTAO Passes (consolidated from retired hdrp-ao)
// ---------------------------------------------------------------------------

const SCREEN_AO_UNIFORM_BYTES = 272; // 3 mat4 (192) + 5 vec4 (80) = 272 B

const GTAO_ANGLE_OFFSETS = [60, 300, 180, 240, 120, 0].map((a) => (a * Math.PI) / 360);
const GTAO_TEXEL_OFFSETS = [0.1, 0.6, 0.35, 0.85].map((o) => o * 0.25);
const GTAO_STEP_COUNTS = [4, 6, 8, 12, 20] as const;

const GPU_TEX_COPY_SRC = 0x01;
const GPU_TEX_COPY_DST = 0x02;
const GPU_TEX_TEXTURE_BINDING = 0x04;
const GPU_TEX_RENDER_ATTACHMENT = 0x10;
const GTAO_HISTORY_USAGE =
  GPU_TEX_COPY_SRC | GPU_TEX_COPY_DST | GPU_TEX_TEXTURE_BINDING | GPU_TEX_RENDER_ATTACHMENT;

interface ScaledSsaoPrograms {
  readonly evaluate: ShaderProgramId;
  readonly resolve: ShaderProgramId;
}

interface ForwardSsaoDevicePrograms {
  readonly fullDepth: ShaderProgramId;
  readonly fullDepthUpsample: ShaderProgramId;
  readonly coarse: ShaderProgramId;
}

interface GtaoDeviceDepthPrograms {
  readonly raster: ShaderProgramId;
  readonly compute: ShaderProgramId;
}

export interface KernelHdrpAoShaders {
  readonly scaledForwardSsao?: (
    encoding: ForwardSsaoHzbEncoding,
  ) => Result<ScaledSsaoPrograms, KernelError>;
  readonly forwardSsaoDevicePrograms?: () => Result<ForwardSsaoDevicePrograms, KernelError>;
  readonly gtaoDeviceDepthPrograms?: () => Result<GtaoDeviceDepthPrograms, KernelError>;
  readonly screenSsaoFullNormal: ShaderProgramId;
  readonly screenSsaoFullNormalCompact?: ShaderProgramId | undefined;
  readonly screenSsaoFullDepth?: ShaderProgramId | undefined;
  readonly screenSsaoFullDepthUpsample?: ShaderProgramId | undefined;
  readonly screenSsaoSetup: ShaderProgramId;
  readonly screenSsaoSetupCompact?: ShaderProgramId | undefined;
  readonly screenSsaoSetupDepth?: ShaderProgramId | undefined;
  readonly screenSsaoSetupCoarse: ShaderProgramId;
  readonly screenSsaoCoarse: ShaderProgramId;
  readonly screenSsaoCoarseUpsample: ShaderProgramId;
  readonly screenSsaoFullNormalUpsample: ShaderProgramId;
  readonly screenSsaoFullNormalUpsampleCompact?: ShaderProgramId | undefined;
  readonly screenSsaoSmooth?: ShaderProgramId | undefined;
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
  /** Retired post-opaque HDR modulate shader ID (always `0`; Forward AO runs pre-opaque). */
  readonly forwardModulate: ShaderProgramId;
  readonly addPreOpaqueScreenSsaoPass?: typeof addKernelPreOpaqueScreenSsaoPass;
  readonly addScreenGtaoPasses?: typeof addKernelDeferredGtaoPasses;
  readonly addDeferredSsaoPasses?: typeof addKernelDeferredSsaoPasses;
  readonly writeForwardScreenAoUniform?: typeof writeForwardScreenAoUniform;
  dispose(): void;
}

interface RasterScreenAoShaderSet {
  readonly screenSsaoFullNormal: ShaderProgramId;
  readonly screenSsaoFullNormalCompact: ShaderProgramId;
  readonly screenSsaoFullDepth: ShaderProgramId;
  readonly screenSsaoFullDepthUpsample: ShaderProgramId;
  readonly screenSsaoSetup: ShaderProgramId;
  readonly screenSsaoSetupCompact: ShaderProgramId;
  readonly screenSsaoSetupDepth: ShaderProgramId;
  readonly screenSsaoSetupCoarse: ShaderProgramId;
  readonly screenSsaoCoarse: ShaderProgramId;
  readonly screenSsaoCoarseUpsample: ShaderProgramId;
  readonly screenSsaoFullNormalUpsample: ShaderProgramId;
  readonly screenSsaoFullNormalUpsampleCompact: ShaderProgramId;
  readonly screenSsaoSmooth: ShaderProgramId;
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
      toCompactAoNormalLayoutWgsl(HDRP_SCREEN_SSAO_FULL_NORMAL_WGSL),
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
    [
      HDRP_SCREEN_SSAO_FULL_DEPTH_UPSAMPLE_WGSL,
      'fs_ssao_full_depth_upsample',
      'r8unorm',
      'standard.hdrp-ssao-full-depth-upsample',
    ],
    [HDRP_SCREEN_SSAO_SETUP_WGSL, 'fs_ssao_setup', 'rgba16float', 'standard.hdrp-ssao-setup'],
    [
      toCompactAoNormalLayoutWgsl(HDRP_SCREEN_SSAO_SETUP_WGSL),
      'fs_ssao_setup',
      'rgba16float',
      'standard.hdrp-ssao-setup-compact',
    ],
    [
      HDRP_SCREEN_SSAO_SETUP_DEPTH_WGSL,
      'fs_ssao_setup_depth',
      'rgba16float',
      'standard.hdrp-ssao-setup-depth',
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
      toCompactAoNormalLayoutWgsl(HDRP_SCREEN_SSAO_FULL_NORMAL_UPSAMPLE_WGSL),
      'fs_ssao_full_normal_upsample',
      'r8unorm',
      'standard.hdrp-ssao-full-normal-upsample-compact',
    ],
    [HDRP_SCREEN_SSAO_SMOOTH_WGSL, 'fs_ssao_smooth', 'r8unorm', 'standard.hdrp-ssao-smooth'],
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
        toCompactAoNormalLayoutWgsl(HDRP_SCREEN_GTAO_NORMAL_RASTER_WGSL),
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
    screenSsaoFullDepthUpsample: ids[3] as ShaderProgramId,
    screenSsaoSetup: ids[4] as ShaderProgramId,
    screenSsaoSetupCompact: ids[5] as ShaderProgramId,
    screenSsaoSetupDepth: ids[6] as ShaderProgramId,
    screenSsaoSetupCoarse: ids[7] as ShaderProgramId,
    screenSsaoCoarse: ids[8] as ShaderProgramId,
    screenSsaoCoarseUpsample: ids[9] as ShaderProgramId,
    screenSsaoFullNormalUpsample: ids[10] as ShaderProgramId,
    screenSsaoFullNormalUpsampleCompact: ids[11] as ShaderProgramId,
    screenSsaoSmooth: ids[12] as ShaderProgramId,
    screenGtaoDepthRaster: ids[13] as ShaderProgramId,
    screenGtaoNormalRaster: ids[14] as ShaderProgramId,
    screenGtaoNormalRasterCompact: ids[15] as ShaderProgramId,
    screenGtaoSpatial: ids[16] as ShaderProgramId,
    screenGtaoTemporal: ids[17] as ShaderProgramId,
    screenGtaoTemporalSceneData: ids[18] as ShaderProgramId,
    screenGtaoTemporalVelocity: ids[19] as ShaderProgramId,
    screenGtaoResolve: ids[20] as ShaderProgramId,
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
    code: toCompactAoNormalLayoutWgsl(HDRP_SCREEN_GTAO_NORMAL_COMPUTE_WGSL),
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

  // Keep extra shader registration out of views that use full-size SSAO or GTAO.
  let scaled: ScaledSsaoPrograms | undefined;
  let scaledDevice: ScaledSsaoPrograms | undefined;
  let deviceFull: ForwardSsaoDevicePrograms | undefined;
  let gtaoDeviceDepth: GtaoDeviceDepthPrograms | undefined;
  return ok({
    ...rasterRes.value,
    scaledForwardSsao(encoding) {
      const cached = encoding === 'device' ? scaledDevice : scaled;
      if (cached) return ok(cached);
      const calc = registerFsAo(
        assets,
        buildScaledForwardSsaoWgsl(encoding),
        'fs_ssao_scaled_depth',
        'rgba8unorm',
        encoding === 'device' ? 'standard.ssao-scaled-depth-device' : 'standard.ssao-scaled-depth',
      );
      if (!calc.ok) return calc;
      let resolve = (scaled ?? scaledDevice)?.resolve;
      if (resolve === undefined) {
        const program = registerFsAo(
          assets,
          buildScaledForwardSsaoResolveWgsl(),
          'fs_ssao_upsample',
          'r8unorm',
          'standard.ssao-upsample',
        );
        if (!program.ok) return program;
        resolve = program.value;
      }
      const programs = { evaluate: calc.value, resolve };
      if (encoding === 'device') scaledDevice = programs;
      else scaled = programs;
      return ok(programs);
    },
    forwardSsaoDevicePrograms() {
      if (deviceFull) return ok(deviceFull);
      const fullDepth = registerFsAo(
        assets,
        buildFullDepthForwardSsaoWgsl('device'),
        'fs_ssao_full_depth',
        'r8unorm',
        'standard.ssao-full-depth-device',
      );
      if (!fullDepth.ok) return fullDepth;
      const fullDepthUpsample = registerFsAo(
        assets,
        buildFullDepthForwardSsaoUpsampleWgsl('device'),
        'fs_ssao_full_depth_upsample',
        'r8unorm',
        'standard.ssao-full-depth-upsample-device',
      );
      if (!fullDepthUpsample.ok) return fullDepthUpsample;
      const coarse = registerFsAo(
        assets,
        buildCoarseForwardSsaoWgsl('device'),
        'fs_ssao_coarse',
        'r8unorm',
        'standard.ssao-coarse-device',
      );
      if (!coarse.ok) return coarse;
      deviceFull = {
        fullDepth: fullDepth.value,
        fullDepthUpsample: fullDepthUpsample.value,
        coarse: coarse.value,
      };
      return ok(deviceFull);
    },
    gtaoDeviceDepthPrograms() {
      if (gtaoDeviceDepth) return ok(gtaoDeviceDepth);
      const toDeviceHzb = (wgsl: string) =>
        wgsl.replace(
          'let delta = screenSsaoPositionAtDistance(uv, distance) - center;',
          'let delta = screenSsaoPosition(uv, distance) - center;',
        );
      const raster = registerFsAo(
        assets,
        toDeviceHzb(toPortableGtaoRasterWgsl(HDRP_SCREEN_GTAO_DEPTH_RASTER_WGSL, supportsCompute)),
        'fs_gtao_depth',
        'r8unorm',
        'standard.gtao-depth-raster-device',
      );
      if (!raster.ok) return raster;
      let compute = zero;
      if (supportsCompute && supportsStorageTexture) {
        const comp = assets.registerShaderProgram({
          code: toDeviceHzb(HDRP_SCREEN_GTAO_DEPTH_COMPUTE_WGSL),
          computeEntryPoint: 'cs_gtao_depth',
          layoutFamilyId: 0,
          label: 'standard.gtao-depth-compute-device',
        });
        if (!comp.ok) return comp;
        compute = comp.value;
      }
      gtaoDeviceDepth = { raster: raster.value, compute };
      return ok(gtaoDeviceDepth);
    },
    screenGtaoDepthCompute,
    screenGtaoNormalCompute,
    screenGtaoNormalComputeCompact,
    forwardModulate: zero,
    addPreOpaqueScreenSsaoPass: addKernelPreOpaqueScreenSsaoPass,
    addScreenGtaoPasses: addKernelDeferredGtaoPasses,
    addDeferredSsaoPasses: addKernelDeferredSsaoPasses,
    writeForwardScreenAoUniform,
    dispose() {
      // Shader programs are owned by `assets` and released when the renderer disposes.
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
  /** Number of multi-mip SSAO passes (`1`, `2`, or `3`; defaults to `3`). */
  readonly levels?: 1 | 2 | 3 | undefined;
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

function writeUnifiedScreenSsaoUniform(
  uboF32: Float32Array,
  frame: KernelStandardPipelineFrame,
  cfg:
    | KernelStandardPipelineFrame['deferredAoConfig']
    | KernelStandardPipelineFrame['forwardAoConfig'],
  w: number,
  h: number,
  invProjScratch: Float32Array,
  hzbMipCount: number,
  level: number,
  outW: number,
  phase: number,
): void {
  writeScreenAoCameraMatrices(uboF32, frame, w, h, invProjScratch, hzbMipCount);
  const fss = frame.forwardScreenShadow;
  const rawIntensity = cfg?.intensity ?? fss?.aoIntensity ?? 0.5;
  uboF32[48] = Math.max(0, Math.min(1, Number.isFinite(rawIntensity) ? rawIntensity : 0.5));
  uboF32[49] = cfg?.power ?? 2.0;
  uboF32[50] = cfg?.fadeDistance ?? 80.0;
  uboF32[51] = cfg?.fadeRadius ?? 50.0;
  uboF32[52] = cfg?.radius ?? fss?.aoRadius ?? 2.0;
  uboF32[53] = cfg?.radiusInWorldSpace === true ? 1.0 : 0.0;
  uboF32[54] = (cfg?.bias ?? 3.0) / 1000.0;
  uboF32[55] = cfg?.qualityPermutation ?? 2;
  uboF32[56] = cfg?.mipBlend ?? 0.6;
  uboF32[57] = cfg?.mipScale ?? 1.7;
  uboF32[58] = cfg?.mipThreshold ?? 0.01;
  uboF32[59] = level;
  uboF32[60] = phase * 2.48;
  uboF32[61] = phase * 7.52;
  uboF32[62] = outW / w;
  uboF32[63] = cfg?.mipLevelFactor ?? 0.5;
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
  writeUnifiedScreenSsaoUniform(
    uboF32,
    frame,
    frame.deferredAoConfig,
    w,
    h,
    invProjScratch,
    hzbMipCount,
    level,
    outW,
    phase,
  );
}

function addScreenSsaoSmoothPass(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  depthView: KernelGraphTextureRef,
  rawInput: KernelGraphTextureHandle,
  destination: KernelGraphTextureHandle,
  smoothShader: ShaderProgramId,
  uboBytes: Uint8Array,
): Result<void, KernelError> {
  let smoothBg: BindingSetId = 0 as BindingSetId;
  return builder.addRasterPass('ssao-smooth', {
    when: (frame) => !frame.compositeOnly,
    reads: [depthView, rawInput],
    colorAttachments: [
      { target: destination, loadOp: 'clear', storeOp: 'store', clearColor: [1, 1, 1, 1] },
    ],
    prepare(_frame, res) {
      const u = res.writeUniform(uboBytes);
      const b = res.beginBindingSet();
      b.bindUniformSlice(0, u.offset, u.length);
      res.bindTexture(b, 1, depthView);
      res.bindTexture(b, 2, rawInput);
      smoothBg = b.finish();
    },
    encode(pass) {
      if (smoothBg === 0) return;
      pass.drawFullscreen(smoothShader, smoothBg);
    },
  });
}

function addDeferredSsaoSingleLevelPass(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  depthView: KernelGraphTextureRef,
  normalPacked: KernelGraphTextureHandle,
  hzbPyramid: KernelGraphTextureRef,
  calcTarget: KernelGraphTextureHandle,
  destination: KernelGraphTextureHandle,
  fullNormalShader: ShaderProgramId,
  smoothShader: ShaderProgramId,
  uboBytes: Uint8Array,
  w: number,
  writeLevel: (
    frame: KernelStandardPipelineFrame,
    level: number,
    outW: number,
    phase: number,
  ) => void,
): Result<void, KernelError> {
  let bg: BindingSetId = 0 as BindingSetId;
  const singleRes = builder.addRasterPass('ssao-calc', {
    when: (frame) => !frame.compositeOnly,
    reads: [depthView, normalPacked, hzbPyramid],
    colorAttachments: [
      { target: calcTarget, loadOp: 'clear', storeOp: 'store', clearColor: [1, 1, 1, 1] },
    ],
    prepare(frame, res) {
      const phase = frame.temporalActive === true ? (frame.temporalFrameIndex ?? 0) & 7 : 0;
      writeLevel(frame, 0, w, phase);
      const u = res.writeUniform(uboBytes);
      const b = res.beginBindingSet();
      b.bindUniformSlice(0, u.offset, u.length);
      res.bindTexture(b, 1, depthView);
      res.bindTexture(b, 2, normalPacked);
      res.bindTexture(b, 3, hzbPyramid);
      bg = b.finish();
    },
    encode(pass) {
      if (bg !== 0) pass.drawFullscreen(fullNormalShader, bg);
    },
  });
  if (!singleRes.ok || smoothShader === 0) return singleRes;
  return addScreenSsaoSmoothPass(
    builder,
    depthView,
    calcTarget,
    destination,
    smoothShader,
    uboBytes,
  );
}

interface DeferredSsaoHalfContext {
  readonly halfSetup: KernelGraphTextureHandle;
  readonly halfAo: KernelGraphTextureHandle;
  readonly hzbPyramid: KernelGraphTextureRef;
  readonly shaders: KernelHdrpAoShaders;
  readonly uboBytes: Uint8Array;
  readonly halfW: number;
  readonly quarterW: number;
  readonly quarterH: number;
  readonly getPhase: () => number;
  readonly writeLevel: (
    frame: KernelStandardPipelineFrame,
    level: number,
    outW: number,
    phase: number,
  ) => void;
}

function addDeferredSsaoQuarterAndHalfPasses(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  ctx: DeferredSsaoHalfContext,
): Result<void, KernelError> {
  const { halfSetup, halfAo, hzbPyramid, shaders, uboBytes, halfW, quarterW, quarterH } = ctx;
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

  let setupQuarterBg: BindingSetId = 0 as BindingSetId;
  const p2 = builder.addRasterPass('ssao-setup-quarter', {
    when: (frame) => !frame.compositeOnly,
    reads: [halfSetup],
    colorAttachments: [
      { target: quarterSetup, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 1, 0] },
    ],
    prepare(frame, res) {
      ctx.writeLevel(frame, 2, quarterW, ctx.getPhase());
      const u = res.writeUniform(uboBytes);
      const b = res.beginBindingSet();
      b.bindUniformSlice(0, u.offset, u.length);
      res.bindTexture(b, 1, halfSetup);
      setupQuarterBg = b.finish();
    },
    encode(pass) {
      if (setupQuarterBg !== 0) pass.drawFullscreen(shaders.screenSsaoSetupCoarse, setupQuarterBg);
    },
  });
  if (!p2.ok) return p2;

  let quarterBg: BindingSetId = 0 as BindingSetId;
  const p3 = builder.addRasterPass('ssao-quarter', {
    when: (frame) => !frame.compositeOnly,
    reads: [quarterSetup, hzbPyramid],
    colorAttachments: [
      { target: quarterAo, loadOp: 'clear', storeOp: 'store', clearColor: [1, 1, 1, 1] },
    ],
    prepare(frame, res) {
      ctx.writeLevel(frame, 2, quarterW, ctx.getPhase());
      const u = res.writeUniform(uboBytes);
      const b = res.beginBindingSet();
      b.bindUniformSlice(0, u.offset, u.length);
      res.bindTexture(b, 1, quarterSetup);
      res.bindTexture(b, 2, hzbPyramid);
      quarterBg = b.finish();
    },
    encode(pass) {
      if (quarterBg !== 0) pass.drawFullscreen(shaders.screenSsaoCoarse, quarterBg);
    },
  });
  if (!p3.ok) return p3;

  let halfBg: BindingSetId = 0 as BindingSetId;
  return builder.addRasterPass('ssao-half', {
    when: (frame) => !frame.compositeOnly,
    reads: [halfSetup, hzbPyramid, quarterSetup, quarterAo],
    colorAttachments: [
      { target: halfAo, loadOp: 'clear', storeOp: 'store', clearColor: [1, 1, 1, 1] },
    ],
    prepare(frame, res) {
      ctx.writeLevel(frame, 1, halfW, ctx.getPhase());
      const u = res.writeUniform(uboBytes);
      const b = res.beginBindingSet();
      b.bindUniformSlice(0, u.offset, u.length);
      res.bindTexture(b, 1, halfSetup);
      res.bindTexture(b, 2, hzbPyramid);
      res.bindTexture(b, 3, quarterSetup);
      res.bindTexture(b, 4, quarterAo);
      halfBg = b.finish();
    },
    encode(pass) {
      if (halfBg !== 0) pass.drawFullscreen(shaders.screenSsaoCoarseUpsample, halfBg);
    },
  });
}

function addDeferredSsaoHalfOnlyPass(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  ctx: DeferredSsaoHalfContext,
): Result<void, KernelError> {
  const { halfSetup, halfAo, hzbPyramid, shaders, uboBytes, halfW } = ctx;
  let halfBg: BindingSetId = 0 as BindingSetId;
  return builder.addRasterPass('ssao-half', {
    when: (frame) => !frame.compositeOnly,
    reads: [halfSetup, hzbPyramid],
    colorAttachments: [
      { target: halfAo, loadOp: 'clear', storeOp: 'store', clearColor: [1, 1, 1, 1] },
    ],
    prepare(frame, res) {
      ctx.writeLevel(frame, 1, halfW, ctx.getPhase());
      const u = res.writeUniform(uboBytes);
      const b = res.beginBindingSet();
      b.bindUniformSlice(0, u.offset, u.length);
      res.bindTexture(b, 1, halfSetup);
      res.bindTexture(b, 2, hzbPyramid);
      halfBg = b.finish();
    },
    encode(pass) {
      if (halfBg !== 0) pass.drawFullscreen(shaders.screenSsaoCoarse, halfBg);
    },
  });
}

/**
 * Installs 1-to-3 level Multi-Mip Deferred Screen SSAO (`ssao-setup-half` -> optional
 * `ssao-setup-quarter`/`ssao-quarter` -> `ssao-half` -> `ssao-calc` -> `ssao-smooth`,
 * consuming GBuffer `normalPacked`, `mainDepth`, and full `hzb.pyramidView`) onto
 * `KernelRenderGraph`, writing `r8unorm` visibility into `destination`.
 */
export function addKernelDeferredSsaoPasses(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  options: AddKernelDeferredSsaoOptions,
): Result<void, KernelError> {
  const { mainDepth, normalPacked, destination, hzb, shaders } = options;
  const ssaoSh = selectSsaoNormalShaders(shaders, options.compactGbuffer === true);
  if (ssaoSh.fullNormal === 0) return ok(undefined);

  const w = Math.max(1, options.width | 0);
  const h = Math.max(1, options.height | 0);
  const halfW = Math.max(1, Math.ceil(w / 2));
  const halfH = Math.max(1, Math.ceil(h / 2));
  const depthView = builder.view(mainDepth, { aspect: 'depth-only' });
  const hzbPyramid = hzb.pyramidView;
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

  const smoothShader = shaders.screenSsaoSmooth ?? (0 as ShaderProgramId);
  let calcTarget = destination;
  if (smoothShader !== 0) {
    const rawRes = builder.createTexture('ssao-raw', { format: 'r8unorm', width: w, height: h });
    if (!rawRes.ok) return rawRes;
    calcTarget = rawRes.value;
  }

  const requestedLevels = options.levels ?? 3;
  const canHalf =
    requestedLevels >= 2 &&
    ssaoSh.setup !== 0 &&
    shaders.screenSsaoCoarse !== 0 &&
    ssaoSh.fullNormalUpsample !== 0;
  if (!canHalf) {
    return addDeferredSsaoSingleLevelPass(
      builder,
      depthView,
      normalPacked,
      hzbPyramid,
      calcTarget,
      destination,
      ssaoSh.fullNormal,
      smoothShader,
      uboBytes,
      w,
      writeLevel,
    );
  }

  const halfSetupRes = builder.createTexture('ssao-setup-half', {
    format: 'rgba16float',
    width: halfW,
    height: halfH,
  });
  if (!halfSetupRes.ok) return halfSetupRes;
  const halfSetup = halfSetupRes.value;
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
      if (setupHalfBg !== 0) pass.drawFullscreen(ssaoSh.setup, setupHalfBg);
    },
  });
  if (!p1.ok) return p1;

  const canQuarter =
    requestedLevels >= 3 &&
    shaders.screenSsaoSetupCoarse !== 0 &&
    shaders.screenSsaoCoarseUpsample !== 0;
  const halfCtx: DeferredSsaoHalfContext = {
    halfSetup,
    halfAo,
    hzbPyramid,
    shaders,
    uboBytes,
    halfW,
    quarterW: Math.max(1, Math.ceil(w / 4)),
    quarterH: Math.max(1, Math.ceil(h / 4)),
    getPhase: () => currentPhase,
    writeLevel,
  };
  const coarseRes = canQuarter
    ? addDeferredSsaoQuarterAndHalfPasses(builder, halfCtx)
    : addDeferredSsaoHalfOnlyPass(builder, halfCtx);
  if (!coarseRes.ok) return coarseRes;

  let fullBg: BindingSetId = 0 as BindingSetId;
  const fullRes = builder.addRasterPass('ssao-calc', {
    when: (frame) => !frame.compositeOnly,
    reads: [depthView, normalPacked, hzbPyramid, halfSetup, halfAo],
    colorAttachments: [
      { target: calcTarget, loadOp: 'clear', storeOp: 'store', clearColor: [1, 1, 1, 1] },
    ],
    prepare(frame, res) {
      writeLevel(frame, 0, w, currentPhase);
      const u = res.writeUniform(uboBytes);
      const b = res.beginBindingSet();
      b.bindUniformSlice(0, u.offset, u.length);
      res.bindTexture(b, 1, depthView);
      res.bindTexture(b, 2, normalPacked);
      res.bindTexture(b, 3, hzbPyramid);
      res.bindTexture(b, 4, halfSetup);
      res.bindTexture(b, 5, halfAo);
      fullBg = b.finish();
    },
    encode(pass) {
      if (fullBg !== 0) pass.drawFullscreen(ssaoSh.fullNormalUpsample, fullBg);
    },
  });
  if (!fullRes.ok || smoothShader === 0) return fullRes;
  return addScreenSsaoSmoothPass(
    builder,
    depthView,
    calcTarget,
    destination,
    smoothShader,
    uboBytes,
  );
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
  /** HZB depth encoding (`'view'` positive distance default; `'device'` for Forward inline SSR). */
  readonly hzbEncoding?: ForwardSsaoHzbEncoding | undefined;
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
  readonly targets?: MutableKernelPipelineTargets | undefined;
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
  const cfg = frame.deferredAoConfig ?? frame.forwardAoConfig;
  const perm = Math.max(0, Math.min(4, cfg?.qualityPermutation ?? 2));
  const thicknessBlend = cfg?.thicknessBlend ?? 0.5;
  const rawIntensity = cfg?.intensity ?? 0.5;
  paramsUboF32[48] = Math.max(0, Math.min(1, Number.isFinite(rawIntensity) ? rawIntensity : 0.5));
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
      reprojUboF32[61] =
        (frame.deferredAoConfig ?? frame.forwardAoConfig)?.temporalBlendWeight ?? 0.1;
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
interface DeferredGtaoCalcPassArgs {
  readonly builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>;
  readonly useCompute: boolean;
  readonly useNormals: boolean;
  readonly normalPacked: KernelGraphTextureRef | undefined;
  readonly depthView: KernelGraphTextureRef;
  readonly hzbPyramidView: KernelGraphTextureRef;
  readonly rawTarget: KernelGraphTextureHandle;
  readonly calcShaders: { readonly raster: ShaderProgramId; readonly compute: ShaderProgramId };
  readonly aoW: number;
  readonly aoH: number;
  readonly paramsUboBytes: Uint8Array;
  readonly writeCalcUniforms: (frame: KernelStandardPipelineFrame) => void;
}

function addDeferredGtaoCalcPass(args: DeferredGtaoCalcPassArgs): Result<unknown, KernelError> {
  const {
    builder,
    useCompute,
    useNormals,
    normalPacked,
    depthView,
    hzbPyramidView,
    rawTarget,
    calcShaders,
    aoW,
    aoH,
    paramsUboBytes,
    writeCalcUniforms,
  } = args;
  let calcBg: BindingSetId = 0 as BindingSetId;
  const calcReads: KernelGraphTextureRef[] =
    useNormals && normalPacked !== undefined
      ? [depthView, normalPacked, hzbPyramidView]
      : [depthView, hzbPyramidView];
  if (useCompute) {
    return builder.addComputePass('gtao-calc-compute', {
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
          res.bindTexture(b, 3, hzbPyramidView);
          res.bindTexture(b, 4, rawTarget);
        } else {
          res.bindTexture(b, 2, hzbPyramidView);
          res.bindTexture(b, 3, rawTarget);
        }
        calcBg = b.finish();
      },
      encode(pass) {
        if (calcBg === 0) return;
        pass.dispatch(calcShaders.compute, calcBg, 0, 0, Math.ceil(aoW / 8), Math.ceil(aoH / 8), 1);
      },
    });
  }
  return builder.addRasterPass('gtao-calc', {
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
        res.bindTexture(b, 3, hzbPyramidView);
      } else {
        res.bindTexture(b, 2, hzbPyramidView);
      }
      calcBg = b.finish();
    },
    encode(pass) {
      if (calcBg === 0) return;
      pass.drawFullscreen(calcShaders.raster, calcBg);
    },
  });
}

function resolveGtaoPassShaders(
  shaders: KernelHdrpAoShaders,
  useNormals: boolean,
  compact: boolean,
  hzbEncoding: ForwardSsaoHzbEncoding | undefined,
): Result<{ readonly raster: ShaderProgramId; readonly compute: ShaderProgramId }, KernelError> {
  if (!useNormals && hzbEncoding === 'device' && shaders.gtaoDeviceDepthPrograms) {
    return shaders.gtaoDeviceDepthPrograms();
  }
  return ok(selectGtaoCalcShaders(shaders, useNormals, compact));
}

function addGtaoSpatialPass(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  depthView: KernelGraphTextureRef,
  rawTarget: KernelGraphTextureHandle,
  aoW: number,
  aoH: number,
  paramsUboBytes: Uint8Array,
  spatialShader: ShaderProgramId,
): Result<KernelGraphTextureHandle, KernelError> {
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
      if (spatialBg !== 0) pass.drawFullscreen(spatialShader, spatialBg);
    },
  });
  return spatialPass.ok ? spatialRes : spatialPass;
}

function addGtaoResolveOutputPass(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  depthView: KernelGraphTextureRef,
  currentAo: KernelGraphTextureHandle,
  destination: KernelGraphTextureHandle,
  downsample: boolean,
  paramsUboBytes: Uint8Array,
  resolveShader: ShaderProgramId,
): Result<void, KernelError> {
  if (!downsample && currentAo.format === destination.format) {
    const copyRes = builder.addCopyTexturePass('gtao-resolve', {
      source: currentAo,
      destination,
    });
    return copyRes.ok ? ok(undefined) : copyRes;
  }
  let resolveBg: BindingSetId = 0 as BindingSetId;
  return builder.addRasterPass('gtao-resolve', {
    when: (frame) => !frame.compositeOnly,
    reads: [depthView, currentAo],
    colorAttachments: [
      { target: destination, loadOp: 'clear', storeOp: 'store', clearColor: [1, 1, 1, 1] },
    ],
    prepare(_frame, res) {
      const u = res.writeUniform(paramsUboBytes);
      const b = res.beginBindingSet();
      b.bindUniformSlice(0, u.offset, u.length);
      res.bindTexture(b, 1, depthView);
      res.bindTexture(b, 2, currentAo);
      resolveBg = b.finish();
    },
    encode(pass) {
      if (resolveBg !== 0) pass.drawFullscreen(resolveShader, resolveBg);
    },
  });
}

export function addKernelDeferredGtaoPasses(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  options: AddKernelDeferredGtaoOptions,
): Result<void, KernelError> {
  const { mainDepth, normalPacked, sceneTemporal, destination, hzb, historyPool, shaders } =
    options;
  const useNormals = options.useNormals === true && normalPacked !== undefined;
  const shaderRes = resolveGtaoPassShaders(
    shaders,
    useNormals,
    options.compactGbuffer === true,
    options.hzbEncoding,
  );
  if (!shaderRes.ok) return shaderRes;
  const calcShaders = shaderRes.value;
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

  const calcPass = addDeferredGtaoCalcPass({
    builder,
    useCompute,
    useNormals,
    normalPacked,
    depthView,
    hzbPyramidView: hzb.pyramidView,
    rawTarget,
    calcShaders,
    aoW,
    aoH,
    paramsUboBytes,
    writeCalcUniforms: (frame) => {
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
    },
  });
  if (!calcPass.ok) return calcPass;

  let currentAo: KernelGraphTextureHandle = rawTarget;
  if (useSpatial) {
    const sp = addGtaoSpatialPass(
      builder,
      depthView,
      rawTarget,
      aoW,
      aoH,
      paramsUboBytes,
      shaders.screenGtaoSpatial,
    );
    if (!sp.ok) return sp;
    currentAo = sp.value;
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

  const resolveRes = addGtaoResolveOutputPass(
    builder,
    depthView,
    currentAo,
    destination,
    downsample,
    paramsUboBytes,
    shaders.screenGtaoResolve,
  );
  if (!resolveRes.ok) return resolveRes;
  options.targets?.setExtra?.(FORWARD_SCREEN_AO_EXTRA_KEY, destination);
  return ok(undefined);
}

/** Shared pre-opaque screen-space GTAO pass installer for both Forward and Deferred pipelines. */
export const addKernelScreenGtaoPasses = addKernelDeferredGtaoPasses;

// ---------------------------------------------------------------------------
// 3. Pre-Opaque Forward Screen SSAO (Route A / Route B / Standard Forward)
//    Post-opaque HDR multiplication is RETIRED (`E-P0-6`).
// ---------------------------------------------------------------------------

export function writeForwardScreenAoUniform(
  ssaoOut: Float32Array,
  invProjScratch: Float32Array,
  frame: KernelStandardPipelineFrame,
  width: number,
  height: number,
  hzbMipCount: number,
  level = 0,
  outW = width,
): void {
  const phase = frame.temporalActive === true ? (frame.temporalFrameIndex ?? 0) & 7 : 0;
  writeUnifiedScreenSsaoUniform(
    ssaoOut,
    frame,
    frame.forwardAoConfig ?? frame.deferredAoConfig,
    width,
    height,
    invProjScratch,
    hzbMipCount,
    level,
    outW,
    phase,
  );
}

export interface AddKernelPreOpaqueScreenSsaoOptions {
  readonly hzbEncoding?: ForwardSsaoHzbEncoding | undefined;
  readonly resolutionScale?: number | undefined;
  /** Number of multi-mip SSAO passes at full scale (`1` or `2`; defaults to `2`). */
  readonly levels?: 1 | 2 | 3 | undefined;
  readonly mainDepth: KernelGraphTextureHandle;
  readonly hzb: KernelDepthPyramidGraphOutput;
  readonly destination: KernelGraphTextureHandle;
  readonly width: number;
  readonly height: number;
  readonly shaders: KernelHdrpAoShaders;
  readonly targets?: MutableKernelPipelineTargets | undefined;
}

function addScaledForwardScreenSsaoPasses(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  options: AddKernelPreOpaqueScreenSsaoOptions,
  depthView: KernelGraphTextureRef,
  w: number,
  h: number,
  width: number,
  height: number,
): Result<void, KernelError> {
  const { hzb, destination, shaders } = options;
  if (!shaders.scaledForwardSsao) return ok(undefined);
  const programs = shaders.scaledForwardSsao(options.hzbEncoding ?? 'view');
  if (!programs.ok) return programs;
  const raw = builder.createTexture('standard-scaled-ssao', {
    format: 'rgba8unorm',
    width,
    height,
  });
  if (!raw.ok) return raw;
  const uboF32 = new Float32Array(SCREEN_AO_UNIFORM_BYTES / 4);
  const uboBytes = new Uint8Array(uboF32.buffer);
  const invProjScratch = new Float32Array(16);
  const hzbPyramid = hzb.pyramidView;
  let calcBg: BindingSetId = 0 as BindingSetId;
  const calcRes = builder.addRasterPass('ssao-calc', {
    when: (frame) => !frame.compositeOnly,
    reads: [depthView, hzbPyramid],
    colorAttachments: [
      { target: raw.value, loadOp: 'clear', storeOp: 'store', clearColor: [1, 1, 1, 1] },
    ],
    prepare(frame, res) {
      writeForwardScreenAoUniform(
        uboF32,
        invProjScratch,
        frame,
        w,
        h,
        hzb.plan.mipLevelCount,
        0,
        width,
      );
      const u = res.writeUniform(uboBytes);
      const b = res.beginBindingSet();
      b.bindUniformSlice(0, u.offset, u.length);
      res.bindTexture(b, 1, depthView);
      res.bindTexture(b, 2, hzbPyramid);
      calcBg = b.finish();
    },
    encode(pass) {
      if (calcBg !== 0) pass.drawFullscreen(programs.value.evaluate, calcBg);
    },
  });
  if (!calcRes.ok) return calcRes;

  let resolveBg: BindingSetId = 0 as BindingSetId;
  const resolved = builder.addRasterPass('ssao-upsample', {
    when: (frame) => !frame.compositeOnly,
    reads: [depthView, raw.value],
    colorAttachments: [
      { target: destination, loadOp: 'clear', storeOp: 'store', clearColor: [1, 1, 1, 1] },
    ],
    prepare(frame, res) {
      writeScreenAoCameraMatrices(uboF32, frame, w, h, invProjScratch, hzb.plan.mipLevelCount);
      const u = res.writeUniform(uboBytes);
      const b = res.beginBindingSet();
      b.bindUniformSlice(0, u.offset, u.length);
      res.bindTexture(b, 1, depthView);
      res.bindTexture(b, 2, raw.value);
      resolveBg = b.finish();
    },
    encode(pass) {
      if (resolveBg !== 0) pass.drawFullscreen(programs.value.resolve, resolveBg);
    },
  });
  if (!resolved.ok) return resolved;
  options.targets?.setExtra?.(FORWARD_SCREEN_AO_EXTRA_KEY, destination);
  return ok(undefined);
}

function resolveForwardFullResSsaoPrograms(
  shaders: KernelHdrpAoShaders,
  hzbEncoding: ForwardSsaoHzbEncoding | undefined,
): Result<ForwardSsaoDevicePrograms, KernelError> {
  if (hzbEncoding === 'device' && shaders.forwardSsaoDevicePrograms) {
    return shaders.forwardSsaoDevicePrograms();
  }
  return ok({
    fullDepth: shaders.screenSsaoFullDepth ?? (0 as ShaderProgramId),
    fullDepthUpsample: shaders.screenSsaoFullDepthUpsample ?? (0 as ShaderProgramId),
    coarse: shaders.screenSsaoCoarse ?? (0 as ShaderProgramId),
  });
}

interface ForwardFullSsaoContext {
  readonly depthView: KernelGraphTextureRef;
  readonly hzbPyramid: KernelGraphTextureRef;
  readonly calcTarget: KernelGraphTextureHandle;
  readonly uboF32: Float32Array;
  readonly uboBytes: Uint8Array;
  readonly invProjScratch: Float32Array;
  readonly w: number;
  readonly h: number;
  readonly hzbMips: number;
  readonly programs: ForwardSsaoDevicePrograms;
  readonly setupDepthShader: ShaderProgramId;
}

function addForwardMultiMipSsaoPasses(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  ctx: ForwardFullSsaoContext,
): Result<void, KernelError> {
  const { depthView, hzbPyramid, calcTarget, uboF32, uboBytes, invProjScratch, w, h, hzbMips } =
    ctx;
  const halfW = Math.max(1, Math.ceil(w / 2));
  const halfH = Math.max(1, Math.ceil(h / 2));
  const halfSetupRes = builder.createTexture('ssao-setup-half', {
    format: 'rgba16float',
    width: halfW,
    height: halfH,
  });
  if (!halfSetupRes.ok) return halfSetupRes;
  const halfSetup = halfSetupRes.value;
  const halfAoRes = builder.createTexture('ssao-half', {
    format: 'r8unorm',
    width: halfW,
    height: halfH,
  });
  if (!halfAoRes.ok) return halfAoRes;
  const halfAo = halfAoRes.value;

  let setupBg: BindingSetId = 0 as BindingSetId;
  const pSetup = builder.addRasterPass('ssao-setup-half', {
    when: (frame) => !frame.compositeOnly,
    reads: [depthView],
    colorAttachments: [
      { target: halfSetup, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 1, 0] },
    ],
    prepare(frame, res) {
      writeForwardScreenAoUniform(uboF32, invProjScratch, frame, w, h, hzbMips, 1, halfW);
      const u = res.writeUniform(uboBytes);
      const b = res.beginBindingSet();
      b.bindUniformSlice(0, u.offset, u.length);
      res.bindTexture(b, 1, depthView);
      setupBg = b.finish();
    },
    encode(pass) {
      if (setupBg !== 0) pass.drawFullscreen(ctx.setupDepthShader, setupBg);
    },
  });
  if (!pSetup.ok) return pSetup;

  let halfBg: BindingSetId = 0 as BindingSetId;
  const pHalf = builder.addRasterPass('ssao-half', {
    when: (frame) => !frame.compositeOnly,
    reads: [halfSetup, hzbPyramid],
    colorAttachments: [
      { target: halfAo, loadOp: 'clear', storeOp: 'store', clearColor: [1, 1, 1, 1] },
    ],
    prepare(frame, res) {
      writeForwardScreenAoUniform(uboF32, invProjScratch, frame, w, h, hzbMips, 1, halfW);
      const u = res.writeUniform(uboBytes);
      const b = res.beginBindingSet();
      b.bindUniformSlice(0, u.offset, u.length);
      res.bindTexture(b, 1, halfSetup);
      res.bindTexture(b, 2, hzbPyramid);
      halfBg = b.finish();
    },
    encode(pass) {
      if (halfBg !== 0) pass.drawFullscreen(ctx.programs.coarse, halfBg);
    },
  });
  if (!pHalf.ok) return pHalf;

  let fullBg: BindingSetId = 0 as BindingSetId;
  return builder.addRasterPass('ssao-calc', {
    when: (frame) => !frame.compositeOnly,
    reads: [depthView, hzbPyramid, halfSetup, halfAo],
    colorAttachments: [
      { target: calcTarget, loadOp: 'clear', storeOp: 'store', clearColor: [1, 1, 1, 1] },
    ],
    prepare(frame, res) {
      writeForwardScreenAoUniform(uboF32, invProjScratch, frame, w, h, hzbMips, 0, w);
      const u = res.writeUniform(uboBytes);
      const b = res.beginBindingSet();
      b.bindUniformSlice(0, u.offset, u.length);
      res.bindTexture(b, 1, depthView);
      res.bindTexture(b, 2, hzbPyramid);
      res.bindTexture(b, 3, halfSetup);
      res.bindTexture(b, 4, halfAo);
      fullBg = b.finish();
    },
    encode(pass) {
      if (fullBg !== 0) pass.drawFullscreen(ctx.programs.fullDepthUpsample, fullBg);
    },
  });
}

function addForwardSingleLevelSsaoPass(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  ctx: ForwardFullSsaoContext,
): Result<void, KernelError> {
  const { depthView, hzbPyramid, calcTarget, uboF32, uboBytes, invProjScratch, w, h, hzbMips } =
    ctx;
  let bg: BindingSetId = 0 as BindingSetId;
  return builder.addRasterPass('ssao-calc', {
    when: (frame) => !frame.compositeOnly,
    reads: [depthView, hzbPyramid],
    colorAttachments: [
      { target: calcTarget, loadOp: 'clear', storeOp: 'store', clearColor: [1, 1, 1, 1] },
    ],
    prepare(frame, res) {
      writeForwardScreenAoUniform(uboF32, invProjScratch, frame, w, h, hzbMips, 0, w);
      const u = res.writeUniform(uboBytes);
      const b = res.beginBindingSet();
      b.bindUniformSlice(0, u.offset, u.length);
      res.bindTexture(b, 1, depthView);
      res.bindTexture(b, 2, hzbPyramid);
      bg = b.finish();
    },
    encode(pass) {
      if (bg !== 0) pass.drawFullscreen(ctx.programs.fullDepth, bg);
    },
  });
}

function shouldUseForwardMultiMipSsao(
  levels: 1 | 2 | 3 | undefined,
  setupDepthShader: ShaderProgramId,
  programs: ForwardSsaoDevicePrograms,
): boolean {
  return (
    (levels ?? 2) >= 2 &&
    setupDepthShader !== 0 &&
    programs.coarse !== 0 &&
    programs.fullDepthUpsample !== 0
  );
}

/**
 * Installs pre-opaque single-channel Forward Screen SSAO consuming single-sample/resolved
 * `mainDepth` + full shared `hzb.pyramidView` and writing `r8unorm` visibility into `destination`.
 * - At reduced scale (`0 < resolutionScale < 1`, e.g. Medium `0.5x`), runs scaled depth SSAO + bilateral upsample.
 * - At full scale (`resolutionScale >= 1`), runs 2-level Multi-Mip depth SSAO when `levels >= 2`
 *   (or single-level when `levels === 1`) followed by `ssao-smooth` (`fs_ssao_smooth`).
 * Supports both `'view'` and `'device'` (Inline SSR) HZB depth encodings.
 */
export function addKernelPreOpaqueScreenSsaoPass(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  options: AddKernelPreOpaqueScreenSsaoOptions,
): Result<void, KernelError> {
  const { mainDepth, hzb, destination, shaders } = options;
  const w = Math.max(1, options.width | 0);
  const h = Math.max(1, options.height | 0);
  const scale = options.resolutionScale ?? 1;
  const width = Math.max(1, Math.ceil(w * scale));
  const height = Math.max(1, Math.ceil(h * scale));
  const depthView = builder.view(mainDepth, { aspect: 'depth-only' });

  if (scale > 0 && scale < 1 && (width < w || height < h) && shaders.scaledForwardSsao) {
    return addScaledForwardScreenSsaoPasses(builder, options, depthView, w, h, width, height);
  }

  const progRes = resolveForwardFullResSsaoPrograms(shaders, options.hzbEncoding);
  if (!progRes.ok) return progRes;
  const programs = progRes.value;
  if (programs.fullDepth === 0) return ok(undefined);

  const smoothShader = shaders.screenSsaoSmooth ?? (0 as ShaderProgramId);
  let calcTarget = destination;
  if (smoothShader !== 0) {
    const rawRes = builder.createTexture('ssao-raw', { format: 'r8unorm', width: w, height: h });
    if (!rawRes.ok) return rawRes;
    calcTarget = rawRes.value;
  }

  const uboF32 = new Float32Array(SCREEN_AO_UNIFORM_BYTES / 4);
  const uboBytes = new Uint8Array(uboF32.buffer);
  const setupDepthShader = shaders.screenSsaoSetupDepth ?? (0 as ShaderProgramId);
  const ctx: ForwardFullSsaoContext = {
    depthView,
    hzbPyramid: hzb.pyramidView,
    calcTarget,
    uboF32,
    uboBytes,
    invProjScratch: new Float32Array(16),
    w,
    h,
    hzbMips: hzb.plan.mipLevelCount,
    programs,
    setupDepthShader,
  };
  const calcRes = shouldUseForwardMultiMipSsao(options.levels, setupDepthShader, programs)
    ? addForwardMultiMipSsaoPasses(builder, ctx)
    : addForwardSingleLevelSsaoPass(builder, ctx);
  if (!calcRes.ok) return calcRes;

  if (smoothShader !== 0) {
    const smoothRes = addScreenSsaoSmoothPass(
      builder,
      depthView,
      calcTarget,
      destination,
      smoothShader,
      uboBytes,
    );
    if (!smoothRes.ok) return smoothRes;
  }
  options.targets?.setExtra?.(FORWARD_SCREEN_AO_EXTRA_KEY, destination);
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
