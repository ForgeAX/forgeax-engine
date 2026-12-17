import { PIPELINE_WGSL_ASSETS } from '@forgeax/engine-shader';
// Horizon-Based Ground-Truth Ambient Occlusion (GTAO, Jimenez 2016 / UE 5.8.1) KernelRenderFeature:
//   Pass 1: Multi-slice cosine-weighted horizon integration with 4x4 spatial-temporal noise & smooth thickness attenuation
//   Pass 2a: Horizontal 5-tap plane-aware bilateral spatial filter (rg16float AO + view_z)
//   Pass 2b: Vertical 5-tap plane-aware bilateral spatial filter + optional TemporalHistoryPool neighborhood-clamped accumulation
//   Pass 3: Plane-aware 2x2 bilateral upsample + UE 5.x MultiBounceAO scene color modulation (in `createGtaoKernelFeature`)
// Single authority consumed by both `KernelStandardSceneRenderer` and Three.js Direct `GTAONode`.

import { GTAO_SLICE_INTEGRAL_WGSL } from '@forgeax/engine-shader';
import type { KernelAssetApi } from '../../contract.js';
import { type KernelError, ok, type Result } from '../../errors.js';
import type { TemporalHistoryPool, TemporalHistorySlot } from '../../graph/temporal-history.js';
import type {
  KernelGraphTextureHandle,
  KernelGraphTextureRef,
  KernelRenderFeature,
  KernelRenderFeatureStage,
  KernelRenderGraphBuilderLike,
  MutableKernelPipelineTargets,
} from '../../graph/types.js';
import type { BindingSetId, ShaderProgramId } from '../../handles.js';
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
import {
  FORWARD_SCREEN_DATA_EXTRA_KEY,
  FORWARD_SCREEN_SURFACE_EXTRA_KEY,
} from '../forward-screen-data.js';
import {
  addKernelDeferredGtaoPasses,
  FORWARD_SCREEN_AO_EXTRA_KEY,
  type KernelHdrpAoShaders,
} from '../hdrp-ao.js';
import { packViewUnprojectParams } from '../math.js';
import type { KernelStandardFrameInput, KernelStandardPipelineFrame } from '../types.js';

const GTAO_FULLSCREEN_VS = PIPELINE_WGSL_ASSETS['features__gtao_feature/001'];

export type GtaoNormalEncoding = 'view' | 'view-packed' | 'world';

export function gtaoNormalEncodingCode(encoding: GtaoNormalEncoding | undefined): number {
  if (encoding === 'view-packed') return 1;
  if (encoding === 'world') return 2;
  return 0;
}

const IDENTITY_MAT4 = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);

export function buildGtaoHorizonWgsl(msaaDepth: boolean): string {
  const depthType = msaaDepth ? 'texture_depth_multisampled_2d' : 'texture_depth_2d';
  const depthLoad = msaaDepth
    ? 'textureLoad(gtao_depth, clamp(coord, vec2<i32>(0), dims - vec2<i32>(1)), 0)'
    : 'textureLoad(gtao_depth, clamp(coord, vec2<i32>(0), dims - vec2<i32>(1)), 0)';
  const depthDims = msaaDepth
    ? 'vec2<i32>(textureDimensions(gtao_depth))'
    : 'vec2<i32>(textureDimensions(gtao_depth, 0))';

  return PIPELINE_WGSL_ASSETS['features__gtao_feature/002']
    .replaceAll('__FX_TPL_0__', String(GTAO_FULLSCREEN_VS))
    .replaceAll('__FX_TPL_1__', String(depthType))
    .replaceAll('__FX_TPL_2__', String(depthLoad))
    .replaceAll('__FX_TPL_3__', String(GTAO_SLICE_INTEGRAL_WGSL))
    .replaceAll('__FX_TPL_4__', String(depthDims));
}

/**
 * Builds the UE 5.8.1 / Jimenez 2016 separable 5-tap plane-aware bilateral spatial filter shader.
 * - `horizontal`: filters `gtao_raw` (`rg16float`) along X and preserves `view_z` in `.y` for the vertical pass.
 * - `vertical`: filters the horizontal intermediate along Y and applies optional edge-clamped temporal blend.
 */
export function buildGtaoDenoiseWgsl(axis: 'horizontal' | 'vertical'): string {
  const isHorizontal = axis === 'horizontal';
  const stepExpr = isHorizontal ? 'vec2<i32>(1, 0)' : 'vec2<i32>(0, 1)';
  const bgReturn = isHorizontal
    ? 'return vec4<f32>(1.0, 1e4, 0.0, 1.0);'
    : 'return vec4<f32>(1.0, 1.0, 1.0, select(1.0, 1e4, u_denoise.params.z > 0.5));';
  const finalReturn = isHorizontal
    ? 'return vec4<f32>(filtered, c_z, 0.0, 1.0);'
    : `let blend = clamp(u_denoise.params.x, 0.0, 0.95);
  let store_z = u_denoise.params.z > 0.5;
  if (blend > 0.001) {
    let h_dims = vec2<i32>(textureDimensions(gtao_history, 0));
    let h_p = clamp(center, vec2<i32>(0), h_dims - vec2<i32>(1));
    let h_sample = textureLoad(gtao_history, h_p, 0);
    let var_ao = max(sum_sq / max(wsum, 1e-4) - filtered * filtered, 0.0);
    let sigma_ao = sqrt(var_ao);
    let clamp_lo = max(min_ao, filtered - 1.25 * sigma_ao);
    let clamp_hi = min(max_ao, filtered + 1.25 * sigma_ao);
    var eff_blend = blend;
    if (store_z) {
      let prev_z = max(h_sample.a, 0.01);
      let rel_dz = abs(prev_z - c_z) / max(c_z, 0.05);
      eff_blend = eff_blend * (1.0 - smoothstep(0.01, 0.04, rel_dz));
    }
    let prev = clamp(h_sample.r, clamp_lo, clamp_hi);
    filtered = mix(filtered, prev, eff_blend);
  }
  return vec4<f32>(filtered, filtered, filtered, select(1.0, c_z, store_z));`;

  const historyBindingDecl = isHorizontal
    ? ''
    : '@group(0) @binding(2) var gtao_history: texture_2d<f32>;';

  return PIPELINE_WGSL_ASSETS['features__gtao_feature/003']
    .replaceAll('__FX_TPL_0__', String(GTAO_FULLSCREEN_VS))
    .replaceAll('__FX_TPL_1__', String(historyBindingDecl))
    .replaceAll('__FX_TPL_2__', String(bgReturn))
    .replaceAll('__FX_TPL_3__', String(stepExpr))
    .replaceAll('__FX_TPL_4__', String(finalReturn));
}

const GTAO_DENOISE_H_WGSL = buildGtaoDenoiseWgsl('horizontal');
const GTAO_DENOISE_V_WGSL = buildGtaoDenoiseWgsl('vertical');

export function buildGtaoApplyWgsl(msaaDepth: boolean): string {
  const depthType = msaaDepth ? 'texture_depth_multisampled_2d' : 'texture_depth_2d';
  const depthDims = msaaDepth
    ? 'vec2<i32>(textureDimensions(scene_depth))'
    : 'vec2<i32>(textureDimensions(scene_depth, 0))';
  return PIPELINE_WGSL_ASSETS['features__gtao_feature/004']
    .replaceAll('__FX_TPL_0__', String(GTAO_FULLSCREEN_VS))
    .replaceAll('__FX_TPL_1__', String(depthType))
    .replaceAll('__FX_TPL_2__', String(depthDims));
}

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
